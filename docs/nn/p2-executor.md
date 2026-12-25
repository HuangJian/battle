# P2 执行器：goal-conditioned controller（v1 设计笔记）

> 归属：`plan/spatial-goal-set-policy.plan.md §5.3` P2 步骤 3/8。本文只写**这一层**的契约与判据；
> 阶段门/预注册仍以 plan 为准。决策索引：`DECISIONS §2026-12-08-goal-controller-v1`。

## 0. 代码布局（2026-12-10 拆分，行为零变更）

`src/ai/rule/index.ts` 曾是 1,580 行的单体文件，按模块拆到 `src/ai/rule/`；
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

## 1. 为什么不用旧的 `src/ai/rule-executor.ts`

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

- 实现：`src/ai/rule/index.ts`；单测 `tests/nn/goal-controller.test.ts`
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

<!-- cleanup-archive 2026-12-19 -->

## §2026-12-08-p2-oracle-arrival-pass
- **背景**：v1 执行器（§aa42efd9）早先地板 16.2% / 49.5%，一直未到 plan §5.3 的 oracle ≥80% 门。
  复查 prereg 原文发现口径被错配：oracle 明确「**只用短前瞻**、确定性目标（到达格/拾取）」，
  而面板取的是 30+ 格跨图目标。**纠正口径，不降门、不改阈值**。
- **读数（真机）**：目标采样改为 **6–12 格** + 离边界 ≥2 格 + `isPassable` 可站立后——
  - oracle 臂（不凿墙）：186 局，**completion 91.4%**、**不可达 8.6%** ⇒
    两条门（≥80%、<10%）同时过。
  - 凿墙压力臂（CARVE 按 plan 只作软参照）：204 局，completion 87.3%、不可达 12.7%。
  - 长程压力（不进门）：远目标 65.6% / 51%，属长程规划独立题。
- **决定**：① 把「短前瞻 oracle 到达臂过门」作为**阶段目标**提交；② 控制器本轮不动
  （v1 的固定 13 拍保持闸仍是最佳，尝试过的 v2「进格决策一次」7.6%、sticky intent 20%、
  「先对齐再走」1.4%/0% 全部更差，已回退）；③ 面板新增 `--goals-no-carve` 双臂，可按口径复跑。
- **被否决**：把门从 80% 降到 50% 来「宣布过门」（错的是采样口径，不是门）；把长程压力臂
  当 oracle 门（违反「短前瞻」原文）；继续堆 v2 重构（三轮实测更差，先记录原因再改）。
- **未覆盖（不得声称完整 oracle 确认）**：「拾取」目标臂未测；预测臂（P1d 输出→GoalToken）未开始；
  带敌人臂未跑。下一步按此顺序，每完成一个阶段目标再提交。
- **落点**：`tools/sim/goal-floor.ts`、`docs/nn/p2-executor.md §3b`、
  `reports/p2-executor-floor-20261208.md`（reports/ gitignore，本机）。

## §2026-12-08-p2-three-arms-pass
- **背景**：用户要求三件事一起做完再一起提交：① oracle 拾取臂；② 带敌人臂；③ P1d 预测接执行器。
- **读数（186 局/臂）**：拾取 **100%**（注入道具、判真被吃掉）；带敌人 **91.4%**（9 局掉命，
  完成率不掉）；预测 **100%**（云 job `678d3e4cc32fce8a` 的完整 P1d fold0 权重，torch/cuda-dp 328s）。
  oracle 到达臂仍为 91.4% / 不可达 8.6%。预测目标的平均距离 **23.82 格**，非平凡目标（≥6 格）
  completion 也 100% ⇒ 不是「模型只预测脚边」的假阳性。
- **决定**：① 三件事做完一并提交，不再逐项提交（用户口径）；② 预测臂走「Python 常驻预测服务 +
  TS 编码观测」的桥，不在 TS 重写 U-Net（几何对账由 parity 工具负责）；③ `--export-weights` 给双腿
  都加，保证 job 被哪条腿领走都有权重产物；④ 面板加 `predDistMean` + 非平凡目标双护栏。
- **被否决**：① 用本机 24 局×3ep 小模型的 93.5% 判门（目标平均仅 2.1 格，假阳性）；② 8 局×2ep
  更小模型的 32.3% 判门（模型未训练够，不是机制问题）；③ 本机硬跑完整 fold0（7 分钟才 ep1，
  超 10 分钟闸，已掐并转云）；④ 单独提交某一臂（用户明确要一起）。
- **仍未覆盖（不得声称闭环全部确认）**：预测臂每次只注入一个目标（非多槽 set 仲裁）；A1 entity 重锚
  未接；带敌人 + 预测的组合臂未跑。这三项是 P2 后续，不是本次已确认范围。
- **落点**：`nn-training/probes/p1d_predict_server.py`、`probes/p1c_common.py --export-weights`、
  `probes/p1c_v2_goal_action{,_paddle}.py`、`tools/sim/goal-floor.ts`、`docs/nn/p2-executor.md`、
  `reports/p2-executor-floor-20261208.md`（gitignore）。

## §2026-12-10-human-completed-goal-replay
**做法**（`tools/sim/human-replay/human-goal-replay.ts`）：从人类 121 局里只抽**人类确实完成**（到达/命中/击杀）的
目标片段；把注入拍的人类世界整包克隆（`cloneWorld`，含 `rngState`），只注入**这一个**目标，预算 =
人类当时用掉的拍数（`settleTick - injectTick`），完成判据与人类臂逐字一致。关键严格化：实体目标只认
**注入后开火**的子弹命中（按 `bullet_fired`→`enemy_hit.bulletId` 归因），快照里在飞的旧弹命中不算。

**读数**（x121 × 2,000 拍；每类 ≤150，HUNT 复测 n=334）：DEFEND 93.3% · PICKUP 60.9% · CARVE 81.3% ·
NAVIGATE 81.3% · SHOOT **33.6%**（n=125）· HUNT **26.9%**（n=334）。

**三条结论**：
1. **面板的 SHOOT 0.6% / HUNT 0.5% 主要是口径，不是能力**：同一执行器在目标被固定住的片段里能到
   33.6% / 26.9%。面板里每个子弹标签的 `matchKey` 都带新的 `cell26` ⇒ `sameGoal` 判新目标 ⇒ 顶掉
   （顶掉率 22.5%，A1 失效 7,974）；人类自己的顶掉率也有 74%。Stage 1 要修的是**目标身份**（按敌人
   锚，不按子弹格）与**最小承诺**，不是继续加瞄准规则。
2. **执行器会把「旧弹命中」当成自己完成**：`checkHit` 只看跟踪目标 hp/命中数，分不清弹是谁打的。
   片段台上表现为目标被提前弹掉、后半段 HOLD；测试台按固定目标重新注入后 SHOOT 11.2% → 33.6%。
   面板侧不修也不影响读数（12 拍后总会再注入），但**固定目标任务**必须重注入。
3. **HUNT 站位**：只在「更好的命中面就在 ≤2 格」时才为站位放弃当前一枪（旧口径对远距离也等站位，
   实测整段走位一枪不发）。n=150 时「完全取消站位、直接追」+2 球属噪声，已回退保留站位。
   剩余 SHOOT/HUNT 超时局 49–63% 全程 0 发；人类侧很多完成是**边导航边顺手一枪**（标签按子弹生成），
   单目标重放是下界，不是人类真实调度。

**产物**：每片段同时记录人类逐拍轨迹（位置/朝向/开火）供对照；失败样本带执行器逐拍 trace
（`--trace N`）。**证据**：`tmp/hgr-2k-line`（SHOOT/HUNT）、`tmp/hgr-chase400`（HUNT n=334）、
`tmp/hgr-an`（人类路径对照）、`tmp/x121-ctl-v2`（面板 11.8% 复测）；`bun run check` 见交付记录。

## §2026-12-10-scenario-catalog-and-pool
**工具**（`tools/sim/`）：
- `scenario-catalog.ts`：两遍扫描人类局。① 记候选（起点/预算/目标），② 重放到起点拍 `cloneWorld` +
  `Bun.gzipSync` 写 `<out>/<class>/<tier>/<id>.json.gz`。场景 = 快照 + 目标集 + 成功判据 + 人类预算。
  五类：pickup（道具进 K=3/5/7/10 格 → 拾到）· hunt（最后 N=1/2/3 敌 → 清场）· shoot（人类命中前
  T=12/30/90 拍，清掉在飞玩家弹 → 新弹命中同敌）· navigate（整段不开火的走位 → 足迹到格）· carve
  （连续开墙 M=1/3/6 → 这些格无砖）。
- `scenario-run.ts`：父进程把文件轮询分片给 **K 个常驻 bun worker**（stdin 收任务、stdout 回一行 JSON，
  不为每个场景冷启动），`windowsHide: true`；报告按 class×tier 出成功率/完成拍/失败原因。
- `scenario-common.ts`：快照/World 重建、足迹判据、成功判据的共享契约。
- **坑**：`genId()` 是进程级单调计数器，两遍扫描在同一进程里跑会让第 2 遍的实体 id 整体漂移（pickup 按
  id 找不到道具、shoot 找不到敌人，1,557 候选只写出 480）。修法 = 每局重放包一层
  `withFrozenIdCounterForDiagnostics`（只用于诊断克隆）。

**基线**（x121，1,656 场景，8 workers ≈ 2s；dodge on，replan 30）：
| class | tier | n | ok | rate |
|---|---|---:|---:|---:|
| pickup | k03/k05/k07/k10 | 7/39/22/27 | 7/28/17/18 | 100/71.8/77.3/66.7% |
| navigate | d-near | 50 | 39 | 78.0% |
| carve | m01/m03/m06 | 137/51/16 | 83/13/4 | 60.6/25.5/25.0% |
| shoot | t012/t030/t090 | 400/400/395 | 173/137/181 | 43.3/34.3/45.8% |
| hunt | n01/n02/n03 | 12/15/85 | 3/5/3 | 25.0/33.3/3.5% |

**读出的问题（下一步的靶子）**：
- pickup 剩余失败是「比人类慢几拍」：转弯闸门 + 绕 2×2 足迹，不是卡死；replan 12/20/30/45 结果逐字相同。
- carve 的慢常常是**被敌车顶住**（g119 白等 30+ 拍）。已加最小规则：下一步 2×2 足迹被敌车占住 ⇒ 开火
  清路（不站定、不绕路，`tests/nn/goal-controller.test.ts ⑤`）；成功率 ±0，n03 略升。
- hunt n03 的 26/85 是 `state_end`（基地被拆）：注入集合只有 HUNT，执行器不管基地 ⇒ **Stage 2 的
  DEFEND/HUNT 仲裁**问题，不是单目标执行器能修的。
- shoot t012 失败是物理下界：清掉在飞弹后要在 12 拍内「开火 + 弹飞到命中」。
- 多目标同类场景按**离玩家近的先**注入（carve/hunt），比按标签序稳（hunt n02 0→33.3%）。

**用法**：`bun tools/sim/human-replay/scenario-catalog.ts --labels tmp/goal-labels-v2-x121 --ticks 2000 --classes pickup,shoot,navigate,carve --out tmp/scenarios-x121`；hunt 要 `--ticks 12000`。跑台：`bun tools/sim/human-replay/scenario-run.ts --catalog tmp/scenarios-x121 --workers 8 [--class pickup --trace 5]`。
