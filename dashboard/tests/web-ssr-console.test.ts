/**
 * web-ssr-console.test.ts — SSR 渲染包含外壳/路由页面与转义安全
 *
 * 分层：src/web/render.tsx（renderConsolePage）
 *
 * 自 training-console.test.ts 按 src 分层拆出；另含 training-console-preact.test.ts
 * 的同模块 describe（2026-09-14 补回：首轮拆分文件被第二轮同名文件覆盖，1 个用例丢失）。
 * 夹具（env 重定向 + 被测模块）见 ./helpers/console-fixture.ts。
 *
 * 2026-09-20（docs/dashboard-redesign.md P0）：页面改为「应用外壳 + 路由化页面」。
 * 本文件同步两处：
 *   ① 断言外壳结构（tc-side / tc-top）取代已随课程选择器迁移而消失的 tc-topbar__course；
 *   ② 新增**路由断言**（page → 渲染哪一页），首屏由服务端 stamp 决定（§5.1）。
 */

import { api, render } from './helpers/console-fixture'
import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import os from 'node:os'

/**
 * **本文件必须自带一份 fixture 账本**（2026-10-11，plan/self-node-ledger-pid-desync 评审 F2）。
 *
 * `console-fixture` 只重定向 `rl-config` / `console-state`，**账本仍是本机的**
 * `tmp/training-start/registry.json` ⇒ 下面「组件卡的 /log 入口」那条断言实际取决于
 * 「此刻这台机器上 hub 有没有在跑」。实测（把账本换成「死 pid」再跑全量）：
 * 本用例立刻红 —— `logHrefs` 只剩 `trainingLoop`，因为 hubServer 从「running（≡ 入口）」
 * 变成「exited 但无 error」（两个分支都不渲染）。同一族的两次前科：2026-09-09（测试默认 io
 * 写了真账本）、`self-node-disk-alert` 评审 F11（SSR 夹具吃活状态、无端变红）。
 *
 * 所以这里把「⚠ = exited + error / ≡ = running」**钉成账本里的确定事实**，不再靠机器恰好长成那样：
 *  · `hubServer.pid = 0` ⇒ `pidAlive(0)` 恒 false（`if (!pid) return false`）⇒ `exited` 是**确定的**；
 *  · `trainingLoop.pid = process.pid` ⇒ 存活也**是确定的**（不依赖机器上跑着什么）。
 */
const REG_DIR = mkdtempSync(join(os.tmpdir(), 'bcity-ssr-console-reg-'))
process.env.BCITY_REGISTRY_FILE = join(REG_DIR, 'registry.json')
writeFileSync(
  process.env.BCITY_REGISTRY_FILE,
  JSON.stringify({
    hubServers: {
      '': {
        pid: 0,
        course: '',
        url: 'http://127.0.0.1:18787', // 夹具端口（SEED_CONFIG.rl.hub_port）：探不通但**即时**
        error: '意外退出 (PID 0)',
        exitAt: 'T0',
      },
    },
    trainingLoops: { '': { pid: process.pid, course: '', slot: 0 } },
  }),
  'utf-8',
)
afterAll(() => {
  try {
    rmSync(REG_DIR, { recursive: true, force: true })
  } catch {
    /* noop */
  }
})

/**
 * 只取 `#root` 内的 SSG 渲染体。
 *
 * 为什么必须切：整个 `theme.css` 被内联进 `<style>`，所以 `toContain('tc-hero')` 之类
 * 的类名断言**永远为真**（样式表里就有这个串）——`not.toContain('tc-side')` 同理永远为假。
 * 切出渲染体后，类名断言才真的在断言 DOM。
 */
function body(html: string): string {
  const i = html.indexOf('<div id="root">')
  if (i < 0) return html
  const j = html.indexOf('<script>', i)
  return j > i ? html.slice(i, j) : html.slice(i)
}

/** 递归收集 `src/web` 下的所有 `.tsx`（用于「类名不得复活」的全量扫描）。 */
function webComponents(dir = 'src/web', out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) webComponents(p, out)
    else if (e.name.endsWith('.tsx')) out.push(p)
  }
  return out
}

describe('console SSR renderConsolePage', () => {
  it('渲染外壳 + 总览区块、动作按钮、开关键与转义', async () => {
    // 显式钉非 BC 课：自动选课会随「最近活跃课程」漂到 BC 课（BC 区按设计不渲染
    // RL Hero），本用例要验证的是总览外壳与 Hero，不是选课结果。
    const s = await api.buildStateView('c6-pickup')
    const html = render.renderConsolePage(s)
    const dom = body(html)
    expect(html).toContain('炼丹炉')
    expect(dom).toContain('tc-side') // 应用外壳：侧栏
    expect(dom).toContain('tc-top') // 应用外壳：顶栏
    // 组件小卡：名称渲染体是**角色名**的 `<b>`（2026-09-20 用户指令：selfNode→采办 …），
    // 机器 key 与用途释义走行名悬停（`<b title="采办（selfNode）—— …">`）；技术长名仍在 aria-label 上。
    // ⚠ 别再断言 `tc-cc__name`——那个类名只存在于 CSS 里，断言它等于断言样式表，
    // 永远为真（本文件切出 #root 后才暴露出来）。
    expect(dom).toMatch(/<b title="采办（selfNode）[^"]*">采办<\/b>/)
    expect(dom).toContain('self-node (采集节点)')
    expect(dom).toContain('tc-hero') // 训练状态 hero（总览页）
    expect(dom).toContain('tc-comps') // 组件小卡
    expect(dom).toContain('tc-row') // 统一行原语（节点行等）
    expect(dom).toContain('训练状态') // hero aria-label
    // ★ KPI 条（「关键指标」六格）已下线（2026-09-20 用户指令）：**不得复活**。
    // 三条一起查才算钉住：渲染里没有、组件文件没了、样式表里没有它的规则
    // （只查渲染的话，下一个 agent 把面板挂回去只需改一行 —— 而这次是**删除**，不是隐藏）。
    expect(dom).not.toContain('aria-label="关键指标"')
    expect(existsSync('src/web/components/KpiStrip.tsx')).toBe(false)
    expect(/^\.tc-kpi/m.test(readFileSync('src/web/theme.css', 'utf8'))).toBe(false)
    // 详情已路由化：首帧不渲染模态抽屉 / 弹窗（这是回归闸——抽屉已退役，别让它回来）
    expect(html).not.toContain('class="tc-modal-mask"')

    // 组件卡 → 各自日志页（2026-09-20 P3c：总览底部那个「日志入口全集」面板已下线）。
    // 这是**能力保全闸**：面板下线前本仓没有一个断言盯着「每张卡能去自己的日志页」，
    // 卡上的链接再被删掉也不会有测试变红——最后一条路径会默默消失。
    // 链接分两个分支，各证各的（fixture 里没有运行中的进程，running 分支只能查源）：
    //   ① 渲染级：退出且有错的组件，⚠ 入口按 key 指向自己的 /log/<key>；
    //   ② 源文件级：running 分支的 ≡ 入口同样带 href —— 那是「正在跑」的组件读日志的路径。
    const logHrefs = [...dom.matchAll(/href="\/log\/([A-Za-z0-9_-]+)/g)].map((m) => m[1])
    expect(logHrefs).toContain('hubServer') // fixture：exited + error ⇒ ⚠ 入口
    expect(logHrefs).toContain('trainingLoop')
    // 一个进程都没跑时，侧栏「日志」是唯一入口——它必须一直在（否则日志页彻底不可达）。
    expect(dom).toContain('>日志</span>')
    const cardsSrc = readFileSync('src/web/app/panels/ComponentCards.tsx', 'utf8')
    expect(cardsSrc).toContain('aria-label={`日志 ${c.label}`}')
    // exited ⚠ + running ≡ + 未接管 ≡（plan/dashboard-orphan-adoption：孤儿实例的日志正是
    // 人要读的东西，那一支也得能去自己的日志页）= 恰好三处；少一处即某个分支被拆掉。
    expect(cardsSrc.match(/href=\{logHref\}/g)?.length).toBe(3)
    // 退役的面板不得复活（它的唯一产物是这些）：
    expect(dom).not.toContain('日志 →')
    expect(dom).not.toContain('tc-preset')
    // 无原始 <script> 注入风险：SSR 输出经 preact 转义
    expect(html).not.toContain('<script>alert')
  })

  it('首屏包含标题/图标/引导载荷/卡结构，无整页 reload，无 script 注入', async () => {
    const s = await api.buildStateView()
    const html = render.renderConsolePage(s)
    expect(html).toContain('<title>炼丹炉</title>')
    expect(html).toContain('rel="icon"')
    expect(html).toContain('window.__INITIAL__')
    expect(html).toContain('自动（最近活跃课程）')
    expect(html).toContain('tc-cc') // 组件小卡驱动
    expect(html).toContain('/app.js')
    expect(html).not.toContain('location.reload()') // 无整页 reload（§4.5）
    expect(html).not.toContain('<script>alert')
    // 课程选择器在侧栏（不再是顶栏中部——问题 C3 的解法）
    const dom = body(html)
    expect(dom).toContain('id="courseSel"')
    expect(dom).toContain('tc-side')
    // 本机伪节点（worker_server）**不在受管组件里**：冒烟预演自起自停，
    // 永远不该在渲染体里出现它的卡片（键名会以 `<b>workerServe</b>` 形式出现）。
    expect(dom).not.toContain('workerServe')
  })

  it('服务端按 page 渲染对应页面：全览出 hero、指标页出完整指标表、节点页不重复 hero', async () => {
    // 同上：总览的 Hero 只属 RL 课；别让自动选课把这条路由断言变成 BC 课断言。
    const s = await api.buildStateView('c6-pickup')
    const overview = body(render.renderConsolePage(s, { page: 'overview' }))
    expect(overview).toContain('tc-hero')
    expect(overview).toContain('总览') // 顶栏页面标题
    // KPI 条已下线（见上一用例）：总览首屏第一块现在是告警坞 → Hero
    expect(overview).toContain('tc-hero')
    expect(overview).not.toContain('aria-label="关键指标"')

    const metrics = body(render.renderConsolePage(s, { page: 'metrics' }))
    expect(metrics).toContain('指标') // 顶栏页面标题
    expect(metrics).not.toContain('tc-hero') // 指标页不重复渲染总览 hero
    expect(metrics).not.toContain('tc-comps') // 也不渲染总览的组件卡
    expect(metrics).not.toContain('aria-label="关键指标"') // KPI 条已下线（总览也不再有）

    const nodes = body(render.renderConsolePage(s, { page: 'nodes' }))
    expect(nodes).toContain('节点')
    expect(nodes).not.toContain('tc-hero')

    const wire = body(render.renderConsolePage(s, { page: 'wire' }))
    expect(wire).toContain('传输')
    expect(wire).not.toContain('tc-hero')

    // 课程管理页（2026-09-27）：全部课程表 + 封存区两段；不重复总览的 Hero/组件卡。
    const courses = body(render.renderConsolePage(s, { page: 'courses' }))
    expect(courses).toContain('课程')
    expect(courses).toContain('aria-label="课程管理"')
    expect(courses).toContain('aria-label="封存区"')
    expect(courses).toContain('tc-ca')
    expect(courses).not.toContain('tc-hero')
    expect(courses).not.toContain('tc-comps')
  })

  it('引导载荷带 page：客户端 hydrate 与 SSR 首帧同页（无闪跳）', async () => {
    const s = await api.buildStateView()
    const html = render.renderConsolePage(s, { page: 'nodes' })
    expect(html).toContain('"page":"nodes"')
    // 缺省 = 总览（测试与旧调用方直接渲染时不必知道路由）
    expect(render.renderConsolePage(s)).toContain('"page":"overview"')
  })

  it('已退役的抽屉类名不得复活（markup / 样式表规则 / 组件三通道）', async () => {
    const s = await api.buildStateView()
    const html = render.renderConsolePage(s)
    const dom = body(html)
    // ① markup：`dom` 是 `#root` 切片，**不含** head 里的内联 <style>，所以这一条只查 DOM。
    expect(dom).not.toContain('tc-drawer')
    // ② 样式表：不得再有 `.tc-drawer*` **规则**。只锚行首选择器——注释里保留旧名（说明改名史）
    //    是故意的，而 theme.css 是**整体内联**进 SSR 的（见本文件头注），连注释都会随页面发出：
    //    所以「字符串为 0」这条断言会把自己的历史注也判红，必须分通道、按语义查。
    expect(readFileSync('src/web/theme.css', 'utf8')).not.toMatch(/^\.tc-drawer/m)
    // ③ 组件：任何 .tsx 都不得再引用它（P3 的唯一复用者是两个面板，已改名 tc-panelbody）。
    //    比原先只查 `<aside class="tc-drawer"` 强：换个标签、写进 className 字符串拼接都会漏。
    const hits = webComponents().filter((f) => readFileSync(f, 'utf8').includes('tc-drawer'))
    expect(hits).toEqual([])
    // 前提闸：内联样式表确实在 html 里（否则 ② 之外的类名断言会退化成永真 —— 见 #root 切片注）
    expect(html).toContain('.tc-panelbody')
  })
})
