const TRAILING_WORD_RE = /[\p{L}\p{M}\p{N}]+/gu;

const INCOMPLETE_TRAILING_WORDS = new Set([
  // English and common code-mixed endings.
  'a',
  'an',
  'the',
  'and',
  'or',
  'but',
  'about',
  'from',
  'for',
  'to',
  'of',
  'in',
  'on',
  'at',
  'with',
  'without',
  'because',
  'if',
  'when',
  'while',
  'also',
  'i',
  'my',
  'your',
  'his',
  'her',
  'their',
  '\u0914\u0930',
  '\u092f\u093e',
  '\u0932\u0947\u0915\u093f\u0928',
  '\u092a\u0930',
  '\u0915\u093f',
  '\u0915\u0940',
  '\u0915\u093e',
  '\u0915\u0947',
  '\u0915\u094b',
  '\u0938\u0947',
  '\u092e\u0947\u0902',
  '\u092e\u0941\u091d\u0947',
  '\u0924\u0941\u092e\u094d\u0939\u0947\u0902',
  '\u0905\u0917\u0930',
  '\u091c\u092c',
  '\u0915\u094d\u092f\u094b\u0902\u0915\u093f',
  '\u0906\u092a',
  '\u0924\u0941\u092e',
  '\u092e\u0948\u0902',
  '\u0928\u093e',
  '\u0906\u0923\u093f',
  '\u0915\u093f\u0902\u0935\u093e',
  '\u092a\u0923',
  '\u091a\u093e',
  '\u091a\u0940',
  '\u091a\u0947',
  '\u092e\u0927\u094d\u092f\u0947',
  '\u092a\u093e\u0938\u0942\u0928',
  '\u0938\u093e\u0920\u0940',
  '\u092e\u0932\u093e',
  '\u0924\u0941\u0932\u093e',
  '\u091c\u0930',
  '\u0924\u0947\u0935\u094d\u0939\u093e',
  // Hindi/Marathi style connectors and continuations.
  'और',
  'या',
  'लेकिन',
  'पर',
  'कि',
  'की',
  'का',
  'के',
  'को',
  'से',
  'में',
  'मुझे',
  'तुम्हें',
  'क्या',
  'अगर',
  'जब',
  'क्योंकि',
  'आणि',
  'किंवा',
  'पण',
  'की',
  'चा',
  'ची',
  'चे',
  'मध्ये',
  'पासून',
  'साठी',
  'मला',
  'तुला',
  'जर',
  'तेव्हा'
]);

const INCOMPLETE_TRAILING_PHRASES = [
  'can you tell me about',
  'i want to know about',
  'want to know about',
  'tell me about',
  'my name is',
  'i am from',
  'and i',
  'also i',
  'about a',
  'about an',
  'about the',
  '\u092e\u0941\u091d\u0947 \u091c\u093e\u0928\u0928\u093e \u0925\u093e',
  '\u092e\u0941\u091d\u0947 \u092c\u0924\u093e\u0913',
  '\u092e\u0941\u091d\u0947 \u092a\u0942\u091b\u0928\u093e \u0925\u093e',
  '\u092c\u0924\u093e \u0938\u0915\u0924\u0947 \u0939\u094b',
  '\u092e\u0932\u093e \u0938\u093e\u0902\u0917\u093e',
  '\u092e\u0932\u093e \u092e\u093e\u0939\u093f\u0924\u0940',
  'मुझे जानना था',
  'मुझे बताओ',
  'मुझे पूछना था',
  'बता सकते हो',
  'मला सांगा',
  'मला माहिती'
];

function words(text) {
  return String(text || '').toLowerCase().match(TRAILING_WORD_RE) || [];
}

function normalizedText(text) {
  return words(text).join(' ');
}

function endsWithIncompletePhrase(text) {
  const normalized = normalizedText(text);
  if (!normalized) return false;
  return INCOMPLETE_TRAILING_PHRASES.some((phrase) => normalized.endsWith(phrase));
}

function endsWithIncompleteWord(text) {
  const tokens = words(text);
  if (!tokens.length) return false;
  return INCOMPLETE_TRAILING_WORDS.has(tokens[tokens.length - 1]);
}

function startsWithIncompleteWord(text) {
  const tokens = words(text);
  if (!tokens.length) return false;
  return INCOMPLETE_TRAILING_WORDS.has(tokens[0]);
}

function isLikelyIncomplete(text) {
  return endsWithIncompletePhrase(text) || endsWithIncompleteWord(text) || startsWithIncompleteWord(text);
}

module.exports = { isLikelyIncomplete, endsWithIncompletePhrase, endsWithIncompleteWord, startsWithIncompleteWord };
