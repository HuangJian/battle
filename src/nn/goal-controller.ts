/**
 * goal-controller.ts — **P2 的 goal-conditioned controller（v1，确定性、无 God 兜底）**。
 *
 * 设计笔记：`docs/nn/p2-executor.md`；阶段门：`plan/spatial-goal-set-policy.plan.md §5.3`。
 *
 * 为什么不用旧的 `goal-executor.ts`（T8.5）：
 *   · 那版的目标空间是 629 类 target + 单一 selectGoal argmax，与本轮 7 类 goal set（canonical
 *     槽序仲裁，§3.3.2）语义不同；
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
 *   · 每拍只读 `world`（AGENTS §2.1），**零 RNG**（§2.3）。
 *   · 无 valid 目标 / 超时 / 全部不可达 ⇒ 原地不动（HOLD）。
 *
 * v1 明确不做（不是 bug，见笔记 §4）：躲弹、低槽顺路预移动、事件触发重选、entity 重锚、
 * 道具释放。中间死亡数会因此偏高，读地板时区分。
 */
import type { Direction } from '../constants'
import type { InputLike } from '../game/Input'
import type { World } from '../game/World'
import type { Tank } from '../types'
import { CELL } from '../constants'
import { findPath, type Cell } from '../utils/pathfind'

/** §3.3.1 的 type 枚举（与 `goal-set.ts` / 标签口径同源）。 */
export const GOAL_NONE = 0
export const GOAL_DEFEND = 1
export const GOAL_ATTACK = 2
export const GOAL_PICKUP = 3
export const GOAL_CARVE = 4
export const GOAL_NAVIGATE = 5
export const GOAL_HOLD = 6

/** §3.3.2 canonical 序：DEFEND > PICKUP > ATTACK > CARVE > NAVIGATE（HOLD 最后）。 */
export const CANONICAL_ORDER: readonly number[] = [
  GOAL_DEFEND,
  GOAL_PICKUP,
  GOAL_ATTACK,
  GOAL_CARVE,
  GOAL_NAVIGATE,
  GOAL_HOLD,
]

export interface GoalTokenLike {
  type: number
  targetKind?: number // 0 none / 1 cell / 2 entity
  cell?: number // 0..624 (25×25)
  slot?: number // 实体槽（v1：1..4 敌槽，按距离排序）
}

export interface GoalControllerOptions {
  /** 重规划周期（拍）。缺省 30（引擎实测约 23 拍/格，10 拍重算太浪费）。 */
  replanEvery?: number
  /** 目标存活预算（拍）；超时即弹槽。0/缺省 = 不限。 */
  horizonTicks?: number
}

export interface GoalControllerStats {
  switches: number
  unreachable: number
  replans: number
  carves: number
  blockedShots: number
}

const N = 25

export class GoalController implements InputLike {
  private readonly world: World
  private readonly replanEvery: number
  private readonly horizonTicks: number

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
  /** 目标格本身是砖（CARVE 语义）：A* 只能导到它旁边，到位后由本层对着砖开火。 */
  private carveCell: Cell | null = null

  private moveDir: Direction | null = null
  private firing = false
  /** 连续「压着方向却一格没进」的拍数（出口被堵/对墙时的自愈依据）。 */
  private stuck = 0
  private depth = 0
  private dirty = true

  readonly stats: GoalControllerStats = {
    switches: 0,
    unreachable: 0,
    replans: 0,
    carves: 0,
    blockedShots: 0,
  }

  constructor(world: World, opts: GoalControllerOptions = {}) {
    this.world = world
    this.replanEvery = Math.max(1, opts.replanEvery ?? 30)
    this.horizonTicks = Math.max(0, opts.horizonTicks ?? 0)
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
    this.resolveGoal()
  }

  reset(): void {
    this.goals = []
    this.goalIdx = 0
    this.ticksLeft = 0
    this.goalCell = null
    this.path = []
    this.moveDir = null
    this.firing = false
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
        this.advanceGoal()
      }
    }
    if (!this.goalCell) return
    if (this.depth > 4) return
    this.drive(player)
  }

  private drive(player: Tank): void {
    const goal = this.goalCell
    if (!goal) return
    const cell = tankCell(player)

    // 目标已进入 2×2 足迹 ⇒ 完成，弹槽（弹槽后立刻用新目标重算）。
    if (
      goal.col >= cell.col &&
      goal.col <= cell.col + 1 &&
      goal.row >= cell.row &&
      goal.row <= cell.row + 1
    ) {
      this.stats.switches += 1
      this.advanceGoal()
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

    // CARVE 语义：目标格是砖 ⇒ A* 只能导到它旁边；到位后对着砖开火，砖破了自然进得去。
    if (this.carveCell) {
      const c = this.carveCell
      const dr = c.row - cell.row
      const dc = c.col - cell.col
      if (Math.abs(dr) <= 2 && Math.abs(dc) <= 2) {
        const dir: Direction =
          Math.abs(dr) >= Math.abs(dc) ? (dr < 0 ? 'up' : 'down') : dc < 0 ? 'left' : 'right'
        this.moveDir = dir
        if (this.isBrick(c.row, c.col) && !this.baseInLine(player, dir)) {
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
      if (this.path.length > 0) this.path.shift()
      this.lastCell = cell
      this.stuck = 0
    } else if (this.moveDir !== null) {
      this.stuck += 1
      // 出口被堵（贴墙/贴角/被地形卡住）：先重规划；长时间没进展就判不可达、弹槽。
      // 没有这条，路径永不变短 ⇒ 停在原地直到超时（2026-12-08 实测：3000 拍也不动）。
      if (this.stuck === 40) this.replanTimer = 0 // 触发 mustReplan
      if (this.stuck >= 120) {
        this.stats.unreachable += 1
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
    // 实际能不能迈这一步：A* 给的是「凿墙路径」，但 2×2 足迹在角落/贴墙时可能根本摆不下
    // （只按格中心判可通行会高估）。不查这一步就会在 (1,1)↔(2,0) 之间来回抖，
    // 白白烧掉整个预算（2026-12-08 实测 3000 拍原地振荡）。
    const step = this.stepBlocked(cell, dir)
    if (step === 'hard') {
      this.stuck += 5 // 加速升级：连续硬阻 ⇒ 判不可达、弹槽
      this.replanTimer = 0
      return
    }
    this.moveDir = dir
    // 前缘是砖 ⇒ 面向它开火（路径是 breakBrick 的凿墙路径，砖一破就能进）。
    if (this.frontIsBrick(cell, dir) && !this.baseInLine(player, dir)) {
      this.firing = true
      this.stats.carves += 1
    }
  }

  // ------------------------------------------------------------------ 仲裁 / 规划

  private resolveGoal(): void {
    this.goalCell = null
    this.path = []
    while (this.goalIdx < this.goals.length) {
      const g = this.goals[this.goalIdx]
      if (g.type === GOAL_NONE || g.type === GOAL_HOLD) break
      const cell = this.cellOf(g)
      if (!cell) {
        this.stats.unreachable += 1
        this.goalIdx += 1
        continue
      }
      this.goalCell = cell
      this.goalSeq += 1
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
    this.resolveGoal()
  }

  /** 目标 → 格（top-left 口径，与 `utils/pathfind` 的 `Cell` 一致）。 */
  private cellOf(g: GoalTokenLike): Cell | null {
    const kind = g.targetKind ?? 1
    if (kind === 1) {
      const cell = g.cell ?? -1
      if (cell < 0 || cell >= N * N) return null
      return { col: cell % N, row: (cell / N) | 0 }
    }
    const player = this.world.player
    if (!player) return null
    const enemies = this.enemiesByDistance(player)
    const slot = Math.max(1, g.slot ?? 1)
    const pick = enemies[Math.min(enemies.length - 1, slot - 1)]
    return pick ? tankCell(pick) : null
  }

  private replan(from: Cell, to: Cell): void {
    this.stats.replans += 1
    const isBrickGoal = this.isBrick(to.row, to.col)
    this.carveCell = isBrickGoal ? to : null
    const aim = isBrickGoal ? this.neighborOf(from, to) : to
    const path = aim ? findPath(this.world.tileMap, from, aim, { breakBrick: true }) : null
    if (!path) {
      this.stats.unreachable += 1
      this.path = []
      this.advanceGoal()
      return
    }
    this.path = path
  }

  /** 找一个「紧邻 to 的可通行格」当作凿墙前的站位（确定性：先上、再左、再右、最后下）。 */
  private neighborOf(from: Cell, to: Cell): Cell | null {
    const cands: Cell[] = [
      { col: to.col, row: to.row - 2 },
      { col: to.col - 2, row: to.row },
      { col: to.col + 2, row: to.row },
      { col: to.col, row: to.row + 2 },
      { col: to.col, row: to.row - 1 },
      { col: to.col - 1, row: to.row },
      { col: to.col + 1, row: to.row },
      { col: to.col, row: to.row + 1 },
    ]
    for (const c of cands) {
      if (c.col < 0 || c.row < 0 || c.col >= N || c.row >= N) continue
      if (findPath(this.world.tileMap, from, c, { breakBrick: true })) return c
    }
    return null
  }

  // ------------------------------------------------------------------ 闸

  /**
   * 朝 dir 迈一步后，2×2 足迹是否会压到硬障碍（钢/水/基地/越界）。
   * 返回 `brick` = 可以靠开火凿开；`free` = 直接可走；`hard` = 这一步物理不成立。
   */
  private stepBlocked(cell: Cell, dir: Direction): 'free' | 'brick' | 'hard' {
    const dc = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
    const dr = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
    let brick = false
    for (let r = cell.row + dr; r <= cell.row + dr + 1; r++) {
      for (let c = cell.col + dc; c <= cell.col + dc + 1; c++) {
        if (r < 0 || r >= 26 || c < 0 || c >= 26) return 'hard'
        const tile = this.world.tileMap.grid[r]![c]!
        if (tile === 'steel' || tile === 'water' || tile === 'base') return 'hard'
        if (tile === 'brick') brick = true
      }
    }
    return brick ? 'brick' : 'free'
  }

  /** 前缘（2×2 足迹之外的下一排/列）是否有砖。 */
  private frontIsBrick(cell: Cell, dir: Direction): boolean {
    const r0 = cell.row
    const c0 = cell.col
    if (dir === 'down') return this.isBrick(r0 + 2, c0) || this.isBrick(r0 + 2, c0 + 1)
    if (dir === 'up') return this.isBrick(r0 - 1, c0) || this.isBrick(r0 - 1, c0 + 1)
    if (dir === 'right') return this.isBrick(r0, c0 + 2) || this.isBrick(r0 + 1, c0 + 2)
    return this.isBrick(r0, c0 - 1) || this.isBrick(r0 + 1, c0 - 1)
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

  /** 敌人按到玩家的曼哈顿距离升序（与 obs 敌槽 1..4 的顺序同构）。 */
  private enemiesByDistance(player: Tank): Tank[] {
    const out: Tank[] = []
    const tanks = this.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (t.alive && t.kind !== 'player') out.push(t)
    }
    const a = tankCell(player)
    out.sort((x, y) => {
      const bx = tankCell(x)
      const by = tankCell(y)
      const dx = Math.abs(bx.col - a.col) + Math.abs(bx.row - a.row)
      const dy = Math.abs(by.col - a.col) + Math.abs(by.row - a.row)
      return dx - dy || x.id - y.id
    })
    return out
  }
}

function rankOf(type: number): number {
  const i = CANONICAL_ORDER.indexOf(type)
  return i < 0 ? CANONICAL_ORDER.length : i
}

function tankCell(t: Tank): Cell {
  return { col: (t.x / CELL) | 0, row: (t.y / CELL) | 0 }
}
