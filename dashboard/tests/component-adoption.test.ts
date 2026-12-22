/**
 * component-adoption.test.ts — 接管 / 重启孤儿进程（plan/dashboard-orphan-adoption）。
 *
 * 事故现场（2026-11-28）：旧 dashboard 留下的 self-node（8443）与 hub-server（8787）还活着，
 * 新 dashboard 的账本里没有它们 ⇒ 卡片「未启动」，点「启动」却回「已在运行」——死局。
 * 本文件钉住 plan §10 的四组判据：
 *
 *  A. `componentViews`：健康 × 账本 × 身份 的六种组合（`status` 枚举不变，新增字段只加不改）；
 *  B. `startComponent` 早退 = **接管**：身份通过 ⇒ 写账本 + `adopted:true`；身份失败 ⇒
 *     `code:'conflict'` + `canRestart:true`，账本一个字都不动；
 *  C. `pidHolderOf` 跨组件认领仍然拒绝（跨课错配比不修更糟，2026-09-17 前科）；
 *  D. `restartComponent`：真子进程 + 真端口，验「停旧 → 等端口 → 起新 → 账本」步骤完整，
 *     且并发第二次点击被 409 挡住（`guard` 串行）。
 *
 * 纪律：账本 / rl-config / 锁 / 心跳全部经 `BCITY_*` 重定向到临时目录；除 D 的假监听进程外
 * 不起任何真实组件（不 spawn python / bun agent）。
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import os from 'os'
import path from 'path'

const DIR = mkdtempSync(path.join(os.tmpdir(), 'bcity-adopt-'))
const REG_FILE = path.join(DIR, 'registry.json')
const CFG_FILE = path.join(DIR, 'rl-config.json')
const HB_FILE = path.join(DIR, 'trainer-heartbeat.json')
process.env.BCITY_REGISTRY_FILE = REG_FILE
process.env.BCITY_RL_CONFIG = CFG_FILE
process.env.BCITY_LOCKS_DIR = DIR
process.env.BCITY_TRAINER_HEARTBEAT = HB_FILE

import { pidAlive, portListen, waitUntil } from '../src/core/net'
import type { ComponentIdentity } from '../src/core/identity'
import { probeTrainerIdentity } from '../src/core/identity'
import { loadRegistry, saveAnyComponent } from '../src/core/registry'
import type { Component, Registry, RlConfig } from '../src/core/types'
import { busy, busySince, restartComponent, startComponent } from '../src/server/actions'
import { SELF_NODE_ENTRY } from '../src/stack/specs'
import { adoptHubServer, adoptSelfNode } from '../src/stack/hub'
import { componentViews, computeComponentHealth } from '../src/server/api/views'

const CFG = {
  version: 1,
  nodes: [
    {
      id: 'self',
      url: 'http://127.0.0.1:8443',
      authKey: 'self-key',
      concurrency: 4,
      enabled: true,
    },
  ],
  rl: { hub_port: 8787, agent_port: 8443, remote_token: 'rt' },
} as unknown as RlConfig

function writeRegistry(reg: Registry): void {
  writeFileSync(REG_FILE, JSON.stringify(reg), 'utf-8')
}

function writeCfg(cfg: RlConfig = CFG): void {
  writeFileSync(CFG_FILE, JSON.stringify(cfg), 'utf-8')
}

/** 身份夹具（默认「没拿不到任何证据」；按需覆盖）。 */
function ident(over: Partial<ComponentIdentity> = {}): ComponentIdentity {
  return {
    key: 'selfNode',
    pid: null,
    startedAt: null,
    source: null,
    entry: null,
    tokenFingerprint: null,
    note: null,
    reason: null,
    ...over,
  }
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

beforeAll(() => {
  writeCfg()
  writeRegistry({})
})

afterEach(() => {
  busy.clear()
  busySince.clear()
  writeRegistry({})
  rmSync(path.join(DIR, '.run_cluster.lock'), { force: true })
  rmSync(HB_FILE, { force: true })
  writeCfg()
})

afterAll(() => {
  rmSync(DIR, { recursive: true, force: true })
})

// ───────────────────────── A. componentViews 六种组合 ─────────────────────────

describe('A. componentViews：账本没条目 ≠ 没在运行', () => {
  const selfView = async (
    ledger: Registry,
    health: boolean | null,
    fetchImpl: () => Promise<Response>,
  ) => {
    writeRegistry(ledger)
    const views = await componentViews(
      CFG,
      '',
      new Map<Component, boolean | null>([['selfNode', health]]),
      { fetch: fetchImpl },
    )
    return views.find((v) => v.key === 'selfNode')!
  }

  it('健康 true + 无账本 + 自报身份 ⇒ running / 未接管 / 可接管', async () => {
    const v = await selfView({}, true, async () =>
      jsonResp({ ok: true, pid: 4242, startedAt: 1_700_000_000_000, entry: 'sampler-agent' }),
    )
    expect(v.status).toBe('running')
    expect(v.managed).toBe(false)
    expect(v.pid).toBe(4242)
    expect(v.pidSource).toBe('self-report')
    expect(v.startedAt).toBe(1_700_000_000_000)
    expect(v.adoptable).toBe(true)
    expect(v.detail).toContain('外部实例')
  })

  it('健康 true + 无账本 + 身份不可证 ⇒ running / 不可接管（只能重启）', async () => {
    const v = await selfView({}, true, async () => jsonResp({ error: 'not found' }, 404))
    expect(v.status).toBe('running')
    expect(v.managed).toBe(false)
    expect(v.adoptable).toBe(false)
    expect(v.detail).toContain('身份未通过')
  })

  it('健康 false + 无账本 ⇒ stopped（「从没起过」仍是 stopped）', async () => {
    const v = await selfView({}, false, async () => {
      throw new Error('不该探测')
    })
    expect(v.status).toBe('stopped')
    expect(v.managed).toBe(false)
    expect(v.adoptable).toBe(false)
    expect(v.detail).toBeNull()
  })

  it('健康 true + 账本活 ⇒ running / 已接管（不探身份）', async () => {
    const v = await selfView(
      { selfNode: { pid: process.pid, entry: SELF_NODE_ENTRY, startedAt: 123 } },
      true,
      async () => {
        throw new Error('已接管时不该再探身份')
      },
    )
    expect(v.status).toBe('running')
    expect(v.managed).toBe(true)
    expect(v.pidSource).toBe('registry')
    expect(v.startedAt).toBe(123)
    expect(v.adoptable).toBe(false)
    expect(v.detail).toBeNull()
  })

  it('健康 false + 账本活 ⇒ running（只信账本的旧行为保留）', async () => {
    const v = await selfView(
      { selfNode: { pid: process.pid, entry: SELF_NODE_ENTRY } },
      false,
      async () => {
        throw new Error('不该探测')
      },
    )
    expect(v.status).toBe('running')
    expect(v.managed).toBe(true)
  })

  it('健康 true + 账本 pid 死 ⇒ running / 未接管 / 可接管（自报 pid 上屏）', async () => {
    const v = await selfView(
      { selfNode: { pid: 999_999, entry: SELF_NODE_ENTRY } },
      true,
      async () => jsonResp({ ok: true, pid: 4242, entry: 'sampler-agent' }),
    )
    expect(v.status).toBe('running')
    expect(v.managed).toBe(false)
    expect(v.pid).toBe(4242)
    expect(v.pidSource).toBe('self-report')
    expect(v.adoptable).toBe(true)
  })

  it('健康 false + 账本 pid 死 ⇒ exited（登记还在、进程已死，语义不变）', async () => {
    const v = await selfView(
      { selfNode: { pid: 999_999, entry: SELF_NODE_ENTRY } },
      false,
      async () => {
        throw new Error('不该探测')
      },
    )
    expect(v.status).toBe('exited')
    expect(v.managed).toBe(false)
  })

  it('自报 pid 被别的条目认领 ⇒ 不可接管（跨组件错配不在这写）', async () => {
    writeRegistry({ cloudflareds: { '': { pid: 4242 } } })
    const views = await componentViews(
      CFG,
      '',
      new Map<Component, boolean | null>([['selfNode', true]]),
      {
        fetch: async () => jsonResp({ ok: true, pid: 4242, entry: 'sampler-agent' }),
      },
    )
    const v = views.find((x) => x.key === 'selfNode')!
    expect(v.adoptable).toBe(false)
    expect(v.detail).toContain('认领')
  })
})

// ───────────────────────── B. 启动 = 接管 ─────────────────────────

describe('B. startComponent：健康早退走接管', () => {
  it('selfNode：身份通过 ⇒ 写账本、adopted:true、不回「已在运行」', async () => {
    writeRegistry({})
    const r = await startComponent(
      'selfNode',
      { course: '' },
      {
        selfNodeHealthy: async () => true,
        adoptSelfNode: (cfg) =>
          adoptSelfNode(cfg, {
            identity: () =>
              ident({
                pid: process.pid,
                source: 'self-report',
                entry: 'sampler-agent',
                startedAt: 111,
              }),
          }),
      },
    )
    expect(r.ok).toBe(true)
    expect(r.adopted).toBe(true)
    expect(r.pid).toBe(process.pid)
    expect(r.message).toContain('已接管')
    const e = loadRegistry().selfNode
    expect(e?.pid).toBe(process.pid)
    expect(e?.startedAt).toBe(111)
  })

  it('selfNode：身份失败 ⇒ conflict + canRestart，账本不被污染', async () => {
    writeRegistry({})
    const r = await startComponent(
      'selfNode',
      { course: '' },
      {
        selfNodeHealthy: async () => true,
        adoptSelfNode: (cfg) =>
          adoptSelfNode(cfg, {
            identity: () => ident({ reason: '旧版本 agent 没有自报 pid' }),
          }),
      },
    )
    expect(r.ok).toBe(false)
    expect(r.code).toBe('conflict')
    expect(r.canRestart).toBe(true)
    expect(r.message).toContain('身份不明')
    expect(loadRegistry().selfNode).toBeUndefined()
  })

  it("hubServer：身份通过 ⇒ 写 hubServers[''] 账本（含 url）", async () => {
    writeRegistry({})
    const r = await startComponent(
      'hubServer',
      { course: '' },
      {
        hubServerHealthy: async () => true,
        adoptHubServer: (cfg) =>
          adoptHubServer(cfg, {
            identity: () =>
              ident({ key: 'hubServer', pid: 5151, source: 'self-report', entry: 'hub' }),
          }),
      },
    )
    expect(r.ok).toBe(true)
    expect(r.adopted).toBe(true)
    const e = loadRegistry().hubServers?.['']
    expect(e?.pid).toBe(5151)
    expect(e?.url).toContain(':8787')
  })

  it('hubServer：身份失败 ⇒ conflict，同一槽不留半个条目', async () => {
    writeRegistry({})
    const r = await startComponent(
      'hubServer',
      { course: '' },
      {
        hubServerHealthy: async () => true,
        adoptHubServer: (cfg) =>
          adoptHubServer(cfg, {
            identity: () => ident({ key: 'hubServer', reason: '旧版本 hub' }),
          }),
      },
    )
    expect(r.ok).toBe(false)
    expect(r.code).toBe('conflict')
    expect(loadRegistry().hubServers?.['']).toBeUndefined()
  })

  it('trainer：锁 + 心跳对得上 ⇒ 接管（不 spawn 第二个进程）', async () => {
    writeRegistry({})
    writeFileSync(
      path.join(DIR, '.run_cluster.lock'),
      `${process.pid}|python|${Math.floor(Date.now() / 1000)}`,
      'utf-8',
    )
    writeFileSync(HB_FILE, JSON.stringify({ pid: process.pid, ts: Date.now() / 1000 }), 'utf-8')
    const id = probeTrainerIdentity()
    expect(id.pid).toBe(process.pid)
    expect(id.reason).toBeNull()

    const r = await startComponent('trainingLoop', { course: '' })
    expect(r.ok).toBe(true)
    expect(r.adopted).toBe(true)
    expect(r.message).toContain('已接管')
    expect(loadRegistry().trainingLoops?.['']?.pid).toBe(process.pid)
  })

  it('trainer：锁被持但心跳缺失 ⇒ conflict（不是「未在运行」，更不 spawn）', async () => {
    writeRegistry({})
    writeFileSync(
      path.join(DIR, '.run_cluster.lock'),
      `${process.pid}|python|${Math.floor(Date.now() / 1000)}`,
      'utf-8',
    )
    const r = await startComponent('trainingLoop', { course: '' })
    expect(r.ok).toBe(false)
    expect(r.code).toBe('conflict')
    expect(r.canRestart).toBe(true)
    expect(r.message).toContain('身份未通过')
    expect(loadRegistry().trainingLoops?.['']).toBeUndefined()
  })
})

// ───────────────────────── C. 跨组件认领 ─────────────────────────

describe('C. pidHolderOf：同一 pid 被别的组件记着 ⇒ 拒绝', () => {
  it('hub 自报 pid 已被 selfNode 认领 ⇒ 不写账本', async () => {
    writeRegistry({ selfNode: { pid: 7777, entry: SELF_NODE_ENTRY } })
    const a = await adoptHubServer(CFG, {
      identity: () => ident({ key: 'hubServer', pid: 7777, source: 'self-report', entry: 'hub' }),
    })
    expect(a.status).toBe('conflict')
    expect(a.reason).toContain('selfNode')
    expect(loadRegistry().hubServers?.['']).toBeUndefined()
  })
})

// ───────────────────────── D′. 孤儿 trainer：账本没它，锁 + 心跳在 ─────────────────────────

describe('D′. 孤儿 trainer：账本没条目也不能画成「未启动」', () => {
  /** 锁 + 心跳两份证据（都是真路径：`BCITY_LOCKS_DIR` / `BCITY_TRAINER_HEARTBEAT` 已重定向）。 */
  const writeTrainerEvidence = (): void => {
    const ts = Math.floor(Date.now() / 1000)
    writeFileSync(path.join(DIR, '.run_cluster.lock'), `${process.pid}|python|${ts}`, 'utf-8')
    writeFileSync(HB_FILE, JSON.stringify({ pid: process.pid, ts }), 'utf-8')
  }

  it('锁 + 新鲜心跳 ⇒ 健康为真（不再是「账本 pid 死 = 不在跑」）', async () => {
    writeRegistry({})
    writeTrainerEvidence()
    const health = await computeComponentHealth(CFG, { probe: async () => false })
    expect(health.get('trainingLoop')).toBe(true)
  })

  it('只有锁、没有心跳 ⇒ 不判为在服务（不能凭一个可被复用的 pid 画绿）', async () => {
    writeRegistry({})
    const ts = Math.floor(Date.now() / 1000)
    writeFileSync(path.join(DIR, '.run_cluster.lock'), `${process.pid}|python|${ts}`, 'utf-8')
    const health = await computeComponentHealth(CFG, { probe: async () => false })
    expect(health.get('trainingLoop')).toBe(false)
  })

  it('视图：running / 未接管 / 可接管（pid 来自自证）', async () => {
    writeRegistry({})
    writeTrainerEvidence()
    const views = await componentViews(
      CFG,
      '',
      new Map<Component, boolean | null>([['trainingLoop', true]]),
    )
    const v = views.find((x) => x.key === 'trainingLoop')!
    expect(v.status).toBe('running')
    expect(v.managed).toBe(false)
    expect(v.adoptable).toBe(true)
    expect(v.pid).toBe(process.pid)
    expect(v.pidSource).toBe('heartbeat')
    expect(v.detail).toContain('外部实例')
  })
})

// ───────────────────────── D. 一键重启（真子进程 + 真端口） ─────────────────────────

/** 一个真监听子进程（模拟「账本里的旧实例」）：SIGTERM 即退，端口随之释放。 */
function spawnListener(port: number): ReturnType<typeof Bun.spawn> {
  return Bun.spawn(
    [
      process.execPath,
      '-e',
      `Bun.serve({ port: ${port}, hostname: '127.0.0.1', fetch: () => new Response('ok') }); setInterval(() => {}, 1000)`,
    ],
    { stdout: 'ignore', stderr: 'ignore' },
  )
}

/** 拿一个当前空闲的端口（Bun 自己分配，再关掉；竞态窗口只有一个 REST 请求那么大）。 */
async function freePort(): Promise<number> {
  const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('x') })
  const port = srv.port
  if (typeof port !== 'number') throw new Error('没能分配到端口')
  await srv.stop(true)
  return port
}

describe('D. restartComponent：停旧 → 等端口 → 起新 → 账本', () => {
  it('真子进程被停掉、新实例登记进账本、步骤完整', async () => {
    const port = await freePort()
    const cfg = { ...CFG, rl: { ...CFG.rl, agent_port: port } } as RlConfig
    writeCfg(cfg)
    const child = spawnListener(port)
    const pid = child.pid
    if (!pid) throw new Error('子进程没有 pid')
    expect(await waitUntil(() => portListen(port), 5000, 50)).toBe(true)

    writeRegistry({ selfNode: { pid, entry: SELF_NODE_ENTRY, startedAt: 1 } })
    const r = await restartComponent('selfNode', '', {
      identity: () => ident({ pid, source: 'self-report', entry: 'sampler-agent', startedAt: 1 }),
      start: async () => {
        // 假「新实例」：账本写本进程 pid（它一定活着，重启末步的读面才能上屏）。
        saveAnyComponent('selfNode', '', {
          pid: process.pid,
          entry: SELF_NODE_ENTRY,
          startedAt: Date.now(),
        })
        return { ok: true, message: 'fake self-node 已启动' }
      },
    })

    expect(r.ok).toBe(true)
    const steps = (r.steps ?? []).join('\n')
    expect(steps).toContain('身份校验通过')
    expect(steps).toContain('旧实例已停止')
    expect(steps).toContain(`端口 ${port} 已释放`)
    expect(steps).toContain('新实例已启动')
    expect(steps).toContain('账本已更新')

    expect(pidAlive(pid)).toBe(false)
    expect(loadRegistry().selfNode?.pid).toBe(process.pid)
    try {
      child.kill()
    } catch {
      /* 已经死了 */
    }
  })

  it('重复点击被 busy 串行（第二次 409，不会起第二个实例）', async () => {
    const port = await freePort()
    const cfg = { ...CFG, rl: { ...CFG.rl, agent_port: port } } as RlConfig
    writeCfg(cfg)
    const child = spawnListener(port)
    const pid = child.pid
    if (!pid) throw new Error('子进程没有 pid')
    expect(await waitUntil(() => portListen(port), 5000, 50)).toBe(true)
    writeRegistry({ selfNode: { pid, entry: SELF_NODE_ENTRY } })

    const io = {
      identity: () => ident({ pid, source: 'self-report' as const, entry: 'sampler-agent' }),
      start: async () => {
        saveAnyComponent('selfNode', '', { pid: process.pid, entry: SELF_NODE_ENTRY })
        return { ok: true, message: 'fake' }
      },
    }
    const first = restartComponent('selfNode', '', io)
    const second = restartComponent('selfNode', '', io)
    // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun async matcher is thenable at runtime
    await expect(second).rejects.toThrow('动作进行中')
    expect((await first).ok).toBe(true)
    try {
      child.kill()
    } catch {
      /* 已停止 */
    }
  })

  it('身份未通过的 pid 不自动强杀（步骤流说明卡在哪）', async () => {
    writeRegistry({})
    const r = await restartComponent('selfNode', '', {
      // pid 活着（本进程）但身份未通过，且它**不在账本**里 ⇒ 不能动它（可能是别的程序）。
      identity: () => ident({ pid: process.pid, reason: '旧版本 agent' }),
    })
    expect(r.ok).toBe(false)
    expect((r.steps ?? []).join('\n')).toContain('身份未通过')
    expect(r.message).toContain('重启取消')
    // 没被误杀：本进程仍然活着（这条断言就是这个用例的全部意义）。
    expect(pidAlive(process.pid)).toBe(true)
  })
})
