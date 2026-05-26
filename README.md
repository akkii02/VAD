# VAD Lab

Standalone VAD-only test app built from the production VAD checklist and the existing Hindi voice AI project.

## Includes

- Browser mic capture with AudioWorklet
- 16 kHz mono Float32 PCM frames, 512 samples per frame
- Local Silero ONNX VAD
- RMS, peak, ZCR, spectral centroid, spectral flatness, and band-energy features
- Adaptive noise floor and SNR calculation
- Rule-based background sound classification
- Speech/silence state machine with onset, pause, resume, hangover, and max-turn logic
- Pre-roll buffer and final speech WAV preview
- Manual finalize on Stop Mic or the Finalize button
- Optional ElevenLabs Scribe STT after accepted speech turns
- Streaming Sarvam LLM answer deltas before final TTS synthesis
- Barge-in simulation while AI playback is toggled on
- Browser noise suppression toggle and stricter external-audio guard
- Live logs, JSONL event logs, frame stats, metrics, and manual FAR/FRR labels
- Debug frame logs: sampled by default, or every frame when enabled
- Fast, balanced, and careful tuning modes

## Run

```bash
npm install
npm start
```

On Windows PowerShell, if script execution blocks `npm`, use:

```powershell
npm.cmd install
npm.cmd start
```

Open:

```txt
http://localhost:3200
```

For maximum debugging, enable the **Every frame** checkbox in the UI, or set:

```env
VAD_DEBUG_FRAME_LOG=true
```

This writes `frame` entries with speech score, raw Silero probability, RMS, SNR, background label/reason, suppression state, endpoint state, and pause/resume counters. With the checkbox off, the JSONL log still writes `frame_sample` entries based on `VAD_LOG_EVERY_N_FRAMES`.

When external-audio guard is enabled, live near-field speech can also pass through a strict energy/SNR gate (`VAD_EXTERNAL_ENERGY_*`). This helps environments where Silero raw probability is low but the microphone signal has clear voice-level RMS, peak, and SNR.

## Conversational AI handoff

Use **careful** mode with external-audio guard for conversational testing. Accepted speech turns produce:

- `speech_audio`: the final WAV preview
- `audio_turn_ready`: provider-neutral WAV audio plus VAD metadata
- `stt_result`: the raw STT result for the UI
- `conversation_turn`: a clean transcript chunk
- `semantic_wait`: semantic VAD is holding an incomplete user thought
- `semantic_turn_ready`: the final merged user turn for an AI response
- `assistant_delta`: streaming Sarvam answer text for immediate UI feedback
- `assistant_response`: the final cleaned answer that is sent to TTS

After STT, a provider-neutral turn filter rejects obvious non-user turns before LLM handoff, while still showing the raw `stt_result` for debugging. It drops empty transcripts, bracket-only labels such as `[background noise]`, filler-only turns such as `um`/`hmm`, and very low-confidence one-word outputs unless they are common short commands like `hello`, `yes`, `no`, or `stop`. If a real transcript contains inline bracket labels, the LLM-facing `conversation_turn.text` is cleaned before handoff, for example `hello [background music]` becomes `hello`. Rejections emit `conversation_turn_rejected` in the UI/logs.

The VAD core stops at `audio_turn_ready`. The current ElevenLabs code is only an STT adapter used for testing; another STT provider can consume the same audio turn without changing acoustic VAD logic. Semantic VAD is also provider-neutral: it works on cleaned text from any STT and does not depend on a specific language, STT, or TTS provider.

Example WebSocket payload:

```json
{
  "event": "audio_turn_ready",
  "turn": {
    "id": "audio-1779555421007",
    "type": "audio_turn",
    "source": "acoustic_vad",
    "vad": { "speechMs": 1824, "bufferedMs": 4192, "speechDensity": 0.43 },
    "audio": { "format": "wav", "sampleRate": 16000, "durationMs": 4192 }
  },
  "wavBase64": "..."
}
```

```json
{
  "event": "conversation_turn",
  "turn": {
    "type": "conversation_turn",
    "role": "user",
    "audioTurnId": "audio-1779555421007",
    "text": "मुझे LLM और Deep Learning के बारे में बता सकते हो?",
    "languageCode": "hin",
    "vad": { "speechMs": 1824, "bufferedMs": 4192 },
    "audio": { "sampleRate": 16000, "durationMs": 4192 }
  }
}
```

Set `CONVERSATION_WEBHOOK_URL=http://localhost:<your-ai-server>/turn` to also POST each final user turn to another local service.

## Structure

```txt
src/server.js                  Web server and WebSocket runtime
src/config.js                  Env config and product modes
src/audio/audioUtils.js         PCM, RMS, SNR, WAV helpers
src/audio/AudioBuffer.js        Pre-roll and speech buffer
src/vad/SileroModel.js          ONNX model wrapper
src/vad/FeatureExtractor.js     RMS, peak, ZCR, spectral features
src/vad/NoiseFloorEstimator.js  Adaptive room noise model
src/vad/BackgroundClassifier.js Rule-based noise classifier
src/vad/VadStateMachine.js      Speech/silence state machine
src/vad/BargeInDetector.js      Playback interruption detector
src/vad/VadPipeline.js          Complete VAD fusion pipeline
src/stt/ElevenLabsStt.js        Optional ElevenLabs transcription wrapper
src/metrics/MetricsCollector.js Metrics and manual labels
src/metrics/FileLogger.js       Persistent JSONL event logs
public/index.html               Test UI
public/app.js                   Browser client
public/mic-worklet.js           Mic resampling/framing
models/silero_vad.onnx          Local VAD model
logs/vad-events-*.jsonl         Saved VAD event logs
```

By default this app can run as a VAD-only lab. If `ELEVENLABS_API_KEY` is set, accepted `speech_end` recordings are also sent to ElevenLabs Speech to Text and the transcript is shown in the UI.


