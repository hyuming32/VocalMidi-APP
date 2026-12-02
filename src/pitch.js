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

// 四階 Butterworth 的兩組二階節使用不同的 Q 值。
function highpass(samples, hz) {
  const angle = 2 * Math.PI * hz / PITCH_RATE;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  for (const q of [0.5411961, 1.306563]) {
    const alpha = sin / (2 * q), scale = 1 / (1 + alpha);
    const b = (1 + cos) * 0.5 * scale, a1 = -2 * cos * scale, a2 = (1 - alpha) * scale;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < samples.length; i++) {
      const x = samples[i], y = b * (x - 2 * x1 + x2) - a1 * y1 - a2 * y2;
      samples[i] = y;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
    }
  }
}

const UNVOICED = 5;
const STATES = UNVOICED + 1;

function interpolateLag(cmnd, lag) {
  const v = cmnd[lag], l = cmnd[lag - 1], r = cmnd[lag + 1], d = l - 2 * v + r;
  return lag + (Math.abs(d) > 1e-12 ? Math.min(0.5, Math.max(-0.5, 0.5 * (l - r) / d)) : 0);
}

function collectCandidates(cmnd, minTau, maxTau, fmin, fmax, offset, pitches, errors, scores) {
  let best = 1, shortest = 0;
  for (let lag = minTau; lag < maxTau; lag++) {
    const error = cmnd[lag];
    if (error >= 0.45 || error > cmnd[lag - 1] || error >= cmnd[lag + 1]) continue;
    const period = interpolateLag(cmnd, lag), hz = PITCH_RATE / period;
    if (hz < fmin || hz > fmax) continue;
    best = Math.min(best, error);
    if (!shortest) shortest = period;
    // 半週期與雙週期的谷值也參與排序，略偏好較短週期。
    const score = -Math.log(error + 0.01) - 0.65 * Math.log2(period / shortest);
    let slot = offset + UNVOICED - 1;
    if (score <= scores[slot]) continue;
    while (slot > offset && score > scores[slot - 1]) {
      scores[slot] = scores[slot - 1];
      pitches[slot] = pitches[slot - 1];
      errors[slot] = errors[slot - 1];
      slot--;
    }
    scores[slot] = score;
    pitches[slot] = 69 + 12 * Math.log2(hz / 440);
    errors[slot] = error;
  }
  return best;
}

function transitionCost(delta) {
  if (delta <= 1) return 0.1 * delta ** 2;
  if (Math.abs(delta - 12) < 1.5) return 6;
  return 1.5 + 0.4 * delta;
}

function decodePitch(midi, values, eligible, pitches, errors, scores, spectralPenalty, voicing, voicingEntry) {
  const back = new Uint8Array(scores.length);
  let prev = new Float64Array(STATES).fill(-Infinity), next = new Float64Array(STATES);
  prev[UNVOICED] = 0;
  const enter = Math.min(voicingEntry, voicing);
  // 無聲分數略低於維持門檻的週期性分數，讓弱尾音有機會延續。
  const unvoicedEmission = -Math.log(voicing + 0.06);
  for (let f = 0; f < midi.length; f++) {
    const offset = f * STATES;
    for (let k = 0; k < STATES; k++) {
      const unvoiced = k === UNVOICED, error = errors[offset + k];
      next[k] = -Infinity;
      if (!unvoiced && (!eligible[f] || error >= voicing || scores[offset + k] === -Infinity)) continue;
      const emission = unvoiced ? unvoicedEmission : scores[offset + k] - spectralPenalty[f];
      for (let j = 0; j < STATES; j++) {
        if (prev[j] === -Infinity) continue;
        const wasUnvoiced = j === UNVOICED;
        if (!unvoiced && wasUnvoiced && error >= enter) continue;
        const cost = unvoiced !== wasUnvoiced ? 2.5 :
          unvoiced ? 0 : transitionCost(Math.abs(pitches[offset + k] - pitches[offset - STATES + j]));
        const score = prev[j] + emission - cost;
        if (score > next[k]) {
          next[k] = score;
          back[offset + k] = j;
        }
      }
    }
    const swap = prev;
    prev = next; next = swap;
  }
  let state = prev.indexOf(Math.max(...prev));
  for (let f = midi.length - 1; f >= 0; f--) {
    const slot = f * STATES + state;
    midi[f] = state === UNVOICED ? NaN : pitches[slot];
    if (state !== UNVOICED) values[f] = errors[slot];
    state = back[slot];
  }
}

/** 回傳原始（未清理）曲線 { times, midi, rmsDb, aperiodicity }。 */
export function track(left, right, rate, { fmin = 65, fmax = 1100, threshold = 0.15, viterbi = true, voicing = viterbi ? 0.35 : 0.3,
  highpassHz = 65, spectralWeight = 0.2, voicingEntry = 0.22,
  gateDb = -55, relativeGateDb = 40, localGateDb = 25, localWindow = 4.0, onProgress } = {}) {
  const x = resample(toMono(left, right), rate, PITCH_RATE);
  if (highpassHz > 0 && highpassHz < PITCH_RATE / 2) highpass(x, highpassHz);
  const maxTau = Math.ceil(PITCH_RATE / fmin) + 1;
  const minTau = Math.max(2, Math.floor(PITCH_RATE / fmax));
  const frame = WIDTH + maxTau + 1;
  const count = 1 + Math.floor(x.length / HOP);
  // 有聲候選的比較窗中心通常比整個 FFT 輸入窗早數毫秒。
  const padL = (frame >> 1) - (viterbi ? Math.round(PITCH_RATE * 0.004) : 0);
  const size = 1 << (32 - Math.clz32(frame + WIDTH - 1));     // Python：1 << n.bit_length()
  const ar = new Float64Array(size), ai = new Float64Array(size), br = new Float64Array(size), bi = new Float64Array(size);
  const buf = new Float64Array(frame), sums = new Float64Array(frame + 1);
  const diff = new Float64Array(maxTau + 1), cmnd = new Float64Array(maxTau + 1);
  const tau = new Float64Array(count), value = new Float64Array(count), interior = new Uint8Array(count), rmsDb = new Float64Array(count);
  const scores = viterbi ? new Float64Array(count * STATES).fill(-Infinity) : null;
  const pitches = viterbi ? new Float64Array(scores.length) : null;
  const errors = viterbi ? new Float64Array(scores.length) : null;
  const spectralPenalty = viterbi ? new Float64Array(count) : null;
  const bandLo = Math.ceil(80 * size / PITCH_RATE), bandHi = Math.floor(1200 * size / PITCH_RATE);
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
    if (viterbi && spectralWeight > 0) {
      let total = 0, band = 0;
      for (let k = 1; k <= size / 2; k++) {
        const power = ar[k] ** 2 + ai[k] ** 2;
        total += power;
        if (k >= bandLo && k <= bandHi) band += power;
      }
      spectralPenalty[f] = spectralWeight * (1 - band / Math.max(total, 1e-20));
    }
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
    rmsDb[f] = 10 * Math.log10(Math.max(energy0 / WIDTH, 1e-12));
    if (onProgress && f % 2000 === 0) onProgress(f, count);
    if (viterbi) {
      value[f] = collectCandidates(cmnd, minTau, maxTau, fmin, fmax, f * STATES, pitches, errors, scores);
      continue;
    }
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
  }
  const peak = count ? percentile(rmsDb, 99) : 0;
  const local = maximumFilter(rmsDb, Math.max(1, Math.floor(localWindow * PITCH_RATE / HOP)) | 1);
  const midi = new Float64Array(count), times = new Float64Array(count);
  const eligible = viterbi ? new Uint8Array(count) : null;
  for (let f = 0; f < count; f++) {
    times[f] = f * HOP / PITCH_RATE;
    const audible = rmsDb[f] > gateDb && rmsDb[f] > peak - relativeGateDb && rmsDb[f] > local[f] - localGateDb;
    if (viterbi) {
      eligible[f] = audible;
      continue;
    }
    const hz = PITCH_RATE / tau[f];
    const voiced = interior[f] && value[f] < voicing && audible && hz >= fmin && hz <= fmax;
    midi[f] = voiced ? 69 + 12 * Math.log2(Math.max(hz, 1e-6) / 440) : NaN;
  }
  if (viterbi) decodePitch(midi, value, eligible, pitches, errors, scores, spectralPenalty, voicing, voicingEntry);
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
