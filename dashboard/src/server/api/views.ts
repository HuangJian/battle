/** views.ts — 组件视图与节点视图组装（状态探测 → 视图对象）。 */
import { httpOk, pidAlive } from '../../core/net'
import {
  type ComponentIdentity,
  type IdentityIO,
  identityDetail,
  probeComponentIdentity,
  probeTrainerIdentity,
} from '../../core/identity'
import {
  componentScope,
  entryForCourse,
  loadRegistry,
  pidHolderOf,
  scopeOf,
} from '../../core/registry'
import type { Component, RlConfig } from '../../core/types'
import type { ComponentView, DiskFactsView, NodeView } from '../../web/view'
import { heartbeatAlive } from '../../core/trainer-heartbeat'
import { COMPONENT_LABELS, busy, componentBusy } from '../actions'
import { ALL_COMPONENTS, HEALTHY_PORTS } from './component-meta'
import { logTail, resolveComponentLog } from './logs'

/** cloudflared 健康判定（2026-09-18）：隧道进程在 ≠ 链路可用。
 *  hub（origin）不通 → 一律 false（黄点）；hub 通时再看隧道 /ping。
 *  无隧道 URL 时以 hub 探测为准。 */
export function cloudflaredHealthy(
  hubOk: boolean | null,
  tunnelOk: boolean | null,
): boolean | null {
  if (hubOk === false) return false
  if (tunnelOk !== null) return tunnelOk
  return hubOk
}

/** **共享/单例组件**的健康探测结果（key → 通不通；缺席 = 探不了/没在跑）。
 *
 *  与课程无关（hub / 隧道 / 采集 agent 都是单实例）且贵（hub 1.5s、隧道 2.5s 超时）
 *  ⇒ 进机群级 SWR 缓存（`snapshot-refresher.getFleetProbes`）。**结构**（存活/日志/作用域）
 *  留在 `componentViews` 里现算：动作后的第一帧要看到「刚启的进程 = running」，
 *  但不必为它的健康探测等一个超时窗口。 */
export type ComponentHealthMap = ReadonlyMap<Component, boolean | null>

/** trainer「有人在服务」的判据：账本 pid 活 ∧ 心跳不陈旧，**或** 锁 + 新鲜心跳自证。
 *
 *  第二半是 plan/dashboard-orphan-adoption §4 的推论：账本只记控制台 spawn 的那个 pid，
 *  孤儿/换代（trainer M8 的 `/v1/restart` 交接在控制台之外发起）的 serve 只能靠自证。
 *  不含它 ⇒ 卡片把正在跑的孤儿 trainer 画成「未启动」，而点「启动」却回 conflict——
 *  正是本 plan 要消掉的死局。判据与接管同源（`probeTrainerIdentity`），不另开一套。 */
function trainerServing(): boolean {
  if (heartbeatAlive()) return true
  try {
    return probeTrainerIdentity().reason === null
  } catch {
    return false
  }
}

/** 探一次共享/单例组件的健康（不落缓存；落缓存由机群级 SWR 负责）。 */
/** 健康探活的注入面（单测用；默认真实 `httpOk`）。 */
export interface ComponentHealthIO {
  probe?: (url: string, token: string, timeoutMs: number) => Promise<boolean>
}

export async function computeComponentHealth(
  cfg: RlConfig,
  io: ComponentHealthIO = {},
): Promise<Map<Component, boolean | null>> {
  const probeHttp = io.probe ?? httpOk
  const reg = loadRegistry()
  const out = new Map<Component, boolean | null>()
  await Promise.all(
    ALL_COMPONENTS.map(async (key): Promise<void> => {
      // 共享/单例槽恒 `''`（selfNode 是扁平单例，course 参数对它无效）。
      const e = entryForCourse(reg, key, scopeOf(key, ''))
      // ★ 2026-10-10（selfNode 账本陈旧事故）：**账本 pid 死 ≠ 组件死**。账本只能记「控制台 spawn 的
      //   那个 pid」，而 agent 换代（`/v1/restart` 交接）可能是**控制台之外**发起的（trainer M8）
      //   ⇒ 账本必然陈旧。所以 pid 死时**再探一次**——但只对「自己有探测端点」的组件做，
      //   判据 = `HEALTHY_PORTS` 有没有条目（现在只有 selfNode / hubServer）。
      //   `cloudflared` **不走这条**：它的健康是 **hub 派生**的（hub 通 ∧ 条目无 url ⇒ true，
      //   见下面的分支）——拿它当存活判据会把「隧道进程已死」渲染成 `running`（评审 F3）。
      //   trainingLoop / localWorker 没有端点 ⇒ 维持原路。
      //   ★ 2026-11-29：**trainer 例外**——它的判据本来就不是端口，而是文件证据（锁 + 新鲜心跳）
      //   自证。在这里提前 return 会让孤儿 trainer 在健康表里直接缺席（`h.get` = undefined），
      //   于是视图把它画成 `stopped`，而启动动作回 conflict（两种判据不一致 = 同一个死局）。
      if (!pidAlive(e?.pid) && !HEALTHY_PORTS[key] && key !== 'trainingLoop') return
      const probe = HEALTHY_PORTS[key]?.(cfg, '')
      if (probe) {
        // 超时与正常路径**同值**：这是后台 SWR 探测（请求路径上永不探测），没有理由给
        // 「账本陈旧」这一档更小的预算——那等于让不可信的 pid 决定「看得多清楚」（评审 F1）。
        out.set(
          key,
          await probeHttp(
            probe,
            key === 'selfNode'
              ? (cfg.nodes.find((n) => n.id === 'self')?.authKey ?? '')
              : cfg.rl.remote_token,
            1500,
          ),
        )
        return
      }
      if (key === 'cloudflared') {
        // 隧道在、hub 不通（origin refused）→ 黄点：进程活着但链路不可用。
        // 先探本课 hub（1500ms），不通直接 false，不再等隧道外网超时。
        const hubProbe = HEALTHY_PORTS.hubServer?.(cfg, '')
        const hubOk = hubProbe ? await httpOk(hubProbe, cfg.rl.remote_token, 1500) : null
        const tunnelOk =
          hubOk !== false && e?.url
            ? await httpOk(`${e.url}/ping`, cfg.rl.remote_token, 2500)
            : null
        out.set(key, cloudflaredHealthy(hubOk, tunnelOk))
        return
      }
      if (key === 'trainingLoop') {
        // ★ 2026-10-17（plan/single-resident-trainer §2）：这里从「存活即健康」改成**真实心跳判据**
        //   ——serve 单线程轮转，卡死时进程还在，旧的写死 true 会让「判得出来」在控制台上不成立。
        //   `heartbeatAlive()` 内部已含「账本 pid 活 ∧ 心跳不陈旧」（不可知一律不判死）。
        //   ★ 2026-11-29：再加「锁 + 新鲜心跳」自证（见 `trainerServing`）——否则孤儿 trainer 被画成
        //   stopped，而它的启动动作会回 conflict（两种判据不一致 = 同一个死局换了个位置）。
        out.set(key, trainerServing())
        return
      }
      if (key === 'localWorker') {
        // 存活即健康：localWorker 是出站轮询者（没有 HTTP 端点可探），存活即它在轮询。
        // （本组件**没有**心跳文件——不要把它一并接上 trainer 的判据。）
        out.set(key, true)
      }
    }),
  )
  return out
}

export async function componentViews(
  cfg: RlConfig,
  course: string,
  /** 共享组件健康（机群级缓存）；缺席 = 本函数自己探一次（直连调用方/单测）。 */
  health?: ComponentHealthMap,
  /** 身份取证（生产路径 = 机群级 SWR；缺席 = 本函数现场探一次，见 `IdentityIO.lookup`）。 */
  io: IdentityIO = {},
): Promise<ComponentView[]> {
  const h = health ?? (await computeComponentHealth(cfg))
  const reg = loadRegistry()
  return Promise.all(
    ALL_COMPONENTS.map(async (key): Promise<ComponentView> => {
      // 展示路径：严格按槽取条目（旧扁平键已在 P5 移除，R2）。共享组件（hub/隧道）
      // 恒读 `''` 槽——任何课程页看到的都是**同一个**共享实例，并带上 shared 标记。
      const scope = scopeOf(key, course)
      const e = entryForCourse(reg, key, scope)
      // 账本 pid 死 ≠ 组件死：健康探到「有实例在服务」也算 alive（2026-10-10 现场：账本 8340 已死、
      // 真身 21300 在正常应答 ⇒ 卡片报「已退出」，而同一页的 `nodes.self.online` / 达标 10/10 全是好的）。
      // pid 只是账本里的开销提示**之一**，不再是判决依据（plan §2-S1）。
      const alive = pidAlive(e?.pid) || h.get(key) === true
      // ★ 2026-11-29（plan/dashboard-orphan-adoption §4）：顺序反过来了——**「有人在服务」才是
      //   running**，账本只决定「是不是我管的」。旧式 `e ? (alive ? … : 'exited') : 'stopped'` 在
      //   「账本没这条、端口答得好好的」时恒为 `stopped`，于是 UI 说「未启动」、动作说「已在运行」，
      //   死局就是这么来的。`exited` 的语义（登记还在但进程已死）保持原样。
      const status: ComponentView['status'] = alive ? 'running' : e ? 'exited' : 'stopped'
      /** 账本里登记的 pid 还活着 = 这个实例是控制台起并管着的（唯一「已接管」的定义）。 */
      const managed = pidAlive(e?.pid)
      // 健康只在**在跑**时有意义（停了的组件没有「健康」这回事，陈旧探测不得上屏）。
      let healthy: boolean | null = status === 'running' ? (h.get(key) ?? null) : null
      if (status === 'running' && key === 'trainingLoop') {
        // ★ 2026-10-17（plan/single-resident-trainer §2）：trainingLoop 不再写死 true ——
        //   它现在有心跳判据（`computeComponentHealth` 同上）；**结构**事实仍现算（不经探测缓存，
        //   否则刚启的进程要等一拍才变绿：缓存里还是「那时它不在跑」）。localWorker 维持写死 true。
        //   ★ 2026-11-29：现算的判据与 `computeComponentHealth` **同源**（`trainerServing`），
        //   否则孤儿的绿点会在这里被 `heartbeatAlive()` 又拨回去。
        healthy = trainerServing()
      }
      if (status === 'running' && key === 'localWorker') {
        healthy = true
      }
      // 运行时动态查找（§374）：静态映射 ≠ 实际落盘文件（cloudflared 动态文件名、
      // 课程子目录日志、tmp 清理后重建）——组件表日志/尾行与 /log/<key> 页同源。
      const logRel = resolveComponentLog(key, cfg, course)
      // ── 接管事实（§4/§5）：只在「有实例在服务、但账本不认它」时探身份 ──
      //  为什么只在那一档探：这是罕见现场（孤儿/换代/另一个 dashboard），不值得让每次
      //  /api/state 都为它多发一轮回环请求；账本已对齐时 pid 就是答案。
      //  ★ 请求路径**永不**等探测（2026-11-29 复核：直接 await `/v1/ping` 会把孤儿实例的
      //  1.2s 超时压在第一帧上，`server-api-course-switch` 的闸立刻红）。生产路径注入
      //  `io.lookup`（机群级 SWR 缓存里上一拍的证据，本帧不冷算）；单测/直连调用方才现场探。
      const identity: ComponentIdentity | null =
        status === 'running' && !managed
          ? io.lookup
            ? io.lookup(key)
            : await probeComponentIdentity(key, cfg, io)
          : null
      // 身份自报的 pid 可能被**另一条登记**认领（跨课程/跨组件撞车，2026-09-17 前科）——
      // 那时不能在这里接管（写账本会变成错配），但 pid 仍要上屏。
      const holder = identity?.pid ? pidHolderOf(reg, { key, course: scope }, identity.pid) : null
      const adoptable =
        identity !== null && identity.pid !== null && identity.reason === null && holder === null
      let detail: string | null = null
      if (identity) {
        detail = holder
          ? `该 PID 已被 ${holder.key}${holder.course ? `[${holder.course}]` : ''} 认领——不能在此接管（先停掉那条登记）`
          : identityDetail(identity) + (adoptable ? '（点「启动」接管，或点「重启」停旧起新）' : '')
      }
      return {
        key,
        label: COMPONENT_LABELS[key],
        status,
        pid: managed ? (e?.pid ?? null) : (identity?.pid ?? e?.pid ?? null),
        url: e?.url ?? null,
        course: e?.course ?? null,
        mode: e?.mode ?? null,
        healthy,
        log: logRel,
        logTail: logRel ? logTail(logRel) : [],
        /** §380：非正常退出原因（exit-watchdog 记录），UI 显示"已退出"处展示。 */
        error: e?.error ?? null,
        // 与动作实际加的 busy 键同源（按课键控组件带 course）；否则页面显示「未忙碌」
        // 而服务端 409（2026-09-14 事故：trainingLoop 启动永远返回 409）。
        busy: componentBusy(key, scopeOf(key, course)),
        // 作用域（单例/共享/按课程）——卡片分组的唯一判据（R3-3）。服务端算一次，
        // 客户端不许自己按 key 猜（第二份名单 = 漂开 = 某个组件从 UI 上消失）。
        scope: componentScope(key),
        // cloudflared 卡展示隧道 auth key（复制用）；其余组件无密钥字段
        ...(key === 'cloudflared' ? { secret: cfg.rl.remote_token } : {}),
        // ── 接管事实（plan §4）：只加不改，`status` 仍是三值 ──
        managed,
        pidSource: managed ? 'registry' : (identity?.source ?? null),
        startedAt: managed ? (e?.startedAt ?? null) : (identity?.startedAt ?? e?.startedAt ?? null),
        adoptable,
        detail,
      }
    }),
  )
}

/** 节点**结构行**（rl-config + 内存 busy）：**便宜、无 IO**，故**随请求现算**。
 *
 *  ★ 为什么结构必须现算（2026-09-22）：动作后的第一帧就要看到新的 enabled/url/并发——
 *  否则操作员刚拨下的节点开关会在下一帧「自己弹回去」（面板读的是缓存里的旧行）。
 *  探测列（online/codeHash/cpus/slow/lastContrib）由 `mergeNodeProbes` 从缓存填。 */
export function nodeStructure(cfg: RlConfig): NodeView[] {
  return (cfg.nodes ?? []).map((n) => ({
    id: n.id,
    url: n.url,
    gpuPush: !!n.gpu_push,
    // 离线 push（`offline_push` 能力键）：与 gpu_push 同属 job 侧，`nodeRole` 据此把它移出采样块。
    offlinePush: !!n.offline_push,
    enabled: n.enabled,
    concurrency: n.concurrency,
    online: null,
    slow: false,
    codeHash: null,
    cpus: null,
    disk: null,
    busy: busy.has(`node:${n.id}`),
    lastContrib: -1,
  }))
}

/** 单节点的探测结果（贵：未应答要等 1.5s 超时）。 */
export interface NodeProbeResult {
  online: boolean | null
  codeHash: string | null
  cpus: number | null
  /** 磁盘水位（plan/self-node-disk-alert）：`null` = 旧 agent 无这些字段/探测失败 ⇒ 不推算。 */
  disk: DiskFactsView | null
}

/** 磁盘事实解析（纯函数）：**五字段齐备**才算有事实，缺任一（旧 agent）⇒ `null`。
 *
 *  为什么不容忍部分字段：阈值是**agent 的**（看板不硬编码 MB），没有 `floorMB` 就无法判断
 *  「是否已在拒收」，没有 `level` 就无法决定该不该画金标——“不可知”与“ok”在告警面上必须分开。 */
export function parseDiskFacts(body: Record<string, unknown>): DiskFactsView | null {
  const { diskFreeMB, diskLevel, diskWarnMB, diskFloorMB, diskLevelSince } = body
  if (typeof diskFreeMB !== 'number') return null
  if (typeof diskWarnMB !== 'number' || typeof diskFloorMB !== 'number') return null
  if (diskLevel !== 'ok' && diskLevel !== 'warn' && diskLevel !== 'critical') return null
  return {
    freeMB: diskFreeMB,
    level: diskLevel,
    warnMB: diskWarnMB,
    floorMB: diskFloorMB,
    // 缺进档时刻 ⇒ 0（ack 键仍稳定：同档不重弹；换档本身就是新键）
    since: typeof diskLevelSince === 'number' ? diskLevelSince : 0,
  }
}

/** **并行**探测 enabled 节点（§365：串行会让 /api/state 在节点离线时拖到 N×4s ——
 *  2026-09-08 实测 5 启用节点 10.1s → 超过 Bun.serve 默认 idleTimeout 10s，服务端关连接
 *  → curl 空回复。Promise.all 保序，输出与串行一致。超时 1500ms = 健康探测口径，
 *  1.5s 不应答即视为离线（§366 预算）。停用节点不探（结果 = 缺席，由合并层补 null）。 */
export async function nodeProbeResults(cfg: RlConfig): Promise<Map<string, NodeProbeResult>> {
  const out = new Map<string, NodeProbeResult>()
  const rows = await Promise.all(
    (cfg.nodes ?? []).map(async (n): Promise<[string, NodeProbeResult] | null> => {
      if (!n.enabled) return null
      let online: boolean | null = null
      let codeHash: string | null = null
      let cpus: number | null = null
      let disk: DiskFactsView | null = null
      try {
        const resp = await fetch(`${n.url}/v1/ping`, {
          headers: { Authorization: `Bearer ${n.authKey}` },
          signal: AbortSignal.timeout(1500),
        })
        online = resp.status === 200
        if (online) {
          const body = (await resp.json()) as Record<string, unknown>
          codeHash =
            typeof body.codeHash === 'string' && body.codeHash ? body.codeHash.slice(0, 12) : null
          cpus = typeof body.cpus === 'number' ? body.cpus : null
          // 磁盘事实是**纯加法字段**：旧 agent 不带 ⇒ parseDiskFacts 返回 null（探测仍算成功）
          disk = parseDiskFacts(body)
        }
      } catch {
        online = false
      }
      return [n.id, { online, codeHash, cpus, disk }]
    }),
  )
  for (const r of rows) if (r) out.set(r[0], r[1])
  return out
}

/** 结构 ⊕ 探测 ⊕ 慢节点判定（纯函数）：展示行。缺席的探测 = `online: null`（＝未探）。 */
export function mergeNodeProbes(
  rows: readonly NodeView[],
  probes: ReadonlyMap<string, NodeProbeResult>,
  slowById?: ReadonlyMap<string, boolean>,
): NodeView[] {
  return rows.map((r) => {
    const p = probes.get(r.id)
    const online = p?.online ?? null
    return {
      ...r,
      online,
      codeHash: p?.codeHash ?? null,
      cpus: p?.cpus ?? null,
      disk: p?.disk ?? null,
      // ping 失败但近期仍在成功结算（结算耗时表明算力受限）= 慢节点，
      // 不标「离线」（2026-09-11 用户指令：慢节点 chip 误报离线的根治）。
      slow: online === false && (slowById?.get(r.id) ?? false),
    }
  })
}

/** 节点视图（结构 + 探测拼在一起；直连调用方与单测用）。
 *  机群级缓存路径（`snapshot-cache.computeSlowSnapshot`）分开用上面三个——
 *  结构现算、探测取缓存，首帧才不会被 ping 压住。 */
export async function nodeViews(
  cfg: RlConfig,
  slowById?: ReadonlyMap<string, boolean>,
): Promise<NodeView[]> {
  return mergeNodeProbes(nodeStructure(cfg), await nodeProbeResults(cfg), slowById)
}
