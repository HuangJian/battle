/**
 * goal-geom.ts — Rule AI 目标层共用的几何基元（从 `auto-goal.ts` 拆出，2026-12-12）。
 *
 * 只放**多处复用**的东西：基地距离、朝北长射界、从某一格能否打中某辆车、四向顺序。
 * 纯函数、只读 `World`、零 RNG——上层目标与狙击位选择共用同一套口径，避免两份几何漂移。
 */
import { BASE_POS, CELL, type Direction } from '../../../constants'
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

/** 从 (col,row) 往北打到地图最北端是否无遮挡（砖/钢/基地挡；水不挡弹）。 */
export function northLaneClear(world: World, col: number, row: number): boolean {
  for (let r = row - 1; r >= 0; r--) {
    const tile = world.tileMap.grid[r]![col]
    if (tile === 'brick' || tile === 'steel' || tile === 'base') return false
  }
  return true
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
