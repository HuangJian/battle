/**
 * exec/goal-runtime.ts — 目标集注入与 override（plan P2 / D2 / D6）。
 *
 * `setGoals` 与 `override` 走同一份 `normalizeGoals`（priority 降序 / canonicalRank / 互斥 / 去重）；
 * 目标锁定（`defendTargetHold`）与 override 冷却状态归本模块，controller 不再排序/删 SHOOT/维护锁。
 */
import type { Direction } from '../../../constants'
import type { Cell } from '../../../utils/pathfind'
import { GOAL_HUNT, type GoalTokenLike } from '../types'
import { normalizeGoals } from '../goals/goal-normalize'
import { resolveGoal, type TrackingIO } from '../tracking'

/** `setGoals` 需要读写的控制器状态（GoalController 作为 io 传入）。 */
export interface GoalRuntimeIO extends TrackingIO {
  readonly horizonTicks: number
  ticksLeft: number
  readonly baseFallbackAt: number
  dirty: boolean
  turnFireDir: Direction | null
  turnFireTicks: number
  turnFireFired: boolean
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
