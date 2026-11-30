const HALF_RATIO_MIN = 0.42;
const HALF_RATIO_MAX = 0.58;
const DOUBLE_RATIO_MIN = 1.75;
const DOUBLE_RATIO_MAX = 2.25;

/**
 * 依據實測每秒樣本數與宣稱取樣率，判斷是否發生 0.5 倍或 2 倍取樣率不一致。
 * 若「實測每秒樣本數 ÷ 宣稱 rate」約為 0.5 或 2，改用實際量測值作為 YIN 取樣率。
 * @param {number} claimedRate 宣稱取樣率（Hz）
 * @param {number} measuredSamplesPerSec 實測每秒樣本數
 * @returns {{ effectiveRate: number, ratio: number, corrected: boolean }}
 */
export function resolveEffectiveSampleRate(claimedRate, measuredSamplesPerSec) {
  const safeClaimed =
    Number.isFinite(claimedRate) && claimedRate > 0 ? claimedRate : 48000;
  if (!Number.isFinite(measuredSamplesPerSec) || measuredSamplesPerSec <= 0) {
    return {
      effectiveRate: safeClaimed,
      ratio: 1,
      corrected: false,
    };
  }

  const ratio = measuredSamplesPerSec / safeClaimed;
  const isHalf = ratio >= HALF_RATIO_MIN && ratio <= HALF_RATIO_MAX;
  const isDouble = ratio >= DOUBLE_RATIO_MIN && ratio <= DOUBLE_RATIO_MAX;

  if (isHalf || isDouble) {
    return {
      effectiveRate: Math.round(measuredSamplesPerSec),
      ratio,
      corrected: true,
    };
  }

  return {
    effectiveRate: safeClaimed,
    ratio,
    corrected: false,
  };
}
