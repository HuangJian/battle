/**
 * eta-field.ts — 兼容再导出（2026-12-04）。
 *
 * 实现在 `src/ai/cost-field.ts`：`tests/nn-import-boundary.test.ts` 禁止 `src/`
 * 下任何运行时模块 import `src/nn/`（NN 层会随游戏包一起发出去），而冰冻窗口
 * 规划（`src/ai/god/FreezePlan.ts`）需要用同一张 Dijkstra 代价场算「玩家自己
 * 要走多远」。所以实现搬到运行时层，本文件保留原路径与原 API 供 tools / tests
 * 继续引用（`tools/sim/export-eval-game.ts`、`tests/nn/eta-field.test.ts`）。
 */
export * from '../ai/cost-field'
