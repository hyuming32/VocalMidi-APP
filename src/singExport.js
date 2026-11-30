/**
 * 「唱歌轉 MIDI」匯出純函式模組：套用量化、連奏補空隙、力度模式並產生 MIDI 與 WAV 位元組。
 */
import { applyVelocity, fillGaps, quantize } from './sing.js';
import { writeMidi } from './midi.js';
import { encodeWav } from './wav.js';
import { detectKey } from './key.js';

/**
 * 產生安全的預設檔名主體（不含副檔名），格式為 `<標題>_<bpm>bpm`。
 * @param {string} title
 * @param {number} bpm
 * @returns {string}
 */
export function buildExportFileBase(title, bpm) {
  const safeTitle = String(title || 'Vocal').replace(/[/\\:*?"<>|]/g, '').trim() || 'Vocal';
  const safeBpm = Number.isFinite(Number(bpm)) && Number(bpm) > 0 ? Number(bpm) : 96;
  const bpmStr = String(Number(safeBpm.toFixed(1)));
  return `${safeTitle}_${bpmStr}bpm`;
}

/**
 * 清理使用者輸入的自訂檔名（移除路徑非法字元與結尾的 .mid/.wav）。
 * @param {string} rawName
 * @param {string} fallback
 * @returns {string}
 */
export function sanitizeFileBase(rawName, fallback) {
  const cleaned = String(rawName || '')
    .replace(/\.(mid|midi|wav)$/i, '')
    .replace(/[/\\:*?"<>|]/g, '')
    .trim();
  return cleaned || fallback;
}

/**
 * 將設定中的量化選項轉成 sing.js quantize() 所需參數。
 * @param {0 | 8 | 16 | 'triplet'} quantizeMode
 * @param {number} strength
 * @returns {{ division: number, triplet: boolean, strength: number }}
 */
export function resolveQuantizeArgs(quantizeMode, strength = 1) {
  const s = Number.isFinite(Number(strength)) ? Math.max(0, Math.min(1, Number(strength))) : 1;
  if (quantizeMode === 8) return { division: 8, triplet: false, strength: s };
  if (quantizeMode === 16) return { division: 16, triplet: false, strength: s };
  if (quantizeMode === 'triplet') return { division: 8, triplet: true, strength: s };
  return { division: 0, triplet: false, strength: s };
}

/**
 * 依據使用者匯出選項產生最終的 MIDI 與 WAV 二進位內容（純函式）。
 * 處理管線：編輯後音符 → quantize → fillGaps（短於 1/32 音符）→ applyVelocity → writeMidi。
 *
 * @param {{
 *   title?: string,
 *   bpm?: number,
 *   timeSig?: { num: number, den: number },
 *   key?: { tonic: number, minor: boolean, confidence: number, sharps: number, name: string } | null,
 *   notes?: Array<{ start: number, end: number, pitch: number, velocity: number }>,
 *   trimmed?: Float32Array | null,
 *   rate?: number
 * }} take 錄音資料
 * @param {{
 *   quantize?: 0 | 8 | 16 | 'triplet',
 *   strength?: number,
 *   velocity?: 'level' | 'fixed',
 *   legato?: boolean,
 *   includeWav?: boolean,
 *   fileBase?: string
 * }} [options] 匯出設定
 * @returns {{ midiBytes: Uint8Array, wavBytes: Uint8Array | null, fileBase: string, notes: Array<object> }}
 */
export function buildExport(take, options = {}) {
  const bpm = Number(take?.bpm) > 0 ? Number(take.bpm) : 96;
  const timeSig = take?.timeSig?.num && take?.timeSig?.den
    ? { num: Number(take.timeSig.num), den: Number(take.timeSig.den) }
    : { num: 4, den: 4 };
  const title = take?.title || 'Vocal';

  const qMode = options.quantize ?? 0;
  const strength = options.strength ?? 1;
  const velocityMode = options.velocity === 'fixed' ? 'fixed' : 'level';
  const legato = options.legato !== undefined ? Boolean(options.legato) : true;
  const includeWav = options.includeWav !== undefined ? Boolean(options.includeWav) : true;

  let notes = Array.isArray(take?.notes) ? take.notes.map((n) => ({ ...n })) : [];

  const qArgs = resolveQuantizeArgs(qMode, strength);
  notes = quantize(notes, bpm, { ...qArgs, firstBeat: 0 });

  if (legato) {
    // 1/32 音符秒數 = (60 / bpm) * (4 / 32) = 60 / bpm / 8
    notes = fillGaps(notes, 60 / bpm / 8);
  }

  notes = applyVelocity(notes, velocityMode);

  const key = detectKey(notes) ?? take?.key ?? null;
  const midiBytes = writeMidi(notes, {
    bpm,
    firstBeat: 0,
    timeSig,
    key,
    name: title,
  });

  let wavBytes = null;
  if (includeWav && take?.trimmed && take.trimmed.length > 0) {
    const samples =
      take.trimmed instanceof Float32Array ? take.trimmed : Float32Array.from(take.trimmed);
    wavBytes = encodeWav([samples], take.rate || 48000);
  }

  const defaultBase = buildExportFileBase(title, bpm);
  const fileBase = options.fileBase ? sanitizeFileBase(options.fileBase, defaultBase) : defaultBase;

  return {
    midiBytes,
    wavBytes,
    fileBase,
    notes,
  };
}
