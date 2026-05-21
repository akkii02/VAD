class ElevenLabsStt {
  constructor(config = {}) {
    this.apiKey = process.env.ELEVENLABS_API_KEY || '';
    this.enabled = config.elevenLabsSttEnabled !== false;
    this.modelId = config.elevenLabsSttModel || process.env.ELEVENLABS_STT_MODEL || 'scribe_v2';
    this.languageCode = process.env.ELEVENLABS_STT_LANGUAGE_CODE || '';
    this.timeoutMs = Number(process.env.ELEVENLABS_STT_TIMEOUT_MS || 30000);
  }

  available() {
    return Boolean(this.enabled && this.apiKey);
  }

  async transcribeWav(wav, filename = 'speech.wav') {
    if (!this.available()) {
      return { skipped: true, reason: this.enabled ? 'missing_api_key' : 'disabled' };
    }

    const form = new FormData();
    form.append('model_id', this.modelId);
    if (this.languageCode) form.append('language_code', this.languageCode);
    form.append('file', new Blob([wav], { type: 'audio/wav' }), filename);

    const response = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
      method: 'POST',
      headers: { 'xi-api-key': this.apiKey },
      body: form,
      signal: AbortSignal.timeout(this.timeoutMs)
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`ElevenLabs STT failed ${response.status}: ${body.slice(0, 400)}`);
    }

    return response.json();
  }
}

module.exports = ElevenLabsStt;
