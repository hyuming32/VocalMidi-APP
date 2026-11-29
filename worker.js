// 背景執行緒：載入模型 → 人聲分離 → 音高分析 → 轉音符 → MIDI。
import { createSeparator, PRESETS, MODEL_RATE } from './src/separate.js';
import { analyze } from './src/pitch.js';
import { transcribe } from './src/transcribe.js';
import { writeMidi } from './src/midi.js';
import { encodeWav } from './src/wav.js';

const post = (type, data = {}, transfer = []) => self.postMessage({ type, ...data }, transfer);
const now = () => performance.now();

async function fetchModel(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`模型下載失敗（HTTP ${res.status}）`);
  // Content-Length 可能是壓縮後的大小（伺服器用 gzip 傳送），只拿來估進度，不能拿來配置緩衝區。
  const total = Number(res.headers.get('Content-Length')) || 0;
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader(), parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    post('progress', { stage: 'model', done: got, total: Math.max(total, got) });
  }
  const buf = new Uint8Array(got);
  let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  return buf;
}

async function makeSession(ort, model, backend) {
  const tries = backend === 'auto' ? ['webgpu', 'wasm'] : [backend];
  let lastError;
  for (const ep of tries) {
    if (ep === 'webgpu' && !('gpu' in navigator)) { lastError = new Error('此瀏覽器沒有 WebGPU'); continue; }
    try {
      const sep = await createSeparator(ort, model, {
        preset: PRESETS['uvr-mdx-net-voc_ft'],
        sessionOptions: { executionProviders: [ep], graphOptimizationLevel: 'all' },
      });
      return { sep, ep, fallback: lastError ? String(lastError.message || lastError) : null };
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

async function gpuInfo() {
  try {
    if (!('gpu' in navigator)) return null;
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return '沒有可用的 GPU adapter';
    const info = adapter.info || {};
    return [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(' / ') || '有 WebGPU';
  } catch (e) { return `WebGPU 錯誤：${e.message}`; }
}

self.onmessage = async ({ data }) => {
  if (data.type !== 'run') return;
  const { left, right, rate, backend, modelUrl } = data;
  const timing = {};
  try {
    if (rate !== MODEL_RATE) throw new Error(`取樣率需為 ${MODEL_RATE}`);
    let t = now();
    const ort = await import('./vendor/ort.webgpu.min.mjs');
    ort.env.wasm.wasmPaths = new URL('./vendor/', self.location.href).href;
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
    timing.runtimeMs = now() - t;

    post('progress', { stage: 'model', done: 0, total: 1 });
    t = now();
    const model = await fetchModel(modelUrl);
    timing.modelLoadMs = now() - t;
    timing.modelMB = model.byteLength / 1048576;

    post('progress', { stage: 'session', done: 0, total: 1 });
    t = now();
    const { sep, ep, fallback } = await makeSession(ort, model, backend);
    timing.sessionMs = now() - t;
    const gpu = ep === 'webgpu' ? await gpuInfo() : null;
    post('backend', { ep, fallback, gpu, threads: ort.env.wasm.numThreads });

    t = now();
    let firstChunkMs = null;
    const started = now();
    const { vocals, music } = await sep.separate(left, right, {
      onProgress: (done, total, tm) => {
        if (done === 1) firstChunkMs = now() - started;
        post('progress', { stage: 'separate', done, total, elapsed: now() - started });
        timing.split = tm;
      },
    });
    timing.separateMs = now() - t;
    timing.firstChunkMs = firstChunkMs;
    timing.chunks = sep.core.chunkCount(left.length);

    post('progress', { stage: 'analyze', done: 0, total: 1 });
    t = now();
    const curve = analyze(vocals[0], vocals[1], rate);
    const { notes, tuning } = transcribe(curve);
    timing.analyzeMs = now() - t;
    const midi = writeMidi(notes);

    t = now();
    const vocalWav = encodeWav(vocals, rate), musicWav = encodeWav(music, rate);
    timing.encodeMs = now() - t;
    if (sep.session.release) await sep.session.release();
    post('done', {
      timing, notes, tuning, midi, vocalWav, musicWav,
      curve: { midi: curve.midi, frameSeconds: 0.01 },
    }, [midi.buffer, vocalWav.buffer, musicWav.buffer, curve.midi.buffer]);
  } catch (e) {
    post('error', { message: String(e && e.message || e), timing });
  }
};
