/**
 * survival/dodge-proposal.ts — 包装 `dodge-l0.ts` 为独立提案（priority 40，gate='force'）。
 * dodge-l0 原位不动、白名单不变；采样动作取 baseMove.dir（不读前层输出）。
 */
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { turnWillCommit } from '../../../utils/turn-gate'
import { isShielded } from '../core/grid'
import { dodgeL0 } from '../dodge-l0'
import { planPlayerBulletIntercept } from '../core/bullet-intercept'
import { GOAL_SHOOT } from '../contracts/types'
import { TURN_HOLD_TICKS } from '../contracts/tuning'
import { type BaseMove, type MoveProposal, type SurvivalContext, SURVIVAL_REASON } from './proposal'

export function dodgeProposal(
  out: MoveProposal,
  world: World,
  player: Tank,
  baseMove: BaseMove,
  ctx: SurvivalContext,
): void {
  if (!ctx.config.dodge) return
  if (isShielded(player)) return
  // 用户口径 2026-12-29（hard-s34-l2-t49）：赶往 defend 路上且没有安全横移路径时不闪避，沿回防路径猛冲。
  if (player.isPlayer && ctx.defendPeriod && !ctx.standingAtGoal) {
    const plan = planPlayerBulletIntercept(world, player)
    if (plan && !plan.escape) return
  }
  if (ctx.turnFireDir) return
  if (ctx.landingDuel) return
  if (ctx.goalType === GOAL_SHOOT) {
    if (ctx.goalTargetKind === 2 || ctx.standingAtGoal) return
  }
  const d = dodgeL0(
    world,
    baseMove.dir,
    {
      allowed: (dir) => turnWillCommit(world, player, dir),
    },
    player,
  )
  if (!d.triggered || !d.dir) return
  out.triggered = true
  out.dir = d.dir
  out.gate = 'force'
  out.holdTicks = TURN_HOLD_TICKS
  out.replan = true
  out.reasonCode = d.reason === 'perp' ? SURVIVAL_REASON.DODGE_PERP : SURVIVAL_REASON.DODGE_RETREAT
}
