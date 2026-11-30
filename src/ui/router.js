/**
 * Hash 路由解析與建構純函式。
 * 支援路由：#home、#takes、#setup、#settings、#range、#range-test、#calibrate、#record、#edit/<id>、#export/<id>。
 */

/**
 * 解析 location.hash 為結構化路由物件。
 * @param {string} hash
 * @returns {{ view: 'home' | 'takes' | 'setup' | 'settings' | 'range' | 'range-test' | 'calibrate' | 'record' | 'edit' | 'export', id?: string }}
 */
export function parseHash(hash) {
  const raw = typeof hash === 'string' ? hash.replace(/^#/, '').trim() : '';
  if (!raw || raw === 'home' || raw === '/') {
    return { view: 'home' };
  }

  const clean = raw.replace(/^\/+/, '');
  const slashIdx = clean.indexOf('/');
  const head = (slashIdx >= 0 ? clean.slice(0, slashIdx) : clean).toLowerCase();
  const tail = slashIdx >= 0 ? clean.slice(slashIdx + 1) : '';

  if (
    head === 'takes' ||
    head === 'setup' ||
    head === 'settings' ||
    head === 'range' ||
    head === 'range-test' ||
    head === 'calibrate' ||
    head === 'record'
  ) {
    return { view: head };
  }

  if ((head === 'edit' || head === 'export') && tail) {
    try {
      return { view: head, id: decodeURIComponent(tail) };
    } catch {
      return { view: head, id: tail };
    }
  }

  return { view: 'home' };
}

/**
 * 依路由物件組合 hash 字串。
 * @param {{ view: string, id?: string }} route
 * @returns {string}
 */
export function formatHash(route) {
  if (!route || !route.view || route.view === 'home') return '#home';
  if ((route.view === 'edit' || route.view === 'export') && route.id) {
    return `#${route.view}/${encodeURIComponent(route.id)}`;
  }
  return `#${route.view}`;
}
