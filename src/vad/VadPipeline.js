const { clamp } = require('../audio/audioUtils');
const SileroModel = require('./SileroModel');
const FeatureExtractor = require('./FeatureExtractor');
const NoiseFloorEstimator = require('./NoiseFloorEstimator');
const BackgroundClassifier = require('./BackgroundClassifier');
const BargeInDetector = require('./BargeInDetector');
const VadStateMachine = require('./VadStateMachine');
function rangeScore(value, floor, target) { if (!Number.isFinite(value) || !Number.isFinite(target) || target <= floor) return 0; return clamp((value - floor) / (target - floor)); }
class VadPipeline {
  constructor(config = {}) { this.config = { ...config }; this.model = new SileroModel(this.config); this.features = new FeatureExtractor(this.config); this.noise = new NoiseFloorEstimator(this.config); this.classifier = new BackgroundClassifier(this.config); this.barge = new BargeInDetector(this.config); this.machine = new VadStateMachine(this.config); this.lastStats = null; }
  async load() { await this.model.load(); }
  updateConfig(next = {}) {
    this.config = { ...this.config, ...next };
    this.features = new FeatureExtractor(this.config);
    this.noise = new NoiseFloorEstimator(this.config);
    this.barge = new BargeInDetector(this.config);
    this.machine = new VadStateMachine(this.config);
    if (this.model.available) this.model.resetState();
    this.lastStats = null;
  }
  energyProbability(features, noiseStats) { const rmsStart = rangeScore(features.rms, noiseStats.rms, noiseStats.dynamicStartRms); const peakStart = rangeScore(features.peak, noiseStats.peak, noiseStats.dynamicStartPeak); const rmsLoud = rangeScore(features.rms, this.config.minRms, Math.max(this.config.energyStartRms, 0.05)); const peakLoud = rangeScore(features.peak, this.config.minPeak, Math.max(this.config.energyStartPeak, 0.14)); return clamp(Math.max(Math.min(rmsStart, peakStart), Math.min(rmsLoud, peakLoud))); }
  decisionFromScores(rawProbability, energyProbability, features, noiseStats, background) {
    const guarded = Boolean(this.config.externalAudioGuard);
    const probability = guarded ? rawProbability : Math.max(rawProbability, energyProbability);
    const startFloor = guarded ? Math.max(0.28, this.config.energyStartProbabilityFloor) : this.config.energyStartProbabilityFloor;
    const keepFloor = guarded ? Math.max(0.18, this.config.energyKeepProbabilityFloor) : this.config.energyKeepProbabilityFloor;
    const strongEnergy =
      probability >= startFloor &&
      features.rms >= noiseStats.dynamicStartRms &&
      features.peak >= noiseStats.dynamicStartPeak;
    const loudStart =
      probability >= (guarded ? 0.35 : 0) &&
      features.rms >= Math.max(this.config.energyStartRms, 0.05) &&
      features.peak >= Math.max(this.config.energyStartPeak, 0.14);
    const keepEnergy =
      probability >= keepFloor &&
      features.rms >= noiseStats.dynamicKeepRms &&
      features.peak >= noiseStats.dynamicKeepPeak;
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
    const hardExternalAudio = guarded && ['music_or_speaker_audio', 'background_music_texture', 'bass_or_room_audio'].includes(background.label);
    const nearFieldOverride = (guardedEnergyStart || guardedEnergyKeep) && !hardExternalAudio;
    const suppressed = Boolean(background.suppressSpeech && !nearFieldOverride && (guarded || (probability < 0.6 && noiseStats.snrDb < this.config.snrThresholdDb + 4)));
    const speechCandidate = !suppressed && (probability >= this.config.speechThreshold || (!guarded && (strongEnergy || loudStart)) || guardedEnergyStart);
    const keepSpeech = !suppressed && (probability >= this.config.silenceThreshold || (!guarded && keepEnergy) || guardedEnergyKeep);
    return { probability, speechCandidate, keepSpeech, suppressed, guardedEnergyStart, guardedEnergyKeep };
  }
  async processFrame(frame, runtime = {}) { const extracted = this.features.extract(frame); const preNoiseStats = this.noise.observe(extracted, false); const rawProbability = await this.model.predict(frame); const energyProbability = this.energyProbability(extracted, preNoiseStats); const preliminaryScore = this.config.externalAudioGuard ? rawProbability : Math.max(rawProbability, energyProbability); const background = this.classifier.classify(extracted, { speechScore: preliminaryScore, rawProbability, energyProbability, externalAudioGuard: this.config.externalAudioGuard, snrDb: preNoiseStats.snrDb, noiseRms: preNoiseStats.rms, externalEnergyStartScore: this.config.externalEnergyStartScore, externalEnergyStartRms: this.config.externalEnergyStartRms, externalEnergyStartPeak: this.config.externalEnergyStartPeak, externalEnergyStartSnrDb: this.config.externalEnergyStartSnrDb }); const frameDecision = this.decisionFromScores(rawProbability, energyProbability, extracted, preNoiseStats, background); const shouldUpdateNoise = !this.lastStats?.speaking && !frameDecision.speechCandidate && background.label !== 'speech_like'; const noiseStats = this.noise.observe(extracted, shouldUpdateNoise); const finalDecision = this.decisionFromScores(rawProbability, energyProbability, extracted, noiseStats, background); const machineResult = this.machine.process(frame, finalDecision); const stats = { ...machineResult.stats, probability: finalDecision.probability, rawProbability, energyProbability, rms: extracted.rms, peak: extracted.peak, zcr: extracted.zcr, spectralCentroid: extracted.spectralCentroid, spectralFlatness: extracted.spectralFlatness, bandEnergy: extracted.bandEnergy, speech: finalDecision.speechCandidate, keepSpeech: finalDecision.keepSpeech, suppressed: finalDecision.suppressed, guardedEnergyStart: finalDecision.guardedEnergyStart, guardedEnergyKeep: finalDecision.guardedEnergyKeep, background, noise: noiseStats, snrDb: noiseStats.snrDb, modelAvailable: this.model.available, mode: this.config.mode, externalAudioGuard: this.config.externalAudioGuard }; const bargeEvent = this.barge.observe(stats, runtime); const events = [...machineResult.events]; if (events.some((event) => event.type === 'speech_end') && this.model.available) this.model.resetState(); if (bargeEvent) events.unshift(bargeEvent); this.lastStats = stats; return { stats, events }; }
  forceFinalize(reason = 'manual_finalize') { const event = this.machine.forceEnd(reason); if (event && this.model.available) this.model.resetState(); this.lastStats = null; return event; }
  reset() { this.machine.resetAll(); this.noise.reset(); this.barge.reset(); if (this.model.available) this.model.resetState(); this.lastStats = null; }
}
module.exports = VadPipeline;

