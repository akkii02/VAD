require('dotenv').config();
const path = require('path');
function number(name, fallback) { const value = Number(process.env[name]); return Number.isFinite(value) ? value : fallback; }
function bool(name, fallback = false) { const value = process.env[name]; return value === undefined ? fallback : /^true|1|yes$/i.test(String(value)); }
function elevenLabsVoiceId(value, fallback = 'JBFqnCBsd6RMkjVDRZzb') {
  const voiceId = String(value || '').trim();
  if (!voiceId || /^sk_[A-Za-z0-9_-]{20,}$/.test(voiceId)) return fallback;
  return voiceId;
}
function modeConfig(mode) {
  const normalized = String(mode || 'balanced').toLowerCase();
  const modes = {
    fast: { speechThreshold: 0.42, silenceThreshold: 0.3, onsetMs: 160, minSilenceMs: 520, maxSilenceMs: 950, shortCommandSilenceMs: 450, longTurnSilenceMs: 820, slowSpeakerSilenceMs: 1150 },
    balanced: { speechThreshold: 0.45, silenceThreshold: 0.3, onsetMs: 200, minSilenceMs: 900, maxSilenceMs: 1400, shortCommandSilenceMs: 1000, longTurnSilenceMs: 1150, slowSpeakerSilenceMs: 1500 },
    careful: { speechThreshold: 0.45, silenceThreshold: 0.3, onsetMs: 260, minSilenceMs: 1150, maxSilenceMs: 1900, shortCommandSilenceMs: 1200, longTurnSilenceMs: 1650, slowSpeakerSilenceMs: 2000 },
  };
  return { name: modes[normalized] ? normalized : 'balanced', ...(modes[normalized] || modes.balanced) };
}
function buildConfig(overrides = {}) {
  const mode = modeConfig(overrides.mode || process.env.VAD_MODE);
  const sampleRate = number('VAD_SAMPLE_RATE', 16000);
  const frameSize = number('VAD_FRAME_SIZE', 512);
  const frameMs = Math.round((frameSize / sampleRate) * 1000);
  const semanticLlmProvider = String(overrides.semanticLlmProvider || process.env.SEMANTIC_LLM_PROVIDER || 'gemini').toLowerCase();
  const configuredSemanticLlmModel = overrides.semanticLlmModel || process.env.SEMANTIC_LLM_MODEL || '';
  const staleGrokModel = semanticLlmProvider === 'grok' && (/^gemini/i.test(configuredSemanticLlmModel) || configuredSemanticLlmModel === 'grok-3-mini');
  const semanticLlmModel = configuredSemanticLlmModel && !staleGrokModel
    ? configuredSemanticLlmModel
    : semanticLlmProvider === 'grok' ? 'grok-4.3' : 'gemini-3-flash-preview';
  return {
    port: number('PORT', 3200), modelPath: path.resolve(process.cwd(), process.env.VAD_MODEL_PATH || 'models/silero_vad.onnx'), mode: mode.name,
    emitEveryFrame: bool('VAD_EMIT_EVERY_FRAME', false), debugFrameLog: bool('VAD_DEBUG_FRAME_LOG', false), externalAudioGuard: bool('VAD_EXTERNAL_AUDIO_GUARD', true), logEveryNFrames: Math.max(1, number('VAD_LOG_EVERY_N_FRAMES', 3)), sampleRate, frameSize, frameMs,
    elevenLabsSttEnabled: bool('ELEVENLABS_STT_ENABLED', true), elevenLabsSttModel: process.env.ELEVENLABS_STT_MODEL || 'scribe_v2', conversationWebhookUrl: process.env.CONVERSATION_WEBHOOK_URL || '',
    sarvamLlmEnabled: bool('SARVAM_LLM_ENABLED', true), sarvamBaseUrl: process.env.SARVAM_BASE_URL || 'https://api.sarvam.ai', sarvamLlmModel: process.env.SARVAM_LLM_MODEL || 'sarvam-m', sarvamLlmTimeoutMs: number('SARVAM_LLM_TIMEOUT_MS', 30000), sarvamLlmMaxTokens: number('SARVAM_LLM_MAX_TOKENS', 320), sarvamLlmStream: bool('SARVAM_LLM_STREAM', true),
    elevenLabsTtsEnabled: bool('ELEVENLABS_TTS_ENABLED', true), elevenLabsTtsVoiceId: elevenLabsVoiceId(process.env.ELEVENLABS_TTS_VOICE_ID), elevenLabsTtsModel: process.env.ELEVENLABS_TTS_MODEL || 'eleven_multilingual_v2', elevenLabsTtsOutputFormat: process.env.ELEVENLABS_TTS_OUTPUT_FORMAT || 'mp3_44100_128', elevenLabsTtsTimeoutMs: number('ELEVENLABS_TTS_TIMEOUT_MS', 30000), elevenLabsTtsChunkChars: number('ELEVENLABS_TTS_CHUNK_CHARS', 900),
    semanticHoldMs: number('SEMANTIC_HOLD_MS', 2500), semanticIncompleteHoldMs: number('SEMANTIC_INCOMPLETE_HOLD_MS', 6000), semanticMinReadyWords: number('SEMANTIC_MIN_READY_WORDS', 6), semanticMinReadyChars: number('SEMANTIC_MIN_READY_CHARS', 32), semanticMinReadyAgeMs: number('SEMANTIC_MIN_READY_AGE_MS', 900), semanticLongSpeechMs: number('SEMANTIC_LONG_SPEECH_MS', 2500), semanticMaxPendingMs: number('SEMANTIC_MAX_PENDING_MS', 9000),
    semanticLlmEnabled: bool('SEMANTIC_LLM_ENABLED', true), semanticLlmProvider, semanticLlmModel, semanticLlmEndpoint: process.env.SEMANTIC_LLM_ENDPOINT || '', semanticLlmTimeoutMs: number('SEMANTIC_LLM_TIMEOUT_MS', 4500),
    preRollMs: number('VAD_PRE_ROLL_MS', 300), postRollMs: number('VAD_POST_ROLL_MS', 160), maxTurnMs: number('VAD_MAX_TURN_MS', 15000),
    speechThreshold: number('VAD_SPEECH_THRESHOLD', mode.speechThreshold), silenceThreshold: number('VAD_SILENCE_THRESHOLD', mode.silenceThreshold), onsetMs: number('VAD_ONSET_MS', mode.onsetMs),
    pauseCandidateMs: number('VAD_PAUSE_CANDIDATE_MS', 400), resumeMs: number('VAD_RESUME_MS', 220), minSilenceMs: number('VAD_MIN_SILENCE_MS', mode.minSilenceMs), maxSilenceMs: number('VAD_MAX_SILENCE_MS', mode.maxSilenceMs),
    shortCommandSilenceMs: number('VAD_SHORT_COMMAND_SILENCE_MS', mode.shortCommandSilenceMs), longTurnSilenceMs: number('VAD_LONG_TURN_SILENCE_MS', mode.longTurnSilenceMs), slowSpeakerSilenceMs: number('VAD_SLOW_SPEAKER_SILENCE_MS', mode.slowSpeakerSilenceMs), pausePaddingMs: number('VAD_PAUSE_PADDING_MS', 60),
    minValidSpeechMs: number('VAD_MIN_VALID_SPEECH_MS', 650), minValidSpeechDensity: number('VAD_MIN_VALID_SPEECH_DENSITY', 0.5), minShortSpeechMs: number('VAD_MIN_SHORT_SPEECH_MS', 240), minShortSpeechDensity: number('VAD_MIN_SHORT_SPEECH_DENSITY', 0.28), minShortPeakSpeechScore: number('VAD_MIN_SHORT_PEAK_SPEECH_SCORE', 0.65), maxPauseResumeCount: number('VAD_MAX_PAUSE_RESUME_COUNT', 10),
    minRms: number('VAD_MIN_RMS', 0.0018), minPeak: number('VAD_MIN_PEAK', 0.0055), energyStartRms: number('VAD_ENERGY_START_RMS', 0.018), energyKeepRms: number('VAD_ENERGY_KEEP_RMS', 0.008), energyStartPeak: number('VAD_ENERGY_START_PEAK', 0.045), energyKeepPeak: number('VAD_ENERGY_KEEP_PEAK', 0.022),
    energyStartProbabilityFloor: number('VAD_ENERGY_START_PROB_FLOOR', 0.02), energyKeepProbabilityFloor: number('VAD_ENERGY_KEEP_PROB_FLOOR', 0.03),
    externalEnergyStartScore: number('VAD_EXTERNAL_ENERGY_START_SCORE', 0.72), externalEnergyKeepScore: number('VAD_EXTERNAL_ENERGY_KEEP_SCORE', 0.38), externalEnergyStartRms: number('VAD_EXTERNAL_ENERGY_START_RMS', 0.012), externalEnergyKeepRms: number('VAD_EXTERNAL_ENERGY_KEEP_RMS', 0.0075), externalEnergyStartPeak: number('VAD_EXTERNAL_ENERGY_START_PEAK', 0.028), externalEnergyKeepPeak: number('VAD_EXTERNAL_ENERGY_KEEP_PEAK', 0.018), externalEnergyStartSnrDb: number('VAD_EXTERNAL_ENERGY_START_SNR_DB', 10), externalEnergyKeepSnrDb: number('VAD_EXTERNAL_ENERGY_KEEP_SNR_DB', 6),
    snrThresholdDb: number('VAD_SNR_THRESHOLD_DB', 8), keepSnrDb: number('VAD_KEEP_SNR_DB', 4), noiseAlpha: number('VAD_NOISE_ALPHA', 0.985), noiseAlphaUp: number('VAD_NOISE_ALPHA_UP', 0.92), noiseMultiplier: number('VAD_NOISE_MULTIPLIER', 3),
    fullDuplexBargeIn: bool('VAD_FULL_DUPLEX_BARGE_IN', false), bargeInThreshold: number('VAD_BARGE_IN_THRESHOLD', 0.65), bargeInRms: number('VAD_BARGE_IN_RMS', 0.05), bargeInPeak: number('VAD_BARGE_IN_PEAK', 0.14), bargeInSnrDb: number('VAD_BARGE_IN_SNR_DB', 10), bargeInOnsetMs: number('VAD_BARGE_IN_ONSET_MS', 150),
    ...overrides,
  };
}
module.exports = { buildConfig, modeConfig };
