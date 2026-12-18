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
import { DIR_VECTORS, GRID } from '../../../constants'
import type { World } from '../../../game/World'

const DIRS = ['up', 'down', 'left', 'right'] as const

export function cellShootsBase(world: World, col: number, row: number): boolean {
  const grid = world.tileMap.grid
  for (let i = 0; i < DIRS.length; i++) {
    const v = DIR_VECTORS[DIRS[i]!]
    let c = col + v.dx
    let r = row + v.dy
    for (let step = 0; step < GRID; step++) {
      if (c < 0 || c >= GRID || r < 0 || r >= GRID) break
      const t = grid[r]![c]!
      if (t === 'base') return true
      if (t === 'brick' || t === 'steel') break
      c += v.dx
      r += v.dy
    }
  }
  return false
}
