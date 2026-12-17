/**
 * auto-goal-game-run.ts — 整局面板的单局执行体（CLI 与 Worker 共用）。
 *
 * 一局 = 从人类录像的开局世界（`initialSnapshot`）起跑，目标每 `every` 拍由
 * `inferGoals(world)` 重算，其余交给 `GoalController`。纯函数：fresh World + 录像输入，
 * 无跨局共享状态（AGENTS §2.2/§2.3）⇒ 并行与串行结果一致（唯一差别是进程级 id 计数）。
 */
import { Simulation } from '../../../src/game/Simulation'
import { GoalController } from '../../../src/ai/rule'
import { inferGoals } from '../../../src/ai/rule/auto-goal'
import { centerCell } from '../../../src/ai/rule/grid'
import { cellShootsBase } from '../../../src/ai/rule/base-threat'
import { laneAhead } from '../../../src/ai/rule/seal'
import type { GoalTokenLike } from '../../../src/ai/rule/types'
import { BLIND_MIN_PROB, HOLD_REINJECT_TICKS, LEAD_MIN_PROB } from '../../../src/ai/rule/tuning'
import { THREAT_LANE_MAX_CELLS, THREAT_LANE_PENALTY } from '../../../src/ai/rule/threat'
import { parseReplayFile } from '../../../src/replay/file'
import { unpackFrames } from '../../../src/replay/pack'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import type { World } from '../../../src/game/World'
import { setupWorld } from './goal-human-floor'

export interface GameTask {
  id: number
  game: number
  /** 录像 NDJSON 的整行（worker 自己解析，避免把 Replay 对象搬来搬去）。 */
  line: string
  every: number
  ticks: number
  pickupRadius: number
  pickupFirstRadius: number
  /** 顺路拾取的宽半径（0 = 关）与绕路上限。 */
  pickupWide: number
  pickupDetour: number
  shoot: boolean
  shootMode: 'spot' | 'enemy'
  shootHold: boolean
  /** SHOOT 附带同目标 HUNT 副槽（A/B；缺省关）。 */
  shootWithHunt: boolean
  /** SHOOT 距离上限（格；0 = 不限）。 */
  shootMaxDist: number
  /** 只在玩家已经站定时给 SHOOT。 */
  shootStillOnly: boolean
  /** SHOOT 只打主目标（否则退回 HUNT）。 */
  shootOnlyPrimary: boolean
  /** SHOOT 的命中时长上限（拍；0 = 不限）。 */
  shootMaxHitTicks: number
  /** SHOOT 起始拍（`world.frame` 小于它时不给 SHOOT）。 */
  shootAfterTick: number
  /** 残局关 SHOOT（剩余敌人 ≤ 该值），缺省 14。 */
  shootEndgameOff?: number
  shootPressureMax?: number
  shootPressureBand?: number
  /** SHOOT 时玩家离基地的最大格距（0 = 不限）。 */
  shootPlayerMaxBase: number
  /** SHOOT 站定射击（目标 = 玩家当前格 + 承诺期；A/B，缺省关）。 */
  shootStand: boolean
  /** 换位判据的未来窗口（拍）：估计未来这么多拍会有多少敌车进入当前位的火线。 */
  shootHorizon: number
  /** 预期下限：低于它就转场。 */
  shootExpectMin: number
  /** 据守判据的预期下限（滞回下沿）与窗口（拍）。 */
  shootHoldMin: number
  shootHoldHorizon: number
  /** 一段站定结束后的冷却（拍）。 */
  shootCooldown: number
  /** 站定位置的基地距离上限（格）。 */
  shootStandMaxBase: number
  /** 基地安静门（格）：有敌车进到基地 dBase ≤ 该值以内就不站定。 */
  shootQuietBase: number
  /** 开段清场半径（0=关；见 `AutoGoalOptions.shootEntryClearBase`）。 */
  shootEntryClearBase?: number
  /** 开段防守时态门（0=关；见 `AutoGoalOptions.shootEntryDefendHold`）。 */
  shootEntryDefendHold?: number
  shootEntryFreshGate?: boolean
  shootEntryFreshWindow?: number
  shootPickMuzzleAllow?: number
  shootEntryEndgameOff?: number
  shootEntryMaxRemaining?: number
  shootEntryMinKills?: number
  shootEntryMinHp?: number
  shootPostDefMinHp?: number
  shootEntryMaxRow?: number
  /** 贴身护栏：最近活敌 ≤ N 格时不站定（0 = 关）。 */
  shootNearGuard: number
  opening: boolean
  openingWindow: number
  baseFallback: boolean
  iceCommit: boolean
  defendLos: boolean
  stick: number
  nearBaseDist: number
  closeRadius: number
  closeBaseSlack: number
  /** 威胁打分里「贴身（≤3 格）」的加分；0 = 不看玩家距离。 */
  closeBonus: number
  nearestWhenSafe: boolean
  lowHpRetreat: number
  defendDist: number
  ringDanger: number
  multiHunt: number
  multiHuntBand: number
  baseShooterFirst: boolean
  defendCover: boolean
  /** HUNT 站位距离上限（0 = 执行器旧行为 5/4 格）；A/B 用。 */
  stanceMax: number
  /** G1 保命层（缺省关；`--dodge` 打开）。 */
  dodge: boolean
  /** SHOOT 也走 dodge（A/B；缺省关 = 站定不闪）。 */
  dodgeShoot?: boolean
  /** 对枪只放行正对着的那辆（A/B）。 */
  shootDuelAligned?: boolean
  /** SHOOT 空转 N 拍后靠拢（0 = 关）。 */
  shootIdleClose: number
  /** 执行器空放枪门覆盖（缺省 = `BLIND_MIN_PROB`；0 = 允许盲射）。 */
  shootMinScore?: number
  /** SHOOT 清火线（缺省关；见 `GoalControllerOptions.shootCarve`）。 */
  shootCarve?: boolean
  /** SHOOT 压制射击（缺省关；见 `GoalControllerOptions.shootSpray`）。 */
  shootSpray?: boolean
  /** 对枪放行 / 据守不查安静门（缺省关；见 `AutoGoalOptions`）。 */
  shootDuel?: boolean
  /** 自选重入（缺省 false = 2026-12-13 面板缺省；A/B 用 `--shoot-reentry` 打开）。 */
  shootReentry?: boolean
  /** 段尾小挪（格；0 = 关）。 */
  shootEntryNoLine?: boolean
  /** 开段预期窗口（拍；缺省 = shootHorizon）。 */
  shootEntryHorizon?: number
  /** 自选开段要求朝北长射界（缺省 false）。 */
  shootEntryNorthClear?: boolean
  /** 自选开段要求最近活敌 ≤ 该格距（0 = 关）。 */
  shootEntryNearMax?: number
  /** 单段 SHOOT 最长承诺（拍；0 = 关）。 */
  shootMaxTicks?: number
  /** 非防御主动出场①：短窗预期枯竭（0=关；见 `AutoGoalOptions.shootExitDrainHorizon`）。 */
  shootExitDrainHorizon?: number
  shootExitDrainMin?: number
  /** 基地前置预警 dBase 格（0=关）。 */
  shootExitPreBase?: number
  shootEntryPick?: boolean
  /** 几何选位器最低分（缺省 0.2；见 `AutoGoalOptions.shootPickMinScore`）。 */
  shootPickMinScore?: number
  /** 几何选位器每步移动成本（缺省 0.9）。 */
  shootPickStepW?: number
  /** 几何选位器朝北长射界权重（缺省 0.25）。 */
  shootPickNorthW?: number
  /** 几何选位器离基地距离权重（缺省 0）。 */
  shootPickBaseW?: number
  /** 几何选位器车头朝向邻格加分（缺省 0）。 */
  shootPickForwardW?: number
  /** 几何选位器靠近最近敌车加分。 */
  shootPickNearW?: number
  /** 几何选位器当前直射火线敌车数权重。 */
  shootPickNowW?: number
  /** 几何选位器四向可用车道数权重。 */
  shootPickLaneW?: number
  /** 预测火线硬门阈值（缺省 0.2；见 `AutoGoalOptions.shootPickGateW`）。 */
  shootPickGateW?: number
  /** 预测命中在选位打分里的附加权重（缺省 1；0 = 只用 nowHits）。 */
  shootPickFutureW?: number
  /** 续约也认预测火线（缺省 false；见 `AutoGoalOptions.shootKeepPredict`）。 */
  shootKeepPredict?: boolean
  /** 选位命中脚下时直接开 SHOOT（缺省 false；见 `AutoGoalOptions.shootEntryDirect`）。 */
  shootEntryDirect?: boolean
  /** 选位器开段必须有当前火线（缺省 false；见 `AutoGoalOptions.shootPickNeedLine`）。 */
  shootPickNeedLine?: boolean
  /** 选位器开段的最小预期（缺省 0 = 关；见 `AutoGoalOptions.shootPickMinExpect`）。 */
  shootPickMinExpect?: number
  /** 对齐参数仅在接管上下文生效（缺省 false；见 `AutoGoalOptions.shootAlignTakeoverOnly`）。 */
  shootAlignTakeoverOnly?: boolean
  /** 本次运行处于接管人类目标集上下文（takeover 面板 runner 置 true；缺省 false）。 */
  takeover?: boolean
  /** 几何选位器 SHOOT 压过高价值 PICKUP。 */
  /** 选位先占当前合格格（缺省 false；见 `AutoGoalOptions.shootPickStay`）。 */
  shootPickStay?: boolean
  shootIntercept?: boolean
  shootInterceptHold?: boolean
  shootSprayAim?: boolean
  shootSprayLead?: number
  shootFireMaxCells?: number
  shootFireTiming?: boolean
  shootFireStable?: number
  shootFireGate?: boolean
  shootPreFireEntry?: boolean
  shootSprayNorthOnly?: boolean
  shootFireGateCells?: number
  shootFireGateTicks?: number
  shootEntryWalk?: number
  shootHop?: number
  shootHopTicks?: number
  shootHopMargin?: number
  shootHopMinShootTicks?: number
  /** SHOOT 段「多久没开过枪 ⇒ 不再续约」；0 = 关。缺省取 env `RULE_SHOOT_STALE`（180）。 */
  shootStaleTicks?: number
  /** 时间门只在剩 ≤ 该值时启用（缺省 1：只兜残局最后一辆，不切多车窗口的空窗）。 */
  shootStaleMaxEnemies?: number
  /** stale 门按「上次命中」计（缺省 false）。 */
  shootStaleByHit?: boolean
  /** 空闲转向开放走廊（缺省关）。 */
  shootIdleFace?: boolean
  /** 只从有解路径开火（关盲射/压制/松射三条兜底）。 */
  shootSolutionOnly?: boolean
  /** 寻路预射（按敌方 aiState 目标复刻贪心路线）。 */
  shootRoutePredict?: boolean
  routeMaxFlight?: number
  shootRouteFace?: boolean
  /** SHOOT 站位像素对齐。 */
  shootAlignPx?: boolean
  /** 松射横向容差（格，缺省 1）。 */
  shootLooseCells?: number
  /** SHOOT 松射兜底（缺省 true）。 */
  shootLoose?: boolean
  /** 朝最近威胁压枪（无解时转向最贴的敌车车道）。 */
  shootAimNearest?: boolean
  /** 压制射击的邻近门（格；0 = 关）。 */
  shootSprayNear?: number
  /** 长提前量放行门（缺省 `LEAD_MIN_PROB`）。 */
  leadMinProb?: number
  /** 横穿时机持火（缺省 true）。 */
  crossWait?: boolean
  /** 引擎口径瞄准：弹丸出生点 = 炮口（`muzzleOf`），不是车心。 */
  muzzleAim?: boolean
  /** AABB 命中判定（引擎口径，而不是中心点进矩形）。 */
  aimBox?: boolean
  /** 逐拍打印（只在串行 CLI 里用；worker 恒为 -1）。 */
  traceEvery: number
  /** 采样间隔（拍；0 = 不采样）。只用于败因分析，不参与决策。 */
  probeEvery?: number
  /** 跳过同世界人类对照臂（只跑规则臂）。仅分析/ profile 工具用；缺省 false = 面板口径。 */
  skipHumanArm?: boolean
}

export interface GameProbe {
  k: number
  baseHp: number
  kills: number
  /** 场上活着且已出场的敌车数。 */
  alive: number
  /** 玩家中心离基地的曼哈顿格距（-1 = 无玩家）。 */
  playerD: number
  playerHp: number
  /** 该拍是否处于冻结期（freezeTimer > 0）。 */
  frozen: boolean
}

export interface GameRow {
  id: number
  game: number
  stage: number
  win: boolean
  baseDead: boolean
  dead: boolean
  endState: string
  /** SHOOT 目标在执行的拍数 / 其中原地空转的拍数（诊断用）。 */
  shootTicks: number
  shootIdle: number
  /** 玩家阵亡次数（命数递减次数；gameover 局的命数即本值 + 剩余）。 */
  playerDeaths: number
  /** 人类臂玩家阵亡次数（同世界对照）。 */
  humanDeaths: number
  ticks: number
  kills: number
  shots: number
  /** 拆砖开火次数（诊断：火线口径改动的直接读数）。 */
  carves: number
  firstKill: number
  injects: number
  defInj: number
  openGoal: string
  baseHp: number
  humanWin: boolean
  humanBaseDead: boolean
  humanTicks: number
  /** 基地第一次挨打的拍（-1 = 没挨打）与被打掉时的现场。 */
  firstBaseHit: number
  lossTick: number
  /** 基地被拆那一拍：玩家离基地几格 / 8 格内活敌数 / 距上次 DEFEND 注入多少拍。 */
  lossPlayerD: number
  lossNear: number
  lossDefAge: number
  /** 逐拍轨迹（只有 `traceEvery > 0` 时非空）。 */
  trace: string[]
  /** 分区间采样（只有 `probeEvery > 0` 时非空）。 */
  probes?: GameProbe[]
  /** 人类臂的同拍采样（同 `probes` 口径）。 */
  humanProbes?: GameProbe[]
  /** 基地掉血现场（只有 `probeEvery > 0` 时非空）：当时的目标与「能直射基地」的车。 */
  baseHits?: string[]
}

export const TYPE_NAMES: Record<number, string> = {
  1: 'DEFEND',
  2: 'ATTACK',
  3: 'PICKUP',
  4: 'CARVE',
  5: 'NAVIGATE',
  6: 'HOLD',
  7: 'SHOOT',
  8: 'HUNT',
}

export function makeCtl(w: World, task: GameTask): GoalController {
  return new GoalController(w, {
    replanEvery: 30,
    stallAbandonTicks: 0,
    // 「拦在敌人和基地之间」站位加分（2026-12-16 缺省 **9**，仅 `controller.currentGoalDefend()`
    // 生效：DEFEND 兜底站位选到敌车背侧/远侧会把基地让开（x202 尾2000 +11/−9）；非 DEFEND 的
    // 追车需要绕侧/背命中面，全局加分 block12 −5 胜。`RULE_BLOCK=0` 回旧臂。
    huntBlockBase: Number(process.env.RULE_BLOCK ?? 9),
    dodge: task.dodge,
    dodgeShoot: task.dodgeShoot === true,
    shootMinScore: task.shootMinScore ?? BLIND_MIN_PROB,
    shootIdleClose: task.shootIdleClose,
    shootCarve: task.shootCarve === true,
    shootSpray: task.shootSpray === true,
    shootSprayAim: task.shootSprayAim === true,
    shootFireMaxCells: task.shootFireMaxCells ?? 0,
    shootFireTiming: task.shootFireTiming === true,
    shootFireStable: task.shootFireStable ?? 0,
    shootFireGate: task.shootFireGate === true,
    shootPreFireEntry: task.shootPreFireEntry === true,
    shootSprayNorthOnly: task.shootSprayNorthOnly === true,
    shootFireGateCells: task.shootFireGateCells ?? 0,
    shootFireGateTicks: task.shootFireGateTicks ?? 0,
    shootSprayLead: task.shootSprayLead ?? 8,
    shootIdleFace: task.shootIdleFace === true,
    shootSolutionOnly: task.shootSolutionOnly === true,
    shootSprayNear: task.shootSprayNear ?? 0,
    shootAimNearest: task.shootAimNearest === true,
    shootLoose: task.shootLoose !== false,
    shootLooseCells: task.shootLooseCells ?? 1,
    shootAlignPx: task.shootAlignPx === true,
    shootRoutePredict: task.shootRoutePredict === true,
    routeMaxFlight: task.routeMaxFlight,
    shootRouteFace: task.shootRouteFace === true,
    muzzleAim: task.muzzleAim === true,
    aimBox: task.aimBox === true || process.env.RULE_AIM_BOX === '1',
    fireBox: process.env.RULE_FIRE_BOX === '1',
    leadReachCheck: process.env.RULE_LEAD_REACH !== '0',
    leadMinProb: Number(process.env.RULE_LEAD_MIN ?? LEAD_MIN_PROB),
    crossWait: task.crossWait !== false,
    turnFire: true,
    turnFireRelease: false,
    threatAvoid: true,
    threatLanePenalty: THREAT_LANE_PENALTY,
    threatLaneCells: THREAT_LANE_MAX_CELLS,
    threatHold: false,
    threatStep: true,
    stopFire: false,
    holdFire: true,
    turnDefer: true,
    holdFireSafe: false,
    holdFireSlackExit: false,
    holdFireOpen: false,
    fireStep: true,
    fireStepToward: true,
    laneStep: false,
    laneWait: false,
    coverStop: false,
    laneTiming: false,
    routeClear: false,
    fireRoute: true,
    coverRoute: false,
    slackCombat: true,
    breachFire: process.env.RULE_BREACH === '1',
    baseFlatFace: 0,
    stanceHold: Number(process.env.RULE_STANCE_HOLD ?? 0),
    stanceHoldRange: Number(process.env.RULE_STANCE_HOLD_RANGE ?? 0),
    // 站位粘滞（2026-12-14 缺省开，细化版）：贴着位 / 敌车贴身时沿用上一拍站位；DEFEND 段照旧
    // 走守位。`RULE_STANCE_STICK=0` 回旧臂。实测（x202）：整局 116→130、拆 45→37；倒数 1000 拍
    // 187→191（=人类），见 `DECISIONS §rule-ai-stance-stick-lowhp`。
    huntStanceStick: process.env.RULE_STANCE_STICK !== '0',
    huntStanceLock: process.env.RULE_STANCE_LOCK === '1',
    huntAnyTarget: process.env.RULE_HUNT_ANY !== '0',
    // A/B（dev only）：防守产出 / 击杀转化的执行器旋钮（缺省全关，见 DOCS）。
    huntHoldAim: process.env.RULE_HUNT_HOLDAIM === '1',
    huntFireWorth: process.env.RULE_HUNT_FIREWORTH === '1',
    huntFaceEta: process.env.RULE_HUNT_FACEETA === '1',
    huntTurnGate: process.env.RULE_HUNT_TURNGATE === '1',
    huntBaseAheadLock: process.env.RULE_HUNT_BASE_LOCK === '1',
    // 基地前瞻威胁（2026-12-14 缺省开）：只在「场上没有能直射基地的车」时接管站位，
    // 且玩家已在基地带（row≥18）。`RULE_BASE_AHEAD=0` 回旧臂。
    huntBaseAhead: process.env.RULE_BASE_AHEAD !== '0',
    huntLoose: process.env.RULE_HUNT_LOOSE === '1',
    huntFinishW: Number(process.env.RULE_HUNT_FINISH_W ?? 0),
    huntWoundW: Number(process.env.RULE_HUNT_WOUND ?? 0),
    huntIntercept: process.env.RULE_HUNT_INTERCEPT === '1',
    huntHoldCell: process.env.RULE_HUNT_HOLDCELL === '1',
    huntWalkStance: process.env.RULE_HUNT_WALKSTANCE === '1',
    baseThreatLock: process.env.RULE_BASE_THREAT_LOCK === '1',
    baseSeal: process.env.RULE_BASE_SEAL === '1',
    baseSealStance: process.env.RULE_BASE_SEAL_STANCE === '1',
    defendStanceStick: process.env.RULE_DEF_STICK === '1',
    defendStanceLock: process.env.RULE_DEF_LOCK === '1',
    defendTargetHold: process.env.RULE_DEF_TARGET_HOLD === '1',
    huntFocusBias: Number(process.env.RULE_HUNT_FOCUS ?? 0),
    defendStanceWalk: Number(process.env.RULE_DEF_WALK ?? 4),
    defendFarFallback: process.env.RULE_DEF_FAR === '1',
    huntSideSwitch: process.env.RULE_SIDE_SWITCH === '1',
    baseRescue: process.env.RULE_BASE_RESCUE === '1',
    threatStepHunt: false,
    muzzleGate: false,
    muzzleGateTicks: 12,
    huntRelaxMatch: true,
    huntSafeStance: process.env.RULE_HUNT_SAFESTANCE === '1',
    // A/B 开关（dev only）：HUNT 段的顺路开火。面板缺省开（见 DOCS）。
    huntEscort: false,
    blockAim: false,
    faceWaitBreak: false,
    opfireHunt: process.env.RULE_OPFIRE_HUNT !== '0',
    opfireLateral: Number(process.env.RULE_OPFIRE_LATERAL ?? 1),
    opfireMaxCells: Number(process.env.RULE_OPFIRE_MAX ?? 5),
    huntSpray: process.env.RULE_HUNT_SPRAY === '1',
    huntNearStance: true,
    huntStanceMax: task.stanceMax,
    huntSoloTune: true,
    huntEvade: true,
    huntBaseFallback: task.baseFallback,
    baseAlert: process.env.RULE_BASE_ALERT !== '0',
    baseAlertStance: Number(process.env.RULE_BASE_ALERT_STANCE ?? 6),
    baseAlertTicks: Number(process.env.RULE_BASE_ALERT_TICKS ?? 120),
    baseAlertDist: Number(process.env.RULE_BASE_ALERT_DIST ?? 10),
    huntIceCommit: task.iceCommit,
  })
}

/** 面板缺省（与 `auto-goal-game.ts` 的 parseArgs 缺省一致）：分析工具按它构造任务，
 *  否则 `stanceMax` / `pickupRadius` 等缺字段会让同局跑出不同结局。 */
export function defaultGameTask(game: number, line: string, id = 0): GameTask {
  return {
    id,
    game,
    line,
    every: 12,
    ticks: 12000,
    pickupRadius: 8,
    pickupFirstRadius: 6,
    pickupWide: 16,
    pickupDetour: 6,
    shoot: true,
    shootHold: false,
    shootMode: 'enemy',
    shootWithHunt: true,
    shootMaxDist: 0,
    shootStillOnly: false,
    shootOnlyPrimary: false,
    shootMaxHitTicks: 12,
    // 对齐臂（pd50 + shootAlignTakeoverOnly）现为默认：接管上下文用对齐参数，
    // 从开局自跑（takeover=false）自动回落旧默认口径（147/202 不回退）。
    shootAfterTick: 0,
    shootEndgameOff: 4,
    // 长 SHOOT 段接管面板（x202，≥1000 拍、提前 10 拍接管）选出的交付值：把「进 SHOOT 太晚」
    // 的 delta p50 从 149 拍压到 16 拍，召回 30% → 69%；SHOOT 拍伤害/拍 1.1 > 人类 0.8，
    // SHOOT 拍基地掉血 0。见 docs/rule-ai.md §长 SHOOT 段接管面板 与 DECISIONS
    // §2026-12-15-rule-ai-shoot-holddefend。
    shootPressureMax: 0,
    shootPressureBand: 40,
    shootPlayerMaxBase: 0,
    shootStand: true,
    // 第二轮（同日）：replan 节拍 every 12→6、shootHorizon 120→240、shootCooldown 30→0、
    // shootDuel true —— delta p50 16→1、|delta|≤10 48%→60%、召回 69%→71.1%、最长连续 406→472；
    // SHOOT 拍基地掉血仍 0。见 docs/rule-ai.md §长 SHOOT 段接管面板 与 DECISIONS
    // §2026-12-15-rule-ai-shoot-holddefend。
    shootHorizon: 120,
    shootExpectMin: 0.9,
    shootHoldMin: 0.5,
    shootHoldHorizon: 240,
    shootCooldown: 120,
    shootStandMaxBase: 40,
    shootQuietBase: 12,
    shootNearGuard: 0,
    shootDuel: false,
    shootCarve: false,
    shootSpray: false,
    // 2026-12-15 用户口径「SHOOT 是 80% 关键、不能关」：保留 SHOOT，但只在
    // 当前有火线目标时开段；无当前线最多再等 60 拍（max/stale 60），交火中不因计时退出。
    shootReentry: true,
    shootEntryNoLine: false,
    shootEntryPick: true,
    // 低血 SHOOT 入口门改 0（2026-12-16，x202 尾2000 准入臂）：尾部接管段低血局人类大量 SHOOT，
    // 200 门把 SHOOT 全掐掉（g18/31/63/81/100/104/116/186 翻负）；放开后净 +3 胜。
    // 注：尾1500 / 全球从头接管回归待后续处理（用户口径：先对齐尾2000）。
    shootEntryMinHp: 0,
    shootEntryMaxRow: 23,
    shootPostDefMinHp: 50,
    shootEntryMaxRemaining: 0,
    shootEntryMinKills: 0,
    shootAlignTakeoverOnly: true,
    takeover: false,
    shootEntryWalk: 1,
    shootEntryHorizon: 240,
    shootMaxTicks: 0,
    shootExitDrainHorizon: 0,
    shootExitDrainMin: 0.5,
    shootExitPreBase: 20,
    shootPickMinScore: 0.2,
    shootPickStepW: 2.5,
    shootPickNorthW: 1.0,
    shootPickBaseW: 0,
    shootPickForwardW: 0,
    shootPickNearW: 0,
    shootPickNowW: 2.0,
    shootPickLaneW: 0.8,
    shootPickGateW: 0,
    shootPickFutureW: 1,
    shootKeepPredict: false,
    shootEntryDirect: false,
    shootPickStay: false,
    shootStaleTicks: 300,
    shootStaleByHit: true,
    shootHop: 0,
    shootIdleFace: false,
    shootSolutionOnly: false,
    shootSprayNear: 0,
    shootAimNearest: false,
    shootLoose: true,
    shootLooseCells: 1,
    shootAlignPx: false,
    shootRoutePredict: false,
    leadMinProb: undefined,
    crossWait: true,
    muzzleAim: false,
    aimBox: false,
    opening: false,
    openingWindow: 900,
    baseFallback: true,
    iceCommit: true,
    defendLos: true,
    stick: 0,
    nearBaseDist: 16,
    closeRadius: 5,
    closeBaseSlack: 0,
    closeBonus: 6,
    nearestWhenSafe: false,
    // 残血回防（2026-12-14 缺省 75）：hp ≤75 且 5 格内有敌车 ⇒ 先退到能打到威胁的基地侧格。
    // 与站位粘滞一起把整局从 116 拉到 130；单开只有 115（见 DECISIONS）。
    lowHpRetreat: 75,
    defendDist: 8,
    ringDanger: 2,
    multiHunt: 2,
    multiHuntBand: 6,
    // 多车压家时先掐「当前已可直射基地」的那辆（2026-12-16 缺省开，只作用于 DEFEND 队列）：
    // 原先写在 `defending` 覆盖之前 ⇒ 防御段永不生效；移入队列后尾2000 +2/−1（g188/g196）。
    baseShooterFirst: true,
    defendCover: false,
    stanceMax: 0,
    dodge: false,
    shootIdleClose: 0,
    traceEvery: 0,
    probeEvery: 0,
  }
}

/** 任务 → `inferGoals` 参数（CLI / worker / 诊断工具共用同一份，防两处漂移）。 */
export function goalOptionsOf(task: GameTask): Parameters<typeof inferGoals>[1] {
  return {
    pickupRadius: task.pickupRadius,
    pickupFirstRadius: task.pickupFirstRadius,
    pickupWide: task.pickupWide,
    pickupDetour: task.pickupDetour,
    // 价值优先拾取（炸弹/EMP/冻结折算距离；缺省 **4** 格，`RULE_PICKUP_VALUE=0` 关）。
    // 依据见 `AutoGoalOptions.pickupValueBonus`：人类同窗炸弹 37 vs 规则 20、非子弹击杀 78/417；
    // 整局 x185 130→**137 胜**、拆 38→33、阵亡 218→209；末 500 拍 195→196 胜。
    pickupValueBonus: Number(process.env.RULE_PICKUP_VALUE ?? 4),
    // 残血收口的站位权重（A/B，缺省 0 = 关；见 `AutoGoalOptions.woundedTargetW`）。
    woundedTargetW: Number(process.env.RULE_WOUND_TARGET ?? 0),
    // 提前拦截门的玩家行下限（剂量扫描：`RULE_APPROACH_ROW`；缺省 18 = 已采纳的窄门）。
    approachMinRow: Number(process.env.RULE_APPROACH_ROW ?? 18),
    shoot: task.shoot,
    shootMode: task.shootMode,
    shootHold: task.shootHold,
    shootWithHunt: task.shootWithHunt,
    shootMaxDist: task.shootMaxDist,
    shootStillOnly: task.shootStillOnly,
    shootOnlyPrimary: task.shootOnlyPrimary,
    shootMaxHitTicks: task.shootMaxHitTicks,
    shootAfterTick: task.shootAfterTick,
    shootEndgameOff: task.shootEndgameOff ?? 4,
    shootPressureMax: task.shootPressureMax ?? 0,
    shootPressureBand: task.shootPressureBand ?? 40,
    shootPlayerMaxBase: task.shootPlayerMaxBase,
    shootStand: task.shootStand,
    shootHorizon: task.shootHorizon,
    shootExpectMin: task.shootExpectMin,
    shootHoldMin: task.shootHoldMin,
    shootHoldHorizon: task.shootHoldHorizon,
    shootCooldown: task.shootCooldown,
    shootStandMaxBase: task.shootStandMaxBase ?? 40,
    shootQuietBase: task.shootQuietBase,
    shootEntryClearBase: task.shootEntryClearBase ?? 0,
    shootEntryDefendHold: task.shootEntryDefendHold ?? 0,
    shootEntryFreshGate: task.shootEntryFreshGate === true,
    shootEntryFreshWindow: task.shootEntryFreshWindow ?? 600,
    shootPickMuzzleAllow: task.shootPickMuzzleAllow ?? 0,
    shootEntryEndgameOff: task.shootEntryEndgameOff ?? 0,
    shootEntryMaxRemaining: task.shootEntryMaxRemaining ?? 0,
    shootEntryMinKills: task.shootEntryMinKills ?? 0,
    shootEntryMinHp: task.shootEntryMinHp ?? 0,
    shootPostDefMinHp: task.shootPostDefMinHp ?? 50,
    shootEntryMaxRow: task.shootEntryMaxRow ?? 23,
    shootNearGuard: task.shootNearGuard ?? 0,
    shootDuel: task.shootDuel === true,
    shootDuelAligned: task.shootDuelAligned === true,
    shootReentry: task.shootReentry !== false,
    shootEntryNoLine: task.shootEntryNoLine === true,
    shootEntryHorizon: task.shootEntryHorizon,
    shootEntryNorthClear: task.shootEntryNorthClear === true,
    shootEntryNearMax: task.shootEntryNearMax ?? 0,
    shootMaxTicks: task.shootMaxTicks ?? 0,
    shootExitDrainHorizon: task.shootExitDrainHorizon ?? 0,
    shootExitDrainMin: task.shootExitDrainMin ?? 0.5,
    shootExitPreBase: task.shootExitPreBase ?? 20,
    shootEntryPick: task.shootEntryPick !== false,
    shootPickMinScore: task.shootPickMinScore ?? 0.2,
    shootPickStepW: task.shootPickStepW ?? 2.5,
    shootPickNorthW: task.shootPickNorthW ?? 1.0,
    shootPickBaseW: task.shootPickBaseW ?? 0,
    shootPickForwardW: task.shootPickForwardW ?? 0,
    shootPickNearW: task.shootPickNearW ?? 0,
    shootPickNowW: task.shootPickNowW ?? 2.0,
    shootPickLaneW: task.shootPickLaneW ?? 0.8,
    shootPickGateW: task.shootPickGateW ?? 0,
    shootPickFutureW: task.shootPickFutureW ?? 1,
    shootKeepPredict: task.shootKeepPredict === true,
    shootEntryDirect: task.shootEntryDirect === true,
    shootPickNeedLine: task.shootPickNeedLine === true,
    shootPickMinExpect: task.shootPickMinExpect ?? 0,
    shootAlignTakeoverOnly: task.shootAlignTakeoverOnly !== false,
    takeover: task.takeover === true,
    shootPickStay: task.shootPickStay === true,
    shootIntercept: task.shootIntercept === true,
    shootInterceptHold: task.shootInterceptHold === true,
    shootEntryWalk: task.shootEntryWalk ?? 1,
    shootHop: task.shootHop ?? 0,
    shootHopTicks: task.shootHopTicks ?? 240,
    shootHopMargin: task.shootHopMargin ?? 0.5,
    shootHopMinShootTicks: task.shootHopMinShootTicks ?? 90,
    // SHOOT 段「多久没开过枪/命中 ⇒ 不再续约」（`RULE_SHOOT_STALE=0` 关；调用方每拍传 `lastShotFrame`，
    // 尾窗 runner 另传 `lastHitFrame`）。缺省 300 拍：x202 人类 SHOOT 无命中段 p50=101 / p75=146 / p90=247，
    // 60 过早腰斩（尾1500 193→183），300 ≥ p90 可清掉 g164 式 765 拍空转又不误伤人类式长段。
    shootStaleTicks: task.shootStaleTicks ?? Number(process.env.RULE_SHOOT_STALE ?? 300),
    shootStaleMaxEnemies: task.shootStaleMaxEnemies ?? 999,
    shootStaleByHit: task.shootStaleByHit !== false,
    opening: task.opening,
    openingWindow: task.openingWindow,
    defendLos: task.defendLos,
    stick: task.stick,
    nearBaseDist: task.nearBaseDist,
    closeRadius: task.closeRadius,
    closeBaseSlack: task.closeBaseSlack,
    closeBonus: task.closeBonus,
    nearestWhenSafe: task.nearestWhenSafe,
    lowHpRetreat: task.lowHpRetreat,
    defendDist: task.defendDist,
    ringDanger: task.ringDanger,
    multiHunt: task.multiHunt,
    multiHuntBand: task.multiHuntBand,
    baseShooterFirst: task.baseShooterFirst,
    defendCover: task.defendCover,
    baseLeash: process.env.RULE_LEASH !== '0',
  }
}

export function runGameTask(task: GameTask): GameRow {
  const parsed = parseReplayFile(task.line)
  if ('error' in parsed) throw new Error(`game ${task.game}: ${parsed.error}`)
  const replay = parsed.replay
  const frames = unpackFrames(replay.frames)?.p1.length ?? 0
  const budget = Math.min(task.ticks, frames + 2400)
  // --- 人类臂：同一初始世界，原始录像输入。结局是同世界对照。
  let humanWin = false
  let humanBaseDead = false
  let humanTicks = 0
  let humanDeaths = 0
  const humanTrace: { col: number; row: number; hp: number }[] = []
  const humanProbes: GameProbe[] = []
  const probeEvery = task.probeEvery ?? 0
  if (!task.skipHumanArm) {
    const hw = setupWorld(replay)
    const hi = new ReplayInput(replay.frames)
    const hsim = new Simulation(hw, hi)
    hsim.input2 = hi.input2 ?? null
    for (humanTicks = 0; humanTicks < budget; humanTicks++) {
      hsim.tick()
      hi.advance()
      for (const ev of hw.consumeEvents()) {
        if (ev.type === 'tank_destroyed' && ev.tank.isPlayer && ev.by === 'enemy') humanDeaths += 1
      }
      if (probeEvery > 0 && humanTicks > 0 && humanTicks % probeEvery === 0) {
        let alive = 0
        for (const t of hw.allTanks) {
          if (t.alive && t.allegiance === 'enemy' && t.spawnTimer <= 0) alive += 1
        }
        const p = hw.player
        humanProbes.push({
          k: humanTicks,
          baseHp: hw.baseHp,
          kills: hw.enemiesTotal - hw.enemiesRemaining,
          alive,
          playerD: p ? Math.abs(centerCell(p).col - 12) + Math.abs(centerCell(p).row - 24) : -1,
          playerHp: p?.hp ?? -1,
          frozen: hw.freezeTimer > 0,
        })
      }
      if (task.traceEvery > 0) {
        const p = hw.player
        humanTrace.push({
          col: p ? Math.floor((p.x + p.w / 2) / 16) : -1,
          row: p ? Math.floor((p.y + p.h / 2) / 16) : -1,
          hp: hw.baseHp,
        })
      }
      if (hw.state !== 'playing') break
    }
    humanWin = hw.state === 'stageclear'
    humanBaseDead = hw.tileMap.isBaseDestroyed()
  }
  // --- 规则目标臂。
  const w = setupWorld(replay)
  // 规则臂预算（用户口径 2026-12-14）：人类**没赢**的局放宽到「剩余敌人数 × 300 拍」；人类赢了的局维持原预算。
  const ruleBudget = humanWin ? budget : Math.max(budget, 300 * w.enemiesRemaining)
  const total = w.enemiesTotal
  const ctl = makeCtl(w, task)
  const sim = new Simulation(w, ctl)
  let injects = 0
  let defInj = 0
  let lastSig = ''
  let lastDecision = -1000
  let lastDefTick = -1
  let playerDeaths = 0
  let openGoal = '-'
  let firstKill = -1
  let firstBaseHit = -1
  let lossTick = -1
  let lossPlayerD = -1
  let lossNear = -1
  let lossDefAge = -1
  let prevGoals: GoalTokenLike[] = []
  /** 上次目标集里带 DEFEND / defend 的拍（供 `inferGoals` 开「防守刚结束」窗口）。 */
  let lastDefendFrame = -1
  let lastShootFrame = -1
  /** 上一次玩家**真的打出子弹**的拍（`world.fireDone` 增长时更新）：SHOOT 续约的 stale 门。 */
  let lastShotFrame = w.frame
  let lastHitFrame = w.frame
  let fireDoneSeen = w.fireDone
  const trace: string[] = []
  const probes: GameProbe[] = []
  const baseHits: string[] = []
  /** 连续「目标层有目标、执行器却无目标可执行」的拍数：冻结恢复用（见 `HOLD_REINJECT_TICKS`）。 */
  let holdRun = 0
  let k = 0
  for (k = 1; k <= ruleBudget; k++) {
    if (w.fireDone > fireDoneSeen) {
      fireDoneSeen = w.fireDone
      lastShotFrame = w.frame
    }
    const wantReplan = ctl.consumeReplan()
    if (k === 1 || k - lastDecision >= task.every || wantReplan) {
      const goals = inferGoals(w, {
        ...goalOptionsOf(task),
        prev: prevGoals,
        lastDefendFrame,
        lastShootFrame,
        lastShotFrame,
        lastHitFrame,
      })
      for (let gi = 0; gi < goals.length; gi++) {
        const g = goals[gi]!
        if (g.defend === true || g.type === 1) {
          lastDefendFrame = w.frame
          break
        }
      }
      if (goals.some((g) => g.type === 7)) lastShootFrame = w.frame
      const sig = goals
        .map((g) => `${g.type}:${g.trackId ?? g.cell ?? '?'}:${g.priority ?? 0}`)
        .join('|')
      // 冻结恢复：执行器弹空/不可达后，目标层如果一直给出同一签名，旧口径会永久 HOLD
      // （x202 g46：最后一辆 9431 拍追到超时）。连续 24 拍无可执行目标 ⇒ 同签名也重注入一次。
      const frozen = holdRun >= HOLD_REINJECT_TICKS
      // 兜底窗口内也要能恢复：`RULE_FALLBACK_HOLD` 拍无可执行目标 ⇒ 允许注入（A/B 剂量）。
      const looseRun = holdRun >= Number(process.env.RULE_FALLBACK_HOLD ?? HOLD_REINJECT_TICKS)
      if (
        goals.length > 0 &&
        (!ctl.baseFallbackActive || looseRun) &&
        (sig !== lastSig || k === 1 || frozen)
      ) {
        if (openGoal === '-') {
          openGoal = goals.map((g) => TYPE_NAMES[g.type] ?? String(g.type)).join('+')
        }
        if (goals.some((g) => g.type === 1)) {
          defInj += 1
          lastDefTick = k
        }
        ctl.setGoals(goals)
        injects += 1
        lastDecision = k
        lastSig = sig
        holdRun = 0
      }
      // `prev` 每次都更新（不是只在注入时）：SHOOT 的承诺期 `untilFrame` 靠它续约，
      // 冷却/换位也靠它跨决策保留。签名门只管「要不要 `setGoals` 清路径」。
      prevGoals = goals
    }
    if (task.traceEvery > 0 && k % task.traceEvery === 0) {
      const p = w.player
      const pc = p ? `${Math.floor((p.x + p.w / 2) / 16)},${Math.floor((p.y + p.h / 2) / 16)}` : '-'
      const h = humanTrace[k - 1]
      const act = ctl.activeGoal
      const gs = ctl.goals
        .map(
          (g) =>
            `${TYPE_NAMES[g.type] ?? g.type}${
              g.trackId !== undefined
                ? `#${g.trackId}`
                : g.cell !== undefined
                  ? `@${g.cell % 25},${Math.floor(g.cell / 25)}`
                  : ''
            }`,
        )
        .join(' ')
      const en = w.allTanks
        .filter((t) => t.alive && t.allegiance === 'enemy' && t.spawnTimer <= 0)
        .map((t) => {
          const c = Math.floor((t.x + t.w / 2) / 16)
          const r = Math.floor((t.y + t.h / 2) / 16)
          return `${t.id}@${c},${r}(d${Math.abs(c - 12) + Math.abs(r - 24)},hp${t.hp},${laneAhead(w, t)}${cellShootsBase(w, c, r) ? ',aim' : ''})`
        })
        .join(' ')
      trace.push(
        `k=${k} p=${pc} hp=${w.player?.hp ?? 0} base=${w.baseHp} act=${
          act ? `${TYPE_NAMES[act.type] ?? act.type}:${act.trackId ?? act.cell ?? '-'}` : 'HOLD'
        } goals=[${gs}] human=${h ? `${h.col},${h.row}/hp${h.hp}` : '-'} E=${en}`,
      )
    }
    const hpBefore = w.baseHp
    sim.tick()
    ctl.endFrame()
    holdRun = ctl.activeGoal === null ? holdRun + 1 : 0
    if (firstBaseHit < 0 && w.baseHp < hpBefore) firstBaseHit = k
    if (probeEvery > 0 && w.baseHp < hpBefore) {
      const act = ctl.activeGoal
      const shooters: string[] = []
      for (const t of w.allTanks) {
        if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
        const c = centerCell(t)
        const d = Math.abs(c.col - 12) + Math.abs(c.row - 24)
        const lane = laneAhead(w, t)
        if (cellShootsBase(w, c.col, c.row) || lane === 'base' || lane === 'ring') {
          shooters.push(
            `#${t.id}@${c.col},${c.row}(d${d},${lane}${cellShootsBase(w, c.col, c.row) ? ',aim' : ''})`,
          )
        }
      }
      baseHits.push(
        `k=${k} act=${act ? `${TYPE_NAMES[act.type] ?? act.type}:${act.trackId ?? act.cell ?? '-'}` : 'HOLD'} shooters=[${shooters.join(' ')}]`,
      )
    }
    for (const ev of w.consumeEvents()) {
      if (ev.type === 'enemy_hit') lastHitFrame = w.frame
      if (ev.type === 'tank_destroyed' && ev.tank.isPlayer && ev.by === 'enemy') {
        playerDeaths += 1
      }
      if (
        firstKill < 0 &&
        ev.type === 'tank_destroyed' &&
        ev.by === 'player' &&
        ev.tank.allegiance === 'enemy'
      ) {
        firstKill = k
      } else if (ev.type === 'base_destroyed' && lossTick < 0) {
        lossTick = k
        const p = w.player
        lossPlayerD = p ? Math.abs(centerCell(p).col - 12) + Math.abs(centerCell(p).row - 24) : -1
        let near = 0
        for (const t of w.allTanks) {
          if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
          const c = centerCell(t)
          if (Math.abs(c.col - 12) + Math.abs(c.row - 24) <= 8) near += 1
        }
        lossNear = near
        lossDefAge = lastDefTick < 0 ? -1 : k - lastDefTick
      }
    }
    if (probeEvery > 0 && k % probeEvery === 0) {
      let alive = 0
      for (const t of w.allTanks) {
        if (t.alive && t.allegiance === 'enemy' && t.spawnTimer <= 0) alive += 1
      }
      const p = w.player
      probes.push({
        k,
        baseHp: w.baseHp,
        kills: total - w.enemiesRemaining,
        alive,
        playerD: p ? Math.abs(centerCell(p).col - 12) + Math.abs(centerCell(p).row - 24) : -1,
        playerHp: p?.hp ?? -1,
        frozen: w.freezeTimer > 0,
      })
    }
    if (w.state !== 'playing') break
  }
  return {
    id: task.id,
    game: task.game,
    stage: w.stageIndex,
    win: w.state === 'stageclear',
    baseDead: w.tileMap.isBaseDestroyed(),
    dead: !w.player?.alive,
    endState: w.state,
    playerDeaths,
    humanDeaths,
    shootTicks: ctl.stats.shootTicks,
    shootIdle: ctl.stats.shootIdleTicks,
    ticks: k,
    kills: total - w.enemiesRemaining,
    shots: ctl.stats.shots,
    carves: ctl.stats.carves,
    firstKill,
    injects,
    defInj,
    openGoal,
    baseHp: w.baseHp,
    humanWin,
    humanBaseDead,
    humanTicks,
    firstBaseHit,
    lossTick,
    lossPlayerD,
    lossNear,
    lossDefAge,
    trace,
    ...(probes.length > 0 ? { probes } : {}),
    ...(humanProbes.length > 0 ? { humanProbes } : {}),
    ...(baseHits.length > 0 ? { baseHits } : {}),
  }
}
