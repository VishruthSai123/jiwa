// Microphone capture and reply playback for a phone voice call.
export class VoiceAudio {
  constructor() {
    this.capture = null;
    this.playCtx = null;
    this.sources = new Set();
    this.nextTime = 0;
    this.rate = 24000;
    this.onPlaybackLevel = null;
  }

  get active() {
    return !!this.capture;
  }

  async start({ rate = 24000, onPacket, onLevel, onPlaybackLevel }) {
    this.stop();
    this.onPlaybackLevel = typeof onPlaybackLevel === "function" ? onPlaybackLevel : null;
    if (!navigator.mediaDevices?.getUserMedia)
      throw Error("Microphone isn't available in this browser.");
    this.rate = rate > 0 ? rate : 24000;
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) throw Error("Audio isn't available in this browser.");
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (error) {
      const name = error?.name || "";
      if (name === "NotAllowedError" || name === "SecurityError")
        throw Error(
          location.protocol === "https:" || location.hostname === "localhost"
            ? "Microphone permission was blocked. Allow microphone access for this site and try again."
            : "Microphone access needs an HTTPS connection. Open this app over HTTPS and try again.",
        );
      if (name === "NotFoundError" || name === "OverconstrainedError")
        throw Error("No microphone was found on this phone.");
      if (name === "NotReadableError")
        throw Error("The microphone is busy in another app. Close it and try again.");
      throw Error("The microphone could not be started.");
    }
    let ctx;
    try {
      ctx = new AudioCtor();
      await ctx.audioWorklet.addModule("/audio-worklet.js");
      const source = ctx.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(ctx, "jiwa-pcm", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
        processorOptions: { rate: this.rate },
      });
      const sink = ctx.createGain();
      sink.gain.value = 0;
      source.connect(node);
      node.connect(sink);
      sink.connect(ctx.destination);
      const batchBytes = Math.max(320, Math.round((this.rate / 10) * 2));
      let chunks = [];
      let bytes = 0;
      node.port.onmessage = (event) => {
        if (!this.capture || this.capture.node !== node) return;
        const { pcm, level } = event.data || {};
        if (!(pcm instanceof ArrayBuffer)) return;
        onLevel?.(Number(level) || 0);
        chunks.push(new Uint8Array(pcm));
        bytes += pcm.byteLength;
        if (bytes >= batchBytes) {
          const full = new Uint8Array(bytes);
          let offset = 0;
          for (const chunk of chunks) {
            full.set(chunk, offset);
            offset += chunk.length;
          }
          chunks = [];
          bytes = 0;
          onPacket?.(full);
        }
      };
      this.capture = { stream, ctx, source, node, sink };
      if (ctx.state === "suspended") await ctx.resume();
    } catch (error) {
      stream.getTracks().forEach((track) => track.stop());
      try {
        await ctx?.close();
      } catch {}
      throw error;
    }
    const PlayCtor = window.AudioContext || window.webkitAudioContext;
    this.playCtx = new PlayCtor();
    if (this.playCtx.state === "suspended") await this.playCtx.resume();
    this.nextTime = 0;
  }

  enqueue(bytes) {
    if (!this.playCtx || !this.capture) return;
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const samples = Math.floor(data.length / 2);
    if (!samples) return;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const buffer = this.playCtx.createBuffer(1, samples, 24000);
    const channel = buffer.getChannelData(0);
    let energy = 0;
    for (let i = 0; i < samples; i++) {
      const sample = view.getInt16(i * 2, true) / 32768;
      channel[i] = sample;
      energy += sample * sample;
    }
    this.onPlaybackLevel?.(Math.min(1, Math.sqrt(energy / samples) * 3.2));
    const now = this.playCtx.currentTime;
    if (this.nextTime > now + 20) this.flush();
    const source = this.playCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.playCtx.destination);
    source.onended = () => {
      this.sources.delete(source);
      try {
        source.disconnect();
      } catch {}
    };
    const start = Math.max(now + 0.03, this.nextTime);
    source.start(start);
    this.nextTime = start + buffer.duration;
    this.sources.add(source);
  }

  flush() {
    for (const source of this.sources) {
      try {
        source.stop();
        source.disconnect();
      } catch {}
    }
    this.sources.clear();
    this.nextTime = 0;
    this.onPlaybackLevel?.(0);
  }

  stop() {
    this.flush();
    this.onPlaybackLevel = null;
    const capture = this.capture;
    this.capture = null;
    if (capture) {
      try {
        capture.node.port.onmessage = null;
        capture.source.disconnect();
        capture.node.disconnect();
        capture.sink.disconnect();
      } catch {}
      capture.stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {}
      });
      capture.ctx.close?.().catch?.(() => {});
    }
    if (this.playCtx) {
      try {
        this.playCtx.close?.().catch?.(() => {});
      } catch {}
      this.playCtx = null;
    }
  }
}
