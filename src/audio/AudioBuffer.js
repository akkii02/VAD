class AudioBuffer {
  constructor(config = {}) { this.sampleRate = config.sampleRate || 16000; this.frameSize = config.frameSize || 512; this.frameMs = config.frameMs || Math.round((this.frameSize / this.sampleRate) * 1000); this.preRollMs = config.preRollMs || 300; this.maxTurnMs = config.maxTurnMs || 30000; this.prefixLimit = Math.max(1, Math.ceil(this.preRollMs / this.frameMs)); this.maxSpeechFrames = Math.max(1, Math.ceil(this.maxTurnMs / this.frameMs)); this.resetAll(); }
  resetAll() { this.prefix = []; this.speech = []; }
  resetSpeech() { this.speech = []; }
  copy(frame) { return new Float32Array(frame); }
  addPrefix(frame) { this.prefix.push(this.copy(frame)); while (this.prefix.length > this.prefixLimit) this.prefix.shift(); }
  startFromPrefix() { this.speech = this.prefix.map((frame) => this.copy(frame)); }
  pushSpeech(frame) { if (this.speech.length < this.maxSpeechFrames) this.speech.push(this.copy(frame)); }
  durationMs() { return Math.round(this.speech.length * this.frameMs); }
  prefixMs() { return Math.round(this.prefix.length * this.frameMs); }
  maxReached() { return this.speech.length >= this.maxSpeechFrames; }
  finalize() { const samples = this.speech.reduce((sum, frame) => sum + frame.length, 0); const output = new Float32Array(samples); let offset = 0; for (const frame of this.speech) { output.set(frame, offset); offset += frame.length; } this.resetSpeech(); return output; }
}
module.exports = AudioBuffer;
