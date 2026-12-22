/** course-overview.ts — 多课程并行总览 + push worker 登记的视图类型与纯函数。
 *
 *  背景（2026-09-18，单 hub 多课程）：一个 hub-server 进程托管 N 份 job 账本、跨课程轮转派发，
 *  训练循环也允许多门课同时跑。于是控制台需要两个新面：
 *    ① **并行总览**：每门在训课程一行（状态 / iter / 队列深度 / 在飞 / 离线 / 竞速）——
 *       它是「为什么某门课在饿着」的唯一答案面；
 *    ② **worker 登记**：把 GPU push worker 写进 rl-config（hub 按 mtime 热重载）并看它的探活态。
 *
 *  本模块**只放类型与纯函数**（无 IO、无 node: 模块）——解析与合并都是最容易写错、
 *  也最值得单测的部分，故与传输层分开。 */

// ────────────────────────── hub 观测面（GET /admin/queue） ──────────────────────────

/** hub 的毒包熔断阈值（`hub/server.py::FREEZE_AFTER_RECLAIMS` 的**镜像常量**）。
 *
 *  为什么镜像在这里：面板要把「零回传 3 次」说成「到了阈值」才读得懂，而控制台不能 import python。
 *  权威仍在 python —— `tests/poison-unfreeze.test.ts` 对着源码文本核对这一个字面量，
 *  改了阈值不改这里就红（与 `kickstart-receipt` 的镜像常量同规）。 */
export const FROZEN_RECLAIMS = 3

/** 被毒包熔断冻住的一份 job（hub `_frozen` 的一条记录，plan/accident.plan.md §4.1）。
 *
 *  为什么要有它上屏：「已冻的 job 不在 pending 里」 ⇒ 只给队列深度的话，操作员看到的只是
 *  「队列莫名其妙短了」，而真正的事实是「这份 payload 认领 N 次零回传，hub 主动把它拿出了池子」。
 *  冻住 ≠ 死亡：人工确认（`POST /admin/unfreeze`）后回池可重领——这是熔断唯一的可逆口。 */
export interface FrozenJobView {
  jobId: string
  /** 「认领后零回传」次数（熔断判据；hub 侧阈值 3）。 */
  reclaims: number
  /** 最后一次零回传的认领者身份（空串 = 无身份）。 */
  worker: string
  /** 落冻时刻（epoch 秒；0 = 缺失）。 */
  ts: number
}

/** 一条在飞 job 的观测明细（hub `queue_state` 的 inflight 行，2026-10-02 pill 精确化）。
 *
 *  `claimed_ago` / `computing_ago` 是 hub 新增的观测字段（旧 hub 没有 ⇒ `null`）——
 *  **null 不是 0**：「没有这条记录」与「刚刚认领」是两件事，编 0 会把卡死读成刚刚开始。 */
export interface HubInflightView {
  /** hub 侧 job_id（与训练侧 `LoopInflightView.jid` 对号用）。 */
  jobId: string
  /** 归属课程（2026-10-09，plan/dashboard-ppo-live-rows）：旧 hub 没有 ⇒ `''`（读面据实标缺）。 */
  course: string
  /** 轮次（同上；旧 hub / 无 manifest ⇒ `null`——**不编 0**）。 */
  it: number | null
  /** 持有人（worker 身份）；空串 = 无身份（旧 worker / 手写 curl）。 */
  worker: string
  /** 心跳龄（秒）；null = 缺失（旧 hub）——不编 0。 */
  heartbeatAgo: number | null
  /** 认领龄（秒）；null = 旧 hub 没这一条 ⇒ 不升级「卡住」（不编龄）。 */
  claimedAgo: number | null
  /** 开算龄（秒，`POST /jobs/{id}/start` 起算）；null = 未开算 / 旧 hub。 */
  computingAgo: number | null
  /** 进度龄（秒，`POST /jobs/{id}/epoch` 起算）；null = 没有进度信号 / 旧 hub。
   *
   *  ★2026-11-12（g1c-4s2e 报障）：BC 作业**从不**打 `/start`（BC 执行链在 `job_round` 之前
   *  早退）⇒ `computingAgo` 对 BC 永远是 null。它的活性只在每 epoch 的进度回传上；不读这一列，
   *  「认领了却没开算」会在 5 分钟后把一门正常训练的 BC 课画成红色「卡住」。 */
  progressAgo: number | null
}

/** **接管（hold）**：自主 worker 领到了这门课的整段（hub `queue_state` 每课行的 `hold`）。
 *
 *  这是「谁在跑这门课」的**唯一真源**（plan/worker-type-dispatch-model §1.1）：云机 claim 成功
 *  ∧ 任务包在盘才建立；活性**只认进度信号**（心跳不算，§68 的假活教训）。dashboard 只读它，
 *  不自己派生第二份（与旧 authority 同一条接线纪律）。
 *  `null` = 没有接管 / 旧 hub 没上报 ⇒ 读面标「未知」，不编。 */
export interface HubHoldView {
  /** 持有人（worker 身份）；空串 = 无身份。 */
  workerId: string
  /** `live` = 进度新鲜（该课对协作盘压下不派 + 本机 held）；
   *  `stale` = 进度静默超阈（**自动恢复协作派发**，新盘可直接 claim 接管）。 */
  state: 'live' | 'stale'
  /** 最近一次进度信号的墙钟秒（0 = 无记录）。 */
  lastProgressAt: number
  /** 接管建立时刻（墙钟秒；0 = 未知）。 */
  at: number
  /** 距判掉线的剩余秒（hub `hold.expires_in` = min(进度余量, TTL 余量)；0 = 未知）。 */
  expiresIn: number
  /** hub 应答里**真的给了** `state` 键（2026-10-23，plan/offline-hold-stale-fallback §3-S1d）。
   *
   *  为什么单列一个位：`parseHold` 为**派发**保守，把缺 `state` 的旧 hub 默认成 `'stale'`；
   *  而「本机已接管 rollout」的横幅是一个**判断**，吃那个默认值会在旧 hub 上误报。
   *  横幅只认 `stateExplicit === true`。 */
  stateExplicit?: boolean
}

/** **导包软态**（`pending_export`）：有人正给这门课导包（claim 遇缺包/包旧）。
 *
 *  它**不占任何闸**（照常派发、本机照跑）——只服务两件事：告诉别的盘「有人在导包」
 *  （清单排序靠后）与做停滞告警的锚点（plan §1.3 状态表）。 */
export interface HubPendingExportView {
  /** 触发方（worker id；空串 = 无身份）。 */
  by: string
  /** 首次记录时刻（墙钟秒；0 = 未知）——**首写为谁**（后续轮询不推着它走）。 */
  at: number
}

/** 读面新鲜度标注（P1-11）：读失败时保留上一拍值并带它上屏；`null` = 本拍读成功。
 *
 *  `since` = **连续失败的起点**（epoch ms）。超窗（一个刷新周期）后不再保旧值，整块显示
 *  「未知（读面失败 Ns）」——保旧值有限度，不无限保（plan §3.10-3 / R4-e）。 */
export interface ReadStaleView {
  since: number
  reason: string
}

/** 单课程队列行（hub `queue_state()` 的一行）。 */
export interface HubQueueCourseView {
  /** **接管**（★M4）：谁在跑这门课（`null` = 没人接管 / 旧 hub）。 */
  hold: HubHoldView | null
  /** **导包软态**（★M4）：有人在导包（`null` = 没有 / 旧 hub）。 */
  pendingExport: HubPendingExportView | null
  /** 可领取 job 数（= 队列深度）。 */
  pending: number
  /** 在飞（租约未过期）条数。 */
  inflight: number
  /** 队首 job_id（无 → null）。 */
  nextJob: string | null
  /** 在飞持有人（worker 身份）；空串 = 无身份（旧 worker / 手写 curl）。 */
  holders: string[]
  /** 该课停机达令（按课程；旧 hub 无此字段 ⇒ false）。 */
  halt: boolean
  /** 在飞明细（holder / 认领龄 / 心跳龄 / job_id）——jid 连接与悬停全因靠它。 */
  inflightDetail: HubInflightView[]
  /** 毒包熔断冻结的 job（§4.1）；空数组 = 没有冻的（不是「不可知」）。 */
  frozen: FrozenJobView[]
}

/** hub 调度面观测（`/admin/queue` 归一化后的视图）。 */
export interface HubQueueView {
  courses: Record<string, HubQueueCourseView>
  /** 轮转序（hub 启动时的课程表）。 */
  order: string[]
  /** 上一份派发到的课程（轮转游标；null = 还没派过）——「最近派发」那一列。 */
  cursor: string | null
  /** 在本轮转里能拿到活的课程数（★M4 口径 = 非 live-hold 且有活；被 hold 压住的课不算）。 */
  activeCourses: number
  /** 窗口内活跃 worker 数（避让链/观测用）。 */
  activeWorkers: number
  /** worker 上报的**预取状态**（`worker_prefetch`；plan/dashboard-ppo-live-rows）。
   *  空对象 = 旧 hub 没这个键 / 当前没有人在上报（两者对读面同义：只有 hub 侧两段可看）。 */
  workerPrefetch: Record<string, HubWorkerPrefetchView>
  /** 近期报过到的**自主盘**（hub `offline_disk.recent`；★P2-5 的「最近露面面」之一）。
   *  `null` = 旧 hub 没上报（不可知 ≠ 没盘）。 */
  offlineDisks: string[] | null
  /** 云端停机达令（随任务同发；不停任务）。 */
  halt: boolean
  /** 近期（`PEEKED_WINDOW_SEC`）被 worker `peek` 扫到过的课程集；
   *  **null = hub 未上报（旧版 hub）** ⇒ 不区分「排队·无人取」与「预取中」。 */
  peekedCourses: string[] | null
}

/** 首页 live 行里的一条 job 引用（`plan/dashboard-ppo-live-rows`）。
 *
 *  `course` / `it` 由 **hub 解析**（`course_of` + manifest）：worker 只报 jid。解析不出时
 *  留空串 / `null`——读面据实标「不可知」（`?:it?`），**不编**轮次。 */
export interface HubJobRefView {
  jobId: string
  course: string
  it: number | null
}

/** 一台 worker 上报的预取状态（hub `queue_state().worker_prefetch[worker]`）。 */
export interface HubWorkerPrefetchView {
  /** 已下好（软持有入暂存区）的候选。 */
  held: HubJobRefView[]
  /** 正在下载的候选（进程内 in-flight，只有 worker 自己知道）。 */
  dl: HubJobRefView[]
  /** 上报龄（秒）——时效性读数，配 TTL 才有意义。 */
  age: number | null
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/** 可空数字（观测面的「缺失」必须是 null，不是 0——见 `HubInflightView`）。 */
function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

/** 解析 `/admin/queue` 每课的 `frozen` 块（`{job_id: {reclaims, worker, ts}}`）→ 列表。
 *
 *  宽容解析（与整个 `/admin/queue` 同规）：形状不符 → 空数组（缺这一块 = 这个 hub 版本
 *  还没有熔断，而不是「没有冻的 job」——但两者对操作员都是「无需处理」，故不另设不可知态）。 */
/** 解析一条 job 引用（`{job_id, course, it}`）；没有 job_id ⇒ null（不是引用）。
 *
 *  ⚠ `it` 走 `numOrNull`：**`null` 不是 0**——旧 hub / manifest 缺轮次时读面必须能区分
 *  「不可知」与「第 0 轮」（与 `HubInflightView` 的龄同一纪律）。 */
export function parseJobRef(raw: unknown): HubJobRefView | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const jobId = typeof o.job_id === 'string' ? o.job_id : ''
  if (!jobId) return null
  return {
    jobId,
    course: typeof o.course === 'string' ? o.course : '',
    it: numOrNull(o.it),
  }
}

/** 解析 `/admin/queue` 的 `worker_prefetch` 块：`{worker: {held, dl, age}}`。
 *
 *  宽容（与整份 `/admin/queue` 同规）：形状不符 ⇒ 空对象（旧 hub 没这个键 / 上报面坏了），
 *  一行都不编。 */
export function parseWorkerPrefetch(raw: unknown): Record<string, HubWorkerPrefetchView> {
  const out: Record<string, HubWorkerPrefetchView> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [worker, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!worker || !v || typeof v !== 'object') continue
    const o = v as Record<string, unknown>
    const refs = (x: unknown): HubJobRefView[] =>
      (Array.isArray(x) ? x : []).map(parseJobRef).filter((r): r is HubJobRefView => r !== null)
    out[worker] = { held: refs(o.held), dl: refs(o.dl), age: numOrNull(o.age) }
  }
  return out
}

export function parseFrozenBlock(raw: unknown): FrozenJobView[] {
  if (!raw || typeof raw !== 'object') return []
  const out: FrozenJobView[] = []
  for (const [jobId, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!jobId) continue
    const rec = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
    out.push({
      jobId,
      reclaims: num(rec.reclaims),
      worker: typeof rec.worker === 'string' ? rec.worker : '',
      ts: num(rec.ts),
    })
  }
  return out.sort((a, b) => b.reclaims - a.reclaims || a.jobId.localeCompare(b.jobId))
}

/** 解析 `/admin/queue` 每课行的 `hold` 块（★M4；宽容：形状不符 → null）。
 *
 *  `state` 缺省 `'stale'`（**不编 live**）：拿不到活性证据时，宁可当「没人有效地跑着」
 *  ——那一边的后果是「照常派发 + 本机照跑」（正常训练），而误报 live 会把一门正常课压住。 */
export function parseHold(raw: unknown): HubHoldView | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const workerId = typeof o.worker_id === 'string' ? o.worker_id : ''
  const state = o.state === 'live' ? 'live' : 'stale'
  // `worker_id` 与 `state` 都缺 = 根本不是 hold 块（旧 hub 的 `{}`）⇒ 没有接管。
  if (!workerId && !('last_progress_at' in o)) return null
  return {
    workerId,
    state,
    lastProgressAt: num(o.last_progress_at),
    at: num(o.at),
    expiresIn: num(o.expires_in),
    // 「state 真的给过」与「默认成 stale」分开——横幅判据要用前者（见 `HubHoldView`）。
    stateExplicit: 'state' in o,
  }
}

/** 解析 hub `/admin/queue` 的 `offline_disk` 块（★P2-5 的「最近露面面」）。
 *
 *  `null` = 旧 hub 没上报（**不可知 ≠ 没盘**：旧版 hub 不知道自主盘这个东西）；
 *  空数组 = 报了且窗口内没盘。 */
export function parseOfflineDisks(raw: unknown): string[] | null {
  if (!raw || typeof raw !== 'object') return null
  const recent = (raw as Record<string, unknown>).recent
  if (!Array.isArray(recent)) return null
  return recent.filter((x): x is string => typeof x === 'string' && !!x)
}

/** 解析 `/admin/queue` 每课行的 `pending_export` 块（★M4；宽容：形状不符 → null）。 */
export function parsePendingExport(raw: unknown): HubPendingExportView | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const at = num(o.at)
  if (at <= 0 && typeof o.by !== 'string') return null
  return { by: typeof o.by === 'string' ? o.by : '', at }
}

/** 解析 hub `/admin/queue` 的响应体 → 视图；形状不符 → null（UI 显示空态，不炸整页）。
 *
 *  宽容解析是刻意的：hub 是独立进程、可能比控制台新/旧一个版本；缺字段退化为 0/空
 *  比让整个 /api/state 500 好得多（与 console 其它只读面的容错口径一致）。 */
export function parseHubQueue(body: unknown): HubQueueView | null {
  if (!body || typeof body !== 'object') return null
  const raw = body as Record<string, unknown>
  if (!raw.courses || typeof raw.courses !== 'object') return null
  const courses: Record<string, HubQueueCourseView> = {}
  for (const [name, v] of Object.entries(raw.courses as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue
    const c = v as Record<string, unknown>
    const inflightRaw = Array.isArray(c.inflight) ? (c.inflight as unknown[]) : []
    const holders: string[] = []
    const inflightDetail: HubInflightView[] = []
    for (const it of inflightRaw) {
      if (it && typeof it === 'object') {
        const i = it as Record<string, unknown>
        const w = i.worker
        holders.push(typeof w === 'string' ? w : '')
        inflightDetail.push({
          jobId: typeof i.job_id === 'string' ? i.job_id : '',
          course: typeof i.course === 'string' ? i.course : '',
          it: numOrNull(i.it),
          worker: typeof w === 'string' ? w : '',
          heartbeatAgo: numOrNull(i.heartbeat_ago),
          claimedAgo: numOrNull(i.claimed_ago),
          computingAgo: numOrNull(i.computing_ago),
          progressAgo: numOrNull(i.progress_ago),
        })
      }
    }
    courses[name] = {
      hold: parseHold(c.hold),
      pendingExport: parsePendingExport(c.pending_export),
      pending: num(c.pending_n),
      inflight: inflightRaw.length,
      nextJob: typeof c.next_job === 'string' ? c.next_job : null,
      holders,
      halt: c.halt === true,
      inflightDetail,
      frozen: parseFrozenBlock(c.frozen),
    }
  }
  return {
    courses,
    order: Array.isArray(raw.order)
      ? raw.order.filter((x): x is string => typeof x === 'string')
      : [],
    cursor: typeof raw.cursor === 'string' && raw.cursor ? raw.cursor : null,
    activeCourses: num(raw.active_courses),
    activeWorkers: num(raw.active_workers),
    halt: raw.halt === true,
    // worker 上报的预取状态（plan/dashboard-ppo-live-rows）：缺这个键 = 旧 hub / 没人上报。
    workerPrefetch: parseWorkerPrefetch(raw.worker_prefetch),
    // null = 旧版 hub 没上报（不可知 ≠ 不在窗口——前者退化成「排队中」）。
    peekedCourses: Array.isArray(raw.peeked_courses)
      ? (raw.peeked_courses as unknown[]).filter((x): x is string => typeof x === 'string')
      : null,
    offlineDisks: parseOfflineDisks(raw.offline_disk),
  }
}

// ────────────────────────── 离线段进度（GET /admin/offline） ──────────────────────────

/** 一次离线段（一个 run_id 手）已回传到 hub 的逐轮产物统计。
 *
 *  为什么需要它：离线课的段内几轮**不在课程账本里**（hub 不跑那些轮，训练侧也没参与），
 *  唯一能回答「它在跑还是挂了」的事实就是产物目录里最近一轮的时间戳。 */
export interface OfflineRunView {
  /** 已收到的轮次（升序）。 */
  its: number[]
  /** 已收到的轮数（= `its.length`；hub 也单独给，两者对不上时以 `its` 为准）。 */
  count: number
  /** 最近一件产物的 mtime（epoch 秒）；0 = 没读到。 */
  lastMtime: number
}

/** 解析 hub `/admin/offline` 的响应体 → `{课: {runId: 段内进度}}`；形状不符 → null。
 *
 *  宽容解析（与 `parseHubQueue` 同规）：hub 可能比控制台新/旧一个版本，缺字段退化成
 *  空表比让整页 /api/state 500 好。 */
export function parseOfflineProgress(
  body: unknown,
): Record<string, Record<string, OfflineRunView>> | null {
  if (!body || typeof body !== 'object') return null
  const raw = (body as Record<string, unknown>).progress
  if (!raw || typeof raw !== 'object') return null
  const out: Record<string, Record<string, OfflineRunView>> = {}
  for (const [course, runsRaw] of Object.entries(raw as Record<string, unknown>)) {
    if (!course || !runsRaw || typeof runsRaw !== 'object') continue
    const runs: Record<string, OfflineRunView> = {}
    for (const [runId, v] of Object.entries(runsRaw as Record<string, unknown>)) {
      if (!runId || !v || typeof v !== 'object') continue
      const r = v as Record<string, unknown>
      const its = Array.isArray(r.its)
        ? (r.its as unknown[]).filter(
            (x): x is number => typeof x === 'number' && Number.isFinite(x),
          )
        : []
      its.sort((a, b) => a - b)
      runs[runId] = {
        its,
        // count 缺/不实（与 its 长度不符）时以 its 为准：轮次数是能数出来的事实。
        count: typeof r.count === 'number' && Number.isFinite(r.count) ? r.count : its.length,
        lastMtime: num(r.last_mtime),
      }
    }
    if (Object.keys(runs).length) out[course] = runs
  }
  return out
}

/** 一次离线段（run）在 hub 侧的**段末摘要**（`/admin/offline.results[课][run_id]`）。
 *
 *  它是 T6 转交的判决输入：控制台在导入后按 `runId` 对齐它，只有在「自报跑满 ∧ 末轮号
 *  也一致」时才让 python 落 `run_complete`（半段导入不得亮横幅）。 */
export interface OfflineResultView {
  /** 云机自报的末轮号。 */
  itEnd: number
  /** 云机自报的停止态（complete/budget/failed/noop/…）。 */
  state: string
  /** 云机自报**跑满计划区间**（`end_it_reached`；只有它才是「已完成」）。 */
  endItReached: boolean
  /** 段末三态（J2，`open`/`course`/`segment`；`''` = 旧 hub/旧云机/非段末）。
   *
   *  为什么必须有它（评审 P1-3）：`endItReached` 只说「计划区间跑完了」，而**无限课的每
   *  一段**都满足它 ⇒ 每段导入都亮一次「已完成」灰横幅（而课根本没完）。转交
   *  `run_complete` 的判据因此是「`endItReached` ∧ 不是 `open`/`segment`」——
   *  `''`（不可知）按旧行为转交（旧 hub 与旧云机的组合不得因此静默不打横幅）。 */
  segEndKind: string
  /** hub 收到这份摘要的时刻（epoch 秒；0 = 旧 hub 不带）。 */
  receivedAt: number
}

/** 一门课的停滞告警（`/admin/offline.stalled`；T8）。
 *
 *  判据全部来自已有事实（租约龄 / 补传进度 mtime / 翻 mode 时刻）——自动交接把本机停采后，
 *  这是「云机根本没跑」与「一切正常」的唯一分界线。 */
export interface OfflineStalledView {
  course: string
  /** `running-stale`（有租约但进度超阈值）· `pending-export`（已翻 offline 无人跑超阈值）。 */
  why: 'running-stale' | 'pending-export' | ''
  /** 当前持有人 worker_id（没有 = 空串）。 */
  holder: string
  /** 最近一件补传产物的 mtime（epoch 秒；0 = 没读到）。 */
  lastMtime: number
  /** hub 把该课翻成 offline 的时刻（epoch 秒；0 = 无记录）。 */
  flippedAt: number
  /** 距最近一件事（进度 mtime 或翻 mode 时刻）的秒数。 */
  ageSec: number
}

/** `/admin/offline.leases[课]`：该课离线租约的持有人事实（P0-11 / P1-6）。
 *
 *  `stale` = 连续静默超阈（新盘可直接接管，hub 自动回收——**不是故障**）；`revoked` = 墓碑
 *  （切在线/交还自动时撤销，旧 worker 心跳收 409 revoked）。两块徽标的唯一事实源。 */
export interface OfflineLeaseView {
  workerId: string
  /** 连续静默秒数（心跳停多久了）。 */
  silentSec: number
  /** 静默超阈 ⇒ 新盘可直接接管（hub 自动回收；不是故障）。 */
  stale: boolean
  /** 墓碑（撤销后保留条目便于排障；旧 worker 心跳收 409 revoked）。 */
  revoked: boolean
  /** 距到期（秒）。 */
  expiresIn: number
}

/** 解析 `/admin/offline` 的 `leases`；整块缺 → null（旧 hub / 端点不存在）。
 *
 *  与其余观测面同规的宽容解析：坏条目跳过，不让整页 /api/state 500。 */
export function parseOfflineLeases(body: unknown): Record<string, OfflineLeaseView> | null {
  if (!body || typeof body !== 'object') return null
  const raw = (body as Record<string, unknown>).leases
  if (!raw || typeof raw !== 'object') return null
  const out: Record<string, OfflineLeaseView> = {}
  for (const [course, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!course || !v || typeof v !== 'object') continue
    const r = v as Record<string, unknown>
    out[course] = {
      workerId: typeof r.worker_id === 'string' ? r.worker_id : '',
      silentSec: num(r.silent_sec),
      stale: r.stale === true,
      revoked: r.revoked === true,
      expiresIn: num(r.expires_in),
    }
  }
  return out
}

/** `/admin/offline` 的完整观测面（进度 + 租约 + 段末摘要 + 停滞告警）。 */
export interface OfflineAdminView {
  progress: Record<string, Record<string, OfflineRunView>>
  /** 离线租约一览（`/admin/offline.leases`；`null`/缺省 = 旧 hub 没上报）。 */
  leases?: Record<string, OfflineLeaseView> | null
  results: Record<string, Record<string, OfflineResultView>>
  stalled: OfflineStalledView[]
}

/** 解析 hub `/admin/offline` 的 `results`（段末摘要）；缺/坏形状 → null（旧版 hub）。 */
export function parseOfflineResults(
  body: unknown,
): Record<string, Record<string, OfflineResultView>> | null {
  if (!body || typeof body !== 'object') return null
  const raw = (body as Record<string, unknown>).results
  if (!raw || typeof raw !== 'object') return null
  const out: Record<string, Record<string, OfflineResultView>> = {}
  for (const [course, runsRaw] of Object.entries(raw as Record<string, unknown>)) {
    if (!course || !runsRaw || typeof runsRaw !== 'object') continue
    const runs: Record<string, OfflineResultView> = {}
    for (const [runId, v] of Object.entries(runsRaw as Record<string, unknown>)) {
      if (!runId || !v || typeof v !== 'object') continue
      const r = v as Record<string, unknown>
      runs[runId] = {
        itEnd: typeof r.it_end === 'number' && Number.isFinite(r.it_end) ? r.it_end : 0,
        state: typeof r.state === 'string' ? r.state : '',
        endItReached: r.end_it_reached === true,
        // 段末三态（J2）：缺/非字符串 ⇒ `''`（旧 hub）——判据侧按「不可知 = 旧行为」。
        segEndKind: typeof r.seg_end_kind === 'string' ? r.seg_end_kind : '',
        receivedAt: num(r.received_at),
      }
    }
    if (Object.keys(runs).length) out[course] = runs
  }
  return out
}

/** 解析 hub `/admin/offline` 的 `stalled`（停滞告警）；缺/坏形状 → null（旧版 hub）。
 *
 *  宽容解析（与 `parseHubQueue` 同规）：hub 可能比控制台新/旧一个版本；**坏条目跳过**
 *  而不是让整页 /api/state 500。 */
export function parseOfflineStalled(body: unknown): OfflineStalledView[] | null {
  if (!body || typeof body !== 'object') return null
  const raw = (body as Record<string, unknown>).stalled
  if (!Array.isArray(raw)) return null
  const out: OfflineStalledView[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const course = typeof r.course === 'string' ? r.course : ''
    if (!course) continue
    const holderRaw = r.holder
    const holder =
      holderRaw &&
      typeof holderRaw === 'object' &&
      typeof (holderRaw as Record<string, unknown>).worker_id === 'string'
        ? String(((holderRaw as Record<string, unknown>).worker_id ?? '') as string)
        : ''
    out.push({
      course,
      why: r.why === 'running-stale' || r.why === 'pending-export' ? r.why : '',
      holder,
      lastMtime: num(r.last_progress_mtime),
      flippedAt: num(r.flipped_at),
      ageSec: num(r.age_sec),
    })
  }
  return out
}

/** 完整读面（progress + results + stalled）；`progress` 缺失 → null（不是 hub 的应答）。 */
export function parseOfflineAdmin(body: unknown): OfflineAdminView | null {
  const progress = parseOfflineProgress(body)
  if (progress === null) return null
  return {
    progress,
    leases: parseOfflineLeases(body),
    results: parseOfflineResults(body) ?? {},
    stalled: parseOfflineStalled(body) ?? [],
  }
}

/** 一门课的全部离线段：已收到的总轮数 + 最后一轮号 + 最近时间戳（跨 run 取最大）。 */
export function offlineSummary(runs: Record<string, OfflineRunView> | undefined): {
  rounds: number
  lastIter: number | null
  lastMtime: number
} {
  if (!runs) return { rounds: 0, lastIter: null, lastMtime: 0 }
  let rounds = 0
  let lastIter: number | null = null
  let lastMtime = 0
  for (const r of Object.values(runs)) {
    rounds += r.count
    for (const it of r.its) lastIter = lastIter === null ? it : Math.max(lastIter, it)
    lastMtime = Math.max(lastMtime, r.lastMtime)
  }
  return { rounds, lastIter, lastMtime }
}

// ────────────────────────── 并行总览行 ──────────────────────────

export interface CourseOverviewRow {
  course: string
  /** trainingLoop 进程存活（registry 按课程键控）——「在训」的唯一判据。 */
  training: boolean
  /** 该课账本尾行的 iteration 号（无账本/无 iteration → null）。 */
  iter: number | null
  /** hub 侧**接管**（谁在跑这门课；`null` = 没人接管 / 旧 hub）。 */
  hold: HubHoldView | null
  /** 导包软态（有人在导包；`null` = 没有 / 旧 hub）。 */
  pendingExport: HubPendingExportView | null
  /** hub 是否认识这门课（false = 没在该 hub 的课程表里）。 */
  hubSeen: boolean
  queuePending: number
  inflight: number
  /** 离线段内已回传的轮数（**不在课程账本里**：那些轮由云机自己跑）。 */
  offlineRounds: number
  /** 段内已收到的最新轮号（null = 没收到任何一轮）。 */
  offlineLastIter: number | null
  /** 段内最近一件产物的 mtime（epoch 秒）；0 = 无。 */
  offlineLastMtime: number
  /** 该课被毒包熔断冻结的 job（§4.1）；空 = 没有（hub 无应答时也是空——见 `hubOnline`）。 */
  frozen: FrozenJobView[]
  /** 该课 hub 停机达令（按课程；hub 不可达时恒 false）。 */
  halt: boolean
  /** 在飞明细（hub 观测；空 = 没有在飞 / 旧 hub 无明细）——pill 的 jid 连接与 title 靠它。 */
  inflightDetail: HubInflightView[]
  /** 最老在飞的认领龄（秒）；null = 没有在飞 / 旧 hub 缺 `claimed_ago`（⇒ 不升级「卡住」）。 */
  stuckSec: number | null
  /** 该课是否在近期预取窗口内；null = hub 未上报（旧 hub）⇒ 退化为「排队中」。 */
  peeked: boolean | null
  /** 待领队首 job_id（hub 观测；null = 没有待领 / hub 不可达）——悬停「队首 jid」。 */
  nextJob: string | null
  /** 离线租约（`/admin/offline.leases`；`null`/缺省 = 没有租约 / 旧 hub）——stale/墓碑徽标用。 */
  lease?: OfflineLeaseView | null
  /** **本机接管 rollout 的降级事实**（2026-10-23，plan/offline-hold-stale-fallback §3-S1d）。
   *
   *  判据= `rollout_src=='node'` ∧ hub 明确答 `state=='stale'`（不是「缓存里的条目过期」）。
   *  `null` = 没降级 / 不可知（hub 不可达、旧 hub、或 state 是默认值而非 hub 真给的）。
   *  `silentSec` = 云机静默秒数（`lastProgressAt` 已由服务端算成秒；null = 没有进度读数）。
   *  缺省/`null` = 没降级（与 `lease` 同一宽容度：手搭的行不必人人补这个字段）。 */
  collectFallback?: { silentSec: number | null } | null
}

/** 恒等在训课程 ∩ hub 课程表 ∩ 查看课程的课程清单（保持入参顺序：`training` 是服务端的
 *  **开课顺序**（先开的在前，见 `enabledCoursesByOpenOrder`），其余按调用方给的课程清单序）。 */
export function overviewCourseNames(input: {
  courses: string[]
  training: string[]
  hubOrder: string[]
  viewing: string
}): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const c of [...input.training, ...input.hubOrder, ...input.courses, input.viewing]) {
    if (!c || seen.has(c)) continue
    seen.add(c)
    out.push(c)
  }
  return out
}

/** 组装总览行（纯函数；hub 不可达时 queue=null ⇒ 队列列显示 `—`）。 */
export function buildCourseRows(input: {
  courses: string[]
  training: string[]
  queue: HubQueueView | null
  iters: Record<string, number | null>
  /** 逐课程的离线段进度（`parseOfflineProgress` 的产物；缺 = 没读到）。 */
  offline?: Record<string, Record<string, OfflineRunView>> | null
  /** 逐课程的离线租约（`parseOfflineLeases` 的产物；缺 = 没读到 / 旧 hub）。 */
  leases?: Record<string, OfflineLeaseView> | null
  /** 逐课程**生效的** rollout 位置（`resolveRolloutSrc` 已把 auto/retired 解成 local|node）。
   *  缺 = 不可知 ⇒ `collectFallback` 恒 null（不猜）。 */
  rolloutSrc?: Record<string, 'local' | 'node'>
  /** 「现在」的墙钟秒（测试注入；缺省 `Date.now()/1000`）。 */
  nowSec?: number
}): CourseOverviewRow[] {
  const training = new Set(input.training)
  const nowSec = input.nowSec ?? Date.now() / 1000
  return input.courses.map((course) => {
    const q = input.queue?.courses[course]
    const seg = offlineSummary(input.offline?.[course])
    const inflightDetail = q?.inflightDetail ?? []
    // 降级（本机接管 rollout）：只认 hub **显式**答 stale 的 node 课（plan §3-S1d）。
    const hold = q?.hold ?? null
    const lapsed =
      input.rolloutSrc?.[course] === 'node' &&
      hold?.state === 'stale' &&
      hold.stateExplicit === true
    const collectFallback = lapsed
      ? { silentSec: hold.lastProgressAt > 0 ? Math.max(0, nowSec - hold.lastProgressAt) : null }
      : null
    // 最老那份的认领龄（「卡住」的判据输入）；全缺 `claimed_ago` ⇒ null（不编龄）。
    const claimed = inflightDetail.map((d) => d.claimedAgo).filter((x): x is number => x !== null)
    return {
      course,
      training: training.has(course),
      iter: input.iters[course] ?? null,
      hold,
      pendingExport: q?.pendingExport ?? null,
      collectFallback,
      hubSeen: q !== undefined,
      queuePending: q?.pending ?? 0,
      inflight: q?.inflight ?? 0,
      offlineRounds: seg.rounds,
      offlineLastIter: seg.lastIter,
      offlineLastMtime: seg.lastMtime,
      frozen: q?.frozen ?? [],
      halt: q?.halt ?? false,
      inflightDetail,
      nextJob: q?.nextJob ?? null,
      lease: input.leases?.[course] ?? null,
      stuckSec: claimed.length ? Math.max(...claimed) : null,
      peeked:
        input.queue && input.queue.peekedCourses !== null
          ? input.queue.peekedCourses.includes(course)
          : null,
    }
  })
}

/** 全 hub 范围被冻结的 job（跨课程展平，课程名有序）——面板「毒包熔断」横幅的数据源。
 *
 *  为什么展平：冻住的 job 是**事故现场**（同一份 payload 反复炸），操作员要看到的是
 *  「哪门课、哪份 job、几次、被谁」，而逐课行里的一个小角标读不出这些；解冻是**逐 job** 的
 *  动作（`POST /admin/unfreeze?job_id=`），所以列表形态最贴。 */
export function frozenJobs(
  overview: ParallelOverviewView | null,
): ({ course: string } & FrozenJobView)[] {
  if (!overview) return []
  const out: ({ course: string } & FrozenJobView)[] = []
  for (const row of overview.rows) {
    for (const f of row.frozen) out.push({ course: row.course, ...f })
  }
  return out
}

/** 整页总览视图（hub 行 + 每课行）。 */
export interface ParallelOverviewView {
  /** 命中的 hub 基址（无 = 没有任何 hub 在应答 `/admin/queue`）。 */
  hubUrl: string | null
  hubOnline: boolean
  activeCourses: number
  activeWorkers: number
  halt: boolean
  /** 最近派发到的课程（hub 轮转游标）；null = 还没派过或 hub 不可达。 */
  recentDispatch: string | null
  rows: CourseOverviewRow[]
  /** 逐课程的离线段进度（原始形状，UI 需要按 run 展开时用；缺 = 没读到）。 */
  offlineProgress: Record<string, Record<string, OfflineRunView>> | null
  /** 停滞告警（`/admin/offline.stalled`；T8）：`running` 无进度 / 已翻 offline 无人跑。
   *
   *  `null` = hub 不可达或旧版 hub（**不可知 ≠ 没停**——告警坞对 null 什么都不画，
   *  但课程矩阵的「hub 无应答」自会占位）。 */
  offlineStalled?: OfflineStalledView[] | null
  /** 逐课程离线租约（`/admin/offline.leases`；P2-1：告警坞文案补 `revoked`/`stale-holder`
   *  两态用——stale = 可接管、revoked = 已撤租。`null`/缺省 = 旧 hub 没上报，不猜。 */
  offlineLeases?: Record<string, OfflineLeaseView> | null
  /** 读面新鲜度（P1-11）：hub 探测失败但还在保旧值 ⇒ 带它；`null`/缺省 = 本拍读成功。 */
  stale?: ReadStaleView | null
}

/** 账本尾行里最后一个 `iteration` 事件的轮次（纯函数，可单测）。
 *
 *  **只认 `iteration` 事件**：同一本账本里还有 hub 追加的 `job_completed` / `job_failed`
 *  与训练侧写的 `run_start` / `run_complete`（多写者文件）——把 `job_completed` 的 it
 *  当轮次会读出「还没跑完的那一轮」，那是错的。
 *  节点 pill 的贡献水位另走 `latestSamplingRoundFromLedgerTail`（`rollout_end` 也算一轮的下界）。 */
export function latestIterFromLedgerTail(lines: string[]): number | null {
  return latestIterationFromLedgerTail(lines)?.iter ?? null
}

/** 账本尾行里**最近完成采样轮**的轮次 + `time`（纯函数，可单测）。
 *
 *  判据 = `rollout_end` **或** `iteration`（两者同 `iter`，是同一轮的两个落账时刻）：
 *  `rollout_end` 在采集收官即刻写（不等 PPO/权重回传），`iteration` 在同轮训练侧也完成时写。
 *  文件里后写的那条仍是同一轮 ⇒ **逆序取第一个命中** 就是最近完成的**采样**轮。
 *
 *  ★ 2026-10-19（用户口径）：pill 的贡献数要取「上一次完整 rollout/eval 轮的全部贡献」。
 *  只看 `iteration` 会整整滞后一轮（PPO 几十秒到几分钟），期间显示的是更早那轮；
 *  改看 `rollout_end` 后，水位在该轮采集收官时就落定——此时该轮 meta 行齐全、下一轮还没开始，
 *  计数既完整又不会把进行中那一轮截一半。旧账本没有 `rollout_end` 时自然回落到 `iteration`。
 *  ⚠ 仍**不能**认 `job_completed` / `job_failed` 的 `it`：那是还没跑完的那一轮。 */
export function latestSamplingRoundFromLedgerTail(
  lines: string[],
): { iter: number; time: string } | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (!line) continue
    if (!line.includes('"rollout_end"') && !line.includes('"iteration"')) continue
    try {
      const e = JSON.parse(line) as {
        event?: unknown
        iter?: unknown
        it?: unknown
        time?: unknown
      }
      if (e.event !== 'rollout_end' && e.event !== 'iteration') continue
      const it = typeof e.iter === 'number' ? e.iter : typeof e.it === 'number' ? e.it : null
      if (it !== null) return { iter: it, time: typeof e.time === 'string' ? e.time : '' }
    } catch {
      /* 写半行竞态：跳过该行看更早的 */
    }
  }
  return null
}

/** 账本尾行里最后一个 `iteration` 事件的**轮次 + `time`**（纯函数，可单测）。
 *
 *  `latestIterFromLedgerTail` 只要轮次；池历史还要「这一轮是**什么时候**完成的」
 *  （跨课按完成时刻选最新完成轮，见 `server/pool-history` §3.4）——`time` 由
 *  `biz/events.write_iteration` 写成 `strftime("%Y-%m-%d %H:%M:%S")`（训练机本地、无时区）。
 *  两者共用这里的一条读法，避免「只认 iteration」的判据出现第二份实现。 */
export function latestIterationFromLedgerTail(
  lines: string[],
): { iter: number; time: string } | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (!line || !line.includes('"iteration"')) continue
    try {
      const e = JSON.parse(line) as {
        event?: unknown
        iter?: unknown
        it?: unknown
        time?: unknown
      }
      if (e.event !== 'iteration') continue
      const it = typeof e.iter === 'number' ? e.iter : typeof e.it === 'number' ? e.it : null
      if (it !== null) return { iter: it, time: typeof e.time === 'string' ? e.time : '' }
    } catch {
      /* 写半行竞态：跳过该行看更早的 */
    }
  }
  return null
}

// ────────────────────────── push worker 登记 ──────────────────────────

/** 登记在册的 GPU push worker（rl-config `nodes[]` 里 `gpu_push` 的条目）。 */
export interface PushWorkerView {
  id: string
  url: string
  enabled: boolean
  concurrency: number
  /** 面板直探 `{url}/ping`（worker_server 的 `/ping`）：null = 未探（停用）。 */
  online: boolean | null
  /** 该 worker 当前是否在跑活（`/ping` 的 `busy`）；null = 未探。 */
  busy: boolean | null
  /** hub 派发器登记表里的探活结论（缺 = hub 未启用 push 派发 / 不可达）。 */
  hubOnline: boolean | null
  /** **worker 类型**（★P2-5，plan §1.5.4）：`autonomous` = 跑整段课程的自主盘 / `collaborative`
   *  = 只领 PPO/BC 作业的协作盘 / `null` = 还没露过面（不猜——登记表里的一行不等于它在干活）。
   *
   *  判据优先级（与 plan 同口径，纯观测、零新状态）：① **持 hold**（live 或 stale，含旧的
   *  离线租约持有人）⇒ 自主；② 否则看**最近一次露面面**：hub 的 `offline_disk` 报名 ⇒ 自主；
   *  队列在飞持有者 / hub 登记表 ⇒ 协作。两个面都没有它 ⇒ `null`。 */
  kind: 'autonomous' | 'collaborative' | null
}

export interface PushWorkerRegistryView {
  /** hub 基址（探测队列时命中的那个；null = 没有 hub 在应答）。 */
  hubUrl: string | null
  /** hub-server 是否带 `--push`（false = 只落了配置，hub 不会真派发）。 */
  mounted: boolean
  /** `rl.hub_push` 的**生效值**（缺省 true = 配了节点就走 hub 派发）。
   *  关掉则训练侧直推登记节点（`stack/push-config.ts::hubPushEnabled` 同口径）——它是
   *  「push 派发走不走中介」的唯一开关，故与登记表同屏放。 */
  hubPush: boolean
  workers: PushWorkerView[]
}

/** push worker 节点的 id 合法域（与 python `push_worker_from_node` 的校验同域：
 *  非空、无空白、无路径分隔符——它会进日志与 job 归属标记，含空格会让「谁在跑」读不出来）。 */
export function validWorkerId(id: string): boolean {
  return /^[A-Za-z0-9._-]{1,40}$/.test(id.trim())
}

// ────────────────────────── 离线 push 派发读面（W6） ──────────────────────────

/** hub `/admin/offline-push-workers` 的一台离线 worker（`disp.state().workers.workers[]`）。
 *
 *  ★ 不含 `key`（authKey）：hub 侧读面已脱敏（plan/push-mode-notebooks §6.7）。控制台只回答
 *  「哪台在线/忙、协议门过没过」，凭据回给浏览器没有任何用途。 */
export interface OfflinePushWorkerView {
  id: string
  url: string
  online: boolean
  busy: boolean
  queued: number
  done: number
  misses: number
  /** 协议门（`/offline/push/state` 的 `proto`）：`null` = 还没问过 ⇒ 不派发（保守方向）。 */
  protoOk: boolean | null
  proto: string
  lastErr: string
}

/** 一条在途 assignment（hub 侧账本；「谁在跑哪门课、拉到第几轮」的唯一读面）。 */
export interface OfflinePushAssignmentView {
  course: string
  workerId: string
  taskId: string
  runId: string
  phase: string
  /** hub 已入账的最高一轮。 */
  cursorIt: number
  /** 已入账的轮数（`revs` 条目数；不与 `cursorIt` 混：地板以下的轮不算）。 */
  rounds: number
  updatedAt: number
  conflict: string
}

/** 派发器本体（hub 应答脱敏后的投影）。 */
export interface OfflinePushStateView {
  capability: string
  dispatched: number
  failed: number
  conflicts: number
  assignments: OfflinePushAssignmentView[]
  workers: OfflinePushWorkerView[]
}

/** 控制台视图：hub 基址 + 挂载判据 + 派发器状态。 */
export interface OfflinePushView extends OfflinePushStateView {
  /** hub 基址（null = 没有 hub 在应答——由调用方回 null，不构造本视图）。 */
  hubUrl: string
  /** hub-server 是否挂了离线 push 派发：`false` = hub 明确答了 409/404；`null` = 这条端点
   *  本拍没答上（`/admin/queue` 有应答但派发器读面探测失败）——未知，不把没采到说成没启用。 */
  mounted: boolean | null
}

/** 宽容解析 `/admin/offline-push-workers` 的派发器体；`capability` 缺失 ⇒ null（不是它的应答）。
 *
 *  hub 可能比控制台新/旧一个版本：坏条目跳过，不让整页 /api/state 500（与其余读面同规）。 */
export function parseOfflinePushState(body: unknown): OfflinePushStateView | null {
  if (!body || typeof body !== 'object') return null
  const raw = body as Record<string, unknown>
  const capability = typeof raw.capability === 'string' ? raw.capability : ''
  if (!capability) return null
  const assignments: OfflinePushAssignmentView[] = []
  if (Array.isArray(raw.assignments)) {
    for (const item of raw.assignments) {
      if (!item || typeof item !== 'object') continue
      const r = item as Record<string, unknown>
      const course = typeof r.course === 'string' ? r.course : ''
      if (!course) continue
      const revs = r.revs && typeof r.revs === 'object' ? (r.revs as Record<string, unknown>) : {}
      assignments.push({
        course,
        workerId: typeof r.worker_id === 'string' ? r.worker_id : '',
        taskId: typeof r.task_id === 'string' ? r.task_id : '',
        runId: typeof r.run_id === 'string' ? r.run_id : '',
        phase: typeof r.phase === 'string' ? r.phase : '',
        cursorIt: num(r.cursor_it),
        rounds: Object.keys(revs).length,
        updatedAt: num(r.updated_at),
        conflict: typeof r.conflict === 'string' ? r.conflict : '',
      })
    }
  }
  const workers: OfflinePushWorkerView[] = []
  const reg =
    raw.workers && typeof raw.workers === 'object' ? (raw.workers as Record<string, unknown>) : {}
  const rows = Array.isArray(reg.workers) ? reg.workers : []
  for (const item of rows) {
    if (!item || typeof item !== 'object') continue
    const w = item as Record<string, unknown>
    const id = typeof w.id === 'string' ? w.id : ''
    if (!id) continue
    workers.push({
      id,
      url: typeof w.url === 'string' ? w.url : '',
      online: w.online === true,
      busy: w.busy === true,
      queued: num(w.queued),
      done: num(w.done),
      misses: num(w.misses),
      // 三态：只有显式 true/false 才算有结论（缺键 = 还没问过）。
      protoOk: w.proto_ok === true ? true : w.proto_ok === false ? false : null,
      proto: typeof w.proto === 'string' ? w.proto : '',
      lastErr: typeof w.last_err === 'string' ? w.last_err : '',
    })
  }
  return {
    capability,
    dispatched: num(raw.dispatched),
    failed: num(raw.failed),
    conflicts: num(raw.conflicts),
    assignments,
    workers,
  }
}
