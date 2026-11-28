import type { AcousticSettings } from "../types/ultron";

const ULTRON_WORKLET_CODE = `
class UltronPitchProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: "pitchSemitones", defaultValue: -1, minValue: -12, maxValue: 12, automationRate: "k-rate" },
      { name: "bypass", defaultValue: 0, minValue: 0, maxValue: 1, automationRate: "k-rate" }
    ];
  }

  constructor() {
    super();
    this.BUF_SIZE = 8192;
    this.MASK = 8191;
    this.WIN = 2048;
    this.buf = new Float32Array(this.BUF_SIZE);
    this.writeIdx = 0;
    this.phase = 0;
  }

  readInterpolated(delay) {
    let pos = this.writeIdx - delay;
    while (pos < 0) pos += this.BUF_SIZE;
    const i0 = Math.floor(pos) & this.MASK;
    const i1 = (i0 + 1) & this.MASK;
    const frac = pos - Math.floor(pos);
    return this.buf[i0] * (1 - frac) + this.buf[i1] * frac;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !input[0] || !output || !output[0]) return true;

    const inCh = input[0];
    const outCh = output[0];
    const semitones = parameters.pitchSemitones[0];
    const bypass = parameters.bypass[0] > 0.5 || Math.abs(semitones) < 0.05;
    const ratio = Math.pow(2, semitones / 12);
    const delta = (1 - ratio) / this.WIN;

    for (let i = 0; i < inCh.length; i++) {
      const sample = inCh[i];
      this.buf[this.writeIdx] = sample;

      if (bypass) {
        outCh[i] = sample;
      } else {
        this.phase += delta;
        if (this.phase >= 1) this.phase -= 1;
        if (this.phase < 0) this.phase += 1;

        const pA = this.phase;
        const pB = (pA + 0.5) >= 1 ? (pA - 0.5) : (pA + 0.5);

        const sA = this.readInterpolated(pA * this.WIN);
        const sB = this.readInterpolated(pB * this.WIN);

        const wA = 0.5 * (1 - Math.cos(2 * Math.PI * pA));
        const wB = 0.5 * (1 - Math.cos(2 * Math.PI * pB));

        outCh[i] = sA * wA + sB * wB;
      }

      this.writeIdx = (this.writeIdx + 1) & this.MASK;
    }
    return true;
  }
}

class UltronBitcrushProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: "mix", defaultValue: 0.63, minValue: 0, maxValue: 1, automationRate: "k-rate" },
      { name: "bypass", defaultValue: 0, minValue: 0, maxValue: 1, automationRate: "k-rate" }
    ];
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !input[0] || !output || !output[0]) return true;

    const inCh = input[0];
    const outCh = output[0];
    const mix = parameters.mix[0];
    const bypass = parameters.bypass[0] > 0.5 || mix <= 0.001;
    const levels = 2048; // 12-bit signed resolution (-2048..2047)

    for (let i = 0; i < inCh.length; i++) {
      const x = inCh[i];
      if (bypass) {
        outCh[i] = x;
      } else {
        const crushed = Math.round(x * levels) / levels;
        outCh[i] = x * (1 - mix) + crushed * mix;
      }
    }
    return true;
  }
}

registerProcessor("ultron-pitch-processor", UltronPitchProcessor);
registerProcessor("ultron-bitcrush-processor", UltronBitcrushProcessor);
`;

function createLargeHallImpulse(ctx: AudioContext, durationSec = 2.4, decay = 3.2): AudioBuffer {
  const sampleRate = ctx.sampleRate;
  const length = Math.floor(sampleRate * durationSec);
  const impulse = ctx.createBuffer(2, length, sampleRate);

  for (let ch = 0; ch < 2; ch++) {
    const data = impulse.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < length; i++) {
      const t = i / length;
      // Early reflection pre-delay (~18ms)
      if (i < sampleRate * 0.018) {
        data[i] = 0;
        continue;
      }
      const white = Math.random() * 2 - 1;
      // Subtle dark metallic hall damping
      lp = lp * 0.68 + white * 0.32;
      data[i] = lp * Math.pow(1 - t, decay) * 0.75;
    }
  }
  return impulse;
}

class UltronAudioEngine {
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private currentSource: AudioBufferSourceNode | null = null;
  private frequencyBuffer: Uint8Array<ArrayBuffer> | null = null;
  private timeDomainBuffer: Uint8Array<ArrayBuffer> | null = null;

  private micAnalyser: AnalyserNode | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micFreqBuffer: Uint8Array<ArrayBuffer> | null = null;

  // Live API gapless 24kHz PCM queue
  private liveNextStartTime = 0;
  private liveActiveSources: Set<AudioBufferSourceNode> = new Set();

  // Persistent 5-stage Metallic DSP Chain
  private dspInitPromise: Promise<void> | null = null;
  private dspReady = false;
  private dspInputNode: GainNode | null = null;

  // Stage 1: Pitch Shift (-5 semitones)
  private pitchNode: AudioWorkletNode | null = null;

  // Stage 2: 40 Hz Robot Buzz modulation
  private buzzDryGain: GainNode | null = null;
  private buzzModGain: GainNode | null = null;
  private buzzModDepth: GainNode | null = null;
  private buzzOsc: OscillatorNode | null = null;

  // Stage 3: 0.15 Hz Metallic Flanger
  private flangeDryGain: GainNode | null = null;
  private flangeWetGain: GainNode | null = null;
  private flangeDelay: DelayNode | null = null;
  private flangeFeedback: GainNode | null = null;
  private flangeLfo: OscillatorNode | null = null;

  // Stage 4: 12-bit Bitcrusher
  private bitcrushNode: AudioWorkletNode | null = null;

  // Stage 5: Large-Hall Spatial Reverb
  private reverbDryGain: GainNode | null = null;
  private reverbWetGain: GainNode | null = null;
  private convolverNode: ConvolverNode | null = null;

  public ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === "suspended") {
      void this.ctx.resume();
    }
    if (!this.analyser) {
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.72;
      this.frequencyBuffer = new Uint8Array(this.analyser.frequencyBinCount);
      this.timeDomainBuffer = new Uint8Array(this.analyser.fftSize);
      this.analyser.connect(this.ctx.destination);
    }
    return this.ctx;
  }

  private async ensureDspChain(settings: AcousticSettings): Promise<GainNode> {
    const ctx = this.ensureContext();
    if (this.dspReady && this.dspInputNode) {
      this.updateDspSettings(settings);
      return this.dspInputNode;
    }
    if (this.dspInitPromise) {
      await this.dspInitPromise;
      this.updateDspSettings(settings);
      return this.dspInputNode!;
    }

    this.dspInitPromise = (async () => {
      const inputNode = ctx.createGain();
      this.dspInputNode = inputNode;

      // Load AudioWorklet processors for Pitch Shift and 12-bit Bitcrusher
      let workletsLoaded = false;
      if (ctx.audioWorklet) {
        try {
          const blob = new Blob([ULTRON_WORKLET_CODE], {
            type: "application/javascript",
          });
          const url = URL.createObjectURL(blob);
          try {
            await ctx.audioWorklet.addModule(url);
            workletsLoaded = true;
          } finally {
            URL.revokeObjectURL(url);
          }
        } catch (err) {
          console.warn("AudioWorklet DSP fallback to native Web Audio nodes:", err);
        }
      }

      // Stage 1 Output Node
      let stage1Out: AudioNode = inputNode;
      if (workletsLoaded) {
        this.pitchNode = new AudioWorkletNode(ctx, "ultron-pitch-processor");
        inputNode.connect(this.pitchNode);
        stage1Out = this.pitchNode;
      }

      // Stage 2: 40 Hz Robot Buzz (Low-Frequency AM)
      const stage2Sum = ctx.createGain();
      this.buzzDryGain = ctx.createGain();
      this.buzzModGain = ctx.createGain();
      this.buzzModDepth = ctx.createGain();
      this.buzzOsc = ctx.createOscillator();
      this.buzzOsc.type = "sine";
      this.buzzOsc.frequency.value = 40;

      stage1Out.connect(this.buzzDryGain);
      this.buzzDryGain.connect(stage2Sum);

      stage1Out.connect(this.buzzModGain);
      this.buzzOsc.connect(this.buzzModDepth);
      this.buzzModDepth.connect(this.buzzModGain.gain);
      this.buzzModGain.connect(stage2Sum);
      this.buzzOsc.start();

      // Stage 3: 0.15 Hz Metallic Flanger
      const stage3Sum = ctx.createGain();
      this.flangeDryGain = ctx.createGain();
      this.flangeWetGain = ctx.createGain();
      this.flangeDelay = ctx.createDelay(0.05);
      this.flangeDelay.delayTime.value = 0.0045;
      this.flangeFeedback = ctx.createGain();
      this.flangeFeedback.gain.value = 0.36;

      this.flangeLfo = ctx.createOscillator();
      this.flangeLfo.type = "sine";
      this.flangeLfo.frequency.value = 0.15;
      const flangeLfoDepth = ctx.createGain();
      flangeLfoDepth.gain.value = 0.0028;
      this.flangeLfo.connect(flangeLfoDepth);
      flangeLfoDepth.connect(this.flangeDelay.delayTime);
      this.flangeLfo.start();

      stage2Sum.connect(this.flangeDryGain);
      this.flangeDryGain.connect(stage3Sum);

      stage2Sum.connect(this.flangeDelay);
      this.flangeDelay.connect(this.flangeFeedback);
      this.flangeFeedback.connect(this.flangeDelay);
      this.flangeDelay.connect(this.flangeWetGain);
      this.flangeWetGain.connect(stage3Sum);

      // Stage 4: 12-bit Bitcrusher
      let stage4Out: AudioNode = stage3Sum;
      if (workletsLoaded) {
        this.bitcrushNode = new AudioWorkletNode(ctx, "ultron-bitcrush-processor");
        stage3Sum.connect(this.bitcrushNode);
        stage4Out = this.bitcrushNode;
      }

      // Stage 5: Spatial Large-Hall Reverb
      const stage5Sum = ctx.createGain();
      this.reverbDryGain = ctx.createGain();
      this.reverbWetGain = ctx.createGain();
      this.convolverNode = ctx.createConvolver();
      this.convolverNode.buffer = createLargeHallImpulse(ctx, 2.4, 3.2);

      const hallDamping = ctx.createBiquadFilter();
      hallDamping.type = "lowpass";
      hallDamping.frequency.value = 4200;

      stage4Out.connect(this.reverbDryGain);
      this.reverbDryGain.connect(stage5Sum);

      stage4Out.connect(this.convolverNode);
      this.convolverNode.connect(hallDamping);
      hallDamping.connect(this.reverbWetGain);
      this.reverbWetGain.connect(stage5Sum);

      // Final Mastering Compressor -> AnalyserNode (visual pulse reads final filtered output!)
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -18;
      compressor.knee.value = 14;
      compressor.ratio.value = 3.5;
      compressor.attack.value = 0.004;
      compressor.release.value = 0.18;

      stage5Sum.connect(compressor);
      compressor.connect(this.analyser!);

      this.dspReady = true;
    })();

    await this.dspInitPromise;
    this.updateDspSettings(settings);
    return this.dspInputNode!;
  }

  public updateDspSettings(_settings?: AcousticSettings): void {
    if (!this.ctx || !this.dspReady) return;
    const now = this.ctx.currentTime;

    // Strictly enforced Ultron vocal tone DSP parameters:
    // Pitch shift: -1st | 40Hz buzz: 100% | 0.15Hz flanger: 100% | 12-bit crunch: 63% | Hall reverb: 15%
    const pitchSemitones = -1;
    const buzzMix = 1.0;
    const flangeMix = 1.0;
    const bitcrushMix = 0.63;
    const reverbMix = 0.15;

    // Stage 1: Pitch Shift (-1 semitone)
    if (this.pitchNode) {
      const pParam = this.pitchNode.parameters.get("pitchSemitones");
      const bParam = this.pitchNode.parameters.get("bypass");
      pParam?.setValueAtTime(pitchSemitones, now);
      bParam?.setValueAtTime(0, now);
    }

    // Stage 2: 40 Hz Robot Buzz (100%)
    if (this.buzzDryGain && this.buzzModGain && this.buzzModDepth) {
      this.buzzDryGain.gain.setTargetAtTime(1 - buzzMix * 0.4, now, 0.02);
      this.buzzModGain.gain.setTargetAtTime(buzzMix * 0.5, now, 0.02);
      this.buzzModDepth.gain.setTargetAtTime(buzzMix * 0.5, now, 0.02);
    }

    // Stage 3: 0.15 Hz Metallic Flanger (100%)
    if (this.flangeDryGain && this.flangeWetGain) {
      this.flangeDryGain.gain.setTargetAtTime(1 - flangeMix * 0.35, now, 0.02);
      this.flangeWetGain.gain.setTargetAtTime(flangeMix, now, 0.02);
    }

    // Stage 4: 12-bit Bitcrusher (63%)
    if (this.bitcrushNode) {
      const mParam = this.bitcrushNode.parameters.get("mix");
      const bParam = this.bitcrushNode.parameters.get("bypass");
      mParam?.setValueAtTime(bitcrushMix, now);
      bParam?.setValueAtTime(0, now);
    }

    // Stage 5: Large-Hall Spatial Reverb (15%)
    if (this.reverbDryGain && this.reverbWetGain) {
      this.reverbDryGain.gain.setTargetAtTime(1, now, 0.02);
      this.reverbWetGain.gain.setTargetAtTime(reverbMix, now, 0.02);
    }
  }

  public attachMicStream(stream: MediaStream): void {
    const ctx = this.ensureContext();
    this.detachMicStream();
    this.micSource = ctx.createMediaStreamSource(stream);
    this.micAnalyser = ctx.createAnalyser();
    this.micAnalyser.fftSize = 128;
    this.micAnalyser.smoothingTimeConstant = 0.65;
    this.micFreqBuffer = new Uint8Array(this.micAnalyser.frequencyBinCount);
    this.micSource.connect(this.micAnalyser);
  }

  public detachMicStream(): void {
    if (this.micSource) {
      try {
        this.micSource.disconnect();
      } catch {
        // Ignore already disconnected node
      }
      this.micSource = null;
    }
    this.micAnalyser = null;
    this.micFreqBuffer = null;
  }

  public stopPlayback(): void {
    if (this.currentSource) {
      try {
        this.currentSource.onended = null;
        this.currentSource.stop();
        this.currentSource.disconnect();
      } catch {
        // Ignore if already stopped
      }
      this.currentSource = null;
    }
    this.clearLivePlaybackQueue();
  }

  public clearLivePlaybackQueue(): void {
    for (const src of this.liveActiveSources) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {
        // Ignore stopped node
      }
    }
    this.liveActiveSources.clear();
    this.liveNextStartTime = 0;
  }

  public async playBase64Wav(
    base64Audio: string,
    settings: AcousticSettings,
    onEnded: () => void
  ): Promise<void> {
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") {
      await ctx.resume();
    }
    this.stopPlayback();

    const dspInput = await this.ensureDspChain(settings);

    const binaryString = window.atob(base64Audio);
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }

    const audioBuffer = await ctx.decodeAudioData(bytes.buffer.slice(0));
    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(dspInput);

    source.onended = () => {
      if (this.currentSource === source) {
        this.currentSource = null;
        onEnded();
      }
    };

    this.currentSource = source;
    source.start(0);
  }

  // Schedule raw 24kHz mono 16-bit LE PCM chunks from Gemini Live API gaplessly
  public async schedulePcm24kChunk(
    base64Pcm: string,
    settings: AcousticSettings,
    onDrain?: () => void
  ): Promise<void> {
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    const dspInput = await this.ensureDspChain(settings);

    const binaryString = window.atob(base64Pcm);
    const byteLength = binaryString.length;
    const bytes = new Uint8Array(byteLength);
    for (let i = 0; i < byteLength; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }

    const sampleCount = Math.floor(byteLength / 2);
    if (sampleCount === 0) return;

    const int16 = new Int16Array(bytes.buffer, 0, sampleCount);
    const float32 = new Float32Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      float32[i] = int16[i] / 32768;
    }

    const audioBuffer = ctx.createBuffer(1, sampleCount, 24000);
    audioBuffer.getChannelData(0).set(float32);

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(dspInput);

    const now = ctx.currentTime;
    if (this.liveNextStartTime < now) {
      this.liveNextStartTime = now + 0.015;
    }
    const startAt = this.liveNextStartTime;
    this.liveNextStartTime += audioBuffer.duration;

    this.liveActiveSources.add(source);
    source.onended = () => {
      this.liveActiveSources.delete(source);
      if (this.liveActiveSources.size === 0 && onDrain) {
        onDrain();
      }
    };

    source.start(startAt);
  }

  public samplePlaybackMetrics(): {
    rms: number;
    bass: number;
    mid: number;
    high: number;
    bins: number[];
  } {
    if (!this.analyser || !this.frequencyBuffer || !this.timeDomainBuffer) {
      return { rms: 0, bass: 0, mid: 0, high: 0, bins: [] };
    }

    this.analyser.getByteFrequencyData(this.frequencyBuffer);
    this.analyser.getByteTimeDomainData(this.timeDomainBuffer);

    let sumSquares = 0;
    for (let i = 0; i < this.timeDomainBuffer.length; i++) {
      const normalized = (this.timeDomainBuffer[i] - 128) / 128;
      sumSquares += normalized * normalized;
    }
    const rms = Math.min(
      1,
      Math.sqrt(sumSquares / this.timeDomainBuffer.length) * 2.5
    );

    const len = this.frequencyBuffer.length;
    const bandAvg = (start: number, end: number) => {
      let total = 0;
      const count = Math.max(1, end - start);
      for (let i = start; i < end && i < len; i++) {
        total += this.frequencyBuffer![i];
      }
      return total / (count * 255);
    };

    const bins: number[] = [];
    const stride = Math.max(1, Math.floor(len / 48));
    for (let i = 0; i < 48; i++) {
      const idx = Math.min(len - 1, i * stride);
      bins.push(this.frequencyBuffer[idx] / 255);
    }

    return {
      rms,
      bass: bandAvg(0, 8),
      mid: bandAvg(8, 32),
      high: bandAvg(32, 64),
      bins,
    };
  }

  public sampleMicLevel(): number {
    if (!this.micAnalyser || !this.micFreqBuffer) {
      return 0;
    }
    this.micAnalyser.getByteFrequencyData(this.micFreqBuffer);
    let total = 0;
    for (let i = 0; i < this.micFreqBuffer.length; i++) {
      total += this.micFreqBuffer[i];
    }
    return Math.min(1, total / (this.micFreqBuffer.length * 160));
  }
}

export const ultronAudioEngine = new UltronAudioEngine();

// Clean box-averaged downsampler to 16 kHz mono 16-bit LE PCM
export function float32To16kPcmBase64(
  input: Float32Array,
  inputSampleRate: number
): string {
  const targetRate = 16000;
  let samples: Float32Array;

  if (inputSampleRate > targetRate) {
    const ratio = inputSampleRate / targetRate;
    const newLength = Math.floor(input.length / ratio);
    samples = new Float32Array(newLength);
    for (let i = 0; i < newLength; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      const count = Math.max(1, end - start);
      for (let j = start; j < end; j++) {
        sum += input[j];
      }
      samples[i] = sum / count;
    }
  } else {
    samples = input;
  }

  const buffer = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }

  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return window.btoa(binary);
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        reject(new Error("Failed to encode audio buffer."));
        return;
      }
      const commaIndex = result.indexOf(",");
      resolve(commaIndex >= 0 ? result.slice(commaIndex + 1) : result);
    };
    reader.onerror = () => reject(new Error("Failed to read recorded audio blob."));
    reader.readAsDataURL(blob);
  });
}

export function downloadBase64Wav(base64: string, filename: string): void {
  const byteCharacters = window.atob(base64);
  const byteNumbers = new Array(byteCharacters.length);
  for (let i = 0; i < byteCharacters.length; i++) {
    byteNumbers[i] = byteCharacters.charCodeAt(i);
  }
  const blob = new Blob([new Uint8Array(byteNumbers)], { type: "audio/wav" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
