/**
 * 節拍器按鈕與動態擺動圖示元件（移植自 _ref/lite/MetronomeIcon.tsx，淺色介面配色）。
 */

const FRAME_COLOR = '#5b6476';
const ROD_COLOR = '#1d2433';
const ACCENT_COLOR = '#2f6fed';
const FLASH_COLOR = '#60a5fa';
const OFF_COLOR = '#a5afc1';

/**
 * 計算節拍器擺桿角度（度）：每拍整數點為 ±26°、半拍為 0°。
 * @param {number} sec 目前秒數
 * @param {number} firstBeat 起始參考秒數
 * @param {number} bpm 四分音符 BPM
 * @param {{ num?: number, den?: number }} [timeSig]
 * @returns {number}
 */
export function metronomeAngle(sec, firstBeat, bpm, timeSig = { num: 4, den: 4 }) {
  if (!Number.isFinite(bpm) || bpm <= 0) return 0;
  const den = timeSig?.den ?? 4;
  const beatDur = (60 / bpm) * (4 / den);
  const beatPos = (sec - firstBeat) / beatDur;
  return 26 * Math.cos(Math.PI * beatPos);
}

/**
 * 依 BPM 計算藍色砝碼垂直位置（40 BPM → 6、208 BPM → 16）。
 * @param {number} bpm
 * @returns {number}
 */
export function weightY(bpm) {
  const clamped = Math.max(40, Math.min(208, Number(bpm) || 96));
  return 6 + ((clamped - 40) / 168) * 10;
}

/**
 * 判斷目前時刻是否處於重拍（每小節第 1 拍）後 120 ms 的閃光期間。
 * @param {number} sec
 * @param {number} firstBeat
 * @param {number} bpm
 * @param {{ num?: number, den?: number }} [timeSig]
 * @returns {boolean}
 */
export function isDownbeatFlash(sec, firstBeat, bpm, timeSig = { num: 4, den: 4 }) {
  if (!(bpm > 0) || sec < firstBeat - 1e-4) return false;
  const num = Math.max(1, timeSig?.num ?? 4);
  const den = timeSig?.den ?? 4;
  const beatDur = (60 / bpm) * (4 / den);
  const elapsed = sec - firstBeat;
  const beatIdx = Math.floor((elapsed + 1e-4) / beatDur);
  if (beatIdx < 0 || beatIdx % num !== 0) return false;
  const sinceBeat = elapsed - beatIdx * beatDur;
  return sinceBeat >= -1e-4 && sinceBeat < 0.12;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

/**
 * 建立「節拍器圖示 + BPM」按鈕，支援即時更新擺動角度、重拍閃光與短按切換。
 * @param {{
 *   bpm?: number,
 *   enabled?: boolean,
 *   timeSig?: { num: number, den: number },
 *   onToggle?: () => void
 * }} [options]
 */
export function createMetronomeButton(options = {}) {
  let state = {
    bpm: options.bpm ?? 96,
    enabled: options.enabled !== undefined ? Boolean(options.enabled) : true,
    timeSig: options.timeSig ?? { num: 4, den: 4 },
  };

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'metro-pill';
  btn.title = '短按開關節拍器';

  const svg = svgEl('svg', {
    width: 18,
    height: 22,
    viewBox: '0 0 24 30',
    fill: 'none',
    'aria-hidden': 'true',
  });

  const frame = svgEl('path', {
    d: 'M8 3.5 L16 3.5 L20.5 27 L3.5 27 Z',
    stroke: FRAME_COLOR,
    'stroke-width': 1.6,
    'stroke-linejoin': 'round',
  });
  const centerLine = svgEl('line', {
    x1: 12,
    y1: 6,
    x2: 12,
    y2: 25,
    stroke: FRAME_COLOR,
    'stroke-opacity': 0.35,
    'stroke-dasharray': '1.8 1.8',
  });
  const baseArc = svgEl('path', {
    d: 'M8.6 27 A3.4 3.4 0 0 1 15.4 27',
    stroke: FRAME_COLOR,
    'stroke-width': 1.3,
  });

  const pendulum = svgEl('g', { transform: 'rotate(0 12 26)' });
  const rod = svgEl('line', {
    x1: 12,
    y1: 26,
    x2: 12,
    y2: 4.5,
    stroke: ROD_COLOR,
    'stroke-width': 1.5,
    'stroke-linecap': 'round',
  });
  const weight = svgEl('rect', {
    x: 9.4,
    y: weightY(state.bpm),
    width: 5.2,
    height: 3.4,
    rx: 0.8,
    fill: ACCENT_COLOR,
  });
  const topDot = svgEl('circle', {
    cx: 12,
    cy: 4.5,
    r: 1.5,
    fill: ACCENT_COLOR,
  });
  const pivot = svgEl('circle', {
    cx: 12,
    cy: 26,
    r: 1.3,
    fill: ROD_COLOR,
  });

  pendulum.append(rod, weight, topDot, pivot);
  svg.append(frame, centerLine, baseArc, pendulum);

  const bpmSpan = document.createElement('span');
  btn.append(svg, bpmSpan);

  btn.addEventListener('click', () => {
    options.onToggle?.();
  });

  function applyStaticStyle() {
    const on = state.enabled;
    btn.classList.toggle('is-off', !on);
    btn.setAttribute('aria-pressed', String(on));
    const bpmText = String(Math.round(state.bpm * 10) / 10);
    bpmSpan.textContent = bpmText;
    btn.setAttribute('aria-label', `節拍器（${on ? '開' : '關'}），速度 ${bpmText} BPM`);

    const fStroke = on ? FRAME_COLOR : OFF_COLOR;
    const rStroke = on ? ROD_COLOR : OFF_COLOR;
    const wFill = on ? ACCENT_COLOR : OFF_COLOR;

    frame.setAttribute('stroke', fStroke);
    centerLine.setAttribute('stroke', fStroke);
    centerLine.setAttribute('stroke-opacity', on ? '0.35' : '0.25');
    baseArc.setAttribute('stroke', fStroke);
    rod.setAttribute('stroke', rStroke);
    pivot.setAttribute('fill', rStroke);
    weight.setAttribute('fill', wFill);
    weight.setAttribute('y', String(weightY(state.bpm)));
    if (!on) {
      pendulum.setAttribute('transform', 'rotate(0 12 26)');
      topDot.setAttribute('r', '1.4');
      topDot.setAttribute('fill', OFF_COLOR);
    }
  }

  applyStaticStyle();

  return {
    el: btn,

    /** 更新開啟狀態、BPM 或拍號 */
    update({ enabled, bpm, timeSig, sec, firstBeat = 0, playing = false } = {}) {
      let styleDirty = false;
      if (enabled !== undefined && Boolean(enabled) !== state.enabled) {
        state.enabled = Boolean(enabled);
        styleDirty = true;
      }
      if (bpm !== undefined && Number(bpm) !== state.bpm) {
        state.bpm = Number(bpm) || 96;
        styleDirty = true;
      }
      if (timeSig !== undefined) {
        state.timeSig = timeSig;
      }
      if (styleDirty) applyStaticStyle();

      if (!state.enabled) {
        pendulum.setAttribute('transform', 'rotate(0 12 26)');
        topDot.setAttribute('r', '1.4');
        topDot.setAttribute('fill', OFF_COLOR);
        return;
      }

      if (playing && Number.isFinite(sec)) {
        const angle = metronomeAngle(sec, firstBeat, state.bpm, state.timeSig);
        const flash = isDownbeatFlash(sec, firstBeat, state.bpm, state.timeSig);
        pendulum.setAttribute('transform', `rotate(${angle.toFixed(1)} 12 26)`);
        topDot.setAttribute('r', flash ? '2.3' : '1.4');
        topDot.setAttribute('fill', flash ? FLASH_COLOR : ACCENT_COLOR);
      } else {
        pendulum.setAttribute('transform', 'rotate(0 12 26)');
        topDot.setAttribute('r', '1.4');
        topDot.setAttribute('fill', ACCENT_COLOR);
      }
    },
  };
}
