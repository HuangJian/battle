/** metric-types.ts — 训练指标类型（iters 数据层契约）：轮次 / eval 汇总 / 逐局 / 配对裁判。 */
import type { MetricStats } from './behavior-metrics'

// ────────────────────────── 训练指标类型（iters.ts 数据层的契约） ──────────────────────────

export interface IterActuals {
  games: number
  totalKills: number
  totalPU: number
  avgTicks: number
  /** 胜局平均残血（hp 单位：(剩余命数 − 1) × 满额 maxHp + 当前命 hp）。
   *  null = 数据源无 residualHp（旧 manifest / 无胜局）。 */
  avgResidualHp: number | null
  /** 胜局平均耗时（ticks，仅胜局计入）；null = 无胜局或胜局缺 ticks。
   *  rollout 实际值口径（所有 iter 采样）；旧缓存/缺字段 = undefined。 */
  avgWinTicks?: number | null
  /** 败局平均耗时（ticks，仅败局计入）；null = 无败局或缺数据。
   *  ⚠️ 方向警告同 EvalSummary.avgLossTicks：越高不代表越强。 */
  avgLossTicks?: number | null
  /** 每杀承伤（ΣplayerDamageTaken / Σkills，全样本口径）；null = 该轮无击杀。 */
  dmgPerKill?: number | null
  /** 歼灭率 0–1 = Σkills / ΣenemyTotal（关卡敌数；manifest 缺字段时按 stage 反查）。 */
  killRate?: number | null
  /** 每杀承伤占「命数×满血」容量的比例 0–1（用户 2026-09-16：由绝对 HP 改百分比）。 */
  dmgPerKillPct?: number | null
  /** 胜局残血 / **单命满血** 的平均比例（1 = 满一条命；三命全在 = 3，可 >1）。 */
  avgResidualHpPct?: number | null
  /** 掉落道具总数（Σspawn）；null/缺 = 数据源无该字段（旧 manifest）。 */
  totalPUSpawn?: number | null
  /** 逐局指标在本轮 rollout 采样上的六种统计量（per-game.json / manifest.metricValues）。
   *  缺键 = 该指标没有有效读数（旧画像 / 该轮未采到）；整块 null = 无逐局指标。 */
  behaviorMetrics?: Record<string, MetricStats> | null
}

export interface EvalSummary {
  time: string
  games: number
  wins: number
  winRate: number | null
  clears: number
  clearRate: number | null
  dropped: number
  /** 收工原因（settled / machine-fault / workers-gone / window）；旧行/云端缺字段 = null。 */
  closeReason?: string | null
  sec: number
  wver: string
  outcomes: Record<string, number>
  avgTicks: number | null
  /** 胜局平均耗时（ticks，仅胜局计入）；null = 无胜局或胜局缺 ticks。 */
  avgWinTicks: number | null
  totalKills: number | null
  totalPU: number | null
  /** 掉落道具总数（Σspawn）；null = eval 行无 spawn 字段或无法推导。 */
  totalPUSpawn?: number | null
  /** 胜局平均残血；null = 评估记录无 residualHp 字段。 */
  avgResidualHp: number | null
  /** 败局平均耗时（ticks，仅败局计入）；null = 无败局或败局缺 ticks。
   *  ⚠️ **方向警告**：越高**不代表**越强——在同构关里"活得久"往往是**打不死敌人**的症状
   *  （清场停滞）。2026-09-11 实测：c4 上它与胜率**负相关**（vs 迭代 Spearman +0.964，
   *  而胜率为 −0.893，二者符号相反）。必须与胜率并排解读。 */
  avgLossTicks: number | null
  /** 每杀承伤（ΣplayerDamageTaken / Σkills，**全样本**口径）：越小越会"周旋"。
   *  自动防苟活——不打 ⇒ 分母小 ⇒ 值爆炸；自动防无脑冲——掉血多 ⇒ 值大。
   *  null = 该轮无击杀。 */
  dmgPerKill: number | null
  /** 歼灭率 0–1 = Σkills / ΣenemyTotal。 */
  killRate?: number | null
  /** 环内拦截（2026-11-22，experiments §161）：进环次数/局、拦截率、进环→死亡拍数、
   *  环内有敌的 tick 占比。旧账本整键缺席 ⇒ undefined（不是 0）。 */
  ringIntrMean?: number | null
  ringKillRate?: number | null
  ringTtkMean?: number | null
  innerPressFrac?: number | null
  /** 每杀承伤 / (startLives×maxHp) 0–1。 */
  dmgPerKillPct?: number | null
  /** 胜局残血 / **单命满血** 的平均比例（三命关可 >1；缺终局血条时为下限）。 */
  avgResidualHpPct?: number | null
  scoreMean: number | null
  scoreStd: number | null
  /** 完整逐局指标的统计量（按本 summary 的 (iter,wver) 逐局行聚合）。
   *  缺键 = 该指标在这轮没有有效读数（旧账本/旧 exporter）；整块 null = 没有逐局行。 */
  behaviorMetrics?: Record<string, MetricStats> | null
  /** 本轮 vs 开腿首轮的配对比较（同语料逐 seed；基线轮/无数据为 null）。 */
  pairedVsFirst?: PairedCompare | null
  /** option-low G3 闭环（2026-12-01）：配对差 95% 下界（pp）。非 option-low / 旧账本 = null。 */
  lcbPp?: number | null
  /** G3 读数的来源：`sentinel`（140 局哨兵）| `full`（700 局判决）| null（不是 G3 行）。 */
  gateKind?: string | null
}

/** M0 传输账：iteration 事件的 `wire` 子字典 —— 远端 PPO 每轮**实测**发出的字节与秒数。
 *
 *  为什么单独成块：在这一套上线前，「传输慢」只能靠推断（墙钟 − 各阶段秒），A/B 无法归因
 *  （`plan/remote-wire-remediation.plan.md` §2.1）。旧账本行无此键 ⇒ null，UI 显空态。
 *  两半各自实测、互不覆盖：hub 侧（up/down + 协议开关取值）+ worker 侧（`worker` 拆分）。
 *  push 模式下行由 worker 侧 `result_bytes` 提供（hub 侧 down 口径为 pull 专用）。 */
export interface IterWire {
  /** 本轮真正发出去的 HTTP body 字节（push = /job 体；pull = hub 服务出的 payload）。 */
  upBytes: number | null
  /** 上传墙钟秒（push 实测；pull 无此口径 → null）。 */
  upSec: number | null
  /** 打包秒（tar.xz + 编码）——**在关键路径上**：push 在 submit 前、pull 在发布前。 */
  packSec: number | null
  /** 下行字节（pull = hub 收 result 体；push 见 `worker.result_bytes`）。 */
  downBytes: number | null
  /** 下行墙钟秒（两模式当前都未单独计时 → null；UI 不画空列）。 */
  downSec: number | null
  /** 本轮内容寻址 blob（opt/ref）未命中数：>0 = 冷启动全量重传了那一轮。 */
  blobsMiss: number | null
  /** 隧道协议（M1）：quic | http2 | auto。 */
  protocol: string | null
  /** 边缘 IP 版本（M1）：4 | 6 | auto。 */
  edgeIp: string | null
  /** 瘦身开关（M2）当轮取值：false 时同一轮字节应回到 >4MB（回退臂的对照）。 */
  slim: boolean | null
  /** rollout 来源（M3）：local | node。 */
  rolloutSrc: string | null
  /** worker 侧拆分（payload_bytes / result_bytes / blob_hits / opt_restore_sec …）。 */
  worker: Record<string, number | null> | null
}

/** 逐轮采样子集（窗口）读数 —— 事件里的 `rotation` 子字典（2026-10-28，plan/it-stage-ratation §9）。
 *
 *  为什么需要它：窗口此前只活在进程日志的一行文字里与 `volume_stage_stats` 的**键**上 ⇒
 *  开着轮换的课在控制台与全关课程长得一模一样（「某关连着几轮没被采到」只能靠人翻 jsonl）。
 *  老账本行 / 未配置轮换 ⇒ `IterRow.rotation` 为 null（消费方一律 `?? null` 归一）。
 */
export interface IterRotation {
  /** `even` | `pinned`（账本原样；未知取值的存量行也照收，UI 显示原文）。 */
  mode: string
  /** 每轮窗口关数（`pinned` 下 = pinned **之外**的余额关数）。 */
  perIt: number
  /** `pinned` 模式恒采的关号（其余模式空数组）。 */
  pinned: number[]
  /** `--stages` 全关数（读面显示 `12/35` 的分母）。 */
  all: number
  /** 本轮窗口（**排序**；与采集侧 `volume.stages` 同规）。 */
  window: number[]
}

/** 逐关采集账的一行（本机连续配额链收官时写的 `volume_stage_stats.stages[*]`）。 */
export interface IterVolumeStage {
  stage: number
  /** 已结算样本量（= shard `nSamples` 之和，与 `target_transitions` 同单位）。 */
  collected: number
  /** 本关达标线 `ceil(target / 窗口关数)`；账本缺 `quota` ⇒ null（不编 0）。 */
  quota: number | null
  /** 本关已结算局数；null = 账本没这一格。 */
  games: number | null
  /** 本关局数硬顶（无估计的关不设默认顶 ⇒ null）。 */
  capGames: number | null
  /** 本关局均样本量估计（盘上历史派生量；0 = 无估计 = 不猜档）。 */
  estS: number | null
  /** 缺口 = `max(0, quota − collected)`；quota 未知 ⇒ null（不是 0）。 */
  shortfall: number | null
}

/** 本轮分关采集账（`volume_stage_stats`）—— **关集就是窗口**（窗口一换它就跟着走）。 */
export interface IterVolume {
  /** 分配规则版本（`per-stage-v3` …；旧行/缺格 ⇒ null）。 */
  rule: string | null
  /** 逐关达标线（与 `stages[].quota` 同一份；缺 ⇒ null）。 */
  quota: number | null
  /** est 来源（`trailing` / `mixed` / `none` …）。 */
  estSrc: string | null
  /** 逐关配额全部达成 ⇒ 池里剩下的候选没派出去；null = 账本没这一格。 */
  halted: boolean | null
  /** 逐关账（**按关号升序**，与窗口读数同序）。 */
  stages: IterVolumeStage[]
}

export interface IterRow {
  iter: number
  time: string
  winRate: number
  scoreMean: number
  scoreStd: number
  samples: number
  /** 采集窗口墙钟（collector 退出锚点；流式含与 PPO 重叠的墙钟）。 */
  rolloutSec: number
  /** 更新墙钟：本机/流式 = 纯训练；远端 = 往返（含打包/上传/排队/下载）。 */
  ppoSec: number
  /** rollout 采集秒：权重开始分发→样本齐可交 PPO（2026-09-19 用户口径，边分发边开采）；旧账本无此键 → null（回退 rolloutSec）。 */
  pureCollectSec: number | null
  /** 云端/本机真训练秒；旧账本无此键 → null（回退 ppoSec）。 */
  ppoCloudSec: number | null
  /** 权重下发阶段（ping+POST）秒；旧账本无此键 → null（按 0 计）。 */
  distPhaseSec: number | null
  kl: number
  entropy: number
  policyLoss: number
  valueLoss: number
  meanRet: number
  lr: number
  expectedGames: number
  halted: boolean
  topDims: string
  avgTicks: number
  accuracy: number
  loot: number
  kills: number
  actuals: IterActuals | null
  evalData: EvalSummary | null
  /** ★ true = 这一行来自 `rollout_end`（**采集已收官、PPO/权重还没回传**）。
   *  只有 rollout 派生列有读数；PPO 侧列（kl / entropy / policy / value / mean_ret /
   *  lr / ppo_sec / dist_phase_sec / wire）是 NaN 缺口 —— **不是 0**，别拿来判「没动」。
   *  旧账本行不写该键 ⇒ `undefined` 与 `false` 同义（消费方一律 `?? false`）。 */
  pendingPpo?: boolean
  /** ★ true = 这一轮**干净评估还没结算**（`eval_log` 里已有该 it 的逐局行、但 `eval_summary`
   *  还没落账；迟到评估 / 评估窗口仍在跑）。走势图不画这一轮（见 `series.ts::metricSeries`）；
   *  指标表照旧显示（那是实时观察口）。旧账本/无评估的轮无该键 ⇒ `undefined` 与 `false` 同义。 */
  evalInFlight?: boolean
  /** M0 传输账；**additive**：旧账本行无 `wire` 键，测试直构的 fixture 通常也不带
   *  （与控制台视图的 `activeCourse?` / `isBc?` 同口径）→ 消费方一律用 `?? null` 归一。 */
  wire?: IterWire | null
  /** 本轮窗口读数（`rotation` 子字典）；未配置轮换/旧账本行 ⇒ null。 */
  rotation?: IterRotation | null
  /** 本轮分关采集账（`volume_stage_stats`）；非动态采集轮/云机腿 ⇒ null。 */
  volume?: IterVolume | null
  /** 触单关局数硬顶而配额未满（账本 `transitions_capped`，**只在为真时落账**）
   *  ⇒ true = 这轮有缺口是「顶到了」而不是「还没补」；null = 没这一格。 */
  capped?: boolean | null
}

/** eval 逐局类型（导出 replay 弹窗「类型」列）：win→胜利；outcome=max_ticks→超时；其余→失败。 */
export type EvalGameClass = 'win' | 'fail' | 'timeout'

export const EVAL_GAME_CLASS_LABEL: Record<EvalGameClass, string> = {
  win: '胜利',
  fail: '失败',
  timeout: '超时',
}

/** 单局 eval 行（最新 in-loop eval 逐局视图；iters.readEvalGames 产出）。 */
export interface EvalGameRow {
  stage: number
  seed: number
  /** 人类可读关名（真实关 = STAGES.name；arena = 阶名；自定义 = 自定义关 <id>）。 */
  stageName: string
  cls: EvalGameClass
  /** 全歼（win 的超时截断局可能 cleared——口径差异诚实披露）。 */
  cleared: boolean
  outcome: string
  ticks: number
  kills: number
  /** 非致命扣血累计（null = 账本行无该字段——老课程）。 */
  dmgTaken: number | null
  /** 承伤/杀（kills>0 且 dmgTaken 非空才有定义）。 */
  dmgPerKill: number | null
  /** 胜局残血（败局恒 null——聚合口径只计胜局）。 */
  residualHp: number | null
  pu: number
  score: number | null
  node: string
  time: string
}

/** GET /api/evalGames 载荷：最新 in-loop eval 概要 + 逐局行（导出 replay 弹窗）。 */
export interface EvalGamesData {
  iter: number
  wver: string
  time: string
  games: number
  wins: number
  winRate: number | null
  clears: number
  outcomes: Record<string, number>
  rows: EvalGameRow[]
}

export interface EvalGamesView extends EvalGamesData {
  course: string
  available: boolean
}

/** GET /api/evalRounds 的单行：该课程的一个可导出 eval 轮（summary-only 扫描，iter 降序）。 */
export interface EvalRoundOption {
  iter: number
  wver: string
  time: string
  games: number | null
  wins: number | null
  /** 展示口径；summary 缺 winRate 时由 wins/games 推；两者都缺 = null（不伪造 0）。 */
  winRate: number | null
  /** true = 该 iter 的 summary 是「同 wver 已在别轮评完」的回填（eval_a_once）：
   *  逐局行归属原 iter，本轮**没有自己的逐局行**（选开是一张空表）。 */
  reusedWver: boolean
}

export interface EvalRoundsView {
  course: string
  rounds: EvalRoundOption[]
}

/** POST evalReplays 产物清单（python biz/eval_replays_once.py 落盘的 manifest JSON）。 */
export interface EvalReplayManifest {
  ok: boolean
  course: string
  iter: number
  wver: string
  weightsPath: string
  difficulty: string
  maxTicks: number
  generatedAt: string
  sec: number
  requested: number
  files: Array<{ stage: number; seed: number; file: string }>
  errors: Array<{ stage: number; seed: number; error: string }>
  /** 重放局 vs eval_log 账本逐字段对账（outcome/ticks/kills）——确定性契约的对账项。 */
  mismatches: Array<{ stage: number; seed: number; field: string; ledger: unknown; resim: unknown }>
  /** 提前失败（`ok:false`）时的原因；成功 manifest 不写。缺失/非字符串 = 不知道（降级「看日志尾」）。 */
  failReason?: string
}

/** GET /api/evalReplayJob 载荷：导出任务态（running = busy 互斥；manifest = 本次受理后落盘的 manifest）。
 *  2026-10-06 换轮架构后，此接口的 manifest 语义 = POST /api/replayExport 受理成功后落盘的 manifest，
 *  而不再是「最近一次导出的 manifest」。旧弹窗用法（此接口做轮选择）已废除——轮选择走 GET /api/evalRounds。
 */
export interface EvalReplayJobView {
  course: string
  running: boolean
  manifest: EvalReplayManifest | null
  logTail: string[]
}

/** 配对裁判单组对比（同语料逐 seed 配对，见 tools/eval/mcnemar.ts）。 */
export interface PairedCompare {
  baseIter: number
  ckptIter: number
  /** 配上对的局数（只看 b01/b10 的分母）。 */
  paired: number
  /** 一边缺席而丢弃的局数（失败/重试口径差异所致，只诚实披露不参与判定）。 */
  unpaired: number
  /** 基线输、新权重赢（政绩）。 */
  b01: number
  /** 基线赢、新权重输（学费）。 */
  b10: number
  /** 净涨幅百分点（1 位小数）。 */
  deltaPp: number
  /** McNemar 精确二项双侧 p 值。 */
  p: number
  verdict: 'up' | 'down' | 'flat'
}

/** 配对裁判（只读哨子，不进门判）：最新 eval vs 开腿首轮 / vs 上一 eval 轮。 */
export interface PairedReferee {
  vsFirst: PairedCompare | null
  vsPrev: PairedCompare | null
}
