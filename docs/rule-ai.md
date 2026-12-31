# Rule AI — 规则目标层 + 执行器

> 正式名称：**Rule AI**（与 `src/ai/god/` 的 **God AI** 并列）。
> 以前的口头说法「规则目标 + 执行器」「纯规则目标」「规则臂」都指本文这套东西，文档与提交信息统一用 Rule AI。

## 一句话

Rule AI 读 `World`，先定一个**有具体格子**的目标（打谁 / 守哪 / 捡哪），再让 `GoalController` 把玩家开过去并执行。
两段式：**上层目标层**（实现 `goals/goal-planner.ts`，经根门面 `auto-goal.ts` 导出）与**下层执行器**
（实现 `exec/controller.ts`，经根门面 `controller.ts` 导出）。它不训练、不搜索、不评估候选动作，
只在当前局面选一个目标；所有决策都是可解释的规则。

God AI（`src/ai/god/`）走另一条路：生成候选动作 → 打分 → 选一个。两者并列，互不 import（除只读的 `World` 契约）。

## 目录（`src/ai/rule/`）

依赖单向：`contracts → core → predict → nav/survival → goals → exec`（边界由 `tests/nn/rule-ai-module-boundaries.test.ts` 钉住，allowlist = 0）。
根路径保留兼容门面（旧 import 不变）；`dodge-l0.ts` 原位不动（独立 L0 闪避，只 import `../perception`）。

| 目录 | 文件 | 职责 |
|---|---|---|
| 根门面 | `index.ts` | 对外门面：目标枚举、`GoalController`、冰期编排、调度层 |
| | `auto-goal.ts` `freeze.ts` `controller.ts` `pathing.ts` `types.ts` `goal-set.ts` `goal-shoot.ts` `tuning.ts` `goal-*.ts` `aim.ts` `threat.ts` `predict.ts` `lead.ts` `grid.ts` `seal.ts` `shot-model.ts` `fire-route.ts` `motion.ts` `base-threat.ts` `defend-threat.ts` `dispatch.ts` `tracking.ts` | 兼容重导出（实现已归位到下列子目录） |
| `contracts/` | `types.ts` `options.ts` `tuning.ts` `goal.ts` `goal-set.ts` | 目标枚举/契约、分组选项与默认值（`resolveRuleEnv()` 是唯一 `process.env` 读取点）、全部魔法数、canonical 序 |
| `core/` | `grid.ts` `shot-model.ts` `seal.ts` `base-threat.ts` `goal-geom.ts` `distance-field.ts` `memo.ts` `breakable.ts` `base-intercept.ts` `bullet-intercept.ts` | 纯几何/物理核心（`shot-model` 为开火命中预测唯一物理核心：真实炮口出生点、精确本拍弹速、逐拍离散、6px AABB、先地形后坦克；`memo.ts` 为模块级派生缓存统一工具（P8a：键 = tileMap 身份 + revision + 附加键，定长有界、零分配 get/set）；`breakable.ts` 可拆地形统一口径；`base-intercept.ts` / `bullet-intercept.ts` 在飞敌弹对消几何） |
| `predict/` | `threat.ts` `lead.ts` `predict.ts` `aim.ts` `fire-route.ts` `safe-entry.ts` `stance-eval.ts` `south-strike.ts` `duel-timing.ts` | 敌人运动/命中解/威胁/安全切入/站位评估等纯预测；`south-strike.ts` 汇聚南下/底行直击底层几何判据（`bottomRowLaneThreat` / `downLaneFiringThreat` / `southLanePriorityThreat`）；`duel-timing.ts` 枪口弹带逃逸 / 热弹带回踩几何原语 |
| `nav/` | `navigation.ts` `pathing.ts` `motion.ts` `ice-corridor.ts` | 唯一 `findPath` 调用点（`navigation.ts`）、路径成本/缓存/`chooseAim`/`replan`、微观动作；`ice-corridor.ts` 冰面横向走廊换轴规划 |
| `survival/` | `survival.ts` `proposal.ts` `base-seal.ts` `base-intercept.ts` `evade.ts` `ice-commit.ts` `dodge-proposal.ts` `corner-unlock.ts` | 机动仲裁：独立 `MoveProposal` + 优先级投票、`cancelFire` OR、仲裁后物理安全门 |
| `goals/` | `goal-planner.ts` `target-priority.ts` `freeze-goals.ts` `goal-shoot.ts` `shoot-stance.ts` `goal-pickup.ts` `goal-defend.ts` `defend-threat.ts` `goal-base-alert.ts` `goal-threat-score.ts` `goal-opening.ts` `goal-identity.ts` `goal-normalize.ts` `mid-lane.ts` `pickup-policy.ts` `south-strike.ts` `south-lane.ts` | 上层目标编排（`planGoals` 唯一入口；`rankTargets` 单一 tier 总排序；选位器 `shoot-stance`）；`south-strike.ts` 是南下直击威胁规则家族唯一入口（判据/深南/回防查询），`south-lane.ts` 只保留响应战术并兼容重导出 |
| `exec/` | `controller.ts` `controller-state.ts` `controller-delegates.ts` `goal-runtime.ts` `goal-feed.ts` `stance-selector.ts` `fire-control.ts` `drive.ts` `step-guards.ts` `super-items.ts` `dispatch.ts` `tracking.ts` | 执行器 tick 管线/状态提交/兼容访问器 + 运行期策略（`exec/controller.ts` 1381 行，2026-12-31 实测；`≤ 1000` 仅为历史目标。P8b 已把 `goals/goal-planner.ts::inferGoalsInner`（原 2034 行）与 `exec/drive.ts::driveImpl`（原 1397 行）拆为同文件私有子函数 + 短编排器，行为 0 差异） |
| 根 | `dodge-l0.ts` | L0 保命层（弹道逼近时改判移动；缺省关，`--dodge` 打开） |

选项：`contracts/options.ts` 按模块分组（`ExecutorOptions` / `CombatOptions` / `NavigationOptions` / `SurvivalOptions`
聚合为 `GoalControllerOptions`，另有 `AutoGoalOptions` / `FreezePolicyOptions` 与各默认表）。
D1 A/Q1 A 已物理删除 47 个退伍历史实验开关（清单与保留理由见 `DECISIONS.md` §2026-12-18-rule-ai-retired-options）；
2026-12-31 再物理删除 7 个在 `src/ai/rule/` 内零读取的字段：`shootEntryFreshWindow`、`shootPickNorthW`、
`shootPickForwardW`、`shootPickUpperWalk`、`shootPickFutureW`、`shootPickMuzzleAllow`、`baseShooterFirst`；
P7 批次 0 删除 4 个只有注释/panel 预设、无真实读取点的字段：`shootEntryClearBase`、`shootPickNowW`、
`shootPickLaneW`、`defendCover`；P7 批次 1 按「无 tools/tests 调用方 + 缺省/panel 值结构等价」退役 16 个字段并把值内联为常量：
`shootRelocateMargin`、`shootBrickNorthVal`、`huntRadius`、`pickupQuietBase`、`shootOpening`、`shootLosNorthDirect`、
`shootPosHoldAlign`、`shootPosHoldTransitFire`、`shootSideLosW`、`shootLosSteelVal`、`shootLosShortlistN`、`turnFireMinProb`、
`baseThreatCells`、`densityRadiusCells`、`lateRem`、`earlyRem`
（下文历史段落中的旧名字仅作记录；逐字段读数与结论见 `docs/rule-ai-decisions.md` 2026-12-31「P7：C 类 241 字段全量消融筛选 + 批次 1 退役」总表）。
现役与有单测覆盖的开关保留。

调用方 import 门面：`import { GoalController, inferGoals } from '../../ai/rule'`。
（`src/nn/` 只剩策略网络与训练侧：obs / 动作空间 / 掩码 / goal 语料导出。2026-12-12 之前这套代码住在
`src/nn/goal/` 与 `src/nn/goal-controller.ts`，现在整体迁入 `src/ai/rule/`，不留兼容层。）

## 数据流

```
World ──► planGoals(world, opts)（inferGoals 适配器）──► GoalTokenLike[] ──► GoalController.setGoals()
                                                                              │
                                 每 tick: drive() 出 BaseMove 草稿 → arbitrateSurvival()（proposal 投票）
                                 → 单点提交 moveDir/heldDir/moveSrc → getMoveDirection() / isFiring()
                                                                              ▼
                                                                        Simulation（唯一的 World 写者）
```

- 上层每 `every` 拍（面板缺省 12）重算一次；签名不变不重注入。`planGoals` 是 normal/freeze/endgame 唯一编排入口，
  `rankTargets` 是普通目标排序/威胁分级的唯一入口（`base_now > defend > base_ahead(带门控) > south_lane > close > general`，
  保留 `GoalTokenLike.priority` 最优先）。
- 下层执行器按 canonical 槽序执行；目标失效会弹槽。全部弹空 = `HOLD`。
- 机动：`survival/survival.ts::arbitrateSurvival` 是唯一 `moveDir` 仲裁入口；`drive` 只出 `BaseMove` 草稿，
  `exec/controller.ts` 单点提交状态。
- 上层与下层都不碰 `World` 以外的状态，随机只走 `world.rng`。
- **目标层注入有两条路径（本轮不合并）**：① 玩家自跑 / 满池评估 / 游戏内代驾走 `exec/goal-feed.ts`（`GoalFeed` 状态契约，
  `PANEL_GOAL_OPTIONS`；SHOOT 状态经独立 `shootPrev` 回传，其余分支 `prev` 语义与满池基线一致）；② 守卫等非玩家坦克走
  `src/ai/RuleAIInput.ts::plan()` + `PANEL_GUARD_GOAL_OPTIONS`（2026-12-24 位置 SHOOT 前的旧快照）。② 的 33 个字段绑定
  `bun run freeze:check` golden `e963eb04…`，P7 将其列为 B 类冻结不可动；统一两条路径需按新纪元三件套更新 golden，另开任务。

## 怎么跑

```bash
# 202 局整局面板（缺省配置 = 当前交付版）
bun tools/sim/human-replay/auto-goal-game.ts \
  --replays nn-demo/human-classic35-hard-x202.ndjson --jobs 8 --out tmp/agg-rule-x202

# 从长 SHOOT 段前 15 拍接管，跑到关卡终局（x202 胜率口径；分母 = 有 ≥1000 拍长段的局）
bun tools/sim/human-replay/long-shoot-cmp.ts \
  --games 202 --jobs 8 --min-len 1000 --back 15 --until-end --first-only --tail 2400 --out tmp/ls-win

# 单局逐拍打印
bun tools/sim/human-replay/auto-goal-game.ts --trace 52

# 阵亡现场对比（人类 vs Rule AI）
bun tools/sim/human-replay/auto-goal-death-cmp.ts --out tmp/death-cmp

# Rule AI 接管人类录像最后 500 拍，与人类表现对齐
bun tools/sim/human-replay/last100-cmp.ts --games 202 --jobs 8 --tail 500 --out tmp/last500

# 导出 Rule AI 接管人类录像 g61 最后 1000 拍录像，供用户分析 Rule AI 的问题，优化对齐策略
export GAME_ID=61 && \
export TAIL=1000 && \
bun tools/sim/human-replay/last100-cmp.ts \
  --games 202 --jobs 1 --tail $TAIL \
  --out tmp/replays --trace-game $GAME_ID \
  --replay-out "reports/replays/g${GAME_ID}-t${TAIL}-rule-takeoff.replay"

# 导出 Rule AI 接管人类录像最后 2000 拍，人类能赢但是 Rule AI 告负的录像，供用户分析 Rule AI 的问题，优化对齐策略
bun tools/sim/human-replay/last100-cmp.ts \
  --games 202 --jobs 8 --tail 2000 --replay-filter worse \
  --out tmp/last100 \
  --replay-out reports/replays

# 关卡 × seed 整局评估（本机常驻 bun worker 池；--policy god --local-pool 为同口径对照臂）
bun tools/sim/eval-course-ckpt.ts --course nn-training/levels/classic35.jsonc \
    --policy rule --games 2100 --seed0 1 --jobs 8 --out tmp/rule-hard-x60.jsonl
```

`--policy rule` 走 `tools/sim/export-eval-game.ts` 的 Rule AI 分支：执行器选项与目标层参数
缺省 = 上面板缺省（`auto-goal-game-run.ts::makeCtl` / `auto-goal-game.ts` parseArgs），
每 12 拍重算 `inferGoals`、签名不变不重注入。god 臂加 `--local-pool` 后两臂同进程口径，
配对比较（CRN 同关同 seed）。

当前读数（x185，人类录像开局起跑）：**缺省 129 胜 / 185（69.7%）**，基地被拆 39，命尽 12（阵亡 222 次），超时 5；
对照人类同世界 175 胜。2026-12-13 接手后两处改动都进了缺省：**基地挨打 120 拍回防窗口 + 告急守位 6 格**
（122→126 胜、拆 44→40）与**顺路开火横向 0.75→1.0 格**（126→129 胜、拆 40→39）；
倒数 100 拍面板逐项不变（192 胜 · mean 138 · HUNT 开火拍 31.5%→32.4%）。细节见下文「接手：回防窗口」。

### HUNT 的定义与切换（用户口径 2026-12-13）

> **HUNT = 与敌人追逐厮杀**：可能是基地安全时的中局近身绞杀，也可能是基地受威胁时到处救火，
> 还可能是终局清场。**HUNT 没有位置目标**——目标永远是「哪辆敌车」，所以不存在「走到位」这种完成条件；
> 只有「打掉」或「它不再构成威胁」才会换目标。位置只是执行器为「打到它」挑的站位（`stanceCell`）。

**多槽 HUNT 的正确形态（2026-12-13 下午修正）**：规则 3 早期实现是「无界追加 HUNT 槽」——实测
接管臂 112 胜（无界 2 槽）/115（3 槽）vs 122，执行器弹槽 12.6→16.1 次/局（+28%）。原因：队列里的
次要目标也要吃 `setGoals` 清路径，杀一个就多弹一次槽。改成**只给「真正要拆家」的车排队**
（`multiHuntBand = 6`：只有敌车 dBase ≤ 6 才进追加槽）后：接管臂 **127 胜（+5）· 基地被拆 39（−5）**，
弹槽 13.4（几乎不变）；整局 60 局 36→37、阵亡 81→68。**缺省 = `multiHunt=2` + `multiHuntBand=6`。**

HUNT 期间切换 goal / target 的五种情形（实现见 `auto-goal.ts` + `tracking.ts`）：

| # | 触发 | 动作 |
|---|---|---|
| 1 | **目标被击杀** | 立刻重规划新目标集（shoot / pickup / defend / hunt），不等 12 拍决策周期 |
| 2 | 目标移动后**不再有威胁基地的敌人**（`baseThreatTank === null` 且无车压向基地） | 立刻重规划（同上四选一）；这也是 SHOOT 重新开段的入口 |
| 3 | **更多敌人威胁基地或靠近玩家** | HUNT 延续，但**目标优先级切换**：按威胁分（离基地近 / 裸奔弹道 / 能直射 / 贴身）重排，主目标死后直接弹到下一辆 |
| 4 | 掉落**极高价值道具**（freeze / fence / bomb），且能在基地被击毁前赶到 | goal 切 PICKUP（`priority=1`，先于 DEFEND/HUNT） |
| 5 | 基地安全、场上有其它道具 | **边 HUNT 边 PICKUP**：目标集里同时给 PICKUP 与 HUNT（先顺路拿，拿完回 HUNT） |

「立刻重规划」的实现：`TrackingIO.replanPending` 由 `advanceGoal`（击杀 / targetGone / invalid / unreachable）
置位，注入循环每拍检查 `ctl.consumeReplan()`，命中就当场重跑 `inferGoals`，不再等 `every=12`。

### DEFEND 定位（用户口径 2026-12-13）— 状态标记，不是目标格

> DEFEND 表征**基地处于威胁中的游戏片段**。它**没有目标格**；所有正在威胁基地的敌车都是 defend target，
> 按威胁程度排优先级。DEFEND 期间**必须叠加 HUNT**，由 HUNT 指引底层执行。

**切换规则（`defend-threat.ts::isDefendThreat`，与标签同源的唯一实现）**：

| # | 判据 | 实现 |
|---|---|---|
| c1/c2 | 站在能直射基地/环墙的格上，或 4 邻格里有这种格 | `onFiringPosition` |
| c3 | A* 走格数 ≤ 6（环墙为 0，不穿砖/钢/水） | `buildDefendField` 多源 BFS |
| c4 | 当前朝向到基地/环墙**正好隔 2 块砖** | `bricksAhead`（钢 ⇒ 永假） |
| c5 | **底行**（车身压最底两行）· 炮口朝东/西（或 `lastHorizFrame` 在 100 拍内）· 沿子弹那一行到基地/环墙**没有钢** | `bottomRowLaneThreat`（砖不算隔离；历史方向两个水平方向都扫） |

五条是**并集**。c5 是用户口径（2026-12-14）：底行游走车在环墙还在时就该进 DEFEND，
别等它把墙打穿——x202 的 g154 就是这么输的（k≈340 主目标是北面的 611）。实测窗口 192 不变、
整局 130 → **131**。旧版的「曼哈顿 ≤6 且 `not_aligned`」兜底与 12 格半径门都已去掉
（语料标签本来就没半径门：并集 25.6% vs 24.1% vs 带门 12.1%，185 局）。

**目标集形态**：一个 `DEFEND`（`targetKind:0`、`cell:-1`）+ 每辆威胁车一个 `HUNT`（`defend:true`），
按 `threatScore` 排序，最多 4 槽。执行器 `resolveGoal` 跳过无格 DEFEND；HUNT 的站位由
`defendStanceCell` 限制为「现在能打到它、且不比它更远离基地」的基地带格。

**威胁分**：v1 沿用 `threatScore`（离基地近 / 裸奔 / 能直射 / 贴身）。候选因子与拟合读数见
`DECISIONS §2026-12-13-rule-ai-defend-marker`：基地因子能解释约 45% 的人类选择，其余是「离玩家近 + 补刀」。

**口径限制**：c4 走格心射线，不是 4px 弹丸带；语料标签仍是 v2（与并集差 1.5pp），改标签器需要
`labelVersion` 升版 + 重导，另开实验。

### SHOOT 定位（用户口径 2026-12-13）— 狙击**位置**，不是打击目标

> SHOOT 是在**安全位置**、**基地无威胁**时对**游荡敌人**的远程狙击。**没有特定的打击目标**：哪个敌人进入
> 火线能打到就打它，**打到就是赚到**。SHOOT 的目标是**据守的位置**，不是某个敌人，**也不会因为击杀敌人而结束**。

结束 SHOOT 只有以下四种变化：

| # | 触发 | 转向 | 规则层判据 |
|---|---|---|---|
| 1 | 有敌人即将打基地 | **DEFEND + HUNT** | `defendThreats` 非空（四条并集，见 `§DEFEND 定位`）或 `baseThreatTank` 成立 |
| 2 | 玩家被敌人火线覆盖、无对枪优势 | **HUNT**（闪避保命） | `enemyLaneCovers(敌, 玩家格)` 命中 ⇒ 不站 |
| 3 | 有高价值道具掉落且在安全前提下可达 | **PICKUP** | `PICKUP_FIRST_TYPES`（freeze/bomb/fence）在半径内且道具格不被炮口覆盖 |
| 4 | 敌人多数聚集到远方角落、当前狙击位将长时间没有目标 | **HUNT 转场**（朝最逼近基地的那辆 / 敌人聚集处去），到位后有人进火线就开新的一段 SHOOT | `expectAtCell`（未来 `shootHorizon` 拍**走进本位火线**的敌车数）< `shootExpectMin` ⇒ 立刻转场；**不是「发呆 N 拍」计时** |
| 0 | （前提）基地要**安静** | 不站定 | 任何敌车 `dBase ≤ shootQuietBase`（12）⇒ 不站（否则站定会放敌人过去拆家） |

- **开局找到合适的 SHOOT 站位非常重要**；**按场上敌人 / 道具分布转换目标状态更加重要**。
- **SHOOT 打不好 ⇒ DEFEND 压力大 ⇒ 胜率上不去**（这是训练侧排序：先把狙击位与状态转换做对，再谈别的）。
- **换位看预期，不看计时**：`goal-shoot.ts::expectAtCell` = 「现在就能打中（1.0）+ 未来 H 拍内**走进我的
  火线**的敌车（一辆 1.0；只隔 ≤4 格砖的火线格 0.5）」。
  - **「走进火线」按 BFS 走格数算，不数直线距离**（用户 2026-12-13 纠正）：`laneWalkDist` 从我的火线格
    多源 BFS，砖/钢/水按敌车的实际路径绕——曼哈顿距离会把「隔一堵钢墙的 3 格」算成能来。格数 ÷ 16 拍/格
    （balanced 敌车 3.75 格/秒）折成拍。
  - **只数还在我外侧的车**（用户 2026-12-13 第二次纠正）：「『之间』就相当于已经绕过我了」——一辆车
    已经比我更靠近基地，它在往里打，归 DEFEND/HUNT，不算「会进我火线」，否则 AI 会对着拆家的方向站桩。
- **两档阈值（滞回）**：新开一段要「短窗口真的够热闹」（`shootHorizon=120` 拍、`shootExpectMin=0.9`）；
  **据守中**用更长窗口 + 更低的门（`shootHoldHorizon=240` 拍、`shootHoldMin=0.5`）。标定（40 局人类录像）：
  SHOOT 拍在 240 拍窗口下预期 p10 **2**、≥0.5 占 98.1%；**人类段内最小**只有 7.9% 会掉到 0 —— 人类会站在
  「120 拍暂时没车」的低谷里，但不会站在「4 秒都没车」的死位。只用 120 拍的门续约 = 把低谷误判成转场
  （接管首段 p50 36 vs 人类 300）。
- **狙击位在基地带内**：`shootStandMaxBase=16`。整局面板（60 局，长据守）：上限 20 = 25 胜 / 基地被拆 21，
  **16 = 36 胜 / 17**（无 SHOOT 站定基线 34）。远于 16 格回防太慢，站得再准也不划算。
- **开段可能要清火线**：火线里只隔 ≤4 格砖的格子在预期里按 0.5 折算（先花几发凿开就能打）。
- **站位由 HUNT 决定，不自己远征**（185 局实测）：自选「远处狙击位」并站过去 = 击杀 p50 从 20 掉到 10、
  基地被拆从 48 涨到 99；改成「预期不足 ⇒ 交给 HUNT 追，追到位再站」后 60 局回到 38 胜 / 基地被拆 13。
  规则层只决定**什么时候站、什么时候撤**，不决定「跑到哪一格」。

> **2026-12-24 自跑预设口径**：交付自跑 `PANEL_GOAL_OPTIONS` 已恢复位置据守 SHOOT（`shootStand:true`、`shootMode:'spot'`、`shootAlignTakeoverOnly:false`，选位走真实可发射 `pickLosStance` 而非纯 `expectAtCell`），守卫非玩家走 `PANEL_GUARD_GOAL_OPTIONS` 旧快照保持 freeze golden 不变。自跑注入器为 `src/ai/rule/exec/goal-feed.ts`（SHOOT 状态走 `shootPrev` 回传，非 SHOOT 分支 `prev` 语义与满池基线一致）。机制口径与验收基线见 `docs/rule-ai-decisions.md` 2026-12-24 位置型 SHOOT 条目。

实现：`src/ai/rule/auto-goal.ts` 的 `shootStand` 分支（目标 = 25×25 顶点格，`targetKind:1`）+
`goal-shoot.ts::expectAtCell` / `laneWalkDist` + 执行器 SHOOT 分支（站定扫四向开火）。承诺/冷却状态写在目标
token 的 `untilFrame` 上（目标层时序元数据，执行器忽略）。

#### 人类首个 SHOOT 段长什么样（x202，201 局；`tmp/human-shoot-struct.ts`）

| 指标 | p10 | p50 | p90 | mean |
|---|---:|---:|---:|---:|
| 起始拍 t0 | 209 | 359 | 807 | 481 |
| 段长 | 71 | **216** | 755 | 336.7 |
| 起点 dBase | 7 | 13 | 18 | 12.6 |
| 起点最近敌距 | 1 | 4 | 11 | 4.9 |
| 开火 / 段 | 1 | 4 | 13 | 6.3 |
| 命中 / 段 | 0 | 2 | 6 | 2.8 |
| 击杀 / 段 | 0 | 1 | 2 | 0.8 |
| 掉血 / 段 | 0 | 0 | 0 | 10.9 |

- **段内 91% 一格不动**（漂移 ≤1 格 99.5%）、转向 p50 0 次；朝向 80.5% 朝北。
- 段内 34.5% 的拍「现在就能打中」、56.3% 的拍我这侧车道带里有车；被炮口压着 6.9%、敌车进基地 12 格内 7.9%。
- **开枪处境**：84% 的子弹出膛时车道是通的（`class=shoot`）、16% 是打砖；**只有 40.4%** 的枪，车道带里此刻有车——
  人类是**持续压住走廊**，不是「算得出拦截解才打」。
- 段尾去向：HUNT 38% · NAV 22% · 无标签 17% · DEFEND(+HUNT) 12% · PICKUP 5% · CARVE 4%。
  段尾现场：基地受威胁只 2.5%、场上已有道具 20.9%、人已离开起点 9%、最近敌 dBase p50 **17**（**车道安静了才走**）。
- 整局口径：SHOOT 占 29.3% 的拍、**9.3 段/局**、相邻段间隔 p50 223 拍、换位格距 p50 **4 格**（同格重开 22.8%）。

#### 段级对齐框架（`tmp/shoot-seg-takeover.ts`，1798 段 / 199 局）

口径：对每局**每一段**人类 SHOOT，把世界重放到 `start − 50`（人还没进 SHOOT），之后交给 Rule AI
（**不注入任何目标**），同一快照再播人类输入；比较窗口 = 人类段 `[start, end]`。

| 指标 | 人类 | 规则 |
|---|---:|---:|
| 段窗口内进过 SHOOT | 100% | **34.8%**（段首那一拍只有 11.4%） |
| 段首站位格距（双方都 SHOOT，n=205） | — | p50 **2 格**，≤1 格 47.8% |
| 开火 / 段 | 3.63 | 2.80 |
| 命中 / 段 | 2.19 | 1.99 |
| 击杀 / 段 | 0.71 | 0.60 |
| 掉血 / 段 | 6.47 | **19.83** |
| 命中率 | 60.2% | 70.9% |

分桶（关键）：

| 桶 | n | 人类击杀 | 规则击杀 | 人类掉血 | 规则掉血 |
|---|---:|---:|---:|---:|---:|
| 规则进过 SHOOT | 188 | 0.61 | **0.59** | 4.7 | **18.1** |
| 规则没进 SHOOT | 388 | 0.69 | 0.54 | 5.8 | 13.2 |

**结论**：① 一旦进段，**击杀已经和人类持平（0.59 vs 0.61）**，站位格距 p50 只有 2 格 ⇒ 选位公式不是瓶颈；
② 差距在两处：**进段率 35%（人类 100%）** 和 **受击 3 倍**——而后者与进不进段无关（13.2 vs 5.8 同样 2.3 倍），
是全链路贴脸作战的代价，不是站桩的代价。
选位器在本框架下的四个变体都没能提高击杀：`--entry-no-line`（进段 42%、击杀 0.50）、
`--entry-pick`（36.3%、0.51）、`--duel-aligned`（0.55）、`--dodge --dodge-shoot`（0.54，受击 18.1→17.1）。
⇒ 下一步不是继续改选位公式，而是**让 HUNT 把车带到走廊上**（站位选择影响「走近的位置」，不是「站的那一下」）。

#### 选位器（`pickStanceCell`）：按人类特征实现，实测仍负 ⇒ 缺省关

实现（`goal-shoot.ts::pickStanceCell`，用户口径 2026-12-13）：玩家 `shootEntryWalk`(5) 格内、
`dBase 6–16`、2×2 可站、不被任何敌车炮口压着、至少一条可用车道（`laneUse`），
分数 = `expectAtCell(240)` + `0.25 × 可用车道数`；`≥ shootExpectMin` 才选，并列取路短。

读数（接管 183 局）：入口选位 + `expect≥1.5/2` + 冷却 120/240 + 安静门 16/18 共 8 个组合，
**39–97 胜**，全部低于不选位的 122/127；SHOOT 段数反而冲到 15/局（人类 9.3），NAV 占比 4–7%。
机制：① 附近格子的 `expect` 几乎一样（站位火线覆盖整行整列），分数分不出好坏；② 每次「换去更好的位」
都要走过去、那段时间不开火，而我们的段收益只有 **0.38 杀/220 拍**（人类 0.81/216 拍）——
**站得越多，HUNT 被挤掉越多，基地越危险**（基地被拆 60–85 vs 39）。
⇒ 选位器保留为 `--shoot-entry-pick`（缺省关）；真正的杠杆是**段内转化**（4.57 发/0.38 杀 vs 6.59/0.81），
不是入口频率或位置微调。
（2026-12-15 更新：几何选位器取代此版并设为交付缺省，见下节「≥200 拍 / 提前 20 拍对齐」。）

#### 人类什么时候、站哪开 SHOOT（x202 · `tmp/human-shoot-start.ts`）

| 特征（首个 SHOOT 段起点） | 起点 | 2 秒前 |
|---|---:|---:|
| 基地最近敌 dBase | p50 **20** | p50 23（mean 29） |
| 基地 12 格内敌车数 | 0（mean 0.14） | 0（mean 0.07） |
| 场上敌车数 | p50 4（mean 3.2） | p50 3（mean 2.5） |
| 玩家 dBase | p50 **12** | p50 9 |
| 最近敌距 | p50 **10**（mean 10.9） | p50 15（mean 22.9） |
| 基地受威胁 | 2.6–3.4% | 0–1.3% |

- **时机 = 基地安静 + 敌人正在逼近**：2 秒内最近敌从约 23 格压到约 11 格，而基地 12 格内 0 台；
  玩家停在基地带（dBase 12）等它进走廊。
- **开段时 92% 的车道上没有车**（`laneUse` 有车 7.7%），但 `expectAtCell(240)` 中位 **2** ——
  人类是**预占来路**，不是等车进线才站。
- **选位**：人类格 `expect240` p50 2；周围 6 格内存在更好位（≥1）的局占 **43.6%**，人类就在最优位
  51.3% —— 人不是精确最优，但也不乱站（差 ≥2 的只 6.4%）。

**对齐实验（接管 183 局）**：把开段门改成「`expect ≥ 1.5` + 基地带，不要求现在就能打中」
（`--shoot-reentry --shoot-entry-no-line`）⇒ 段数 **9.0/局（人类 9.3）**、SHOOT 占 24.5%（人类 29.3%），
但胜场 **61（33%）**、基地被拆 72 —— **段数能对齐，选位不对齐**：现在的开段只是「站在脚下这一格」，
不看这一格是不是压在来路上。**下一步是选位器，不是继续调段数或门槛。**

#### 接管对齐读数（2026-12-13，x202 · 183 局 · 人类首个 SHOOT 拍接管）

口径：重放到该局首个 SHOOT 标签拍 t0，**注入 SHOOT 位置目标 = 玩家当前格**（用户口径：接管时双方已站在同一格），
之后规则层接管；比较首段 [t0, 段尾) 的段长 / 开火 / 命中 / 击杀 / 掉血。同快照人类参照 **173/183 胜**。

> 注入实体目标（标签里的 `matchKey` 来自子弹出生拍）2 拍就判 invalid 弹槽 —— 那是标签断层，不是规则行为；
> `tmp/shoot-takeover.ts --inject-entity` 保留旧口径做对照。

| 臂 | 胜 | 基地被拆 | 段长 p50 | 开火/局 | 击杀/局 | 掉血/局 | 命中率 | 段内击杀率 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 旧缺省（自选重入，无对枪/清火线/压制） | 84 | 61 | 136 | 2.50 | 0.20 | 0.0 | 37.8% | 16.4% |
| + 据守不查安静门（**否决**） | 59 | 73 | 355 | 4.45 | 0.48 | 8.1 | — | 37.2% |
| + 对枪（`shootDuel`） | 75 | 64 | 245 | 3.79 | 0.38 | 2.3 | 42.5% | 30.1% |
| + 对枪 + 清火线（`shootCarve`） | 79 | 61 | 210 | 3.86 | 0.39 | — | 42.6% | 29.5% |
| 新缺省 ①（对枪 + 清火线 + 压制 − 自选重入） | 116 | 47 | 221 | 4.16 | 0.39 | 3.3 | 39.2% | 30.6% |
| **新缺省 ②（+ 空闲转向 `shootIdleFace`）** | **121** | **44** | **221** | **4.57** | **0.38** | **3.4** | **33.6%** | **30.6%** |
| 人类 | 173 | 10 | 235 | 6.59 | 0.81 | 11.0 | 42.5% | 52.5% |

- 84 → 116：McNemar χ²=10.3（p≈0.001）；116 → 121（空闲转向，p=0.36）——后者胜场同向、阵亡 229→215、
  基地被拆 47→44，但命中率 39.2%→33.6%（多出来的 0.41 发/局是压空走廊，命中数不变 1.54 vs 1.63）。
  **收益来自「不再朝墙站」这件事本身，不是多打的那几枪**：关掉 `shootSpray` 只留转向 = 115 胜 / 43.2% 命中率。
- 接管臂 121 已超过「同 183 局从 tick 0 起跑」的 113 胜（Δ+8）。
- 首段结束去向：HUNT 126 · HOLD 37 · PICKUP 11 · DEFEND 9；退出原因：EXPECT+NOLINE 33 · NOQUIET 系 70 · NOLINE 22 · MUZZLE 20 · OK 10。
- 整局 activeGoal：SHOOT 5.1% · HUNT 62.1% · DEFEND 15.3% · PICKUP 9.0%（人类标签 29.3% / 48.8% / 24.0% / 5.0%）。
- 基地掉血拍：DEFEND 58.9% · HUNT 31.3% · 无目标 6.8%；第一次掉血在接管后 p50 **2729** 拍。

**人类段尾到底动没动、为什么动**（x202 199 局；`tmp/human-stance-move.ts`）：

| 指标 | 值 |
|---|---|
| 段结束后 600 拍内换格 | **99.5%**（首次换格 p50 **7** 拍） |
| 位移（曼哈顿） | p50 **3** / p75 4 / **p90 9 / p95 13** 格；≤4 格 66% |
| 下一段 SHOOT 站位距旧位 | p50 4 / p90 14；同格重开 22.3% |
| 走路期间射速 | **1.84 发/百拍**（站定 1.88）· 81.8% 的移动里开过枪 |
| 第一步朝哪 | **靠近敌车 62.1%** · 靠近道具 3.0% · 两者都不是 34.8% |
| 段尾 120 拍预期 | p50 **2**（不是「这个位没仗打」） |

⇒ **人类段尾的移动是「换目标/换道去打」，不是「重算站位收益率」**：八成以上边走边开枪，六成第一步
直接朝敌车靠近，余下三成是绕墙换道。所以「4 格内换位」既不是人类口径（p90 9 格），也不是人类动机。

**段尾小挪（`shootHop`）：按用户口径改成「收益率比较」，缺省仍关。**
`goal-shoot.ts::pickHopCellEV`：`t1 = 走格数 × (CELL/player.speed)`（与执行器 `walkTicks` 同口径），
`stayYield = expectAtCell(A, T)` vs `moveYield = expectAtCell(B, T − t1)`，只有
`moveYield > stayYield + margin` 且 `t1 ≤ T − 90` 才挪（`maxD=12` 只截 BFS，真门是时间预算）。

读数：margin 0.5 / 0.2 / 0 三档 —— **NAV 只占 0.1% 的拍，胜场 121 与不挪完全一致**，阵亡 215→204、
基地被拆 44→46。原因可算：站位火线覆盖**整行 + 整列**，4–8 格移动只把 `min(Δrow, Δcol)` 改几格，
按 16 拍/格折成时间，**增量 ≈ 走过去的耗时** ⇒ 收益率天然持平。这也解释了早先「4 格硬门」为什么 −10 胜：
它挪的时候没有收益率优势，却付出了走过去那段不开火的代价。

保留 `--shoot-hop N / --shoot-hop-ticks / --shoot-hop-margin` 作为 A/B 旋钮，不设缺省。

#### SHOOT 首段「无解」140 拍拆解（2026-12-13，183 局）

`stats.blockedShots` 归因（`controller.ts::classifyBlocked`，新增 5 桶）+ 子桶「朝向被砖挡」：

| 桶 | 次/局 | 占阻塞 | 含义 |
|---|---:|---:|---|
| 有车道无车 | **126.9** | **90.5%** | 走廊空——不是门的问题 |
| 有车算不出解 | 12.2 | 8.7% | 唯一「本来可以开枪」的缺口 |
| 无车道 / 只有砖(该凿) / 朝基地 | 1.2 | 0.8% | 可忽略 |
| （子桶）其中朝向被砖挡 | 38.9 | 30.7%（占无车桶） | 站桩朝墙；人类 80.5% 朝北 |

- 阻塞调用 = 阻塞拍（1.00 次/拍，无递归放大），占首段 248 拍的 **56.6%**。
- 开枪缺口 2.43 发/局（6.59 vs 4.16）分解：**79% 来自段长**（248 vs 351 拍）、21% 来自射速
  （1.68 vs 1.88 发/百拍）。
- ⇒ 阻塞不是「门太严」，是**站位空转**；继续压阻塞/加枪对胜率无益（分桶：规则段长 ≥ 人类的局胜率 57% vs
  更短的 68%）。下一步要么吃「有车算不出解」那 12 拍（小账），要么换击杀转化/段尾去向。

#### 历史 A/B（2026-12-12，旧「敌车目标」口径；x185 存档：接管臂 104 胜 / 同快照人类 144）

#### 历史 A/B（2026-12-12，旧「敌车目标」口径，仅存档）

| 变体（185 局） | 胜 | 说明 |
|---|---:|---|
| 旧 SHOOT（spot / 无副槽） | 73 | 命中即弹槽 → 真空期 + 找狙击位 |
| + 同目标 HUNT 副槽 | 106 | 命中后自动继续追同一辆 |
| + SHOOT 粘滞（上一目标还能打就沿用） | 111 | 少一次签名抖动/清路径 |
| + 命中 ≤12 拍 | 116 | 远距「猜直线」的站定不划算 |
| + 开局 600 拍后 | **118** | 开局先推进/清墙 |
| + 玩家离基地 ≤16 格 | 121 | 整局面板更好的 A/B 臂；接管臂会掉到 85 |

接管臂：`tmp/shoot-takeover.ts`（人类首个 SHOOT 拍把世界交给 Rule AI）151 局 **104 胜（68.9%）**，
同快照人类 144 胜；旧行为（不注入 SHOOT）84 胜。

#### 射击效率对齐（2026-12-13 晚，x202 · 1798 段）— 报告 `reports/human-shoot-fire-efficiency-20261213.md`

**结论一句话**：提前量模型已经和人类持平，**唯一缺口是「模型无解」的预射**；但**整局看「多打」比「打得准」值钱**，
所以射击效率不是当前瓶颈——**站位是**。

- **三个量测 bug**（修完才可比）：① 注入的 SHOOT 目标只在段首注入一次，控制器弹槽后不补注 ⇒ 长段 430 拍停摆
  （人类 80 发 vs 规则 8 发）；② 只对格子不对像素 ⇒ 段首与人类**像素中位差 30.7px、行/列中位错 1 格**；
  ③ 车道带用 `player.dir` + 左上格 ⇒ 人类「空带命中 69.6%」这种物理不可能读数。修完 1.19 → **1.80 命中/段**。
- **命中率按模型预测飞行拍**：≤6 拍 **98.3% vs 人类 98.2%** · 7–12 89.4/90.5 · 13–20 82.9/85.0 · 21+ 75.0/77.7 ·
  **模型无解 13.9% vs 30.2%**（唯一的洞）。人类无解枪 62% 打「横向 2–3 格、正拐进我车道」的车，
  规则 87% 打「9+ 格外、那条道没人」（命中 2.7%）。
- **整局面板（60 局）否决了所有「少打空枪」的开关**：基线 35 胜；`--shoot-solution-only` 30、`--shoot-spray-near 3` 31、
  `--muzzle-aim` 29、`muzzle-aim+loose` 25。机制：我方弹在飞会和敌弹对消（3.8%）并逼敌车改步 ⇒
  **少 1.3 发/段换来命中率 46%→72%，整局少 5–10 胜**。
- **收进代码的旋钮**（全缺省关）：`shootSolutionOnly` · `shootSprayNear` · `shootLooseCells` · `shootAimNearest` ·
  `shootAlignPx` · `muzzleAim`/`aimBox`/`leadMinProb`/`crossWait` 接线（`muzzleAim`/`aimBox` 已于 2026-12-18 统一模型重构删除）。
- **口径纪律**：段级命中不能当选型指标（段级最好的 1.87 整局最差之一）；`shootFireGate` 的 `approaching` 硬门
  建立在 bug ③ 的错读数上，别再当依据。
- **下一步**：① 开段前选位（段首摆到人类那格 = +0.46 命中/段，段内挪已被否决）；
  ② 敌方寻路意图建模见下（已做完，**否决**）。

#### 寻路意图建模 + 残局关 SHOOT（2026-12-13 追加）

- `src/ai/route-predict.ts` 复刻敌方走位（保持朝向走到撞墙再贪心重选，`dirScore` 步长 CELL、
  可行性 TANK）：1–4 格预测准确率 **59%**（直线基线 43.5%）。但两种接法都不转化为命中
  （赌一枪 Δ+0.002±0.040、摆炮口等它 Δ+0.006±0.014）——**模型准，不是缺口**：真拐进来时
  直线解就成立，有解桶两臂已持平。两项缺省关。
- **新场景**：每局**最后一段 SHOOT** 接管到终局（199 局，`tmp/last-seg-endgame.ts`）：
  人类 189 胜（95.0%）vs 规则初值 178（89.4%），翻转 13:2；11/13 败局是基地被拆。
- **判据（用户口径修正）**：**不能用剩余敌人数**（代理变量），要用**基地受威胁压力**。
  `basePressure`（`goal-shoot.ts`）：距离衰减 + 已架到基地射界 ×3 + 朝基地走 ×1.5 / 背离 ×0.4；
  门放在 `inferGoals` **最前面**（否则 `prevShoot` 粘滞早退绕过，实测无效）。
  缺省 `shootPressureMax=0.2` / `band=40`：整局 199 局 **105 → 127 胜（52.8%→63.8%）**、
  残局 **178 → 183 胜**（与人类 189 统计上不可区分，翻转 4:10）。窄带 band=16 无效。
- `shootEndgameOff`（剩余敌人数门）已否决、退回 0；回退压力门用 `--shoot-pressure 0`。

#### 最后一段 SHOOT 接管的逐阶段对照（2026-12-13）

工具 `tools/sim/human-replay/last-shoot-cmp.ts`：每局最后一段 SHOOT 段首接管，逐 tick 记两臂的
目标集签名与每阶段指标。201 局：人类 **191（95.0%）** vs 规则 **184（91.5%）**，基地被拆 10 vs 17，
翻转 11:4（p≈0.118，统计上不可区分）。**击杀/HUNT/PICKUP 已对齐**（3.5 vs 3.5 击杀、HUNT 段基地掉血 0.06 vs 0.08）；
**差距仍在 DEFEND**：每 100 拍基地掉血 **5.71 vs 1.56**（封弹道前 6.18）。

已修的机制缺陷：① 基地兜底 HUNT 被 canonical rank 压在 SHOOT 后（`priority:1`）；
② `defendStanceCell` 会选到威胁车身格 / 环墙另一侧 15+ 步的位（排除 2×2 + 8 步可达）；
③ **先站 `sealPlate` 弹道格**（车身挡弹）：裸奔必封，环墙车道只在**剩 ≤3 块**时封（全开整局 −6），
再退回「能打到威胁」的格 ⇒ 181→**184**、掉血 6.18→5.71；整局 x202 同步 122→**125 胜（61.9%）**。
已试并否决：按「谁先开火」全量/紧急轮换主 HUNT（182/181）、DEFEND 硬 3 格微调（165/36 拆）、
软 3 格罚分（181）⇒ 不要再调这两处。
读数与逐阶段表：`reports/last-shoot-takeover-phase-cmp-20261213.md`。
**倒数第二段接管**（`--seg-back 1`，199 局）：人类 190（95.5%）vs 规则 **183（92.0%）**，基地 9 vs 16，
p≈0.118。DEFEND 站位 8→**4 格**（三处合计最优：整局 125→**130**）；6 格与「2×2 重叠排除」均否。
报告：`reports/second-last-shoot-takeover-20261213.md`。
HOLD 16.9% 是清场后 601 拍的 stage-clear 尾巴，不是发呆。

#### 倒数 100 拍接管 → 终局（2026-12-13）— 报告 `reports/last100-takeover-20261213.md`

工具 `tools/sim/human-replay/last100-cmp.ts`：每局重放到 `frames − 100` 取快照，注入**该拍人类目标集**
（SHOOT 按位置目标 = 玩家当前格），之后规则每 12 拍自己重算，跑到终局；同一快照播人类输入对照。
逐 tick 比目标集签名，逐阶段记拍 / 击杀 / 基地掉血 / 玩家掉血 / 开火。

**结局（202 局）**：人类 **191** vs 规则 **192**，基地被拆 11 vs 10，玩家阵亡 0 vs 0；
翻转 **1 进 / 0 出**（规则没输掉任何一局人类赢的局）。规则平均多打 43 拍，**p50 0** / p90 98；
前 100 拍内胜 **101**（人类窗口由它自己的终局定义，101 不是能力上限刻度）。

**逐阶段（同 100 拍）**：SHOOT 击杀率已对齐（1.01 vs 1.07/百拍）；
**DEFEND / HUNT 击杀率只有人类一半**（0.62 vs 1.23、0.59 vs 1.23），基地/玩家掉血反而更低 ⇒ 走位期间不产出。
NAVIGATE 2.9% vs 18.1%、PICKUP 32.7% vs 16.8%（后者主要是清场后 bonus 拾取）。

**已修（迭代顺序）**：
1. **清场后的 bonus window**：最后一辆敌车死后，只要场上还有道具，游戏保持 `playing` 601 拍。
   人类把道具捡完 ⇒ 立刻 `stageclear`；规则层无活敌时返回 `[]`，原地等到窗口超时。
   `if (!best)` 里加 `enemiesRemaining<=0 && pickupWindowEntered ⇒ 最近道具 PICKUP`：
   窗口内 HOLD 5,259 → 36 拍、终局拍 190 → 146、同 100 拍胜 91 → 101。
   ⇒ **「HOLD 是清场尾巴，不是发呆」只对了一半：能捡完的尾巴可以省掉。**
2. **压力门只拦开新段**：`shootPressureMax` 原先对所有 SHOOT 路径生效。g19 两辆敌车在 dBase 22–23、
   无人压家，压力 0.87 ⇒ 规则 12 拍后丢 SHOOT 追 472 拍，人类站满 100 拍清场。现在 `prev` 的 SHOOT
   覆盖玩家当前 2×2 时不受压力门约束（结束仍由 `defendThreats` / `baseThreatTank` / 炮口 / 安静门负责）：
   g19 多打 **−7** 拍、g131 SHOOT 12 → 100 拍；整局 185 局面板 **119 → 120 胜**、命尽 14 → 13、阵亡 227 → 226。
3. **量测口径**（工具侧）：注入集要成为目标层的第一份 `prev`（否则 12 拍后 SHOOT 被当新段丢掉）；
v2 SHOOT 标签是位置（含 `matchKey=0` 的压走廊标签），不能走 `buildGoalsFromLabels` 的实体映射。

**慢局逐拍拆解（g33 / g18 / g16）**：三局都是「走位期间不产出」，根因是**缺 CARVE 生成**：
执行器已有 `carveCell` / `carvePlan` / 对砖开火，但 `inferGoals` 从不发 `GOAL_CARVE`（窗口里 4 段 CARVE 全是注入标签）。
- g33：`HUNT:577` 从 (8,8) 走 15 格到 (4,18)，208 拍 **0 发 0 blocked**；人类同一格 `DEFEND+CARVE+HUNT`
  61 拍连续开火凿线，再 26 拍 3 杀。
- g18：道具 (4,21) 被砖隔开，玩家卡 (4,17) **91 拍净位移 0、0 发**；下一段再 100 拍。`stallAbandonTicks`
  只覆盖 HUNT/ATTACK，240 拍进展看门狗在 100 拍窗口内不触发，`setGoals` 还会把 PICKUP 重新排到 0。
- g16：`HUNT:731` 142 拍 7 发、46 次 blocked、2 杀但 −128 HP；想打打不到，没有掩体/凿墙路线。

**否证的两个拾取修法**（同 202/185 局面板）：① 火线门（道具格被炮口覆盖就不捡）把 `PICKUP+HUNT`
掉血 7.52→3.58/段，但整局 120→115 胜；只拦「顺路」道具则完全不触发。② `walkDistField` 1×1 可达门
整局 120→109 胜（人类会凿砖去拿）。⇒ 风险在路线不在格子。**试过 CARVE 生成**（拾取不可达 / 主威胁
车道只隔砖 ⇒ `GOAL_CARVE`，priority 3）：整局 **120→102**（拾取版）/ **85**（含主威胁版）胜 ⇒ 否。
`GOAL_CARVE` 的语义是「开到砖旁打」，会把车从守位拉走；g18 的卡死也不是地形不通（`walkDistField` 可达），
是执行器路径问题。CARVE 只应由执行器在确认 A* 无路/目标相邻时本地发起。

**已修：拆砖火线口径（运动层，2026-12-13）**：g18 的 200+ 拍 0 发不是「缺 CARVE 生成」，而是
`carvePlan` 的几何口径错：它用整数格推「子弹中线 = `cell.row + 1`」，而引擎子弹是 6px、
从车身前缘射出（`by = y + h/2 - BULLET/2`）—— 车停在 y=272 时覆盖 row 17 **和** row 18。
于是「一发就能打掉 (5,17)」被误判成「打不到」⇒ 横移 1px ⇒ 格坐标翻转 ⇒ A* 换出反向首步 ⇒
路径与凿墙互拉成极限环。另外 A* 的整数 2×2 模型也会给出物理上不可执行的首步
（真车跨 3 行时下一步压到钢）。
修法：`grid.fireFront()`（像素口径）+ `carvePlan` 在「决定横移」之前先问带内有没有砖
（只对空间目标开，HUNT/SHOOT 交火中不用枪口冷却凿墙）。旧几何逐字保留。
整局 185 局 **120 胜不变**（逐行 0 差异），倒数 100 拍 mean **143→138**，g18 **936→75 拍**。

**仍存（未改）**：DEFEND/HUNT 击杀转化（0.62/0.59 vs 1.23/百拍）；移动中开枪不足（HUNT 1.60 发/段）；
`PICKUP+HUNT` 掉血 7.52/段（人类 0.00）。

#### 2026-12-13 接手：回防窗口 + 顺路开火横向 1 格（两处进缺省）

**用户口径**：「接手 rule ai 优化任务，使用人类录像优化规则逻辑，向人类决策和表现对齐」。
接手报告把「基地被拆 44 vs 人类 10」列为第一项，建议「基地第一次掉血就开回防窗口（N 拍内把
DEFEND/HUNT 插到队首，并限制追击距离）」。

**整局面板（x185，确定性；每个臂都同跑倒数 100 拍）**：

| 臂 | 胜 | 基地被拆 | 命尽 | 阵亡 | 超时 |
|---|---:|---:|---:|---:|---:|
| 接手基线（无窗口） | 122 | 44 | 16 | 223 | 3 |
| 「不等掉血、已经能打基地就插队」 | 119 | 50 | 13 | 215 | 3 |
| 挨打窗口 240 拍 · 守位 4 格 | 123 | 43 | 15 | 222 | 4 |
| 挨打窗口 240 拍 · 守位 6 格 | 124 | 43 | 15 | 217 | 3 |
| 挨打窗口 120 拍 · 守位 6 格 | 126 | 40 | 15 | 218 | 4 |
| **+ 顺路开火横向 1.0 格（缺省）** | **129** | **39** | **12** | **222** | **5** |

- **机制**：`updateBaseAlert` 只看 `world.baseHp` 掉没掉（纯读、零 RNG），每次掉血把窗口续到
  `frame + 120`；窗口内 `maybeBaseFallback` 放宽「目标数 / 严格判据 / 环墙 / 威胁半径(10)」四门，
  并把 `defendStanceCell` 的守位半径从 4 放宽到 6（底行游走的敌车，能封/能打的位常在第 5–7 格）。
- **「不等掉血」那一条已删**：它会在坦克只是「几何上能打到基地」时就抢主目标，整局 −3 胜、拆 +6。
- **顺路开火横向 0.75→1.0 格**：1.0 = 敌方 2 格车体的边缘刚好压到 6px 弹道，是几何极限；
  1.25 / 1.5 掉到 125 / 122（斜向近失空枪变多）。倒数 100 拍 HUNT 开火拍 31.5%→32.4%、击杀率 0.57→0.58。
- **`turnFireHunt` 删除**：`huntAnyTarget` 已在 `tryDirectFire` 里扫四向，转向开火不可能再找到解
  （结构死支）；`GoalControllerOptions.turnFireHunt` 与工具接线一并移除。

**否证（同一面板，不要再交）**：

| 试验 | 整局胜 | 基地被拆 |
|---|---:|---:|
| `stick` 2 / 4 / 8 / 999（HUNT 目标粘滞） | 121 / 118 / 114 / 92 | 53 / 51 / 50 / 68 |
| 同上 + 只在基地安全时粘滞（`!nearBase`） | 116 / 113 / 107 | 53 / 45 / 56 |
| `stanceHold` 2 / 4 · `huntStanceStick` · `huntStanceLock` | 101 / 102 / 104 / 114 | 65 / 65 / 63 / 57 |

⇒ **「给当前目标最短保持期」这条负收益**：目标/站位抖动是「对威胁正确反应」的表象，不是病因；
粘住旧目标会让基地没人管。`stick` 保留但加 `!nearBase` 安全门（缺省 0 = 关）。

**SHOOT 退出条件**（接手报告第 3 项）：`--shoot-hold-min 0.35/0.2`、`--shoot-hold-horizon 480`、
`--shoot-quiet-base 10` 在整局与倒数 100 拍都**逐项不变** ⇒ 压力门修好之后，SHOOT 退段由
DEFEND/基地威胁（硬条件）驱动，不是 hold 旋钮；第 3 项以「无绑定旋钮」结案，不改。

#### 2026-12-13 防守产出 / 击杀转化：执行器旋钮全表否证（缺口在目标构成，不在开火量）

**用户口径**：「按建议动执行器，优化防守产出和击杀转化」。

**量测补全**（`last100-cmp` 新列，两臂同口径）：每段记 `射击/百拍`（`bullet_fired` 事件）、
`命中率%`（`enemy_hit` / 射击）、`有效命中%`（剔除打砖弹）、`砖弹/百拍`（`terrain_destroyed by player`
按 `bulletId` 去重）、移动拍%、无解拍%（`blockedNoSolution`）、就绪拍%（`readyTicks`）、
均最近敌距（无活敌拍不计入）。

**配对读数（x202 前 100 拍，DEFEND+HUNT 段）**：

| 指标 | 人类 | 规则 |
|---|---:|---:|
| 射击 / 百拍 | 1.7 | 1.6 |
| 命中率 | 88% | 75% |
| 伤害 / 百拍 | 153.2 | 127.5 |
| 每命中伤害 | 102 | 106 |
| 击杀 / 段（≈65 拍） | 0.74 | 0.44 |
| 伤害 / 杀 | **135** | **181** |
| 移动拍% | 82.6% | 92.8% |
| 无解拍% | — | 9.8% |

⇒ **开火量与单发伤害都已对齐**（1.6 vs 1.7 发/百拍、每命中 ~100 伤害）；缺口是
① 命中率低 13pp（我们的提前量枪多）、② **伤害/杀高 46**（把血打散在厚血车/多辆车上）。
砖弹两臂都 <0.2 发/百拍 ⇒ 不是「打砖稀释命中率」。HUNT 段同型：射击 1.6 vs 1.9、命中率 85% vs 95%。

**A/B（x185，全部同面板；只列胜 / 拆）**：

| 机制 | 取值 | 胜 / 拆 |
|---|---|---:|
| 基线（当前缺省） | — | **129 / 39** |
| `huntHoldAim`（冷却期站定等枪） | on | 100 / 66 |
| `huntFireWorth`（残血 + 基地车道加权） | on | 121 / 46 |
| `huntFaceEta` | on | 122 / 47 |
| `huntTurnGate` | on | 127 / 41 |
| `huntBaseAheadLock` | on | 120 / 50 |
| `huntLoose`（差半格压枪） | on | 114 / 48 |
| `baseThreatLock`（锁基地威胁直到死） | on | 120 / 48 |
| `huntAnyTarget=false`（只打 tracked） | off | 93 / 64 |
| `huntFinishW`（补刀权重 1.3/1.5/2.0） | 3 档 | 123 / 45（三档逐项相同） |
| `huntFocusBias`（同目标软偏置 0.1/0.2/0.35） | 3 档 | 121 / 119 / 119 |
| `opfireMaxCells`（压远走廊 8/12/20） | 3 档 | 123 / 114 / 112 |
| `leadMinProb`（少打低概率提前量 0.9/0.95） | 2 档 | 121 / 104 |
| `defendStanceStick` / `defendStanceLock` | on | 127 / 42 · 111 / 57 |
| `defendStanceWalk`（守位半径 3/5/6） | 3 档 | 118 / 122 / 117 |
| `baseSeal` / `baseSealStance` | on | 119 / 55 · 126 / 41 |
| `breachFire`（顺路崩砖） | on | 120 / 47 |
| `huntSideSwitch` / `baseRescue` | on | 128 / 39 · 127 / 41 |
| `shootDuel`（对枪豁免单炮口） | on | **130 / 39**（1 进 0 出，倒数 100 拍逐项不变；噪声级，不设缺省） |

**结论（写给下一次）**：防守段的瓶颈不是「开火少」「走位多」「站位半径」「压枪距离」「补刀权重」——
上述 30 臂全部 ≤ 基线。要动只能动**目标构成**（为什么同一段里我们打到厚血车而人类打到弱车），
那是目标层/语料问题，不是执行器旋钮。`shootDuel` 留作 A/B（+1 局不设缺省）。
新旋钮全部缺省关：`huntFinishW` / `huntFocusBias` / `defendStanceStick` / `defendStanceLock` /
`defendStanceWalk` / `opfireMaxCells`，面板用 `RULE_HUNT_FINISH_W` / `RULE_HUNT_FOCUS` /
`RULE_DEF_STICK` / `RULE_DEF_LOCK` / `RULE_DEF_WALK` / `RULE_OPFIRE_MAX` 复现。


#### 末 300 拍接管（2026-12-13）：引擎碰撞顺序 + 提前量可达性 + 冻结恢复

工具同 `last100-cmp.ts`，`--tail 300`。**结局层已对齐**：人类 191 胜 / 规则 192 胜，基地被拆 11 vs 10，
超时 0 vs 0，逐局 1 进 0 出；终局拍 mean 300 vs 392（还有 92 拍速度差）。

三条通用修复（都不是收尾特判）：

1. **弹道模型改成引擎碰撞顺序**（`aim.ts::interceptTickAt`；2026-12-18 起并入 `shot-model.ts`）：越界 → **地形带** → 坦克命中
   （与 `updateBullets` 同序）。旧版先判坦克 ⇒ 「6px 弹带擦到敌车下沿 3px、同一拍弹带压在
   下一行墙/砖」被判有解；引擎先被地形吃掉。g46 的 177 发 1 中、9432 拍超时即此类。
   修后 g46 **354 拍清场**，末 300 拍 **超时 2→0、mean 481→392**。
2. **提前量预测位置必须可站立**（`leadReachCheck`，缺省开）：命中时刻 `t` 的 2×2 足迹落在
   砖/钢/水/基地上 ⇒ 该提前量解不成立（`footprintBlocked`）。修「外推穿墙」幻觉枪。
3. **队列耗尽重注入**（`HOLD_REINJECT_TICKS=24`）：目标层签名不变 + 执行器已弹空 ⇒ 连续 24 拍后
   同签名也 `setGoals` 一次，破永久 HOLD（g69 7923→1554 拍）。

| 面板 | 修前 | 修后 |
|---|---:|---:|
| 整局 x185 | 129 胜 · 拆 39 · 命尽 16 · 阵亡 222 | **130 · 38 · 11 · 218** |
| 末 300 拍 x202 | 191 · 拆 11 · 超时 2 · mean 481 | **192 · 10 · 0 · 392** |
| 末 100 拍 x202 | 192 · 拆 10 · mean 138 · 同百拍 101 | **192 · 10 · 137 · 103** |

**同窗阶段对照（末 300 拍）**：DEFEND+HUNT 已对齐（拍占比 17.3% vs 19.1%、击杀/段 0.41 vs 0.43、
命中率 72.8% vs 70.4%、基地掉血/段 4.43 vs 5.68）；**HUNT 仍是主差距**（拍占比 47.7% vs 33.3%、
击杀/百拍 0.33 vs 0.63、命中率 71.6% vs 79.5%），SHOOT 段只有人类 1/3（4.1% vs 11.2%）。
`fireBox`（严格模型无解时的冻结 AABB 兜底枪）留 A/B：整局 127 / 末 300 拍 193 / 末 100 拍 191，
净不划算，缺省关（2026-12-18 统一模型后已删除）。

#### 末 500 拍接管（2026-12-13）：长尾归因 + g178 输局 + 「开火拍%」是按住扳机的读数

基线（`--tail 500`，x202）：规则 **194 胜 / 拆 8 / 超时 0 / mean 627**，人类 191 / 11 / 500；
同窗击杀 **1.49 vs 2.06**、基地血 103.9 vs 101.3、翻转 4 进 1 出。

- **长尾**（p90 564）：52 局 `rTicks−hTicks>200`（+33,411 拍 / 112 杀 = **298 拍/杀**），其中只有
  **8 局**是人类基地被拆后我们接手清场，**44 局人类也赢**。同窗少杀 0.57 辆 × ~300 拍/杀 ≈ mean +127
  ⇒ 主项是**同窗转化率**，不是收尾卡死（≥600 拍且 ≤3 发的低产出段只有 3 局）。
  样本：g77 最后一辆在顶行游走，规则钉在 SHOOT 位 1694 拍只开 1 发（继续据守只看
  `expectAtCell`，不看「多久没开枪」）；g91 DEFEND+HUNT 1867 拍 14 发 3 杀（收尾 720 拍/杀）。
- **g178（唯一「输人类赢」）**：基地 6/120 血（一发即死），敌车在墙后左下角游走时 DEFEND 判据
  时有时无 ⇒ 规则先追到敌车身后；判据亮起后封弹道格在 8–9 格外，输在竞速。
  A/B `defendFarFallback`（`DEFEND_FAR_WALK=12`，`RULE_DEF_FAR=1`）把站位改成封弹道格，但
  胜/拆 194/8 不变、mean 627→683、同 500 拍胜 97→94、5 进 2 出 ⇒ 缺省关。
- **「HUNT 开火拍 24.9% vs 42.9%」不是缺陷**：`SimulationPlayer` 电平触发，人按住扳机就按冷却
  连发（人类每发摊 12.8 拍开火输入、规则 8.1 拍）。同窗子弹规则本来就更多（1379 vs 1145）、
  击敌率更高（74.5% vs 72.1%）。A/B `huntSpray`（`RULE_HUNT_SPRAY=1`，就绪即扣扳机）把开火拍
  拉到 27.5%，代价是子弹 2117、击敌率 45.9%、空枪 174→950、胜 194→192、同窗胜 97→88 ⇒ 缺省关。
- **落点：SHOOT 续约要有「开枪证据」**（`shootStaleTicks`，面板缺省 **180** = 3 秒，
  `RULE_SHOOT_STALE=0` 关）。旧续约只看 `expectAtCell`（未来有车进火线），敌车远端游走时
  预期恒为正 ⇒ 钉在狙击位不动（g77：1694 拍只开 1 发）。现在「超过 180 拍没打出子弹 ⇒ 不续
  SHOOT，落 HUNT 追」。剂量（末 500 拍）：120 = 194/8 · **150 = 195/7** · **180 = 195/7** ·
  240 = 194/8；g178 由拆 787 → **胜 654**，g77 1694→**738**；整局 x185 逐字段不变，
  末 300 拍 192/10 不变、mean 392→388。**时间门限定残局**（`shootStaleMaxEnemies`，缺省 1）：
  只在剩 ≤1 辆时启用 —— 全量 180 会把长面板多车窗口的「等车进火线」空窗切碎（召回 71.1%→74.1%、
  最长连续 472→516.8、区间 8.9→5.0），限定后与 `RULE_SHOOT_STALE=0` 在 x202 上逐位一致，g77 仍兜住。

#### 同窗转化率（2026-12-14）：炸弹/EMP/冻结的价值优先拾取（整局 130→137 胜）

同窗（末 500 拍）每拍产出与人类持平（命中/百拍 0.83 vs 0.84、伤害/百拍 86.9 vs 87.8），
但击杀/百拍 0.34 vs 0.41 —— 差在**伤害分配**（伤害/杀 258 vs 213）。再往下拆：
人类同窗击杀里 **18.7%（78/417）是非子弹击杀（炸弹）**，最差 26 局里 54/70 的击杀差都是这类；
拾取 side-by-side：人类 bomb 37 / emp 24 / freeze 21，规则 20 / 16 / 12。

旧拾取只取「最近的那一个」，近处有星/地雷时远处炸弹不进候选。`pickupValueBonus`（面板缺省 4）
让炸弹/EMP/冻结按 `d − bonus` 计分、基地安静时半径放宽到 16。

| 面板 | 开前 | 开后 |
|---|---:|---:|
| 整局 x185 | 130 · 拆 38 · 命尽 11 · 阵亡 218 | **137 · 33 · 10 · 209** |
| 末 500 拍 | 195 · 拆 7 · mean 622 · 同窗 97 | **196 · 6 · 599 · 100** |
| 末 300 拍 | 192 · 拆 10 · mean 392 · 同窗 94 | 191 · 11 · 388 · 94（g21） |

**「值不值得绕路」没有余量**（2026-12-14 续）：折扣 4→16、高价值半径 16→24、活敌数加权
三种扰动下炸弹拾取恒为 24 ⇒ 差额是**掉落供应**（人类同窗 bomb 掉落 24 vs 规则 15，掉落 =
击杀产物）。**口径更正**（2026-12-14 审查）：当时引用的「拾取/掉落 1.54 vs 1.60」分子含接管时
已在场的库存、分母只含窗口内掉落 ⇒ 不是同口径转化率，**不可引用**；面板已拆「掉落拾取 /
库存拾取」两列并补记同拍掉落即被吃的供应，待重跑。
**基地受威胁时 `fence` 也按高价值计分**（用户口径 2026-12-14，`HIGH_VALUE_PICKUPS_ALERT`）：
它直接给基地加墙；基地安静时不提高（不值得为一道墙离开守位）。`pickupRadius: 0` 现在真的
关掉战斗期拾取（含价值优先分支）。

**命中目标序列（2026-12-14）**：同窗段均长 1.88 vs 人类 2.23、单发段 48.3% vs 32.7%、
回打旧目标 6.0% vs 2.5%、命中/杀 2.77 vs 2.50；但开火层（`huntWoundW` 0.5/1.0）与站位层
（`woundedTargetW` 3/6）的残血收口 A/B 都**净负**（196→195 / 193）⇒ 差距在接敌几何，不是选目标。

**接敌段火线保持率（2026-12-14）**：每拍 4 向冻结解——有线 57.4% vs 人类 64.7%；丢线时
**82.3% 在移动**（人类 62.8%）、敌车转向只占 0.9%、接敌中换向率 3.6% vs 1.2%（反向占 19.2% vs 12.1%）
⇒ 丢线是自己在动/换向，不是敌车转向。按用户口径只量不上旋钮（`huntHoldAim`/`stopFire` 已实测为负）。

**倒数 700 拍接管（2026-12-14，x202）**：胜 **192 vs 191**、基地被拆 8 vs 11、超时 2 vs 0，但终局拍
mean **879 vs 700**（人类窗口内就赢只有 99/202）；PICKUP 占 24.2% vs 8.6%，同口径炸弹拾取/掉落
**5/22 = 23% vs 19/35 = 54%**。逐拍根因（g4）：同一颗 decoy 的格距在半径 8 的边界上 8↔9 跳，目标集
每 12 拍闪一次，`setGoals` 清路径，HUNT 与 PICKUP 方向相反 ⇒ **原地振荡 340 拍**。半径 +1 格滞回
能消掉翻转（-22 次）并把 mean 降到 868，但净负 1 胜（g62 胜→拆）⇒ **不采用，已回滚**，见
`DECISIONS §2026-12-14-rule-ai-tail700`。

## 长 SHOOT 段接管面板（2026-12-15）— 切换准确率 + SHOOT 期杀伤/基地压力

用户口径：**只裁决两条** —— ①从其它 goal 向 SHOOT 切换的准确率；②SHOOT 延续期间的杀伤与基地压力。
整局胜负暂不作为裁决依据（放宽门必然换整局读数，不再回撤）。

```bash
# 交付版 = 当前缺省（无需 --over）：≥200 拍 SHOOT 段 · 提前 20 拍接管 · 注入 t0 人类目标集 · 跑到段尾
bun tools/sim/human-replay/long-shoot-cmp.ts --jobs 8 --out tmp/ls-default-new
# A/B 用 --over '<JSON>'（键 = GameTask/inferGoals 同名字段）；--trace-game/--trace-seg/--replay-out 导出接管录像
```

读数（25 段 · 24 局 · x202；精确率全部 100%，即规则从不早于人类进 SHOOT）：

| 臂 | delta p50 | \|delta\|≤10 | 召回 | 持续比 | 最长连续 | SHOOT 拍伤害/拍 | SHOOT 拍基地掉血 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 人类 | — | — | — | — | 1606 | 0.8 | 0 |
| 旧缺省（afterTick 600/maxBase 16/nearGuard 3…） | 149 | 37.5% | 30.0% | 0.3 | — | 2.6 | 0 |
| A（afterTick 0） | 33 | 41.7% | 34.4% | — | — | — | — |
| B（+maxBase 40） | 29 | 44% | 37.9% | — | 212 | 2.2 | 0 |
| C（+cooldown 30 / nearGuard 0） | 16 | 48% | 47.7–48% | — | 289 | — | — |
| D（ng0+cd30） | — | — | 56.1% | 0.6 | 303 | — | — |
| E（+quietHold） | 16 | 48% | 57.0% | 0.6 | 313 | 1.4 | 0 |
| **F（E+shootHoldDefend 全量）** | **16** | **48%** | **69.1%** | **0.7** | **406** | **1.1** | **0** |
| G（F+威胁必须可射击） | 16 | 48% | 58.0% | 0.6 | — | 1.3 | 0 |
| H（F+expectMin 0.5） | 3 | 52% | 59.9% | 0.6 | — | — | — |
| v3（F + every 6 / horizon 240 / cooldown 0 / duel，时间门仍全量） | 1.0 | 60.0% | 71.1% | 0.7 | 472 | 1.0 | 0 |
| I（back=10，v3 + 时间门限定残局 `shootStaleMaxEnemies=1`） | 1.0 | 60.0% | 74.1% | 0.8 | 516.8 | 0.9 | 0 |
| **I′ = 当前缺省（back=15，其余同 I）** | **1.0** | **60.0%** | **74.3%** | **0.8** | **529.7** | **0.8** | **0** |

结论与代价：切换时机差 p50 **149 → 16 → 1.0**、召回 **30% → 69% → 71% → 74.1%**、
最长连续 **→ 406 → 472 → 516.8 拍**；SHOOT 拍伤害/拍始终 ≥ 人类（0.8），SHOOT 拍基地掉血恒 0。
接管口径从段前 10 拍改为 **15 拍**后（用户 2026-12-15 指令）：召回 74.1% → **74.3%**、
最长连续 516.8 → **529.7**、持续比 ≥0.8 占比 56% → **60%**，切换指标全面微升；
但 SHOOT 期效率回落——每 SHOOT 拍伤害 0.9 → **0.8**（追平人类）、窗口击杀 93 → **78**、
命中率 44.6% → **36.9%**、整窗基地掉血 151 → **158**（仍全部落在非 SHOOT 拍）。
back=10 时差距已从「打不准」转成「SHOOT 覆盖不足 + 非 SHOOT 拍的效率」；back=15 把
多出的 5 拍预热花在了非 SHOOT 目标上，覆盖率涨、单次交火质量降。精确率各轮都是 100%
（规则从不早于人类进 SHOOT）；接管时人类还不是 SHOOT 的 23 段**全部**进入（p50 2.0、
|delta|≤10 56.5%），长尾 7 段 >100 拍（g137 seg0 **446**、g136 236、g81 237、g167 143…）。

两轮改动：①F → v3 —— 面板 replan 节拍 `every` 12→6、`shootHorizon` 120→240、`shootCooldown`
30→0、`shootDuel` true；②v3 → I —— `shootStaleTicks` 180 加 `shootStaleMaxEnemies=1`：时间门只在
剩 ≤1 辆时启用（多车窗口的「等车进火线」空窗不该被 3 秒无开火切碎；x202 上与关掉该门逐位一致，
g77 仍需兜住）。代价是每 SHOOT 拍伤害 1.0 → 0.9（仍 > 人类 0.8）、整窗基地掉血 108 → 151。

**否证记录（勿重走）**：`shootSpray` / `shootAimNearest` / `shootCarve` / `shootIdleFace` /
`shootIdleClose` 五个执行器旋钮在 E/F 两档上全部无改善（召回 52–58%、击杀 93–101）；
`shootExpectMin` 0.5/0.7 会掉召回（0.9 保持）；`shootHoldDefend` 加「威胁可射击」收窄无效（G）。
退出归因（SHOOT→非 SHOOT，按当拍世界状态回溯）：back=10（I）共 **112** 次 —— other 55 ·
defend 31 · holdExpectLow 13 · baseBusy 10 · muzzled 3；back=15（I′，当前缺省）共 **101** 次 ——
other 60 · defend 26 · holdExpectLow 7 · baseBusy 7 · muzzled 1（E 臂旧口径 fallbackHunt ~2900 /
pickupSafe ~609 / muzzled ~442 / baseBusy ~239 与其不可直接比）。窗口内 activeGoal（I′）：
SHOOT 74.3% · HUNT 13.1% · HOLD 9.5% · PICKUP 3.1%。
长尾个案：g137 seg0 迟到 **449** 拍（back=15 口径 446；人类 CARVE+SHOOT，规则在底行 HUNT 巡到
`expect≥0.9` 的格；trace 里前 448 拍 `exp=0.00 line=0`、第 459 拍 exp 才跳 1.00）源于
「人类 SHOOT 姿态 ≠ 我方 expect 热度」的语义错配，不是门太严——降 expectMin 反而更差（H/I），
`shootCarve` 也已在 E/F 否证。g167 seg0（持续比 0.32）的迟到与低覆盖主要是注入节流
（目标签名不变时 HOLD ≥24 拍才重注入）的机制性空转，窗口基地掉血全部落在这些非 SHOOT 期。
报告口径：`rEnterLag === -1` 才是「没进过 SHOOT」，负 lag = 接管 lead-in 期已切入（属「≤0」桶）；
早期分桶表用 `>=0` 把 13 段负 lag 误计成「没进过」，已修正（修正后 25/25 全进、非 SHOOT 前置 23/23）。

### 整局副作用复测（2026-12-15，用户要求）

`auto-goal-game.ts`（整局面板）的 CLI 缺省此前停在**旧档**（`shootHorizon 120` / `cooldown 120` /
`duel` 关 / `standMaxBase 16` / `shootAfterTick 600` / `pressure 0.2` / `quietHold`、`entryNoLine`、
`holdDefend` 关），与 `defaultGameTask`（= 长面板交付值）不一致，「缺省 = 当前交付版」不成立。
已把 CLI 缺省同步到交付值（新增 `--no-shoot-hold-defend`；`--shoot-quiet-hold` / `--shoot-entry-no-line`
改反选；`--shoot-after` 0、`--shoot-pressure` 0、`--shoot-stand-max-base` 40）。同步后 x202 从头接管：

| 臂（x202 · 202 局） | 胜 | 基地被拆 | 命尽 | 打到预算 | 击杀 p50 |
|---|---:|---:|---:|---:|---:|
| **当前缺省（四开关全开 + 新 SHOOT 值）** | **15（7.4%）** | 102 | 14 | 71 | 10 |
| 旧 CLI 缺省（复现） | **147（72.8%）** | 39 | 14 | 2 | 20 |

归因（各 202 局，同语料）：四个交付开关**全关** 127（62.9%）· 只开 `shootReentry` 87（43.1%）·
`reentry+entryNoLine` 46 · `reentry+quietHold` 76 · 三开（无 `holdDefend`）36 · 四开 15 ——
**崩塌是多开关交互**，`shootReentry` 是必要条件；历史整局基准 129–137/185（69.7–74%）。
即交付版 SHOOT 组在**接管面板**两条口径上达标，但**不能直接当整局缺省**；整局口径仍按用户指示
暂不裁决，读数存档于 `tmp/agg-rule-x202*`。

详见 `DECISIONS §2026-12-15-rule-ai-shoot-delivery-v2`（前身：`§2026-12-15-rule-ai-shoot-holddefend`）。

### 从长 SHOOT 段前 15 拍接管 · x202 胜率（2026-12-15，用户要求）

口径：x202 中**每局第一条 ≥1000 拍人类 SHOOT 段**前 `back=15` 拍接管（t0 = start−15），注入 t0 的人类
目标集后由规则臂自主跑到关卡终局；分母 = 有长段的 **24 局**（其余 178 局无接管点）。超帧余量
`+2400`（与整局面板 `frames+2400` 同口径）；记 `clear/base/died/timeout`。

| 臂（24 局 · 同批游戏） | 通关 | 基地被拆 | 阵亡 | 未到终局 | 人类同局对照 |
|---|---:|---:|---:|---:|---:|
| **段前 15 拍接管（every=6，交付缺省）** | **7（29.2%）** | 9 | 1 | 7 | 24（100%） |
| 段前 15 拍接管（every=12 对照） | 7（29.2%） | 9 | 3 | 5 | 24（100%） |
| 从头接管（t=0，当前缺省，整局面板同局） | 3 | 12 | 2 | 7 | 24（100%） |

要点：①「段前 15 拍」比「从头接管」在同一批 24 局上通关多（7 vs 3），但距人类 24/24 仍远；
② 负场里**基地被拆 9** 是主因（多为残局不守家，剩敌 2–15 不等），未到终局 7 局终局时剩敌
1–9 辆（真僵持/清不完，非预算假象——超帧 +2400 后仍如此）；③ every 6→12 通关数不变，结构与代价
在阵亡/超时之间挪动；④ 本口径只回答「接管后能不能赢」，不改变「交付 SHOOT 组不可直接当整局缺省」
的结论（整局 15/202 = 7.4%）。


### 2026-12-15 整局修复：退出口冷却 / 全局 stale / 单段 240 拍承诺（DECISIONS §rule-ai-shoot-persistent-fix）

症状：交付组 x202 整局 15/202、长段前 15 拍接管到终局 7/24。逐拍分叉首拍 = **g61 k=360**：
规则在 (11,15)（朝北被砖堵死）自选开 SHOOT，人类同拍在 (15,14)（朝北通、车在线）；规则随后
2182 拍 SHOOT 中 1631 拍空转、只杀 2 辆。三层原因：多车时 `shootStaleMaxEnemies=1` 关掉了
no-fire 时间门；`exitShoot` 之前只在 muzzled/离位写冷却，stale/基地安静/expect 低退出后 30–60 拍
立刻重入；`shootHoldDefend`/`shootQuietHold` 让站定无视 DEFEND/基地 12 格安静门。

修复（缺省同步两面板）：
- `exitShoot()` 覆盖所有退出口并写 `shootCooldown`（缺省 **120**）；新增 `shootMaxTicks` 缺省 **240**
  （人类 SHOOT 平均段长 ~192 拍，1880 段；一段到期交回 HUNT 并进冷却）；
- `shootStaleMaxEnemies` 缺省改 **999**（全局；人类长 SHOOT 拍 gap>180 仅 0.9%）；
- `shootHoldDefend`/`shootQuietHold` 缺省改 **false**；新增 A/B 旋钮 `shootEntryHorizon`
  （缺省 240）、`shootEntryNorthClear`/`shootEntryNearMax`/`shootStaleByHit`（缺省关）。

读数（x202，同语料）：

| 臂 | 整局胜（/202） | 基地被拆 | 超时 | 击杀 p50 | 长面板 delta p50 | 召回 | 最长连续 | SHOOT 拍伤害/拍 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 交付版（旧缺省） | 15 | 102 | 71 | 10 | 1.0 | 74.3% | 529.7 | 0.8 |
| **新缺省（240 拍承诺 + cd120 + 全局 stale + 关两门）** | **103（51.0%）** | 68 | 10 | 20 | **1.0** | **37.6%** | 187.4 | **2.3** |
| 旧无 SHOOT 基线 | 147 | 39 | 2 | 20 | — | — | — | — |

残差（未解决，已记 DECISIONS）：新缺省距旧基线仍差 44 胜；长段召回 74.3→37.6 是单段 240 + 冷却的
直接代价。扫描确认当前 Pareto 前沿上无「>130 胜且召回 >50%」的配置（延长 `shootMaxTicks` 或保留
quietHold 换召回即掉胜场）；下一步需改 SHOOT 执行器（站定期的对枪/走位/收家）或从录像学习人类
SHOOT 退出时机，不能再靠放宽粘滞门换召回。

### 2026-12-15 基准改 ≥200 拍 / 提前 20 拍 + 几何选位器 + 严格互斥

用户新口径：以 **≥200 拍**人类 SHOOT 段为基准、**提前 20 拍**接管；切换时机 ±20 拍内即可，
但据守位置要求尽量精确同格；选位必须由出生点/敌人重心/火线覆盖/安全性实时计算，不得记忆人类格。

- **基准口径**：`long-shoot-cmp.ts` 缺省改 `--min-len 200 --back 20`；有效段 380（369–371 有 delta）。
- **严格互斥（用户口径）**：人类标签同拍同时含 DEFEND(type 3) 与 SHOOT(type 6) ⇒ 去掉 SHOOT
  （`shootSegmentsOf` / `loadLabels` 双处过滤）；规则层移除 `shootHoldDefend`/`shootEntryDefend`，
  SHOOT 永不在 DEFEND/基地威胁期间产生。
- **选位器**：`goal-shoot.ts::pickStanceCell` 按出生点距离场、敌分布重心、四向火线覆盖、安全性
  与移动成本选格；加车头朝向邻格/靠近最近敌/离基地距离/朝北长射界权重。人为 `shootPickUpW` 无增益已否决。
- **交付缺省**（`defaultGameTask` + `goalOptionsOf`）：`shootEntryPick:true` · `shootEntryWalk:1` ·
  `shootPickStepW:1.6` · `shootPickNorthW:1.0` · `shootPickBaseW:0.8` · `shootPickForwardW:1.5` ·
  `shootPickNearW:1.8` · `shootPickBeatsPickup:true` · `shootQuietHold:true` · `shootMaxTicks:0` ·
  `shootStaleTicks:0`；`shootMemory` 全链路已删（被否决）。
- **2026-12-15 全量人类 SHOOT 站位校准**（非神经网络；纯规则权重网格搜索）：取 x202 全部有效
  SHOOT 段（排除 DEFEND+SHOOT 混合拍，2001 段 / 293,719 SHOOT 拍 / 2142 个唯一人类站位），
  在接管后第一次重规划的真实规则世界（`t0+6`）提取候选格特征，目标 = 人类该段实际据守格；
  偶数局训练 / 奇数局留出，按占用拍数加权 + 长段起点平衡，固定特征权重定为
  `openLanes 0.15 · spawnCov 0.05 · cenAlign 0.05 · eCov 0.10 · fireArea 0.045 ·
  muz −2.5 · closeRisk −0.35`（可调项见上）。离线留出集：全部站位 top1 40.05%→**41.46%**、
  长段起点 top1 57.96%→**59.87%**、长段 top2 80.25%→**83.44%**。
  硬条件 `dBase≥6` 改为只保留 `dBase≤maxBase`：原条件直接排除了 6.4% 人类站位（137/2142）与
  6.6% 段首（133/2001），放宽后覆盖 92.3% 人类站位（1978/2142）。

无 `--over` 实测（x202 · ≥200 拍 · back=20；注意：此读数在 `shootPickStay` 加入前；新口径 back=200 见下一节）：

| 口径 | 修正后基线 | 新缺省 |
|---|---:|---:|
| delta p50 | −13.0 | **−3.0** |
| \|delta\|≤10 | 15.4% | **87.0%** |
| 早于人类 <−10 | 66.6% | **0.0%** |
| 精确率 / 召回 | 100% / 51.6% | **100% / 66.9%** |
| 首次进 SHOOT 落点同格 / ≤1 格 | 27.0% / 77.9% | **45.5% / 77.8%** |
| 双方同拍 SHOOT 同格 / ≤1 格 | 21.3% / 55.4% | **42.7% / 66.2%** |

位置同格率仍未到 100%：校准后离线约 1/6 的长段起点在首个候选集内仍选到邻格而非人类格；
剩余误差主要在「人类留原地/向上」与规则车头朝向/近敌选择不一致（约 1 格内 77.8%）。
接管后胜率按用户指示本轮不裁决、未重测。

### 2026-12-15 提前 200 拍接管验收实测 + 选位先占当前格（DECISIONS §2026-12-15-rule-ai-shoot-align-200-user）

用户新期望：①人类 SHOOT 段前 **200 ticks** 接管，规则在人类切入 **±20 ticks** 内切 SHOOT；②规则选取的据守位置与人类选位同格率 **>90%**。先实测拆清两条口径：

| 口径 | 读数 |
|---|---:|
| 闭环 back=200（x202 380 段，`--back 200`）delta | p50 −114.0 · \|delta\|≤20 **32.7%** · 早切 65.7% |
| 闭环 back=200 首次落点同格 / ≤1 格 | **7.7%** / 14.9% |
| 闭环 back=200 oracle（每 replan 注入人类目标流，40 局/60 段）时机 ±20 | **100%**（标签直接给） |
| 同 oracle 的落点同格 / ≤1 格 | 仅 **11.7%** / 23.3%（p50 3 格） |
| 人类自己 start−200 位置 vs 段首站位同格 / ≤1 | 9.5% / 17.4% |
| 闭环 back=200 且 \|delta\|≤20 的段落点同格 | 16.3% |
| **选位器快照口径**：人在 SHOOT 切入拍调用 `pickStanceCell` 同格（旧权重） | 19.2%（≤1 98.2%） |
| **选位器快照口径** + `shootPickStay`（先占当前合格格） | **95.5%**（363/380，≤1 98.2%，无解 7） |

结论：闭环 back=200 下两条期望均**未达成且上界不足**——oracle 直接喂人类目标流，时机 100% 但 200 拍后位置同格只有 11.7%；且 SHOOT 标签是「同一格静止≥60 拍 + 开火」的事后标签，规则在段首无法从当前 World 因果预知这一停会成为 SHOOT。具备 >90% 的是**选位器在人类切入快照上的口径**：`pickStanceCell` 新增 `preferCurrent`（经 `shootPickStay`，当时缺省开；用户改选 back=20 后缺省关，见下一节）——当前脚下格合格时直接选它，不再为邻格分差多走一步；旧调用签名缺省 false 不变。`tools/sim/human-replay/shoot-stance-eval.ts` 固化该评估。

```bash
# back=200 闭环面板（显式 --back 200；缺省已按用户选择改 20，报告含 |delta|<=20）
bun tools/sim/human-replay/long-shoot-cmp.ts --jobs 8 --back 200 --out tmp/ls200
# 选位器在人类 SHOOT 切入快照上的同格率（同时打印 no-stay / stay）
bun tools/sim/human-replay/shoot-stance-eval.ts --games 202
```

负臂（未采纳）：`shootEntryStill`（站定+近 30 拍开火+expect 才开段）闭环 back=200 无改善（±10 30.8%、同格 8.4%）；开环人类世界 `inferGoals` 可把 ±20 从 13.8%→50.3%、同格 3.8%→51.0%，仍不足 90%；关 `shootEntryPick`/收紧 `shootExpectMin`/`shootEntryNearMax`/`shootEntryNorthClear` 等闭环 ±20 均停在 ~40% 档、位置 ≤1 <35%。

### 2026-12-15 用户选择缩短提前接管：缺省改 back=20 + `shootPickStay` 缺省回 false（DECISIONS §2026-12-15-rule-ai-shoot-back20）

用户选择方案 (b)「缩短提前接管拍数（如 back=20）」。`long-shoot-cmp.ts` 缺省 `--back` 200→**20**；`shootPickStay` 缺省 true→**false**（back=20 闭环下开着会掉同格；快照口径 95.5% 保留为显式选项/评估工具）。

全量 x202 · 380 段 · back=20 实测：

| 口径 | 缺省（`shootPickStay:false`） | `shootPickStay:true` | 人类 |
|---|---:|---:|---:|
| \|delta\|≤10 | 87.0% | 90.0% | — |
| \|delta\|≤20 | **88.9%** | **91.9%** | — |
| 早于人类 <−10 | 0.0% | 0.0% | — |
| 精确率 / 召回 | 100% / 66.9% | 100% / 75.9% | — |
| 最长连续 SHOOT 拍（mean） | 235.1 | 270.7 | 426.7 |
| 首次落点同格 / ≤1 / ≤2 格 | **45.5%** / 77.8% / 91.3% | 26.8% / 78.9% / 93.8% | — |
| 双方同拍 SHOOT 同格 / ≤1 格 | **42.7%** / 66.2% | 25.8% / 70.9% | — |

back 对照（x202 · 80 局 · `shootPickStay:false`；仅作曲线参考）：back10 ±20 88.7% / 同格 43.3% / ≤1 88.0%；back15 ±20 87.3% / 同格 48.7% / ≤1 83.3%；back20 ±20 88.9% / 同格 45.5% / ≤1 77.8%；back30 ±20 94.0% / 同格 30.0% / ≤1 73.3%（但 \|delta\|≤10 仅 38.0%、早切 53.3%）；back200 ±20 32.7% / 同格 7.7%。

**代价（必须一起看）**：
- **不是规则推断变强了**：back=200→20 的指标上升主要因为只提前 20 拍，世界发散小；面板在 t0 注入人类目标集，提前 20 拍 ≈ 0.33 秒（60 FPS）的接管余量，实际部署里只剩 20 拍来识别/决策，留给规则自主推理的时间很短；也来不及从远处走到据守格。
- **两条验收仍只有一条擦边达标**：\|delta\|≤20 88.9%（缺省；`shootPickStay:true` 才 91.9%），**位置同格仍只有 45.5%**，远低于用户期望的 >90%；≤2 格 91.3% 不是同格，不能当 >90% 同格。
- **缺省在时机 vs 位置间的取舍**：`shootPickStay:true` 用同格 −18.7pp（45.5→26.8）换 ±20 +3.0pp（88.9→91.9）与召回 +9.0pp（66.9→75.9）；因位置缺口最大且两项时机都 ~90%，缺省关掉它保同格。
- **时长仍短**：召回 66.9%、最长连续 235.1 拍 vs 人类 426.7；需要保留完整 SHOOT 段时仍不够。

```bash
# 新缺省 back=20 闭环面板
bun tools/sim/human-replay/long-shoot-cmp.ts --jobs 8 --out tmp/ls20
# 旧 back=20 口径（若想显式开选位原地）：追加 --over '{"shootPickStay":true}'
```

### 2026-12-15 选位器火线畅通/覆盖修复（DECISIONS §2026-12-15-rule-ai-shoot-fireline-fix）

根因：旧选位打分里车头邻格 `forwardW=1.5` 与靠近敌车 `nearW=1.8` 远大于火线项（`openLanes 0.15 · eCov 0.1 · fireArea 0.045`），且公式没有「当前无遮挡直射敌车数」与「四向可用车道数」——差 1–2 格段里规则常为了车头/近敌挪到火线更差的邻格。

修复（缺省同步 `auto-goal.ts` / `defaultGameTask` / `goalOptionsOf` / `shoot-stance-eval.ts`）：
- 新增 `nowHits`（四向严格无砖/钢/基地直射到敌车格数量）权重 `shootPickNowW=2.0`；
- 新增 `usableDirs`（`laneUse(...,4) !== null` 的方向数）权重 `shootPickLaneW=0.8`；
- `shootPickForwardW` **1.5→0**、`shootPickNearW` **1.8→1.2**；
- 确定性测试：敌车 (2,0)、玩家 (3,20) 朝上，旧权重选 (3,19)（打不到列 2），新权重选 (2,20)（当前直射）。

同快照火线对比（人类 start，≤2 格段；旧 337 行 / 新 341 行）：

| 指标 | 旧规则 vs 人类 | 修复后规则 vs 人类 |
|---|---:|---:|
| 四向通火线 `openLanes`（胜/负） | 2.10 vs 2.08（33/22） | **2.10 vs 2.07（35/25）** |
| 可用车道 `dirsUsable`（胜/负） | 0.58 vs 0.65（23/41） | **0.67 vs 0.65（36/27）** |
| 火线面积 `fireArea`（胜/负） | 31.13 vs 31.06（57/65） | **31.41 vs 30.95（68/59）** |
| 敌覆盖 `eCov`（胜/负） | 1.13 vs 1.16（44/40） | 1.14 vs 1.16（46/39） |
| 当前直射敌车 `nowClear` | 21.1% vs 22.6% | 21.7% vs 22.6% |
| 240 拍预期 `ex240` | 2.31 vs 2.38 | 2.33 vs 2.41 |
| 动态可命中 `nowShoot` | 36.8% vs 39.2% | 36.7% vs 39.3% |

全量面板（x202 · 380 段 · back=20 新缺省）：`|δ|≤10` 86.4% / `|δ|≤20` **90.0%** / 召回 67.7% / 最长连续 237.2；首次落点同格 **43.4%**（旧 45.5，−2.1pp）/ ≤1 78.9%（旧 77.8）/ ≤2 92.4%（旧 91.3）；同拍同格 40.1%（旧 42.7）。仍未完全高于人类：动态命中 `nowShoot`、`ex240` 均值、`eCov` 均值略低；回旧权重用 `--over '{"shootPickForwardW":1.5,"shootPickNearW":1.8,"shootPickNowW":0,"shootPickLaneW":0}'`。

### 2026-12-15 SHOOT 切出契约收紧（DECISIONS §2026-12-15-rule-ai-shoot-exit-contract）

按 `§SHOOT 定位` 的切出表逐条对账并收紧实现与缺省：

- **前提 0（基地安静）**：删除 `shootQuietHold` 全链路参数；任何敌车 `dBase ≤ shootQuietBase`（12）⇒ **立即** `exitShoot()` 写冷却并回 HUNT/DEFEND，不再因已站在位上而豁免。
- **变化 1（DEFEND）**：`inferGoals` 的 `!defend && baseThreatTank===null` 门保留；`GoalController.setGoals` 在目标集合含 DEFEND 时再过滤掉 SHOOT，外部注入/历史集合也不能在守家时执行 SHOOT。
- **变化 3（高价值 PICKUP）**：删除 `shootPickBeatsPickup`；安全可达的 freeze/bomb/fence 必先切 PICKUP。
- **变化 4（expect 低转场）**：删除 `keepWhy` 的 `stanceCellScoreAt ≥ shootPickMinScore` 回退；`expectAtCell(hold)` 低于 `shootHoldMin` 即转场，不再用选位分数续段。
- 测试：新增「已激活 SHOOT 在基地受压进入 DEFEND 时自动退出」「基地安静门失守立即退出并挂冷却」；`tests/nn/auto-goal.test.ts` 58 pass、`bun run build` 通过。

### 2026-12-15 SHOOT 质量优先窄门（DECISIONS §2026-12-15-rule-ai-shoot-quality-gate）

用户口径：SHOOT 是胜率上 80% 的关键，**不能关**；用窄门把 SHOOT 从「空站」改成「有当前火线才打」：

- `pickStanceCell`（新权重 `nowW > 0`）：候选格 `nowHits === 0` 直接淘汰（只在当前有可直射火线的格里选）；旧权重 `nowW=0` 保留原口径。
- 进入/续段：`shootEntryNoLine` 缺省 **false**（重入要求当前 `anyInLine`）；`covered` 分支有当前火线（`anyInLine`）时继续打，且 **不因** `shootMaxTicks`/`shootStaleTicks` 计时退出；无当前火线时最多等 60 拍（缺省 `shootMaxTicks=60`、`shootStaleTicks=60`）；`pickStanceCell` 新开段必须有当前火线，不能只靠未来 `expectAtCell`。
- 位置范围：`shootStandMaxBase` 缺省 40→**16**；`shootEntryPick=true` 保留几何选位器。
- DEFEND 结束的 180 拍 SHOOT 窗口补上 `baseThreatTank===null` 与基地安静门（任意敌车 `dBase ≤ shootQuietBase` 不放行）；修复 g33 k=3010 base=34 时仍开 SHOOT 的空档。

202 局消融（当前代码，x202 从头接管）：

| 配置 | 胜 / 202 | 基地被拆 | 命尽 | 超时 | SHOOT 总拍 | 空转 |
|---|---:|---:|---:|---:|---:|---:|
| 切出契约后缺省（`entryNoLine=true`, max/stale 0, standMax 40） | 52（25.7%） | 77 | 24 | 49 | 375,114 | 52.4% |
| 初版窄门（`entryNoLine=false`, max 240/stale 180, standMax 16, picker 硬门） | 118（58.4%） | 56 | 22 | 6 | 30,687 | 25.3% |
| 再加 DEFEND 后窗口基地安静门 | 128（63.4%） | 52 | 20 | 2 | 27,860 | 24.7% |
| **最终缺省（再把无当前线宽限改 60/60）** | **134（66.3%）** | 47 | 18 | 3 | 10,756 | 20.5% |
| 自选开段关（`--no-shoot-entry-pick --no-shoot-reentry`，60/60） | 132（65.3%） | 43 | 23 | 4 | 7,278 | 24.3% |
| `--no-shoot` 诊断基线 | 147（72.8%） | 39 | 14 | 2 | 0 | — |

结论：切出+窄门把 52→**134**（+82 胜），SHOOT 总拍从 375k 降到 10.7k、空转 20.5%，但离 147 无 SHOOT 基线仍差 13 胜、距 80%（≥162）差 28 胜。剩余差距在：无 SHOOT 时 HUNT 会主动追击；当前 SHOOT 仍只是「站定打当前线」，没有提供比 HUNT 更高的击杀/控线收益（`--no-shoot` 能到 147）。下一步应改 SHOOT 执行层的输出（移动/预判/连杀）或让 SHOOT 与 HUNT 共用追车定位，而不是继续加停留门。

### 2026-12-15 选位器预测火线覆盖（DECISIONS §2026-12-15-rule-ai-shoot-predict-line）

用户指出当前直射判据不科学（敌车会走，走过去+子弹飞行期间早已离位）；改成 N 拍后敌车可达站位：

- `StanceContext.enemyWalk` 为每辆敌车预计算 `walkDistField`（BFS，砖/钢/水挡）；
- 候选格四向无遮挡火线逐格 `k`：`travel = steps·CELL/player.speed + k·CELL/player.bulletSpeed`，敌车走 `ed` 格耗时 `ed·CELL/enemy.speed`；仅耗时 ≤ travel 的可达格计分；
- 每车取最高权重：当前同线(ed=0)=1，需走 `ed` 格=`1/(1+4·ed)`；求和为 `futureHits`，硬门 `maxHitW < 0.2` 淘汰（当前同线或差 1 格可达）；`nowW=0` 旧口径不变；
- 新用例「当前不同线、1 格可走进未来火线也能选中」；`tests/nn/auto-goal.test.ts` 61 pass、`bun run build` 通过。

x202 整局阈值扫描（旧当前直射硬门 134）：任意 >0 →109（拆59/命尽24/超时10）· ≥0.1 →113 · **≥0.2 缺省 →123（60.9%，拆57/命尽16/超时6，SHOOT 11,647 拍 / 空转 21.9%）** · ≥0.5 →131。预测放宽会多开「敌车还没进线」的 SHOOT；0.2 保留 1 格前瞻，代价 −11 胜。

## 基准：人类目标 vs 自我规划（2026-12-12 校准）

「重放人类目标」= `tools/sim/human-replay/human-goal-base.ts`（**危险段快照**起跑，人类标签每 12 拍注入）。
同口径三块面板（当前代码）：

| 面板 | 人类目标臂 | Rule AI 自我规划 |
|---|---|---|
| 9 段危险集（`human-goal-base` / `auto-goal-base --danger-only`） | 8/9 清场、基地被拆 0 | **9/9 清场、基地被拆 0** |
| 174 段危险集（`--danger`） | 92/174 清场、基地被拆 27 | **159/174 清场、基地被拆 10** |
| 整局 185 局（同名开局世界） | 人类原始输入 **175/185**；人类标签注入 **0/185**；目标 oracle **108/185** | **125/185** |

整局版 = `human-goal-game.ts`：从开局世界起跑，人类标签按 game 切片后由 `WorkerPool` 并行注入，
执行器与 `auto-goal-game.ts` 同参。标签臂 **0/185** —— 标签来自人类世界，执行器世界一分叉
`matchKey` 就指向不存在的车/另一辆车，目标层被拖死；**人类标签不能当整局上限**。
`--goal-mode oracle` 只借人类的目标选择（主 HUNT 换成人类在打的那辆车），108/185 < 125/185
⇒ 人类的目标选择对这套执行器更差，**整局缺口不在「选谁」**。

整局配对读数（同拍、同开局世界）：k=2400 击杀 6.6 vs 人类 6.5、场上活敌 3.7 vs 3.8，
但基地 HP **91 vs 118**、玩家 HP **140 vs 183** ⇒ 差距在**挨打**（防守/走位），不在击杀效率。

```bash
# 整局「人类目标回放」臂（三种口径；oracle = 只借人类目标选择）
bun tools/sim/human-replay/human-goal-game.ts --goal-mode all|combat|primary|oracle
# 整局诊断采样（probes / humanProbes / baseHits）
bun tools/sim/human-replay/auto-goal-game.ts --probe-every 240
```


## 倒数 1000 拍接管 → 终局（2026-12-14）— 报告 `reports/last1000-takeover-20261214.md`

`last100-cmp.ts --tail 1000`（202 局，全部录像 ≥1163 拍）。人类臂播原始输入；规则臂注入该拍人类
目标集，之后每 12 拍自算。**窗口内已与人类不可区分**：人类 191 / 规则 **187**（p≈0.42，9:5 翻转）；
同 1000 拍内清场 93 局，其余是 `+123` 拍中位的尾巴。整局面板同轮 **116/185**（基线 113）、
**基地被拆 45**（基线 56，配对 21:10，p≈0.07）。

阶段读数的确认差距（同窗）：DEFEND 基地掉血 **3.54/百拍 vs 人类 2.44**（击杀反而更高 0.43 vs 0.31
⇒ 不是打不死，是弹道没堵住）；规则 HUNT 54% vs 人类 33%、NAVIGATE 0.1% vs 16.1%（人类在占位/等刷新，
规则只在无活敌时导航）；PICKUP 段均 265 拍（人类 72–116）。

已修（缺省生效，均有 A/B + 回归用例）：
- **兜底 HUNT 丢 DEFEND 语义**：`maybeBaseFallback` 插入的 HUNT 不带 `defend` ⇒ 站位走通用追车。
  g154：玩家站在底行敌车北侧，敌车直射基地 70→0 只用 60 拍。修：目标集里有 DEFEND **且这辆此刻
  真的在打基地**（`laneAhead==='base'` / `cellShootsBase`）才带 `defend`。`tests/nn/base-fallback-defend.test.ts`。
- **`defendStanceCell` 无解兜底**：威胁贴家（td ≤4）时 `d ≤ td` 无解 ⇒ null ⇒ 通用站位。修：null 时
  用旧口径 `defendCell`（封裸奔弹道 / 威胁同侧基地带），只接受 ≤8 格可达。
- **躲弹的后撤步被反步护栏清成停步**（`tests/nn/goal-threat-step` 长期红）：`safeStep` 候选顺序里
  后撤放最后（先侧移）。整局不涨不跌，契约转绿。

否掉（读数见报告 §4–5）：拾取看门狗 240→120（多超时）、守位邻格放宽（拆家 57）、守位远侧余量、
躲弹后撤豁免护栏、兜底 HUNT 全量带 `defend`（4 局反丢家）。



- 文档与提交信息：**Rule AI**（不写「规则 AI」「规则目标+执行」）。
- 新文件名 / CLI：`rule-ai-*`；已有模块名 `auto-goal.ts`、`goal-controller` 等保留，避免无收益改名。
- 面板输出标题一律 `Rule AI`；人类臂写「人类」。

## 人类赢 / 规则输的 9 局（2026-12-14）— 报告 `reports/last1000-human-wins-20261214.md`

窗口里 `hWin && !rWin` 的 9 局（0/24/41/61/106/121/125/150/160）逐拍拆解：

- **同窗射击 5–12 vs 人类 7–15，击杀 0–3 vs 3–7**（shots/kill 5–10 vs 2.2–3.3）⇒ 不是枪不够，
  是站位/时机与「伤害撒开」。
- A 类（5 局）站位时序：g61 stance (14,17)↔(15,24) 两列互拉、x 224↔240、460 拍 0 发；g41 hp29
  空路径站桩；g125 掉血时还差 3 步到位；g121 站 (9,23) 朝左开火、玩家 163 血没挨打。
- B 类（2 局）道具压过守家：g24 hp5 追 (23,8)；g160 压力 2.8 在 (14,1) 拿离基地 23 格的炸弹。
- C 类（3 局）接管前在飞弹（g0 k3 70→27）或 base 20 单拍归零。

**继续打磨（本轮最终，缺省生效）**：把 `huntStanceStick` 细化成「贴位 ≤2 格 **或** 敌车 ≤3 格时粘，
且站位不在下一拍实弹上」，再叠 `lowHpRetreat 75`（残血先退到能打到威胁的基地侧格）：
- 倒数 1000 拍窗口 **191 = 人类 191**（翻转 6:6，p=1.0）、基地被拆 **10 vs 11**；
- 整局 **130/185（70.3%）**、拆 37、命尽 18、超时 0（基线 116/45/20/4）；回防剂量 35–90 是 125–130 平台。
- 缺省：`auto-goal-game-run.ts::makeCtl` `huntStanceStick` 开（`RULE_STANCE_STICK=0` 回旧臂）、
  `defaultGameTask.lowHpRetreat=75`；`export-eval-game.ts` 两处镜像同步。
- 原始 9 局修好 5（g0/g24/g61/g125/g150）；剩 g41/g106/g121/g160，新输 g111/g154。
  单条否决记录（DEF 粘滞 116/41、LOCK 98、贴家守位 113/54、看门狗 ≥2 113/47、净进展门 108/46、
  压力丢道具 111/42、集火 115/44、baseSeal 126/189）见 DECISIONS §rule-ai-nine-flips / §rule-ai-stance-stick-lowhp。
- 下一轮：g154 的底行「d≤td 无解 ⇒ 选北侧格」；活锁检测 / footprint 对齐 / 拦截 ETA。

**擦边枪 1px 解锁步（2026-12-14 采纳，DECISIONS §rule-ai-unlock-step）**：到达=左上格进入目标格，
从右进入停在 `+15px`；炮口 `+16`、6px 弹丸擦砖 1–5px ⇒ 四向无解、站桩 0 发（g111 215 拍）。
`controller.ts::unlockStep`：HUNT/SHOOT + `noSolRun≥6` + 基地压力 <1 + 目标 ≤6 格 + 同列/同行 +
炮口确实擦砖 + 挪 1px（整格 free）后该轴有解 ⇒ 走这 1px。
整局 **136/185**（拆 35、命尽 13）、窗口 **196 vs 191**；`RULE_UNLOCK=0` 回旧臂。

**「正在打」优先于「将要打」（2026-12-14 采纳，DECISIONS §rule-ai-shooter-first）**：`huntBaseAhead`
只在场上没有能直射基地的车（`baseShooterNow()`）、且玩家在基地带（row≥18）时接管站位。
全开会把正在打基地的车换掉（整局 131/拆 37）；两门后窗口 **196**、整局 136、拆 35、命尽 13。
全向版（不加签名门）为 −7/35 局翻转 —— 宽触发的 1px 步只是给确定性仿真注入混沌。

### DEFEND 封路格的轴线替身（2026-12-14，缺省生效）— 窗口 192 > 人类 191

上一行指的那一刀做完了，但**诊断先被更正**：g154 不是粘滞位不封路，是**击杀转化**——人类在
k≈330–380 就把底行左行的 468 打死，规则臂守位 (17,23) 从敌车右后角蹭了 84 拍只开 3 枪、0 伤害。
`sealPlate` 按敌车**中心列**枚举封路格，弹丸却从车身**边缘**出生 ⇒ 敌车开过去后，中心列以西那一格
已经在弹丸起点背后。

- `seal.ts::sealsLaneAt`：按弹丸出生点判「这个封路位还封不封路」。
- `goal-defend.ts::defendStanceCell` ① 段：**最近封路格已失效**时，改选车身轴上的封路格
  （同一行/列 ⇒ 既能挡、又能直着打）；最近格还封得住就不换。

读数（x202 倒数 1000 拍 / x185 整局）：窗口 **192 vs 人类 191**（翻转 6:5，基地被拆 **9 vs 11**）；
整局 **130/185（70.3%）、拆 36、命尽 19、超时 0** —— 与基线逐局**零翻转**（只 g83 慢 821 拍）。
否决臂：封路粘滞门 190；轴线优先（无条件 / +1 格 / 只限基地行）整局恒 **127**、拆 39
（机制：整局里最近格通常还封得住，无条件换位 = 多下一次底行，g163 k≈1956 起整局分叉）。
另否决「守位改 top-left 口径」（窗口 190、整局 **113/185**、超时 2）：每个守位格向基地侧移一格，
坦克整体站得太深。

**提前拦截（2026-12-14 采纳）**：`defendList` 为空、玩家已在基地带（row ≥ 18）、且场上有车满足
`approachingBaseColumn`（基地带同一行车道上朝基地列开、≤10 列、能一路开过去）⇒ 把它提前当
DEFEND+HUNT。人类在 g154 就是 row 18–20 中就把它打死，而规则等到 row 23+ 才认。
窗口 192→**193**、整局 132→**135**（拆 34→32）。

**g154 的更正诊断（下一刀）**：不是「同速追不上」，是**目标选择时机**——k≈340 时
`act=HUNT:611`（北面那辆），底行 468 只是场上一辆车；k≈390 它一进主目标，它已经贴到基地。
人类在 k≈330–380 就把它打死。
详见 `DECISIONS §rule-ai-defend-axis-seal` / `§rule-ai-defend-topleft`。

### 兜底窗口内的 HOLD 恢复（2026-12-14 采纳）— 窗口 196 不变、g154 拆家 635→1426 拍

`maybeBaseFallback` 的回防窗口是**纯时间窗**（`frame+120`），不看兜底目标是否还活着。g154 的兜底
HUNT 341 死后，执行器把槽全弹空（`act=HOLD`、`sng=+1`、`shots=0`），而目标层每 12 拍算出的
`DEFEND+HUNT 468` 被 `!ctl.baseFallbackActive` 整段挡掉 ⇒ 玩家在 (16,24) 站 **88 拍**，468 从
(11,20) 走到 (17,20)（人类同窗把它从 250 打到 145）。

修：兜底窗口内连续 24 拍无可执行目标 ⇒ 允许注入（`RULE_FALLBACK_HOLD`，缺省 24）。目标层失联
上限 120 → 24 拍。窗口 **196 不变**、整局 135（−1，g15 长局混沌：k=2580 分叉 36 拍、2500 拍后
敌人 id 全不同；剂量 48/60 拍逐局零翻转，24/36 拍都翻 g15 但只有 24 拍改善 g154）、g154 基地被拆
635→**1426**。

**这一轮否决的七条**（读数见 `DECISIONS §2026-12-14-rule-ai-hold-reinject`）：兜底目标死就让位
（195/134）、DEFEND 目标锁定（194/120）、炮口口径 +16（191/112）、faceWeight 0/4（188/191、
110/121）、粘滞改用实际炮口（188/116）、注入 DEFEND 转状态标记（191/135）、`cellCanHit` 全局
收紧。共性：g154/g160 的差距在**运动层**（同速尾随 40 血车 160 拍 0 发；背击站位走进第三方炮口
线），目标层再调只会稀释优先级。

> ⚠️ 上段「160 拍 0 发」后被推翻（同日 `DECISIONS §rule-ai-chase-no-fire`）：`stats.shots` 与引擎
> `fireDone` 会脱钩，当前缺省臂 k=330→362 实际开了 2 枪。真实差距是 468 从 145 打到 40 后
> **最后 40 血在底行补不掉**；人类 k=225 直接打死。「中心点无解 ⇒ 实际炮口再判」兜底实测
> 窗口 191 / 整局 124 ⇒ 否决。下一刀是**残血补刀**，不是开火判定，也不是锁目标。
>
> **判定口径路线已封闭**（同日另两条）：残血 ETA 补刀 193/124（`§rule-ai-finish-eta`）、
> 四处判定起点一次性统一到 `muzzleOf` **188/105**（`§rule-ai-muzzle-unified`，整局 −30）。
> 机制：真实停靠偏格点 0–15px，**格中心判定实际是对停靠不确定性的容错**，不是 bug；
> 精确炮口起点落在车身外、会被相邻砖把真解判掉。整条路线全负且机制明确，不要再切。
>
> 2026-12-18 统一模型重构重新审视了这条路线：不是只把中心换成炮口，而是把出生点、精确弹速、
> 6px AABB、地形顺序、砖清除全部对齐引擎；结果见「开火命中预测统一」一节。

### 贴边南下拦截：采纳「发现半」、弃用「记忆半」（2026-12-14）

判据 `defend-threat.ts::downLaneFiringThreat`（敌车朝下、那一列到底行无钢、底行朝基地方向
能到 base/环墙）⇒ 站位层 `edgeInterceptCell` 把站位拉到「敌车列 + 玩家行」，即**直射位与基地
之间**。剂量门只留两道：环墙剩 ≤4 块砖、基地 hp ≤50（`edgeGateOpen`，`RULE_EDGE_INTERCEPT=0` 关）。

| 臂 | 窗口 x202 | 整局 x185 | 拆 | 命尽 |
|---|---:|---:|---:|---:|
| 拦截关 | 196 | 135 | 36 | 13 |
| 只发现（**缺省**） | 196 | 135 | **34** | 14 |
| 只记忆（承诺） | 196 | 133 | 36 | 15 |
| 记忆+发现 | 196 | 134 | 35 | 14 |

- `RULE_EDGE_DISCOVER`（缺省开）：tracked 不合格时主动找「最贴基地的合格车」并接它。
- `RULE_EDGE_HOLD`（缺省关）：记住已判定的 id，tracked 切换时仍保持拦截位 —— 用户口径的
  「拦截承诺」。机制上对，但**本面板 −2 胜且没修好 g26/g138**，所以只保留开关。
- 被否决的三条 DEFEND 标记实现（塞 `defendList` / 锁目标+`hunt.defend` / 采纳剂量上两者）
  见 `DECISIONS.md §2026-12-14-rule-ai-edge-intercept`：标记会把站位先送进 `defendStanceCell`，
  截击位不可达时就停在守位干等（g154 383/316 拍就被拆）。
- **不要再做的三件事**：① 给这一族加 DEFEND 标记（三臂全负）；② 用 `--every` 非 12 做逐拍对比
  （`every` 是目标重算间隔，改它会改轨迹：g61 every12=2453 拍、every6=1801 拍）；
  ③ 拿 ±1 局读数当结论（同二进制重跑 0 差异，但改一行无关代码就翻 1 局）。

## 人类对齐调优工作法（2026-12-14 实战总结）

> **铁律：A/B 为负不是结论，是诊断起点。数字一降就回退 = 浅尝辄止，等于没做。**
> 否决的门槛是「**机制已定位、修正后仍为负**」，不是「第一次跑不到基线」。

### 五步

1. **先看人类**：同一局同一拍并排读 `H`（人类）与 `R`（规则）行：位置、朝向、开火拍、击杀拍。
   找的是**差异种类**（位置深度？节奏？目标？），不是分数。
2. **定假设写成一道门**：把人类的那个具体做法变成一个**窄条件**（例：「玩家已在 row ≥ 18 且没
   任何 DEFEND 威胁 且 车在基地带同一行车道朝基地列开」），不要一上来就全局改。
3. **两面板全跑**：窗口（`last100-cmp --tail 1000`）与整局（`auto-goal-game`），两个都记。
4. **负了先拆局**：`tmp/diff-full.ts A B` 看 `gained/lost`；挑 2–3 局翻输的跑
   `--trace-game N`，用 `diff` 找**第一个不同的拍**（`R k=`/`H k=` 行），再回代码看那个分支。
   需要计数器就临时加（`bs/bns/bnt/bcv/bbb` 五桶、`st/rdy`），**看完就撤**。
5. **修机制重测**：只有修完还负才退回，并在 DECISIONS 写清**机制**（不是只写胜场差）。

### 本次实战：五个臂的真实归宿

| 臂 | 读数（窗口 / 整局） | 结果 | 关键机制 |
|---|---|---|---|
| c5 底行无钢射界 | 192 / 131→**132** | 采纳 | 底行车队提前进 DEFEND |
| 守位改 top-left 口径 | 190 / **113** | 否决 | 每个守位格向基地侧移一格 ⇒ 车站太深 |
| 「玩家南边 + 轻松摸到底行」优先 | 192 / **130**、再加基地距离门 **125** | 否决 | 南部游车抢主目标（+7/−9 抖动） |
| c6 全开（往基地列靠） | 192 / **126** | 否决 | 触发面太宽，提前守「还远着的车」 |
| **c6 窄门（无 DEFEND + 玩家在基地带）** | **193** / **135** | **采纳** | 抄人类的位置深度（row 18–20） |

### 本次踩到的四个真坑（以后先查这四个）

1. **整格挡路判定的 0.8px 误判**：`tankBlockingStep` 用整格步长 + AABB，相隔 44px 的车只要与
   「下一格矩形」差 0.8px 重叠就判「被挡」⇒ 任何「被挡就停/侧移」的臂都会把车**钉死**
   （g16 k=32：`xy` 卡在 305.1,192.0 到局终，整局 −18 胜）。
2. **开火节流 50 拍**：玩家 `nextFireInterval ≈ 826ms`；「打不中」很多时候是**窗口只有 2 个开火槽**，
   不是判据错——先算槽数再改开火。
3. **`tryDirectFire` 的先转向后开火**：`player.dir !== bestDir` 时只转向不开火；被贴住的车身让
   那一步走不了 ⇒ 原地抖 100 拍。放宽命中框（`aimBox/fireBox`）不解决这个问题。
4. **HUNT 里停拍/侧移 = 丢节拍**：同一族三臂（站住打 / 侧移 / 等一拍）全部更差（119/114/105）；
   这个族已被走过两次（`huntNoLosStep`/`huntTurnGate` 的 A/B 也是负）。要改就改**去哪站**，不是"停"。

### 可复用配方

```
# 两面板（每次决策必跑）
bun tools/sim/human-replay/last100-cmp.ts --games 202 --jobs 8 --tail 1000 --out tmp/last1000-X
bun tools/sim/human-replay/auto-goal-game.ts --jobs 8 --out tmp/auto-goal-X
# 逐局翻转（先看哪些局翻输）
bun tmp/diff-full.ts tmp/auto-goal-base tmp/auto-goal-X
# 单局首个分叉（H/R 同文件，直接 diff）
TRACE_ALL=1 bun tools/sim/human-replay/last100-cmp.ts --games 202 --jobs 1 --tail 1000 \
  --out tmp/gN --trace-game N
```

## 开火命中预测统一（2026-12-18）

> 计划：`plan/rule-ai-hit-model-refactor.plan.md` · 审计：`docs/rule-ai-hit-model-audit.md` · 决策：`DECISIONS.md §2026-12-18-rule-ai-shot-model-unified`

- **单一核心**：`src/ai/rule/shot-model.ts` 是 Rule AI 唯一的开火命中预测物理核心。所有入口只传坦克/假想坦克位置（左上角 + w/h），不再传「弹丸中心」；出生点公式 `shotSpawnAtX/Y` 与引擎 `SimulationCombat.tryFire` 逐字一致（`- BULLET/2 + dir*(w/2)`，`BULLET=6`）。
- **引擎同口径**：逐拍离散（dt=1）、真实本拍弹速 `nextShotSpeed(world, shooter)`（`spawnBulletSpeedPxPerTick` 同源 `bulletSeq/frame`）、越界 `> FIELD`、地形先于坦克、`x+w-1` 格覆盖、钢/基地必停、水不挡、砖 `clearTick` 看在途玩家弹、命中用严格 AABB。
- **预测与策略分层**：`predictShot*` / `evaluateShot` 只填 `ShotTrace` / `ShotEvaluation`（frozenTick / liveTick / outcome / block），不含阈值；`shotSolution` 保留 `FROZEN_SAFE_PX` / `AIM_PREDICT_MAX_TICKS` / `LEAD_MIN_PROB` / prob 0.3 等策略判决；`hasShotSolution` 语义 = 「任一方向存在冻结或匀速命中解」。
- **删除的旧口径**：`interceptTickAt`、`interceptTickEngine`、`TURN_MUZZLE_GATE_TICKS`、`muzzleAim` / `aimBox` / `fireBox` 选项与分支；`lead.ts::muzzleOf` 改为重导出 `shot-model.muzzleOf`（修正 `-2` 偏移）；`threat.ts::muzzleOfTank`、`predict.ts::muzzlePoint`、`grid.ts` / `seal.ts` / `threat.ts` 的重复出生点公式统一调用 `shotSpawnAt*`；`predict.ts::earliestHitAlongPath` 地形带/命中盒对齐引擎。
- **速度口径**：本拍开火决策（`tryDirectFire` / `sideShotBest` / `holdTurnFire` / `dodgedShotHitsBase`）用 `nextShotSpeed`；站位/未来预测用基速 `tank.bulletSpeed`。
- **防回退测试**：`tests/nn/rule-ai-shot-model.test.ts` 13 条（引擎 parity、炮口压钢、6px 擦边、先地形后坦克、水/砖、clearAt、evaluateShot、假想站位、旧 API/死开关与出生点公式唯一性）。
- **验证**：g93 接管 `rWin:true`（`rTicks:1031`、`rKills:6`、`rBaseHp:120`、`rHp:263`）；classic35 2100 局（`--seed0 43895720`，`tmp/rule-hard-refactor.jsonl`）**1606/2100** vs 改前窄修 1527（+79）、历史基线 1528（+78）；击杀 37623 vs 36821、命中 92463 vs 91077、开火 123906 vs 127394、平均拍 4774 vs 4967。

## 命名规则


### 末 1000 拍对齐 · g178 拾取门控（2026-12-14）

`bestPickup` 的兜底 `d <= near` 会越过档位门：DEFEND 期 `mediumTypes=NO_PICKUPS` 只关掉
中价值自己的分支，近半径仍把它收走（g178 基地 6 血还去 5 格外捡 `tank`）。已加窄门
`o.defending && baseHp <= 10` ⇒ 低/中价值不可顺捡（高价值仍可）。两面板逐局与基线 0 差异
（窗口 196 / 整局 135·拆 34）；g178 行为修正但仍告负（接管瞬间已是死局）。
更宽的门（整档禁 DEFEND 期中价值、或低+中一起禁）都会掉整局胜场，已记进 DECISIONS。

### 末 1000 拍对齐 · g61 低价值拾取门（2026-12-14）

g61 的败因是一次 DEFEND 期拾取：基地已 77/120、走廊装甲在场，规则仍去 6 格外拿
`repair@9,3`（离基地 24 格），被拖走后基地归零。已加「DEFEND + 基地已受损 + d>5 +
离基地 >8 ⇒ 低价值不捡」窄门。窗口 196→**197**（worse 只剩 {160,178}），整局面板
**逐局 0 差异**（135 胜 / 拆 34 / 命尽 14）。更宽的门都实测掉整局胜场，记录见 DECISIONS。

诊断工具：`TRACE_BULLETS=1` 可在 last100 轨迹里逐拍打印基地带附近的在飞子弹与归属。

### g160 诊断（2026-12-14，未收）

`TRACE_HITS` 逐拍归属证实：规则 10 次命中全落在贴身小车，**652 全程满血**；玩家被新生车顶在
顶部口袋 (4–9,1–7) 卡死 ~350 拍。看门狗式「放弃当前目标」（`stallAbandonTicks`）能救这局
（窗口 197→198），但整局面板 135→120，已否决，详见 DECISIONS §rule-ai-g160-stall-probe。

### 2026-12-15 SHOOT 出场条件分析与非防御出场门（DECISIONS §rule-ai-shoot-exit-drain-prewarn）

x202 有效 SHOOT 段 1767 次出场（严格互斥）：
- **77.1% 真实出场**（原始 SHOOT 消失）：出场拍人类 93–100% 开始按方向键移动（段内 hold 仅 5.6%），下一目标 HUNT 32.8% / NAVIGATE 13.5% / FREEZE 13.8% / HOLD 9.4% / PICKUP 6.2%；此时 `defendThreats>0` 仅 3.7%、`baseThreatTank` 0.1%、最近敌 dBase 中位 20；`expect240<0.5` 2–11%、`expect60<0.5` 34–60%。靠 #1 DEFEND 门抓不到，且等它成立中位晚 205 拍（900 拍内不成立 52%）。
- **22.9% DEFEND 混合出场**（`DEFEND+SHOOT` 严格互斥切出）：玩家几乎不动（4.2%）、仍开火（84.2%）；最近敌 dBase 中位 15，dBase≤16 占 58%。
- **中心格 vs 左上角**：把规则 `cellOfTank` 换中心格后 label DEFEND⇒规则 0%（原 17.4%）、混合出场 defendN 100%（原 46.2%），但整局 129→112 / gate0.5 134→119（守位几何按左上角标定）；**否决全局改缺省**，仅保留结论供离线分析。
- **新缺省（gate0.5）**：`shootExitDrainHorizon=120 / DrainMin=0.9`（无火线 + 短窗 expect<0.9 主动退）+ `shootExitPreBase=24`（dBase≤24 + 进攻几何前置预警）。整局 134→**139/202（68.8%）**（拆 37 / 命尽 23 / 超时 3 / 击杀 p50 20）；但长面板召回 8.3%→**5.3%**、delta p50 44——出场门缩短了 SHOOT 段长，和召回目标仍冲突；距 80%（162）差 23 胜。
- **2026-12-15 21:15 基线纠正（DECISIONS §rule-ai-shoot-restore-legacy-defaults）**：验收门槛是 HEAD 4afce2d5 的 `last100-cmp --tail 1000` **197/202**（不是从头 147）；上述 drain/pre/gate0.5 缺省已撤回为 opt-in，`defaultGameTask`/CLI 恢复旧 SHOOT 缺省后 `last1000=197/202`、从头 147。对齐优先臂读数（长面板召回 35% / 接管 11/14 / last1000 188；stanceHop 续接臂召回 54% / last174）仍以 last1000 回退为代价，硬门②未达，继续改执行/选位。

### 2026-12-15 长 SHOOT 对齐臂 pd50（opt-in；last1000 197 不回退 / 接管 13/14）

`--over` preset（不改缺省；默认 `last1000=197/202`、从头 `147/202` 保持）：

```json
{"shootEntryPick":true,"shootPressureMax":0,"shootAfterTick":0,"shootStandMaxBase":40,"shootExitPreBase":20,"shootEndgameOff":4,"shootPickGateW":0,"shootStaleTicks":60,"shootPickBaseW":0,"shootPickNearW":0,"shootPickStepW":2.5,"shootEntryMinHp":200,"shootEntryMaxRow":23,"shootPostDefMinHp":50}
```

- 读数：`last100-cmp --tail 1000` **197/202**（losses 110,147,160,165,178）；`long-shoot-cmp --min-len 1000 --back 15 --until-end --first-only` **13/14**（仅 g188 阵亡；默认 12/14）；`--min-len 200 --back 20` 380 段：δ p50 −7、|δ|≤10 76.6%、精确率 100%、召回 **21.6%**（默认 1.9%）、落点同格 24.6% / ≤1 71.1%、同拍同格 19.6% / ≤1 57.1%。
- 三个新 opt-in 门：`shootEntryMinHp`（picker 入口最低血）、`shootEntryMaxRow`（picker 入口行上限）、`shootPostDefMinHp`（DEFEND 后 180 拍 postDef 窗口最低血，独立于前者）。
- 消融：`shootEntryMinHp` 是 last1000 承重门（=0 ⇒ last1000 191、g188 通关）；`shootPostDefMinHp=50` 保 g158（=0 ⇒ last1000 196）；`stale120` 11/14+196、`endgameOff2` 12/14+192、`dodge` 12/14+194 均否决。
- 未解决：take 差 g188（hp 门挡住低血重入 SHOOT，v2 无门时 hp7 重入通关但 last1000 191）；g160/g178 未翻胜；长段持续比低（<0.25 占 64.3%，平均 313 vs 人类 1597 拍），已定位到冰面滑出据守格（`covered=0` 反复换格/退出）与 HUNT 追车，需改执行。详见 DECISIONS §2026-12-15-rule-ai-shoot-align-arm-pd50。

### 2026-12-15 对齐臂全局从头接管补齐（`shootAlignTakeoverOnly`：111→147）

- 现象：pd50 全开在 x202 **从头整局接管**只有 111/202（默认 147）；消融定位到 4 个承重旋钮 `shootPressureMax:0` / `shootAfterTick:0` / `shootStandMaxBase:40` / `shootEntryPick:true`（其余旋钮单开均 147）。长 SHOOT 接管与从头开局早期**完全同态**（g27 t0=357 / base=120 / 剩敌 20 / preSig CARVE+SHOOT），人类在该处选 SHOOT、规则自选 SHOOT 却丢节奏，状态门无法区分。
- 决定：新增 opt-in `shootAlignTakeoverOnly`（进对齐臂 preset）+ 上下文 `takeover`（`long-shoot-cmp-run` / `last100-cmp-run` 在 t0 注入人类目标集 ⇒ 置 true；`auto-goal-game` 自跑为 false）。非接管上下文时 4 个承重旋钮回落面板默认（0.2 / 600 / 16 / false），其余中性旋钮保留。
- 新对齐臂 preset：
  `{"shootEntryPick":true,"shootPressureMax":0,"shootAfterTick":0,"shootStandMaxBase":40,"shootExitPreBase":20,"shootEndgameOff":4,"shootPickGateW":0,"shootStaleTicks":60,"shootPickBaseW":0,"shootPickNearW":0,"shootPickStepW":2.5,"shootEntryMinHp":200,"shootEntryMaxRow":23,"shootPostDefMinHp":50,"shootAlignTakeoverOnly":true}`
- 读数（x202）：从头整局接管 **147/202**（= 默认；原 111）；last1000 **197/202**；长 SHOOT 接管 **13/14**；380 段对齐面板召回 **21.6%**、δ p50 **−7**、落点同格 24.6% / ≤1 71.1%（与 pd50 一致）。默认口径复核 147 / 197 不变。详见 DECISIONS §2026-12-15-rule-ai-shoot-align-takeover-gate。

### 2026-12-15 对齐臂设为默认（用户裁定）

- 默认值更新：`defaultGameTask` / `goalOptionsOf` / `auto-goal-game.ts` / `human-goal-game.ts` / `export-eval-game.ts::ruleGoalOptions` 的 SHOOT 缺省全部 = 对齐臂 preset + `shootAlignTakeoverOnly:true`；`alignFallback` 回落全部对齐旋钮到旧默认，从开局自跑与旧默认逐项一致。
- 新默认口径（无 `--over`）：`auto-goal-game` 从头 **147/202** · `last100-cmp --tail 1000` **197/202** · 长 SHOOT 接管 **13/14** · 380 段召回 **21.6%** / δ p50 **−7** / 同格 24.6% / ≤1 71.1%。

### 2026-12-17 出生闪烁期基地威胁与开火时机（g14 拆→胜；DECISIONS §2026-12-17-rule-ai-spawn-blinking-base-threat-and-fire-timing）

- **问题（g14-t1500-rule-takeoff）**：bonus armor 在 col12 出生位（中心 13,1）直射基地；旧目标层/执行器所有循环都 `spawnTimer > 0` 跳过，直到落地才认，基地 120→0（拆 362 拍）。
- **实现**：`isDefendThreat` 闪烁期只要出生位中心格 `cellShootsBase` 即为 DEFEND 威胁（立即 DEFEND+HUNT）；`baseThreatTank` / `basePressure` / `bottomRowPrecursor` 同步纳入；`pathing.matchEntity` 用 `spawnId` 只匹配目标集明确指向的闪烁期车；`aim.spawnInvulnTicks / hitAfterSpawnInvuln` + `controller.tryDirectFire` 要求命中拍落在无敌结束之后（车心口径扣半个车身飞行拍数，loose 松枪跳过闪烁期）。
- **读数（x202）**：g14 **拆 362 → 胜 1358（基地 77）**；尾 1500 **186→187/201**（仅 +g14，无新负）；尾 2000 **190→188/201**（新负 g160/g165）；整局从头 **147→147/202**。否决「闪烁期按完整 DEFEND 判据含环墙位」：整局 140/202（−7），只保留直射基地窄门。
- **测试**：`tests/nn/spawn-base-threat.test.ts` 4 条（闪烁期直射基地进 DEFEND+HUNT / 非威胁出生位排除 / 无敌拍边界 / 执行器首枪必命中不提前打空气）。

### 2026-12-17 冰冻期全 HUNT + 闪烁期完整 DEFEND 判据默认（g160/g165 修复；DECISIONS §2026-12-17-rule-ai-freeze-all-hunt-and-spawn-full-defend）

- **冰冻期目标层**：`auto-goal.ts::inferGoals` 在 `world.freezeTimer > 0` 时返回所有存活敌车（含闪烁期）的 `HUNT` token，不输出 `SHOOT`/`NAVIGATE`；保留 `PICKUP`（EMP/freeze）与 `DEFEND` 标记。顺序固定：基地威胁 → 贴身 ≤5 格（`nearBase` 时关闭）→ 静态威胁分 → id，避免 12 拍重排换靶。
- **环墙与守位**：`grid.ts::baseInLine` 冰期把活环墙砖视同基地格；`auto-goal.ts` 冰期不再发已被足迹覆盖的 leash `NAVIGATE`。
- **闪烁期判据**：`defend-threat.ts::isDefendThreat` 对 `spawnTimer > 0` 走完整 DEFEND 判据（含环墙射击位），删除窄 `cellShootsBase` 分支。
- **读数（x202）**：严格全 HUNT + 窄判据：尾 2000 **191/201**（+151 +160 +165，0 负）· 尾 1500 **187/201**（0 翻转）· 整局 **144/202**；完整 DEFEND 判据（默认）：尾 2000 **192/201**（+111，0 负，超人类 191）· 尾 1500 **187/201**（+35 -127）· 整局 **139/202**。整局负翻转后续单独立项。
- **测试**：`spawn-base-threat.test.ts` +1（环墙射击位出生车）；`auto-goal.test.ts` +1（冰期全 HUNT / 无 SHOOT、NAVIGATE / 保留 PICKUP）。

### 2026-12-19 g36 三问题修复（开火/转弯顺序、死胡同回头、底行对枪落点）

- **0:17 开火与转弯同拍**：`GoalController` 记录本拍开火瞄准方向 `fireAimDir`；同拍既有开火又转弯时，开火方向 == 当前朝向 ⇒ 先打再转（仅冷却就绪才原地开火并推迟转向），否则先转再打（以开火方向提交转向）；最终提交方向与开火方向不一致 ⇒ 取消这一枪。`predict/threat.ts::closeAlignedDuelEnemy`（垂直错位 < 半格、间隙 ≤3 格、敌车炮口覆盖玩家）命中时 `evadeProposal` / `dodgeProposal` 不做横向脱离，优先转向开火对枪。旧 `idx22 huntEvadeMuzzle` 单测几何改到 4 格（门外）以保留枪口躲弹契约。
- **0:13 死胡同回头对枪**：`deadEndReverseDir`（直行 ≤6 拍撞墙且垂直两向被封 ⇒ 预测原路回头）+ `alignedLaneClear` + `laneAlignDir`；`StanceSelector.tryDeadEndReverseDuel` 仅在 DEFEND 期、无其它 defend target、间隙 2–5 格、敌车中心行 ≥ GRID−10、玩家正朝敌车、对齐线路无阻挡时锁定；`drive` 先像素对齐敌车行/列，再 `tryDirectFire`，对齐后无开火解则落回常规驾驶不干站。
- **0:08 底行对枪落点**：`southLandingCell` / `southLandingDuelCell`（南下转直击、落点列一路可通行、玩家底行、`pTicks + 4 < eTicks`、无其它 defend target、落点距玩家 ≤3 格）。**触发条件收紧（满池隔离教训）**：① 站位策略是单一开关 —— `drive`/`controller` 的落点模式必须要求 `lastStrategy === 'south-landing-duel'`（旧版不看策略，`southLandingDuelCell` 成立即接管，把 `bottom-row-priority`/`sticky` 对局也拖去蹲点，LD-only 1736）；② 只在 `south-intercept` 持续抖动 ≥24 拍且玩家朝向翻转 ≥1 次后接管（真正 0:08「来回横移不敢进火线」；原地干站/刚进策略不接管）；③ 切入段（距落点 ≤3 格）不提前开火/不闪避，进入落点前按 `landingEntrySafeDelay` 未来 10 拍安全拍择时，到位像素对齐（`floor(x/16)` 到位会停在格右缘错位 ~14px）后向北对枪。
- **验收**：三机制临时环境开关隔离后逐项跑 2100 局（基线全关 1741）：仅开火/转弯 1754（+13）· 仅死胡同 1743（+2，0 胜转负）· 仅底行落点 1742（+1，0 胜转负）· 全开 1754（+13）。g36 回放 `stageclear k=3153 base=70 kills=20/20 lives=3`。回归 `tests/nn/rule-ai-g36-fixes.test.ts` 18 条；`bun run check` / `bun run build` 绿。临时隔离开关已移除，逻辑固定启用。
