/**
 * server-api-route.test.ts — 未知动作 404 / 参数错误 400 / busy 互斥 409 / 节点启停与并发回写 / setMode 持久化
 *
 * 分层：src/server/api/route.ts（routeAction）
 *
 * 自 training-console.test.ts 按 src 分层拆出。
 * 夹具（env 重定向 + 被测模块）见 ./helpers/console-fixture.ts。
 */

import { actions, loadConfig, post, postJson } from './helpers/console-fixture'
import { configPath } from '../src/core/paths'
import { EVAL_A_BUSY_KEY } from '../src/server/eval-a-run'
import { evalBcBusyKey } from '../src/server/eval-bc-run'
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'fs'

describe('console/api.routeAction', () => {
  it('未知动作 → null（路由层 404）', async () => {
    expect(await post('noSuchAction', {})).toBeNull()
  })

  it('未知组件 → 400', async () => {
    const r = (await postJson('start', { component: 'nope' })) as { __status: number }
    expect(r.__status).toBe(400)
  })

  it('preset 隧道选项白名单：非法 cfProtocol/cfEdgeIp → 400（M1）', async () => {
    const a = (await postJson('preset', { mode: 'pull', cfProtocol: 'bogus' })) as {
      __status: number
    }
    expect(a.__status).toBe(400)
    const b = (await postJson('preset', { mode: 'push', cfEdgeIp: '5' })) as { __status: number }
    expect(b.__status).toBe(400)
  })

  it('preset 瘦身开关白名单：非法 slim → 400（M2；只接受 on|off）', async () => {
    const r = (await postJson('preset', { mode: 'local', slim: '0' })) as { __status: number }
    expect(r.__status).toBe(400)
    const r2 = (await postJson('preset', { mode: 'local', slim: 'true' })) as { __status: number }
    expect(r2.__status).toBe(400)
  })

  it('preset rollout 位置白名单：非法 rolloutSrc → 400（M3；只接受 auto|local|node）', async () => {
    // 与 python `--rollout-src choices=("auto","local","node")` 同域——
    // 尤其不许放行 on/off 这类「另一个开关的域」，否则训练侧 choices 直接报错退出。
    for (const bad of ['on', 'off', 'cloud', '1']) {
      const r = (await postJson('preset', { mode: 'local', rolloutSrc: bad })) as {
        __status: number
      }
      expect(`${bad}:${r.__status}`).toBe(`${bad}:400`)
    }
  })

  it('节点并发越界 → 动作失败且不写盘', async () => {
    const before = readFileSync(configPath(), 'utf-8')
    const r = await postJson('setNodeConcurrency', { id: 'self', concurrency: 999 })
    expect(r.ok).toBe(false)
    expect(readFileSync(configPath(), 'utf-8')).toBe(before)
  })

  it('节点不存在 → 409 ActionError', async () => {
    const r = (await postJson('setNodeEnabled', { id: 'nosuch-node', enabled: true })) as {
      __status: number
    }
    expect(r.__status).toBe(409)
  })

  it('节点并发回写 rl-config.json（写后还原）', async () => {
    const cfg = loadConfig()
    // 必须挑**有 concurrency 的** enabled 节点：gpu_push 节点线上就没有该字段
    // （不参与并发配额），拿它算 orig + 1 会得 NaN（2026-09-15）。
    const target = cfg.nodes.find((n) => n.enabled && typeof n.concurrency === 'number')!
    expect(target).toBeTruthy()
    const orig = target.concurrency
    const r = await postJson('setNodeConcurrency', { id: target.id, concurrency: orig + 1 })
    expect(r.ok).toBe(true)
    const after = loadConfig()
    expect(after.nodes.find((n) => n.id === target.id)!.concurrency).toBe(orig + 1)
    // 还原
    const r2 = await postJson('setNodeConcurrency', { id: target.id, concurrency: orig })
    expect(r2.ok).toBe(true)
    expect(loadConfig().nodes.find((n) => n.id === target.id)!.concurrency).toBe(orig)
  })

  it('节点启停回写 rl-config.json（写后还原）', async () => {
    const cfg = loadConfig()
    const target = cfg.nodes.find((n) => n.enabled)!
    const orig = target.enabled
    const r = await postJson('setNodeEnabled', { id: target.id, enabled: !orig })
    expect(r.ok).toBe(true)
    expect(loadConfig().nodes.find((n) => n.id === target.id)!.enabled).toBe(!orig)
    await postJson('setNodeEnabled', { id: target.id, enabled: orig })
    expect(loadConfig().nodes.find((n) => n.id === target.id)!.enabled).toBe(orig)
  })

  it('模式开关回写 rl-config.json 的 rl 键（写后还原）', async () => {
    const before = loadConfig().rl.stream as number | undefined
    const flip = Number(before ?? 0) === 1 ? 0 : 1
    const r = await postJson('setMode', { key: 'rl.stream', value: String(flip) })
    expect(r.ok).toBe(true)
    expect(loadConfig().rl.stream).toBe(flip)
    await postJson('setMode', { key: 'rl.stream', value: String(before ?? 0) })
    expect(loadConfig().rl.stream).toBe(before ?? 0)
  })

  it('采样格式：白名单外的值 → 400（auto|full|replay 之外不猜）', async () => {
    for (const bad of ['FULL', 'replay2', 'on', '1', '']) {
      const r = (await postJson('setSamplingFmt', { value: bad })) as { __status: number }
      expect(`${bad}:${r.__status}`).toBe(`${bad}:400`)
    }
  })

  it('采样格式回写 rl-config.json 的 rl.corpus_fmt_mode（写后还原；auto = 删键）', async () => {
    const orig = loadConfig().rl.corpus_fmt_mode
    const r = await postJson('setSamplingFmt', { value: 'replay' })
    expect(r.ok).toBe(true)
    expect(loadConfig().rl.corpus_fmt_mode).toBe('replay')
    // auto 不写 "auto"：两侧都当缺省读，盘上少一个键 = 存量配置逐字节不变。
    const r2 = await postJson('setSamplingFmt', { value: 'auto' })
    expect(r2.ok).toBe(true)
    expect(loadConfig().rl.corpus_fmt_mode).toBeUndefined()
    if (orig !== undefined) await postJson('setSamplingFmt', { value: String(orig as string) })
  })

  it('epoch 倍数：白名单外的值 → 400（auto 与面板挡位之外不猜）', async () => {
    for (const bad of ['2x', '0', '-1', '1.1', 'bogus', '', 'nan']) {
      const r = (await postJson('setEpochMult', { value: bad })) as { __status: number }
      expect(`${bad}:${r.__status}`).toBe(`${bad}:400`)
    }
  })

  it('epoch 倍数回写 rl-config.json 的 rl.epoch_mult_mode（写后还原；auto = 删键）', async () => {
    const orig = loadConfig().rl.epoch_mult_mode
    const r = await postJson('setEpochMult', { value: '2.5' })
    expect(r.ok).toBe(true)
    expect(loadConfig().rl.epoch_mult_mode).toBe(2.5)
    // auto 不写 "auto"：两侧都当缺省读，盘上少一个键 = 存量配置逐字节不变。
    const r2 = await postJson('setEpochMult', { value: 'auto' })
    expect(r2.ok).toBe(true)
    expect(loadConfig().rl.epoch_mult_mode).toBeUndefined()
    if (orig !== undefined) await postJson('setEpochMult', { value: String(orig as string) })
  })

  it('非法模式值 → 动作失败', async () => {
    const r = await postJson('setMode', { key: 'rl.stream', value: 'yes' })
    expect(r.ok).toBe(false)
  })

  it('trainer 模式开关已退役：setMode(trainer.ppo) 响亮拒绝（防回流）', async () => {
    // 启动训练不选模式（2026-09-19）：执行面由 rl.hub_push + 登记节点推出来。
    // 留着这个键会让人以为「可以在这里选 pull/push」——必须响亮报错，不能静默忽略。
    const r = (await postJson('setMode', { key: 'trainer.ppo', value: 'push' })) as {
      ok: boolean
    }
    expect(r.ok).toBe(false)
  })

  it('busy 互斥：同 key 第二次调用 409', async () => {
    actions.busy.add('node:self')
    try {
      const r = (await postJson('setNodeEnabled', { id: 'self', enabled: true })) as {
        __status: number
      }
      expect(r.__status).toBe(409)
    } finally {
      actions.busy.delete('node:self')
    }
  })

  it('evalA 单槽被占 ⇒ 409（忙判在 spawn 之前：不真起 python）', async () => {
    actions.busy.add(EVAL_A_BUSY_KEY)
    try {
      const r = (await postJson('evalA', {
        course: 'c4-dodge',
        ckpt: 'nn-training/weights/c4-dodge.it27.json',
        iter: 27,
      })) as { __status: number; message: string }
      expect(r.__status).toBe(409)
      expect(r.message).toContain('已在运行')
    } finally {
      actions.busy.delete(EVAL_A_BUSY_KEY)
    }
  })

  it('evalBcEpoch 参数非法 ⇒ 400（不 spawn）', async () => {
    const r = (await postJson('evalBcEpoch', {
      course: 'c4-dodge',
      it: 2,
      epoch: 0,
    })) as { __status: number }
    expect(r.__status).toBe(400)
  })

  it('evalBcEpoch 同课程已有 eval ⇒ 409（忙判在 spawn 之前）', async () => {
    const key = evalBcBusyKey('c4-dodge')
    actions.busy.add(key)
    try {
      const r = (await postJson('evalBcEpoch', {
        course: 'c4-dodge',
        it: 2,
        epoch: 17,
      })) as { __status: number; message: string }
      expect(r.__status).toBe(409)
      expect(r.message).toContain('已有 BC eval')
    } finally {
      actions.busy.delete(key)
    }
  })

  it('setCourse 持久化；非法课程 409（不 process.exit）', async () => {
    const r = (await postJson('setCourse', { course: 'no-such-course-xyz' })) as {
      __status: number
      ok: boolean
    }
    expect(r.__status).toBe(409)
    expect(r.ok).toBe(false)
  })
})
