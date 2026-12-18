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
import { BASE_POS, CELL, GRID, POWERUP_TIMEOUT_MS, TICK_MS, type Direction } from '../../constants'
import { basePressure, duelAdvantage } from './goal-shoot'
import type { InputLike } from '../../game/Input'
import type { World } from '../../game/World'
import type { Tank } from '../../types'
import { findPath, type Cell } from '../../utils/pathfind'
import { DIR_VECTORS } from '../../utils/direction'
import { dodgeL0 } from './dodge-l0'
import { matchKeyOf } from './goal-set'
import { isPassable } from '../../utils/grid-search'
import { turnWillCommit } from '../../utils/turn-gate'
import {
  AIM_DIRS,
  AIM_HORIZON_TICKS,
  COVER_MAX_STEPS,
  AIM_PREDICT_MAX_TICKS,
  BLIND_MIN_PROB,
  CROSS_WAIT_MAX_TICKS,
  FACE_WAIT_BREAK_TICKS,
  FROZEN_SAFE_PX,
  HOLD_FIRE_MAX_TICKS,
  HOLD_FIRE_MIN_PATH_CELLS,
  LANE_STEP_CELLS,
  LANE_STEP_COOLDOWN_TICKS,
  ENDGAME_ENEMIES,
  LANE_TIMING_PENALTY,
  ROUTE_CLEAR_BONUS,
  ROUTE_CLEAR_CELLS,
  LANE_WAIT_CELLS,
  LANE_WAIT_CD_MAX,
  LANE_WAIT_MAX_TICKS,
  HUNT_LANE_GATE_CELLS,
  HUNT_LANE_GATE_MAX,
  HUNT_LANE_GATE_READY,
  HUNT_STANCE_LOCK_TICKS,
  HUNT_MUZZLE_HOLD_TICKS,
  HUNT_MUZZLE_CD_DEFAULT,
  HUNT_MULTI_COVER_W,
  HUNT_MULTI_COVER_MAX_CELLS,
  HUNT_MULTI_COVER_REFRESH,
  HUNT_BASE_THREAT_MAX_CELLS,
  HUNT_BASE_AHEAD_TICKS,
  HUNT_ICE_COMMIT_TICKS,
  HUNT_ICE_COMMIT_MIN_VEL,
  LEAD_MIN_PROB,
  N,
  OPPOSITE,
  BRICK_ROUTE_COST,
  OPFIRE_LATERAL_CELLS,
  OPFIRE_MAX_CELLS,
  TURNFIRE_LATERAL_CELLS,
  ROUTE_MAX_FLIGHT_TICKS,
  ROUTE_PREDICT_STEPS,
  ROUTE_SHOT_PROB,
  SHOOT_NEXT_LEAD_KEEP,
  SHOOT_NEXT_LEAD_TAKE,
  SHOOT_TURN_ADVANTAGE,
  STANCE_HOLD_NEAR,
  ALIGN_MAX_TICKS,
  ROUTE_TICKS_PER_CELL,
  SLACK_COMBAT_TICKS,
  STANCE_REFRESH_TICKS,
  STOP_FIRE_MAX_RUN,
  TANK_BODY_PENALTY,
  BASE_ALERT_TICKS,
  BASE_ALERT_DIST,
  BASE_ALERT_STANCE,
  DEFEND_FAR_WALK,
  TURN_HOLD_TICKS,
  TURNFIRE_COOLDOWN_TICKS,
  TURNFIRE_HOLD_TICKS,
  TURNFIRE_MIN_PATH_CELLS,
  TURNFIRE_MIN_PROB,
} from './tuning'
import {
  baseInLine,
  baseOrRingInLine,
  centerCell,
  frontIsBrick,
  isBrick,
  isShielded,
  ownBaseBlocked,
  tankLaneCoversCell,
  overlappingTank,
  pixelStepBlocked,
  snappedOverlapTank,
  snappedStepOverlapTank,
  stepStatus,
  tankBlockingStep,
  tankCell,
} from './grid'
import {
  enemyFacing,
  fireReady,
  hasShotSolution,
  hitAfterSpawnInvuln,
  hitFaceScore,
  interceptTickAt,
  interceptTickEngine,
  pickStance,
  pickStanceEta,
  shotSolution,
  TURN_MUZZLE_GATE_TICKS,
  walkDistField,
} from './aim'
import { chooseAim } from './pathing'
import {
  pickStanceByPath,
  predictEnemyPath,
  southLaneInterceptCell,
  type PathPoint,
} from './predict'
import { acuteSealTarget, laneAhead, ringBricksLeft, sealPlate, sealsLane } from './seal'
import { cellShootsBase as cellShootsBaseAt } from './base-threat'
import {
  bottomRowLaneThreat,
  edgeGateOpen,
  edgeInterceptThreat,
  isDefendThreat,
  southLanePriorityThreat,
  SOUTH_CHASE_MIN_DIST,
} from './defend-threat'
import { bottomRowInterceptCell, defendCell, defendStanceCell } from './goal-defend'
import { dBaseOf } from './goal-geom'

import {
  anyEnemySeesCell,
  anyEnemySeesPlayer,
  footprintCells,
  buildCoverBonus,
  buildThreatCosts,
  COVER_ROUTE_BONUS_COOLING,
  enemyLaneCovers,
  imminentMuzzleLane,
  inEnemyLane,
  threatAt,
  stepWouldBeHit,
  cellWouldBeHit,
  THREAT_BULLET_PENALTY,
  THREAT_LANE_MAX_CELLS,
  THREAT_LANE_PENALTY,
  THREAT_STEP_LANE_CELLS,
  THREAT_STEP_MAX_HOLDS,
  THREAT_STEP_WINDOW_TICKS,
  EVADE_CLEARANCE_PX,
  EVADE_MIN_TICKS,
  EVADE_MUZZLE_READY_TICKS,
  EVADE_MUZZLE_CELLS,
  evadeDir,
  readyMuzzleDir,
} from './threat'
import { buildFireBonus } from './fire-route'
import { carvePlan, slideAlongWall } from './motion'
import { blindShotScore, leadProbability, looseShotDir, muzzleOf, shootClassAt } from './lead'
import { predictRoute, routePosAt, type RoutePoint } from '../route-predict'
import { advanceGoal, checkHit, completeGoal, reanchor, resolveGoal } from './tracking'
import {
  CANONICAL_ORDER,
  GOAL_ATTACK,
  GOAL_CARVE,
  GOAL_DEFEND,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_NONE,
  GOAL_PICKUP,
  GOAL_SHOOT,
  emptyStats,
  type GoalControllerOptions,
  type GoalControllerStats,
  type GoalTokenLike,
} from './types'

export type { GoalControllerOptions, GoalControllerStats, GoalTokenLike }

function rankOf(type: number): number {
  const i = CANONICAL_ORDER.indexOf(type)
  return i < 0 ? CANONICAL_ORDER.length : i
}

export class GoalController implements InputLike {
  /** 只读世界引用（AGENTS §2.1：执行器不改 World）；`motion.ts` 通过 `MotionIO` 读它。 */
  readonly world: World
  private readonly replanEvery: number
  private readonly horizonTicks: number
  readonly a1: boolean
  /** HUNT 宽松匹配（A/B，缺省关）：见 `types.GoalControllerOptions.huntRelaxMatch`。 */
  readonly relaxMatch: boolean
  /** HUNT 站位避暴露（A/B，缺省关）：见 `types.GoalControllerOptions.huntSafeStance`。 */
  private readonly huntSafeStance: boolean
  /** 终局侧翼优先（缺省 true，2026-12-18 g35 录像）：见 `GoalControllerOptions.endgameFlank`。 */
  private readonly endgameFlank: boolean
  /** 安全切入检查（缺省 true）：见 `GoalControllerOptions.safeEntry`。 */
  private readonly safeEntry: boolean
  /** 安全切入门连续停拍数（上限后放行，避免被打死也走不动）。 */
  private safeEntryHoldRun = 0
  /** HUNT 补刀优先权重（A/B，0 = 关）。 */
  private readonly huntFinishW: number
  /** 残血收口（≤2 发即死加权，A/B，0 = 关）：见 `types.GoalControllerOptions.huntWoundW`。 */
  private readonly huntWoundW: number
  /** 严格模型无解时的引擎 AABB 兜底枪（A/B，缺省关）。 */
  private readonly fireBox: boolean
  /** 提前量预测位置的可站立校验（缺省开，A/B 用 `leadReachCheck`）。 */
  private readonly leadReachCheck: boolean
  /** DEFEND 段专用站位粘滞 / 时间锁（A/B，缺省关）：见 `types.GoalControllerOptions`。 */
  private readonly defendStanceStick: boolean
  private readonly defendStanceLock: boolean
  /** DEFEND 段执行目标锁定（A/B，缺省关）。 */
  private readonly defendTargetHold: boolean
  /** 同目标射击偏置（A/B，0 = 关）。 */
  private readonly huntFocusBias: number
  /** DEFEND 守位半径（格，缺省 4）。 */
  private readonly defendStanceWalk: number
  /** HUNT 平行伴行（A/B，缺省关）：见 `types.GoalControllerOptions.huntEscort`。 */
  private readonly huntEscort: boolean
  /** 挡路敌车有射击解时不盲目顶射（A/B，缺省关）：见 `types.GoalControllerOptions.blockAim`。 */
  private readonly blockAim: boolean
  /** 「等更好面」无进展上限（A/B，缺省关）：见 `types.GoalControllerOptions.faceWaitBreak`。 */
  private readonly faceWaitBreak: boolean
  /** HUNT 顺路开火（缺省开，2026-12-13）：见 `types.GoalControllerOptions.opfireHunt`。 */
  private readonly opfireHunt: boolean
  /** 顺路开火的纵向距离上限（格，`opfireMaxCells`）。 */
  private readonly opfireMaxCells: number
  /** HUNT 压走廊（A/B，缺省关）。 */
  private readonly huntSpray: boolean
  /** DEFEND 远距封弹道回退（A/B，缺省关）。 */
  private readonly defendFarFallback: boolean
  /** HUNT 近开火位（A/B，缺省关）：见 `types.GoalControllerOptions.huntNearStance`。 */
  private readonly huntNearStance: boolean
  /** HUNT 冷却期「已对准就站定等这一枪」（A/B 臂，缺省 false）。 */
  private readonly huntHoldAim: boolean
  /** HUNT 站位评分里命中面每级的分值（缺省 100 = 命中面绝对优先）。 */
  private readonly huntFaceWeight: number
  /** HUNT 站位候选距离上限（0 = 旧行为 5/4）。 */
  private readonly huntStanceMax: number
  /** HUNT 站位评分里每格距离的扣分（缺省 1）。 */
  private readonly huntStanceDist: number
  /** HUNT「火线覆盖」局部搜索（A/B 臂，缺省 false）。 */
  private readonly huntLocalCover: boolean
  /** HUNT 单目标自动档（A/B 臂，缺省 false）：见 `types.GoalControllerOptions.huntSoloTune`。 */
  private readonly huntSoloTune: boolean
  /** 基地急救（A/B 臂，缺省 false）。 */
  private readonly baseRescue: boolean
  private baseRescueCd = 0
  /** HUNT 像素对齐（缺省 true）。 */
  private readonly huntPixelAlign: boolean
  /** HUNT「原地守线」候选（缺省 true）。 */
  private readonly huntHoldCell: boolean
  /** 残血保命优先（A/B，缺省 false）：闪避可覆盖开火。 */
  private readonly huntEvadeLowHp: boolean
  /** HUNT 走位 ETA 评分（A/B，缺省 false）：见 `types.GoalControllerOptions.huntStanceEta`。 */
  private readonly huntStanceEta: boolean
  /** HUNT 走位「预测轨迹 + 最早命中」（A/B，缺省 false）。 */
  private readonly huntStancePath: boolean
  /** 预测轨迹缓存（每 `PATH_CACHE_TICKS` 拍重建一次）：见 `pickStanceByPath` 的 `path` 参数。 */
  private pathCache: PathPoint[] | null = null
  private pathCacheFrame = -999
  private pathCacheEnemy = -1
  /** 南下直射威胁的拦截格缓存（每 24 拍按最新位置/速度重算一次）。 */
  private southInterceptFrame = -999
  private southInterceptEnemy = -1
  private southInterceptCell: Cell | null = null
  /** 连续「无射击解」的拍数（`tryDirectFire` 里 blockedShots 增长时累加）。 */
  private noSolRun = 0
  /** HUNT 进线时机门（A/B，缺省 false）：见 `types.GoalControllerOptions.huntLaneGate`。 */
  private readonly huntLaneGate: boolean
  /** 进线时机门连续停的拍数（上限 `HUNT_LANE_GATE_MAX`）。 */
  private huntLaneHoldRun = 0
  /** HUNT 站位时间锁（A/B，缺省 false）：见 `types.GoalControllerOptions.huntStanceLock`。 */
  private readonly huntStanceLock: boolean
  /** 时间锁到期拍（`world.frame` 口径）与锁住的目标 id。 */
  private stanceLockUntil = -1
  private stanceLockEnemy = -1
  /** 连续对齐微移的拍数（上限 `ALIGN_MAX_TICKS`，防贴墙后无限顶）。 */
  private alignRun = 0
  /** 本帧「只有一辆 HUNT 目标」的缓存（-1 = 未算）。 */
  private soloHuntFrame = -1
  private soloHuntCached = false
  /** HUNT 横扫脱离弹道（缺省开；`huntEvade:false` 为配对旧臂）：见 `types.GoalControllerOptions.huntEvade`。 */
  private readonly huntEvade: boolean
  /** 横扫的安全横向净空（px，剂量扫描用）。 */
  private readonly huntEvadeClearance: number
  /** 枪口预判（A/B，缺省关）：见 `types.GoalControllerOptions.huntEvadeMuzzle`。 */
  private readonly huntEvadeMuzzle: boolean
  /** 枪口预判的就绪窗口（拍）与复躲冷却（拍）。 */
  private readonly huntEvadeMuzzleReady: number
  private readonly huntEvadeMuzzleCd: number
  private readonly huntEvadeMuzzleMode: 'any' | 'along' | 'stand'
  /** 躲弹方向偏好「更靠近站位格」（A/B，缺省 false）。 */
  private readonly huntEvadeMuzzleToward: boolean
  /** 枪口预判的最小距离（格，0 = 不设下限）：贴脸不躲，先打完这一枪。 */
  private readonly huntEvadeMuzzleMinDist: number
  /** 枪口预判的最大距离（格，缺省 `EVADE_MUZZLE_CELLS`=8）。 */
  private readonly huntEvadeMuzzleCells: number
  /** 枪口预判躲弹后握住方向的拍数（缺省 `HUNT_MUZZLE_HOLD_TICKS`=4）。 */
  private readonly huntEvadeMuzzleHold: number
  /** 多目标火线覆盖（A/B，缺省 false）：见 `types.GoalControllerOptions.huntMultiCover`。 */
  private readonly huntMultiCover: boolean
  private readonly huntMultiCoverW: number
  /** 开火目标按「残血一发死 / 正在打基地」加权（A/B，缺省 false）。 */
  private readonly huntFireWorth: boolean
  /** `tryDirectFire` 用炮口口径算拦截解（A/B，缺省 false）。 */
  private readonly muzzleAim: boolean
  /** `tryDirectFire` 命中判定按弹丸矩形（A/B，缺省 false；见 `interceptTickAt` 的 `box`）。 */
  private readonly aimBox: boolean
  /** 基地威胁目标锁定（A/B，缺省 false）：tracked 是基地威胁时只打它。 */
  private readonly baseThreatLock: boolean
  /** 覆盖目标缓存（每 `HUNT_MULTI_COVER_REFRESH` 拍重建一次，避免每拍扫全场）。 */
  private coverTargets: { tank: Tank; weight: number }[] = []
  private coverFrame = -999999
  /** 站位用的「基地威胁」目标（只换站位目标，不改 trackedId / goals 顺序）。 */
  private baseThreat: Tank | null = null
  private baseThreatFrame = -999999
  /** 基地前瞻威胁（`huntBaseAhead`，A/B 缺省关）：预测前进方向会架到基地射界的敌车。 */
  private readonly huntBaseAhead: boolean
  private readonly huntBaseAheadTicks: number
  private readonly huntBaseAheadLock: boolean
  private readonly huntBaseAheadCells: number
  private baseAheadTank: Tank | null = null
  private baseAheadFrame = -999999
  /** 站位粘滞（`huntStanceStick`）：上一拍站位仍能打中同一目标就不重选。 */
  private readonly huntStanceStick: boolean
  /** 命中面 ETA 闸（`huntFaceEta`）：为「更好的命中面」走位的耗时必须不晚于现在这一枪的命中拍。 */
  private readonly huntFaceEta: boolean
  /** HUNT 开火前的转向提交检查（`huntTurnGate`）：转向会被引擎拒绝时不发这一枪。 */
  private readonly huntTurnGate: boolean
  /** 贴脸无射界侧移（`huntNoLosStep`）：近家威胁连续无解时，找相邻一格有射界就挪。 */
  private readonly huntNoLosStep: boolean
  /** 基地威胁兜底（`huntBaseFallback`）：无目标/目标远离基地时，把能直射基地的车插成 HUNT。 */
  private readonly huntBaseFallback: boolean
  private readonly huntBaseFallbackDist: number
  private readonly huntBaseFallbackMaxGoals: number
  private readonly huntBaseFallbackWideGoals: number
  private readonly huntBaseFallbackStrict: boolean
  private readonly huntBaseFallbackRing: number
  private readonly huntBaseFallbackTrackedDist: number
  private baseFallbackAt = -999999
  /** 基地挨打⇒回防窗口（见 `BASE_ALERT_TICKS`）。`baseHpSeen` = 上一拍看到的血量。 */
  private readonly baseAlertOn: boolean
  private readonly baseAlertStance: number
  private readonly baseAlertTicks: number
  private readonly baseAlertDist: number
  private baseAlertUntil = -1
  private baseHpSeen = -1
  /** 绕基地换侧（`huntSideSwitch`）：威胁在基地另一侧时，先到威胁同侧的上方布位。 */
  private readonly huntSideSwitch: boolean
  private sideSwitchCell: Cell | null = null
  /** 冰面横向提交（`huntIceCommit`）：提交后按同一方向连按，直到轴翻转或到时。 */
  private readonly huntIceCommit: boolean
  private iceCommitDir: Direction | null = null
  private iceCommitUntil = -1
  /** 危险门控：环墙剩余砖数 ≤ 该值 且 目标离基地 ≤ `huntDangerDist` 才启用上面两个修复。 */
  private readonly huntDangerRing: number
  private readonly huntDangerDist: number
  /** 站位可达性（`huntWalkStance`）：候选距离用可走 BFS 步数，绕不过去的格软拒绝。 */
  private readonly huntWalkStance: boolean
  private readonly huntWalkCap: number
  /** 拦在敌人和基地之间的站位加分（`aim.pickStance` 的 `blockBase`；0 = 关）。 */
  private readonly huntBlockBase: number
  /** 拦截站位（`huntIntercept`）：走到敌人未来位置附近等它进线，而不是追它当前所在环。 */
  private readonly huntIntercept: boolean
  private readonly huntInterceptWait: number
  /** 基地裸奔时用车身封弹道（defend1，缺省关）。 */
  private readonly baseSeal: boolean
  private readonly baseSealStance: boolean
  private readonly baseSealCells: number
  private readonly baseSealRing: number
  private readonly baseFlatFace: number
  private readonly stanceHold: number
  private readonly unblockStep: boolean
  private readonly huntWait: boolean
  /** 「横穿时机」等待上限（拍；缺省 `CROSS_WAIT_MAX_TICKS`）。 */
  private readonly crossWaitMax: number
  private readonly muzzleGate: boolean
  private readonly muzzleGateTicks: number
  private readonly muzzleGateMinRing: number
  private readonly muzzleGateAllowBaseLane: boolean
  private readonly stanceHoldRange: number
  private readonly baseSealNear: number
  private readonly baseSealMaxRun: number
  /** 枪口预判的下次可用拍（`world.frame` 口径）。 */
  private muzzleEvadeAt = -1
  /** 横扫要求的最小剩余到达拍数（早反应 vs 省时间，剂量扫描用）。 */
  private readonly huntEvadeMinTicks: number
  /** 无进展等待计数（faceWaitBreak 用）。 */
  private faceWaitRun = 0
  private faceWaitX = 0
  private faceWaitY = 0
  /** 最近一发是否为提前量射击（`lead.ts` 概率模型放行的）；命中后计入 `stats.leadHits`。 */
  leadPending = false
  private readonly dodge: boolean
  private readonly dodgeShoot: boolean
  /** SHOOT 空放枪门：无精确解时 `blindShotScore` 低于它就不开火（0 = 关，保持旧行为）。 */
  private readonly shootMinScore: number
  /** SHOOT 空转 N 拍后靠拢（0 = 关）。 */
  private readonly shootIdleClose: number
  private readonly shootCarve: boolean
  private readonly shootSpray: boolean
  private readonly shootSprayAim: boolean
  private readonly shootSprayLead: number
  private readonly shootFireMaxCells: number
  private readonly shootFireTiming: boolean
  private readonly shootFireStable: number
  private readonly shootFireGate: boolean
  private readonly shootPreFireEntry: boolean
  private readonly shootSprayNorthOnly: boolean
  private readonly shootFireGateCells: number
  private readonly shootFireGateTicks: number
  /** 每辆敌车最近一次转向拍（`shootFireStable` 用；键 = tank.id）。 */
  private readonly enemyDirSince = new Map<number, { dir: Direction; since: number }>()
  private readonly shootIdleFace: boolean
  private readonly shootSolutionOnly: boolean
  private readonly shootSprayNear: number
  private readonly shootAimNearest: boolean
  private readonly shootLoose: boolean
  private readonly shootLooseCells: number
  private readonly shootAlignPx: boolean
  private readonly shootRoutePredict: boolean
  private readonly routeMaxFlight: number
  private readonly shootRouteFace: boolean
  /** 敌方路线缓存：id → { 所在格, 目标点, 路径 }（纯派生，格/目标一变就重算）。 */
  private readonly routeCache = new Map<
    number,
    { cell: number; tx: number; ty: number; path: RoutePoint[] }
  >()
  /** `interceptTickAt` 的合成目标（复用对象，避免每拍分配）。 */
  private ghost: Tank | null = null
  /** 连续空转拍数。 */
  private shootIdleRun = 0
  /** 长提前量放行门（`leadProbability` 下限）。 */
  private readonly leadMinProb: number
  /** 横穿时机模型：预测敌人穿过当前射线，提前持火到交会拍再开。 */
  private readonly crossWait: boolean
  /** 转向开火（用户 2026-12-10）：侧/背面值得打时转头开枪，冷却后转回原路。 */
  private readonly turnFire: boolean
  private readonly turnFireMinProb: number

  /** 正在保持的侧/背朝向；`null` = 未在转头。 */
  private turnFireDir: Direction | null = null
  private turnFireTicks = 0
  private turnFireCooldown = 0
  /** 本次转头是否已经开出那一发（「打完整发就收」用）。 */
  private turnFireFired = false
  /** true = 打完整发立刻回原路径方向（引擎在冷却内自动 halt）；false = 保持到冷却满。 */
  private readonly turnFireRelease: boolean
  /** 威胁感知 A*（threat.ts）：把「会和敌弹/枪口同时到」的格子加价绕行。 */
  private readonly threatAvoid: boolean
  /** 火线格罚强度 / 投影长度（缺省 = `tuning` 常量；A/B 扫描用）。 */
  private readonly threatLanePenalty: number
  private readonly threatLaneCells: number
  private threatCache: Float64Array | null = null
  private threatFrame = -1
  /** 选路偏向交火（fire-route.ts）：每格「站这儿能顺路打」的收益图。 */
  private readonly fireRoute: boolean
  private bonusCache: Float64Array | null = null
  /** 路线层掩体（threat.ts 的 `buildCoverBonus`，R13）：每格「敌人看不见」的收益图。 */
  private readonly coverRoute: boolean
  /** 冷却中的掩体折扣（剂量扫描用；就绪时减半）。 */
  private readonly coverRouteBonus: number
  private coverCache: Float64Array | null = null
  /**
   * 「结合道具倒计时」（用户 2026-12-10）：道具不是马上消失时，就不必急急忙忙赶路 ——
   * 允许用更战斗化的节奏（转向开火放宽、站定射击）来换命中；快消失时照旧抢时间。
   */
  private readonly slackCombat: boolean
  /** 隔砖开火：射线上先撞砖、砖后有敌人 ⇒ 崩砖开线（人类顺路拆墙）。 */
  private readonly breachFire: boolean
  /** HUNT 远程松射击（A/B，缺省关）：见 `types.GoalControllerOptions.huntLoose`。 */
  private readonly huntLoose: boolean
  /** HUNT 「见到谁好打就打谁」（A/B，缺省关）：见 `types.GoalControllerOptions.huntAnyTarget`。 */
  private readonly huntAnyTarget: boolean
  /** HUNT 也走提前规避一步（A/B，缺省关）：见 `types.GoalControllerOptions.threatStepHunt`。 */
  private readonly threatStepHunt: boolean
  /** 动态威胁门：目的地格与敌弹时间对齐就停一拍（默认关，A/B 用）。 */
  private readonly threatHold: boolean
  private stepHoldRun = 0
  private lastPx = -1
  private lastPy = -1
  /** 连续「有移动请求但像素未动」的拍数（重叠锁死检测）。 */
  private motionStall = 0
  /**
   * 提前规避（默认开）：下一步落点若与敌弹时间对齐 ⇒ **换一步走**（选仍朝目标、
   * 且落点安全的可行方向），而不是停住或撞上去。用户口径 2026-12-10。
   */
  private readonly threatStep: boolean
  /**
   * 站定射击（A/B 臂，缺省关）：就绪 + 朝向射线可打时停一拍开火 —— 复刻人类
   * 「约 30% 时间站着打、静止时瞄准弹 4.0/千拍」的节奏。连续停有上限。
   */
  private readonly stopFire: boolean
  private stopRun = 0
  /**
   * 交火站定（A/B 臂，缺省关）：正前方射线上有敌人时停 ≤`HOLD_FIRE_MAX_TICKS` 拍打完。
   * 与 `stopFire` 的区别是**跨拍状态**（1 拍 vs 32 拍），复刻人类 `aim_stand` 段。
   */
  private readonly holdFire: boolean
  private holdFireRun = 0
  /**
   * 转向预判（缺省开，`false` = 配对旧臂）：引擎拒绝换向时会把 `moving` 清零 ⇒ 整拍原地。
   * 这里在发方向前先看 `turnCooldownMs`，还没过就继续沿**已提交**方向走一拍，
   * 别把这一拍送给 halt（`blocked` 归因里 `turn` 一项执行器 8.6‰ vs 人类 2.3‰）。
   */
  private readonly turnDefer: boolean
  /**
   * 交火站定的安全闸（A/B 臂，缺省关）：站定位置若已被敌弹/敌方枪口覆盖就不站，
   * 站定中变危险也立刻退出。用户 2026-12-11「减少受击（提前预判敌人炮弹和火线）」。
   */
  private readonly holdFireSafe: boolean
  /** 站定期间道具余量不足就退出（恢复拾取成功率；同样是退出条件，不是触发限制）。 */
  private readonly holdFireSlackExit: boolean
  /**
   * 交火站定「只留不朝基地 + 还在冷却」档（A/B 臂，缺省关）：放开横向/距离/射线、
   * 路径闸、倒计时闸与 20 拍上限。用户 2026-12-11 口径原样，用于验证安全闸能否兜住。
   */
  private readonly holdFireOpen: boolean
  /**
   * 选位开火（缺省开）：当前朝向打不到、但相邻一格能打到时就先走那一格
   * （不停车）。人类在 pickup 路上就是这么做的 —— 挪到能打的位置，而不是站着等。
   */
  private readonly fireStep: boolean
  private readonly fireStepToward: boolean
  /** 一步横向脱离火线（缺省关，A/B 用）。 */
  private readonly laneStep: boolean
  private laneStepCd = 0
  /** 进火线前等安全窗口（缺省关，A/B 用）。 */
  private readonly laneWait: boolean
  private laneWaitRun = 0
  /** 掩体停顿（缺省关，A/B 用，R13）：站定前先走一步到「没有敌车看见」的邻格。 */
  private readonly coverStop: boolean
  /** 定时火线定价（缺省关，A/B 用）。 */
  private readonly laneTiming: boolean
  /** 清路优先（缺省关，A/B 用）。 */
  private readonly routeClear: boolean
  /** 路线避开敌车车体（缺省关，A/B 用）：见 `types.GoalControllerOptions.avoidTankBody`。 */
  private readonly avoidTankBody: boolean
  /** HUNT 停滞放弃拍数（0 = 关）：见 `types.GoalControllerOptions.stallAbandonTicks`。 */
  private readonly stallAbandonTicks: number
  /** 沿火线推进（A/B，缺省关）：见 `types.GoalControllerOptions.fireAdvance`。 */
  private readonly fireAdvance: boolean
  /** 停滞看门狗状态（帧 / 命中数 / 上次所在格）。 */
  private stallFrame = -1
  private stallHits = 0
  private stallCell: Cell | null = null
  /** A* 车体代价图（按帧缓存；`avoidTankBody` 关时保持 null）。 */
  private bodyCache: Float64Array | null = null
  private bodyFrame = -1
  private mergedCache: Float64Array | null = null
  /** 顺路开火的横向容差（格）。 */
  private readonly opfireLateral: number
  /** 提前规避的敌弹时间窗口（拍）。 */
  private readonly threatStepWindow: number

  goals: GoalTokenLike[] = []
  goalIdx = 0
  private ticksLeft = 0
  goalCell: Cell | null = null

  path: Direction[] = []
  /** 重规划倒计时（拍）。`motion.ts` 会把它清零（贴墙/滑墙后旧路径不可信）。 */
  replanTimer = 0
  lastCell: Cell | null = null
  /** 目标序号（换目标就 +1）与「这份路径是为谁算的」——没有这两项就会周期性重算，
   *  而 A* 的等价路径 tie-break 每次可能给出相反的首步 ⇒ 原地来回抖（实测 3000 拍）。 */
  goalSeq = 0
  private plannedGoalSeq = -1
  private plannedRevision = -1
  /** 进展看门狗：每 `WATCHDOG_TICKS` 拍比一次格子；没动就判卡死（振荡也能抓到）。 */
  private watchCell: Cell | null = null
  private watchTick = 0
  private watchCarves = 0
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
  /** HUNT 站位缓存：敌人格/朝向不变时复用，避免每拍重算。 */
  stanceTick = 0
  stanceCell: Cell | null = null
  stanceFace = 0
  stanceEnemyCol = -1
  stanceEnemyRow = -1
  stanceEnemyDir: Direction = 'up'
  /** 上一拍「原地守位」返回的格：出现其它更紧急基地威胁时清掉该格的 stance 缓存。 */
  private holdStanceCell: Cell | null = null

  private moveDir: Direction | null = null
  /** 诊断：本拍 moveDir 的写入者（drive/dodge/align/seal/step），trace 用。 */
  moveSrc = ''

  /** 本拍是否开火。`motion.ts` 会置 true。 */
  firing = false
  /**
   * 本拍的开火是不是「顺路打」造成的（`opportunisticFire`）。
   * 躲弹层（`applyEvade`）旧口径是「已决定开火就让路」，那个假设只对「有拦截解的定点射击」成立；
   * 顺路开火不改向、不停步，没有理由为它放弃躲弹（2026-12-13 整局面板：HUNT 顺路开火
   * 阵亡 226→239 就来自这里）。
   */
  private opfireFired = false

  /** 方向保持闸：同一方向至少 `TURN_HOLD_TICKS` 拍（见 `setMove`）。 */
  private heldDir: Direction | null = null
  private heldTicks = 0

  private stuck = 0
  private depth = 0
  private dirty = true

  readonly stats: GoalControllerStats = emptyStats()
  /** 弹槽置位（`tracking.advanceGoal`）；注入方 `consumeReplan()` 取走。 */
  replanPending = false

  constructor(world: World, opts: GoalControllerOptions = {}) {
    this.world = world
    this.replanEvery = Math.max(1, opts.replanEvery ?? 30)
    this.horizonTicks = Math.max(0, opts.horizonTicks ?? 0)
    this.a1 = opts.a1 !== false
    // 缺省开（2026-12-11 hunt 配对实测：清场 68.8%→85.7%，invalid 归零；只影响 HUNT/ATTACK）。
    // `--no-relax-match` 为配对旧臂。
    this.relaxMatch = opts.huntRelaxMatch !== false
    this.huntSafeStance = opts.huntSafeStance === true
    this.endgameFlank = opts.endgameFlank !== false
    this.safeEntry = opts.safeEntry !== false
    this.huntFinishW = Math.max(0, opts.huntFinishW ?? 0)
    this.huntWoundW = Math.max(0, opts.huntWoundW ?? 0)
    this.fireBox = opts.fireBox === true
    this.leadReachCheck = opts.leadReachCheck !== false
    this.defendStanceStick = opts.defendStanceStick === true
    this.defendStanceLock = opts.defendStanceLock === true
    this.defendTargetHold = opts.defendTargetHold === true
    this.huntFocusBias = Math.max(0, opts.huntFocusBias ?? 0)
    this.defendStanceWalk = Math.max(1, opts.defendStanceWalk ?? 4)
    this.huntEscort = opts.huntEscort === true
    this.blockAim = opts.blockAim === true
    this.faceWaitBreak = opts.faceWaitBreak === true
    this.opfireHunt = opts.opfireHunt !== false
    // 缺省开（2026-12-11 限时击杀实测）：仅对单目标 HUNT 生效（见 chooseStance 的 soloHunt）。
    // `--no-near-stance` 为配对旧臂。
    this.huntNearStance = opts.huntNearStance !== false
    // A/B 臂，缺省关（见 `types.GoalControllerOptions.huntHoldAim`）。
    this.huntHoldAim = opts.huntHoldAim === true
    this.huntFaceWeight = Math.max(0, opts.huntFaceWeight ?? 100)
    this.huntStanceMax = Math.max(0, opts.huntStanceMax ?? 0)
    this.huntStanceDist = Math.max(0, opts.huntStanceDist ?? 1)
    this.huntLocalCover = opts.huntLocalCover === true
    // 缺省开（2026-12-12 用户拍板，见 `types.GoalControllerOptions.huntSoloTune`）：
    // 单目标 hunt 实测 damage −5.5% / 受击 −7.5% / ≤1× +1.8pp，多目标按门控回落到旧行为。
    // `huntSoloTune:false` 为配对旧臂。
    this.huntSoloTune = opts.huntSoloTune !== false
    this.baseRescue = opts.baseRescue === true
    // 缺省开（2026-12-12，见 `types.GoalControllerOptions.huntPixelAlign`）。
    this.huntPixelAlign = opts.huntPixelAlign !== false
    // 缺省**关**（2026-12-12 实测两档都崩：放宽到 140 拍时 hunt1 59.5%、收紧到 24 拍仍 93.2%）。
    // 「目标轨迹会经过我的列」≠「那时我打得到」，规则层的有解判据与之冲突。
    this.huntHoldCell = opts.huntHoldCell === true
    this.huntLaneGate = opts.huntLaneGate === true
    this.huntStanceLock = opts.huntStanceLock === true
    this.huntEvadeLowHp = opts.huntEvadeLowHp === true
    // 缺省关（2026-12-12 实测四版全负：纯 ETA 87.4/87.9、加 keep 闸 83.7、加 sustain 85.1，
    // 基线 96.3%）。ETA 是「单发最早命中」瞬时量，目标一动就换最优格 ⇒ oscillation 16→68~76。
    // 保留实现作为诊断设施与 Stage 2 特征原型。
    this.huntStanceEta = opts.huntStanceEta === true
    this.huntStancePath = opts.huntStancePath === true
    // 缺省开（2026-12-11 实测，见 `types.GoalControllerOptions.huntEvade`）：
    // hunt1 damage −15%（完成 −0.9pp）、终局 hunt damage −21%（完成不变、拍 −2.9%）。
    // `huntEvade:false` 为配对旧臂。
    this.huntEvade = opts.huntEvade !== false
    this.huntEvadeClearance = Math.max(18, opts.huntEvadeClearance ?? EVADE_CLEARANCE_PX)
    this.huntEvadeMinTicks = Math.max(2, opts.huntEvadeMinTicks ?? EVADE_MIN_TICKS)
    // 缺省开（2026-12-12，见 `types.GoalControllerOptions.huntEvadeMuzzle`）。
    this.huntEvadeMuzzle = opts.huntEvadeMuzzle !== false
    this.huntEvadeMuzzleReady = Math.max(0, opts.huntEvadeMuzzleReady ?? EVADE_MUZZLE_READY_TICKS)
    this.huntEvadeMuzzleCd = Math.max(0, opts.huntEvadeMuzzleCd ?? HUNT_MUZZLE_CD_DEFAULT)
    this.huntEvadeMuzzleMode = opts.huntEvadeMuzzleMode ?? 'any'
    this.huntEvadeMuzzleToward = opts.huntEvadeMuzzleToward === true
    this.huntEvadeMuzzleMinDist = Math.max(0, opts.huntEvadeMuzzleMinDist ?? 0)
    this.huntEvadeMuzzleCells = Math.max(1, opts.huntEvadeMuzzleCells ?? EVADE_MUZZLE_CELLS)
    this.huntEvadeMuzzleHold = Math.max(1, opts.huntEvadeMuzzleHold ?? HUNT_MUZZLE_HOLD_TICKS)
    this.huntMultiCover = opts.huntMultiCover !== false
    this.huntMultiCoverW = Math.max(0, opts.huntMultiCoverW ?? HUNT_MULTI_COVER_W)
    this.huntBaseAhead = opts.huntBaseAhead === true
    this.huntBaseAheadTicks = Math.max(1, opts.huntBaseAheadTicks ?? HUNT_BASE_AHEAD_TICKS)
    this.huntBaseAheadLock = opts.huntBaseAheadLock === true
    this.huntBaseAheadCells = Math.max(1, opts.huntBaseAheadCells ?? HUNT_BASE_THREAT_MAX_CELLS)
    this.huntStanceStick = opts.huntStanceStick === true
    this.huntFaceEta = opts.huntFaceEta === true
    this.huntTurnGate = opts.huntTurnGate === true
    this.huntNoLosStep = opts.huntNoLosStep === true
    this.huntBaseFallback = opts.huntBaseFallback !== false
    this.huntBaseFallbackDist = Math.max(1, opts.huntBaseFallbackDist ?? 8)
    this.huntBaseFallbackMaxGoals = Math.max(1, opts.huntBaseFallbackMaxGoals ?? 2)
    this.huntBaseFallbackWideGoals = Math.max(
      this.huntBaseFallbackMaxGoals,
      opts.huntBaseFallbackWideGoals ?? 2,
    )
    this.huntBaseFallbackStrict = opts.huntBaseFallbackStrict !== false
    this.huntBaseFallbackRing = Math.max(0, opts.huntBaseFallbackRing ?? 6)
    this.huntBaseFallbackTrackedDist = Math.max(1, opts.huntBaseFallbackTrackedDist ?? 14)
    this.baseAlertOn = opts.baseAlert !== false
    this.baseAlertStance = Math.max(1, opts.baseAlertStance ?? BASE_ALERT_STANCE)
    this.baseAlertTicks = Math.max(1, opts.baseAlertTicks ?? BASE_ALERT_TICKS)
    this.baseAlertDist = Math.max(1, opts.baseAlertDist ?? BASE_ALERT_DIST)
    this.huntSideSwitch = opts.huntSideSwitch === true
    this.huntIceCommit = opts.huntIceCommit !== false
    this.huntDangerRing = Math.max(0, opts.huntDangerRing ?? 2)
    this.huntDangerDist = Math.max(1, opts.huntDangerDist ?? 3)
    this.huntWalkStance = opts.huntWalkStance === true
    this.huntWalkCap = Math.max(1, opts.huntWalkCap ?? 12)
    this.huntBlockBase = Math.max(0, opts.huntBlockBase ?? 0)
    this.huntIntercept = opts.huntIntercept === true
    this.huntInterceptWait = Math.max(0, opts.huntInterceptWait ?? 40)
    this.huntFireWorth = opts.huntFireWorth === true
    this.muzzleAim = opts.muzzleAim === true
    this.aimBox = opts.aimBox === true
    this.baseThreatLock = opts.baseThreatLock === true
    this.baseSeal = opts.baseSeal === true
    this.baseSealStance = opts.baseSealStance === true
    this.baseSealCells = opts.baseSealCells ?? 6
    this.baseSealRing = opts.baseSealRing ?? 0
    this.baseFlatFace = opts.baseFlatFace ?? 0
    // 缺省开（2026-12-11）：站位滞后 2 格 / 只在离目标 ≤8 格时生效。
    // 依据：defend1 全杀光 91.2→91.8%、基地被拆 6.4→5.8%；锚点 A 88.9→90.2%、9.0→8.2%；
    // hunt1 400 段逐字节不变。代价：damage +11%（defend1 15,792 vs 人类 15,526，仍在 1.5× 门内）。
    this.stanceHold = opts.stanceHold ?? 2
    this.unblockStep = opts.unblockStep !== false
    // 「等它进线」：HUNT 也允许 `crossWait`（敌人横穿我的射线时，站住等它进线再打）。
    this.huntWait = opts.huntWait === true
    this.crossWaitMax = Math.max(1, opts.crossWaitMax ?? CROSS_WAIT_MAX_TICKS)
    // 缺省关（2026-12-11）：long-hunt damage −19% / 受击 −26% / 击杀 +0.1pp，
    // defend1 全杀光 +0.8pp / 基地被拆 6.4→5.8%；但 hunt1 清场率 −1.5pp ⇒ 不能全局开。
    // 环墙 <6 格时关掉（那时车身挡弹对基地有价值，全开会把 defend1 的基地被拆推到 6.9%）。
    this.muzzleGate = opts.muzzleGate === true
    this.muzzleGateTicks = opts.muzzleGateTicks ?? 12
    this.muzzleGateMinRing = opts.muzzleGateMinRing ?? 6
    this.muzzleGateAllowBaseLane = opts.muzzleGateAllowBaseLane === true
    this.stanceHoldRange = opts.stanceHoldRange ?? 8
    this.baseSealNear = opts.baseSealNear ?? 0
    this.baseSealMaxRun = opts.baseSealMaxRun ?? 0
    // 缺省关（2026-12-11 逐拍对齐：G1 kill-switch 触发 —— 开启时完成率不变、受击 −10% 的那一侧
    // 是**关掉**它；留 `--dodge` 作为配对臂 / 其它场景的保险）。
    this.dodge = opts.dodge === true
    this.dodgeShoot = opts.dodgeShoot === true
    this.shootMinScore = Math.max(0, opts.shootMinScore ?? BLIND_MIN_PROB)
    this.shootIdleClose = Math.max(0, opts.shootIdleClose ?? 0)
    this.shootCarve = opts.shootCarve === true
    this.shootSpray = opts.shootSpray === true
    this.shootSprayAim = opts.shootSprayAim === true
    this.shootSprayLead = Math.max(0, Math.floor(opts.shootSprayLead ?? 8))
    this.shootFireMaxCells = Math.max(0, opts.shootFireMaxCells ?? 0)
    this.shootFireTiming = opts.shootFireTiming === true
    this.shootFireStable = Math.max(0, Math.floor(opts.shootFireStable ?? 0))
    this.shootFireGate = opts.shootFireGate === true
    this.shootPreFireEntry = opts.shootPreFireEntry === true
    this.shootSprayNorthOnly = opts.shootSprayNorthOnly === true
    // 0 = 不设限（人类 19 格照样命中，距离门本身是错的口径）
    this.shootFireGateCells = Math.max(0, Math.floor(opts.shootFireGateCells ?? 0))
    this.shootFireGateTicks = Math.max(0, Math.floor(opts.shootFireGateTicks ?? 0))
    this.shootIdleFace = opts.shootIdleFace === true
    this.shootSolutionOnly = opts.shootSolutionOnly === true
    this.shootSprayNear = Math.max(0, Math.floor(opts.shootSprayNear ?? 0))
    this.shootAimNearest = opts.shootAimNearest === true
    this.shootLoose = opts.shootLoose !== false
    this.shootLooseCells = Math.max(1, opts.shootLooseCells ?? 1)
    this.shootAlignPx = opts.shootAlignPx === true
    this.shootRoutePredict = opts.shootRoutePredict === true
    this.routeMaxFlight = Math.max(1, opts.routeMaxFlight ?? ROUTE_MAX_FLIGHT_TICKS)
    this.shootRouteFace = opts.shootRouteFace === true
    this.leadMinProb = Math.max(0, Math.min(1, opts.leadMinProb ?? LEAD_MIN_PROB))
    this.crossWait = opts.crossWait !== false
    // 缺省开（用户 2026-12-10 口径「pickup 路上顺手开火」）；`turnFire:false` 为配对旧臂。
    this.turnFire = opts.turnFire !== false
    this.turnFireMinProb = Math.max(0, Math.min(1, opts.turnFireMinProb ?? TURNFIRE_MIN_PROB))
    // 缺省「保持侧/背朝向满转向冷却再转回」（用户口径原文）；`true` = 打完即收的 A/B 臂。
    this.turnFireRelease = opts.turnFireRelease === true
    // 威胁感知 A*：缺省开；`threatAvoid:false` = 配对旧臂（纯地形 A*）。
    this.threatAvoid = opts.threatAvoid !== false
    this.threatLanePenalty = Math.max(0, opts.threatLanePenalty ?? THREAT_LANE_PENALTY)
    this.threatLaneCells = Math.max(1, Math.floor(opts.threatLaneCells ?? THREAT_LANE_MAX_CELLS))
    this.threatHold = opts.threatHold === true
    this.threatStep = opts.threatStep !== false
    // 缺省开（2026-12-11 修掉 `chooseAim` 的尺寸 bug 后首次真正生效：pickup 受击 −11%、命中 +8%，
    // 全类面板 1761→1763）。`--no-fire-route` 为配对旧臂。
    this.fireRoute = opts.fireRoute !== false
    this.coverRoute = opts.coverRoute === true
    this.coverRouteBonus = Math.max(
      0,
      Math.min(0.9, opts.coverRouteBonus ?? COVER_ROUTE_BONUS_COOLING),
    )
    this.slackCombat = opts.slackCombat !== false
    // 实测在 pickup 目录上零触发（能「隔砖打」的横向对齐太罕见，且不少遮挡是 forest
    // 而非 brick）⇒ 缺省关，留 `--breach-fire` A/B。
    this.breachFire = opts.breachFire === true
    // 缺省关（A/B）：HUNT 远程松射击，见 `types.GoalControllerOptions.huntLoose`。
    this.huntLoose = opts.huntLoose === true
    // 缺省开（2026-12-11 hunt 配对实测：清场 45.5%→68.8%；只影响 GOAL_HUNT 分支）。
    // `--no-hunt-any` 为配对旧臂。
    this.huntAnyTarget = opts.huntAnyTarget !== false
    this.threatStepHunt = opts.threatStepHunt === true
    this.stopFire = opts.stopFire === true
    // 缺省开（2026-12-11 实测：pickup-gap 命中 +12 / 受击 −9.6% / 面板 1745 不变）。
    this.holdFire = opts.holdFire !== false
    // 缺省开（2026-12-11：全类面板 1745→1760、`≤人类` 984→1007）。
    this.turnDefer = opts.turnDefer !== false
    this.holdFireSafe = opts.holdFireSafe === true
    this.holdFireSlackExit = opts.holdFireSlackExit === true
    this.holdFireOpen = opts.holdFireOpen === true
    // 缺省开（2026-12-11：pickup 完成 547 不变、命中 +3%、受击 −21%、全类面板 1761 vs 1760）。
    // `fireStepToward` 的路线保护是它从「−27 面板」变成「持平」的关键。
    // 1.0 = 「敌人车体边缘刚好压到弹道」的几何极限（敌方 2 格宽、我方子弹 6px）。
    // 整局 185 局：0.75→1.0 **126→129 胜、拆 40→39**；再放宽 1.25/1.5 掉到 125/122
    // （斜向近失的空枪变多）。倒数 100 拍面板持平（HUNT 开火拍 31.5%→32.4%）。
    this.opfireLateral = Math.max(0.1, opts.opfireLateral ?? 1.0)
    this.opfireMaxCells = Math.max(1, opts.opfireMaxCells ?? OPFIRE_MAX_CELLS)
    this.huntSpray = opts.huntSpray === true
    this.defendFarFallback = opts.defendFarFallback === true
    this.threatStepWindow = Math.max(0, opts.threatStepWindow ?? THREAT_STEP_WINDOW_TICKS)
    this.fireStep = opts.fireStep !== false
    // 缺省 true：只走「不倒退、不远离目标」的邻格（路线保护，配 `fireStep` 用）。
    this.fireStepToward = opts.fireStepToward !== false
    this.laneStep = opts.laneStep === true
    this.laneWait = opts.laneWait === true
    this.coverStop = opts.coverStop === true
    this.laneTiming = opts.laneTiming === true
    this.routeClear = opts.routeClear === true
    this.avoidTankBody = opts.avoidTankBody === true
    this.stallAbandonTicks = Math.max(0, opts.stallAbandonTicks ?? 0)
    this.fireAdvance = opts.fireAdvance === true
  }

  // ------------------------------------------------------------------ 注入

  setGoals(goals: GoalTokenLike[], remainingTicks = 0): void {
    // DEFEND 段目标锁定（`defendTargetHold`，A/B）：当前正在执行的 defend HUNT 目标若仍在
    // 新集合里且仍存活，就**保持执行它**，不跟着威胁分排序在每个注入周期换人。
    // 依据（x185 g35）：底行两辆（150/250HP）同时压家，目标集 [HUNT#978, HUNT#1261] 每 12–60 拍
    // 翻转一次，玩家在 (12,22) 左右来回摆位、120 拍内两边各打不掉，基地 120→0。
    const prevActive = this.goals[this.goalIdx]
    const prevTracked = this.trackedId
    // 基地受压进入 DEFEND 段 ⇒ 自动退出 SHOOT 段：即使外部集合同时带了 SHOOT 与 DEFEND，
    // 也移除 SHOOT，避免执行器在守家时继续站桩狙击。
    const nextGoals =
      goals.length > 1 && goals.some((g) => g.type === GOAL_DEFEND)
        ? goals.filter((g) => g.type !== GOAL_SHOOT)
        : goals
    this.goals =
      nextGoals.length > 1
        ? nextGoals
            .slice()
            .sort(
              (a, b) => (b.priority ?? 0) - (a.priority ?? 0) || rankOf(a.type) - rankOf(b.type),
            )
        : nextGoals.slice()
    let holdIdx = -1
    if (
      this.defendTargetHold &&
      this.world.frame >= this.baseFallbackAt &&
      prevActive?.type === GOAL_HUNT &&
      prevActive.defend === true &&
      prevTracked !== null
    ) {
      holdIdx = this.goals.findIndex(
        (g) => g.type === GOAL_HUNT && g.defend === true && g.trackId === prevTracked,
      )
    }
    this.goalIdx = holdIdx >= 0 ? holdIdx : 0
    this.ticksLeft = this.horizonTicks > 0 ? this.horizonTicks : remainingTicks
    this.path = []
    this.replanTimer = 0
    this.dirty = true
    this.goalsFrame = this.world.frame
    this.lastMatchFrame = -1
    // 新目标集：正在进行的转头立即作废（朝向由新目标的路径重新决定）。
    this.turnFireDir = null
    this.turnFireTicks = 0
    this.turnFireFired = false
    this.holdFireRun = 0
    this.laneStepCd = 0
    this.laneWaitRun = 0
    this.detourCell = null
    this.detourItemId = null
    this.stallFrame = -1
    resolveGoal(this)
  }

  /** A1 当前跟踪到的敌人 id（没在跟实体目标 = null）；机制读数用它判身份。 */
  get trackedEnemyId(): number | null {
    return this.trackedId
  }

  /** 当前驾驶目标格（top-left 口径；`null` = 无目标 / HOLD）。 */
  get activeGoalCell(): Cell | null {
    return this.goalCell
  }

  /** 诊断/测试：当前路径剩余步数（只读，不分配）。 */
  get plannedSteps(): number {
    return this.path.length
  }

  /** 当前正在执行的目标（未解析出可执行格时 = null）；`null` ⇒ 正在 HOLD。 */
  get activeGoal(): GoalTokenLike | null {
    const g = this.goals[this.goalIdx]
    return g && this.goalCell ? g : null
  }

  /** 当前目标在（canonical 排序后的）集合里的下标；越界 = 已全部弹完。 */
  get activeIndex(): number {
    return this.goalIdx
  }

  /** 本次注入的集合大小（canonical 排序后）。 */
  get goalCount(): number {
    return this.goals.length
  }

  reset(): void {
    this.goals = []
    this.goalIdx = 0
    this.ticksLeft = 0
    this.goalCell = null
    this.path = []
    this.moveDir = null
    this.firing = false
    this.replanTimer = 0
    this.heldDir = null
    this.heldTicks = 0
    this.trackedId = null
    this.lastKnownCell = null
    this.mismatchStreak = 0
    this.goalsFrame = 0
    this.lastMatchFrame = -1
    this.trackedHp = 0
    this.trackedHitCount = 0
    this.stanceTick = 0
    this.stanceCell = null
    this.stanceFace = 0
    this.stanceEnemyCol = -1
    this.stanceEnemyRow = -1
    this.stanceEnemyDir = 'up'
    this.turnFireDir = null
    this.turnFireTicks = 0
    this.turnFireFired = false
    this.turnFireCooldown = 0
    this.holdFireRun = 0
    this.stuck = 0
    this.depth = 0
    this.detourCell = null
    this.detourItemId = null
    this.stallFrame = -1
    this.stallHits = 0
    this.stallCell = null
    this.baseThreat = null
    this.baseThreatFrame = -999999
    this.baseAheadTank = null
    this.baseAheadFrame = -999999
    this.baseFallbackAt = -999999
    this.sideSwitchCell = null
    this.iceCommitDir = null
    this.iceCommitUntil = -1
    this.coverTargets.length = 0
    this.coverFrame = -999999
    this.dirty = true
  }

  // ------------------------------------------------------------------ InputLike

  /** 取走「立刻重规划」请求（击杀 / targetGone / invalid / unreachable）。 */
  consumeReplan(): boolean {
    if (!this.replanPending) return false
    this.replanPending = false
    return true
  }

  getMoveDirection(): Direction | null {
    if (this.dirty) this.refresh()
    return this.moveDir
  }

  isFiring(): boolean {
    if (this.dirty) this.refresh()
    return this.firing
  }

  /**
   * 记录器/观测用：读取本拍**已经发出**的输入，不触发新的决策。
   * `InputRecorder.recordFrame` 若直接调 `getMoveDirection()`，会在玩家死亡/出生护盾等
   * Simulation 不读输入的拍里触发一次提前 `refresh()`（改变统计与 heldDir/冷却时序，
   * 2026-12-17 实测 g3 录像模式与面板在 k=1054 后分叉：面板胜、录像拆家）。
   */
  peekMoveDirection(): Direction | null {
    return this.moveDir
  }

  peekFiring(): boolean {
    return this.firing
  }

  usesHoldFire3(): boolean {
    return false
  }

  private pressGuard = false
  private pressFrenzy = false

  wasItemPressed(kind?: 'guard' | 'frenzy' | 'rewind'): boolean {
    if (kind === 'guard') return this.pressGuard
    if (kind === 'frenzy') return this.pressFrenzy
    return false
  }

  /**
   * 超道具（F5 天降神兵 / F6 狂暴宣泄）。
   *
   * 口径（用户 2026-12-16）：
   *   · GUARD：有敌人**正在基地另一边直射基地/环墙**，且玩家来不及回防到位（走到守位 > 8 格）
   *     时按 F5；已有守卫存活时不叠（叠加会多刷 2 个敌人）。
   *   · FRENZY：玩家某个朝向的火线上有 **≥2 个敌人，且这些敌人全都在直击基地/环墙** 时按 F6；
   *     残血且该方向无对枪优势时，只有 1 个能**直击基地**（仅打环墙不算）且开火频率不低于玩家的敌人也放。
   *     狂暴宣泄只能沿当前朝向喷，所以先转向、面向后下一拍再按；**绝不朝自家基地/环墙开火**（连发会穿过后面的挡路车）。
   */
  private updateSuperItems(player: Tank): void {
    this.pressGuard = false
    this.pressFrenzy = false
    const w = this.world
    const baseShooter = (e: Tank): boolean => {
      const lane = laneAhead(w, e)
      if (lane === 'base' || lane === 'ring') return true
      const c = centerCell(e)
      if (this.cellShootsBase(c.col, c.row)) return true
      return bottomRowLaneThreat(w.tileMap, e, w.frame)
    }
    /** 能直击基地（仅打环墙不算）：格心任一方向直通基地，或当前弹道直达基地。 */
    const baseHitter = (e: Tank): boolean => {
      if (laneAhead(w, e) === 'base') return true
      const c = centerCell(e)
      return this.cellShootsBase(c.col, c.row)
    }
    if (w.guardStock > 0) {
      let allyAlive = false
      for (let i = 0; i < w.allies.length; i++) {
        const a = w.allies[i]!
        if (a.alive && !a.isDecoy) {
          allyAlive = true
          break
        }
      }
      if (!allyAlive) {
        const pcc = centerCell(player)
        const sideOf = (col: number): number =>
          col < BASE_POS.col ? -1 : col > BASE_POS.col + 1 ? 1 : 0
        const pSide = sideOf(pcc.col)
        const walk = walkDistField(w.tileMap, tankCell(player), 24)
        for (let i = 0; i < w.allTanks.length; i++) {
          const e = w.allTanks[i]!
          if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
          if (!baseShooter(e)) continue
          const ecc = centerCell(e)
          const eSide = sideOf(ecc.col)
          if (pSide === 0 || eSide === 0 || pSide === eSide) continue
          const dc = defendCell(w, e)
          const d =
            dc && dc.col >= 0 && dc.row >= 0 && dc.col < GRID && dc.row < GRID
              ? walk[dc.row * GRID + dc.col]!
              : -1
          if (d < 0 || d > 8) {
            this.pressGuard = true
            break
          }
        }
      }
    }
    if (w.frenzyStock > 0 && (player.frenzyTimer ?? 0) <= 0 && player.spawnTimer <= 0) {
      const dirs: Direction[] = ['up', 'down', 'left', 'right']
      let chosen: Direction | null = null
      for (const dir of dirs) {
        // 先判自己这一枪会不会打到自家基地/环墙（连发子弹会穿过被击杀的挡路车）——会打就绝不放。
        if (baseOrRingInLine(w, player, dir)) continue
        const m = muzzleOf(player, dir)
        if (shootClassAt(w, m.x, m.y, dir) !== 'shoot') continue
        const v = DIR_VECTORS[dir]
        const bx = m.x + 2
        const by = m.y + 2
        const onLine: Tank[] = []
        for (let i = 0; i < w.allTanks.length; i++) {
          const e = w.allTanks[i]!
          if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
          const ex = e.x + e.w / 2
          const ey = e.y + e.h / 2
          if ((ex - bx) * v.dx + (ey - by) * v.dy <= 0) continue
          if (v.dx !== 0) {
            if (!(e.y < m.y + 4 && e.y + e.h > m.y)) continue
          } else {
            if (!(e.x < m.x + 4 && e.x + e.w > m.x)) continue
          }
          onLine.push(e)
        }
        const lowHp = player.maxHp > 0 && player.hp <= player.maxHp * 0.5
        if (onLine.length === 1) {
          // 残血单敌例外：仅打环墙/打不到基地的车不算；开火频率低于玩家（玩家有对枪优势）也不算。
          if (!lowHp) continue
          const e = onLine[0]!
          if (!baseShooter(e) || !baseHitter(e)) continue
          if (duelAdvantage(w, player, e, w.allTanks)) continue
          if (e.fireCooldown > player.fireCooldown) continue
        } else {
          if (onLine.length < 2) continue
          let baseCount = 0
          for (let i = 0; i < onLine.length; i++) if (baseShooter(onLine[i]!)) baseCount++
          if (baseCount !== onLine.length) continue
        }
        chosen = dir
        break
      }
      if (chosen) {
        if (player.dir === chosen) {
          this.moveDir = null
          this.moveSrc = 'super'
          this.pressFrenzy = true
        } else {
          this.moveDir = chosen
          this.moveSrc = 'super'
        }
      }
    }
  }

  /** 每拍收尾：把决策标记为「下一拍待算」（惰性计算，同拍多次读取只算一次）。 */
  endFrame(): void {
    if (this.shootFireStable > 0) {
      const frame = this.world.frame
      const alive = new Set<number>()
      for (const t of this.world.allTanks) {
        if (!t.alive || t.allegiance !== 'enemy') continue
        alive.add(t.id)
        const rec = this.enemyDirSince.get(t.id)
        if (!rec || rec.dir !== t.dir) this.enemyDirSince.set(t.id, { dir: t.dir, since: frame })
      }
      for (const id of this.enemyDirSince.keys()) if (!alive.has(id)) this.enemyDirSince.delete(id)
    }
    this.dirty = true
    if (this.laneStepCd > 0) this.laneStepCd -= 1
    if (this.baseRescueCd > 0) this.baseRescueCd -= 1
  }

  /** 仲裁 → 重规划 → 跟随 → 开火裁决（每拍一次）。 */
  private refresh(): void {
    this.dirty = false
    this.moveDir = null
    this.moveSrc = ''
    this.firing = false
    this.opfireFired = false
    if (this.world.state !== 'playing') return
    const player = this.world.player
    if (!player || !player.alive) return
    this.updateBaseAlert()

    if (this.ticksLeft > 0) {
      this.ticksLeft -= 1
      if (this.ticksLeft === 0) {
        this.stats.switches += 1
        this.stats.expired += 1
        advanceGoal(this)
      }
    }
    if (!this.goalCell) {
      this.stats.silentNoGoal += 1
      // 没有可执行目标：转头状态没有意义（朝向由 HOLD 决定）。
      this.turnFireDir = null
      this.turnFireTicks = 0
      this.turnFireFired = false
      this.applyDodge(player)
      return
    }
    if (this.turnFireCooldown > 0) this.turnFireCooldown -= 1
    if (this.depth > 4) return
    // 命中判定：跟踪目标 hp 下降/命中计数上升 ⇒ 记命中；击杀才弹槽（SHOOT 与 HUNT 同口径）。
    checkHit(this)
    if (!this.goalCell) {
      this.applyDodge(player)
      return
    }
    // 基地急救（`baseRescue`）：有敌车已经贴到基地且朝向指向它 ⇒ 插到队首先打它。
    // 基地威胁兜底（`huntBaseFallback`）：目标远离基地/无目标时，把贴到基地射界的车插成 HUNT。
    this.maybeBaseFallback()
    this.maybeRescueBase()
    // A1：实体目标每拍重锚（可能当场弹槽 ⇒ 本拍不再驱动）。
    if (this.a1 && !reanchor(this)) return
    // 顺路拾取：道具没了 / 已到 ⇒ 结束并回到主线（下一拍重规划）。
    this.updateDetour(player)
    // 停滞看门狗（A/B，缺省关）：见 `stallAbandonTicks`。
    if (this.stallAbandonTicks > 0 && this.stallCheck(player)) return

    // 进展看门狗：来回振荡时「每拍都有 moveDir」但一格没进（旧的 stuck 计数抓不到）。
    const here = tankCell(player)
    this.watchTick += 1
    if (this.watchTick >= 240) {
      const moved =
        !this.watchCell ||
        Math.abs(here.col - this.watchCell.col) + Math.abs(here.row - this.watchCell.row) >= 1
      // 原地凿墙也算进展：凿一条 2 格宽的通道要十几发，纯粹按位移判会把它误杀。
      const carved = this.stats.carves > this.watchCarves
      this.watchCell = here
      this.watchCarves = this.stats.carves
      this.watchTick = 0
      if (!moved && !carved) {
        this.stats.unreachable += 1
        this.stats.switches += 1
        advanceGoal(this)
        return
      }
    }
    this.drive(player)
    this.updateSuperItems(player)
    // 反步护栏（g106 k=200–220）：路径首步是 down、输出却是 up/left 时，停一拍等下一拍重规划。
    // 对齐/换向的微移只能朝路径方向，否则就是「一格往返、基地没人管」。
    if (this.moveSrc === 'drive' && this.moveDir !== null && this.path.length > 0) {
      const opp: Record<Direction, Direction> = {
        up: 'down',
        down: 'up',
        left: 'right',
        right: 'left',
      }
      // 只拦**相反方向**。垂直首步 + 横移的“反方向对齐”实测得更差（胜 193→189、拆 8→13），
      // 那些横移大多是换列的合法微移；不改。
      // 只在反步会把车带**离目标格更远**时停；像素级对齐（远近不变）放行。
      // 依据：g158 最后 548 拍停 102 拍（护栏前 24），其中一部分只是对齐微移。
      if (opp[this.path[0]!] === this.moveDir) {
        const gc = this.stanceCell ?? this.goalCell
        if (!gc) this.moveDir = null
        else {
          const c0 = Math.floor(player.x / CELL)
          const r0 = Math.floor(player.y / CELL)
          const md = this.moveDir
          const dc = md === 'left' ? -1 : md === 'right' ? 1 : 0
          const dr = md === 'up' ? -1 : md === 'down' ? 1 : 0
          const before = Math.abs(gc.col - c0) + Math.abs(gc.row - r0)
          const after = Math.abs(gc.col - (c0 + dc)) + Math.abs(gc.row - (r0 + dr))
          if (after > before) this.moveDir = null
        }
      }
    }
    this.applyBaseSeal(player)
    this.applyEvade(player)
    this.applyIceCommit(player)
    this.applyDodge(player)
    this.applyCornerUnlock(player)
    // 硬门（用户口径 2026-12-17）：**严禁向自家基地开火**。按本拍子弹真正会飞的方向
    // （`moveDir` 为空 = 不转向，沿当前朝向 `player.dir`）再判一次基地弹道，堵住所有分支。
    if (this.firing) {
      const fireDir = this.moveDir ?? player.dir
      if (baseInLine(this.world, player, fireDir) || ownBaseBlocked(this.world, player, fireDir)) {
        this.firing = false
      } else if (
        // 用户口径 2026-12-17 g106 0:03：转向开火前先算这一发沿实际提交朝向能不能命中目标；
        // 不能就取消（旧版可能按旧朝向判定开火，转向后炮弹打到墙/空地，白耗冷却）。
        this.moveDir !== null &&
        this.moveDir !== player.dir &&
        !this.carveCell &&
        !this.committedShotCanHit(player, fireDir)
      ) {
        // 仅保留「实际弹道前方是砖」的拆墙枪；钢铁/空地/打不到敌人的转向枪一律取消。
        const mz = muzzleOf(player, fireDir)
        if (shootClassAt(this.world, mz.x, mz.y, fireDir) !== 'carve') {
          this.firing = false
        }
      }
    }
    if (this.firing) this.stats.firingTicks += 1
    if (fireReady(this.world, player)) this.stats.readyTicks += 1
    const movedPx = Math.abs(player.x - this.lastPx) + Math.abs(player.y - this.lastPy)
    if (this.lastPx < 0 || movedPx > 0.05) this.motionStall = 0
    else if (this.moveDir !== null) this.motionStall += 1
    this.lastPx = player.x
    this.lastPy = player.y
  }

  /** 停滞看门狗：HUNT/ATTACK 在 `stallAbandonTicks` 拍内既无命中、也没离开过锚点 3 格 ⇒ 判不可达。 */
  private stallCheck(player: Tank): boolean {
    const type = this.goals[this.goalIdx]?.type ?? GOAL_NONE
    if (type !== GOAL_HUNT && type !== GOAL_ATTACK) {
      this.stallFrame = -1
      return false
    }
    const here = tankCell(player)
    const hits = this.stats.hits
    const escaped =
      !this.stallCell ||
      Math.abs(here.col - this.stallCell.col) + Math.abs(here.row - this.stallCell.row) >= 3
    if (this.stallFrame < 0 || hits > this.stallHits || escaped) {
      this.stallFrame = this.world.frame
      this.stallHits = hits
      this.stallCell = here
      return false
    }
    if (this.world.frame - this.stallFrame < this.stallAbandonTicks) return false
    this.stallFrame = -1
    this.stats.unreachable += 1
    this.stats.switches += 1
    advanceGoal(this)
    return true
  }

  /** 顺路拾取：道具没了 / 已到 ⇒ 结束并回到主线（下一拍重规划）。 */
  private updateDetour(player: Tank): void {
    const c = this.detourCell
    if (!c) return
    if (this.detourItemId !== null) {
      const pus = this.world.powerUps
      let alive = false
      for (let i = 0; i < pus.length; i++) {
        const pu = pus[i]!
        if (pu.alive && pu.id === this.detourItemId) {
          alive = true
          break
        }
      }
      if (!alive) {
        this.setDetour(null)
        return
      }
    }
    const here = tankCell(player)
    if (c.col >= here.col && c.col <= here.col + 1 && c.row >= here.row && c.row <= here.row + 1) {
      this.setDetour(null)
    }
  }

  /**
   * 设置 / 清除顺路拾取目的地（`null` = 回到主线）。重复设同一格不清空路径；
   * 换格或清除都会让下一次 `drive` 重规划。
   */
  setDetour(cell: Cell | null, itemId: number | null = null): void {
    const same =
      !!cell &&
      !!this.detourCell &&
      cell.col === this.detourCell.col &&
      cell.row === this.detourCell.row
    this.detourCell = cell
    this.detourItemId = cell ? itemId : null
    if (!same) this.replanTimer = 0
  }

  /** 诊断：正在顺路捡的道具 id（没有 = null）。 */
  get detourItem(): number | null {
    return this.detourItemId
  }

  /** 铁墙（fence）是否在效期：生效时环墙是钢、不需要肉身挡弹（人类挡弹拍里铁墙 0%）。 */
  private fenceActive(): boolean {
    const e = this.world.fenceExpireFrame
    return e !== undefined && e > this.world.frame
  }

  /**
   * 基地裸奔封路（`baseSeal`，defend1 族）：驱动算完后，如果某辆敌车的炮口弹道**中途没有
   * 环墙砖**就直通基地（`seal.laneAhead === 'base'`），把这一步改成「往那条弹道上挪」——
   * 用 2x2 车身吃掉那一发。已经在弹道上就停住守位（不追、不绕）。
   *
   * 为什么用**移动覆盖**而不是只改 HUNT 站位：站位只影响「找位置开火」，一旦本拍已经能开火，
   * `drive -> tryDirectFire` 会直接停住开枪，车永远到不了弹道（实测封路拍 6→8、基地被拆只降
   * 1.1pp）。进攻不会消失：覆盖只改 `moveDir`，`firing` 仍由 `drive` 决定。
   *
   * 自我约束：① 只在裸奔时触发（还能挡一发时不拿车身去换）；② 只贪心走「离封路格更近且能
   * 立刻走」的一步，走不了就交回正常驾驶（不用 A*，避免和追击路线打架）；③ 封路格不许压砖。
   */
  private applyBaseSeal(player: Tank): void {
    if (!this.baseSeal) return
    if (this.world.state !== 'playing') return
    if (this.fenceActive()) return
    if (this.turnFireDir) return
    // 环墙 ≤ baseSealRing 格时提前封路（一发就能打穿的临界状态，不等洞出现）。
    const early = this.baseSealRing > 0 && ringBricksLeft(this.world) <= this.baseSealRing
    const enemy = acuteSealTarget(this.world, this.baseSealCells + 4, early, this.baseSealNear)
    if (!enemy) return
    if (sealsLane(this.world, player, enemy)) {
      // 已经在弹道上：停住守位（不追出去），朝向交给开火层。
      this.setMove(null)
      this.stats.sealHolds += 1
      return
    }
    const plate = sealPlate(this.world, enemy, this.baseSealCells, early)
    if (!plate.length) return
    const pc = tankCell(player)
    // 先挑「离我最近」的封路格（同距离优先离基地近的，即数组靠前的）。
    let target = plate[0]!
    let bestD = Math.abs(target.col - pc.col) + Math.abs(target.row - pc.row)
    for (let i = 1; i < plate.length; i++) {
      const c = plate[i]!
      const d = Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row)
      if (d < bestD) {
        bestD = d
        target = c
      }
    }
    // 只在「本来就在附近」时才跨位（人类挡弹拍 37.7% 在基地 3 格内、34.4% 离敌车 4 格内；
    // 跑 4–5 格去当盾 = 路上挨打，实测更差）。`baseSealMaxRun` = 0 表示不限。
    if (this.baseSealMaxRun > 0 && bestD > this.baseSealMaxRun) return
    if (bestD === 0) {
      this.stats.sealHolds += 1
      return
    }
    // 贪心一步：能立刻走、且让到 target 的曼哈顿距离变小。
    const dc = target.col - pc.col
    const dr = target.row - pc.row
    const cand: Array<'up' | 'down' | 'left' | 'right'> = []
    if (Math.abs(dr) >= Math.abs(dc)) {
      cand.push(dr > 0 ? 'down' : 'up', dc > 0 ? 'right' : 'left')
    } else {
      cand.push(dc > 0 ? 'right' : 'left', dr > 0 ? 'down' : 'up')
    }
    for (let i = 0; i < cand.length; i++) {
      const dir = cand[i]!
      if (dr === 0 && (dir === 'up' || dir === 'down')) continue
      if (dc === 0 && (dir === 'left' || dir === 'right')) continue
      if (stepStatus(this.world, player, dir) !== 'free') continue
      if (!turnWillCommit(this.world, player, dir)) continue
      this.setMove(dir)
      this.stats.sealSteps += 1
      this.replanTimer = 0
      return
    }
  }

  /**
   * 横扫脱离弹道（`huntEvade`）：驱动算完后，若有一发敌方子弹正沿轴线飞来、还有足够拍数，
   * 就横移一步离开弹道（几何与依据见 `threat.evadeDir`）。
   *
   * 三条自我约束：
   *   · 本拍已经决定开火（`firing` / 转向开火 / 凿墙）⇒ 先打，不抢这一拍。
   *     （已知代价：贴着堵路车身的**盲射**也会置 `firing`，那种死锁里不会横扫 —— 单独
   *     把门收窄到「有射击解的对射」实测净 −1.6% damage/+0.2pp 完成率 = 噪音级，未采纳。）
   *   · 只覆盖 `moveDir`，不碰 stop/fire 的其它状态 —— 出手由 `tryDirectFire` 决定；
   *   · 覆盖后握满 `TURN_HOLD_TICKS` 并强制重规划（与 dodge 同一套「离开路径」善后）。
   *
   * 两级触发：① 已有在飞敌弹（`evadeDir`）；② 没有在飞弹、但某辆**快能开火**的敌车正对着我
   * （`readyMuzzleDir`，A/B 缺省关）。后者要早 15–30 拍，治「子弹出来再挪已经晚了」。
   */
  private applyEvade(player: Tank): void {
    if (!this.huntEvade) return
    // 护盾期不需要躲弹（用户口径 2026-12-17：player 有 shield 时不需要 dodge）。
    if (this.shielded(player)) return
    // 用户口径：「除 defend 为残血基地挡枪外，要尽量避免被击中」。`baseFlatFace > 0` 是
    // defend1 族的工作点信号，这一族车身压在弹道上就是防线，横移躲弹等于把基地让开
    // （2026-12-12 defend-gap 工作点：开躲弹后基地被拆 8.8%→9.1~10.0%）。
    if (this.baseFlatFace > 0) return
    const type = this.goals[this.goalIdx]?.type ?? GOAL_NONE
    // SHOOT 站定也会被敌弹打中（g3 0:15：站桩朝钢墙开火、被错开半身位的敌车打死）：
    // 炮弹飞来时同样横移躲开（用户口径 2026-12-17「要提前躲避敌人的炮弹」）。
    const isShoot = type === GOAL_SHOOT
    if (type !== GOAL_HUNT && !isShoot) return
    // 残血保命：允许为躲弹放弃本拍开火（缺省行为是「已决定开火就让路」，等于不为躲弹丢枪）。
    const lowHp = this.huntEvadeLowHp && player.hp <= player.maxHp * 0.5
    // 顺路开火（`opfireFired`）不算「已决定开火」：它不改向也不停步，没理由为它放弃躲弹。
    const firingCommit = this.firing && !this.opfireFired
    if (!lowHp && (this.turnFireDir || this.carveCell)) return
    if (!lowHp && firingCommit && !isShoot) return
    const canStep = (dir: Direction): boolean =>
      stepStatus(this.world, player, dir) === 'free' && turnWillCommit(this.world, player, dir)
    let d = evadeDir(this.world, player, {
      clearancePx: this.huntEvadeClearance,
      minTicks: this.huntEvadeMinTicks,
      canStep,
    })
    if (!d && this.huntEvadeMuzzle && this.world.frame >= this.muzzleEvadeAt) {
      d = readyMuzzleDir(this.world, player, {
        clearancePx: this.huntEvadeClearance,
        readyTicks: this.huntEvadeMuzzleReady,
        moveDir: this.moveDir,
        moveMode: this.huntEvadeMuzzleMode,
        minCells: this.huntEvadeMuzzleMinDist,
        maxCells: this.huntEvadeMuzzleCells,
        canStep,
        // 两侧都能走时选**更靠近站位格**的那侧：躲弹不该把车带离目标（绕远 = 段变长 = 更多暴露）。
        score: this.huntEvadeMuzzleToward
          ? (dir: Direction): number => {
              const g = this.goalCell
              if (!g) return 0
              const c = tankCell(player)
              const v = DIR_VECTORS[dir]
              return -(Math.abs(c.col + v.dx - g.col) + Math.abs(c.row + v.dy - g.row))
            }
          : undefined,
      })
      if (d) {
        this.stats.muzzleEvades += 1
        this.muzzleEvadeAt = this.world.frame + this.huntEvadeMuzzleCd
        // SHOOT 站定：躲弹时收回这一枪，避免转向后朝侧面空放（冷却留给回位后那一发）。
        if (isShoot) this.firing = false
        // 枪口预判是「提前半步横移」，不是「改道」：只握 `HUNT_MUZZLE_HOLD_TICKS` 拍就回原路径，
        // 且**不**强制重规划。旧口径按 `TURN_HOLD_TICKS`(13) + `replanTimer=0` 处理 ⇒ 每次躲弹
        // 绕 13 拍 + 重建路径，hunt1 有 25 段从「60–150 拍完成」变成 240/480 拍超时
        // （`hunt1-g36-t4315` 114→480、dirFlips 0→33，全程 0 伤害 ⇒ 纯绕路成本）。
        this.moveDir = d
        this.moveSrc = 'dodge'
        this.heldDir = d
        this.heldTicks = this.huntEvadeMuzzleHold
        return
      }
    } else if (d) this.stats.evades += 1
    if (!d) return
    this.stats.evades += 1
    if (isShoot) this.firing = false
    this.moveDir = d
    this.heldDir = d
    this.heldTicks = TURN_HOLD_TICKS
    this.replanTimer = 0
  }

  /**
   * 冰面横向提交（`huntIceCommit`，A/B 缺省关）：见 `types.GoalControllerOptions.huntIceCommit`。
   *
   * 引擎轴锁（`SimulationCombat.integrateVelocity`）在冰上要求 `|vx| >= |vy|` 才换轴；
   * 满速滑行时 `vy` 按 `ICE_DECEL_TRACTION=0.05` 衰减、`vx` 单拍只涨 `ICE_ACCEL_TRACTION×speed`，
   * 需连续按横向 ~21 拍。规则层每 12 拍会因漂一行做垂向纠偏，正好在轴翻转前一拍把 `vy` 重新
   * 拉满（g129 实测：x 170+ 拍不动）⇒ 这里提交一个方向，最多 `HUNT_ICE_COMMIT_TICKS` 拍不换向。
   */
  private applyIceCommit(player: Tank): void {
    // 只在「基地威胁兜底」生效期间提交冰面横走（`huntBaseFallback` 同门）：普通冰面导航也提交的话，
    // 174 面板实测新增 g139/g108 两段基地被拆（tmp/ab/ice）。换侧门（sideSwitchCell）实测同样
    // 救不了 g129（换侧站位在北侧 row 21，横穿后打不到 row 24 的拆家车）⇒ 门用兜底目标。
    if (!this.huntIceCommit || !this.baseFallbackActive) {
      this.iceCommitDir = null
      this.iceCommitUntil = -1
      return
    }
    const f = this.world.frame
    const d = this.iceCommitDir
    if (d) {
      const goal = this.stanceCell ?? this.goalCell
      const pc = Math.floor(player.x / CELL)
      const pr = Math.floor(player.y / CELL)
      const arrived = goal
        ? d === 'left'
          ? pc - goal.col <= 1
          : d === 'right'
            ? goal.col - pc <= 1
            : d === 'up'
              ? pr - goal.row <= 1
              : goal.row - pr <= 1
        : true
      // 到列 / 前方被挡（交给滑墙绕行）/ 到时 ⇒ 交回常规逻辑。
      if (arrived || f >= this.iceCommitUntil || pixelStepBlocked(this.world, player, d, 0.5)) {
        this.iceCommitDir = null
        this.iceCommitUntil = -1
      } else {
        this.moveDir = d
        return
      }
    }
    if (!this.moveDir || !this.onIce(player)) return
    const want = this.moveDir
    // 只在「想走的方向」与滑行方向**垂直**、且滑行明显未停时提交；同向/静止不干预。
    const lateral = want === 'left' || want === 'right'
    const perpVel = lateral ? Math.abs(player.vy) : Math.abs(player.vx)
    if (perpVel < HUNT_ICE_COMMIT_MIN_VEL) return
    this.iceCommitDir = want
    this.iceCommitUntil = f + HUNT_ICE_COMMIT_TICKS
  }

  /** 坦克中心格是否冰面（与引擎 `integrateVelocity` 同一取样口径）。 */
  private onIce(player: Tank): boolean {
    return (
      this.world.tileMap.get(
        Math.floor((player.x + CELL) / CELL),
        Math.floor((player.y + CELL) / CELL),
      ) === 'ice'
    )
  }

  /** 玩家是否处于护盾期（子弹被弹开 ⇒ 无需躲弹/避火线，可站定交换伤害）。 */
  private shielded(player: Tank | null | undefined): boolean {
    return isShielded(player)
  }

  /**
   * G1：路径动作算完后套保命层。只在 dodge-l0 判定「严格更安全」时覆盖；
   * 转向是否会被引擎接受由 `turnWillCommit` 过滤（冷却内只允许继续沿已接受方向走）。
   */
  private applyDodge(player: Tank): void {
    if (!this.dodge) return
    if (this.shielded(player)) return
    // 转向开火期间不闪避：dodge 会覆盖 moveDir，把坦克带离刚转过去的火线
    // （同 SHOOT 站定不闪避的理由）。生存压力由「少触发」与冷却间隔兜。
    if (this.turnFireDir) return
    // SHOOT 是站定对枪：dodge 会把车带离火线后回不来（g54 1271 拍只开 5 枪，人类 21 枪）。
    // 799 段 A/B：--no-dodge 1,738→1,766 中、通过 604→612，且两臂 0 死亡；只对 SHOOT 关，
    // HUNT/PICKUP/NAVIGATE 仍保留保命。
    //
    // v13：SHOOT 可能是**空间目标**（狙击位）。那时只有「已经站到位」才不闪避——走开换位的路上
    // 要保命（用户口径：「没优势就走开」）；实体目标的 SHOOT（旧臂）行为不变。
    if (!this.dodgeShoot && this.goals[this.goalIdx]?.type === GOAL_SHOOT) {
      const kind = this.goals[this.goalIdx]?.targetKind ?? 1
      if (kind === 2 || this.standingAtGoal(player)) return
    }
    const d = dodgeL0(this.world, this.moveDir, {
      allowed: (dir) => turnWillCommit(this.world, player, dir),
    })
    if (!d.triggered || !d.dir) return
    this.stats.dodges += 1
    if (d.reason === 'perp') this.stats.dodgePerp += 1
    else this.stats.dodgeRetreat += 1
    this.moveDir = d.dir
    // 覆盖不是路径的一步：把 dodge 方向当成一个已承诺方向握住（否则下一拍 setMove 会立刻
    // 请求回到路径方向，引擎在转向冷却里把它整条回退 + `moving=false`，坦克就停在弹道里），
    // 同时强制重规划（偏离路径后旧首步不可信）。
    this.heldDir = d.dir
    this.heldTicks = TURN_HOLD_TICKS
    this.replanTimer = 0
  }

  /** 玩家 2×2 足迹是否已覆盖当前驾驶目标格（空间目标的「已到位」口径）。 */
  private standingAtGoal(player: Tank): boolean {
    const goal = this.goalCell
    if (!goal) return false
    const c = tankCell(player)
    return goal.col >= c.col && goal.col <= c.col + 1 && goal.row >= c.row && goal.row <= c.row + 1
  }

  /**
   * 顺路开火（2026-12-10 用户口径「人类在捡道具路上会顺手打敌人」）：
   * **不改向、不停步**，只要当前朝向的射线上有敌车就顺手开一枪。
   *
   * 实测（`tools/sim/human-replay/pickup-gap.ts`，550 个 pickup 场景，配对双臂）：人类 396 发瞄敌枪里
   * 229 发（58%）开火方向 == 移动方向（顺路打的），执行器只有 85 发且全部来自「被挡才打」，
   * 命中 103 vs 人类 477。空间目标（PICKUP/NAVIGATE/DEFEND）此前**没有任何主动开火**。
   *
   * 判据用 `blindShotScore`（砖挡则 0、敌必须在射线前方、距离衰减），门槛与 SHOOT 的空放门同源。
   */
  private opportunisticFire(player: Tank): boolean {
    const dir = player.dir
    if (baseInLine(this.world, player, dir)) return false
    const m = muzzleOf(player, dir)
    const lane = shootClassAt(this.world, m.x, m.y, dir)
    if (lane !== 'shoot') {
      // 射线被砖挡住但砖后有敌人 ⇒ 先崩砖开线（人类「顺路拆墙」）。钢墙/基地不打。
      return this.breachFire && this.breachWorthwhile(player, dir)
    }
    const min = Math.max(0.02, this.shootMinScore)
    const vertical = dir === 'up' || dir === 'down'
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    const tanks = this.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const e = tanks[i]!
      if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
      // 必须**真的在射线上**：`blindShotScore` 是盲射分，横向偏 5 格也给正分
      // （SHOOT 用它是有意为之）。顺路开火只补「擦着中线」的那一枪 —— 偏 >0.75 格打不中，
      // 实测放宽到盲射口径会多打 276 发空枪（瞄敌 197 发 / 总 608 发）。
      const off = vertical ? Math.abs(pcx - (e.x + e.w / 2)) : Math.abs(pcy - (e.y + e.h / 2))
      if (off > CELL * this.opfireLateral) continue
      // 纵向也必须有上限：`blindShotScore` 只看横向偏移，正前方 20 格的敌人也是满分，
      // 顺路去打等于白送（还会加速敌人刷新队列）。只打**近处**的。
      const ecx = e.x + e.w / 2
      const ecy = e.y + e.h / 2
      const fwd = vertical
        ? dir === 'down'
          ? ecy - pcy
          : pcy - ecy
        : dir === 'right'
          ? ecx - pcx
          : pcx - ecx
      if (fwd <= 0 || fwd > this.opfireMaxCells * CELL) continue
      // 正的横/纵衰减分：远距离靠分数自然淘汰，`min` 是唯一门槛（无硬距离上限）。
      if (blindShotScore(this.world, player, e, dir) >= min) {
        if (this.dodgedShotHitsBase(player, dir, e)) continue
        this.opfireFired = true
        return true
      }
    }
    // 火线上没有敌人时：预判 —— 敌人正朝射线移动、子弹飞行时间内会 crossed 进来就提前开一枪。
    // 复用 shoot 的 `futureLeadScore`（interceptTickAt + leadProbability + 转向墙检查），
    // 只作用于当前朝向、不改 `moveDir`；门槛同 shoot 的 `leadMinProb`。
    if (
      this.futureLeadScore(player, this.world.allTanks, dir, 0) > 0 &&
      !this.dodgedShotHitsBase(player, dir)
    ) {
      this.opfireFired = true
      return true
    }
    // HUNT 压走廊（`huntSpray`，A/B，缺省关 —— **实测否决**）：朝向车道通、枪已就绪 ⇒
    // 带内没有敌车也扣扳机。提出时以为「人类开火拍 42.9% = 就绪即打」，A/B 否证：
    // 开火拍只 24.9%→27.5%，子弹 +54%、空枪（未命中）174→950、击敌率 74.5%→45.9%、
    // 胜 194→192 —— 那个 42.9% 是**按住扳机**的电平读数（见 `types.ts` 注释）。
    if (this.huntSpray && this.world.state === 'playing' && fireReady(this.world, player)) {
      const g = this.goals[this.goalIdx]
      if (g && g.type === GOAL_HUNT) {
        this.opfireFired = true
        return true
      }
    }
    return false
  }

  /**
   * 从 `cell`（左上角顶点）出发，当前朝向四方向中有没有敌人落在能打的位置。
   * 与 `opportunisticFire` 同口径：≤`OPFIRE_MAX_CELLS` 格、横向 ≤`OPFIRE_LATERAL_CELLS`、
   * 射线不被砖挡、不朝基地。
   */
  private cellCanShoot(cell: Cell, from: Direction | null): boolean {
    const hfOpen = this.holdFireOpen
    const world = this.world
    const px = (cell.col + 0.5) * CELL
    const py = (cell.row + 0.5) * CELL
    const tanks = world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const e = tanks[i]!
      if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
      const ecx = e.x + e.w / 2
      const ecy = e.y + e.h / 2
      const dx = ecx - px
      const dy = ecy - py
      const vertical = Math.abs(dy) >= Math.abs(dx)
      const dir: Direction = vertical ? (dy > 0 ? 'down' : 'up') : dx > 0 ? 'right' : 'left'
      if (from !== null && dir !== from) continue
      const fwd = Math.abs(vertical ? dy : dx)
      const off = Math.abs(vertical ? dx : dy)
      if (fwd <= 0) continue
      if (!hfOpen && fwd > OPFIRE_MAX_CELLS * CELL) continue
      if (!hfOpen && off > CELL * OPFIRE_LATERAL_CELLS) continue
      if (baseInLine(world, { x: px - 16, y: py - 16 } as Tank, dir)) continue
      const mz = muzzleOf({ x: px - 16, y: py - 16, w: 32, h: 32 } as Tank, dir)
      if (shootClassAt(world, mz.x, mz.y, dir) !== 'shoot') continue
      return true
    }
    return false
  }

  /**
   * 进火线前等窗口：`dir` 这一步新进入的两格被某辆近处敌车枪口覆盖、且它 cd ≤ 8 拍
   * （马上要开枪）⇒ true（本拍停住等）。已经等满 `LANE_WAIT_MAX_TICKS` 就不再等。
   */
  /**
   * HUNT 进线时机门（`huntLaneGate`，A/B 臂，缺省 false）：本拍要跨进的**新前缘**落在某辆
   * 「马上要开火」的敌车炮口轴线上，而**我当前足迹不在任何这种轴线上**时，先停一拍。
   *
   * 与 `laneGate`（spatialGoal 专用）的区别：① 判的是「新进入的两格」而不是整个落点足迹
   * （2 格宽的坦克在 1 格走廊里横移仍压原列，按足迹判永远拦）；② 要求「原地安全」——
   * 已经站在火线上时停下来只会白挨一发；③ 只停一拍不改方向，所以不会像 `safeStep` 那样
   * 把路径拽偏（`--muzzle-gate` 清场 −0.8pp / 振荡 21→30 就是改方向改出来的）。
   */
  private huntLaneHold(player: Tank, dir: Direction): boolean {
    if (this.huntLaneHoldRun >= HUNT_LANE_GATE_MAX) return false
    const cur = tankCell(player)
    const v = DIR_VECTORS[dir]
    const vertical = dir === 'up' || dir === 'down'
    // 2×2 足迹朝 `dir` 迈一格后**新进入**的两格。
    const edge: Cell[] = vertical
      ? [
          { col: cur.col, row: cur.row + (v.dy > 0 ? 2 : -1) },
          { col: cur.col + 1, row: cur.row + (v.dy > 0 ? 2 : -1) },
        ]
      : [
          { col: cur.col + (v.dx > 0 ? 2 : -1), row: cur.row },
          { col: cur.col + (v.dx > 0 ? 2 : -1), row: cur.row + 1 },
        ]
    // 判据是**暴露车辆数增加**，不是「当前是否暴露」：沿一条已有的火线往前走时前缘与足迹
    // 同时暴露（同一辆车），停下来毫无收益（逐拍实测 hunt1-g94：edge 暴露 7 拍 = 足迹暴露 7 拍，
    // 按「原地安全」判据一次都不触发）。真正要拦的是**横穿进另一辆车的火线**。
    const edgeN = this.imminentLaneCount(edge, HUNT_LANE_GATE_READY, HUNT_LANE_GATE_CELLS)
    if (edgeN === 0) return false
    const curN = this.imminentLaneCount(
      footprintCells(cur),
      HUNT_LANE_GATE_READY,
      HUNT_LANE_GATE_CELLS,
    )
    return edgeN > curN
  }

  /** 给定格集合落在多少辆「cd ≤ readyTicks 的敌车」炮口轴线上（`maxCells` 格内，按车去重）。 */
  private imminentLaneCount(cells: Cell[], readyTicks: number, maxCells: number): number {
    const now = this.world.frame * TICK_MS
    const tanks = this.world.allTanks
    let n = 0
    for (let i = 0; i < tanks.length; i++) {
      const e = tanks[i]!
      if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
      const iv = e.nextFireInterval ?? 0
      const cd = iv > 0 ? Math.max(0, Math.ceil((iv - (now - (e.lastFire ?? -1e9))) / TICK_MS)) : 0
      if (cd > readyTicks) continue
      let hit = false
      for (let k = 0; k < cells.length; k++) {
        const c = cells[k]!
        if (c.col < 0 || c.row < 0 || c.col >= N || c.row >= N) continue
        if (enemyLaneCovers(this.world, e, c, maxCells)) {
          hit = true
          break
        }
      }
      if (hit) n += 1
    }
    return n
  }

  private laneGate(player: Tank, dir: Direction): boolean {
    if (this.laneWaitRun >= LANE_WAIT_MAX_TICKS) return false
    const cur = tankCell(player)
    const v = DIR_VECTORS[dir]
    const dest = { col: cur.col + v.dx, row: cur.row + v.dy }
    if (dest.col < 0 || dest.row < 0 || dest.col >= N || dest.row >= N) return false
    const vertical = dir === 'up' || dir === 'down'
    const a = dest
    const b = vertical ? { col: dest.col + 1, row: dest.row } : { col: dest.col, row: dest.row + 1 }
    const tanks = this.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const e = tanks[i]!
      if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
      if (
        !enemyLaneCovers(this.world, e, a, LANE_WAIT_CELLS) &&
        !enemyLaneCovers(this.world, e, b, LANE_WAIT_CELLS)
      ) {
        continue
      }
      if (this.fireCooldownLeftTicks(e) > LANE_WAIT_CD_MAX) continue
      // 只在**没有任何敌车看得见我**时等：看得见时停下来 = 送它 10+ 拍转身瞄准。
      // 只检查挡路那辆不够（逐拍实测 171 个等待拍全在另一辆车的视线里）。
      if (!anyEnemySeesPlayer(this.world, player)) return true
    }
    return false
  }

  /**
   * 掩体停顿（R13）：站定之前先问「有没有敌人的枪口正对着我」。
   *
   * 「看不见」= **不在任何敌方枪口射线上**（引擎口径：敌人只会沿炮口轴开火，
   * 砖/钢/基地挡住就结束）。LOS 模型（`anyEnemySeesCell`）不是硬门，而是**偏好项**：
   * 同样跑出火线的邻格里，优先选连视线都不通的（墙角 = 敌人转过来也要先挪）。
   * 实测依据（`tmp/cover-probe{2}.ts`，550 pickup）：按 LOS 定义「看不见」是**不可达**的 ——
   * 站定拍（正前敌 ≤5 格 + 冷却中）里一步内有掩体 0 拍、两步内全语料只 5 拍；
   * 而「不在任何枪口射线上」的邻格有 6,054 拍 ⇒ 动作只能用引擎口径才可用。
   *
   * 找到就走**这一步**（最多 `COVER_MAX_STEPS` 步，下一步再判），从掩体里重新判断；
   * 找不到返回 null ⇒ 照原样站定，不白绕路。
   */
  private coverStepDir(player: Tank): Direction | null {
    const cur = tankCell(player)
    if (!this.laneCoversFootprint(cur)) return null
    const goal = this.goalCell
    const curDist = goal ? Math.abs(cur.col - goal.col) + Math.abs(cur.row - goal.row) : 0
    let best: Direction | null = null
    let bestScore = Infinity
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const d = AIM_DIRS[i]!
      // 允许「倒退」：墙角/凹槽常在身后，且只在「已在火线上」时才调用。
      if (stepStatus(this.world, player, d) !== 'free') continue
      const v = DIR_VECTORS[d]
      for (let k = 1; k <= COVER_MAX_STEPS; k++) {
        const cell = { col: cur.col + v.dx * k, row: cur.row + v.dy * k }
        if (cell.col < 0 || cell.row < 0 || cell.col >= N || cell.row >= N) break
        // 第 2 步的可走性：按同样 2×2 矩形在目标位置判地形（第 1 步已由 stepStatus 判过）。
        if (k > 1) {
          const boat = (player.boatTimer ?? 0) > 0
          const rx = player.x + v.dx * (k - 1) * CELL
          const ry = player.y + v.dy * (k - 1) * CELL
          if (
            this.world.rectHitsTerrain(rx + v.dx * CELL, ry + v.dy * CELL, player.w, player.h, boat)
          )
            break
        }
        const dist = goal ? Math.abs(cell.col - goal.col) + Math.abs(cell.row - goal.row) : 0
        if (goal && dist > curDist + k) continue
        // 硬门：落点足迹不在任何敌方枪口射线上（否则站定 = 送命中）。
        if (this.laneCoversFootprint(cell)) continue
        if (threatAt(this.world, cell, cur) >= THREAT_BULLET_PENALTY) continue
        // 偏好：连视线都不通的位置（+1000），其次才看远近。
        const score = (anyEnemySeesCell(this.world, cell) ? 1000 : 0) + dist
        if (score < bestScore) {
          bestScore = score
          best = d
        }
        break
      }
    }
    if (best !== null) this.stats.coverSteps += 1
    return best
  }

  /**
   * 一步横向脱离火线：`pref` 这一步**新进入的两格**（坦克 2×2 的前缘）落在近处敌方枪口
   * 射线上时，返回一个垂直方向 —— 新进入格不在任何火线、落点不被敌弹覆盖、且不比当前格
   * 离目标更远。没有合格方向就返回 null（照原路走，不硬绕）。
   *
   * 只认「新进入的前缘」而不是整个 2×2 足迹：坦克宽 2 格，在 1 格宽的走廊里横移一步
   * 仍会压住原列，按足迹判会永远不合格（等于关掉机制）。
   */
  private laneStepDir(player: Tank, pref: Direction): Direction | null {
    if (this.laneStepCd > 0) return null
    const cur = tankCell(player)
    const v = DIR_VECTORS[pref]
    const dest = { col: cur.col + v.dx, row: cur.row + v.dy }
    // 只做「脱离」：当前 2×2 足迹已经压在火线上才触发。只是「要迈进去」时不改步 ——
    // 实测那会把坦克横移到相邻列（足迹仍压着原火线），受击反而 +10%。
    if (!this.laneCoversFootprint(cur)) return null
    if (!this.laneCoversLeading(dest, pref)) return null
    const goal = this.goalCell
    const curDist = goal ? Math.abs(cur.col - goal.col) + Math.abs(cur.row - goal.row) : 0
    const limit = curDist + 1
    const perp: Direction[] = pref === 'up' || pref === 'down' ? ['left', 'right'] : ['up', 'down']
    let best: Direction | null = null
    let bestDist = Infinity
    for (let i = 0; i < perp.length; i++) {
      const d = perp[i]!
      if (stepStatus(this.world, player, d) !== 'free') continue
      const w = DIR_VECTORS[d]
      const cell = { col: cur.col + w.dx, row: cur.row + w.dy }
      if (cell.col < 0 || cell.row < 0 || cell.col >= N || cell.row >= N) continue
      if (this.laneCoversLeading(cell, d)) continue
      if (threatAt(this.world, cell, cur) >= THREAT_BULLET_PENALTY) continue
      const dist = goal ? Math.abs(cell.col - goal.col) + Math.abs(cell.row - goal.row) : 0
      if (goal && dist > limit) continue
      if (dist < bestDist) {
        bestDist = dist
        best = d
      }
    }
    if (best !== null) {
      this.laneStepCd = LANE_STEP_COOLDOWN_TICKS
      this.stats.laneSteps += 1
    }
    return best
  }

  /** 当前 2×2 足迹是否已经压在近处敌方枪口射线上。 */
  private laneCoversFootprint(cell: Cell): boolean {
    return (
      inEnemyLane(this.world, cell, LANE_STEP_CELLS) ||
      inEnemyLane(this.world, { col: cell.col + 1, row: cell.row }, LANE_STEP_CELLS) ||
      inEnemyLane(this.world, { col: cell.col, row: cell.row + 1 }, LANE_STEP_CELLS) ||
      inEnemyLane(this.world, { col: cell.col + 1, row: cell.row + 1 }, LANE_STEP_CELLS)
    )
  }

  /**
   * 从 `cell`（目的地左上角）朝 `dir` 迈进时**新进入的两格**是否在近处敌方枪口射线上。
   * 竖走新进入的是目的地那一行（两列），横走是新进入的那一列（两行）。
   */
  private laneCoversLeading(cell: Cell, dir: Direction): boolean {
    const vertical = dir === 'up' || dir === 'down'
    const a = { col: cell.col, row: cell.row }
    const b = vertical ? { col: cell.col + 1, row: cell.row } : { col: cell.col, row: cell.row + 1 }
    return (
      inEnemyLane(this.world, a, LANE_STEP_CELLS) || inEnemyLane(this.world, b, LANE_STEP_CELLS)
    )
  }

  /**
   * 选位开火：当前朝向打不到、邻格能打到 ⇒ 返回该方向。
   * 只走**一步**，且要求该步可走、落点安全（`threatAt` + `inEnemyLane`）。
   *
   * **路线保护（`fireStepToward`，缺省开）**：旧版四方向任选，包括「倒退」「横向远离目标」，
   * 实测这是 pickup 完成率 −4 局 / 全类面板 −27 的主因（逐拍对齐 2026-12-11）。
   * 现在只接受「不倒退 + 曼哈顿距离不增加」的邻格；有目标格才判距离。
   */
  private fireStepDir(player: Tank, pref: Direction): Direction | null {
    if (this.forwardEnemyLane(player) !== null) return null
    const cur = tankCell(player)
    const goal = this.goalCell
    const curDist = goal ? Math.abs(cur.col - goal.col) + Math.abs(cur.row - goal.row) : 0
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const d = AIM_DIRS[i]!
      if (d === pref) continue
      if (this.fireStepToward && d === OPPOSITE[pref]) continue
      if (stepStatus(this.world, player, d) !== 'free') continue
      const v = DIR_VECTORS[d]
      const cell = { col: cur.col + v.dx, row: cur.row + v.dy }
      if (cell.col < 0 || cell.row < 0 || cell.col >= N || cell.row >= N) continue
      if (this.fireStepToward && goal) {
        const newDist = Math.abs(cell.col - goal.col) + Math.abs(cell.row - goal.row)
        if (newDist > curDist) continue
      }
      if (threatAt(this.world, cell, cur) >= THREAT_BULLET_PENALTY) continue
      if (inEnemyLane(this.world, cell, THREAT_STEP_LANE_CELLS)) continue
      if (this.cellCanShoot(cell, d)) return d
    }
    return null
  }

  /**
   * 站定位置是否已经在挨打的位置：① 有敌弹会在同一拍到达当前 2x2 足迹；
   * ② 敌方枪口射线正覆盖当前格。两者都复用 threat.ts 的既有口径，不新增建模。
   */
  private holdFireUnsafe(player: Tank): boolean {
    const cur = tankCell(player)
    if (threatAt(this.world, cur, cur) >= THREAT_BULLET_PENALTY) return true
    return inEnemyLane(this.world, cur, THREAT_STEP_LANE_CELLS)
  }

  /**
   * 距离下一发可开火还有几拍（0 = 现在就能打）。`fireReady` 是二值门，而站定需要
   * 「还要等多久」这个连续量才决定停不停（hard 玩家冷却 ≈ 49 拍，一段站定 32 拍 < 49）。
   */
  private fireCooldownLeftTicks(player: Tank): number {
    const iv = player.nextFireInterval ?? 0
    if (!(iv > 0)) return 0
    const since = this.world.frame * TICK_MS - (player.lastFire ?? -9999)
    if (since >= iv) return 0
    return Math.ceil((iv - since) / TICK_MS)
  }

  /**
   * 当前朝向**前方**（任意距离 / 任意横向 / 不看遮挡）的最近敌人。交火站定只问两件事：
   * 「不朝基地」和「这一发还在冷却」（用户 2026-12-11 口径：不要加那么多限制）。
   *
   * 旧版按 `opportunisticFire` 口径卡了 ≤5 格、横向 ≤0.75 格、射线不被砖挡 + 剩余路径 ≥4 格
   * + `itemSlackTicks() > 150` —— 五个限制叠起来，550 场景只多打 12 发。这里只留
   * `baseInLine`（不许朝自家基地）与 `cdLeft > 0`（还在冷却），其余全交给实测。
   */
  /** 指定朝向上是否存在可命中的敌车（不设 OPFIRE 距离门；只用于判定误触发的开火是否有效）。 */
  private shotAlongHasEnemy(player: Tank, dir: Direction): boolean {
    const m = muzzleOf(player, dir)
    const tanks = this.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const e = tanks[i]!
      if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
      if (interceptTickAt(this.world, m.x, m.y, player.bulletSpeed, e, dir, false) >= 0) return true
    }
    return false
  }

  private forwardEnemyLane(player: Tank): Tank | null {
    const dir = player.dir
    if (baseInLine(this.world, player, dir)) return null
    const hfOpen = this.holdFireOpen
    if (!hfOpen) {
      const mz = muzzleOf(player, dir)
      if (shootClassAt(this.world, mz.x, mz.y, dir) !== 'shoot') return null
    }
    const vertical = dir === 'up' || dir === 'down'
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    let best: Tank | null = null
    let bestFwd = Infinity
    const tanks = this.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const e = tanks[i]!
      if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
      if (!hfOpen) {
        const off = vertical ? Math.abs(pcx - (e.x + e.w / 2)) : Math.abs(pcy - (e.y + e.h / 2))
        if (off > CELL * OPFIRE_LATERAL_CELLS) continue
      }
      const ecx = e.x + e.w / 2
      const ecy = e.y + e.h / 2
      const fwd = vertical
        ? dir === 'down'
          ? ecy - pcy
          : pcy - ecy
        : dir === 'right'
          ? ecx - pcx
          : pcx - ecx
      if (fwd <= 0) continue
      if (!hfOpen && fwd > OPFIRE_MAX_CELLS * CELL) continue
      if (fwd < bestFwd) {
        bestFwd = fwd
        best = e
      }
    }
    return best
  }

  /**
   * 提前规避：`pref` 的落点若与敌弹时间对齐，返回一个**仍然朝目标**且「落点安全 +
   * 本拍走得动」的方向；没有更好的就原样返回（宁可直走也不停步 —— 停步会被同一发
   * 子弹追上，还把预算烧光）。用户口径 2026-12-10：看到炮弹会落在前进位置就要提前绕开。
   */
  /**
   * 安全切入的替代方向（2026-12-18 g35 录像）：优先侧移，其次后撤；要求本拍可转向、
   * 新格可走、且沿该方向迈一步不被炮弹击中。无安全方向返回 null（由调用方短暂停住）。
   */
  private pickSafeEntryDir(player: Tank, pref: Direction, goal: Cell): Direction | null {
    const world = this.world
    const cur = tankCell(player)
    const p1: Direction = pref === 'up' || pref === 'down' ? 'left' : 'up'
    const p2: Direction = pref === 'up' || pref === 'down' ? 'right' : 'down'
    const rev = OPPOSITE[pref]
    const cands: Direction[] = [p1, p2, rev]
    let best: Direction | null = null
    let bestScore = -Infinity
    const curDist = Math.abs(goal.col - cur.col) + Math.abs(goal.row - cur.row)
    for (let i = 0; i < cands.length; i++) {
      const d = cands[i]!
      if (d === pref) continue
      if (stepStatus(world, player, d) !== 'free') continue
      if (!turnWillCommit(world, player, d)) continue
      if (stepWouldBeHit(world, player, d)) continue
      const v = DIR_VECTORS[d]
      const nextDist = Math.abs(goal.col - (cur.col + v.dx)) + Math.abs(goal.row - (cur.row + v.dy))
      const score = (curDist - nextDist) * 10 - (d === rev ? 4 : 0)
      if (score > bestScore) {
        bestScore = score
        best = d
      }
    }
    return best
  }

  private safeStep(player: Tank, pref: Direction): Direction {
    // 护盾期不需要躲火线/敌弹（用户口径 2026-12-17）：直接走计划方向。
    if (this.shielded(player)) return pref
    const world = this.world
    const cur = tankCell(player)
    const destOf = (d: Direction): Cell => {
      const v = DIR_VECTORS[d]
      return { col: cur.col + v.dx, row: cur.row + v.dy }
    }
    const threatened = (d: Direction): boolean => {
      const dest = destOf(d)
      if (dest.col < 0 || dest.col >= N || dest.row < 0 || dest.row >= N) return true
      if (threatAt(world, dest, cur, this.threatStepWindow) >= THREAT_BULLET_PENALTY) return true
      // 炮口车道门：敌车弹还没出生、但马上要沿着这条线开火 ⇒ 不把车身送进这条车道。
      if (
        this.muzzleGate &&
        (this.muzzleGateMinRing <= 0 || ringBricksLeft(world) >= this.muzzleGateMinRing) &&
        imminentMuzzleLane(
          world,
          dest,
          this.muzzleGateTicks,
          undefined,
          this.muzzleGateAllowBaseLane,
        )
      )
        return true
      return false
    }
    if (!threatened(pref)) return pref

    // 先排「主要目标方位」的方向（少绕路），其余补位。
    const goal = this.goalCell
    const dc = goal ? goal.col - cur.col : 0
    const dr = goal ? goal.row - cur.row : 0
    const order: Direction[] = []
    if (Math.abs(dc) >= Math.abs(dr)) {
      if (dc > 0) order.push('right')
      else if (dc < 0) order.push('left')
      if (dr > 0) order.push('down')
      else if (dr < 0) order.push('up')
    } else {
      if (dr > 0) order.push('down')
      else if (dr < 0) order.push('up')
      if (dc > 0) order.push('right')
      else if (dc < 0) order.push('left')
    }
    for (const d of AIM_DIRS) if (!order.includes(d)) order.push(d)
    // 躲弹优先**侧移**、最后才后撤：后撤那一步会被 refresh 的反步护栏判成「倒着走」清成停步
    // （契约 tests/nn/goal-threat-step「换方向，而非停住」）。侧移同样离开落点，且不把路径拉远。
    const rev = OPPOSITE[pref]
    const ri = order.indexOf(rev)
    if (ri >= 0) {
      order.splice(ri, 1)
      order.push(rev)
    }

    for (const d of order) {
      if (d === pref) continue
      if (threatened(d)) continue
      if (stepStatus(world, player, d) !== 'free') continue
      return d
    }
    return pref
  }

  /**
   * 隔砖开火（人类「顺路拆墙开火线」）：朝向前方有敌人，但射线先撞砖 —— 崩掉那块砖
   * 就能打通射线。只认「整条走廊最多全是砖/空、且至少有一块砖」的情形；
   * 钢墙/基地挡住的不打（浪费弹槽）。
   */
  private breachWorthwhile(player: Tank, dir: Direction): boolean {
    const w = this.world
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    const v = DIR_VECTORS[dir]
    const vertical = dir === 'up' || dir === 'down'
    const maxPx = (OPFIRE_MAX_CELLS + 1) * CELL
    const enemies = this.liveEnemies()
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i]!
      const ecx = e.x + e.w / 2
      const ecy = e.y + e.h / 2
      const fwd = vertical
        ? dir === 'down'
          ? ecy - pcy
          : pcy - ecy
        : dir === 'right'
          ? ecx - pcx
          : pcx - ecx
      const off = vertical ? Math.abs(ecx - pcx) : Math.abs(ecy - pcy)
      // 崩砖开线容许更宽的横向（砖墙有厚度，子弹擦着墙角也能穿）
      if (fwd <= 0 || fwd > maxPx || off > CELL * TURNFIRE_LATERAL_CELLS) continue
      // 沿射线每 4px 采样一次（子弹口径量级），统计遮挡
      let bricks = 0
      let bad = false
      const steps = Math.max(1, Math.ceil(fwd / 4))
      for (let s = 1; s <= steps; s++) {
        const t = (s / steps) * fwd
        const px = pcx + v.dx * t
        const py = pcy + v.dy * t
        if (px < 0 || px >= GRID * CELL || py < 0 || py >= GRID * CELL) {
          bad = true
          break
        }
        const ter = w.tileMap.get(Math.floor(px / CELL), Math.floor(py / CELL))
        if (ter === 'brick') bricks += 1
        else if (ter === 'steel' || ter === 'base') {
          bad = true
          break
        }
      }
      if (!bad && bricks > 0) return true
    }
    return false
  }

  /**
   * 「不着急」判定（用户 2026-12-10：结合道具倒计时）：当前目标道具的剩余寿命，比
   * 「沿现有路线开过去」的预计耗时多出一大截 ⇒ 放开战斗节奏（转向开火放宽 + 站定射击），
   * 换命中与击杀；快消失时照旧抢时间。
   * 拿不到剩余寿命（非 PICKUP / 目标格上没有存活道具）⇒ 不放宽。
   */
  /**
   * 道具余量（拍）= 剩余寿命 − 沿现有路线开过去的预计耗时。
   * `+Infinity` = 拿不到（非 PICKUP / 目标格附近没有存活道具）⇒ 不放宽也不催。
   */
  private itemSlackTicks(): number {
    const g = this.goals[this.goalIdx]
    if (!g || g.type !== GOAL_PICKUP) return Number.POSITIVE_INFINITY
    const c = this.goalCell
    if (!c) return Number.POSITIVE_INFINITY
    // 道具像素位置不一定落在目标格正中心（可能偏半格），按**最近的存活道具**认，容差 2 格。
    let bestDist = Number.POSITIVE_INFINITY
    let lifeMs = 0
    for (let i = 0; i < this.world.powerUps.length; i++) {
      const pu = this.world.powerUps[i]!
      if (!pu.alive) continue
      const pc = tankCell(pu as unknown as Tank)
      const d = Math.abs(pc.col - c.col) + Math.abs(pc.row - c.row)
      if (d < bestDist) {
        bestDist = d
        lifeMs = pu.lifeTimer
      }
    }
    if (bestDist > 2) return Number.POSITIVE_INFINITY
    const lifeTicks = Math.max(0, (POWERUP_TIMEOUT_MS - lifeMs) / TICK_MS)
    return lifeTicks - this.path.length * ROUTE_TICKS_PER_CELL
  }

  /**
   * 基地急救（`baseRescue`）：HUNT 期间把「已经贴到基地、且朝向指着基地」的敌车插到队首。
   *
   * 三条自我约束：① 只重排**已有目标集**里的车（不引入新目标，避免和 Stage 2 的调度语义打架）；
   * ② 目标不是「被跟踪的那辆」才动，插完给 90 拍冷却（防止两辆同时威胁时来回抖）；
   * ③ 只在 HUNT 槽上生效（SHOOT/DEFEND 有自己的语义）。
   */
  /**
   * 基地威胁兜底（`huntBaseFallback`）：当前目标远离基地（或没有目标）、而有一辆车已经贴到基地
   * 射界上时，把它作为 HUNT 目标插到队首。
   *
   * 依据（2026-12-12 人类目标回放臂）：g138 标签空档时 `trk=-/st=-` 干等，565 从 (2,24) 走到
   * (4,24) 拆家（玩家在 (10,13) 打不到）；g129 标签一直咬 921（远离基地），855 在 (5,24) 拆家。
   * 这两段不是「贴脸无射界」，是**目标流本身没覆盖 exec 世界的基地威胁**。
   */
  /** 诊断/外接目标层：基地威胁兜底是否正在生效（生效期间外部目标注入应让位）。 */
  get baseFallbackActive(): boolean {
    return this.world.frame < this.baseFallbackAt
  }

  /**
   * 基地挨打 ⇒ 打开回防窗口（`BASE_ALERT_TICKS`）。
   *
   * 只看 `world.baseHp` 的变化（纯读，零 RNG）；新关卡把血量回满不会误触。
   * 回防判据本身在 `maybeBaseFallback` 里用 `alert` 放宽。
   */
  private updateBaseAlert(): void {
    if (!this.baseAlertOn) return
    const hp = this.world.baseHp
    if (this.baseHpSeen < 0) {
      this.baseHpSeen = hp
      return
    }
    if (hp < this.baseHpSeen) {
      this.baseHpSeen = hp
      this.baseAlertUntil = this.world.frame + this.baseAlertTicks
    }
  }

  private maybeBaseFallback(): void {
    if (!this.huntBaseFallback) return
    // 高价值道具（freeze/bomb/fence）已在 6 格内：取消基地兜底 120 拍锁，让目标层 PICKUP 接管。
    {
      const pl = this.world.player
      if (pl && pl.alive) {
        const pcc = tankCell(pl)
        for (let i = 0; i < this.world.powerUps.length; i++) {
          const pu = this.world.powerUps[i]!
          if (!pu.alive) continue
          if (pu.type !== 'freeze' && pu.type !== 'bomb' && pu.type !== 'fence') continue
          const col = Math.floor((pu.x + pu.w / 2) / CELL)
          const row = Math.floor((pu.y + pu.h / 2) / CELL)
          if (Math.abs(col - pcc.col) + Math.abs(row - pcc.row) <= 6) {
            this.baseFallbackAt = -999999
            return
          }
        }
      }
    }
    if (this.world.frame < this.baseFallbackAt) return
    const bp = this.world.tileMap.getBasePos()
    if (!bp) return
    const bc = (bp.x / CELL) | 0
    const br = (bp.y / CELL) | 0
    /** 基地刚挨打：放宽下面四个门（目标数 / 严格判据 / 环墙 / 半径与朝向）。 */
    const alert = this.baseAlertOn && this.world.frame < this.baseAlertUntil
    // 只给**稀疏目标集**（主+副槽 1–2 个）用前瞻判据；快照式 3–4 目标走**严格判据**。
    // 放宽到 4 目标却用前瞻判据实测会插队 955（g29：7 格、朝下但隔环墙）⇒ 玩家被 938 挡在 (10,21)
    // 400 拍、基地被 1040 拆。所以这两道门只对「前瞻」判据生效。
    if (!alert && this.goals.length > this.huntBaseFallbackWideGoals) return
    const strict =
      !alert && this.huntBaseFallbackStrict && this.goals.length > this.huntBaseFallbackMaxGoals
    if (!alert && ringBricksLeft(this.world) > this.huntBaseFallbackRing) return
    // 先用「预测前进方向会架到基地射界」的前瞻威胁（`baseAheadThreat`，覆盖 g129 的 855：
    // 它沿 col 16 南下，离基地 12 格时还没进入 base 行，但预测轨迹会进）。
    // 半径**不放大**（旧版硬编码 16）：g29 的 955 在 16 格外的预测路径上，插队后玩家被三车
    // 围在 (15,20) 到死（`tmp/ab/trace-g29b`）⇒ 用 `huntBaseAheadCells`（缺省 12）。
    const radius = alert
      ? Math.max(this.baseAlertDist, this.huntBaseFallbackDist)
      : this.huntBaseFallbackDist
    let threat: Tank | null = null
    let best = Infinity
    if (!strict) {
      threat = this.baseAheadThreat(Math.max(this.huntBaseAheadCells, radius))
      if (threat) {
        const c = centerCell(threat)
        best = Math.abs(c.col - bc) + Math.abs(c.row - br)
      }
    }
    if (!threat) {
      for (let i = 0; i < this.world.allTanks.length; i++) {
        const e = this.world.allTanks[i]!
        if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
        const ec = (e.x / CELL) | 0
        const er = (e.y / CELL) | 0
        const d = Math.abs(ec - bc) + Math.abs(er - br)
        if (d > radius) continue
        if (alert) {
          // 挨打窗口：只要求「离基地够近」，不再要求它此刻朝基地（预警时间 1150 拍，早一拍叫回来更值）。
          if (d < best) {
            best = d
            threat = e
          }
          continue
        }
        const shoots = this.cellShootsBase(ec, er)
        if (strict) {
          // 严格判据：必须「当前就能直射基地」，或已经贴到 ≤3 格。
          if (!shoots && d > 3) continue
        } else {
          const lane = laneAhead(this.world, e)
          if (!shoots && lane !== 'base' && lane !== 'ring' && d > 3) continue
        }
        if (d < best) {
          best = d
          threat = e
        }
      }
    }
    if (!threat) return
    const tracked =
      this.trackedId === null ? undefined : this.world.allTanks.find((t) => t.id === this.trackedId)
    if (tracked && tracked.alive) {
      const tc = (tracked.x / CELL) | 0
      const tr = (tracked.y / CELL) | 0
      // 当前目标已经在基地附近（≤`huntBaseFallbackTrackedDist` 格）⇒ 它自己就是威胁，不插队。
      if (Math.abs(tc - bc) + Math.abs(tr - br) <= this.huntBaseFallbackTrackedDist) return
    }
    const c = centerCell(threat)
    const goal: GoalTokenLike = {
      type: GOAL_HUNT,
      targetKind: 2,
      slot: 1,
      cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
      matchKey: matchKeyOf(threat.aiState?.level, !!threat.bonus, c.col, c.row),
      trackId: threat.id,
      // 兜底必须**抢在 SHOOT 前面**：rankOf(SHOOT) < rankOf(HUNT)，同 priority 时 SHOOT 先执行，
      // 实测基地在 SHOOT 段里被拆（g154：set=[SHOOT,HUNT,HUNT]，基地 70→0）。
      priority: 1,
    }
    // **守家兜底要带 DEFEND 语义**：目标集里本来就有 DEFEND（注入的 DEFEND+NAVIGATE 等）且这辆车
    // **此刻真的在打基地**（裸奔弹道 / 已架在能直射基地的格上）时，这支 HUNT 是「封弹道」HUNT，
    // 站位必须走 `defendStanceCell`（封弹道 / 基地带 + 能打到威胁）。
    // 只按「集里有 DEFEND」判会过度收窄：g0/g10/g121/g125（倒数 1000 拍接管）里威胁只是逼近基地、
    // 还没架好，通用追车站位能先手打死；换成守位反而把车从击杀位拉走，基地掉得更快。
    // g154（倒数 1000 拍接管）是真案例：玩家站在底行敌车**北侧**追，敌车沿底行直射基地，
    // 70 → 0 只用 60 拍（人类同窗原地挡住并反杀）。
    let setDefend = false
    for (let i = 0; i < this.goals.length; i++) {
      if (this.goals[i]!.type === GOAL_DEFEND) {
        setDefend = true
        break
      }
    }
    if (
      setDefend &&
      (laneAhead(this.world, threat) === 'base' ||
        this.cellShootsBase((threat.x / CELL) | 0, (threat.y / CELL) | 0))
    ) {
      goal.defend = true
    }
    this.baseFallbackAt = this.world.frame + 120
    this.setGoals([goal, ...this.goals])
  }

  private maybeRescueBase(): void {
    if (!this.baseRescue || this.baseRescueCd > 0) return
    const type = this.goals[this.goalIdx]?.type ?? GOAL_NONE
    if (type !== GOAL_HUNT) return
    // 只在环墙已经吃紧时才救（否则「贴到基地 4 格」几乎是常态，插队会打乱清场节奏）。
    if (ringBricksLeft(this.world) > 10) return
    let threat: Tank | null = null
    let threatGoal: GoalTokenLike | null = null
    let bestDist = Infinity
    for (let i = 0; i < this.goals.length; i++) {
      const g = this.goals[i]!
      if (g.type !== GOAL_HUNT || g.trackId === undefined) continue
      const t = this.world.allTanks.find((x) => x.id === g.trackId)
      if (!t || !t.alive || t.spawnTimer > 0) continue
      const c = centerCell(t)
      const dB = Math.abs(c.col - BASE_POS.col) + Math.abs(c.row - BASE_POS.row)
      if (dB > 3) continue
      const v = DIR_VECTORS[t.dir]
      const toCol = Math.sign(BASE_POS.col - c.col)
      const toRow = Math.sign(BASE_POS.row - c.row)
      const facingBase = (v.dx !== 0 && v.dx === toCol) || (v.dy !== 0 && v.dy === toRow)
      if (!facingBase) continue
      if (dB < bestDist) {
        bestDist = dB
        threat = t
        threatGoal = g
      }
    }
    if (!threat || !threatGoal || this.trackedId === threat.id) return
    const rest = this.goals.filter((g) => g !== threatGoal)
    this.setGoals([threatGoal, ...rest], this.ticksLeft)
    this.baseRescueCd = 90
    this.stats.baseRescues += 1
  }

  /**
   * 「原地守线」候选（`huntHoldCell`）：玩家当前格值多少分（同一把尺子 = `face * faceScale`）。
   *
   * 三档：
   *   · **现在就能打** ⇒ 满档 `3 * faceScale`（等同背击价值，但路程为 0 ⇒ 实际最强）；
   *   · **目标 d 拍后会横穿我某条射线**（`crossWaitFor`，上限 `HOLD_MAX_TICKS`）⇒
   *     `3 * faceScale * (1 − d / HOLD_MAX_TICKS)` 线性递减；
   *   · 打不到也等不到 ⇒ 0（不参与，回落到原来的「追目标周围站位」）。
   *
   * 依据见 `types.GoalControllerOptions.huntHoldCell`（g58/g94 人类一步未动）。
   */
  private holdCandidate(
    player: Tank,
    enemy: Tank,
    faceScale: number,
  ): { cell: { col: number; row: number }; score: number } | null {
    const full = 3 * faceScale
    if (hasShotSolution(this.world, player, enemy)) {
      return { cell: tankCell(player), score: full }
    }
    // 「目标 d 拍后会与我同列/同行」——**只判车体几何，不做弹道预测**。
    // 弹道模型（`crossWaitFor`）在 15 格外的横向目标上会判「不可能」（子弹飞 60 拍、
    // 目标 28 拍后就出线），但人类照样站住打，因为敌人进列之后是可以打中的
    // （`hunt1-g58-t854`：人类在 col 2 等 120 拍，目标走到 col 1 时一枪）。判据错在
    // 「要求提前量正好」，人类要的只是「它进我的列」。
    // ⚠ 只有「很快会进列」才值得守：判据放宽到 140 拍时，全量 hunt1 完成率从 95.0% 崩到
    // **59.5%**（大量场景站住等一个 100 拍后才经过的目标，而那时也未必打得到）。
    const HOLD_WAIT_TICKS = 24
    const d = this.holdIncomingTicks(player, enemy)
    if (d <= 0 || d > HOLD_WAIT_TICKS) return null
    const score = full * 0.6 * (1 - d / HOLD_WAIT_TICKS)
    if (score <= 0) return null
    return { cell: tankCell(player), score }
  }

  /**
   * 目标沿当前速度前进，多少拍后其车体会与我的 2×2 车体**同列或同行**（= 可开火）。
   * 返回 0 = 不会来（静止/背向）；> 0 = 进入重叠的拍数（已重叠算 1）。
   */
  private holdIncomingTicks(player: Tank, enemy: Tank): number {
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    const ecx = enemy.x + enemy.w / 2
    const ecy = enemy.y + enemy.h / 2
    const halfX = (player.w + enemy.w) / 2
    const halfY = (player.h + enemy.h) / 2
    const enter = (c: number, v: number, target: number, half: number): number => {
      if (Math.abs(v) < 0.05) return Math.abs(c - target) <= half ? 1 : 0
      // |c + v·t − target| ≤ half ⇒ t ∈ [(target−half−c)/v, (target+half−c)/v]
      const t1 = (target - half - c) / v
      const t2 = (target + half - c) / v
      const lo = Math.min(t1, t2)
      const hi = Math.max(t1, t2)
      if (hi < 0) return 0
      return lo <= 0 ? 1 : lo
    }
    const tx = enter(ecx, enemy.vx, pcx, halfX)
    const ty = enter(ecy, enemy.vy, pcy, halfY)
    const vals = [tx, ty].filter((v) => v > 0)
    if (vals.length === 0) return 0
    return Math.min(...vals)
  }

  /** 本帧「HUNT 目标只有一辆」（`huntSoloTune` 的门控键，逐帧缓存）。 */
  /** 「直行到头可抵达直射位」判据见 `defend-threat.ts::downLaneFiringThreat`（目标层/站位层单一来源）。 */

  /**
   * **拦截承诺**（用户口径 2026-12-14）：一旦判定「拦截某辆贴边南下车」，记住它的 id；
   * 在它存活且仍满足 `edgeInterceptThreat` 期间，即使 `tracked` 临时切到别的车，也保持拦截位。
   * 解除条件只有两个：目标死 / 判据不再成立（含它已开到底行、或已转开）。
   *
   * **实测（x185 整局）**：记忆半单独 −2 胜（135→133），且没有修好 g26/g138 ——
   * g26 首个分叉 k=4896 时玩家 **hp=191 满血**，两臂只差 1 格（`p=11,21` vs `p=12,22`），
   * 所以「残血被流弹收掉」这条推断在 g26 上不成立，真正原因是 1 格差异沿确定性仿真放大 3000+ 拍。
   * 因此记忆半**缺省关**（`RULE_EDGE_HOLD=1` 开），只有「发现」半进默认工作点。
   */
  private edgeInterceptCell(player: Tank, enemy: Tank): Cell | null {
    // 门与目标层**同一个**（`edgeGateOpen` + `edgeInterceptThreat`）：标记 / 截击位同开同关。
    if (!edgeGateOpen(this.world)) return null
    let target: Tank | null = null
    // 当前 tracked 合格就接它；否则找「全场最贴基地的合格车」。
    if (edgeInterceptThreat(this.world, player, enemy)) target = enemy
    if (!target) {
      // 一手能收的跟踪目标优先于「发现」远处预威胁：g106 k=293 玩家正上方压着底行
      // 残血车 841（35 HP，一发即死），DEFEND 注入后却去截右侧 (25,11) 的下行车，
      // 站位跳到 (24,20)，26 拍后基地被拆（人类先把 841 收掉再转）。
      if (enemy.alive && enemy.hp <= player.damage) return null
      let bestD = Infinity
      for (let i = 0; i < this.world.allTanks.length; i++) {
        const t = this.world.allTanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (!edgeInterceptThreat(this.world, player, t)) continue
        const d = dBaseOf(t)
        if (d < bestD) {
          bestD = d
          target = t
        }
      }
    }
    if (!target) return null
    const ec = Math.floor(target.x / CELL)
    const er = Math.floor(target.y / CELL)
    const pc = tankCell(player)
    const row = Math.max(pc.row, er + 4)
    if (row < 1 || row > GRID - 2) return null
    if (!isPassable(this.world.tileMap, ec, row, false)) return null
    const walk = walkDistField(this.world.tileMap, pc, 24)
    const dWalk = walk[row * GRID + ec]!
    if (dWalk < 0) return null
    return { col: ec, row }
  }

  private faceScaleFor(player: Tank, enemy: Tank): number {
    void enemy
    void player
    return this.soloHuntActive() ? 8 : this.huntFaceWeight
  }

  private soloHuntActive(): boolean {
    if (!this.huntSoloTune) return false
    if (this.soloHuntFrame === this.world.frame) return this.soloHuntCached
    let hunt = 0
    for (let i = 0; i < this.goals.length; i++) if (this.goals[i]!.type === GOAL_HUNT) hunt += 1
    this.soloHuntFrame = this.world.frame
    this.soloHuntCached = hunt <= 1
    return this.soloHuntCached
  }

  /** 空间目标：顺路/转向开火只对这些目标生效（SHOOT/HUNT 站定对枪、CARVE 拆墙另算）。 */
  private spatialGoal(type: number): boolean {
    return type === GOAL_PICKUP || type === GOAL_NAVIGATE || type === GOAL_DEFEND
  }

  /**
   * HUNT「平行伴行」判定（A/B，见 `types.GoalControllerOptions.huntEscort`）：
   * 玩家处于目标行进方向的**旁侧走廊**（横向 ≤2 格、纵向 −6..+2）⇒ 停走伴行，
   * 由 `tryDirectFire` 按冷却节奏打侧击/背击。走廊外（被甩开/超前太多）才回追击。
   */
  private escortHold(player: Tank, enemy: Tank): boolean {
    const ec = centerCell(enemy)
    const pc = centerCell(player)
    const u = DIR_VECTORS[enemy.dir]
    const dx = pc.col - ec.col
    const dy = pc.row - ec.row
    const along = dx * u.dx + dy * u.dy
    const perp = Math.abs(dx * u.dy - dy * u.dx)
    return perp <= 2 && along >= -6 && along <= 2
  }

  /** 场上存活、已落地的敌人（转向开火不考虑生成中的：子弹穿过去、打不死的对手不值得回头）。 */
  private liveEnemies(): Tank[] {
    const out: Tank[] = []
    const tanks = this.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (t.alive && t.allegiance === 'enemy' && t.spawnTimer <= 0) out.push(t)
    }
    return out
  }

  /**
   * 侧/背方向的最佳命中概率（`aim.shotSolution` 口径，与 SHOOT 的选解一致）。
   * 距离/横向门与顺路开火同口径：≤ `OPFIRE_MAX_CELLS` 格、横向 ≤0.75 格 —— 这是
   * 「值得为它偏离路线」的代价上限。
   */
  private sideShotProb(player: Tank, enemies: Tank[], dir: Direction): number {
    return this.sideShotBest(player, enemies, dir).prob
  }

  /**
   * 同 `sideShotProb`，额外返回贡献最大概率的那个敌人的**纵向距离**（px）——
   * 触发门好区分「贴身威胁（值得为它打断收尾）」与「远处机会球（路短就别回头）」。
   */
  /** 敌车中心是否离当前路径 ≤ `ROUTE_CLEAR_CELLS` 格（「正挡在路上」）。 */
  private onRoute(player: Tank, e: Tank): boolean {
    const ec = tankCell(e)
    let col = Math.floor(player.x / CELL)
    let row = Math.floor(player.y / CELL)
    const path = this.path
    for (let i = 0; i < path.length; i++) {
      const v = DIR_VECTORS[path[i]!]
      col += v.dx
      row += v.dy
      if (Math.abs(col - ec.col) + Math.abs(row - ec.row) <= ROUTE_CLEAR_CELLS) return true
    }
    return false
  }

  private sideShotBest(
    player: Tank,
    enemies: Tank[],
    dir: Direction,
  ): { prob: number; dist: number; score: number } {
    const bv = player.bulletSpeed
    if (!(bv > 0)) return { prob: 0, dist: Infinity, score: 0 }
    const vertical = dir === 'up' || dir === 'down'
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    // g93：转向开火前用转弯后炮口位置再校验一次移动目标拦截解（仅贴脸解；含弹带地形）。
    const mv = DIR_VECTORS[dir]
    const mx = pcx + mv.dx * (player.w / 2)
    const my = pcy + mv.dy * (player.h / 2)
    let best = 0
    let bestDist = Infinity
    let bestScore = 0
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i]!
      const ecx = e.x + e.w / 2
      const ecy = e.y + e.h / 2
      const fwd = vertical
        ? dir === 'down'
          ? ecy - pcy
          : pcy - ecy
        : dir === 'right'
          ? ecx - pcx
          : pcx - ecx
      if (fwd <= 0 || fwd > OPFIRE_MAX_CELLS * CELL) continue
      const off = vertical ? Math.abs(pcx - ecx) : Math.abs(pcy - ecy)
      if (off > CELL * TURNFIRE_LATERAL_CELLS) continue
      const s = shotSolution(this.world, pcx, pcy, bv, e, dir)
      if (!s || !(s.prob > 0)) continue
      if (
        s.tick <= TURN_MUZZLE_GATE_TICKS &&
        interceptTickAt(this.world, mx, my, bv, e, dir, true) < 0 &&
        interceptTickAt(this.world, mx, my, bv, e, dir, false) < 0
      )
        continue
      const score = this.routeClear && this.onRoute(player, e) ? s.prob * ROUTE_CLEAR_BONUS : s.prob
      if (score > bestScore) {
        best = s.prob
        bestDist = fwd
        bestScore = score
      }
    }
    return { prob: best, dist: bestDist, score: bestScore }
  }

  /**
   * 边角互卡脱离方向：优先请求方向的反方向，其次选离致卡敌车更远的可行方向
   * （地形可走、转向会生效、不因垂直轴 snap 撞进坦克）。返回 null = 无可走方向。
   */
  private cornerAwayDir(player: Tank, hazard: Tank, alreadyOverlapping: boolean): Direction | null {
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    const ax = pcx - (hazard.x + hazard.w / 2)
    const ay = pcy - (hazard.y + hazard.h / 2)
    const step = Math.max(0.5, player.speed)
    const opp = this.moveDir ? OPPOSITE[this.moveDir] : null
    let best: Direction | null = null
    let bestScore = -Infinity
    for (const dir of AIM_DIRS) {
      if (!turnWillCommit(this.world, player, dir)) continue
      if (pixelStepBlocked(this.world, player, dir, step)) continue
      if (!alreadyOverlapping) {
        if (snappedOverlapTank(this.world, player, dir)) continue
        if (snappedStepOverlapTank(this.world, player, dir, step)) continue
      }
      const v = DIR_VECTORS[dir]
      const away = v.dx * ax + v.dy * ay
      if (!(away > 0)) continue
      const score = (dir === opp ? 1_000_000 : 0) + away
      if (score > bestScore) {
        bestScore = score
        best = dir
      }
    }
    return best
  }

  /**
   * 特殊处理 player 与敌车边角互卡：
   *   · 未重叠但本拍移动的垂直轴 snap 会 snap 进敌车边角（g93 k=920）⇒ 取消这次转向，
   *     改向远离/反方向移动，避免引擎先 snap 再拒走造成的永久 AABB 重叠死锁；
   *   · 已经重叠 ⇒ 向远离敌车方向退出（给引擎一个脱离请求）。
   */
  private applyCornerUnlock(player: Tank): void {
    const overlap = overlappingTank(this.world, player)
    if (overlap) {
      const away = this.cornerAwayDir(player, overlap, true)
      if (away) {
        this.forceMove(away)
        this.replanTimer = 0
      }
      return
    }
    const md = this.moveDir
    if (md === null) return
    const hazard = snappedOverlapTank(this.world, player, md)
    if (!hazard) return
    const away = this.cornerAwayDir(player, hazard, false)
    if (away) {
      this.forceMove(away)
      this.replanTimer = 0
    } else {
      this.moveDir = null
      this.heldDir = null
      this.heldTicks = 0
      this.firing = false
    }
  }

  /**
   * 被敌车顶住又打不到它时的侧移：取「垂直于当前期望方向」的两侧，
   * 优先**离目标更近**的那一侧；要求能立刻走（地形自由 + 没车 + 转向冷却允许）。
   */
  private sidestepAround(player: Tank, dir: Direction): Direction | null {
    const perp: [Direction, Direction] =
      dir === 'up' || dir === 'down' ? ['left', 'right'] : ['up', 'down']
    const goal = this.goalCell
    const here = tankCell(player)
    const distTo = (d: Direction): number => {
      if (!goal) return 0
      const v = DIR_VECTORS[d]
      return Math.abs(here.col + v.dx - goal.col) + Math.abs(here.row + v.dy - goal.row)
    }
    const ok = (d: Direction): boolean =>
      stepStatus(this.world, player, d) === 'free' &&
      !tankBlockingStep(this.world, player, d) &&
      turnWillCommit(this.world, player, d)
    const a = ok(perp[0]) ? perp[0] : null
    const b = ok(perp[1]) ? perp[1] : null
    if (!a && !b) return null
    if (a && b) return distTo(a) <= distTo(b) ? a : b
    return a ?? b
  }

  /**
   * 触发转向开火：**本拍开火就绪** + 侧/背最佳概率过门 + 这一转会被引擎接受
   * （`turnWillCommit`；冷却内的转头会被回退并 halt，只会白耗一拍）。
   * 前向不在内 —— 那是 `opportunisticFire` 的事。
   */
  private beginTurnFire(player: Tank, pathDir: Direction): boolean {
    if (this.turnFireCooldown > 0) return false
    if (!fireReady(this.world, player)) return false
    // 收尾段不回头：剩几格时 13 拍的代价占比最大（1× 预算下直接 timeout）。
    if (this.path.length < TURNFIRE_MIN_PATH_CELLS) return false
    // 正前方不是「自由通行」时（贴墙/拆砖/被敌车堵住）更不需要回头：此时每一拍前进都金贵，
    // 而且阻挡逻辑本身就会沿路径方向开火。g96 类长走廊堵车就是被这一发拖掉的。
    if (stepStatus(this.world, player, pathDir) !== 'free') return false
    if (tankBlockingStep(this.world, player, pathDir)) return false
    const facing = player.dir
    const live = this.liveEnemies()
    // DEFEND 赶路期间不为无基地威胁的敌人转头（与 tryDirectFire 同口径）。
    const enemies = this.defendingOnTheWay(player)
      ? live.filter((e) => isDefendThreat(this.world, e))
      : live
    let bestDir: Direction | null = null
    let bestProb = 0
    let bestScore = 0
    let bestDist = Infinity
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const dir = AIM_DIRS[i]!
      if (dir === facing) continue
      if (baseInLine(this.world, player, dir)) continue
      const m = muzzleOf(player, dir)
      if (shootClassAt(this.world, m.x, m.y, dir) !== 'shoot') continue
      if (!turnWillCommit(this.world, player, dir)) continue
      const s = this.sideShotBest(player, enemies, dir)
      // 比分数（挡路目标有倍率），门槛仍用真实命中概率。
      if (s.score > bestScore) {
        bestScore = s.score
        bestProb = s.prob
        bestDist = s.dist
        bestDir = dir
      }
    }
    if (!bestDir || bestProb < this.turnFireMinProb) return false
    // 「结合道具倒计时」（用户 2026-12-10）：道具快消失（余量 ≤ 阈值）时**全速赶路**，
    // 不回头、不站定；道具还早时这里不干预（不急捡 ≠ 必须赶路）。
    if (this.slackCombat) {
      const slack = this.itemSlackTicks()
      if (Number.isFinite(slack) && slack <= SLACK_COMBAT_TICKS) return false
    }
    // 收尾段不回头，除非是贴身威胁（≤2 格）：13 拍的代价在路短时占比最大。
    // （`TURNFIRE_MIN_PATH_RELAXED` 实测无收益，不用；宽松只用于「不着急」的余量判定。）
    const minPath = bestDist <= 2 * CELL ? 0 : TURNFIRE_MIN_PATH_CELLS
    if (this.path.length < minPath) return false
    this.turnFireDir = bestDir
    this.turnFireTicks = TURNFIRE_HOLD_TICKS
    this.turnFireFired = false
    this.stats.turnFires += 1
    return true
  }

  /**
   * 转头状态：保持侧/背朝向；射线仍过门才开火（敌人可能已溜走）。
   * 期满（≥ 转向冷却）后清空并强制重规划 —— 下一拍 `drive()` 会请求原路径方向，
   * 若引擎冷却还没完就 halt 到冷却结束，等于「等 cooldown 结束后再转回」。
   */
  private holdTurnFire(player: Tank): void {
    const dir = this.turnFireDir!
    this.forceMove(dir)
    const live = this.liveEnemies()
    const enemies = this.defendingOnTheWay(player)
      ? live.filter((e) => isDefendThreat(this.world, e))
      : live
    if (
      !baseInLine(this.world, player, dir) &&
      shootClassAt(this.world, muzzleOf(player, dir).x, muzzleOf(player, dir).y, dir) === 'shoot' &&
      this.sideShotProb(player, enemies, dir) >= this.turnFireMinProb &&
      !this.dodgedShotHitsBase(player, dir)
    ) {
      this.firing = true
      this.turnFireFired = true
    }
    // 打完即收：立刻回到路径方向。引擎在转向冷却内会拒绝这次换向并把坦克 halt
    // （`SimulationCombat.applyTurnCooldown`），直到冷却结束才真的转回 —— 正好是
    // 「等转向 cooldown 结束后再转回」，而侧移只剩这一两拍的几像素。
    if (this.turnFireRelease && this.turnFireFired) {
      this.endTurnFire()
      return
    }
    this.turnFireTicks -= 1
    if (this.turnFireTicks <= 0) this.endTurnFire()
  }

  /** 结束转头：清空朝向状态、进冷却、强制重规划（偏离路径后旧首步不可信）。 */
  private endTurnFire(): void {
    this.turnFireDir = null
    this.turnFireTicks = 0
    this.turnFireFired = false
    this.turnFireCooldown = TURNFIRE_COOLDOWN_TICKS
    this.replanTimer = 0
  }

  /** SHOOT 兜底用：某方向对场上任一敌人的最高 `blindShotScore`（敌人必须在该方向前方）。 */
  private blindScoreFor(player: Tank, enemies: Tank[], dir: Direction): number {
    let score = 0
    for (const enemy of enemies) {
      const s = blindShotScore(this.world, player, enemy, dir)
      if (s > score) score = s
    }
    return score
  }

  /**
   * 冷却 `delay` 拍后，这一方向还有没有**预判解**（敌人按当前速度先走 delay 拍再开火）。
   * 用于转向的两发视野：下一发仍能在另一方向打预判枪时，不必现在为小优势转头。
   */
  private futureLeadScore(player: Tank, enemies: Tank[], dir: Direction, delay: number): number {
    const m = muzzleOf(player, dir)
    if (shootClassAt(this.world, m.x, m.y, dir) !== 'shoot') return 0
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    const bv = player.bulletSpeed
    if (!(bv > 0)) return 0
    let best = 0
    for (const enemy of enemies) {
      if (!enemy.alive || enemy.allegiance !== 'enemy' || enemy.spawnTimer > 0) continue
      const speed = Math.hypot(enemy.vx, enemy.vy)
      if (speed <= 0.05) {
        // 静止目标：delay 后位置不变，只验证冻结解。
        if (interceptTickAt(this.world, pcx, pcy, bv, enemy, dir, true, delay) >= 0)
          best = Math.max(best, 0.5)
        continue
      }
      const hit = interceptTickAt(this.world, pcx, pcy, bv, enemy, dir, false, delay)
      if (hit < 0) continue
      const total = delay + hit
      if (total > AIM_HORIZON_TICKS) continue
      const prob = hit <= AIM_PREDICT_MAX_TICKS ? 1 : leadProbability(this.world, enemy, total)
      if (hit > AIM_PREDICT_MAX_TICKS && prob < this.leadMinProb) continue
      if (prob > best) best = prob
    }
    return best
  }

  /** 四向里找一个最近的横穿交会点（当前朝向没有解时用；转向也在这一步决定）。 */
  private crossWaitBest(player: Tank, enemies: Tank[]): { dir: Direction; d: number } | null {
    let best: { dir: Direction; d: number } | null = null
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const dir = AIM_DIRS[i]!
      const d = this.crossWaitFor(player, enemies, dir)
      if (d > 0 && (!best || d < best.d)) best = { dir, d }
    }
    return best
  }

  /**
   * 横穿时机（2026-12-10）：敌人矩形近边横穿当前射线时，子弹刚好飞到的「应开火拍」。
   *
   * 解析算 `tEnter`（近边到射线的垂直距离 / 横向速度），减去子弹从炮口飞到近边的 `tFly`；
   * 若 `0.75 ≤ tEnter−tFly ≤ CROSS_WAIT_MAX_TICKS`，就返回应等的拍数。用一次
   * `interceptTickAt(..., delay)` 验证「等 d 拍再打」真有解，再用 `leadProbability`
   * 排除「敌人先撞墙」的假交会点。**不推进 World、不模拟 AI**，只读当前位置/速度/地形。
   */
  private crossWaitFor(player: Tank, enemies: Tank[], dir: Direction, limit = -1): number {
    const m = muzzleOf(player, dir)
    if (shootClassAt(this.world, m.x, m.y, dir) !== 'shoot') return 0
    const bv = player.bulletSpeed
    if (!(bv > 0)) return 0
    const vertical = dir === 'up' || dir === 'down'
    const sign = dir === 'up' || dir === 'left' ? -1 : 1
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    const rayPerp = vertical ? pcx : pcy
    const muzzleAlong = vertical ? m.y : m.x
    const trk =
      this.trackedId === null ? undefined : this.world.allTanks.find((t) => t.id === this.trackedId)
    // 底行/基地区廊的横向威胁：防御期禁 solo 长等（80 拍 crossWait），但**一枪可收的残血目标**
    // 保留长等（等它横穿射线那一发）。依据：x202 尾 1500 g170/g159 等；g91 尾 1000 等。
    const laneSuppress =
      trk !== undefined &&
      trk.alive &&
      this.currentGoalDefend() &&
      (trk.dir === 'left' || trk.dir === 'right') &&
      (() => {
        const lane = laneAhead(this.world, trk)
        return (
          lane === 'base' ||
          lane === 'ring' ||
          bottomRowLaneThreat(this.world.tileMap, trk, this.world.frame)
        )
      })()
    const keepWound = trk !== undefined && trk.alive && trk.hp <= player.damage
    const soloLong = this.soloHuntActive() && (!laneSuppress || keepWound)
    let best = 0
    for (const enemy of enemies) {
      if (!enemy.alive || enemy.allegiance !== 'enemy' || enemy.spawnTimer > 0) continue
      const perpV = vertical ? enemy.vx : enemy.vy
      if (Math.abs(perpV) < 0.05) continue
      const enemyPerp = vertical ? enemy.x + enemy.w / 2 : enemy.y + enemy.h / 2
      // 车宽不是零：敌人矩形**近边**进入射线就算交会开始。用两个边求进入拍，
      // 只取中心穿过会漏掉「先进入、后过中心」的大半窗口（初版 6,803 次调用仅 5 个候选）。
      const halfPerp = (vertical ? enemy.w : enemy.h) / 2 + 2
      const tA = (rayPerp - (enemyPerp - halfPerp)) / perpV
      const tB = (rayPerp - (enemyPerp + halfPerp)) / perpV
      const tEnter = Math.min(tA, tB)
      // 进入拍可以很远：真正要等的是 `d = tEnter − 弹飞行`，只要等待 ≤ MAX 就值得。
      const soloMax = 80
      const waitSpan =
        limit > 0 ? limit : soloLong ? Math.max(this.crossWaitMax, soloMax) : this.crossWaitMax
      if (!(tEnter > 0 && tEnter <= waitSpan + soloMax)) continue
      const enemyAlong = vertical ? enemy.y + enemy.h / 2 : enemy.x + enemy.w / 2
      const halfAlong = (vertical ? enemy.h : enemy.w) / 2
      // 子弹到达的是矩形近边，不是中心。
      const nearAlong = enemyAlong - sign * halfAlong
      const dist = (nearAlong - muzzleAlong) * sign
      if (!(dist > 0)) continue
      const d = tEnter - dist / bv
      // 不到一拍就正常开火；太远不值得站住等。
      const waitMax =
        limit > 0 ? limit : soloLong ? Math.max(this.crossWaitMax, soloMax) : this.crossWaitMax
      if (!(d >= 0.75 && d <= waitMax)) continue
      const dd = Math.max(1, Math.round(d))
      if (best > 0 && dd >= best) continue
      const hit = interceptTickAt(this.world, pcx, pcy, bv, enemy, dir, false, dd)
      if (hit < 0) continue
      const total = dd + hit
      if (total > AIM_HORIZON_TICKS) continue
      if (leadProbability(this.world, enemy, total) < this.leadMinProb) continue
      best = dd
    }
    return best
  }

  private drive(player: Tank): void {
    this.moveSrc = 'drive'
    const world = this.world
    const goal = this.goalCell
    if (!goal) return
    const cell = tankCell(player)
    const goalType = this.goals[this.goalIdx]?.type ?? GOAL_NONE

    // CARVE：砖破了就算完成，不必再把车开进洞里（3 面墙的预算里这步每面浪费 ~10–20 拍）。
    if (goalType === GOAL_CARVE && !isBrick(world, goal.row, goal.col)) {
      completeGoal(this)
      if (this.goalCell) {
        this.depth += 1
        try {
          this.drive(player)
        } finally {
          this.depth -= 1
        }
      }
      return
    }

    // 目标已进入 2×2 足迹 ⇒ 完成，弹槽（弹槽后立刻用新目标重算）。
    // SHOOT/HUNT/ATTACK 是实体攻击目标：到达站位/敌人格不算完成，击杀才算（SHOOT 2026-12-12 起）。
    if (
      goalType !== GOAL_SHOOT &&
      goalType !== GOAL_HUNT &&
      goalType !== GOAL_ATTACK &&
      goal.col >= cell.col &&
      goal.col <= cell.col + 1 &&
      goal.row >= cell.row &&
      goal.row <= cell.row + 1
    ) {
      completeGoal(this)
      if (this.goalCell) {
        this.depth += 1
        try {
          this.drive(player)
        } finally {
          this.depth -= 1
        }
      }
      return
    }

    // SHOOT/HUNT 在射线上时直接开火；两者都打到击杀才算完成（SHOOT 是持续射击，不是单发）。
    if (this.tryDirectFire(player, goalType)) return
    // 冰冻期 HUNT（用户口径 2026-12-17 g20 二次回放）：当前能打到目标就不换位；
    // 例外 = 沿炮口方向（始终朝向目标）前进一格且距离目标/下一目标/道具缩短。
    if (this.world.freezeTimer > 0 && (goalType === GOAL_HUNT || goalType === GOAL_ATTACK)) {
      const tr =
        this.trackedId === null
          ? undefined
          : this.world.allTanks.find((t) => t.id === this.trackedId && t.alive)
      if (tr && this.freezeDrive(player, tr)) return
    }
    // 贴脸无射界（`huntNoLosStep`）：连续无解且目标是近家威胁 ⇒ 找相邻一格有射界就挪。
    if (goalType === GOAL_HUNT && this.huntNoLosStep && this.noSolRun >= 8) {
      if (this.noLosStepTowardThreat(player)) return
    }

    // SHOOT：**人类能开的枪，执行器也开**（2026-12-10 用户裁定）。
    // 关键约束来自引擎：`SimulationCombat` 在「本拍请求的转向被拒」时会
    // **直接取消玩家的这一次开火**（`!turnAccepted && isPlayer ⇒ return`）。
    // 所以只有「朝向已经对」的那一发能真正打出去；朝向不对的拍只转向、不开火。
    // 诊断：就绪+firing 却没发出子弹 ~1,012 拍，全部是这类被取消的枪。
    if (goalType === GOAL_SHOOT) {
      this.stats.shootTicks += 1
      const enemies = this.world.allTanks.filter(
        (t) => t.alive && t.allegiance === 'enemy' && t.spawnTimer <= 0,
      )
      const facing = player.dir
      const fm = muzzleOf(player, facing)
      const canFireFacing =
        !baseInLine(this.world, player, facing) &&
        shootClassAt(this.world, fm.x, fm.y, facing) === 'shoot'
      const facingScore = canFireFacing ? this.blindScoreFor(player, enemies, facing) : -1
      // 先把四向都评出来：当前朝向能打不代表它是最值得打的方向。人类会为明显更好的
      // 火线先转（64 个转向片段里执行器 42 个一次没转）。
      let bestDir: Direction | null = null
      let bestScore = -1
      for (let i = 0; i < AIM_DIRS.length; i++) {
        const dir = AIM_DIRS[i]!
        if (baseInLine(this.world, player, dir)) continue
        const m = muzzleOf(player, dir)
        if (shootClassAt(this.world, m.x, m.y, dir) !== 'shoot') continue
        const score = this.blindScoreFor(player, enemies, dir)
        if (this.shootMinScore > 0 && score < this.shootMinScore) continue
        if (score > bestScore) {
          bestScore = score
          bestDir = dir
        }
      }
      const facingEligible =
        !this.shootSolutionOnly &&
        canFireFacing &&
        (this.shootMinScore <= 0 || facingScore >= this.shootMinScore)
      // 两发视野：冷却后另一方向还有预判解 ⇒ 下一发还能打它，当前不必为小优势转头；
      // 没有 ⇒ 下一发可能只剩盲射，更愿意现在把这一发用在更优方向。
      let nextLeadElsewhere = 0
      if (facingEligible) {
        const cooldownTicks = Math.max(1, Math.round((player.nextFireInterval ?? 0) / TICK_MS))
        for (let i = 0; i < AIM_DIRS.length; i++) {
          const dir = AIM_DIRS[i]!
          if (dir === facing) continue
          const v = this.futureLeadScore(player, enemies, dir, cooldownTicks)
          if (v > nextLeadElsewhere) nextLeadElsewhere = v
        }
      }
      const turnAdvantage =
        SHOOT_TURN_ADVANTAGE * (nextLeadElsewhere > 0 ? SHOOT_NEXT_LEAD_KEEP : SHOOT_NEXT_LEAD_TAKE)
      const betterElsewhere =
        !!bestDir &&
        bestDir !== facing &&
        facingScore > 0 &&
        bestScore >= facingScore * turnAdvantage
      if (facingEligible && !betterElsewhere) {
        this.setMove(null)
        this.shootIdleRun = 0
        this.firing = !this.shootFireGate || this.fireGate(player, facing, enemies)
        return
      }
      // **预测车道**（`shootRouteFace`）：没有射击解时，把炮口摆到「敌方路线最先拐进来」的那条道。
      // 放在 blind 转向之前——否则「随便哪个方向有车」会先把炮口拽走，预测永远轮不到。
      if (this.shootRouteFace) {
        const rd = this.routeLaneDir(player, enemies)
        if (rd && rd !== facing) {
          this.setMove(rd)
          return
        }
      }
      if (bestDir && bestDir !== facing) {
        this.setMove(bestDir)
        return
      }
      // 只从「有解」路径开火：转向/清火线/空闲转向仍然做，但**不再盲射兜底**。
      // 例外：**入口预射**（`shootSprayAim + shootPreFireEntry`）是「有时机的枪」——
      // 敌车 2–5 格横向、正朝我这条道拐，且它进带的拍 ≈ 弹飞到那一列的拍（±2），
      // 人类空带枪 62% 就是这一类（命中 27%）。它与盲射的区别是**有交会拍验证**。
      if (this.shootSolutionOnly) {
        if (
          this.shootSprayAim &&
          this.shootPreFireEntry &&
          !baseInLine(this.world, player, facing)
        ) {
          const m0 = muzzleOf(player, facing)
          if (
            shootClassAt(this.world, m0.x, m0.y, facing) === 'shoot' &&
            this.preFireEntry(player, facing, enemies)
          ) {
            this.setMove(null)
            this.firing = !this.shootFireGate || this.fireGate(player, facing, enemies)
            return
          }
        }
        if (this.shootCarve) {
          const cd0 = this.carveLaneDir(player, enemies)
          if (cd0 && cd0 !== facing) {
            this.setMove(cd0)
            return
          }
        }
        if (this.shootIdleFace) {
          const idle0 = this.openLaneDir(player, enemies)
          if (idle0 && idle0 !== facing) {
            this.stats.idleFaces += 1
            this.setMove(idle0)
            return
          }
        }
        this.stats.silentNoLane += 1
        this.stats.shootIdleTicks += 1
        this.setMove(null)
        return
      }
      // **朝最近威胁压枪**（`shootAimNearest`）：没有精确解时，转到「最近敌车横向最贴」的
      // 通车车道再放，而不是朝当前朝向的空走廊放。人类空带枪 62% 打的是横向 2–3 格的车。
      if (this.shootAimNearest) {
        const pick = this.nearestLaneDir(player, enemies)
        if (pick) {
          if (pick !== facing) {
            this.setMove(pick)
            return
          }
          this.setMove(null)
          this.firing = !this.shootFireGate || this.fireGate(player, facing, enemies)
          return
        }
      }
      // SHOOT 压制射击（A/B 2026-12-13）：车道通、车在车道带里 ⇒ 不等精确解，按冷却开火。
      if (
        (this.shootSpray || this.shootSprayAim) &&
        (!this.shootSprayNorthOnly || facing === 'up') &&
        !baseInLine(this.world, player, facing)
      ) {
        const fm2 = muzzleOf(player, facing)
        const clear = shootClassAt(this.world, fm2.x, fm2.y, facing) === 'shoot'
        // `shootSprayAim`：空走廊只在「敌车 ≤ lead 拍内进我这条车道」时才放（打入口）。
        const nearOk =
          this.shootSprayNear <= 0 ||
          this.nearLaneEnemy(player, facing, enemies, this.shootSprayNear)
        const ready = this.shootSprayAim
          ? clear &&
            nearOk &&
            (this.shootPreFireEntry
              ? this.preFireEntry(player, facing, enemies)
              : this.enemyEnteringSoon(player, facing, enemies, this.shootSprayLead))
          : clear && nearOk
        if (ready) {
          this.setMove(null)
          this.firing = !this.shootFireGate || this.fireGate(player, facing, enemies)
          return
        }
      }
      // SHOOT 清火线（用户口径 2026-12-13）：四向都没有射击解、但某一向只隔砖、砖后这条
      // 车道里有敌车 ⇒ 先凿开。人类首个 SHOOT 段 68.9 拍照样带 CARVE 标签。
      if (this.shootCarve) {
        const cd = this.carveLaneDir(player, enemies)
        if (cd) {
          if (cd === facing) {
            this.setMove(null)
            this.firing = !this.shootFireGate || this.fireGate(player, facing, enemies)
            return
          }
          this.setMove(cd)
          return
        }
      }
      // 空闲转向开放走廊（A/B 2026-12-13）：没有射击解、朝向还被砖挡着 ⇒ 转到一条通的车道。
      if (this.shootIdleFace) {
        const idleDir = this.openLaneDir(player, enemies)
        if (idleDir && idleDir !== facing) {
          this.stats.idleFaces += 1
          this.setMove(idleDir)
          return
        }
      }
      this.stats.silentNoLane += 1
      this.stats.shootIdleTicks += 1
      // 空转 N 拍后靠拢（2026-12-12 A/B，缺省关）：站死等敌人进线 = 把基地让出去。
      if (this.shootIdleClose > 0 && enemies.length > 0) {
        this.shootIdleRun += 1
        if (this.shootIdleRun >= this.shootIdleClose) {
          let near = enemies[0]!
          let nd = Infinity
          for (let i = 0; i < enemies.length; i++) {
            const e = enemies[i]!
            const d = Math.abs(e.x - player.x) + Math.abs(e.y - player.y)
            if (d < nd) {
              nd = d
              near = e
            }
          }
          const dx = near.x + near.w / 2 - (player.x + player.w / 2)
          const dy = near.y + near.h / 2 - (player.y + player.h / 2)
          const pref: Direction =
            Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'down' : 'up'
          this.setMove(this.safeStep(player, pref))
          return
        }
      }
      // **像素级对齐站位格**（`shootAlignPx`，A/B）：SHOOT 的「站位格」现在只当评分参考——
      // 车停在「第一次能开火」的地方，`drive()` 从不走到格上。实测（x202 · 1798 段 · 段首
      // 注入人类站位）规则与人类的像素位置中位差 **30.7px**、行/列中位错 **1 格**；把车摆到
      // 人类那一格后，同一段命中 1.34 → **1.80**/段（击杀 0.46 → 0.59）。所以「站到位」本身
      // 就是射击效率的一部分。这里只在**这一拍没有射击解**时挪（有解先打，不误战机）。
      if (this.shootAlignPx && goal && !player.moving) {
        const dx = goal.col * CELL - player.x
        const dy = goal.row * CELL - player.y
        const dir: Direction | null =
          Math.abs(dx) > 4
            ? dx > 0
              ? 'right'
              : 'left'
            : Math.abs(dy) > 4
              ? dy > 0
                ? 'down'
                : 'up'
              : null
        if (dir && !pixelStepBlocked(this.world, player, dir)) {
          this.stats.alignSteps += 1
          this.setMove(dir)
          return
        }
      }
      // 2026-12-10 站位 A/B：窗口内换位持续负收益（无预算 1,677 / 24 拍 1,614 / 延迟 1,643
      // vs 原地 1,724），故恢复原地 HOLD。四向转向仍保留（上面 AIM_DIRS 循环）。
      this.setMove(null)
      return
    }

    // HUNT 像素对齐（`huntPixelAlign`）：连续无射击解时，把炮口挪到「能打通的那一列/行」。
    // 两种目标：① 站位格已被 2×2 覆盖但像素偏差 > 4px（`hunt-g7-t4624`：覆盖 (0,5)、
    // 停在 x=29.8px、炮口落进 col 1 的墙里）；② `pickStance` 全线无解（stanceCell 为空或
    // 退化成敌人格）⇒ 直接按**目标的列/行**对齐（人类贴左墙 x=0 向上打）。
    // 上限 `ALIGN_MAX_TICKS` 拍，避免贴墙后仍无解时无限顶墙。
    // 只对「基本静止」的目标对齐：移动目标要的是追击，钉住对齐会让它跑掉
    // （2026-12-12 实测：hunt1 有 4 段从 114 拍完成变成 480 拍超时，目标全是快车）。
    const alignTarget =
      this.trackedId !== null ? this.world.allTanks.find((t) => t.id === this.trackedId) : undefined
    const alignTargetStill =
      !alignTarget ||
      Math.hypot(alignTarget.vx, alignTarget.vy) <= 0.3 ||
      // 基地残血 + 南下直击威胁：即使敌车在动，也要把炮口对齐到能开火的那一列/行（g13 0:06：
      // 停在格右边 1px、弹带压着钢墙打不到，只能看着它南下拆家）。
      (this.world.baseHp > 0 &&
        this.world.baseHp <= 70 &&
        alignTarget.alive &&
        southLanePriorityThreat(this.world, alignTarget))
    if (this.huntPixelAlign && alignTargetStill && goalType === GOAL_HUNT && this.noSolRun >= 6) {
      if (this.alignRun < ALIGN_MAX_TICKS) {
        const st = this.stanceCell
        const c0 = Math.floor(player.x / CELL)
        const c1 = Math.floor((player.x + player.w - 1) / CELL)
        const r0 = Math.floor(player.y / CELL)
        const r1 = Math.floor((player.y + player.h - 1) / CELL)
        const covered = !!st && st.col >= c0 && st.col <= c1 && st.row >= r0 && st.row <= r1
        const tracked =
          this.trackedId !== null
            ? this.world.allTanks.find((t) => t.id === this.trackedId)
            : undefined
        const aimCell = covered
          ? st
          : st === null && tracked && tracked.alive
            ? centerCell(tracked)
            : null
        if (aimCell) {
          const dx = aimCell.col * CELL - player.x
          const dy = aimCell.row * CELL - player.y
          const dir: Direction | null =
            Math.abs(dx) > 4
              ? dx > 0
                ? 'right'
                : 'left'
              : Math.abs(dy) > 4
                ? dy > 0
                  ? 'down'
                  : 'up'
                : null
          // 「按目标列/行对齐」这条必须先证明「对齐之后真能打通」——否则它会把正常绕路的车
          // 拽去顶墙（首版实测：hunt1 有 4 段从「114 拍完成」变成「480 拍超时」，damage 全是 0）。
          // 两条分支都要求「对齐后真能打通」：只按「已覆盖」就强制对齐会把正常追击的车钉住
          // （2026-12-12 实测：hunt1 有 4 段从 114 拍完成变成 480 拍超时）。
          const verify = !tracked || !dir || this.alignedShotExists(player, tracked, dir)
          // ⚠ 这里必须用**像素级**判定：`stepStatus` 是整格（32px）探测，
          // x=28.8 向左一步会被判 hard（整格到 −3.2 越界），而引擎实际是 1px/拍移动，
          // 那一小段完全合法 —— 这正是 `hunt-g7-t4624` 里「对齐被自己的整格探测挡掉」的死因。
          if (dir && verify && !pixelStepBlocked(this.world, player, dir)) {
            this.setMove(dir)
            this.stats.alignSteps += 1
            this.alignRun += 1
            return
          }
        }
      }
      this.alignRun = 0
    } else if (this.noSolRun === 0) {
      this.alignRun = 0
    }

    // 转向开火（用户 2026-12-10「pickup 路上顺手开火」②）：空间目标行进途中，
    // 侧面/背面火线出现大概率命中的敌人 ⇒ 转头开枪；保持到转向冷却结束再转回原方向。
    // 只对 PICKUP/NAVIGATE/DEFEND 生效（SHOOT/HUNT/CARVE 各有自己的开火与走位逻辑）。
    if (this.turnFireDir) {
      if (!this.spatialGoal(this.goals[this.goalIdx]?.type ?? GOAL_NONE) || this.carveCell) {
        // 目标换了/进拆墙：立即作废，且不进冷却（不是「打了一发」）。
        this.turnFireDir = null
        this.turnFireTicks = 0
        this.turnFireFired = false
      } else {
        this.holdTurnFire(player)
        return
      }
    }

    // CARVE 语义：目标格是砖 ⇒ A* 只能导到它旁边；到位后对着砖开火，砖破了自然进得去。
    if (this.carveCell) {
      const c = this.carveCell
      const dr = c.row - cell.row
      const dc = c.col - cell.col
      // 拆墙**不看距离**（用户 2026-12-10）：砖只要在 2×2 车身正前方的火线带里就开火，
      // 子弹会一直飞到第一个障碍。旧版「2 格内才开火」把远处同线的砖留到走到跟前才打，
      // 多面墙的预算全花在接近上。
      const inColBand = c.col >= cell.col && c.col <= cell.col + 1
      const inRowBand = c.row >= cell.row && c.row <= cell.row + 1
      const alignedDir: Direction | null = inColBand
        ? dr < 0
          ? 'up'
          : dr > 1
            ? 'down'
            : null
        : inRowBand
          ? dc < 0
            ? 'left'
            : dc > 1
              ? 'right'
              : null
          : null
      if (alignedDir) {
        this.moveDir = alignedDir
        this.moveSrc = 'align'
        if (isBrick(world, c.row, c.col) && !baseInLine(world, player, alignedDir)) {
          this.firing = true
          this.stats.carves += 1
        }
        return
      }
    }

    // HUNT「火线覆盖」局部搜索（`huntLocalCover`，A/B 缺省关）：只在「停 / 四向 1 格」里
    // 挑「下一发更有价值」的动作，不向目标/站位长距离移动。五向都覆盖不到才回退原逻辑。
    if (this.huntLocalCover && goalType === GOAL_HUNT && !this.carveCell && !this.turnFireDir) {
      const act = this.localCoverAction(player)
      if (act === 'stay') {
        this.setMove(null)
        return
      }
      if (act) {
        this.setMove(act)
        return
      }
    }

    // HUNT「平行伴行」（A/B，缺省关）：已在目标旁侧走廊 ⇒ 停走伴行，
    // 开火交给上面的 `tryDirectFire`（冷却好、射线够到就打；人类连招的「并行→侧击/背击」）。
    if (this.huntEscort && goalType === GOAL_HUNT) {
      const tracked = this.world.allTanks.find((t) => t.id === this.trackedId)
      if (tracked && tracked.alive && this.escortHold(player, tracked)) {
        this.setMove(null)
        return
      }
    }

    // 路径消费口径：**进新格才 shift 一步**。
    const enteredNewCell =
      !this.lastCell || this.lastCell.col !== cell.col || this.lastCell.row !== cell.row
    if (enteredNewCell) {
      const prev = this.lastCell
      const stepDir = this.path[0]
      // G1 bug 修（gemini P0-3）：只有「新格 == 上一格 + path[0]」才是沿路走了一步。
      // dodge 横移 / 滑墙的格变化不能消耗路径首步，否则未走的那一步被静默丢掉，
      // 之后沿错位路径顶墙（配 replanEvery=30 时 30 拍才自愈）。偏离 ⇒ 立即重规划。
      const followedPath =
        prev !== null &&
        stepDir !== undefined &&
        cell.col === prev.col + DIR_VECTORS[stepDir].dx &&
        cell.row === prev.row + DIR_VECTORS[stepDir].dy
      if (followedPath) this.path.shift()
      else if (prev !== null) this.replanTimer = 0
      this.lastCell = cell
      this.stuck = 0
    } else if (this.moveDir !== null) {
      this.stuck += 1
      // 出口被堵（贴墙/贴角/被地形卡住）：先重规划；长时间没进展就判不可达、弹槽。
      // 没有这条，路径永不变短 ⇒ 停在原地直到超时（2026-12-08 实测：3000 拍也不动）。
      if (this.stuck === 40) this.replanTimer = 0 // 触发 mustReplan
      if (this.stuck >= 120) {
        this.stats.unreachable += 1
        this.stats.switches += 1
        this.stuck = 0
        advanceGoal(this)
        return
      }
    }
    this.replanTimer -= 1
    const revision = world.tileMap.revision
    const mustReplan =
      this.path.length === 0 ||
      this.plannedGoalSeq !== this.goalSeq ||
      this.plannedRevision !== revision ||
      this.replanTimer <= 0
    if (mustReplan) {
      const detour = this.detourCell
      const ok = this.replan(cell, detour ?? goal, detour !== null)
      if (!ok) {
        // 顺路目的地不可达：丢掉这次顺路，本拍不走（下一拍按主线重规划），不动主线目标。
        this.setDetour(null)
        this.path = []
        return
      }
      this.plannedGoalSeq = this.goalSeq
      this.plannedRevision = revision
      this.replanTimer = this.replanEvery
      this.lastCell = cell
    }
    if (this.path.length === 0) {
      const tr =
        this.trackedId === null
          ? undefined
          : this.world.allTanks.find((t) => t.id === this.trackedId)
      if (
        (goalType === GOAL_HUNT || goalType === GOAL_SHOOT) &&
        this.noSolRun >= 6 &&
        process.env.RULE_UNLOCK !== '0'
      ) {
        const calm = basePressure(this.world, this.world.allTanks, 40) < 1
        const step = calm ? this.unlockStep(player, tr) : null
        if (step) {
          this.setMove(step)
          return
        }
      }
      return
    }

    let dir = this.path[0]!

    // 冰冻期转向 snap 对齐（用户口径 2026-12-17 g20 0:05）：A* 的格坐标是 floor(x/CELL)，
    // 但引擎在转向拍把垂直轴 snap 到 16 倍数。刚进新格不足半格就拐弯会被 snap 回上一列/行
    // （g20 k=312：左行 0.6px 就转南 → snap 回砖列、朝砖开火浪费冷却）。先沿旧轴多走半格对齐。
    if (this.world.freezeTimer > 0 && (goalType === GOAL_HUNT || goalType === GOAL_ATTACK)) {
      if (dir === 'up' || dir === 'down') {
        const snapCol = Math.floor((Math.round(player.x / CELL) * CELL) / CELL)
        if (snapCol !== cell.col) {
          const ad: Direction = snapCol > cell.col ? 'left' : 'right'
          // 只在 snap 会把车拽回「刚离开的那格」（逆着当前行进方向）时继续多走半格对齐。
          if (
            ad === player.dir &&
            !pixelStepBlocked(this.world, player, ad, Math.max(0.5, player.speed))
          ) {
            this.setMove(ad)
            return
          }
        }
      } else {
        const snapRow = Math.floor((Math.round(player.y / CELL) * CELL) / CELL)
        if (snapRow !== cell.row) {
          const ad: Direction = snapRow > cell.row ? 'up' : 'down'
          if (
            ad === player.dir &&
            !pixelStepBlocked(this.world, player, ad, Math.max(0.5, player.speed))
          ) {
            this.setMove(ad)
            return
          }
        }
      }
    }

    // HUNT 进线时机门（`huntLaneGate`）：下一步的新前缘在「马上要开火」的敌车轴线上、而原地
    // 安全 ⇒ 停一拍等它把这一枪打出去。只停不改向（改向会把路径拽偏，见 `huntLaneHold`）。
    if (this.huntLaneGate && goalType === GOAL_HUNT && !this.carveCell && !this.turnFireDir) {
      if (this.huntLaneHold(player, dir)) {
        this.huntLaneHoldRun += 1
        this.stats.huntLaneHolds += 1
        this.setMove(null)
        if (this.opportunisticFire(player)) this.firing = true
        return
      }
    }
    this.huntLaneHoldRun = 0

    // 提前规避（threat.ts）：先算出本拍真正要迈的方向 —— 路径首步的落点若与敌弹时间
    // 对齐，就换成「仍朝目标、落点安全」的可行方向；**不停步**（停步会被子弹追上来，
    // 也把预算烧光）。用户口径：看到炮弹会落在前进位置就要提前绕开。
    // 只对空间目标（PICKUP/NAVIGATE/DEFEND）生效：HUNT/CARVE 的走位是它们各自的
    // 战术逻辑（拦截/凿墙），临时换步会打断节奏、烧完成率。
    if (
      this.threatStep &&
      (this.spatialGoal(goalType) || (this.threatStepHunt && goalType === GOAL_HUNT))
    )
      dir = this.safeStep(player, dir)

    // 一步横向脱离火线（laneStep）：本拍要迈进的新格在近处敌方枪口射线上 ⇒ 改走一个
    // 垂直方向（新格不在火线、不远离目标、落点安全）。只改一步，路径下一拍重规划接管。
    if (this.laneStep && this.spatialGoal(goalType) && !this.carveCell && !this.turnFireDir) {
      const alt = this.laneStepDir(player, dir)
      if (alt !== null) dir = alt
    }

    // 安全切入（2026-12-18 g35 录像）：非 DEFEND 阶段（含终局侧翼）按地图上炮弹方向/速度
    // 检查这一步的轨迹；会被击中就不进火线，改走安全方向，无安全方向则短暂停住。
    let tracked: Tank | undefined
    if (this.trackedId !== null) {
      const ts = world.allTanks
      for (let i = 0; i < ts.length; i++) {
        if (ts[i]!.id === this.trackedId) {
          tracked = ts[i]
          break
        }
      }
    }
    const safetyMove =
      this.safeEntry &&
      goalType === GOAL_HUNT &&
      !this.carveCell &&
      !this.turnFireDir &&
      !this.shielded(player) &&
      world.freezeTimer <= 0 &&
      (this.endgameFlankActive(player, tracked) ||
        (!this.inDefendPeriod() && tracked !== undefined && this.stanceFace <= 1))
    if (safetyMove) {
      if (stepWouldBeHit(world, player, dir)) {
        this.safeEntryHoldRun += 1
        const alt = this.pickSafeEntryDir(player, dir, goal)
        if (alt !== null) {
          dir = alt
          this.replanTimer = 0
          this.safeEntryHoldRun = 0
        } else if (this.safeEntryHoldRun <= 24) {
          this.setMove(null)
          if (this.opportunisticFire(player)) this.firing = true
          return
        } else {
          this.safeEntryHoldRun = 0
        }
      } else {
        this.safeEntryHoldRun = 0
      }
    }

    // 选位开火（fireStep）：当前朝向打不到、邻格能打到 ⇒ 先走那一格（1 步微调，不停车）。
    if (
      this.fireStep &&
      this.spatialGoal(goalType) &&
      !this.carveCell &&
      !this.turnFireDir &&
      this.itemSlackTicks() > SLACK_COMBAT_TICKS
    ) {
      const alt = this.fireStepDir(player, dir)
      if (alt !== null) dir = alt
    }

    // 交火站定（holdFire）：人类看到正前方敌人会停下来把这一段打完（550 片段实测
    // `aim_stand` 段平均 32.2 拍、段后 60 拍命中密度是移动拍的 4.5×），我们此前只在
    // **被挡**时被动开火。
    //
    // 第一版要求「触发时就绪」，结果 550 场景零触发 —— hard 玩家冷却 810ms ≈ 49 拍，
    // 而执行器整段平均只有 90 拍，`fireReady` 在前 49 拍恒 false（`tmp/probe-holdfire.ts`：
    // lane 7.7% 拍、ready 0/653）。人类 `aim_stand` 平均 32 拍 < 冷却 49 拍，
    // 说明**一段站定就是等这一枪**。所以触发用「再等 ≤HOLD_FIRE_MAX_TICKS 拍就能打」
    // （`cdLeft`），不看当前是否已就绪；打出这一枪即收，不长站。
    if (this.holdFire && this.spatialGoal(goalType) && !this.carveCell && !this.turnFireDir) {
      const lane = this.forwardEnemyLane(player)
      const cdLeft = this.fireCooldownLeftTicks(player)
      const hfOpen = this.holdFireOpen
      const unsafe = this.holdFireSafe && this.holdFireUnsafe(player)
      const lowSlack = this.holdFireSlackExit && this.itemSlackTicks() <= SLACK_COMBAT_TICKS
      // 只剩两个条件：不朝基地（见 `forwardEnemyLane`）与「还在冷却」。
      // `cdLeft === 0` 不进站定：那一枪交给 `opportunisticFire` 边走边打（停住反而白丢一拍）。
      // `HOLD_FIRE_MAX_TICKS` 仅作安全阀（最多停这么久），不再参与触发门槛。
      const waitOk = cdLeft <= HOLD_FIRE_MAX_TICKS
      const roomOk = hfOpen ? true : this.holdFireRun < HOLD_FIRE_MAX_TICKS
      const wouldHold =
        lane !== null &&
        cdLeft > 0 &&
        !unsafe &&
        !lowSlack &&
        (this.holdFireRun > 0
          ? waitOk && roomOk
          : cdLeft <= HOLD_FIRE_MAX_TICKS &&
            (hfOpen ||
              (this.path.length >= HOLD_FIRE_MIN_PATH_CELLS &&
                this.itemSlackTicks() > SLACK_COMBAT_TICKS)))
      // 掩体停顿（R13）：要站定时，若自己正站在敌人视线里，先走一步到掩体再站
      // （找不到掩体就照旧站定）。只改本拍的一步，下一拍照常重新判断。
      const cover = wouldHold && this.coverStop ? this.coverStepDir(player) : null
      if (cover !== null) {
        this.holdFireRun = 0
        dir = cover
      } else if (wouldHold) {
        this.holdFireRun = this.holdFireRun > 0 ? this.holdFireRun + 1 : 1
        this.setMove(null)
        return
      } else {
        this.holdFireRun = 0
      }
    } else {
      this.holdFireRun = 0
    }

    // 进火线前等安全窗口（laneWait）：下一步要跨进近处敌方枪口射线、而那辆车**马上要开枪**
    // （cd ≤ LANE_WAIT_CD_MAX）⇒ 先在原地等它把这一枪打出去，再跨（人类在路口等一拍）。
    // 等不到窗口就照原路跨（`LANE_WAIT_MAX_TICKS` 安全阀），不把预算耗在路口。
    if (
      this.laneWait &&
      this.spatialGoal(goalType) &&
      !this.carveCell &&
      !this.turnFireDir &&
      this.laneGate(player, dir)
    ) {
      this.laneWaitRun += 1
      this.stats.laneWaits += 1
      this.setMove(null)
      if (this.opportunisticFire(player)) this.firing = true
      return
    }
    this.laneWaitRun = 0

    // 站定射击（A/B 臂）：就绪且朝向射线可打 ⇒ 停一拍开火，把「移动中一闪而过的对齐」
    // 变成稳定窗口（人类约 30% 拍在站立射击）。连续停有上限，避免被当成新的「等火线」。
    if (
      this.stopFire &&
      this.spatialGoal(goalType) &&
      !this.carveCell &&
      this.stopRun < STOP_FIRE_MAX_RUN
    ) {
      if (fireReady(this.world, player) && this.opportunisticFire(player)) {
        this.setMove(null)
        this.firing = true
        this.stopRun += 1
        return
      }
    }
    this.stopRun = 0

    // 动态威胁门（threat.ts）：这一步**目的地**若与敌弹时间对齐就停一拍 —— 人类在
    // 火线上是「等一下再走」，不是走出去再闪。连续停有上限，超了就强制走。
    if (this.threatHold && this.stepHoldRun < THREAT_STEP_MAX_HOLDS) {
      const cur = tankCell(player)
      const v = DIR_VECTORS[dir]
      const dc = cur.col + v.dx
      const dr = cur.row + v.dy
      if (
        dc >= 0 &&
        dc < N &&
        dr >= 0 &&
        dr < N &&
        (threatAt(this.world, { col: dc, row: dr }, cur) >= THREAT_BULLET_PENALTY ||
          inEnemyLane(this.world, { col: dc, row: dr }, THREAT_STEP_LANE_CELLS))
      ) {
        this.stats.stepHolds += 1
        this.stepHoldRun += 1
        this.setMove(null)
        return
      }
    }
    this.stepHoldRun = 0

    // 转向开火触发（侧/背面）：只在空间目标跟随路径时评估；进入状态后本拍立即保持朝向。
    if (this.turnFire && this.spatialGoal(goalType) && !this.carveCell) {
      if (this.beginTurnFire(player, dir)) {
        this.holdTurnFire(player)
        return
      }
    }

    // 顺路开火：空间目标（PICKUP / NAVIGATE / DEFEND）在走向目标的路上，朝向线上有敌就顺手打。
    // 只置 `firing`，**不碰 moveDir** —— 走位逻辑一行不变，所以不会引入振荡。
    // HUNT 顺路开火（缺省开）：见 `types.GoalControllerOptions.opfireHunt`。
    const opfireOk =
      goalType !== GOAL_SHOOT &&
      goalType !== GOAL_ATTACK &&
      (goalType !== GOAL_HUNT || this.opfireHunt)
    if (!this.carveCell && opfireOk && this.opportunisticFire(player)) {
      this.firing = true
    }

    // ⓪ 下一步被敌车占住：先开火清路，**继续**走原来的摆位/滑墙逻辑（不要站定等死）。
    //    CARVE 实测旧行为白等 30+ 拍；站定又会让 PICKUP 丢掉绕行机会。
    //
    //    例外：挡路的是**生成动画中的敌人**（`spawnTimer > 0`）—— 子弹穿过去（无敌）、身体照样
    //    阻挡移动 ⇒ 开火和顶进都是白费。此时原地等它落地（最长 ~60 拍），落地后按活敌处理
    //    （开火 + 继续顶/滑）。旧版把它当「没有阻挡」（`tankBlocksStep` 跳过 spawnTimer>0），
    //    于是顶着空转整段预算（g67-k05：304/304 拍卡死，113 拍是生成中）。
    const blocker = tankBlockingStep(world, player, dir)
    if (blocker) {
      if (blocker.spawnTimer > 0) {
        this.setMove(null)
        return
      }
      // 空间目标与攻击目标都**顶住打**：实测「绕行」在 550 个 pickup 场景里掉 1.5pp
      // （99.1%→97.6%，振荡 0→6）—— 绕行改变格位、触发重规划，得不偿失。
      // g67 类「350HP 装甲车打不完预算」是代价问题，不是走位问题。
      //
      // A/B（`blockAim`，缺省关）：挡路的是**已落地敌车且存在射击解**时不开火——
      // 盲射当前朝向会空放（hunt1-g111：正确解在上方，执行器朝右连射 5 枪零命中、
      // 240 拍原地卡死）。原地待命，交给 `tryDirectFire` 按冷却/站位正确开火。
      if (this.blockAim && hasShotSolution(this.world, player, blocker)) {
        this.setMove(null)
        return
      }
      // 死锁分支（2026-12-11）：挡路车**四向都没有射击解**（典型：中间隔着钢墙，子弹打不到它）
      // ⇒ 朝它开火只是把子弹打进墙里。实测 g68-t3852：900 拍 19 发全打钢墙、命中 0、原地不动，
      // 而人类同段 6 发 6 中 268 拍收工。这里改成侧移绕开（只选「能立刻走、且不拉远目标」的一步）。
      if (this.unblockStep && !hasShotSolution(this.world, player, blocker)) {
        // 被敌车顶死/卡角（点模型差 1–2px 判无解）⇒ 用引擎 AABB 弹丸框补一枪，打掉挡路车。
        if (goalType === GOAL_HUNT && blocker.id === this.trackedId && this.motionStall >= 120) {
          // 仅「真的已经 AABB 相交且连续多拍有移动请求却像素未动」才补枪，
          // 普通被挡（差一格）保持原逻辑。
          const ov =
            player.x < blocker.x + blocker.w - 0.5 &&
            player.x + player.w > blocker.x + 0.5 &&
            player.y < blocker.y + blocker.h - 0.5 &&
            player.y + player.h > blocker.y + 0.5
          if (ov) {
            const bx = player.x + player.w / 2
            const by = player.y + player.h / 2
            for (let ai = 0; ai < AIM_DIRS.length; ai++) {
              const d = AIM_DIRS[ai]!
              if (baseInLine(this.world, player, d)) continue
              if (
                interceptTickAt(
                  this.world,
                  bx,
                  by,
                  player.bulletSpeed,
                  blocker,
                  d,
                  true,
                  0,
                  true,
                ) >= 0 &&
                !this.dodgedShotHitsBase(player, d, blocker)
              ) {
                this.forceMove(d)
                this.firing = true
                return
              }
            }
          }
        }
        const side = this.sidestepAround(player, dir)
        if (side) {
          this.setMove(side)
          this.replanTimer = 0
          return
        }
      }
      // 开火方向是**本拍实际提交的方向**（`setMove` 的转向延迟会把 dir 退回旧朝向）：
      // g3 0:41 玩家朝左（紧邻基地），路径首步 up 被挡车触发这一枪，但 `dir` 是 up、
      // `moveDir` 仍是 left ⇒ 子弹沿 left 打出、自己把基地打掉 50 血。
      const fireDir = this.moveDir ?? player.dir
      if (!baseInLine(world, player, fireDir) && !this.dodgedShotHitsBase(player, fireDir))
        this.firing = true
    }

    // ① 摆位 / 贴墙：先问「这一步的新足迹全空吗」，而不是「格中心可通行吗」。
    //    2×2 坦克摆不下时会一直顶着墙（A* 认为可达），必须显式处理。
    const step = stepStatus(world, player, dir)
    if (step === 'hard') {
      // 优先沿路径方向微移：整格探测的 16px 会提前看到 3 列/行外的障碍，但下一个像素是空的
      // （g46-k05：x=111 向左整格碰 col5，向左 2px 仍 free；旧逻辑按「目标在右」反向右移 ⇒
      // 在 x=111..124 之间永久振荡）。脏路走到墙/对齐后自然停，下一拍重规划。
      //
      // 2026-12-10（pickup 配对差距）：探针距离必须等于**本拍真实位移** `player.speed`。
      // 旧值固定 2px 在「差 0.3px 就换格」的 2 格走廊里会探过界（223.67 → 225.67 压到第 3 列），
      // 误判为堵 ⇒ 原地冻结；实测 550 个 pickup 场景完成率 97.5%→98.4%（k10 +5 局），
      // shoot 逐位不变（`DECISIONS §2026-12-10-pixel-probe-equals-step`）。
      if (!pixelStepBlocked(world, player, dir, Math.max(0.5, player.speed))) {
        this.setMove(dir)
        this.replanTimer = 0
        return
      }
      if (slideAlongWall(this, player, cell, dir, goal)) return
      this.stuck += 20 // 四周都摆不下 ⇒ 加速升级到「判不可达、弹槽」
      this.replanTimer = 0
      return
    }

    // ② 砖块连通：要清的是**整条 2 格宽的前缘**，而子弹只走中线那一列 ⇒
    //    「先打中线，再横移一格打另一列，然后进格」（2026-12-08 实测：不清另一列会永远顶着）。
    if (step === 'brick') {
      // `bandFire`：空间目标 + HUNT 的**路径砖步**用 6px 子弹带清前缘；
      // 只有 `step === 'brick'` 才会走到这里（不是正常交火中乱凿），HUNT 学人类用拆墙开道。
      if (carvePlan(this, player, cell, dir, this.spatialGoal(goalType) || goalType === GOAL_HUNT))
        return
    }

    this.setMove(dir)
    // path 的 dir 与 setMove 实际提交方向不一致（转向冷却/方向保持闸退回旧朝向）时，
    // 不能按 dir 的 frontIsBrick 开火：子弹会沿旧朝向飞出（g19 k=1831 左向打钢墙）。
    // 旧朝向自己前缘也有砖（且不在基地弹道）时才允许顺手凿砖。
    const committed = this.moveDir
    if (
      frontIsBrick(world, player, dir) &&
      !baseInLine(world, player, dir) &&
      (committed === dir ||
        (committed !== null &&
          !baseInLine(world, player, committed) &&
          (this.shotAlongHasEnemy(player, committed) ||
            shootClassAt(
              world,
              muzzleOf(player, committed).x,
              muzzleOf(player, committed).y,
              committed,
            ) === 'carve')))
    ) {
      this.firing = true
      this.stats.carves += 1
    }
  }

  /**
   * SHOOT/HUNT 的直接开火：对 4 个朝向都做「子弹飞行 + 敌人匀速预测」的拦截计算，选
   * **命中面最好**且最早命中的方向（背击 > 侧击 > 正面错开半格 > 正面对齐）。
   *
   * · SHOOT：有拦截解就停住/转向打（冷却没好也保持）；
   * · HUNT：冷却没好先继续去站位；
   * · ATTACK（P0 legacy）：按 HUNT。
   * 命中由 `checkHit` 结算。
   */
  /**
   * 目标会闪避这一枪，且炮弹继续沿 dir 会击中基地/环墙 ⇒ 严禁开火（2026-12-18 g87 0:17）。
   * 先按目标当前朝向/速度（`moving` 且 vx/vy≈0 时用 dir×speed 兜底）与我方炮弹速度模拟
   * 匀速拦截：有解 ⇒ 能击中。无解（目标按当前速度会走离弹道）且 `baseOrRingInLine` 显示
   * 炮弹继续飞会先撞基地/环墙 ⇒ true。`enemy` 省略时检查所有存活敌车：任一能击中即 false。
   */
  private dodgedShotHitsBase(player: Tank, dir: Direction, enemy?: Tank): boolean {
    if (!baseOrRingInLine(this.world, player, dir)) return false
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    const bv = player.bulletSpeed
    const misses = (e: Tank): boolean => {
      if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) return true
      let evx = e.vx
      let evy = e.vy
      if (Math.hypot(evx, evy) < 0.05) {
        if (e.moving) {
          const v = DIR_VECTORS[e.dir]
          evx = v.dx * e.speed
          evy = v.dy * e.speed
        } else {
          // 静止目标：静止解存在即能命中。
          return interceptTickAt(this.world, pcx, pcy, bv, e, dir, true) < 0
        }
      }
      return interceptTickAt(this.world, pcx, pcy, bv, e, dir, false, 0, false, evx, evy) < 0
    }
    if (enemy) return misses(enemy)
    const tanks = this.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      if (!misses(tanks[i]!)) return false
    }
    return true
  }

  private tryDirectFire(player: Tank, goalType: number): boolean {
    if (goalType !== GOAL_SHOOT && goalType !== GOAL_HUNT && goalType !== GOAL_ATTACK) return false
    const tracked =
      this.trackedId === null ? undefined : this.world.allTanks.find((t) => t.id === this.trackedId)

    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    let bestDir: Direction | null = null
    let bestScore = -1
    let bestTick = Infinity
    let bestProb = 0
    let bestRank = 0
    let bestStraight = false
    // SHOOT 是「见到谁打谁」：站定对枪时人类会朝任何进入火线的敌车开火，不局限于当前跟踪的那辆
    // （2026-12-10 长片段实测：只打跟踪目标时一段只发 1.4 枪，人类 6 枪）。HUNT 仍只打跟踪目标。
    const targets: Tank[] = []
    // 出生闪烁期也可锁定：DEFEND/HUNT 在出生位威胁基地时立即指向它；开火时刻由下面的
    // `hitAfterSpawnInvuln` 门控制（子弹到达时必须已落地，否则被无敌吞掉）。
    if (tracked && tracked.alive) targets.push(tracked)
    // 用户 13:37 口径：tracked 是基地威胁 ⇒ 一直朝它开火直到死，不切去打别的车
    // （`hunt-g125` 里 855 残血 45 后 97 拍里 exec 朝别处开了 2 枪，就是被别的车抢走了解）。
    const lockedBaseThreat =
      this.baseThreatLock &&
      goalType === GOAL_HUNT &&
      tracked &&
      isDefendThreat(this.world, tracked)
    // 追击南下直射威胁期间「绝不转头开火」：非跟踪/非基地威胁车只允许沿当前炮口朝向
    // 前向开火（预判解仍走完整误差/提前量模型），禁止为它转向。
    const southNoTurn =
      goalType === GOAL_HUNT &&
      // 冰冻期敌人不动、无时间压力：赶路去高优先级目标期间允许转头顺手击杀其它冻住的车。
      this.world.freezeTimer <= 0 &&
      tracked !== undefined &&
      tracked.alive &&
      southLanePriorityThreat(this.world, tracked) &&
      this.playerEnemyDist(player, tracked) >= SOUTH_CHASE_MIN_DIST
    const noTurnEnemy = (enemy: Tank): boolean =>
      southNoTurn &&
      (tracked === undefined || enemy.id !== tracked.id) &&
      !isDefendThreat(this.world, enemy)
    // 基地前瞻威胁锁定（`huntBaseAheadLock`）：有车快架到基地射界 ⇒ 这一枪只考虑它。
    // 不然还会按 face/tick 挑别的车（g125 里 855 残血 45 时 exec 转头去打下降中的 1084）。
    const aheadThreat =
      this.huntBaseAheadLock && goalType === GOAL_HUNT ? this.baseAheadThreat() : null
    if (aheadThreat) {
      targets.length = 0
      targets.push(aheadThreat)
    }
    // DEFEND 南下回防底行威胁期间不为无基地威胁的敌人转头（用户 2026-12-17，g19 回放）：
    // 回防路上 `huntAnyTarget` 会把北/侧方无威胁敌车也塞进 targets，玩家于是掉头停步打它
    // （k=190/239/287 三次回头），回防被拖慢、基地/环墙接连挨打。
    // 只禁“转头”且只限底行威胁的南下赶路：全 DEFEND 范围全禁 -54 胜、仅禁转头 -22 胜。
    const defendTravel =
      this.world.freezeTimer <= 0 &&
      this.defendingBottomRowTravel(player, tracked?.alive ? tracked : undefined)
    const travelDir = defendTravel ? this.travelDirOf(player) : null
    // SHOOT「见到谁打谁」；HUNT 由 `huntAnyTarget` 开关控制（A/B，缺省只打跟踪目标）。
    if (
      !aheadThreat &&
      !lockedBaseThreat &&
      (goalType === GOAL_SHOOT || (goalType === GOAL_HUNT && this.huntAnyTarget))
    ) {
      for (const t of this.world.allTanks) {
        if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
        if (tracked && t.id === tracked.id) continue
        targets.push(t)
      }
    }
    if (targets.length === 0) return false
    for (const enemy of targets) {
      // 目标速度：优先 vx/vy；引擎未写速度但 moving 时用朝向×速度兜底（g87 口径）。
      let evx = enemy.vx
      let evy = enemy.vy
      if (Math.hypot(evx, evy) < 0.05 && enemy.moving) {
        const ev = DIR_VECTORS[enemy.dir]
        evx = ev.dx * enemy.speed
        evy = ev.dy * enemy.speed
      }
      const eSpeed = Math.hypot(evx, evy)
      const forwardOnly =
        defendTravel && (!tracked || enemy.id !== tracked.id) && !isDefendThreat(this.world, enemy)
      const noTurn = noTurnEnemy(enemy)
      for (let i = 0; i < AIM_DIRS.length; i++) {
        const dir = AIM_DIRS[i]!
        if (baseInLine(this.world, player, dir)) continue
        if (forwardOnly && dir !== travelDir) continue
        if (noTurn && dir !== player.dir) continue
        // 冰期转向拍引擎会把垂直轴 snap 到 16 倍数（SimulationCombat.updateMovement）：
        // 用 snap 后的炮位判命中，避免「原地算有解、一转向被 snap 进砖列」浪费冷却。
        let ax = pcx
        let ay = pcy
        if (this.world.freezeTimer > 0) {
          if (dir === 'up' || dir === 'down') ax = Math.round(player.x / CELL) * CELL + player.w / 2
          else ay = Math.round(player.y / CELL) * CELL + player.h / 2
        }
        // 「当面命中」优先（2026-12-10）：把敌人当**静止**目标模拟一遍，能中就说明这一枪
        // 不依赖敌人保持匀速。旧版只按匀速外推解选方向，实测大量「往敌人侧面打空」
        // （敌人正好撞墙反弹 / 只差 1 格没进火线），x121·12k 的 164 次单发失败几乎全是这类。
        // `muzzleAim`：整条链路换引擎口径 —— 弹丸出生点 = `muzzleOf`（左上角）、
        // 命中判定 = AABB（不是中心点进矩形）、地形 = 弹丸矩形覆盖格。
        // 仅换出生点不换判据会同时砍掉真解（`hunt-g125-t6745` 实测全档为负）。
        const muzzle = muzzleOf(player, dir)
        const frozen = this.muzzleAim
          ? interceptTickEngine(
              this.world,
              muzzle.x,
              muzzle.y,
              player.bulletSpeed,
              enemy,
              dir,
              true,
            )
          : interceptTickAt(
              this.world,
              ax,
              ay,
              player.bulletSpeed,
              enemy,
              dir,
              true,
              0,
              this.aimBox,
            )
        const live = this.muzzleAim
          ? interceptTickEngine(
              this.world,
              muzzle.x,
              muzzle.y,
              player.bulletSpeed,
              enemy,
              dir,
              false,
            )
          : interceptTickAt(
              this.world,
              ax,
              ay,
              player.bulletSpeed,
              enemy,
              dir,
              false,
              0,
              this.aimBox,
              evx,
              evy,
            )
        // g93：转弯开火前，贴脸解（≤ TURN_MUZZLE_GATE_TICKS 拍）用转弯后炮口位置
        // （真实出生点 = 车体前缘中心）校验这一发能否命中；通过后仍保留原车体中心口径的
        // tick/prob 排序，避免改变既有转向火力时序。全距离门实测 −41 胜，故只收紧到贴脸解。
        if (dir !== player.dir) {
          const cTick = frozen >= 0 && live >= 0 ? Math.min(frozen, live) : Math.max(frozen, live)
          if (cTick >= 0 && cTick <= TURN_MUZZLE_GATE_TICKS) {
            const tv = DIR_VECTORS[dir]
            const mpx = pcx + tv.dx * (player.w / 2)
            const mpy = pcy + tv.dy * (player.h / 2)
            const mFrozen = interceptTickAt(
              this.world,
              mpx,
              mpy,
              player.bulletSpeed,
              enemy,
              dir,
              true,
              0,
              this.aimBox,
            )
            const mLive = interceptTickAt(
              this.world,
              mpx,
              mpy,
              player.bulletSpeed,
              enemy,
              dir,
              false,
              0,
              this.aimBox,
              evx,
              evy,
            )
            if (mFrozen < 0 && mLive < 0) continue
          }
        }
        // 「当面命中」只有敌人位移 ≤ FROZEN_SAFE_PX 时才安全：子弹飞到前敌人已走出命中框时，
        // 冻结解会打空（人类 80.1% 的瞄准命中率靠的是提前量）。
        const speed = eSpeed
        const frozenSafe = frozen >= 0 && speed * frozen <= FROZEN_SAFE_PX
        let tick = -1
        let straight = false
        let prob = 0
        let muzzleStart = this.muzzleAim
        if (frozenSafe) {
          tick = frozen
          straight = true
          prob = 1
        } else if (live >= 0) {
          // **预测位置必须真站得住**（2026-12-13，x202 末 300 拍 g46）：敌人被顶行边界/墙顶住、
          // 匀速外推会给出一个「穿过墙」的未来位置；模型据此开火 ⇒ 176 发全空、9432 拍超时。
          // 命中时刻的 2×2 足迹落在砖/钢/水/基地上 ⇒ 这个提前量解不成立。
          if (this.leadReachCheck && this.footprintBlocked(enemy, live)) continue
          tick = live
          // 短提前量（≤ `AIM_PREDICT_MAX_TICKS`）一律放行；长提前量用敌人转向设置估概率。
          prob = live <= AIM_PREDICT_MAX_TICKS ? 1 : leadProbability(this.world, enemy, live)
          if (live > AIM_PREDICT_MAX_TICKS && prob < this.leadMinProb) continue
        } else if (frozen >= 0) {
          if (this.dodgedShotHitsBase(player, dir, enemy)) continue
          // 敌人会走出冻结框、又没有匀速解：仍按当面打（低概率），不白丢这一拍。
          tick = frozen
          prob = 0.3
        } else if (this.shootRoutePredict) {
          if (this.dodgedShotHitsBase(player, dir, enemy)) continue
          // **寻路预射**：匀速直线完全无解时，按敌方自己的贪心路线算「它拐进我火线那一拍」。
          // 这是 x202 里「模型无解」那 3,867 发（命中 13.9%，人类同几何 30.2%）的补丁：
          // 人类打的是「这辆车会拐进来」，不是「它现在在哪」。
          const pt = this.routeShotTick(player, enemy, dir)
          if (pt < 0 || pt > this.routeMaxFlight) continue
          tick = pt
          muzzleStart = true
          prob = ROUTE_SHOT_PROB
        } else {
          continue
        }
        // 出生无敌门：命中时刻必须落在 spawnTimer 结束之后（太早开火 = 子弹在无敌期穿过）。
        // 非炮口口径的 `tick` 从车心起算，比真实炮口多飞半个车身 ⇒ 保守减掉这段飞行拍数，
        // 宁可晚 1 拍也不让子弹落在无敌期里。
        const gateTick = muzzleStart
          ? tick
          : tick - (player.w / 2 + 2) / Math.max(0.5, player.bulletSpeed)
        if (!hitAfterSpawnInvuln(enemy, gateTick)) continue
        // 转向稳定门：距离 ≥5 格且它刚转过向 ⇒ 匀速外推不可信，跳过（等它走稳）。
        if (this.shootFireStable > 0 && !frozenSafe && goalType === GOAL_SHOOT) {
          const vS = DIR_VECTORS[dir]
          const ecS = centerCell(enemy)
          const pcS = centerCell(player)
          const alongS = Math.abs(vS.dx !== 0 ? ecS.col - pcS.col : ecS.row - pcS.row)
          const rec = this.enemyDirSince.get(enemy.id)
          const stable = rec ? this.world.frame - rec.since : 999
          if (alongS >= 5 && stable < this.shootFireStable) continue
        }
        // 开火时机门（A/B）：远距离 + 主要横向移动 + 不是当面必中 ⇒ 这一枪不打（等它转成沿线走）。
        if (this.shootFireTiming && !frozenSafe) {
          const v = DIR_VECTORS[dir]
          const ec2 = centerCell(enemy)
          const pc2 = centerCell(player)
          const alongCells = Math.abs(v.dx !== 0 ? ec2.col - pc2.col : ec2.row - pc2.row)
          // 要求「朝我这边走」（沿向速度指向我），不只是「不横穿」：远距离外推对
          // 转身/背离的目标误差最大，5–8 格实测 53% vs 人类 70%+。
          const alongVel = v.dx !== 0 ? enemy.vx * v.dx : enemy.vy * v.dy
          if (alongCells > 4 && alongVel > -speed * 0.7) continue
        }
        const face = hitFaceScore(player, enemy, dir)
        // 用户 2026-12-12 口径「残血一发就死 / 正威胁基地优先级更高」：目标价值乘进命中概率。
        // 旧口径只按 prob/face/tick 排序 ⇒ 在同一段里把三辆厚血车各打掉 105 血、一辆都没杀死
        // （`hunt-g143-t5084` exec hits 5 kills 0，人类 hits 4 kills 1）。
        const worth = this.huntFireWorth
          ? (enemy.hp <= player.damage ? 2 : 1) +
            (() => {
              const lane = laneAhead(this.world, enemy)
              return lane === 'base' || lane === 'ring' ? 2 : 0
            })()
          : this.huntFinishW > 1 && enemy.hp <= player.damage
            ? this.huntFinishW
            : 1
        // 残血收口（A/B `huntWoundW`，缺省 0 = 关）：**≤2 发即死**的车加权 —— 同一段里
        // 我们 bang-bang 换车的证据（末 500 拍 x202，同窗）：命中段均长 1.88 vs 人类 2.23、
        // 单发段 48.3% vs 32.7%、回打旧目标 6.0% vs 2.5%、命中/杀 2.77 vs 2.50。
        // 与 `huntFinishW`（只加「一发即死」）不同：这里把「还差两发」的车也优先，避免半途跳车。
        const hitsLeft = Math.ceil(enemy.hp / Math.max(1, player.damage))
        const wound =
          this.huntWoundW > 0
            ? hitsLeft <= 1
              ? 1 + this.huntWoundW
              : hitsLeft <= 2
                ? 1 + this.huntWoundW / 2
                : 1
            : 1
        const rank =
          prob * worth * wound * (enemy.id === this.trackedId ? 1 + this.huntFocusBias : 1)
        // 主键：估算命中概率 × 目标价值；次键：命中面；三键：更早命中。
        if (
          rank > bestRank ||
          (rank === bestRank && face > bestScore) ||
          (rank === bestRank && face === bestScore && tick < bestTick)
        ) {
          bestRank = rank
          bestStraight = straight
          bestProb = prob
          bestScore = face
          bestTick = tick
          bestDir = dir
        }
      }
    }
    // 引擎 AABB 兜底枪（`fireBox`，A/B 缺省关）：严格模型（弹丸中心点）会漏掉「中心差 1–2px、
    // 4px 弹丸其实擦中」的**当面枪**。只在四向全线无严格解时补一轮，且**只收冻结解**
    // （敌人飞行期位移 ≤ `FROZEN_SAFE_PX`）：放宽提前量枪的命中框会多打预测空枪、还会让车
    // 不再校正火线（整局 121 胜）。站位/对齐/选点仍用严格模型，所以不改变「去哪站」。
    if (!bestDir && this.fireBox) {
      outer: for (let ti = 0; ti < targets.length; ti++) {
        const enemy = targets[ti]!
        const eSpeed = Math.hypot(enemy.vx, enemy.vy)
        const forwardOnly =
          defendTravel &&
          (!tracked || enemy.id !== tracked.id) &&
          !isDefendThreat(this.world, enemy)
        const noTurn = noTurnEnemy(enemy)
        for (let i = 0; i < AIM_DIRS.length; i++) {
          const dir = AIM_DIRS[i]!
          if (baseInLine(this.world, player, dir)) continue
          if (forwardOnly && dir !== travelDir) continue
          if (noTurn && dir !== player.dir) continue
          const fz = interceptTickAt(
            this.world,
            pcx,
            pcy,
            player.bulletSpeed,
            enemy,
            dir,
            true,
            0,
            true,
          )
          const fzGate = fz - (player.w / 2 + 2) / Math.max(0.5, player.bulletSpeed)
          if (fz >= 0 && eSpeed * fz <= FROZEN_SAFE_PX && hitAfterSpawnInvuln(enemy, fzGate)) {
            bestDir = dir
            bestStraight = true
            bestProb = 1
            bestScore = 0
            bestTick = fz
            break outer
          }
        }
      }
    }
    if (bestDir && goalType === GOAL_SHOOT && this.shootFireMaxCells > 0) {
      const cells = (bestTick * player.bulletSpeed) / CELL
      if (cells > this.shootFireMaxCells) bestDir = null
    }
    if (!bestDir) {
      // 横穿时机：现在无解，但敌人 d 拍后会横穿当前射线，且 d 拍后这一枪真有解
      // ⇒ 主动持火，不把这一发换成低概率盲射。
      // `huntWait`（2026-12-11）：把 SHOOT 的「横穿时机」借给 HUNT —— 此刻无解时，
      // 若敌人再走几拍就会横穿**我已有射击解的那条射线**，就站住等它进线，而不是推进贴身。
      // 与已被否决的 `laneWait` 区别：判据要求 `shootClassAt(muzzle) === 'shoot'`（线已经通），
      // 且 `interceptTickAt(..., delay=d)` 证明「等 d 拍再打真有解」，不是笼统的「在开阔地等」。
      const waitOk =
        goalType === GOAL_SHOOT ||
        (goalType === GOAL_HUNT && (this.huntWait || this.soloHuntActive()))
      if (waitOk && this.crossWait && fireReady(this.world, player)) {
        const waitTargets = defendTravel
          ? targets.filter(
              (t) =>
                (tracked !== undefined && t.id === tracked.id) || isDefendThreat(this.world, t),
            )
          : targets
        const best = this.crossWaitBest(player, waitTargets)
        if (best) {
          this.stats.crossWaits += 1
          if (best.dir !== player.dir) {
            this.setMove(best.dir)
            return true
          }
          this.moveDir = null
          this.heldDir = null
          this.heldTicks = 0
          this.firing = false
          return true
        }
      }
      // 没有精确拦截解，但「差半格 + 射线通」⇒ 按人类对枪的方式先打一发（保守 p=0.3）。
      // 这条是 2026-12-10 shoot 长片段（站定到离开位置）暴露的：人类一段打 6 发，执行器只打 1.4 发，
      // 命中数被开枪数卡死。SHOOT 缺省开；HUNT 由 `huntLoose` 开关控制（A/B，缺省关）。
      if (
        (goalType === GOAL_SHOOT && this.shootLoose) ||
        (goalType === GOAL_HUNT && (this.huntLoose || this.shielded(player)))
      ) {
        for (const enemy of targets) {
          // 出生无敌期不打「差半格」的松枪：没有精确命中拍可校验，等落地后再打。
          if ((enemy.spawnTimer ?? 0) > 0) continue
          const forwardOnly =
            defendTravel &&
            (!tracked || enemy.id !== tracked.id) &&
            !isDefendThreat(this.world, enemy)
          const loose = looseShotDir(this.world, player, enemy, this.shootLooseCells)
          if (
            loose &&
            (!forwardOnly || loose.dir === travelDir) &&
            !(noTurnEnemy(enemy) && loose.dir !== player.dir) &&
            !baseInLine(this.world, player, loose.dir) &&
            !this.dodgedShotHitsBase(player, loose.dir, enemy)
          ) {
            bestDir = loose.dir
            bestStraight = false
            bestProb = loose.prob
            bestScore = 0
            bestTick = Infinity
            break
          }
        }
      }
      if (!bestDir) {
        this.stats.blockedShots += 1
        this.classifyBlocked(player, targets)
        this.noSolRun += 1
        return false
      }
    }
    // HUNT 站位面门（2026-12-08 调优）：
    //   · 当前只能正面（0/1）而站位能给背/侧（2/3）⇒ 先去站位；
    //   · 侧击（2）→ 背击（3）只在站位很近时等；远了就打侧击，不白等。
    if (goalType === GOAL_HUNT && this.stanceCell) {
      const pc = tankCell(player)
      const stanceDist =
        Math.abs(this.stanceCell.col - pc.col) + Math.abs(this.stanceCell.row - pc.row)
      // 2026-12-10（人类完成片段回放）：只在「更好的命中面就在脚边」时才为站位放弃这一枪。
      // 旧口径对远距离也等站位（`bestScore<=1 && stanceFace>=2` 不看距离），实测 HUNT
      // 整段预算都在走位、一枪不发；站位远时先打当前面，走到位再补背/侧击。
      const walkTicks = stanceDist * (CELL / Math.max(0.5, player.speed))
      const waitForBetterFace =
        stanceDist > 0 &&
        stanceDist <= STANCE_HOLD_NEAR &&
        this.stanceFace > bestScore &&
        // `huntFaceEta`（A/B）：现在这一枪是**短枪**（≤12 拍）而走位更慢时，先打这一枪。
        // 只放行短枪 —— 裸版「有解就打」会把 26 拍追尾枪也放出去，实测基地被拆 9→12。
        (!this.huntFaceEta ||
          !Number.isFinite(bestTick) ||
          !(bestTick <= 12 && walkTicks > bestTick + 4))
      if (waitForBetterFace) {
        // 「等更好面」死锁防护（A/B）：站位明明在脚边却到不了（被目标车身堵死）时，
        // 连续 FACE_WAIT_BREAK_TICKS 拍无位移就不再等，就地打当前解。
        if (this.faceWaitBreak) {
          const movedPx = Math.abs(player.x - this.faceWaitX) + Math.abs(player.y - this.faceWaitY)
          if (movedPx >= 1) this.faceWaitRun = 0
          this.faceWaitX = player.x
          this.faceWaitY = player.y
          if (this.faceWaitRun < FACE_WAIT_BREAK_TICKS) {
            this.faceWaitRun += 1
            return false
          }
          this.stats.stepHolds += 1
          // 落下去开火（不再 return）。
        } else {
          return false
        }
      } else {
        this.faceWaitRun = 0
      }
    }

    this.noSolRun = 0
    // 引擎在「本拍请求的转向被拒」时会回退朝向并**取消玩家的开火**
    // （`SimulationCombat.applyTurnCooldown`：`!turnAccepted && isPlayer ⇒ return`）。
    // HUNT 的 `forceMove(bestDir)` 绕过了方向保持闸 ⇒ 23 拍里 9 拍 `firing=1` 却零子弹
    // （2026-12-12 g125 逐拍；g97 1 拍）。这里先确认转向能提交：不能提交就只请求转向
    // （走 `setMove` 的 deferTurn），把这一枪留到下一拍，不白吞。
    if (
      this.huntTurnGate &&
      this.baseCritical(tracked) &&
      player.dir !== bestDir &&
      !turnWillCommit(this.world, player, bestDir)
    ) {
      // 当前朝向有解 ⇒ 打当前朝向（不转），把这一枪用掉；没解才只转向。
      // `g125` t=326–331 正是这样：855 在右侧 5 格有 22 拍解，但 bestDir 是上方另一辆车，
      // 转向冷却未过 ⇒ 旧口径 `firing=1` 零子弹，855 溜过去拆家。
      let altTick = -1
      let altProb = 0
      if (!baseInLine(this.world, player, player.dir)) {
        for (let ti = 0; ti < targets.length; ti++) {
          const sol = shotSolution(
            this.world,
            pcx,
            pcy,
            player.bulletSpeed,
            targets[ti]!,
            player.dir,
          )
          if (
            !sol ||
            this.dodgedShotHitsBase(player, player.dir, targets[ti]!) ||
            !hitAfterSpawnInvuln(
              targets[ti]!,
              sol.tick - (player.w / 2 + 2) / Math.max(0.5, player.bulletSpeed),
            )
          )
            continue
          if (altTick < 0 || sol.tick < altTick) {
            altTick = sol.tick
            altProb = sol.prob
          }
        }
      }
      if (altTick >= 0 && altProb > 0) {
        bestDir = player.dir
        bestTick = altTick
        bestProb = altProb
        bestStraight = false
        bestScore = 0
      } else {
        this.setMove(bestDir)
        return true
      }
    }
    const ready = fireReady(this.world, player)
    if (goalType === GOAL_HUNT && !ready) {
      // 冷却期「已对准就站定等这一枪」（`huntHoldAim`，A/B 缺省关）：`bestDir` 已通过命中概率/
      // 站位筛选 ⇒ 这一枪迟早打得出；当前朝向也已对准 ⇒ 站定，比继续跑位少挨打
      // （x185 hunt1 逐拍：两臂距离分布相同，差异全在移动占比 78% vs 50%）。
      if (this.huntHoldAim && bestDir && player.dir === bestDir) {
        this.moveDir = null
        this.heldDir = null
        this.heldTicks = 0
        return true
      }
      return false
    }
    if (player.dir === bestDir) {
      // 沿火线推进（`fireAdvance`，A/B 缺省关）：这一枪的朝向就是路径首步 ⇒ 边走边打，
      // 不原地停车（用户 2026-12-12：开火时沿火线向下一个敌人/道具靠近）。
      if (
        this.fireAdvance &&
        goalType === GOAL_HUNT &&
        this.path.length > 0 &&
        this.path[0] === bestDir &&
        stepStatus(this.world, player, bestDir) === 'free' &&
        !tankBlockingStep(this.world, player, bestDir)
      ) {
        this.setMove(bestDir)
      } else {
        this.moveDir = null
        this.heldDir = null
        this.heldTicks = 0
      }
    } else {
      this.forceMove(bestDir)
    }
    this.firing = true
    if (ready) {
      this.stats.shots += 1
      // 标定：任何「非当面命中（frozen 解）」都是提前量射击，记录其估算概率。
      if (!bestStraight) {
        this.stats.leadShots += 1
        this.stats.leadProbSum += bestProb
        this.leadPending = true
      }
    }
    return true
  }

  /**
   * SHOOT 清火线：四向里「第一块打不穿的是砖、且砖后面这条车道有敌车」的方向。
   * 车道按 2×2 足迹判：纵向看敌车中心行与我相差 ≤1（含我的两行），横向同理；距离 2–14 格。
   */
  /**
   * **入口预射**：敌车横向距离 2–5 格、正朝我车道走，且「进带拍 d」与
   * 「弹飞到该列拍 t」相差 ≤2 —— 子弹正好在它进口的瞬间到达。
   */
  private preFireEntry(player: Tank, dir: Direction, enemies: readonly Tank[]): boolean {
    const tc = tankCell(player)
    const v = DIR_VECTORS[dir]
    const bv = Math.max(0.5, player.bulletSpeed)
    for (const e of enemies) {
      const ec = Math.floor((e.x + e.w / 2) / 16)
      const er = Math.floor((e.y + e.h / 2) / 16)
      const along = v.dx !== 0 ? (ec - tc.col) * v.dx : (er - tc.row) * v.dy
      const across = v.dx !== 0 ? er - tc.row : ec - tc.col
      if (along < 3 || along > 16) continue
      const av = Math.abs(v.dx !== 0 ? (e.vy ?? 0) : (e.vx ?? 0))
      if (av < 0.2) continue
      const dist = Math.abs(across) - 1
      if (dist < 1 || dist > 5) continue
      const toward = across * (v.dx !== 0 ? (e.vy ?? 0) : (e.vx ?? 0))
      if (toward >= 0) continue
      const enterTicks = (dist * CELL) / av
      const travelTicks = (along * CELL) / bv
      if (Math.abs(enterTicks - travelTicks) <= 2) return true
    }
    return false
  }

  /**
   * 敌车是否会在 `lead` 拍内**进入**我这条车道带（现在还不在带里，但正朝带里走）。
   * 用速度外推：沿向距离 `along` 是负的（在身后/侧后）或大于 1（在前面），
   * 逐拍推进 `lead` 次看它会不会落进 [-1, 1] 的横向带里。
   */
  private enemyEnteringSoon(
    player: Tank,
    dir: Direction,
    enemies: readonly Tank[],
    lead: number,
  ): boolean {
    if (lead <= 0) return false
    const tc = tankCell(player)
    const v = DIR_VECTORS[dir]
    const bv = Math.max(0.5, player.bulletSpeed)
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i]!
      const ec0 = centerCell(e)
      const along0 = v.dx !== 0 ? (ec0.col - tc.col) * v.dx : (ec0.row - tc.row) * v.dy
      const across0 = v.dx !== 0 ? ec0.row - tc.row : ec0.col - tc.col
      if (along0 < 1 || along0 > 16) continue
      // 精确对位：找「它第一次进入我车道带」的拍 d，以及子弹飞到那一刻位置的拍 t，
      // 只有 |d − t| ≤ 2 才开火（进带后 ≤2 拍内弹到）——「进带即开」会把枪全废在带口。
      if (Math.abs(across0) > 3) continue
      for (let d = 1; d <= lead; d++) {
        const xx = e.x + (e.vx ?? 0) * d
        const yy = e.y + (e.vy ?? 0) * d
        const c2 = Math.floor((xx + e.w / 2) / CELL)
        const r2 = Math.floor((yy + e.h / 2) / CELL)
        const a2 = v.dx !== 0 ? (c2 - tc.col) * v.dx : (r2 - tc.row) * v.dy
        const cr2 = v.dx !== 0 ? r2 - tc.row : c2 - tc.col
        if (a2 < 1 || a2 > 16 || cr2 < -1 || cr2 > 1) continue
        const travel = (a2 * CELL) / bv
        if (Math.abs(d - travel) <= 2) return true
        break
      }
    }
    return false
  }

  /**
   * 四个方向里，「最近敌车横向最贴」且车道通（不先撞砖、不朝基地）的那个方向。
   * 只返回横向 ≤ 3 格（半个车宽 + 1 格）的方向；都够不着 ⇒ null。
   */
  private nearestLaneDir(player: Tank, enemies: readonly Tank[]): Direction | null {
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    let bestDir: Direction | null = null
    let bestLat = 3.5 * CELL
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const dir = AIM_DIRS[i]!
      if (baseInLine(this.world, player, dir)) continue
      const m = muzzleOf(player, dir)
      if (shootClassAt(this.world, m.x, m.y, dir) !== 'shoot') continue
      const v = DIR_VECTORS[dir]
      for (let j = 0; j < enemies.length; j++) {
        const e = enemies[j]!
        const ecx = e.x + e.w / 2
        const ecy = e.y + e.h / 2
        const along = v.dx !== 0 ? (ecx - pcx) * v.dx : (ecy - pcy) * v.dy
        if (along < 1 || along > 20 * CELL) continue
        const lat = Math.abs(v.dx !== 0 ? ecy - pcy : ecx - pcx) - (v.dx !== 0 ? e.h : e.w) / 2
        if (lat < bestLat) {
          bestLat = lat
          bestDir = dir
        }
      }
    }
    return bestDir
  }

  /** 这辆敌车的预测路线（按「所在格 + 目标点」缓存；纯派生值，不是玩法状态）。 */
  private routeOf(enemy: Tank): RoutePoint[] {
    const cell = tankCell(enemy).col + 25 * tankCell(enemy).row
    const tx = enemy.aiState ? enemy.aiState.targetX : -1
    const ty = enemy.aiState ? enemy.aiState.targetY : -1
    const hit = this.routeCache.get(enemy.id)
    if (hit && hit.cell === cell && hit.tx === tx && hit.ty === ty) return hit.path
    const path = predictRoute(this.world, enemy, ROUTE_PREDICT_STEPS)
    this.routeCache.set(enemy.id, { cell, tx, ty, path })
    return path
  }

  /**
   * **寻路预射**（`shootRoutePredict`）：匀速直线无解时，按敌方自己的路线（`route-predict`）
   * 算「这一枪能不能在它拐进我火线的那一拍到达」。
   *
   * 做法：先用「到它当前中心」的直线飞行拍取路线上的位置，再拿这个位置当合成目标交给
   * `interceptTickAt`（地形/弹速口径完全复用），用返回的拍迭代两次（不动点）。
   * 迭代不收敛 / 路线出界 ⇒ -1（不猜）。
   */
  private routeShotTick(player: Tank, enemy: Tank, dir: Direction): number {
    const path = this.routeOf(enemy)
    if (path.length === 0) return -1
    const m = muzzleOf(player, dir)
    const bv = player.bulletSpeed
    if (!(bv > 0)) return -1
    if (!this.ghost) this.ghost = { ...enemy }
    const g = this.ghost
    g.w = enemy.w
    g.h = enemy.h
    let t = Math.hypot(enemy.x + enemy.w / 2 - m.x, enemy.y + enemy.h / 2 - m.y) / bv
    for (let i = 0; i < 3; i++) {
      const p = routePosAt(path, t)
      if (!p) return -1
      g.x = p.x - enemy.w / 2
      g.y = p.y - enemy.h / 2
      g.vx = p.vx
      g.vy = p.vy
      const hit = interceptTickAt(this.world, m.x, m.y, bv, g, dir, false)
      if (hit < 0) return -1
      if (Math.abs(hit - t) <= 1.5) return hit
      t = hit
    }
    return -1
  }

  /**
   * **预测车道**（`shootRouteFace`）：按敌方路线算「哪条车道最先会进车」，用来在没有射击解时
   * 把炮口提前摆过去，而不是朝墙站着等。
   *
   * 与 `routeShotTick` 的分工：那个是「赌一枪」（要花冷却、命中率低，实测不划算），
   * 这个是**不花冷却的朝向选择**——车真进车道时直线解就成立，再按正常路径开火。
   */
  private routeLaneDir(player: Tank, enemies: readonly Tank[]): Direction | null {
    const tc = tankCell(player)
    let best: Direction | null = null
    let bestTick = Infinity
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i]!
      const path = this.routeOf(e)
      if (path.length === 0) continue
      for (let k = 0; k < path.length; k++) {
        const p = path[k]!
        const col = Math.floor(p.x / CELL)
        const row = Math.floor(p.y / CELL)
        // 这一格落在我哪条火线带里（±1 格 = 2×2 车身）
        let dir: Direction | null = null
        let dist = 0
        if (Math.abs(row - tc.row) <= 1 && Math.abs(col - tc.col) > 1) {
          dir = col > tc.col ? 'right' : 'left'
          dist = Math.abs(col - tc.col)
        } else if (Math.abs(col - tc.col) <= 1 && Math.abs(row - tc.row) > 1) {
          dir = row > tc.row ? 'down' : 'up'
          dist = Math.abs(row - tc.row)
        }
        if (!dir || dist < 2 || dist > 16) continue
        if (baseInLine(this.world, player, dir)) continue
        const m = muzzleOf(player, dir)
        if (shootClassAt(this.world, m.x, m.y, dir) !== 'shoot') continue
        if (p.tick < bestTick) {
          bestTick = p.tick
          best = dir
        }
        break // 这辆车的第一个交会点就是它
      }
    }
    return best
  }

  /**
   * 前方车道的**横向** `cells` 格内有没有敌车（`shootSprayNear` 的判据）。
   * 与 `laneTargetAlong` 同口径：沿向 1–20 格、横向按车身半宽 + `cells` 格算。
   */
  private nearLaneEnemy(
    player: Tank,
    dir: Direction,
    enemies: readonly Tank[],
    cells: number,
  ): boolean {
    const v = DIR_VECTORS[dir]
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    const lim = cells * CELL
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i]!
      const ecx = e.x + e.w / 2
      const ecy = e.y + e.h / 2
      const along = v.dx !== 0 ? (ecx - pcx) * v.dx : (ecy - pcy) * v.dy
      if (along < 1 || along > 20 * CELL) continue
      const perp = Math.abs(v.dx !== 0 ? ecy - pcy : ecx - pcx)
      const halfBody = (v.dx !== 0 ? e.h : e.w) / 2
      if (perp - halfBody <= lim) return true
    }
    return false
  }

  /**
   * **开火唯一出口门**：① 敌车此刻就在带内、≤`shootFireGateCells` 格、射线通（不外推）；
   * 或 ② 飞行 ≤`shootFireGateTicks` 拍的解。阈值由人类录像定（开火距离 p90 15 / p95 17）。
   * 目的是掐掉「预测它会横穿、它转走了」那一类空枪（实测占空枪 78%）。
   */
  private fireGate(player: Tank, dir: Direction, enemies: readonly Tank[]): boolean {
    if (baseInLine(this.world, player, dir)) return false
    // 人类口径（x202）：1286 发里 **0 发** 打横穿 / 背离的车。所以带内的车也只在「迎面或静止」时开火。
    const approaching = (e: Tank, v: { dx: number; dy: number }): boolean => {
      const alongV = v.dx !== 0 ? (e.vx ?? 0) * v.dx : (e.vy ?? 0) * v.dy
      const acrossV = v.dx !== 0 ? (e.vy ?? 0) : (e.vx ?? 0)
      if (Math.hypot(e.vx ?? 0, e.vy ?? 0) < 0.1) return true
      return alongV <= 0 && Math.abs(acrossV) <= Math.abs(alongV) * 1.5
    }
    const tc = tankCell(player)
    const v = DIR_VECTORS[dir]
    const m = muzzleOf(player, dir)
    const clear = shootClassAt(this.world, m.x, m.y, dir) === 'shoot'
    if (clear) {
      for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i]!
        const ec = centerCell(e)
        const along = v.dx !== 0 ? (ec.col - tc.col) * v.dx : (ec.row - tc.row) * v.dy
        const across = v.dx !== 0 ? ec.row - tc.row : ec.col - tc.col
        const maxC = this.shootFireGateCells > 0 ? this.shootFireGateCells : 99
        if (along >= 1 && along <= maxC && across >= -1 && across <= 1 && approaching(e, v))
          return true
      }
    }
    // ② 短飞行精确解（敌人 10 拍内来不及转向）
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i]!
      if (!approaching(e, DIR_VECTORS[dir])) continue
      const tick = interceptTickAt(
        this.world,
        player.x + player.w / 2,
        player.y + player.h / 2,
        player.bulletSpeed,
        e,
        dir,
        false,
        0,
        this.aimBox,
      )
      if (tick >= 0 && (this.shootFireGateTicks <= 0 || tick <= this.shootFireGateTicks))
        return true
    }
    return false
  }

  /** 这一向的 2 格宽车道带里、`maxAlong` 以内有没有敌车。 */
  private laneHasEnemy(
    player: Tank,
    dir: Direction,
    enemies: readonly Tank[],
    maxAlong = 16,
  ): boolean {
    const pc = centerCell(player)
    const v = DIR_VECTORS[dir]
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i]!
      const ec = centerCell(e)
      const dc = ec.col - pc.col
      const dr = ec.row - pc.row
      const along = v.dx !== 0 ? dc * v.dx : dr * v.dy
      const across = v.dx !== 0 ? dr : dc
      if (along < 1 || along > maxAlong) continue
      if (across < -1 || across > 1) continue
      return true
    }
    return false
  }

  /**
   * `blockedShots` 归因（2026-12-13）：这一拍为什么没有射击解。
   * 五桶口径见 `GoalControllerStats.blockedNoLane` 注释；只做统计，不影响行为。
   */
  private classifyBlocked(player: Tank, enemies: readonly Tank[]): void {
    let clear = 0
    let carve = 0
    let enemyInClear = false
    let enemyInCarve = false
    let baseBound = 0
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const dir = AIM_DIRS[i]!
      if (baseInLine(this.world, player, dir)) {
        baseBound += 1
        continue
      }
      const m = muzzleOf(player, dir)
      const cls = shootClassAt(this.world, m.x, m.y, dir)
      if (cls === 'shoot') {
        clear += 1
        if (!enemyInClear && this.laneHasEnemy(player, dir, enemies)) enemyInClear = true
      } else if (cls === 'carve') {
        carve += 1
        if (!enemyInCarve && this.laneHasEnemy(player, dir, enemies)) enemyInCarve = true
      }
    }
    if (clear > 0) {
      if (enemyInClear) this.stats.blockedNoSolution += 1
      else {
        this.stats.blockedNoTarget += 1
        const fm = muzzleOf(player, player.dir)
        if (shootClassAt(this.world, fm.x, fm.y, player.dir) !== 'shoot')
          this.stats.blockedNoTargetFacingBlocked += 1
      }
      return
    }
    if (baseBound === AIM_DIRS.length) {
      this.stats.blockedBaseBound += 1
      return
    }
    if (carve > 0 && enemyInCarve) this.stats.blockedCarve += 1
    else this.stats.blockedNoLane += 1
  }

  /**
   * 敌人在 `t` 拍后的 2×2 足迹是否压在**不可站**地形上（砖/钢/水/基地，与 `TileMap.blocksTank`
   * 同口径；越界按钢算）。纯读、零 RNG。用于否证「穿过墙的提前量」：外推位置站不住 ⇒ 那一枪
   * 在物理上不可能成立（g46：顶行被边界顶住的最后一辆，177 发 1 中）。
   */
  private footprintBlocked(enemy: Tank, t: number): boolean {
    const nx = enemy.x + enemy.vx * t
    const ny = enemy.y + enemy.vy * t
    const c0 = Math.floor(nx / CELL)
    const c1 = Math.floor((nx + enemy.w - 1) / CELL)
    const r0 = Math.floor(ny / CELL)
    const r1 = Math.floor((ny + enemy.h - 1) / CELL)
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const tile = this.world.tileMap.get(c, r)
        if (tile === 'brick' || tile === 'steel' || tile === 'water' || tile === 'base') return true
      }
    }
    return false
  }

  /**
   * 空闲时该朝哪条通行车道：优先「通的车道 + 带里有敌车」，否则通路最长的那一向；
   * 并列按 `AIM_DIRS` 顺序（朝北优先——人类 SHOOT 段 80.5% 朝北）。
   */
  private openLaneDir(player: Tank, enemies: readonly Tank[]): Direction | null {
    let best: Direction | null = null
    let bestScore = -1
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const dir = AIM_DIRS[i]!
      if (baseInLine(this.world, player, dir)) continue
      const m = muzzleOf(player, dir)
      if (shootClassAt(this.world, m.x, m.y, dir) !== 'shoot') continue
      const score =
        (this.laneHasEnemy(player, dir, enemies) ? 1000 : 0) + this.clearRun(player, dir)
      if (score > bestScore) {
        bestScore = score
        best = dir
      }
    }
    return best
  }

  /** 从车身沿 `dir` 还能走几格（砖/钢/基地挡）。 */
  private clearRun(player: Tank, dir: Direction): number {
    const v = DIR_VECTORS[dir]
    const tc = tankCell(player)
    let n = 0
    for (let k = 2; k <= 24; k++) {
      const c = tc.col + v.dx * k
      const r = tc.row + v.dy * k
      if (c < 0 || r < 0 || c >= GRID || r >= GRID) break
      const t = this.world.tileMap.grid[r]![c]!
      if (t === 'brick' || t === 'steel' || t === 'base') break
      n += 1
    }
    return n
  }

  private carveLaneDir(player: Tank, enemies: readonly Tank[]): Direction | null {
    const pc = centerCell(player)
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const dir = AIM_DIRS[i]!
      if (baseInLine(this.world, player, dir)) continue
      const m = muzzleOf(player, dir)
      if (shootClassAt(this.world, m.x, m.y, dir) !== 'carve') continue
      const v = DIR_VECTORS[dir]
      for (let j = 0; j < enemies.length; j++) {
        const e = enemies[j]!
        const ec = centerCell(e)
        const dc = ec.col - pc.col
        const dr = ec.row - pc.row
        const along = v.dx !== 0 ? dc * v.dx : dr * v.dy
        const across = v.dx !== 0 ? dr : dc
        if (along < 2 || along > 14) continue
        if (across < -1 || across > 1) continue
        return dir
      }
    }
    return null
  }

  /**
   * 贴脸无射界侧移（`huntNoLosStep`）：连续无解、且当前目标是「近家威胁」（离基地 ≤8 格）时，
   * 在四向相邻格里找**挪过去之后任一方向能打到它**的那一格，先挪一格（不换目标、不换站位）。
   *
   * 依据（2026-12-12 终局 8 段逐拍）：g97 最近 3 格却有 88 拍四向全 -1（朝下就是自家环墙）；
   * g129 87 拍墙挡 + 17 拍射线先撞自家基地。执行器在环墙边反复贴墙/朝砖开火，不会换一条火线。
   */
  /**
   * 危险门控（窄门控版）：环墙剩余砖 ≤ `huntDangerRing` 且目标离基地 ≤ `huntDangerDist`
   * 才启用 `huntTurnGate` / `huntNoLosStep`。目的：只在「基地马上要没」的最后时刻改行为，
   * 避免全局换批（实测无限门控时 8 段里修 1 段、新增 3–7 段）。
   */
  private baseCritical(tracked: Tank | undefined): boolean {
    if (!tracked) return false
    const bp = this.world.tileMap.getBasePos()
    if (!bp) return false
    const bc = (bp.x / CELL) | 0
    const br = (bp.y / CELL) | 0
    const ec = (tracked.x / CELL) | 0
    const er = (tracked.y / CELL) | 0
    if (Math.abs(ec - bc) + Math.abs(er - br) > this.huntDangerDist) return false
    return ringBricksLeft(this.world) <= this.huntDangerRing
  }

  private noLosStepTowardThreat(player: Tank): boolean {
    const tracked =
      this.trackedId === null ? undefined : this.world.allTanks.find((t) => t.id === this.trackedId)
    if (!tracked || !tracked.alive) return false
    if (!this.baseCritical(tracked)) return false
    const pc = tankCell(player)
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const dir = AIM_DIRS[i]!
      if (stepStatus(this.world, player, dir) !== 'free') continue
      if (!turnWillCommit(this.world, player, dir)) continue
      const v = DIR_VECTORS[dir]
      const nx = (pc.col + v.dx) * CELL + CELL
      const ny = (pc.row + v.dy) * CELL + CELL
      for (let j = 0; j < AIM_DIRS.length; j++) {
        const sol = shotSolution(this.world, nx, ny, player.bulletSpeed, tracked, AIM_DIRS[j]!)
        if (sol && sol.tick <= 20) {
          this.setMove(dir)
          this.replanTimer = 0
          return true
        }
      }
    }
    return false
  }

  /**
   * HUNT 站位（带缓存）：敌人格/朝向不变时复用 ≤ `STANCE_REFRESH_TICKS` 拍。
   * 候选枚举与评分在 `aim.pickStance`；这里只管时序。找不到可打中的站位 ⇒ null（回退追敌人格）。
   */
  /**
   * 多目标火线覆盖（`huntMultiCover`）：`pickStance` 的候选**先**必须通过「能打当前目标」，
   * 再在这些候选之间按「还能覆盖多少辆其它威胁敌人」加分。
   *
   * 权重（用户 2026-12-12 口径「威胁基地 / 残血一发就死 / 数量」）：
   *   · 正在打基地（`laneAhead === 'base'`）+4 —— 终局 12/174 基地被拆都属这类；
   *   · 残血（一发就死）+2；
   *   · 其它 +1。超过 `HUNT_MULTI_COVER_MAX_CELLS` 格的不算（为远车换位不值）。
   *
   * 用 `interceptTickAt` 而不是「玩家-敌人同一行/列」：后者会被砖挡住还以为能打。
   * 每 `HUNT_MULTI_COVER_REFRESH` 拍重建候选，但 `coverAt` 仍逐格算（候选格已被当前目标筛过，
   * 数量有限；`reanchor` 每拍调用 `chooseStance`，故缓存放在目标侧）。
   */
  private updateCoverTargets(player: Tank): void {
    if (this.world.frame - this.coverFrame < HUNT_MULTI_COVER_REFRESH) return
    this.coverFrame = this.world.frame
    this.coverTargets.length = 0
    const maxPx = HUNT_MULTI_COVER_MAX_CELLS * CELL
    for (let i = 0; i < this.world.allTanks.length; i++) {
      const e = this.world.allTanks[i]!
      if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
      if (e.id === this.trackedId) continue
      if (Math.abs(e.x - player.x) > maxPx || Math.abs(e.y - player.y) > maxPx) continue
      let w = 1
      // ⚠ `laneAhead === 'base'` 只在环墙已破时才成立 —— 那时已经来不及了。
      // 敌车沿基地列/行推进、先啃环墙（`ring`）就是威胁，必须同等对待。
      // 2026-12-12 逐帧 `hunt-g143-t5084`：652 在 (12,0..7) 朝下走向基地 (12,24)，
      // 一路都是 `ring`，旧判据一个威胁都认不出来。
      const lane = laneAhead(this.world, e)
      if (lane === 'base' || lane === 'ring') w += 4
      if (e.hp <= player.damage) w += 2
      this.coverTargets.push({ tank: e, weight: w })
    }
  }

  /** 候选格 `(col,row)` 对其它威胁敌人的覆盖分。 */
  private coverAt(col: number, row: number, player: Tank): number {
    if (this.coverTargets.length === 0) return 0
    const px = col * CELL + CELL
    const py = row * CELL + CELL
    let score = 0
    for (let i = 0; i < this.coverTargets.length; i++) {
      const t = this.coverTargets[i]!
      for (let d = 0; d < AIM_DIRS.length; d++) {
        const dir = AIM_DIRS[d]!
        if (baseInLine(this.world, player, dir)) continue
        if (interceptTickAt(this.world, px, py, player.bulletSpeed, t.tank, dir) >= 0) {
          score += t.weight * this.huntMultiCoverW
          break
        }
      }
    }
    return score
  }

  /**
   * 该格沿 4 向能否直射到**基地格本身**（砖/钢挡、水不挡弹；与引擎 `bulletHitsTerrain` 同口径）。
   * 只算「打到基地本体」的位置 —— 打到环墙砖不算即刻致命（环墙还能挡一发）。
   *
   * 人类口径（2026-12-12 终局 9 段逐拍）：敌人一旦站上这种格，下一枪就拆家；人类会在它到位前
   * 3–6 格把它打死。旧的 `laneAhead` 只看敌车当前朝向，转身/横移时漏判。
   *
   * 实现与纯规则目标层共用 `base-threat.ts::cellShootsBase`（单一来源）。
   */
  /** 场上有没有**此刻就能打到基地**的车（`laneAhead==='base'` / 已架在射界）。 */
  private baseShooterNow(): boolean {
    for (let i = 0; i < this.world.allTanks.length; i++) {
      const t = this.world.allTanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      if (laneAhead(this.world, t) === 'base') return true
      const c = centerCell(t)
      if (this.cellShootsBase(c.col, c.row)) return true
    }
    return false
  }

  private cellShootsBase(col: number, row: number): boolean {
    return cellShootsBaseAt(this.world, col, row)
  }

  /**
   * 基地前瞻威胁（`huntBaseAhead`）：按敌车当前速度再走 `huntBaseAheadTicks` 拍（撞墙即停，
   * `predictEnemyPath`），任一时刻站上「直射基地」的格、且离基地 ≤ `HUNT_BASE_THREAT_MAX_CELLS`
   * ⇒ 判为威胁，取离基地最近的一辆。
   *
   * 与 `stanceBaseThreat`（`laneAhead ∈ {base,ring}`）的关系：那条看**当前朝向**，会被
   * 「沿基地行横移 / 转身」绕过；这条看**未来射界**。每 20 拍重建一次（与覆盖缓存同频）。
   */
  private baseAheadThreat(cells = this.huntBaseAheadCells): Tank | null {
    if (this.world.frame - this.baseAheadFrame < HUNT_MULTI_COVER_REFRESH * 2) {
      return this.baseAheadTank && this.baseAheadTank.alive ? this.baseAheadTank : null
    }
    this.baseAheadFrame = this.world.frame
    this.baseAheadTank = null
    const bp = this.world.tileMap.getBasePos()
    if (!bp) return null
    const bc = (bp.x / CELL) | 0
    const br = (bp.y / CELL) | 0
    let bestD = Infinity
    for (let i = 0; i < this.world.allTanks.length; i++) {
      const e = this.world.allTanks[i]!
      if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
      const ec = (e.x / CELL) | 0
      const er = (e.y / CELL) | 0
      const d0 = Math.abs(ec - bc) + Math.abs(er - br)
      if (d0 > cells) continue
      let threat = this.cellShootsBase(ec, er)
      if (!threat) {
        const path = predictEnemyPath(e, this.huntBaseAheadTicks, this.world)
        for (let k = 1; k < path.length; k++) {
          const p = path[k]!
          const pc = (p.x / CELL) | 0
          const pr = (p.y / CELL) | 0
          if (Math.abs(pc - bc) + Math.abs(pr - br) > cells) continue
          if (this.cellShootsBase(pc, pr)) {
            threat = true
            break
          }
        }
      }
      if (threat && d0 < bestD) {
        bestD = d0
        this.baseAheadTank = e
      }
    }
    return this.baseAheadTank
  }

  /**
   * 站位专用的「基地威胁」目标：敌车正沿基地列/行推进（`laneAhead ∈ {base,ring}`）、
   * 离基地 ≤ `HUNT_MULTI_COVER_MAX_CELLS`×2 格，而当前跟踪目标不在那条车道上 ⇒ 把站位目标
   * 换成它。与 `baseRescue` 的区别：**不改 goals 顺序 / trackedId**（那会重置跟踪、实测 −3pp），
   * 只让站位走到它的火线上，`tryDirectFire` 的 `huntAnyTarget` 自然会开火。
   *
   * 依据（`hunt-g143-t5084`）：652 从 (12,0) 朝下走到基地 (12,24)，全程 `lane=ring`；
   * 人类放弃左上角的 705、走到 (10,6)→(11,12) 站在 652 路径前方。旧口径下 exec 站位只为
   * 705 服务，三辆厚血车各挨 105 血、一辆都没杀死（hits 5 kills 0）。
   */
  private stanceBaseThreat(): Tank | null {
    if (this.world.frame - this.baseThreatFrame < HUNT_MULTI_COVER_REFRESH * 2) {
      return this.baseThreat && this.baseThreat.alive ? this.baseThreat : null
    }
    this.baseThreatFrame = this.world.frame
    this.baseThreat = null
    const bp = this.world.tileMap.getBasePos()
    if (!bp) return null
    const bc = (bp.x / CELL) | 0
    const br = (bp.y / CELL) | 0
    const tracked =
      this.trackedId === null ? undefined : this.world.allTanks.find((t) => t.id === this.trackedId)
    // defend1 场景的锚点就是「目标离基地 ≤12 格」，它自己就是基地威胁 —— 此时换站位目标
    // 等于把正在拆家的车放掉（defend-gap 工作点实测基地被拆 8.8%→11.3%）。
    if (tracked && tracked.alive && bp) {
      const tc = (tracked.x / CELL) | 0
      const tr = (tracked.y / CELL) | 0
      if (Math.abs(tc - bc) + Math.abs(tr - br) <= 12) return null
    }
    let bestD = Infinity
    for (let i = 0; i < this.world.allTanks.length; i++) {
      const e = this.world.allTanks[i]!
      if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
      const lane = laneAhead(this.world, e)
      if (lane !== 'base' && lane !== 'ring') continue
      const ec = (e.x / CELL) | 0
      const er = (e.y / CELL) | 0
      const d = Math.abs(ec - bc) + Math.abs(er - br)
      if (d <= bestD && d <= HUNT_BASE_THREAT_MAX_CELLS) {
        bestD = d
        this.baseThreat = e
      }
    }
    return this.baseThreat
    // ⚠ 2026-12-12 实测记录（用户指出「标签口径没问题」，已实测两次均回退）：
    // ① `tmp/chk-g125-killer.ts` 查明 g125 的 `base_destroyed.by='fast'` ⇒ 凶手是 tracked 855
    //    （唯一 fast，t=330 起 `isDefendThreat=true`），不是我先前追的 1084（power）——查错了车。
    // ② 用标签口径 `isDefendThreat` 替换 laneAhead、并去掉 defend 保护门控后：
    //    终局 90.8→90.2%（基地被拆 9→11）、hunt1 96.0→94.3%（damage +7.9%、振荡 18→33）。
    //    标签口径认得出威胁，但「识别后换站位目标」全局是负的 ⇒ 回退。
    // ⇒ g125 的真缺口是「打不死」（855 从 hp45 到补掉最后一发用了 97 拍），与 defend1 族
    //    残余诊断「27/29 目标仍存活、15/29 一发没打中」同属追击/瞄准质量问题。
    // ⚠ 2026-12-12 13:13 按用户要求改用 v2 标签 DEFEND 判据（`src/ai/rule/defend-threat.ts`：
    // 可直射位 + `not_aligned && d<=6` 兜底），实测终局 90.8→90.2%、基地被拆 9→11 ⇒ 回退。
    // 逐拍验证（`tmp/chk-g125-label.ts`）：即使用标签口径，g125 的 1084 在 430 拍里命中
    // `isDefendThreat` **0 拍** —— t=180/240 `aligned` 但不在可直射位；t=300+ `not_aligned`
    // 但距基地 >6 格（基地被拆时还在 11 格外）。⇒ 标签口径本身也覆盖不了这类斜向逼近车。
    // ⚠ 2026-12-12 试过两条扩展，均大幅退化，已回退：
    // ① 威胁判据放宽到「曼哈顿距离在缩短」（覆盖 g125 的 col 16 南下、laneAhead='none' 的车）
    //    —— 终局 90.8%→88.5%、hunt1 96.0%→94.5%。规则层无法可靠区分「顺路经过基地附近」
    //    与「真的要拆家」，放宽后大量段跑去追非目标车，主目标反而没打完。
    // ② 目标集外的威胁无条件救 —— 同上，且引入 1 次玩家死亡。
    // ⇒ 这类「不在目标集、也不在基地列/行」的威胁属 Stage 2 目标层语义（主/副槽并发）。
  }

  /**
   * 绕基地换侧（`huntSideSwitch`）：威胁和玩家在基地的**两侧**（水平）且威胁在逼近基地时，
   * 先走到「威胁同侧、基地上方 3–6 格、威胁列 ±2」的格，再交给正常站位。
   *
   * 依据（2026-12-12 g129 人类目标臂）：玩家 (19,24)、基地 (12–13,24–25)、855 在 (6,17) 西侧；
   * 玩家沿 row 20–22 往西绕，180+ 拍被环墙卡在东侧（`noSol=178`），到死没到西侧火线。
   * 基地本体挡水平射线 ⇒ 必须换到威胁同侧；只在稀疏目标集（主+副槽）启用。
   */
  private sideSwitchTarget(player: Tank, enemy: Tank): Cell | null {
    if (!this.huntSideSwitch) return null
    if (this.goals.length > this.huntBaseFallbackMaxGoals) return null
    const bp = this.world.tileMap.getBasePos()
    if (!bp) return null
    const bc = (bp.x / CELL) | 0
    const br = (bp.y / CELL) | 0
    const ec = (enemy.x / CELL) | 0
    const er = (enemy.y / CELL) | 0
    const dBase = Math.abs(ec - bc) + Math.abs(er - br)
    if (dBase > 18) return null
    const lane = laneAhead(this.world, enemy)
    if (lane !== 'base' && lane !== 'ring' && !this.cellShootsBase(ec, er) && dBase > 8) return null
    const pc = tankCell(player)
    const side = (c: number): number => (c < bc ? -1 : c > bc + 1 ? 1 : 0)
    const ps = side(pc.col)
    const es = side(ec)
    if (ps === 0 || es === 0 || ps === es) return null
    for (let dr = 3; dr <= 6; dr++) {
      const row = br - dr
      if (row < 1) continue
      for (let dc = 0; dc <= 2; dc++) {
        const cols = dc === 0 ? [ec] : [ec - dc, ec + dc]
        for (const col of cols) {
          if (col < 1 || col > 23) continue
          if (side(col) !== es) continue
          if (!isPassable(this.world.tileMap, col, row, false)) continue
          if (
            !this.sideSwitchCell ||
            this.sideSwitchCell.col !== col ||
            this.sideSwitchCell.row !== row
          ) {
            this.sideSwitchCell = { col, row }
          }
          return this.sideSwitchCell
        }
      }
    }
    return null
  }

  /** 玩家与敌车中心格的曼哈顿距离（格）。 */
  private playerEnemyDist(player: Tank, enemy: Tank): number {
    const pc = centerCell(player)
    const ec = centerCell(enemy)
    return Math.abs(pc.col - ec.col) + Math.abs(pc.row - ec.row)
  }

  /** 当前槽是不是 DEFEND 模式的 HUNT（目标集带 DEFEND 标记 ⇒ HUNT 带 `defend`）。 */
  private currentGoalDefend(): boolean {
    const g = this.goals[this.goalIdx]
    return g !== undefined && g.type === GOAL_HUNT && g.defend === true
  }

  /**
   * 终局侧翼优先（2026-12-18 g35 录像）：清场阶段（剩余敌 ≤ ENDGAME_ENEMIES）且目标
   * 未直射基地、非护盾/冰冻期 ⇒ 返回 true。
   */
  private endgameFlankActive(player: Tank, enemy: Tank | null | undefined): boolean {
    if (!this.endgameFlank) return false
    const w = this.world
    if (w.enemiesRemaining <= 0 || w.enemiesRemaining > ENDGAME_ENEMIES) return false
    if (w.freezeTimer > 0 || this.shielded(player)) return false
    if (!enemy || !enemy.alive) return false
    if (laneAhead(w, enemy) === 'base') return false
    const ec = (enemy.x / CELL) | 0
    const er = (enemy.y / CELL) | 0
    if (this.cellShootsBase(ec, er)) return false
    return true
  }

  /** 从站位格射向目标的命中面（3 背 / 2 侧 / 1 正面错开 / 0 正面对齐）。 */
  private stanceHitFace(cell: Cell, enemy: Tank): number {
    const sx = cell.col * CELL + CELL
    const sy = cell.row * CELL + CELL
    const ex = enemy.x + enemy.w / 2
    const ey = enemy.y + enemy.h / 2
    const dx = ex - sx
    const dy = ey - sy
    const dir: Direction =
      Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'down' : 'up'
    const eDir = enemyFacing(enemy)
    if (dir === eDir) return 3
    if (dir === OPPOSITE[eDir]) {
      const perp = eDir === 'up' || eDir === 'down' ? Math.abs(sx - ex) : Math.abs(sy - ey)
      return perp >= CELL / 2 ? 1 : 0
    }
    return 2
  }

  /** 到位拍数（用于安全切入检查）。 */
  private stanceArriveTicks(player: Tank, cell: Cell): number {
    const pc = tankCell(player)
    const dist = Math.abs(cell.col - pc.col) + Math.abs(cell.row - pc.row)
    return Math.min(120, Math.round((dist * CELL) / Math.max(0.5, player.speed)))
  }

  /** 到位后是否会在这段时间被敌方子弹（已有 + 敌车下一发）命中。 */
  private stanceCellUnsafe(player: Tank, cell: Cell): boolean {
    return cellWouldBeHit(
      this.world,
      player,
      cell.col,
      cell.row,
      this.stanceArriveTicks(player, cell),
    )
  }

  /** 是否处于 DEFEND 段（当前 HUNT 带 defend 或目标集含 DEFEND 标记）。 */
  private inDefendPeriod(): boolean {
    if (this.currentGoalDefend()) return true
    for (let i = 0; i < this.goals.length; i++) {
      if (this.goals[i]!.type === GOAL_DEFEND) return true
    }
    return false
  }

  /** DEFEND 赶路期间：守家中且还没走到当前目标格/守位（`standingAtGoal` 为“已到位”口径）。 */
  private defendingOnTheWay(player: Tank): boolean {
    return this.inDefendPeriod() && !this.standingAtGoal(player)
  }

  /**
   * DEFEND 南下回防底行威胁（g19 场景）：当前守家 HUNT、尚未到位、玩家在守位北侧、
   * 跟踪目标是底行横向威胁（底行弹道能直达基地/环墙）。
   */
  private defendingBottomRowTravel(player: Tank, tracked: Tank | undefined): boolean {
    if (!this.currentGoalDefend() || this.standingAtGoal(player)) return false
    const goal = this.goalCell
    if (!goal) return false
    if (centerCell(player).row >= goal.row) return false
    return (
      tracked !== undefined &&
      tracked.alive &&
      bottomRowLaneThreat(this.world.tileMap, tracked, this.world.frame)
    )
  }

  /** 当前赶路方向：优先路径首步；还没算出路径时取目标格主轴方向。 */
  private travelDirOf(player: Tank): Direction | null {
    if (this.path.length > 0) return this.path[0]!
    const goal = this.goalCell
    if (!goal) return null
    const pc = centerCell(player)
    const dx = goal.col - pc.col
    const dy = goal.row - pc.row
    if (dx === 0 && dy === 0) return null
    if (Math.abs(dx) >= Math.abs(dy)) return dx > 0 ? 'right' : 'left'
    return dy > 0 ? 'down' : 'up'
  }

  /**
   * 「该 HUNT 目标不需要换行」（用户口径 2026-12-17，g36 0:01）：
   *   ① 玩家与目标刚好错开半行/半格（当前弹丸只擦到目标边缘）且当前实际位置能打中、
   *      开火不撞自家基地/环墙；
   *   ② 预测未来 60 拍目标敌车的位置，其 6px 弹丸带全程被地形（环墙）挡住打不到玩家；
   *   ③ 场上没有**其它**更紧急的基地威胁（别的车已能直射基地/环墙或底行横向威胁）——
   *      有的话交回常规站位/目标层处理，不能硬性原地守。
   * 返回当前格只作用于「当前 HUNT 目标不换行」；闪避/其它目标仍由各自逻辑独立覆盖。
   */
  private holdDefendShotCell(
    player: Tank,
    enemy: Tank,
  ): { cell: Cell; miss: null } | { cell: null; miss: 'other' | 'nohit' | 'exposed' } {
    const tanks = this.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || t.id === enemy.id || (t.spawnTimer ?? 0) > 0) {
        continue
      }
      const tc = centerCell(t)
      if (
        laneAhead(this.world, t) === 'base' ||
        laneAhead(this.world, t) === 'ring' ||
        cellShootsBaseAt(this.world, tc.col, tc.row) ||
        bottomRowLaneThreat(this.world.tileMap, t, this.world.frame)
      ) {
        return { cell: null, miss: 'other' }
      }
    }
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    const ecx = enemy.x + enemy.w / 2
    const ecy = enemy.y + enemy.h / 2
    let canHit = false
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const dir = AIM_DIRS[i]!
      if (baseOrRingInLine(this.world, player, dir)) continue
      if (interceptTickAt(this.world, pcx, pcy, player.bulletSpeed, enemy, dir) < 0) continue
      // 错开半行/半格：弹丸只擦目标边缘（横向/纵向偏移 > 半格）；正中对枪仍走常规站位。
      const lat = dir === 'left' || dir === 'right' ? Math.abs(pcy - ecy) : Math.abs(pcx - ecx)
      if (lat > CELL / 2) {
        canHit = true
        break
      }
    }
    if (!canHit) return { cell: null, miss: 'nohit' }
    // 预测未来 60 拍敌车位置：6px 弹丸带全程被地形挡住才算安全（不是只看此刻）。
    const path = predictEnemyPath(enemy, 60, this.world)
    const foot = footprintCells(centerCell(player))
    for (let i = 0; i < path.length; i++) {
      const p = path[i]!
      for (let j = 0; j < foot.length; j++) {
        if (tankLaneCoversCell(this.world, p.x, p.y, enemy.w, enemy.h, enemy.dir, foot[j]!)) {
          return { cell: null, miss: 'exposed' }
        }
      }
    }
    return { cell: tankCell(player), miss: null }
  }

  /** 本拍沿 `dir` 开出的炮弹是否能命中任一活敌；贴脸解再验转弯后炮口出生点。 */
  private committedShotCanHit(player: Tank, dir: Direction): boolean {
    if (!(player.bulletSpeed > 0)) return false
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    const mv = DIR_VECTORS[dir]
    const mx = pcx + mv.dx * (player.w / 2)
    const my = pcy + mv.dy * (player.h / 2)
    const tanks = this.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const e = tanks[i]!
      if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
      const cFrozen = interceptTickAt(
        this.world,
        pcx,
        pcy,
        player.bulletSpeed,
        e,
        dir,
        true,
        0,
        this.aimBox,
      )
      const cLive = interceptTickAt(
        this.world,
        pcx,
        pcy,
        player.bulletSpeed,
        e,
        dir,
        false,
        0,
        this.aimBox,
      )
      if (cFrozen < 0 && cLive < 0) continue
      const cTick = cFrozen >= 0 && cLive >= 0 ? Math.min(cFrozen, cLive) : Math.max(cFrozen, cLive)
      if (cTick > TURN_MUZZLE_GATE_TICKS) return true
      if (
        interceptTickAt(this.world, mx, my, player.bulletSpeed, e, dir, false, 0, this.aimBox) >=
          0 ||
        interceptTickAt(this.world, mx, my, player.bulletSpeed, e, dir, true, 0, this.aimBox) >= 0
      ) {
        return true
      }
    }
    return false
  }

  /** 冰期炮口几何：给定坦克左上角位置，返回能命中冻住敌人的朝向与命中拍（含 6px 弹带地形）。 */
  private freezeShotFrom(
    x: number,
    y: number,
    player: Tank,
    enemy: Tank,
    onlyDir?: Direction,
  ): { dir: Direction; tick: number } | null {
    if (!(player.bulletSpeed > 0)) return null
    const bx = x + player.w / 2
    const by = y + player.h / 2
    const probe = { x, y, w: player.w, h: player.h } as Tank
    let best: { dir: Direction; tick: number } | null = null
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const dir = AIM_DIRS[i]!
      if (onlyDir && dir !== onlyDir) continue
      if (baseInLine(this.world, probe, dir)) continue
      const tick = interceptTickAt(
        this.world,
        bx,
        by,
        player.bulletSpeed,
        enemy,
        dir,
        true,
        0,
        this.aimBox,
      )
      if (tick >= 0 && (!best || tick < best.tick)) best = { dir, tick }
    }
    return best
  }

  /** 冰期当前位置（含转向 snap）能打到目标敌人的朝向。 */
  private freezeShotDir(player: Tank, enemy: Tank): { dir: Direction; tick: number } | null {
    let best: { dir: Direction; tick: number } | null = null
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const dir = AIM_DIRS[i]!
      const vertical = dir === 'up' || dir === 'down'
      const sx = vertical ? Math.round(player.x / CELL) * CELL : player.x
      const sy = vertical ? player.y : Math.round(player.y / CELL) * CELL
      const shot = this.freezeShotFrom(sx, sy, player, enemy, dir)
      if (shot && (!best || shot.tick < best.tick)) best = shot
    }
    return best
  }

  /**
   * 冰期 HUNT 站位（用户口径 2026-12-17 g20 二次回放）：
   *   · 当前能打到目标 ⇒ 不换位（返回当前格）；
   *   · 否则忽略背击/侧击/错开半格优先级，取「步行可达、不用开墙、最早火线覆盖」的落点。
   */
  private freezeStanceCell(player: Tank, enemy: Tank): Cell | null {
    if (this.freezeShotDir(player, enemy)) return tankCell(player)
    const ec = (enemy.x / CELL) | 0
    const er = (enemy.y / CELL) | 0
    if (
      this.stanceCell &&
      this.stanceLockEnemy === enemy.id &&
      this.stanceEnemyCol === ec &&
      this.stanceEnemyRow === er &&
      this.freezeShotFrom(this.stanceCell.col * CELL, this.stanceCell.row * CELL, player, enemy)
    ) {
      return this.stanceCell
    }
    const pc = tankCell(player)
    const walk = walkDistField(this.world.tileMap, pc, 24)
    const ticksPerCell = Math.max(1, CELL / Math.max(0.5, player.speed > 0 ? player.speed : 1))
    const half = this.aimBox ? 2 : 0
    let bestCell: Cell | null = null
    let bestScore = Infinity
    const seen = new Uint8Array(25 * 25)
    const consider = (col: number, row: number): void => {
      if (col < 0 || row < 0 || col >= 25 || row >= 25) return
      const idx = row * 25 + col
      if (seen[idx]) return
      seen[idx] = 1
      if (!isPassable(this.world.tileMap, col, row, false)) return
      const d = walk[idx]!
      if (d < 0 || d > 24) return
      const shot = this.freezeShotFrom(col * CELL, row * CELL, player, enemy)
      if (!shot) return
      const score = d * ticksPerCell + shot.tick
      if (score < bestScore) {
        bestScore = score
        bestCell = { col, row }
      }
    }
    for (let col = 0; col < 25; col++) {
      const cx = col * CELL + player.w / 2
      if (cx < enemy.x - half || cx > enemy.x + enemy.w + half) continue
      for (let row = 0; row < 25; row++) consider(col, row)
    }
    for (let row = 0; row < 25; row++) {
      const cy = row * CELL + player.h / 2
      if (cy < enemy.y - half || cy > enemy.y + enemy.h + half) continue
      for (let col = 0; col < 25; col++) consider(col, row)
    }
    return bestCell
  }

  /** 冰期：朝 dir 迈一格是否缩短到当前目标 / 队列后续目标（敌人或道具）的距离。 */
  private freezeStepShrinks(player: Tank, dir: Direction, enemy: Tank): boolean {
    const pc = centerCell(player)
    const v = DIR_VECTORS[dir]
    const nx = pc.col + v.dx
    const ny = pc.row + v.dy
    if (nx < 0 || ny < 0 || nx >= GRID || ny >= GRID) return false
    const shrinks = (c: Cell): boolean =>
      Math.abs(c.col - nx) + Math.abs(c.row - ny) <
      Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row)
    if (shrinks(centerCell(enemy))) return true
    for (let i = this.goalIdx + 1; i < this.goals.length; i++) {
      const g = this.goals[i]!
      if (g.type === GOAL_HUNT || g.type === GOAL_ATTACK) {
        const id = g.trackId
        if (id !== undefined) {
          const t = this.world.allTanks.find((x) => x.id === id && x.alive)
          if (t && shrinks(centerCell(t))) return true
        }
      } else if (g.type === GOAL_PICKUP && g.cell !== undefined && g.cell >= 0) {
        const c = { col: g.cell % 25, row: Math.floor(g.cell / 25) }
        if (shrinks(c)) return true
      }
    }
    return false
  }

  /**
   * 冰期 HUNT 驾驶：能打到目标就不换位；例外 = 沿炮口方向（始终朝向目标）前进一格且
   * 距离目标/下一目标/道具缩短。返回 true = 已决定本拍动作（含原地不动）。
   */
  private freezeDrive(player: Tank, enemy: Tank): boolean {
    const shot = this.freezeShotDir(player, enemy)
    if (shot) {
      const dir = shot.dir
      const stepOk =
        !pixelStepBlocked(this.world, player, dir, Math.max(0.5, player.speed)) &&
        !tankBlockingStep(this.world, player, dir)
      if (stepOk && this.freezeStepShrinks(player, dir, enemy)) {
        this.forceMove(dir)
        return true
      }
      if (player.dir !== dir) {
        this.forceMove(dir)
        return true
      }
      this.setMove(null)
      return true
    }
    // 路径到格但像素未对齐站位（转向 snap 会把炮口压到砖）：继续对齐到站位左上角。
    const stance = this.stanceCell
    if (!stance) return false
    const dx = stance.col * CELL - player.x
    const dy = stance.row * CELL - player.y
    if (Math.abs(dx) >= CELL || Math.abs(dy) >= CELL) return false
    if (Math.abs(dx) <= 0.5 && Math.abs(dy) <= 0.5) return false
    let dir: Direction
    if (Math.abs(dx) >= Math.abs(dy)) dir = dx < 0 ? 'left' : 'right'
    else dir = dy < 0 ? 'up' : 'down'
    const blocked = (d: Direction): boolean =>
      pixelStepBlocked(this.world, player, d, Math.max(0.5, player.speed)) ||
      tankBlockingStep(this.world, player, d) !== null
    if (blocked(dir)) {
      const alt: Direction | null =
        Math.abs(dx) >= Math.abs(dy)
          ? dy < -0.5
            ? 'up'
            : dy > 0.5
              ? 'down'
              : null
          : dx < -0.5
            ? 'left'
            : dx > 0.5
              ? 'right'
              : null
      if (!alt || blocked(alt)) return false
      dir = alt
    }
    this.setMove(dir)
    return true
  }

  chooseStance(player: Tank, enemy: Tank): Cell | null {
    // 冰冻期：零风险窗口，直接走冰期炮位规则（不换位/最早火线、无背侧优先级）。
    if (this.world.freezeTimer > 0) {
      const fr = this.freezeStanceCell(player, enemy)
      if (fr) {
        const ec = (enemy.x / CELL) | 0
        const er = (enemy.y / CELL) | 0
        this.stanceEnemyCol = ec
        this.stanceEnemyRow = er
        this.stanceEnemyDir = enemyFacing(enemy)
        this.stanceTick = 0
        this.stanceCell = fr
        this.stanceFace = 0
        this.stanceLockEnemy = enemy.id
        this.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
        return fr
      }
    }
    // 终局侧翼优先（2026-12-18，g35 录像）：清场阶段（剩余敌 ≤3）目标未直射基地、
    // 且非护盾/冰冻期 ⇒ 强制背/侧击站位并启用炮弹安全切入检查，屏蔽 DEFEND 守位覆盖。
    const flank = this.endgameFlankActive(player, enemy)
    const safety =
      this.safeEntry &&
      !this.shielded(player) &&
      this.world.freezeTimer <= 0 &&
      (flank || !this.inDefendPeriod())
    const flankStickOk =
      !flank || (this.stanceCell ? this.stanceHitFace(this.stanceCell, enemy) >= 2 : false)
    // 站位目标可临时换成「正在逼近基地」的敌车（只换站位，不动 goals / trackedId）。
    // `baseFlatFace > 0` 是 defend1 族的工作点信号：那族的目标本身就是基地威胁，换站位等于
    // 放掉正在拆家的车（实测基地被拆 8.8%→11.3%）⇒ 整族关掉。
    // 目标集**内**的威胁用 `goals.length >= 4` 门控（long-hunt 只有 ~13% 是 4+ 目标）；
    // 目标集**外**的威胁无条件救（g125 的 1084 不在 goals [855,604,934] 里，人类走到
    // (16,18) 朝上把它打死，exec 的站位只为 3 个目标服务、在基地旁抖动到被拆）。
    if (this.baseFlatFace <= 0) {
      // 前瞻威胁优先（`huntBaseAhead`）：按敌车速度预测它会不会架到基地射界。
      // 比 `stanceBaseThreat` 的当前朝向判据早，且能抓住「沿基地行横移、炮口不朝基地」的车。
      // **正在打的优先，将要打的让路**：场上已有能直射基地的车时，前瞻威胁不再抢站位目标。
      const candidate =
        this.huntBaseAhead && !this.baseShooterNow() && tankCell(player).row >= 18
          ? this.baseAheadThreat()
          : null
      const ahead = candidate
      if (ahead) {
        enemy = ahead
      } else if (this.huntMultiCover && this.goals.length >= 4) {
        const threat = this.stanceBaseThreat()
        if (threat) enemy = threat
      }
    }
    // DEFEND HUNT：当前实际站位与目标错开半行/半格能安全命中、且预测敌火被地形挡住
    // ⇒ 对该目标不需要换行（g36 0:01 自毁环墙）。不硬性保持：仅当上一拍正是由本分支
    // 返回的守位格、且本拍出现其它更紧急基地威胁时，才立刻清掉该格的 stance 缓存；
    // 几何/暴露失效沿用 24 拍站位锁，避免条件逐拍抖动（600 局 A/B：全量清 422 /
    // 安全失效也清 421 / 仅 other 清 433）。
    if (!flank && this.currentGoalDefend()) {
      const hold = this.holdDefendShotCell(player, enemy)
      if (hold.cell) {
        this.holdStanceCell = hold.cell
        this.stanceEnemyCol = (enemy.x / CELL) | 0
        this.stanceEnemyRow = (enemy.y / CELL) | 0
        this.stanceEnemyDir = enemyFacing(enemy)
        this.stanceTick = 0
        this.stanceCell = hold.cell
        this.stanceFace = 0
        this.stanceLockEnemy = enemy.id
        this.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
        return hold.cell
      }
      if (this.holdStanceCell) {
        const h = this.holdStanceCell
        // 仅「出现其它更紧急基地威胁」时立刻清掉守位缓存；因几何/暴露失效则沿用 24 拍站位锁，
        // 避免条件逐拍抖动把守位格清空（600 局 A/B：全量清 422 / 安全失效清 421 / 仅 other 433）。
        const stale =
          this.stanceCell && this.stanceCell.col === h.col && this.stanceCell.row === h.row
        if (hold.miss === 'other' && stale) {
          this.stanceCell = null
          this.stanceTick = 0
          this.stanceLockEnemy = -1
          this.stanceLockUntil = -1
          this.stanceEnemyCol = -1
          this.stanceEnemyRow = -1
          this.holdStanceCell = null
        } else if (!stale) {
          this.holdStanceCell = null
        }
      }
    } else {
      this.holdStanceCell = null
    }
    const ec = (enemy.x / CELL) | 0
    const er = (enemy.y / CELL) | 0
    const eDir = enemyFacing(enemy)
    this.stanceTick += 1
    // 基地残血 + 目标正在「南下转直击」（用户口径 2026-12-17 g106 0:05）：优先驻扎底行
    // 封弹道格等它到位（对消/阻挡底行横射炮弹），不北上追远车。`bottomRowInterceptCell`
    // 只在威胁位于基地左侧/右侧时给出最底两行的封路格；退化时交回后续逻辑。
    if (
      this.world.baseHp > 0 &&
      this.world.baseHp <= 70 &&
      this.world.freezeTimer <= 0 &&
      !this.fenceActive() &&
      southLanePriorityThreat(this.world, enemy)
    ) {
      const block = bottomRowInterceptCell(this.world, player, enemy)
      const enemyRow = (enemy.y / CELL) | 0
      // 底行封弹道格（g106）或玩家在敌车北侧时取其追击/基地带截击格（g13 立即追击）；
      // 其它情形不抢原 southLaneInterceptCell 的预测拦截逻辑。
      if (block && (block.row >= GRID - 2 || tankCell(player).row < enemyRow)) {
        this.stanceEnemyCol = ec
        this.stanceEnemyRow = er
        this.stanceEnemyDir = eDir
        this.stanceTick = 0
        this.stanceCell = block
        this.stanceFace = 0
        this.stanceLockEnemy = enemy.id
        this.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
        this.southInterceptCell = null
        this.southInterceptEnemy = -1
        return block
      }
    }
    // 基地受损且南下直射威胁是主 HUNT（尚未进 DEFEND）⇒ 按双方位置/速度预测轨迹求
    // 最佳拦截格；前往路径交给 replan（A* + fireRoute 沿途开火收益）走最快且最易
    // 顺手打到敌人的路线，途中由 opportunisticFire 只做前向预判开火。
    if (
      this.world.baseHp <= 70 &&
      this.world.freezeTimer <= 0 &&
      !this.currentGoalDefend() &&
      // 玩家在敌车北侧（上方）时不下静态拦截格（会停在远程等它送进火线）：正常站位逻辑
      // 会追着它南下并在抵近底行前开火击杀（g13 0:06 用户口径「应立即追击」）。
      !(tankCell(player).row < ((enemy.y / CELL) | 0)) &&
      southLanePriorityThreat(this.world, enemy)
    ) {
      if (
        this.southInterceptEnemy !== enemy.id ||
        this.world.frame - this.southInterceptFrame >= 24
      ) {
        this.southInterceptCell = southLaneInterceptCell(this.world, player, enemy)
        this.southInterceptEnemy = enemy.id
        this.southInterceptFrame = this.world.frame
      }
      const block = this.southInterceptCell
      if (block) {
        this.stanceEnemyCol = ec
        this.stanceEnemyRow = er
        this.stanceEnemyDir = eDir
        this.stanceTick = 0
        this.stanceCell = block
        this.stanceFace = 0
        this.stanceLockEnemy = enemy.id
        this.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
        return block
      }
    } else {
      this.southInterceptCell = null
      this.southInterceptEnemy = -1
    }
    // 无 fence 且底行横向车威胁基地（含当前朝远离基地一侧、随时可回头）：优先潜入底行，
    // 用 2×2 足迹封住弹丸行（用户口径 2026-12-17，g19 k=1320）。必须排在站位粘滞/锁之前：
    // 旧守位缓存会把玩家钉在基地上方格，永远下不到底行。
    if (
      !flank &&
      this.currentGoalDefend() &&
      !this.shielded(player) &&
      !this.fenceActive() &&
      bottomRowLaneThreat(this.world.tileMap, enemy, this.world.frame)
    ) {
      const block = bottomRowInterceptCell(this.world, player, enemy)
      // 只有真拿到「最底两行」的封弹道格才强制潜入；退化到基地带内的普通格时交回原守位逻辑，
      // 避免把原本能直射威胁的守位换成更差的带内格。
      if (block && block.row >= GRID - 2) {
        this.stanceEnemyCol = ec
        this.stanceEnemyRow = er
        this.stanceEnemyDir = eDir
        this.stanceTick = 0
        this.stanceCell = block
        this.stanceFace = 0
        this.stanceLockEnemy = enemy.id
        this.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
        return block
      }
    }
    // 绕基地换侧（`huntSideSwitch`）：威胁在基地另一侧 ⇒ 先到威胁同侧的上方布位，不追尾巴。
    const sideCell = flank ? null : this.sideSwitchTarget(player, enemy)
    // 换侧不适用时清掉缓存：`huntIceCommit` 用它当门（只在「需要横穿基地换侧」时才提交冰面横走）。
    if (!sideCell) this.sideSwitchCell = null
    if (sideCell) {
      this.stanceEnemyCol = ec
      this.stanceEnemyRow = er
      this.stanceEnemyDir = eDir
      this.stanceTick = 0
      this.stanceCell = sideCell
      this.stanceFace = 0
      this.stanceLockEnemy = enemy.id
      this.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
      return sideCell
    }
    // 站位粘滞（`huntStanceStick`）：上一拍站位现在仍能打中同一目标 ⇒ 继续用，不因敌人挪一格重选。
    // 每拍验证「还能打」；不能打立即落到下面的正常重选。
    // `defendStanceStick`（A/B）：只对 DEFEND 段开（HUNT 段实测大盘负）。
    if (
      (this.huntStanceStick || (this.defendStanceStick && this.currentGoalDefend())) &&
      this.stanceCell &&
      this.stanceLockEnemy === enemy.id &&
      flankStickOk
    ) {
      const st = this.stanceCell
      const stHazard =
        safety && (flank || this.stanceFace <= 1) && this.stanceCellUnsafe(player, st)
      const dEnemy = Math.abs(st.col - ec) + Math.abs(st.row - er)
      // **粘滞位的弹道安全门**：只排「下一拍就会挨实弹」的位（`threatAt`），不排「在敌车火线带里」
      // ——后者几乎对所有守位都成立，会把粘滞变成每拍重选（整局 120→87 的反例）。
      // 护盾期子弹打不穿盾 ⇒ 不需要因实弹重选站位。
      const stUnderFire =
        !this.shielded(player) &&
        threatAt(this.world, st, tankCell(player)) >= THREAT_BULLET_PENALTY
      // **只在「贴着位」或「敌车贴身」时粘**（2026-12-14 细化）：远程锁定几拍前选的格会把路径
      // 锁死（整局 W→输 的样本），但贴身火并时来回重选站位就是挨枪的主因（g61 的 460 拍 0 发）。
      const pcNow = tankCell(player)
      const dStance = Math.abs(st.col - pcNow.col) + Math.abs(st.row - pcNow.row)
      if (dEnemy <= 12 && !stUnderFire && !stHazard && (dStance <= 2 || dEnemy <= 3)) {
        const scx = st.col * CELL + CELL
        const scy = st.row * CELL + CELL
        for (let i = 0; i < AIM_DIRS.length; i++) {
          if (interceptTickAt(this.world, scx, scy, player.bulletSpeed, enemy, AIM_DIRS[i]!) >= 0) {
            this.stanceEnemyCol = ec
            this.stanceEnemyRow = er
            this.stanceEnemyDir = eDir
            this.stanceTick = 0
            return st
          }
        }
      }
    }
    // 站位时间锁（`huntStanceLock`）：选定后 `HUNT_STANCE_LOCK_TICKS` 拍内不重选，除非目标换了
    // 或连续 `HUNT_STANCE_LOCK_UNLOCK_NOSOL` 拍无射击解（站位真的废了）。
    if (
      (this.huntStanceLock || (this.defendStanceLock && this.currentGoalDefend())) &&
      this.stanceCell &&
      this.stanceLockEnemy === enemy.id &&
      this.world.frame < this.stanceLockUntil &&
      flankStickOk &&
      !(safety && (flank || this.stanceFace <= 1) && this.stanceCellUnsafe(player, this.stanceCell))
    ) {
      this.stats.stanceLocks += 1
      return this.stanceCell
    }
    // 站位滞后（`stanceHold`，缺省 0 = 旧行为：敌车换格就重选）：
    // 敌车在移动 ⇒ `ec/er` 每拍都变 ⇒ 旧判据等于**每拍重选站位**，目标格跟着敌人滑，
    // 路径每拍重启；配合「同方向至少握 TURN_HOLD_TICKS 拍」的转向闸，坦克会在 2×2 区域里
    // 绕圈而不是推进（实测 g17-991：68 拍内只换 4 步、0 开枪、基地被拆）。
    // 这里改成「敌车漂移 ≤ stanceHold 格就沿用旧站位」，给路径一个能走完的窗口。
    const drift = Math.abs(ec - this.stanceEnemyCol) + Math.abs(er - this.stanceEnemyRow)
    if (
      this.stanceCell &&
      flankStickOk &&
      !(
        safety &&
        (flank || this.stanceFace <= 1) &&
        this.stanceCellUnsafe(player, this.stanceCell)
      ) &&
      eDir === this.stanceEnemyDir &&
      (this.stanceHold > 0 &&
      (this.stanceHoldRange <= 0 ||
        Math.abs(ec - Math.floor(player.x / CELL)) + Math.abs(er - Math.floor(player.y / CELL)) <=
          this.stanceHoldRange)
        ? drift <= this.stanceHold && this.stanceTick < STANCE_REFRESH_TICKS * 3
        : ec === this.stanceEnemyCol &&
          er === this.stanceEnemyRow &&
          this.stanceTick < STANCE_REFRESH_TICKS)
    ) {
      return this.stanceCell
    }

    // 「近开火位」只用于**单目标猎杀**（solo）：多目标清场贴脸=暴露，保持 3..5 格纪律。
    // 护盾期（用户口径 2026-12-17）：不需要 dodge/躲火线，主动贴近到错开一格的近位交换伤害。
    let soloHunt = false
    if (this.huntNearStance) {
      let huntGoals = 0
      for (const g of this.goals) if (g.type === GOAL_HUNT) huntGoals += 1
      soloHunt = huntGoals <= 1
    }
    if (this.shielded(player)) soloHunt = true
    // 终局侧翼：保持 3..5 格（不取贴脸 1 格，否则背击格会与敌车车身重叠）。
    const nearPick = flank ? false : soloHunt
    const avoidThreat = (this.huntSafeStance || flank) && !this.shielded(player)
    // 基地裸奔（敌车弹道上没有任何环墙砖）⇒ 把封路格并进候选：用车身挡那一发。
    let plate: Cell[] | null = null
    if ((this.baseSeal || this.baseSealStance) && !this.fenceActive()) {
      const p2 = sealPlate(this.world, enemy, this.baseSealCells)
      if (p2.length) plate = p2
    }
    // 基地吃紧（环墙 ≤ baseFlatFace 格）⇒ 命中面权重清零：优先「马上能打的那一枪」。
    // 依据（`tools/sim/human-replay/defend-gap.ts --trace`，g69-69-t3082）：人类在敌车正列 5 格外一发击杀，
    // 执行器去抢「背后命中面 +300」的站位，走过去的路正好把基地让开 ⇒ 61 拍被拆。
    const flatFace = flank
      ? false
      : (this.baseFlatFace > 0 && ringBricksLeft(this.world) <= this.baseFlatFace) ||
        this.currentGoalDefend() ||
        this.shielded(player)
    const faceScale = flank ? Math.max(this.huntFaceWeight, 100) : this.faceScaleFor(player, enemy)
    // ⚠ 试过「守家半径」在**站位层**限制候选：无效 —— `pickStance` 返回 null 时会回退成
    // 「直接追敌人格」，比任何站位都离家更远（5/6/8 格三档读数逐字节相同）。真要守家只能在
    // **目标选择层**（少追/不追远处目标），那是 Stage 2 的语义，不是站位旋钮。
    // ETA 优先；没有任何 ETA 候选（远距/全被挡）就回退旧评分——不能返回 null，
    // 那会让 `resolveGoal` 退回「追敌人格」（比任何站位都更远）。
    // 「预测轨迹 + 最早命中」优先（用户 2026-12-12 口径）：停 vs 移动一格，比谁更早能真打中，
    // 并避开敌方炮口轴线；没有任何时机就回退旧评分（继续追）。
    // 预测轨迹锁定 20 拍：敌车会追玩家，「我一动它就转向」⇒ 每拍重算会让预测与决策自激抖动。
    const PATH_CACHE_TICKS = 20
    if (
      !this.pathCache ||
      this.pathCacheEnemy !== enemy.id ||
      this.world.frame - this.pathCacheFrame >= PATH_CACHE_TICKS
    ) {
      this.pathCache = predictEnemyPath(enemy, 175, this.world)
      this.pathCacheFrame = this.world.frame
      this.pathCacheEnemy = enemy.id
    }
    // 「追」的候选格也用同一把 ETA 尺子：否则 9 邻域无解就回退旧评分 ⇒ 一停一追抖动。
    let oldPick: { cell: { col: number; row: number } | null } | null = null
    if (this.huntStancePath && !flank) {
      oldPick = pickStance(
        this.world,
        player,
        enemy,
        avoidThreat,
        nearPick,
        plate,
        flatFace,
        faceScale,
        this.huntStanceMax,
        this.huntStanceDist,
        null,
      )
    }
    const interceptPick =
      this.huntIntercept && !this.huntStancePath && !flank
        ? pickStanceByPath(this.world, player, enemy, {
            path: this.pathCache,
            radius: 1,
            waitAtDest: this.huntInterceptWait,
            pathAt: 24,
            horizon: 90,
            maxArrive: 60,
            etaCap: 80,
          })
        : null
    if (interceptPick) {
      this.stanceEnemyCol = ec
      this.stanceEnemyRow = er
      this.stanceEnemyDir = eDir
      this.stanceTick = 0
      this.stanceCell = interceptPick.cell
      this.stanceFace = 0
      this.stanceLockEnemy = enemy.id
      this.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
      return interceptPick.cell
    }
    const pathPick =
      this.huntStancePath && !flank
        ? pickStanceByPath(this.world, player, enemy, {
            path: this.pathCache,
            extra: oldPick?.cell ?? null,
          })
        : null
    if (pathPick) {
      this.stanceEnemyCol = ec
      this.stanceEnemyRow = er
      this.stanceEnemyDir = eDir
      this.stanceTick = 0
      this.stanceCell = pathPick.cell
      this.stanceFace = 0
      this.stanceLockEnemy = enemy.id
      this.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
      return pathPick.cell
    }
    const etaPick =
      this.huntStanceEta && !flank
        ? pickStanceEta(this.world, player, enemy, {
            // 用户口径：只比「停 vs 移动一两格」——**不选目标周围环**（那是「追」）。
            // 候选 = 原地 + 8 邻域。
            radius: 0,
            localRadius: 1,
            faceWeight: 0.5,
            keep: this.stanceCell,
          })
        : null
    const coverFn = this.huntMultiCover
      ? (col: number, row: number) => {
          this.updateCoverTargets(player)
          return this.coverAt(col, row, player)
        }
      : null
    const holdCand =
      this.huntHoldCell && !flank ? this.holdCandidate(player, enemy, faceScale) : null
    const blockBase = this.currentGoalDefend() ? this.huntBlockBase : 0
    let picked =
      etaPick && etaPick.cell
        ? etaPick
        : pickStance(
            this.world,
            player,
            enemy,
            avoidThreat,
            nearPick,
            plate,
            flatFace,
            faceScale,
            this.huntStanceMax,
            this.huntStanceDist,
            holdCand,
            coverFn,
            this.huntWalkStance,
            this.huntWalkCap,
            // 「拦在敌人与基地之间」只在 DEFEND 段生效（2026-12-16）：非 DEFEND 的 HUNT 追车
            // 需要绕侧/背命中面，全局加分整局（block12 −5 胜、block4 同分不同翻转）；
            // DEFEND 的兜底站位（defendStanceCell 无解时）若选到敌车背侧/远侧，玩家会越过基地被拆
            // （g5/g24/g61/g117/g146/g148/g160/g194 等 11 局翻转）。
            blockBase,
          )
    // 安全切入：按地图上炮弹方向/速度检查站位格，会被打中就重选避弹格。
    // 非终局只在「选了正面位」时启用（侧/背位不因路过炮弹改选）。
    if (
      safety &&
      picked.cell &&
      (flank || picked.face <= 1) &&
      this.stanceCellUnsafe(player, picked.cell)
    ) {
      const safePick = pickStance(
        this.world,
        player,
        enemy,
        avoidThreat,
        nearPick,
        plate,
        flatFace,
        faceScale,
        this.huntStanceMax,
        this.huntStanceDist,
        null,
        coverFn,
        this.huntWalkStance,
        this.huntWalkCap,
        blockBase,
        (col: number, row: number) => this.stanceCellUnsafe(player, { col, row }),
      )
      if (safePick.cell) picked = safePick
    }
    if (plate && picked.cell) {
      for (let i = 0; i < plate.length; i++) {
        if (plate[i]!.col === picked.cell.col && plate[i]!.row === picked.cell.row) {
          this.stats.seals += 1
          break
        }
      }
    }
    // DEFEND 模式的 HUNT（用户口径 2026-12-13）：站位改成「能打到它、且不比它更远离基地」的
    // 基地带格（`defendStanceCell`）。找不到就保留原站位，不强行换。
    let finalCell = picked.cell
    // 护盾期不走被动封路/守位格（g3 0:47：持盾却缩在基地左侧封路格、被逼近拆家）：
    // 用上面的激进站位（贴近到错开一格、能打到敌人的格）交换伤害。
    if (!flank && this.currentGoalDefend() && !this.shielded(player)) {
      // 告急窗口内放宽守位半径（见 `BASE_ALERT_STANCE`）：底行游走的敌车，能封/能打的位常在第 5–7 格。
      const alertNow = this.baseAlertOn && this.world.frame < this.baseAlertUntil
      let post = player
        ? defendStanceCell(
            this.world,
            player,
            enemy,
            alertNow ? this.baseAlertStance : this.defendStanceWalk,
          )
        : null
      // 近半径找不到守位 ⇒ 远半径再找一次（`defendFarFallback`，A/B，缺省关）。
      if (!post && this.defendFarFallback && player) {
        post = defendStanceCell(this.world, player, enemy, DEFEND_FAR_WALK)
      }
      // 旧口径兜底（`defendCell`：封裸奔弹道，否则威胁同侧、基地上方 2–4 行）：`defendStanceCell`
      // 的「不比威胁更远离基地」门在威胁已贴家（td ≤ 4）时几乎无解，返回 null ⇒ 落到通用追车
      // 站位（站到敌车北侧，基地在它炮口下）。只在 8 格内可用时兜底，不做长转场。
      if (!post && player) {
        const alt = defendCell(this.world, enemy)
        if (alt) {
          const wf = walkDistField(this.world.tileMap, tankCell(player), DEFEND_FAR_WALK)
          if (wf[alt.row * GRID + alt.col]! >= 0) post = alt
        }
      }
      if (post) finalCell = post
    }
    const edge = flank ? null : this.edgeInterceptCell(player, enemy)
    if (edge) finalCell = edge
    // 安全切入兜底（非 flank 时守位/边拦截覆盖后的最终格也检查一次）。
    if (
      safety &&
      finalCell &&
      (flank || this.stanceFace <= 1) &&
      this.stanceCellUnsafe(player, finalCell)
    ) {
      if (picked.cell && !this.stanceCellUnsafe(player, picked.cell)) finalCell = picked.cell
    }
    this.stanceEnemyCol = ec
    this.stanceEnemyRow = er
    this.stanceEnemyDir = eDir
    this.stanceTick = 0
    this.stanceCell = finalCell
    this.stanceFace = picked.face
    if (finalCell) {
      this.stanceLockEnemy = enemy.id
      this.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
    }
    return finalCell
  }

  /**
   * 对齐验证：把「沿 dir 对齐到列/行边界」之后的虚拟位置，对 4 个方向试一次拦截解。
   * 只服务「按目标列/行对齐」这条激进分支（站位格分支已由 `pickStance` 保证能打）。
   */
  private alignedShotExists(player: Tank, target: Tank, dir: Direction): boolean {
    const col = Math.floor(player.x / CELL)
    const row = Math.floor(player.y / CELL)
    const nx = dir === 'left' ? col * CELL : dir === 'right' ? (col + 1) * CELL : player.x
    const ny = dir === 'up' ? row * CELL : dir === 'down' ? (row + 1) * CELL : player.y
    const pcx0 = nx + player.w / 2
    const pcy0 = ny + player.h / 2
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const d = AIM_DIRS[i]!
      if (baseInLine(this.world, player, d)) continue
      if (interceptTickAt(this.world, pcx0, pcy0, player.bulletSpeed, target, d, false) >= 0)
        return true
    }
    return false
  }

  /**
   * 「这条火线还能维持几拍」：目标沿当前横向速度走出我射线（±半车宽 + 2px）需要多久。
   * 超过 `cap` 一律按 cap 记（目标静止/朝轴线走 ⇒ 长期可用）。
   */
  private coverHoldTicks(px: number, py: number, enemy: Tank, dir: Direction): number {
    const cap = 40
    const vertical = dir === 'up' || dir === 'down'
    const myPerp = vertical ? px + this.world.player!.w / 2 : py + this.world.player!.h / 2
    const ePerp = vertical ? enemy.x + enemy.w / 2 : enemy.y + enemy.h / 2
    const perpV = vertical ? enemy.vx : enemy.vy
    const half = (vertical ? enemy.w : enemy.h) / 2 + 2
    const off = ePerp - myPerp
    if (Math.abs(off) >= half) return 0
    // 只有「正在往离开射线的方向走」才有时限；朝轴线走/静止 ⇒ 按 cap。
    if (perpV === 0 || Math.sign(perpV) === -Math.sign(off)) return cap
    const ticks = (half - Math.abs(off)) / Math.abs(perpV)
    return Math.max(1, Math.min(cap, ticks))
  }

  /**
   * HUNT「火线覆盖」局部搜索（`huntLocalCover`）：在「停 / 四向 1 格」里挑火线价值最高的动作。
   *
   * 评分（用户 2026-12-12 口径）：
   *   每覆盖一辆敌车 +COVER_W；残血（一发就死）再 +LOW_HP_W；正威胁基地再 +BASE_THREAT_W；
   *   最早命中拍扣 tick*TICK_W（打得更快更好）；离基地每格扣 BASE_DIST_W（保持覆盖时向基地靠）；
   *   迈一步扣 STEP_W（能停就停，抑制机动）。
   *
   * 返回 'stay'（停最好）· 方向（迈一格最好）· null（五向都覆盖不到 ⇒ 交回原逻辑追）。
   */
  private localCoverAction(player: Tank): Direction | 'stay' | null {
    const COVER_W = 100
    const LOW_HP_W = 60
    const BASE_THREAT_W = 80
    const TICK_W = 2
    const BASE_DIST_W = 2
    const STEP_W = 8
    const LOCAL_COVER_MIN_PROB = 0.55
    const HOLD_W = 60
    const HOLD_CAP = 40
    // 只有「这一拍真能开火」时，翻盖/微移才决定产出；冷却期停住等于白站
    // （`huntHoldAim` 实测：受击只 −4%，拍 +2.3%、≤1× −9pp）。
    if (!fireReady(this.world, player)) return null
    const world = this.world
    const enemies: Tank[] = []
    for (let i = 0; i < world.allTanks.length; i++) {
      const t = world.allTanks[i]!
      if (t.alive && t.allegiance === 'enemy' && t.spawnTimer <= 0) enemies.push(t)
    }
    if (enemies.length === 0) return null
    const shotDamage = player.damage > 0 ? player.damage : 1
    const evalAt = (px: number, py: number): { cover: number; score: number } => {
      let cover = 0
      let bestTick = Infinity
      let score = 0
      for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i]!
        const ec = Math.floor((e.x + e.w / 2) / CELL)
        const er = Math.floor((e.y + e.h / 2) / CELL)
        let hitTick = -1
        let hitProb = 0
        let holdTicks = 0
        for (let d = 0; d < AIM_DIRS.length; d++) {
          const dir = AIM_DIRS[d]!
          if (baseInLine(world, player, dir)) continue
          // 与 `tryDirectFire` 同口径：`shotSolution` 自带「冻结解安全距离 / 提前量概率」门。
          // 只按 `interceptTickAt` 判会让「低概率盲射」也算覆盖 ⇒ 站在那儿不开枪（首版实测
          // 清场 −3.9pp、受击 +5.6%）。
          const sol = shotSolution(
            world,
            px + player.w / 2,
            py + player.h / 2,
            player.bulletSpeed,
            e,
            dir,
          )
          if (!sol || sol.prob < LOCAL_COVER_MIN_PROB) continue
          if (hitTick < 0 || sol.tick < hitTick) {
            hitTick = sol.tick
            hitProb = sol.prob
            holdTicks = this.coverHoldTicks(px, py, e, dir)
          }
        }
        if (hitTick < 0) continue
        cover += 1
        // 「这条火线还能维持几拍」：目标沿当前横向速度走出我射线所需拍数。
        // 没有它，「有解」就等于「值得停」——首三版实测停下来白站（命中 −15%）。
        score += COVER_W * hitProb + HOLD_W * (Math.min(holdTicks, HOLD_CAP) / HOLD_CAP) * hitProb
        if (e.hp <= shotDamage) score += LOW_HP_W
        const bd = Math.abs(ec - BASE_POS.col) + Math.abs(er - BASE_POS.row)
        if (bd <= 5) score += BASE_THREAT_W
        if (hitTick < bestTick) bestTick = hitTick
      }
      if (cover === 0) return { cover: 0, score: -Infinity }
      score -= Math.max(0, bestTick) * TICK_W
      const pc = Math.floor((px + player.w / 2) / CELL)
      const pr = Math.floor((py + player.h / 2) / CELL)
      score -= (Math.abs(pc - BASE_POS.col) + Math.abs(pr - BASE_POS.row)) * BASE_DIST_W
      return { cover, score }
    }

    const here = evalAt(player.x, player.y)
    let bestAct: Direction | 'stay' | null = here.cover > 0 ? 'stay' : null
    let bestScore = here.score
    for (let d = 0; d < AIM_DIRS.length; d++) {
      const dir = AIM_DIRS[d]!
      if (stepStatus(world, player, dir) !== 'free') continue
      const v = DIR_VECTORS[dir]
      const vertical = dir === 'up' || dir === 'down'
      // 引擎在迈步前把垂直轴 snap 到 16 的倍数（与 stepStatus 同口径）。
      const nx = vertical ? Math.round(player.x / CELL) * CELL : player.x + v.dx * CELL
      const ny = vertical ? player.y + v.dy * CELL : Math.round(player.y / CELL) * CELL
      const r = evalAt(nx, ny)
      if (r.cover === 0) continue
      const sc = r.score - STEP_W
      if (sc > bestScore) {
        bestScore = sc
        bestAct = dir
      }
    }
    if (bestAct === null) return null
    this.stats.localCoverPicks += 1
    if (bestAct === 'stay') this.stats.localCoverStill += 1
    return bestAct
  }

  /** 直接朝 dir 转向/移动一拍（绕过方向保持闸；只用于开火）。 */
  private forceMove(dir: Direction): void {
    this.moveSrc = 'force'
    this.moveDir = dir
    this.heldDir = dir
    this.heldTicks = TURN_HOLD_TICKS
  }

  /**
   * 方向保持闸：引擎里「换向」要等 `turnCooldownMs`，逐拍换向会被 revert 并把 `moving`
   * 清零（`SimulationCombat.applyTurnCooldown`）⇒ 坦克原地不动。这里保证同一方向至少发
   * `TURN_HOLD_TICKS` 拍，之后再换（等于人类玩家的操作精度）。
   */
  setMove(dir: Direction | null): void {
    if (dir !== null) this.moveSrc = this.moveSrc || 'step'
    if (dir !== null && this.turnDefer) dir = this.deferTurn(dir)
    if (dir === null) {
      this.moveDir = null
      this.heldDir = null
      this.heldTicks = 0
      return
    }
    if (this.heldDir !== null && this.heldDir !== dir && this.heldTicks < TURN_HOLD_TICKS) {
      this.moveDir = this.heldDir
      this.heldTicks += 1
      return
    }
    if (this.heldDir !== dir) {
      this.heldDir = dir
      this.heldTicks = 0
    }
    this.heldTicks += 1
    this.moveDir = dir
  }

  /**
   * 引擎换向冷却未过 ⇒ 不要请求换向：`SimulationCombat.applyTurnCooldown` 会回退朝向
   * 并把 `moving` 清零（整拍原地），这一拍本来可以沿旧方向继续走。
   * 返回「本拍实际能走的方向」。
   */
  private deferTurn(dir: Direction): Direction {
    const p = this.world.player
    if (!p) return dir
    const cd = this.world.rules?.turnCooldownMs ?? 0
    if (cd <= 0) return dir
    const committed = p.prevMoveDir ?? p.dir
    if (dir === committed) return dir
    const now = this.world.frame * TICK_MS
    if (now - (p.lastTurnMs ?? -1e9) < cd) return committed
    return dir
  }

  // ------------------------------------------------------------------ 规划

  /**
   * 车体代价图（`avoidTankBody`）：把存活敌车的 2×2 车体按 `TANK_BODY_PENALTY` 叠进 A* 成本。
   * 按帧缓存；与威胁成本合并到同一张图（`chooseAim` 只有一个威胁成本入口）。
   */
  private mergeBodyCosts(base: Float64Array | null): Float64Array {
    if (!this.bodyCache) this.bodyCache = new Float64Array(GRID * GRID)
    const body = this.bodyCache
    if (this.bodyFrame !== this.world.frame) {
      body.fill(0)
      const tanks = this.world.allTanks
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
        const c = tankCell(t)
        for (let dr = 0; dr < 2; dr++) {
          for (let dc = 0; dc < 2; dc++) {
            const col = c.col + dc
            const row = c.row + dr
            if (col < 0 || row < 0 || col >= GRID || row >= GRID) continue
            body[row * GRID + col] = TANK_BODY_PENALTY
          }
        }
      }
      this.bodyFrame = this.world.frame
    }
    if (!this.mergedCache) this.mergedCache = new Float64Array(GRID * GRID)
    const m = this.mergedCache
    for (let i = 0; i < m.length; i++) m[i] = (base ? base[i]! : 0) + body[i]!
    return m
  }

  /**
   * **1px 解锁步**（2026-12-14，g111）：到站判据是 2×2 覆盖，车身可停在格点前 ≤15px；
   * 炮口在 `左上+16`、弹丸 6px，擦到旁边砖 1–5px 就四向全无解（站桩 215 拍 0 发）。
   * 只在「目标 ≤6 格且当前无解」时，逐方向试**挪 1px 之后**是否真有解；有才走这一步。
   * 一旦有解立刻停 ⇒ 每条命最多 15 步，不会持续抖动。
   */
  /** 该朝向的炮口 6px 弹丸是否贴着砖/钢（1–5px 重叠）——擦边枪的精确签名。 */
  private muzzleClipDir(player: Tank, dir: Direction): boolean {
    const m = muzzleOf(player, dir)
    const xs = [m.x, m.x + 5]
    const ys = [m.y, m.y + 5]
    for (let a = 0; a < 2; a++) {
      for (let b = 0; b < 2; b++) {
        const c = Math.floor(xs[a]! / CELL)
        const r = Math.floor(ys[b]! / CELL)
        if (c < 0 || c >= GRID || r < 0 || r >= GRID) return true
        const t = this.world.tileMap.grid[r]![c]
        if (t === 'brick' || t === 'steel') return true
      }
    }
    return false
  }

  private unlockStep(player: Tank, tracked: Tank | undefined): Direction | null {
    if (!tracked || !tracked.alive) return null
    const tc = centerCell(tracked)
    const pc = centerCell(player)
    const dc = tc.col - pc.col
    const dr = tc.row - pc.row
    if (Math.abs(dc) + Math.abs(dr) > 6) return null
    // **只修「同列/同行差 1px」**（g111）：目标在正下/正上方（列差 ≤1）⇒ 只横挪 1px、只认上/下解；
    // 目标在正左/右（行差 ≤1）⇒ 只纵挪、只认左/右解。斜向/追击不碰（全向版 35 局翻转、净 −7）。
    let steps: readonly Direction[] = []
    let aims: readonly Direction[] = []
    if (Math.abs(dc) <= 1) {
      steps = ['left', 'right']
      aims = ['up', 'down']
    } else if (Math.abs(dr) <= 1) {
      steps = ['up', 'down']
      aims = ['left', 'right']
    } else {
      return null
    }
    for (let i = 0; i < steps.length; i++) {
      const d = steps[i]!
      if (pixelStepBlocked(this.world, player, d)) continue
      // 只走**整格判定也 free** 的那 1px：整格是 hard 的「解锁」会把车塞进墙边（g176 k=169 起分叉）。
      if (stepStatus(this.world, player, d) !== 'free') continue
      const v = DIR_VECTORS[d]
      const ghost = { x: player.x + v.dx, y: player.y + v.dy, w: player.w, h: player.h } as Tank
      for (let a = 0; a < aims.length; a++) {
        const ad = aims[a]!
        // **必须是「炮口 6px 弹丸擦砖」这一种**：远处有墙/无射界不该靠挪 1px 解决。
        if (!this.muzzleClipDir(player, ad)) continue
        const m = muzzleOf(ghost, ad)
        if (interceptTickAt(this.world, m.x, m.y, player.bulletSpeed, tracked, ad, true) >= 0)
          return d
      }
    }
    return null
  }

  private replan(from: Cell, to: Cell, detour = false): boolean {
    this.stats.replans += 1
    const isBrickGoal = isBrick(this.world, to.row, to.col)
    this.carveCell = isBrickGoal ? to : null
    const cellGoal = (this.goals[this.goalIdx]?.targetKind ?? 1) === 1
    // 威胁成本 / 开火收益都按拍缓存：本拍内多次选站（砖目标 8 候选）共用一份。
    if (this.threatFrame !== this.world.frame) {
      // 护盾期不把敌弹/敌火线当威胁（子弹被盾弹开）：A* 直接走最短路去交换伤害。
      if (this.threatAvoid && !this.shielded(this.world.player)) {
        this.threatCache = buildThreatCosts(
          this.world,
          from,
          this.threatLanePenalty > 0
            ? this.threatLanePenalty
            : this.laneTiming
              ? LANE_TIMING_PENALTY
              : 0,
          this.threatLaneCells,
          this.laneTiming,
        )
      }
      // 沿途开火收益（fire-route）：实测在 pickup 目录上改变路线顺序但**所有指标零变化**
      // （走廊把最短路锁死）。保留为设施，缺省关；`--fire-route` 打开。
      this.bonusCache = this.fireRoute ? buildFireBonus(this.world) : null
      // 路线层掩体（R13）：只算一次/拍；`coverRoute` 关时保持 null（逐字节旧行为）。
      this.coverCache = this.coverRoute
        ? buildCoverBonus(this.world, this.coverRouteBonus, this.coverRouteBonus * 0.5)
        : null
      this.threatFrame = this.world.frame
    }
    const goalType = this.goals[this.goalIdx]?.type ?? GOAL_NONE
    let threatCosts =
      this.threatAvoid && !this.shielded(this.world.player) ? this.threatCache : null
    if (this.avoidTankBody && (goalType === GOAL_HUNT || goalType === GOAL_ATTACK)) {
      threatCosts = this.mergeBodyCosts(threatCosts)
    }
    let plan = chooseAim(
      this.world,
      from,
      to,
      isBrickGoal,
      cellGoal,
      threatCosts,
      this.fireRoute ? this.bonusCache : null,
      this.coverRoute ? this.coverCache : null,
      BRICK_ROUTE_COST,
    )
    // 冰期 HUNT（用户口径 2026-12-17 g20 0:05）：路线要开墙时，若存在耗时相差 ≤2 格的
    // 无砖路线，优先走无砖路线（省下开火冷却，火线也更快打开）。
    if (
      plan &&
      this.world.freezeTimer > 0 &&
      (goalType === GOAL_HUNT || goalType === GOAL_ATTACK) &&
      !isBrickGoal
    ) {
      let cc = from.col
      let cr = from.row
      let usesBrick = false
      for (let i = 0; i < plan.length; i++) {
        const dv = DIR_VECTORS[plan[i]!]
        cc += dv.dx
        cr += dv.dy
        if (this.world.tileMap.get(cc, cr) === 'brick') {
          usesBrick = true
          break
        }
      }
      if (usesBrick) {
        const boat = (this.world.player?.boatTimer ?? 0) > 0
        const noBrick = findPath(this.world.tileMap, from, to, { ignoreWater: boat })
        if (noBrick && noBrick.length <= plan.length + 2) plan = noBrick
      }
    }
    if (!plan) {
      // 顺路拾取失败：不弹槽、不计 unreachable（它只是「顺手」），交给调用方清掉 detour。
      if (detour) return false
      this.stats.unreachable += 1
      this.stats.switches += 1
      this.path = []
      advanceGoal(this)
      return true
    }
    this.path = plan
    return true
  }
}
