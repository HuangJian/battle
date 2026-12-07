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
  '<html><head><title>rollout</title>' +
  '<link rel="shortcut icon" type="image/x-icon" href="/orig.ico"></head><body></body></html>'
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

  it('接管站点那条 <link rel=icon> 切换状态；重连撤中止；撤空还原；标题全程不动', () => {
    const doc = docOf(loadDom(PAGE))
    const orig = doc.querySelector<HTMLLinkElement>('link[rel~="icon"]')!
    const favicon = createFaviconReporter(doc, { render: stubRender })
    const ours = (): HTMLLinkElement | null =>
      doc.querySelector<HTMLLinkElement>('link[data-bnc-favicon]')

    favicon.refresh()
    expect(orig.getAttribute('href')).toBe('/orig.ico')
    expect(ours()).toBeNull()
    expect(doc.title).toBe('rollout')

    favicon.setScheduled(true)
    // 换的是站点自己那条 link 的 href：Chromium 按 sizes/位图给候选打分，
    // 追加的第二条 64×64 PNG 永远输给站点的多尺寸 .ico（见 DECISIONS）。
    expect(orig.getAttribute('href')).toBe(`stub:${FAVICON_SCHEDULED}`)
    expect(orig.getAttribute('type')).toBe('image/png')
    expect(orig.rel.toLowerCase()).toContain('icon')
    expect(ours()).toBeNull()

    favicon.setRunning(true)
    expect(orig.getAttribute('href')).toBe(`stub:${FAVICON_RUNNING}`)
    favicon.observeSession('stopped')
    expect(orig.getAttribute('href')).toBe(`stub:${FAVICON_STOPPED}`)
    favicon.observeSession('unknown')
    expect(orig.getAttribute('href')).toBe(`stub:${FAVICON_STOPPED}`) // 认不出 ≠ 已恢复

    favicon.observeSession('running')
    expect(orig.getAttribute('href')).toBe(`stub:${FAVICON_RUNNING}`) // 重连：撤 ⛔，cell 还在跑
    favicon.setRunning(false)
    expect(orig.getAttribute('href')).toBe(`stub:${FAVICON_SCHEDULED}`)
    favicon.setScheduled(false) // 定时任务跑完/删掉：⏰ 立刻撤，图标逐字段还原
    expect(orig.getAttribute('href')).toBe('/orig.ico')
    expect(orig.getAttribute('type')).toBe('image/x-icon')

    favicon.markStopped()
    expect(orig.getAttribute('href')).toBe(`stub:${FAVICON_STOPPED}`)
    favicon.destroy()
    expect(orig.getAttribute('href')).toBe('/orig.ico')

    // 只有一条 link（没有多出来的那条），标题没被动过
    expect(doc.querySelectorAll('link[rel~="icon"]').length).toBe(1)
    expect(doc.querySelector('link[rel~="icon"]')).toBe(orig)
    expect(doc.title).toBe('rollout')
  })

  it('站点自己改写图标 / 后加第二条图标：每秒一拍重新接管；撤状态时各自还原', () => {
    const doc = docOf(loadDom(PAGE))
    const orig = doc.querySelector<HTMLLinkElement>('link[rel~="icon"]')!
    const favicon = createFaviconReporter(doc, { render: stubRender })

    favicon.setRunning(true)
    expect(orig.getAttribute('href')).toBe(`stub:${FAVICON_RUNNING}`)

    // 站点（SPA）把 href 改回去：下一拍 refresh 必须重新接管
    orig.setAttribute('href', '/site-rewrite.ico')
    favicon.refresh()
    expect(orig.getAttribute('href')).toBe(`stub:${FAVICON_RUNNING}`)

    // 页面后来自己加的图标同样接管（否则它排在后面会抢走标签栏）
    const late = doc.createElement('link')
    late.setAttribute('rel', 'icon')
    late.setAttribute('href', '/late.ico')
    doc.head.append(late)
    favicon.refresh()
    expect(late.getAttribute('href')).toBe(`stub:${FAVICON_RUNNING}`)

    favicon.setRunning(false)
    // 还原的是接管时看到的值（站点中途的改写不追）
    expect(orig.getAttribute('href')).toBe('/orig.ico')
    expect(late.getAttribute('href')).toBe('/late.ico')
  })

  it('页面本来没有 icon link：自己补一条（带标记），撤状态即移除', () => {
    const doc = docOf(loadDom('<html><head><title>bare</title></head><body></body></html>'))
    const favicon = createFaviconReporter(doc, { render: stubRender })

    favicon.setRunning(true)
    const link = doc.querySelector<HTMLLinkElement>('link[data-bnc-favicon]')
    expect(link).not.toBeNull()
    expect(link!.getAttribute('href')).toBe(`stub:${FAVICON_RUNNING}`)

    favicon.setRunning(false)
    expect(doc.querySelector('link[data-bnc-favicon]')).toBeNull()
  })

  it('渲染失败（无 canvas 等）：站点图标原样不动', () => {
    const doc = docOf(loadDom(PAGE))
    const orig = doc.querySelector<HTMLLinkElement>('link[rel~="icon"]')!
    const favicon = createFaviconReporter(doc, { render: () => '' })
    favicon.setRunning(true)
    expect(orig.getAttribute('href')).toBe('/orig.ico')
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
