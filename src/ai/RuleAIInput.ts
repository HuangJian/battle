/**
 * RuleAIInput — 把 Rule AI（`src/ai/rule/`）包成 `InputLike`，给游戏模式代驾用。
 *
 * 为什么需要它：`GoalController` 是「目标层注入 + 执行器」两段式，本身实现了
 * `InputLike`，但目标集要由调用方按周期注入（面板口径：每 12 拍重算 `planGoals`，
 * 签名不变不重注入）。游戏侧的三处代驾都走本类：
 *
 *   · 躺赢模式（coop）：P1 人类，P2 由本输入驾驶；
 *   · 督战模式（spectate / spectateDual）：P1（和 P2）由本输入驾驶；
 *   · 天降神兵守卫：每个守卫一个实例，`controlledTank` 解析到该守卫。
 *
 * 与 `GodAIInput` 的对应关系：`controlledTank` 同口径（缺省 `w.player`），
 * 决策完全由 Rule AI 负责；本类只做「定时注入目标 + 转发输入 + 帧收尾」。
 *
 * 确定性：零 RNG（Rule AI 不用随机），决策是 World 状态的纯函数；录制/回放
 * 因此逐帧一致。`peekMoveDirection/peekFiring` 只读已算出的本拍值，避免
 * InputRecorder 在 Simulation 没读输入的拍里触发提前 refresh（见 InputRecorder 注释）。
 */
import type { Direction } from '../constants'
import type { Tank } from '../types'
import type { World } from '../game/World'
import type { InputLike } from '../game/Input'
import { GoalController } from './rule/exec/controller'
import { planGoals } from './rule/goals/goal-planner'
import { GoalFeed } from './rule/exec/goal-feed'
import {
  PANEL_EVERY,
  PANEL_EXECUTOR_OPTIONS,
  PANEL_GOAL_OPTIONS,
  PANEL_GUARD_GOAL_OPTIONS,
} from './rule/panel'
import type { AutoGoalOptions, GoalControllerOptions } from './rule/contracts/options'
import type { GoalTokenLike } from './rule/contracts/types'

export interface RuleAIInputOptions extends GoalControllerOptions {
  /** 目标层重算周期（拍）；缺省 `PANEL_EVERY`（12，与面板 `--every` 同口径）。 */
  every?: number
  /** 目标层选项；缺省 `PANEL_GOAL_OPTIONS`（交付版缺省）。 */
  goal?: AutoGoalOptions
}

/** 目标集签名（类型 + 目标 id/格 + priority）——「签名不变不重注入」，与面板同口径。 */
function goalSignature(goals: readonly GoalTokenLike[]): string {
  let sig = ''
  for (let i = 0; i < goals.length; i++) {
    const g = goals[i]!
    if (i > 0) sig += '|'
    sig += g.trackId !== undefined ? `${g.type}:e${g.trackId}` : `${g.type}:c${g.cell ?? -1}`
    sig += `:${g.priority ?? 0}`
  }
  return sig
}

export class RuleAIInput implements InputLike {
  readonly world: World
  /** 决策控制器（诊断/测试用；不要从外部改目标注入节奏）。 */
  readonly ctl: GoalController
  private readonly every: number
  private readonly goal: AutoGoalOptions
  /** 是否只在「被控制坦克是玩家」时允许道具目标（守卫不能捡地上的道具）。 */
  private readonly pickupsForPlayersOnly: boolean
  /** 本拍已规划标记（world.frame 口径）。 */
  private plannedFrame = -1
  /** 上一次目标层决策拍。 */
  private lastDecisionFrame = -1000
  private lastSig = ''
  private prevGoals: GoalTokenLike[] = []
  private readonly goalExplicit: boolean
  private readonly feed = new GoalFeed()

  constructor(
    world: World,
    opts: RuleAIInputOptions = {},
    /** 被控制坦克解析器；缺省 `w.player`（与 GodAIInput.controlledTank 同口径）。 */
    controlledTank?: (w: World) => Tank | null,
  ) {
    this.world = world
    this.every = Math.max(1, opts.every ?? PANEL_EVERY)
    this.goalExplicit = opts.goal !== undefined
    this.goal = opts.goal ?? PANEL_GOAL_OPTIONS
    const tank = controlledTank ?? opts.controlledTank
    const playerSelf =
      tank === undefined ||
      (typeof tank !== 'function' && (tank === world.player || tank === world.player2))
    // 有解析器 ⇒ 可能是 P2/守卫：只对玩家坦克（P1/P2）开放道具目标；守卫不捡地上道具。
    this.pickupsForPlayersOnly = tank !== undefined
    this.ctl = new GoalController(world, {
      ...PANEL_EXECUTOR_OPTIONS,
      ...opts,
      // 玩家自跑/代驾接线；守卫（非玩家坦克解析器）显式保持 1 以逐字节保 freeze golden。
      baseFallbackPriority: opts.baseFallbackPriority ?? (playerSelf ? 2 : 1),
      controlledTank: tank,
      // 超道具库存分 P1/P2 两池，而规则层只读 P1 库存；非 P1 一律不许按。
      superItems: tank === undefined,
    })
  }

  /**
   * 目标层规划：每 `every` 拍（或执行器请求立刻重规划）算一次 `planGoals`，
   * 签名变了才 `setGoals`（不清掉正在跑的路径）。与 headless 面板同口径。
   */
  private plan(): void {
    const w = this.world
    if (w.state !== 'playing') return
    const frame = w.frame
    if (this.plannedFrame === frame) return

    const tank = this.ctl.selfTank()
    const isPlayerTank = tank === w.player || tank === w.player2
    if (isPlayerTank) {
      // 玩家（P1/P2 督战/代驾）：与满池 `export-eval-game.ts` 共用同一 `GoalFeed` 状态契约。
      this.feed.step(w, this.ctl, this.every, this.goal)
      this.plannedFrame = frame
      return
    }

    // 守卫等非玩家坦克：保持旧目标层快照与旧状态传参，逐字节兼容 God det freeze golden。
    const wantReplan = this.ctl.consumeReplan()
    if (this.plannedFrame >= 0 && !wantReplan && frame - this.lastDecisionFrame < this.every) return
    const baseGoal = this.goalExplicit ? this.goal : PANEL_GUARD_GOAL_OPTIONS
    const goalOpts = this.pickupsForPlayersOnly
      ? { ...baseGoal, pickupRadius: 0, pickupWide: 0, pickupFirstRadius: 0 }
      : baseGoal
    const goals = planGoals(
      w,
      { ...goalOpts, prev: this.prevGoals },
      { planner: 'auto', tank },
    ).goals
    // `prev` 每次都更新（不是只在注入时）：SHOOT 的承诺期 `untilFrame` 靠它续约。
    this.prevGoals = goals
    const sig = goalSignature(goals)
    if (goals.length > 0 && sig !== this.lastSig) {
      this.ctl.setGoals(goals)
      this.lastSig = sig
    }
    this.lastDecisionFrame = frame
    this.plannedFrame = frame
  }

  getMoveDirection(): Direction | null {
    this.plan()
    return this.ctl.getMoveDirection()
  }

  isFiring(): boolean {
    this.plan()
    return this.ctl.isFiring()
  }

  /** 录制器/观测用：读本拍已发出的输入，不触发新的决策。 */
  peekMoveDirection(): Direction | null {
    return this.ctl.peekMoveDirection()
  }

  peekFiring(): boolean {
    return this.ctl.peekFiring()
  }

  wasItemPressed(kind: 'guard' | 'frenzy' | 'rewind'): boolean {
    return this.ctl.wasItemPressed(kind)
  }

  usesHoldFire3(): boolean {
    return false
  }

  endFrame(): void {
    this.ctl.endFrame()
  }

  reset(): void {
    this.ctl.reset()
    this.plannedFrame = -1
    this.lastDecisionFrame = -1000
    this.lastSig = ''
    this.prevGoals = []
    this.feed.reset()
  }
}
