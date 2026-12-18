/**
 * auto-goal.ts — 兼容门面：目标层实现已迁入 `goals/goal-planner.ts`（plan P2）。
 * 外部 import 不变（`inferGoals` / `baseThreatTank` / `mergeBaseThreat`）。
 */
export { inferGoals, planGoals } from './goals/goal-planner'
export type { AutoGoalOptions } from './contracts/options'
export { baseThreatTank, mergeBaseThreat, type BaseThreatOptions } from './goal-base-alert'
