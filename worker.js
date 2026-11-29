// 背景執行緒：載入模型 → 人聲分離 → 音高分析 → 轉音符 → MIDI。
import { createSeparator, PRESETS, MODEL_RATE } from './src/separate.js';
import { analyze } from './src/pitch.js';
import { transcribe } from './src/transcribe.js';
import { writeMidi } from './src/midi.js';
import { encodeWav } from './src/wav.js';
import { getJob, saveJob, getData, putData, getChunks, putData as putChunk, chunkKey, deletePrefix } from './src/jobstore.js';

const post = (type, data = {}, transfer = []) => self.postMessage({ type, ...data }, transfer);
const now = () => performance.now();
const log = (message) => post('log', { message });

async function fetchModel(url) {
  log(`下載模型 ${url}`);
  const res = await fetch(url);
  log(`模型回應 HTTP ${res.status}，Content-Length ${res.headers.get('Content-Length')}，Content-Encoding ${res.headers.get('Content-Encoding')}`);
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
  log(`模型下載完成 ${(got / 1048576).toFixed(1)} MB`);
  const buf = new Uint8Array(got);
  let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  return buf;
}

async function makeSession(ort, model, backend, dimT) {
  const tries = backend === 'auto' ? ['webgpu', 'wasm'] : [backend];
  let lastError;
  for (const ep of tries) {
    if (ep === 'webgpu' && !('gpu' in navigator)) { lastError = new Error('此瀏覽器沒有 WebGPU'); continue; }
    try {
      log(`建立推論 session：${ep}，執行緒 ${ort.env.wasm.numThreads}`);
      const sep = await createSeparator(ort, model, {
        preset: PRESETS['uvr-mdx-net-voc_ft'], dimT, log,
        recycleFrames: ep === 'webgpu' ? 128 : 0,
        // 關掉記憶體池與預先配置，降低尖峰記憶體（手機分頁上限約 1 GB）。
        sessionOptions: { executionProviders: [ep], graphOptimizationLevel: 'all', enableCpuMemArena: false, enableMemPattern: false },
      });
      return { sep, ep, fallback: lastError ? String(lastError.message || lastError) : null };
    } catch (e) {
      log(`${ep} 失敗：${e && e.message || e}`);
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
  const { rate = MODEL_RATE, backend, modelUrl, jobId } = data;
  let { left, right } = data;
  const dimT = [32, 64, 128, 256].includes(data.dimT) ? data.dimT : 64;
  const timing = {};
  try {
    if (rate !== MODEL_RATE) throw new Error(`取樣率需為 ${MODEL_RATE}`);
    let t = now();
    log(`worker 啟動，跨來源隔離 ${self.crossOriginIsolated}，WebGPU ${'gpu' in navigator}`);
    const job = jobId ? await getJob(jobId) : null;
    if (!left) {
      const input = await getData(`${jobId}:input`);
      if (!input) throw new Error('找不到上次的輸入音訊，請重新選歌');
      ({ left, right } = input);
    }
    const done = jobId ? await getChunks(jobId) : new Map();
    if (done.size) log(`接續上次進度：已完成 ${done.size} 段`);
    const ort = await import('./vendor/ort.webgpu.min.mjs');
    log('onnxruntime 載入完成');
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
    const { sep, ep, fallback } = await makeSession(ort, model, backend, dimT);
    timing.dimT = dimT;
    timing.sessionMs = now() - t;
    const gpu = ep === 'webgpu' ? await gpuInfo() : null;
    post('backend', { ep, fallback, gpu, threads: ort.env.wasm.numThreads });

    t = now();
    let firstChunkMs = null, computed = 0;
    const started = now();
    const total = sep.core.chunkCount(left.length);
    if (job) await saveJob({ ...job, status: 'running', total, done: done.size });
    const { vocals, music } = await sep.separate(left, right, {
      cached: (k) => done.get(k) || null,
      onChunk: async (k, L, R) => {
        if (!jobId) return;
        await putChunk(chunkKey(jobId, k), [L, R]);
        if (job) await saveJob({ ...job, status: 'running', total, done: k + 1 });
      },
      onProgress: (n, tot, tm, fromCache) => {
        if (!fromCache) { computed++; if (computed === 1) firstChunkMs = now() - started; }
        post('progress', { stage: 'separate', done: n, total: tot, elapsed: now() - started, computed, resumed: done.size });
        timing.split = tm;
      },
    });
    timing.separateMs = now() - t;
    timing.firstChunkMs = firstChunkMs;
    timing.chunks = total;
    timing.resumedChunks = done.size;

    post('progress', { stage: 'analyze', done: 0, total: 1 });
    t = now();
    const curve = analyze(vocals[0], vocals[1], rate);
    const { notes, tuning } = transcribe(curve);
    timing.analyzeMs = now() - t;
    const midi = writeMidi(notes);

    t = now();
    const vocalWav = encodeWav(vocals, rate), musicWav = encodeWav(music, rate);
    timing.encodeMs = now() - t;
    if (sep.session && sep.session.release) await sep.session.release();
    const result = { timing, notes, tuning, midi, vocalWav, musicWav, curve: { midi: curve.midi, frameSeconds: 0.01 } };
    if (jobId) {
      try {
        await putData(`${jobId}:result`, result);
        await saveJob({ ...job, status: 'done', total, done: total });
        await deletePrefix(`${jobId}:chunk:`);
        await deletePrefix(`${jobId}:input`);
      } catch (e) { log(`結果存檔失敗：${e.message}`); }
    }
    post('done', result, [midi.buffer, vocalWav.buffer, musicWav.buffer, curve.midi.buffer]);
  } catch (e) {
    post('error', { message: String(e && e.message || e), timing });
  }
};
