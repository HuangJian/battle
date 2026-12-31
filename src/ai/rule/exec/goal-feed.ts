/**
 * exec/goal-feed.ts — Rule AI 自跑目标层注入器（满池评估与游戏内玩家代驾共用一份）。
 *
 * 单变量纪律（2026-12-24）：
 * 基线满池 `export-eval-game.ts` 的注入循环从不给目标层传全量 `prev`（传了会连带激活 HUNT nearLeadStickyId
 * 粘滞、prevPickup 拾取锁存等非 SHOOT 分支），也从不消费 `consumeReplan()`，其 `lastDecision` 只在
 * 真正 `setGoals` 注入时更新（签名不变时每拍重算 planner，签名一变立刻注入）。
 *
 * 为了让 HUNT/DEFEND/PICKUP 的注入生态与基线满池完全同构，本注入器**逐字保留上述节拍与门**，
 * 只额外：① 把 SHOOT 状态机需要的上一份目标集以独立参数 `shootPrev` 传给 planner（非 SHOOT 分支读 `prev` 不受影响）；
 * ② 传 `lastDefendFrame` / `lastShotFrame` / `lastHitFrame`（经核对只有 `shootStand` 块读取它们）；
 * `lastShotFrame`/`lastHitFrame` 初始化为开局帧（与面板同口径，避免 `-1` 让 stale 永久失效），
 * 命中计数用纯读 `enemyHitTotal` 跟踪，绝不 `world.consumeEvents()` 偷走遥测事件。
 */
import type { World } from '../../../game/World'
import { planGoals, createPlanOptionsCache, type PlanOptionsCache } from '../goals/goal-planner'
import type { AutoGoalOptions } from '../contracts/options'
import { HOLD_REINJECT_TICKS } from '../contracts/tuning'
import {
  GOAL_DEFEND,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_SHOOT,
  type GoalTokenLike,
} from '../contracts/types'
import type { GoalController } from './controller'
import { enemyHitTotal } from './tracking'

/** 签名与基线满池 `ruleSigCur` 逐字段等价（type, trackId??cell, priority, defend）。 */
function feedSig(goals: readonly GoalTokenLike[]): string {
  let s = ''
  for (let i = 0; i < goals.length; i++) {
    const g = goals[i]!
    if (i > 0) s += ','
    s += `${g.type},${g.trackId ?? g.cell ?? -2147483648},${g.priority ?? 0},${g.defend === true ? 1 : 0}`
  }
  return s
}

/**
 * 只抽取 SHOOT 状态机需要的 `prev` 片段：
 *   · SHOOT token 原样（含 cell / untilFrame / stanceSince / exactCell）；
 *   · 若上一集非 SHOOT 上带着 SHOOT 退出冷却（`untilFrame > 0`），压成一个**无 trackId 的纯冷却 token**
 *     （避免 `trackId` 被 `nearLeadStickyId` 扫描当成 HUNT 粘滞目标）。
 */
function pickShootPrev(full: readonly GoalTokenLike[]): GoalTokenLike[] {
  const out: GoalTokenLike[] = []
  for (let i = 0; i < full.length; i++) {
    const g = full[i]!
    if (g.type === GOAL_SHOOT) {
      out.push(g)
    } else if (g.type === GOAL_NAVIGATE && g.stanceHop === true && g.exactCell === true) {
      // SHOOT 人类对齐 V3：在途「精确小挪到据守位」的 NAVIGATE 原样透传，供 planner `prevHopGoal` 锁存
      // （到位后 planner 才会发位置 SHOOT；缺省 V3 不产生这种 token）。
      out.push(g)
    } else if (g.type === 3 && (g.coolCell ?? -1) >= 0) {
      // 高价值 PICKUP 让位时携带的原 SHOOT 位记忆（压缩成无真实格引用的小 token，防跨拍丢失 prevHomeCell）。
      out.push({ type: 3, targetKind: 1, cell: -1, coolCell: g.coolCell })
    } else if ((g.untilFrame ?? 0) > 0) {
      out.push({
        type: GOAL_HUNT,
        targetKind: 1,
        cell: -1,
        untilFrame: g.untilFrame,
        ...(g.coolCell !== undefined ? { coolCell: g.coolCell } : {}),
      })
    }
  }
  return out
}

export class GoalFeed {
  private fullPrev: GoalTokenLike[] = []
  private lastSig = ''
  private lastRacePickup: GoalTokenLike | null = null
  private lastDecisionFrame = -100000
  private lastDefendFrame = -1
  private lastShootFrame = -1
  private lastShotFrame = -1
  private lastHitFrame = -1
  private fireDoneSeen = -1
  private enemyHitsSeen = -1
  private holdRun = 0
  private everDecided = false
  /** 复用计划选项 scratch（P10 性能）：opts 身份变化时重建；每拍只刷动态上下文键，免去逐拍整对象展开。 */
  private planOptsSrc: AutoGoalOptions | null = null
  private planOpts: AutoGoalOptions | null = null
  private planCache: PlanOptionsCache | null = null

  /** 诊断用：最近一次规划出的目标集（只读引用，调用方不得修改）。 */
  lastGoals: readonly GoalTokenLike[] = []

  reset(): void {
    this.fullPrev = []
    this.lastSig = ''
    this.lastRacePickup = null
    this.lastDecisionFrame = -100000
    this.lastDefendFrame = -1
    this.lastShootFrame = -1
    this.lastShotFrame = -1
    this.lastHitFrame = -1
    this.fireDoneSeen = -1
    this.enemyHitsSeen = -1
    this.holdRun = 0
    this.everDecided = false
    this.lastGoals = []
    this.planOptsSrc = null
    this.planOpts = null
    this.planCache = null
  }

  /** 每拍在 `sim.tick()` 之前调用（与基线满池注入点同位）。 */
  step(world: World, ctl: GoalController, every: number, opts: AutoGoalOptions): void {
    if (world.state !== 'playing') return
    const frame = world.frame
    if (this.fireDoneSeen < 0) {
      this.fireDoneSeen = world.fireDone
      this.lastShotFrame = frame
      this.lastHitFrame = frame
    }
    if (this.enemyHitsSeen < 0) this.enemyHitsSeen = enemyHitTotal(world)
    if (world.fireDone > this.fireDoneSeen) {
      this.fireDoneSeen = world.fireDone
      this.lastShotFrame = frame
    }
    const hits = enemyHitTotal(world)
    if (hits > this.enemyHitsSeen) {
      this.enemyHitsSeen = hits
      this.lastHitFrame = frame
    }

    const interval = Math.max(1, Math.floor(every))
    // 基线满池：`t - ruleLastDecision >= RULE_EVERY` 且 `ruleLastDecision` 只在注入时更新（首拍 `ruleLastDecision=-every`）。
    const isFirst = !this.everDecided
    const rel = this.everDecided ? frame - this.lastDecisionFrame : interval
    // SHOOT 人类对齐 V3：在途小挪 `NAVIGATE` 到点被弹槽后 `goalCell===null`（直到下个 12 拍决策窗
    // 才重规划 = 空站 0–11 拍不开火）。V3 下目标集被消费空时立即重规划。
    const v3NoGoal = (opts.shootAlignV3 ?? 0) > 0 && this.everDecided && ctl.goalCell === null
    if (isFirst || rel >= interval || this.holdRun >= HOLD_REINJECT_TICKS || v3NoGoal) {
      if (opts !== this.planOptsSrc) {
        this.planOptsSrc = opts
        this.planOpts = { ...opts }
        this.planCache = createPlanOptionsCache()
      }
      const po = this.planOpts!
      // 关键：不传全量 `prev`（保持非 SHOOT 分支的 `opts.prev === undefined` 基线语义），SHOOT 用 `shootPrev`。
      po.prev = undefined
      po.shootPrev = pickShootPrev(this.fullPrev)
      // 高价值竞速承诺窗口回传（独立元数据通道，既不进 `opts.prev`，也不进 `goals` 污染 `pickShootPrev`）。
      po.prevRacePickup = this.lastRacePickup
      po.lastDefendFrame = this.lastDefendFrame
      po.lastShootFrame = this.lastShootFrame
      po.lastShotFrame = this.lastShotFrame
      po.lastHitFrame = this.lastHitFrame
      const plan = planGoals(world, po, { planner: 'auto', tank: ctl.selfTank() }, this.planCache!)
      const goals = plan.goals
      this.lastRacePickup = plan.racePickup ?? null
      this.lastGoals = goals
      for (let i = 0; i < goals.length; i++) {
        const g = goals[i]!
        if (g.defend === true || g.type === GOAL_DEFEND) {
          this.lastDefendFrame = frame
          break
        }
      }
      if (goals.some((g) => g.type === GOAL_SHOOT)) this.lastShootFrame = frame

      const sig = feedSig(goals)
      const frozen = this.holdRun >= HOLD_REINJECT_TICKS
      // 与基线满池一致：签名不变不重注入（t===0/首拍注入）；baseFallbackActive 时不抢方向盘。
      if (
        goals.length > 0 &&
        !ctl.baseFallbackActive &&
        (sig !== this.lastSig || isFirst || frozen || v3NoGoal)
      ) {
        ctl.setGoals(goals)
        this.lastSig = sig
        this.lastDecisionFrame = frame
        this.holdRun = 0
      } else if (sig !== this.lastSig) {
        // 签名变了但因 baseFallbackActive 未注入：记录最近计算签名避免每拍刷 planGoals 以外的差异。
        // 基线旧代码 `ruleLastDecision` 不动（下拍仍重算）；这里保留同一行为（不改 lastDecisionFrame）。
      }
      // `fullPrev` 每次规划都更新（SHOOT 的 stanceSince/untilFrame 续约靠它）。
      this.fullPrev = goals
      this.everDecided = this.lastDecisionFrame !== -100000
      if (v3NoGoal && this.lastDecisionFrame !== frame && ctl.baseFallbackActive) {
        this.lastDecisionFrame = frame
      }
    }

    // 基线满池在 sim.tick() 后更新 holdRun；放在下一拍 step 开头读的是上一拍结束后的执行器状态，等价。
    this.holdRun =
      ctl.goalCell === null || ctl.goals[ctl.goalIdx] === undefined ? this.holdRun + 1 : 0
  }
}
