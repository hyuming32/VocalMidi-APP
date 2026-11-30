/**
 * 「唱歌轉 MIDI」單頁應用程式（sing.html）：
 * Hash 路由：#home、#setup、#settings、#calibrate、#record、#edit/<id>、#export/<id>。
 */
import {
  DEFAULT_SETTINGS,
  LIT_SWATCHES,
  NEEDLE_SWATCHES,
  isColorTooClose,
  loadSettings,
  saveSettings,
  updateSettings,
} from './src/singSettings.js';
import * as singLibrary from './src/singLibrary.js';
import { buildExport, buildExportFileBase } from './src/singExport.js';
import { parseHash, formatHash } from './src/ui/router.js';
import { createTapTempo } from './src/ui/tapTempo.js';
import { createPianoPanel, renderPianoPreviewSvg } from './src/ui/piano.js';
import { createMetronomeButton } from './src/ui/metronomeIcon.js';
import { createPitchCanvas } from './src/ui/pitchCanvas.js';
import { SingPianoRoll } from './src/ui/singPianoRoll.js';
import { MicPermissionError, SingRecorder, calibrate, startMicPreview } from './src/recorder.js';
import { Metronome } from './src/metronome.js';
import * as takeStore from './src/takeStore.js';
import { NoteEditor, MIN_LENGTH } from './src/editing.js';
import { Player } from './src/player.js';
import { encodeWav } from './src/wav.js';
import { detectKey } from './src/key.js';

const appEl = document.getElementById('app');

let currentCleanup = null;
let renderSeq = 0;
let sessionNotice = '';
let calibrationAttemptedInSession = false;
let lastDiagnostics = null;
const appLogs = [];

function pushLog(msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  appLogs.push(`[${ts}] ${msg}`);
  if (appLogs.length > 100) appLogs.shift();
}

window.addEventListener('error', (ev) => pushLog(`錯誤：${ev.message}`));
window.addEventListener('unhandledrejection', (ev) => {
  pushLog(`未處理拒絕：${ev.reason?.message || String(ev.reason)}`);
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

// ---------- 共用小工具 ----------

const SVG_ICONS = {
  back: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#2f6fed" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 6 9 12 15 18"></polyline></svg>`,
  gear: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#3b4456" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>`,
  mic: `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#2f6fed" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"></rect><path d="M5 10a7 7 0 0 0 14 0"></path><line x1="12" y1="17" x2="12" y2="22"></line></svg>`,
  micSm: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#5b6476" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"></rect><path d="M5 10a7 7 0 0 0 14 0"></path><line x1="12" y1="17" x2="12" y2="22"></line></svg>`,
  music: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#5b6476" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>`,
  chevronRight: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#8a93a6" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 6 15 12 9 18"></polyline></svg>`,
  checkOk: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#1a7f43" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="5 12 10 17 19 7"></polyline></svg>`,
  warnTri: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#9a6200" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 2 20h20z"></path><line x1="12" y1="10" x2="12" y2="14"></line><line x1="12" y1="17" x2="12" y2="17.1"></line></svg>`,
  infoCircle: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#9a6200" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><line x1="12" y1="8" x2="12" y2="13"></line><line x1="12" y1="16.5" x2="12" y2="16.6"></line></svg>`,
  play: `<svg width="18" height="18" viewBox="0 0 24 24" fill="#ffffff" aria-hidden="true"><path d="M7 4.5v15l13-7.5z"></path></svg>`,
  pause: `<svg width="18" height="18" viewBox="0 0 24 24" fill="#ffffff" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"></rect><rect x="14" y="4" width="4" height="16" rx="1"></rect></svg>`,
  download: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11"></path><polyline points="7 10 12 15 17 10"></polyline><path d="M5 20h14"></path></svg>`,
  share: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V4"></path><polyline points="7 9 12 4 17 9"></polyline><path d="M5 13v6a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-6"></path></svg>`,
  pencil: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#5b6476" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>`,
};

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function fmtDateShort(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}/${dd} ${hh}:${mi}`;
}

function fmtBpm(bpm) {
  const n = Number(bpm) || 96;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function defaultTakeTitle() {
  const d = new Date();
  return `哼唱 ${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function navigate(view, id) {
  const target = formatHash({ view, id });
  if (window.location.hash === target) {
    void renderRoute();
  } else {
    window.location.hash = target;
  }
}

function runWorkerAnalysis(samples, rate, options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./src/sing.worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (ev) => {
      const msg = ev.data;
      worker.terminate();
      if (msg?.type === 'done') resolve(msg);
      else reject(new Error(msg?.error || '音高分析失敗'));
    };
    worker.onerror = (err) => {
      worker.terminate();
      reject(new Error(err.message || 'Worker 發生未預期錯誤'));
    };
    const copy = new Float32Array(samples);
    worker.postMessage({ samples: copy, rate, options }, [copy.buffer]);
  });
}

function showBusyOverlay(title, subText = '請稍候，正在產生音符與波形…') {
  const overlay = document.createElement('div');
  overlay.className = 'busy-overlay';
  overlay.innerHTML = `<div class="busy-box" role="status" aria-live="polite">
    <strong style="font-size:17px">${esc(title)}</strong>
    <span style="font-size:13px;color:var(--muted)">${esc(subText)}</span>
  </div>`;
  document.body.appendChild(overlay);
  return () => overlay.remove();
}

function triggerDownload(bytes, mime, filename) {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function canShareFiles() {
  try {
    if (typeof navigator === 'undefined' || typeof navigator.canShare !== 'function') return false;
    const dummy = new File([new Uint8Array([1])], 'test.mid', { type: 'audio/midi' });
    return navigator.canShare({ files: [dummy] });
  } catch {
    return false;
  }
}

// ---------- 1. 首頁 (#home) ----------

async function renderHome(seq) {
  appEl.innerHTML = `<div class="page page-home" id="view-home" data-view="home">
    <div style="display:flex;flex-direction:column;gap:4px">
      <h1 style="margin:0;font-size:26px;font-weight:700">VocalMIDI</h1>
      <p style="margin:0;font-size:14px;color:var(--muted);line-height:1.5">唱一段，直接變成 Logic 能用的 MIDI。錄音只在這台手機上處理，不會上傳。</p>
    </div>

    <div id="home-unfinished-wrap" class="hidden"></div>

    <div class="card card-lg">
      <div style="display:flex;align-items:center;gap:12px">
        <div style="width:48px;height:48px;border-radius:12px;background:var(--accent-soft);display:flex;align-items:center;justify-content:center;flex-shrink:0">${SVG_ICONS.mic}</div>
        <div style="display:flex;flex-direction:column;gap:2px">
          <h2 style="margin:0;font-size:19px;font-weight:700">唱一段轉 MIDI</h2>
          <span style="font-size:13px;color:var(--muted)">跟著節拍器唱，輸出 MIDI＋對齊的錄音</span>
        </div>
      </div>
      <ul style="margin:0;padding-left:18px;font-size:13px;color:var(--ink-sub);line-height:1.7">
        <li>速度、拍號直接寫進 MIDI，拖進 Logic 第 1 小節就對齊</li>
        <li>自動校正手機的錄音延遲</li>
        <li>錄完可以在捲簾上修音符</li>
      </ul>
      <a href="#setup" id="home-start-btn" class="btn-primary">開始</a>
    </div>

    <a href="index.html" id="home-song-link" class="card" style="flex-direction:row;align-items:center;gap:12px;padding:16px 20px;color:var(--ink)">
      <div style="width:40px;height:40px;border-radius:10px;background:#f0f1f5;display:flex;align-items:center;justify-content:center;flex-shrink:0">${SVG_ICONS.music}</div>
      <div style="display:flex;flex-direction:column;gap:2px;flex:1">
        <span style="font-size:15px;font-weight:700">從歌曲擷取旋律</span>
        <span style="font-size:12px;color:var(--muted);line-height:1.5">人聲分離很耗時，整首建議用電腦；手機適合 30 秒片段</span>
      </div>
      ${SVG_ICONS.chevronRight}
    </a>

    <div style="display:flex;flex-direction:column;gap:8px">
      <h3 style="margin:4px 0 0;font-size:14px;color:var(--muted);font-weight:500">最近的錄音</h3>
      <div id="home-takes-list" class="card-list">
        <div style="padding:16px;font-size:13px;color:var(--muted);text-align:center">載入中…</div>
      </div>
    </div>

    <div style="margin-top:auto;font-size:12px;color:var(--muted);text-align:center">VocalMIDI 0.2 · 唱歌轉 MIDI 第一版</div>
  </div>`;

  // 載入未完成錄音與已完成列表
  const [unfinished, takes] = await Promise.all([
    takeStore.listUnfinished().catch(() => []),
    singLibrary.listTakes().catch(() => []),
  ]);
  if (seq !== renderSeq) return;

  const unfinishedWrap = document.getElementById('home-unfinished-wrap');
  if (unfinishedWrap) {
    if (unfinished.length > 0) {
      unfinishedWrap.classList.remove('hidden');
      unfinishedWrap.innerHTML = '';
      for (const item of unfinished) {
        const card = document.createElement('div');
        card.className = 'card';
        card.style.background = 'var(--warn-bg)';
        const sec = ((item.totalSamples || 0) / (item.settings?.rate || 48000)).toFixed(1);
        card.innerHTML = `<div style="display:flex;align-items:flex-start;gap:8px">
          ${SVG_ICONS.warnTri}
          <div style="flex:1">
            <strong style="font-size:14px;color:var(--warn-ink)">上次未完成的錄音</strong>
            <div style="font-size:12px;color:var(--warn-ink);margin-top:2px">${esc(item.settings?.title || '未命名錄音')} · ${fmtBpm(item.settings?.bpm || 96)} BPM · 約 ${sec} 秒</div>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
          <button type="button" class="btn-outline" data-action="drop" style="min-height:44px;font-size:14px">刪除</button>
          <button type="button" class="btn-primary" data-action="recover" style="min-height:44px;font-size:14px">分析並開啟</button>
        </div>`;
        card.querySelector('[data-action="drop"]').addEventListener('click', async () => {
          await takeStore.remove(item.id);
          void renderHome(renderSeq);
        });
        card.querySelector('[data-action="recover"]').addEventListener('click', async () => {
          const closeBusy = showBusyOverlay('分析中…', '正在整理上次中斷的錄音');
          try {
            const loaded = await takeStore.load(item.id);
            if (!loaded) {
              await takeStore.remove(item.id);
              void renderHome(renderSeq);
              return;
            }
            const settings = loadSettings();
            const s = loaded.settings || {};
            const latencyMs = settings.calibration.speaker?.latencyMs ?? 0;
            const res = await runWorkerAnalysis(loaded.samples, s.rate || 48000, {
              bpm: s.bpm || settings.bpm,
              timeSig: s.timeSig || settings.timeSig,
              countInBars: s.countInBars ?? settings.countInBars,
              latencySec: latencyMs / 1000,
              quantize: { division: 0 },
              title: s.title || defaultTakeTitle(),
            });
            const id = await singLibrary.saveTake({
              title: s.title || defaultTakeTitle(),
              bpm: s.bpm || settings.bpm,
              timeSig: s.timeSig || settings.timeSig,
              countInBars: s.countInBars ?? settings.countInBars,
              latencyMs,
              trimmed: res.trimmed,
              rate: res.rate,
              rawNotes: res.notes,
              notes: res.notes,
              curve: res.curve,
              key: res.key,
              tuning: res.tuning,
            });
            await takeStore.remove(item.id);
            navigate('edit', id);
          } catch (err) {
            pushLog(`恢復未完成錄音失敗：${err.message}`);
          } finally {
            closeBusy();
          }
        });
        unfinishedWrap.appendChild(card);
      }
    } else {
      unfinishedWrap.classList.add('hidden');
    }
  }

  const listEl = document.getElementById('home-takes-list');
  if (listEl) {
    if (takes.length === 0) {
      listEl.innerHTML = `<div style="padding:16px;font-size:13px;color:var(--muted);text-align:center">還沒有錄音，按上方「開始」試試看</div>`;
    } else {
      listEl.innerHTML = '';
      for (const t of takes) {
        const a = document.createElement('a');
        a.href = `#edit/${encodeURIComponent(t.id)}`;
        a.className = 'list-row';
        const tsText = t.timeSig ? `${t.timeSig.num}/${t.timeSig.den}` : '4/4';
        a.innerHTML = `<div class="list-row-main">
          <span class="list-title">${esc(t.title)}</span>
          <span class="list-sub">${fmtDateShort(t.createdAt)} · ${fmtBpm(t.bpm)} BPM · ${tsText} · ${fmtDuration(t.durationSec)}</span>
        </div>
        <span style="font-size:12px;color:var(--muted);flex-shrink:0">${t.noteCount} 個音</span>`;
        listEl.appendChild(a);
      }
    }
  }
}

// ---------- 2. 錄音設定 (#setup) ----------

async function renderSetup(seq) {
  let settings = loadSettings();
  const cal = settings.calibration.speaker;
  const tapTempo = createTapTempo();
  let micPreview = null;
  let disposed = false;

  const calHtml = cal
    ? `<a href="#calibrate" id="setup-cal-card" class="card" style="flex-direction:row;align-items:center;gap:12px;padding:12px 16px;color:var(--ink)">
        <div style="width:32px;height:32px;border-radius:16px;background:var(--ok-bg);display:flex;align-items:center;justify-content:center;flex-shrink:0">${SVG_ICONS.checkOk}</div>
        <div style="display:flex;flex-direction:column;flex:1;min-width:0">
          <span style="font-size:15px;font-weight:500">延遲已校正：${Math.round(cal.latencyMs)} ms</span>
          <span style="font-size:12px;color:var(--muted)">手機喇叭 · ${fmtDateShort(cal.at).split(' ')[0]} 校正</span>
        </div>
        <span style="font-size:14px;color:var(--accent);font-weight:500;flex-shrink:0">重新校正</span>
      </a>`
    : `<a href="#calibrate" id="setup-cal-card" class="card" style="flex-direction:row;align-items:center;gap:12px;padding:12px 16px;background:var(--warn-bg);color:var(--warn-ink)">
        <div style="width:32px;height:32px;border-radius:16px;background:#fde8c8;display:flex;align-items:center;justify-content:center;flex-shrink:0">${SVG_ICONS.warnTri}</div>
        <div style="display:flex;flex-direction:column;flex:1;min-width:0">
          <span style="font-size:15px;font-weight:600">尚未校正延遲</span>
          <span style="font-size:12px;color:var(--warn-ink)">手機喇叭 · 建議先校正才不會對不準</span>
        </div>
        <span style="font-size:14px;color:var(--accent);font-weight:700;flex-shrink:0">先校正</span>
      </a>`;

  const noticeHtml = sessionNotice
    ? `<div id="setup-notice" class="notice-banner notice-warn">${SVG_ICONS.warnTri}<span>${esc(sessionNotice)}</span></div>`
    : '';
  sessionNotice = '';

  appEl.innerHTML = `<div class="page" id="view-setup" data-view="setup">
    <div class="topbar">
      <a href="#home" class="icon-btn back-btn" aria-label="返回">${SVG_ICONS.back}</a>
      <h1>錄音設定</h1>
      <a href="#settings" id="setup-settings-btn" class="icon-btn gear-btn" aria-label="設定">${SVG_ICONS.gear}</a>
    </div>

    ${noticeHtml}

    <div class="card">
      <div style="display:flex;align-items:center;justify-content:space-between">
        <span style="font-size:14px;color:var(--muted)">速度（BPM）</span>
        <button type="button" id="setup-tap-btn" class="btn-sm-outline">點拍測速</button>
      </div>
      <div class="bpm-row">
        <button type="button" id="setup-bpm-minus" class="circle-step-btn" aria-label="減 1">−</button>
        <div id="setup-bpm-slot" style="display:flex;align-items:center;justify-content:center">
          <button type="button" id="setup-bpm-val" class="bpm-value-btn" aria-label="點擊直接輸入 BPM">${settings.bpm.toFixed(1)}</button>
        </div>
        <button type="button" id="setup-bpm-plus" class="circle-step-btn" aria-label="加 1">+</button>
      </div>
    </div>

    <div class="card">
      <div style="display:flex;flex-direction:column;gap:6px">
        <span style="font-size:14px;color:var(--muted)">拍號</span>
        <div class="seg-group seg-3" id="setup-timesig-group">
          <button type="button" class="seg-btn" data-ts="4/4" aria-pressed="${settings.timeSig.num === 4 && settings.timeSig.den === 4}">4/4</button>
          <button type="button" class="seg-btn" data-ts="3/4" aria-pressed="${settings.timeSig.num === 3 && settings.timeSig.den === 4}">3/4</button>
          <button type="button" class="seg-btn" data-ts="6/8" aria-pressed="${settings.timeSig.num === 6 && settings.timeSig.den === 8}">6/8</button>
        </div>
      </div>
      <div style="display:flex;flex-direction:column;gap:6px">
        <span style="font-size:14px;color:var(--muted)">預備拍（不會寫進 MIDI）</span>
        <div class="seg-group seg-2" id="setup-countin-group">
          <button type="button" class="seg-btn" data-bars="1" aria-pressed="${settings.countInBars === 1}">1 小節</button>
          <button type="button" class="seg-btn" data-bars="2" aria-pressed="${settings.countInBars === 2}">2 小節</button>
        </div>
      </div>
      <div style="display:flex;flex-direction:column;gap:6px">
        <span style="font-size:14px;color:var(--muted)">節拍器從哪裡出聲</span>
        <div class="seg-group seg-2">
          <button type="button" class="seg-btn" aria-pressed="true">手機喇叭</button>
          <button type="button" class="seg-btn" disabled>有線耳機（第二版）</button>
        </div>
      </div>
    </div>

    ${calHtml}

    <div class="card" style="gap:8px;padding:12px 16px">
      <div style="display:flex;justify-content:space-between;font-size:14px">
        <span style="color:var(--muted)">麥克風音量</span>
        <span id="setup-mic-state" style="color:var(--muted);font-weight:500">偵測中…</span>
      </div>
      <div class="meter-track"><div id="setup-mic-bar" class="meter-fill"></div></div>
      <span id="setup-mic-hint" style="font-size:12px;color:var(--muted);line-height:1.5">用 la、da 唱最準；開始後先安靜 1 秒。</span>
    </div>

    <button type="button" id="setup-record-btn" class="btn-danger-solid" style="margin-top:auto">
      <span style="width:14px;height:14px;border-radius:7px;background:#ffffff"></span>
      開始錄音
    </button>
  </div>`;

  const bpmValBtn = document.getElementById('setup-bpm-val');
  const bpmSlot = document.getElementById('setup-bpm-slot');
  const tapBtn = document.getElementById('setup-tap-btn');

  function setBpm(nextBpm) {
    const clamped = Math.max(40, Math.min(208, Math.round(nextBpm * 10) / 10));
    settings = updateSettings({ bpm: clamped });
    const btn = document.getElementById('setup-bpm-val');
    if (btn) btn.textContent = settings.bpm.toFixed(1);
  }

  document.getElementById('setup-bpm-minus').addEventListener('click', () => setBpm(settings.bpm - 1));
  document.getElementById('setup-bpm-plus').addEventListener('click', () => setBpm(settings.bpm + 1));

  function openBpmInlineInput() {
    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'bpm-input';
    input.min = '40';
    input.max = '208';
    input.step = '0.1';
    input.value = settings.bpm.toFixed(1);
    bpmSlot.innerHTML = '';
    bpmSlot.appendChild(input);
    input.focus();
    input.select();
    const commit = () => {
      const v = Number(input.value);
      if (Number.isFinite(v) && v >= 40 && v <= 208) {
        setBpm(v);
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'setup-bpm-val';
      btn.className = 'bpm-value-btn';
      btn.setAttribute('aria-label', '點擊直接輸入 BPM');
      btn.textContent = settings.bpm.toFixed(1);
      btn.addEventListener('click', openBpmInlineInput);
      bpmSlot.innerHTML = '';
      bpmSlot.appendChild(btn);
    };
    input.addEventListener('blur', commit, { once: true });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') input.blur();
    });
  }
  bpmValBtn.addEventListener('click', openBpmInlineInput);

  let tapResetTimer = null;
  tapBtn.addEventListener('click', () => {
    const res = tapTempo.tap();
    clearTimeout(tapResetTimer);
    if (res.bpm !== null) {
      setBpm(res.bpm);
      tapBtn.textContent = `已測 ${res.bpm.toFixed(1)}`;
    } else {
      tapBtn.textContent = `再點 ${res.needed} 下`;
    }
    tapResetTimer = setTimeout(() => {
      tapBtn.textContent = '點拍測速';
    }, 2000);
  });

  document.querySelectorAll('#setup-timesig-group .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [num, den] = btn.dataset.ts.split('/').map(Number);
      settings = updateSettings({ timeSig: { num, den } });
      document.querySelectorAll('#setup-timesig-group .seg-btn').forEach((b) => {
        b.setAttribute('aria-pressed', String(b === btn));
      });
    });
  });

  document.querySelectorAll('#setup-countin-group .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const countInBars = Number(btn.dataset.bars) === 2 ? 2 : 1;
      settings = updateSettings({ countInBars });
      document.querySelectorAll('#setup-countin-group .seg-btn').forEach((b) => {
        b.setAttribute('aria-pressed', String(b === btn));
      });
    });
  });

  document.getElementById('setup-record-btn').addEventListener('click', () => {
    const latest = loadSettings();
    if (!latest.calibration.speaker && !calibrationAttemptedInSession) {
      calibrationAttemptedInSession = true;
      navigate('calibrate');
      return;
    }
    navigate('record');
  });

  // 啟動麥克風音量預覽
  const micBar = document.getElementById('setup-mic-bar');
  const micState = document.getElementById('setup-mic-state');
  const micHint = document.getElementById('setup-mic-hint');
  startMicPreview({
    onLevel(db) {
      if (disposed || seq !== renderSeq) return;
      const pct = Math.max(0, Math.min(100, ((db + 60) / 55) * 100));
      micBar.style.width = `${pct.toFixed(0)}%`;
      if (db < -42) {
        micState.textContent = '安靜';
        micState.style.color = 'var(--muted)';
        micBar.style.background = '#94a3b8';
      } else if (db > -6) {
        micState.textContent = '太大聲';
        micState.style.color = 'var(--danger-ink)';
        micBar.style.background = 'var(--danger)';
      } else {
        micState.textContent = '適中';
        micState.style.color = 'var(--ok)';
        micBar.style.background = 'var(--ok-bar)';
      }
    },
    onError(err) {
      if (disposed || seq !== renderSeq) return;
      micState.textContent = '無法存取';
      micState.style.color = 'var(--danger-ink)';
      micHint.textContent = err.message;
    },
  }).then((handle) => {
    if (disposed || seq !== renderSeq) {
      void handle.stop();
    } else {
      micPreview = handle;
    }
  });

  return () => {
    disposed = true;
    clearTimeout(tapResetTimer);
    if (micPreview) void micPreview.stop();
  };
}

// ---------- 3. 設定 (#settings) ----------

function renderSettings() {
  let settings = loadSettings();
  let showDiag = false;

  function renderSwatchButtons(list, current, kind) {
    const title = kind === 'needle' ? '定位線' : '亮鍵';
    const items = list
      .map((c) => {
        const on = c.value.toLowerCase() === current.toLowerCase();
        const whiteCls = c.value === '#ffffff' ? ' is-white' : '';
        const selCls = on ? ' is-selected' : '';
        return `<button type="button" class="swatch-btn${whiteCls}${selCls}" role="radio" aria-checked="${on}" aria-label="${title} ${c.label}${on ? '（已選）' : ''}" data-kind="${kind}" data-color="${c.value}" style="background:${c.value}"></button>`;
      })
      .join('');

    const isCustom = !list.some((c) => c.value.toLowerCase() === current.toLowerCase());
    const bg = isCustom
      ? current
      : 'conic-gradient(#ef4444, #f59e0b, #facc15, #22c55e, #06b6d4, #3b82f6, #8b5cf6, #ef4444)';
    const boxShadow = isCustom
      ? '0 0 0 3px #ffffff, 0 0 0 5px #1d2433'
      : 'inset 0 0 0 9px #ffffff, inset 0 0 0 10px #c9cfdb';

    return `${items}
      <label class="swatch-custom" title="自訂顏色" style="background:${bg};box-shadow:${boxShadow}">
        <input type="color" id="settings-${kind}-custom" aria-label="${title} 自訂顏色" value="${current}">
      </label>`;
  }

  function updateColorSection() {
    const previewEl = document.getElementById('settings-preview-box');
    const warnEl = document.getElementById('settings-too-close');
    const needleHexEl = document.getElementById('settings-needle-hex');
    const litHexEl = document.getElementById('settings-lit-hex');
    const needleRow = document.getElementById('settings-needle-swatches');
    const litRow = document.getElementById('settings-lit-swatches');

    if (previewEl) {
      previewEl.innerHTML = renderPianoPreviewSvg({
        needleColor: settings.needleColor,
        litColor: settings.litColor,
        showCLabels: settings.showCLabels,
      });
    }
    if (warnEl) {
      warnEl.classList.toggle('hidden', !isColorTooClose(settings.needleColor, settings.litColor));
    }
    if (needleHexEl) needleHexEl.textContent = settings.needleColor.toUpperCase();
    if (litHexEl) litHexEl.textContent = settings.litColor.toUpperCase();
    if (needleRow) {
      needleRow.innerHTML = renderSwatchButtons(NEEDLE_SWATCHES, settings.needleColor, 'needle');
      bindSwatchEvents(needleRow, 'needle');
    }
    if (litRow) {
      litRow.innerHTML = renderSwatchButtons(LIT_SWATCHES, settings.litColor, 'lit');
      bindSwatchEvents(litRow, 'lit');
    }
  }

  function bindSwatchEvents(container, kind) {
    container.querySelectorAll('.swatch-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.color;
        settings = updateSettings(kind === 'needle' ? { needleColor: val } : { litColor: val });
        updateColorSection();
      });
    });
    const customInput = container.querySelector('input[type="color"]');
    if (customInput) {
      const handler = (e) => {
        const val = e.target.value;
        settings = updateSettings(kind === 'needle' ? { needleColor: val } : { litColor: val });
        updateColorSection();
      };
      customInput.addEventListener('input', handler);
      customInput.addEventListener('change', handler);
    }
  }

  const cal = settings.calibration.speaker;
  const calSub = cal ? `手機喇叭 · ${Math.round(cal.latencyMs)} ms` : '尚未校正';

  appEl.innerHTML = `<div class="page" id="view-settings" data-view="settings">
    <div class="topbar">
      <a href="#setup" id="settings-back-btn" class="icon-btn back-btn" aria-label="返回">${SVG_ICONS.back}</a>
      <h1>設定</h1>
    </div>

    <div class="card" style="padding:14px 12px;gap:14px">
      <div style="display:flex;align-items:center;justify-content:space-between">
        <h2 style="margin:0;font-size:16px;font-weight:700">對音鋼琴的顏色</h2>
        <button type="button" id="settings-reset-colors" style="min-height:44px;padding:0 10px;border:none;background:transparent;color:var(--accent);font-size:14px;font-weight:500">還原預設</button>
      </div>
      <div id="settings-preview-box" style="border-radius:10px;overflow:hidden"></div>
      <div id="settings-too-close" role="status" class="notice-banner notice-warn hidden" style="margin-top:-6px">
        ${SVG_ICONS.warnTri}
        <span>定位線和亮鍵的顏色太接近，疊在一起會看不清楚，建議換一個。</span>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px">
        <div style="display:flex;align-items:baseline;gap:8px">
          <span style="font-size:15px;font-weight:500">定位線</span>
          <span style="font-size:12px;color:var(--muted);flex:1">你唱的音高</span>
          <span id="settings-needle-hex" style="font-size:12px;color:var(--muted);font-family:ui-monospace,Menlo,monospace"></span>
        </div>
        <div id="settings-needle-swatches" class="swatch-grid" role="radiogroup" aria-label="定位線"></div>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px">
        <div style="display:flex;align-items:baseline;gap:8px">
          <span style="font-size:15px;font-weight:500">亮鍵</span>
          <span style="font-size:12px;color:var(--muted);flex:1">最接近／播放到的音</span>
          <span id="settings-lit-hex" style="font-size:12px;color:var(--muted);font-family:ui-monospace,Menlo,monospace"></span>
        </div>
        <div id="settings-lit-swatches" class="swatch-grid" role="radiogroup" aria-label="亮鍵"></div>
      </div>
    </div>

    <div class="card" style="padding:4px 16px;gap:0">
      <label class="toggle-row">
        <span class="list-row-main"><span style="font-size:15px">鋼琴上顯示 C 的音名</span><span class="list-sub">C3、C4（中央 Do）…</span></span>
        <input type="checkbox" id="settings-show-c" ${settings.showCLabels ? 'checked' : ''}>
      </label>
      <label class="toggle-row">
        <span class="list-row-main"><span style="font-size:15px">橫拿時鋼琴預設收合</span><span class="list-sub">收成細線，捲簾多一點高度；拉桿可展開</span></span>
        <input type="checkbox" id="settings-collapse-land" ${settings.collapsePianoInLandscape ? 'checked' : ''}>
      </label>
    </div>

    <div class="card-list">
      <a href="#calibrate" class="list-row">
        <span class="list-row-main"><span style="font-size:15px">延遲校正</span><span class="list-sub">${esc(calSub)}</span></span>
        ${SVG_ICONS.chevronRight}
      </a>
      <button type="button" id="settings-diag-toggle" class="list-row">
        <span class="list-row-main"><span style="font-size:15px">診斷紀錄</span><span class="list-sub">出問題時複製給開發者</span></span>
        ${SVG_ICONS.chevronRight}
      </button>
    </div>

    <div id="settings-diag-panel" class="card hidden">
      <pre id="settings-diag-pre" style="margin:0;white-space:pre-wrap;word-break:break-all;font-size:11px;background:var(--bg);padding:10px;border-radius:8px;max-height:180px;overflow:auto"></pre>
      <button type="button" id="settings-diag-copy" class="btn-outline" style="min-height:44px;font-size:14px">複製診斷紀錄</button>
    </div>

    <p style="margin:auto 0 0;font-size:12px;color:var(--muted);text-align:center">設定只存在這台裝置上</p>
  </div>`;

  updateColorSection();

  document.getElementById('settings-reset-colors').addEventListener('click', () => {
    settings = updateSettings({
      needleColor: DEFAULT_SETTINGS.needleColor,
      litColor: DEFAULT_SETTINGS.litColor,
    });
    updateColorSection();
  });

  document.getElementById('settings-show-c').addEventListener('change', (e) => {
    settings = updateSettings({ showCLabels: e.target.checked });
    updateColorSection();
  });

  document.getElementById('settings-collapse-land').addEventListener('change', (e) => {
    settings = updateSettings({ collapsePianoInLandscape: e.target.checked });
  });

  document.getElementById('settings-diag-toggle').addEventListener('click', () => {
    showDiag = !showDiag;
    const panel = document.getElementById('settings-diag-panel');
    const pre = document.getElementById('settings-diag-pre');
    panel.classList.toggle('hidden', !showDiag);
    if (showDiag && pre) {
      const payload = {
        userAgent: navigator.userAgent,
        settings,
        lastDiagnostics,
        logs: appLogs,
      };
      pre.textContent = JSON.stringify(payload, null, 2);
    }
  });

  document.getElementById('settings-diag-copy').addEventListener('click', async (e) => {
    const pre = document.getElementById('settings-diag-pre');
    try {
      await navigator.clipboard.writeText(pre?.textContent || '');
      e.target.textContent = '已複製';
      setTimeout(() => { e.target.textContent = '複製診斷紀錄'; }, 1800);
    } catch {
      e.target.textContent = '無法存取剪貼簿';
    }
  });

  return null;
}

// ---------- 4. 延遲校正 (#calibrate) ----------

function renderWaveformSvg(peaks, progressRatio = 1) {
  const w = 320;
  const h = 70;
  const mid = 35;
  if (!peaks || peaks.length === 0) {
    return `<line x1="0" y1="${mid}" x2="${w}" y2="${mid}" stroke="#c9cfdb" stroke-width="1.6" stroke-dasharray="4 4"></line>`;
  }
  const activeW = Math.max(4, Math.round(w * Math.max(0, Math.min(1, progressRatio))));
  const maxPeak = Math.max(0.05, ...peaks);
  let path = `M0 ${mid}`;
  for (let i = 0; i < peaks.length; i++) {
    const x = ((i + 0.5) / peaks.length) * activeW;
    const amp = (peaks[i] / maxPeak) * 26;
    const y = i % 2 === 0 ? mid - amp : mid + amp;
    path += ` L${x.toFixed(1)} ${y.toFixed(1)}`;
  }
  path += ` L${activeW} ${mid}`;
  const tail = activeW < w
    ? `<line x1="${activeW}" y1="${mid}" x2="${w}" y2="${mid}" stroke="#c9cfdb" stroke-width="1.6" stroke-dasharray="4 4"></line>`
    : '';
  return `<line x1="0" y1="${mid}" x2="${w}" y2="${mid}" stroke="#e3e7ef" stroke-width="1"></line>
    <path d="${path}" fill="none" stroke="#2f6fed" stroke-width="1.6"></path>${tail}`;
}

function renderCalibrate(seq) {
  let settings = loadSettings();
  const prevCal = settings.calibration.speaker;
  let abortCtrl = null;
  let running = false;
  let lastResult = null; // 本次測得的結果 { latencyMs, spreadMs, ok }

  appEl.innerHTML = `<div class="page" id="view-calibrate" data-view="calibrate">
    <div class="topbar">
      <a href="#setup" id="cal-back-btn" class="icon-btn back-btn" aria-label="返回">${SVG_ICONS.back}</a>
      <h1>延遲校正</h1>
    </div>

    <p style="margin:0;font-size:14px;color:var(--ink-sub);line-height:1.6">手機喇叭會播 8 下滴答聲，再用麥克風收回來，量出「出聲＋收音」總共慢了多少。請把音量調到中等，周圍保持安靜，手機放在桌上別碰它。</p>

    <div class="card card-lg" style="align-items:center;gap:16px">
      <span id="cal-step-label" style="font-size:14px;color:var(--muted)">準備開始（共 8 下）</span>
      <div class="cal-dots" id="cal-dots">
        ${Array.from({ length: 8 }, () => '<div class="cal-dot"></div>').join('')}
      </div>
      <svg id="cal-wave-svg" width="100%" viewBox="0 0 320 70" style="max-width:320px;height:70px" role="img" aria-label="收到的滴答聲波形">
        ${renderWaveformSvg([], 0)}
      </svg>
    </div>

    <div class="card" style="padding:16px 18px;gap:10px">
      <span id="cal-res-title" style="font-size:14px;color:var(--muted)">${prevCal ? '上次結果' : '尚未校正'}</span>
      <div style="display:flex;align-items:baseline;gap:8px">
        <span id="cal-ms-val" style="font-size:36px;font-weight:700;font-variant-numeric:tabular-nums">${prevCal ? Math.round(prevCal.latencyMs) : '--'}</span>
        <span style="font-size:16px;color:var(--ink-sub)">ms</span>
        <span id="cal-spread-pill" class="status-pill ${prevCal ? 'is-ok' : 'hidden'}" style="margin-left:auto">${prevCal ? `穩定 ±${(prevCal.spreadMs / 2).toFixed(0)} ms` : ''}</span>
      </div>
      <span style="font-size:12px;color:var(--muted);line-height:1.5">8 下的差距在 ±10 ms 內才會儲存；差太多（例如有雜音）會請你再測一次。</span>
    </div>

    <div class="notice-banner notice-warn">
      ${SVG_ICONS.infoCircle}
      <span>換了耳機或藍牙裝置就要重新校正。藍牙耳機延遲大又不穩，不建議使用。</span>
    </div>

    <div style="margin-top:auto;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px">
      <button type="button" id="cal-start-btn" class="btn-outline">開始校正</button>
      <button type="button" id="cal-save-btn" class="btn-primary" disabled>儲存並返回</button>
    </div>
  </div>`;

  const stepLabel = document.getElementById('cal-step-label');
  const dots = [...document.querySelectorAll('#cal-dots .cal-dot')];
  const waveSvg = document.getElementById('cal-wave-svg');
  const resTitle = document.getElementById('cal-res-title');
  const msVal = document.getElementById('cal-ms-val');
  const spreadPill = document.getElementById('cal-spread-pill');
  const startBtn = document.getElementById('cal-start-btn');
  const saveBtn = document.getElementById('cal-save-btn');

  function updateDots(activeCount) {
    dots.forEach((d, idx) => {
      d.classList.toggle('is-done', idx < activeCount - 1);
      d.classList.toggle('is-current', idx === activeCount - 1);
    });
  }

  async function runCalibration() {
    if (running) return;
    running = true;
    calibrationAttemptedInSession = true;
    lastResult = null;
    startBtn.disabled = true;
    saveBtn.disabled = true;
    stepLabel.textContent = '準備麥克風…';
    updateDots(0);
    waveSvg.innerHTML = renderWaveformSvg([], 0);

    abortCtrl = new AbortController();
    try {
      const res = await calibrate({
        clicks: 8,
        intervalSec: 0.5,
        signal: abortCtrl.signal,
        onClick(k, total) {
          if (seq !== renderSeq) return;
          stepLabel.textContent = `第 ${k}／${total} 下`;
          updateDots(k);
        },
        onWaveform(peaks, ratio) {
          if (seq !== renderSeq) return;
          waveSvg.innerHTML = renderWaveformSvg(peaks, ratio);
        },
      });
      if (seq !== renderSeq) return;

      lastDiagnostics = { ...(lastDiagnostics || {}), calibration: res.diagnostics };
      dots.forEach((d) => {
        d.classList.remove('is-current');
        d.classList.add('is-done');
      });
      waveSvg.innerHTML = renderWaveformSvg(res.wavePeaks, 1);
      stepLabel.textContent = '校正完成（8／8 下）';
      resTitle.textContent = '本次結果';

      if (Number.isFinite(res.latencyMs)) {
        msVal.textContent = String(Math.round(res.latencyMs));
      } else {
        msVal.textContent = '--';
      }

      spreadPill.classList.remove('hidden', 'is-ok', 'is-bad');
      if (res.ok) {
        spreadPill.classList.add('is-ok');
        spreadPill.textContent = `穩定 ±${Math.max(1, Math.round(res.spreadMs / 2))} ms`;
        lastResult = res;
        saveBtn.disabled = false;
      } else {
        spreadPill.classList.add('is-bad');
        spreadPill.textContent = '不穩定，請再測一次';
        saveBtn.disabled = true;
      }
      startBtn.textContent = '再測一次';
    } catch (err) {
      if (err?.name !== 'AbortError' && seq === renderSeq) {
        stepLabel.textContent = err.message || '無法執行校正';
        spreadPill.classList.remove('hidden', 'is-ok');
        spreadPill.classList.add('is-bad');
        spreadPill.textContent = '校正失敗';
      }
    } finally {
      running = false;
      if (seq === renderSeq) startBtn.disabled = false;
    }
  }

  startBtn.addEventListener('click', () => void runCalibration());
  saveBtn.addEventListener('click', () => {
    if (!lastResult?.ok) return;
    settings = updateSettings({
      calibration: {
        speaker: {
          latencyMs: Math.round(lastResult.latencyMs * 10) / 10,
          spreadMs: Math.round(lastResult.spreadMs * 10) / 10,
          at: Date.now(),
        },
      },
    });
    navigate('setup');
  });

  return () => {
    abortCtrl?.abort();
  };
}

// ---------- 5. 錄音中 (#record) ----------

async function renderRecord(seq) {
  let settings = loadSettings();
  const bpm = settings.bpm;
  const timeSig = settings.timeSig;
  const countInBars = settings.countInBars;
  const latencyMs = settings.calibration.speaker?.latencyMs ?? 0;
  let metEnabled = settings.metronome.enabled;

  const beatsPerBar = timeSig.num || 4;
  const barSec = (60 / bpm) * (4 / (timeSig.den || 4)) * beatsPerBar;
  const countInSec = countInBars * barSec;

  appEl.innerHTML = `<div class="page page-record" id="view-record" data-view="record">
    <div class="rec-topbar">
      <div class="rec-status-row">
        <span style="width:12px;height:12px;border-radius:6px;background:var(--danger);flex-shrink:0"></span>
        <span id="rec-state-label" style="font-size:16px;font-weight:700;color:var(--danger-ink)">準備中</span>
        <span id="rec-elapsed" style="font-size:16px;font-weight:700;font-variant-numeric:tabular-nums">0:00</span>
        <span class="rec-timesig" style="margin-left:auto;font-size:14px;color:var(--muted)">${timeSig.num}/${timeSig.den}</span>
        <span id="rec-metro-mount"></span>
      </div>
      <div class="beat-card rec-beat-card">
        <div class="beat-bar-wrap" style="display:flex;flex-direction:column">
          <span id="rec-bar-caption" style="font-size:12px;color:var(--muted)">預備</span>
          <span id="rec-bar-num" class="beat-bar-num" style="font-size:32px;font-weight:700;line-height:1.1">${beatsPerBar * countInBars}</span>
        </div>
        <div id="rec-beat-boxes" class="beat-boxes" style="grid-template-columns:repeat(${beatsPerBar},minmax(0,1fr))">
          ${Array.from({ length: beatsPerBar }, () => '<div class="beat-box"></div>').join('')}
        </div>
      </div>
    </div>

    <div class="rec-middle">
      <div class="pitch-canvas-wrap">
        <canvas id="rec-pitch-canvas" class="pitch-canvas" aria-label="即時音高線"></canvas>
      </div>
      <div class="rec-side">
        <div class="rec-meter-row">
          ${SVG_ICONS.micSm}
          <div class="meter-track"><div id="rec-level-bar" class="meter-fill"></div></div>
        </div>
        <p class="rec-hint portrait-only">即時音高只是參考，錄完會重新精算。請保持畫面開啟。</p>
        <div class="rec-actions">
          <button type="button" id="rec-retry-btn" class="btn-sm-outline rec-retry-btn" style="width:88px;min-height:48px;font-size:15px;font-weight:700">重錄</button>
          <button type="button" id="rec-stop-btn" class="stop-circle-btn" aria-label="停止錄音">
            <span class="stop-square"></span>
          </button>
          <span class="portrait-only" style="width:88px;font-size:12px;color:var(--muted);text-align:center">按方塊停止</span>
        </div>
      </div>
    </div>

    <div id="rec-piano-mount" class="rec-piano-mount"></div>
  </div>`;

  const stateLabel = document.getElementById('rec-state-label');
  const elapsedEl = document.getElementById('rec-elapsed');
  const barCaption = document.getElementById('rec-bar-caption');
  const barNumEl = document.getElementById('rec-bar-num');
  const beatBoxes = [...document.querySelectorAll('#rec-beat-boxes .beat-box')];
  const levelBar = document.getElementById('rec-level-bar');
  const stopBtn = document.getElementById('rec-stop-btn');
  const retryBtn = document.getElementById('rec-retry-btn');

  const metroBtn = createMetronomeButton({
    bpm,
    enabled: metEnabled,
    timeSig,
    onToggle() {
      metEnabled = !metEnabled;
      settings = updateSettings({ metronome: { enabled: metEnabled } });
      recorder.setMetronome({ enabled: metEnabled });
      metroBtn.update({ enabled: metEnabled });
    },
  });
  document.getElementById('rec-metro-mount').appendChild(metroBtn.el);

  const pitchCtrl = createPitchCanvas(document.getElementById('rec-pitch-canvas'), { bpm, timeSig });
  const pianoCtrl = createPianoPanel(document.getElementById('rec-piano-mount'), {
    needleColor: settings.needleColor,
    litColor: settings.litColor,
    showCLabels: settings.showCLabels,
    collapsed: false,
    expandedHeight: 112,
    legendText: '定位線：你正在唱的音高　亮鍵：最接近的音',
    interactiveAudio: false,
  });

  const recorder = new SingRecorder();
  let disposed = false;
  let stopping = false;
  let rafId = 0;
  let latestSongSec = -countInSec;
  let currentBar = 1;
  let currentBeat = 0;
  let isCountIn = true;

  function renderBeatBoxes() {
    if (isCountIn) {
      barCaption.textContent = '預備';
      const remaining = Math.max(1, countInBars * beatsPerBar - ((currentBar - 1) * beatsPerBar + (currentBeat - 1)));
      barNumEl.textContent = String(remaining);
      beatBoxes.forEach((box, i) => {
        box.className = 'beat-box';
        if (i + 1 === currentBeat) {
          box.classList.add('is-countin');
          box.textContent = String(remaining);
        } else {
          if (i + 1 < currentBeat) box.classList.add('is-passed');
          box.textContent = '';
        }
      });
    } else {
      barCaption.textContent = '小節';
      barNumEl.textContent = String(currentBar);
      beatBoxes.forEach((box, i) => {
        box.className = 'beat-box';
        if (i + 1 < currentBeat) {
          box.classList.add('is-passed');
          box.textContent = '';
        } else if (i + 1 === currentBeat) {
          box.classList.add('is-active');
          box.textContent = String(currentBeat);
        } else {
          box.textContent = '';
        }
      });
    }
  }

  function startAnimationLoop() {
    cancelAnimationFrame(rafId);
    const tick = () => {
      if (disposed || seq !== renderSeq) return;
      if (recorder.ctx && recorder.active) {
        latestSongSec = recorder.ctx.currentTime - recorder.t0 - recorder.countInDurationSec;
        elapsedEl.textContent = latestSongSec >= 0 ? fmtDuration(latestSongSec) : '0:00';
        metroBtn.update({
          enabled: metEnabled,
          playing: true,
          bpm,
          timeSig,
          sec: recorder.ctx.currentTime - recorder.t0,
          firstBeat: 0,
        });
      }
      pitchCtrl.draw(latestSongSec);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  async function beginTake() {
    pitchCtrl.reset();
    pianoCtrl.setValues({ targetMidi: null, sungMidi: null });
    isCountIn = countInBars > 0;
    currentBar = 1;
    currentBeat = 0;
    latestSongSec = -countInSec;
    stateLabel.textContent = countInBars > 0 ? '預備拍' : '錄音中';
    renderBeatBoxes();

    try {
      await recorder.start({
        bpm,
        timeSig,
        countInBars,
        title: defaultTakeTitle(),
        metronome: { enabled: metEnabled, volume: settings.metronome.volume },
        onBeat({ bar, beat, countIn }) {
          if (disposed || seq !== renderSeq) return;
          isCountIn = countIn;
          currentBar = bar;
          currentBeat = beat;
          stateLabel.textContent = countIn ? '預備拍' : '錄音中';
          renderBeatBoxes();
        },
        onPitch({ songSec, hz, db }) {
          if (disposed || seq !== renderSeq) return;
          pitchCtrl.pushPoint({ songSec, hz, db });
          if (hz > 0 && Number.isFinite(hz)) {
            const m = 69 + 12 * Math.log2(hz / 440);
            pianoCtrl.setValues({ targetMidi: Math.round(m), sungMidi: m });
          } else {
            pianoCtrl.setValues({ targetMidi: null, sungMidi: null });
          }
        },
        onLevel(rmsDb) {
          if (disposed || seq !== renderSeq) return;
          const pct = Math.max(0, Math.min(100, ((rmsDb + 60) / 55) * 100));
          levelBar.style.width = `${pct.toFixed(0)}%`;
        },
        onInterrupted(rec) {
          if (disposed || seq !== renderSeq) return;
          lastDiagnostics = { ...(lastDiagnostics || {}), recorder: rec?.diagnostics };
          sessionNotice = '錄音因切換背景或麥克風中斷而停止，資料已保留在首頁「上次未完成的錄音」。';
          navigate('setup');
        },
      });
      if (disposed || seq !== renderSeq) {
        await recorder.cancel();
        return;
      }
      startAnimationLoop();
    } catch (err) {
      if (disposed || seq !== renderSeq) return;
      const isPerm = err instanceof MicPermissionError || err?.name === 'MicPermissionError';
      appEl.innerHTML = `<div class="page" data-view="record">
        <div class="topbar">
          <a href="#setup" class="icon-btn back-btn" aria-label="返回設定">${SVG_ICONS.back}</a>
          <h1>無法開始錄音</h1>
        </div>
        <div class="notice-banner notice-danger">${SVG_ICONS.warnTri}<span>${esc(isPerm ? '沒有麥克風權限，請在瀏覽器或系統設定中允許此網站使用麥克風，然後再試一次。' : err.message)}</span></div>
        <a href="#setup" class="btn-primary" style="margin-top:auto">返回設定</a>
      </div>`;
    }
  }

  retryBtn.addEventListener('click', async () => {
    if (stopping) return;
    retryBtn.disabled = true;
    await recorder.cancel();
    retryBtn.disabled = false;
    await beginTake();
  });

  stopBtn.addEventListener('click', async () => {
    if (stopping) return;
    stopping = true;
    stopBtn.disabled = true;
    retryBtn.disabled = true;
    cancelAnimationFrame(rafId);

    const closeBusy = showBusyOverlay('分析中…', '正在擷取音高並建立 MIDI 音符');
    try {
      const rec = await recorder.stop();
      lastDiagnostics = { ...(lastDiagnostics || {}), recorder: rec.diagnostics };
      const title = defaultTakeTitle();
      const res = await runWorkerAnalysis(rec.samples, rec.rate, {
        bpm,
        timeSig,
        countInBars,
        latencySec: latencyMs / 1000,
        quantize: { division: 0 },
        title,
      });
      const id = await singLibrary.saveTake({
        title,
        bpm,
        timeSig,
        countInBars,
        latencyMs,
        trimmed: res.trimmed,
        rate: res.rate,
        rawNotes: res.notes,
        notes: res.notes,
        curve: res.curve,
        key: res.key,
        tuning: res.tuning,
      });
      if (!disposed && seq === renderSeq) {
        navigate('edit', id);
      }
    } catch (err) {
      pushLog(`停止並分析錄音失敗：${err.message}`);
      if (!disposed && seq === renderSeq) {
        sessionNotice = `錄音分析失敗：${err.message}`;
        navigate('setup');
      }
    } finally {
      closeBusy();
    }
  });

  await beginTake();

  return () => {
    disposed = true;
    cancelAnimationFrame(rafId);
    pianoCtrl.dispose();
    if (!stopping && recorder.active) {
      void recorder.cancel();
    }
  };
}

// ---------- 6. 結果與編輯 (#edit/<id>) ----------

async function renderEdit(seq, takeId) {
  const take = await singLibrary.getTake(takeId);
  if (seq !== renderSeq) return;

  if (!take) {
    appEl.innerHTML = `<div class="page" id="view-edit" data-view="edit">
      <div class="topbar">
        <a href="#home" class="icon-btn back-btn" aria-label="回首頁">${SVG_ICONS.back}</a>
        <h1>找不到錄音</h1>
      </div>
      <div class="card"><p style="margin:0;color:var(--muted)">這筆錄音可能已被刪除。</p></div>
      <a href="#home" class="btn-primary" style="margin-top:auto">回首頁</a>
    </div>`;
    return;
  }

  let settings = loadSettings();
  let metEnabled = settings.metronome.enabled;
  let playMode = 'vocal+midi';
  const bpm = take.bpm || 96;
  const timeSig = take.timeSig || { num: 4, den: 4 };
  const lastNoteEnd = take.notes?.length ? take.notes[take.notes.length - 1].end : 0;
  const duration = Math.max(0.5, take.durationSec || lastNoteEnd || 4);

  const editor = new NoteEditor(take.notes || [], take.rawNotes || take.notes || []);
  const landQuery = window.matchMedia('(orientation: landscape) and (max-height: 500px)');
  let disposed = false;
  let saveTimer = null;

  appEl.innerHTML = `<div class="page page-edit" id="view-edit" data-view="edit">
    <div class="edit-header">
      <div class="edit-title-row">
        <a href="#home" id="edit-home-btn" class="icon-btn back-btn" aria-label="回首頁">${SVG_ICONS.back}</a>
        <div id="edit-title-slot" style="flex:1;min-width:0">
          <button type="button" id="edit-title-btn" class="title-edit-btn" title="點擊改名">
            <span id="edit-title-text" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(take.title)}</span>
            ${SVG_ICONS.pencil}
          </button>
        </div>
        <span class="portrait-only" style="font-size:12px;color:var(--muted);flex-shrink:0">轉橫拿看更多小節</span>
      </div>

      <div class="edit-play-row">
        <button type="button" id="edit-play-btn" class="play-circle-btn" aria-label="播放">${SVG_ICONS.play}</button>
        <div style="flex:1;min-width:0">
          <div class="seg-group seg-3" id="edit-mode-group">
            <button type="button" class="seg-btn" data-mode="vocal" aria-pressed="false">錄音</button>
            <button type="button" class="seg-btn" data-mode="midi" aria-pressed="false">MIDI</button>
            <button type="button" class="seg-btn" data-mode="vocal+midi" aria-pressed="true">兩者</button>
          </div>
        </div>
        <span id="edit-metro-mount"></span>
        <span id="edit-time-land" class="landscape-only" style="font-size:13px;color:var(--muted);font-variant-numeric:tabular-nums;flex-shrink:0">0:00 / ${fmtDuration(duration)}</span>
        <button type="button" id="edit-undo-land" class="edit-btn is-neutral edit-top-action landscape-only" style="align-items:center;justify-content:center;width:54px" disabled>復原</button>
        <button type="button" id="edit-redo-land" class="edit-btn is-neutral edit-top-action landscape-only" style="align-items:center;justify-content:center;width:54px" disabled>重做</button>
        <a href="#export/${encodeURIComponent(take.id)}" id="edit-export-land" class="btn-primary edit-top-action landscape-only" style="min-height:44px;font-size:14px">匯出</a>
      </div>
    </div>

    <div id="edit-chips" class="chip-row portrait-only"></div>

    <div class="edit-subinfo portrait-only">
      <span>播放時節拍器跟著響，方便對拍</span>
      <span id="edit-time-port">0:00 / ${fmtDuration(duration)}</span>
    </div>

    <div class="edit-roll-stage">
      <div class="roll-canvas-wrap">
        <canvas id="edit-roll-canvas" class="roll-canvas" aria-label="鋼琴捲簾"></canvas>
      </div>
      <div id="edit-float-bar" class="edit-float-bar">
        <button type="button" class="edit-btn" data-op="semiUp">▲半音</button>
        <button type="button" class="edit-btn" data-op="semiDown">▼半音</button>
        <button type="button" class="edit-btn" data-op="octUp">▲八度</button>
        <button type="button" class="edit-btn" data-op="octDown">▼八度</button>
        <button type="button" class="edit-btn" data-op="split">切開</button>
        <button type="button" class="edit-btn" data-op="merge">合併</button>
        <button type="button" class="edit-btn is-danger" data-op="delete">刪除</button>
      </div>
    </div>

    <div id="edit-piano-mount" class="edit-piano-mount"></div>

    <div id="edit-empty-hint" class="notice-banner notice-info edit-empty-hint ${editor.notes.length ? 'hidden' : ''}">
      <span>這段錄音未偵測到明確音符，可回設定頁調整音量或重新錄製。</span>
    </div>

    <div id="edit-grid" class="edit-grid portrait-only">
      <button type="button" class="edit-btn" data-op="semiUp" disabled>▲半音</button>
      <button type="button" class="edit-btn" data-op="semiDown" disabled>▼半音</button>
      <button type="button" class="edit-btn" data-op="octUp" disabled>▲八度</button>
      <button type="button" class="edit-btn" data-op="octDown" disabled>▼八度</button>
      <button type="button" class="edit-btn" data-op="split" disabled>切開</button>
      <button type="button" class="edit-btn" data-op="merge" disabled>合併</button>
      <button type="button" class="edit-btn is-danger" data-op="delete" disabled>刪除</button>
      <button type="button" class="edit-btn is-neutral" data-op="undo" disabled>復原</button>
      <button type="button" class="edit-btn is-neutral" data-op="redo" disabled>重做</button>
      <button type="button" class="edit-btn is-neutral" data-op="revert" disabled>還原</button>
    </div>

    <a href="#export/${encodeURIComponent(take.id)}" id="edit-export-btn" class="btn-primary portrait-only edit-export-cta">匯出到 Logic</a>
  </div>`;

  const chipsEl = document.getElementById('edit-chips');
  const timePortEl = document.getElementById('edit-time-port');
  const timeLandEl = document.getElementById('edit-time-land');
  const playBtn = document.getElementById('edit-play-btn');
  const floatBar = document.getElementById('edit-float-bar');
  const undoLand = document.getElementById('edit-undo-land');
  const redoLand = document.getElementById('edit-redo-land');

  function updateChips() {
    const keyInfo = detectKey(editor.notes) ?? take.key;
    const keyText = keyInfo?.name ? ` · ${keyInfo.name}` : '';
    const cents = Math.round((take.tuning || 0) * 100);
    const tuningStr = cents === 0 ? '0¢' : `${cents > 0 ? '+' : '−'}${Math.abs(cents)}¢`;
    chipsEl.innerHTML = `<span class="info-chip">${fmtBpm(bpm)} BPM · ${timeSig.num}/${timeSig.den}${esc(keyText)}</span>
      <span class="info-chip">${fmtDuration(duration)} · ${editor.notes.length} 個音</span>
      <span class="info-chip">調音 ${tuningStr}</span>`;
  }
  updateChips();

  // 標題改名
  const titleSlot = document.getElementById('edit-title-slot');
  function renderTitleButton() {
    titleSlot.innerHTML = '';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'edit-title-btn';
    btn.className = 'title-edit-btn';
    btn.title = '點擊改名';
    btn.innerHTML = `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(take.title)}</span>${SVG_ICONS.pencil}`;
    btn.addEventListener('click', openTitleEdit);
    titleSlot.appendChild(btn);
  }
  function openTitleEdit() {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'title-edit-input';
    input.value = take.title;
    titleSlot.innerHTML = '';
    titleSlot.appendChild(input);
    input.focus();
    input.select();
    const saveName = async () => {
      const next = input.value.trim();
      if (next && next !== take.title) {
        take.title = next;
        await singLibrary.updateTake(take.id, { title: next }).catch(() => {});
      }
      if (!disposed && seq === renderSeq) renderTitleButton();
    };
    input.addEventListener('blur', () => void saveName(), { once: true });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') input.blur();
    });
  }
  document.getElementById('edit-title-btn').addEventListener('click', openTitleEdit);

  // 鋼琴與捲簾
  const curveMidi = take.curve?.midi || new Float64Array(0);
  const curveTimes = take.curve?.times || new Float64Array(0);
  const curveDt = curveTimes.length > 1 ? curveTimes[1] - curveTimes[0] : 0.01;
  const centerMidi = editor.notes.length
    ? Math.round(editor.notes.reduce((a, n) => a + n.pitch, 0) / editor.notes.length)
    : 60;

  const pianoCtrl = createPianoPanel(document.getElementById('edit-piano-mount'), {
    needleColor: settings.needleColor,
    litColor: settings.litColor,
    showCLabels: settings.showCLabels,
    collapsed: landQuery.matches ? settings.collapsePianoInLandscape : false,
    expandedHeight: 100,
    legendText: '亮鍵：播放到的 MIDI 音　定位線：錄音的音高',
    centerMidi,
    interactiveAudio: true,
    onCollapseChange() {
      setTimeout(() => roll?.resize(), 30);
    },
  });

  function syncPianoAt(sec) {
    const idx = editor.noteAt(sec, null);
    const targetMidi = idx !== null ? editor.notes[idx].pitch : null;
    let sungMidi = null;
    if (curveMidi.length > 0) {
      const t0 = curveTimes[0] || 0;
      const f = Math.round((sec - t0) / curveDt);
      if (f >= 0 && f < curveMidi.length && Number.isFinite(curveMidi[f])) {
        sungMidi = curveMidi[f];
      }
    }
    pianoCtrl.setValues({ targetMidi, sungMidi });
  }

  // 播放器與跟隨節拍器
  const vocalWav = take.trimmed?.length ? encodeWav([take.trimmed], take.rate || 48000) : null;
  let editMetronome = null;

  function stopPlaybackMetronome() {
    if (editMetronome) {
      editMetronome.stop();
    }
  }

  function startPlaybackMetronome() {
    if (!player.playing || !player._ctx) return;
    if (!editMetronome || editMetronome.ctx !== player._ctx) {
      editMetronome?.dispose();
      editMetronome = new Metronome(player._ctx, {
        bpm,
        timeSig,
        countInBars: 0,
        enabled: metEnabled,
        volume: settings.metronome.volume,
      });
    }
    editMetronome.setEnabled(metEnabled);
    const t0 = player._startCtxTime - player._startOffset;
    editMetronome.start(t0, { offsetSec: player._startOffset });
  }

  const metroBtn = createMetronomeButton({
    bpm,
    enabled: metEnabled,
    timeSig,
    onToggle() {
      metEnabled = !metEnabled;
      settings = updateSettings({ metronome: { enabled: metEnabled } });
      editMetronome?.setEnabled(metEnabled);
      metroBtn.update({ enabled: metEnabled });
    },
  });
  document.getElementById('edit-metro-mount').appendChild(metroBtn.el);

  const player = new Player({
    vocalWav,
    musicWav: null,
    duration,
    getNotes: () => editor.notes,
    onTick(sec) {
      const text = `${fmtDuration(sec)} / ${fmtDuration(duration)}`;
      timePortEl.textContent = text;
      timeLandEl.textContent = text;
      roll.setPlayhead(sec, { autoScroll: player.playing });
      syncPianoAt(sec);
      metroBtn.update({
        enabled: metEnabled,
        playing: player.playing,
        bpm,
        timeSig,
        sec,
        firstBeat: 0,
      });
    },
    onStateChange(playing) {
      playBtn.innerHTML = playing ? SVG_ICONS.pause : SVG_ICONS.play;
      playBtn.setAttribute('aria-label', playing ? '暫停' : '播放');
      if (playing) {
        startPlaybackMetronome();
      } else {
        stopPlaybackMetronome();
        metroBtn.update({ enabled: metEnabled, playing: false });
      }
    },
  });
  player.mode = playMode;

  const roll = new SingPianoRoll(document.getElementById('edit-roll-canvas'), {
    editor,
    curve: { midi: curveMidi, frameSeconds: curveDt },
    duration,
    bpm,
    timeSig,
    onChange() {
      updateEditButtons();
      syncPianoAt(roll.playhead);
    },
    onPlayheadChange(sec) {
      const text = `${fmtDuration(sec)} / ${fmtDuration(duration)}`;
      timePortEl.textContent = text;
      timeLandEl.textContent = text;
      if (player.playing) {
        stopPlaybackMetronome();
        void player.play(sec).then(() => startPlaybackMetronome());
      } else {
        player.seek(sec);
      }
      syncPianoAt(sec);
      updateEditButtons();
    },
  });

  function updateEditButtons() {
    const sel = [...roll.selected].filter((i) => i >= 0 && i < editor.notes.length);
    const hasSel = sel.length > 0;
    let canSplit = false;
    if (sel.length === 1) {
      const n = editor.notes[sel[0]];
      canSplit = n.start + MIN_LENGTH <= roll.playhead && roll.playhead <= n.end - MIN_LENGTH;
    }

    const states = {
      semiUp: hasSel,
      semiDown: hasSel,
      octUp: hasSel,
      octDown: hasSel,
      split: canSplit,
      merge: sel.length >= 2,
      delete: hasSel,
      undo: editor.canUndo,
      redo: editor.canRedo,
      revert: editor.edited,
    };

    document.querySelectorAll('[data-op]').forEach((btn) => {
      const op = btn.dataset.op;
      if (op in states) btn.disabled = !states[op];
    });
    undoLand.disabled = !editor.canUndo;
    redoLand.disabled = !editor.canRedo;
    floatBar.classList.toggle('is-visible', hasSel && landQuery.matches);
  }

  async function flushSave() {
    clearTimeout(saveTimer);
    saveTimer = null;
    const key = detectKey(editor.notes) ?? take.key ?? null;
    take.notes = editor.notes.map((n) => ({ ...n }));
    take.key = key;
    await singLibrary.updateTake(take.id, { notes: take.notes, key }).catch(() => {});
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void flushSave(), 350);
  }

  function afterEdit(newSel) {
    if (Array.isArray(newSel)) roll.selected = new Set(newSel);
    player.markMidiDirty();
    roll.draw();
    updateChips();
    updateEditButtons();
    syncPianoAt(roll.playhead);
    scheduleSave();
  }

  function runEditOp(op) {
    const sel = [...roll.selected];
    if (op === 'semiUp') { const r = editor.transpose(sel, 1); if (r) afterEdit(r); }
    else if (op === 'semiDown') { const r = editor.transpose(sel, -1); if (r) afterEdit(r); }
    else if (op === 'octUp') { const r = editor.transpose(sel, 12); if (r) afterEdit(r); }
    else if (op === 'octDown') { const r = editor.transpose(sel, -12); if (r) afterEdit(r); }
    else if (op === 'split' && sel.length === 1) {
      const r = editor.split(sel[0], roll.playhead);
      if (r) afterEdit([r[1]]);
    }
    else if (op === 'merge') { const r = editor.merge(sel); if (r) afterEdit(r); }
    else if (op === 'delete') { const r = editor.delete(sel); if (r) afterEdit(r); }
    else if (op === 'undo') { if (editor.undo()) { roll.clearSelection(); afterEdit(); } }
    else if (op === 'redo') { if (editor.redo()) { roll.clearSelection(); afterEdit(); } }
    else if (op === 'revert') {
      if (editor.edited && editor.revert()) { roll.clearSelection(); afterEdit(); }
    }
  }

  document.querySelectorAll('[data-op]').forEach((btn) => {
    btn.addEventListener('click', () => runEditOp(btn.dataset.op));
  });
  undoLand.addEventListener('click', () => runEditOp('undo'));
  redoLand.addEventListener('click', () => runEditOp('redo'));

  playBtn.addEventListener('click', async () => {
    if (player.playing) {
      player.pause();
    } else {
      await player.play(roll.playhead >= duration - 0.02 ? 0 : roll.playhead);
      startPlaybackMetronome();
    }
  });

  document.querySelectorAll('#edit-mode-group .seg-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      playMode = btn.dataset.mode;
      document.querySelectorAll('#edit-mode-group .seg-btn').forEach((b) => {
        b.setAttribute('aria-pressed', String(b === btn));
      });
      stopPlaybackMetronome();
      await player.setMode(playMode);
      if (player.playing) startPlaybackMetronome();
    });
  });

  const onOrientationChange = () => {
    if (disposed || seq !== renderSeq) return;
    pianoCtrl.setOptions({
      collapsed: landQuery.matches ? settings.collapsePianoInLandscape : false,
    });
    updateEditButtons();
    setTimeout(() => {
      roll.resize();
      pianoCtrl.resize();
    }, 30);
  };
  landQuery.addEventListener('change', onOrientationChange);

  updateEditButtons();
  syncPianoAt(0);
  setTimeout(() => {
    if (!disposed) {
      roll.resize();
      pianoCtrl.resize();
    }
  }, 30);

  return () => {
    disposed = true;
    landQuery.removeEventListener('change', onOrientationChange);
    if (saveTimer) void flushSave();
    editMetronome?.dispose();
    player.dispose();
    roll.dispose();
    pianoCtrl.dispose();
  };
}

// ---------- 7. 匯出到 Logic (#export/<id>) ----------

async function renderExport(seq, takeId) {
  const take = await singLibrary.getTake(takeId);
  if (seq !== renderSeq) return;

  if (!take) {
    appEl.innerHTML = `<div class="page" id="view-export" data-view="export">
      <div class="topbar">
        <a href="#home" class="icon-btn back-btn" aria-label="回首頁">${SVG_ICONS.back}</a>
        <h1>找不到錄音</h1>
      </div>
      <a href="#home" class="btn-primary" style="margin-top:auto">回首頁</a>
    </div>`;
    return;
  }

  let settings = loadSettings();
  let prefs = { ...settings.exportPrefs };
  const defaultBase = buildExportFileBase(take.title, take.bpm);
  let customFileBase = defaultBase;
  const shareSupported = canShareFiles();
  const hasAudio = Boolean(take.trimmed && take.trimmed.length > 0);

  appEl.innerHTML = `<div class="page" id="view-export" data-view="export">
    <div class="topbar">
      <a href="#edit/${encodeURIComponent(take.id)}" id="export-back-btn" class="icon-btn back-btn" aria-label="返回編輯">${SVG_ICONS.back}</a>
      <h1>匯出到 Logic</h1>
    </div>

    <div class="card" style="padding:12px 16px;gap:8px">
      <span style="font-size:14px;color:var(--muted)">量化</span>
      <div class="seg-group seg-4" id="export-quantize-group">
        <button type="button" class="seg-btn" data-q="0" aria-pressed="${prefs.quantize === 0}">不量化</button>
        <button type="button" class="seg-btn" data-q="8" aria-pressed="${prefs.quantize === 8}">1/8</button>
        <button type="button" class="seg-btn" data-q="16" aria-pressed="${prefs.quantize === 16}">1/16</button>
        <button type="button" class="seg-btn" data-q="triplet" aria-pressed="${prefs.quantize === 'triplet'}">三連音</button>
      </div>
      <label id="export-strength-label" style="display:flex;align-items:center;gap:10px;font-size:13px;color:${prefs.quantize === 0 ? 'var(--muted-light)' : 'var(--ink-sub)'}">
        強度
        <input type="range" id="export-strength" min="0" max="100" value="${Math.round(prefs.strength * 100)}" ${prefs.quantize === 0 ? 'disabled' : ''} style="flex:1;accent-color:var(--accent)">
        <span id="export-strength-val" style="width:40px;text-align:right">${Math.round(prefs.strength * 100)}%</span>
      </label>
      <span style="font-size:12px;color:var(--muted);line-height:1.5">已對齊拍子、校正延遲；要量化可在 Logic 做。</span>
    </div>

    <div class="card" style="padding:12px 16px;gap:10px">
      <div style="display:flex;flex-direction:column;gap:6px">
        <span style="font-size:14px;color:var(--muted)">力度</span>
        <div class="seg-group seg-2" id="export-velocity-group">
          <button type="button" class="seg-btn" data-vel="level" aria-pressed="${prefs.velocity !== 'fixed'}">依唱的音量</button>
          <button type="button" class="seg-btn" data-vel="fixed" aria-pressed="${prefs.velocity === 'fixed'}">固定 100</button>
        </div>
      </div>
      <label style="display:flex;align-items:center;gap:10px;min-height:44px;font-size:14px;cursor:pointer">
        <input type="checkbox" id="export-legato" ${prefs.legato ? 'checked' : ''} style="width:20px;height:20px;accent-color:var(--accent)">
        <span style="display:flex;flex-direction:column">
          <span>連奏：補上換氣的小空隙</span>
          <span style="font-size:12px;color:var(--muted)">短於 1/32 音符的空隙接起來</span>
        </span>
      </label>
    </div>

    <div class="card" style="padding:12px 16px;gap:8px">
      <label style="display:flex;flex-direction:column;gap:6px;font-size:14px;color:var(--muted)">
        檔名
        <input type="text" id="export-filename" value="${esc(customFileBase)}" style="min-height:44px;padding:0 12px;border-radius:10px;border:1px solid var(--border);font-size:15px;color:var(--ink);background:var(--card)">
      </label>
      <div style="display:flex;align-items:center;gap:10px;padding-top:4px">
        <span style="font-size:12px;font-weight:700;color:var(--accent);background:var(--accent-soft);border-radius:6px;padding:3px 6px;width:36px;text-align:center">MID</span>
        <span style="display:flex;flex-direction:column;font-size:13px">
          <span id="export-mid-name">${esc(customFileBase)}.mid</span>
          <span style="font-size:12px;color:var(--muted)">速度、拍號、調號、旋律軌</span>
        </span>
      </div>
      <label style="display:flex;align-items:center;gap:10px;min-height:44px;cursor:pointer;${hasAudio ? '' : 'opacity:0.5'}">
        <span style="font-size:12px;font-weight:700;color:var(--ok);background:var(--ok-bg);border-radius:6px;padding:3px 6px;width:36px;text-align:center">WAV</span>
        <span style="display:flex;flex-direction:column;font-size:13px;flex:1">
          <span id="export-wav-name">${esc(customFileBase)}.wav</span>
          <span style="font-size:12px;color:var(--muted)">錄音，已去掉預備拍、校正延遲</span>
        </span>
        <input type="checkbox" id="export-include-wav" ${prefs.includeWav && hasAudio ? 'checked' : ''} ${hasAudio ? '' : 'disabled'} aria-label="一起匯出錄音 WAV" style="width:20px;height:20px;accent-color:var(--accent)">
      </label>
    </div>

    <div class="notice-banner notice-info">在 Logic：兩個檔一起拖到第 1 小節開頭；問是否匯入速度時選「匯入」。</div>

    <div id="export-actions" style="margin-top:auto;display:grid;grid-template-columns:${shareSupported ? 'repeat(2,minmax(0,1fr))' : '1fr'};gap:10px">
      <button type="button" id="export-download-btn" class="${shareSupported ? 'btn-outline' : 'btn-primary'}" style="min-height:52px;font-size:15px;padding:0 10px;white-space:nowrap">${SVG_ICONS.download}下載</button>
      ${shareSupported ? `<button type="button" id="export-share-btn" class="btn-primary" style="min-height:52px;font-size:14px;padding:0 10px;white-space:nowrap">${SVG_ICONS.share}分享（AirDrop…）</button>` : ''}
    </div>
  </div>`;

  const strengthInput = document.getElementById('export-strength');
  const strengthLabel = document.getElementById('export-strength-label');
  const strengthVal = document.getElementById('export-strength-val');
  const filenameInput = document.getElementById('export-filename');
  const midNameEl = document.getElementById('export-mid-name');
  const wavNameEl = document.getElementById('export-wav-name');

  function persistPrefs() {
    settings = updateSettings({ exportPrefs: prefs });
  }

  document.querySelectorAll('#export-quantize-group .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rawQ = btn.dataset.q;
      prefs.quantize = rawQ === 'triplet' ? 'triplet' : Number(rawQ);
      document.querySelectorAll('#export-quantize-group .seg-btn').forEach((b) => {
        b.setAttribute('aria-pressed', String(b === btn));
      });
      const disabled = prefs.quantize === 0;
      strengthInput.disabled = disabled;
      strengthLabel.style.color = disabled ? 'var(--muted-light)' : 'var(--ink-sub)';
      persistPrefs();
    });
  });

  strengthInput.addEventListener('input', () => {
    const pct = Number(strengthInput.value);
    strengthVal.textContent = `${pct}%`;
    prefs.strength = pct / 100;
    persistPrefs();
  });

  document.querySelectorAll('#export-velocity-group .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      prefs.velocity = btn.dataset.vel === 'fixed' ? 'fixed' : 'level';
      document.querySelectorAll('#export-velocity-group .seg-btn').forEach((b) => {
        b.setAttribute('aria-pressed', String(b === btn));
      });
      persistPrefs();
    });
  });

  document.getElementById('export-legato').addEventListener('change', (e) => {
    prefs.legato = e.target.checked;
    persistPrefs();
  });

  document.getElementById('export-include-wav').addEventListener('change', (e) => {
    prefs.includeWav = e.target.checked;
    persistPrefs();
  });

  filenameInput.addEventListener('input', () => {
    customFileBase = filenameInput.value.trim() || defaultBase;
    midNameEl.textContent = `${customFileBase}.mid`;
    wavNameEl.textContent = `${customFileBase}.wav`;
  });

  document.getElementById('export-download-btn').addEventListener('click', () => {
    const out = buildExport(take, {
      ...prefs,
      includeWav: prefs.includeWav && hasAudio,
      fileBase: customFileBase,
    });
    triggerDownload(out.midiBytes, 'audio/midi', `${out.fileBase}.mid`);
    if (out.wavBytes) {
      setTimeout(() => {
        triggerDownload(out.wavBytes, 'audio/wav', `${out.fileBase}.wav`);
      }, 220);
    }
  });

  const shareBtn = document.getElementById('export-share-btn');
  if (shareBtn) {
    shareBtn.addEventListener('click', async () => {
      const out = buildExport(take, {
        ...prefs,
        includeWav: prefs.includeWav && hasAudio,
        fileBase: customFileBase,
      });
      const files = [new File([out.midiBytes], `${out.fileBase}.mid`, { type: 'audio/midi' })];
      if (out.wavBytes) {
        files.push(new File([out.wavBytes], `${out.fileBase}.wav`, { type: 'audio/wav' }));
      }
      try {
        await navigator.share({ files });
      } catch (err) {
        if (err?.name !== 'AbortError') {
          triggerDownload(out.midiBytes, 'audio/midi', `${out.fileBase}.mid`);
          if (out.wavBytes) triggerDownload(out.wavBytes, 'audio/wav', `${out.fileBase}.wav`);
        }
      }
    });
  }

  return null;
}

// ---------- 路由器 ----------

async function renderRoute() {
  const seq = ++renderSeq;
  if (currentCleanup) {
    try {
      currentCleanup();
    } catch {}
    currentCleanup = null;
  }

  const route = parseHash(window.location.hash);
  let cleanup = null;
  if (route.view === 'home') cleanup = await renderHome(seq);
  else if (route.view === 'setup') cleanup = await renderSetup(seq);
  else if (route.view === 'settings') cleanup = renderSettings();
  else if (route.view === 'calibrate') cleanup = renderCalibrate(seq);
  else if (route.view === 'record') cleanup = await renderRecord(seq);
  else if (route.view === 'edit') cleanup = await renderEdit(seq, route.id);
  else if (route.view === 'export') cleanup = await renderExport(seq, route.id);
  else cleanup = await renderHome(seq);

  if (seq === renderSeq) {
    currentCleanup = typeof cleanup === 'function' ? cleanup : null;
  } else if (typeof cleanup === 'function') {
    cleanup();
  }
}

window.addEventListener('hashchange', () => void renderRoute());
void renderRoute();
