/**
 * 瀏覽器錄音器與延遲校正：
 * 管理共用 AudioContext、麥克風 AudioWorklet、即時音高 Worker、節拍器、WakeLock 與 IndexedDB 分塊暫存。
 */
import { measureLatency } from './latency.js';
import { clickIntervalSec, createClickBuffer, Metronome } from './metronome.js';
import { GATE_DB } from './mic/pitchConfig.js';
import { resolveEffectiveSampleRate } from './mic/sampleRate.js';
import * as takeStore from './takeStore.js';
import { createPeakMonitor } from './ui/peakMonitor.js';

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

  // iOS 17+：錄音前把音訊工作階段設成「播放＋錄音」；播放時（player.js）再切回「播放」
  try {
    if (navigator.audioSession) navigator.audioSession.type = 'play-and-record';
  } catch { /* 不支援就略過 */ }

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
  if (ctx.state !== 'running') {
    // iOS：不是由點擊直接觸發時 resume() 可能一直不回應，最多等 800ms；之後由畫面上的點擊解鎖（unlockAudio）
    try {
      await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 800))]);
    } catch { /* 交給點擊解鎖 */ }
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
 * 唱歌錄音器（主執行緒）：支援「準備中 → 錄音中 ⇄ 暫停中」三狀態、多段續錄與 Peak 監測。
 */
export class SingRecorder {
  constructor() {
    this.active = false; // Mic + AudioContext 是否開啟
    this.recording = false; // 目前是否正在寫入段落 PCM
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
    this.segments = [];
    this.segIndex = 0;
    this.currentCountInBars = 1;
    this.currentStartSongSec = 0;

    this.t0 = 0;
    this.t0Frame = 0;
    this.previewBaseT = 0;
    this.countInDurationSec = 0;
    this.effectiveRate = 48000;
    this.diagnostics = null;

    this.bpm = 96;
    this.timeSig = { num: 4, den: 4 };
    this.title = 'Vocal';

    this.takeId = null;
    this.flushTimer = null;
    this.flushedChunkCount = 0;
    this.storedChunkIndex = 0;

    this.rateMeasureStartMs = null;
    this.rateMeasureSamples = 0;
    this.rateCheckDone = false;
    this.lastLevelMs = 0;

    this.peakMonitor = createPeakMonitor();
    this.onPitchCb = null;
    this.onLevelCb = null;
    this.onBeatCb = null;
    this.onInterruptedCb = null;
    this.visibilityHandler = null;
    this.trackEndedHandler = null;
    this.closePromise = null;
  }

  /**
   * 開啟麥克風與即時音高／音量監測（進入「準備中」狀態，尚未寫入錄音段落）。
   * @param {{
   *   bpm?: number,
   *   timeSig?: { num: number, den: number },
   *   onPitch?: (info: { songSec: number, ctxTime: number, hz: number, db: number }) => void,
   *   onLevel?: (info: { rmsDb: number, peakDb: number, color: string, clipCount: number, clipped: boolean }) => void,
   *   onInterrupted?: (result: object) => void,
   * }} [options]
   */
  /** 音訊是否還沒啟動（iOS 需要使用者點一下畫面才會開始跑） */
  get audioSuspended() {
    return Boolean(this.ctx) && this.ctx.state !== 'running' && this.ctx.state !== 'closed';
  }

  /** 在使用者點擊時呼叫：恢復被 iOS 暫停的音訊，回傳是否已在運作 */
  async unlockAudio() {
    if (!this.ctx || this.ctx.state === 'closed') return false;
    if (this.ctx.state !== 'running') {
      try { await this.ctx.resume(); } catch { /* ignore */ }
    }
    return this.ctx.state === 'running';
  }

  /** 更新即時音高的噪音門檻（環境噪音校正後呼叫） */
  setGateDb(gateDb) {
    if (!Number.isFinite(gateDb)) return;
    this.gateDb = gateDb;
    this.pitchWorker?.postMessage({ type: 'gate', gateDb });
  }

  async openPreview(options = {}) {
    if (this.active) {
      await this.cancel();
    }

    this.bpm = options.bpm ?? 96;
    this.timeSig = {
      num: Math.max(1, Math.round(options.timeSig?.num ?? 4)),
      den: options.timeSig?.den ?? 4,
    };
    this.onPitchCb = options.onPitch ?? null;
    this.onLevelCb = options.onLevel ?? null;
    this.onInterruptedCb = options.onInterrupted ?? null;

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
    this.recording = false;
    this.interrupted = false;
    this.closePromise = null;
    this.chunks = [];
    this.segments = [];
    this.segIndex = 0;
    this.flushedChunkCount = 0;
    this.storedChunkIndex = 0;
    this.takeId = null;

    this.previewBaseT = ctx.currentTime;
    this.t0 = ctx.currentTime;
    this.t0Frame = Math.round(this.t0 * ctx.sampleRate);
    this.effectiveRate = ctx.sampleRate;
    this.rateMeasureStartMs = null;
    this.rateMeasureSamples = 0;
    this.rateCheckDone = false;
    this.lastLevelMs = 0;
    this.peakMonitor.reset();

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

    if (typeof navigator !== 'undefined' && navigator.wakeLock?.request) {
      try {
        this.wakeLock = await navigator.wakeLock.request('screen');
      } catch {
        this.wakeLock = null;
      }
    }

    const worker = new Worker(PITCH_WORKER_URL, { type: 'module' });
    this.pitchWorker = worker;
    this.gateDb = Number.isFinite(options.gateDb) ? options.gateDb : GATE_DB;
    worker.postMessage({ type: 'init', rate: this.effectiveRate, gateDb: this.gateDb });
    worker.onmessage = (ev) => {
      const msg = ev.data;
      if (msg?.type === 'frame' && this.active && this.onPitchCb) {
        const songSec = this.recording
          ? this.currentStartSongSec + (msg.t - this.t0 - this.countInDurationSec)
          : msg.t - this.previewBaseT;
        this.onPitchCb({ songSec, ctxTime: msg.t, hz: msg.hz, db: msg.db });
      }
    };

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
      const nowMs = performance.now();

      if (this.recording) {
        this.chunks.push({ frame, samples });
      }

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

      const peakInfo = this.peakMonitor.push(samples, nowMs, this.recording);
      if (this.onLevelCb && (peakInfo.clipped || nowMs - this.lastLevelMs >= 50)) {
        this.lastLevelMs = nowMs;
        this.onLevelCb(peakInfo);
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

    // 監聽頁面切到背景或麥克風 track 結束
    const handleInterrupt = () => {
      if (!this.active) return;
      if (this.recording || this.segments.length > 0) {
        this.interrupted = true;
        void this.finishRecording().then((result) => {
          this.onInterruptedCb?.(result);
        });
      }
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

  /** 更新準備中試聽節拍器 */
  setPreviewMetronome({ enabled, bpm, timeSig, volume, onBeat } = {}) {
    if (!this.ctx || !this.active || this.recording) return;
    if (bpm !== undefined) this.bpm = bpm;
    if (timeSig !== undefined) {
      this.timeSig = {
        num: Math.max(1, Math.round(timeSig?.num ?? 4)),
        den: timeSig?.den ?? 4,
      };
    }

    if (!enabled) {
      if (this.metronome) {
        this.metronome.dispose();
        this.metronome = null;
      }
      return;
    }

    if (
      !this.metronome ||
      this.metronome.timeSig.num !== this.timeSig.num ||
      this.metronome.timeSig.den !== this.timeSig.den
    ) {
      this.metronome?.dispose();
      this.metronome = new Metronome(this.ctx, {
        bpm: this.bpm,
        timeSig: this.timeSig,
        countInBars: 0,
        enabled: true,
        onlyCountIn: false,
        volume: volume ?? 0.8,
        onBeat,
      });
      this.metronome.start(this.ctx.currentTime + 0.04, { countInBars: 0 });
    } else {
      if (onBeat !== undefined) this.metronome.onBeat = onBeat;
      if (volume !== undefined) this.metronome.setVolume(volume);
      if (bpm !== undefined && this.metronome.bpm !== this.bpm) {
        this.metronome.setBpm(this.bpm);
      }
      if (!this.metronome.running) {
        this.metronome.start(this.ctx.currentTime + 0.04, { countInBars: 0 });
      }
    }
  }

  /**
   * 從「準備中」開始錄製第 1 段（含預備拍）。
   */
  async startRecording({
    bpm = 96,
    timeSig = { num: 4, den: 4 },
    countInBars = 1,
    title = 'Vocal',
    metronome = {},
    onBeat = null,
  } = {}) {
    if (!this.active || !this.ctx) {
      throw new Error('麥克風尚未就緒');
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }

    if (this.metronome) {
      this.metronome.dispose();
      this.metronome = null;
    }

    this.bpm = bpm;
    this.timeSig = {
      num: Math.max(1, Math.round(timeSig?.num ?? 4)),
      den: timeSig?.den ?? 4,
    };
    this.title = title;
    this.segments = [];
    this.segIndex = 0;
    this.currentCountInBars = Math.max(0, Math.round(countInBars));
    this.currentStartSongSec = 0;
    this.chunks = [];
    this.flushedChunkCount = 0;
    this.storedChunkIndex = 0;
    this.peakMonitor.reset({ keepLatch: false });

    this.t0 = this.ctx.currentTime + 0.15;
    this.t0Frame = Math.round(this.t0 * this.ctx.sampleRate);
    this.countInDurationSec =
      this.currentCountInBars * this.timeSig.num * clickIntervalSec(this.bpm, this.timeSig);

    try {
      this.takeId = await takeStore.createTake({
        bpm: this.bpm,
        timeSig: this.timeSig,
        countInBars: this.currentCountInBars,
        t0Frame: this.t0Frame,
        rate: this.effectiveRate,
        title: this.title,
      });
    } catch {
      this.takeId = null;
    }

    this.metronome = new Metronome(this.ctx, {
      bpm: this.bpm,
      timeSig: this.timeSig,
      countInBars: this.currentCountInBars,
      enabled: metronome.enabled !== undefined ? Boolean(metronome.enabled) : true,
      onlyCountIn: Boolean(metronome.onlyCountIn),
      volume: metronome.volume ?? 0.8,
      onBeat,
    });
    this.recording = true;
    this.metronome.start(this.t0, { countInBars: this.currentCountInBars });

    if (this.flushTimer !== null) clearInterval(this.flushTimer);
    this.flushTimer = setInterval(() => {
      void this.flushPendingChunks();
    }, 2000);
  }

  /**
   * 暫停目前段落錄音並保留麥克風開啟，計算暫停點與下一小節接續位置。
   * @returns {Promise<{
   *   pauseSongSec: number,
   *   bar: number,
   *   beat: number,
   *   resumeBar: number,
   *   resumeSongSec: number
   * }>}
   */
  async pauseRecording() {
    if (!this.active || !this.ctx || !this.recording) {
      return null;
    }
    const num = this.timeSig.num;
    const den = this.timeSig.den;
    const beatSec = clickIntervalSec(this.bpm, { num, den });
    const barSec = beatSec * num;
    const rawSongSec = this.currentStartSongSec + (this.ctx.currentTime - this.t0 - this.countInDurationSec);

    if (this.metronome) {
      this.metronome.dispose();
      this.metronome = null;
    }

    this.recording = false;
    if (this.flushTimer !== null) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flushPendingChunks(true);

    const { samples, droppedBlocks } = assemblePcmByFrame(this.chunks, this.t0Frame);
    if (this.diagnostics) {
      this.diagnostics.droppedBlocks += droppedBlocks;
    }
    this.segments.push({
      segIndex: this.segIndex,
      countInBars: this.currentCountInBars,
      startSongSec: this.currentStartSongSec,
      rate: this.effectiveRate,
      samples,
    });
    this.chunks = [];
    this.flushedChunkCount = 0;
    this.storedChunkIndex = 0;

    let bar = 1;
    let beat = 1;
    let resumeBar = 1;
    if (rawSongSec >= 0) {
      bar = Math.floor(rawSongSec / barSec + 1e-6) + 1;
      const intoBar = rawSongSec - (bar - 1) * barSec;
      beat = Math.min(num, Math.floor(intoBar / beatSec + 1e-6) + 1);
      resumeBar = bar + 1;
    } else {
      bar = 1;
      beat = 1;
      resumeBar = 1;
    }
    const resumeSongSec = (resumeBar - 1) * barSec;

    return {
      pauseSongSec: Math.max(0, rawSongSec),
      bar,
      beat,
      resumeBar,
      resumeSongSec,
    };
  }

  /**
   * 從暫停後指定的下一小節開頭繼續錄製（前面先響 1 小節預備拍）。
   */
  async resumeRecording({ resumeSongSec, metronome = {}, onBeat = null } = {}) {
    if (!this.active || !this.ctx || this.recording) return;
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }

    this.segIndex += 1;
    this.currentCountInBars = 1;
    this.currentStartSongSec = Math.max(0, resumeSongSec || 0);
    this.chunks = [];
    this.flushedChunkCount = 0;
    this.storedChunkIndex = 0;

    this.t0 = this.ctx.currentTime + 0.15;
    this.t0Frame = Math.round(this.t0 * this.ctx.sampleRate);
    this.countInDurationSec =
      this.currentCountInBars * this.timeSig.num * clickIntervalSec(this.bpm, this.timeSig);

    this.metronome = new Metronome(this.ctx, {
      bpm: this.bpm,
      timeSig: this.timeSig,
      countInBars: 1,
      enabled: metronome.enabled !== undefined ? Boolean(metronome.enabled) : true,
      onlyCountIn: Boolean(metronome.onlyCountIn),
      volume: metronome.volume ?? 0.8,
      onBeat,
    });
    this.recording = true;
    this.metronome.start(this.t0, { countInBars: 1 });

    if (this.flushTimer !== null) clearInterval(this.flushTimer);
    this.flushTimer = setInterval(() => {
      void this.flushPendingChunks();
    }, 2000);
  }

  /**
   * 重錄：丟掉所有段落與暫存，回到「準備中」（麥克風保持開啟）。
   */
  async resetToReady() {
    this.recording = false;
    if (this.flushTimer !== null) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.metronome) {
      this.metronome.dispose();
      this.metronome = null;
    }
    const oldTakeId = this.takeId;
    this.takeId = null;
    if (oldTakeId) {
      try { await takeStore.remove(oldTakeId); } catch {}
    }
    this.chunks = [];
    this.segments = [];
    this.segIndex = 0;
    this.flushedChunkCount = 0;
    this.storedChunkIndex = 0;
    this.peakMonitor.reset();
  }

  /**
   * 兼容舊介面：一次開啟並開始錄音。
   */
  async start(options) {
    await this.openPreview({
      bpm: options.bpm,
      timeSig: options.timeSig,
      onPitch: options.onPitch,
      onLevel: (info) => options.onLevel?.(info.rmsDb),
      onInterrupted: options.onInterrupted,
    });
    await this.startRecording({
      bpm: options.bpm ?? 96,
      timeSig: options.timeSig,
      countInBars: options.countInBars ?? 1,
      title: options.title ?? 'Vocal',
      metronome: options.metronome,
      onBeat: options.onBeat,
    });
  }

  /** @private */
  async flushPendingChunks(force = false) {
    if (!this.takeId || (!this.recording && !force)) return;
    const total = this.chunks.length;
    if (total <= this.flushedChunkCount) return;

    const batch = this.chunks.slice(this.flushedChunkCount, total);
    this.flushedChunkCount = total;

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
      await takeStore.appendSegmentChunk(
        this.takeId,
        this.segIndex,
        idx,
        samples,
        {
          countInBars: this.currentCountInBars,
          startSongSec: this.currentStartSongSec,
          rate: this.effectiveRate,
        },
        { rate: this.effectiveRate, clipCount: this.peakMonitor.clipCount },
      );
    } catch {
      // IndexedDB 寫入失敗不中斷錄音
    }
  }

  /** 即時更新節拍器開關、音量或只響預備拍 */
  setMetronome({ enabled, volume, onlyCountIn }) {
    if (!this.metronome) return;
    if (enabled !== undefined) this.metronome.setEnabled(enabled);
    if (volume !== undefined) this.metronome.setVolume(volume);
    if (onlyCountIn !== undefined) this.metronome.setOnlyCountIn(onlyCountIn);
  }

  /**
   * 完成全部段落錄音，關閉麥克風並回傳所有段落與破音統計。
   */
  async finishRecording() {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this._doClose(false);
    return this.closePromise;
  }

  /** 舊介面 stop()：回傳第一段相容格式，同時附上 segments 與 clipCount */
  async stop() {
    const res = await this.finishRecording();
    if (!res) return null;
    return {
      ...res,
      samples: res.segments[0]?.samples ?? new Float32Array(0),
    };
  }

  /** 取消錄音並清除暫存 */
  async cancel() {
    if (this.closePromise) {
      await this.closePromise;
      return;
    }
    this.closePromise = this._doClose(true);
    await this.closePromise;
  }

  /** @private */
  async _doClose(isCancel) {
    const wasRecording = this.recording;
    this.active = false;
    this.recording = false;
    const wasInterrupted = this.interrupted;

    if (this.flushTimer !== null) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }

    if (!isCancel && wasInterrupted && wasRecording) {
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
      } catch {}
      this.captureNode.port.onmessage = null;
      try { this.captureNode.disconnect(); } catch {}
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
      } catch {}
    }

    if (isCancel) {
      this.chunks = [];
      this.segments = [];
      return null;
    }

    if (wasRecording && this.chunks.length > 0) {
      const { samples, droppedBlocks } = assemblePcmByFrame(this.chunks, this.t0Frame);
      if (this.diagnostics) {
        this.diagnostics.droppedBlocks += droppedBlocks;
      }
      this.segments.push({
        segIndex: this.segIndex,
        countInBars: this.currentCountInBars,
        startSongSec: this.currentStartSongSec,
        rate: this.effectiveRate,
        samples,
      });
    }
    this.chunks = [];

    const segments = this.segments;
    this.segments = [];

    return {
      segments,
      rate: this.effectiveRate,
      clipCount: this.peakMonitor.clipCount,
      droppedBlocks: this.diagnostics?.droppedBlocks ?? 0,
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

/**
 * 開啟「試唱測音域」純音高偵測（全程不播放任何聲音）。
 * @param {{
 *   onFrame: (frame: { t: number, hz: number, db: number }) => void,
 *   onLevel?: (rmsDb: number) => void,
 *   onEnded?: () => void,
 *   gateDb?: number
 * }} options
 * @returns {Promise<{ setGateDb: (db: number) => void, stop: () => Promise<void> }>}
 */
export async function startRangePitchCapture({ onFrame, onLevel, onEnded, gateDb } = {}) {
  const stream = await openMicStream();
  let ctx;
  try {
    ctx = await createSharedAudioContext();
  } catch (err) {
    for (const tr of stream.getTracks()) tr.stop();
    throw err;
  }

  let active = true;
  let rate = ctx.sampleRate;
  let measureStartMs = null;
  let measureSamples = 0;
  let rateDone = false;
  let lastLevelMs = 0;

  const initGateDb = Number.isFinite(gateDb) ? gateDb : GATE_DB;
  const worker = new Worker(PITCH_WORKER_URL, { type: 'module' });
  worker.postMessage({ type: 'init', rate, gateDb: initGateDb });
  worker.onmessage = (ev) => {
    const msg = ev.data;
    if (active && msg?.type === 'frame') {
      onFrame?.({ t: msg.t, hz: msg.hz, db: msg.db });
    }
  };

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
    if (!active || data?.type !== 'audio' || !data.samples) return;
    const samples = data.samples;
    const nowMs = performance.now();
    if (!rateDone) {
      if (measureStartMs === null) measureStartMs = nowMs;
      measureSamples += samples.length;
      const elapsed = nowMs - measureStartMs;
      if (elapsed >= 1000) {
        const res = resolveEffectiveSampleRate(ctx.sampleRate, Math.round((measureSamples * 1000) / elapsed));
        if (res.corrected) {
          rate = res.effectiveRate;
          rateDone = true;
          worker.postMessage({ type: 'rate', rate });
        } else if (elapsed >= 2000) {
          rateDone = true;
        }
      }
    }
    if (onLevel && nowMs - lastLevelMs >= 50) {
      lastLevelMs = nowMs;
      onLevel(computeRmsDb(samples));
    }
    const copy = new Float32Array(samples);
    worker.postMessage({ type: 'audio', samples: copy, frame: data.frame }, [copy.buffer]);
  };

  source.connect(captureNode);
  captureNode.connect(silentGain);
  silentGain.connect(ctx.destination);

  const track = stream.getAudioTracks()[0] ?? null;
  const onTrackEnded = () => {
    if (active) onEnded?.();
  };
  track?.addEventListener('ended', onTrackEnded);

  return {
    setGateDb(db) {
      if (!active || !Number.isFinite(db)) return;
      worker.postMessage({ type: 'gate', gateDb: db });
    },
    async stop() {
      if (!active) return;
      active = false;
      track?.removeEventListener('ended', onTrackEnded);
      try { captureNode.port.postMessage({ type: 'stop' }); } catch {}
      captureNode.port.onmessage = null;
      try { captureNode.disconnect(); } catch {}
      try { source.disconnect(); } catch {}
      try { silentGain.disconnect(); } catch {}
      try { worker.terminate(); } catch {}
      for (const tr of stream.getTracks()) {
        try { tr.stop(); } catch {}
      }
      try { await ctx.close(); } catch {}
    },
  };
}
