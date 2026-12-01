// 手機實測版介面：選歌 → 解碼 → 交給 worker 處理 → 顯示結果與實測報告。
import './src/ui/noZoom.js';
import { MODEL_RATE } from './src/separate.js';
import { isIsoMedia, extractAac } from './src/mp4audio.js';
import { newJobId, saveJob, putData, getData, latestJob, deleteJob, deleteOtherJobs } from './src/jobstore.js';
import { NoteEditor, MIN_LENGTH } from './src/editing.js';
import { writeMidi } from './src/midi.js';
import { PianoRoll } from './src/roll.js';
import { Player } from './src/player.js';

const MODEL_URL = 'models/UVR-MDX-NET-Voc_FT.w16d.onnx';
const VENDOR = ['vendor/ort.webgpu.min.mjs', 'vendor/ort-wasm-simd-threaded.asyncify.mjs', 'vendor/ort-wasm-simd-threaded.asyncify.wasm'];
const MAX_SECONDS = 15 * 60;
const $ = (id) => document.getElementById(id);
const fmt = (ms) => ms == null ? '-' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} 秒`;
const fmtClock = (s) => { s = Math.max(0, Math.floor(s || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

let file = null, worker = null, wakeLock = null, result = null, lastReport = '';
let editor = null, roll = null, player = null, saveTimer = null, currentJobId = null;
const logLines = [], t0 = performance.now();
function log(message) {
  const line = `${((performance.now() - t0) / 1000).toFixed(1).padStart(6)}s ${message}`;
  logLines.push(line);
  if (logLines.length > 300) logLines.shift();
  try { localStorage.setItem('vocalmidi-log', JSON.stringify(logLines.slice(-150))); } catch { /* 空間不足 */ }
  const el = $('log');
  if (el) { el.textContent = (previousLog ? `--- 上次的紀錄（頁面重載前）---\n${previousLog}\n--- 這次 ---\n` : '') + logLines.join('\n'); el.scrollTop = el.scrollHeight; }
}
// 分頁因記憶體不足被重載時，保留上次的紀錄，方便回報。
let previousLog = '';
try {
  const saved = JSON.parse(localStorage.getItem('vocalmidi-log') || '[]');
  if (saved.length && !saved[saved.length - 1].includes('done') && !saved[saved.length - 1].includes('失敗')) previousLog = saved.join('\n');
} catch { /* 無 */ }
addEventListener('error', (e) => log(`錯誤：${e.message}`));
addEventListener('unhandledrejection', (e) => log(`未處理錯誤：${e.reason && e.reason.message || e.reason}`));
let lastProgress = 0, watchdog = null, lastStage = null;

// ---------- Service worker（離線＋多執行緒） ----------
async function setupServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register('sw.js');
    // 第一次安裝後，頁面要由 service worker 接手才會有跨來源隔離（多執行緒），重新載入一次。
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      const last = Number(sessionStorage.getItem('updated') || 0);
      if (hadController && Date.now() - last > 10000) { sessionStorage.setItem('updated', String(Date.now())); location.reload(); }
    });
    reg.update().catch(() => {});
    if (!navigator.serviceWorker.controller) {
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!sessionStorage.getItem('reloaded')) { sessionStorage.setItem('reloaded', '1'); location.reload(); }
      });
    } else if (!crossOriginIsolated && !sessionStorage.getItem('reloaded')) {
      sessionStorage.setItem('reloaded', '1'); location.reload(); return;
    }
    navigator.serviceWorker.addEventListener('message', (e) => { if (e.data?.type === 'version') $('version').textContent = e.data.version; });
    (reg.active || reg.installing || reg.waiting)?.postMessage?.('version');
    navigator.serviceWorker.controller?.postMessage('version');
  } catch (e) { console.warn('service worker', e); }
}

async function environment() {
  const parts = [];
  if (/\bLine\/|FBAN|FBAV|Instagram|MicroMessenger/i.test(navigator.userAgent)) {
    parts.push('⚠️ 你正在 App 內建的瀏覽器裡（例如 LINE）：速度較慢、無法離線。請用右上角選單「用 Safari／Chrome 開啟」');
  }
  parts.push('gpu' in navigator ? 'WebGPU：有' : 'WebGPU：無（只能用 CPU）');
  parts.push(`跨來源隔離：${crossOriginIsolated ? '是（多執行緒）' : '否（單執行緒）'}`);
  parts.push(`CPU 核心：${navigator.hardwareConcurrency || '?'}`);
  if (navigator.deviceMemory) parts.push(`記憶體：約 ${navigator.deviceMemory} GB`);
  try {
    const cache = await caches.open('vocalmidi-assets-v1');
    const have = await cache.match(MODEL_URL, { ignoreSearch: true });
    parts.push(have ? '模型：已下載（可離線）' : '模型：尚未下載（第一次處理時下載約 60 MB）');
  } catch { /* 沒有 Cache API */ }
  $('env').textContent = parts.join('　·　');
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
}

// ---------- 解碼 ----------
function decodeBytes(buf) {
  const ctx = new OfflineAudioContext(2, MODEL_RATE, MODEL_RATE);
  return new Promise((ok, fail) => {
    const p = ctx.decodeAudioData(buf, ok, (e) => fail(e || new Error('無法解碼')));
    if (p && p.catch) p.catch(fail);
  });
}

const VIDEO = /\.(mp4|m4v|mov|3gp)$/i;

async function decodeVideo(f, limitSeconds) {
  const { m4a, aac, skipSeconds, fragmented } = await extractAac(f, null, limitSeconds || 0);
  log(`影片聲音軌：AAC ${(aac.length / 1048576).toFixed(1)} MB${fragmented ? '（分段式 MP4）' : ''}，編碼延遲 ${(skipSeconds * 1000).toFixed(0)} ms`);
  if (m4a) {
    try {
      return { audio: await decodeBytes(m4a.buffer), skip: 0 };          // 編輯清單由解碼器處理
    } catch (e) {
      log(`M4A 解碼失敗：${e && e.message || e}，改用 ADTS`);
    }
  }
  const audio = await decodeBytes(aac.buffer.slice(aac.byteOffset, aac.byteOffset + aac.byteLength));
  return { audio, skip: Math.round(skipSeconds * MODEL_RATE) };
}

async function decode(f, limitSeconds) {
  let audio = null, firstError = null, skip = 0;
  // 影片：先只取出聲音軌（不必把整部影片讀進記憶體），失敗再整檔交給瀏覽器解碼。
  const iso = await isIsoMedia(f).catch(() => false);
  if (iso && VIDEO.test(f.name)) {
    try {
      $('stage').textContent = '從影片取出聲音…';
      ({ audio, skip } = await decodeVideo(f, limitSeconds));
    } catch (e) { firstError = e; log(`影片聲音擷取失敗：${e.message}`); }
  }
  if (!audio) {
    try {
      audio = await decodeBytes(await f.arrayBuffer());
    } catch (e) {
      log(`瀏覽器解碼失敗：${e && e.message || e}`);
      if (iso && !firstError) {
        try {
          ({ audio, skip } = await decodeVideo(f, limitSeconds));
        } catch (e2) { firstError = e2; }
      }
      if (!audio) {
        const why = firstError ? `（${firstError.message || firstError}）` : '';
        throw new Error(`無法讀取這個檔案的聲音${why}。可用 MP3、M4A、WAV、AAC，或聲音為 AAC 的 MP4／MOV 影片。`);
      }
    }
  }
  if (audio.sampleRate !== MODEL_RATE) throw new Error(`解碼後取樣率為 ${audio.sampleRate}`);
  skip = Math.min(skip, audio.length);
  const total = (audio.length - skip) / MODEL_RATE;
  const seconds = Math.min(total, limitSeconds || MAX_SECONDS, MAX_SECONDS);
  const n = Math.floor(seconds * MODEL_RATE);
  const left = audio.getChannelData(0).slice(skip, skip + n);
  const right = (audio.numberOfChannels > 1 ? audio.getChannelData(1) : audio.getChannelData(0)).slice(skip, skip + n);
  return { left, right, seconds, total };
}

// ---------- 畫面保持開啟 ----------
async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
    else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { /* 不支援或被拒 */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && worker && !wakeLock) keepAwake(true);
});

// ---------- 處理 ----------
const STAGES = { model: '下載／讀取模型', session: '初始化推論引擎', separate: '分離人聲', analyze: '分析音高、轉音符' };

async function start() {
  if (!file) return;
  askNotificationPermission();
  $('start').disabled = true;
  $('resume').classList.add('hidden');
  showWork();
  $('stage').textContent = '解碼音訊…';
  const info = { file: file.name, sizeMB: file.size / 1048576, backendRequest: $('backend').value };
  try {
    log(`開始：${file.name}（${info.sizeMB.toFixed(1)} MB，${file.type || '未知類型'}），版本 ${$('version').textContent}`);
    let t = performance.now();
    const { left, right, seconds, total } = await decode(file, Number($('limit').value));
    log(`解碼完成：${seconds.toFixed(1)} 秒`);
    info.decodeMs = performance.now() - t;
    info.seconds = seconds; info.totalSeconds = total;
    const mobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
    const chosen = Number($('segment')?.value);
    info.dimT = [32, 64, 128, 256].includes(chosen) ? chosen : (mobile ? 64 : 256);   // 'auto' 或讀不到時用預設
    log(`分段選項值：${JSON.stringify($('segment')?.value)}，分段大小 ${info.dimT}`);
    info.backend = info.backendRequest;
    if (info.backend === 'auto' && /iPhone|iPad|iPod/.test(navigator.userAgent)) { info.backend = 'wasm'; log('iPhone／iPad：自動改用 CPU（GPU 目前會崩潰）'); }
    // 存下工作與輸入音訊：頁面被系統關掉也能從上次的段落接著做。
    info.jobId = newJobId();
    try {
      await deleteOtherJobs(info.jobId);
      await putData(`${info.jobId}:input`, { left, right });
      await saveJob({ id: info.jobId, status: 'running', info, created: Date.now() });
      log('已建立可接續的工作');
    } catch (e) { log(`無法保存進度（${e.message}），這次無法接續`); info.jobId = null; }
    runWorker({ left, right }, info, [left.buffer, right.buffer]);
  } catch (e) { fail(e, info); }
}

async function resumeJob(job) {
  askNotificationPermission();
  $('resume').classList.add('hidden');
  $('start').disabled = true;
  showWork();
  const info = { ...job.info, resumed: true };
  log(`接續工作：${info.file}（${job.done || 0}/${job.total || '?'} 段已完成）`);
  runWorker({}, info, []);
}

function showWork() {
  $('result').classList.add('hidden');
  $('work').classList.remove('hidden');
  $('bar').removeAttribute('value');
  $('eta').textContent = '';
}

async function runWorker(audio, info, transfer) {
  await keepAwake(true);
  const wallStart = performance.now();
  worker = new Worker('worker.js', { type: 'module' });
  worker.onerror = (e) => fail(new Error(e.message || 'worker 錯誤'), info);
  lastProgress = Date.now(); lastStage = null;
  clearInterval(watchdog);
  watchdog = setInterval(() => {
    const idle = (Date.now() - lastProgress) / 1000;
    if (worker && idle > 90) $('eta').textContent = `已經 ${idle.toFixed(0)} 秒沒有進度。可能是記憶體不足被系統停止，請按「停止」後到下方複製診斷紀錄。`;
  }, 5000);
  worker.onmessageerror = () => log('worker 訊息錯誤');
  worker.onmessage = ({ data }) => {
    lastProgress = Date.now();
    if (data.type === 'log') { log(`[worker] ${data.message}`); return; }
    if (data.type !== 'progress') log(`${data.type} ${data.ep || ''} ${data.message || ''}`);
    else if (data.stage !== lastStage) { lastStage = data.stage; log(`階段：${STAGES[data.stage] || data.stage}`); }
    else if (data.stage === 'separate' && data.computed) log(`分離 ${data.done}/${data.total}，已用 ${fmt(data.elapsed)}`);
    if (data.type === 'progress') {
      $('stage').textContent = STAGES[data.stage] || data.stage;
      if (data.total > 1) { $('bar').max = data.total; $('bar').value = data.done; } else $('bar').removeAttribute('value');
      if (data.stage === 'model' && data.total > 1) $('eta').textContent = `${(data.done / 1048576).toFixed(1)} / ${(data.total / 1048576).toFixed(1)} MB`;
      if (data.stage === 'separate') {
        const pct = Math.round(100 * data.done / data.total);
        document.title = `(${pct}%) VocalMIDI`;
        if (data.computed) {
          const remain = data.elapsed / data.computed * (data.total - data.done);
          const at = new Date(Date.now() + remain).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          $('eta').textContent = `第 ${data.done}/${data.total} 段（${pct}%）· 預估還要 ${fmt(remain)}，約 ${at} 完成` +
            (data.resumed ? ` · 接續上次的 ${data.resumed} 段` : '');
        }
      }
    } else if (data.type === 'backend') {
      Object.assign(info, { ep: data.ep, fallback: data.fallback, gpu: data.gpu, threads: data.threads });
      $('stage').textContent = `分離人聲（${data.ep === 'webgpu' ? 'GPU' : 'CPU'}）`;
    } else if (data.type === 'done') {
      info.wallMs = performance.now() - wallStart;
      finish(data, info);
      notifyDone(info, data);
    } else if (data.type === 'error') {
      fail(new Error(data.message), { ...info, ...data.timing });
    }
  };
  worker.postMessage({ type: 'run', ...audio, rate: MODEL_RATE, backend: info.backend, dimT: info.dimT, jobId: info.jobId,
    modelUrl: new URL(MODEL_URL, location.href).href }, transfer);
}

// ---------- 完成提示 ----------
function askNotificationPermission() {
  try {
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
  } catch { /* 不支援 */ }
}

async function notifyDone(info, data) {
  document.title = '✅ 完成 · VocalMIDI';
  try { navigator.vibrate?.([200, 100, 200]); } catch { /* 無 */ }
  try {
    const ctx = new AudioContext();
    for (const [f, at] of [[880, 0], [1175, 0.15], [1568, 0.3]]) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = f; g.gain.setValueAtTime(0.2, ctx.currentTime + at);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + at + 0.4);
      o.connect(g).connect(ctx.destination); o.start(ctx.currentTime + at); o.stop(ctx.currentTime + at + 0.45);
    }
    setTimeout(() => ctx.close(), 1500);
  } catch { /* 無 */ }
  try {
    if ('Notification' in window && Notification.permission === 'granted') {
      const reg = await navigator.serviceWorker?.ready;
      const body = `${info.file}：${data.notes.length} 個音符`;
      if (reg?.showNotification) await reg.showNotification('VocalMIDI 處理完成', { body, icon: 'icons/icon-192.png', tag: 'vocalmidi-done' });
      else new Notification('VocalMIDI 處理完成', { body });
      log('已送出完成通知');
    }
  } catch (e) { log(`通知失敗：${e.message}`); }
}

// ---------- 啟動時：接續未完成的工作，或顯示上次結果 ----------
async function checkSavedJob() {
  let job = null;
  try { job = await latestJob(); } catch (e) { log(`讀取保存的工作失敗：${e.message}`); return; }
  if (!job) return;
  const i = job.info || {};
  if (job.status === 'running') {
    $('resumeText').textContent = `上次的「${i.file}」還沒處理完（已完成 ${job.done || 0}/${job.total || '?'} 段）。可以從中斷的地方繼續。`;
    $('resumeGo').textContent = '繼續處理';
    $('resumeGo').onclick = () => resumeJob(job);
  } else if (job.status === 'done') {
    $('resumeText').textContent = `上次處理完成的「${i.file}」結果還在。`;
    $('resumeGo').textContent = '查看結果';
    $('resumeGo').onclick = async () => {
      const result = await getData(`${job.id}:result`);
      if (!result) { $('resumeText').textContent = '找不到上次的結果。'; return; }
      $('resume').classList.add('hidden');
      file = { name: i.file };
      finish(result, { ...i, restored: true });
    };
  } else return;
  $('resumeDrop').onclick = async () => { await deleteJob(job.id); $('resume').classList.add('hidden'); log('已刪除上次的工作'); };
  $('resume').classList.remove('hidden');
}

function stopWorker() {
  clearInterval(watchdog);
  if (!document.title.startsWith('✅')) document.title = 'VocalMIDI 實測版';
  if (worker) { worker.terminate(); worker = null; }
  keepAwake(false);
  $('start').disabled = !file;
}

function fail(error, info) {
  log(`失敗：${error.message}`);
  stopWorker();
  $('work').classList.add('hidden');
  $('result').classList.remove('hidden');
  $('summary').innerHTML = `<p><b>失敗：</b>${error.message}</p>`;
  lastReport = report(info, null, error);
  $('report').textContent = lastReport;
}

async function finish(data, info) {
  stopWorker();
  player?.dispose();
  roll?.dispose();
  clearTimeout(saveTimer);
  result = data;
  currentJobId = info.jobId || null;

  let initialNotes = data.notes;
  if (info.restored && currentJobId) {
    try {
      const saved = await getData(`${currentJobId}:edits`);
      if (saved && Array.isArray(saved.notes)) initialNotes = saved.notes;
    } catch (e) { log(`讀取已編輯音符失敗：${e.message}`); }
  }
  editor = new NoteEditor(initialNotes, data.notes);
  window.__editor = editor;

  $('work').classList.add('hidden');
  $('result').classList.remove('hidden');
  const t = data.timing;
  const computed = Math.max(1, (t.chunks || 1) - (t.resumedChunks || 0));
  const fullMs = t.separateMs / computed * (t.chunks || 1);        // 換算成整段都在這次算的時間
  const rtf = fullMs / 1000 / info.seconds;
  const perMin = fullMs / info.seconds * 60;
  $('summary').innerHTML = `
    <p class="big" id="noteCount"></p>
    ${info.restored ? '<p>（上次保存的結果）</p>' : `
    <p>分離 ${info.seconds.toFixed(0)} 秒的音訊${t.resumedChunks ? `（其中 ${t.resumedChunks} 段是接續上次的）` : ''}，
    速度相當於每 1 分鐘歌曲約 <b>${fmt(perMin)}</b>（${info.ep === 'webgpu' ? 'GPU' : 'CPU'}）；一首 4 分鐘的歌估計約 <b>${fmt(perMin * 4)}</b>。</p>`}`;
  updateSummary();

  const duration = info.seconds || 1;
  const updateTime = (sec) => { $('timeDisplay').textContent = `${fmtClock(sec)} / ${fmtClock(duration)}`; };
  updateTime(0);

  player = new Player({
    vocalWav: data.vocalWav,
    musicWav: data.musicWav,
    duration,
    getNotes: () => editor.notes,
    onTick: (sec) => {
      updateTime(sec);
      roll?.setPlayhead(sec, { autoScroll: player.playing });
      updateToolbar();
    },
    onStateChange: (playing) => { $('playBtn').textContent = playing ? '⏸ 暫停' : '▶ 播放'; },
  });
  player.mode = $('playMode').value;

  roll = new PianoRoll($('roll'), {
    editor,
    curve: data.curve,
    duration,
    onChange: () => updateToolbar(),
    onPlayheadChange: (sec) => {
      player.seek(sec);
      updateTime(sec);
      updateToolbar();
    },
  });
  window.__roll = roll;
  updateToolbar();

  lastReport = report(info, data, null, rtf);
  $('report').textContent = lastReport;
  environment();
  if (!info.restored) $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function updateSummary() {
  const el = $('noteCount');
  if (!el || !editor) return;
  el.innerHTML = `${editor.notes.length} 個音符` + (editor.edited ? ' <span class="edited-tag">（已編輯）</span>' : '');
}

function updateToolbar() {
  if (!editor || !roll) return;
  const sel = [...roll.selected].filter((i) => i >= 0 && i < editor.notes.length);
  const hasSel = sel.length > 0;
  for (const id of ['semiUp', 'semiDown', 'octUp', 'octDown', 'deleteBtn']) $(id).disabled = !hasSel;
  $('mergeBtn').disabled = sel.length < 2;
  let canSplit = false;
  if (sel.length === 1) {
    const n = editor.notes[sel[0]];
    canSplit = n.start + MIN_LENGTH <= roll.playhead && roll.playhead <= n.end - MIN_LENGTH;
  }
  $('splitBtn').disabled = !canSplit;
  $('undoBtn').disabled = !editor.canUndo;
  $('redoBtn').disabled = !editor.canRedo;
  $('revertBtn').disabled = !editor.edited;
  $('multiBtn').classList.toggle('active', roll.multiSelect);
  $('multiBtn').setAttribute('aria-pressed', String(roll.multiSelect));
}

function scheduleSave() {
  if (!currentJobId || !editor) return;
  clearTimeout(saveTimer);
  const jobId = currentJobId;
  const notes = editor.notes;
  saveTimer = setTimeout(() => {
    putData(`${jobId}:edits`, { notes, saved: Date.now() }).catch((e) => log(`自動儲存失敗：${e.message}`));
  }, 500);
}

function afterEdit(newSel) {
  if (Array.isArray(newSel)) roll.selected = new Set(newSel);
  player?.markMidiDirty();
  roll?.draw();
  updateSummary();
  updateToolbar();
  scheduleSave();
}

function report(info, data, error, rtf) {
  const t = { ...(data ? data.timing : {}), ...info };
  const lines = [
    `VocalMIDI 實測版 ${$('version').textContent}`,
    `時間：${new Date().toLocaleString()}`,
    `裝置：${navigator.userAgent}`,
    `CPU 核心：${navigator.hardwareConcurrency || '?'}　記憶體：${navigator.deviceMemory || '?'} GB　跨來源隔離：${crossOriginIsolated}`,
    `安裝成 App：${matchMedia('(display-mode: standalone)').matches || navigator.standalone ? '是' : '否'}`,
    `要求計算方式：${info.backendRequest}　實際：${t.ep || '-'}　執行緒：${t.threads ?? '-'}　分段大小：${info.dimT ?? '-'}`,
    t.fallback ? `GPU 失敗原因：${t.fallback}` : null,
    t.gpu ? `GPU：${t.gpu}` : null,
    `檔案：${info.file}（${info.sizeMB?.toFixed(1)} MB）　全長 ${info.totalSeconds?.toFixed(1) ?? '-'} 秒　處理 ${info.seconds?.toFixed(1) ?? '-'} 秒`,
    `解碼：${fmt(t.decodeMs)}　載入執行環境：${fmt(t.runtimeMs)}　讀取模型：${fmt(t.modelLoadMs)}（${t.modelMB?.toFixed(1) ?? '-'} MB）　初始化：${fmt(t.sessionMs)}`,
    `分離：${fmt(t.separateMs)}（${t.chunks ?? '-'} 段${t.resumedChunks ? `，接續上次 ${t.resumedChunks} 段` : ''}，第一段 ${fmt(t.firstChunkMs)}）` + (rtf ? `　即時倍率 ${rtf.toFixed(2)}x` : ''),
    t.split ? `　其中 STFT ${fmt(t.split.stft)}　模型 ${fmt(t.split.model)}　iSTFT ${fmt(t.split.istft)}` : null,
    `音高＋轉音符：${fmt(t.analyzeMs)}　WAV 輸出：${fmt(t.encodeMs)}　總計：${fmt(t.wallMs)}`,
    data ? `音符：${data.notes.length}　調音偏移：${(data.tuning * 100).toFixed(1)} cents` : null,
    performance.memory ? `JS 記憶體：${(performance.memory.usedJSHeapSize / 1048576).toFixed(0)} MB（上限 ${(performance.memory.jsHeapSizeLimit / 1048576).toFixed(0)} MB）` : null,
    error ? `錯誤：${error.message}` : null,
    '--- 診斷紀錄 ---', ...logLines,
  ];
  return lines.filter(Boolean).join('\n');
}

// ---------- 存檔／分享 ----------
async function save(bytes, name, type) {
  const f = new File([bytes], name, { type });
  if (navigator.canShare && navigator.canShare({ files: [f] })) {
    try { await navigator.share({ files: [f] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(f); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
const stem = () => (file?.name || 'song').replace(/\.[^.]+$/, '');

$('file').addEventListener('change', (e) => {
  file = e.target.files[0] || null;
  $('fileLabel').textContent = file ? `${file.name}（${(file.size / 1048576).toFixed(1)} MB）` : '選擇歌曲或影片…';
  $('start').disabled = !file;
});
$('start').addEventListener('click', start);
$('stop').addEventListener('click', () => { log('使用者停止'); stopWorker(); $('work').classList.add('hidden'); });
$('copyLog').addEventListener('click', async () => {
  const textOut = [`VocalMIDI ${$('version').textContent}`, navigator.userAgent, `跨來源隔離：${crossOriginIsolated}`,
    ...(previousLog ? ['--- 上次的紀錄（頁面重載前）---', previousLog, '--- 這次 ---'] : []), ...logLines].join('\n');
  try { await navigator.clipboard.writeText(textOut); $('copyLog').textContent = '已複製'; } catch { /* 手動選取 */ }
  setTimeout(() => { $('copyLog').textContent = '複製診斷紀錄'; }, 2000);
});
$('playBtn').addEventListener('click', () => player && roll && player.toggle(roll.playhead));
$('playMode').addEventListener('change', () => player?.setMode($('playMode').value));
$('multiBtn').addEventListener('click', () => { if (!roll) return; roll.multiSelect = !roll.multiSelect; updateToolbar(); });
$('semiUp').addEventListener('click', () => { if (!editor || !roll) return; const r = editor.transpose([...roll.selected], 1); if (r) afterEdit(r); });
$('semiDown').addEventListener('click', () => { if (!editor || !roll) return; const r = editor.transpose([...roll.selected], -1); if (r) afterEdit(r); });
$('octUp').addEventListener('click', () => { if (!editor || !roll) return; const r = editor.transpose([...roll.selected], 12); if (r) afterEdit(r); });
$('octDown').addEventListener('click', () => { if (!editor || !roll) return; const r = editor.transpose([...roll.selected], -12); if (r) afterEdit(r); });
$('splitBtn').addEventListener('click', () => {
  if (!editor || !roll || roll.selected.size !== 1) return;
  const [idx] = [...roll.selected];
  const r = editor.split(idx, roll.playhead);
  if (r) afterEdit([r[1]]);
});
$('mergeBtn').addEventListener('click', () => { if (!editor || !roll) return; const r = editor.merge([...roll.selected]); if (r) afterEdit(r); });
$('deleteBtn').addEventListener('click', () => { if (!editor || !roll) return; const r = editor.delete([...roll.selected]); if (r) afterEdit(r); });
$('undoBtn').addEventListener('click', () => { if (editor?.undo()) { roll.clearSelection(); afterEdit(); } });
$('redoBtn').addEventListener('click', () => { if (editor?.redo()) { roll.clearSelection(); afterEdit(); } });
$('revertBtn').addEventListener('click', () => {
  if (editor?.edited && confirm('確定要還原全部編輯嗎？')) {
    if (editor.revert()) { roll.clearSelection(); afterEdit(); }
  }
});

$('saveMidi').addEventListener('click', () => {
  if (!result) return;
  const bytes = editor ? writeMidi(editor.notes, { name: stem() }) : result.midi;
  save(bytes, `${stem()}_melody.mid`, 'audio/midi');
});
$('saveVocal').addEventListener('click', () => result && save(result.vocalWav, `${stem()}_vocal.wav`, 'audio/wav'));
$('saveMusic').addEventListener('click', () => result && save(result.musicWav, `${stem()}_music.wav`, 'audio/wav'));
$('copyReport').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(lastReport); $('copyReport').textContent = '已複製'; }
  catch { const r = document.createRange(); r.selectNodeContents($('report')); getSelection().removeAllRanges(); getSelection().addRange(r); }
  setTimeout(() => { $('copyReport').textContent = '複製報告'; }, 2000);
});

setupServiceWorker().then(environment);
checkSavedJob();
if (previousLog) { $('log').textContent = `--- 上次的紀錄（頁面重載前）---\n${previousLog}`; $('log').closest('details').open = true; }
