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

const config = buildConfig();
const fileLogger = new FileLogger(path.join(__dirname, '..', 'logs'));
const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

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
    aiSpeaking: Boolean(runtime.aiSpeaking)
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

wss.on('connection', async (ws) => {
  let sessionConfig = { ...config };
  const vad = new VadPipeline(sessionConfig);
  let stt = new ElevenLabsStt(sessionConfig);
  const metrics = new MetricsCollector();
  let aiSpeaking = false;
  let emitEveryFrame = sessionConfig.emitEveryFrame;
  let lastSpeechAudio = null;
  let messageQueue = Promise.resolve();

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
      const details = {
        text,
        languageCode: transcript.language_code,
        languageProbability: transcript.language_probability,
        words: Array.isArray(transcript.words) ? transcript.words.length : 0,
        transcriptionId: transcript.transcription_id,
        audioTurnId: audioTurn.id,
        speechMs: audioTurn.vad.speechMs,
        bufferedMs: audioTurn.vad.bufferedMs
      };
      logLine(ws, metrics, 'stt_done', 'ElevenLabs STT completed', {
        textLength: text.length,
        languageCode: details.languageCode,
        languageProbability: details.languageProbability,
        words: details.words,
        transcriptionId: details.transcriptionId
      });
      logLine(ws, metrics, text ? 'transcript' : 'empty_transcript', text || 'No speech text returned', details);
      safeSend(ws, { event: 'stt_result', transcript: details });
      if (text) {
        const turnFilter = shouldAcceptConversationTurn(transcript, audioTurn);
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
        logLine(ws, metrics, 'conversation_turn', 'User turn ready for LLM handoff', {
          id: turn.id,
          text: turnText,
          rawText: turnText === text ? undefined : text,
          languageCode: turn.languageCode,
          speechMs: turn.vad.speechMs,
          bufferedMs: turn.vad.bufferedMs
        });
        try {
          await postConversationTurn(turn, sessionConfig.conversationWebhookUrl);
          if (sessionConfig.conversationWebhookUrl) logLine(ws, metrics, 'conversation_webhook', 'Conversation turn delivered', { id: turn.id });
        } catch (error) {
          logLine(ws, metrics, 'conversation_webhook_error', error.message, { id: turn.id });
        }
      }
    } catch (error) {
      logLine(ws, metrics, 'stt_error', error.message, { audioTurnId: audioTurn.id, speechMs: audioTurn.vad.speechMs, bufferedMs: audioTurn.vad.bufferedMs });
    }
  }

  function emitSpeechEnd(event) {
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
    transcribeAudioTurn(audioTurn, wav);
  }

  function emitFalseStart(event) {
    logLine(ws, metrics, 'false_start', 'Rejected weak speech segment', event.meta);
    safeSend(ws, { event: 'metrics', metrics: metrics.snapshot() });
  }

  async function handleFrame(frame) {
    const result = await vad.processFrame(frame, { aiSpeaking });
    metrics.observeFrame(result.stats);
    const everyFrameLog = Boolean(emitEveryFrame || sessionConfig.debugFrameLog);
    if (everyFrameLog || result.stats.frameCount % sessionConfig.logEveryNFrames === 0) {
      logFrame(ws, metrics, result.stats, { aiSpeaking }, everyFrameLog);
    }

    for (const event of result.events) {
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
      for (const key of ['speechThreshold', 'silenceThreshold', 'minSilenceMs', 'maxSilenceMs', 'bargeInThreshold', 'bargeInRms', 'bargeInPeak']) {
        if (Number.isFinite(Number(message[key]))) patch[key] = Number(message[key]);
      }
      if (typeof message.externalAudioGuard === 'boolean') patch.externalAudioGuard = message.externalAudioGuard;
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
      const event = vad.forceFinalize(message.reason || 'manual_finalize');
      if (event?.type === 'speech_end') emitSpeechEnd(event);
      else if (event?.type === 'false_start') emitFalseStart(event);
      else logLine(ws, metrics, 'finalize', 'No active speech segment to finalize');
    }

    if (message.type === 'reset') {
      vad.reset();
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
