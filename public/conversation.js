const els = {
  connDot: document.getElementById('connDot'),
  connText: document.getElementById('connText'),
  blob: document.getElementById('blob'),
  statusText: document.getElementById('statusText'),
  subStatusText: document.getElementById('subStatusText'),
  liveText: document.getElementById('liveText'),
  latencyText: document.getElementById('latencyText'),
  startBtn: document.getElementById('startBtn'),
  stopBtn: document.getElementById('stopBtn'),
  resetBtn: document.getElementById('resetBtn'),
  replayBtn: document.getElementById('replayBtn'),
  assistantAudio: document.getElementById('assistantAudio'),
  sideLogs: document.getElementById('sideLogs'),
  summaryText: document.getElementById('summaryText'),
  avgTurns: document.getElementById('avgTurns'),
  avgStt: document.getElementById('avgStt'),
  avgFirstToken: document.getElementById('avgFirstToken'),
  avgLlm: document.getElementById('avgLlm'),
  avgTts: document.getElementById('avgTts'),
  avgTotal: document.getElementById('avgTotal'),
  clearLogsBtn: document.getElementById('clearLogsBtn')
};

let ws = null;
let stream = null;
let audioContext = null;
let source = null;
let node = null;
let assistantAudioUrl = '';
let running = false;
let lastAssistantText = '';
let lastAudioReady = false;
let assistantPlaying = false;
let assistantAudioQueue = [];
let currentAudioChunk = null;
let assistantTtsOpen = false;
let activeSemanticTurnId = '';
let activeAssistantId = '';
let turnReadyAt = 0;
let lastSpeechEndedAt = 0;
let activeTurnSpeechEndedAt = 0;
let lastLlmFirstTokenMs = null;
let lastLlmLatencyMs = null;
let lastTtsLatencyMs = null;
let lastTotalLatencyMs = null;

const sessionStats = {
  startedAt: 0,
  events: 0,
  stt: [],
  semanticLlm: [],
  firstToken: [],
  llm: [],
  tts: [],
  total: []
};

const seenLatencyIds = {
  stt: new Set(),
  semanticLlm: new Set(),
  firstToken: new Set(),
  llm: new Set(),
  tts: new Set(),
  total: new Set()
};

function formatMs(value) {
  return Number.isFinite(Number(value)) ? `${Math.round(Number(value))} ms` : '-';
}

function avg(values) {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function pushLatency(bucket, id, value) {
  const number = finiteNumber(value);
  if (number === null) return;
  const key = String(id || `${bucket}-${sessionStats.events}-${sessionStats[bucket].length}`);
  if (seenLatencyIds[bucket].has(key)) return;
  seenLatencyIds[bucket].add(key);
  sessionStats[bucket].push(number);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[char]);
}

function trimText(value, max = 380) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}...` : text;
}

function safeJson(value) {
  try {
    return JSON.stringify(value, (key, item) => {
      if (key === 'audioBase64' || key === 'usage') return undefined;
      if (typeof item === 'number') return Math.round(item * 1000) / 1000;
      return item;
    });
  } catch {
    return String(value);
  }
}

function compactDetails(details) {
  if (details === undefined || details === null || details === '') return '';
  if (typeof details !== 'object') return trimText(details);

  const copy = { ...details };
  if (copy.details && typeof copy.details === 'object') {
    const inner = copy.details;
    copy.details = {
      reason: inner.reason,
      latencyMs: inner.latencyMs,
      firstTokenMs: inner.firstTokenMs,
      speechMs: inner.speechMs,
      silenceMs: inner.silenceMs,
      bufferedMs: inner.bufferedMs,
      targetSilenceMs: inner.targetSilenceMs,
      languageCode: inner.languageCode,
      languageProbability: inner.languageProbability,
      id: inner.id,
      audioTurnId: inner.audioTurnId,
      assistantId: inner.assistantId,
      semanticTurnId: inner.semanticTurnId,
      model: inner.model,
      bytes: inner.bytes,
      chars: inner.chars,
      chunkIndex: inner.chunkIndex,
      chunkCount: inner.chunkCount,
      streamed: inner.streamed,
      final: inner.final,
      firstAudioLatencyMs: inner.firstAudioLatencyMs,
      ttsStreamLatencyMs: inner.ttsStreamLatencyMs,
      text: inner.text
    };
  }
  return trimText(safeJson(copy));
}

function sideLogData(details = {}) {
  if (!details || typeof details !== 'object') return {};
  return details.details && typeof details.details === 'object' ? details.details : details;
}

function sessionAverages() {
  const turns = Math.max(sessionStats.total.length, sessionStats.llm.length);
  return {
    events: sessionStats.events,
    turns,
    stt: avg(sessionStats.stt),
    semanticLlm: avg(sessionStats.semanticLlm),
    firstToken: avg(sessionStats.firstToken),
    llm: avg(sessionStats.llm),
    tts: avg(sessionStats.tts),
    total: avg(sessionStats.total)
  };
}

function renderSessionSummary(stopped = false) {
  const summary = sessionAverages();
  if (els.avgTurns) els.avgTurns.textContent = String(summary.turns);
  if (els.avgStt) els.avgStt.textContent = formatMs(summary.stt);
  if (els.avgFirstToken) els.avgFirstToken.textContent = formatMs(summary.firstToken);
  if (els.avgLlm) els.avgLlm.textContent = formatMs(summary.llm);
  if (els.avgTts) els.avgTts.textContent = formatMs(summary.tts);
  if (els.avgTotal) els.avgTotal.textContent = formatMs(summary.total);
  if (!els.summaryText) return;

  const eventWord = summary.events === 1 ? 'event' : 'events';
  if (summary.turns) {
    els.summaryText.textContent = `${stopped ? 'Stopped: ' : ''}${summary.turns} replies, ${summary.events} ${eventWord}, total avg ${formatMs(summary.total)}.`;
    return;
  }
  els.summaryText.textContent = summary.events ? `${summary.events} ${eventWord} captured.` : 'No turns yet.';
}

function sessionSummaryLine() {
  const summary = sessionAverages();
  if (!summary.events) return '';
  return `Avg latency: STT ${formatMs(summary.stt)}, first token ${formatMs(summary.firstToken)}, LLM ${formatMs(summary.llm)}, TTS ${formatMs(summary.tts)}, total ${formatMs(summary.total)} (${summary.turns} replies).`;
}

function appendSideLog(event, details = {}) {
  if (!els.sideLogs) return;
  sessionStats.events += 1;
  const row = document.createElement('div');
  row.className = 'sideLogRow';
  const time = new Date().toLocaleTimeString('en-IN', { hour12: false });
  const detail = compactDetails(details);
  row.innerHTML = `
    <div class="sideLogMeta">
      <span class="sideLogType">${escapeHtml(event)}</span>
      <span>${escapeHtml(time)}</span>
    </div>
    <div class="sideLogDetail">${escapeHtml(detail || '-')}</div>
  `;
  els.sideLogs.append(row);
  while (els.sideLogs.children.length > 500) els.sideLogs.firstElementChild?.remove();
  els.sideLogs.scrollTop = els.sideLogs.scrollHeight;
}

function observeTiming(event, details = {}) {
  const data = sideLogData(details);
  const assistantId = data.assistantId || data.id;
  const semanticId = data.semanticTurnId;
  const audioTurnId = data.audioTurnId || data.transcriptionId;

  if (event === 'stt_done' || event === 'stt_result' || event === 'transcript') {
    pushLatency('stt', audioTurnId, data.latencyMs);
  }
  if (event === 'semantic_llm_result' || event === 'semantic_llm_stale' || event === 'semantic_llm_flush') {
    pushLatency('semanticLlm', `${data.ruleReason || ''}:${data.text || ''}:${data.decision || ''}`, data.latencyMs);
  }
  if (event === 'assistant_stream_start' || event === 'llm_first_token' || event === 'assistant_response') {
    pushLatency('firstToken', assistantId || semanticId, data.firstTokenMs);
  }
  if (event === 'assistant_response') {
    pushLatency('llm', assistantId || semanticId, data.latencyMs);
  }
  if (event === 'tts_done' || event === 'assistant_audio') {
    pushLatency('tts', assistantId || semanticId, data.ttsLatencyMs ?? data.latencyMs);
  }
  if (event === 'assistant_audio') {
    pushLatency('total', assistantId || semanticId, data.totalLatencyMs);
  }
}

function resetSessionStats(clearLogs = true) {
  sessionStats.startedAt = performance.now();
  sessionStats.events = 0;
  sessionStats.stt.length = 0;
  sessionStats.semanticLlm.length = 0;
  sessionStats.firstToken.length = 0;
  sessionStats.llm.length = 0;
  sessionStats.tts.length = 0;
  sessionStats.total.length = 0;
  Object.values(seenLatencyIds).forEach((set) => set.clear());
  if (clearLogs && els.sideLogs) els.sideLogs.textContent = '';
  renderSessionSummary();
}

function logConversation(event, details = {}, options = {}) {
  if (options.console !== false) {
    console.info(`[conversation] ${event}`, {
      at: new Date().toISOString(),
      ...details
    });
  }
  appendSideLog(event, details);
  observeTiming(event, details);
  renderSessionSummary(Boolean(options.stopped));
}

function websocketUrl() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${location.host}`;
}

function send(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function setConnection(connected) {
  els.connDot.classList.toggle('ok', connected);
  els.connText.textContent = connected ? 'Connected' : 'Disconnected';
  els.startBtn.disabled = !connected || running;
  els.resetBtn.disabled = !connected;
}

function setStage(stage, status, detail) {
  els.blob.classList.remove('listening', 'thinking', 'speaking');
  if (stage) els.blob.classList.add(stage);
  els.statusText.textContent = status;
  if (detail !== undefined) els.subStatusText.textContent = detail;
}

function renderLatency(extra = '') {
  const parts = [];
  if (lastLlmFirstTokenMs !== null && lastLlmLatencyMs === null) parts.push(`LLM first ${formatMs(lastLlmFirstTokenMs)}`);
  if (lastLlmLatencyMs !== null) parts.push(`LLM ${formatMs(lastLlmLatencyMs)}`);
  if (lastTtsLatencyMs !== null) parts.push(`TTS ${formatMs(lastTtsLatencyMs)}`);
  if (lastTotalLatencyMs !== null) parts.push(`total ${formatMs(lastTotalLatencyMs)}`);
  if (extra) parts.push(extra);
  els.latencyText.textContent = parts.join(' | ');
}

function stripThinking(text) {
  let value = String(text || '').trim();
  value = value.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (/<think>/i.test(value)) {
    const quote = [...value.matchAll(/["“]([^"”<>]{2,220})["”]/g)]
      .map((match) => match[1].trim())
      .filter((item) => !/\b(the user|I should|I need to|query|instruction)\b/i.test(item))
      .pop();
    value = quote || '';
  }
  value = value
    .replace(/<\/?think>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (/\b(the user|I should|I need to|query is|instruction mentioned)\b/i.test(value.slice(0, 260))) return '';
  return value;
}

function containsLeakedThinking(text) {
  return /<think>|<\/think>|\b(the user|I should|I need to|query is|instruction mentioned|No need for follow-up)\b/i
    .test(String(text || '').slice(0, 520));
}

function connect() {
  if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve();

  return new Promise((resolve, reject) => {
    ws = new WebSocket(websocketUrl());
    ws.binaryType = 'arraybuffer';

    ws.onopen = () => {
      setConnection(true);
      sendConversationSettings();
      resolve();
    };

    ws.onclose = () => {
      setConnection(false);
      setStage('', 'Disconnected.', 'Start the server and refresh this page.');
    };

    ws.onerror = () => {
      setStage('', 'Connection error.', 'Check the server terminal for details.');
      reject(new Error('WebSocket connection failed'));
    };

    ws.onmessage = (event) => handleMessage(JSON.parse(event.data));
  });
}

function sendConversationSettings() {
  send({
    type: 'settings',
    mode: 'careful',
    emitEveryFrame: false,
    externalAudioGuard: true,
    speechThreshold: 0.55,
    silenceThreshold: 0.24,
    minSilenceMs: 950,
    bargeInThreshold: 0.48,
    bargeInRms: 0.025,
    bargeInPeak: 0.08,
    bargeInSnrDb: 6,
    bargeInOnsetMs: 96,
    fullDuplexBargeIn: true
  });
}

function renderLiveText(text) {
  els.liveText.textContent = text || '';
}

const CONSOLE_LOG_TYPES = new Set([
  'speech_start',
  'speech_end',
  'barge_in_candidate',
  'barge_in',
  'assistant_start',
  'assistant_stream_start',
  'assistant_response',
  'tts_start',
  'tts_done',
  'stt_start',
  'stt_done',
  'stt_error'
]);

function handleLog(msg) {
  logConversation(msg.type || 'log', {
    message: msg.message,
    details: msg.details
  }, { console: CONSOLE_LOG_TYPES.has(msg.type) });
  if (msg.type === 'tts_start') assistantTtsOpen = true;
  if (['tts_done', 'tts_error', 'tts_skip', 'assistant_cancelled'].includes(msg.type)) {
    assistantTtsOpen = false;
    if (assistantPlaying && els.assistantAudio.paused && !assistantAudioQueue.length && !currentAudioChunk) {
      finishAssistantAudioQueue();
    }
  }
  if (msg.type === 'barge_in' && assistantPlaying) {
    stopAssistantPlayback(msg.type);
  }
  if (msg.type === 'speech_start') {
    if (assistantPlaying) stopAssistantPlayback('speech_start_during_playback');
    setStage('listening', 'Listening...', 'Keep speaking naturally.');
  }
  if (msg.type === 'speech_end') {
    lastSpeechEndedAt = performance.now();
    setStage('thinking', 'Processing speech...', 'Transcribing and checking turn completion.');
  }
  if (msg.type === 'assistant_start') {
    setStage('thinking', 'Thinking...', 'Sarvam is preparing the answer.');
  }
  if (msg.type === 'assistant_stream_start') {
    setStage('thinking', 'Answering...', 'Sarvam is streaming the reply.');
  }
  if (msg.type === 'tts_start') {
    setStage('thinking', 'Creating voice...', 'ElevenLabs is generating reply audio.');
  }
  if (msg.type === 'stt_error') {
    setStage('', 'STT failed.', msg.message || 'Check ElevenLabs STT settings.');
  }
}

function handleMessage(msg) {
  if (msg.event === 'ready') {
    logConversation('ready', { config: msg.config?.mode, modelAvailable: msg.modelAvailable });
    setConnection(true);
    setStage('', 'Ready.', 'Tap start and speak naturally.');
  }

  if (msg.event === 'settings') {
    setConnection(true);
    logConversation('settings', {
      mode: msg.config?.mode,
      externalAudioGuard: msg.config?.externalAudioGuard,
      minSilenceMs: msg.config?.minSilenceMs,
      semanticMinReadyAgeMs: msg.config?.semanticMinReadyAgeMs
    });
  }

  if (msg.event === 'log') {
    handleLog(msg);
  }

  if (msg.event === 'stt_result') {
    logConversation('stt_result', msg.transcript || {}, { console: false });
    const text = String(msg.transcript?.text || '').trim();
    if (text) {
      renderLiveText(text);
      setStage('thinking', 'Heard you.', 'Checking the turn.');
    }
  }

  if (msg.event === 'conversation_turn') {
    const text = String(msg.turn?.text || '').trim();
    logConversation('conversation_turn', {
      id: msg.turn?.id,
      text,
      languageCode: msg.turn?.languageCode,
      languageProbability: msg.turn?.languageProbability,
      audioTurnId: msg.turn?.audioTurnId
    }, { console: false });
    if (text) renderLiveText(text);
  }

  if (msg.event === 'conversation_turn_rejected') {
    const reason = msg.rejection?.filter?.reason || 'rejected';
    logConversation('conversation_turn_rejected', {
      reason,
      text: msg.rejection?.text,
      audioTurnId: msg.rejection?.audioTurnId,
      languageCode: msg.rejection?.languageCode
    }, { console: false });
    setStage('listening', 'Listening...', `Ignored: ${reason}`);
  }

  if (msg.event === 'semantic_wait') {
    logConversation('semantic_wait', {
      text: msg.pending?.text,
      reason: msg.pending?.reason,
      holdMs: msg.pending?.holdMs,
      chunks: msg.pending?.chunks
    });
    renderLiveText(msg.pending?.text || '');
    setStage('listening', 'Keep going...', 'The sentence sounds unfinished.');
  }

  if (msg.event === 'semantic_llm_result') {
    logConversation('semantic_llm_result', {
      status: msg.result?.status,
      decision: msg.result?.decision,
      reason: msg.result?.reason,
      latencyMs: msg.result?.latencyMs,
      ruleReason: msg.result?.ruleReason,
      text: msg.result?.text
    });
  }

  if (msg.event === 'semantic_llm_stale') {
    logConversation('semantic_llm_stale', {
      decision: msg.result?.decision,
      latencyMs: msg.result?.latencyMs,
      ruleReason: msg.result?.ruleReason,
      text: msg.result?.text,
      pendingText: msg.result?.pendingText
    });
  }

  if (msg.event === 'semantic_ignore') {
    logConversation('semantic_ignore', {
      decision: msg.result?.decision,
      reason: msg.result?.reason,
      latencyMs: msg.result?.latencyMs,
      text: msg.result?.text
    }, { console: false });
    renderLiveText('');
    setStage('listening', 'Listening...', 'Ignored filler or noise.');
  }

  if (msg.event === 'semantic_turn_ready') {
    activeSemanticTurnId = msg.turn?.id || '';
    activeAssistantId = '';
    turnReadyAt = performance.now();
    activeTurnSpeechEndedAt = lastSpeechEndedAt || turnReadyAt;
    lastLlmFirstTokenMs = null;
    lastLlmLatencyMs = null;
    lastTtsLatencyMs = null;
    lastTotalLatencyMs = null;
    renderLatency();
    logConversation('semantic_turn_ready', { text: msg.turn?.text, reason: msg.turn?.reason });
    renderLiveText(msg.turn?.text || '');
    setStage('thinking', 'Thinking...', 'Sending your turn to Sarvam.');
  }

  if (msg.event === 'assistant_delta') {
    if (msg.delta?.semanticTurnId && msg.delta.semanticTurnId !== activeSemanticTurnId) return;
    activeAssistantId = msg.delta?.id || activeAssistantId;
    lastLlmFirstTokenMs = Number.isFinite(Number(msg.delta?.firstTokenMs)) ? Number(msg.delta.firstTokenMs) : lastLlmFirstTokenMs;
    if (lastLlmFirstTokenMs !== null && activeAssistantId && !seenLatencyIds.firstToken.has(activeAssistantId)) {
      logConversation('llm_first_token', {
        id: activeAssistantId,
        semanticTurnId: msg.delta?.semanticTurnId,
        firstTokenMs: lastLlmFirstTokenMs
      }, { console: false });
    }
    const partial = stripThinking(msg.delta?.text || '');
    if (partial) {
      lastAssistantText = partial;
      renderLiveText(partial);
    }
    renderLatency();
    setStage('thinking', 'Answering...', 'Sarvam is streaming the reply.');
  }

  if (msg.event === 'assistant_response') {
    if (msg.response?.semanticTurnId && msg.response.semanticTurnId !== activeSemanticTurnId) return;
    activeAssistantId = msg.response?.id || activeAssistantId;
    lastLlmLatencyMs = Number.isFinite(Number(msg.response?.latencyMs)) ? Number(msg.response.latencyMs) : null;
    lastAssistantText = stripThinking(msg.response?.text || '') || 'I heard you. How can I help with that?';
    renderLiveText(lastAssistantText);
    renderLatency();
    logConversation('assistant_response', {
      id: msg.response?.id,
      semanticTurnId: msg.response?.semanticTurnId,
      latencyMs: lastLlmLatencyMs,
      firstTokenMs: msg.response?.firstTokenMs,
      streamed: msg.response?.streamed,
      model: msg.response?.model,
      text: lastAssistantText
    });
    setStage('thinking', 'Answer ready.', `Voice is preparing. LLM ${formatMs(lastLlmLatencyMs)}.`);
  }

  if (msg.event === 'assistant_audio') {
    if (msg.audio?.semanticTurnId && msg.audio.semanticTurnId !== activeSemanticTurnId) return;
    if (activeAssistantId && msg.audio?.assistantId && msg.audio.assistantId !== activeAssistantId) return;
    playAssistantAudio(msg.audio);
  }

  if (msg.event === 'assistant_cancelled') {
    if (msg.semanticTurnId && msg.semanticTurnId !== activeSemanticTurnId) return;
    if (msg.assistantId && activeAssistantId && msg.assistantId !== activeAssistantId) return;
    logConversation('assistant_cancelled', {
      reason: msg.reason,
      assistantId: msg.assistantId,
      semanticTurnId: msg.semanticTurnId
    }, { console: false });
    setStage('listening', 'Listening...', 'Previous reply cancelled.');
  }

  if (msg.event === 'assistant_skip' || msg.event === 'assistant_error') {
    logConversation(msg.event, {
      reason: msg.reason,
      message: msg.message,
      semanticTurnId: msg.semanticTurnId
    }, { console: false });
    renderLiveText(msg.message || msg.reason || 'Assistant answer failed.');
    setStage('', 'Assistant unavailable.', msg.message || msg.reason || 'Check Sarvam settings.');
  }

  if (msg.event === 'tts_skip' || msg.event === 'tts_error') {
    const detail = msg.message || msg.reason || 'Check ElevenLabs TTS settings.';
    logConversation(msg.event, {
      reason: msg.reason,
      message: msg.message,
      assistantId: msg.assistantId
    }, { console: false });
    setStage('', 'Voice unavailable.', detail);
  }
}

function base64ToBytes(base64) {
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function playAssistantAudio(audio = {}) {
  if (!audio.audioBase64) return;
  lastTtsLatencyMs = Number.isFinite(Number(audio.latencyMs)) ? Number(audio.latencyMs) : null;
  const computedTotalLatency = activeTurnSpeechEndedAt ? performance.now() - activeTurnSpeechEndedAt : (turnReadyAt ? performance.now() - turnReadyAt : null);
  if (lastTotalLatencyMs === null) lastTotalLatencyMs = computedTotalLatency;
  renderLatency(audio.streamed ? `chunk ${Number(audio.chunkIndex || 0) + 1}` : (audio.chunkCount ? `chunks ${audio.chunkCount}` : ''));
  logConversation('assistant_audio', {
    assistantId: audio.assistantId,
    semanticTurnId: audio.semanticTurnId,
    bytes: audio.bytes,
    mimeType: audio.mimeType,
    ttsLatencyMs: lastTtsLatencyMs,
    totalLatencyMs: lastTotalLatencyMs,
    ttsStreamLatencyMs: audio.ttsStreamLatencyMs,
    chunkIndex: audio.chunkIndex,
    chunkCount: audio.chunkCount,
    chunkChars: audio.chunkChars,
    streamed: audio.streamed,
    final: audio.final
  });

  const spokenText = String(audio.text || lastAssistantText || '').trim();
  const safeText = stripThinking(spokenText);
  if (containsLeakedThinking(spokenText)) {
    renderLiveText(safeText || 'Reply blocked because the server tried to speak reasoning.');
    setStage('', 'Restart needed.', 'Restart the VAD server so TTS receives only the final answer.');
    els.replayBtn.hidden = true;
    return;
  }

  assistantAudioQueue.push({ ...audio, safeText });
  if (els.assistantAudio.paused && !currentAudioChunk) playNextAssistantAudioChunk();
}

function finishAssistantAudioQueue() {
  assistantPlaying = false;
  currentAudioChunk = null;
  assistantTtsOpen = false;
  send({ type: 'ai_speaking', enabled: false });
  logConversation('audio_done');
  setStage(running ? 'listening' : '', running ? 'Listening...' : 'Ready.', running ? 'Speak again whenever you want.' : 'Tap start and speak naturally.');
}

function playNextAssistantAudioChunk() {
  const audio = assistantAudioQueue.shift();
  if (!audio) {
    finishAssistantAudioQueue();
    return;
  }
  currentAudioChunk = audio;

  if (assistantAudioUrl) URL.revokeObjectURL(assistantAudioUrl);

  const bytes = base64ToBytes(audio.audioBase64);
  const blob = new Blob([bytes], { type: audio.mimeType || 'audio/mpeg' });
  assistantAudioUrl = URL.createObjectURL(blob);
  els.assistantAudio.src = assistantAudioUrl;
  els.assistantAudio.volume = 1;
  lastAudioReady = true;
  els.replayBtn.hidden = true;

  els.assistantAudio.onplay = () => {
    const wasAlreadyPlaying = assistantPlaying;
    assistantPlaying = true;
    send({ type: 'ai_speaking', enabled: true });
    logConversation(wasAlreadyPlaying ? 'audio_chunk_play' : 'audio_play', {
      chunkIndex: audio.chunkIndex,
      streamed: audio.streamed
    });
    setStage('speaking', 'Speaking...', 'Listening will resume after the reply.');
    renderLiveText(audio.safeText || lastAssistantText);
  };

  els.assistantAudio.onended = els.assistantAudio.onerror = () => {
    logConversation('audio_chunk_done', {
      chunkIndex: audio.chunkIndex,
      streamed: audio.streamed,
      remaining: assistantAudioQueue.length
    });
    if (assistantAudioQueue.length) {
      playNextAssistantAudioChunk();
      return;
    }
    currentAudioChunk = null;
    if (assistantTtsOpen && audio.streamed && !audio.final) {
      setStage('speaking', 'Speaking...', 'Preparing the next audio chunk.');
      return;
    }
    finishAssistantAudioQueue();
  };

  els.assistantAudio.play().catch((error) => {
    els.replayBtn.hidden = false;
    setStage('', 'Tap play.', error.message);
    logConversation('audio_play_blocked', { error: error.message });
  });
}

function stopAssistantPlayback(reason) {
  const hadAudio = assistantPlaying || !els.assistantAudio.paused || assistantAudioQueue.length > 0;
  assistantAudioQueue = [];
  currentAudioChunk = null;
  assistantTtsOpen = false;
  if (!hadAudio) return;
  els.assistantAudio.pause();
  els.assistantAudio.currentTime = 0;
  assistantPlaying = false;
  send({ type: 'ai_speaking', enabled: false });
  logConversation('audio_interrupted', { reason });
  setStage('listening', 'Listening...', 'Interrupted. I am listening.');
}

async function startMic() {
  await connect();
  resetSessionStats(true);
  lastSpeechEndedAt = 0;
  activeTurnSpeechEndedAt = 0;
  send({ type: 'reset' });
  sendConversationSettings();
  logConversation('start_mic');

  stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    }
  });

  audioContext = new AudioContext({ latencyHint: 'interactive' });
  await audioContext.audioWorklet.addModule('/mic-worklet.js');
  source = audioContext.createMediaStreamSource(stream);
  node = new AudioWorkletNode(audioContext, 'vad-mic-worklet');

  node.port.onmessage = (event) => {
    if (event.data?.type === 'audio_config') return;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(event.data);
  };

  source.connect(node);
  node.connect(audioContext.destination);
  running = true;
  els.startBtn.disabled = true;
  els.stopBtn.disabled = false;
  els.replayBtn.hidden = true;
  setStage('listening', 'Listening...', 'Speak naturally. I will answer after your turn ends.');
}

async function stopMic() {
  stopAssistantPlayback('mic_stopped');
  send({ type: 'force_finalize', reason: 'conversation_stop' });
  if (node) node.disconnect();
  if (source) source.disconnect();
  if (stream) stream.getTracks().forEach((track) => track.stop());
  if (audioContext) await audioContext.close();
  node = null;
  source = null;
  stream = null;
  audioContext = null;
  running = false;
  activeSemanticTurnId = '';
  activeAssistantId = '';
  activeTurnSpeechEndedAt = 0;
  els.startBtn.disabled = !ws || ws.readyState !== WebSocket.OPEN;
  els.stopBtn.disabled = true;
  send({ type: 'ai_speaking', enabled: false });
  logConversation('stop_mic');
  const summary = sessionSummaryLine();
  logConversation('session_summary', sessionAverages(), { stopped: true });
  renderSessionSummary(true);
  setStage('', 'Stopped.', summary || 'Tap start to talk again.');
}

function resetConversation() {
  send({ type: 'reset' });
  resetSessionStats(true);
  renderLiveText('');
  els.assistantAudio.removeAttribute('src');
  if (assistantAudioUrl) URL.revokeObjectURL(assistantAudioUrl);
  assistantAudioUrl = '';
  lastAssistantText = '';
  lastAudioReady = false;
  assistantPlaying = false;
  assistantAudioQueue = [];
  currentAudioChunk = null;
  assistantTtsOpen = false;
  activeSemanticTurnId = '';
  activeAssistantId = '';
  turnReadyAt = 0;
  lastSpeechEndedAt = 0;
  activeTurnSpeechEndedAt = 0;
  lastLlmFirstTokenMs = null;
  lastLlmLatencyMs = null;
  lastTtsLatencyMs = null;
  lastTotalLatencyMs = null;
  renderLatency();
  els.replayBtn.hidden = true;
  logConversation('reset');
  setStage(running ? 'listening' : '', running ? 'Listening...' : 'Ready.', running ? 'Speak naturally.' : 'Tap start and speak naturally.');
}

els.startBtn.addEventListener('click', () => {
  startMic().catch((error) => {
    running = false;
    els.startBtn.disabled = !ws || ws.readyState !== WebSocket.OPEN;
    els.stopBtn.disabled = true;
    setStage('', 'Mic failed.', error.message);
  });
});

els.stopBtn.addEventListener('click', () => {
  stopMic().catch((error) => setStage('', 'Stop failed.', error.message));
});

els.resetBtn.addEventListener('click', resetConversation);

els.clearLogsBtn.addEventListener('click', () => {
  resetSessionStats(true);
});

els.replayBtn.addEventListener('click', () => {
  if (!lastAudioReady) return;
  els.assistantAudio.currentTime = 0;
  els.assistantAudio.play().catch((error) => setStage('', 'Playback failed.', error.message));
});

window.addEventListener('beforeunload', () => {
  send({ type: 'ai_speaking', enabled: false });
  if (assistantAudioUrl) URL.revokeObjectURL(assistantAudioUrl);
});

connect().catch(() => {
  setConnection(false);
});
