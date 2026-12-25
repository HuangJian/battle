/**
 * sampler/sampler-agent.ts — 分布式采样节点（bun 零依赖常驻服务）
 *
 * 本文件只是 **composition root**：解析 CLI → 单实例守卫 → 预热 → Bun.serve。
 * 任务执行在 `agent/task-run.ts`，HTTP 在 `agent/router.ts` + `agent/routes/*`（组合在
 * `agent/handler.ts`），锁/探活在 `agent/instance.ts`，权重/磁盘/池/日志各有模块。
 *
 * 协议（plan/distributed-rollout.md v3.6）：
 *   POST /v1/weights  每轮一次；x-weights-sha256 与缓存不同 → 原子切换并清空结果缓存，
 *                     相同 → 幂等不动（relaunch 续跑不误清本批数据）。
 *   GET  /v1/weights/cached  探针（2026-09-19）：头 X-Weights-Sha256 + X-Kind →
 *                     {cached:bool}。trainer 命中则跳过 POST body（kept 短路径）。
 *                     旧 trainer 不调此路径；旧 agent 无此路径时 trainer 回退完整 POST。
 *   GET  /v1/task     ?iterId&wver&stage&seed&maxTicks&difficulty
 *                     — 同步模式（缺省，v3.5- 兼容）：跑完一局流式回包（20s 心跳防空闲回收）；
 *                     — 异步模式（x-async:1，v3.6）：202+token 立即返回、后台执行，
 *                       trainer 轮询 GET /v1/result 取包（同 key 幂等）。
 *                     结果缓存 LRU：同键重入直接回放。
 *   GET  /v1/result   异步取包：200 容器 | 202 在跑 | 500 局失败（一次性消费）| 404 过期。
 *   POST /v1/cancel   按 taskKey 取消在飞任务（分配超时后停掉远端算力；404 = 已结束/过期）。
 *   GET  /v1/status   健康快照（巡检用）。
 *   GET  /v1/ping     存活 + codeHash + bunVersion + agentVersion + cpus + workers。
 *
 * 仅用 bun/node 内建（Bun.serve / node:child_process / node:zlib / node:crypto /
 * node:fs），零 npm 第三方依赖、无构建步骤（bun 直跑 TS 源码）。Bun.serve 若出现
 * 稳定性问题，允许降级为等价的 node:http 实现（协议不变）。
 *
 * 启动：bun sampler/sampler-agent.ts --port 8443 [--workers N] [--cache-mb 2048]
 *      [--admission-wait-ms N] [--admission-queue-max N]（池满时排队等空槽；0 = 旧行为立即 busy）
 * 首启生成随机 authKey 写同目录 agent.auth 并打印一次；运维复制到 rl-config.json。
 */
import fs from 'node:fs'
import path from 'node:path'
import { physicalCores } from '../tools/lib/cores'
import { ADMISSION_QUEUE_MAX, ADMISSION_WAIT_MS, createAdmission } from './admission-queue'
import { createActiveCodeStore, type ActiveCode } from './agent/active-code'
import { createSnapshotBootGuard } from './code-snapshot'
import { cachedGitShortHash, createAuthKey } from './agent/auth'
import { ConfigError, parseAgentArgs, processArgv, resolveAgentConfig, usage } from './agent/config'
import { createAdmit } from './agent/admission'
import { createAgentFacts } from './agent/facts'
import { createBundleStore } from './agent/dev-bundles'
import { createAgentHandler } from './agent/handler'
import { checkJobSafety } from './agent/job-safety'
import { createJobRunner, probeJobEntry } from './agent/job-runner'
import { createJobManager, sweepOrphanJobRoots } from './agent/jobs'
import { installShutdownHandlers } from './agent/lifecycle'
import { createLogger } from './agent/log'
import { BUNDLE_DIR, WORK_DIR } from './agent/paths'
import { createPersistRuntime } from './agent/persist-runtime'
import { createResultCache } from './agent/result-cache'
import { createGitPull } from './agent/routes/control'
import { createAgentRuntime, noteTrainingLease, trainingBusy } from './agent/runtime'
import { serveWithRetry } from './agent/serve'
import { createTaskRunState } from './agent/task-state'
import { createTaskRunner } from './agent/task-run'
import {
  removeInstanceLock,
  runInstanceGuard,
  writeInstanceLock,
  type InstanceIdentity,
} from './agent/instance'
import { memoizedCodeHash } from './agent/codehash-memo'
import { createWeightStore } from './agent/weights'
import { diskFreeMB, sweepWorkdir, sweepWorkdirAtBoot } from './agent/workdir-io'
import { createDiskMonitor } from './agent/disk'
import { jsonResponse } from './agent/http'
import { REPO_ROOT } from './codehash-files'
import { PERSIST_IDLE_MS, PERSIST_POOL_FLOOR, PERSIST_SERVE_ENTRY } from './persist-pool'
import { createRolloutRunner, type RolloutRunner } from './rollout-runner'

// agent 日志（W3-6）：时间戳前缀搬进 logger，**不再替换全局 console**——测试/诊断
// import 本模块时不会劫持调用方的 stdout/stderr。所有本文件日志走 `log/logErr`。
const logger = createLogger()
const log = logger.log
const logErr = logger.err

// ---------------- CLI ----------------
/** 本机核数（**唯一口径**）：`physicalCores()` = min(真物理核, cgroup 配额, 亲和掩码)。 */
const CPUS = physicalCores()
/** CLI 解析一次、启动后冻结：先解析再声明 const，后续不再有可写配置。 */
const CLI_CONFIG = (() => {
  try {
    return resolveAgentConfig(
      parseAgentArgs(processArgv().args, {
        workers: CPUS,
        poolIdleMs: PERSIST_IDLE_MS,
        poolFloor: PERSIST_POOL_FLOOR,
        admissionWaitMs: ADMISSION_WAIT_MS,
        admissionQueueMax: ADMISSION_QUEUE_MAX,
      }),
    )
  } catch (e) {
    if (e instanceof ConfigError) {
      logErr(`[sampler-agent] ${e.message}`)
      logErr(usage())
      process.exit(2)
    }
    throw e
  }
})()
const {
  port,
  workers,
  poolIdleMs,
  poolFloor,
  cacheMaxBytes,
  cacheMaxItems,
  admissionWaitMs,
  admissionQueueMax,
  diskFloorMb,
  diskWarnMb,
  forceBun,
  persistEnabled,
  prewarmEnabled,
  allowJobs,
  devCode,
  jobMaxWorkers,
  jobIdleMs,
  takeover: cliTakeover,
} = CLI_CONFIG

/** 进程级可变状态（W3a）：入口只持有单个 runtime；路由/task-run 通过注入读它。 */
const rt = createAgentRuntime({
  cache: createResultCache({ maxBytes: cacheMaxBytes, maxItems: cacheMaxItems }),
})
const weights = createWeightStore({ dir: WORK_DIR, log })
const diskMonitor = createDiskMonitor({
  freeMB: diskFreeMB,
  floorMB: diskFloorMb,
  warnMB: diskWarnMb,
})

// ---------------- rollout 子进程运行时（node/V8 vs bun/JSC，§353） ----------------
function rolloutRunner(): RolloutRunner {
  if (!rt.runner) {
    rt.runner = createRolloutRunner({
      repoRoot: REPO_ROOT,
      bundleDir: BUNDLE_DIR,
      codeHash: memoizedCodeHash(),
      forceBun,
      log,
    })
  }
  return rt.runner
}

/** 当前训练代码（`POST /v1/code` 切换；generation 用来隔离旧池 worker）。 */
const activeCode = createActiveCodeStore({
  generation: 0,
  root: REPO_ROOT,
  codeHash: memoizedCodeHash(),
  source: 'repo',
})

/** 启动字节锁存：dev 快照只能换引擎/导出器，不能换正在运行的 agent。 */
const bootGuard = createSnapshotBootGuard(REPO_ROOT)

/**
 * 长驻池运行时（W3b）：状态/熔断/进程 IO 都在模块里，入口只给启动计划。
 * 自定义代码根（dev 快照）强制 bun 臂：node 预打包缓存只按 REPO_ROOT 构建。
 */
const persistRuntime = createPersistRuntime({
  workers,
  poolFloor,
  poolIdleMs,
  enabled: persistEnabled,
  prewarmEnabled,
  activeCode: () => activeCode.current(),
  launch: (code: ActiveCode) =>
    code.root === REPO_ROOT
      ? rolloutRunner().launch(PERSIST_SERVE_ENTRY, [PERSIST_SERVE_ENTRY])
      : {
          cmd: process.execPath,
          argv: [path.join(code.root, PERSIST_SERVE_ENTRY)],
          engine: 'bun' as const,
        },
  log,
})

// ---------------- ad-hoc 作业（默认关；--allow-jobs 才接受任意入口代码） ----------------
const tasks = createTaskRunState()
const bundles = createBundleStore({ dir: path.join(WORK_DIR, 'bundles'), log })
const JOBS_DIR = path.join(WORK_DIR, 'jobs')
const BUNDLE_KEEP = 5
const jobs = createJobManager({
  bundles,
  jobsDir: JOBS_DIR,
  allowJobs,
  maxConcurrent: jobMaxWorkers,
  idleMs: jobIdleMs,
  rootKeep: BUNDLE_KEEP,
  canStartJob: () => trainingBusy(rt, tasks.inflight.size),
  log,
  createRunner: (spec) =>
    createJobRunner({
      root: spec.root,
      entry: spec.entry,
      jobId: spec.jobId,
      workers: spec.workers,
      freshEvery: spec.freshEvery,
      canSpawn: () => !trainingBusy(rt, tasks.inflight.size),
      log,
    }),
  probeEntry: (root, entry) => probeJobEntry({ root, entry }),
})

/** bundle 引用：活跃 job + activeCode；boot/闲置回收后也要 prune（含 `.tmp-*`）。 */
const pruneBundles = (): void => {
  const pinned = new Set(jobs.list().map((job) => job.bundleHash))
  pinned.add(activeCode.current().codeHash)
  bundles.prune(BUNDLE_KEEP, pinned)
}

// 切代码：空闲旧 worker 立即回收，在飞旧 worker 结算后回收。预热由 `/v1/code`
// 按 `X-Prewarm-Workers` 显式触发（`?prewarm=wait` 时把 codeUpdating 保持到预热完成）。
activeCode.subscribe(() => {
  persistRuntime.recycleStale()
})

const shutdownAll = (): void => {
  persistRuntime.shutdown()
  jobs.shutdown()
}

// ---------------- 运维控制：git pull（/v1/update、/v1/restart 共用） ----------------
const runGitPull = createGitPull(REPO_ROOT)
const authKey = createAuthKey(log, logErr)

// ---------------- state ----------------
const admission = createAdmission({
  capacity: () => workers,
  queueMax: admissionQueueMax,
  waitMs: admissionWaitMs,
})

const taskRunner = createTaskRunner({
  runtime: rt,
  tasks,
  weights,
  persist: persistRuntime,
  persistEnabled,
  runner: rolloutRunner,
  admission,
  log,
  logErr,
  workDir: WORK_DIR,
  repoRoot: REPO_ROOT,
  codeRoot: () => activeCode.current().root,
})

const admit = createAdmit({ admission, workers, log })

const sweep = (nowMs?: number): void => sweepWorkdir(() => weights.liveFiles(), nowMs)
const agentFacts = createAgentFacts({
  runtime: rt,
  admission,
  diskMonitor,
  runner: rolloutRunner,
  cpus: CPUS,
  workers,
  codeHash: () => activeCode.current().codeHash,
  codeSource: () => activeCode.current().source,
  agentCodeHash: memoizedCodeHash,
  agentVersion: cachedGitShortHash,
})
const instanceIdentity: InstanceIdentity = {
  port,
  bootId: rt.bootId,
  startedAt: rt.startedAt,
  authKey,
  codeHash: () => activeCode.current().codeHash,
}

// ---------------- HTTP 路由 ----------------
const handler = createAgentHandler({
  authKey,
  onRejected: () => {
    rt.rejectedCount++
  },
  runtime: rt,
  tasks,
  weights,
  weightsOf: (kind, sha, course) => weights.get(kind, sha, course),
  latestWeightsOfKind: (kind) => weights.latest(kind),
  sweepWorkdir: sweep,
  log,
  logErr,
  diskFreeMB,
  diskFloorMb,
  admit,
  releaseAdmission: () => admission.release(),
  taskRunner,
  persistEnabled,
  jobs,
  bundles,
  activeCode,
  isTrainingBusy: () => trainingBusy(rt, tasks.inflight.size),
  workers,
  prewarmPersist: (target) => persistRuntime.prewarm(target),
  resetPersistBreaker: () => persistRuntime.resetBreaker(),
  noteTrainingLease: () => noteTrainingLease(rt),
  allowJobs,
  devCode,
  jobWorkers: jobMaxWorkers,
  bundleKeep: BUNDLE_KEEP,
  bootGuard,
  persistStats: () => persistRuntime.stats(),
  persistFloor: Math.min(poolFloor, workers),
  poolIdleMs,
  facts: agentFacts,
  runGitPull,
  killPersistPool: shutdownAll,
  removeInstanceLock: () => removeInstanceLock(),
  writeInstanceLock: () => writeInstanceLock(instanceIdentity),
  restartArgv: processArgv(),
  repoRoot: REPO_ROOT,
  workDir: WORK_DIR,
})

// ---------------- entry ----------------
if (import.meta.main) {
  if (CLI_CONFIG.printCodeHash) {
    log(memoizedCodeHash())
    process.exit(0)
  }
  if (CLI_CONFIG.printCodeHashFiles) {
    const { codeHashReport } = await import('./codehash-files')
    // F4：TSV 报告（与 codehash-report.ts / common.distribution.code_hash_report() 同格式）。
    // logger 会加时间戳前缀；F4 TSV 要走原始 stdout 才能与 Python 报告逐字节 diff。
    process.stdout.write(codeHashReport() + '\n')
    process.exit(0)
  }
  if (CLI_CONFIG.help) {
    log(usage())
    process.exit(0)
  }
  // --allow-jobs / --dev-code 都是远程代码执行面：启动前做能力性预检并响亮告警。
  // 代码层不能替代 OS 隔离；严格模式（SAMPLER_JOB_SAFETY_STRICT=1）下拒绝带告警启动。
  if (allowJobs || devCode) {
    const safety = checkJobSafety({
      allowJobs,
      devCode,
      uid: typeof process.getuid === 'function' ? process.getuid() : null,
      repoWritable: (() => {
        try {
          fs.accessSync(REPO_ROOT, fs.constants.W_OK)
          return true
        } catch {
          return false
        }
      })(),
      env: process.env,
    })
    for (const warning of safety.warnings) logErr(`[sampler-agent] WARNING job safety: ${warning}`)
    if (safety.warnings.length === 0) log('[sampler-agent] job safety preflight: ok')
    if (process.env.SAMPLER_JOB_SAFETY_STRICT === '1' && safety.warnings.length > 0) {
      logErr('[sampler-agent] job safety strict preflight failed; refusing to start')
      process.exit(2)
    }
  }
  // 只在真起服务时告警：bun test 的 argv 也含 --timeout/--parallel，不能在 import 时刷屏。
  if (CLI_CONFIG.unknown.length > 0) {
    logErr(`[sampler-agent] 忽略未知参数: ${CLI_CONFIG.unknown.join(' ')}`)
  }
  // boot 收敛（工作目录 + 旧权重 + 被强杀进程残留）：**只在本进程真的起服务时做**。
  // 必须在 runInstanceGuard **之前**——锁文件就住 WORK_DIR（目录得先存在）。
  sweepWorkdirAtBoot(sweep, log)
  // 单实例互斥（plan/sampler-single-instance.plan.md §3.1）：第二个实例必须响亮拒起。
  // 必须在预热**之前**——预热可长达 ~80s，若先预热再抢锁，两个冷启动实例会双双通过判定。
  rt.instanceGuard = await runInstanceGuard({
    ...instanceIdentity,
    takeover: cliTakeover,
    log,
    logErr,
  })
  // 单实例锁拿到后再清：注册表为空 ⇒ jobs/ 下所有目录都是上次进程的孤儿。
  sweepOrphanJobRoots(JOBS_DIR, [], log)
  // 启动时 bundle 也收敛：清 `.tmp-*`/无 `.complete` 半目录，保 activeCode + 最近 K。
  pruneBundles()
  // §353：先探测 node + 预打包 exporter（日志进启动行之前，便于巡检一眼看到引擎）。
  rolloutRunner()
  // 启动预热：**bind 之前** await（理由见 persist-runtime.prewarm 头注释——a95/proot 上
  // fork 阻塞事件循环 ~7s/次，边上线边预热 ⇒ 上线即被判 ping failed）。best effort。
  try {
    await persistRuntime.prewarm()
  } catch {
    /* best effort：预热失败不影响服务 */
  }
  log(
    `[sampler-agent] listening on 0.0.0.0:${port} workers=${workers} cache=${(cacheMaxBytes / (1024 * 1024)).toFixed(0)}MB/${cacheMaxItems} ` +
      `codeHash=${memoizedCodeHash().slice(0, 12)}… agentVersion=${cachedGitShortHash()} cpus=${CPUS} ` +
      `rolloutEngine=${rolloutRunner().engine}${rolloutRunner().node ? ` (node ${rolloutRunner().node!.version})` : ''} ` +
      `guard=${rt.instanceGuard} pid=${process.pid} bootId=${rt.bootId}`,
  )
  // Bun.serve 的 idleTimeout 上限 255s，而单局最长 ~480s——仅靠它不足以阻止长静默 task 连接被回收。
  // 因此设 idleTimeout=255(允许的最大值) + task 响应流式的"保活 chunk"（每 20s 发一个空格字节），
  // 双重保证等待中的 task 连接不被 server 空闲回收（否则 trainer 端报 Remote end closed）。
  // trainer 在 gunzip 前 strip 掉这些空格字节（见 common.distribution.fetch_task）。
  // serveWithRetry：/v1/restart 后新实例可能瞬间撞 EADDRINUSE（旧实例尚在退出），轮询重试。
  // SIGTERM/SIGINT（手动停止）时取消未完成的 restart 交接——避免"手动停了服务，
  // 重启交接的 detached 子进程又把服务拉起来"（2026-08-30 用户报告）。
  installShutdownHandlers({
    runtime: rt,
    log,
    shutdownPool: shutdownAll,
    removeLock: () => removeInstanceLock(),
  })
  rt.activeServer = serveWithRetry(port, (req) =>
    handler(req).catch((e: unknown) => {
      rt.lastError = `${new Date().toISOString()} handler: ${e instanceof Error ? e.message : String(e)}`
      return jsonResponse({ error: 'internal error', detail: rt.lastError }, 500)
    }),
  )
  // 起听成功：刷新锁（落定 pid/bootId/startedAt/codeHash8 的最终事实；§3.3）。
  // 早于预热的那次 'wx' 抢占关掉冷启动竞态，这一笔只是把「已在服务」写实。
  writeInstanceLock(instanceIdentity)
  // 空闲回收节拍（默认开：floor=min(4, workers)、阈值 30min；`--pool-idle-ms 0` 关）。
  persistRuntime.startReapTicker()
  // 作业闲置回收节拍（默认 30min；`--job-idle-ms 0` 关）。
  if (jobIdleMs > 0) {
    const jobTicker = setInterval(() => {
      try {
        jobs.sweep()
        pruneBundles()
      } catch {
        /* best effort */
      }
    }, 60_000) as ReturnType<typeof setInterval> & { unref?: () => void }
    jobTicker.unref?.()
  }
  // 近 30 分钟产出摘要（每 10 分钟一行；2026-10-18 用户指令——两个 log 都看不出最近贡献）。
  taskRunner.startOutputTicker()
}
