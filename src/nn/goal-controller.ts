/**
 * goal-controller.ts — 兼容层（2026-12-10）。
 *
 * 实现已按模块拆到 `src/nn/goal/`：
 *   · `goal/types.ts`      目标枚举 / 选项 / 统计（对外契约，数值不可改）
 *   · `goal/controller.ts` 状态与仲裁（canonical 槽序 / 弹槽 / 看门狗 / A1 重锚）
 *   · `goal/aim.ts`        弹道拦截、命中面、HUNT 站位候选、开火冷却
 *   · `goal/grid.ts`       2×2 足迹 / 砖 / 基地射线的几何闸门
 *   · `goal/pathing.ts`    目标 → 格、A1 matchKey 匹配、A* 选站
 *   · `goal/motion.ts`     贴墙 / 摆位 / 凿墙的微观动作
 *   · `goal/tuning.ts`     全部魔法数
 *
 * 保留本文件只为不动既有 import（`tools/sim/*`、`tests/nn/*` 共 9 处）。**不要在这里加逻辑。**
 */
export * from './goal/index'
