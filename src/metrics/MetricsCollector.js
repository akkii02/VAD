class MetricsCollector {
  constructor(limit = 500) { this.limit = limit; this.reset(); }
  reset() { this.frames = 0; this.speechFrames = 0; this.noiseFrames = 0; this.turns = []; this.events = []; this.bargeIns = 0; this.falseStarts = 0; this.labels = { tp: 0, fp: 0, tn: 0, fn: 0 }; }
  observeFrame(stats = {}) { this.frames += 1; if (stats.speech) this.speechFrames += 1; if (stats.background?.suppressSpeech) this.noiseFrames += 1; }
  log(event) { this.events.push({ at: new Date().toISOString(), ...event }); while (this.events.length > this.limit) this.events.shift(); if (event.type === 'barge_in') this.bargeIns += 1; if (event.type === 'false_start') this.falseStarts += 1; }
  turn(meta = {}) { this.turns.push({ at: new Date().toISOString(), ...meta }); while (this.turns.length > 100) this.turns.shift(); }
  mark(label) { if (this.labels[label] !== undefined) this.labels[label] += 1; }
  snapshot() { const { tp, fp, tn, fn } = this.labels; const far = fp + tn ? fp / (fp + tn) : null; const frr = fn + tp ? fn / (fn + tp) : null; const avgTurnMs = this.turns.length ? Math.round(this.turns.reduce((sum, turn) => sum + (turn.bufferedMs || 0), 0) / this.turns.length) : 0; return { frames: this.frames, speechFrames: this.speechFrames, noiseFrames: this.noiseFrames, turns: this.turns.length, avgTurnMs, bargeIns: this.bargeIns, falseStarts: this.falseStarts, labels: { ...this.labels, far, frr }, recentEvents: this.events.slice(-80), recentTurns: this.turns.slice(-20) }; }
}
module.exports = MetricsCollector;
