/**
 * 长驻 worker stdout 协议（W3-4）：一次 chunk 多行 / 半行 / READY / OK / ERR。
 * 不 spawn 进程；直接驱动真实 `consumePersistLines`。
 */
import { describe, expect, it } from 'bun:test'
import { consumePersistLines, type PoolWorker } from '../agent/persist-runtime'

type LineState = Pick<PoolWorker, 'buf' | 'ready' | 'readyWait'>

function state(): LineState {
  return { buf: '', ready: false, readyWait: null }
}

describe('consumePersistLines', () => {
  it('一次 chunk 多行：READY + OK；半行留到下一次', () => {
    const w = state()
    const settled: { outcome: string; msg: string }[] = []
    let readyWaited = 0
    w.readyWait = (ok) => {
      readyWaited++
      expect(ok).toBe(true)
    }
    consumePersistLines(w, '__SERVE_READY__\n__SERVE_OK__\n__SERVE', (outcome, msg) =>
      settled.push({ outcome, msg }),
    )
    expect(w.ready).toBe(true)
    expect(w.buf).toBe('__SERVE')
    expect(readyWaited).toBe(1)
    expect(settled).toEqual([{ outcome: 'ok', msg: '' }])

    // 续上半行：拼成 ERR，错误文本去空白；worker 仍健康（taskErr）
    consumePersistLines(w, '_ERR__  boom  \n', (outcome, msg) => settled.push({ outcome, msg }))
    expect(w.buf).toBe('')
    expect(settled.at(-1)).toEqual({ outcome: 'taskErr', msg: 'boom' })
  })

  it('空错误文本回退 "worker error"；不带换行的 chunk 不结算', () => {
    const w = state()
    const settled: string[] = []
    consumePersistLines(w, '__SERVE_OK__', (outcome) => settled.push(outcome))
    expect(w.buf).toBe('__SERVE_OK__')
    expect(settled).toEqual([])
    consumePersistLines(w, '\n__SERVE_ERR__\n', (outcome, msg) => settled.push(`${outcome}:${msg}`))
    expect(settled).toEqual(['ok:', 'taskErr:worker error'])
  })
})
