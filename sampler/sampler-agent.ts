/**
 * tools/dist/sampler-agent.ts — 分布式采样节点（bun 零依赖常驻服务）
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
 *   GET  /v1/status   健康快照（巡检用）。 *   GET /v1/ping     存活 + codeHash + bunVersion + agentVersion + cpus + workers。
 *
 * 仅用 bun/node 内建（Bun.serve / node:child_process / node:zlib / node:crypto /
 * node:fs），零 npm 第三方依赖、无构建步骤（bun 直跑 TS 源码）。Bun.serve 若出现
 * 稳定性问题，允许降级为等价的 node:http 实现（协议不变）。
 *
 * 启动：bun tools/dist/sampler-agent.ts --port 8443 [--workers N] [--cache-mb 2048]
 *      [--admission-wait-ms N] [--admission-queue-max N]（池满时排队等空槽；0 = 旧行为立即 busy）
 * 首启生成随机 authKey 写同目录 agent.auth 并打印一次；运维复制到 rl-config.json。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
// /v1/restart 防循环 grace 护栏（独立纯函数文件，与单测共享——2026-09-01 重启循环修复）
import { physicalCores } from '../tools/lib/cores'
import { ADMISSION_QUEUE_MAX, ADMISSION_WAIT_MS, createAdmission } from './admission-queue'
import { ConfigError, parseAgentArgs, usage } from './agent/config'
import {
  AGENT_AUTH_PATH,
  BUNDLE_DIR,
  LEGACY_AGENT_AUTH_PATH,
  LOCK_PATH,
  WORK_DIR,
} from './agent/paths'
import { createResultCache } from './agent/result-cache'
import { createAgentRuntime } from './agent/runtime'
import { createLogger } from './agent/log'
import { createWeightStore } from './agent/weights'
import {
  DISK_FLOOR_MB,
  DISK_HYST_MB,
  DISK_WARN_MB,
  createDiskMonitor,
  decideTaskAdmission,
} from './agent/disk'
import { acceptAsyncTask, pollAsyncResult } from './agent/async-result'
import { binaryResponse, jsonResponse } from './agent/http'
import { buildPing, buildStatus, type AgentFacts, type DiskSnapshot } from './agent/capabilities'
import { DEFAULT_DECISION_K } from '../src/nn/decision-gate'
import {
  type OptionLayer,
  type TaskRequest,
  parseTaskQuery,
  taskKeyOf,
  taskKeyPartsOf,
  validateTaskRequestLate,
} from './agent/task-request'
import {
  RESTART_GRACE_MS,
  SUPERVISED_ENV,
  SUPERVISED_RESTART_EXIT_CODE,
  shouldAcceptRestart,
} from './restart-guard'
// BCV2 结果容器读写（服务耗时打点改口径用——unpack → 改 manifest → repack）。
// 本文件另有 v1 遗留 packContainer/unpackContainer（下方导出，兼容旧消费方），
// 故别名导入 v2 实现。
import {
  buildPack as buildPackV2,
  unpackContainer as unpackContainerV2,
} from '../tools/sim/pack-container'
// rollout 子进程运行时选择（node/V8 推理更快；§353）
import { createRolloutRunner, type RolloutRunner } from './rollout-runner'
// 长驻池纯策略（预热槽位分配 + 熔断状态机；单测共享，见 persist-pool.ts）
import {
  PERSIST_IDLE_MS,
  PERSIST_POOL_FLOOR,
  PERSIST_SERVE_ENTRY,
  persistModeFor,
  type PersistAttempt,
} from './persist-pool'
import { createPersistRuntime, type PoolWorker } from './agent/persist-runtime'
import { createRouter } from './agent/router'
import {
  cancelTaskState,
  createTaskRunState,
  currentOutputWindow as currentTaskOutputWindow,
  newInflightTask,
  noteTaskOutput as noteTaskOutputIn,
  type CancelVerdict,
} from './agent/task-state'
import type { OutputWindow } from './output-window'
// 工作目录磁盘收敛纯函数（boot 孤儿清理 + 权重文件保留；修正则 2026-09-08，§374）
import { staleOrphanPlan, sweepWeightFilePlan } from './workdir-cleanup'
// 「最近半小时产出」滑动窗口（2026-10-18 用户指令）：本文件**故意不逐局打日志**，累计计数
// 又读不出「最近还在不在产出」——一个 10 分钟的摘要行补上这层观测（纯逻辑在 output-window.ts）。
import { OUTPUT_LINE_EVERY_MS, formatOutputLine } from './output-window'
// 单实例互斥纯判定（plan/sampler-single-instance.plan.md，2026-09-29）：Linux 上为重启链开的
// SO_REUSEPORT 让第二个实例绑同一端口**静默成功** ⇒ EADDRINUSE 护栏失效（一台节点两个代码
// 版本同时服务）。判定表在 single-instance.ts（纯函数，单测共享）——本文件只做 IO 与接线。
import {
  HANDOFF_BOOTID_ENV,
  HANDOFF_ENV,
  PROBE_PATH,
  PROBE_TIMEOUT_MS,
  REFUSE_EXIT_CODE,
  decideSingleInstance,
  emptyProbe,
  instanceGuardOf,
  probeFromStatusJson,
  type LockInfo,
  type ProbeInfo,
} from './single-instance'
// codeHash 文件集展开（F3/F4 抽出，plan/dist-codehash-stale-fix.md）：纯实现 + 诊断
// 工具与单测共用；本文件重新导出以保持对外 API 稳定（console api.ts / dist-agent.test.ts）。
import {
  codeHashReport,
  collectCodeHashEntries,
  computeCodeHash,
  computeCodeHashFromFiles,
  REPO_ROOT,
} from './codehash-files'

export { collectCodeHashEntries, computeCodeHash, computeCodeHashFromFiles }

// agent 日志（W3-6）：时间戳前缀搬进 logger，**不再替换全局 console**——测试/诊断
// import 本模块时不会劫持调用方的 stdout/stderr。所有本文件日志走 `log/logErr`。
const logger = createLogger()
const log = logger.log
const logErr = logger.err

export { SHARD_FILES } from './agent/shards'

// ---------------- CLI ----------------
/** 本机核数（**唯一口径**）：`physicalCores()` = min(真物理核, cgroup 配额, 亲和掩码)，见
 * tools/lib/cores.ts。同一个值同时用于：① 缺省并发门 `workers`（= 长驻池上限）；
 * ② `/v1/ping`/`/v1/status` 上报的 `cpus`（无 concurrency 配置的节点拿它做派工回落）。
 * 2026-10-04 用户指令：两处都用**物理核**——池 worker 是 ~75–100MB 的重型常驻进程
 * （native 卷积库 + 权重装载；wasm 仅作 attestation 参考/回退），HT sibling 只共享执行单元与
 * L1/L2，按逻辑核预铺/放行只是把常驻内存翻倍（教义见 docs/nn/runtime-opt.md §23.6/§31）。
 * 为什么不读 `os.cpus().length`：容器里报宿主机核数（Kaggle 224 vs 配额 96）⇒ 派工与上报
 * 都虚高 2.3×（2026-09-25 云机 rollout 卡死的那条账）。 */
const CPUS = physicalCores()
/** CLI 解析一次、启动后冻结：先解析再声明 const，后续不再有可写配置。 */
const CLI_CONFIG = (() => {
  try {
    return parseAgentArgs(process.argv.slice(2), {
      workers: CPUS,
      poolIdleMs: PERSIST_IDLE_MS,
      poolFloor: PERSIST_POOL_FLOOR,
      admissionWaitMs: ADMISSION_WAIT_MS,
      admissionQueueMax: ADMISSION_QUEUE_MAX,
    })
  } catch (e) {
    if (e instanceof ConfigError) {
      logErr(`[sampler-agent] ${e.message}`)
      logErr(usage())
      process.exit(2)
    }
    throw e
  }
})()
const port = CLI_CONFIG.port
const workers = CLI_CONFIG.workers
/** 空闲回收（2026-10-04 用户指令「floor + 长阈值」）：池按需长起来，空闲超过阈值后把
 * 超出 floor 的收掉（旧行为只涨不回缩，最坏 = `workers` × ~75–100MB 常驻）。
 * `--pool-idle-ms 0` 关回收；floor 被 `workers` 夹取，保底热路径常见波次零冷启。 */
const poolIdleMs = CLI_CONFIG.poolIdleMs
const poolFloor = CLI_CONFIG.poolFloor
const cacheMaxBytes = CLI_CONFIG.cacheMaxBytes
const cacheMaxItems = CLI_CONFIG.cacheMaxItems
/** 准入排队（2026-11-01，docs/nn/runtime-opt.md §39）：池满时等空槽而不是立刻 503。
 *  `--admission-wait-ms 0` = 回退档（逐字节旧行为：池满立即 busy）。 */
const admissionWaitMs = CLI_CONFIG.admissionWaitMs
const admissionQueueMax = CLI_CONFIG.admissionQueueMax
const diskFloorMb = CLI_CONFIG.diskFloorOverride ?? DISK_FLOOR_MB
const diskWarnMb = CLI_CONFIG.diskWarnOverride ?? DISK_WARN_MB
if (!(diskFloorMb >= 512 && diskFloorMb <= 65536)) {
  logErr(`[sampler-agent] --disk-floor-mb 需在 [512, 65536]，收到 ${diskFloorMb}`)
  process.exit(2)
}
if (!(diskWarnMb >= diskFloorMb + DISK_HYST_MB)) {
  logErr(
    `[sampler-agent] --disk-warn-mb (${diskWarnMb}) 必须 >= --disk-floor-mb (${diskFloorMb}) + ${DISK_HYST_MB}`,
  )
  process.exit(2)
}
/** --no-node：强制 rollout 子进程走 bun（A/B 对照与回滚开关；见 rollout-runner.ts）。 */
const forceBun = CLI_CONFIG.forceBun
/** 长驻 worker（§368 提速④）：默认开（2026-09-08 用户指令"全量开关"）；
 * `--no-persist` 回退每局一次性 spawn。熔断/预热策略收在 ./persist-pool（纯函数）：连败到阈值
 * 只**停补位**（暖 worker 继续服务、冷却后放一次探针），不再停用整池。 */
const persistEnabled = CLI_CONFIG.persistEnabled
/** 启动预热 worker 池（2026-09-28 a95 归因）：默认开，`--no-prewarm` 关。 */
const prewarmEnabled = CLI_CONFIG.prewarmEnabled
/** 显式接管既有实例（运维兜底）：唯一不需要交接标记的接管入口（§3.1 判定表行 1）。 */
const cliTakeover = CLI_CONFIG.takeover
/** pool-page.ts 热加载缓存（W4 会随池页一起删除）。 */
const poolPageMod: { mtimeMs: number; mod: typeof import('./pool-page') | null } = {
  mtimeMs: -1,
  mod: null,
}

/** 进程级可变状态（W3a）：入口暂时持有单个 runtime；路由/task-run 的注入留到 W3b/W4。 */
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
// 推理同一个卷积内核（src/nn/conv）：**bun 臂走 native prebuilt（bun:ffi；首用 attest 3/3 vs
// wasm）**，node 臂没有 bun:ffi 才走 wasm32（prebuilt/wasm/conv.wasm）；native 失效时逐级回退。
// 引擎按启动微基准选（本机 2026-10 实测：bun 1.81ms[native] vs node 3.33ms[wasm] → bun）。
// agent 自身仍在 bun（Bun.serve / bunVersion 版本门 / codeHash 口径不变），只把
// 采样子进程按 runner 交给选定引擎：node 臂 = 预打包 exporter（--target=node）+ 同级 prebuilt。
/** 子进程失败摘要（2026-09-14 mac 节点 BC 语料事故）。
 *
 *  bun/node 的崩溃输出以**源码帧**开头（`111 |   const masks = new Uint8Array(...)`），
 *  真正的 `TypeError: ...` 行在其后，栈顶帧再后。回传给训练机的 reason 只保留 tail 的
 *  **前** 300 字符（见 failedTasks）⇒ 恰好只剩源码片段：17 局失败在训练机侧只表现为
 *  无错误类型的乱码。本函数优先提取「源码帧 + 错误类型行 + 栈顶帧」，都取不到才退回尾部。 */
export function summarizeChildFailure(output: string): string {
  const lines = output.split('\n')
  const errIdx = lines.findIndex(
    (l) => /^\s*(?:error: )?(?:\w*Error|Error)\b/.test(l) || /^\s*error:/.test(l),
  )
  if (errIdx >= 0) {
    const errLine = lines[errIdx].trim()
    const frame = lines
      .slice(errIdx + 1)
      .find((l) => /^\s+at /.test(l))
      ?.trim()
    // 错误行上方的源码帧（bun 打印 "行号 | 源码"）——保留可定位到具体行
    const where = lines
      .slice(Math.max(0, errIdx - 4), errIdx)
      .reverse()
      .find((l) => /^\s*\d+ \|/.test(l))
      ?.trim()
    return [errLine, frame, where].filter(Boolean).join(' | ')
  }
  return output.trim().slice(-500)
}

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

/** 长驻池运行时（W3b）：状态/熔断/进程 IO 都在模块里，入口只给启动计划。 */
const persistRuntime = createPersistRuntime({
  workers,
  poolFloor,
  poolIdleMs,
  enabled: persistEnabled,
  prewarmEnabled,
  launch: () => rolloutRunner().launch(PERSIST_SERVE_ENTRY, [PERSIST_SERVE_ENTRY]),
  log,
})

// ---------------- 运维控制：git pull / 重启（v3.7，用户需求 2026-08-27） ----------------
function git(args: string[]): string {
  const r = spawnSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  })
  if (r.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} rc=${r.status}: ${(r.stderr ?? '').trim().slice(0, 300)}`,
    )
  }
  return (r.stdout ?? '').trim()
}

/** 拉取指定 branch（缺省 = 当前分支）最新代码：fetch + reset --hard origin/<branch>。 */
function runGitPull(branch?: string): {
  branch: string
  oldSha: string
  newSha: string
  changed: boolean
} {
  const oldSha = git(['rev-parse', 'HEAD'])
  const cur = git(['branch', '--show-current']) || git(['rev-parse', '--abbrev-ref', 'HEAD'])
  const b = branch && branch !== '.' ? branch : cur
  // 用户指令（2026-08-30）：节点同步 = `git fetch` → `git checkout <branch>` →
  // `git pull`（ff-only）——**按分支同步，禁止 checkout/reset 到 hash**；分叉且
  // 工作区干净时才硬回齐（确定性节点契约）。工作区脏（有人手改）→ 拒绝破坏性
  // 同步并保持旧代码继续服务（此前曾把手动更新+重启中的节点打断）。
  const dirty = git(['status', '--porcelain']).trim().length > 0
  if (dirty) {
    throw new Error('working tree dirty — refusing destructive sync (manual state present)')
  }
  git(['fetch', 'origin', b])
  if (cur !== b) {
    git(['checkout', '-B', b, `origin/${b}`])
  } else {
    const ff = spawnSync('git', ['pull', '--ff-only', 'origin', b], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 120_000,
      windowsHide: true,
    })
    if (ff.status !== 0) {
      git(['reset', '--hard', `origin/${b}`]) // 分叉回齐（仅限干净树，见上）
    }
  }
  const newSha = git(['rev-parse', 'HEAD'])
  return { branch: b, oldSha, newSha, changed: oldSha !== newSha }
}

/**
 * 端口绑定重试：restart 后新实例会撞 EADDRINUSE，两种来源：
 *   ① 旧实例尚在退出（spawn 先于 exit，窗口 = delayMs）；
 *   ② 旧实例退出后监听 socket 处于 TIME_WAIT（最长 ~60s，20s 保活连接的半开
 *      状态所致——此时 lsof 看不到任何进程，2026-08-30 远程实测）。
 * 处置：Linux 开 reusePort（SO_REUSEPORT，重启链两端都设置后可即时重绑）+
 * 重试预算 120s（覆盖整个 TIME_WAIT 窗口）+ 错误匹配兜底（Bun 抛出的
 * SystemError 的 .code 在某些版本可能缺失，回退匹配 message 文本）。
 */
function serveWithRetry(
  port: number,
  fetchFn: (req: Request) => Promise<Response>,
): ReturnType<typeof Bun.serve> {
  const opts = {
    port,
    idleTimeout: 255,
    fetch: fetchFn,
    ...(process.platform === 'linux' ? { reusePort: true } : {}),
  } as Parameters<typeof Bun.serve>[0]
  const isAddrInUse = (e: unknown): boolean => {
    const code = (e as { code?: string })?.code ?? ''
    if (code.includes('EADDRINUSE')) return true
    return /EADDRINUSE|address in use/i.test(e instanceof Error ? e.message : String(e))
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return Bun.serve(opts)
    } catch (e) {
      if (!isAddrInUse(e) || attempt >= 240) throw e
      Bun.sleepSync(500) // 旧实例退出 / TIME_WAIT 消散
    }
  }
}

// ---------------- codeHash（与 nn-training/common/distribution.py 逐字节一致的双语契约） ----------------
// 实现已迁至 ./codehash-files（纯模块，无本文件模块加载副作用）；此处仅 re-export。

import { memoizedCodeHash } from './agent/codehash-memo'
import { applyPullResult } from './agent/update'
export { memoizedCodeHash } from './agent/codehash-memo'
export { applyPullResult } from './agent/update'

function gitShortHash(): string {
  try {
    const r = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
    })
    return r.status === 0 ? r.stdout.trim() : 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * memo 化 gitShortHash：进程启动/首次调用算一次缓存，**与 codeHash 同生命周期**（F2：
 * pull 不改变本进程在跑的代码，故不失效）。否则每次 /v1/ping /v1/status 都 spawn 一次
 * git 子进程——在 proot/ptrace 环境每次 fork+exec+读 .git 被拖到几十秒，是弱机上的
 * 隐藏瓶颈。
 */
function cachedGitShortHash(): string {
  if (gitShortMemo.value === null) gitShortMemo.value = gitShortHash()
  return gitShortMemo.value
}

/** 模块级 memo 单元：null=未算，非 null=缓存值；进程内一经算出就不再失效（F2）。 */
const gitShortMemo: { value: string | null } = { value: null }

// ---------------- engine_epoch 已**不再**是节点门字段（2026-09-17） ----------------
// 用户指令：唯一事实来源 = tools/agent/codehash-files.txt，rollout 与 eval 同源。
// 故 /v1/ping 只报 codeHash，eval 侧与 rollout 侧比的是**同一个值**；engine_epoch 退为
// **账本记录值**（= sha256(codeHash)[0:16]，训练机侧算：common.codehash.compute_engine_epoch /
// dashboard/src/evalboard/engine.ts）——它不再是节点门判据，也就没有 node↔trainer 的
// 字段契约，不必出现在 ping 里（旧 agent 的 engineEpoch 字段被忽略即可）。

// ---------------- authKey ----------------
function loadOrCreateAuthKey(): string {
  if (fs.existsSync(AGENT_AUTH_PATH)) {
    const key = fs.readFileSync(AGENT_AUTH_PATH, 'utf8').trim()
    if (key) return key
  }
  // 一次性兼容：把迁移前的 tools/agent/agent.auth 搬过来（copy+rm 而非 rename：
  // 节点上两份路径可能跨挂载点）。失败不阻塞起服，但必须响亮——下一步就是 401。
  try {
    if (fs.existsSync(LEGACY_AGENT_AUTH_PATH)) {
      fs.copyFileSync(LEGACY_AGENT_AUTH_PATH, AGENT_AUTH_PATH, fs.constants.COPYFILE_EXCL)
      fs.chmodSync(AGENT_AUTH_PATH, 0o600)
      fs.rmSync(LEGACY_AGENT_AUTH_PATH, { force: true })
      const migrated = fs.readFileSync(AGENT_AUTH_PATH, 'utf8').trim()
      if (migrated) {
        log(`[sampler-agent] authKey migrated -> ${AGENT_AUTH_PATH}`)
        return migrated
      }
    }
  } catch (e) {
    logErr(`[sampler-agent] WARN: authKey 迁移失败（${String(e)}）——回退为新密钥，需同步 rl-config`)
  }
  const key = randomBytes(32).toString('base64url')
  fs.writeFileSync(AGENT_AUTH_PATH, key + '\n', { mode: 0o600 })
  log(`[sampler-agent] authKey generated -> ${AGENT_AUTH_PATH}\n[sampler-agent] authKey=${key}`)
  return key
}

// ---------------- state ----------------
// 计数/runner/404 窗口已归 rt（W3a）；任务 Map/环已归 task-state（W3b）。
const tasks = createTaskRunState()

/** 测试/兼容入口：默认 task-run 状态上的产出窗口。 */
export function noteTaskOutput(mode: string, iterId: string, ok: boolean): void {
  noteTaskOutputIn(tasks, mode, iterId, ok)
}

/** 当前窗口视图（`/v1/status` 与摘要行共用一次计算，避免两处数字漂开）。 */
function currentOutputWindow(): OutputWindow {
  return currentTaskOutputWindow(tasks, rt.startedAt)
}

/** /v1/cancel 的纯判定（导出供单测）。 */
export { cancelTaskState, type CancelVerdict } from './agent/task-state'

/** 取消一个在飞任务（幂等）；返回 not-found 时 handler 回 404。 */
function cancelTask(key: string): CancelVerdict {
  const verdict = cancelTaskState(tasks.inflight.get(key))
  if (verdict === 'cancelled') {
    rt.cancelledTotal++
    log(`[sampler-agent] task CANCELLED key=${key}`)
  }
  return verdict
}

// ---------------- 节点池监控页（③，2026-08-30 用户指令） ----------------
// 实现已拆至独立文件 tools/agent/pool-page.ts（不在 dist codeHash 集内——
// 节点监控调整不触发全节点升级波）。本文件只保留 GET /pool handler 接线。

// pool-page 热加载（2026-09-06 用户指令）：pool-page.ts 改动免重启 agent。
// 按 mtime 键控动态 import——mtime 未变直接复用模块句柄（零重复加载）；变了以
// `?m=<mtimeMs>` 为新键重新 import（每个文件版本只占一个模块记录，旧版失去
// 引用即可 GC，不随请求数累积；Bun 1.4.0 探针实测：同键命中缓存、换键即新
// 模块、坏文件抛可捕获的 BuildMessage）。加载失败（编辑中的半文件/语法错误）
// 沿用上一版可用模块并打日志——页面永不因 pool-page 的坏状态 500。注意：本
// 文件自身在 dist codeHash 集内，本次接线改动是最后一次节点升级波；此后
// pool-page.ts 的调整既免重启也不触碰 codeHash。
async function loadPoolPage(): Promise<typeof import('./pool-page') | null> {
  try {
    const mtimeMs = fs.statSync(path.join(import.meta.dir, 'pool-page.ts')).mtimeMs
    if (poolPageMod.mod && poolPageMod.mtimeMs === mtimeMs) return poolPageMod.mod
    const mod = await import(`./pool-page.ts?m=${mtimeMs}`)
    poolPageMod.mtimeMs = mtimeMs
    poolPageMod.mod = mod
    log(`[sampler-agent] pool-page.ts hot-reloaded (mtime=${Math.round(mtimeMs)})`)
    return mod
  } catch (e) {
    logErr(
      `[sampler-agent] pool-page.ts hot-reload FAILED — serving previous version: ` +
        `${String(e).slice(0, 160)}`,
    )
    return poolPageMod.mod ?? null
  }
}

/** rl-config 节点清单与 local 槽位（pool 页用；从 monitor 侧同规则读取）。 */
function poolNodes():
  { id: string; url: string; authKey: string; enabled: boolean; concurrency: number }[] | null {
  try {
    const cfgPath = path.join(REPO_ROOT, 'nn-training', 'rl-config.json')
    if (!fs.existsSync(cfgPath)) return null
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
      nodes?: Array<{
        id?: string
        url: string
        authKey?: string
        enabled?: boolean
        concurrency?: number
      }>
    }
    const nodes = (cfg.nodes ?? [])
      .filter((n) => n && typeof n.url === 'string')
      .map((n) => ({
        id: n.id || n.url,
        url: n.url,
        authKey: n.authKey ?? '',
        enabled: n.enabled !== false,
        concurrency: n.concurrency ?? 1,
      }))
    return nodes.length > 0 ? nodes : null
  } catch {
    return null
  }
}

function poolLocalSlots(): number | null {
  try {
    const cfgPath = path.join(REPO_ROOT, 'nn-training', 'rl-config.json')
    if (!fs.existsSync(cfgPath)) return null
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { rl?: { local_slots?: number } }
    const v = cfg.rl?.local_slots
    return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null
  } catch {
    return null
  }
}

async function renderPoolPageLocal(): Promise<string> {
  const pool = await loadPoolPage()
  if (!pool)
    return '<html><body><p>pool-page.ts unavailable — see sampler-agent log</p></body></html>'
  return pool.renderPoolPage({
    workers,
    inflight: tasks.inflight,
    gamesDoneTotal: rt.gamesDoneTotal,
    localHash: memoizedCodeHash,
    nodes: poolNodes(),
    localSlots: poolLocalSlots(),
  })
}

// v3.7+ 权重桶已迁至 ./agent/weights（W3-3）：入口只保留同名导出以稳定旧消费方。
// 多课程/多训练流的 (course, kind) 分桶、磁盘回查、retention 都在 store 内。
export {
  WEIGHT_BUCKETS_PER_KIND,
  weightFileBase,
  kindOk,
  weightsKeyOk,
  readWeightsFile,
  weightsCachedInBucket,
} from './agent/weights'

/**
 * 权重查找（内存桶 → 磁盘回查）；`course` = 本局属于哪门课（空串 = 旧单课程桶）。
 *
 * 内存三跳（本课桶 → 旧单课程桶 → 任意同 kind 桶）见 `weight-buckets.findSha`——sha 内容
 * 寻址，命中哪个桶都是同一份字节。未命中再回查磁盘（2026-09-19：agent 一重启内存桶就空，
 * 而文件仍在 WORK_DIR ⇒ 旧实现会把**盘上就有的**权重答 409，客户端白传一份）。
 * `dir` 仅供单测注入隔离目录（生产走缺省 WORK_DIR）。
 */
export function weightsOf(kind: string, wver: string, course = '', dir: string = WORK_DIR) {
  return weights.get(kind, wver, course, dir)
}

/**
 * 「最新桶」语义（intent/goal 评估用）：内存桶按插入序取最后一个；**桶空则回查磁盘**取 mtime 最新的一份。
 *
 * 为什么：`/v1/task` 的 `policy=intent-exec|goal` 前置检查与 runGame 的 `--intent-weights/--goal-weights`
 * 都走这里——agent 一重启内存桶就空，而 intent/goal 权重文件还在盘上 ⇒ intent-exec / goal 评估整轮 409
 *「intent weights not cached」（与 per-tick 的 wver 409 同类，只是走「最新桶」而非精确 sha）。
 *
 * `dir` 仅供单测注入隔离目录。
 */
export function latestWeightsOfKind(kind: string, dir: string = WORK_DIR) {
  return weights.latest(kind, dir)
}
/** authKey（惰性）：**不在模块顶层生成**——单测/诊断工具 import 本模块不该往
 *  `sampler/agent.auth` 写秘密文件（导入副作用，2026-10-20 与工作目录扫掠同批清理）。 */
function authKey(): string {
  if (rt.authKey === null) rt.authKey = loadOrCreateAuthKey()
  return rt.authKey
}

/** boot 收敛（§374）：清被杀进程残留的 game-* 孤儿 / 陈旧 pid，权重按 kind 收敛到最新
 *  KEEP 份——重启后内存桶为空，旧文件若无人清扫会无限累积（此前正则不匹配 kind 命名）。
 *
 *  ★ **只能在 `import.meta.main` 里调用**（2026-10-20 事故）：它拿**本进程的内存桶**当
 *  「谁还在用」的判据。任何 import 本模块的进程（`bun run check` 的测试、诊断工具）桶是
 *  空的 ⇒ 会把这个正在服务的 agent 仍在引用的权重文件删掉（每 kind 只留 4 份）⇒ 下一局
 *  子进程 `readFileSync(weightsPath)` ENOENT。历史实现写在模块顶层，pre-commit 跑门禁
 *  就等于对着生产节点做删除；回归用例：`tests/agent/sampler-import-side-effects.test.ts`。 */
function sweepWorkdirAtBoot(): void {
  fs.mkdirSync(WORK_DIR, { recursive: true })
  const workdirBefore = fs.readdirSync(WORK_DIR).length
  try {
    sweepWorkdir()
    const swept = workdirBefore - fs.readdirSync(WORK_DIR).length
    if (swept > 0) log(`[sampler-agent] workdir swept @boot (${swept} stale entries removed)`)
  } catch {
    /* best effort */
  }
}

function diskFreeMB(): number | null {
  type StatFsLike = { bavail: number; bsize: number }
  const f = fs as unknown as { statfsSync?: (p: string) => StatFsLike }
  try {
    if (typeof f.statfsSync !== 'function') return null
    const s = f.statfsSync.call(fs, WORK_DIR)
    return Math.floor((s.bavail * s.bsize) / (1024 * 1024))
  } catch {
    return null
  }
}

// ---------------- 磁盘水位（plan/self-node-disk-alert） ----------------
// 分级/准入/阈值/档位记忆已迁至 ./agent/disk（W3-5）；入口保留同名导出以稳定旧消费方。
export {
  DISK_FLOOR_MB,
  DISK_WARN_MB,
  DISK_HYST_MB,
  classifyDiskFree,
  createDiskMonitor,
  decideTaskAdmission,
  type DiskLevel,
} from './agent/disk'

/** 生效值（观测/测试用；agent 是单实例进程，启动后不变）。 */
export function diskThresholds(): { floorMB: number; warnMB: number } {
  return diskMonitor.thresholds()
}

/** ping/status 共用的磁盘事实（两处**同源同拍**；不可知时 `level=null` 而不是编一个档位）。 */
function diskReport(): DiskSnapshot {
  return diskMonitor.report()
}

/** 两路由共享的基础事实（每请求构造一次；`diskReport()` 仍是一处单点）。 */
function agentFacts(): AgentFacts {
  const runner = rolloutRunner()
  return {
    pid: process.pid,
    bootId: rt.bootId,
    instanceGuard: rt.instanceGuard,
    codeHash: memoizedCodeHash(),
    bunVersion: Bun.version,
    agentVersion: cachedGitShortHash(),
    cpus: CPUS,
    workers,
    admission: {
      active: admission.active(),
      waiting: admission.waiting(),
      ...admission.counters(),
    },
    rolloutEngine: runner.engine,
    nodeVersion: runner.node?.version ?? null,
    disk: diskReport(),
  }
}

/**
 * 工作目录磁盘收敛（boot + 权重切换时调用）：
 *  - 权重文件按 kind 各留最新 KEEP 份（修正则匹配 weights-<kind>-<sha16>.json）；
 *    在飞权重桶引用的文件跳过（删掉即 /v1/task 409/局失败）；
 *  - 清 mtime 早于 STALE_ORPHAN_MS 的 game-* 孤儿目录（被杀进程残留，finally 无法执行）
 *    与陈旧 agent.pid/agent-child.pid（年龄门防误删 /v1/restart 交接窗口内父进程在飞局）。
 * 逻辑在 workdir-cleanup.ts（纯函数，单测共享）；此处只做 IO 与在飞桶枚举。
 */
function sweepWorkdir(nowMs = Date.now()): void {
  try {
    const live = weights.liveFiles()
    const names = fs
      .readdirSync(WORK_DIR)
      .filter(
        (n) =>
          /^weights-[a-z]+-[0-9a-f]{16}\.json$/.test(n) ||
          /^game-\d+-\d+$/.test(n) ||
          n === 'agent.pid' ||
          n === 'agent-child.pid',
      )
    const entries = names.map((name) => ({
      name,
      mtimeMs: fs.statSync(path.join(WORK_DIR, name)).mtimeMs,
    }))
    const del = sweepWeightFilePlan(entries, live)
    const { games, pids } = staleOrphanPlan(entries, nowMs)
    for (const name of [...del, ...games, ...pids]) {
      try {
        fs.rmSync(path.join(WORK_DIR, name), { recursive: true, force: true })
      } catch {
        /* busy — next sweep */
      }
    }
  } catch {
    /* best effort */
  }
}

// ---------------- 单实例互斥（plan/sampler-single-instance.plan.md，2026-09-29） ----------------
// 为什么需要它：Linux 上 serveWithRetry 为重启链开了 SO_REUSEPORT（TIME_WAIT 即时重绑），
// 副作用是第二个实例绑同一端口也**静默成功** ⇒ 一台节点两个代码版本同时服务、codeHash 门
// 变成抽签（旧版本 shard 进 payload ⇒ 云 worker 一算就炸）。处置：起听前用「HTTP 探活优先 +
// pid 锁兜底」判定（single-instance.ts 纯函数），锁用 'wx' 独占创建关掉冷启动竞态；
// 默认拒起（exit 非 0），接管只认 --takeover / 交接标记（§1.4-1/2：不关 reusePort、不自动杀旧）。

/** `process.kill(pid, 0)`：ESRCH = 已死；EPERM = 活着但不属于本进程（也算活着）。 */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as { code?: string }).code === 'EPERM'
  }
}

/** 读锁（坏 JSON / 缺 pid 一律 null ⇒ 退回探活判据）；pidAlive/isSelf 在此就地推出。 */
function readInstanceLock(): LockInfo | null {
  try {
    const raw = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8')) as {
      pid?: unknown
      bootId?: unknown
    }
    if (typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0) return null
    return {
      pid: raw.pid,
      pidAlive: pidAlive(raw.pid),
      isSelf: raw.pid === process.pid,
      ...(typeof raw.bootId === 'string' ? { bootId: raw.bootId } : {}),
    }
  } catch {
    return null
  }
}

/** 锁内容（§3.3）：pid + bootId + startedAt + codeHash8——「谁在服务」的最小事实集。 */
function instanceLockBody(): Record<string, unknown> {
  return {
    pid: process.pid,
    bootId: rt.bootId,
    startedAt: rt.startedAt,
    codeHash8: memoizedCodeHash().slice(0, 8),
  }
}

/** 原子抢占（'wx' 独占创建）。false = 已有锁（另一个实例先到）= 冷启动竞态的输家判决。 */
function acquireInstanceLock(): boolean {
  try {
    fs.writeFileSync(LOCK_PATH, JSON.stringify(instanceLockBody()), { flag: 'wx' })
    return true
  } catch {
    return false
  }
}

/** 覆盖写（自己拥有时刷新；交接 child 接管后落自己的事实）。 */
function writeInstanceLock(): void {
  try {
    fs.writeFileSync(LOCK_PATH, JSON.stringify(instanceLockBody()))
  } catch {
    /* best effort */
  }
}

/** 尽力删锁（退出 / 交接路径；失败无害——陈旧判定会兜）。 */
function removeInstanceLock(): void {
  try {
    fs.rmSync(LOCK_PATH, { force: true })
  } catch {
    /* best effort */
  }
}

/** 本机探活：`127.0.0.1:<port>/v1/status`（带 authKey）。任何失败 = 探不到。 */
async function probeLocalInstance(): Promise<ProbeInfo> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS)
  try {
    const res = await fetch(`http://127.0.0.1:${port}${PROBE_PATH}`, {
      headers: { authorization: `Bearer ${authKey()}` },
      signal: ac.signal,
    })
    if (!res.ok) return emptyProbe()
    return probeFromStatusJson(await res.json())
  } catch {
    return emptyProbe()
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 起听前的互斥判定（§3.1）：refuse ⇒ 响亮拒起（exit 非 0 + 指路）；否则抢到锁才继续。
 * 判定与抢锁之间仍有窄窗口（另一个实例同时冷启动）⇒ 'wx' 失败者同样拒起。
 */
async function runInstanceGuard(): Promise<void> {
  const verdict = decideSingleInstance({
    selfPid: process.pid,
    lock: readInstanceLock(),
    probe: await probeLocalInstance(),
    handoff: process.env[HANDOFF_ENV] === '1',
    takeover: cliTakeover,
    handoffParentPid: process.ppid,
    handoffBootId: process.env[HANDOFF_BOOTID_ENV] ?? null,
  })
  if (verdict.action === 'refuse') {
    logErr(`[sampler-agent] refusing to start: ${verdict.reason}`)
    process.exit(REFUSE_EXIT_CODE)
  }
  rt.instanceGuard = instanceGuardOf(verdict.action)
  // 接管既有事实（交接 child / 陈旧残留 / 显式 --takeover）：先清旧锁再原子抢占。
  if (cliTakeover || verdict.action !== 'serve') removeInstanceLock()
  if (!acquireInstanceLock()) {
    logErr(
      `[sampler-agent] refusing to start: another instance won the lock race (${LOCK_PATH})` +
        ` — 停掉既有实例后重启本进程；确认强接管请用 --takeover`,
    )
    process.exit(REFUSE_EXIT_CODE)
  }
  log(`[sampler-agent] instance guard: ${verdict.action} (${verdict.reason})`)
}

// ---------------- game execution ----------------

export { packContainer, unpackContainer } from './agent/container-v1'

// ---------------- §368 提速④：长驻 worker 池（--persist，默认关） ----------------
// 池运行时已迁至 ./agent/persist-runtime（W3b）；入口只注入启动计划、时钟与日志。
// 纯策略（熔断/mode 表/reapPlan）仍在 ./persist-pool。

function prewarmPersistPool(): Promise<void> {
  return persistRuntime.prewarm()
}

/** 起「近 30 分钟产出」摘要节拍（每 10 分钟一行；用户 2026-10-18 指令）。 */
export function startOutputTicker(say: (line: string) => void = log): void {
  const t = setInterval(() => {
    try {
      say(
        `[sampler-agent] 近30min产出 ${formatOutputLine(currentOutputWindow(), {
          inflight: tasks.inflight.size,
          total: rt.gamesDoneTotal,
          failedRecent: tasks.failedTasks.size,
        })}`,
      )
    } catch {
      /* best effort：摘要行坏了不影响服务 */
    }
  }, OUTPUT_LINE_EVERY_MS) as ReturnType<typeof setInterval> & { unref?: () => void }
  t.unref?.()
}

/** 起回收节拍（`--pool-idle-ms 0` / `--no-persist` 时由 runtime 自行跳过）。 */
function startReapTicker(): void {
  persistRuntime.startReapTicker()
}

function killPersistPool(): void {
  persistRuntime.shutdown()
}

function killChildTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.killed) return
  if (process.platform === 'win32' && child.pid) {
    const tk = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    })
    tk.on('error', () => {})
    return
  }
  try {
    child.kill('SIGTERM')
  } catch {
    /* gone */
  }
  const t = setTimeout(() => {
    try {
      child.kill('SIGKILL')
    } catch {
      /* gone */
    }
  }, 2_000)
  t.unref?.()
}

/** D14 语料血缘参数：goal exporter 不认 `--course-fp`，其余（per-tick/intent/BC）都写。 */
export function courseFpArgs(courseFp: string, isGoalRollout: boolean): string[] {
  return courseFp && !isGoalRollout ? ['--course-fp', courseFp] : []
}

export type { OptionLayer }

/**
 * option-low 导出器的专属 argv（纯函数，单测直接对拍）。
 *
 * 这些参数必须与本机腿 `nn-training/worker/cmd.py::_option_low_cmd` 同形——
 * `--target-mode`/`--replan` 漏拼不会报错，只会让节点静默跑 nearest/默认 cadence。
 */
export function optionLowRolloutArgs(input: {
  optionWeights: string
  optionWver: string
  replan: number
  targetMode: string
}): string[] {
  const out = ['--option-weights', input.optionWeights]
  if (input.optionWver) out.push('--option-wver', input.optionWver)
  if (input.replan > 0) out.push('--replan', String(input.replan))
  // 2026-12-03 fail-closed：导出器要求显式值，nearest 也拼（节点不许落进缺省）。
  out.push('--target-mode', input.targetMode || 'nearest')
  return out
}

/**
 * option-low G3 节点腿的专属 argv（纯函数，单测直接对拍）。
 *
 * 两臂实现已把 targetMode 硬编码为 defense，故这里**不传** --target-mode；
 * 漏传/多传都会让节点与本机腿跑成不同口径。
 * 完整的节点命令 = 本函数 + `--out` + `sampleTailArgs(...)`（见 `optionLowGateFullArgs`）。
 */
export function optionLowGateArgs(input: {
  stage: number
  seed: number
  lowWeights: string
  optionWeights: string
  optionWver: string
  /**
   * 混合系数 α（2026-12-02）：缺省 0.5 = 历史口径。
   *
   * 加它的理由：α 扫描（零训练判决面）要在集群上跑多个 α，而旧 argv 把它写死成
   * `'0.5'` ⇒ 节点只能跑一档。新增参数是**纯增量**：不传 = 逐字节旧命令。
   * 旧 agent 不认识 `optionAlpha` 查询参数会发生什么见能力位
   * `optionLowAlphaSupport`——trainer 侧对 α≠0.5 一律 fail-closed 拒派，
   * 因为旧 agent 会静默按 0.5 跑，混批比不派更坏。
   */
  alpha?: number
  stageJson?: string
  livesOverride?: string
  playerLevel?: string
}): string[] {
  const out = [
    '--stage',
    String(input.stage),
    '--seed',
    String(input.seed),
    '--low-weights',
    input.lowWeights,
    '--option-weights',
    input.optionWeights,
    '--option-wver',
    input.optionWver,
    '--alpha',
    String(input.alpha ?? 0.5),
  ]
  if (input.stageJson) out.push('--stage-json', input.stageJson)
  if (input.livesOverride) out.push('--lives-override', input.livesOverride)
  if (input.playerLevel) out.push('--player-level', input.playerLevel)
  return out
}

/**
 * 所有「单导出器 + 权重」任务的公共尾（纯函数，单测对拍）。
 *
 * `--pack` 是回传契约本身：漏它 ⇒ agent 报 `produced no result pack`、节点白跑。
 * `--pack-memory` 只在 replay 档的 option-low rollout 用（full/eval/gate 从盘读）。
 */
export function sampleTailArgs(input: {
  maxTicks: number
  difficulty: string
  wver: string
  nodeLabel: string
  packFile: string
  packMemory: boolean
}): string[] {
  const out = [
    '--max-ticks',
    String(input.maxTicks),
    '--difficulty',
    input.difficulty,
    '--wver',
    input.wver,
    '--node-label',
    input.nodeLabel,
    '--pack',
    input.packFile,
  ]
  if (input.packMemory) out.push('--pack-memory')
  return out
}

/**
 * eval-gate 的**完整**节点 argv（专属段 + `--out` + 公共尾）。
 *
 * 这个函数存在的理由（2026-12-01 评审）：只测 `optionLowGateArgs` 时，
 * 公共尾（`--pack/--wver/--max-ticks/--difficulty/--node-label`）漏在 `else` 分支里
 * 没被拼上也测不出来 —— 节点会 100% `--wver required` 退出，gate 永远静默回退本机。
 */
export function optionLowGateFullArgs(input: {
  stage: number
  seed: number
  maxTicks: number
  difficulty: string
  wver: string
  lowWeights: string
  optionWeights: string
  optionWver: string
  alpha?: number
  stageJson?: string
  livesOverride?: string
  playerLevel?: string
  nodeLabel: string
  outDir: string
  packFile: string
}): string[] {
  return [
    ...optionLowGateArgs(input),
    '--out',
    input.outDir,
    ...sampleTailArgs({
      maxTicks: input.maxTicks,
      difficulty: input.difficulty,
      wver: input.wver,
      nodeLabel: input.nodeLabel,
      packFile: input.packFile,
      packMemory: false,
    }),
  ]
}

interface TaskRunOptions {
  signal?: AbortSignal
  startedAtMs?: number
}

async function runGame(req: TaskRequest, opts: TaskRunOptions = {}): Promise<Buffer> {
  const {
    stage,
    seed,
    maxTicks,
    difficulty,
    mode,
    kind,
    policy,
    heartbeat,
    goalCoarse,
    dodge,
    wver,
    stageJson,
    livesOverride,
    playerLevel,
    courseFp,
    wins,
    nearMiss,
    course,
    decisionEvents,
    decisionK,
    skipSteelOnlyShots,
    breakBricksOnPath,
    suppressUselessFire,
    suppressLeadMissFire,
    openingConnect,
    labelMode,
    corpusFmt,
    targetMode,
    optionLayer,
    optionAlpha,
  } = req
  // eval 用 replanTicks（--replan-ticks），rollout 用 replan；mode 互斥 ⇒ 合并成一个槽。
  const replan = mode === 'eval' ? req.replanTicks || req.replan : req.replan
  const signal = opts.signal
  const serviceStartedAtMs = opts.startedAtMs ?? 0
  if (signal?.aborted) throw new Error('task cancelled')
  // 多桶：按 (course, kind, wver) 精确取——同节点可同时服务多个课程/权重的训练流。
  // mode=bc（BC 语料任务，2026-09-13）：God-AI 教师自对弈，无策略权重语义——
  // 跳过权重桶查找（调用方 /v1/task 已保证只有 bcSupport 节点会收到该模式）。
  // mode=bc-v6（2026-11-05）：走 export-rl-rollout，需要 label_policy 权重（wver=sha）。
  const isBcLegacy = mode === 'bc'
  const isBcV6 = mode === 'bc-v6'
  const ws = isBcLegacy ? null : weightsOf(kind, wver, course)
  if (!ws && !isBcLegacy)
    throw new Error(`no weights cached for kind=${kind} wver=${wver.slice(0, 12)}…`)
  const wfile = ws?.file ?? ''
  // 干净评估走独立贪心 runner（不在 codeHash 集内，见 export-eval-game.ts 头注释）；
  // 只产 _eval_report.json，无 npy shards。v3.7：mode=eval 支持 policy=intent-exec
  // （意图网络选意图 + God-AI 白名单子链），意图权重经 kind='intent' 单独缓存。
  // M8（v3.10）：kind='intent' 且 mode='rollout' → export-intent-rollout.ts（意图步
  // semi-MDP 采样，reward/dt/mask/inject 全变）——意图 RL 分布式 rollout。
  // BC（2026-09-13）：mode='bc' → export-godai-bc.ts（God-AI 单局 → BCV2 npy shard）。
  const isEval = mode === 'eval'
  // P′-4c 集群 gate（2026-12-01）：同一对两臂、单任务；也必须解析第二层权重。
  const isEvalGate = mode === 'eval-gate'
  const isIntentRollout = kind === 'intent' && !isEval
  // P′-4c 集群 rollout：两层权重 + 独立导出器（单层导出器会静默丢 --option-weights）。
  const isOptionLow = kind === 'option-low' && !isEval
  const needsOptionLayer = isOptionLow || isEvalGate
  if (needsOptionLayer && !optionLayer?.wver) {
    throw new Error('option-low task missing optionWver (两层权重缺上层策略 sha)')
  }
  const optionWs = needsOptionLayer
    ? weightsOf(optionLayer!.kind || 'option', optionLayer!.wver, course)
    : null
  if (needsOptionLayer && !optionWs) {
    throw new Error(
      `no weights cached for kind=${optionLayer!.kind || 'option'} ` +
        `wver=${optionLayer!.wver.slice(0, 12)}…（上层冻结 option 策略）`,
    )
  }
  // T7.2：kind='goal' 且 mode='rollout' → export-goal-rollout.ts（goal 承诺步采样）。
  // 心跳承诺期经 URL 参数 heartbeat 透传（缺省 240）；--coarse 由 URL 参数 goalCoarse=1。
  const isGoalRollout = kind === 'goal' && !isEval
  const seq = ++rt.gameSeq
  const gameDir = path.join(WORK_DIR, `game-${process.pid}-${seq}`)
  // 单线程事件循环服务里不做同步 FS：慢盘 / 挂载点抖动会卡住所有在飞请求
  // （docs/nn/runtime-opt.md 记过挂载点挂住导致整轮拒收）。
  await fs.promises.mkdir(gameDir, { recursive: true })
  try {
    // §353：exporter 入口先取出，交给 runner 决定用 bun 直跑 TS 还是 node 跑打包产物。
    const entryTs = isEvalGate
      ? 'tools/sim/export-option-low-gate.ts'
      : isEval
        ? 'tools/sim/export-eval-game.ts'
        : isBcLegacy
          ? 'tools/sim/export-godai-bc.ts'
          : isGoalRollout
            ? 'tools/sim/export-goal-rollout.ts'
            : isIntentRollout
              ? 'tools/sim/export-intent-rollout.ts'
              : isOptionLow
                ? 'tools/sim/export-option-low-rollout.ts'
                : 'tools/sim/export-rl-rollout.ts'
    const packFile = path.join(gameDir, '_result.pack')
    const scriptName = isEvalGate
      ? 'export-option-low-gate'
      : isEval
        ? 'export-eval-game'
        : isBcLegacy
          ? 'export-godai-bc'
          : isGoalRollout
            ? 'export-goal-rollout'
            : isIntentRollout
              ? 'export-intent-rollout'
              : isOptionLow
                ? 'export-option-low-rollout'
                : 'export-rl-rollout'
    const runner = rolloutRunner()
    const nodeLabel = `${runner.engine}-${process.pid}`
    let args: string[]
    if (isEvalGate) {
      args = [
        entryTs,
        ...optionLowGateFullArgs({
          stage,
          seed,
          maxTicks,
          difficulty,
          wver: ws!.sha,
          lowWeights: wfile,
          optionWeights: optionWs!.file,
          optionWver: optionLayer!.wver,
          alpha: optionAlpha,
          stageJson,
          livesOverride,
          playerLevel,
          nodeLabel,
          outDir: gameDir,
          packFile,
        }),
      ]
    } else if (isBcLegacy) {
      // BC 任务参数（export-godai-bc.ts）：单局 stage/seed + 教师口径，无权重。
      args = [entryTs, '--stage', String(stage), '--seed', String(seed)]
      if (stageJson) args.push('--stage-json', stageJson)
      if (livesOverride) args.push('--lives-override', livesOverride)
      if (playerLevel) args.push('--player-level', playerLevel)
      args.push(
        '--difficulty',
        difficulty,
        '--max-ticks',
        String(maxTicks),
        '--wins',
        wins,
        '--near-miss-times',
        nearMiss,
        '--node-label',
        nodeLabel,
        '--pack',
        packFile,
        '--pack-memory',
      )
    } else {
      args = [entryTs, '--weights', wfile, '--out', gameDir]
      if (isEval) {
        // export-eval-game.ts 用单数形式 --stage/--seed
        args.push('--stage', String(stage), '--seed', String(seed))
        if (policy && policy !== 'nn') {
          args.push('--policy', policy)
          const iw = latestWeightsOfKind('intent')
          if (policy === 'intent-exec' && iw) args.push('--intent-weights', iw.file)
          // P′-4a option 线：一次性评估把权重按 kind='eval' 上传，直接复用本任务
          // 已缓存的 wfile（latestWeightsOfKind('intent') 在这条通道上可能是旧权重）。
          if (policy === 'hier-option') args.push('--intent-weights', wfile)
          // intent target 规则（2026-12-03 fail-closed）：hier-option 必须显式拼，
          // 缺省也拼 nearest —— agent 在这里把「没给」变成明确选择（否则节点静默跑缺省）。
          if (policy === 'hier-option') args.push('--target-mode', targetMode || 'nearest')
          // T8.5：goal 策略权重经 kind='goal' 桶缓存。
          const gw = latestWeightsOfKind('goal')
          if (policy === 'goal' && gw) args.push('--goal-weights', gw.file)
        }
        // M1d 双侧同规：eval 也支持课程自定义关 stageJson + lives/level 覆盖
        if (stageJson) args.push('--stage-json', stageJson)
        if (livesOverride) args.push('--lives-override', livesOverride)
        if (playerLevel) args.push('--player-level', playerLevel)
        // R2 事件 rung：本局走事件门（缺席/false = 老行为；BC 路径不进，语料保持均匀 K 典范）。
        if (decisionEvents) args.push('--decision-events')
        // 决策周期 K（plan/k5-rhythm.plan.md）：仅非默认值透传（缺席 = 导出器缺省 10，
        // 旧训练侧/旧调用逐字节不变）；评估必须与训练同节奏。
        if (decisionK !== DEFAULT_DECISION_K) args.push('--decision-k', String(decisionK))
        // 评估/部署链推理规则：顶钢空枪门（训练 rollout 分支不拼此开关）。
        if (skipSteelOnlyShots) args.push('--skip-steel-only-shots')
        if (breakBricksOnPath) args.push('--break-bricks-on-path')
        if (suppressUselessFire) args.push('--suppress-useless-fire')
        if (suppressLeadMissFire) args.push('--suppress-lead-miss-fire')
        // Hybrid opening：评估局套 opening controller（默认条件接管）。
        if (openingConnect) args.push('--opening-connect')
        // option 承诺时长（2026-12-03）：只对 option 线有语义；`replan > 0` 才拼，
        // 缺省 = 执行器默认 30（旧命令逐字节不变）。漏拼 = 静默跑 30 ⇒ 整批
        // 「120 拍承诺」的读数作废，所以 trainer 侧有 evalReplanSupport 能力门。
        if (replan > 0 && policy === 'hier-option') args.push('--replan-ticks', String(replan))
      } else {
        args.push('--stages', String(stage), '--seeds', String(seed))
        // greedy 分层采集（plan/greedy-outcome-quota rev5）：**所有节点**都要能按 argmax
        // 采 rollout，不再只有 BC v6。`labelMode=greedy` 已进 taskKey（:lmg）⇒
        // 同 (iterId,stage,seed) 的 greedy 局不会命中采样局的 resultCache。
        if (labelMode === 'greedy' || (isBcV6 && labelMode === 'argmax'))
          args.push('--teacher-argmax')
        // R2 事件 rung：本局走事件门（缺席/false = 老行为）。
        if (decisionEvents) args.push('--decision-events')
        // 决策周期 K：仅非默认值透传（缺席 = 导出器缺省 10，旧训练侧逐字节不变）。
        if (decisionK !== DEFAULT_DECISION_K) args.push('--decision-k', String(decisionK))
        // Hybrid opening：rollout 也套同一个 controller（policy_mask 由导出器落）。
        if (openingConnect) args.push('--opening-connect')
        // P2：replay 语料。2026-11-30 起 intent 也接入（plan/intent-replay-corpus.plan.md
        // D3/D4：`export-intent-rollout.ts` 认 `--corpus-fmt`、`intentShardFiles()` 按形态
        // 出清单）。goal 线尚未接入，仍由 /v1/task 400 拦下。
        if (corpusFmt === 'replay' && !isGoalRollout) args.push('--corpus-fmt', 'replay')
        // M1d：课程自定义关 stageJson + 命数/星级覆盖（plan §5.2，导出器端四守卫）。
        if (stageJson) args.push('--stage-json', stageJson)
        if (livesOverride) args.push('--lives-override', livesOverride)
        if (playerLevel) args.push('--player-level', playerLevel)
        if (isBcV6) {
          // v6 BC：权重已由 /v1/task 按 label_policy sha 缓存；argmax=教师标签，
          // sampled=策略采样标签。course_fp 进 export-rl-rollout 的 shard manifest。
          // `--teacher-argmax` 已在上方按 labelMode 统一拼，这里不再重复。
          args.push(...courseFpArgs(courseFp, false))
        } else {
          if (isIntentRollout && replan > 0) args.push('--replan', String(replan))
          // 2026-12-03 fail-closed：导出器要求显式值，nearest 也拼（旧缺省路径曾静默混语料）。
          if (isIntentRollout) args.push('--target-mode', targetMode || 'nearest')
          if (isGoalRollout) {
            args.push('--heartbeat', String(heartbeat))
            if (goalCoarse) args.push('--coarse')
          }
          // goal-nn 卡 A3：dodge 模式覆盖（''=不传，导出器按 stage 解析默认）。
          if (dodge) args.push('--dodge', dodge)
          // P′-4c：第二层权重 + 与 intent 同规的 target/replan（漏拼会静默跑
          // nearest / 默认 replan，本机与节点产出不同语料）。
          if (isOptionLow) {
            args.push(
              ...optionLowRolloutArgs({
                optionWeights: optionWs!.file,
                optionWver: optionLayer!.wver,
                replan,
                targetMode,
              }),
            )
          }
          // D14：语料血缘 course_fp 进 shard manifest（intent exporter 也认该参数；
          // 漏传 ⇒ 发布端 D14 全剔 ⇒ 空 payload abort）。
          args.push(...courseFpArgs(courseFp, isGoalRollout))
        }
      }
      args.push(
        ...sampleTailArgs({
          maxTicks,
          difficulty,
          wver: ws!.sha,
          nodeLabel,
          packFile,
          // option-low 内存路径只在 replay 档启用（实测 1200 tick、8 并发 ≈ 110MB/进程）；
          // full 档 obs 每 tick 51KB，仍从盘读，避免 8 槽把节点内存顶穿。
          packMemory: !(isOptionLow && corpusFmt !== 'replay'),
        }),
      )
    }
    // 服务时长由导出器在子进程内一次写进容器 manifest：agent 侧不再为了改这一个
    // 字段把整个 BCV2 容器 gunzip + 重压（真实容器 3.1–12.6 MB frame，实测
    // 13–44 ms/局同步阻塞主线程）。缺席该参数时导出器回退自己的 t0，旧口径不变。
    if (serviceStartedAtMs > 0) args.push('--service-started-at-ms', String(serviceStartedAtMs))
    const plan = runner.launch(entryTs, args)
    let packBuf: Buffer | null = null
    // §368：--persist 时 per-tick rollout 走长驻 worker（省每局进程启动/JIT 预热/wasm 编译），
    // 失败自动回退一次性 spawn（本局不丢）。
    let attempt: PersistAttempt = 'skipped'
    /** worker 报了「这一局错」时留下的那个**健康**worker：只有「一次性却跑通」才把它换掉。 */
    let errWorker: PoolWorker | null = null
    // 进池的准入 = 这个导出器在同质入口的 mode 表里（BC / 未知条目 ⇒ 一次性 spawn）。
    const persistMode = persistEnabled ? persistModeFor(entryTs) : null
    if (persistMode) {
      const run = await persistRuntime.run(persistMode, args, gameDir, signal)
      attempt = run.outcome
      errWorker = run.worker
      if (signal?.aborted) throw new Error('task cancelled')
    }
    if (attempt === 'ok') {
      persistRuntime.note('ok')
      runner.noteSuccess(plan.engine)
      packBuf = await fs.promises.readFile(packFile)
    } else if (attempt === 'busy') {
      // 背压显式入账（状态不变）：旧实现把「池满」也算失败，3 连就把池永久关掉。
      persistRuntime.note('busy')
    }
    if (!packBuf) {
      // ---- 一次性 spawn（默认路径 / 长驻不可用或失败时的兜底）----
      const child = spawn(plan.cmd, plan.argv, {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Windows：隐藏子进程控制台窗口（否则 self 节点每个对局都会弹黑窗抢焦点）。
        windowsHide: true,
      })
      const onAbort = (): void => killChildTree(child)
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
      let tail = ''
      const cap = (chunk: Buffer): void => {
        tail = (tail + chunk.toString('utf8')).slice(-4000)
      }
      child.stdout.on('data', cap)
      child.stderr.on('data', cap)
      const rc = await new Promise<number>((resolve, reject) => {
        child.on('error', reject)
        child.on('close', (code) => resolve(code ?? -1))
      })
      signal?.removeEventListener('abort', onAbort)
      if (signal?.aborted) throw new Error('task cancelled')

      if (rc !== 0) {
        // 引擎级降级判定：node 连续 NODE_FAIL_LIMIT 次失败 → 该进程余生回退 bun。
        runner.noteFailure(plan.engine, `rc=${rc} ${tail.slice(-200)}`)
        // 两路都挂 ⇒ 任务/数据问题：池无责——**worker 也留着**（以前这里已经把它杀了，
        // 于是一条缺参数的请求会让节点白付一次冷启：a95 实测 7–8s/条 vs 热池 1.4s/条）。
        // 显式记一笔 taskErr（状态不变）只是让「为什么没动池的账」在代码里读得出来。
        if (attempt === 'taskErr') persistRuntime.note('taskErr')
        throw new Error(`${scriptName} exited ${rc}: ${summarizeChildFailure(tail)}`)
      }

      runner.noteSuccess(plan.engine)
      if (attempt === 'failed') {
        // 池的账只在「worker 挂但**一次性跑通**」时记：一次性也挂 ⇒ 任务/数据问题（异常照旧上抛），
        // 不动池。2026-09-28 a95 现场：一条缺 --lives-override 的 rollout 请求 3 连把池熔断了。
        persistRuntime.notePoolFailure()
      } else if (attempt === 'taskErr') {
        // worker 说这一局错、而一次性同 argv 却跑通 ⇒ **两路结论不一致**：这不是任务问题，
        // 是池这一路可疑（serve 与一次性在 argv / 环境上起了分歧——那正是池的收益会被静默
        // 抵消的形态）。照池的失败记，并把那个 worker 换掉。
        persistRuntime.recycle(errWorker)
        persistRuntime.notePoolFailure()
      }
      // 子进程已把结果打成 BCV2 容器（manifest 含 stage/seed/mode/elapsedSec 溯源戳），
      // 主线程只做一次异步顺序读——不再读 12 个 shard + base64 + gzip。
      // 直接 read + catch，而非 existsSync 再 read（TOCTOU + 两次系统调用）。
      try {
        packBuf = await fs.promises.readFile(packFile)
      } catch {
        throw new Error(`${scriptName} produced no result pack: ${tail}`)
      }
    }
    return packBuf
  } finally {
    // 清理失败不得盖掉任务本身的结果/异常。
    await fs.promises.rm(gameDir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 准入门（唯一实例，2026-11-01）：`acquire()` 拿槽、任务结束 `release()`。
 *
 * 旧实现是 `activeWorkers >= workers` 直接 503 —— 节点没有队列，排队只能由协调器用
 * 「拒收 + 退避重投」表达（24h 实测 23.95 万条 busy，见 docs/nn/runtime-opt.md §39）。
 * 现在池满时有界等空槽；队列满 / 等到超时 / `--admission-wait-ms 0` 时仍回同一个 503。
 */
const admission = createAdmission({
  capacity: () => workers,
  queueMax: admissionQueueMax,
  waitMs: admissionWaitMs,
})

/** 准入失败：**body/状态码逐字节不变**（协调器按 503 + Retry-After 判瞬断背压），
 *  只在真的排过队时留一行——池被压住的原因应该看得见。 */
function admissionBusy(waitedMs: number): Response {
  if (waitedMs >= 1000)
    log(
      `[sampler-agent] admission busy after ${waitedMs}ms ` +
        `(active=${admission.active()}/${workers}, waiting=${admission.waiting()}, ` +
        `timedOut=${admission.counters().timedOut})`,
    )
  return jsonResponse({ error: 'busy' }, 503, { 'Retry-After': '5' })
}

/** 排一个槽；返回 Response = 没排到（调用方直接 return），null = 排到了（任务结束必须 release）。 */
async function admit(signal?: AbortSignal): Promise<Response | null> {
  const t0 = Date.now()
  if ((await admission.acquire(signal)) === 'admitted') return null
  return admissionBusy(Date.now() - t0)
}

/** 旧实现（2026-09-06 起）：在 agent 主线程解包 BCV2 → 改写 manifest.elapsedSec
 * → 重打包，让 elapsedSec 从「子进程纯游戏耗时」变成「接单 → 结果就绪」的任务
 * 生命周期口径（与 local 直跑的 Popen 墙钟同口径，节点间可横向比）。
 *
 * 2026-11-14 起**停用**：真实生产容器 frame 3.1–12.6 MB，这段同步 gunzip+gzip 实测
 * 13–44 ms/局（最大包 43.6 ms），8 workers 下占主线程 5–18%，2s 窗口内 10ms
 * 定时器最大漂移 32.8 ms —— 原注释「~1MB / 十几 ms，相对整局可忽略」不成立。
 * 计时已前移到导出器（`--service-started-at-ms` → `serviceElapsedSec`），容器在
 * 子进程一次成型。本函数保留为回滚档与单测标的，**结果出口不得再调用它**。 */
export function stampServiceSec(
  _key: string,
  buf: Buffer,
  /** W3a 起**显式传入**接单时刻（回滚档不得再读模块单例）。 */
  startedAtMs: number | undefined,
  nowMs: number = Date.now(),
): Buffer {
  if (!startedAtMs) return buf
  try {
    const { manifest, entries } = unpackContainerV2(buf)
    manifest.elapsedSec = +((nowMs - startedAtMs) / 1000).toFixed(1)
    return buildPackV2(
      manifest,
      [...entries].map(([name, data]) => ({ name, data })),
    )
  } catch {
    return buf
  }
}

/**
 * 结果容器的**唯一出口**：同一个 buffer 既进缓存又发给客户端。
 *
 * 2026-09-21 真机归因（docs/nn.progress.md §126）：同步路径曾把盖章副本放进缓存、
 * 原件发给客户端 ⇒ 同一局两个 elapsedSec。现在 elapsedSec 由导出器在打包时写定
 * （见 runGame 的 `--service-started-at-ms`），出口只保证「缓存值 == 对外值」，
 * 不再解包重压。结构钉子见 tests/agent/result-stamp.test.ts。
 */
export function serveResult(key: string, buf: Buffer): Buffer {
  rt.cache.put(key, buf)
  return buf
}

// ---------------- HTTP handler ----------------
/**
 * v3.6 异步模式的后台执行器：与同步流式路径共用 runGame/缓存/计数器，
 * 但不挂任何 HTTP 流——局完成（或失败）后结果落在 resultCache/failedTasks 里，
 * 由 trainer 轮询 /v1/result 取走。同 key 重复提交幂等（不重复 spawn）。
 */
/**
 * 结果计数器/缓存出口的单点：同步流式与异步后台两条路径都走这里，
 * 防止缓存命中率、产出窗口与完成计数在两条路径上出现两套口径。
 */
function recordSuccess(key: string, req: TaskRequest, buf: Buffer): Buffer {
  const served = serveResult(key, buf)
  rt.gamesDoneTotal++
  tasks.gamesDoneByIter.set(req.iterId, (tasks.gamesDoneByIter.get(req.iterId) ?? 0) + 1)
  noteTaskOutput(req.mode, req.iterId, true)
  return served
}

/** 失败计数/产出窗口/最后错误单点；异步路径额外把错误留给 /v1/result 一次性消费。 */
function recordFailure(
  key: string,
  req: TaskRequest,
  e: unknown,
  opts: { storeForPoll: boolean },
): string {
  const msg = e instanceof Error ? e.message : String(e)
  noteTaskOutput(req.mode, req.iterId, false)
  if (opts.storeForPoll) tasks.failedTasks.set(key, msg.slice(0, 600))
  rt.lastError = `${new Date().toISOString()} s${req.stage}/seed${req.seed}: ${msg}`
  return msg
}

function beginTask(key: string, req: TaskRequest): void {
  const task = newInflightTask(req.stage, req.seed)
  tasks.inflight.set(key, task)
  // 每局 beginTask/done/finally 不打日志：多 worker RL 采样下会刷爆 tmp/sampler-agent.log。
  // 进度看 /v1/status（gamesDoneTotal/inflight）；失败走 task FAILED。
  runGame(req, { signal: task.signal, startedAtMs: task.startedAt })
    .then((buf) => {
      recordSuccess(key, req, buf)
    })
    .catch((e: unknown) => {
      if (task.signal.aborted) return
      const msg = recordFailure(key, req, e, { storeForPoll: true })
      logErr(
        `[sampler-agent] task FAILED key=${key} stage=${req.stage} seed=${req.seed} ` +
          `msg=${msg} failedTasks.size=${tasks.failedTasks.size}`,
      )
    })
    .finally(() => {
      admission.release()
      tasks.inflight.delete(key)
    })
}

/** 鉴权 + 公开池页 + 权重门（W3b 路由拆分）；其余路由进 handleRest。 */
const handle = createRouter({
  authKey,
  weights,
  weightsOf,
  sweepWorkdir,
  log,
  onRejected: () => {
    rt.rejectedCount++
  },
  poolPage: async () => {
    const pool = await loadPoolPage()
    if (!pool || !poolNodes()) return null
    return new Response(await renderPoolPageLocal(), {
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    })
  },
  rest: handleRest,
})

async function handleRest(req: Request): Promise<Response> {
  const url = new URL(req.url)
  // 取消在飞任务（2026-11-10）：分配超时后 trainer 先断本端连接，再按 taskKey 要求
  // 节点停算。key 走 JSON body（含 ':' 等字符，不依赖 query 转义）；也接受 ?key=。
  if (req.method === 'POST' && url.pathname === '/v1/cancel') {
    let key = url.searchParams.get('key') ?? ''
    if (!key) {
      try {
        const body: unknown = await req.json()
        if (
          body !== null &&
          typeof body === 'object' &&
          typeof (body as { key?: unknown }).key === 'string'
        )
          key = (body as { key: string }).key
      } catch {
        /* malformed JSON -> 400 below */
      }
    }
    if (!key) return jsonResponse({ error: 'missing key' }, 400)
    const verdict = cancelTask(key)
    if (verdict === 'not-found') return jsonResponse({ error: 'unknown task', key }, 404)
    return jsonResponse({ status: verdict, key })
  }

  // ---- 运维控制（v3.7）：拉取指定 branch 最新代码 ----
  if (req.method === 'POST' && url.pathname === '/v1/update') {
    let branch: string | undefined
    try {
      const body = JSON.parse(await req.text()) as { branch?: string }
      if (body?.branch) branch = body.branch
    } catch {
      /* 空 body = 用当前分支 */
    }
    if (rt.updating) return jsonResponse({ error: 'update already in progress' }, 409)
    rt.updating = true
    try {
      const r = runGitPull(branch)
      // F2（2026-09-19 审计）：pull **不作废** codeHash/gitShort memo。本进程执行的代码没有
      // 变，/v1/ping 必须继续报那份代码的 hash——否则刚 pull 的节点会以「新 hash」通过
      // codeHash 门、静默跑旧代码（旧实现正是如此：门被反向绕过）。盘上新代码只在**重启**
      // 后生效（POST /v1/restart，可带 pullBranch），故这里只响亮提示。
      applyPullResult(r, log)
      return jsonResponse({ ok: true, ...r }, 200)
    } catch (e) {
      return jsonResponse(
        { error: `pull failed: ${e instanceof Error ? e.message : String(e)}` },
        500,
      )
    } finally {
      rt.updating = false
    }
  }

  // ---- 运维控制（v3.7）：重启 agent（应用最新代码；可选先 pull） ----
  if (req.method === 'POST' && url.pathname === '/v1/restart') {
    // 防循环护栏（2026-09-01）：本代进程启动 grace 窗口内的重启请求是「协调器重扫
    // 回声」（它尚未观察到本代新 codeHash）——拒绝 409，协调器下轮 rescan 再试
    //（request_upgrade 对非 200/202 记为失败、不写去重状态，故稍后必然重试）。
    if (!shouldAcceptRestart(Date.now(), rt.startedAt)) {
      return jsonResponse(
        { ok: false, error: 'restart-grace-period', graceMs: RESTART_GRACE_MS },
        409,
      )
    }
    let pullBranch: string | undefined
    let delayMs = 500
    try {
      const body = JSON.parse(await req.text()) as { pullBranch?: string; delayMs?: number }
      if (body?.pullBranch) pullBranch = body.pullBranch
      if (typeof body?.delayMs === 'number' && body.delayMs > 0 && body.delayMs <= 5000)
        delayMs = body.delayMs
    } catch {
      /* 空 body 合法 */
    }
    // 单飞护栏：多个训练流的升级请求并发到达时，只有第一个触发重启
    //（此前曾出现两个 child 竞速抢端口、输家 EADDRINUSE 崩溃——2026-08-30）。
    if (rt.restartPending) {
      return jsonResponse(
        { ok: true, restarting: true, dedup: true, pullBranch: pullBranch ?? null },
        200,
      )
    }
    rt.restartPending = true
    try {
      if (pullBranch) {
        const r = runGitPull(pullBranch)
        if (r.changed)
          log(
            `[sampler-agent] restart-pull ${r.branch} ${r.oldSha.slice(0, 8)} -> ${r.newSha.slice(0, 8)}`,
          )
      }
      const self = process.argv[1]
      const args = process.argv.slice(2)
      const supervised = process.env[SUPERVISED_ENV] === '1'
      // 先应答 202，再【停监听 → spawn 新实例 / 交给 supervisor → 退出】：端口先释放，
      // child 立即绑定成功，消除"child 先起、parent 未退"的 EADDRINUSE 竞速窗口。
      setImmediate(() => {
        try {
          rt.activeServer?.stop(true)
        } catch {
          /* best effort */
        }
        // 单实例锁交还（§3.2）：端口已释放、父进程即将退出——锁必须先删，child 才能 'wx' 抢到；
        // child 用 SAMPLER_HANDOFF（+父的 bootId）向判定表证明「我是合法接班人」。
        removeInstanceLock()
        if (supervised) {
          // notebook 的 rollout_node 是外部 supervisor：它会在本进程退出后重新拉起。
          // 这里绝不能再 spawn detached child，否则 child 与 supervisor 的新进程会抢端口/锁。
          killPersistPool()
          setTimeout(() => {
            log(
              `[sampler-agent] restarting under supervisor (exit ${SUPERVISED_RESTART_EXIT_CODE})`,
            )
            process.exit(SUPERVISED_RESTART_EXIT_CODE)
          }, delayMs)
          return
        }
        try {
          const child = spawn(process.execPath, [self, ...args], {
            cwd: REPO_ROOT,
            detached: true,
            stdio: 'inherit',
            windowsHide: true,
            env: { ...process.env, [HANDOFF_ENV]: '1', [HANDOFF_BOOTID_ENV]: rt.bootId },
          })
          child.unref()
          rt.pendingChildPid = child.pid ?? null
          // pidfile：彻底停止服务时 kill 这个 PID（detached 子进程不随父进程退出，
          // 手动 kill 父进程后它会接管端口——2026-08-30 运维教训）。
          try {
            fs.writeFileSync(path.join(WORK_DIR, 'agent.pid'), String(process.pid))
            fs.writeFileSync(path.join(WORK_DIR, 'agent-child.pid'), String(child.pid ?? -1))
          } catch {
            /* best effort */
          }
          log(
            `[sampler-agent] restart: parent pid ${process.pid} -> child pid ${child.pid} ` +
              `(彻底停止请 kill ${child.pid}，或 kill \`cat ${path.join(WORK_DIR, 'agent-child.pid')}\`)`,
          )
        } catch (e) {
          logErr(
            `[sampler-agent] restart spawn failed: ${e instanceof Error ? e.message : String(e)}`,
          )
          rt.restartPending = false // 不退出，保持旧实例存活
          writeInstanceLock() // 父仍在服务 ⇒ 把锁写回（§3.2）
          return
        }
        // 长驻 worker 池是靠 stdin EOF 自灭的（export-rl-rollout.ts: stdin `end` → exit），
        // 但**忙** worker 要跑完当前那局才回到事件循环 ⇒ 重启后它会顶着旧代码继续算一段、
        // 并把没人消费的 game-* 目录留在盘上。这里显式收池：重启语义 = 旧代码立即退场。
        killPersistPool()
        setTimeout(() => {
          log(`[sampler-agent] restarting (exit)`)
          process.exit(0)
        }, delayMs)
      })
      return jsonResponse(
        { ok: true, restarting: true, delayMs, pullBranch: pullBranch ?? null },
        202,
      )
    } catch (e) {
      return jsonResponse(
        { error: `restart failed: ${e instanceof Error ? e.message : String(e)}` },
        500,
      )
    }
  }

  if (req.method === 'GET' && url.pathname === '/v1/task') {
    if (rt.updating)
      return jsonResponse({ error: 'agent updating (git pull in progress)', retryAfter: 30 }, 503)
    const parsed = parseTaskQuery(url.searchParams)
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400)
    const taskReq = parsed.request
    const isBcLegacy = taskReq.mode === 'bc'
    const ws = isBcLegacy ? null : weightsOf(taskReq.kind, taskReq.wver, taskReq.course)
    if (!ws && !isBcLegacy) return jsonResponse({ error: 'wver not cached here' }, 409)
    const optionKind = taskReq.optionLayer?.kind ?? 'option'
    if (
      (taskReq.kind === 'option-low' || taskReq.mode === 'eval-gate') &&
      !weightsOf(optionKind, taskReq.optionLayer?.wver ?? '', taskReq.course)
    )
      return jsonResponse(
        {
          error: `option weights not cached here (kind=${optionKind} wver=${(taskReq.optionLayer?.wver ?? '').slice(0, 12)}…)`,
        },
        409,
      )
    // 后段 400 必须在权重 409 之后：保持旧 handler 的「409 先于后段 400」顺序。
    const lateError = validateTaskRequestLate(taskReq)
    if (lateError) return jsonResponse({ error: lateError }, 400)
    if (
      taskReq.mode === 'eval' &&
      taskReq.policy === 'intent-exec' &&
      !latestWeightsOfKind('intent')
    )
      return jsonResponse(
        { error: 'intent weights not cached (POST /v1/weights x-kind=intent)' },
        409,
      )
    if (taskReq.mode === 'eval' && taskReq.policy === 'goal' && !latestWeightsOfKind('goal'))
      return jsonResponse({ error: 'goal weights not cached (POST /v1/weights x-kind=goal)' }, 409)
    const free = diskFreeMB()
    // 地板缺省冻结 2048（plan/self-node-disk-alert §4.1），可被 CFG/CLI 覆盖（P3）；
    // 判据住纯函数（守门用例吃它）。
    if (decideTaskAdmission(free, diskFloorMb) === 'low-disk')
      return jsonResponse({ error: `low disk: ${free}MB` }, 503)
    const key = taskKeyOf(taskKeyPartsOf(taskReq))
    const cached = rt.cache.get(key)
    if (cached) {
      return binaryResponse(cached)
    }

    // v3.6 异步模式（plan/distributed-rollout.md §4.2）：带 x-async:1 的提交立即返回
    // 202+token，游戏后台执行，trainer 轮询 /v1/result 取包。同 key 在跑 → 幂等回同一
    // token（不重复 spawn）；旧 trainer 不发此头，走下方同步流式路径，行为不变。
    if (req.headers.get('x-async') === '1') {
      // 202/running/accepted 的状态码与 body 由纯路由模块生产（HTTP 集成测试同源）。
      return acceptAsyncTask(key, req, {
        isRunning: (k) => tasks.inflight.has(k),
        admit,
        begin: (k) => beginTask(k, taskReq),
        release: () => admission.release(),
      })
    }

    const noticed = await admit(req.signal)
    if (noticed) return noticed
    const task = newInflightTask(taskReq.stage, taskReq.seed)
    tasks.inflight.set(key, task)
    // 保活流式响应：单局可能长达 ~480s，而 Bun.serve idleTimeout 上限仅 255s。若连接全程静默，
    // server 回收连接 → trainer 端报 "Remote end closed"。用合法 chunk 字节(' '空格)每 20s 发一次
    // 保活，防 server 空闲回收；单局完成后追加 gzip payload 并结束。trainer 在 gunzip 前 strip 空格
    // （见 common.distribution.fetch_task）。注意不能用非法 chunk(如 ':\n')——那会让 urllib 丢弃整个 body。
    const enc = new TextEncoder()
    let hb: ReturnType<typeof setInterval> | undefined
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        hb = setInterval(() => {
          try {
            controller.enqueue(enc.encode(' '))
          } catch {
            /* client gone */
          }
        }, 20_000)
        runGame(taskReq, { signal: task.signal, startedAtMs: task.startedAt })
          .then((buf) => {
            if (hb) clearInterval(hb)
            // 唯一出口（2026-09-21 修；2026-11-14 起不再盖章，只保证缓存 == 对外）：
            // Buffer 本身就是 Uint8Array：不需再 `new Uint8Array(buf)` 全量复制一遍。
            const served = recordSuccess(key, taskReq, buf)
            try {
              controller.enqueue(served)
              controller.close()
            } catch {
              /* client gone */
            }
          })
          .catch((e: unknown) => {
            if (hb) clearInterval(hb)
            if (task.signal.aborted) {
              controller.error(new Error('task cancelled'))
              return
            }
            recordFailure(key, taskReq, e, { storeForPoll: false })
            logErr(`[sampler-agent] task failed: ${rt.lastError}`)
            controller.error(e instanceof Error ? e : new Error(String(e)))
          })
          .finally(() => {
            admission.release()
            tasks.inflight.delete(key)
          })
      },
      cancel() {
        if (hb) clearInterval(hb)
        // 客户端断连（含 trainer 收工断连）也停掉这一局的远端算力。
        cancelTask(key)
      },
    })
    return new Response(stream, { headers: { 'Content-Type': 'application/octet-stream' } })
  }

  // v3.6 异步模式取包端点：200=容器就绪 | 202=仍在跑 | 500=局失败（登记一次性消费）
  // | 404=无此任务（重启/跨轮清场后过期，trainer 应重新提交）。
  if (req.method === 'GET' && url.pathname === '/v1/result') {
    return pollAsyncResult(url.searchParams, {
      cache: rt.cache,
      failedTasks: tasks.failedTasks,
      inflight: tasks.inflight,
      missLog: rt.missLog,
      log,
    })
  }

  if (req.method === 'GET' && url.pathname === '/v1/status') {
    const cacheStats = rt.cache.stats()
    return jsonResponse(
      buildStatus({
        ...agentFacts(),
        nodeId: `bun-${process.pid}`,
        uptimeSec: Math.floor((Date.now() - rt.startedAt) / 1000),
        persist: persistEnabled,
        // 池可观测（2026-09-28）：预热/熔断排障——stopped=停补位中（暖 worker 仍在服务）
        persistPoolSize: persistRuntime.stats().size,
        persistReady: persistRuntime.stats().ready,
        persistFailStreak: persistRuntime.stats().failStreak,
        persistStopped: persistRuntime.stats().stopped,
        // 空闲回收（2026-10-04）：floor 是夹取后的实际保底，idleMs=0 表示关闭
        persistFloor: Math.min(poolFloor, workers),
        persistIdleMs: poolIdleMs,
        gamesDoneTotal: rt.gamesDoneTotal,
        gamesDoneByIter: Object.fromEntries(tasks.gamesDoneByIter),
        // 最近 30 分钟产出（2026-10-18 用户指令）：结构给程序读（dashboard / 断言），
        // `outputLine` 是**同一份数字**的人读行——云机侧（rollout_node）直接原样上屏，
        // 两侧逐字相同才好对账（格式只在这个文件里实现一次，别在 python 里再拼一遍）。
        output: currentOutputWindow(),
        outputLine: formatOutputLine(currentOutputWindow(), {
          inflight: tasks.inflight.size,
          total: rt.gamesDoneTotal,
          failedRecent: tasks.failedTasks.size,
        }),
        inflight: [...tasks.inflight.entries()].map(([k, v]) => ({
          key: k,
          ...v,
          elapsedSec: +((Date.now() - v.startedAt) / 1000).toFixed(1),
        })),
        lastError: rt.lastError,
        recentFailed: tasks.failedTasks.size,
        cacheHits: cacheStats.hits,
        cacheEvicted: cacheStats.evicted,
        rejectedCount: rt.rejectedCount,
        // 取消总数（2026-12-06）：上一版只自增不读（`/v1/status` 唯一计数器出口）。
        cancelledTotal: rt.cancelledTotal,
        resultCache: { items: cacheStats.items, bytes: cacheStats.bytes },
      }),
    )
  }

  if (req.method === 'GET' && url.pathname === '/v1/ping') {
    return jsonResponse(
      buildPing({
        ...agentFacts(),
        inflight: tasks.inflight.size,
        startedAt: rt.startedAt,
      }),
    )
  }

  return jsonResponse({ error: 'not found' }, 404)
}

// ---------------- entry ----------------
if (import.meta.main) {
  if (CLI_CONFIG.printCodeHash) {
    log(computeCodeHash())
    process.exit(0)
  }
  if (CLI_CONFIG.printCodeHashFiles) {
    // F4：TSV 报告（与 codehash-report.ts / common.codehash.code_hash_report() 同格式）。
    // logger 会加时间戳前缀；F4 TSV 要走原始 stdout 才能与 Python 报告逐字节 diff。
    process.stdout.write(codeHashReport() + '\n')
    process.exit(0)
  }
  if (CLI_CONFIG.help) {
    log(usage())
    process.exit(0)
  }
  // 只在真起服务时告警：bun test 的 argv 也含 --timeout/--parallel，不能在 import 时刷屏。
  if (CLI_CONFIG.unknown.length > 0) {
    logErr(`[sampler-agent] 忽略未知参数: ${CLI_CONFIG.unknown.join(' ')}`)
  }
  // boot 收敛（工作目录 + 旧权重 + 被强杀进程残留）：**只在本进程真的起服务时做**。
  // 必须在 runInstanceGuard **之前**——锁文件就住 WORK_DIR（目录得先存在）。
  sweepWorkdirAtBoot()
  // 单实例互斥（plan/sampler-single-instance.plan.md §3.1）：第二个实例必须响亮拒起。
  // 必须在预热**之前**——预热可长达 ~80s，若先预热再抢锁，两个冷启动实例会双双通过判定。
  await runInstanceGuard()
  // §353：先探测 node + 预打包 exporter（日志进启动行之前，便于巡检一眼看到引擎）。
  rolloutRunner()
  // 启动预热：**bind 之前** await（理由见 prewarmPersistPool 头注释——a95/proot 上 fork 阻塞
  // 事件循环 ~7s/次，边上线边预热 ⇒ 上线即被判 ping failed）。best effort，失败不影响服务，
  // 也不让异常吃掉启动。
  try {
    await prewarmPersistPool()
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
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, () => {
      log(
        `[sampler-agent] ${sig} received — exiting (pending child: ${rt.pendingChildPid ?? 'none'})`,
      )
      if (rt.restartPending && rt.pendingChildPid) {
        try {
          process.kill(rt.pendingChildPid, 'SIGTERM')
        } catch {
          /* already gone */
        }
      }
      killPersistPool()
      removeInstanceLock()
      process.exit(0)
    })
  }
  rt.activeServer = serveWithRetry(port, (req) =>
    handle(req).catch((e: unknown) => {
      rt.lastError = `${new Date().toISOString()} handler: ${e instanceof Error ? e.message : String(e)}`
      return jsonResponse({ error: 'internal error', detail: rt.lastError }, 500)
    }),
  )
  // 起听成功：刷新锁（落定 pid/bootId/startedAt/codeHash8 的最终事实；§3.3）。
  // 早于预热的那次 'wx' 抢占关掉冷启动竞态，这一笔只是把「已在服务」写实。
  writeInstanceLock()
  // 空闲回收节拍（默认开：floor=min(4, workers)、阈值 30min；`--pool-idle-ms 0` 关）。
  startReapTicker()
  // 近 30 分钟产出摘要（每 10 分钟一行；2026-10-18 用户指令——两个 log 都看不出最近贡献）。
  startOutputTicker()
}
