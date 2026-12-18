/**
 * survival/evade.ts — 横扫脱离弹道 + 枪口预判（priority 20，gate='force'）。
 * 只读 baseMove（采样动作/预判偏好方向均取 baseMove.dir，不读前层输出）。
 */
import type { Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { DIR_VECTORS } from '../../../utils/direction'
import { isShielded, stepStatus, tankCell } from '../grid'
import { evadeDir, readyMuzzleDir } from '../threat'
import { turnWillCommit } from '../../../utils/turn-gate'
import { TURN_HOLD_TICKS } from '../tuning'
import { GOAL_HUNT, GOAL_SHOOT } from '../types'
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
  const lowHp = cfg.huntEvadeLowHp && player.hp <= player.maxHp * 0.5
  const firingCommit = ctx.firing && !ctx.opfireFired
  if (!lowHp && (ctx.turnFireDir || ctx.carveCell)) return
  if (!lowHp && firingCommit && !isShoot) return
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
      score: cfg.huntEvadeMuzzleToward
        ? (dir: Direction): number => {
            const g = ctx.goalCell
            if (!g) return 0
            const c = tankCell(player)
            const v = DIR_VECTORS[dir]
            return -(Math.abs(c.col + v.dx - g.col) + Math.abs(c.row + v.dy - g.row))
          }
        : undefined,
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
