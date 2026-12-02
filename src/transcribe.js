// 連續音高曲線 → 固定半音的音符：vocalmidi/transcribe.py 的移植。
import { detectKey } from './key.js';
import { quantizeNote, SNAP_KEY_CONFIDENCE } from './tuningMode.js';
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

// 保留全曲偏音的數值回傳，並讓轉譜選用局部偏音曲線。
export function estimateTuning(curve, { withCurve = false } = {}) {
  const windowSec = 8;
  const windows = [];
  const total = { c: 0, sn: 0, count: 0 };
  const origin = withCurve ? (curve.times[0] ?? 0) : 0;
  const duration = withCurve ? (curve.times.at(-1) ?? origin) - origin : 0;
  const windowCount = Math.max(1, Math.ceil(duration / windowSec));
  for (const [start, stop] of runs(Array.from(curve.midi, Number.isFinite))) {
    if (stop - start < SMOOTH + 2) continue;
    const h = SMOOTH >> 1;
    const s = smooth(curve.midi.subarray(start, stop), SMOOTH).subarray(h, stop - start - h);
    const g = gradient(s);
    for (let i = 0; i < s.length; i++) {
      if (Math.abs(g[i]) >= 0.03) continue;
      const angle = 2 * Math.PI * (s[i] - roundHalfEven(s[i]));
      const c = Math.cos(angle), sn = Math.sin(angle);
      total.c += c; total.sn += sn; total.count++;
      if (withCurve) {
        const index = Math.min(windowCount - 1, Math.floor((curve.times[start + h + i] - origin) / windowSec));
        const bin = windows[index] ??= { c: 0, sn: 0, count: 0 };
        bin.c += c; bin.sn += sn; bin.count++;
      }
    }
  }
  const mean = ({ c, sn }) => Math.atan2(sn, c) / (2 * Math.PI);
  const tuning = total.count >= 30 ? mean(total) : 0;
  if (!withCurve) return tuning;
  let previous = tuning;
  const tuningCurve = Array.from({ length: windowCount }, (_, i) => {
    const start = i * windowSec;
    const bin = windows[i];
    let local = tuning;
    if (bin?.count >= 30) {
      const offset = mean(bin);
      // 跨越 ±50 cents 時，選與前一窗最近的等價偏音。
      local = offset + Math.round(previous - offset);
    }
    previous = local;
    return { time: origin + (start + Math.min(duration, start + windowSec)) / 2, tuning: local };
  });
  return { tuning, tuningCurve };
}

function correctTuning(curve, tuning, tuningCurve) {
  let window = 0;
  return curve.midi.map((pitch, i) => {
    if (!tuningCurve) return pitch - tuning;
    const time = curve.times[i];
    while (window + 1 < tuningCurve.length && tuningCurve[window + 1].time < time) window++;
    const a = tuningCurve[window], b = tuningCurve[window + 1];
    const blend = b ? clip((time - a.time) / (b.time - a.time), 0, 1) : 0;
    return pitch - (a.tuning + blend * ((b?.tuning ?? a.tuning) - a.tuning));
  });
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

// 顫音會跨過中心、反向再回來；持續停在新音高或大幅跳進仍可切分。
function vibratoReturn(m, first, center) {
  const direction = Math.sign(m[Math.min(first + 2, m.length - 1)] - center);
  const before = Math.max(0, first - 12), limit = Math.min(m.length, first + 16);
  let opposite = false, peak = 0, returned = false;
  for (let i = before; i < limit; i++) {
    const d = direction * (m[i] - center);
    if (Math.abs(d) > 1.5) return false;
    if (d < -0.30) opposite = true;
    if (i >= first) {
      if (peak >= 0.65 && Math.abs(d) < 0.30) returned = true;
      peak = Math.max(peak, d);
    }
  }
  return returned && opposite;
}

function verifiedDip(level, aperiodicity, d) {
  const rise = Math.max(...level.subarray(d + 1, d + 4)) - level[d];
  if (rise >= 2) return true;
  if (!aperiodicity) return false;
  const edge = Math.max(aperiodicity[Math.max(0, d - 3)], aperiodicity[Math.min(level.length - 1, d + 3)]);
  const peak = Math.max(...aperiodicity.subarray(Math.max(0, d - 1), d + 2));
  return peak >= 0.16 && peak - edge >= 0.05;
}

function segment(m, level, aperiodicity, { change, vibratoCheck, repeatDetection, fastChanges }) {
  const hold = fastChanges ? 4 : 3, unlock = fastChanges ? 8 : 20;
  const smoothSize = fastChanges ? 7 : SEGMENT_SMOOTH;
  const dipDb = repeatDetection ? 2.5 : 6, dipGap = repeatDetection ? 7 : 10;
  const s = smooth(m, smoothSize), n = m.length;
  const bounds = new Map([[0, false]]);
  let initial = median(m, 0, Math.min(5, n));
  if (vibratoCheck && n >= 18) {
    const center = median(s, 0, 18);
    if (vibratoReturn(m, 3, center)) initial = center;
  }
  let current = roundHalfEven(initial);
  let streak = 0, first = 0, last = 0, arrived = true;
  for (let i = 0; i < n; i++) {
    if (!arrived) {
      arrived = Math.abs(s[i] - current) < 0.5 || i - last > unlock;
      if (!arrived) continue;
    }
    if (Math.abs(s[i] - current) > change) {
      if (streak === 0) first = i;
      streak++;
      if (streak >= hold) {
        let b = first;
        while (b > last + 1 && Math.abs(s[b - 1] - current) > 0.5) b--;
        if (vibratoCheck && vibratoReturn(m, first, current)) {
          streak = 0;
          continue;
        }
        current = settled(m, first, 0);
        bounds.set(b, false);
        last = b; streak = 0; arrived = false;
      }
    } else streak = 0;
  }
  if (n > 2 * dipGap) {
    const lv = repeatDetection ? level : smooth(level, 3);
    const neg = lv.map((v) => -v);
    for (const d of findPeaks(neg, dipDb, dipGap)) {
      if (d >= (dipGap >> 1) && d <= n - (dipGap >> 1) &&
        (!repeatDetection || verifiedDip(level, aperiodicity, d)) && [...bounds.keys()].every((b) => Math.abs(d - b) > 3)) bounds.set(d, true);
    }
  }
  const keys = [...bounds.keys()].sort((a, b) => a - b);
  return keys.map((a, k) => [a, k + 1 < keys.length ? keys[k + 1] : n, bounds.get(a)]);
}

function stablePitch(m, a, b) {
  // 取音符中段，排除起音及尾端滑音，並保留中段顫音以估計信心。
  const trim = Math.min(8, Math.floor((b - a) * 0.2));
  const body = m.subarray(a + trim, b - trim);
  const mean = body.reduce((sum, value) => sum + value, 0) / body.length;
  const variance = body.reduce((sum, value) => sum + (value - mean) ** 2, 0) / body.length;
  return { pitchCents: median(body) * 100, deviation: Math.sqrt(variance) * 100 };
}

/** 回傳音符、全曲偏音及可選的分段偏音曲線。 */
export function transcribe(curve, { minNote = 0.08, tuning = null, change = 0.7,
  adaptiveTuning = true, vibratoCheck = true, repeatDetection = true, fastChanges = true,
  tuningMode = 'follow', snapStrength = 0.5, key } = {}) {
  const frame = FRAME_SECONDS;
  let tuningCurve;
  if (tuningMode === 'fixed') tuning = 0;
  if (tuning == null) {
    if (adaptiveTuning) ({ tuning, tuningCurve } = estimateTuning(curve, { withCurve: true }));
    else tuning = estimateTuning(curve);
  }
  const corrected = correctTuning(curve, tuning, tuningCurve);
  const peak = curve.rmsDb.length ? percentile(curve.rmsDb, 99) : 0;
  const notes = [];
  const stablePitches = [];
  const minFrames = Math.max(1, roundHalfEven(minNote / frame));
  for (const [start, stop] of runs(Array.from(curve.midi, Number.isFinite))) {
    const m = corrected.subarray(start, stop), level = curve.rmsDb.subarray(start, stop);
    const aperiodicity = curve.aperiodicity?.subarray(start, stop);
    const raw = segment(m, level, aperiodicity, { change, vibratoCheck, repeatDetection, fastChanges })
      .map(([a, b, e]) => [a, b, roundHalfEven(median(m, a, b)), e]);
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
      const stable = stablePitch(m, a, b);
      // 保留既有分段與半音選擇，避免短碎音的合併行為改變。
      const quantized = quantizeNote({ ...stable, referencePitch: pitch });
      notes.push({ start: Math.max(0, begin), end, velocity, ...quantized });
      if (tuningMode === 'snap' && snapStrength > 0) stablePitches.push(stable);
    }
  }
  if (stablePitches.length) {
    const detected = key ?? detectKey(notes);
    if (detected?.confidence >= SNAP_KEY_CONFIDENCE) {
      const steps = detected.minor ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11];
      const scale = new Set(steps.map((step) => (detected.tonic + step) % 12));
      notes.forEach((note, i) => Object.assign(note, quantizeNote({
        ...stablePitches[i], referencePitch: note.pitch, mode: 'snap', snapStrength, scale,
      })));
    }
  }
  return tuningCurve ? { notes, tuning, tuningCurve } : { notes, tuning };
}
