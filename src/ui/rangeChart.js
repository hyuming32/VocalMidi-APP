/**
 * C2–C6 音域對照鍵盤與聲部色條元件（移植自 _ref/lite/RangeChart.tsx 與 VocalRange.dc.html）。
 */
import { RANGES, noteName } from '../range/notes.js';
import { MY_RANGE_NAME, VOCAL_RANGE_PARTS } from '../range/vocalRange.js';
import { isBlackMidi, layoutKeyboard, needleXForMidi } from './piano.js';

export const RANGE_CHART_LOW_MIDI = 36; // C2
export const RANGE_CHART_HIGH_MIDI = 86; // D6（覆蓋 C2–C6）

const KEY_UNIT_W = 100;
const KEYBOARD_LAYOUT = layoutKeyboard({
  lowMidi: RANGE_CHART_LOW_MIDI,
  highMidi: RANGE_CHART_HIGH_MIDI,
  W: KEY_UNIT_W,
  preset: 'korg',
});

const KEY_FILL = {
  white: { solid: '#6fd69b', live: '#c6f0d6', base: '#f2f1ed', shadowSolid: '#1e7e3a', shadowLive: '#8ad8ac', shadowBase: '#d6d4cc' },
  black: { solid: '#1f8f52', live: '#5fae83', base: '#1b1e25', topSolid: '#2fb86d', topLive: '#7dc99d', topBase: '#363b47' },
};

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function bottomRoundedRectPath(x, y, w, h, r) {
  const safeR = Math.max(0, Math.min(r, w / 2, h / 2));
  if (safeR <= 0.1) return `M${x},${y} H${x + w} V${y + h} H${x} Z`;
  return [
    `M${x},${y}`,
    `H${x + w}`,
    `V${y + h - safeR}`,
    `Q${x + w},${y + h} ${x + w - safeR},${y + h}`,
    `H${x + safeR}`,
    `Q${x},${y + h} ${x},${y + h - safeR}`,
    'Z',
  ].join(' ');
}

function keyBoundsX(midi, layout = KEYBOARD_LAYOUT) {
  const clamped = Math.max(layout.lowMidi, Math.min(layout.highMidi, Math.round(midi)));
  if (!isBlackMidi(clamped)) {
    const wk = layout.whites.find((w) => w.midi === clamped);
    if (wk) return [wk.x, wk.x + wk.w];
  } else {
    const bk = layout.blacks.find((b) => b.midi === clamped);
    if (bk) return [bk.x, bk.x + bk.w];
  }
  return [0, 0];
}

export function rangeBoundsPct(lowMidi, highMidi, layout = KEYBOARD_LAYOUT) {
  const lo = Math.max(layout.lowMidi, Math.min(layout.highMidi, Math.min(lowMidi, highMidi)));
  const hi = Math.max(layout.lowMidi, Math.min(layout.highMidi, Math.max(lowMidi, highMidi)));
  const [x0] = keyBoundsX(lo, layout);
  const [, x1] = keyBoundsX(hi, layout);
  const leftPct = (x0 / layout.totalWidth) * 100;
  const widthPct = Math.max(1.5, ((x1 - x0) / layout.totalWidth) * 100);
  return { leftPct, widthPct };
}

/**
 * 算出某鍵在試唱測音域時的狀態（solid / live / null）。
 * @param {number} midi
 * @param {number | null} confirmedLow
 * @param {number | null} confirmedHigh
 * @param {number | null} liveMidi
 * @returns {'solid' | 'live' | null}
 */
export function testKeyState(midi, confirmedLow, confirmedHigh, liveMidi) {
  const lo = confirmedLow;
  const hi = confirmedLow === null ? null : (confirmedHigh ?? confirmedLow);
  if (lo !== null && hi !== null && midi >= lo && midi <= hi) return 'solid';
  if (liveMidi === null) return null;
  if (lo === null || hi === null) return midi === liveMidi ? 'live' : null;
  if (liveMidi < lo) return midi >= liveMidi && midi < lo ? 'live' : null;
  if (liveMidi > hi) return midi > hi && midi <= liveMidi ? 'live' : null;
  return null;
}

/**
 * 在容器建立可即時更新的 C2–C6 試唱小鍵盤（含綠鍵延伸、藍目標區與定位針）。
 * @param {HTMLElement} mountEl
 * @param {{ needleColor?: string, barColor?: string, showBottomBar?: boolean }} [options]
 */
export function createRangeTestKeyboard(mountEl, options = {}) {
  const layout = KEYBOARD_LAYOUT;
  const needleColor = options.needleColor || '#facc15';
  const showBottomBar = Boolean(options.showBottomBar);

  const frame = document.createElement('div');
  frame.className = 'range-kbd-frame';

  const wrap = document.createElement('div');
  wrap.className = 'range-kbd-wrap';
  wrap.setAttribute('aria-label', '鋼琴 C2–C6');

  const svg = svgEl('svg', {
    class: 'range-kbd-svg',
    viewBox: `0 0 ${layout.totalWidth} ${layout.whiteLen}`,
    preserveAspectRatio: 'none',
    'aria-hidden': 'true',
  });

  const whiteNodes = new Map();
  for (const wk of layout.whites) {
    const g = svgEl('g');
    const body = svgEl('path', {
      d: bottomRoundedRectPath(wk.x, 0, wk.w, wk.len, 22),
      fill: KEY_FILL.white.base,
    });
    const shadowH = Math.max(8, wk.len * 0.055);
    const shadow = svgEl('rect', {
      x: wk.x + 3,
      y: wk.len - shadowH,
      width: wk.w - 6,
      height: shadowH,
      rx: 10,
      fill: KEY_FILL.white.shadowBase,
    });
    g.append(body, shadow);
    if (wk.midi % 12 === 0) {
      const isC4 = wk.midi === 60;
      const lbl = svgEl('text', {
        x: wk.x + wk.w / 2,
        y: wk.len - shadowH - 22,
        'text-anchor': 'middle',
        'font-size': 56,
        'font-weight': '700',
        fill: isC4 ? '#1d4ed8' : '#5f6470',
        'font-family': '-apple-system, "PingFang TC", "Noto Sans TC", sans-serif',
      });
      lbl.textContent = noteName(wk.midi);
      g.appendChild(lbl);
    }
    svg.appendChild(g);
    whiteNodes.set(wk.midi, { body, shadow });
  }

  const blackNodes = new Map();
  for (const bk of layout.blacks) {
    const g = svgEl('g');
    const body = svgEl('path', {
      d: bottomRoundedRectPath(bk.x, 0, bk.w, bk.len, 16),
      fill: KEY_FILL.black.base,
    });
    const topW = bk.topW || bk.w * 0.86;
    const top = svgEl('rect', {
      x: bk.x + (bk.w - topW) / 2,
      y: 0,
      width: topW,
      height: bk.len * 0.82,
      rx: 10,
      fill: KEY_FILL.black.topBase,
    });
    g.append(body, top);
    svg.appendChild(g);
    blackNodes.set(bk.midi, { body, top });
  }

  // 目標藍條與標籤層
  const goalStrip = document.createElement('div');
  goalStrip.className = 'range-kbd-goal-strip hidden';

  const needle = document.createElement('div');
  needle.className = 'range-kbd-needle hidden';
  needle.style.setProperty('--needle-color', needleColor);
  needle.innerHTML = '<span class="range-kbd-needle-head"></span>';

  wrap.append(svg, goalStrip, needle);
  frame.appendChild(wrap);

  let bottomTrack = null;
  let bottomFill = null;
  if (showBottomBar) {
    bottomTrack = document.createElement('div');
    bottomTrack.className = 'range-kbd-bottom-track';
    bottomFill = document.createElement('div');
    bottomFill.className = 'range-kbd-bottom-fill';
    bottomFill.style.background = options.barColor || '#34a853';
    bottomTrack.appendChild(bottomFill);
    frame.appendChild(bottomTrack);
  }

  mountEl.innerHTML = '';
  mountEl.appendChild(frame);

  function update({
    liveSungMidi = null,
    confirmedLowMidi = null,
    confirmedHighMidi = null,
    highTargetMinMidi = null,
    barColor = null,
  } = {}) {
    const lo =
      confirmedLowMidi !== null && Number.isFinite(confirmedLowMidi)
        ? Math.round(confirmedLowMidi)
        : null;
    const hi =
      lo !== null && confirmedHighMidi !== null && Number.isFinite(confirmedHighMidi)
        ? Math.round(confirmedHighMidi)
        : null;
    const liveKey =
      liveSungMidi !== null && Number.isFinite(liveSungMidi)
        ? Math.max(layout.lowMidi, Math.min(layout.highMidi, Math.round(liveSungMidi)))
        : null;

    for (const [midi, nodes] of whiteNodes.entries()) {
      const st = testKeyState(midi, lo, hi, liveKey);
      if (st === 'solid') {
        nodes.body.setAttribute('fill', KEY_FILL.white.solid);
        nodes.shadow.setAttribute('fill', KEY_FILL.white.shadowSolid);
      } else if (st === 'live') {
        nodes.body.setAttribute('fill', KEY_FILL.white.live);
        nodes.shadow.setAttribute('fill', KEY_FILL.white.shadowLive);
      } else {
        nodes.body.setAttribute('fill', KEY_FILL.white.base);
        nodes.shadow.setAttribute('fill', KEY_FILL.white.shadowBase);
      }
    }

    for (const [midi, nodes] of blackNodes.entries()) {
      const st = testKeyState(midi, lo, hi, liveKey);
      if (st === 'solid') {
        nodes.body.setAttribute('fill', KEY_FILL.black.solid);
        nodes.top.setAttribute('fill', KEY_FILL.black.topSolid);
      } else if (st === 'live') {
        nodes.body.setAttribute('fill', KEY_FILL.black.live);
        nodes.top.setAttribute('fill', KEY_FILL.black.topLive);
      } else {
        nodes.body.setAttribute('fill', KEY_FILL.black.base);
        nodes.top.setAttribute('fill', KEY_FILL.black.topBase);
      }
    }

    if (
      lo !== null &&
      highTargetMinMidi !== null &&
      Number.isFinite(highTargetMinMidi) &&
      highTargetMinMidi <= layout.highMidi
    ) {
      const g = rangeBoundsPct(Math.round(highTargetMinMidi), layout.highMidi, layout);
      goalStrip.classList.remove('hidden');
      goalStrip.style.left = `${g.leftPct}%`;
      goalStrip.style.width = `${g.widthPct}%`;
    } else {
      goalStrip.classList.add('hidden');
    }

    if (liveSungMidi !== null && Number.isFinite(liveSungMidi)) {
      const clamped = Math.max(layout.lowMidi, Math.min(layout.highMidi, liveSungMidi));
      const nx = needleXForMidi(clamped, layout);
      if (nx !== null) {
        needle.classList.remove('hidden');
        needle.style.left = `${(nx / layout.totalWidth) * 100}%`;
      } else {
        needle.classList.add('hidden');
      }
    } else {
      needle.classList.add('hidden');
    }

    if (bottomFill) {
      if (barColor) bottomFill.style.background = barColor;
      const spanLow = lo;
      const spanHigh = hi ?? (liveKey !== null && lo !== null ? Math.max(lo, liveKey) : lo);
      if (spanLow !== null && spanHigh !== null) {
        const b = rangeBoundsPct(spanLow, spanHigh, layout);
        bottomFill.style.display = 'block';
        bottomFill.style.left = `${b.leftPct}%`;
        bottomFill.style.width = `${b.widthPct}%`;
      } else {
        bottomFill.style.display = 'none';
      }
    }
  }

  return { update };
}

/**
 * 在音域頁渲染 C2–C6 小鍵盤與可點選聲部色條（我的音域＋男聲 3＋女聲 3＋完整）。
 * @param {HTMLElement} mountEl
 * @param {{
 *   selectedRangeName: string,
 *   myRange: { low: number, high: number, raw?: [number, number] } | null,
 *   onSelectRange?: (name: string) => void
 * }} options
 */
export function renderVocalRangeSelector(mountEl, { selectedRangeName, myRange, onSelectRange }) {
  mountEl.innerHTML = '';

  const kbdHost = document.createElement('div');
  createRangeTestKeyboard(kbdHost, { showBottomBar: false });
  mountEl.appendChild(kbdHost);

  const barsWrap = document.createElement('div');
  barsWrap.className = 'range-bars-list';

  function addBar({ name, label, sub, low, high, color, darkText, disabled = false }) {
    const isSelected = !disabled && selectedRangeName === name;
    const { leftPct, widthPct } = rangeBoundsPct(low, high);
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'range-bar-row';
    row.disabled = disabled;
    row.setAttribute('aria-pressed', String(isSelected));
    row.setAttribute('aria-label', `${label} ${noteName(low)}–${noteName(high)}`);

    const pill = document.createElement('span');
    pill.className = `range-bar-pill ${isSelected ? 'is-selected' : ''} ${darkText ? 'is-dark' : ''}`;
    pill.style.left = `${leftPct.toFixed(3)}%`;
    pill.style.width = `${widthPct.toFixed(3)}%`;
    pill.style.background = color;
    pill.innerHTML = `<span>${label}</span><span class="range-bar-sub">${sub}</span>`;

    row.appendChild(pill);
    if (!disabled && onSelectRange) {
      row.addEventListener('click', () => onSelectRange(name));
    }
    barsWrap.appendChild(row);
  }

  if (myRange) {
    const rLow = Array.isArray(myRange.raw) ? myRange.raw[0] : myRange.low;
    const rHigh = Array.isArray(myRange.raw) ? myRange.raw[1] : myRange.high;
    addBar({
      name: MY_RANGE_NAME,
      label: MY_RANGE_NAME,
      sub: `${noteName(rLow)}–${noteName(rHigh)}`,
      low: rLow,
      high: rHigh,
      color: '#34a853',
      darkText: false,
    });
  }

  for (const part of VOCAL_RANGE_PARTS) {
    const [lo, hi] = RANGES[part.name];
    addBar({
      name: part.name,
      label: part.name,
      sub: part.englishName,
      low: lo,
      high: hi,
      color: part.color,
      darkText: part.darkText,
    });
  }

  const [fullLo, fullHi] = RANGES['完整 C2–C6'];
  addBar({
    name: '完整 C2–C6',
    label: '完整',
    sub: 'C2–C6',
    low: fullLo,
    high: fullHi,
    color: '#c9cfdb',
    darkText: true,
  });

  mountEl.appendChild(barsWrap);
}
