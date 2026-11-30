/**
 * 「唱歌轉 MIDI」錄音成品資料庫（IndexedDB）：沿用 jobstore.js 的 data store。
 * 將輕量的列表摘要與個別錄音的音訊／曲線資料分開儲存，加速首頁列表載入。
 */
import { deletePrefix, getData, putData } from './jobstore.js';

const LIST_KEY = 'sing:library:list';
const metaKey = (id) => `sing:take:${id}:meta`;
const audioKey = (id) => `sing:take:${id}:audio`;

function newTakeId() {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

async function readList() {
  const list = await getData(LIST_KEY);
  return Array.isArray(list) ? list : [];
}

async function writeList(list) {
  await putData(LIST_KEY, list);
}

function toSummary(take) {
  return {
    id: take.id,
    title: take.title,
    createdAt: take.createdAt,
    updatedAt: take.updatedAt,
    bpm: take.bpm,
    timeSig: take.timeSig,
    durationSec: take.durationSec,
    noteCount: Array.isArray(take.notes) ? take.notes.length : (take.noteCount ?? 0),
    clipCount: Number.isFinite(take.clipCount) ? take.clipCount : 0,
  };
}

/**
 * 列出所有已儲存的錄音摘要（依建立／更新時間由新到舊排序）。
 * @returns {Promise<Array<{
 *   id: string,
 *   title: string,
 *   createdAt: number,
 *   updatedAt: number,
 *   bpm: number,
 *   timeSig: { num: number, den: number },
 *   durationSec: number,
 *   noteCount: number
 * }>>}
 */
export async function listTakes() {
  const list = await readList();
  return [...list].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/**
 * 儲存一筆新的錄音成品，回傳產生的 take id。
 * @param {{
 *   id?: string,
 *   title: string,
 *   createdAt?: number,
 *   bpm: number,
 *   timeSig: { num: number, den: number },
 *   countInBars: number,
 *   latencyMs: number,
 *   trimmed: Float32Array,
 *   rate: number,
 *   rawNotes: Array<object>,
 *   notes: Array<object>,
 *   curve: { times: Float64Array, midi: Float64Array, rmsDb: Float64Array },
 *   key: object | null,
 *   tuning: number
 * }} take
 * @returns {Promise<string>}
 */
export async function saveTake(take) {
  const id = take.id || newTakeId();
  const now = Date.now();
  const rate = take.rate || 48000;
  const trimmed =
    take.trimmed instanceof Float32Array
      ? take.trimmed
      : Float32Array.from(take.trimmed || []);
  const durationSec = trimmed.length > 0 ? trimmed.length / rate : (take.durationSec || 0);

  const meta = {
    id,
    title: take.title || 'Vocal',
    createdAt: take.createdAt || now,
    updatedAt: now,
    bpm: take.bpm || 96,
    timeSig: take.timeSig ? { ...take.timeSig } : { num: 4, den: 4 },
    countInBars: take.countInBars ?? 1,
    latencyMs: take.latencyMs ?? 0,
    durationSec,
    rate,
    rawNotes: (take.rawNotes || take.notes || []).map((n) => ({ ...n })),
    notes: (take.notes || []).map((n) => ({ ...n })),
    curve: take.curve
      ? {
          times: take.curve.times instanceof Float64Array
            ? take.curve.times
            : Float64Array.from(take.curve.times || []),
          midi: take.curve.midi instanceof Float64Array
            ? take.curve.midi
            : Float64Array.from(take.curve.midi || []),
          rmsDb: take.curve.rmsDb instanceof Float64Array
            ? take.curve.rmsDb
            : Float64Array.from(take.curve.rmsDb || []),
        }
      : { times: new Float64Array(0), midi: new Float64Array(0), rmsDb: new Float64Array(0) },
    key: take.key ? { ...take.key } : null,
    tuning: Number.isFinite(take.tuning) ? take.tuning : 0,
    clipCount: Math.max(0, Math.round(Number(take.clipCount) || 0)),
  };

  await putData(audioKey(id), { trimmed, rate });
  await putData(metaKey(id), meta);

  const list = await readList();
  const summary = toSummary(meta);
  const idx = list.findIndex((item) => item.id === id);
  if (idx >= 0) list[idx] = summary;
  else list.unshift(summary);
  await writeList(list);

  return id;
}

/**
 * 讀取完整錄音（含 PCM、音符與曲線）；不存在時回傳 null。
 * @param {string} id
 * @returns {Promise<object | null>}
 */
export async function getTake(id) {
  if (!id) return null;
  const [meta, audio] = await Promise.all([getData(metaKey(id)), getData(audioKey(id))]);
  if (!meta) return null;
  return {
    ...meta,
    trimmed: audio?.trimmed instanceof Float32Array ? audio.trimmed : new Float32Array(0),
    rate: audio?.rate || meta.rate || 48000,
  };
}

/**
 * 更新錄音的中繼資料（標題、編輯後音符、調性等）並同步更新首頁摘要。
 * @param {string} id
 * @param {Partial<{ title: string, notes: Array<object>, key: object | null }>} patch
 * @returns {Promise<object | null>}
 */
export async function updateTake(id, patch) {
  const meta = await getData(metaKey(id));
  if (!meta) return null;
  const updated = {
    ...meta,
    ...patch,
    notes: Array.isArray(patch?.notes) ? patch.notes.map((n) => ({ ...n })) : meta.notes,
    updatedAt: Date.now(),
  };
  await putData(metaKey(id), updated);

  const list = await readList();
  const summary = toSummary(updated);
  const idx = list.findIndex((item) => item.id === id);
  if (idx >= 0) list[idx] = summary;
  else list.unshift(summary);
  await writeList(list);

  return updated;
}

/**
 * 刪除指定錄音及其所有資料。
 * @param {string} id
 */
export async function deleteTake(id) {
  if (!id) return;
  await deletePrefix(`sing:take:${id}:`);
  const list = await readList();
  const next = list.filter((item) => item.id !== id);
  if (next.length !== list.length) {
    await writeList(next);
  }
}
