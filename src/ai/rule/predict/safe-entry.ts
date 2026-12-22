/**
 * predict/safe-entry.ts — 安全切入共享谓词（plan P4；D21 统一前奏）。
 *
 * `pickSafeEntryDir` / `safeStep` / `stanceCellUnsafe` 从 controller 迁出，纯读 World；
 * nav/survival/exec 均可 import，不依赖 goals/exec。
 */
import { CELL, type Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import type { Cell } from '../../../utils/grid-search'
import { DIR_VECTORS } from '../../../utils/direction'
import { turnWillCommit } from '../../../utils/turn-gate'
import { AIM_DIRS, N, OPPOSITE } from '../contracts/tuning'
import { stepStatus, tankCell } from '../core/grid'
import { ringBricksLeft } from '../core/seal'
import {
  cellWouldBeHit,
  imminentMuzzleLane,
  stepWouldBeHit,
  threatAt,
  THREAT_BULLET_PENALTY,
} from './threat'

/**
 * 安全切入的替代方向（2026-12-18 g35 录像）：优先侧移，其次后撤；要求本拍可转向、
 * 新格可走、且沿该方向迈一步不被炮弹击中。无安全方向返回 null（由调用方短暂停住）。
 */
export function pickSafeEntryDir(
  world: World,
  player: Tank,
  pref: Direction,
  goal: Cell,
  extraUnsafe?: (dir: Direction) => boolean,
): Direction | null {
  const cur = tankCell(player)
  const p1: Direction = pref === 'up' || pref === 'down' ? 'left' : 'up'
  const p2: Direction = pref === 'up' || pref === 'down' ? 'right' : 'down'
  const rev = OPPOSITE[pref]
  const cands: Direction[] = [p1, p2, rev]
  let best: Direction | null = null
  let bestScore = -Infinity
  const curDist = Math.abs(goal.col - cur.col) + Math.abs(goal.row - cur.row)
  for (let i = 0; i < cands.length; i++) {
    const d = cands[i]!
    if (d === pref) continue
    if (stepStatus(world, player, d) !== 'free') continue
    if (!turnWillCommit(world, player, d)) continue
    if (stepWouldBeHit(world, player, d)) continue
    if (extraUnsafe && extraUnsafe(d)) continue
    const v = DIR_VECTORS[d]
    const nextDist = Math.abs(goal.col - (cur.col + v.dx)) + Math.abs(goal.row - (cur.row + v.dy))
    const score = (curDist - nextDist) * 10 - (d === rev ? 4 : 0)
    if (score > bestScore) {
      bestScore = score
      best = d
    }
  }
  return best
}

export interface SafeStepContext {
  goalCell: Cell | null
  threatStepWindow: number
  muzzleGate: boolean
  muzzleGateMinRing: number
  muzzleGateTicks: number
  shielded: boolean
}

/** 迈一步前避开「与敌弹/炮口时间对齐」的落点；侧移优先、后撤最后（见 controller 旧注释）。 */
export function safeStep(
  world: World,
  player: Tank,
  pref: Direction,
  ctx: SafeStepContext,
): Direction {
  // 护盾期不需要躲火线/敌弹（用户口径 2026-12-17）：直接走计划方向。
  if (ctx.shielded) return pref
  const cur = tankCell(player)
  const destOf = (d: Direction): Cell => {
    const v = DIR_VECTORS[d]
    return { col: cur.col + v.dx, row: cur.row + v.dy }
  }
  const onIce = world.isTankOnIce(player)
  const threatened = (d: Direction): boolean => {
    const dest = destOf(d)
    if (dest.col < 0 || dest.col >= N || dest.row < 0 || dest.row >= N) return true
    // 冰面滑行惯性（用户口径 2026-12-20）：转向不会立刻改走向，必须按引擎轴锁 /
    // 减速 / snap 的逐拍轨迹判断，而不是只看目的格。非清场/守家/空间目标的移动都适用。
    if (onIce) return stepWouldBeHit(world, player, d)
    if (threatAt(world, dest, cur, ctx.threatStepWindow, player) >= THREAT_BULLET_PENALTY)
      return true
    // 炮口车道门：敌车弹还没出生、但马上要沿着这条线开火 ⇒ 不把车身送进这条车道。
    if (
      ctx.muzzleGate &&
      (ctx.muzzleGateMinRing <= 0 || ringBricksLeft(world) >= ctx.muzzleGateMinRing) &&
      imminentMuzzleLane(world, dest, ctx.muzzleGateTicks, undefined, true)
    )
      return true
    return false
  }
  if (!threatened(pref)) return pref

  // 先排「主要目标方位」的方向（少绕路），其余补位。
  const goal = ctx.goalCell
  const dc = goal ? goal.col - cur.col : 0
  const dr = goal ? goal.row - cur.row : 0
  const order: Direction[] = []
  if (Math.abs(dc) >= Math.abs(dr)) {
    if (dc > 0) order.push('right')
    else if (dc < 0) order.push('left')
    if (dr > 0) order.push('down')
    else if (dr < 0) order.push('up')
  } else {
    if (dr > 0) order.push('down')
    else if (dr < 0) order.push('up')
    if (dc > 0) order.push('right')
    else if (dc < 0) order.push('left')
  }
  for (const d of AIM_DIRS) if (!order.includes(d)) order.push(d)
  // 躲弹优先**侧移**、最后才后撤：后撤那一步会被 refresh 的反步护栏判成「倒着走」清成停步
  // （契约 tests/nn/goal-threat-step「换方向，而非停住」）。侧移同样离开落点，且不把路径拉远。
  const rev = OPPOSITE[pref]
  const ri = order.indexOf(rev)
  if (ri >= 0) {
    order.splice(ri, 1)
    order.push(rev)
  }

  for (const d of order) {
    if (d === pref) continue
    if (threatened(d)) continue
    if (stepStatus(world, player, d) !== 'free') continue
    return d
  }
  return pref
}

/** 到位拍数（用于安全切入检查）。 */
export function stanceArriveTicks(player: Tank, cell: Cell): number {
  const pc = tankCell(player)
  const dist = Math.abs(cell.col - pc.col) + Math.abs(cell.row - pc.row)
  return Math.min(120, Math.round((dist * CELL) / Math.max(0.5, player.speed)))
}

/** 到位后是否会在这段时间被敌方子弹（已有 + 敌车下一发）命中。 */
export function stanceCellUnsafe(world: World, player: Tank, cell: Cell): boolean {
  return cellWouldBeHit(world, player, cell.col, cell.row, stanceArriveTicks(player, cell))
}
