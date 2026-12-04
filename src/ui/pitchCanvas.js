/**
 * 錄音中即時音高線 Canvas 元件：
 * 繪製半音格線、小節與拍線、往左捲動的橘色音高線、75% 處的播放線及目前音名／cents 標籤。
 */

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const BLACK_PCS = new Set([1, 3, 6, 8, 10]);

function midiToName(midi) {
  const m = Math.round(midi);
  return `${NOTE_NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;
}

/**
 * 建立即時音高畫布控制器。
 * @param {HTMLCanvasElement} canvas
 * @param {{ bpm?: number, timeSig?: { num: number, den: number } }} [options]
 */
export function createPitchCanvas(canvas, options = {}) {
  let bpm = options.bpm || 96;
  let timeSig = options.timeSig || { num: 4, den: 4 };
  const points = []; // { t: songSec, midi: number | null }
  let centerMidi = 60; // C4
  // 音域：雙指上下捏合縮放（7～36 個半音），會記住；雙擊回到預設 14
  const SPAN_KEY = 'vocalmidi.recPitchSpan';
  const DEFAULT_SPAN = 14;
  const clampSpan = (v) => Math.max(7, Math.min(36, v));
  let pitchSpan = DEFAULT_SPAN;
  try {
    const saved = Number(localStorage.getItem(SPAN_KEY));
    if (Number.isFinite(saved) && saved > 0) pitchSpan = clampSpan(saved);
  } catch { /* ignore */ }
  const saveSpan = () => {
    try { localStorage.setItem(SPAN_KEY, String(Math.round(pitchSpan * 10) / 10)); } catch { /* ignore */ }
  };
  let lastSung = null; // { midi, cents, name } | null
  // 快取畫布邏輯尺寸與 DPR，避免 draw() 每幀讀取 clientWidth/clientHeight 觸發強制排版
  let cachedCssW = 350;
  let cachedCssH = 200;
  let cachedDpr = 1;
  let dirty = true;
  let lastDrawnSec = NaN;
  let lastDrawnLen = -1;

  const pointers = new Map();
  let lastPinchDy = 0;
  let lastTapMs = 0;
  canvas.style.touchAction = 'none';
  canvas.addEventListener('pointerdown', (e) => {
    pointers.set(e.pointerId, e.clientY);
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      lastPinchDy = Math.abs(a - b);
    } else if (pointers.size === 1) {
      const now = performance.now();
      if (now - lastTapMs < 300) {
        pitchSpan = DEFAULT_SPAN;
        dirty = true;
        saveSpan();
      }
      lastTapMs = now;
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, e.clientY);
    if (pointers.size !== 2) return;
    const [a, b] = [...pointers.values()];
    const dy = Math.abs(a - b);
    if (dy > 20 && lastPinchDy > 20) {
      pitchSpan = clampSpan(pitchSpan * (lastPinchDy / dy));
      dirty = true;
    }
    lastPinchDy = dy;
  });
  const endPtr = (e) => {
    if (pointers.delete(e.pointerId) && pointers.size < 2) saveSpan();
  };
  canvas.addEventListener('pointerup', endPtr);
  canvas.addEventListener('pointercancel', endPtr);
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    pitchSpan = clampSpan(pitchSpan * (1 + e.deltaY * 0.002));
    dirty = true;
    saveSpan();
  }, { passive: false });

  function resize() {
    const cssW = Math.max(1, canvas.clientWidth || canvas.parentElement?.clientWidth || 350);
    const cssH = Math.max(1, canvas.clientHeight || 200);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(cssW * dpr);
    const h = Math.round(cssH * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    cachedCssW = cssW;
    cachedCssH = cssH;
    cachedDpr = dpr;
    dirty = true;
  }

  let ro = null;
  const onWindowResize = () => resize();
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => resize());
    ro.observe(canvas);
  } else {
    window.addEventListener('resize', onWindowResize);
  }
  resize();

  /**
   * 推入即時音高偵測點。
   * @param {{ songSec: number, hz: number, db: number }} frame
   */
  function pushPoint({ songSec, hz }) {
    const midi = hz > 0 && Number.isFinite(hz) ? 69 + 12 * Math.log2(hz / 440) : null;
    points.push({ t: songSec, midi });
    if (points.length > 2400) points.shift();

    if (midi !== null) {
      // 平滑調整可視音域中心，讓唱的音高保持在中間區域
      if (Math.abs(midi - centerMidi) > pitchSpan * 0.32) {
        centerMidi = centerMidi * 0.8 + midi * 0.2;
      }
      const nearest = Math.round(midi);
      const cents = Math.round((midi - nearest) * 100);
      lastSung = { midi, nearest, cents, name: midiToName(nearest) };
    } else {
      lastSung = null;
    }
    dirty = true;
  }

  /**
   * 重繪即時音高線畫布。
   * @param {number} currentSongSec 目前相對於第 1 小節第 1 拍的秒數（預備拍時為負值）
   */
  function draw(currentSongSec) {
    if (!canvas.width || !canvas.height) return;
    // 暫停或靜止時若時間、資料長度皆未變且無縮放/resize/reset，略過重繪
    if (!dirty && currentSongSec === lastDrawnSec && points.length === lastDrawnLen) {
      return;
    }
    const cssW = cachedCssW;
    const cssH = cachedCssH;
    const g = canvas.getContext('2d');
    g.save();
    g.scale(canvas.width / cssW, canvas.height / cssH);

    // 1. 背景
    g.fillStyle = '#0f172a';
    g.fillRect(0, 0, cssW, cssH);

    const labelW = 30;
    const topPad = 18;
    const plotW = Math.max(1, cssW - labelW);
    const plotH = Math.max(1, cssH - topPad);
    const pBottom = centerMidi - pitchSpan / 2;
    const rowH = plotH / pitchSpan;
    const yOf = (m) => topPad + plotH - ((m - pBottom) / pitchSpan) * plotH;

    // 2. 半音格線與黑鍵音底帶
    g.font = '10px -apple-system, "PingFang TC", "Noto Sans TC", sans-serif';
    const minP = Math.floor(pBottom);
    const maxP = Math.ceil(pBottom + pitchSpan);
    for (let p = minP; p <= maxP; p++) {
      const yTop = yOf(p + 0.5);
      const yBot = yOf(p - 0.5);
      const pc = ((p % 12) + 12) % 12;
      if (BLACK_PCS.has(pc) && yBot > topPad && yTop < cssH) {
        const cy0 = Math.max(topPad, yTop);
        const cy1 = Math.min(cssH, yBot);
        g.fillStyle = '#131d33';
        g.fillRect(labelW, cy0, plotW, cy1 - cy0);
      }
      if (yBot >= topPad && yBot <= cssH) {
        g.strokeStyle = pc === 0 ? 'rgba(148,163,184,0.3)' : '#1e293b';
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(labelW, yBot);
        g.lineTo(cssW, yBot);
        g.stroke();
      }
      // 標示白鍵中 C, E, A（避免太擠）；音域拉很大、格子太細時只標 C
      if (pc === 0 || (rowH >= 10 && (pc === 4 || pc === 9))) {
        const cy = yOf(p);
        if (cy > topPad + 8 && cy < cssH - 4) {
          g.fillStyle = '#94a3b8';
          g.fillText(midiToName(p), 3, cy + 3);
        }
      }
    }

    // 3. 時間捲動軸（播放線在右側約 73% 處，顯示約 2.5 小節時間窗）
    const num = Math.max(1, timeSig.num || 4);
    const den = timeSig.den || 4;
    const beatSec = (60 / bpm) * (4 / den);
    const barSec = beatSec * num;
    const windowSec = Math.max(4, barSec * 2.5);
    const playFrac = 0.73;
    const tLeft = currentSongSec - windowSec * playFrac;
    const tRight = currentSongSec + windowSec * (1 - playFrac);
    const xOf = (t) => labelW + ((t - tLeft) / windowSec) * plotW;

    const firstBeatIdx = Math.ceil(tLeft / beatSec);
    const lastBeatIdx = Math.floor(tRight / beatSec);
    for (let b = firstBeatIdx; b <= lastBeatIdx; b++) {
      const t = b * beatSec;
      const x = xOf(t);
      if (x < labelW || x > cssW) continue;
      const isBar = ((b % num) + num) % num === 0;
      if (isBar) {
        const barNum = Math.floor(b / num) + 1;
        g.strokeStyle = '#64748b';
        g.lineWidth = 1.5;
        g.beginPath();
        g.moveTo(x, 12);
        g.lineTo(x, cssH);
        g.stroke();
        if (barNum >= 1) {
          g.fillStyle = '#94a3b8';
          g.fillText(String(barNum), x + 4, 12);
        }
      } else {
        g.strokeStyle = '#263449';
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(x, topPad);
        g.lineTo(x, cssH);
        g.stroke();
      }
    }

    // 4. 橘色即時音高線（只畫到目前播放線）
    g.save();
    g.beginPath();
    g.rect(labelW, topPad, plotW, plotH);
    g.clip();

    g.strokeStyle = '#f59e0b';
    g.lineWidth = 3;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    g.beginPath();
    let pen = false;
    let prevT = -Infinity;
    for (const pt of points) {
      if (pt.t < tLeft - 0.2 || pt.t > currentSongSec + 0.05) continue;
      if (pt.midi === null || pt.t - prevT > 0.15) {
        pen = false;
      }
      if (pt.midi !== null) {
        const px = xOf(pt.t);
        const py = yOf(pt.midi);
        if (pen) g.lineTo(px, py);
        else g.moveTo(px, py);
        pen = true;
      }
      prevT = pt.t;
    }
    g.stroke();
    g.restore();

    // 5. 白色虛線播放線 + 目前音高點與標籤
    const playX = xOf(currentSongSec);
    g.strokeStyle = '#f8fafc';
    g.lineWidth = 1.5;
    g.setLineDash([3, 4]);
    g.beginPath();
    g.moveTo(playX, 12);
    g.lineTo(playX, cssH);
    g.stroke();
    g.setLineDash([]);

    if (lastSung) {
      const cy = Math.max(topPad + 18, Math.min(cssH - 22, yOf(lastSung.midi)));
      g.fillStyle = '#f59e0b';
      g.strokeStyle = '#0f172a';
      g.lineWidth = 2;
      g.beginPath();
      g.arc(playX, cy, 6, 0, Math.PI * 2);
      g.fill();
      g.stroke();

      const tagX = Math.min(cssW - 62, playX + 10);
      const tagY = Math.max(topPad + 2, Math.min(cssH - 52, cy - 17));
      g.fillStyle = '#f59e0b';
      g.beginPath();
      g.roundRect(tagX, tagY, 56, 32, 8);
      g.fill();

      g.fillStyle = '#1d2433';
      g.font = '700 15px -apple-system, "PingFang TC", "Noto Sans TC", sans-serif';
      g.textAlign = 'center';
      g.fillText(lastSung.name, tagX + 28, tagY + 21);

      const sign = lastSung.cents >= 0 ? '+' : '−';
      const absCents = Math.abs(lastSung.cents);
      g.fillStyle = '#cbd5e1';
      g.font = '11px -apple-system, "PingFang TC", "Noto Sans TC", sans-serif';
      g.fillText(`${sign}${absCents} cents`, tagX + 28, tagY + 46);
      g.textAlign = 'left';
    }

    g.restore();
    dirty = false;
    lastDrawnSec = currentSongSec;
    lastDrawnLen = points.length;
  }

  function reset() {
    points.length = 0;
    lastSung = null;
    centerMidi = 60;
    dirty = true;
    lastDrawnSec = NaN;
    lastDrawnLen = -1;
  }

  return {
    pushPoint,
    draw,
    resize,
    reset,
    setMeter({ bpm: nextBpm, timeSig: nextTimeSig }) {
      if (nextBpm) bpm = nextBpm;
      if (nextTimeSig) timeSig = nextTimeSig;
      dirty = true;
    },
    dispose() {
      if (ro) {
        ro.disconnect();
        ro = null;
      } else {
        window.removeEventListener('resize', onWindowResize);
      }
    },
  };
}
