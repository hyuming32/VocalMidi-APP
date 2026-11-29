// MDX-Net（UVR）人聲分離：與 vocalmidi/separate.py 的 MDXCore 相同流程。
// 推論引擎由外部注入（瀏覽器用 onnxruntime-web，測試用 onnxruntime-node）。
import { rfft2, irfft2, workspace } from './fft.js';

export const MODEL_RATE = 44100;

export const PRESETS = {
  'uvr-mdx-net-voc_ft': { nFft: 7680, compensate: 1.021, stem: 'vocals' },
  'uvr_mdxnet_kara_2': { nFft: 5120, compensate: 1.035, stem: 'instrumental' },
};

export class MDXCore {
  /** model: async (Float32Array[4*dimF*dimT]) => Float32Array */
  constructor(model, { nFft = 7680, hop = 1024, dimF = 3072, dimT = 256, compensate = 1.0 } = {}) {
    Object.assign(this, { model, nFft, hop, dimF, dimT, compensate });
    this.nBins = (nFft >> 1) + 1;
    this.chunk = hop * (dimT - 1);
    this.trim = nFft >> 1;
    this.gen = this.chunk - 2 * this.trim;
    this.window = new Float64Array(nFft);
    for (let n = 0; n < nFft; n++) this.window[n] = 0.5 - 0.5 * Math.cos(2 * Math.PI * n / nFft);
    const length = (dimT - 1) * hop + nFft;
    const wsum = new Float64Array(length);
    for (let t = 0; t < dimT; t++) for (let n = 0; n < nFft; n++) wsum[t * hop + n] += this.window[n] ** 2;
    this.wsum = new Float64Array(this.chunk);
    for (let i = 0; i < this.chunk; i++) this.wsum[i] = Math.max(wsum[this.trim + i], 1e-8);
    this.work = workspace(nFft);
    const b = this.nBins;
    this.bufs = { fa: new Float64Array(nFft), fb: new Float64Array(nFft),
      Ar: new Float64Array(b), Ai: new Float64Array(b), Br: new Float64Array(b), Bi: new Float64Array(b) };
  }

  chunkCount(frames) {
    const pad = this.gen - (frames % this.gen);
    return (frames + pad) / this.gen;
  }

  /** left/right：長度 chunk 的片段 → spec Float32Array [4, dimF, dimT]。 */
  stft(left, right) {
    const { nFft, hop, trim, chunk, dimF, dimT, window } = this;
    const { fa, fb, Ar, Ai, Br, Bi } = this.bufs;
    const spec = new Float32Array(4 * dimF * dimT);
    const F = dimF * dimT;
    // numpy reflect 填補：不重複邊界樣本。
    const at = (x, i) => {
      let j = i - trim;
      if (j < 0) j = -j; else if (j >= chunk) j = 2 * (chunk - 1) - j;
      return x[j];
    };
    for (let t = 0; t < dimT; t++) {
      const base = t * hop;
      for (let n = 0; n < nFft; n++) {
        const i = base + n, w = window[n];
        fa[n] = at(left, i) * w; fb[n] = at(right, i) * w;
      }
      rfft2(fa, fb, Ar, Ai, Br, Bi, this.work);
      for (let f = 0; f < dimF; f++) {
        const o = f * dimT + t;
        spec[o] = Ar[f]; spec[F + o] = Ai[f]; spec[2 * F + o] = Br[f]; spec[3 * F + o] = Bi[f];
      }
    }
    return spec;
  }

  /** spec → [left, right]，長度 chunk。 */
  istft(spec) {
    const { nFft, hop, trim, chunk, dimF, dimT, window, nBins } = this;
    const { fa, fb, Ar, Ai, Br, Bi } = this.bufs;
    const F = dimF * dimT, length = (dimT - 1) * hop + nFft;
    const outL = new Float64Array(length), outR = new Float64Array(length);
    for (let t = 0; t < dimT; t++) {
      for (let f = 0; f < nBins; f++) {
        if (f < dimF) {
          const o = f * dimT + t;
          Ar[f] = spec[o]; Ai[f] = spec[F + o]; Br[f] = spec[2 * F + o]; Bi[f] = spec[3 * F + o];
        } else { Ar[f] = Ai[f] = Br[f] = Bi[f] = 0; }
      }
      irfft2(Ar, Ai, Br, Bi, fa, fb, this.work);
      const base = t * hop;
      for (let n = 0; n < nFft; n++) { outL[base + n] += fa[n] * window[n]; outR[base + n] += fb[n] * window[n]; }
    }
    const L = new Float64Array(chunk), R = new Float64Array(chunk);
    for (let i = 0; i < chunk; i++) { L[i] = outL[trim + i] / this.wsum[i]; R[i] = outR[trim + i] / this.wsum[i]; }
    return [L, R];
  }

  /**
   * left/right：44.1 kHz 立體聲 Float32Array → 模型主音軌 [left, right]。
   * onProgress(done, total, timing)；shouldStop() 回傳 true 時中止。
   */
  /**
   * cached(k)：回傳已存的第 k 段結果 [L, R]（長度 gen）或 null；onChunk(k, L, R)：每段完成時呼叫（可 await，用來存進度）。
   */
  async primary(left, right, { onProgress, shouldStop, cached, onChunk } = {}) {
    const frames = left.length, { gen, trim, chunk } = this;
    const pad = gen - (frames % gen);
    const total = (frames + pad) / gen;
    const outL = new Float32Array(frames), outR = new Float32Array(frames);
    const segL = new Float32Array(chunk), segR = new Float32Array(chunk);
    const timing = { stft: 0, model: 0, istft: 0 };
    for (let k = 0; k < total; k++) {
      if (shouldStop && shouldStop()) throw new Error('已取消');
      const start = k * gen;          // 在 padded（前面補 trim 個 0）中的位置
      const saved = cached ? cached(k) : null;
      if (saved) {
        const n = Math.min(gen, frames - start);
        outL.set(saved[0].subarray(0, n), start); outR.set(saved[1].subarray(0, n), start);
        if (onProgress) onProgress(k + 1, total, timing, true);
        continue;
      }
      for (let i = 0; i < chunk; i++) {
        const j = start + i - trim;
        segL[i] = j >= 0 && j < frames ? left[j] : 0;
        segR[i] = j >= 0 && j < frames ? right[j] : 0;
      }
      let t0 = performance.now();
      const spec = this.stft(segL, segR);
      let t1 = performance.now(); timing.stft += t1 - t0;
      const out = await this.model(spec);
      t0 = performance.now(); timing.model += t0 - t1;
      const [L, R] = this.istft(out);
      t1 = performance.now(); timing.istft += t1 - t0;
      for (let i = 0; i < gen; i++) {
        const o = start + i;
        if (o >= frames) break;
        outL[o] = L[trim + i] * this.compensate; outR[o] = R[trim + i] * this.compensate;
      }
      if (onChunk) {
        const n = Math.min(gen, frames - start);
        await onChunk(k, outL.slice(start, start + n), outR.slice(start, start + n));
      }
      if (onProgress) onProgress(k + 1, total, timing, false);
    }
    return [outL, outR];
  }
}

/** 建立分離器。ort：onnxruntime 模組；modelData：ArrayBuffer 或路徑。 */
export async function createSeparator(ort, modelData, { preset = PRESETS['uvr-mdx-net-voc_ft'], sessionOptions = {}, dimT = 256,
  recycleFrames = 0, log = () => {} } = {}) {
  // recycleFrames > 0：每處理這麼多時間幀就重建 session，釋放推論引擎累積的記憶體（iOS WebGPU 會越用越多）。
  let session = await ort.InferenceSession.create(modelData, sessionOptions);
  const inputName = session.inputNames[0], outputName = session.outputNames[0];
  const dimF = 3072;
  let frames = 0;
  const model = async (spec) => {
    if (recycleFrames && frames >= recycleFrames) {
      const t = performance.now();
      await session.release();
      session = null;
      await new Promise((r) => setTimeout(r, 50));          // 讓瀏覽器有機會回收
      session = await ort.InferenceSession.create(modelData, sessionOptions);
      log(`重建推論 session（${Math.round(performance.now() - t)} ms）`);
      frames = 0;
    }
    frames += dimT;
    const tensor = new ort.Tensor('float32', spec, [1, 4, dimF, dimT]);
    const result = await session.run({ [inputName]: tensor });
    const out = result[outputName];
    const data = out.data instanceof Float32Array ? Float32Array.from(out.data) : Float32Array.from(out.data);
    if (out.dispose) out.dispose();
    if (tensor.dispose) tensor.dispose();
    return data;
  };
  const core = new MDXCore(model, { nFft: preset.nFft, dimF, dimT, compensate: preset.compensate });
  return {
    core,
    get session() { return session; },
    /** 回傳 { vocals: [L, R], music: [L, R] } */
    async separate(left, right, opts) {
      const [pl, pr] = await core.primary(left, right, opts);
      const ol = new Float32Array(left.length), or = new Float32Array(left.length);
      for (let i = 0; i < left.length; i++) { ol[i] = left[i] - pl[i]; or[i] = right[i] - pr[i]; }
      return preset.stem === 'vocals' ? { vocals: [pl, pr], music: [ol, or] } : { vocals: [ol, or], music: [pl, pr] };
    },
  };
}
