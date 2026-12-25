import { isShielded } from '../core/grid'
import { advanceGoal } from './tracking'
import { GOAL_ATTACK } from '../contracts/types'
import { DIR_VECTORS } from '../../../utils/direction'
import { BASE_POS } from '../../../constants'
import { GOAL_NONE } from '../contracts/types'
import { GOAL_DEFEND } from '../contracts/types'
import { matchKeyOf } from '../contracts/goal-set'
import { laneAhead } from '../core/seal'
import { centerCell } from '../core/grid'
import type { Tank } from '../../../types'
import { ringBricksLeft } from '../core/seal'
import { CELL } from '../../../constants'
import { tankCell } from '../core/grid'
import type { GoalController } from './controller'
/**
 * exec/goal-runtime.ts — 目标集注入与 override（plan P2 / D2 / D6）。
 *
 * `setGoals` 与 `override` 走同一份 `normalizeGoals`（priority 降序 / canonicalRank / 互斥 / 去重）；
 * 目标锁定（`defendTargetHold`）与 override 冷却状态归本模块，controller 不再排序/删 SHOOT/维护锁。
 */
import type { Direction } from '../../../constants'
import type { Cell } from '../../../utils/pathfind'
import { GOAL_HUNT, type GoalTokenLike } from '../contracts/types'
import { normalizeGoals } from '../goals/goal-normalize'
import { resolveGoal, type TrackingIO } from './tracking'

/** `setGoals` 需要读写的控制器状态（GoalController 作为 io 传入）。 */
export interface GoalRuntimeIO extends TrackingIO {
  readonly horizonTicks: number
  ticksLeft: number
  readonly baseFallbackAt: number
  dirty: boolean
  turnFireDir: Direction | null
  turnFireTicks: number
  turnFireFired: boolean
  travelTurnFireDir: Direction | null
  travelTurnFireReturnDir: Direction | null
  travelTurnFireTicks: number
  travelTurnFireCd: number
  holdFireRun: number
  laneStepCd: number
  laneWaitRun: number
  detourCell: Cell | null
  detourItemId: number | null
  stallFrame: number
}

export interface GoalRuntimeOptions {
  defendTargetHold?: boolean
}

export class GoalRuntime {
  private readonly defendTargetHold: boolean
  /** 最近一次 override 的原因与生效拍（诊断 + 冷却）。 */
  overrideReason = ''
  overrideFrame = -999999
  overrideCooldownUntil = -999999

  constructor(opts: GoalRuntimeOptions = {}) {
    this.defendTargetHold = opts.defendTargetHold === true
  }

  /** 注入新目标集（规范化 → 排序 → defendTargetHold → 清运行时缓存 → resolveGoal）。 */
  setGoals(io: GoalRuntimeIO, goals: readonly GoalTokenLike[], remainingTicks = 0): void {
    const prevActive = io.goals[io.goalIdx]
    const prevTracked = io.trackedId
    const nextGoals = normalizeGoals(goals)
    io.goals = nextGoals
    io.watchEpoch += 1
    let holdIdx = -1
    if (
      this.defendTargetHold &&
      io.world.frame >= io.baseFallbackAt &&
      prevActive?.type === GOAL_HUNT &&
      prevActive.defend === true &&
      prevTracked !== null
    ) {
      holdIdx = io.goals.findIndex(
        (g) => g.type === GOAL_HUNT && g.defend === true && g.trackId === prevTracked,
      )
    }
    io.goalIdx = holdIdx >= 0 ? holdIdx : 0
    io.ticksLeft = io.horizonTicks > 0 ? io.horizonTicks : remainingTicks
    io.path = []
    io.replanTimer = 0
    io.dirty = true
    io.goalsFrame = io.world.frame
    io.lastMatchFrame = -1
    io.turnFireDir = null
    io.turnFireTicks = 0
    io.turnFireFired = false
    io.travelTurnFireDir = null
    io.travelTurnFireReturnDir = null
    io.travelTurnFireTicks = 0
    io.travelTurnFireCd = 0
    io.holdFireRun = 0
    io.laneStepCd = 0
    io.laneWaitRun = 0
    io.detourCell = null
    io.detourItemId = null
    io.stallFrame = -1
    resolveGoal(io)
  }

  /**
   * 兜底/急救等中途覆盖：与 setGoals 共用同一规范化；记录 reason 与冷却，
   * 冷却期内重复 override 仍按调用方语义执行（调用方自行持有更细的门）。
   */
  override(
    io: GoalRuntimeIO,
    goals: readonly GoalTokenLike[],
    remainingTicks: number,
    reason: string,
    cooldownTicks = 0,
  ): void {
    this.overrideReason = reason
    this.overrideFrame = io.world.frame
    this.overrideCooldownUntil = io.world.frame + Math.max(0, cooldownTicks)
    this.setGoals(io, goals, remainingTicks)
  }
}

/**
 * 基地挨打 ⇒ 打开回防窗口（`BASE_ALERT_TICKS`）。
 *
 * 只看 `world.baseHp` 的变化（纯读，零 RNG）；新关卡把血量回满不会误触。
 * 回防判据本身在 `maybeBaseFallback` 里用 `alert` 放宽。
 */
export function updateBaseAlert(ctl: GoalController): void {
  if (!ctl.baseAlertOn) return
  const hp = ctl.world.baseHp
  if (ctl.baseHpSeen < 0) {
    ctl.baseHpSeen = hp
    return
  }
  if (hp < ctl.baseHpSeen) {
    ctl.baseHpSeen = hp
    ctl.baseAlertUntil = ctl.world.frame + ctl.baseAlertTicks
  }
}

export function maybeBaseFallback(ctl: GoalController): void {
  if (!ctl.huntBaseFallback) return
  // 高价值道具（freeze/bomb/fence）已在 6 格内：取消基地兜底 120 拍锁，让目标层 PICKUP 接管。
  {
    const pl = ctl.selfTank()
    if (pl && pl.alive) {
      const pcc = tankCell(pl)
      for (let i = 0; i < ctl.world.powerUps.length; i++) {
        const pu = ctl.world.powerUps[i]!
        if (!pu.alive) continue
        if (pu.type !== 'freeze' && pu.type !== 'bomb' && pu.type !== 'fence') continue
        const col = Math.floor((pu.x + pu.w / 2) / CELL)
        const row = Math.floor((pu.y + pu.h / 2) / CELL)
        if (Math.abs(col - pcc.col) + Math.abs(row - pcc.row) <= 6) {
          ctl.baseFallbackAt = -999999
          return
        }
      }
    }
  }
  if (ctl.world.frame < ctl.baseFallbackAt) return
  const bp = ctl.world.tileMap.getBasePos()
  if (!bp) return
  const bc = (bp.x / CELL) | 0
  const br = (bp.y / CELL) | 0
  /** 基地刚挨打：放宽下面四个门（目标数 / 严格判据 / 环墙 / 半径与朝向）。 */
  const alert = ctl.baseAlertOn && ctl.world.frame < ctl.baseAlertUntil
  // 只给**稀疏目标集**（主+副槽 1–2 个）用前瞻判据；快照式 3–4 目标走**严格判据**。
  // 放宽到 4 目标却用前瞻判据实测会插队 955（g29：7 格、朝下但隔环墙）⇒ 玩家被 938 挡在 (10,21)
  // 400 拍、基地被 1040 拆。所以这两道门只对「前瞻」判据生效。
  if (!alert && ctl.goals.length > ctl.huntBaseFallbackWideGoals) return
  const strict =
    !alert && ctl.huntBaseFallbackStrict && ctl.goals.length > ctl.huntBaseFallbackMaxGoals
  if (!alert && ringBricksLeft(ctl.world) > ctl.huntBaseFallbackRing) return
  // 先用「预测前进方向会架到基地射界」的前瞻威胁（`baseAheadThreat`，覆盖 g129 的 855：
  // 它沿 col 16 南下，离基地 12 格时还没进入 base 行，但预测轨迹会进）。
  // 半径**不放大**（旧版硬编码 16）：g29 的 955 在 16 格外的预测路径上，插队后玩家被三车
  // 围在 (15,20) 到死（`tmp/ab/trace-g29b`）⇒ 用 `huntBaseAheadCells`（缺省 12）。
  const radius = alert
    ? Math.max(ctl.baseAlertDist, ctl.huntBaseFallbackDist)
    : ctl.huntBaseFallbackDist
  let threat: Tank | null = null
  let best = Infinity
  if (!strict) {
    threat = ctl.baseAheadThreat(Math.max(ctl.huntBaseAheadCells, radius))
    if (threat) {
      const c = centerCell(threat)
      best = Math.abs(c.col - bc) + Math.abs(c.row - br)
    }
  }
  if (!threat) {
    const tanks = ctl.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const e = tanks[i]!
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
      const shoots = ctl.cellShootsBase(ec, er)
      if (strict) {
        // 严格判据：必须「当前就能直射基地」，或已经贴到 ≤3 格。
        if (!shoots && d > 3) continue
      } else {
        const lane = laneAhead(ctl.world, e)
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
    ctl.trackedId === null ? undefined : ctl.world.allTanks.find((t) => t.id === ctl.trackedId)
  if (tracked && tracked.alive) {
    const tc = (tracked.x / CELL) | 0
    const tr = (tracked.y / CELL) | 0
    // 当前目标已经在基地附近（≤`huntBaseFallbackTrackedDist` 格）⇒ 它自己就是威胁，不插队。
    if (Math.abs(tc - bc) + Math.abs(tr - br) <= ctl.huntBaseFallbackTrackedDist) return
  }
  const c = centerCell(threat)
  const goal: GoalTokenLike = {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(threat.aiState?.level, !!threat.bonus, c.col, c.row),
    trackId: threat.id,
    // 兜底必须抢在 SHOOT/HUNT 前面：priority 取 `ctl.baseFallbackPriority`（缺省 1 保旧口径；自跑设 2 防同 priority 1 的 PICKUP 按 canonicalRank 抢在急救 HUNT 前，g154 实证基地 70→0）。
    priority: ctl.baseFallbackPriority,
  }
  // **守家兜底要带 DEFEND 语义**：目标集里本来就有 DEFEND（注入的 DEFEND+NAVIGATE 等）且这辆车
  // **此刻真的在打基地**（裸奔弹道 / 已架在能直射基地的格上）时，这支 HUNT 是「封弹道」HUNT，
  // 站位必须走 `defendStanceCell`（封弹道 / 基地带 + 能打到威胁）。
  // 只按「集里有 DEFEND」判会过度收窄：g0/g10/g121/g125（倒数 1000 拍接管）里威胁只是逼近基地、
  // 还没架好，通用追车站位能先手打死；换成守位反而把车从击杀位拉走，基地掉得更快。
  // g154（倒数 1000 拍接管）是真案例：玩家站在底行敌车**北侧**追，敌车沿底行直射基地，
  // 70 → 0 只用 60 拍（人类同窗原地挡住并反杀）。
  let setDefend = false
  for (let i = 0; i < ctl.goals.length; i++) {
    if (ctl.goals[i]!.type === GOAL_DEFEND) {
      setDefend = true
      break
    }
  }
  if (
    setDefend &&
    (laneAhead(ctl.world, threat) === 'base' ||
      ctl.cellShootsBase((threat.x / CELL) | 0, (threat.y / CELL) | 0))
  ) {
    goal.defend = true
  }
  ctl.baseFallbackAt = ctl.world.frame + 120
  ctl.goalRuntime.override(
    ctl as unknown as GoalRuntimeIO,
    [goal, ...ctl.goals],
    0,
    'baseFallback',
    120,
  )
}

export function maybeRescueBase(ctl: GoalController): void {
  if (!ctl.baseRescue || ctl.baseRescueCd > 0) return
  const type = ctl.goals[ctl.goalIdx]?.type ?? GOAL_NONE
  if (type !== GOAL_HUNT) return
  // 只在环墙已经吃紧时才救（否则「贴到基地 4 格」几乎是常态，插队会打乱清场节奏）。
  if (ringBricksLeft(ctl.world) > 10) return
  let threat: Tank | null = null
  let threatGoal: GoalTokenLike | null = null
  let bestDist = Infinity
  for (let i = 0; i < ctl.goals.length; i++) {
    const g = ctl.goals[i]!
    if (g.type !== GOAL_HUNT || g.trackId === undefined) continue
    const t = ctl.world.allTanks.find((x) => x.id === g.trackId)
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
  if (!threat || !threatGoal || ctl.trackedId === threat.id) return
  const rest = ctl.goals.filter((g) => g !== threatGoal)
  ctl.goalRuntime.override(
    ctl as unknown as GoalRuntimeIO,
    [threatGoal, ...rest],
    ctl.ticksLeft,
    'baseRescue',
    90,
  )
  ctl.baseRescueCd = 90
  ctl.stats.baseRescues += 1
}

export function stallCheck(ctl: GoalController, player: Tank): boolean {
  const type = ctl.goals[ctl.goalIdx]?.type ?? GOAL_NONE
  if (type !== GOAL_HUNT && type !== GOAL_ATTACK) {
    ctl.stallFrame = -1
    return false
  }
  const here = tankCell(player)
  const hits = ctl.stats.hits
  const escaped =
    !ctl.stallCell ||
    Math.abs(here.col - ctl.stallCell.col) + Math.abs(here.row - ctl.stallCell.row) >= 3
  if (ctl.stallFrame < 0 || hits > ctl.stallHits || escaped) {
    ctl.stallFrame = ctl.world.frame
    ctl.stallHits = hits
    ctl.stallCell = here
    return false
  }
  if (ctl.world.frame - ctl.stallFrame < ctl.stallAbandonTicks) return false
  ctl.stallFrame = -1
  ctl.stats.unreachable += 1
  ctl.stats.switches += 1
  advanceGoal(ctl)
  return true
}

export function updateDetour(ctl: GoalController, player: Tank): void {
  const c = ctl.detourCell
  if (!c) return
  if (ctl.detourItemId !== null) {
    const pus = ctl.world.powerUps
    let alive = false
    for (let i = 0; i < pus.length; i++) {
      const pu = pus[i]!
      if (pu.alive && pu.id === ctl.detourItemId) {
        alive = true
        break
      }
    }
    if (!alive) {
      ctl.setDetour(null)
      return
    }
  }
  const here = tankCell(player)
  if (c.col >= here.col && c.col <= here.col + 1 && c.row >= here.row && c.row <= here.row + 1) {
    ctl.setDetour(null)
  }
}

export function fenceActive(ctl: GoalController): boolean {
  const e = ctl.world.fenceExpireFrame
  return e !== undefined && e > ctl.world.frame
}

export function shielded(_ctl: GoalController, player: Tank | null | undefined): boolean {
  return isShielded(player)
}

export function standingAtGoal(ctl: GoalController, player: Tank): boolean {
  const goal = ctl.goalCell
  if (!goal) return false
  const c = tankCell(player)
  return goal.col >= c.col && goal.col <= c.col + 1 && goal.row >= c.row && goal.row <= c.row + 1
}
