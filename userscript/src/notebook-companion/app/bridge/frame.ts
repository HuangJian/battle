/** bridge/frame.ts — frame 侧：attach 回 ready、note 上报、命令分发（原样搬运）。 */
import {
  KAGGLE_HOST_ORIGINS,
  isBridgeMessage,
  type BridgeEvent,
  type BridgeMessage,
  type BridgeWindow,
} from './message'

export interface FrameBridgeHooks {
  /** 允许的 host origin（attach 只认这些）。 */
  hostOrigins?: string[]
  handle: (
    name: string,
    args: unknown,
  ) => Promise<{ ok: boolean; value?: unknown; reason?: string; retry?: boolean }>
  /** ready 里的 `notebook`：宿主据此判断「frame 里真的出现笔记本了」。 */
  isReady?: () => boolean
  /** ready/status 里回报本页的会话键（多开页签时 host 必须拿到**这一页**的，不是自己猜的）。 */
  session?: () => string
  /** ready 后等笔记本渲染的轮询间隔（默认 500ms；测试可调小）。 */
  statusPollMs?: number
  onAttach?: (msg: BridgeMessage) => void
  onError?: (reason: string) => void
}

export interface FrameNotePayload {
  ok?: boolean
  /** 文本细节（如 `updated <url>`）；`reason` 只用于失败。 */
  value?: string
  reason?: string
}

export interface FrameBridge {
  readonly nonce: string
  /** frame → host 的通知；attach 之前调用先排队，attach 后补发（不丢加载期的结果）。 */
  note(name: string, payload?: FrameNotePayload): void
  destroy(): void
}

/** frame 侧：只认 parent + 白名单 origin 的 attach；每个 cmd 带当前 nonce。 */
export function createFrameBridge(win: BridgeWindow, hooks: FrameBridgeHooks): FrameBridge {
  const origins = hooks.hostOrigins ?? KAGGLE_HOST_ORIGINS
  let nonce = ''
  let hostOrigin = ''
  let statusTimer: ReturnType<typeof setInterval> | null = null
  const pendingNotes: Array<{ name: string; payload: FrameNotePayload }> = []

  const postNote = (n: { name: string; payload: FrameNotePayload }): void => {
    win.postMessage(
      win.parent,
      {
        __bnc: 1,
        kind: 'note',
        nonce,
        name: n.name,
        ...(n.payload.ok === undefined ? {} : { ok: n.payload.ok }),
        ...(n.payload.value ? { value: n.payload.value } : {}),
        ...(n.payload.reason ? { reason: n.payload.reason } : {}),
      } satisfies BridgeMessage,
      hostOrigin,
    )
  }

  const stopStatus = (): void => {
    if (statusTimer !== null) clearInterval(statusTimer)
    statusTimer = null
  }

  /** attach 时 notebook 还没渲染 ⇒ 等它出现后补一条 status（探针同款时序）。 */
  const watchReady = (): void => {
    stopStatus()
    if (hooks.isReady?.() ?? false) return
    const started = Date.now()
    statusTimer = setInterval(() => {
      if (hooks.isReady?.() ?? false) {
        const session = hooks.session?.()
        win.postMessage(
          win.parent,
          {
            __bnc: 1,
            kind: 'status',
            nonce,
            notebook: true,
            href: safeHref(),
            ...(session ? { session } : {}),
          },
          hostOrigin,
        )
        stopStatus()
      } else if (Date.now() - started > 30_000) {
        stopStatus()
      }
    }, hooks.statusPollMs ?? 500)
  }

  const listener = (e: BridgeEvent): void => {
    if (!isBridgeMessage(e.data)) return
    const m = e.data
    if (e.self !== undefined && e.self === e.parent) {
      hooks.onError?.('frame 顶层打开（不在 iframe 里）')
      return
    }
    if (e.source !== undefined && e.parent !== undefined && e.source !== e.parent) {
      hooks.onError?.('拒绝非 parent 的消息')
      return
    }
    if (!origins.includes(e.origin)) {
      hooks.onError?.(`拒绝 origin=${e.origin}`)
      return
    }
    if (m.kind === 'attach') {
      if (!m.nonce) return
      nonce = m.nonce
      hostOrigin = e.origin
      hooks.onAttach?.(m)
      const session = hooks.session?.()
      win.postMessage(
        win.parent,
        {
          __bnc: 1,
          kind: 'ready',
          nonce,
          href: safeHref(),
          notebook: hooks.isReady?.() ?? false,
          ...(session ? { session } : {}),
        },
        hostOrigin,
      )
      for (const n of pendingNotes.splice(0)) postNote(n)
      watchReady()
      return
    }
    if (m.kind !== 'cmd' || !m.id) return
    if (!m.nonce || m.nonce !== nonce) {
      hooks.onError?.('拒绝非当前 nonce 的 cmd')
      return
    }
    void hooks
      .handle(m.name ?? '', m.args)
      .then((r) =>
        win.postMessage(
          win.parent,
          { __bnc: 1, kind: 'result', nonce, id: m.id, ...r },
          hostOrigin,
        ),
      )
      .catch((err: unknown) =>
        win.postMessage(
          win.parent,
          {
            __bnc: 1,
            kind: 'result',
            nonce,
            id: m.id,
            ok: false,
            reason: err instanceof Error ? err.message : String(err),
          },
          hostOrigin,
        ),
      )
  }
  win.addEventListener('message', listener)
  return {
    get nonce() {
      return nonce
    },
    note(name: string, payload: FrameNotePayload = {}) {
      if (!nonce || !hostOrigin) {
        pendingNotes.push({ name, payload })
        return
      }
      postNote({ name, payload })
    },
    destroy() {
      stopStatus()
      pendingNotes.length = 0
      /* 无 removeEventListener 的最小接口；页面卸载即回收 */
    },
  }
}

/** 日志用 URL：只到 origin + pathname（`?session=` JWT 绝不外泄）。 */
function safeHref(): string {
  try {
    return `${location.origin}${location.pathname}`
  } catch {
    return ''
  }
}
