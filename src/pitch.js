// 離線 YIN 音高追蹤與曲線清理：vocalmidi/pitch.py 的移植。每 10 ms 一幀，無聲為 NaN。
import { fft } from './fft.js';
import { resample } from './resample.js';
import { percentile, runs, nanMedian, median } from './util.js';

export const PITCH_RATE = 24000;
export const HOP = 240;
export const WIDTH = 768;
export const FRAME_SECONDS = HOP / PITCH_RATE;

/** 同 audio.to_mono：反相立體聲改用能量較高的聲道。 */
export function toMono(left, right) {
  if (!right) return Float32Array.from(left);
  const n = left.length, mono = new Float32Array(n);
  for (let i = 0; i < n; i++) mono[i] = (left[i] + right[i]) / 2;
  if (n) {
    let pl = 0, pr = 0, pm = 0, c = 0;
    for (let i = 0; i < n; i += 16) { pl += left[i] ** 2; pr += right[i] ** 2; pm += mono[i] ** 2; c++; }
    pl /= c; pr /= c; pm /= c;
    if (pm < Math.max(pl, pr) * 0.05) return Float32Array.from(pl >= pr ? left : right);
  }
  return mono;
}

function maximumFilter(values, size) {
  const n = values.length, half = size >> 1, out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let m = -Infinity;
    for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + half); j++) if (values[j] > m) m = values[j];
    out[i] = m;
  }
  return out;
}

/** 回傳原始（未清理）曲線 { times, midi, rmsDb, aperiodicity }。 */
export function track(left, right, rate, { fmin = 65, fmax = 1100, threshold = 0.15, voicing = 0.3,
  gateDb = -55, relativeGateDb = 40, localGateDb = 25, localWindow = 4.0, onProgress } = {}) {
  const x = resample(toMono(left, right), rate, PITCH_RATE);
  const maxTau = Math.ceil(PITCH_RATE / fmin) + 1;
  const minTau = Math.max(2, Math.floor(PITCH_RATE / fmax));
  const frame = WIDTH + maxTau + 1;
  const count = 1 + Math.floor(x.length / HOP);
  const padL = frame >> 1;
  const size = 1 << (32 - Math.clz32(frame + WIDTH - 1));     // Python：1 << n.bit_length()
  const ar = new Float64Array(size), ai = new Float64Array(size), br = new Float64Array(size), bi = new Float64Array(size);
  const buf = new Float64Array(frame), sums = new Float64Array(frame + 1);
  const diff = new Float64Array(maxTau + 1), cmnd = new Float64Array(maxTau + 1);
  const tau = new Float64Array(count), value = new Float64Array(count), interior = new Uint8Array(count), rmsDb = new Float64Array(count);
  const len = maxTau - minTau + 1;
  for (let f = 0; f < count; f++) {
    const s0 = f * HOP - padL;
    let mean = 0;
    for (let i = 0; i < frame; i++) { const j = s0 + i; buf[i] = j >= 0 && j < x.length ? x[j] : 0; mean += buf[i]; }
    mean /= frame;
    for (let i = 0; i < frame; i++) buf[i] -= mean;
    // corr[lag] = Σ_{t<WIDTH} buf[t+lag] buf[t]：FFT(buf)·conj(FFT(buf[:WIDTH]))
    ar.fill(0); ai.fill(0); br.fill(0); bi.fill(0);
    for (let i = 0; i < frame; i++) ar[i] = buf[i];
    for (let i = 0; i < WIDTH; i++) br[i] = buf[i];
    fft(ar, ai); fft(br, bi);
    for (let k = 0; k < size; k++) {
      const r = ar[k] * br[k] + ai[k] * bi[k], im = ai[k] * br[k] - ar[k] * bi[k];
      ar[k] = r; ai[k] = im;
    }
    fft(ar, ai, true);
    sums[0] = 0;
    for (let i = 0; i < frame; i++) sums[i + 1] = sums[i] + buf[i] * buf[i];
    const energy0 = sums[WIDTH];
    for (let lag = 0; lag <= maxTau; lag++) {
      const corr = ar[lag] / size;
      diff[lag] = Math.max(0, energy0 + sums[WIDTH + lag] - sums[lag] - 2 * corr);
    }
    cmnd[0] = 1;
    let cum = 0;
    for (let lag = 1; lag <= maxTau; lag++) { cum += diff[lag]; cmnd[lag] = diff[lag] * lag / Math.max(cum, 1e-20); }
    // 第一個低於門檻的點，沿下降方向走到局部最低；沒有就取最小值。
    let j = -1;
    for (let i = 0; i < len; i++) if (cmnd[minTau + i] < threshold) { j = i; break; }
    const has = j >= 0;
    if (!has) { j = 0; for (let i = 1; i < len; i++) if (cmnd[minTau + i] < cmnd[minTau + j]) j = i; }
    else while (j + 1 < len && cmnd[minTau + j + 1] < cmnd[minTau + j]) j++;
    const v = cmnd[minTau + j];
    const inner = j > 0 && j < len - 1;
    let shift = 0;
    if (inner) {
      const l = cmnd[minTau + j - 1], r = cmnd[minTau + j + 1], d = l - 2 * v + r;
      if (Math.abs(d) > 1e-12) shift = Math.min(0.5, Math.max(-0.5, 0.5 * (l - r) / d));
    }
    tau[f] = j + minTau + shift; value[f] = v; interior[f] = inner ? 1 : 0;
    rmsDb[f] = 10 * Math.log10(Math.max(energy0 / WIDTH, 1e-12));
    if (onProgress && f % 2000 === 0) onProgress(f, count);
  }
  const peak = count ? percentile(rmsDb, 99) : 0;
  const local = maximumFilter(rmsDb, Math.max(1, Math.floor(localWindow * PITCH_RATE / HOP)) | 1);
  const midi = new Float64Array(count), times = new Float64Array(count);
  for (let f = 0; f < count; f++) {
    times[f] = f * HOP / PITCH_RATE;
    const hz = PITCH_RATE / tau[f];
    const voiced = interior[f] && value[f] < voicing && rmsDb[f] > gateDb && rmsDb[f] > peak - relativeGateDb &&
      rmsDb[f] > local[f] - localGateDb && hz >= fmin && hz <= fmax;
    midi[f] = voiced ? 69 + 12 * Math.log2(Math.max(hz, 1e-6) / 440) : NaN;
  }
  return { times, midi, rmsDb, aperiodicity: value };
}

function trimEdges(m, start, stop, limit, maxFrames, context = 5) {
  for (let k = 0; k < maxFrames; k++) {
    if (stop - start <= context) break;
    if (Math.abs(m[start] - median(m, start + 1, start + 1 + context)) <= limit) break;
    m[start] = NaN; start++;
  }
  for (let k = 0; k < maxFrames; k++) {
    if (stop - start <= context) break;
    if (Math.abs(m[stop - 1] - median(m, stop - 1 - context, stop - 1)) <= limit) break;
    m[stop - 1] = NaN; stop--;
  }
}

const finiteMask = (m) => Array.from(m, Number.isFinite);

export function clean(curve, { gapFrames = 3, minRunFrames = 5, octaveWindow = 41, spikeSemitones = 3.0,
  edgeSemitones = 2.5, edgeFrames = 8 } = {}) {
  let m = Float64Array.from(curve.midi);
  for (const [start, stop] of runs(Array.from(m, (v) => !Number.isFinite(v)))) {
    if (start > 0 && stop < m.length && stop - start <= gapFrames) {
      const a = m[start - 1], b = m[stop];
      if (Math.abs(a - b) <= 2.0) {
        const n = stop - start + 2;
        for (let i = 1; i < n - 1; i++) m[start + i - 1] = a + (b - a) * i / (n - 1);
      }
    }
  }
  const reference = nanMedian(m, octaveWindow);
  for (let i = 0; i < m.length; i++) {
    const d = m[i] - reference[i];
    if (Math.abs(Math.abs(d) - 12) < 1.5) m[i] -= 12 * Math.sign(d);
  }
  m = nanMedian(m, 5);
  const local = nanMedian(m, 9);
  for (let i = 0; i < m.length; i++) if (Math.abs(m[i] - local[i]) > spikeSemitones) m[i] = NaN;
  for (const [start, stop] of runs(finiteMask(m))) trimEdges(m, start, stop, edgeSemitones, edgeFrames);
  for (const [start, stop] of runs(finiteMask(m))) {
    if (stop - start < minRunFrames) for (let i = start; i < stop; i++) m[i] = NaN;
  }
  return { ...curve, midi: m };
}

export function analyze(left, right, rate, options = {}) {
  return clean(track(left, right, rate, options));
}
