/**
 * 點拍測速（Tap Tempo）純邏輯：
 * - 至少需要 4 下（3 個間隔）才計算 BPM
 * - 僅取最近 8 個間隔的中位數
 * - 超過 2 秒沒點自動重置重新計算
 * - BPM 限制在 40.0 – 208.0（一位小數）
 */

/**
 * 計算數值陣列的中位數。
 * @param {number[]} values
 * @returns {number}
 */
function medianValue(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * 建立點拍測速器實例。
 * @param {{
 *   nowFn?: () => number,
 *   resetMs?: number,
 *   minTaps?: number,
 *   maxIntervals?: number,
 *   minBpm?: number,
 *   maxBpm?: number,
 * }} [options]
 */
export function createTapTempo({
  nowFn = () => performance.now(),
  resetMs = 2000,
  minTaps = 4,
  maxIntervals = 8,
  minBpm = 40,
  maxBpm = 208,
} = {}) {
  let taps = [];

  return {
    /** 記錄一次點擊並回傳目前測速結果 */
    tap(timestampMs = nowFn()) {
      if (taps.length > 0 && timestampMs - taps[taps.length - 1] > resetMs) {
        taps = [];
      }
      taps.push(timestampMs);

      const maxTaps = maxIntervals + 1;
      if (taps.length > maxTaps) {
        taps = taps.slice(taps.length - maxTaps);
      }

      if (taps.length < minTaps) {
        return {
          bpm: null,
          taps: taps.length,
          needed: minTaps - taps.length,
        };
      }

      const intervals = [];
      for (let i = 1; i < taps.length; i++) {
        const dt = taps[i] - taps[i - 1];
        if (dt > 0) intervals.push(dt);
      }
      if (intervals.length === 0) {
        return { bpm: null, taps: taps.length, needed: 1 };
      }

      const recent = intervals.slice(-maxIntervals);
      const medMs = medianValue(recent);
      const rawBpm = 60000 / medMs;
      const clamped = Math.max(minBpm, Math.min(maxBpm, Math.round(rawBpm * 10) / 10));
      return {
        bpm: clamped,
        taps: taps.length,
        needed: 0,
      };
    },

    /** 手動重置點擊紀錄 */
    reset() {
      taps = [];
    },
  };
}
