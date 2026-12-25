// ================================================================
// grid-search.ts — offline grid connectivity helpers.
//
// Split out of utils/pathfind.ts (plan/refactor.agy.md §2.7): these are
// generic utilities consumed by tools/ (level generator, evaluator) and
// tests. The AI A* engine lives in ai/god/pathfind.ts; utils/pathfind.ts
// re-exports both halves for compatibility.
// ================================================================
import { CELL, GRID } from '../constants'
import { DIR_DX, DIR_DY } from './direction'
import type { TileMap } from '../game/TileMap'

export interface Cell {
  col: number
  row: number
}

/** Optional traversal constraints. */

// ---- internal helpers -------------------------------------------------------

/**
 * String key for a grid cell, used by the **offline** helpers
 * (`isReachable`, `floodFill`) whose returned `Set<string>` is part of a
 * stable external contract (tests + level generator + evaluator). The hot
 * `findPath` uses its own integer key (see `cellKey`) to avoid string
 * allocation in its inner loop.
 */
function key(col: number, row: number): string {
  return `${col},${row}`
}

/**
 * Can a 2×2-block tank occupy the position whose top-left sub-block is
 * (col, row)? Checks all four sub-blocks for blocking terrain.
 *
 * `breakBrick`: when true, brick is treated as passable (the player can fire
 * to destroy it). Steel, water, and base always block.
 *
 * Inlined `tileMap.get` + `TileMap.blocksTank` (perf): isPassable is called
 * 4× per A* node expansion in findPath, which is called every God-AI replan
 * interval. Direct grid[row][col] access skips two method calls per cell.
 * Bounds check mirrors `TileMap.get`'s 'steel' fallback for OOB cells.
 */
/** Exported for the A* engine (ai/god/pathfind.ts) which shares the check. */
let _pmTm: TileMap | null = null
let _pmRev = -1
const _pmMask = new Uint8Array(GRID * GRID)
const _tileBlocked = new Uint8Array(GRID * GRID)
function refreshTankMaps(tileMap: TileMap): void {
  const grid = tileMap.grid
  for (let r = 0; r < GRID; r++) {
    for (let c = 0; c < GRID; c++) {
      const a = grid[r]![c]!
      _tileBlocked[r * GRID + c] =
        a === 'brick' || a === 'steel' || a === 'base' || a === 'water' ? 1 : 0
    }
  }
  for (let r = 0; r < GRID; r++) {
    for (let c = 0; c < GRID; c++) {
      if (c + 1 >= GRID || r + 1 >= GRID) {
        _pmMask[r * GRID + c] = 0
        continue
      }
      _pmMask[r * GRID + c] =
        _tileBlocked[r * GRID + c] === 0 &&
        _tileBlocked[r * GRID + c + 1] === 0 &&
        _tileBlocked[(r + 1) * GRID + c] === 0 &&
        _tileBlocked[(r + 1) * GRID + c + 1] === 0
          ? 1
          : 0
    }
  }
  _pmTm = tileMap
  _pmRev = tileMap.revision
}
/** 严格 2×2 足迹通行表（brick/steel/water/base 全挡）按 tileMap.revision 缓存；1=可站。 */
export function tankPassableMask(tileMap: TileMap): Uint8Array {
  if (_pmTm === tileMap && _pmRev === tileMap.revision) return _pmMask
  refreshTankMaps(tileMap)
  return _pmMask
}
const _shotMask = new Uint8Array(GRID * GRID)
let _shotTm: TileMap | null = null
let _shotRev = -1
/**
 * 弹丸地形阻挡表（按 tileMap.revision 缓存）：0 通行（空/水/冰/草），1 砖，2 钢，3 基地。
 * 供 shot-model 弹道扫描替代逐格字符串比较（值与 `blockBullet` 口径一致）。
 */
export function shotTerrainMask(tileMap: TileMap): Uint8Array {
  if (_shotTm === tileMap && _shotRev === tileMap.revision) return _shotMask
  const grid = tileMap.grid
  for (let r = 0; r < GRID; r++) {
    const grow = grid[r]!
    const base = r * GRID
    for (let c = 0; c < GRID; c++) {
      const t = grow[c]!
      _shotMask[base + c] = t === 'brick' ? 1 : t === 'steel' ? 2 : t === 'base' ? 3 : 0
    }
  }
  _shotTm = tileMap
  _shotRev = tileMap.revision
  return _shotMask
}

/** 单格阻挡表（brick/steel/water/base=1）按 tileMap.revision 缓存。 */
export function tankBlockedTileMask(tileMap: TileMap): Uint8Array {
  if (_pmTm === tileMap && _pmRev === tileMap.revision) return _tileBlocked
  refreshTankMaps(tileMap)
  return _tileBlocked
}

export function isPassable(
  tileMap: TileMap,
  col: number,
  row: number,
  ignoreWater: boolean,
  breakBrick = false,
  breakSteel = false,
): boolean {
  // A 2×2 tank needs cols [col, col+1] and rows [row, row+1] inside the grid.
  if (col < 0 || col + 1 >= GRID || row < 0 || row + 1 >= GRID) return false
  if (!breakBrick && !ignoreWater) return tankPassableMask(tileMap)[row * GRID + col] === 1
  const grid = tileMap.grid
  for (let dr = 0; dr <= 1; dr++) {
    const r = row + dr
    const grow = grid[r]
    for (let dc = 0; dc <= 1; dc++) {
      const type = grow[col + dc]
      // Inlined TileMap.blocksTank: brick|steel|water|base block tanks.
      if (type === 'brick') {
        if (breakBrick) continue
        return false
      }
      if (type === 'steel') {
        if (breakBrick && breakSteel) continue
        return false
      }
      if (type === 'base') return false
      if (type === 'water') {
        if (ignoreWater) continue
        return false
      }
    }
  }
  return true
}

const STEP_DX = DIR_DX
const STEP_DY = DIR_DY

export function isReachable(tileMap: TileMap, from: Cell, to: Cell): boolean {
  if (!isPassable(tileMap, from.col, from.row, false)) return false
  if (!isPassable(tileMap, to.col, to.row, false)) return false
  if (from.col === to.col && from.row === to.row) return true

  const visited = new Set<string>()
  const queue: Cell[] = [{ ...from }]
  visited.add(key(from.col, from.row))

  while (queue.length > 0) {
    const cur = queue.shift()!
    for (let s = 0; s < 4; s++) {
      const nc = cur.col + STEP_DX[s]
      const nr = cur.row + STEP_DY[s]
      const nk = key(nc, nr)
      if (visited.has(nk)) continue
      if (!isPassable(tileMap, nc, nr, false)) continue
      if (nc === to.col && nr === to.row) return true
      visited.add(nk)
      queue.push({ col: nc, row: nr })
    }
  }
  return false
}

/**
 * Flood-fill: returns the set of all cells reachable from `from` (as
 * `"col,row"` strings). Used by the level generator to verify map connectivity
 * — every spawn point and the base should be in the same connected component.
 */
export function floodFill(tileMap: TileMap, from: Cell): Set<string> {
  const reachable = new Set<string>()
  if (!isPassable(tileMap, from.col, from.row, false)) return reachable

  const queue: Cell[] = [{ ...from }]
  reachable.add(key(from.col, from.row))

  while (queue.length > 0) {
    const cur = queue.shift()!
    for (let s = 0; s < 4; s++) {
      const nc = cur.col + STEP_DX[s]
      const nr = cur.row + STEP_DY[s]
      const nk = key(nc, nr)
      if (reachable.has(nk)) continue
      if (!isPassable(tileMap, nc, nr, false)) continue
      reachable.add(nk)
      queue.push({ col: nc, row: nr })
    }
  }
  return reachable
}

// ---- pure utility ------------------------------------------------------------

/**
 * Convert a pixel position to a grid cell (top-left sub-block of the 2×2
 * tank footprint). Convenience for callers working in pixel space.
 */
export function pxToCell(x: number, y: number): Cell {
  return { col: Math.floor(x / CELL), row: Math.floor(y / CELL) }
}
