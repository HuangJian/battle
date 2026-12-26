/**
 * survival/base-intercept.ts — 直击基地在飞弹拦截（priority 45，gate='force'）。
 *
 * 用户口径（2026-12-19，g89 录像）：
 *   · 直击基地的炮弹不能躲闪、不要提前规避；
 *   · 应提前移动到炮弹的前进路线上开枪对消；来不及对消就用身体硬扛。
 *
 * 本层只负责「移动」：按 `core/base-intercept.ts::planBaseIntercept` 选出的拦截格，
 * 贪心走一步 / 原地压线（`dir=null` 也 trigger，挡住 drive/evade 把车拉走）。
 * 到位后的「转向 + 开枪对消」由 `exec/controller.ts::applyBaseIntercept` 处理。
 */
import type { Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { planBaseIntercept } from '../core/base-intercept'
import { stepStatus } from '../core/grid'
import { CELL } from '../../../constants'
import { TURN_HOLD_TICKS } from '../contracts/tuning'
import { type BaseMove, type MoveProposal, type SurvivalContext, SURVIVAL_REASON } from './proposal'

/** 按像素差选下一拍方向：主轴优先，被地形挡住再试另一轴；到位返回 null。 */
function stepToward(
  world: World,
  player: Tank,
  targetX: number,
  targetY: number,
  tol: number,
): Direction | null {
  const dx = targetX - player.x
  const dy = targetY - player.y
  const needX = Math.abs(dx) > tol
  const needY = Math.abs(dy) > tol
  if (!needX && !needY) return null
  const xDir: Direction | null = needX ? (dx > 0 ? 'right' : 'left') : null
  const yDir: Direction | null = needY ? (dy > 0 ? 'down' : 'up') : null
  const order: Direction[] =
    xDir && yDir
      ? Math.abs(dx) >= Math.abs(dy)
        ? [xDir, yDir]
        : [yDir, xDir]
      : xDir
        ? [xDir]
        : [yDir!]
  for (let i = 0; i < order.length; i++) {
    const dir = order[i]!
    if (stepStatus(world, player, dir) === 'free') return dir
  }
  return null
}

export function baseInterceptProposal(
  out: MoveProposal,
  world: World,
  player: Tank,
  _baseMove: BaseMove,
  ctx: SurvivalContext,
): void {
  if (!ctx.config.baseIntercept) return
  if (world.state !== 'playing') return
  if (ctx.fenceActive) return
  const plan = planBaseIntercept(world, player)
  if (!plan) return
  out.triggered = true
  out.gate = 'force'
  out.holdTicks = TURN_HOLD_TICKS
  out.replan = true
  out.moveSrc = 'force'
  if (plan.arrived) {
    out.dir = null
    out.replan = false
    out.reasonCode = SURVIVAL_REASON.BASE_INTERCEPT_HOLD
    return
  }
  const tol = Math.max(1.5, Math.max(0.5, player.speed) * 1.2)
  const dir = plan.pixelAlign
    ? stepToward(world, player, plan.pixelX, plan.pixelY, 0.05)
    : stepToward(world, player, plan.targetCol * CELL, plan.targetRow * CELL, tol)
  out.dir = dir
  out.reasonCode = dir ? SURVIVAL_REASON.BASE_INTERCEPT_STEP : SURVIVAL_REASON.BASE_INTERCEPT_HOLD
  if (!dir) out.replan = false
}
