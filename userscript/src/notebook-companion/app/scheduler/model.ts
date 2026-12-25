/**
 * scheduler/model.ts — 调度器纯模型（plan W4-1）：类型 / 文案 / 归属 / 倒计时 / 反序列化 / 事件名。
 * 不碰存储、时钟、DOM；scheduler.ts 只留存储 + 时钟 + 事件执行并再导出本文件。
 */
import type { PartsFn } from '../../schedule'

export type ScheduleAction = 'run-cell' | 'run-all' | 'stop-session' | 'interrupt'

/** 创建时捕获的 cell 目标（只认位置，不验内容：任务设好后 cell 内容可能正当变化）。 */
export interface ScheduleTarget {
  uuid?: string
  index?: number
}

export interface SchedulerTask {
  id: string
  /** 下一次（也是唯一一次）触发的墙钟时刻（epoch ms；本地时区由 `parts` 决定）。 */
  nextAt: number
  action: ScheduleAction
  /** 运行类绑 notebook（`<owner>/<slug>`，跨 run 稳定）。 */
  notebookKey: string
  /** 创建它的页标签（boot 的 pageTag）：同 notebook 的另一个页签不认领、不显示。 */
  ownerPage?: string
  /** 停止/中断绑创建时的会话名（含页面标签；换 run 即失效，fail closed）。 */
  sessionAtCreate: string
  target?: ScheduleTarget
  enabled: boolean
  createdAt: number
}

/** 调度事件（boot 拿它写操作日志 / 面板历史；本模块不认识 dashboard）。 */
export interface SchedulerEvent {
  kind: 'add' | 'remove' | 'enable' | 'claim' | 'retry' | 'run' | 'skip' | 'drop'
  task: SchedulerTask
  /** `run` 的成功与否；其余见各 kind 的 reason。 */
  ok?: boolean
  reason?: string
}

export type OccurrenceState = 'claimed' | 'waiting' | 'succeeded' | 'failed' | 'skipped'

export interface Occurrence {
  state: OccurrenceState
  /** 写下它的页面身份（fencing）。 */
  by: string
  at: number
  reason?: string
}

/** 面板一行：`text` 是任务描述，`next` 是「下一次」的人话。 */
export interface SchedulerRow {
  id: string
  text: string
  next: string
  enabled: boolean
}

/** 旧版**全局**任务键（跨页共享 ⇒ 会被别的页面吃掉）。只作一次性搬迁来源，不再写入。 */

export const ACTIONS: readonly ScheduleAction[] = [
  'run-cell',
  'run-all',
  'stop-session',
  'interrupt',
]

export function actionLabel(action: ScheduleAction): string {
  switch (action) {
    case 'run-cell':
      return '运行 cell'
    case 'run-all':
      return '运行全部'
    case 'stop-session':
      return '停会话'
    case 'interrupt':
      return '中断内核'
  }
}

/**
 * 执行历史一行的文案：停会话成功时把「到底停掉了什么」写清楚 —— Colab 的关运行时会连同
 * `/content` 里的运行时文件一起删，事后必须能从历史里认出来（用户要求）。
 */
export function historyText(
  action: ScheduleAction,
  result: { ok: boolean; detail?: string },
): string {
  const base = actionLabel(action)
  if (action !== 'stop-session' || !result.ok) return base
  const detail = result.detail ?? ''
  if (/运行时文件/.test(detail)) return '停会话 · 关运行时（运行时文件已删除）'
  if (/内核/.test(detail)) return '停会话 · 关闭内核'
  return base
}

/**
 * 任务是否属于这一页：运行类绑 notebook；停止/中断绑创建时的会话（与 tick 的 binding 同口径）。
 * 面板的 cell 徽标/顶部倒计时用它过滤，别把另一页签的任务画到本页。
 */
export function taskBelongsTo(
  task: Pick<SchedulerTask, 'action' | 'notebookKey' | 'sessionAtCreate'>,
  ident: { notebookKey: string; session: string },
): boolean {
  if (task.action === 'run-cell' || task.action === 'run-all') {
    return task.notebookKey !== '' && task.notebookKey === ident.notebookKey
  }
  return task.sessionAtCreate !== '' && task.sessionAtCreate === ident.session
}

/** cell 徽标倒计时起点：还剩 10 分钟开始逐秒显示（更早就只给静态文案）。 */
export const COUNTDOWN_WINDOW_MS = 10 * 60_000

/**
 * cell 徽标上的倒计时文案：> 10 分钟用静态 `fallback`（如「今天 09:05」），进入窗口变成
 * 「还有 M:SS」，到点以后「即将运行」。纯函数：`now` 由调用方给，测试不碰墙钟。
 */
export function countdownLabel(nextAt: number, now: number, fallback: string): string {
  const left = nextAt - now
  if (left <= 0) return '即将运行'
  if (left > COUNTDOWN_WINDOW_MS) return fallback
  const sec = Math.ceil(left / 1000)
  return `还有 ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
}

/** 任务表变化后的状态栏文案：删空后必须改口，不能留着「已添加定时：…」。 */
export function scheduleStatusText(count: number): string {
  return count === 0 ? '没有定时任务' : `定时任务 ${count} 个`
}

export function relativeNext(ms: number, now: number, parts: PartsFn): string {
  const p = parts(ms)
  const today = parts(now)
  const label = `${p.date === today.date ? '今天' : ''}`
  if (label) return `今天 ${p.time}`
  const dayMs = 86_400_000
  const diff = Math.round(
    (Date.parse(`${p.date}T00:00:00Z`) - Date.parse(`${today.date}T00:00:00Z`)) / dayMs,
  )
  if (diff === 1) return `明天 ${p.time}`
  return `${p.date.slice(5)} ${p.time}`
}

export function timeOf(ms: number, parts: PartsFn): string {
  return parts(ms).time
}

export function sanitizeTarget(o: Record<string, unknown>): ScheduleTarget {
  const t: ScheduleTarget = {}
  if (typeof o.uuid === 'string' && o.uuid) t.uuid = o.uuid
  if (typeof o.index === 'number' && Number.isInteger(o.index)) t.index = o.index
  return t
}

export function sanitizeTask(raw: unknown): SchedulerTask | null {
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  const id = typeof o.id === 'string' ? o.id : ''
  const nextAt = typeof o.nextAt === 'number' && Number.isFinite(o.nextAt) ? o.nextAt : null
  const action = ACTIONS.includes(o.action as ScheduleAction) ? (o.action as ScheduleAction) : null
  if (!id || nextAt === null || !action) return null
  const rawTarget =
    typeof o.target === 'object' && o.target !== null ? (o.target as Record<string, unknown>) : null
  return {
    id,
    nextAt,
    action,
    notebookKey: typeof o.notebookKey === 'string' ? o.notebookKey : '',
    // ownerPage 必须随任务一起回读：同一桶里混入别的页任务时，ownTask 才能拒绝。
    ...(typeof o.ownerPage === 'string' && o.ownerPage ? { ownerPage: o.ownerPage } : {}),
    sessionAtCreate: typeof o.sessionAtCreate === 'string' ? o.sessionAtCreate : '',
    ...(rawTarget ? { target: sanitizeTarget(rawTarget) } : {}),
    enabled: o.enabled !== false,
    createdAt: typeof o.createdAt === 'number' && Number.isFinite(o.createdAt) ? o.createdAt : 0,
  }
}

export function sanitizeOccurrence(raw: unknown): Occurrence | null {
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  const state = o.state
  if (
    state !== 'claimed' &&
    state !== 'waiting' &&
    state !== 'succeeded' &&
    state !== 'failed' &&
    state !== 'skipped'
  ) {
    return null
  }
  if (typeof o.by !== 'string' || typeof o.at !== 'number' || !Number.isFinite(o.at)) return null
  return {
    state,
    by: o.by,
    at: o.at,
    ...(typeof o.reason === 'string' && o.reason ? { reason: o.reason } : {}),
  }
}

export function eventOpName(e: SchedulerEvent): string {
  switch (e.kind) {
    case 'add':
      return 'schedule:add'
    case 'remove':
      return 'schedule:remove'
    case 'enable':
      return 'schedule:enable'
    case 'claim':
      return 'schedule:claim'
    case 'retry':
      return 'schedule:retry'
    case 'run':
      return e.ok === false ? 'schedule:run:fail' : 'schedule:run:ok'
    case 'skip':
      return 'schedule:skip'
    case 'drop':
      return 'schedule:drop'
  }
}

/** 调度事件的一行人话 detail（id/动作/到点时刻/原因）。 */
export function eventDetail(e: SchedulerEvent): string {
  const d = new Date(e.task.nextAt)
  const clock = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const parts = [`id=${e.task.id}`, `action=${e.task.action}`, `at=${clock}`]
  if (e.reason) parts.push(`reason=${e.reason}`)
  return parts.join(' ')
}

/** 创建一个调度器。**不自动 start**：boot/测试决定何时轮询。 */
