import { Navigation } from '../nav/navigation'
import { type GoalControllerOptions } from '../types'
import { type GoalControllerStats } from '../types'
import { type Direction } from '../../../constants'
import { type GoalTokenLike } from '../types'
import { type RoutePoint } from '../../route-predict'
import { DEFAULT_GOAL_CONTROLLER_OPTIONS } from '../contracts/options'
import { resolveRuleEnv } from '../contracts/options'
import { GOAL_NONE } from '../types'
import { THREAT_STEP_WINDOW_TICKS } from '../threat'
import { EVADE_MUZZLE_CELLS } from '../threat'
import { EVADE_MUZZLE_READY_TICKS } from '../threat'
import { EVADE_MIN_TICKS } from '../threat'
import { EVADE_CLEARANCE_PX } from '../threat'
import { emptyStats } from '../types'
import { StanceSelector } from '../exec/stance-selector'
import type { Cell } from '../../../utils/pathfind'
import type { World } from '../../../game/World'
import { OPFIRE_MAX_CELLS } from '../tuning'
import { TURNFIRE_MIN_PROB } from '../tuning'
import { LEAD_MIN_PROB } from '../tuning'
import { ROUTE_MAX_FLIGHT_TICKS } from '../tuning'
import { BLIND_MIN_PROB } from '../tuning'
import { CROSS_WAIT_MAX_TICKS } from '../tuning'
import { BASE_ALERT_DIST } from '../tuning'
import { BASE_ALERT_TICKS } from '../tuning'
import { BASE_ALERT_STANCE } from '../tuning'
import { HUNT_BASE_THREAT_MAX_CELLS } from '../tuning'
import { HUNT_BASE_AHEAD_TICKS } from '../tuning'
import { HUNT_MULTI_COVER_W } from '../tuning'
import { HUNT_MUZZLE_HOLD_TICKS } from '../tuning'
import { HUNT_MUZZLE_CD_DEFAULT } from '../tuning'
import { GoalRuntime } from '../exec/goal-runtime'
/**
 * controller.ts — **P2 的 goal-conditioned controller（确定性、无 God 兜底）**。
 *
 * 设计笔记：`docs/nn/p2-executor.md`；阶段门：`plan/spatial-goal-set-policy.plan.md §5.3`。
 * 2026-12-10 拆分：几何闸门 → `grid.ts`，开火几何 → `aim.ts`，目标/路径 → `pathing.ts`，
 * 贴墙/凿墙 → `motion.ts`，魔法数 → `tuning.ts`；本文件只留**状态与仲裁**。
 *
 * 为什么不用旧的 `goal-executor.ts`（T8.5）：
 *   · 那版的目标空间是 629 类 target + 单一 selectGoal argmax，与本轮 GoalToken
 *     （DEFEND/PICKUP/SHOOT/HUNT/CARVE/NAVIGATE，canonical 槽序仲裁，§3.3.2）语义不同；
 *   · 它的 L0 闪避直接复用 God reflex、回退链末位是 God-AI 兜底 —— 用户 2026-12-08 口径：
 *     **God 只做评估锚点，执行器不得回退到 God 链**；
 *   · 它不喂权重就跑不动，而 P2 的第一道门恰恰是「oracle 真值目标」的地板。
 *
 * **导航几何一律走 `src/utils/pathfind`**（引擎里专供 NN 层复用的那一份）：坦克是 2×2 格
 * 足迹、砖块按 `breakBrick` 走「凿墙路径」、钢/水/基地的通行判定都写在那里。
 * 所以本文件「不依赖 God」= 不 import `GodAIInput` / `Navigator` / `FireControl` /
 * `ai/god/candidates/**`（决策与兜底链）；`utils/` 的纯几何/寻路工具照常用（单测按名单钉死）。
 *
 * 契约：
 *   · `setGoals(goals, remainingTicks)` 注入目标集（决策点产物，沿用到下一次注入）；
 *     集合按 canonical 序重排，**当前只执行最高优先级的 valid 槽**，到/不可达就弹下一个；
 *   · 每拍只读 `world`（AGENTS §2.1），**零 RNG**（§2.3）。
 *   · 无 valid 目标 / 超时 / 全部不可达 ⇒ 原地不动（HOLD）。
 *
 * 弹槽计数不变式：
 *   `stats.switches === completed + expired + unreachable + invalid + targetGone`
 *   —— 每一次弹槽都只记其中一个原因。
 *
 * **G1 保命层（2026-12-10）**：每拍算完路径动作后过一遍 `dodge-l0`，只在「移一步明显更安全」
 * 且「引擎本拍真会执行这个转向」时覆盖移动方向；`dodge:false` 是配对零点臂。
 *
 * **A1 实体重锚（2026-12-08 + 2026-12-10 时间漂移）**：entity 目标不靠持久 tank id —— 每拍用
 * `matchKey` 的 tier/bonus + 中心格漂移 ≤ `driftBudget()` 在存活敌人里找回同一个。
 */
import type { Tank } from '../../../types'
import {
  emptySurvivalState,
  type MoveProposal,
  type MoveSrc,
  type SurvivalConfig,
  type SurvivalContext,
  type SurvivalState,
} from '../survival/survival'
export class ControllerState {
  /** 只读世界引用（AGENTS §2.1：执行器不改 World）；`motion.ts` 通过 `MotionIO` 读它。 */
  readonly world: World
  readonly replanEvery: number
  readonly horizonTicks: number
  readonly unlockEnabled: boolean
  readonly envDefHoldNow: boolean
  readonly a1: boolean
  /** HUNT 宽松匹配（A/B，缺省关）：见 `types.GoalControllerOptions.huntRelaxMatch`。 */
  readonly relaxMatch: boolean
  /** HUNT 站位避暴露（A/B，缺省关）：见 `types.GoalControllerOptions.huntSafeStance`。 */
  readonly huntSafeStance: boolean
  /** 终局侧翼优先（缺省 true，2026-12-18 g35 录像）：见 `GoalControllerOptions.endgameFlank`。 */
  readonly endgameFlank: boolean
  /** 安全切入检查（缺省 true）：见 `GoalControllerOptions.safeEntry`。 */
  readonly safeEntry: boolean
  /** 安全切入门连续停拍数（上限后放行，避免被打死也走不动）。 */
  safeEntryHoldRun = 0
  /** HUNT 补刀优先权重（A/B，0 = 关）。 */
  readonly huntFinishW: number
  /** 残血收口（≤2 发即死加权，A/B，0 = 关）：见 `types.GoalControllerOptions.huntWoundW`。 */
  readonly huntWoundW: number
  /** 提前量预测位置的可站立校验（缺省开，A/B 用 `leadReachCheck`）。 */
  readonly leadReachCheck: boolean
  /** DEFEND 段专用站位粘滞 / 时间锁（A/B，缺省关）：见 `types.GoalControllerOptions`。 */
  readonly defendStanceStick: boolean
  readonly defendStanceLock: boolean
  /** 目标集注入与 override（规范化 / defendTargetHold / 冷却归 runtime，P2）。 */
  readonly goalRuntime: GoalRuntime
  /** 同目标射击偏置（A/B，0 = 关）。 */
  readonly huntFocusBias: number
  /** DEFEND 守位半径（格，缺省 4）。 */
  readonly defendStanceWalk: number
  /** HUNT 平行伴行（A/B，缺省关）：见 `types.GoalControllerOptions.huntEscort`。 */
  readonly huntEscort: boolean
  /** 挡路敌车有射击解时不盲目顶射（A/B，缺省关）：见 `types.GoalControllerOptions.blockAim`。 */
  readonly blockAim: boolean
  /** 「等更好面」无进展上限（A/B，缺省关）：见 `types.GoalControllerOptions.faceWaitBreak`。 */
  readonly faceWaitBreak: boolean
  /** HUNT 顺路开火（缺省开，2026-12-13）：见 `types.GoalControllerOptions.opfireHunt`。 */
  readonly opfireHunt: boolean
  /** 顺路开火的纵向距离上限（格，`opfireMaxCells`）。 */
  readonly opfireMaxCells: number
  /** HUNT 压走廊（A/B，缺省关）。 */
  readonly huntSpray: boolean
  /** DEFEND 远距封弹道回退（A/B，缺省关）。 */
  readonly defendFarFallback: boolean
  /** HUNT 近开火位（A/B，缺省关）：见 `types.GoalControllerOptions.huntNearStance`。 */
  readonly huntNearStance: boolean
  /** HUNT 冷却期「已对准就站定等这一枪」（A/B 臂，缺省 false）。 */
  readonly huntHoldAim: boolean
  /** HUNT 站位评分里命中面每级的分值（缺省 100 = 命中面绝对优先）。 */
  readonly huntFaceWeight: number
  /** HUNT 站位候选距离上限（0 = 旧行为 5/4）。 */
  readonly huntStanceMax: number
  /** HUNT 站位评分里每格距离的扣分（缺省 1）。 */
  readonly huntStanceDist: number
  /** HUNT「火线覆盖」局部搜索（A/B 臂，缺省 false）。 */
  readonly huntLocalCover: boolean
  /** HUNT 单目标自动档（A/B 臂，缺省 false）：见 `types.GoalControllerOptions.huntSoloTune`。 */
  readonly huntSoloTune: boolean
  /** 基地急救（A/B 臂，缺省 false）。 */
  readonly baseRescue: boolean
  baseRescueCd = 0
  /** HUNT 像素对齐（缺省 true）。 */
  readonly huntPixelAlign: boolean
  /** HUNT「原地守线」候选（缺省 true）。 */
  readonly huntHoldCell: boolean
  /** 残血保命优先（A/B，缺省 false）：闪避可覆盖开火。 */
  readonly huntEvadeLowHp: boolean
  /** HUNT 走位 ETA 评分（A/B，缺省 false）：见 `types.GoalControllerOptions.huntStanceEta`。 */
  readonly huntStanceEta: boolean
  /** HUNT 走位「预测轨迹 + 最早命中」（A/B，缺省 false）。 */
  readonly huntStancePath: boolean
  /** 站位选择/粘滞/锁定/缓存全部归 exec/stance-selector（P4）。 */
  readonly stanceSelector: StanceSelector
  /** 连续「无射击解」的拍数（`tryDirectFire` 里 blockedShots 增长时累加）。 */
  noSolRun = 0
  /** HUNT 进线时机门（A/B，缺省 false）：见 `types.GoalControllerOptions.huntLaneGate`。 */
  readonly huntLaneGate: boolean
  /** 进线时机门连续停的拍数（上限 `HUNT_LANE_GATE_MAX`）。 */
  huntLaneHoldRun = 0
  /** HUNT 站位时间锁（A/B，缺省 false）：见 `types.GoalControllerOptions.huntStanceLock`。 */
  readonly huntStanceLock: boolean
  /** 连续对齐微移的拍数（上限 `ALIGN_MAX_TICKS`，防贴墙后无限顶）。 */
  alignRun = 0
  /** 本帧「只有一辆 HUNT 目标」的缓存（-1 = 未算）。 */
  soloHuntFrame = -1
  soloHuntCached = false
  /** HUNT 横扫脱离弹道（缺省开；`huntEvade:false` 为配对旧臂）：见 `types.GoalControllerOptions.huntEvade`。 */
  readonly huntEvade: boolean
  /** 横扫的安全横向净空（px，剂量扫描用）。 */
  readonly huntEvadeClearance: number
  /** 枪口预判（A/B，缺省关）：见 `types.GoalControllerOptions.huntEvadeMuzzle`。 */
  readonly huntEvadeMuzzle: boolean
  /** 枪口预判的就绪窗口（拍）与复躲冷却（拍）。 */
  readonly huntEvadeMuzzleReady: number
  readonly huntEvadeMuzzleCd: number
  readonly huntEvadeMuzzleMode: 'any' | 'along' | 'stand'
  /** 躲弹方向偏好「更靠近站位格」（A/B，缺省 false）。 */
  readonly huntEvadeMuzzleToward: boolean
  /** 枪口预判的最小距离（格，0 = 不设下限）：贴脸不躲，先打完这一枪。 */
  readonly huntEvadeMuzzleMinDist: number
  /** 枪口预判的最大距离（格，缺省 `EVADE_MUZZLE_CELLS`=8）。 */
  readonly huntEvadeMuzzleCells: number
  /** 枪口预判躲弹后握住方向的拍数（缺省 `HUNT_MUZZLE_HOLD_TICKS`=4）。 */
  readonly huntEvadeMuzzleHold: number
  /** 多目标火线覆盖（A/B，缺省 false）：见 `types.GoalControllerOptions.huntMultiCover`。 */
  readonly huntMultiCover: boolean
  readonly huntMultiCoverW: number
  /** 开火目标按「残血一发死 / 正在打基地」加权（A/B，缺省 false）。 */
  readonly huntFireWorth: boolean
  /** 基地威胁目标锁定（A/B，缺省 false）：tracked 是基地威胁时只打它。 */
  readonly baseThreatLock: boolean
  /** 基地前瞻威胁（`huntBaseAhead`，A/B 缺省关）：预测前进方向会架到基地射界的敌车。 */
  readonly huntBaseAhead: boolean
  readonly huntBaseAheadTicks: number
  readonly huntBaseAheadLock: boolean
  readonly huntBaseAheadCells: number
  /** 站位粘滞（`huntStanceStick`）：上一拍站位仍能打中同一目标就不重选。 */
  readonly huntStanceStick: boolean
  /** 命中面 ETA 闸（`huntFaceEta`）：为「更好的命中面」走位的耗时必须不晚于现在这一枪的命中拍。 */
  readonly huntFaceEta: boolean
  /** HUNT 开火前的转向提交检查（`huntTurnGate`）：转向会被引擎拒绝时不发这一枪。 */
  readonly huntTurnGate: boolean
  /** 贴脸无射界侧移（`huntNoLosStep`）：近家威胁连续无解时，找相邻一格有射界就挪。 */
  readonly huntNoLosStep: boolean
  /** 基地威胁兜底（`huntBaseFallback`）：无目标/目标远离基地时，把能直射基地的车插成 HUNT。 */
  readonly huntBaseFallback: boolean
  readonly huntBaseFallbackDist: number
  readonly huntBaseFallbackMaxGoals: number
  readonly huntBaseFallbackWideGoals: number
  readonly huntBaseFallbackStrict: boolean
  readonly huntBaseFallbackRing: number
  readonly huntBaseFallbackTrackedDist: number
  baseFallbackAt = -999999
  /** 基地挨打⇒回防窗口（见 `BASE_ALERT_TICKS`）。`baseHpSeen` = 上一拍看到的血量。 */
  readonly baseAlertOn: boolean
  readonly baseAlertStance: number
  readonly baseAlertTicks: number
  readonly baseAlertDist: number
  baseAlertUntil = -1
  baseHpSeen = -1
  /** 绕基地换侧（`huntSideSwitch`）：威胁在基地另一侧时，先到威胁同侧的上方布位。 */
  readonly huntSideSwitch: boolean
  /** 冰面横向提交（`huntIceCommit`）：提交后按同一方向连按，直到轴翻转或到时。 */
  readonly huntIceCommit: boolean
  /** 危险门控：环墙剩余砖数 ≤ 该值 且 目标离基地 ≤ `huntDangerDist` 才启用上面两个修复。 */
  readonly huntDangerRing: number
  readonly huntDangerDist: number
  /** 站位可达性（`huntWalkStance`）：候选距离用可走 BFS 步数，绕不过去的格软拒绝。 */
  readonly huntWalkStance: boolean
  readonly huntWalkCap: number
  /** 拦在敌人和基地之间的站位加分（`aim.pickStance` 的 `blockBase`；0 = 关）。 */
  readonly huntBlockBase: number
  /** 拦截站位（`huntIntercept`）：走到敌人未来位置附近等它进线，而不是追它当前所在环。 */
  readonly huntIntercept: boolean
  readonly huntInterceptWait: number
  /** 基地裸奔时用车身封弹道（defend1，缺省关）。 */
  readonly baseSeal: boolean
  readonly baseSealStance: boolean
  readonly baseSealCells: number
  readonly baseSealRing: number
  readonly baseFlatFace: number
  readonly stanceHold: number
  readonly unblockStep: boolean
  readonly huntWait: boolean
  /** 「横穿时机」等待上限（拍；缺省 `CROSS_WAIT_MAX_TICKS`）。 */
  readonly crossWaitMax: number
  readonly muzzleGate: boolean
  readonly muzzleGateTicks: number
  readonly muzzleGateMinRing: number
  readonly muzzleGateAllowBaseLane: boolean
  readonly stanceHoldRange: number
  readonly baseSealNear: number
  readonly baseSealMaxRun: number
  /** 枪口预判的下次可用拍（`world.frame` 口径）。 */
  /** 横扫要求的最小剩余到达拍数（早反应 vs 省时间，剂量扫描用）。 */
  readonly huntEvadeMinTicks: number
  /** 无进展等待计数（faceWaitBreak 用）。 */
  faceWaitRun = 0
  faceWaitX = 0
  faceWaitY = 0
  /** 最近一发是否为提前量射击（`lead.ts` 概率模型放行的）；命中后计入 `stats.leadHits`。 */
  leadPending = false
  readonly dodge: boolean
  readonly dodgeShoot: boolean
  /** SHOOT 空放枪门：无精确解时 `blindShotScore` 低于它就不开火（0 = 关，保持旧行为）。 */
  readonly shootMinScore: number
  /** SHOOT 空转 N 拍后靠拢（0 = 关）。 */
  readonly shootIdleClose: number
  readonly shootCarve: boolean
  readonly shootSpray: boolean
  readonly shootSprayAim: boolean
  readonly shootSprayLead: number
  readonly shootFireMaxCells: number
  readonly shootFireTiming: boolean
  readonly shootFireStable: number
  readonly shootFireGate: boolean
  readonly shootPreFireEntry: boolean
  readonly shootSprayNorthOnly: boolean
  readonly shootFireGateCells: number
  readonly shootFireGateTicks: number
  /** 每辆敌车最近一次转向拍（`shootFireStable` 用；键 = tank.id）。 */
  readonly enemyDirSince = new Map<number, { dir: Direction; since: number }>()
  readonly shootIdleFace: boolean
  readonly shootSolutionOnly: boolean
  readonly shootSprayNear: number
  readonly shootAimNearest: boolean
  readonly shootLoose: boolean
  readonly shootLooseCells: number
  readonly shootAlignPx: boolean
  readonly shootRoutePredict: boolean
  readonly routeMaxFlight: number
  readonly shootRouteFace: boolean
  /** 敌方路线缓存：id → { 所在格, 目标点, 路径 }（纯派生，格/目标一变就重算）。 */
  readonly routeCache = new Map<
    number,
    { cell: number; tx: number; ty: number; path: RoutePoint[] }
  >()
  /** 寻路预射的合成目标（复用对象，避免每拍分配）。 */
  ghost: Tank | null = null
  /** 连续空转拍数。 */
  shootIdleRun = 0
  /** 长提前量放行门（`leadProbability` 下限）。 */
  readonly leadMinProb: number
  /** 横穿时机模型：预测敌人穿过当前射线，提前持火到交会拍再开。 */
  readonly crossWait: boolean
  /** 转向开火（用户 2026-12-10）：侧/背面值得打时转头开枪，冷却后转回原路。 */
  readonly turnFire: boolean
  readonly turnFireMinProb: number

  /** 正在保持的侧/背朝向；`null` = 未在转头。 */
  turnFireDir: Direction | null = null
  turnFireTicks = 0
  turnFireCooldown = 0
  /** 本次转头是否已经开出那一发（「打完整发就收」用）。 */
  turnFireFired = false
  /** true = 打完整发立刻回原路径方向（引擎在冷却内自动 halt）；false = 保持到冷却满。 */
  readonly turnFireRelease: boolean
  /** 寻路状态（成本组装/缓存/replan；plan P3 迁入 nav/navigation.ts）。 */
  readonly navigation: Navigation
  /**
   * 「结合道具倒计时」（用户 2026-12-10）：道具不是马上消失时，就不必急急忙忙赶路 ——
   * 允许用更战斗化的节奏（转向开火放宽、站定射击）来换命中；快消失时照旧抢时间。
   */
  readonly slackCombat: boolean
  /** 隔砖开火：射线上先撞砖、砖后有敌人 ⇒ 崩砖开线（人类顺路拆墙）。 */
  readonly breachFire: boolean
  /** HUNT 远程松射击（A/B，缺省关）：见 `types.GoalControllerOptions.huntLoose`。 */
  readonly huntLoose: boolean
  /** HUNT 「见到谁好打就打谁」（A/B，缺省关）：见 `types.GoalControllerOptions.huntAnyTarget`。 */
  readonly huntAnyTarget: boolean
  /** HUNT 也走提前规避一步（A/B，缺省关）：见 `types.GoalControllerOptions.threatStepHunt`。 */
  readonly threatStepHunt: boolean
  /** 动态威胁门：目的地格与敌弹时间对齐就停一拍（默认关，A/B 用）。 */
  readonly threatHold: boolean
  stepHoldRun = 0
  lastPx = -1
  lastPy = -1
  /** 连续「有移动请求但像素未动」的拍数（重叠锁死检测）。 */
  motionStall = 0
  /**
   * 提前规避（默认开）：下一步落点若与敌弹时间对齐 ⇒ **换一步走**（选仍朝目标、
   * 且落点安全的可行方向），而不是停住或撞上去。用户口径 2026-12-10。
   */
  readonly threatStep: boolean
  /**
   * 站定射击（A/B 臂，缺省关）：就绪 + 朝向射线可打时停一拍开火 —— 复刻人类
   * 「约 30% 时间站着打、静止时瞄准弹 4.0/千拍」的节奏。连续停有上限。
   */
  readonly stopFire: boolean
  stopRun = 0
  /**
   * 交火站定（A/B 臂，缺省关）：正前方射线上有敌人时停 ≤`HOLD_FIRE_MAX_TICKS` 拍打完。
   * 与 `stopFire` 的区别是**跨拍状态**（1 拍 vs 32 拍），复刻人类 `aim_stand` 段。
   */
  readonly holdFire: boolean
  holdFireRun = 0
  /**
   * 转向预判（缺省开，`false` = 配对旧臂）：引擎拒绝换向时会把 `moving` 清零 ⇒ 整拍原地。
   * 这里在发方向前先看 `turnCooldownMs`，还没过就继续沿**已提交**方向走一拍，
   * 别把这一拍送给 halt（`blocked` 归因里 `turn` 一项执行器 8.6‰ vs 人类 2.3‰）。
   */
  readonly turnDefer: boolean
  /**
   * 交火站定的安全闸（A/B 臂，缺省关）：站定位置若已被敌弹/敌方枪口覆盖就不站，
   * 站定中变危险也立刻退出。用户 2026-12-11「减少受击（提前预判敌人炮弹和火线）」。
   */
  readonly holdFireSafe: boolean
  /** 站定期间道具余量不足就退出（恢复拾取成功率；同样是退出条件，不是触发限制）。 */
  readonly holdFireSlackExit: boolean
  /**
   * 交火站定「只留不朝基地 + 还在冷却」档（A/B 臂，缺省关）：放开横向/距离/射线、
   * 路径闸、倒计时闸与 20 拍上限。用户 2026-12-11 口径原样，用于验证安全闸能否兜住。
   */
  readonly holdFireOpen: boolean
  /**
   * 选位开火（缺省开）：当前朝向打不到、但相邻一格能打到时就先走那一格
   * （不停车）。人类在 pickup 路上就是这么做的 —— 挪到能打的位置，而不是站着等。
   */
  readonly fireStep: boolean
  readonly fireStepToward: boolean
  /** 一步横向脱离火线（缺省关，A/B 用）。 */
  readonly laneStep: boolean
  laneStepCd = 0
  /** 进火线前等安全窗口（缺省关，A/B 用）。 */
  readonly laneWait: boolean
  laneWaitRun = 0
  /** 掩体停顿（缺省关，A/B 用，R13）：站定前先走一步到「没有敌车看见」的邻格。 */
  readonly coverStop: boolean
  /** 清路优先（缺省关，A/B 用）。 */
  readonly routeClear: boolean
  /** HUNT 停滞放弃拍数（0 = 关）：见 `types.GoalControllerOptions.stallAbandonTicks`。 */
  readonly stallAbandonTicks: number
  /** 沿火线推进（A/B，缺省关）：见 `types.GoalControllerOptions.fireAdvance`。 */
  readonly fireAdvance: boolean
  /** 停滞看门狗状态（帧 / 命中数 / 上次所在格）。 */
  stallFrame = -1
  stallHits = 0
  stallCell: Cell | null = null
  /** 顺路开火的横向容差（格）。 */
  readonly opfireLateral: number
  /** 提前规避的敌弹时间窗口（拍）。 */
  readonly threatStepWindow: number

  goals: GoalTokenLike[] = []
  goalIdx = 0
  ticksLeft = 0
  goalCell: Cell | null = null

  path: Direction[] = []
  /** 重规划倒计时（拍）。`motion.ts` 会把它清零（贴墙/滑墙后旧路径不可信）。 */
  replanTimer = 0
  lastCell: Cell | null = null
  /** 目标序号（换目标就 +1）与「这份路径是为谁算的」——没有这两项就会周期性重算，
   *  而 A* 的等价路径 tie-break 每次可能给出相反的首步 ⇒ 原地来回抖（实测 3000 拍）。 */
  goalSeq = 0
  plannedGoalSeq = -1
  plannedRevision = -1
  /** 进展看门狗：每 `WATCHDOG_TICKS` 拍比一次格子；没动就判卡死（振荡也能抓到）。 */
  watchCell: Cell | null = null
  watchTick = 0
  watchCarves = 0
  /** 目标格本身是砖（CARVE 语义）：A* 只能导到它旁边，到位后由本层对着砖开火。 */
  carveCell: Cell | null = null

  /**
   * **顺路拾取（并行载具，2026-12-11）**：主目标执行期间临时把 A* 目的地换成道具格，
   * 捡到 / 道具消失 / 目的地不可达后自动回到主线（`goalCell` 语义不变）。
   * 只由调度器（`goal/freeze.ts` 的 `detour`）设置；缺省 null ⇒ 逐字节旧行为。
   */
  detourCell: Cell | null = null
  /** 正在顺路捡的道具 id（消失即结束顺路）；`null` = 没有顺路任务。 */
  detourItemId: number | null = null

  /** A1 跟踪状态：当前跟踪的敌人 id、上次确认的中心格、连续失配拍数。 */
  trackedId: number | null = null
  lastKnownCell: Cell | null = null
  mismatchStreak = 0
  /** A1 时间感知漂移（2026-12-10）：matchKey 里的 cell26 是**打包那一拍**的位置；
   *  目标排在后面（HUNT 多敌 / 副槽）时，轮到它执行已是几十拍后，固定 ±2 格窗口必然失配。
   *  活敌人一拍位移有上界 ⇒ 窗口随「距上次确认的拍数」线性放宽（`driftBudget()`）。 */
  goalsFrame = 0
  lastMatchFrame = -1
  /** 命中判定：跟踪目标的 hp / 非致命命中计数（在本目标生命周期内）。 */
  trackedHp = 0
  trackedHitCount = 0
  committedMoveDir: Direction | null = null
  committedMoveSrc: MoveSrc = ''
  /** drive 草稿阶段：moveDir/moveSrc 读写都落在 draft 上；仲裁后由执行器单点提交。 */
  driving = false
  draftDir: Direction | null = null
  draftPreview: Direction | null = null
  draftMoveSrc: MoveSrc = ''
  draftApplyHoldGate = false
  draftGateActive = false
  draftGateDir: Direction | null = null
  draftOverridden = false
  readonly survivalState: SurvivalState = emptySurvivalState()
  readonly survivalProposals: MoveProposal[] = []
  readonly survivalConfig: SurvivalConfig
  readonly survivalCtx: SurvivalContext

  /** 本拍是否开火。`motion.ts` 会置 true。 */
  firing = false
  /**
   * 本拍的开火是不是「顺路打」造成的（`opportunisticFire`）。
   * 躲弹层（`applyEvade`）旧口径是「已决定开火就让路」，那个假设只对「有拦截解的定点射击」成立；
   * 顺路开火不改向、不停步，没有理由为它放弃躲弹（2026-12-13 整局面板：HUNT 顺路开火
   * 阵亡 226→239 就来自这里）。
   */
  opfireFired = false

  stuck = 0
  depth = 0
  dirty = true

  readonly stats: GoalControllerStats = emptyStats()
  /** 弹槽置位（`tracking.advanceGoal`）；注入方 `consumeReplan()` 取走。 */
  replanPending = false

  fenceActive(): boolean {
    return false
  }
  shielded(_player: Tank | null | undefined): boolean {
    return false
  }
  currentGoalDefend(): boolean {
    return false
  }
  inDefendPeriod(): boolean {
    return false
  }
  soloHuntActive(): boolean {
    return false
  }

  constructor(world: World, opts: GoalControllerOptions = {}) {
    this.world = world
    const ruleEnv = resolveRuleEnv()
    this.unlockEnabled = ruleEnv.unlock
    this.envDefHoldNow = ruleEnv.defHoldNow
    this.replanEvery = Math.max(1, opts.replanEvery ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.replanEvery)
    this.horizonTicks = Math.max(
      0,
      opts.horizonTicks ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.horizonTicks,
    )
    this.a1 = opts.a1 ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.a1
    // 缺省开（2026-12-11 hunt 配对实测：清场 68.8%→85.7%，invalid 归零；只影响 HUNT/ATTACK）。
    // `--no-relax-match` 为配对旧臂。
    this.relaxMatch = opts.huntRelaxMatch ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntRelaxMatch
    this.huntSafeStance = opts.huntSafeStance ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntSafeStance
    this.endgameFlank = opts.endgameFlank ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.endgameFlank
    this.safeEntry = opts.safeEntry ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.safeEntry
    this.huntFinishW = Math.max(0, opts.huntFinishW ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntFinishW)
    this.huntWoundW = Math.max(0, opts.huntWoundW ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntWoundW)
    this.leadReachCheck = opts.leadReachCheck ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.leadReachCheck
    this.defendStanceStick =
      opts.defendStanceStick ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.defendStanceStick
    this.defendStanceLock =
      opts.defendStanceLock ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.defendStanceLock
    this.goalRuntime = new GoalRuntime({
      defendTargetHold: opts.defendTargetHold ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.defendTargetHold,
    })
    this.huntFocusBias = Math.max(
      0,
      opts.huntFocusBias ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntFocusBias,
    )
    this.defendStanceWalk = Math.max(
      1,
      opts.defendStanceWalk ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.defendStanceWalk,
    )
    this.huntEscort = opts.huntEscort ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntEscort
    this.blockAim = opts.blockAim ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.blockAim
    this.faceWaitBreak = opts.faceWaitBreak ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.faceWaitBreak
    this.opfireHunt = opts.opfireHunt ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.opfireHunt
    // 缺省开（2026-12-11 限时击杀实测）：仅对单目标 HUNT 生效（见 chooseStance 的 soloHunt）。
    // `--no-near-stance` 为配对旧臂。
    this.huntNearStance = opts.huntNearStance ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntNearStance
    // A/B 臂，缺省关（见 `types.GoalControllerOptions.huntHoldAim`）。
    this.huntHoldAim = opts.huntHoldAim ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntHoldAim
    this.huntFaceWeight = Math.max(
      0,
      opts.huntFaceWeight ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntFaceWeight,
    )
    this.huntStanceMax = Math.max(
      0,
      opts.huntStanceMax ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntStanceMax,
    )
    this.huntStanceDist = Math.max(
      0,
      opts.huntStanceDist ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntStanceDist,
    )
    this.huntLocalCover = opts.huntLocalCover ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntLocalCover
    // 缺省开（2026-12-12 用户拍板，见 `types.GoalControllerOptions.huntSoloTune`）：
    // 单目标 hunt 实测 damage −5.5% / 受击 −7.5% / ≤1× +1.8pp，多目标按门控回落到旧行为。
    // `huntSoloTune:false` 为配对旧臂。
    this.huntSoloTune = opts.huntSoloTune ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntSoloTune
    this.baseRescue = opts.baseRescue ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.baseRescue
    // 缺省开（2026-12-12，见 `types.GoalControllerOptions.huntPixelAlign`）。
    this.huntPixelAlign = opts.huntPixelAlign ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntPixelAlign
    // 缺省**关**（2026-12-12 实测两档都崩：放宽到 140 拍时 hunt1 59.5%、收紧到 24 拍仍 93.2%）。
    // 「目标轨迹会经过我的列」≠「那时我打得到」，规则层的有解判据与之冲突。
    this.huntHoldCell = opts.huntHoldCell ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntHoldCell
    this.huntLaneGate = opts.huntLaneGate ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntLaneGate
    this.huntStanceLock = opts.huntStanceLock ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntStanceLock
    this.huntEvadeLowHp = opts.huntEvadeLowHp ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntEvadeLowHp
    // 缺省关（2026-12-12 实测四版全负：纯 ETA 87.4/87.9、加 keep 闸 83.7、加 sustain 85.1，
    // 基线 96.3%）。ETA 是「单发最早命中」瞬时量，目标一动就换最优格 ⇒ oscillation 16→68~76。
    // 保留实现作为诊断设施与 Stage 2 特征原型。
    this.huntStanceEta = opts.huntStanceEta ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntStanceEta
    this.huntStancePath = opts.huntStancePath ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntStancePath
    // 缺省开（2026-12-11 实测，见 `types.GoalControllerOptions.huntEvade`）：
    // hunt1 damage −15%（完成 −0.9pp）、终局 hunt damage −21%（完成不变、拍 −2.9%）。
    // `huntEvade:false` 为配对旧臂。
    this.huntEvade = opts.huntEvade ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntEvade
    this.huntEvadeClearance = Math.max(18, opts.huntEvadeClearance ?? EVADE_CLEARANCE_PX)
    this.huntEvadeMinTicks = Math.max(2, opts.huntEvadeMinTicks ?? EVADE_MIN_TICKS)
    // 缺省开（2026-12-12，见 `types.GoalControllerOptions.huntEvadeMuzzle`）。
    this.huntEvadeMuzzle = opts.huntEvadeMuzzle ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntEvadeMuzzle
    this.huntEvadeMuzzleReady = Math.max(0, opts.huntEvadeMuzzleReady ?? EVADE_MUZZLE_READY_TICKS)
    this.huntEvadeMuzzleCd = Math.max(0, opts.huntEvadeMuzzleCd ?? HUNT_MUZZLE_CD_DEFAULT)
    this.huntEvadeMuzzleMode =
      opts.huntEvadeMuzzleMode ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntEvadeMuzzleMode
    this.huntEvadeMuzzleToward =
      opts.huntEvadeMuzzleToward ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntEvadeMuzzleToward
    this.huntEvadeMuzzleMinDist = Math.max(
      0,
      opts.huntEvadeMuzzleMinDist ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntEvadeMuzzleMinDist,
    )
    this.huntEvadeMuzzleCells = Math.max(1, opts.huntEvadeMuzzleCells ?? EVADE_MUZZLE_CELLS)
    this.huntEvadeMuzzleHold = Math.max(1, opts.huntEvadeMuzzleHold ?? HUNT_MUZZLE_HOLD_TICKS)
    this.huntMultiCover = opts.huntMultiCover ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntMultiCover
    this.huntMultiCoverW = Math.max(0, opts.huntMultiCoverW ?? HUNT_MULTI_COVER_W)
    this.huntBaseAhead = opts.huntBaseAhead ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntBaseAhead
    this.huntBaseAheadTicks = Math.max(1, opts.huntBaseAheadTicks ?? HUNT_BASE_AHEAD_TICKS)
    this.huntBaseAheadLock =
      opts.huntBaseAheadLock ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntBaseAheadLock
    this.huntBaseAheadCells = Math.max(1, opts.huntBaseAheadCells ?? HUNT_BASE_THREAT_MAX_CELLS)
    this.huntStanceStick = opts.huntStanceStick ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntStanceStick
    this.huntFaceEta = opts.huntFaceEta ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntFaceEta
    this.huntTurnGate = opts.huntTurnGate ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntTurnGate
    this.huntNoLosStep = opts.huntNoLosStep ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntNoLosStep
    this.huntBaseFallback =
      opts.huntBaseFallback ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntBaseFallback
    this.huntBaseFallbackDist = Math.max(
      1,
      opts.huntBaseFallbackDist ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntBaseFallbackDist,
    )
    this.huntBaseFallbackMaxGoals = Math.max(
      1,
      opts.huntBaseFallbackMaxGoals ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntBaseFallbackMaxGoals,
    )
    this.huntBaseFallbackWideGoals = Math.max(
      this.huntBaseFallbackMaxGoals,
      opts.huntBaseFallbackWideGoals ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntBaseFallbackWideGoals,
    )
    this.huntBaseFallbackStrict =
      opts.huntBaseFallbackStrict ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntBaseFallbackStrict
    this.huntBaseFallbackRing = Math.max(
      0,
      opts.huntBaseFallbackRing ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntBaseFallbackRing,
    )
    this.huntBaseFallbackTrackedDist = Math.max(
      1,
      opts.huntBaseFallbackTrackedDist ??
        DEFAULT_GOAL_CONTROLLER_OPTIONS.huntBaseFallbackTrackedDist,
    )
    this.baseAlertOn = opts.baseAlert ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.baseAlert
    this.baseAlertStance = Math.max(1, opts.baseAlertStance ?? BASE_ALERT_STANCE)
    this.baseAlertTicks = Math.max(1, opts.baseAlertTicks ?? BASE_ALERT_TICKS)
    this.baseAlertDist = Math.max(1, opts.baseAlertDist ?? BASE_ALERT_DIST)
    this.huntSideSwitch = opts.huntSideSwitch ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntSideSwitch
    this.huntIceCommit = opts.huntIceCommit ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntIceCommit
    this.huntDangerRing = Math.max(
      0,
      opts.huntDangerRing ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntDangerRing,
    )
    this.huntDangerDist = Math.max(
      1,
      opts.huntDangerDist ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntDangerDist,
    )
    this.huntWalkStance = opts.huntWalkStance ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntWalkStance
    this.huntWalkCap = Math.max(1, opts.huntWalkCap ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntWalkCap)
    this.huntBlockBase = Math.max(
      0,
      opts.huntBlockBase ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntBlockBase,
    )
    this.huntIntercept = opts.huntIntercept ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntIntercept
    this.huntInterceptWait = Math.max(
      0,
      opts.huntInterceptWait ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntInterceptWait,
    )
    this.huntFireWorth = opts.huntFireWorth ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntFireWorth
    this.baseThreatLock = opts.baseThreatLock ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.baseThreatLock
    this.baseSeal = opts.baseSeal ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.baseSeal
    this.baseSealStance = opts.baseSealStance ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.baseSealStance
    this.baseSealCells = opts.baseSealCells ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.baseSealCells
    this.baseSealRing = opts.baseSealRing ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.baseSealRing
    this.baseFlatFace = opts.baseFlatFace ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.baseFlatFace
    // 缺省开（2026-12-11）：站位滞后 2 格 / 只在离目标 ≤8 格时生效。
    // 依据：defend1 全杀光 91.2→91.8%、基地被拆 6.4→5.8%；锚点 A 88.9→90.2%、9.0→8.2%；
    // hunt1 400 段逐字节不变。代价：damage +11%（defend1 15,792 vs 人类 15,526，仍在 1.5× 门内）。
    this.stanceHold = opts.stanceHold ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.stanceHold
    this.unblockStep = opts.unblockStep ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.unblockStep
    // 「等它进线」：HUNT 也允许 `crossWait`（敌人横穿我的射线时，站住等它进线再打）。
    this.huntWait = opts.huntWait ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntWait
    this.crossWaitMax = Math.max(1, opts.crossWaitMax ?? CROSS_WAIT_MAX_TICKS)
    // 缺省关（2026-12-11）：long-hunt damage −19% / 受击 −26% / 击杀 +0.1pp，
    // defend1 全杀光 +0.8pp / 基地被拆 6.4→5.8%；但 hunt1 清场率 −1.5pp ⇒ 不能全局开。
    // 环墙 <6 格时关掉（那时车身挡弹对基地有价值，全开会把 defend1 的基地被拆推到 6.9%）。
    this.muzzleGate = opts.muzzleGate ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.muzzleGate
    this.muzzleGateTicks = opts.muzzleGateTicks ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.muzzleGateTicks
    this.muzzleGateMinRing =
      opts.muzzleGateMinRing ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.muzzleGateMinRing
    this.muzzleGateAllowBaseLane =
      opts.muzzleGateAllowBaseLane ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.muzzleGateAllowBaseLane
    this.stanceHoldRange = opts.stanceHoldRange ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.stanceHoldRange
    this.baseSealNear = opts.baseSealNear ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.baseSealNear
    this.baseSealMaxRun = opts.baseSealMaxRun ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.baseSealMaxRun
    // 缺省关（2026-12-11 逐拍对齐：G1 kill-switch 触发 —— 开启时完成率不变、受击 −10% 的那一侧
    // 是**关掉**它；留 `--dodge` 作为配对臂 / 其它场景的保险）。
    this.dodge = opts.dodge ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.dodge
    this.dodgeShoot = opts.dodgeShoot ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.dodgeShoot
    this.shootMinScore = Math.max(0, opts.shootMinScore ?? BLIND_MIN_PROB)
    this.shootIdleClose = Math.max(
      0,
      opts.shootIdleClose ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootIdleClose,
    )
    this.shootCarve = opts.shootCarve ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootCarve
    this.shootSpray = opts.shootSpray ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootSpray
    this.shootSprayAim = opts.shootSprayAim ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootSprayAim
    this.shootSprayLead = Math.max(
      0,
      Math.floor(opts.shootSprayLead ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootSprayLead),
    )
    this.shootFireMaxCells = Math.max(
      0,
      opts.shootFireMaxCells ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootFireMaxCells,
    )
    this.shootFireTiming = opts.shootFireTiming ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootFireTiming
    this.shootFireStable = Math.max(
      0,
      Math.floor(opts.shootFireStable ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootFireStable),
    )
    this.shootFireGate = opts.shootFireGate ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootFireGate
    this.shootPreFireEntry =
      opts.shootPreFireEntry ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootPreFireEntry
    this.shootSprayNorthOnly =
      opts.shootSprayNorthOnly ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootSprayNorthOnly
    // 0 = 不设限（人类 19 格照样命中，距离门本身是错的口径）
    this.shootFireGateCells = Math.max(
      0,
      Math.floor(opts.shootFireGateCells ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootFireGateCells),
    )
    this.shootFireGateTicks = Math.max(
      0,
      Math.floor(opts.shootFireGateTicks ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootFireGateTicks),
    )
    this.shootIdleFace = opts.shootIdleFace ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootIdleFace
    this.shootSolutionOnly =
      opts.shootSolutionOnly ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootSolutionOnly
    this.shootSprayNear = Math.max(
      0,
      Math.floor(opts.shootSprayNear ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootSprayNear),
    )
    this.shootAimNearest = opts.shootAimNearest ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootAimNearest
    this.shootLoose = opts.shootLoose ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootLoose
    this.shootLooseCells = Math.max(
      1,
      opts.shootLooseCells ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootLooseCells,
    )
    this.shootAlignPx = opts.shootAlignPx ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootAlignPx
    this.shootRoutePredict =
      opts.shootRoutePredict ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootRoutePredict
    this.routeMaxFlight = Math.max(1, opts.routeMaxFlight ?? ROUTE_MAX_FLIGHT_TICKS)
    this.shootRouteFace = opts.shootRouteFace ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.shootRouteFace
    this.leadMinProb = Math.max(0, Math.min(1, opts.leadMinProb ?? LEAD_MIN_PROB))
    this.crossWait = opts.crossWait ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.crossWait
    // 缺省开（用户 2026-12-10 口径「pickup 路上顺手开火」）；`turnFire:false` 为配对旧臂。
    this.turnFire = opts.turnFire ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.turnFire
    this.turnFireMinProb = Math.max(0, Math.min(1, opts.turnFireMinProb ?? TURNFIRE_MIN_PROB))
    // 缺省「保持侧/背朝向满转向冷却再转回」（用户口径原文）；`true` = 打完即收的 A/B 臂。
    this.turnFireRelease = opts.turnFireRelease ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.turnFireRelease
    // 寻路成本组装/缓存全部归 nav/navigation（P3）；选项归一化保持原口径。
    this.navigation = new Navigation(opts)
    this.threatHold = opts.threatHold ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.threatHold
    this.threatStep = opts.threatStep ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.threatStep
    this.slackCombat = opts.slackCombat ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.slackCombat
    // 实测在 pickup 目录上零触发（能「隔砖打」的横向对齐太罕见，且不少遮挡是 forest
    // 而非 brick）⇒ 缺省关，留 `--breach-fire` A/B。
    this.breachFire = opts.breachFire ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.breachFire
    // 缺省关（A/B）：HUNT 远程松射击，见 `types.GoalControllerOptions.huntLoose`。
    this.huntLoose = opts.huntLoose ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntLoose
    // 缺省开（2026-12-11 hunt 配对实测：清场 45.5%→68.8%；只影响 GOAL_HUNT 分支）。
    // `--no-hunt-any` 为配对旧臂。
    this.huntAnyTarget = opts.huntAnyTarget ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntAnyTarget
    this.threatStepHunt = opts.threatStepHunt ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.threatStepHunt
    this.stopFire = opts.stopFire ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.stopFire
    // 缺省开（2026-12-11 实测：pickup-gap 命中 +12 / 受击 −9.6% / 面板 1745 不变）。
    this.holdFire = opts.holdFire ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.holdFire
    // 缺省开（2026-12-11：全类面板 1745→1760、`≤人类` 984→1007）。
    this.turnDefer = opts.turnDefer ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.turnDefer
    this.holdFireSafe = opts.holdFireSafe ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.holdFireSafe
    this.holdFireSlackExit =
      opts.holdFireSlackExit ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.holdFireSlackExit
    this.holdFireOpen = opts.holdFireOpen ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.holdFireOpen
    // 缺省开（2026-12-11：pickup 完成 547 不变、命中 +3%、受击 −21%、全类面板 1761 vs 1760）。
    // `fireStepToward` 的路线保护是它从「−27 面板」变成「持平」的关键。
    // 1.0 = 「敌人车体边缘刚好压到弹道」的几何极限（敌方 2 格宽、我方子弹 6px）。
    // 整局 185 局：0.75→1.0 **126→129 胜、拆 40→39**；再放宽 1.25/1.5 掉到 125/122
    // （斜向近失的空枪变多）。倒数 100 拍面板持平（HUNT 开火拍 31.5%→32.4%）。
    this.opfireLateral = Math.max(
      0.1,
      opts.opfireLateral ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.opfireLateral,
    )
    this.opfireMaxCells = Math.max(1, opts.opfireMaxCells ?? OPFIRE_MAX_CELLS)
    this.huntSpray = opts.huntSpray ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.huntSpray
    this.defendFarFallback =
      opts.defendFarFallback ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.defendFarFallback
    this.threatStepWindow = Math.max(0, opts.threatStepWindow ?? THREAT_STEP_WINDOW_TICKS)
    this.fireStep = opts.fireStep ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.fireStep
    // 缺省 true：只走「不倒退、不远离目标」的邻格（路线保护，配 `fireStep` 用）。
    this.fireStepToward = opts.fireStepToward ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.fireStepToward
    this.laneStep = opts.laneStep ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.laneStep
    this.laneWait = opts.laneWait ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.laneWait
    this.coverStop = opts.coverStop ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.coverStop
    this.routeClear = opts.routeClear ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.routeClear
    this.stallAbandonTicks = Math.max(
      0,
      opts.stallAbandonTicks ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.stallAbandonTicks,
    )
    this.fireAdvance = opts.fireAdvance ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.fireAdvance
    this.stanceSelector = new StanceSelector({
      world,
      envDefHoldNow: this.envDefHoldNow,
      goals: () => this.goals,
      goalIdx: () => this.goalIdx,
      goalCell: () => this.goalCell,
      trackedId: () => this.trackedId,
      baseAlertUntil: () => this.baseAlertUntil,
      fenceActive: () => this.fenceActive(),
      shielded: (p) => this.shielded(p),
      currentGoalDefend: () => this.currentGoalDefend(),
      inDefendPeriod: () => this.inDefendPeriod(),
      soloHuntActive: () => this.soloHuntActive(),
      stats: this.stats,
      opts: {
        huntSafeStance: this.huntSafeStance,
        endgameFlank: this.endgameFlank,
        safeEntry: this.safeEntry,
        defendStanceStick: this.defendStanceStick,
        defendStanceLock: this.defendStanceLock,
        defendStanceWalk: this.defendStanceWalk,
        defendFarFallback: this.defendFarFallback,
        huntNearStance: this.huntNearStance,
        huntFaceWeight: this.huntFaceWeight,
        huntStanceMax: this.huntStanceMax,
        huntStanceDist: this.huntStanceDist,
        huntHoldCell: this.huntHoldCell,
        huntStanceLock: this.huntStanceLock,
        huntStanceEta: this.huntStanceEta,
        huntStancePath: this.huntStancePath,
        huntMultiCover: this.huntMultiCover,
        huntMultiCoverW: this.huntMultiCoverW,
        huntBaseAhead: this.huntBaseAhead,
        huntBaseAheadTicks: this.huntBaseAheadTicks,
        huntBaseAheadCells: this.huntBaseAheadCells,
        huntStanceStick: this.huntStanceStick,
        huntBaseFallbackMaxGoals: this.huntBaseFallbackMaxGoals,
        baseAlertOn: this.baseAlertOn,
        baseAlertStance: this.baseAlertStance,
        huntSideSwitch: this.huntSideSwitch,
        huntWalkStance: this.huntWalkStance,
        huntWalkCap: this.huntWalkCap,
        huntBlockBase: this.huntBlockBase,
        huntIntercept: this.huntIntercept,
        huntInterceptWait: this.huntInterceptWait,
        baseSeal: this.baseSeal,
        baseSealStance: this.baseSealStance,
        baseSealCells: this.baseSealCells,
        baseFlatFace: this.baseFlatFace,
        stanceHold: this.stanceHold,
        stanceHoldRange: this.stanceHoldRange,
      },
    })
    this.survivalConfig = {
      baseSeal: this.baseSeal,
      baseSealCells: this.baseSealCells,
      baseSealRing: this.baseSealRing,
      baseSealNear: this.baseSealNear,
      baseSealMaxRun: this.baseSealMaxRun,
      huntEvade: this.huntEvade,
      huntEvadeLowHp: this.huntEvadeLowHp,
      huntEvadeClearance: this.huntEvadeClearance,
      huntEvadeMinTicks: this.huntEvadeMinTicks,
      huntEvadeMuzzle: this.huntEvadeMuzzle,
      huntEvadeMuzzleReady: this.huntEvadeMuzzleReady,
      huntEvadeMuzzleCd: this.huntEvadeMuzzleCd,
      huntEvadeMuzzleMode: this.huntEvadeMuzzleMode,
      huntEvadeMuzzleToward: this.huntEvadeMuzzleToward,
      huntEvadeMuzzleMinDist: this.huntEvadeMuzzleMinDist,
      huntEvadeMuzzleCells: this.huntEvadeMuzzleCells,
      huntEvadeMuzzleHold: this.huntEvadeMuzzleHold,
      huntIceCommit: this.huntIceCommit,
      dodge: this.dodge,
      dodgeShoot: this.dodgeShoot,
      baseFlatFace: this.baseFlatFace,
    }
    this.survivalCtx = {
      firing: false,
      opfireFired: false,
      turnFireDir: null,
      carveCell: null,
      goalCell: null,
      stanceCell: null,
      goalType: GOAL_NONE,
      goalTargetKind: 1,
      standingAtGoal: false,
      baseFallbackActive: false,
      fenceActive: false,
      config: this.survivalConfig,
      state: this.survivalState,
    }
  }

  // 兼容访问器（tracking io / 既有测试）：状态实体在 StanceSelector.state。
  get stanceTick(): number {
    return this.stanceSelector.state.stanceTick
  }
  set stanceTick(v: number) {
    this.stanceSelector.state.stanceTick = v
  }
  get stanceCell(): Cell | null {
    return this.stanceSelector.state.stanceCell
  }
  set stanceCell(v: Cell | null) {
    this.stanceSelector.state.stanceCell = v
  }
  get stanceFace(): number {
    return this.stanceSelector.state.stanceFace
  }
  set stanceFace(v: number) {
    this.stanceSelector.state.stanceFace = v
  }
  get stanceEnemyCol(): number {
    return this.stanceSelector.state.stanceEnemyCol
  }
  set stanceEnemyCol(v: number) {
    this.stanceSelector.state.stanceEnemyCol = v
  }
  get stanceEnemyRow(): number {
    return this.stanceSelector.state.stanceEnemyRow
  }
  set stanceEnemyRow(v: number) {
    this.stanceSelector.state.stanceEnemyRow = v
  }
  get stanceEnemyDir(): Direction {
    return this.stanceSelector.state.stanceEnemyDir
  }
  set stanceEnemyDir(v: Direction) {
    this.stanceSelector.state.stanceEnemyDir = v
  }
  get stanceLockEnemy(): number {
    return this.stanceSelector.state.stanceLockEnemy
  }
  set stanceLockEnemy(v: number) {
    this.stanceSelector.state.stanceLockEnemy = v
  }
  get stanceLockUntil(): number {
    return this.stanceSelector.state.stanceLockUntil
  }
  set stanceLockUntil(v: number) {
    this.stanceSelector.state.stanceLockUntil = v
  }
}
