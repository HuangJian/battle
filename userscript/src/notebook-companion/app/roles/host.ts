/**
 * host.ts — Kaggle 外层页角色：iframe attach / 桥 / frame 状态采纳 + 共享接线。
 *
 * 面板/调度/会话全部走 `role/*` 的单份接线；本文件只留连接方式与站点会话适配器。
 */
import type { Runtime } from '../../../runtime'
import { applyPageAutoSave, loadStopPpo, type BncConfig } from '../../config'
import {
  createTabTitleSync,
  KaggleSessionAdapter,
  parseKaggleNotebookKey,
  parseKaggleSession,
} from '../../sites/kaggle'
import { installAutoContinue } from '../auto-continue'
import {
  createHostBridge,
  type BridgeMessage,
  type BridgeWindow,
  type HostBridge,
  type HostBridgeHooks,
} from '../bridge'
import { createLifecycle } from '../lifecycle'
import { pageTag, writerTag } from '../identity'
import { mountQuotaBanner } from '../../ui/quota-banner'
import type { Panel } from '../../ui/panel'
import { wireConsole, type RoleConsole } from '../role/console'
import { reportHubNote } from '../role/hub-notify'
import type { PortReply, RolePorts } from '../role/ports'
import { wireSchedule } from '../role/schedule'
import { wireSession } from '../role/session'

/** host 侧：监听自己的 window，但**定向发给 iframe.contentWindow**。 */
function hostBridgeWindow(win: Window): BridgeWindow {
  return {
    addEventListener: (_type, fn) =>
      win.addEventListener('message', (e: MessageEvent) => {
        fn({ data: e.data, origin: e.origin, source: e.source, self: win, parent: win.parent })
      }),
    postMessage: (target, msg, origin) => (target as Window | null)?.postMessage(msg, origin),
  }
}

export type HostBridgeFactory = (win: BridgeWindow, hooks: HostBridgeHooks) => HostBridge

export interface HostRoleOptions {
  /** 测试注入假桥（缺省 `createHostBridge`）；不需要真帧即可验证接线。 */
  bridgeFactory?: HostBridgeFactory
}

const normalizeBridge = (r: {
  ok: boolean
  value?: unknown
  reason?: string
  retry?: boolean
}): PortReply => ({
  ok: r.ok,
  ...(r.value !== undefined ? { value: r.value } : {}),
  ...(r.reason !== undefined ? { reason: r.reason } : {}),
  ...(r.retry ? { retry: true } : {}),
})

export function startHost(
  doc: Document,
  win: Window,
  href: string,
  config: BncConfig,
  runtime: Runtime,
  log: (msg: string) => void,
  options: HostRoleOptions = {},
): () => void {
  const lc = createLifecycle(win)
  const session = parseKaggleSession(href)
  const sessionAdapter = new KaggleSessionAdapter(doc, href)
  const notebookKey = parseKaggleNotebookKey(href)
  // 标题只钉 notebook 名（状态不进标题）：Kaggle 写死通用文案，多开分不出哪个是哪个。
  const titleName = createTabTitleSync(doc, () => {
    try {
      return doc.location.href || href
    } catch {
      return href
    }
  })
  const page = pageTag(win)
  applyPageAutoSave(runtime, page, config)
  const writer = writerTag(win, 'host')

  /** frame 回报的会话键（含页面标签）：多开页签时必须用**这一页**的，不能拿外层 URL 猜。 */
  let frameSession = ''
  let ready = false
  let offlineDetected = false
  const logKey = (): string => `notebook:${frameSession || session}`
  const refs: { ctx: RoleConsole | null; bridge: HostBridge | null } = {
    ctx: null,
    bridge: null,
  }
  const ctxOf = (): RoleConsole => {
    if (!refs.ctx) throw new Error('console 未就绪')
    return refs.ctx
  }
  const bridgeOf = (): HostBridge => {
    if (!refs.bridge) throw new Error('bridge 未就绪')
    return refs.bridge
  }

  const ports: RolePorts = {
    role: 'host',
    site: 'kaggle',
    doc,
    win,
    runtime,
    config,
    page,
    writer,
    log,
    logKey,
    opSession: () => (frameSession || session).slice(0, 64),
    identity: () => ({ notebookKey, session: frameSession, page }),
    bootDetail: () =>
      `kaggle host notebook=${notebookKey || '∅'} session=${session || '∅'} page=${page}`,
    openLog: () => {
      ctxOf().op('log:open', logKey())
      win.open(`${config.dashboardBase}/log/${encodeURIComponent(logKey())}`, '_blank', 'noopener')
    },
    sendCommand: async (name, args) => normalizeBridge(await bridgeOf().send(name, args)),
    runScheduled: async (task) => {
      if (!ready) return { ok: false, retry: true, reason: '笔记本未连接（等待 iframe）' }
      const name =
        task.action === 'interrupt'
          ? 'interrupt'
          : task.action === 'run-all'
            ? 'runAllCells'
            : 'runCell'
      const r = await bridgeOf().send(
        name,
        task.action === 'run-cell' ? (task.target ?? {}) : undefined,
      )
      return r.ok
        ? { ok: true }
        : { ok: false, reason: r.reason ?? 'bridge 无应答', ...(r.retry ? { retry: true } : {}) }
    },
    stopSession: async () => {
      if (ready) {
        const f = await bridgeOf().send('flush')
        if (!f.ok) {
          log(`停会话前未能保存：${f.reason ?? '未排空'}`)
          ctxOf().op('stop:flush:fail', f.reason ?? '未排空')
        }
      }
      const r = await sessionAdapter.stopSession()
      // 适配器只在自己看到 Stopped 时才 ok ⇒ 这一下是明确的中止，favicon 立刻上 ⛔。
      if (r.ok) ctxOf().favicon.markStopped()
      return r
    },
    setMarks: (marks) => {
      if (!ready) return
      void bridgeOf().send('setScheduleMarks', { marks })
    },
    markState: () => sessionAdapter.markState(),
    offlineDetected: () => offlineDetected,
    reportHubSync: (view) => {
      ctxOf().op('hub:sync', view.text)
      ctxOf().panel.setHubSync(view.text, view.tone)
    },
    applyAutoSave: async (enabled, intervalSec) => {
      bridgeOf().setAutoSave({ enabled, intervalSec })
      return normalizeBridge(await bridgeOf().send('setAutoSave', { enabled, intervalSec }))
    },
    autoSaveFailureMessage: (reason) =>
      `自动保存已写入配置，但当前帧未连上（${reason ?? '无应答'}）`,
    afterPanel: (panel: Panel) => {
      panel.setSession(logKey())
      panel.setStopPpoVisible(offlineDetected)
    },
    tickExtra: () => titleName(),
  }

  const ctx = wireConsole(ports)
  refs.ctx = ctx
  const adoptSession = (m: BridgeMessage): void => {
    if (!m.session || m.session === frameSession) return
    frameSession = m.session
    ctx.panel.setSession(logKey())
  }

  const bridgeFactory = options.bridgeFactory ?? createHostBridge
  const bridge = bridgeFactory(hostBridgeWindow(win), {
    timeoutMs: Math.max(5000, config.claimSettleMs + 4000),
    onReady: (m) => {
      ready = true
      adoptSession(m)
      log(
        `bridge ready（nonce=${m.nonce ?? '∅'} notebook=${m.notebook === true} session=${frameSession || '∅'}）`,
      )
      ctx.op('bridge:ready', `notebook=${m.notebook === true} session=${frameSession || '∅'}`)
      ctx.panel.setStatus(m.notebook ? '已连接（笔记本就绪）' : '已连接（等待笔记本）', 'ok')
      ctx.syncMarks()
    },
    onStatus: (m) => {
      adoptSession(m)
      ctx.syncMarks()
      log(`bridge status（notebook=${m.notebook === true}）`)
      ctx.op('bridge:status', `notebook=${m.notebook === true} session=${frameSession || '∅'}`)
      if (m.notebook === true) {
        ready = true
        ctx.panel.setStatus('已连接（笔记本就绪）', 'ok')
      } else {
        ctx.panel.setStatus('已连接（等待笔记本）', 'warn')
      }
    },
    onNote: (m) => {
      // frame 每秒报「有没有 code cell 在执行」：只动 favicon，不写 op（心跳会刷屏）。
      if (m.name === 'status:cells') {
        ctx.favicon.setRunning(m.value === '1')
        return
      }
      if (m.name === 'offline:detected') {
        offlineDetected = true
        ctx.panel.setStopPpoVisible(true)
        const detail =
          `notebook=${notebookKey || '∅'} ${typeof m.value === 'string' ? m.value : ''}`.trim()
        ctx.op('offline:detected', detail)
        return
      }
      if (m.name === 'offline:watch-diag') {
        const detail =
          `notebook=${notebookKey || '∅'} ${typeof m.value === 'string' ? m.value : ''}`.trim()
        ctx.op('offline:watch-diag', detail)
        return
      }
      if (m.name === 'offline:cell-start') {
        const stopOthers = loadStopPpo(runtime, page, false)
        const detail =
          `notebook=${notebookKey || '∅'} ${typeof m.value === 'string' ? m.value : ''} ` +
          `stopOthers=${stopOthers ? 1 : 0}`
        ctx.op('offline:cell-start', detail.trim())
        void ctx.ops.flush()
        ctx.panel.setStatus(
          stopOthers ? '离线训练已开始（已上报：停其它 PPO）' : '离线训练已开始（已上报）',
          'ok',
        )
        return
      }
      if (m.name !== 'hub:sync') return
      reportHubNote(ports, m)
    },
    onError: (reason) => {
      ready = false
      // 桥断了就收不到 cell 心跳：先撤掉 🔥，重新 attach 后帧会补报（含 5s 心跳）。
      ctx.favicon.setRunning(false)
      log(`bridge: ${reason}`)
      ctx.op('bridge:error', reason)
    },
  })
  refs.bridge = bridge
  // frame 的 iframe URL 是 jupyter-proxy（解析不出 owner/slug）：把外层 notebook 身份送过去，
  // 让日志键用 notebook 名，而不是 kaggle-unknown-edit。
  bridge.setSessionBase(session)
  bridge.setAutoSave({
    enabled: config.autoSaveEnabled,
    intervalSec: config.autoSaveIntervalSec,
  })

  // 本周配额横幅：Quota 文本只在 Kaggle 外层页可见，且会话起来后才渲染出数值。
  // 轮询兜底（2s），位置经 GM 记忆。装面板后一起挂；卸载时一起撤。
  const quotaBanner = mountQuotaBanner(doc, runtime, win)

  // Kaggle 的「是否仍需编辑 / 配额超限」弹窗会卡住训练页：自动点白名单里的继续键
  const autoContinue = installAutoContinue(doc, {
    onConfirm: (label) => log(`[auto] 已点击「${label}」（Kaggle 弹窗）`),
  })

  wireSchedule(ports, ctx)
  wireSession(ports, ctx, lc)

  // 外层 iframe 可能在 open shadow root 里（探针同款 deepQuery）；只查 light DOM 会漏。
  const findFrame = (): HTMLIFrameElement | null => {
    const sel = 'iframe[src*="jupyter-proxy.kaggle.net"]'
    const direct = doc.querySelector(sel)
    if (direct) return direct as HTMLIFrameElement
    const stack: ParentNode[] = [doc]
    while (stack.length > 0) {
      const root = stack.pop()!
      for (const el of root.querySelectorAll('*')) {
        if (!el.shadowRoot) continue
        const hit = el.shadowRoot.querySelector(sel)
        if (hit) return hit as HTMLIFrameElement
        stack.push(el.shadowRoot)
      }
    }
    return null
  }

  let current: HTMLIFrameElement | null = null
  const attach = (): void => {
    const frame = findFrame()
    if (!frame) return
    let origin = 'https://kkb-production.jupyter-proxy.kaggle.net'
    try {
      origin = new URL(frame.src).origin
    } catch {
      /* 相对/空 src：保留默认 */
    }
    if (frame !== current) {
      current = frame
      ready = false
      ctx.favicon.setRunning(false) // 新帧要重新回报执行态（旧帧的 🔥 不能留着）
      lc.listen(frame, 'load', () => {
        ready = false
        ctx.favicon.setRunning(false)
        log('iframe load → 重新 attach')
        if (frame.contentWindow) bridge.attach(origin, frame.contentWindow)
      })
    }
    if (!ready && frame.contentWindow) bridge.attach(origin, frame.contentWindow)
  }
  attach()
  // iframe 出现/更换是常事（换 run 会重建）；1s 轮询只在未就绪时真的发 attach。
  lc.every(1000, attach)

  return () => {
    lc.dispose()
    autoContinue.dispose()
    quotaBanner.destroy()
    ctx.favicon.destroy()
    ctx.stopCmd?.stop()
    ctx.sched?.stop()
    bridge.destroy()
    ctx.panel.destroy()
    ctx.op('dispose')
    ctx.ops.stop()
  }
}
