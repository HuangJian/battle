/** train.ts — 本地 CPU 训练脚本启动器 + CLI（DECISIONS §349：原 start.ts train 模式
 *  的全部能力；原 nn-training/start-training.sh/.ps1 的能力在此逐项等价）。
 *  职责（与旧双平台启动器逐项等价）：
 *    - venv+torch 未就绪 → 委派 tools/bootstrap.py（安装逻辑只在 tools/bootstrap.py 一份）；
 *    - torch 线程 env（任何 torch import 之前设置，含 OMP_PROC_BIND §17 定案）；
 *    - --script 解析（根裸名 / 子包路径 / 旧扁平名别名，DECISIONS §324）+ 路径守卫；
 *    - pre-flight：按课程单实例锁检查（run_rl；--force 跳过）——准入的**权威**在 python 侧
 *      的准入闸（`worker/trainer_gate.py`：常驻训练只允许 `run_rl_cluster.py --serve`），
 *      这里只是让无头通道早退；
 *    - --kill-previous：按脚本名清杀旧 python 训练进程（Bun 原生实现，替代
 *      pgrep/CIM 双平台分支——见 killPreviousTrainers）；
 *    - 冒烟门禁：启动前跑轻量冒烟（venv torch import + 权重文件契约 + BCV2 回环）；
 *    - 前台/后台（--detach）执行，退出码原样返回。
 *
 *  平台纪律：不调用 pgrep/netstat/pwsh 等平台命令；进程清杀走 /proc（POSIX）与
 *  Windows 命令行快照（Bun spawn wmic 一次性——wmic 在全部主流 Windows 仍内置，
 *  不属于 shell 语法分支，且失败时静默降级为"跳过清杀"并告警）。
 *
 *  CLI（直跑本文件）：`bun dashboard/src/launch/cli.ts [--script <name>.py] [args...]
 *    [--force] [--kill-previous] [--detach] [--torch-threads N] [--check] [--echo]`。
 *  未知参数原样透传给训练脚本。训练组件的日常管理走控制台；本 CLI 是"never
 *  raw python"规则（AGENTS §5.6）的无头执行通道（CI / 脚本 / 一次性脚本）。
 */

import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'fs'
import path from 'path'
import { LOG_DIR, NN_TRAINING, fmtStamp } from '../core/paths'
import { killPidTree, pidAlive, portListen, shapeLoopbackNoProxy, waitUntil } from '../core/net'
import { ensureVenv, resolveTorchThreads, resolveVenvPython, torchThreadEnv } from '../core/venv'
import { loadConfig } from '../core/config'
import {
  allSlotPorts,
  lockName,
  lockPathFor,
  sharedHubPort,
  sharedTunnelMetricsPort,
  slotOf,
  slotPort,
  validateCourseName,
} from '../core/slots'
import type { LockKind } from '../core/slots'
import { fail, info, initLog, log, ok, warn } from '../core/log'
import { containerSmoke, summarizeSmoke, weightsSmoke } from '../stack/smoke'

/** --script 旧扁平名别名（DECISIONS §324，2026-09-04；与旧启动器同一映射）。 */
const LEGACY_ALIAS: Record<string, string> = {
  'train_bc.py': 'worker/train/bc.py',
  'train_goal_bc.py': 'worker/train/goal_bc.py',
  'train_intent_probe.py': 'worker/train/intent_probe.py',
  'eval_bridge.py': 'worker/scripts/eval_bridge.py',
  'eval_intent_m5.py': 'worker/scripts/eval_intent_m5.py',
  'gen_self_inj.py': 'worker/scripts/gen_self_inj.py',
  'init_scratch_weights.py': 'worker/scripts/init_scratch_weights.py',
  'validate_export.py': 'worker/scripts/validate_export.py',
  'train_rl.py': 'trainer/run_rl.py',
}

export interface TrainOptions {
  script: string
  scriptArgs: string[]
  force: boolean
  killPrevious: boolean
  echo: boolean
  check: boolean
  detach: boolean
  torchThreads: number
  // ---- 临时 job（plan/temp-training-jobs.plan.md §4.5，2026-12-07）----
  /** '' = 旧本地路径（行为逐字节不变）；'auto'|'cloud'|'local' = 临时 job 模式。 */
  remote: '' | 'auto' | 'cloud' | 'local'
  inputs: string[]
  artifacts: string[]
  timeoutSec: number
  estMin: number
  /** 本机看门狗预算（分钟）；0 = 未显式给 ⇒ 用缺省 10。 */
  maxLocalMin: number
  follow: boolean
  cancel: boolean
  rerun: boolean
  restoreInplace: boolean
  /** 临时 job 单版本逃生阀（透传 `temp_submit --allow-single`）；双生是缺省要求。 */
  allowSingle: boolean
  /** Paddle 双生脚本（相对 nn-training/）；空 = 未给（须显式 `--allow-single` 才放行）。 */
  scriptPaddle: string
  hubRoot: string
  hubJsonl: string
}

/** 临时 job 模式是否启用（任意一个临时旗标出现即进入；裸 `--script` 保持旧行为）。 */
export function isTempMode(opts: TrainOptions): boolean {
  return (
    opts.remote !== '' ||
    opts.inputs.length > 0 ||
    opts.artifacts.length > 0 ||
    opts.timeoutSec > 0 ||
    opts.estMin > 0 ||
    opts.maxLocalMin > 0 ||
    opts.follow ||
    opts.cancel ||
    opts.rerun
  )
}

/** 解析 --script：别名归一 + 路径守卫（相对 nn-training/，拒绝绝对/盘符/越级）。 */
export function resolveTrainScript(raw: string): string {
  // ★ 2026-10-17（plan/single-resident-trainer §1.4）：空 `--script` **不再有默认值**——
  //   缺省值本身就是「替操作员猜他想跑什么」（旧缺省是已退役的本地 BC 连续训练入口）。
  //   常驻训练只允许 `trainer/run_rl_cluster.py --serve`（闸在 python 侧
  //   `worker/trainer_gate.py`；`--force` 是锁抢先，过不了那个闸）。
  let s = raw || ''
  if (s === '') {
    fail(
      '--script is required：常驻训练 → trainer/run_rl_cluster.py；' +
        '一次性腿 → trainer/run_rl.py --smoke / --export-bundle <path>',
    )
    process.exit(2)
  }
  if (LEGACY_ALIAS[s]) {
    log(`alias: ${s} -> ${LEGACY_ALIAS[s]} (DECISIONS §324)`)
    s = LEGACY_ALIAS[s]!
  }
  if (
    s === '' ||
    s.includes('\\') ||
    s.startsWith('/') ||
    /^[A-Za-z]:/.test(s) ||
    s.split(/[\\/]/).includes('..')
  ) {
    fail(`--script must be a .py path inside nn-training/ (no leading /, drive, \\, or ..): ${s}`)
    process.exit(2)
  }
  const abs = path.join(NN_TRAINING, s)
  if (!existsSync(abs)) {
    fail(`script not found: ${abs}`)
    process.exit(2)
  }
  return s
}

/** 解析 `--script-paddle`：与 `--script` 同一条路径守卫，但不认别名、不猜缺省。 */
export function resolvePaddleScript(raw: string): string {
  const s = raw || ''
  if (
    s.includes('\\') ||
    s.startsWith('/') ||
    /^[A-Za-z]:/.test(s) ||
    s.split(/[\\/]/).includes('..')
  ) {
    fail(
      `--script-paddle must be a .py path inside nn-training/ (no leading /, drive, \\, or ..): ${s}`,
    )
    process.exit(2)
  }
  if (s !== '' && !existsSync(path.join(NN_TRAINING, s))) {
    fail(`paddle script not found: ${path.join(NN_TRAINING, s)}`)
    process.exit(2)
  }
  return s
}

/** 从透传参数里 peek 课程名（`--course <v>` / `--course=<v>`；**不消费**，
 *  原样继续透传给训练脚本）。路径形式的取值（`--course-file x.jsonc` / 带分隔符的
 *  `--course` 路径）返回空串：课程名由 python 侧从课程文件解析，launcher 不猜。 */
export function peekCourse(scriptArgs: string[]): string {
  for (let i = 0; i < scriptArgs.length; i++) {
    const a = scriptArgs[i] ?? ''
    if (a.startsWith('--course') && a.includes('=')) {
      const v = a.slice(a.indexOf('=') + 1)
      return v.includes('/') || v.includes('\\') ? '' : v.replace(/\.jsonc$/, '')
    }
    if (a === '--course') {
      const v = scriptArgs[i + 1] ?? ''
      return v.includes('/') || v.includes('\\') ? '' : v.replace(/\.jsonc$/, '')
    }
    if (a.startsWith('--course-file')) return '' // 路径形式：锁名由 python 侧解析决定
  }
  return ''
}

/** 锁文件持有人（pid 存活才认；stale 锁交给 python 侧自清）。 */
function lockHolderOf(lockPath: string): number | null {
  if (!existsSync(lockPath)) return null
  try {
    const oldPid = Number.parseInt(readFileSync(lockPath, 'utf-8').split('|')[0] ?? '', 10)
    return Number.isInteger(oldPid) && pidAlive(oldPid) ? oldPid : null
  } catch {
    return null // unreadable lock — let python side handle
  }
}

/** pre-flight：**按课程**的实例锁预检——本课已在跑则退出 0（--force 跳过）。
 *
 *  单实例护栏的权威在 python 侧（`trainer/run_rl.py::_acquire_run_rl_lock`）；准入的权威也在
 *  python 侧（`worker/trainer_gate.py` 的准入闸，本函数看不到它）；本函数只是让无头通道早退、
 *  不白启 venv。
 *  锁名唯一来源 slots.ts::lockName（与 python `train.loop_util::course_lock_path`
 *  同构）。无课程时沿用旧全局锁名（默认行为零变化）。 */
export function preflightCourseLocks(force: boolean, script: string, course = ''): void {
  if (force) return
  const kind = script === 'trainer/run_rl.py' ? 'run_rl' : null
  if (!kind) return
  const name = lockName(course, kind)
  const holder = lockHolderOf(lockPathFor(course, kind))
  if (holder) {
    log(
      `${script} 已在运行（PID ${holder}${course ? `, course=${course}` : ''}，锁 ${name}）` +
        '，已退出。（--force 强制重启；双课并行请带上 --course）',
    )
    process.exit(0)
  }
}

/** 端口预检：本课 push 端口 + **共享** hub/隧道端口有占用时响亮提示。
 *  不阻停（trainer 不绑这些端口；hub 由控制台起）——静默才是最危险的形态。
 *
 *  共享化后 hub/metrics 不再是「本课槽位的」，而是全仓唯一的两个地址：占用告警的意义
 *  反而更大了（占着它的不是本课的东西，是别的进程在抱共享资源）。 */
export async function preflightSlotPorts(course: string): Promise<void> {
  if (!course) return
  let cfg
  try {
    cfg = loadConfig()
  } catch {
    return
  }
  const slot = slotOf(cfg, course)
  const occupied: string[] = []
  const ports: Array<[string, number]> = [
    ['hub(shared)', sharedHubPort(cfg)],
    ['metrics(shared)', sharedTunnelMetricsPort(cfg)],
    ['push', slotPort(cfg, course, 'push')],
  ]
  for (const [kind, port] of ports) {
    if (await portListen(port)) occupied.push(`${kind}=${port}`)
  }
  if (occupied.length > 0) {
    warn(
      `[preflight] 课程 ${course}（槽位 ${slot}）端口已占用: ${occupied.join(' ')}` +
        '——hub/metrics 是**共享**端口（一个进程服务所有课），占用者可能是上一层世代或人工进程',
    )
  }
  // allSlotPorts 是唯一的端口清单（这里只用来提示总范围，便于人工排查）
  void allSlotPorts(cfg)
}

interface ProcCmdline {
  pid: number
  name: string
  cmdline: string
}

/** 纯匹配谓词（可单测，不用真实进程表）：该命令行是否属于 (script, course) 的训练进程。
 *
 *  course 语义（S14/R3）：带课 → 只匹配 `--course[ =]<course>`（词边界，避免
 *  `s1` 命中 `s10`）；不带课 → 只匹配**同样不带课**的命令行（不能把双课时代的
 *  B 课进程当“旧调用”杀掉）。 */
export function isTrainerFor(cmdline: string, script: string, course = ''): boolean {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (!new RegExp(`(?<![A-Za-z0-9_])${esc(script)}(?![A-Za-z0-9_])`).test(cmdline)) return false
  if (course) {
    return new RegExp(`--course(?:=|\\s+)${esc(course)}(?![A-Za-z0-9._-])`).test(cmdline)
  }
  return !/--course(?:=|\s+)\S/.test(cmdline)
}

/** 进程命令行快照（Bun 原生尽力实现）：POSIX 读 /proc；Windows 用 wmic 单次调用
 *  （wmic 为 OS 内置组件而非 shell 命令；不可用时返回空 → 调用方跳过清杀并告警）。 */
function listPythonProcesses(): ProcCmdline[] {
  const out: ProcCmdline[] = []
  if (process.platform === 'win32') {
    try {
      const r = Bun.spawnSync(
        [
          'wmic',
          'process',
          'where',
          "name like 'python%'",
          'get',
          'ProcessId,CommandLine',
          '/format:csv',
        ],
        { stdout: 'pipe', stderr: 'ignore', windowsHide: true },
      )
      for (const line of r.stdout.toString().split(/\r?\n/)) {
        // CSV: Node,CommandLine,ProcessId
        const m = line.match(/^(?:[^,]*),(.+),(\d+)$/)
        if (m) out.push({ pid: Number(m[2]), name: 'python', cmdline: m[1] ?? '' })
      }
    } catch {
      /* wmic unavailable — empty */
    }
    return out
  }
  try {
    const dir = '/proc'
    for (const ent of readdirSync(dir)) {
      if (!/^\d+$/.test(ent)) continue
      try {
        const comm = readFileSync(path.join(dir, ent, 'comm'), 'utf-8').trim()
        if (!comm.startsWith('python')) continue
        const cmdline = readFileSync(path.join(dir, ent, 'cmdline'), 'utf-8')
          .split('\0')
          .filter(Boolean)
          .join(' ')
        out.push({ pid: Number(ent), name: comm, cmdline })
      } catch {
        /* process vanished */
      }
    }
  } catch {
    /* not a POSIX system */
  }
  return out
}

/** --kill-previous：清杀**本课（script, course）**上一轮训练进程。仅匹配 python*
 *  进程、命令行含脚本名（词边界），排除自身/父进程。
 *
 *  course 匹配（plan S14/R3）：带课只杀 `--course[ =]X` 命中本课的进程；不带课只杀
 *  同样不带课的老调用——重启 A 课绝不掐掉 B 课（多课时代的致命事故面）。
 *  bun 在途局子进程不杀——自然结算落盘。 */
export async function killPreviousTrainers(script: string, course = ''): Promise<void> {
  const procs = listPythonProcesses().filter(
    (p) =>
      p.pid !== process.pid &&
      p.pid !== process.ppid &&
      p.name.startsWith('python') &&
      isTrainerFor(p.cmdline, script, course),
  )
  if (procs.length === 0) {
    log(`kill-previous: no previous trainer matched (${script}${course ? `, ${course}` : ''})`)
    return
  }
  for (const p of procs) {
    log(`kill-previous: stopping pid=${p.pid} (${p.name})`)
    try {
      process.kill(p.pid, 'SIGKILL')
    } catch {
      /* already dead */
    }
  }
  await new Promise((r) => setTimeout(r, 1000))
}

// ────────────────────────── 停止 trainer：单实例锁释放（2026-09-17） ──────────────────────────

/** 锁 kind → python 训练脚本（身份核验的指纹来源）。 */
export const TRAINER_SCRIPT: Record<LockKind, string> = {
  run_rl: 'trainer/run_rl.py',
  run_bc: 'trainer/run_bc.py',
  // 共享 trainer 的单实例锁（2026-09-19 / R3-5）：一个进程服务**所有**课程。
  // 它的持有者命令行里没有 `--course`（发现模式），故 isTrainerFor(..., course='') 正好匹配。
  run_cluster: 'trainer/run_rl_cluster.py',
}

/** 锁文件 → 持有人（`PID|EXE|TS`，兼容裸 PID）；不可读/残缺 → null。 */
export function readLockHolder(lockPath: string): { pid: number; exe: string } | null {
  let raw
  try {
    raw = readFileSync(lockPath, 'utf-8').trim()
  } catch {
    return null
  }
  const parts = raw.split('|')
  if (!/^\d+$/.test(parts[0] ?? '')) return null
  return { pid: Number(parts[0]), exe: parts[1] ?? '' }
}

/** releaseTrainerLock 的可注入依赖（测试用；默认走真实锁文件 / 真实进程表 / 真 kill）。 */
export interface TrainerLockIO {
  lockPath?: string
  exists?: (lockPath: string) => boolean
  holderOf?: (lockPath: string) => { pid: number; exe: string } | null
  alive?: (pid: number) => boolean
  /** 进程表查询：pid → 命令行（读不到 → null）。 */
  cmdlineOf?: (pid: number) => string | null
  killTrainer?: (script: string, course: string) => Promise<void>
  removeLock?: (lockPath: string) => void
  /** 核验通过后等持有者退出的窗口（ms；真跑 5s，测试注入小值避免空烧）。 */
  killWaitMs?: number
}

function removeLockFile(lockPath: string): void {
  try {
    unlinkSync(lockPath)
  } catch {
    /* already gone */
  }
}

/** 「停止 trainer」的锁释放：停掉本课 trainer **并**移除它的单实例锁（run_rl / run_bc）。
 *
 *  为什么必须有这一步（2026-09-17 事故清单第 3 条）：账本 pid 与**锁持有者**可以是两个
 *  不同进程（崩溃残留 / PID 复用 / 控制台重启竞态）。旧 `stop` 只杀账本 pid ⇒ 锁里的
 *  存活持有者把「停止 → 启动」永久卡死：python 侧只回「先停止在跑训练（或删除该锁
 *  文件）」，而控制台没有任何入口能删它，唯一出路是人工 rm。
 *
 *  **身份核验在前**（`isTrainerFor`：命令行必须命中同一个 `(script, course)`）：
 *  锁里的 PID 可能早已被系统复用给无辜进程，只看"活着"就杀就是误伤（本仓有 PID 复用
 *  前科）。身份不符 → 既不杀也不删锁，响亮说明原因，交人工确认（fail-closed）。
 *
 *  返回空串 = 无锁可释放（无锁文件）；否则返回一行人手可读的简报（stop 动作回显）。 */
export async function releaseTrainerLock(
  kind: LockKind,
  course = '',
  io: TrainerLockIO = {},
): Promise<string> {
  const script = TRAINER_SCRIPT[kind]
  if (!script) return ''
  let safeCourse
  try {
    safeCourse = validateCourseName(course)
  } catch {
    // 课程名非法 ⇒ 不可能存在对应的锁（python 侧 course_lock_path 同样会响亮拒启）；
    // 停止动作对课程名不做校验（历史行为），这里必须无害退场而非抛错。
    return ''
  }
  const lockPath = io.lockPath ?? lockPathFor(safeCourse, kind)
  const name = path.join('nn-training', lockName(safeCourse, kind))
  if (!(io.exists ?? existsSync)(lockPath)) return '' // 无锁文件 = 无事可做
  const holder = (io.holderOf ?? readLockHolder)(lockPath)
  const alive = io.alive ?? pidAlive
  const removeLock = io.removeLock ?? removeLockFile
  if (!holder || !alive(holder.pid)) {
    removeLock(lockPath)
    return `${name} 陈旧锁已清理（持有者 ${holder ? `PID ${holder.pid}` : '不可解析'} 已不存在）`
  }
  const cmdline = (
    io.cmdlineOf ??
    ((pid: number) => listPythonProcesses().find((p) => p.pid === pid)?.cmdline ?? null)
  )(holder.pid)
  if (!cmdline || !isTrainerFor(cmdline, script, safeCourse)) {
    warn(
      `${name} 未释放：持有者 PID ${holder.pid} 存活但**不是本课 ${script}**` +
        `（${cmdline ? `命令行: ${cmdline.slice(0, 120)}` : '进程表读不到它'}）` +
        '——按 PID 复用处理，不误杀；确认后可人工删除该锁文件',
    )
    return `${name} 未释放（持有者 PID ${holder.pid} 身份未通过核验）`
  }
  warn(
    `停止本课 trainer：${name} 的持有者 PID ${holder.pid} 经身份核验` +
      `（${script}${safeCourse ? `, ${safeCourse}` : ''}）——停止并释放锁`,
  )
  await (io.killTrainer ?? killPreviousTrainers)(script, safeCourse)
  await waitUntil(async () => !alive(holder.pid), io.killWaitMs ?? 5000, 200)
  if (alive(holder.pid)) return `${name} 未释放（PID ${holder.pid} 核验通过但未能停止）`
  removeLock(lockPath)
  return `${name} 已释放（停掉核验过的持有者 PID ${holder.pid}）`
}

/** 本课 trainer 的两把锁（run_rl + run_bc）——停 trainer 时一并释放（空串项已滤除）。 */
export async function releaseTrainerLocks(course = '', io: TrainerLockIO = {}): Promise<string[]> {
  const out: string[] = []
  for (const kind of ['run_rl', 'run_bc'] as LockKind[]) {
    const note = await releaseTrainerLock(kind, course, io)
    if (note) out.push(note)
  }
  return out
}

/** **共享 trainer 的进程级单实例锁**（`nn-training/.run_cluster.lock`，2026-09-19 / R3-5）。
 *
 *  为什么单列一个函数而不是塞进 `releaseTrainerLocks`：那个函数按**课程**横扫两个锁，
 *  而这一把锁是**进程级**的（`course=''`）。身份核验同规：持有者命令行必须是
 *  `trainer/run_rl_cluster.py` 且**不带 `--course`**（`isTrainerFor` 里查的是「命令行里有没有别的课」），
 *  绝不按 PID 复用误杀。
 */
export async function releaseClusterLock(io: TrainerLockIO = {}): Promise<string> {
  return releaseTrainerLock('run_cluster', '', io)
}

/** 冒烟门禁（本地训练）：venv torch import（ensureVenv 已保证）+ BCV2 容器回环 +
 *  权重文件契约（--bc/--out/--resume 显式指定的 .json）。 */
export function trainSmoke(scriptArgs: string[]): boolean {
  const items = [containerSmoke()]
  for (let i = 0; i < scriptArgs.length; i++) {
    const a = scriptArgs[i] ?? ''
    if (
      (a === '--bc' || a === '--out' || a === '--resume') &&
      scriptArgs[i + 1]?.endsWith('.json')
    ) {
      items.push(weightsSmoke(scriptArgs[i + 1]!, false))
    }
  }
  log('运行启动冒烟测试...')
  return summarizeSmoke(items)
}

export interface TrainLaunchResult {
  /** 前台模式：子进程退出码。 */
  exitCode: number
  /** detach 模式：新进程 PID。 */
  pid?: number
  /** 实际执行的命令（--echo 打印）。 */
  cmd: string[]
  env: Record<string, string>
}

// ─────────────────────────── 临时 job（plan §4.5） ───────────────────────────

interface TempRoute {
  mode: 'cloud' | 'local'
  reason: string
}

/**
 * 本机历史 p50（分钟）：读 `tmp/temp-jobs/local-history.jsonl` 里同 script+argv 的行。
 *
 * 为什么是**这份**文件而不是 `<jid>.json`：`<jid>.json` 只在云腿（`temp_submit`）里写，
 * 而它记的是**云机**墙钟——拿云机 p50 判本机 10 分钟闸是错度量。本机腿跑完（或被看门狗
 * 掐断）时由 `launchTempJob` 追加一行，这里才学得到「这个脚本在本机要多久」。
 * 只认 `killed=false` 的行：被掐断的那次时长是预算上限，不是工作量。
 */
function localHistoryMinutes(script: string, argvKey: string): number {
  const file = path.join(NN_TRAINING, 'tmp', 'temp-jobs', 'local-history.jsonl')
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return 0
  }
  const durs: number[] = []
  const lines = raw.split('\n')
  for (const line of lines.slice(-200)) {
    if (!line.trim()) continue
    try {
      const rec = JSON.parse(line) as {
        script?: unknown
        argv?: unknown
        duration_sec?: unknown
        killed?: unknown
      }
      if (rec.script !== script) continue
      if (rec.killed === true) continue
      if (Array.isArray(rec.argv) && rec.argv.join(' ') !== argvKey) continue
      const d = Number(rec.duration_sec ?? 0)
      if (d > 0) durs.push(d)
    } catch {
      /* 坏行跳过 */
    }
  }
  if (!durs.length) return 0
  durs.sort((a, b) => a - b)
  return durs[Math.floor(durs.length / 2)]! / 60
}

/** 追加一行本机历史（`launchTempJob` 收尾用）。写不进去不致命：只影响下一次的分流精度。 */
function appendLocalHistory(
  script: string,
  argv: string[],
  durationSec: number,
  killed: boolean,
): void {
  const dir = path.join(NN_TRAINING, 'tmp', 'temp-jobs')
  try {
    mkdirSync(dir, { recursive: true })
    appendFileSync(
      path.join(dir, 'local-history.jsonl'),
      JSON.stringify({
        ts: Date.now() / 1000,
        script,
        argv,
        duration_sec: Math.round(durationSec * 1000) / 1000,
        killed,
      }) + '\n',
    )
  } catch {
    /* 盘写不进去：历史只是启发式，不阻断本次结果 */
  }
}

/** 10 分钟闸分流（plan §4.5(b)）：显式 > 估时 > 历史 p50 > 脚本类别。 */
export function decideTempRoute(opts: TrainOptions, script: string): TempRoute {
  if (opts.remote === 'cloud') return { mode: 'cloud', reason: '显式 --remote' }
  if (opts.remote === 'local') return { mode: 'local', reason: '显式 --local' }
  if (opts.estMin > 10) return { mode: 'cloud', reason: `--est-min ${opts.estMin} > 10` }
  const hist = localHistoryMinutes(script, opts.scriptArgs.join(' '))
  if (hist > 10) return { mode: 'cloud', reason: `本机历史 p50 ${hist.toFixed(1)}min > 10` }
  if (script.startsWith('probes/')) {
    return { mode: 'cloud', reason: 'probes/ 下一律先按训练类处理（无历史证明 <10min）' }
  }
  return { mode: 'local', reason: '一次性计算脚本默认本机' }
}

/** 提交命令（云路径）：`venv python -m remote.temp_submit …`。 */
function tempSubmitCmd(
  opts: TrainOptions,
  script: string,
  python: string,
  hubRoot: string,
  hubJsonl: string,
): string[] {
  const cmd = [
    python,
    '-m',
    'remote.temp_submit',
    '--hub-root',
    hubRoot,
    '--hub-jsonl',
    hubJsonl,
    '--script',
    script,
  ]
  for (const i of opts.inputs) cmd.push('--input', i)
  for (const a of opts.artifacts) cmd.push('--artifact', a)
  // 双生（2026-12-07 起是缺省要求）：给了 paddle 腿就按 manifest.scripts 发布，
  // 节点按自己 backend 选脚本；`--allow-single` 只是**显式逃生阀**，两者同时给 = 前者无效。
  if (opts.scriptPaddle) cmd.push('--script-paddle', opts.scriptPaddle)
  if (opts.allowSingle) cmd.push('--allow-single')
  cmd.push('--timeout', String(opts.timeoutSec || 1800))
  if (opts.follow) cmd.push('--follow')
  if (opts.rerun) cmd.push('--rerun')
  if (opts.restoreInplace) cmd.push('--restore-inplace')
  // `--argv` 必须是最后一项：它之后的所有 token 原样交给训练脚本
  // （`temp_submit` 按硬分隔符切分，脚本的 `--seed/--timeout` 不会被提交端吞掉）。
  // 前导 `--` 是 shell 终止符不是脚本参数（见 `launchTempJob` 里的同款说明）。
  const scriptArgv = opts.scriptArgs[0] === '--' ? opts.scriptArgs.slice(1) : opts.scriptArgs
  if (scriptArgv.length > 0) cmd.push('--argv', ...scriptArgv)
  return cmd
}

/** 杀断前快照 `nn-training/tmp` 的文件 mtime（用于把本机半产物挪进 local-killed/）。 */
function snapshotTmpMtimes(): Map<string, number> {
  const out = new Map<string, number>()
  const walk = (dir: string) => {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      const p = path.join(dir, name)
      try {
        const st = statSync(p)
        if (st.isDirectory()) walk(p)
        else if (st.isFile()) out.set(p, st.mtimeMs)
      } catch {
        /* 跳过 */
      }
    }
  }
  walk(path.join(NN_TRAINING, 'tmp'))
  return out
}

/** 把 `startTs` 之后新写/改过的 tmp 文件挪进隔离目录（保留相对路径；跨卷用 rename 失败退复制+删）。 */
function quarantineFreshFiles(before: Map<string, number>, startTs: number, dest: string): number {
  let moved = 0
  const moveOne = (p: string) => {
    const rel = path.relative(NN_TRAINING, p)
    const target = path.join(dest, rel)
    try {
      mkdirSync(path.dirname(target), { recursive: true })
      try {
        renameSync(p, target)
      } catch {
        // 跨卷/占用：**同步**复制后删原件。旧写法 `Bun.write(target, Bun.file(p))` 没 await，
        // `Bun.file` 是惰性源 ⇒ 复制还没开始源就被 unlink 掉，隔离目录里落 0 字节/半文件。
        copyFileSync(p, target)
        unlinkSync(p)
      }
      moved++
    } catch {
      /* 占用中：留原地，不影响转云 */
    }
  }
  for (const [p, mtime] of before) {
    if (mtime < startTs) continue
    try {
      if (statSync(p).isFile()) moveOne(p)
    } catch {
      /* 已不在 */
    }
  }
  // 新出现的文件（快照里没有的）也扫一遍
  const walk = (dir: string) => {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      const p = path.join(dir, name)
      try {
        const st = statSync(p)
        if (st.isDirectory()) walk(p)
        else if (st.isFile() && !before.has(p) && st.mtimeMs >= startTs) moveOne(p)
      } catch {
        /* 跳过 */
      }
    }
  }
  walk(path.join(NN_TRAINING, 'tmp'))
  return moved
}

/**
 * 最近一份本地临时任务记录（`--cancel` 用）。
 *
 * 排序按记录里的 `ts`，**不是**文件名：`<jid>.json` 的 jid 是内容 hash，字典序与提交
 * 时间无关（旧写法 `files.sort()` 取最后一份 = 取消一份随机的活）。
 */
export function latestTempRecord(
  dir: string = path.join(NN_TRAINING, 'tmp', 'temp-jobs'),
): Record<string, unknown> | null {
  let files: string[]
  try {
    files = readdirSync(dir).filter((f) => /^[0-9a-f]{16}\.json$/.test(f))
  } catch {
    return null
  }
  let best: Record<string, unknown> | null = null
  let bestTs = -Infinity
  for (const f of files) {
    try {
      const rec = JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as Record<string, unknown>
      const ts = Number(rec?.ts ?? 0)
      if (!best || ts > bestTs) {
        best = rec
        bestTs = ts
      }
    } catch {
      /* 坏记录跳过 */
    }
  }
  return best
}

/**
 * 临时 job 启动（plan §4.5）：云路径 = `temp_submit --follow`；本机路径 = 异步 spawn +
 * 看门狗——墙钟超过 `--max-local-min`（缺省 10）就杀进程树并**自动转同一任务的云 job**。
 * `--echo` 同时打印本地/远端两条命令。
 */
export async function launchTempJob(
  opts: TrainOptions,
  script: string,
): Promise<TrainLaunchResult> {
  // `python` 可能是 uv 托管解释器：第三方包在 `.venv/Lib/site-packages`，必须显式挂
  // PYTHONPATH（与旧本地路径的 env 同口径），否则子进程 import pydantic/torch 会落空。
  const { python, sitePackages } = resolveVenvPython()
  const childEnv = {
    ...process.env,
    PYTHONPATH: [sitePackages, NN_TRAINING].filter(Boolean).join(path.delimiter),
  }
  // 临时任务有**自己的** hub 工作根（`tmp/_temp-jobs/`）：`_` 前缀让 trainer 与正式
  // 课程发现跳过它；删除该目录即清空控制台的临时任务痕迹（2026-12-07 用户口径）。
  // 仍尊重显式 `--hub-root/--hub-jsonl` 或环境变量（指向真实课程的老用法）。
  const hubRoot =
    opts.hubRoot || process.env.NN_HUB_ROOT || path.join('tmp', '_temp-jobs', 'remote-jobs')
  const hubJsonl =
    opts.hubJsonl ||
    process.env.NN_HUB_JSONL ||
    path.join('tmp', '_temp-jobs', 'training_log.jsonl')
  const scriptAbs = path.join(NN_TRAINING, script)
  // 前导 `--` 是给 shell 看的终止符，**不是**脚本参数：带进 argv 会让脚本的 argparse
  // 把它当 end-of-options，后面的旗标全部报 `unrecognized arguments`（2026-12-07 实测：
  // `-- --corpus x --seed 5` ⇒ 直接退出 2）。这里只丢恰好一个，其余原样。
  const scriptArgs = opts.scriptArgs[0] === '--' ? opts.scriptArgs.slice(1) : opts.scriptArgs
  const localCmd = [python, '-u', scriptAbs, ...scriptArgs]

  if (opts.cancel) {
    const rec = latestTempRecord()
    if (!rec) {
      info('没有本地临时任务记录（tmp/temp-jobs/）')
      return { exitCode: 0, cmd: [], env: {} }
    }
    const jid = String((rec.jid ?? '') as string)
    const cfg = (() => {
      try {
        return loadConfig()
      } catch {
        return null
      }
    })()
    const base = String(cfg?.rl?.remote_hub_url ?? '')
    if (!base) {
      info(
        `最近临时任务 jid=${jid} script=${String((rec.script ?? '') as string)}；未配置 hub，请在控制台取消`,
      )
      return { exitCode: 0, cmd: [], env: {} }
    }
    const token = String(cfg?.rl?.remote_token ?? '')
    const res = await fetch(`${base}/admin/cancel-job?job_id=${encodeURIComponent(jid)}`, {
      method: 'POST',
      headers: token ? { authorization: `Bearer ${token}` } : {},
    })
    ok(`取消请求已发送（jid=${jid}，HTTP ${res.status}）`)
    return { exitCode: res.ok ? 0 : 1, cmd: [], env: {} }
  }

  // hub 配置只在**云路径**上必需：本机试跑（`--remote local` / 纯 `--input`）跟 hub 无关，
  // 旧代码把它当成临时模式的入场券，于是「只想在本机跑」也被云配置挡在门外（评审 P1）。
  const submitCmd = tempSubmitCmd(opts, script, python, hubRoot, hubJsonl)

  if (opts.echo) {
    console.log('local : ' + localCmd.map((c) => JSON.stringify(c)).join(' '))
    console.log(
      'remote: ' +
        (hubRoot && hubJsonl
          ? submitCmd.map((c) => JSON.stringify(c)).join(' ')
          : '(未配置 --hub-root/--hub-jsonl —— 云路径不可用)'),
    )
    process.exit(0)
  }

  const route = decideTempRoute(opts, script)
  info(`临时 job 分流：${route.mode}（${route.reason}）`)

  if (route.mode === 'cloud') {
    if (!hubRoot || !hubJsonl) {
      fail('云路径需要 --hub-root 与 --hub-jsonl（或 NN_HUB_ROOT / NN_HUB_JSONL）')
      process.exit(2)
    }
    const r = Bun.spawnSync({
      cmd: submitCmd,
      cwd: NN_TRAINING,
      env: childEnv,
      stdout: 'inherit',
      stderr: 'inherit',
      stdin: 'inherit',
      windowsHide: true,
    })
    return { exitCode: r.exitCode ?? 1, cmd: submitCmd, env: childEnv }
  }

  // ---- 本机试跑 + 看门狗（只针对本次 spawn 的子树）----
  const budgetMin = Math.max(1, opts.maxLocalMin || 10)
  const tmpBefore = snapshotTmpMtimes()
  const startTs = Date.now()
  const t0 = Date.now()
  log(`本机试跑（预算 ${budgetMin} 分钟；超时杀进程树并自动转云）…`)
  const proc = Bun.spawn({
    cmd: localCmd,
    cwd: NN_TRAINING,
    env: childEnv,
    stdout: 'inherit',
    stderr: 'inherit',
    stdin: 'inherit',
    windowsHide: true,
  })
  let killed = false
  const timer = setTimeout(() => {
    killed = true
    warn(`本机超过 ${budgetMin} 分钟——掐断并自动转云（同一 script/argv/inputs）`)
    void killPidTree(proc.pid)
  }, budgetMin * 60_000)
  const code = await proc.exited
  clearTimeout(timer)
  appendLocalHistory(script, opts.scriptArgs, (Date.now() - t0) / 1000, killed)
  if (!killed) return { exitCode: code ?? 1, cmd: localCmd, env: {} }
  // 本机半产物（含脚本自己写到 tmp/** 的输出）挪进隔离目录，避免污染后续归档
  const qdir = path.join(NN_TRAINING, 'tmp', 'temp-jobs', `local-killed-${fmtStamp()}`)
  const moved = quarantineFreshFiles(tmpBefore, startTs, qdir)
  if (moved > 0) info(`本机半产物已挪入 ${qdir}（${moved} 个文件）`)
  if (!hubRoot || !hubJsonl) {
    fail('本机超预算，但未配置 --hub-root/--hub-jsonl（或 NN_HUB_ROOT / NN_HUB_JSONL）——无法转云')
    process.exit(2)
  }
  const cloudFollow = submitCmd.includes('--follow') ? submitCmd : [...submitCmd, '--follow']
  const r = Bun.spawnSync({
    cmd: cloudFollow,
    cwd: NN_TRAINING,
    env: childEnv,
    stdout: 'inherit',
    stderr: 'inherit',
    stdin: 'inherit',
    windowsHide: true,
  })
  return { exitCode: r.exitCode ?? 1, cmd: cloudFollow, env: childEnv }
}

/** 启动训练（前台 exec 语义 / detach 分离语义；临时 job 走 launchTempJob）。 */
export async function launchTraining(opts: TrainOptions): Promise<TrainLaunchResult> {
  const script = resolveTrainScript(opts.script)
  // 双生脚本先做路径守卫（在下载/装 venv 之前）：写错路径不该等到 pack code.zip 才炸。
  if (opts.scriptPaddle) opts.scriptPaddle = resolvePaddleScript(opts.scriptPaddle)
  if (isTempMode(opts)) return launchTempJob(opts, script)

  // --echo：只打印命令、不执行，**不碰 venv/torch**。必须排在 ensureVenv() 之前 ——
  // 否则一次「纯打印」会触发 tools/bootstrap.py 联网装 torch（pre-commit 门禁曾因此卡 40s+
  // 并以 exit 4 失败）。resolveVenvPython() 是纯路径解析（读 pyvenv.cfg），零副作用。
  if (opts.echo) {
    const { python } = resolveVenvPython()
    const echoCmd = [python, '-u', path.join(NN_TRAINING, script), ...opts.scriptArgs]
    console.log(echoCmd.map((c) => JSON.stringify(c)).join(' '))
    process.exit(0)
  }

  // 课程从透传参数 peek（不消费）；per-course 双锁预检 + 槽位端口提示。
  // 课程名 `..`/越界字符在启动任何基础设施之前响亮拒启（plan §1.1 小问题 2）：
  // 课程名会拼进锁文件名，上跳即写到目录外。
  let course = ''
  try {
    course = validateCourseName(peekCourse(opts.scriptArgs))
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e))
    process.exit(2)
  }
  if (!course && opts.scriptArgs.some((a) => a === '--course' || a.startsWith('--course-'))) {
    info('课程以路径/jsonc 形式给出——实例锁预检交给 python 侧（锁名由课程 name 决定）')
  }
  preflightCourseLocks(opts.force, script, course)
  if (course) void preflightSlotPorts(course)

  // venv+torch（缺了委派 tools/bootstrap.py；失败退出码 4 对齐旧启动器）
  if (!ensureVenv()) process.exit(4)
  const { python, sitePackages } = resolveVenvPython()
  const cfg = (() => {
    try {
      return loadConfig()
    } catch {
      return null
    }
  })()
  const threads = resolveTorchThreads(opts.torchThreads, cfg?.rl?.torch_threads)
  const env = {
    ...torchThreadEnv(threads),
    // venv site-packages 挂 PYTHONPATH：真身解释器直启时第三方包可见（§339 陷阱 3）
    ...(sitePackages ? { PYTHONPATH: `${sitePackages}${path.delimiter}${NN_TRAINING}` } : {}),
  }

  const scriptAbs = path.join(NN_TRAINING, script)
  const torchVer = (() => {
    const r = Bun.spawnSync([python, '-c', 'import torch; print(torch.__version__)'], {
      cwd: NN_TRAINING,
      env: { ...process.env, ...env },
      stdout: 'pipe',
      stderr: 'ignore',
      // 秒级探针：无 windowsHide 就是一次黑窗闪（CLI 由控制台/后台拉起时必现）。
      windowsHide: true,
    })
    return r.stdout.toString().trim() || '?'
  })()
  log(`venv  python : ${python}`)
  log(`torch version: ${torchVer}  (OMP threads=${threads})`)
  log(`script        : ${scriptAbs}`)
  if (opts.scriptArgs.length > 0) log(`args          : ${opts.scriptArgs.join(' ')}`)

  const cmd = [python, '-u', scriptAbs, ...opts.scriptArgs]

  // 校验模式：给 agent「本机到底有没有 torch」的第一手答案（--echo 已在上方提前返回）
  if (opts.check) {
    log('torch 可用。启动训练: bun dashboard/src/launch/cli.ts --script <name>.py [args]')
    log(`或直接用解释器: ${python} -u ${scriptAbs}`)
    process.exit(0)
  }

  // 冒烟门禁（check/echo 模式之后、真正启动之前）
  if (!trainSmoke(opts.scriptArgs)) {
    fail('启动冒烟未通过——放弃启动')
    process.exit(1)
  }

  // --kill-previous（排除自身/父进程；bun 在途局不杀；只杀本课——S14/R3）
  if (opts.killPrevious) void killPreviousTrainers(script, course)

  // Windows + 显式 --detach：分离启动（detached；日志按时间戳落盘）
  if (opts.detach) {
    const tag = script.replace(/\.py$/, '').replace(/[\\/]/g, '-')
    const outLog = path.join(LOG_DIR, `${tag}-${fmtStamp()}.out.log`)
    const errLog = path.join(LOG_DIR, `${tag}-${fmtStamp()}.err.log`)
    info(`detaching（后台隐藏窗口，stdout/stderr 落盘）: ${outLog}`)
    const outFd = openSync(outLog, 'a')
    const errFd = openSync(errLog, 'a')
    const proc = Bun.spawn({
      cmd,
      cwd: NN_TRAINING,
      env: { ...process.env, ...env },
      stdin: 'ignore',
      stdout: outFd,
      stderr: errFd,
      detached: true,
      windowsHide: true,
    })
    closeSync(outFd)
    closeSync(errFd)
    proc.unref()
    ok(`训练进程已分离启动 (PID ${proc.pid})`)
    return { exitCode: 0, pid: proc.pid, cmd, env }
  }

  // 默认路径：前台 —— 信号直达 python，Ctrl-C 可干净停止；退出码原样返回
  log(`启动: ${cmd.join(' ')}`)
  const proc = Bun.spawnSync({
    cmd,
    cwd: NN_TRAINING,
    env: { ...process.env, ...env },
    stdout: 'inherit',
    stderr: 'inherit',
    stdin: 'inherit',
    // 前台模式：python 继承本 CLI 的 stdio（Ctrl-C 照样直达），但它不需要自己的一块
    // 控制台——不加这一行，在无控制台的父环境下每个前台训练都会先闪一个黑窗。
    windowsHide: true,
  })
  return { exitCode: proc.exitCode ?? 1, cmd, env }
}

// ────────────────────────── CLI（直跑本文件） ──────────────────────────

export interface Cli {
  opts: TrainOptions
  help: boolean
}

function usage(): void {
  console.log(`用法: bun dashboard/src/launch/cli.ts [--script <name>.py] [args...] [options]

  本地 CPU 训练脚本启动器（AGENTS §5.6 "never raw python" 的无头执行通道；
  训练组件的日常 启/停/冒烟/模式 管理走控制台 bun run dashboard）。

  --script <name>.py   训练脚本（相对 nn-training/；**必填**；旧扁平名自动别名）
  --force              跳过本课单实例锁检查（只接管本课锁，绝不跨课抢占）
  --kill-previous      清杀本课上一轮训练进程（按 (script, --course) 匹配；
                       不带 --course 只杀同样不带课的老进程）
  --detach             分离启动（后台隐藏窗口，stdout/stderr 落盘）
  --torch-threads N    torch 线程档（缺省 rl-config rl.torch_threads，再缺省 CPU 数）
  --check              校验 venv+torch 可用即退出（打印解释器路径）
  --echo               只打印将执行的命令，不执行（临时模式同时打印本地/远端两条）

  临时 job（plan/temp-training-jobs.plan.md §4.5；出现任一临时旗标即进入，裸 --script 不变）：
  --remote auto|cloud|local  分流：显式 > --est-min > 历史 p50 > probes/ 默认云（缺省 auto）
  --input SRC[:MOUNT]        输入目录（相对仓库根，可重复；MOUNT 缺省 = SRC）
  --artifact GLOB             产物 glob（相对 run_root，可重复；压缩后 zip ≤8MB）
  --timeout N                执行超时秒（1..3600，缺省 1800）
  --est-min N                预估分钟（>10 直接上云）
  --max-local-min N          本机看门狗预算（缺省 10；超时杀进程树并自动转云）
  --follow                   跟到结果并把产物归档到 tmp/temp-jobs/<jid>/artifacts/
  --rerun                    同参数重跑：清 result/fail.json 并补一条 job_pending
                             （缺省只覆盖物料——净态已完成时**不会重跑**，会当场提示）
  --restore-inplace          产物写回仓库原相对路径（仅 tmp/**；默认只归档）
  --script-paddle PATH       Paddle 双生脚本（相对 nn-training/）；双生是缺省要求，
                             缺它必须显式 --allow-single
  --allow-single             临时 job 只交 torch 单版本（显式逃生阀；该 job 只能被 torch 节点跑）
  --cancel                   取消最近提交的那份临时任务（按记录 ts，不是文件名）
  --hub-root / --hub-jsonl   hub 作业根/账本（缺省 NN_HUB_ROOT / NN_HUB_JSONL；仅云路径必需）
  其余参数原样透传给训练脚本。

  多课程并行：请总是带上 --course <name>（锁/日志/traj 均按课程隔离）；
  不带 --course 的调用沿用旧全局锁 .run_rl.lock。`)
}

/**
 * 纯参数解析（零副作用、不碰 venv/torch）——唯一被单元测试直接调用的表面积。
 *
 * 历史教训（2026-09-08）：CLI 的两条分支（`--check` 解释器探针、`--echo` 打印）
 * 曾用「spawn 真实 CLI」来测，结果 pre-commit 门禁 fallback 全量时触发
 * `ensureVenv()` → 联网装 torch，单用例 40s+ 且 exit 4。参数解析是纯函数，
 * 就该纯函数测；只有真要起训练的路径才允许碰 torch。
 */
export function parseCli(argv: string[]): Cli {
  const opts: TrainOptions = {
    script: '',
    scriptArgs: [],
    force: false,
    killPrevious: false,
    echo: false,
    check: false,
    detach: false,
    torchThreads: 0,
    remote: '',
    inputs: [],
    artifacts: [],
    timeoutSec: 0,
    estMin: 0,
    maxLocalMin: 0,
    follow: false,
    cancel: false,
    rerun: false,
    restoreInplace: false,
    allowSingle: false,
    scriptPaddle: '',
    hubRoot: '',
    hubJsonl: '',
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    switch (a) {
      case '--remote': {
        const v = argv[++i] ?? ''
        if (v !== 'auto' && v !== 'cloud' && v !== 'local') {
          console.error('ERROR: --remote 只认 auto | cloud | local')
          process.exit(2)
        }
        opts.remote = v
        continue
      }
      case '--input': {
        const v = argv[++i] ?? ''
        if (v) opts.inputs.push(v)
        continue
      }
      case '--artifact': {
        const v = argv[++i] ?? ''
        if (v) opts.artifacts.push(v)
        continue
      }
      case '--timeout': {
        // 契约上限 3600（`SCRIPT_TIMEOUT_MAX`）：parse 期就挡住，别等到 manifest 归一化
        // 才在 python 侧抛一个跟参数隔了一层的错。
        const v = Number(argv[++i])
        if (!Number.isFinite(v) || v < 1 || v > 3600) {
          console.error('ERROR: --timeout 只认 1..3600（秒）')
          process.exit(2)
        }
        opts.timeoutSec = Math.floor(v)
        continue
      }
      case '--est-min': {
        const v = Number(argv[++i])
        if (Number.isFinite(v) && v >= 0) opts.estMin = v
        continue
      }
      case '--max-local-min': {
        const v = Number(argv[++i])
        if (Number.isFinite(v) && v > 0) opts.maxLocalMin = v
        continue
      }
      case '--follow':
        opts.follow = true
        continue
      case '--cancel':
        opts.cancel = true
        continue
      case '--rerun':
        opts.rerun = true
        continue
      case '--restore-inplace':
        opts.restoreInplace = true
        continue
      case '--allow-single':
        opts.allowSingle = true
        continue
      case '--script-paddle': {
        const v = argv[++i] ?? ''
        if (!v) {
          console.error('ERROR: --script-paddle 需要一个相对 nn-training/ 的脚本路径')
          process.exit(2)
        }
        opts.scriptPaddle = v
        continue
      }
      case '--hub-root': {
        opts.hubRoot = argv[++i] ?? ''
        continue
      }
      case '--hub-jsonl': {
        opts.hubJsonl = argv[++i] ?? ''
        continue
      }
      case '--script': {
        const v = argv[++i] ?? ''
        if (!v) {
          console.error('ERROR: --script requires a <name>.py')
          process.exit(2)
        }
        opts.script = v
        continue
      }
      case '--force':
        opts.force = true
        continue
      case '--kill-previous':
      case '--killprevious':
        opts.killPrevious = true
        continue
      case '--echo':
        opts.echo = true
        continue
      case '--check':
        opts.check = true
        continue
      case '--detach':
        opts.detach = true
        continue
      case '--torch-threads':
      case '--torch_threads': {
        const v = Number(argv[++i])
        if (Number.isFinite(v)) opts.torchThreads = v
        continue
      }
      case '--help':
      case '-h':
        return { opts, help: true }
      default:
        opts.scriptArgs.push(a)
        continue
    }
  }
  return { opts, help: false }
}

async function main(): Promise<void> {
  const { opts, help } = parseCli(process.argv.slice(2))
  if (help) {
    usage()
    process.exit(0)
  }
  if (shapeLoopbackNoProxy()) info('检测到代理环境变量——已追加 NO_PROXY 直连回环')
  initLog('train-cli')
  const r = await launchTraining(opts)
  process.exitCode = r.exitCode
}

// 仅直跑本文件时启动 CLI；被 import（测试/复用）不执行——避免测试导入即拉起训练。
if (import.meta.main) void main()
