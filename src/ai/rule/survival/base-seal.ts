/**
 * survival/base-seal.ts — 基地裸奔封路（priority 10，gate='hold'）。
 * 复刻旧 controller.applyBaseSeal，只读 baseMove/world/ctx，不写 controller 字段。
 */
import type { Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { ringBricksLeft } from '../core/seal'
import { acuteSealTarget, sealPlate, sealsLane } from '../core/seal'
import { stepStatus, tankCell } from '../core/grid'
import { turnWillCommit } from '../../../utils/turn-gate'
import { type BaseMove, type MoveProposal, type SurvivalContext, SURVIVAL_REASON } from './proposal'

export function baseSealProposal(
  out: MoveProposal,
  world: World,
  player: Tank,
  _baseMove: BaseMove,
  ctx: SurvivalContext,
): void {
  const cfg = ctx.config
  if (!cfg.baseSeal) return
  if (world.state !== 'playing') return
  if (ctx.fenceActive) return
  if (ctx.turnFireDir) return
  const early = cfg.baseSealRing > 0 && ringBricksLeft(world) <= cfg.baseSealRing
  const enemy = acuteSealTarget(world, cfg.baseSealCells + 4, early, cfg.baseSealNear)
  if (!enemy) return
  if (sealsLane(world, player, enemy)) {
    out.triggered = true
    out.dir = null
    out.gate = 'hold'
    out.holdTicks = 0
    out.replan = false
    out.reasonCode = SURVIVAL_REASON.SEAL_HOLD
    return
  }
  const plate = sealPlate(world, enemy, cfg.baseSealCells, early)
  if (!plate.length) return
  const pc = tankCell(player)
  let target = plate[0]!
  let bestD = Math.abs(target.col - pc.col) + Math.abs(target.row - pc.row)
  for (let i = 1; i < plate.length; i++) {
    const c = plate[i]!
    const d = Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row)
    if (d < bestD) {
      bestD = d
      target = c
    }
  }
  if (cfg.baseSealMaxRun > 0 && bestD > cfg.baseSealMaxRun) return
  if (bestD === 0) {
    // 旧行为：原地不动、不覆盖 moveDir，但计一次 sealHolds。
    out.triggered = false
    out.reasonCode = SURVIVAL_REASON.SEAL_HOLD
    return
  }
  const dc = target.col - pc.col
  const dr = target.row - pc.row
  const cand: Direction[] = []
  if (Math.abs(dr) >= Math.abs(dc)) {
    cand.push(dr > 0 ? 'down' : 'up', dc > 0 ? 'right' : 'left')
  } else {
    cand.push(dc > 0 ? 'right' : 'left', dr > 0 ? 'down' : 'up')
  }
  for (let i = 0; i < cand.length; i++) {
    const dir = cand[i]!
    if (dr === 0 && (dir === 'up' || dir === 'down')) continue
    if (dc === 0 && (dir === 'left' || dir === 'right')) continue
    if (stepStatus(world, player, dir) !== 'free') continue
    if (!turnWillCommit(world, player, dir)) continue
    out.triggered = true
    out.dir = dir
    out.gate = 'hold'
    out.replan = true
    out.reasonCode = SURVIVAL_REASON.SEAL_STEP
    return
  }
}
