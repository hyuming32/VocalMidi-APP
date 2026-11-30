// 編輯頁時間軸拉桿（操作方式參考 SingPitch Studio 的時間軸）：
// - 拖曳中間的色塊：左右移動可視範圍
// - 拖曳色塊左右兩端：縮放（改變可視長度）
// - 點色塊外的位置：把那裡移到畫面中央；雙擊：顯示全部
// - − ／ ＋ 鈕縮放、「全部」顯示整段

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** 純函式：依拖曳模式算出新的可視範圍（測試用） */
export function dragView(mode, start0, span0, dtSec, { duration, minSpan }) {
  let start = start0;
  let span = span0;
  if (mode === 'move') {
    start = start0 + dtSec;
  } else if (mode === 'left') {
    const end = start0 + span0;
    start = clamp(start0 + dtSec, 0, end - minSpan);
    span = end - start;
  } else if (mode === 'right') {
    span = clamp(span0 + dtSec, minSpan, duration - start0);
  }
  span = clamp(span, minSpan, duration);
  start = clamp(start, 0, Math.max(0, duration - span));
  return { start, span };
}

/** 純函式：以 anchor 為中心縮放（factor < 1 放大、> 1 縮小） */
export function zoomView(start, span, factor, anchor, { duration, minSpan }) {
  const newSpan = clamp(span * factor, minSpan, duration);
  const frac = span > 0 ? clamp((anchor - start) / span, 0, 1) : 0.5;
  const newStart = clamp(anchor - frac * newSpan, 0, Math.max(0, duration - newSpan));
  return { start: newStart, span: newSpan };
}

/**
 * @param {HTMLElement} mount
 * @param {{ roll: { viewStart:number, viewSpan:number, minSpan:number, duration:number, playhead:number, setView:(s:number,w:number)=>void },
 *           bpm:number, timeSig:{num:number,den:number} }} opts
 */
export function createTimeScrollbar(mount, { roll, bpm, timeSig }) {
  mount.innerHTML = `<div class="tsb" role="group" aria-label="時間軸">
    <button type="button" class="tsb-btn" data-z="out" aria-label="縮小（看更多小節）">−</button>
    <div class="tsb-track" aria-label="拖曳移動、拖兩端縮放">
      <div class="tsb-ticks"></div>
      <div class="tsb-thumb"><span class="tsb-edge is-left"></span><span class="tsb-edge is-right"></span></div>
      <div class="tsb-playhead"></div>
    </div>
    <button type="button" class="tsb-btn" data-z="in" aria-label="放大（看更細）">＋</button>
    <button type="button" class="tsb-btn tsb-fit" data-z="fit" aria-label="顯示全部">全部</button>
  </div>`;
  const track = mount.querySelector('.tsb-track');
  const thumb = mount.querySelector('.tsb-thumb');
  const ticks = mount.querySelector('.tsb-ticks');
  const ph = mount.querySelector('.tsb-playhead');
  const dur = () => Math.max(0.5, roll.duration);
  const lim = () => ({ duration: dur(), minSpan: roll.minSpan });

  const num = Math.max(1, timeSig?.num ?? 4);
  const den = timeSig?.den ?? 4;
  const barSec = (60 / bpm) * num * (4 / den);
  function drawTicks() {
    const bars = Math.floor(dur() / barSec);
    const every = bars > 32 ? 8 : bars > 16 ? 4 : bars > 8 ? 2 : 1;
    let html = '';
    for (let b = 0; b <= bars; b += every) {
      html += `<span class="tsb-tick" style="left:${((b * barSec) / dur()) * 100}%">${b + 1}</span>`;
    }
    ticks.innerHTML = html;
  }
  drawTicks();

  function update() {
    const d = dur();
    thumb.style.left = `${(roll.viewStart / d) * 100}%`;
    thumb.style.width = `${(roll.viewSpan / d) * 100}%`;
    ph.style.left = `${(clamp(roll.playhead || 0, 0, d) / d) * 100}%`;
  }

  let drag = null;
  const onDown = (e) => {
    const rect = track.getBoundingClientRect();
    if (!rect.width) return;
    const edge = e.target.closest('.tsb-edge');
    const onThumb = e.target.closest('.tsb-thumb');
    if (edge || onThumb) {
      drag = { mode: edge ? (edge.classList.contains('is-left') ? 'left' : 'right') : 'move', x0: e.clientX, start0: roll.viewStart, span0: roll.viewSpan, w: rect.width };
    } else {
      // 點色塊外：把那裡移到中央
      const t = ((e.clientX - rect.left) / rect.width) * dur();
      roll.setView(t - roll.viewSpan / 2, roll.viewSpan);
      drag = { mode: 'move', x0: e.clientX, start0: roll.viewStart, span0: roll.viewSpan, w: rect.width };
    }
    track.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  };
  const onMove = (e) => {
    if (!drag) return;
    const dt = ((e.clientX - drag.x0) / drag.w) * dur();
    const v = dragView(drag.mode, drag.start0, drag.span0, dt, lim());
    roll.setView(v.start, v.span);
  };
  const onUp = () => { drag = null; };
  track.addEventListener('pointerdown', onDown);
  track.addEventListener('pointermove', onMove);
  track.addEventListener('pointerup', onUp);
  track.addEventListener('pointercancel', onUp);
  track.addEventListener('dblclick', () => roll.setView(0, dur()));

  mount.querySelectorAll('.tsb-btn').forEach((b) => b.addEventListener('click', () => {
    const z = b.dataset.z;
    if (z === 'fit') { roll.setView(0, dur()); return; }
    const anchor = roll.playhead >= roll.viewStart && roll.playhead <= roll.viewStart + roll.viewSpan
      ? roll.playhead : roll.viewStart + roll.viewSpan / 2;
    const v = zoomView(roll.viewStart, roll.viewSpan, z === 'in' ? 1 / 1.5 : 1.5, anchor, lim());
    roll.setView(v.start, v.span);
  }));

  update();
  return { update, dispose() { mount.innerHTML = ''; } };
}
