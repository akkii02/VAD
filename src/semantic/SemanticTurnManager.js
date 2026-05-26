const { SemanticVad } = require('./SemanticVad');

function joinText(turns) {
  return turns
    .map((turn) => String(turn.text || '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sum(turns, pick) {
  return turns.reduce((total, turn) => total + Number(pick(turn) || 0), 0);
}

class SemanticTurnManager {
  constructor(options = {}) {
    this.pending = [];
    this.pendingStartedAt = 0;
    this.configure(options);
  }

  configure(options = {}) {
    this.holdMs = Number(options.holdMs || 2500);
    this.incompleteHoldMs = Number(options.incompleteHoldMs || Math.max(this.holdMs, 4000));
    this.maxPendingMs = Number(options.maxPendingMs || 6000);
    this.semanticVad = new SemanticVad(options);
  }

  hasPending() {
    return this.pending.length > 0;
  }

  currentText() {
    return joinText(this.pending);
  }

  addTurn(turn, now = Date.now()) {
    if (!this.pending.length) this.pendingStartedAt = now;
    this.pending.push(turn);

    const text = joinText(this.pending);
    const decision = this.semanticVad.decide({
      text,
      latestTurn: turn,
      pendingStartedAt: this.pendingStartedAt,
      now
    });

    if (decision.ready) return this.flush(decision.reason, decision, now);

    return this.waitResult(text, decision, now);
  }

  waitResult(text, decision, now = Date.now()) {
    const ageMs = this.pendingStartedAt ? now - this.pendingStartedAt : 0;
    const remainingMaxMs = Math.max(0, this.maxPendingMs - ageMs);
    const baseHoldMs = decision.reason === 'incomplete_trailing_phrase'
      ? this.incompleteHoldMs
      : decision.holdMs || this.holdMs;
    const holdMs = remainingMaxMs > 0 ? Math.min(baseHoldMs, remainingMaxMs) : baseHoldMs;

    return {
      type: 'semantic_wait',
      text,
      reason: decision.reason,
      holdMs,
      chunks: this.pending.length,
      stats: decision.stats
    };
  }

  flush(reason = 'manual_flush', decision = null, now = Date.now()) {
    if (!this.pending.length) return null;

    const turns = this.pending;
    const text = joinText(turns);
    const latestTurn = turns[turns.length - 1];
    const finalDecision = decision || this.semanticVad.decide({
      text,
      latestTurn,
      pendingStartedAt: this.pendingStartedAt,
      now
    });

    if (reason === 'hold_timeout' && !finalDecision.ready) {
      return this.waitResult(text, finalDecision, now);
    }

    const turnReason = reason === 'hold_timeout' && finalDecision.ready ? finalDecision.reason : reason;

    this.pending = [];
    this.pendingStartedAt = 0;

    return {
      type: 'semantic_turn',
      role: 'user',
      text,
      reason: turnReason,
      chunks: turns.length,
      turnIds: turns.map((turn) => turn.id),
      audioTurnIds: turns.map((turn) => turn.audioTurnId).filter(Boolean),
      languageCode: latestTurn?.languageCode,
      languageProbability: latestTurn?.languageProbability,
      semantic: {
        reason: turnReason,
        decisionReason: finalDecision.reason,
        stats: finalDecision.stats
      },
      vad: {
        speechMs: sum(turns, (turn) => turn.vad?.speechMs),
        bufferedMs: sum(turns, (turn) => turn.vad?.bufferedMs),
        chunks: turns.length
      },
      createdAt: new Date(now).toISOString()
    };
  }

  reset() {
    this.pending = [];
    this.pendingStartedAt = 0;
  }
}

module.exports = SemanticTurnManager;
