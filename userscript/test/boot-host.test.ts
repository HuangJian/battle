import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadDom, type DomHandle } from '../happydom'
import { createRuntime } from '../src/runtime'
import { sanitizeConfig } from '../src/notebook-companion/config'
import { startHost } from '../src/notebook-companion/app/roles/host'
import type {
  BridgeWindow,
  HostBridge,
  HostBridgeHooks,
} from '../src/notebook-companion/app/bridge'

/**
 * boot-host.test.ts — Kaggle host 角色端到端接线（W2-2/W2-5）。
 *
 * 用 kaggle-outer 夹具 + 假 GM + 注入假桥，不碰真 iframe / 网络：
 *   · 面板挂载、日志键来自 frameSession、syncMarks 下发；
 *   · 切帧：新 iframe 重新 attach、旧帧 load 监听随 dispose 撤掉；
 *   · dispose 后无残留 lifecycle timer / 面板 / 桥。
 */
const KAGGLE_HREF = 'https://www.kaggle.com/code/example/rollout/edit'
const KAGGLE_OUTER = readFileSync(join(import.meta.dir, 'fixtures/kaggle-outer.html'), 'utf8')

interface GmCall {
  method: string
  url: string
  headers: Record<string, string>
  data?: string
}
interface OpLine {
  op: string
  detail?: string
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

function makeFrame(doc: Document, src: string) {
  const frame = doc.createElement('iframe')
  frame.setAttribute('src', src)
  const posted: unknown[] = []
  const fakeWindow = { postMessage: (msg: unknown) => posted.push(msg) }
  Object.defineProperty(frame, 'contentWindow', { value: fakeWindow, configurable: true })
  const listeners = new Map<string, number>()
  const origAdd = frame.addEventListener.bind(frame)
  const origRemove = frame.removeEventListener.bind(frame)
  frame.addEventListener = ((type: string, fn: EventListener, opts?: AddEventListenerOptions) => {
    listeners.set(type, (listeners.get(type) ?? 0) + 1)
    origAdd(type, fn, opts)
  }) as typeof frame.addEventListener
  frame.removeEventListener = ((type: string, fn: EventListener, opts?: EventListenerOptions) => {
    listeners.set(type, (listeners.get(type) ?? 0) - 1)
    origRemove(type, fn, opts)
  }) as typeof frame.removeEventListener
  doc.body.appendChild(frame)
  return { frame, posted, listeners }
}

describe('host 角色接线（假桥）', () => {
  it('面板 + 日志键 + syncMarks 下发 + 切帧重 attach + dispose 无残留', async () => {
    const calls: GmCall[] = []
    const ops: OpLine[] = []
    const dom = loadDom(KAGGLE_OUTER, KAGGLE_HREF)
    opened.push(dom)
    const doc = dom.document as unknown as Document
    const win = doc.defaultView as Window
    const runtime = createRuntime(fakeScope(calls, ops))
    if (!runtime) throw new Error('runtime 创建失败')
    const config = { ...sanitizeConfig({}), claimSettleMs: 0 } as ReturnType<typeof sanitizeConfig>

    // 可控假计时器：只登记 lifecycle 定时器，不让它们在测试里真的跑（同时能手动触发 attach 拍）。
    const timers = new Map<number, { fn: () => void; ms: number }>()
    let timerId = 1
    win.setInterval = ((fn: () => void, ms?: number) => {
      const id = timerId++
      timers.set(id, { fn, ms: ms ?? 0 })
      return id
    }) as typeof win.setInterval
    win.clearInterval = ((id?: number) => {
      if (id !== undefined) timers.delete(id)
    }) as typeof win.clearInterval

    // 夹具自带一个 jupyter-proxy iframe；用可控 contentWindow 替换。
    const existing = doc.querySelector('iframe[src*="jupyter-proxy.kaggle.net"]')
    if (existing) {
      Object.defineProperty(existing, 'contentWindow', {
        value: { postMessage: () => {} },
        configurable: true,
      })
    } else {
      makeFrame(doc, 'https://kkb-production.jupyter-proxy.kaggle.net/k/abc')
    }

    const sends: Array<{ name: string; args: unknown }> = []
    const attachCalls: Array<{ origin: string; target: unknown }> = []
    let destroyed = false
    const bridge: HostBridge = {
      nonce: 'n1',
      attach: (origin, target) => {
        attachCalls.push({ origin, target })
      },
      setSessionBase: () => {},
      setAutoSave: () => {},
      send: async (name, args) => {
        sends.push({ name, args })
        return { ok: true }
      },
      destroy: () => {
        destroyed = true
      },
    }
    const holder: { hooks: HostBridgeHooks | null } = { hooks: null }
    const dispose = startHost(doc, win, KAGGLE_HREF, config, runtime, () => {}, {
      bridgeFactory: (_w: BridgeWindow, h: HostBridgeHooks) => {
        holder.hooks = h
        return bridge
      },
    })
    const hooks = holder.hooks
    if (!hooks) throw new Error('未取到桥 hooks')
    const hostEl = doc.querySelector('[id^="bnc-panel-"]') as unknown as HTMLElement | null
    expect(hostEl).not.toBeNull()
    const shadow = hostEl!.shadowRoot!
    expect(shadow.querySelector('[data-sess]')?.textContent ?? '').toContain(
      'notebook:kaggle-example-rollout-edit',
    )
    expect(attachCalls.length).toBeGreaterThanOrEqual(1)

    hooks.onReady?.({
      __bnc: 'ready',
      nonce: 'n1',
      notebook: true,
      session: 'kaggle-example-rollout-edit-pg12',
    } as never)
    expect(shadow.querySelector('[data-sess]')?.textContent ?? '').toContain(
      'kaggle-example-rollout-edit-pg12',
    )
    expect(sends.some((s) => s.name === 'setScheduleMarks')).toBe(true)

    // 切帧：换一个新 origin 的 iframe，手动触发 1000ms 拍（attach 轮询）。
    const old = doc.querySelector('iframe[src*="jupyter-proxy.kaggle.net"]')
    old?.remove()
    const next = makeFrame(doc, 'https://other-proxy.jupyter-proxy.kaggle.net/frame2')
    const before = attachCalls.length
    for (const t of timers.values()) {
      if (t.ms === 1000) t.fn()
    }
    expect(attachCalls.length).toBeGreaterThan(before)
    expect(attachCalls.at(-1)?.origin).toBe('https://other-proxy.jupyter-proxy.kaggle.net')
    expect(next.listeners.get('load') ?? 0).toBeGreaterThanOrEqual(1)

    dispose()
    expect(destroyed).toBe(true)
    expect(doc.querySelector('[id^="bnc-panel-"]')).toBeNull()
    expect(timers.size).toBe(0)
    expect(next.listeners.get('load') ?? 0).toBe(0)
    for (let i = 0; i < 20 && !ops.some((l) => l.op === 'dispose'); i++) await sleep(25)
    expect(ops.some((l) => l.op === 'boot')).toBe(true)
    expect(ops.find((l) => l.op === 'boot')?.detail ?? '').toContain(
      'kaggle host notebook=example/rollout',
    )
    expect(ops.some((l) => l.op === 'bridge:ready')).toBe(true)
    expect(ops.some((l) => l.op === 'dispose')).toBe(true)
  })
})
