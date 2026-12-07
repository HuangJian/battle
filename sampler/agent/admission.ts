/**
 * 准入接线（W4 收尾）：把 `Admission` 的「排队/立即 busy」翻成 HTTP 响应。
 *
 * 纯策略仍在 `admission-queue.ts`；这里只做日志与 `Retry-After`，入口不再持有闭包。
 */
import type { Admission } from '../admission-queue'
import { jsonResponse } from './http'

export interface AdmitOptions {
  admission: Pick<Admission, 'acquire' | 'active' | 'waiting' | 'counters'>
  workers: number
  log: (line: string) => void
}

/** 排一个槽；返回 Response = 没排到（调用方直接 return），null = 排到了（结束必须 release）。 */
export function createAdmit(
  opts: AdmitOptions,
): (signal?: AbortSignal) => Promise<Response | null> {
  return async (signal) => {
    const t0 = Date.now()
    if ((await opts.admission.acquire(signal)) === 'admitted') return null
    if (Date.now() - t0 >= 1000)
      opts.log(
        `[sampler-agent] admission busy after ${Date.now() - t0}ms ` +
          `(active=${opts.admission.active()}/${opts.workers}, waiting=${opts.admission.waiting()}, ` +
          `timedOut=${opts.admission.counters().timedOut})`,
      )
    return jsonResponse({ error: 'busy' }, 503, { 'Retry-After': '5' })
  }
}
