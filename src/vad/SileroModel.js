const path = require('path');
const ort = require('onnxruntime-node');
class SileroModel {
  constructor(config = {}) { this.sampleRate = config.sampleRate || 16000; this.frameSize = config.frameSize || 512; this.modelPath = config.modelPath || path.resolve(process.cwd(), 'models/silero_vad.onnx'); this.session = null; this.state = null; this.sr = null; this.available = false; }
  resetState() { this.state = new ort.Tensor('float32', new Float32Array(2 * 1 * 128), [2, 1, 128]); }
  async load() { this.session = await ort.InferenceSession.create(this.modelPath, { executionProviders: ['cpu'], graphOptimizationLevel: 'all' }); this.sr = new ort.Tensor('int64', BigInt64Array.from([BigInt(this.sampleRate)]), []); this.resetState(); this.available = true; }
  normalizeFrame(frame) { if (frame.length === this.frameSize) return frame; if (frame.length > this.frameSize) return frame.slice(0, this.frameSize); const padded = new Float32Array(this.frameSize); padded.set(frame); return padded; }
  async predict(frame) { if (!this.available || !this.session) return 0; const input = this.normalizeFrame(frame); const result = await this.session.run({ input: new ort.Tensor('float32', input, [1, input.length]), state: this.state, sr: this.sr }); this.state = result.stateN; return Number(result.output.data[0] || 0); }
}
module.exports = SileroModel;
