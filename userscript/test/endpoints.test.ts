import { describe, expect, it } from 'bun:test'
import { API, apiUrl } from '../src/notebook-companion/app/endpoints'

/**
 * endpoints.ts 是 dashboard 路径的唯一来源。这里钉两件事：
 *   ① 路径字符串本身（与 dashboard/src/server 的路由一致，改名必须改这里并同步测试）；
 *   ② 拼接口径：base 原样拼、query 按传入顺序、encodeURIComponent（与旧手写逐字节一致）。
 */
describe('endpoints：dashboard 路径唯一来源', () => {
  it('5 个端点的路径逐字节固定', () => {
    expect(API).toEqual({
      notebookLog: '/api/notebookLog',
      notebookOp: '/api/notebookOp',
      notebookCmds: '/api/notebookCmds',
      hubQueue: '/api/hubQueue',
      notebookHub: '/api/notebookHub',
    })
  })

  it('apiUrl：base 原样拼，不补斜杠、不重复前缀', () => {
    expect(apiUrl('http://127.0.0.1:8900', API.notebookOp)).toBe(
      'http://127.0.0.1:8900/api/notebookOp',
    )
  })

  it('apiUrl：query 按传入顺序 + encodeURIComponent（空格是 %20，不是 +）', () => {
    expect(
      apiUrl('http://127.0.0.1:8900', API.notebookCmds, {
        site: 'kaggle',
        session: 'kaggle-a b#c',
      }),
    ).toBe('http://127.0.0.1:8900/api/notebookCmds?site=kaggle&session=kaggle-a%20b%23c')
  })
})
