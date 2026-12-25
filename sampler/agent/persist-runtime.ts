/**
 * 长驻 worker 池运行时（W3-4）：spawn / stdout 切行 / 就绪 / 结算 / 回收 / 预热。
 *
 * 纯策略（熔断状态机、mode 表、reapPlan、超时 arming）仍住 `persist-pool.ts`；这里只做 IO。
 * `spawn`、`now`、`launch` 都注入，测试可驱动行解析与池形状而不启动真实导出器。
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {
  PERSIST_DISABLE_STREAK,
  PERSIST_REARM_MS,
  PERSIST_SERVE_ENTRY,
  armTaskTimeout,
  newPersistBreaker,
  notePersistAttempt,
  persistSpawningAllowed,
  reapPlan,
  type PersistAttempt,
  type PersistBreaker,
} from '../persist-pool'
import type { ActiveCode } from './active-code'
import type { LaunchPlan } from '../rollout-runner'

export const PERSIST_TASK_TIMEOUT_MS = 600_000
export const REAP_SWEEP_MS = 60_000
export const PREWARM_READY_TIMEOUT_MS = 60_000
export const PREWARM_BUDGET_MS = 180_000
export const PREWARM_GAP_MS = 200
export const PREWARM_DRY_LIMIT = 2

export interface PoolWorker {
  child: ChildProcess
  /** spawn 时的 activeCode generation；切代码后旧 worker 必须退役。 */
  generation: number
  /** 已标记退役：在飞时等这一局结束再杀，空闲时立即杀。 */
  retire: boolean
  busy: boolean
  /** 已打出 `__SERVE_READY__`（冷启 = bun + 整图 TS transpile + JIT + 权重装载都付清了）。 */
  ready: boolean
  /** 预热「等这一个就绪」的钩子；就绪或退出各调一次。 */
  readyWait: ((ok: boolean) => void) | null
  buf: string
  /** stderr 尾部（有界 4KB）：只用于 worker 异常退出时的诊断，不参与协议。 */
  errTail: string
  pending: ((outcome: WorkerSettle, msg: string) => void) | null
  /** 空闲起点（ms）：在飞时 null，settle 回池时刷新。 */
  idleSinceMs: number | null
}

/** worker 一路的结算信号（三态，2026-09-28）。 */
export type WorkerSettle = 'ok' | 'taskErr' | 'dead'

/**
 * 消费一 chunk stdout（W3-4）：一次切出所有完整行，半行留在 `w.buf`。
 * 只解析协议标记；结算由调用方回调（测试可直接驱动，不 spawn）。
 */
export function consumePersistLines(
  w: Pick<PoolWorker, 'buf' | 'ready' | 'readyWait'>,
  chunk: string,
  settle: (outcome: WorkerSettle, msg: string) => void,
): void {
  const data = w.buf + chunk
  const lastNl = data.lastIndexOf('\n')
  if (lastNl < 0) {
    w.buf = data
    return
  }
  const lines = data.slice(0, lastNl).split('\n')
  w.buf = data.slice(lastNl + 1)
  for (const raw of lines) {
    const line = raw.trim()
    if (line.startsWith('__SERVE_READY__')) {
      w.ready = true
      const wait = w.readyWait
      if (wait) {
        w.readyWait = null
        wait(true)
      }
    } else if (line.startsWith('__SERVE_OK__')) settle('ok', '')
    else if (line.startsWith('__SERVE_ERR__'))
      settle('taskErr', line.slice('__SERVE_ERR__'.length).trim() || 'worker error')
  }
}

export interface PersistRuntimeOptions {
  workers: number
  poolFloor: number
  poolIdleMs: number
  enabled: boolean
  prewarmEnabled: boolean
  /** 当前训练代码（root 决定 worker cwd；generation 决定新旧 worker 隔离）。 */
  activeCode: () => ActiveCode
  launch: (code: ActiveCode) => LaunchPlan
  log: (line: string) => void
  now?: () => number
  /** 测试注入；缺省 node:child_process.spawn。 */
  spawn?: typeof nodeSpawn
}

export interface PersistStats {
  size: number
  ready: number
  /** 当前 active generation 的 ready worker 数（旧 gen 在飞/退役的不算）。 */
  readyCurrent: number
  failStreak: number
  stopped: boolean
}

export interface PersistRunResult {
  outcome: PersistAttempt
  worker: PoolWorker | null
}

export interface PersistRuntime {
  /** 预热到 `target`（缺省 `workers`；0 = 不铺）。 */
  prewarm(target?: number): Promise<void>
  /** 切代码不是 worker 故障：清掉停补位熔断，让新 generation 能重新预热。 */
  resetBreaker(): void
  /** 切代码后调用：空闲旧 worker 立即回收，在飞旧 worker 标记退役（结算后回收）。 */
  recycleStale(): number
  reapIdle(nowMs?: number): number
  startReapTicker(): void
  run(
    mode: string,
    args: string[],
    gameDir: string,
    signal?: AbortSignal,
  ): Promise<PersistRunResult>
  /** 调用方拿到一次性兜底结果后记账：ok / busy / taskErr（failed 走 notePoolFailure）。 */
  note(outcome: 'ok' | 'busy' | 'taskErr'): void
  notePoolFailure(): void
  recycle(worker: PoolWorker | null): void
  shutdown(): void
  stats(): PersistStats
}

interface PoolContext {
  opts: PersistRuntimeOptions
  now: () => number
  spawnFn: typeof nodeSpawn
  pool: PoolWorker[]
  breaker: { value: PersistBreaker }
  /** spawn→ready 串行门的队尾；预热与任务惰性 spawn 共用。 */
  spawnGate: Promise<void>
}

function settleWorker(w: PoolWorker, outcome: WorkerSettle, msg: string, now: () => number): void {
  const pend = w.pending
  if (pend) {
    w.pending = null
    // taskErr 也一样：serve-loop 已回到「等下一行」，这个 worker 的下一个任务可以马上发
    w.busy = false
    w.idleSinceMs = now()
    pend(outcome, msg)
  }
}

function spawnPoolWorker(ctx: PoolContext): PoolWorker | null {
  const { opts, pool } = ctx
  try {
    const code = opts.activeCode()
    const plan = opts.launch(code)
    const child = ctx.spawnFn(plan.cmd, [plan.argv[0]!, '--serve'], {
      cwd: code.root,
      // serve worker 靠 stdin 收任务 → 必须 'pipe'（一次性 spawn 的 stdin=ignore 是另一条路径）
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const w: PoolWorker = {
      child,
      generation: code.generation,
      retire: false,
      busy: false,
      ready: false,
      readyWait: null,
      buf: '',
      errTail: '',
      pending: null,
      idleSinceMs: ctx.now(),
    }
    child.stdout!.setEncoding('utf8')
    child.stdout!.on('data', (c: string) => {
      // 一次切出本拍所有完整行：旧实现每处理一行就 `buf.slice(nl + 1)` 复制剩余全串，
      // 一个 chunk 含 N 行即 O(N × chunk)（导出器每局会往 stdout 打若干行汇总日志）。
      consumePersistLines(w, c, (outcome, msg) => settleWorker(w, outcome, msg, ctx.now))
    })
    // stdio 第三路是 'pipe' 就必须有人消费：worker 的报错/堆栈写满 64KB 管道后会
    // 永久阻塞在 write 上，整局只能等 600s 超时回收。标记行协议只走 stdout，
    // stderr 留 4KB 尾部供异常退出诊断。
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (c: string) => {
      w.errTail = (w.errTail + c).slice(-4000)
    })
    child.on('error', () => settleWorker(w, 'dead', 'spawn error', ctx.now))
    child.on('close', (code, signal) => {
      // 预热等着它就绪却等来了退出 ⇒ 立刻放行，别把启动挂在一个死掉的 worker 上
      const wait = w.readyWait
      if (wait) {
        w.readyWait = null
        wait(false)
      }
      // 正常关池（SIGTERM idle / restart）不刷屏；busy 中途被杀或异常退出才留痕
      if (w.busy || (code !== 0 && code !== null) || signal != null) {
        opts.log(
          `[sampler-agent] persist worker closed code=${code} signal=${signal} (was busy=${w.busy})` +
            (w.errTail ? ` stderr=${w.errTail.slice(-600)}` : ''),
        )
      }
      settleWorker(w, 'dead', 'worker exited', ctx.now)
      recyclePoolWorker(ctx, w)
    })
    pool.push(w)
    return w
  } catch {
    return null
  }
}

function recyclePoolWorker(ctx: PoolContext, w: PoolWorker | null): void {
  if (!w) return
  const i = ctx.pool.indexOf(w)
  if (i >= 0) ctx.pool.splice(i, 1)
  try {
    w.child.kill('SIGTERM')
  } catch {
    /* gone */
  }
}

function waitForReady(w: PoolWorker): Promise<boolean> {
  if (w.ready) return Promise.resolve(true)
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      w.readyWait = null
      resolve(false)
    }, PREWARM_READY_TIMEOUT_MS)
    ;(t as ReturnType<typeof setTimeout>).unref?.()
    w.readyWait = (ok) => {
      clearTimeout(t)
      resolve(ok)
    }
  })
}

/**
 * spawn→ready 串行门：任何时刻只允许一个 worker 处于「spawn → `__SERVE_READY__`」。
 *
 * 为什么要门：异步预热和首波任务都会惰性 spawn；弱机上 N 个同时 fork 会互相饿死事件循环
 * （2026-09-28 冷池 31.6s/局就是 6 个同起）。已就绪的空闲 worker 不经过这里，任务直接复用。
 *
 * `release` 必须由持有者在就绪、启动失败、超时或 worker 退出时调用；重复调用是安全的。
 */
function acquireSpawnGate(ctx: PoolContext): Promise<() => void> {
  const prior = ctx.spawnGate
  let release!: () => void
  ctx.spawnGate = new Promise<void>((resolve) => {
    release = resolve
  })
  return prior.then(() => {
    let released = false
    return () => {
      if (released) return
      released = true
      release()
    }
  })
}

async function prewarmPool(
  ctx: PoolContext,
  spawnWorker: () => PoolWorker | null,
  target = ctx.opts.workers,
): Promise<void> {
  const { opts, now } = ctx
  if (!opts.prewarmEnabled || !opts.enabled) return
  const limit = Number.isFinite(target)
    ? Math.max(0, Math.min(opts.workers, Math.trunc(target)))
    : opts.workers
  if (limit <= 0) return
  const generation = opts.activeCode().generation
  const t0 = now()
  let spawned = 0
  let ready = 0
  let dry = 0
  while (ctx.pool.filter((w) => w.generation === generation && !w.retire).length < limit) {
    if (now() - t0 > PREWARM_BUDGET_MS) break
    // 连着几个都「生出来就死」⇒ 入口本身坏了（缺模块 / 语法错 / 权限），别再一个一个烧预算：
    // 2026-09-28 上机实测（推上去的 `export-rl-rollout.ts` 引了设备上不存在的模块）：每个 worker
    // 活 ~7.5s 就 code=1，重试把 180s 预算耗光才 bind —— 那段时间节点**既没上线也没预热**。
    if (dry >= PREWARM_DRY_LIMIT) {
      opts.log(
        `[sampler-agent] persist prewarm 中止：连续 ${dry} 个 worker 起不来（入口坏？）—— 本轮走一次性 spawn`,
      )
      break
    }
    // 排队等门期间，任务路径可能已经补满目标；复选后再决定要不要 spawn。
    const release = await acquireSpawnGate(ctx)
    if (
      now() - t0 > PREWARM_BUDGET_MS ||
      opts.activeCode().generation !== generation ||
      ctx.pool.filter((w) => w.generation === generation && !w.retire).length >= limit
    ) {
      release()
      break
    }
    // ⚠️ launch 对 bun 臂**直接透传 argv**（不像 runGame 那样自己拼 entryTs）⇒ argv[0] 必须就是
    // entryTs。传空数组会 spawn 出 `bun undefined --serve`，预热 worker 立刻 code=1 退出
    // （2026-09-28 首次上机实测：日志「persist prewarm: 4 worker(s)」紧跟 4 条 `closed code=1`）。
    const w = spawnWorker()
    if (!w) {
      release()
      break
    }
    spawned++
    try {
      if (await waitForReady(w)) {
        ready++
        dry = 0
      } else dry++
    } finally {
      // 就绪/退出/超时才释放下一个 spawn；预热和任务不会同时 fork。
      release()
    }
    await new Promise((r) => setTimeout(r, PREWARM_GAP_MS))
  }
  if (spawned > 0)
    opts.log(
      `[sampler-agent] persist prewarm: ${ready}/${spawned} worker(s) ready — ` +
        `${PERSIST_SERVE_ENTRY}（同质，按每行 mode 分派）(${now() - t0}ms)`,
    )
}

function reapPool(
  ctx: PoolContext,
  recycle: (w: PoolWorker | null) => void,
  nowMs = ctx.now(),
): number {
  const { opts, pool } = ctx
  const floor = Math.min(opts.poolFloor, opts.workers)
  const idx = reapPlan(
    pool.map((w) => ({ idleSinceMs: w.busy || w.pending ? null : w.idleSinceMs })),
    { floor, idleMs: opts.poolIdleMs, nowMs },
  )
  // 先取对象再收：recycle 会 splice 池，按下标边收边查会错位。
  const targets = idx.map((i) => pool[i]).filter((w): w is PoolWorker => w !== undefined)
  for (const w of targets) recycle(w)
  if (targets.length > 0)
    opts.log(
      `[sampler-agent] persist worker reaped ×${targets.length} ` +
        `(idle≥${Math.round(opts.poolIdleMs / 1000)}s, floor=${floor}, pool=${pool.length})`,
    )
  return targets.length
}

async function runPoolTask(
  ctx: PoolContext,
  spawnWorker: () => PoolWorker | null,
  recycle: (w: PoolWorker | null) => void,
  mode: string,
  args: string[],
  gameDir: string,
  signal?: AbortSignal,
): Promise<PersistRunResult> {
  const { opts, pool, breaker, now } = ctx
  if (signal?.aborted) return { outcome: 'failed', worker: null }
  // 同质池：**当前 generation** 的任意空闲 worker 都能服务任意 mode；旧 generation 的
  // 空闲 worker 已由 recycleStale 回收，在飞的等它结算后回收，不再接新任务。
  const code = opts.activeCode()
  let w: PoolWorker | undefined = pool.find(
    (x) => !x.busy && !x.retire && x.generation === code.generation,
  )
  if (!w) {
    // 池满 = 纯背压（协调器并发门可能 > workers，eval 与 rollout 共池）⇒ busy，不是失败。
    // 只数当前 generation：在飞的旧 worker 不阻塞新代码接单（最多短暂多一个进程）。
    if (pool.filter((x) => x.generation === code.generation && !x.retire).length >= opts.workers)
      return { outcome: 'busy', worker: null }
    // 熔断/半开冷却 = 停补位：暖 worker 照常服务，只是这一波不再新建。
    if (!persistSpawningAllowed(breaker.value, now())) return { outcome: 'busy', worker: null }
    // 与预热共用串行门：等门期间可能已有一个 worker 就绪（或被任务占住），复选后再 spawn。
    const release = await acquireSpawnGate(ctx)
    const current = opts.activeCode()
    if (current.generation !== code.generation) {
      release()
      return { outcome: 'busy', worker: null }
    }
    w = pool.find((x) => !x.busy && !x.retire && x.generation === current.generation)
    if (!w) {
      if (
        pool.filter((x) => x.generation === current.generation && !x.retire).length >=
          opts.workers ||
        !persistSpawningAllowed(breaker.value, now())
      ) {
        release()
        return { outcome: 'busy', worker: null }
      }
      w = spawnWorker() ?? undefined
      if (!w) {
        release()
        return { outcome: 'failed', worker: null }
      }
      opts.log(`[sampler-agent] persist worker spawned (${path.basename(PERSIST_SERVE_ENTRY)})`)
      // 任务可以立刻写 stdin（协议缓冲），但门要握到这个 worker 打出 ready 或退出：
      // 否则另一个任务会在它冷启期间再 fork，弱机又回到互踩。
      if (w.ready) release()
      else void waitForReady(w).finally(release)
    } else {
      release()
    }
  }
  if (!w) return { outcome: 'failed', worker: null }
  w.busy = true
  w.idleSinceMs = null
  // 超时句柄必须**可撤销**（2026-10-04 回归）：旧实现任务完成后不 clearTimeout，600s 后旧定时器
  // 撞上新任务时按「此刻有没有 pending」判超时 ⇒ 健康 worker 被误杀 + 在飞局弃去走冷启动兜底。
  // 先建 promise（executor 同步把 pending 装上），再单独立句柄 —— 避开 TS 对闭包内赋值的流分析。
  const result = new Promise<WorkerSettle>((resolve) => {
    w!.pending = (outcome) => resolve(outcome)
  })
  const taskTimer = armTaskTimeout(PERSIST_TASK_TIMEOUT_MS, () => {
    const pend = w!.pending
    if (pend) {
      w!.pending = null
      // 超时 = 这一局卡在 worker 里 ⇒ worker 可疑，回收（与 dead 同路）
      recycle(w!)
      pend('dead', 'timeout')
    }
  })
  let detachAbort = (): void => {}
  if (signal) {
    const onAbort = (): void => {
      const pend = w!.pending
      if (!pend) return
      w!.pending = null
      // 取消不是 worker 的错，但这一局卡在它进程里 ⇒ 只能回收；池按需再补。
      recycle(w!)
      pend('dead', 'cancelled')
    }
    signal.addEventListener('abort', onAbort, { once: true })
    detachAbort = () => signal.removeEventListener('abort', onAbort)
    if (signal.aborted) onAbort()
  }
  if (signal?.aborted) {
    taskTimer.cancel()
    detachAbort()
    return { outcome: 'failed', worker: null }
  }
  if (!w.child.stdin) {
    w.busy = false
    w.idleSinceMs = now()
    w.pending = null
    taskTimer.cancel()
    detachAbort()
    return { outcome: 'failed', worker: null }
  }
  try {
    // 送的是 `args.slice(1)`（不含入口路径）+ 行首 mode token：与 `serve-any.dispatch` 同规。
    w.child.stdin.write(JSON.stringify([mode, ...args.slice(1)]) + '\n')
  } catch {
    w.busy = false
    w.idleSinceMs = now()
    w.pending = null
    taskTimer.cancel()
    detachAbort()
    return { outcome: 'failed', worker: null }
  }
  const settled = await result
  // 结算（ok/taskErr/dead 三态）后立刻撤销：定时器只属于**这一个**任务（回归见上）。
  detachAbort()
  taskTimer.cancel()
  // 旧 generation：这一局是在旧代码上跑的；无论成败都不再接新任务。
  if (w.retire || w.generation !== opts.activeCode().generation) {
    recycle(w)
    return { outcome: settled === 'ok' ? 'ok' : 'failed', worker: null }
  }
  if (settled === 'ok') {
    try {
      await fs.promises.access(path.join(gameDir, '_result.pack'))
      return { outcome: 'ok', worker: null }
    } catch {
      // 报 OK 却没产物 ⇒ 这个 worker 不可信，回收
      recycle(w)
      return { outcome: 'failed', worker: null }
    }
  }
  // taskErr：worker 健康（serve-loop 已在等下一行）⇒ 留着，由调用方按兜底结果定夺
  if (settled === 'taskErr') return { outcome: 'taskErr', worker: w }
  if (signal?.aborted) return { outcome: 'failed', worker: null }
  return { outcome: 'failed', worker: null } // dead：close / 超时已回收
}

export function createPersistRuntime(opts: PersistRuntimeOptions): PersistRuntime {
  const ctx: PoolContext = {
    opts,
    now: opts.now ?? (() => Date.now()),
    spawnFn: opts.spawn ?? nodeSpawn,
    pool: [],
    breaker: { value: newPersistBreaker() },
    spawnGate: Promise.resolve(),
  }
  const spawnWorker = (): PoolWorker | null => spawnPoolWorker(ctx)
  const recycle = (w: PoolWorker | null): void => recyclePoolWorker(ctx, w)
  const reapIdle = (nowMs?: number): number => reapPool(ctx, recycle, nowMs)

  return {
    prewarm: (target) => prewarmPool(ctx, spawnWorker, target),

    resetBreaker() {
      ctx.breaker.value = newPersistBreaker()
    },

    recycleStale() {
      const generation = opts.activeCode().generation
      let count = 0
      for (const w of ctx.pool.slice()) {
        if (w.generation === generation || w.retire) continue
        count++
        if (w.busy || w.pending) w.retire = true
        else recycle(w)
      }
      if (count > 0)
        opts.log(
          `[sampler-agent] persist pool generation ${generation}: ${count} stale worker(s) retired`,
        )
      return count
    },

    reapIdle,

    startReapTicker() {
      if (!opts.enabled || opts.poolIdleMs <= 0) return
      const t = setInterval(() => {
        try {
          reapIdle()
        } catch {
          /* best effort：回收失败不影响服务 */
        }
      }, REAP_SWEEP_MS) as ReturnType<typeof setInterval> & { unref?: () => void }
      t.unref?.()
    },

    run: (mode, args, gameDir, signal) =>
      runPoolTask(ctx, spawnWorker, recycle, mode, args, gameDir, signal),

    note(outcome) {
      ctx.breaker.value = notePersistAttempt(ctx.breaker.value, outcome, ctx.now())
    },

    notePoolFailure() {
      ctx.breaker.value = notePersistAttempt(ctx.breaker.value, 'failed', ctx.now())
      if (ctx.breaker.value.stopped)
        opts.log(
          `[sampler-agent] persist worker 连败 ${PERSIST_DISABLE_STREAK} 次 → 停补位` +
            `（暖 worker 继续服务；${PERSIST_REARM_MS / 1000}s 后放一次探针）`,
        )
    },

    recycle,

    shutdown() {
      for (const w of ctx.pool) {
        try {
          w.child.kill('SIGTERM')
        } catch {
          /* gone */
        }
      }
      ctx.pool.length = 0
    },

    stats() {
      const generation = opts.activeCode().generation
      return {
        size: ctx.pool.length,
        ready: ctx.pool.filter((w) => w.ready).length,
        readyCurrent: ctx.pool.filter((w) => w.generation === generation && w.ready && !w.retire)
          .length,
        failStreak: ctx.breaker.value.streak,
        stopped: ctx.breaker.value.stopped,
      }
    },
  }
}
