const BRACKET_LABEL_RE = /^\s*\[[^\]]+\]\s*$/;
const WORD_RE = /[\p{L}\p{N}]+/gu;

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
  'うーん',
  'うん',
  '嗯'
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
  'wow'
]);

function normalizeText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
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
  const words = normalized.split(' ');
  return words.length <= 2 && words.every((word) => FILLER_WORDS.has(word));
}

function shouldAcceptConversationTurn(transcript = {}, audioTurn = {}) {
  const text = String(transcript.text || '').trim();
  const normalized = normalizeText(text);
  const confidence = Number(transcript.language_probability);
  const languageProbability = Number.isFinite(confidence) ? confidence : null;
  const words = Array.isArray(transcript.words) && transcript.words.length
    ? transcript.words.length
    : textWords(text).length;
  const speechMs = Number(audioTurn.vad?.speechMs || 0);

  if (!text) {
    return { accepted: false, reason: 'empty_text', words, languageProbability };
  }

  if (isBracketLabel(text)) {
    return { accepted: false, reason: 'stt_bracket_label', words, languageProbability };
  }

  if (isFillerOnly(text)) {
    return { accepted: false, reason: 'filler_only', words, languageProbability };
  }

  if (words <= 1 && languageProbability !== null && languageProbability < 0.25 && !SHORT_ALLOWLIST.has(normalized)) {
    return { accepted: false, reason: 'low_confidence_short_turn', words, languageProbability };
  }

  if (words <= 1 && speechMs < 300 && !SHORT_ALLOWLIST.has(normalized)) {
    return { accepted: false, reason: 'too_short_uncertain_turn', words, languageProbability };
  }

  return { accepted: true, reason: 'accepted', words, languageProbability };
}

module.exports = { shouldAcceptConversationTurn, normalizeText };
