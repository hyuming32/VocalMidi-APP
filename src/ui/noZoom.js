/**
 * 全域防呆：停用 iOS/行動裝置手勢縮放、多指捏合縮放、長按選字與系統彈出選單（雙擊縮放由 CSS touch-action: manipulation 處理）。
 * 保留輸入框與診斷紀錄的可編輯／可選取性，並保留已設定 touch-action: none 元件的自訂手勢。
 */

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
const SELECTABLE_SELECTOR = `${EDITABLE_SELECTOR}, pre`;

let installed = false;

function asElement(target) {
  if (!target) return null;
  return target.nodeType === 1 ? target : target.parentElement || null;
}

function isSelectable(target) {
  const el = asElement(target);
  if (!el) return false;
  if (el.isContentEditable) return true;
  return Boolean(el.closest(SELECTABLE_SELECTOR));
}

function hasTouchActionNone(target) {
  let el = asElement(target);
  while (el && el.nodeType === 1) {
    if (window.getComputedStyle(el).touchAction === 'none') return true;
    el = el.parentElement;
  }
  return false;
}

/**
 * 安裝全域防縮放與防選取監聽器（具冪等性，重複呼叫只會註冊一次）。
 */
export function installNoZoom() {
  if (installed || typeof document === 'undefined') return;
  installed = true;

  // 1. 阻擋 iOS Safari 原生手勢縮放事件
  const preventGesture = (e) => {
    if (e.cancelable) e.preventDefault();
  };
  document.addEventListener('gesturestart', preventGesture, { passive: false });
  document.addEventListener('gesturechange', preventGesture, { passive: false });
  document.addEventListener('gestureend', preventGesture, { passive: false });

  // 3. 阻擋長按右鍵選單與選字，但保留可編輯欄位與診斷紀錄（pre）
  const preventMenuOrSelect = (e) => {
    if (isSelectable(e.target)) return;
    if (e.cancelable) e.preventDefault();
  };
  document.addEventListener('contextmenu', preventMenuOrSelect);
  document.addEventListener('selectstart', preventMenuOrSelect);

  // 4. 阻擋多指觸控縮放，但放行自身或祖先已宣告 touch-action: none 的元件（例如鋼琴捲簾）
  document.addEventListener('touchmove', (e) => {
    if (e.touches && e.touches.length > 1) {
      if (hasTouchActionNone(e.target)) return;
      if (e.cancelable) e.preventDefault();
    }
  }, { passive: false });
}

installNoZoom();
