/**
 * 瀏覽器錄音器與延遲校正：
 * 管理共用 AudioContext、麥克風 AudioWorklet、即時音高 Worker、節拍器、WakeLock 與 IndexedDB 分塊暫存。
 */
import { measureLatency } from './latency.js';
import { clickIntervalSec, createClickBuffer, Metronome } from './metronome.js';
import { GATE_DB } from './mic/pitchConfig.js';
import { resolveEffectiveSampleRate } from './mic/sampleRate.js';
import * as takeStore from './takeStore.js';

const CAPTURE_WORKLET_URL = new URL('./mic/capture.worklet.js', import.meta.url);
const PITCH_WORKER_URL = new URL('./mic/pitch.worker.js', import.meta.url);

export class MicPermissionError extends Error {
  constructor(message = '沒有麥克風權限，請允許瀏覽器存取麥克風') {
    super(message);
    this.name = 'MicPermissionError';
  }
}

/**
 * 依 frame 編號將收到的 PCM 分塊組裝成連續的 Float32Array（純函式，可供 Node 測試）。
 * - 支援亂序到達的分塊
 * - 遇到掉塊時以 0 補齊並計入 droppedBlocks
 * - startFrame（對應 t0）落在某塊中間時，從正確樣本位置開始裁切
 *
 * @param {Array<{ frame: number, samples: Float32Array }>} chunks 收到的音訊分塊
 * @param {number} startFrame 起始 frame 編號（對應 t0）
 * @param {number | null} [endFrame] 結束 frame 編號（未指定時取所有分塊的最大結束位置）
 * @returns {{ samples: Float32Array, droppedBlocks: number }}
 */
export function assemblePcmByFrame(chunks, startFrame, endFrame = null) {
  if (!chunks || chunks.length === 0) {
    return { samples: new Float32Array(0), droppedBlocks: 0 };
  }

  const sorted = [...chunks].sort((a, b) => a.frame - b.frame);
  let maxEnd = endFrame;
  if (maxEnd === null || maxEnd === undefined) {
    maxEnd = startFrame;
    for (const c of sorted) {
      const cEnd = c.frame + c.samples.length;
      if (cEnd > maxEnd) maxEnd = cEnd;
    }
  }

  const totalLen = Math.max(0, maxEnd - startFrame);
  const out = new Float32Array(totalLen);

  let droppedBlocks = 0;
  let prevEnd = null;

  for (const chunk of sorted) {
    const len = chunk.samples.length;
    if (len === 0) continue;

    if (prevEnd !== null && chunk.frame > prevEnd) {
      const gap = chunk.frame - prevEnd;
      droppedBlocks += Math.max(1, Math.round(gap / len));
    }

    const chunkEnd = chunk.frame + len;
    const copyStart = Math.max(chunk.frame, startFrame);
    const copyEnd = Math.min(chunkEnd, maxEnd);
    if (copyEnd > copyStart) {
      const srcOffset = copyStart - chunk.frame;
      const dstOffset = copyStart - startFrame;
      out.set(chunk.samples.subarray(srcOffset, srcOffset + (copyEnd - copyStart)), dstOffset);
    }

    if (prevEnd === null || chunkEnd > prevEnd) {
      prevEnd = chunkEnd;
    }
  }

  return { samples: out, droppedBlocks };
}

function readTrackLatencySec(track) {
  if (!track || typeof track.getSettings !== 'function') return null;
  const settings = track.getSettings();
  return typeof settings?.latency === 'number' && Number.isFinite(settings.latency)
    ? settings.latency
    : null;
}

async function openMicStream() {
  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== 'function'
  ) {
    throw new MicPermissionError('此瀏覽器不支援麥克風存取');
  }

  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
    });
  } catch (err) {
    if (
      err instanceof DOMException &&
      (err.name === 'NotAllowedError' ||
        err.name === 'PermissionDeniedError' ||
        err.name === 'SecurityError')
    ) {
      throw new MicPermissionError('沒有麥克風權限，請於瀏覽器設定中允許存取麥克風');
    }
    throw new Error(`無法開啟麥克風：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function createSharedAudioContext() {
  const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('此瀏覽器不支援 Web Audio API');
  }
  const ctx = new AudioCtx({ latencyHint: 'interactive' });
  if (ctx.state === 'suspended') {
    await ctx.resume();
  }
  await ctx.audioWorklet.addModule(CAPTURE_WORKLET_URL.href);
  return ctx;
}

function computeRmsDb(samples) {
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, samples.length));
  return 20 * Math.log10(Math.max(rms, 1e-12));
}

/**
 * 唱歌錄音器（主執行緒）。
 */
export class SingRecorder {
  constructor() {
    this.active = false;
    this.interrupted = false;
    this.ctx = null;
    this.stream = null;
    this.track = null;
    this.source = null;
    this.captureNode = null;
    this.silentGain = null;
    this.pitchWorker = null;
    this.metronome = null;
    this.wakeLock = null;

    this.chunks = [];
    this.t0 = 0;
    this.t0Frame = 0;
    this.countInDurationSec = 0;
    this.effectiveRate = 48000;
    this.diagnostics = null;

    this.takeId = null;
    this.flushTimer = null;
    this.flushedChunkCount = 0;
    this.storedChunkIndex = 0;

    this.rateMeasureStartMs = null;
    this.rateMeasureSamples = 0;
    this.rateCheckDone = false;
    this.lastLevelMs = 0;

    this.onInterruptedCb = null;
    this.visibilityHandler = null;
    this.trackEndedHandler = null;
    this.stopPromise = null;
  }

  /**
   * 開始錄音與節拍器。
   * @param {{
   *   bpm: number,
   *   timeSig?: { num: number, den: number },
   *   countInBars?: number,
   *   title?: string,
   *   metronome?: { enabled?: boolean, volume?: number },
   *   onPitch?: (info: { songSec: number, hz: number, db: number }) => void,
   *   onBeat?: (info: { bar: number, beat: number, countIn: boolean, timeSec: number }) => void,
   *   onLevel?: (rmsDb: number) => void,
   *   onInterrupted?: (result: { samples: Float32Array, rate: number, droppedBlocks: number, diagnostics: object, interrupted: boolean }) => void,
   * }} options
   */
  async start(options) {
    if (this.active) {
      await this.cancel();
    }

    const bpm = options.bpm ?? 96;
    const timeSig = {
      num: Math.max(1, Math.round(options.timeSig?.num ?? 4)),
      den: options.timeSig?.den ?? 4,
    };
    const countInBars = Math.max(0, Math.round(options.countInBars ?? 1));
    const title = options.title ?? 'Vocal';
    const metOpts = options.metronome ?? {};

    const stream = await openMicStream();
    let ctx;
    try {
      ctx = await createSharedAudioContext();
    } catch (err) {
      for (const tr of stream.getTracks()) tr.stop();
      throw err;
    }

    const track = stream.getAudioTracks()[0] ?? null;
    const trackLatency = readTrackLatencySec(track);

    this.stream = stream;
    this.track = track;
    this.ctx = ctx;
    this.active = true;
    this.interrupted = false;
    this.stopPromise = null;
    this.chunks = [];
    this.flushedChunkCount = 0;
    this.storedChunkIndex = 0;

    this.t0 = ctx.currentTime + 0.3;
    this.t0Frame = Math.round(this.t0 * ctx.sampleRate);
    this.countInDurationSec = countInBars * timeSig.num * clickIntervalSec(bpm, timeSig);
    this.effectiveRate = ctx.sampleRate;
    this.rateMeasureStartMs = null;
    this.rateMeasureSamples = 0;
    this.rateCheckDone = false;
    this.lastLevelMs = 0;
    this.onInterruptedCb = options.onInterrupted ?? null;

    this.diagnostics = {
      ctxSampleRate: ctx.sampleRate,
      workletSampleRate: null,
      measuredSamplesPerSec: null,
      effectiveRate: ctx.sampleRate,
      rateCorrected: false,
      baseLatency: typeof ctx.baseLatency === 'number' ? ctx.baseLatency : null,
      outputLatency: typeof ctx.outputLatency === 'number' ? ctx.outputLatency : null,
      trackLatency,
      droppedBlocks: 0,
    };

    try {
      this.takeId = await takeStore.createTake({
        bpm,
        timeSig,
        countInBars,
        t0Frame: this.t0Frame,
        rate: this.effectiveRate,
        title,
      });
    } catch {
      this.takeId = null;
    }

    // 螢幕常亮
    if (typeof navigator !== 'undefined' && navigator.wakeLock?.request) {
      try {
        this.wakeLock = await navigator.wakeLock.request('screen');
      } catch {
        this.wakeLock = null;
      }
    }

    // 即時音高 Worker
    const worker = new Worker(PITCH_WORKER_URL, { type: 'module' });
    this.pitchWorker = worker;
    worker.postMessage({ type: 'init', rate: this.effectiveRate, gateDb: GATE_DB });
    worker.onmessage = (ev) => {
      const msg = ev.data;
      if (msg?.type === 'frame' && this.active && options.onPitch) {
        const songSec = msg.t - this.t0 - this.countInDurationSec;
        options.onPitch({ songSec, hz: msg.hz, db: msg.db });
      }
    };

    // AudioWorklet 擷取管線
    const source = ctx.createMediaStreamSource(stream);
    const captureNode = new AudioWorkletNode(ctx, 'singpitch-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;

    captureNode.port.onmessage = (ev) => {
      const data = ev.data;
      if (!this.active || data?.type !== 'audio' || !data.samples) return;

      if (typeof data.sampleRate === 'number' && Number.isFinite(data.sampleRate)) {
        this.diagnostics.workletSampleRate = data.sampleRate;
      }

      const samples = data.samples;
      const frame = data.frame;

      // 保留一份供離線組裝與暫存，另一份複製傳給 pitchWorker
      this.chunks.push({ frame, samples });

      const nowMs = performance.now();
      if (!this.rateCheckDone) {
        if (this.rateMeasureStartMs === null) {
          this.rateMeasureStartMs = nowMs;
          this.rateMeasureSamples = 0;
        }
        this.rateMeasureSamples += samples.length;
        const elapsedMs = nowMs - this.rateMeasureStartMs;
        if (elapsedMs >= 1000) {
          const measured = Math.round((this.rateMeasureSamples * 1000) / elapsedMs);
          this.diagnostics.measuredSamplesPerSec = measured;
          const res = resolveEffectiveSampleRate(ctx.sampleRate, measured);
          if (res.corrected) {
            this.effectiveRate = res.effectiveRate;
            this.diagnostics.effectiveRate = res.effectiveRate;
            this.diagnostics.rateCorrected = true;
            this.rateCheckDone = true;
            worker.postMessage({ type: 'rate', rate: res.effectiveRate });
          } else if (elapsedMs >= 2000) {
            this.rateCheckDone = true;
          }
        }
      }

      if (options.onLevel && nowMs - this.lastLevelMs >= 50) {
        this.lastLevelMs = nowMs;
        options.onLevel(computeRmsDb(samples));
      }

      const pitchCopy = new Float32Array(samples);
      worker.postMessage(
        { type: 'audio', samples: pitchCopy, frame },
        [pitchCopy.buffer],
      );
    };

    source.connect(captureNode);
    captureNode.connect(silentGain);
    silentGain.connect(ctx.destination);

    this.source = source;
    this.captureNode = captureNode;
    this.silentGain = silentGain;

    // 節拍器
    this.metronome = new Metronome(ctx, {
      bpm,
      timeSig,
      countInBars,
      enabled: metOpts.enabled ?? true,
      volume: metOpts.volume ?? 0.8,
      onBeat: options.onBeat,
    });
    this.metronome.start(this.t0);

    // 每 2 秒將新收到的 PCM 分塊寫入 IndexedDB
    this.flushTimer = setInterval(() => {
      void this.flushPendingChunks();
    }, 2000);

    // 監聽頁面切到背景或麥克風 track 結束
    const handleInterrupt = () => {
      if (!this.active) return;
      this.interrupted = true;
      void this.stop().then((result) => {
        this.onInterruptedCb?.(result);
      });
    };

    if (typeof document !== 'undefined') {
      this.visibilityHandler = () => {
        if (document.visibilityState === 'hidden') {
          handleInterrupt();
        }
      };
      document.addEventListener('visibilitychange', this.visibilityHandler);
    }

    if (track) {
      this.trackEndedHandler = () => handleInterrupt();
      track.addEventListener('ended', this.trackEndedHandler);
    }
  }

  /** @private */
  async flushPendingChunks(force = false) {
    if (!this.takeId || (!this.active && !force)) return;
    const total = this.chunks.length;
    if (total <= this.flushedChunkCount) return;

    const batch = this.chunks.slice(this.flushedChunkCount, total);
    this.flushedChunkCount = total;

    // 僅將 t0Frame 之後的樣本依序寫入分塊，方便復原時直接接續
    const mergedLen = batch.reduce((acc, c) => acc + c.samples.length, 0);
    if (mergedLen === 0) return;

    const firstStart = batch[0].frame;
    const lastEnd = batch[batch.length - 1].frame + batch[batch.length - 1].samples.length;
    const startF = Math.max(this.t0Frame, firstStart);
    if (lastEnd <= startF) return;

    const { samples } = assemblePcmByFrame(batch, startF, lastEnd);
    if (samples.length === 0) return;

    const idx = this.storedChunkIndex++;
    try {
      await takeStore.appendChunk(this.takeId, idx, samples, { rate: this.effectiveRate });
    } catch {
      // IndexedDB 寫入失敗不中斷錄音
    }
  }

  /** 即時更新節拍器開關與音量 */
  setMetronome({ enabled, volume }) {
    if (!this.metronome) return;
    if (enabled !== undefined) this.metronome.setEnabled(enabled);
    if (volume !== undefined) this.metronome.setVolume(volume);
  }

  /**
   * 停止錄音並組裝完整單聲道 PCM。
   * @returns {Promise<{ samples: Float32Array, rate: number, droppedBlocks: number, diagnostics: object, interrupted: boolean }>}
   */
  async stop() {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this._doStop(false);
    return this.stopPromise;
  }

  /** 取消錄音並清除暫存 */
  async cancel() {
    if (this.stopPromise) {
      await this.stopPromise;
      return;
    }
    this.stopPromise = this._doStop(true);
    await this.stopPromise;
  }

  /** @private */
  async _doStop(isCancel) {
    this.active = false;
    const wasInterrupted = this.interrupted;

    if (this.flushTimer !== null) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }

    if (!isCancel && wasInterrupted) {
      await this.flushPendingChunks(true);
    }

    if (this.visibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
    if (this.track && this.trackEndedHandler) {
      this.track.removeEventListener('ended', this.trackEndedHandler);
      this.trackEndedHandler = null;
    }

    if (this.metronome) {
      this.metronome.dispose();
      this.metronome = null;
    }

    if (this.captureNode) {
      try {
        this.captureNode.port.postMessage({ type: 'stop' });
      } catch {
        // 忽略
      }
      this.captureNode.port.onmessage = null;
      try {
        this.captureNode.disconnect();
      } catch {
        // 忽略
      }
      this.captureNode = null;
    }
    if (this.source) {
      try { this.source.disconnect(); } catch {}
      this.source = null;
    }
    if (this.silentGain) {
      try { this.silentGain.disconnect(); } catch {}
      this.silentGain = null;
    }
    if (this.pitchWorker) {
      try { this.pitchWorker.terminate(); } catch {}
      this.pitchWorker = null;
    }
    if (this.stream) {
      for (const tr of this.stream.getTracks()) {
        try { tr.stop(); } catch {}
      }
      this.stream = null;
    }
    this.track = null;

    if (this.wakeLock) {
      try { await this.wakeLock.release(); } catch {}
      this.wakeLock = null;
    }

    if (this.ctx) {
      try { await this.ctx.close(); } catch {}
      this.ctx = null;
    }

    const takeId = this.takeId;
    this.takeId = null;
    if (takeId && (isCancel || !wasInterrupted)) {
      try {
        await takeStore.remove(takeId);
      } catch {
        // 忽略清理錯誤
      }
    }

    if (isCancel) {
      this.chunks = [];
      return null;
    }

    const { samples, droppedBlocks } = assemblePcmByFrame(this.chunks, this.t0Frame);
    this.chunks = [];
    if (this.diagnostics) {
      this.diagnostics.droppedBlocks = droppedBlocks;
    }

    return {
      samples,
      rate: this.effectiveRate,
      droppedBlocks,
      diagnostics: { ...this.diagnostics },
      interrupted: wasInterrupted,
    };
  }
}

/**
 * 從 PCM 陣列擷取指定點數的包絡峰值（用於校正波形縮圖）。
 * @param {Float32Array} samples
 * @param {number} bins
 * @returns {number[]}
 */
function sampleEnvelopePeaks(samples, bins = 96) {
  if (!samples || samples.length === 0 || bins <= 0) return [];
  const step = samples.length / bins;
  const out = new Array(bins);
  for (let i = 0; i < bins; i++) {
    const a = Math.floor(i * step);
    const b = Math.min(samples.length, Math.max(a + 1, Math.floor((i + 1) * step)));
    let peak = 0;
    for (let j = a; j < b; j++) {
      const av = Math.abs(samples[j]);
      if (av > peak) peak = av;
    }
    out[i] = peak;
  }
  return out;
}

/**
 * 執行來回延遲校正：開麥克風、播指定次數的重拍 click，再以 measureLatency 分析延遲。
 * @param {{
 *   clicks?: number,
 *   intervalSec?: number,
 *   onClick?: (clickNumber: number, totalClicks: number) => void,
 *   onWaveform?: (peaks: number[], progressRatio: number) => void,
 *   signal?: AbortSignal
 * }} [options]
 * @returns {Promise<{
 *   latencyMs: number,
 *   spreadMs: number,
 *   perClickMs: number[],
 *   ok: boolean,
 *   rate: number,
 *   droppedBlocks: number,
 *   wavePeaks: number[],
 *   clickTimesSec: number[],
 *   diagnostics: object
 * }>}
 */
export async function calibrate({
  clicks = 8,
  intervalSec = 0.5,
  onClick = null,
  onWaveform = null,
  signal = null,
} = {}) {
  if (signal?.aborted) {
    throw new DOMException('已取消校正', 'AbortError');
  }
  const stream = await openMicStream();
  let ctx;
  try {
    ctx = await createSharedAudioContext();
  } catch (err) {
    for (const tr of stream.getTracks()) tr.stop();
    throw err;
  }

  const track = stream.getAudioTracks()[0] ?? null;
  const trackLatency = readTrackLatencySec(track);
  const chunks = [];
  const t0 = ctx.currentTime + 0.3;
  const t0Frame = Math.round(t0 * ctx.sampleRate);

  const clickTimesSec = [];
  for (let k = 0; k < clicks; k++) {
    clickTimesSec.push(0.5 + k * intervalSec);
  }
  const totalRecordSec = clickTimesSec[clickTimesSec.length - 1] + 0.6;

  const source = ctx.createMediaStreamSource(stream);
  const captureNode = new AudioWorkletNode(ctx, 'singpitch-capture', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
  });
  const silentGain = ctx.createGain();
  silentGain.gain.value = 0;

  captureNode.port.onmessage = (ev) => {
    const data = ev.data;
    if (data?.type === 'audio' && data.samples) {
      chunks.push({ frame: data.frame, samples: data.samples });
    }
  };

  source.connect(captureNode);
  captureNode.connect(silentGain);
  silentGain.connect(ctx.destination);

  // 排程重拍 click 音色
  const clickBuf = createClickBuffer(ctx, true);
  const clickGain = ctx.createGain();
  clickGain.gain.value = 1;
  clickGain.connect(ctx.destination);

  const clickTimers = [];
  for (let k = 0; k < clickTimesSec.length; k++) {
    const relSec = clickTimesSec[k];
    const src = ctx.createBufferSource();
    src.buffer = clickBuf;
    src.connect(clickGain);
    src.start(t0 + relSec);

    if (onClick) {
      const delayMs = Math.max(0, Math.round((t0 + relSec - ctx.currentTime) * 1000));
      clickTimers.push(setTimeout(() => {
        if (!signal?.aborted) onClick(k + 1, clicks);
      }, delayMs));
    }
  }

  let waveTimer = null;
  if (onWaveform) {
    waveTimer = setInterval(() => {
      if (signal?.aborted) return;
      const elapsedSec = Math.max(0, ctx.currentTime - t0);
      const ratio = Math.max(0, Math.min(1, elapsedSec / totalRecordSec));
      const curEndFrame = Math.max(t0Frame + 1, Math.round((t0 + Math.min(elapsedSec, totalRecordSec)) * ctx.sampleRate));
      const { samples: partial } = assemblePcmByFrame(chunks, t0Frame, curEndFrame);
      const bins = Math.max(4, Math.round(96 * ratio));
      onWaveform(sampleEnvelopePeaks(partial, bins), ratio);
    }, 80);
  }

  // 等待錄製完成或取消
  const waitMs = Math.max(100, Math.round((t0 - ctx.currentTime + totalRecordSec) * 1000));
  let aborted = false;
  await new Promise((resolve) => {
    const doneTimer = setTimeout(resolve, waitMs);
    if (signal) {
      const onAbort = () => {
        aborted = true;
        clearTimeout(doneTimer);
        resolve();
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });

  for (const tid of clickTimers) clearTimeout(tid);
  if (waveTimer !== null) clearInterval(waveTimer);

  try { captureNode.port.postMessage({ type: 'stop' }); } catch {}
  captureNode.port.onmessage = null;
  try { captureNode.disconnect(); } catch {}
  try { source.disconnect(); } catch {}
  try { silentGain.disconnect(); } catch {}
  try { clickGain.disconnect(); } catch {}
  for (const tr of stream.getTracks()) {
    try { tr.stop(); } catch {}
  }

  if (aborted) {
    try { await ctx.close(); } catch {}
    throw new DOMException('已取消校正', 'AbortError');
  }

  const endFrame = Math.round((t0 + totalRecordSec) * ctx.sampleRate);
  const { samples, droppedBlocks } = assemblePcmByFrame(chunks, t0Frame, endFrame);
  const rate = ctx.sampleRate;

  const diagnostics = {
    ctxSampleRate: ctx.sampleRate,
    baseLatency: typeof ctx.baseLatency === 'number' ? ctx.baseLatency : null,
    outputLatency: typeof ctx.outputLatency === 'number' ? ctx.outputLatency : null,
    trackLatency,
    droppedBlocks,
  };

  try { await ctx.close(); } catch {}

  const latencyRes = measureLatency(samples, rate, clickTimesSec);
  const wavePeaks = sampleEnvelopePeaks(samples, 96);
  return {
    ...latencyRes,
    rate,
    droppedBlocks,
    wavePeaks,
    clickTimesSec,
    diagnostics,
  };
}

/**
 * 開啟麥克風音量預覽（供錄音設定頁即時顯示音量條）。
 * @param {{ onLevel: (rmsDb: number) => void, onError?: (err: Error) => void }} options
 * @returns {Promise<{ stop: () => Promise<void> }>}
 */
export async function startMicPreview({ onLevel, onError } = {}) {
  let stream;
  try {
    stream = await openMicStream();
  } catch (err) {
    onError?.(err instanceof Error ? err : new Error(String(err)));
    return { stop: async () => {} };
  }

  const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AudioCtx) {
    for (const tr of stream.getTracks()) tr.stop();
    const err = new Error('此瀏覽器不支援 Web Audio API');
    onError?.(err);
    return { stop: async () => {} };
  }

  const ctx = new AudioCtx({ latencyHint: 'interactive' });
  if (ctx.state === 'suspended') {
    try { await ctx.resume(); } catch {}
  }

  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  source.connect(analyser);

  const buf = new Float32Array(analyser.fftSize);
  let active = true;
  let rafId = 0;
  let lastEmitMs = 0;

  const tick = (now) => {
    if (!active) return;
    if (now - lastEmitMs >= 60) {
      lastEmitMs = now;
      analyser.getFloatTimeDomainData(buf);
      onLevel?.(computeRmsDb(buf));
    }
    rafId = requestAnimationFrame(tick);
  };
  rafId = requestAnimationFrame(tick);

  return {
    async stop() {
      if (!active) return;
      active = false;
      cancelAnimationFrame(rafId);
      try { source.disconnect(); } catch {}
      try { analyser.disconnect(); } catch {}
      for (const tr of stream.getTracks()) {
        try { tr.stop(); } catch {}
      }
      try { await ctx.close(); } catch {}
    },
  };
}
