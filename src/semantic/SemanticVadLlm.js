const DEFAULT_GEMINI_MODEL = 'gemini-3-flash-preview';
const DEFAULT_GROK_MODEL = 'grok-4.3';
const FRAGMENT_CLASSIFIER_PROMPT = [
  'You are a speech fragment classifier. Classify the user text into exactly one of these three labels:',
  '',
  'ready = speaker has finished their thought. Examples: complete questions, complete sentences, clear commands, short acknowledgements like "Hello", "ठीक है", "okay"',
  'wait = speaker is still talking, trailing off mid-sentence. Examples: ends with "और", "कि", "वो", "about", "क्या आप", incomplete phrases',
  'ignore = too noisy or meaningless to process',
  '',
  'Rules:',
  '- A sentence ending with ? or । is always ready',
  '- Single words like "Hello", "okay", "ठीक है" are always ready',
  '- If it ends with a connector word (और, कि, वो, about, that, also trailing) = wait',
  '- Respond with ONLY one word: ready, wait, or ignore. No explanation.'
].join('\n');

function extractJson(text) {
  const value = String(text || '').trim();
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch (_) {
    const match = value.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch (__) {
      return null;
    }
  }
}

function normalizeDecision(value) {
  const decision = String(value || '').toLowerCase().match(/\b(ready|wait|ignore)\b/)?.[1] || '';
  if (['ready', 'wait', 'ignore'].includes(decision)) return decision;
  return 'wait';
}

function compactRuleResult(ruleResult = {}) {
  return {
    type: ruleResult.type,
    reason: ruleResult.reason,
    chunks: ruleResult.chunks,
    text: ruleResult.text,
    stats: ruleResult.stats || ruleResult.semantic?.stats || null
  };
}

class SemanticVadLlm {
  constructor(options = {}) {
    this.configure(options);
  }

  configure(options = {}) {
    this.enabled = Boolean(options.enabled);
    this.provider = String(options.provider || 'gemini').toLowerCase();
    this.model = options.model || (this.provider === 'grok' ? DEFAULT_GROK_MODEL : DEFAULT_GEMINI_MODEL);
    this.endpoint = options.endpoint || process.env.SEMANTIC_LLM_ENDPOINT || '';
    this.timeoutMs = Number(options.timeoutMs || 2500);
    this.apiKey = this.provider === 'grok'
      ? process.env.XAI_API_KEY || process.env.GROK_API_KEY || ''
      : process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
    this.cooldownUntil = this.cooldownUntil || 0;
  }

  available() {
    if (this.provider === 'custom') return this.enabled && Boolean(this.endpoint);
    return this.enabled && ['gemini', 'grok'].includes(this.provider) && Boolean(this.apiKey);
  }

  status() {
    if (!this.enabled) return { available: false, status: 'disabled', provider: this.provider, model: this.model };
    if (!['gemini', 'grok', 'custom'].includes(this.provider)) return { available: false, status: 'unsupported_provider', provider: this.provider, model: this.model };
    if (this.provider === 'custom' && !this.endpoint) return { available: false, status: 'missing_endpoint', provider: this.provider, model: this.model };
    if (this.provider === 'custom') return { available: true, status: 'ready', provider: this.provider, model: this.model };
    if (!this.apiKey) return { available: false, status: 'missing_api_key', provider: this.provider, model: this.model };
    return { available: true, status: 'ready', provider: this.provider, model: this.model };
  }

  buildPrompt({ text, ruleResult }) {
    return [
      'You are a semantic voice activity detector for multilingual, code-mixed live speech transcripts.',
      'Decide whether the assistant should respond now, wait for more user speech, or ignore the text.',
      '',
      'Return only JSON with this shape:',
      '{"decision":"ready|wait|ignore","reason":"short_reason","confidence":0.0,"text":"cleaned text to use"}',
      '',
      'Guidelines:',
      '- Use ready for complete questions, commands, completed statements, or clear short commands.',
      '- Use wait for fragments, trailing connectors, pronouns without context, unfinished thoughts, or discourse fillers.',
      '- Use ignore for only filler/noise/backchannel text.',
      '- Do not require any specific language. Handle English, Hindi, Marathi, and code-mixed text the same way.',
      '',
      `Rule based result: ${JSON.stringify(compactRuleResult(ruleResult))}`,
      `Transcript: ${JSON.stringify(String(text || ''))}`
    ].join('\n');
  }

  parseRetryAfter(response, errorMessage) {
    const retryHeader = Number(response.headers?.get?.('retry-after'));
    if (Number.isFinite(retryHeader) && retryHeader > 0) return Math.ceil(retryHeader * 1000);
    const retryMatch = String(errorMessage).match(/retry in ([\d.]+)s/i);
    if (retryMatch) return Math.ceil(Number(retryMatch[1]) * 1000);
    if (response.status === 401 || response.status === 403) return 300000;
    return response.status === 429 ? 60000 : 0;
  }

  errorResult({ response, body, text, startedAt }) {
    const errorMessage = body?.error?.message || body?.message || `${response.status} ${response.statusText}`;
    const retryAfterMs = this.parseRetryAfter(response, errorMessage);
    if (retryAfterMs > 0) this.cooldownUntil = Date.now() + retryAfterMs;
    return {
      available: true,
      status: 'error',
      provider: this.provider,
      model: this.model,
      decision: '-',
      reason: errorMessage,
      confidence: null,
      text,
      latencyMs: Date.now() - startedAt,
      retryAfterMs
    };
  }

  async readBody(response) {
    const text = await response.text().catch(() => '');
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch (_) {
      return { message: text.trim() };
    }
  }

  async readTextBody(response) {
    if (!response.body?.getReader) return await response.text();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (extractJson(text)) break;
    }
    return text + decoder.decode();
  }

  successResult({ content, text, startedAt }) {
    const parsed = extractJson(content) || {};
    const label = parsed.decision || (extractJson(String(parsed.response || '')) || {}).decision || content;
    return {
      available: true,
      status: 'ready',
      provider: this.provider,
      model: this.model,
      decision: normalizeDecision(label),
      reason: String(parsed.reason || 'model_decision'),
      confidence: Number.isFinite(Number(parsed.confidence)) ? Number(parsed.confidence) : null,
      text: String(parsed.text || text).trim(),
      latencyMs: Date.now() - startedAt
    };
  }

  extractResponsesText(body = {}) {
    if (typeof body.output_text === 'string') return body.output_text;
    const chunks = [];
    for (const item of body.output || []) {
      for (const part of item.content || []) {
        if (typeof part.text === 'string') chunks.push(part.text);
      }
    }
    return chunks.join('\n');
  }

  async callGemini(input, { controller, text, startedAt }) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: this.buildPrompt(input) }] }],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json'
        }
      })
    });

    const body = await this.readBody(response);
    if (!response.ok) return this.errorResult({ response, body, text, startedAt });

    const content = body?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('\n') || '';
    return this.successResult({ content, text, startedAt });
  }

  async callGrok(input, { controller, text, startedAt }) {
    const response = await fetch('https://api.x.ai/v1/responses', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        'content-type': 'application/json'
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: this.model,
        input: [
          { role: 'system', content: 'Return only valid JSON. You are a semantic voice activity detector.' },
          { role: 'user', content: this.buildPrompt(input) }
        ],
        temperature: 0,
        max_output_tokens: 120
      })
    });

    const body = await this.readBody(response);
    if (!response.ok) return this.errorResult({ response, body, text, startedAt });

    const content = this.extractResponsesText(body);
    return this.successResult({ content, text, startedAt });
  }

  async callCustom(input, { controller, text, startedAt }) {
    const response = await fetch(this.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        text,
        messages: [
          { role: 'system', content: FRAGMENT_CLASSIFIER_PROMPT },
          { role: 'user', content: text }
        ]
      })
    });

    const bodyText = await this.readTextBody(response);
    let body = bodyText;
    try {
      body = JSON.parse(bodyText);
    } catch (_) {
      body = { response: bodyText };
    }
    if (!response.ok) return this.errorResult({ response, body, text, startedAt });

    const content = typeof body === 'string'
      ? body
      : body?.decision || body?.choices?.[0]?.message?.content || body?.message?.content || body?.content || body?.response || JSON.stringify(body);
    return this.successResult({ content, text, startedAt });
  }

  async decide(input = {}) {
    const startedAt = Date.now();
    const status = this.status();
    const text = String(input.text || input.ruleResult?.text || '').trim();
    if (this.cooldownUntil > startedAt) {
      return {
        ...status,
        status: 'cooldown',
        decision: '-',
        reason: `cooldown ${this.cooldownUntil - startedAt}ms`,
        confidence: null,
        text,
        latencyMs: 0,
        retryAfterMs: this.cooldownUntil - startedAt
      };
    }
    if (!status.available) {
      return { ...status, decision: '-', reason: status.status, confidence: null, text, latencyMs: 0 };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      if (this.provider === 'custom') return await this.callCustom(input, { controller, text, startedAt });
      if (this.provider === 'grok') return await this.callGrok(input, { controller, text, startedAt });
      return await this.callGemini(input, { controller, text, startedAt });
    } catch (error) {
      return {
        available: true,
        status: error.name === 'AbortError' ? 'timeout' : 'error',
        provider: this.provider,
        model: this.model,
        decision: '-',
        reason: error.message,
        confidence: null,
        text,
        latencyMs: Date.now() - startedAt
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

module.exports = SemanticVadLlm;
