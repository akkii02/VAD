const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

function longestTagPrefixSuffix(value, tags) {
  const lower = String(value || '').toLowerCase();
  let best = 0;
  for (const tag of tags) {
    const lowerTag = tag.toLowerCase();
    const max = Math.min(lower.length, lowerTag.length - 1);
    for (let length = 1; length <= max; length += 1) {
      if (lower.slice(-length) === lowerTag.slice(0, length)) best = Math.max(best, length);
    }
  }
  return best;
}

function buildSignal(timeoutMs, signal) {
  const signals = [];
  if (Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0) {
    signals.push(AbortSignal.timeout(Number(timeoutMs)));
  }
  if (signal) signals.push(signal);
  if (!signals.length) return undefined;
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
}

class SarvamLlm {
  constructor(config = {}) {
    this.configure(config);
  }

  configure(config = {}) {
    this.enabled = config.sarvamLlmEnabled !== false;
    this.apiKey = process.env.SARVAM_API_KEY || '';
    this.baseUrl = String(config.sarvamBaseUrl || process.env.SARVAM_BASE_URL || 'https://api.sarvam.ai').replace(/\/+$/, '');
    this.model = config.sarvamLlmModel || process.env.SARVAM_LLM_MODEL || 'sarvam-m';
    this.timeoutMs = Number(config.sarvamLlmTimeoutMs || process.env.SARVAM_LLM_TIMEOUT_MS || 30000);
    this.maxTokens = Number(config.sarvamLlmMaxTokens || process.env.SARVAM_LLM_MAX_TOKENS || 320);
    this.stream = config.sarvamLlmStream !== false;
  }

  available() {
    return Boolean(this.enabled && this.apiKey);
  }

  buildMessages(turn) {
    const text = String(turn?.text || '').trim();
    return [
      {
        role: 'system',
        content: [
          'You are a fast voice assistant for live conversation.',
          'Answer in the same language or mixed language style as the user.',
          'Return only the final spoken answer.',
          'Never reveal hidden reasoning, chain-of-thought, analysis, or <think> tags.',
          'Keep the answer natural for text-to-speech: no markdown, no bullets, no tables.',
          'Be concise: usually one to three short sentences.',
          'If the user asks for an explanation, give a clear simple answer and invite one follow-up only when helpful.'
        ].join(' ')
      },
      { role: 'user', content: `${text}\n\nReturn only what the assistant should say aloud. Do not include reasoning or <think> tags.` }
    ];
  }

  fallbackAnswer(userText) {
    const text = String(userText || '').trim().toLowerCase();
    if (/^(hi|hello|hey|namaste|नमस्ते|हेलो)\b/.test(text)) {
      return 'Hello! How can I help?';
    }
    return 'I heard you. How can I help with that?';
  }

  extractQuotedAnswer(text) {
    const matches = [...String(text || '').matchAll(/["“]([^"”<>]{2,220})["”]/g)]
      .map((match) => match[1].trim())
      .filter((value) => value && !/\b(the user|I should|I need to|query|instruction)\b/i.test(value));
    return matches.length ? matches[matches.length - 1] : '';
  }

  cleanAnswer(text, userText = '') {
    let value = String(text || '').trim();
    if (!value) return '';

    value = value.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

    if (/<think>/i.test(value)) {
      const afterClosedThink = value.split(/<\/think>/i).pop().trim();
      if (afterClosedThink && afterClosedThink !== value) {
        value = afterClosedThink;
      } else {
        value = this.extractQuotedAnswer(value) || this.fallbackAnswer(userText);
      }
    }

    value = value
      .replace(/<\/?think>/gi, '')
      .replace(/^(final answer|answer|response|assistant)\s*:\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!value || /\b(the user|I should|I need to|query is|instruction mentioned|No need for follow-up)\b/i.test(value.slice(0, 320))) {
      return this.fallbackAnswer(userText);
    }

    return value;
  }

  requestBody(turn, stream) {
    return {
      model: this.model,
      messages: this.buildMessages(turn),
      temperature: 0.3,
      max_tokens: this.maxTokens,
      stream
    };
  }

  async fetchCompletion(turn, stream, options = {}) {
    return fetch(`${this.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        'api-subscription-key': this.apiKey,
        'content-type': 'application/json'
      },
      signal: buildSignal(this.timeoutMs, options.signal),
      body: JSON.stringify(this.requestBody(turn, stream))
    });
  }

  async readError(response) {
    const bodyText = await response.text();
    let body = {};
    try {
      body = bodyText ? JSON.parse(bodyText) : {};
    } catch (_) {
      body = { message: bodyText };
    }

    const message = body?.error?.message || body?.message || bodyText || `${response.status} ${response.statusText}`;
    throw new Error(`Sarvam LLM failed ${response.status}: ${String(message).slice(0, 400)}`);
  }

  extractMessageText(body) {
    const choice = body?.choices?.[0] || {};
    return String(choice?.message?.content ?? choice?.text ?? '');
  }

  extractDeltaText(packet) {
    const choice = packet?.choices?.[0] || {};
    const delta = choice.delta || {};
    return String(delta.content ?? delta.text ?? choice.text ?? choice.message?.content ?? '');
  }

  sanitizeStreamDelta(fragment, state) {
    state.carry = `${state.carry || ''}${fragment}`;
    let output = '';

    while (state.carry) {
      const lower = state.carry.toLowerCase();

      if (state.inThink) {
        const closeIndex = lower.indexOf(THINK_CLOSE);
        if (closeIndex === -1) {
          const keep = longestTagPrefixSuffix(state.carry, [THINK_CLOSE]);
          state.carry = keep ? state.carry.slice(-keep) : '';
          return output;
        }
        state.carry = state.carry.slice(closeIndex + THINK_CLOSE.length);
        state.inThink = false;
        continue;
      }

      const openIndex = lower.indexOf(THINK_OPEN);
      if (openIndex !== -1) {
        output += state.carry.slice(0, openIndex);
        state.carry = state.carry.slice(openIndex + THINK_OPEN.length);
        state.inThink = true;
        continue;
      }

      const keep = longestTagPrefixSuffix(state.carry, [THINK_OPEN]);
      if (keep) {
        output += state.carry.slice(0, -keep);
        state.carry = state.carry.slice(-keep);
        return output;
      }

      output += state.carry;
      state.carry = '';
    }

    return output;
  }

  flushStreamSanitizer(state) {
    if (state.inThink) {
      state.carry = '';
      return '';
    }
    const output = state.carry || '';
    state.carry = '';
    return output;
  }

  async respondBuffered(turn, options = {}, startedAt = Date.now()) {
    const response = await this.fetchCompletion(turn, false, options);
    if (!response.ok) await this.readError(response);

    const bodyText = await response.text();
    let body = {};
    try {
      body = bodyText ? JSON.parse(bodyText) : {};
    } catch (_) {
      body = { message: bodyText };
    }

    const text = this.cleanAnswer(this.extractMessageText(body), turn?.text || '');
    return {
      skipped: false,
      provider: 'sarvam',
      model: body?.model || this.model,
      latencyMs: Date.now() - startedAt,
      text,
      finishReason: body?.choices?.[0]?.finish_reason,
      usage: body?.usage || null,
      streamed: false,
      firstTokenMs: null
    };
  }

  async respondStream(turn, options = {}, startedAt = Date.now()) {
    const response = await this.fetchCompletion(turn, true, options);
    if (!response.ok) await this.readError(response);
    if (!response.body || typeof response.body.getReader !== 'function') {
      throw new Error('Sarvam LLM stream response is not readable');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const streamState = { carry: '', inThink: false };
    let buffer = '';
    let doneEvent = false;
    let rawText = '';
    let safeText = '';
    let model = this.model;
    let finishReason = null;
    let usage = null;
    let firstTokenMs = null;

    const emitDelta = (delta) => {
      if (!delta) return;
      if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
      safeText += delta;
      if (typeof options.onDelta === 'function') {
        options.onDelta(delta, {
          text: safeText,
          model,
          latencyMs: Date.now() - startedAt,
          firstTokenMs
        });
      }
    };

    const handlePacket = (packet) => {
      if (packet?.model) model = packet.model;
      if (packet?.usage) usage = packet.usage;
      const choice = packet?.choices?.[0] || {};
      if (choice.finish_reason) finishReason = choice.finish_reason;

      const delta = this.extractDeltaText(packet);
      if (!delta) return;
      rawText += delta;
      emitDelta(this.sanitizeStreamDelta(delta, streamState));
    };

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(':')) return;
      if (!trimmed.startsWith('data:')) return;

      const data = trimmed.slice(5).trim();
      if (!data) return;
      if (data === '[DONE]') {
        doneEvent = true;
        return;
      }

      let packet;
      try {
        packet = JSON.parse(data);
      } catch (error) {
        throw new Error(`Sarvam LLM stream parse failed: ${error.message}`);
      }
      handlePacket(packet);
    };

    while (!doneEvent) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let lineEnd = buffer.indexOf('\n');
      while (lineEnd !== -1) {
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 1);
        handleLine(line);
        if (doneEvent) break;
        lineEnd = buffer.indexOf('\n');
      }
    }

    buffer += decoder.decode();
    if (!doneEvent && buffer.trim()) {
      for (const line of buffer.split(/\r?\n/)) handleLine(line);
    }
    emitDelta(this.flushStreamSanitizer(streamState));

    const text = this.cleanAnswer(rawText, turn?.text || '');
    return {
      skipped: false,
      provider: 'sarvam',
      model,
      latencyMs: Date.now() - startedAt,
      text,
      finishReason,
      usage,
      streamed: true,
      firstTokenMs
    };
  }

  async respond(turn, options = {}) {
    const startedAt = Date.now();
    if (!this.available()) {
      return {
        skipped: true,
        reason: this.enabled ? 'missing_sarvam_api_key' : 'disabled',
        provider: 'sarvam',
        model: this.model,
        latencyMs: 0,
        text: ''
      };
    }

    const useStream = options.stream !== undefined ? Boolean(options.stream) : this.stream;
    if (useStream) {
      let emitted = false;
      const onDelta = options.onDelta;
      try {
        return await this.respondStream(turn, {
          ...options,
          onDelta: (delta, meta) => {
            emitted = true;
            if (typeof onDelta === 'function') onDelta(delta, meta);
          }
        }, startedAt);
      } catch (error) {
        if (emitted || options.fallbackToBuffered === false) throw error;
        if (typeof options.onStreamError === 'function') options.onStreamError(error);
      }
    }

    return this.respondBuffered(turn, options, startedAt);
  }
}

module.exports = SarvamLlm;
