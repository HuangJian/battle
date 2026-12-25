/** pool-types.ts — /api/pool 视图类型（节点历史 / 训练流 / 窗口 / selfStatus）。
 *
 *  ★ 2026-09-26（plan/nodes-decouple-from-course.plan.md）：节点统计与课程解耦 ——
 *   · 视图合并 tmp/ 下**所有**训练流，按**本地日**窗口投影；
 *   · 课程内序号 `it` **不再出现在任何展示字段**（只作服务端内部过滤器）；
 *   · 「上轮贡献」→ **窗口内局数**（`winRollout` / `winEval` 两列），「状态」列改名「成功率」。
 */
import type { ContributionView } from './contribution'
import type { DiskLevel } from './console-types'

// ────────────────────────── /api/pool 视图类型 ──────────────────────────

export type NodePoolStatus = 'healthy' | 'warn' | 'bad' | 'noping' | 'nodata' | 'disabled'

export interface NodeHistoryRow {
  id: string
  /** node = rl-config 节点；local = 本机直跑槽位。 */
  kind: 'node' | 'local'
  status: NodePoolStatus
  okN: number
  recentN: number
  /** 展示用规格：'8 核' / '2 槽' / '-'. */
  spec: string
  /** 版本是否与本机一致；null = 不可比（local/未起）。 */
  versionOk: boolean | null
  /** 短版本号（前 7 位）。 */
  version: string
  /** 训练机侧短 hash（前 7 位）——F5（plan/dist-codehash-stale-fix.md）：stale 诊断。 */
  versionLocal: string
  pingMs: number | null
  ok: number
  fail: number
  /** ★窗口内成功局数（rollout）——取代旧的「对齐轮 contribRollout」。 */
  winRollout: number
  /** ★窗口内成功局数（eval）。 */
  winEval: number
  /** 最近**完成**轮（跨课按完成时刻选，**且只有真跑完过一轮的流才有资格**）该节点成功局数
   *  （rollout + eval）；-1 = 无池数据（含「所有流都还没跑完一轮」）。 */
  lastContrib: number
  avgElapsedSec: number | null
  /** 训练机派发→结算墙钟滑动均值（含网络/轮询）；null = 窗口内无 wallSec。 */
  avgWallSec: number | null
  lastOkTs: string
  lastFailTs: string
  /** 已剥离 agent ISO 前缀（GLM-U3）。 */
  lastError: string
  recent: boolean[]
}

/** 本次合并的训练流（诊断：脚注「数据来自 N 个训练流」）。 */
export interface ActiveFlowInfo {
  dir: string
  mtimeMs: number
  lines: number
  /** 该流因体积过大只读了尾部（诚实截断）。 */
  truncated?: boolean
}

/** 会话视图的窗口（本地日）。 */
export interface PoolWindowInfo {
  key: string
  label: string
  startMs: number
  endMs: number
}

/** 节点页窗口选项（UI Segmented；服务端 `?days=` 同键）。 */
export const WINDOW_OPTIONS = [
  { key: 'today', label: '今天' },
  { key: 'yesterday', label: '昨天' },
  { key: '7', label: '7 天' },
  { key: 'all', label: '全部' },
  // 滚动窗（plan/worker-contribution-view §4.4）：吃子日有界事件环，与本地日窗并存但分开实现。
  { key: '30m', label: '近 30 分钟' },
  { key: '2h', label: '近 2 小时' },
  // 24h（2026-10-03 用户）：首页贡献度缩略的默认窗口；跨日不回零。
  // ⚠ 服务端 `ROLLING_SPECS` / `ROLLING_KEEP_MS` 必须同步（环的保留时长 ≥ 最长档）。
  { key: '24h', label: '近 24 小时' },
] as const

export type PoolWindowKey = (typeof WINDOW_OPTIONS)[number]['key']

export interface SelfStatus {
  workers: number
  inflight: number
  gamesDoneTotal: number
  /** 当前训练代码来源：repo 工作树 / dev 快照；旧 agent 没报 ⇒ null。 */
  codeSource: 'repo' | 'dev' | null
  /** dev 快照的 generation（`/v1/code` 每切一次 +1）；旧 agent 没报 ⇒ null。 */
  codeGeneration: number | null
  /** 节点上的 dev bundle 缓存；旧 agent 没报 ⇒ null（不画缓存徽标）。 */
  codeCache: { active: boolean; snapshots: number; bytes: number } | null
  /** 是否启用持久 worker 池（旧 agent 没报 ⇒ false）。 */
  persist: boolean
  persistReady: number
  persistPoolSize: number
  persistStopped: boolean
  persistFailStreak: number
  diskFreeMB: number | null
  /** 磁盘档位（plan/self-node-disk-alert）：`null` = 旧 agent 没报 ⇒ 徽标只显 MB（**不编档位**）。 */
  diskLevel: DiskLevel | null
  /** 两条阈值（由 agent 报；看板不硬编码 MB）。`null` = 旧 agent 没报。 */
  diskWarnMB: number | null
  diskFloorMB: number | null
  lastError: string | null
  uptimeSec: number | null
  resultCacheItems: number
  resultCacheBytes: number
  recentFailed: number
}

export interface PoolView {
  /** **探测层**（ping/池历史/codeHash/selfStatus）的算完时刻（ms）。
   *  视图是两层拼的：结构（节点行/order/enabled/local 槽数）每请求现算、无缓存；
   *  这个字段只标探测列的新鲜度 —— 也是客户端判定「后台重算落地了」的判据。 */
  cachedAt: number
  /** 操作员课程回显（`?course=` 已移除；池视图本身与课程无关）。 */
  course: string
  epochMs: number
  /** 合并的训练流（诊断）。 */
  sources: ActiveFlowInfo[]
  /** 本次投影的窗口（本地日；切天只改它，不重算聚合）。 */
  window: PoolWindowInfo
  nodes: NodeHistoryRow[]
  local: NodeHistoryRow | null
  selfStatus: SelfStatus | null
  localHash: string
  /** 并行 worker 贡献度（plan/worker-contribution-view）：节点页主体面板的数据源。
   *  缺省/null = 旧视图（UI 不画该区）。 */
  contribution?: ContributionView | null
}
