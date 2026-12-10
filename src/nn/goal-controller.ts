/**
 * goal-controller.ts — **P2 的 goal-conditioned controller（v1，确定性、无 God 兜底）**。
 *
 * 设计笔记：`docs/nn/p2-executor.md`；阶段门：`plan/spatial-goal-set-policy.plan.md §5.3`。
 *
 * 为什么不用旧的 `goal-executor.ts`（T8.5）：
 *   · 那版的目标空间是 629 类 target + 单一 selectGoal argmax，与本轮 GoalToken
 *     （DEFEND/PICKUP/SHOOT/HUNT/CARVE/NAVIGATE，canonical 槽序仲裁，§3.3.2）语义不同；
 *   · 它的 L0 闪避直接复用 God reflex、回退链末位是 God-AI 兜底 —— 用户 2026-12-08 口径：
 *     **God 只做评估锚点，执行器不得回退到 God 链**；
 *   · 它不喂权重就跑不动，而 P2 的第一道门恰恰是「oracle 真值目标」的地板。
 *
 * **导航几何一律走 `src/utils/pathfind`（引擎里专供 NN 层复用的那一份）**：坦克是 2×2 格
 * 足迹、砖块按 `breakBrick` 走「凿墙路径」、钢/水/基地的通行判定都写在那里。
 * 2026-12-08 凌晨实测教训：照 16px 直觉自己写一份「按格中心/左上角」的移动逻辑，会在
 * 2×2 足迹 + 开火线几何上连环出错（顶砖不动、原地来回抖）——这是引擎既有资产，不该重造。
 *
 * 所以本文件的「不依赖 God」口径 = **不 import `GodAIInput` / `Navigator` / `FireControl` /
 * `ai/god/candidates/**`**（决策与兜底链）；`utils/` 的纯几何/寻路工具照常用（单测按名单钉死）。
 *
 * 契约：
 *   · `setGoals(goals, remainingTicks)` 注入目标集（决策点产物，沿用到下一次注入）；
 *     集合按 canonical 序重排，**当前只执行最高优先级的 valid 槽**，到/不可达就弹下一个；
 *   · 每拍只读 `world`（AGENTS §2.1），**零 RNG**（§2.3）。
 *   · 无 valid 目标 / 超时 / 全部不可达 ⇒ 原地不动（HOLD）。
 *
 * 弹槽计数不变式（P2 多目标读数靠它把「completion / 不可达 / 超时 / A1 失效 / 目标已消灭」拆开）：
 *   `stats.switches === completed + expired + unreachable + invalid + targetGone`
 *   —— 每一次弹槽都只记其中一个原因；`switches` 是总弹槽数（旧字段，语义不变）。
 *
 * **G1 保命层（2026-12-10，plan/executor-first-curriculum §2-G1）**：每拍算完路径动作后过一遍
 * `dodge-l0`，只在「移一步明显更安全」且「引擎本拍真会执行这个转向」时覆盖移动方向；
 * 覆盖后清 `heldDir`/`heldTicks` 并触发重规划。转向冷却内的候选由 `turnWillCommit` 过滤
 * （冷却中强转会被 Engine 整条回退 + `moving=false`，等于把坦克钉在弹道里）。
 * `dodge:false` 可关掉做配对零点（Stage 0 探针的「无 dodge」臂）。
 *
 * **A1 实体重锚（2026-12-08）**：entity 目标不靠持久 tank id —— 每拍用 `matchKey` 的
 * tier/bonus + 中心格漂移 ≤ `A1_DRIFT_MAX` 在存活敌人里找回同一个，找到就跟随（驾驶目标格同步更新）；
 * 连续 `A1_MISMATCH_PATIENCE` 拍失配 ⇒ `valid=0` 弹槽（计 `stats.invalid`）。
 * `a1:false` 可关掉重锚做 A/B（关掉后与旧行为一致：目标格冻结在注入时那一刻）。
 *
 * v1 明确不做（不是 bug，见笔记 §4）：躲弹、低槽顺路预移动、事件触发重选、道具释放。
 * 中间死亡数会因此偏高，读地板时区分。
 */
import type { Direction } from '../constants'
import type { InputLike } from '../game/Input'
import type { World } from '../game/World'
import type { Tank } from '../types'
import { CELL, TICK_MS } from '../constants'
import { findPath, type Cell } from '../utils/pathfind'
import { isPassable } from '../utils/grid-search'
import { DIR_VECTORS } from '../utils/direction'
import { tierBits, unpackMatchKey } from './goal-set'
import { dodgeL0 } from './dodge-l0'
import { turnWillCommit } from '../utils/turn-gate'

/** §3.3.1 的 type 枚举（与 `goal-set.ts` / 标签口径同源）。 */
export const GOAL_NONE = 0
export const GOAL_DEFEND = 1
/** P0 旧 5 类标签保留；P2/P3 不再产出。 */
export const GOAL_ATTACK = 2
export const GOAL_PICKUP = 3
export const GOAL_CARVE = 4
export const GOAL_NAVIGATE = 5
export const GOAL_HOLD = 6
/** 2026-12-08：与 P1d 模型输出对齐，SHOOT/HUNT 分开进执行器。 */
export const GOAL_SHOOT = 7
export const GOAL_HUNT = 8

/** §3.3.2 canonical 序：DEFEND > PICKUP > SHOOT > HUNT > ATTACK > CARVE > NAVIGATE（HOLD 最后）。 */
export const CANONICAL_ORDER: readonly number[] = [
  GOAL_DEFEND,
  GOAL_PICKUP,
  GOAL_SHOOT,
  GOAL_HUNT,
  GOAL_ATTACK,
  GOAL_CARVE,
  GOAL_NAVIGATE,
  GOAL_HOLD,
]

export interface GoalTokenLike {
  type: number
  targetKind?: number // 0 none / 1 cell / 2 entity
  cell?: number // 0..624 (25×25)
  slot?: number // 实体槽（1..4 敌槽，按像素距离排序；只在注入时判身份）
  /** A1：`packMatchKey(tier, bonus, cell26)`；没有 ⇒ 退化成「注入时冻结格」。 */
  matchKey?: number
}

export interface GoalControllerOptions {
  /** 重规划周期（拍）。缺省 30（引擎实测约 23 拍/格，10 拍重算太浪费）。 */
  replanEvery?: number
  /** 目标存活预算（拍）；超时即弹槽。0/缺省 = 不限。 */
  horizonTicks?: number
  /** A1 实体重锚（缺省 true）。`false` = 旧行为（目标格冻结），只用于 A/B。 */
  a1?: boolean
  /** G1 保命层（缺省 true）。`false` = 配对零点的「无 dodge」臂。 */
  dodge?: boolean
}

export interface GoalControllerStats {
  /** 总弹槽数 = completed + expired + unreachable（不变式，单测钉死）。 */
  switches: number
  /** 目标格进入 2×2 足迹 ⇒ 完成。 */
  completed: number
  /** `horizonTicks` 到期（缺省 0 = 不限，所以通常为 0）。 */
  expired: number
  /** A* 无路 / 看门狗判卡死 / 连续顶墙 / 目标本身非法。 */
  unreachable: number
  /** A1：连续失配达阈值 ⇒ valid=0 弹槽（实体目标**活着但找不到**：tier/bonus 不匹配或漂移超限）。 */
  invalid: number
  /** A1：跟踪中的敌人已死亡/消失 ⇒ 目标作废（SHOOT/HUNT 的「已经打死了」大体落在这一桶）。 */
  targetGone: number
  /** A1：成功重锚（每拍一次）的次数。 */
  reanchors: number
  /** A1：单拍没匹配到目标的次数（未达阈值也记）。 */
  mismatches: number
  /** A1：重锚时换到了另一个 tank id 的次数（matchKey 碰撞会暴露在这里）。 */
  idSwitches: number
  replans: number
  carves: number
  /** SHOOT/HUNT 真正开火的次数（不计入弹槽不变式）。 */
  shots: number
  /** 跟踪目标被命中的次数（hp 下降/非致命命中计数上升；现阶段 SHOOT/HUNT 的完成判据）。 */
  hits: number
  blockedShots: number
  /** G1：dodge-l0 覆盖移动方向的次数（不计入弹槽不变式）。 */
  dodges: number
  /** G1：覆盖类型（横移出弹道 / 沿弹道后退）。 */
  dodgePerp: number
  dodgeRetreat: number
}

const N = 25

/** 方向最短持有拍数：> turnCooldownMs/TICK_MS（hard 的 200ms ≈ 12 拍）。 */
const TURN_HOLD_TICKS = 13

/** 站位选择时一次换向折算多少格路（hard 的换向≈12 拍 ≈ 1.5 格，取 2）。 */
const TURN_COST_CELLS = 2

// ---- 2026-12-08 拦截/站位（与敌人朝向、速度、玩家弹速一起算）----
const AIM_HORIZON_TICKS = 48
/** 预测解的时限（拍）：只靠敌人匀速外推才中的方向，超出就等下一拍再判断。 */
const AIM_PREDICT_MAX_TICKS = 10
const AIM_SUBSTEPS = 2
const AIM_DIRS: readonly Direction[] = ['up', 'down', 'left', 'right']
const OPPOSITE: Record<Direction, Direction> = {
  up: 'down',
  down: 'up',
  left: 'right',
  right: 'left',
}
/** HUNT 站位重算间隔（拍）；敌人格/朝向变化时立即重算。 */
const STANCE_REFRESH_TICKS = 10
/** 站位面门调优：只有「正面→背/侧」或站位距离 ≤ 此值时，才为更好的命中面等待。 */
const STANCE_HOLD_NEAR = 2

export class GoalController implements InputLike {
  private readonly world: World
  private readonly replanEvery: number
  private readonly horizonTicks: number
  private readonly a1: boolean
  private readonly dodge: boolean

  private goals: GoalTokenLike[] = []
  private goalIdx = 0
  private ticksLeft = 0
  private goalCell: Cell | null = null

  private path: Direction[] = []
  private replanTimer = 0
  private lastCell: Cell | null = null
  /** 目标序号（换目标就 +1）与「这份路径是为谁算的」——没有这两项就会周期性重算，
   *  而 A* 的等价路径 tie-break 每次可能给出相反的首步 ⇒ 原地来回抖（实测 3000 拍）。 */
  private goalSeq = 0
  private plannedGoalSeq = -1
  private plannedRevision = -1
  /** 进展看门狗：每 `WATCHDOG_TICKS` 拍比一次格子；没动就判卡死（振荡也能抓到）。 */
  private watchCell: Cell | null = null
  private watchTick = 0
  private watchCarves = 0
  /** 目标格本身是砖（CARVE 语义）：A* 只能导到它旁边，到位后由本层对着砖开火。 */
  private carveCell: Cell | null = null

  /** A1 跟踪状态：当前跟踪的敌人 id、上次确认的中心格、连续失配拍数。 */
  private trackedId: number | null = null
  private lastKnownCell: Cell | null = null
  private mismatchStreak = 0
  /** A1 时间感知漂移（2026-12-10）：matchKey 里的 cell26 是**打包那一拍**的位置；
   *  目标排在后面（HUNT 多敌 / 副槽）时，轮到它执行已是几十拍后，固定 ±2 格窗口必然失配。
   *  活敌人一拍位移有上界 ⇒ 窗口随「距上次确认的拍数」线性放宽。 */
  private goalsFrame = 0
  private lastMatchFrame = -1
  /** 命中判定：跟踪目标的 hp / 非致命命中计数（在本目标生命周期内）。 */
  private trackedHp = 0
  private trackedHitCount = 0
  /** HUNT 站位缓存：敌人格/朝向不变时复用，避免每拍重算。 */
  private stanceTick = 0
  private stanceCell: Cell | null = null
  private stanceFace = 0
  private stanceEnemyCol = -1
  private stanceEnemyRow = -1
  private stanceEnemyDir: Direction = 'up'

  private moveDir: Direction | null = null
  private firing = false
  /** 引擎的转向冷却（`rules.turnCooldownMs`，hard≈200ms≈12 拍）不允许逐拍改方向：
   *  每拍改一次方向 ⇒ 每次都被 revert + `moving=false` ⇒ 坦克**永远不动**（实测死锁）。
   *  所以每个方向至少握住 `TURN_HOLD_TICKS` 拍再换。 */
  private heldDir: Direction | null = null
  private heldTicks = 0
  /** 连续「压着方向却一格没进」的拍数（出口被堵/对墙时的自愈依据）。 */
  private stuck = 0
  private depth = 0
  private dirty = true

  readonly stats: GoalControllerStats = {
    switches: 0,
    completed: 0,
    expired: 0,
    unreachable: 0,
    invalid: 0,
    targetGone: 0,
    reanchors: 0,
    mismatches: 0,
    idSwitches: 0,
    replans: 0,
    carves: 0,
    shots: 0,
    hits: 0,
    blockedShots: 0,
    dodges: 0,
    dodgePerp: 0,
    dodgeRetreat: 0,
  }

  constructor(world: World, opts: GoalControllerOptions = {}) {
    this.world = world
    this.replanEvery = Math.max(1, opts.replanEvery ?? 30)
    this.horizonTicks = Math.max(0, opts.horizonTicks ?? 0)
    this.a1 = opts.a1 !== false
    this.dodge = opts.dodge !== false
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
    this.resolveGoal()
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
        this.advanceGoal()
      }
    }
    if (!this.goalCell) {
      this.applyDodge(player)
      return
    }
    if (this.depth > 4) return
    // 命中判定：跟踪目标 hp 下降/命中计数上升 ⇒ 现阶段 SHOOT/HUNT 目标完成（hit is enough）。
    this.checkHit()
    if (!this.goalCell) {
      this.applyDodge(player)
      return
    }
    // A1：实体目标每拍重锚（可能当场弹槽 ⇒ 本拍不再驱动）。
    if (this.a1 && !this.reanchor()) return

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
        this.advanceGoal()
        return
      }
    }
    this.drive(player)
    this.applyDodge(player)
  }

  /**
   * G1：路径动作算完后套保命层。只在 dodge-l0 判定「严格更安全」时覆盖；
   * 转向是否会被引擎接受由 `turnWillCommit` 过滤（冷却内只允许继续沿已接受方向走）。
   */
  private applyDodge(player: Tank): void {
    if (!this.dodge) return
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

  private drive(player: Tank): void {
    const goal = this.goalCell
    if (!goal) return
    const cell = tankCell(player)
    const goalType = this.goals[this.goalIdx]?.type ?? GOAL_NONE

    // CARVE：砖破了就算完成，不必再把车开进洞里（3 面墙的预算里这步每面浪费 ~10–20 拍）。
    if (goalType === GOAL_CARVE && !this.isBrick(goal.row, goal.col)) {
      this.completeGoal()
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
      this.completeGoal()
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
        if (this.isBrick(c.row, c.col) && !this.baseInLine(player, alignedDir)) {
          this.firing = true
          this.stats.carves += 1
        }
        return
      }
    }

    // 路径消费口径与 `followPathImpl` 一致：**进新格才 shift 一步**。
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
        this.advanceGoal()
        return
      }
    }
    this.replanTimer -= 1
    const revision = this.world.tileMap.revision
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
    if (this.tankBlocksStep(player, dir) && !this.baseInLine(player, dir)) {
      this.firing = true
    }

    // ① 摆位 / 贴墙：先问「这一步的新足迹全空吗」，而不是「格中心可通行吗」。
    //    2×2 坦克摆不下时会一直顶着墙（A* 认为可达），必须显式处理。
    const step = this.stepStatus(player, dir)
    if (step === 'hard') {
      // 优先沿路径方向微移：整格探测的 16px 会提前看到 3 列/行外的障碍，但下一个像素是空的
      // （g46-k05：x=111 向左整格碰 col5，向左 2px 仍 free；旧逻辑按「目标在右」反向右移 ⇒
      // 在 x=111..124 之间永久振荡）。脏路走到墙/对齐后自然停，下一拍重规划。
      if (!this.pixelStepBlocked(player, dir)) {
        this.setMove(dir)
        this.replanTimer = 0
        return
      }
      if (this.slideAlongWall(player, cell, dir)) return
      this.stuck += 20 // 四周都摆不下 ⇒ 加速升级到「判不可达、弹槽」
      this.replanTimer = 0
      return
    }

    // ② 砖块连通：要清的是**整条 2 格宽的前缘**，而子弹只走中线那一列 ⇒
    //    「先打中线，再横移一格打另一列，然后进格」（2026-12-08 实测：不清另一列会永远顶着）。
    if (step === 'brick') {
      if (this.carvePlan(player, cell, dir)) return
    }

    this.setMove(dir)
    if (this.frontIsBrick(player, dir) && !this.baseInLine(player, dir)) {
      this.firing = true
      this.stats.carves += 1
    }
  }

  /** 下一步的 2×2 足迹是否与一辆存活敌车重叠（被顶住的直接原因）。 */
  private tankBlocksStep(player: Tank, dir: Direction): boolean {
    const cell = tankCell(player)
    const v = DIR_VECTORS[dir]
    const nx = (cell.col + v.dx) * CELL
    const ny = (cell.row + v.dy) * CELL
    const w = player.w
    const h = player.h
    for (const t of this.world.allTanks) {
      if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
      if (!(nx + w <= t.x || t.x + t.w <= nx || ny + h <= t.y || t.y + t.h <= ny)) return true
    }
    return false
  }

  /**
   * SHOOT/HUNT 的直接开火（2026-12-08 用户口径）：
   *   对 4 个朝向都做「子弹飞行 + 敌人匀速预测」的拦截计算，选**命中面最好**且最早命中的方向：
   *   背击 > 侧击 > 正面错开半格 > 正面对齐。
   *
   * · SHOOT：有拦截解就停住/转向打（冷却没好也保持）；
   * · HUNT：冷却没好先继续去站位；
   * · ATTACK（P0 legacy）：按 HUNT。
   * 命中由 `checkHit` 结算（现阶段 SHOOT/HUNT 以「命中」为完成，不要求击杀）。
   */
  private tryDirectFire(player: Tank, goalType: number): boolean {
    if (goalType !== GOAL_SHOOT && goalType !== GOAL_HUNT && goalType !== GOAL_ATTACK) return false
    const enemy =
      this.trackedId === null ? undefined : this.world.allTanks.find((t) => t.id === this.trackedId)
    if (!enemy || !enemy.alive || enemy.spawnTimer > 0) return false

    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    let bestDir: Direction | null = null
    let bestScore = -1
    let bestTick = Infinity
    let bestStraight = false
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const dir = AIM_DIRS[i]!
      if (this.baseInLine(player, dir)) continue
      // 「当面命中」优先（2026-12-10）：把敌人当**静止**目标模拟一遍，能中就说明这一枪
      // 不依赖敌人保持匀速。旧版只按匀速外推解选方向，实测大量「往敌人侧面打空」
      // （敌人正好撞墙反弹 / 只差 1 格没进火线），x121·12k 的 164 次单发失败几乎全是这类。
      const frozen = this.interceptTickAt(pcx, pcy, player.bulletSpeed, enemy, dir, true)
      const live =
        frozen >= 0 ? frozen : this.interceptTickAt(pcx, pcy, player.bulletSpeed, enemy, dir, false)
      if (live < 0) continue
      // 预测解只在很近时采用（敌人路径不可预知，长时外推等于抽签）。
      if (frozen < 0 && live > AIM_PREDICT_MAX_TICKS) continue
      const straight = frozen >= 0
      const face = this.hitFaceScore(player, enemy, dir)
      // 主键：当面命中 > 预测命中；次键：命中面；三键：更早命中。
      if (
        (straight && !bestStraight) ||
        (straight === bestStraight && face > bestScore) ||
        (straight === bestStraight && face === bestScore && live < bestTick)
      ) {
        bestStraight = straight
        bestScore = face
        bestTick = live
        bestDir = dir
      }
    }
    if (!bestDir) {
      this.stats.blockedShots += 1
      return false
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

    const ready = this.fireReady(player)
    if (goalType === GOAL_HUNT && !ready) return false
    if (player.dir === bestDir) {
      this.moveDir = null
      this.heldDir = null
      this.heldTicks = 0
    } else {
      this.forceMove(bestDir)
    }
    this.firing = true
    if (ready) this.stats.shots += 1
    return true
  }

  /**
   * 从 (px,py) 以弹速 bv 朝 dir 发射，敌人按当前 vx/vy 匀速外推；返回命中时刻（tick），
   * 无解/先撞墙 = -1。子步长 0.5 tick，避免高速子弹穿透 2×2 敌身。
   *
   * `frozen = true` 把敌人当静止目标（只验证「这一枪当下是否打得到」），用于区分
   * 「当面必中」与「靠预测才中」——后者受敌人转向/撞墙影响极大。
   */
  private interceptTickAt(
    px: number,
    py: number,
    bv: number,
    enemy: Tank,
    dir: Direction,
    frozen = false,
  ): number {
    if (!(bv > 0)) return -1
    const dvx = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
    const dvy = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
    const evx = frozen ? 0 : enemy.vx
    const evy = frozen ? 0 : enemy.vy
    const dt = 1 / AIM_SUBSTEPS
    let x = px
    let y = py
    for (let k = 1; k <= AIM_HORIZON_TICKS * AIM_SUBSTEPS; k++) {
      const t = k * dt
      x += dvx * bv * dt
      y += dvy * bv * dt
      const ex = enemy.x + evx * t
      const ey = enemy.y + evy * t
      if (x >= ex && x <= ex + enemy.w && y >= ey && y <= ey + enemy.h) return t
      if (x < 0 || x >= 26 * CELL || y < 0 || y >= 26 * CELL) return -1
      const tile = this.world.tileMap.grid[Math.floor(y / CELL)]![Math.floor(x / CELL)]!
      if (tile === 'brick' || tile === 'steel' || tile === 'water' || tile === 'base') return -1
    }
    return -1
  }

  /** 命中面：背击 3 > 侧击 2 > 正面错开半格 1 > 正面对齐 0。 */
  private hitFaceScore(player: Tank, enemy: Tank, dir: Direction): number {
    const eDir = this.enemyFacing(enemy)
    if (dir === eDir) return 3 // 子弹追着敌人背后打
    if (dir === OPPOSITE[eDir]) {
      const pcx = player.x + player.w / 2
      const pcy = player.y + player.h / 2
      const ecx = enemy.x + enemy.w / 2
      const ecy = enemy.y + enemy.h / 2
      const perp = eDir === 'up' || eDir === 'down' ? Math.abs(pcx - ecx) : Math.abs(pcy - ecy)
      return perp >= CELL / 2 ? 1 : 0
    }
    return 2 // 侧击
  }

  /** 敌人当前朝向（优先用实际速度，静止时用 dir）。 */
  private enemyFacing(enemy: Tank): Direction {
    if (enemy.vx > 0.01) return 'right'
    if (enemy.vx < -0.01) return 'left'
    if (enemy.vy > 0.01) return 'down'
    if (enemy.vy < -0.01) return 'up'
    return enemy.dir
  }

  /**
   * HUNT 站位：围绕敌人枚举「背后 / 两侧 / 正面错开 1 格 / 正面对齐」的候选格，
   * 用拦截解验证能打中，再按 背击>侧击>正面错开>正面对齐、距离近优先 选一个。
   * 敌人格/朝向不变时缓存 10 拍；找不到任何可打中的站位 ⇒ null（回退追敌人格）。
   */
  private chooseStance(player: Tank, enemy: Tank): Cell | null {
    const ec = (enemy.x / CELL) | 0
    const er = (enemy.y / CELL) | 0
    const eDir = this.enemyFacing(enemy)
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

    const pc = tankCell(player)
    const forward = DIR_VECTORS[eDir]
    const fx = forward.dx
    const fy = forward.dy
    const rx = -fy
    const ry = fx
    let bestCol = -1
    let bestRow = -1
    let bestScore = -Infinity
    let bestFace = 0

    // 背击 / 正面对齐：沿敌朝向轴，距离 3..5。
    for (let dist = 3; dist <= 5; dist++) {
      const back = this.stanceScore(player, enemy, ec - fx * dist, er - fy * dist, eDir, 3, pc)
      if (back > bestScore) {
        bestScore = back
        bestFace = 3
        bestCol = ec - fx * dist
        bestRow = er - fy * dist
      }
      const front = this.stanceScore(
        player,
        enemy,
        ec + fx * dist,
        er + fy * dist,
        OPPOSITE[eDir],
        0,
        pc,
      )
      if (front > bestScore) {
        bestScore = front
        bestFace = 0
        bestCol = ec + fx * dist
        bestRow = er + fy * dist
      }
    }
    // 侧击：垂直轴两侧，距离 3..4。
    for (let dist = 3; dist <= 4; dist++) {
      const left = this.stanceScore(
        player,
        enemy,
        ec - rx * dist,
        er - ry * dist,
        this.vecToDir(rx, ry),
        2,
        pc,
      )
      if (left > bestScore) {
        bestScore = left
        bestFace = 2
        bestCol = ec - rx * dist
        bestRow = er - ry * dist
      }
      const right = this.stanceScore(
        player,
        enemy,
        ec + rx * dist,
        er + ry * dist,
        this.vecToDir(-rx, -ry),
        2,
        pc,
      )
      if (right > bestScore) {
        bestScore = right
        bestFace = 2
        bestCol = ec + rx * dist
        bestRow = er + ry * dist
      }
    }
    // 正面错开 1 格（半身位），距离 3..4。
    for (let dist = 3; dist <= 4; dist++) {
      for (const offset of [-1, 1]) {
        const col = ec + fx * dist + rx * offset
        const row = er + fy * dist + ry * offset
        const s = this.stanceScore(player, enemy, col, row, OPPOSITE[eDir], 1, pc)
        if (s > bestScore) {
          bestScore = s
          bestFace = 1
          bestCol = col
          bestRow = row
        }
      }
    }

    this.stanceEnemyCol = ec
    this.stanceEnemyRow = er
    this.stanceEnemyDir = eDir
    this.stanceTick = 0
    this.stanceCell = bestCol >= 0 ? { col: bestCol, row: bestRow } : null
    this.stanceFace = this.stanceCell ? bestFace : 0
    return this.stanceCell
  }

  /** 候选站位评分：不可站/打不中 ⇒ -Infinity；否则 命中面*100 - 到玩家距离。 */
  private stanceScore(
    player: Tank,
    enemy: Tank,
    col: number,
    row: number,
    shotDir: Direction,
    face: number,
    pc: Cell,
  ): number {
    if (col < 0 || col >= 25 || row < 0 || row >= 25) return -Infinity
    if (!isPassable(this.world.tileMap, col, row, false)) return -Infinity
    const t = this.interceptTickAt(
      col * CELL + CELL,
      row * CELL + CELL,
      player.bulletSpeed,
      enemy,
      shotDir,
    )
    if (t < 0) return -Infinity
    return face * 100 - (Math.abs(col - pc.col) + Math.abs(row - pc.row))
  }

  private vecToDir(dx: number, dy: number): Direction {
    if (dx > 0) return 'right'
    if (dx < 0) return 'left'
    if (dy > 0) return 'down'
    return 'up'
  }

  /**
   * 命中判定：跟踪目标 hp 下降 / 非致命命中计数上升 ⇒ `stats.hits++`。
   *
   * **完成判据（2026-12-10 修正）**：
   *   · `SHOOT` = **命中即完成**（打一枪，与 P1d 的「打击敌人」语义一致）；
   *   · `HUNT`/`ATTACK` = **击杀才完成**。旧版把 HUNT 也按命中弹槽 ⇒ 人类「清场」片段里
   *     执行器打完一枪就换目标，N 个敌人各挨一枪，永远清不了场（x121 HUNT 场景实测：
   *     3 敌段 1052 拍只发 5 弹、命中 1 次就弹槽）。
   *   目标被消灭（不再在场上/`alive=false`）由 `targetGone` 兜底计数。
   */
  private checkHit(): void {
    if (this.trackedId === null) return
    const g = this.goals[this.goalIdx]
    const type = g?.type ?? GOAL_NONE
    const enemy = this.world.allTanks.find((t) => t.id === this.trackedId)
    if (!enemy || !enemy.alive) {
      if (type === GOAL_HUNT || type === GOAL_ATTACK) this.completeGoal()
      return
    }
    const hits = enemy.hitCount ?? 0
    const damaged = enemy.hp < this.trackedHp || hits > this.trackedHitCount
    this.trackedHp = enemy.hp
    this.trackedHitCount = hits
    if (!damaged) return
    this.stats.hits += 1
    if (type === GOAL_SHOOT) this.completeGoal()
    else if ((type === GOAL_HUNT || type === GOAL_ATTACK) && enemy.hp <= 0) this.completeGoal()
  }

  /** 目标完成 ⇒ 弹槽（`switches` 不变式：每次弹槽只记一个原因）。 */
  private completeGoal(): void {
    this.stats.switches += 1
    this.stats.completed += 1
    this.advanceGoal()
  }

  /** 玩家这一拍能不能开火（与引擎 fire cooldown 同口径）。 */
  private fireReady(player: Tank): boolean {
    const iv = player.nextFireInterval ?? 0
    if (!(iv > 0)) return false
    return this.world.frame * TICK_MS - (player.lastFire ?? -9999) >= iv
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
  private setMove(dir: Direction | null): void {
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
   * 前缘有砖：子弹只覆盖中线那一列，所以要「打一列 → 横移一格 → 打另一列」。
   * 返回 true = 本拍已定（开火或横移），不要再按原方向移动。
   */
  private carvePlan(player: Tank, cell: Cell, dir: Direction): boolean {
    const vertical = dir === 'up' || dir === 'down'
    const front = vertical ? (dir === 'down' ? cell.row + 2 : cell.row - 1) : 0
    const frontCol = vertical ? 0 : dir === 'right' ? cell.col + 2 : cell.col - 1
    // 2×2 的中线：竖走时是右列（col+1），横走时是下行（row+1）
    const centerCol = cell.col + 1
    const centerRow = cell.row + 1
    const brickA = vertical ? this.isBrick(front, cell.col) : this.isBrick(cell.row, frontCol)
    const brickB = vertical
      ? this.isBrick(front, cell.col + 1)
      : this.isBrick(cell.row + 1, frontCol)
    const centerBrick = vertical
      ? this.isBrick(front, centerCol)
      : this.isBrick(centerRow, frontCol)
    if (!brickA && !brickB) return false

    if (centerBrick && !this.baseInLine(player, dir)) {
      this.setMove(dir)
      this.firing = true
      this.stats.carves += 1
      return true
    }
    if (centerBrick) return false // 中线是砖但会打到基地 ⇒ 交给上层判死

    // 中线已空、另一列还是砖：横移一格，让中线覆盖那一列
    const otherBrickCol = brickA && !vertical ? cell.col : cell.col
    const slide: Direction = vertical ? (brickA ? 'left' : 'right') : brickB ? 'down' : 'up'
    // 竖走时：只有左列是砖就左移（中线右移一格 → 覆盖左列）；反之右移
    const target: Direction = vertical
      ? this.isBrick(front, cell.col)
        ? 'left'
        : 'right'
      : this.isBrick(cell.row, frontCol)
        ? 'up'
        : 'down'
    void otherBrickCol
    void slide
    if (this.stepStatus(player, target) === 'free') {
      this.setMove(target)
      return true
    }
    // 横移不了（贴地图边/被挡）⇒ 朝另一列补一枪（子弹只清中线，仍会卡住，交看门狗）
    this.setMove(dir)
    this.firing = true
    this.stats.carves += 1
    return true
  }

  /** 前面摆不下：沿墙滑一格（垂直于期望方向、且新足迹全空、且不远离目标）。 */
  private slideAlongWall(player: Tank, cell: Cell, dir: Direction): boolean {
    const goal = this.goalCell
    if (!goal) return false
    const vertical = dir === 'up' || dir === 'down'
    const sides: Direction[] = vertical ? ['left', 'right'] : ['up', 'down']
    const baseDist = Math.abs(goal.col - cell.col) + Math.abs(goal.row - cell.row)
    // 0) 非对齐的 3 列/行足迹：枚举两个 2 列/行窗口，选**能放下直接步**的那个并移过去。
    //    不能用「朝目标」猜：g46-k05 目标在右，但向上要先把足迹收到 col6/7（向左），猜右会在
    //    x=111..124 之间振荡。这一步必须排在「nd 更近」之前——向右虽然离目标更近，却永远上不去。
    const c0 = Math.floor(player.x / CELL)
    const c1 = Math.floor((player.x + player.w - 1) / CELL)
    const r0 = Math.floor(player.y / CELL)
    const r1 = Math.floor((player.y + player.h - 1) / CELL)
    if (vertical && c1 - c0 >= 2) {
      for (const cx of [c0, c1 - 1]) {
        if (!this.stepFreeAt(player, cx * CELL, player.y, dir)) continue
        const s: Direction = cx * CELL < player.x ? 'left' : 'right'
        this.setMove(s)
        this.replanTimer = 0
        return true
      }
    }
    if (!vertical && r1 - r0 >= 2) {
      for (const ry of [r0, r1 - 1]) {
        if (!this.stepFreeAt(player, player.x, ry * CELL, dir)) continue
        const s: Direction = ry * CELL < player.y ? 'up' : 'down'
        this.setMove(s)
        this.replanTimer = 0
        return true
      }
    }
    for (const s of sides) {
      if (this.stepStatus(player, s) !== 'free') continue
      const dc = s === 'left' ? -1 : s === 'right' ? 1 : 0
      const dr = s === 'up' ? -1 : s === 'down' ? 1 : 0
      const nd = Math.abs(goal.col - (cell.col + dc)) + Math.abs(goal.row - (cell.row + dr))
      if (nd > baseDist) continue
      this.setMove(s)
      this.replanTimer = 0
      return true
    }
    // 对齐回退（2026-12-10 PICKUP 长距离盲区）：车身停在非 16px 对齐位置时，2×2 足迹横跨
    // 3 列，直接步会撞到第三列的水/墙（g46：x=110.9，向上第三列 col8 是水）；左右各一步
    // 其实都 free，但「横移不能离目标更远」把两条都拒了 ⇒ 原地到底。这里允许朝目标中线
    // 方向横移（哪怕暂时 +1 曼哈顿），走到对齐后直接步自然会 free；下一拍仍会重规划。
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    const toward: Direction = vertical
      ? goal.col * CELL + CELL / 2 < pcx
        ? 'left'
        : 'right'
      : goal.row * CELL + CELL / 2 < pcy
        ? 'up'
        : 'down'
    const other: Direction = vertical
      ? toward === 'left'
        ? 'right'
        : 'left'
      : toward === 'up'
        ? 'down'
        : 'up'
    // 像素级对齐（2026-12-10 PICKUP 走廊盲区 g58）：整格探测会看到「3 行/列之外」的砖/水，
    // 但下一两个像素其实是空的；此时先朝目标中线微移，把 2×2 足迹收回 2 行/列再拐。
    // **toward 的像素探测必须排在 other 的整格探测之前**：g58 向左整格被 3 行外的水挡、
    // 向上整格被更上面的砖挡，但向上 2px 是空的；旧顺序先看到向下整格 free ⇒ 永远上下振荡
    // （实测 180 拍看门狗、702 拍预算耗尽）。
    if (this.stepStatus(player, toward) === 'free') {
      this.setMove(toward)
      this.replanTimer = 0
      return true
    }
    if (!this.pixelStepBlocked(player, toward)) {
      this.setMove(toward)
      this.replanTimer = 0
      return true
    }
    for (const s of [other]) {
      if (this.stepStatus(player, s) !== 'free' && this.pixelStepBlocked(player, s)) continue
      this.setMove(s)
      this.replanTimer = 0
      return true
    }
    return false
  }

  // ------------------------------------------------------------------ 仲裁 / 规划

  private resolveGoal(): void {
    this.goalCell = null
    this.path = []
    while (this.goalIdx < this.goals.length) {
      const g = this.goals[this.goalIdx]
      if (g.type === GOAL_NONE || g.type === GOAL_HOLD) break
      // A1：实体目标初始化跟踪。
      // **有 matchKey 就以它为身份锚，不信槽序** —— 槽序只是「模型输出 → 执行器」的约定点，
      // 两者之间隔了一拍，相邻敌人的排序可能已翻转（实测失配就是这么来的，不是敌人换了 tier）。
      // 无 matchKey（旧调用方）退化成槽。拿不到格时用 matchKey 的 cell26 当驾驶格（去敌人最后出现的位置）。
      const entity = (g.targetKind ?? 1) === 2
      const key = unpackMatchKey(g.matchKey ?? 0)
      const seed = decodeCell26(key.cell26)
      const pick = !entity
        ? null
        : g.matchKey === undefined
          ? this.pickEntityAtSlot(g.slot ?? 1)
          : this.matchEntity(key, seed)
      const cell = entity
        ? pick
          ? tankCell(pick)
          : g.matchKey === undefined
            ? null
            : seed
        : this.cellOf(g)
      if (!cell) {
        this.stats.unreachable += 1
        this.stats.switches += 1
        this.goalIdx += 1
        continue
      }
      this.goalCell = cell
      this.goalSeq += 1
      if (pick) this.lastMatchFrame = this.world.frame
      this.trackedId = pick ? pick.id : null
      this.trackedHp = pick ? pick.hp : 0
      this.trackedHitCount = pick ? (pick.hitCount ?? 0) : 0
      this.lastKnownCell = pick ? centerCell(pick) : entity ? seed : null
      this.mismatchStreak = 0
      this.stanceTick = 0
      this.stanceEnemyCol = -1
      this.stanceEnemyRow = -1
      this.stanceEnemyDir = 'up'
      // HUNT/ATTACK 不是开到敌人格，而是先占一个「背击>侧击>正面错开>正面对齐」的站位。
      if (pick && (g.type === GOAL_HUNT || g.type === GOAL_ATTACK)) {
        const player = this.world.player
        const stance = player ? this.chooseStance(player, pick) : null
        if (stance) this.goalCell = stance
      }
      return
    }
    this.goalCell = null
  }

  private advanceGoal(): void {
    this.goalIdx += 1
    this.carveCell = null
    this.path = []
    this.replanTimer = 0
    this.lastCell = null
    this.trackedId = null
    this.lastKnownCell = null
    this.mismatchStreak = 0
    this.lastMatchFrame = -1
    this.trackedHp = 0
    this.trackedHitCount = 0
    this.stanceTick = 0
    this.stanceCell = null
    this.stanceFace = 0
    this.stanceEnemyCol = -1
    this.stanceEnemyRow = -1
    this.stanceEnemyDir = 'up'
    this.resolveGoal()
  }

  /**
   * **A1 实体重锚**（每拍）：matchKey 的 tier/bonus 必须相等、中心格漂移 ≤ `A1_DRIFT_MAX`，
   * 在存活敌人里取最近者；命中即更新驾驶目标格（敌人移动 ⇒ 重规划），连续
   * `A1_MISMATCH_PATIENCE` 拍失配 ⇒ `valid=0` 弹槽。返回 false = 已弹槽。
   */
  private reanchor(): boolean {
    const g = this.goals[this.goalIdx]
    if (!g || (g.targetKind ?? 1) !== 2 || !this.goalCell) return true
    const key = unpackMatchKey(g.matchKey ?? 0)
    const last = this.lastKnownCell ?? decodeCell26(key.cell26)
    const best = this.matchEntity(key, last)
    if (!best) {
      this.stats.mismatches += 1
      this.mismatchStreak += 1
      if (this.mismatchStreak >= A1_MISMATCH_PATIENCE) {
        // 区分「敌人没了」与「敌人在但认不出」：活敌人一拍的位移不可能超出漂移窗口，
        // 所以「无候选 + 跟踪对象已不在场上/已死」= 目标已消灭，不是匹配失败。
        const tracked =
          this.trackedId === null
            ? undefined
            : this.world.allTanks.find((t) => t.id === this.trackedId)
        if (this.trackedId !== null && (!tracked || !tracked.alive)) this.stats.targetGone += 1
        else this.stats.invalid += 1
        this.stats.switches += 1
        this.mismatchStreak = 0
        this.advanceGoal()
        return false
      }
      return true // 窗口内允许短暂丢失：本拍继续朝最后确认的格走
    }
    this.mismatchStreak = 0
    this.stats.reanchors += 1
    this.lastMatchFrame = this.world.frame
    if (this.trackedId !== null && this.trackedId !== best.id) this.stats.idSwitches += 1
    if (this.trackedId !== best.id) {
      this.trackedHp = best.hp
      this.trackedHitCount = best.hitCount ?? 0
    }
    this.trackedId = best.id
    this.lastKnownCell = centerCell(best)
    let cell = tankCell(best)
    if (g.type === GOAL_HUNT || g.type === GOAL_ATTACK) {
      const player = this.world.player
      const stance = player ? this.chooseStance(player, best) : null
      if (stance) cell = stance
    }
    if (this.goalCell.col !== cell.col || this.goalCell.row !== cell.row) {
      this.goalCell = cell
      this.goalSeq += 1 // 目标动了 ⇒ 下一次 drive 必须重规划
      this.replanTimer = 0
    }
    return true
  }

  /**
   * A1 身份匹配：存活敌人里 tier/bonus 与 `key` 相等、中心格离 `from` 曼哈顿 ≤ `maxDrift`，
   * 取最近者（平局取小 id）。零 RNG、每拍一次线性扫描（≤ 敌人上限）。
   *
   * `maxDrift` 缺省走 `driftBudget()`：matchKey 的 cell26 是打包拍的位置，目标排队越久越旧
   * （HUNT 多敌时第 2、第 3 个目标常隔几十拍才轮到）⇒ 固定 ±2 会当场判 invalid。
   */
  private matchEntity(
    key: { tier: number; bonus: boolean; cell26: number },
    from: Cell,
    maxDrift = this.driftBudget(),
  ): Tank | null {
    let best: Tank | null = null
    let bestDist = Infinity
    const tanks = this.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
      if (tierBits(t.aiState?.level) !== key.tier || !!t.bonus !== key.bonus) continue
      const c = centerCell(t)
      const d = Math.abs(c.col - from.col) + Math.abs(c.row - from.row)
      if (d > maxDrift) continue
      if (d < bestDist || (d === bestDist && best !== null && t.id < best.id)) {
        best = t
        bestDist = d
      }
    }
    return best
  }

  /**
   * A1 漂移预算（格）：基准 `A1_DRIFT_MAX` + 距上次确认的拍数 / `A1_DRIFT_TICKS_PER_CELL`，
   * 封顶 `A1_DRIFT_AGE_MAX`。敌人最快约 1.5px/拍 ⇒ 1 格 ≈ 11 拍；用 8 拍/格留余量。
   */
  private driftBudget(): number {
    const anchor = this.lastMatchFrame >= 0 ? this.lastMatchFrame : this.goalsFrame
    const age = Math.max(0, this.world.frame - anchor)
    return Math.min(A1_DRIFT_AGE_MAX, A1_DRIFT_MAX + Math.floor(age / A1_DRIFT_TICKS_PER_CELL))
  }

  /** 按敌槽（1..4，像素距离排序）取敌人；槽越界/无敌人 ⇒ null。 */
  private pickEntityAtSlot(slot: number): Tank | null {
    const player = this.world.player
    if (!player) return null
    const enemies = this.enemiesByDistance(player)
    if (enemies.length === 0) return null
    const idx = Math.min(enemies.length - 1, Math.max(1, slot) - 1)
    return enemies[idx] ?? null
  }

  /** 目标 → 格（top-left 口径，与 `utils/pathfind` 的 `Cell` 一致）。 */
  private cellOf(g: GoalTokenLike): Cell | null {
    const kind = g.targetKind ?? 1
    if (kind === 1) {
      const cell = g.cell ?? -1
      if (cell < 0 || cell >= N * N) return null
      return { col: cell % N, row: (cell / N) | 0 }
    }
    const pick = this.pickEntityAtSlot(g.slot ?? 1)
    return pick ? tankCell(pick) : null
  }

  private replan(from: Cell, to: Cell): void {
    this.stats.replans += 1
    const isBrickGoal = this.isBrick(to.row, to.col)
    this.carveCell = isBrickGoal ? to : null
    const cellGoal = (this.goals[this.goalIdx]?.targetKind ?? 1) === 1
    const plan = this.chooseAim(from, to, isBrickGoal, cellGoal)
    if (!plan) {
      this.stats.unreachable += 1
      this.stats.switches += 1
      this.path = []
      this.advanceGoal()
      return
    }
    this.path = plan
  }

  /**
   * 目标站位选择（2026-12-10）：同一个目标常有 4 个「2×2 足迹覆盖它」的左上角。
   * 只按 A* 长度选，会挑到「路短但要多转一次弯」的站位；hard 的换向≈12 拍，等于 1.5 格，
   * 人类完成片段里 PICKUP 就差这几拍。这里按 `长度 + TURN_COST_CELLS × 换向数` 选。
   *
   * 不改 `findPath` 本身：它是 God AI 共用的，改代价会动 God 行为（新纪元三件套）。
   * 砖目标仍用 `neighborOf` 的 8 个候选（±1/±2 格），只把「第一个可达」换成「分最低的」。
   */
  private chooseAim(from: Cell, to: Cell, brick: boolean, cellGoal: boolean): Direction[] | null {
    // 实体目标：先只算「到敌人格」这一条，可达就用它（与旧行为一致）；
    // 不可达才进下面的邻域回退，避免把「弹槽」当成唯一出路。
    if (!brick && !cellGoal) {
      const direct = findPath(this.world.tileMap, from, to, { breakBrick: true })
      if (direct) return direct
    }
    const cands: Cell[] = brick
      ? [
          { col: to.col, row: to.row - 2 },
          { col: to.col - 2, row: to.row },
          { col: to.col + 2, row: to.row },
          { col: to.col, row: to.row + 2 },
          { col: to.col, row: to.row - 1 },
          { col: to.col - 1, row: to.row },
          { col: to.col + 1, row: to.row },
          { col: to.col, row: to.row + 1 },
        ]
      : !cellGoal
        ? // 实体目标：**敌人所在格优先**（能被 A* 命中就用它，别再挑「更顺路」的邻格——
          // 那会让坦克停在敌人旁边干等，实测 HUNT 完成率从 41% 掉到 26%）。
          // 只有敌人格不可达（贴墙/被围/站在不可站格）才退到邻域，避免「弹槽 = 放生」。
          [
            to,
            { col: to.col - 1, row: to.row },
            { col: to.col + 1, row: to.row },
            { col: to.col, row: to.row - 1 },
            { col: to.col, row: to.row + 1 },
          ]
        : [
            to,
            { col: to.col - 1, row: to.row },
            { col: to.col, row: to.row - 1 },
            { col: to.col - 1, row: to.row - 1 },
          ]
    const dir0 = this.world.player?.dir ?? null
    let best: Direction[] | null = null
    let bestScore = Infinity
    for (const aim of cands) {
      if (aim.col < 0 || aim.row < 0 || aim.col >= N || aim.row >= N) continue
      const path = findPath(this.world.tileMap, from, aim, { breakBrick: true })
      if (!path) continue
      let turns = 0
      let prev = dir0
      for (const d of path) {
        if (prev !== null && d !== prev) turns += 1
        prev = d
      }
      const score = path.length + TURN_COST_CELLS * turns
      if (score < bestScore) {
        bestScore = score
        best = path
      }
    }
    return best
  }

  // ------------------------------------------------------------------ 闸

  /**
   * 朝 dir 迈一步后，2×2 足迹是否会压到硬障碍（钢/水/基地/越界）。
   * 返回 `brick` = 可以靠开火凿开；`free` = 直接可走；`hard` = 这一步物理不成立。
   */
  /**
   * 朝 dir 迈一步后，坦克（**像素矩形**）会不会压到硬障碍。
   *
   * 为什么按像素矩形而不是「格子 ±1」：坦克在移动轴上是**非对齐**的（x=176.9 时它
   * 实占 176.9..208.9，横跨 3 列），按格中心/±1 判会漏掉第三列 ⇒ 顶墙却算 free，
   * 然后「压着方向不动」到看门狗误杀（2026-12-08 实测：1200 拍不动的局全是这一类）。
   */
  private stepStatus(player: Tank, dir: Direction): 'free' | 'brick' | 'hard' {
    const dc = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
    const dr = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
    const nx = player.x + dc * CELL
    const ny = player.y + dr * CELL
    const c0 = Math.floor(nx / CELL)
    const c1 = Math.floor((nx + player.w - 1) / CELL)
    const r0 = Math.floor(ny / CELL)
    const r1 = Math.floor((ny + player.h - 1) / CELL)
    let brick = false
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        if (r < 0 || r >= 26 || c < 0 || c >= 26) return 'hard'
        const tile = this.world.tileMap.grid[r]![c]!
        if (tile === 'steel' || tile === 'water' || tile === 'base') return 'hard'
        if (tile === 'brick') brick = true
      }
    }
    return brick ? 'brick' : 'free'
  }

  /** 假设坦克在 (x,y)，朝 dir 迈一格是否不会压到硬障碍（用于枚举对齐窗口）。 */
  private stepFreeAt(player: Tank, x: number, y: number, dir: Direction): boolean {
    const dc = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
    const dr = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
    const nx = x + dc * CELL
    const ny = y + dr * CELL
    const c0 = Math.floor(nx / CELL)
    const c1 = Math.floor((nx + player.w - 1) / CELL)
    const r0 = Math.floor(ny / CELL)
    const r1 = Math.floor((ny + player.h - 1) / CELL)
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        if (r < 0 || r >= 26 || c < 0 || c >= 26) return false
        const tile = this.world.tileMap.grid[r]![c]!
        if (tile === 'steel' || tile === 'water' || tile === 'base') return false
      }
    }
    return true
  }

  /** 朝 dir 只挪几像素时，足迹是否会压到硬障碍（整格探测之外的微调通道）。 */
  private pixelStepBlocked(player: Tank, dir: Direction, px = 2): boolean {
    const dc = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
    const dr = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
    const nx = player.x + dc * px
    const ny = player.y + dr * px
    const c0 = Math.floor(nx / CELL)
    const c1 = Math.floor((nx + player.w - 1) / CELL)
    const r0 = Math.floor(ny / CELL)
    const r1 = Math.floor((ny + player.h - 1) / CELL)
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        if (r < 0 || r >= 26 || c < 0 || c >= 26) return true
        const tile = this.world.tileMap.grid[r]![c]!
        if (tile === 'steel' || tile === 'water' || tile === 'base') return true
      }
    }
    return false
  }

  /** 前缘（坦克像素矩形之外、朝 dir 的那一条边）是否有砖。 */
  private frontIsBrick(player: Tank, dir: Direction): boolean {
    const dc = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
    const dr = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
    if (dr !== 0) {
      const r = Math.floor((player.y + player.h - 1) / CELL) + (dr > 0 ? 1 : 0)
      if (dr < 0) {
        const ru = Math.floor(player.y / CELL) - 1
        for (
          let c = Math.floor(player.x / CELL);
          c <= Math.floor((player.x + player.w - 1) / CELL);
          c++
        ) {
          if (this.isBrick(ru, c)) return true
        }
        return false
      }
      for (
        let c = Math.floor(player.x / CELL);
        c <= Math.floor((player.x + player.w - 1) / CELL);
        c++
      ) {
        if (this.isBrick(r, c)) return true
      }
      return false
    }
    const c = Math.floor((player.x + player.w - 1) / CELL) + (dc > 0 ? 1 : 0)
    if (dc < 0) {
      const cl = Math.floor(player.x / CELL) - 1
      for (
        let r = Math.floor(player.y / CELL);
        r <= Math.floor((player.y + player.h - 1) / CELL);
        r++
      ) {
        if (this.isBrick(r, cl)) return true
      }
      return false
    }
    for (
      let r = Math.floor(player.y / CELL);
      r <= Math.floor((player.y + player.h - 1) / CELL);
      r++
    ) {
      if (this.isBrick(r, c)) return true
    }
    return false
  }

  /** 朝 dir 的射线先命中自家基地 ⇒ 不开火（硬约束；v1 的开火面几乎打不响，属纵深防御）。 */
  private baseInLine(player: Tank, dir: Direction): boolean {
    const cell = tankCell(player)
    const dr = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
    const dc = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
    // 子弹从 2×2 足迹的中缝出发
    let r = cell.row + dr
    let c = cell.col + dc
    const tanks = this.world.allTanks
    for (let guard = 0; guard < 26; guard++) {
      if (r < 0 || r >= 26 || c < 0 || c >= 26) return false
      const t = this.world.tileMap.grid[r]![c]!
      if (t === 'base') return true
      if (t === 'steel' || t === 'water' || t === 'brick') return false // 墙先挡住
      for (let i = 0; i < tanks.length; i++) {
        const tank = tanks[i]!
        if (!tank.alive || tank.id === player.id) continue
        const tc = tankCell(tank)
        if (tc.row === r && tc.col === c) return false
      }
      r += dr
      c += dc
    }
    return false
  }

  private isBrick(row: number, col: number): boolean {
    if (row < 0 || row >= 26 || col < 0 || col >= 26) return false
    return this.world.tileMap.grid[row]![col] === 'brick'
  }

  /**
   * 敌人按 obs 敌槽 1..4 的**同一口径**排序：与 `obs-encoder` 一致 —— 存活、`allegiance==='enemy'`、
   * `spawnTimer<=0`，按到玩家的**像素中心距离平方**升序，平局 id。
   * 之前按「曼哈顿格距离」排序，与编码器顺序会在斜向场景下错位 ⇒ 实体指针选错目标。
   */
  private enemiesByDistance(player: Tank): Tank[] {
    const out: Tank[] = []
    const tanks = this.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (t.alive && t.allegiance === 'enemy' && t.spawnTimer <= 0) out.push(t)
    }
    const px = player.x + player.w / 2
    const py = player.y + player.h / 2
    out.sort((x, y) => {
      const ax = x.x + x.w / 2 - px
      const ay = x.y + x.h / 2 - py
      const bx = y.x + y.w / 2 - px
      const by = y.y + y.h / 2 - py
      return ax * ax + ay * ay - (bx * bx + by * by) || x.id - y.id
    })
    return out
  }
}

/** A1：中心格漂移容差（格）。超过就不认为是同一个目标。 */
const A1_DRIFT_MAX = 2
/** A1：漂移窗口的时间放宽率（拍/格）：敌人最快 ~1.5px/拍 ⇒ 1 格 ≈ 11 拍，取 8 有余量。 */
const A1_DRIFT_TICKS_PER_CELL = 8
/** A1：时间放宽的封顶（格）。再大就不是「同一辆坦克动了」，而是匹配到别的敌人。 */
const A1_DRIFT_AGE_MAX = 12
/** A1：连续失配拍数阈值；达到即 valid=0 弹槽。 */
const A1_MISMATCH_PATIENCE = 3

/** 中心格（与标签 extractor 的 `cellOf(x,y,w,h)` 同口径）。 */
function centerCell(t: Tank): Cell {
  return {
    col: Math.floor((t.x + t.w / 2) / CELL),
    row: Math.floor((t.y + t.h / 2) / CELL),
  }
}

/** matchKey 里的 cell26（row*26+col，26 网格）→ 中心格。 */
function decodeCell26(cell26: number): Cell {
  const col = cell26 % 26
  return { col, row: (cell26 / 26) | 0 }
}

function rankOf(type: number): number {
  const i = CANONICAL_ORDER.indexOf(type)
  return i < 0 ? CANONICAL_ORDER.length : i
}

function tankCell(t: Tank): Cell {
  return { col: (t.x / CELL) | 0, row: (t.y / CELL) | 0 }
}
