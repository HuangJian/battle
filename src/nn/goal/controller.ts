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
import { CELL, TICK_MS, type Direction } from '../../constants'
import type { InputLike } from '../../game/Input'
import type { World } from '../../game/World'
import type { Tank } from '../../types'
import type { Cell } from '../../utils/pathfind'
import { DIR_VECTORS } from '../../utils/direction'
import { dodgeL0 } from '../dodge-l0'
import { turnWillCommit } from '../../utils/turn-gate'
import {
  AIM_DIRS,
  AIM_HORIZON_TICKS,
  AIM_PREDICT_MAX_TICKS,
  BLIND_MIN_PROB,
  CROSS_WAIT_MAX_TICKS,
  FROZEN_SAFE_PX,
  LEAD_MIN_PROB,
  SHOOT_NEXT_LEAD_KEEP,
  SHOOT_NEXT_LEAD_TAKE,
  SHOOT_TURN_ADVANTAGE,
  STANCE_HOLD_NEAR,
  STANCE_REFRESH_TICKS,
  TURN_HOLD_TICKS,
} from './tuning'
import {
  baseInLine,
  frontIsBrick,
  isBrick,
  pixelStepBlocked,
  stepStatus,
  tankBlocksStep,
  tankCell,
} from './grid'
import { enemyFacing, fireReady, hitFaceScore, interceptTickAt, pickStance } from './aim'
import { chooseAim } from './pathing'
import { carvePlan, slideAlongWall } from './motion'
import { blindShotScore, leadProbability, looseShotDir, muzzleOf, shootClassAt } from './lead'
import { advanceGoal, checkHit, completeGoal, reanchor, resolveGoal } from './tracking'
import {
  CANONICAL_ORDER,
  GOAL_ATTACK,
  GOAL_CARVE,
  GOAL_HUNT,
  GOAL_NONE,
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
  /** 最近一发是否为提前量射击（`lead.ts` 概率模型放行的）；命中后计入 `stats.leadHits`。 */
  leadPending = false
  private readonly dodge: boolean
  private readonly dodgeShoot: boolean
  /** SHOOT 空放枪门：无精确解时 `blindShotScore` 低于它就不开火（0 = 关，保持旧行为）。 */
  private readonly shootMinScore: number
  /** 长提前量放行门（`leadProbability` 下限）。 */
  private readonly leadMinProb: number
  /** 横穿时机模型：预测敌人穿过当前射线，提前持火到交会拍再开。 */
  private readonly crossWait: boolean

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

  private moveDir: Direction | null = null

  /** 本拍是否开火。`motion.ts` 会置 true。 */
  firing = false

  /** 方向保持闸：同一方向至少 `TURN_HOLD_TICKS` 拍（见 `setMove`）。 */
  private heldDir: Direction | null = null
  private heldTicks = 0

  private stuck = 0
  private depth = 0
  private dirty = true

  readonly stats: GoalControllerStats = emptyStats()

  constructor(world: World, opts: GoalControllerOptions = {}) {
    this.world = world
    this.replanEvery = Math.max(1, opts.replanEvery ?? 30)
    this.horizonTicks = Math.max(0, opts.horizonTicks ?? 0)
    this.a1 = opts.a1 !== false
    this.dodge = opts.dodge !== false
    this.dodgeShoot = opts.dodgeShoot === true
    this.shootMinScore = Math.max(0, opts.shootMinScore ?? BLIND_MIN_PROB)
    this.leadMinProb = Math.max(0, Math.min(1, opts.leadMinProb ?? LEAD_MIN_PROB))
    this.crossWait = opts.crossWait !== false
  }

  // ------------------------------------------------------------------ 注入

  setGoals(goals: GoalTokenLike[], remainingTicks = 0): void {
    this.goals =
      goals.length > 1
        ? goals.slice().sort((a, b) => rankOf(a.type) - rankOf(b.type))
        : goals.slice()
    this.goalIdx = 0
    this.ticksLeft = this.horizonTicks > 0 ? this.horizonTicks : remainingTicks
    this.path = []
    this.replanTimer = 0
    this.dirty = true
    this.goalsFrame = this.world.frame
    this.lastMatchFrame = -1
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
    this.stuck = 0
    this.depth = 0
    this.dirty = true
  }

  // ------------------------------------------------------------------ InputLike

  getMoveDirection(): Direction | null {
    if (this.dirty) this.refresh()
    return this.moveDir
  }

  isFiring(): boolean {
    if (this.dirty) this.refresh()
    return this.firing
  }

  usesHoldFire3(): boolean {
    return false
  }

  wasItemPressed(): boolean {
    return false
  }

  /** 每拍收尾：把决策标记为「下一拍待算」（惰性计算，同拍多次读取只算一次）。 */
  endFrame(): void {
    this.dirty = true
  }

  /** 仲裁 → 重规划 → 跟随 → 开火裁决（每拍一次）。 */
  private refresh(): void {
    this.dirty = false
    this.moveDir = null
    this.firing = false
    if (this.world.state !== 'playing') return
    const player = this.world.player
    if (!player || !player.alive) return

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
      this.applyDodge(player)
      return
    }
    if (this.depth > 4) return
    // 命中判定：跟踪目标 hp 下降/命中计数上升 ⇒ SHOOT 完成 / HUNT 记命中但继续打。
    checkHit(this)
    if (!this.goalCell) {
      this.applyDodge(player)
      return
    }
    // A1：实体目标每拍重锚（可能当场弹槽 ⇒ 本拍不再驱动）。
    if (this.a1 && !reanchor(this)) return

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
    if (this.firing) this.stats.firingTicks += 1
    if (fireReady(this.world, player)) this.stats.readyTicks += 1
    this.applyDodge(player)
  }

  /**
   * G1：路径动作算完后套保命层。只在 dodge-l0 判定「严格更安全」时覆盖；
   * 转向是否会被引擎接受由 `turnWillCommit` 过滤（冷却内只允许继续沿已接受方向走）。
   */
  private applyDodge(player: Tank): void {
    if (!this.dodge) return
    // SHOOT 是站定对枪：dodge 会把车带离火线后回不来（g54 1271 拍只开 5 枪，人类 21 枪）。
    // 799 段 A/B：--no-dodge 1,738→1,766 中、通过 604→612，且两臂 0 死亡；只对 SHOOT 关，
    // HUNT/PICKUP/NAVIGATE 仍保留保命。
    if (this.goals[this.goalIdx]?.type === GOAL_SHOOT && !this.dodgeShoot) return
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
  private crossWaitFor(player: Tank, enemies: Tank[], dir: Direction): number {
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
      if (!(tEnter > 0 && tEnter <= CROSS_WAIT_MAX_TICKS + 80)) continue
      const enemyAlong = vertical ? enemy.y + enemy.h / 2 : enemy.x + enemy.w / 2
      const halfAlong = (vertical ? enemy.h : enemy.w) / 2
      // 子弹到达的是矩形近边，不是中心。
      const nearAlong = enemyAlong - sign * halfAlong
      const dist = (nearAlong - muzzleAlong) * sign
      if (!(dist > 0)) continue
      const d = tEnter - dist / bv
      // 不到一拍就正常开火；太远不值得站住等。
      if (!(d >= 0.75 && d <= CROSS_WAIT_MAX_TICKS)) continue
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
    // SHOOT/HUNT/ATTACK 是实体攻击目标：到达站位/敌人格不算完成，命中（或击杀）才算。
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

    // SHOOT/HUNT 在射线上时直接开火；SHOOT 命中即完成，HUNT 打完继续追（打到自己击杀为止）。
    if (this.tryDirectFire(player, goalType)) return

    // SHOOT：**人类能开的枪，执行器也开**（2026-12-10 用户裁定）。
    // 关键约束来自引擎：`SimulationCombat` 在「本拍请求的转向被拒」时会
    // **直接取消玩家的这一次开火**（`!turnAccepted && isPlayer ⇒ return`）。
    // 所以只有「朝向已经对」的那一发能真正打出去；朝向不对的拍只转向、不开火。
    // 诊断：就绪+firing 却没发出子弹 ~1,012 拍，全部是这类被取消的枪。
    if (goalType === GOAL_SHOOT) {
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
        canFireFacing && (this.shootMinScore <= 0 || facingScore >= this.shootMinScore)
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
        this.firing = true
        return
      }
      if (bestDir && bestDir !== facing) {
        this.setMove(bestDir)
        return
      }
      this.stats.silentNoLane += 1
      // 2026-12-10 站位 A/B：窗口内换位持续负收益（无预算 1,677 / 24 拍 1,614 / 延迟 1,643
      // vs 原地 1,724），故恢复原地 HOLD。四向转向仍保留（上面 AIM_DIRS 循环）。
      this.setMove(null)
      return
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
        if (isBrick(world, c.row, c.col) && !baseInLine(world, player, alignedDir)) {
          this.firing = true
          this.stats.carves += 1
        }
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
      this.replan(cell, goal)
      this.plannedGoalSeq = this.goalSeq
      this.plannedRevision = revision
      this.replanTimer = this.replanEvery
      this.lastCell = cell
    }
    if (this.path.length === 0) return

    const dir = this.path[0]!

    // ⓪ 下一步被敌车占住：先开火清路，**继续**走原来的摆位/滑墙逻辑（不要站定等死）。
    //    CARVE 实测旧行为白等 30+ 拍；站定又会让 PICKUP 丢掉绕行机会。
    if (tankBlocksStep(world, player, dir) && !baseInLine(world, player, dir)) {
      this.firing = true
    }

    // ① 摆位 / 贴墙：先问「这一步的新足迹全空吗」，而不是「格中心可通行吗」。
    //    2×2 坦克摆不下时会一直顶着墙（A* 认为可达），必须显式处理。
    const step = stepStatus(world, player, dir)
    if (step === 'hard') {
      // 优先沿路径方向微移：整格探测的 16px 会提前看到 3 列/行外的障碍，但下一个像素是空的
      // （g46-k05：x=111 向左整格碰 col5，向左 2px 仍 free；旧逻辑按「目标在右」反向右移 ⇒
      // 在 x=111..124 之间永久振荡）。脏路走到墙/对齐后自然停，下一拍重规划。
      if (!pixelStepBlocked(world, player, dir)) {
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
      if (carvePlan(this, player, cell, dir)) return
    }

    this.setMove(dir)
    if (frontIsBrick(world, player, dir) && !baseInLine(world, player, dir)) {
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
    let bestStraight = false
    // SHOOT 是「见到谁打谁」：站定对枪时人类会朝任何进入火线的敌车开火，不局限于当前跟踪的那辆
    // （2026-12-10 长片段实测：只打跟踪目标时一段只发 1.4 枪，人类 6 枪）。HUNT 仍只打跟踪目标。
    const targets: Tank[] = []
    if (tracked && tracked.alive && tracked.spawnTimer <= 0) targets.push(tracked)
    if (goalType === GOAL_SHOOT) {
      for (const t of this.world.allTanks) {
        if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
        if (tracked && t.id === tracked.id) continue
        targets.push(t)
      }
    }
    if (targets.length === 0) return false
    for (const enemy of targets) {
      for (let i = 0; i < AIM_DIRS.length; i++) {
        const dir = AIM_DIRS[i]!
        if (baseInLine(this.world, player, dir)) continue
        // 「当面命中」优先（2026-12-10）：把敌人当**静止**目标模拟一遍，能中就说明这一枪
        // 不依赖敌人保持匀速。旧版只按匀速外推解选方向，实测大量「往敌人侧面打空」
        // （敌人正好撞墙反弹 / 只差 1 格没进火线），x121·12k 的 164 次单发失败几乎全是这类。
        const frozen = interceptTickAt(this.world, pcx, pcy, player.bulletSpeed, enemy, dir, true)
        const live = interceptTickAt(this.world, pcx, pcy, player.bulletSpeed, enemy, dir, false)
        // 「当面命中」只有敌人位移 ≤ FROZEN_SAFE_PX 时才安全：子弹飞到前敌人已走出命中框时，
        // 冻结解会打空（人类 80.1% 的瞄准命中率靠的是提前量）。
        const speed = Math.hypot(enemy.vx, enemy.vy)
        const frozenSafe = frozen >= 0 && speed * frozen <= FROZEN_SAFE_PX
        let tick = -1
        let straight = false
        let prob = 0
        if (frozenSafe) {
          tick = frozen
          straight = true
          prob = 1
        } else if (live >= 0) {
          tick = live
          // 短提前量（≤ `AIM_PREDICT_MAX_TICKS`）一律放行；长提前量用敌人转向设置估概率。
          prob = live <= AIM_PREDICT_MAX_TICKS ? 1 : leadProbability(this.world, enemy, live)
          if (live > AIM_PREDICT_MAX_TICKS && prob < this.leadMinProb) continue
        } else if (frozen >= 0) {
          // 敌人会走出冻结框、又没有匀速解：仍按当面打（低概率），不白丢这一拍。
          tick = frozen
          prob = 0.3
        } else {
          continue
        }
        const face = hitFaceScore(player, enemy, dir)
        // 主键：估算命中概率；次键：命中面；三键：更早命中。
        if (
          prob > bestProb ||
          (prob === bestProb && face > bestScore) ||
          (prob === bestProb && face === bestScore && tick < bestTick)
        ) {
          bestStraight = straight
          bestProb = prob
          bestScore = face
          bestTick = tick
          bestDir = dir
        }
      }
    }
    if (!bestDir) {
      // 横穿时机：现在无解，但敌人 d 拍后会横穿当前射线，且 d 拍后这一枪真有解
      // ⇒ 主动持火，不把这一发换成低概率盲射。
      if (goalType === GOAL_SHOOT && this.crossWait && fireReady(this.world, player)) {
        const best = this.crossWaitBest(player, targets)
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
      // 命中数被开枪数卡死。只对 SHOOT 生效（HUNT 要省弹等站位）。
      if (goalType === GOAL_SHOOT) {
        for (const enemy of targets) {
          const loose = looseShotDir(this.world, player, enemy)
          if (loose && !baseInLine(this.world, player, loose.dir)) {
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
      const waitForBetterFace =
        stanceDist > 0 && stanceDist <= STANCE_HOLD_NEAR && this.stanceFace > bestScore
      if (waitForBetterFace) return false
    }

    const ready = fireReady(this.world, player)
    if (goalType === GOAL_HUNT && !ready) return false
    if (player.dir === bestDir) {
      this.moveDir = null
      this.heldDir = null
      this.heldTicks = 0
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
   * HUNT 站位（带缓存）：敌人格/朝向不变时复用 ≤ `STANCE_REFRESH_TICKS` 拍。
   * 候选枚举与评分在 `aim.pickStance`；这里只管时序。找不到可打中的站位 ⇒ null（回退追敌人格）。
   */
  chooseStance(player: Tank, enemy: Tank): Cell | null {
    const ec = (enemy.x / CELL) | 0
    const er = (enemy.y / CELL) | 0
    const eDir = enemyFacing(enemy)
    this.stanceTick += 1
    if (
      this.stanceCell &&
      ec === this.stanceEnemyCol &&
      er === this.stanceEnemyRow &&
      eDir === this.stanceEnemyDir &&
      this.stanceTick < STANCE_REFRESH_TICKS
    ) {
      return this.stanceCell
    }

    const picked = pickStance(this.world, player, enemy)
    this.stanceEnemyCol = ec
    this.stanceEnemyRow = er
    this.stanceEnemyDir = eDir
    this.stanceTick = 0
    this.stanceCell = picked.cell
    this.stanceFace = picked.face
    return picked.cell
  }

  /** 直接朝 dir 转向/移动一拍（绕过方向保持闸；只用于开火）。 */
  private forceMove(dir: Direction): void {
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

  // ------------------------------------------------------------------ 规划

  private replan(from: Cell, to: Cell): void {
    this.stats.replans += 1
    const isBrickGoal = isBrick(this.world, to.row, to.col)
    this.carveCell = isBrickGoal ? to : null
    const cellGoal = (this.goals[this.goalIdx]?.targetKind ?? 1) === 1
    const plan = chooseAim(this.world, from, to, isBrickGoal, cellGoal)
    if (!plan) {
      this.stats.unreachable += 1
      this.stats.switches += 1
      this.path = []
      advanceGoal(this)
      return
    }
    this.path = plan
  }
}
