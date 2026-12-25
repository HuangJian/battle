import { describe, expect, it } from 'bun:test'
import { dashboardFetch, DASHBOARD_HEADER } from '../src/notebook-companion/app/dashboard'
import { API } from '../src/notebook-companion/app/endpoints'
import type { GmRequest, GmResponse } from '../src/runtime'

/**
 * dashboard.ts 是页面 → dashboard 的唯一 HTTP 出口：入口头（缺头 403）、JSON body、
 * 超时、状态分类、JSON 解析口径都在这里。这些用例直接钉「发出去的请求」与「回来的分类」，
 * 不经过任何模块的源码文本。
 */
interface Seen {
  req: GmRequest
}

function stubRuntime(response: Partial<GmResponse> | Error): {
  runtime: { gmRequest: (r: GmRequest) => Promise<GmResponse> }
  seen: Seen[]
} {
  const seen: Seen[] = []
  return {
    seen,
    runtime: {
      gmRequest: async (req) => {
        seen.push({ req })
        if (response instanceof Error) throw response
        return {
          status: 200,
          statusText: 'OK',
          responseText: '{}',
          responseHeaders: '',
          ...response,
        }
      },
    },
  }
}

const BASE = 'http://127.0.0.1:8900'

describe('dashboardFetch：唯一 HTTP 出口', () => {
  it('POST 带 body：入口头 + Content-Type + JSON 字符串 + 超时逐字段正确', async () => {
    const { runtime, seen } = stubRuntime({ status: 200, responseText: '{"ok":true}' })
    const r = await dashboardFetch(runtime, BASE, {
      path: API.notebookOp,
      body: { op: 'boot' },
      timeout: 5000,
    })
    expect(seen).toHaveLength(1)
    const req = seen[0]!.req
    expect(req.method).toBe('POST')
    expect(req.url).toBe(`${BASE}/api/notebookOp`)
    expect(req.headers).toEqual({
      [DASHBOARD_HEADER]: '1',
      'Content-Type': 'application/json',
    })
    expect(req.data).toBe('{"op":"boot"}')
    expect(req.timeout).toBe(5000)
    expect(r.ok).toBe(true)
    expect(r.json).toEqual({ ok: true })
  })

  it('GET 无 body：不带 Content-Type / data；query 按传入顺序编码', async () => {
    const { runtime, seen } = stubRuntime({ status: 200 })
    await dashboardFetch(runtime, BASE, {
      path: API.notebookCmds,
      query: { site: 'kaggle', session: 'kaggle-a b' },
      timeout: 5000,
    })
    const req = seen[0]!.req
    expect(req.method).toBe('GET')
    expect(req.url).toBe(`${BASE}/api/notebookCmds?site=kaggle&session=kaggle-a%20b`)
    expect(req.headers).toEqual({ [DASHBOARD_HEADER]: '1' })
    expect(req.data).toBeUndefined()
  })

  it('状态分类：2xx 算 ok，403（缺入口头被拒）与 500 都不算', async () => {
    for (const [status, ok] of [
      [200, true],
      [204, true],
      [299, true],
      [403, false],
      [500, false],
    ] as const) {
      const { runtime } = stubRuntime({ status })
      const r = await dashboardFetch(runtime, BASE, { path: API.hubQueue })
      expect(r.ok).toBe(ok)
      expect(r.status).toBe(status)
    }
  })

  it('JSON 口径：坏 JSON ⇒ undefined；字面量 null ⇒ null（调用方能区分）', async () => {
    const bad = stubRuntime({ responseText: 'not json' })
    expect((await dashboardFetch(bad.runtime, BASE, { path: API.hubQueue })).json).toBeUndefined()

    const nil = stubRuntime({ responseText: 'null' })
    expect((await dashboardFetch(nil.runtime, BASE, { path: API.hubQueue })).json).toBeNull()
  })

  it('网络错误/超时照旧抛（各调用方自己决定回退还是带原因）', async () => {
    const { runtime } = stubRuntime(new Error('GM_xmlhttpRequest timeout'))
    let err: unknown = null
    try {
      await dashboardFetch(runtime, BASE, { path: API.hubQueue })
    } catch (e) {
      err = e
    }
    expect(String(err)).toContain('timeout')
  })
})
