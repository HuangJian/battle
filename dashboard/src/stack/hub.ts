/** hub.ts — 基建组件启动步骤 + 冒烟门禁 + Kaggle 交互预演。职责拆分自
 *  tools/hub-start.ts（DECISIONS §339/§340 行为不变）；组件 spec 构造统一在
 *  specs.ts（DECISIONS §349），本层只做编排（检查→spawn→等就绪）。
 */

import { openSync, closeSync, readSync, readFileSync, readdirSync, statSync, unlinkSync } from 'fs'
import path from 'path'
import { LOG_DIR, fmtStamp } from '../core/paths'
import { httpOk, killPid, pidAlive, portListen, waitUntil } from '../core/net'
import {
  entryForCourse,
  loadRegistry,
  pidHolderOf,
  saveAnyComponent,
  saveComponent,
  saveCourseComponent,
  clearAnyComponent,
  scopeOf,
  type SharedComponent,
} from '../core/registry'
import { launchSpec, portOwnedBy, portOwnerPids, spawnBg } from '../core/proc'
import { writeRemoteHubUrl } from '../core/config'
import { fail, info, log, ok, warn } from '../core/log'
import { monitorTouch } from '../core/reload-touch'
import {
  HUB_SERVER_ENTRY,
  HUB_SERVER_LOG,
  SELF_NODE_ENTRY,
  TRAINER_SERVE_ENTRY,
  TRAINER_SERVE_LOG,
  cfTunnelArgs,
  hubServerSpec,
  resolveCfTunnel,
  resolveCloudflaredBin as specsResolveCloudflaredBin,
  selfNodeSpec,
} from './specs'
import {
  type ComponentIdentity,
  identityDetail,
  probeHubIdentity,
  probeSelfNodeIdentity,
  probeTrainerIdentity,
} from '../core/identity'
import { sharedHubPort, sharedHubUrl, sharedTunnelMetricsPort } from '../core/slots'
import type { Registry, RegistryEntry, RlConfig } from '../core/types'

// ──────────────────────────────────────────────────── cloudflared 辅助 ──────────────────────────

function extractCfUrls(logPath: string): string[] {
  try {
    return readFileSync(logPath, 'utf-8').match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/g) ?? []
  } catch {
    return []
  }
}

/** cloudflared 本地 metrics /ready：200 = edge 连接已注册（隧道建立）。
 *  纯本机检查——用它判定"隧道死活"，避免 hub 出网劣化造成假阴性。 */
async function tunnelEdgeReady(metricsPort: number | undefined): Promise<boolean> {
  if (!metricsPort) return false
  return httpOk(`http://127.0.0.1:${metricsPort}/ready`, '', 3000)
}

// ────────────────────────── 健康谓词 ──────────────────────────

export async function selfNodeHealthy(cfg: RlConfig): Promise<boolean> {
  if (!(await portListen(cfg.rl.agent_port))) return false
  const selfKey = cfg.nodes.find((n) => n.id === 'self')?.authKey ?? ''
  return httpOk(`http://127.0.0.1:${cfg.rl.agent_port}/v1/ping`, selfKey)
}

export async function hubServerHealthy(cfg: RlConfig): Promise<boolean> {
  const port = sharedHubPort(cfg)
  if (!(await portListen(port))) return false
  return httpOk(`http://127.0.0.1:${port}/ping`, cfg.rl.remote_token)
}

// ────────────────────────── 端口回收（2026-09-17 事故修复） ──────────────────────────

/** reclaimPort 的可注入依赖（测试用；默认走 OS 进程表 / 真实 kill / 真实探测）。 */
export interface ReclaimPortIO {
  ownerPids?: (port: number) => number[]
  kill?: (pid: number) => Promise<unknown>
  listening?: (port: number) => Promise<boolean>
}

/** 杀掉端口上的幸存占用者，等端口真正释放；返回被回收的 PID 清单。
 *
 *  **为什么必须有这一层**（2026-09-17 事故：hub-server 重启死锁，用户「手动重启失败」）：
 *  组件健康检查失败 ⇒ 控制台「启动」spawn 新实例，但**旧实例还活着占着端口**
 *  （孤儿 / 登记丢失 / 控制台重启竞态留下的僵尸）⇒ python 侧的双监听守卫
 *  （`remote/_port_guard.ensure_port_free`）拒绝启动 ⇒ 新进程秒退 ⇒ 控制台报
 *  「启动即退出」。而那个幸存者可能正处于**只有重启才能清除**的状态——hub-server 的
 *  D9 闭锁（127.0.0.1 连续 5 次鉴权失败封 3600s，封禁只住进程内存）就是典型：
 *  重启是唯一的解药，而重启恰好被它自己占着的端口挡死 = 死锁，只能手动杀进程。
 *
 *  **调用契约：只在健康检查已判定组件不可用时调用**（`stepSelfNode`/`stepHubServer`
 *  都在这之后）。健康且可用的组件在上层就被短路复用了，端口绝不会被回收。
 *  与 cloudflared 的 `supersedeSlotTunnels` 同族：同一资源（同槽 = 同端口）只允许
 *  一个活实例，换代时先清口再起。
 */
export async function reclaimPort(port: number, io: ReclaimPortIO = {}): Promise<number[]> {
  // 永不回收 console 自己（它可能正好是这个端口上的某个客户端）。
  // 清单 = 「决定回收」的占用者（不因单次 kill 抛错就漏记——已死/权限不足同样要
  // 计入，且必须等端口真正释放）。
  const struck = (io.ownerPids ?? portOwnerPids)(port).filter((pid) => pid !== process.pid)
  for (const pid of struck) {
    warn(
      `端口 ${port} 被幸存进程 (PID ${pid}) 占用——先回收再启动` +
        '（否则新实例会被双监听守卫拒绝，控制台只会看到「启动即退出」）',
    )
    try {
      await (io.kill ?? killPid)(pid)
    } catch {
      /* 已死/权限不足：交给下面的释放探测判定 */
    }
  }
  if (struck.length > 0) {
    // 端口释放以探测为准，不做固定等待。
    await waitUntil(async () => !(await (io.listening ?? portListen)(port)), 5000, 200)
  }
  return struck
}

// 端口归属判定住 `core/proc.ts::portOwnedBy`（唯一实现，spec 与启动步骤共用）——
// 本文件不再自带一份，避免又一次「同名两份实现」的漂移。

// ────────────────────────── 组件步骤 ──────────────────────────

/** `stepSelfNode` 的注入面（单测用；默认真实探测 / 真实账本写入）。 */
export interface StepSelfNodeIO {
  healthy?: (cfg: RlConfig) => Promise<boolean>
  probePidOf?: (cfg: RlConfig) => Promise<number | null>
  loadReg?: () => Registry
  save?: (entry: RegistryEntry) => void
}

/** 「已在运行」分支也要对齐账本（2026-10-10 事故的第 ② 条根因）。
 *
 *  早退（健康检查通过）过去**什么都不写**，于是账本里留的是上一代的 pid —— 控制台「明知 8443 在应答
 *  （还验了 authKey），却不知道是谁在应答」。这里用**组件自报 pid**（`/v1/ping` 的 `pid`）对齐。
 *
 *  不变量：写之前仍过 `pidHolderOf`（跨课错配不放松，2026-09-17 前科）；拿不到自报 pid / 已经一致 /
 *  被别人认领 ⇒ **一个字都不改**（没证据就不动账本，是本模块的纪律）。
 *  返回修正后的 pid（没修 = null），便于调用方与用例下判据。
 *
 *  与看护器路径（`exit-watchdog::resolveLivePid`）的关系：这条在**动作路径**上收敛（操作员点「启动」
 *  立刻对齐），那条在**监督路径**上收敛（没人点按钮也会在 ~2 个看护周期内跟上）。两者共用同一个
 *  `ProcSpec.probePid`，没有第二份 pid 来源。 */
export async function syncSelfNodeLedger(
  cfg: RlConfig,
  io: StepSelfNodeIO = {},
): Promise<number | null> {
  const askSelf =
    io.probePidOf ?? (async (c: RlConfig) => (await selfNodeSpec(c).probePid?.()) ?? null)
  let pid: number | null
  try {
    pid = (await askSelf(cfg)) ?? null
  } catch {
    return null
  }
  if (pid === null) return null
  const reg = (io.loadReg ?? loadRegistry)()
  const entry = entryForCourse(reg, 'selfNode', scopeOf('selfNode'))
  if (entry?.pid === pid) return null // 已对齐（稳态：不必每一拍写盘）
  const holder = pidHolderOf(reg, { key: 'selfNode', course: '' }, pid)
  if (holder) {
    warn(
      `[console] self-node 自报 PID ${pid} 已被 ${holder.key}` +
        `${holder.course ? `[${holder.course}]` : ''} 认领 → 不写账本` +
        '（跨课错配比不修更糟；请人工核对两条登记）',
    )
    return null
  }
  const next: RegistryEntry = entry
    ? { ...entry, pid }
    : { pid, entry: SELF_NODE_ENTRY, startedAt: Date.now() }
  // 注意：**不动** `error` / `exitAt` —— 「意外退出」标记归看护器的自愈路径清（exit-watchdog）。
  ;(io.save ?? ((e: RegistryEntry) => saveComponent('selfNode', e)))(next)
  info(`self-node 账本 pid 修正 ${entry?.pid ?? '(无)'} → ${pid}（换代接管）`)
  return pid
}

// ────────────────────────── 接管（plan/dashboard-orphan-adoption §5） ──────────────────────────

/** 接管结果（三态；`conflict` 与「不存在」是两件事：一个是有人占着但身份不明，一个是没人跑）。 */
export type AdoptStatus = 'managed' | 'adopted' | 'conflict'

export interface AdoptResult {
  status: AdoptStatus
  pid: number | null
  /** `conflict` 的人话原因；null = 没冲突。 */
  reason: string | null
  /** 身份事实摘要（进卡片 detail / 动作回显）。 */
  detail: string | null
}

/** 接管的可注入面（单测用；默认真实探测 + 真账本 + 真落盘）。 */
export interface AdoptIO {
  identity?: (cfg: RlConfig) => Promise<ComponentIdentity> | ComponentIdentity
  loadReg?: () => Registry
  save?: (entry: RegistryEntry) => void
}

function conflict(identity: ComponentIdentity, reason?: string): AdoptResult {
  return {
    status: 'conflict',
    pid: identity.pid,
    reason: reason ?? identity.reason ?? '身份不可证',
    detail: identityDetail(identity),
  }
}

/** 把「已在服务、但账本没登记」的 self-node 写进账本（**不重启、不丢作业**）。
 *
 *  为什么先于启动动作：self-node 的换代可以由**控制台之外**发起（`/v1/restart` 交接），
 *  而旧动作层的「已在运行」早退分支只印一行就走 —— 账本永远停在上一代 pid，界面就永远是
 *  「未启动」。接管成功 = 新 pid + 启动时刻落盘，卡片从「未接管」变「已接管」。
 *
 *  `managed` 与 `adopted` 分开是因为**动作回显不同**：「已在运行」不需要告诉人「我接管了」。
 */
export async function adoptSelfNode(cfg: RlConfig, io: AdoptIO = {}): Promise<AdoptResult> {
  const identity = await (io.identity ?? probeSelfNodeIdentity)(cfg)
  if (identity.pid === null || identity.reason !== null) return conflict(identity)
  const reg = (io.loadReg ?? loadRegistry)()
  const entry = entryForCourse(reg, 'selfNode', '')
  if (entry?.pid === identity.pid)
    return { status: 'managed', pid: identity.pid, reason: null, detail: identityDetail(identity) }
  const holder = pidHolderOf(reg, { key: 'selfNode', course: '' }, identity.pid)
  if (holder)
    return conflict(
      identity,
      `自报 PID ${identity.pid} 已被 ${holder.key}${holder.course ? `[${holder.course}]` : ''} 认领`,
    )
  const next: RegistryEntry = {
    ...entry,
    pid: identity.pid,
    entry: entry?.entry ?? SELF_NODE_ENTRY,
    startedAt: identity.startedAt ?? entry?.startedAt ?? Date.now(),
  }
  ;(io.save ?? ((e: RegistryEntry) => saveComponent('selfNode', e)))(next)
  info(`self-node 已接管（PID ${identity.pid}，账本已登记）`)
  return { status: 'adopted', pid: identity.pid, reason: null, detail: identityDetail(identity) }
}

/** 把「已在服务、但账本没登记」的 hub 写进账本。
 *
 *  与 self-node 同型，但**证据来自 `/admin/identity`**（旧 hub 没有这个端点 ⇒ conflict，不猜 pid）：
 *  猜 pid 的代价是拿一个可能属于别的程序的 pid 去写账本、再在下次「停止」时杀掉它。
 */
export async function adoptHubServer(cfg: RlConfig, io: AdoptIO = {}): Promise<AdoptResult> {
  const identity = await (io.identity ?? probeHubIdentity)(cfg)
  if (identity.pid === null || identity.reason !== null) return conflict(identity)
  const reg = (io.loadReg ?? loadRegistry)()
  const entry = entryForCourse(reg, 'hubServer', '')
  if (entry?.pid === identity.pid)
    return { status: 'managed', pid: identity.pid, reason: null, detail: identityDetail(identity) }
  const holder = pidHolderOf(reg, { key: 'hubServer', course: '' }, identity.pid)
  if (holder)
    return conflict(
      identity,
      `自报 PID ${identity.pid} 已被 ${holder.key}${holder.course ? `[${holder.course}]` : ''} 认领`,
    )
  const next: RegistryEntry = {
    ...entry,
    pid: identity.pid,
    course: '',
    entry: entry?.entry ?? HUB_SERVER_ENTRY,
    url: entry?.url ?? `http://127.0.0.1:${sharedHubPort(cfg)}`,
    log: entry?.log ?? HUB_SERVER_LOG,
    startedAt: identity.startedAt ?? entry?.startedAt ?? Date.now(),
  }
  ;(io.save ?? ((e: RegistryEntry) => saveCourseComponent('hubServer', '', e)))(next)
  info(`hub-server 已接管（PID ${identity.pid}，账本已登记）`)
  return { status: 'adopted', pid: identity.pid, reason: null, detail: identityDetail(identity) }
}

/** 把「锁 + 心跳都对得上」的共享 trainer 写进账本。
 *
 *  没有这层时，锁被孤儿持有时启动动作只能回「先停掉它（或删除该锁文件）」——一句教用户去命令行
 *  的话。现在两条出路都在 UI 上：能证明身份 ⇒ 接管；证明不了 ⇒ 「重启」（`actions/restart.ts`）。
 */
export async function adoptTrainer(cfg: RlConfig, io: AdoptIO = {}): Promise<AdoptResult> {
  const identity = await (io.identity ?? (() => probeTrainerIdentity()))(cfg)
  if (identity.pid === null || identity.reason !== null) return conflict(identity)
  const reg = (io.loadReg ?? loadRegistry)()
  const entry = entryForCourse(reg, 'trainingLoop', '')
  if (entry?.pid === identity.pid)
    return { status: 'managed', pid: identity.pid, reason: null, detail: identityDetail(identity) }
  const holder = pidHolderOf(reg, { key: 'trainingLoop', course: '' }, identity.pid)
  if (holder)
    return conflict(
      identity,
      `PID ${identity.pid} 已被 ${holder.key}${holder.course ? `[${holder.course}]` : ''} 认领`,
    )
  const next: RegistryEntry = {
    ...entry,
    pid: identity.pid,
    course: '',
    entry: entry?.entry ?? TRAINER_SERVE_ENTRY,
    log: entry?.log ?? TRAINER_SERVE_LOG,
    startedAt: identity.startedAt ?? entry?.startedAt ?? Date.now(),
  }
  ;(io.save ?? ((e: RegistryEntry) => saveCourseComponent('trainingLoop', '', e)))(next)
  info(`共享 trainer 已接管（PID ${identity.pid}，账本已登记）`)
  return { status: 'adopted', pid: identity.pid, reason: null, detail: identityDetail(identity) }
}

/** self-node（sampler-agent）步骤。 */
export async function stepSelfNode(cfg: RlConfig, io: StepSelfNodeIO = {}): Promise<void> {
  log('检查 self-node (sampler-agent)...')
  if (await (io.healthy ?? selfNodeHealthy)(cfg)) {
    ok(`self-node 已在运行 (port ${cfg.rl.agent_port})`)
    // 「已在运行」不再只印一行就走：账本里的 pid 可能是上一代（2026-10-10 事故）。
    // 对齐失败（自报 pid 拿不到）⇒ 交给看护器的第二事实源，不在这里猜。
    await syncSelfNodeLedger(cfg, io)
    return
  }
  log('启动 self-node...')
  // 端口回收（必须在 spawn 前，契约见 reclaimPort）：健康检查已失败 ⇒ 端口上的
  // 幸存者不可用，先清口再起，否则新实例撞 EADDRINUSE 秒退。
  await reclaimPort(cfg.rl.agent_port)
  const spec = selfNodeSpec(cfg)
  const r = launchSpec(spec)
  saveComponent('selfNode', { pid: r.pid, entry: SELF_NODE_ENTRY, startedAt: Date.now() })
  monitorTouch()
  if (await waitUntil(() => selfNodeHealthy(cfg), 30000)) {
    ok(`self-node 启动成功 (port ${cfg.rl.agent_port}, PID ${r.pid})`)
  } else {
    fail('self-node 启动失败（30s 内健康检查未通过，见 tmp/sampler-agent.log）')
    throw new Error('self-node 启动失败')
  }
}

/** 共享 hub-server 步骤（**一个进程服务所有并行课程**，2026-09-18）。
 *
 *  课程表不再由控制台给：hub 扫 `tmp/<课>/remote-jobs` 自己发现（`--discover`），所以
 *  「先起 hub、后开第二门课」零注册、零重启，也不会出现「漏注册 ⇒ 那门课永久饿死而
 *  表面训练正常」。控制台只负责启停与观察。 */
export async function stepHubServer(cfg: RlConfig): Promise<void> {
  const port = sharedHubPort(cfg)
  log('检查共享 hub-server...')
  if (await hubServerHealthy(cfg)) {
    ok(`hub-server 已在运行 (port ${port})`)
    return
  }
  // 换代接管（必须在 spawn 前）：旧形状是「每课一个 hub」，而它们与共享实例服务的是
  // **同一个角色**（同一棵 job 目录树）——两个都在跑就是两个进程读同一份 remote-jobs：
  // 双派发、双租约、结果回错家。
  const superseded = await supersedeLegacyInstances('hubServer')
  if (superseded.length > 0) ok(`已接管旧形状的每课 hub（原属 ${superseded.join('、')}）`)
  // 端口回收（必须在 spawn 前，2026-09-17 事故）：健康检查已失败 ⇒ 端口上的幸存者
  // （孤儿 / 登记丢失 / 处于 D9 内存封禁态）不可用，而 python 侧的双监听守卫
  // （remote/_port_guard.ensure_port_free）会拒绝新实例——不回收就是重启被自己的
  // 守卫挡死：新进程秒退，控制台报「启动即退出」，只能手动杀进程。
  await reclaimPort(port)
  log('启动共享 hub-server...')
  const spec = hubServerSpec(cfg)
  const r = launchSpec(spec)
  // 登记固定走 `''` 槽（共享实例不属于任何单门课；槽归一化唯一归宿
  // = core/registry.ts::scopeOf）。
  saveAnyComponent('hubServer', '', {
    pid: r.pid,
    entry: HUB_SERVER_ENTRY,
    course: '',
    log: spec.log,
    url: `http://127.0.0.1:${port}`,
    // 启动时刻：接管对账（`server.ts::reconcileWatch`）判「这个进程跑的是不是旧码」靠它。
    startedAt: Date.now(),
  })
  monitorTouch()
  // Python 冷启动（import 链）可达 10s+，以 /ping 探测为准，上限 45s
  if (await waitUntil(() => hubServerHealthy(cfg), 45000)) {
    ok(`hub-server 启动成功 (port ${port}, PID ${r.pid})`)
  } else {
    fail(`hub-server 启动失败（45s 内未就绪，见 ${spec.log}）`)
    throw new Error('hub-server 启动失败')
  }
}

/** 同槽位隧道接管（2026-09-14 事故修复）：槽位是端口独占单位（同 slot = 同 hub 目标），
 *  绝不允许两门课程的隧道同时占同一槽。某课程停训后残留的存活隧道（如 c6-chip）会
 *  长期占死该槽 metrics 端口——新课程隧道 `--metrics` bind 失败即退（"Only one usage
 *  of each socket address"）→ 控制台「启动失败」。启动新隧道前，先杀掉并清账同槽位
 *  其它课程的存活隧道，保证「启动即就绪」。
 *
 *  返回被接管课程的清单（日志/测试断言用）；异槽位 / 同课自身条目不动。
 *
 *  ⚠ 2026-09-17 事故修正：原本 `if (!pidAlive(ent.pid)) continue` —— **死 pid 直接跳过**，
 *  作者意图是"死进程没什么可杀"，但**清账也被一起跳过了** ⇒ 陈旧条目从此永不清除
 *  （实测：09-14 的 `cloudflared[x2-acbc]` 条目活到今天），并继续在**账本层**占住该槽的
 *  名义所有权。端口一旦被后来的课程接手，它就变成"PID 已死、服务仍在应答"的**幽灵**：
 *  看门狗每周期刷屏（8s 一条），且因 specPort 认不出 cloudflared 端口而修不了账。
 *  ⇒ 死进程不需要 kill，但**账必须清**。 */
export async function supersedeLegacyInstances(key: SharedComponent): Promise<string[]> {
  const struck: string[] = []
  const reg = loadRegistry()
  const maps = {
    hubServer: reg.hubServers,
    cloudflared: reg.cloudflareds,
    trainingLoop: reg.trainingLoops,
    localWorker: reg.localWorkers,
  } as const
  const map = maps[key] ?? {}
  for (const [owner, ent] of Object.entries(map)) {
    if (!owner) continue // `''` = 共享实例自己（唯一合法的槽）
    if (!pidAlive(ent.pid)) {
      warn(
        `旧形状的 ${key}[${owner}] 条目（PID ${ent.pid} 已消失）——清账（共享实例接管；` +
          '死进程无需 kill，但账必须清，否则它在账本层永久占着同一个角色）',
      )
      clearAnyComponent(key, owner)
      struck.push(owner)
      continue
    }
    warn(`旧形状的 ${key}[${owner}] 仍在运行（PID ${ent.pid}）——停止它，改由共享实例承担`)
    await killPid(ent.pid)
    clearAnyComponent(key, owner)
    struck.push(owner)
  }
  return struck
}

/** 复用 / 重建既有隧道的**判据表**（纯函数；`edgeReady` 由调用方探，本函数只下结论）。
 *
 *  ★★ 硬不变式（2026-11-19 用户强烈指令）：**edge 在线的隧道永远复用，绝不重建**。
 *  原因与取舍都反着来的：quick tunnel 的域名是**一次性凭据**，杀进程重新申请就换名 ⇒ 所有把
 *  hub url 写死在 notebook cell / 配置 / 已部署节点里的服务**立刻失联**，而且改不回来（CF 不允许
 *  重新领取同一 hostname）。所以「重启隧道」不是一次本机操作，是一次**全网断连**。
 *
 *  历史两刀都栽在这条线上：
 *   · 旧码 `edgeReady || 穿隧道 ping` 短路或 ⇒ 从不看 origin，回源写成 `localhost`（Go 解析成
 *     `::1`）的旧隧道在代码修好后仍被复用（「改了代码没生效」）；
 *   · 上一刀改成「origin/选项不一致就杀旧起新」——**从一个坑跳进另一个更深的坑**：它会把一条
 *     edge 健康、正服务全网的隧道主动杀掉换域名。
 *
 *  现在的分工：`drift` **只报警不重启**（`origin` 排第一：回源错了，edge 再健康也是把流量送进
 *  refused）；只有 `edge` 掉线（此时这条隧道本来就没路了，没有可保的域名）才重建。
 *  想应用新的 spawn 参数 ⇒ 由**人**显式「停止 + 启动」两步，并自行通知各处改 hub_url。 */
export function tunnelReuse(
  prev: Pick<RegistryEntry, 'cfProtocol' | 'cfEdgeIp' | 'originUrl'>,
  want: { origin: string; protocol: string; edgeIp: string },
  edgeReady: boolean,
): { act: 'reuse' | 'respawn'; drift: 'origin' | 'options' | null } {
  // 旧条目没有 `originUrl`（当时不记）⇒ 按「未知」报警，但**不**因此重启。
  const drift: 'origin' | 'options' | null =
    (prev.originUrl ?? '') !== want.origin
      ? 'origin'
      : (prev.cfProtocol ?? 'auto') !== want.protocol || (prev.cfEdgeIp ?? 'auto') !== want.edgeIp
        ? 'options'
        : null
  // edge 走了 = 这条隧道已无路可走（域名此刻也拿不到流量），重建不额外损失什么。
  if (!edgeReady) return { act: 'respawn', drift }
  return { act: 'reuse', drift }
}

/** 共享**单**隧道步骤（3 次申请重试；URL 以日志输出为触发）。
 *
 *  一条隧道指向共享 hub 端口——它同时服务所有并行课程（hub 按 path 里的 job_id 路由）。
 *  旧形状「每课一条隧道 + 同槽位接管」随之消失：不同隧道回源同一 hub 只是多几份出网状态，
 *  还额外招来 2026-09-17 那个事故（隧道回源把云端流量归成 127.0.0.1，D9 闭锁连坐训练主循环）。 */
export async function stepCloudflared(cfg: RlConfig, noTunnel = false): Promise<string> {
  log('检查 cloudflared tunnel（共享单隧道）...')
  if (noTunnel) {
    info('已指定 --no-tunnel——跳过隧道（Kaggle 路径本轮不验证）')
    return ''
  }
  const prev = entryForCourse(loadRegistry(), 'cloudflared', '')
  const cfBin = specsResolveCloudflaredBin()
  if (!cfBin) {
    fail('cloudflared 不在 PATH 中——Kaggle 无法接入（安装 cloudflared，或显式 --no-tunnel 跳过）')
    throw new Error('cloudflared 未安装')
  }

  // 已有登记的隧道：**只要 edge 在线就复用**，无论回源/选项是否有漂移（漂移只报警）。
  // 2026-11-19：上一刀在这里「发现 origin 不一致就杀旧起新」，结果一次心跳式重启把域名换掉，
  // 所有连着旧 hub url 的服务同时失联 —— 用户明确禁止。安全侧改成「保域名优先」：
  // 隧道是本机与全网之间的**唯一凭据**，杀了就等于断了所有人，而换域名是不可逆的。
  const wantTunnel = resolveCfTunnel(cfg)
  const hubPort = sharedHubPort(cfg)
  const wantOrigin = `http://127.0.0.1:${hubPort}`
  if (prev && pidAlive(prev.pid) && prev.url) {
    const url = prev.url
    const edgeReady = await tunnelEdgeReady(prev.metrics)
    const { act, drift } = tunnelReuse(
      prev,
      { origin: wantOrigin, protocol: wantTunnel.protocol, edgeIp: wantTunnel.edgeIp },
      edgeReady,
    )
    if (drift === 'origin') {
      warn(
        `隧道回源与登记不一致（${prev.originUrl || '未登记'} → ${wantOrigin}）——` +
          '**不重启**（重启会换域名、断掉所有已部署节点）；请只读取证，确需生效由人显式' +
          '「停止隧道 → 启动隧道」并通知各处改 hub_url',
      )
    } else if (drift === 'options') {
      warn(
        `隧道选项与登记不一致（${prev.cfProtocol ?? 'auto'}/${prev.cfEdgeIp ?? 'auto'} → ` +
          `${wantTunnel.protocol}/${wantTunnel.edgeIp}）——**不重启**，新选项下次自然启动才生效`,
      )
    }
    if (act === 'reuse') {
      ok(`cloudflared 已在运行（edge 在线，复用现有域名）: ${url}`)
      return url
    }
    warn(
      'cloudflared 进程存在但 **edge 未连接**（该隧道已无路可走）——重建；' +
        '⚠ 域名会变，外部节点需重新填 hub_url',
    )
    await killPid(prev.pid)
  }

  // 共享单隧道：一个 metrics 口（槽位 0 的 metrics）+ 一个 hub 目标端口（`hubPort` 已在
  // 复用判定之前算好——回源地址比对要用它）。
  const metricsPort = sharedTunnelMetricsPort(cfg)
  // 换代接管：旧形状「每课一条隧道」全部收掉（服务的是同一件事），否则新隧道 `--metrics`
  // 会与它们在同一个口上撞车（bind 失败即退），而幸存者的 200 还会被当成新隧道的就绪。
  const superseded = await supersedeLegacyInstances('cloudflared')
  if (superseded.length > 0) ok(`已接管旧形状的每课隧道（原属 ${superseded.join('、')}）`)
  // 端口回收（必须在 spawn 前，2026-09-17 同族修复）：cloudflared 是**第三方二进制**，
  // 没法在它内部装实例锁（hub/worker 是 python 自己拿 `O_CREAT|O_EXCL`），所以控制台侧的
  // 回收就是它唯一的一道闸。supersede 只看得见**账本里**的旧隧道，挡不住孤儿/登记丢失/
  // 控制台重启竞态留下的幸存者；而 metrics 端口既是 `--metrics` 的 bind 目标、又是后面
  // `/ready` 的探测目标，被幸存者占着会同时造成「新隧道 bind 失败」与「就绪读到别人的隧道」。
  const reclaimed = await reclaimPort(metricsPort)
  if (reclaimed.length > 0) ok(`已回收 metrics 端口 ${metricsPort} 的幸存占用者`)
  let url: string | null = null
  let procPid = 0
  let cfLog = ''
  for (let attempt = 1; attempt <= 3; attempt++) {
    log(`启动 cloudflared tunnel（第 ${attempt}/3 次尝试）...`)
    cfLog = path.join(LOG_DIR, `cloudflared-${fmtStamp()}-a${attempt}.log`)
    const r = spawnBg(
      [
        cfBin,
        'tunnel',
        '--url',
        // ★ 必须是 127.0.0.1，不能写 `localhost`：cloudflared 是 Go 二进制，`localhost`
        //   在本机解析出 `::1` 后**直接拨 IPv6 回环**，而 hub 只绑 `127.0.0.1` ⇒ 每条经隧道的
        //   请求都吃 `dial tcp [::1]:8787: connectex: refused`，CF 把 502 回给节点。
        //   2026-11-19 DSW 现场：公网 10 发 8 个 502、cloudflared 日志 1080 条 origin 不可达。
        `http://127.0.0.1:${hubPort}`,
        '--metrics',
        `127.0.0.1:${metricsPort}`,
        '--logfile',
        cfLog,
        // M1：隧道协议/边缘 IP（唯一来源 cfTunnelArgs——与 cloudflaredSpec 两半同步）。
        ...cfTunnelArgs(cfg),
      ],
      { log: cfLog },
    )
    procPid = r.pid
    saveAnyComponent('cloudflared', '', {
      pid: r.pid,
      log: cfLog,
      metrics: metricsPort,
      course: '',
      cfProtocol: wantTunnel.protocol,
      cfEdgeIp: wantTunnel.edgeIp,
      // M2：把回源地址钉进账本——下一次启动靠它判「这条隧道拨的还是不是我们要的地址」。
      originUrl: wantOrigin,
    })
    monitorTouch()

    // URL 以 cloudflared 日志输出为触发（取最后一个），单次上限 45s
    await waitUntil(
      async () => {
        const urls = extractCfUrls(cfLog)
        if (urls.length > 0) {
          url = urls[urls.length - 1]
          return true
        }
        if (!pidAlive(procPid)) return true // 提前退出，外层报错
        return false
      },
      45000,
      1000,
    )
    if (url) break
    fail(`第 ${attempt}/3 次尝试未获取 URL（quick Tunnel 申请超时/进程退出）— 见 ${cfLog}`)
    if (pidAlive(procPid)) await killPid(procPid)
    if (attempt < 3) await Bun.sleep(3000)
  }

  if (!url || !procPid) {
    fail(
      'cloudflared tunnel URL 获取失败（3 次尝试均未通过）——判定启动失败；基础设施保留，稍后重跑即可复用',
    )
    throw new Error('cloudflared tunnel URL 获取失败')
  }

  saveAnyComponent('cloudflared', '', {
    pid: procPid,
    url,
    log: cfLog,
    metrics: metricsPort,
    course: '',
    cfProtocol: wantTunnel.protocol,
    cfEdgeIp: wantTunnel.edgeIp,
    // M2：把回源地址钉进账本——下一次启动靠它判「这条隧道拨的还是不是我们要的地址」。
    originUrl: wantOrigin,
  })

  // 隧道死活以本地 /ready 为准（不依赖出网）；穿隧道 ping 失败只降级为警告。
  // 归属前置（2026-09-17）：必须确认 metrics 端口是**本进程**持有的，否则旧僵尸答的 200
  // 会被当成新隧道的就绪（见 core/proc.ts::portOwnedBy）。
  const edgeReady = await waitUntil(
    async () => (await portOwnedBy(procPid, metricsPort)) && (await tunnelEdgeReady(metricsPort)),
    20000,
    500,
  )
  if (!edgeReady) {
    fail(
      'cloudflared edge 连接未注册（20s）或 metrics 端口非本隧道持有——隧道未建立，' +
        '判定启动失败；基础设施保留，稍后重跑本脚本即可复用',
    )
    throw new Error('cloudflared edge 未注册')
  }
  const pingOk = await httpOk(`${url as string}/ping`, cfg.rl.remote_token, 8000)
  if (pingOk) ok(`cloudflared tunnel 已就绪: ${url as string}`)
  else
    warn(
      '隧道 edge 在线，但 hub 出网探测未通过（hub→CF 劣化）——Kaggle 入站路径不受影响，继续（预演阶段实测连通性）',
    )

  // URL 是**全局**事实（一条隧道服务所有课程）⇒ 写单键 `rl.remote_hub_url`。
  writeRemoteHubUrl(url)
  return url
}

// ────────────────────────── 冒烟门禁 ──────────────────────────

/** 节点可用性检测（并行 ping，报告 codeHash/cpus/agent 版本）。 */
export async function stepNodesCheck(cfg: RlConfig): Promise<void> {
  log('检查 rollout 节点可用性...')
  const enabled = cfg.nodes.filter((n) => n.enabled)
  const outcomes = await Promise.all(
    enabled.map(async (node) => {
      try {
        const resp = await fetch(`${node.url}/v1/ping`, {
          headers: { Authorization: `Bearer ${node.authKey}` },
          signal: AbortSignal.timeout(5000),
        })
        if (resp.status === 200) {
          const body = (await resp.json()) as Record<string, unknown>
          const ch = String((body.codeHash ?? '') as string).slice(0, 12)
          ok(
            `${node.id} 在线: codeHash=${ch}... cpus=${body.cpus as string} agent=${body.agentVersion as unknown as string}`,
          )
          return true
        } else if (resp.status === 401) {
          warn(`${node.id} 返回 401（authKey 可能不匹配）`)
        } else {
          warn(`${node.id} 不可达 (HTTP ${resp.status})`)
        }
      } catch {
        warn(`${node.id} 不可达（连接失败）`)
      }
      return false
    }),
  )
  if (outcomes.every(Boolean)) ok('所有 rollout 节点就绪')
  else warn('部分节点不可用，local 模式兜底')
}

/** 基础设施冒烟：hub 本地可达 + 隧道可达 + code.zip 可下载（硬门）。
 *  共享 hub/单隧道 ⇒ 与课程无关（旧签名的 course 参数已删：实测无调用者传它）。 */
export async function stepSmokeTest(
  cfg: RlConfig,
  cfUrl: string | null,
  noTunnel = false,
): Promise<void> {
  log('运行基础设施冒烟测试...')
  const hubOk = await httpOk(`${sharedHubUrl(cfg)}/ping`, cfg.rl.remote_token)
  if (!hubOk) {
    fail('hub-server 不可达')
    throw new Error('hub-server 不可达')
  }
  ok('hub-server 本地可达')

  if (noTunnel) {
    info('已指定 --no-tunnel——跳过隧道/code.zip 检查（Kaggle 路径本轮不验证）')
    return
  }
  if (!cfUrl) {
    fail('隧道 URL 缺失——Kaggle 无法接入')
    throw new Error('隧道 URL 缺失')
  }

  // 隧道判定分两级：穿隧道 ping 失败但 edge 在线 = hub 出网劣化 → 警告继续；
  // edge 未建立 = 隧道真死 → 硬失败。code.zip 走同一出网路径，ping 失败时跳过。
  const pingOk = await httpOk(`${cfUrl}/ping`, cfg.rl.remote_token, 10000)
  const edgeReady = pingOk
    ? true
    : await tunnelEdgeReady(entryForCourse(loadRegistry(), 'cloudflared', '')?.metrics)
  if (!pingOk && !edgeReady) {
    fail('cloudflared tunnel 不可达（edge 未建立）——Kaggle 无法连接')
    throw new Error('cloudflared tunnel 不可达')
  }
  if (pingOk) ok(`cloudflared tunnel 可达: ${cfUrl}`)
  else warn('隧道 edge 在线，但 hub 出网探测未通过——Kaggle 入站不受影响（code.zip 检查跳过）')
  if (!pingOk) return

  try {
    const resp = await fetch(`${cfUrl}/code`, {
      headers: { Authorization: `Bearer ${cfg.rl.remote_token}` },
      signal: AbortSignal.timeout(10000),
    })
    if (resp.status !== 200) {
      fail(`code.zip 不可下载（HTTP ${resp.status}）——Kaggle 初始化会失败`)
      throw new Error('code.zip 不可下载')
    }
    const len = resp.headers.get('content-length') ?? '0'
    ok(`code.zip 可下载 (${len} bytes) — Kaggle 可接入`)
  } catch (e) {
    if (e instanceof Error && e.message === 'code.zip 不可下载') throw e
    fail('code.zip 下载失败——Kaggle 初始化会失败')
    throw new Error('code.zip 下载失败', { cause: e })
  }
}

// ────────────────────────── TrainingLoop ──────────────────────────

/** 打印 logPath 中 offset 之后的新增行（尾部 lines 行）。 */
export function printLogTail(logPath: string, offset = 0, lines = 5): void {
  try {
    const size = statSync(logPath).size
    if (size <= offset) return
    const fh = openSync(logPath, 'r')
    const buf = Buffer.alloc(size - offset)
    readSync(fh, buf, 0, buf.length, offset)
    closeSync(fh)
    const tail = buf.toString('utf-8').split('\n').filter(Boolean).slice(-lines)
    for (const line of tail) info(line)
  } catch {
    /* log may not exist yet */
  }
}

/** 下架陈旧 pending job：TrainingLoop 不在运行时，队列里所有未完成 job 都来自
 *  已死运行——真 Kaggle worker 会白白烧 GPU 租约去领它们。删除 payload 容器文件
 *  使其不可被领取（hub_server.claimable_job_ids 以 find_payload 的存在性判定）；
 *  账本 job_pending 保留真实历史。 */
export function drainStaleJobs(jobRoot: string, jsonlPath: string): void {
  const pending = new Set<string>()
  const completed = new Set<string>()
  try {
    for (const line of readFileSync(jsonlPath, 'utf-8').split('\n')) {
      if (!line.trim()) continue
      try {
        const e = JSON.parse(line) as { event?: string; job_id?: string }
        if (e.event === 'job_pending' && e.job_id) pending.add(e.job_id)
        if (e.event === 'job_completed' && e.job_id) completed.add(e.job_id)
      } catch {
        /* skip bad line */
      }
    }
  } catch {
    /* no ledger yet */
  }
  let n = 0
  for (const jid of pending) {
    if (completed.has(jid)) continue
    const dir = path.join(jobRoot, jid)
    try {
      // 按前缀扫描而非硬编码单一名字：容器名由 nn-training/remote/protocol.py 的
      // PAYLOAD_NAME 决定（zip/deflate → tar.xz(3)，2026-09-10），硬编码 'payload.zip'
      // 的话 unlinkSync 恒抛 → 被下面的 catch 吞掉 → 陈旧 job 永不下架、真 worker
      // 白烧租约（正是本函数要防的事）。扫描可免疫后续再次改名。
      let removed = false
      for (const name of readdirSync(dir)) {
        if (!name.startsWith('payload.')) continue
        unlinkSync(path.join(dir, name))
        removed = true
      }
      if (removed) n++
    } catch {
      /* already gone */
    }
  }
  if (n > 0) info(`已下架 ${n} 个陈旧 pending job（来自已结束的运行，避免真 worker 空烧租约）`)
  else info('无陈旧 pending job')
}

/** baseline 之后的日志文本（字节偏移起读；无文件返回空串）。 */
function tailText(logPath: string, offset: number): string {
  try {
    const b = readFileSync(logPath)
    return b.toString('utf-8', Math.min(offset, b.length))
  } catch {
    return ''
  }
}

// ────────────────────────── BC 冒烟预演（BcLoop --smoke 专属，2026-09-13） ──────────────────────────

/** BC 冒烟预演：真 BC 课程 trainer/run_bc.py --smoke（REMOTE_PUSH_NODE=本机伪 GPU 节点）
 *  走全链 —— 语料采集（1 局 God-AI）→ 发布 kind=bc job → 伪节点**真 BC 训练**
 *  1 epoch → 回传落位 → 落位即作废退出（不覆盖 out、不归档、账本零污染）。
 *  三里程碑：published job → weights landed → BC SMOKE PASS + 进程退出。 */
export async function stepBcSmokeRehearsal(course: string, tlPid: number): Promise<void> {
  log('── BC 冒烟预演（BcLoop：语料采集 → kind=bc job → 伪 GPU 节点真 BC 训练 → 作废）──')
  const trainLog = path.join(LOG_DIR, course, 'training-loop.log')
  let baseline = 0
  try {
    baseline = statSync(trainLog).size
  } catch {
    /* 新课程 */
  }
  const tailSince = (): string => tailText(trainLog, baseline)

  // 1) 语料采集 + 发布（BC 采集 1 局 God-AI 为秒级；180s 预算含节点升级波）
  const published = await waitUntil(async () => tailSince().includes('published job'), 180000, 2000)
  if (!published) {
    fail('BcLoop 180s 内未发布 bc job——见 training-loop.log（语料采集/节点可用性）')
    printLogTail(trainLog, baseline)
    throw new Error('BC 预演失败：job 未发布')
  }
  ok('BcLoop 已采集语料并发布真 bc job')

  // 2) 等 BC 结果回传 + verify_and_land_bc 落位（伪节点含 torch 导入 + 1 epoch）
  const landed = await waitUntil(async () => tailSince().includes('weights landed'), 300000, 1000)
  if (!landed) {
    fail('300s 内未见 weights landed——推送/BC 训练/回传链路有断点')
    printLogTail(trainLog, baseline)
    throw new Error('BC 预演失败：结果未落位')
  }
  ok('BC 权重回传落位（push → 云端 BC 分支 → verify_and_land_bc 全通过）')

  // 3) 作废退出确认：BC SMOKE PASS 且进程干净退出
  const passed = await waitUntil(
    async () => tailSince().includes('BC SMOKE PASS') && !pidAlive(tlPid),
    120000,
    1000,
  )
  if (!passed) {
    fail('未确认 BC SMOKE PASS 退出（--smoke 应在落位后作废退出）')
    printLogTail(trainLog, baseline)
    throw new Error('BC 预演失败：作废退出未确认')
  }
  ok('BcLoop 已作废 smoke 轮并干净退出（不覆盖 out、不归档、账本零污染）')
}

// ────────────────────────── Kaggle 交互预演（--smoke-only 专属） ──────────────────────────

/** Kaggle 交互预演：真课程 TrainingLoop（--smoke）发布 job 后，用与 Kaggle notebook
 *  完全相同的 remote_worker 代码路径（--echo 冒烟回显，不跑 PPO）穿隧道完成
 *  claim→payload→code→result 一整趟，TrainingLoop 三重校验落位后识别 smoke 标记
 *  作废本轮并干净退出——it 不前进、账本零污染（DECISIONS §340）。 */
export async function stepKaggleRehearsal(course: string, tlPid: number): Promise<void> {
  log('── Kaggle 交互预演（push 模式：trainer 推送 → 本机伪 GPU 节点 echo）──')
  const trainLog = path.join(LOG_DIR, course, 'training-loop.log')

  // 日志基线 = 预演开始时刻（字节偏移），就绪判定只看本次产出。
  let baseline = 0
  try {
    baseline = statSync(trainLog).size
  } catch {
    /* 新课程 */
  }
  const tailSince = (): string => {
    try {
      const b = readFileSync(trainLog)
      return b.toString('utf-8', Math.min(baseline, b.length))
    } catch {
      return ''
    }
  }

  // 1) 等 TrainingLoop 发布 job 并推送（输出触发；真实 rollout 收集需 ~20-60s）
  const published = await waitUntil(async () => tailSince().includes('published job'), 180000, 2000)
  if (!published) {
    fail('TrainingLoop 180s 内未发布 job——见 training-loop.log')
    throw new Error('Kaggle 预演失败：job 未发布')
  }
  ok('TrainingLoop 已发布真 job 并推送')

  // 2) 等 push 节点回显结果被三重校验落位
  const landed = await waitUntil(async () => tailSince().includes('weights landed'), 120000, 1000)
  if (!landed) {
    fail('120s 内未见 weights landed——push/echo/落位链路有断点')
    printLogTail(trainLog, baseline)
    throw new Error('Kaggle 预演失败：结果未落位')
  }
  ok('三重校验落位（HUB 推 → worker_server echo 回显 → verify_and_land 全通过）')

  // 作废确认双信号（满足其一即可）：日志出现作废标记，或 --smoke 进程干净退出
  //（ALL DONE）。旧判据只认"作废标记 && 进程已退"，而 p4 系课程的作废文案
  // 是 GBK 乱码化中文 + 退出路径带 "ALL DONE"，180s 预演实测会假阴性。
  const voidMark = (): boolean =>
    tailSince().includes('冒烟回显已作废') ||
    tailSince().includes('result.smoke') ||
    tailSince().includes('ALL DONE')
  const voided = await waitUntil(
    async () =>
      (voidMark() && !pidAlive(tlPid)) || (voidMark() && tailSince().includes('ALL DONE')),
    120000,
    1000,
  )
  if (!voided) {
    fail('未确认作废退出（--smoke 应在作废本轮后退出）')
    printLogTail(trainLog, baseline)
    throw new Error('Kaggle 预演失败：作废退出未确认')
  }
  ok('TrainingLoop 已作废本轮并干净退出（it 不前进、无 iteration 事件，真训练零污染）')
}
