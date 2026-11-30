/**
 * Peak 燈號與破音（clip）計數純邏輯狀態機：
 * - 綠＝有聲音（peakDb >= -45 dBFS）
 * - 黃＝峰值 >= -6 dBFS
 * - 紅＝破音（任一樣本 |x| >= 0.99），紅燈至少維持 2 秒
 * - 破音計數：同一次破音 300 ms 內只算一次
 */

export const CLIP_SAMPLE_THRESHOLD = 0.99;
export const YELLOW_PEAK_DB = -6;
export const GREEN_PEAK_DB = -45;
export const RED_HOLD_MS = 2000;
export const CLIP_COOLDOWN_MS = 300;

/**
 * 建立 Peak 燈號與破音計數器。
 */
export function createPeakMonitor() {
  let redUntilMs = -Infinity;
  let lastClipMs = -Infinity;
  let clipCount = 0;

  /**
   * 推入一塊音訊樣本並計算最新燈號狀態。
   * @param {Float32Array} samples
   * @param {number} nowMs 單調時間戳（ms）
   * @param {boolean} [counting=true] 是否將破音計入累計次數（準備中或暫停時可傳 false）
   * @returns {{
   *   color: 'idle' | 'green' | 'yellow' | 'red',
   *   clipped: boolean,
   *   clipCount: number,
   *   peakDb: number,
   *   rmsDb: number,
   *   maxAbs: number
   * }}
   */
  function push(samples, nowMs, counting = true) {
    let maxAbs = 0;
    let sumSq = 0;
    let clipped = false;
    const len = samples?.length || 0;

    for (let i = 0; i < len; i++) {
      const v = samples[i];
      const av = v < 0 ? -v : v;
      if (av > maxAbs) maxAbs = av;
      if (av >= CLIP_SAMPLE_THRESHOLD) clipped = true;
      sumSq += v * v;
    }

    const rms = Math.sqrt(sumSq / Math.max(1, len));
    const rmsDb = 20 * Math.log10(Math.max(rms, 1e-12));
    const peakDb = 20 * Math.log10(Math.max(maxAbs, 1e-12));

    if (clipped) {
      redUntilMs = nowMs + RED_HOLD_MS;
      if (counting && nowMs - lastClipMs >= CLIP_COOLDOWN_MS) {
        clipCount += 1;
        lastClipMs = nowMs;
      }
    }

    let color = 'idle';
    if (clipped || nowMs < redUntilMs) {
      color = 'red';
    } else if (peakDb >= YELLOW_PEAK_DB) {
      color = 'yellow';
    } else if (peakDb >= GREEN_PEAK_DB) {
      color = 'green';
    }

    return { color, clipped, clipCount, peakDb, rmsDb, maxAbs };
  }

  function reset({ keepLatch = false } = {}) {
    clipCount = 0;
    lastClipMs = -Infinity;
    if (!keepLatch) redUntilMs = -Infinity;
  }

  return {
    push,
    reset,
    get clipCount() {
      return clipCount;
    },
  };
}
