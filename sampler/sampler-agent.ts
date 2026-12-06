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
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import fs from 'node:fs'
import path from 'node:path'
// /v1/restart 防循环 grace 护栏（独立纯函数文件，与单测共享——2026-09-01 重启循环修复）
import { physicalCores } from '../tools/lib/cores'
import { ADMISSION_QUEUE_MAX, ADMISSION_WAIT_MS, createAdmission } from './admission-queue'
import {
  RESTART_GRACE_MS,
  SUPERVISED_ENV,
  SUPERVISED_RESTART_EXIT_CODE,
  shouldAcceptRestart,
} from './restart-guard'
// 决策周期 K 的缺省值（单一来源 = src/nn/decision-gate；agent 只用于未传参时的缺省与
// 「是否为默认值」判定，runtime 语义全在导出器里）。
import { DEFAULT_DECISION_K } from '../src/nn/decision-gate'
// BCV2 结果容器读写（服务耗时打点改口径用——unpack → 改 manifest → repack）。
// 本文件另有 v1 遗留 packContainer/unpackContainer（下方导出，兼容旧消费方），
// 故别名导入 v2 实现。
import {
  buildPack as buildPackV2,
  unpackContainer as unpackContainerV2,
} from '../tools/sim/pack-container'
// rollout 子进程运行时选择（node/V8 推理更快；§353）
import { createRolloutRunner, type LaunchPlan, type RolloutRunner } from './rollout-runner'
// 权重桶纯逻辑（多课程：(course, kind) 键 / 按 sha 精确查找；单测共享，见 weight-buckets.ts）
import { bucketKey, findSha, latestOfKind } from './weight-buckets'
// 长驻池纯策略（预热槽位分配 + 熔断状态机；单测共享，见 persist-pool.ts）
import {
  PERSIST_DISABLE_STREAK,
  PERSIST_IDLE_MS,
  PERSIST_POOL_FLOOR,
  PERSIST_REARM_MS,
  PERSIST_SERVE_ENTRY,
  armTaskTimeout,
  newPersistBreaker,
  notePersistAttempt,
  persistModeFor,
  persistSpawningAllowed,
  reapPlan,
  type PersistAttempt,
  type PersistBreaker,
} from './persist-pool'
// 工作目录磁盘收敛纯函数（boot 孤儿清理 + 权重文件保留；修正则 2026-09-08，§374）
import { staleOrphanPlan, sweepWeightFilePlan } from './workdir-cleanup'
// 「最近半小时产出」滑动窗口（2026-10-18 用户指令）：本文件**故意不逐局打日志**，累计计数
// 又读不出「最近还在不在产出」——一个 10 分钟的摘要行补上这层观测（纯逻辑在 output-window.ts）。
import {
  OUTPUT_LINE_EVERY_MS,
  formatOutputLine,
  newOutputState,
  noteOutput,
  outputWindow,
} from './output-window'
// 单实例互斥纯判定（plan/sampler-single-instance.plan.md，2026-09-29）：Linux 上为重启链开的
// SO_REUSEPORT 让第二个实例绑同一端口**静默成功** ⇒ EADDRINUSE 护栏失效（一台节点两个代码
// 版本同时服务）。判定表在 single-instance.ts（纯函数，单测共享）——本文件只做 IO 与接线。
import {
  HANDOFF_BOOTID_ENV,
  HANDOFF_ENV,
  LOCK_NAME,
  PROBE_PATH,
  PROBE_TIMEOUT_MS,
  REFUSE_EXIT_CODE,
  decideSingleInstance,
  emptyProbe,
  instanceGuardOf,
  probeFromStatusJson,
  type InstanceGuard,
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

// 时间戳日志（2026-08-30 用户指令）：单点包装 console——agent 全部日志带本地时间
// 前缀（HH:MM:SS，与训练侧 log() 同格式）。必须位于任何日志调用之前。
const _agentLog = console.log.bind(console)
const _agentLogErr = console.error.bind(console)
const _ts = (): string => new Date().toLocaleTimeString('sv-SE')
console.log = (...a: unknown[]): void => _agentLog(`[${_ts()}]`, ...a)
console.error = (...a: unknown[]): void => _agentLogErr(`[${_ts()}]`, ...a)

const AGENT_AUTH_PATH = path.join(import.meta.dir, 'agent.auth')
/** 迁移前的位置（一次性兼容，2026-12-04 sampler 子项目）：节点上的 auth 是 **gitignored**
 *  文件，`git pull` 不会把它搬进 `sampler/`。首启时原地搬过来 ⇒ `rl-config.json` 里的
 *  authKey 不变（否则全网 401）。下个版本删（plan/sampler-subproject.plan.md §5-B1-2）。 */
const LEGACY_AGENT_AUTH_PATH = path.join(REPO_ROOT, 'tools', 'agent', 'agent.auth')
/** 工作目录（权重 / 结果缓存文件 / 单实例锁 / 在飞局目录）。
 *
 *  `SAMPLER_WORK_DIR` 仅供**单测**重定向（同仓库 `BCITY_*` 惯例）：导入本模块的副作用
 *  用例必须在临时目录里验证，绝不能对着正在服务的真 `tmp/dist-agent` 断言（那既会把
 *  被删的证据一起删掉，也会在跑门禁时伤到运行中的节点）。默认行为零变化。 */
const WORK_DIR = process.env.SAMPLER_WORK_DIR?.trim() || path.join(REPO_ROOT, 'tmp', 'dist-agent')
export const SHARD_FILES = [
  'obs.npy',
  'scalars.npy',
  // v4（plan/policy-spatial-head.plan.md S0-b）：POLICY_EXTRA(9) f4。
  'extra.npy',
  'a_move.npy',
  'a_fire.npy',
  'lp_move.npy',
  'lp_fire.npy',
  'value.npy',
  // per-tick RL shard（export-rl-rollout.ts 产物）；plan §4.2：奖励改由 Python
  // 公式引擎按 metrics.npy（[N+1,21] f8）计算，TS 不再落 reward.npy。
  'metrics.npy',
  'done.npy',
  'mask.npy',
] as const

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
let port = 8443
let workers = CPUS
/** 空闲回收（2026-10-04 用户指令「floor + 长阈值」）：池按需长起来，空闲超过阈值后把
 * 超出 floor 的收掉（旧行为只涨不回缩，最坏 = `workers` × ~75–100MB 常驻）。
 * `--pool-idle-ms 0` 关回收；floor 被 `workers` 夹取，保底热路径常见波次零冷启。 */
let poolIdleMs = PERSIST_IDLE_MS
let poolFloor = PERSIST_POOL_FLOOR
let cacheMaxBytes = 2048 * 1024 * 1024
let cacheMaxItems = 32
/** 准入排队（2026-11-01，docs/nn/runtime-opt.md §39）：池满时等空槽而不是立刻 503。
 *  `--admission-wait-ms 0` = 回退档（逐字节旧行为：池满立即 busy）。 */
let admissionWaitMs = ADMISSION_WAIT_MS
let admissionQueueMax = ADMISSION_QUEUE_MAX
/** 磁盘阈值的**覆盖槽**（0 = 用冻结默认值）。为什么先存覆盖值再算生效值： `DISK_FLOOR_MB`
 *  等常量声明在文件的磁盘段（更靠后），在这里直接读会踩 `const` 的 TDZ。生效值在那边算。 */
let diskFloorOverride: number | null = null
let diskWarnOverride: number | null = null
/** --no-node：强制 rollout 子进程走 bun（A/B 对照与回滚开关；见 rollout-runner.ts）。 */
let forceBun = false
/** 长驻 worker（§368 提速④）：默认开（2026-09-08 用户指令"全量开关"）；
 * `--no-persist` 回退每局一次性 spawn。熔断/预热策略收在 ./persist-pool（纯函数）：连败到阈值
 * 只**停补位**（暖 worker 继续服务、冷却后放一次探针），不再停用整池。 */
let persistEnabled = true
/** 启动预热 worker 池（2026-09-28 a95 归因）：默认开，`--no-prewarm` 关。 */
let prewarmEnabled = true
/** 显式接管既有实例（运维兜底）：唯一不需要交接标记的接管入口（§3.1 判定表行 1）。 */
let cliTakeover = false
let persistBreaker: PersistBreaker = newPersistBreaker()
/** /v1/result 404 调试：轮询高峰可刷屏——30s 窗口只打首条+suppressed 汇总。 */
let missLogWindowAt = 0
let missLogSuppressed = 0
{
  const argv = process.argv.slice(2)
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--port') port = parseInt(argv[++i], 10)
    else if (a === '--workers') workers = Math.max(1, parseInt(argv[++i], 10))
    else if (a === '--cache-mb') cacheMaxBytes = Math.max(1, parseInt(argv[++i], 10)) * 1024 * 1024
    else if (a === '--max-cache-items') cacheMaxItems = Math.max(1, parseInt(argv[++i], 10))
    else if (a === '--admission-wait-ms')
      admissionWaitMs = Math.max(0, parseInt(argv[++i], 10) || 0)
    else if (a === '--admission-queue-max')
      admissionQueueMax = Math.max(0, parseInt(argv[++i], 10) || 0)
    else if (a === '--no-node') forceBun = true
    else if (a === '--no-persist') persistEnabled = false
    else if (a === '--no-prewarm') prewarmEnabled = false
    else if (a === '--pool-idle-ms') poolIdleMs = Math.max(0, parseInt(argv[++i], 10))
    else if (a === '--pool-floor') poolFloor = Math.max(1, parseInt(argv[++i], 10))
    else if (a === '--disk-floor-mb') diskFloorOverride = parseInt(argv[++i], 10)
    else if (a === '--disk-warn-mb') diskWarnOverride = parseInt(argv[++i], 10)
    else if (a === '--takeover') cliTakeover = true
  }
}

// ---------------- rollout 子进程运行时（node/V8 vs bun/JSC，§353） ----------------
// 推理同一个卷积内核（src/nn/conv）：**bun 臂走 native prebuilt（bun:ffi；首用 attest 3/3 vs
// wasm）**，node 臂没有 bun:ffi 才走 wasm32（prebuilt/wasm/conv.wasm）；native 失效时逐级回退。
// 引擎按启动微基准选（本机 2026-10 实测：bun 1.81ms[native] vs node 3.33ms[wasm] → bun）。
// agent 自身仍在 bun（Bun.serve / bunVersion 版本门 / codeHash 口径不变），只把
// 采样子进程按 runner 交给选定引擎：node 臂 = 预打包 exporter（--target=node）+ 同级 prebuilt。
let _runner: RolloutRunner | null = null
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
  if (!_runner) {
    _runner = createRolloutRunner({
      repoRoot: REPO_ROOT,
      codeHash: memoizedCodeHash(),
      forceBun,
      log: (m: string) => console.log(m),
    })
  }
  return _runner
}

// ---------------- 运维控制：git pull / 重启（v3.7，用户需求 2026-08-27） ----------------
/** /v1/update 进行中（git pull 期间拒绝新 task，避免拉取中签发旧代码样本）。 */
let updating = false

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

/**
 * memo 化 codeHash：启动/首次调用算一次缓存，**生命周期 = 本进程**（永不因 git pull 失效）。
 * 否则每次 /v1/ping /v1/status 都会对 src/nn/** 全量 statSync + readFileSync + sha256——
 * 在 proot/eMMC 弱机上把响应拖到秒级。
 *
 * F2（2026-09-19 审计）：POST /v1/update 只 pull、**不重启**，进程里跑的仍是启动时那份
 * 代码 ⇒ 这个 memo 必须继续报「运行中代码」的 hash。旧实现在 pull 成功后把它置空重算 ⇒ 节点会
 * 「报新代码、跑旧代码」，codeHash 门（common.codehash.check_code_hash）随即放行它——正是该门
 * 要拦的东西的反向漏网。要换 hash，只有重启（/v1/restart，可带 pullBranch）。
 */
export function memoizedCodeHash(): string {
  const memo: { value: string | null } = codeHashMemo
  if (memo.value === null) memo.value = computeCodeHash()
  return memo.value
}

/**
 * F2：一次 git pull 的结果落到进程状态 —— **只记日志，绝不动 codeHash/gitShort memo**。
 *
 * 抽成导出函数的唯一目的：让单测能钉住「/v1/update 不得使已算出的 codeHash 失效」这条
 * 不变量（HTTP 分支只调它，不再自己改 memo）。返回是否发生了代码变更（日志用）。
 */
export function applyPullResult(r: {
  changed: boolean
  branch: string
  oldSha: string
  newSha: string
}): boolean {
  if (!r.changed) return false
  console.log(
    `[sampler-agent] pulled ${r.branch} ${r.oldSha.slice(0, 8)} -> ${r.newSha.slice(0, 8)}` +
      ` — 仍在跑启动时那份代码（codeHash 不变）；重启后生效`,
  )
  return true
}

/** 模块级 memo 单元（惰性）：null=未算，非 null=缓存值；进程内一经算出就不再失效（F2）。 */
const codeHashMemo: { value: string | null } = { value: null }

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
        console.log(`[sampler-agent] authKey migrated -> ${AGENT_AUTH_PATH}`)
        return migrated
      }
    }
  } catch (e) {
    console.error(
      `[sampler-agent] WARN: authKey 迁移失败（${String(e)}）——回退为新密钥，需同步 rl-config`,
    )
  }
  const key = randomBytes(32).toString('base64url')
  fs.writeFileSync(AGENT_AUTH_PATH, key + '\n', { mode: 0o600 })
  console.log(
    `[sampler-agent] authKey generated -> ${AGENT_AUTH_PATH}\n[sampler-agent] authKey=${key}`,
  )
  return key
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

function jsonParseSafe(t: string): unknown {
  try {
    return JSON.parse(t)
  } catch {
    return null
  }
}

// ---------------- state ----------------
interface CachedResult {
  buf: Buffer
  bytes: number
}
const resultCache = new Map<string, CachedResult>()
let cacheBytes = 0
let cacheHits = 0
let cacheEvicted = 0
let rejectedCount = 0
let lastError = ''
let gamesDoneTotal = 0
const gamesDoneByIter = new Map<string, number>()
/** 最近 30 分钟的完成/失败事件环（顶部摘要行与 `/v1/status.output` 的唯一数据源）。 */
const outputState = newOutputState()

/** 记一笔产出（完成或失败）——窗口的唯一入口。
 *
 *  `mode` 而不是 `kind` 分 rollout/eval：与看板 `pool-history` 同判据（`mode === 'eval'` 才
 *  是 eval；kind 是权重桶的维度，历史上有 goal/intent 等写法，拿它分列会与看板对不上）。
 */
export function noteTaskOutput(mode: string, iterId: string, ok: boolean): void {
  noteOutput(outputState, { ms: Date.now(), mode, iterId, ok })
}

/** 当前窗口视图（`/v1/status` 与摘要行共用一次计算，避免两处数字漂开）。 */
function currentOutputWindow(): ReturnType<typeof outputWindow> {
  return outputWindow(outputState, Date.now(), startedAt)
}
interface InflightTask {
  stage: number
  seed: number
  startedAt: number
  cancelled: boolean
  signal: AbortSignal
  cancel: () => void
}
const inflight = new Map<string, InflightTask>()
let cancelledTotal = 0

/** /v1/cancel 的纯判定（导出供单测）：只负责“标取消 + 调一次 cancel”。 */
export type CancelVerdict = 'cancelled' | 'already' | 'not-found'
export function cancelTaskState(
  task: { cancelled: boolean; cancel: () => void } | undefined,
): CancelVerdict {
  if (!task) return 'not-found'
  if (task.cancelled) return 'already'
  task.cancelled = true
  task.cancel()
  return 'cancelled'
}

function newInflightTask(stage: number, seed: number): InflightTask {
  const ac = new AbortController()
  return {
    stage,
    seed,
    startedAt: Date.now(),
    cancelled: false,
    signal: ac.signal,
    cancel: () => ac.abort(),
  }
}

/** 取消一个在飞任务（幂等）；返回 not-found 时 handler 回 404。 */
function cancelTask(key: string): CancelVerdict {
  const verdict = cancelTaskState(inflight.get(key))
  if (verdict === 'cancelled') {
    cancelledTotal++
    console.log(`[sampler-agent] task CANCELLED key=${key}`)
  }
  return verdict
}
// v3.6 异步模式：已完成但失败的任务登记表（/v1/result 消费一次即删）。
// 权重切换清场时与 resultCache 一并清空——跨轮生命周期一致。
const failedTasks = new Map<string, string>()
const startedAt = Date.now()
/** 进程启动随机 8 hex（§3.3）：区分「同 pid 不同代」，并作交接父子核对通道。 */
const BOOT_ID = randomBytes(4).toString('hex')
/** 单实例锁（§3.1）：<WORK_DIR>/agent.lock；'wx' 独占创建是唯一互斥原语。 */
const LOCK_PATH = path.join(WORK_DIR, LOCK_NAME)
/** 本次起听的判定结论（§3.4：/v1/status 与 /v1/ping 的 instanceGuard）。 */
let instanceGuard: InstanceGuard = 'fresh'

interface WeightsState {
  sha: string
  iterId: string
  file: string
}
// /v1/restart 单飞护栏 + 监听句柄（优雅交接用，见 restart 处理器）
let restartPending = false
let activeServer: ReturnType<typeof Bun.serve> | null = null
let pendingChildPid: number | null = null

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
let _poolPageMod: { mtimeMs: number; mod: typeof import('./pool-page') } | null = null

async function loadPoolPage(): Promise<typeof import('./pool-page') | null> {
  try {
    const mtimeMs = fs.statSync(path.join(import.meta.dir, 'pool-page.ts')).mtimeMs
    if (_poolPageMod && _poolPageMod.mtimeMs === mtimeMs) return _poolPageMod.mod
    const mod = await import(`./pool-page.ts?m=${mtimeMs}`)
    _poolPageMod = { mtimeMs, mod }
    console.log(`[sampler-agent] pool-page.ts hot-reloaded (mtime=${Math.round(mtimeMs)})`)
    return mod
  } catch (e) {
    console.error(
      `[sampler-agent] pool-page.ts hot-reload FAILED — serving previous version: ` +
        `${String(e).slice(0, 160)}`,
    )
    return _poolPageMod?.mod ?? null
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
    inflight,
    gamesDoneTotal,
    localHash: memoizedCodeHash,
    nodes: poolNodes(),
    localSlots: poolLocalSlots(),
  })
}

// v3.7 权重按 kind 分桶：'rollout'（RL 采样权重）/ 'intent'（意图网络权重，供 intent-exec 评估）。
// goal-nn 卡 A2/A5（2026-08-30，用户指令"不同实验并行"）：同一 kind 升级为按 sha 的
// 多桶 LRU——不同训练流（A2 三臂 / A4+A5 消融）各有自己的权重 sha，共享同一节点池
// 时按 (kind, wver) 精确取桶，不再互相 409 顶掉对方的权重。'intent'/'goal' 的
// "最新桶"语义由 latestWeightsOfKind() 保持（评估类调用方不受影响）。
// 64：三训练流并发时每轮各产生 1 个新 sha（8 → 慢节点滞后 2–3 轮就被挤掉 ⇒
// 永远 409，2026-08-30 实测）。单桶 ~0.5MB，64 桶 ≈ 32MB 内存/磁盘，可忽略。
const WEIGHT_BUCKETS_PER_KIND = 64
// v5（2026-09-18 多课程）：键从 `kind` 改为 **(course, kind)**（见 weight-buckets.ts）。
// 为什么要改：5 门课每轮各出一个新 sha，全挤进同一个 `rollout` 桶 ⇒ 64 桶被 5 门课
// 分着用，历史深度从 64 掉到 ~13 轮；再叠加「慢节点落后几轮才回来取」，撞上驱逐就是
// `409 wver not cached here`（那一局作废）。分桶后每门课各自拥有完整历史。
// 另一条要求（用户 2026-09-18：「避免同一份权重多次传递」）：新增 `GET /v1/weights`
// 预检——调用方先问「你有这个 sha 吗」，命中就不再上传体（~0.5MB/轮/节点）。
const weightsByBucket: Map<string, Map<string, WeightsState>> = new Map()

/** 权重文件基名（**单一来源**：POST 落盘、磁盘回查、retention 清理必须同名）。 */
export function weightFileBase(kind: string, sha: string): string {
  return `weights-${kind}-${sha.slice(0, 16)}.json`
}

/** kind 合法性（kind 直接进文件名 ⇒ 防路径穿越）。 */
export function kindOk(kind: string): boolean {
  return /^[a-z][a-z0-9_-]{0,31}$/.test(kind)
}

/** 键合法性（kind 进文件名 + sha 必须是全量 64 hex）。 */
export function weightsKeyOk(kind: string, sha: string): boolean {
  return kindOk(kind) && /^[0-9a-f]{64}$/.test(sha)
}

/**
 * 磁盘回查（2026-09-19，用户指令「让节点侧的权重查找在内存桶未命中时回查磁盘」）。
 *
 * 为什么必须有：`/v1/task` 只查内存桶（`weightsOf`）。agent 一重启内存桶就空了，而权重
 * 文件仍在 `WORK_DIR`（boot 收敛只按 kind 留最新 KEEP 份）⇒ 节点对**盘上就有的**权重答
 * 409「wver not cached here」，客户端只能靠 409 自愈重发兜（每节点每次重启白传一份）。
 * 文件名里的 sha 前缀只有 16 hex、**不足以判定内容**，故此处按字节重算 sha256 全量比对
 * ——不符即视为未命中（坏/被截断的文件留给 sweep 收拾）。
 *
 * `dir` 仅为单测注入隔离目录；生产调用走缺省 `WORK_DIR`。
 */
export function readWeightsFile(
  kind: string,
  sha: string,
  dir: string = WORK_DIR,
): WeightsState | null {
  if (!weightsKeyOk(kind, sha)) return null
  const file = path.join(dir, weightFileBase(kind, sha))
  try {
    const bytes = fs.readFileSync(file)
    if (new Bun.CryptoHasher('sha256').update(bytes).digest('hex') !== sha) return null
    // iterId 只在 POST 时记账（无消费方）——回查来的权重没有它，置空。
    return { sha, iterId: '', file }
  } catch {
    return null
  }
}

/** 桶满驱逐最旧（POST 落盘与磁盘回查共用）。文件尽力删（忙时留给 retention 扫）。 */
function evictWeightBucket(bucket: Map<string, WeightsState>): void {
  while (bucket.size > WEIGHT_BUCKETS_PER_KIND) {
    const oldestSha = bucket.keys().next().value as string
    const oldest = bucket.get(oldestSha)
    bucket.delete(oldestSha)
    if (oldest) {
      try {
        fs.rmSync(oldest.file, { force: true })
      } catch {
        /* in-flight game holds the handle — best effort */
      }
    }
  }
}

/**
 * 权重查找（内存桶 → 磁盘回查）；`course` = 本局属于哪门课（空串 = 旧单课程桶）。
 *
 * 内存三跳（本课桶 → 旧单课程桶 → 任意同 kind 桶）见 `weight-buckets.findSha`——sha 内容
 * 寻址，命中哪个桶都是同一份字节。未命中再回查磁盘（2026-09-19：agent 一重启内存桶就空，
 * 而文件仍在 WORK_DIR ⇒ 旧实现会把**盘上就有的**权重答 409，客户端白传一份）。
 * `dir` 仅供单测注入隔离目录（生产走缺省 WORK_DIR）。
 */
export function weightsOf(
  kind: string,
  wver: string,
  course = '',
  dir: string = WORK_DIR,
): WeightsState | null {
  const hit = findSha(weightsByBucket, course, kind, wver)
  if (hit) return hit
  // 未命中 → 回查磁盘（重启后内存桶为空、文件还在）；命中即回填桶，后续任务零额外开销。
  const fromDisk = readWeightsFile(kind, wver, dir)
  if (!fromDisk) return null
  const bkey = bucketKey(course, kind)
  let target = weightsByBucket.get(bkey)
  if (!target) {
    target = new Map()
    weightsByBucket.set(bkey, target)
  }
  target.set(wver, fromDisk)
  evictWeightBucket(target)
  console.log(
    `[sampler-agent] weights[course=${course || '-'} kind=${kind}] rehydrated ` +
      `${wver.slice(0, 12)}… from disk (in-memory bucket was empty — agent restarted)`,
  )
  return fromDisk
}

/** 探针纯函数（单测共用）：该 kind 桶是否已持有 sha。 */
export function weightsCachedInBucket(
  bucket: Map<string, unknown> | undefined,
  sha: string,
): boolean {
  return Boolean(sha) && (bucket?.has(sha) ?? false)
}

/**
 * 磁盘上的「最新一份」该 kind 权重（2026-09-19，覆盖 intent/goal 评估的另一类重启 409）。
 *
 * 语义对齐内存桶：POST 顺序 = 「最后一个 set 的为最新」；重启后内存桶空了，只能按文件 mtime 取最新
 *（POST 会写文件 ⇒ 顺序基本一致；命中 kept 不重写时 mtime 可能偏旧，属可接受近似）。文件名只有 16 hex
 * 前缀 ⇒ 逐候选**按字节重算 sha256**，并要求 sha 前 16 hex 与文件名一致（改名/损坏的文件跳过，留给 sweep）。
 */
function latestWeightsOnDisk(kind: string, dir: string): WeightsState | null {
  if (!kindOk(kind)) return null
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return null
  }
  const re = new RegExp(`^weights-${kind}-([0-9a-f]{16})\\.json$`)
  const cands: { file: string; prefix: string; mtimeMs: number }[] = []
  for (const n of names) {
    const m = re.exec(n)
    if (!m) continue
    const file = path.join(dir, n)
    try {
      cands.push({ file, prefix: m[1], mtimeMs: fs.statSync(file).mtimeMs })
    } catch {
      /* 并发删除 — 跳过该候选 */
    }
  }
  if (cands.length > 1) cands.sort((a, b) => b.mtimeMs - a.mtimeMs) // 空/单元素不 sort
  for (const c of cands) {
    try {
      const sha = new Bun.CryptoHasher('sha256').update(fs.readFileSync(c.file)).digest('hex')
      if (sha.slice(0, 16) !== c.prefix) continue
      return { sha, iterId: '', file: c.file }
    } catch {
      /* 读不到 — 试下一个候选 */
    }
  }
  return null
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
export function latestWeightsOfKind(kind: string, dir: string = WORK_DIR): WeightsState | null {
  const latest = latestOfKind(weightsByBucket, kind)
  if (latest) return latest
  const fromDisk = latestWeightsOnDisk(kind, dir)
  if (!fromDisk) return null
  // 盘上文件名不含课程 ⇒ 回填「旧单课程桶」（findSha 的第三跳按 kind 扫全部桶，仍能命中）
  const bkey = bucketKey('', kind)
  let target = weightsByBucket.get(bkey)
  if (!target) {
    target = new Map()
    weightsByBucket.set(bkey, target)
  }
  if (!target.has(fromDisk.sha)) {
    target.set(fromDisk.sha, fromDisk)
    evictWeightBucket(target)
  }
  console.log(
    `[sampler-agent] weights[${kind}] rehydrated latest ${fromDisk.sha.slice(0, 12)}… from disk` +
      ' (in-memory bucket was empty — agent restarted)',
  )
  return fromDisk
}
/** authKey（惰性）：**不在模块顶层生成**——单测/诊断工具 import 本模块不该往
 *  `tools/agent/agent.auth` 写秘密文件（导入副作用，2026-10-20 与工作目录扫掠同批清理）。 */
let authKeyMemo: string | null = null
function authKey(): string {
  if (authKeyMemo === null) authKeyMemo = loadOrCreateAuthKey()
  return authKeyMemo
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
    if (swept > 0)
      console.log(`[sampler-agent] workdir swept @boot (${swept} stale entries removed)`)
  } catch {
    /* best effort */
  }
}

function lruPut(key: string, buf: Buffer): void {
  const prev = resultCache.get(key)
  if (prev) {
    cacheBytes -= prev.bytes
    resultCache.delete(key)
  }
  resultCache.set(key, { buf, bytes: buf.length })
  cacheBytes += buf.length
  while ((resultCache.size > cacheMaxItems || cacheBytes > cacheMaxBytes) && resultCache.size > 0) {
    const oldest = resultCache.keys().next().value as string | undefined
    if (oldest === undefined) break
    const v = resultCache.get(oldest)
    if (v) cacheBytes -= v.bytes
    resultCache.delete(oldest)
    cacheEvicted++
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

/** 拒收地板：低于它，agent 拒绝接受任何作业（HTTP 503）。**值冻结**。
 *
 *  §4.1 的否决（2026-10-09）：实测训练中盘会长期停在 1.2–1.8 GB（Oct8 08:13→09:44 横跨 1.5h），
 *  把地板抬到 4–5 GB = 节点在几乎全部训练时段拒收一切作业，比故障更糟。
 *  守门用例：`decideTaskAdmission(3000) === 'accept'`（tests/agent/disk-level.test.ts）。 */
export const DISK_FLOOR_MB = 2048
/** 预警档：低于它只是**告诉操作员**（dashboard 告警坞），agent 照常收活。
 *  4096 距地板 ≈10h（实测排水 ≈205 MB/h），且高于健康水位（4.5–4.9 GB）⇒ 不会常亮。 */
export const DISK_WARN_MB = 4096
/** 回差：入档用严格 `<`、出档要 `>= 阈值 + 回差` ⇒ 阈值附近不抖振（512 MB ≈ 2.5h 排水量）。 */
export const DISK_HYST_MB = 512

/** **生效阈值**（2026-11-14，plan/node-throughput-and-keepalive P3）：默认 = 上面两个冻结常量，
 *  可被 `--disk-floor-mb` / `--disk-warn-mb` 覆盖（rollout_node 从 `CFG.disk_floor_mb` 透传）。
 *  `ping`/`status` 回显与 `/v1/task` 的拒收门都读**这两个值**，不再直读常量——否则控制台看到
 *  的阈值和真正生效的阈值会不是一回事。
 *  范围校验（响亮失败）：floor ∈ [512, 65536]、warn ≥ floor + 512。 */
// `??` 而不是 `||`：手工传 `--disk-floor-mb abc` ⇒ NaN ⇒ 下面的范围校验会响亮失败，
// 而不是静默退回默认值（「阈值填坏了」必须在启动时就看见）。
let diskFloorMb = diskFloorOverride ?? DISK_FLOOR_MB
let diskWarnMb = diskWarnOverride ?? DISK_WARN_MB
if (!(diskFloorMb >= 512 && diskFloorMb <= 65536)) {
  console.error(`[sampler-agent] --disk-floor-mb 需在 [512, 65536]，收到 ${diskFloorMb}`)
  process.exit(2)
}
if (!(diskWarnMb >= diskFloorMb + DISK_HYST_MB)) {
  console.error(
    `[sampler-agent] --disk-warn-mb 需 ≥ floor+${DISK_HYST_MB}（floor=${diskFloorMb}），收到 ${diskWarnMb}`,
  )
  process.exit(2)
}
/** 生效值（观测/测试用；agent 是单实例进程，启动后不变）。 */
export function diskThresholds(): { floorMB: number; warnMB: number } {
  return { floorMB: diskFloorMb, warnMB: diskWarnMb }
}

/** 磁盘档位（wire 契约；dashboard 侧同口径类型见 `web/view/console-types.ts::DiskLevel`）。 */
export type DiskLevel = 'ok' | 'warn' | 'critical'

/** 分级（纯函数）。入参 `prevLevel` = 上一次档位（回差需要；agent 进程内记忆，重启后从 `ok` 重算）。
 *
 *  ★ 回差只做**防抖**：档位里的 `critical` **不等于**「正在拒收」——回差带 `[floor, floor+hyst)` 里
 *  agent 照常收活（门是 `free < DISK_FLOOR_MB`）。"已在拒收作业"类后果句**只能由数字判**
 *  （`freeMB < diskFloorMB`），不得由档位推（plan §4.2-F3）。 */
export function classifyDiskFree(
  freeMB: number,
  prevLevel: DiskLevel,
  opts: { floor?: number; warn?: number; hyst?: number } = {},
): DiskLevel {
  const floor = opts.floor ?? DISK_FLOOR_MB
  const warn = opts.warn ?? DISK_WARN_MB
  const hyst = opts.hyst ?? DISK_HYST_MB
  if (freeMB < (prevLevel === 'critical' ? floor + hyst : floor)) return 'critical'
  return freeMB < (prevLevel === 'ok' ? warn : warn + hyst) ? 'warn' : 'ok'
}

/** 作业准入（纯函数）：拒收地板的**唯一判据**。
 *
 *  抽出来是为了可测：`/v1/task` 里的 free 来自真实 `statfsSync`，测试注不进去，
 *  而「地板不得被抬高」这条恰恰是本案最重要的守门（plan §6-W-A / §11-F5）。 */
export function decideTaskAdmission(
  freeMB: number | null,
  floor = DISK_FLOOR_MB,
): 'accept' | 'low-disk' {
  return freeMB !== null && freeMB < floor ? 'low-disk' : 'accept'
}

/** 档位记忆（模块级：agent 是单实例进程，档位是**当前事实**不是持久状态）——
 *  只服务回差；`diskLevelSince` 只在**换档**时刷新，它是告警坞 ack 的事件身份（plan §4.5-F2：
 *  纯档位键会被只增不减的本地 ack 表永久吃掉，回到 ok 后再跌破必须能重弹）。 */
let diskLevel: DiskLevel = 'ok'
let diskLevelSince = 0

/** ping/status 共用的磁盘事实（两处**同源同拍**；不可知时 `level=null` 而不是编一个档位）。 */
function diskReport(): {
  diskFreeMB: number | null
  diskLevel: DiskLevel | null
  diskWarnMB: number
  diskFloorMB: number
  diskLevelSince: number | null
} {
  const free = diskFreeMB()
  if (free === null)
    return {
      diskFreeMB: null,
      diskLevel: null,
      diskWarnMB: diskWarnMb,
      diskFloorMB: diskFloorMb,
      diskLevelSince: null,
    }
  const next = classifyDiskFree(free, diskLevel, { floor: diskFloorMb, warn: diskWarnMb })
  if (next !== diskLevel) {
    diskLevel = next
    diskLevelSince = Date.now()
  }
  return {
    diskFreeMB: free,
    diskLevel,
    diskWarnMB: diskWarnMb,
    diskFloorMB: diskFloorMb,
    diskLevelSince,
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
    const live = new Set<string>()
    for (const bucket of weightsByBucket.values())
      for (const ws of bucket.values()) live.add(path.basename(ws.file))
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
    bootId: BOOT_ID,
    startedAt,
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
    console.error(`[sampler-agent] refusing to start: ${verdict.reason}`)
    process.exit(REFUSE_EXIT_CODE)
  }
  instanceGuard = instanceGuardOf(verdict.action)
  // 接管既有事实（交接 child / 陈旧残留 / 显式 --takeover）：先清旧锁再原子抢占。
  if (cliTakeover || verdict.action !== 'serve') removeInstanceLock()
  if (!acquireInstanceLock()) {
    console.error(
      `[sampler-agent] refusing to start: another instance won the lock race (${LOCK_PATH})` +
        ` — 停掉既有实例后重启本进程；确认强接管请用 --takeover`,
    )
    process.exit(REFUSE_EXIT_CODE)
  }
  console.log(`[sampler-agent] instance guard: ${verdict.action} (${verdict.reason})`)
}

// ---------------- game execution ----------------
let gameSeq = 0

/** 结果容器：gzip(JSON {manifest, files:{name:base64}})——TS/Python 双语契约，见 common/distribution.py。 */
export function packContainer(
  report: Record<string, unknown>,
  files: Record<string, string>,
): Buffer {
  return gzipSync(Buffer.from(JSON.stringify({ manifest: report, files })))
}

export function unpackContainer(buf: Buffer): {
  manifest: Record<string, unknown>
  files: Record<string, string>
} {
  return JSON.parse(gunzipSync(buf).toString('utf8'))
}

// ---------------- §368 提速④：长驻 worker 池（--persist，默认关） ----------------
// 一次性子进程每局付一次：进程启动 + wasm 编译 + JIT 预热 + 权重解析。serve 模式把 N 局
// 复用到同一进程（export-rl-rollout.ts --serve：stdin 一行一局，`__SERVE_OK__` /
// `__SERVE_ERR__` 标记结果；per-game shard 与一次性路径逐字节一致，已实测）。
// 只对 per-tick rollout 生效；worker 异常/超时 → 杀掉并**本局回退一次性 spawn**（不丢局）。
// 池 worker 的**同质入口**（`tools/sim/serve-any.ts`，2026-09-28）：一个进程按每行的 mode token
// 分派到任一导出器 ⇒ 池里没有「腿」，也就不存在「预热猜错腿 / 换腿要退役重补」那一类问题。
// 历史（为什么要写这一段）：2026-09-21 起 eval 入池、2026-09-23 goal/intent 入池，都是**按导出器
// 分种类**开长驻 worker（`bun <exporter>.ts --serve`，入口在 spawn 时烧死在 argv[0]）；于是池里
// 出现「腿」，预热得猜（按盘上权重 mtime），猜错腿 = 池满 ⇒ 这一波每一局退回一次性 spawn。
// 详见 DECISIONS §2026-09-28-goalnn-persist-homogeneous-serve。
// 不走的：BC（`export-godai-bc.ts`：教师口径、非 PERSIST_MODE_BY_ENTRY 成员，兜底一次性）。
const PERSIST_TASK_TIMEOUT_MS = 600_000
interface PoolWorker {
  child: ChildProcess
  busy: boolean
  /** 已打出 `__SERVE_READY__`（冷启 = bun + 整图 TS transpile + JIT + 权重装载都付清了）。 */
  ready: boolean
  /** 预热「等这一个就绪」的钩子；就绪或退出各调一次（只挂在对它感兴趣的那段时间）。 */
  readyWait: ((ok: boolean) => void) | null
  buf: string
  /** stderr 尾部（有界 4KB）：只用于 worker 异常退出时的诊断，不参与协议。 */
  errTail: string
  pending: ((outcome: WorkerSettle, msg: string) => void) | null
  /** 空闲起点（ms）：在飞时置 null，settle 回池时刷新。空闲回收（reapPlan）的判据。 */
  idleSinceMs: number | null
}

/**
 * worker 一路的结算信号（三态，2026-09-28）：
 *   · `ok`      = 跑完（`__SERVE_OK__`）；
 *   · `taskErr` = `__SERVE_ERR__`：**这一局错了，worker 本身健康**（serve-loop 捕获了 main 抛的
 *                 异常并继续收下一行）⇒ 不能因为一局任务/数据问题把一个好 worker 杀掉；
 *   · `dead`    = worker 进程异常（spawn 失败 / 中途退出 / 超时）⇒ 必须回收。
 */
type WorkerSettle = 'ok' | 'taskErr' | 'dead'
const persistPool: PoolWorker[] = []

function persistSpawn(plan: LaunchPlan): PoolWorker | null {
  try {
    const child = spawn(plan.cmd, [plan.argv[0]!, '--serve'], {
      cwd: REPO_ROOT,
      // serve worker 靠 stdin 收任务 → 必须 'pipe'（一次性 spawn 的 stdin=ignore 是另一条路径）
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const w: PoolWorker = {
      child,
      busy: false,
      ready: false,
      readyWait: null,
      buf: '',
      errTail: '',
      pending: null,
      idleSinceMs: Date.now(),
    }
    const settle = (outcome: WorkerSettle, msg: string): void => {
      const pend = w.pending
      if (pend) {
        w.pending = null
        // taskErr 也一样：serve-loop 已回到「等下一行」，这个 worker 的下一个任务可以马上发
        w.busy = false
        w.idleSinceMs = Date.now()
        pend(outcome, msg)
      }
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c: string) => {
      // 一次切出本拍所有完整行：旧实现每处理一行就 `buf.slice(nl + 1)` 复制剩余全串，
      // 一个 chunk 含 N 行即 O(N × chunk)（导出器每局会往 stdout 打若干行汇总日志）。
      const data = w.buf + c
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
    })
    // stdio 第三路是 'pipe' 就必须有人消费：worker 的报错/堆栈写满 64KB 管道后会
    // 永久阻塞在 write 上，整局只能等 600s 超时回收。标记行协议只走 stdout，
    // stderr 留 4KB 尾部供异常退出诊断。
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (c: string) => {
      w.errTail = (w.errTail + c).slice(-4000)
    })
    child.on('error', () => settle('dead', 'spawn error'))
    child.on('close', (code, signal) => {
      // 预热等着它就绪却等来了退出 ⇒ 立刻放行，别把启动挂在一个死掉的 worker 上
      const wait = w.readyWait
      if (wait) {
        w.readyWait = null
        wait(false)
      }
      // 正常关池（SIGTERM idle / restart）不刷屏；busy 中途被杀或异常退出才留痕
      if (w.busy || (code !== 0 && code !== null) || signal != null) {
        console.log(
          `[sampler-agent] persist worker closed code=${code} signal=${signal} (was busy=${w.busy})` +
            (w.errTail ? ` stderr=${w.errTail.slice(-600)}` : ''),
        )
      }
      settle('dead', 'worker exited')
      recyclePersistWorker(w)
    })
    persistPool.push(w)
    return w
  } catch {
    return null
  }
}

/**
 * 记一次**池的**失败（连败 +1，到阈值就停补位）。只在「一次性兜底跑通」的前提下调：
 * 那才证明是池这一路（worker 挂了 / 与一次性结论不一致），而不是这一局的任务/数据有问题。
 */
function notePoolFailure(): void {
  persistBreaker = notePersistAttempt(persistBreaker, 'failed', Date.now())
  if (persistBreaker.stopped)
    console.log(
      `[sampler-agent] persist worker 连败 ${PERSIST_DISABLE_STREAK} 次 → 停补位` +
        `（暖 worker 继续服务；${PERSIST_REARM_MS / 1000}s 后放一次探针）`,
    )
}

/** 把一个 worker 从池里摘掉并杀掉（幂等：已死 / 已摘走都安全）。
 * 只在两种时候调：进程异常（`dead`）与「两路结论不一致」（见 runViaPersistWorker 的调用方）——
 * 单纯这一局任务失败（两路都挂）留下的 worker 是好的，不能拿它顶罪。 */
function recyclePersistWorker(w: PoolWorker | null): void {
  if (!w) return
  const i = persistPool.indexOf(w)
  if (i >= 0) persistPool.splice(i, 1)
  try {
    w.child.kill('SIGTERM')
  } catch {
    /* gone */
  }
}

function killPersistPool(): void {
  for (const w of persistPool) {
    try {
      w.child.kill('SIGTERM')
    } catch {
      /* gone */
    }
  }
  persistPool.length = 0
}

/** 空闲回收节拍：60s 扫一次（阈值 30min 级，不需要更细）。 */
const REAP_SWEEP_MS = 60_000

/**
 * 空闲回收（2026-10-04，用户指令「floor + 长阈值」）：把**空闲 ≥ poolIdleMs** 的 worker
 * 回收到 `min(poolFloor, workers)`（纯计划 reapPlan；只收空闲、绝不碰在飞）。
 * 回收 = SIGTERM + 摘池：下次缺位时按需再 spawn（冷启 ~几秒）——这是「用一次冷启换长闲时的
 * ~75–100MB/个常驻」的取舍；floor 保底把常见波次挡在冷启之外（默认 4，典型并发 4–6）。
 */
function reapIdleWorkers(nowMs = Date.now()): number {
  const floor = Math.min(poolFloor, workers)
  const idx = reapPlan(
    persistPool.map((w) => ({ idleSinceMs: w.busy || w.pending ? null : w.idleSinceMs })),
    { floor, idleMs: poolIdleMs, nowMs },
  )
  // 先取对象再收：recycle 会 splice 池，按下标边收边查会错位。
  const targets = idx.map((i) => persistPool[i]).filter((w): w is PoolWorker => w !== undefined)
  for (const w of targets) recyclePersistWorker(w)
  if (targets.length > 0)
    console.log(
      `[sampler-agent] persist worker reaped ×${targets.length} ` +
        `(idle≥${Math.round(poolIdleMs / 1000)}s, floor=${floor}, pool=${persistPool.length})`,
    )
  return targets.length
}

/** 起「近 30 分钟产出」摘要节拍（每 10 分钟一行；用户 2026-10-18 指令）。
 *
 *  为什么是 10 分钟：日志是给人扫的。比 10 分钟更密会把 `tmp/sampler-agent.log` 变成时序
 *  数据流（本文件**故意不逐局打日志**正是为此）；更疏则「停摆」发现太慢——一次停 20 分钟，
 *  摘要行会连续两拍显示窗口在下滑。
 *
 *  窗口 30 分钟、行形状与 `/v1/status.outputLine` **同一份实现**（`output-window.ts`）：云机侧
 *  （`rollout_node.py`）直接原样上屏，两份日志逐字相同才好对账。
 */
export function startOutputTicker(): void {
  const t = setInterval(() => {
    try {
      console.log(
        `[sampler-agent] 近30min产出 ${formatOutputLine(currentOutputWindow(), {
          inflight: inflight.size,
          total: gamesDoneTotal,
          failedRecent: failedTasks.size,
        })}`,
      )
    } catch {
      /* best effort：摘要行坏了不影响服务 */
    }
  }, OUTPUT_LINE_EVERY_MS) as ReturnType<typeof setInterval> & { unref?: () => void }
  t.unref?.()
}

/** 起回收节拍（`--pool-idle-ms 0` / `--no-persist` 时不起）。 */
function startReapTicker(): void {
  if (!persistEnabled || poolIdleMs <= 0) return
  const t = setInterval(() => {
    try {
      reapIdleWorkers()
    } catch {
      /* best effort：回收失败不影响服务 */
    }
  }, REAP_SWEEP_MS) as ReturnType<typeof setInterval> & { unref?: () => void }
  t.unref?.()
}

/**
 * 单槽等就绪的上限（超了不等它，接着铺下一个）。 */
const PREWARM_READY_TIMEOUT_MS = 60_000
/** 预热整体预算（超了就直接上线——别把节点挂在启动里）。 */
const PREWARM_BUDGET_MS = 180_000
/** 槽与槽之间让位事件循环的间隔。 */
const PREWARM_GAP_MS = 200
/** 连着这么多个 worker 都没到 READY ⇒ 判定入口本身坏了，停止预热（走一次性 spawn）。 */
const PREWARM_DRY_LIMIT = 2

/** 等一个刚 spawn 的 worker 打出 `__SERVE_READY__`（退出/超时 ⇒ false）。 */
function waitPersistReady(w: PoolWorker): Promise<boolean> {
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
 * 铺满长驻池：同质 worker × `workers` 个（启动预热，调用方**必须**在 bind 之前 await）。
 *
 * 依据（a95 真机同批同参数）：冷池 31.6s/局 vs 热池 1.6s/局——冷启成本 = bun + 整图 TS transpile
 * + JIT + native/权重装载。第三轮上机（同日）又把机理钉死了：**fork 本身**在 a95/proot 上
 * 就把事件循环占死 ~7s/次，且与子进程无关（`spawn('/bin/true')` 也要 7.1s，50ms 定时器
 * ticks=0）；7 个槽位连发 = 全程失联 ~50s。而协调器侧 `node_ping(timeout=3s)` ⇒
 * **边上线边预热 = 上线即被判 `ping failed — excluded`**（账本 2029 次的同一机制）。三条约束：
 *   ① 启动预热必须**在 bind 之前** await：启动期失联是诚实的（还没开始应答），上线即热池；
 *      反过来先 bind 再预热 = 对着协调器的探针失踪 50s。
 *   ② **逐个** spawn 并等这个 worker READY 再铺下一个：一次性连发会把慢机用 N 个 CPU-bound
 *      启动（TS transpile/JIT）饿死，连自己的 /v1/ping 都答不上（a95 实测 8s 超时）。
 *   ③ 有整体预算，坏 worker / 慢机不把调用方无限期拖住（--no-prewarm 是总开关）。
 *
 * 预热**不需要知道这一波要跑什么**（这正是同质化的收益）：所有 worker 都是 `PERSIST_SERVE_ENTRY`，
 * 具体跑哪个导出器由每行的 mode token 在进程内分派。被删掉的那一版按「盘上权重 mtime」猜主腿、
 * 猜错就整批退回一次性（a95 实测 3.0s/局 vs 1.39s/局），还得退役空闲 worker 换腿（一次 ~39s）。
 */
async function prewarmPersistPool(): Promise<void> {
  if (!prewarmEnabled || !persistEnabled) return
  const t0 = Date.now()
  let spawned = 0
  let ready = 0
  let dry = 0
  while (persistPool.length < workers) {
    if (Date.now() - t0 > PREWARM_BUDGET_MS) break
    // 连着几个都「生出来就死」⇒ 入口本身坏了（缺模块 / 语法错 / 权限），别再一个一个烧预算：
    // 2026-09-28 上机实测（推上去的 `export-rl-rollout.ts` 引了设备上不存在的模块）：每个 worker
    // 活 ~7.5s 就 code=1，重试把 180s 预算耗光才 bind —— 那段时间节点**既没上线也没预热**。
    if (dry >= PREWARM_DRY_LIMIT) {
      console.log(
        `[sampler-agent] persist prewarm 中止：连续 ${dry} 个 worker 起不来（入口坏？）—— 本轮走一次性 spawn`,
      )
      break
    }
    // ⚠️ launch 对 bun 臂**直接透传 argv**（不像 runGame 那样自己拼 entryTs）⇒ argv[0] 必须就是
    // entryTs。传空数组会 spawn 出 `bun undefined --serve`，预热 worker 立刻 code=1 退出
    // （2026-09-28 首次上机实测：日志「persist prewarm: 4 worker(s)」紧跟 4 条 `closed code=1`）。
    const w = persistSpawn(rolloutRunner().launch(PERSIST_SERVE_ENTRY, [PERSIST_SERVE_ENTRY]))
    if (!w) break
    spawned++
    if (await waitPersistReady(w)) {
      ready++
      dry = 0
    } else dry++
    await new Promise((r) => setTimeout(r, PREWARM_GAP_MS))
  }
  if (spawned > 0)
    console.log(
      `[sampler-agent] persist prewarm: ${ready}/${spawned} worker(s) ready — ` +
        `${PERSIST_SERVE_ENTRY}（同质，按每行 mode 分派）(${Date.now() - t0}ms)`,
    )
}

/**
 * 走长驻 worker 跑一局。返回 `{ outcome, worker }`：
 *   · `ok`      = 跑完且 `_result.pack` 已写入（worker 回池）；
 *   · `busy`    = **不是失败**（池满 / 停补位冷却）→ 调用方一次性兜底且**不记连败**；
 *   · `taskErr` = worker 报这一局错，但 **worker 健康、已回池**（`worker` 一并返回，
 *                  供调用方在「一次性却跑通」时把它换掉）；
 *   · `failed`  = worker 挂了 / 无产物（已从池里摘掉杀掉）。
 * 一句话：**这里只判“这一局”的结果，不删账也不定生死** —— 池的账在调用方拿到一次性兜底的结果
 * 之后才算（2026-09-28 改：以前 `__SERVE_ERR__` 就地杀 worker，一条任务级错误就白付一次冷启）。
 *
 * `mode` 是本局要跑的导出器的 mode token（`persistModeFor(entryTs)`）：池是同质的，所以「用哪个
 * 导出器」是**每行的进程内分派**，不再是 spawn 时烧死的入口——这是「池里没有腿」的落地形态。
 */
async function runViaPersistWorker(
  mode: string,
  args: string[],
  gameDir: string,
  signal?: AbortSignal,
): Promise<{ outcome: PersistAttempt; worker: PoolWorker | null }> {
  if (signal?.aborted) return { outcome: 'failed', worker: null }
  // 同质池：任意空闲 worker 都能服务任意 mode（不再按 key 找“对腿的那个”）。
  let w: PoolWorker | undefined = persistPool.find((x) => !x.busy)
  if (!w) {
    // 池满 = 纯背压（协调器并发门可能 > workers，eval 与 rollout 共池）⇒ busy，不是失败。
    if (persistPool.length >= workers) return { outcome: 'busy', worker: null }
    // 熔断/半开冷却 = 停补位：暖 worker 照常服务，只是这一波不再新建。
    if (!persistSpawningAllowed(persistBreaker, Date.now()))
      return { outcome: 'busy', worker: null }
    w =
      persistSpawn(rolloutRunner().launch(PERSIST_SERVE_ENTRY, [PERSIST_SERVE_ENTRY])) ?? undefined
    if (w)
      console.log(`[sampler-agent] persist worker spawned (${path.basename(PERSIST_SERVE_ENTRY)})`)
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
      recyclePersistWorker(w!)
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
      recyclePersistWorker(w!)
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
    w.idleSinceMs = Date.now()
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
    w.idleSinceMs = Date.now()
    w.pending = null
    taskTimer.cancel()
    detachAbort()
    return { outcome: 'failed', worker: null }
  }
  const settled = await result
  // 结算（ok/taskErr/dead 三态）后立刻撤销：定时器只属于**这一个**任务（回归见上）。
  detachAbort()
  taskTimer.cancel()
  if (settled === 'ok') {
    try {
      await fs.promises.access(path.join(gameDir, '_result.pack'))
      return { outcome: 'ok', worker: null }
    } catch {
      // 报 OK 却没产物 ⇒ 这个 worker 不可信，回收
      recyclePersistWorker(w)
      return { outcome: 'failed', worker: null }
    }
  }
  // taskErr：worker 健康（serve-loop 已在等下一行）⇒ 留着，由调用方按兜底结果定夺
  if (settled === 'taskErr') return { outcome: 'taskErr', worker: w }
  if (signal?.aborted) return { outcome: 'failed', worker: null }
  return { outcome: 'failed', worker: null } // dead：close / 超时已回收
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

/** P′-4c 集群 rollout：第二层（冻结 option 策略）的权重桶引用。 */
export interface OptionLayer {
  kind: string
  wver: string
}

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

async function runGame(
  stage: number,
  seed: number,
  maxTicks: number,
  difficulty: string,
  mode: string,
  kind = 'rollout',
  policy = 'nn',
  replan = 0,
  heartbeat = 240,
  goalCoarse = false,
  dodge = '',
  wver = '',
  stageJson = '',
  livesOverride = '',
  playerLevel = '',
  courseFp = '',
  wins = '1',
  nearMiss = '3',
  // v5 多课程：本局权重该从哪门课的桶里取（空串 = 旧单课程桶）。
  course = '',
  // R2 事件 rung：`?decisionEvents=1` 时本局走事件门；缺席/false = 老行为。
  decisionEvents = false,
  // 决策周期 K（plan/k5-rhythm.plan.md）：`?decisionK=<n>` 时本局按该 K 跑
  // （评估/rollout 同传）；缺席/10 = 导出器缺省（旧训练侧逐字节不变）。
  decisionK: number = DEFAULT_DECISION_K,
  // 评估/部署链推理规则（课程 `inference_rules.skip_steel_only_shots`）：
  // `?skipSteelOnlyShots=1` 时评估局抑制「顶钢空枪」；缺席/false = 老行为。
  // 训练 rollout 分支不消费（评估专用）。
  skipSteelOnlyShots = false,
  // 评估/部署链推理规则：`?breakBricksOnPath=1` 时评估局拆掉挡路的砖；
  // 训练 rollout 分支不消费（评估专用）。
  breakBricksOnPath = false,
  // 评估/部署链推理规则：`?suppressUselessFire=1` 时评估局抑制「打不到任何坦克」的空枪。
  // 与 suppressLeadMissFire 同机制，二者不得同开（提交端互斥校验）。
  suppressUselessFire = false,
  // 评估/部署链推理规则：`?suppressLeadMissFire=1` 时按子弹到达时刻的敌人位置判空枪。
  suppressLeadMissFire = false,
  // Hybrid opening：`?openingConnect=1` 时 eval/rollout 都拼 `--opening-connect`
  // （默认条件接管：只对 strict 不连通的关生效）。缺席 = 老行为。
  openingConnect = false,
  // v5 多课程：本局权重该从哪门课的桶里取（空串 = 旧单课程桶）。
  // 仅 mode=bc-v6 消费；legacy bc / rollout 保持原行为。
  labelMode: string = 'argmax',
  // P2（plan/replay-corpus.plan.md）：`replay` = 导出器逐局录 replay、不产 obs/scalars/extra。
  // per-tick 与 intent RL rollout 都支持（eval/BC/goal 由 /v1/task 提前 400，强制 full）。
  corpusFmt: 'full' | 'replay' = 'full',
  // 取消信号（/v1/cancel）：abort ⇒ 杀子进程 / 回收长驻 worker，结果不再回包。
  signal?: AbortSignal,
  // 接单时刻：透给导出器，让它在打包时自己写 manifest.elapsedSec
  // （单一来源 tools/sim/pack-container.ts::serviceElapsedSec）。0 = 旧口径（本机直跑）。
  serviceStartedAtMs = 0,
  // intent target 规则（2026-11-29）：只有 defense 追加 `--target-mode defense`；
  // 仅 intent rollout 消费（eval/其他 kind 在 /v1/task 已拒）。空串 = nearest 旧行为。
  targetMode = '',
  // P′-4c 集群 rollout：kind=option-low 时第二层（冻结 option 策略）的桶引用。
  // 收成一个对象（不再加两个位置参数）：本函数已有 30+ 位置参数，漏传一格是静默的。
  optionLayer: OptionLayer | null = null,
  // P′-4c α 扫描（2026-12-02）：eval-gate 的混合系数（缺省 0.5 = 历史口径）。
  // 只被 `mode=eval-gate` 消费；其它 mode 传了也不进 argv（各自导出器没有这个旋钮）。
  optionAlpha = 0.5,
): Promise<Buffer> {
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
  const seq = ++gameSeq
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
      const run = await runViaPersistWorker(persistMode, args, gameDir, signal)
      attempt = run.outcome
      errWorker = run.worker
      if (signal?.aborted) throw new Error('task cancelled')
    }
    if (attempt === 'ok') {
      persistBreaker = notePersistAttempt(persistBreaker, 'ok', Date.now())
      runner.noteSuccess(plan.engine)
      packBuf = await fs.promises.readFile(packFile)
    } else if (attempt === 'busy') {
      // 背压显式入账（状态不变）：旧实现把「池满」也算失败，3 连就把池永久关掉。
      persistBreaker = notePersistAttempt(persistBreaker, 'busy', Date.now())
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
        if (attempt === 'taskErr')
          persistBreaker = notePersistAttempt(persistBreaker, 'taskErr', Date.now())
        throw new Error(`${scriptName} exited ${rc}: ${summarizeChildFailure(tail)}`)
      }

      runner.noteSuccess(plan.engine)
      if (attempt === 'failed') {
        // 池的账只在「worker 挂但**一次性跑通**」时记：一次性也挂 ⇒ 任务/数据问题（异常照旧上抛），
        // 不动池。2026-09-28 a95 现场：一条缺 --lives-override 的 rollout 请求 3 连把池熔断了。
        notePoolFailure()
      } else if (attempt === 'taskErr') {
        // worker 说这一局错、而一次性同 argv 却跑通 ⇒ **两路结论不一致**：这不是任务问题，
        // 是池这一路可疑（serve 与一次性在 argv / 环境上起了分歧——那正是池的收益会被静默
        // 抵消的形态）。照池的失败记，并把那个 worker 换掉。
        recyclePersistWorker(errWorker)
        notePoolFailure()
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

/** Buffer → BodyInit 的**零拷贝视图**：TS 的 `BodyInit` 只接受
 * `ArrayBufferView<ArrayBuffer>`，而 Node `Buffer` 的泛型是 `ArrayBufferLike`，
 * 直接传会 TS2345；`new Uint8Array(buf)` 虽能过检但会整包复制一次。 */
function bodyView(buf: Buffer): BodyInit {
  return new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.byteLength)
}

function jsonResponse(obj: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

/** 准入失败：**body/状态码逐字节不变**（协调器按 503 + Retry-After 判瞬断背压），
 *  只在真的排过队时留一行——池被压住的原因应该看得见。 */
function admissionBusy(waitedMs: number): Response {
  if (waitedMs >= 1000)
    console.log(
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
  key: string,
  buf: Buffer,
  /** 注入缝（单测）：缺省取 inflight 里的接单时刻。 */
  startedAtMs: number | undefined = inflight.get(key)?.startedAt,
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
  lruPut(key, buf)
  return buf
}

// ---------------- HTTP handler ----------------
/**
 * v3.6 异步模式的后台执行器：与同步流式路径共用 runGame/缓存/计数器，
 * 但不挂任何 HTTP 流——局完成（或失败）后结果落在 resultCache/failedTasks 里，
 * 由 trainer 轮询 /v1/result 取走。同 key 重复提交幂等（不重复 spawn）。
 */
// M1d：resultCache / inflight / failedTasks 的任务键。stageJsonHash 非空时并入
// 键尾（布局指纹，评审 R0-3）——改 grid 不改 stage id 不会静默复用旧局；无
// stageJson 时与历史键逐字节一致。
// export 供单测：键形状是跨端契约（提交端/轮询端/python 透传三处同配方），改键必改三处。
export function taskKey(
  iterId: string,
  mode: string,
  kind: string,
  stage: number,
  seed: number,
  sjHash = '',
  courseFp = '',
  // R2 事件 rung：决策粒度变了 ⇒ 同一种子也是不同的局。仅激活时进键
  // （无条件进键会让一切既有键漂移，老缓存/老轮询对不上）。
  // export 供单测钉住键形状（与 common.distribution.fetch_task 的透传 + 轮询端配方一致）。
  de = '',
  // 决策周期 K（plan/k5-rhythm.plan.md）：同一种子在不同 K 下是不同的局
  // （决策边界不同）⇒ 非默认值时并入 `:k<N>` 后缀。仅激活时进键（同上）。
  dk = '',
  // v6 BC 标签来源（argmax/sampled）：同一 iterId 下两种标签是不同语料，
  // 仅非空时进 `:lm<mode>` 后缀（legacy 键逐字节不变）。
  lm = '',
  // 评估/部署链推理规则（顶钢空枪门）：同一 (stage, seed) 在开/关两态是不同局，
  // 仅激活时进 `:skipSteelShots` 后缀（老键逐字节不变）。
  sso = '',
  // 拆砖免绕路：同 (stage, seed) 开/关是不同局，仅激活时进 `:breakBricks` 后缀。
  bbo = '',
  // B8 通用废射门：同 (stage, seed) 开/关是不同局，仅激活时进 `:suppressUselessFire`。
  suf = '',
  // B10 预测门：同 (stage, seed) 开/关是不同局，仅激活时进 `:suppressLeadMissFire`。
  slm = '',
  // Hybrid opening：bare / hybrid 是不同局，仅激活时进 `:hybridOpen`。
  oc = '',
  // replay 语料（plan/replay-corpus.plan.md P2）：同 (stage,seed) 的 full/replay 是不同
  // 产物，仅 replay 时进 `:cfr` 后缀（full 键逐字节不变）。
  cf = '',
  // intent target 规则：defense 与 nearest 是不同局，仅激活时进 `:tmdefense`
  // （旧键逐字节不变；Python `common.task_key` 同配方）。
  tm = '',
  // P′-4c 集群 rollout：同一低层头配不同冻结 option 策略是不同局，仅非空时进
  // `:ow<16>`（键尾最后一段；Python `common.task_key` 同配方）。
  ow = '',
  // P′-4c α 扫描（2026-12-02）：同一 (stage, seed) 在不同 α 下是**不同的局**
  // （μ 不同 ⇒ 行为不同）⇒ 仅非默认（非空）时进 `:oa<α>`。不加这段的后果：
  // 节点 resultCache 会把 α=0.25 的行当成 α=1.0 的行返回，扫描结论整体失真。
  oa = '',
  // option 承诺时长（2026-12-03）：同一 (stage, seed) 在 30/120/240 拍承诺下是**不同的局**
  // ⇒ 仅非空时进 `:rp<n>`（键尾最后一段；Python `common.task_key` 同配方）。
  // 不加这段的后果：节点 resultCache 会把 120 拍承诺的行当成 30 拍的行返回。
  rp = '',
): string {
  let base: string
  if (sjHash && courseFp)
    base = `${iterId}:${mode}:${kind}:${stage}:${seed}:${sjHash}:${courseFp.slice(0, 16)}`
  else if (sjHash) base = `${iterId}:${mode}:${kind}:${stage}:${seed}:${sjHash}`
  else if (courseFp) base = `${iterId}:${mode}:${kind}:${stage}:${seed}:c${courseFp.slice(0, 16)}`
  else base = `${iterId}:${mode}:${kind}:${stage}:${seed}`
  return `${base}${de ? ':de1' : ''}${dk ? `:k${dk}` : ''}${lm ? `:lm${lm}` : ''}${sso ? ':skipSteelShots' : ''}${bbo ? ':breakBricks' : ''}${suf ? ':suppressUselessFire' : ''}${slm ? ':suppressLeadMissFire' : ''}${oc ? ':hybridOpen' : ''}${cf ? ':cfr' : ''}${tm ? `:tm${tm}` : ''}${ow ? `:ow${ow.slice(0, 16)}` : ''}${oa ? `:oa${oa}` : ''}${rp ? `:rp${rp}` : ''}`
}

function beginTask(
  key: string,
  iterId: string,
  stage: number,
  seed: number,
  maxTicks: number,
  difficulty: string,
  mode: string,
  kind = 'rollout',
  policy = 'nn',
  replan = 0,
  heartbeat = 240,
  goalCoarse = false,
  dodge = '',
  wver = '',
  stageJson = '',
  livesOverride = '',
  playerLevel = '',
  courseFp = '',
  wins = '1',
  nearMiss = '3',
  // v5 多课程：本局权重该从哪门课的桶里取（空串 = 旧单课程桶）。
  course = '',
  // R2 事件 rung：`?decisionEvents=1` 时本局走事件门（均匀 K ∪ threat-ONSET + Δt≥3）；
  // 缺席/false = 均匀 K 老行为（旧训练侧不传 ⇒ 行为与改造前一致）。
  decisionEvents = false,
  // 决策周期 K：`?decisionK=<n>` 时本局按该 K 跑；缺席/10 = 导出器缺省（同上）。
  decisionK: number = DEFAULT_DECISION_K,
  // 评估/部署链推理规则：`?skipSteelOnlyShots=1` 时评估局抑制顶钢空枪。
  skipSteelOnlyShots = false,
  // 评估/部署链推理规则：`?breakBricksOnPath=1` 时评估局拆掉挡路的砖。
  breakBricksOnPath = false,
  // 评估/部署链推理规则：`?suppressUselessFire=1` 时抑制静态车道空枪。
  suppressUselessFire = false,
  // 评估/部署链推理规则：`?suppressLeadMissFire=1` 时抑制预测空枪。
  suppressLeadMissFire = false,
  // Hybrid opening：`?openingConnect=1` 时 eval/rollout 都拼 `--opening-connect`。
  openingConnect = false,
  // v6 BC 标签来源（argmax/sampled）；legacy bc/rollout 忽略。
  labelMode: string = 'argmax',
  // P2：`replay` = 导出器逐局录 replay、不产 obs/scalars/extra（per-tick 与 intent 均支持）。
  corpusFmt: 'full' | 'replay' = 'full',
  // intent target 规则（仅 defense 拼 flag；空串 = nearest 旧行为）。
  targetMode = '',
  // P′-4c 集群 rollout：第二层（冻结 option 策略）的桶；null = 单层任务。
  optionLayer: OptionLayer | null = null,
  // P′-4c α 扫描（2026-12-02）：透传给 runGame 的 eval-gate 混合系数（缺省 0.5）。
  optionAlpha = 0.5,
): void {
  const task = newInflightTask(stage, seed)
  inflight.set(key, task)
  // 每局 beginTask/done/finally 不打日志：多 worker RL 采样下会刷爆 tmp/sampler-agent.log。
  // 进度看 /v1/status（gamesDoneTotal/inflight）；失败走 task FAILED。
  runGame(
    stage,
    seed,
    maxTicks,
    difficulty,
    mode,
    kind,
    policy,
    replan,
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
    task.signal,
    task.startedAt,
    targetMode,
    optionLayer,
    optionAlpha,
  )
    .then((buf) => {
      serveResult(key, buf)
      gamesDoneTotal++
      gamesDoneByIter.set(iterId, (gamesDoneByIter.get(iterId) ?? 0) + 1)
      noteTaskOutput(mode, iterId, true)
    })
    .catch((e: unknown) => {
      if (task.signal.aborted) return
      const msg = e instanceof Error ? e.message : String(e)
      noteTaskOutput(mode, iterId, false)
      // 600：摘要已把错误类型行排在最前（summarizeChildFailure），留足余量让
      // 栈顶帧也进得来（原 300 会在长源码帧上切掉诊断本体）。
      failedTasks.set(key, msg.slice(0, 600))
      lastError = `${new Date().toISOString()} s${stage}/seed${seed}: ${msg}`
      console.error(
        `[sampler-agent] task FAILED key=${key} stage=${stage} seed=${seed} ` +
          `msg=${msg} failedTasks.size=${failedTasks.size}`,
      )
    })
    .finally(() => {
      admission.release()
      inflight.delete(key)
    })
}

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url)
  // 节点池监控页（③）：公开只读、无密钥渲染；仅主控机（配置含 nodes）有内容。
  if (req.method === 'GET' && (url.pathname === '/pool' || url.pathname === '/pool/')) {
    const pool = await loadPoolPage()
    if (!pool || !poolNodes())
      return new Response('pool page disabled (no nodes in rl-config.json)', { status: 404 })
    return new Response(await renderPoolPageLocal(), {
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    })
  }
  const auth = req.headers.get('authorization') ?? ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  if (!token || !safeEqual(token, authKey())) return jsonResponse({ error: 'unauthorized' }, 401)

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

  // kept 短路径探针（2026-09-19）：只查内存桶，不读 body。trainer 命中后跳过 POST。
  if (req.method === 'GET' && url.pathname === '/v1/weights/cached') {
    const claimedSha = req.headers.get('x-weights-sha256') ?? ''
    const kind = req.headers.get('x-kind') ?? 'rollout'
    if (!claimedSha) return jsonResponse({ error: 'missing x-weights-sha256' }, 400)
    // 磁盘回查（2026-09-19）：agent 重启后内存桶空、文件仍在盘上——探针若答 false，客户端
    // 就会重传一份盘上已有的权重。weightsOf 命中即顺便回填桶（后续任务零额外开销）。
    const cached =
      // 探针头不带 course（旧 trainer 也不带）⇒ weightsOf 的第三跳「任意同 kind 桶」兜底：
      // sha 内容寻址，命中哪门课的桶都是同一份字节。weightsOf 命中即顺便回填桶。
      weightsOf(kind, claimedSha) !== null
    return jsonResponse({ ok: true, cached, kind }, 200)
  }

  if (req.method === 'POST' && url.pathname === '/v1/weights') {
    const declared = req.headers.get('content-length') ?? '0'
    if (parseInt(declared, 10) > 64 * 1024 * 1024)
      return jsonResponse({ error: 'payload too large' }, 413)
    const claimedSha = req.headers.get('x-weights-sha256') ?? ''
    const iterId = req.headers.get('x-iter-id') ?? ''
    if (!claimedSha || !iterId)
      return jsonResponse({ error: 'missing x-weights-sha256/x-iter-id' }, 400)
    const raw = Buffer.from(await req.arrayBuffer())
    let weightsBytes: Buffer
    try {
      weightsBytes = gunzipSync(raw)
    } catch {
      return jsonResponse({ error: 'body is not valid gzip' }, 400)
    }
    const actualSha = new Bun.CryptoHasher('sha256').update(weightsBytes).digest('hex')
    if (actualSha !== claimedSha) {
      rejectedCount++
      return jsonResponse({ error: `sha mismatch: header=${claimedSha} actual=${actualSha}` }, 400)
    }
    // v3.7 kind 分桶（'intent' 供 intent-exec 评估）；v5（2026-09-18）**再按课程分桶**：
    // 缺 X-Course 的旧训练侧照旧落「空课程桶」（升级期两向兼容，见 weight-buckets.ts）。
    const kind = req.headers.get('x-kind') ?? 'rollout'
    const course = req.headers.get('x-course') ?? ''
    // 这里**不再**有「按 x-kind 补位换腿」（2026-09-28 同质化删掉）：池里的 worker 都能跑任意
    // mode，收到哪个 kind 都无需重铺——预告这一波要什么已不再影响池的形状。
    const bkey = bucketKey(course, kind)
    let bucket = weightsByBucket.get(bkey)
    if (!bucket) {
      bucket = new Map()
      weightsByBucket.set(bkey, bucket)
    }
    if (bucket.has(actualSha)) return jsonResponse({ ok: true, cache: 'kept', course }, 204)
    // 多桶（v4.1）：新 sha 追加进该 kind 的桶组。结果缓存按 iterId 天然分命名空间
    //（不同训练流互不可见），整池清除会把其它训练流在飞结果顶掉——不再全清。
    const wfile = path.join(WORK_DIR, weightFileBase(kind, actualSha))
    fs.writeFileSync(wfile, weightsBytes)
    bucket.set(actualSha, { sha: actualSha, iterId, file: wfile })
    // 该 kind 桶数超限 → 驱逐最旧（与磁盘回查共用，见 evictWeightBucket）
    evictWeightBucket(bucket)
    sweepWorkdir()
    console.log(
      `[sampler-agent] weights[course=${course || '-'} kind=${kind}] ` +
        `switched -> ${actualSha.slice(0, 12)}… (buckets=${bucket.size})`,
    )
    // 状态变更触发（清场）：带 JSON body，返回 200（204 不应带 body，HTTP 语义）
    return jsonResponse({ ok: true, cache: 'purged', course, bucket: bucket.size }, 200)
  }

  // ---- 权重预检（2026-09-18 多课程）：“你有这个 sha 吗” ----
  // 为什么要它：POST 是「先收完整个体才知道已缓存」（返回 kept 时那 ~0.5MB 已经传完了）。
  // 多课程并行时每个评估轮的每节点都重传同一份权重，白传量按「课程数 × 节点数」放大。
  // 命中就根本不上传。语义与 `worker_server` 的 `/code-sha`、`/blob-sha` 同族。
  // 查询失败/未知一律 `cached:false`（保守上传）——少传一次是省流量，错判不传是 409 停活。
  if (req.method === 'GET' && url.pathname === '/v1/weights') {
    const sha = url.searchParams.get('sha') ?? ''
    const kind = url.searchParams.get('kind') ?? 'rollout'
    const course = url.searchParams.get('course') ?? ''
    return jsonResponse({
      sha,
      kind,
      course,
      cached: Boolean(sha) && weightsOf(kind, sha, course) !== null,
    })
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
    if (updating) return jsonResponse({ error: 'update already in progress' }, 409)
    updating = true
    try {
      const r = runGitPull(branch)
      // F2（2026-09-19 审计）：pull **不作废** codeHash/gitShort memo。本进程执行的代码没有
      // 变，/v1/ping 必须继续报那份代码的 hash——否则刚 pull 的节点会以「新 hash」通过
      // codeHash 门、静默跑旧代码（旧实现正是如此：门被反向绕过）。盘上新代码只在**重启**
      // 后生效（POST /v1/restart，可带 pullBranch），故这里只响亮提示。
      applyPullResult(r)
      return jsonResponse({ ok: true, ...r }, 200)
    } catch (e) {
      return jsonResponse(
        { error: `pull failed: ${e instanceof Error ? e.message : String(e)}` },
        500,
      )
    } finally {
      updating = false
    }
  }

  // ---- 运维控制（v3.7）：重启 agent（应用最新代码；可选先 pull） ----
  if (req.method === 'POST' && url.pathname === '/v1/restart') {
    // 防循环护栏（2026-09-01）：本代进程启动 grace 窗口内的重启请求是「协调器重扫
    // 回声」（它尚未观察到本代新 codeHash）——拒绝 409，协调器下轮 rescan 再试
    //（request_upgrade 对非 200/202 记为失败、不写去重状态，故稍后必然重试）。
    if (!shouldAcceptRestart(Date.now(), startedAt)) {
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
    if (restartPending) {
      return jsonResponse(
        { ok: true, restarting: true, dedup: true, pullBranch: pullBranch ?? null },
        200,
      )
    }
    restartPending = true
    try {
      if (pullBranch) {
        const r = runGitPull(pullBranch)
        if (r.changed)
          console.log(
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
          activeServer?.stop(true)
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
            console.log(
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
            env: { ...process.env, [HANDOFF_ENV]: '1', [HANDOFF_BOOTID_ENV]: BOOT_ID },
          })
          child.unref()
          pendingChildPid = child.pid ?? null
          // pidfile：彻底停止服务时 kill 这个 PID（detached 子进程不随父进程退出，
          // 手动 kill 父进程后它会接管端口——2026-08-30 运维教训）。
          try {
            fs.writeFileSync(path.join(WORK_DIR, 'agent.pid'), String(process.pid))
            fs.writeFileSync(path.join(WORK_DIR, 'agent-child.pid'), String(child.pid ?? -1))
          } catch {
            /* best effort */
          }
          console.log(
            `[sampler-agent] restart: parent pid ${process.pid} -> child pid ${child.pid} ` +
              `(彻底停止请 kill ${child.pid}，或 kill \`cat ${path.join(WORK_DIR, 'agent-child.pid')}\`)`,
          )
        } catch (e) {
          console.error(
            `[sampler-agent] restart spawn failed: ${e instanceof Error ? e.message : String(e)}`,
          )
          restartPending = false // 不退出，保持旧实例存活
          writeInstanceLock() // 父仍在服务 ⇒ 把锁写回（§3.2）
          return
        }
        // 长驻 worker 池是靠 stdin EOF 自灭的（export-rl-rollout.ts: stdin `end` → exit），
        // 但**忙** worker 要跑完当前那局才回到事件循环 ⇒ 重启后它会顶着旧代码继续算一段、
        // 并把没人消费的 game-* 目录留在盘上。这里显式收池：重启语义 = 旧代码立即退场。
        killPersistPool()
        setTimeout(() => {
          console.log(`[sampler-agent] restarting (exit)`)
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
    if (updating)
      return jsonResponse({ error: 'agent updating (git pull in progress)', retryAfter: 30 }, 503)
    const iterId = url.searchParams.get('iterId') ?? ''
    const wver = url.searchParams.get('wver') ?? ''
    const stage = parseInt(url.searchParams.get('stage') ?? '', 10)
    const seed = parseInt(url.searchParams.get('seed') ?? '', 10)
    const maxTicks = parseInt(url.searchParams.get('maxTicks') ?? '', 10)
    const difficulty = url.searchParams.get('difficulty') ?? 'hard'
    // mode=eval → 干净评估局（贪心、无 shards）；缺省 rollout。旧 trainer 不发此参数。
    const mode = url.searchParams.get('mode') ?? 'rollout'
    const isEvalGate = mode === 'eval-gate'
    const isBcV6 = mode === 'bc-v6'
    // v6 标签来源：argmax=教师最优动作，sampled=策略采样。只在 v6 校验；legacy
    // bc/rollout 不传 labelMode（空串不漂移历史 taskKey）。
    const labelMode = url.searchParams.get('labelMode') ?? (isBcV6 ? 'argmax' : '')
    // greedy = RL rollout 按 argmax 采（所有节点通用）；argmax/sampled 仅 BC v6 标签。
    // 旧 agent 不认识 greedy ⇒ 训练侧凭 greedyRolloutSupport 能力位 fail-closed。
    if (labelMode && !['argmax', 'sampled', 'greedy'].includes(labelMode))
      return jsonResponse({ error: `labelMode invalid: ${labelMode}` }, 400)
    if (isBcV6 && labelMode !== 'argmax' && labelMode !== 'sampled')
      return jsonResponse({ error: `labelMode invalid for bc-v6: ${labelMode}` }, 400)
    if (
      !iterId ||
      !wver ||
      !Number.isInteger(stage) ||
      !Number.isInteger(seed) ||
      !Number.isInteger(maxTicks)
    )
      return jsonResponse({ error: 'missing/invalid query params' }, 400)
    // v3.7 kind 分桶 + policy 透传（mode=eval 支持 intent-exec）。
    const kind = url.searchParams.get('kind') ?? 'rollout'
    const policy = url.searchParams.get('policy') ?? 'nn'
    // M8：意图 rollout 的 replan cadence（export-intent-rollout --replan；缺省 0=不传）。
    const replan = parseInt(url.searchParams.get('replan') ?? '0', 10)
    // option 承诺时长（2026-12-03）：eval 侧专用（`--replan-ticks`，只对 hier-option）。
    // 与 rollout 的 `replan` 分开解析：两者进不同导出器，混成一个键会让 taskKey
    // 把「eval 120 拍」与「rollout 120 拍」当同一局缓存。
    const replanTicks = parseInt(url.searchParams.get('replanTicks') ?? '0', 10)
    if (replanTicks < 0 || replanTicks > 3600)
      return jsonResponse({ error: `replanTicks invalid: ${replanTicks}` }, 400)
    // BC 语料任务（2026-09-13 legacy / 2026-11-05 v6）：
    // - mode=bc：God-AI 教师自对弈，无权重语义；
    // - mode=bc-v6：策略权重（wver=label_policy sha）+ labelMode 决定 argmax/sampled。
    const isBcLegacy = mode === 'bc'
    const wins = url.searchParams.get('wins') ?? '1'
    const nearMissTimes = url.searchParams.get('nearMissTimes') ?? '3'
    // v5 多课程：课程名从任务 URL 来（训练侧按课程下发），权重按 (course, kind) 取桶。
    // 缺省空串 = 旧单课程桶（旧训练侧不传 → 行为与改造前一致）。
    const course = url.searchParams.get('course') ?? ''
    // P′-4c 集群 rollout：第二层（冻结 option 策略）按 (course, optionKind) 取桶。
    // fail-closed：kind=option-low 缺 optionWver 直接 400（绝不单层静默跑）。
    const optionWver = url.searchParams.get('optionWver') ?? ''
    const optionKind = url.searchParams.get('optionKind') ?? 'option'
    // P′-4c α 扫描（2026-12-02）：`?optionAlpha=0.25` ⇒ 节点 argv `--alpha 0.25`。
    // 缺省 0.5 = 历史口径；非法值 400（不静默夹紧——夹紧会把扫描点错位成别的一档）。
    const optionAlphaRaw = url.searchParams.get('optionAlpha')
    const optionAlpha = optionAlphaRaw === null ? 0.5 : Number(optionAlphaRaw)
    if (isEvalGate && !(Number.isFinite(optionAlpha) && optionAlpha >= 0 && optionAlpha <= 1))
      return jsonResponse({ error: `optionAlpha invalid: ${optionAlphaRaw}` }, 400)
    if (isEvalGate && kind !== 'eval')
      return jsonResponse({ error: 'eval-gate requires kind=eval' }, 400)
    if ((kind === 'option-low' || isEvalGate) && !optionWver)
      return jsonResponse({ error: `${mode} requires optionWver` }, 400)
    if (isEvalGate && optionKind !== 'option')
      return jsonResponse({ error: 'eval-gate requires optionKind=option' }, 400)
    if (kind === 'option-low' && !optionKind)
      return jsonResponse({ error: 'option-low requires optionKind' }, 400)
    const ws = isBcLegacy ? null : weightsOf(kind, wver, course)
    if (!ws && !isBcLegacy) return jsonResponse({ error: 'wver not cached here' }, 409)
    if ((kind === 'option-low' || isEvalGate) && !weightsOf(optionKind, optionWver, course))
      return jsonResponse(
        {
          error: `option weights not cached here (kind=${optionKind} wver=${optionWver.slice(0, 12)}…)`,
        },
        409,
      )
    // M1d：课程自定义关参数（仅 per-tick rollout 消费；eval/其它 kind 忽略）。
    const stageJson = url.searchParams.get('stageJson') ?? ''
    const livesOverride = url.searchParams.get('livesOverride') ?? ''
    const playerLevel = url.searchParams.get('playerLevel') ?? ''
    // D14：语料血缘 course_fp（课程文件 sha256，进 shard manifest + 缓存键）
    const courseFp = url.searchParams.get('courseFp') ?? ''
    // R2 事件 rung：`?decisionEvents=1` 时本局走事件门；缺席 = 老行为（旧训练侧不传）。
    const decisionEvents = url.searchParams.get('decisionEvents') === '1'
    // 决策周期 K（plan/k5-rhythm.plan.md）：`?decisionK=<n>` 时本局按该 K 跑；
    // 缺席 = 导出器缺省 10（旧训练侧不传 → 行为与改造前一致）。值非法 = 响亮 400
    // （绝不静默回退成 K=10——那正是本通道要防的混批）。
    const dkRaw = url.searchParams.get('decisionK')
    const decisionK = dkRaw === null ? DEFAULT_DECISION_K : Number.parseInt(dkRaw, 10)
    if (!Number.isInteger(decisionK) || decisionK < 1)
      return jsonResponse({ error: `decisionK invalid: ${dkRaw}` }, 400)
    // 评估/部署链推理规则：`?skipSteelOnlyShots=1` 时评估局抑制顶钢空枪；
    // 缺席 = 老行为（训练 rollout 不发该参数）。
    const skipSteelOnlyShots = url.searchParams.get('skipSteelOnlyShots') === '1'
    // 拆砖免绕路：`?breakBricksOnPath=1`；缺席 = 老行为。
    const breakBricksOnPath = url.searchParams.get('breakBricksOnPath') === '1'
    // B8/B10（同机制，互斥）：`?suppressUselessFire=1` / `?suppressLeadMissFire=1`。
    const suppressUselessFire = url.searchParams.get('suppressUselessFire') === '1'
    const suppressLeadMissFire = url.searchParams.get('suppressLeadMissFire') === '1'
    // Hybrid opening：评估/rollout 共用（缺省 = 老行为）。
    const openingConnect = url.searchParams.get('openingConnect') === '1'
    // intent target 规则（2026-11-29）：只对 intent rollout 生效；值非法/用错 kind
    // 一律 400（旧 agent 会静默跑 nearest，正是本通道要防的假实验）。
    const tmRaw = url.searchParams.get('targetMode')
    if (tmRaw !== null && tmRaw !== 'defense')
      return jsonResponse({ error: `targetMode invalid: ${tmRaw}` }, 400)
    const targetMode = tmRaw === 'defense' ? 'defense' : ''
    if (
      targetMode &&
      !(
        (mode !== 'eval' && (kind === 'intent' || kind === 'option-low')) ||
        (mode === 'eval' && policy === 'hier-option')
      )
    )
      return jsonResponse(
        {
          error:
            'targetMode=defense 只支持 mode=rollout & kind=intent|option-low（或 mode=eval & policy=hier-option）',
        },
        400,
      )
    // P2（plan/replay-corpus.plan.md）：`?corpusFmt=replay` 让 rollout 只产 replay+标签。
    // 值非法 = 400；eval/BC/goal 强制 full（请求 replay 直接拒，不静默降级）。
    // ★ 2026-11-30：intent **不再在拒收名单里**——Python 侧 `_resolve_corpus_fmt` 已按
    // plan/intent-replay-corpus.plan.md D5 放开，而这条闸漏改，导致控制台全局档切 replay
    // 时每一局 intent rollout 都 400、节点三连败熔断、整轮退回单机单飞
    // （hier-option-5.it209：140 局本地串行 197.9s，线上 26 槽闲置）。
    // 判据 = 导出器真的支持：`export-intent-rollout.ts` 认 `--corpus-fmt`，
    // `common/shard.py::intent_replay_shard_files()` 是 Python 侧的清单对账。
    const cfRaw = url.searchParams.get('corpusFmt')
    if (cfRaw !== null && cfRaw !== 'full' && cfRaw !== 'replay')
      return jsonResponse({ error: `corpusFmt invalid: ${cfRaw}` }, 400)
    const corpusFmt: 'full' | 'replay' = cfRaw === 'replay' ? 'replay' : 'full'
    if (
      corpusFmt === 'replay' &&
      (mode === 'eval' || isEvalGate || mode === 'bc' || mode === 'bc-v6' || kind === 'goal')
    )
      return jsonResponse(
        { error: 'corpusFmt=replay 只支持 RL rollout（eval/BC/goal 强制 full）' },
        400,
      )
    if (suppressUselessFire && suppressLeadMissFire)
      return jsonResponse(
        { error: 'suppressUselessFire 与 suppressLeadMissFire 同机制，不得同时开启' },
        400,
      )
    if (stageJson && (stageJson.length > 16384 || !jsonParseSafe(stageJson)))
      return jsonResponse({ error: 'stageJson invalid/oversized' }, 400)
    if (mode === 'eval' && policy === 'intent-exec' && !latestWeightsOfKind('intent'))
      return jsonResponse(
        { error: 'intent weights not cached (POST /v1/weights x-kind=intent)' },
        409,
      )
    if (mode === 'eval' && policy === 'goal' && !latestWeightsOfKind('goal'))
      return jsonResponse({ error: 'goal weights not cached (POST /v1/weights x-kind=goal)' }, 409)
    const free = diskFreeMB()
    // 地板缺省冻结 2048（plan/self-node-disk-alert §4.1），可被 CFG/CLI 覆盖（P3）；
    // 判据住纯函数（守门用例吃它）。
    if (decideTaskAdmission(free, diskFloorMb) === 'low-disk')
      return jsonResponse({ error: `low disk: ${free}MB` }, 503)
    // key 含 mode+kind：避免同 iterId 下 eval 与 rollout 同 (stage,seed) 撞缓存。
    // M1d：stageJson 布局指纹进键（python 端算同一 sha256[:16]，见 common.distribution）。
    const sjHash = stageJson
      ? new Bun.CryptoHasher('sha256').update(stageJson).digest('hex').slice(0, 16)
      : ''
    const key = taskKey(
      iterId,
      mode,
      kind,
      stage,
      seed,
      sjHash,
      courseFp,
      decisionEvents ? 'de1' : '',
      decisionK !== DEFAULT_DECISION_K ? String(decisionK) : '',
      labelMode,
      skipSteelOnlyShots ? '1' : '',
      breakBricksOnPath ? '1' : '',
      suppressUselessFire ? '1' : '',
      suppressLeadMissFire ? '1' : '',
      openingConnect ? '1' : '',
      corpusFmt === 'replay' ? 'replay' : '',
      targetMode,
      optionWver,
      optionAlphaRaw ?? '',
      replanTicks > 0 ? String(replanTicks) : '',
    )
    const cached = resultCache.get(key)
    if (cached) {
      cacheHits++
      // LRU touch
      resultCache.delete(key)
      resultCache.set(key, cached)
      return new Response(bodyView(cached.buf), {
        headers: { 'Content-Type': 'application/octet-stream' },
      })
    }

    // v3.6 异步模式（plan/distributed-rollout.md §4.2）：带 x-async:1 的提交立即返回
    // 202+token，游戏后台执行，trainer 轮询 /v1/result 取包。同 key 在跑 → 幂等回同一
    // token（不重复 spawn）；旧 trainer 不发此头，走下方同步流式路径，行为不变。
    if (req.headers.get('x-async') === '1') {
      if (inflight.has(key)) return jsonResponse({ status: 'running', token: key }, 202)
      const noticed = await admit(req.signal)
      if (noticed) return noticed
      // 排队期间同键可能已经被别的人开跑（`await` 打开了窗口，旧实现没有）：
      // 幂等回 running 并**归还槽位**（否则这条重复请求白占一个池槽到收工）。
      if (inflight.has(key)) {
        admission.release()
        return jsonResponse({ status: 'running', token: key }, 202)
      }
      beginTask(
        key,
        iterId,
        stage,
        seed,
        maxTicks,
        difficulty,
        mode,
        kind,
        policy,
        // 承诺 cadence：eval 用 replanTicks（--replan-ticks），rollout 用 replan
        // （--replan）。mode 互斥 ⇒ 合并成一个槽不产生歧义。
        mode === 'eval' ? replanTicks || replan : replan,
        parseInt(url.searchParams.get('heartbeat') ?? '240', 10),
        url.searchParams.get('goalCoarse') === '1',
        url.searchParams.get('dodge') ?? '',
        wver,
        stageJson,
        livesOverride,
        playerLevel,
        courseFp,
        wins,
        nearMissTimes,
        course, // v5 多课程：异步路径同规（取 (course,kind) 桶）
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
        optionWver ? { kind: optionKind, wver: optionWver } : null,
        optionAlpha,
      )
      return jsonResponse({ status: 'accepted', token: key }, 202)
    }

    const noticed = await admit(req.signal)
    if (noticed) return noticed
    const task = newInflightTask(stage, seed)
    inflight.set(key, task)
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
        runGame(
          stage,
          seed,
          maxTicks,
          difficulty,
          mode,
          kind,
          policy,
          // 承诺 cadence：eval 用 replanTicks（--replan-ticks），rollout 用 replan。
          mode === 'eval' ? replanTicks || replan : replan,
          parseInt(url.searchParams.get('heartbeat') ?? '240', 10),
          url.searchParams.get('goalCoarse') === '1',
          url.searchParams.get('dodge') ?? '',
          wver,
          stageJson,
          livesOverride,
          playerLevel,
          courseFp,
          wins,
          nearMissTimes,
          course, // v5 多课程：同步流式路径同规（取 (course,kind) 桶）
          decisionEvents,
          decisionK,
          skipSteelOnlyShots,
          breakBricksOnPath,
          suppressUselessFire,
          suppressLeadMissFire,
          openingConnect,
          labelMode,
          corpusFmt,
          task.signal,
          task.startedAt,
          targetMode,
          optionWver ? { kind: optionKind, wver: optionWver } : null,
          optionAlpha,
        )
          .then((buf) => {
            if (hb) clearInterval(hb)
            // 唯一出口（2026-09-21 修；2026-11-14 起不再盖章，只保证缓存 == 对外）：
            // 此前存盖章副本、发原件，客户端拿到的 elapsedSec 漏掉子进程冷启动
            // （a95 实测 0.7s vs 真值 3.2s）。
            const served = serveResult(key, buf)
            gamesDoneTotal++
            gamesDoneByIter.set(iterId, (gamesDoneByIter.get(iterId) ?? 0) + 1)
            noteTaskOutput(mode, iterId, true)
            try {
              // Buffer 本身就是 Uint8Array：不需再 `new Uint8Array(buf)` 全量复制一遍。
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
            noteTaskOutput(mode, iterId, false)
            lastError = `${new Date().toISOString()} s${stage}/seed${seed}: ${e instanceof Error ? e.message : String(e)}`
            console.error(`[sampler-agent] task failed: ${lastError}`)
            controller.error(e instanceof Error ? e : new Error(String(e)))
          })
          .finally(() => {
            admission.release()
            inflight.delete(key)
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
    const iterId = url.searchParams.get('iterId') ?? ''
    const stage = parseInt(url.searchParams.get('stage') ?? '', 10)
    const seed = parseInt(url.searchParams.get('seed') ?? '', 10)
    if (!iterId || !Number.isInteger(stage) || !Number.isInteger(seed))
      return jsonResponse({ error: 'missing/invalid query params' }, 400)
    // v3.7：与提交端同 key 配方（mode+kind 避免 eval/rollout 同局撞缓存）。
    const mode = url.searchParams.get('mode') ?? 'rollout'
    const kind = url.searchParams.get('kind') ?? 'rollout'
    // stageJsonHash：与提交端 taskKey 配方一致（M1d 布局指纹）
    // courseFp（D14）：2026-09-05 修复——此前缺漏导致轮询 key ≠ 提交 key，
    // 有 courseFp 时 taskKey 格式不同（多 c${fp} 前缀），轮询永远找不到任务。
    const sjHash = url.searchParams.get('stageJsonHash') ?? ''
    const courseFp = url.searchParams.get('courseFp') ?? ''
    // R2：轮询端同提交端配方（含决策事件后缀，否则异步任务永远找不到）。
    // 决策周期 K 同规（plan/k5-rhythm.plan.md）：`decisionK` 解码为与提交端相同的
    // 规范串（`String(parseInt)`），后缀与提交端逐字节一致。
    const dkPoll = Number.parseInt(url.searchParams.get('decisionK') ?? '', 10)
    // v6 BC 标签来源：与提交端同配方（空串 = legacy 键不变）。
    const lmPoll = url.searchParams.get('labelMode') ?? ''
    // 评估/部署链推理规则：与提交端同配方（缺席 = 老键不变）。
    const ssoPoll = url.searchParams.get('skipSteelOnlyShots') === '1' ? '1' : ''
    // 拆砖免绕路：与提交端同配方。
    const bboPoll = url.searchParams.get('breakBricksOnPath') === '1' ? '1' : ''
    // B8/B10：与提交端同配方（缺席 = 老键不变）。
    const sufPoll = url.searchParams.get('suppressUselessFire') === '1' ? '1' : ''
    const slmPoll = url.searchParams.get('suppressLeadMissFire') === '1' ? '1' : ''
    const ocPoll = url.searchParams.get('openingConnect') === '1' ? '1' : ''
    // P2：replay 语料键后缀（与提交端同配方；缺席 = 老键不变）。
    const cfPoll = url.searchParams.get('corpusFmt') === 'replay' ? 'replay' : ''
    // intent target 规则：与提交端同配方（缺席 = 老键不变）。
    const tmPoll = url.searchParams.get('targetMode') === 'defense' ? 'defense' : ''
    // P′-4c 集群 gate：第二层权重 sha 同样进键（提交端 :ow 后缀；漏读 = async 必 404）。
    const owPoll = url.searchParams.get('optionWver') ?? ''
    // α 扫描键后缀（与提交端同配方）：漏读的后果是 α=0.25 的异步轮询去取 α=1.0 的键
    // ⇒ 必 404（然后重试成缺失行），不会静默串味，但仍然白跑。
    const oaPoll = url.searchParams.get('optionAlpha') ?? ''
    // option 承诺时长键后缀（与提交端同配方）；漏读 = 异步轮询取错键 ⇒ 必 404。
    const rpPoll = url.searchParams.get('replanTicks') ?? ''
    const key = taskKey(
      iterId,
      mode,
      kind,
      stage,
      seed,
      sjHash,
      courseFp,
      url.searchParams.get('decisionEvents') === '1' ? 'de1' : '',
      Number.isInteger(dkPoll) && dkPoll !== DEFAULT_DECISION_K ? String(dkPoll) : '',
      lmPoll,
      ssoPoll,
      bboPoll,
      sufPoll,
      slmPoll,
      ocPoll,
      cfPoll,
      tmPoll,
      owPoll,
      oaPoll,
      rpPoll,
    )
    const cached = resultCache.get(key)
    if (cached) {
      // 与提交端（resultCache 命中那一处）对齐：轮询命中也算一次缓存命中。
      // 此前漏计 ⇒ 面板缓存命中率被系统性低估（trainer 轮询是主要取包路径）。
      cacheHits++
      resultCache.delete(key)
      resultCache.set(key, cached)
      return new Response(bodyView(cached.buf), {
        headers: { 'Content-Type': 'application/octet-stream' },
      })
    }
    const failed = failedTasks.get(key)
    if (failed !== undefined) {
      failedTasks.delete(key)
      return jsonResponse({ error: failed }, 500)
    }
    const running = inflight.get(key)
    if (running && !running.cancelled)
      return jsonResponse(
        { status: 'running', elapsedSec: +((Date.now() - running.startedAt) / 1000).toFixed(1) },
        202,
      )
    // 404 调试：D14 courseFp 类问题——轮询高峰不刷屏，30s 窗口内只打首条+汇总
    const nowMs = Date.now()
    if (nowMs - missLogWindowAt >= 30_000) {
      console.log(
        `[sampler-agent] /v1/result MISS key=${key} iterId=${iterId} ` +
          `stage=${stage} seed=${seed} mode=${mode} kind=${kind} ` +
          `sjHash=${sjHash} courseFp=${courseFp} ` +
          `resultCache.size=${resultCache.size} failedTasks.size=${failedTasks.size} inflight.size=${inflight.size}` +
          (missLogSuppressed > 0 ? ` suppressed=${missLogSuppressed}` : ''),
      )
      missLogWindowAt = nowMs
      missLogSuppressed = 0
    } else {
      missLogSuppressed++
    }
    return jsonResponse({ error: 'unknown task (expired/purged/restart)' }, 404)
  }

  if (req.method === 'GET' && url.pathname === '/v1/status') {
    return jsonResponse({
      nodeId: `bun-${process.pid}`,
      // 单实例观测（§3.4，加法）：pid/bootId 让「同一 node 两个代码版本」一眼可查；
      // instanceGuard = 本次起听的判定结论（fresh / handoff / took-over-stale）。
      pid: process.pid,
      bootId: BOOT_ID,
      instanceGuard,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      codeHash: memoizedCodeHash(),
      bunVersion: Bun.version,
      agentVersion: cachedGitShortHash(),
      cpus: CPUS,
      // §353：rollout 子进程实际运行时（bun=JSC 直跑 TS / node=V8 跑打包产物）
      rolloutEngine: rolloutRunner().engine,
      nodeVersion: rolloutRunner().node?.version ?? null,
      persist: persistEnabled,
      // 池可观测（2026-09-28）：预热/熔断排障——stopped=停补位中（暖 worker 仍在服务）
      persistPoolSize: persistPool.length,
      persistReady: persistPool.filter((w) => w.ready).length,
      persistFailStreak: persistBreaker.streak,
      persistStopped: persistBreaker.stopped,
      // 空闲回收（2026-10-04）：floor 是夹取后的实际保底，idleMs=0 表示关闭
      persistFloor: Math.min(poolFloor, workers),
      persistIdleMs: poolIdleMs,
      workers,
      // 准入排队（2026-11-01）：active = 已占槽、waiting = 池满时在排队的人数。
      admission: {
        active: admission.active(),
        waiting: admission.waiting(),
        ...admission.counters(),
      },
      gamesDoneTotal,
      gamesDoneByIter: Object.fromEntries(gamesDoneByIter),
      // 最近 30 分钟产出（2026-10-18 用户指令）：结构给程序读（dashboard / 断言），
      // `outputLine` 是**同一份数字**的人读行——云机侧（rollout_node）直接原样上屏，
      // 两侧逐字相同才好对账（格式只在这个文件里实现一次，别在 python 里再拼一遍）。
      output: currentOutputWindow(),
      outputLine: formatOutputLine(currentOutputWindow(), {
        inflight: inflight.size,
        total: gamesDoneTotal,
        failedRecent: failedTasks.size,
      }),
      inflight: [...inflight.entries()].map(([k, v]) => ({
        key: k,
        ...v,
        elapsedSec: +((Date.now() - v.startedAt) / 1000).toFixed(1),
      })),
      lastError,
      recentFailed: failedTasks.size,
      // 磁盘水位（plan/self-node-disk-alert）：五字段与 /v1/ping 同源同拍（diskReport() 单点）。
      ...diskReport(),
      cacheHits,
      cacheEvicted,
      rejectedCount,
      // 取消总数（2026-12-06）：上一版只自增不读（`/v1/status` 唯一计数器出口）。
      cancelledTotal,
      resultCache: { items: resultCache.size, bytes: cacheBytes },
    })
  }

  if (req.method === 'GET' && url.pathname === '/v1/ping') {
    return jsonResponse({
      ok: true,
      // 在飞局数（2026-11-01）：eval 腿按 `concurrency − 在飞` 让出槽位（§39）。
      // eval 的节点门要求 codeHash 一致 ⇒ 消费方一定跑这份代码，不需要回退分支。
      inflight: inflight.size,
      // 单实例观测（§3.4，加法）：pid/bootId/instanceGuard（旧消费方忽略未知字段）。
      pid: process.pid,
      bootId: BOOT_ID,
      instanceGuard,
      // 身份自证（2026-11-29，plan/dashboard-orphan-adoption §5.1）：控制台用它把「端口上这个
      // 进程」认成 self-node 并写回账本（接管），`entry` 让人一眼看出是谁在答。
      // `startedAt` = epoch ms（与 `/v1/status.uptimeSec` 同一基准），旧消费方忽略。
      startedAt,
      entry: 'sampler-agent',
      codeHash: memoizedCodeHash(),
      bunVersion: Bun.version,
      agentVersion: cachedGitShortHash(),
      cpus: CPUS,
      // 派工缺省（2026-11-14，plan/node-throughput-and-keepalive P1）：trainer 的派工槽位在
      // config 缺省时回落到这里（节点自报的池容量 = `--workers`）；旧消费方忽略未知字段。
      // 与 `/v1/status.workers` 同源（同一个模块变量），不是新事实。
      workers,
      // 准入排队（2026-11-15，加法）：与 `/v1/status.admission` 同源同值。训练侧把
      // `queueFull/timedOut` 的**累计增量**打进每轮日志（503 归因）；旧消费方忽略。
      admission: {
        active: admission.active(),
        waiting: admission.waiting(),
        ...admission.counters(),
      },
      // 节点门唯一指纹就是上面的 codeHash（rollout 与 eval 同一判据，唯一事实来源 =
      // codehash-files.txt）。2026-09-17 起不再报 engineEpoch：它是账本记录值，不是门。
      // §353：rollout 引擎与 node 版本（纯观测；调度口径不变）
      rolloutEngine: rolloutRunner().engine,
      nodeVersion: rolloutRunner().node?.version ?? null,
      // 能力声明：trainer 据此把节点纳入干净评估分发（旧 agent 无此字段 → 自动跳过）
      evalSupport: true,
      // M1d：课程自定义关（stageJson）支持位——不支持的节点绝不派 stageJson 任务
      stageJsonSupport: true,
      // R2 事件 rung 支持位：`/v1/task?decisionEvents=1`（均匀 K ∪ threat-ONSET + Δt≥3）。
      // 旧 agent 无此字段 ⇒ 训练侧不派事件任务（fail-closed，同 stageJsonSupport）。
      decisionEventsSupport: true,
      // 决策周期 K 支持位（plan/k5-rhythm.plan.md）：`/v1/task?decisionK=<n>`（≠10）。
      // 旧 agent 无此字段 ⇒ 训练侧不派 K≠10 任务（fail-closed：旧 agent 会静默按
      // K=10 跑，混批比不派更坏；同 decisionEventsSupport）。
      decisionKSupport: true,
      // intent target 规则支持位：`/v1/task?targetMode=defense` 拼 `--target-mode defense`。
      // 旧 agent 无此字段 ⇒ trainer fail-closed 不派 defense（否则节点静默跑 nearest）。
      targetModeSupport: true,
      // P′-4c 集群 rollout 能力位（2026-12-01）：`kind=option-low` 走两层权重 +
      // export-option-low-rollout.ts + BCV2 --pack。旧 agent 会拿 export-rl-rollout
      // 跑单层权重（静默采错线）⇒ trainer 缺位一律拒派。
      optionLowRolloutSupport: true,
      // P′-4c 集群 G3 门（2026-12-01）：`mode=eval-gate` 走新导出器（两臂/单行）。
      // 旧 agent 会把它当普通 rollout（静默跑错线）⇒ trainer 缺位一律拒派。
      optionLowGateSupport: true,
      // P′-4c α 扫描能力位（2026-12-02）：`?optionAlpha=<α>` 拼 `--alpha <α>`。
      // 旧 agent 把 α 硬编码 0.5 ⇒ trainer 对 α≠0.5 一律拒派（fail-closed：
      // 静默按 0.5 跑出来的「α=1.0 读数」会污染整条扫描结论）。
      optionLowAlphaSupport: true,
      // 评估/部署链推理规则支持位（课程 inference_rules.skip_steel_only_shots）：
      // `/v1/task?skipSteelOnlyShots=1` 时评估局拼 --skip-steel-only-shots。
      // 旧 agent 无此字段 ⇒ 训练侧不派开启批（fail-closed，同 decisionKSupport）。
      skipSteelOnlyShotsSupport: true,
      // 拆砖免绕路支持位：`/v1/task?breakBricksOnPath=1` 时评估局拼
      // --break-bricks-on-path。旧 agent 无此字段 ⇒ 不派开启批（fail-closed）。
      breakBricksOnPathSupport: true,
      // B8 通用废射门支持位：`/v1/task?suppressUselessFire=1` 时评估局拼
      // --suppress-useless-fire。旧 agent 无此字段 ⇒ 不派开启批（fail-closed）。
      suppressUselessFireSupport: true,
      // B10 预测门支持位：`/v1/task?suppressLeadMissFire=1` 时评估局拼
      // --suppress-lead-miss-fire。旧 agent 无此字段 ⇒ 不派开启批。
      suppressLeadMissFireSupport: true,
      // Hybrid opening：`/v1/task?openingConnect=1` 时 eval/rollout 拼 --opening-connect。
      openingConnectSupport: true,
      // option 承诺时长支持位（2026-12-03）：`/v1/task?replanTicks=<n>` 时 eval 局拼
      // `--replan-ticks <n>`（只对 hier-option）。旧 agent 会静默跑默认 30 ⇒
      // trainer 对 replanTicks>0 一律拒派（fail-closed，同 decisionKSupport）。
      evalReplanSupport: true,
      // replay 语料支持位（plan/replay-corpus.plan.md P2）：`?corpusFmt=replay` 时
      // export-rl-rollout 逐局录 replay、不产 obs/scalars/extra。旧 agent 无此字段 ⇒
      // 训练侧只在有此能力位的节点上派 replay 任务（fail-closed，同 decisionKSupport）。
      replayCorpusSupport: true,
      // BC 语料任务支持位（2026-09-13）：/v1/task ?mode=bc（God-AI 单局 → BCV2 npy
      // shard）。旧 agent 无此字段 → bc_dispatch 不派（fail-closed，同 stageJsonSupport）。
      bcSupport: true,
      // v6 BC 采集支持位（2026-11-05）：/v1/task ?mode=bc-v6（export-rl-rollout +
      // 标签权重 + 可选 --teacher-argmax）。旧 agent 无此字段 → bc_dispatch v6 不派。
      bcV6Support: true,
      // greedy 分层采集支持位（2026-11-10）：`?labelMode=greedy` 时**任意 rollout 节点**
      // 都给 export-rl-rollout 拼 --teacher-argmax。旧 agent 会静默跑成采样局（数据污染）
      // ⇒ 训练侧只在有此能力位的节点上派 greedy 任务（fail-closed，同 decisionKSupport）。
      greedyRolloutSupport: true,
      // /v1/cancel 支持位（2026-11-10）：分配超时后按 taskKey 取消在飞局。
      // 旧 agent 无此字段 ⇒ 训练侧只断本端连接，行为不变。
      cancelSupport: true,
      // 磁盘水位（plan/self-node-disk-alert）：纯加法字段，旧消费方忽略未知键。
      ...diskReport(),
    })
  }

  return jsonResponse({ error: 'not found' }, 404)
}

// ---------------- entry ----------------
if (import.meta.main) {
  const showHelp = process.argv.includes('--help')
  if (process.argv.includes('--print-code-hash')) {
    console.log(computeCodeHash())
    process.exit(0)
  }
  if (process.argv.includes('--print-code-hash-files')) {
    // F4：TSV 报告（与 codehash-report.ts / common.codehash.code_hash_report() 同格式）。
    // console.log 已被时间戳包装覆盖，用 process.stdout.write 保证输出可 diff。
    process.stdout.write(codeHashReport() + '\n')
    process.exit(0)
  }
  if (showHelp) {
    console.log(
      'usage: bun tools/dist/sampler-agent.ts --port 8443 [--workers N] [--cache-mb 2048] [--max-cache-items 32] [--pool-idle-ms 1800000] [--pool-floor 4] [--disk-floor-mb 2048] [--disk-warn-mb 4096] [--print-code-hash] [--print-code-hash-files] [--no-node] [--no-persist] [--no-prewarm] [--takeover]\n' +
        '       --workers/cpus default = physical cores；idle reap: idle≥--pool-idle-ms down to --pool-floor (0 = off)\n' +
        '       --disk-floor-mb/--disk-warn-mb override the frozen 2048/4096 thresholds (warn ≥ floor+512)',
    )
    process.exit(0)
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
  console.log(
    `[sampler-agent] listening on 0.0.0.0:${port} workers=${workers} cache=${(cacheMaxBytes / (1024 * 1024)).toFixed(0)}MB/${cacheMaxItems} ` +
      `codeHash=${memoizedCodeHash().slice(0, 12)}… agentVersion=${cachedGitShortHash()} cpus=${CPUS} ` +
      `rolloutEngine=${rolloutRunner().engine}${rolloutRunner().node ? ` (node ${rolloutRunner().node!.version})` : ''} ` +
      `guard=${instanceGuard} pid=${process.pid} bootId=${BOOT_ID}`,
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
      console.log(
        `[sampler-agent] ${sig} received — exiting (pending child: ${pendingChildPid ?? 'none'})`,
      )
      if (restartPending && pendingChildPid) {
        try {
          process.kill(pendingChildPid, 'SIGTERM')
        } catch {
          /* already gone */
        }
      }
      killPersistPool()
      removeInstanceLock()
      process.exit(0)
    })
  }
  activeServer = serveWithRetry(port, (req) =>
    handle(req).catch((e: unknown) => {
      lastError = `${new Date().toISOString()} handler: ${e instanceof Error ? e.message : String(e)}`
      return jsonResponse({ error: 'internal error', detail: lastError }, 500)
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
