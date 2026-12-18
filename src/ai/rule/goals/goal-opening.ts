/**
 * goal-opening.ts — 开局哨位（从 `auto-goal.ts` 拆出，2026-12-12）。
 *
 * `opening` 臂（缺省关）：场上没有活敌（首车还在出生保护 / 全部清完等刷新）时给一条 `NAVIGATE`
 * 到「中场上方的哨位」，而不是空目标集（执行器原地 HOLD）。
 *
 * 依据（`tools/sim/human-replay` 的人类开局读数，x185 前 40 局）：人类每局都立刻北上——
 * t=360 平均 (col 7.4, row 16.4)、t=720 (7.2, 15.9)，即 `dBase≈13` 的基地带；
 * 首车活体出现在 t≈60 拍、首次击杀 p50 = 625 拍。哨位 = 基地带（`dBase` 9–17）+ 朝北有长射界
 * + BFS 可达，按「|dBase−13| → 步数 → 同列」排序。整局面板实测中性/负 ⇒ 缺省关。
 */
import { BASE_POS } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { isPassable } from '../../../utils/grid-search'
import { walkDistField } from '../core/distance-field'
import { northLaneClear } from '../core/goal-geom'
import { centerCell, tankCell } from '../core/grid'

/** 开局哨位的基地带与可达上限（人类开局读数：dBase p50 13、走 12–13 格）。 */
const OPEN_DBASE_MIN = 9
const OPEN_DBASE_MAX = 17
const OPEN_DBASE_TARGET = 13
const OPEN_WALK_CAP = 18

/**
 * 开局哨位：基地带（`dBase` 9–17）内、BFS 可达、朝北有一条打到地图最北端的通路（敌人从北边下来）
 * 的格子。排序 = |dBase−13| → 步数 → 同列（人类开局基本是「正上方走上去」）。
 * 找不到 ⇒ -1（调用方退回空目标集）。只读、零 RNG。
 */
export function pickOpeningCell(world: World, player: Tank): number {
  const pc = centerCell(player)
  const walk = walkDistField(world.tileMap, tankCell(player), OPEN_WALK_CAP)
  let best = -1
  let bestBaseGap = Infinity
  let bestSteps = Infinity
  let bestColGap = Infinity
  for (let row = 2; row <= 22; row++) {
    if (row > pc.row - 3) continue
    for (let col = 1; col <= 23; col++) {
      const dBaseCell = Math.abs(col - BASE_POS.col) + Math.abs(row - BASE_POS.row)
      if (dBaseCell < OPEN_DBASE_MIN || dBaseCell > OPEN_DBASE_MAX) continue
      const steps = walk[row * 25 + col]!
      if (steps < 0) continue
      if (!isPassable(world.tileMap, col, row, false)) continue
      if (!northLaneClear(world, col, row)) continue
      const baseGap = Math.abs(dBaseCell - OPEN_DBASE_TARGET)
      const colGap = Math.abs(col - pc.col)
      const better =
        baseGap !== bestBaseGap
          ? baseGap < bestBaseGap
          : steps !== bestSteps
            ? steps < bestSteps
            : colGap < bestColGap
      if (!better) continue
      bestBaseGap = baseGap
      bestSteps = steps
      bestColGap = colGap
      best = row * 25 + col
    }
  }
  return best
}
