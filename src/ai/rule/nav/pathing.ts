/**
 * nav/pathing.ts — 寻路兼容门面（实现：`nav/navigation.ts`）；goal-identity 重导出在根 `pathing.ts`。
 */
export { chooseAim, defaultPathScorer, type PathScorer, type PathScorerContext } from './navigation'
