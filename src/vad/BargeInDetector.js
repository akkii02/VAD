class BargeInDetector {
  constructor(config = {}) { this.frameMs = config.frameMs || 32; this.threshold = config.bargeInThreshold || 0.65; this.rms = config.bargeInRms || 0.05; this.peak = config.bargeInPeak || 0.14; this.snrDb = config.bargeInSnrDb || 10; this.onsetMs = config.bargeInOnsetMs || 150; this.reset(); }
  reset() { this.continuousMs = 0; this.triggered = false; }
  observe(stats = {}, playback = {}) { if (!playback.aiSpeaking) { this.reset(); return null; } const hit = Number(stats.probability || 0) >= this.threshold && Number(stats.rms || 0) >= this.rms && Number(stats.peak || 0) >= this.peak && Number(stats.snrDb || 0) >= this.snrDb; this.continuousMs = hit ? this.continuousMs + this.frameMs : 0; if (!this.triggered && hit && this.continuousMs < this.onsetMs) return { type: 'barge_in_candidate', continuousMs: this.continuousMs, requiredMs: this.onsetMs }; if (!this.triggered && this.continuousMs >= this.onsetMs) { this.triggered = true; return { type: 'barge_in', continuousMs: this.continuousMs, reason: 'speech_during_ai_playback' }; } return null; }
}
module.exports = BargeInDetector;
