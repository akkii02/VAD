const { snrDb } = require('../audio/audioUtils');

/**
 * Adaptive noise floor estimator with dual-speed tracking.
 *
 * Production notes:
 * - Uses a fast-attack / slow-decay envelope so the noise floor rises quickly
 *   when noise increases (preventing false speech starts) but decays slowly
 *   when noise drops (preventing missed speech).
 * - Minimum observation period prevents decisions based on incomplete data.
 * - Percentile-based noise estimation is more robust than pure exponential
 *   moving average against impulsive noise.
 */
class NoiseFloorEstimator {
  constructor(config = {}) {
    // Exponential smoothing factor — higher = slower adaptation
    this.alphaUp = config.noiseAlphaUp || 0.92;    // Fast attack when noise rises
    this.alphaDown = config.noiseAlpha || 0.985;    // Slow decay when noise falls
    this.noiseMultiplier = config.noiseMultiplier || 3;

    // Absolute minimums — below these we assume digital silence
    this.minRms = config.minRms || 0.0018;
    this.minPeak = config.minPeak || 0.0055;

    // Energy thresholds for speech detection
    this.energyStartRms = config.energyStartRms || 0.018;
    this.energyKeepRms = config.energyKeepRms || 0.008;
    this.energyStartPeak = config.energyStartPeak || 0.045;
    this.energyKeepPeak = config.energyKeepPeak || 0.022;

    // Ring buffer for percentile-based noise estimation
    this.historySize = 64;
    this.rmsHistory = [];
    this.peakHistory = [];

    this.reset();
  }

  reset() {
    this.rms = this.minRms;
    this.peak = this.minPeak;
    this.updatedFrames = 0;
    this.stableRms = this.minRms;
    this.stablePeak = this.minPeak;
    this.rmsHistory = [];
    this.peakHistory = [];
  }

  /**
   * Compute the Nth percentile of a sorted array.
   */
  percentile(sortedArray, p) {
    if (sortedArray.length === 0) return 0;
    const idx = Math.min(sortedArray.length - 1, Math.floor(sortedArray.length * p));
    return sortedArray[idx];
  }

  observe(features, canUpdate) {
    if (canUpdate) {
      const featureRms = Math.max(this.minRms, features.rms);
      const featurePeak = Math.max(this.minPeak, features.peak);

      // Fast-attack / slow-decay envelope
      const alphaRms = featureRms > this.rms ? this.alphaUp : this.alphaDown;
      const alphaPeak = featurePeak > this.peak ? this.alphaUp : this.alphaDown;

      this.rms = alphaRms * this.rms + (1 - alphaRms) * featureRms;
      this.peak = alphaPeak * this.peak + (1 - alphaPeak) * featurePeak;

      // Percentile-based stable estimate (more robust against spikes)
      this.rmsHistory.push(featureRms);
      this.peakHistory.push(featurePeak);
      if (this.rmsHistory.length > this.historySize) this.rmsHistory.shift();
      if (this.peakHistory.length > this.historySize) this.peakHistory.shift();

      if (this.rmsHistory.length >= 8) {
        const sortedRms = [...this.rmsHistory].sort((a, b) => a - b);
        const sortedPeak = [...this.peakHistory].sort((a, b) => a - b);
        // Use 30th percentile as stable noise floor — ignores spikes
        this.stableRms = Math.max(this.minRms, this.percentile(sortedRms, 0.3));
        this.stablePeak = Math.max(this.minPeak, this.percentile(sortedPeak, 0.3));
      } else {
        this.stableRms = this.rms;
        this.stablePeak = this.peak;
      }

      this.updatedFrames += 1;
    }

    // Use the maximum of EMA and percentile estimates for robustness
    const effectiveRms = Math.max(this.rms, this.stableRms);
    const effectivePeak = Math.max(this.peak, this.stablePeak);

    // Dynamic thresholds: signal must exceed noise by noiseMultiplier to be considered speech
    const dynamicStartRms = Math.max(this.energyStartRms, effectiveRms * this.noiseMultiplier);
    const dynamicKeepRms = Math.max(this.energyKeepRms, effectiveRms * Math.max(1.5, this.noiseMultiplier * 0.65));
    const dynamicStartPeak = Math.max(this.energyStartPeak, effectivePeak * this.noiseMultiplier);
    const dynamicKeepPeak = Math.max(this.energyKeepPeak, effectivePeak * Math.max(1.5, this.noiseMultiplier * 0.65));

    return {
      rms: effectiveRms,
      peak: effectivePeak,
      snrDb: snrDb(features.rms, effectiveRms),
      dynamicStartRms,
      dynamicKeepRms,
      dynamicStartPeak,
      dynamicKeepPeak,
      updatedFrames: this.updatedFrames
    };
  }
}

module.exports = NoiseFloorEstimator;
