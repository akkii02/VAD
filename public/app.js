const els = {
  connDot: document.getElementById('connDot'),
  connText: document.getElementById('connText'),
  connectBtn: document.getElementById('connectBtn'),
  startBtn: document.getElementById('startBtn'),
  stopBtn: document.getElementById('stopBtn'),
  finalizeBtn: document.getElementById('finalizeBtn'),
  resetBtn: document.getElementById('resetBtn'),
  noiseSuppression: document.getElementById('noiseSuppression'),
  externalAudioGuard: document.getElementById('externalAudioGuard'),
  aiSpeaking: document.getElementById('aiSpeaking'),
  emitFrames: document.getElementById('emitFrames'),
  mode: document.getElementById('mode'),
  speechThreshold: document.getElementById('speechThreshold'),
  silenceThreshold: document.getElementById('silenceThreshold'),
  minSilenceMs: document.getElementById('minSilenceMs'),
  bargeInThreshold: document.getElementById('bargeInThreshold'),
  speechThresholdVal: document.getElementById('speechThresholdVal'),
  silenceThresholdVal: document.getElementById('silenceThresholdVal'),
  minSilenceMsVal: document.getElementById('minSilenceMsVal'),
  bargeInThresholdVal: document.getElementById('bargeInThresholdVal'),
  state: document.getElementById('state'),
  score: document.getElementById('score'),
  scoreBar: document.getElementById('scoreBar'),
  instantRaw: document.getElementById('instantRaw'),
  rms: document.getElementById('rms'),
  rmsBar: document.getElementById('rmsBar'),
  snr: document.getElementById('snr'),
  snrBar: document.getElementById('snrBar'),
  noise: document.getElementById('noise'),
  bg: document.getElementById('bg'),
  speechMs: document.getElementById('speechMs'),
  silenceMs: document.getElementById('silenceMs'),
  targetMs: document.getElementById('targetMs'),
  bufferedMs: document.getElementById('bufferedMs'),
  pauses: document.getElementById('pauses'),
  density: document.getElementById('density'),
  quality: document.getElementById('quality'),
  lastAudio: document.getElementById('lastAudio'),
  frames: document.getElementById('frames'),
  turns: document.getElementById('turns'),
  avgTurn: document.getElementById('avgTurn'),
  barges: document.getElementById('barges'),
  falseStarts: document.getElementById('falseStarts'),
  farfrr: document.getElementById('farfrr'),
  sttStatus: document.getElementById('sttStatus'),
  sttLanguage: document.getElementById('sttLanguage'),
  transcriptText: document.getElementById('transcriptText'),
  diagModel: document.getElementById('diagModel'),
  diagMic: document.getElementById('diagMic'),
  diagSilence: document.getElementById('diagSilence'),
  diagStart: document.getElementById('diagStart'),
  diagEnd: document.getElementById('diagEnd'),
  diagRecording: document.getElementById('diagRecording'),
  diagBarge: document.getElementById('diagBarge'),
  diagOverall: document.getElementById('diagOverall'),
  logs: document.getElementById('logs'),
  // Test suite elements
  vuBar: document.getElementById('vuBar'),
  micLevel: document.getElementById('micLevel'),
  sileroBar: document.getElementById('sileroBar'),
  sileroScore: document.getElementById('sileroScore'),
  snrTestBar: document.getElementById('snrTestBar'),
  snrValue: document.getElementById('snrValue'),
  detectionOrb: document.getElementById('detectionOrb'),
  detectionLabel: document.getElementById('detectionLabel'),
  checkModel: document.getElementById('checkModel'),
  checkMic: document.getElementById('checkMic'),
  checkNoise: document.getElementById('checkNoise'),
  checkSpeech: document.getElementById('checkSpeech'),
  checkEnd: document.getElementById('checkEnd'),
  checkAudio: document.getElementById('checkAudio'),
  checkTranscript: document.getElementById('checkTranscript')
};

let ws;
let audioContext;
let stream;
let node;
let source;

const modePresets = {
  fast: { speechThreshold: 0.42, silenceThreshold: 0.3, minSilenceMs: 520 },
  balanced: { speechThreshold: 0.45, silenceThreshold: 0.3, minSilenceMs: 700 },
  careful: { speechThreshold: 0.45, silenceThreshold: 0.3, minSilenceMs: 1150 },
  external: { speechThreshold: 0.55, silenceThreshold: 0.24, minSilenceMs: 1150 }
};

const diag = {
  model: null,
  mic: false,
  sawStart: false,
  sawEnd: false,
  recording: false,
  barge: false,
  stuck: false,
  lastEndReason: '',
  lastStats: null
};

// Test suite state
const tests = {
  model: false,
  mic: false,
  noise: false,
  speech: false,
  end: false,
  audio: false,
  transcript: false,
  micFrameCount: 0,
  noiseFrameThreshold: 30 // Need 30 non-speech frames to consider noise calibrated
};

function log(type, message, details) {
  const row = document.createElement('div');
  row.className = 'log';
  const time = new Date().toLocaleTimeString('en-IN', { hour12: false });
  row.innerHTML = `<span class="time">${time}</span> <span class="type">${type}</span> ${message}${details ? ` ${JSON.stringify(details)}` : ''}`;
  els.logs.prepend(row);
  while (els.logs.children.length > 250) els.logs.lastChild.remove();
}

function setLight(element, status, text) {
  element.classList.remove('ok', 'warn', 'bad', 'idle');
  element.classList.add(status);
  element.querySelector('strong').textContent = text;
}

function setCheck(element, status) {
  element.classList.remove('pass', 'fail');
  const icon = element.querySelector('.checkIcon');
  if (status === 'pass') {
    element.classList.add('pass');
    icon.textContent = '✅';
  } else if (status === 'fail') {
    element.classList.add('fail');
    icon.textContent = '❌';
  } else {
    icon.textContent = '⏳';
  }
}

function renderDiagnostics() {
  const stats = diag.lastStats;
  const score = Number(stats?.probability || 0);
  const speaking = Boolean(stats?.speaking);
  const silenceGood = stats && !speaking && score < Number(els.silenceThreshold.value);
  const endingSoon = stats?.paused && Number(stats.silenceMs || 0) > 0;
  const suppressedAudio = Boolean(stats?.suppressed);

  setLight(els.diagModel, diag.model === true ? 'ok' : diag.model === false ? 'bad' : 'idle', diag.model === true ? 'loaded' : diag.model === false ? 'missing' : 'waiting');
  setLight(els.diagMic, diag.mic ? 'ok' : 'idle', diag.mic ? 'live' : 'off');
  setLight(els.diagSilence, silenceGood || suppressedAudio ? 'ok' : speaking ? 'warn' : 'idle', suppressedAudio ? 'suppressed' : silenceGood ? 'clean' : speaking ? 'speech' : 'waiting');
  setLight(els.diagStart, diag.sawStart ? 'ok' : 'idle', diag.sawStart ? 'detected' : 'waiting');

  if (diag.lastEndReason === 'max_turn') setLight(els.diagEnd, 'bad', 'max turn');
  else if (diag.sawEnd) setLight(els.diagEnd, 'ok', diag.lastEndReason || 'ended');
  else if (endingSoon) setLight(els.diagEnd, 'warn', 'ending');
  else setLight(els.diagEnd, 'idle', 'waiting');

  setLight(els.diagRecording, diag.recording ? 'ok' : 'idle', diag.recording ? 'ready' : 'waiting');
  setLight(els.diagBarge, diag.barge ? 'ok' : els.aiSpeaking.checked ? 'warn' : 'idle', diag.barge ? 'detected' : els.aiSpeaking.checked ? 'armed' : 'off');

  if (diag.stuck || diag.lastEndReason === 'max_turn') setLight(els.diagOverall, 'bad', 'not good');
  else if (diag.sawStart && diag.sawEnd && diag.recording) setLight(els.diagOverall, 'ok', 'good');
  else if (diag.sawStart && !diag.sawEnd) setLight(els.diagOverall, 'warn', 'testing');
  else setLight(els.diagOverall, 'idle', 'waiting');
}

function renderTestSuite(stats) {
  if (!stats) return;

  const rms = Number(stats.rms || 0);
  const prob = Number(stats.probability || 0);
  const instantRaw = Number(stats.instantRawProbability || stats.rawProbability || 0);
  const snrDb = Number(stats.snrDb || 0);

  // VU meter: convert RMS to dB-like scale for display
  const rmsDb = rms > 0 ? 20 * Math.log10(rms) : -60;
  const vuPct = Math.max(0, Math.min(100, ((rmsDb + 60) / 60) * 100));
  els.vuBar.style.width = `${vuPct}%`;
  els.micLevel.textContent = `${rmsDb.toFixed(1)} dB`;

  // Silero score bar
  els.sileroBar.style.width = `${Math.min(100, prob * 100)}%`;
  els.sileroScore.textContent = prob.toFixed(3);

  // SNR bar (map -10 to 30 dB range)
  const snrPct = Math.max(0, Math.min(100, ((snrDb + 10) / 40) * 100));
  els.snrTestBar.style.width = `${snrPct}%`;
  els.snrValue.textContent = `${snrDb.toFixed(1)} dB`;

  // Detection orb
  const orb = els.detectionOrb;
  orb.classList.remove('silence', 'speech', 'ending', 'suppressed');
  if (stats.suppressed) {
    orb.classList.add('suppressed');
    els.detectionLabel.textContent = 'Suppressed';
  } else if (stats.speaking && !stats.paused) {
    orb.classList.add('speech');
    els.detectionLabel.textContent = 'Speaking';
  } else if (stats.paused) {
    orb.classList.add('ending');
    els.detectionLabel.textContent = 'Ending...';
  } else {
    orb.classList.add('silence');
    els.detectionLabel.textContent = 'Silence';
  }

  // Test checklist updates
  tests.micFrameCount++;

  if (!tests.mic && rms > 0.0001) {
    tests.mic = true;
    setCheck(els.checkMic, 'pass');
  }

  if (!tests.noise && tests.micFrameCount > tests.noiseFrameThreshold && Number(stats.noise?.updatedFrames || 0) > 10) {
    tests.noise = true;
    setCheck(els.checkNoise, 'pass');
  }

  if (!tests.speech && stats.speaking) {
    tests.speech = true;
    setCheck(els.checkSpeech, 'pass');
  }
}

function setConnected(on) {
  els.connDot.classList.toggle('ok', on);
  els.connText.textContent = on ? 'Connected' : 'Disconnected';
  els.startBtn.disabled = !on;
  els.finalizeBtn.disabled = !on;
  els.resetBtn.disabled = !on;
  renderDiagnostics();
}

function send(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

function connect() {
  if (ws && ws.readyState === WebSocket.OPEN) return;
  ws = new WebSocket(`ws://${location.host}`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => {
    setConnected(true);
    log('WS', 'connected');
    sendSettings();
  };
  ws.onclose = () => {
    setConnected(false);
    log('WS', 'closed');
  };
  ws.onerror = () => log('WS', 'error');
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.event === 'ready') {
      diag.model = Boolean(msg.modelAvailable);
      tests.model = diag.model;
      setCheck(els.checkModel, diag.model ? 'pass' : 'fail');
      log('READY', 'VAD ready', { modelAvailable: msg.modelAvailable, mode: msg.config?.mode });
      renderDiagnostics();
    }
    if (msg.event === 'log') {
      if (msg.type === 'speech_start') diag.sawStart = true;
      if (msg.type === 'speech_end') {
        diag.sawEnd = true;
        diag.lastEndReason = msg.details?.reason || '';
        if (!tests.end) {
          tests.end = true;
          setCheck(els.checkEnd, 'pass');
        }
      }
      if (msg.type === 'barge_in') diag.barge = true;
      if (msg.type === 'stt_skip') renderTranscript({ status: msg.details?.reason || 'skipped', text: '-' });
      if (msg.type === 'stt_error') renderTranscript({ status: 'error', text: msg.message });
      log(msg.type || 'LOG', msg.message, msg.details);
      renderDiagnostics();
    }
    if (msg.event === 'vad_frame') renderStats(msg.stats, msg.metrics);
    if (msg.event === 'metrics') renderMetrics(msg.metrics);
    if (msg.event === 'audio_turn_ready') log('AUDIO', 'turn ready for STT provider', msg.turn);
    if (msg.event === 'speech_audio') renderAudio(msg.wavBase64);
    if (msg.event === 'stt_result') renderTranscript(msg.transcript);
    if (msg.event === 'conversation_turn_rejected') log('TURN FILTER', msg.rejection?.filter?.reason || 'conversation turn rejected', msg.rejection);
    if (msg.event === 'conversation_turn') log('TURN', msg.turn?.text || 'conversation turn ready', msg.turn);
  };
}

async function startMic() {
  connect();
  resetDiagnosticsForRun();
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: els.noiseSuppression.checked, autoGainControl: true }
  });
  audioContext = new AudioContext({ latencyHint: 'interactive' });
  await audioContext.audioWorklet.addModule('/mic-worklet.js');
  source = audioContext.createMediaStreamSource(stream);
  node = new AudioWorkletNode(audioContext, 'vad-mic-worklet');
  node.port.onmessage = (event) => {
    if (event.data?.type === 'audio_config') {
      log('MIC', 'audio config', event.data);
      return;
    }
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(event.data);
  };
  source.connect(node);
  node.connect(audioContext.destination);
  diag.mic = true;
  els.startBtn.disabled = true;
  els.stopBtn.disabled = false;
  log('MIC', 'started');
  renderDiagnostics();
}

async function stopMic() {
  send({ type: 'force_finalize', reason: 'mic_stopped' });
  if (node) node.disconnect();
  if (source) source.disconnect();
  if (stream) stream.getTracks().forEach((track) => track.stop());
  if (audioContext) await audioContext.close();
  node = null;
  source = null;
  stream = null;
  audioContext = null;
  diag.mic = false;
  els.startBtn.disabled = !ws || ws.readyState !== WebSocket.OPEN;
  els.stopBtn.disabled = true;
  log('MIC', 'stopped');
  renderDiagnostics();
}

function sendSettings() {
  for (const input of [els.speechThreshold, els.silenceThreshold, els.minSilenceMs, els.bargeInThreshold]) {
    document.getElementById(`${input.id}Val`).textContent = input.value;
  }
  send({
    type: 'settings',
    mode: els.mode.value,
    emitEveryFrame: els.emitFrames.checked,
    externalAudioGuard: els.externalAudioGuard.checked,
    speechThreshold: Number(els.speechThreshold.value),
    silenceThreshold: Number(els.silenceThreshold.value),
    minSilenceMs: Number(els.minSilenceMs.value),
    bargeInThreshold: Number(els.bargeInThreshold.value)
  });
}

function applyModePreset() {
  const preset = modePresets[els.mode.value] || modePresets.balanced;
  els.speechThreshold.value = preset.speechThreshold.toFixed(2);
  els.silenceThreshold.value = preset.silenceThreshold.toFixed(2);
  els.minSilenceMs.value = String(preset.minSilenceMs);
  sendSettings();
}

function pct(value, max) {
  return `${Math.max(0, Math.min(100, (value / max) * 100))}%`;
}

function fixed(value, n = 2) {
  return Number(value || 0).toFixed(n);
}

function qualityVerdict(stats) {
  const score = Number(stats.probability || 0);
  const speechMs = Number(stats.speechMs || 0);
  const silenceMs = Number(stats.silenceMs || 0);
  const targetMs = Number(stats.targetSilenceMs || 0);
  if (stats.speaking && speechMs >= 10000 && silenceMs === 0) return 'bad: stuck speech';
  if (stats.suppressed) return `good: suppressed ${stats.background?.label || 'audio'}`;
  if (stats.paused && silenceMs > 0 && silenceMs < targetMs) return 'good: ending soon';
  if (!stats.speaking && score < Number(els.silenceThreshold.value)) return 'good: silence';
  if (stats.speaking && speechMs < 10000) return 'good: speech';
  if (!stats.speaking) return 'ok: idle';
  return 'watch';
}

function resetDiagnosticsForRun() {
  diag.sawStart = false;
  diag.sawEnd = false;
  diag.recording = false;
  diag.barge = false;
  diag.stuck = false;
  diag.lastEndReason = '';
  diag.lastStats = null;
  tests.mic = false;
  tests.noise = false;
  tests.speech = false;
  tests.end = false;
  tests.audio = false;
  tests.transcript = false;
  tests.micFrameCount = 0;
  setCheck(els.checkMic, 'pending');
  setCheck(els.checkNoise, 'pending');
  setCheck(els.checkSpeech, 'pending');
  setCheck(els.checkEnd, 'pending');
  setCheck(els.checkAudio, 'pending');
  setCheck(els.checkTranscript, 'pending');
  renderTranscript({ status: 'waiting', text: '-', languageCode: '-' });
  renderDiagnostics();
}

function renderStats(stats, metrics) {
  diag.lastStats = stats;
  diag.stuck = Boolean(stats.speaking && Number(stats.speechMs || 0) >= 10000 && Number(stats.silenceMs || 0) === 0);
  els.state.textContent = stats.state || 'SILENCE';
  els.score.textContent = fixed(stats.probability, 2);
  els.scoreBar.style.width = pct(stats.probability || 0, 1);
  els.instantRaw.textContent = fixed(stats.instantRawProbability || stats.rawProbability, 4);
  els.rms.textContent = fixed(stats.rms, 4);
  els.rmsBar.style.width = pct(stats.rms || 0, 0.08);
  els.snr.textContent = `${fixed(stats.snrDb, 1)} dB`;
  els.snrBar.style.width = pct(Math.max(0, stats.snrDb || 0), 24);
  els.noise.textContent = fixed(stats.noise?.rms, 4);
  els.bg.textContent = stats.background?.label || '-';
  els.speechMs.textContent = Math.round(stats.speechMs || 0);
  els.silenceMs.textContent = Math.round(stats.silenceMs || 0);
  els.targetMs.textContent = Math.round(stats.targetSilenceMs || 0);
  els.bufferedMs.textContent = Math.round(stats.bufferedMs || 0);
  els.pauses.textContent = `${stats.pauseCount || 0} / ${stats.resumeCount || 0}`;
  els.density.textContent = fixed(stats.speechDensity, 2);
  els.quality.textContent = qualityVerdict(stats);

  renderTestSuite(stats);
  renderDiagnostics();
  if (metrics) renderMetrics(metrics);
}

function renderMetrics(metrics = {}) {
  els.frames.textContent = metrics.frames || 0;
  els.turns.textContent = metrics.turns || 0;
  els.avgTurn.textContent = `${metrics.avgTurnMs || 0} ms`;
  els.barges.textContent = metrics.bargeIns || 0;
  els.falseStarts.textContent = metrics.falseStarts || 0;
  const far = metrics.labels?.far;
  const frr = metrics.labels?.frr;
  els.farfrr.textContent = `${far == null ? '-' : fixed(far, 2)} / ${frr == null ? '-' : fixed(frr, 2)}`;
}

function renderAudio(base64) {
  if (!base64) return;
  diag.recording = true;
  if (!tests.audio) {
    tests.audio = true;
    setCheck(els.checkAudio, 'pass');
  }
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
  els.lastAudio.src = url;
  renderDiagnostics();
}

function renderTranscript(transcript = {}) {
  const text = String(transcript.text || '').trim();
  const status = transcript.status || (text ? 'ready' : 'empty');
  els.sttStatus.textContent = status;
  els.sttLanguage.textContent = transcript.languageCode || transcript.language_code || '-';
  els.transcriptText.textContent = text || '-';
  if (text && text !== '-' && !tests.transcript) {
    tests.transcript = true;
    setCheck(els.checkTranscript, 'pass');
  }
}

// ── Event listeners ──
els.connectBtn.addEventListener('click', connect);
els.startBtn.addEventListener('click', startMic);
els.stopBtn.addEventListener('click', stopMic);
els.finalizeBtn.addEventListener('click', () => send({ type: 'force_finalize', reason: 'manual_finalize' }));
els.resetBtn.addEventListener('click', () => { resetDiagnosticsForRun(); send({ type: 'reset' }); });
els.externalAudioGuard.addEventListener('change', () => {
  if (els.externalAudioGuard.checked) {
    const preset = modePresets.external;
    els.speechThreshold.value = preset.speechThreshold.toFixed(2);
    els.silenceThreshold.value = preset.silenceThreshold.toFixed(2);
    els.minSilenceMs.value = String(preset.minSilenceMs);
    sendSettings();
  } else {
    applyModePreset();
  }
  renderDiagnostics();
});
els.aiSpeaking.addEventListener('change', () => { send({ type: 'ai_speaking', enabled: els.aiSpeaking.checked }); renderDiagnostics(); });
els.mode.addEventListener('input', applyModePreset);
for (const input of [els.emitFrames, els.speechThreshold, els.silenceThreshold, els.minSilenceMs, els.bargeInThreshold]) {
  input.addEventListener('input', sendSettings);
}
document.querySelectorAll('[data-label]').forEach((button) => {
  button.addEventListener('click', () => send({ type: 'mark', label: button.dataset.label }));
});

connect();
renderDiagnostics();
