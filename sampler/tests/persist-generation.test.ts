/**
 * activeCode generation 接线（训练侧 dev 快照切换）：
 *   - 新 worker 的 cwd / 入口来自**当前** generation；
 *   - 切代码后空闲旧 worker 立即回收；
 *   - 在飞旧 worker 不 mid-game 杀，标记 retire，这一局结算后回收；
 *   - 新任务只发给新 generation（旧 worker 即使还活着也不接单）。
 *
 * spawn 注入假 child（EventEmitter + 假 stdin），不启动真实导出器。
 */
import { describe, expect, it } from 'bun:test'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createActiveCodeStore } from '../agent/active-code'
import { createPersistRuntime } from '../agent/persist-runtime'

interface FakeChild extends EventEmitter {
  stdout: EventEmitter & { setEncoding(enc: string): void }
  stderr: EventEmitter & { setEncoding(enc: string): void }
  stdin: { write(chunk: string): void }
  kill(signal?: string): void
  pid: number
}

interface SpawnRecord {
  cmd: string
  args: string[]
  cwd: string
  child: FakeChild
}

function makeChild(spawns: SpawnRecord[], writes: string[], kills: string[]): FakeChild {
  const child = new EventEmitter() as FakeChild
  const stdout = new EventEmitter() as FakeChild['stdout']
  stdout.setEncoding = () => {}
  const stderr = new EventEmitter() as FakeChild['stderr']
  stderr.setEncoding = () => {}
  child.stdout = stdout
  child.stderr = stderr
  child.stdin = {
    write: (chunk: string) => {
      writes.push(chunk)
    },
  }
  child.kill = (signal?: string) => {
    kills.push(signal ?? 'SIGTERM')
  }
  child.pid = 1000 + spawns.length
  return child
}

function tempGameDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persist-gen-'))
  fs.writeFileSync(path.join(dir, '_result.pack'), 'pack')
  return dir
}

function harness(workers = 1) {
  const active = createActiveCodeStore({
    generation: 0,
    root: '/repo-a',
    codeHash: 'a'.repeat(64),
    source: 'repo',
  })
  const spawns: SpawnRecord[] = []
  const writes: string[] = []
  const kills: string[] = []
  const runtime = createPersistRuntime({
    workers,
    poolFloor: 1,
    poolIdleMs: 0,
    enabled: true,
    prewarmEnabled: true,
    activeCode: () => active.current(),
    launch: (code) => ({
      cmd: 'bun',
      argv: [path.join(code.root, 'tools/sim/serve-any.ts')],
      engine: 'bun',
    }),
    log: () => {},
    spawn: ((cmd: string, args: string[], opts: { cwd: string }) => {
      const child = makeChild(spawns, writes, kills)
      spawns.push({ cmd, args, cwd: opts.cwd, child })
      return child
    }) as never,
  })
  return { active, spawns, writes, kills, runtime }
}

async function tick(): Promise<void> {
  await Bun.sleep(2)
}

describe('persist pool 的 activeCode generation', () => {
  it('预热 worker 使用当前 generation 的代码根', async () => {
    const h = harness()
    const prewarm = h.runtime.prewarm()
    await tick()
    expect(h.spawns).toHaveLength(1)
    expect(h.spawns[0]!.cwd).toBe('/repo-a')
    h.spawns[0]!.child.stdout.emit('data', '__SERVE_READY__\n')
    await prewarm
    expect(h.runtime.stats()).toMatchObject({ size: 1, ready: 1, readyCurrent: 1 })
  })

  it('预热与任务惰性 spawn 共用串行门：前一个 ready 前不并行 fork', async () => {
    const h = harness(2)
    const first = h.runtime.run('rollout', ['tools/sim/serve-any.ts'], tempGameDir())
    await tick()
    expect(h.spawns).toHaveLength(1)
    expect(h.writes).toHaveLength(1)

    // 第一个 worker 还没 ready：第二个任务与预热都要 spawn，只能排队。
    const second = h.runtime.run('rollout', ['tools/sim/serve-any.ts'], tempGameDir())
    const warm = h.runtime.prewarm(2)
    await tick()
    expect(h.spawns).toHaveLength(1)

    h.spawns[0]!.child.stdout.emit('data', '__SERVE_READY__\n')
    await tick()
    expect(h.spawns).toHaveLength(2)
    expect(h.writes).toHaveLength(2)

    // 第二个 worker 就绪后预热发现目标已满，不再多 spawn。
    h.spawns[1]!.child.stdout.emit('data', '__SERVE_READY__\n')
    await warm
    expect(h.spawns).toHaveLength(2)

    h.spawns[0]!.child.stdout.emit('data', '__SERVE_OK__\n')
    h.spawns[1]!.child.stdout.emit('data', '__SERVE_OK__\n')
    expect((await first).outcome).toBe('ok')
    expect((await second).outcome).toBe('ok')
  })

  it('切代码重置补位熔断：连败停补位 ⇒ resetBreaker 后重新允许补位', () => {
    const h = harness()
    for (let i = 0; i < 3; i++) h.runtime.notePoolFailure()
    expect(h.runtime.stats()).toMatchObject({ failStreak: 3, stopped: true })
    h.runtime.resetBreaker()
    expect(h.runtime.stats()).toMatchObject({ failStreak: 0, stopped: false })
  })

  it('同一 generation 的第二批任务复用空闲 worker，不新增 spawn', async () => {
    const h = harness()
    const warm = h.runtime.prewarm(1)
    await tick()
    h.spawns[0]!.child.stdout.emit('data', '__SERVE_READY__\n')
    await warm

    const first = h.runtime.run('rollout', ['tools/sim/serve-any.ts'], tempGameDir())
    await tick()
    expect(h.spawns).toHaveLength(1)
    h.spawns[0]!.child.stdout.emit('data', '__SERVE_OK__\n')
    expect((await first).outcome).toBe('ok')

    const second = h.runtime.run('rollout', ['tools/sim/serve-any.ts'], tempGameDir())
    await tick()
    expect(h.spawns).toHaveLength(1)
    expect(h.writes).toHaveLength(2)
    h.spawns[0]!.child.stdout.emit('data', '__SERVE_OK__\n')
    expect((await second).outcome).toBe('ok')
  })

  it('prewarm(0) 不 spawn（X-Prewarm-Workers: 0 的降档路径）', async () => {
    const h = harness()
    await h.runtime.prewarm(0)
    expect(h.spawns).toHaveLength(0)
    expect(h.runtime.stats().size).toBe(0)
  })

  it('切代码：空闲旧 worker 立即回收，新预热使用新根', async () => {
    const h = harness()
    const first = h.runtime.prewarm()
    await tick()
    h.spawns[0]!.child.stdout.emit('data', '__SERVE_READY__\n')
    await first

    const code = h.active.activate({ root: '/repo-b', codeHash: 'b'.repeat(64) })
    expect(code.generation).toBe(1)
    expect(h.runtime.recycleStale()).toBe(1)
    expect(h.kills).toHaveLength(1)

    const second = h.runtime.prewarm()
    await tick()
    expect(h.spawns).toHaveLength(2)
    expect(h.spawns[1]!.cwd).toBe('/repo-b')
    h.spawns[1]!.child.stdout.emit('data', '__SERVE_READY__\n')
    await second
  })

  it('在飞旧 worker 不 mid-game 杀；结算后回收，新任务只发新 generation', async () => {
    const h = harness()
    const prewarm = h.runtime.prewarm()
    await tick()
    const oldChild = h.spawns[0]!.child
    oldChild.stdout.emit('data', '__SERVE_READY__\n')
    await prewarm

    const oldRun = h.runtime.run('rollout', ['tools/sim/serve-any.ts'], tempGameDir())
    await tick()
    expect(h.writes).toHaveLength(1)

    h.active.activate({ root: '/repo-b', codeHash: 'b'.repeat(64) })
    // 在飞 ⇒ 只标记 retire，不杀。
    expect(h.runtime.recycleStale()).toBe(1)
    expect(h.kills).toHaveLength(0)

    // 新任务：旧 worker 忙且 retire ⇒ 起一个新 generation 的 worker，而不是等旧局。
    const newRun = h.runtime.run('rollout', ['tools/sim/serve-any.ts'], tempGameDir())
    await tick()
    expect(h.spawns).toHaveLength(2)
    expect(h.spawns[1]!.cwd).toBe('/repo-b')
    const newChild = h.spawns[1]!.child
    newChild.stdout.emit('data', '__SERVE_READY__\n')
    await tick()
    expect(h.writes).toHaveLength(2)

    newChild.stdout.emit('data', '__SERVE_OK__\n')
    expect((await newRun).outcome).toBe('ok')

    // 旧局结算：worker 已 retire ⇒ 回收；旧代码的结果仍可返回，但不接新任务。
    oldChild.stdout.emit('data', '__SERVE_OK__\n')
    expect((await oldRun).outcome).toBe('ok')
    expect(h.kills.length).toBeGreaterThanOrEqual(1)
    await tick()
    expect(h.runtime.stats().size).toBe(1)
  })
})

// 源级钉子（plan/dev-code-snapshot.plan.md §10.2）：spawn 的 cwd 必须来自当前
// activeCode.root，而 /v1/ping 的 codeHash 不再是 memoizedCodeHash 的直接来源。
describe('activeCode.root 与 memoizedCodeHash 的接线边界（源级钉子）', () => {
  const SRC = (rel: string): string =>
    fs.readFileSync(path.join(import.meta.dir, '..', rel), 'utf8')

  it('persistSpawn 与一次性 spawn 都从 activeCode.root 取 cwd', () => {
    const persist = SRC('agent/persist-runtime.ts')
    expect(persist).toContain('const code = opts.activeCode()')
    expect(persist).toContain('cwd: code.root')

    const taskRun = SRC('agent/task-run.ts')
    expect(taskRun).toContain('cwd: deps.codeRoot()')
    const agent = SRC('sampler-agent.ts')
    expect(agent).toContain('codeRoot: () => activeCode.current().root')
  })

  it('/v1/ping 的 codeHash 读 activeCode；agentCodeHash 才读 memoizedCodeHash', () => {
    const agent = SRC('sampler-agent.ts')
    const factsStart = agent.indexOf('createAgentFacts({')
    expect(factsStart).toBeGreaterThan(0)
    const facts = agent.slice(factsStart, factsStart + 600)
    expect(facts).toContain('codeHash: () => activeCode.current().codeHash')
    expect(facts).toContain('agentCodeHash: memoizedCodeHash')
    expect(facts).not.toContain('codeHash: memoizedCodeHash')
    const identityStart = agent.indexOf('const instanceIdentity')
    expect(agent.slice(identityStart, identityStart + 300)).toContain(
      'codeHash: () => activeCode.current().codeHash',
    )
  })
})
