/**
 * defend-threat.ts — 「这辆敌车正在威胁基地」的**唯一判定**（2026-12-13 用户口径）。
 *
 * 定义：DEFEND 表征「基地处于威胁中的片段」，**没有目标格**。所有正在威胁基地的敌车都是
 * defend target，按威胁分排序。四条判据（并集）：
 *
 *   c1/c2 `onFiringPosition` —— 站在能直射基地或环墙的格上，或它 4 邻格里有这种格；
 *   c3    A* 走格数 ≤ `DEFEND_ASTAR_RADIUS`（从环墙出发的多源 BFS，不穿砖/钢/水）；
 *   c4    沿当前朝向，到基地/环墙之间**正好隔 2 块砖**（钢 ⇒ 永不可能）。
 *
 * 与旧版的差别（旧版 = 语料 v2 标签口径 + 12 格半径门）：
 *   · 去掉「曼哈顿 ≤6 且 not_aligned」兜底，换成 A* 判据（路径距离，不受墙外绕路欺骗）；
 *   · 去掉 12 格半径门——语料标签本来就没有这道门（实测标签 24.1% vs 带门 12.1%）；
 *   · 新增 c4（「再打两块墙就能直射」的前瞻情形）。
 *
 * 口径限制：c4 走**格心射线**，不是 `seal.ts` 的 4px 弹丸带；跨格边界会差一格。
 *
 * 缓存：`firingMap` / BFS 距离场都只依赖地形，按 `TileMap.revision` 精确失效（§127 同一约定），
 * 所以单次调用（执行器的 `baseThreatLock`）也不会重复建图。
 */
import { BASE_POS, CELL, DIR_VECTORS, GRID, type Direction } from '../../constants'
import { RING_CELLS } from '../../utils/base-ring'
import type { TileMap } from '../../game/TileMap'
import type { Tank } from '../../types'

export interface CellXY {
  col: number
  row: number
}

/** c3 的 A* 半径（格，走格数）。 */
export const DEFEND_ASTAR_RADIUS = 6

const N = GRID * GRID

const DIRS: ReadonlyArray<{ dc: number; dr: number }> = [
  { dc: 0, dr: -1 },
  { dc: 0, dr: 1 },
  { dc: -1, dr: 0 },
  { dc: 1, dr: 0 },
]

const PASSABLE = new Set(['empty', 'grass', 'ice'])

export function cellOfTank(t: Tank): CellXY {
  return { col: Math.floor(t.x / CELL), row: Math.floor(t.y / CELL) }
}

// ------------------------------------------------------------------ 地形缓存

let cacheTiles: TileMap | null = null
let cacheRev = -1
let cacheFiring: Map<number, CellXY> = new Map()
let cacheField: Int16Array = new Int16Array(N).fill(-1)

/** 当前仍是砖/钢、可作为射击目标的环墙格。 */
function liveRingTargets(tm: TileMap): CellXY[] {
  const out: CellXY[] = []
  for (let i = 0; i < RING_CELLS.length; i++) {
    const c = RING_CELLS[i]!
    const tile = tm.get(c.col, c.row)
    if (tile === 'brick' || tile === 'steel') out.push(c)
  }
  return out
}

/**
 * 可直射基地/环墙的站位 → 它能直射到的目标格（base 或环墙格）。
 * 与 v2 标签 `computeFiringPositions` 逐行同构。
 */
export function computeFiringPositions(tm: TileMap): Map<number, CellXY> {
  const targets: CellXY[] = [
    { col: BASE_POS.col, row: BASE_POS.row },
    { col: BASE_POS.col + 1, row: BASE_POS.row },
    { col: BASE_POS.col, row: BASE_POS.row + 1 },
    { col: BASE_POS.col + 1, row: BASE_POS.row + 1 },
    ...liveRingTargets(tm),
  ]
  const map = new Map<number, CellXY>()
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i]!
    for (let d = 0; d < DIRS.length; d++) {
      const { dc, dr } = DIRS[d]!
      let col = t.col + dc
      let row = t.row + dr
      while (col >= 0 && col < GRID && row >= 0 && row < GRID) {
        const tile = tm.get(col, row)
        if (tile === 'brick' || tile === 'steel' || tile === 'base') break
        const idx = row * GRID + col
        if (!map.has(idx)) map.set(idx, t)
        col += dc
        row += dr
      }
    }
  }
  return map
}

/**
 * 从环墙格出发的多源 BFS（dist 0 = 环墙），只走坦克能站的格。
 * 只展开到 `DEFEND_ASTAR_RADIUS + 1`，更远的一律记 99（判据用不到）。
 */
export function buildDefendField(tm: TileMap): Int16Array {
  const field = new Int16Array(N).fill(-1)
  const queue = new Int32Array(N)
  let head = 0
  let tail = 0
  for (let i = 0; i < RING_CELLS.length; i++) {
    const c = RING_CELLS[i]!
    const idx = c.row * GRID + c.col
    if (field[idx] !== -1) continue
    field[idx] = 0
    queue[tail++] = idx
  }
  const grid = tm.grid
  const cap = DEFEND_ASTAR_RADIUS + 1
  while (head < tail) {
    const idx = queue[head++]!
    const d = field[idx]!
    if (d >= cap) continue
    const col = idx % GRID
    const row = (idx / GRID) | 0
    for (let k = 0; k < DIRS.length; k++) {
      const nc = col + DIRS[k]!.dc
      const nr = row + DIRS[k]!.dr
      if (nc < 0 || nc >= GRID || nr < 0 || nr >= GRID) continue
      const ni = nr * GRID + nc
      if (field[ni] !== -1) continue
      if (!PASSABLE.has(grid[nr]![nc]!)) continue
      field[ni] = d + 1
      queue[tail++] = ni
    }
  }
  return field
}

function ensureCache(tm: TileMap): void {
  if (cacheTiles === tm && cacheRev === tm.revision) return
  cacheFiring = computeFiringPositions(tm)
  cacheField = buildDefendField(tm)
  cacheTiles = tm
  cacheRev = tm.revision
}

/** 地形相关的缓存（测试/工具可显式预热；不预热就按 `revision` 惰性建）。 */
export function defendTerrainCache(tm: TileMap): {
  firing: Map<number, CellXY>
  field: Int16Array
} {
  ensureCache(tm)
  return { firing: cacheFiring, field: cacheField }
}

// ------------------------------------------------------------------ 四条判据

/** 敌车是否「站/贴」在可直射基地的格位上（c1 + c2）。 */
export function onFiringPosition(enemy: CellXY, firing: Map<number, CellXY>): boolean {
  if (firing.has(enemy.row * GRID + enemy.col)) return true
  for (let d = 0; d < DIRS.length; d++) {
    const { dc, dr } = DIRS[d]!
    const col = enemy.col + dc
    const row = enemy.row + dr
    if (col < 0 || col >= GRID || row < 0 || row >= GRID) continue
    if (firing.has(row * GRID + col)) return true
  }
  return false
}

/**
 * 沿当前朝向，到基地/环墙之间隔了几块砖（c4 的度量）。
 *   0 = 已经是直射位（射线直接撞到基地/环墙）；2 = 再打两块砖才通；99 = 钢/出界/不通。
 */
export function bricksAhead(tm: TileMap, t: Tank): number {
  const v = DIR_VECTORS[t.dir]
  if (v.dx === 0 && v.dy === 0) return 99
  const grid = tm.grid
  const c = cellOfTank(t)
  let col = c.col + v.dx
  let row = c.row + v.dy
  let bricks = 0
  for (let k = 0; k < 40; k++) {
    if (col < 0 || col >= GRID || row < 0 || row >= GRID) return 99
    const tile = grid[row]![col]!
    if (tile === 'base') return bricks
    if (tile === 'steel') return 99
    if (tile === 'brick') {
      // 环墙砖本身就是直射目标：到它为止，砖数就是答案。
      for (let i = 0; i < RING_CELLS.length; i++) {
        const r = RING_CELLS[i]!
        if (r.col === col && r.row === row) return bricks
      }
      bricks += 1
      if (bricks > 8) return 99
    }
    col += v.dx
    row += v.dy
  }
  return 99
}

/**
 * 单辆敌车是否满足 DEFEND 判据。
 * `firing` / `field` 可由调用方预算（批处理便宜）；缺省走按地形 revision 的缓存。
 */
export function isDefendThreat(
  world: { tileMap: TileMap },
  t: Tank,
  firing?: Map<number, CellXY>,
  field?: Int16Array,
): boolean {
  if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) return false
  const tm = world.tileMap
  if (!firing || !field) ensureCache(tm)
  const f = firing ?? cacheFiring
  const p = field ?? cacheField
  const c = cellOfTank(t)
  if (onFiringPosition(c, f)) return true
  const d = p[c.row * GRID + c.col] ?? -1
  if (d >= 0 && d <= DEFEND_ASTAR_RADIUS) return true
  return bricksAhead(tm, t) === 2
}

/** 当前所有满足 DEFEND 判据的敌车（每拍最多建一次图）。 */
export function defendThreats(world: { tileMap: TileMap; allTanks: readonly Tank[] }): Tank[] {
  const { firing, field } = defendTerrainCache(world.tileMap)
  const out: Tank[] = []
  for (let i = 0; i < world.allTanks.length; i++) {
    const t = world.allTanks[i]!
    if (isDefendThreat(world, t, firing, field)) out.push(t)
  }
  return out
}

/**
 * v2 标签的 `threatCase`：敌车是否与任一基地格/活环墙格同行或同列。
 * 不同行同列 ⇒ `'not_aligned'`。保留给探针/语料对照，不再是 DEFEND 判据。
 */
export function threatCase(enemy: CellXY, tm: TileMap): 'aligned' | 'not_aligned' {
  const targets: CellXY[] = [
    { col: BASE_POS.col, row: BASE_POS.row },
    { col: BASE_POS.col + 1, row: BASE_POS.row },
    { col: BASE_POS.col, row: BASE_POS.row + 1 },
    { col: BASE_POS.col + 1, row: BASE_POS.row + 1 },
    ...liveRingTargets(tm),
  ]
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i]!
    if (enemy.row !== t.row && enemy.col !== t.col) continue
    return 'aligned'
  }
  return 'not_aligned'
}

/** `Direction` 仅为与旧导出同型保留。 */
export type DefendDir = Direction
