/**
 * goals/goal-normalize.ts — 目标集规范化唯一实现（plan §3.3）。
 *
 * 顺序：priority 降序 → canonicalRank 升序（稳定）；互斥：有 SHOOT 删 HUNT（保留非空），
 * 有 DEFEND 且多目标删 SHOOT；同身份 token 去重。`GoalRuntime` 与 `goal-planner` 共用。
 */
import { canonicalRank } from '../contracts/goal-set'
import { GOAL_DEFEND, GOAL_HUNT, GOAL_SHOOT, type GoalTokenLike } from '../contracts/types'

/** 同身份判定：字段与旧字符串键逐字段等价（缺省值归一化口径一致）；目标数 ≤ 个位数，O(n²) 免字符串分配。 */
function sameGoal(a: GoalTokenLike, b: GoalTokenLike): boolean {
  return (
    a.type === b.type &&
    (a.targetKind ?? '') === (b.targetKind ?? '') &&
    (a.cell ?? '') === (b.cell ?? '') &&
    (a.slot ?? '') === (b.slot ?? '') &&
    (a.trackId ?? '') === (b.trackId ?? '') &&
    (a.matchKey ?? '') === (b.matchKey ?? '') &&
    (a.priority ?? 0) === (b.priority ?? 0) &&
    (a.defend ? 1 : 0) === (b.defend ? 1 : 0)
  )
}

export function normalizeGoals(goals: readonly GoalTokenLike[]): GoalTokenLike[] {
  let next: GoalTokenLike[] = goals.slice()
  // SHOOT × HUNT 互斥（SHOOT 赢；保留原顺序）。
  let hasShoot = false
  for (let i = 0; i < next.length; i++) if (next[i]!.type === GOAL_SHOOT) hasShoot = true
  if (hasShoot) {
    const kept: GoalTokenLike[] = []
    for (let i = 0; i < next.length; i++) {
      if (next[i]!.type !== GOAL_HUNT) kept.push(next[i]!)
    }
    if (kept.length > 0) next = kept
  }
  // DEFEND 段删 SHOOT（多目标且含 DEFEND）。
  if (next.length > 1) {
    let hasDefend = false
    for (let i = 0; i < next.length; i++) {
      if (next[i]!.type === GOAL_DEFEND) {
        hasDefend = true
        break
      }
    }
    if (hasDefend) {
      const kept: GoalTokenLike[] = []
      for (let i = 0; i < next.length; i++) {
        if (next[i]!.type !== GOAL_SHOOT) kept.push(next[i]!)
      }
      next = kept
    }
  }
  // 去重（类型 + 目标身份 + priority；保留首次出现）。
  const deduped: GoalTokenLike[] = []
  for (let i = 0; i < next.length; i++) {
    const g = next[i]!
    let dup = false
    for (let j = 0; j < deduped.length; j++) {
      if (sameGoal(g, deduped[j]!)) {
        dup = true
        break
      }
    }
    if (!dup) deduped.push(g)
  }
  if (deduped.length > 1) {
    deduped.sort(
      (a, b) =>
        (b.priority ?? 0) - (a.priority ?? 0) || canonicalRank(a.type) - canonicalRank(b.type),
    )
  }
  return deduped
}
