// Captures microphone audio, resamples it to the session rate and posts 20 ms
// Int16 mono frames to the main thread.
class JiwaPcmProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = options?.processorOptions || {};
    this.targetRate = Number(opts.rate) > 0 ? Number(opts.rate) : 24000;
    this.ratio = sampleRate / this.targetRate;
    this.pending = [];
    this.pos = 0;
    this.frame = new Int16Array(Math.round(this.targetRate / 50));
    this.frameOffset = 0;
    this.energy = 0;
    this.count = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel || !channel.length) return true;
    for (let i = 0; i < channel.length; i++) this.pending.push(channel[i]);
    while (this.pos + 1 < this.pending.length) {
      const i0 = Math.floor(this.pos);
      const frac = this.pos - i0;
      const value =
        this.pending[i0] * (1 - frac) + this.pending[i0 + 1] * frac;
      const sample = Math.max(-1, Math.min(1, value));
      this.frame[this.frameOffset++] =
        sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
      this.energy += sample * sample;
      this.count++;
      if (this.frameOffset === this.frame.length) {
        const pcm = this.frame;
        this.frame = new Int16Array(pcm.length);
        this.frameOffset = 0;
        const level = Math.sqrt(this.energy / Math.max(1, this.count));
        this.energy = 0;
        this.count = 0;
        this.port.postMessage({ pcm: pcm.buffer, level }, [pcm.buffer]);
      }
      this.pos += this.ratio;
    }
    const drop = Math.floor(this.pos) - 1;
    if (drop > 0) {
      this.pending = this.pending.slice(drop);
      this.pos -= drop;
      if (this.pos < 0) this.pos = 0;
    }
    return true;
  }
}

registerProcessor("jiwa-pcm", JiwaPcmProcessor);
