/**
 * route-predict.ts — **敌方寻路意图的影子模型**（只读 World，零 RNG，不写任何状态）。
 *
 * 为什么要它：Rule AI 的开火层只有两种预测——① 匀速直线外推（`interceptTickAt`），
 * ② 当面命中（frozen）。但 hard 档的敌车不是随机游走：`TacticalIntelligence.chooseDirection`
 * 按 `dirScore` 做**贪心曼哈顿**（朝 `aiState.targetX/Y`），而且**选定方向后会一直走**
 * （`currentDir` 只在 `tacticalThink`（~5s）或撞墙时才变）。所以「它会拐进我这条道」
 * 是可算的，直线外推却永远算不出来 —— 这正是 x202 里「模型无解」那 3,867 发只有 13.9%
 * 命中、人类同样几何有 30.2% 的那部分。
 *
 * 口径纪律（AGENTS §2.1/§2.3）：本模块**只读** `World`（地形 + 敌车 aiState），
 * 不推进模拟、不抽 `world.rng`；缓存由调用方持有，键含「所在格 + 目标点」。
 *
 * 与 `TacticalIntelligence` 的关系（两处刻意不同，都是「去掉随机」）：
 *   · `routeNoise` / `CORRIDOR_ESCAPE_CHANCE` 不建模 —— 那是「它可能不按最优走」，
 *     由调用方用较低命中概率折价；
 *   · `dirScore` 的**打分步长是 `CELL`（16px）**、可行性检查是 `TANK`（32px）——
 *     首版按 TANK 打分，准确率反而低于「一直朝前走」的基线（24% vs 44%），这里逐字复刻。
 */
import { BASE_POS, CELL, TANK, type Direction } from '../constants'
import type { Tank } from '../types'
import type { World } from '../game/World'
import { DIR_VECTORS } from '../utils/direction'
import { snap } from '../utils/helpers'

/** 预测路径上的一个点（坦克中心像素 + 到达拍）。 */
export interface RoutePoint {
  /** 到达该点中心时的模拟拍（相对「现在」）。 */
  tick: number
  x: number
  y: number
  /** 该段的瞬时速度（px/拍），给 `interceptTickAt` 当匀速段用。 */
  vx: number
  vy: number
}

const ALL: readonly Direction[] = ['up', 'down', 'left', 'right']

/** 敌车在位置 (x,y)、朝向 dir 时的前向弹道走廊是否覆盖矩形（左上角坐标）。 */
function laneHitsBox(
  x: number,
  y: number,
  dir: Direction,
  bx: number,
  by: number,
  bw: number,
  bh: number,
): boolean {
  if (dir === 'up' || dir === 'down') {
    if (!(bx < x + TANK && bx + bw > x)) return false
    const ecy = y + TANK / 2
    const bcy = by + bh / 2
    return dir === 'down' ? bcy >= ecy : bcy <= ecy
  }
  if (!(by < y + TANK && by + bh > y)) return false
  const ecx = x + TANK / 2
  const bcx = bx + bw / 2
  return dir === 'right' ? bcx >= ecx : bcx <= ecx
}

/**
 * 预测路线（保持当前方向前进 + 撞墙按贪心目标转弯）的前向火线是否覆盖给定矩形。
 * 供自由 HUNT 选位避开敌车前进/转弯火线（2026-12-29 hard-s34-l2-t67 t514）。
 * 只读 World、零分配、不推进模拟。
 */
export function routeCoversBox(
  world: World,
  tank: Tank,
  bx: number,
  by: number,
  bw: number,
  bh: number,
  maxTicks = 120,
): boolean {
  if (!tank.alive || tank.allegiance !== 'enemy' || (tank.spawnTimer ?? 0) > 0) return false
  const brain = tank.aiState
  const tx = brain ? brain.targetX : BASE_POS.col * CELL
  const ty = brain ? brain.targetY : BASE_POS.row * CELL
  let x = tank.x
  let y = tank.y
  let dir: Direction = brain ? brain.currentDir : tank.dir
  const perCell = CELL / speedOf(tank)
  let tick = 0
  let guard = 0
  while (tick <= maxTicks && guard < 80) {
    guard += 1
    if (laneHitsBox(x, y, dir, bx, by, bw, bh)) return true
    const gx = snap(x, CELL)
    const gy = snap(y, CELL)
    if (stepOpen(world, gx, gy, dir)) {
      const v = DIR_VECTORS[dir]
      x += v.dx * CELL
      y += v.dy * CELL
      tick += perCell
      continue
    }
    const nd = chooseGreedy(world, x, y, dir, tx, ty)
    if (!nd || nd === dir) break
    dir = nd
    if (laneHitsBox(x, y, dir, bx, by, bw, bh)) return true
    // 转弯后下一轮继续沿新方向推进（不额外扣拍，与 predictRoute 一致）。
    if (stepOpen(world, gx, gy, dir)) {
      const v = DIR_VECTORS[dir]
      x += v.dx * CELL
      y += v.dy * CELL
      tick += perCell
    }
  }
  return false
}

/** 从 `snap` 后的格点走一格（32px）是否可行——与 `perception.canStep` 同口径（不含坦克）。 */
function stepOpen(world: World, gx: number, gy: number, dir: Direction): boolean {
  const v = DIR_VECTORS[dir]
  const nx = gx + v.dx * TANK
  const ny = gy + v.dy * TANK
  if (!world.isInBounds(nx, ny, TANK, TANK)) return false
  return !world.rectHitsTerrain(nx, ny, TANK, TANK)
}

/** 该格的开放出口数（`TacticalIntelligence.openCountAt` 同口径）。 */
function openCount(world: World, gx: number, gy: number): number {
  let c = 0
  for (let i = 0; i < ALL.length; i++) if (stepOpen(world, gx, gy, ALL[i]!)) c += 1
  return c
}

function oppositeOf(d: Direction): Direction {
  return d === 'up' ? 'down' : d === 'down' ? 'up' : d === 'left' ? 'right' : 'left'
}

/**
 * 复刻 `TacticalIntelligence.dirScore`：曼哈顿改进 ×2、朝目标方向 +1.5、与当前朝向同向 +0.5、
 * 反向 −1.0、进死胡同（≤1 出口）−1.5。**打分步长是 `CELL`**（原实现如此）。
 */
function dirScore(
  world: World,
  x: number,
  y: number,
  dir: Direction,
  desired: Direction,
  curDir: Direction,
  tx: number,
  ty: number,
): number {
  const v = DIR_VECTORS[dir]
  const nx = x + v.dx * CELL
  const ny = y + v.dy * CELL
  const before = Math.abs(x - tx) + Math.abs(y - ty)
  const after = Math.abs(nx - tx) + Math.abs(ny - ty)
  let score = (before - after) * 2
  if (dir === desired) score += 1.5
  if (dir === curDir) score += 0.5
  if (dir === oppositeOf(curDir)) score -= 1.0
  if (openCount(world, snap(nx, CELL), snap(ny, CELL)) <= 1) score -= 1.5
  return score
}

/** 贪心选向（无噪声版 `chooseDirection`）：可行方向里 `dirScore` 最高的那个。 */
function chooseGreedy(
  world: World,
  x: number,
  y: number,
  curDir: Direction,
  tx: number,
  ty: number,
): Direction | null {
  const gx = snap(x, CELL)
  const gy = snap(y, CELL)
  const cx = x + TANK / 2
  const cy = y + TANK / 2
  const dx = tx - cx
  const dy = ty - cy
  const desired: Direction =
    Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'down' : 'up'
  let best: Direction | null = null
  let bestScore = -Infinity
  for (let i = 0; i < ALL.length; i++) {
    const d = ALL[i]!
    if (!stepOpen(world, gx, gy, d)) continue
    const s = dirScore(world, x, y, d, desired, curDir, tx, ty)
    if (s > bestScore) {
      bestScore = s
      best = d
    }
  }
  return best
}

/** 敌车一拍的位移（px/拍）；静止/异常时退回 1（hard 档 ~60px/s）。 */
function speedOf(t: Tank): number {
  const s = Math.hypot(t.vx ?? 0, t.vy ?? 0)
  return s > 0.2 ? s : 1
}

/**
 * 预测一辆敌车未来 `steps` 格（16px/格）的路线。
 *
 * 行为模型（与 `updateTank` 一致）：**保持 `currentDir` 一直走**，撞墙时才用贪心重选；
 * 不建模 `routeNoise` / 走廊逃逸两处随机。起点用真实像素位置（不是 snap），
 * 每格 16px、`CELL / speed` 拍。
 */
export function predictRoute(
  world: World,
  tank: Tank,
  steps: number,
  out: RoutePoint[] = [],
): RoutePoint[] {
  out.length = 0
  const brain = tank.aiState
  const tx = brain ? brain.targetX : BASE_POS.col * CELL
  const ty = brain ? brain.targetY : BASE_POS.row * CELL
  let x = tank.x
  let y = tank.y
  let dir: Direction = brain ? brain.currentDir : tank.dir
  const sp = speedOf(tank)
  const perCell = CELL / sp
  let tick = 0
  let guard = 0
  while (out.length < steps && guard < steps * 6) {
    guard += 1
    if (stepOpen(world, snap(x, CELL), snap(y, CELL), dir)) {
      const v = DIR_VECTORS[dir]
      x += v.dx * CELL
      y += v.dy * CELL
      tick += perCell
      out.push({
        tick,
        x: x + TANK / 2,
        y: y + TANK / 2,
        vx: (v.dx * CELL) / perCell,
        vy: (v.dy * CELL) / perCell,
      })
      continue
    }
    const nd = chooseGreedy(world, x, y, dir, tx, ty)
    if (!nd || nd === dir) break // 撞死：敌方会反向/重选，这里不往下猜
    dir = nd
  }
  return out
}

/** 路径上第 `t` 拍的位置（段内线性插值）。超出预测范围 ⇒ null（不猜）。 */
export function routePosAt(path: readonly RoutePoint[], t: number): RoutePoint | null {
  if (path.length === 0) return null
  const first = path[0]!
  if (t <= 0) return { tick: 0, x: first.x, y: first.y, vx: 0, vy: 0 }
  if (t <= first.tick) {
    return { tick: t, x: first.x, y: first.y, vx: first.vx, vy: first.vy }
  }
  let prev: RoutePoint = { tick: 0, x: first.x, y: first.y, vx: first.vx, vy: first.vy }
  for (let i = 0; i < path.length; i++) {
    const p = path[i]!
    if (t <= p.tick) {
      const span = p.tick - prev.tick
      const a = span > 0 ? (t - prev.tick) / span : 1
      return {
        tick: t,
        x: prev.x + (p.x - prev.x) * a,
        y: prev.y + (p.y - prev.y) * a,
        vx: p.vx,
        vy: p.vy,
      }
    }
    prev = p
  }
  return null
}
