// 離線快取＋跨來源隔離標頭（讓 WASM 能用多執行緒；GitHub Pages 無法自訂標頭）。
const VERSION = '0.1.0-339fab2';
const SHELL_CACHE = `vocalmidi-shell-${VERSION}`;
const ASSET_CACHE = 'vocalmidi-assets-v1';        // 模型與執行環境：檔名含版本，長期保存
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'worker.js', 'manifest.webmanifest',
  'src/fft.js', 'src/util.js', 'src/resample.js', 'src/separate.js', 'src/pitch.js', 'src/transcribe.js',
  'src/midi.js', 'src/wav.js', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('vocalmidi-shell-') && key !== SHELL_CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

function isolate(res) {
  if (!res || res.status === 0 || res.type === 'opaque') return res;
  const headers = new Headers(res.headers);
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

async function fromCache(cacheName, request) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok) await cache.put(request, res.clone());
  return res;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  const big = url.pathname.includes('/models/') || url.pathname.includes('/vendor/');
  event.respondWith((async () => {
    try {
      if (big) return isolate(await fromCache(ASSET_CACHE, request));
      // 介面檔：先用快取（離線可用），新版本由 VERSION 換快取。
      const cache = await caches.open(SHELL_CACHE);
      const hit = await cache.match(request, { ignoreSearch: true });
      if (hit) return isolate(hit);
      return isolate(await fetch(request));
    } catch (e) {
      const fallback = await caches.match('index.html');
      if (request.mode === 'navigate' && fallback) return isolate(fallback);
      throw e;
    }
  })());
});

self.addEventListener('message', (event) => {
  if (event.data === 'version') event.source.postMessage({ type: 'version', version: VERSION });
});
