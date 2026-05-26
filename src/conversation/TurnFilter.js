const BRACKET_LABEL_RE = /^\s*\[[^\]]+\]\s*$/;
const WORD_RE = /[\p{L}\p{M}\p{N}]+/gu;

const FILLER_WORDS = new Set([
  'um',
  'uh',
  'umm',
  'hmm',
  'hm',
  'mmm',
  'mm',
  'ah',
  'eh',
  'huh',
  'uhh',
  'er',
  'erm',
  '\u0909\u092e',
  '\u0909\u092e\u094d',
  '\u0909\u092e\u094d\u092e',
  'うーん',
  'うん',
  '嗯'
]);

const FILLER_COMPACT_WORDS = new Set([
  '\u0909\u092e\u092e'
]);

const SHORT_ALLOWLIST = new Set([
  'hello',
  'hi',
  'hey',
  'yes',
  'no',
  'ok',
  'okay',
  'stop',
  'cancel',
  'thanks',
  'wow',
  'ai',
  'ml'
]);

function removeBracketLabels(text) {
  return String(text || '')
    .replace(/\s*\[[^\]]+\]\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function removeTrailingFillers(text) {
  let cleaned = String(text || '').trim();
  const trailingFillerRe = /(?:^|\s)(um+|uh+|hmm+|hm+|mmm+|mm+|ah+|eh+|er+|erm+|huh+)[.!?…]*$/iu;
  while (trailingFillerRe.test(cleaned)) {
    cleaned = cleaned.replace(trailingFillerRe, '').replace(/\s+/g, ' ').trim();
  }
  return cleaned;
}

function normalizeText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function textWords(text) {
  return String(text || '').match(WORD_RE) || [];
}

function isBracketLabel(text) {
  return BRACKET_LABEL_RE.test(String(text || ''));
}

function isFillerOnly(text) {
  const normalized = normalizeText(text);
  if (!normalized) return false;
  if (FILLER_COMPACT_WORDS.has(normalized.replace(/\s+/g, ''))) return true;
  const words = normalized.split(' ');
  return words.length <= 2 && words.every((word) => FILLER_WORDS.has(word));
}

function shouldAcceptConversationTurn(transcript = {}, audioTurn = {}, options = {}) {
  const text = String(transcript.text || '').trim();
  const cleanedText = removeTrailingFillers(removeBracketLabels(text));
  const normalized = normalizeText(cleanedText);
  const confidence = Number(transcript.language_probability);
  const languageProbability = Number.isFinite(confidence) ? confidence : null;
  const words = Array.isArray(transcript.words) && transcript.words.length
    ? transcript.words.length
    : textWords(cleanedText).length;
  const speechMs = Number(audioTurn.vad?.speechMs || 0);

  if (!text) {
    return { accepted: false, reason: 'empty_text', cleanedText, words, languageProbability };
  }

  if (isBracketLabel(text)) {
    return { accepted: false, reason: 'stt_bracket_label', cleanedText, words, languageProbability };
  }

  if (!cleanedText) {
    return { accepted: false, reason: 'empty_after_cleanup', cleanedText, words, languageProbability };
  }

  if (isFillerOnly(cleanedText)) {
    return { accepted: false, reason: 'filler_only', cleanedText, words, languageProbability };
  }

  if (words <= 3 && languageProbability !== null && languageProbability < 0.4 && !SHORT_ALLOWLIST.has(normalized) && !options.allowShortContinuation) {
    return { accepted: false, reason: 'low_confidence_short_phrase', cleanedText, words, languageProbability };
  }

  if (words <= 3 && languageProbability !== null && languageProbability < 0.18 && !SHORT_ALLOWLIST.has(normalized)) {
    return { accepted: false, reason: 'very_low_confidence_short_phrase', cleanedText, words, languageProbability };
  }

  if (words <= 1 && languageProbability !== null && languageProbability < 0.25 && !SHORT_ALLOWLIST.has(normalized) && !options.allowShortContinuation) {
    return { accepted: false, reason: 'low_confidence_short_turn', cleanedText, words, languageProbability };
  }

  if (words <= 3 && languageProbability !== null && languageProbability < 0.25 && !SHORT_ALLOWLIST.has(normalized) && !options.allowShortContinuation) {
    return { accepted: false, reason: 'low_confidence_short_phrase', cleanedText, words, languageProbability };
  }

  if (words <= 1 && speechMs < 300 && !SHORT_ALLOWLIST.has(normalized) && !options.allowShortContinuation) {
    return { accepted: false, reason: 'too_short_uncertain_turn', cleanedText, words, languageProbability };
  }

  return { accepted: true, reason: 'accepted', cleanedText, words, languageProbability };
}

module.exports = { shouldAcceptConversationTurn, normalizeText, removeBracketLabels, removeTrailingFillers };
