/** bridge/host.ts — host 侧：定向 nonce 握手、发命令、收 ready/status/note（原样搬运）。 */
import {
  isBridgeMessage,
  randomNonce,
  type BridgeEvent,
  type BridgeMessage,
  type BridgeWindow,
} from './message'

export interface HostBridgeHooks {
  timeoutMs?: number
  onReady?: (msg: BridgeMessage) => void
  onStatus?: (msg: BridgeMessage) => void
  /** frame 主动上报的一次性通知（如 `hub:sync` 的结果）；不是命令回执。 */
  onNote?: (msg: BridgeMessage) => void
  onError?: (reason: string) => void
}

export interface HostBridge {
  readonly nonce: string
  /** `target` 必须是 iframe 的 `contentWindow`（`window.postMessage` 只发给自己，不发子帧）。 */
  attach(origin: string, target: unknown, nonce?: string): void
  /** 外层 URL 推出的 notebook 会话基：随 attach 下发，frame 用它替换自己猜出的 unknown。 */
  setSessionBase(base: string): void
  /** 本页自动保存设置：随 attach 下发（下一次 attach 也带上最新值）。 */
  setAutoSave(settings: { enabled: boolean; intervalSec: number }): void
  send(
    name: string,
    args?: unknown,
  ): Promise<{ ok: boolean; value?: unknown; reason?: string; retry?: boolean }>
  destroy(): void
}

/** host 侧：attach → ready/status → cmd/result。`self` 只用于日志，不做匹配。 */
export function createHostBridge(win: BridgeWindow, hooks: HostBridgeHooks = {}): HostBridge {
  let nonce = ''
  let frameTarget: unknown = null
  let sessionBase = ''
  let autoSave: { enabled: boolean; intervalSec: number } | null = null
  const pending = new Map<
    string,
    {
      resolve: (r: { ok: boolean; value?: unknown; reason?: string; retry?: boolean }) => void
      timer: number
    }
  >()
  const timeoutMs = hooks.timeoutMs ?? 5000

  const listener = (e: BridgeEvent): void => {
    if (!isBridgeMessage(e.data)) return
    const m = e.data
    if (m.kind === 'ready' || m.kind === 'status' || m.kind === 'note' || m.kind === 'result') {
      if (!m.nonce || m.nonce !== nonce) {
        hooks.onError?.(`nonce 不符（拿到 ${m.nonce ?? '∅'}）`)
        return
      }
    }
    if (m.kind === 'ready') {
      hooks.onReady?.(m)
      return
    }
    if (m.kind === 'status') {
      hooks.onStatus?.(m)
      return
    }
    if (m.kind === 'note') {
      hooks.onNote?.(m)
      return
    }
    if (m.kind !== 'result' || !m.id) return
    const p = pending.get(m.id)
    if (!p) return
    clearTimeout(p.timer)
    pending.delete(m.id)
    p.resolve({
      ok: m.ok === true,
      ...(m.value === undefined ? {} : { value: m.value }),
      ...(m.reason ? { reason: m.reason } : {}),
      ...(m.retry === true ? { retry: true } : {}),
    })
  }
  win.addEventListener('message', listener)

  return {
    get nonce() {
      return nonce
    },
    attach(origin: string, target: unknown, next = randomNonce()) {
      frameTarget = target
      nonce = next
      win.postMessage(
        target,
        {
          __bnc: 1,
          kind: 'attach',
          nonce,
          ...(sessionBase ? { sessionBase } : {}),
          ...(autoSave ? { autoSave } : {}),
        } satisfies BridgeMessage,
        origin,
      )
    },
    setSessionBase(base: string) {
      sessionBase = base
    },
    setAutoSave(settings) {
      autoSave = { enabled: settings.enabled, intervalSec: settings.intervalSec }
    },
    send(name: string, args?: unknown) {
      if (frameTarget === null) {
        return Promise.resolve({
          ok: false,
          retry: true,
          reason: `cmd ${name} 尚未 attach（没有 frame 目标）`,
        })
      }
      const target = frameTarget
      const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          resolve({ ok: false, retry: true, reason: `cmd ${name} 超时（${timeoutMs}ms）` })
        }, timeoutMs) as unknown as number
        pending.set(id, { resolve, timer })
        win.postMessage(
          target,
          { __bnc: 1, kind: 'cmd', nonce, id, name, args } satisfies BridgeMessage,
          '*',
        )
      })
    },
    destroy() {
      for (const [, p] of pending) clearTimeout(p.timer)
      pending.clear()
    },
  }
}
