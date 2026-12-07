/**
 * 异步取包路由（W4-2）：`/v1/result` 200/202/500/404 一次性消费语义不变。
 */
import { pollAsyncResult, type AsyncPollState } from '../async-result'
import { jsonResponse } from '../http'
import type { RouteHandler } from '../router'

export function createResultRoute(state: AsyncPollState): RouteHandler {
  return (req, url) => {
    if (req.method !== 'GET') return jsonResponse({ error: 'not found' }, 404)
    return pollAsyncResult(url.searchParams, state)
  }
}
