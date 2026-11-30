/**
 * 來回延遲校正分析：從「喇叭播 click、麥克風收回」的錄音測量系統延遲。
 */
import { median } from './util.js';

/**
 * 測量喇叭播 click 到麥克風收回的來回延遲。
 * @param {Float32Array | Float64Array} recorded 單聲道錄音樣本
 * @param {number} rate 取樣率（Hz）
 * @param {number[]} clickTimesSec 程式排程每下 click 的時刻（秒，以錄音第 0 樣本為 0）
 * @param {{ searchSec?: number }} [options] 選項
 * @returns {{ latencyMs: number, spreadMs: number, perClickMs: number[], ok: boolean }} 延遲測量結果
 */
export function measureLatency(recorded, rate, clickTimesSec, { searchSec = 0.5 } = {}) {
  const n = recorded.length;
  const prefixSq = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const v = recorded[i];
    prefixSq[i + 1] = prefixSq[i] + v * v;
  }

  const win1ms = Math.max(1, Math.round(rate * 0.001));
  const bgWin = Math.max(1, Math.round(rate * 0.02));
  const perClickMs = [];

  for (const t of clickTimesSec) {
    const startIdx = Math.round(t * rate);
    if (startIdx < 0 || startIdx >= n) continue;
    const endIdx = Math.min(n, Math.round((t + searchSec) * rate));
    if (endIdx <= startIdx) continue;

    // 該窗前 20 ms 的背景平均能量（若不足 20 ms 則取可用部分）
    const bgStart = Math.max(0, startIdx - bgWin);
    const bgLen = startIdx - bgStart;
    const bgEnergy = bgLen > 0 ? (prefixSq[startIdx] - prefixSq[bgStart]) / bgLen : 0;
    const threshold = Math.max(bgEnergy, 1e-12) * 100; // +20 dB = 10^(20/10) = 100 倍能量

    for (let i = startIdx; i < endIdx; i++) {
      const wStart = Math.max(0, i - win1ms + 1);
      const envEnergy = (prefixSq[i + 1] - prefixSq[wStart]) / (i + 1 - wStart);
      if (envEnergy > threshold) {
        perClickMs.push(((i - startIdx) / rate) * 1000);
        break;
      }
    }
  }

  if (perClickMs.length === 0) {
    return { latencyMs: NaN, spreadMs: Infinity, perClickMs, ok: false };
  }

  let minMs = Infinity;
  let maxMs = -Infinity;
  for (const v of perClickMs) {
    if (v < minMs) minMs = v;
    if (v > maxMs) maxMs = v;
  }
  const spreadMs = maxMs - minMs;
  const latencyMs = median(Float64Array.from(perClickMs));
  const ok = perClickMs.length >= 6 && spreadMs <= 20;
  return { latencyMs, spreadMs, perClickMs, ok };
}
