/**
 * 「唱歌轉 MIDI」核心運算模組：時間軸對齊、噪音估計、音高分析、起音補償、量化、連奏、力度與一鍵流程。
 */
import { FRAME_SECONDS, track, clean } from './pitch.js';
import { transcribe } from './transcribe.js';
import { writeMidi } from './midi.js';
import { encodeWav } from './wav.js';
import { detectKey } from './key.js';
import { percentile, roundHalfEven } from './util.js';

/**
 * 計算第 1 小節第 1 拍在錄音中的起始秒數（第 0 樣本為預備拍第 1 下 click 排程發出的時刻）。
 * @param {{ bpm: number, timeSig?: { num: number, den: number }, countInBars?: number, latencySec?: number }} params 參數
 * @returns {number} 起始秒數
 */
export function songStartSec({ bpm, timeSig = { num: 4, den: 4 }, countInBars = 1, latencySec = 0 }) {
  const num = timeSig?.num ?? 4;
  const den = timeSig?.den ?? 4;
  const barSec = (60 / bpm) * num * (4 / den);
  return countInBars * barSec + latencySec;
}

/**
 * 從指定秒數開始裁切音訊（若 startSec 為負，則在開頭補 0）。
 * @param {Float32Array} samples 單聲道音訊樣本
 * @param {number} rate 取樣率（Hz）
 * @param {number} startSec 起始秒數
 * @returns {Float32Array} 裁切後的音訊樣本
 */
export function trimTake(samples, rate, startSec) {
  const offset = Math.round(startSec * rate);
  if (offset < 0) {
    const pad = -offset;
    const out = new Float32Array(pad + samples.length);
    out.set(samples, pad);
    return out;
  }
  if (offset >= samples.length) return new Float32Array(0);
  return samples instanceof Float32Array ? samples.slice(offset) : Float32Array.from(samples.slice(offset));
}

/**
 * 估計開頭安靜段落的環境噪音門檻（每 10 ms 幀 RMS dBFS 的第 20 百分位數）。
 * @param {Float32Array} samples 單聲道音訊樣本
 * @param {number} rate 取樣率（Hz）
 * @param {{ seconds?: number, excludeRangesSec?: Array<[number, number]> }} [options] 選項
 * @returns {number} 環境噪音（dBFS）
 */
export function noiseFloorDb(samples, rate, { seconds = 0.8, excludeRangesSec = [] } = {}) {
  const hop = Math.max(1, Math.round(rate * 0.01));
  const limit = Math.min(samples.length, Math.max(0, Math.round(seconds * rate)));
  if (limit === 0) return -60;

  const allDbs = [];
  const keptDbs = [];
  const frameCount = Math.max(1, Math.floor(limit / hop));

  for (let f = 0; f < frameCount; f++) {
    const a = f * hop;
    const b = Math.min(limit, a + hop);
    let sumSq = 0;
    for (let i = a; i < b; i++) {
      const v = samples[i];
      sumSq += v * v;
    }
    const db = 10 * Math.log10(Math.max(sumSq / (b - a), 1e-12));
    allDbs.push(db);

    const tStart = a / rate;
    const tEnd = b / rate;
    const excluded = excludeRangesSec.some(([r0, r1]) => tEnd > r0 && tStart < r1);
    if (!excluded) keptDbs.push(db);
  }

  const target = keptDbs.length > 0 ? keptDbs : allDbs;
  return percentile(target, 20);
}

/**
 * 針對麥克風清唱參數執行音高追蹤與曲線清理。
 * @param {Float32Array} samples 單聲道音訊樣本
 * @param {number} rate 取樣率（Hz）
 * @param {{ noiseDb?: number, noiseMarginDb?: number, localGateDb?: number, highpassHz?: number, viterbi?: boolean }} [options] 選項
 * @returns {{ times: Float64Array, midi: Float64Array, rmsDb: Float64Array, aperiodicity: Float64Array }} 清理後的音高曲線
 */
export function analyzeTake(samples, rate, { noiseDb = -60, noiseMarginDb = 10, localGateDb = 34, ...pitchOptions } = {}) {
  const gateDb = Math.max(-65, noiseDb + noiseMarginDb);
  const raw = track(samples, null, rate, {
    gateDb,
    relativeGateDb: 45,
    localGateDb,
    ...pitchOptions,
  });
  return clean(raw);
}

/**
 * 利用能量曲線與無聲調段補償音符起音時間。
 * - 第一個音，或與前一音之間有靜音的音：從起點往前找能量上升點（不可早於前一音 end）。
 * - 與前一音之間只有短暫無聲調段（<= maxShift）且能量維持高於門檻（子音接續）：將起點拉回前一音的 end。
 * - 與前一音之間完全沒有無聲調段（同一口氣直接換音）：不動。
 * @param {Array<{start: number, end: number, pitch: number, velocity: number}>} notes 音符陣列
 * @param {{ times: Float64Array, midi: Float64Array, rmsDb: Float64Array }} curve 音高與能量曲線
 * @param {{ maxShift?: number, riseDb?: number, noiseDb?: number }} [options] 選項
 * @returns {Array<{start: number, end: number, pitch: number, velocity: number}>} 補償後的音符陣列
 */
export function refineOnsets(notes, curve, { maxShift = 0.12, riseDb = 15, noiseDb = -60 } = {}) {
  const times = curve.times;
  const midi = curve.midi;
  const rmsDb = curve.rmsDb;
  const dt = times.length > 1 ? times[1] - times[0] : FRAME_SECONDS;
  const out = notes.map((n) => ({ ...n }));

  for (let i = 0; i < out.length; i++) {
    const note = out[i];
    const prev = i > 0 ? out[i - 1] : null;
    if (!times.length) continue;

    const startFrame = Math.min(times.length - 1, Math.max(0, Math.round((note.start + dt / 2 - times[0]) / dt)));
    const startDb = rmsDb[startFrame];
    const thresh = Math.max(noiseDb + 6, startDb - riseDb);
    if (startDb < thresh) continue;

    if (prev) {
      const gapStartFrame = Math.max(0, Math.round((prev.end + dt / 2 - times[0]) / dt));
      if (startFrame <= gapStartFrame) continue; // 同一口氣直接換音，沒有間隔幀

      let nanCount = 0;
      let highCount = 0;
      for (let f = gapStartFrame; f < startFrame; f++) {
        if (!Number.isFinite(midi[f])) {
          nanCount++;
          if (rmsDb[f] >= thresh) highCount++;
        }
      }

      if (nanCount === 0) continue; // 前一音與本音之間完全沒有無聲調段，不動

      const gapSec = note.start - prev.end;
      const mostlyHigh = nanCount <= 2 ? highCount === nanCount : highCount >= Math.ceil(nanCount * 0.8);
      if (gapSec > 0 && gapSec <= maxShift && mostlyHigh) {
        note.start = prev.end;
        continue;
      }
    }

    const minTime = Math.max(0, note.start - maxShift, prev ? prev.end : 0);
    let f = startFrame;
    while (f - 1 >= 0 && times[f - 1] >= minTime && rmsDb[f - 1] >= thresh) {
      f--;
    }
    const refinedStart = Math.max(minTime, Math.min(note.start, times[f]));
    if (refinedStart < note.end) note.start = refinedStart;
  }

  return out;
}

/**
 * 將音符量化到節拍格線。
 * @param {Array<{start: number, end: number, pitch: number, velocity: number}>} notes 音符陣列
 * @param {number} bpm 速度（四分音符 BPM）
 * @param {{ division?: number | null, triplet?: boolean, strength?: number, firstBeat?: number, report?: { refined: number, unchanged: number } | null }} [options] 選項
 * @returns {Array<{start: number, end: number, pitch: number, velocity: number}>} 量化後的音符陣列
 */
export function quantize(notes, bpm, { division = 16, triplet = false, strength = 1, firstBeat = 0, report = null } = {}) {
  if (division === 0 || division === null || division === undefined) {
    return notes.map((n) => ({ ...n }));
  }

  const base = (60 / bpm) * (4 / division) * (triplet ? 2 / 3 : 1);
  const stats = { refined: 0, unchanged: 0 };
  const sorted = [...notes].sort((a, b) => a.start - b.start);
  const quantized = [];

  const snap = (t, g) => firstBeat + roundHalfEven((t - firstBeat) / g) * g;
  const snapUp = (t, g) => firstBeat + Math.ceil((t - firstBeat) / g - 1e-9) * g;

  for (const note of sorted) {
    const floor = quantized.length ? quantized[quantized.length - 1].end : -Infinity;
    let placed = null;
    const grids = [base, base / 2, base / 4, base / 8];
    for (let level = 0; level < grids.length; level++) {
      const g = grids[level];
      let start = snap(note.start, g);
      if (start < floor - 1e-9) start = snapUp(floor, g);
      if (Math.abs(start - note.start) > base / 2 + 1e-9 || start >= note.end) continue;
      const end = Math.max(start + g, snap(note.end, g));
      placed = [start, end, level];
      break;
    }

    let start;
    let end;
    if (placed === null) {
      start = note.start;
      end = Math.max(note.end, note.start + 0.02);
      stats.unchanged += 1;
    } else {
      let level;
      [start, end, level] = placed;
      if (level) stats.refined += 1;
    }

    if (quantized.length && quantized[quantized.length - 1].end > start) {
      quantized[quantized.length - 1].end = Math.max(start, quantized[quantized.length - 1].start + 0.02);
      start = Math.max(start, quantized[quantized.length - 1].end);
    }
    quantized.push({
      ...note,
      start: Math.max(0, start),
      end,
    });
  }

  if (report) Object.assign(report, stats);

  if (strength >= 1) {
    return quantized.filter((n) => n.end > n.start);
  }

  const s = Math.max(0, strength);
  const blended = [];
  for (let i = 0; i < sorted.length; i++) {
    const orig = sorted[i];
    const q = quantized[i];
    let start = orig.start + (q.start - orig.start) * s;
    let end = orig.end + (q.end - orig.end) * s;
    if (blended.length && blended[blended.length - 1].end > start) {
      blended[blended.length - 1].end = Math.max(start, blended[blended.length - 1].start + 0.02);
      start = Math.max(start, blended[blended.length - 1].end);
    }
    start = Math.max(0, start);
    end = Math.max(end, start + 0.02);
    blended.push({ ...orig, start, end });
  }
  return blended.filter((n) => n.end > n.start);
}

/**
 * 連奏補空隙：相鄰音符間隔小於 maxGapSec 時，將前一音的 end 延長至後一音的 start。
 * @param {Array<{start: number, end: number, pitch: number, velocity: number}>} notes 音符陣列
 * @param {number} maxGapSec 最大補齊空隙（秒）
 * @returns {Array<{start: number, end: number, pitch: number, velocity: number}>} 處理後的音符陣列
 */
export function fillGaps(notes, maxGapSec) {
  const out = notes.map((n) => ({ ...n }));
  if (!(maxGapSec > 0)) return out;
  for (let i = 1; i < out.length; i++) {
    const gap = out[i].start - out[i - 1].end;
    if (gap > 0 && gap < maxGapSec) out[i - 1].end = out[i].start;
  }
  return out;
}

/**
 * 套用力度模式：'level' 保留原本音量力度，'fixed' 全部設為 100。
 * @param {Array<{start: number, end: number, pitch: number, velocity: number}>} notes 音符陣列
 * @param {'level' | 'fixed'} [mode] 力度模式
 * @returns {Array<{start: number, end: number, pitch: number, velocity: number}>} 處理後的音符陣列
 */
export function applyVelocity(notes, mode = 'level') {
  if (mode === 'fixed') return notes.map((n) => ({ ...n, velocity: 100 }));
  return notes.map((n) => ({ ...n }));
}

function buildFileBase(title, bpm) {
  const safeTitle = String(title || 'Vocal').replace(/[/\\:*?"<>|]/g, '').trim() || 'Vocal';
  const bpmStr = String(Number(Number(bpm).toFixed(1)));
  return `${safeTitle}_${bpmStr}bpm`;
}

/**
 * 一鍵處理清唱錄音：對齊時間軸、分析音高、轉音符、補償起音、量化、連奏、力度、偵測調性並輸出 MIDI 與 WAV。
 * @param {Float32Array} samples 單聲道錄音樣本
 * @param {number} rate 取樣率（Hz）
 * @param {{
 *   bpm?: number,
 *   timeSig?: { num: number, den: number },
 *   countInBars?: number,
 *   latencySec?: number,
 *   quantize?: { division?: number | null, triplet?: boolean, strength?: number },
 *   velocity?: 'level' | 'fixed',
 *   legato?: boolean,
 *   title?: string
 * }} [options] 處理選項
 * @returns {{
 *   notes: Array<{start: number, end: number, pitch: number, velocity: number}>,
 *   curve: { times: Float64Array, midi: Float64Array, rmsDb: Float64Array, aperiodicity: Float64Array },
 *   tuning: number,
 *   key: { tonic: number, minor: boolean, confidence: number, sharps: number, name: string } | null,
 *   trimmed: Float32Array,
 *   rate: number,
 *   midiBytes: Uint8Array,
 *   wavBytes: Uint8Array,
 *   fileBase: string
 * }} 處理結果
 */
/**
 * 把滑音造成的短碎音併進相鄰的主音。
 * 唱歌時常從下方滑上目標音（scoop），或在句尾往下掉（fall），
 * 轉音符時這一小段會被切成一個獨立的短音。規則（全部符合才合併）：
 * - 碎音長度 ≤ maxSec，且 ≤ 主音長度 × maxRatio（0.5）；
 * - 與主音緊接（間隔 ≤ maxGap 秒）；
 * - 與主音相差 1 ～ maxSemitones 個半音；
 * - 有提供音高曲線時：碎音內的音高要「一直在滑」（穩定幀比例 < maxStable），
 *   這樣快歌裡真正唱出來的短音（音高是平的）不會被誤併。
 * 碎音在主音前面 → 主音起點提前到碎音起點；在後面 → 主音終點延到碎音終點。
 * 真正的短經過音通常與前後音長度相近，比例條件會讓它保留。
 * @param {Array<{start:number,end:number,pitch:number,velocity:number}>} notes
 * @returns {Array<{start:number,end:number,pitch:number,velocity:number}>}
 */
export function mergeSlides(notes, curve = null, { maxSec = 0.2, maxRatio = 0.5, maxGap = 0.03, maxSemitones = 2, maxStable = 0.5 } = {}) {
  const out = notes.map((n) => ({ ...n })).sort((a, b) => a.start - b.start);
  const dur = (n) => n.end - n.start;
  // 碎音內相鄰有聲幀音高變化 < 0.04 半音／10 ms 的比例；沒有曲線時視為 0（不檢查）
  const stableRatio = (n) => {
    if (!curve?.times?.length) return 0;
    let prev = NaN, stable = 0, total = 0;
    for (let i = 0; i < curve.times.length; i++) {
      const t = curve.times[i];
      if (t < n.start) continue;
      if (t > n.end) break;
      const m = curve.midi[i];
      if (Number.isFinite(m) && Number.isFinite(prev)) {
        total++;
        if (Math.abs(m - prev) < 0.04) stable++;
      }
      prev = m;
    }
    return total ? stable / total : 0;
  };
  const isFragment = (frag, main) => {
    const diff = Math.abs(frag.pitch - main.pitch);
    return diff >= 1 && diff <= maxSemitones && dur(frag) <= maxSec && dur(frag) <= dur(main) * maxRatio &&
      stableRatio(frag) < maxStable;
  };
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < out.length; i++) {
      const frag = out[i], next = out[i + 1], prev = out[i - 1];
      // 滑上：碎音在前、主音在後（優先，因為起點對拍比較重要）
      if (next && next.start - frag.end <= maxGap && isFragment(frag, next)) {
        next.start = frag.start;
        out.splice(i, 1);
        changed = true;
        break;
      }
      // 句尾下滑：主音在前、碎音在後
      if (prev && frag.start - prev.end <= maxGap && isFragment(frag, prev)) {
        prev.end = frag.end;
        out.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return out;
}

function measureCountInNoiseFloor(samples, rate, { bpm, timeSig, countInBars, latencySec }) {
  const num = timeSig?.num ?? 4;
  const den = timeSig?.den ?? 4;
  const startSec = songStartSec({ bpm, timeSig: { num, den }, countInBars, latencySec });

  // 在預備拍期間測量環境噪音，並排除每下 click 後 80 ms 內的幀
  const clickPeriod = (60 / bpm) * (4 / den);
  const totalClicks = Math.max(0, Math.round(countInBars * num));
  const excludeRangesSec = [];
  for (let k = 0; k < totalClicks; k++) {
    const tClick = k * clickPeriod + latencySec;
    excludeRangesSec.push([tClick, tClick + 0.08]);
  }
  const measureSec = countInBars > 0 ? Math.min(startSec, 2.0) : 0.8;
  return noiseFloorDb(samples, rate, { seconds: measureSec, excludeRangesSec });
}

/** 從已有的音高曲線轉譜，錄音分析與編輯頁共用。 */
export function transcribeTakeCurve(curve, {
  noiseDb = -60,
  bpm = 120,
  quantize: quantizeOpts = { division: 16, triplet: false, strength: 1 },
  velocity = 'level',
  legato = false,
  tuningMode = 'follow',
  snapStrength = 0.5,
} = {}) {
  const transcribed = transcribe(curve, { tuningMode, snapStrength });
  let notes = refineOnsets(transcribed.notes, curve, { noiseDb });
  notes = mergeSlides(notes, curve);
  if (quantizeOpts) {
    notes = quantize(notes, bpm, { ...quantizeOpts, firstBeat: 0 });
  }
  if (legato) {
    notes = fillGaps(notes, 60 / bpm / 8);
  }
  notes = applyVelocity(notes, velocity);
  return { notes, tuning: transcribed.tuning, key: detectKey(notes) };
}

function runTakeAnalysisPipeline(trimmed, rate, {
  noiseDb = -60,
  bpm = 120,
  timeSig = { num: 4, den: 4 },
  title = 'Vocal',
  ...options
} = {}) {
  const num = timeSig?.num ?? 4;
  const den = timeSig?.den ?? 4;
  const curve = analyzeTake(trimmed, rate, { noiseDb });
  const { notes, tuning, key } = transcribeTakeCurve(curve, { ...options, noiseDb, bpm });
  const midiBytes = writeMidi(notes, { bpm, firstBeat: 0, key, timeSig: { num, den }, name: title });
  const wavBytes = encodeWav([trimmed], rate);
  const fileBase = buildFileBase(title, bpm);

  return { notes, curve, tuning, key, trimmed, rate, midiBytes, wavBytes, fileBase, noiseDb };
}

export function processTake(samples, rate, {
  bpm = 120,
  timeSig = { num: 4, den: 4 },
  countInBars = 1,
  latencySec = 0,
  quantize: quantizeOpts = { division: 16, triplet: false, strength: 1 },
  velocity = 'level',
  legato = false,
  title = 'Vocal',
  tuningMode = 'follow',
  snapStrength = 0.5,
} = {}) {
  const num = timeSig?.num ?? 4;
  const den = timeSig?.den ?? 4;
  const startSec = songStartSec({ bpm, timeSig: { num, den }, countInBars, latencySec });
  const noiseDb = measureCountInNoiseFloor(samples, rate, { bpm, timeSig: { num, den }, countInBars, latencySec });
  const trimmed = trimTake(samples, rate, startSec);
  return runTakeAnalysisPipeline(trimmed, rate, {
    noiseDb,
    bpm,
    timeSig: { num, den },
    quantize: quantizeOpts,
    velocity,
    legato,
    title,
    tuningMode,
    snapStrength,
  });
}

/**
 * 將多段暫停／續錄的錄音片段依「段內樣本 → 歌曲時間」組裝成以第 1 小節為 0 的連續 PCM（空白補 0）。
 * @param {Array<{
 *   samples: Float32Array,
 *   countInBars?: number,
 *   startSongSec?: number,
 *   startBar?: number
 * }>} segments 各段錄音資料（第 1 段含預備拍，續錄段含 1 小節預備拍）
 * @param {{
 *   bpm?: number,
 *   timeSig?: { num: number, den: number },
 *   latencySec?: number,
 *   rate: number
 * }} options 時間軸參數
 * @returns {Float32Array} 裁切並對齊第 1 小節為 0 的連續單聲道 PCM
 */
export function assembleSegments(segments, {
  bpm = 120,
  timeSig = { num: 4, den: 4 },
  latencySec = 0,
  rate = 48000,
} = {}) {
  if (!Array.isArray(segments) || segments.length === 0) {
    return new Float32Array(0);
  }
  const num = timeSig?.num ?? 4;
  const den = timeSig?.den ?? 4;
  const barSec = (60 / bpm) * num * (4 / den);

  const prepared = segments.map((seg, idx) => {
    const cBars = seg.countInBars !== undefined ? seg.countInBars : 1;
    const startSec = Number.isFinite(seg.startSongSec)
      ? seg.startSongSec
      : Number.isFinite(seg.startBar)
        ? Math.max(0, (seg.startBar - 1) * barSec)
        : 0;
    const inSegStartSec = songStartSec({
      bpm,
      timeSig: { num, den },
      countInBars: cBars,
      latencySec,
    });
    const samples = seg.samples instanceof Float32Array ? seg.samples : Float32Array.from(seg.samples || []);
    const trimmed = trimTake(samples, rate, inSegStartSec);
    const dstOffset = Math.max(0, Math.round(startSec * rate));
    return { idx, trimmed, dstOffset };
  });

  prepared.sort((a, b) => a.dstOffset - b.dstOffset || a.idx - b.idx);

  let totalLen = 0;
  for (const item of prepared) {
    const end = item.dstOffset + item.trimmed.length;
    if (end > totalLen) totalLen = end;
  }

  const out = new Float32Array(totalLen);
  for (let i = 0; i < prepared.length; i++) {
    const cur = prepared[i];
    if (cur.trimmed.length === 0) continue;
    const next = i + 1 < prepared.length ? prepared[i + 1] : null;
    const maxCopy = next && next.dstOffset > cur.dstOffset
      ? Math.min(cur.trimmed.length, next.dstOffset - cur.dstOffset)
      : cur.trimmed.length;
    if (maxCopy > 0) {
      out.set(cur.trimmed.subarray(0, maxCopy), cur.dstOffset);
    }
  }

  return out;
}

/**
 * 一鍵處理多段暫停／續錄清唱錄音：從第一段量噪音門檻、組裝完整時間軸，再共用音高分析與轉 MIDI 流程。
 * @param {Array<{ samples: Float32Array, countInBars?: number, startSongSec?: number, startBar?: number }>} segments
 * @param {number} rate
 * @param {object} [options]
 */
export function processSegments(segments, rate, {
  bpm = 120,
  timeSig = { num: 4, den: 4 },
  countInBars = 1,
  latencySec = 0,
  quantize: quantizeOpts = { division: 16, triplet: false, strength: 1 },
  velocity = 'level',
  legato = false,
  title = 'Vocal',
  tuningMode = 'follow',
  snapStrength = 0.5,
} = {}) {
  const num = timeSig?.num ?? 4;
  const den = timeSig?.den ?? 4;
  const seg0 = segments?.[0];
  const seg0Samples = seg0?.samples instanceof Float32Array
    ? seg0.samples
    : Float32Array.from(seg0?.samples || []);
  const seg0CountIn = seg0?.countInBars ?? countInBars;
  const noiseDb = seg0Samples.length > 0
    ? measureCountInNoiseFloor(seg0Samples, rate, {
        bpm,
        timeSig: { num, den },
        countInBars: seg0CountIn,
        latencySec,
      })
    : -60;

  const trimmed = assembleSegments(segments, {
    bpm,
    timeSig: { num, den },
    latencySec,
    rate,
  });

  return runTakeAnalysisPipeline(trimmed, rate, {
    noiseDb,
    bpm,
    timeSig: { num, den },
    quantize: quantizeOpts,
    velocity,
    legato,
    title,
    tuningMode,
    snapStrength,
  });
}
