/*
 * AudioWorklet processor: mixes the captured tab audio down to mono and ships
 * it to the offscreen document in small batches. Playback to the user is
 * handled separately by a direct MediaStreamSource -> destination connection,
 * so this node only feeds the analyser.
 */

class BeatKeyCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const requested = options?.processorOptions?.batchSize;
    this.batchSize = Number.isInteger(requested) && requested >= 128 ? requested : 4096;
    this.buffer = new Float32Array(this.batchSize);
    this.offset = 0;
    this.frames = 0;
    this.running = true;

    this.port.onmessage = (event) => {
      if (event.data?.type === 'stop') {
        this.running = false;
        this.flush();
      }
    };
  }

  flush() {
    if (this.offset === 0) return;
    const chunk = this.buffer.slice(0, this.offset);
    this.offset = 0;
    this.port.postMessage({ type: 'samples', samples: chunk }, [chunk.buffer]);
  }

  process(inputs) {
    if (!this.running) return false;
    const input = inputs[0];
    if (input && input.length > 0) {
      const left = input[0];
      const right = input.length > 1 ? input[1] : null;
      const count = left.length;

      for (let i = 0; i < count; i += 1) {
        let sample;
        if (right) sample = (left[i] + right[i]) * 0.5;
        else sample = left[i];

        this.buffer[this.offset] = sample;
        this.offset += 1;

        if (this.offset === this.batchSize) {
          const chunk = this.buffer;
          this.buffer = new Float32Array(this.batchSize);
          this.offset = 0;
          this.frames += 1;
          this.port.postMessage({ type: 'samples', samples: chunk }, [chunk.buffer]);
        }
      }
    }
    return true;
  }
}

registerProcessor('beatkey-capture', BeatKeyCaptureProcessor);
