class BackgroundClassifier {
  classify(features, context = {}) {
    const score = Number(context.speechScore || 0); const raw = Number(context.rawProbability ?? score); const energyScore = Number(context.energyProbability || 0); const snr = Number(context.snrDb || 0); const peakToRms = features.rms > 0 ? features.peak / features.rms : 0; const guarded = Boolean(context.externalAudioGuard);
    const bands = features.bandEnergy || {};
    const totalBand = (bands.low || 0) + (bands.mid || 0) + (bands.high || 0) + 1e-12;
    const highRatio = (bands.high || 0) / totalBand;
    const lowRatio = (bands.low || 0) / totalBand;
    const guardedNearFieldEnergy =
      guarded &&
      energyScore >= Number(context.externalEnergyStartScore || 0.72) &&
      snr >= Number(context.externalEnergyStartSnrDb || 10) &&
      features.rms >= Number(context.externalEnergyStartRms || 0.012) &&
      features.peak >= Number(context.externalEnergyStartPeak || 0.028);
    if (guarded && raw >= 0.55 && (snr >= 4 || features.rms >= 0.01)) return { label: 'speech_like', suppressSpeech: false, confidence: Math.min(1, Math.max(raw, snr / 18)), reason: 'guarded_near_field_speech' };
    if (guardedNearFieldEnergy) return { label: 'speech_like', suppressSpeech: false, confidence: Math.min(1, Math.max(energyScore, snr / 18)), reason: 'guarded_energy_snr_near_field_speech' };
    if (guarded && raw < 0.82 && energyScore > raw + 0.12 && features.rms >= 0.006) return { label: 'external_audio_energy', suppressSpeech: true, confidence: 0.82, reason: 'energy_without_speech_model_confidence' };
    if (guarded && raw < 0.86 && features.spectralFlatness > 0.2 && highRatio > 0.12 && features.rms >= 0.0045) return { label: 'music_or_speaker_audio', suppressSpeech: true, confidence: 0.78, reason: 'music_like_spectrum_external_guard' };
    if (guarded && raw < 0.84 && lowRatio > 0.42 && features.spectralCentroid < 850 && features.rms >= 0.0045) return { label: 'bass_or_room_audio', suppressSpeech: true, confidence: 0.74, reason: 'low_frequency_external_audio' };
    if (guarded && raw < 0.78 && features.zcr > 0.08 && features.rms >= 0.0045) return { label: 'background_music_texture', suppressSpeech: true, confidence: 0.7, reason: 'non_speech_texture_external_guard' };
    const strongSpeech = score >= 0.5 || (!guarded && snr >= 10 && features.rms >= 0.012);
    if (strongSpeech) return { label: 'speech_like', suppressSpeech: false, confidence: Math.min(1, Math.max(score, snr / 18)), reason: 'speech_probability_or_snr' };
    if (features.peak >= 0.025 && peakToRms >= 8 && features.rms < 0.018) return { label: 'click_or_tap', suppressSpeech: true, confidence: 0.82, reason: 'short_transient_high_peak' };
    if (features.spectralCentroid < 450 && features.rms < 0.012) return { label: 'low_hum_or_fan', suppressSpeech: true, confidence: 0.72, reason: 'low_centroid_low_energy' };
    if (features.spectralFlatness > 0.5 && features.zcr > 0.16 && score < 0.35) return { label: 'broadband_noise', suppressSpeech: true, confidence: 0.7, reason: 'flat_spectrum_high_zcr' };
    if (features.spectralCentroid > 2600 && features.zcr > 0.18 && score < 0.38) return { label: 'keyboard_or_sharp_noise', suppressSpeech: true, confidence: 0.68, reason: 'bright_noise_low_speech_score' };
    if (features.rms < Math.max(0.004, Number(context.noiseRms || 0.0018) * 1.8)) return { label: 'silence_or_room_noise', suppressSpeech: false, confidence: 0.76, reason: 'near_noise_floor' };
    return { label: 'uncertain_audio', suppressSpeech: false, confidence: 0.45, reason: 'mixed_features' };
  }
}
module.exports = BackgroundClassifier;
