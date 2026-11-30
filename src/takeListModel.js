/**
 * 錄音列表純函式模組：排序、搜尋篩選、首頁切片、容量格式化與調性標籤。
 */

/**
 * 依指定模式排序錄音列表（不修改原陣列）。
 * @param {Array<object>} takes
 * @param {'newest' | 'oldest' | 'name' | 'length'} [mode='newest']
 * @returns {Array<object>}
 */
export function sortTakes(takes, mode = 'newest') {
  const list = Array.isArray(takes) ? [...takes] : [];
  if (mode === 'oldest') {
    return list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }
  if (mode === 'name') {
    return list.sort((a, b) => {
      const cmp = String(a?.title || '').localeCompare(String(b?.title || ''), 'zh-Hant', {
        numeric: true,
      });
      return cmp !== 0 ? cmp : (b.createdAt || 0) - (a.createdAt || 0);
    });
  }
  if (mode === 'length') {
    return list.sort((a, b) => {
      const diff = (b.durationSec || 0) - (a.durationSec || 0);
      return diff !== 0 ? diff : (b.createdAt || 0) - (a.createdAt || 0);
    });
  }
  return list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/**
 * 依標題關鍵字篩選錄音（不分大小寫；空字串回傳全部）。
 * @param {Array<object>} takes
 * @param {string} [query='']
 * @returns {Array<object>}
 */
export function filterTakes(takes, query = '') {
  const list = Array.isArray(takes) ? takes : [];
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return [...list];
  return list.filter((t) => String(t?.title || '').toLowerCase().includes(q));
}

/**
 * 取得首頁「最近的錄音」前 n 筆與總數資訊。
 * @param {Array<object>} takes
 * @param {number} [n=5]
 * @returns {{ items: Array<object>, total: number, hasMore: boolean }}
 */
export function homeSlice(takes, n = 5) {
  const list = Array.isArray(takes) ? takes : [];
  const total = list.length;
  const limit = Math.max(0, Math.floor(n));
  return {
    items: list.slice(0, limit),
    total,
    hasMore: total > limit,
  };
}

/**
 * 將位元組數格式化為人類可讀字串（B / KB / MB）。
 * @param {number} n
 * @returns {string}
 */
export function formatBytes(n) {
  const bytes = Math.max(0, Number(n) || 0);
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 加總錄音列表的 sizeBytes（缺值當 0）。
 * @param {Array<object>} takes
 * @returns {number}
 */
export function totalBytes(takes) {
  if (!Array.isArray(takes)) return 0;
  let sum = 0;
  for (const t of takes) {
    if (Number.isFinite(t?.sizeBytes) && t.sizeBytes > 0) {
      sum += t.sizeBytes;
    }
  }
  return sum;
}

/**
 * 取得調性顯示文字（例如「D 小調」）；無調性時回傳空字串。
 * @param {{ name?: string } | string | null | undefined} key
 * @returns {string}
 */
export function keyLabel(key) {
  if (!key) return '';
  if (typeof key === 'string') return key;
  if (typeof key === 'object' && key.name) return String(key.name);
  return '';
}
