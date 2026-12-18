/**
 * goals/goal-normalize.ts — 目标集规范化唯一实现（plan §3.3）。
 *
 * 顺序：priority 降序 → canonicalRank 升序（稳定）；互斥：有 SHOOT 删 HUNT（保留非空），
 * 有 DEFEND 且多目标删 SHOOT；同身份 token 去重。`GoalRuntime` 与 `goal-planner` 共用。
 */
import { canonicalRank } from '../contracts/goal-set'
import { GOAL_DEFEND, GOAL_HUNT, GOAL_SHOOT, type GoalTokenLike } from '../contracts/types'

export function normalizeGoals(goals: readonly GoalTokenLike[]): GoalTokenLike[] {
  let next: GoalTokenLike[] = goals.slice()
  // SHOOT × HUNT 互斥（SHOOT 赢；若删空保留原集合）。
  let hasShoot = false
  for (let i = 0; i < next.length; i++) if (next[i]!.type === GOAL_SHOOT) hasShoot = true
  if (hasShoot) {
    const kept: GoalTokenLike[] = []
    for (let i = 0; i < next.length; i++) {
      if (next[i]!.type !== GOAL_HUNT) kept.push(next[i]!)
    }
    if (kept.length > 0) next = kept
  }
  // DEFEND 段删 SHOOT（旧 controller.setGoals 语义：多目标且含 DEFEND）。
  if (next.length > 1 && next.some((g) => g.type === GOAL_DEFEND)) {
    next = next.filter((g) => g.type !== GOAL_SHOOT)
  }
  // 去重（类型 + 目标身份 + priority）。
  const seen = new Set<string>()
  const deduped: GoalTokenLike[] = []
  for (let i = 0; i < next.length; i++) {
    const g = next[i]!
    const key = `${g.type}|${g.targetKind ?? ''}|${g.cell ?? ''}|${g.slot ?? ''}|${g.trackId ?? ''}|${g.matchKey ?? ''}|${g.priority ?? 0}|${g.defend ? 1 : 0}`
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(g)
  }
  if (deduped.length > 1) {
    deduped.sort(
      (a, b) =>
        (b.priority ?? 0) - (a.priority ?? 0) || canonicalRank(a.type) - canonicalRank(b.type),
    )
  }
  return deduped
}
