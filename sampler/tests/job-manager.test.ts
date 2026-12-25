/**
 * ad-hoc 作业管理器：预热、训练/容量准入、跨 job 公平、根 LRU。
 * 执行器用 stub，不 spawn 真进程（进程协议已在 job-runner.test.ts 覆盖）。
 */
import { describe, expect, it } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createJobManager,
  JobsError,
  pruneJobRoots,
  type JobRunner,
  type JobSpec,
} from '../agent/jobs'

const HASH = 'a'.repeat(64)
const JOB_A = 'a'.repeat(16) + '-' + 'b'.repeat(16)
const JOB_B = 'c'.repeat(16) + '-' + 'd'.repeat(16)

function makeEnv(run: (taskId: number) => Promise<void> = async () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-manager-'))
  const jobsDir = path.join(dir, 'jobs')
  const root = path.join(dir, 'bundle')
  fs.mkdirSync(path.join(root, 'tmp'), { recursive: true })
  fs.writeFileSync(path.join(root, 'tmp', 'entry.ts'), 'export function runOne() {}\n')
  const calls: string[] = []
  const runners = new Map<string, JobRunner>()
  const manager = createJobManager({
    bundles: { has: () => true, rootFor: () => root },
    jobsDir,
    allowJobs: true,
    maxConcurrent: 4,
    idleMs: 0,
    rootKeep: 5,
    createRunner: (spec: JobSpec) => {
      const runner: JobRunner = {
        async prewarm() {
          calls.push(`prewarm:${spec.jobId}`)
        },
        async run(task) {
          calls.push(`run:${spec.jobId}:${task.id}`)
          await run(task.id)
          return { ok: true, result: task.id }
        },
        recycleIdle: () => 0,
        shutdown: () => {},
        stats: () => ({ workers: 1, busy: 0, queued: 0 }),
      }
      runners.set(spec.jobId, runner)
      return runner
    },
    probeEntry: async () => null,
  })
  return { dir, jobsDir, manager, calls, runners }
}

function spec(jobId: string, workers = 1): JobSpec {
  return { jobId, bundleHash: HASH, entry: 'tmp/entry.ts', workers }
}

describe('JobManager 预热与准入', () => {
  it('create 后台预热（不阻塞创建）', async () => {
    const { manager, calls } = makeEnv()
    await manager.create(spec(JOB_A, 1))
    await Bun.sleep(1)
    expect(calls).toContain(`prewarm:${JOB_A}`)
  })

  it('训练忙 ⇒ training-busy 429（fail-closed）', async () => {
    const busy = createJobManager({
      bundles: { has: () => true, rootFor: () => '/tmp' },
      jobsDir: os.tmpdir(),
      allowJobs: true,
      maxConcurrent: 4,
      idleMs: 0,
      canStartJob: () => true,
      createRunner: () => {
        throw new Error('must not create')
      },
    })
    const err = await busy.create(spec(JOB_A)).catch((e: unknown) => e)
    expect(err).toMatchObject({
      code: 'training-busy',
      status: 429,
    })
  })

  it('新 job 超出全局 worker 预算 ⇒ job-capacity 429，不静默夹小', async () => {
    const { manager } = makeEnv()
    await manager.create(spec(JOB_A, 3))
    const err = await manager.create(spec(JOB_B, 2)).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(JobsError)
    expect(err).toMatchObject({
      code: 'job-capacity',
      status: 429,
    })
    expect(manager.list().map((job) => job.jobId)).toEqual([JOB_A])
  })

  it('两个 job 各跑一局：轮转分配，不让首 job 独占', async () => {
    const { manager, calls } = makeEnv()
    await manager.create(spec(JOB_A, 2))
    await manager.create(spec(JOB_B, 2))
    manager.submit(JOB_A, { id: 1, game: 0, seed: 1, params: {} })
    manager.submit(JOB_B, { id: 2, game: 0, seed: 2, params: {} })
    await Bun.sleep(1)
    expect(calls).toContain(`run:${JOB_A}:1`)
    expect(calls).toContain(`run:${JOB_B}:2`)
  })
})

describe('job 根 LRU', () => {
  it('保 active + 最近 keep 个；未知文件不动', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-roots-'))
    const ids = [JOB_A, JOB_B, 'e'.repeat(16) + '-' + 'f'.repeat(16)]
    for (const [i, id] of ids.entries()) {
      const p = path.join(dir, id)
      fs.mkdirSync(p, { recursive: true })
      const t = new Date(2020, 0, 1 + i)
      fs.utimesSync(p, t, t)
    }
    fs.writeFileSync(path.join(dir, 'keep-me.txt'), 'x')
    const removed = pruneJobRoots(dir, 1, [ids[0]!])
    expect(removed).toEqual([ids[1]!])
    expect(fs.existsSync(path.join(dir, ids[0]!))).toBe(true)
    expect(fs.existsSync(path.join(dir, ids[1]!))).toBe(false)
    expect(fs.existsSync(path.join(dir, ids[2]!))).toBe(true)
    expect(fs.existsSync(path.join(dir, 'keep-me.txt'))).toBe(true)
  })
})
