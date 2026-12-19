# Rule AI 决策归档（DECISIONS.md 条目迁移）

> **定位**：本文档承接 2026-12-11 ～ 2026-12-19 Rule AI 时代散落在 `DECISIONS.md` 里的 175 条成篇正文
> （原 `§2026-12-11-*` ～ `§2026-12-19-rule-ai-*`，行 15858–20886）。清理后 `DECISIONS.md` 不再收录 Rule AI 条目。
>
> **三类去向**：① 已被单元测试固化的机制 → 直接删除，知识载体是 `tests/nn/*.test.ts`；
> ② 可测但当时缺测试的 → 补回归测试后删除；③ 无法单测的用户口径 / 验收基线 / 否决清单 / 诊断结论 /
> 工具口径 → 去芜存菁收敛到本文档。
>
> **维护规则（2026-12-19 用户裁定）**：Rule AI 的新决策**不再写入 `DECISIONS.md`**。
> 能落成单元测试的落测试；不能落测试的（口径、禁令、验收基线、否决清单、诊断结论）追加到本文档；
> 纯 A/B 读数 / 参数调优 / 探针结论进 `docs/*.progress.md` 或报告，禁止双写。

---

## 1. 用户口径与验收基线（硬约束，优先级最高）

这些是用户在录像/接管场景中逐字给出的口径，后续任何 Rule AI 改动不得违背。

| 口径 | 内容 | 来源 |
|---|---|---|
| SHOOT 定位 | 「shoot 的目标是据守位置！不是敌人！也不能因为击杀敌人而结束」；安全位置 + 基地无威胁 + 无特定目标（谁进火线打谁）；结束只有四种变化：敌车打基地→DEFEND+HUNT / 被炮口覆盖→HUNT / 高价值道具可达→PICKUP / 预期不足→转场 | §2026-12-13-rule-ai-shoot-position（§42） |
| HUNT 定义 | 「hunt 的定义是与敌人追逐厮杀……hunt 没有位置目标，所以没有走到位的说法」；五条 goal/target 切换见 `docs/rule-ai.md §HUNT 的定义与切换` | §2026-12-12-rule-ai-hunt-definition（§46） |
| DEFEND 定位 | 「defend 用于表征基地处于威胁中的游戏片段；所有正在威胁基地的敌人都是 defend target……defend 没有 target 格子；defend 期间必须叠加 hunt goal」 | §2026-12-13-rule-ai-defend-marker（§50） |
| 全局启用 SHOOT | 「要全局启用 shoot 目标」；整局面板新旧缺省统计不可分（McNemar p≈0.38），裁决以用户口径 + 接管臂 84→104 为依据；`--no-shoot` 保留旧链路 | §2026-12-12-rule-ai-shoot-default（§40） |
| 统一参数、禁止分流 | 禁止「按面板 / 窗口 / 上下文用开关或参数分流」应对不同接管场景；`huntFaceEta`/`huntWoundW` 保持 opt-in | §2026-12-16-rule-ai-defend-shoot-label-and-faceeta-wound-rejected（§113） |
| 验收门槛 | `last100-cmp --games 202 --jobs 8 --tail 1000` = **197/202** 是唯一验收门槛；从头接管 147/202 明确「不作替代门槛」；不得用降 last1000 换对齐 | §2026-12-15-rule-ai-shoot-restore-legacy-defaults（§110） |
| 危险段预算 | 人类**没赢**的局，规则臂预算 = 接管时剩余敌数 × 300 拍；人类赢了的局维持 `frames + 2400` | §2026-12-14-rule-ai-tail700（§72） |
| 残局判据 | 不能用剩余敌数，要用**基地受威胁压力**（`basePressure` 是因果判据，剩余敌数只是代理） | §2026-12-13-shoot-endgame-off（§49） |
| 回防触发 | 「挨打之后回防」，不是「已经能打基地就插队」（`urgent` 臂 −3 胜/+6 拆，已删） | §2026-12-13-rule-ai-base-alert（§61） |
| 限制条件数量 | 用户曾要求 hold-fire「只留不朝基地 + 还在冷却两条」，实测放开用 43 局完成率换命中总数（受击 2.4×）⇒ 维持全 5 条件。这是「用户要求 vs 数据」冲突的裁决先例 | §2026-12-11-hold-fire-limits-price（E2） |
| Stage 1 工作点 | 用户裁定接受执行器缺省工作点（速度买枪数不买命中率）；重开须新 `--out` + 预注册兑换率 + 建掩体模型后重跑五臂 | §2026-12-11-stage1-operating-point（E13） |
| 直击基地在飞弹拦截 | 「player 不能躲闪直击基地的炮弹，也不要提前规避；应提前移动到这些炮弹的前进路线上开枪对消，来不及就用身体硬扛」；地形上真能命中 base 的在飞敌弹免除全部避弹/提前规避路径，改走 priority 45 的 `baseIntercept` 提案（对齐弹带 3px 内即转向开枪对消；否则移入弹道车身压线；命中拍严格早于基地命中拍）。回归 `tests/nn/rule-ai-g89-fixes.test.ts`；验收：g89 接管 `gameover k=1134 base=0` → `stageclear k=2905 base=84 kills=20/20`，2100 局 **1699/2100**（基线 1691，+8） | 2026-12-19 g89 反馈 |

---

## 2. 承重默认值及其理由

> **以代码为准**：`src/ai/rule/contracts/options.ts` 的 `DEFAULT_GOAL_OPTIONS` / `DEFAULT_GOAL_CONTROLLER_OPTIONS`
> 与 `tools/sim/human-replay/*-run.ts` 的 `defaultGameTask` 存在口径差，且多处缺省在后续条目里被反复调整
> （同一面板常出现 src 缺省与面板缺省不同档）。改动前先读代码，不要相信本表或旧条目的数值。
> 下表只列「改错会静默掉胜率」的承重项及其理由。

| 项 | 承重理由 / 反例 | 来源 |
|---|---|---|
| `shootStaleTicks` | 必须「有开枪证据」才续 SHOOT，否则目标层自锁（g77 1694 拍 1 发）；取值按「3 秒整 + 另两面板无回归」，不按单局最优（120/150 非单调说明时序混沌） | §67 |
| `shootEntryMinHp` / `shootPostDefMinHp` | 入口血量门是 last1000 197 的承重门；<200 回退到 191–194（低血 SHOOT 站桩被拆家），尾 2000 准入臂又把它改 0 | §111、§117 |
| `shootPickGateW` | 当前同线才开段；回 0.2 掉到 123–129 | §109 |
| `huntBlockBase` | 全局 12/4 均负；DEFEND 内按方向门控也负 | §117 |
| `baseShooterFirst` | 必须放在 `defending` 覆盖之后，否则防守段永不生效 | §117 |
| `pickupValueBonus` | 炸弹/EMP/冻结按 `d-bonus` 计分；4 优于 8（137 vs 136） | §68 |
| `lowHpRetreat` | 残血回撤对保局面有价值；收太紧掉胜率 | §76 |
| `multiHunt` / `multiHuntBand` | 无界多槽负收益（弹槽 +28%）；只给「真正要拆家」车（dBase≤6）才有 +5 | §46、§47 |
| `shootExitDrainHorizon` / `shootExitPreBase` | 设为缺省会让 last1000 掉到 188–194，故历史上只作 opt-in | §109、§110 |
| `baseFlatFace` | >0 时躲弹层直接 return、站位不换目标（defend1 门控） | §24 |
| `huntStanceStick` | 贴位≤2 或敌车≤3 才粘；粘滞位下一拍挨实弹则不粘 | §76 |
| `threatStepWindow` | 入口门无损点；缺省曾是 5，`--entry-gate` 用 7 | E30 |

---

## 3. 已否决机制清单（防重开旋钮）

以下机制都做过确定性 A/B 且为负或不可分，**不要重新引入**；如要重做，必须先答「当初为什么负」。

| 机制 | 结论 | 一句话原因 | 来源 |
|---|---|---|---|
| ETA / 预测选位（`pickStanceEta`、`pickStanceByPath`） | 否决 | ETA 是瞬时量、抖动成本吃掉收益；预测与决策自激（反馈回路不稳定） | §21、§89 |
| `huntHoldCell`（原地等目标进列） | 否决 | 「目标轨迹会经过我的列」≠「那时我打得到」；上限 140 拍 hunt1 59.5% | §19 |
| `huntLocalCover` 深版（覆盖分代理） | 否决 | 只看「有解」不看「这一枪后还能维持几拍」；属策略层重写 | §16、§17 |
| `baseRescue`（队首插队） | 否决 | 打断清场节奏，完成率掉 1.7pp；必须做成主 HUNT+副 DEFEND 并发 | §17 |
| 无界 `multiHunt` | 否决 | 队列次要目标也要 setGoals 清路径，弹槽 +28% | §46 |
| `faceEta` + `wound` 加权 | 否决 | 打断站位换命中面，整局长程必亏（147→131–139） | §113 |
| 中心格对齐缺省（`cellOfTank`→`centerCell`） | 否决 | 规则守位几何按左上角标定，全局改中心格整局 −15~20 胜；口径对齐只用于离线分析 | §109 |
| `urgent`「不等掉血就插队」 | 否决并删除 | 路过射界抢主目标 ⇒ −3 胜、拆 +6 | §61 |
| `shootRoutePredict` / `shootRouteFace` | 否决 | 有解桶两臂已持平；缺口不在「不知道它会拐」 | §49 |
| `huntSpray`（就绪即扣扳机） | 否决 | 多出的 738 发全打在空走廊，击敌率 74.5%→45.9% | §67 |
| `defendFarFallback` | 否决 | 远回退改变站位但末 500 胜/拆不变、mean +56；救 g178 的是 SHOOT 不自锁 | §67 |
| 底行拦截位强插 `defendStanceCell` | 三轮否决 | 只修到个别局；主因是早期漂移/追远车离开基地带，强插造成 ±10 局重排；应走目标层 leash | §117 |
| `shootEntryClearBase` / `shootEntryDefendHold` | 否决 | 简单入口门会连带掐掉人类长 SHOOT 起手（召回 35%→1.4%） | §110 |
| `RULE_HUNT_LOOSE` / `RULE_DEF_HOLDNOW` / `huntLoose` / `defHoldNow` | 否决 | 整局阵亡 14→15~29 | §114 |
| `pickup breakBrick:false` | 否决 | PICKUP 规划穿墙属实，但改规划器整局 120→114；应本地放弃/重规划 | §58 |
| 「少打空枪」族（shootFireTiming/shootSpray 等） | 否决 | SHOOT 第一价值是持续有弹在空中 | §48 |
| `huntWalkStance` / `huntIntercept` / `huntLaneGate` / `muzzleAim` / `baseThreatLock` / `huntSideSwitch` 等 | 已退伍删除 | 2100 未开 + 缺省未开 + 不在架构清单 + 无专属单测 | §141 |

---

## 4. 诊断结论（缺口归因，避免重开已否证方向）

- **拾取数由击杀→掉落供应决定，不是拾取策略**：两臂「拾取/掉落」转化率相同（1.54 vs 1.60），防止把击杀差误读成「不去捡」（§69）。
- **HUNT 差距是机动不是瞄准**：距离分布完全相同，差别在跨格里程 2.13×、dirFlips 3.66×；站位旋钮已到边际（§16）。
- **命中序列差距是接敌几何**，不是选目标/开火优先级（§70、§71）。
- **丢线主因是「自己在动 / 换向」**（82.3%，换向率 3 倍于人类），敌车转向仅 0.9%（§71）。
- **翻转局共因运动层/击杀转化**（错位格开枪、伤害撒在多车），不是目标层；判决看两面板联合条件，不要为一帧过拟合（§75）。
- **终局基地被拆缺口在情境选择**（HUNT↔DEFEND 抖、守位不可达），规则层 10 个新臂全负（§25）。
- **SHOOT 占比低的瓶颈在「站多久、站哪」**，不是站着打得准不准（拍内质量已与人类一致）（§42）。
- **观测口径陷阱**：`stats.shots` 与引擎 `fireDone` 脱钩，不能据此断言「没开枪」（§88）。
- **2×2 体型「一步横移脱离火线」物理不成立**（仍压原火线）；开阔地等窗口反而挨打，复刻人类等待需可见性 / 掩体模型（§E8、§E9、§E10）。
- **车身挡弹是开火的副作用**，不是可主动利用的守家手段；守家半径调整无效，缺口在目标选择层（§E21、§E22、§E24）。（2026-12-19 更新：直击基地的在飞弹按 §1 用户口径必须主动拦截——先开枪对消，来不及则车身硬扛；本条旧结论仅指一般守家站位。）
- **受击额外伤害来自入口侧暴露**（aimed=0，移动中 12.2×），`huntEvade` 只治出口侧；入口门才是无损点（§E29、§E30）。

---

## 5. 工具与口径纪律

- **CLI 缺省必须与 `defaultGameTask` 同步**，否则整局读数静默错档（§98）。
- **跑台开关必须真实转发**：`score*` 臂漏传 `mode`、`hunt-gap` 漏传门控都曾静默空转；修后缺省臂应逐字节相同（§8、§12）。
- **逐帧工具必须逐项照抄配对跑台的构造参数**并用 `blockedShots` 对账（§18）。
- **`danger:check` 必须跑完整 174 段**，只跑 9 段会掩盖新增拆家（§25）。
- **标签口径**：v2.10 取代宽口径补丁；`NAV_MIN_TICKS=20` / `NAV_MAX_IDLE_FRAC=0.3` / `HUNT_MERGE_GAP=70`；HUNT 合并拍取**该拍实时最近活敌**（§11、§13、§14）。
- **人类目标回放 ≠ 策略**：跨面板相减会重复踩坑；整局参照只能是人类原始输入 175/185，标签注入臂 0/185、目标 oracle 108/185（§39）。
- **`--every` 是目标重算间隔不是 trace 粒度**；`|Δ|≤1 局`视为噪声（同一语义跨版本出现 133/134/135/136 读数）（§91）。
- **快照口径与闭环口径不可偷换**：`shoot-stance-eval` 的 95.5% 是快照口径，不是 back=200/20 的闭环同格率；back / `shootPickStay` 缺省变动必须连带更新面板读数（§103、§104）。
- **模块边界**：`contracts → core → predict → nav/survival → goals → exec` 单向；`planGoals`/`rankTargets`/`findPath`/`moveDir` 唯一入口（§140，已由 `tests/nn/rule-ai-module-boundaries.test.ts` 固化）。
- **退伍开关四条件**（物理删除判据）：① 2100 跑台未开 ② 现役缺省未开 ③ 不在架构保留清单 ④ 无专属单测；先产出受影响清单再统一过门禁（§141）。

---

## 6. 来源索引与检索

**迁移边界**：`DECISIONS.md` 行 15858–20886（2026-12-11 ～ 2026-12-19 的 `§2026-12-11-*` ～ `§2026-12-19-rule-ai-*`，共 175 条）
已整体迁出。2026-12-10 及更早的 goal-NN 训练 / 采样 / 面板条目不属于 Rule AI，未纳入本次清理。

**三类去向统计**：约 81 条由既有单元测试固化后删除；25 条本次补测后删除；约 69 条无法单测的口径 / 否决 /
诊断结论收敛到本文档 §1–§5。

**本次补测新增文件**（覆盖原先缺测试的条目）：

| 测试文件 | 覆盖的原条目 |
|---|---|
| `tests/nn/rule-ai-hunt-defaults.test.ts` | label-taxonomy-v210、hunt-solo-tune-default、hunt-pixel-align、stance-score-missed-weights |
| `tests/nn/rule-ai-hunt-gates.test.ts` | hunt-muzzle-evade-default、hunt-multi-cover-default、defend-hunt-shared-gate、goal-replay-verify（huntIceCommit） |
| `tests/nn/rule-ai-fire-contracts.test.ts` | hunt-definition（replan）、multihunt-band、opfire-hunt（firingCommit）、opfire-lateral、bullet-order（leadReachCheck / HOLD_REINJECT） |
| `tests/nn/rule-ai-drive-contracts.test.ts` | tail700（drive 反步护栏 / 拾取分档）、stance-stick-lowhp、unlock-step、hold-reinject |
| `tests/nn/rule-ai-edge-quality.test.ts` | edge-intercept、shoot-quality-gate、hunt-bandfire |
| `tests/nn/rule-ai-early-executor.test.ts` | turn-defer、tick-aligned-fire-step、hunt-parity-push、long-hunt（unblockStep）、entry-gate |

**如何查某条旧条目**：`DECISIONS.md` 里已无该条目；用 `git log -S '<条目 ID>' -- DECISIONS.md` 找到迁入前的提交，
或按机制名在 `tests/nn/` 检索（测试名直接对应机制/问题编号）。
