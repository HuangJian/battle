import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadDom, type DomHandle } from '../happydom'
import {
  createFaviconReporter,
  FAVICON_RUNNING,
  FAVICON_SCHEDULED,
  FAVICON_STOPPED,
  faviconMark,
} from '../src/notebook-companion/ui/favicon'

const BOOT = readFileSync(join(import.meta.dir, '../src/notebook-companion/app/boot.ts'), 'utf8')
const count = (text: string, re: RegExp): number => text.match(re)?.length ?? 0

/** happy-dom 的 Document 与 lib.dom 的 Document 结构不兼容（v21 类型）；测试边界一次强转。 */
const docOf = (w: DomHandle): Document => w.document as unknown as Document

const PAGE =
  '<html><head><title>rollout</title><link rel="icon" href="/orig.ico"></head><body></body></html>'
/** 替身渲染：判据不依赖真字体 / 真 canvas。 */
const stubRender = (_doc: Document, emoji: string): string => `stub:${emoji}`

describe('favicon：状态图标', () => {
  it('图标集与优先级：停 > 跑 > 定时；全空 ⇒ 站点原 favicon', () => {
    expect(FAVICON_RUNNING).toBe('🔥')
    expect(FAVICON_STOPPED).toBe('⛔')
    expect(FAVICON_SCHEDULED).toBe('⏰')
    expect(faviconMark({ stopped: false, running: false, scheduled: false })).toBe('')
    expect(faviconMark({ stopped: false, running: true, scheduled: false })).toBe(FAVICON_RUNNING)
    expect(faviconMark({ stopped: false, running: false, scheduled: true })).toBe(FAVICON_SCHEDULED)
    expect(faviconMark({ stopped: false, running: true, scheduled: true })).toBe(FAVICON_RUNNING)
    expect(faviconMark({ stopped: true, running: true, scheduled: true })).toBe(FAVICON_STOPPED)
  })

  it('reporter：执行中 / 已停 / 定时切换写 favicon；重连撤中止；撤空移除link；标题全程不动', () => {
    const doc = docOf(loadDom(PAGE))
    const orig = doc.querySelector('link[rel="icon"]')!
    const favicon = createFaviconReporter(doc, { render: stubRender })
    const ours = (): HTMLLinkElement | null =>
      doc.querySelector<HTMLLinkElement>('link[data-bnc-favicon]')

    favicon.refresh()
    expect(ours()).toBeNull()
    expect(doc.title).toBe('rollout')

    favicon.setScheduled(true)
    let link = ours()!
    expect(link).not.toBeNull()
    expect(link.rel.toLowerCase()).toContain('icon')
    expect(link.getAttribute('href')).toBe(`stub:${FAVICON_SCHEDULED}`)

    favicon.setRunning(true)
    expect(link.getAttribute('href')).toBe(`stub:${FAVICON_RUNNING}`)
    favicon.observeSession('stopped')
    expect(link.getAttribute('href')).toBe(`stub:${FAVICON_STOPPED}`)
    favicon.observeSession('unknown')
    expect(link.getAttribute('href')).toBe(`stub:${FAVICON_STOPPED}`) // 认不出 ≠ 已恢复

    favicon.observeSession('running')
    expect(link.getAttribute('href')).toBe(`stub:${FAVICON_RUNNING}`) // 重连：撤 ⛔，cell 还在跑
    favicon.setRunning(false)
    expect(link.getAttribute('href')).toBe(`stub:${FAVICON_SCHEDULED}`)
    favicon.setScheduled(false) // 定时任务跑完/删掉：⏰ 立刻撤
    expect(ours()).toBeNull()

    favicon.markStopped()
    expect(ours()!.getAttribute('href')).toBe(`stub:${FAVICON_STOPPED}`)
    favicon.destroy()
    expect(ours()).toBeNull()

    // 站点自己的 favicon 与标题都没被动过
    expect(doc.querySelector('link[rel="icon"]')).toBe(orig)
    expect(orig.getAttribute('href')).toBe('/orig.ico')
    expect(doc.title).toBe('rollout')
  })

  it('渲染失败（无 canvas 等）：不加 link，维持站点原 favicon', () => {
    const doc = docOf(loadDom(PAGE))
    const favicon = createFaviconReporter(doc, { render: () => '' })
    favicon.setRunning(true)
    expect(doc.querySelector('link[data-bnc-favicon]')).toBeNull()
    expect(doc.title).toBe('rollout')
  })

  it('boot 两个角色都接 favicon；帧上报执行态；停会话成功标中止；不再碰 document.title', () => {
    // host（Kaggle）+ single（Colab/AI Studio/魔搭）各一套
    expect(count(BOOT, /createFaviconReporter\(/g)).toBe(2)
    expect(count(BOOT, /favicon\.observeSession\(sessionMarkState\(\)\)/g)).toBeGreaterThanOrEqual(
      6,
    )
    expect(count(BOOT, /favicon\.markStopped\(\)/g)).toBe(2) // host stopNow + single stopNow
    expect(BOOT).toContain('favicon.setRunning(cellsExecuting(adapter))')
    expect(BOOT).toContain('favicon.refresh()')
    expect(count(BOOT, /favicon\.destroy\(\)/g)).toBe(2)
    // 两个角色各自从本页任务表算 ⏰：面板变化时 + 每秒一拍 + 启动时
    expect(count(BOOT, /function hasScheduledTasks\(\)/g)).toBe(2)
    expect(count(BOOT, /favicon\.setScheduled\(hasScheduledTasks\(\)\)/g)).toBeGreaterThanOrEqual(4)
    // 标题与状态分家：host 只钉 notebook 名（Kaggle 会覆写通用文案），single 角色不钉名；
    // boot 自己一行都不写 document.title（赋值封装在 ui/title-name）。
    expect(count(BOOT, /createTabTitleSync\(/g)).toBe(1)
    expect(count(BOOT, /titleName\(\)/g)).toBeGreaterThanOrEqual(2)
    expect(BOOT).not.toContain('document.title')
    expect(BOOT).not.toContain('tabTitle')
    expect(BOOT).not.toContain('tab-title')
    expect(BOOT).not.toContain('stripTabMarks')
  })
})
