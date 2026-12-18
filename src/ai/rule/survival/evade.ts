/**
 * survival/evade.ts — 横扫脱离弹道 + 枪口预判（priority 20，gate='force'）。
 * 只读 baseMove（采样动作/预判偏好方向均取 baseMove.dir，不读前层输出）。
 */
import type { Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { isShielded, stepStatus } from '../core/grid'
import { evadeDir, readyMuzzleDir } from '../predict/threat'
import { turnWillCommit } from '../../../utils/turn-gate'
import { TURN_HOLD_TICKS } from '../contracts/tuning'
import { GOAL_HUNT, GOAL_SHOOT } from '../contracts/types'
import { type BaseMove, type MoveProposal, type SurvivalContext, SURVIVAL_REASON } from './proposal'

export function evadeProposal(
  out: MoveProposal,
  world: World,
  player: Tank,
  baseMove: BaseMove,
  ctx: SurvivalContext,
): void {
  const cfg = ctx.config
  if (!cfg.huntEvade) return
  if (isShielded(player)) return
  if (cfg.baseFlatFace > 0) return
  const isShoot = ctx.goalType === GOAL_SHOOT
  if (ctx.goalType !== GOAL_HUNT && !isShoot) return
  const firingCommit = ctx.firing && !ctx.opfireFired
  if (ctx.turnFireDir || ctx.carveCell) return
  if (firingCommit && !isShoot) return
  const canStep = (dir: Direction): boolean =>
    stepStatus(world, player, dir) === 'free' && turnWillCommit(world, player, dir)
  let d = evadeDir(world, player, {
    clearancePx: cfg.huntEvadeClearance,
    minTicks: cfg.huntEvadeMinTicks,
    canStep,
  })
  if (!d && cfg.huntEvadeMuzzle && world.frame >= ctx.state.muzzleEvadeAt) {
    d = readyMuzzleDir(world, player, {
      clearancePx: cfg.huntEvadeClearance,
      readyTicks: cfg.huntEvadeMuzzleReady,
      moveDir: baseMove.dir,
      moveMode: cfg.huntEvadeMuzzleMode,
      minCells: cfg.huntEvadeMuzzleMinDist,
      maxCells: cfg.huntEvadeMuzzleCells,
      canStep,
    })
    if (d) {
      ctx.state.muzzleEvadeAt = world.frame + cfg.huntEvadeMuzzleCd
      out.triggered = true
      out.dir = d
      out.gate = 'force'
      out.holdTicks = cfg.huntEvadeMuzzleHold
      out.replan = false
      out.cancelFire = isShoot
      out.moveSrc = 'dodge'
      out.reasonCode = SURVIVAL_REASON.MUZZLE_EVADE
      return
    }
  }
  if (!d) return
  out.triggered = true
  out.dir = d
  out.gate = 'force'
  out.holdTicks = TURN_HOLD_TICKS
  out.replan = true
  out.cancelFire = isShoot
  out.moveSrc = baseMove.moveSrc === '' ? '' : baseMove.moveSrc
  out.reasonCode = SURVIVAL_REASON.EVADE
}
