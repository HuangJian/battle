/** panel/drag.ts — 标题栏拖拽、最小化小方块与视口重夹（行为原样搬运）。 */
import type { PanelPosition } from './index'
import { clampToViewport } from '../viewport'

export interface DragControllerOptions {
  doc: Document
  bnc: HTMLElement
  handle: HTMLElement
  mini: HTMLElement
  minBtn: HTMLElement
  position?: PanelPosition | null
  onMove?: (position: PanelPosition) => void
}

export interface DragController {
  setMinimized(next: boolean): void
  destroy(): void
}

export function createDragController(options: DragControllerOptions): DragController {
  const { doc, bnc, handle, mini, minBtn } = options
  // 拖拽只在标题栏起手；move/up 挂在 document 上（配合指针捕获），指针移出面板也能继续拖。
  const view = doc.defaultView
  const moveTarget = doc as EventTarget
  let drag: { pointerId: number | undefined; dx: number; dy: number } | null = null
  let current: PanelPosition | null = null
  let pinned = false
  let moved = false

  function placeAt(left: number, top: number): void {
    const box = clampToViewport(bnc, view, left, top)
    bnc.style.left = `${box.left}px`
    bnc.style.top = `${box.top}px`
    bnc.style.right = 'auto'
    bnc.style.bottom = 'auto'
    current = box
    pinned = true
  }

  function onPointerDown(e: Event): void {
    const ev = e as PointerEvent
    if (ev.button !== 0) return
    // 标题栏里的按钮（最小化）不参与拖拽：按一下就是按一下
    const target = ev.target as unknown as Element | null
    if (target && typeof target.closest === 'function' && target.closest('button')) return
    const rect = bnc.getBoundingClientRect()
    // 已经有坐标（恢复的位置或上一次拖拽）就直接用：happy-dom 无布局、真实页面也可能有小数
    const origin = current ?? { left: rect.left, top: rect.top }
    drag = { pointerId: ev.pointerId, dx: ev.clientX - origin.left, dy: ev.clientY - origin.top }
    placeAt(origin.left, origin.top) // right/bottom 锚点切成 left/top（位置不变）
    moved = false
    bnc.setAttribute('data-dragging', '1')
    if (typeof ev.pointerId === 'number') handle.setPointerCapture?.(ev.pointerId)
    ev.preventDefault?.()
  }

  function onPointerMove(e: Event): void {
    if (!drag) return
    const ev = e as PointerEvent
    if (drag.pointerId !== undefined && ev.pointerId !== undefined) {
      if (ev.pointerId !== drag.pointerId) return
    }
    moved = true
    placeAt(ev.clientX - drag.dx, ev.clientY - drag.dy)
  }

  function endDrag(): void {
    if (!drag) return
    if (typeof drag.pointerId === 'number') handle.releasePointerCapture?.(drag.pointerId)
    drag = null
    bnc.removeAttribute('data-dragging')
    // 单点标题栏（没移动）不写存储，避免每点一下都碰 GM 存储
    if (moved && current) options.onMove?.(current)
  }

  function onResize(): void {
    if (minimized) {
      if (miniPos) placeMini(miniPos.left, miniPos.top)
      return
    }
    if (!pinned) return
    const rect = bnc.getBoundingClientRect()
    placeAt(rect.left, rect.top)
  }

  // ── 最小化：面板收起成一个小方块（可拖动、点一下还原，位置跟手） ──
  let minimized = false
  let miniPos: PanelPosition | null = null
  let miniDrag: { pointerId: number | undefined; dx: number; dy: number; moved: boolean } | null =
    null
  let suppressMiniClick = false

  function panelOrigin(): PanelPosition {
    if (current) return current
    const rect = bnc.getBoundingClientRect()
    return { left: rect.left, top: rect.top }
  }

  function placeMini(left: number, top: number): void {
    const box = clampToViewport(mini, view, left, top)
    mini.style.left = `${box.left}px`
    mini.style.top = `${box.top}px`
    mini.style.right = 'auto'
    mini.style.bottom = 'auto'
    miniPos = box
  }

  /** 收起 / 还原。还原后面板落在小方块的位置（并落存储：下次刷新就在那儿）。 */
  function setMinimized(next: boolean): void {
    if (next === minimized) return
    const at = miniPos ?? panelOrigin()
    minimized = next
    if (next) {
      bnc.hidden = true
      mini.hidden = false
      placeMini(at.left, at.top)
      return
    }
    mini.hidden = true
    bnc.hidden = false
    placeAt(at.left, at.top)
    options.onMove?.(current ?? at)
  }

  function onMiniDown(e: Event): void {
    const ev = e as PointerEvent
    if (ev.button !== 0) return
    suppressMiniClick = false // 新的一次按下：上一次拖拽留下的抑制到此作废
    const rect = mini.getBoundingClientRect()
    const origin = miniPos ?? { left: rect.left, top: rect.top }
    miniDrag = {
      pointerId: ev.pointerId,
      dx: ev.clientX - origin.left,
      dy: ev.clientY - origin.top,
      moved: false,
    }
    placeMini(origin.left, origin.top)
    mini.setAttribute('data-dragging', '1')
    if (typeof ev.pointerId === 'number') mini.setPointerCapture?.(ev.pointerId)
  }

  function onMiniMove(e: Event): void {
    if (!miniDrag) return
    const ev = e as PointerEvent
    if (miniDrag.pointerId !== undefined && ev.pointerId !== undefined) {
      if (ev.pointerId !== miniDrag.pointerId) return
    }
    miniDrag.moved = true
    placeMini(ev.clientX - miniDrag.dx, ev.clientY - miniDrag.dy)
  }

  function endMiniDrag(): void {
    if (!miniDrag) return
    const { moved, pointerId } = miniDrag
    if (typeof pointerId === 'number') mini.releasePointerCapture?.(pointerId)
    miniDrag = null
    mini.removeAttribute('data-dragging')
    // 拖过就只落位置（点一下不算「还原」）；没拖 ⇒ 点一下还原
    if (moved) suppressMiniClick = true
    else setMinimized(false)
  }

  function onMiniKey(e: Event): void {
    const key = (e as KeyboardEvent).key
    if (key !== 'Enter' && key !== ' ') return
    e.preventDefault?.()
    suppressMiniClick = false
    setMinimized(false)
  }

  function onMiniClick(): void {
    // 拖拽结束时浏览器也会补一个 click：那个不算「点一下」
    if (suppressMiniClick) {
      suppressMiniClick = false
      return
    }
    setMinimized(false)
  }

  // 恢复上次拖到的位置：先夹进当前视口，再进正常拖拽状态（resize 也会继续盯住）
  if (options.position) placeAt(options.position.left, options.position.top)

  handle.addEventListener('pointerdown', onPointerDown)
  moveTarget.addEventListener('pointermove', onPointerMove)
  moveTarget.addEventListener('pointerup', endDrag)
  moveTarget.addEventListener('pointercancel', endDrag)
  mini.addEventListener('pointerdown', onMiniDown)
  mini.addEventListener('click', onMiniClick)
  mini.addEventListener('keydown', onMiniKey)
  moveTarget.addEventListener('pointermove', onMiniMove)
  moveTarget.addEventListener('pointerup', endMiniDrag)
  moveTarget.addEventListener('pointercancel', endMiniDrag)
  view?.addEventListener('resize', onResize)

  function onMinClick(): void {
    setMinimized(true)
  }
  minBtn.addEventListener('click', onMinClick)

  return {
    setMinimized,
    destroy() {
      handle.removeEventListener('pointerdown', onPointerDown)
      moveTarget.removeEventListener('pointermove', onPointerMove)
      moveTarget.removeEventListener('pointerup', endDrag)
      moveTarget.removeEventListener('pointercancel', endDrag)
      minBtn.removeEventListener('click', onMinClick)
      mini.removeEventListener('pointerdown', onMiniDown)
      mini.removeEventListener('click', onMiniClick)
      mini.removeEventListener('keydown', onMiniKey)
      moveTarget.removeEventListener('pointermove', onMiniMove)
      moveTarget.removeEventListener('pointerup', endMiniDrag)
      moveTarget.removeEventListener('pointercancel', endMiniDrag)
      view?.removeEventListener('resize', onResize)
    },
  }
}
