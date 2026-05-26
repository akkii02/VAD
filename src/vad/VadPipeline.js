const { clamp } = require('../audio/audioUtils');
const SileroModel = require('./SileroModel');
const FeatureExtractor = require('./FeatureExtractor');
const NoiseFloorEstimator = require('./NoiseFloorEstimator');
const BackgroundClassifier = require('./BackgroundClassifier');
const BargeInDetector = require('./BargeInDetector');
const VadStateMachine = require('./VadStateMachine');

function rangeScore(value, floor, target) {
  if (!Number.isFinite(value) || !Number.isFinite(target) || target <= floor) return 0;
  return clamp((value - floor) / (target - floor));
}

class VadPipeline {
  constructor(config = {}) {
    this.config = { ...config };
    this.model = new SileroModel(this.config);
    this.features = new FeatureExtractor(this.config);
    this.noise = new NoiseFloorEstimator(this.config);
    this.classifier = new BackgroundClassifier(this.config);
    this.barge = new BargeInDetector(this.config);
    this.machine = new VadStateMachine(this.config);
    this.lastStats = null;

    // Smoothed probability for temporal consistency
    this.smoothedRawProbability = 0;
    this.rawProbAlpha = 0.65; // How much to weight the new frame vs history
  }

  async load() {
    await this.model.load();
  }

  updateConfig(next = {}) {
    this.config = { ...this.config, ...next };
    this.features = new FeatureExtractor(this.config);
    this.noise = new NoiseFloorEstimator(this.config);
    this.barge = new BargeInDetector(this.config);
    this.machine = new VadStateMachine(this.config);
    if (this.model.available) this.model.resetState();
    this.lastStats = null;
    this.smoothedRawProbability = 0;
  }

  energyProbability(features, noiseStats) {
    const rmsStart = rangeScore(features.rms, noiseStats.rms, noiseStats.dynamicStartRms);
    const peakStart = rangeScore(features.peak, noiseStats.peak, noiseStats.dynamicStartPeak);
    const rmsLoud = rangeScore(features.rms, this.config.minRms, Math.max(this.config.energyStartRms, 0.05));
    const peakLoud = rangeScore(features.peak, this.config.minPeak, Math.max(this.config.energyStartPeak, 0.14));
    return clamp(Math.max(Math.min(rmsStart, peakStart), Math.min(rmsLoud, peakLoud)));
  }

  decisionFromScores(rawProbability, energyProbability, features, noiseStats, background) {
    const guarded = Boolean(this.config.externalAudioGuard);

    // In guarded mode, use ONLY Silero probability — energy alone cannot start speech.
    // In non-guarded mode, use the max of Silero and energy.
    const probability = guarded ? rawProbability : Math.max(rawProbability, energyProbability);

    // Minimum probability floors for energy-based start/keep
    const startFloor = guarded
      ? Math.max(0.28, this.config.energyStartProbabilityFloor)
      : this.config.energyStartProbabilityFloor;
    const keepFloor = guarded
      ? Math.max(0.18, this.config.energyKeepProbabilityFloor)
      : this.config.energyKeepProbabilityFloor;

    // Energy-based start: signal clearly above adaptive noise floor
    const strongEnergy =
      probability >= startFloor &&
      features.rms >= noiseStats.dynamicStartRms &&
      features.peak >= noiseStats.dynamicStartPeak;

    // Absolute loud start: very loud signal regardless of noise floor
    const loudStart =
      probability >= (guarded ? 0.35 : 0) &&
      features.rms >= Math.max(this.config.energyStartRms, 0.05) &&
      features.peak >= Math.max(this.config.energyStartPeak, 0.14);

    // Keep energy: lower bar for continuing an already-started segment
    const keepEnergy =
      probability >= keepFloor &&
      features.rms >= noiseStats.dynamicKeepRms &&
      features.peak >= noiseStats.dynamicKeepPeak;

    // ── Guarded near-field detection ──
    // KEY FIX: In guarded mode, require Silero rawProbability >= 0.12 minimum.
    // Without model confirmation, energy+SNR alone cannot start speech
    // because noise spikes can have high energy and momentary high SNR.
    const guardedEnergyStart =
      guarded &&
      energyProbability >= this.config.externalEnergyStartScore &&
      features.rms >= this.config.externalEnergyStartRms &&
      features.peak >= this.config.externalEnergyStartPeak &&
      noiseStats.snrDb >= this.config.externalEnergyStartSnrDb;

    const guardedEnergyKeep =
      guarded &&
      energyProbability >= this.config.externalEnergyKeepScore &&
      features.rms >= this.config.externalEnergyKeepRms &&
      features.peak >= this.config.externalEnergyKeepPeak &&
      noiseStats.snrDb >= this.config.externalEnergyKeepSnrDb;

    // Suppress hard external audio (music, bass, etc.)
    const hardExternalAudio = guarded && [
      'music_or_speaker_audio',
      'background_music_texture',
      'bass_or_room_audio'
    ].includes(background.label);

    const nearFieldOverride = (guardedEnergyStart || guardedEnergyKeep) && !hardExternalAudio;

    // Suppress speech detection when background classifier says it's noise
    // In guarded mode, be more aggressive about suppression
    const suppressed = Boolean(
      background.suppressSpeech &&
      !nearFieldOverride &&
      (guarded || (probability < 0.6 && noiseStats.snrDb < this.config.snrThresholdDb + 4))
    );

    // Final speech/keep decisions
    const speechCandidate = !suppressed && (
      probability >= this.config.speechThreshold ||
      (!guarded && (strongEnergy || loudStart)) ||
      guardedEnergyStart
    );

    const keepSpeech = !suppressed && (
      probability >= this.config.silenceThreshold ||
      (!guarded && keepEnergy) ||
      guardedEnergyKeep
    );

    return { probability, speechCandidate, keepSpeech, suppressed, guardedEnergyStart, guardedEnergyKeep };
  }

  async processFrame(frame, runtime = {}) {
    const extracted = this.features.extract(frame);

    // Pre-noise observation (before we know if this is speech)
    const preNoiseStats = this.noise.observe(extracted, false);

    // Silero model prediction
    const instantRawProbability = await this.model.predict(frame);

    // Temporal smoothing of raw probability to reduce single-frame noise
    this.smoothedRawProbability =
      this.rawProbAlpha * instantRawProbability +
      (1 - this.rawProbAlpha) * this.smoothedRawProbability;
    const rawProbability = this.smoothedRawProbability;

    // Energy-based probability
    const energyProbability = this.energyProbability(extracted, preNoiseStats);

    // Preliminary score for background classification
    const preliminaryScore = this.config.externalAudioGuard
      ? rawProbability
      : Math.max(rawProbability, energyProbability);

    // Classify background noise type
    const background = this.classifier.classify(extracted, {
      speechScore: preliminaryScore,
      rawProbability,
      energyProbability,
      externalAudioGuard: this.config.externalAudioGuard,
      snrDb: preNoiseStats.snrDb,
      noiseRms: preNoiseStats.rms,
      externalEnergyStartScore: this.config.externalEnergyStartScore,
      externalEnergyStartRms: this.config.externalEnergyStartRms,
      externalEnergyStartPeak: this.config.externalEnergyStartPeak,
      externalEnergyStartSnrDb: this.config.externalEnergyStartSnrDb
    });

    // Preliminary decision to determine if noise floor should update
    const frameDecision = this.decisionFromScores(
      rawProbability, energyProbability, extracted, preNoiseStats, background
    );

    const quietNoiseFrame =
      !background.suppressSpeech &&
      extracted.rms <= Math.max(this.config.energyKeepRms, preNoiseStats.rms * 2.2) &&
      extracted.peak <= Math.max(this.config.energyKeepPeak, preNoiseStats.peak * 2.8) &&
      energyProbability < this.config.externalEnergyKeepScore;

    // Update noise floor only from quiet room tone. Loud rejected audio must not
    // teach the adaptive floor that speech-level energy is the new silence.
    const shouldUpdateNoise =
      !this.lastStats?.speaking &&
      !frameDecision.speechCandidate &&
      background.label !== 'speech_like' &&
      quietNoiseFrame;

    // Re-observe with possible noise update
    const noiseStats = this.noise.observe(extracted, shouldUpdateNoise);

    // Final decision with updated noise stats
    const finalDecision = this.decisionFromScores(
      rawProbability, energyProbability, extracted, noiseStats, background
    );
    const playbackBargeCandidate = Boolean(runtime.aiSpeaking) &&
      finalDecision.probability >= this.config.bargeInThreshold &&
      extracted.rms >= this.config.bargeInRms &&
      extracted.peak >= this.config.bargeInPeak &&
      noiseStats.snrDb >= this.config.bargeInSnrDb;
    const fullDuplexBargeIn = Boolean(runtime.fullDuplexBargeIn || this.config.fullDuplexBargeIn);
    const machineDecision = runtime.aiSpeaking && !fullDuplexBargeIn && !playbackBargeCandidate
      ? {
          ...finalDecision,
          speechCandidate: false,
          keepSpeech: false,
          suppressed: true,
          playbackSuppressed: true
        }
      : finalDecision;

    // State machine processing
    const machineResult = this.machine.process(frame, machineDecision);

    // Assemble stats
    const stats = {
      ...machineResult.stats,
      probability: machineDecision.probability,
      rawProbability,
      instantRawProbability: instantRawProbability,
      energyProbability,
      rms: extracted.rms,
      peak: extracted.peak,
      zcr: extracted.zcr,
      spectralCentroid: extracted.spectralCentroid,
      spectralFlatness: extracted.spectralFlatness,
      bandEnergy: extracted.bandEnergy,
      speech: machineDecision.speechCandidate,
      keepSpeech: machineDecision.keepSpeech,
      suppressed: machineDecision.suppressed,
      playbackSuppressed: Boolean(machineDecision.playbackSuppressed),
      playbackBargeCandidate,
      fullDuplexBargeIn,
      guardedEnergyStart: machineDecision.guardedEnergyStart,
      guardedEnergyKeep: machineDecision.guardedEnergyKeep,
      background,
      noise: noiseStats,
      snrDb: noiseStats.snrDb,
      modelAvailable: this.model.available,
      mode: this.config.mode,
      externalAudioGuard: this.config.externalAudioGuard
    };

    // Barge-in detection
    const bargeEvent = this.barge.observe(stats, runtime);
    const events = [...machineResult.events];

    // Reset model state after speech ends for clean next segment
    if (events.some((event) => event.type === 'speech_end') && this.model.available) {
      this.model.resetState();
      this.smoothedRawProbability = 0;
    }

    if (bargeEvent) events.unshift(bargeEvent);
    this.lastStats = stats;

    return { stats, events };
  }

  forceFinalize(reason = 'manual_finalize') {
    const event = this.machine.forceEnd(reason);
    if (event && this.model.available) this.model.resetState();
    this.lastStats = null;
    this.smoothedRawProbability = 0;
    return event;
  }

  reset() {
    this.machine.resetAll();
    this.noise.reset();
    this.barge.reset();
    if (this.model.available) this.model.resetState();
    this.lastStats = null;
    this.smoothedRawProbability = 0;
  }
}

module.exports = VadPipeline;
