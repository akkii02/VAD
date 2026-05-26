const { isLikelyIncomplete } = require('./SemanticRules');

const TERMINAL_PUNCTUATION_RE = /[.!?؟।。！？]$/u;
const QUESTION_PUNCTUATION_RE = /[?؟？]$/u;
const WORD_RE = /[\p{L}\p{M}\p{N}]+/gu;

function textStats(text) {
  const value = String(text || '').trim();
  return {
    text: value,
    chars: Array.from(value).length,
    words: (value.match(WORD_RE) || []).length,
    terminal: TERMINAL_PUNCTUATION_RE.test(value),
    question: QUESTION_PUNCTUATION_RE.test(value),
    trailingSoftPunctuation: /[,;:،؛…]$/u.test(value)
  };
}

class SemanticVad {
  constructor(options = {}) {
    this.minReadyWords = Number(options.minReadyWords || 6);
    this.minReadyChars = Number(options.minReadyChars || 32);
    this.minReadyAgeMs = Number(options.minReadyAgeMs || 900);
    this.longSpeechMs = Number(options.longSpeechMs || 2500);
    this.maxPendingMs = Number(options.maxPendingMs || 6000);
  }

  decide({ text, latestTurn, pendingStartedAt, now = Date.now() }) {
    const stats = textStats(text);
    const speechMs = Number(latestTurn?.vad?.speechMs || 0);
    const pendingAgeMs = pendingStartedAt ? now - pendingStartedAt : 0;

    if (!stats.text) return { ready: false, reason: 'empty_text', stats };

    if (pendingAgeMs >= this.maxPendingMs && stats.words >= 1) {
      return { ready: true, reason: 'max_pending_time', stats };
    }

    if (stats.question) return { ready: true, reason: 'question_punctuation', stats };

    if (isLikelyIncomplete(stats.text)) {
      return { ready: false, reason: 'incomplete_trailing_phrase', stats };
    }

    if (stats.terminal && (stats.words >= 2 || stats.chars >= 8)) {
      return { ready: true, reason: 'terminal_punctuation', stats };
    }

    if (stats.trailingSoftPunctuation) {
      return { ready: false, reason: 'soft_trailing_punctuation', stats };
    }

    if (stats.words <= 2 && speechMs <= 1200) {
      return { ready: true, reason: 'short_isolated_turn', stats };
    }

    if (speechMs >= this.longSpeechMs && stats.words >= this.minReadyWords) {
      return { ready: true, reason: 'long_single_turn', stats };
    }

    if ((stats.words >= this.minReadyWords && stats.chars >= 24) || stats.chars >= this.minReadyChars) {
      if (pendingAgeMs < this.minReadyAgeMs) {
        return {
          ready: false,
          reason: 'content_hold',
          holdMs: Math.max(0, this.minReadyAgeMs - pendingAgeMs),
          stats
        };
      }
      return { ready: true, reason: 'enough_content', stats };
    }

    return { ready: false, reason: 'possible_fragment', stats };
  }
}

module.exports = { SemanticVad, textStats };
