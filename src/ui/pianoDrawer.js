/**
 * 伴奏琴拉桿拖曳／點擊收合邏輯（移植自 _ref/lite/pianoDrawer.ts）。
 */

export const PIANO_COLLAPSE_THRESHOLD = 48;
export const PIANO_TAP_DISTANCE = 6;

/**
 * 將鋼琴高度夾在最小展開門檻與最大高度之間。
 * @param {number} height
 * @param {number} maxHeight
 * @param {number} [minHeight=PIANO_COLLAPSE_THRESHOLD]
 * @returns {number}
 */
export function clampPianoHeight(height, maxHeight, minHeight = PIANO_COLLAPSE_THRESHOLD) {
  const safeMax = Math.max(minHeight, maxHeight);
  return Math.max(minHeight, Math.min(safeMax, Math.round(height)));
}

/**
 * 計算拉桿拖曳或點擊放開後的收合狀態與展開高度。
 * - 移動距離 < 6 px：在收合與展開之間切換，保留原本展開高度
 * - 拖曳放開位置低於門檻（48 px）：進入收合狀態，保留原本儲存高度以便下次展開
 * @param {{
 *   savedHeight: number | null,
 *   collapsed: boolean,
 *   deltaY: number,
 *   distance: number,
 *   miniHeight: number,
 *   defaultHeight: number,
 *   maxHeight: number,
 *   threshold?: number
 * }} params
 * @returns {{ collapsed: boolean, height: number }}
 */
export function resolveDrawerPointerEnd({
  savedHeight,
  collapsed,
  deltaY,
  distance,
  miniHeight,
  defaultHeight,
  maxHeight,
  threshold = PIANO_COLLAPSE_THRESHOLD,
}) {
  const baseSaved = clampPianoHeight(savedHeight ?? defaultHeight, maxHeight, threshold);

  if (distance < PIANO_TAP_DISTANCE) {
    return {
      collapsed: !collapsed,
      height: baseSaved,
    };
  }

  const startHeight = collapsed ? miniHeight : baseSaved;
  // deltaY = endY - startY（往上拉為負、往下拉為正）
  const nextRaw = startHeight - deltaY;
  if (nextRaw < threshold) {
    return {
      collapsed: true,
      height: baseSaved,
    };
  }

  return {
    collapsed: false,
    height: clampPianoHeight(nextRaw, maxHeight, threshold),
  };
}
