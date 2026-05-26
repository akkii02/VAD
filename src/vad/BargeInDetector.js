class BargeInDetector {
  constructor(config = {}) {
    this.frameMs = config.frameMs || 32;
    this.threshold = config.bargeInThreshold || 0.48;
    this.rms = config.bargeInRms || 0.025;
    this.peak = config.bargeInPeak || 0.08;
    this.snrDb = config.bargeInSnrDb || 6;
    this.onsetMs = config.bargeInOnsetMs || 96;
    this.reset();
  }

  reset() {
    this.continuousMs = 0;
    this.triggered = false;
  }

  observe(stats = {}, playback = {}) {
    if (!playback.aiSpeaking) {
      this.reset();
      return null;
    }

    const probability = Number(stats.probability || 0);
    const energy = Number(stats.energyProbability || 0);
    const rms = Number(stats.rms || 0);
    const peak = Number(stats.peak || 0);
    const snrDb = Number(stats.snrDb || 0);
    const scoreHit = probability >= this.threshold || energy >= 0.55;
    const levelHit = (rms >= this.rms && peak >= this.peak) || (rms >= this.rms * 1.6 && peak >= this.peak * 0.7);
    const snrHit = snrDb >= this.snrDb || rms >= this.rms * 2;
    const hit = Boolean(stats.playbackBargeCandidate) || (scoreHit && levelHit && snrHit);

    this.continuousMs = hit ? this.continuousMs + this.frameMs : 0;
    if (!this.triggered && hit && this.continuousMs < this.onsetMs) {
      return {
        type: 'barge_in_candidate',
        continuousMs: this.continuousMs,
        requiredMs: this.onsetMs,
        rms,
        peak,
        snrDb,
        probability,
        energyProbability: energy
      };
    }

    if (!this.triggered && this.continuousMs >= this.onsetMs) {
      this.triggered = true;
      return {
        type: 'barge_in',
        continuousMs: this.continuousMs,
        reason: 'speech_during_ai_playback',
        rms,
        peak,
        snrDb,
        probability,
        energyProbability: energy
      };
    }

    return null;
  }
}

module.exports = BargeInDetector;
