/**
 * HTTP 路由（W4-1）：鉴权 → `switch (url.pathname)` → route 函数。
 *
 * 纪律：
 *  - 认证先于分派（`/v1/ping` 与 `/v1/status` 同鉴权；旧公开池页已随 W4-4 删除）。
 *  - 方法不匹配仍回 404（不改 405）：旧 trainer 依赖「路径对了、方法错了 = 未找到」。
 *  - 不建 `method+path` 字符串 map：switch 不分配模板串，与旧 if-chain 同为 O(1)。
 */
import { timingSafeEqual } from 'node:crypto'
import { jsonResponse } from './http'

/** 已鉴权路由：URL 已由 router 解析一次，避免每个 handler 再 `new URL`。 */
export type RouteHandler = (req: Request, url: URL) => Promise<Response> | Response

export interface AgentRoutes {
  task: RouteHandler
  result: RouteHandler
  weights: RouteHandler
  control: RouteHandler
  status: RouteHandler
  /** ad-hoc 作业 + dev 代码快照（`/v1/bundle`、`/v1/code`、`/v1/job*`）。 */
  jobs: RouteHandler
}

export interface RouterOptions {
  authKey: () => string
  onRejected: () => void
  routes: AgentRoutes
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

export function createRouter(opts: RouterOptions): (req: Request) => Promise<Response> {
  return async (req) => {
    const auth = req.headers.get('authorization') ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    if (!token || !safeEqual(token, opts.authKey()))
      return jsonResponse({ error: 'unauthorized' }, 401)

    const url = new URL(req.url)
    switch (url.pathname) {
      case '/v1/task':
        return opts.routes.task(req, url)
      case '/v1/result':
        return opts.routes.result(req, url)
      case '/v1/weights':
      case '/v1/weights/cached':
        return opts.routes.weights(req, url)
      case '/v1/cancel':
      case '/v1/update':
      case '/v1/restart':
        return opts.routes.control(req, url)
      case '/v1/status':
      case '/v1/ping':
        return opts.routes.status(req, url)
      case '/v1/bundle':
      case '/v1/code':
      case '/v1/job':
      case '/v1/job/task':
      case '/v1/job/result':
        return opts.routes.jobs(req, url)
      default:
        // `/v1/job/:id` 走前缀（jobId 是路径参数，不能进 switch）。
        if (url.pathname.startsWith('/v1/job/')) return opts.routes.jobs(req, url)
        return jsonResponse({ error: 'not found' }, 404)
    }
  }
}
