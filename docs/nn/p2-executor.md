# P2 执行器：goal-conditioned controller（v1 设计笔记）

> 归属：`plan/spatial-goal-set-policy.plan.md §5.3` P2 步骤 3/8。本文只写**这一层**的契约与判据；
> 阶段门/预注册仍以 plan 为准。决策索引：`DECISIONS §2026-12-08-goal-controller-v1`。

## 0. 代码布局（2026-12-10 拆分，行为零变更）

`src/nn/goal-controller.ts` 曾是 1,580 行的单体文件，按模块拆到 `src/nn/goal/`；
原路径保留为 15 行兼容层（`export * from './goal/index'`），9 处调用点不用改。

| 文件 | 行数 | 职责 |
|---|---:|---|
| `goal/types.ts` | 107 | 目标类型枚举 / `GoalTokenLike` / 选项 / 统计（对外契约，数值不可改） |
| `goal/tuning.ts` | 42 | 全部魔法数（朝向保持、拦截窗口、站位重算、A1 漂移） |
| `goal/grid.ts` | 240 | 2×2 足迹/砖/基地射线的几何闸门（像素矩形口径） |
| `goal/aim.ts` | 229 | 弹道拦截模拟、命中面评分、HUNT 站位候选、开火冷却 |
| `goal/pathing.ts` | 151 | 目标 → 格、A1 `matchKey` 匹配 + 时间漂移预算、A* 选站 |
| `goal/tracking.ts` | 231 | 目标生命周期：解析槽 / 弹槽 / A1 重锚 / 命中结算 |
| `goal/motion.ts` | 168 | 贴墙 / 摆位 / 凿墙（每拍「往哪挪、要不要开火」） |
| `goal/lead.ts` | 150 | 提前量命中概率（按敌人转向设置估算，见 §4b） |
| `goal/controller.ts` | 660 | 状态 + 仲裁 + `drive()` + InputLike |
| `goal/index.ts` | 25 | 门面（导出与旧文件完全一致） |

拆分验证：`bun tools/sim/scenario-run.ts --catalog tmp/scenarios-x121b` 的 2,404 个场景
`results.ndjson` 与拆分前**逐行一致**（0 差异），单测 31 pass。

## 1. 为什么不用旧的 `src/nn/goal-executor.ts`

旧的（T8.5，`plan/Goal-Space-Policy-Rebuild.md §7`）是**浅尝辄止**的实现，与当前目标有四处硬冲突：

| 冲突 | 旧实现 | 现在的要求 |
|---|---|---|
| 目标语义 | 629 类 target（625 格 + 4 实体）+ 单一 `selectGoal` argmax | 8 类 set（DEFEND/PICKUP/SHOOT/HUNT/ATTACK(legacy)/CARVE/NAVIGATE/HOLD）+ canonical 槽序仲裁（§3.3.2） |
| God 依赖 | L0 闪躲避复用 God reflex；`followGodNav` 诊断臂；回退链末位是 God-AI 兜底 | **God 只做评估锚点**，执行器不得回退到 God 链（用户口径 2026-12-08） |
| 仲裁 | 优先级级联 + 心跳重选，570 行里一半是 God 参数适配 | 槽序即优先级、单裁决者；目标完成/不可达即弹槽（§3.3.5） |
| 可测性 | 依赖 `buildGoalModelFromText`（权重）才跑得动 | 无权重也要能跑：oracle（真值目标）臂是 P2 第一道门 |

结论：**参考其教训，不继承其实现**。新控制器独立成文件，源码级禁止 import `src/ai/god/**`（单测钉死）。

## 2. 契约

```ts
export interface GoalTokenLike {
  type: 0|1|2|3|4|5|6|7|8   // NONE/DEFEND/ATTACK(legacy)/PICKUP/CARVE/NAVIGATE/HOLD/SHOOT/HUNT
  targetKind: 0|1|2     // none / cell / entity
  cell: number          // 0..624（25×25 合法顶点）
  slot?: number         // 实体槽（1..4 敌 / 13..16 道具）；SHOOT/HUNT 用敌槽
}

export class GoalController implements InputLike {
  constructor(world: World, opts?: { replanEvery?: number; horizonTicks?: number })
  setGoals(goals: GoalTokenLike[], remainingTicks?: number): void
  getMoveDirection(): Direction | null
  isFiring(): boolean
  // 其余 InputLike 方法给空实现（无 hold/fire3/item）
  readonly stats: { switches: number; unreachable: number; replans: number; carves: number; shots: number }
}
```

- 每拍只读 `world`（AGENTS §2.1：本控制器不写 World）。
- **零 RNG**：同 seed 两遍必须逐字节一致（§2.3）。
- **热路径零分配**：路径/队列/访问位图常驻（§14）。

## 3. 决策（每拍）

1. **仲裁**：valid 槽里取 canonical 序最前者
   （`DEFEND > PICKUP > SHOOT > HUNT > ATTACK(legacy) > CARVE > NAVIGATE > HOLD`）。
   高槽控移动；低槽只允许「顺路预移动」（方向一致才采纳，否则忽略）——v1 先只做单槽控制，
   低槽顺路留到 v2（理由：先量地板，别把两个未验证的机制叠一起）。
2. **路径**：自带 A*（8 邻域、四方向实际移动、brick 代价 6 = 凿墙、steel/water/base 不可通行）。
   重规划触发：目标变化 / `tileMap.revision` 变化 / 每 `replanEvery`（缺省 10）拍 / 下一步被挡。
   找不到路 ⇒ `stats.unreachable++`，弹到下一槽；全弹完 ⇒ HOLD。
3. **跟随**：朝下一格方向；格间途中不换向（避免转向抖动）。`getMoveDirection()` 返回 `null` 表示原地。
4. **开火 / 站位（2026-12-08 用户口径）**：
   - 下一格是 brick 且已对齐 ⇒ 开火凿墙（`stats.carves++`）；
   - **拦截解**：对 4 个朝向模拟「玩家子弹按 `bulletSpeed` 飞行 + 敌人按 `vx/vy` 匀速外推」，
     0.5 tick 子步、24 tick 视界；先撞砖/钢/水/基地不算命中；
   - **SHOOT**：有拦截解就停住/转向打（冷却没好也保持）；**命中**（hp 下降/ hitCount 上升）即完成，
     不要求走到敌人格，也不再把「开火」当完成；
   - **HUNT**：先占一个「背击 > 侧击 > 正面错开 1 格 > 正面对齐」的站位（2×2 可站 + 拦截解验证，
     `命中面*100 - 距离` 评分，缓存 10 拍），再在射线上开火；命中即完成。**站位面门调优**：
     当前只能正面（0/1）而站位能给背/侧（2/3）⇒ 先去站位；侧击（2）→背击（3）只在站位距离
     ≤2 格时等，远了先打侧击；
   - **绝不朝自家基地开火**：射线先命中基地 ⇒ 不开火（硬约束，见单测）。
5. **HOLD/NONE/超时**：原地不动、不开火。

## 3b. 实测（2026-12-08 接手后续）

| 臂 | 面板 | completion | 备注 |
|---|---:|---:|---|
| oracle（短前瞻、不凿墙） | 186 | **91.4%** | 不可达 8.6%，过门 |
| 拾取 | 186 | **100%** | 过门 |
| 带敌人 | 186 | **91.4%** | 9 局掉命 |
| 预测（P1d 权重闭环，无敌人） | 186 | **作废（OOD）** | obs ch7..16 全零；人类语料仅 3/223,257 帧 ⇒ 模型返回空集，旧版 100%/cell 0 均不可解读 |
| 预测（P1d 修正后，带敌人，站位面门调优） | 204（35×2×3） | **首目标 64.7%**（132/204；命中/击杀=132/6）/ 集合 16.6% | 直方图 DEFEND 7,278 / SHOOT 6,900 / HUNT 10,089 / PICKUP 900；命中 840 / 击杀 342；A1 丢失 2.1% |

- **「目标格恒指 cell 0」的根因不是协变量偏移一句话，而是两条可复现的接口问题**（`docs/nn/experiments.md §236`）：
  ① **空场 OOD**：预测臂 `withEnemies=false` 把 obs ch7..16 全清零；人类语料这种帧只有 3/223,257 帧。
  把人类帧的 obs[7:17] 清零即可复现 (0,0)，把空场帧的 obs[7:17] 换成人类帧又恢复可变目标。
  ② **未过 target 门的类被当执行目标**：旧服务把 NAVIGATE/CARVE 的 heat argmax 也解码成 GoalToken；
  这两类在 P1d 是 report-only（逐格 hit ≈2.4%/1.5%），带敌人时 CARVE 常驻高概率，执行器被送去地图边缘凿墙。
- **修正**：执行目标只来自 **PICKUP/DEFEND（heat）+ SHOOT/HUNT（实体槽，必须有活敌）**；
  **SHOOT=7 / HUNT=8 分开输出**（用户 2026-12-08 拍板），SHOOT 停下开火、HUNT 追击开火；
  ATTACK 只为 P0 legacy；FREEZE 无目标；NAVIGATE/CARVE 默认不出（`--allow-ungated` 只作诊断）；
  obs ch7..16 全零 ⇒ 返回空集并标 `ood`，面板打 OOD 警告而不是 `degenerate`。goal completion 按
  plan §5.3 把「目标被打死」计入，报告同时给到达/含击杀。
- **完整 204 局（拦截/站位/严格命中面，2026-12-08）**：18,318 次注入 / 24,687 槽次
  （续用 9,684）⇒ 15,003 个新目标；直方图 **DEFEND 7,257 / SHOOT 6,591 / HUNT 10,197 /
  PICKUP 642**，ATTACK/CARVE/NAV/HOLD 全 0；**命中 750 / 击杀 357**；含击杀 completion
  **17.1%**；首目标 0/204（**这是只看当前槽状态的旧度量**；按目标归因后 35 局诊断
  **26/34 = 76.5%**，命中 26 / 击杀 1）；99 dead / 105 timeout；A1 丢失 2.2%。
  不严格站位面门（897 命中/423 击杀/17.4%）对比：严格「当前命中面 < 站位面就不开火」
  少 **147 命中 / 66 击杀** ⇒ 优先级有效但需调成只在「正面对齐/错开 → 背/侧」或近距离等待。
  命中口径不可与上一版开火口径 21.0% 直接相减。报告：
  `tmp/p2-multigoal-d30-stance-face/floor.{json,md}`（不严格门版：`tmp/p2-multigoal-d30-intercept/`）。
- **完整 204 局（站位面门调优，2026-12-08 用户裁定）**：18,594 注入 / 25,167 槽次、15,345 新目标；
  直方图 DEFEND 7,278 / SHOOT 6,900 / HUNT 10,089 / PICKUP 900；**命中 840 / 击杀 342**；
  集合含击杀 completion **16.6%**；**首目标按目标归因 132/204 = 64.7%**（命中 132 / 击杀 6）；
  87 dead / 117 timeout；A1 丢失 2.1%。三版：不严格 897/423/17.4% → 严格 750/357/17.1% →
  **调优 840/342/16.6%**：捞回 **90 次命中**（750→840），保留「正面→背/侧」等待；击杀在
  342–423 区间随命中和方差波动。首目标 64.7% 是命中口径；集合 16.6% 仍受 superseded 9,972 拖累。
  报告：`tmp/p2-multigoal-d30-gate-tuned/floor.{json,md}`。
- **C9 扁基线读数（2026-12-09）**：70 局 0 胜、0.23 杀/局、coverage 40.4、hold 0.6%、fire 8.9%；
  DAgger1/2 把 hold 压到 0.5% 但 coverage 仍 40–44（按关平均 32% 的不凿墙可达面积），规则解码层
  把击杀拉到 1.87/局但不抬 coverage ⇒ **读数只能说明低层未过能力门，不能否证 goal 层**；
  下一步见 `plan §5.3.7`、`experiments §244`。
  **S1 6,000 拍复跑（2026-12-09）**：plain 0/70（63 死、coverageRatio 38.7%、墙前开火 4.2%）、
  rules 0/70（66 死、26.0%、100%）、rulesnav 0/70（64 死、27.3%、11.4%）⇒ 0 胜不是 horizon，
  是战斗/存活；详见 `experiments §245`。
- **A1 落地（2026-12-08）**：实体目标每拍用 `matchKey`（tier/bonus/cell26）重锚；
  **有 matchKey 就不信槽序**（槽序在「模型输出 → 执行器」之间隔一拍会翻转，实测失配全来自此），
  漂移 ≤2 个中心格；连续 3 拍失配 ⇒ `valid=0` 弹槽。弹槽桶拆成 `invalid`（敌人在但认不出）
  与 `targetGone`（敌人已死/消失），不变式 `switches = completed+expired+unreachable+invalid+targetGone`。
  带敌人 A/B（204 局）：实体 stale δ30 **36.4%→2.7%**、δ90 **64.1%→3.3%**；关闭开关 `a1:false` 复现旧行为。
- **目标持久化（TTL）负结果**：`--goal-ttl` 把未完成目标保留下来能把集合 completion 抬到 21.6%，
  但那是分母缩小的假象（新目标 −21%，到达仅 +5.8%），命中 −18%、击杀 −18%、首目标命中 132→123；
  真持久化（前端保留）更差（命中 −24%）。⇒ **默认 TTL=0，不在执行器层硬留**。详见 `experiments.md §237`。
- 对话中「100% 预测」的旧结论**已撤回**，见 `DECISIONS §2026-12-08-pred-arm-degenerate-and-flat-baseline-invalid`
  与 `§2026-12-08-p2-gated-goal-interface`。

## 4. v1 明确不做（写下来防止被当成 bug）

> **2026-12-10 更新（Stage 0 G1/G4）**：`dodge-l0` 已接进 controller（默认开，`--no-dodge` 为配对零点），
> 受击主判改 `hitsPer1kAliveTicks`；x121×2k 读数与 kill-switch 结论见
> `DECISIONS §2026-12-10-executor-first-stage0-g1-g4`。下条旧表述保留为当时坐标。

- ~~躲弹（L0 安全层）：需要弹道预测 + 侧移代价，v2 再加；v1 的中间死亡数会因此偏高，读数时区分。~~
- 低槽顺路预移动、事件触发重选（基地受击/冰冻）：v1 只做「槽内最近敌」的静态解析。
  （**entity 重锚已在 2026-12-08 落地**，见 §3b；v1 原文的「不做」已过时。）
- 道具释放（guard/frenzy/rewind）：`wasItemPressed()` 恒 false。

## 5. 指标（P2 步骤 8）

| 指标 | 定义 | 判据位置 |
|---|---|---|
| goal completion | 已到达目标格 / 拾取成功 / **命中（SHOOT/HUNT 现阶段）** / 目标消失（被吃/被打死） | 主判，oracle ≥80%、预测 ≥60%（**空间目标 PICKUP/DEFEND**；SHOOT/HUNT 命中即完成，击杀另计） |
| unreachable rate | A* 判不可达的次数 / 决策数 | <10% |
| transit deaths | 途中玩家死亡次数（`--no-dodge` 关闭躲弹时的参照） | 只记录 |
| ticks-to-goal | 目标出现到完成/失效的拍数 | 只记录 |
| C8 容差包络 | 污染后仍到达**原正确格**的比例 | 偏 1 格 ≥70%？当前 41.2%，**未达**（见 §5 下方） |

**C8 复合误差注入（`--c8 <shift|type|empty|deadline> --c8-arg N`，2026-12-08）**：68 局 / 臂，无敌人，
主判固定为「2×2 足迹覆盖原正确格」。读数：偏格 1 **41.2%**、2 **26.5%**、3 20.6%（基线 88.2%）；
换类 DEFEND / CARVE 与基线逐位相同（**空间目标类错免费**）；空集 **0%**；目标寿命 150 拍 42.6%、
300 拍 85.3%。⇒ 误差预算：**格级必须 near-exact（±1 格就开始崩）、召回不能丢集、目标寿命 ≥300 拍**。
详见 `experiments.md §238`。

## 6. 落点与命令

- 实现：`src/nn/goal-controller.ts`；单测 `tests/nn/goal-controller.test.ts`
- 地板面板：`tools/sim/goal-floor.ts` → `tmp/p2/floor.json` + `tmp/p2/floor.md`
- 复跑：`bun tools/sim/goal-floor.ts --stages 35 --seeds 2 --ticks 1200`
- C8 复合误差注入（本地，无敌人，68 局/臂）：
  `bun tools/sim/goal-floor.ts --stages 35 --seeds 2 --goals-per-stage 1 --ticks 3000 --c8 shift --c8-arg 1 --out tmp/c8-shift-1`
  （`--c8` 取 `shift|type|empty|deadline`，`--c8-arg` 为格数/类型/拍数；主判恒为覆盖**原正确格**）
- 调度层实验（只改重选间隔；completion 不可跨 δ 比）：`--predict-every 60|90|120`
- 预测臂（模型测试**必须带敌人**；无敌人是 OOD）：
  `bun tools/sim/goal-floor.ts --stages 35 --seeds 2 --goals-per-stage 3 --ticks 3000 --enemies --predictor <weights.json> --predict-every 30 --out tmp/p2-multigoal-d30-gated`
  报告内的 GoalToken/P1d 原始类直方图用来确认集合只含 gated 类型（CARVE/NAVIGATE/HOLD = 0）。

## 4b. 提前量命中概率（`lead.ts`，2026-12-10）

**口径**：不做 AI 前向模拟（用户 2026-12-10：那是作弊）。只用**敌人转向设置**估概率：

- `none` 档每 `NONE_TURN_MIN_MS + U(0, NONE_TURN_JITTER_MS)`（700–1600 ms）重掷方向，
  在「当前格可走的方向」上按 `rules.classicDirWeights`（down 3 / left 1 / right 1 / up 0.35）加权抽；
- 战术档（rookie…commander）`TACTICAL_INTERVAL_MS × (0.7…1.3)` = 3.5–6.5 s 一轮；
- 撞墙立刻重掷 ⇒「直行到撞墙的拍数」是硬上界（`straightRunTicks`）；
- 单发概率 `p = keepDirWeight ^ (tHit / 平均残值)`；`keepDirWeight` = 重掷时又抽回原方向的概率。

**实测的方向保持间隔**（`tmp/measure-turn-interval.ts`，40 局人类录像，n≈7.4k 次换向）：

| tier | n | mean | p50 | p10 |
|---|---:|---:|---:|---:|
| commander | 847 | 85 拍 | 65 | 17 |
| rookie | 2042 | 107 拍 | 77 | 27 |
| soldier | 2203 | 92 拍 | 68 | 12 |
| veteran | 2327 | 87 拍 | 65 | 12 |

⇒ 实战换向比配置周期（42–96 拍定时 + 5 s 战术轮）更频繁，且**短尾很短**（10% 在 12 拍内就换向）。

**门限实测**（1180 个 shoot 场景，同 catalog）：

| `LEAD_MIN_PROB` | t012 | t030 | t090 |
|---|---:|---:|---:|
| 0.45 / 0.6 | 77.5% | 67.2% | 65.1% |
| 0.9 | 77.8% | 66.9% | 64.8% |
| 0.99 | 78.8% | 70.2% | 68.5% |
| 1（现值：只接受「敌人物理上无法换向」） | 79.8% | 69.9% | 68.2% |

基准（固定 ≤10 拍硬门）= 80.0 / 69.9 / 68.2 ⇒ 概率门**只在 p=1 时是免费的**；放宽到 0.9，
新增的提前量射击就以「打空的弹锁住再开火 1–2 秒」的代价净亏 2–3pp（`fireModel='bulletCap'`）。
p=1 那批场景自身完成率 94%（116/123），故保留这一档。

**副产品（基建 bug）**：`tools/sim/scenario-run.ts` 的 `const s0 = ctl.stats` 是**对象引用**，
所以 `results.ndjson` 里的 `shots / invalid / unreachable / targetGone` 一直是 0
（历史报告里这些字段不可信；本文件所有结论都没用它们）。已改 `{ ...ctl.stats }`，
并新增 `leadShots / leadHits / leadProbSum` 三个标定字段。
## 4c. 开火数口径（引擎侧，2026-12-10）

`SimulationCombat.tryFire` 对玩家计数（`World` 字段，只读诊断、不进快照）：
`fireAttempts`（想开火拍）/ `fireBlockedCooldown` / `fireBlockedTurn`（换向被拒取消）/ `fireBlockedCap` / `fireDone`。
跑台另记判分窗口内全部玩家子弹与「先撞砖」数，目录记 `humanFrenzy`（该拍 `lastFire` 未变 ⇒ 狂暴弹幕）。

799 段 shoot / 1× 实测：请求 138,089 拍、冷却挡 97.66%、换向取消 81（0.06%）、弹数 0；窗口内 2,341 发
（先撞砖 18），**51.1 拍/枪 = 引擎冷却上限**。人类 3,114 发（窗口从人类首枪开始 ⇒ 首枪免费）+
40 发狂暴弹幕。⇒ **800 发缺口是窗口相位 + 道具弹幕，不是执行器能力**；shoot 的差距在命中率
（37.4% vs 60.1%），不要再加开火频控。决策：`DECISIONS §2026-12-10-fire-gate-attribution`。

**空放枪门（2026-12-10 默认 0.2）**：`rayHitsEnemy` 实测窗口内 55% 的枪射线上没有敌人（命中率 16.4%），
却占着 48 拍冷却。`--shoot-min` 扫描（1×）：0 = 3,102 枪/1,324 中/42.7%，0.2 = 2,015/1,391/69.0%
（对齐快照窗口）；旧窗口同步从 869/37.4% 升到 971/64.5%。⇒ `BLIND_MIN_PROB=0.2` 恢复为默认，
枪数降 35% 但命中数与命中率都升。决策：`DECISIONS §2026-12-10-shoot-empty-shot-gate`。

**2026-12-10 命中数优先（覆盖上条默认值）**：先补尾流——人类命中按 `hitOf` 追到整段录像，
跑台在 `budget` 末停 ⇒ episode 后空跑 ≤120 拍（HOLD、不开火）只补 `windowBullets` 命中；
0.2 门对齐命中 1,391→1,596。再扫门限/提前量：**`BLIND_MIN_PROB=0.02` + `LEAD_MIN_PROB=0.8`**
= 2,943 枪/1,721 中/58.5%/通过 599；0.03 门 1,716 中但命中率 60.3% 已 ≈ 人类 60.1%。
人类 3,114/1,871/60.1%；瞄准率 80.6% vs 80.1%、空放率 35.4% vs 38.6%，剩余差在枪数
（瞄准 1,502 vs 1,615），不再靠门限。决策：`DECISIONS §2026-12-10-hit-parity-tail-and-gate`；报告 §25。

**2026-12-10 横穿时机（`crossWait`，默认开）**：敌人矩形近边进入当前射线的拍 `tEnter` 减子弹飞行
`tFly` 得应等拍 `d`；`d∈[0.75,12]` 时四向取最近交会点，当前朝向持火、其他朝向先转；
`interceptTickAt(..., delay=d)` 验证有解 + `leadProbability` 排除撞墙。A/B：1,721→**1,724**
（+3，58.7%，通过 600，持火 23 拍）；全类只 shoot s2 +1。**不是主杠杆**：6,810 次触发仅 23 个
可等机会，人类空放命中主要来自近轴横穿；剩余 147 中在站位/选靶（g56 38 发死线 0 中）。
`--cross-wait 0` 复现旧臂。决策：`DECISIONS §2026-12-10-crossing-timing`；报告 §26。

### 4d 转向开火对齐与两发视野（2026-12-10）

**人类 64 段转向片段**（799 段 shoot 的 8.0%；s2 30 / s3plus 34）：261 枪/168 中（64.4%）、瞄准 144/117、
换向 70 次（58 段恰好 1 次）。执行器对齐口径（含窗口前首枪 + 尾流）：229/152（66.4%）、瞄准 124/108、
换向 53、26 段零换向。**命中率已高 2.0pp，缺口是枪数 32 发与换向 17 次。**

- 转向优势 `SHOOT_TURN_ADVANTAGE=1.2`：四向 `blindScoreFor`，另一方向 ≥ 当前 ×1.2 且当前可开火 ⇒ 先转；
  799 段 1,724→**1,738**（59.5%，通过 604），全类 1,565→1,569。
- 两发视野 `futureLeadScore`：冷却 `nextFireInterval/TICK_MS` 后用 `interceptTickAt(delay)` +
  `leadProbability` 检查另一方向是否仍有预判解；有 ⇒ 门槛 ×1.25（先打当前），无 ⇒ ×0.9（更愿意转）。
  1,738/605，**命中数中性、通过 +1**；更强档 1,731，否决。
- 距离/密度：密度 0 辆 32–38%、1 辆 73–81%；距离 2–10 格 60–94%、10+ 格 32–40%。10 格外降权
  实测 1,728（-10），**否决**；`max` 已隐式覆盖“车道内有敌”，单独密度项无空间。
- up 过射（turn64 94 枪/47 中 vs 人类 79/49）是语境，不是全局方向偏差（全局 up 38.3% / left 37.6% /
  right 40.6%）。下一步：多目标选靶切换，26 个零换向片段作验收集。

证据：`reports/scenario-turnfire-20261210.md`；`DECISIONS §2026-12-10-turnfire-two-shot`。
- **SHOOT 站定不闪避（2026-12-10，默认）**：`applyDodge` 在 `GOAL_SHOOT` 时早退。799 段 shoot
  1,738→**1,766** 中（59.6%，通过 612），全类 1,570→**1,577**，0 死亡；HUNT/PICKUP/NAVIGATE 保留 dodge。
  全局关 dodge 全类 1,589 更高，但超出本轮范围，未采纳。g54 是“站位上被打死重生”，g55 人类 20/21 发
  是狂暴弹幕，二者都不是选靶能修。决策：`DECISIONS §2026-12-10-shoot-no-dodge`。
- **shoot 阶段总结（2026-12-10 收尾）**：官方跑台 2,961 枪/**1,766 中（59.6%）**/通过 612（旧默认
  1,738/604）；对齐分析 2,961/1,771，差 100 中 = 瞄准 −39 + 盲射 −61。瞄准率 78.6% vs 人类 80.1%、
  盲射 37.8% vs 38.6%、s3plus 56.4% vs 56.3%（持平）。64 段转向片段 231/154（66.7%）vs 人类
  261/168（64.4%），但少 30 枪、25 段零换向。玩家受击 56 枪（旧 dodge 臂 89）、0 死亡。
  **准度已追平，缺口是枪数与零换向；下一步站位生存/多目标选靶，不再调距离或密度。**
