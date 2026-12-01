/**
 * 伴奏琴（對音鋼琴）起點與雙排／單排鍵盤範圍計算（純函式）。
 */
import { RANGES, noteName } from './notes.js';
import { MY_RANGE_NAME } from './vocalRange.js';

const BLACK_PCS = new Set([1, 3, 6, 8, 10]);

/** 判斷 MIDI 音高是否為黑鍵 */
export function isBlackKey(midi) {
  const pc = ((Math.round(midi) % 12) + 12) % 12;
  return BLACK_PCS.has(pc);
}

/** 最低音為黑鍵時，向下取最近的白鍵 */
export function snapDownToWhite(midi) {
  const m = Math.round(midi);
  return isBlackKey(m) ? m - 1 : m;
}

/** 最高音為黑鍵時，向上取最近的白鍵（確保該黑鍵完整落在鍵盤上） */
export function snapUpToWhite(midi) {
  const m = Math.round(midi);
  return isBlackKey(m) ? m + 1 : m;
}

/** 計算 [lowWhite, highWhite] 閉區間內的白鍵總數 */
export function countWhiteKeys(lowMidi, highMidi) {
  let n = 0;
  for (let m = Math.round(lowMidi); m <= Math.round(highMidi); m++) {
    if (!isBlackKey(m)) n++;
  }
  return n;
}

/** 從起始白鍵開始往高音數第 index 個（0-based）白鍵的 MIDI */
export function nthWhiteFrom(startWhiteMidi, index) {
  let m = snapDownToWhite(startWhiteMidi);
  let remaining = Math.max(0, Math.round(index));
  while (remaining > 0) {
    m++;
    if (!isBlackKey(m)) remaining--;
  }
  return m;
}

/** 取得某音符往高音方向的第一個白鍵 */
export function nextWhiteAfter(midi) {
  let m = Math.round(midi) + 1;
  while (isBlackKey(m)) m++;
  return m;
}

/**
 * 取得目前設定對應的目標歌唱範圍 [targetLow, targetHigh] 與伴奏琴基準起點（未套用八度偏移）。
 * - 測過音域且選用「我的音域」→ 使用測量原始範圍（若有 raw 則用 raw，否則 low/high）
 * - 預設「完整 C2–C6」→ 伴奏琴從 C3 (48) 開始到 C6 (84)
 * - 其他標準聲部 → 使用該聲部的最低～最高音
 * @param {{ rangeName?: string, myRange?: { low: number, high: number, raw?: [number, number] } | null }} [opts]
 * @returns {{ targetLow: number, targetHigh: number, baseStartWhite: number, baseStartLabel: string }}
 */
export function resolveBaseVoiceTarget({ rangeName = '完整 C2–C6', myRange = null } = {}) {
  let targetLow;
  let targetHigh;

  if (rangeName === MY_RANGE_NAME && myRange) {
    targetLow = Array.isArray(myRange.raw) ? myRange.raw[0] : myRange.low;
    targetHigh = Array.isArray(myRange.raw) ? myRange.raw[1] : myRange.high;
  } else if (rangeName === '完整 C2–C6' || !(rangeName in RANGES)) {
    targetLow = 48; // C3
    targetHigh = 84; // C6
  } else {
    [targetLow, targetHigh] = RANGES[rangeName];
  }

  const baseStartWhite = snapDownToWhite(targetLow);
  return {
    targetLow,
    targetHigh,
    baseStartWhite,
    baseStartLabel: noteName(baseStartWhite),
  };
}

/**
 * 計算伴奏琴直拿（雙排）與橫拿（單排）的實際鍵盤範圍。
 * @param {{
 *   rangeName?: string,
 *   myRange?: { low: number, high: number, raw?: [number, number] } | null,
 *   octaveShift?: number,
 *   landscapeWhites?: number
 * }} [opts]
 */
export function computeAccompanimentRange({
  rangeName = '完整 C2–C6',
  myRange = null,
  octaveShift = 0,
  landscapeWhites: customLandscapeWhites = undefined,
  perRowWhites: customPerRowWhites = undefined,
} = {}) {
  const { targetLow, targetHigh, baseStartWhite, baseStartLabel } = resolveBaseVoiceTarget({
    rangeName,
    myRange,
  });

  const endWhite = snapUpToWhite(Math.max(baseStartWhite, targetHigh));
  const neededWhites = Math.max(1, countWhiteKeys(baseStartWhite, endWhite));
  // 直拿每排白鍵數：外部指定時（例如「好彈鍵盤」每排 8 鍵）優先採用
  const perRowWhites =
    Number.isFinite(customPerRowWhites) && customPerRowWhites > 0
      ? Math.round(customPerRowWhites)
      : Math.max(8, Math.ceil(neededWhites / 2));
  // 若外部指定橫拿白鍵數（例如錄音頁依螢幕寬度計算），則優先採用；否則維持既有最小值 21 鍵
  const landscapeWhites =
    Number.isFinite(customLandscapeWhites) && customLandscapeWhites > 0
      ? Math.round(customLandscapeWhites)
      : Math.max(21, neededWhites);

  const shift = Math.round(octaveShift || 0);
  const shiftSemis = shift * 12;

  const pLowerLow = baseStartWhite + shiftSemis;
  const pLowerHigh = nthWhiteFrom(pLowerLow, perRowWhites - 1);
  const pUpperLow = nextWhiteAfter(pLowerHigh);
  const pUpperHigh = nthWhiteFrom(pUpperLow, perRowWhites - 1);

  const lLow = baseStartWhite + shiftSemis;
  const lHigh = nthWhiteFrom(lLow, landscapeWhites - 1);

  const canShiftDown = pLowerLow - 12 >= 21; // A0
  const canShiftUp = Math.max(pUpperHigh, lHigh) + 12 <= 108; // C8

  return {
    targetLow,
    targetHigh,
    baseStartWhite,
    baseStartLabel,
    octaveShift: shift,
    neededWhites,
    perRowWhites,
    landscapeWhites,
    canShiftDown,
    canShiftUp,
    portrait: {
      lowMidi: pLowerLow,
      highMidi: pUpperHigh,
      lower: {
        lowMidi: pLowerLow,
        highMidi: pLowerHigh,
        label: `${noteName(pLowerLow)}–${noteName(pLowerHigh)}`,
      },
      upper: {
        lowMidi: pUpperLow,
        highMidi: pUpperHigh,
        label: `${noteName(pUpperLow)}–${noteName(pUpperHigh)}`,
      },
      label: `${noteName(pLowerLow)}–${noteName(pUpperHigh)}`,
    },
    landscape: {
      lowMidi: lLow,
      highMidi: lHigh,
      label: `${noteName(lLow)}–${noteName(lHigh)}`,
    },
  };
}
