# P2 执行器：goal-conditioned controller（v1 设计笔记）

> 归属：`plan/spatial-goal-set-policy.plan.md §5.3` P2 步骤 3/8。本文只写**这一层**的契约与判据；
> 阶段门/预注册仍以 plan 为准。决策索引：`DECISIONS §2026-12-08-goal-controller-v1`。

## 1. 为什么不用旧的 `src/nn/goal-executor.ts`

旧的（T8.5，`plan/Goal-Space-Policy-Rebuild.md §7`）是**浅尝辄止**的实现，与当前目标有四处硬冲突：

| 冲突 | 旧实现 | 现在的要求 |
|---|---|---|
| 目标语义 | 629 类 target（625 格 + 4 实体）+ 单一 `selectGoal` argmax | 7 类 set（DEFEND/PICKUP/ATTACK/CARVE/NAVIGATE…）+ canonical 槽序仲裁（§3.3.2） |
| God 依赖 | L0 闪躲避复用 God reflex；`followGodNav` 诊断臂；回退链末位是 God-AI 兜底 | **God 只做评估锚点**，执行器不得回退到 God 链（用户口径 2026-12-08） |
| 仲裁 | 优先级级联 + 心跳重选，570 行里一半是 God 参数适配 | 槽序即优先级、单裁决者；目标完成/不可达即弹槽（§3.3.5） |
| 可测性 | 依赖 `buildGoalModelFromText`（权重）才跑得动 | 无权重也要能跑：oracle（真值目标）臂是 P2 第一道门 |

结论：**参考其教训，不继承其实现**。新控制器独立成文件，源码级禁止 import `src/ai/god/**`（单测钉死）。

## 2. 契约

```ts
export interface GoalTokenLike {
  type: 0|1|2|3|4|5|6   // NONE/DEFEND/ATTACK/PICKUP/CARVE/NAVIGATE/HOLD
  targetKind: 0|1|2     // none / cell / entity
  cell: number          // 0..624（25×25 合法顶点）
  slot?: number         // 实体槽（1..4 敌 / 13..16 道具），v1 只用于 ATTACK
}

export class GoalController implements InputLike {
  constructor(world: World, opts?: { replanEvery?: number; horizonTicks?: number })
  setGoals(goals: GoalTokenLike[], remainingTicks?: number): void
  getMoveDirection(): Direction | null
  isFiring(): boolean
  // 其余 InputLike 方法给空实现（无 hold/fire3/item）
  readonly stats: { switches: number; unreachable: number; replans: number; carves: number }
}
```

- 每拍只读 `world`（AGENTS §2.1：本控制器不写 World）。
- **零 RNG**：同 seed 两遍必须逐字节一致（§2.3）。
- **热路径零分配**：路径/队列/访问位图常驻（§14）。

## 3. 决策（每拍）

1. **仲裁**：valid 槽里取 canonical 序最前者（`DEFEND > PICKUP > ATTACK > CARVE > NAVIGATE > HOLD`）。
   高槽控移动；低槽只允许「顺路预移动」（方向一致才采纳，否则忽略）——v1 先只做单槽控制，
   低槽顺路留到 v2（理由：先量地板，别把两个未验证的机制叠一起）。
2. **路径**：自带 A*（8 邻域、四方向实际移动、brick 代价 6 = 凿墙、steel/water/base 不可通行）。
   重规划触发：目标变化 / `tileMap.revision` 变化 / 每 `replanEvery`（缺省 10）拍 / 下一步被挡。
   找不到路 ⇒ `stats.unreachable++`，弹到下一槽；全弹完 ⇒ HOLD。
3. **跟随**：朝下一格方向；格间途中不换向（避免转向抖动）。`getMoveDirection()` 返回 `null` 表示原地。
4. **开火**：
   - 下一格是 brick 且已对齐 ⇒ 开火凿墙（`stats.carves++`）；
   - 当前槽是 ATTACK/DEFEND 且视线内（同排/同列、无 steel 阻挡、无砖）有目标实体 ⇒ 开火；
   - **绝不朝自家基地开火**：射线先命中基地 ⇒ 不开火（硬约束，见单测）。
5. **HOLD/NONE/超时**：原地不动、不开火。

## 3b. 实测（2026-12-08）：短前瞻 oracle 到达臂 91.4%，过门

- 口径纠正：plan §5.3 原文要求 oracle「**只用短前瞻**」。此前面板取 30+ 格的跨图目标，
  不符合口径；改为 **6–12 格**并按 `isPassable` 排除贴边不可站立格后：
  - **oracle 臂（短前瞻、不凿墙）**：186 局，**completion 91.4%**、不可达 **8.6%** ⇒
    同时满足 plan 的 ≥80% 与 <10% 两条门。
  - 凿墙压力臂（软参照）：204 局，completion 87.3%、不可达 12.7%（CARVE 只作软参照，不卡硬门）。
  - 长程压力（不进门）：远目标 65.6%（无凿墙）/ 51.0%（可凿墙）——属长程规划题。
- 复跑：`bun tools/sim/goal-floor.ts --goals-no-carve --out tmp/p2-short`。
  报告 `reports/p2-executor-floor-20261208.md`。
- **边界**：只测了「到达格」，未测「拾取」；预测臂未开始；带敌人臂未跑。
- 复盘中回退的尝试（勿重试旧坑）：v2「进格决策一次」重构 7.6%/16.2%；sticky intent 20%；
  「先对齐再走」1.4%/0%——v1 的固定 13 拍保持闸 + 每拍按路径决策仍是最佳。

## 4. v1 明确不做（写下来防止被当成 bug）

- 躲弹（L0 安全层）：需要弹道预测 + 侧移代价，v2 再加；v1 的中间死亡数会因此偏高，读数时区分。
- 低槽顺路预移动、事件触发重选（基地受击/冰冻）、entity 重锚（A1 的 matchKey 漂移匹配）：
  v1 只做「槽内最近敌」的静态解析。
- 道具释放（guard/frenzy/rewind）：`wasItemPressed()` 恒 false。

## 5. 指标（P2 步骤 8）

| 指标 | 定义 | 判据位置 |
|---|---|---|
| goal completion | 已到达目标格 / 拾取成功 / 目标消失（被吃/被打死） | 主判，oracle ≥80%、预测 ≥60% |
| unreachable rate | A* 判不可达的次数 / 决策数 | <10% |
| transit deaths | 途中玩家死亡次数（v1 无躲弹，作参照） | 只记录 |
| ticks-to-goal | 目标出现到完成/失效的拍数 | 只记录 |

## 6. 落点与命令

- 实现：`src/nn/goal-controller.ts`；单测 `tests/nn/goal-controller.test.ts`
- 地板面板：`tools/sim/goal-floor.ts` → `tmp/p2/floor.json` + `tmp/p2/floor.md`
- 复跑：`bun tools/sim/goal-floor.ts --stages 35 --seeds 2 --ticks 1200`
