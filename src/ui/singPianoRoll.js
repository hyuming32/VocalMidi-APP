/**
 * 唱歌編輯頁專用鋼琴捲簾窗（繼承 src/roll.js 的 PianoRoll，不修改原檔）：
 * - 在上方疊加小節線、拍線與小節號
 * - 支援長按音符或 Shift+點擊切換多選（方便不佔版面也能合併音符）
 */
import { PianoRoll } from '../roll.js';

export class SingPianoRoll extends PianoRoll {
  constructor(canvas, options = {}) {
    super(canvas, options);
    this.bpm = options.bpm || 96;
    this.timeSig = options.timeSig || { num: 4, den: 4 };
    this._longPressTimer = null;
    this._longPressHandled = false;
    this._setupMultiSelectTouch();
  }

  _setupMultiSelectTouch() {
    const c = this.canvas;
    this._onMultiPointerDown = (e) => {
      this._longPressHandled = false;
      clearTimeout(this._longPressTimer);
      if (this._pointers.size !== 1) return;
      const sx = e.clientX;
      const sy = e.clientY;
      this._longPressTimer = setTimeout(() => {
        if (this._pointers.size === 1 && this._gesture && !this._gesture.moved) {
          const { time, pitch } = this._clientToTimePitch(sx, sy);
          let idx = this.editor.noteAt(time, pitch, 0.75);
          if (idx === null) idx = this._nearestNoteWithTimeTol(time, pitch, 0.75, 12);
          if (idx !== null) {
            this._longPressHandled = true;
            if (this.selected.has(idx)) this.selected.delete(idx);
            else this.selected.add(idx);
            this.draw();
            this.onChange();
          }
        }
      }, 420);
    };
    this._onMultiPointerMove = () => {
      if (this._gesture?.moved || this._pointers.size > 1) {
        clearTimeout(this._longPressTimer);
      }
    };
    this._onMultiPointerUp = (e) => {
      clearTimeout(this._longPressTimer);
      if (e.shiftKey && !this._longPressHandled && !this._gesture?.moved) {
        this.multiSelect = true;
        setTimeout(() => { this.multiSelect = false; }, 0);
      }
    };
    c.addEventListener('pointerdown', this._onMultiPointerDown, { capture: true });
    c.addEventListener('pointermove', this._onMultiPointerMove, { capture: true });
    c.addEventListener('pointerup', this._onMultiPointerUp, { capture: true });
    c.addEventListener('pointercancel', this._onMultiPointerUp, { capture: true });
  }

  _handleTap(clientX, clientY) {
    if (this._longPressHandled) {
      this._longPressHandled = false;
      return;
    }
    super._handleTap(clientX, clientY);
  }

  dispose() {
    clearTimeout(this._longPressTimer);
    const c = this.canvas;
    c.removeEventListener('pointerdown', this._onMultiPointerDown, { capture: true });
    c.removeEventListener('pointermove', this._onMultiPointerMove, { capture: true });
    c.removeEventListener('pointerup', this._onMultiPointerUp, { capture: true });
    c.removeEventListener('pointercancel', this._onMultiPointerUp, { capture: true });
    super.dispose();
  }

  draw() {
    super.draw();
    const c = this.canvas;
    if (!c.width || !c.height) return;
    const cssW = this._cssW || c.clientWidth || 350;
    const cssH = this._cssH || c.clientHeight || 204;
    const g = c.getContext('2d');
    g.save();
    g.scale(c.width / cssW, c.height / cssH);

    const t0 = this.viewStart;
    const t1 = t0 + this.viewSpan;
    const xOf = (s) => ((s - t0) / this.viewSpan) * cssW;

    const num = Math.max(1, this.timeSig?.num ?? 4);
    const den = this.timeSig?.den ?? 4;
    const beatSec = (60 / this.bpm) * (4 / den);

    // 頂端小節號列遮罩原本的秒數文字
    g.fillStyle = '#0f172a';
    g.fillRect(0, 0, cssW, 15);

    const firstBeatIdx = Math.max(0, Math.ceil(t0 / beatSec));
    const lastBeatIdx = Math.floor(t1 / beatSec);
    g.font = '10px -apple-system, "PingFang TC", "Noto Sans TC", sans-serif';

    for (let b = firstBeatIdx; b <= lastBeatIdx; b++) {
      const s = b * beatSec;
      const x = xOf(s);
      const isBar = b % num === 0;
      if (isBar) {
        const barNum = Math.floor(b / num) + 1;
        g.strokeStyle = 'rgba(148, 163, 184, 0.55)';
        g.lineWidth = 1.5;
        g.beginPath();
        g.moveTo(x, 12);
        g.lineTo(x, cssH);
        g.stroke();

        g.fillStyle = '#94a3b8';
        g.fillText(String(barNum), x + 3, 11);
      } else {
        g.strokeStyle = 'rgba(148, 163, 184, 0.16)';
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(x, 15);
        g.lineTo(x, cssH);
        g.stroke();
      }
    }

    // 重畫播放線頂部與倒三角形，確保不會被小節號底色蓋掉
    if (this.playhead >= t0 && this.playhead <= t1) {
      const px = xOf(this.playhead);
      g.strokeStyle = '#ef4444';
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(px, 0);
      g.lineTo(px, 16);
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
