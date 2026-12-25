/** bridge/message.ts — 桥消息类型、判定与共享常量（原样搬运）。 */
export type BridgeKind = 'attach' | 'ready' | 'status' | 'note' | 'cmd' | 'result'

export interface BridgeMessage {
  __bnc: 1
  kind: BridgeKind
  nonce?: string
  id?: string
  name?: string
  args?: unknown
  ok?: boolean
  value?: unknown
  reason?: string
  /** 此刻不成立但稍后可能成立（调度器保留任务再试）。 */
  retry?: boolean
  href?: string
  notebook?: boolean
  /** frame 实际写入的日志会话键（含页面标签）；host 用它做「打开日志」链接。 */
  session?: string
  /** host 侧已知的日志会话基（attach 下发）：frame 的 iframe URL 解析不出 notebook。 */
  sessionBase?: string
  /** host 的本页自动保存设置（attach 下发）：frame 在启动循环前应用。 */
  autoSave?: { enabled: boolean; intervalSec: number }
}

export interface BridgeEvent {
  data: unknown
  origin: string
  source: unknown
  /** 当前窗口自身（用来判定 `e.source === parent`）。 */
  self?: unknown
  parent?: unknown
}

export interface BridgeWindow {
  addEventListener(type: 'message', fn: (e: BridgeEvent) => void): void
  /** `window.parent`（frame 侧回发目标；host 侧不用）。 */
  readonly parent?: unknown
  /** 向 `target` 定向发送：host 传 `iframe.contentWindow`，frame 传 `parent`。 */
  postMessage(target: unknown, msg: unknown, origin: string): void
}

export function isBridgeMessage(data: unknown): data is BridgeMessage {
  if (typeof data !== 'object' || data === null) return false
  const o = data as Record<string, unknown>
  return o.__bnc === 1 && typeof o.kind === 'string'
}

/** host origin 白名单（attach/ready 两个方向都用同一份）。 */
export const KAGGLE_HOST_ORIGINS = ['https://www.kaggle.com', 'https://kaggle.com']

export function randomNonce(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (c?.randomUUID) return c.randomUUID().slice(0, 8)
  return Math.random().toString(36).slice(2, 10)
}
