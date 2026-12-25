/**
 * console.ts — 单份面板接线（plan W2-1）：op 日志 + favicon + 10 个面板按钮 + 执行历史 + 状态栏。
 *
 * 两角色共用同一份；角色差异只经 `RolePorts` 取（命令出口、自动保存下发、初始状态文案）。
 * `sched` / `idleStop` / `stopCmd` 与 schedule/session 子接线共享同一个可变上下文，避免
 * panel 回调与调度器之间的循环依赖散落各角色。
 */
import { createFaviconReporter, type FaviconReporter } from '../../ui/favicon'
import {
  mountPanel,
  PANEL_POS_KEY,
  readPanelPosition,
  type Panel,
  type PanelHistoryRow,
} from '../../ui/panel'
import { loadIdleStop, loadStopPpo, saveAutoSave, saveIdleStop, saveStopPpo } from '../../config'
import type { IdleStop } from '../idle-stop'
import type { StopCmdPoller } from '../stop-cmd'
import { createOpLog, type OpLog } from '../op-log'
import {
  eventDetail,
  eventOpName,
  historyText,
  type ScheduleAction,
  type ScheduleTarget,
  type Scheduler,
  type SchedulerEvent,
  type SchedulerTask,
} from '../scheduler'
import type { RolePorts } from './ports'

export interface RoleConsole {
  readonly ops: OpLog
  readonly op: (name: string, detail?: string) => void
  readonly opEvent: (e: SchedulerEvent) => void
  readonly favicon: FaviconReporter
  panel: Panel
  readonly history: PanelHistoryRow[]
  recordHistory(
    task: SchedulerTask,
    result: { ok: boolean; reason?: string; detail?: string },
  ): void
  sched: Scheduler | null
  idleStop: IdleStop | null
  stopCmd: StopCmdPoller | null
  syncMarks(): void
  hasScheduledTasks(): boolean
  belongsHere(task: SchedulerTask): boolean
}

const HISTORY_MAX = 5

export function wireConsole(ports: RolePorts): RoleConsole {
  const { doc, runtime, config } = ports
  const ops = createOpLog({
    runtime,
    dashboardBase: config.dashboardBase,
    site: ports.site,
    session: () => ports.opSession(),
    page: ports.page,
    writer: ports.writer,
  })
  const op = (name: string, detail?: string): void => ops.log(name, detail)
  const opEvent = (e: SchedulerEvent): void => op(eventOpName(e), eventDetail(e))

  const favicon = createFaviconReporter(doc)
  favicon.refresh()
  favicon.observeSession(ports.markState())
  op('boot', ports.bootDetail())

  const history: PanelHistoryRow[] = []
  const ctx: RoleConsole = {
    ops,
    op,
    opEvent,
    favicon,
    panel: null as unknown as Panel,
    history,
    recordHistory(task, result) {
      const d = new Date()
      const pad2 = (n: number): string => String(n).padStart(2, '0')
      history.unshift({
        at: `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`,
        text: historyText(task.action, result),
        ok: result.ok,
        ...(result.reason ? { reason: result.reason } : {}),
      })
      if (history.length > HISTORY_MAX) history.length = HISTORY_MAX
      ctx.panel?.setHistory(history)
    },
    sched: null,
    idleStop: null,
    stopCmd: null,
    syncMarks: () => {},
    hasScheduledTasks: () => false,
    belongsHere: () => false,
  }

  /** 面板按钮的唯一出口：一条命令 = 一条操作日志（成败与原因都留）。 */
  const run = async (name: string): Promise<void> => {
    const r = await ports.sendCommand(name)
    op(`cmd:${name}`, r.ok ? 'ok' : (r.reason ?? '失败'))
    if (!r.ok) {
      ctx.panel.setStatus(`${name} ✗ ${r.reason ?? '失败'}`, 'error')
      return
    }
    // 字符串 value 是适配器的 detail（实际滚到的容器等），打到状态栏便于定位
    const detail = typeof r.value === 'string' ? ` ${r.value}` : ''
    ctx.panel.setStatus(`${name} ✓${detail}`, 'ok')
  }

  ctx.panel = mountPanel(
    doc,
    {
      saveAndClear: () => run('saveAndClear'),
      flush: () => run('flush'),
      collapseAll: () => run('collapseAll'),
      expandAll: () => run('expandAll'),
      collapseCurrent: () => run('collapseCurrent'),
      expandCurrent: () => run('expandCurrent'),
      scrollTop: () => run('scrollTop'),
      scrollBottom: () => run('scrollBottom'),
      openLog: () => ports.openLog(),
      jumpConfig: () => run('jumpConfig'),
    },
    {
      position: readPanelPosition(runtime),
      onMove: (position) => runtime.setValue(PANEL_POS_KEY, position),
      autoSave: {
        enabled: config.autoSaveEnabled,
        intervalMin: Math.max(1, Math.round(config.autoSaveIntervalSec / 60)),
      },
      onAutoSaveChange: async (value) => {
        const intervalSec = Math.min(24 * 3600, Math.max(60, Math.round(value.intervalMin * 60)))
        config.autoSaveEnabled = value.enabled
        config.autoSaveIntervalSec = intervalSec
        saveAutoSave(runtime, ports.page, {
          enabled: config.autoSaveEnabled,
          intervalSec: config.autoSaveIntervalSec,
        })
        const r = await ports.applyAutoSave(config.autoSaveEnabled, intervalSec)
        op(
          'autosave',
          `${value.enabled ? 'on' : 'off'} ${Math.round(value.intervalMin)}min ${r.ok ? 'ok' : (r.reason ?? 'fail')}`,
        )
        return r.ok ? null : ports.autoSaveFailureMessage(r.reason)
      },
      stopPpo: loadStopPpo(runtime, ports.page, false),
      onStopPpoChange: (enabled) => {
        saveStopPpo(runtime, ports.page, enabled)
        op('stopPpo', enabled ? 'on' : 'off')
        return null
      },
      // 全局开关（不按页）：停的是这台机器的会话，两个角色都读同一个键。
      idleStop: loadIdleStop(runtime, false),
      onIdleStopChange: (enabled) => {
        saveIdleStop(runtime, enabled)
        op('idleStop:switch', enabled ? 'on' : 'off')
        ctx.idleStop?.reset()
        return null
      },
      onScheduleAdd: async (input) => {
        op('schedule:add:request', `${input.action} ${input.at}`)
        if (!ctx.sched) {
          op('schedule:add:reject', '调度未就绪')
          return '调度未就绪'
        }
        let target: ScheduleTarget | undefined
        if (input.action === 'run-cell') {
          const cap = await ports.sendCommand('captureTarget')
          if (!cap.ok) {
            const reason = `运行 cell 需要先在笔记本里选中一段代码（${cap.reason ?? '没有目标'}）`
            op('schedule:add:reject', reason)
            return reason
          }
          const v = cap.value as ScheduleTarget | undefined
          if (!v || (v.uuid === undefined && v.index === undefined)) {
            op('schedule:add:reject', '没拿到目标 cell 的位置')
            return '没拿到目标 cell 的位置'
          }
          target = v
        }
        const r = ctx.sched.add({
          at: input.at,
          action: input.action as ScheduleAction,
          ...(target ? { target } : {}),
        })
        if (!r.ok) op('schedule:add:reject', r.reason)
        return r.ok ? null : r.reason
      },
      onScheduleRemove: (id) => ctx.sched?.remove(id),
      onScheduleToggle: (id, enabled) => ctx.sched?.setEnabled(id, enabled),
    },
  )
  ports.afterPanel(ctx.panel)
  return ctx
}
