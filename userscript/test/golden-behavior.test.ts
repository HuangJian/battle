/**
 * golden-behavior.test.ts — W1-0 行为金标：重构前采一份「面板长什么样 + op 说什么」，
 * 之后每波对拍（plan/userscript-engineering-refactor.plan.md §4 W1-0 / §5.1）。
 *
 * 采的是**行为**，不是源码文本：同一夹具、同一脚本化操作 ⇒ panel shadow DOM 结构、
 * `<head>` 里的图标 link、op 行序列逐字段相同。随机量（页标签 / 写者标签 / 任务 id /
 * 时钟时刻）在 `norm()` 里归一化，只留结构、文案与顺序。
 *
 * 更新金标：`UPDATE_GOLDEN=1 bun test test/golden-behavior.test.ts`（人工评审 diff 后再提交）。
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { loadDom, type DomHandle } from '../happydom'
import { boot, type BootResult } from '../src/notebook-companion/app/boot'

const UPDATE = Bun.env.UPDATE_GOLDEN === '1'
const GOLDEN_DIR = join(import.meta.dir, 'golden')
const COLAB_HREF = 'https://colab.research.google.com/drive/1VUDX_hyHVvzc2kQxrAOSgsPvzwcuXD7n'
const KAGGLE_HREF = 'https://www.kaggle.com/code/example/rollout/edit'

const COLAB = readFileSync(join(import.meta.dir, 'fixtures/colab.html'), 'utf8')
const KAGGLE_OUTER = readFileSync(join(import.meta.dir, 'fixtures/kaggle-outer.html'), 'utf8')

const opened: DomHandle[] = []
const booted: BootResult[] = []
afterEach(() => {
  for (const b of booted.splice(0)) b.dispose?.()
  for (const w of opened.splice(0)) w.close()
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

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

/** 最小 GM 作用域：所有请求 200；`/api/notebookOp` 的 body 收进 op 序列。 */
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
          /* 金标只关心可解析的 op 行 */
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
  } as unknown as Record<string, unknown>
}

/** 随机量归一化：页/写者标签、任务 id、调度时刻、相对日。 */
function norm(text: string): string {
  return text
    .replace(/id=[A-Za-z0-9_-]+/g, 'id=#ID#')
    .replace(/page=[a-z0-9]{4,8}/g, 'page=#PAGE#')
    .replace(/colab-[a-z0-9_]+(?:-[a-z0-9]{4,8})?/gi, 'colab-#ID#')
    .replace(/(今天|明天)\s*/g, '#DAY# ')
    .replace(/\b\d{1,2}:\d{2}\b/g, '#HH:MM#')
    .replace(/\s+/g, ' ')
    .trim()
}

interface Snap {
  tag: string
  attrs?: Record<string, string>
  text?: string
  kids?: Snap[]
}

/** 结构快照：标签 + 属性（跳过 style）+ 文本；`<style>` 只留标签（不钉 CSS 文本）。 */
function snap(node: Node): Snap | null {
  // ShadowRoot 是 DocumentFragment（nodeType 11）：包一层伪节点，子树照常快照。
  if (node.nodeType === 11) {
    const kids = [...node.childNodes]
      .map((child) => snap(child))
      .filter((k): k is Snap => k !== null)
    return { tag: '#root', kids }
  }
  if (node.nodeType === 3) {
    const text = norm(node.textContent ?? '')
    return text === '' ? null : { tag: '#text', text }
  }
  if (node.nodeType !== 1) return null
  const el = node as Element
  const tag = el.tagName.toLowerCase()
  if (tag === 'style') return { tag }
  const attrs: Record<string, string> = {}
  for (const a of [...el.attributes].sort((x, y) => x.name.localeCompare(y.name))) {
    if (a.name === 'style') continue
    attrs[a.name] = norm(a.value)
  }
  const kids = [...el.childNodes].map((child) => snap(child)).filter((k): k is Snap => k !== null)
  return {
    tag,
    ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
    ...(kids.length > 0 ? { kids } : {}),
  }
}

/** `<head>` 里的图标 link（favicon 契约：rel/type/href；data URL 只记种类）。 */
function headIcons(doc: Document): Array<{ rel: string; type: string; href: string }> {
  return [...doc.head.querySelectorAll('link[rel]')]
    .filter((l) => (l.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).includes('icon'))
    .map((l) => ({
      rel: l.getAttribute('rel') ?? '',
      type: l.getAttribute('type') ?? '',
      href: (l.getAttribute('href') ?? '').startsWith('data:') ? '#DATA#' : '#URL#',
    }))
}

interface Golden {
  head: ReturnType<typeof headIcons>
  panel: Snap | null
  ops: OpLine[]
}

function compare(name: string, actual: Golden): void {
  mkdirSync(GOLDEN_DIR, { recursive: true })
  const path = join(GOLDEN_DIR, `${name}.json`)
  if (UPDATE || !existsSync(path)) {
    writeFileSync(path, `${JSON.stringify(actual, null, 2)}\n`, 'utf8')
    if (!UPDATE) throw new Error(`golden 缺失，已生成 ${path}（评审后重跑）`)
    return
  }
  const expected = JSON.parse(readFileSync(path, 'utf8')) as Golden
  expect(actual).toEqual(expected)
}

const panelShadow = (w: DomHandle): ShadowRoot => {
  const host = w.document.getElementById('bnc-panel-host') as HTMLElement | null
  if (!host?.shadowRoot) throw new Error('面板没挂上（#bnc-panel-host 无 shadowRoot）')
  return host.shadowRoot
}

function start(html: string, href: string): { w: DomHandle; result: BootResult; ops: OpLine[] } {
  const w = loadDom(html, href)
  opened.push(w)
  const ops: OpLine[] = []
  const result = boot(fakeScope([], ops), href, { doc: w.document as unknown as Document })
  if (!result) throw new Error('boot 返回 null（角色没识别）')
  booted.push(result)
  return { w, result, ops }
}

describe('行为金标（W1-0）', () => {
  it('single（Colab）：挂面板 → 点两个按钮 → 加一条定时 → 卸载', async () => {
    const { w, ops } = start(COLAB, COLAB_HREF)
    const shadow = panelShadow(w)

    // ① 两个面板按钮（同步分发；等一拍让状态栏写完）
    const click = (act: string): void => {
      const btn = shadow.querySelector(`[data-act="${act}"]`) as HTMLElement | null
      if (!btn) throw new Error(`按钮缺失：${act}`)
      btn.click()
    }
    click('scrollTop')
    await sleep(20)
    click('flush')
    await sleep(20)

    // ② 加一条定时任务（stop-session 不需要目标 cell；23:59 在金标里被归一化）
    const at = shadow.querySelector('[data-sched="at"]') as HTMLInputElement
    const action = shadow.querySelector('[data-sched="action"]') as HTMLSelectElement
    const ack = shadow.querySelector('[data-sched="ack"]') as HTMLInputElement
    action.value = 'stop-session'
    action.dispatchEvent(new w.Event('change') as unknown as Event)
    ack.checked = true // 停会话类任务必须勾确认（面板的门槛，金标要把它一起钉住）
    at.value = '23:59'
    ;(shadow.querySelector('[data-sched="add"]') as HTMLElement).click()
    await sleep(20)

    const golden: Golden = {
      head: headIcons(w.document as unknown as Document),
      panel: snap(shadow as unknown as Node),
      ops: [],
    }

    // ③ 卸载（op('dispose') + 队列尽力投递）
    const b = booted.splice(0)
    for (const one of b) one.dispose?.()
    await sleep(60)
    golden.ops = ops.map((line) => ({
      op: norm(line.op),
      ...(line.detail === undefined ? {} : { detail: norm(line.detail) }),
    }))
    compare('panel-single', golden)
  })

  it('host（Kaggle 外层）：挂面板 + 桥 → 卸载（不点按钮：桥要等真帧，避免 5s 超时进金标）', async () => {
    const { w, ops } = start(KAGGLE_OUTER, KAGGLE_HREF)
    const shadow = panelShadow(w)

    const golden: Golden = {
      head: headIcons(w.document as unknown as Document),
      panel: snap(shadow as unknown as Node),
      ops: [],
    }

    const b = booted.splice(0)
    for (const one of b) one.dispose?.()
    await sleep(60)
    golden.ops = ops.map((line) => ({
      op: norm(line.op),
      ...(line.detail === undefined ? {} : { detail: norm(line.detail) }),
    }))
    compare('panel-host', golden)
  })
})
