/**
 * pathing.ts — 兼容门面：实现已迁入 `nav/navigation.ts`（plan/rule-ai-module-refactor P3）。
 * 原有导出保持：`chooseAim` + `goal-identity` 的实体匹配函数。
 */
export {
  chooseAim,
  defaultPathScorer,
  type PathScorer,
  type PathScorerContext,
} from './nav/navigation'

export {
  pickEntityAtSlot,
  cellOf,
  matchEntity,
  nearestEnemy,
  driftBudget,
} from './goals/goal-identity'
