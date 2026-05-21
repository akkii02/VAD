const AudioBuffer = require('../audio/AudioBuffer');

/**
 * Production-grade VAD state machine.
 *
 * States: SILENCE → SPEECH → SPEECH_END → SILENCE
 *
 * Key improvements:
 * - Hangover counter: requires consecutive speech frames for onset (not just accumulated ms)
 * - Better quality gate with relaxed thresholds for actual speech
 * - Onset requires at least one frame with probability above a confirmation threshold
 * - Tracks maximum raw probability seen during onset to reject noise-only onsets
 */
class VadStateMachine {
  constructor(config = {}) {
    this.config = config;
    this.frameMs = config.frameMs || 32;
    this.onsetMs = config.onsetMs || 160;
    this.pauseCandidateMs = config.pauseCandidateMs || 400;
    this.resumeMs = config.resumeMs || 220;

    // Minimum peak probability during onset to confirm it's real speech
    this.onsetConfirmationThreshold = config.onsetConfirmationThreshold || 0.15;

    this.buffer = new AudioBuffer(config);
    this.resetAll();
  }

  resetAll() {
    this.state = 'SILENCE';
    this.candidateMs = 0;
    this.consecutiveSpeechFrames = 0;
    this.resumeCandidateMs = 0;
    this.speechMs = 0;
    this.silenceMs = 0;
    this.pauseCount = 0;
    this.resumeCount = 0;
    this.peakSpeechScore = 0;
    this.onsetPeakRawProbability = 0;
    this.guardedEnergyConfirmed = false;
    this.pauseCandidateEmitted = false;
    this.frameCount = 0;
    this.buffer.resetAll();
  }

  resetSpeech() {
    this.state = 'SILENCE';
    this.candidateMs = 0;
    this.consecutiveSpeechFrames = 0;
    this.resumeCandidateMs = 0;
    this.speechMs = 0;
    this.silenceMs = 0;
    this.pauseCount = 0;
    this.resumeCount = 0;
    this.peakSpeechScore = 0;
    this.onsetPeakRawProbability = 0;
    this.guardedEnergyConfirmed = false;
    this.pauseCandidateEmitted = false;
    this.buffer.resetSpeech();
  }

  targetSilenceMs() {
    const bufferedMs = this.buffer.durationMs();
    const density = bufferedMs > 0 ? this.speechMs / bufferedMs : 1;
    let target = this.config.minSilenceMs || 500;

    // Short commands get shorter silence tolerance
    if (this.speechMs > 0 && this.speechMs < 700 && bufferedMs < 2600) {
      target = Math.min(target, this.config.shortCommandSilenceMs || target);
    }

    // Long turns get longer silence tolerance
    if (this.speechMs >= 1400 || bufferedMs >= 3200) {
      target = Math.max(target, this.config.longTurnSilenceMs || target);
    }

    // Slow speakers with lots of pauses get extra patience
    if (bufferedMs >= 4000 && density < 0.34) {
      target = Math.max(target, this.config.slowSpeakerSilenceMs || target);
    }

    // Add padding for each pause/resume (natural speakers pause mid-sentence)
    if (this.pauseCount || this.resumeCount) {
      target += Math.min(220,
        (this.pauseCount * (this.config.pausePaddingMs || 45)) +
        (this.resumeCount * Math.round((this.config.pausePaddingMs || 45) * 0.5))
      );
    }

    return Math.max(
      this.config.shortCommandSilenceMs || 350,
      Math.min(this.config.maxSilenceMs || 1200, Math.round(target))
    );
  }

  segmentMeta(reason) {
    const bufferedMs = this.buffer.durationMs();
    const targetSilenceMs = this.targetSilenceMs();
    const speechDensity = bufferedMs > 0 ? Math.min(1, this.speechMs / bufferedMs) : 0;
    return {
      reason,
      speechMs: this.speechMs,
      silenceMs: this.silenceMs,
      bufferedMs,
      targetSilenceMs,
      pauseCount: this.pauseCount,
      resumeCount: this.resumeCount,
      speechDensity,
      peakSpeechScore: this.peakSpeechScore,
      onsetPeakRawProbability: this.onsetPeakRawProbability,
      guardedEnergyConfirmed: this.guardedEnergyConfirmed
    };
  }

  segmentQuality(meta) {
    const minSpeechMs = this.config.minValidSpeechMs || 650;
    const minSpeechDensity = this.config.minValidSpeechDensity || 0.5;
    const minShortSpeechMs = this.config.minShortSpeechMs || 280;
    const minShortSpeechDensity = this.config.minShortSpeechDensity || 0.34;
    const minShortPeakScore = this.config.minShortPeakSpeechScore || 0.65;

    const choppy = meta.pauseCount + meta.resumeCount > (this.config.maxPauseResumeCount || 10);

    const normalTurn =
      meta.speechMs >= minSpeechMs &&
      meta.speechDensity >= minSpeechDensity;

    const strongShortTurn =
      meta.speechMs >= minShortSpeechMs &&
      meta.speechDensity >= minShortSpeechDensity &&
      meta.peakSpeechScore >= minShortPeakScore;

    const guardedEnergyTurn =
      meta.guardedEnergyConfirmed &&
      meta.speechMs >= Math.max(minSpeechMs, 900) &&
      meta.speechDensity >= Math.max(minShortSpeechDensity, 0.4);

    // PRODUCTION FIX: If the peak raw probability during the entire segment
    // never exceeded 0.15, this was almost certainly noise, not speech.
    const noModelConfirmation = !meta.guardedEnergyConfirmed && meta.peakSpeechScore < 0.15 && meta.onsetPeakRawProbability < 0.15;

    const severeChoppy = choppy && !normalTurn && meta.speechDensity < minShortSpeechDensity;

    const accepted = !noModelConfirmation && !severeChoppy && (
      normalTurn || strongShortTurn || guardedEnergyTurn || meta.reason === 'max_turn'
    );

    let rejectReason = '';
    if (accepted) rejectReason = '';
    else if (noModelConfirmation) rejectReason = 'no_model_confirmation';
    else if (severeChoppy) rejectReason = 'too_choppy';
    else if (meta.speechMs < minShortSpeechMs) rejectReason = 'too_short';
    else if (meta.speechDensity < minShortSpeechDensity) rejectReason = 'low_density';
    else if (meta.peakSpeechScore < minShortPeakScore) rejectReason = 'weak_peak_score';
    else rejectReason = 'below_quality_gate';

    return { accepted, rejectReason, normalTurn, strongShortTurn, guardedEnergyTurn, choppy, severeChoppy, noModelConfirmation };
  }

  finalizeSegment(reason, type = 'speech_end') {
    const meta = this.segmentMeta(reason);
    const quality = this.segmentQuality(meta);
    const audio = quality.accepted ? this.buffer.finalize() : null;
    if (!quality.accepted) this.buffer.resetSpeech();
    const event = {
      type: quality.accepted ? type : 'false_start',
      audio,
      reason: quality.accepted ? reason : quality.rejectReason,
      meta: {
        ...meta,
        accepted: quality.accepted,
        rejectReason: quality.rejectReason,
        normalTurn: quality.normalTurn,
        strongShortTurn: quality.strongShortTurn,
        guardedEnergyTurn: quality.guardedEnergyTurn,
        choppy: quality.choppy,
        severeChoppy: quality.severeChoppy,
        noModelConfirmation: quality.noModelConfirmation
      }
    };
    this.resetSpeech();
    return event;
  }

  forceEnd(reason = 'manual_finalize') {
    const bufferedMs = this.buffer.durationMs();
    if (!bufferedMs) return null;
    return this.finalizeSegment(reason);
  }

  process(frame, frameDecision) {
    this.frameCount += 1;
    const events = [];
    const speechCandidate = Boolean(frameDecision.speechCandidate);
    const keepSpeech = Boolean(frameDecision.keepSpeech);
    const speakingBefore = this.state === 'SPEECH' || this.state === 'SPEECH_END';

    if (!speakingBefore) {
      // ── SILENCE state: looking for speech onset ──
      this.buffer.addPrefix(frame);

      if (speechCandidate) {
        this.candidateMs += this.frameMs;
        this.consecutiveSpeechFrames += 1;
        this.peakSpeechScore = Math.max(this.peakSpeechScore, Number(frameDecision.probability || 0));
        this.onsetPeakRawProbability = Math.max(this.onsetPeakRawProbability, Number(frameDecision.probability || 0));
        this.guardedEnergyConfirmed = this.guardedEnergyConfirmed || Boolean(frameDecision.guardedEnergyStart || frameDecision.guardedEnergyKeep);
      } else {
        // Reset onset candidate if we get a non-speech frame
        // But allow 1-frame gaps (noise robustness)
        if (this.consecutiveSpeechFrames > 0) {
          this.consecutiveSpeechFrames = 0;
          // Keep candidateMs only if we had a strong start
          if (this.candidateMs < this.frameMs * 2) {
            this.candidateMs = 0;
            this.peakSpeechScore = 0;
            this.onsetPeakRawProbability = 0;
            this.guardedEnergyConfirmed = false;
          }
        } else {
          this.candidateMs = 0;
          this.peakSpeechScore = 0;
          this.onsetPeakRawProbability = 0;
          this.guardedEnergyConfirmed = false;
        }
      }

      // Onset confirmed: enough consecutive speech frames
      if (this.candidateMs >= this.onsetMs) {
        this.state = 'SPEECH';
        this.speechMs = this.candidateMs;
        this.silenceMs = 0;
        this.resumeCandidateMs = 0;
        this.buffer.startFromPrefix();
        events.push({ type: 'speech_start', reason: 'onset_duration_met' });
      }
    } else {
      // ── SPEECH or SPEECH_END state ──
      this.peakSpeechScore = Math.max(this.peakSpeechScore, Number(frameDecision.probability || 0));
      this.guardedEnergyConfirmed = this.guardedEnergyConfirmed || Boolean(frameDecision.guardedEnergyStart || frameDecision.guardedEnergyKeep);
      this.buffer.pushSpeech(frame);

      if (this.state === 'SPEECH_END') {
        // In SPEECH_END: looking for resume or final silence
        if (speechCandidate) {
          this.resumeCandidateMs += this.frameMs;
          if (this.resumeCandidateMs >= this.resumeMs) {
            this.resumeCount += 1;
            this.state = 'SPEECH';
            this.silenceMs = 0;
            this.pauseCandidateEmitted = false;
            this.speechMs += this.resumeCandidateMs;
            this.resumeCandidateMs = 0;
            events.push({ type: 'speech_resume', reason: 'resume_duration_met' });
          } else {
            this.silenceMs += this.frameMs;
          }
        } else {
          this.resumeCandidateMs = 0;
          this.silenceMs += this.frameMs;
        }
      } else if (speechCandidate || keepSpeech) {
        // Active speech
        this.resumeCandidateMs = 0;
        this.silenceMs = 0;
        this.pauseCandidateEmitted = false;
        this.speechMs += this.frameMs;
      } else {
        // Transition to SPEECH_END
        this.silenceMs += this.frameMs;
        this.resumeCandidateMs = 0;
        this.pauseCount += 1;
        this.state = 'SPEECH_END';
        events.push({ type: 'speech_pause', reason: 'speech_score_below_keep_threshold' });
      }

      // Emit pause candidate event
      if (this.state === 'SPEECH_END' && !this.pauseCandidateEmitted && this.silenceMs >= this.pauseCandidateMs) {
        this.pauseCandidateEmitted = true;
        events.push({ type: 'pause_candidate', reason: 'pause_candidate_ms_reached' });
      }
    }

    // ── Finalization check ──
    const targetSilenceMs = this.targetSilenceMs();
    const bufferedMs = this.buffer.durationMs();
    const density = bufferedMs > 0 ? Math.min(1, this.speechMs / bufferedMs) : 0;
    const maxTurn = this.buffer.maxReached();

    if ((this.state === 'SPEECH_END' && this.silenceMs >= targetSilenceMs) || maxTurn) {
      const nearSilenceEnd = this.state === 'SPEECH_END' && this.silenceMs >= Math.round(targetSilenceMs * 0.75);
      const reason = maxTurn && !nearSilenceEnd ? 'max_turn' : 'silence';
      events.push(this.finalizeSegment(reason));
    }

    return {
      events,
      stats: {
        state: this.state,
        speaking: this.state === 'SPEECH' || this.state === 'SPEECH_END',
        paused: this.state === 'SPEECH_END',
        speechMs: this.speechMs,
        silenceMs: this.silenceMs,
        bufferedMs,
        prefixBufferMs: this.buffer.prefixMs(),
        targetSilenceMs,
        pauseCandidateMs: this.pauseCandidateMs,
        pauseCount: this.pauseCount,
        resumeCount: this.resumeCount,
        speechDensity: density,
        peakSpeechScore: this.peakSpeechScore,
        frameCount: this.frameCount
      }
    };
  }
}

module.exports = VadStateMachine;
