/**
 * 節拍器模組：預先合成 click AudioBuffer、lookahead 排程與純函式拍點時間表。
 */

const CLICK_SEC = 0.035;
const CLICK_AMP = 0.3;
const CLICK_DECAY = 100;
const ACCENT_HZ = 1700;
const NORMAL_HZ = 1100;
const TWO_PI = Math.PI * 2;

const LOOKAHEAD_MS = 25;
const SCHEDULE_AHEAD_SEC = 0.1;

/**
 * 產生單聲道 click 波形樣本（35 ms、指數衰減正弦波）。
 * @param {number} rate 取樣率（Hz）
 * @param {boolean} accent 是否為重拍
 * @returns {Float32Array}
 */
export function buildClickSamples(rate, accent) {
  const hz = accent ? ACCENT_HZ : NORMAL_HZ;
  const len = Math.max(1, Math.round(CLICK_SEC * rate));
  const buf = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / rate;
    buf[i] = CLICK_AMP * Math.sin(TWO_PI * hz * t) * Math.exp(-CLICK_DECAY * t);
  }
  return buf;
}

/**
 * 建立可供 AudioBufferSourceNode 播放的 click AudioBuffer。
 * @param {BaseAudioContext} ctx
 * @param {boolean} accent 是否為重拍
 * @returns {AudioBuffer}
 */
export function createClickBuffer(ctx, accent) {
  const samples = buildClickSamples(ctx.sampleRate, accent);
  const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
  buffer.copyToChannel(samples, 0);
  return buffer;
}

/**
 * 計算單一下 click 的間隔秒數（一個拍號分母單位）。
 * 4/4、3/4 → 四分音符；6/8 → 八分音符。
 * @param {number} bpm 四分音符 BPM
 * @param {{ num?: number, den?: number }} [timeSig]
 * @returns {number} 秒數
 */
export function clickIntervalSec(bpm, timeSig = { num: 4, den: 4 }) {
  const den = timeSig?.den ?? 4;
  return (60 / bpm) * (4 / den);
}

/**
 * 產生節拍器拍點時間表（以 t0 為 0 秒）。
 * @param {{
 *   bpm: number,
 *   timeSig?: { num: number, den: number },
 *   countInBars?: number,
 *   bars?: number,
 * }} params
 * @returns {Array<{ timeSec: number, accent: boolean, bar: number, beat: number, countIn: boolean }>}
 */
export function clickSchedule({
  bpm,
  timeSig = { num: 4, den: 4 },
  countInBars = 1,
  bars = 4,
}) {
  const num = Math.max(1, Math.round(timeSig?.num ?? 4));
  const den = timeSig?.den ?? 4;
  const interval = clickIntervalSec(bpm, { num, den });
  const cBars = Math.max(0, Math.round(countInBars));
  const sBars = Math.max(0, Math.round(bars));
  const countInClicks = cBars * num;
  const totalClicks = (cBars + sBars) * num;

  const schedule = [];
  for (let k = 0; k < totalClicks; k++) {
    const isCountIn = k < countInClicks;
    const localClick = isCountIn ? k : k - countInClicks;
    const bar = Math.floor(localClick / num) + 1;
    const beat = (localClick % num) + 1;
    schedule.push({
      timeSec: k * interval,
      accent: k % num === 0,
      bar,
      beat,
      countIn: isCountIn,
    });
  }
  return schedule;
}

/**
 * 瀏覽器端節拍器（使用共用 AudioContext 與 lookahead 排程）。
 */
export class Metronome {
  /**
   * @param {AudioContext} ctx
   * @param {{
   *   bpm: number,
   *   timeSig?: { num: number, den: number },
   *   countInBars?: number,
   *   enabled?: boolean,
   *   volume?: number,
   *   onBeat?: (info: { bar: number, beat: number, countIn: boolean, timeSec: number }) => void,
   * }} options
   */
  constructor(ctx, options) {
    this.ctx = ctx;
    this.bpm = options.bpm;
    this.timeSig = {
      num: Math.max(1, Math.round(options.timeSig?.num ?? 4)),
      den: options.timeSig?.den ?? 4,
    };
    this.countInBars = Math.max(0, Math.round(options.countInBars ?? 1));
    this.enabled = options.enabled !== undefined ? Boolean(options.enabled) : true;
    this.onlyCountIn = Boolean(options.onlyCountIn);
    this.volume = clamp01(options.volume ?? 0.8);
    this.onBeat = options.onBeat ?? null;

    this.accentBuffer = createClickBuffer(ctx, true);
    this.normalBuffer = createClickBuffer(ctx, false);

    // masterGain 控制總音量；countInGain 控制預備拍；postGain 控制預備拍結束後是否靜音
    this.masterGain = ctx.createGain();
    this.masterGain.gain.value = this.volume;
    this.masterGain.connect(ctx.destination);

    this.countInGain = ctx.createGain();
    this.countInGain.gain.value = this.enabled ? 1 : 0;
    this.countInGain.connect(this.masterGain);

    this.postGain = ctx.createGain();
    this.postGain.gain.value = this.enabled && !this.onlyCountIn ? 1 : 0;
    this.postGain.connect(this.masterGain);

    this.t0 = 0;
    this.nextIndex = 0;
    this.running = false;
    this.timerId = null;
    this.beatTimers = new Set();
    this.sources = new Set();
  }

  /**
   * 從指定的 AudioContext 時刻 t0 開始排程節拍器。
   * @param {number} t0 第一下 click 的排程時刻（ctx.currentTime 基準）
   * @param {{ offsetSec?: number, countInBars?: number }} [options] 起始偏移秒數與預備拍小節數覆寫
   */
  start(t0, { offsetSec = 0, countInBars } = {}) {
    this.stop();
    if (countInBars !== undefined) {
      this.countInBars = Math.max(0, Math.round(countInBars));
    }
    this.t0 = t0;
    const interval = clickIntervalSec(this.bpm, this.timeSig);
    this.nextIndex = offsetSec > 0 ? Math.max(0, Math.ceil((offsetSec - 1e-4) / interval)) : 0;
    this.running = true;
    this.scheduleAhead();
    this.timerId = setInterval(() => this.scheduleAhead(), LOOKAHEAD_MS);
  }

  /** 即時切換節拍器開關（不影響排程與時間軸） */
  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    const now = this.ctx.currentTime;
    this.countInGain.gain.setValueAtTime(this.enabled ? 1 : 0, now);
    this.postGain.gain.setValueAtTime(this.enabled && !this.onlyCountIn ? 1 : 0, now);
  }

  /** 即時切換「只響預備拍」（勾選後預備拍結束即靜音） */
  setOnlyCountIn(onlyCountIn) {
    this.onlyCountIn = Boolean(onlyCountIn);
    this.postGain.gain.setValueAtTime(this.enabled && !this.onlyCountIn ? 1 : 0, this.ctx.currentTime);
  }

  /** 更新 BPM（試聽模式執行中會從下一拍重新排程） */
  setBpm(bpm) {
    const next = Number(bpm);
    if (!Number.isFinite(next) || next <= 0) return;
    this.bpm = next;
    if (this.running && this.countInBars === 0) {
      this.start(this.ctx.currentTime + 0.04, { offsetSec: 0, countInBars: 0 });
    }
  }

  /** 即時調整節拍器音量（0–1） */
  setVolume(volume) {
    this.volume = clamp01(volume);
    this.masterGain.gain.setValueAtTime(this.volume, this.ctx.currentTime);
  }

  /** @private */
  scheduleAhead() {
    if (!this.running) return;
    const interval = clickIntervalSec(this.bpm, this.timeSig);
    const num = this.timeSig.num;
    const countInClicks = this.countInBars * num;
    const horizon = this.ctx.currentTime + SCHEDULE_AHEAD_SEC;

    while (true) {
      const timeSec = this.nextIndex * interval;
      const when = this.t0 + timeSec;
      if (when > horizon) break;

      const isCountIn = this.nextIndex < countInClicks;
      const localClick = isCountIn ? this.nextIndex : this.nextIndex - countInClicks;
      const bar = Math.floor(localClick / num) + 1;
      const beat = (localClick % num) + 1;
      const accent = this.nextIndex % num === 0;

      const src = this.ctx.createBufferSource();
      src.buffer = accent ? this.accentBuffer : this.normalBuffer;
      src.connect(isCountIn ? this.countInGain : this.postGain);
      this.sources.add(src);
      src.onended = () => this.sources.delete(src);
      src.start(when);

      if (this.onBeat) {
        const delayMs = Math.max(0, (when - this.ctx.currentTime) * 1000);
        const timer = setTimeout(() => {
          this.beatTimers.delete(timer);
          if (this.running) {
            this.onBeat({ bar, beat, countIn: isCountIn, timeSec });
          }
        }, delayMs);
        this.beatTimers.add(timer);
      }

      this.nextIndex++;
    }
  }

  /** 停止節拍器並清除排程 */
  stop() {
    this.running = false;
    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
    for (const timer of this.beatTimers) {
      clearTimeout(timer);
    }
    this.beatTimers.clear();
    for (const src of this.sources) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // 忽略已結束的節點
      }
    }
    this.sources.clear();
  }

  /** 釋放音訊節點 */
  dispose() {
    this.stop();
    try {
      this.countInGain.disconnect();
      this.postGain.disconnect();
      this.masterGain.disconnect();
    } catch {
      // 忽略斷線錯誤
    }
  }
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}
