/**
 * 「唱歌轉 MIDI」設定讀寫模組（localStorage），含預設值、舊資料／壞資料容錯與色差判斷。
 */

import { RANGES } from './range/notes.js';
import { MY_RANGE_NAME } from './range/vocalRange.js';

export const SETTINGS_STORAGE_KEY = 'vocalmidi.sing.settings.v1';

/** 定位線預設色票 */
export const NEEDLE_SWATCHES = Object.freeze([
  { value: '#facc15', label: '黃' },
  { value: '#0047ff', label: '藍' },
  { value: '#e5383b', label: '紅' },
  { value: '#1f9d55', label: '綠' },
  { value: '#8b3dff', label: '紫' },
  { value: '#ffffff', label: '白' },
]);

/** 亮鍵預設色票 */
export const LIT_SWATCHES = Object.freeze([
  { value: '#34a853', label: '淺綠' },
  { value: '#4ca4ff', label: '淺藍' },
  { value: '#f59e0b', label: '橘' },
  { value: '#f472b6', label: '粉紅' },
  { value: '#a78bfa', label: '淺紫' },
  { value: '#ef4444', label: '紅' },
]);

/** 預設設定值 */
export const DEFAULT_SETTINGS = Object.freeze({
  needleColor: '#facc15',
  litColor: '#34a853',
  showCLabels: true,
  collapsePianoInLandscape: true,
  bpm: 96,
  timeSig: { num: 4, den: 4 },
  countInBars: 1,
  metronome: { enabled: true, volume: 0.8, onlyCountIn: false },
  /** 編輯頁播放音量倍率（1＝預設；錄音已自動拉到適當音量） */
  playback: { vocal: 1, midi: 1 },
  rangeName: '完整 C2–C6',
  myRange: null,
  pianoOctaveShift: 0,
  pianoSoundEnabled: true,
  /** 錄音頁伴奏琴「好彈鍵盤」（紫燈）：直拿／橫拿各自記住 */
  pianoPlayMode: { portrait: false, landscape: false },
  pianoDrawer: {
    recordPortrait: null,
    recordPortrait2: null,
    recordLandscape: null,
    recordLandscape2: null,
    recordLandscapePlay: null,
    recordPortraitPlay: null,
    editPortrait: null,
    editLandscape: null,
  },
  calibration: { speaker: null },
  noiseGateDb: -45,
  noiseCalibrated: false,
  tuning: { mode: 'follow', snapStrength: 0.5 },
  exportPrefs: {
    target: 'logic',
    quantize: 0,
    strength: 1,
    velocity: 'level',
    legato: true,
    includeMid: true,
    includeWav: true,
  },
});

const VALID_TIME_SIGS = [
  { num: 4, den: 4 },
  { num: 3, den: 4 },
  { num: 6, den: 8 },
];

const VALID_QUANTIZES = new Set([0, 8, 16, 'triplet']);

/**
 * 解析標準 Hex 顏色（#RRGGBB 或 #RGB）為 RGB 陣列；不合法回傳 null。
 * @param {string} hex
 * @returns {[number, number, number] | null}
 */
export function parseHexColor(hex) {
  if (typeof hex !== 'string') return null;
  const s = hex.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) {
    return [
      parseInt(s.slice(1, 3), 16),
      parseInt(s.slice(3, 5), 16),
      parseInt(s.slice(5, 7), 16),
    ];
  }
  if (/^#[0-9a-fA-F]{3}$/.test(s)) {
    return [
      parseInt(s[1] + s[1], 16),
      parseInt(s[2] + s[2], 16),
      parseInt(s[3] + s[3], 16),
    ];
  }
  return null;
}

/**
 * 正規化 Hex 顏色為小寫 #rrggbb；不合法回傳 fallback。
 * @param {unknown} hex
 * @param {string} fallback
 * @returns {string}
 */
export function normalizeHexColor(hex, fallback) {
  const rgb = parseHexColor(typeof hex === 'string' ? hex : '');
  if (!rgb) return fallback;
  return (
    '#' +
    rgb.map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('')
  );
}

/**
 * 判斷兩個顏色是否太接近（加權 RGB 距離 < 150）。
 * @param {string} hexA 第一個顏色
 * @param {string} hexB 第二個顏色
 * @param {number} [threshold=150] 距離門檻
 * @returns {boolean}
 */
export function isColorTooClose(hexA, hexB, threshold = 150) {
  const a = parseHexColor(hexA);
  const b = parseHexColor(hexB);
  if (!a || !b) return false;
  const [r1, g1, b1] = a;
  const [r2, g2, b2] = b;
  const rMean = (r1 + r2) / 2;
  const dist = Math.sqrt(
    (2 + rMean / 256) * (r1 - r2) ** 2 +
      4 * (g1 - g2) ** 2 +
      (2 + (255 - rMean) / 256) * (b1 - b2) ** 2,
  );
  return dist < threshold;
}

function clampBpm(val, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n * 10) / 10;
  return Math.max(40, Math.min(208, rounded));
}

function normalizeTimeSig(raw, fallback) {
  if (!raw || typeof raw !== 'object') return { ...fallback };
  const num = Number(raw.num);
  const den = Number(raw.den);
  const matched = VALID_TIME_SIGS.find((t) => t.num === num && t.den === den);
  return matched ? { ...matched } : { ...fallback };
}

function normalizeCalibrationEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const latencyMs = Number(raw.latencyMs);
  const spreadMs = Number(raw.spreadMs);
  const at = Number(raw.at);
  if (!Number.isFinite(latencyMs) || latencyMs < 0 || latencyMs > 2000) return null;
  return {
    latencyMs: Math.round(latencyMs * 10) / 10,
    spreadMs: Number.isFinite(spreadMs) && spreadMs >= 0 ? Math.round(spreadMs * 10) / 10 : 0,
    at: Number.isFinite(at) && at > 0 ? at : Date.now(),
  };
}

function normalizeMyRange(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!Number.isFinite(raw.low) || !Number.isFinite(raw.high)) return null;
  const low = Math.round(raw.low);
  const high = Math.round(raw.high);
  if (low < 21 || high > 108 || low > high) return null;
  if (!Array.isArray(raw.raw) || raw.raw.length !== 2) return null;
  const r0 = Math.round(Number(raw.raw[0]));
  const r1 = Math.round(Number(raw.raw[1]));
  if (!Number.isFinite(r0) || !Number.isFinite(r1) || r0 < 21 || r1 > 108 || r0 > r1) return null;
  const method = raw.method === 'glide' ? 'glide' : raw.method === 'twoNotes' ? 'twoNotes' : null;
  const voice = raw.voice === 'male' ? 'male' : raw.voice === 'normal' ? 'normal' : null;
  const measuredAt = typeof raw.measuredAt === 'string' ? raw.measuredAt : null;
  if (!method || !voice || !measuredAt) return null;
  return { low, high, raw: [r0, r1], method, voice, measuredAt };
}

function normalizeDrawerEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const collapsed = typeof raw.collapsed === 'boolean' ? raw.collapsed : false;
  const ratio = Number(raw.ratio);
  return {
    collapsed,
    ratio: Number.isFinite(ratio) ? Math.max(0.15, Math.min(0.85, Math.round(ratio * 1000) / 1000)) : null,
  };
}

function normalizePianoDrawer(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    recordPortrait: normalizeDrawerEntry(src.recordPortrait),
    recordPortrait2: normalizeDrawerEntry(src.recordPortrait2),
    recordLandscape: normalizeDrawerEntry(src.recordLandscape),
    recordLandscape2: normalizeDrawerEntry(src.recordLandscape2),
    recordLandscapePlay: normalizeDrawerEntry(src.recordLandscapePlay),
    recordPortraitPlay: normalizeDrawerEntry(src.recordPortraitPlay),
    editPortrait: normalizeDrawerEntry(src.editPortrait),
    editLandscape: normalizeDrawerEntry(src.editLandscape),
  };
}

/**
 * 將任意輸入物件正規化為完整的設定物件，缺失或型別不正確的欄位自動回退為預設值。
 * @param {unknown} raw
 * @returns {typeof DEFAULT_SETTINGS}
 */
function clampVol(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(2, Math.round(n * 100) / 100)) : fallback;
}

export function normalizeTuning(raw) {
  const defaults = DEFAULT_SETTINGS.tuning;
  return {
    mode: ['fixed', 'follow', 'snap'].includes(raw?.mode) ? raw.mode : defaults.mode,
    snapStrength: Number.isFinite(raw?.snapStrength)
      ? Math.max(0, Math.min(1, raw.snapStrength))
      : defaults.snapStrength,
  };
}

export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const d = DEFAULT_SETTINGS;

  const met = src.metronome && typeof src.metronome === 'object' ? src.metronome : {};
  const metVol = Number(met.volume);
  const myRange = normalizeMyRange(src.myRange);
  const rangeName =
    typeof src.rangeName === 'string' &&
    (src.rangeName in RANGES || (src.rangeName === MY_RANGE_NAME && myRange !== null))
      ? src.rangeName
      : d.rangeName;
  const octShiftRaw = Number(src.pianoOctaveShift);
  const pianoOctaveShift = Number.isFinite(octShiftRaw)
    ? Math.max(-4, Math.min(4, Math.round(octShiftRaw)))
    : d.pianoOctaveShift;

  const cal = src.calibration && typeof src.calibration === 'object' ? src.calibration : {};
  const exp = src.exportPrefs && typeof src.exportPrefs === 'object' ? src.exportPrefs : {};
  const expStrength = Number(exp.strength);
  const expQuantize = VALID_QUANTIZES.has(exp.quantize) ? exp.quantize : d.exportPrefs.quantize;

  return {
    needleColor: normalizeHexColor(src.needleColor, d.needleColor),
    litColor: normalizeHexColor(src.litColor, d.litColor),
    showCLabels: typeof src.showCLabels === 'boolean' ? src.showCLabels : d.showCLabels,
    collapsePianoInLandscape:
      typeof src.collapsePianoInLandscape === 'boolean'
        ? src.collapsePianoInLandscape
        : d.collapsePianoInLandscape,
    bpm: clampBpm(src.bpm, d.bpm),
    timeSig: normalizeTimeSig(src.timeSig, d.timeSig),
    countInBars: src.countInBars === 2 ? 2 : 1,
    metronome: {
      enabled: typeof met.enabled === 'boolean' ? met.enabled : d.metronome.enabled,
      volume:
        Number.isFinite(metVol) ? Math.max(0, Math.min(1, metVol)) : d.metronome.volume,
      onlyCountIn:
        typeof met.onlyCountIn === 'boolean' ? met.onlyCountIn : d.metronome.onlyCountIn,
    },
    playback: {
      vocal: clampVol(src.playback?.vocal, d.playback.vocal),
      midi: clampVol(src.playback?.midi, d.playback.midi),
    },
    tuning: normalizeTuning(src.tuning),
    rangeName,
    myRange,
    pianoOctaveShift,
    pianoSoundEnabled:
      typeof src.pianoSoundEnabled === 'boolean'
        ? src.pianoSoundEnabled
        : d.pianoSoundEnabled,
    pianoPlayMode: {
      portrait: Boolean(src.pianoPlayMode?.portrait),
      landscape: Boolean(src.pianoPlayMode?.landscape),
    },
    pianoDrawer: normalizePianoDrawer(src.pianoDrawer),
    calibration: {
      speaker: normalizeCalibrationEntry(cal.speaker),
    },
    noiseGateDb: Number.isFinite(Number(src.noiseGateDb))
      ? Math.max(-80, Math.min(-30, Math.round(Number(src.noiseGateDb))))
      : d.noiseGateDb,
    noiseCalibrated: typeof src.noiseCalibrated === 'boolean' ? src.noiseCalibrated : d.noiseCalibrated,
    exportPrefs: {
      target: ['logic', 'cubase', 'garageband'].includes(exp.target) ? exp.target : d.exportPrefs.target,
      quantize: expQuantize,
      strength: Number.isFinite(expStrength)
        ? Math.max(0, Math.min(1, expStrength))
        : d.exportPrefs.strength,
      velocity: exp.velocity === 'fixed' ? 'fixed' : 'level',
      legato: typeof exp.legato === 'boolean' ? exp.legato : d.exportPrefs.legato,
      includeMid:
        typeof exp.includeMid === 'boolean' ? exp.includeMid : d.exportPrefs.includeMid,
      includeWav:
        typeof exp.includeWav === 'boolean' ? exp.includeWav : d.exportPrefs.includeWav,
    },
  };
}

function defaultStorage() {
  try {
    return typeof globalThis !== 'undefined' && globalThis.localStorage
      ? globalThis.localStorage
      : null;
  } catch {
    return null;
  }
}

/**
 * 讀取設定；若 localStorage 損毀或不存在則回傳正規化後的預設設定。
 * @param {Storage | null} [storage]
 * @returns {typeof DEFAULT_SETTINGS}
 */
export function loadSettings(storage = defaultStorage()) {
  if (!storage || typeof storage.getItem !== 'function') {
    return normalizeSettings(null);
  }
  try {
    const raw = storage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return normalizeSettings(null);
    return normalizeSettings(JSON.parse(raw));
  } catch {
    return normalizeSettings(null);
  }
}

/**
 * 儲存設定到 localStorage（先正規化再寫入）。
 * @param {Partial<typeof DEFAULT_SETTINGS>} settings
 * @param {Storage | null} [storage]
 * @returns {typeof DEFAULT_SETTINGS}
 */
export function saveSettings(settings, storage = defaultStorage()) {
  const normalized = normalizeSettings(settings);
  if (storage && typeof storage.setItem === 'function') {
    try {
      storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // 忽略配額或無痕模式寫入失敗
    }
  }
  return normalized;
}

/**
 * 局部更新設定並寫回 localStorage。
 * @param {Partial<typeof DEFAULT_SETTINGS>} patch
 * @param {Storage | null} [storage]
 * @returns {typeof DEFAULT_SETTINGS}
 */
export function updateSettings(patch, storage = defaultStorage()) {
  const current = loadSettings(storage);
  const next = {
    ...current,
    ...(patch || {}),
    tuning: { ...current.tuning, ...patch?.tuning },
    metronome: {
      ...current.metronome,
      ...(patch?.metronome || {}),
    },
    pianoDrawer: {
      ...current.pianoDrawer,
      ...(patch?.pianoDrawer || {}),
    },
    playback: {
      ...current.playback,
      ...(patch?.playback || {}),
    },
    pianoPlayMode: {
      ...current.pianoPlayMode,
      ...(patch?.pianoPlayMode || {}),
    },
    calibration: {
      ...current.calibration,
      ...(patch?.calibration || {}),
    },
    exportPrefs: {
      ...current.exportPrefs,
      ...(patch?.exportPrefs || {}),
    },
  };
  return saveSettings(next, storage);
}

/** 尚未校正環境噪音前的預設門檻（dB；iPhone 收音較小，避免濾掉人聲） */
export const UNCALIBRATED_GATE_DB = -60;

/**
 * 取得目前生效的噪音門檻（dB）：已校正則用設定值，否則回傳未校正寬鬆門檻。
 * @param {typeof DEFAULT_SETTINGS} [settings]
 * @returns {number}
 */
export function effectiveGateDb(settings = loadSettings()) {
  return settings?.noiseCalibrated ? settings.noiseGateDb : UNCALIBRATED_GATE_DB;
}
