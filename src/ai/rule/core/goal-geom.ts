/**
 * goal-geom.ts — Rule AI 目标层共用的几何基元（从 `auto-goal.ts` 拆出，2026-12-12）。
 *
 * 只放**多处复用**的东西：基地距离、朝北长射界、从某一格能否打中某辆车、四向顺序。
 * 纯函数、只读 `World`、零 RNG——上层目标与狙击位选择共用同一套口径，避免两份几何漂移。
 */
import { BASE_POS, CELL, GRID, type Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { predictHitTickAt } from './shot-model'
import { centerCell } from './grid'

/** SHOOT 四向（顺序不影响结果：取最早命中拍）。 */
export const SHOOT_DIRS: readonly Direction[] = ['up', 'down', 'left', 'right']

/** 中心格曼哈顿距离。 */
export function dBaseOf(t: Tank): number {
  const c = centerCell(t)
  return Math.abs(c.col - BASE_POS.col) + Math.abs(c.row - BASE_POS.row)
}

/**
 * 朝北 6px 火线带（坦克左上角在 `(col,row)`，炮口 `x+13..x+19` 横跨 col 与 col+1）
 * 一路打到顶行 `row 0` 的遮挡状态：
 *   · `steel` = 钢/基地永久挡死；
 *   · `brick` = 只有砖（可凿开，代价较低）；
 *   · `clear` = 无遮挡到顶。
 * 注意必须检查 col 与 col+1 两列：旧 `northLaneClear` 只看 col 单列，会把
 * 「弹带 3px 压在相邻列钢墙上」的假射界当成通路（g23 龟缩格 (13,13) 的根因）。
 */
export type NorthLaneKind = 'clear' | 'brick' | 'steel'

export function northLaneKind(world: World, col: number, row: number): NorthLaneKind {
  const grid = world.tileMap.grid
  const c1 = Math.min(GRID - 1, col + 1)
  let brick = false
  for (let r = row - 1; r >= 0; r--) {
    const g = grid[r]!
    const t0 = g[col]
    const t1 = g[c1]
    if (t0 === 'steel' || t0 === 'base' || t1 === 'steel' || t1 === 'base') return 'steel'
    if (t0 === 'brick' || t1 === 'brick') brick = true
  }
  return brick ? 'brick' : 'clear'
}

/** 从 (col,row) 往北打到地图最北端是否无遮挡（6px 弹带两列；砖/钢/基地挡，水不挡弹）。 */
export function northLaneClear(world: World, col: number, row: number): boolean {
  return northLaneKind(world, col, row) === 'clear'
}

/** 从格中心能否打到这辆敌车（当面判定，不靠提前量）。 */
export function cellCanHit(world: World, player: Tank, col: number, row: number, t: Tank): boolean {
  for (let k = 0; k < SHOOT_DIRS.length; k++) {
    if (
      predictHitTickAt(
        world,
        col * CELL,
        row * CELL,
        player.w,
        player.h,
        player.bulletSpeed,
        t,
        SHOOT_DIRS[k]!,
        true,
      ) >= 0
    ) {
      return true
    }
  }
  return false
}
