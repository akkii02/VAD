const SENTENCE_PUNCTUATION = new Set(['.', '!', '?', '\u0964', '\u0965']);
const SOFT_PUNCTUATION = new Set([',', ';', ':']);
const CLOSERS = new Set(['"', "'", ')', ']', '}']);

const DEFAULTS = {
  minFirstChars: 35,
  minChars: 38,
  targetFirstChars: 90,
  targetChars: 130,
  maxChars: 175,
  hardMaxChars: 220,
  firstMaxWaitMs: 850,
  nextMaxWaitMs: 1200
};

function normalizeTtsChunk(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function previousToken(value, cut) {
  return value.slice(0, cut).trim().split(/\s+/).pop() || '';
}

function isAbbreviationBoundary(value, index, cut) {
  if (value[index] !== '.') return false;
  const before = value[index - 1] || '';
  const after = value[cut] || '';
  if (/\d/.test(before) && /\d/.test(after)) return true;

  const token = previousToken(value, cut);
  const dotCount = (token.match(/\./g) || []).length;
  if (dotCount >= 2 && token.length <= 14) return true;
  if (/^(mr|mrs|ms|dr|prof|sr|jr|vs|etc|e\.g|i\.e)$/i.test(token.replace(/\.$/, ''))) return true;
  if (/^[A-Z]\.$/.test(token)) return true;
  return false;
}

function boundaryCut(value, index) {
  let cut = index + 1;
  while (cut < value.length && CLOSERS.has(value[cut])) cut += 1;
  if (cut < value.length && !/\s/.test(value[cut])) return 0;
  while (cut < value.length && /\s/.test(value[cut])) cut += 1;
  return cut;
}

function collectBoundaries(value, punctuation) {
  const items = [];
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (!punctuation.has(char)) continue;
    const cut = boundaryCut(value, index);
    if (!cut) continue;
    if (isAbbreviationBoundary(value, index, cut)) continue;
    items.push({ cut, chars: normalizeTtsChunk(value.slice(0, cut)).length });
  }
  return items;
}

function bestBoundary(boundaries, minChars, maxChars) {
  return boundaries.find((item) => item.chars >= minChars && item.chars <= maxChars) || null;
}

function bestFallbackCut(value, minChars, maxChars) {
  const limit = Math.min(value.length, maxChars);
  const soft = collectBoundaries(value.slice(0, limit), SOFT_PUNCTUATION)
    .filter((item) => item.chars >= minChars)
    .pop();
  if (soft) return { cut: soft.cut, reason: 'phrase' };

  const space = value.lastIndexOf(' ', limit);
  if (space >= minChars) return { cut: space + 1, reason: 'word_boundary' };

  return { cut: limit, reason: 'max_size' };
}

class StreamingTtsChunker {
  constructor(options = {}) {
    this.options = { ...DEFAULTS, ...options };
    this.pending = '';
    this.firstPendingAt = 0;
    this.lastEmitAt = 0;
    this.emitted = 0;
  }

  hasPending() {
    return Boolean(normalizeTtsChunk(this.pending));
  }

  pendingAgeMs(now = Date.now()) {
    return this.firstPendingAt ? now - this.firstPendingAt : 0;
  }

  nextDelayMs(now = Date.now()) {
    if (!this.hasPending()) return null;
    const maxWait = this.emitted ? this.options.nextMaxWaitMs : this.options.firstMaxWaitMs;
    return Math.max(0, maxWait - this.pendingAgeMs(now));
  }

  push(delta, now = Date.now()) {
    if (!delta) return [];
    if (!this.firstPendingAt) this.firstPendingAt = now;
    this.pending += delta;
    return this.drain(false, now);
  }

  flush(now = Date.now()) {
    return this.drain(true, now);
  }

  drain(force = false, now = Date.now()) {
    this.pending = this.pending.replace(/\s+/g, ' ');
    const chunks = [];
    let guard = 0;

    while (guard < 20) {
      guard += 1;
      const decision = this.findCut(force, now);
      if (!decision) break;

      const text = normalizeTtsChunk(this.pending.slice(0, decision.cut));
      this.pending = this.pending.slice(decision.cut).trimStart();
      if (!text) continue;

      const chunk = {
        text,
        reason: decision.reason,
        chars: text.length,
        waitMs: this.pendingAgeMs(now),
        final: force && !normalizeTtsChunk(this.pending)
      };
      chunks.push(chunk);
      this.emitted += 1;
      this.lastEmitAt = now;
      this.firstPendingAt = this.hasPending() ? now : 0;

      if (!force) break;
    }

    return chunks;
  }

  findCut(force, now) {
    const value = this.pending.replace(/\s+/g, ' ');
    const text = normalizeTtsChunk(value);
    if (!text) return null;

    const options = this.options;
    const isFirst = this.emitted === 0;
    const minChars = isFirst ? options.minFirstChars : options.minChars;
    const targetChars = isFirst ? options.targetFirstChars : options.targetChars;
    const maxWaitMs = isFirst ? options.firstMaxWaitMs : options.nextMaxWaitMs;
    const ageMs = this.pendingAgeMs(now);
    const sentenceBoundaries = collectBoundaries(value, SENTENCE_PUNCTUATION);

    if (force) {
      const sentence = bestBoundary(sentenceBoundaries, Math.min(minChars, text.length), options.hardMaxChars);
      if (sentence) return { cut: sentence.cut, reason: 'sentence' };
      if (text.length <= options.hardMaxChars) return { cut: value.length, reason: 'final' };
      return bestFallbackCut(value, minChars, options.maxChars);
    }

    const sentence = bestBoundary(sentenceBoundaries, minChars, options.hardMaxChars);
    if (sentence && (sentence.chars <= targetChars + 35 || ageMs >= Math.round(maxWaitMs * 0.6))) {
      return { cut: sentence.cut, reason: 'sentence' };
    }

    if (text.length >= targetChars) {
      const fallback = bestFallbackCut(value, minChars, targetChars);
      if (fallback.cut >= minChars) return fallback;
    }

    if (ageMs >= maxWaitMs && text.length >= minChars) {
      const fallback = bestFallbackCut(value, minChars, targetChars);
      return { ...fallback, reason: fallback.reason === 'max_size' ? 'max_wait' : `${fallback.reason}_max_wait` };
    }

    if (text.length >= options.maxChars) {
      return bestFallbackCut(value, minChars, options.maxChars);
    }

    return null;
  }
}

module.exports = { StreamingTtsChunker, normalizeTtsChunk };
