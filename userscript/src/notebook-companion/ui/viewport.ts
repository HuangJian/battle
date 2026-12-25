/** viewport.ts — 面板/配额横幅共用的视口夹取（拖出边界时留一条可抓的边）。 */
import { clamp } from '../../utils'

/** 距视口边缘至少留这么多像素，窗口缩小时也不会把卡片藏到屏幕外。 */
export const DRAG_MARGIN = 6

/**
 * 把 `(left, top)` 夹进视口，给 `el` 的尺寸留位。
 * 视口拿不到（`view` 为 null / 尺寸为 0）⇒ 原值返回（不在无信息时硬猜）。
 */
export function clampToViewport(
  el: HTMLElement,
  view: Window | null,
  left: number,
  top: number,
): { left: number; top: number } {
  const vw = view?.innerWidth ?? 0
  const vh = view?.innerHeight ?? 0
  if (vw <= 0 || vh <= 0) return { left, top }
  return {
    left: clamp(left, DRAG_MARGIN, Math.max(DRAG_MARGIN, vw - el.offsetWidth - DRAG_MARGIN)),
    top: clamp(top, DRAG_MARGIN, Math.max(DRAG_MARGIN, vh - el.offsetHeight - DRAG_MARGIN)),
  }
}
