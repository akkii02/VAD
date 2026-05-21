/**
 * Production-grade AudioWorklet processor for VAD.
 * - Uses a ring buffer instead of ever-growing array to avoid GC pressure
 * - Linear interpolation resampling from browser sampleRate → 16 kHz
 * - Emits exactly 512-sample Float32Array frames as transferable buffers
 */
class VadMicWorklet extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.frameSize = 512;
    this.frame = new Float32Array(this.frameSize);
    this.frameOffset = 0;

    // Ring buffer for resampling – holds up to 1 second of input
    this.ringCapacity = Math.max(8192, Math.ceil(sampleRate));
    this.ring = new Float32Array(this.ringCapacity);
    this.writePos = 0;
    this.readIndex = 0.0;  // fractional read position
    this.available = 0;     // samples available to read

    this.ratio = sampleRate / this.targetRate;
    this.port.postMessage({
      type: 'audio_config',
      inputSampleRate: sampleRate,
      outputSampleRate: this.targetRate,
      frameSize: this.frameSize,
      ringCapacity: this.ringCapacity
    });
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel || channel.length === 0) return true;

    // Write incoming samples into ring buffer
    for (let i = 0; i < channel.length; i++) {
      this.ring[this.writePos] = channel[i];
      this.writePos = (this.writePos + 1) % this.ringCapacity;
    }
    this.available += channel.length;

    // Prevent ring buffer overflow – if we fall too far behind, drop old data
    if (this.available > this.ringCapacity - 256) {
      const drop = this.available - (this.ringCapacity - 256);
      this.available -= drop;
      this.readIndex = 0;
    }

    // Resample and emit 512-sample frames
    // Each output sample consumes `ratio` input samples
    while (this.available >= this.ratio + 1) {
      const basePos = (this.writePos - this.available + this.ringCapacity) % this.ringCapacity;
      const actualReadPos = basePos + this.readIndex;
      const leftIdx = Math.floor(actualReadPos) % this.ringCapacity;
      const rightIdx = (leftIdx + 1) % this.ringCapacity;
      const frac = actualReadPos - Math.floor(actualReadPos);

      this.frame[this.frameOffset] = this.ring[leftIdx] + (this.ring[rightIdx] - this.ring[leftIdx]) * frac;
      this.frameOffset++;
      this.readIndex += this.ratio;

      // Consume fully read samples
      const consumed = Math.floor(this.readIndex);
      if (consumed > 0) {
        this.available -= consumed;
        this.readIndex -= consumed;
      }

      if (this.frameOffset === this.frameSize) {
        const output = new Float32Array(this.frame);
        this.port.postMessage(output.buffer, [output.buffer]);
        this.frameOffset = 0;
      }
    }

    return true;
  }
}

registerProcessor('vad-mic-worklet', VadMicWorklet);
