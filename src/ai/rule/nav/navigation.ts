/**
 * navigation.ts — Rule AI 寻路唯一入口（plan/rule-ai-module-refactor.plan.md P3 D13–D16）。
 *
 * 全 `src/ai/rule` 只有本文件 import/call `findPath`；其余模块只通过这里的
 * `chooseAim` / `planPath` / `routeLen` / `freezePath` / `Navigation.replan` 取路径。
 *   · 成本组装：threatCosts / coverBonus / fireBonus / avoidTankBody（按 world.frame + 地形 revision 缓存）
 *   · chooseAim 的候选评分抽成 `PathScorer`，默认 `defaultPathScorer` 公式与候选顺序保持现状
 *   · 冰期无砖回退（`noBrick`）收口在 `Navigation.replan`
 */
import { GRID, type Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { findPath, type PathConstraints } from '../../../utils/pathfind'
import type { Cell } from '../../../utils/grid-search'
import { DIR_VECTORS } from '../../../utils/direction'
import { RING_CELLS } from '../../../utils/base-ring'
import {
  BRICK_ROUTE_COST,
  COVER_ROUTE_SCORE_K,
  FIRE_ROUTE_SCORE_K,
  LANE_TIMING_PENALTY,
  N,
  TANK_BODY_PENALTY,
  TURN_COST_CELLS,
} from '../contracts/tuning'
import {
  buildCoverBonus,
  buildThreatCosts,
  COVER_ROUTE_BONUS_COOLING,
  THREAT_LANE_MAX_CELLS,
  THREAT_LANE_PENALTY,
} from '../predict/threat'
import { buildFireBonus } from '../predict/fire-route'
import { tankCell } from '../core/grid'
import { appendProtectedBreakCells, canBreakSteel, isCarveableCell } from '../core/breakable'
import { GOAL_ATTACK, GOAL_HUNT, GOAL_PICKUP } from '../contracts/types'
import { DEFAULT_GOAL_CONTROLLER_OPTIONS } from '../contracts/options'

/** 路线长度「不可达」哨兵（与 goals/freeze-goals 既有口径一致）。 */
export const ROUTE_UNREACHABLE = 999

// ------------------------------------------------------------------ PathScorer

/** 候选取评上下文（与 `chooseAim` 的候选循环只读共享）。 */
export interface PathScorerContext {
  from: Cell
  /** 玩家当前朝向（算换向数用；`null` = 不把首步算作换向）。 */
  dir0: Direction | null
  bonusCosts?: Float64Array
  coverCosts?: Float64Array
}

/** 候选路径评分器（越小越优）。默认实现保持原 `chooseAim` 评分公式。 */
export interface PathScorer {
  score(path: readonly Direction[], ctx: PathScorerContext): number
}

/** 路径沿途某项收益图之和（与生产者的 `row*GRID+col` 索引同口径）。 */
function pathBonus(bonus: Float64Array, from: Cell, path: readonly Direction[]): number {
  let col = from.col
  let row = from.row
  let sum = 0
  for (let i = 0; i < path.length; i++) {
    const d = path[i]!
    if (d === 'left') col -= 1
    else if (d === 'right') col += 1
    else if (d === 'up') row -= 1
    else row += 1
    if (col < 0 || col >= N || row < 0 || row >= N) break
    // 索引必须是 `row*GRID+col`：生产者（`fire-route.ts` / `threat.ts`）按 26×26 铺，
    // 用 25 作步长会读到错位的格（2026-12-11 修；与 `chooseAim` 的尺寸校验同口径）。
    sum += bonus[row * GRID + col] ?? 0
  }
  return sum
}

/** 默认候选评分：长度 + 换向数×TURN_COST_CELLS − 沿途开火/掩体收益（与原 `chooseAim` 逐位一致）。 */
export const defaultPathScorer: PathScorer = {
  score(path: readonly Direction[], ctx: PathScorerContext): number {
    let turns = 0
    let prev = ctx.dir0
    for (let i = 0; i < path.length; i++) {
      const d = path[i]!
      if (prev !== null && d !== prev) turns += 1
      prev = d
    }
    // 选路偏好（用户 2026-12-10）：同长度/同转向的候选里，优先「沿途能顺路打」的那条。
    // A* 内部已按 -bonus 计价，这里再把 bonus 加进候选评分，否则 `path.length` 会把
    // A* 的偏好在最后一步抹掉（实测：只改 A* 内部 ⇒ 逐档零变化）。
    const bs = ctx.bonusCosts ? pathBonus(ctx.bonusCosts, ctx.from, path) : 0
    // 掩体收益也要进候选评分：否则 `path.length` 会把 A* 选出的「稍长但藏得住」的路线抹掉。
    const cs = ctx.coverCosts ? pathBonus(ctx.coverCosts, ctx.from, path) : 0
    return (
      path.length + TURN_COST_CELLS * turns - FIRE_ROUTE_SCORE_K * bs - COVER_ROUTE_SCORE_K * cs
    )
  },
}

/** 成本图的最大值（用于启发式缩放；数组长度 676，扫描代价可忽略）。 */
function maxOf(a: Float64Array): number {
  let m = 0
  for (let i = 0; i < a.length; i++) if (a[i]! > m) m = a[i]!
  return m
}

function validCost(a: Float64Array | null | undefined): Float64Array | undefined {
  return a && a.length === GRID * GRID ? a : undefined
}

/** 自家环墙仍活着的砖（不可把「穿过基地环墙」当捷径）。 */
function ringBricksOf(world: World): Cell[] | undefined {
  const ringBricks: Cell[] = []
  for (let i = 0; i < RING_CELLS.length; i++) {
    const c = RING_CELLS[i]!
    if (world.tileMap.get(c.col, c.row) === 'brick') ringBricks.push(c)
  }
  return ringBricks.length > 0 ? ringBricks : undefined
}

/**
 * s36（2026-12-22）：寻路时把 guard 道具召唤的己方守卫（allegiance='ally'、非诱饵、非自己）
 * 当作硬障碍——把其 2×2 足迹格加入 A* 的 `hardBlockedCells`（普通/冰期/noBrick 口径都生效）。
 */
function appendAllyGuardCells(world: World, self: Tank | null | undefined, out: Cell[]): void {
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'ally' || t.isDecoy || t === self) continue
    const c = tankCell(t)
    for (let dr = 0; dr <= 1; dr++) {
      for (let dc = 0; dc <= 1; dc++) {
        const col = c.col + dc
        const row = c.row + dr
        if (col < 0 || row < 0 || col >= GRID || row >= GRID) continue
        out.push({ col, row })
      }
    }
  }
}

function findPathOptions(
  world: World,
  threat: Float64Array | null | undefined,
  bonus: Float64Array | null | undefined,
  cover: Float64Array | null | undefined,
  brickCost?: number,
  /** 被控制坦克（缺省 `world.player`；P2/守卫各自指向自己）。 */
  player?: Tank | null,
): PathConstraints {
  // 尺寸按 `GRID*GRID`（26×26）校验，与生产者（`threat.ts` / `fire-route.ts`）和
  // `pathfind` 的 `row*GRID+col` 索引同口径。旧版用 25×25 ⇒ 两个数组全部被丢弃。
  const threatCosts = validCost(threat)
  const bonusCosts = validCost(bonus)
  const coverCosts = validCost(cover)
  // 折扣图的步代价 < 1，Manhattan 启发式会高估剩余代价 ⇒ 按最大折扣缩 h。只有掩体图
  // 在场时才缩（依据见 DECISIONS §2026-12-11-heuristic-admissibility-audit）。
  const heuristicScale = coverCosts
    ? Math.max(0.25, 1 - maxOf(coverCosts) - (bonusCosts ? maxOf(bonusCosts) : 0))
    : 1
  // 船期可压水面：规划器与足迹判定（`grid.blocksTank`）必须同口径。
  const self = player !== undefined ? player : world.player
  const boat = (self?.boatTimer ?? 0) > 0
  // 硬阻断格：基地环砖（既有）+ s36 保护钢/砖 + 己方守卫足迹。
  const hard: Cell[] = []
  const ring = ringBricksOf(world)
  if (ring) for (let i = 0; i < ring.length; i++) hard.push(ring[i]!)
  appendProtectedBreakCells(world, self, hard)
  appendAllyGuardCells(world, self, hard)
  return {
    breakBrick: true,
    breakSteel: canBreakSteel(self),
    ignoreWater: boat,
    threatCosts,
    bonusCosts,
    coverCosts,
    heuristicScale,
    brickCost,
    hardBlockedCells: hard.length > 0 ? hard : undefined,
  }
}

// ------------------------------------------------------------------ chooseAim

/**
 * 目标站位/路径选择（原 `pathing.ts`，P3 迁入 nav）。
 *
 * 同一个目标常有多个可达站位的候选；在候选路径里按 `scorer` 取最优（默认 `defaultPathScorer`）。
 * 候选枚举顺序与严格 `<` 比较保持现状 ⇒ 默认顺序与结果不变。
 */
export function chooseAim(
  world: World,
  from: Cell,
  to: Cell,
  brick: boolean,
  cellGoal: boolean,
  threat?: Float64Array | null,
  bonus?: Float64Array | null,
  cover?: Float64Array | null,
  brickCost?: number,
  scorer: PathScorer = defaultPathScorer,
  exactCell = false,
  /** 被控制坦克（缺省 `world.player`；P2/守卫各自指向自己）。 */
  player?: Tank | null,
): Direction[] | null {
  const opts = findPathOptions(world, threat, bonus, cover, brickCost, player)
  const bonusCosts = opts.bonusCosts
  const coverCosts = opts.coverCosts
  // 实体目标：先只算「到敌人格」这一条，可达就用它（与旧行为一致）；
  // 不可达才进下面的邻域回退，避免把「弹槽」当成唯一出路。
  if (!brick && !cellGoal) {
    const direct = findPath(world.tileMap, from, to, opts)
    if (direct) return direct
  }
  const cands: Cell[] = exactCell
    ? [to]
    : brick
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
        ? // 实体目标：**敌人所在格优先**（能被 A* 命中就用它，别再挑「更顺路」的邻格）。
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
  const self = player !== undefined ? player : world.player
  const dir0 = self?.dir ?? null
  const scoreCtx: PathScorerContext = { from, dir0, bonusCosts, coverCosts }
  let best: Direction[] | null = null
  let bestScore = Infinity
  for (const aim of cands) {
    if (aim.col < 0 || aim.row < 0 || aim.col >= N || aim.row >= N) continue
    const path = findPath(world.tileMap, from, aim, opts)
    if (!path) continue
    const score = scorer.score(path, scoreCtx)
    if (score < bestScore) {
      bestScore = score
      best = path
    }
  }
  return best
}

// ------------------------------------------------------------------ planPath / routeLen

export interface PathRequest {
  from: Cell
  to: Cell
  /**
   * normal = 执行器口径（可凿砖、船期可压水、不夹边，可带 ctx 成本图）；
   * freeze = 冰期路线口径（坐标夹到 24 顶点，只 breakBrick+boat）；
   * noBrick = 不可凿砖（冰期顺路无砖回退用，只 ignoreWater）。
   */
  mode: 'normal' | 'freeze' | 'noBrick'
  avoidTankBody?: boolean
}

export interface PathResult {
  path: Direction[]
  /** 步数；不可达 = `Infinity`（同格可达 = 0）。 */
  cost: number
  /** 是否经过回退（单次 `planPath` 恒 false；`Navigation.replan` 的 noBrick 回退会置 true）。 */
  usedFallback: boolean
}

export interface NavContext {
  threatCosts?: Float64Array | null
  bonusCosts?: Float64Array | null
  coverCosts?: Float64Array | null
  brickCost?: number
  scorer?: PathScorer
}

function clampVertex(v: { col: number; row: number }): Cell {
  return {
    col: Math.max(0, Math.min(GRID - 2, v.col)),
    row: Math.max(0, Math.min(GRID - 2, v.row)),
  }
}

/** 独立（无缓存）车体代价叠加：`planPath(avoidTankBody)` 与测试用。 */
function withBodyCosts(world: World, base: Float64Array | null): Float64Array {
  const body = new Float64Array(GRID * GRID)
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
    const c = tankCell(t)
    // 2×2 车体按「像素偏移」留 1 格余量：玩家左上角顶点在 [c-2, c+1]×[c-2, c+1]
    // 任意像素偏移下都可能与敌车 AABB 相交（2026-12-24：3×3 仍会在顶点右侧
    // 15px 处被 tankBlockingStep 判挡，路线需要多留一列/行直到完全对齐）。
    for (let dr = -2; dr <= 1; dr++) {
      for (let dc = -2; dc <= 1; dc++) {
        const col = c.col + dc
        const row = c.row + dr
        if (col < 0 || row < 0 || col >= GRID || row >= GRID) continue
        body[row * GRID + col] = TANK_BODY_PENALTY
      }
    }
  }
  const m = new Float64Array(GRID * GRID)
  for (let i = 0; i < m.length; i++) m[i] = (base ? base[i]! : 0) + body[i]!
  return m
}

/**
 * 单次路径查询（不选站位）；三种口径各自保持原调用点语义。
 * 不可达时 `cost = Infinity`、`path = []`。
 */
export function planPath(
  world: World,
  req: PathRequest,
  ctx: NavContext = {},
  /** 被控制坦克（缺省 `world.player`；P2/守卫各自指向自己）。 */
  player?: Tank | null,
): PathResult {
  const self = player !== undefined ? player : world.player
  const boat = (self?.boatTimer ?? 0) > 0
  if (req.mode === 'freeze') {
    const a = clampVertex(req.from)
    const b = clampVertex(req.to)
    if (a.col === b.col && a.row === b.row) return { path: [], cost: 0, usedFallback: false }
    const hard: Cell[] = []
    appendProtectedBreakCells(world, self, hard)
    appendAllyGuardCells(world, self, hard)
    const p = findPath(world.tileMap, a, b, {
      breakBrick: true,
      breakSteel: canBreakSteel(self),
      ignoreWater: boat,
      hardBlockedCells: hard.length > 0 ? hard : undefined,
    })
    return p
      ? { path: p, cost: p.length, usedFallback: false }
      : { path: [], cost: Infinity, usedFallback: false }
  }
  if (req.mode === 'noBrick') {
    const hard: Cell[] = []
    appendAllyGuardCells(world, self, hard)
    appendProtectedBreakCells(world, self, hard)
    const p = findPath(world.tileMap, req.from, req.to, {
      ignoreWater: boat,
      hardBlockedCells: hard.length > 0 ? hard : undefined,
    })
    return p
      ? { path: p, cost: p.length, usedFallback: false }
      : { path: [], cost: Infinity, usedFallback: false }
  }
  // normal
  const baseThreat = validCost(ctx.threatCosts) ?? null
  const threatCosts = req.avoidTankBody ? withBodyCosts(world, baseThreat) : baseThreat
  const opts = findPathOptions(
    world,
    threatCosts,
    ctx.bonusCosts,
    ctx.coverCosts,
    ctx.brickCost,
    player,
  )
  const p = findPath(world.tileMap, req.from, req.to, opts)
  return p
    ? { path: p, cost: p.length, usedFallback: false }
    : { path: [], cost: Infinity, usedFallback: false }
}

/** 冰期路线长度（格）：夹顶点、砖可凿、船期可压水；不可达 = `ROUTE_UNREACHABLE`。 */
export function routeLen(
  world: World,
  from: { col: number; row: number },
  to: { col: number; row: number },
  /** 被控制坦克（缺省 `world.player`；P2/守卫各自指向自己）。 */
  player?: Tank | null,
): number {
  const r = planPath(world, { from, to, mode: 'freeze' }, {}, player)
  return r.cost === Infinity ? ROUTE_UNREACHABLE : r.cost
}

/** 冰期路线（方向序列）：夹顶点、砖可凿、船期可压水；同格 = `[]`，不可达 = `null`。 */
/**
 * freezePath 纯 memo（输入键 = tileMap + revision + 夹边后的 from/to + 可拆钢 + 船期）。
 *
 * 测量（14 局 x202 形状）：56,387 次 freezePath 只对应 784 个 (from,to) 对（98.6% 命中），
 * 冰期目标层每 12 拍重算一次，路径大多在重复。路径结果只读（调用方只读 length / 逐方向走格）。
 * 仅当场上无 allies（守卫/诱饵会改变硬阻断格）时启用；有 allies 直接走 planPath 保真。
 */
const _fpc = new Map<number, Direction[] | null>()
const _fpcGuard = new Map<string, Direction[] | null>()
let _fpcTm: unknown = null
let _fpcRev = -1

export function freezePath(
  world: World,
  from: { col: number; row: number },
  to: { col: number; row: number },
  /** 被控制坦克（缺省 `world.player`；P2/守卫各自指向自己）。 */
  player?: Tank | null,
): Direction[] | null {
  const self = player !== undefined ? player : world.player
  const a = clampVertex(from)
  const b = clampVertex(to)
  if (a.col === b.col && a.row === b.row) return []
  const tm = world.tileMap
  if (_fpcTm !== tm || _fpcRev !== tm.revision) {
    _fpc.clear()
    _fpcGuard.clear()
    _fpcTm = tm
    _fpcRev = tm.revision
  }
  const flagSteel = canBreakSteel(self) ? 1 : 0
  const flagBoat = (self?.boatTimer ?? 0) > 0 ? 1 : 0
  // 守卫/诱饵会改变硬阻断格：有存活非诱饵 ally 时把其坐标纳入字符串键（精确，无碰撞）。
  let guardSig = ''
  if (world.allies.length > 0) {
    for (let i = 0; i < world.allies.length; i++) {
      const g = world.allies[i]!
      if (!g.alive || g.isDecoy || g === self || g.allegiance !== 'ally') continue
      guardSig += `${g.x},${g.y};`
    }
  }
  let key: number
  if (guardSig === '') {
    key = (((a.col * 25 + a.row) * 25 + b.col) * 25 + b.row) * 4 + flagSteel * 2 + flagBoat
    if (_fpc.has(key)) return _fpc.get(key)!
  } else {
    const gk = `${a.col},${a.row}>${b.col},${b.row}:${flagSteel}${flagBoat}:${guardSig}`
    if (_fpcGuard.has(gk)) return _fpcGuard.get(gk)!
    const r = planPath(world, { from, to, mode: 'freeze' }, {}, player)
    const path = r.cost === Infinity ? null : r.path
    _fpcGuard.set(gk, path)
    return path
  }
  const r = planPath(world, { from, to, mode: 'freeze' }, {}, player)
  const path = r.cost === Infinity ? null : r.path
  _fpc.set(key, path)
  return path
}

// ------------------------------------------------------------------ Navigation（成本组装 + 缓存 + replan）

export interface NavigationOptions {
  threatAvoid?: boolean
  threatLanePenalty?: number
  threatLaneCells?: number
  laneTiming?: boolean
  fireRoute?: boolean
  coverRoute?: boolean
  coverRouteBonus?: number
  avoidTankBody?: boolean
}

export interface ReplanRequest {
  from: Cell
  to: Cell
  detour?: boolean
  cellGoal: boolean
  goalType: number
  shielded: boolean
  /** 精确顶层格目标（不启用邻格回退；见 `GoalTokenLike.exactCell`）。 */
  exactCell?: boolean
  /**
   * 中路无钢图 hunt 下半区敌人：路线强制走下半区（s34 用户口径 2026-12-22）。
   * 上半区格子在 A* 里加上大额惩罚 ⇒ 先尽快进入下半区、之后只在下半区绕行/凿砖；
   * 已有成本图（威胁/车体）照常叠加。
   */
  lowerHalfRoute?: boolean
}

/** 下半区足迹最小 top-left 行：中心行 ≥ ceil(GRID/2) ⇔ top-left 行 ≥ ceil(GRID/2)-1。 */
const LOWER_HALF_PATH_ROW = Math.ceil(GRID / 2) - 1
/** 上半区单格惩罚：远大于一条普通路线的砖块成本，保证「最少上半区步数」优先。 */
const LOWER_HALF_ROUTE_PENALTY = 4096

export interface ReplanOutcome {
  isBrick: boolean
  path: Direction[] | null
  usedFallback: boolean
}

/**
 * 每个 controller 一份的寻路状态（成本缓存按 `world.frame` + `tileMap.revision` 失效）；
 * 非单例（AGENTS §2.2：派生缓存随控制器实例走）。
 */
export class Navigation {
  private readonly threatAvoid: boolean
  private readonly threatLanePenalty: number
  private readonly threatLaneCells: number
  private readonly laneTiming: boolean
  private readonly fireRoute: boolean
  private readonly coverRoute: boolean
  private readonly coverRouteBonus: number
  private readonly avoidTankBody: boolean

  private threatCache: Float64Array | null = null
  private bonusCache: Float64Array | null = null
  private coverCache: Float64Array | null = null
  private cacheFrame = -1
  private cacheRevision = -1
  private bodyCache: Float64Array | null = null
  private mergedCache: Float64Array | null = null
  private bodyFrame = -1
  private bodyRevision = -1
  private lowerHalfMerged: Float64Array | null = null

  /** 缓存重建计数（诊断/测试用；不影响路径）。 */
  readonly cacheCounts = { threat: 0, bonus: 0, cover: 0, body: 0 }

  /**
   * 「self」解析器（缺省 `world.player`）：成本图/朝向/船期都按被控制坦克算。
   * P2 / 守卫各自的控制器在构造时注入自己那辆。
   */
  private readonly self: (() => Tank | null) | null

  constructor(opts: NavigationOptions = {}, self: (() => Tank | null) | null = null) {
    this.self = self
    this.threatAvoid = opts.threatAvoid ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.threatAvoid
    this.threatLanePenalty = Math.max(0, opts.threatLanePenalty ?? THREAT_LANE_PENALTY)
    this.threatLaneCells = Math.max(1, Math.floor(opts.threatLaneCells ?? THREAT_LANE_MAX_CELLS))
    this.laneTiming = opts.laneTiming ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.laneTiming
    this.fireRoute = opts.fireRoute ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.fireRoute
    this.coverRoute = opts.coverRoute ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.coverRoute
    this.coverRouteBonus = Math.max(
      0,
      Math.min(0.9, opts.coverRouteBonus ?? COVER_ROUTE_BONUS_COOLING),
    )
    this.avoidTankBody = opts.avoidTankBody ?? DEFAULT_GOAL_CONTROLLER_OPTIONS.avoidTankBody
  }

  /** 成本图按 `world.frame` + 地形 revision 缓存（与原 controller 按拍缓存同语义，额外挂地形 revision）。 */
  private refreshCosts(world: World, from: Cell, shielded: boolean): void {
    const frame = world.frame
    const revision = world.tileMap.revision
    if (this.cacheFrame === frame && this.cacheRevision === revision) return
    const self = this.self ? this.self() : world.player
    // 护盾期不把敌弹/敌火线当威胁（子弹被盾弹开）：A* 直接走最短路去交换伤害。
    if (this.threatAvoid && !shielded) {
      this.threatCache = buildThreatCosts(
        world,
        from,
        this.threatLanePenalty > 0
          ? this.threatLanePenalty
          : this.laneTiming
            ? LANE_TIMING_PENALTY
            : 0,
        this.threatLaneCells,
        this.laneTiming,
        self,
        this.threatCache ?? undefined,
      )
      this.cacheCounts.threat += 1
    }
    // 沿途开火收益（fire-route）：缺省关；`--fire-route` 打开。
    this.bonusCache = this.fireRoute ? buildFireBonus(world, this.bonusCache ?? undefined) : null
    if (this.fireRoute) this.cacheCounts.bonus += 1
    // 路线层掩体（R13）：只算一次/拍；`coverRoute` 关时保持 null（逐字节旧行为）。
    this.coverCache = this.coverRoute
      ? buildCoverBonus(
          world,
          this.coverRouteBonus,
          this.coverRouteBonus * 0.5,
          self,
          this.coverCache ?? undefined,
        )
      : null
    if (this.coverRoute) this.cacheCounts.cover += 1
    this.cacheFrame = frame
    this.cacheRevision = revision
  }

  /** 车体代价图（`avoidTankBody`）：把存活敌车 2×2 车体按 `TANK_BODY_PENALTY` 叠进 A* 成本。 */
  private mergeBodyCosts(world: World, base: Float64Array | null): Float64Array {
    if (!this.bodyCache) this.bodyCache = new Float64Array(GRID * GRID)
    const body = this.bodyCache
    const frame = world.frame
    const revision = world.tileMap.revision
    if (this.bodyFrame !== frame || this.bodyRevision !== revision) {
      body.fill(0)
      const tanks = world.allTanks
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy') continue
        // 2026-12-24：冰期 PICKUP 路线也避开静止敌车车体；出生闪烁期同样占位。
        if (t.spawnTimer > 0 && world.freezeTimer <= 0) continue
        const c = tankCell(t)
        for (let dr = -2; dr <= 1; dr++) {
          for (let dc = -2; dc <= 1; dc++) {
            const col = c.col + dc
            const row = c.row + dr
            if (col < 0 || row < 0 || col >= GRID || row >= GRID) continue
            body[row * GRID + col] = TANK_BODY_PENALTY
          }
        }
      }
      this.bodyFrame = frame
      this.bodyRevision = revision
      this.cacheCounts.body += 1
    }
    if (!this.mergedCache) this.mergedCache = new Float64Array(GRID * GRID)
    const m = this.mergedCache
    for (let i = 0; i < m.length; i++) m[i] = (base ? base[i]! : 0) + body[i]!
    return m
  }

  /** 下半区路线偏置：上半区足迹加 `LOWER_HALF_ROUTE_PENALTY`（复用缓冲，避免每拍分配）。 */
  private withLowerHalfBias(base: Float64Array | null): Float64Array {
    if (!this.lowerHalfMerged) this.lowerHalfMerged = new Float64Array(GRID * GRID)
    const m = this.lowerHalfMerged
    for (let r = 0; r < GRID; r++) {
      const bias = r < LOWER_HALF_PATH_ROW ? LOWER_HALF_ROUTE_PENALTY : 0
      const off = r * GRID
      for (let c = 0; c < GRID; c++) m[off + c] = (base ? base[off + c]! : 0) + bias
    }
    return m
  }

  /**
   * 重规划一次：成本组装（威胁/开火/掩体/车体）→ `chooseAim` → 冰期无砖回退。
   * 不写 controller 状态：返回 `path`（null = 不可达）与 `isBrick`（controller 设 carveCell）。
   */
  replan(world: World, req: ReplanRequest): ReplanOutcome {
    const from = req.from
    const to = req.to
    const selfTank = this.self ? this.self() : world.player
    const self = this.self ? selfTank : undefined
    const isBrickGoal = isCarveableCell(world, selfTank, to.col, to.row)
    this.refreshCosts(world, from, req.shielded)
    let threatCosts = this.threatAvoid && !req.shielded ? this.threatCache : null
    const freezePickup = world.freezeTimer > 0 && req.goalType === GOAL_PICKUP
    if (
      (this.avoidTankBody && (req.goalType === GOAL_HUNT || req.goalType === GOAL_ATTACK)) ||
      freezePickup
    ) {
      threatCosts = this.mergeBodyCosts(world, threatCosts)
    }
    if (req.lowerHalfRoute) {
      threatCosts = this.withLowerHalfBias(threatCosts)
    }
    let plan = chooseAim(
      world,
      from,
      to,
      isBrickGoal,
      req.cellGoal,
      threatCosts,
      this.fireRoute ? this.bonusCache : null,
      this.coverRoute ? this.coverCache : null,
      BRICK_ROUTE_COST,
      defaultPathScorer,
      req.exactCell === true,
      self,
    )
    let usedFallback = false
    // 冰期 HUNT（用户口径 2026-12-17 g20 0:05）：路线要开墙时，若存在耗时相差 ≤2 格的
    // 无砖路线，优先走无砖路线（省下开火冷却，火线也更快打开）。
    if (
      plan &&
      world.freezeTimer > 0 &&
      (req.goalType === GOAL_HUNT || req.goalType === GOAL_ATTACK) &&
      !isBrickGoal
    ) {
      let cc = from.col
      let cr = from.row
      let usesBrick = false
      for (let i = 0; i < plan.length; i++) {
        const dv = DIR_VECTORS[plan[i]!]
        cc += dv.dx
        cr += dv.dy
        if (isCarveableCell(world, selfTank, cc, cr)) {
          usesBrick = true
          break
        }
      }
      if (usesBrick) {
        const noBrick = planPath(world, { from, to, mode: 'noBrick' }, {}, self)
        if (noBrick.cost !== Infinity && noBrick.path.length <= plan.length + 2) {
          plan = noBrick.path
          usedFallback = true
        }
      }
    }
    return { isBrick: isBrickGoal, path: plan, usedFallback }
  }
}
