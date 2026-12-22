/**
 * worker-pool.ts — generic Bun Worker pool shared by all batch tools
 * (plan/refactor.agy.md §3.6: four independent dispatch/error/termination
 * loops collapsed into one implementation).
 *
 * Two shapes are provided:
 *
 *  - {@link WorkerPool}: N persistent workers, tasks dispatched one at a time,
 *    results re-ordered by task id before resolving — identical ordering to a
 *    serial for-loop, so downstream floating-point aggregation is stable.
 *  - {@link runChunkedWorkers}: one fresh worker per pre-split chunk; the
 *    worker aggregates its chunk and returns `{ results }` once. Used by the
 *    gate harnesses where each job set is small and worker startup cost is
 *    irrelevant.
 *
 * Determinism note (why parallel == serial): every task must be a pure
 * function of its payload (fresh World, own seeded RNG, zero shared state —
 * AGENTS §2.2/§2.3). Which thread runs it cannot change its outcome.
 */
import { physicalCores } from './cores'

// 物理核口径的**唯一实现**在 `./cores`（2026-10-03 合并：此处曾有一份同名副本，名叫物理核却
// 返回逻辑核）。re-export 让既有消费方（`sim-pool.ts` 等）的 import 路径逐字不变。
export { physicalCores }

/**
 * Default worker count: physical cores minus one — leave one full core for
 * the main thread and the rest of the system. Override: SIM_POOL_WORKERS.
 */
export function defaultWorkerCount(): number {
  const env = Number(process.env.SIM_POOL_WORKERS)
  if (Number.isInteger(env) && env >= 1) return env
  return Math.max(1, physicalCores() - 1)
}

/**
 * Gate-harness worker count (tests/score-gate-core.ts — the single shared
 * copy; the retired gate-core twin was deleted). Override: GATE_CORES.
 *
 * 2026-10-03：默认从写死的 4 改成 `physicalCores()`（本机 8）—— 门禁口径统一按物理核
 * （plan `gate-parallelism-physical-cores`）。下面 2026-09 的实测（4 最优）是在旧口径下
 * 量的，改后墙钟需重测；真嫌慢就用 `GATE_CORES=4` 退回（那是本函数的逃生口）。
 */
export function gateCoreCount(): number {
  const env = Number(process.env.GATE_CORES)
  if (Number.isFinite(env) && env > 0) return Math.floor(env)
  return physicalCores()
}

/**
 * Round-robin job split into n chunks (gate harness fan-out). Shared copy of
 * the identical helper that used to live in both gate cores.
 */
export function splitRoundRobin<T>(jobs: T[], n: number): T[][] {
  const chunks: T[][] = Array.from({ length: n }, () => [])
  jobs.forEach((job, i) => chunks[i % n].push(job))
  return chunks
}

/**
 * Persistent pool of `size` workers running `TTask` → `TResult` jobs.
 * Results carry an `id` field that echoes the submitted task's id; the pool
 * maps id → batch-local slot so ids need not be 0..n-1.
 */
export class WorkerPool<TTask extends { id: number }, TResult extends { id: number }> {
  private workers: Worker[] = []
  readonly size: number

  constructor(
    /**
     * Creates one worker (e.g. `() => new Worker(new URL('./x-worker.ts', import.meta.url).href)`).
     * Must stay a factory: AOT's static analyzer needs to see the literal `new Worker(...)`
     * at the call site to bundle the worker entry.
     */
    private readonly spawnWorker: () => Worker,
    size: number = defaultWorkerCount(),
    /** Label used in error messages (e.g. 'sim-worker'). */
    private readonly label = 'worker',
  ) {
    this.size = Math.max(1, size)
    for (let i = 0; i < this.size; i++) {
      this.workers.push(this.spawnWorker())
    }
  }

  /**
   * Run a batch of tasks across the pool. Resolves with a dense array of
   * results ordered by batch slot (identical ordering to a serial for-loop
   * over `tasks`). Each result keeps the original task id — ids need not be
   * 0..n-1 (ledger-resume sub-batches reuse global ids).
   */
  runBatch(tasks: TTask[], onProgress?: (done: number) => void): Promise<TResult[]> {
    if (tasks.length === 0) return Promise.resolve([])
    return new Promise((resolve, reject) => {
      const results: TResult[] = Array.from({ length: tasks.length })
      // Batch-local slot for each task id — writing results[res.id] into a
      // batch-length array left holes when ids were not 0..n-1 (resume 6,7).
      const idToSlot = new Map<number, number>()
      for (let i = 0; i < tasks.length; i++) {
        idToSlot.set(tasks[i]!.id, i)
      }
      let nextTask = 0
      let done = 0

      const dispatch = (worker: Worker): void => {
        if (nextTask >= tasks.length) return
        const task = tasks[nextTask++]
        // NOTE: postMessage via property-assigned handlers is unreliable on
        // some Bun versions — addEventListener is the validated-safe path.
        worker.postMessage(task)
      }

      for (const worker of this.workers) {
        worker.addEventListener('message', (event: MessageEvent<TResult>) => {
          const res = event.data
          const slot = idToSlot.get(res.id)
          if (slot === undefined) {
            reject(new Error(`${this.label}: result id ${res.id} is not in the current batch`))
            return
          }
          results[slot] = res
          done++
          onProgress?.(done)
          if (done === tasks.length) {
            resolve(results)
          } else {
            dispatch(worker)
          }
        })
        worker.addEventListener('error', (err) => {
          reject(new Error(`${this.label} failed: ${(err as ErrorEvent)?.message ?? err}`))
        })
      }

      // Prime every worker with an initial task.
      for (const worker of this.workers) dispatch(worker)
    })
  }

  /** Terminate all workers. Call once when the batch workload is finished. */
  terminate(): void {
    for (const worker of this.workers) worker.terminate()
    this.workers = []
  }
}

/**
 * Chunk-per-worker runner: each payload is posted to its own short-lived
 * worker which resolves with a single `{ results }` message holding its
 * chunk's results; the resolved arrays are concatenated into one flat
 * `TResult[]` (no `.flat()` on unknown generics). Wrap your chunk at the
 * call site to match the worker's payload contract (e.g. `{ jobs: chunk }`).
 */
export async function runChunkedWorkers<TPayload, TResult>(
  workerUrl: string,
  payloads: TPayload[],
): Promise<TResult[]> {
  const chunks = await Promise.all(
    payloads.map(
      (payload) =>
        new Promise<TResult[]>((resolve, reject) => {
          const w = new Worker(workerUrl)
          w.addEventListener('message', (ev: MessageEvent) => {
            resolve((ev.data as { results: TResult[] }).results)
            w.terminate()
          })
          w.addEventListener('error', (err: unknown) => {
            w.terminate()
            reject(err)
          })
          w.postMessage(payload)
        }),
    ),
  )
  return ([] as TResult[]).concat(...chunks)
}
