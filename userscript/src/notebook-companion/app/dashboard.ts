/**
 * dashboard.ts — 页面 → dashboard 的唯一 HTTP 出口。
 *
 * 为什么要有：dashboard 的每个入口都要求 `X-Notebook-Companion: 1`（跨源网页发不出这个头 ⇒
 * 天然挡掉别的站点），缺头直接 403（`dashboard/src/server/server.ts`）。此前这条头在 5 个模块里
 * 手抄，新增调用点漏一次就变成「点了按钮但日志里什么都没有」；超时/JSON 解析也各写一遍。
 *
 * 口径（与旧调用点逐字节一致）：
 *   · 头**总是**带我们的头；`body` 存在时再带 `Content-Type: application/json`（GET 不带）；
 *   · `timeout` 由调用方给（各端点既有值不同：搬运 8s、其余 5s、hub 两类各自常量）；
 *   · 网络错误/超时**照旧抛**（调用方对「取不到」的处理不同：有的回退、有的带原因）；
 *   · `json` 解析失败给 `undefined`（≠ `null` 载荷），调用方能区分「不是 JSON」与「载荷无效」。
 */
import type { Runtime } from '../../runtime'
import { apiUrl, type ApiPath } from './endpoints'

/** dashboard 的入口头（缺它 = 403）。只在 `dashboardFetch` 里出现一份。 */
export const DASHBOARD_HEADER = 'X-Notebook-Companion'
export const DASHBOARD_HEADER_VALUE = '1'

export interface DashboardRequest {
  /** 缺省：有 `body` ⇒ POST，否则 GET。 */
  method?: 'GET' | 'POST'
  path: ApiPath
  /** 按传入顺序编码（见 `apiUrl`）。 */
  query?: Record<string, string>
  /** JSON body：自动 stringify（调用方不再自己拼请求体）。 */
  body?: unknown
  /** 额外头（目前只有调用方零散覆盖的场景，默认不用）。 */
  headers?: Record<string, string>
  /** 毫秒；缺省交给 GM（不另设默认，避免悄悄改变旧行为）。 */
  timeout?: number
}

export interface DashboardResponse {
  /** 2xx。 */
  ok: boolean
  status: number
  /** 原始响应文本（协议实现方自己解析时用）。 */
  text: string
  /** 解析后的 JSON；`undefined` = 响应体不是 JSON。 */
  json: unknown
}

export async function dashboardFetch(
  runtime: Pick<Runtime, 'gmRequest'>,
  base: string,
  req: DashboardRequest,
): Promise<DashboardResponse> {
  const hasBody = req.body !== undefined
  const res = await runtime.gmRequest({
    method: req.method ?? (hasBody ? 'POST' : 'GET'),
    url: apiUrl(base, req.path, req.query),
    headers: {
      [DASHBOARD_HEADER]: DASHBOARD_HEADER_VALUE,
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      ...req.headers,
    },
    ...(hasBody ? { data: JSON.stringify(req.body) } : {}),
    ...(req.timeout === undefined ? {} : { timeout: req.timeout }),
  })
  let json: unknown
  try {
    json = JSON.parse(res.responseText) as unknown
  } catch {
    json = undefined
  }
  return {
    ok: res.status >= 200 && res.status < 300,
    status: res.status,
    text: res.responseText,
    json,
  }
}
