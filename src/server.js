const express = require('express');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');
const { buildConfig, modeConfig } = require('./config');
const { float32FromBuffer, wavBuffer } = require('./audio/audioUtils');
const VadPipeline = require('./vad/VadPipeline');
const MetricsCollector = require('./metrics/MetricsCollector');
const FileLogger = require('./metrics/FileLogger');
const ElevenLabsStt = require('./stt/ElevenLabsStt');
const { shouldAcceptConversationTurn } = require('./conversation/TurnFilter');
const SemanticTurnManager = require('./semantic/SemanticTurnManager');
const SemanticVadLlm = require('./semantic/SemanticVadLlm');
const SarvamLlm = require('./ai/SarvamLlm');
const ElevenLabsTts = require('./tts/ElevenLabsTts');
const { StreamingTtsChunker, normalizeTtsChunk } = require('./tts/StreamingTtsChunker');

const config = buildConfig();
const fileLogger = new FileLogger(path.join(__dirname, '..', 'logs'));
const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.get('/conversation', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'conversation.html'));
});
app.get('/favicon.ico', (req, res) => res.status(204).end());
app.use(express.static(path.join(__dirname, '..', 'public')));
app.get('/health', (req, res) => res.json({ ok: true, config, logFile: fileLogger.latestPath() }));
app.get('/logs/latest', (req, res) => res.type('text/plain').sendFile(fileLogger.latestPath()));

function safeSend(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

function logLine(ws, metrics, type, message, details = {}) {
  const event = { type, message, details };
  metrics.log(event);
  fileLogger.write(type, message, details);
  safeSend(ws, {
    event: 'log',
    at: new Date().toLocaleTimeString('en-IN', { hour12: false }),
    ...event
  });
}

function round(value, digits = 4) {
  return Number.isFinite(Number(value)) ? Number(value).toFixed(digits) : null;
}

function frameSummary(stats = {}, runtime = {}) {
  return {
    frame: stats.frameCount,
    state: stats.state,
    speech: Boolean(stats.speech),
    keepSpeech: Boolean(stats.keepSpeech),
    speaking: Boolean(stats.speaking),
    paused: Boolean(stats.paused),
    suppressed: Boolean(stats.suppressed),
    playbackSuppressed: Boolean(stats.playbackSuppressed),
    playbackBargeCandidate: Boolean(stats.playbackBargeCandidate),
    fullDuplexBargeIn: Boolean(stats.fullDuplexBargeIn),
    probability: round(stats.probability, 4),
    rawProbability: round(stats.rawProbability, 4),
    instantRawProbability: round(stats.instantRawProbability, 4),
    energyProbability: round(stats.energyProbability, 4),
    rms: round(stats.rms, 5),
    peak: round(stats.peak, 5),
    snrDb: round(stats.snrDb, 2),
    noiseRms: round(stats.noise?.rms, 5),
    dynamicStartRms: round(stats.noise?.dynamicStartRms, 5),
    dynamicKeepRms: round(stats.noise?.dynamicKeepRms, 5),
    background: stats.background?.label,
    backgroundReason: stats.background?.reason,
    backgroundConfidence: round(stats.background?.confidence, 3),
    speechMs: Math.round(Number(stats.speechMs || 0)),
    silenceMs: Math.round(Number(stats.silenceMs || 0)),
    bufferedMs: Math.round(Number(stats.bufferedMs || 0)),
    targetSilenceMs: Math.round(Number(stats.targetSilenceMs || 0)),
    pauseCount: stats.pauseCount || 0,
    resumeCount: stats.resumeCount || 0,
    speechDensity: round(stats.speechDensity, 3),
    peakSpeechScore: round(stats.peakSpeechScore, 4),
    guardedEnergyStart: Boolean(stats.guardedEnergyStart),
    guardedEnergyKeep: Boolean(stats.guardedEnergyKeep),
    mode: stats.mode,
    externalAudioGuard: Boolean(stats.externalAudioGuard),
    aiSpeaking: Boolean(runtime.aiSpeaking),
    runtimeFullDuplexBargeIn: Boolean(runtime.fullDuplexBargeIn)
  };
}

function logFrame(ws, metrics, stats, runtime = {}, everyFrame = false) {
  const details = frameSummary(stats, runtime);
  const type = everyFrame ? 'frame' : 'frame_sample';
  const message = `${details.state} p=${details.probability} raw=${details.rawProbability} rms=${details.rms} snr=${details.snrDb} bg=${details.background}`;
  if (everyFrame) logLine(ws, metrics, type, message, details);
  else fileLogger.write(type, message, details);
}

async function postConversationTurn(turn, webhookUrl) {
  if (!webhookUrl) return;
  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(turn)
  });
  if (!response.ok) throw new Error(`Conversation webhook failed: ${response.status} ${response.statusText}`);
}

function buildAudioTurn(id, event, wav, sampleRate) {
  return {
    id,
    type: 'audio_turn',
    source: 'acoustic_vad',
    vad: {
      reason: event.meta.reason,
      speechMs: event.meta.speechMs,
      silenceMs: event.meta.silenceMs,
      bufferedMs: event.meta.bufferedMs,
      targetSilenceMs: event.meta.targetSilenceMs,
      speechDensity: event.meta.speechDensity,
      pauseCount: event.meta.pauseCount,
      resumeCount: event.meta.resumeCount,
      normalTurn: Boolean(event.meta.normalTurn),
      guardedEnergyTurn: Boolean(event.meta.guardedEnergyTurn),
      choppy: Boolean(event.meta.choppy)
    },
    audio: {
      format: 'wav',
      sampleRate,
      samples: event.audio.length,
      wavBytes: wav.length,
      durationMs: event.meta.bufferedMs
    },
    createdAt: new Date().toISOString()
  };
}

const SEMANTIC_LLM_SKIP_REASONS = new Set([
  'question_punctuation',
  'terminal_punctuation',
  'enough_content',
  'long_single_turn'
]);
const SEMANTIC_LLM_OBSERVE_REASONS = new Set([
  'possible_fragment',
  'incomplete_trailing_phrase',
  'max_pending_time'
]);
const OBVIOUS_SHORT_TURNS = new Set([
  'hello',
  'hi',
  'hey',
  'ok',
  'okay',
  'yes',
  'no',
  'stop',
  'cancel',
  'thanks',
  'thank you',
  'ठीक है'
]);

function normalizeSemanticText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function shouldObserveSemanticLlm(ruleResult, text) {
  const reason = ruleResult.reason || ruleResult.semantic?.reason || ruleResult.semantic?.decisionReason || '';
  const normalized = normalizeSemanticText(text);
  if (!normalized) return false;
  if (ruleResult.type !== 'semantic_wait') return false;
  if (SEMANTIC_LLM_SKIP_REASONS.has(reason)) return false;
  if (reason === 'short_isolated_turn') return !OBVIOUS_SHORT_TURNS.has(normalized);
  if (SEMANTIC_LLM_OBSERVE_REASONS.has(reason)) return true;
  return true;
}

function buildSemanticLlmDecision(ruleResult, llmResult) {
  return {
    ready: llmResult.decision === 'ready',
    reason: llmResult.reason || 'model_decision',
    stats: ruleResult.stats || ruleResult.semantic?.stats || null
  };
}

function isAbortError(error) {
  return error?.name === 'AbortError' || /abort/i.test(String(error?.message || error || ''));
}

wss.on('connection', async (ws) => {
  let sessionConfig = { ...config };
  const vad = new VadPipeline(sessionConfig);
  const semanticTurns = new SemanticTurnManager({
    holdMs: sessionConfig.semanticHoldMs,
    incompleteHoldMs: sessionConfig.semanticIncompleteHoldMs,
    minReadyWords: sessionConfig.semanticMinReadyWords,
    minReadyChars: sessionConfig.semanticMinReadyChars,
    minReadyAgeMs: sessionConfig.semanticMinReadyAgeMs,
    longSpeechMs: sessionConfig.semanticLongSpeechMs,
    maxPendingMs: sessionConfig.semanticMaxPendingMs
  });
  const semanticLlm = new SemanticVadLlm({
    enabled: sessionConfig.semanticLlmEnabled,
    provider: sessionConfig.semanticLlmProvider,
    model: sessionConfig.semanticLlmModel,
    endpoint: sessionConfig.semanticLlmEndpoint,
    timeoutMs: sessionConfig.semanticLlmTimeoutMs
  });
  const answerLlm = new SarvamLlm(sessionConfig);
  const tts = new ElevenLabsTts(sessionConfig);
  let stt = new ElevenLabsStt(sessionConfig);
  const metrics = new MetricsCollector();
  let aiSpeaking = false;
  let emitEveryFrame = sessionConfig.emitEveryFrame;
  let lastSpeechAudio = null;
  let messageQueue = Promise.resolve();
  let semanticFlushTimer = null;
  let lastSemanticLlmKey = '';
  let assistantRunSeq = 0;
  let activeAssistantRun = null;
  const semanticLlmSeenTexts = new Set();

  logLine(ws, metrics, 'client_connected', 'WebSocket client connected', {
    remote: ws._socket?.remoteAddress,
    sttEnabled: Boolean(sessionConfig.elevenLabsSttEnabled),
    sttConfigured: stt.available()
  });

  try {
    await vad.load();
    logLine(ws, metrics, 'ready', 'Silero VAD model loaded', { modelPath: sessionConfig.modelPath });
  } catch (error) {
    logLine(ws, metrics, 'warn', 'Silero model failed; energy/SNR fallback is active', { error: error.message });
  }

  safeSend(ws, {
    event: 'ready',
    config: sessionConfig,
    modelAvailable: vad.model.available,
    metrics: metrics.snapshot()
  });

  async function transcribeAudioTurn(audioTurn, wav) {
    try {
      const sttStartedAt = Date.now();
      logLine(ws, metrics, 'stt_start', 'Sending accepted speech to ElevenLabs STT', {
        model: sessionConfig.elevenLabsSttModel,
        wavBytes: wav.length,
        audioTurnId: audioTurn.id,
        speechMs: audioTurn.vad.speechMs,
        bufferedMs: audioTurn.vad.bufferedMs
      });
      const transcript = await stt.transcribeWav(wav, `${audioTurn.id}.wav`);
      if (transcript.skipped) {
        logLine(ws, metrics, 'stt_skip', 'ElevenLabs STT skipped', transcript);
        return;
      }

      const text = String(transcript.text || '').trim();
      const sttLatencyMs = Date.now() - sttStartedAt;
      const details = {
        text,
        languageCode: transcript.language_code,
        languageProbability: transcript.language_probability,
        words: Array.isArray(transcript.words) ? transcript.words.length : 0,
        transcriptionId: transcript.transcription_id,
        latencyMs: sttLatencyMs,
        audioTurnId: audioTurn.id,
        speechMs: audioTurn.vad.speechMs,
        bufferedMs: audioTurn.vad.bufferedMs
      };
      logLine(ws, metrics, 'stt_done', 'ElevenLabs STT completed', {
        textLength: text.length,
        languageCode: details.languageCode,
        languageProbability: details.languageProbability,
        words: details.words,
        transcriptionId: details.transcriptionId,
        audioTurnId: audioTurn.id,
        latencyMs: sttLatencyMs
      });
      logLine(ws, metrics, text ? 'transcript' : 'empty_transcript', text || 'No speech text returned', details);
      safeSend(ws, { event: 'stt_result', transcript: details });
      if (text) {
        const allowShortContinuation = semanticTurns.hasPending();
        const turnFilter = shouldAcceptConversationTurn(transcript, audioTurn, { allowShortContinuation });
        if (!turnFilter.accepted) {
          const rejection = {
            audioTurnId: audioTurn.id,
            text,
            languageCode: details.languageCode,
            languageProbability: details.languageProbability,
            transcriptionId: details.transcriptionId,
            filter: turnFilter
          };
          logLine(ws, metrics, 'conversation_turn_rejected', 'Transcript rejected before LLM handoff', rejection);
          safeSend(ws, { event: 'conversation_turn_rejected', rejection });
          if (semanticTurns.hasPending()) scheduleSemanticFlush(sessionConfig.semanticHoldMs);
          return;
        }
        const turnText = turnFilter.cleanedText || text;

        const turn = {
          id: `conversation-${audioTurn.id}`,
          type: 'conversation_turn',
          role: 'user',
          audioTurnId: audioTurn.id,
          text: turnText,
          languageCode: details.languageCode,
          languageProbability: details.languageProbability,
          transcriptionId: details.transcriptionId,
          vad: {
            speechMs: audioTurn.vad.speechMs,
            silenceMs: audioTurn.vad.silenceMs,
            bufferedMs: audioTurn.vad.bufferedMs,
            speechDensity: audioTurn.vad.speechDensity,
            guardedEnergyTurn: audioTurn.vad.guardedEnergyTurn,
            normalTurn: audioTurn.vad.normalTurn
          },
          audio: {
            wavBytes: wav.length,
            sampleRate: sessionConfig.sampleRate,
            durationMs: audioTurn.vad.bufferedMs
          },
          createdAt: new Date().toISOString()
        };
        safeSend(ws, { event: 'conversation_turn', turn });
        logLine(ws, metrics, 'conversation_turn', 'Clean transcript chunk ready for semantic VAD', {
          id: turn.id,
          text: turnText,
          rawText: turnText === text ? undefined : text,
          languageCode: turn.languageCode,
          speechMs: turn.vad.speechMs,
          bufferedMs: turn.vad.bufferedMs
        });
        handleSemanticTurn(turn);
      }
    } catch (error) {
      logLine(ws, metrics, 'stt_error', error.message, { audioTurnId: audioTurn.id, speechMs: audioTurn.vad.speechMs, bufferedMs: audioTurn.vad.bufferedMs });
    }
  }

  function clearSemanticTimer() {
    if (semanticFlushTimer) clearTimeout(semanticFlushTimer);
    semanticFlushTimer = null;
  }

  function scheduleSemanticFlush(wait) {
    clearSemanticTimer();
    semanticFlushTimer = setTimeout(() => {
      handleSemanticResult(semanticTurns.flush('hold_timeout'));
    }, wait);
  }

  function isActiveAssistantRun(run) {
    return Boolean(run && activeAssistantRun === run && !run.controller.signal.aborted);
  }

  function cancelAssistant(reason = 'cancelled') {
    const run = activeAssistantRun;
    if (!run || run.controller.signal.aborted) return;
    run.controller.abort(new Error(reason));
    logLine(ws, metrics, 'assistant_cancelled', 'Assistant response cancelled', {
      reason,
      runId: run.id,
      assistantId: run.assistantId,
      semanticTurnId: run.semanticTurnId
    });
    safeSend(ws, {
      event: 'assistant_cancelled',
      reason,
      assistantId: run.assistantId,
      semanticTurnId: run.semanticTurnId
    });
  }

  function beginAssistantRun(finalTurn) {
    cancelAssistant('new_user_turn');
    const run = {
      id: ++assistantRunSeq,
      assistantId: `assistant-${Date.now()}-${assistantRunSeq}`,
      semanticTurnId: finalTurn.id,
      controller: new AbortController()
    };
    activeAssistantRun = run;
    return run;
  }

  function finishAssistantRun(run) {
    if (activeAssistantRun === run) activeAssistantRun = null;
  }

  function createStreamingTtsSender(run, assistantId, semanticTurnId) {
    const startedAt = Date.now();
    let chain = Promise.resolve();
    let flushTimer = null;
    let chunkIndex = 0;
    let audioCount = 0;
    let totalBytes = 0;
    let startLogged = false;
    let doneLogged = false;
    let firstAudioLatencyMs = null;
    const chunkChars = [];
    const chunker = new StreamingTtsChunker();

    const clearFlushTimer = () => {
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = null;
    };

    const logStart = () => {
      if (startLogged) return;
      startLogged = true;
      logLine(ws, metrics, 'tts_start', 'Sending streamed assistant response to ElevenLabs TTS', {
        assistantId,
        semanticTurnId,
        model: tts.modelId,
        voiceId: tts.voiceId,
        streamed: true
      });
    };

    const queueChunk = (chunk) => {
      const chunkText = normalizeTtsChunk(chunk.text);
      if (!chunkText) return;
      const currentIndex = chunkIndex;
      chunkIndex += 1;
      chunkChars.push(chunkText.length);
      logStart();
      logLine(ws, metrics, 'tts_chunk_emit', 'Streaming TTS chunk emitted', {
        assistantId,
        semanticTurnId,
        chunkIndex: currentIndex,
        chars: chunkText.length,
        reason: chunk.reason,
        waitMs: Math.round(Number(chunk.waitMs || 0)),
        final: Boolean(chunk.final)
      });

      chain = chain.then(async () => {
        if (!isActiveAssistantRun(run)) return;
        const chunkStartedAt = Date.now();
        logLine(ws, metrics, 'tts_chunk_start', 'Sending assistant text chunk to ElevenLabs TTS', {
          assistantId,
          semanticTurnId,
          chunkIndex: currentIndex,
          chars: chunkText.length,
          reason: chunk.reason,
          final: Boolean(chunk.final)
        });

        const audio = await tts.synthesize(chunkText, { signal: run.controller.signal });
        if (!isActiveAssistantRun(run) || audio.skipped) return;

        audioCount += 1;
        totalBytes += audio.bytes || 0;
        if (firstAudioLatencyMs === null) firstAudioLatencyMs = Date.now() - startedAt;

        safeSend(ws, {
          event: 'assistant_audio',
          audio: {
            assistantId,
            semanticTurnId,
            text: chunkText,
            audioBase64: audio.audioBase64,
            mimeType: audio.mimeType,
            bytes: audio.bytes,
            provider: audio.provider,
            model: audio.model,
            voiceId: audio.voiceId,
            outputFormat: audio.outputFormat,
            chunkIndex: currentIndex,
            streamed: true,
            final: Boolean(chunk.final),
            latencyMs: audio.latencyMs,
            ttsStreamLatencyMs: Date.now() - startedAt
          }
        });

        logLine(ws, metrics, 'tts_chunk_done', 'Assistant TTS chunk ready', {
          assistantId,
          semanticTurnId,
          chunkIndex: currentIndex,
          bytes: audio.bytes,
          chars: chunkText.length,
          latencyMs: Date.now() - chunkStartedAt,
          ttsLatencyMs: audio.latencyMs,
          firstAudioLatencyMs,
          reason: chunk.reason,
          final: Boolean(chunk.final)
        });
      }).catch((error) => {
        if (isAbortError(error) || !isActiveAssistantRun(run)) return;
        logLine(ws, metrics, 'tts_error', error.message, {
          assistantId,
          semanticTurnId,
          chunkIndex: currentIndex
        });
        safeSend(ws, { event: 'tts_error', message: error.message, assistantId, semanticTurnId });
      });
    };

    const emitChunks = (chunks) => {
      for (const chunk of chunks) queueChunk(chunk);
    };

    const scheduleFlush = (fallbackDelay = 0) => {
      clearFlushTimer();
      if (!chunker.hasPending() || !isActiveAssistantRun(run)) return;
      const delay = chunker.nextDelayMs(Date.now());
      flushTimer = setTimeout(() => {
        flushTimer = null;
        const chunks = chunker.drain(false, Date.now());
        emitChunks(chunks);
        if (chunks.length) scheduleFlush();
        else if (chunker.hasPending()) scheduleFlush(200);
      }, fallbackDelay || (delay === null ? 0 : delay));
    };

    return {
      push(delta) {
        const chunks = chunker.push(delta || '', Date.now());
        emitChunks(chunks);
        scheduleFlush();
      },
      async finish(finalText) {
        clearFlushTimer();
        const finalValue = normalizeTtsChunk(finalText);
        if (!chunkIndex && finalValue && !chunker.hasPending()) {
          emitChunks(chunker.push(finalValue, Date.now()));
        }
        emitChunks(chunker.flush(Date.now()));
        await chain;
        if (startLogged && !doneLogged && isActiveAssistantRun(run)) {
          doneLogged = true;
          logLine(ws, metrics, 'tts_done', 'Assistant TTS stream ready', {
            assistantId,
            semanticTurnId,
            bytes: totalBytes,
            model: tts.modelId,
            voiceId: tts.voiceId,
            chunkCount: audioCount,
            chunkChars,
            latencyMs: Date.now() - startedAt,
            firstAudioLatencyMs,
            streamed: true
          });
        }
        return { audioCount, bytes: totalBytes, firstAudioLatencyMs, chunkCount: audioCount, chunkChars };
      },
      cancel() {
        clearFlushTimer();
      }
    };
  }

  function handleSemanticTurn(turn) {
    handleSemanticResult(semanticTurns.addTurn(turn));
  }

  function handleSemanticResult(result) {
    if (!result) return;
    observeSemanticLlm(result);

    if (result.type === 'semantic_wait') {
      logLine(ws, metrics, 'semantic_wait', 'Semantic VAD waiting for more user speech', {
        text: result.text,
        reason: result.reason,
        chunks: result.chunks,
        holdMs: result.holdMs
      });
      safeSend(ws, { event: 'semantic_wait', pending: result });
      scheduleSemanticFlush(result.holdMs);
      return;
    }

    clearSemanticTimer();
    emitSemanticTurn(result).catch((error) => {
      logLine(ws, metrics, 'semantic_error', error.message);
    });
  }

  function observeSemanticLlm(ruleResult) {
    const text = String(ruleResult.text || '').trim();
    if (!text) return;
    if (!shouldObserveSemanticLlm(ruleResult, text)) return;
    const normalized = normalizeSemanticText(text);
    if (semanticLlmSeenTexts.has(normalized)) return;
    semanticLlmSeenTexts.add(normalized);
    const key = `${ruleResult.type || ''}|${ruleResult.reason || ''}|${text}`;
    if (key === lastSemanticLlmKey) return;
    lastSemanticLlmKey = key;

    semanticLlm.decide({ text, ruleResult }).then((llmResult) => {
      const currentText = semanticTurns.currentText();
      const stale = normalizeSemanticText(currentText) !== normalizeSemanticText(ruleResult.text);
      const details = {
        status: llmResult.status,
        provider: llmResult.provider,
        model: llmResult.model,
        decision: llmResult.decision,
        reason: llmResult.reason,
        confidence: llmResult.confidence,
        latencyMs: llmResult.latencyMs,
        retryAfterMs: llmResult.retryAfterMs,
        text: llmResult.text,
        ruleReason: ruleResult.reason,
        ruleType: ruleResult.type,
        stale,
        pendingText: stale ? currentText : undefined
      };
      if (stale) {
        safeSend(ws, { event: 'semantic_llm_stale', result: details });
        logLine(ws, metrics, 'semantic_llm_stale', 'Ignoring stale semantic LLM decision', details);
        return;
      }
      safeSend(ws, { event: 'semantic_llm_result', result: details });
      logLine(ws, metrics, 'semantic_llm_result', `${details.decision || '-'} ${details.reason || ''}`.trim(), details);
      applySemanticLlmDecision(ruleResult, details);
    }).catch((error) => {
      const details = {
        status: 'error',
        provider: sessionConfig.semanticLlmProvider,
        model: sessionConfig.semanticLlmModel,
        decision: '-',
        reason: error.message,
        confidence: null,
        latencyMs: null,
        text,
        ruleReason: ruleResult.reason,
        ruleType: ruleResult.type
      };
      safeSend(ws, { event: 'semantic_llm_result', result: details });
      logLine(ws, metrics, 'semantic_llm_error', error.message, details);
    });
  }

  function applySemanticLlmDecision(ruleResult, details) {
    if (ruleResult.type !== 'semantic_wait') return;
    if (details.status !== 'ready') return;
    if (!['ready', 'ignore'].includes(details.decision)) return;

    const currentText = semanticTurns.currentText();
    if (normalizeSemanticText(currentText) !== normalizeSemanticText(ruleResult.text)) {
      logLine(ws, metrics, 'semantic_llm_stale', 'Ignoring stale semantic LLM decision', {
        decision: details.decision,
        text: details.text,
        pendingText: currentText,
        ruleText: ruleResult.text,
        latencyMs: details.latencyMs
      });
      return;
    }

    clearSemanticTimer();

    if (details.decision === 'ignore') {
      semanticTurns.reset();
      lastSemanticLlmKey = '';
      logLine(ws, metrics, 'semantic_ignore', 'Semantic LLM ignored pending user turn', details);
      safeSend(ws, { event: 'semantic_ignore', result: details });
      return;
    }

    const finalTurn = semanticTurns.flush(
      'semantic_llm_ready',
      buildSemanticLlmDecision(ruleResult, details)
    );
    if (!finalTurn) return;
    finalTurn.semantic = {
      ...finalTurn.semantic,
      llm: details
    };
    logLine(ws, metrics, 'semantic_llm_flush', 'Semantic LLM finalized pending user turn', {
      id: finalTurn.id,
      text: finalTurn.text,
      decision: details.decision,
      reason: details.reason,
      latencyMs: details.latencyMs
    });
    handleSemanticResult(finalTurn);
  }

  async function emitSemanticTurn(semanticTurn) {
    const finalTurn = {
      id: `semantic-${Date.now()}`,
      ...semanticTurn
    };
    safeSend(ws, { event: 'semantic_turn_ready', turn: finalTurn });
    logLine(ws, metrics, 'semantic_turn_ready', 'Semantic user turn ready for AI response', {
      id: finalTurn.id,
      text: finalTurn.text,
      reason: finalTurn.reason,
      chunks: finalTurn.chunks,
      speechMs: finalTurn.vad.speechMs,
      bufferedMs: finalTurn.vad.bufferedMs
    });
    try {
      await postConversationTurn(finalTurn, sessionConfig.conversationWebhookUrl);
      if (sessionConfig.conversationWebhookUrl) logLine(ws, metrics, 'conversation_webhook', 'Semantic turn delivered', { id: finalTurn.id });
    } catch (error) {
      logLine(ws, metrics, 'conversation_webhook_error', error.message, { id: finalTurn.id });
    }
    handleAiResponse(finalTurn).catch((error) => {
      logLine(ws, metrics, 'assistant_error', error.message, { semanticTurnId: finalTurn.id });
      safeSend(ws, { event: 'assistant_error', message: error.message, semanticTurnId: finalTurn.id });
    });
  }

  async function handleAiResponse(finalTurn) {
    if (!answerLlm.available()) {
      const reason = answerLlm.enabled ? 'missing_sarvam_api_key' : 'disabled';
      logLine(ws, metrics, 'assistant_skip', 'Sarvam answer generation skipped', {
        reason,
        semanticTurnId: finalTurn.id
      });
      safeSend(ws, { event: 'assistant_skip', reason, semanticTurnId: finalTurn.id });
      return;
    }

    const run = beginAssistantRun(finalTurn);
    const assistantId = run.assistantId;
    logLine(ws, metrics, 'assistant_start', 'Sending semantic turn to Sarvam LLM', {
      semanticTurnId: finalTurn.id,
      model: answerLlm.model,
      text: finalTurn.text,
      stream: Boolean(sessionConfig.sarvamLlmStream)
    });
    let streamLogged = false;
    let answer;
    const ttsStreamer = tts.available() && sessionConfig.sarvamLlmStream
      ? createStreamingTtsSender(run, assistantId, finalTurn.id)
      : null;
    try {
      answer = await answerLlm.respond(finalTurn, {
        stream: sessionConfig.sarvamLlmStream,
        signal: run.controller.signal,
        onStreamError: (error) => {
          if (isAbortError(error) || !isActiveAssistantRun(run)) return;
          logLine(ws, metrics, 'assistant_stream_fallback', 'Sarvam stream failed; retrying without stream', {
            semanticTurnId: finalTurn.id,
            model: answerLlm.model,
            error: error.message
          });
        },
        onDelta: (delta, stream) => {
          if (!isActiveAssistantRun(run)) return;
          if (!streamLogged) {
            streamLogged = true;
            logLine(ws, metrics, 'assistant_stream_start', 'Sarvam LLM started streaming', {
              id: assistantId,
              semanticTurnId: finalTurn.id,
              model: stream.model || answerLlm.model,
              firstTokenMs: stream.firstTokenMs
            });
          }
          safeSend(ws, {
            event: 'assistant_delta',
            delta: {
              id: assistantId,
              semanticTurnId: finalTurn.id,
              role: 'assistant',
              delta,
              text: stream.text,
              provider: 'sarvam',
              model: stream.model || answerLlm.model,
              firstTokenMs: stream.firstTokenMs,
              latencyMs: stream.latencyMs
            }
          });
          if (ttsStreamer) ttsStreamer.push(delta);
        }
      });
    } catch (error) {
      const cancelled = isAbortError(error) || !isActiveAssistantRun(run);
      if (ttsStreamer) ttsStreamer.cancel();
      finishAssistantRun(run);
      if (cancelled) return;
      throw error;
    }
    if (!isActiveAssistantRun(run)) {
      finishAssistantRun(run);
      return;
    }
    if (answer.skipped || !answer.text) {
      if (ttsStreamer) ttsStreamer.cancel();
      logLine(ws, metrics, 'assistant_skip', 'Sarvam answer generation skipped', {
        reason: answer.reason || 'empty_answer',
        semanticTurnId: finalTurn.id,
        latencyMs: answer.latencyMs
      });
      finishAssistantRun(run);
      return;
    }

    const assistant = {
      id: assistantId,
      semanticTurnId: finalTurn.id,
      role: 'assistant',
      text: answer.text,
      provider: answer.provider,
      model: answer.model,
      latencyMs: answer.latencyMs,
      firstTokenMs: answer.firstTokenMs,
      streamed: Boolean(answer.streamed),
      createdAt: new Date().toISOString()
    };
    if (!isActiveAssistantRun(run)) {
      finishAssistantRun(run);
      return;
    }
    safeSend(ws, { event: 'assistant_response', response: assistant });
    logLine(ws, metrics, 'assistant_response', answer.text, {
      id: assistant.id,
      semanticTurnId: finalTurn.id,
      model: answer.model,
      latencyMs: answer.latencyMs,
      firstTokenMs: answer.firstTokenMs,
      streamed: Boolean(answer.streamed),
      finishReason: answer.finishReason,
      usage: answer.usage
    });

    if (!tts.available()) {
      const reason = tts.enabled ? 'missing_elevenlabs_tts_config' : 'disabled';
      logLine(ws, metrics, 'tts_skip', 'ElevenLabs TTS skipped', {
        reason,
        assistantId: assistant.id
      });
      safeSend(ws, { event: 'tts_skip', reason, assistantId: assistant.id });
      finishAssistantRun(run);
      return;
    }

    if (ttsStreamer) {
      await ttsStreamer.finish(answer.text);
      finishAssistantRun(run);
      return;
    }

    logLine(ws, metrics, 'tts_start', 'Sending assistant response to ElevenLabs TTS', {
      assistantId: assistant.id,
      model: tts.modelId,
      voiceId: tts.voiceId,
      chars: answer.text.length
    });
    let audio;
    try {
      audio = await tts.synthesize(answer.text, { signal: run.controller.signal });
    } catch (error) {
      if (isAbortError(error) || !isActiveAssistantRun(run)) {
        finishAssistantRun(run);
        return;
      }
      logLine(ws, metrics, 'tts_error', error.message, { assistantId: assistant.id });
      safeSend(ws, { event: 'tts_error', message: error.message, assistantId: assistant.id });
      finishAssistantRun(run);
      return;
    }
    if (!isActiveAssistantRun(run)) {
      finishAssistantRun(run);
      return;
    }
    if (audio.skipped) {
      logLine(ws, metrics, 'tts_skip', 'ElevenLabs TTS skipped', {
        reason: audio.reason,
        assistantId: assistant.id
      });
      finishAssistantRun(run);
      return;
    }

    const payload = {
      assistantId: assistant.id,
      semanticTurnId: finalTurn.id,
      text: answer.text,
      audioBase64: audio.audioBase64,
      mimeType: audio.mimeType,
      bytes: audio.bytes,
      provider: audio.provider,
      model: audio.model,
      voiceId: audio.voiceId,
      outputFormat: audio.outputFormat,
      chunkCount: audio.chunkCount,
      chunkChars: audio.chunkChars,
      latencyMs: audio.latencyMs
    };
    safeSend(ws, { event: 'assistant_audio', audio: payload });
    logLine(ws, metrics, 'tts_done', 'Assistant TTS audio ready', {
      assistantId: assistant.id,
      bytes: audio.bytes,
      mimeType: audio.mimeType,
      model: audio.model,
      voiceId: audio.voiceId,
      chunkCount: audio.chunkCount,
      chunkChars: audio.chunkChars,
      latencyMs: audio.latencyMs
    });
    finishAssistantRun(run);
  }

  function emitSpeechEnd(event, options = {}) {
    if (semanticTurns.hasPending()) clearSemanticTimer();
    lastSpeechAudio = event.audio;
    metrics.turn(event.meta);
    const wav = wavBuffer(event.audio, sessionConfig.sampleRate);
    const audioTurn = buildAudioTurn(`audio-${Date.now()}`, event, wav, sessionConfig.sampleRate);
    logLine(ws, metrics, 'speech_end', 'Speech ended', event.meta);
    logLine(ws, metrics, 'audio_turn_ready', 'Acoustic VAD audio turn ready', {
      id: audioTurn.id,
      wavBytes: wav.length,
      samples: event.audio.length,
      sampleRate: sessionConfig.sampleRate,
      durationMs: event.meta.bufferedMs
    });
    logLine(ws, metrics, 'speech_audio_ready', 'Final WAV prepared for preview', {
      id: audioTurn.id,
      wavBytes: wav.length,
      samples: event.audio.length,
      sampleRate: sessionConfig.sampleRate,
      durationMs: event.meta.bufferedMs
    });
    safeSend(ws, {
      event: 'audio_turn_ready',
      turn: audioTurn,
      wavBase64: wav.toString('base64')
    });
    safeSend(ws, {
      event: 'speech_audio',
      audioTurnId: audioTurn.id,
      durationMs: event.meta.bufferedMs,
      wavBase64: wav.toString('base64')
    });
    safeSend(ws, { event: 'metrics', metrics: metrics.snapshot() });
    if (options.transcribe === false) {
      logLine(ws, metrics, 'audio_turn_discarded', 'Speech segment discarded without STT', {
        id: audioTurn.id,
        reason: options.reason || event.meta.reason,
        speechMs: audioTurn.vad.speechMs,
        bufferedMs: audioTurn.vad.bufferedMs
      });
      return;
    }
    transcribeAudioTurn(audioTurn, wav);
  }

  function emitFalseStart(event) {
    logLine(ws, metrics, 'false_start', 'Rejected weak speech segment', event.meta);
    safeSend(ws, { event: 'metrics', metrics: metrics.snapshot() });
  }

  async function handleFrame(frame) {
    const runtime = {
      aiSpeaking,
      fullDuplexBargeIn: sessionConfig.fullDuplexBargeIn
    };
    const result = await vad.processFrame(frame, runtime);
    metrics.observeFrame(result.stats);
    const everyFrameLog = Boolean(emitEveryFrame || sessionConfig.debugFrameLog);
    if (everyFrameLog || result.stats.frameCount % sessionConfig.logEveryNFrames === 0) {
      logFrame(ws, metrics, result.stats, runtime, everyFrameLog);
    }

    for (const event of result.events) {
      if (event.type === 'speech_start') cancelAssistant(aiSpeaking ? 'server_full_duplex_speech_start' : 'user_speech_start');
      if (event.type === 'barge_in') cancelAssistant('server_barge_in');
      if (event.type === 'speech_end') emitSpeechEnd(event);
      else if (event.type === 'false_start') emitFalseStart(event);
      else logLine(ws, metrics, event.type, event.reason || event.message || event.type, event.meta || event);
    }

    const shouldEmit =
      emitEveryFrame ||
      result.events.length ||
      result.stats.speech ||
      result.stats.speaking ||
      result.stats.frameCount % sessionConfig.logEveryNFrames === 0;

    if (shouldEmit) safeSend(ws, { event: 'vad_frame', stats: result.stats, metrics: metrics.snapshot() });
  }

  async function handleControlMessage(message) {
    if (message.type === 'settings') {
      const patch = {};
      if (message.mode) Object.assign(patch, modeConfig(message.mode));
      for (const key of ['speechThreshold', 'silenceThreshold', 'minSilenceMs', 'maxSilenceMs', 'bargeInThreshold', 'bargeInRms', 'bargeInPeak', 'bargeInSnrDb', 'bargeInOnsetMs']) {
        if (Number.isFinite(Number(message[key]))) patch[key] = Number(message[key]);
      }
      if (typeof message.externalAudioGuard === 'boolean') patch.externalAudioGuard = message.externalAudioGuard;
      if (typeof message.fullDuplexBargeIn === 'boolean') patch.fullDuplexBargeIn = message.fullDuplexBargeIn;
      if (patch.externalAudioGuard) {
        patch.speechThreshold = Math.max(Number(patch.speechThreshold ?? sessionConfig.speechThreshold), 0.55);
        patch.silenceThreshold = Math.min(Number(patch.silenceThreshold ?? sessionConfig.silenceThreshold), 0.24);
        patch.minSilenceMs = Math.max(Number(patch.minSilenceMs ?? sessionConfig.minSilenceMs), 900);
        patch.onsetMs = Math.max(Number(sessionConfig.onsetMs || 0), 260);
        patch.resumeMs = Math.max(Number(sessionConfig.resumeMs || 0), 260);
      }
      sessionConfig = buildConfig({ ...sessionConfig, ...patch, mode: message.mode || sessionConfig.mode });
      emitEveryFrame = Boolean(message.emitEveryFrame ?? emitEveryFrame);
      vad.updateConfig(sessionConfig);
      semanticTurns.configure({
        holdMs: sessionConfig.semanticHoldMs,
        incompleteHoldMs: sessionConfig.semanticIncompleteHoldMs,
        minReadyWords: sessionConfig.semanticMinReadyWords,
        minReadyChars: sessionConfig.semanticMinReadyChars,
        minReadyAgeMs: sessionConfig.semanticMinReadyAgeMs,
        longSpeechMs: sessionConfig.semanticLongSpeechMs,
        maxPendingMs: sessionConfig.semanticMaxPendingMs
      });
      semanticLlm.configure({
        enabled: sessionConfig.semanticLlmEnabled,
        provider: sessionConfig.semanticLlmProvider,
        model: sessionConfig.semanticLlmModel,
        endpoint: sessionConfig.semanticLlmEndpoint,
        timeoutMs: sessionConfig.semanticLlmTimeoutMs
      });
      answerLlm.configure(sessionConfig);
      tts.configure(sessionConfig);
      stt = new ElevenLabsStt(sessionConfig);
      logLine(ws, metrics, 'settings', 'VAD settings updated', { ...sessionConfig, sttConfigured: stt.available() });
      safeSend(ws, { event: 'settings', config: sessionConfig });
    }

    if (message.type === 'ai_speaking') {
      aiSpeaking = Boolean(message.enabled);
      vad.barge.reset();
      logLine(ws, metrics, 'playback', aiSpeaking ? 'AI playback simulation on' : 'AI playback simulation off');
    }

    if (message.type === 'force_finalize') {
      const reason = String(message.reason || 'manual_finalize');
      const stoppingConversation = /stop|conversation/i.test(reason);
      if (stoppingConversation) {
        cancelAssistant(reason);
        clearSemanticTimer();
        semanticTurns.reset();
        lastSemanticLlmKey = '';
        semanticLlmSeenTexts.clear();
      }
      const event = vad.forceFinalize(reason);
      if (event?.type === 'speech_end') emitSpeechEnd(event, {
        transcribe: !stoppingConversation,
        reason
      });
      else if (event?.type === 'false_start') emitFalseStart(event);
      else logLine(ws, metrics, 'finalize', 'No active speech segment to finalize');
    }

    if (message.type === 'reset') {
      cancelAssistant('reset');
      vad.reset();
      clearSemanticTimer();
      semanticTurns.reset();
      lastSemanticLlmKey = '';
      semanticLlmSeenTexts.clear();
      metrics.reset();
      lastSpeechAudio = null;
      logLine(ws, metrics, 'reset', 'Session reset');
      safeSend(ws, { event: 'metrics', metrics: metrics.snapshot() });
    }

    if (message.type === 'mark') {
      metrics.mark(message.label);
      logLine(ws, metrics, 'label', `Marked ${message.label}`, metrics.snapshot().labels);
      safeSend(ws, { event: 'metrics', metrics: metrics.snapshot() });
    }

    if (message.type === 'download_last' && lastSpeechAudio) {
      logLine(ws, metrics, 'download_last', 'Re-sending last speech audio to client', {
        samples: lastSpeechAudio.length,
        durationMs: Math.round((lastSpeechAudio.length / sessionConfig.sampleRate) * 1000)
      });
      safeSend(ws, {
        event: 'speech_audio',
        durationMs: Math.round((lastSpeechAudio.length / sessionConfig.sampleRate) * 1000),
        wavBase64: wavBuffer(lastSpeechAudio, sessionConfig.sampleRate).toString('base64')
      });
    }
  }

  async function handleMessage(data, isBinary) {
    if (isBinary) {
      await handleFrame(float32FromBuffer(data));
      return;
    }
    await handleControlMessage(JSON.parse(data.toString()));
  }

  ws.on('message', (data, isBinary) => {
    messageQueue = messageQueue
      .then(() => handleMessage(data, isBinary))
      .catch((error) => {
        logLine(ws, metrics, 'error', error.message);
        safeSend(ws, { event: 'error', message: error.message });
      });
  });

  ws.on('close', () => {
    cancelAssistant('client_disconnected');
    clearSemanticTimer();
    const snapshot = metrics.snapshot();
    fileLogger.write('client_disconnected', 'WebSocket client disconnected', {
      frames: snapshot.frames,
      speechFrames: snapshot.speechFrames,
      noiseFrames: snapshot.noiseFrames,
      turns: snapshot.turns,
      avgTurnMs: snapshot.avgTurnMs,
      bargeIns: snapshot.bargeIns,
      falseStarts: snapshot.falseStarts
    });
  });
});

server.listen(config.port, () => console.log(`VAD Lab listening on http://localhost:${config.port}`));
