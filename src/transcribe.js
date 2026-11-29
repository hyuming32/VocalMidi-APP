// 連續音高曲線 → 固定半音的音符：vocalmidi/transcribe.py 的移植。
import { FRAME_SECONDS } from './pitch.js';
import { roundHalfEven, median, percentile, runs, clip } from './util.js';

const SMOOTH = 17;
const SEGMENT_SMOOTH = 13;

function smooth(values, size) {
  const n = values.length;
  if (n < 3) return Float64Array.from(values);
  size = Math.min(size, n - (1 - (n % 2)));
  const half = size >> 1, out = new Float64Array(n);
  const at = (i) => values[i < 0 ? 0 : i >= n ? n - 1 : i];
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let k = -half; k <= half; k++) s += at(i + k);
    out[i] = s / size;
  }
  return out;
}

function gradient(a) {
  const n = a.length, g = new Float64Array(n);
  if (n < 2) return g;
  g[0] = a[1] - a[0]; g[n - 1] = a[n - 1] - a[n - 2];
  for (let i = 1; i < n - 1; i++) g[i] = (a[i + 1] - a[i - 1]) / 2;
  return g;
}

export function estimateTuning(curve) {
  const values = [];
  for (const [start, stop] of runs(Array.from(curve.midi, Number.isFinite))) {
    if (stop - start < SMOOTH + 2) continue;
    const h = SMOOTH >> 1;
    const s = smooth(curve.midi.subarray(start, stop), SMOOTH).subarray(h, stop - start - h);
    const g = gradient(s);
    for (let i = 0; i < s.length; i++) if (Math.abs(g[i]) < 0.03) values.push(s[i]);
  }
  if (values.length < 30) return 0.0;
  let c = 0, sn = 0;
  for (const m of values) { const a = 2 * Math.PI * (m - roundHalfEven(m)); c += Math.cos(a); sn += Math.sin(a); }
  return Math.atan2(sn / values.length, c / values.length) / (2 * Math.PI);
}

function settled(m, i, tuning, lookahead = 15, slope = 0.1) {
  const n = m.length;
  for (let j = i; j < Math.min(n - 3, i + lookahead); j++) {
    if (Math.abs(m[j + 2] - m[j]) < 2 * slope) return roundHalfEven(median(m, j, j + 4) - tuning);
  }
  const a = Math.min(i + 5, n - 1), b = Math.min(n, i + 10);
  return roundHalfEven((b > a ? median(m, a, b) : median(m, i, n)) - tuning);
}

/** scipy.signal.find_peaks(x, prominence, distance) 的必要部分。 */
export function findPeaks(x, prominence, distance) {
  const n = x.length;
  let peaks = [];
  let i = 1;
  const iMax = n - 1;
  while (i < iMax) {
    if (x[i - 1] < x[i]) {
      let ahead = i + 1;
      while (ahead < iMax && x[ahead] === x[i]) ahead++;
      if (x[ahead] < x[i]) {
        peaks.push((i + ahead - 1) >> 1);
        i = ahead;
      }
    }
    i++;
  }
  if (distance && peaks.length) {
    const d = Math.ceil(distance), keep = new Uint8Array(peaks.length).fill(1);
    const order = peaks.map((_, k) => k).sort((a, b) => x[peaks[a]] - x[peaks[b]] || a - b);
    for (let r = order.length - 1; r >= 0; r--) {
      const j = order[r];
      if (!keep[j]) continue;
      for (let k = j - 1; k >= 0 && peaks[j] - peaks[k] < d; k--) keep[k] = 0;
      for (let k = j + 1; k < peaks.length && peaks[k] - peaks[j] < d; k++) keep[k] = 0;
    }
    peaks = peaks.filter((_, k) => keep[k]);
  }
  return peaks.filter((p) => {
    let leftMin = x[p], rightMin = x[p];
    for (let k = p; k >= 0 && x[k] <= x[p]; k--) if (x[k] < leftMin) leftMin = x[k];
    for (let k = p; k < n && x[k] <= x[p]; k++) if (x[k] < rightMin) rightMin = x[k];
    return x[p] - Math.max(leftMin, rightMin) >= prominence;
  });
}

function segment(m, level, tuning, { change = 0.7, hold = 3, smoothSize = SEGMENT_SMOOTH, dipDb = 6.0, dipGap = 10 } = {}) {
  const s = smooth(m, smoothSize), n = m.length;
  const bounds = new Map([[0, false]]);
  let current = roundHalfEven(median(m, 0, Math.min(5, n)) - tuning);
  let streak = 0, first = 0, last = 0, arrived = true;
  for (let i = 0; i < n; i++) {
    if (!arrived) {
      arrived = Math.abs(s[i] - tuning - current) < 0.5 || i - last > 20;
      if (!arrived) continue;
    }
    if (Math.abs(s[i] - tuning - current) > change) {
      if (streak === 0) first = i;
      streak++;
      if (streak >= hold) {
        let b = first;
        while (b > last + 1 && Math.abs(s[b - 1] - tuning - current) > 0.5) b--;
        current = settled(m, first, tuning);
        bounds.set(b, false);
        last = b; streak = 0; arrived = false;
      }
    } else streak = 0;
  }
  if (n > 2 * dipGap) {
    const lv = smooth(level, 3);
    const neg = lv.map((v) => -v);
    for (const d of findPeaks(neg, dipDb, dipGap)) {
      if (d >= (dipGap >> 1) && d <= n - (dipGap >> 1) && [...bounds.keys()].every((b) => Math.abs(d - b) > 3)) bounds.set(d, true);
    }
  }
  const keys = [...bounds.keys()].sort((a, b) => a - b);
  return keys.map((a, k) => [a, k + 1 < keys.length ? keys[k + 1] : n, bounds.get(a)]);
}

/** 回傳 { notes: [{start, end, pitch, velocity}], tuning } */
export function transcribe(curve, { minNote = 0.08, tuning = null, change = 0.7 } = {}) {
  const frame = FRAME_SECONDS;
  if (tuning === null || tuning === undefined) tuning = estimateTuning(curve);
  const peak = curve.rmsDb.length ? percentile(curve.rmsDb, 99) : 0;
  const notes = [];
  const minFrames = Math.max(1, roundHalfEven(minNote / frame));
  for (const [start, stop] of runs(Array.from(curve.midi, Number.isFinite))) {
    const m = curve.midi.subarray(start, stop), level = curve.rmsDb.subarray(start, stop);
    const raw = segment(m, level, tuning, { change }).map(([a, b, e]) => [a, b, roundHalfEven(median(m, a, b) - tuning), e]);
    const merged = [];
    for (const piece of raw) {
      const prev = merged[merged.length - 1];
      if (prev && piece[1] - piece[0] < minFrames && !piece[3]) prev[1] = piece[1];
      else if (prev && prev[1] - prev[0] < minFrames && !piece[3]) {
        piece[0] = prev[0]; piece[3] = prev[3]; merged[merged.length - 1] = piece;
      } else merged.push(piece);
    }
    const pieces = [];
    for (const [a, b, pitch, byEnergy] of merged) {
      const prev = pieces[pieces.length - 1];
      if (prev && !byEnergy && prev[2] === pitch) prev[1] = b;
      else pieces.push([a, b, pitch]);
    }
    for (const [a, b, pitch] of pieces) {
      const begin = curve.times[start + a] - frame / 2, end = curve.times[start + b - 1] + frame / 2;
      if (end - begin < minNote) continue;
      const db = median(level, a, b);
      const velocity = roundHalfEven(40 + 70 * clip((db - (peak - 30)) / 30, 0, 1));
      notes.push({ start: Math.max(0, begin), end, pitch, velocity });
    }
  }
  return { notes, tuning };
}
