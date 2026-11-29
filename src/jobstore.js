// 處理工作的進度與結果，存在瀏覽器的 IndexedDB（頁面與 worker 共用）。
// jobs：工作資訊；data：輸入音訊、每段分離結果、最後結果（key 為「工作 id:名稱」）。

const DB_NAME = 'vocalmidi', VERSION = 1;
let dbPromise = null;

function db() {
  if (!dbPromise) {
    dbPromise = new Promise((ok, fail) => {
      const req = indexedDB.open(DB_NAME, VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('jobs')) d.createObjectStore('jobs', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('data')) d.createObjectStore('data');
      };
      req.onsuccess = () => ok(req.result);
      req.onerror = () => fail(req.error);
    });
  }
  return dbPromise;
}

async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((ok, fail) => {
    const t = d.transaction(store, mode);
    const result = fn(t.objectStore(store));
    t.oncomplete = () => ok(result && 'result' in result ? result.result : result);
    t.onerror = () => fail(t.error);
    t.onabort = () => fail(t.error || new Error('IndexedDB 中止'));
  });
}

export const newJobId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
export const saveJob = (job) => tx('jobs', 'readwrite', (s) => s.put({ ...job, updated: Date.now() }));
export const getJob = (id) => tx('jobs', 'readonly', (s) => s.get(id));
export const putData = (key, value) => tx('data', 'readwrite', (s) => s.put(value, key));
export const getData = (key) => tx('data', 'readonly', (s) => s.get(key));

export async function latestJob() {
  const all = await tx('jobs', 'readonly', (s) => s.getAll());
  return (all || []).sort((a, b) => b.updated - a.updated)[0] || null;
}

export const chunkKey = (id, k) => `${id}:chunk:${String(k).padStart(5, '0')}`;

/** 已完成的段落：Map(段號 → [L, R]) */
export async function getChunks(id) {
  const range = IDBKeyRange.bound(`${id}:chunk:`, `${id}:chunk:￿`);
  const d = await db();
  return new Promise((ok, fail) => {
    const out = new Map();
    const req = d.transaction('data', 'readonly').objectStore('data').openCursor(range);
    req.onsuccess = () => {
      const c = req.result;
      if (!c) { ok(out); return; }
      out.set(Number(String(c.key).split(':').pop()), c.value);
      c.continue();
    };
    req.onerror = () => fail(req.error);
  });
}

export async function deletePrefix(prefix) {
  const range = IDBKeyRange.bound(prefix, `${prefix}￿`);
  return tx('data', 'readwrite', (s) => s.delete(range));
}

/** 刪除工作的所有資料（保留 keep 指定的那一個工作）。 */
export async function deleteJob(id) {
  await deletePrefix(`${id}:`);
  await tx('jobs', 'readwrite', (s) => s.delete(id));
}

export async function deleteOtherJobs(keepId) {
  const all = await tx('jobs', 'readonly', (s) => s.getAll());
  for (const job of all || []) if (job.id !== keepId) await deleteJob(job.id);
}
