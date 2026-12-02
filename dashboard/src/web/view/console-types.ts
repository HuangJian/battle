/** console-types.ts — 控制台整页视图类型（组件 / 节点 / 模式 / 指标 / 整页快照）与展示辅助。 */
import { OfflinePushView, ParallelOverviewView, PushWorkerRegistryView } from './course-overview'
import { ContributionBrief, PpoWorkerLiveView } from './contribution'
import { ErrorSummaryView } from './error-types'
import { LoopQueueView } from './loop-queue'
import { IterRow, PairedReferee } from './metric-types'
import { PhaseInfo } from './phase'

// ────────────────────────── 组件 / 节点 / 模式视图类型 ──────────────────────────

/** 卡数据源陈旧度（颜色+形状双编码：ok=绿圆 / refresh=黄半圆 / err=红方）。 */
export type StaleState = 'ok' | 'refresh' | 'err'

/** 组件作用域（服务端按 `core/registry.componentScope` 填）：
 *  singleton = 全机一份（selfNode）· shared = 一个进程服务所有课程（hub/隧道）· course = 按课程键控。
 *  卡片按它分组（服务面 vs 课程面，R3-3）——见 `component-groups.ts`。 */
export type ComponentScope = 'singleton' | 'shared' | 'course'

export interface ComponentView {
  key: string
  label: string
  /** running = 进程存活；stopped = 无存活进程；exited = 登记仍在但进程已死。 */
  status: 'running' | 'stopped' | 'exited'
  pid: number | null
  url: string | null
  course: string | null
  mode: string | null
  healthy: boolean | null
  /** 日志文件相对 nn-training/ 的路径。 */
  log: string | null
  logTail: string[]
  busy: boolean
  /** **作用域**（R3-3）：`shared` = 一个进程服务所有并行课程（hub/隧道，2026-09-18 起），
   *  不属于当前查看的课程；`singleton` = 全机一份（selfNode）；`course` = 按课键控。
   *  它决定卡片落在哪个**族**（`view/component-groups.ts::FAMILY_OF_SCOPE`），不再逐行上徽章
   *  （2026-09-20 删除：族标题已经说过一次）。
   *  **缺省/未知 ⇒ 按 `course` 渲染**（单侧保守）：误归类只是把行放进另一族，
   *  而凭空空贴「共享」会让操作员以为「停它就是停全局」（而它其实只停本课）——假承诺比缺标签贵。 */
  scope?: ComponentScope
  /** 需要展示的密钥型字段（仅 cloudflared：rl.remote_token，供用户复制贴给远端）。
   *  局域网只读与回环同权展示——只读是动作边界，不是数据边界（2026-09-09 用户指令）。 */
  secret?: string
  /** 非正常退出原因（§380 消费；服务端填充由该条目实施方完成）。 */
  error?: string | null

  // ── 接管事实（plan/dashboard-orphan-adoption §4；**只加不改**：status 枚举保持三值） ──
  /** 账本里有条目且登记的那个 pid 还活着（=「这是我起来并管着的」）。 */
  managed?: boolean
  /** 「这个 pid 是谁说的」：账本 / 组件自报 / 心跳 / 锁。null = 没有可信来源。 */
  pidSource?: 'registry' | 'self-report' | 'heartbeat' | 'lock' | null
  /** 启动时刻（epoch ms；账本 / 自报 / 锁三者的优先序）。 */
  startedAt?: number | null
  /** 已通过身份校验：点「启动」即可接管（不重启、不丢作业）。 */
  adoptable?: boolean
  /** 身份事实的人话摘要（「外部实例：sampler-agent，… 启动」/「身份未通过：…」）。 */
  detail?: string | null
}

/** push 执行面（**机群级**事实，2026-09-19：课程与 worker 节点正交 ⇒ 不再按课程键控）。
 *
 *  `mode` 由部署事实推出（`stack/push-config.ts::remoteExecutionFace`，与 python
 *  `resolve_transport`/`resolve_hub_push` 同序）：有登记节点 + `rl.hub_push` + hub 地址
 *  ⇒ hub 中介派发；有节点但缺 hub（或显式关掉）⇒ 直推；没节点 ⇒ pull（worker 来领）。
 *  `probes` 是逐节点 `/ping` 的后台探活（慢快照）。 */
export interface PushFleetProbe {
  mode: 'hub-dispatch' | 'direct-push' | 'pull'
  text: string
  detail: string
  nodes: number
  hubPush: boolean
  hubUrl: string
  probes: Array<{ id: string; url: string; healthy: boolean | null }>
}

/** 磁盘档位（wire 契约；agent 侧同口径 → `tools/agent/sampler-agent.ts::DiskLevel`）。
 *
 *  ⚠ 档位是**防抖后的展示口径，不是拒收判据**：回差带 `[floorMB, floorMB+Hyst]` 里 agent 照常收活
 *  ⇒ 「已在拒收作业」只能由 `freeMB < floorMB` 判（plan/self-node-disk-alert §4.2-F3）。 */
export type DiskLevel = 'ok' | 'warn' | 'critical'

/** 磁盘水位事实（agent `/v1/ping` 与 `/v1/status` 同源同拍的五字段）。
 *
 *  **五字段缺任一 ⇒ 调用方给 `null`**（旧 agent 只报 `freeMB` 也算缺）：不可知与 ok 是两件事，
 *  看板不得拿一个数自己编档位（阈值由 agent 报，看板不硬编码 MB）。 */
export interface DiskFactsView {
  freeMB: number
  level: DiskLevel
  warnMB: number
  /** 拒收地板（`freeMB < floorMB` ⇒ agent 对全部作业回 503）。 */
  floorMB: number
  /** **进档时刻**（换档才刷新）：告警坞 ack 的事件身份——同档不重复打断、换档/复发必重弹。 */
  since: number
}

/** 磁盘徽标口径（纯函数；`null` = 没有盘位事实 ⇒ 不画）。
 *
 *  人要看的是「还剩多少 + 要不要管」：`ok` 只报 MB（不喊狼），`warn`/`critical` 带档位字样。
 *  **不在这里说「已拒收」**——那是 `freeMB < floorMB` 的事，告警坞的 detail 负责（F3）。 */
export function selfDiskBadge(
  d: { freeMB: number; level: DiskLevel | null } | null,
): { text: string; tone: 'a' | 'y' | 'r' } | null {
  if (!d) return null
  const tone = d.level === 'critical' ? 'r' : d.level === 'warn' ? 'y' : 'a'
  const marked = d.level === 'warn' || d.level === 'critical'
  // `level === null`（旧 agent 没报档位）与 `ok` 渲染相同：报 MB 而不喊狼——但绝不编一个档位。
  return { text: marked ? `disk ${d.freeMB}MB（${d.level}）` : `disk ${d.freeMB}MB`, tone }
}

export interface NodeView {
  id: string
  url: string
  /** `gpu_push` 能力键 = PPO push worker（吃 job，不跑采样局）。 */
  gpuPush: boolean
  /** `offline_push` 能力键 = 离线 push worker（与 `gpu_push` 同属 job 侧，另一条派发腿）。
   *  可选（additive）：旧视图/夹具不带此键 ⇒ `nodeRole` 视为采样节点。 */
  offlinePush?: boolean
  enabled: boolean
  concurrency: number
  /** /v1/ping 实时探测；null = 未探测（disabled 时跳过）。 */
  online: boolean | null
  /** 慢节点（ping 失败但近期仍在成功结算，算力受限）：口径 = 「ping 超时 ≠ 掉线」。
   *  仅当 online === false 时有意义（在线节点无慢语义）。
   *  **2026-09-20 起 pill 行不再消费它**——健康度改由 `nodeHealth(最近完成轮贡献, 并发数)`
   *  判定（贡献数是「这台机器上一轮到底交没交活」的直接事实，ping 只是可达性）；
   *  本字段保留给 API / 节点统计表（`isSlowNode` 仍是服务端口径，见 pool-history）。 */
  slow: boolean
  codeHash: string | null
  cpus: number | null
  /** 磁盘水位（plan/self-node-disk-alert）：`null` = 旧 agent 没报或探测失败 ⇒ 不画（不推算）。 */
  disk: DiskFactsView | null
  busy: boolean
  /** 最近**完成采样轮**贡献数（该轮内该节点成功局数，rollout + eval；-1 = 无池数据）。
   *  「完成」= 训练账本已写该轮 `rollout_end`（采集收官即刻）或同轮 `iteration`
   *  ——进行中那一轮的半截计数不算数（否则先交活的节点看着健康、还没轮到的看着掉线）。
   *  ★ 2026-10-19 用户口径：取「上一次完整 rollout/eval 轮的全部贡献」，不必等 PPO 回传。
   *  ★ 2026-09-26（plan/nodes-decouple-from-course.plan.md）：跨**所有训练流**合并后，
   *  「最近完成轮」按**完成时刻**选（不是比 `it` 大小——`it` 是课程内序号、不可比）。
   *  与 `/api/pool` 的窗口内局数（`winRollout/winEval`）**同源同一份 `aggregateNodeHistory`**。
   *  ★ 2026-10-02：**一轮都没跑完的流不是候选**（它的完成时刻只会退化成 meta 文件 mtime，
   *  而它常常是最新写入的那个 ⇒ 抢走 winner ⇒ 没参与那轮的节点全被算成 0 局 ⇒
   *  `nodeHealth(0, 并发)` 判「离线」。现场：崩溃循环的 `h4-hurt-f75` 压过所有正常流，
   *  全场贡献最高的 `self`（9644 局）显示「贡献 0 / 离线」）。 */
  lastContrib: number
}

/** 节点健康度（2026-09-20 用户指令：**只由最近完成轮的贡献数**判定，与 ping 探测无关）。
 *
 *  · `offline` — 贡献 0（无池数据 -1 同判）⇒ 这一轮它没产出，标红的「离线」
 *  · `healthy` — 贡献 ≥ 节点并发数 ⇒ 满负荷产出
 *  · `slow`    — 0 < 贡献 < 并发数 ⇒ 在产出但没吃满并发，标琥珀的「缓慢」
 *
 *  纯函数、无 IO：`server/pool-history` 与浏览器 pill 行共用（客户端安全，见 view/index.ts）。 */
export type NodeHealth = 'healthy' | 'slow' | 'offline'

export function nodeHealth(contrib: number, concurrency: number): NodeHealth {
  if (!(contrib > 0)) return 'offline'
  return contrib >= (concurrency >= 1 ? concurrency : 1) ? 'healthy' : 'slow'
}

/** 节点角色 —— 由 rl-config 的**能力键**判定（不是名字、不是 label、不是有没有并发数）。
 *
 *  · `sampler`     — 跑 rollout / eval（拉模式，单位 = 局）；没有能力键的条目都是它
 *  · `gpu_push`    — hub 的 GPU push 派发腿，吃 PPO job（单位 = job）
 *  · `offline_push`— hub 的离线 push 派发腿（自主云机整段任务），同样吃 job
 *
 *  ★ 2026-11-02（用户报障「push worker 节点混在采样节点区，如 colab-o / kaggleO」）：三类条目
 *  同住 rl-config 的 `nodes[]`，只能靠能力键分开——按「有没有 concurrency / label 长什么样」猜
 *  必然把 push 机器渲染成「贡献 0 局」的离线采样节点。两个键同时挂（异常配置）时按 `gpu_push`
 *  收口：两条派发腿各自解析，UI 只作一行归属。 */
export type NodeRole = 'sampler' | 'gpu_push' | 'offline_push'

export function nodeRole(n: Pick<NodeView, 'gpuPush'> & { offlinePush?: boolean }): NodeRole {
  if (n.gpuPush) return 'gpu_push'
  return n.offlinePush ? 'offline_push' : 'sampler'
}

export interface NodeLocalView {
  id: 'local'
  /** 本机直跑槽数（rl.local_slots）；显式 0 = 直跑未启用（仍出芯片，slots=0）；
   *  配置缺失/非法（NaN）时整个 localNode 缺省不出。 */
  slots: number
  /** 最近**完成**轮贡献数（与节点同口径：该轮内 local 成功局数；-1 = 无池数据）。 */
  lastContrib: number
}

/** URL 展示整形（§361①）：协议 + 域名 + 尾 4 位。cloudflared 隧道域名过长，
 *  卡片内溢出换行——截断展示 + CopyButton 复制全量（title 仍给完整 URL）。 */
export function shortUrl(url: string): string {
  const m = url.match(/^(https?:\/\/[^/]+)/)
  if (!m) return url
  const host = m[1]!
  return url.length <= host.length + 4 ? url : `${host}…${url.slice(-4)}`
}

/** 行为/传输开关的当前生效值。
 *
 *  ★ 2026-09-19：删掉了 `trainerPpo`（pull/push/local）。启动训练不再选模式——
 *  pull 是「远端 worker 自己来领」（本机只保证 hub 在线 + 可选隧道），push 是
 *  「系统里登记了 push worker 节点」（入口在 worker 登记面板，数据住 rl-config.json）。
 *  两者都由**部署事实**决定，课程侧一个字都不配。 */
export interface ModeView {
  stream: number
  doubleBuffer: number
  precollectEarly: number
  /** 当前生效的隧道协议/边缘 IP（M1；缺省 http2/4）——UI 显示「当前生效值」。
   *  可选（additive）：旧视图/夹具不带此键时 UI 回退缺省。 */
  cfProtocol?: string
  cfEdgeIp?: string
  /** 当前生效的协议瘦身开关（M2，`'on'|'off'`；缺省 on）——可选（additive）：
   *  旧视图/夹具不带此键时 UI 回退缺省。 */
  slim?: string
  /** 当前生效的 rollout 执行位置（M3，`'local'|'node'|'auto'`；缺省 local）——
   *  可选（additive）：旧视图/夹具不带此键时 UI 回退缺省。 */
  rolloutSrc?: string
  /** 全局采样格式的当前值（2026-11-20，`'auto'|'full'|'replay'`；缺省 auto）——
   *  可选（additive）：旧视图/夹具不带此键时 UI 回退缺省。 */
  samplingFmt?: string
  /** 全局 epoch 倍数的当前值（2026-12-02，白名单挡位；`null`/缺省 = auto）——
   *  可选（additive）：旧视图/夹具不带此键时 UI 回退 auto。 */
  epochMult?: number | null
}

export interface MetricsView {
  available: boolean
  iters: IterRow[]
  error?: string
  /** 配对裁判（只读；缺数据/单轮时为 null，UI 显示空态）。 */
  pairedReferee?: PairedReferee | null
  /** 数据来源（plan/course-metrics-persistence §3.3）：live 无徽标；mirror/archive 显示备份徽标。 */
  source?: 'live' | 'mirror' | 'archive'
}

/** 训练正常完成停车态（账本 run_complete 事件派生，api.ts 填充）。 */
/** 收官原因（★2026-10-15，plan/run-complete-cause-banner）：**ASCII 枚举**，与 nn 侧
 *  `worker/events.write_run_complete` 的 `cause` 同表（`plan/run-complete-cause-banner.plan.md` §3.1）。
 *
 *  为什么是枚举而不是中文：它要跨读取器对账（今后可能被告警路由/统计消费）；人话在 `detail` 里。
 *  ⚠ 两边各一份字面量（TS / Python 无法互 import）⇒ 新增一格必须同时改两处，并由各自用例钉住。 */
export type RunCompleteCause =
  | 'iters' // 跑满声明的轮数（唯一「正常」的收工）
  | 'max_hours' // G5 墙钟预算到顶（基线 = 课程首启，跨重启累计）
  | 'course_gate' // 课程门判停（I2 提示类门 REMEDIATE 累计到阈值）
  | 'breaker' // F4 熔断（KL/熵/NaN）
  | 'stop_loss' // 止损（Δ ≤ −2σ 连续两轮）
  | 'kickstart_burn' // §5 干烧回锚
  | 'paired_kill' // 配对中点杀臂
  | 'leg_abort' // 远端 PPO 不可用/连败且本机禁用降级
  | 'unknown' // 认不出（无限课程收工、或老账本缺原因）

/** `RunCompleteCause` 的**运行时**取值表（读面校验用；顺序即上面文档顺序）。 */
export const RUN_COMPLETE_CAUSES = [
  'iters',
  'max_hours',
  'course_gate',
  'breaker',
  'stop_loss',
  'kickstart_burn',
  'paired_kill',
  'leg_abort',
  'unknown',
] as const

export interface LoopComplete {
  at: string
  reason: string
  iters: number
  /** 收工那一轮（账本 `run_complete.iter`）；老夹具可能没有 ⇒ 可选。 */
  it?: number
  /** 收工原因枚举（`run_complete.cause`；2026-10-15 之前的账本没有 ⇒ 空 ⇒ 读面回落 `reason` 原文）。 */
  cause?: RunCompleteCause
  /** 原因的人话短句（`run_complete.detail`，可带数字）。 */
  detail?: string
}

/** 集群代码快照的**展示投影**（plan/cluster-code-snapshot 的 P2）。
 *
 *  服务端从 `<repo>/tmp/.code-snapshot/snapshot.json` 读（`bundles/snapshot.ts`，只读元数据），
 *  这里只带组件卡徽章要用的字段。`anchorKind` ∈ `hub` / `trainer` / `export` / `run_rl`
 *  （空串 = 认不出，**不猜**：徽章不贴）。 */
export interface CodeSnapshotView {
  /** sha256 前 12 位（= 快照 zip 文件名里的那段；屏上只出它）。 */
  sha12: string
  /** 完整 sha256（悬停/复制用）。 */
  sha256: string
  /** 快照 zip 文件名（`code.<sha12>.zip`）。 */
  zip: string
  /** 打包时刻（epoch 秒）。 */
  packedAtEpoch: number
  /** 建这份快照的进程种类（`ensure` 的 `anchor_kind`）。 */
  anchorKind: string
  /** 锚进程 pid。 */
  anchorPid: number
  /** 锚进程是否还活着（控制台侧**廉价口径** = `pidAlive`，不做命令行指纹）。 */
  anchorAlive: boolean
}

/** course_edit 事件（trainer 每轮热加载钩子写入本地账本，不进云端 payload；
 *  §2026-09-13-hot-reload）。rejected = 语料身份编辑被拒 → 控制台错误横幅。 */
export interface CourseEdit {
  verdict: 'applied' | 'rejected' | 'restored'
  fields: string[]
  detail: string
  at: string
  it: number
}

/** 单课云端停机记录（§386 + S17：halted=红横幅，recovered=灰横幅历史）。 */
export interface CloudHaltView {
  at: string
  reason: string
  status: 'halted' | 'recovered'
  clearedAt?: string
  clearReason?: string
}

/** 门禁停机平台开关的回执里**一门课**的一行（字段名 = python 写出的 wire 形状，
 *  不做第二套命名；契约/解析在 `stack/gate-halt.ts`）。 */
export interface GateHaltAppliedView {
  effective_mode: string
  source: string
  until: number | null
  at: number | null
}

/** 平台开关两栏（意图 + 回执）——服务端组装点在 `api/state-view.ts`。 */
export interface GateHaltStateView {
  intent: { mode: 'halt' | 'notify'; until: number | null; by: string; at: number | null } | null
  applied: Record<string, GateHaltAppliedView>
  error?: string
}

/** 已封存课程的一条（plan/course-archive.plan.md §3.4）。
 *
 *  数据源**只有一个**：`archive/courses/<课>/archive-manifest.json`——控制台只读它，
 *  **不扫 tmp、不递归、不解压**（封存档案的文本件是 gzip，一旦读面解压就把「列一下封存课」
 *  变成「解压 N 份 eval_log」）。 */
export interface ArchivedCourseView {
  course: string
  archivedAt: string
  /** `A`（旧 `it<N>/dist/`）| `B`（新 `it<N>/w<id>/`）| `C`（offline 回传），或混合 `A+B` / `A+C`。 */
  form: string
  parent: string
  itRange: [number, number]
  finalIt: number
  /** 关键轮（opt/ckpt 保留点）——可作新腿起点的 it。 */
  keyIters: number[]
  /** 语料 shards 是否留存；`false` ⇒ **不可复算，只可比**。 */
  shardsKept: boolean
  codec: string
  verdict: string
  bytesTotal: number
  bytesRawTotal: number
  filesTotal: number
  /** 起点（`path` 指向 `nn-training/weights/<课>/`，**不是**已移走的 tmp 路径）。
   *
   *  `sha256`/`bytes` 只在归档里**解析到了具体件**时才有（G4-①「sha 可验」）；缺失 =
   *  该轮的归档件没找到（`path` 退化为目录级 glob）。 */
  weights: { it: number; src: string; path: string; sha256?: string; bytes?: number }[]
  /** 封存目录内相对路径（gz 件带 `.gz`/`.xz` 后缀）。 */
  reads: { evalLog: string; trainLog: string }
}

/** 一门课程的**盘上事实**（课程管理页用；2026-09-27）。
 *
 *  为什么要有它：`courses` 只给课名（tmp 有账本的 + curricula 里尚未落盘的），回答不了
 *  管理页最常问的两件事——「这门课还有活体工作区吗」与「它多久没被写过了」。而后者正是
 *  封存判断的输入（封存硬闸：目录**新鲜**就拒，不论有没有开课标记）。
 *
 *  成本纪律：全部来自 `existsSync` + `statSync`（每课 2–3 次），**绝不递归扫目录**——
 *  体积/文件数那种读数只有封存预演（`archiveCourse` 的 `--dry-run`）才给。 */
export interface CourseFactView {
  course: string
  /** 活体工作区在（`tmp/<课>/`）。 */
  tmp: boolean
  /** 开课标记（`tmp/<课>/training-enabled.txt`）——训练侧 `enabled_courses` 与 hub
   *  `_course_dir_live` 的**同一个闸**（与 `trainingCourses` 同源，这里逐课带上是为了让
   *  管理页不必自己去 `includes` 一遍）。 */
  enabled: boolean
  /** 课程文件在 `curricula/`（`<课>.jsonc` 或 `<课>.bc.jsonc`；封存**不删**它）。 */
  declared: boolean
  /** 活体目录最后一次被写是什么时候（mtime，ms）；无活体 = null。 */
  lastWriteMs: number | null
}

/** 共享 trainer（serve）的心跳投影（plan/single-resident-trainer §2；写侧 `worker/trainer_heartbeat.py`）。
 *
 *  只两种 verdict 会上屏（`fresh`/`stale`）：`unknown`（文件缺失 / pid 对不上 / 启动宽限 /
 *  旧进程）在服务端就被吃掉了（不可知 ≠ 有病，也不该在坞里发声）——所以**缺省/null = 不可知**。 */
export interface TrainerHeartbeatView {
  /** 写心跳的进程（serve）。 */
  pid: number
  /** 最后一拍的时刻（**epoch 秒**，python `time.time()`）。 */
  ts: number
  /** 已推进的步数（serve 的 `report.steps`）。 */
  steps: number
  /** 正在等外部的课程数（含预采 join / PPO 让位）。 */
  waiting: number
  /** 每课状态（state / rounds_done / next_it）。 */
  courses: Record<string, { state?: string; rounds_done?: number; next_it?: number }>
  /** `stale` = 疑似卡死（告警坞一条 err）；`fresh` = 正常。 */
  verdict: 'fresh' | 'stale'
  /** 最后一拍距今（秒）。 */
  ageSec: number
}

export interface ConsoleStateView {
  time: string
  course: string
  /** 探测列**还在后台**（2026-10-25，首帧渐进）：`true` = 节点 ping / 组件健康 / push 探活
   *  这一帧是**未知**，不是「离线」也不是「贡献 0」。UI 必须据此渲染中性「探测中」，
   *  不得把 `lastContrib === -1` 画成红§离线——观测面里「还没探」与「探了不通」是两件事。
   *  缺省/旧视图 = 探测已就位（旧语义）。 */
  probesPending?: boolean
  /** 控制台当前课程（P5-W1 additive；旧视图无此字段 → 回退 `course`）。 */
  activeCourse?: string
  courses: string[]
  /** 逐课盘上事实（2026-09-27，课程管理页 /courses 用）：活体/开课标记/课程文件/最后写入。
   *  缺省/null = 旧视图（管理页按 `courses` + `trainingCourses` 退化，不编事实）。 */
  courseFacts?: CourseFactView[] | null
  /** 已封存课程（读面 = `archive/courses/<课>/archive-manifest.json`，**不扫盘、不解压**）。
   *
   *  与 `courses` **互斥**：封存课已从 `discoverCourses()` 排除（否则按 N4 保留的
   *  `curricula/*.jsonc` 会把它回填回课程 select）。UI 把它们放进**默认折叠**的封存分组。
   *  缺省/null = 旧视图或尚未封存过（UI 不画该分组）。 */
  archived?: ArchivedCourseView[] | null
  /** 在训课程（多课程并行）：**共享 trainer 在跑**（registry 的空串槽）∧ 该课未收官
   *  （python 队列状态 `state`，2026-09-19 / R3-5）。课程 select 的多课高亮与总览的
   *  「在训」列同源；缺省（旧视图/测试直构）= 无在训课。 */
  trainingCourses?: string[]
  /** **BC 课的 epoch 指针**（2026-11-12 用户口径：BC 课的读数应该是 `ep57`，不是 `it1`）。
   *
   *  取数面 = 该课训练账本尾行的 `bc_epoch`（与服务端面板同一个段锥）；**只有 BC 课在里面**，
   *  所以「课程在不在表里」就是「要不要把读数换成 ep」的判据。缺省/旧视图 = 没算（UI 退回 `it`）。 */
  bcProgress?: Record<string, { epoch: number | null; total: number | null }> | null
  /** 多课程并行总览（hub `/admin/queue` + 每课一行）；缺省/null = 无 hub 应答或未计算。 */
  overview?: ParallelOverviewView | null
  /** 课程生命周期事实（2026-09-20：进程启动与课程解耦后，顶部「开课/停课」入口的判据）。
   *  `enabled` = **开课标记**（`tmp/<课>/training-enabled.txt`）——训练侧 `enabled_courses`
   *  与 hub `_course_dir_live` 的同一个闸（有账本 ≠ 在训：历史课都有账本）；
   *  `paused` = 暂停意图已写（调度器卡片的「暂停」同一份契约）。
   *  缺省/null = 无查看课程或旧视图（UI 不渲染该按钮，不编状态）。 */
  courseLifecycle?: { enabled: boolean; paused: boolean } | null
  /** 训练调度器（**单例**：一个进程服务所有并行课程）的每课队列视图（R2c-3）。
   *  数据源 = `trainer/run_rl_cluster.py --json`（只读计划视图）+ registry 的调度器存活事实。
   *  缺省/null = 读失败（`error` 在视图里）或旧视图——UI 显空态，不编数据。 */
  loopQueue?: LoopQueueView | null
  /** push worker 登记视图（rl-config `nodes[].gpu_push` + 面板直探 + hub 侧探活）。 */
  workerRegistry?: PushWorkerRegistryView | null
  /** 离线 push 派发器读面（hub `/admin/offline-push-workers`；W6-3）。`null` = 没有 hub 应答，
   *  `mounted:false` = hub 在但没挂 `--offline-push`（两者都显空态，词不同）。 */
  offlinePush?: OfflinePushView | null
  components: ComponentView[]
  nodes: NodeView[]
  /** 本机直跑节点（§361⑤：pill 行只读展示；无池/无槽位时缺省）。 */
  localNode?: NodeLocalView | null
  /** push 执行面（机群级；2026-09-19 起不再按课程）：登记节点 + hub_push + 逐节点探活。 */
  pushFleet?: PushFleetProbe | null
  /** **组件错误登记表的轻量投影**（plan/component-error-registry §4.5：告警坞第 9 个条目函数的取数面）。
   *
   *  取数面 = 服务端登记表的 **SWR 缓存值**（`error-registry.ts`）—— `/api/state` 路径**不**触发
   *  任何探测（R1 结构闸 / 非目标 N9）；`null`/缺省 = 旧服务端或本拍不可用 ⇒ **不出汇总条、不编 N**。
   *  **不含 `detail`**（长文本只走 `/api/errors`）：未 ack 数要用**客户端的 acks** 过滤后才能算，
   *  所以必须逐条带 `fp` + `severity`。 */
  errors?: ErrorSummaryView | null
  /** **共享 trainer 心跳**（plan/single-resident-trainer §2）。
   *
   *  取数面 = `core/trainer-heartbeat.ts`（判据也在那：pid 对不上/文件缺失/启动宽限 ⇒ 不可知，
   *  直接投影成 null）。`null`/缺省 = 不可知 ⇒ **不出告警、不判死**。 */
  trainerHeartbeat?: TrainerHeartbeatView | null
  /** **本机（self 节点）磁盘水位**（plan/self-node-disk-alert：告警坞第 8 个条目函数的取数面）。
   *
   *  取数面 = 机群级 `FleetProbes.nodes` 的 self 行（`/v1/ping` 顺带带回来的磁盘事实）——
   *  与节点表同源；`null` = 旧 agent / 探测失败 / agent 未运行 ⇒ **不出条目、不推算**。 */
  selfDisk?: DiskFactsView | null
  modes: ModeView
  metrics: MetricsView
  /** 当前训练阶段（顶栏图标用）。 */
  phase: PhaseInfo
  /** 每课云端停机记录（§386 + S17：键 = 课程名；halted=红横幅，recovered=灰横幅历史）。 */
  cloudHalts?: Record<string, CloudHaltView>
  /** 门禁停机模式平台开关的两栏（2026-10-01 / plan/gate-halt-platform-level）。
   *
   *  `intent` = 平台意图文件（`tmp/gate-halt.json`，控制台写、训练侧每轮读）；
   *  `applied` = 训练侧回执（逐课 `effective_mode` + `source`）——“意图 ≠ 事实”那一栏。
   *  缺省/null = 旧视图（UI 不画该栏，不编状态）。 */
  gateHalt?: GateHaltStateView | null
  /** PPO 任务排队超时（>5min 无 worker 领取）：warning 横幅——云端 worker 可能断连。 */
  ppoQueueStall?: {
    jobId: string
    waitedSec: number
    it: number | null
  } | null
  /** 逐课训练正常完成且进程停车等待重启（账本尾行 run_complete + **共享 trainer 存活**时派生；
   *  2026-10-03 由单值 `loopComplete` 扩为按课表——收官是终态、无动作、不会自愈，只弹当前课
   *  等于让「它已经跑完了」在多课场景**不可达**）。
   *
   *  只对「已开课课 ∪ 查看课程」读账本尾（几十门历史课的账本都在盘上，逐拍全扫是浪费）；
   *  resume（新 run_start/iteration）后该课条目自动消失。缺省/null = 旧视图。 */
  loopCompletes?: Record<string, LoopComplete> | null
  /** 并行 worker 贡献度缩略（plan/worker-contribution-view W3b；首页 NodePills 下方一行）。
   *  缺省/null = 旧视图或计算失败（UI 不画该行）。 */
  contributionBrief?: ContributionBrief | null
  /** 每台工作盘**此刻**在干什么（plan/dashboard-ppo-live-rows；首页 PPO 汇总行下面一行一台）。
   *
   *  与 `contributionBrief` **同一拍**但**不在它里面**：那份 brief 要与 `/api/pool` 的投影
   *  逐字相等（跨端点守卫），而这一块是时间敏感读数。缺省/null = 旧视图或计算失败（不画）。 */
  ppoWorkerLive?: PpoWorkerLiveView[] | null
  /** 集群代码快照的**展示投影**（plan/cluster-code-snapshot 的 P2；组件卡徽章）。
   *
   *  服务端读 `<repo>/tmp/.code-snapshot/snapshot.json`（`bundles/snapshot.ts::readClusterSnapshot`，
   *  只读元数据、不碰 zip 字节）。它回答的是「本次集群会话跑的是哪份代码」——`code.zip` /
   *  `ts_code.zip` 的打包时机已上移到会话启动，**重启才换**（见 remote-transport §79）。
   *  缺省/null = 旧视图 / 没快照 / 元数据坏（UI 不画徽章，不假装有一份）。 */
  codeSnapshot?: CodeSnapshotView | null
  /** 课程热加载最新判决（§2026-09-13-hot-reload；账本最近一条 course_edit 事件）。
   *  rejected = 语料身份编辑被拒 → 错误横幅；restored/applied 不上横幅。 */
  courseEdit?: CourseEdit | null
  /** 局域网只读视图（服务端按请求来源 stamp；true = 本页只读——动作按钮禁用 + 只读角标）。
   *  缺省（SSR/测试直构）时客户端回退 location.hostname 判定。 */
  readOnly?: boolean
  /** 课程种类（2026-09-14 首页 BC/RL 区互斥分流）：true = BC 课程（*.bc.jsonc，
   *  首页只出 BC Epoch 区）；缺省/false = RL 课程（首页只出 RL 区：Hero + EvalBoard 摘要）。
   *  服务端按查看课程 stamp（buildStateView），与 readOnly 同机制——测试直构缺省按 RL。 */
  isBc?: boolean
  /** evalBoard（评估板）功能开关（2026-10-05，plan/dashboard-memory-evalboard-off R4）：
   *  服务端按 `BCITY_EVALBOARD` stamp；false/缺省 = **停用**（首页不出 EvalBoard 摘要、
   *  `/eval` 出说明页、`/api/evalboard` 返回 disabled 形状）。
   *  客户端只认本字段 —— 不得读环境变量（`process` 在浏览器里不存在，会直接崩；铁律见
   *  `src/core/feature-flags.ts` 头注与 G12 源码守卫）。 */
  evalboardEnabled?: boolean
  /** M1 隧道 A/B 探针结果（`tmp/tunnel-ab-*.json`，新→旧）。
   *  缺省（无探针文件/测试直构）= UI 显空态 + 重跑命令提示。 */
  tunnelAb?: TunnelAbView | null
}

/** 单腿单方向的 p50/p90/max（探针 `_stats()` 口径）。 */
export interface TunnelAbStat {
  n: number
  p50Sec: number
  p90Sec: number
  maxSec: number
  p50Mbps: number
}

/** 一行 = (腿, 方向)；方向是**关键列**（push 模式的真实大头是上行）。 */
export interface TunnelAbRow {
  leg: string
  dir: 'up' | 'down'
  stat: TunnelAbStat
}

/** 一次探针运行（一个 `tmp/tunnel-ab-*.json`）。 */
export interface TunnelAbRun {
  file: string
  /** 文件 mtime（epoch ms）。 */
  mtime: number
  bytes: number
  rounds: number
  rows: TunnelAbRow[]
  /** http2 vs quic 的 p50 倍率（quic ÷ http2；>1 = http2 更快）；缺任一腿 → null。 */
  speedup: { up: number | null; down: number | null }
}

export interface TunnelAbView {
  available: boolean
  /** 新的在前（看最近几次即可判定「连跑是否退化」）。 */
  runs: TunnelAbRun[]
  error?: string
}
