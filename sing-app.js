/**
 * 「唱歌轉 MIDI」單頁應用程式（sing.html）：
 * Hash 路由：#home、#takes、#setup、#settings、#range、#range-test、#calibrate、#record、#edit/<id>、#export/<id>。
 */
import './version.js';
import './src/ui/noZoom.js';
import { nativeSaveFile, nativeShareFile } from './src/native-bridge.js';
import {
  DEFAULT_SETTINGS,
  LIT_SWATCHES,
  NEEDLE_SWATCHES,
  effectiveGateDb,
  isColorTooClose,
  loadSettings,
  normalizeTuning,
  updateSettings,
} from './src/singSettings.js';
import * as singLibrary from './src/singLibrary.js';
import {
  filterTakes,
  formatBytes,
  homeSlice,
  keyLabel,
  sortTakes,
  totalBytes,
} from './src/takeListModel.js';
import { buildExport, buildExportFileBase } from './src/singExport.js';
import { parseHash, formatHash } from './src/ui/router.js';
import { createTapTempo } from './src/ui/tapTempo.js';
import { LANDSCAPE_MQ, createAccompanimentPiano, renderPianoPreviewSvg } from './src/ui/piano.js';
import { createMetronomeButton, createTransportMetronome } from './src/ui/metronomeIcon.js';
import { createPitchCanvas } from './src/ui/pitchCanvas.js';
import { createSmoothClock } from './src/ui/smoothClock.js';
import { createRangeTestKeyboard, renderVocalRangeSelector } from './src/ui/rangeChart.js';
import { SingPianoRoll } from './src/ui/singPianoRoll.js';
import { createTimeScrollbar } from './src/ui/timeScrollbar.js';
import {
  MicPermissionError,
  SingRecorder,
  calibrate,
  startRangePitchCapture,
} from './src/recorder.js';
import { Metronome } from './src/metronome.js';
import * as takeStore from './src/takeStore.js';
import { NoteEditor, MIN_LENGTH } from './src/editing.js';
import { Player } from './src/player.js';
import { encodeWav } from './src/wav.js';
import { createZip } from './src/zip.js';
import { detectKey } from './src/key.js';
import { RANGES, centsBetween, hzToMidi, noteName } from './src/range/notes.js';
import {
  MIN_MY_RANGE_SEMITONES,
  MY_RANGE_NAME,
  VOCAL_RANGE_PARTS,
  buildMeasuredRangeResult,
  highNoteGap,
  mergeMeasuredRange,
  recommendVoiceRange,
} from './src/range/vocalRange.js';
import {
  GLIDE_MAX_DURATION_SEC,
  SteadyNoteDetector,
  analyzeGlideFrames,
} from './src/range/rangeMeasure.js';
import { computeAccompanimentRange } from './src/range/accompanimentRange.js';
import { NoiseCalibrationRun, NOISE_CALIBRATION_MS, NOISE_CALIBRATION_WAIT_MS } from './src/noiseGate.js';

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

const APP_VERSION = self.APP_VERSION || 'dev';
const APP_BUILD = self.APP_BUILD || '';
const APP_VERSION_TEXT = `${APP_VERSION}${APP_BUILD ? ` · ${APP_BUILD}` : ''}`;

if ('serviceWorker' in navigator && !window.VocalMidiNative) {
  navigator.serviceWorker.register('sw.js').then((reg) => reg.update().catch(() => {})).catch(() => {});
}

// 問 service worker（離線快取）目前是哪一版；拿不到回 null。
function getCacheVersion(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sw = typeof navigator !== 'undefined' && navigator.serviceWorker;
    if (!sw || !sw.controller) { resolve(null); return; }
    const timer = setTimeout(() => { sw.removeEventListener('message', onMsg); resolve(null); }, timeoutMs);
    function onMsg(e) {
      if (e.data?.type !== 'version') return;
      clearTimeout(timer);
      sw.removeEventListener('message', onMsg);
      resolve(e.data);
    }
    sw.addEventListener('message', onMsg);
    try { sw.controller.postMessage('version'); } catch { clearTimeout(timer); resolve(null); }
  });
}

// 把「版本 x · 日期」填進 el；離線快取版本不同時加上提示與重新載入按鈕。
async function fillVersionLabel(el) {
  if (!el) return;
  el.textContent = `版本 v${APP_VERSION} · ${APP_BUILD.slice(0, 10)}`;
  const cache = await getCacheVersion();
  if (!el.isConnected || !cache?.appVersion) return;
  const same = cache.appVersion === APP_VERSION && (cache.appBuild || '') === APP_BUILD;
  if (same) return;
  el.innerHTML = `版本 ${esc(APP_VERSION_TEXT)}<br>離線快取是 ${esc(cache.appVersion)}${cache.appBuild ? ` · ${esc(cache.appBuild)}` : ''}，版本不一致 ` +
    '<button type="button" class="text-btn" data-reload style="font-size:12px;min-height:32px">重新載入</button>';
  el.querySelector('[data-reload]')?.addEventListener('click', () => location.reload());
}

// ---------- 共用小工具 ----------

const SVG_ICONS = {
  micOrange: `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#c2410c" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"></rect><path d="M5 10a7 7 0 0 0 14 0"></path><line x1="12" y1="17" x2="12" y2="22"></line></svg>`,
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
  close: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#3b4456" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><line x1="6" y1="6" x2="18" y2="18"></line><line x1="18" y1="6" x2="6" y2="18"></line></svg>`,
  retryArrow: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#1d2433" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12a8 8 0 1 0 2.5-5.8"></path><polyline points="4 4 4 9 9 9"></polyline></svg>`,
  pauseBars: `<svg width="32" height="32" viewBox="0 0 24 24" fill="#d93838" aria-hidden="true"><rect x="5" y="4" width="5" height="16" rx="1.2"></rect><rect x="14" y="4" width="5" height="16" rx="1.2"></rect></svg>`,
  micWhite: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"></rect><path d="M5 10a7 7 0 0 0 14 0"></path><line x1="12" y1="17" x2="12" y2="22"></line></svg>`,
  more: `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"></circle><circle cx="12" cy="12" r="2"></circle><circle cx="19" cy="12" r="2"></circle></svg>`,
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

function runWorkerAnalysis(payloadOrSamples, rate, options) {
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
    if (Array.isArray(payloadOrSamples)) {
      const segs = payloadOrSamples.map((seg) => ({
        ...seg,
        samples: new Float32Array(seg.samples),
      }));
      const transfer = segs.map((s) => s.samples.buffer);
      worker.postMessage({ segments: segs, rate, options }, transfer);
    } else if (payloadOrSamples?.midi instanceof Float64Array) {
      worker.postMessage({ curve: payloadOrSamples, options });
    } else {
      const copy = new Float32Array(payloadOrSamples);
      worker.postMessage({ samples: copy, rate, options }, [copy.buffer]);
    }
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

const activeOverlayClosers = new Set();

function closeAllOverlays() {
  for (const close of Array.from(activeOverlayClosers)) {
    close();
  }
}

function showToast(message, ms = 2000) {
  const existing = document.querySelector('.sing-toast');
  if (existing) existing.remove();
  const el = document.createElement('div');
  el.className = 'sing-toast';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  el.textContent = message;
  document.body.appendChild(el);
  const timer = setTimeout(() => {
    el.remove();
    activeOverlayClosers.delete(close);
  }, ms);
  function close() {
    clearTimeout(timer);
    el.remove();
    activeOverlayClosers.delete(close);
  }
  activeOverlayClosers.add(close);
  return close;
}

function openOverlayDialog({ kind = 'modal', html, onMount }) {
  const backdrop = document.createElement('div');
  backdrop.className = kind === 'sheet' ? 'sing-sheet-backdrop' : 'sing-modal-backdrop';
  backdrop.innerHTML = html;
  document.body.appendChild(backdrop);

  function close() {
    document.removeEventListener('keydown', onKeyDown);
    backdrop.remove();
    activeOverlayClosers.delete(close);
  }

  function onKeyDown(ev) {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      close();
    }
  }

  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop) close();
  });
  document.addEventListener('keydown', onKeyDown);
  activeOverlayClosers.add(close);

  if (typeof onMount === 'function') {
    onMount(backdrop, close);
  }
  return close;
}

function openConfirmDeleteModal({ title = '', count = 1, onConfirm }) {
  const heading = count > 1 ? `刪除 ${count} 筆錄音？` : `刪除『${title}』？`;
  return openOverlayDialog({
    kind: 'modal',
    html: `<div class="sing-modal" role="dialog" aria-modal="true" aria-labelledby="del-modal-title">
      <h2 id="del-modal-title" class="sing-modal-title">${esc(heading)}</h2>
      <p class="sing-modal-body">錄音和 MIDI 會一起刪掉，無法復原。</p>
      <div class="sing-modal-actions">
        <button type="button" class="sing-modal-btn" data-action="cancel">取消</button>
        <button type="button" class="sing-modal-btn is-danger" data-action="confirm">刪除</button>
      </div>
    </div>`,
    onMount(backdrop, close) {
      backdrop.querySelector('[data-action="cancel"]').addEventListener('click', close);
      const confirmBtn = backdrop.querySelector('[data-action="confirm"]');
      confirmBtn.addEventListener('click', async () => {
        confirmBtn.disabled = true;
        close();
        await onConfirm();
      });
    },
  });
}

function openRenameModal({ title = '', onSave }) {
  return openOverlayDialog({
    kind: 'modal',
    html: `<div class="sing-modal" role="dialog" aria-modal="true" aria-labelledby="rename-modal-title">
      <h2 id="rename-modal-title" class="sing-modal-title">重新命名</h2>
      <input type="text" id="rename-modal-input" class="sing-modal-input" value="${esc(title)}" aria-label="錄音名稱">
      <div class="sing-modal-actions">
        <button type="button" class="sing-modal-btn" data-action="cancel">取消</button>
        <button type="button" class="sing-modal-btn is-primary" data-action="save">儲存</button>
      </div>
    </div>`,
    onMount(backdrop, close) {
      const input = backdrop.querySelector('#rename-modal-input');
      const saveBtn = backdrop.querySelector('[data-action="save"]');
      const syncDisabled = () => {
        saveBtn.disabled = !input.value.trim();
      };
      syncDisabled();
      input.addEventListener('input', syncDisabled);
      input.focus();
      input.select();

      async function submit() {
        const nextTitle = input.value.trim();
        if (!nextTitle) return;
        saveBtn.disabled = true;
        close();
        await onSave(nextTitle);
      }

      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          void submit();
        }
      });
      backdrop.querySelector('[data-action="cancel"]').addEventListener('click', close);
      saveBtn.addEventListener('click', () => void submit());
    },
  });
}

function openTakeActionSheet(take, { onRename, onDuplicate, onExport, onDelete }) {
  return openOverlayDialog({
    kind: 'sheet',
    html: `<div class="sing-sheet" role="dialog" aria-modal="true" aria-label="${esc(take.title)} 操作選單">
      <div class="sing-sheet-title">${esc(take.title)}</div>
      <div class="sing-sheet-group">
        <button type="button" class="sing-sheet-btn" data-action="rename">重新命名</button>
        <button type="button" class="sing-sheet-btn" data-action="duplicate">複製一份</button>
        <button type="button" class="sing-sheet-btn" data-action="export">匯出</button>
        <button type="button" class="sing-sheet-btn is-danger" data-action="delete">刪除</button>
      </div>
      <button type="button" class="sing-sheet-btn sing-sheet-cancel" data-action="cancel">取消</button>
    </div>`,
    onMount(backdrop, close) {
      backdrop.querySelector('[data-action="rename"]').addEventListener('click', () => {
        close();
        onRename();
      });
      backdrop.querySelector('[data-action="duplicate"]').addEventListener('click', () => {
        close();
        onDuplicate();
      });
      backdrop.querySelector('[data-action="export"]').addEventListener('click', () => {
        close();
        onExport();
      });
      backdrop.querySelector('[data-action="delete"]').addEventListener('click', () => {
        close();
        onDelete();
      });
      backdrop.querySelector('[data-action="cancel"]').addEventListener('click', close);
    },
  });
}

/**
 * 建立錄音列表控制器（首頁「最近的錄音」與 #takes 共用）：
 * 支援左滑刪除、⋯ 選單（改名、複製、匯出、刪除）、以及管理模式批次刪除。
 */
function createTakesListController({
  pageEl,
  listEl,
  manageBtn,
  emptyText = '還沒有錄音，按上方「開始」試試看',
  footerRow = null,
  onReload,
}) {
  let manageMode = false;
  const selectedIds = new Set();
  let currentTakes = [];
  let openSwipeWrap = null;
  let manageBarEl = null;

  function closeOpenSwipe() {
    if (openSwipeWrap) {
      openSwipeWrap.classList.remove('is-swiped');
      const row = openSwipeWrap.querySelector('.take-row');
      if (row) row.style.transform = '';
      openSwipeWrap = null;
    }
  }

  function onDocPointerDown(ev) {
    if (!openSwipeWrap) return;
    if (!openSwipeWrap.contains(ev.target)) {
      closeOpenSwipe();
    }
  }
  document.addEventListener('pointerdown', onDocPointerDown);

  function syncManageBar() {
    if (!manageMode) {
      if (manageBarEl) {
        manageBarEl.remove();
        manageBarEl = null;
      }
      pageEl?.classList.remove('is-managing');
      return;
    }
    pageEl?.classList.add('is-managing');
    if (!manageBarEl) {
      manageBarEl = document.createElement('div');
      manageBarEl.className = 'manage-bar';
      manageBarEl.innerHTML = `<button type="button" class="manage-bar-btn" id="manage-select-all-btn">全選</button>
        <span class="manage-bar-count" id="manage-selected-count">已選 0 筆</span>
        <button type="button" class="manage-bar-btn is-danger" id="manage-delete-btn" disabled>刪除</button>`;
      document.body.appendChild(manageBarEl);

      manageBarEl.querySelector('#manage-select-all-btn').addEventListener('click', () => {
        const allSelected =
          currentTakes.length > 0 && currentTakes.every((t) => selectedIds.has(t.id));
        if (allSelected) {
          selectedIds.clear();
        } else {
          for (const t of currentTakes) selectedIds.add(t.id);
        }
        render(currentTakes);
      });

      manageBarEl.querySelector('#manage-delete-btn').addEventListener('click', () => {
        const ids = Array.from(selectedIds);
        if (ids.length === 0) return;
        openConfirmDeleteModal({
          count: ids.length,
          onConfirm: async () => {
            await singLibrary.deleteTakes(ids);
            manageMode = false;
            selectedIds.clear();
            syncManageBar();
            await onReload();
          },
        });
      });
    }

    const allSelected =
      currentTakes.length > 0 && currentTakes.every((t) => selectedIds.has(t.id));
    manageBarEl.querySelector('#manage-select-all-btn').textContent = allSelected
      ? '取消全選'
      : '全選';
    manageBarEl.querySelector('#manage-selected-count').textContent = `已選 ${selectedIds.size} 筆`;
    manageBarEl.querySelector('#manage-delete-btn').disabled = selectedIds.size === 0;
  }

  function setManageMode(next) {
    manageMode = Boolean(next);
    if (manageMode) closeOpenSwipe();
    else selectedIds.clear();
    if (manageBtn) manageBtn.textContent = manageMode ? '完成' : '管理';
    render(currentTakes);
    syncManageBar();
  }

  if (manageBtn) {
    manageBtn.addEventListener('click', () => {
      setManageMode(!manageMode);
    });
  }

  function formatTakeMeta(t) {
    const parts = [
      fmtDateShort(t.createdAt),
      fmtDuration(t.durationSec),
      `${fmtBpm(t.bpm)} BPM`,
    ];
    const k = keyLabel(t.key);
    if (k) parts.push(k);
    if (Number.isFinite(t.sizeBytes) && t.sizeBytes > 0) {
      parts.push(formatBytes(t.sizeBytes));
    }
    return parts.join(' · ');
  }

  function bindSwipe(wrap, rowEl, mainLink) {
    let startX = 0;
    let startY = 0;
    let baseX = 0;
    let lastX = 0;
    let decided = false;
    let isHorizontal = false;
    let moved = false;
    let suppressClick = false;
    let pointerId = null;

    rowEl.addEventListener('pointerdown', (ev) => {
      if (manageMode) return;
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      if (ev.target.closest('.take-more-btn')) return;
      if (openSwipeWrap && openSwipeWrap !== wrap) {
        closeOpenSwipe();
      }
      startX = ev.clientX;
      startY = ev.clientY;
      baseX = wrap.classList.contains('is-swiped') ? -80 : 0;
      lastX = baseX;
      decided = false;
      isHorizontal = false;
      moved = false;
      pointerId = ev.pointerId;
    });

    rowEl.addEventListener('pointermove', (ev) => {
      if (pointerId === null || ev.pointerId !== pointerId || manageMode) return;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!decided) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        decided = true;
        isHorizontal = Math.abs(dx) > Math.abs(dy);
        if (!isHorizontal) {
          pointerId = null;
          return;
        }
        rowEl.classList.add('is-swiping');
        try {
          rowEl.setPointerCapture(ev.pointerId);
        } catch {}
      }
      if (!isHorizontal) return;
      moved = true;
      lastX = Math.max(-88, Math.min(0, baseX + dx));
      rowEl.style.transform = `translateX(${lastX}px)`;
    });

    function finishSwipe(ev) {
      if (pointerId === null || ev.pointerId !== pointerId) return;
      pointerId = null;
      if (!isHorizontal) return;
      rowEl.classList.remove('is-swiping');
      rowEl.style.transform = '';
      if (moved) {
        suppressClick = true;
        setTimeout(() => {
          suppressClick = false;
        }, 80);
      }
      if (lastX <= -72) {
        wrap.classList.add('is-swiped');
        openSwipeWrap = wrap;
      } else {
        wrap.classList.remove('is-swiped');
        if (openSwipeWrap === wrap) openSwipeWrap = null;
      }
    }

    rowEl.addEventListener('pointerup', finishSwipe);
    rowEl.addEventListener('pointercancel', finishSwipe);

    mainLink.addEventListener('click', (ev) => {
      if (suppressClick) {
        ev.preventDefault();
        return;
      }
      if (manageMode) {
        ev.preventDefault();
        const id = mainLink.dataset.id;
        if (selectedIds.has(id)) selectedIds.delete(id);
        else selectedIds.add(id);
        const checkEl = rowEl.querySelector('.take-check');
        if (checkEl) checkEl.classList.toggle('is-checked', selectedIds.has(id));
        syncManageBar();
        return;
      }
      if (wrap.classList.contains('is-swiped')) {
        ev.preventDefault();
        closeOpenSwipe();
      }
    });
  }

  function render(takes, { totalCount = takes.length } = {}) {
    currentTakes = takes;
    openSwipeWrap = null;

    if (manageBtn) {
      manageBtn.classList.toggle('hidden', totalCount === 0);
      manageBtn.textContent = manageMode ? '完成' : '管理';
    }

    // 清除已不存在的選取 ID
    const validIds = new Set(takes.map((t) => t.id));
    for (const id of Array.from(selectedIds)) {
      if (!validIds.has(id)) selectedIds.delete(id);
    }

    if (!listEl) return;
    if (takes.length === 0) {
      listEl.innerHTML = `<div class="takes-empty">${esc(emptyText)}</div>`;
      syncManageBar();
      return;
    }

    listEl.innerHTML = '';
    for (const t of takes) {
      const wrap = document.createElement('div');
      wrap.className = 'take-swipe-wrap';
      wrap.dataset.takeId = t.id;

      const delAction = document.createElement('button');
      delAction.type = 'button';
      delAction.className = 'take-swipe-delete';
      delAction.textContent = '刪除';
      delAction.addEventListener('click', () => {
        closeOpenSwipe();
        openConfirmDeleteModal({
          title: t.title,
          count: 1,
          onConfirm: async () => {
            await singLibrary.deleteTake(t.id);
            await onReload();
          },
        });
      });

      const row = document.createElement('div');
      row.className = 'take-row';

      if (manageMode) {
        const check = document.createElement('span');
        check.className = `take-check${selectedIds.has(t.id) ? ' is-checked' : ''}`;
        check.setAttribute('aria-hidden', 'true');
        row.appendChild(check);
      }

      const main = document.createElement('a');
      main.href = `#edit/${encodeURIComponent(t.id)}`;
      main.className = 'take-row-main';
      main.dataset.id = t.id;
      main.innerHTML = `<span class="list-title">${esc(t.title)}</span>
        <span class="list-sub">${esc(formatTakeMeta(t))}</span>`;
      row.appendChild(main);

      if (!manageMode) {
        const moreBtn = document.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = 'icon-btn take-more-btn';
        moreBtn.setAttribute('aria-label', `${t.title} 更多操作`);
        moreBtn.innerHTML = SVG_ICONS.more;
        moreBtn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          closeOpenSwipe();
          openTakeActionSheet(t, {
            onRename: () => {
              openRenameModal({
                title: t.title,
                onSave: async (newTitle) => {
                  await singLibrary.updateTake(t.id, { title: newTitle });
                  await onReload();
                },
              });
            },
            onDuplicate: async () => {
              await singLibrary.duplicateTake(t.id);
              showToast('已複製', 2000);
              await onReload();
            },
            onExport: () => {
              navigate('export', t.id);
            },
            onDelete: () => {
              openConfirmDeleteModal({
                title: t.title,
                count: 1,
                onConfirm: async () => {
                  await singLibrary.deleteTake(t.id);
                  await onReload();
                },
              });
            },
          });
        });
        row.appendChild(moreBtn);
      }

      bindSwipe(wrap, row, main);
      wrap.appendChild(delAction);
      wrap.appendChild(row);
      listEl.appendChild(wrap);
    }

    if (footerRow && !manageMode) {
      const link = footerRow(takes);
      if (link) listEl.appendChild(link);
    }

    syncManageBar();
  }

  function cleanup() {
    document.removeEventListener('pointerdown', onDocPointerDown);
    if (manageBarEl) {
      manageBarEl.remove();
      manageBarEl = null;
    }
    closeAllOverlays();
  }

  return { render, setManageMode, cleanup };
}

function triggerDownload(bytes, mime, filename) {
  if (window.VocalMidiNative) {
    nativeSaveFile(bytes, mime, filename);
    return;
  }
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
  if (window.VocalMidiNative?.shareFile) return true;
  try {
    if (typeof navigator === 'undefined' || typeof navigator.canShare !== 'function') return false;
    const dummy = new File([new Uint8Array([1])], 'test.mid', { type: 'audio/midi' });
    return navigator.canShare({ files: [dummy] });
  } catch {
    return false;
  }
}

// iPhone／iPad（含 iPadOS 預設的「桌面版網站」UA）：Safari 一次點擊只放行一個下載。
function isAppleTouchDevice() {
  if (typeof navigator === 'undefined') return false;
  if (/iPad|iPhone|iPod/.test(navigator.userAgent)) return true;
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
}

// 下載多個檔：iOS 打包成一個 zip（只會觸發一次下載），桌面則逐一下載。
function downloadFiles(files, zipBase) {
  if (!files.length) return;
  if (files.length === 1) {
    triggerDownload(files[0].data, files[0].mime, files[0].name);
    return;
  }
  if (isAppleTouchDevice()) {
    triggerDownload(createZip(files.map((f) => ({ name: f.name, data: f.data }))), 'application/zip', `${zipBase}.zip`);
    return;
  }
  files.forEach((f, i) => setTimeout(() => triggerDownload(f.data, f.mime, f.name), i * 220));
}

// ---------- 1. 首頁 (#home) ----------

async function renderHome(seq) {
  appEl.innerHTML = `<div class="page page-home" id="view-home" data-view="home">
    <div style="display:flex;flex-direction:column;gap:4px">
      <h1 style="margin:0;font-size:26px;font-weight:700">VocalMIDI</h1>
      <p style="margin:0;font-size:14px;color:var(--muted);line-height:1.5">唱一段，直接變成 Logic、Cubase、GarageBand 能用的 MIDI。錄音只在這台手機上處理，不會上傳。</p>
    </div>

    <div id="home-unfinished-wrap" class="hidden"></div>

    <a href="#range-test" id="home-range-test-link" class="card home-step-card is-first">
      <span class="home-step-badge">第一步</span>
      <div style="display:flex;align-items:center;gap:12px">
        <div style="width:48px;height:48px;border-radius:12px;background:#fff1e6;display:flex;align-items:center;justify-content:center;flex-shrink:0">${SVG_ICONS.micOrange}</div>
        <div style="display:flex;flex-direction:column;gap:2px;flex:1">
          <span style="font-size:19px;font-weight:700;color:#b45309">先試唱測音域</span>
          <span id="home-range-sub" style="font-size:13px;color:#9a3412;line-height:1.5">測出你的最低音和最高音，伴奏琴會從你的最低音開始排</span>
        </div>
        <span style="color:#b45309">${SVG_ICONS.chevronRight}</span>
      </div>
    </a>


    <div class="card card-lg home-step-card">
      <span class="home-step-badge is-blue">第二步</span>
      <div style="display:flex;align-items:center;gap:12px">
        <div style="width:48px;height:48px;border-radius:12px;background:var(--accent-soft);display:flex;align-items:center;justify-content:center;flex-shrink:0">${SVG_ICONS.mic}</div>
        <div style="display:flex;flex-direction:column;gap:2px">
          <h2 style="margin:0;font-size:19px;font-weight:700">唱一段轉 MIDI</h2>
          <span style="font-size:13px;color:var(--muted)">跟著節拍器唱，輸出 MIDI＋對齊的錄音</span>
        </div>
      </div>
      <ul style="margin:0;padding-left:18px;font-size:13px;color:var(--ink-sub);line-height:1.7">
        <li>速度、拍號直接寫進 MIDI，放進 DAW 第 1 小節就對齊</li>
        <li>自動校正手機的錄音延遲</li>
        <li>錄完可以在捲簾上修音符</li>
      </ul>
      <a href="#setup" id="home-start-btn" class="btn-primary">開始</a>
    </div>

    <a href="song.html" id="home-song-link" class="card" style="flex-direction:row;align-items:center;gap:12px;padding:16px 20px;color:var(--ink)">
      <div style="width:40px;height:40px;border-radius:10px;background:#f0f1f5;display:flex;align-items:center;justify-content:center;flex-shrink:0">${SVG_ICONS.music}</div>
      <div style="display:flex;flex-direction:column;gap:2px;flex:1">
        <span style="font-size:15px;font-weight:700">從歌曲擷取旋律</span>
        <span style="font-size:12px;color:var(--muted);line-height:1.5">人聲分離很耗時，整首建議用電腦；手機適合 30 秒片段</span>
      </div>
      ${SVG_ICONS.chevronRight}
    </a>

    <div style="display:flex;flex-direction:column;gap:8px">
      <div class="home-takes-header">
        <h3 style="margin:0;font-size:14px;color:var(--muted);font-weight:500">最近的錄音</h3>
        <button type="button" id="home-manage-btn" class="text-btn hidden">管理</button>
      </div>
      <div id="home-takes-list" class="card-list">
        <div style="padding:16px;font-size:13px;color:var(--muted);text-align:center">載入中…</div>
      </div>
    </div>

    <div style="margin-top:auto;font-size:12px;color:var(--muted);text-align:center">VocalMIDI Fun2young 唱歌轉MIDI<br><span id="home-version"></span></div>
  </div>`;
  fillVersionLabel(document.getElementById('home-version'));

  {
    const st = loadSettings();
    const sub = document.getElementById('home-range-sub');
    if (sub && st.myRange && Array.isArray(st.myRange.raw)) {
      sub.textContent = `已測：我的音域 ${noteName(st.myRange.raw[0])}–${noteName(st.myRange.raw[1])}・點這裡重測`;
    }
  }

  // 載入未完成錄音與已完成列表（補齊舊資料 sizeBytes）
  const [unfinished, takesInitial] = await Promise.all([
    takeStore.listUnfinished().catch(() => []),
    singLibrary.backfillSizes().catch(() => singLibrary.listTakes().catch(() => [])),
  ]);
  if (seq !== renderSeq) return null;

  const pageEl = document.getElementById('view-home');
  const listEl = document.getElementById('home-takes-list');
  const manageBtn = document.getElementById('home-manage-btn');

  let allTakes = takesInitial;
  const listCtrl = createTakesListController({
    pageEl,
    listEl,
    manageBtn,
    emptyText: '還沒有錄音，按上方「開始」試試看',
    footerRow: () => {
      const sliced = homeSlice(allTakes, 5);
      if (!sliced.hasMore) return null;
      const a = document.createElement('a');
      a.href = '#takes';
      a.id = 'home-all-takes-link';
      a.className = 'list-row home-all-takes-link';
      a.innerHTML = `<span style="flex:1;font-weight:500;color:var(--accent)">全部錄音（${sliced.total}）</span>${SVG_ICONS.chevronRight}`;
      return a;
    },
    onReload: async () => {
      allTakes = await singLibrary.listTakes().catch(() => []);
      if (seq !== renderSeq) return;
      const sliced = homeSlice(allTakes, 5);
      listCtrl.render(sliced.items, { totalCount: sliced.total });
    },
  });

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
            const inputPayload =
              Array.isArray(loaded.segments) && loaded.segments.length > 0
                ? loaded.segments
                : loaded.samples;
            const tuningPrefs = settings.tuning;
            const res = await runWorkerAnalysis(inputPayload, s.rate || 48000, {
              bpm: s.bpm || settings.bpm,
              timeSig: s.timeSig || settings.timeSig,
              countInBars: s.countInBars ?? settings.countInBars,
              latencySec: latencyMs / 1000,
              quantize: { division: 0 },
              tuningMode: tuningPrefs.mode,
              snapStrength: tuningPrefs.snapStrength,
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
              tuningPrefs,
              noiseDb: res.noiseDb,
              clipCount: loaded.clipCount || 0,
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

  {
    const sliced = homeSlice(allTakes, 5);
    listCtrl.render(sliced.items, { totalCount: sliced.total });
  }

  return () => listCtrl.cleanup();
}

// ---------- 1b. 全部錄音 (#takes) ----------

const TAKES_SORT_KEY = 'sing:takes:sort';

function loadTakesSort() {
  try {
    const v = localStorage.getItem(TAKES_SORT_KEY);
    if (v === 'newest' || v === 'oldest' || v === 'name' || v === 'length') return v;
  } catch {}
  return 'newest';
}

function saveTakesSort(mode) {
  try {
    localStorage.setItem(TAKES_SORT_KEY, mode);
  } catch {}
}

async function renderTakes(seq) {
  let sortMode = loadTakesSort();
  let query = '';

  appEl.innerHTML = `<div class="page page-takes" id="view-takes" data-view="takes">
    <div class="topbar">
      <a href="#home" id="takes-back-btn" class="icon-btn back-btn" aria-label="返回首頁">${SVG_ICONS.back}</a>
      <h1>全部錄音</h1>
      <button type="button" id="takes-manage-btn" class="text-btn hidden">管理</button>
    </div>

    <div class="takes-search-wrap">
      <input type="search" id="takes-search-input" class="takes-search-input" placeholder="搜尋名稱" aria-label="搜尋名稱">
    </div>

    <div class="seg-group seg-4" id="takes-sort-group" role="group" aria-label="排序方式">
      <button type="button" class="seg-btn" data-sort="newest" aria-pressed="${sortMode === 'newest'}">最新</button>
      <button type="button" class="seg-btn" data-sort="oldest" aria-pressed="${sortMode === 'oldest'}">最舊</button>
      <button type="button" class="seg-btn" data-sort="name" aria-pressed="${sortMode === 'name'}">名稱</button>
      <button type="button" class="seg-btn" data-sort="length" aria-pressed="${sortMode === 'length'}">長度</button>
    </div>

    <div id="takes-list" class="card-list">
      <div style="padding:16px;font-size:13px;color:var(--muted);text-align:center">載入中…</div>
    </div>

    <div id="takes-storage-summary" class="takes-storage-summary"></div>
  </div>`;

  let allTakes = await singLibrary
    .backfillSizes()
    .catch(() => singLibrary.listTakes().catch(() => []));
  if (seq !== renderSeq) return null;

  const pageEl = document.getElementById('view-takes');
  const listEl = document.getElementById('takes-list');
  const manageBtn = document.getElementById('takes-manage-btn');
  const searchInput = document.getElementById('takes-search-input');
  const sortGroup = document.getElementById('takes-sort-group');
  const summaryEl = document.getElementById('takes-storage-summary');

  async function refreshStorageSummary() {
    if (!summaryEl) return;
    const totalCount = allTakes.length;
    const usedText = formatBytes(totalBytes(allTakes));
    let html = `<div>共 ${totalCount} 筆，用了 ${esc(usedText)}</div>`;
    try {
      if (navigator.storage && typeof navigator.storage.estimate === 'function') {
        const est = await navigator.storage.estimate();
        if (seq !== renderSeq) return;
        if (Number.isFinite(est?.usage) && Number.isFinite(est?.quota) && est.quota > 0) {
          const availGb = (Math.max(0, est.quota - est.usage) / 1024 ** 3).toFixed(1);
          html += `<div class="takes-storage-sub">這個網站在手機上共用了 ${esc(formatBytes(est.usage))}，可用約 ${availGb} GB</div>`;
        }
      }
    } catch {}
    summaryEl.innerHTML = html;
  }

  let listCtrl = null;
  function applyFilterAndSort() {
    const filtered = filterTakes(allTakes, query);
    const sorted = sortTakes(filtered, sortMode);
    if (listCtrl) {
      const emptyMsg =
        allTakes.length === 0 ? '還沒有錄音，按上方「開始」試試看' : '找不到符合的錄音';
      // 動態更新空狀態文案
      const prevEmpty = listEl.querySelector('.takes-empty');
      listCtrl.render(sorted, { totalCount: allTakes.length });
      if (sorted.length === 0) {
        const emptyEl = listEl.querySelector('.takes-empty');
        if (emptyEl) emptyEl.textContent = emptyMsg;
      } else if (prevEmpty) {
        prevEmpty.remove();
      }
    }
    void refreshStorageSummary();
  }

  listCtrl = createTakesListController({
    pageEl,
    listEl,
    manageBtn,
    emptyText: '找不到符合的錄音',
    onReload: async () => {
      allTakes = await singLibrary.listTakes().catch(() => []);
      if (seq !== renderSeq) return;
      applyFilterAndSort();
    },
  });

  if (searchInput) {
    searchInput.addEventListener('input', () => {
      query = searchInput.value;
      applyFilterAndSort();
    });
  }

  if (sortGroup) {
    sortGroup.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-sort]');
      if (!btn) return;
      const next = btn.dataset.sort;
      if (!next || next === sortMode) return;
      sortMode = next;
      saveTakesSort(sortMode);
      for (const b of sortGroup.querySelectorAll('[data-sort]')) {
        b.setAttribute('aria-pressed', String(b.dataset.sort === sortMode));
      }
      applyFilterAndSort();
    });
  }

  applyFilterAndSort();

  return () => listCtrl.cleanup();
}

// ---------- 2. 錄音設定 (#setup) ----------

async function renderSetup() {
  let settings = loadSettings();
  const cal = settings.calibration.speaker;
  const tapTempo = createTapTempo();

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

  const metVolPct = Math.round((settings.metronome?.volume ?? 0.8) * 100);
  const onlyCountIn = Boolean(settings.metronome?.onlyCountIn);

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

    <div class="card" style="gap:6px;padding:12px 16px">
      <span style="font-size:14px;color:var(--muted)">節拍器</span>
      <label style="display:flex;align-items:center;gap:10px;font-size:13px;color:var(--muted)">
        音量
        <input type="range" id="setup-met-vol" min="0" max="100" value="${metVolPct}" style="flex:1;accent-color:var(--accent)">
        <span id="setup-met-vol-val" style="width:36px;text-align:right;font-variant-numeric:tabular-nums">${metVolPct}%</span>
      </label>
      <label style="display:flex;align-items:center;gap:8px;font-size:13px;color:var(--ink-sub);min-height:36px;cursor:pointer">
        <input type="checkbox" id="setup-only-countin" ${onlyCountIn ? 'checked' : ''} style="width:18px;height:18px;accent-color:var(--accent)">
        <span>只響預備拍<span style="color:var(--muted)">（錄音不會有滴答聲）</span></span>
      </label>
    </div>

    <button type="button" id="setup-record-btn" class="btn-primary" style="margin-top:auto;min-height:54px;border-radius:14px;font-size:18px">
      下一步：準備錄音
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

  const metVolInput = document.getElementById('setup-met-vol');
  const metVolVal = document.getElementById('setup-met-vol-val');
  metVolInput.addEventListener('input', () => {
    const pct = Number(metVolInput.value);
    metVolVal.textContent = `${pct}%`;
    settings = updateSettings({ metronome: { volume: pct / 100 } });
  });

  document.getElementById('setup-only-countin').addEventListener('change', (e) => {
    settings = updateSettings({ metronome: { onlyCountIn: e.target.checked } });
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

  return () => {
    clearTimeout(tapResetTimer);
  };
}

// ---------- 3. 設定 (#settings) ----------

const TUNING_MODE_LABELS = {
  fixed: '固定 A=440',
  follow: '跟隨我的飄移',
  snap: '吸附到調內',
};

function renderTuningControls(id, prefs, description) {
  return `<div id="${id}" class="tuning-controls">
    <label>音準模式
      <select>${Object.entries(TUNING_MODE_LABELS).map(([mode, label]) =>
        `<option value="${mode}" ${mode === prefs.mode ? 'selected' : ''}>${label}</option>`).join('')}</select>
    </label>
    <label>吸附強度
      <input type="range" min="0" max="100" step="1" value="${Math.round(prefs.snapStrength * 100)}"
        ${prefs.mode === 'snap' ? '' : 'disabled'}>
      <output>${Math.round(prefs.snapStrength * 100)}%</output>
    </label>
    <small>${description}</small>
  </div>`;
}

function bindTuningControls(id, onChange) {
  const root = document.getElementById(id);
  const mode = root.querySelector('select');
  const strength = root.querySelector('input');
  const output = root.querySelector('output');
  function sync(prefs, locked = false) {
    mode.value = prefs.mode;
    strength.value = Math.round(prefs.snapStrength * 100);
    mode.disabled = locked;
    strength.disabled = locked || prefs.mode !== 'snap';
    output.value = `${strength.value}%`;
  }
  function change() {
    const prefs = normalizeTuning({ mode: mode.value, snapStrength: Number(strength.value) / 100 });
    sync(prefs);
    onChange(prefs);
  }
  mode.addEventListener('change', change);
  strength.addEventListener('input', change);
  return sync;
}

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
  const accomPreview = computeAccompanimentRange({
    rangeName: settings.rangeName,
    myRange: settings.myRange,
    octaveShift: 0,
  });
  let rangeSummaryText = settings.rangeName;
  if (settings.rangeName === MY_RANGE_NAME && settings.myRange) {
    const rLo = Array.isArray(settings.myRange.raw) ? settings.myRange.raw[0] : settings.myRange.low;
    const rHi = Array.isArray(settings.myRange.raw) ? settings.myRange.raw[1] : settings.myRange.high;
    rangeSummaryText = `我的音域 ${noteName(rLo)}–${noteName(rHi)}`;
  } else if (settings.rangeName in RANGES && settings.rangeName !== '完整 C2–C6') {
    const [rLo, rHi] = RANGES[settings.rangeName];
    rangeSummaryText = `${settings.rangeName} ${noteName(rLo)}–${noteName(rHi)}`;
  }

  appEl.innerHTML = `<div class="page" id="view-settings" data-view="settings">
    <div class="topbar">
      <a href="#setup" id="settings-back-btn" class="icon-btn back-btn" aria-label="返回">${SVG_ICONS.back}</a>
      <h1>設定</h1>
    </div>

    <a href="#range" id="settings-range-link" class="card" style="flex-direction:row;align-items:center;gap:12px;padding:4px 16px;min-height:60px;color:var(--ink)">
      <span class="list-row-main">
        <span style="font-size:15px">音域</span>
        <span class="list-sub">${esc(rangeSummaryText)}・伴奏琴從 ${esc(accomPreview.baseStartLabel)} 開始</span>
      </span>
      <span style="font-size:13px;color:var(--accent);font-weight:500;flex-shrink:0">試唱測音域</span>
      ${SVG_ICONS.chevronRight}
    </a>

    <div class="card">
      ${renderTuningControls('settings-tuning', settings.tuning, '套用於新錄音。吸附只調整接近兩個半音之間的音。')}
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

    <p style="margin:auto 0 0;font-size:12px;color:var(--muted);text-align:center">設定只存在這台裝置上<br><span id="settings-version"></span><br><span style="font-size:11px">鋼琴音色：Salamander Grand Piano V3 © Alexander Holm（<a href="https://creativecommons.org/licenses/by/3.0/" target="_blank" rel="noopener noreferrer" style="color:inherit;text-decoration:underline">CC BY 3.0</a>）</span></p>
  </div>`;

  updateColorSection();
  fillVersionLabel(document.getElementById('settings-version'));
  bindTuningControls('settings-tuning', (tuning) => {
    settings = updateSettings({ tuning });
  });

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

  document.getElementById('settings-diag-toggle').addEventListener('click', async () => {
    showDiag = !showDiag;
    const panel = document.getElementById('settings-diag-panel');
    const pre = document.getElementById('settings-diag-pre');
    panel.classList.toggle('hidden', !showDiag);
    if (showDiag && pre) {
      const cache = await getCacheVersion();
      const payload = {
        appVersion: APP_VERSION_TEXT,
        cacheVersion: cache ? `${cache.appVersion || '?'}${cache.appBuild ? ` · ${cache.appBuild}` : ''}` : null,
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

// ---------- 3a. 音域 (#range) ----------

function renderRange() {
  let settings = loadSettings();
  const rangeBackHref = (() => {
    try {
      return sessionStorage.getItem(RANGE_ORIGIN_KEY) === 'settings' ? '#settings' : '#home';
    } catch {
      return '#home';
    }
  })();

  function getSelectedLabelAndSpan() {
    if (settings.rangeName === MY_RANGE_NAME && settings.myRange) {
      const rLo = Array.isArray(settings.myRange.raw) ? settings.myRange.raw[0] : settings.myRange.low;
      const rHi = Array.isArray(settings.myRange.raw) ? settings.myRange.raw[1] : settings.myRange.high;
      return { title: MY_RANGE_NAME, span: `${noteName(rLo)}–${noteName(rHi)}` };
    }
    const [lo, hi] = RANGES[settings.rangeName] ?? RANGES['完整 C2–C6'];
    const title = settings.rangeName === '完整 C2–C6' ? '完整' : settings.rangeName;
    return { title, span: `${noteName(lo)}–${noteName(hi)}` };
  }

  function renderContent() {
    const { title, span } = getSelectedLabelAndSpan();
    const accom = computeAccompanimentRange({
      rangeName: settings.rangeName,
      myRange: settings.myRange,
      octaveShift: 0,
    });

    let myRangeSub = '我的音域：尚未測量（點下方按鈕直接清唱測試）';
    if (settings.myRange) {
      const rLo = Array.isArray(settings.myRange.raw) ? settings.myRange.raw[0] : settings.myRange.low;
      const rHi = Array.isArray(settings.myRange.raw) ? settings.myRange.raw[1] : settings.myRange.high;
      const rec = recommendVoiceRange(rLo, rHi);
      myRangeSub = `我的音域：${noteName(rLo)}–${noteName(rHi)}（試唱測得，最接近 ${rec.rangeName}）`;
    }

    appEl.innerHTML = `<div class="page" id="view-range" data-view="range">
      <div class="topbar">
        <a href="${rangeBackHref}" id="range-back-btn" class="icon-btn back-btn" aria-label="返回">${SVG_ICONS.back}</a>
        <h1>音域</h1>
      </div>

      <div class="card" style="gap:10px">
        <div style="display:flex;align-items:baseline;gap:8px">
          <span style="font-size:14px;color:var(--muted)">目前音域</span>
          <span id="range-cur-title" style="font-size:18px;font-weight:700">${esc(title)}</span>
          <span id="range-cur-span" style="font-size:14px;color:var(--ink-sub)">${esc(span)}</span>
        </div>
        <span style="font-size:13px;color:var(--muted)">${esc(myRangeSub)}</span>
        <a href="#range-test" id="range-test-btn" class="btn-primary" style="min-height:48px">
          ${SVG_ICONS.micWhite}試唱測音域
        </a>
      </div>

      <div class="card" style="padding:12px 10px;gap:6px">
        <span style="font-size:14px;color:var(--muted);padding:0 6px">選擇音域（點色條）</span>
        <div id="range-selector-mount"></div>
        <span style="font-size:12px;color:var(--muted);padding:0 6px">男聲：男低音、男中音、男高音　女聲：女低音、女中音、女高音</span>
      </div>

      <div class="card" style="gap:6px">
        <span style="font-size:15px;font-weight:700">伴奏琴的範圍</span>
        <div style="display:flex;justify-content:space-between;font-size:14px">
          <span style="color:var(--muted)">直拿（兩排）</span>
          <span id="range-accom-port" style="font-weight:700">${esc(accom.portrait.label)}</span>
        </div>
        <div style="display:flex;justify-content:space-between;font-size:14px">
          <span style="color:var(--muted)">橫拿（一排）</span>
          <span id="range-accom-land" style="font-weight:700">${esc(accom.landscape.label)}</span>
        </div>
        <span style="font-size:12px;color:var(--muted);line-height:1.5">測過音域：鍵盤從你的最低音開始排，往上確保最高音也在鍵盤上。沒測過：照所選聲部的最低音。錄音頁仍可用 ◀ ▶ 臨時切換八度。</span>
      </div>

      <div style="display:flex;flex-direction:column;gap:10px;margin-top:auto;padding-top:4px">
        <a href="#setup" id="range-next-setup-btn" class="btn-primary">下一步：錄音設定</a>
        <a href="#settings" id="range-advanced-btn" class="btn-outline">進階設定</a>
      </div>
    </div>`;

    renderVocalRangeSelector(document.getElementById('range-selector-mount'), {
      selectedRangeName: settings.rangeName,
      myRange: settings.myRange,
      onSelectRange(nextName) {
        settings = updateSettings({ rangeName: nextName, pianoOctaveShift: 0 });
        const keepY = window.scrollY;
        renderContent();
        window.scrollTo(0, keepY); // 重畫後維持原本的捲動位置，不跳回頂
      },
    });
  }

  renderContent();
  return null;
}

// ---------- 3b. 試唱測音域 (#range-test) ----------

function renderRangeTest(seq) {
  const settings = loadSettings();
  let method = 'twoNotes'; // 'twoNotes' | 'glide'
  let phase = 'intro'; // 'intro' | 'measuring' | 'confirm'
  let step = 'low'; // 'low' | 'high' | 'extend'
  let low = null;
  let high = null;
  let steadyProgress = 0;
  let hint = '唱你最低、還舒服的音，撐 1.5 秒';
  let hintTone = 'normal';
  let hasLowCandidate = false;
  let glideElapsedSec = 0;
  let liveSungMidi = null;
  let micStarting = false;
  let micError = null;

  let detector = new SteadyNoteDetector(440);
  let glideFrames = [];
  let glideStartMs = null;
  let glideTimer = null;
  let glideBest = null;
  let settleUntilMs = 0;
  let lowCandidate = null;
  let highCandidate = null;
  let captureHandle = null;
  let kbdCtrl = null;
  let disposed = false;
  let noiseRun = null;
  let calibrating = false;
  let gateMsg = '';
  let gateMsgTone = '';
  let quietWarn = false;
  let lastVoicedMs = 0;
  let belowGateSinceMs = null;

  const returnToRecord = (() => {
    try {
      return sessionStorage.getItem('vocalmidi.returnAfterRange') === 'record';
    } catch {
      return false;
    }
  })();
  const closeHref = returnToRecord ? '#record' : '#range';
  const clearReturnFlag = () => {
    try {
      sessionStorage.removeItem('vocalmidi.returnAfterRange');
    } catch {}
  };

  function fmtRangeText(lo, hi) {
    if (hi === null || hi === lo) return `${noteName(lo)}（1 個音）`;
    return `${noteName(lo)}–${noteName(hi)}（共 ${hi - lo} 個半音）`;
  }

  function stopGlideTimer() {
    if (glideTimer !== null) {
      clearInterval(glideTimer);
      glideTimer = null;
    }
    glideStartMs = null;
  }

  async function stopCapture() {
    stopGlideTimer();
    noiseRun?.cancel();
    noiseRun = null;
    calibrating = false;
    const h = captureHandle;
    captureHandle = null;
    if (h) {
      await h.stop().catch(() => {});
    }
  }

  function dbToMeterPct(db) {
    return Math.max(0, Math.min(100, ((db + 48) / 48) * 100));
  }

  function gateTickPct(st = loadSettings()) {
    return Math.max(2, Math.min(98, dbToMeterPct(effectiveGateDb(st))));
  }

  function gateTextContent(st = loadSettings()) {
    if (gateMsg) return gateMsg;
    return `噪音門檻 ${effectiveGateDb(st)} dB${st.noiseCalibrated ? '' : '（未校正）'}`;
  }

  function updateGateUI() {
    if (disposed || seq !== renderSeq) return;
    const st = loadSettings();
    const textEl = document.getElementById('rt-gate-text');
    const tickEl = document.getElementById('rt-gate-tick');
    const gateBtn = document.getElementById('rt-gate-btn');
    const startBtn = document.getElementById('range-test-start-btn');
    if (textEl) {
      textEl.textContent = gateTextContent(st);
      textEl.className = `rec-gate-text${gateMsgTone ? ` is-${gateMsgTone}` : ''}`;
    }
    if (tickEl) tickEl.style.left = `${gateTickPct(st).toFixed(1)}%`;
    if (gateBtn) gateBtn.disabled = calibrating || micStarting;
    if (startBtn) startBtn.disabled = calibrating || micStarting;
  }

  function updateQuietWarnUI() {
    const warnEl = document.getElementById('rt-quiet-warn');
    if (warnEl) warnEl.classList.toggle('hidden', !quietWarn);
  }

  function renderGateCardHtml(includeQuietWarn = false) {
    const st = loadSettings();
    const tickLeft = gateTickPct(st).toFixed(1);
    const textCls = `rec-gate-text${gateMsgTone ? ` is-${gateMsgTone}` : ''}`;
    const busy = calibrating || micStarting;
    return `<div class="card rt-gate-card">
      <div class="rt-meter-row">
        ${SVG_ICONS.micSm}
        <div class="meter-track-peak">
          <div id="rt-level-bar" class="meter-fill"></div>
          <div id="rt-gate-tick" class="meter-tick-gate" style="left:${tickLeft}%" title="噪音門檻"></div>
        </div>
        <span id="rt-peak-led" class="peak-led" role="status" aria-label="音量燈"></span>
      </div>
      <div class="rt-gate-row">
        <span id="rt-gate-text" class="${textCls}">${esc(gateTextContent(st))}</span>
        <button type="button" id="rt-gate-btn" class="rec-gate-btn" ${busy ? 'disabled' : ''}>校正</button>
      </div>
    </div>${includeQuietWarn ? `<p id="rt-quiet-warn" class="rt-quiet-warn${quietWarn ? '' : ' hidden'}" role="status">聲音太小，靠近一點或大聲一點</p>` : ''}`;
  }

  function resetDetector(settleMs = 0) {
    detector = new SteadyNoteDetector(440);
    settleUntilMs = settleMs > 0 ? performance.now() + settleMs : 0;
    steadyProgress = 0;
  }

  function updateLiveUI() {
    if (disposed || seq !== renderSeq) return;
    const noteEl = document.getElementById('rt-live-note');
    const centsEl = document.getElementById('rt-live-cents');
    const progFill = document.getElementById('rt-prog-fill');
    const hintEl = document.getElementById('rt-hint');
    const lowEl = document.getElementById('rt-low-val');
    const highEl = document.getElementById('rt-high-val');
    const spanEl = document.getElementById('rt-span-val');
    const lowCandBtn = document.getElementById('rt-lowest-btn');

    if (noteEl) {
      if (liveSungMidi !== null && Number.isFinite(liveSungMidi)) {
        const nearest = Math.round(liveSungMidi);
        const cents = Math.round((liveSungMidi - nearest) * 100);
        const sign = cents >= 0 ? '+' : '−';
        noteEl.textContent = noteName(nearest);
        if (centsEl) centsEl.textContent = `${sign}${Math.abs(cents)} cents`;
      } else {
        noteEl.textContent = '—';
        if (centsEl) centsEl.textContent = '尚未偵測到人聲';
      }
    }

    if (progFill) {
      const pct =
        method === 'glide'
          ? Math.round((glideElapsedSec / GLIDE_MAX_DURATION_SEC) * 100)
          : Math.round(steadyProgress * 100);
      progFill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    }
    if (hintEl) {
      hintEl.textContent =
        method === 'glide' && low !== null
          ? `已唱到 ${fmtRangeText(low, high)} · ${glideElapsedSec.toFixed(1)} / ${GLIDE_MAX_DURATION_SEC} 秒`
          : hint;
      hintEl.style.color =
        hintTone === 'needHigher'
          ? 'var(--danger-ink)'
          : hintTone === 'good'
            ? 'var(--ok)'
            : 'var(--muted)';
    }
    if (lowEl) lowEl.textContent = low !== null ? noteName(low) : '—';
    if (highEl) highEl.textContent = high !== null ? noteName(high) : '—';
    if (spanEl) {
      const curHi = high ?? (liveSungMidi !== null && low !== null ? Math.max(low, Math.round(liveSungMidi)) : null);
      spanEl.textContent =
        low !== null && curHi !== null ? `${noteName(low)}–${noteName(curHi)}` : '—';
    }
    if (lowCandBtn) lowCandBtn.disabled = !hasLowCandidate;

    if (kbdCtrl) {
      const targetMin =
        method === 'twoNotes' && step === 'high' && low !== null
          ? highNoteGap(low, low).targetMin
          : null;
      kbdCtrl.update({
        liveSungMidi,
        confirmedLowMidi: low,
        confirmedHighMidi: method === 'twoNotes' && step === 'high' ? null : high,
        highTargetMinMidi: targetMin,
      });
    }
  }

  function startGlideTimer() {
    stopGlideTimer();
    glideFrames = [];
    glideElapsedSec = 0;
    glideStartMs = performance.now();
    glideTimer = setInterval(() => {
      if (disposed || seq !== renderSeq || glideStartMs === null) return;
      const elapsed = (performance.now() - glideStartMs) / 1000;
      glideElapsedSec = Math.min(GLIDE_MAX_DURATION_SEC, elapsed);
      const a = analyzeGlideFrames(glideFrames, 440);
      const merged = mergeMeasuredRange(glideBest, a ? { low: a.rawLow, high: a.rawHigh } : null);
      low = merged ? merged.low : null;
      high = merged ? merged.high : null;
      updateLiveUI();
      if (elapsed >= GLIDE_MAX_DURATION_SEC) {
        finalizeGlide();
      }
    }, 100);
  }

  function finalizeGlide() {
    if (phase !== 'measuring' || method !== 'glide') return;
    const a = analyzeGlideFrames(glideFrames, 440);
    const merged = mergeMeasuredRange(glideBest, a ? { low: a.rawLow, high: a.rawHigh } : null);
    if (!merged) {
      hint = '沒有聽到聲音，請再滑一次';
      hintTone = 'needHigher';
      startGlideTimer();
      updateLiveUI();
      return;
    }
    glideBest = merged;
    low = merged.low;
    high = merged.high;
    goConfirm();
  }

  function goConfirm() {
    stopGlideTimer();
    liveSungMidi = null;
    phase = 'confirm';
    renderView();
  }

  function acceptLow(midi) {
    low = midi;
    high = null;
    highCandidate = null;
    step = 'high';
    resetDetector(800);
    hint = `最低音已確認（${noteName(midi)}）！可以先停一下，再唱最高音`;
    hintTone = 'good';
    renderView();
  }

  function handleLevel(rmsDb) {
    if (disposed || seq !== renderSeq) return;
    if (noiseRun?.active && Number.isFinite(rmsDb)) noiseRun.push(rmsDb);

    const barEl = document.getElementById('rt-level-bar');
    const ledEl = document.getElementById('rt-peak-led');
    const gateDb = effectiveGateDb();
    const color = !Number.isFinite(rmsDb)
      ? 'idle'
      : rmsDb >= -3
        ? 'red'
        : rmsDb >= -12
          ? 'yellow'
          : rmsDb >= gateDb
            ? 'green'
            : 'idle';
    if (barEl) {
      const pct = Number.isFinite(rmsDb) ? dbToMeterPct(rmsDb) : 0;
      barEl.style.width = `${pct.toFixed(0)}%`;
      barEl.style.background =
        color === 'red' ? '#e5383b' : color === 'yellow' ? '#eab308' : '#34a853';
    }
    if (ledEl) {
      ledEl.className = `peak-led${color !== 'idle' ? ` is-${color}` : ''}`;
    }

    if (phase === 'measuring' && !calibrating && Number.isFinite(rmsDb)) {
      const now = performance.now();
      if (rmsDb < gateDb) {
        if (belowGateSinceMs === null) belowGateSinceMs = now;
        if (now - belowGateSinceMs >= 4000 && now - lastVoicedMs >= 4000 && !quietWarn) {
          quietWarn = true;
          updateQuietWarnUI();
        }
      } else {
        belowGateSinceMs = null;
      }
    }
  }

  function handleFrame(frame) {
    if (phase !== 'measuring' || calibrating || disposed || seq !== renderSeq) return;
    const hasPitch = frame.hz > 0 && Number.isFinite(frame.hz);
    if (hasPitch) {
      lastVoicedMs = performance.now();
      belowGateSinceMs = null;
      if (quietWarn) {
        quietWarn = false;
        updateQuietWarnUI();
      }
    }
    const sungFloat = hasPitch ? hzToMidi(frame.hz, 440) : NaN;
    liveSungMidi = Number.isFinite(sungFloat) ? sungFloat : null;

    if (method === 'glide') {
      glideFrames.push({ t: frame.t, hz: frame.hz });
      updateLiveUI();
      return;
    }

    if (performance.now() < settleUntilMs) {
      updateLiveUI();
      return;
    }

    const status = detector.push({ t: frame.t, hz: frame.hz });

    if (step === 'low') {
      if (status.locked && status.midi !== null) {
        acceptLow(status.midi);
        return;
      }
      const peek = detector.peekStable(0.5);
      if (peek !== null && (lowCandidate === null || peek < lowCandidate)) {
        lowCandidate = peek;
        hasLowCandidate = true;
      }
      steadyProgress = status.progress;
      if (!hasPitch) {
        hint = '唱你最低、還舒服的音，撐 1.5 秒';
        hintTone = 'normal';
      } else if (status.stdCents !== null && status.stdCents >= 40) {
        hint = '音高跳動較大，請保持穩定';
        hintTone = 'normal';
      } else {
        hint = '偵測穩定中，請再撐一下…';
        hintTone = 'normal';
      }
      updateLiveUI();
      return;
    }

    if (low === null) return;

    if (step === 'high') {
      const peek = detector.peekStable(0.5);
      if (peek !== null && peek > low && (highCandidate === null || peek > highCandidate)) {
        highCandidate = peek;
      }
      if (status.locked && status.midi !== null) {
        const g = highNoteGap(low, status.midi);
        if (g.reached) {
          high = status.midi;
          steadyProgress = 1;
          goConfirm();
          return;
        }
        if (status.midi > low && (highCandidate === null || status.midi > highCandidate)) {
          highCandidate = status.midi;
        }
        resetDetector();
        hint = `${noteName(status.midi)} 離最低音太近，請往上唱到 ${noteName(g.targetMin)} 以上（還差 ${g.missingSemitones} 個半音）`;
        hintTone = 'needHigher';
        updateLiveUI();
        return;
      }
      const gap = hasPitch ? highNoteGap(low, sungFloat) : null;
      if (gap && !gap.reached) {
        steadyProgress = 0;
        hint = `請往上唱到 ${noteName(gap.targetMin)} 以上（還差 ${gap.missingSemitones} 個半音）`;
        hintTone = 'needHigher';
        updateLiveUI();
        return;
      }
      steadyProgress = status.progress;
      if (!hasPitch) {
        hint = `請唱最高、還舒服的音（${noteName(highNoteGap(low, low).targetMin)} 以上）`;
        hintTone = 'normal';
      } else if (status.stdCents !== null && status.stdCents >= 40) {
        hint = '音高跳動較大，請保持穩定';
        hintTone = 'normal';
      } else {
        hint = '偵測穩定中，請再撐一下…';
        hintTone = 'normal';
      }
      updateLiveUI();
      return;
    }

    // extend（想重測：只擴大不縮小）
    steadyProgress = status.progress;
    if (status.locked && status.midi !== null) {
      const m = status.midi;
      const hi = high ?? low;
      if (m < low) {
        low = m;
        hint = `最低音更新為 ${noteName(m)}！`;
        hintTone = 'good';
      } else if (m > hi) {
        high = m;
        hint = `最高音更新為 ${noteName(m)}！`;
        hintTone = 'good';
      } else {
        hint = `${noteName(m)} 在已測範圍內，試試更低或更高`;
        hintTone = 'normal';
      }
      resetDetector(800);
    }
    updateLiveUI();
  }

  async function ensureCapture() {
    if (captureHandle) {
      captureHandle.setGateDb(effectiveGateDb());
      return captureHandle;
    }
    captureHandle = await startRangePitchCapture({
      gateDb: effectiveGateDb(),
      onFrame: handleFrame,
      onLevel: handleLevel,
      onEnded() {
        if (disposed || seq !== renderSeq) return;
        micError = '麥克風已中斷，請重新開始';
        void stopCapture();
        phase = 'intro';
        renderView();
      },
    });
    if (disposed || seq !== renderSeq) {
      await stopCapture();
      return null;
    }
    return captureHandle;
  }

  async function runNoiseCalibration({ firstTime = false } = {}) {
    if (calibrating || noiseRun?.active) return false;
    micError = null;
    calibrating = true;
    gateMsg = firstTime ? '第一次使用：請保持安靜 2 秒，校正中…' : '請保持安靜 2 秒，校正中…';
    gateMsgTone = 'busy';
    updateGateUI();

    try {
      const handle = await ensureCapture();
      if (!handle) {
        calibrating = false;
        return false;
      }
    } catch (err) {
      calibrating = false;
      gateMsg = '';
      gateMsgTone = '';
      micError =
        err instanceof MicPermissionError
          ? err.message
          : err instanceof Error
            ? err.message
            : '無法啟動麥克風，請稍後再試';
      await stopCapture();
      if (phase !== 'intro') phase = 'intro';
      renderView();
      throw err;
    }

    return new Promise((resolve) => {
      noiseRun = new NoiseCalibrationRun(NOISE_CALIBRATION_MS, NOISE_CALIBRATION_WAIT_MS, (res) => {
        noiseRun = null;
        calibrating = false;
        if (disposed || seq !== renderSeq) {
          resolve(false);
          return;
        }
        if (res.ok) {
          updateSettings({ noiseGateDb: res.gateDb, noiseCalibrated: true });
          captureHandle?.setGateDb(res.gateDb);
          gateMsg = `噪音門檻已設為 ${res.gateDb} dB`;
          gateMsgTone = 'ok';
        } else if (res.reason === 'too-noisy') {
          gateMsg = '環境太吵，未變更設定';
          gateMsgTone = 'error';
        } else {
          gateMsg = '沒收到聲音，請再試一次';
          gateMsgTone = 'error';
        }
        if (phase === 'measuring') {
          lastVoicedMs = performance.now();
          belowGateSinceMs = null;
          quietWarn = false;
          updateQuietWarnUI();
        }
        updateGateUI();
        resolve(res.ok);
      });
    });
  }

  async function startMeasuring(selectedMethod) {
    method = selectedMethod;
    micError = null;
    micStarting = true;
    resetDetector();
    glideFrames = [];
    glideBest = null;
    lowCandidate = null;
    highCandidate = null;
    hasLowCandidate = false;
    step = 'low';
    low = null;
    high = null;
    glideElapsedSec = 0;
    liveSungMidi = null;
    quietWarn = false;
    belowGateSinceMs = null;
    hint = method === 'glide' ? '從最低滑到最高，再滑回來' : '唱你最低、還舒服的音，撐 1.5 秒';
    hintTone = 'normal';
    renderView();

    try {
      if (!loadSettings().noiseCalibrated) {
        await runNoiseCalibration({ firstTime: true });
        if (disposed || seq !== renderSeq) return;
      }
      const handle = await ensureCapture();
      if (!handle || disposed || seq !== renderSeq) {
        await stopCapture();
        return;
      }
      micStarting = false;
      lastVoicedMs = performance.now();
      belowGateSinceMs = null;
      quietWarn = false;
      phase = 'measuring';
      renderView();
      if (method === 'glide') startGlideTimer();
    } catch (err) {
      micStarting = false;
      micError =
        err instanceof MicPermissionError
          ? err.message
          : err instanceof Error
            ? err.message
            : '無法啟動麥克風，請稍後再試';
      await stopCapture();
      phase = 'intro';
      renderView();
    }
  }

  function renderView() {
    if (disposed || seq !== renderSeq) return;

    const headerHtml = `<div class="topbar">
      <h1 style="margin:0;font-size:20px;font-weight:700;flex:1">試唱測音域</h1>
      <a href="${closeHref}" id="range-test-close-btn" class="icon-btn" style="margin-right:-10px" aria-label="關閉">${SVG_ICONS.close}</a>
    </div>`;

    if (phase === 'confirm' && low !== null) {
      const hiVal = high ?? low;
      const res = buildMeasuredRangeResult(low, hiVal, method);
      const recPart = VOCAL_RANGE_PARTS.find((p) => p.name === res.recommended?.rangeName);
      const accom = computeAccompanimentRange({
        rangeName: MY_RANGE_NAME,
        myRange: res.ok ? res.myRange : { low, high: hiVal, raw: [low, hiVal] },
        octaveShift: 0,
      });

      appEl.innerHTML = `<div class="page" id="view-range-test" data-view="range-test">
        ${headerHtml}
        <div class="card" style="align-items:center;gap:6px">
          <span style="font-size:14px;color:var(--muted)">測到的範圍，滿意嗎？</span>
          <span style="font-size:38px;font-weight:700">${esc(noteName(low))} – ${esc(noteName(hiVal))}</span>
          <span style="font-size:14px;color:var(--ink-sub)">共 ${hiVal - low} 個半音</span>
          ${recPart ? `<span style="margin-top:4px;padding:4px 12px;border-radius:999px;background:${recPart.color};color:${recPart.darkText ? '#1d2433' : '#ffffff'};font-size:14px;font-weight:700">最接近：${esc(recPart.name)} ${esc(recPart.englishName)}</span>` : ''}
        </div>

        <div id="rt-confirm-kbd"></div>

        <div class="card" style="gap:8px">
          <span style="font-size:15px;font-weight:700">存成「我的音域」之後</span>
          <div style="display:flex;justify-content:space-between;font-size:14px">
            <span style="color:var(--muted)">伴奏琴（直拿兩排）</span>
            <span style="font-weight:700">${esc(accom.portrait.label)}</span>
          </div>
          <div style="display:flex;justify-content:space-between;font-size:14px">
            <span style="color:var(--muted)">伴奏琴（橫拿一排）</span>
            <span style="font-weight:700">${esc(accom.landscape.label)}</span>
          </div>
          <span style="font-size:12px;color:var(--muted);line-height:1.5">${
            res.ok && !res.narrow
              ? `練習時適合的範圍會內縮 1 個半音（${noteName(res.myRange.low)}–${noteName(res.myRange.high)}），跟 SingPitch-Lite 一樣。`
              : '跨度較小，會照實際測到的範圍存成「我的音域」。'
          }</span>
        </div>

        <p style="margin:0;font-size:13px;color:var(--ink-sub);line-height:1.6">想重測：保留這次結果再唱一次，只有更低或更高才會更新。</p>

        <div style="margin-top:auto;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px">
          <button type="button" id="rt-want-retest-btn" class="btn-outline">想重測</button>
          <button type="button" id="rt-done-best-btn" class="btn-primary">盡力了</button>
        </div>
      </div>`;

      const kbd = createRangeTestKeyboard(document.getElementById('rt-confirm-kbd'), {
        needleColor: settings.needleColor,
        showBottomBar: true,
        barColor: '#34a853',
      });
      kbd.update({ confirmedLowMidi: low, confirmedHighMidi: hiVal });

      document.getElementById('rt-want-retest-btn').addEventListener('click', () => {
        if (method === 'twoNotes') {
          resetDetector();
          step = 'extend';
          hint = `再唱一次：比 ${noteName(low)} 更低、或比 ${noteName(hiVal)} 更高才會更新`;
          hintTone = 'normal';
          phase = 'measuring';
          renderView();
        } else {
          hint = '再滑一次，只會擴大範圍';
          hintTone = 'normal';
          phase = 'measuring';
          renderView();
          startGlideTimer();
        }
      });

      document.getElementById('rt-done-best-btn').addEventListener('click', async () => {
        await stopCapture();
        const finalRes = buildMeasuredRangeResult(low, hiVal, method);
        if (finalRes.ok) {
          updateSettings({
            myRange: finalRes.myRange,
            rangeName: MY_RANGE_NAME,
            pianoOctaveShift: 0,
          });
        }
        clearReturnFlag();
        navigate(returnToRecord ? 'record' : 'range');
      });
      return;
    }

    const methodSegHtml = `<div class="seg-group seg-2" id="rt-method-seg">
      <button type="button" class="seg-btn" data-m="twoNotes" aria-pressed="${method === 'twoNotes'}">最低＋最高</button>
      <button type="button" class="seg-btn" data-m="glide" aria-pressed="${method === 'glide'}">滑音</button>
    </div>`;

    if (phase === 'intro') {
      appEl.innerHTML = `<div class="page" id="view-range-test" data-view="range-test">
        ${headerHtml}
        ${methodSegHtml}
        <div class="card" style="gap:8px">
          <span style="font-size:17px;font-weight:700">${method === 'twoNotes' ? '測出你的最低音與最高音' : '滑音快速測音域'}</span>
          <span style="font-size:14px;color:var(--ink-sub);line-height:1.5">${
            method === 'twoNotes'
              ? '先唱最低、再唱最高的穩定音（各撐約 1.5–2 秒）。鍵盤會跟著你的聲音變色，穩定後就確認下來。'
              : '從最低音輕鬆滑唱到最高音再滑回來（約 5–10 秒），鍵盤會即時塗出你唱到的範圍。'
          }</span>
        </div>
        <div id="rt-intro-kbd"></div>
        ${micError ? `<div class="notice-banner notice-danger" role="alert">${SVG_ICONS.warnTri}<span>${esc(micError)}</span></div>` : ''}
        <p style="margin:0;font-size:12px;color:var(--muted);text-align:center">測量過程不會播放任何鋼琴或伴奏聲，請直接清唱。</p>
        ${renderGateCardHtml(false)}
        <button type="button" id="range-test-start-btn" class="btn-primary" style="margin-top:auto" ${micStarting || calibrating ? 'disabled' : ''}>
          ${micStarting ? '正在開啟麥克風…' : '開始'}
        </button>
      </div>`;

      createRangeTestKeyboard(document.getElementById('rt-intro-kbd'), {
        needleColor: settings.needleColor,
      });

      document.querySelectorAll('#rt-method-seg .seg-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          method = btn.dataset.m === 'glide' ? 'glide' : 'twoNotes';
          renderView();
        });
      });

      document.getElementById('rt-gate-btn')?.addEventListener('click', () => {
        void runNoiseCalibration().catch(() => {});
      });

      document.getElementById('range-test-start-btn').addEventListener('click', () => {
        void startMeasuring(method);
      });
      return;
    }

    // measuring phase
    const targetMin =
      method === 'twoNotes' && step === 'high' && low !== null
        ? highNoteGap(low, low).targetMin
        : null;

    let stepTitle = '步驟 1：最低音';
    let stepDesc = '唱你最低、還舒服的音，撐 1.5 秒';
    if (method === 'glide') {
      stepTitle = '滑音測量中';
      stepDesc = '從最低滑到最高，再滑回來（最多 10 秒）';
    } else if (step === 'high' && targetMin !== null) {
      stepTitle = '步驟 2：最高音';
      stepDesc = `換唱最高、還舒服的音（${noteName(targetMin)} 以上，鍵盤藍條），撐 1.5 秒`;
    } else if (step === 'extend') {
      stepTitle = '擴大音域範圍';
      stepDesc = '再挑戰一次：唱得更低或更高，撐 1.5 秒';
    }

    let btnRowHtml = '';
    if (method === 'twoNotes' && step === 'low') {
      btnRowHtml = `<button type="button" id="rt-retry-step-btn" class="btn-outline">重唱</button>
        <button type="button" id="rt-lowest-btn" class="btn-primary" ${hasLowCandidate ? '' : 'disabled'}>這是我最低了</button>`;
    } else if (method === 'twoNotes' && step === 'high') {
      btnRowHtml = `<button type="button" id="rt-redo-low-btn" class="btn-outline">重測最低音</button>
        <button type="button" id="rt-cant-higher-btn" class="btn-primary">唱不上去了</button>`;
    } else {
      btnRowHtml = `<button type="button" id="rt-retry-step-btn" class="btn-outline">重唱</button>
        <button type="button" id="rt-finish-btn" class="btn-primary">完成</button>`;
    }

    appEl.innerHTML = `<div class="page" id="view-range-test" data-view="range-test">
      ${headerHtml}
      ${methodSegHtml}
      <div class="card" style="gap:6px">
        ${low !== null && method === 'twoNotes' && step === 'high' ? `<span style="font-size:13px;color:var(--ok);font-weight:700">✓ 最低音已確認：${esc(noteName(low))}</span>` : ''}
        <span style="font-size:17px;font-weight:700">${esc(stepTitle)}</span>
        <span style="font-size:14px;color:var(--ink-sub);line-height:1.5">${esc(stepDesc)}</span>
      </div>

      <div class="card" style="align-items:center;gap:4px">
        <span style="font-size:13px;color:var(--muted)">目前音高</span>
        <span id="rt-live-note" style="font-size:50px;font-weight:700;line-height:1.1">—</span>
        <span id="rt-live-cents" style="font-size:14px;color:var(--muted)">尚未偵測到人聲</span>
        <div style="width:100%;display:flex;flex-direction:column;gap:4px;margin-top:6px">
          <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--muted)">
            <span>${method === 'glide' ? '滑音時間' : '穩定度'}</span>
            <span id="rt-hint" aria-live="polite">${esc(hint)}</span>
          </div>
          <div class="range-progress-track"><div id="rt-prog-fill" class="range-progress-fill"></div></div>
        </div>
      </div>

      <div id="rt-live-kbd"></div>

      <div style="display:flex;justify-content:space-between;font-size:13px;color:var(--ink-sub);padding:0 4px">
        <span>最低音 <b id="rt-low-val">—</b></span>
        <span>最高音 <b id="rt-high-val">—</b></span>
        <span>目前範圍 <b id="rt-span-val">—</b></span>
      </div>

      <p style="margin:0;font-size:12px;color:var(--muted);text-align:center">測量過程不會播放任何鋼琴或伴奏聲，請直接清唱。</p>

      <div style="margin-top:auto;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px">
        ${btnRowHtml}
      </div>
      ${renderGateCardHtml(true)}
    </div>`;

    kbdCtrl = createRangeTestKeyboard(document.getElementById('rt-live-kbd'), {
      needleColor: settings.needleColor,
      showBottomBar: true,
      barColor: '#4ca4ff',
    });
    updateLiveUI();

    document.getElementById('rt-gate-btn')?.addEventListener('click', () => {
      void runNoiseCalibration().catch(() => {});
    });

    document.querySelectorAll('#rt-method-seg .seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextM = btn.dataset.m === 'glide' ? 'glide' : 'twoNotes';
        if (nextM !== method) void startMeasuring(nextM);
      });
    });

    document.getElementById('rt-retry-step-btn')?.addEventListener('click', () => {
      if (method === 'twoNotes') {
        resetDetector();
        hint = '請重新唱出穩定音高';
        hintTone = 'normal';
        updateLiveUI();
      } else {
        startGlideTimer();
      }
    });

    document.getElementById('rt-lowest-btn')?.addEventListener('click', () => {
      if (lowCandidate !== null) acceptLow(lowCandidate);
    });

    document.getElementById('rt-redo-low-btn')?.addEventListener('click', () => {
      resetDetector();
      low = null;
      high = null;
      lowCandidate = null;
      highCandidate = null;
      hasLowCandidate = false;
      step = 'low';
      hint = '請重新唱出最低音';
      hintTone = 'normal';
      renderView();
    });

    document.getElementById('rt-cant-higher-btn')?.addEventListener('click', () => {
      if (low === null) return;
      high = highCandidate ?? low;
      goConfirm();
    });

    document.getElementById('rt-finish-btn')?.addEventListener('click', () => {
      if (method === 'glide') finalizeGlide();
      else goConfirm();
    });
  }

  renderView();

  return () => {
    disposed = true;
    clearReturnFlag();
    void stopCapture();
  };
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

// ---------- 5. 錄音頁三狀態：準備中 → 錄音中 ⇄ 暫停中 (#record) ----------

async function renderRecord(seq) {
  let settings = loadSettings();
  let bpm = settings.bpm;
  const timeSig = settings.timeSig;
  const countInBars = settings.countInBars;
  const latencyMs = settings.calibration.speaker?.latencyMs ?? 0;

  const beatsPerBar = timeSig.num || 4;
  const beatUnitSec = () => (60 / bpm) * (4 / (timeSig.den || 4));
  const barDurationSec = () => beatUnitSec() * beatsPerBar;

  let recState = 'ready'; // 'ready' | 'recording' | 'paused'
  let previewMetOn = false;
  let recMetOn = true;
  let onlyCountIn = Boolean(settings.metronome?.onlyCountIn);
  let metVol = settings.metronome?.volume ?? 0.8;

  let pauseInfo = null; // { pauseSongSec, bar, beat, resumeBar, resumeSongSec }
  let currentBar = 1;
  let currentBeat = 0;
  let isCountIn = true;
  let countInTargetTotal = countInBars * beatsPerBar;
  let warnedAudibleKey = false;

  const landQuery = window.matchMedia(LANDSCAPE_MQ);
  const isTallLandscape = () => landQuery.matches && window.innerHeight > 500;
  // 橫拿改用新鍵名：舊比例是以固定基準 220 存的，套到新算法會讓鍵盤過高蓋住捲簾
  // 對音鍵盤／好彈鍵盤、直拿／橫拿各自記住拖曳高度
  const isPlayModeNow = () => (landQuery.matches ? settings.pianoPlayMode.landscape : settings.pianoPlayMode.portrait);
  const getDrawerKey = () =>
    landQuery.matches
      ? (isPlayModeNow() ? 'recordLandscapePlay' : 'recordLandscape2')
      : (isPlayModeNow() ? 'recordPortraitPlay' : 'recordPortrait2');
  const getDrawerPref = () => settings.pianoDrawer?.[getDrawerKey()] || null;

  // 直拿底部控制列（音量改成直立放在捲簾右側後，底部只剩門檻／錄音鈕／校正，預設變矮）
  const BOTTOM_PX_KEY = 'vocalmidi.recordBottomPx2';
  const clampBottomPx = (v) => Math.max(76, Math.min(200, Math.round(v)));
  const loadBottomPx = () => {
    try {
      const raw = Number(localStorage.getItem(BOTTOM_PX_KEY));
      return Number.isFinite(raw) && raw > 0 ? clampBottomPx(raw) : 92;
    } catch {
      return 132;
    }
  };
  const saveBottomPx = (px) => {
    try {
      localStorage.setItem(BOTTOM_PX_KEY, String(clampBottomPx(px)));
    } catch {
      // 忽略寫入失敗
    }
  };
  let bottomPx = loadBottomPx();

  appEl.innerHTML = `<div class="page page-record" id="view-record" data-view="record">
    <div class="rec-topbar">
      <div class="rec-status-row">
        <a href="#setup" id="rec-back-btn" class="icon-btn back-btn" aria-label="返回">${SVG_ICONS.back}</a>
        <h1 id="rec-title" class="portrait-only">準備錄音</h1>
        <span id="rec-state-pill" class="rec-state-pill is-ready">
          <span class="rec-dot"></span>
          <span id="rec-pill-text">準備中</span>
        </span>
      </div>

      <div class="rec-metro-card">
        <div class="rec-metro-top">
          <span id="rec-metro-mount"></span>
          <div id="rec-metro-right" class="rec-metro-right">
            <div id="rec-metro-ready-info" class="rec-metro-ready-info">
              <span id="rec-timesig-text" class="rec-timesig-text">${timeSig.num}/${timeSig.den}</span>
              <span id="rec-metro-hint" class="rec-metro-hint">點中間開始／停止（試聽）</span>
            </div>
            <div id="rec-beat-inline" class="rec-beat-inline hidden">
              <span id="rec-bar-num" class="beat-bar-num">${beatsPerBar * countInBars}</span>
              <div id="rec-beat-boxes" class="beat-boxes" style="grid-template-columns:repeat(${beatsPerBar},minmax(0,1fr))">
                ${Array.from({ length: beatsPerBar }, () => '<div class="beat-box"></div>').join('')}
              </div>
            </div>
          </div>
        </div>
        <div class="rec-metro-sub">
          <button type="button" id="rec-met-vol-btn" class="rec-met-vol-btn portrait-only" aria-label="節拍器音量" aria-expanded="false">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
              <path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>
              <path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path>
            </svg>
          </button>
          <div id="rec-met-vol-popover" class="rec-met-vol-popover">
            <label class="rec-metro-vol-label">
              音量
              <input type="range" id="rec-met-vol" min="0" max="100" value="${Math.round(metVol * 100)}">
              <span id="rec-met-vol-val" class="portrait-only" style="width:34px;text-align:right;font-variant-numeric:tabular-nums">${Math.round(metVol * 100)}%</span>
            </label>
          </div>
          <label class="rec-only-countin" title="勾選後錄音不會有滴答聲">
            <input type="checkbox" id="rec-only-countin" ${onlyCountIn ? 'checked' : ''}>
            <span>只響預備拍</span>
          </label>
        </div>
      </div>
    </div>

    <div id="rec-key-warn" class="notice-banner notice-warn hidden" role="status" style="padding:6px 12px;font-size:12px">
      ${SVG_ICONS.warnTri}<span>琴聲會被錄進去</span>
    </div>

    <div class="rec-middle">
      <div class="pitch-canvas-wrap" id="rec-pitch-wrap">
        <div class="rec-pitch-row">
          <canvas id="rec-pitch-canvas" class="pitch-canvas" aria-label="即時音高線"></canvas>
          <div class="rec-vmeter portrait-only" aria-hidden="true">
            <span id="rec-vpeak-led" class="peak-led"></span>
            <div class="rec-vmeter-track">
              <div id="rec-vlevel-bar" class="rec-vmeter-fill"></div>
              <div id="rec-vgate-tick" class="rec-vmeter-gate" title="噪音門檻"></div>
            </div>
            <span id="rec-vclip-count" class="rec-vmeter-clip">0</span>
          </div>
        </div>
        <span id="rec-pause-badge-top" class="pitch-pause-badge-top hidden"></span>
        <span id="rec-pause-badge-bot" class="pitch-pause-badge-bottom hidden"></span>
      </div>
      <div class="rec-side" id="rec-side">
        <div id="rec-bottom-grip" class="rec-bottom-grip portrait-only" role="separator" aria-orientation="horizontal" aria-label="拖曳調整底部控制列高度">
          <span class="rec-bottom-grip-pill"></span>
        </div>
        <div class="rec-meter-row">
          ${SVG_ICONS.micSm}
          <div class="meter-track-peak">
            <div id="rec-level-bar" class="meter-fill"></div>
            <div id="rec-gate-tick" class="meter-tick-gate" title="噪音門檻"></div>
            <div class="meter-tick-6db" title="-6 dBFS"></div>
          </div>
          <span id="rec-peak-led" class="peak-led" role="status" aria-label="音量燈：無聲"></span>
          <span id="rec-clip-count" class="clip-count-text">破音 0</span>
        </div>
        <div class="rec-bottom-row2">
          <div id="rec-gate-row" class="rec-gate-row">
            <span id="rec-gate-text" class="rec-gate-text"></span>
            <button type="button" id="rec-gate-btn" class="rec-gate-btn">校正</button>
          </div>
          <div id="rec-actions" class="rec-actions-v2"></div>
        </div>
      </div>
    </div>

    <div id="rec-piano-mount" class="rec-piano-mount"></div>
  </div>`;

  const recTitleEl = document.getElementById('rec-title');
  const statePillEl = document.getElementById('rec-state-pill');
  const pillTextEl = document.getElementById('rec-pill-text');
  const readyInfoEl = document.getElementById('rec-metro-ready-info');
  const metroHintEl = document.getElementById('rec-metro-hint');
  const beatInlineEl = document.getElementById('rec-beat-inline');
  const barNumEl = document.getElementById('rec-bar-num');
  const beatBoxes = [...document.querySelectorAll('#rec-beat-boxes .beat-box')];
  const pitchWrapEl = document.getElementById('rec-pitch-wrap');
  const pitchCanvasEl = document.getElementById('rec-pitch-canvas');
  const pauseBadgeTop = document.getElementById('rec-pause-badge-top');
  const pauseBadgeBot = document.getElementById('rec-pause-badge-bot');
  const levelBar = document.getElementById('rec-level-bar');
  const peakLed = document.getElementById('rec-peak-led');
  const clipCountEl = document.getElementById('rec-clip-count');
  const vLevelBar = document.getElementById('rec-vlevel-bar');
  const vPeakLed = document.getElementById('rec-vpeak-led');
  const vClipEl = document.getElementById('rec-vclip-count');
  const vGateTickEl = document.getElementById('rec-vgate-tick');
  const actionsEl = document.getElementById('rec-actions');
  const recSideEl = document.getElementById('rec-side');
  const bottomGripEl = document.getElementById('rec-bottom-grip');
  const gateTickEl = document.getElementById('rec-gate-tick');
  const gateRowEl = document.getElementById('rec-gate-row');
  const gateTextEl = document.getElementById('rec-gate-text');
  const gateBtnEl = document.getElementById('rec-gate-btn');
  let noiseRun = null;
  function updateGateTick() {
    if (!gateTickEl) return;
    const st = loadSettings();
    const pct = Math.max(2, Math.min(98, ((effectiveGateDb(st) + 48) / 48) * 100));
    gateTickEl.style.left = `${pct.toFixed(1)}%`;
    if (vGateTickEl) vGateTickEl.style.bottom = `${pct.toFixed(1)}%`;
  }
  function showGate(msg, tone = '') {
    const st = loadSettings();
    if (msg) {
      gateTextEl.textContent = msg;
    } else if (landQuery.matches) {
      gateTextEl.textContent = `噪音門檻 ${effectiveGateDb(st)} dB${st.noiseCalibrated ? '' : '（未校正）'}`;
    } else {
      gateTextEl.textContent = `噪音門檻\n${effectiveGateDb(st)} dB${st.noiseCalibrated ? '' : '（未校正）'}`;
    }
    gateTextEl.className = `rec-gate-text${tone ? ` is-${tone}` : ''}`;
    updateGateTick();
  }
  function startNoiseCalibration() {
    if (noiseRun?.active || recState === 'recording') return;
    gateBtnEl.disabled = true;
    showGate('請保持安靜 2 秒，校正中…', 'busy');
    noiseRun = new NoiseCalibrationRun(NOISE_CALIBRATION_MS, NOISE_CALIBRATION_WAIT_MS, (res) => {
      noiseRun = null;
      gateBtnEl.disabled = false;
      if (disposed || seq !== renderSeq) return;
      if (res.ok) {
        updateSettings({ noiseGateDb: res.gateDb, noiseCalibrated: true });
        recorder.setGateDb(res.gateDb);
        showGate(`噪音門檻已設為 ${res.gateDb} dB`, 'ok');
      } else if (res.reason === 'too-noisy') {
        showGate('環境太吵，未變更設定', 'error');
      } else {
        showGate('沒收到聲音，請再試一次', 'error');
      }
    });
  }
  gateBtnEl.addEventListener('click', startNoiseCalibration);
  showGate();
  const keyWarnEl = document.getElementById('rec-key-warn');

  const recorder = new SingRecorder();
  const pitchCtrl = createPitchCanvas(pitchCanvasEl, { bpm, timeSig });
  const smoothClock = createSmoothClock();
  let disposed = false;
  let busyProcessing = false;
  let rafId = 0;
  let latestSongSec = 0;
  let lastPillText = null;
  let pendingPianoPitch = null;
  let lastAppliedTargetMidi = undefined;
  let lastAppliedSungMidi = undefined;
  let keyWarnTimer = null;
  let previewReadyPromise = Promise.resolve(false);

  /** 僅在文字內容實際改變時更新狀態膠囊，避免每幀無謂的 DOM 寫入 */
  function setPillText(text) {
    if (text !== lastPillText) {
      lastPillText = text;
      pillTextEl.textContent = text;
    }
  }

  function syncPitchHeight() {
    pitchCanvasEl.style.height = '';
    pitchCtrl.resize();
  }

  function applyBottomHeight() {
    if (!recSideEl) return;
    recSideEl.style.height = landQuery.matches ? '' : `${bottomPx}px`;
  }
  applyBottomHeight();

  function getPortraitAvailForPitchAndPiano() {
    const viewH = document.getElementById('view-record')?.clientHeight || window.innerHeight || 844;
    const topbarH = document.querySelector('#view-record .rec-topbar')?.offsetHeight || 108;
    const warnH = keyWarnEl && !keyWarnEl.classList.contains('hidden') ? keyWarnEl.offsetHeight + 6 : 0;
    return Math.max(240, viewH - 30 - topbarH - warnH - bottomPx);
  }

  function getLandscapeAvailForPitchAndPiano() {
    // 用實際位置量：從中間列（捲簾＋錄音區）頂端到錄音頁內容底端，扣掉中間列與鍵盤之間的間距
    const viewEl = document.getElementById('view-record');
    const middleEl = document.querySelector('#view-record .rec-middle');
    if (!viewEl || !middleEl) return 300;
    // 版面還是直拿的狀態（中間列沒有高度）：先用保守值，排好後 reapplyPianoHeight 會再量
    if (middleEl.getBoundingClientRect().height < 1) {
      return Math.max(180, Math.round(window.innerHeight * 0.75));
    }
    const cs = getComputedStyle(viewEl);
    const padB = parseFloat(cs.paddingBottom) || 0;
    const gap = parseFloat(cs.rowGap || cs.gap) || 6;
    const bottom = viewEl.getBoundingClientRect().bottom - padB;
    const warnH = keyWarnEl && !keyWarnEl.classList.contains('hidden') ? keyWarnEl.offsetHeight + gap : 0;
    return Math.max(180, Math.floor(bottom - middleEl.getBoundingClientRect().top - gap - warnH));
  }

  function getPianoHeightConfig() {
    if (landQuery.matches) {
      // 中間（捲簾＋右側錄音區）至少保留 LAND_MIDDLE_MIN；鍵盤預設＝藍條＋琴鍵＋上緣 3
      // 手機好彈鍵盤：錄音鈕移到頂列，中間保留 168px 捲簾，其餘由鍵盤填滿；平板（tall）保留右側錄音區與 44px 藍條
      const play = isPlayModeNow();
      const tall = isTallLandscape();
      const LAND_MIDDLE_MIN = !tall && play ? 168 : 164;
      const avail = getLandscapeAvailForPitchAndPiano();
      let maxHeight = Math.max(90, avail - LAND_MIDDLE_MIN);
      let defaultHeight;
      if (!play) {
        // 對音鍵盤（橫拿）：最高鎖定白鍵寬 4.8 倍，預設即最高，只能往下拉或收合
        const estW = Math.max(200, document.getElementById('rec-piano-mount')?.clientWidth || window.innerWidth || 1024);
        const maxWhites = tall ? 30 : 21;
        const whites = Math.max(14, Math.min(maxWhites, Math.round(estW / (tall ? 52 : 44))));
        const wEst = estW / whites;
        maxHeight = Math.max(90, Math.min(maxHeight, 28 + 3 + Math.round(4.8 * wEst)));
        defaultHeight = maxHeight;
      } else if (tall) {
        const estW = document.getElementById('rec-piano-mount')?.clientWidth || window.innerWidth || 1024;
        const wEst = estW / Math.max(8, Math.round(estW / 65));
        maxHeight = Math.max(90, Math.min(maxHeight, 44 + 3 + Math.round(4.8 * wEst)));
        defaultHeight = maxHeight;
      } else {
        defaultHeight = maxHeight;
      }
      return { base: avail, defaultHeight, maxHeight };
    }
    const avail = getPortraitAvailForPitchAndPiano();
    const maxHeight = Math.max(140, avail - 80);
    // 直拿預設：鍵盤約佔捲簾＋鍵盤的 48%（原本 78% 太高，黑鍵顯得過長）
    // 好彈鍵盤：兩排各約 120px（藍條 34＋上下 6＋中間 10＋兩排 240）
    const defaultHeight = isPlayModeNow()
      ? Math.min(maxHeight, 290)
      : Math.min(maxHeight, Math.round(avail * 0.48));
    return { base: avail, defaultHeight, maxHeight };
  }

  const computeRangeHint = () => {
    if (recState !== 'ready') return null;
    if (!settings.myRange) return 'measure';
    return settings.rangeName === MY_RANGE_NAME ? 'mine' : 'use-mine';
  };

  applyPlayModeClass();
  const initDrawer = getDrawerPref();
  const initCfg = getPianoHeightConfig();
  const pianoCtrl = createAccompanimentPiano(document.getElementById('rec-piano-mount'), {
    rangeName: settings.rangeName,
    myRange: settings.myRange,
    octaveShift: settings.pianoOctaveShift,
    pianoSoundEnabled: settings.pianoSoundEnabled,
    needleColor: settings.needleColor,
    litColor: settings.litColor,
    showCLabels: settings.showCLabels,
    isLandscape: landQuery.matches,
    compactPortrait: true,
    playModePortrait: settings.pianoPlayMode.portrait,
    playModeLandscape: settings.pianoPlayMode.landscape,
    rangeHint: computeRangeHint(),
    onRangeHintClick(kind) {
      if (kind === 'use-mine' && settings.myRange) {
        settings = updateSettings({ rangeName: MY_RANGE_NAME, pianoOctaveShift: 0 });
        pianoCtrl.setOptions({
          rangeName: MY_RANGE_NAME,
          myRange: settings.myRange,
          octaveShift: 0,
          rangeHint: computeRangeHint(),
        });
        const lo = Array.isArray(settings.myRange.raw) ? settings.myRange.raw[0] : settings.myRange.low;
        const hi = Array.isArray(settings.myRange.raw) ? settings.myRange.raw[1] : settings.myRange.high;
        pianoCtrl.showTip(`已改用我的音域 ${noteName(lo)}–${noteName(hi)}`);
      } else if (kind === 'measure') {
        try {
          sessionStorage.setItem('vocalmidi.returnAfterRange', 'record');
        } catch {}
        navigate('range-test');
      }
    },
    onPlayModeChange({ isLandscape, playMode }) {
      settings = updateSettings({ pianoPlayMode: { [isLandscape ? 'landscape' : 'portrait']: playMode } });
      applyPlayModeClass();
      scheduleReapplyPianoHeight();
    },
    collapsed: initDrawer ? initDrawer.collapsed : false,
    expandedHeight: initDrawer?.ratio ? Math.round(initDrawer.ratio * initCfg.base) : undefined,
    defaultHeight: initCfg.defaultHeight,
    maxHeight: initCfg.maxHeight,
    onOctaveChange(nextShift) {
      settings = updateSettings({ pianoOctaveShift: nextShift });
    },
    onSoundToggle(enabled) {
      settings = updateSettings({ pianoSoundEnabled: enabled });
    },
    onAudibleKeyPress() {
      if (recState === 'recording' && !warnedAudibleKey) {
        warnedAudibleKey = true;
        keyWarnEl.classList.remove('hidden');
        clearTimeout(keyWarnTimer);
        keyWarnTimer = setTimeout(() => keyWarnEl.classList.add('hidden'), 3200);
      }
    },
    onDrawerDragLive({ collapsed, height }) {
      syncPitchHeight(collapsed, height);
    },
    onDrawerChange({ collapsed, height }) {
      const cfg = getPianoHeightConfig();
      const ratio = Math.max(0.15, Math.min(0.85, height / cfg.base));
      settings = updateSettings({
        pianoDrawer: { [getDrawerKey()]: { collapsed, ratio } },
      });
      syncPitchHeight(collapsed, collapsed ? 18 : height);
    },
  });

  syncPitchHeight();

  // 版面排好後重新套用鍵盤高度上限：首次建立或轉向的當下，iPhone 的版面常常還沒換成新方向，
  // 量到的可用高度會偏大（鍵盤太高、白鍵下半段被切掉），所以排好後再量一次
  function reapplyPianoHeight() {
    if (disposed || seq !== renderSeq) return;
    applyPlayModeClass();
    const pref = getDrawerPref();
    const cfg = getPianoHeightConfig();
    pianoCtrl.setOptions({
      defaultHeight: cfg.defaultHeight,
      maxHeight: cfg.maxHeight,
      // 沒有存過高度就用預設值（切換好彈／對音鍵盤時不沿用另一種的高度）
      expandedHeight: pref?.ratio ? Math.round(pref.ratio * cfg.base) : cfg.defaultHeight,
    });
    syncPitchHeight();
  }
  // 手機橫拿好彈鍵盤：錄音鈕、音量條、校正移到頂列（CSS 用 .is-play 切換版面）；平板（tall）保留右側欄
  function applyPlayModeClass() {
    const viewEl = document.getElementById('view-record');
    const on = landQuery.matches && !isTallLandscape() && settings.pianoPlayMode.landscape;
    if (viewEl) viewEl.classList.toggle('is-play', on);
    // 頂列空間不夠：「只響預備拍」收進喇叭按鈕的彈出框，回到一般版面再放回原位
    const countInLabel = document.querySelector('#view-record .rec-only-countin');
    const pop = document.getElementById('rec-met-vol-popover');
    const sub = document.querySelector('#view-record .rec-metro-sub');
    if (countInLabel && pop && sub) {
      if (on && countInLabel.parentElement !== pop) pop.appendChild(countInLabel);
      else if (!on && countInLabel.parentElement !== sub) sub.appendChild(countInLabel);
    }
  }
  let reapplyTimers = [];
  function scheduleReapplyPianoHeight() {
    for (const t of reapplyTimers) clearTimeout(t);
    reapplyTimers = [];
    requestAnimationFrame(() => requestAnimationFrame(reapplyPianoHeight));
    reapplyTimers.push(setTimeout(reapplyPianoHeight, 250), setTimeout(reapplyPianoHeight, 700));
  }
  scheduleReapplyPianoHeight();
  let resizeDebounce = null;
  const onWindowResizeForPiano = () => {
    clearTimeout(resizeDebounce);
    resizeDebounce = setTimeout(reapplyPianoHeight, 120);
  };
  window.addEventListener('resize', onWindowResizeForPiano);

  // 音高畫布容器大小變動時即時重算解析度
  let pitchRo = null;
  if (typeof ResizeObserver !== 'undefined') {
    pitchRo = new ResizeObserver(() => {
      if (!disposed && seq === renderSeq) syncPitchHeight();
    });
    pitchRo.observe(pitchWrapEl);
  }

  // 直式底部控制列上方握把拖曳調整高度（96px ~ 200px）
  let bottomDrag = null;
  if (bottomGripEl) {
    bottomGripEl.addEventListener('pointerdown', (e) => {
      if (landQuery.matches) return;
      e.preventDefault();
      bottomGripEl.setPointerCapture?.(e.pointerId);
      bottomDrag = { pointerId: e.pointerId, startY: e.clientY, startH: bottomPx };
    });
    bottomGripEl.addEventListener('pointermove', (e) => {
      if (!bottomDrag || bottomDrag.pointerId !== e.pointerId) return;
      const nextPx = clampBottomPx(bottomDrag.startH - (e.clientY - bottomDrag.startY));
      if (nextPx === bottomPx) return;
      bottomPx = nextPx;
      applyBottomHeight();
      const cfg = getPianoHeightConfig();
      pianoCtrl.setOptions({ defaultHeight: cfg.defaultHeight, maxHeight: cfg.maxHeight });
      syncPitchHeight();
    });
    const endBottomDrag = (e) => {
      if (!bottomDrag || bottomDrag.pointerId !== e.pointerId) return;
      bottomDrag = null;
      saveBottomPx(bottomPx);
      const cfg = getPianoHeightConfig();
      pianoCtrl.setOptions({ defaultHeight: cfg.defaultHeight, maxHeight: cfg.maxHeight });
      syncPitchHeight();
    };
    bottomGripEl.addEventListener('pointerup', endBottomDrag);
    bottomGripEl.addEventListener('pointercancel', endBottomDrag);
  }

  const metroCtrl = createTransportMetronome({
    bpm,
    enabled: previewMetOn,
    locked: false,
    timeSig,
    onToggle() {
      if (recState === 'ready') {
        previewMetOn = !previewMetOn;
        recorder.setPreviewMetronome({
          enabled: previewMetOn,
          bpm,
          timeSig,
          volume: metVol,
        });
        metroCtrl.update({ enabled: previewMetOn, playing: previewMetOn });
      } else {
        recMetOn = !recMetOn;
        recorder.setMetronome({ enabled: recMetOn });
        metroCtrl.update({ enabled: recMetOn });
      }
    },
    onBpmChange(nextBpm) {
      if (recState !== 'ready') return;
      bpm = nextBpm;
      settings = updateSettings({ bpm });
      pitchCtrl.setMeter({ bpm, timeSig });
      if (previewMetOn) {
        recorder.setPreviewMetronome({ enabled: true, bpm, timeSig, volume: metVol });
      }
      metroCtrl.update({ bpm });
    },
  });
  document.getElementById('rec-metro-mount').appendChild(metroCtrl.el);

  const metVolBtn = document.getElementById('rec-met-vol-btn');
  const metVolPopover = document.getElementById('rec-met-vol-popover');
  const closeMetVolPopover = () => {
    if (!metVolPopover || !metVolBtn) return;
    metVolPopover.classList.remove('is-open');
    metVolBtn.setAttribute('aria-expanded', 'false');
  };
  const onMetVolBtnClick = (e) => {
    e.stopPropagation();
    if (!metVolPopover || !metVolBtn) return;
    const open = !metVolPopover.classList.contains('is-open');
    metVolPopover.classList.toggle('is-open', open);
    metVolBtn.setAttribute('aria-expanded', String(open));
  };
  const onDocPointerDownForPop = (e) => {
    if (!metVolPopover?.classList.contains('is-open')) return;
    if (metVolPopover.contains(e.target) || metVolBtn?.contains(e.target)) return;
    closeMetVolPopover();
  };
  metVolBtn?.addEventListener('click', onMetVolBtnClick);
  document.addEventListener('pointerdown', onDocPointerDownForPop);

  document.getElementById('rec-met-vol').addEventListener('input', (e) => {
    const pct = Number(e.target.value);
    metVol = pct / 100;
    const valSpan = document.getElementById('rec-met-vol-val');
    if (valSpan) valSpan.textContent = `${pct}%`;
    settings = updateSettings({ metronome: { volume: metVol } });
    if (recState === 'ready' && previewMetOn) {
      recorder.setPreviewMetronome({ enabled: true, volume: metVol });
    } else if (recState === 'recording') {
      recorder.setMetronome({ volume: metVol });
    }
  });

  document.getElementById('rec-only-countin').addEventListener('change', (e) => {
    onlyCountIn = e.target.checked;
    settings = updateSettings({ metronome: { onlyCountIn } });
    if (recState === 'recording') {
      recorder.setMetronome({ onlyCountIn });
    }
  });

  function renderBeatBoxes() {
    if (isCountIn) {
      const remaining = Math.max(1, countInTargetTotal - ((currentBar - 1) * beatsPerBar + (currentBeat - 1)));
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

  function renderStateChrome() {
    const isLand = landQuery.matches;
    pianoCtrl.setOptions({ rangeHint: computeRangeHint() });
    gateRowEl.classList.toggle('hidden', recState === 'recording');
    gateBtnEl.textContent = isLand ? '校正環境噪音' : '校正';
    if (recState === 'recording' && noiseRun?.active) {
      noiseRun.cancel();
      noiseRun = null;
      gateBtnEl.disabled = false;
      showGate();
    }
    if (recState === 'ready') {
      recTitleEl.textContent = '準備錄音';
      statePillEl.className = 'rec-state-pill is-ready';
      setPillText('準備中');
      readyInfoEl.classList.remove('hidden');
      metroHintEl.textContent = '點中間開始／停止（試聽）';
      beatInlineEl.classList.add('hidden');
      pauseBadgeTop.classList.add('hidden');
      pauseBadgeBot.classList.add('hidden');
      metroCtrl.update({ enabled: previewMetOn, locked: false, bpm });

      actionsEl.innerHTML = `<button type="button" id="rec-start-btn" class="rec-circle-wrap is-danger-label" aria-label="錄音（先響 ${countInBars} 小節預備拍）">
        <span class="rec-main-circle"><span class="rec-red-dot"></span></span>
        <span>${isLand ? '錄音' : `預備 ${countInBars} 小節`}</span>
      </button>`;
      document.getElementById('rec-start-btn').addEventListener('click', () => void handleStart());
    } else if (recState === 'recording') {
      recTitleEl.textContent = '錄音中';
      statePillEl.className = 'rec-state-pill is-recording';
      setPillText(`${isLand ? '錄音中 ' : ''}${fmtDuration(Math.max(0, latestSongSec))}`);
      readyInfoEl.classList.add('hidden');
      beatInlineEl.classList.remove('hidden');
      pauseBadgeTop.classList.add('hidden');
      pauseBadgeBot.classList.add('hidden');
      metroCtrl.update({ enabled: recMetOn, locked: true, bpm });

      actionsEl.innerHTML = `<button type="button" id="rec-pause-btn" class="rec-circle-wrap" aria-label="錄音中・按一下暫停">
          <span class="rec-main-circle"><span class="rec-red-dot"></span></span>
          <span>暫停</span>
        </button>
        <button type="button" id="rec-stop-btn" class="rec-circle-wrap" aria-label="完成">
          <span class="rec-sub-circle"><span class="rec-dark-square"></span></span>
          <span>完成</span>
        </button>`;
      document.getElementById('rec-pause-btn').addEventListener('click', () => void handlePause());
      document.getElementById('rec-stop-btn').addEventListener('click', () => void handleFinish());
    } else {
      // paused
      const pSec = pauseInfo?.pauseSongSec ?? 0;
      recTitleEl.textContent = '暫停';
      statePillEl.className = 'rec-state-pill is-paused';
      setPillText(`暫停 ${fmtDuration(pSec)}`);
      readyInfoEl.classList.remove('hidden');
      metroHintEl.textContent = '暫停中速度鎖定';
      beatInlineEl.classList.add('hidden');
      pauseBadgeTop.classList.remove('hidden');
      pauseBadgeBot.classList.remove('hidden');
      pauseBadgeTop.textContent = `‖ 暫停在第 ${pauseInfo?.bar ?? 1} 小節第 ${pauseInfo?.beat ?? 1} 拍`;
      pauseBadgeBot.textContent = `繼續 ▶ 先響 1 小節，從第 ${pauseInfo?.resumeBar ?? 1} 小節接著錄`;
      metroCtrl.update({ enabled: recMetOn, locked: true, bpm });

      actionsEl.innerHTML = `<button type="button" id="rec-retry-btn" class="rec-circle-wrap" aria-label="重錄">
          <span class="rec-sub-circle">${SVG_ICONS.retryArrow}</span>
          <span>重錄</span>
        </button>
        <button type="button" id="rec-resume-btn" class="rec-circle-wrap" aria-label="暫停中・按一下繼續">
          <span class="rec-main-circle">${SVG_ICONS.pauseBars}</span>
          <span>繼續</span>
        </button>
        <button type="button" id="rec-stop-btn" class="rec-circle-wrap" aria-label="完成">
          <span class="rec-sub-circle"><span class="rec-dark-square"></span></span>
          <span>完成</span>
        </button>`;
      document.getElementById('rec-retry-btn').addEventListener('click', () => void handleResetToReady());
      document.getElementById('rec-resume-btn').addEventListener('click', () => void handleResume());
      document.getElementById('rec-stop-btn').addEventListener('click', () => void handleFinish());
    }
  }

  function startAnimationLoop() {
    cancelAnimationFrame(rafId);
    const tick = () => {
      if (disposed || seq !== renderSeq) return;
      if (pendingPianoPitch) {
        const { targetMidi, sungMidi } = pendingPianoPitch;
        pendingPianoPitch = null;
        if (targetMidi !== lastAppliedTargetMidi || sungMidi !== lastAppliedSungMidi) {
          lastAppliedTargetMidi = targetMidi;
          lastAppliedSungMidi = sungMidi;
          pianoCtrl.setValues({ targetMidi, sungMidi });
        }
      }
      if (recorder.ctx && recorder.active) {
        if (recState === 'recording') {
          const smoothNow = smoothClock.now(recorder.ctx);
          latestSongSec =
            recorder.currentStartSongSec +
            (smoothNow - recorder.t0 - recorder.countInDurationSec);
          setPillText(`${landQuery.matches ? '錄音中 ' : ''}${fmtDuration(Math.max(0, latestSongSec))}`);
          metroCtrl.update({
            enabled: recMetOn,
            playing: true,
            locked: true,
            bpm,
            timeSig,
            sec: smoothNow - recorder.t0,
            firstBeat: 0,
          });
          pitchCtrl.draw(latestSongSec);
        } else if (recState === 'ready') {
          const smoothNow = smoothClock.now(recorder.ctx);
          latestSongSec = smoothNow - recorder.previewBaseT;
          const metPlaying = Boolean(previewMetOn && recorder.metronome?.running);
          metroCtrl.update({
            enabled: previewMetOn,
            playing: metPlaying,
            locked: false,
            bpm,
            timeSig,
            sec: metPlaying ? smoothNow - recorder.metronome.t0 : 0,
            firstBeat: 0,
          });
          pitchCtrl.draw(latestSongSec);
        } else if (recState === 'paused') {
          metroCtrl.update({ enabled: recMetOn, playing: false, locked: true, bpm });
          pitchCtrl.draw(pauseInfo?.pauseSongSec ?? latestSongSec);
        }
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  async function handleStart() {
    if (busyProcessing || recState !== 'ready') return;
    busyProcessing = true;
    try {
      const ok = await previewReadyPromise;
      if (!ok || disposed || seq !== renderSeq || !recorder.active || recState !== 'ready') return;
      previewMetOn = false;
      recMetOn = true;
      warnedAudibleKey = false;
      pitchCtrl.reset();
      smoothClock.reset();
      isCountIn = countInBars > 0;
      countInTargetTotal = countInBars * beatsPerBar;
      currentBar = 1;
      currentBeat = 0;
      latestSongSec = -countInBars * barDurationSec();
      recState = 'recording';
      renderStateChrome();
      renderBeatBoxes();

      await recorder.startRecording({
        bpm,
        timeSig,
        countInBars,
        title: defaultTakeTitle(),
        metronome: { enabled: recMetOn, onlyCountIn, volume: metVol },
        onBeat({ bar, beat, countIn }) {
          if (disposed || seq !== renderSeq) return;
          isCountIn = countIn;
          currentBar = bar;
          currentBeat = beat;
          renderBeatBoxes();
        },
      });
    } finally {
      busyProcessing = false;
    }
  }

  async function handlePause() {
    if (busyProcessing || recState !== 'recording') return;
    busyProcessing = true;
    try {
      const info = await recorder.pauseRecording();
      if (!info || disposed || seq !== renderSeq) return;
      pauseInfo = info;
      smoothClock.reset();
      recState = 'paused';
      renderStateChrome();
    } finally {
      busyProcessing = false;
    }
  }

  async function handleResume() {
    if (busyProcessing || recState !== 'paused' || !pauseInfo) return;
    busyProcessing = true;
    try {
      const resumeBar = pauseInfo.resumeBar;
      const resumeSongSec = pauseInfo.resumeSongSec;
      isCountIn = true;
      countInTargetTotal = beatsPerBar;
      currentBar = 1;
      currentBeat = 0;
      latestSongSec = resumeSongSec - barDurationSec();
      smoothClock.reset();
      recState = 'recording';
      renderStateChrome();
      renderBeatBoxes();

      await recorder.resumeRecording({
        resumeSongSec,
        metronome: { enabled: recMetOn, onlyCountIn, volume: metVol },
        onBeat({ bar, beat, countIn }) {
          if (disposed || seq !== renderSeq) return;
          isCountIn = countIn;
          currentBar = countIn ? bar : resumeBar + (bar - 1);
          currentBeat = beat;
          renderBeatBoxes();
        },
      });
    } finally {
      busyProcessing = false;
    }
  }

  async function handleResetToReady() {
    if (busyProcessing) return;
    busyProcessing = true;
    try {
      await recorder.resetToReady();
      pauseInfo = null;
      warnedAudibleKey = false;
      pitchCtrl.reset();
      smoothClock.reset();
      clipCountEl.textContent = '破音 0';
      clipCountEl.classList.remove('has-clip');
      if (vClipEl) {
        vClipEl.textContent = '0';
        vClipEl.classList.remove('has-clip');
      }
      recState = 'ready';
      renderStateChrome();
    } finally {
      busyProcessing = false;
    }
  }

  async function handleFinish() {
    if (busyProcessing || (recState !== 'recording' && recState !== 'paused')) return;
    busyProcessing = true;
    cancelAnimationFrame(rafId);

    const closeBusy = showBusyOverlay('分析中…', '正在擷取音高並建立 MIDI 音符');
    try {
      const rec = await recorder.finishRecording();
      lastDiagnostics = { ...(lastDiagnostics || {}), recorder: rec.diagnostics };
      const title = defaultTakeTitle();
      const tuningPrefs = loadSettings().tuning;
      const res = await runWorkerAnalysis(rec.segments, rec.rate, {
        bpm,
        timeSig,
        countInBars,
        latencySec: latencyMs / 1000,
        quantize: { division: 0 },
        tuningMode: tuningPrefs.mode,
        snapStrength: tuningPrefs.snapStrength,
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
        tuningPrefs,
        noiseDb: res.noiseDb,
        clipCount: rec.clipCount || 0,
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
  }

  const onOrientationChange = () => {
    if (disposed || seq !== renderSeq) return;
    closeMetVolPopover();
    applyBottomHeight();
    const pref = getDrawerPref();
    const cfg = getPianoHeightConfig();
    pianoCtrl.setOptions({
      isLandscape: landQuery.matches,
      rangeHint: computeRangeHint(),
      collapsed: pref ? pref.collapsed : false,
      defaultHeight: cfg.defaultHeight,
      maxHeight: cfg.maxHeight,
      expandedHeight: pref?.ratio ? Math.round(pref.ratio * cfg.base) : undefined,
    });
    syncPitchHeight();
    showGate();
    renderStateChrome();
    scheduleReapplyPianoHeight();
  };
  landQuery.addEventListener('change', onOrientationChange);

  renderStateChrome();

  let audioUnlockBound = false;
  let audioHintShown = false;
  const onDocPointerDownForAudio = () => {
    if (disposed || seq !== renderSeq || !recorder.audioSuspended) return;
    void recorder.unlockAudio().then((ok) => {
      if (!ok || disposed || seq !== renderSeq) return;
      if (audioHintShown) {
        audioHintShown = false;
        showGate();
      }
      if (!loadSettings().noiseCalibrated) startNoiseCalibration();
    });
  };
  function watchAudioUnlock() {
    if (!audioUnlockBound) {
      audioUnlockBound = true;
      document.addEventListener('pointerdown', onDocPointerDownForAudio, true);
      document.addEventListener('touchend', onDocPointerDownForAudio, true);
      // 切到背景再回來時 iOS 也可能把音訊暫停
      if (recorder.ctx) {
        recorder.ctx.addEventListener('statechange', () => {
          if (disposed || seq !== renderSeq) return;
          if (recorder.audioSuspended && !audioHintShown) {
            audioHintShown = true;
            showGate('點一下畫面開始偵測音高', 'error');
          }
        });
      }
    }
    if (recorder.audioSuspended && !audioHintShown) {
      audioHintShown = true;
      showGate('點一下畫面開始偵測音高', 'error');
    }
  }

  previewReadyPromise = (async () => {
    try {
      await recorder.openPreview({
        gateDb: effectiveGateDb(),
        bpm,
        timeSig,
        onPitch({ songSec, hz, db }) {
          if (disposed || seq !== renderSeq) return;
          if (recState !== 'paused') {
            pitchCtrl.pushPoint({ songSec, hz, db });
          }
          if (hz > 0 && Number.isFinite(hz)) {
            const m = 69 + 12 * Math.log2(hz / 440);
            pendingPianoPitch = { targetMidi: Math.round(m), sungMidi: m };
          } else {
            pendingPianoPitch = { targetMidi: null, sungMidi: null };
          }
        },
        onLevel(info) {
          if (disposed || seq !== renderSeq) return;
          if (noiseRun?.active && Number.isFinite(info.rmsDb)) noiseRun.push(info.rmsDb);
          const pct = Math.max(0, Math.min(100, ((info.peakDb + 48) / 48) * 100));
          levelBar.style.width = `${pct.toFixed(0)}%`;
          if (vLevelBar) {
            vLevelBar.style.height = `${pct.toFixed(0)}%`;
            vLevelBar.style.background = info.color === 'red' ? '#e5383b' : info.color === 'yellow' ? '#eab308' : '#34a853';
          }
          if (vPeakLed) vPeakLed.className = `peak-led${info.color !== 'idle' ? ` is-${info.color}` : ''}`;
          if (vClipEl) {
            vClipEl.textContent = String(info.clipCount);
            vClipEl.classList.toggle('has-clip', info.clipCount > 0);
          }
          levelBar.style.background =
            info.color === 'red'
              ? '#e5383b'
              : info.color === 'yellow'
                ? '#eab308'
                : '#34a853';

          peakLed.className = `peak-led${info.color !== 'idle' ? ` is-${info.color}` : ''}`;
          const ledLabel =
            info.color === 'red'
              ? '音量燈：破音'
              : info.color === 'yellow'
                ? '音量燈：接近過載'
                : info.color === 'green'
                  ? '音量燈：正常'
                  : '音量燈：無聲';
          peakLed.setAttribute('aria-label', ledLabel);

          clipCountEl.textContent = `破音 ${info.clipCount}`;
          clipCountEl.classList.toggle('has-clip', info.clipCount > 0);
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
        return false;
      }
      const viewRec = document.getElementById('view-record');
      if (viewRec) viewRec.dataset.micReady = '1';
      // iOS 直接開到錄音頁（沒經過點擊）時音訊會被暫停：音高線、對音線、亮鍵都不會動，提示點一下畫面
      watchAudioUnlock();
      if (!loadSettings().noiseCalibrated && !recorder.audioSuspended) startNoiseCalibration();
      startAnimationLoop();
      return true;
    } catch (err) {
      if (disposed || seq !== renderSeq) return false;
      const isPerm = err instanceof MicPermissionError || err?.name === 'MicPermissionError';
      appEl.innerHTML = `<div class="page" data-view="record">
        <div class="topbar">
          <a href="#setup" class="icon-btn back-btn" aria-label="返回設定">${SVG_ICONS.back}</a>
          <h1>無法開始錄音</h1>
        </div>
        <div class="notice-banner notice-danger">${SVG_ICONS.warnTri}<span>${esc(isPerm ? '沒有麥克風權限，請在瀏覽器或系統設定中允許此網站使用麥克風，然後再試一次。' : err.message)}</span></div>
        <a href="#setup" class="btn-primary" style="margin-top:auto">返回設定</a>
      </div>`;
      return false;
    }
  })();

  await previewReadyPromise;

  return () => {
    disposed = true;
    noiseRun?.cancel();
    clearTimeout(keyWarnTimer);
    cancelAnimationFrame(rafId);
    landQuery.removeEventListener('change', onOrientationChange);
    window.removeEventListener('resize', onWindowResizeForPiano);
    clearTimeout(resizeDebounce);
    for (const t of reapplyTimers) clearTimeout(t);
    document.removeEventListener('pointerdown', onDocPointerDownForPop);
    document.removeEventListener('pointerdown', onDocPointerDownForAudio, true);
    document.removeEventListener('touchend', onDocPointerDownForAudio, true);
    pitchRo?.disconnect();
    pitchCtrl.dispose?.();
    smoothClock.reset();
    metroCtrl.dispose();
    pianoCtrl.dispose();
    if (!busyProcessing && recorder.active) {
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
  let editVolCleanup = null;
  let metEnabled = settings.metronome.enabled;
  let playMode = 'vocal+midi';
  const bpm = take.bpm || 96;
  const timeSig = take.timeSig || { num: 4, den: 4 };
  const lastNoteEnd = take.notes?.length ? take.notes[take.notes.length - 1].end : 0;
  const duration = Math.max(0.5, take.durationSec || lastNoteEnd || 4);

  const editor = new NoteEditor(take.notes || [], take.rawNotes || take.notes || []);
  let tuningPrefs = normalizeTuning(take.tuningPrefs);
  let requestedTuning = tuningPrefs;
  const canRetune = Boolean(take.curve?.midi?.length &&
    take.curve.times?.length === take.curve.midi.length &&
    take.curve.rmsDb?.length === take.curve.midi.length);
  let tuningTimer = null;
  let tuningRequest = 0;
  const landQuery = window.matchMedia(LANDSCAPE_MQ);
  const isTallLandscape = () => landQuery.matches && window.innerHeight > 500;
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
        <span class="edit-vol-wrap">
          <button type="button" id="edit-vol-btn" class="edit-vol-btn" aria-label="播放音量" aria-expanded="false">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
              <path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>
              <path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path>
            </svg>
          </button>
          <div id="edit-vol-popover" class="edit-vol-popover" role="dialog" aria-label="播放音量">
            <label class="edit-vol-row">錄音
              <input type="range" id="edit-vol-vocal" min="0" max="200" step="5" value="100">
              <span id="edit-vol-vocal-val" class="edit-vol-val">100%</span>
            </label>
            <label class="edit-vol-row">MIDI
              <input type="range" id="edit-vol-midi" min="0" max="200" step="5" value="100">
              <span id="edit-vol-midi-val" class="edit-vol-val">100%</span>
            </label>
          </div>
        </span>
        <span id="edit-metro-mount"></span>
        <span id="edit-time-land" class="landscape-only" style="font-size:13px;color:var(--muted);font-variant-numeric:tabular-nums;flex-shrink:0">0:00 / ${fmtDuration(duration)}</span>
        <button type="button" id="edit-undo-land" class="edit-btn is-neutral edit-top-action landscape-only" style="align-items:center;justify-content:center;width:54px" disabled>復原</button>
        <button type="button" id="edit-redo-land" class="edit-btn is-neutral edit-top-action landscape-only" style="align-items:center;justify-content:center;width:54px" disabled>重做</button>
        <a href="#export/${encodeURIComponent(take.id)}" id="edit-export-land" class="btn-primary edit-top-action landscape-only" style="min-height:44px;font-size:14px">匯出</a>
      </div>
    </div>

    <div id="edit-chips" class="chip-row portrait-only"></div>
    <div class="edit-tuning-row">
      <details>
        <summary>音準設定</summary>
        ${renderTuningControls('edit-tuning', tuningPrefs, '用這段錄音的音高重新轉譜。吸附只調整接近兩個半音之間的音。')}
      </details>
      <button type="button" id="edit-next-uncertain" class="info-chip" title="跳到下一個不確定音符"></button>
      <span id="edit-tuning-status" role="status"></span>
      <span id="edit-uncertain-detail" hidden></span>
      <button type="button" id="edit-use-alt" class="info-chip" hidden></button>
    </div>

    <div id="edit-clip-warn" class="notice-banner notice-warn edit-clip-warn ${Number(take.clipCount) > 0 ? '' : 'hidden'}">
      <span>這段有 ${Number(take.clipCount) || 0} 處破音，音高可能不準，建議重錄。</span>
    </div>

    <div class="edit-subinfo portrait-only">
      <span>播放時節拍器跟著響，方便對拍</span>
      <span id="edit-time-port">0:00 / ${fmtDuration(duration)}</span>
    </div>

    <div class="edit-roll-stage">
      <div class="roll-canvas-wrap">
        <canvas id="edit-roll-canvas" class="roll-canvas" aria-label="鋼琴捲簾"></canvas>
      </div>
      <div id="edit-time-scroll" class="edit-time-scroll"></div>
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

    <a href="#export/${encodeURIComponent(take.id)}" id="edit-export-btn" class="btn-primary portrait-only edit-export-cta">匯出（Logic／Cubase／GarageBand）</a>
  </div>`;

  const nextUncertain = document.getElementById('edit-next-uncertain');
  const uncertaintyDetail = document.getElementById('edit-uncertain-detail');
  const useAlt = document.getElementById('edit-use-alt');
  const tuningStatus = document.getElementById('edit-tuning-status');
  const syncTuningControls = bindTuningControls('edit-tuning', scheduleTuning);
  const chipsEl = document.getElementById('edit-chips');
  const timePortEl = document.getElementById('edit-time-port');
  const timeLandEl = document.getElementById('edit-time-land');
  const playBtn = document.getElementById('edit-play-btn');
  const floatBar = document.getElementById('edit-float-bar');
  const undoLand = document.getElementById('edit-undo-land');
  const redoLand = document.getElementById('edit-redo-land');

  function updateChips() {
    const keyInfo = detectKey(editor.notes) ?? take.key;
    const kName = keyLabel(keyInfo);
    const keyText = kName ? ` · ${kName}` : '';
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
  const rollCanvasEl = document.getElementById('edit-roll-canvas');

  const getEditDrawerKey = () => (landQuery.matches ? 'editLandscape' : 'editPortrait');
  const getEditDrawerPref = () => settings.pianoDrawer?.[getEditDrawerKey()] || null;
  const getEditPianoCfg = () => {
    if (!landQuery.matches) return { defaultHeight: 210, maxHeight: 300, ratioBase: 360 };
    if (isTallLandscape()) return { defaultHeight: 180, maxHeight: 320, ratioBase: 420 };
    return { defaultHeight: 110, maxHeight: 160, ratioBase: 220 };
  };
  function syncEditRollHeight() {
    rollCanvasEl.style.height = '';
    roll?.resize();
  }

  let roll = null;
  const initEditDrawer = getEditDrawerPref();
  const initEditCfg = getEditPianoCfg();
  const initCollapsed = initEditDrawer ? initEditDrawer.collapsed : true;
  const initExpandedH = initEditDrawer?.ratio
    ? Math.round(initEditDrawer.ratio * initEditCfg.ratioBase)
    : undefined;

  function computeSongRange(notes) {
    if (!notes || !notes.length) return null;
    let low = Infinity;
    let high = -Infinity;
    for (let i = 0; i < notes.length; i++) {
      const p = notes[i].pitch;
      if (!Number.isFinite(p)) continue;
      if (p < low) low = p;
      if (p > high) high = p;
    }
    return Number.isFinite(low) && Number.isFinite(high) ? { low, high } : null;
  }

  const pianoCtrl = createAccompanimentPiano(document.getElementById('edit-piano-mount'), {
    rangeName: settings.rangeName,
    myRange: settings.myRange,
    octaveShift: settings.pianoOctaveShift,
    songRange: computeSongRange(editor.notes),
    pianoSoundEnabled: settings.pianoSoundEnabled,
    needleColor: settings.needleColor,
    litColor: settings.litColor,
    showCLabels: settings.showCLabels,
    isLandscape: landQuery.matches,
    collapsed: initCollapsed,
    expandedHeight: initExpandedH,
    defaultHeight: initEditCfg.defaultHeight,
    maxHeight: initEditCfg.maxHeight,
    onOctaveChange(nextShift) {
      settings = updateSettings({ pianoOctaveShift: nextShift });
    },
    onSoundToggle(enabled) {
      settings = updateSettings({ pianoSoundEnabled: enabled });
    },
    onDrawerDragLive({ collapsed, height }) {
      syncEditRollHeight(collapsed, height);
    },
    onDrawerChange({ collapsed, height }) {
      const cfg = getEditPianoCfg();
      const ratio = Math.max(0.15, Math.min(0.85, height / cfg.ratioBase));
      settings = updateSettings({
        pianoDrawer: { [getEditDrawerKey()]: { collapsed, ratio } },
      });
      syncEditRollHeight(collapsed, collapsed ? 18 : height);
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
    normalizeVocal: true,
    midiBoost: 2,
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

  // 播放音量：喇叭按鈕跳出「錄音／MIDI」兩條滑桿（0～200%，100%＝預設），設定會記住
  {
    const pb = loadSettings().playback;
    player.setVolumes({ vocal: pb.vocal, midi: pb.midi });
    const volBtn = document.getElementById('edit-vol-btn');
    const volPop = document.getElementById('edit-vol-popover');
    const bindVol = (key) => {
      const input = document.getElementById(`edit-vol-${key}`);
      const val = document.getElementById(`edit-vol-${key}-val`);
      const pct = Math.round(pb[key] * 100);
      input.value = String(pct);
      val.textContent = `${pct}%`;
      input.addEventListener('input', () => {
        const v = Number(input.value) / 100;
        val.textContent = `${Math.round(v * 100)}%`;
        player.setVolumes({ [key]: v });
        settings = updateSettings({ playback: { [key]: v } });
      });
    };
    bindVol('vocal');
    bindVol('midi');
    const closeVol = () => {
      volPop.classList.remove('is-open');
      volBtn.setAttribute('aria-expanded', 'false');
    };
    volBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = !volPop.classList.contains('is-open');
      volPop.classList.toggle('is-open', open);
      volBtn.setAttribute('aria-expanded', String(open));
    });
    const onDocDownForVol = (e) => {
      if (!volPop.classList.contains('is-open')) return;
      if (volPop.contains(e.target) || volBtn.contains(e.target)) return;
      closeVol();
    };
    document.addEventListener('pointerdown', onDocDownForVol);
    editVolCleanup = () => document.removeEventListener('pointerdown', onDocDownForVol);
  }

  let timeScroll = null;
  roll = new SingPianoRoll(rollCanvasEl, {
    editor,
    curve: { midi: curveMidi, frameSeconds: curveDt },
    duration,
    bpm,
    timeSig,
    onViewChange() {
      timeScroll?.update();
    },
    onChange() {
      updateEditButtons();
      syncPianoAt(roll.playhead);
      pianoCtrl.setSongRange(computeSongRange(editor.notes));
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
  timeScroll = createTimeScrollbar(document.getElementById('edit-time-scroll'), { roll, bpm, timeSig });
  // 「音域」鈕：一按回到剛好顯示所有音符的音高範圍（手機也可雙指上下捏合縮放音域）
  {
    const tsbRow = document.querySelector('#edit-time-scroll .tsb');
    if (tsbRow) {
      const pitchFitBtn = document.createElement('button');
      pitchFitBtn.type = 'button';
      pitchFitBtn.className = 'tsb-btn tsb-fit';
      pitchFitBtn.textContent = '音域';
      pitchFitBtn.setAttribute('aria-label', '音域顯示全部音符');
      pitchFitBtn.addEventListener('click', () => roll.fitPitchRange());
      tsbRow.appendChild(pitchFitBtn);
    }
  }

  function updateEditButtons() {
    const sel = [...roll.selected].filter((i) => i >= 0 && i < editor.notes.length);
    const hasSel = sel.length > 0;
    const count = editor.notes.reduce((total, note) => total + Number(Boolean(note.uncertain)), 0);
    nextUncertain.textContent = `不確定音符：${count} 個`;
    nextUncertain.disabled = count === 0;

    const selected = sel.length === 1 ? editor.notes[sel[0]] : null;
    const showCandidate = selected?.uncertain && Number.isFinite(selected.cents) &&
      Number.isInteger(selected.alt) && selected.alt >= 0 && selected.alt <= 127;
    uncertaintyDetail.hidden = useAlt.hidden = !showCandidate;
    if (showCandidate) {
      const cents = Math.round(Math.abs(selected.cents));
      const offset = cents ? `偏${selected.cents > 0 ? '高' : '低'} ${cents}¢` : '中位音高偏差 0¢';
      uncertaintyDetail.textContent = `${offset}，可能是 ${noteName(selected.pitch)} 或 ${noteName(selected.alt)}`;
      useAlt.textContent = `改為 ${noteName(selected.alt)}`;
    }
    syncTuningControls(requestedTuning, !canRetune || editor.edited);
    if (!canRetune) tuningStatus.textContent = '這段錄音沒有可用的音高曲線';
    if (editor.edited) {
      clearTimeout(tuningTimer);
      tuningRequest++;
      requestedTuning = tuningPrefs;
      syncTuningControls(tuningPrefs, true);
      tuningStatus.textContent = '已有手動修改，還原音符後可重新轉譜';
    } else if (tuningStatus.textContent === '已有手動修改，還原音符後可重新轉譜') {
      tuningStatus.textContent = '';
    }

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
    await singLibrary.updateTake(take.id, {
      notes: take.notes, key, rawNotes: take.rawNotes, tuning: take.tuning, tuningPrefs,
    }).catch(() => {
      if (!disposed) tuningStatus.textContent = '錄音修改儲存失敗';
    });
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
    document.getElementById('edit-empty-hint').classList.toggle('hidden', editor.notes.length > 0);
    updateEditButtons();
    syncPianoAt(roll.playhead);
    pianoCtrl.setSongRange(computeSongRange(editor.notes));
    scheduleSave();
  }

  function scheduleTuning(prefs) {
    clearTimeout(tuningTimer);
    const request = ++tuningRequest;
    requestedTuning = prefs;
    tuningStatus.textContent = '重新轉譜中…';
    tuningTimer = setTimeout(async () => {
      try {
        const result = await runWorkerAnalysis(take.curve, null, {
          bpm, noiseDb: take.noiseDb, quantize: { division: 0 },
          tuningMode: prefs.mode, snapStrength: prefs.snapStrength,
        });
        if (disposed || request !== tuningRequest || !editor.replaceTranscription(result.notes)) return;
        tuningPrefs = prefs;
        take.rawNotes = editor.original;
        take.key = result.key;
        take.tuning = result.tuning;
        tuningStatus.textContent = '';
        roll.fitPitchRange();
        afterEdit([]);
        void flushSave();
      } catch (err) {
        if (disposed || request !== tuningRequest) return;
        requestedTuning = tuningPrefs;
        syncTuningControls(tuningPrefs, editor.edited);
        tuningStatus.textContent = '重新轉譜失敗，請再試一次';
        pushLog(`重新轉譜失敗：${err.message}`);
      }
    }, 150);
  }

  nextUncertain.addEventListener('click', () => {
    const indices = editor.notes.flatMap((note, i) => note.uncertain ? [i] : []);
    const selection = [...roll.selected];
    const current = selection.length === 1 ? selection[0] : -1;
    const next = indices.find((i) => i > current) ?? indices[0];
    if (next !== undefined) roll.selectAndReveal(next);
  });

  useAlt.addEventListener('click', () => {
    const selection = [...roll.selected];
    if (selection.length !== 1) return;
    const note = editor.notes[selection[0]];
    if (!note?.uncertain || !Number.isInteger(note.alt) || Math.abs(note.alt - note.pitch) !== 1) return;
    const updated = editor.transpose(selection, note.alt - note.pitch);
    if (updated) afterEdit(updated);
  });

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
    const pref = getEditDrawerPref();
    const cfg = getEditPianoCfg();
    const isCollapsed = pref ? pref.collapsed : true;
    const expH = pref?.ratio ? Math.round(pref.ratio * cfg.ratioBase) : undefined;
    pianoCtrl.setOptions({
      isLandscape: landQuery.matches,
      collapsed: isCollapsed,
      expandedHeight: expH,
      defaultHeight: cfg.defaultHeight,
      maxHeight: cfg.maxHeight,
    });
    updateEditButtons();
    setTimeout(() => {
      syncEditRollHeight(isCollapsed, isCollapsed ? 18 : (expH || cfg.defaultHeight));
      pianoCtrl.resize();
    }, 30);
  };
  landQuery.addEventListener('change', onOrientationChange);

  syncEditRollHeight(initCollapsed, initCollapsed ? 18 : (initExpandedH || initEditCfg.defaultHeight));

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
    clearTimeout(tuningTimer);
    if (saveTimer) void flushSave();
    editMetronome?.dispose();
    editVolCleanup?.();
    player.dispose();
    timeScroll?.dispose();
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
      <h1>匯出</h1>
    </div>

    <div class="card" style="padding:12px 16px;gap:8px">
      <span style="font-size:14px;color:var(--muted)">要放進哪個軟體</span>
      <div class="seg-group seg-3" id="export-target-group">
        <button type="button" class="seg-btn" data-target="logic" aria-pressed="${prefs.target === 'logic'}">Logic</button>
        <button type="button" class="seg-btn" data-target="cubase" aria-pressed="${prefs.target === 'cubase'}">Cubase</button>
        <button type="button" class="seg-btn" data-target="garageband" aria-pressed="${prefs.target === 'garageband'}">GarageBand</button>
      </div>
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
      <span style="font-size:12px;color:var(--muted);line-height:1.5">已對齊拍子、校正延遲；要量化也可以在 DAW 裡做。</span>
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
      <label style="display:flex;align-items:center;gap:10px;min-height:44px;padding-top:4px;cursor:pointer">
        <span style="font-size:12px;font-weight:700;color:var(--accent);background:var(--accent-soft);border-radius:6px;padding:3px 6px;width:36px;text-align:center">MID</span>
        <span style="display:flex;flex-direction:column;font-size:13px;flex:1">
          <span id="export-mid-name">${esc(customFileBase)}.mid</span>
          <span style="font-size:12px;color:var(--muted)">速度、拍號、調號、旋律軌</span>
        </span>
        <input type="checkbox" id="export-include-mid" ${prefs.includeMid !== false ? 'checked' : ''} aria-label="匯出 MIDI" style="width:20px;height:20px;accent-color:var(--accent)">
      </label>
      <label style="display:flex;align-items:center;gap:10px;min-height:44px;cursor:pointer;${hasAudio ? '' : 'opacity:0.5'}">
        <span style="font-size:12px;font-weight:700;color:var(--ok);background:var(--ok-bg);border-radius:6px;padding:3px 6px;width:36px;text-align:center">WAV</span>
        <span style="display:flex;flex-direction:column;font-size:13px;flex:1">
          <span id="export-wav-name">${esc(customFileBase)}.wav</span>
          <span style="font-size:12px;color:var(--muted)">錄音，已去掉預備拍、校正延遲</span>
        </span>
        <input type="checkbox" id="export-include-wav" ${prefs.includeWav && hasAudio ? 'checked' : ''} ${hasAudio ? '' : 'disabled'} aria-label="一起匯出錄音 WAV" style="width:20px;height:20px;accent-color:var(--accent)">
      </label>
    </div>

    <div class="notice-banner notice-info" id="export-howto" style="flex-direction:column;align-items:flex-start;gap:4px"></div>

    <div id="export-actions" style="margin-top:auto;display:grid;grid-template-columns:${shareSupported ? 'repeat(2,minmax(0,1fr))' : '1fr'};gap:10px">
      <button type="button" id="export-download-btn" class="${shareSupported ? 'btn-outline' : 'btn-primary'}" style="min-height:52px;font-size:15px;padding:0 10px;white-space:nowrap">${SVG_ICONS.download}下載</button>
      ${shareSupported ? `<button type="button" id="export-share-btn" class="btn-primary" style="min-height:52px;font-size:14px;padding:0 10px;white-space:nowrap">${SVG_ICONS.share}分享（AirDrop…）</button>` : ''}
    </div>
    <div id="export-dl-hint" style="font-size:12px;color:var(--muted);text-align:center;min-height:16px"></div>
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

  const howtoEl = document.getElementById('export-howto');
  const bpmText = fmtBpm(take.bpm);
  const HOWTO = {
    logic: ['<strong>在 Logic</strong>', `兩個檔一起拖到第 1 小節開頭；問是否匯入速度時選「匯入」，專案就會變成 ${bpmText} BPM。`],
    cubase: ['<strong>在 Cubase</strong>',
      '用「檔案 › 匯入 › MIDI 檔案」開成新專案，會直接套用 MIDI 裡的速度與拍號。',
      '要匯入已經開著的專案：先到「偏好設定 › MIDI › MIDI 檔案」取消勾選「合併時忽略主軌事件」（Ignore Master Track Events on Merge），速度才會帶進來；不然請把專案速度手動設成 ' + bpmText + ' BPM。',
      'WAV 拖到第 1 小節開頭，和 MIDI 對齊。'],
    garageband: ['<strong>在 GarageBand</strong>',
      `Mac：先把專案速度設成 ${bpmText} BPM、拍號設成 ${take.timeSig ? `${take.timeSig.num}/${take.timeSig.den}` : '4/4'}，再把兩個檔拖到第 1 小節開頭（拖進現有專案不會帶入 MIDI 的速度）。`,
      `iPhone／iPad：先存到「檔案」App；在 GarageBand 把歌曲速度設成 ${bpmText}、段落長度設為「自動」，再從循環瀏覽器的「檔案」匯入。`],
  };
  function renderHowto() {
    const lines = HOWTO[prefs.target] || HOWTO.logic;
    howtoEl.innerHTML = lines.map((l) => `<span style="line-height:1.55">${l}</span>`).join('');
  }
  renderHowto();
  document.querySelectorAll('#export-target-group .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      prefs.target = btn.dataset.target;
      document.querySelectorAll('#export-target-group .seg-btn').forEach((b) => {
        b.setAttribute('aria-pressed', String(b === btn));
      });
      renderHowto();
      persistPrefs();
    });
  });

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

  const includeMidEl = document.getElementById('export-include-mid');
  const includeWavEl = document.getElementById('export-include-wav');
  const dlHintEl = document.getElementById('export-dl-hint');
  function selectedKinds() {
    return { mid: includeMidEl.checked, wav: includeWavEl.checked && hasAudio };
  }
  function refreshActions() {
    const sel = selectedKinds();
    const none = !sel.mid && !sel.wav;
    ['export-download-btn', 'export-share-btn'].forEach((id) => {
      const b = document.getElementById(id);
      if (b) b.disabled = none;
    });
    dlHintEl.textContent = none
      ? '請至少勾選一個檔案'
      : sel.mid && sel.wav && isAppleTouchDevice()
        ? '下載會打包成一個 .zip，在「檔案」App 點一下即可解開'
        : '';
  }
  includeMidEl.addEventListener('change', (e) => {
    prefs.includeMid = e.target.checked;
    persistPrefs();
    refreshActions();
  });
  includeWavEl.addEventListener('change', (e) => {
    prefs.includeWav = e.target.checked;
    persistPrefs();
    refreshActions();
  });
  refreshActions();

  function collectFiles() {
    const sel = selectedKinds();
    const out = buildExport(take, { ...prefs, includeWav: sel.wav, fileBase: customFileBase });
    const files = [];
    if (sel.mid) files.push({ name: `${out.fileBase}.mid`, mime: 'audio/midi', data: out.midiBytes });
    if (sel.wav && out.wavBytes) files.push({ name: `${out.fileBase}.wav`, mime: 'audio/wav', data: out.wavBytes });
    return { files, fileBase: out.fileBase };
  }

  filenameInput.addEventListener('input', () => {
    customFileBase = filenameInput.value.trim() || defaultBase;
    midNameEl.textContent = `${customFileBase}.mid`;
    wavNameEl.textContent = `${customFileBase}.wav`;
  });

  document.getElementById('export-download-btn').addEventListener('click', () => {
    const { files, fileBase } = collectFiles();
    downloadFiles(files, fileBase);
  });

  const shareBtn = document.getElementById('export-share-btn');
  if (shareBtn) {
    shareBtn.addEventListener('click', async () => {
      const { files: picked, fileBase } = collectFiles();
      if (!picked.length) return;
      if (window.VocalMidiNative?.shareFile) {
        if (picked.length === 1) {
          await nativeShareFile(picked[0].data, picked[0].mime, picked[0].name);
        } else {
          await nativeShareFile(
            createZip(picked.map((f) => ({ name: f.name, data: f.data }))),
            'application/zip',
            `${fileBase}.zip`,
          );
        }
        return;
      }
      const files = picked.map((f) => new File([f.data], f.name, { type: f.mime }));
      try {
        await navigator.share({ files });
      } catch (err) {
        if (err?.name !== 'AbortError') downloadFiles(picked, fileBase);
      }
    });
  }

  return null;
}

// ---------- 路由器 ----------

let prevRouteView = null;
const RANGE_ORIGIN_KEY = 'vocalmidi.rangeOrigin';

async function renderRoute() {
  const seq = ++renderSeq;
  if (currentCleanup) {
    try {
      currentCleanup();
    } catch {}
    currentCleanup = null;
  }

  const route = parseHash(window.location.hash);
  // 記住音域頁是從哪進來的（首頁／設定），讓返回鍵回到使用者實際來的地方
  if ((route.view === 'range' || route.view === 'range-test') && (prevRouteView === 'home' || prevRouteView === 'settings')) {
    try {
      sessionStorage.setItem(RANGE_ORIGIN_KEY, prevRouteView);
    } catch {}
  }
  prevRouteView = route.view;
  let cleanup = null;
  if (route.view === 'home') cleanup = await renderHome(seq);
  else if (route.view === 'takes') cleanup = await renderTakes(seq);
  else if (route.view === 'setup') cleanup = await renderSetup(seq);
  else if (route.view === 'settings') cleanup = renderSettings();
  else if (route.view === 'range') cleanup = renderRange();
  else if (route.view === 'range-test') cleanup = renderRangeTest(seq);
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

// iOS 26 會在「內容碰到上緣」時於狀態列下方蓋一層模糊；換頁後若文件停在非 0 的捲動位置就會觸發。
// 關掉瀏覽器自動還原捲動，並在每次換頁後回到最頂。
try {
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
} catch {}
function resetScrollTop() {
  window.scrollTo(0, 0);
  document.documentElement.scrollTop = 0;
  document.body.scrollTop = 0;
}

function scrollToBottom() {
  const el = document.scrollingElement || document.documentElement;
  window.scrollTo(0, el.scrollHeight);
}

window.addEventListener('hashchange', () => {
  resetScrollTop();
  void renderRoute().then(() => {
    // 音域頁：進來就停在底部，讓「下一步：錄音設定／進階設定」一眼看到；其他頁一律回到最頂
    const settle = parseHash(window.location.hash).view === 'range' ? scrollToBottom : resetScrollTop;
    settle();
    requestAnimationFrame(() => {
      settle();
      setTimeout(settle, 120);
    });
  });
});
void renderRoute();
