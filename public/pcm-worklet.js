// AudioWorklet capture for dictation: downmix to mono, resample to 16 kHz (averaging, like the ScriptProcessor fallback),
// and post 100 ms Float32 chunks with their RMS level so the pause detector and level meter keep working.
const RATE = 16000;
const CHUNK = RATE / 10; // 100 ms
const rms = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * a[i]; return Math.sqrt(s / Math.max(1, a.length)); };

class PcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / RATE;
    this.src = new Float32Array(0);
    this.phase = 0;
    this.out = new Float32Array(CHUNK);
    this.outLen = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length) return true;
    const n = input[0].length, channels = input.length;
    const mono = new Float32Array(n);
    for (let c = 0; c < channels; c++) {
      const d = input[c];
      for (let i = 0; i < n; i++) mono[i] += d[i];
    }
    if (channels > 1) for (let i = 0; i < n; i++) mono[i] /= channels;
    const src = new Float32Array(this.src.length + n);
    src.set(this.src); src.set(mono, this.src.length);
    const len = src.length;
    let pos = this.phase;
    while (this.outLen < CHUNK) {
      if (this.step >= 1) {
        if (pos + this.step > len) break;
        const a = Math.floor(pos), b = Math.min(len, Math.floor(pos + this.step));
        let s = 0; for (let k = a; k < b; k++) s += src[k];
        this.out[this.outLen++] = b > a ? s / (b - a) : src[a];
      } else {
        if (pos + 1 >= len) break;
        const a = Math.floor(pos), f = pos - a;
        this.out[this.outLen++] = src[a] * (1 - f) + src[a + 1] * f;
      }
      pos += this.step;
    }
    const drop = Math.min(len, Math.floor(pos));
    this.src = drop ? src.slice(drop) : src;
    this.phase = pos - drop;
    if (this.outLen === CHUNK) {
      const pcm = this.out;
      this.port.postMessage({ pcm, level: rms(pcm) });
      this.out = new Float32Array(CHUNK);
      this.outLen = 0;
    }
    return true;
  }
}
registerProcessor('pcm-processor', PcmProcessor);
