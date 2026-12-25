/**
 * ad-hoc 作业注册表 + 单局调度（节点侧）。
 *
 * 生命周期（plan/ad-hoc-sim-jobs.plan.md §5）：
 *   `POST /v1/job` 建 job（代码根来自 bundle 仓库，可写根 `jobs/<jobId>/`）→
 *   `POST /v1/job/task` 入队（同 task.id 幂等，返回稳定 token）→
 *   `GET /v1/job/result` 轮询结果（200 完成 / 202 在跑 / 404 未知）。
 *
 * 这里不 spawn 进程：执行器由 `createRunner` 注入（生产 = `job-runner.ts` 的常驻池，
 * 测试 = 直接 resolve 的 stub）。训练优先/准入在 route 层判，本模块只守作业自己的预算。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { BundleStore } from './dev-bundles'
import { validateEntryPath } from '../code-snapshot'

export type JobsErrorCode =
  | 'jobs-disabled'
  | 'bad-request'
  | 'bad-job'
  | 'job-conflict'
  | 'bundle-missing'
  | 'entry-contract'
  | 'unknown-job'
  | 'bad-task'
  | 'job-capacity'
  | 'training-busy'
export class JobsError extends Error {
  readonly code: JobsErrorCode
  readonly status: number

  constructor(code: JobsErrorCode, message: string, status: number) {
    super(message)
    this.name = 'JobsError'
    this.code = code
    this.status = status
  }
}

export interface JobTask {
  id: number
  game: number
  seed: number
  stage?: number
  params: Record<string, string>
  workDir?: string
}

export type JobTaskResult = { ok: true; result: unknown } | { ok: false; error: string }

export interface JobRunner {
  run(task: JobTask): Promise<JobTaskResult>
  /** 后台铺满本 job 的 worker（不阻塞 create 响应）。 */
  prewarm?(): Promise<void>
  /** 训练任务到达：只回收空闲 worker，在飞不杀。 */
  recycleIdle?(): number
  shutdown(): void
  stats(): { workers: number; busy: number; queued: number; stopped?: boolean }
}

export interface JobSpec {
  jobId: string
  bundleHash: string
  entry: string
  workers: number
  /** 每 N 局换一个 worker（0 = 不主动换）；防长驻进程的内存/模块状态漂移。 */
  freshEvery?: number
}

export interface JobSummary {
  jobId: string
  bundleHash: string
  entry: string
  workers: number
  freshEvery: number
  queued: number
  running: number
  done: number
  failed: number
  createdAt: number
  lastUsedAt: number
  /** worker 连败熔断：停止补位，在飞完成；GET /v1/status 可见。 */
  breakerStopped: boolean
}

export type JobPoll =
  | { state: 'done'; id: number; ok: true; result: unknown; elapsedMs: number }
  | { state: 'done'; id: number; ok: false; error: string; elapsedMs: number }
  | { state: 'running'; id: number; elapsedMs: number }

export interface JobManager {
  create(spec: JobSpec): Promise<JobSummary>
  submit(jobId: string, task: unknown): { token: string; status: 'accepted' | 'running' | 'done' }
  poll(jobId: string, token: string): JobPoll
  get(jobId: string): JobSummary | null
  list(): JobSummary[]
  remove(jobId: string): boolean
  sweep(nowMs?: number): number
  recycleIdle(): number
  shutdown(): void
}

interface TaskState {
  task: JobTask
  token: string
  status: 'queued' | 'running' | 'done'
  startedAt: number
  elapsedMs: number
  outcome?: JobTaskResult
}

interface RunningJob {
  spec: JobSpec
  root: string
  workDir: string
  runner: JobRunner
  createdAt: number
  lastUsedAt: number
  byId: Map<number, TaskState>
  byToken: Map<string, TaskState>
  queue: TaskState[]
  running: number
  done: number
  failed: number
}

export interface JobManagerOptions {
  bundles: Pick<BundleStore, 'has' | 'rootFor'>
  jobsDir: string
  allowJobs: boolean
  /** 全局同时执行的上限（训练让路后 job 可用的 CPU 预算）。 */
  maxConcurrent: number
  /** 作业闲置回收（0 = 关）。 */
  idleMs: number
  now?: () => number
  log?: (line: string) => void
  /** 训练租约/在飞训练检查；创建 job 时 fail-closed。 */
  canStartJob?: () => boolean
  /** 非活跃 job 根保留个数（默认 5）。 */
  rootKeep?: number
  createRunner: (spec: JobSpec & { root: string; workDir: string }) => JobRunner
  /** 入口契约探针：返回错误串（无 runOne/import 失败），null = 合法。 */
  probeEntry?: (root: string, entry: string) => Promise<string | null>
}

const JOB_ID_RE = /^[0-9a-f]{16}-[0-9a-f]{16}$/

function assertSafeInt(value: unknown, name: string, min = 0): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min)
    throw new JobsError('bad-task', `${name} must be a safe integer >= ${min}`, 400)
}

/** 任务形状校验（route 层与测试共用；重复 id 在 submit 时按幂等处理）。 */
export function validateJobTask(raw: unknown): JobTask {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
    throw new JobsError('bad-task', 'task must be an object', 400)
  const obj = raw as Record<string, unknown>
  assertSafeInt(obj.id, 'task.id')
  assertSafeInt(obj.game, 'task.game')
  assertSafeInt(obj.seed, 'task.seed')
  if (obj.stage !== undefined && obj.stage !== null) assertSafeInt(obj.stage, 'task.stage')
  const params = obj.params ?? {}
  if (params === null || typeof params !== 'object' || Array.isArray(params))
    throw new JobsError('bad-task', 'task.params must be an object', 400)
  const cleanParams: Record<string, string> = {}
  for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
    if (!key || typeof value !== 'string')
      throw new JobsError('bad-task', 'task.params must be string→string', 400)
    cleanParams[key] = value
  }
  return {
    id: obj.id,
    game: obj.game,
    seed: obj.seed,
    ...(obj.stage === undefined || obj.stage === null ? {} : { stage: obj.stage }),
    params: cleanParams,
  }
}

/** 入口必须是 bundle 根内的普通文件（`..`/绝对路径/symlink 一律拒绝）。 */
export function validateJobEntry(root: string, entry: string): string {
  const rel = validateEntryPath(entry)
  const abs = path.resolve(root, rel)
  const realRoot = fs.realpathSync(root)
  let real: string
  try {
    real = fs.realpathSync(abs)
  } catch {
    throw new JobsError('entry-contract', `entry not found in bundle: ${entry}`, 422)
  }
  const relative = path.relative(realRoot, real)
  if (relative.startsWith('..') || path.isAbsolute(relative))
    throw new JobsError('entry-contract', `entry escapes bundle: ${entry}`, 422)
  if (!fs.statSync(real).isFile())
    throw new JobsError('entry-contract', `entry is not a file: ${entry}`, 422)
  return real
}

/**
 * 启动孤儿清理：作业注册表为空时，`jobs/` 下的作业根全是上次进程的残留（可写根里可能有
 * 半局结果/临时文件，不能当缓存复用）。只删合法 jobId 目录，未知文件留给运维。
 */
export function sweepOrphanJobRoots(
  jobsDir: string,
  protectedIds: Iterable<string> = [],
  log?: (line: string) => void,
): string[] {
  const pinned = new Set(protectedIds)
  let names: string[]
  try {
    names = fs.readdirSync(jobsDir)
  } catch {
    return []
  }
  const removed = names.filter((name) => JOB_ID_RE.test(name) && !pinned.has(name)).sort()
  for (const name of removed) {
    try {
      fs.rmSync(path.join(jobsDir, name), { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
  if (removed.length > 0) log?.(`[sampler-agent] swept ${removed.length} orphan job root(s)`)
  return removed
}

/** 运行期 job 根 LRU：保 active job + 最近 K 个（按 mtime），未知文件不动。 */
export function pruneJobRoots(
  jobsDir: string,
  keep = 5,
  protectedIds: Iterable<string> = [],
): string[] {
  if (!Number.isInteger(keep) || keep < 0) return []
  const pinned = new Set(protectedIds)
  let names: string[]
  try {
    names = fs.readdirSync(jobsDir)
  } catch {
    return []
  }
  const dirs = names
    .filter((name) => JOB_ID_RE.test(name) && !pinned.has(name))
    .map((name) => {
      let mtimeMs = 0
      try {
        mtimeMs = fs.statSync(path.join(jobsDir, name)).mtimeMs
      } catch {
        /* raced away */
      }
      return { name, mtimeMs }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  const remove = dirs.slice(keep).map((dir) => dir.name)
  for (const name of remove) {
    try {
      fs.rmSync(path.join(jobsDir, name), { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
  return remove.sort()
}

export function createJobManager(opts: JobManagerOptions): JobManager {
  const now = opts.now ?? (() => Date.now())
  const log = opts.log ?? (() => {})
  const jobs = new Map<string, RunningJob>()
  const rootKeep = opts.rootKeep ?? 5
  let activeRuns = 0
  let cursor = 0

  function summary(job: RunningJob): JobSummary {
    return {
      jobId: job.spec.jobId,
      bundleHash: job.spec.bundleHash,
      entry: job.spec.entry,
      workers: job.spec.workers,
      freshEvery: job.spec.freshEvery ?? 0,
      queued: job.queue.length,
      running: job.running,
      done: job.done,
      failed: job.failed,
      createdAt: job.createdAt,
      lastUsedAt: job.lastUsedAt,
      breakerStopped: job.runner.stats().stopped === true,
    }
  }

  function dispatchOne(job: RunningJob): void {
    const state = job.queue.shift()!
    state.status = 'running'
    state.startedAt = now()
    job.running++
    activeRuns++
    const started = state.startedAt
    void job.runner
      .run(state.task)
      .catch((e: unknown): JobTaskResult => ({
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      }))
      .then((outcome) => {
        state.status = 'done'
        state.outcome = outcome
        state.elapsedMs = now() - started
        job.running--
        activeRuns--
        if (outcome.ok) job.done++
        else job.failed++
        job.lastUsedAt = now()
        pumpAll()
      })
  }

  /**
   * 全局轮转：每 job 最多 ceil(totalSlots/jobs) 个活跃槽，从上次位置继续，
   * 防止首个 job 把 activeRuns 吃满后把其它 job 饿死。
   */
  function pumpAll(): void {
    if (activeRuns >= opts.maxConcurrent) return
    const list = [...jobs.values()]
    if (list.length === 0) return
    const fairCap = Math.max(1, Math.ceil(opts.maxConcurrent / Math.max(1, list.length)))
    let progressed = true
    while (progressed && activeRuns < opts.maxConcurrent) {
      progressed = false
      for (let offset = 0; offset < list.length && activeRuns < opts.maxConcurrent; offset++) {
        const job = list[(cursor + offset) % list.length]
        if (!job.queue.length) continue
        if (job.running >= Math.min(job.spec.workers, fairCap)) continue
        dispatchOne(job)
        cursor = (cursor + offset + 1) % list.length
        progressed = true
      }
    }
    // 公平上限之外还有空槽：轮转吃掉剩余（小 job 不浪费大 job 的预算）。
    while (activeRuns < opts.maxConcurrent) {
      let extra = false
      for (let offset = 0; offset < list.length && activeRuns < opts.maxConcurrent; offset++) {
        const job = list[(cursor + offset) % list.length]
        if (!job.queue.length || job.running >= job.spec.workers) continue
        dispatchOne(job)
        cursor = (cursor + offset + 1) % list.length
        extra = true
        break
      }
      if (!extra) break
    }
  }

  function requireJob(jobId: string): RunningJob {
    const job = jobs.get(jobId)
    if (!job) throw new JobsError('unknown-job', `unknown job ${jobId}`, 404)
    return job
  }

  return {
    async create(spec) {
      if (opts.canStartJob?.())
        throw new JobsError(
          'training-busy',
          'training is active; ad-hoc job creation is paused',
          429,
        )
      if (!opts.allowJobs)
        throw new JobsError(
          'jobs-disabled',
          'ad-hoc jobs are disabled on this node; start sampler-agent with --allow-jobs',
          403,
        )
      if (!spec || typeof spec !== 'object')
        throw new JobsError('bad-request', 'job spec must be an object', 400)
      if (!JOB_ID_RE.test(spec.jobId ?? ''))
        throw new JobsError('bad-job', 'jobId must be <16hex>-<16hex>', 400)
      if (!/^[0-9a-f]{64}$/.test(spec.bundleHash ?? ''))
        throw new JobsError('bad-job', 'bundleHash must be 64 lowercase hex', 400)
      if (!Number.isSafeInteger(spec.workers) || spec.workers < 1)
        throw new JobsError('bad-job', 'workers must be a positive integer', 400)
      const freshEvery = spec.freshEvery ?? 0
      if (!Number.isSafeInteger(freshEvery) || freshEvery < 0)
        throw new JobsError('bad-job', 'freshEvery must be a safe integer >= 0', 400)
      if (!opts.bundles.has(spec.bundleHash))
        throw new JobsError('bundle-missing', `bundle not uploaded: ${spec.bundleHash}`, 409)

      const existing = jobs.get(spec.jobId)
      if (existing) {
        if (existing.spec.bundleHash === spec.bundleHash && existing.spec.entry === spec.entry) {
          existing.lastUsedAt = now()
          return summary(existing)
        }
        throw new JobsError('job-conflict', `job ${spec.jobId} exists with another bundle`, 409)
      }

      const root = opts.bundles.rootFor(spec.bundleHash)
      const entry = validateEntryPath(spec.entry)
      validateJobEntry(root, entry)
      if (opts.probeEntry) {
        const error = await opts.probeEntry(root, entry)
        if (error) throw new JobsError('entry-contract', error, 422)
      }

      const workers = Math.max(1, Math.min(spec.workers, Math.max(1, opts.maxConcurrent)))
      const committed = [...jobs.values()].reduce((sum, job) => sum + job.spec.workers, 0)
      if (committed + workers > opts.maxConcurrent)
        throw new JobsError(
          'job-capacity',
          `job capacity exceeded: ${committed}+${workers} > ${opts.maxConcurrent}`,
          429,
        )
      const workDir = path.join(opts.jobsDir, spec.jobId)
      fs.mkdirSync(workDir, { recursive: true })
      const frozen: JobSpec = { ...spec, entry, workers, freshEvery }
      const job: RunningJob = {
        spec: frozen,
        root,
        workDir,
        runner: opts.createRunner({ ...frozen, root, workDir }),
        createdAt: now(),
        lastUsedAt: now(),
        byId: new Map(),
        byToken: new Map(),
        queue: [],
        running: 0,
        done: 0,
        failed: 0,
      }
      jobs.set(spec.jobId, job)
      // 预热不阻塞 create；失败只影响首波（任务路径仍会惰性 spawn）。
      if (job.runner.prewarm)
        void job.runner
          .prewarm()
          .catch((e: unknown) =>
            log(
              `[sampler-agent] job ${spec.jobId} prewarm failed: ${
                e instanceof Error ? e.message : String(e)
              }`,
            ),
          )
      log(
        `[sampler-agent] job ${spec.jobId} created bundle=${spec.bundleHash.slice(0, 16)}… ` +
          `entry=${entry} workers=${workers}`,
      )
      return summary(job)
    },

    submit(jobId, rawTask: unknown) {
      const job = requireJob(jobId)
      const task = validateJobTask(rawTask)
      const existing = job.byId.get(task.id)
      if (existing) {
        // 同 (jobId,id) 幂等：不重复跑，回同一 token —— 协调器重试/双发都安全。
        // 但同 id 换了 payload 必须响亮失败，否则会把旧结果当成新任务的结果回出去。
        const prev = existing.task
        if (
          prev.game !== task.game ||
          prev.seed !== task.seed ||
          prev.stage !== task.stage ||
          JSON.stringify(prev.params) !== JSON.stringify(task.params)
        )
          throw new JobsError('bad-task', `task id ${task.id} reused with a different payload`, 409)
        job.lastUsedAt = now()
        return {
          token: existing.token,
          status:
            existing.status === 'done'
              ? 'done'
              : existing.status === 'running'
                ? 'running'
                : 'accepted',
        }
      }
      const token = `${jobId}:${task.id}`
      const state: TaskState = {
        // workDir 由节点填，入口不要假设跨节点可移植。
        task: { ...task, workDir: job.workDir },
        token,
        status: 'queued',
        startedAt: 0,
        elapsedMs: 0,
      }
      job.byId.set(task.id, state)
      job.byToken.set(token, state)
      job.queue.push(state)
      job.lastUsedAt = now()
      pumpAll()
      return { token, status: 'accepted' }
    },

    poll(jobId, token) {
      const job = requireJob(jobId)
      const state = job.byToken.get(token)
      if (!state) throw new JobsError('unknown-job', `unknown task token ${token}`, 404)
      job.lastUsedAt = now()
      if (state.status !== 'done') {
        return {
          state: 'running',
          id: state.task.id,
          elapsedMs: now() - (state.startedAt || now()),
        }
      }
      const outcome = state.outcome ?? { ok: false as const, error: 'missing outcome' }
      if (outcome.ok)
        return {
          state: 'done',
          id: state.task.id,
          ok: true,
          result: outcome.result,
          elapsedMs: state.elapsedMs,
        }
      return {
        state: 'done',
        id: state.task.id,
        ok: false,
        error: outcome.error,
        elapsedMs: state.elapsedMs,
      }
    },

    get(jobId) {
      const job = jobs.get(jobId)
      return job ? summary(job) : null
    },

    list: () => [...jobs.values()].map(summary),

    remove(jobId) {
      const job = jobs.get(jobId)
      if (!job) return false
      job.runner.shutdown()
      for (const state of job.queue)
        state.outcome = { ok: false, error: 'job deleted before dispatch' }
      jobs.delete(jobId)
      try {
        fs.rmSync(job.workDir, { recursive: true, force: true })
      } catch {
        /* best effort */
      }
      pruneJobRoots(opts.jobsDir, rootKeep, jobs.keys())
      log(`[sampler-agent] job ${jobId} removed`)
      return true
    },

    sweep(nowMs = now()) {
      if (opts.idleMs <= 0) return 0
      let removed = 0
      for (const job of Array.from(jobs.values())) {
        if (job.running > 0 || job.queue.length > 0) continue
        if (nowMs - job.lastUsedAt < opts.idleMs) continue
        // 回收池但保留根：再来任务可重建；显式 DELETE 才清根。
        job.runner.shutdown()
        jobs.delete(job.spec.jobId)
        removed++
      }
      if (removed > 0) {
        pruneJobRoots(opts.jobsDir, rootKeep, jobs.keys())
        log(`[sampler-agent] job idle reaped ×${removed}`)
      }
      return removed
    },

    recycleIdle() {
      let removed = 0
      for (const job of jobs.values()) removed += job.runner.recycleIdle?.() ?? 0
      if (removed > 0) log(`[sampler-agent] recycled ${removed} idle job worker(s) for training`)
      return removed
    },

    shutdown() {
      for (const job of jobs.values()) job.runner.shutdown()
      jobs.clear()
    },
  }
}
