/**
 * 人聲音域推薦、試唱結果整理與聯集擴展邏輯（移植自 SingPitch-Lite vocalRange.ts）。
 */
import { RANGES } from './notes.js';

/** 自訂測量音域名稱與最低舒適區內縮半音跨度 */
export const MY_RANGE_NAME = '我的音域';
export const MIN_MY_RANGE_SEMITONES = 8;

/** 音域圖顯示的六個標準聲部（男低音至女高音） */
export const VOCAL_RANGE_PARTS = Object.freeze([
  { name: '男低音', englishName: 'BASS', group: 'male', color: '#5b7186', darkText: false },
  { name: '男中音', englishName: 'BARITONE', group: 'male', color: '#8aa1b5', darkText: true },
  { name: '男高音', englishName: 'TENOR', group: 'male', color: '#6b7787', darkText: false },
  { name: '女低音', englishName: 'CONTRALTO', group: 'normal', color: '#a5553d', darkText: false },
  { name: '女中音', englishName: 'MEZZO SOPRANO', group: 'normal', color: '#c9b37a', darkText: true },
  { name: '女高音', englishName: 'SOPRANO', group: 'normal', color: '#a8892f', darkText: true },
]);

/**
 * 取得指定音域名稱的 [最低 MIDI, 最高 MIDI]。
 * @param {string} rangeName
 * @param {{ low: number, high: number, raw?: [number, number] } | null} [myRange]
 * @returns {readonly [number, number]}
 */
export function getRangeBounds(rangeName, myRange = null) {
  if (rangeName === MY_RANGE_NAME && myRange) {
    return [myRange.low, myRange.high];
  }
  return RANGES[rangeName] ?? RANGES['完整 C2–C6'];
}

/**
 * 依重疊比例推薦最接近的聲部：
 * overlap(我的, 該音域) / 該音域長度，取最高者；同分取中心距最近者。
 * @param {number} low
 * @param {number} high
 * @returns {{ rangeName: string, voice: 'male' | 'normal', score: number }}
 */
export function recommendVoiceRange(low, high) {
  const myLo = Math.min(low, high);
  const myHi = Math.max(low, high);
  const myCenter = (myLo + myHi) / 2;

  let bestName = '女中音';
  let bestGroup = 'normal';
  let bestScore = -1;
  let bestCenterDist = Infinity;

  for (const part of VOCAL_RANGE_PARTS) {
    const bounds = RANGES[part.name];
    if (!bounds) continue;
    const [pLo, pHi] = bounds;
    const len = pHi - pLo;
    if (len <= 0) continue;

    const overlap = Math.max(0, Math.min(myHi, pHi) - Math.max(myLo, pLo));
    const score = overlap / len;
    const centerDist = Math.abs(myCenter - (pLo + pHi) / 2);

    if (
      score > bestScore + 1e-9 ||
      (Math.abs(score - bestScore) <= 1e-9 && centerDist < bestCenterDist - 1e-9)
    ) {
      bestScore = score;
      bestCenterDist = centerDist;
      bestName = part.name;
      bestGroup = part.group;
    }
  }

  return {
    rangeName: bestName,
    voice: bestGroup,
    score: bestScore,
  };
}

/**
 * 將試唱測得的最低／最高 MIDI 轉為結果與「我的音域」。
 * 跨度 ≥ 8 個半音時上下各內縮 1 半音當練習舒適區；不到 8 個半音照實存、不內縮。
 * @param {number} rawA
 * @param {number} rawB
 * @param {'twoNotes' | 'glide'} method
 * @param {string} [measuredAt]
 */
export function buildMeasuredRangeResult(
  rawA,
  rawB,
  method,
  measuredAt = new Date().toISOString(),
) {
  const lo = Math.round(Math.min(rawA, rawB));
  const hi = Math.round(Math.max(rawA, rawB));
  const semitones = hi - lo;

  if (!Number.isFinite(semitones)) {
    return {
      ok: false,
      error: '沒有測到有效的音高，請重測',
      raw: [lo, hi],
      semitones: 0,
    };
  }

  const narrow = semitones < MIN_MY_RANGE_SEMITONES;
  const recommended = recommendVoiceRange(lo, hi);
  const myRange = {
    low: narrow ? lo : lo + 1,
    high: narrow ? hi : hi - 1,
    raw: [lo, hi],
    method,
    voice: recommended.voice,
    measuredAt,
  };

  return {
    ok: true,
    raw: [lo, hi],
    semitones,
    narrow,
    myRange,
    recommended,
  };
}

/**
 * 「想重測」只擴大不縮小：取兩次結果的聯集（任一為 null 時回傳另一個）。
 * @param {{ low: number, high: number } | null} prev
 * @param {{ low: number, high: number } | null} next
 * @returns {{ low: number, high: number } | null}
 */
export function mergeMeasuredRange(prev, next) {
  if (!prev) return next ? { low: next.low, high: next.high } : null;
  if (!next) return { low: prev.low, high: prev.high };
  return {
    low: Math.min(prev.low, next.low),
    high: Math.max(prev.high, next.high),
  };
}

/**
 * 試唱「最低＋最高」第 2 步：判斷目前唱的音是否離已確認的最低音夠遠。
 * @param {number} lowMidi
 * @param {number} sungMidi
 * @returns {{ targetMin: number, missingSemitones: number, reached: boolean }}
 */
export function highNoteGap(lowMidi, sungMidi) {
  const targetMin = Math.round(lowMidi) + MIN_MY_RANGE_SEMITONES;
  const sung = Math.round(sungMidi);
  const missingSemitones = Math.max(0, targetMin - sung);
  return { targetMin, missingSemitones, reached: missingSemitones === 0 };
}
