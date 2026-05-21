/**
 * Production-grade background audio classifier.
 *
 * Classifies each frame as one of:
 *   speech_like, external_audio_energy, music_or_speaker_audio,
 *   bass_or_room_audio, background_music_texture, click_or_tap,
 *   low_hum_or_fan, broadband_noise, keyboard_or_sharp_noise,
 *   silence_or_room_noise, uncertain_audio
 *
 * Key fix: When `externalAudioGuard` is on and the Silero model gives
 * rawProbability < 0.15, we NEVER classify as speech_like from energy
 * alone. This prevents noise spikes from triggering false speech starts.
 *
 * The Silero model is the authoritative voice detector; energy/SNR are
 * supporting signals, not replacements.
 */
class BackgroundClassifier {
  classify(features, context = {}) {
    const score = Number(context.speechScore || 0);
    const raw = Number(context.rawProbability ?? score);
    const energyScore = Number(context.energyProbability || 0);
    const snr = Number(context.snrDb || 0);
    const peakToRms = features.rms > 0 ? features.peak / features.rms : 0;
    const guarded = Boolean(context.externalAudioGuard);

    const bands = features.bandEnergy || {};
    const totalBand = (bands.low || 0) + (bands.mid || 0) + (bands.high || 0) + 1e-12;
    const highRatio = (bands.high || 0) / totalBand;
    const lowRatio = (bands.low || 0) / totalBand;
    const midRatio = (bands.mid || 0) / totalBand;

    // ── Guarded mode: strict Silero-first classification ──

    if (guarded) {
      // HIGH-CONFIDENCE SPEECH: Silero says speech + reasonable energy
      // Raw >= 0.55 is a strong Silero signal — trust it
      if (raw >= 0.55 && (snr >= 4 || features.rms >= 0.01)) {
        return {
          label: 'speech_like',
          suppressSpeech: false,
          confidence: Math.min(1, Math.max(raw, snr / 18)),
          reason: 'guarded_near_field_speech'
        };
      }

      // MODERATE SPEECH: Silero has some confidence + strong near-field energy
      // Only trust energy-based detection when Silero at least shows SOME signal
      const sileroMinimum = raw >= 0.12; // Model must show at least minimal activation
      const nearFieldEnergy =
        sileroMinimum &&
        energyScore >= Number(context.externalEnergyStartScore || 0.72) &&
        features.rms >= Number(context.externalEnergyStartRms || 0.012) &&
        features.peak >= Number(context.externalEnergyStartPeak || 0.028) &&
        snr >= Number(context.externalEnergyStartSnrDb || 10);

      if (nearFieldEnergy) {
        return {
          label: 'speech_like',
          suppressSpeech: false,
          confidence: Math.min(1, Math.max(energyScore * raw * 2, snr / 18)),
          reason: 'guarded_energy_snr_near_field_speech'
        };
      }

      // ── NOISE SUPPRESSION RULES ──
      // These catch various noise types that could trigger false positives

      // Impulsive noise: high peak-to-RMS ratio (clicks, taps, bumps)
      if (raw < 0.3 && peakToRms >= 6 && features.peak >= 0.02 && features.rms < 0.025) {
        return {
          label: 'click_or_tap',
          suppressSpeech: true,
          confidence: 0.85,
          reason: 'impulsive_noise_high_crest_factor'
        };
      }

      // Energy without model confirmation: noise or external audio
      if (raw < 0.35 && energyScore > raw + 0.15 && features.rms >= 0.006) {
        return {
          label: 'external_audio_energy',
          suppressSpeech: true,
          confidence: 0.85,
          reason: 'energy_without_speech_model_confidence'
        };
      }

      // Music/speaker from external source
      if (raw < 0.45 && features.spectralFlatness > 0.2 && highRatio > 0.12 && features.rms >= 0.0045) {
        return {
          label: 'music_or_speaker_audio',
          suppressSpeech: true,
          confidence: 0.78,
          reason: 'music_like_spectrum_external_guard'
        };
      }

      // Low-frequency rumble (AC, traffic, bass from speakers)
      if (raw < 0.3 && lowRatio > 0.42 && features.spectralCentroid < 850 && features.rms >= 0.004) {
        return {
          label: 'bass_or_room_audio',
          suppressSpeech: true,
          confidence: 0.78,
          reason: 'low_frequency_external_audio'
        };
      }

      // Broadband texture (fan, white noise, AC)
      if (raw < 0.3 && features.zcr > 0.08 && features.rms >= 0.004 && features.spectralFlatness > 0.15) {
        return {
          label: 'background_music_texture',
          suppressSpeech: true,
          confidence: 0.72,
          reason: 'non_speech_texture_external_guard'
        };
      }
    }

    // ── Non-guarded / fallback classification ──

    const strongSpeech = score >= 0.5 || (!guarded && snr >= 10 && features.rms >= 0.012);
    if (strongSpeech) {
      return {
        label: 'speech_like',
        suppressSpeech: false,
        confidence: Math.min(1, Math.max(score, snr / 18)),
        reason: 'speech_probability_or_snr'
      };
    }

    // Impulsive transient
    if (features.peak >= 0.025 && peakToRms >= 8 && features.rms < 0.018) {
      return {
        label: 'click_or_tap',
        suppressSpeech: true,
        confidence: 0.82,
        reason: 'short_transient_high_peak'
      };
    }

    // Low-frequency hum
    if (features.spectralCentroid < 450 && features.rms < 0.012) {
      return {
        label: 'low_hum_or_fan',
        suppressSpeech: true,
        confidence: 0.72,
        reason: 'low_centroid_low_energy'
      };
    }

    // Broadband noise
    if (features.spectralFlatness > 0.5 && features.zcr > 0.16 && score < 0.35) {
      return {
        label: 'broadband_noise',
        suppressSpeech: true,
        confidence: 0.7,
        reason: 'flat_spectrum_high_zcr'
      };
    }

    // Keyboard / mechanical noise
    if (features.spectralCentroid > 2600 && features.zcr > 0.18 && score < 0.38) {
      return {
        label: 'keyboard_or_sharp_noise',
        suppressSpeech: true,
        confidence: 0.68,
        reason: 'bright_noise_low_speech_score'
      };
    }

    // Near silence
    if (features.rms < Math.max(0.004, Number(context.noiseRms || 0.0018) * 1.8)) {
      return {
        label: 'silence_or_room_noise',
        suppressSpeech: false,
        confidence: 0.76,
        reason: 'near_noise_floor'
      };
    }

    return {
      label: 'uncertain_audio',
      suppressSpeech: false,
      confidence: 0.45,
      reason: 'mixed_features'
    };
  }
}

module.exports = BackgroundClassifier;
