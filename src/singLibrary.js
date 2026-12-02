/**
 * 「唱歌轉 MIDI」錄音成品資料庫（IndexedDB）：沿用 jobstore.js 的 data store。
 * 將輕量的列表摘要與個別錄音的音訊／曲線資料分開儲存，加速首頁列表載入。
 */
import { deletePrefix, getData, putData } from './jobstore.js';
import { normalizeTuning } from './singSettings.js';

const LIST_KEY = 'sing:library:list';
let pendingUpdates = Promise.resolve();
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

function estimateTakeSize(take, audio) {
  const trimmedBytes = audio?.trimmed?.byteLength ?? take?.trimmed?.byteLength ?? 0;
  const curve = take?.curve || {};
  const curveBytes =
    (curve.times?.byteLength || 0) +
    (curve.midi?.byteLength || 0) +
    (curve.rmsDb?.byteLength || 0) +
    (curve.aperiodicity?.byteLength || 0);
  const notesBytes =
    JSON.stringify(take?.notes || []).length +
    JSON.stringify(take?.rawNotes || []).length;
  return trimmedBytes + curveBytes + notesBytes;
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
    key: take.key ? { ...take.key } : null,
    sizeBytes: Number.isFinite(take.sizeBytes) ? take.sizeBytes : 0,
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
          ...(take.curve.aperiodicity && {
            aperiodicity: Float64Array.from(take.curve.aperiodicity),
          }),
        }
      : { times: new Float64Array(0), midi: new Float64Array(0), rmsDb: new Float64Array(0) },
    key: take.key ? { ...take.key } : null,
    tuningPrefs: normalizeTuning(take.tuningPrefs),
    noiseDb: Number.isFinite(take.noiseDb) ? take.noiseDb : undefined,
    tuning: Number.isFinite(take.tuning) ? take.tuning : 0,
    clipCount: Math.max(0, Math.round(Number(take.clipCount) || 0)),
  };
  meta.sizeBytes = estimateTakeSize(meta, { trimmed });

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
  await pendingUpdates;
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
export function updateTake(id, patch) {
  // 依序完成編輯與重新轉譜的存檔，避免交錯寫入同一份中繼資料。
  const update = pendingUpdates.then(() => writeTakeUpdate(id, patch));
  pendingUpdates = update.catch(() => {});
  return update;
}

async function writeTakeUpdate(id, patch) {
  const [meta, audio] = await Promise.all([getData(metaKey(id)), getData(audioKey(id))]);
  if (!meta) return null;
  const updated = {
    ...meta,
    ...patch,
    notes: Array.isArray(patch?.notes) ? patch.notes.map((n) => ({ ...n })) : meta.notes,
    updatedAt: Date.now(),
  };
  updated.sizeBytes = estimateTakeSize(updated, audio);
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
 * 補齊舊錄音摘要缺少的 sizeBytes（與 key），並回傳排序後的最新列表。
 * @returns {Promise<Array<object>>}
 */
export async function backfillSizes() {
  const list = await readList();
  let changed = false;
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!Number.isFinite(item?.sizeBytes) || item.key === undefined) {
      const full = await getTake(item.id);
      if (full) {
        const sizeBytes = estimateTakeSize(full, full);
        list[i] = {
          ...item,
          key: full.key ? { ...full.key } : null,
          sizeBytes,
        };
        changed = true;
      }
    }
  }
  if (changed) {
    await writeList(list);
  }
  return [...list].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/**
 * 完整複製一筆錄音成品（含音訊、音符與曲線），回傳新產生的 take id。
 * @param {string} id
 * @returns {Promise<string | null>}
 */
export async function duplicateTake(id) {
  const orig = await getTake(id);
  if (!orig) return null;
  return saveTake({
    ...orig,
    id: newTakeId(),
    title: `${orig.title || 'Vocal'}（複本）`,
    createdAt: Date.now(),
    trimmed: new Float32Array(orig.trimmed || []),
  });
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

/**
 * 批次刪除多筆錄音。
 * @param {Array<string>} ids
 */
export async function deleteTakes(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  for (const id of ids) {
    await deleteTake(id);
  }
}
