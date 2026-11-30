/**
 * 錄音分塊暫存與復原（IndexedDB），沿用 jobstore.js 的 data store。
 */
import { deletePrefix, getData, putData } from './jobstore.js';

const INDEX_KEY = 'take:index';
const metaKey = (id) => `take:${id}:meta`;
const chunkKey = (id, idx) => `take:${id}:chunk:${String(idx).padStart(6, '0')}`;

async function readIndex() {
  const list = await getData(INDEX_KEY);
  return Array.isArray(list) ? list : [];
}

async function writeIndex(list) {
  await putData(INDEX_KEY, list);
}

/**
 * 建立一筆新的未完成錄音紀錄。
 * @param {object} settings 錄音設定（bpm、timeSig、countInBars、t0Frame、rate、title 等）
 * @returns {Promise<string>} 錄音 ID
 */
export async function createTake(settings) {
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const now = Date.now();
  const meta = {
    id,
    settings: { ...settings },
    chunkCount: 0,
    totalSamples: 0,
    createdAt: now,
    updatedAt: now,
  };
  await putData(metaKey(id), meta);
  const index = await readIndex();
  if (!index.includes(id)) {
    index.push(id);
    await writeIndex(index);
  }
  return id;
}

/**
 * 寫入一段 PCM 分塊（Float32Array）並更新紀錄中繼資料。
 * @param {string} id 錄音 ID
 * @param {number} chunkIndex 分塊序號（從 0 開始）
 * @param {Float32Array} samples PCM 樣本
 * @param {Partial<object>} [settingsPatch] 需同步更新的設定（例如修正後的 rate）
 */
export async function appendChunk(id, chunkIndex, samples, settingsPatch = null) {
  if (!samples || samples.length === 0) return;
  await putData(chunkKey(id, chunkIndex), samples);
  const meta = await getData(metaKey(id));
  if (!meta) return;
  if (settingsPatch) {
    meta.settings = { ...meta.settings, ...settingsPatch };
  }
  meta.chunkCount = Math.max(meta.chunkCount, chunkIndex + 1);
  meta.totalSamples += samples.length;
  meta.updatedAt = Date.now();
  await putData(metaKey(id), meta);
}

/**
 * 列出所有未完成的錄音紀錄（依更新時間由新到舊排序）。
 * @returns {Promise<Array<{ id: string, settings: object, chunkCount: number, totalSamples: number, createdAt: number, updatedAt: number }>>}
 */
export async function listUnfinished() {
  const index = await readIndex();
  const items = [];
  const validIds = [];
  for (const id of index) {
    const meta = await getData(metaKey(id));
    if (meta && meta.totalSamples > 0) {
      items.push(meta);
      validIds.push(id);
    } else if (meta) {
      validIds.push(id);
    }
  }
  if (validIds.length !== index.length) {
    await writeIndex(validIds);
  }
  items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return items.filter((item) => item.totalSamples > 0);
}

/**
 * 讀取指定錄音的設定與完整 PCM 樣本。
 * @param {string} id 錄音 ID
 * @returns {Promise<{ settings: object, samples: Float32Array } | null>}
 */
export async function load(id) {
  const meta = await getData(metaKey(id));
  if (!meta) return null;
  const chunks = [];
  let total = 0;
  for (let i = 0; i < meta.chunkCount; i++) {
    const chunk = await getData(chunkKey(id, i));
    if (chunk instanceof Float32Array && chunk.length > 0) {
      chunks.push(chunk);
      total += chunk.length;
    }
  }
  const samples = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    samples.set(chunk, offset);
    offset += chunk.length;
  }
  return {
    settings: meta.settings,
    samples,
  };
}

/**
 * 刪除指定錄音及其所有分塊資料。
 * @param {string} id 錄音 ID
 */
export async function remove(id) {
  await deletePrefix(`take:${id}:`);
  const index = await readIndex();
  const next = index.filter((item) => item !== id);
  if (next.length !== index.length) {
    await writeIndex(next);
  }
}
