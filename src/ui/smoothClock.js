/**
 * 平滑音訊時鐘：
 * 部分 Android WebView 的 AudioContext.currentTime 會以約 10–40 ms 為單位跳動，
 * 導致 60 fps 動畫出現頓挫。此模組優先使用 getOutputTimestamp()，
 * 並以 performance.now() 與低通濾波＋離群值剔除內插出單調遞增的平滑音訊時間（秒）。
 */
export function createSmoothClock() {
  let offsetMs = null; // 估計的 (ctx.currentTime * 1000 - performance.now())
  let lastSec = -Infinity;
  let lastCtx = null;

  /** 重設時鐘狀態（於暫停、重錄或切換狀態時呼叫） */
  function reset() {
    offsetMs = null;
    lastSec = -Infinity;
    lastCtx = null;
  }

  /**
   * 取得目前平滑化後的 AudioContext 時間（秒）。
   * @param {AudioContext | null | undefined} ctx
   * @returns {number}
   */
  function now(ctx) {
    if (!ctx) return 0;
    if (ctx !== lastCtx) {
      reset();
      lastCtx = ctx;
    }

    // 音訊環境未處於 running 時不依 performance.now() 往前內插，避免時間漂移
    if (ctx.state && ctx.state !== 'running') {
      const t = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
      if (t >= lastSec) lastSec = t;
      offsetMs = null;
      return lastSec;
    }

    const perfNow = performance.now();
    let sampleCtxMs = null;
    let samplePerfMs = perfNow;

    if (typeof ctx.getOutputTimestamp === 'function') {
      try {
        const ts = ctx.getOutputTimestamp();
        if (
          ts &&
          Number.isFinite(ts.contextTime) &&
          Number.isFinite(ts.performanceTime) &&
          ts.contextTime > 0 &&
          ts.performanceTime > 0
        ) {
          const ageMs = perfNow - ts.performanceTime;
          if (ageMs >= -50 && ageMs < 2000) {
            sampleCtxMs = ts.contextTime * 1000;
            samplePerfMs = ts.performanceTime;
          }
        }
      } catch {
        // 忽略不支援或暫時擲錯的情況，改用 currentTime 內插
      }
    }

    if (sampleCtxMs === null) {
      sampleCtxMs = ctx.currentTime * 1000;
      samplePerfMs = perfNow;
    }

    const rawOffsetMs = sampleCtxMs - samplePerfMs;
    if (offsetMs === null || Math.abs(rawOffsetMs - offsetMs) > 80) {
      // 初次同步或與估計值相差超過 80 ms（離群值）時直接重設
      offsetMs = rawOffsetMs;
    } else {
      // 低通濾波（新值權重 0.05），平滑步進更新與抖動
      offsetMs = offsetMs * 0.95 + rawOffsetMs * 0.05;
    }

    let sec = (perfNow + offsetMs) / 1000;
    if (sec < lastSec) {
      sec = lastSec;
    } else {
      lastSec = sec;
    }
    return sec;
  }

  return { now, reset };
}
