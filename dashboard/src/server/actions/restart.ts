/** restart.ts — 两种重启。
 *
 *  ① `restartSpecFor`：**变更检测重启**（监督器回调；由 (key, course) 精确重建 ProcSpec）。
 *  ② `restartComponent`：**一键重启**（操作员动作；plan/dashboard-orphan-adoption §6.2）——
 *     身份冲突时唯一的出路：先停旧（只杀验证过的 pid）、等端口释放、再起新，全程不用命令行。
 */
import { loadConfig } from '../../core/config'
import { warn } from '../../core/log'
import {
  type ComponentIdentity,
  formatStamp,
  probeComponentIdentity,
  probeTrainerIdentity,
} from '../../core/identity'
import { killPid, killPidTree, pidAlive, portListen, waitUntil } from '../../core/net'
import { portOwnerPids } from '../../core/proc'
import {
  clearAnyComponent,
  entryForCourse,
  isCourseComponent,
  isSharedComponent,
  loadRegistry,
  scopeOf,
} from '../../core/registry'
import { sharedHubPort, sharedHubUrl, sharedTunnelMetricsPort } from '../../core/slots'
import { COMPONENT_KILL_TREE } from '../../core/types'
import type { Component, ProcSpec, RlConfig } from '../../core/types'
import { resolveVenvPython } from '../../core/venv'
import { releaseClusterLock, releaseTrainerLocks } from '../../launch/cli'
import { stepCloudflared, stepHubServer, stepSelfNode } from '../../stack/hub'
import { startLocalWorker } from '../../stack/local-worker'
import {
  cloudflaredSpec,
  hubServerSpec,
  localWorkerSpec,
  selfNodeSpec,
  trainerServeSpec,
} from '../../stack/specs'
import { startSharedTrainer } from './start'
import { COMPONENT_LABELS } from './labels'
import { ActionError, busyKey, done, guard, release, type ActionResult } from './result'

// ────────────────────────── 一键重启（操作员动作） ──────────────────────────

/** 组件占的端口（没有端口的组件 ⇒ null：重启只能凭 pid）。 */
function portOf(key: Component, cfg: RlConfig): number | null {
  switch (key) {
    case 'selfNode':
      return cfg.rl.agent_port
    case 'hubServer':
      return sharedHubPort(cfg)
    case 'cloudflared':
      return sharedTunnelMetricsPort(cfg)
    default:
      return null
  }
}

/** hub 的优雅停止（`POST /admin/shutdown`）：旧 hub 没这个端点 ⇒ false，退回 killPid。 */
async function shutdownHub(cfg: RlConfig, pid: number): Promise<boolean> {
  try {
    const resp = await fetch(`${sharedHubUrl(cfg)}/admin/shutdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.rl.remote_token}` },
      signal: AbortSignal.timeout(2000),
    })
    if (!resp.ok) return false
  } catch {
    return false
  }
  return waitUntil(() => Promise.resolve(!pidAlive(pid)), 5000, 100)
}

/** 要停的 pid 清单 + 拒绝理由（plan §8：**只杀验证过的 pid**）。
 *
 *  两样证据：账本登记（控制台起的⇒我们有权停）与自证身份（它说的 pid）。
 *  自报 pid **不在账本**且身份未通过 ⇒ 拒绝（可能是别人的程序占着这个端口）；
 *  宁可让操作员看到「不能自动强杀」，也不能把误杀写进自动化。
 */
function stopTargets(
  key: Component,
  course: string,
  identity: ComponentIdentity,
): { pids: number[]; refusal: string | null } {
  const entry = entryForCourse(loadRegistry(), key, course)
  const pids: number[] = []
  if (pidAlive(entry?.pid)) pids.push(entry!.pid)
  if (identity.pid !== null && pidAlive(identity.pid) && !pids.includes(identity.pid)) {
    if (identity.reason !== null)
      return {
        pids,
        refusal:
          `PID ${identity.pid} 身份未通过（${identity.reason}）` +
          '——不自动强杀（可能是非本项目进程），请人工确认',
      }
    pids.push(identity.pid)
  }
  return { pids, refusal: null }
}

/** `restartComponent` 的注入面（单测用；默认走真实探测/真实 HTTP/真实 spawn）。 */
export interface RestartIO {
  identity?: (key: Component, cfg: RlConfig) => Promise<ComponentIdentity> | ComponentIdentity
  shutdown?: (cfg: RlConfig, pid: number) => Promise<boolean>
  start?: (key: Component, cfg: RlConfig) => Promise<ActionResult>
  listening?: (port: number) => Promise<boolean>
  ownerPids?: (port: number) => number[]
}

/** 起新实例（**不带 guard**：一键重启已持着 start/stop 键，再 guard 就是自撞 409）。 */
async function startFresh(key: Component, cfg: RlConfig): Promise<ActionResult> {
  const venv = resolveVenvPython()
  switch (key) {
    case 'selfNode':
      await stepSelfNode(cfg)
      return done(true, 'self-node 已启动')
    case 'hubServer':
      await stepHubServer(cfg)
      return done(true, `hub-server 已启动 (port ${sharedHubPort(cfg)})`)
    case 'cloudflared': {
      const url = await stepCloudflared(cfg, false)
      return done(true, `隧道已就绪: ${url}`)
    }
    case 'localWorker': {
      const r = await startLocalWorker({ cfg, venv })
      return done(
        r.ready,
        r.ready ? `local-worker 已启动 (PID ${r.pid})` : `local-worker 启动即退出 (PID ${r.pid})`,
        r.tail,
      )
    }
    case 'trainingLoop':
      return startSharedTrainer(cfg, venv)
  }
}

/** **一键重启**：停旧（只杀验证过的 pid）→ 等端口释放 → 起新 → 账本。
 *
 *  为什么必须有它（plan/dashboard-orphan-adoption §2-3）：孤儿实例的身份**不可证**时，自动
 *  接管不安全；而当时唯一的出路是命令行 kill。这个动作把那条出路搬进 UI：用户点「重启」
 *  = 明确授权停旧起新，超时才强杀（`killPid` 内置 SIGTERM → 3s → SIGKILL）。
 *
 *  每一步都返回（`steps`），失败也返回——「卡在哪」比「失败了」有用得多。
 */
export async function restartComponent(
  key: Component,
  courseArg = '',
  io: RestartIO = {},
): Promise<ActionResult> {
  const course = scopeOf(key, courseArg)
  // start / stop / restart 三把键一起持：重启期间其它两个动作必须被串行（页面禁用与 409 同源）。
  const keys = [
    busyKey('restart', key, course),
    busyKey('start', key, course),
    busyKey('stop', key, course),
  ]
  // 只释放**本函数真的拿到**的键：`release` 不知道键是谁的，释放一个没抢到的键
  // 就会把另一个动作的互斥锁误清掉（同一秒里的并发点击正是它要挡的那件事）。
  const held: string[] = []
  const steps: string[] = []
  try {
    for (const k of keys) {
      guard(k)
      held.push(k)
    }
    const cfg = loadConfig()
    const identity: ComponentIdentity = await (
      io.identity ??
      ((k: Component, c: RlConfig) =>
        k === 'trainingLoop' ? probeTrainerIdentity() : probeComponentIdentity(k, c))
    )(key, cfg)
    const port = portOf(key, cfg)
    const entry = entryForCourse(loadRegistry(), key, course)
    const { pids, refusal } = stopTargets(key, course, identity)
    if (refusal) {
      steps.push(refusal)
      return done(false, `重启取消：${refusal}`, steps, { steps, pid: identity.pid })
    }
    steps.push(
      identity.pid === null
        ? '未发现可自证身份的运行中实例'
        : identity.reason !== null
          ? `身份未通过：${identity.reason}（PID ${identity.pid}）`
          : `身份校验通过（PID ${identity.pid}${identity.entry ? `，${identity.entry}` : ''}` +
            `${identity.startedAt ? `，${formatStamp(identity.startedAt)} 启动` : ''}）`,
    )
    if (pids.length === 0)
      steps.push(entry ? '账本登记的进程已不在运行（清账）' : '没有需要停止的进程')

    for (const pid of pids) {
      // hub 先试优雅退出（队列在盘上；信号退出与 shutdown 等价，但前者会留下租约抖动）。
      if (key === 'hubServer' && (await (io.shutdown ?? shutdownHub)(cfg, pid))) {
        steps.push(`hub 已优雅退出（/admin/shutdown, PID ${pid}）`)
        continue
      }
      const dead = COMPONENT_KILL_TREE.has(key) ? await killPidTree(pid) : await killPid(pid)
      steps.push(dead ? `旧实例已停止（PID ${pid}）` : `旧实例未能停止（PID ${pid}）`)
      if (!dead) return done(false, `重启失败：旧实例（PID ${pid}）停不下来`, steps, { steps, pid })
    }
    if (entry) clearAnyComponent(key, course)

    // trainer 还有两把锁要收（进程级 + 按课）；releaseClusterLock 自己核验持有人身份。
    if (key === 'trainingLoop') {
      const notes = [...(await releaseTrainerLocks(course)), await releaseClusterLock()]
      for (const n of notes) if (n) steps.push(n)
    }

    if (port !== null) {
      const listening = io.listening ?? portListen
      const freed = await waitUntil(async () => !(await listening(port)), 8000, 200)
      if (!freed) {
        const owners = (io.ownerPids ?? portOwnerPids)(port).filter((p) => p !== process.pid)
        steps.push(
          `端口 ${port} 未释放${owners.length > 0 ? `（占用者 PID ${owners.join(', ')}）` : ''}` +
            '——占用者不是本进程能安全停止的对象，未继续启动',
        )
        return done(false, `重启失败：端口 ${port} 仍被占用`, steps, { steps })
      }
      steps.push(`端口 ${port} 已释放`)
    }

    const started = await (io.start ?? startFresh)(key, cfg)
    for (const line of started.detail ?? []) steps.push(line)
    if (!started.ok) {
      steps.push(`启动失败：${started.message}`)
      return done(false, `重启失败：${started.message}`, steps, { steps })
    }
    const now = entryForCourse(loadRegistry(), key, course)
    if (now?.pid) steps.push(`新实例已启动（PID ${now.pid}），账本已更新`)
    else steps.push(started.message)
    return done(true, `${COMPONENT_LABELS[key]} 已重启`, steps, { steps, pid: now?.pid ?? null })
  } catch (e) {
    // `guard` 的 409 语义必须冒泡到路由（`ActionError` ⇒ HTTP 409）：把它吞成一条
    // `ok:false` 的 200 会让「重复点击」看起来像一次真失败，而并发点击恰恰是它要挡的事。
    if (e instanceof ActionError) throw e
    const msg = e instanceof Error ? e.message : String(e)
    steps.push(`异常：${msg}`)
    return done(false, `重启失败: ${msg}`, steps, { steps })
  } finally {
    for (const k of held) release(k)
  }
}

// ────────────────────────── 变更检测重启（监督器回调） ──────────────────────────

/** 按账本元数据 + 当前 rl-config 重建组件 spec（监督器 restartProc 的数据源）。
 *
 *  **fail-closed（M5）**：只认 `(key, course)` 精确命中到的条目；不带 fallback、
 *  不用 console-state 的当前课程猜——A 课进程被 B 课配置拉起是多课时代最危险的
 *  串味（会把 A 的 hub 换成 B 的 jobRoot）。返回 null = 该组件没有可重建的 spec。
 *  旧账本条目在 loadRegistry 的一次性回填里已补上 `course`，故不会因缺字段失监督。 */
export function restartSpecFor(key: Component, course = ''): ProcSpec | null {
  // 槽归一化：共享组件（hub/隧道）恒看 `''` 槽——调用方传的是「正在查看的课程」
  // （UI 语境），不是组件的归属。
  const entry = entryForCourse(loadRegistry(), key, scopeOf(key, course))
  if (!entry) return null
  const cfg = loadConfig()
  const venv = resolveVenvPython()
  const c = entry.course ?? course
  // 课程键控组件缺 course 且非无课程语义 → 拒绝重建（响亮告警在调用方）。
  // 共享组件排除在外：它们的槽**就是**空串，那不是「缺字段」。
  if (!isSharedComponent(key) && isCourseComponent(key) && course && !entry.course) return null
  switch (key) {
    case 'selfNode':
      return selfNodeSpec(cfg)
    // 共享组件（hub / 隧道 / 本机 worker）的旧形状条目（`hubServers[<课>]` / `localWorkers[<课>]`）
    // **拒重建**：它们与共享实例服务同一件事，用共享 spec 把一门课的名字重新拉起一个进程 =
    // 两个 hub 读同一棵 job 目录（双派发 / 双租约 / 结果回错家）或多份 worker 抢同一份 hub
    // 队列里的活，正是本仓最怕的串味。旧实例只能被显式换代接管
    // （hub.ts::supersedeLegacyInstances，在启动共享实例时收掉）。
    case 'hubServer':
    case 'cloudflared':
      if (c) {
        warn(
          `[console] ${key}[${c}] 是旧形状的每课实例（共享实例已接管该角色）——` +
            '不再重建；启动共享 hub 时会自动停止并清账',
        )
        return null
      }
      return key === 'hubServer' ? hubServerSpec(cfg) : cloudflaredSpec(cfg, entry)
    // 共享本机 worker（2026-09-19）：一个进程服务所有课程，spec 与**课程无关**
    // （领到哪门课的 job 就干哪门课的活）——所以重建就是重建同一份 spec。
    case 'localWorker':
      if (c) {
        warn(
          `[console] localWorker[${c}] 是旧形状的每课 worker（共享实例已接管该角色）——` +
            '不再重建；启动共享实例时会自动停止并清账',
        )
        return null
      }
      return localWorkerSpec(cfg, venv)
    // 共享 trainer（2026-09-19 / R3-5）：一个进程服务所有课程，spec 与**课程无关**
    // （课程由 `--traj-root` 发现，机器侧旋钮住 rl-config）——所以重建就是重建同一份 spec。
    case 'trainingLoop':
      if (c) {
        // 旧形状的每课条目（`trainingLoops[<课>]`）**拒重建**：它与共享实例服务同一件事，
        // 用共享 spec 把一门课的名字重新拉起一个进程 = 两套调度器抢同一批 traj
        // （正是单实例锁要防的那件事）。旧实例只能被**显式换代接管**
        // （hub.ts::supersedeLegacyInstances，在启动共享 trainer 时收掉）。
        warn(
          `[console] trainingLoop[${c}] 是旧形状的每课 trainer（共享实例已接管该角色）——` +
            '不再重建；启动共享 trainer 时会自动停止并清账',
        )
        return null
      }
      return trainerServeSpec(cfg, venv)
  }
}
