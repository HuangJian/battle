/**
 * pathing.ts — 兼容门面：寻路在 `nav/pathing.ts`/`nav/navigation.ts`，
 * 实体匹配在 `goals/goal-identity.ts`。原有导出保持。
 */
export {
  chooseAim,
  defaultPathScorer,
  type PathScorer,
  type PathScorerContext,
} from './nav/pathing'

export {
  pickEntityAtSlot,
  cellOf,
  matchEntity,
  nearestEnemy,
  driftBudget,
} from './goals/goal-identity'
