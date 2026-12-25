/**
 * kit.ts — 角色接线的行为测试夹具：假时钟 + 假端口 + 假 GM（只记录，不联网）。
 *
 * 两角色共用同一份 `role/*` 接线；这里直接给 `wireConsole/wireSchedule/wireSession` 喂
 * 可控端口，钉住节奏、op 序列与命令出口，不再对 `boot.ts` 做源码文本断言。
 */
import { loadDom, type DomHandle } from '../../happydom'
import { createRuntime } from '../../src/runtime'
import { sanitizeConfig, type BncConfig } from '../../src/notebook-companion/config'
import {
  createLifecycle,
  type Lifecycle,
  type TimerHost,
} from '../../src/notebook-companion/app/lifecycle'
import { wireConsole, type RoleConsole } from '../../src/notebook-companion/app/role/console'
import { wireSchedule } from '../../src/notebook-companion/app/role/schedule'
import { wireSession } from '../../src/notebook-companion/app/role/session'
import type {
  PortReply,
  RolePorts,
  ScheduleMark,
  StopResult,
} from '../../src/notebook-companion/app/role/ports'
import type { HubSyncView } from '../../src/notebook-companion/app/hub-sync'
import type { SchedulerTask } from '../../src/notebook-companion/app/scheduler'
import type { SessionState } from '../../src/notebook-companion/ui/favicon'

export const changeEvent = (dom: DomHandle): Event =>
  new (dom as unknown as { Event: new (t: string) => Event }).Event('change')

export const tickAsync = async (): Promise<void> => {
  await new Promise((r) => setTimeout(r, 0))
  await new Promise((r) => setTimeout(r, 0))
}

export interface FakeClock {
  host: TimerHost
  advance(ms: number): void
  now: number
}

/** 假时钟：首拍在 ms 之后、不自动推进；`advance` 按到期顺序逐拍触发。 */
export function createFakeClock(): FakeClock {
  let id = 1
  let now = 0
  interface Timer {
    id: number
    at: number
    ms: number
    fn: () => void
    once: boolean
    live: boolean
  }
  const timers = new Map<number, Timer>()
  const add = (fn: () => void, ms: number, once: boolean): number => {
    const t: Timer = { id: id++, at: now + ms, ms, fn, once, live: true }
    timers.set(t.id, t)
    return t.id
  }
  const host: TimerHost = {
    setInterval: (fn, ms = 0) => add(fn, ms, false),
    clearInterval: (tid) => {
      if (tid !== undefined) timers.delete(tid)
    },
    setTimeout: (fn, ms = 0) => add(fn, ms, true),
    clearTimeout: (tid) => {
      if (tid !== undefined) timers.delete(tid)
    },
  }
  const advance = (ms: number): void => {
    const target = now + ms
    for (;;) {
      let next: Timer | null = null
      for (const t of timers.values()) {
        if (t.live && t.at <= target && (next === null || t.at < next.at)) next = t
      }
      if (next === null) break
      now = next.at
      if (next.once) timers.delete(next.id)
      else next.at = now + next.ms
      const t = next
      t.fn()
    }
    now = target
  }
  return {
    host,
    advance,
    get now() {
      return now
    },
  }
}

export interface WiringCalls {
  commands: string[]
  marks: ScheduleMark[][]
  hub: Array<{ view: HubSyncView; detail?: string }>
  autoSave: Array<{ enabled: boolean; intervalSec: number }>
  scheduled: SchedulerTask[]
  stops: number
  ticks: number
}

export interface WiringOptions {
  role?: 'host' | 'single'
  config?: Partial<BncConfig>
  clock?: FakeClock
  runScheduled?: (task: SchedulerTask) => Promise<StopResult> | StopResult
  stopSession?: () => Promise<StopResult> | StopResult
  applyAutoSave?: (enabled: boolean, intervalSec: number) => Promise<PortReply> | PortReply
  sendCommand?: (name: string, args?: unknown) => Promise<PortReply> | PortReply
}

export function createWiring(options: WiringOptions = {}) {
  const role = options.role ?? 'host'
  const clock = options.clock ?? createFakeClock()
  const dom: DomHandle = loadDom('<html><head></head><body></body></html>', 'https://example.test/')
  const doc = dom.document
  const win = doc.defaultView as unknown as Window
  const config = { ...sanitizeConfig({}), claimSettleMs: 0, ...options.config }
  const stored = new Map<string, unknown>()
  const requests: Array<{ method: string; url: string; data?: string }> = []
  const ops: Array<{ op: string; detail?: string }> = []
  const logs: string[] = []
  const gm = {
    GM_xmlhttpRequest: (d: {
      method?: string
      url: string
      data?: string
      onload?: (r: unknown) => void
    }) => {
      requests.push({ method: d.method ?? 'GET', url: d.url, ...(d.data ? { data: d.data } : {}) })
      if (d.url.includes('/api/notebookOp') && typeof d.data === 'string') {
        try {
          const entry = JSON.parse(d.data) as { op?: unknown; detail?: unknown }
          if (typeof entry.op === 'string') {
            ops.push({
              op: entry.op,
              ...(typeof entry.detail === 'string' ? { detail: entry.detail } : {}),
            })
          }
        } catch {
          /* 非 JSON body 不是 op 行 */
        }
      }
      const body = d.url.includes('/api/notebookCmds')
        ? { ok: true, cmds: [] }
        : d.url.includes('/api/hubQueue')
          ? { ok: true, pending: 0, inflight: 0, pendingUnheld: 0, heldLive: 0 }
          : { ok: true, epoch: 1 }
      queueMicrotask(() =>
        d.onload?.({
          status: 200,
          statusText: 'OK',
          responseText: JSON.stringify(body),
          responseHeaders: '',
        }),
      )
    },
    GM_getValue: (k: string, fb: unknown) => (stored.has(k) ? stored.get(k) : fb),
    GM_setValue: (k: string, v: unknown) => stored.set(k, v),
    GM_deleteValue: (k: string) => stored.delete(k),
    GM_registerMenuCommand: () => {},
    GM_setClipboard: () => {},
  }
  const runtime = createRuntime(gm as unknown as Record<string, unknown>)
  if (!runtime) throw new Error('runtime 创建失败')

  const calls: WiringCalls = {
    commands: [],
    marks: [],
    hub: [],
    autoSave: [],
    scheduled: [],
    stops: 0,
    ticks: 0,
  }
  const state = { mark: 'idle' as SessionState, offline: false }
  const page = 'p1'
  const identity = { notebookKey: 'owner/notebook', session: 'sess-1', page }
  const ports: RolePorts = {
    role,
    site: role === 'host' ? 'kaggle' : 'colab',
    doc: doc as unknown as Document,
    win,
    runtime,
    config,
    page,
    writer: `${role}-writer`,
    log: (msg) => logs.push(msg),
    logKey: () => 'notebook:sess-1',
    opSession: () => 'sess-1',
    identity: () => ({ ...identity }),
    bootDetail: () => `${role} boot detail`,
    openLog: () => {},
    sendCommand: async (name, args) => {
      calls.commands.push(name)
      if (options.sendCommand) return options.sendCommand(name, args)
      return name === 'captureTarget'
        ? { ok: true, value: { uuid: 'u-1', index: 2 } }
        : { ok: true }
    },
    runScheduled: async (task) => {
      calls.scheduled.push(task)
      return options.runScheduled ? options.runScheduled(task) : { ok: true }
    },
    stopSession: async () => {
      calls.stops += 1
      return options.stopSession ? options.stopSession() : { ok: true, detail: 'stopped' }
    },
    setMarks: (marks) => {
      calls.marks.push(marks)
    },
    markState: () => state.mark,
    offlineDetected: () => state.offline,
    reportHubSync: (view, detail) => {
      calls.hub.push({ view, ...(detail !== undefined ? { detail } : {}) })
    },
    applyAutoSave: async (enabled, intervalSec) => {
      calls.autoSave.push({ enabled, intervalSec })
      return options.applyAutoSave ? options.applyAutoSave(enabled, intervalSec) : { ok: true }
    },
    autoSaveFailureMessage: (reason) => `${role} 未生效（${reason ?? '无应答'}）`,
    afterPanel: (panel) => {
      panel.setSession('notebook:sess-1')
      panel.setStopPpoVisible(state.offline)
    },
    tickExtra: () => {
      calls.ticks += 1
    },
  }

  const lc: Lifecycle = createLifecycle(clock.host)
  const ctx: RoleConsole = wireConsole(ports)
  wireSchedule(ports, ctx)
  wireSession(ports, ctx, lc)

  const flushOps = async (): Promise<void> => {
    await ctx.ops.flush()
    await tickAsync()
  }
  const shadow = (): ShadowRoot => {
    const host = doc.querySelector('[id^="bnc-panel-"]') as HTMLElement | null
    if (!host?.shadowRoot) throw new Error('面板未挂载')
    return host.shadowRoot
  }
  const cleanup = (): void => {
    ctx.sched?.stop()
    ctx.stopCmd?.stop()
    ctx.ops.stop()
    lc.dispose()
    dom.close()
  }
  return {
    role,
    dom,
    doc,
    win,
    runtime,
    config,
    clock,
    ports,
    ctx,
    lc,
    calls,
    ops,
    logs,
    requests,
    stored,
    state,
    flushOps,
    shadow,
    cleanup,
  }
}
