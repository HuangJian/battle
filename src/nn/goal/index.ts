/**
 * index.ts — `src/nn/goal/` 的对外门面（2026-12-10 从 `goal-controller.ts` 拆出）。
 *
 * 调用方应该一直 import `src/nn/goal-controller.ts`（兼容层）或本文件；两者导出完全一致：
 *   · 目标类型枚举与接口 → `types.ts`
 *   · `GoalController` 本体 → `controller.ts`
 *   · 冰期编排（FREEZE 是阶段不是目标）→ `freeze.ts`
 *   · 冰期执行器调度层（相位切分：冰期 near / 解冻后 score）→ `dispatch.ts`
 * 内部模块（grid/aim/pathing/motion/tuning）不对外暴露实现选择，只导出本文件列出的符号。
 */
export {
  CANONICAL_ORDER,
  GOAL_ATTACK,
  GOAL_CARVE,
  GOAL_DEFEND,
  GOAL_HOLD,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_NONE,
  GOAL_PICKUP,
  GOAL_SHOOT,
  emptyStats,
  type GoalControllerOptions,
  type GoalControllerStats,
  type GoalTokenLike,
} from './types'
export { GoalController } from './controller'
export {
  freezePhaseOf,
  freezeRemaining,
  planFreezeGoals,
  type FreezePhase,
  type FreezePlan,
  type FreezePolicyOptions,
  type FreezeReason,
} from './freeze'
export { GoalDispatcher, type FreezeMode, type GoalDispatcherOptions } from './dispatch'
