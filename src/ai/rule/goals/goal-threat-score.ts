/**
 * goal-threat-score.ts — 主威胁打分（从 `auto-goal.ts` 拆出，2026-12-12）。
 *
 * v8：**离基地距离**为主（人类口径：先打压过来的车），叠三个强信号：
 * `lane='base'`（裸奔）/ 当前直射基地 / 已进入 8 格；贴身（≤3 格）的车再降一档。
 * 分越小越优先。纯函数、只读。
 */
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { cellShootsBase } from '../core/base-threat'
import { bottomRowLaneThreat } from './defend-threat'
import { dBaseOf } from '../core/goal-geom'
import { centerCell } from '../core/grid'
import { laneAhead } from '../core/seal'

export function threatScore(world: World, t: Tank, player: Tank | null, closeBonus = 6): number {
  const c = centerCell(t)
  const dBase = dBaseOf(t)
  let score = dBase
  const lane = laneAhead(world, t)
  if (lane === 'base') score -= 8
  else if (lane === 'ring') score -= 3
  if (cellShootsBase(world, c.col, c.row)) score -= 6
  // 底行贴家横向威胁优先（人类口径）：只对离基地 ≤9 格的底行车道车加权，避免为远处底行车抽走守位。
  if (dBase <= 9 && bottomRowLaneThreat(world.tileMap, t, world.frame)) score -= 4
  if (dBase <= 8) score -= 6
  if (player) {
    const pc = centerCell(player)
    if (closeBonus > 0 && Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row) <= 3) {
      score -= closeBonus
    }
  }
  if (t.hp <= 150) score -= 2
  return score
}
