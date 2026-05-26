const DEFAULT_VOICE_ID = 'JBFqnCBsd6RMkjVDRZzb';

function clean(value) {
  return String(value || '').trim();
}

function looksLikeApiKey(value) {
  return /^sk_[A-Za-z0-9_-]{20,}$/.test(clean(value));
}

function safeVoiceId(value) {
  const voiceId = clean(value);
  if (!voiceId || looksLikeApiKey(voiceId)) return DEFAULT_VOICE_ID;
  return voiceId;
}

function redactSecrets(value) {
  return String(value || '').replace(/sk_[A-Za-z0-9_-]{20,}/g, 'sk_***');
}

function number(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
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

class ElevenLabsTts {
  constructor(config = {}) {
    this.configure(config);
  }

  configure(config = {}) {
    this.enabled = config.elevenLabsTtsEnabled !== false;
    this.apiKey = clean(process.env.ELEVENLABS_API_KEY);
    this.configuredVoiceId = clean(config.elevenLabsTtsVoiceId || process.env.ELEVENLABS_TTS_VOICE_ID);
    this.voiceId = safeVoiceId(this.configuredVoiceId);
    this.modelId = clean(config.elevenLabsTtsModel || process.env.ELEVENLABS_TTS_MODEL || 'eleven_multilingual_v2');
    this.outputFormat = clean(config.elevenLabsTtsOutputFormat || process.env.ELEVENLABS_TTS_OUTPUT_FORMAT || 'mp3_44100_128');
    this.timeoutMs = Number(config.elevenLabsTtsTimeoutMs || process.env.ELEVENLABS_TTS_TIMEOUT_MS || 30000);
    this.maxChunkChars = number(config.elevenLabsTtsChunkChars || process.env.ELEVENLABS_TTS_CHUNK_CHARS, 900);
  }

  available() {
    return Boolean(this.enabled && this.apiKey && this.voiceId);
  }

  mimeType() {
    if (this.outputFormat.startsWith('pcm_')) return 'audio/wav';
    if (this.outputFormat.startsWith('ulaw_')) return 'audio/basic';
    return 'audio/mpeg';
  }

  splitText(text) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    if (!value) return [];
    if (value.length <= this.maxChunkChars) return [value];

    const chunks = [];
    const sentences = value.match(/[^.!?।]+[.!?।]*/g) || [value];

    for (const sentence of sentences) {
      let remaining = sentence.trim();
      while (remaining.length > this.maxChunkChars) {
        let cut = remaining.lastIndexOf(' ', this.maxChunkChars);
        if (cut < Math.floor(this.maxChunkChars * 0.45)) cut = this.maxChunkChars;
        chunks.push(remaining.slice(0, cut).trim());
        remaining = remaining.slice(cut).trim();
      }
      if (!remaining) continue;
      const last = chunks[chunks.length - 1] || '';
      if (last && (last.length + 1 + remaining.length) <= this.maxChunkChars) {
        chunks[chunks.length - 1] = `${last} ${remaining}`;
      } else {
        chunks.push(remaining);
      }
    }

    return chunks.filter(Boolean);
  }

  async synthesizeChunk(value, options = {}) {
    const url = new URL(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(this.voiceId)}/stream`);
    url.searchParams.set('output_format', this.outputFormat);

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'xi-api-key': this.apiKey,
        'content-type': 'application/json'
      },
      signal: buildSignal(this.timeoutMs, options.signal),
      body: JSON.stringify({
        text: value,
        model_id: this.modelId
      })
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      const safeBody = redactSecrets(body).slice(0, 400);
      if (response.status === 404 && /voice_not_found|not_found/i.test(body)) {
        throw new Error(`ElevenLabs voice not found. Set ELEVENLABS_TTS_VOICE_ID to a real voice ID from your ElevenLabs voice library, for example ${DEFAULT_VOICE_ID}. Response: ${safeBody}`);
      }
      throw new Error(`ElevenLabs TTS failed ${response.status}: ${safeBody}`);
    }

    return Buffer.from(await response.arrayBuffer());
  }

  async synthesize(text, options = {}) {
    const startedAt = Date.now();
    const value = String(text || '').trim();
    if (!value) return { skipped: true, reason: 'empty_text', latencyMs: 0 };
    if (!this.available()) {
      return {
        skipped: true,
        reason: this.enabled ? 'missing_elevenlabs_tts_config' : 'disabled',
        latencyMs: 0
      };
    }

    const chunks = this.splitText(value);
    const buffers = [];
    for (const chunk of chunks) {
      if (options.signal?.aborted) throw options.signal.reason || new Error('TTS aborted');
      buffers.push(await this.synthesizeChunk(chunk, options));
    }

    const buffer = Buffer.concat(buffers);
    return {
      skipped: false,
      provider: 'elevenlabs',
      model: this.modelId,
      voiceId: this.voiceId,
      outputFormat: this.outputFormat,
      mimeType: this.mimeType(),
      bytes: buffer.length,
      audioBase64: buffer.toString('base64'),
      chunkCount: chunks.length,
      chunkChars: chunks.map((chunk) => chunk.length),
      latencyMs: Date.now() - startedAt
    };
  }
}

module.exports = ElevenLabsTts;
