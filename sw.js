// 離線快取＋跨來源隔離標頭（讓 WASM 能用多執行緒；GitHub Pages 無法自訂標頭）。
importScripts('version.js');  // 版本號在 version.js，改那裡就好
const VERSION = `${self.APP_VERSION}+${self.APP_BUILD}`.replace(/[^0-9A-Za-z.+-]/g, '');
const SHELL_CACHE = `vocalmidi-shell-${VERSION}`;
const ASSET_CACHE = 'vocalmidi-assets-v1';        // 模型與執行環境：檔名含版本，長期保存
const SAMPLES_CACHE = 'vocalmidi-samples-v1';     // 真鋼琴取樣：長期保存，不隨 VERSION 更換而清除
const SHELL = ['./', 'index.html', 'song.html', 'style.css', 'app.js', 'worker.js', 'manifest.webmanifest',
  'sing.html', 'sing.css', 'sing-app.js', 'version.js',
  'src/fft.js', 'src/util.js', 'src/resample.js', 'src/separate.js', 'src/pitch.js', 'src/transcribe.js', 'src/tuningMode.js',
  'src/midi.js', 'src/wav.js', 'src/mp4audio.js', 'src/jobstore.js', 'src/editing.js', 'src/synth.js',
  'src/roll.js', 'src/player.js',
  'src/key.js', 'src/latency.js', 'src/sing.js', 'src/sing.worker.js',
  'src/metronome.js', 'src/recorder.js', 'src/takeStore.js',
  'src/singSettings.js', 'src/noiseGate.js', 'src/singLibrary.js', 'src/takeListModel.js', 'src/singExport.js', 'src/zip.js', 'src/native-bridge.js',
  'src/mic/capture.worklet.js', 'src/mic/fftLite.js', 'src/mic/pitch.worker.js', 'src/mic/pitchConfig.js',
  'src/mic/pitchTracker.js', 'src/mic/sampleRate.js', 'src/mic/yin.js',
  'src/range/notes.js', 'src/range/vocalRange.js', 'src/range/rangeMeasure.js', 'src/range/accompanimentRange.js',
  'src/ui/piano.js', 'src/ui/pianoSamples.js', 'src/ui/additivePiano.js', 'src/ui/peakMonitor.js', 'src/ui/pianoDrawer.js',
  'src/ui/rangeChart.js', 'src/ui/metronomeIcon.js', 'src/ui/pitchCanvas.js', 'src/ui/singPianoRoll.js',
  'src/ui/router.js', 'src/ui/tapTempo.js', 'src/ui/noZoom.js', 'src/ui/timeScrollbar.js', 'src/ui/smoothClock.js',
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('vocalmidi-shell-') && key !== SHELL_CACHE) await caches.delete(key);
    }
    // 舊版模型檔（固定分段大小）不再使用，刪掉省空間。
    const assets = await caches.open(ASSET_CACHE);
    for (const req of await assets.keys()) if (req.url.endsWith('.w16.onnx')) await assets.delete(req);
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

async function fromCache(cacheName, request, event) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetch(request);
  // 邊下載邊回傳；快取在背景寫入（不讓頁面等整個檔案下載完）。
  if (res.ok) event.waitUntil(cache.put(request, res.clone()).catch(() => {}));
  return res;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  const big = url.pathname.includes('/models/') || url.pathname.includes('/vendor/');
  const isPianoSample = url.pathname.includes('/samples/piano/');
  event.respondWith((async () => {
    try {
      if (isPianoSample) return isolate(await fromCache(SAMPLES_CACHE, request, event));
      if (big) return isolate(await fromCache(ASSET_CACHE, request, event));
      // 介面檔：先上網拿最新版（3 秒逾時），離線或失敗才用快取。
      const cache = await caches.open(SHELL_CACHE);
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3000);
        const res = await fetch(request, { cache: 'no-cache', signal: controller.signal });
        clearTimeout(timer);
        if (res.ok) { await cache.put(request, res.clone()); return isolate(res); }
      } catch { /* 離線 */ }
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

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (all.length) return all[0].focus();
    return self.clients.openWindow('./');
  })());
});

self.addEventListener('message', (event) => {
  if (event.data === 'version') {
    event.source.postMessage({ type: 'version', version: VERSION, appVersion: self.APP_VERSION, appBuild: self.APP_BUILD });
  }
});
