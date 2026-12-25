/**
 * single.ts — 同文档站点角色（Colab / AI Studio / 魔搭）：本地适配器 + loop + 共享接线。
 *
 * 不建桥：面板按钮与调度动作直接走 `runFrameCommand`；其余接线全部走 `role/*` 单份模块。
 */
import type { Runtime } from '../../../runtime'
import { applyPageAutoSave, autoSaveKeyFor, loadStopPpo, type BncConfig } from '../../config'
import { singleSite } from '../../selectors'
import type { FrameAdapter, SessionAdapter } from '../../sites/types'
import {
  AistudioAdapter,
  AistudioSessionAdapter,
  parseAistudioNotebookKey,
} from '../../sites/aistudio'
import { ColabAdapter, ColabSessionAdapter, parseColabNotebookKey } from '../../sites/colab'
import {
  ModelscopeAdapter,
  ModelscopeSessionAdapter,
  parseModelscopeNotebookKey,
  parseModelscopeSession,
} from '../../sites/modelscope'
import { cellsExecuting, runFrameCommand, type CommandDeps, type CommandReply } from '../commands'
import { HUB_SYNC_INTERVAL_MS, startHubUrlSync } from '../hub-sync'
import { createLifecycle } from '../lifecycle'
import { pageTag, writerTag } from '../identity'
import { createOfflineWatch } from '../offline-watch'
import { createShipLoop } from '../ship-loop'
import type { Panel } from '../../ui/panel'
import { wireConsole, type RoleConsole } from '../role/console'
import { reportHubResult } from '../role/hub-notify'
import type { RolePorts, StopResult } from '../role/ports'
import { wireSchedule } from '../role/schedule'
import { wireSession } from '../role/session'

export function startSingle(
  doc: Document,
  win: Window,
  href: string,
  config: BncConfig,
  runtime: Runtime,
  log: (msg: string) => void,
): () => void {
  const lc = createLifecycle(win)
  const site = singleSite(href) ?? 'colab'
  const adapter: FrameAdapter =
    site === 'aistudio'
      ? new AistudioAdapter(doc)
      : site === 'modelscope'
        ? new ModelscopeAdapter(doc)
        : new ColabAdapter(doc)
  const sessionAdapter: SessionAdapter =
    site === 'aistudio'
      ? new AistudioSessionAdapter(doc, href)
      : site === 'modelscope'
        ? new ModelscopeSessionAdapter(doc)
        : new ColabSessionAdapter(doc, href)
  /** 魔搭的 notebook 名不在 URL 里，只能从工作台标签读；warm 起来之前是空串（见下面的补读）。 */
  let notebookKey =
    site === 'aistudio'
      ? parseAistudioNotebookKey(href)
      : site === 'modelscope'
        ? parseModelscopeNotebookKey(doc)
        : parseColabNotebookKey(href)
  /** 本页标签：日志键、任务表分桶、归属阀共用同一个值。 */
  const page = pageTag(win)
  applyPageAutoSave(runtime, page, config)
  const writer = writerTag(win, site)
  const loop = createShipLoop({
    doc,
    href,
    referrer: doc.referrer,
    config,
    runtime,
    adapter,
    site,
    pageTag: page,
    writer,
    onError: (message) => log(`ship: ${message}`),
  })

  const refs: { ctx: RoleConsole | null } = { ctx: null }
  const ctxOf = (): RoleConsole => {
    if (!refs.ctx) throw new Error('console 未就绪')
    return refs.ctx
  }
  let offlineDetected = false

  const openLog = (): void => {
    ctx.op('log:open', `notebook:${loop.session}`)
    win.open(
      `${config.dashboardBase}/log/${encodeURIComponent(`notebook:${loop.session}`)}`,
      '_blank',
      'noopener',
    )
  }
  const openConfig = (): void => {
    ctx.op('config:copy')
    runtime.setClipboard(JSON.stringify(config, null, 2))
    log(`配置已复制到剪贴板（自动保存按页存 ${autoSaveKeyFor(page)}；其余在 bnc:config）`)
  }
  const deps: CommandDeps = {
    loop,
    adapter,
    session: sessionAdapter,
    openLog,
    openConfig,
    configMarkers: config.configMarkers,
  }

  /** 命令分发：Kaggle 那边跨帧 postMessage，这里同一文档直接调（失败带原因，不静默）。 */
  const send = async (name: string, args?: unknown): Promise<CommandReply> => {
    try {
      return await runFrameCommand(deps, name, args)
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) }
    }
  }

  const toCmd = (r: CommandReply): StopResult =>
    r.ok
      ? { ok: true, ...(typeof r.value === 'string' ? { detail: r.value } : {}) }
      : { ok: false, reason: r.reason ?? '失败', ...(r.retry ? { retry: true } : {}) }

  const ports: RolePorts = {
    role: 'single',
    site,
    doc,
    win,
    runtime,
    config,
    page,
    writer,
    log,
    logKey: () => `notebook:${loop.session}`,
    opSession: () => loop.session.slice(0, 64),
    identity: () => ({ notebookKey, session: loop.session, page }),
    bootDetail: () =>
      `${site} single notebook=${notebookKey || '∅'} session=${loop.session} page=${page}`,
    openLog,
    sendCommand: (name, args) => send(name, args),
    runScheduled: async (task) => {
      const name =
        task.action === 'interrupt'
          ? 'interrupt'
          : task.action === 'run-all'
            ? 'runAllCells'
            : 'runCell'
      return toCmd(await send(name, task.action === 'run-cell' ? (task.target ?? {}) : undefined))
    },
    stopSession: async () => {
      const r = toCmd(await send('stopSession'))
      if (r.ok) ctxOf().favicon.markStopped()
      return r
    },
    setMarks: (marks) => {
      adapter.setScheduledMarks(marks)
    },
    markState: () => sessionAdapter.markState(),
    offlineDetected: () => offlineDetected,
    reportHubSync: (view, opDetail) => {
      ctxOf().op('hub:sync', opDetail ?? view.text)
      ctxOf().panel.setHubSync(view.text, view.tone)
    },
    applyAutoSave: async (enabled, intervalSec) => send('setAutoSave', { enabled, intervalSec }),
    autoSaveFailureMessage: (reason) =>
      `自动保存已写入配置，但当前页未生效（${reason ?? '无应答'}）`,
    afterPanel: (panel: Panel) => {
      panel.setSession(`notebook:${loop.session}`)
      panel.setStatus(
        adapter.ready ? '已连接（笔记本就绪）' : '已连接（等待笔记本）',
        adapter.ready ? 'ok' : 'warn',
      )
      if (site === 'modelscope') {
        // 输出在跨域 webview 里：面板一上来就说清楚，不能让人以为「保存日志」在正常工作。
        panel.setStatus('已连接（魔搭 Web IDE：cell 输出在跨域 webview，保存日志不可用）', 'warn')
      }
      panel.setStopPpoVisible(offlineDetected)
    },
    tickExtra: (favicon) => favicon.setRunning(cellsExecuting(adapter)),
  }

  const ctx = wireConsole(ports)
  refs.ctx = ctx

  // 页首同步 CFG['hub_url']（与 Kaggle 帧同一条路径；single 页没有桥，结果进操作日志）。
  const hubSync = config.enabled
    ? startHubUrlSync({
        runtime,
        dashboardBase: config.dashboardBase,
        adapter,
        markers: config.configMarkers,
        intervalMs: HUB_SYNC_INTERVAL_MS,
        log: (msg) => log(`hub: ${msg}`),
        onResult: (r) => reportHubResult(ports, r),
      })
    : null

  // 魔搭的 notebook 身份在 URL 里没有（帧地址只有 `?t=&lang=`），只能等工作台把标签渲染出来；
  // 读到就换日志键/任务桶，最多等 30s（换键 = 换一份日志，与 host 的 attach 同口径）。
  let stopIdentity: (() => void) | null = null
  if (site === 'modelscope' && !notebookKey) {
    const deadline = Date.now() + 30_000
    stopIdentity = lc.every(1000, () => {
      const key = parseModelscopeNotebookKey(doc)
      if (!key) {
        if (Date.now() < deadline) return
        stopIdentity?.()
        stopIdentity = null
        return
      }
      notebookKey = key
      loop.setSessionBase(parseModelscopeSession(doc))
      ctx.panel.setSession(`notebook:${loop.session}`)
      ctx.op('identity', `notebook=${key} session=${loop.session}`)
      stopIdentity?.()
      stopIdentity = null
    })
  }

  // 离线训练页（battle.offline.ipynb）：训练 cell 从排队转真正执行时上报一次。
  // 与 host 同一通道（`/api/notebookOp`）；Colab/AI Studio 没有桥，直接落本页日志。
  const offline = config.enabled
    ? createOfflineWatch({
        snapshot: () => ({
          cells: adapter.cells(),
          sourceText: (cell) => adapter.sourceText(cell),
          executing: (cell) => adapter.cellExecuting(cell),
          outputText: (cell) => adapter.outputText(cell),
          kernelStatus: adapter.kernelStatus(),
        }),
      })
    : null
  let offlineNoted = false
  // 诊断一行（与帧内那条同口径）：判据卡住时把读数留在 op 日志里。
  let offlineDiagSent = false
  if (offline !== null)
    lc.every(1000, () => {
      const start = offline.poll()
      const hit = offline.detected()
      const diag = offline.diag()
      if (diag.execPolls === 0) offlineDiagSent = false
      if (hit && !offlineNoted) {
        offlineNoted = true
        offlineDetected = true
        ctx.panel.setStopPpoVisible(true)
        ctx.op(
          'offline:detected',
          `cell=${hit.index} id=${hit.id} kernel=${diag.kernel} outLen=${diag.outLen}`,
        )
      }
      if (start) {
        const stopOthers = loadStopPpo(runtime, page, false)
        const detail =
          `cell=${start.cell.index} id=${start.cell.id} waited=${start.waitedMs}ms ` +
          `evidence=${start.evidence} stopOthers=${stopOthers ? 1 : 0} ` +
          `kernel=${diag.kernel} outLen=${diag.outLen}`
        ctx.op('offline:cell-start', detail)
        void ctx.ops.flush()
        ctx.panel.setStatus(
          stopOthers ? '离线训练已开始（已上报：停其它 PPO）' : '离线训练已开始（已上报）',
          'ok',
        )
        return
      }
      if (!offlineDiagSent && diag.execPolls >= 5) {
        offlineDiagSent = true
        const diagLine =
          `cell=${hit ? hit.index : '-'} execPolls=${diag.execPolls} kernel=${diag.kernel} ` +
          `outLen=${diag.outLen} others=${diag.others} waited=${diag.waitedMs}ms phase=${diag.phase}`
        ctx.op('offline:watch-diag', diagLine)
      }
    })

  wireSchedule(ports, ctx)
  wireSession(ports, ctx, lc)

  // 自动清空的「近 10s 有交互」闸：捕获阶段，不改页面行为。
  const touch = (): void => loop.lastInteractionAt(Date.now())
  const EVENTS = ['keydown', 'pointerdown', 'wheel', 'scroll'] as const
  for (const ev of EVENTS) lc.listen(win, ev, touch, { capture: true, passive: true })

  runtime.registerMenuCommand('Notebook: 保存并清空', () => {
    void loop.saveAndClear().then((r) => {
      ctx.op('menu:saveAndClear', r.ok ? `${r.bytes}B` : (r.reason ?? '保存未完成'))
      log(r.ok ? `已保存并清空（${r.bytes}B）` : `未清空：${r.reason ?? '保存未完成'}`)
    })
  })
  runtime.registerMenuCommand('Notebook: 打开日志', openLog)
  runtime.registerMenuCommand('Notebook: 复制配置', openConfig)

  loop.start()
  ctx.syncMarks()
  log(`single 启动（session=notebook:${loop.session} ready=${adapter.ready ? 'yes' : 'waiting'}）`)

  return () => {
    lc.dispose()
    ctx.favicon.destroy()
    ctx.stopCmd?.stop()
    hubSync?.cancel()
    ctx.sched?.stop()
    loop.stop()
    ctx.panel.destroy()
    ctx.op('dispose')
    ctx.ops.stop()
  }
}
