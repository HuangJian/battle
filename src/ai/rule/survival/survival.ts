/**
 * survival/survival.ts — 机动仲裁唯一入口（plan P5；Q2 B + D3 A）。
 *
 * 每层返回独立 `MoveProposal`（只读 baseMove / World / SurvivalState / SurvivalContext，不读
 * 其它层输出）；`arbitrateSurvival` 按 priority 高者胜（同分后定义者胜），`cancelFire` 取所有
 * triggered 的 OR。`heldDir/heldTicks/firing/replanTimer/stats` 由执行器按 `SurvivalDecision`
 * 唯一提交；`dodge-l0.ts` 保持原位与白名单。
 */
import type { Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { baseSealProposal } from './base-seal'
import { baseInterceptProposal } from './base-intercept'
import { evadeProposal } from './evade'
import { iceCommitProposal } from './ice-commit'
import { dodgeProposal } from './dodge-proposal'
import { cornerOverlapProposal } from './corner-unlock'
import {
  resetProposalSlot,
  voteProposals,
  SURVIVAL_ORDER,
  type BaseMove,
  type MoveProposal,
  type SurvivalContext,
  type SurvivalDecision,
} from './proposal'

export * from './proposal'

export function arbitrateSurvival(
  world: World,
  player: Tank,
  baseMove: BaseMove,
  ctx: SurvivalContext,
  out: MoveProposal[],
): SurvivalDecision {
  const stages = ctx.stages ?? SURVIVAL_ORDER
  let n = 0
  for (let i = 0; i < stages.length; i++) {
    const source = stages[i]!
    const slot = resetProposalSlot(out, n, source)
    if (source === 'base-seal') baseSealProposal(slot, world, player, baseMove, ctx)
    else if (source === 'evade') evadeProposal(slot, world, player, baseMove, ctx)
    else if (source === 'base-intercept') baseInterceptProposal(slot, world, player, baseMove, ctx)
    else if (source === 'ice-commit') iceCommitProposal(slot, world, player, baseMove, ctx)
    else if (source === 'dodge') dodgeProposal(slot, world, player, baseMove, ctx)
    else if (source === 'corner-overlap') cornerOverlapProposal(slot, world, player, baseMove, ctx)
    n += 1
  }
  out.length = n

  return voteProposals(out, baseMove, ctx.state)
}

/** 方向保持闸（由执行器在 gate='hold' 唯一执行）。返回实际提交方向。 */
export function applyHoldGate(
  world: World,
  player: Tank,
  dir: Direction | null,
  state: SurvivalStateLike,
  turnDefer: boolean,
  deferTurn: (dir: Direction) => Direction,
  turnHoldTicks: number,
): Direction | null {
  Boolean(player)
  if (dir !== null && turnDefer && world.rules?.turnCooldownMs && world.rules.turnCooldownMs > 0) {
    dir = deferTurn(dir)
  }
  if (dir === null) {
    state.heldDir = null
    state.heldTicks = 0
    return null
  }
  if (state.heldDir !== null && state.heldDir !== dir && state.heldTicks < turnHoldTicks) {
    state.heldTicks += 1
    return state.heldDir
  }
  if (state.heldDir !== dir) {
    state.heldDir = dir
    state.heldTicks = 0
  }
  state.heldTicks += 1
  return dir
}

interface SurvivalStateLike {
  heldDir: Direction | null
  heldTicks: number
}
