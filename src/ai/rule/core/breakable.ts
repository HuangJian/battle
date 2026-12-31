/**
 * breakable.ts — 玩家可拆地形的统一口径（s36 规则 2026-12-22；2026-12-23 字面口径收紧）。
 *
 *   · 可拆钢：`player.bulletPower >= 2`（引擎 `bulletHitsTerrain` 的 `bullet.power >= 2`）
 *     时，钢与砖同等对待（可寻路穿越、可凿开、`shootClassAt` 归 `carve`）；
 *   · 保护钢（用户口径，字面定义，不做任何连通性扩张）：
 *       - 边路 = 地图东西两侧的纵向路：西侧 cols 0..1，东侧 cols 24..25；
 *       - 中路 = 基地两列 cols 12..13；
 *       - 最南端 = 该纵向路从南（row 25）向北扫，第一行遇到的 steel 格；仅保护这一行的
 *         steel 格（同块上方格、对角相邻钢块都不并入）；
 *   · 保护砖：中路无钢图（基地两列 12/13 从顶到基地行之前无钢）时，中路（基地两列）
 *     下半区（row ≥ 13）的砖墙不可拆。
 *
 * 纯查询、只读 World、零 RNG；热路径只做边界/行扫描。
 */
import { BASE_POS, GRID } from '../../../constants'
import type { World } from '../../../game/World'
import type { TileMap } from '../../../game/TileMap'
import type { Tank } from '../../../types'
import type { Cell } from '../../../utils/grid-search'
import { TileValueMemo } from './memo'

/** 三条纵向路（各两格宽，即一辆坦克的宽度）：西边路 / 中路（基地列）/ 东边路。 */
const SIDE_LANE_W = 2
const LANES: readonly (readonly [number, number])[] = [
  [0, SIDE_LANE_W - 1],
  [BASE_POS.col, BASE_POS.col + 1],
  [GRID - SIDE_LANE_W, GRID - 1],
]
/** 中路（基地两列）下半区起始格行（0..25 的下半区 = rows 13..25）。 */
const LOWER_HALF_TILE_ROW = Math.ceil(GRID / 2)

/** 玩家当前是否能击碎钢铁（与引擎 `bullet.power >= 2` 同口径）。 */
export function canBreakSteel(player: Tank | null | undefined): boolean {
  return !!player && (player.bulletPower ?? 0) >= 2
}

/** 列属于哪条纵向路的下标（不属于任何一条 = -1）。 */
function laneIdxOf(col: number): number {
  if (col >= LANES[0]![0] && col <= LANES[0]![1]) return 0
  if (col >= LANES[1]![0] && col <= LANES[1]![1]) return 1
  if (col >= LANES[2]![0] && col <= LANES[2]![1]) return 2
  return -1
}

/**
 * 某条纵向路最南端 steel 行（无 steel = -1）。从底行向北扫，第一行含 steel 即停。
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

/** 按 tileMap 身份 + revision 缓存的受保护地形摘要（P10 性能：免每次查询整列扫描）。 */
interface BreakTerrainInfo {
  midClear: boolean
  southSteel: readonly number[]
}
function buildBreakTerrain(tm: TileMap): BreakTerrainInfo {
  const grid = tm.grid
  const southSteel: number[] = []
  for (const [c0, c1] of LANES) southSteel.push(southernmostSteelRow(grid, c0, c1))
  let midClear = true
  const c0 = BASE_POS.col
  const c1 = BASE_POS.col + 1
  for (let r = 0; r < BASE_POS.row; r++) {
    const row = grid[r]!
    if (row[c0] === 'steel' || row[c1] === 'steel') {
      midClear = false
      break
    }
  }
  return { midClear, southSteel }
}
const _breakTerrainMemo = new TileValueMemo<BreakTerrainInfo>()
function breakTerrain(world: World): BreakTerrainInfo {
  return _breakTerrainMemo.get(world.tileMap, buildBreakTerrain)
}

/** 钢格是否属于「边路/中路最南端第一行」受保护钢格（不做连通性扩张）。 */
export function isProtectedSteelCell(world: World, col: number, row: number): boolean {
  if (col < 0 || col >= GRID || row < 0 || row >= GRID) return false
  const li = laneIdxOf(col)
  if (li < 0) return false
  const grid = world.tileMap.grid
  if (grid[row]![col] !== 'steel') return false
  return row === breakTerrain(world).southSteel[li]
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
  return breakTerrain(world).midClear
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
 * 一次扫描：三条纵向路各取最南第一行 steel；中路无钢图再收下半区砖墙。
 * 未获得穿钢能力时无需保护（钢本就硬阻断），直接返回。
 */
export function appendProtectedBreakCells(
  world: World,
  player: Tank | null | undefined,
  out: Cell[],
): void {
  if (!canBreakSteel(player)) return
  const grid = world.tileMap.grid
  const info = breakTerrain(world)
  // 规则 2：边路/中路最南端第一行 steel。
  for (let li = 0; li < LANES.length; li++) {
    const maxRow = info.southSteel[li]!
    if (maxRow < 0) continue
    const [c0, c1] = LANES[li]!
    const row = grid[maxRow]!
    for (let c = c0; c <= c1; c++) {
      if (row[c] === 'steel') out.push({ col: c, row: maxRow })
    }
  }
  // 规则 3：中路无钢图的中路下半区砖墙。
  if (info.midClear) {
    for (let r = LOWER_HALF_TILE_ROW; r < GRID; r++) {
      const row = grid[r]!
      for (let c = BASE_POS.col; c <= BASE_POS.col + 1; c++) {
        if (row[c] === 'brick') out.push({ col: c, row: r })
      }
    }
  }
}
