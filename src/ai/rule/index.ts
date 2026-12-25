/**
 * index.ts — **Rule AI**（`src/ai/rule/`）的对外门面。
 *
 * Rule AI = 规则目标层 + 执行器，与 `src/ai/god/`（God AI）并列：God AI 是搜索/评分类的
 * 专家系统，Rule AI 是「看懂局面 → 定一个有具体格子的目标 → 执行到目标」的两段式。
 * 目录与职责见 `docs/rule-ai.md`。
 *
 *   · 目标类型枚举与接口 → `types.ts`
 *   · 上层目标识别（读 World，出 GoalTokenLike[]）→ `auto-goal.ts`
 *   · `GoalController` 本体（执行器）→ `controller.ts`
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
