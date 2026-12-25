/** pool.ts — /api/pool 数据端点：慢节奏 + 课程键控的 SWR 缓存。
 *
 *  ★ 2026-09-22（用户指令：让节点编辑真的第一帧就上屏）：这个视图曾把两件**快慢差三个数量级**
 *  的事装在同一条缓存里，只能整条一起新生或一起陈旧：
 *    · **结构**：节点行/顺序、`enabled`（只读的那一行显示 disabled/无 ping）、local 槽数——来自
 *      当下 cfg，**毫秒级**，而且就是操作员刚刚拨下的那个开关；
 *    · **探测**：逐节点 ping（2.5s 超时 ∥）、池历史聚合（递归扫 tmp、读 MB 级 meta）、codeHash
 *      （sampler-agent 算全部源码）、selfNode `/v1/status`——实测冷算 **2448–2552ms**
 *      （大头是 ping 的超时预算；池历史聚合本机实测 ~0.2–0.3s，且已被进程内 memo 与
 *      `snapshot-cache` 的机群探测**共用一份**，不再各算一遍）。
 *  于是「停用节点」这个动作无论怎么处置缓存都不对：不碰 ⇒ 池表还显示旧状态 30s（TTL）/5min
 *  （面板轮询）而同一页的注册表行已经写「已停用」；硬清 ⇒ 面板被按住 2.5s；整条软作废 ⇒ 首帧
 *  给的还是旧状态（要等后台重算落地，实测 ~2.5s）。
 *
 *  根上的观察：**这份视图里没有任何“按课程”的东西**——cfg.nodes / rl.local_slots / tmp 下所有
 *  训练流 / 本机 codeHash / selfNode 存活性全是**机器事实**（`aggregateNodeHistory` 不收课程参数，
 *  扫 `tmp/**` 合并**所有** meta）。所以拆成两层：
 *    · **探测层** `PoolProbes`：单条目全局 SWR 缓存（与 `snapshot-cache.FleetProbes` 同规）
 *      ——机器级、跨课程共用、陈旧先给旧值 + 重算丢后台；
 *    · **结构层**：每请求现算（`assemblePoolView`）——节点行/顺序/停用/local 槽数、`disabled` 行的
 *      `status`/`pingMs` 都是 cfg 事实，**第一帧就是新的**。
 *  `course` 只作为回显字段，不再当缓存键。**2026-09-26（plan/nodes-decouple-from-course.plan.md）：
 *  `?course=` 已移除，视图加 `?days=` 窗口**——聚合缓存的是**全量** `agg`（与窗口无关），
 *  `days` 只在 `assemblePoolView` 之后做**纯投影** ⇒ 切天零重算。
 *  探测列（enabled 节点的 status/成功率/版本、selfStatus…）允许粗一个重算周期；客户端以
 *  `cachedAt`（= 探测层算完时刻）推进为「新的一份到了」的判据，做一次有界再校验（见 NodeStats）。
 *  显式 `?fresh=1`（手动刷新 / 重试）仍是**硬清 + 等重算**——那时操作员的诉求就是“现在就给我新的”。 */
import { loadConfig } from '../../core/config'
import type { RlConfig } from '../../core/types'
import { type NodeHistoryRow, type PoolView, type SelfStatus, stripIsoPrefix } from '../../web/view'
import { loadConsoleState } from '../actions'
import { buildContributionView, inflightByWorkerFromQueue } from '../contribution'
import {
  type HistoryAggregate,
  type NodeHistory,
  type WindowAggregate,
  aggregateNodeHistory,
  emptyHistory,
  invalidateNodeHistoryMemo,
  poolHistoryCounters,
  poolStatus,
  projectWindow,
  resolveWindow,
} from '../pool-history'
import { createSwrCache } from '../../core/swr-cache'
import { discoverCourses, effectiveCourse } from './courses'
import { getHubAdmin } from './overview'

// ────────────────────────── /api/pool（§3.3 数据端点：结构现算 ⊕ 机器级探测 SWR） ──────────────────────────

const POOL_TTL_MS = 30_000

/** **探测层**（机器级、贵）：逐节点 ping ⊕ 池历史聚合 ⊕ codeHash ⊕ selfNode 状态。
 *  与「看哪门课」无关 ⇒ 单条目全局缓存（与 `snapshot-cache.FleetProbes` 同规）。 */
interface PoolProbes {
  /** 本份探测的算完时刻 —— `PoolView.cachedAt` 的来源：客户端靠它推进判定「新的一份到了」。 */
  at: number
  agg: HistoryAggregate
  /** 节点 ping（id → 应答与耗时）；**探测时**停用的节点缺席（现启用后要等下一次重算才有）。 */
  pingById: Map<string, { ping: Record<string, unknown> | null; ms: number | null }>
  hash: string
  selfStatus: SelfStatus | null
  /** PPO 在飞：hub `/admin/queue` 的 inflightDetail → worker 计数（5s SWR，与总览/pill 同源）。 */
  inflightByWorker: Map<string, number>
}

const poolProbeCache = createSwrCache<PoolProbes>(POOL_TTL_MS)

/** 取探测层（SWR：新鲜直接给、陈旧先给旧值再后台重算）。请求路径上**永不**等探测。 */
function getPoolProbes(cfg: RlConfig): Promise<PoolProbes> {
  return poolProbeCache.get(() => computePoolProbes(cfg))
}

/** **动作后的软作废**（`snapshot-refresher.invalidateAfterAction` 调用）：保留旧探测供读路径
 *  立即返回，重算丢后台。
 *
 *  注意它**不再**负责「动作结果上屏」：结构（节点行的 enabled/status）已经在 `assemblePoolView`
 *  里现算，所以“刚停用的节点”第一帧就新；这里只是让探测列（完成率/版本/ping）跟着更新，
 *  不必等 30s（TTL）/5min（面板轮询）。 */
export function refreshPoolViews(): void {
  poolProbeCache.refresh()
}

/** **硬作废**（下一次读**必须**等重算）：生产路径上显式 `?fresh=1` 自带（见 `buildPoolView`），
 *  这里留给测试夹具归零。 */
export function invalidatePoolViews(): void {
  poolProbeCache.clear()
}

/** 本机 codeHash：按 SSOT 清单（`codehash-files.txt`）算内容摘要；失败降级空串。
 *
 *  ★ 2026-11-23：改从 `sampler/codehash-files.ts`（**纯模块**）取函数。旧实现 import
 *  `sampler-agent` 只为拿两个 re-export，实测**模块加载 1445ms**、真正的 hash 只要 17ms；
 *  每个测试 worker 的冷 `buildPoolView` 都被这 1.4s 顶住（全量墙钟的主要长杆）。两份实现的
 *  codeHash 已对拍逐字节相等（`codehash-files.ts:34` 就是 sampler-agent 的实现来源）。
 *
 *  ★ 2026-09-22：**删掉了原来的 5s TTL memo** —— 摘要本身只要 3–17ms，调用方（池探测层）
 *  自带 30s 采样节奏；给一个毫秒级计算挂窗口，换不到任何东西，只多一个陈旧面。 */
async function localCodeHash(): Promise<string> {
  try {
    const mod = (await import('../../../../sampler/codehash-files')) as {
      collectCodeHashEntries: () => { relPath: string; content: Buffer }[]
      computeCodeHashFromFiles: (e: { relPath: string; content: Buffer }[]) => string
    }
    return mod.computeCodeHashFromFiles(mod.collectCodeHashEntries())
  } catch {
    return ''
  }
}

/** `/v1/status` 的探测预算（毫秒）。**账本新旧同值**（评审 F1：不给「账本陈旧」这一档
 *  更小的预算，否则又是「用不可信的 pid 决定行为」）。
 *
 *  ★ 2026-10-25：提成常量并交给探针当第三参——预算本身是要被断言的**事实**；旧用例只能
 *  「让探针睡 1500ms 看它答不答」，白等 1.5s 且只证明「预算 ≥1500」（改小到 1600ms 也照样绿）。 */
export const SELF_STATUS_TIMEOUT_MS = 4000

/** `fetchSelfStatus` 的注入面（单测用；默认真实 `fetch`）。 */
export interface SelfStatusIO {
  /** 探针。第三参 = 本次预算的毫秒数（与 `views.ComponentHealthIO.probe` 同规：预算是判据，
   *  不该只能靠真的等满 4s 才看得见）。 */
  probe?: (url: string, init: RequestInit, timeoutMs: number) => Promise<Response>
  /** 预算覆盖（**单测用**：缩放同一份预算做行为验证；生产调用方不传 ⇒ `SELF_STATUS_TIMEOUT_MS`）。 */
  timeoutMs?: number
}

/** 拉 selfNode 的 `/v1/status`；**探不通** → null（UI 显示「agent 未启动」占位，不伪造）。
 *
 *  ★ 2026-10-10（selfNode 账本陈旧事故）：**账本 pid 不再是前置闸**。它只能提示「上一代进程是谁」，
 *  不得单独推出「未启动 / 已退出」——现场：账本 8340（`tasklist` 查无此进程）、真身 21300
 *  （11:47:31 由 `/v1/restart` 换代，正常服务、达标 10/10），而这条闸让 `/api/pool.selfStatus`
 *  恒 `null` ⇒ 面板「agent 未启动」+ 磁盘徽标消失，与**同一页**的 `nodes.self.online=true` 自相矛盾。
 *
 *  代价：账本为空/陈旧时也照探一次（超时恒 `SELF_STATUS_TIMEOUT_MS` = 4000，与正常路径同值——
 *  后台 SWR 探测，不给「账本陈旧」这一档更小的预算，否则又是一个「用不可信的 pid 决定行为」的
 *  角落，评审 F1）。
 *  `export` 只为单测（本模块的既有两个消费者都走 `computePoolProbes`）。 */
/** `/v1/status` 读取端只取这些字段；其余字段（池/产出/能力位）不影响本面板。 */
export interface SelfStatusBody {
  workers?: number
  gamesDoneTotal?: number
  inflight?: unknown[]
  codeSource?: string
  codeGeneration?: number
  codeCache?: { active?: boolean; snapshots?: number; bytes?: number }
  persist?: boolean
  persistReady?: number
  persistPoolSize?: number
  persistStopped?: boolean
  persistFailStreak?: number
  diskFreeMB?: number | null
  diskLevel?: string | null
  diskWarnMB?: number | null
  diskFloorMB?: number | null
  lastError?: string
  uptimeSec?: number
  resultCache?: { items?: number; bytes?: number }
  recentFailed?: number
}

/** 把 `/v1/status` 的 JSON 解成 SelfStatus；非对象/缺字段按旧 agent 的降级口径。 */
export function parseSelfStatus(body: unknown): SelfStatus | null {
  if (body === null || typeof body !== 'object') return null
  const b = body as SelfStatusBody
  return {
    workers: Number(b.workers ?? 0),
    inflight: Array.isArray(b.inflight) ? b.inflight.length : 0,
    gamesDoneTotal: Number(b.gamesDoneTotal ?? 0),
    codeSource: b.codeSource === 'repo' || b.codeSource === 'dev' ? b.codeSource : null,
    codeGeneration: typeof b.codeGeneration === 'number' ? b.codeGeneration : null,
    codeCache:
      b.codeCache && typeof b.codeCache === 'object'
        ? {
            active: b.codeCache.active === true,
            snapshots: Number(b.codeCache.snapshots ?? 0),
            bytes: Number(b.codeCache.bytes ?? 0),
          }
        : null,
    persist: b.persist === true,
    persistReady: Number(b.persistReady ?? 0),
    persistPoolSize: Number(b.persistPoolSize ?? 0),
    persistStopped: b.persistStopped === true,
    persistFailStreak: Number(b.persistFailStreak ?? 0),
    diskFreeMB: typeof b.diskFreeMB === 'number' ? b.diskFreeMB : null,
    diskLevel:
      b.diskLevel === 'ok' || b.diskLevel === 'warn' || b.diskLevel === 'critical'
        ? b.diskLevel
        : null,
    diskWarnMB: typeof b.diskWarnMB === 'number' ? b.diskWarnMB : null,
    diskFloorMB: typeof b.diskFloorMB === 'number' ? b.diskFloorMB : null,
    lastError: b.lastError ? stripIsoPrefix(String(b.lastError)).slice(0, 200) : null,
    uptimeSec: typeof b.uptimeSec === 'number' ? b.uptimeSec : null,
    resultCacheItems: Number(b.resultCache?.items ?? 0),
    resultCacheBytes: Number(b.resultCache?.bytes ?? 0),
    recentFailed: Number(b.recentFailed ?? 0),
  }
}

export async function fetchSelfStatus(
  cfg: RlConfig,
  io: SelfStatusIO = {},
): Promise<SelfStatus | null> {
  const auth = cfg.nodes.find((n) => n.id === 'self')?.authKey ?? ''
  // 预算只有一个来源：`io.timeoutMs`（单测缩放）或常量本身。**不存在**按账本新旧分档的第二条路径。
  const budget = io.timeoutMs ?? SELF_STATUS_TIMEOUT_MS
  const probe: (url: string, init: RequestInit, timeoutMs: number) => Promise<Response> =
    io.probe ?? ((url, init) => fetch(url, init))
  try {
    const resp = await probe(
      `http://127.0.0.1:${cfg.rl.agent_port}/v1/status`,
      {
        headers: auth ? { Authorization: `Bearer ${auth}` } : {},
        signal: AbortSignal.timeout(budget),
      },
      budget,
    )
    if (!resp.ok) return null
    return parseSelfStatus(await resp.json())
  } catch {
    return null
  }
}

function nodeHistoryRow(
  n: {
    id: string
    url: string
    authKey: string
    enabled: boolean
    concurrency: number
    gpu_push?: boolean
  },
  h: NodeHistory,
  ping: Record<string, unknown> | null,
  pingMs: number | null,
  localHash: string,
): NodeHistoryRow {
  const disabled = !n.enabled
  let status: NodeHistoryRow['status']
  let spec = '-'
  let version = ''
  let versionOk: boolean | null = null
  if (disabled) {
    status = 'disabled'
  } else if (ping) {
    const codeHash = String((ping.codeHash ?? '') as string)
    version = codeHash ? codeHash.slice(0, 7) : ''
    versionOk = codeHash.length > 0 ? codeHash === localHash : null
    spec = ping.cpus ? `${ping.cpus as string} 核` : '?核'
    status = poolStatus(h) // 在线但无结算历史（窗口内无 recent）→ 'nodata' 灰显
  } else {
    status = h.recent.length === 0 ? 'noping' : poolStatus(h)
  }
  return {
    id: n.id,
    kind: 'node',
    status,
    okN: h.recent.filter(Boolean).length,
    recentN: h.recent.length,
    spec,
    versionOk,
    version,
    versionLocal: localHash.slice(0, 7),
    pingMs: disabled ? null : pingMs,
    ok: h.ok,
    fail: h.fail,
    winRollout: h.winRollout,
    winEval: h.winEval,
    lastContrib: h.lastContrib,
    avgElapsedSec: h.avgElapsedSec,
    avgWallSec: h.avgWallSec,
    lastOkTs: h.lastOkTs,
    lastFailTs: h.lastFailTs,
    lastError: h.lastError,
    recent: h.recent,
  }
}

/** 池汇总（首屏不入流：扫描 tmp 太重，客户端异步拉；R7）。
 *
 *  `days` = 本地日窗口（`today`/`yesterday`/`all`/`7`/`N`；缺省 today）。
 *  **2026-09-26：`?course=` 已移除** —— 池视图与课程无关，`course` 只是回显。
 *
 *  `fresh=true`（`?fresh=1`：手动刷新 / 重试）＝**硬清 + 等重算**——这是操作员的明确要求
 *  （“现在就给我新的”），不是动作路径（那走 `refreshPoolViews` 的软作废）。 */
export async function buildPoolView(fresh = false, days = 'today'): Promise<PoolView> {
  const cfg = loadConfig()
  const state = loadConsoleState()
  const course = effectiveCourse(state, discoverCourses())
  if (fresh) {
    poolProbeCache.clear()
    // ★ 手动刷新也不能吃聚合的进程内 memo（那是给「稳态重扫节奏」用的，不是给
    //   「现在就给我新的」用的）——否则 `?fresh=1` 会静默给出最多 30s 前的一份历史。
    invalidateNodeHistoryMemo()
  }
  const p = await getPoolProbes(cfg)
  return assemblePoolView(cfg, course, p, days)
}

/** **结构现算 ⊕ 探测取自缓存**：节点行/顺序、`enabled`（disabled 行的 status/无 ping）、local 槽数
 *  都是**当下 cfg** 的事实 —— 所以动作后的**第一帧**就是新的，不必等探测重算。
 *
 *  探测列（enabled 节点的 status/完成率/版本、selfStatus…）允许粗一个重算周期：它们本来就是
 *  “上一次探测的结论”。`cachedAt` 仍是**探测层**的时刻（客户端拿它判断重算何时落地）。 */
function assemblePoolView(cfg: RlConfig, course: string, p: PoolProbes, days: string): PoolView {
  // ★ 切天零重算：`p.agg` 是**全量**（与窗口无关，探测层缓存），这里只做纯投影。
  const w = resolveWindow(days, Date.now(), p.agg.epochMs)
  const proj: WindowAggregate = projectWindow(p.agg, w)
  // 贡献度（plan/worker-contribution-view）：同一份 agg/窗口的纯投影 + PPO 账本事件（memo）。
  const contribution = buildContributionView(p.agg, w, p.inflightByWorker)
  const nodes: NodeHistoryRow[] = cfg.nodes.map((n) => {
    const h = proj.hist.get(n.id) ?? emptyHistory()
    const probe = p.pingById.get(n.id)
    return nodeHistoryRow(n, h, probe?.ping ?? null, probe?.ms ?? null, p.hash)
  })

  const localH = proj.hist.get('local') ?? emptyHistory()
  const slots = Number(cfg.rl.local_slots)
  const local: NodeHistoryRow = {
    id: 'local',
    kind: 'local',
    status: poolStatus(localH),
    okN: localH.recent.filter(Boolean).length,
    recentN: localH.recent.length,
    // 显式 0 也显示「0 槽」（与 pill 芯片同口径）；配置缺失/非法（NaN）才 '-'。
    spec: Number.isInteger(slots) && slots >= 0 ? `${slots} 槽` : '-',
    versionOk: null,
    version: '',
    versionLocal: p.hash.slice(0, 7),
    pingMs: null,
    ok: localH.ok,
    fail: localH.fail,
    winRollout: localH.winRollout,
    winEval: localH.winEval,
    lastContrib: localH.lastContrib,
    avgElapsedSec: localH.avgElapsedSec,
    avgWallSec: localH.avgWallSec,
    lastOkTs: localH.lastOkTs,
    lastFailTs: localH.lastFailTs,
    lastError: localH.lastError,
    recent: localH.recent,
  }

  return {
    cachedAt: p.at,
    course,
    epochMs: proj.epochMs,
    sources: proj.sources,
    window: { key: w.key, label: w.label, startMs: w.startMs, endMs: w.endMs },
    nodes,
    local,
    selfStatus: p.selfStatus,
    localHash: p.hash,
    contribution,
  }
}

/** 真正探一次（不落缓存；落缓存/陈旧窗口由 `getPoolProbes` 的 SWR 负责）。 */
async function computePoolProbes(cfg: RlConfig): Promise<PoolProbes> {
  const hash = await localCodeHash()
  const agg = aggregateNodeHistory()
  // hub 观测面（与逐节点 ping 并行起跑；5s SWR 已由快照刷新器预热，稳态零额外代价）。
  const hubAdminPromise = getHubAdmin(cfg, '').catch(() => null)
  const probes = await Promise.all(
    cfg.nodes.map(async (n) => {
      if (!n.enabled)
        return { n, ping: null as Record<string, unknown> | null, ms: null as number | null }
      const started = Date.now()
      try {
        const resp = await fetch(`${n.url.replace(/\/$/, '')}/v1/ping`, {
          headers: { Authorization: `Bearer ${n.authKey}` },
          signal: AbortSignal.timeout(2500),
        })
        if (!resp.ok) return { n, ping: null, ms: Date.now() - started }
        return { n, ping: (await resp.json()) as Record<string, unknown>, ms: Date.now() - started }
      } catch {
        return { n, ping: null, ms: Date.now() - started }
      }
    }),
  )

  const hubAdmin = await hubAdminPromise
  return {
    at: Date.now(),
    agg,
    pingById: new Map(probes.map(({ n, ping, ms }) => [n.id, { ping, ms }])),
    hash,
    selfStatus: await fetchSelfStatus(cfg),
    inflightByWorker: inflightByWorkerFromQueue(hubAdmin?.queue ?? null),
  }
}

// ────────────────────────── /api/poolCounters（只读计数器：空置内存取证用） ──────────────────────────

/** 逐调用计数器的只读视图（plan/dashboard-pool-history-idle-cost P1-3）。
 *
 *  用途 = 真机取证：空置状态下隔一段取两次，`computes` / `fullRescans` / `bytesRead`
 *  **不得持续增长**（聚合指纹未变 ⇒ `aggMemo` 命中 ⇒ 一次都不该重算）；训练中的课不在此判据内。
 *  **纯读**：`poolHistoryCounters()` 返回浅拷贝，不触发任何聚合、不动任何 memo。 */
export function poolCountersView(): ReturnType<typeof poolHistoryCounters> {
  return poolHistoryCounters()
}
