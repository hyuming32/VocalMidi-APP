// 環境噪音校正：移植自 SingPitch-Lite ui/practice/useNoiseCalibration.ts（規則不變）。

export const NOISE_CALIBRATION_MS = 2000;
/** 麥克風開好、第一筆音量進來前最多等多久（手機第一次開麥克風較慢） */
export const NOISE_CALIBRATION_WAIT_MS = 5000;

/**
 * 依 2 秒安靜環境的音量樣本計算噪音門檻（dB）：
 * 取第 95 百分位 + 6 dB；超過 −30 dB 視為太吵；結果限制在 −80 ～ −30 dB。
 * @param {readonly number[]} samples
 * @returns {{ ok: true, gateDb: number } | { ok: false, reason: 'empty' | 'too-noisy' }}
 */
export function computeNoiseGate(samples) {
  if (samples.length === 0) return { ok: false, reason: 'empty' };
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  const nextGate = Math.round(sorted[idx] + 6);
  if (nextGate > -30) return { ok: false, reason: 'too-noisy' };
  return { ok: true, gateDb: Math.max(-80, Math.min(-30, nextGate)) };
}

/**
 * 一次噪音校正的計時：從收到第一筆音量才開始計 durationMs；
 * 等不到資料時最多等 waitMs 再回報 empty。
 */
export class NoiseCalibrationRun {
  constructor(durationMs, waitMs, onComplete, timers = globalThis) {
    this.samples = [];
    this.measuring = false;
    this.done = false;
    this.durationMs = durationMs;
    this.onComplete = onComplete;
    this.timers = timers;
    this.timer = timers.setTimeout(() => this.finish(), waitMs);
  }

  get active() { return !this.done; }

  push(db) {
    if (this.done || !Number.isFinite(db)) return;
    this.samples.push(db);
    if (!this.measuring) {
      this.measuring = true;
      if (this.timer !== null) this.timers.clearTimeout(this.timer);
      this.timer = this.timers.setTimeout(() => this.finish(), this.durationMs);
    }
  }

  cancel() {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
    this.done = true;
    this.samples = [];
  }

  finish() {
    if (this.done) return;
    this.timer = null;
    this.done = true;
    const result = computeNoiseGate(this.samples);
    this.samples = [];
    this.onComplete(result);
  }
}
