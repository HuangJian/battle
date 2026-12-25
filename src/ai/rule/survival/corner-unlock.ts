/**
 * survival/corner-unlock.ts — 边角互卡：独立提案 `corner-overlap`（priority 50） +
 * 仲裁后物理安全门 `cornerAwayDir`（opp 用临时赢家方向，D3 A）。
 */
import type { Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { DIR_VECTORS } from '../../../utils/direction'
import { turnWillCommit } from '../../../utils/turn-gate'
import {
  pixelStepBlocked,
  snappedOverlapTank,
  snappedStepOverlapTank,
  overlappingTank,
} from '../core/grid'
import { AIM_DIRS, OPPOSITE, TURN_HOLD_TICKS } from '../contracts/tuning'
import { type BaseMove, type MoveProposal, type SurvivalContext, SURVIVAL_REASON } from './proposal'

/** 边角脱离方向（旧 controller.cornerAwayDir；oppDir 为参考方向，物理门传临时赢家）。 */
export function cornerAwayDir(
  world: World,
  player: Tank,
  hazard: Tank,
  alreadyOverlapping: boolean,
  oppDir: Direction | null,
): Direction | null {
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const ax = pcx - (hazard.x + hazard.w / 2)
  const ay = pcy - (hazard.y + hazard.h / 2)
  const step = Math.max(0.5, player.speed)
  const opp = oppDir ? OPPOSITE[oppDir] : null
  let best: Direction | null = null
  let bestScore = -Infinity
  for (const dir of AIM_DIRS) {
    if (!turnWillCommit(world, player, dir)) continue
    if (pixelStepBlocked(world, player, dir, step)) continue
    if (!alreadyOverlapping) {
      if (snappedOverlapTank(world, player, dir)) continue
      if (snappedStepOverlapTank(world, player, dir, step)) continue
    }
    const v = DIR_VECTORS[dir]
    const away = v.dx * ax + v.dy * ay
    if (!(away > 0)) continue
    const score = (dir === opp ? 1_000_000 : 0) + away
    if (score > bestScore) {
      bestScore = score
      best = dir
    }
  }
  return best
}

export function cornerOverlapProposal(
  out: MoveProposal,
  world: World,
  player: Tank,
  baseMove: BaseMove,
  _ctx: SurvivalContext,
): void {
  const overlap = overlappingTank(world, player)
  if (!overlap) return
  const away = cornerAwayDir(world, player, overlap, true, baseMove.dir)
  if (!away) return
  out.triggered = true
  out.dir = away
  out.gate = 'force'
  out.holdTicks = TURN_HOLD_TICKS
  out.replan = true
  out.moveSrc = 'force'
  out.reasonCode = SURVIVAL_REASON.CORNER_OVERLAP
}
