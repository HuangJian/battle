/**
 * auto-goal.ts — 兼容门面（实现：`goals/goal-planner.ts` + `goals/goal-base-alert.ts`）。
 */
export { inferGoals, planGoals } from './goals/goal-planner'
export type { AutoGoalOptions } from './contracts/options'
export { baseThreatTank, mergeBaseThreat, type BaseThreatOptions } from './goals/goal-base-alert'
