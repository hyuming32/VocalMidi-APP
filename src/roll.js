// 觸控鋼琴捲簾窗檢視與手勢操作（支援單指點選／平移、雙指縮放與捲動）。
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const pitchName = (p) => `${NOTE_NAMES[((p % 12) + 12) % 12]}${Math.floor(p / 12) - 1}`;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function pickTimeStep(span) {
  for (const s of [0.5, 1, 2, 5, 10, 15, 30, 60]) if (span / s <= 8) return s;
  return 60;
}

function fmtSec(s) {
  if (s < 60) return Number.isInteger(s) ? `${s}s` : `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60), r = Math.floor(s % 60);
  return `${m}:${String(r).padStart(2, '0')}`;
}

export class PianoRoll {
  constructor(canvas, options = {}) {
    const { editor, curve, duration, onChange, onPlayheadChange } = options;
    this.canvas = canvas;
    this.editor = editor;
    this.curve = curve || { midi: [], frameSeconds: 0.01 };
    this.duration = Math.max(0.5, duration || 1);
    this.onChange = onChange || (() => {});
    this.onPlayheadChange = onPlayheadChange || (() => {});

    this.showUncertainty = Boolean(options.showUncertainty);
    this.selected = new Set();
    this.multiSelect = false;
    this.playhead = 0;

    // 可視時間與音高範圍
    this.minSpan = Math.min(2, this.duration);
    this.maxSpan = Math.max(this.minSpan, this.duration);
    this.viewSpan = Math.min(this.maxSpan, 8);
    this.viewStart = 0;

    this.pitchSpan = 24;
    // 音域縮放：pitchZoom 開啟時雙指上下捏合縮放音高範圍（左右捏合仍縮放時間）
    this.pitchZoom = Boolean(options.pitchZoom);
    this.minPitchSpan = options.minPitchSpan ?? 6;
    this.maxPitchSpan = options.maxPitchSpan ?? 48;
    this.pitchBottom = this._initialPitchBottom();

    this._pointers = new Map();
    this._gesture = null;
    this._rafPending = false;

    this._bindEvents();
    this.resize();
  }

  _initialPitchBottom() {
    const notes = this.editor.notes;
    if (!notes.length) return 48;
    let lo = 127, hi = 0;
    for (const n of notes) {
      if (n.pitch < lo) lo = n.pitch;
      if (n.pitch > hi) hi = n.pitch;
    }
    const mid = (lo + hi) / 2;
    return clamp(Math.round(mid - this.pitchSpan / 2), 0, 127 - this.pitchSpan);
  }

  _clampView() {
    this.viewSpan = clamp(this.viewSpan, this.minSpan, this.maxSpan);
    this.viewStart = clamp(this.viewStart, 0, Math.max(0, this.duration - this.viewSpan));
    this.pitchSpan = clamp(this.pitchSpan, this.minPitchSpan, this.maxPitchSpan);
    this.pitchBottom = clamp(this.pitchBottom, 0, 127 - this.pitchSpan);
  }

  /** 點音符時的音高容許範圍：至少 0.75 半音，格子很細時至少上下各 10px，手指才點得到 */
  _pitchTol() {
    const h = Math.max(1, this.canvas.getBoundingClientRect().height);
    return Math.max(0.75, (10 / h) * this.pitchSpan);
  }

  setPlayhead(t, { autoScroll = false } = {}) {
    this.playhead = clamp(t, 0, this.duration);
    if (autoScroll) this.ensureVisible(this.playhead);
    this.scheduleDraw();
    this.onChange();
  }

  ensureVisible(t) {
    if (t < this.viewStart || t > this.viewStart + this.viewSpan * 0.92) {
      this.viewStart = clamp(t - this.viewSpan * 0.15, 0, Math.max(0, this.duration - this.viewSpan));
    }
  }

  clearSelection() {
    this.selected.clear();
  }

  // 將音符捲進可視範圍並回傳其中心點在視窗內的 client 座標（供測試使用）。
  noteToClient(index) {
    const n = this.editor.notes[index];
    if (!n) return null;
    this.canvas.scrollIntoView({ block: 'center' });
    const midT = (n.start + n.end) / 2;
    if (midT < this.viewStart || midT > this.viewStart + this.viewSpan) {
      this.viewStart = midT - this.viewSpan / 2;
    }
    if (n.pitch < this.pitchBottom + 1 || n.pitch > this.pitchBottom + this.pitchSpan - 1) {
      this.pitchBottom = n.pitch - this.pitchSpan / 2;
    }
    this._clampView();
    this.draw();
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: rect.left + ((midT - this.viewStart) / this.viewSpan) * rect.width,
      y: rect.top + (1 - (n.pitch - this.pitchBottom) / this.pitchSpan) * rect.height,
    };
  }

  _clientToTimePitch(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const rx = (clientX - rect.left) / Math.max(1, rect.width);
    const ry = (clientY - rect.top) / Math.max(1, rect.height);
    return {
      time: this.viewStart + rx * this.viewSpan,
      pitch: this.pitchBottom + (1 - ry) * this.pitchSpan,
    };
  }

  _nearestNoteWithTimeTol(time, pitch, pitchTol, pxTol = 12) {
    const w = Math.max(1, this.canvas.getBoundingClientRect().width);
    const timeTol = (pxTol / w) * this.viewSpan;
    let best = null, bestScore = Infinity;
    const notes = this.editor.notes;
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      if (time < n.start - timeTol || time > n.end + timeTol) continue;
      const dp = Math.abs(n.pitch - pitch);
      if (dp > pitchTol) continue;
      const dt = Math.max(n.start - time, 0, time - n.end);
      const score = Math.hypot(dt / timeTol, dp / pitchTol);
      if (score < bestScore) { bestScore = score; best = i; }
    }
    return best;
  }

  _handleTap(clientX, clientY) {
    const { time, pitch } = this._clientToTimePitch(clientX, clientY);
    const tol = this._pitchTol();
    let idx = this.editor.noteAt(time, pitch, tol);
    if (idx === null) idx = this._nearestNoteWithTimeTol(time, pitch, tol, 12);
    if (idx !== null) {
      if (this.multiSelect) {
        if (this.selected.has(idx)) this.selected.delete(idx);
        else this.selected.add(idx);
      } else {
        this.selected = new Set([idx]);
        this.playhead = clamp(time, 0, this.duration);
        this.onPlayheadChange(this.playhead);
      }
    } else {
      this.selected.clear();
      this.playhead = clamp(time, 0, this.duration);
      this.onPlayheadChange(this.playhead);
    }
    this.draw();
    this.onChange();
  }

  _bindEvents() {
    const c = this.canvas;
    this._onPointerDown = (e) => {
      c.setPointerCapture?.(e.pointerId);
      this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this._pointers.size === 1) {
        this._gesture = {
          mode: 'tap',
          startX: e.clientX, startY: e.clientY,
          lastX: e.clientX, lastY: e.clientY,
          moved: false,
        };
      } else if (this._pointers.size === 2) {
        const [a, b] = [...this._pointers.values()];
        this._gesture = {
          mode: 'pinch',
          moved: true,
          lastDx: Math.abs(a.x - b.x),
          lastDy: Math.abs(a.y - b.y),
          lastMidX: (a.x + b.x) / 2,
          lastMidY: (a.y + b.y) / 2,
        };
      }
    };

    this._onPointerMove = (e) => {
      if (!this._pointers.has(e.pointerId)) return;
      this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const rect = c.getBoundingClientRect();
      if (!rect.width || !rect.height) return;

      if (this._pointers.size === 1 && this._gesture && this._gesture.mode !== 'pinch') {
        const g = this._gesture;
        const dist = Math.hypot(e.clientX - g.startX, e.clientY - g.startY);
        if (!g.moved && dist > 8) {
          g.moved = true;
          g.mode = 'pan';
        }
        if (g.moved) {
          const dx = e.clientX - g.lastX, dy = e.clientY - g.lastY;
          this.viewStart -= (dx / rect.width) * this.viewSpan;
          this.pitchBottom += (dy / rect.height) * this.pitchSpan;
          this._clampView();
          this.scheduleDraw();
        }
        g.lastX = e.clientX; g.lastY = e.clientY;
      } else if (this._pointers.size === 2) {
        const [a, b] = [...this._pointers.values()];
        const dx = Math.abs(a.x - b.x);
        const dy = Math.abs(a.y - b.y);
        const midX = (a.x + b.x) / 2, midY = (a.y + b.y) / 2;
        const g = this._gesture;
        if (g && g.mode === 'pinch') {
          // 雙指平移
          const panX = midX - g.lastMidX, panY = midY - g.lastMidY;
          this.viewStart -= (panX / rect.width) * this.viewSpan;
          this.pitchBottom += (panY / rect.height) * this.pitchSpan;
          // 開合變化比較明顯的方向決定縮放時間（左右）或音域（上下）
          const ratioX = dx > 20 && g.lastDx > 20 ? g.lastDx / dx : 1;
          const ratioY = this.pitchZoom && dy > 20 && g.lastDy > 20 ? g.lastDy / dy : 1;
          const zoomPitch = Math.abs(Math.log(ratioY)) > Math.abs(Math.log(ratioX));
          if (zoomPitch) {
            const fracY = clamp((midY - rect.top) / rect.height, 0, 1);
            const anchorPitch = this.pitchBottom + (1 - fracY) * this.pitchSpan;
            const newPSpan = clamp(this.pitchSpan * ratioY, this.minPitchSpan, this.maxPitchSpan);
            this.pitchBottom = anchorPitch - (1 - fracY) * newPSpan;
            this.pitchSpan = newPSpan;
          } else if (dx > 20 && g.lastDx > 20) {
            const anchorFrac = clamp((midX - rect.left) / rect.width, 0, 1);
            const anchorTime = this.viewStart + anchorFrac * this.viewSpan;
            const newSpan = clamp(this.viewSpan * (g.lastDx / dx), this.minSpan, this.maxSpan);
            this.viewStart = anchorTime - anchorFrac * newSpan;
            this.viewSpan = newSpan;
          }
          this._clampView();
          this.scheduleDraw();
        }
        this._gesture = { mode: 'pinch', moved: true, lastDx: dx, lastDy: dy, lastMidX: midX, lastMidY: midY };
      }
    };

    this._onPointerUp = (e) => {
      const wasSingleTap = this._pointers.size === 1 && this._gesture && !this._gesture.moved;
      this._pointers.delete(e.pointerId);
      if (wasSingleTap) this._handleTap(e.clientX, e.clientY);
      if (this._pointers.size === 0) this._gesture = null;
    };

    this._onWheel = (e) => {
      e.preventDefault();
      const rect = c.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      if (e.ctrlKey || e.metaKey) {
        const frac = clamp((e.clientX - rect.left) / rect.width, 0, 1);
        const anchor = this.viewStart + frac * this.viewSpan;
        const newSpan = clamp(this.viewSpan * (1 + e.deltaY * 0.002), this.minSpan, this.maxSpan);
        this.viewStart = anchor - frac * newSpan;
        this.viewSpan = newSpan;
      } else {
        this.viewStart += (e.deltaX / rect.width) * this.viewSpan;
        this.pitchBottom -= (e.deltaY / rect.height) * this.pitchSpan;
      }
      this._clampView();
      this.scheduleDraw();
    };

    this._onResize = () => this.resize();

    c.addEventListener('pointerdown', this._onPointerDown);
    c.addEventListener('pointermove', this._onPointerMove);
    c.addEventListener('pointerup', this._onPointerUp);
    c.addEventListener('pointercancel', this._onPointerUp);
    c.addEventListener('wheel', this._onWheel, { passive: false });
    window.addEventListener('resize', this._onResize);
  }

  dispose() {
    const c = this.canvas;
    c.removeEventListener('pointerdown', this._onPointerDown);
    c.removeEventListener('pointermove', this._onPointerMove);
    c.removeEventListener('pointerup', this._onPointerUp);
    c.removeEventListener('pointercancel', this._onPointerUp);
    c.removeEventListener('wheel', this._onWheel);
    window.removeEventListener('resize', this._onResize);
  }

  resize() {
    const c = this.canvas;
    const cssW = Math.max(1, c.clientWidth || c.parentElement?.clientWidth || 360);
    const cssH = Math.max(1, c.clientHeight || 260);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.min(4096, Math.round(cssW * dpr));
    const h = Math.min(4096, Math.round(cssH * dpr));
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    this._cssW = cssW;
    this._cssH = cssH;
    this.draw();
  }

  scheduleDraw() {
    if (this._rafPending) return;
    this._rafPending = true;
    requestAnimationFrame(() => {
      this._rafPending = false;
      this.draw();
    });
  }

  draw() {
    const c = this.canvas;
    if (!c.width || !c.height) return;
    const cssW = this._cssW || c.clientWidth || 360;
    const cssH = this._cssH || c.clientHeight || 260;
    const g = c.getContext('2d');
    g.save();
    g.scale(c.width / cssW, c.height / cssH);

    const t0 = this.viewStart, t1 = t0 + this.viewSpan;
    const p0 = this.pitchBottom, p1 = p0 + this.pitchSpan;
    const xOf = (s) => ((s - t0) / this.viewSpan) * cssW;
    const yOf = (p) => cssH - ((p - p0) / this.pitchSpan) * cssH;
    const rowH = cssH / this.pitchSpan;

    // 背景
    g.fillStyle = '#0f172a';
    g.fillRect(0, 0, cssW, cssH);

    // 音高格線與 C 音標記（格線畫在列邊界 p - 0.5，讓音符落在格內）
    g.font = '11px -apple-system, sans-serif';
    // 格子夠高才多標 E、G；格子很細時半音格線淡化，只留 C 的線
    for (let p = Math.floor(p0); p <= Math.ceil(p1); p++) {
      const y = yOf(p - 0.5);
      const pc = ((p % 12) + 12) % 12;
      const isC = pc === 0;
      if (isC || rowH >= 5) {
        g.strokeStyle = isC ? 'rgba(255,255,255,.26)' : `rgba(255,255,255,${rowH >= 9 ? 0.06 : 0.035})`;
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(0, y);
        g.lineTo(cssW, y);
        g.stroke();
      }
      const showLabel = isC || (rowH >= 13 && (pc === 4 || pc === 7));
      if (showLabel && y > 10 && y < cssH - 2) {
        g.fillStyle = isC ? 'rgba(255,255,255,.6)' : 'rgba(255,255,255,.38)';
        g.fillText(pitchName(p), 4, y - 3);
      }
    }

    // 時間格線與標籤
    const step = pickTimeStep(this.viewSpan);
    const firstTick = Math.ceil(t0 / step) * step;
    g.fillStyle = 'rgba(255,255,255,.5)';
    for (let s = firstTick; s <= t1; s += step) {
      const x = xOf(s);
      g.strokeStyle = 'rgba(255,255,255,.08)';
      g.beginPath();
      g.moveTo(x, 0);
      g.lineTo(x, cssH);
      g.stroke();
      g.fillText(fmtSec(s), x + 3, 12);
    }

    // 音符方塊（僅繪製可視範圍）
    const notes = this.editor.notes;
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      if (n.end < t0 || n.start > t1) continue;
      if (n.pitch + 0.5 < p0 || n.pitch - 0.5 > p1) continue;
      const nx = xOf(n.start);
      const nw = Math.max(3, xOf(n.end) - nx);
      const ny = yOf(n.pitch + 0.45);
      const nh = Math.max(4, rowH * 0.9);
      const sel = this.selected.has(i);
      g.fillStyle = sel ? '#60a5fa' : '#3b82f6';
      g.fillRect(nx, ny, nw, nh);
      const uncertain = this.showUncertainty && n.uncertain;
      if (sel || uncertain) {
        g.save();
        g.strokeStyle = uncertain ? '#fde68a' : '#fde047';
        g.lineWidth = sel ? 2 : 1.5;
        if (uncertain) g.setLineDash([3, 2]);
        g.strokeRect(nx, ny, nw, nh);
        g.restore();
      }
    }

    // 橘色音高曲線（僅繪製可視範圍）
    const midi = this.curve.midi || [];
    const dt = this.curve.frameSeconds || 0.01;
    const iStart = Math.max(0, Math.floor(t0 / dt) - 1);
    const iEnd = Math.min(midi.length - 1, Math.ceil(t1 / dt) + 1);
    g.strokeStyle = '#f59e0b';
    g.lineWidth = 1.5;
    g.beginPath();
    let pen = false;
    for (let i = iStart; i <= iEnd; i++) {
      const m = midi[i];
      if (!Number.isFinite(m)) { pen = false; continue; }
      const px = xOf(i * dt), py = yOf(m);
      if (pen) g.lineTo(px, py); else g.moveTo(px, py);
      pen = true;
    }
    g.stroke();

    // 紅色播放線
    if (this.playhead >= t0 && this.playhead <= t1) {
      const px = xOf(this.playhead);
      g.strokeStyle = '#ef4444';
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(px, 0);
      g.lineTo(px, cssH);
      g.stroke();
      g.fillStyle = '#ef4444';
      g.beginPath();
      g.moveTo(px - 5, 0);
      g.lineTo(px + 5, 0);
      g.lineTo(px, 7);
      g.closePath();
      g.fill();
    }

    g.restore();
  }
}
