/**
 * breakable.ts — 玩家可拆地形的统一口径（s36 规则 2026-12-22）。
 *
 *   · 可拆钢：`player.bulletPower >= 2`（引擎 `bulletHitsTerrain` 的 `bullet.power >= 2`）
 *     时，钢与砖同等对待（可寻路穿越、可凿开、`shootClassAt` 归 `carve`）；
 *   · 保护钢（用户口径）：中路（基地所在中段 cols 8..17）与左右两侧边路（cols 0..7 / 18..25）
 *     中「最南边的钢铁」不可拆——取每条车道 steel 的最大行，保护与之 4 连通的所有 steel 格
 *     （最南钢块/竖柱整体受保护，避免拆掉南端一角仍能从上方横穿）；
 *   · 保护砖：中路无钢图（基地两列 12/13 从顶到基地行之前无钢）时，中路（基地两列）
 *     下半区（row ≥ 13）的砖墙不可拆。
 *
 * 纯查询、只读 World、零 RNG；热路径只做边界/行扫描，连通性用模块级 scratch（同步、非重入）。
 */
import { BASE_POS, GRID } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import type { Cell } from '../../../utils/grid-search'

/** 三条纵向车道（与 13×13 瓦片边界对齐：左 4 瓦片 / 中 5 瓦片 / 右 4 瓦片）。 */
const LANE_LEFT_MAX_COL = 7
const LANE_MID_MAX_COL = 17
/** 中路（基地两列）下半区起始格行（0..25 的下半区 = rows 13..25）。 */
export const LOWER_HALF_TILE_ROW = Math.ceil(GRID / 2)

const SCRATCH_N = GRID * GRID
const _seen = new Int32Array(SCRATCH_N)
const _stack = new Int32Array(SCRATCH_N)
let _gen = 0

function nextGen(): number {
  _gen += 1
  if (_gen >= 0x7fffffff) {
    _seen.fill(0)
    _gen = 1
  }
  return _gen
}

/** 玩家当前是否能击碎钢铁（与引擎 `bullet.power >= 2` 同口径）。 */
export function canBreakSteel(player: Tank | null | undefined): boolean {
  return !!player && (player.bulletPower ?? 0) >= 2
}

function laneOf(col: number): readonly [number, number] {
  if (col <= LANE_LEFT_MAX_COL) return [0, LANE_LEFT_MAX_COL]
  if (col <= LANE_MID_MAX_COL) return [LANE_LEFT_MAX_COL + 1, LANE_MID_MAX_COL]
  return [LANE_MID_MAX_COL + 1, GRID - 1]
}

/**
 * 某条车道内最南边 steel 行（无 steel = -1）。从底行向上扫，通常很快命中。
 */
function southernmostSteelRow(
  grid: readonly (readonly string[])[],
  c0: number,
  c1: number,
): number {
  for (let r = GRID - 1; r >= 0; r--) {
    const row = grid[r]!
    for (let c = c0; c <= c1; c++) {
      if (row[c] === 'steel') return r
    }
  }
  return -1
}

/** 从 (col,row) 出发在车道内 4 连通 steel，是否能到达 `targetRow` 上的 steel 格。 */
function steelComponentTouchesRow(
  grid: readonly (readonly string[])[],
  col: number,
  row: number,
  c0: number,
  c1: number,
  targetRow: number,
): boolean {
  const gen = nextGen()
  const start = row * GRID + col
  let sp = 0
  _stack[sp++] = start
  _seen[start] = gen
  while (sp > 0) {
    const idx = _stack[--sp]!
    const r = (idx / GRID) | 0
    const c = idx - r * GRID
    if (r === targetRow) return true
    // 四邻 steel（限制在车道列范围内）
    if (c > c0) {
      const ni = idx - 1
      if (_seen[ni] !== gen && grid[r]![c - 1] === 'steel') {
        _seen[ni] = gen
        _stack[sp++] = ni
      }
    }
    if (c < c1) {
      const ni = idx + 1
      if (_seen[ni] !== gen && grid[r]![c + 1] === 'steel') {
        _seen[ni] = gen
        _stack[sp++] = ni
      }
    }
    if (r > 0) {
      const ni = idx - GRID
      if (_seen[ni] !== gen && grid[r - 1]![c] === 'steel') {
        _seen[ni] = gen
        _stack[sp++] = ni
      }
    }
    if (r < GRID - 1) {
      const ni = idx + GRID
      if (_seen[ni] !== gen && grid[r + 1]![c] === 'steel') {
        _seen[ni] = gen
        _stack[sp++] = ni
      }
    }
  }
  return false
}

/** 钢格是否属于「中路/两侧边路最南边钢铁」受保护组件。 */
export function isProtectedSteelCell(world: World, col: number, row: number): boolean {
  if (col < 0 || col >= GRID || row < 0 || row >= GRID) return false
  const grid = world.tileMap.grid
  if (grid[row]![col] !== 'steel') return false
  const [c0, c1] = laneOf(col)
  const maxRow = southernmostSteelRow(grid, c0, c1)
  if (maxRow < 0) return false
  if (row === maxRow) return true
  if (row > maxRow) return false
  return steelComponentTouchesRow(grid, col, row, c0, c1, maxRow)
}

/** 中路无钢：基地两列（12/13）从顶到基地行之前完全没有钢（与 `goals/mid-lane.ts` 同口径）。 */
export function midLaneNoSteel(world: World): boolean {
  const grid = world.tileMap.grid
  const c0 = BASE_POS.col
  const c1 = BASE_POS.col + 1
  for (let r = 0; r < BASE_POS.row; r++) {
    const row = grid[r]!
    if (row[c0] === 'steel' || row[c1] === 'steel') return false
  }
  return true
}

/**
 * 中路无钢图：中路（基地两列）下半区砖墙受保护，不可拆。
 * 例外条款属于「可拆钢」模式（`canBreakSteel(player)`）下的保护；未获得穿钢能力时
 * 保持原砖墙行为，不改变既有地图路线。
 */
export function isProtectedBrickCell(
  world: World,
  col: number,
  row: number,
  player?: Tank | null,
): boolean {
  const self = player !== undefined ? player : world.player
  if (!canBreakSteel(self)) return false
  if (row < LOWER_HALF_TILE_ROW || row >= GRID) return false
  if (col < BASE_POS.col || col > BASE_POS.col + 1) return false
  if (world.tileMap.grid[row]![col] !== 'brick') return false
  return midLaneNoSteel(world)
}

/** 该格是否是受保护（不可拆）的钢/砖。 */
export function isProtectedBreakCell(
  world: World,
  col: number,
  row: number,
  player?: Tank | null,
): boolean {
  if (col < 0 || col >= GRID || row < 0 || row >= GRID) return false
  const tile = world.tileMap.grid[row]![col]
  if (tile === 'steel') return isProtectedSteelCell(world, col, row)
  if (tile === 'brick') return isProtectedBrickCell(world, col, row, player)
  return false
}

/** 该格是否可被该玩家凿开（普通砖；或可拆钢且非保护钢）。 */
export function isCarveableCell(
  world: World,
  player: Tank | null | undefined,
  col: number,
  row: number,
): boolean {
  if (col < 0 || col >= GRID || row < 0 || row >= GRID) return false
  const tile = world.tileMap.grid[row]![col]
  if (tile === 'brick') return !isProtectedBrickCell(world, col, row, player)
  if (tile === 'steel') {
    return canBreakSteel(player) && !isProtectedSteelCell(world, col, row)
  }
  return false
}

/**
 * 收集所有受保护（不可拆）的钢/砖格到 `out`（供 A* 的 `hardBlockedCells` 用）。
 * 一次扫描 + 每车道一次连通 BFS；路径规划每调用一次，不在逐拍热路径重复。
 * 未获得穿钢能力时无需保护（钢本就硬阻断），直接返回。
 */
export function appendProtectedBreakCells(
  world: World,
  player: Tank | null | undefined,
  out: Cell[],
): void {
  if (!canBreakSteel(player)) return
  const grid = world.tileMap.grid
  // 规则 2：三条车道最南 steel 组件。
  for (let lane = 0; lane < 3; lane++) {
    const [c0, c1] =
      lane === 0
        ? [0, LANE_LEFT_MAX_COL]
        : lane === 1
          ? [LANE_LEFT_MAX_COL + 1, LANE_MID_MAX_COL]
          : [LANE_MID_MAX_COL + 1, GRID - 1]
    const maxRow = southernmostSteelRow(grid, c0, c1)
    if (maxRow < 0) continue
    const gen = nextGen()
    let sp = 0
    for (let c = c0; c <= c1; c++) {
      if (grid[maxRow]![c] !== 'steel') continue
      const idx = maxRow * GRID + c
      _seen[idx] = gen
      _stack[sp++] = idx
      out.push({ col: c, row: maxRow })
    }
    while (sp > 0) {
      const idx = _stack[--sp]!
      const r = (idx / GRID) | 0
      const c = idx - r * GRID
      if (c > c0) {
        const ni = idx - 1
        if (_seen[ni] !== gen && grid[r]![c - 1] === 'steel') {
          _seen[ni] = gen
          _stack[sp++] = ni
          out.push({ col: c - 1, row: r })
        }
      }
      if (c < c1) {
        const ni = idx + 1
        if (_seen[ni] !== gen && grid[r]![c + 1] === 'steel') {
          _seen[ni] = gen
          _stack[sp++] = ni
          out.push({ col: c + 1, row: r })
        }
      }
      if (r > 0) {
        const ni = idx - GRID
        if (_seen[ni] !== gen && grid[r - 1]![c] === 'steel') {
          _seen[ni] = gen
          _stack[sp++] = ni
          out.push({ col: c, row: r - 1 })
        }
      }
      if (r < GRID - 1) {
        const ni = idx + GRID
        if (_seen[ni] !== gen && grid[r + 1]![c] === 'steel') {
          _seen[ni] = gen
          _stack[sp++] = ni
          out.push({ col: c, row: r + 1 })
        }
      }
    }
  }
  // 规则 3：中路无钢图的中路下半区砖墙。
  if (midLaneNoSteel(world)) {
    for (let r = LOWER_HALF_TILE_ROW; r < GRID; r++) {
      const row = grid[r]!
      for (let c = BASE_POS.col; c <= BASE_POS.col + 1; c++) {
        if (row[c] === 'brick') out.push({ col: c, row: r })
      }
    }
  }
}
