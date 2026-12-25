/**
 * panel.ts — host 侧面板（W3）。Shadow DOM 隔离 Kaggle 样式；按钮只是 `data-act`。
 *
 * 状态机在调用方（boot）：面板只负责「点哪个 → 调哪个 handler / 显示什么状态」。
 * 卡片可拖动（标题栏是手柄）：按钮区不参与拖拽，否则「拖一下」和「点一下」会打架。
 */
import type { Runtime } from '../../../runtime'
import { STYLE } from './styles'
import { panelHtml } from './controls'
import { renderHistory, renderSchedule } from './schedule'
import { createCountdown } from './countdown'
import { createDragController } from './drag'
import { bindActionButtons, bindOptionControls, type BusyState, type PanelFormRefs } from './events'
export { PANEL_Z_INDEX } from './styles'

export type PanelAction =
  | 'saveAndClear'
  | 'flush'
  | 'collapseAll'
  | 'expandAll'
  | 'collapseCurrent'
  | 'expandCurrent'
  | 'scrollTop'
  | 'scrollBottom'
  | 'openLog'
  | 'jumpConfig'

export type PanelHandlers = Partial<Record<PanelAction, () => void | Promise<unknown>>>

export interface PanelScheduleRow {
  id: string
  text: string
  next: string
  enabled: boolean
}

export interface PanelScheduleInput {
  /** `HH:MM`（下一次；已过则明天）。只跑一次。 */
  at: string
  action: string
}

export interface PanelHistoryRow {
  /** `HH:MM:SS` */
  at: string
  /** 动作名（如「运行全部」） */
  text: string
  ok: boolean
  reason?: string
}

export interface Panel {
  readonly host: HTMLElement
  setStatus(text: string, tone?: 'ok' | 'warn' | 'error'): void
  /** 本页写的是哪一份日志（`notebook:<session>`；多开页签时只有它能把页面和日志对上）。 */
  setSession(text: string): void
  /** 页首 `CFG['hub_url']` 同步结果（成功 / 未改 / 失败原因）；空串 = 不显示。 */
  setHubSync(text: string, tone?: 'ok' | 'warn' | 'error'): void
  /** 定时任务列表（存储与调度在 app/scheduler，面板只负责上屏）。 */
  setSchedule(rows: PanelScheduleRow[]): void
  /** 本次页面内的执行历史（内存；刷新即清空）。 */
  setHistory(rows: PanelHistoryRow[]): void
  /** 离线训练页才显示「启动后停止其它 ppo worker」；其它页面保持隐藏。 */
  setStopPpoVisible(visible: boolean): void
  /** 到点倒数 + 「取消」；返回 false = 用户取消（面板销毁也算取消）。 */
  countdown(text: string, seconds: number): Promise<boolean>
  setBusy(busy: boolean): void
  destroy(): void
}

export interface PanelPosition {
  left: number
  top: number
}

export const PANEL_POS_KEY = 'bnc:panelPos'

/** 存储值 → 位置；形状/数值非法一律 null（回默认右下角，绝不抛）。 */
export function parsePanelPosition(raw: unknown): PanelPosition | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const { left, top } = raw as Record<string, unknown>
  if (typeof left !== 'number' || typeof top !== 'number') return null
  if (!Number.isFinite(left) || !Number.isFinite(top)) return null
  return { left, top }
}

/** 从 GM 存储读上次拖到的位置（读本身也不抛）。 */
export function readPanelPosition(runtime: Runtime): PanelPosition | null {
  return parsePanelPosition(runtime.getValue(PANEL_POS_KEY, null))
}

export interface PanelAutoSave {
  enabled: boolean
  /** 周期（分钟；面板按分钟展示）。 */
  intervalMin: number
}

export interface PanelOptions {
  /** 上次拖到的位置；挂载时会重新夹进当前视口。 */
  position?: PanelPosition | null
  /** 拖拽结束（真的移动过）回报**夹取后**的坐标，调用方负责落存储。 */
  onMove?: (position: PanelPosition) => void
  /** 添加定时任务：返回错误文案（null/void = 成功）。run-cell 的目标由调用方捕获。 */
  onScheduleAdd?: (
    input: PanelScheduleInput,
  ) => string | null | void | Promise<string | null | void>
  onScheduleRemove?: (id: string) => void
  onScheduleToggle?: (id: string, enabled: boolean) => void
  /** 当前「自动保存并清空」设置（只上屏；改动走 onAutoSaveChange）。 */
  autoSave?: PanelAutoSave
  onAutoSaveChange?: (value: PanelAutoSave) => string | null | void | Promise<string | null | void>
  /** 「启动后停止其它 ppo worker」本页设置（默认关；只在离线训练页显示）。 */
  stopPpo?: boolean
  onStopPpoChange?: (enabled: boolean) => string | null | void | Promise<string | null | void>
  /** 「空闲自动停会话」全局设置（默认关：hub 不可达 / 队列静默 ⇒ 倒计时后停会话省配额）。 */
  idleStop?: boolean
  onIdleStopChange?: (enabled: boolean) => string | null | void | Promise<string | null | void>
}

export function mountPanel(
  doc: Document,
  handlers: PanelHandlers,
  options: PanelOptions = {},
): Panel {
  const host = doc.createElement('div')
  host.id = 'bnc-panel-host'
  doc.body.append(host)
  const shadow = host.attachShadow({ mode: 'open' })
  shadow.innerHTML = panelHtml(STYLE)
  const bnc = shadow.querySelector('.bnc') as HTMLElement
  const handle = shadow.querySelector('[data-drag]') as HTMLElement
  const minBtn = shadow.querySelector('[data-min]') as HTMLElement
  const mini = shadow.querySelector('[data-mini]') as HTMLElement
  const status = shadow.querySelector('.status') as HTMLElement
  const sess = shadow.querySelector('[data-sess]') as HTMLElement
  const hub = shadow.querySelector('[data-hub]') as HTMLElement
  const tzEl = shadow.querySelector('[data-tz]') as HTMLElement
  const schedAt = shadow.querySelector('[data-sched="at"]') as HTMLInputElement
  const schedAction = shadow.querySelector('[data-sched="action"]') as HTMLSelectElement
  const schedAckWrap = shadow.querySelector('[data-ack]') as HTMLElement
  const schedAck = shadow.querySelector('[data-sched="ack"]') as HTMLInputElement
  const schedAdd = shadow.querySelector('[data-sched="add"]') as HTMLElement
  const schedList = shadow.querySelector('[data-sched="list"]') as HTMLElement
  const hist = shadow.querySelector('[data-hist]') as HTMLElement
  const autoEnabled = shadow.querySelector('[data-auto="enabled"]') as HTMLInputElement
  const autoMinutes = shadow.querySelector('[data-auto="minutes"]') as HTMLInputElement
  const ppoGroup = shadow.querySelector('[data-ppo-group]') as HTMLElement
  const ppoEnabled = shadow.querySelector('[data-ppo="enabled"]') as HTMLInputElement
  const idleEnabled = shadow.querySelector('[data-idle="enabled"]') as HTMLInputElement
  const ask = shadow.querySelector('[data-ask]') as HTMLElement
  const askText = shadow.querySelector('[data-ask-text]') as HTMLElement
  const askCancel = shadow.querySelector('[data-ask-cancel]') as HTMLElement

  const drag = createDragController({
    doc,
    bnc,
    handle,
    mini,
    minBtn,
    position: options.position,
    onMove: options.onMove,
  })
  const countdownHandle = createCountdown(ask, askText, askCancel, () => drag.setMinimized(false))
  const state: BusyState = { busy: false }

  const autoSave = options.autoSave ?? { enabled: false, intervalMin: 30 }
  autoEnabled.checked = autoSave.enabled
  autoMinutes.value = String(autoSave.intervalMin)
  autoMinutes.disabled = !autoSave.enabled
  ppoEnabled.checked = options.stopPpo === true
  idleEnabled.checked = options.idleStop === true

  // 本地时区（任务用墙钟，不存 UTC）：显示出来，操作员不用猜
  const offsetMin = -new Date().getTimezoneOffset()
  const offSign = offsetMin >= 0 ? '+' : '-'
  const offAbs = Math.abs(offsetMin)
  tzEl.textContent = `UTC${offSign}${String(Math.floor(offAbs / 60)).padStart(2, '0')}:${String(
    offAbs % 60,
  ).padStart(2, '0')}`

  function setButtonsDisabled(disabled: boolean): void {
    for (const b of shadow.querySelectorAll('button')) {
      if (disabled) b.setAttribute('disabled', '')
      else b.removeAttribute('disabled')
    }
  }

  function setStatus(text: string, tone: 'ok' | 'warn' | 'error' = 'warn'): void {
    status.textContent = text
    status.setAttribute('data-tone', tone)
  }

  function setSession(text: string): void {
    sess.textContent = text ? `日志 ${text}` : ''
    sess.title = text
  }

  function setHubSync(text: string, tone: 'ok' | 'warn' | 'error' = 'ok'): void {
    hub.textContent = text
    hub.setAttribute('data-tone', tone)
  }

  function setSchedule(rows: PanelScheduleRow[]): void {
    renderSchedule(doc, schedList, rows, options)
  }

  /** 执行历史：只在内存里（刷新页面即清空），条数由调用方控制。 */
  function setHistory(rows: PanelHistoryRow[]): void {
    renderHistory(doc, hist, rows)
  }

  const refs: PanelFormRefs = {
    autoEnabled,
    autoMinutes,
    ppoEnabled,
    idleEnabled,
    schedAt,
    schedAction,
    schedAckWrap,
    schedAck,
    schedAdd,
  }
  bindOptionControls(refs, options, setStatus)
  bindActionButtons(shadow, handlers, setStatus, setButtonsDisabled, state)

  return {
    host,
    setStatus,
    setSession,
    setHubSync,
    setSchedule,
    setHistory,
    setStopPpoVisible(next: boolean) {
      ppoGroup.hidden = !next
    },
    countdown: (text, seconds) => countdownHandle.countdown(text, seconds),
    setBusy(next: boolean) {
      state.busy = next
      setButtonsDisabled(next)
    },
    destroy() {
      countdownHandle.cancel() // 销毁时把待确认的倒计时按「取消」收口（不留下永不 resolve 的 Promise）
      drag.destroy()
      host.remove()
    },
  }
}
