/**
 * ad-hoc 作业的常驻 worker 池（节点侧真实执行器）。
 *
 * 协议与训练侧的 `serve-loop` 同构，但**按单局**回传结果：
 *   spawn: `bun <root>/tools/sim/sim-job-serve.ts --serve`，cwd = bundle 根，
 *          env `SIM_JOB_ENTRY=<repo 相对入口>`；
 *   stdin: 每行 `{"task":{...}}`；
 *   stdout: `__SERVE_READY__`（就绪）→ `__JOB_RESULT__ <json>`（本局结果）→ `__SERVE_OK__`（结算）。
 *
 * 纪律：一局失败不杀 worker（`sim-job-serve` 捕获 runOne 异常并回 ok:false）；worker 崩溃/
 * 超时才回收。入口契约在 `/v1/job` 建作业时用 `--check` 探一次（`probeJobEntry`）。
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import type { JobRunner, JobTask, JobTaskResult } from './jobs'

export const JOB_TASK_TIMEOUT_MS = 600_000
export const JOB_READY_TIMEOUT_MS = 60_000
export const JOB_PROBE_TIMEOUT_MS = 20_000
const JOB_DRY_SPAWN_LIMIT = 3
/** 连续 worker 启动失败阈值：到线停补位（在飞完成）。 */
export const JOB_BREAKER_LIMIT = 3

interface PendingTask {
  resolve: (outcome: JobTaskResult) => void
  timer: ReturnType<typeof setTimeout>
}

interface Slot {
  child: ChildProcess
  ready: Promise<boolean>
  markReady: (ok: boolean) => void
  readyState: 'pending' | 'ready' | 'dead'
  everReady: boolean
  buf: string
  errTail: string
  busy: boolean
  /** 本 worker 已结算的局数（`--fresh-every` 到线就换新进程）。 */
  completed: number
  result: JobTaskResult | null
  pending: PendingTask | null
  retired: boolean
}

export interface JobRunnerOptions {
  root: string
  entry: string
  jobId: string
  workers: number
  /** 每 N 局杀一次 worker（0 = 关）；只在任务结算后换，不 mid-game。 */
  freshEvery?: number
  /** 训练忙时禁止新建 worker；在飞任务仍可结算。 */
  canSpawn?: () => boolean
  log?: (line: string) => void
  timeoutMs?: number
  /** 测试注入；缺省 node:child_process.spawn。 */
  spawn?: typeof nodeSpawn
}

export type JobWorkerEvent =
  | { type: 'ready' }
  | { type: 'result'; outcome: JobTaskResult }
  | { type: 'error'; message: string }
  | { type: 'ok' }

/**
 * 解析一行 worker stdout（导出给单测直接驱动，不 spawn）。
 * 非协议行返回 null（导出器的普通日志）。
 */
export function parseJobWorkerLine(line: string): JobWorkerEvent | null {
  const trimmed = line.trim()
  if (trimmed.startsWith('__SERVE_READY__')) return { type: 'ready' }
  if (trimmed.startsWith('__SERVE_OK__')) return { type: 'ok' }
  if (trimmed.startsWith('__JOB_RESULT__')) {
    const payload = trimmed.slice('__JOB_RESULT__'.length).trim()
    try {
      const parsed = JSON.parse(payload) as { ok?: unknown; result?: unknown; error?: unknown }
      if (parsed && parsed.ok === true)
        return { type: 'result', outcome: { ok: true, result: parsed.result } }
      return {
        type: 'result',
        outcome: {
          ok: false,
          error: typeof parsed?.error === 'string' ? parsed.error : 'task failed',
        },
      }
    } catch {
      return { type: 'result', outcome: { ok: false, error: 'malformed result line' } }
    }
  }
  if (trimmed.startsWith('__SERVE_ERR__'))
    return {
      type: 'error',
      message: trimmed.slice('__SERVE_ERR__'.length).trim() || 'worker error',
    }
  return null
}

/** 入口契约探针：`sim-job-serve.ts --check`（import entry + 检查 runOne 导出）。 */
export function probeJobEntry(opts: {
  root: string
  entry: string
  spawn?: typeof nodeSpawn
  timeoutMs?: number
}): Promise<string | null> {
  const spawn = opts.spawn ?? nodeSpawn
  const script = path.join(opts.root, 'tools', 'sim', 'sim-job-serve.ts')
  return new Promise((resolve) => {
    let out = ''
    let settled = false
    const finish = (error: string | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.kill('SIGTERM')
      } catch {
        /* gone */
      }
      resolve(error)
    }
    let child: ChildProcess
    try {
      child = spawn(process.execPath, [script, '--check'], {
        cwd: opts.root,
        env: { ...process.env, SIM_JOB_ENTRY: opts.entry },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (e) {
      resolve(`entry-contract: cannot spawn worker (${e instanceof Error ? e.message : String(e)})`)
      return
    }
    const timer = setTimeout(
      () =>
        finish(
          `entry-contract: entry check timed out after ${opts.timeoutMs ?? JOB_PROBE_TIMEOUT_MS}ms`,
        ),
      opts.timeoutMs ?? JOB_PROBE_TIMEOUT_MS,
    )
    ;(timer as ReturnType<typeof setTimeout>).unref?.()
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      out = (out + chunk).slice(-4000)
    })
    child.stderr?.on('data', (chunk: string) => {
      out = (out + chunk).slice(-4000)
    })
    child.on('error', (e) => finish(`entry-contract: ${e.message}`))
    child.on('close', (code) => {
      if (code === 0 && out.includes('__ENTRY_OK__')) finish(null)
      else finish(`entry-contract: ${out.trim().slice(-1200) || `check exited ${code}`}`)
    })
  })
}

export function createJobRunner(opts: JobRunnerOptions): JobRunner {
  const spawn = opts.spawn ?? nodeSpawn
  const log = opts.log ?? (() => {})
  const freshEvery = opts.freshEvery ?? 0
  const canSpawn = opts.canSpawn ?? (() => true)
  const timeoutMs = opts.timeoutMs ?? JOB_TASK_TIMEOUT_MS
  const script = path.join(opts.root, 'tools', 'sim', 'sim-job-serve.ts')
  const slots: Slot[] = []
  const queue: Array<{ task: JobTask; resolve: (outcome: JobTaskResult) => void }> = []
  let closed = false
  let drySpawns = 0
  let failStreak = 0
  let stopped = false
  /** 串行 spawn 门：预热与任务惰性 spawn 同一时刻只允许一个 spawn→READY。 */
  let spawnPromise: Promise<boolean> | null = null

  function removeSlot(slot: Slot): void {
    const i = slots.indexOf(slot)
    if (i >= 0) slots.splice(i, 1)
  }

  function killSlot(slot: Slot): void {
    slot.retired = true
    removeSlot(slot)
    try {
      slot.child.kill('SIGTERM')
    } catch {
      /* gone */
    }
  }

  function failAll(error: string): void {
    while (queue.length > 0) queue.shift()!.resolve({ ok: false, error })
  }

  function activeSlots(): number {
    return slots.filter((slot) => !slot.retired).length
  }

  function ensureSlot(): Promise<boolean> {
    if (closed || stopped || !canSpawn()) return Promise.resolve(false)
    if (spawnPromise) return spawnPromise
    if (activeSlots() >= opts.workers) return Promise.resolve(true)
    const slot = spawnSlot()
    if (!slot) return Promise.resolve(false)
    spawnPromise = slot.ready.then((ok) => {
      spawnPromise = null
      return ok
    })
    return spawnPromise
  }

  function settle(slot: Slot, outcome: JobTaskResult, kill = false, pumpAfter = true): void {
    const pending = slot.pending
    if (!pending) return
    slot.pending = null
    clearTimeout(pending.timer)
    slot.busy = false
    slot.result = null
    if (outcome.ok) drySpawns = 0
    pending.resolve(outcome)
    if (kill || slot.retired) killSlot(slot)
    if (pumpAfter) pump()
  }

  function writeTask(slot: Slot, task: JobTask): void {
    if (!slot.pending) return
    if (!slot.child.stdin) {
      settle(slot, { ok: false, error: 'worker stdin is not available' }, true)
      return
    }
    try {
      slot.child.stdin.write(JSON.stringify({ task }) + '\n')
    } catch (e) {
      settle(
        slot,
        {
          ok: false,
          error: `worker stdin write failed: ${e instanceof Error ? e.message : String(e)}`,
        },
        true,
      )
    }
  }

  function dispatch(slot: Slot, task: JobTask, resolve: (outcome: JobTaskResult) => void): void {
    slot.busy = true
    slot.result = null
    const timer = setTimeout(() => {
      settle(slot, { ok: false, error: `task timed out after ${timeoutMs}ms` }, true)
    }, timeoutMs)
    ;(timer as ReturnType<typeof setTimeout>).unref?.()
    slot.pending = { resolve, timer }
    if (slot.readyState === 'ready') writeTask(slot, task)
    else
      void slot.ready.then((ok) => {
        if (!ok) settle(slot, { ok: false, error: 'worker failed to become ready' })
        else if (slot.pending) writeTask(slot, task)
      })
  }

  function handleLine(slot: Slot, line: string): void {
    const event = parseJobWorkerLine(line)
    if (!event) return
    if (event.type === 'ready') {
      slot.readyState = 'ready'
      slot.everReady = true
      slot.markReady(true)
      pump()
      return
    }
    if (event.type === 'result') {
      slot.result = event.outcome
      return
    }
    if (event.type === 'error') {
      settle(slot, { ok: false, error: event.message })
      return
    }
    // __SERVE_OK__ 是结算信号：一个任务恰好到此结束（worker 健康 ⇒ 连败计数清零）。
    if (slot.busy) {
      failStreak = 0
      drySpawns = 0
      slot.completed++
      const fresh = freshEvery > 0 && slot.completed >= freshEvery
      if (fresh)
        log(`[sampler-agent] job ${opts.jobId} refreshing worker after ${slot.completed} task(s)`)
      settle(slot, slot.result ?? { ok: false, error: 'worker returned no result' }, fresh)
    }
  }

  function spawnSlot(): Slot | null {
    let child: ChildProcess
    try {
      child = spawn(process.execPath, [script, '--serve'], {
        cwd: opts.root,
        env: {
          ...process.env,
          SIM_JOB_ENTRY: opts.entry,
          SIM_JOB_ID: opts.jobId,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (e) {
      log(
        `[sampler-agent] job ${opts.jobId} worker spawn failed: ${e instanceof Error ? e.message : String(e)}`,
      )
      return null
    }
    let markReady!: (ok: boolean) => void
    const ready = new Promise<boolean>((resolve) => {
      markReady = (ok) => resolve(ok)
    })
    const slot: Slot = {
      child,
      ready,
      markReady,
      readyState: 'pending',
      everReady: false,
      buf: '',
      errTail: '',
      busy: false,
      completed: 0,
      result: null,
      pending: null,
      retired: false,
    }
    const readyTimer = setTimeout(() => {
      if (slot.readyState === 'pending') {
        log(`[sampler-agent] job ${opts.jobId} worker not ready after ${JOB_READY_TIMEOUT_MS}ms`)
        slot.readyState = 'dead'
        slot.markReady(false)
        settle(slot, { ok: false, error: 'worker failed to become ready' })
        killSlot(slot)
      }
    }, JOB_READY_TIMEOUT_MS)
    ;(readyTimer as ReturnType<typeof setTimeout>).unref?.()

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      const data = slot.buf + chunk
      const lastNl = data.lastIndexOf('\n')
      if (lastNl < 0) {
        slot.buf = data
        return
      }
      slot.buf = data.slice(lastNl + 1)
      for (const line of data.slice(0, lastNl).split('\n')) handleLine(slot, line)
    })
    child.stderr?.on('data', (chunk: string) => {
      slot.errTail = (slot.errTail + chunk).slice(-4000)
    })
    child.on('error', () => {
      slot.readyState = 'dead'
      slot.markReady(false)
      settle(slot, { ok: false, error: 'worker spawn error' })
    })
    child.on('close', (code, signal) => {
      clearTimeout(readyTimer)
      const wasReady = slot.everReady
      slot.readyState = 'dead'
      slot.markReady(false)
      removeSlot(slot)
      if (slot.pending)
        settle(
          slot,
          {
            ok: false,
            error:
              `worker exited code=${code} signal=${signal}` +
              (slot.errTail ? `: ${slot.errTail.slice(-600)}` : ''),
          },
          false,
          false,
        )
      if (closed || slot.retired) return
      if (!wasReady) {
        if (++drySpawns >= JOB_DRY_SPAWN_LIMIT) {
          // 入口坏（probe 已挡一层，这里是兜底）：别无限重生烧 CPU。
          stopped = true
          failAll('job worker keeps dying before running any task')
          log(`[sampler-agent] job ${opts.jobId} worker dry-spawn limit reached; failing queue`)
          return
        }
      }
      // 任何非主动回收的 worker 退出都计一次连续失败（包含 ready 后崩溃）；
      // 只有成功完成一整局（__SERVE_OK__）才清零。
      if (++failStreak >= JOB_BREAKER_LIMIT) {
        stopped = true
        failAll('job breaker open: workers keep failing')
        log(`[sampler-agent] job ${opts.jobId} breaker open after ${failStreak} worker failure(s)`)
        return
      }
      pump()
    })
    slots.push(slot)
    return slot
  }

  function pump(): void {
    if (closed || stopped) return
    while (queue.length > 0) {
      const idle = slots.find((slot) => slot.readyState === 'ready' && !slot.busy && !slot.retired)
      if (idle) {
        const item = queue.shift()!
        dispatch(idle, item.task, item.resolve)
        continue
      }
      if (activeSlots() < opts.workers && !spawnPromise) {
        void ensureSlot().then((ok) => {
          if (ok) pump()
        })
      }
      break
    }
  }

  return {
    run(task) {
      if (closed) return Promise.resolve({ ok: false, error: 'job runner is shut down' })
      if (stopped)
        return Promise.resolve({ ok: false, error: 'job breaker open: workers keep failing' })
      return new Promise<JobTaskResult>((resolve) => {
        queue.push({ task, resolve })
        pump()
      })
    },

    shutdown() {
      closed = true
      failAll('job runner shut down')
      for (const slot of slots.slice()) {
        if (slot.pending) settle(slot, { ok: false, error: 'job runner shut down' })
        killSlot(slot)
      }
    },

    prewarm() {
      return (async () => {
        while (!closed && !stopped && activeSlots() < opts.workers) {
          const ok = await ensureSlot()
          if (!ok) break
        }
      })()
    },

    recycleIdle() {
      let removed = 0
      for (const slot of slots.slice()) {
        if (slot.busy || slot.readyState !== 'ready') continue
        killSlot(slot)
        removed++
      }
      return removed
    },

    stats() {
      return {
        workers: activeSlots(),
        busy: slots.filter((slot) => slot.busy).length,
        queued: queue.length,
        stopped,
      }
    },
  }
}
