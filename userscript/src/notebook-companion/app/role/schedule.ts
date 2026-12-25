/**
 * schedule.ts — 单份调度接线（plan W2-1）：任务表 + 归属阀 + 徽标下发 + 倒计时确认。
 *
 * 两角色共用同一份；全部差异经 `RolePorts`（identity / stopSession / runScheduled / setMarks）。
 */
import {
  actionLabel,
  countdownLabel,
  createScheduler,
  scheduleStatusText,
  taskBelongsTo,
  type SchedulerTask,
} from '../scheduler'
import type { RoleConsole } from './console'
import type { RolePorts } from './ports'

export function wireSchedule(ports: RolePorts, ctx: RoleConsole): void {
  const belongsHere = (task: SchedulerTask): boolean => {
    const ident = ports.identity()
    return taskBelongsTo(task, {
      notebookKey: ident.notebookKey,
      session: ident.session,
    })
  }

  /** 本页有启用的定时任务 ⇒ favicon 挂 ⏰（停用 / 跑完立刻撤）。 */
  const hasScheduledTasks = (): boolean =>
    (ctx.sched?.tasks() ?? []).some((t) => t.enabled && belongsHere(t))

  /**
   * 把定时任务 + 倒计时下发（host: 帧内；single: 本页 DOM）：
   * `run-cell` 挂目标 cell 的徽标，其余动作挂帧顶部悬浮徽标。
   */
  const syncMarks = (): void => {
    if (!ctx.sched) return
    const now = Date.now()
    const nextById = new Map(ctx.sched.rows().map((r) => [r.id, r.next]))
    const marks = ctx.sched
      .tasks()
      .filter(belongsHere)
      .map((t) => {
        const left = countdownLabel(t.nextAt, now, nextById.get(t.id) ?? '已定时')
        if (t.action === 'run-cell' && t.target) {
          return {
            id: t.id,
            label: left,
            ...(t.target.uuid ? { uuid: t.target.uuid } : {}),
            ...(t.target.index !== undefined ? { index: t.target.index } : {}),
          }
        }
        return { id: t.id, label: `${actionLabel(t.action)} · ${left}`, action: t.action }
      })
    ports.setMarks(marks)
  }

  ctx.syncMarks = syncMarks
  ctx.hasScheduledTasks = hasScheduledTasks
  ctx.belongsHere = belongsHere

  const sched = createScheduler({
    store: ports.runtime,
    writer: ports.writer,
    now: () => Date.now(),
    claimSettleMs: ports.config.claimSettleMs,
    runGraceMs: 10 * 60_000,
    stopGraceMs: ports.config.stopGraceMs,
    // page = 任务表分桶键（本页只看得见自己设的任务）。
    identity: () => ({ ...ports.identity() }),
    onEvent: ctx.opEvent,
    confirm: async (task, occurrence) => {
      const d = new Date(task.nextAt)
      const clock = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
      const text = `${actionLabel(task.action)}（${clock} · ${occurrence}）`
      // 后台页弹不出确认框：按创建时的预授权执行，但必须留一行证据
      if (ports.doc.hidden) {
        ports.log(`后台按预授权执行：${text}`)
        ctx.op('schedule:confirm:background', text)
        return true
      }
      return ctx.panel ? ctx.panel.countdown(`即将${text}`, 10) : true
    },
    run: async (task) => {
      let result
      if (task.action === 'stop-session') result = await ports.stopSession()
      else result = await ports.runScheduled(task)
      // 执行历史只留本页内存：刷新页面即清空（不写 GM 存储，跨页签不串）；
      // 可重试的「还没到时候」不进历史（否则每 20s 一行刷屏），最终结果才记。
      if (!result.retry) ctx.recordHistory(task, result)
      return result
    },
    onChange: () => {
      const rows = ctx.sched?.rows() ?? []
      ctx.panel.setSchedule(rows)
      // 增删/执行后状态栏跟着任务表改口：删空后不再留着「已添加定时：HH:MM」
      ctx.panel.setStatus(scheduleStatusText(rows.length), 'ok')
      ctx.favicon.setScheduled(hasScheduledTasks())
      syncMarks()
    },
  })
  ctx.sched = sched
  ctx.panel.setSchedule(sched.rows())
  sched.start()
  ctx.favicon.setScheduled(hasScheduledTasks())
}
