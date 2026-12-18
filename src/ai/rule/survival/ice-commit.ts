/**
 * survival/ice-commit.ts — 冰面横向提交（priority 30，gate='force'，不改 heldDir/heldTicks）。
 * 跨拍状态 `iceCommitDir/Until` 住在 SurvivalState；只读 baseMove。
 */
import { CELL } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { pixelStepBlocked } from '../core/grid'
import { HUNT_ICE_COMMIT_MIN_VEL, HUNT_ICE_COMMIT_TICKS } from '../contracts/tuning'
import { type BaseMove, type MoveProposal, type SurvivalContext, SURVIVAL_REASON } from './proposal'

function onIce(world: World, player: Tank): boolean {
  return (
    world.tileMap.get(
      Math.floor((player.x + CELL) / CELL),
      Math.floor((player.y + CELL) / CELL),
    ) === 'ice'
  )
}

export function iceCommitProposal(
  out: MoveProposal,
  world: World,
  player: Tank,
  baseMove: BaseMove,
  ctx: SurvivalContext,
): void {
  if (!ctx.config.huntIceCommit || !ctx.baseFallbackActive) {
    ctx.state.iceCommitDir = null
    ctx.state.iceCommitUntil = -1
    return
  }
  const f = world.frame
  const d = ctx.state.iceCommitDir
  if (d) {
    const goal = ctx.stanceCell ?? ctx.goalCell
    const pc = Math.floor(player.x / CELL)
    const pr = Math.floor(player.y / CELL)
    const arrived = goal
      ? d === 'left'
        ? pc - goal.col <= 1
        : d === 'right'
          ? goal.col - pc <= 1
          : d === 'up'
            ? pr - goal.row <= 1
            : goal.row - pr <= 1
      : true
    if (arrived || f >= ctx.state.iceCommitUntil || pixelStepBlocked(world, player, d, 0.5)) {
      ctx.state.iceCommitDir = null
      ctx.state.iceCommitUntil = -1
    } else {
      out.triggered = true
      out.dir = d
      out.gate = 'force'
      out.holdTicks = ctx.state.heldTicks
      out.replan = false
      out.reasonCode = SURVIVAL_REASON.ICE_COMMIT
      return
    }
  }
  const want = baseMove.dir
  if (!want || !onIce(world, player)) return
  const lateral = want === 'left' || want === 'right'
  const perpVel = lateral ? Math.abs(player.vy) : Math.abs(player.vx)
  if (perpVel < HUNT_ICE_COMMIT_MIN_VEL) return
  ctx.state.iceCommitDir = want
  ctx.state.iceCommitUntil = f + HUNT_ICE_COMMIT_TICKS
}
