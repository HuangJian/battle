/**
 * endpoints.ts — dashboard 端点路径的**唯一来源**（与 dashboard/src/server 的路由对齐；
 * 跨项目不 import，各自实现 —— 与 `protocol.ts` 同一条纪律）。
 *
 * 为什么集中：5 个模块各自拼 `${base}/api/...`，改名/加前缀要全仓找；拼错只会得到 404/403，
 * 在页面上表现为「没有日志」，很难查。路径只在这里出现，其余模块只认 `ApiPath` 类型。
 */

export const API = {
  /** 搬运（BCv2 chunk；有状态协议，一个 writer 一段）。 */
  notebookLog: '/api/notebookLog',
  /** 操作日志（append-only 的 `.ops.jsonl`；面板按钮 / 命令 / 调度事件）。 */
  notebookOp: '/api/notebookOp',
  /** 下行命令（别的页开始离线训练后，让本页停会话）。 */
  notebookCmds: '/api/notebookCmds',
  /** 空闲停会话的判据（hub 队列四个计数）。 */
  hubQueue: '/api/hubQueue',
  /** 页首 `CFG['hub_url']` 同步：读当前 cloudflared 隧道 URL。 */
  notebookHub: '/api/notebookHub',
} as const

export type ApiPath = (typeof API)[keyof typeof API]

/**
 * 拼 URL：`base` 原样拼（配置层已校验回环，且**不补斜杠** —— 保持既有字节）；
 * query 按传入顺序编码（与手写 `encodeURIComponent` 逐字节一致）。
 */
export function apiUrl(base: string, path: ApiPath, query?: Record<string, string>): string {
  if (!query) return `${base}${path}`
  const pairs: string[] = []
  for (const key of Object.keys(query)) {
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(query[key]!)}`)
  }
  return `${base}${path}?${pairs.join('&')}`
}
