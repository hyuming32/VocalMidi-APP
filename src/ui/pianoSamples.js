/**
 * Salamander Grand Piano V3 取樣管理與背景解碼（網頁版）。
 * - 30 個 MP3 取樣（每隔小三度一個根音：A0..C8）
 * - 優先從中央音域（C4=60 附近）往兩端載入，每次僅處理 1 檔並讓出主執行緒
 */

const SAMPLE_LIST = [
  { name: 'A0', midi: 21 },
  { name: 'C1', midi: 24 },
  { name: 'Ds1', midi: 27 },
  { name: 'Fs1', midi: 30 },
  { name: 'A1', midi: 33 },
  { name: 'C2', midi: 36 },
  { name: 'Ds2', midi: 39 },
  { name: 'Fs2', midi: 42 },
  { name: 'A2', midi: 45 },
  { name: 'C3', midi: 48 },
  { name: 'Ds3', midi: 51 },
  { name: 'Fs3', midi: 54 },
  { name: 'A3', midi: 57 },
  { name: 'C4', midi: 60 },
  { name: 'Ds4', midi: 63 },
  { name: 'Fs4', midi: 66 },
  { name: 'A4', midi: 69 },
  { name: 'C5', midi: 72 },
  { name: 'Ds5', midi: 75 },
  { name: 'Fs5', midi: 78 },
  { name: 'A5', midi: 81 },
  { name: 'C6', midi: 84 },
  { name: 'Ds6', midi: 87 },
  { name: 'Fs6', midi: 90 },
  { name: 'A6', midi: 93 },
  { name: 'C7', midi: 96 },
  { name: 'Ds7', midi: 99 },
  { name: 'Fs7', midi: 102 },
  { name: 'A7', midi: 105 },
  { name: 'C8', midi: 108 },
];

// 依距離中央 C (60) 由近到遠排序，優先載入 C3–C6 常用音域
const ORDERED_SAMPLES = [...SAMPLE_LIST].sort((a, b) => {
  const da = Math.abs(a.midi - 60);
  const db = Math.abs(b.midi - 60);
  return da !== db ? da - db : a.midi - b.midi;
});

const SAMPLE_BY_MIDI = new Map(SAMPLE_LIST.map((s) => [s.midi, s]));

/**
 * 找出距離指定 MIDI 音高最近的取樣根音與變調倍率。
 * @param {number} midi
 * @returns {{ name: string, rootMidi: number, playbackRate: number } | null}
 */
export function findNearestSample(midi) {
  if (!Number.isFinite(midi)) return null;
  let best = SAMPLE_LIST[0];
  let bestDist = Math.abs(midi - best.midi);
  for (let i = 1; i < SAMPLE_LIST.length; i++) {
    const item = SAMPLE_LIST[i];
    const d = Math.abs(midi - item.midi);
    if (d < bestDist) {
      bestDist = d;
      best = item;
    }
  }
  return {
    name: best.name,
    rootMidi: best.midi,
    playbackRate: Math.pow(2, (midi - best.midi) / 12),
  };
}

/** 相容 iOS Safari 舊版 callback 介面的 decodeAudioData 包裝 */
function decodeAudioDataCompat(ctx, arrayBuffer) {
  return new Promise((resolve, reject) => {
    try {
      const maybePromise = ctx.decodeAudioData(
        arrayBuffer,
        (decoded) => resolve(decoded),
        (err) => reject(err || new Error('decodeAudioData failed'))
      );
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(resolve, reject);
      }
    } catch (err) {
      reject(err);
    }
  });
}

/** 管理真鋼琴取樣載入、解碼與 AudioBuffer 快取 */
export class PianoSampleBank {
  constructor() {
    this.ctx = null;
    this.sampleRate = 0;
    this.buffers = new Map();
    this.failed = new Set();
    this._queue = [];
    this._inFlight = false;
    this._handle = null;
    this._isIdle = false;
    this._disposed = false;
    this._epoch = 0;
  }

  /** 綁定 AudioContext；須在取得 ctx.sampleRate 後才開始解碼，取樣率變動時重建快取 */
  attachContext(ctx) {
    if (this._disposed || !ctx) return;
    const rate = ctx.sampleRate || 0;
    if (!rate) return;

    if (this.sampleRate !== rate) {
      this._epoch++;
      this.sampleRate = rate;
      this.buffers.clear();
      this.failed.clear();
      this._queue = ORDERED_SAMPLES.map((s) => s.midi);
      this._cancelSchedule();
    }
    this.ctx = ctx;

    if (this._queue.length > 0 && !this._inFlight && this._handle === null) {
      this._scheduleNext();
    }
  }

  /** 同步取得已解碼的 AudioBuffer（未就緒回傳 null，絕不阻塞） */
  getBuffer(rootMidi) {
    return this.buffers.get(rootMidi) || null;
  }

  /** 若某個取樣尚未載入，將其移至佇列最前面優先處理 */
  prioritize(rootMidi) {
    if (this._disposed || this.buffers.has(rootMidi) || this.failed.has(rootMidi)) return;
    if (!SAMPLE_BY_MIDI.has(rootMidi)) return;
    const idx = this._queue.indexOf(rootMidi);
    if (idx > 0) {
      this._queue.splice(idx, 1);
      this._queue.unshift(rootMidi);
    } else if (idx === -1 && this.sampleRate > 0) {
      this._queue.unshift(rootMidi);
    }
    if (this.ctx && !this._inFlight && this._handle === null && this._queue.length > 0) {
      this._scheduleNext();
    }
  }

  _cancelSchedule() {
    if (this._handle === null) return;
    if (this._isIdle && typeof window.cancelIdleCallback === 'function') {
      window.cancelIdleCallback(this._handle);
    } else {
      clearTimeout(this._handle);
    }
    this._handle = null;
  }

  _scheduleNext() {
    if (this._disposed || this._inFlight || this._handle !== null || this._queue.length === 0) return;
    if (typeof window.requestIdleCallback === 'function') {
      this._isIdle = true;
      this._handle = window.requestIdleCallback(() => this._step(), { timeout: 250 });
    } else {
      this._isIdle = false;
      this._handle = window.setTimeout(() => this._step(), 16);
    }
  }

  async _step() {
    this._handle = null;
    if (this._disposed || this._inFlight || !this.ctx || !this.sampleRate) return;

    let nextMidi = null;
    while (this._queue.length > 0) {
      const candidate = this._queue.shift();
      if (!this.buffers.has(candidate) && !this.failed.has(candidate)) {
        nextMidi = candidate;
        break;
      }
    }
    if (nextMidi === null) return;

    const item = SAMPLE_BY_MIDI.get(nextMidi);
    if (!item) {
      if (this._queue.length > 0) this._scheduleNext();
      return;
    }

    const epoch = this._epoch;
    const ctx = this.ctx;
    this._inFlight = true;
    try {
      const res = await fetch(`samples/piano/${item.name}.mp3`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ab = await res.arrayBuffer();
      if (this._disposed || epoch !== this._epoch) return;
      const decoded = await decodeAudioDataCompat(ctx, ab);
      if (this._disposed || epoch !== this._epoch) return;
      this.buffers.set(item.midi, decoded);
    } catch {
      if (!this._disposed && epoch === this._epoch) {
        this.failed.add(item.midi);
      }
    } finally {
      this._inFlight = false;
      if (!this._disposed && epoch === this._epoch && this._queue.length > 0) {
        this._scheduleNext();
      }
    }
  }

  dispose() {
    this._disposed = true;
    this._epoch++;
    this._cancelSchedule();
    this._queue.length = 0;
    this.buffers.clear();
    this.failed.clear();
    this.ctx = null;
  }
}
