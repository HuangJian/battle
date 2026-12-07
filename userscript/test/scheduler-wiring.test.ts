import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * scheduler-wiring.test.ts — 接线不可漂（与 dashboard 的 notebook-wiring 同思路）：
 * 这些点在单测里看不见，但漏一处就会让「每页只看得见自己设的任务」静默失效。
 *
 *  ① 两个角色（host / single）都必须把本页标签 `page` 交给调度器（分桶键 + 归属阀）；
 *  ② 操作日志必须写在**唯一出口**上（面板按钮 → `run()` / `send()`），并且用 typed POST 通道；
 *  ③ 调度事件必须接到 op 日志（否则「到点没跑」又变成没痕迹）。
 */
const BOOT = readFileSync(join(import.meta.dir, '../src/notebook-companion/app/boot.ts'), 'utf8')
const OP_LOG = readFileSync(
  join(import.meta.dir, '../src/notebook-companion/app/op-log.ts'),
  'utf8',
)
// 端点/入口头已收敛成单一出口（W1a）：invariant 跟着模块走。
const ENDPOINTS = readFileSync(
  join(import.meta.dir, '../src/notebook-companion/app/endpoints.ts'),
  'utf8',
)

describe('调度器接线：页面身份 + 操作日志', () => {
  it('三个角色都交 page（host 的 frameSession、single 的 loop.session、frame 的日志/自动保存）', () => {
    expect(BOOT).toContain('identity: () => ({ notebookKey, session: frameSession, page })')
    expect(BOOT).toContain('identity: () => ({ notebookKey, session: loop.session, page })')
    // page 必须来自 sessionStorage 的页标签（跨刷新稳定、页签之间分开）
    expect(BOOT.match(/const page = pageTag\(win\)/g)?.length ?? 0).toBe(3)
  })

  it('调度事件 → op 日志：两个角色都挂 onEvent', () => {
    expect(BOOT.match(/onEvent: opEvent,/g)?.length ?? 0).toBe(2)
    expect(BOOT.match(/const opEvent = \(e: SchedulerEvent\)/g)?.length ?? 0).toBe(2)
  })

  it('面板按钮走唯一出口：cmd:<name> 在 host 与 single 的 run() 里各记一条', () => {
    expect(BOOT.match(/op\(`cmd:\$\{name\}`, r\.ok \? 'ok'/g)?.length ?? 0).toBe(2)
  })

  it('操作日志走自己的 typed POST 通道（不污染 cell 搬运的 epoch/offset）', () => {
    expect(OP_LOG).toContain('API.notebookOp')
    expect(OP_LOG).toContain('dashboardFetch')
    expect(ENDPOINTS).toContain("notebookOp: '/api/notebookOp'")
    // 零状态：不 import 搬运器（不碰 shipper / meta / 游标）
    expect(OP_LOG).not.toContain("from '../log-shipper'")
    expect(OP_LOG).not.toContain('createShipState')
  })

  it('卸下页面时把队列尽量投完（否则「点了但没日志」）', () => {
    expect(BOOT.match(/op\('dispose'\)\n\s+ops\.stop\(\)/g)?.length ?? 0).toBe(2)
  })

  it('retry 接线不可漂：未就绪/桥失败的可重试标记必须交到调度器', () => {
    // 「笔记本还没连上」不是终局失败：保留一次性任务，等会话起来再跑
    expect(BOOT).toContain("retry: true, reason: '笔记本未连接（等待 iframe）'")
    // host 的 fromBridge 与 single 的 toCmd 各透传一次 retry
    expect(BOOT.match(/\.\.\.\(r\.retry \? \{ retry: true \} : \{\}\)/g)?.length ?? 0).toBe(2)
    // 可重试的中间态不进执行历史（否则每 20s 一行）
    expect(BOOT.match(/if \(!result\.retry\) recordHistory\(task, result\)/g)?.length ?? 0).toBe(2)
  })
})
