import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadDom, type DomHandle } from '../../happydom'
import { createRuntime } from '../../src/runtime'
import { sanitizeConfig } from '../../src/notebook-companion/config'
import { startHost } from '../../src/notebook-companion/app/roles/host'
import type { HostBridge, HostBridgeHooks } from '../../src/notebook-companion/app/bridge'

/**
 * offline-wiring.test.ts — 离线训练上报接线（W2-4 行为版）。
 *
 * host 收到帧 note（offline:detected / watch-diag / cell-start）必须落 op 日志、
 * 打开 stopPpo 开关，并带本页 stopOthers；证据先 flush 再停会话。
 */
const KAGGLE_HREF = 'https://www.kaggle.com/code/example/rollout/edit'
const KAGGLE_OUTER = readFileSync(join(import.meta.dir, '../fixtures/kaggle-outer.html'), 'utf8')

interface OpLine {
  op: string
  detail?: string
}
interface GmCall {
  method: string
  url: string
  headers: Record<string, string>
  data?: string
}

function fakeScope(calls: GmCall[], ops: OpLine[]): Record<string, unknown> {
  const mem = new Map<string, unknown>()
  return {
    GM_xmlhttpRequest: (d: GmCall & { onload?: (r: unknown) => void }) => {
      calls.push({ method: d.method ?? 'GET', url: d.url, headers: d.headers, data: d.data })
      if (d.url.includes('/api/notebookOp') && typeof d.data === 'string') {
        try {
          const entry = JSON.parse(d.data) as { op?: unknown; detail?: unknown }
          if (typeof entry.op === 'string') {
            ops.push({
              op: entry.op,
              ...(typeof entry.detail === 'string' ? { detail: entry.detail } : {}),
            })
          }
        } catch {
          /* 非 JSON body 不是 op 行 */
        }
      }
      setTimeout(
        () =>
          d.onload?.({
            status: 200,
            statusText: 'OK',
            responseText: JSON.stringify({ ok: true, epoch: 1 }),
            responseHeaders: '',
          }),
        0,
      )
    },
    GM_getValue: (k: string, fb: unknown) => mem.get(k) ?? fb,
    GM_setValue: (k: string, v: unknown) => mem.set(k, v),
    GM_deleteValue: (k: string) => mem.delete(k),
    GM_registerMenuCommand: () => {},
    GM_setClipboard: () => {},
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const opened: DomHandle[] = []
afterEach(() => {
  for (const d of opened.splice(0)) d.close()
})

describe('离线训练上报：接线（行为）', () => {
  it('host：帧 note 落 op + 打开 stopPpo 开关并带 stopOthers=0', async () => {
    const calls: GmCall[] = []
    const ops: OpLine[] = []
    const dom = loadDom(KAGGLE_OUTER, KAGGLE_HREF)
    opened.push(dom)
    const doc = dom.document as unknown as Document
    const runtime = createRuntime(fakeScope(calls, ops))
    if (!runtime) throw new Error('runtime 创建失败')
    const config = { ...sanitizeConfig({}), disabled: false, claimSettleMs: 0 } as ReturnType<
      typeof sanitizeConfig
    >
    const holder: { hooks: HostBridgeHooks | null } = { hooks: null }
    const bridge: HostBridge = {
      nonce: 'n1',
      attach: () => {},
      setSessionBase: () => {},
      setAutoSave: () => {},
      send: async () => ({ ok: true }),
      destroy: () => {},
    }
    const dispose = startHost(
      doc,
      dom.document.defaultView as unknown as Window,
      KAGGLE_HREF,
      config,
      runtime,
      () => {},
      {
        bridgeFactory: (_w, h) => {
          holder.hooks = h
          return bridge
        },
      },
    )
    const hooks = holder.hooks
    if (!hooks) throw new Error('未取到桥 hooks')
    hooks.onNote?.({
      __bnc: 'note',
      name: 'offline:detected',
      value: 'cell=0 id=u kernel=busy outLen=0',
    } as never)
    const host = doc.querySelector('[id^="bnc-panel-"]') as unknown as HTMLElement | null
    if (!host?.shadowRoot) throw new Error('面板未挂载')
    const shadow = host.shadowRoot
    const ppoGroup = shadow.querySelector('[data-ppo-group]') as HTMLElement
    expect(ppoGroup.hidden).toBe(false)
    expect((shadow.querySelector('[data-ppo="enabled"]') as HTMLInputElement).checked).toBe(false)
    hooks.onNote?.({ __bnc: 'note', name: 'offline:watch-diag', value: 'execPolls=5' } as never)
    hooks.onNote?.({
      __bnc: 'note',
      name: 'offline:cell-start',
      value: 'cell=0 id=u waited=3ms evidence=out stopOthers=0 kernel=busy outLen=1',
    } as never)
    dispose()
    for (let i = 0; i < 20 && !ops.some((l) => l.op === 'offline:cell-start'); i++) await sleep(25)
    expect(ops.some((l) => l.op === 'offline:detected')).toBe(true)
    expect(
      ops.find((l) => l.op === 'offline:detected')?.detail?.includes('kernel=busy outLen=0'),
    ).toBe(true)
    expect(ops.find((l) => l.op === 'offline:watch-diag')?.detail).toContain(
      'notebook=example/rollout execPolls=5',
    )
    const start = ops.find((l) => l.op === 'offline:cell-start')?.detail ?? ''
    expect(start).toContain('notebook=example/rollout')
    expect(start).toContain('stopOthers=0')
  })
})
