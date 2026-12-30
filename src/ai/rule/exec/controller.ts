import { type Direction, TICK_MS, CELL, RESPAWN_SHIELD_MS } from '../../../constants'
import { DIR_VECTORS } from '../../../utils/direction'
import {
  type BaseMove,
  type MoveSrc,
  type SurvivalDecision,
  applyHoldGate as applyHoldGateRule,
  SURVIVAL_REASON,
  arbitrateSurvival,
} from '../survival/survival'
import { TURN_HOLD_TICKS } from '../contracts/tuning'
import { shootClassAt, muzzleOf } from '../predict/lead'
import {
  snappedOverlapTank,
  overlappingTank,
  ownBaseBlocked,
  baseInLine,
  isShielded,
  stepStatus,
  pixelStepBlocked,
  tankCell,
} from '../core/grid'
import { predictHitTick } from '../core/shot-model'
import { AIM_DIRS } from '../contracts/tuning'
import { sealsLaneAt } from '../core/seal'
import { bulletBaseImpactTicks, planBaseIntercept } from '../core/base-intercept'
import { planDuelShotCancel, planPlayerBulletIntercept } from '../core/bullet-intercept'
import { southLandingDuelCell, southLaneShotWait } from '../goals/south-lane'
import { bottomLaneAlignPending } from '../goals/defend-threat'
import {
  existingBulletWouldHitStay,
  existingBulletWouldHitStep,
  laneAlignDir,
  laneCoverCountOnBox,
} from '../predict/threat'
import { turnWillCommit } from '../../../utils/turn-gate'
import { cornerAwayDir } from '../survival/corner-unlock'
import { fireReady } from '../predict/aim'
import { shieldHalfOffsetStep } from '../predict/duel-timing'
import { advanceGoal, checkHit, reanchor } from './tracking'
import { type GoalRuntimeIO } from './goal-runtime'
import {
  GOAL_ATTACK,
  GOAL_HUNT,
  GOAL_NONE,
  GOAL_SHOOT,
  type GoalControllerOptions,
  type GoalControllerStats,
  type GoalTokenLike,
} from '../contracts/types'
import type { InputLike } from '../../../game/Input'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import type { Cell } from '../../../utils/pathfind'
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
export type { GoalControllerOptions, GoalControllerStats, GoalTokenLike }

/** 贴边/被挡零进展自救阈值（拍）：有移动请求且方向下一像素被地形挡死、连续零位移这么多拍后改判。 */
const ZERO_PROGRESS_TICKS = 24

import { ControllerDelegates } from './controller-delegates'
export class GoalController extends ControllerDelegates implements InputLike {
  constructor(world: World, opts: GoalControllerOptions = {}) {
    super(world, opts)
  }

  // ------------------------------------------------------------------ 注入

  get moveDir(): Direction | null {
    return this.driving ? this.draftPreview : this.committedMoveDir
  }
  set moveDir(v: Direction | null) {
    if (this.driving) {
      this.draftDir = v
      this.draftPreview = v
      this.draftApplyHoldGate = false
      if (this.draftGateActive) this.draftOverridden = true
    } else {
      this.committedMoveDir = v
    }
  }
  /** 诊断：本拍 moveDir 的写入者（drive/dodge/align/seal/step），trace 用。 */
  get moveSrc(): MoveSrc {
    return this.driving ? this.draftMoveSrc : this.committedMoveSrc
  }
  set moveSrc(v: MoveSrc) {
    if (this.driving) this.draftMoveSrc = v
    else this.committedMoveSrc = v
  }

  setDraftMoveDir(v: Direction | null): void {
    this.moveDir = v
  }

  setGoals(goals: GoalTokenLike[], remainingTicks = 0): void {
    // 规范化/排序/互斥/defendTargetHold 已迁入 exec/goal-runtime.ts（plan P2 D2）。
    this.goalRuntime.setGoals(this as unknown as GoalRuntimeIO, goals, remainingTicks)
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
    this.survivalState.heldDir = null
    this.survivalState.heldTicks = 0
    this.survivalState.muzzleEvadeDir = null
    this.survivalState.muzzleEvadeUntil = -1
    this.survivalState.muzzlePowerHold = false
    this.trackedId = null
    this.lastKnownCell = null
    this.mismatchStreak = 0
    this.goalsFrame = 0
    this.lastMatchFrame = -1
    this.trackedHp = 0
    this.trackedHitCount = 0
    this.turnFireDir = null
    this.turnFireTicks = 0
    this.turnFireFired = false
    this.turnFireCooldown = 0
    this.travelTurnFireDir = null
    this.travelTurnFireReturnDir = null
    this.travelTurnFireTicks = 0
    this.travelTurnFireCd = 0
    this.laneDuelAlignStep = false
    this.pendingLaneAlignDir = null
    this.iceLaneCommitDir = null
    this.iceLaneCommitUntil = -1
    this.iceLaneCommitGoalSeq = -1
    this.iceLaneCommitGoalIdx = -1
    this.holdFireRun = 0
    this.hopFireStall = 0
    this.stuck = 0
    this.depth = 0
    this.detourCell = null
    this.detourItemId = null
    this.stallFrame = -1
    this.stallHits = 0
    this.stallCell = null
    this.stanceSelector.reset()
    this.baseFallbackAt = -999999
    this.survivalState.iceCommitDir = null
    this.survivalState.iceCommitUntil = -1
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

  pressGuard = false
  pressFrenzy = false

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
  refresh(): void {
    this.dirty = false
    this.driving = false
    this.moveDir = null
    this.moveSrc = ''
    this.draftGateActive = false
    this.draftGateDir = null
    this.draftOverridden = false
    this.draftApplyHoldGate = false
    this.safeEntryStep = null
    this.firing = false
    this.laneDuelAlignStep = false
    this.fireAimDir = null
    this.opfireFired = false
    if (this.world.state !== 'playing') return
    const player = this.selfTank()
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
      this.travelTurnFireDir = null
      this.travelTurnFireReturnDir = null
      this.travelTurnFireTicks = 0
      this.runDodgeOnly(player)
      return
    }
    if (this.turnFireCooldown > 0) this.turnFireCooldown -= 1
    if (this.travelTurnFireCd > 0) this.travelTurnFireCd -= 1
    if (this.depth > 4) return
    // 命中判定：跟踪目标 hp 下降/命中计数上升 ⇒ 记命中；击杀才弹槽（SHOOT 与 HUNT 同口径）。
    checkHit(this)
    if (!this.goalCell) {
      this.runDodgeOnly(player)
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
    // 目标集/槽位切换 ⇒ 重新计时：旧目标的采样格不能跨目标沿用（g106 k=479 误弹 16105）。
    if (this.watchGoalEpoch !== this.watchEpoch) {
      this.watchGoalEpoch = this.watchEpoch
      this.watchCell = null
      this.watchTick = 0
      this.watchCarves = this.stats.carves
    }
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
      // 位置型 SHOOT 的「零位移站定狙击」就是目标本身，不是卡死：已站在据守格上时不弹槽。
      const curTok = this.goals[this.goalIdx]
      const posShootHolding =
        curTok?.type === GOAL_SHOOT && (curTok.targetKind ?? 1) === 1 && this.standingAtGoal(player)
      if (!moved && !carved && !posShootHolding) {
        this.stats.unreachable += 1
        this.stats.switches += 1
        advanceGoal(this)
        return
      }
    }
    this.drive(player)
    if (this.superItems) this.updateSuperItems(player)
    // 反步护栏（g106 k=200–220）：路径首步是 down、输出却是 up/left 时，停一拍等下一拍重规划。
    // 对齐/换向的微移只能朝路径方向，否则就是「一格往返、基地没人管」。
    if (
      this.safeEntryStep === null &&
      this.draftMoveSrc === 'drive' &&
      this.draftDir !== null &&
      this.path.length > 0
    ) {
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
    // 同拍既开火又转弯（用户口径 2026-12-19 g36 0:17）：按开火方向决定先后 ——
    // 开火方向 == 当前朝向 ⇒ 先打再转（本拍原地沿当前朝向开火，下一拍再转）；
    // 否则先转再打（以开火方向为准，不让路径方向/生存层把它拧到别的方向放空枪）。
    if (this.firing && this.fireAimDir !== null) {
      if (this.fireAimDir === player.dir) {
        // 先打再转：只有本拍真能开出一发（冷却就绪）才原地开火并推迟转向；
        // 冷却中只是按住扳机，不该为此放弃本拍的转向/走位。
        if (
          fireReady(this.world, player) &&
          this.draftPreview !== null &&
          this.draftPreview !== player.dir
        ) {
          this.setDraftMoveDir(null)
        }
      } else if (this.draftPreview !== this.fireAimDir) {
        this.setDraftMoveDir(this.fireAimDir)
      }
    }
    const baseMove = this.currentBaseMove()
    this.driving = false
    const goalType = this.goals[this.goalIdx]?.type ?? GOAL_NONE
    const trackedTank =
      this.trackedId !== null
        ? this.world.allTanks.find((t) => t.id === this.trackedId && t.alive)
        : undefined
    const ctx = this.survivalCtx
    ctx.stages = undefined
    ctx.firing = this.firing
    ctx.opfireFired = this.opfireFired
    ctx.turnFireDir = this.turnFireDir
    ctx.carveCell = this.carveCell
    ctx.goalCell = this.goalCell
    ctx.stanceCell = this.stanceCell
    ctx.goalType = goalType
    ctx.goalTargetKind = this.goals[this.goalIdx]?.targetKind ?? 1
    ctx.stanceHop = this.goals[this.goalIdx]?.stanceHop === true
    ctx.standingAtGoal = this.standingAtGoal(player)
    ctx.baseFallbackActive = this.baseFallbackActive
    ctx.fenceActive = this.fenceActive()
    ctx.defendPeriod = this.inDefendPeriod()
    const landingCell =
      this.stanceSelector.state.lastStrategy === 'south-landing-duel' &&
      trackedTank &&
      (goalType === GOAL_HUNT || goalType === GOAL_ATTACK || goalType === GOAL_SHOOT)
        ? southLandingDuelCell(this.world, player, trackedTank)
        : -1
    // LD 策略激活期间（底行 ≤3 格切入段）关闭闪避/脱离，避免把切入动作拧回横向抖动。
    ctx.landingDuel = landingCell >= 0
    const decision = arbitrateSurvival(this.world, player, baseMove, ctx, this.survivalProposals)
    this.applySnappedGate(player, decision)
    this.commitSurvival(decision)
    this.applyExistingBulletGate(player, decision)
    // 玩家被在飞弹命中前的「横向切出 / 开枪对消」（g62 0:09）：切不出来就转向对消。
    const playerInterceptFire = this.applyPlayerBulletIntercept(player)
    // 边角互卡死锁（两车 AABB 相交、没有可分离步）⇒ 打死挡路车，别一直空推。
    const overlapDeadlockFire = this.applyOverlapDeadlock(player)
    // 贴边/被地形挡死的零进展自救（g62 0:29 画面：底边持续请求 down 直到结束）。
    this.applyZeroProgressEscape(player)
    // 开火方向与最终提交方向不一致（被生存层改向）⇒ 取消这一枪，避免朝别的方向放空枪。
    if (this.firing && this.fireAimDir !== null) {
      const fd = this.moveDir ?? player.dir
      if (fd !== this.fireAimDir) this.firing = false
    }
    const baseInterceptFire = this.applyBaseIntercept(player)
    // 南下拦截面（用户口径 2026-12-26 修订，取代 2026-12-19 盲射压制）：玩家尚在赶往底行、
    // 列处于底行敌车与基地之间 ⇒ 只对场上真实来袭弹算对消拍（到拍开火 / 等 N 拍）；
    // 无来袭弹或已错过拦截窗口返回 -1 交回正常开火（有真实命中才打，不盲射封锁空耗冷却）。
    // g11 入列追击期：开火只走对目标的前向枪，不在此处沿任意方向压制。
    const fieldChase =
      this.stanceSelector.state.lastStrategy === 'south-column-chase' ||
      this.stanceSelector.state.lastStrategy === 'south-backstab' ||
      this.southQuickChase(player)
    // 底行直击错位对齐窗口（s34-t58 t2161）：先对齐敌车弹道；没有在飞直击基地横向
    // 敌弹时，不用南下拦截面顺路枪耗掉对消那一发的冷却（有真实来袭弹仍保留对消）。
    const bottomLaneAligning =
      trackedTank !== undefined &&
      this.stanceSelector.state.lastStrategy === 'bottom-row-lane' &&
      bottomLaneAlignPending(this.world, player, trackedTank) &&
      laneAlignDir(player, trackedTank) !== null
    let incomingBaseHoriz = false
    if (bottomLaneAligning) {
      const bullets = this.world.bullets
      for (let i = 0; i < bullets.length; i++) {
        const b = bullets[i]!
        if (!b.alive || b.isPlayer || b.allegiance !== 'enemy') continue
        if (b.dir !== 'left' && b.dir !== 'right') continue
        if (bulletBaseImpactTicks(this.world, b) > 0) {
          incomingBaseHoriz = true
          break
        }
      }
    }
    const southLaneWait =
      this.laneDuelAlignStep || fieldChase || (bottomLaneAligning && !incomingBaseHoriz)
        ? -1
        : southLaneShotWait(this.world, player)
    if (southLaneWait > 0) {
      this.firing = false
    } else if (southLaneWait === 0) {
      this.firing = true
      this.fireAimDir = this.moveDir ?? player.dir
    }
    // P4′：对枪对消窗口（等冷却保持弹带位置 / 到点开火对撞敌弹），放在最后避免被 southLane 等覆盖。
    const duelCancelFire = this.applyDuelShotCancel(player)
    if (baseMove.dir === null) this.applyShieldHalfOffset(player, trackedTank)
    // 硬门（用户口径 2026-12-17）：**严禁向自家基地开火**。按本拍子弹真正会飞的方向
    // （`moveDir` 为空 = 不转向，沿当前朝向 `player.dir`）再判一次基地弹道，堵住所有分支。
    if (this.firing) {
      const fireDir = this.moveDir ?? player.dir
      if (baseInLine(this.world, player, fireDir) || ownBaseBlocked(this.world, player, fireDir)) {
        this.firing = false
      } else if (
        // 用户口径 2026-12-17 g106 0:03：转向开火前先算这一发沿实际提交朝向能不能命中目标；
        // 不能就取消（旧版可能按旧朝向判定开火，转向后炮弹打到墙/空地，白耗冷却）。
        !baseInterceptFire &&
        !playerInterceptFire &&
        !duelCancelFire &&
        !overlapDeadlockFire &&
        this.moveDir !== null &&
        this.moveDir !== player.dir &&
        !this.carveCell &&
        !this.committedShotCanHit(player, fireDir)
      ) {
        // 仅保留「实际弹道前方是砖」的拆墙枪；钢铁/空地/打不到敌人的转向枪一律取消。
        const mz = muzzleOf(player, fireDir)
        if (shootClassAt(this.world, mz.x, mz.y, fireDir, player) !== 'carve') {
          this.firing = false
        }
      }
    }
    if (this.firing) this.stats.firingTicks += 1
    if (fireReady(this.world, player)) this.stats.readyTicks += 1
    const movedPx = Math.abs(player.x - this.lastPx) + Math.abs(player.y - this.lastPy)
    if (this.lastPx < 0 || movedPx > 0.05) {
      this.motionStall = 0
      this.stallEscapes = 0
    } else if (this.moveDir !== null) this.motionStall += 1
    this.lastPx = player.x
    this.lastPy = player.y
  }

  /** 停滞看门狗：HUNT/ATTACK 在 `stallAbandonTicks` 拍内既无命中、也没离开过锚点 3 格 ⇒ 判不可达。 */

  /** 顺路拾取：道具没了 / 已到 ⇒ 结束并回到主线（下一拍重规划）。 */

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

  /**
   * 冰面横向提交（`huntIceCommit`，缺省开：`false` 为 A/B 关断）：见 `types.GoalControllerOptions.huntIceCommit`。
   *
   * 引擎轴锁（`SimulationCombat.integrateVelocity`）在冰上要求 `|vx| >= |vy|` 才换轴；
   * 满速滑行时 `vy` 按 `ICE_DECEL_TRACTION=0.05` 衰减、`vx` 单拍只涨 `ICE_ACCEL_TRACTION×speed`，
   * 需连续按横向 ~21 拍。规则层每 12 拍会因漂一行做垂向纠偏，正好在轴翻转前一拍把 `vy` 重新
   * 拉满（g129 实测：x 170+ 拍不动）⇒ 这里提交一个方向，最多 `HUNT_ICE_COMMIT_TICKS` 拍不换向。
   */

  /** 坦克中心格是否冰面（与引擎 `integrateVelocity` 同一取样口径）。 */

  /** 玩家是否处于护盾期（子弹被弹开 ⇒ 无需躲弹/避火线，可站定交换伤害）。 */

  /**
   * G1：路径动作算完后套保命层。只在 dodge-l0 判定「严格更安全」时覆盖；
   * 转向是否会被引擎接受由 `turnWillCommit` 过滤（冷却内只允许继续沿已接受方向走）。
   */

  /** 玩家 2×2 足迹是否已覆盖当前驾驶目标格（空间目标的「已到位」口径）。 */

  /**
   * 进火线前等窗口：`dir` 这一步新进入的两格被某辆近处敌车枪口覆盖、且它 cd ≤ 8 拍
   * （马上要开枪）⇒ true（本拍停住等）。已经等满 `LANE_WAIT_MAX_TICKS` 就不再等。
   */

  /** 给定格集合落在多少辆「cd ≤ readyTicks 的敌车」炮口轴线上（`maxCells` 格内，按车去重）。 */

  /** 当前 2×2 足迹是否已经压在近处敌方枪口射线上。 */

  /**
   * 当前朝向**前方**（任意距离 / 任意横向 / 不看遮挡）的最近敌人。交火站定只问两件事：
   * 「不朝基地」和「这一发还在冷却」（用户 2026-12-11 口径：不要加那么多限制）。
   *
   * 旧版按 `opportunisticFire` 口径卡了 ≤5 格、横向 ≤0.75 格、射线不被砖挡 + 剩余路径 ≥4 格
   * + `itemSlackTicks() > 150` —— 五个限制叠起来，550 场景只多打 12 发。这里只留
   * `baseInLine`（不许朝自家基地）与 `cdLeft > 0`（还在冷却），其余全交给实测。
   */
  /** 指定朝向上是否存在可命中的敌车（不设 OPFIRE 距离门；只用于判定误触发的开火是否有效）。 */

  /**
   * 提前规避：`pref` 的落点若与敌弹时间对齐，返回一个**仍然朝目标**且「落点安全 +
   * 本拍走得动」的方向；没有更好的就原样返回（宁可直走也不停步 —— 停步会被同一发
   * 子弹追上，还把预算烧光）。用户口径 2026-12-10：看到炮弹会落在前进位置就要提前绕开。
   */

  /**
   * 「不着急」判定（用户 2026-12-10：结合道具倒计时）：当前目标道具的剩余寿命，比
   * 「沿现有路线开过去」的预计耗时多出一大截 ⇒ 放开战斗节奏（转向开火放宽 + 站定射击），
   * 换命中与击杀；快消失时照旧抢时间。
   * 拿不到剩余寿命（非 PICKUP / 目标格上没有存活道具）⇒ 不放宽。
   */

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

  /** 本帧「HUNT 目标只有一辆」（`huntSoloTune` 的门控键，逐帧缓存）。 */
  /** 「直行到头可抵达直射位」判据见 `defend-threat.ts::downLaneFiringThreat`（目标层/站位层单一来源）。 */

  /** 空间目标：顺路/转向开火只对这些目标生效（SHOOT/HUNT 站定对枪、CARVE 拆墙另算）。 */

  /** 场上存活、已落地的敌人（转向开火不考虑生成中的：子弹穿过去、打不死的对手不值得回头）。 */

  /**
   * 同 `sideShotProb`，额外返回贡献最大概率的那个敌人的**纵向距离**（px）——
   * 触发门好区分「贴身威胁（值得为它打断收尾）」与「远处机会球（路短就别回头）」。
   */
  /** 敌车中心是否离当前路径 ≤ `ROUTE_CLEAR_CELLS` 格（「正挡在路上」）。 */

  /**
   * 边角互卡脱离方向：优先请求方向的反方向，其次选离致卡敌车更远的可行方向
   * （地形可走、转向会生效、不因垂直轴 snap 撞进坦克）。返回 null = 无可走方向。
   */

  /**
   * 特殊处理 player 与敌车边角互卡：
   *   · 未重叠但本拍移动的垂直轴 snap 会 snap 进敌车边角（g93 k=920）⇒ 取消这次转向，
   *     改向远离/反方向移动，避免引擎先 snap 再拒走造成的永久 AABB 重叠死锁；
   *   · 已经重叠 ⇒ 向远离敌车方向退出（给引擎一个脱离请求）。
   */

  /** 结束转头：清空朝向状态、进冷却、强制重规划（偏离路径后旧首步不可信）。 */

  /** SHOOT 兜底用：某方向对场上任一敌人的最高 `blindShotScore`（敌人必须在该方向前方）。 */

  /** 四向里找一个最近的横穿交会点（当前朝向没有解时用；转向也在这一步决定）。 */

  /** drive 只产出 BaseMove 草稿（moveDir/moveSrc 写入均落 draft，不碰已提交状态）。 */
  currentBaseMove(): BaseMove {
    return {
      dir: this.draftPreview,
      moveSrc: this.draftMoveSrc,
      applyHoldGate: this.draftApplyHoldGate,
      force: this.draftMoveSrc === 'force' && !this.draftApplyHoldGate,
    }
  }

  /** 两条 !goalCell 早退：baseMove={dir:null,moveSrc:''}，只跑 dodge 层。 */
  runDodgeOnly(player: Tank): void {
    const ctx = this.survivalCtx
    ctx.stages = ['base-intercept', 'dodge']
    ctx.firing = this.firing
    ctx.opfireFired = this.opfireFired
    ctx.turnFireDir = this.turnFireDir
    ctx.carveCell = this.carveCell
    ctx.goalCell = null
    ctx.stanceCell = this.stanceCell
    ctx.goalType = this.goals[this.goalIdx]?.type ?? GOAL_NONE
    ctx.goalTargetKind = this.goals[this.goalIdx]?.targetKind ?? 1
    ctx.stanceHop = this.goals[this.goalIdx]?.stanceHop === true
    ctx.standingAtGoal = false
    ctx.baseFallbackActive = this.baseFallbackActive
    ctx.fenceActive = this.fenceActive()
    ctx.defendPeriod = this.inDefendPeriod()
    ctx.landingDuel = false
    const decision = arbitrateSurvival(
      this.world,
      player,
      { dir: null, moveSrc: '' },
      ctx,
      this.survivalProposals,
    )
    ctx.stages = undefined
    this.commitSurvival(decision)
    this.applyExistingBulletGate(player, decision)
    this.applyBaseIntercept(player)
  }

  /** 仲裁后物理安全门（D3 A）：snappedOverlapTank 对临时赢家方向检查，命中修正/刹停。 */
  applySnappedGate(player: Tank, decision: SurvivalDecision): void {
    if (decision.moveDir === null) return
    if (overlappingTank(this.world, player)) return
    const hazard = snappedOverlapTank(this.world, player, decision.moveDir)
    if (!hazard) return
    const away = cornerAwayDir(this.world, player, hazard, false, decision.moveDir)
    if (away) {
      decision.moveDir = away
      decision.gate = 'force'
      decision.moveSrc = 'force'
      decision.heldDirOverride = away
      decision.holdTicks = TURN_HOLD_TICKS
      decision.replan = true
      decision.clearHeld = false
      decision.applyHoldGate = false
      decision.force = false
      decision.reasonCode = SURVIVAL_REASON.CORNER_GATE_AWAY
    } else {
      decision.moveDir = null
      decision.gate = 'force'
      decision.heldDirOverride = null
      decision.holdTicks = 0
      decision.replan = false
      decision.clearHeld = true
      decision.cancelFire = true
      decision.applyHoldGate = false
      decision.force = false
      decision.reasonCode = SURVIVAL_REASON.CORNER_GATE_STOP
    }
  }

  /**
   * 规则 2（用户口径）：本拍最终移动若会被**地图上已有的敌方炮弹**击中，则取消移动；
   * 唯一例外是帮基地挡炮弹（base-seal 封路 / 落点正好封住裸奔弹道）。
   */
  applyExistingBulletGate(player: Tank, decision: SurvivalDecision): void {
    if (this.committedMoveDir === null) return
    if (isShielded(player)) return
    if (decision.source === 'base-seal' && decision.reasonCode === SURVIVAL_REASON.SEAL_STEP) return
    if (this.moveBlocksBaseShot(player, this.committedMoveDir)) return
    if (!existingBulletWouldHitStep(this.world, player, this.committedMoveDir)) return
    // 原地不动也已经会被同一批在飞弹击中时，禁止移动只会等死（旧 threat-step 契约）；放行。
    if (existingBulletWouldHitStay(this.world, player)) return
    this.committedMoveDir = null
    this.committedMoveSrc = ''
    this.survivalState.heldDir = null
    this.survivalState.heldTicks = 0
  }

  /**
   * 直击基地在飞弹的「转向 + 开枪对消」：
   *   · `planBaseIntercept` 找到正在飞向基地、且玩家已与弹带对齐并在子弹前方的敌弹时，
   *     把本拍朝向改为 `faceDir`（垂直于来袭弹带、朝来袭弹），冷却就绪就开火。
   *     两个 6px 弹丸在同一弹带对向飞行 → 引擎 `bulletHitsBullet` 对消。
   *   · 返回 true = 本拍开火属于拦截对消（`refresh` 的转向射击命中门不再取消它）。
   *   · 不在弹带/不对齐/子弹已在身后 ⇒ 返回 false，不做额外动作。
   */
  private applyBaseIntercept(player: Tank): boolean {
    if (!this.baseIntercept) return false
    const plan = planBaseIntercept(this.world, player)
    if (!plan || !plan.alignedNow || !plan.bulletAhead) return false
    const face = plan.faceDir
    // 只改朝向请求（legacy 输入下方向即朝向）；沿弹道朝来袭弹走也仍在压线范围内。
    this.committedMoveDir = face
    this.committedMoveSrc = 'force'
    if (fireReady(this.world, player) && turnWillCommit(this.world, player, face)) {
      this.firing = true
      this.fireAimDir = face
      return true
    }
    return false
  }

  /**
   * 玩家被在飞弹命中的「开枪对消」（g62 0:09 用户口径）：
   *   · `planPlayerBulletIntercept` 只在**横向切出来不及**时给出计划（来得及交给 evade 层）；
   *   · 把本拍朝向改为来袭弹的反向（对向飞行才撞得上），冷却就绪且转向会提交就开火。
   *   · 返回 true = 本拍开火属于拦截对消（转向射击命中门不再取消它）。
   */
  /** 玩家正在「赶往 defend」：当前目标为 defend HUNT 且尚未到位（不含守家站定/拾取顺路）。 */
  private defendTravelMove(player: Tank): boolean {
    return (
      player.isPlayer === true && this.currentGoalDefend() === true && !this.standingAtGoal(player)
    )
  }

  private applyPlayerBulletIntercept(player: Tank): boolean {
    if (isShielded(player)) return false
    const plan = planPlayerBulletIntercept(this.world, player)
    if (!plan || plan.escape || plan.fireTick <= 0) return false
    const canFireNow =
      fireReady(this.world, player) && turnWillCommit(this.world, player, plan.faceDir)
    // 用户口径 2026-12-29（hard-s34-l2-t49 t1955）：赶往 defend 路上只允许「炮弹还远、
    // 本拍真能转弯开火对消」的一枪；开火后下一拍立即交回路径继续赶路。
    // 不能开火/余量不够时绝不改写朝向或刹停（旧版无条件 committedMoveDir=left 但转不过来，
    // 车原地停 7 拍）。能开火时继续走下方旧守卫（横移绕步中不抢方向盘、步点踩弹不接管），
    // 保持既有对消语义不扩散。
    const onDefendTravel = this.defendTravelMove(player)
    let defendTravelDir: Direction | null = null
    if (onDefendTravel) {
      const farEnough = plan.hitTick - plan.fireTick >= 2
      if (!canFireNow || !farEnough) return false
      defendTravelDir =
        this.committedMoveDir ?? (this.path.length > 0 ? this.path[0]! : this.draftPreview)
    }
    // 执行器已在做**这发弹的横向规避**（方向垂直于弹轴）⇒ 不抢方向盘（g3 ①：绕步优先）。
    const bv = DIR_VECTORS[plan.bullet.dir]
    const perpA: Direction = bv.dx === 0 ? 'left' : 'up'
    const perpB: Direction = bv.dx === 0 ? 'right' : 'down'
    if (this.committedMoveDir === perpA || this.committedMoveDir === perpB) return false
    // 执行器已被「在飞弹门」刹停（本拍无可提交方向）时也不抢：那说明该方向正踩在另一发弹的
    // 步点门上（g3 ①：枪未就绪时保持绕步，别先拧进弹道）。
    if (this.committedMoveDir === null) {
      if (!existingBulletWouldHitStay(this.world, player)) return false
      if (!canFireNow) return false
    }
    // 对消接管不得绕过「在飞弹门」：原地不会中弹、而朝对消方向迈一步会被命中 ⇒ 不接管。
    // 原地也已中弹时移动无额外风险，放行。
    if (
      !existingBulletWouldHitStay(this.world, player) &&
      existingBulletWouldHitStep(this.world, player, plan.faceDir)
    ) {
      return false
    }
    this.committedMoveDir = plan.faceDir
    this.committedMoveSrc = 'force'
    if (canFireNow) {
      this.firing = true
      this.fireAimDir = plan.faceDir
      // 跨向对消后下一拍起原地等转向冷却回到原路径方向，不再沿对消朝向反向滑行
      // （tryDirectFire 的 travelTurnFire 原语负责停住与复位）。
      if (onDefendTravel && defendTravelDir !== null && defendTravelDir !== plan.faceDir) {
        this.travelTurnFireDir = plan.faceDir
        this.travelTurnFireReturnDir = defendTravelDir
        this.travelTurnFireTicks = 0
      }
      return true
    }
    return false
  }

  /**
   * 对枪对消（hard-s28-l1 t2938 用户口径「对齐弹道以对枪抵消伤害」）：
   *   · 有可行对消窗口但冷却未好：停住并保持当前弹带位置（不横跳离开弹带），清保持闸；
   *   · 到点开火拍：提交 `faceDir` 与 `firing`，豁免「转向射击须打中敌车」门（这发是撞敌弹的）。
   */
  /** 护盾 HUNT 正面对峙错开半格横向轻推（自终止：到位即交回正常 drive/tryDirectFire）。 */
  private applyShieldHalfOffset(player: Tank, trackedTank: Tank | undefined): void {
    if (!player.isPlayer || (player.shieldTimer ?? 0) <= RESPAWN_SHIELD_MS) return
    if (this.goals[this.goalIdx]?.type !== GOAL_HUNT || this.inDefendPeriod()) return
    const step = shieldHalfOffsetStep(this.world, player, trackedTank)
    if (step === null) return
    this.setDraftMoveDir(step)
    this.moveSrc = 'force'
    this.firing = false
    this.survivalState.heldDir = null
    this.survivalState.heldTicks = 0
  }

  private applyDuelShotCancel(player: Tank): boolean {
    if (isShielded(player)) return false
    if ((this.goals[this.goalIdx]?.type ?? 0) !== GOAL_HUNT) return false
    if (this.inDefendPeriod()) return false
    const plan = planDuelShotCancel(this.world, player)
    if (!plan) return false
    if (
      plan.fireInTicks <= 0 &&
      fireReady(this.world, player) &&
      turnWillCommit(this.world, player, plan.faceDir) &&
      !baseInLine(this.world, player, plan.faceDir) &&
      !ownBaseBlocked(this.world, player, plan.faceDir)
    ) {
      this.committedMoveDir = plan.faceDir
      this.committedMoveSrc = 'force'
      this.survivalState.heldDir = null
      this.survivalState.heldTicks = 0
      this.firing = true
      this.fireAimDir = plan.faceDir
      return true
    }
    // 等待窗口：只拦住会偏离弹带轴线的横移，保留沿轴赶路（up/down 对垂直来弹）。
    if (!this.firing && plan.fireInTicks > 0 && this.committedMoveDir !== null) {
      const vertical = plan.faceDir === 'up' || plan.faceDir === 'down'
      const moveVertical = this.committedMoveDir === 'up' || this.committedMoveDir === 'down'
      if (vertical !== moveVertical) {
        this.committedMoveDir = null
        this.committedMoveSrc = 'force'
        this.survivalState.heldDir = null
        this.survivalState.heldTicks = 0
      }
    }
    return false
  }

  /**
   * 边角互卡死锁（g62 0:29）：两车 AABB 相交时引擎拒绝任何仍相交的移动 ⇒ 一旦重叠只能
   * 「打死挡路车」脱身。这里检测：与某辆活敌车已经重叠，且**没有任何一步能分离**
   * （含引擎垂直轴 snap + 真实步长），连续多拍空推后朝它开火。返回 true = 本拍开火属于
   * 脱困枪（转向射击命中门不再取消它）。
   */
  private applyOverlapDeadlock(player: Tank): boolean {
    const overlap = overlappingTank(this.world, player)
    // 只打敌车：己方守卫（ally）不能打、也不该朝它开枪（g62 0:29 的挡路者其实是 own ally）。
    if (!overlap || overlap.allegiance !== 'enemy' || overlap.spawnTimer > 0) return false
    if (this.motionStall < 8) return false
    // 有可分离步 ⇒ 不是死锁，交回正常走位。
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const d = AIM_DIRS[i]!
      if (!turnWillCommit(this.world, player, d)) continue
      if (stepStatus(this.world, player, d) !== 'free') continue
      // 引擎每拍先 snap 垂直轴再走 speed px；这一步若不再相交，就能靠持续走动脱开。
      const nx = player.x + DIR_VECTORS[d].dx * Math.max(0.5, player.speed)
      const ny = player.y + DIR_VECTORS[d].dy * Math.max(0.5, player.speed)
      if (!this.overlapsAnyTank(nx, ny, player)) return false
    }
    // 死锁：找一条能打到挡路车的朝向（同 HUNT 死胡同分支口径）。
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const d = AIM_DIRS[i]!
      if (!turnWillCommit(this.world, player, d)) continue
      if (baseInLine(this.world, player, d)) continue
      if (predictHitTick(this.world, player, player.bulletSpeed, overlap, d, true) < 0) continue
      if (this.dodgedShotHitsBase(player, d, overlap)) continue
      this.committedMoveDir = d
      this.committedMoveSrc = 'force'
      if (fireReady(this.world, player)) {
        this.firing = true
        this.fireAimDir = d
        return true
      }
      return false
    }
    return false
  }

  /**
   * 贴边/被挡零进展自救（g62 0:29 录像画面：玩家贴底边却持续输出 down、每拍零位移直到结束）。
   * 有移动请求但连续 `ZERO_PROGRESS_TICKS` 拍像素未动，且该方向下一像素就被地形/边界挡住
   * ⇒ 不再顶死：清方向 + 强制重规划；连续 3 次仍无进展 ⇒ 判当前目标不可达并弹槽。
   */
  applyZeroProgressEscape(player: Tank): void {
    if (this.committedMoveDir === null) return
    if (this.motionStall < ZERO_PROGRESS_TICKS) return
    const d = this.committedMoveDir
    if (!pixelStepBlocked(this.world, player, d, Math.max(0.5, player.speed))) return
    this.committedMoveDir = null
    this.committedMoveSrc = ''
    this.survivalState.heldDir = null
    this.survivalState.heldTicks = 0
    this.firing = false
    this.replanTimer = 0
    this.motionStall = 0
    this.stallEscapes += 1
    if (this.stallEscapes >= 3) {
      this.stallEscapes = 0
      this.stats.unreachable += 1
      this.stats.switches += 1
      advanceGoal(this)
      this.replanTimer = 0
    }
  }

  /** 假设车盒在 (x,y) 是否与任一存活坦克相交（死锁判定用，零分配）。 */
  private overlapsAnyTank(x: number, y: number, self: Tank): boolean {
    const tanks = this.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t === self || t.isDecoy) continue
      if (x + self.w <= t.x || t.x + t.w <= x || y + self.h <= t.y || t.y + t.h <= y) continue
      return true
    }
    return false
  }

  /** 这一步落点是否封住某辆敌车直射基地的裸奔弹道（规则 2 例外）。 */
  private moveBlocksBaseShot(player: Tank, dir: Direction): boolean {
    const v = DIR_VECTORS[dir]
    const cur = tankCell(player)
    const col = cur.col + v.dx
    const row = cur.row + v.dy
    const tanks = this.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const e = tanks[i]!
      if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
      if (sealsLaneAt(this.world, col, row, e)) return true
    }
    return false
  }

  /** 方向保持复核豁免：刻意切入火线执行拦截/冲锋/凿路的战术策略不做保持复核（交回原拦截逻辑）。 */
  private holdReviewTacticalExempt(self: Tank): boolean {
    const st = this.stanceSelector.state.lastStrategy
    if (
      st === 'south-rush-block' ||
      st === 'south-approach-block' ||
      st === 'south-column-chase' ||
      st === 'south-backstab' ||
      st === 'south-intercept' ||
      st === 'bottom-row-priority' ||
      st === 'bottom-row-lane' ||
      st === 'south-landing-duel'
    ) {
      return true
    }
    return (
      this.southDash(self) ||
      this.southQuickChase(self) ||
      this.carveCell !== null ||
      this.turnFireDir !== null
    )
  }

  /** 从 (bx,by) 转向 d 后走 1 拍速度位移的落点弹带覆盖数（引擎垂直轴 snap + 地形阻挡，纯计算零分配）。 */
  private holdReviewTurnStepLanes(
    self: Tank,
    bx: number,
    by: number,
    d: Direction,
    canBoat: boolean,
  ): number {
    const w = this.world
    const v = DIR_VECTORS[d]
    const sx = v.dx !== 0 ? bx : Math.round(bx / CELL) * CELL
    const sy = v.dy !== 0 ? by : Math.round(by / CELL) * CELL
    const sp = Math.max(0.5, self.speed)
    const nx = sx + v.dx * sp
    const ny = sy + v.dy * sp
    if (!w.rectHitsTerrain(nx, ny, self.w, self.h, canBoat)) {
      return laneCoverCountOnBox(w, nx, ny, self.w, self.h)
    }
    if (!w.rectHitsTerrain(sx, sy, self.w, self.h, canBoat)) {
      return laneCoverCountOnBox(w, sx, sy, self.w, self.h)
    }
    return laneCoverCountOnBox(w, bx, by, self.w, self.h)
  }

  /** 执行器唯一提交点：moveDir/moveSrc/heldDir/heldTicks/replanTimer/firing/stats。 */
  commitSurvival(decision: SurvivalDecision): void {
    const st = this.survivalState
    const self = this.selfTank()
    if (!self) {
      // 无控制对象（未出生 / 已阵亡）：只落原始请求，不做方向闸。
      this.committedMoveDir = decision.moveDir
      this.committedMoveSrc = decision.moveSrc
      return
    }
    let dir = decision.moveDir
    let moveSrc: MoveSrc = decision.moveSrc
    // 1) drive 草稿的 setMove 闸只在真正采用草稿时求值（等价旧 refresh：drive 的 setMove 先于 survival 层执行）。
    //    applyHoldGateRule 会改写 st.heldDir/heldTicks：若提前对 hold/force 赢家也调用，既让 hold
    //    分支一拍累加两次 heldTicks，又在 ice-commit（preserveIceHeld）期间写入输掉的草稿 heldDir，
    //    事后再劫持走位（s24 t1505–1516 path0=right 被残留 heldDir=up 顶进环墙砖）。
    const driveGate = this.draftGateActive
    // 2) survival 赢家按其 gate 语义提交。
    if (decision.gate === 'hold') {
      if (decision.moveDir !== null) moveSrc = moveSrc || 'step'
      dir = applyHoldGateRule(
        this.world,
        self,
        decision.moveDir,
        st,
        this.turnDefer,
        (d) => this.deferTurn(d),
        TURN_HOLD_TICKS,
      )
    } else if (decision.gate === 'force') {
      const preserveIceHeld =
        decision.source === 'ice-commit' &&
        decision.heldDirOverride === undefined &&
        !decision.clearHeld
      if (!preserveIceHeld) {
        if (decision.clearHeld || decision.moveDir === null) {
          st.heldDir = decision.heldDirOverride !== undefined ? decision.heldDirOverride : null
          st.heldTicks = 0
        } else {
          st.heldDir =
            decision.heldDirOverride !== undefined ? decision.heldDirOverride : decision.moveDir
          st.heldTicks = decision.holdTicks > 0 ? decision.holdTicks : TURN_HOLD_TICKS
        }
      }
    } else if (driveGate) {
      let driveGated = applyHoldGateRule(
        this.world,
        self,
        this.draftGateDir,
        st,
        this.turnDefer,
        (d) => this.deferTurn(d),
        TURN_HOLD_TICKS,
      )
      // 已到位站定后的非盾 HUNT：若方向保持闸用旧 heldDir 覆盖新草稿 draftDir，且「先被拖到保持结束落点、
      // 再执行 draftDir」会落进 ≥2 条火线而「本拍直接执行 draftDir」火线更少，则撤销本次保持覆盖改走草稿。
      if (
        !this.draftOverridden &&
        driveGated !== null &&
        driveGated !== this.draftGateDir &&
        !this.shielded(self) &&
        this.world.freezeTimer <= 0 &&
        this.goals[this.goalIdx]?.type === GOAL_HUNT &&
        this.standingAtGoal(self) &&
        !this.holdReviewTacticalExempt(self)
      ) {
        const draftDir = this.draftGateDir
        if (draftDir !== null && stepStatus(this.world, self, draftDir) === 'free') {
          const w = this.world
          const canBoat = (self.boatTimer ?? 0) > 0
          const hv = DIR_VECTORS[driveGated]
          // 按引擎 updateMovement 口径（垂直轴 snap 到 16 格网格 + 沿轴推进遇 rectHitsTerrain 即停），
          // 计算本拍加剩余保持拍内沿 heldDir 的真实可达落点（不用假想瞬移整格的 stepLaneCoverCount）。
          let hx = hv.dx !== 0 ? self.x : Math.round(self.x / CELL) * CELL
          let hy = hv.dy !== 0 ? self.y : Math.round(self.y / CELL) * CELL
          if (w.rectHitsTerrain(hx, hy, self.w, self.h, canBoat)) {
            hx = self.x
            hy = self.y
          }
          const maxPx = Math.max(0, TURN_HOLD_TICKS - st.heldTicks + 1) * Math.max(0.5, self.speed)
          const fullSteps = Math.floor(maxPx)
          for (let i = 0; i < fullSteps; i++) {
            const nx = hx + hv.dx
            const ny = hy + hv.dy
            if (w.rectHitsTerrain(nx, ny, self.w, self.h, canBoat)) break
            hx = nx
            hy = ny
          }
          const afterLanes = this.holdReviewTurnStepLanes(self, hx, hy, draftDir, canBoat)
          const nowLanes = this.holdReviewTurnStepLanes(self, self.x, self.y, draftDir, canBoat)
          if (afterLanes >= 2 && afterLanes > nowLanes) {
            driveGated = draftDir
            st.heldDir = draftDir
            st.heldTicks = 1
          }
        }
      }
      dir = this.draftOverridden ? decision.moveDir : driveGated
      if (!this.draftOverridden && this.draftGateDir !== null) moveSrc = moveSrc || 'step'
    } else if (decision.force) {
      st.heldDir = decision.moveDir
      st.heldTicks = TURN_HOLD_TICKS
    } else if (decision.applyHoldGate) {
      if (decision.moveDir !== null) moveSrc = moveSrc || 'step'
      dir = applyHoldGateRule(
        this.world,
        self,
        decision.moveDir,
        st,
        this.turnDefer,
        (d) => this.deferTurn(d),
        TURN_HOLD_TICKS,
      )
    }
    if (decision.clearHeld && decision.gate !== 'hold') {
      st.heldDir = null
      st.heldTicks = 0
    }
    this.committedMoveDir = dir
    this.committedMoveSrc = moveSrc
    // stats 映射（按所有 proposal 的 reasonCode；旧层即使被覆盖也计数）。
    for (let i = 0; i < this.survivalProposals.length; i++) {
      const rc = this.survivalProposals[i]!.reasonCode
      if (rc === SURVIVAL_REASON.SEAL_HOLD) this.stats.sealHolds += 1
      else if (rc === SURVIVAL_REASON.SEAL_STEP) this.stats.sealSteps += 1
      else if (rc === SURVIVAL_REASON.BASE_INTERCEPT_STEP) this.stats.baseInterceptSteps += 1
      else if (rc === SURVIVAL_REASON.BASE_INTERCEPT_HOLD) this.stats.baseInterceptHolds += 1
      else if (rc === SURVIVAL_REASON.EVADE) this.stats.evades += 1
      else if (rc === SURVIVAL_REASON.MUZZLE_EVADE) this.stats.muzzleEvades += 1
      else if (rc === SURVIVAL_REASON.DODGE_PERP) {
        this.stats.dodges += 1
        this.stats.dodgePerp += 1
      } else if (rc === SURVIVAL_REASON.DODGE_RETREAT) {
        this.stats.dodges += 1
        this.stats.dodgeRetreat += 1
      }
    }
    if (decision.replan) this.replanTimer = 0
    if (decision.cancelFire) this.firing = false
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
   * SHOOT 清火线：四向里「第一块打不穿的是砖、且砖后面这条车道有敌车」的方向。
   * 车道按 2×2 足迹判：纵向看敌车中心行与我相差 ≤1（含我的两行），横向同理；距离 2–14 格。
   */

  /** 这辆敌车的预测路线（按「所在格 + 目标点」缓存；纯派生值，不是玩法状态）。 */

  /** 这一向的 2 格宽车道带里、`maxAlong` 以内有没有敌车。 */

  /** 从车身沿 `dir` 还能走几格（砖/钢/基地挡）。 */

  /**
   * HUNT 站位（带缓存）：敌人格/朝向不变时复用 ≤ `STANCE_REFRESH_TICKS` 拍。
   * 候选枚举与评分在 `aim.pickStance`；这里只管时序。找不到可打中的站位 ⇒ null（回退追敌人格）。
   */

  /** 候选格 `(col,row)` 对其它威胁敌人的覆盖分。 */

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

  /** 兼容门面：站位选择委托 exec/stance-selector（P4）；face 落在 stanceFace。 */
  chooseStance(player: Tank, enemy: Tank): Cell | null {
    return this.stanceSelector.selectStance(player, enemy).cell
  }

  /** 玩家与敌车中心格的曼哈顿距离（格）。 */

  /** 当前槽是不是 DEFEND 模式的 HUNT（目标集带 DEFEND 标记 ⇒ HUNT 带 `defend`）。 */

  /** 从站位格射向目标的命中面（3 背 / 2 侧 / 1 正面错开 / 0 正面对齐）。 */

  /** 到位拍数（用于安全切入检查）。 */

  /** 到位后是否会在这段时间被敌方子弹（已有 + 敌车下一发）命中。 */

  /** 是否处于 DEFEND 段（当前 HUNT 带 defend 或目标集含 DEFEND 标记）。 */

  /** DEFEND 赶路期间：守家中且还没走到当前目标格/守位（`standingAtGoal` 为“已到位”口径）。 */

  /** 当前赶路方向：优先路径首步；还没算出路径时取目标格主轴方向。 */

  /** 本拍沿 `dir` 开出的炮弹是否能命中任一活敌（统一弹道模型，含真实炮口出生点）。 */

  /** 冰期炮口几何：给定坦克左上角位置，返回能命中冻住敌人的朝向与命中拍（含 6px 弹带地形）。 */

  /** 冰期当前位置（含转向 snap）能打到目标敌人的朝向。 */

  /** 冰期：朝 dir 迈一格是否缩短到当前目标 / 队列后续目标（敌人或道具）的距离。 */

  /** 直接朝 dir 转向/移动一拍（绕过方向保持闸；只用于开火/紧急脱离）。 */
  forceMove(dir: Direction): void {
    if (this.driving) {
      this.moveSrc = 'force'
      this.draftDir = dir
      this.draftPreview = dir
      this.draftApplyHoldGate = false
      this.draftGateActive = false
      this.draftGateDir = null
      this.draftOverridden = false
      return
    }
    this.committedMoveSrc = 'force'
    this.committedMoveDir = dir
    this.survivalState.heldDir = dir
    this.survivalState.heldTicks = TURN_HOLD_TICKS
  }

  /**
   * 方向保持闸：引擎里「换向」要等 `turnCooldownMs`，逐拍换向会被 revert 并把 `moving`
   * 清零（`SimulationCombat.applyTurnCooldown`）⇒ 坦克原地不动。这里保证同一方向至少发
   * `TURN_HOLD_TICKS` 拍，之后再换（等于人类玩家的操作精度）。
   */
  setMove(dir: Direction | null): void {
    if (this.driving) {
      if (dir !== null) {
        this.draftMoveSrc = (this.draftMoveSrc || 'step') as MoveSrc
        this.draftDir = dir
        this.draftApplyHoldGate = true
        this.draftGateActive = true
        this.draftGateDir = dir
        this.draftOverridden = false
        let pdir: Direction | null = dir
        if (this.turnDefer) pdir = this.deferTurn(pdir)
        if (
          pdir !== null &&
          this.survivalState.heldDir !== null &&
          this.survivalState.heldDir !== pdir &&
          this.survivalState.heldTicks < TURN_HOLD_TICKS
        ) {
          pdir = this.survivalState.heldDir
        }
        this.draftPreview = pdir
      } else {
        this.draftDir = null
        this.draftPreview = null
        this.draftApplyHoldGate = true
        this.draftGateActive = true
        this.draftGateDir = null
        this.draftOverridden = false
      }
      return
    }
    // 非草稿阶段（兼容直接调用）：按执行器 gate='hold' 口径提交。
    const self = this.selfTank()
    if (!self) {
      this.committedMoveDir = dir
      return
    }
    if (dir !== null) this.committedMoveSrc = (this.committedMoveSrc || 'step') as MoveSrc
    const out = applyHoldGateRule(
      this.world,
      self,
      dir,
      this.survivalState,
      this.turnDefer,
      (d) => this.deferTurn(d),
      TURN_HOLD_TICKS,
    )
    this.committedMoveDir = out
  }

  /**
   * 引擎换向冷却未过 ⇒ 不要请求换向：`SimulationCombat.applyTurnCooldown` 会回退朝向
   * 并把 `moving` 清零（整拍原地），这一拍本来可以沿旧方向继续走。
   * 返回「本拍实际能走的方向」。
   */
  deferTurn(dir: Direction): Direction {
    const p = this.selfTank()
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
   * **1px 解锁步**（2026-12-14，g111）：到站判据是 2×2 覆盖，车身可停在格点前 ≤15px；
   * 炮口在 `左上+16`、弹丸 6px，擦到旁边砖 1–5px 就四向全无解（站桩 215 拍 0 发）。
   * 只在「目标 ≤6 格且当前无解」时，逐方向试**挪 1px 之后**是否真有解；有才走这一步。
   * 一旦有解立刻停 ⇒ 每条命最多 15 步，不会持续抖动。
   */
  /** 该朝向的炮口 6px 弹丸是否贴着砖/钢（1–5px 重叠）——擦边枪的精确签名。 */
}
