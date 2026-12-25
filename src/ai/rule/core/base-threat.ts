/**
 * base-threat.ts — 「这一格能不能直射基地」的单一实现（2026-12-12 从 controller 抽出）。
 *
 * 目的：执行器的基地威胁判据（`maybeBaseFallback` / `baseAheadThreat` / `sideSwitchTarget`）
 * 与纯规则目标识别（`auto-goal.ts`）必须共用同一套几何，避免两套口径漂移。
 *
 * 语义：以 `(col,row)` 为坦克中心格，沿四向看第一条撞到的地形：
 *   · 砖/钢 ⇒ 被挡；
 *   · 基地 ⇒ 可以直射（水/草/冰不挡子弹）。
 */
import { DIR_DX, DIR_DY, type Direction } from '../../../constants'
import { GRID } from '../../../constants'
import type { World } from '../../../game/World'

const DIRS: readonly Direction[] = ['up', 'down', 'left', 'right']

/**
 * 每地图 revision 的按格 memo（纯函数，地形 revision 变化即清空）。
 * 语义/结果与逐次扫描逐位一致；值 0=未知 1=false 2=true。
 */
let _cbTm: World['tileMap'] | null = null
let _cbRev = -1
const _cbMemo = new Uint8Array(GRID * GRID)

export function cellShootsBase(world: World, col: number, row: number): boolean {
  if (col < 0 || col >= GRID || row < 0 || row >= GRID)
    return computeCellShootsBase(world, col, row)
  const tm = world.tileMap
  if (_cbTm !== tm || _cbRev !== tm.revision) {
    _cbTm = tm
    _cbRev = tm.revision
    _cbMemo.fill(0)
  }
  const idx = row * GRID + col
  const v = _cbMemo[idx]!
  if (v !== 0) return v === 2
  const res = computeCellShootsBase(world, col, row)
  _cbMemo[idx] = res ? 2 : 1
  return res
}

function computeCellShootsBase(world: World, col: number, row: number): boolean {
  const grid = world.tileMap.grid
  for (let i = 0; i < DIRS.length; i++) {
    const di = DIRS[i] === 'up' ? 0 : DIRS[i] === 'down' ? 1 : DIRS[i] === 'left' ? 2 : 3
    const dx = DIR_DX[di]!
    const dy = DIR_DY[di]!
    let c = col + dx
    let r = row + dy
    for (let step = 0; step < GRID; step++) {
      if (c < 0 || c >= GRID || r < 0 || r >= GRID) break
      const t = grid[r]![c]!
      if (t === 'base') return true
      if (t === 'brick' || t === 'steel') break
      c += dx
      r += dy
    }
  }
  return false
}
