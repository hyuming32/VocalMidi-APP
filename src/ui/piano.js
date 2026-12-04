/**
 * 對音鋼琴與伴奏琴元件：移植自 _ref/lite/pianoGeometry.ts、PianoKeyboard.tsx 與 piano.ts。
 * 包含真實鋼琴幾何計算、korg 比例雙排／單排伴奏琴、AdditivePiano 加法合成音色、定位線白邊與比例拖曳拉桿。
 */
import {
  computeAccompanimentRange,
  countWhiteKeys,
  nextWhiteAfter,
  upperRowStartAfter,
  nthWhiteFrom,
  snapUpToWhite,
} from '../range/accompanimentRange.js';
import { noteName } from '../range/notes.js';
import { renderAdditiveNote } from './additivePiano.js';
import { clampPianoHeight, resolveDrawerPointerEnd } from './pianoDrawer.js';
import { PianoSampleBank, findNearestSample } from './pianoSamples.js';

/** 橫向版面媒體查詢（手機橫拿 <= 500px，或觸控平板橫拿） */
export const LANDSCAPE_MQ =
  '(orientation: landscape) and (max-height: 500px), (orientation: landscape) and (hover: none) and (pointer: coarse)';

/** 白鍵間隙比例（以白鍵中心距 W = 1.0 為基準） */
export const WHITE_GAP = 0.04;
export const BLACK_WIDTH = 0.52;
export const BLACK_TOP_WIDTH = 0.45;
export const BLACK_LENGTH_RATIO = 0.63;

/** 完整 88 鍵範圍：A0 (21) 至 C8 (108) */
export const FULL_PIANO_LOW_MIDI = 21;
export const FULL_PIANO_HIGH_MIDI = 108;

/** 黑鍵中心相對於該八度 C 左緣的距離（以 W 為單位） */
export const BLACK_KEY_CENTERS = Object.freeze({
  1: 0.92,
  3: 2.08,
  6: 3.90,
  8: 5.00,
  10: 6.10,
});

const BLACK_PITCH_CLASSES = new Set([1, 3, 6, 8, 10]);

/** 鋼琴尺寸比例 presets */
export const PIANO_PRESETS = Object.freeze({
  real: {
    aspectRatio: 6.38,
    blackWidth: BLACK_WIDTH,
    blackTopWidth: BLACK_TOP_WIDTH,
    blackLengthRatio: BLACK_LENGTH_RATIO,
  },
  korg: {
    aspectRatio: 3.1,
    blackWidth: 0.50,
    blackTopWidth: 0.43,
    blackLengthRatio: 0.60, // 黑鍵約佔白鍵可見長度 60%
  },
  tablet: {
    aspectRatio: 4.6,
    blackWidth: BLACK_WIDTH,
    blackTopWidth: BLACK_TOP_WIDTH,
    blackLengthRatio: BLACK_LENGTH_RATIO,
  },
});

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/** 判斷 MIDI 音高是否為黑鍵 */
export function isBlackMidi(midi) {
  const pc = ((Math.round(midi) % 12) + 12) % 12;
  return BLACK_PITCH_CLASSES.has(pc);
}

/** 將 MIDI 數字轉為音名（如 C4） */
export function midiToNoteName(midi) {
  const m = Math.round(midi);
  const name = NOTE_NAMES[((m % 12) + 12) % 12];
  const octave = Math.floor(m / 12) - 1;
  return `${name}${octave}`;
}

function whiteOffsetOfC(lowMidi, cMidi) {
  let count = 0;
  if (cMidi >= lowMidi) {
    for (let m = lowMidi; m < cMidi; m++) {
      if (!isBlackMidi(m)) count++;
    }
  } else {
    for (let m = cMidi; m < lowMidi; m++) {
      if (!isBlackMidi(m)) count--;
    }
  }
  return count;
}

/**
 * 依真實鋼琴幾何比例計算每個白鍵與黑鍵的座標與尺寸。
 * @param {{
 *   lowMidi?: number,
 *   highMidi?: number,
 *   W?: number,
 *   preset?: 'real' | 'korg' | 'tablet',
 *   height?: number,
 *   fillHeight?: boolean
 * }} [options]
 */
export function layoutKeyboard(options = {}) {
  const {
    lowMidi = FULL_PIANO_LOW_MIDI,
    highMidi = FULL_PIANO_HIGH_MIDI,
    W = 1.0,
    preset = 'korg',
    height,
    fillHeight = false,
    gapPx: gapPxOpt,
    blackWidth: blackWidthOpt,
    blackLenPx: blackLenPxOpt,
  } = options;

  const spec = PIANO_PRESETS[preset] || PIANO_PRESETS.korg;
  const theoreticalWhiteLen = spec.aspectRatio * W;
  const whiteLen =
    height !== undefined && Number.isFinite(height)
      ? fillHeight
        ? Math.max(0, height)
        : Math.max(0, Math.min(theoreticalWhiteLen, height))
      : theoreticalWhiteLen;

  const rawBlackLen =
    fillHeight && height !== undefined && Number.isFinite(height)
      ? spec.blackLengthRatio * whiteLen
      : spec.blackLengthRatio * theoreticalWhiteLen;
  // 若有指定 blackLenPx（例如 GarageBand 裁切模式），黑鍵長度直接採用該可見像素值（不超過鍵盤高度）
  const blackLen = Number.isFinite(blackLenPxOpt)
    ? Math.max(0, height !== undefined && Number.isFinite(height) ? Math.min(blackLenPxOpt, height) : blackLenPxOpt)
    : height !== undefined && Number.isFinite(height)
      ? Math.max(0, Math.min(rawBlackLen, 0.75 * height))
      : rawBlackLen;

  // gapPx：白鍵間黑線寬度（px）；blackWidth：黑鍵寬佔白鍵中心距比例（好彈鍵盤 0.62）
  const gapPx = Number.isFinite(gapPxOpt) ? Math.min(W * 0.2, gapPxOpt) : WHITE_GAP * W;
  const whiteDrawW = W - gapPx;
  const blackDrawW = (Number.isFinite(blackWidthOpt) ? blackWidthOpt : spec.blackWidth) * W;
  const blackTopW = spec.blackTopWidth * W;

  const whites = [];
  const blacks = [];

  for (let m = lowMidi; m <= highMidi; m++) {
    if (!isBlackMidi(m)) {
      const slotIdx = whites.length;
      whites.push({
        midi: m,
        x: slotIdx * W + gapPx / 2,
        w: whiteDrawW,
        len: whiteLen,
      });
    } else {
      const pc = ((m % 12) + 12) % 12;
      const centerRatio = BLACK_KEY_CENTERS[pc];
      const cMidi = m - pc;
      const octaveStart = whiteOffsetOfC(lowMidi, cMidi) * W;
      const x = octaveStart + centerRatio * W - blackDrawW / 2;
      blacks.push({
        midi: m,
        x,
        w: blackDrawW,
        len: blackLen,
        topW: blackTopW,
      });
    }
  }

  return {
    lowMidi,
    highMidi,
    W,
    preset,
    whites,
    blacks,
    totalWidth: whites.length * W,
    theoreticalWhiteLen,
    whiteLen,
    blackLen,
  };
}

/** 命中測試：黑鍵優先，否則回傳白鍵 MIDI 編號；enhanced 模式啟用黑鍵倍數（預設 1.25；GB 模式為 1.0 等於繪製範圍）與最近中心判定 */
export function keyAt(x, y, layout, options = {}) {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 ||
    x > layout.totalWidth ||
    y < 0 ||
    y > layout.whiteLen
  ) {
    return null;
  }

  const blackHitScale = Number.isFinite(options?.blackHitScale) ? options.blackHitScale : 1.25;
  if (options?.enhanced && blackHitScale !== 1) {
    // 橫向精簡模式：黑鍵命中寬度為繪製寬度的 blackHitScale 倍（置中），多重命中時取中心最近者
    const candidates = [];
    for (const bk of layout.blacks) {
      if (bk.len <= 0) continue;
      const cx = bk.x + bk.w / 2;
      const halfW = (bk.w * blackHitScale) / 2;
      if (y <= bk.len && x >= cx - halfW && x <= cx + halfW) {
        candidates.push({ midi: bk.midi, dist: Math.abs(x - cx), isBlack: true });
      }
    }
    for (const wk of layout.whites) {
      if (y <= wk.len && x >= wk.x && x <= wk.x + wk.w) {
        const cx = wk.x + wk.w / 2;
        candidates.push({ midi: wk.midi, dist: Math.abs(x - cx), isBlack: false });
      }
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => {
        if (Math.abs(a.dist - b.dist) > 0.001) return a.dist - b.dist;
        return a.isBlack === b.isBlack ? 0 : a.isBlack ? -1 : 1;
      });
      return candidates[0].midi;
    }
  } else {
    // 標準模式或 GB 模式（blackHitScale === 1）：黑鍵命中範圍完全等於繪製矩形，黑鍵下方一律為白鍵
    for (const bk of layout.blacks) {
      if (bk.len > 0 && y <= bk.len && x >= bk.x && x <= bk.x + bk.w) {
        return bk.midi;
      }
    }

    for (const wk of layout.whites) {
      if (y <= wk.len && x >= wk.x && x <= wk.x + wk.w) {
        return wk.midi;
      }
    }
  }

  const slotIdx = Math.min(
    layout.whites.length - 1,
    Math.max(0, Math.floor(x / layout.W)),
  );
  return layout.whites[slotIdx]?.midi ?? null;
}

/**
 * 滑動遲滯檢查（僅供橫向精簡模式使用）：
 * 手指必須越過目前按鍵邊界至少 hystX / hystY，才允許切換到 nextMidi，避免邊界抖動。
 */
function shouldKeepCurrentKey(x, y, curMidi, nextMidi, layout, hystX, hystY, options = {}) {
  if (curMidi === null || nextMidi === null || curMidi === nextMidi) return true;
  const blackHitScale = Number.isFinite(options?.blackHitScale) ? options.blackHitScale : 1.25;
  if (isBlackMidi(curMidi)) {
    const bk = layout.blacks.find((b) => b.midi === curMidi);
    if (!bk || bk.len <= 0) return false;
    const cx = bk.x + bk.w / 2;
    const halfW = (bk.w * blackHitScale) / 2;
    return y <= bk.len + hystY && x >= cx - halfW - hystX && x <= cx + halfW + hystX;
  }
  const wk = layout.whites.find((w) => w.midi === curMidi);
  if (!wk) return false;
  if (isBlackMidi(nextMidi)) {
    const bk = layout.blacks.find((b) => b.midi === nextMidi);
    if (!bk || bk.len <= 0) return false;
    const cx = bk.x + bk.w / 2;
    const halfW = (bk.w * blackHitScale) / 2;
    // 從白鍵滑入黑鍵時，須深入黑鍵邊界 >= hystX 才切換
    const deepInBlack = x >= cx - halfW + hystX && x <= cx + halfW - hystX && y <= bk.len;
    return !deepInBlack;
  }
  return x >= wk.x - hystX && x <= wk.x + wk.w + hystX;
}

function integerKeyCenterX(midi, layout) {
  const rounded = Math.round(midi);
  if (!isBlackMidi(rounded)) {
    const wk = layout.whites.find((w) => w.midi === rounded);
    return wk ? wk.x + wk.w / 2 : null;
  }
  const bk = layout.blacks.find((b) => b.midi === rounded);
  return bk ? bk.x + bk.w / 2 : null;
}

/** 依浮點 MIDI 音高內插計算定位線的水平 x 座標 */
export function needleXForMidi(midiFloat, layout) {
  if (!Number.isFinite(midiFloat)) return null;
  if (midiFloat < layout.lowMidi - 0.5 || midiFloat > layout.highMidi + 0.5) {
    return null;
  }
  const clamped = Math.max(layout.lowMidi, Math.min(layout.highMidi, midiFloat));
  const m0 = Math.floor(clamped);
  const m1 = Math.ceil(clamped);

  const x0 = integerKeyCenterX(m0, layout);
  if (x0 === null) return null;
  if (m0 === m1) return x0;

  const x1 = integerKeyCenterX(m1, layout);
  if (x1 === null) return x0;

  const frac = clamped - m0;
  return x0 * (1 - frac) + x1 * frac;
}

function computeWhiteKeyWidth(containerWidth, isLandscape) {
  const safeW = containerWidth > 0 ? containerWidth : isLandscape ? 804 : 350;
  return safeW / (isLandscape ? 21 : 14);
}

function parseRgb(hex) {
  if (typeof hex !== 'string') return [52, 168, 83];
  const s = hex.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) {
    return [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
  }
  return [52, 168, 83];
}

function mixRgb(rgb, target, t) {
  return rgb.map((c, i) => Math.round(c * (1 - t) + target[i] * t));
}

function rgbToHex([r, g, b]) {
  return '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('');
}

function shadeHex(hex, amount) {
  const rgb = parseRgb(hex);
  const target = amount >= 0 ? [255, 255, 255] : [0, 0, 0];
  return rgbToHex(mixRgb(rgb, target, Math.min(1, Math.abs(amount))));
}

function isLightHex(hex) {
  const [r, g, b] = parseRgb(hex);
  return (r * 299 + g * 587 + b * 114) / 1000 > 155;
}

function bottomRoundedRectPath(x, y, w, h, r) {
  const safeR = Math.max(0, Math.min(r, w / 2, h / 2));
  if (safeR <= 0.1) {
    return `M${x},${y} H${x + w} V${y + h} H${x} Z`;
  }
  return [
    `M${x},${y}`,
    `H${x + w}`,
    `V${y + h - safeR}`,
    `Q${x + w},${y + h} ${x + w - safeR},${y + h}`,
    `H${x + safeR}`,
    `Q${x},${y + h} ${x},${y + h - safeR}`,
    'Z',
  ].join(' ');
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function getNativeKeySynth() {
  if (typeof window === 'undefined') return null;
  const bridge = window.VocalMidiNative;
  return bridge && typeof bridge.nativeNoteOn === 'function' ? bridge : null;
}

/** 加法合成鋼琴觸鍵合成器（Android APK 改用原生低延遲音訊；網頁版使用 AdditivePiano 預渲染音色快取） */
class KeySynth {
  constructor() {
    this._native = getNativeKeySynth();
    this.ctx = null;
    this.voices = new Map();
    this.bufferCache = new Map();
    this.cachedSampleRate = 0;
    this._disposed = false;
    this._prewarmQueue = [];
    this._prewarmQueuedSet = new Set();
    this._prewarmHandle = null;
    this._prewarmIsIdle = false;
    this.sampleBank = this._native ? null : new PianoSampleBank();
    if (this._native) {
      if (typeof this._native.nativeSynthPrepare === 'function') {
        this._native.nativeSynthPrepare();
      }
    } else {
      this._createContext();
    }
  }
  _createContext() {
    if (this._native || this.ctx || this._disposed) return this.ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try {
      this.ctx = new AC({ latencyHint: 'interactive' });
    } catch {
      try {
        this.ctx = new AC();
      } catch {
        this.ctx = null;
      }
    }
    if (this.ctx && this.sampleBank) {
      this.sampleBank.attachContext(this.ctx);
    }
    return this.ctx;
  }
  unlock() {
    if (this._disposed) return;
    if (this._native) {
      if (typeof this._native.nativeSynthPrepare === 'function') {
        this._native.nativeSynthPrepare();
      }
      return;
    }
    this._ensure();
  }
  _ensure() {
    if (this._native || this._disposed) return null;
    if (!this.ctx) this._createContext();
    if (this.ctx && this.sampleBank) {
      this.sampleBank.attachContext(this.ctx);
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }
  _getBuffer(ctx, midi) {
    if (this.cachedSampleRate && this.cachedSampleRate !== ctx.sampleRate) {
      this.bufferCache.clear();
      this._prewarmQueue.length = 0;
      this._prewarmQueuedSet.clear();
    }
    this.cachedSampleRate = ctx.sampleRate;
    let buf = this.bufferCache.get(midi);
    if (!buf) {
      const pcm = renderAdditiveNote(midi, ctx.sampleRate, 3.2);
      buf = ctx.createBuffer(1, pcm.length, ctx.sampleRate);
      buf.copyToChannel(pcm, 0);
      this.bufferCache.set(midi, buf);
    }
    return buf;
  }
  /** 排入閒置預渲染佇列（每次僅算 1 個鍵，避免卡住主執行緒） */
  prewarm(midis) {
    if (this._disposed) return;
    if (this._native) {
      if (typeof this._native.nativeSynthPrepare === 'function') {
        this._native.nativeSynthPrepare();
      }
      return;
    }
    const ctx = this.ctx || this._createContext();
    if (!ctx) return;
    if (this.sampleBank) {
      this.sampleBank.attachContext(ctx);
    }
    if (this.cachedSampleRate && this.cachedSampleRate !== ctx.sampleRate) {
      this.bufferCache.clear();
      this._prewarmQueue.length = 0;
      this._prewarmQueuedSet.clear();
    }
    this.cachedSampleRate = ctx.sampleRate;
    for (const m of midis) {
      if (!Number.isInteger(m) || m < 21 || m > 108) continue;
      if (!this.bufferCache.has(m) && !this._prewarmQueuedSet.has(m)) {
        this._prewarmQueuedSet.add(m);
        this._prewarmQueue.push(m);
      }
    }
    this._schedulePrewarm();
  }
  _schedulePrewarm() {
    if (this._disposed || this._prewarmHandle !== null || this._prewarmQueue.length === 0) return;
    if (typeof window.requestIdleCallback === 'function') {
      this._prewarmIsIdle = true;
      this._prewarmHandle = window.requestIdleCallback(() => this._runPrewarmStep(), { timeout: 200 });
    } else {
      this._prewarmIsIdle = false;
      this._prewarmHandle = window.setTimeout(() => this._runPrewarmStep(), 16);
    }
  }
  _runPrewarmStep() {
    this._prewarmHandle = null;
    if (this._disposed) return;
    const ctx = this.ctx || this._createContext();
    if (!ctx) return;
    if (this.sampleBank) {
      this.sampleBank.attachContext(ctx);
    }
    while (this._prewarmQueue.length > 0) {
      const midi = this._prewarmQueue.shift();
      this._prewarmQueuedSet.delete(midi);
      if (!this.bufferCache.has(midi)) {
        this._getBuffer(ctx, midi);
        break;
      }
    }
    if (this._prewarmQueue.length > 0) {
      this._schedulePrewarm();
    }
  }
  noteOn(midi) {
    if (this._disposed) return;
    if (this._native) {
      if (Number.isInteger(midi)) {
        this._native.nativeNoteOn(midi);
      }
      return;
    }
    const ctx = this._ensure();
    if (!ctx) return;
    this.noteOff(midi);
    const src = ctx.createBufferSource();
    const now = ctx.currentTime;
    const sample = findNearestSample(midi);
    const sampleBuf = sample ? this.sampleBank?.getBuffer(sample.rootMidi) : null;
    if (sampleBuf) {
      src.buffer = sampleBuf;
      src.playbackRate.setValueAtTime(sample.playbackRate, now);
    } else {
      if (sample) this.sampleBank?.prioritize(sample.rootMidi);
      src.buffer = this._getBuffer(ctx, midi);
    }
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(1, now);
    src.connect(gain);
    gain.connect(ctx.destination);
    src.start(now);
    const voice = { src, gain };
    src.onended = () => {
      if (this.voices.get(midi) === voice) {
        this.voices.delete(midi);
      }
      try { gain.disconnect(); } catch {}
    };
    this.voices.set(midi, voice);
  }
  noteOff(midi) {
    if (this._native) {
      if (Number.isInteger(midi) && typeof this._native.nativeNoteOff === 'function') {
        this._native.nativeNoteOff(midi);
      }
      return;
    }
    const v = this.voices.get(midi);
    if (!v || !this.ctx) return;
    this.voices.delete(midi);
    const now = this.ctx.currentTime;
    try {
      v.gain.gain.cancelScheduledValues(now);
      v.gain.gain.setValueAtTime(Math.max(0.0001, v.gain.gain.value), now);
      v.gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.3);
      v.src.stop(now + 0.32);
    } catch {}
  }
  dispose() {
    this._disposed = true;
    if (this._native) {
      if (typeof this._native.nativeAllNotesOff === 'function') {
        this._native.nativeAllNotesOff();
      }
      return;
    }
    if (this._prewarmHandle !== null) {
      if (this._prewarmIsIdle && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(this._prewarmHandle);
      } else {
        clearTimeout(this._prewarmHandle);
      }
      this._prewarmHandle = null;
    }
    this._prewarmQueue.length = 0;
    this._prewarmQueuedSet.clear();
    for (const m of [...this.voices.keys()]) this.noteOff(m);
    this.bufferCache.clear();
    if (this.sampleBank) {
      this.sampleBank.dispose();
      this.sampleBank = null;
    }
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}

/** 面板掛載後的第一次使用者手勢即嘗試喚醒 AudioContext（只觸發一次） */
function bindFirstGestureUnlock(synth) {
  if (!synth) return () => {};
  let done = false;
  const unlock = () => {
    if (done) return;
    done = true;
    document.removeEventListener('pointerdown', unlock, true);
    document.removeEventListener('touchstart', unlock, true);
    synth.unlock();
  };
  document.addEventListener('pointerdown', unlock, { capture: true, once: true, passive: true });
  document.addEventListener('touchstart', unlock, { capture: true, once: true, passive: true });
  return () => {
    done = true;
    document.removeEventListener('pointerdown', unlock, true);
    document.removeEventListener('touchstart', unlock, true);
  };
}

/**
 * 建立對音鋼琴面板元件（含上方收合／調高拉桿、圖例列、捲動條與 88 鍵 SVG）。
 * @param {HTMLElement} mountEl 掛載容器
 * @param {{
 *   needleColor?: string,
 *   litColor?: string,
 *   showCLabels?: boolean,
 *   collapsed?: boolean,
 *   expandedHeight?: number,
 *   legendText?: string,
 *   centerMidi?: number,
 *   interactiveAudio?: boolean,
 *   onCollapseChange?: (collapsed: boolean) => void
 * }} [options]
 */
export function createPianoPanel(mountEl, options = {}) {
  let state = {
    needleColor: options.needleColor || '#facc15',
    litColor: options.litColor || '#34a853',
    showCLabels: options.showCLabels !== undefined ? Boolean(options.showCLabels) : true,
    collapsed: Boolean(options.collapsed),
    expandedHeight: options.expandedHeight || 104,
    legendText: options.legendText || '定位線：音高　亮鍵：最接近的音',
    centerMidi: options.centerMidi ?? 60,
    targetMidi: null,
    sungMidi: null,
  };

  const interactiveAudio = options.interactiveAudio !== false;
  const synth = interactiveAudio ? new KeySynth() : null;
  const unbindGestureUnlock = bindFirstGestureUnlock(synth);

  const root = document.createElement('div');
  root.className = 'piano-wrap';

  const handleBtn = document.createElement('button');
  handleBtn.type = 'button';
  handleBtn.className = 'piano-handle';
  handleBtn.setAttribute('aria-label', state.collapsed ? '展開鋼琴（上下拖曳調整高度）' : '收合鋼琴（上下拖曳調整高度）');
  const handleBar = document.createElement('span');
  handleBar.className = 'piano-handle-bar';
  handleBtn.appendChild(handleBar);

  const panel = document.createElement('div');
  panel.className = 'piano-panel';

  const topBar = document.createElement('div');
  topBar.className = 'piano-topbar';
  const legendSpan = document.createElement('span');
  legendSpan.className = 'piano-legend';
  legendSpan.textContent = state.legendText;
  const scrollTrack = document.createElement('div');
  scrollTrack.className = 'piano-scrollbar';
  scrollTrack.setAttribute('role', 'scrollbar');
  scrollTrack.setAttribute('aria-label', '鋼琴鍵盤水平捲動條');
  const scrollThumb = document.createElement('div');
  scrollThumb.className = 'piano-scrollbar-thumb';
  scrollTrack.appendChild(scrollThumb);
  topBar.append(legendSpan, scrollTrack);

  const viewport = document.createElement('div');
  viewport.className = 'piano-viewport';
  viewport.setAttribute('role', 'group');
  viewport.setAttribute('aria-label', '對音鋼琴');

  panel.append(topBar, viewport);
  root.append(handleBtn, panel);
  mountEl.innerHTML = '';
  mountEl.appendChild(root);

  let containerWidth = 350;
  let scrollLeft = 0;
  let hasInitScroll = false;
  let scrollAnimRaf = 0;
  let currentLayout = null;
  let keyNodes = new Map();
  let needleGroup = null;
  let needleNodes = null;
  let activeTargetMidi = null;
  let pressedMidis = new Set();
  const activePointers = new Map();

  function getMaxScroll() {
    if (!currentLayout) return 0;
    return Math.max(0, currentLayout.totalWidth - containerWidth);
  }

  function applyScrollTransform() {
    const maxS = getMaxScroll();
    scrollLeft = Math.max(0, Math.min(maxS, scrollLeft));
    const svg = viewport.firstElementChild;
    if (svg) {
      svg.style.transform = `translate3d(${-scrollLeft}px, 0, 0)`;
    }
    if (currentLayout && !state.collapsed) {
      const trackW = scrollTrack.clientWidth || 84;
      const ratio = currentLayout.totalWidth > 0 ? Math.min(1, containerWidth / currentLayout.totalWidth) : 1;
      const thumbW = Math.max(18, ratio * trackW);
      const scrollable = Math.max(1, trackW - thumbW);
      const thumbLeft = maxS > 0 ? (scrollLeft / maxS) * scrollable : 0;
      scrollThumb.style.width = `${thumbW}px`;
      scrollThumb.style.transform = `translate3d(${thumbLeft}px, 0, 0)`;
    }
  }

  function findKeyCenter(midi) {
    if (!currentLayout) return null;
    const wk = currentLayout.whites.find((w) => w.midi === midi);
    if (wk) return wk.x + wk.w / 2;
    const bk = currentLayout.blacks.find((b) => b.midi === midi);
    return bk ? bk.x + bk.w / 2 : null;
  }

  function smoothScrollTo(target) {
    if (scrollAnimRaf) cancelAnimationFrame(scrollAnimRaf);
    const maxS = getMaxScroll();
    const clampedTarget = Math.max(0, Math.min(maxS, target));
    const start = scrollLeft;
    const diff = clampedTarget - start;
    if (Math.abs(diff) < 1) {
      scrollLeft = clampedTarget;
      applyScrollTransform();
      return;
    }
    const tStart = performance.now();
    const dur = 200;
    const step = (now) => {
      const p = Math.min(1, (now - tStart) / dur);
      const eased = 1 - (1 - p) ** 3;
      scrollLeft = start + diff * eased;
      applyScrollTransform();
      if (p < 1) scrollAnimRaf = requestAnimationFrame(step);
      else scrollAnimRaf = 0;
    };
    scrollAnimRaf = requestAnimationFrame(step);
  }

  function styleKeyVisual(midi) {
    const entry = keyNodes.get(midi);
    if (!entry) return;
    const isTarget = state.targetMidi === midi;
    const isPressed = pressedMidis.has(midi);
    const lit = state.litColor;
    const litShadow = shadeHex(lit, -0.32);
    const litDark = shadeHex(lit, -0.2);

    if (entry.type === 'white') {
      const fill = isTarget && isPressed ? litDark : isTarget ? lit : isPressed ? '#d4d2ca' : '#f2f1ed';
      const shadow = isTarget && isPressed ? shadeHex(lit, -0.42) : isTarget ? litShadow : '#d6d4cc';
      entry.body.setAttribute('fill', fill);
      if (entry.shadow) entry.shadow.setAttribute('fill', shadow);
      if (entry.label) {
        entry.label.setAttribute(
          'fill',
          isTarget ? (isLightHex(lit) ? '#1d2433' : '#ffffff') : entry.isC4 ? '#1d4ed8' : '#5f6470',
        );
      }
    } else {
      const bodyFill = isTarget && isPressed ? litDark : isTarget ? lit : isPressed ? '#2b313d' : '#1b1e25';
      const topFill = isTarget && isPressed ? lit : isTarget ? shadeHex(lit, 0.28) : isPressed ? '#3f4654' : '#363b47';
      const bevelFill = isTarget ? litShadow : '#0f1117';
      entry.body.setAttribute('fill', bodyFill);
      if (entry.top) entry.top.setAttribute('fill', topFill);
      if (entry.bevel) entry.bevel.setAttribute('fill', bevelFill);
    }
  }

  function updateNeedleVisual() {
    if (!needleGroup || !currentLayout) return;
    const x = state.sungMidi !== null && state.sungMidi !== undefined ? needleXForMidi(state.sungMidi, currentLayout) : null;
    if (x === null) {
      needleGroup.style.display = 'none';
      return;
    }
    needleGroup.style.display = '';
    const h = currentLayout.whiteLen;
    needleNodes.outerLine.setAttribute('x1', x);
    needleNodes.outerLine.setAttribute('x2', x);
    needleNodes.outerLine.setAttribute('y2', h);
    needleNodes.innerLine.setAttribute('x1', x);
    needleNodes.innerLine.setAttribute('x2', x);
    needleNodes.innerLine.setAttribute('y2', h);

    if (state.collapsed) {
      needleNodes.outerPoly.style.display = 'none';
      needleNodes.innerPoly.style.display = 'none';
    } else {
      needleNodes.outerPoly.style.display = '';
      needleNodes.innerPoly.style.display = '';
      needleNodes.outerPoly.setAttribute('points', `${x - 5},0 ${x + 5},0 ${x},7`);
      needleNodes.innerPoly.setAttribute('points', `${x - 5},0 ${x + 5},0 ${x},7`);
    }
  }

  function rebuildSvg() {
    const w = panel.clientWidth || containerWidth || 350;
    containerWidth = w;
    const isLandscape = window.matchMedia(LANDSCAPE_MQ).matches;
    const W = computeWhiteKeyWidth(containerWidth, isLandscape);
    const collapsed = state.collapsed;

    panel.classList.toggle('is-collapsed', collapsed);
    topBar.style.display = collapsed ? 'none' : 'flex';
    handleBtn.setAttribute('aria-label', collapsed ? '展開鋼琴（上下拖曳調整高度）' : '收合鋼琴（上下拖曳調整高度）');
    handleBar.classList.toggle('is-collapsed', collapsed);

    const keyAreaH = collapsed ? 18 : Math.max(46, state.expandedHeight - 18);
    viewport.style.height = `${keyAreaH}px`;
    panel.style.height = collapsed ? '18px' : `${keyAreaH + 18}px`;

    currentLayout = layoutKeyboard({
      lowMidi: FULL_PIANO_LOW_MIDI,
      highMidi: FULL_PIANO_HIGH_MIDI,
      W,
      preset: 'korg',
      height: collapsed ? 14 : keyAreaH,
      fillHeight: true,
    });

    const svgH = keyAreaH;
    const svg = svgEl('svg', {
      class: 'piano-svg',
      width: currentLayout.totalWidth,
      height: svgH,
      viewBox: `0 0 ${currentLayout.totalWidth} ${svgH}`,
    });

    keyNodes = new Map();
    const yOffset = collapsed ? 2 : 0;
    const whiteRadius = collapsed ? 1.5 : 3.5;
    const blackRadius = collapsed ? 1 : 2.5;
    const showLabels = !collapsed && state.showCLabels && keyAreaH >= 42;

    const keysGroup = collapsed ? svgEl('g', { transform: `translate(0 ${yOffset})` }) : svg;
    if (collapsed) svg.appendChild(keysGroup);

    // 1. 白鍵
    for (const wk of currentLayout.whites) {
      const g = svgEl('g');
      const body = svgEl('path', {
        d: bottomRoundedRectPath(wk.x, 0, wk.w, wk.len, whiteRadius),
        fill: '#f2f1ed',
      });
      g.appendChild(body);

      let shadow = null;
      if (!collapsed) {
        const shadowH = Math.max(1.5, wk.len * 0.055);
        shadow = svgEl('rect', {
          x: wk.x + 0.5,
          y: Math.max(0, wk.len - shadowH),
          width: Math.max(0, wk.w - 1),
          height: shadowH,
          rx: whiteRadius * 0.6,
          fill: '#d6d4cc',
        });
        g.appendChild(shadow);
      }

      let label = null;
      const isC = ((wk.midi % 12) + 12) % 12 === 0;
      const isC4 = wk.midi === 60;
      if (showLabels && isC) {
        const shadowH = Math.max(1.5, wk.len * 0.055);
        label = svgEl('text', {
          x: wk.x + wk.w / 2,
          y: isC4 ? wk.len - shadowH - 13 : wk.len - shadowH - 5,
          'text-anchor': 'middle',
          'font-size': isC4 ? 8 : 9.5,
          'font-weight': '700',
          fill: isC4 ? '#1d4ed8' : '#5f6470',
          'pointer-events': 'none',
        });
        if (isC4) {
          const t1 = svgEl('tspan', { x: wk.x + wk.w / 2, dy: 0 });
          t1.textContent = 'C4';
          const t2 = svgEl('tspan', { x: wk.x + wk.w / 2, dy: 9 });
          t2.textContent = '中央Do';
          label.append(t1, t2);
        } else {
          label.textContent = midiToNoteName(wk.midi);
        }
        g.appendChild(label);
      }

      keysGroup.appendChild(g);
      keyNodes.set(wk.midi, { type: 'white', body, shadow, label, isC4 });
      styleKeyVisual(wk.midi);
    }

    // 2. 黑鍵
    for (const bk of currentLayout.blacks) {
      const g = svgEl('g');
      const body = svgEl('path', {
        d: bottomRoundedRectPath(bk.x, 0, bk.w, bk.len, blackRadius),
        fill: '#1b1e25',
      });
      g.appendChild(body);

      let top = null;
      let bevel = null;
      if (!collapsed) {
        const hw = bk.w * 0.64;
        const hx = bk.x + (bk.w - hw) / 2;
        const hh = bk.len * 0.82;
        const bh = Math.max(2, bk.len * 0.14);
        top = svgEl('rect', {
          x: hx,
          y: 0,
          width: hw,
          height: hh,
          rx: 1.5,
          fill: '#363b47',
        });
        bevel = svgEl('path', {
          d: bottomRoundedRectPath(bk.x + 1, Math.max(0, bk.len - bh), Math.max(0, bk.w - 2), bh, blackRadius * 0.7),
          fill: '#0f1117',
          opacity: 0.75,
        });
        g.append(top, bevel);
      }

      keysGroup.appendChild(g);
      keyNodes.set(bk.midi, { type: 'black', body, top, bevel });
      styleKeyVisual(bk.midi);
    }

    // 3. 定位線（外圍白邊 + 自訂色）
    needleGroup = svgEl('g', { 'pointer-events': 'none' });
    const outerLine = svgEl('line', {
      x1: 0, y1: 0, x2: 0, y2: svgH,
      stroke: '#ffffff', 'stroke-width': 5,
    });
    const outerPoly = svgEl('polygon', {
      points: '0,0 0,0 0,0',
      fill: '#ffffff', stroke: '#ffffff', 'stroke-width': 2, 'stroke-linejoin': 'round',
    });
    const innerLine = svgEl('line', {
      x1: 0, y1: 0, x2: 0, y2: svgH,
      stroke: state.needleColor, 'stroke-width': 3,
    });
    const innerPoly = svgEl('polygon', {
      points: '0,0 0,0 0,0',
      fill: state.needleColor,
    });
    needleGroup.append(outerLine, outerPoly, innerLine, innerPoly);
    svg.appendChild(needleGroup);
    needleNodes = { outerLine, outerPoly, innerLine, innerPoly };

    viewport.innerHTML = '';
    viewport.appendChild(svg);

    if (!hasInitScroll && containerWidth > 0) {
      const cx = findKeyCenter(state.centerMidi);
      if (cx !== null) {
        hasInitScroll = true;
        scrollLeft = cx - containerWidth / 2;
      }
    }
    applyScrollTransform();
    updateNeedleVisual();
    if (synth) {
      const prewarmList = [];
      for (const m of keyNodes.keys()) prewarmList.push(m);
      for (let m = 36; m <= 84; m++) prewarmList.push(m);
      synth.prewarm(prewarmList);
    }
  }

  // 拉桿點擊收合／展開、上下拖曳調整高度
  let dragState = null;
  handleBtn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handleBtn.setPointerCapture?.(e.pointerId);
    dragState = {
      pointerId: e.pointerId,
      startY: e.clientY,
      startHeight: state.collapsed ? 18 : state.expandedHeight,
      moved: false,
    };
  });
  handleBtn.addEventListener('pointermove', (e) => {
    if (!dragState || dragState.pointerId !== e.pointerId) return;
    const dy = dragState.startY - e.clientY; // 往上拉變高
    if (!dragState.moved && Math.abs(dy) > 6) {
      dragState.moved = true;
    }
    if (dragState.moved) {
      const rawH = dragState.startHeight + dy;
      if (rawH < 48) {
        if (!state.collapsed) {
          state.collapsed = true;
          options.onCollapseChange?.(true);
          rebuildSvg();
        }
      } else {
        const nextH = Math.max(64, Math.min(180, Math.round(rawH)));
        state.collapsed = false;
        state.expandedHeight = nextH;
        options.onCollapseChange?.(false);
        rebuildSvg();
      }
    }
  });
  const endHandleDrag = (e) => {
    if (!dragState || dragState.pointerId !== e.pointerId) return;
    const wasTap = !dragState.moved;
    dragState = null;
    if (wasTap) {
      state.collapsed = !state.collapsed;
      options.onCollapseChange?.(state.collapsed);
      rebuildSvg();
    }
  };
  handleBtn.addEventListener('pointerup', endHandleDrag);
  handleBtn.addEventListener('pointercancel', endHandleDrag);

  // 捲動條拖曳
  let sbDrag = null;
  scrollTrack.addEventListener('pointerdown', (e) => {
    if (state.collapsed) return;
    e.preventDefault();
    e.stopPropagation();
    scrollTrack.setPointerCapture?.(e.pointerId);
    if (scrollAnimRaf) {
      cancelAnimationFrame(scrollAnimRaf);
      scrollAnimRaf = 0;
    }
    sbDrag = { pointerId: e.pointerId, startX: e.clientX, startScroll: scrollLeft };
  });
  scrollTrack.addEventListener('pointermove', (e) => {
    if (!sbDrag || sbDrag.pointerId !== e.pointerId) return;
    const maxS = getMaxScroll();
    if (maxS <= 0) return;
    const trackW = scrollTrack.clientWidth || 84;
    const thumbW = scrollThumb.clientWidth || 20;
    const scrollable = Math.max(1, trackW - thumbW);
    const dx = e.clientX - sbDrag.startX;
    scrollLeft = Math.max(0, Math.min(maxS, sbDrag.startScroll + (dx / scrollable) * maxS));
    applyScrollTransform();
  });
  const endSbDrag = (e) => {
    if (sbDrag?.pointerId === e.pointerId) sbDrag = null;
  };
  scrollTrack.addEventListener('pointerup', endSbDrag);
  scrollTrack.addEventListener('pointercancel', endSbDrag);

  // 琴鍵觸控彈奏試聽
  function midiAtPointer(e) {
    if (!currentLayout || state.collapsed) return null;
    const rect = viewport.getBoundingClientRect();
    const x = e.clientX - rect.left + scrollLeft;
    const y = e.clientY - rect.top;
    return keyAt(x, y, currentLayout);
  }
  function pressKey(midi) {
    synth?.noteOn(midi);
    pressedMidis.add(midi);
    styleKeyVisual(midi);
  }
  function releaseKey(midi) {
    const stillHeld = [...activePointers.values()].includes(midi);
    if (!stillHeld) {
      pressedMidis.delete(midi);
      styleKeyVisual(midi);
      synth?.noteOff(midi);
    }
  }
  viewport.addEventListener('pointerdown', (e) => {
    if (state.collapsed) return;
    viewport.setPointerCapture?.(e.pointerId);
    const midi = midiAtPointer(e);
    if (midi !== null) {
      activePointers.set(e.pointerId, midi);
      pressKey(midi);
    }
  });
  viewport.addEventListener('pointermove', (e) => {
    if (!activePointers.has(e.pointerId)) return;
    const prev = activePointers.get(e.pointerId);
    const next = midiAtPointer(e);
    if (prev === next) return;
    if (next !== null) {
      activePointers.set(e.pointerId, next);
      pressKey(next);
    } else {
      activePointers.delete(e.pointerId);
    }
    releaseKey(prev);
  });
  const endKeyPointer = (e) => {
    const prev = activePointers.get(e.pointerId);
    if (prev !== undefined) {
      activePointers.delete(e.pointerId);
      releaseKey(prev);
    }
  };
  viewport.addEventListener('pointerup', endKeyPointer);
  viewport.addEventListener('pointercancel', endKeyPointer);

  // 監聽容器寬度變化
  let ro = null;
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => {
      const nextW = panel.clientWidth;
      if (nextW > 0 && Math.abs(nextW - containerWidth) > 2) {
        rebuildSvg();
      }
    });
    ro.observe(panel);
  }

  // 初次繪製
  requestAnimationFrame(() => rebuildSvg());
  rebuildSvg();

  return {
    /**
     * 更新即時音高與亮鍵目標音，並在目標離開中央區時平滑捲動。
     * @param {{ targetMidi?: number | null, sungMidi?: number | null }} vals
     */
    setValues({ targetMidi, sungMidi }) {
      if (targetMidi !== undefined && targetMidi !== activeTargetMidi) {
        const prev = activeTargetMidi;
        state.targetMidi = targetMidi;
        activeTargetMidi = targetMidi;
        if (prev !== null) styleKeyVisual(prev);
        if (targetMidi !== null) styleKeyVisual(targetMidi);

        const focus = targetMidi ?? (sungMidi !== null && sungMidi !== undefined ? Math.round(sungMidi) : null);
        if (focus !== null && !sbDrag && containerWidth > 0) {
          const cx = findKeyCenter(focus);
          if (cx !== null) {
            const safeL = scrollLeft + containerWidth * 0.2;
            const safeR = scrollLeft + containerWidth * 0.8;
            if (cx < safeL || cx > safeR) {
              smoothScrollTo(cx - containerWidth / 2);
            }
          }
        }
      }
      if (sungMidi !== undefined) {
        state.sungMidi = sungMidi;
        updateNeedleVisual();
        if (state.targetMidi === null && sungMidi !== null && !sbDrag && containerWidth > 0) {
          const cx = findKeyCenter(Math.round(sungMidi));
          if (cx !== null) {
            const safeL = scrollLeft + containerWidth * 0.15;
            const safeR = scrollLeft + containerWidth * 0.85;
            if (cx < safeL || cx > safeR) {
              smoothScrollTo(cx - containerWidth / 2);
            }
          }
        }
      }
    },

    /** 更新顏色、C 標籤、收合狀態或圖例文字 */
    setOptions(patch) {
      let needRebuild = false;
      if (patch.needleColor && patch.needleColor !== state.needleColor) {
        state.needleColor = patch.needleColor;
        needRebuild = true;
      }
      if (patch.litColor && patch.litColor !== state.litColor) {
        state.litColor = patch.litColor;
        needRebuild = true;
      }
      if (patch.showCLabels !== undefined && Boolean(patch.showCLabels) !== state.showCLabels) {
        state.showCLabels = Boolean(patch.showCLabels);
        needRebuild = true;
      }
      if (patch.collapsed !== undefined && Boolean(patch.collapsed) !== state.collapsed) {
        state.collapsed = Boolean(patch.collapsed);
        needRebuild = true;
      }
      if (patch.legendText !== undefined) {
        state.legendText = patch.legendText;
        legendSpan.textContent = patch.legendText;
      }
      if (needRebuild) rebuildSvg();
    },

    resize() {
      rebuildSvg();
    },

    dispose() {
      if (scrollAnimRaf) cancelAnimationFrame(scrollAnimRaf);
      if (ro) ro.disconnect();
      unbindGestureUnlock();
      synth?.dispose();
    },
  };
}

/**
 * 建立伴奏琴（對音鋼琴 v2）元件：
 * - 依 korg preset 比例繪製
 * - 直拿雙排（下排＋琴身面板＋上排）、橫拿單排（左側八度＋鋼琴聲燈號欄）
 * - 支援 ◀ ▶ 整組 ±12 八度切換（不會隨音高自動捲動）
 * - 支援鋼琴聲開關燈號（#5cda9a）與 AdditivePiano 觸鍵發聲
 * - 支援上下拖曳調整比例／拖到底收合成細線（仍顯示亮鍵與定位線）
 *
 * @param {HTMLElement} mountEl
 * @param {{
 *   rangeName?: string,
 *   myRange?: { low: number, high: number, raw?: [number, number] } | null,
 *   octaveShift?: number,
 *   pianoSoundEnabled?: boolean,
 *   needleColor?: string,
 *   litColor?: string,
 *   showCLabels?: boolean,
 *   collapsed?: boolean,
 *   expandedHeight?: number,
 *   defaultHeight?: number,
 *   maxHeight?: number,
 *   isLandscape?: boolean,
 *   onOctaveChange?: (nextShift: number) => void,
 *   onSoundToggle?: (enabled: boolean) => void,
 *   onAudibleKeyPress?: (midi: number) => void,
 *   onDrawerChange?: (info: { collapsed: boolean, height: number }) => void,
 *   onDrawerDragLive?: (info: { collapsed: boolean, height: number }) => void
 * }} [options]
 */
/** 檢查歌曲音域物件是否有效 */
function isValidSongRange(songRange) {
  return Boolean(songRange && Number.isFinite(songRange.low) && Number.isFinite(songRange.high));
}

/** 計算寬版直向歌曲模式的基準錨點 C（或最低音 A0）與每排白鍵數／是否單排可容納 */
function computeWideSongAnchor(songRange, availW) {
  const low = Math.round(songRange.low);
  const high = Math.max(low, Math.round(songRange.high));
  const rawBaseC = low - (((low % 12) + 12) % 12);
  const baseC = Math.max(FULL_PIANO_LOW_MIDI, rawBaseC);
  const endWhite = snapUpToWhite(Math.max(baseC, high));
  const neededWhites = Math.max(1, countWhiteKeys(baseC, endWhite));
  const perRow = Math.max(8, Math.floor(availW / 42));
  return { baseC, neededWhites, perRow, fits: neededWhites <= perRow };
}

/** 依基準起點、每排白鍵數與八度偏移計算單排起迄 MIDI 與按鈕可用狀態（夾緊於 A0..C8） */
function computeWideSongRowSpec(baseStartMidi, perRow, shiftOctaves) {
  let lowMidi = baseStartMidi + shiftOctaves * 12;
  while (lowMidi < FULL_PIANO_LOW_MIDI) lowMidi += 12;
  let highMidi = nthWhiteFrom(lowMidi, perRow - 1);
  while (highMidi > FULL_PIANO_HIGH_MIDI && lowMidi - 12 >= FULL_PIANO_LOW_MIDI) {
    lowMidi -= 12;
    highMidi = nthWhiteFrom(lowMidi, perRow - 1);
  }
  return {
    lowMidi,
    highMidi,
    label: `${noteName(lowMidi)}–${noteName(highMidi)}`,
    canShiftDown: lowMidi - 12 >= FULL_PIANO_LOW_MIDI,
    canShiftUp: highMidi + 12 <= FULL_PIANO_HIGH_MIDI,
  };
}

/** 計算寬版直向歌曲模式的雙排鍵盤規格 */
function computeWideSongSpec(songRange, availW, lowerShift, upperShift) {
  const { baseC, perRow, fits } = computeWideSongAnchor(songRange, availW);
  const lowerBase = baseC;
  const lowerBaseEnd = nthWhiteFrom(lowerBase, perRow - 1);
  const upperBase = fits ? lowerBase : upperRowStartAfter(lowerBaseEnd);
  return {
    perRow,
    fits,
    baseC,
    lower: computeWideSongRowSpec(lowerBase, perRow, lowerShift),
    upper: computeWideSongRowSpec(upperBase, perRow, upperShift),
  };
}

export function createAccompanimentPiano(mountEl, options = {}) {
  let state = {
    rangeName: options.rangeName || '完整 C2–C6',
    myRange: options.myRange ?? null,
    octaveShift: options.octaveShift ?? 0,
    pianoSoundEnabled: options.pianoSoundEnabled !== undefined ? Boolean(options.pianoSoundEnabled) : true,
    needleColor: options.needleColor || '#facc15',
    litColor: options.litColor || '#34a853',
    showCLabels: options.showCLabels !== undefined ? Boolean(options.showCLabels) : true,
    collapsed: Boolean(options.collapsed),
    isLandscape: Boolean(options.isLandscape),
    compactStrip: Boolean(options.compactStrip ?? options.compactPortrait),
    // 好彈鍵盤（白鍵較寬：直拿每排 8 鍵約 46px、橫拿約 54px）；直拿／橫拿各自記住
    playModePortrait: Boolean(options.playModePortrait),
    playModeLandscape: Boolean(options.playModeLandscape),
    rangeHint: options.rangeHint ?? null,
    defaultHeight: options.defaultHeight || (options.isLandscape ? 118 : 264),
    maxHeight: options.maxHeight || (options.isLandscape ? 180 : 380),
    savedHeight: options.expandedHeight ?? null,
    songRange: isValidSongRange(options.songRange)
      ? { low: options.songRange.low, high: options.songRange.high }
      : null,
    lowerShift: 0,
    upperShift: 0,
    targetMidi: null,
    sungMidi: null,
  };

  const synth = new KeySynth();
  const unbindGestureUnlock = bindFirstGestureUnlock(synth);
  const root = document.createElement('div');
  root.className = 'piano-wrap accom-piano-wrap';

  // 上方拉桿
  const handleBtn = document.createElement('button');
  handleBtn.type = 'button';
  handleBtn.className = 'accom-handle';
  const lineL = document.createElement('span');
  lineL.className = 'accom-handle-line';
  const pill = document.createElement('span');
  pill.className = 'accom-handle-pill';
  const handleHint = document.createElement('span');
  handleHint.className = 'accom-handle-text';
  const lineR = document.createElement('span');
  lineR.className = 'accom-handle-line';
  handleBtn.append(lineL, pill, handleHint, lineR);

  const body = document.createElement('div');
  body.className = 'accom-body';

  root.append(handleBtn, body);
  mountEl.innerHTML = '';
  mountEl.appendChild(root);

  let rowControllers = []; // [{ layout, keyNodes, needleGroup, needleNodes, svg }]
  const pressedMidis = new Set();
  const activePointers = new Map(); // pointerId -> { rowCtrl, midi }
  let containerWidth = 350;
  let noteReadoutEl = null;
  let noteReadoutText = '';
  let noteReadoutTimer = null;

  function setNoteReadout(text) {
    noteReadoutText = text;
    if (noteReadoutEl) {
      noteReadoutEl.textContent = text;
      noteReadoutEl.classList.toggle('is-active', Boolean(text));
    }
  }

  function isCompactLandscape() {
    return state.compactStrip && state.isLandscape;
  }

  function isTallLandscape() {
    return state.isLandscape && window.innerHeight > 500;
  }

  function isPlayMode() {
    return state.isLandscape ? state.playModeLandscape : state.playModePortrait;
  }

  function isGbPlayMode() {
    return state.compactStrip && state.isLandscape && isPlayMode();
  }

  function isWidePortraitSongMode() {
    return (
      !state.compactStrip &&
      !state.isLandscape &&
      isValidSongRange(state.songRange) &&
      containerWidth > 600
    );
  }

  function getCompactLandscapeWhites(widthPx) {
    const w = Math.max(200, widthPx);
    const tall = isTallLandscape();
    const maxWhites = tall ? 30 : 21;
    // 錄音頁橫拿好彈鍵盤（GB 模式）：固定以約 65px 寬度計算白鍵數，最少 8 鍵
    if (isPlayMode()) return Math.max(8, Math.round(w / 65));
    return Math.max(14, Math.min(maxWhites, Math.round(w / (tall ? 52 : 44))));
  }

  function getCompactPortraitPerRowWhites() {
    if (!state.compactStrip || state.isLandscape) return undefined;
    if (containerWidth > 600) {
      if (isPlayMode()) return Math.max(7, Math.round(containerWidth / 64));
      const base = computeAccompanimentRange({
        rangeName: state.rangeName,
        myRange: state.myRange,
        octaveShift: state.octaveShift,
      });
      return Math.max(base.perRowWhites, Math.round(containerWidth / 56));
    }
    return isPlayMode() ? 7 : undefined;
  }

  function getRangeSpec() {
    const customLandscapeWhites = isCompactLandscape()
      ? getCompactLandscapeWhites(containerWidth)
      : undefined;
    return computeAccompanimentRange({
      rangeName: state.rangeName,
      myRange: state.myRange,
      octaveShift: state.octaveShift,
      landscapeWhites: customLandscapeWhites,
      perRowWhites: getCompactPortraitPerRowWhites(),
      centerLandscape: state.compactStrip,
      centerPortrait: state.compactStrip && isPlayMode(),
    });
  }

  function updateHandleText() {
    handleBtn.style.display = state.compactStrip ? 'none' : '';
    const c = state.collapsed;
    pill.classList.toggle('is-collapsed', c);
    handleHint.textContent = c ? '往上拉展開鋼琴' : '拖曳調整上下比例・往下拉到底收合';
    handleBtn.setAttribute(
      'aria-label',
      c ? '鋼琴拉桿：往上拉展開鋼琴' : '鋼琴拉桿：拖曳調整上下比例・往下拉到底收合',
    );
    handleBtn.title = handleHint.textContent;
  }

  function styleRowKey(ctrl, midi) {
    const entry = ctrl.keyNodes.get(midi);
    if (!entry) return;
    const isTarget = state.targetMidi === midi;
    const isPressed = pressedMidis.has(midi);
    const lit = state.litColor;
    const litShadow = shadeHex(lit, -0.32);
    const litDark = shadeHex(lit, -0.2);

    if (entry.type === 'white') {
      const fill = isTarget && isPressed ? litDark : isTarget ? lit : isPressed ? '#d4d2ca' : '#f2f1ed';
      const shadow = isTarget && isPressed ? shadeHex(lit, -0.42) : isTarget ? litShadow : '#d6d4cc';
      entry.body.setAttribute('fill', fill);
      if (entry.shadow) entry.shadow.setAttribute('fill', shadow);
      if (entry.label) {
        entry.label.setAttribute(
          'fill',
          isTarget
            ? (isLightHex(lit) ? '#1d2433' : '#ffffff')
            : entry.isC4
              ? '#1d4ed8'
              : entry.isLeftmostNonC
                ? '#b45309'
                : '#5f6470',
        );
      }
    } else {
      const bodyFill = isTarget && isPressed ? litDark : isTarget ? lit : isPressed ? '#2b313d' : '#1b1e25';
      const topFill = isTarget && isPressed ? lit : isTarget ? shadeHex(lit, 0.28) : isPressed ? '#3f4654' : '#363b47';
      const bevelFill = isTarget ? litShadow : '#0f1117';
      entry.body.setAttribute('fill', bodyFill);
      if (entry.top) entry.top.setAttribute('fill', topFill);
      if (entry.bevel) entry.bevel.setAttribute('fill', bevelFill);
    }
  }

  function updateAllNeedles() {
    for (const ctrl of rowControllers) {
      const x =
        state.sungMidi !== null && state.sungMidi !== undefined && Number.isFinite(state.sungMidi)
          ? needleXForMidi(state.sungMidi, ctrl.layout)
          : null;
      if (x === null) {
        ctrl.needleGroup.style.display = 'none';
        continue;
      }
      ctrl.needleGroup.style.display = '';
      const h = ctrl.svgH;
      ctrl.needleNodes.outerLine.setAttribute('x1', x);
      ctrl.needleNodes.outerLine.setAttribute('x2', x);
      ctrl.needleNodes.outerLine.setAttribute('y2', h);
      ctrl.needleNodes.innerLine.setAttribute('x1', x);
      ctrl.needleNodes.innerLine.setAttribute('x2', x);
      ctrl.needleNodes.innerLine.setAttribute('y2', h);

      if (state.collapsed) {
        ctrl.needleNodes.outerPoly.style.display = 'none';
        ctrl.needleNodes.innerPoly.style.display = 'none';
      } else {
        ctrl.needleNodes.outerPoly.style.display = '';
        ctrl.needleNodes.innerPoly.style.display = '';
        ctrl.needleNodes.outerPoly.setAttribute('points', `${x - 5},0 ${x + 5},0 ${x},7`);
        ctrl.needleNodes.innerPoly.setAttribute('points', `${x - 5},0 ${x + 5},0 ${x},7`);
      }
    }
  }

  function releaseAllPressedKeys() {
    for (const m of [...pressedMidis]) {
      pressedMidis.delete(m);
      synth.noteOff(m);
    }
    activePointers.clear();
    clearTimeout(noteReadoutTimer);
    noteReadoutTimer = null;
    setNoteReadout('');
  }

  function pressMidi(midi) {
    const isNewPress = !pressedMidis.has(midi);
    if (isNewPress && state.pianoSoundEnabled) {
      synth.noteOn(midi);
    }
    clearTimeout(noteReadoutTimer);
    noteReadoutTimer = null;
    setNoteReadout(noteName(midi));
    if (isNewPress) {
      pressedMidis.add(midi);
      for (const ctrl of rowControllers) styleRowKey(ctrl, midi);
      if (state.pianoSoundEnabled) {
        options.onAudibleKeyPress?.(midi);
      }
    }
  }

  function releaseMidi(midi) {
    for (const info of activePointers.values()) {
      if (info.midi === midi) return;
    }
    if (pressedMidis.has(midi)) {
      pressedMidis.delete(midi);
      for (const ctrl of rowControllers) styleRowKey(ctrl, midi);
      synth.noteOff(midi);
    }
    if (pressedMidis.size === 0) {
      clearTimeout(noteReadoutTimer);
      noteReadoutTimer = setTimeout(() => {
        noteReadoutTimer = null;
        if (pressedMidis.size === 0) setNoteReadout('');
      }, 600);
    } else {
      const remaining = [...pressedMidis];
      setNoteReadout(noteName(remaining[remaining.length - 1]));
    }
  }

  function buildRowSvg({
    lowMidi,
    highMidi,
    W,
    height,
    collapsed,
    ariaLabel,
    enhancedHit = false,
    maxLabelFont = 10,
    blackWidth,
    blackLenPx,
    blackHitScale,
  }) {
    const layout = layoutKeyboard({
      lowMidi,
      highMidi,
      W,
      preset: 'korg',
      height: collapsed ? 14 : height,
      fillHeight: true,
      // 錄音頁伴奏琴：白鍵間留 2px 黑線比較好分辨；好彈鍵盤黑鍵加寬（GB 模式為 0.57，其餘 0.62）
      gapPx: !collapsed && state.compactStrip ? 2 : undefined,
      blackWidth:
        !collapsed && Number.isFinite(blackWidth)
          ? blackWidth
          : !collapsed && state.compactStrip && isPlayMode()
            ? 0.62
            : undefined,
      blackLenPx: !collapsed ? blackLenPx : undefined,
    });
    const svgH = collapsed ? 18 : layout.whiteLen;
    const svg = svgEl('svg', {
      class: 'accom-kbd-svg',
      width: layout.totalWidth,
      height: svgH,
      viewBox: `0 0 ${layout.totalWidth} ${svgH}`,
      role: 'img',
      'aria-label': ariaLabel,
    });

    const keyNodes = new Map();
    const whiteRadius = collapsed ? 1.5 : 3.5;
    const blackRadius = collapsed ? 1 : 2.5;
    const keysGroup = collapsed ? svgEl('g', { transform: 'translate(0 2)' }) : svg;
    if (collapsed) {
      svg.appendChild(svgEl('rect', { x: 0, y: 0, width: layout.totalWidth, height: svgH, fill: '#141820' }));
      svg.appendChild(keysGroup);
    }

    const showLabels = !collapsed && layout.whiteLen >= 42;
    const whitesLen = layout.whites.length;

    for (let i = 0; i < whitesLen; i++) {
      const wk = layout.whites[i];
      const g = svgEl('g');
      const bodyNode = svgEl('path', {
        d: bottomRoundedRectPath(wk.x, 0, wk.w, wk.len, whiteRadius),
        fill: '#f2f1ed',
      });
      g.appendChild(bodyNode);

      let shadow = null;
      if (!collapsed) {
        const shadowH = Math.max(1.5, wk.len * 0.042);
        shadow = svgEl('rect', {
          x: wk.x + 0.5,
          y: Math.max(0, wk.len - shadowH),
          width: Math.max(0, wk.w - 1),
          height: shadowH,
          rx: whiteRadius * 0.6,
          fill: '#d6d4cc',
        });
        g.appendChild(shadow);
      }

      const isC = ((wk.midi % 12) + 12) % 12 === 0;
      const isC4 = wk.midi === 60;
      const isLeftmostNonC = i === 0 && !isC;
      let label = null;
      if (showLabels && ((state.showCLabels && isC) || isLeftmostNonC)) {
        const shadowH = Math.max(1.5, wk.len * 0.042);
        label = svgEl('text', {
          x: wk.x + wk.w / 2,
          y: wk.len - shadowH - 5,
          'text-anchor': 'middle',
          'font-size': Math.min(maxLabelFont, Math.max(8, W * (enhancedHit ? 0.28 : 0.3))),
          'font-weight': '700',
          fill: isC4 ? '#1d4ed8' : isLeftmostNonC ? '#b45309' : '#5f6470',
          'pointer-events': 'none',
          'font-family': '-apple-system, "PingFang TC", "Noto Sans TC", sans-serif',
        });
        label.textContent = noteName(wk.midi);
        g.appendChild(label);
      }

      keysGroup.appendChild(g);
      keyNodes.set(wk.midi, { type: 'white', body: bodyNode, shadow, label, isC4, isLeftmostNonC });
    }

    for (const bk of layout.blacks) {
      if (bk.len <= 0) continue;
      const g = svgEl('g');
      const bodyNode = svgEl('path', {
        d: bottomRoundedRectPath(bk.x, 0, bk.w, bk.len, blackRadius),
        fill: '#1b1e25',
      });
      g.appendChild(bodyNode);

      let top = null;
      let bevel = null;
      if (!collapsed) {
        const hw = bk.topW || bk.w * 0.86;
        const hx = bk.x + (bk.w - hw) / 2;
        const hh = bk.len * 0.82;
        const bh = Math.max(2, bk.len * 0.12);
        top = svgEl('rect', {
          x: hx,
          y: 0,
          width: hw,
          height: hh,
          rx: 1.5,
          fill: '#363b47',
        });
        bevel = svgEl('path', {
          d: bottomRoundedRectPath(bk.x + 1, Math.max(0, bk.len - bh), Math.max(0, bk.w - 2), bh, blackRadius * 0.7),
          fill: '#0f1117',
          opacity: 0.75,
        });
        g.append(top, bevel);
      }
      keysGroup.appendChild(g);
      keyNodes.set(bk.midi, { type: 'black', body: bodyNode, top, bevel });
    }

    const needleGroup = svgEl('g', { 'pointer-events': 'none' });
    const outerLine = svgEl('line', {
      x1: 0, y1: 0, x2: 0, y2: svgH,
      stroke: '#ffffff', 'stroke-width': 5,
    });
    const outerPoly = svgEl('polygon', {
      points: '0,0 0,0 0,0',
      fill: '#ffffff', stroke: '#ffffff', 'stroke-width': 2, 'stroke-linejoin': 'round',
    });
    const innerLine = svgEl('line', {
      x1: 0, y1: 0, x2: 0, y2: svgH,
      stroke: state.needleColor, 'stroke-width': 3,
    });
    const innerPoly = svgEl('polygon', {
      points: '0,0 0,0 0,0',
      fill: state.needleColor,
    });
    needleGroup.append(outerLine, outerPoly, innerLine, innerPoly);
    svg.appendChild(needleGroup);

    const ctrl = {
      layout,
      keyNodes,
      needleGroup,
      needleNodes: { outerLine, outerPoly, innerLine, innerPoly },
      svg,
      svgH,
    };
    for (const m of keyNodes.keys()) styleRowKey(ctrl, m);

    if (!collapsed) {
      const pointerCoords = (e) => {
        const rect = svg.getBoundingClientRect();
        const scaleX = rect.width > 0 ? layout.totalWidth / rect.width : 1;
        const scaleY = rect.height > 0 ? svgH / rect.height : 1;
        return {
          x: (e.clientX - rect.left) * scaleX,
          y: (e.clientY - rect.top) * scaleY,
          scaleX,
          scaleY,
        };
      };
      const hitOpts = enhancedHit
        ? Number.isFinite(blackHitScale)
          ? { enhanced: true, blackHitScale }
          : { enhanced: true }
        : undefined;
      svg.style.touchAction = 'none';
      svg.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        svg.setPointerCapture?.(e.pointerId);
        const { x, y } = pointerCoords(e);
        const midi = keyAt(x, y, layout, hitOpts);
        if (midi !== null) {
          activePointers.set(e.pointerId, { ctrl, midi });
          pressMidi(midi);
        }
      });
      svg.addEventListener('pointermove', (e) => {
        const cur = activePointers.get(e.pointerId);
        if (!cur || cur.ctrl !== ctrl) return;
        const { x, y, scaleX, scaleY } = pointerCoords(e);
        const nextMidi = keyAt(x, y, layout, hitOpts);
        if (nextMidi === cur.midi) return;
        if (
          enhancedHit &&
          nextMidi !== null &&
          shouldKeepCurrentKey(x, y, cur.midi, nextMidi, layout, 4 * scaleX, 4 * scaleY, hitOpts)
        ) {
          return;
        }
        const prevMidi = cur.midi;
        if (nextMidi !== null) {
          cur.midi = nextMidi;
          pressMidi(nextMidi);
        } else {
          activePointers.delete(e.pointerId);
        }
        releaseMidi(prevMidi);
      });
      const endPtr = (e) => {
        const cur = activePointers.get(e.pointerId);
        if (!cur || cur.ctrl !== ctrl) return;
        activePointers.delete(e.pointerId);
        releaseMidi(cur.midi);
      };
      svg.addEventListener('pointerup', endPtr);
      svg.addEventListener('pointercancel', endPtr);
    }

    return ctrl;
  }

  function makeOctaveButtons(spec) {
    const downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'accom-oct-btn';
    downBtn.setAttribute('aria-label', '鍵盤往低移一個八度');
    downBtn.textContent = '◀';
    downBtn.disabled = !spec.canShiftDown;
    downBtn.addEventListener('click', () => {
      if (!spec.canShiftDown) return;
      state.octaveShift -= 1;
      options.onOctaveChange?.(state.octaveShift);
      rebuild();
    });

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'accom-oct-btn';
    upBtn.setAttribute('aria-label', '鍵盤往高移一個八度');
    upBtn.textContent = '▶';
    upBtn.disabled = !spec.canShiftUp;
    upBtn.addEventListener('click', () => {
      if (!spec.canShiftUp) return;
      state.octaveShift += 1;
      options.onOctaveChange?.(state.octaveShift);
      rebuild();
    });

    return { downBtn, upBtn };
  }

  /** 建立寬版直向歌曲模式的單排移八度控制條 */
  function makeRowOctaveBar(prefix, rowSpec, onShift) {
    const bar = document.createElement('div');
    bar.className = 'accom-row-bar';

    const downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'accom-oct-btn accom-row-oct-btn';
    downBtn.setAttribute('aria-label', `${prefix}往低移一個八度`);
    downBtn.textContent = '◀';
    downBtn.disabled = !rowSpec.canShiftDown;
    downBtn.addEventListener('click', () => {
      if (!rowSpec.canShiftDown) return;
      onShift(-1);
      rebuild();
    });

    const label = document.createElement('span');
    label.className = 'accom-row-bar-label';
    label.textContent = `${prefix} ${rowSpec.label}`;

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'accom-oct-btn accom-row-oct-btn';
    upBtn.setAttribute('aria-label', `${prefix}往高移一個八度`);
    upBtn.textContent = '▶';
    upBtn.disabled = !rowSpec.canShiftUp;
    upBtn.addEventListener('click', () => {
      if (!rowSpec.canShiftUp) return;
      onShift(1);
      rebuild();
    });

    bar.append(downBtn, label, upBtn);
    return bar;
  }

  function makeSoundBtn() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `accom-sound-btn ${state.pianoSoundEnabled ? 'is-on' : ''}`;
    btn.setAttribute('aria-pressed', String(state.pianoSoundEnabled));
    btn.setAttribute('aria-label', `鋼琴聲（${state.pianoSoundEnabled ? '開' : '關'}）`);
    btn.title = '鋼琴聲';
    btn.innerHTML = '<span class="accom-sound-led"></span>';
    btn.addEventListener('click', () => {
      state.pianoSoundEnabled = !state.pianoSoundEnabled;
      btn.classList.toggle('is-on', state.pianoSoundEnabled);
      btn.setAttribute('aria-pressed', String(state.pianoSoundEnabled));
      btn.setAttribute('aria-label', `鋼琴聲（${state.pianoSoundEnabled ? '開' : '關'}）`);
      options.onSoundToggle?.(state.pianoSoundEnabled);
    });
    return btn;
  }

  let modeTipTimer = null;
  function showModeTip(text) {
    let tip = root.querySelector('.accom-mode-tip');
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'accom-mode-tip';
      tip.setAttribute('role', 'status');
      root.appendChild(tip);
    }
    tip.textContent = text;
    tip.classList.add('is-show');
    clearTimeout(modeTipTimer);
    modeTipTimer = setTimeout(() => tip.classList.remove('is-show'), 1400);
  }

  function formatShiftText() {
    return `移 ${state.octaveShift > 0 ? '+' : ''}${state.octaveShift} 八度`;
  }

  /** 建立藍條中央的音域提示標籤（按鈕或純標籤），若為 null 則回退為預設文字 */
  function makeRangeHintEl(fallbackText) {
    const hint = state.rangeHint;
    if (hint === 'measure' || hint === 'use-mine') {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'accom-range-chip is-action';
      chip.textContent = hint === 'measure' ? '測音域 ›' : '用我的音域 ›';
      chip.addEventListener('click', () => {
        options.onRangeHintClick?.(hint);
      });
      return chip;
    }
    if (hint === 'mine') {
      if (state.octaveShift !== 0) {
        const span = document.createElement('span');
        span.className = 'accom-port-title';
        span.textContent = formatShiftText();
        return span;
      }
      const chip = document.createElement('span');
      chip.className = 'accom-range-chip is-mine';
      chip.textContent = '我的音域';
      return chip;
    }
    const span = document.createElement('span');
    span.className = 'accom-port-title';
    span.textContent = fallbackText;
    return span;
  }

  function makeModeBtn() {
    const on = isPlayMode();
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `accom-sound-btn accom-mode-btn ${on ? 'is-on' : ''}`;
    btn.setAttribute('aria-pressed', String(on));
    btn.setAttribute('aria-label', on ? '目前是好彈鍵盤，按一下換成對音鍵盤' : '目前是對音鍵盤，按一下換成好彈鍵盤');
    btn.title = on ? '好彈鍵盤' : '對音鍵盤';
    btn.innerHTML = '<span class="accom-sound-led"></span>';
    btn.addEventListener('click', () => {
      const next = !isPlayMode();
      if (state.isLandscape) state.playModeLandscape = next;
      else state.playModePortrait = next;
      options.onPlayModeChange?.({ isLandscape: state.isLandscape, playMode: next });
      releaseAllPressedKeys();
      rebuild();
      showModeTip(next ? '好彈鍵盤' : '對音鍵盤');
    });
    return btn;
  }

  function prewarmVisibleKeys() {
    const midis = [];
    for (const c of rowControllers) {
      for (const m of c.keyNodes.keys()) midis.push(m);
    }
    // 中央 C（C4 = 60）上下各 2 個八度（C2 = 36 .. C6 = 84）
    for (let m = 36; m <= 84; m++) midis.push(m);
    synth.prewarm(midis);
  }

  function rebuild() {
    rebuildLayout();
    prewarmVisibleKeys();
  }

  function rebuildLayout() {
    containerWidth = root.clientWidth || mountEl.clientWidth || (state.isLandscape ? 804 : 350);
    updateHandleText();
    rowControllers = [];
    noteReadoutEl = null;
    body.innerHTML = '';

    const isCompact = state.compactStrip;
    const isCompactLand = isCompact && state.isLandscape;
    const isCompactPort = isCompact && !state.isLandscape;
    const isWidePortSong = isWidePortraitSongMode();
    const wideAvailW = Math.max(220, containerWidth - 20);
    const wideSpec = isWidePortSong
      ? computeWideSongSpec(state.songRange, wideAvailW, state.lowerShift, state.upperShift)
      : null;
    const spec = isWidePortSong ? null : getRangeSpec();

    if (state.collapsed) {
      body.className = isCompact ? 'accom-body is-collapsed is-compact' : 'accom-body is-collapsed';
      const range = state.isLandscape
        ? spec.landscape
        : isWidePortSong
          ? wideSpec.lower
          : spec.portrait;
      const whiteCount = state.isLandscape
        ? spec.landscapeWhites
        : isWidePortSong
          ? wideSpec.perRow
          : spec.perRowWhites * 2;
      const W = Math.max(8, containerWidth / Math.max(1, whiteCount));
      const ctrl = buildRowSvg({
        lowMidi: range.lowMidi,
        highMidi: range.highMidi,
        W,
        height: 14,
        collapsed: true,
        ariaLabel: '對音鋼琴（已收合），往上拉可展開',
      });
      rowControllers.push(ctrl);
      const miniWrap = document.createElement('div');
      miniWrap.className = isCompact ? 'accom-mini-strip is-compact' : 'accom-mini-strip';
      if (isCompact) {
        const grip = document.createElement('span');
        grip.className = 'accom-strip-grip';
        grip.setAttribute('aria-hidden', 'true');
        miniWrap.appendChild(grip);
        miniWrap.setAttribute('aria-label', '鋼琴拉桿：往上拉或點擊展開鋼琴');
        bindStripDrag(miniWrap);
      }
      miniWrap.appendChild(ctrl.svg);
      body.appendChild(miniWrap);
      updateAllNeedles();
      return;
    }

    const totalH = clampPianoHeight(state.savedHeight ?? state.defaultHeight, state.maxHeight);

    if (state.isLandscape) {
      if (isCompactLand) {
        const gbPlay = isGbPlayMode();
        const tall = isTallLandscape();
        body.className = 'accom-body is-landscape is-compact';

        const header = document.createElement('div');
        header.className =
          gbPlay && tall
            ? 'accom-port-header is-compact is-land-strip is-gb-play'
            : 'accom-port-header is-compact is-land-strip';
        const grip = document.createElement('span');
        grip.className = 'accom-strip-grip';
        grip.setAttribute('aria-hidden', 'true');

        const { downBtn, upBtn } = makeOctaveButtons(spec);
        const rangeSpan = document.createElement('span');
        rangeSpan.className = 'accom-range-text';
        rangeSpan.textContent = spec.landscape.label;

        const subEl = makeRangeHintEl(state.octaveShift === 0 ? '音域置中' : formatShiftText());

        const soundBtn = makeSoundBtn();

        noteReadoutEl = document.createElement('span');
        noteReadoutEl.className = `accom-note-readout${noteReadoutText ? ' is-active' : ''}`;
        noteReadoutEl.textContent = noteReadoutText;
        noteReadoutEl.setAttribute('aria-live', 'polite');

        const centerWrap = document.createElement('div');
        centerWrap.className = 'accom-strip-center';
        centerWrap.append(makeModeBtn(), rangeSpan, subEl, soundBtn, noteReadoutEl);
        header.append(grip, downBtn, centerWrap, upBtn);
        bindStripDrag(header);

        const keysAvailW = Math.max(200, containerWidth);
        const W = keysAvailW / spec.landscapeWhites;
        const stripH = gbPlay && tall ? 44 : 28;
        const bevelTop = 3;
        let keyH = Math.max(44, totalH - stripH - bevelTop);
        let blackWidthOpt;
        let blackLenPxOpt;
        if (gbPlay) {
          // GarageBand 尺寸：白鍵全長 4.8×W，黑鍵寬 0.57×W、長 0.61×L
          // 依 maxHeight 計算最大可視高度 fullVisible 與上緣 anchorTop；拖短時黑白鍵依相同比例同步縮放
          const fullL = 4.8 * W;
          const maxKeyH = Math.max(44, state.maxHeight - stripH - bevelTop);
          const fullVisible = tall ? fullL : Math.min(maxKeyH, 0.80 * fullL);
          const anchorTop = tall ? 0 : 0.80 * fullL - fullVisible;
          keyH = Math.min(keyH, fullVisible);
          blackWidthOpt = 0.57;
          const blackAtMax = Math.max(0, Math.min(fullVisible, 0.61 * fullL - anchorTop));
          const blackRatio = fullVisible > 0 ? blackAtMax / fullVisible : 0.61;
          blackLenPxOpt = keyH * blackRatio;   // 黑鍵長度隨鍵高（keyH）等比例縮放
        } else {
          // 對音模式橫拿：白鍵高度上限同樣鎖定 4.8×W，避免拖高後白鍵過長；黑鍵維持 korg 比例隨 keyH 等比縮放
          keyH = Math.min(keyH, 4.8 * W);
        }
        const ctrl = buildRowSvg({
          lowMidi: spec.landscape.lowMidi,
          highMidi: spec.landscape.highMidi,
          W,
          height: keyH,
          collapsed: false,
          ariaLabel: `鋼琴 ${spec.landscape.label}`,
          enhancedHit: true,
          maxLabelFont: 12,
          blackWidth: blackWidthOpt,
          blackLenPx: blackLenPxOpt,
          blackHitScale: gbPlay ? 1.0 : undefined,
        });
        rowControllers.push(ctrl);

        const frame = document.createElement('div');
        frame.className = 'accom-kbd-bevel';
        frame.appendChild(ctrl.svg);

        body.append(header, frame);
        updateAllNeedles();
        return;
      }

      body.className = 'accom-body is-landscape';
      const sideCol = document.createElement('div');
      sideCol.className = 'accom-land-side';

      const octRow = document.createElement('div');
      octRow.className = 'accom-oct-row';
      const { downBtn, upBtn } = makeOctaveButtons(spec);
      octRow.append(downBtn, upBtn);

      const rangeSpan = document.createElement('span');
      rangeSpan.className = 'accom-range-text';
      rangeSpan.textContent = spec.landscape.label;

      const subSpan = document.createElement('span');
      subSpan.className = 'accom-land-sub';
      subSpan.textContent =
        state.octaveShift === 0
          ? '從最低音開始'
          : `移 ${state.octaveShift > 0 ? '+' : ''}${state.octaveShift} 八度`;

      const soundBtn = makeSoundBtn();
      sideCol.append(octRow, rangeSpan, subSpan, soundBtn);

      const keysAvailW = Math.max(200, containerWidth - 92 - 18);
      const W = keysAvailW / spec.landscapeWhites;
      const keyH = Math.max(44, Math.min(totalH - 12, 3.1 * W));
      const ctrl = buildRowSvg({
        lowMidi: spec.landscape.lowMidi,
        highMidi: spec.landscape.highMidi,
        W,
        height: keyH,
        collapsed: false,
        ariaLabel: `鋼琴 ${spec.landscape.label}`,
      });
      rowControllers.push(ctrl);

      const frame = document.createElement('div');
      frame.className = 'accom-kbd-bevel';
      frame.appendChild(ctrl.svg);

      body.append(sideCol, frame);
      updateAllNeedles();
      return;
    }

    // 直拿雙排
    if (isWidePortSong) {
      body.className = 'accom-body is-portrait is-wide-song';

      const header = document.createElement('div');
      header.className = 'accom-port-header is-wide-song';
      const titleSpan = document.createElement('span');
      titleSpan.className = 'accom-port-title';
      titleSpan.textContent = '伴奏琴';
      const soundBtn = makeSoundBtn();
      header.append(titleSpan, soundBtn);

      const rowsStage = document.createElement('div');
      rowsStage.className = 'accom-port-stage is-wide-song';

      const W = wideAvailW / wideSpec.perRow;
      const naturalRowH = 3.1 * W;
      const availRowsH = Math.max(96, totalH - 42 - 30 - 16);
      const rowH = Math.max(46, Math.min(naturalRowH, Math.floor(availRowsH / 2)));

      const upperCtrl = buildRowSvg({
        lowMidi: wideSpec.upper.lowMidi,
        highMidi: wideSpec.upper.highMidi,
        W,
        height: rowH,
        collapsed: false,
        ariaLabel: `鋼琴 上排 ${wideSpec.upper.label}`,
      });
      const lowerCtrl = buildRowSvg({
        lowMidi: wideSpec.lower.lowMidi,
        highMidi: wideSpec.lower.highMidi,
        W,
        height: rowH,
        collapsed: false,
        ariaLabel: `鋼琴 下排 ${wideSpec.lower.label}`,
      });
      rowControllers.push(upperCtrl, lowerCtrl);

      const upperBar = makeRowOctaveBar('上排', wideSpec.upper, (delta) => {
        state.upperShift += delta;
      });
      const upperFrame = document.createElement('div');
      upperFrame.className = 'accom-kbd-bevel';
      upperFrame.appendChild(upperCtrl.svg);

      const lowerBar = makeRowOctaveBar('下排', wideSpec.lower, (delta) => {
        state.lowerShift += delta;
      });
      lowerBar.classList.add('is-lower');
      const lowerFrame = document.createElement('div');
      lowerFrame.className = 'accom-kbd-bevel';
      lowerFrame.appendChild(lowerCtrl.svg);

      const innerStack = document.createElement('div');
      innerStack.className = 'accom-port-stack';
      innerStack.style.width = `${upperCtrl.layout.totalWidth}px`;
      innerStack.append(upperBar, upperFrame, lowerBar, lowerFrame);

      rowsStage.appendChild(innerStack);
      body.append(header, rowsStage);
      updateAllNeedles();
      return;
    }

    body.className = isCompactPort ? 'accom-body is-portrait is-compact' : 'accom-body is-portrait';

    const header = document.createElement('div');
    const { downBtn, upBtn } = makeOctaveButtons(spec);
    const rangeText = document.createElement('span');
    rangeText.className = 'accom-range-text';
    rangeText.textContent = spec.portrait.label;
    const soundBtn = makeSoundBtn();

    if (isCompactPort) {
      header.className = 'accom-port-header is-compact';
      const grip = document.createElement('span');
      grip.className = 'accom-strip-grip';
      grip.setAttribute('aria-hidden', 'true');
      const centerWrap = document.createElement('div');
      centerWrap.className = 'accom-strip-center';
      centerWrap.append(makeModeBtn(), rangeText, makeRangeHintEl('伴奏琴'), soundBtn);
      header.append(grip, downBtn, centerWrap, upBtn);
      bindStripDrag(header);
    } else {
      header.className = 'accom-port-header';
      const titleSpan = document.createElement('span');
      titleSpan.className = 'accom-port-title';
      titleSpan.textContent = '伴奏琴';
      const octWrap = document.createElement('div');
      octWrap.className = 'accom-oct-row';
      rangeText.style.minWidth = '64px';
      octWrap.append(downBtn, rangeText, upBtn);
      header.append(octWrap, titleSpan, soundBtn);
    }

    const rowsStage = document.createElement('div');
    rowsStage.className = isCompactPort ? 'accom-port-stage is-compact' : 'accom-port-stage';

    let W;
    let rowH;
    if (isCompactPort) {
      const availW = Math.max(220, containerWidth - 8);
      W = availW / spec.perRowWhites;
      const availRowsH = Math.max(96, totalH - 34 - 6 - 10); // 兩排中間留 10px，避免誤按
      rowH = Math.max(46, Math.floor(availRowsH / 2));
    } else {
      const availW = Math.max(220, containerWidth - 20);
      W = Math.min(34, availW / spec.perRowWhites);
      const naturalRowH = 3.1 * W;
      const availRowsH = Math.max(96, totalH - 42 - 30 - 16);
      rowH = Math.max(46, Math.min(naturalRowH, Math.floor(availRowsH / 2)));
    }

    const upperCtrl = buildRowSvg({
      lowMidi: spec.portrait.upper.lowMidi,
      highMidi: spec.portrait.upper.highMidi,
      W,
      height: rowH,
      collapsed: false,
      ariaLabel: `鋼琴 ${spec.portrait.upper.label}`,
    });
    const lowerCtrl = buildRowSvg({
      lowMidi: spec.portrait.lower.lowMidi,
      highMidi: spec.portrait.lower.highMidi,
      W,
      height: rowH,
      collapsed: false,
      ariaLabel: `鋼琴 ${spec.portrait.lower.label}`,
    });
    rowControllers.push(upperCtrl, lowerCtrl);

    const upperFrame = document.createElement('div');
    upperFrame.className = 'accom-kbd-bevel';
    upperFrame.appendChild(upperCtrl.svg);

    let midDivider;
    if (isCompactPort) {
      midDivider = document.createElement('div');
      midDivider.className = 'accom-chassis-divider';
    } else {
      midDivider = document.createElement('div');
      midDivider.className = 'accom-chassis-bar';
      const upperTag = document.createElement('span');
      upperTag.textContent = `▲ 上排 ${spec.portrait.upper.label}`;
      const lowerTag = document.createElement('span');
      lowerTag.textContent =
        state.octaveShift === 0
          ? `▼ 下排 ${spec.portrait.lower.label}（從最低音 ${spec.baseStartLabel} 開始）`
          : `▼ 下排 ${spec.portrait.lower.label}（移 ${state.octaveShift > 0 ? '+' : ''}${state.octaveShift} 八度）`;
      midDivider.append(upperTag, lowerTag);
    }

    const lowerFrame = document.createElement('div');
    lowerFrame.className = 'accom-kbd-bevel';
    lowerFrame.appendChild(lowerCtrl.svg);

    const innerStack = document.createElement('div');
    innerStack.className = 'accom-port-stack';
    innerStack.style.width = `${upperCtrl.layout.totalWidth}px`;
    innerStack.append(upperFrame, midDivider, lowerFrame);

    rowsStage.appendChild(innerStack);
    body.append(header, rowsStage);
    updateAllNeedles();
  }

  // 拉桿點擊收合／展開與拖曳調整比例（由 handleBtn 與精簡版藍條共用）
  let drag = null;
  function beginDrawerDrag(e, captureEl) {
    e.preventDefault();
    captureEl.setPointerCapture?.(e.pointerId);
    drag = {
      pointerId: e.pointerId,
      startY: e.clientY,
      moved: false,
      lastCollapsed: state.collapsed,
      lastHeight: clampPianoHeight(state.savedHeight ?? state.defaultHeight, state.maxHeight),
    };
  }
  function moveDrawerDrag(e) {
    if (!drag || drag.pointerId !== e.pointerId) return;
    const deltaY = e.clientY - drag.startY;
    const dist = Math.abs(deltaY);
    if (!drag.moved && dist >= 6) drag.moved = true;
    if (!drag.moved) return;

    const baseH = state.collapsed ? 18 : drag.lastHeight;
    const rawH = baseH - deltaY;
    if (rawH < 48) {
      if (!state.collapsed) {
        state.collapsed = true;
        rebuild();
        options.onDrawerDragLive?.({ collapsed: true, height: 18 });
      }
    } else {
      const nextH = clampPianoHeight(rawH, state.maxHeight);
      state.collapsed = false;
      state.savedHeight = nextH;
      rebuild();
      options.onDrawerDragLive?.({ collapsed: false, height: nextH });
    }
  }
  function endDrawerDrag(e) {
    if (!drag || drag.pointerId !== e.pointerId) return;
    const deltaY = e.clientY - drag.startY;
    const dist = Math.abs(deltaY);
    const res = resolveDrawerPointerEnd({
      savedHeight: drag.lastHeight,
      collapsed: drag.lastCollapsed,
      deltaY,
      distance: dist,
      miniHeight: 18,
      defaultHeight: state.defaultHeight,
      maxHeight: state.maxHeight,
    });
    drag = null;
    if (res.collapsed) releaseAllPressedKeys();
    state.collapsed = res.collapsed;
    state.savedHeight = res.height;
    rebuild();
    options.onDrawerDragLive?.({ collapsed: res.collapsed, height: res.collapsed ? 18 : res.height });
    options.onDrawerChange?.({ collapsed: res.collapsed, height: res.height });
  }
  function bindStripDrag(el) {
    el.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      // 必須由不會在 rebuild() 被清空的 root 接管指標移動，避免拖曳中斷
      beginDrawerDrag(e, root);
    });
  }
  root.addEventListener('pointermove', moveDrawerDrag);
  root.addEventListener('pointerup', endDrawerDrag);
  root.addEventListener('pointercancel', endDrawerDrag);
  handleBtn.addEventListener('pointerdown', (e) => beginDrawerDrag(e, root));

  let ro = null;
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => {
      const w = root.clientWidth || mountEl.clientWidth;
      if (w > 0 && Math.abs(w - containerWidth) > 2) {
        rebuild();
      }
    });
    ro.observe(root);
  }

  requestAnimationFrame(() => rebuild());
  rebuild();

  return {
    setValues({ targetMidi, sungMidi }) {
      if (targetMidi !== undefined && targetMidi !== state.targetMidi) {
        const prev = state.targetMidi;
        state.targetMidi = targetMidi;
        for (const ctrl of rowControllers) {
          if (prev !== null) styleRowKey(ctrl, prev);
          if (targetMidi !== null) styleRowKey(ctrl, targetMidi);
        }
      }
      if (sungMidi !== undefined) {
        state.sungMidi = sungMidi;
        updateAllNeedles();
      }
    },

    setOptions(patch) {
      let dirty = false;
      for (const k of [
        'rangeName',
        'myRange',
        'octaveShift',
        'pianoSoundEnabled',
        'needleColor',
        'litColor',
        'showCLabels',
        'collapsed',
        'isLandscape',
        'rangeHint',
        'defaultHeight',
        'maxHeight',
      ]) {
        if (patch[k] !== undefined && patch[k] !== state[k]) {
          state[k] = patch[k];
          dirty = true;
        }
      }
      for (const k of ['playModePortrait', 'playModeLandscape']) {
        if (patch[k] !== undefined && Boolean(patch[k]) !== state[k]) {
          state[k] = Boolean(patch[k]);
          dirty = true;
        }
      }
      if (patch.compactStrip !== undefined || patch.compactPortrait !== undefined) {
        const nextCompact = Boolean(patch.compactStrip ?? patch.compactPortrait);
        if (nextCompact !== state.compactStrip) {
          state.compactStrip = nextCompact;
          dirty = true;
        }
      }
      if (patch.expandedHeight !== undefined && patch.expandedHeight !== state.savedHeight) {
        state.savedHeight = patch.expandedHeight;
        dirty = true;
      }
      if (dirty) {
        if (state.collapsed) releaseAllPressedKeys();
        rebuild();
      }
    },

    resize() {
      rebuild();
    },

    setSongRange(range) {
      const nextRange = isValidSongRange(range) ? { low: range.low, high: range.high } : null;
      const prevValid = isValidSongRange(state.songRange);
      const nextValid = Boolean(nextRange);
      if (!prevValid && !nextValid) return;

      const availW = Math.max(220, containerWidth - 20);
      const prevAnchor = prevValid ? computeWideSongAnchor(state.songRange, availW) : null;
      const nextAnchor = nextValid ? computeWideSongAnchor(nextRange, availW) : null;
      const changed =
        prevValid !== nextValid ||
        prevAnchor.baseC !== nextAnchor.baseC ||
        prevAnchor.fits !== nextAnchor.fits;

      state.songRange = nextRange;
      if (changed) {
        state.lowerShift = 0;
        state.upperShift = 0;
        if (!state.compactStrip && !state.isLandscape && containerWidth > 600) {
          rebuild();
        }
      }
    },

    showTip(text) {
      showModeTip(text);
    },

    dispose() {
      releaseAllPressedKeys();
      clearTimeout(noteReadoutTimer);
      clearTimeout(modeTipTimer);
      if (ro) ro.disconnect();
      unbindGestureUnlock();
      synth.dispose();
    },
  };
}

/**
 * 產生設定頁用的單八度靜態預覽 SVG 字串（對應 Settings.dc.html）。
 * @param {{ needleColor: string, litColor: string, showCLabels: boolean }} opts
 * @returns {string}
 */
export function renderPianoPreviewSvg({ needleColor, litColor, showCLabels }) {
  const litShadow = shadeHex(litColor, -0.32);
  const cLabelColor = '#1d4ed8';
  const cLabel = showCLabels
    ? `<text x="159" y="68.3" text-anchor="middle" font-size="9.5" font-weight="700" fill="${cLabelColor}" font-family="-apple-system, 'PingFang TC', 'Noto Sans TC', sans-serif">C4</text>`
    : '';
  return `<svg width="100%" viewBox="0 0 318 96" role="img" aria-label="顏色預覽：對音鋼琴的定位線與亮鍵" style="display:block">
<rect x="0" y="0" width="318" height="96" fill="#141820"></rect>
<text x="8" y="13" fill="#cbd5e1" font-size="11" font-family="-apple-system, 'PingFang TC', 'Noto Sans TC', sans-serif">預覽</text>
<g transform="translate(0 18)">
<rect x="0.5" y="0" width="44.4" height="78" rx="3" fill="#f2f1ed"></rect>
<rect x="1" y="73.3" width="43.4" height="4.7" rx="2" fill="#d6d4cc"></rect>
<rect x="45.9" y="0" width="44.4" height="78" rx="3" fill="#f2f1ed"></rect>
<rect x="46.4" y="73.3" width="43.4" height="4.7" rx="2" fill="#d6d4cc"></rect>
<rect x="91.4" y="0" width="44.4" height="78" rx="3" fill="${litColor}"></rect>
<rect x="91.9" y="73.3" width="43.4" height="4.7" rx="2" fill="${litShadow}"></rect>
<rect x="136.8" y="0" width="44.4" height="78" rx="3" fill="#f2f1ed"></rect>
<rect x="137.3" y="73.3" width="43.4" height="4.7" rx="2" fill="#d6d4cc"></rect>
${cLabel}
<rect x="182.2" y="0" width="44.4" height="78" rx="3" fill="#f2f1ed"></rect>
<rect x="182.7" y="73.3" width="43.4" height="4.7" rx="2" fill="#d6d4cc"></rect>
<rect x="227.6" y="0" width="44.4" height="78" rx="3" fill="#f2f1ed"></rect>
<rect x="228.1" y="73.3" width="43.4" height="4.7" rx="2" fill="#d6d4cc"></rect>
<rect x="273.1" y="0" width="44.4" height="78" rx="3" fill="#f2f1ed"></rect>
<rect x="273.6" y="73.3" width="43.4" height="4.7" rx="2" fill="#d6d4cc"></rect>
<rect x="31.8" y="0" width="27.3" height="48.4" rx="2" fill="#1b1e25"></rect>
<rect x="36.7" y="0" width="17.4" height="39.7" rx="1.5" fill="#363b47"></rect>
<rect x="77.2" y="0" width="27.3" height="48.4" rx="2" fill="#1b1e25"></rect>
<rect x="82.1" y="0" width="17.4" height="39.7" rx="1.5" fill="#363b47"></rect>
<rect x="168.1" y="0" width="27.3" height="48.4" rx="2" fill="#1b1e25"></rect>
<rect x="173" y="0" width="17.4" height="39.7" rx="1.5" fill="#363b47"></rect>
<rect x="213.5" y="0" width="27.3" height="48.4" rx="2" fill="#1b1e25"></rect>
<rect x="218.4" y="0" width="17.4" height="39.7" rx="1.5" fill="#363b47"></rect>
<rect x="304.4" y="0" width="27.3" height="48.4" rx="2" fill="#1b1e25"></rect>
<rect x="309.3" y="0" width="17.4" height="39.7" rx="1.5" fill="#363b47"></rect>
<line x1="111.8" y1="0" x2="111.8" y2="78" stroke="#ffffff" stroke-width="5"></line>
<polygon points="105.8,0 117.8,0 111.8,8" fill="#ffffff"></polygon>
<line x1="111.8" y1="0" x2="111.8" y2="78" stroke="${needleColor}" stroke-width="3"></line>
<polygon points="106.8,0 116.8,0 111.8,7" fill="${needleColor}"></polygon>
</g></svg>`;
}
