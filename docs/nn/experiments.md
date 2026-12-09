# NN 课程实验与判决 — 技术档案

> 每条课程腿的裁决、探针与负结果归档（含人类探针）。
>
> **来源**：2026-09-23 由 `docs/nn.progress.md`（单文件 7.9k 行）按主题拆分；本节内编号
> 为本文件局部编号（倒序：新条目置顶、号大，`§1` 最旧），旧编号对照见
> `docs/nn.progress.md` 附录。每节内容拆分时**未改写**（只更新了内部交叉引用）。
---

## §242 逐拍埋点：两臂 100% hold、覆盖 1 格 —— §241 作废（2026-12-08）

- 在 `--policy-flat` 面板加埋点（holdRate / fireRate / coverage / stuckTicks / enemiesLeft / deathCell）。
- 70 局/臂读数：

| 臂 | holdRate | fireRate | coverage | stuck 拍 | 击杀/局 |
|---|---:|---:|---:|---:|---:|
| flat 206 | **1.000** | 0.047 | **1** | 2221 | 0.14 |
| goal+AG 206 | **1.000** | 0.609 | **1** | 2256 | 1.59 |

- ⇒ 两臂**从第 0 拍起就没移动**（覆盖 1 格），差别只在站桩开火频率（13 倍）；
  §241 的「goal 闭环更强」是把开火率误读成策略优势，**作废**。
- 根因：语料 `hold=1` = 人类未移动；出生点人类在等 ⇒ 策略学会「等」，无恢复数据即自锁。
- 结论：闭环面板在自锁未解决前不能判 goal 条件；须先报 holdRate/coverage 再谈强弱。
- 决策：`DECISIONS §2026-12-08-idle-lock-invalidates-closed-loop-comparison`。

## §241 闭环 vs 逐拍：goal 逐拍更差 3.4pp，闭环击杀高 10 倍（2026-12-08）

- 面板：`--policy-flat` 35 关 × 2 seed = **70 局/臂**，2400 拍，真关卡敌人；权重为 6ep fold0。
- 读数：

| 臂 | act_exact | 胜 | 均击杀 | 均掉命 | 超时 |
|---|---:|---:|---:|---:|---:|
| flat 206 | 0.8617 | 0/70 | 0.14 | 0.57 | 49 |
| flat 207 | 0.8423 | 0/70 | 0.04 | 0.60 | 49 |
| goal+AG 206 | 0.8276 | 0/70 | **1.59** | **0.11** | 54 |
| goal(无AG) 206 | 0.8238 | 0/70 | **1.61** | 0.14 | 56 |

- 逐关：stage1 目标臂 4.5–5.0 杀（flat 0–1.5）；stage4 目标臂 2.5–4.5 杀（flat 0）。
- 结论：**action exact 与闭环能力方向相反** ⇒ 逐拍指标不能判 goal 层；两臂 0 胜，
  胜率门暂不可用，当前机制量取击杀/掉命/存活拍数。
- 决策：`DECISIONS §2026-12-08-closed-loop-flips-action-exact`。

## §243 7 类目标「表示 × 实测精度」：三类可用的不是格子，是槽/邻域/方向（2026-12-09）

- 方法：权重 `p3-low-6ep-agw-s20261207-goal`（轻 aux + action-goal），每类 **2,000 样本**，
  以人类状态为输入、只评目标头；四向随机基线 **25%**。脚本 `tmp/goal-representation-table.py`
  （PICKUP 道具歧义用 obs ch12 的道具位图；方向用 self 通道重心作起点）。
- 读数：

| 类别 | hit@1 | ≤2 格 | top5 | slot | 方向(4向) | 落道具 | 可用表示 | 精度 |
|---|---:|---:|---:|---:|---:|---:|---|---:|
| DEFEND | 0.107 | **0.642** | 0.491 | – | 0.704 | – | 环上邻域（≤2 格） | **64.2%** |
| SHOOT | 0.023 | 0.261 | 0.157 | **0.673** | 0.735 | – | 敌槽 0–3 | **67.3%** |
| HUNT | 0.029 | 0.211 | 0.112 | **0.622** | 0.561 | – | 敌槽 0–3 | **62.2%** |
| FREEZE | 0.326 | 0.594 | **0.793** | – | 0.596 | – | 格 + top5 排序 | **79.3%** |
| PICKUP | 0.245 | 0.312 | 0.308 | – | **0.664** | 0.334 | 朝道具方向 | **66.4%** |
| NAVIGATE | 0.029 | 0.206 | 0.134 | – | 0.444 | – | 方向（需重训） | 44.4% |
| CARVE | 0.006 | 0.112 | 0.030 | – | 0.570 | – | 方向（需重训） | 57.0% |

- 判：**统一 hit@1 会误杀**——DEFEND（环上多解）、FREEZE（top5 0.793）、SHOOT/HUNT（槽 0.62–0.67）
  在 hit@1 上都像"不会"，换成对应表示后都可用；真正需要重训的只有 **NAVIGATE / CARVE**（方向 44%/57%）。
- PICKUP 歧义量化：预测格落在**任意道具**上 33.4%（精确命中 24.5%），且方向 66.4%、中位偏差 12 格
  ⇒ 主要是"方向对、落点飘"，多道具歧义只占三分之一。
- 结论：执行层接口应按类给 payload —— `DEFEND=邻域格`、`SHOOT/HUNT=敌槽`、`FREEZE=格+top5`、
  `PICKUP=方向`；**不得要求模型输出精确远格**。

## §240 P3 低层 BC 首跑（x117 / 5 折 × 3 seed × 2ep）：goal **−0.41pp**，预注册门 FAIL（2026-12-08）

- 预注册：`tmp/spatial-goal-prereg.v1.json` → `P3_lowBC_v1`（x117 / v2.9 / 252,586 samples / 5 折 /
  **2 epochs** / split-seed 20261207 / 3 train seeds / dual backend / `--pair-rng`）。
  门 = 同 fold 内先对 3 seed 平均再配对 t：Δ act_exact ≥ **+1pp** 且 95% CI LCB > 0。
- 读数（全部 cuda / torch 腿，6 个 job 产物已回传）：

| seed | flat act_exact | goal act_exact | Δ（goal−flat） |
|---|---:|---:|---:|
| 20261206 | 0.8273 | 0.8232 | −0.41pp |
| 20261207 | 0.8256 | 0.8220 | −0.36pp |
| 20261208 | 0.8269 | 0.8222 | −0.47pp |

- 逐 fold 配对（3 seed 先平均）：−0.43 / −0.64 / −0.19 / −0.29 / −0.49pp
  ⇒ **Δ 均值 −0.41pp，sd 0.18pp，95% LCB（df=4）−0.63pp ⇒ FAIL（方向为负）**。
- 分项（fold 平均）：move **−0.42pp**、fire −0.01pp、hold −0.05pp ⇒ 差距**全部在移动头**，
  开火/转向不受影响。
- **对照口径**：此前的「P1d +1.81pp」是 **6 epochs / x104** 的同腿配对；本轮是 **2 epochs / x117**。
  epoch 数是唯一显著差异 ⇒ 不能据本轮宣布「goal 层无用」，下一步是**预注册一个 6-epoch 版本**
  做预算敏感性对照（同 split、同 3 seed、同门）。
- 另注：teacher-forced action exact 只是代理指标；闭环面板（D2 的 35 关）本轮按预注册**未跑**。
- 复跑：`--out tmp/p3-low-v2-s<seed>-<arm>`；报告在 `tmp/p3-low-v2-s<seed>-<arm>/report.json`。

## §239 决策 cadence 扇出（δ30/60/90/120）：completion 涨 17.6pp，绝对产出反降（2026-12-08）

- **动机**：§237 的 TTL 失败后，下一个嫌疑是「模型每 30 拍换目标」本身。直接改重选间隔（`--predict-every`）
  不训练、不增删目标，只降重选频率。204 局，带敌人，同一 P1d 权重，站位面调优门，`--goal-ttl 0`。

| δ（拍） | 命中 | 击杀 | 到达 | 含击杀 completion | 首目标命中 | 顶掉 | 新目标 | 注入 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **30** | **840** | 342 | **2,208** | 16.6% | 132 | 9,972 | 15,345 | 18,594 |
| 60 | 804 | **354** | 1,686 | 23.3% | **141** | 4,650 | 8,769 | 9,105 |
| 90 | 780 | 342 | 1,578 | 29.3% | 120 | 3,144 | 6,564 | 6,078 |
| 120 | 753 | 297 | 1,434 | 34.2% | 138 | 2,151 | 5,061 | 4,602 |

- **判读**：completion 16.6% → 34.2% 是**分母被砍 67%**（新目标 15,345→5,061）换来的；绝对到达 2,208→1,434（−35%）、
  命中 −10%。按「每次注入的到达率」看确实上升（11.9%→31.2%），但**机会本身变少**，总产出下降。
  δ60 是唯一看起来不亏的点（击杀 +12、首目标 +9、命中 −36=4%），差异在噪声内，**不足以当结论**。
- **口径红线**：completion 率**不能跨 cadence 比较**（分母随 δ 变）；跨调度实验只能比绝对命中/击杀/到达。
  这与 §237（TTL）同类：调度层两个杠杆（目标存活 / 重选频率）都没把绝对产出抬起来。
- **推论**：执行器导航不是瓶颈（C8：目标对时 88.2%），瓶颈在**命中转化与存活**（204 局 87 dead，
  840 命中 / 1.7 击杀每局），这恰好是规则执行器没有能力、必须靠 P3 低层学的东西。
- **报告**：`tmp/p2-cadence-d{60,90,120}/`，δ30 基线 `tmp/p2-ttl-0/`。

## §238 C8 复合误差注入：偏 1 格就 −47pp，丢整集 = 0，类错零成本（2026-12-08）

- **口径**：在 oracle 短前瞻目标上做可控污染（`--c8 <kind> --c8-arg N`），**主判始终是「2×2 足迹覆盖原正确格」**——
  不能拿「到达被污染的格」当完成，否则污染越狠分越高。面板 35 关 × 2 seed × 1 目标（实跑 68 局，
  2 个 stage/seed 采不到可达目标），3,000 拍，**无敌人**，零 RNG。

| 臂 | 完成 | 均拍到 | 结局 |
|---|---:|---:|---|
| 基线（无污染） | **88.2%** | 209 | 60 完成 / 8 超时 |
| 偏格 1（右移 1 格） | **41.2%**（−47.0pp） | 243 | 28 / 40 |
| 偏格 2 | 26.5%（−61.7pp） | 221 | 18 / 50 |
| 偏格 3 | 20.6%（−67.6pp） | 216 | 14 / 54 |
| 偏格 5 | 23.5%（−64.7pp） | 239 | 16 / 52 |
| 换类 DEFEND（同格） | **88.2%（无变化）** | 209 | 60 / 8 |
| 换类 CARVE（同格） | **88.2%（无变化）** | 209 | 60 / 8 |
| 空集（HOLD） | **0%** | — | 68 超时 |
| 寿命 60 拍 | **0%** | — | 68 超时 |
| 寿命 150 拍 | 42.6% | 164 | 29 / 39 |
| 寿命 300 拍 | 85.3% | 201 | 58 / 10 |

- **读法**：
  1. **格级精度是硬约束**：偏 1 格就掉近一半。其中 41% 的「完成」是**路径恰好经过真格**，
     不是真到了 ⇒ 1 格误差的真实代价在 47pp 以上。给 P3 的推论：低层要么在格级 near-exact，
     要么必须在 ±1 格容差下判定完成（否则 P1d 的格级 argmax 误差会直接吞掉一半完成率）。
  2. **空间目标的类错免费**：DEFEND / CARVE 两种换类读数与基线逐位相同——v1 执行器对空间目标
     只把 type 用于 canonical 排序与完成口径，单目标下两者都不变。类错的成本在 SHOOT/HUNT/PICKUP
     的完成口径上（未在 C8 面板测，与 P2 预测臂「类型里没有 CARVE/NAV」相互印证）。
  3. **召回比精度更致命**：空集 = 0%，68 局全超时；执行器不会自己找事做。
  4. **目标寿命 ≥300 拍才基本不掉分**（85.3% vs 基线 88.2%），150 拍腰斩，60 拍归零。
     与 §237 的 TTL 负结果不矛盾：TTL 的问题不是「预算不够」而是「抢走了开火时间」。
- **边界**：68 局单面板、无敌人、偏格 5 非单调（右移越界改左移 + 路径经过真格）；换类只测了两种空间类，
  SHOOT/HUNT ↔ 空间类的混淆未测。
- **报告**：`tmp/c8-{base,shift-N,type-N,empty-0,deadline-N}/floor.json`，汇总 `tmp/c8-summary.json`。

## §237 目标持久化（TTL）负结果：集合 completion 升是分母缩小，命中反降 18%（2026-12-08）

- **动机**：`superseded 9,972` 是集合 completion 的最大漏斗；按 plan §3.3.5「目标沿用到完成/失效」
  在 harness 加 `--goal-ttl <拍>`：模型新集合里缺席的未完成目标保留到完成 / 失效 / TTL 用尽
  （只在决策点结算，符合 semi-MDP 语义）；`--goal-ttl-tail` 让保留目标排在模型集合之后（只记账）。
- **三臂**（204 局 = 35 关 × 2 seed × 3 目标，3,000 拍，带敌人，δ30 重注入，同一 P1d 权重，站位面调优门）：

| 臂 | 到达 | 命中 | 击杀 | 含击杀 completion | 新目标 | 顶掉 | 保留 | TTL 内完成 | A1 失效 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| TTL 0（默认） | 2,208 | **840** | **342** | 16.6% | 15,345 | 9,972 | 0 | 0 | 1,239 |
| TTL 60 尾部（只记账） | 2,337 | 690 | 282 | 21.6% | 12,099 | 6,387 | 14,895 | 327 | 2,073 |
| TTL 60 前端（真持久化） | 2,436 | 642 | 243 | 21.7% | 12,327 | 5,373 | 15,816 | 1,485 | 2,787 |

- **判读**：completion 16.6% → 21.6/21.7% **不是能力提升**——新目标从 15,345 掉到 12,099/12,327（−21%），
  到达只从 2,208 升到 2,337/2,436（+5.8%/+10.3%）；命中 −18%/−24%、击杀 −18%/−29%、
  首目标命中 132 → 123/117。真持久化（前端）最差，且 A1 失效 1,239 → 2,787（追过期目标 ⇒ 重锚失配翻倍）。
- **口径修正（顺带）**：TTL 臂早期 `injected` 把保留目标重复算成「新目标」（分母虚高），
  故 `tmp/p2-ttl-120` 的 31,230 新目标 / 9.4% 是伪影，不作结论；现 `injected` 只统计模型给出的槽次。
- **结论**：TTL 默认 0，不改执行器行为；`--goal-ttl` / `--goal-ttl-tail` 仅保留为可复现实验开关。
  30 拍重注入的 churn 不是执行器「没忍住」，而是**模型每 30 拍换目标**；执行器硬留只会抢走开火时间。
  下一步方向：决策 cadence 语义（事件触发 / 最小驻留）或高层训练加「切换代价」，不在执行器层硬留。
- **报告**：`tmp/p2-ttl-0/`、`tmp/p2-ttl-60/`、`tmp/p2-ttl-60goalttltail/`。

## §236 P2 预测臂「目标格恒指 cell 0」根因：空场 OOD + 未过门类被当执行目标（2026-12-08）

- **结论先写**：模型在人类状态上的 **target 格没有坏**；坏的是预测臂的**输入分布**和**解码资格**。
  §234 的「预测 100%」/§235 的「恒指 cell 0」都是同一条 OOD 输入上的读数，不是执行器问题，也不是模型在真实
  场景里的目标选择。
- **根因 A：空场 OOD**。预测臂 `withEnemies=false` 把敌人/生成/子弹/道具/距离场通道（obs ch7..16）全清零。
  人类 x104 语料里这种帧只有 **3/223,257（0.001%）**：
  - 把人类帧的 obs[7:17] 清零 ⇒ **复现** heat argmax 恒指 (0,0)（PICKUP/DEFEND 也一样）；
  - 把 harness 空场帧的 obs[7:17] 换成人类帧 ⇒ heat argmax 恢复为随局面变化；
  - harness 带敌人帧（ch7..16 非零）⇒ 7 类 heat 都指向敌人/基地附近，不是固定角。
  ⇒ 预测臂的无敌人模式是**模型训练分布外**；模型在那里给 (0,0) 属训练覆盖缺失，不是「选错格」。
- **根因 B：未过 target 门的类被解码成执行目标**。旧服务对 7 类一律 `heat argmax`，其中
  NAVIGATE/CARVE 在 P1d target 门是 **report-only**（逐格 hit ≈2.4% / 1.5%）；带敌人面板里 CARVE 以 ~0.55–0.75
  概率常驻，执行器被反复送去地图边缘凿墙（`CARVE@50/125/175/…`），目标格确实「错」，但错在**把不可用的头
  接进了执行**。SHOOT/HUNT 在无敌人时还会回退到 heat 格（heat 是弹道拦截点，不是导航目标）。
- **资格修正（已落地）**：
  - 执行目标只来自 **PICKUP/DEFEND（heat，已过门）+ SHOOT/HUNT（实体槽，必须有活敌）**；
    NAVIGATE/CARVE 默认不出，`--allow-ungated` 才作诊断；FREEZE 无目标；
  - ATTACK **不再回退 heat**；低置信兜底只退到「有敌可指的 SHOOT/HUNT」；
  - obs ch7..16 全零 ⇒ 服务直接返回空集（`ood=true`），上层 HOLD，不再伪造 (0,0)；
  - 完成率按 plan §5.3 把「目标被打死」计入（`targetGone`），报告同时给到达/含击杀两套；
  - 面板报告新增 **GoalToken 类型直方图 + P1d 原始类直方图**，直接验证执行集合不含
    CARVE/NAVIGATE/HOLD（空集另有 `noGoal` 警告）。
  - **2026-12-08 用户拍板：GoalToken 新增 SHOOT=7 / HUNT=8**，执行器分别做「停下开火」/
    「追击开火」；`ATTACK=2` 只给 P0 旧标签；canonical 序改为
    DEFEND > PICKUP > SHOOT > HUNT > ATTACK(legacy) > CARVE > NAVIGATE > HOLD。
- **人类语料上的目标格读数（cloud P1d fold0，6k 样本）**：PICKUP/DEFEND 在**有效标签**上的 hit 仍为
  P1d 的 80.8% / 63.3%；SHOOT/HUNT 实体指针在**有 slot 标签**的样本上 spawn **84%/89%**、
  non-spawn **72%/80%**。按「模型发出 → 人类是否也选」的 set 口径 precision 仍只有
  PICKUP 24.4% / DEFEND 38.8%（类型头过报，属行为差异，不是格子乱指）。
- **合成拾取臂的 0 目标不是 PICKUP 头坏了**：人类语料「无敌人/生成/子弹、仅道具」帧
  **2,984/223,257（1.34%）**，模型在其中 **63%（639/1008 采样）**给出 PICKUP；同一权重在
  `--goals-pickup --predictor` 的合成状态（出生 idle + 注入道具 + 无敌人）1200 拍 **0 目标**
  ⇒ 仍是状态组合 OOD。面板已加 `noGoal` 警告，空集不再被读成 0% 能力。
- **闭环读数（修正后，2 关 × 1 seed × 1500 拍，带敌人）**：不再出现 CARVE/NAVIGATE；集合只含 ATTACK
  （HUNT/SHOOT）。31 个新目标：到达 3、A1 失效 6、不可达 4、被顶掉 15；含击杀 completion **9.7%**，
  **targetGone=0**。⇒ v1 执行器只会「开到敌人格 + 同线开火」，打不死移动目标；这是执行层战斗能力，
  不是目标格判断。无敌人 1 局 300 拍：10/10 注入判 OOD、0 目标（旧版是 10 次 cell 0）。
- **完整 204 局（对齐前：SHOOT/HUNT 合成 ATTACK，2026-12-08）**：17,064 次注入 / 22,548 槽次
  （续用 11,445）⇒ 11,103 个新目标；平均集合 1.32、多目标注入 35.7%。
  GoalToken 直方图：DEFEND 6,849 · ATTACK 15,699 · 其余 0；P1d 原始类 DEFEND/SHOOT/HUNT。
  含击杀 completion **11.4%**（1,269 / 11,103），首目标 0/204，`targetGone=0`；132 dead / 72 timeout。
- **执行器开火/站位修正（2026-12-08 用户口径）**：SHOOT/HUNT 改为 4 向**拦截解**
  （玩家弹速 + 敌人 vx/vy 外推，0.5 tick 子步、24 tick 视界），命中面优先
  **背击 > 侧击 > 正面错开 1 格 > 正面对齐**；HUNT 先占站位（2×2 可站 + 拦截解验证，
  缓存 10 拍）再开火。**现阶段 SHOOT/HUNT 以「命中」为完成**（hp 下降/hitCount 上升），
  击杀单列；残血/威胁度选择留到后续。smoke 1 关 × 800 拍：14 新目标 / **3 命中 / 1 击杀** /
  含击杀 completion **28.6%** / A1 丢失 0.5% ⇒ 轨迹里 HUNT 先到位再开火。
- **首目标口径（2026-12-08 用户问「击杀还是命中」）**：现阶段以**命中**为完成；报告新增
  「首目标按目标归因」——30 拍重注入把槽顶掉后，首目标的敌人后来被命中/击杀仍算。
  35 局诊断：**首目标完成 26/34 = 76.5%**（命中 26 / 击杀 1）⇒ 之前 204 局的 0/204 是
  「只看当前槽状态」的度量伪影，不是没打中。per-goal 命中 122 / 击杀 58、completion 17.1%；
  残血/威胁度目标选择留到后续预注册。报告：`tmp/p2-firstgoal-35/`。
- **完整 204 局（拦截/站位/命中版，2026-12-08）**：18,558 注入 / 24,795 槽次、15,063 新目标；
  直方图 DEFEND 6,813 / SHOOT 7,041 / HUNT 10,023 / PICKUP 918；**命中 897 / 击杀 423**；
  含击杀 completion **17.4%**（2,193 到达 + 423 击杀 / 15,063）；首目标 0/204；
  90 dead / 114 timeout；A1 丢失 2.1%。与上一版 21.0% **不可直接相减**（完成语义从「开火」
  改成「命中」），但击杀 **273→423**、命中 897 证明拦截/站位生效。首目标 0/204 的主因是
  30 拍重注入把首个目标顶掉（superseded 9,675），不是命中/击杀口径；要让首目标有意义，
  需目标持久化或按「首目标敌人后来是否被命中」统计。报告：
  `tmp/p2-multigoal-d30-intercept/floor.{json,md}`。
- **完整 204 局（+ 严格站位面优先级，2026-12-08）**：18,318 注入 / 24,687 槽次、
  15,003 新目标；直方图 DEFEND 7,257 / SHOOT 6,591 / HUNT 10,197 / PICKUP 642；
  **命中 750 / 击杀 357**；含击杀 completion **17.1%**；首目标 0/204；
  99 dead / 105 timeout；A1 丢失 2.2%。对比不严格门（897 命中/423 击杀/17.4%）：
  严格「当前命中面 < 站位面就不开火」少 **147 命中 / 66 击杀**，unreachable 1,269→1,395
  ⇒ 站位面优先级有效，但代价是错过一些可用射击；下一步可只在「当前是正面（0/1）且站位能给
  背/侧（2/3）」或「站位近距离」时等待。报告：`tmp/p2-multigoal-d30-stance-face/`。
- **完整 204 局（站位面门调优，2026-12-08 用户裁定）**：18,594 注入 / 25,167 槽次、
  15,345 新目标；直方图 DEFEND 7,278 / SHOOT 6,900 / HUNT 10,089 / PICKUP 900；
  **命中 840 / 击杀 342**；集合含击杀 completion **16.6%**；**首目标按目标归因 132/204 = 64.7%**
  （命中 132 / 击杀 6）；87 dead / 117 timeout；A1 丢失 2.1%。
  三版对比：不严格 897/423/17.4% → 严格 750/357/17.1% → **调优 840/342/16.6%**：
  调优把严格门丢掉的 **90 次命中捞回**（750→840），保留「正面→背/侧」等待；击杀在 342–423
  区间内随命中和方差波动。**注意口径**：首目标 64.7% 是「命中」，不是击杀；若 60% 预测门指
  首目标命中（原 §3b 单目标臂口径）则达到，若指集合完成则 16.6% 未达（superseded 9,972 是主因）。
  报告：`tmp/p2-multigoal-d30-gate-tuned/`。
- **完整 204 局（SHOOT/HUNT 对齐后，2026-12-08 用户拍板）**：17,847 次注入 / 23,208 槽次
  （续用 9,117）⇒ **14,091 个新目标**；平均集合 1.30、多目标 33.0%。
  GoalToken 直方图：**DEFEND 6,462 · SHOOT 6,825 · HUNT 9,435 · PICKUP 486**；
  **ATTACK / CARVE / NAVIGATE / HOLD 全 0** ⇒ 执行器与模型输出对齐。
  含击杀 completion **21.0%**（到达 2,691 + 击杀 **273** / 14,091），首目标 0/204；
  78 dead / 126 timeout / 153 局掉命 / 180 局不可达；A1 stale 2.5%、invalid 1,197、
  targetGone 273、idSwitches 3；OOD 0/17,847、noGoal 0、degenerate false。
  ⇒ 分开 SHOOT/HUNT 后执行器开始真正开火（273 击杀），completion **11.4% → 21.0%**；
  剩余低 completion 是 v1 战斗/躲弹 + 目标被 30 拍重注入顶掉（superseded 8,517），
  不是目标类型问题。报告：`tmp/p2-multigoal-d30-shoot-hunt/floor.{json,md}`。
- **不声称**：预测臂 completion 仍远低于 60%，不能当 P2 过门；CARVE/NAVIGATE/空场仍是模型覆盖缺口。
  下一步若要模型自己处理空场/凿墙，需新预注册（DAgger 或 gated-label 重训），不得用规则兜底冒充模型。
- 落点：`nn-training/probes/p1d_predict_server.py`（资格/OOD）、`tools/sim/goal-floor.ts`（OOD 护栏、
  含击杀完成率、空集不算退化）、`nn-training/tests/probes/test_p1d_predict_select.py`、
  `docs/nn/p2-executor.md §3b`、`DECISIONS §2026-12-08-p2-gated-goal-interface`。

## §235 P2 多目标闭环：集合 1.9 个 / 完成 6.9%（δ30）· 16.4%（δ90）；§3b 的「预测 100%」是无敌人退化（2026-12-08）

- **做了什么**：预测服务一次输出**目标集合**（逐类 `sigmoid>0.5` + 每类 heat 在 25×25 合法顶点的 argmax；
  SHOOT/HUNT 走实体指针）；`goal-controller` 按 canonical 序仲裁、到/不可达弹槽（每次弹槽只记一个原因，
  不变式 `switches = completed + expired + unreachable`，单测钉死）；harness 逐目标记账并新增 `--predict-every`。
- **面板**：35 关 × 2 seed × 3 目标 = 204 局，**带敌人**（`--enemies`），v1 无躲弹；`tmp/p2-multigoal-d{30,90}/`。

| δ | 平均集合 | 多目标注入 | 新目标 | 集合完成率 | 首目标完成 | 被顶掉 | 不可达 | 实体漂移 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 30 | 1.90 | 69.3% | 29,478 | **6.9%** | 14.7% | 25,863 | 1,218 | 8.1% |
| 90 | 1.80 | 62.0% | 9,579 | **16.4%** | 20.6% | 6,984 | 690 | **74.7%** |

- **低槽基本不执行**：δ=30 时 slot0 完成 10.4%、slot1 2.1%、slot2 0.2% —— 在轮到它们之前就被下次注入顶掉；
  支持「低槽只做顺路预移动」的设计，同时说明「4 槽并发」目前只有 slot0 在干活。
- **A1 重锚的必要性被量化**：δ 从 30 拉到 90，实体目标漂移 8.1% → 74.7%（长窗口里敌人早就走开）。
- **口径坑（已修）**：第一版把「下一拍还预测同一个目标」记成「被顶掉」⇒ 完成率永远 0。现按
  `(type,kind,cell,slot)` 续用同一目标；完成率分母改用「新目标数」。
- **修正上一条 §234 的预测臂读数**：那条臂无敌人，模型热图退化为恒指 cell 0（集合恒 1、cell 恒 0），
  「100%」= 走到地图左上角。带敌人后 1.9 个目标、格子随局面变，但首目标完成只有 14.7%。
- 落点：`nn-training/probes/p1d_predict_server.py`（多目标 + `heat_margin` 诊断）、`src/nn/goal-controller.ts`
  （弹槽计数/`activeGoal`/敌槽按像素距离对齐）、`tools/sim/goal-floor.ts`、`tests/nn/goal-controller.test.ts`、
  `docs/nn/p2-executor.md §3c`、`DECISIONS §2026-12-08-p2-multigoal-loop`。

## §234 P2 执行器三臂收口：拾取 100% / 带敌人 91.4% / 预测 100%（2026-12-08）

- 同面板 35 关 × 2 seed × 3 目标 = 186 局（短前瞻 6–12 格，plan §5.3 口径）。
- oracle 到达臂 91.4% / 不可达 8.6% 已过门（`§2026-12-08-p2-oracle-arrival-pass`）。
- **拾取臂**（注入道具、判真被吃掉）100%；**带敌人臂** 91.4%（9 局掉命）；
  **预测臂** 100%（云 job `678d3e4cc32fce8a` 完整 P1d fold0 权重，torch/cuda-dp 328s）。
- 预测臂防假阳性：预测目标距玩家均值 **23.82 格**，非平凡目标（≥6 格）completion 也 100%；
  本机 24 局×3ep 小模型的 93.5% 因目标仅 2.1 格远被否（见 `DECISIONS §2026-12-08-p2-three-arms-pass`）。
- 落点：`nn-training/probes/p1d_predict_server.py`、`tools/sim/goal-floor.ts`、
  `docs/nn/p2-executor.md §3b`；报告 `reports/p2-executor-floor-20261208.md`（gitignore）。

## §233 P1d core5 3-seed 收口（goal 臂）：P/R 47.89/54.64，15/15 折过门；分科 15/15 过；action Δ 待同腿配对（2026-12-07）

| seed | 腿/设备（job） | core5 P | core5 R | 逐折 min P / min R | hit_PICKUP（min） | hit_DEFEND（min） | act_exact |
|---|---|---:|---:|---|---:|---:|---:|
| 20261206 | torch / cuda-dp（前一轮） | 49.34% | 55.30% | 43.66 / 46.61 | 78.18%（52.97） | 65.00%（53.10） | 85.70% |
| 20261207 | paddle / gpu（`35bae1e53a72c4bd`） | 48.37% | 54.29% | 43.13 / 42.85 | 82.47%（76.93） | 61.81%（46.44） | 86.42% |
| 20261208 | torch / cuda-dp（`4e5a36a143a383aa`，1201s） | 45.95% | 54.33% | **40.70** / 43.57 | 81.80%（68.52） | 63.00%（49.22） | 85.04% |
| 均值 | — | **47.89%** | **54.64%** | — | 80.82% | 63.27% | 85.72% |

- **core5 门**：15/15 折 ≥40%（最低 P 40.70% / R 42.85%）⇒ 确认。**分科门（`hit_*`）**：15/15 折 ≥40% ⇒ 确认。
- **补记（2026-12-08 00:40，同 seed 换腿）**：20261208 的 goal 臂在 **paddle/gpu** 上重跑
  （`29c798b0a3d2ced9`，1037s）读数为 core5 P **48.84%** / R 54.83%、min P **46.19%** / min R 46.10%、
  hit_PICKUP min 70.20%、hit_DEFEND min 54.26%、act 85.36% —— 比 torch/cuda-dp 那份**更高**
  （P +2.89pp / R +0.50pp / act +0.32pp）。⇒ 上一表的 20261208 torch 行（min P 40.70%）是该 seed 的
  **保守端**；按 paddle 读数，3-seed core5 均值变 **P 48.85% / R 54.81%**，最低折 P 43.13%。
- **action 门未确认（贴边）**：Δ 需同 seed 同 split 的 flat 臂。flat 两条（`d098ce709a98d212` s20261207 /
  `f4f1155da6cfe757` s20261208）发布后**立即被两台不同腿的节点领走** ⇒ 每个 seed 的 (goal, flat)
  都跨腿（20261207 goal=paddle/flat=torch；20261208 goal=torch/flat=paddle）。
  跨腿 Δ 混入「框架差异 + cuda-dp/单卡」两项噪声（同 seed 的 goal 读数差 0.2–1.0pp 量级），
  **判据收紧**：Δ 明显超 +1pp 才采纳，贴边 1pp 记「未测到」；严格判门须重发同腿配对。
- 工程读数：paddle GPU 腿 1034s / 5 折；torch cuda-dp 腿 1201s ⇒ 同量级（探针不再有「单腿才跑得动」的问题）。

**P1d action 门实测（2026-12-08 00:40，同腿配对补齐后）**：

| seed | goal 腿/设备 | flat 腿/设备 | Δ(act_exact) | 95% CI | 逐折 Δ |
|---|---|---|---:|---|---|
| 20261206 | torch / cuda-dp | torch / cuda-dp | **+2.43pp** | [−0.66, +5.52] | [−1.20, +4.83, +4.45, +0.37, +3.70] |
| 20261207 | paddle / gpu | paddle / gpu（`3f847c3f54f76028`） | **+2.29pp** | [−1.14, +5.71] | [+0.53, −1.86, +3.59, +5.79, +3.38] |
| 20261208 | paddle / gpu（`29c798b0a3d2ced9`） | paddle / gpu | **+0.72pp** | [−2.22, +3.67] | [+0.94, −2.54, +4.52, +1.01, −0.31] |
| **3-seed 聚合** | — | — | **+1.81pp** | **[+0.08, +3.55]**（df=2） | — |

- 判据「Δ≥+1pp 且 LCB>0」：**过门，但 LCB 只 +0.08pp（薄）**。
- **跨腿污染已量化**：同样两条臂跨腿时 Δ = +1.18 / +0.40pp，同腿重测后 = **+2.29 / +0.72pp** ⇒
  跨腿配对系统性压低 Δ 0.3–1.1pp。**结论：配对必须同腿**（前一轮的「未测到」是测量污染）。
- 20261208 同 seed 双腿对照（只换腿）：core5 P 45.95→**48.84**、R 54.33→54.83、hit_PICKUP min
  68.52→70.20、act 85.04→85.36 ⇒ 腿间差在 core5 P 上可达 ~3pp、act 上 ~0.3pp；**set 读数必须标腿**。

**P1d 三门汇总（2026-12-08）**：core5 P/R **15/15 折过**（min P 43.13、min R 42.85）、
分科 hit_PICKUP/hit_DEFEND **15/15 折过**（min 52.97 / 46.44）、action Δ **+1.81pp，LCB +0.08 ⇒ 过（薄）**。
按 plan §5.2c 决策树 ⇒ P1d 确认，P2 的「target+set 双门过」前置满足。

**落点**：`plan/spatial-goal-set-policy.plan.md §5.2c`；报告
`tmp/_temp-jobs/artifacts-{35bae1e5,4e5a36a1}/tmp/p1d-core5-s2026120{7,8}/report.json`、
`tmp/_temp-jobs/artifacts-leg2-{3f847c3f,29c798b0}/tmp/p1d-{flat,core5}-s2026120{7,8}-leg2/report.json`、
`tmp/_temp-jobs/artifacts-flat-{d098ce70,f4f1155d}/…`（跨腿对照，仅存档）；
配对脚本 `tmp/analyze-p1d-flat-delta.py`。

---

## §232 P1d core5 确认 seed 20261207（Paddle GPU 腿）：core5 P/R 48.37/54.29，分科全过；action Δ 缺 flat 臂（2026-12-07）

**job** `35bae1e53a72c4bd`（双生 manifest 下的 **paddle** 腿，`aistudio-c`，gpu，1034s，exit 0）。
配置与 s20261206 逐字相同：104 局 / 5 折 / 6ep / `--modes goal` / action_goal / aux_type 0.2 /
aux_heat 1.0 / slot 0.1 / pair-rng / split=seed=20261207。

| 指标 | 均值 ± std（5 折） | 逐折范围 |
|---|---|---|
| `set_p1d_core_precision` | **0.4837 ± 0.0358** | 0.431–0.524 |
| `set_p1d_core_recall` | **0.5429 ± 0.0626** | 0.4285–0.601 |
| `hit_PICKUP`（分科门口径） | 0.825 ± 0.042 | 0.769–0.876 |
| `hit_DEFEND` | 0.618 ± 0.086 | **0.464**–0.678 |
| `set_p1d`（全 7 类，诊断） | P 0.2469 / R 0.4019 | — |
| `act_exact` | **0.8642 ± 0.0103** | 0.850–0.879 |

- **core5 门 5/5 折过**（P 最低 43.13%、R 最低 42.85%，都贴边）。
- **分科门口径已核清**：计划里 20261206 的「PICKUP 0.530–0.901 / DEFEND 0.531–0.700」是
  `hit_PICKUP` / `hit_DEFEND`（target 格命中率）的逐折范围，不是 set P/R —— 本 seed 同口径
  0.769–0.876 / 0.464–0.678，**全过**。set 级 PICKUP precision 只有 0.28–0.40，但 20261206（torch）
  同样是 0.23–0.44 ⇒ 是 PICKUP 过预测的结构性现象，**不是框架差异**。
- **与 s20261206（torch）对照**：core5 −0.97 / −1.01pp、act_exact +0.23pp。
  注意两者 split_seed 不同（20261206 vs 20261207），这 1pp 量级同时含「框架 + 换折」两个来源，
  不能当 parity 证据（parity 证据是 §231 的 fixture 三步，1e-7）。
- **缺口（必须补）**：两个确认 job 都是 `--modes goal`，**没有 flat 臂 ⇒ action Δ 与 LCB 无从计算**。
  s20261206 那个 +2.43pp（CI [−0.91,+5.77]）来自早先独立的 flat 臂。要关「action Δ≥+1pp 且 LCB>0」
  这一条，3 个 seed 各需一条同 split 的 `--modes flat`。
- 另一个确认 job `4e5a36a143a383aa`（s20261208）正在 `kaggle-c`（torch 腿）上跑。

**落点**：`plan/spatial-goal-set-policy.plan.md §5.2c`；报告
`tmp/_temp-jobs/artifacts-35bae1e5/tmp/p1d-core5-s20261207/{report.json,report.md}`。

---

## §231 P1c 探针补 Paddle 双生：三步 parity 到 1e-7；P1d 两个 job 由单版本重发为双生（2026-12-07）

**背景**：P1d core5 确认的 `0ff48e04111a2500` / `46487933ed3aea21`（s20261208 / s20261207）
此前以 **`--allow-single`** 发布 —— 那是仓库「临时 job 必双生」规则下的**显式逃生阀**，
理由是 P1c 探针当时只有 torch 腿（`remote/temp_submit.py` 缺 `--script-paddle` 即拒发）。

**改动（三块）**：

1. **共享层** `probes/p1c_common.py`（numpy-only）：ShardSet / make_folds / 指标算术
   （`compute_metrics`、set P/R、逐类诊断）/ CLI 契约 / 报告落盘。torch 探针改为导入它。
   **等价性**：同参数（limit=8 / 2 折 / 1ep / goal / pair-rng / split 20261207）跑前后两遍，
   **856 个汇总指标 + 逐折 val 全等（0 处差异）**，config 键集合一致。
2. **双生** `probes/p1c_v2_goal_action_paddle.py`：与 torch 版**同 argv、同参数名同形状
   （28 个）、同 loss、同指标**。差异只允许三处并已写进文件头：无 DataLoader worker、
   `auto` 只取单卡（`cuda-dp` 才多卡，卡不足降级并记日志）、报告多 `backend` 字段。
3. **对账** `tools/p1c_paddle_parity.py`：`fixture`（torch 造权重+批次+参考输出）→
   `check`（Paddle 载入后比主干/头部/端到端）→ `verify`（torch 读回 Paddle 写的权重）。
   任一步超容差 **退出码 2**（fail-closed）。

**读数（CPU / 单卡口径，2026-12-07 本机）**：

| 步 | 判据 | 实测 |
|---|---|---|
| ① 主干 | max abs Δ | **2.38e-7**（ctx）/ 1.79e-7（spatial），容差 2e-4 |
| ② 头部 | max abs Δ | type 8.94e-8 / heat 7.45e-8 / slot 2.98e-8 / action 5.96e-8 |
| ③ 端到端 | argmax 一致率 | **1.0000**（type / heat / action 逐元素全等） |
| 权重回读 | torch 读 Paddle 写的 JSON | max abs Δ ≤ **9e-8**（无转置/无丢键） |

- Paddle 腿冒烟（limit=4 / 2 折 / 1ep / 同 split）与 torch 同参数对照：训练侧分项 loss
  一致（action 2.74 vs 2.77–2.81 / type 1.03–1.05 / heat 0.59–0.60 / slot 1.17–1.27）；
  val `act_exact` 0.174–0.183 vs torch 0.185–0.368 —— 1 折 1 游戏下在 torch 自身的折间
  波动范围内，**不作为 parity 判据**（判据是 ①②③，不是「两次训练读数接近」）。
- **未测 / 明确缺口**：双卡 parity（探针按 plan §1.5 不受 §0.3 约束，双卡仍是 P3 门）；
  CUDA 上的 Paddle 腿本机无卡，未跑；Paddle CPU 比 torch CPU 慢 ~7×（同折 82s vs 12s），
  云 GPU 上是主战场。

**重发**：两个 job 取消后以 `--script-paddle` 双生重发（同 corpus sha / 同 argv / 同 out）：
`35bae1e53a72c4bd`（s20261207）/ `4e5a36a143a383aa`（s20261208），manifest 带
`scripts={torch,paddle}`；老 jid `46487933ed3aea21` / `0ff48e04111a2500` 均已
`admin cancel-job`（都不是 inflight，没烧算力）。

**落点**：`nn-training/probes/{p1c_common,p1c_v2_goal_action,p1c_v2_goal_action_paddle}.py`、
`nn-training/tools/p1c_paddle_parity.py`、`nn-training/tests/probes/{test_p1c_common,
test_p1c_paddle_twin}.py`、`dashboard/src/launch/cli.ts`（`--script-paddle`）。

---

## §230 P1d-2 分科诊断：set 失败集中在 NAVIGATE/CARVE；阈值 0.70 的“双 40”是假过（2026-12-07）

**job**：`7c031676522c3068`，heat=1.0，fold 0 × 6ep，104 局同 split；新代码逐类 TP/FP/FN +
0.05–0.95 threshold sweep。报告：`tmp/p1d-diag-heat100/report.json`。

**逐类 @0.5（fold 0）**：

| 类 | true_n | pred_n | tp | fp | fn | P | R |
|---|---:|---:|---:|---:|---:|---:|---:|
| PICKUP | 2660 | 5729 | 2051 | 3678 | 609 | 0.358 | 0.771 |
| NAVIGATE | 5342 | 13896 | 116 | 13780 | 5226 | **0.008** | **0.022** |
| DEFEND | 19018 | 21358 | 12059 | 9299 | 6959 | 0.565 | 0.634 |
| FREEZE | 5369 | 5751 | 2318 | 3433 | 3051 | 0.403 | 0.432 |
| CARVE | 4627 | 12751 | 17 | 12734 | 4610 | **0.001** | **0.004** |
| SHOOT | 571 | 582 | 230 | 352 | 341 | 0.395 | 0.403 |
| HUNT | 434 | 380 | 188 | 192 | 246 | 0.495 | 0.433 |

- **NAVIGATE + CARVE 是绝对主因**：两类合计 FP **26,514 / 43,468（61%）**、FN **9,836 / 21,042（47%）**；
  TP 只有 133。它们的 `pred_n` 分别是 `true_n` 的 2.6× / 2.8×，且格子几乎全错——不是“稍微多一点”。
- **拿掉这两类后，set 直接过门**：其余 5 类合计 tp 16,846 / fp 16,954 / fn 11,206
  ⇒ **P 49.8% / R 60.0%**。说明 PICKUP/DEFEND/FREEZE/SHOOT/HUNT 这套集合已经基本可用。
- **逐类留一法**：去掉 NAVIGATE 后 36.2/51.6；去掉 CARVE 后 35.6/50.8；两类都去掉才 49.8/60.0。
- **阈值 0.70 的“双 40”不能收**：aggregate 到 0.70 是 P 42.5 / R 40.4，但 NAV/CARVE 在 0.5 的 TP 只有
  133；提高阈值只能删预测、不能把错格变对，所以这点过线必然是“把这两类几乎全压掉”换来的，
  不是学会。0.75 就掉到 R 38.3。用同一折挑阈值也是 test-set tuning。
- **action**：本折 goal 0.8581 vs flat 0.8755（−1.74pp）；但 5 折 heat1.0 是 +3.02pp（CI [+0.50,+5.54]），
  单折噪声不足以改写 action 结论，也提醒 1 折诊断不能当正式判决。
- **标签背景（plan §1/§5.2）**：NAVIGATE 是“未来位移 ≥3、t+30 路点”，3/5/7 敏感性 2,430/54/51，
  计划已注明“只作辅助/弱标签，不单独作为主目标门”；CARVE 是事后墙破坏归因，计划也写“只报”。
  当前 set 门却把这两类按逐格精确匹配算进 aggregate，和 target 门的口径不一致。

**结论**：P1d-3 **暂缓**。先决定 set 门的类别范围/标签口径：

1. **推荐**：按 target 门同口径，set 硬门只算 PICKUP/DEFEND/FREEZE/SHOOT/HUNT；NAVIGATE/CARVE
   保留报告但不进硬门。这不是降门，是修正“弱标签却进硬门”的口径错配；需新预注册 + DECISIONS。
2. **替代**：保留 7 类硬门，但把 NAVIGATE/CARVE 改成候选/容差标签（类似 DEFEND 多候选），
   先做标签审计/重导，再评估。
3. **不推荐**：用 0.70 阈值让 aggregate 过线；它靠压掉难类，不能证明 goal set 可用，也不进 P2。

**证据**：`tmp/p1d-diag-heat100/report.json`、`tmp/p1d-diag-inspect.log`（均未入库）。

**决定（A，2026-12-07）**：set 硬门改为 **core5**（PICKUP/DEFEND/FREEZE/SHOOT/HUNT），阈值仍 P/R ≥40%；
NAVIGATE/CARVE 保留全 7 类报告与逐类诊断，不进硬门。探针新增 `set_p1d_core_*`；
P1d-3 暂缓到 core5 在 3 seeds × 5 折后仍 <40% 才启动。详见
`DECISIONS §2026-12-07-p1d-core5-set-gate`。

---

## §229 P1d-2 诊断：heat 1.0 把 PICKUP/DEFEND 拉过门，action 保持；set precision 仍 24.6% fail（2026-12-07）

**两个云 job 均 exit 0**（各约 1176s）：`79411340598b27f1` heat=0.1 控制臂、
`9064cdf59979c496` heat=1.0 诊断臂；104 局 × 5 折 × 6ep，seed/split=20261206，
其余配置相同（type 0.2 / slot 0.1 / action_goal=True / pair_rng）。

**控制臂复现**：heat=0.1 与旧 G6 不是逐位一致：135 个共同指标里最大绝对差是
`slot_decode_n=14`；`act_exact` 逐折差最大 **+3.23pp**，fold 3 的 PICKUP/DEFEND 分别差
**−19.71pp / +15.70pp**。说明同参数重跑仍有非确定性（GPU/运行噪声或代码快照差异），
**1pp 级读数不能当确定结论**；但 heat=1.0 的 target 增益是 28–69pp，远超该噪声。

**heat=1.0 vs heat=0.1（5 折配对，诊断口径）**：

| 指标 | heat0.1 | heat1.0 | Δpp | 95% CI |
|---|---:|---:|---:|---|
| PICKUP hit | 0.1491 | **0.8347** | **+68.56** | [+55.12, +82.01] |
| DEFEND hit | 0.3613 | **0.6430** | **+28.17** | [+23.53, +32.81] |
| set_p1d precision | 0.1161 | **0.2461** | +13.00 | [+10.06, +15.93] |
| set_p1d recall | 0.1957 | **0.4142** | +21.85 | [+18.01, +25.69] |
| act_exact | 0.8679 | 0.8628 | −0.50 | [−1.62, +0.61] |
| spawn SHOOT hit1 | 0.4134 | 0.4088 | −0.46 | [−1.92, +1.01] |
| spawn HUNT hit1 | 0.5101 | 0.5127 | +0.26 | [−0.77, +1.28] |

- **heat 权重是 target 低的主因**：PICKUP/DEFEND 双过 40% 门；action 相对 heat0.1 无显著损失，
  相对 flat 仍 **+3.02pp，CI [+0.50,+5.54]**，诊断性非劣通过（但 LCB 只有 +0.50，1 seed 不稳）。
- **set 仍 fail，且瓶颈明确是 precision**：P1d-1 新口径 0.2461/0.4142；逐折 precision
  **0.300 / 0.243 / 0.230 / 0.244 / 0.212**，5/5 折都低于 40%；逐折 recall
  0.475 / 0.416 / 0.413 / 0.409 / 0.357，4/5 折过线、均值 0.414，属于“刚好过线”。
- **PICKUP/DEFEND 已不是主要瓶颈**：heat=1.0 的逐类 hit = PICKUP 0.835、DEFEND 0.643、FREEZE 0.443、
  NAVIGATE **0.024**、CARVE **0.015**；SHOOT/HUNT 的全 tick hit 为 0.053/0.050，但 set 只用
  spawn 帧，spawn combined 为 **0.409/0.513**（基本没变）。AP 仍为 7/7 较高
  （NAVIGATE 0.507 / CARVE 0.248 / SHOOT 0.833 / HUNT 0.795）。说明排序尚可但 argmax 逐格命中差；
  set recall 仍被 NAVIGATE/CARVE 等难类拖累，precision 低则还需逐类拆解（过预测 vs 定位差），
  不能只用 PICKUP/DEFEND 的改善代表 set 已解决。
- **口径修正的贡献**：旧 G6 旧口径 7.3/10.5 → heat0.1 新口径 11.6/19.6（约 +4.3/+9.1pp）；
  heat1.0 再贡献 +13.0/+21.9pp → 24.6/41.4。口径错配和 heat 权重都真实存在，但都不足以让 set 过门。

**判决**：P1d-2 **诊断通过**（target 头不是坏的，heat 权重确实压住了它；action 未丢），
但 **P1d 正式门仍 fail**（set precision 24.6% < 40%），且这只是 1 seed 诊断，不是 3-seed 确认。
按 Step 3 触发 **P1d-3 结构改造**；在此之前建议先补一个只读的逐类 set P/R / type 阈值诊断，
区分“过预测/阈值”与“逐格定位差”，避免把校准问题误判成结构问题。P2 继续暂停。

**证据**：`tmp/p1d-heat010/report.json`、`tmp/p1d-heat100/report.json`、`tmp/p1d-judge.log`、
`tmp/p1d-diagnosis.json`（均未入库）。

---

## §228 P1c 交接复核：target「长训退化」是 heat 权重混淆；set P/R 混入未监督的 SHOOT/HUNT 格（2026-12-07）

**只读复核，无新训练。** 对账 `tmp/p1c-x104-s20261206-goal/report.json` 的逐 epoch history
与 `tmp/p1c-spawn-confirm-7cls/report.json` 的 config/history：

- x104 G6（`aux_heat_weight=0.1`、`action_goal=True`）：PICKUP hit ep1 0.007–0.080 →
  ep6 0.091–0.366；DEFEND ep1 0.214–0.332 → ep6 0.224–0.404。**没有随 epoch 退化**。
- 7 类确认（`aux_heat_weight` 缺省 **1.0**、`action_goal=False`、fold 3–4）：PICKUP hit
  ep1 0.267–0.278、ep2 0.381–0.585；DEFEND ep1 0.492–0.553、ep2 0.580–0.611。
- **同 fold 3/4 对照**：x104 G 的 ep1 PICKUP 0.009/0.040 vs 确认跑 0.278/0.267
  ⇒ 折组成不是解释；heat 权重差 10× 是主因候选。
- ⇒ §227 的「2ep 0.483 → 6ep 0.13–0.18 = 长训退化」是**跨语料/跨臂/跨损失权重**比较；
  heat 权重差 10× 是更直接的解释。§227 的 action 判决不受影响。
- **set P/R 口径错配**：evaluate 对 7 类全 tick 取 `(type, heat argmax cell)` 入集合，但训练
  只对 SHOOT/HUNT 的 `shoot_spawn=1` 拍给 heat 监督（`heat_mask` 显式 mask 掉非 spawn 拍）。
  HUNT 全 tick prevalence 50.7%、SHOOT 22.8%，非 spawn 拍的目标格未定义却被计入 set
  ⇒ set P/R 被系统性压低，且与已预注册的开火帧 target 门不同口径。具体幅度待 P1d-1 复算。
- **4 槽容量复核**：v2.9 标签层 `setSizeHistogram` = 0/1/2/3/4/5 标签 64,125/307,326/222,900/
  37,338/3,356/98 拍；4 槽截断 **98/635,143 = 0.015%**。标签层容量不是 P1b/P1c set 失败的主因
  （P1c 事件采样分布需在 P1d-3 前复核）。

**P1d-1 实施进度（2026-12-07，结果未出）**：`p1c_v2_goal_action.py` 现在同时输出旧
`set_*`（全 tick）与 `set_p1d_*`（SHOOT/HUNT 仅 spawn 拍；预测格用 slot-combined）。
`tmp/p1d-selftest.py` 合成自测 PASS（旧 0.75/0.75，新 1.00/1.00；覆盖非 spawn 排除、
slot-combined 命中、DEFEND 候选）。启动器补 `--allow-single`（P1c 无 Paddle twin 的显式
逃生阀），dashboard typecheck + 30 tests 绿。heat 0.1 / 1.0 两组云 job 排队中。

**结论**：P1d 先做口径修正 + heat 权重恢复；P1d-3 结构改造只在仍不过门时启动。
P2 继续暂停；action 判据已过门，不重开。

**下一步**：`plan/spatial-goal-set-policy.plan.md §5.2c Step 3`（P1d-1/2/3）。

---

## §227 P1c x104/v2.9 三 seed 确认：action 有用性**首次过门**（+3.86pp，CI [+2.45,+5.28]）；set/target 仍 fail（2026-12-07）

> 2026-12-07 复核：本条「heat 头长训退化」的机制结论被 §228 修正（heat 权重 0.1 vs 1.0
> 的混淆）；action 判决不变。target/set 的下一步见 §228。

**预注册**：`plan/spatial-goal-set-policy.plan.md §5.2c`；
DECISIONS §2026-12-07-p1c-x104-v29-prereg。语料 `tmp/goal-corpus-v2-x104`
（v2.9，104 局 / 223,257 samples / `label_valid[8]`，IDLE 出 schema）；
折 = 5 折按局 grouped + 按关分层 + 同 replay seed 强制同折；`--split-seed 20261206`；
臂 F（flat）/ G6（goal + `--action-goal` + λ .2/.1/.1）；训练 seed 20261206/7/8；
6 epochs。**聚合 = 每 fold 内先对 3 seed 平均，再 5 折配对 t 95% CI**（不把 15 run 当独立样本）。

| metric | flat | goal | Δpp | 配对 95% CI |
|---|---:|---:|---:|---|
| **act_exact** | 82.74 | 86.60 | **+3.86** | **[+2.45, +5.28]** |
| act_move_acc | 87.69 | 91.69 | +4.00 | [+2.48, +5.52] |
| act_fire_acc | 96.14 | 96.15 | +0.01 | [−0.00, +0.03] |
| act_hold_acc | 96.96 | 96.95 | −0.01 | [−0.07, +0.05] |

- **预注册门（Δ exact ≥ +1pp 且配对 CI LCB > 0）：PASS**。逐折 Δ：+3.31 / +5.13 / +4.91 / +3.57 / +2.40pp（5/5 正）。
- **逐 seed**：20261206 +2.42（−0.92/+5.59/+4.80/+2.17/+0.48）· 20261207 +4.53（全正）·
  20261208 +4.64（+6.48/+5.12/+5.40/+4.90/+1.29）。15 个 fold×seed 中 **14 正**；
  唯一负值 seed206/fold0 −0.92pp。与 x89 的 4ep/6ep（fold3 单折主导）不同，**不再是单点驱动**。
- **仍 fail 的两项（预注册必报，不是新门）**：
  - PICKUP hit **12.7%** / DEFEND hit **34.2%**（逐 tick 门 ≥40%）；
  - set P/R **7.0 / 10.0%**（门 ≥40%）。
- **过门的必报项**：AP 7/7（PICKUP .662 / NAV .504 / DEFEND .874 / FREEZE .986 / CARVE .250 /
  SHOOT .830 / HUNT .798，均 ≥ prevalence+10pp）；开火帧 slot-combined SHOOT **41.2%**（≥40）、
  HUNT **51.2%**（≥25），中位距离 **1.0 / 0.23**（≤3）。
- **heat 头长训退化（与 action 并存）**：x89 的 2ep 确认跑 PICKUP hit 0.483，同语料 4ep/6ep 掉到
  0.14–0.28；本轮 x104 6ep 为 0.13–0.18。⇒ target 头的监督在长训下饱和/漂移，而
  action 的通路收益持续增长；这正是**结构化 slots + set 头**要替换的东西。
- **代码一致性（用户期间改过 probe）**：云端 `code.zip` 与当前工作区 `probes/*.py` **逐字节一致**；
  改动 = `--workers`（DataLoader 子进程）+ `--device cuda-dp`（DataParallel）+ CUDA 张量设备修复，
  不改语义。两个 flat（seed206/207）提交于 `--workers` 之前（等价 workers=0）：
  已实测同折单 epoch `--workers 0` vs `2` **全指标逐位一致**（`act_exact` 0.7478416195296219 相同），
  且 DataLoader 的 `_base_seed` 无条件从 `train_gen` 抽取 ⇒ workers 数不改变 shuffle 序列、配对完好。
  6 个 job 全部 `exit_code=0`（927–1581s，device 均 `cuda-dp`，每折 6 epochs）。
- **判决**：**action 有用性确认通过**（P1c 主判据首次 PASS）；**P1c 整体仍 fail**（PICKUP/DEFEND target
  与 set 未过）。按 §5.2c Step 4 ⇒ 进入**结构化 slots + set 头**；P2 仍暂缓到 set 过门。
- 产物：`tmp/p1c-x104-s{seed}-{flat,goal}/`、`tmp/p1c-action-pair-x104-3seed.json`、
  `tmp/p1c-wk{0,2}/`（workers 等价性）、job 结果 `tmp/_temp-jobs/`。

---

## §226 action 有用性复验：6ep G +2.46pp 但 CI LCB<0，预注册门 fail（2026-12-07）

**预注册实验**（plan §5.2b；DECISIONS §2026-12-07-p1c-action-prereg）：5 折 × 4 epochs、
`--pair-rng`、7 类 goal、λ type/heat/slot = 0.2/0.1/0.1。F = Flat；G = Goal-conditioned
（action head 直接吃 heat GAP + type logits + slot sigmoid）。

| fold | Flat exact | G exact | Δpp | G move | Flat move |
|---|---:|---:|---:|---:|---:|
| 0 | 0.8299 | 0.8252 | −0.47 | 0.8781 | 0.8812 |
| 1 | 0.8195 | 0.8180 | −0.16 | 0.8674 | 0.8689 |
| 2 | 0.8218 | 0.8172 | −0.45 | 0.8689 | 0.8743 |
| 3 | 0.7998 | **0.8467** | **+4.69** | 0.8976 | 0.8503 |
| 4 | 0.8034 | 0.8001 | −0.33 | 0.8514 | 0.8550 |
| **mean** | **0.8149** | **0.8214** | **+0.66** | 0.8727 | 0.8659 |

- 配对 95% CI（t, df=4）：exact **+0.66pp [−2.15, +3.46]** ⇒ **门（≥+1pp 且 LCB>0）fail**。
  move +0.67pp [−2.14, +3.49]；fire/hold 持平（+0.01/+0.01pp）。
- **均值完全由 fold 3 单折驱动**：该折 G 在 ep3→ep4 从 0.8072 跳到 0.8467（+3.95pp），
  其余 4 折全负（−0.16 ~ −0.47pp）。去掉 fold 3，均值约 −0.35pp。
- Flat 的 4 折曲线平稳（ep3→ep4 均值 −0.11pp）；G 的 ep3→ep4 均值 **+0.92pp**
  （≥预注册 0.2pp 阈值）⇒ **触发延长规则**：G/F 另起 `--out` 跑 6 epochs。
- **判决**：4-epoch 口径下 action 有用性**未确认**；不改变 P1c 旧判决，P2 继续暂停。
  W（只加权）与 D（detach 辅助头）在队列中，用于区分“加权”与“辅助梯度伤害”。
- 产物：`tmp/p1c-action-flat/`、`tmp/p1c-action-goalcond/`、`tmp/p1c-action-pair.json/md`。

**6-epoch 延长（预注册规则触发；G/F 新 `--out`）**：

| fold | F exact | G exact | Δpp |
|---|---:|---:|---:|
| 0 | 0.8370 | 0.8482 | +1.12 |
| 1 | 0.8172 | 0.8323 | +1.51 |
| 2 | 0.8178 | 0.8077 | −1.00 |
| 3 | 0.7937 | 0.8632 | **+6.94** |
| 4 | 0.8077 | 0.8452 | +3.75 |
| **mean** | **0.8147** | **0.8393** | **+2.46** |

- 配对 95% CI（t, df=4）：**+2.46pp [−1.28, +6.21]** ⇒ mean ≥+1pp 但 **LCB<0，门 fail**。
- **复现检查**：6ep 的前 4 个 epoch 与 4ep 运行逐折完全一致（差 0.00E+00）⇒ 延长是干净续训，
  差异来自 ep5–6。
- 曲线：fold0/1/4 在 ep5–6 继续升（fold4 +4.5pp）；fold2 在 ep5–6 回落（−0.95pp）；
  fold3 在 ep4 跳升后 ep5–6 稳定在 0.863。
- **结论**：+2.46pp 是**未确认信号**，不是过门；5 折方差太大（fold3 +6.94 主导 CI），
  不放松 LCB>0。要确认需更多折/更多 seed 的新预注册。
- **fold3 逐类 move 诊断**（G vs F，6ep；条件于该类标签存在，样本可多标签重叠）：
  SHOOT **+15.5**、FREEZE **+10.0**、CARVE **+6.6**、DEFEND **+6.2**、HUNT **+5.2**、
  NAVIGATE **+1.9**、PICKUP **+0.9**pp；7 类全部为正。只作 fold3 机制证据，不是 5 折平均。

**W/D 4-epoch 消融（预注册预算）**：

| 臂 | exact | move | Δ exact vs F | 配对 95% CI |
|---|---:|---:|---:|---|
| W 只加权 | 0.8170 | 0.8683 | +0.21pp | [−1.51, +1.94] |
| D detach 辅助头 | 0.8149 | 0.8659 | **0.00pp** | [0.00, 0.00] |

- W 逐折 Δ：−0.03 / +2.44 / −0.31 / +0.31 / −1.33pp。加权后 aux 不再明显伤动作，
  但也没有增益；+0.21pp 在噪声内。
- **D 与 Flat 逐折逐指标完全一致（0.00）**，符合设计：detach 后 trunk/action 只受
  action loss，且 `--pair-rng` 保证初始化/数据顺序一致。这同时验证了 pair-rng 与
  detach 实现没有旁路。
- 机制分解：aux 梯度 only（W）≈0；aux 梯度 + goal→action 通路（G）+0.66pp@4ep /
  +2.46pp@6ep，但 CI 均含 0；无 aux 梯度、无通路（D）= Flat。⇒ 任何正信号都只能
  来自 **goal→action 通路**，不是辅助表示学习本身；但 5 折下仍未统计确认。
- **最终判决**：action 有用性未确认；不放松 +1pp/LCB>0，不改变 P1c 旧判决，P2 暂停。

---

## §225 开火帧 target 确认：SHOOT 41.6 / HUNT 48.4；IDLE 移出 goal；P1c 整体仍 fail（2026-12-07）

**预注册确认跑（fold 3–4，2 折、2 epochs、goal-only、不调参；8 类 v2.8）**：

| 指标 | fold 3 | fold 4 | 均值 / 门 |
|---|---:|---:|---:|
| spawn 组合 SHOOT hit@1 | 0.436 | 0.396 | **0.416**（门 ≥0.40） |
| spawn 组合 HUNT hit@1 | 0.513 | 0.454 | **0.484**（门 ≥0.25） |
| 中位距离 SHOOT / HUNT | 1 / 0 | 1 / 1 | **1.0 / 0.5**（门 ≤3） |
| spawn slot 选敌 | 0.832 | 0.772 | 0.802 |
| spawn slot 解码 | 0.485 | 0.431 | 0.458 |
| PICKUP hit（逐 tick） | 0.547 | 0.412 | 0.480（门 ≥0.40） |
| DEFEND hit（逐 tick） | 0.578 | 0.559 | 0.568（门 ≥0.40） |
| IDLE hit（逐 tick，8 类） | 0.167 | 0.143 | 0.155（<0.40，fail） |
| AP 7/7 | — | — | PICKUP .643 / NAV .440 / DEFEND .922 / FREEZE .988 / CARVE .243 / SHOOT .807 / HUNT .784 |
| set P/R | — | — | 0.130 / 0.194（门 ≥0.40，fail） |
| action exact | 0.809 | 0.802 | 0.805 vs Flat 0.807（同折，−0.18pp；门 ≥+1pp，fail） |

- **结论 1**：SHOOT/HUNT 的开火帧 slot-combined 门在未参与诊断的 fold 3–4 上**确认通过**
  （SHOOT 41.6%、HUNT 48.4%、中位距离 1.0/0.5）。fold 0–2 的 41.5% 不再是唯一证据。
- **结论 2（8 类口径）**：P1c 整体**仍未过**。IDLE 15.5%、set P/R 13.0/19.4%、
  动作 −0.18pp；target 的 PICKUP 48.0% / DEFEND 56.8% 过。IDLE 随后移出 goal
  （见下节），7 类口径仍因 set/action fail。
- **AP prevalence（v2.8 实测）**：PICKUP 5.94 / NAV 12.42 / DEFEND 38.94 / FREEZE 11.22 /
  CARVE 9.09 / SHOOT 22.77 / HUNT 50.74 / IDLE 3.02%。7 个 ≥5% 类的阈值分别为
  .159/.224/.489/.212/.191/.328/.607，均低于上表 AP ⇒ **AP 7/7 过**。
- 语料 prevalence 与 §219 的 v2.5 读数不同（DEFEND 14.0→38.9、NAV 34.7→12.4），
  因为 v2.6+ 的 DEFEND 多候选/采样口径变了；跨版本只引用，不相减。
- **confirm 产物**：`tmp/p1c-spawn-confirm/`、`tmp/p1c-spawn-confirm-flat/`、
  `tmp/p1c-spawn-confirm.log`、`tmp/p1c-spawn-confirm-flat.log`。

**IDLE 移出 goal（同日决定，probe 层）**：

- 见 DECISIONS §2026-12-07-idle-not-goal。P1c 改 **7 类**；语料第 8 列暂留诊断，
  不单独重导 89 shards。
- **7 类重跑（fold 3–4，同一协议，`tmp/p1c-spawn-confirm-7cls/`）**：

| 指标 | fold 3 | fold 4 | 均值 / 门 |
|---|---:|---:|---:|
| spawn 组合 SHOOT hit@1 | 0.438 | 0.399 | **0.418**（门 ≥0.40） |
| spawn 组合 HUNT hit@1 | 0.503 | 0.459 | **0.481**（门 ≥0.25） |
| 中位距离 SHOOT / HUNT | 1 / 0 | 1 / 1 | **1.0 / 0.5**（门 ≤3） |
| PICKUP / DEFEND hit（逐 tick） | — | — | 0.483 / 0.596（门 ≥0.40） |
| AP 7/7 | — | — | PICKUP .616 / NAV .442 / DEFEND .942 / FREEZE .983 / CARVE .240 / SHOOT .802 / HUNT .795 |
| set P/R | — | — | 0.144 / 0.201（门 ≥0.40，fail） |
| action exact | 0.809 | 0.795 | 0.802 vs Flat 0.807（同折，−0.51pp；门 ≥+1pp，fail） |

- **7 类判决**：开火帧 SHOOT/HUNT 的 target 门**确认通过**；PICKUP 48.3% / DEFEND
  59.6% hit 过（per-class 中位距离未单独落指标，整体中位 4.0）；set 与 action 仍
  fail ⇒ **P1c 整体未过**，P2 继续暂停，不烧 RL。
- 8 类同折读数（SHOOT 41.6 / HUNT 48.4 / 中位 1.0、0.5）只作对照；去掉 IDLE 后
  动作从 −0.18pp 变为 −0.51pp，仍在噪声量级内，但门是单向的。

---

## §224 开火帧监督（v2.8）：slot 目标 41.5% 过 40% 线，heat 仍 ~5%（2026-12-06）

**改动（`labelVersion=v2.8`）**：
- SHOOT/HUNT 标签 meta 加 `spawnTick`（目标子弹开火拍）；语料新增 `shoot_spawn[n]`，
  采样强制包含开火帧。
- P1c 训练：SHOOT/HUNT 的 heat 目标与 slot CE **只在开火帧监督**；type presence
  仍逐 tick；评估新增 `spawn_*` 指标（开火帧 heat / slot / 组合，拆 hit/fallback）。

**语料读数（x89）**：
- 196,379 samples（+4,888 开火帧采样）；SHOOT/HUNT 标签 144,051（hit 74,694 /
  回退 69,357）；开火帧样本 4,152（hit 2,142 / 回退 2,010）。
- 开火帧 slot 可锚 97.8%；真槽解码：hit **63.0%** / 回退 **41.0%**（全体 52.4% 精确、
  67.6% ≤1 格）。对比逐 tick 全体真槽解码仅 25.0% ⇒ 开火帧才是正确口径。

**P1c 结果（3/5 折、2 epochs、goal-only）**：

| 指标 | 值 |
|---|---:|
| action exact | 0.8167 ± 0.0050 vs **Flat 0.8212 ± 0.0046**（**−0.45pp**，动作门 fail） |
| AP 7/7 | PICKUP 0.654 / NAV 0.478 / DEFEND 0.918 / FREEZE 0.985 / CARVE 0.267 / SHOOT 0.845 / HUNT 0.802 |
| DEFEND target | **0.515 / 距离 1.30（过门）** |
| spawn heat SHOOT / HUNT | 0.052 / 0.073（hit 0.091 / 0.137；fallback 0.015 / 0.005） |
| **spawn slot 选敌** | **0.790**（hit 0.821 / 回退 0.759） |
| **spawn slot 解码精确 / ≤1 格** | **0.427 / 0.561**（hit **0.545** / 回退 0.308） |
| **spawn 组合精确（全体 / hit / 回退）** | **0.415 / 0.530 / 0.300** |
| all-tick target hit | 0.187（mask 后不可与旧口径直接比） |
| set P/R | 0.112 / 0.164 |

**判决**：**开火帧口径验证了“打谁”目标头**——spawn 组合 41.5%（hit 53.0%），
首次越过 40% target 线；heat 头同口径只有 5.2/7.3%，证明瓶颈确实是热图头，
不是标签或物理。**但 P1c 整体仍未过**：动作 Goal-aux 比 Flat **−0.45pp**（门 ≥+1pp）、
set P/R 11.2/16.4、IDLE/heat 其他类仍低。开火帧回退 30.8% 低于出生帧审计 83.3%，
因为语料在 pre-tick 用玩家枪口/基础弹速模拟，而审计用了实际子弹的抖动后弹速与
出生位置；这是解码精度可继续补的点，不是标签不可算。

**下一步**：
1. 预注册把 SHOOT/HUNT 的 target 门改成**开火帧口径**（本次 41.5% 已过 40%），
   其余类保持原口径；这是门/契约变更，需明确记录。
2. 动作门仍未过（goal −0.45pp）；目标头是空间接口，不应期待它单独提升 BC 动作，
   后续要靠 P2 执行器/RL 验证价值。
3. 回退解码用更接近实际子弹的出生状态（速度抖动/出生位置），把 30.8% 往上推。

**产物**：`tmp/p1c-spawn/report.json`、`tmp/p1c-spawn/report.md`、`tmp/check-v28.py`（临时对账）。

**相关**：§223（v2.7 统一解码）· §221（规则对账）· DECISIONS §2026-12-06-v2-target-defend-candidates。

---

## §223 v2.7 统一每槽解码 + slot 头：组合 16.7%、回退 13.7%，tick 级上限 23.8%（2026-12-06）

**改动（`labelVersion=v2.7`）**：
- 未命中标签也填 `targetEnemyId`（最近时刻的敌人）；`shoot_intercept` 改成每槽
  **统一解码格**：命中 → 碰撞格；未命中 → 子弹路径上离该敌人最近的路径格。
- 新增 `shoot_inflight[n]`（开火原点是否为在飞子弹）；slot 头在真命中 + 回退两类
  样本上一起训练；评估继续拆 hit / fallback。

**语料读数（x89，191,491 samples）**：
- SHOOT/HUNT 标签 139,163；其中 hit 72,315、回退 66,848（其余 52,328 个 sample
  没有 SHOOT/HUNT 标签）。
- slot 可锚：全体 82.3%（hit 77.6%、回退 49.0%）。
- **用真槽解码**（物理规则）：全体 23.8% 精确 / 42.2% ≤1 格；hit 26.8%、回退 20.8%。
  在飞子弹子集：hit 35.5%、回退 24.7%；枪口子集：hit 23.0%、回退 17.7%。
- 对比出生帧规则（§221）：hit 68.4%、回退 83.3% ⇒ **tick 级标签把子弹目标摊到
  最长 74 拍的 hold/pre 窗口，当前帧的朝向/敌人状态已经漂移**，这是主要折扣。

**P1c 结果（3/5 折、2 epochs、goal-only）**：

| 指标 | 值 |
|---|---:|
| action exact | 0.8086 ± 0.0152（Flat 上轮 0.8118） |
| AP 7/7 | PICKUP 0.595 / NAV 0.494 / DEFEND 0.901 / FREEZE 0.985 / CARVE 0.283 / SHOOT 0.803 / HUNT 0.806 |
| DEFEND target | **0.466 / 距离 1.12（过门）** |
| **slot 选敌** | **0.799**（hit 0.824 / 回退 0.774） |
| **slot 解码精确 / ≤1 格** | **0.196 / 0.358**（hit 0.195 / 回退 0.137） |
| **组合目标全量 / hit / 回退** | **0.167 / 0.195 / 0.137** |
| set P/R | 0.101 / 0.147（门 0.40） |

- 对比 v2.6：组合 0.099 → **0.167**，回退 0.032 → **0.137**；统一解码明显改善了覆盖。
- 但 slot 选敌 0.799 × tick 级真槽上限 0.238 ≈ 0.190，正好等于观测解码 0.196 ⇒
  **slot 选择已接近当前 tick 级解码上限，瓶颈不再是“选谁”，而是标签在 hold/pre
  窗口上的归因漂移**。

**判决**：**P1c 仍未过**。三步（回退 targetEnemyId、统一解码、slot 双类训练）都做了，
提升真实但被 tick 级上限压住。下一步应把 SHOOT/HUNT 目标头改成**开火帧监督/评估**
（或只把目标赋给子弹出生拍/在飞窗口），而不是继续加 slot 容量；这是标签契约的
时序变更，需用户确认后再动。未命中回退不是噪声。

**产物**：`tmp/p1c-unified/report.json`、`tmp/p1c-unified/report.md`、`tmp/check-v27.py`（临时对账）。

**相关**：§222（v2.6 slot 头）· §221（规则对账）· DECISIONS §2026-12-06-v2-target-defend-candidates。

---

## §222 P1c + enemy-slot 目标头：选敌 81.6%、解码命中 39.4%，全量仍 9.9%（2026-12-06）

**动机**：§221 证明单帧物理能复现“打谁”，但 P1c 的 1×1 conv 热图头只有 4%。按用户要求
把 SHOOT/HUNT 目标头改成“先选敌人实体，再算拦截点”，并把真命中/未命中回退拆开评估。

**实现（`labelVersion=v2.6`）**：
- 标签 meta 加 `targetEnemyId`；语料新增 entity tokens、`shoot_hit`、`shoot_slot`
  （0..3 enemy token 槽）、`shoot_intercept[n,4]`（各槽按当前帧物理算出的拦截格）。
- P1c 新增 4-way enemy-slot 头（4 个 enemy token + trunk ctx → CE）；预测槽位后用
  `shoot_intercept[slot]` 解码目标格；组合指标 = 有拦截点用 slot 解码，否则回退 heat。
- 评估报 `slot_acc`、`slot_decode_*`、`slot_combined_*`，并把 SHOOT/HUNT 的 heat 指标
  按 `shoot_hit` 拆成“真命中 / 未命中回退”。

**结果（3/5 折、2 epochs、goal-only、U-Net）**：

| 指标 | 值 |
|---|---:|
| action exact | 0.8088 ± 0.0155（Flat 上轮 0.8118） |
| AP 7/7 | PICKUP 0.591 / NAV 0.495 / DEFEND 0.904 / FREEZE 0.986 / CARVE 0.276 / SHOOT 0.802 / HUNT 0.808 |
| DEFEND target | **0.412 / 距离 1.33（过门）** |
| heat SHOOT / HUNT | 0.038 / 0.043 |
| heat SHOOT：真命中 / 回退 | 0.053 / 0.023 |
| heat HUNT：真命中 / 回退 | 0.047 / 0.039 |
| **slot 选敌准确率** | **0.816 ± 0.009** |
| **slot 解码命中 / ≤1 格 / 距离** | **0.394 / 0.631 / 1.61**（真命中且可解码样本） |
| 组合目标全量 / 真命中 / 回退 | 0.099 / **0.160** / 0.032 |
| set P/R | 0.092 / 0.134（门 0.40） |

**判决**：**P1c 仍未过**。slot 头把“真命中”目标从 heat 的 ~5% 拉到 39.4%（可解码样本），
说明实体选择 + 规则拦截点方向正确；但：
1. 只有约 45% 的 slot-valid 样本在“预测槽”上存在拦截点（预测错槽或该槽无碰撞），
   组合命中覆盖率被拉低；
2. **（2026-12-06 修正）未命中回退不是不可算**：§221 的直线外推回退规则在 2,515 行
   未命中样本上格精确 **83.3%**、≤1 格 92.2%。当前组合回退只有 3.2%，是因为
   `shoot_intercept` 只存了碰撞拦截格，没有存“无碰撞时的最近路径格”；
3. slot 准确率 81.6%（2 epochs）仍有提升空间；且 slot 监督目前只覆盖真命中样本。

**下一步候选**：
1. **统一每槽解码**：`shoot_decode[slot]` = 碰撞格（若命中）否则子弹路径最近格；
   同时给未命中标签也填 `targetEnemyId`（最近路径格对应的敌人），让 slot 头在
   真命中 + 回退两类样本上一起训练。这是当前最直接的修复。
2. slot 头加容量/epochs，或改成 token 间 attention（当前是 4 个独立 MLP）。
3. 不建议把 SHOOT/HUNT 只砍到真命中的子集——回退目标已验证可算，不应丢。

**产物**：`tmp/p1c-slot/report.json`、`tmp/p1c-slot/report.md`、`nn-training/probes/p1c_v2_goal_action.py`。

**相关**：§221（规则对账）· §220（P1c v2.5）· DECISIONS §2026-12-06-v2-target-defend-candidates。

---

## §221 SHOOT/HUNT 目标规则拦截对账：单帧物理可复现 68%，瓶颈在目标头（2026-12-06）

**动机**：§220 里 SHOOT hit 0.040、HUNT 0.042。需要判断是“标签不可算”还是“网络没学会”。
用户观点：敌人类型绑定速度、朝向可见、子弹速度固定 ⇒ 出生帧就能算拦截点。

**方法**：`export-goal-labels-v2.ts --dump-bullets` 导出 6,053 发玩家子弹（出生像素状态
+ 当时敌人的 kind/x/y/w/h/speed/dir + 子弹逐拍路径 + 实际标签目标）。规则 = 匀速直线：
命中 → 最早碰撞敌人的碰撞格；未命中 → 子弹路径上离任一敌人最近的路径格。
基线 = 同一规则但敌人静止（瞄当前位置）。

**读数（x89）**：

| 对象 | 规则（敌人匀速） | 基线（静止） |
|---|---:|---:|
| 命中子弹：格精确 | **68.4%** | 52.0% |
| 命中子弹：≤1 格 | **82.4%** | 71.4% |
| 命中子弹：同敌人 id | **87.3%** | 78.3% |
| 命中子弹：平均格距 | **0.37** | 0.54 |
| **未命中回退：格精确** | **83.3%** | 70.3% |
| **未命中回退：≤1 格** | **92.2%** | 84.4% |
| **未命中回退：平均格距** | **0.49** | 0.89 |

- 非拆墙子弹 5,118；实际命中 2,816（**55.0%**），未命中 2,302（含打墙不破共 2,533 行）。
- 未命中回退在 2,515 行可比样本上精确 83.3%、≤1 格 92.2%——**回退目标同样可算**。
  之前“36.5%”只统计“规则是否预测碰撞”，不是回退目标的算法，不能用来判回退不可算。
- 分敌种格精确：armor 74.9 / basic 69.1 / fast 65.3 / power 65.0。
- 全非拆墙子弹的规则精确上限 ≈ 55.0% × 68.4% + 45.0% × 83.3% = **75.1%**；
  剩余误差主要来自敌人途中转弯/新刷敌人/贴墙等非匀速情形。

**结论**：用户的判断成立——命中与未命中的目标都能由单帧物理复现（加权 ~75%）。
P1c 的 4% 不是标签不可算，而是当前 1×1 conv 单帧 heat head 没学出这个计算。
下一步优先改目标头（敌人实体选择 + 拦截点/回退路径格 + 显式速度特征），
不是继续堆 epoch，也不应把未命中回退当成“不可算噪声”。

**产物**：`tools/nn/audit-shoot-intercept.ts`、`tmp/goal-labels-v2/bullets.ndjson`（诊断）。

**相关**：§220（P1c v2.5）· §218（v2 标签）· DECISIONS §2026-12-06-v2-target-defend-candidates。

---

## §220 P1c 重跑（v2.5：SHOOT/HUNT 子弹目标 + DEFEND 多候选）：DEFEND target 过、其余仍崩（2026-12-06）

**口径**：`tmp/goal-corpus-v2/`（x89，191,491 samples，`labelVersion=v2.5`）；
U-Net，3/5 折（按样本量平衡的 grouped CV）、2 epochs、batch 256；Goal-aux vs
Flat Human Action BC；`TYPE_NAMES` 已按 label type id 修正（2=NAVIGATE、3=DEFEND）。

**结果（3 折均值±std）**：

| 指标 | Goal-aux | Flat BC |
|---|---:|---:|
| action exact | 0.8068 ± 0.0163 | **0.8118 ± 0.0143** |
| move / fire / hold acc | 0.859 / 0.960 / 0.965 | 0.864 / 0.960 / 0.966 |

- **动作有用性 fail**：Goal-aux 比 Flat **−0.49pp**（门 ≥+1pp）。旧语料的 +1.29pp 在新
  采样分布/目标语义下消失（差值在折间噪声内，但门是单向的）。
- **AP 7/7 过**：PICKUP 0.593 / NAVIGATE 0.499 / DEFEND 0.901 / FREEZE 0.989 /
  CARVE 0.282 / SHOOT 0.802 / HUNT 0.804；IDLE 0.494 只报。
- **DEFEND target 过门**：hit **0.419 ± 0.041**（门 ≥0.40）、距离 **1.20 ± 0.13**（门 ≤3）。
  旧单中点口径下 DEFEND 实际 hit 只有 0.046 / 距离 4.74 ⇒ 多候选契约有效。
- **其余 target fail**：PICKUP 0.323（5.29）、SHOOT 0.040（8.25）、IDLE 0.244（8.65）、
  HUNT 0.042（7.64）；NAVIGATE 0.010、CARVE 0.009 只报。overall hit 0.155、
  距离中位 4.0。
- **set fail**：precision 0.093、recall 0.136、exact 0.009（门 0.40）。

**判决**：**P1c 仍未过**。DEFEND 多候选显著修复了防守目标，但：
1. SHOOT 目标从“我在哪停留”（hit 0.370）变成“打谁/弹道最近敌人”（hit 0.040），
   单帧静态特征不足以预测未来命中对象；HUNT 同样。
2. goal-aux 对动作的增量在新语料上消失。
3. set P/R 仍远低于门。

**下一步候选**：
1. **饱和检查**：2 折 × 6–8 epochs（goal-only），确认 DEFEND target 与 AP 不再上升后
   再判“不可学”；P1b 曾从 2ep 16.5% → 6ep 37.9%。
2. **target 分层**：把 PICKUP/DEFEND（当前可观测）与 SHOOT/HUNT/NAV/CARVE
   （未来/回顾）分开报告，不混在一个 hit 门里。
3. **目标头**：§221 的规则对账证明单帧物理可复现命中目标（格精确 68.4%），
   当前 1×1 conv heat head 只学到 4%。优先改成“先选敌人实体，再算/回归拦截点”
   或喂显式速度特征；不是继续堆 epoch。

**产物**：`tmp/p1c/report.json`、`tmp/p1c/report.md`、`nn-training/probes/p1c_v2_goal_action.py`。

**相关**：§218（v2 标签）· §219（旧口径 P1c）· DECISIONS §2026-12-06-v2-target-defend-candidates。

---

## §219 P1c v2 标签可学性 + 动作有用性：AP/动作过、target/set 崩，P1c 未过（2026-12-06）

**口径**：`tmp/goal-corpus-v2/`（x89，169,958 samples，`labelVersion=v2.4`）；
U-Net，3/5 折（按样本量平衡的 grouped CV）、2 epochs、batch 256；Goal-aux 与
Flat Human Action BC 同 trunk/action head；动作 = v6 move4/fire3/hold。

**结果（3 折均值±std）**：

| 指标 | Goal-aux | Flat BC |
|---|---:|---:|
| action exact | **0.8184 ± 0.0001** | 0.8055 ± 0.0047 |
| move / fire / hold acc | 0.876 / 0.957 / 0.962 | 0.864 / 0.957 / 0.962 |

- **动作有用性：Goal-aux 比 Flat +1.29pp**（3 折同向），过 +1pp 门。
- **AP（7/7 过）**：PICKUP 0.620 / DEFEND 0.861 / NAVIGATE 0.457 / FREEZE 0.990 /
  CARVE 0.274 / SHOOT 0.770 / HUNT 0.796；IDLE 0.519（prevalence 3.5% 只报）。
  语料 prevalence：PICKUP 6.5 / DEFEND 14.0 / NAV 34.7 / FREEZE 12.2 / CARVE 9.4 /
  SHOOT 18.8 / HUNT 52.1 / IDLE 3.5%。
- **target（fail）**：PICKUP hit 0.369（dist 4.43）、SHOOT 0.370（3.27）、IDLE 0.522（3.40）、
  HUNT 0.044（7.12）、NAVIGATE 0.014（6.87）、CARVE 0.008（9.02）、DEFEND 0.046（4.74）；
  overall hit 0.122、dist 中位 4.0。
- **⚠ 指标勘误（2026-12-06）**：旧 probe 的 TYPE_NAMES 把 NAVIGATE/DEFEND 写反
  （label type id 2=NAVIGATE、3=DEFEND）；上面 DEFEND/NAVIGATE 两列已按实际类名更正，
  旧报告中的这两列需对调。门判定不变（两类 AP 都过、target 都 fail）。
- **set（fail）**：precision 0.070、recall 0.107、exact 0.012（门 0.40）。

**判决**：**P1c 未过**。AP 与动作有用性说明 v2 标签有信号，且 goal-aux 对动作有
+1.29pp 增量；但空间 target / 集合在 2 epochs 下远低于预注册门，不能进 P2/P3，
不烧 RL。

**下一步候选**：
1. **饱和检查**：2 折 × 6–8 epochs（goal-only），看 target hit/set 是否随 epoch
   继续上升（P1b 曾从 2ep 16.5% → 6ep 37.9%；本 probe 2ep 12.2%）。
2. **指标拆分**：把 target 分为“静态/当前可观测”（PICKUP/SHOOT/IDLE/DEFEND）
   与“未来/回顾”（HUNT 前窗、CARVE 尾、NAV 前视）；当前门把两类混在一起，
   DEFEND 的中点 target 也不该按 hit 判。
3. **热图头**：当前是 1×1 conv 的 8 通道 heat head；若饱和检查显示欠训练，
   再加 slot/context 条件或更大 heat 容量。

**产物**：`tmp/p1c/report.json`、`tmp/p1c/report.md`、`nn-training/probes/p1c_v2_goal_action.py`。

**相关**：§218（v2 标签）· §220（v2.5 重跑）· DECISIONS §2026-12-06-p1c-v2-probe-fail。

---

## §218 v2 动作归因标签契约：8 类、93.2% 覆盖、事件感知语料（2026-12-06）

**动机**：§217 的 P1b 失败后，复盘确认 v1 标签是“未来 2 秒事件”的事后代理，
不是当前动作；类型 presence 可学、精确 target/集合不可用。按用户逐条规则重做
**v2 动作/状态归因标签**，并定版为后续 P1c/P2/P3 的唯一标签契约。

**8 类规则（逐 tick，每类每 tick 最多一个目标，离玩家最近）**：

| 类型 | 触发 | 目标 |
|---|---|---|
| **PICKUP** | 从拾取拍回溯：A\* 距离非增（至少一次严格下降）、像素未停留、不早于道具出现拍；**不再限制距离 >1** | 道具当前格 |
| **DEFEND** | 敌人位于可直射基地/环墙的位置，或该位置 4 邻格；不在任何直射线上但距基地 ≤6 格也算；**冰冻期也保留** | **多候选**（任一命中即可）：直射威胁 = 敌人与基地/环墙之间的**所有可站立空位**；非直射 ≤6 = 敌人到最近基地格的分数中点候选；所有符合条件的威胁都纳入，去重后最多 64 |
| **NAVIGATE** | 后继 **74 拍（一个开火 cooldown 周期）**每拍都有像素位移且未开火 | 74 拍后的玩家格 |
| **FREEZE** | `freezeTimer > 0` 的所有 tick | 最近敌人（无敌人用玩家格） |
| **CARVE** | 砖/钢被玩家子弹破坏 → 归因到子弹出现拍所在的开火输入按住连续期；区间 = 按住起点 → 墙破拍；全拆墙按住期在下一发开火前继续算上一次 CARVE | 被破坏的墙格 |
| **SHOOT** | 像素停留 ≥60 拍、期间开火、至少一发非拆墙；首发之前的按住段若首发属 SHOOT 也补 SHOOT | **子弹命中敌人的格；未命中 = 弹道行进中离任意敌人最近的格；无敌人 = 弹道终点** |
| **HUNT** | 未拆墙（含打墙不破）的玩家炮弹；**不要求命中**；区间 = 移动开火前 74 拍 + 开火拍 → max(按住结束, 开火+74)；无弹按住期归到下一个 CARVE/SHOOT/HUNT | **同 SHOOT：命中敌人的格 / 弹道上离敌人最近的格 / 弹道终点** |
| **IDLE** | 不开火、无位移、无基地威胁（含空场无敌人/无道具） | 玩家当前格 |

**共存/优先级**：主输出是变长集合，不截断；一个 tick 每类最多一个目标。
显示顺序：**PICKUP > DEFEND > NAVIGATE > FREEZE > CARVE > SHOOT > HUNT > IDLE**。
SHOOT 与 HUNT 互斥；DEFEND 与 FREEZE 可共存；其余可共存。

**全量 89 局读数（x89，2026-12-06）**：

- 546,418 ticks；覆盖率 **93.1%**（无标签 37,690 = 6.9%）；决策网格 50,920/54,680（93.1%）。
- 逐 tick：PICKUP 26,215 / DEFEND 137,673 / NAVIGATE 42,055 / FREEZE 75,157 /
  CARVE 57,758 / SHOOT 152,523 / HUNT 256,301 / IDLE 17,830。
- 决策网格：PICKUP 2,609 / DEFEND 13,757 / NAVIGATE 4,201 / FREEZE 7,513 /
  CARVE 5,780 / SHOOT 15,246 / HUNT 25,617 / IDLE 1,819。
- 同 tick 标签数 0/1/2/3/4/5 = 37,690 / 286,024 / 190,734 / 29,874 / 2,082 / 14；
  4 槽只在 14 个 tick 截断。
- 剩余无标签：平静期移动 30,217（80.2%）、威胁区非直射 5,307、平静期开火 1,292、
  空场移动 874。威胁区细分：不在直射线 3,604、被砖挡 1,414、被钢挡 289；
  平静期开火细分：首发前 545、有 HUNT 炮弹但空标签 433、无弹且无下一发 176、
  静止≥60 不满足 SHOOT 138。

**关键口径/坑**：

- HUNT 占 46.9%、SHOOT 27.9%、DEFEND 25.2%、CARVE 10.6%；HUNT 不要求命中（敌人会动）。
- PICKUP 目标格已改为与 obs ch12 对齐的左上格（不再用 2×2 右下角）。
- 标签是**逐 tick**；旧 10 拍决策网格会丢掉大量 CARVE/HUNT/IDLE 单拍信息。
  训练语料用事件感知采样（决策网格 + 标签/候选集合变化边界 + 开火边沿 + ±2 上下文），
  x89 实测 **191,491 samples**（约 2.4GB），按局 shard。
- DEFEND 候选单独落盘：`defend_count[n] u1` + `defend_cell[n,64] u2`（pad 0xffff）；
  P1c 训练用多峰高斯（每个候选一个峰，取 max），评估时预测格命中任一候选即 hit、
  距离取到最近候选。x89 全部 137,673 个 DEFEND tick 都有候选，均值 7.7、最大 50。
  候选集合变化也进入采样签名，DEFEND 样本 75,653/191,491（39.5%），高于逐 tick 占比
  （25.2%），是事件采样对防守转折的加权，不是标签口径变化。
- SHOOT/HUNT 的目标改为**子弹视角**：命中 → 敌人格；未命中 → 弹道行进中离任意敌人
  最近的格；无敌人 → 弹道终点。旧“命中/靠近的敌人格，否则终点”把 44.7% HUNT 目标
  落到空射终点，且部分前窗目标是当前帧不可见的未来落点。
- v2.6–2.8 起 SHOOT/HUNT 标签 meta 带 `targetEnemyId`（命中=被命中敌人；未命中=最近
  时刻的敌人）和 `spawnTick`（目标子弹开火拍）；语料新增 `entities[n,17,16] f4` +
  `entity_mask[n,17] u1`、`shoot_hit[n]`、`shoot_slot[n]`（目标敌人槽 0..3）、
  `shoot_intercept[n,4] u2`（各槽解码格：命中=碰撞格，未命中=最近路径格）、
  `shoot_inflight[n]`、`shoot_spawn[n]`（1=当前 sample 是开火帧）。
  x89 中 SHOOT/HUNT 标签 144,051；hit 74,694 / 回退 69,357；开火帧样本 4,152
  （hit 2,142 / 回退 2,010），开火帧 slot 可锚 97.8%。
  开火帧真槽解码：hit 63.0% / 回退 41.0%（全体 52.4% 精确、67.6% ≤1 格）。
- 部分标签是回顾式（HUNT 前窗、CARVE 尾、NAV 前视 74 拍）；当前帧可预测性必须由
  P1c 探针验证，不能假设。
- 目标格为 26×26 格；A* 为 2×2 车身 BFS；DEFEND 的“可直射”用首个砖/钢/基地遮挡。

**产物**：`tools/nn/export-goal-labels-v2.ts`；`tools/nn/export-goal-corpus-v2.ts`；
`tmp/goal-labels-v2/{labels.ndjson,summary.json,summary.md,goal_type_v2.npy,...}`；
`tmp/goal-corpus-v2/`（x89，196,379 samples，~2.6GB，89 shards，`labelVersion=v2.8`）。

**下一步（P1c）**：语料已导出；跑标签可学性 + 动作有用性探针
（U-Net/GAP vs Flat Human Action BC）；两门都过才进 P2/P3，不烧 RL。

**相关**：§216（P1）· §217（P1b）· DECISIONS §2026-12-06-v2-action-labels · plan §5.2。

---

## §217 P1b 空间 heatmap + slot-specific type 头：AP 全过、槽位/集合仍崩，P1b 未过（2026-12-06）

**动机**：§216 的 P1 证明「类型 presence 有信号，但 629-way 平铺 target + canonical 共享头
把槽位压成 ATTACK」。P1b 按 plan §5.2 的下一步：target 改 **type-conditioned 26×26 空间
heatmap**（高斯软标签 + BCE），type 头改 **slot-specific**，全量 49k、5 折、同 seed 重跑；
仍不过则不烧 RL。

**口径**：`tmp/goal-labels/` 49,083 decisions；5 折按局 grouped / 按关分层；2 epochs、batch 256、
约 200K 参数；U-Net 与 GAP 两臂；heat 目标 sigma=0.8、pos_weight=5；unknown/invalid 只 mask。
指标：每类 AP（presence）、top1 type share、target hit@1（同 type 槽）、target 曼哈顿距离中位数、
≥2 目标集合 precision/recall、exact2（只报）。

**结果（5 折均值±std）**：

| 臂 | AP DEFEND | AP ATTACK | AP PICKUP | AP CARVE | AP NAV | top1 type | hit@1 | 距离中位 | set P/R | exact2 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| U-Net | 76.6±5.2 | 53.4±3.3 | 61.6±2.8 | 27.4±2.5 | 15.3±0.9 | **54.0±5.3%** | **16.5±2.5%** | **3.8±0.4** | **14.5/9.5%** | 0.16% |
| GAP | 77.0±5.0 | 53.0±3.7 | 60.7±4.4 | 27.4±2.4 | 14.5±0.7 | **52.6±1.6%** | **24.0±7.0%** | **4.4±0.8** | **19.8/13.3%** | 0.24% |

**预注册门**（stage-equal marginal +10pp；top1 < 最大边际+5pp = 37.3%；hit@1 ≥50%；
距离中位 ≤1；set P/R ≥50%；exact2 只报；常量 exact2 基线 4.31%）：

- **AP：两臂 4/4 pass**（DEFEND/ATTACK/PICKUP/CARVE；NAV 边际 4.96% 只报）。
  ⇒ 类型 presence 从 obs 高度可预测，P1 的 AP 结论在全量上复现且更强。
- **top1 type share：U-Net 54.0%、GAP 52.6% ⇒ 两臂 fail**。slot-specific 头把 P1 的 93–97%
  降到 ~53%，但 ATTACK 仍主导所有槽位，未达到「按边际分布」的 32% 左右。
- **target hit@1 / 距离：U-Net 16.5% / 3.8、GAP 24.0% / 4.4 ⇒ 两臂 fail**（门 50% / ≤1）。
- **集合：U-Net P/R 14.5/9.5%、GAP 19.8/13.3% ⇒ 两臂 fail**（门 50%）。
- **exact2：0.16%/0.24% vs 常量基线 4.31% ⇒ 仍远低于常量集合**。
- U-Net vs GAP：AP 基本持平；GAP 的 hit@1/set P/R 更好，U-Net 的距离中位更好；
  **再次没有「U-Net 定胜」证据**。

**事后饱和诊断（非预注册门；前 2 折、6 epochs、U-Net、同 seed）**：

| epoch | AP DEFEND | AP ATTACK | AP PICKUP | AP CARVE | top1 | hit@1 | 距离中位 | set P/R | exact2 |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 2 | 76.6 | 53.4 | 61.6 | 27.4 | 54.0% | 16.5% | 3.8 | 14.5/9.5% | 0.16% |
| 6 | **81.0** | **57.1** | **70.8** | **29.7** | **54.0%** | **37.9%** | **1.5** | **25.6/18.1%** | **0.64%** |

- target 定位仍在快速上升（fold0 hit@1 0.056→0.360、fold1 0.050→0.397；距离中位 10→1–2），
  **2 epochs 明显欠训练**，hit@1/距离门在更多 epoch 下可能接近。
- 但 **top1 在 2→6 epochs 完全不变（54.0%）**、set P/R 仍 <30%、exact2 仍低于常量基线
  ⇒ 瓶颈是**槽位/类型赋值与集合输出**，不是单纯训练预算；继续加 epoch 不会自动过门。

**P0 标签缺陷（本轮实测，下一语料必修）**：PICKUP 的 `goal_cell` 用 `cellOf(pu.x,pu.y,pu.w,pu.h)`
（TANK=32 ⇒ 2×2 footprint 的右下格），而 obs ch12 只标 `floor(pu.x/CELL)` 的左上格；
3,941 个 PICKUP 目标中 **84.5% 呈固定 (+1,+1) 偏移**（样本 label=(16,15) vs obs=(15,14)）。
ATTACK 的 entity 目标与 obs 敌通道 100% 对齐；CARVE 的砖格 100% 对齐；DEFEND/NAV 是未来玩家位置。
⇒ PICKUP 的 exact-cell 指标有系统误差，下一轮标签需统一角点约定（或改 obs 标满 2×2，后者动 schema）。

**判决**：**P1b 未过**（预注册 2-epoch 口径）。类型 presence 可学；空间目标可学且随训练上升；
但槽位坍缩、集合 P/R 与 exact2 仍不可用。**P2 继续暂停，不烧 RL。**
不据此否决 goal-set 假设（P1 DoD）；也不把 6-epoch 诊断当成过门（它只说明欠训练 + 结构瓶颈）。

**下一步（需新 prereg，P1c 候选）**：
1. 修 PICKUP 角点约定并重导标签（新语料/新 `--out`，按 §15.5）。
2. 槽位/集合：per-slot 类型先验/校准（当前 class weight 是全局的，高槽 NONE 99.5% 却大量误报）
   + **Hungarian/set-prediction 只做消融**（A3 主路径不变）。
3. 目标指标拆分「静态/实体目标」与「未来位置目标（DEFEND/NAV/CARVE）」，避免用一个
   exact-cell 门混合两种可预测性；新门在重跑前预注册，不事后放宽。

**产物**：`tmp/p1b/{report,gate}.json`、`tmp/p1b-gap/{report,gate}.json`、
`tmp/p1b-sat/report.json`、`nn-training/probes/p1b_goal_head.py`、`nn-training/probes/p1b_gate.py`。

**相关**：§216（P1）· DECISIONS §2026-12-06-p1-goal-head-fail / §2026-12-06-p1b-heatmap-goal-head-fail ·
`plan/spatial-goal-set-policy.plan.md` §5.2。

---

## §216 P1 goal-set 可预测性探针：AP 过、槽位坍缩、exact2≈0，P1 未过（2026-12-06）

**动机**：P0 已证明 x80 人类轨迹可用 4-slot 多目标描述；P1 要回答「obs 里能不能学出
goal-set」，而不是直接烧 RL。按 plan §5.2：canonical 逐槽 CE、type 7 + target 629、
unknown mask、5 折按局/按关、GAP vs U-Net、train/holdout 拟合差。

**口径**：`tmp/goal-labels/`（49,083 decisions）做 **stride=3 的 quick probe**
（16,361 decisions；CPU 算力限制；5 折平衡 grouped CV；3 epochs；batch 256；约 200K 参数）。
完整 49k 全量 P1 尚未跑，结论以 quick probe 为准，不把 AP 当最终数。

**结果（5 折均值±std）**：

| 臂 | AP DEFEND | AP ATTACK | AP PICKUP | AP CARVE | AP NAV | top1 type | target acc | exact2 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| U-Net | 40.9±2.7 | 48.7±1.0 | 23.6±6.9 | 18.3±9.2 | 10.8±3.8 | **93.1%** | 33.0% | **0.04%** |
| GAP | 34.4±7.4 | 48.4±1.3 | 23.8±10.1 | 25.5±13.3 | 8.0±1.9 | **97.0%** | 33.3% | **0.19%** |

门（stage-equal marginal +10pp；top1 < 最大边际+5pp；exact2 ≥ 常量基线+10pp）：

- AP：U-Net 3/5 pass（CARVE 18.3 vs 18.48 差 0.2pp fail）；GAP 4/5 pass；NAV report-only。
- **top1 type share：U-Net 93.1%、GAP 97.0%，门 37.3% ⇒ 双臂 fail（严重坍缩）。**
- **exact2：U-Net 0.04%、GAP 0.19%；常量基线 4.31%，门 14.31% ⇒ 双臂 fail。**
- 拟合差（fold0）：U-Net target −4.1pp、GAP target −3.2pp；无强过拟合。
- U-Net vs GAP：DEFEND/ATTACK U-Net 略好，CARVE GAP 明显好；**没有“U-Net 定胜”证据**。

**判决**：**P1 未过**。类型 presence 有可预测信号（AP 多数过），但槽位分配/优先级坍缩，
629-way 平铺 target + canonical 槽序在 200K/16k quick probe 下学不出可用的 goal-set；
不能进入 P2。

**下一步（P1b，未开工）**：

1. target 改 **type-conditioned 26×26 空间 heatmap**（替代 629-way 平铺 CE）；exact2 改为
   set precision/recall + 目标距离，不再用单点 exact 作为唯一门。
2. type 头加 **slot-specific prior / set-prediction 消融**；若 canonical 仍坍缩，重新评估
   A3「不用 Hungarian」的约束（只做消融，不改主路径）。
3. 全量 49k、5 折、同 seed 重跑 P1b；仍不过则不烧 RL。

**产物**：`tmp/p1/report.json`、`tmp/p1/gate.json`、`nn-training/probes/p1_goal_head.py`、
`nn-training/probes/p1_gate.py`。

---

## §215 P-E 真 BREAK 槽：零训练双门「分歧过、价值负」，停线且 90%→85%（2026-12-03）

**动机**：P′-2a2（`pathMode=break` 唯一 LCB>0，+5.2pp / LCB +3.14，仅 9% 窗口选中）、
§204（delegate 让 6 迷宫关 45→63.3%）、§206（2033 开局被封）三条独立证据都不靠首分歧归因。
HUNT 纯委托后 `pathMode` 恒 direct，break 不可执行——把「与 HUNT_direct 逐字节等价的 HUNT_break」
原地改成真 `BREAK(INTERCEPT_BASE, break, 显式敌目标)`，形状不变（`OPTION_DIM=6`，掩码 `[1,1,1,1,1,0]`），
God 默认参数不动（`tmp/pe-prereg.v1.json` + `v2-amendment.json`）。

**实现**：`src/ai/intent/options.ts`（槽 1 id=BREAK、有敌即显式敌目标、L0 禁 anchor 拆墙）、
`src/nn/hier-option-executor.ts`（`optionDelegate` 对槽 1 例外，避免又被降回 direct）、
`nn-training/worker/train/option_probe.py`（槽 id）、`nn-training/curricula/hier-option-break.jsonc`
（独立 out/traj/backup，未启动）。

**审计**（冻结 `def it408 + defense`、700 局 / 117,117 窗口、`--horizon 120 --replan-ticks 30`、
`tmp/pe-audit/report.json`）：

| 门 | 读数 | 判定 |
|---|---|---|
| G1 命令分歧 | BREAK 最小成对分歧 **71.1%**（对 HUNT 100%），前 30 拍行为 53.3% | **过**（≥10%） |
| G2 条件价值 | BREAK 选中 78,262 窗口，`CV = −0.427 [−0.473, −0.381]` | **失败**（CI 远低于 0） |

- 补充（`tmp/pe-audit-detail.txt`）：BREAK 选中窗口的逐窗口 argmax 是 HUNT 占 **79%**、
  BREAK 自己仅 **16.5%**；BREAK 均分 1.721 略高于 HUNT 1.448，但 HUNT 在多数窗口小幅领先，
  BREAK 的少数大胜抵不过。n 充足，不是功效问题。
- 冻结权重在新语义下 700 局胜率 **72.0%**（旧 75.43%）；权重未按新语义训练，
  只作「不是白捡收益」的旁证，不做公平 head-to-head。
- **判决**：按预注册 G1/G2 任一失败 ⇒ **不开训、P-E 停线、90% 正式降级为 85%**。
  不换 seed 重跑同一门、不在 BREAK 上磨第二个旋钮、不起 `hier-option-break` 课程。
  首分歧归因（P-D.1/2/3）仍按用户裁定退场，本报告未使用其任何证据。
- 校验：`bun run check` 3051 pass / 12 skip / 0 fail；相关 Python 测试 8 pass；course_lint 0 error。
  全量 Python 门禁首轮 ty 报 `remote/offline_eval.py:141 int(object)`（P-A 遗留，已最小收窄修复）；
  复轮 3 failed 均为工作树 P-A 预算基线未抬 / 一条 flaky，非 P-E 引入，未改别人的测试。
  报告：`reports/pe-carve-20261203.md`。

## §214 守家两轴结账：**瞬时路由全阴、预测式窗口全阴**；唯一的正面发现是「压力分层」交互（两池合并 DiD +7.81，z 3.03），但它在线门控后只剩 +4.70、净效应仍 ≈0（2026-12-03）

**动机**：§201（槽实现四层全负，−11.86~−33.71pp）、§202（白名单守家 +0.00~+2.14pp 全不显著）
已经把「守家**动作语义**」与「守家**实现**」判完，剩下两个假设没测：
① **A：路由条件**——`targetMode` 是全局常量，若受压时才打威胁者（逐 replan 路由），能否吃到
「nearest ∪ defense 逐局并集 = 84.14%（+8.71pp / 61 局）」里的那部分？
② **B：时机**——`isBaseUnderThreat` 是**事后**判据（敌人已经冲到 `dE − dP ≤ margin`），提前到
`dE − dP ≤ lead`（lead 4/6/8 格）能否把「该守」的窗口变成「来得及守」？
两轴都是零训练刀，各 700 局同池（`--games 700 --seed0 2000000001`，`seed = seed0 + g//35`）。

### 一、A：瞬时路由条件（四臂，基准 = nearest 507）

| 臂 | 规则 | 胜 | vs nearest | SE | LCB95 | b/c | p | vs defense 528 |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `nearest` | always（复现 §200 基线） | 507 | — | — | — | — | — | −3.00 |
| `dIffThreatened` | 受压才 `defense`，否则 `nearest` | **518** | +1.57 | 1.48 | −1.32 | 48/59 | 0.334 | −1.43 |
| `nIffThreatened` | 反向对照（非受压才 `defense`） | 521 | +2.00 | 1.24 | −0.44 | 31/45 | 0.135 | −1.00 |
| `dIffRing` | 敌已进环才 `defense`（更窄） | 511 | +0.57 | 1.25 | −1.87 | 36/40 | 0.731 | −2.43 |

**判决 A：证伪。** 门（§9.10 P′-6.0）是「任一 ≥ 基线 +4pp 且 LCB95 > 0」；四臂全部 ≤ +2.00pp。
**反向对照（`nIffThreatened` +2.00）不比正向（`dIffThreatened` +1.57）差** ⇒ 这两臂测到的不是
「条件选对了」，是同一个 ±2pp 的噪声地板（对 defense 528 全部为负，p 0.13~0.56）。
注：`targetMode` 的真实作用面本来就只有 ≈7% 窗口（IB 的 `targetId` 仅 `threatened` 时有、HOLD 锚点朝向、
HUNT 纯委托不读它），这个量级与「+8.71pp 并集 oracle」不匹配——并集 oracle 证的是**行为都在手上**，
不证**选择器可学**（§2.7 同结论，这是第二次独立确认）。

### 二、B：预测式回防窗口（五臂，基准 = defense 528）

| 臂 | 条件 | 胜 | Δpp | SE | LCB95 | b/c | p | 触发窗口占比 |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `thr` | `threatened`（复现 §202） | 515 | −1.86 | 1.80 | −5.39 | 86/73 | 0.341 | ≈29%（见坑三） |
| `race4` | `dE − dP ≤ 4` | 523 | −0.71 | 1.77 | −4.18 | 79/74 | 0.747 | 32.6% |
| `race6` | `≤ 6` | **526** | −0.29 | 1.78 | −3.78 | 79/77 | 0.936 | 35.1% |
| `race8` | `≤ 8` | 523 | −0.71 | 1.77 | −4.18 | 79/74 | 0.747 | 36.0% |
| `rothr4` | `race@4 ∪ threatened` | 523 | −0.71 | 1.74 | −4.13 | 77/72 | 0.743 | 33.4% |

**判决 B：证伪（全局口径）。** 门是「+3pp 且 LCB > 0」；五臂 −0.29 ~ −1.86pp，最好的一臂 p = 0.94。
注：本表 `thr` 515 与 §202 的 522 不同源——§202 的基线是 **HUNT 纯委托 507**，本表基线是
**defense 528**；在各自基准上分别是 +2.14 / −1.86，都是噪声。`thr` 的首轮读数混了改码前后的子进程，
用当前码重跑得 **515（逐位相同）** ⇒ 混码无行为影响（新增的 `baseRaceGap()` 是纯读）。

**「动作没生效」不是解释**——本刀专门查了这个：

- 触发窗口占比 **32.6~36.0%**（`optionTelemetry.forceIntentWindows / replans`），不是「很少触发」。
- 与基线**逐局全等（ticks/kills/伤/score/开火全同）的局只有 17.6~18.0%** ⇒ **82% 的局轨迹被真正改写**。
- 可结果三件套全在噪声内：杀/局 17.63~17.66 vs 17.64、承伤/局 367~370 vs 369、中弹/局 1.08~1.10 vs 1.11。
- 即：**干预很强、结果不动**——这与 §201/§202 合起来把「守家」这条轴的全局增益钉在 0 附近。

### 三、唯一的正面发现：效应按「本局受压占比」**翻符号**（处理前分层）

分层量 = **基线自己**的 `threatened / replans`（整局累计，与任何干预臂无关 ⇒ 处理前变量），
切点 0.30：

| 臂（池 A，base 528） | 低压力局 n=392（base 86.2%） | 高压力局 n=308（base 61.7%） | DiD | z |
|---|---:|---:|---:|---:|
| `race4` | −5.36 (SE 1.84, p .005) | +5.19 (SE 3.23) | **+10.55** (LCB +3.26) | +2.84 |
| `race6` | −4.85 (SE 1.88, p .014) | +5.52 (SE 3.25) | **+10.37** (LCB +3.02) | +2.76 |
| `race8` | −5.10 (SE 1.82, p .008) | +4.87 (SE 3.25) | **+9.97** (LCB +2.67) | +2.68 |
| `rothr4` | −5.61 (SE 1.85, p .004) | +5.52 (SE 3.15) | **+11.13** (LCB +3.97) | +3.05 |
| `nearest`（对照，非强制） | −7.14 (SE 1.98) | +2.27 (SE 2.92) | +9.42 | +2.67 |

- **不是关卡效应**：关级（n=35）`压力% ↔ Δpp` 的 Pearson 只有 **r = +0.24~+0.32**（置换 p 0.066~0.168）。
- **不是切点挑出来的**：DiD 在切点 0.25/0.30/0.35/0.40 上是 +9.2~+12.7pp（z 2.4~3.3）；只有 0.20 掉到
  +4.8~+6.1（z 1.6~2.0，因为「高」层混进了中压局）。0.30 不是最优点，只是被选作主读数。
- **`nearest` 同向 ⇒ 这不是 INTERCEPT 语义特有**：任何「更守家」的偏离，在低压力局都亏、高压力局才赚。
  这解释了为什么 §201/§202/本刀的全局读数全是 0：**两半互抵**。

**独立池复现（`--seed0 2000001001`，base 506）**：`race6` 低 −0.83（SE 1.94, n=360）/ 高 +4.71（SE 2.96, n=340），
DiD **+5.54**（z 1.56）。**同号、量减半**。两池逆方差合并：

| 口径 | 池 A | 池 B | 合并 DiD | SE | LCB95 | z |
|---|---:|---:|---:|---:|---:|---:|
| 未门控 `race6` | +10.37 | +5.54 | **+7.81** | 2.57 | +2.77 | +3.03 |
| 压力门控 `g30w40` | +4.82 | +4.59 | **+4.70** | 2.17 | +0.44 | +2.16 |

### 四、把它做成在线策略（P′-6.3）：门**选得准**，净效应还是 ≈0

分层量若能用，必须在线可观测 ⇒ 用**局内累计** `pressure = threatened窗口 / replan窗口`（含本窗口，
纯在线、无未来信息），加 `--pressure-gate`（`pressure ≥ gate`）与 `--pressure-warmup`（局首几窗该量恒 0/1，
无统计意义）。四档（池 A，base 528）：

| 臂 | gate | warmup | 胜 | Δpp | 低压力触发 | 高压力触发 | 低层 Δ | 高层 Δ | DiD (z) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `g30r6` | 0.30 | 0 | **532** | +0.57 | 5.4% | 41.0% | — | — | — |
| `g25r6w40` | 0.25 | 40 | 518 | −1.43 | 7.2% | 38.7% | −3.32 | +0.97 | +4.29 (1.25) |
| `g30r6w40` | 0.30 | 40 | 525 | −0.43 | **4.2%** | **36.2%** | −2.55 | +2.27 | +4.82 (1.49) |
| `g40r6w40` | 0.40 | 40 | 524 | −0.57 | 1.3% | 27.9% | −0.77 | −0.32 | +0.44 (0.17) |
| `g50r6w40` | 0.50 | 40 | 531 | +0.43 | 0.1% | 16.4% | −0.26 | +1.30 | +1.55 (0.79) |

**门本身是好的**：`g30` 在低压力局只触发 4.2%、高压力局 36.2%（**8.6 倍集中度**），低层的伤害确实被削掉
（−4.85 → −2.55，两池 −4.85/−0.83 → −2.55/−1.94）。**但高层收益同步缩水**（+5.52 → +2.27）⇒ 净 +0.4pp。
四档没有单调趋势（518/525/524/531），说明**剩下的不是门刻度问题，是收益上限问题**。

**算术上就封顶了**：高层只占 44%（308/700），要给净 +3pp 就得在高层拿 **+6.8pp**；实测高层最好 +5.5pp 且
SE 3.2（置信区间含 0）。⇒ **守家轴在当前执行器上的可用净增益 ≈ +1pp 量级**，与 §200「86% 的基地被拆不是
『该守不守』，是整局清场效率不够」完全一致。

**评价性说明（不写进判据）**：交互是真的（两池同号 + 五档切点 + 四臂），但它是一个**按整局类型分组**的
异质效应；能把它变成收益的前提是「开局就知道这局会成为高压局」，而在线累计量要到中局才分辨出来。
这不是「学的方向错了」，是**这局信息在前 40 窗口不存在**。

### 五、坑（都踩了，写下来）

1. **改动落地时子进程已在跑**：首轮 `base` 用的是**改码前**的进程（telemetry 里没有新字段），
   `thr` 是 129/700 局新码 + 571 局旧码。**判据**：`optionTelemetry` 里有没有 `forceIntentWindows`。
   做法：改完 `src/**` 必须重跑基线；本次重跑 `base2` = **528（与首轮逐位相同）**、`thr2` = **515**，
   才敢说「新增 `baseRaceGap()` 在缺省路径零扰动」。
2. **`--pressure-gate/--pressure-warmup` 只在本层解析 = 静默跑缺省**：四臂读数**逐位相同（全 532）**才发现
   ——参数要一路追到子进程：`eval-course-ckpt.ts`（spec）→ `spec.json` → `nn-training/worker/eval_local.py:eval_argv`
   （`--pressure-gate`）→ `export-eval-game.ts`。**症状是「不同处理给同一读数」**，不是报错。
   同 §0.3 记的 `only supports --alpha 0.5` 那次的姊妹坑。
3. **`rows.jsonl:stuckTicks` 是 max streak、不是累计**（`export-eval-game.ts:2506` 旧名）；静止率必须用
   `idleTicks`。§212 的「20.7%」是 trace 口径，本文件 §213 已改口径。
4. 逐局全等判据用 `(ticks, kills, playerDamageTaken, score, playerShots)` 五元组，不要只看胜/负
   （胜率相同可以是完全不同的 700 局）。

**产物**：`tmp/arms-report.py`（多臂配对：SE(Δ)=√(b+c−(b−c)²/n)/n + McNemar + telemetry 触发率）、
`tmp/p6-b/{base,thr,race4,race6,race8,rothr4,base2,thr2}/`、`tmp/p6-a/{nearest,dIffThreatened,nIffThreatened,dIffRing}/`、
`tmp/p6-c/{g30r6,g25r6w40,g30r6w40,g40r6w40,g50r6w40}/`、`tmp/p6-d/{base4,race6b,g30b}/`（独立池）。
代码：`OptionTargetModeRule`（`src/ai/intent/options.ts`）、`HierOptionExecutor.resolveTargetMode/baseRaceGap`
+ `ForceSlotContext.pressure/pressureWindows`、`--force-intent-when race-gated@<lead>` + `--pressure-gate`
+ `--pressure-warmup`、`TARGET_MODE_RULE` env、`tests/force-intent-when.test.ts`（6 条条件语义）。

**下一步（不再查守家）**：守家轴三次独立实验（§201 实现层、§202 语义层、本刀 时机+路由层）全部 ≤ 噪声，
且交互分析给出了**上界 ≈ +1pp** ⇒ 该轴结账。杠杆回到「清场效率」：`kills/千拍`（NN 7576 局均 vs 人类 4975
拍均；出怪上限 3.10、God 3.29 的对比见 §200）与 §213 的「静止被打碎但没消失」。若要动，动**训练侧**
（奖励塑形 / 观测 / 架构），不动任务侧。

---

## §213 去抖 N=2 的 700 局正式读数：静止率**确实降了**（294‰→239‰），但 34/35 关同步掉胜率（2026-12-03）

**动机**：§212 里去抖 N=2 只有 60 局面板读数（卡住 21.1%→11.4%）+ 无插桩的 700 局胜率
（160/700）。用户要「看能不能把卡住率降下来」，故补成 **700 局全量 + `STUCK_TRACE` 同跑**，
一次给出「静止率 / 构成 / 承伤 / 击杀 / 胜率」四联读数。

**口径先钉死（§212 的两处数字要分开读）**

| 字段 | 语义 | baseline | hyst N=2 |
|---|---|---:|---:|
| `rows.jsonl:idleTicks` | **真累计**「活着且 `moving=false`」拍 | **1091091** | **889732** |
| trace `Σmax(runLen,10)` | **仅 ≥10 拍**的静止段覆盖 | 786319（72.1%） | 434564（48.8%） |
| 二者之差 | **<10 拍的短停滞** | 304772（27.9%） | **455168（51.2%）** |

⇒ §212 写的「20.7%」是**≥10 拍静止段覆盖率**，不是总静止率；**总静止率是 28.8%**。
（`rows.jsonl:stuckTicks` 是 **max streak**，不是累计 —— `export-eval-game.ts:2506` 的旧名陷阱，勿用。）

### 1. 配对读数（700 局同 seed0=2000000001，defense）

| 量 | Δ（hyst − base） | SE | LCB95 | 判决 |
|---|---:|---:|---:|---|
| **静止率 / 千拍** | **−54.89‰** | 3.07 | −59.94 | **降了，显著**（28.8%→23.9%，相对 −18.7%） |
| ≥10 拍静止段 / 局 | **−40.2 段** | 1.3 | — | 69.0→28.8，**−58%** |
| 承伤 / 局 | **+107.9** | 11.4 | +89.2 | 368→476（**+29%**） |
| 中弹 / 局 | **+0.45** | 0.05 | +0.37 | 1.11→1.55（**+40%**） |
| 击杀 / 局 | **−6.86** | 0.29 | −7.34 | 17.6→10.8（**−39%**） |
| 局时长 / 拍 | −88.3 | 110.0 | −269.3 | 没测到 |
| **胜率** | **−52.57pp** | — | — | 528→**160**（b/c **395/27**） |

（承伤/杀列为 700 局全量；§212 表里的 422/547、18.1/12.6 是 60 局面板读数，方向一致、量级差 20%，
原因此面板的 `playerDamageTaken` 按累计 HP 记、面板不同起点不同，**跨面板不可相减**。）

### 2. 「降下来了」是真的，但它和「输定了」是同一件事

- **单关看，34/35 关的静止率下降都伴随胜率下降**，只有 2033 反过来（静止 −53.8‰、胜率 **+5pp**，
  唯一正关，且它基线本来就只有 5%）。
- 关级拟合：**静止率每降 10‰ ⇒ 胜率 −1.4pp**。本次降 54.9‰ 只解释 −7.7pp，
  **其余 −45pp 不是「站得少」造成的** —— 去抖是**改变了方向**（hold 旧方向 ⇒ 朝错方向开），
  不是「变勤快」。证据是承伤 +29%、中弹 +40%、击杀 −39% 三者同时恶化：
  站住时它在掩体后/贴墙，被推着走时它在开阔车道里。
- 局级相关 r(Δ静止率, hyst 赢) = **+0.20**（噪声大：几乎所有局都输，方差被压平），
  关级 r(Δ静止‰, Δ胜率) = **+0.21**。**符号一致，幅度弱** ⇒ 静止率不是胜率的主控变量。

### 3. 判决（三刀一致，不再开第四刀）

| 臂 | 静止率 | 胜/700 | Δpp |
|---|---:|---:|---:|
| 基线 | 293.7‰ | 528 | — |
| 转向纪律（§212） | 未测（≥10 拍覆盖率 21.1%→12.1%） | 455 | −10.43 |
| **去抖 N=2** | **238.8‰** | **160** | **−52.57** |
| 去抖 N=3 | 未测 | 119 | −58.43 |

**「卡住率」是一个可优化但无意义的指标**：它和胜率的关系在 34 个关卡里全是**反向**的。
任何以「降低静止率」为目标的门禁/奖励塑形都会得到这一族读数。**执行器侧到此封顶**，
下一步唯一有意义的变量是**站位质量（到掩体/墙的距离分布）**，不是「动不动」。

**产物**：`tmp/hyst2-700/`（rows + 700 局 trace）、`tmp/hyst2-700.log`；
脚本 `tmp/cmp-hyst2-700.py`、`tmp/cmp-hyst2-rate.py`、`tmp/cmp-hyst2-corr.py`。
开关 `TURN_HYSTERESIS=2`（仍只有 env，未进训练链）。

---

## §212 卡住那一刻它在看什么：**80% 是「转向被冷却回退」**，两臂修补全负 ⇒ 站住是有用的（2026-12-03）

**问题**（承接 §211）：策略每局都有大量「连续零位移」段。要查的不是「它不动」，而是
**那一刻请求了什么、被谁按住**。新增旁路插桩 `STUCK_TRACE=1`（按局落
`stuck-<stage>-<seed>.jsonl`，默认关、**逐局 ticks/kills 与不开时 0 局不同**，已验证）。

**判据先自证**：`moving` 在 option 线需确认不是谎报 —— 每条记录带 `runDx/runDy`，
48309 条全是 `0/0` ⇒ 真零位移（不是 `moving` 语义错）。

### 1. 两个 agent 的「停」不是一个东西

| | 卡住拍 / 总拍 | 段/局 | 段长中位 | 主动 hold（`_moveDir=null`） | 冷却回退 |
|---|---:|---:|---:|---:|---:|
| **option**（700 局） | **20.7%**（786319/3789701） | **69.0** | **11** | 835 段（20.2%） | **3301 段（79.8%）** |
| **god**（700 局） | **10.8%**（410179/3806786） | 15.6 | **26** | **863 段（100%）** | **0 段** |

（段分类取 60 局同 seed 面板明细：option 4136 段 / god 863 段；拍加权的 A/B 是 48.7% / 51.3%。）

- **教师一次冷却回退都没有**；它的停 **100% 是主动 hold**（`_moveDir=null` 是 candidate 的
  合法「停住开火」值，14 处 candidate 显式用它，不是空动作 bug）。
- 策略的停 **80% 是「想转但被转向冷却回退」**：`turnCooldownMs=200ms = 12 拍`，
  这些段的 `sinceTurnMs` 中位 **167ms**，3110/3301 落在 **160–179ms**（差 2 拍被拒）。

### 2. 逐拍实证（45 拍环形缓冲，stage 2000 seed …001 tick 366）

```
365  dir=up    req=up    mv=1  y=190.6  sinceTurn=1800ms   ← 正常上行
366  dir=left  req=left  mv=1  x=46.9   sinceTurn=0ms      ← 转 left，被接受，走 1 拍
367  dir=left  req=up    mv=0  x=46.9   sinceTurn=17ms     ← 立刻又请求 up ⇒ 冷却回退 ⇒ 站住
368…377                                          mv=0        ← 连续站 11 拍，直到冷却到期
```

**一个 1 拍的转向毛刺，被 12 拍转向冷却放大成 11 拍静止。** 这就是 §211 里「策略会卡」的真身。

### 3. 两臂修补都判负（而且方向相反地证明「停」有用）

| 臂 | 改法 | 胜/700 | Δ | b/c | 卡住拍 | 段/局 | 承伤/局 | 杀/局 |
|---|---|---:|---:|---|---:|---:|---:|---:|
| 基线 | — | 528 | — | — | 21.1% | 68.9 | 422 | 18.1 |
| **转向纪律** | 冷却期内改沿旧轴前进 | **455** | **−10.43pp**（SE 2.27，LCB −14.16） | 166/93 | 12.1% | 22.4 | — | — |
| **转向去抖 N=2** | 新方向需连续 2 拍才生效 | **160** | **−52.57pp** | — | 11.4% | 34.1 | **547** | **12.6** |
| 转向去抖 N=3 | 连续 3 拍 | 119 | −58.43pp | — | — | — | — | — |

（承伤/杀列为 60 局同面板读数，基线 422 / 18.1。）

- **两臂都成功消掉了站住**（B 类段 3301→406 / →1170），但**越成功越输**。
- 去抖臂最关键：站住少了 10pp，**承伤 +30%、击杀 −30%** ⇒ 那些「站住」不是浪费，
  它在**减少暴露**。这条策略的「移动」质量本身就差，让它多走只会更快送掉。
- 闪避是 reflex 层的转向请求，去抖会把它延后 1 拍 —— 这在子弹速度下就是致命伤。

### 4. 判决：执行器侧封顶，杠杆在训练侧

1. **转向冷却属任务规则**（人类/教师/策略共用 `rules.turnCooldownMs`），不动它。
2. **转向请求本身是必需的**（对齐、闪避、转弯），无法从执行器「少转」。
3. **停住有保护作用**，用前进填坑是拿命换拍数（−10.43pp）。
4. ⇒ 「卡住」是**移动/站位质量弱的症状**，不是可补的漏洞。可动的只剩训练侧：
   奖励里对「冷却回退窗口」记账（转向毛刺罚），或直接抬移动质量（这是 §203「我们已是
   God 的镜像」那条坡的同一处）。

**对 §211 的更正**：§211 用「ticks 被改动的局数」当代理，写成「NN 会卡、教师不会」——
**不准确**。按同一判据直接量：教师也停 10.8%（更多、更长），只是**全部是主动 hold**，
而策略的停 80% 是被冷却回退的转向毛刺。差异在**成因**，不在「会不会停」。

**产物**：`tmp/stuck-700/`（策略 700 局）、`tmp/stuck-god/`（教师 700 局）、`tmp/stuck-s4/`（明细）、
`tmp/stuck-ring/`（逐拍环）、`tmp/e1-gap/td-700/`、`tmp/e1-gap/hyst2|hyst3/`；
脚本 `tmp/analyze-stuck-212.py`；开关 `STUCK_TRACE=1 STUCK_RING=1 TURN_DISCIPLINE=1 TURN_HYSTERESIS=N`。

---

## §211 给**教师**也套同一个 opening：God **不涨反跌**（−0.29pp）——**卡住是 NN 的病灶，不是关卡的**（2026-12-03）

**动机**：§210 的 A10 给策略拿 +0.86pp。要判断它是「抬高全体地板」还是「专治 NN 卡住」，
最干净的办法就是把同一个 controller 套到 God-AI 上（`openingWanted` 放开 `policy === 'god'`）。

> ⚠ **本节标题里的「卡住是 NN 的病灶」已被 §212 更正**：那是用「ticks 被改动的局数」
> 当代理得出的。按同一判据直接量（§212），教师也停 10.8%（比策略停得更多更长），
> 只是**全部是主动 hold**；策略的停 80% 是被转向冷却回退的转向毛刺。差异在成因，不在会不会停。

**700 局（defense 面板同 seed0=2000000001；God 不需要权重）**

| 臂 | 胜/700 | 率 | Δ vs god | SE | LCB95 | b/c | p |
|---|---:|---:|---:|---:|---:|---|---:|
| god（基线） | 553 | 79.00% | — | — | — | — | — |
| god + 全接管 | 544 | 77.71% | **−1.29** | 1.33 | −3.48 | 48/39 | 0.391 |
| **god + A10** | **551** | **78.71%** | **−0.29** | 0.20 | −0.62 | **2/0** | 0.500 |
| option 基线 | 528 | 75.43% | — | — | — | — | — |
| option + A10 | 534 | 76.29% | +0.86 | 0.86 | −0.55 | 15/21 | 0.405 |

**判决一（opening 不是通用补丁）**：两臂对 God 都**不为正**。全接管 −1.29pp（48 输 / 39 赢，
仍然是「此消彼长」的同一形状），A10 **只翻转 2 局且两局都变差** ⇒ 「opening 能给任何人加分」被否。

**判决二（★ 这才是关键读数）：A10 触发局数，策略 115 / God 16**

| | 触发局（ticks 被改） | 基线在这些局的胜率 | 全体胜率 | A10 后 |
|---|---:|---:|---:|---:|
| **option** | **115/700** | 62.6%（72/115） | 75.4% | 67.8%（78/115） |
| **god** | **16/700** | **100%（16/16）** | 79.0% | 87.5%（14/16） |

- **NN 的「连续 10 拍零位移」是病灶**：卡住局的胜率比全体低 **12.8pp**（62.6 vs 75.4）。
- **God 的「卡住」是无害停顿**：16 局全是本来就能赢的局（100%），接管反而弄坏 2 局。
- 同一判据（零位移拍数、不看关卡 id）在两种策略上表现相反 ⇒ **判据本身没有偏置**，它测到的是
  两种策略**行为质量的真实差异**：NN 会卡，教师不会。

**判决三（机制仍有效，只是代价盖过收益）**：按关看拆墙确实打对了地方 ——
2033 Battlement：god 5→**8**（全接管）、option 1→**6**（A10）；2003 16→18；2029 18→19。
但同一批臂在 2014（19→16）、2021（18→13）、2028（19→16）掉得更多 ⇒ 与 §208 的「纯占用开局」
结论一致：**通路问题是真的，用「交出方向盘」去换是亏的**。

**结论与下一步**：别再花力气调 opening 的开关与阈值（§207–§210 四刀已把这条线量到天花板 1–2pp）。
真正的问题变成一句可测量的行为问题：**NN 在 115/700 局里会连续 10 拍不动，教师只有 16 局** ——
该查的是「卡住那一刻它在看什么/想选什么」（决策 trace + 候选链），而不是继续加重接管。

**产物**：`tmp/e1-gap/god-op-all/`、`tmp/e1-gap/god-op-stuck10/`（各 700 行）；
脚本 `tmp/god-opening-a10.py`；开关 `--policy god --opening-connect [--opening-move-only --opening-stuck N]`。

---

## §210 opening 方案 A（按需接管）：76.29%，**2014 完全恢复、2004 反超基线**（2026-12-03）

**改动**：`--opening-stuck <N>` —— controller 只在「玩家连续 N 拍零位移」时才借动作，
其余时间 `OpeningOverride.active()` 恒 false ⇒ 对本来能打的关**零接触**。

```ts
const ai = new OpeningOverride(baseAi, scripted, () => {
  if (openingCtrl === null || openingDone) return false
  if (openingStuckTicks > 0 && openingStuckStreak < openingStuckTicks) return false
  return true
}, openingMoveOnly)
// sim.tick() 之后（活且非出生保护）：moving ? 0 : streak+1
```

**700 局（defense 口径，同一面板 `seed0=2000000001`）**

| 臂 | 胜/700 | 率 | Δ | SE | LCB95 | b/c | p |
|---|---:|---:|---:|---:|---:|---|---:|
| 基线（无 opening） | 528 | 75.43% | — | — | — | — | — |
| 全接管 | 528 | 75.43% | +0.00 | 1.26 | −2.08 | 39/39 | 1.000 |
| C（只接管移动） | 531 | 75.86% | +0.43 | 1.29 | −1.69 | 39/42 | 0.824 |
| **A（stuck=10）** | **534** | **76.29%** | **+0.86** | **0.86** | **−0.55** | **15/21** | 0.405 |
| A（stuck=30） | 526 | 75.14% | −0.29 | 0.29 | −0.76 | 3/1 | 0.625 |

**b/c 才是这条线的关键读数**：前几档是 39/39、39/42（大面积翻转 ⇒ 随机的此消彼长），
`stuck=10` 只有 **15/21**（只改少数局）⇒ 「按需」在设计上成立了，SE 也从 1.26 掉到 0.86。

**2014 Citadel：C 的 −4 被 A 完全修回**

| 臂 | 基线 | 全接管 | C | **A10** |
|---|---:|---:|---:|---:|
| 2014 | 17 | 17 | **13** | **17** |

C 掉的 4 局（seed 003/008/015/017/018/019）全是 `W20 → L(17/19/19/7/17/14 杀)`——开火不被接管后
拆墙期间「差一只没打完」。这些局在 A 下**根本不触发接管**（它们本来不卡）⇒ 全恢复 W20。

**2004 Maze：A 反超基线一局**

| 臂 | 基线 | 全接管 | C | **A10** | A30 |
|---|---:|---:|---:|---:|---:|
| 2004 | 15 | 13 | 12 | **16** | 15 |

逐局：A 保住 6 个「基线赢、全接管/C 会输」的局（002/003/005/016/017/019，全 `W20`），
且没丢「基线本来输」的局（006 L14 / 007 L13 / 018 L8）⇒ 净 +1。

**为什么 stuck=30 反而变差**：b/c 仅 3/1（只在 4 局上翻转）。1 秒零位移在实战几乎不触发
⇒ opening 等于没开，−0.29pp 是噪声。阈值太松（10）太紧（30）都不行，10 附近是有效区间。

**判决**：A10 是 opening 线目前最好一档，但**仍不显著**（p=0.405、LCB −0.55，未过 400 拍门槛）。
它的真正价值不是这 +0.86pp，而是把 opening 变成**零成本补丁**：不卡就不接管 ⇒ 对能打的关无损，
且判据只看「是否零位移」、不看关卡 id ⇒ 对以后新设计关卡同样成立（满足「规则要泛化」）。
**但 opening 全线天花板约 1–2pp**（2033 全救也只值 +0.43pp），90% 必须回 `only_god` 128 局那条线。

**产物**：`tmp/e1-gap/op-stuck10|op-stuck30/rows.jsonl`；报告 `reports/opening-on-demand-20261203.md`；
开关 `--opening-connect --opening-move-only --opening-stuck <N>`。

---

## §209 opening 方案 C（只接管移动）：+0.43pp，仍不显著（2026-12-03）

**改动**：`OpeningOverride.isFiring()/isFireBeforeTurn()` 在 `--opening-move-only` 下恒返基座值
⇒ controller 只接管移动，开火仍由策略决定。

**700 局（defense 口径）**

| 臂 | 率 | 接管局 | Δ vs 基线 | LCB95 | p |
|---|---:|---:|---:|---:|---:|
| 基线 | 75.43%（528） | 0 | — | — | — |
| opening 全接管 | 75.43%（528） | 260 | +0.00 | −2.08 | 1.000 |
| **opening 只接管移动** | **75.86%（531）** | 260 | **+0.43** | −1.69 | 0.824 |

**按关（13 个接管关，基线 → 全接管 → C）**

| 关 | 基线 | 全接管 | C |
|---|---:|---:|---:|
| **2033 Battlement** | 1 | 5 | **5** |
| **2007 Riverbed** | 12 | 8 | **14** |
| 2029 Concentric | 18 | 19 | **20** |
| 2012 Bunker Hill | 14 | 17 | 16 |
| 2025 Ice Palace | 14 | 16 | 16 |
| 2003 Crossfire | 13 | 16 | 14 |
| 2021 Oasis | 15 | 14 | 15 |
| 2020 Checkers | 13 | 11 | 13 |
| 2004 Maze | 15 | 13 | 12 |
| 2028 Spider | 19 | 17 | 17 |
| 2001 Waterways | 18 | 16 | 17 |
| **2014 Citadel** | **17** | 17 | **13** |
| 2024 Quarry | 18 | 18 | 18 |

**判读**：C 修回了 2007（8→14，超过基线）、保住 2033（5），但 2014 Citadel 从 17 掉到 13
（新损失 −4）⇒ 仍是「此消彼长」，净 +3 局（+0.43pp，p=0.82 未测到差异）。

**结论**：只消除「开火被占用」不够。剩下的代价是**移动被占用 149–782 拍**，
下一步只有方案 A（按需接管：只在策略连续零位移时才借 controller 的动作）能真正归零。

**产物**：`tmp/e1-gap/op-moveonly/rows.jsonl`、`--opening-move-only` 全链路透传。

---

## §208 opening 转负的原因：不是拆错墙，是「纯占用开局」（2026-12-03）

13 关触发接管（260 局），正 5 / 负 6 / 零 2。

**三个候选判据全部失效**：
| 判据 | 反例 |
|---|---|
| 拆完能否连通 | 13 关全部 `p1p2Connected` 20/20 |
| 出生口袋是否被围（<10%） | 2033(1.4%) 正，但 2007(10%)/2020(10%) 负；2021(84%) 也负 |
| 拆砖可达面积增益 | 2033 +162 正，2007 +107 / 2001 +124 / 2004 +125 同样大却负 |

⇒ **静态地形特征分不开正负**（也否掉「按地形挑关」）。

**唯一稳定规律**：opening 占 **149–782 拍（中位 ~300）**，这段策略**完全不控玩家**。
负收益关基线 60–95%（中位 75%），正收益关 5–70% ⇒ 对本来能打的关是**纯成本**；
只有 2033（基线 5%）那种「不拆就完全打不了」的关才划算。
⇒ 转负是**成本结构**问题，不是决策错误。

**针对性方案（泛化，不看关卡）**：
- **C（先做，最小）**：opening 只接管**移动**，开火仍由策略决定（`isFiring()` 恒返 base）。
  一行改动，量「只接管移动」的代价。
- **A**：按需接管 —— `active()` 追加「基座此刻动不了」（连续 N 拍零位移 / moveDir=null）。
  策略能追敌时完全不受影响。风险：controller 内部假设自己完全接管，间歇接管可能让路线失效。
- **B**：提前退出（能打到敌人就结束）。单独用会打断 2033 这种「不拆完出不去」的关，需与 A 结合。

**产物**：`reports/opening-negative-analysis-20261203.md`。

---

## §207 opening 接到 option 线：2033 从 1/20 到 4/20，但全局零和（2026-12-03）

**此前完全无效**：① `openingWanted = openingConnect && policy === 'nn'` 把 option 线排除；
② 接管走 `scripted.setAction(...)`，而 `ai = exec ?? scripted` —— exec 存在时 scripted 的动作
**从未被消费**，opening 的动作被静默丢弃。

**修法**：放开 `policy === 'hier-option'`；新增 `OpeningOverride` 包装（生效期返回 scripted 动作、
但基座策略照常推进，否则 replan 相位/telemetry 会断）；补 `--opening-all` argv 与
`openingReport` 过桥。

**700 局（defense 口径）**

| 臂 | 率 | 接管局 | Δ | p |
|---|---:|---:|---:|---:|
| 基线 | 75.43% | 0 | — | — |
| opening 条件接管 | **75.43%** | 260 | **+0.00**（b/c 39/39） | 1.000 |
| opening 全局 | 75.14% | 700 | −0.29 | 0.945 |

**2033 Battlement 单关：1/20 → 4/20（+15pp）**，且输的局也变像样（原本 0 杀/2000 拍被拆，
现在 11–16 杀/5000+ 拍）；controller 开局拆 34 块砖打通通道（`bricksBroken=34`，
`activeTicks≈681`）。但有反例（seed 9/14 更差）。

**结论**：opening 是**关级工具不是全局旋钮**。当前判据（P1↔P2 不连通）筛出 260 局，
正负相抵（39 赢 39 输）⇒ 对开阔关是「白让 681 拍主动权」的代价。
下一步三选：① 按关统计 Δ 做关卡级开关（20 seeds/关，易过拟合，需 ≥15 局一致）；
② 改判据（基地到边缘通道数 / 开局可达面积）；③ 接受零和不动 —— 2033 全救也只值
**+0.43pp**（75.43→75.86），优先级不高。

**产物**：`reports/opening-on-option-line-20261203.md`、`tmp/e1-gap/{op-cond,op-all}/rows.jsonl`。

---

## §206 败局归因（defense 口径，75.43%）：89% 基地被拆，2033 开局就崩（2026-12-03）

**数据**：`tmp/e1-gap/def-policy-kt/rows.jsonl`（700 局，`--target-mode defense`，带 `killTrace`）。

**死因**：基地被拆 **153/172 = 89.0%**、命耗光 19；玩家死亡 0 死 71 + 1 死 63 = **78% 几乎没死**
⇒ 追敌时被从背后拆家。

**关卡（我们 vs God）**：**2033 Battlement 5% vs 25%**、2023 Labyrinth 45 vs 70、
2027 Thicket 50 vs 70、**2002 Steel Fortress 55 vs 90**；但 2019 Bastion **60 vs 35（反超）**，
2022/2028/2032 双方 95–100% ⇒ 差距集中在 4 关，不是整体能力差。

**2033 是「开局崩」**：20 局里 **8 局在 2500 拍内、0–3 杀**就被拆完；God 同 seed 能打 3–14 杀、
活 2000–5500 拍。地形 = 基地被钢环 + 密集砖墙包在底部中央、通道窄
⇒ 不是「该不该守」，是开局出不去 / 来不及清第一波。

**画像（败 vs 胜中位）**：杀敌 11/20、敌向基地开火 **7/3**、环内入侵 5/3、终局墙 **4/8 vs 6.5/8**、
**空闲/停走拍败局反而更少**（1078/232 vs 1633/539）⇒ 一直在动、方向不对。
吞吐 胜 3.45 / 败 2.55 杀/千拍。

**分段曲线**：胜 [2.39, 4.98, 4.98, 6.05] / 败 [1.10, 3.20, 3.19, 3.77] ⇒ **开局差 2.2 倍、全程低**，
不是后半崩（与 §203 的 God 对照一致，说明是任务分布特征）。

**defense 到底改了什么**：2033 15%→**5%（恶化）**、2023 25%→**45%（改善）**、2027 不变
⇒ +3pp 是「迷宫/多通道关改善、堡垒窄口关恶化」的净效果，**不是普适改进**。

**下一步**：① 2033 逐拍看前 30 秒（开局吞吐，plan §5.1）；② 2023/2027/2002 三关分开看
「迷宫关该委托还是该 target」；③ 若 2033 是结构性（出生点/通道），记进任务侧边界，
不靠调策略硬凑。

**产物**：`reports/failure-attrib-defense-20261203.md`。

---

## §205 ★口径修正：真实基线是 **75.43%**，不是 54.29%；选择层 headroom 为负（2026-12-03）

**错误**：全天所有 700 局都在 `nearest` 下跑（`eval-course-ckpt.ts:807` 默认 nearest，
课程 JSONC 的 `intent_target` 不进 eval），而 `hier-option-def.it408` 是 **defense** 训的权重。

**正确读数（700 局同面板）**

| 配置 | 率 |
|---|---:|
| 旧代码 + nearest（全天用的） | 54.29% |
| 当前代码 + nearest | 72.43% |
| **当前代码 + defense（正确口径）** | **75.43%** |
| delegate（与 targetMode 无关） | 76.43% |
| E1（intent-oracle） | 74.00% |
| God | 79.00% |

配对：`defense − nearest` = **+3.00pp（LCB +0.19，p=0.094）**；
`delegate − defense` = +1.00pp（p=0.666 不显著）；
**`策略 − E1` = +1.43pp** ⇒ **策略已超 oracle**。

**三条修正**
1. **§198 的「选择层 19.7pp」作废** —— 那是 `74.00 − 54.29`。正确口径下策略 75.43 > E1 74.00，
   选择层 headroom **为负**（NN 的 option 选择已比 God tagger 的意图更好；两者都 89-99% 选 HUNT）。
2. 「执行器兑现」要追的是 **God 79.00 − 策略 75.43 = 3.57pp**。
3. §200 / §204 的归因基线要按 75.43% 重算（结论方向大概率不变）。

**defense 线评估（用户问）**：**保留**。它值 +3.00pp，而废掉它换 delegate 只多 1pp 且不显著；
`delegate` 与 defense 互斥（`targetKind=none` 时 `targetMode` 无消费点，逐位相同可证）。

**硬规则（新增）**：评估的 `targetMode` 必须与训练课程一致，**不能依赖课程文件写了就算** ——
跑完先看日志有没有 `targetMode=defense` 行（`eval_course_once.py:528` 只在非空时打印）。

**产物**：`reports/target-mode-accounting-20261203.md`、`tmp/e1-gap/def-*/rows.jsonl`。

---

## §204 池 A 归因：4pp 缺口全在迷宫关，修法是去掉 IB/HOLD 的 target（2026-12-03）

> **2026-12-03 追记：本条基线用的是 `nearest`（72.43%），正确口径应为 `defense`（75.43%）。
> 结论方向（迷宫关集中、IB/HOLD 的 target 有害）待按 defense 重算后确认。**

**池 A** = 128 个「God 赢我们输」的局。死因：基地被拆 **105（82.0%）** / 命耗光 23；
其中开局崩（≤3 杀）只有 13 局，115 局都打得动（kills 中位 12）⇒ 打到一半被拆家。

**排除一个诱因**：我们 idle 占比 27.0% vs God 14.7%，但 `delegate` 的 idle **29.1%** 仍能拿
76.43% ⇒ **idle 高不是差距原因**（God 停走拍 694 > 我们 230，主动停火瞄准更多，口径不可直比）。

**真根因 = 迷宫关**

| 臂 | 6 个迷宫/砖墙关 | 其余 29 关 |
|---|---:|---:|
| 原始（54.29%） | 33.3% | 58.6% |
| hunt-fix（72.43%） | **45.0%** | 78.1% |
| **delegate（76.43%）** | **63.3%** | 79.1% |
| God（79.00%） | **62.5%** | 82.4% |

配对 hunt-fix vs delegate：只 delegate 赢 116 / 只 hunt-fix 赢 88（净 +28），
「只 delegate 赢」全在 2003/2023/2007/2027/2010/2018（窄通道砖墙关）；
「只 hunt-fix 赢」在 2014/2019/2013（开阔关）。

**机制**：`hunt-fix` 只改 HUNT，**IB/HOLD 仍填 `targetKind`（anchor/enemy）** ⇒ `NNOption`
在迷宫地形里自己 A* 到锚点、**把玩家卡在砖墙后面**（白名单的 `navigate`/`carvePath` 不参与）。
`delegate` 三类全 `none` ⇒ 执行交回候选链（含 `carvePath`/`baseConnectClear`），迷宫关 45→63.3%。

**90% 的新起点**：`delegate` vs God 配对 = 都赢 442 / 只 God 111 / 只 delegate 93 / 都输 **54**，
净差 18 局（2.57pp，p=0.234 不显著）。90% 需 630，delegate 535 ⇒ 差 95，
可救池 111+54=165 ⇒ 需救 58%（修前需救 96%，现实得多）。

**建议**：把 `--option-delegate` 变默认（IB/HOLD 也不填 `targetKind`），代价是废掉
`intent_target=defense` 变体（`targetId`），收益 +4pp、迷宫关 +18.3pp。

**产物**：`reports/pool-a-attrib-20261203.md`、`tmp/pool-a-attrib.py`、
`tmp/e1-gap/{hunt-fix,delegate,god}-kt/rows.jsonl`。

---

## §203 效率与曲线：我们已是 God 的镜像，90% 必须越出它的执行体系（2026-12-03）

**口径**：`hunt-fix`（72.43%）与 `god`（79.00%）各 700 局同面板，带 `--kill-trace`
（每 500 拍记 `world.killCount`）。

**效率逐位相同**：胜局 **3.49 杀/千拍**（两边）、清场中位 5729 vs 5732 拍、每杀 286 vs 287 拍
⇒ **效率没有提升空间**。

**分段曲线（局内相对时间四等分，均值）逐位重合**

| 群体 | 我们 | God |
|---|---|---|
| 胜局 | [2.31, 4.95, 5.18, 5.96] | [2.27, 5.04, 5.22, 6.11] |
| 败局 | [1.03, 2.90, 3.25, 3.99] | [1.05, 3.09, 3.17, 3.97] |
| 败·≥15 杀 | [1.90, 4.17, 4.56, 5.12] | [1.87, 4.20, 4.48, 5.26] |
| 败·<15 杀 | [0.63, 2.33, 2.65, 3.49] | [0.60, 2.48, 2.44, 3.24] |

⇒ **不是「后半崩」**，是败局全程慢、开局最慢（1.03 vs 胜局 2.31）。但 God 一模一样
⇒ 「开局慢 ⇒ 输」是任务分布特征，不是策略缺陷；「提速」在 God 体系内已无余量。

**配对分解（700）**：都赢 425 / **只 God 赢 128** / 只我们赢 82 / 都输 65 ⇒ 净差 46 局 = 6.57pp。
`only_god` 集中在 2023(10)、2025(7)、2002/2003/2004/2016/2030(各 6)、2007(5)。

**90% 的算术**：90% = 630/700，现 507，差 **123 局**；可救最大池 = `only_god` 128
⇒ 几乎必须全救。而 God 自己只有 553（79%）⇒ **追平 God 的每一局也到不了 90%**，
必须同时在 `both_l`（65 局双方都输）里赢下一部分。
⇒ **God 执行体系内上限 ≈79%**；四禁令里「教师不是天花板」在这条数据上被量化。

**下一步**：池 A（`only_god` 128 局）按 §200 维度归因（是否又是基地被拆）；
池 B（`both_l` 65 局）= 双方共同盲区，**才是「超越」的唯一定义**，先看形态
（若大量 timeout/极端地形，说明 90% 在任务侧就不成立）。

**产物**：`reports/efficiency-vs-god-20261203.md`、`tmp/e1-gap/{hunt-fix-kt,god-kt}/rows.jsonl`、
`export-eval-game --kill-trace` 全链路。

---

## §202 守家反事实 II：换「好路径」后不亏了，但收益在噪声内（2026-12-03）

**动机**：§201 四层全负被归因为「动作+实现双重坏」。本刀把实现换成 God 白名单
（`candidateOverrideForIntent`，E1 路径），只留「动作语义」这一个变量。

**六臂**（两臂 × 三层，各 700 局，基线 = HUNT 纯委托 72.43%）

| 臂 | 率 | Δ | LCB95 | p |
|---|---:|---:|---:|---:|
| threatened → RETURN_DEFENSE | 72.57% | +0.14 | −3.22 | 1.000 |
| ring → RETURN_DEFENSE | 73.71% | +1.29 | −1.81 | 0.543 |
| ring-or-threat → RETURN_DEFENSE | 72.43% | +0.00 | −3.38 | 1.000 |
| threatened → INTERCEPT | **74.57%** | +2.14 | −0.93 | 0.284 |
| ring → INTERCEPT | **74.57%** | +2.14 | −0.78 | 0.261 |
| ring-or-threat → INTERCEPT | 74.14% | +1.71 | −1.40 | 0.407 |

**判决一（执行路径，第二次独立确认）**：同一句「这时候该守」，槽实现（§201）−11.86~−33.71pp
vs 白名单本刀 +0.00~+2.14pp ⇒ **差 13–36pp**。`NNOption` 的目标执行分支确认为负资产。

**判决二（守家本身）**：六臂**全不显著**，最好 +2.14pp（p=0.26），而 `threatened` 占约三成窗口
⇒ 把这段时间换成守对结果几乎没影响。结合 §200 的「败局中位 kills 12 vs 胜局 20、空闲拍反而更少」，
**86% 的基地被拆不是「该守不守」，是整局清场效率不够（匀速慢）**。
`INTERCEPT` 略优于 `RETURN_DEFENSE` 也支持：前者白名单含 `aggressive`（还在打），后者是「边退边打」。

**下一步（换假设，不再查守家时机）**：① 击杀速率曲线（匀速慢 vs 后半崩）；② 基地被拆前 N 拍
敌人的来向/所在 lane（是否集中在 2033/2023 那 4 关的固定缺口）；③ 效率对齐（kills/千拍 vs
出怪上限 3.10 / God 3.29）——若已接近上限，则 72% 的天花板是「20 只清不完」，要提速不是守家。

**产物**：`reports/defend-counterfactual-2-20261203.md`、`tmp/e1-gap/fi-*/rows.jsonl`、
`HierOptionExecutor.forceIntent` + `--force-intent-when <when>:<INTENT>` 全链路。

---

## §201 守家反事实：四层全负 → 缺的是「回防」这个动作，不是时机（2026-12-03）

**动机**：§200 归因 86% 输在基地被拆。测「受压/进环时改守」能救回多少。

**口径**：基线 = HUNT 纯委托（72.43%）；只在条件成立的窗口覆盖槽，其余保持原策略。

| 臂 | 胜/700 | 率 | Δ | LCB95 | p |
|---|---:|---:|---:|---:|---:|
| 基线 | 507 | 72.43% | — | — | — |
| ring → IB | 412 | 58.86% | −13.57 | −16.96 | <10⁻⁴ |
| ring → HOLD | 424 | 60.57% | −11.86 | −15.09 | <10⁻⁴ |
| threatened → IB | 315 | 45.00% | −27.43 | −31.13 | <10⁻⁴ |
| threatened → HOLD | 271 | 38.71% | −33.71 | −37.39 | <10⁻⁴ |

**判决**：不是「守家没用」，是 **IB/HOLD 两个动作本身是坏的** —— ① 走 §199 的 `targetKind`
劣化路径；② **放弃清场**（`IB`=走到锚点站着、`HOLD`=原地守），基地被压时等于让敌人无限积累。
`threatened:4`（最纯粹的「站着」）是四层里最差，侧面印证。

**真缺口**：God 的 `RETURN_DEFENSE` 意图（白名单 `suicideReturn`+`candidateReturn`+
`navigate`+`powerup`+`dodge`）= 「一边往回走一边打」，**从来没被做成 option**。
6 槽里只有「追」「去锚点」「原地守」三种，没有「回防」。而 tagger 在 99.3% 窗口给 HUNT
⇒ 这个动作在训练数据里几乎不存在。

**下一步**：① 低成本——给 `forceSlot` 加「强制意图」分支（条件成立时换成
`candidateOverrideForIntent('RETURN_DEFENSE')`，走 E1 白名单路径），700 局测两层；
为正再考虑 ② 6 槽 → 8 槽的结构改动（`intentDim` 变 ⇒ 权重要重训/头扩展）。

**产物**：`reports/defend-counterfactual-20261203.md`、`tmp/e1-gap/force-*/rows.jsonl`、
`HierOptionExecutor.forceSlot` + `--force-slot-when` 全链路。

---

## §200 败局归因（修好执行路径后 700 局）：86% 输在基地被拆，不是打不过（2026-12-03）

**口径**：`tmp/e1-gap/hunt-fix/rows.jsonl`（HUNT 纯委托后的 72.43%，35 关 × 20 seeds）。

**死因**：基地被拆 **166 局（86.0%）** / 命耗光 27（14.0%）/ 超时 0。
且败局玩家几乎没死（0 死 77、1 死 70）⇒ **不是被打死，是追敌时基地被从背后拆掉**。

**关卡集中**：2033 Battlement **15%**、2023 Labyrinth **25%**、2025 Ice Palace / 2027 Thicket
各 50%（这 4 关 = 27% 的全部败局）；另一端 6 关 100%、5 关 90–95% ⇒ 是少数地形的特定缺口。

**画像（败 vs 胜中位）**：杀敌 12 vs 20、时长 3918 vs 5730、**敌向基地开火 6.6 vs 3.25（2 倍）**、
终局墙 5/8 vs 7/8、**空闲/停走拍反而更少**（1022/228 vs 1613/537）⇒ 不是卡住，是一直在动、
一直在追，但方向不是基地。

**「差一点」**：kills ≥ 15 却输 **52 局（26.9% 败局）**，多为清场 75–95% 后漏掉一路。

**为什么这是超越点**：§161 已记 God 自己也不守家（离基地 13.0 vs 9.5 格，5 格内时间只有 NN
一半），tagger 的 `classifyCombatIntent` 只有三行（威胁+远→回防 / 残局→巡航 / 其它→追敌），
**给不出「该回守」的信号** ⇒ 照它学上限就是 76%，且继承同一失败模式。要过 90% 必须在这个
86% 的败局形态上做 God 不会做的选择。

**靶子**：① 守家时机（`threatened` 窗口强制 IB/HOLD 的反事实能救回多少）；
② 4 个重灾关的地形特定缺口；③ 「差一点」52 局 = 长尾收尾的守家，不是开局。

**产物**：`reports/failure-attrib-20261203.md`、`tmp/failure-attrib.py`。

---

## §199 option 执行路径：`nnOption` 目标执行比 God 候选链差 **22.14pp**（2026-12-03）

**背景**：§198 记了「选择层 19.7pp」。先做选择层一致率诊断，结论是**选择层没有 headroom**：
700 局 89,721 窗口里策略 99.4% 恒选 HUNT、tagger 99.3% 也恒 HUNT；option 级一致率 89.85%
是多数类幻觉，**balanced acc 33.55% ≈ 随机**（chance 33.3%），分层 opening 57.7% /
base_pressure 36.6% / ring 31.0% / combat 30.9%。

⇒ 19.7pp 只能来自「HUNT 这个 option 怎么执行」。两条路径：
- **A 白名单委托**：`_candidateOverride = candidateOverrideForIntent('HUNT')` ⇒ 7 候选链；
- **B 目标执行**：`_candidateOverride = {'nnOption'}` + `_optionCmd.targetKind='enemy'`
  ⇒ `NNOption` 自己 `navigateTowards` + 自己开火（`options.ts:234` 按规则自动填）。

**实测（700 局配对，it408 固定，只加 `--option-delegate` 强制 `targetKind='none'`）**

| 臂 | 胜/700 | 率 |
|---|---:|---:|
| 策略（B 路径） | 380 | **54.29%** |
| 策略 + 纯委托（A 路径） | 535 | **76.43%** |
| 固定 HUNT + 白名单 | 526 | 75.14% |
| E1（oracle 选意图） | 518 | 74.00% |
| God 全链 | 553 | 79.00% |

`delegate − 策略` = **+22.14pp（SE 2.41 / LCB +18.18 / b-c 82-237 / p<10⁻⁴）**；
而 `fixed-HUNT − delegate`（−1.29, p=0.38）、`God − delegate`（+2.57, p=0.23）、
`E1 − delegate`（−2.43, p=0.23）**全部不显著** ⇒ 走 A 路径后选择层差异与 God 差异都进噪声。

**判决**：① 选择层之谜解除：不是选择问题，是 `NNOption` 的目标执行分支绕过了 God 的
整套候选仲裁（清场/切角/追击/废射门全丢）；② 这同时解释了 P′-4c 低层头为什么全部测空
（在劣化 22pp 的路径上做微调）；③ §P′-3 的 byte-identical 只覆盖「同一 option 命令的
委托等价」，没覆盖「targetKind 会切到另一条实现」。

**产物**：`reports/option-exec-path-20261203.md`、`tmp/e1-gap/{delegate,fixed-HUNT}/rows.jsonl`、
一致率诊断 `tmp/agreement/agg.json`（工具 `tools/sim/option-agreement.ts`）。

### §199 追记：只改 HUNT（落地第一刀）= **72.43%**，吃掉 22.14 里的 18.14

`buildOptionCommandFromContext` 的 HUNT 分支删掉（enemy + powerup 都不注入，纯委托），
其余不动；700 局同面板：

| 配置 | 胜/700 | 率 | 对策略 |
|---|---:|---:|---:|
| 原样（HUNT 填 enemy） | 380 | 54.29% | — |
| **只改 HUNT（纯委托）** | **507** | **72.43%** | **+18.14pp（LCB +14.11，p<10⁻⁴）** |
| 全部委托（`--option-delegate`） | 535 | 76.43% | +22.14pp |
| God | 553 | 79.00% | +24.71pp |

`只改 HUNT − 全部委托` = **−4.00pp（SE 2.04 / LCB −7.35 / p=0.0584）** ⇒ 边缘显著，
缺口落在 **IB/HOLD 的 `targetKind`（anchor/enemy）注入**上：这两类窗口只占 7.7%，
但全在「基地受压」的关键局面。

**已知副作用（已接受）**：HUNT_break（槽 1）因 targetKind=none 退化为 direct，
与槽 0 等价 ⇒ 6 槽实际只剩 5 个有效槽。break 语义要恢复必须重新设计「有目标的 carve」。

**未做（需拍板）**：IB/HOLD 是否也纯委托。去掉它们的 `targetKind` 等于废掉
`intent_target=defense` 变体（`targetId` 逐 tick 追踪威胁敌是它唯一的行为差异），
不是一行能顺手带的改动。

---

## §198 E1 天花板同口径重测：选择层 **19.7pp** / 执行器兑现 **5.0pp**（2026-12-03）

**背景**：plan §2.3 的 A/B/E1 全产自 §165（2026-11-28），而 §184 的执行器修复把同一策略
48.71 → 54.29 —— 两侧都变过，旧差值是两个版本的横截面。且 `intent-oracle` 自 2026-11-29
删掉 `m1-eval` 后不再可跑（不在统一入口白名单）。

**本刀**：`export-eval-game --policy intent-oracle`（无 NN 权重）+ 同路径诊断臂
`--oracle-no-filter`（算 oracle 意图但不提交白名单，exec 跑全链 = God 副本）。

**四格同面板（700 局，seeds 2000000001-20）**

| 臂 | 胜/700 | 率 |
|---|---:|---:|
| 策略（hier-option def it408） | 380 | 54.29% |
| E1（intent-oracle） | 518 | **74.00%** |
| E1 诊断臂（noFilter） | 503 | 71.86% |
| God 全链 | 553 | **79.00%** |

| 对比 | Δpp | SE | LCB95 | p |
|---|---:|---:|---:|---:|
| E1 − 策略 | **+19.71** | 2.41 | +15.75 | <10⁻⁴ |
| E1 − noFilter | +2.14 | 1.95 | −1.07 | 0.306 |
| God − E1 | **+5.00** | 2.12 | +1.52 | 0.022 |

**判决**：
1. **plan 的「E1 差 God 16.8pp」作废**（旧执行器口径）。真实执行器兑现 = 5.0pp，
   其中 ~2.14pp 是双 God 实例 RNG 底噪 ⇒ 有效空间 **≤3pp**，E2′ 委派链已到顶。
2. **白名单不是损失**（点估计 +2.14pp）⇒ 不要为「候选被裁掉」扩 option 集。
3. **剩余 19.7pp 全在选择层**：同执行器、同白名单，只把「NN 选 option」换成 God 意图。

**方法论**：想数「首选候选被白名单排除」的 tick 占比失败（`_lastBranch` 粒度太粗，
实测 mismatch=0）；改成同路径只差一行的 A/B 臂一次分开「白名单损失」与「探针噪声」。
⇒ 遇到「某组件是不是损失」，先造同路径对照臂，别造新指标。

**产物**：`reports/e1-oracle-regauge-20261203.md`；`tmp/e1-gap/{e1,nofilter,god}/rows.jsonl`。

---

## §197 option 承诺时长（replanEvery）700 局面板：**不是旋钮**，五档全在噪声内（2026-12-03）

**背景**：plan §4.10 拍板 `commit = 120/240/360 拍`，但实现恒为 30（`hier-option-executor.ts:150`
+ eval 入口从不传 `replanEvery`）⇒ semi-MDP 的长承诺**一次都没被测过**。b1 的 option 臂又量到
H=120 = 0.039 > H=30 = 0.026，说明已知 headroom 压在更长承诺上。先把旋钮接到全链路
（`--replan-ticks` / `replanTicks` 查询参数 / `:rp<n>` 键尾 / `evalReplanSupport` 能力位，
`4c263efd`），再测值不值。

**口径**：零训练，`hier-option-def.it408` 固定；`stages 2000-2034` × 20 seeds = 700 局/档，
seed0 = 2000000001，hard / 3 命 / 0 星；集群 self/kaggle/mac/a95/a97/a98（a96 掉线）。

**读数**（基线 30 拍 = 380/700 = 54.29%）

| ticks | arm% | Δpp | SE | LCB95 | b/c | p |
|---:|---:|---:|---:|---:|---|---:|
| 5 | 54.14 | −0.14 | 2.50 | −4.25 | 153/152 | 1.000 |
| 10 | 54.43 | +0.14 | 2.48 | −3.94 | 150/151 | 1.000 |
| 60 | 54.00 | −0.29 | 2.52 | −4.43 | 156/154 | 0.955 |
| 120 | 51.14 | −3.14 | 2.46 | −7.18 | 159/137 | 0.222 |
| 240 | 52.00 | −2.29 | 2.52 | −6.44 | 164/148 | 0.396 |

**判决**：预注册门（两档保守 SE ≈3.5pp ⇒ 只有 ≥7pp 可读）**未过**，最大 |Δ| 3.14pp 且曲线不单调
（60 拍 −0.29 / 120 拍 −3.14 / 240 拍 −2.29）= 噪声形状，不是剂量响应。**commit 桶撤销，
不开课程臂**。

**与 α 网格同指纹**：b/c 在 137–164 间交替、`only_base ≈ only_arm` ⇒ 两臂不同但翻转无方向。
混合比例（α）与时间粒度（承诺）两个独立旋钮给出同一形状 ⇒ 更像 option 策略的表征/信用分配问题，
不是超参没调。

**副产品**：承诺越短越慢（700 局墙钟：30 拍 30s → 240 拍 12s），每窗口一次 NN forward 是主成本。

**产物**：`reports/option-commit-ticks-20261203.md`；`tmp/replan-scan/cluster/r*/rows.jsonl`；
口径自检 = r30 的 `optionTelemetry.replans=90491` 本机与集群逐位相同。

---

## §196 option-low 的两处「跑不起来」新修：集群腿不许占本机 + 分块丢尾对齐 mb（2026-12-02）

**背景**：用户问「两门新课（`hier-option-low-lr1e4` / `-eph8`）能否在 TPU 自主云机上**完整**
跑训练」。核查结论是「训练能跑（九道闸门都有据），但『训练 + 判决』跑不全」，四个缺口。本条记
前两个的修法与判据（另两个 = TPU 档采样策略写不进 option-low 课程、option-low × TPU 零真机
读数，仍未解，见文末）。

### 缺口 ①：G3 判决在云机上是**本机兜底**，不是集群

**病灶**：`worker/option_low_gate.py::run_cluster` 零 capable 节点 ⇒ `return None` ⇒ trainer
走 `local_fn` 在本机跑满面板。`defer_when_no_slots` 只管「有节点但槽被 rollout 占满」，管不到
这一条。而云机上「零 capable」是**结构性**的：agent 缺 `optionLowGateSupport`（2026-12-01 才
加）/ codeHash / bun 版本任一不符 ⇒ 每个评估点都必然回落本机 140 局，与 rollout 抢同一个 CPU。

**修法**：判据换成「有没有集群可等」= `cfg.nodes` 登记表（`sampler_nodes`）。字段
`defer_when_no_slots` → **`defer_when_cluster_unavailable`**，覆盖三种「跑不了」：① 全节点零
空闲槽；② 登记了节点却零 capable；③ 两层权重一个都没铺上。有集群 ⇒ `GateDeferredError`
（本轮不评估，下一评估点重试）；`cfg.nodes` 为空 = 单机腿 ⇒ 仍 `return None` 本机兜底。
**为什么不能用「本机空不空」做判据**：trainer 侧没有本机 rollout 的租约，那是竞态。

**代价（必须承认）**：云机上 G3 可能长期只剩**训练侧窗口**产出（哨兵永不升级）。这不是本修法
引入的，而是 2026-12-02「训练侧位移当前置」的直接后果 —— §195 已经量过：140 局哨兵对 <10pp
的效应零功效，它本来就只配当护栏。

### 缺口 ②：变长 B ⇒ 每轮一张新 XLA 图

**病灶**：`worker/ppo/option_low_shard.py::chunks_from_episodes` 旧文档「末块可小」。per-tick
2026-09-23 已有硬保证（丢尾 `n % mb`，`docs/nn/tpu-perf.md §10`），option-low 这条 2026-12-01
新开的路没跟上。

**修法**：只取置换后前 `(n // mb) * mb` 步；`n < mb` 不裁（WARN 一块）；`n % mb == 0` 逐字节
不变。被否的备选：末块补齐 + 权重掩码（改归约树 ⇒ ulp 不一致）、只调 `target_transitions`
（option-low 池子逐局拼，`n % mb` 不可控）、末块 pad（重复样本进梯度）。

**代价**：**batch 组成变了**（少 ≤ `mb-1` 步）⇒ 与 2026-12-02 及以前的 GPU 腿**不可逐位比**，
跨这条线只能当新实验臂。两条新腿共用同一份代码 ⇒ 它们之间仍可配对比较；warmstart 权重
（`hier-option-def.it408`）不受影响。

**验收**：`test_option_low_gate.py` 新增 3 条（含「单机腿仍兜底」的反向用例，防矫枉过正）+
`test_ppo_option_low.py::test_chunks_are_all_exactly_mb`；`test_option_low_eval_async.py` 7 条
仍绿。决策 → DECISIONS §2026-12-02-option-low-gate-no-local-steal /
§2026-12-02-option-low-chunk-mb-align。

**仍未解（这两门课照开，但别指望云机给判决）**：③ `autonomous_cloud_overrides` 对 option-low
不支持（`biz/course_modes.py:204`），TPU 档的 target/窗口计划写不进课程；④ option-low × TPU
零真机读数（0 用例 / 0 文档），第一条腿是裸奔，建议先跑 1 轮 smoke 只验证「能起、能存、能
续」，不解读任何读数。

---

## §195 P′-4c option-low 两腿结课：lr3e5 / wall10（2026-12-02，人工停课）

**结论（两腿同一张判决面，均未通过且均无预注册判决）**：`hier-option-low-lr3e5` 与
`hier-option-low-wall10` 各跑到 **it15**（09:50/09:51 开课 → 13:17/13:22 最后一轮），
**17:10:15 人工停课**（`training-enabled.txt` 已删 + `loop-control.json: paused`），
**不是熔断**（两腿 winRate 最低 0.5286 / 0.4714 ≫ 0.35，μ 熵 0.0564 / 0.0302 ≪ 1.0）。
G3 各 5 个哨兵点（it3/6/9/12/15，140 局/点，exec 臂固定 81/140）**升级条件「连续 2 点
LCB>0」一次都没触发** ⇒ 从未升级 700 局 ⇒ **无预注册判决**。「未通过」只等于「没有证据
表明更好」，**不等于**「证明低层头更差」。逐点读数：

| 点 | lr3e5 low/140 | Δ | LCB | wall10 low/140 | Δ | LCB |
|---|---|---|---|---|---|---|
| it3 | 83（59.29%） | +1.43 | −9.27 | 85（60.71%） | **+2.86** | −8.37 |
| it6 | 77（55.00%） | −2.86 | −13.91 | 82（58.57%） | +0.71 | −9.70 |
| it9 | 69（49.29%） | −8.57 | −18.99 | 69（49.29%） | −8.57 | −19.72 |
| it12 | 76（54.29%） | −3.57 | −14.53 | 72（51.43%） | −6.43 | −16.98 |
| it15 | 68（48.57%） | −9.29 | −19.78 | 79（56.43%） | −1.43 | −12.67 |

单侧 McNemar：lr3e5 it15 p=0.111、wall10 it15 p=0.901；五点里最好的一格 +2.86pp 也远在噪声内。

**分辨率（这两腿的共同死因，不是模型问题）**：`LCB = Δ − 1.96×SE`，SE 5.3–5.7pp ⇒ 单点要
`LCB>0` 需 **Δ ≥ +10.4…11.2pp**；两腿 10 个点的历史峰值 **+2.86pp**。**这个哨兵对 <10pp 的
效应零功效**，只能当「崩没崩」用（它也确实只判出了「没崩」）。判别力缺口在判据侧，不在训练侧。

**机制结论 A ——「lr 中间档」不成立，且 §193 的反推跨了语义断代**：本腿 lr 3e-5 的 KL 中位
**1.44e-4**（3.3e-6 → 4.7e-6 → 1.4e-4 随 lr 10× 涨约 30–40×），仍差 target 0.02 约 140×；
`low_head` 每 3 轮相对位移 32.0%/25.2%，行为却不动（winRate 斜率 −0.28±0.33 pp/it，≈−0.8σ）
⇒ 头在权重空间走、策略在行为空间不动。**关键纠正**：12-01 18:53–20:33 的 lr1e5/lr1e5b 在
**ENT_COEF=0.08** 下 KL 1.5e-3→1.15e-2、μ 熵→1.97、winRate→1.4%；23:22 `ENT_COEF` 0.08→0.0
之后同 lr 1e-5 的 KL 只剩 3.3e-6 —— **同一 lr、同一 warmstart，KL 差 3 个数量级，那是熵奖励
被关掉，不是 lr**。§193 用断代后的 KL 反推「lr 太小」⇒ 前提无效；§187 判「lr=1e-4 崩」的
`kl=0.0722` 同样测于旧语义 ⇒ **1e-4 从未在 ENT_COEF=0 下测过**，是唯一还站得住的下一档。

**机制结论 B —— `wWallKeep` 消融「没有剂量，不能判」**：唯一变量是 `wWallKeep` 26→10（满额
208→80），但两腿**不同种子流**（202606 vs 202603/04），而 ent0/ent0b 自己 20–21 轮斜率只有
+0.20/+0.09±0.23 pp/it ⇒ 跨 run 差 <1pp 时该对照**没有分辨力**（§194 已预注册「不作判决」）。
实测差异全在噪声带（ticks/game 斜率 −14.5±8.2 vs +0.7±8.2；15 轮累计 −203 拍 = −4.8%，
**未到 400 拍门槛**）；唯一稳定的组间差别是熵（wall10 降 0.0446→0.0302、lr3e5 升
0.0424→0.0564），但那更像 lr 不是 wWallKeep —— 两条不同变量的腿不得互比。⇒「208 分守墙压过
80 分通关」**既未被支持也未被证伪**：策略本身没怎么动（KL 4.7e-6）。

**读数纪律（本轮新立，两腿共用）**：① **跨 ENT_COEF 断代的 KL 不可比**——任何「KL 太小 ⇒ 调
lr」先确认两侧 ENT_COEF 相同（本轮前述反推就栽在这）；② 140 局哨兵的分辨率**写死**（SE
5.3–5.7pp ⇒ 门槛 +10.4pp），要判小幅变好必须加局（280 局 → ~+7.4pp、350 局 → ~+6.6pp）或换
判据；③ 5 个点**同一块固定面板**（stage 2000–2034 / seed 2000000001+，
`worker/option_low_gate.py:58-61`），多次窥视 ⇒ 名义 97.5% 下界**不是序列有效的**，真过了也
别当 97.5% 信；④ **短窗斜率会翻符号**——wall10 在 it13 口径是 −0.97±0.33（−2.9σ），到 it15
变 −0.30±0.36（it14/it15 的 0.657/0.643 拉平）⇒ 别在 12–13 点下结论，更别拿它当停腿理由；
⑤ 逐点先按 `(stage,seed)` 去重再统计。

**边界**：① 低臂是 `α=0.5` 的**混合策略**（`ALPHA=0.5`），Δ 读的是「混合 vs 执行器」，不是裸
低层头能力；② 两腿权重都只到 **it15**：it16 rollout 各跑过两次（13:22/13:34 集群，16:31/16:35
重启后本机重跑），PPO 从未完成 ⇒ 无 it16 权重；③ 13:22–17:10 是空转（`hub 在线 worker = 0`），
不计训练时间、不进任何斜率；④ it15 的 G3 读数是**事后回填**的（`tmp/backfill-it15-gate.py`，
先与 `summary.json` 五项对账再写，幂等已验），数据是 13:33/13:36 跑完的原件，不是重算；⑤ 写回
结课报告改了文件字节 ⇒ `course_fp` 由 `f38cc6c4…` / `aec181ce…` 变为新值（课已停、不 resume，
`eval_log.jsonl` 历史行仍带旧 fp）；⑥ 两份结课报告全文写在各课 jsonc 尾部，但**这两个 jsonc
未跟踪、不入库**（3534fa03 的决定）⇒ **本文件是仓库内唯一记录**。

**后继（按证据排序）**：① **重测 `lr=1e-4`（ENT_COEF=0 语义、单变量、新种子流）**，预注册停腿
= it1 KL>0.05 或 it1 后 140 局配对 Δ<−10pp —— 这是唯一能把 KL 推近 0.02 的档；② 若 1e-4 仍进不了
窗口 ⇒ 瓶颈不在 lr，转结构：`low_head` 零初始化输出层 + `α=0.5` 概率混合夹住有效步长
（**推断，未证**），最小可测变量 α 0.5→0.25 或改 logit 残差，一次只动一个；③ **G3 判决面要改**
（改判据≠改难度，须进 DECISIONS）：哨兵加宽到 280–350 局，或把升级条件从「LCB>0」改成「Δ 点
估计>0 且 95% CI 下界 >−3pp」；④ `wWallKeep` 暂时别再开腿，真要测用「同一 warmstart + 同轮双
奖励」的配对设计，而不是两条独立种子流；⑤ 别再把 lr 当「中间档」试——三档已被四种不同语义/
种子污染，唯一干净的是 ①。

**验证**：`test_course_modes` + `test_course_openable` 19 passed（含「不误伤存量」对全部课程的
capability 判据）；`load_course` 回读 lr3e5 = `wKill 15 / wWallKeep 26 / wWin 80`、wall10 =
`wKill 15 / wWallKeep 10 / wWin 80`，terminal 4 项齐全（`timeout −60` / `lives_exhausted −45` /
`base_destroyed −35` / `stage_clear 0`）；全量门禁 7518 passed / 13 skipped / rc=0。

---

## §194 P′-4c option-low 守墙权重消融 wall10（2026-12-02）

**要验证的机制**：`wWallKeep` 是否在拖慢清场。

**诊断**（280 局，`tmp/hier-option-low-ent0{,b}/it2*/per-game.json`）：公式里最大的防守型奖励是
`wWallKeep*baseWallIntact` = 26×8 = **满额 208**，是 `wWin`(80) 的 2.6 倍，仅次于 `wKill`(300)；
实测 ticks p50=4018 / p90=5752，kills mean=16.2，胜局 ticks p50=4596、毁局 p50=2886，
pickup mean=3.5（cap 6）。假设：208 分守墙压过 80 分通关 ⇒ 「墙别破」排在「清场快」前面。

**课程**：`hier-option-low-wall10`，唯一变量 `wWallKeep: 26 → 10`（满额 208 → 80，与 wWin 等权）；
lr 保持 1e-5（刻意不与 lr3e5 的 3e-5 叠加，两条腿各自单变量、互相正交）；新种子流
`20261206` + 新 out/traj/backup（§15.5）。formula 串逐字不变——只动参数，不动 reward_fn 结构。
`course_fp` 实测 `aec181ce…` ≠ ent0 `24efb128…`，语料血缘隔离。

**预注册**：判决面不变（G3 700 局配对 vs v6-contract，LCB>0）；次读数为探索性——ticks p50 /
kills mean / pickup mean / base_destroyed 率，与 ent0 前 21 轮同口径并列，**不作判决**，
且 pickup 不得当主门（只是「状态→动作」链路自检）。

**人工停止**（G3 闭环管不到）：基毁率连续 2 点 > 0.50（ent0 基线 0.33–0.34）或 winRate 连续
2 点 < 0.40 ⇒ 判定「守墙是胜率必要条件」，停腿并回填 ent0 结论，不再重开同类消融。

**验收**：`test_course_modes` + `test_course_openable` 19 pass；`load_course` 回读
wWallKeep=10 / lr=1e-5 / seed=20261206 / reward 368 项 / terminal 4 项。

---

## §193 P′-4c option-low lr 中间档 3e-5（2026-12-02）

**结论**：ent0 / ent0b 各 21 / 20 轮后，rollout winRate 斜率 +0.20 / +0.09 pp/it（SE 0.21 /
0.23），基毁率同样平（0.33 / 0.34）⇒ 20 轮无可测提升；G3 哨兵 7 / 6 点 `deltaPp` 全负
（ent0 均值 −5.1，ent0b +4.29→−11.43），LCB 从未 >0，**未触发升级 700 局，故无预注册判决**。

**根因定位**：头在动（`low_head` 0→0.88/0.81、`low_value_head` 13%、主干 2.3%）但每轮
**KL ≈ 2e-6**（target 0.02，差四个数量级），熵 0.044→0.028 —— 更新量太小，只是把策略磨得
更确定。历史两端：lr=1e-4 在 it1 打崩（§187），lr=1e-5 二十轮无位移 ⇒ 取中间档 3e-5。

**课程**：`hier-option-low-lr3e5`，与 ent0 唯一差异 = `lr: 3e-5` + 新种子流
`paired_rotate_seed: 20261205` + 新 out/traj/backup（§15.5）。α/epochs/mb/γ/λ/ENT_COEF=0/
seed_rotate=2/奖励/冻结上层/warmstart 逐字不动；任务侧不动。

**观察窗（前 3–4 轮，不判决）**：每轮 KL 应进 0.005–0.02，>0.05 立即停腿（1e-4 崩点 0.07）；
μ 熵不再单调下探；`low_head` 范数增长明显快于 ent0 的 0.04/轮但不单轮翻倍；winRate 先站稳
执行器基线 ~55%。判决仍是 700 局配对 vs v6-contract，LCB>0；三腿不同种子流，不得互比。

**验收**：`load_course` 解析 lr=3e-5 / seed=20261205 / reward 368 项 / terminal 4 项；
`test_course_modes` + `test_course_openable` 19 pass（含「不误伤存量」对全部课程的 capability 判据）。

---

## §192 P′-4c option-low G3 评估上集群（2026-12-01）

**结论**：G3 的每一对 (stage, seed)（exec 臂 + low 臂）作为一个 `mode=eval-gate` 任务分发到
sampler 节点；节点只回 `gate_row.json` 两臂读数，LCB/McNemar 在 trainer 侧用逐局原始差重算。
`iterId={RUN_ID}.{it}`、`kind=eval` 低层 + `optionWver` 冻结层、`stageJson`/命数/星级/难度/
max_ticks 显式透传；配对关系不跨节点。

**门**：`evalSupport` + `optionLowGateSupport` + `stageJsonSupport` + codeHash + bun major.minor；
参考 codeHash = self 自报（`reference_code_hash`，与 rollout/eval 同口径）；每节点按
`eval_slot_cap(concurrency, inflight)` 限流（共享队列 + 每节点 free 个消费者，rollout 绝对优先）。
无 capable 节点或整批超预算/缺行 ⇒ `[gate-ol] no capable node — local fallback` / 不判决，
本机腿用独立 out_dir 兜底。
> **2026-12-02 起本段半失效**：只有 `cfg.nodes` **为空**（单机腿）才回落本机；登记了节点却零
> capable / 权重没铺上 ⇒ `GateDeferredError` 等下一轮（不再拿 trainer 宿主的核跑满面板）。
> 见 §196 缺口 ①。

**读数**：导出器实跑 stage 2000/seed 2000000001 一对两臂（9.8s，BCV2 解码成功）；
单测覆盖统计固定向量、无节点、缺行、409 自愈、坏行不判决。集群端到端待节点升级后按 plan 验收。

**评审修正（同日）**：首版 eval-gate 节点 argv 漏拼公共尾（`--wver/--pack/...`），每个任务在
导出器处 exit 2 ⇒ 集群 gate 永远静默回退本机；已抽 `sampleTailArgs` + `optionLowGateFullArgs`
并加完整 argv 回归用例。另修：参考 codeHash 改 self 自报、整批预算（哨兵 900s/全量 3600s）、
400/401/403 立即停派、409 只重发该节点一次、统计按 TS 精度落账。决策 →
DECISIONS §2026-12-01-p4c-option-low-g3-cluster-eval-review-fix。

**边界**：`worker.option_low_gate` 仍是低层（DAG L1；只 import `common.*` + `worker.eval_yield`），
不收 `remote.weights_standard`；codehash 同批收 arms/exporter/worker/local gate 四个 TS 文件。

---

## §191 P′-4c option-low P6：长驻池 + 内存打包（2026-12-01）

**结论**：option-low 进长驻池（`serve-any` mode token + `PERSIST_MODE_BY_ENTRY` + node bundle
白名单 + Python `SERVE_MODE_BY_SCRIPT` 镜像）；导出器补 `--serve`（`runServe(main)`），否则池
worker 跑一局就退。`--pack-memory` 与落盘共用 `optionLowShardFiles` 这一份序列化源，内存路径
不写 shard 目录。

**实测**（1200 tick、replay、8 并发）：单进程 entries 0.6MB / RSS 105–112MB；8 进程总 RSS
**863.6MB**、pack 合计 240KB；`serve-any --serve` 单行 `option-low` 实跑 `__SERVE_OK__`。
据此 agent 只在 `corpusFmt=replay` 时默认传 `--pack-memory`；full 档 obs 每 tick 51KB，
仍从盘读，避免 8 槽把节点内存顶穿。

**边界**：本地 Python 池准入（`serve_pool.SERVE_CAPABLE_SCRIPTS`）未动，本机腿仍逐局 spawn；
`persist-pool.ts` / `rollout-runner.ts` 已入 codehash（池分派与引擎选择改变采样路径）。

**门禁**：`bun run check` **3015 pass / 12 skip / 0 fail**、`bun run build` 绿；
`nn-python-gate`（6 worker）**7462 passed / 13 skipped** 绿。决策 →
DECISIONS §2026-12-01-p4c-option-low-p6。

---

## §190 P′-4c option-low rollout 上集群：两层权重 + BCV2 `--pack`（2026-12-01）

**结论**：`mode=option-low` 的 rollout 从「整轮本机」改为走 sampler-agent 节点池。节点任务带两层权重
（低层 `kind=option-low` + 冻结上层 `kind=option`），导出器产 BCV2 `--pack`；没升级的 agent 由
`optionLowRolloutSupport` 能力位 fail-closed 挡掉，全池缺位才回本机并打
`[dist] option-low: no capable node — local-only round`（不再静默）。

**两层的就绪语义**：`reuse` = 两层都 reuse；need 拆 `need_low`/`need_opt`；`_push_need` 先 POST 冻结层
（不挂 `on_alive`）、再 POST 训练头层（挂 `on_alive`）⇒ 不会出现「低层 reuse、option need」的节点
提前孵化后 409。rescan 同一顺序，两层都成功才补孵。

**错配防线**：`option_wver` 同时进 URL、taskKey 尾缀 `:ow<16>`、单局 manifest；trainer `_execute`
fetch 后逐字比对 manifest（缺字段即拒收）。`latestWeightsOfKind` 不用于该层。冻结 `option_weights`
只读，delta 容器直接拒（不就地整份化）。

**本机/节点 flag 同形**：`--target-mode`/`--replan` 对 option-low 也拼（漏拼 = 本机 defense、节点
nearest 的混语料）；`--pack-memory` 接受但不启用（本阶段从盘读 shard，单局可达百 MB）。

**被否决**：复用 `intent` 桶、`ensure_standard_weights` 就地整份化冻结件、两层各自 `on_alive`、
顺手做 `--code-sha` 校验。

**门禁**：`bun run check` **3014 pass / 12 skip / 0 fail**；`nn-python-gate`（`NN_GATE_NPROC=6`）
**7460 passed / 13 skipped** 绿。真机验收（节点升级、70 shard、本机 vs 节点 npy 逐字节）留 P5，
由用户重启节点后执行。决策 → DECISIONS §2026-12-01-p4c-option-low-cluster-rollout。

---

## §191 P′-4c option-low 熵坍塌：ENT_COEF 0.08 把低层头推向均匀（2026-12-01）

**结论**：两门 lr=1e-5 的课都在 4–8 轮内坍塌，根因不是 lr，而是 option-low 的熵奖励
`ENT_COEF=0.08`（抄自 intent；per-tick 只有 0.01）。双端改为 **0.0**。

**证据（70 局/轮，winRate SE≈5.5pp）**

| it | A `lr1e5` | B `lr1e5b` | A μ 熵 | B μ 熵 |
|---|---|---|---|---|
| 1 | 55.7% | 57.1% | 0.07 | 0.08 |
| 2 | 54.3% | 64.3% | 0.22 | 0.27 |
| 3 | 45.7% | 54.3% | 0.49 | 0.59 |
| 4 | 30.0% | 28.6% | 1.00 | 0.99 |
| 5 | 24.3% | 30.0% | 1.41 | 1.42 |
| 6–8 | 12.9 → 4.3 → **1.4%** | — | 1.70 → 1.86 → 1.97 | — |

- B 的 it5「反弹」= +1.4pp ≈ 0.26σ，同轮熵 0.99→1.42、`low_head` 范数继续涨 ⇒ 噪声，不是反转。
- A it8 标签统计：`low_eq_exec=0.57`、`lp_head_mean=-2.95`（均匀≈-3.18）、61/70 局 base_destroyed
  —— 已接近「50% 执行器 + 50% 随机」。
- 权重：`low_head` 范数 0.41→1.50 单调涨；主干只漂 1.1%、`low_value` 几乎不动 ⇒ 崩在头。
- 两腿用不同 `paired_rotate_seed`（A jitter / B 20261202）却同向坍塌 ⇒ 系统性力。

**机制**：行为分布 μ=(1−α)·onehot(a_exec)+α·π_head，α=0.5。头初始化 = ε 先验（熵≈0.07），
μ 熵上限≈2.19；熵奖励 `−ent_coef·H(μ)` 的梯度在近确定分布处最大，把 π_head 单调推向均匀。
实测 μ 熵呈指数逼近上限（每轮保留 ~0.65 的差值），与 winRate 同步下滑。

**为什么 manifest 的 `ent_coef` 没救**：`remote/train_core.py` 的 option-low 分支走
`torch_option_low_update`，不吃 `manifest["ent_coef"]`；`OptionLowTrainSpec` 用模块常量 0.08。
课程顶层 `ent_coef` 在 `course_modes` 里本来就是 dead key。

**处置**：torch `option_low.py` + Paddle `option_low_paddle.py` 双生 `ENT_COEF` → **0.0**，
测试钉 twin（`test_ppo_option_low.py` / `test_option_low_paddle.py`）。探索改由 μ 的 ε 先验提供
（~0.5% 偏离样本/轮）。两门旧课已停（A at it8 / B at it5，账本保留）；**重开为
`hier-option-low-ent0`**（`paired_rotate_seed: 20261203`，新 out/traj/backup，其余逐字相同），
重启 trainer 后于 20:42 起采样。**旧课不得在重启后恢复**（code.zip 已换语义，§15.5）。

**G3 闭环（同日补）**：`hier-option-low-ent0` 的 `eval_every: 3` 现在会在权重落盘后跑
哨兵 140 局（固定面板 seed0=2000000001）；哨兵连续 2 点 LCB>0 ⇒ 下一点升级全量 700 局；
全量 LCB>0 ⇒ 自动停课（pass）；连续 2 点 winRate<0.35 或 μ 熵>1.0 ⇒ 自动停课（collapse）。
读数写 `tmp/<课>/eval_log.jsonl`（summary + 低臂逐局行），dashboard 干净评估表新增
**G3 LCB** 列。实现 = TS `pairedLcbPp`/`--pass-mode g3` + `worker/option_low_gate.py` +
`trainer/loop_round_steps.py` 的 `step_eval_join`/`step_gate` 接线。决策 →
DECISIONS §2026-12-01-p4c-option-low-g3-closed-loop。哨兵不是判决（§15.2）；部署需重启 trainer。

**若熵=0 后头停在先验**（winRate 平在执行器基线 ~55%、头范数不动）：下一步是单独实验
「小熵（0.002）或更大 ε」，而不是回退 0.08。决策 → DECISIONS §2026-12-01-p4c-option-low-entropy-collapse-ent0。

---

## §189 P′-4c option-low 平行第二腿：`hier-option-low-lr1e5b`（填满 GPU 空闲窗口，2026-12-01）

**结论**：新增一门与 `hier-option-low-lr1e5` 配方逐字相同的平行课，唯一差异 = 独立种子流
（`paired_rotate_seed: 20261202`）与独立产物路径（out/traj/backup）。共享 trainer 单进程按轮
推进多门课：主课在本机采样时，第二腿的 PPO job 可被另一张 GPU（或同一 worker 的空窗口）认领。

**为什么不是复刻同一流**：两腿同 `paired_rotate_seed` ⇒ 每轮 `(stage, seed)` 完全相同；
同 warmstart + 同数据 + 同更新种子 ⇒ 两条腿的权重近似同一条，等于白烧 GPU。独立基址保证
§15.1 的轮换纪律对两腿各自成立（不与更早轮重复）。

**预注册判决**：两腿都按 G3 判据跑 700 局配对（`eval-option-low-gate.ts`，vs v6-contract
执行器）；<700 局不得用两腿互比下结论（单腿单检查点差异可达 ~18pp）；两腿同配方 = 2 种子，
判决看「两腿都 LCB>0」，部署候选取 700 局面板上配对差更大者并记账。

**代价**：本机 rollout 是两腿共享的 CPU 瓶颈 —— 并行会让单轮采样变慢，换来 GPU 排队更满。
若两腿仍填不满 GPU，下一步才是加第三腿或提高 `seed_rotate`（样本量变化 = 新实验）。

**被否决**：平行腿改 lr/α（未预注册的超参 A/B，混淆 G3）、直接开第三腿（先看两腿稳态）。
决策 → DECISIONS §2026-12-01-p4c-option-low-parallel-arm。

---

## §188 P′-4c option-low replay 语料：只传 replay 帧 + 标签，payload 19MB → 4–5MB（2026-12-01）

**结论**：option-low 线接入 `corpus_fmt='replay'`。导出器只落 `replay.json`/`replay_meta.json` +
10 张非 obs 标签；worker 侧复用 `tools/sim/replay-to-shard.ts` 从 replay 重建 obs/scalars/extra。
同 `(stage, seed)` full vs replay 重建**逐字节相同**（identity 主判），传输体积 19MB → 4–5MB
（用户实测 87KB/s：下载 ~4 分钟 → ~50–60 秒）。

**契约**

| 面 | 内容 |
|---|---|
| 导出器 | `--corpus-fmt replay`（另收 `--code-sha`）；`obsHash`/`tickHash` 校验与 per-tick 同规 |
| replay_meta | `version=1`、`corpus_fmt='replay'`、`mode='option-low'`、`k=1`（每 tick 决策，不写 decisionTicksList）、`nSamples=ticks`、`obsHash` |
| 标签 | `option_ctx / a_exec / a_low / mu_old / lp_head_old / value / metrics / done / dt / mask`；`option_ctx` 回放不可恢复，必须当标签 |
| 清单 | `common.shard.option_low_replay_shard_files()` = 13 项去 obs/scalars/extra + replay 两成员；判据顺序 option-low+replay 先于纯 option-low |
| 装载 | 转换器自判 `mode='option-low'` / `a_low.npy` / `collector='OPTION-LOW-RL'`；标签行数 + metrics `[N+1]` 校验 |
| 闸门 | `worker/cmd.py` 与 per-tick/intent 同形：`not node_side` + `args.corpus_fmt=='replay'`；`course_modes` 解除禁令 |

**纪律**：`scalars`/`extra` 保持 f32，**不得**加入 f16 白名单（f16 只用于 lp 类字段；replay/full
精度不等价是 `shard.py` 的既有教训）。语料表示变化 = 新实验（§15.5）：新 `--out`/`--traj`，
不得跨改动续跑；旧 full 语料与 replay 语料不得混包（`payload_slim` 按 `corpus_fmt` 拒混）。

**测试**：`tests/sim/export-option-low-rollout-replay.test.ts`（文件集 + 自洽 + 逐字节 parity）、
`nn-training/tests/worker/test_option_low_shard.py`（清单 + validate_result 接收面）。

**决策** → DECISIONS §2026-12-01-p4c-option-low-replay-corpus。

---

## §187 P′-4c G3 it1：低层头一次更新练崩（−41pp）→ 新实验 `hier-option-low-lr1e5`（2026-12-01）

**结论**：`hier-option-low` it1 的 PPO 更新把策略练崩，判失败；换新课程 `hier-option-low-lr1e5`
（唯一改动 `lr 1e-4 → 1e-5`），从 warmstart 重新起跑。旧课 it1 权重归档留证，坏语料删除。

**证据链**

| 读数 | 值 |
|---|---|
| it1 PPO（aistudio-c，330185 samples / 4 epoch） | `kl=0.0722`（target_kl=0.02 ×3.6，`early_stopped=true`）、entropy=0.4266、clip_fraction=0 |
| it2 rollout（it1 权重，不同 seed） | winRate **24.3%**（it1 语料时 61.4%） |
| 140 局同 `(stage,seed)` 配对（it1 权重，α=0.5） | exec **57.86%** vs low **16.43%**，**−41.43pp**，McNemar p≈0 |
| 行为画像 | shots 73.9 vs 56.2（+31%）、kills 10.86 vs 16.26（−33%）、ticks 4207 vs 4084 |
| 权重变化 | `low_head` 范数 0 → **1.29**（absmax 0.042）；主干参数变化 ≤0.6% |

**归因**：Adam lr=1e-4 × 323 chunk ⇒ 单参数累计步进 ≈0.03；一个 epoch 内 KL 冲到目标 3.6 倍
才 early stop。α=0.5 让一半概率质量交给已偏移的头，执行器行为被覆盖（多开枪少击杀）。
主干几乎没动 ⇒ 问题在头与更新幅度，不在 warmstart 特征。

**处置**：新课程 `hier-option-low-lr1e5`（新 out/traj，§15.5）；`epochs=4 / mb=1024 / α=0.5 /
奖励 / 语料口径`全不变（单变量）；G3 判据不变（700 局配对 vs v6-contract，LCB>0）。
被否决：续跑坏语料（复合污染）、同时改 α、先冻结主干（主干不是崩因）。决策 →
DECISIONS §2026-12-01-p4c-option-low-it1-collapse-lr1e5。

**附加修复（opt delta 的多余整节点）**：旧课 it2 的 job 在 kaggle（torch）上跑到 epoch 1
（kl 0.0346，同样 target_kl 早停）后，回传 opt delta 被 `state.36.step` 判「基准里没有」拒发。
根因：it1 的 opt 由 Paddle 侧投影成稀疏节点（36..41 = option-low 不用的 move/fire/hold 头
没有累加器），it2 的 torch `_ppo_save` 调 `densify_opt_state` 给所有参数补了**恒零**节点。
修法：`pack_opt_delta` 对「基准里没有的整节点」做 vacuous 投影（step/exp_avg/exp_avg_sq 全零
⇒ 丢弃并打一行；动量非零 ⇒ 仍拒发），与 2026-11-30 的反向规则（delta 缺节点按基准保留）
对称；新增 3 条用例（恒零丢弃 / 动量非零拒发 / 半截拒发）。

---

## §186 P′-4c G3 开跑现场四修：本机 rollout / 行宽字段名 / reward-only 语料 / traj 对齐（2026-12-01）

**背景**：§185 把链路接通后，`hier-option-low` 实际开课连撞四道墙；全部修完 PPO 才真正开跑
（本机 torch worker，`ppo_option_low`；Paddle 双生同签待节点上线）。

| 现象 | 根因 | 修法 |
|---|---|---|
| 开课体检 `mode: Value error` | `RLConfig._mode_valid` 白名单漏 `option-low` | 白名单放行（`worker/config.py`） |
| 70 局全部确定性 400 `targetMode=defense 只支持 kind=intent` | sampler-agent 没有 option-low 腿，且 `fetch_task` 一轮只能带**一层**权重 | `dispatch._ping_gate` 对 `option_low_rollout` **整轮纯本机**（`build_rollout_cmd` 已拼 `--option-weights`）；PPO 仍在 hub 队列 |
| 发布时 70 shard 全被「行宽版本不符（缺字段）」剔除 | 导出器 manifest 写 `metricsVersion`，发布端/装载器都读 `metrics_version` | 改 snake_case（`export-option-low-rollout.ts` 两处） |
| worker `[ppo_option_low] no option-low shards` | wire-diet 打包把 `metrics.npy` 换成 `reward.npy`；option-low 发现器仍硬要求 metrics | 发现改 `need_any=(metrics,reward)`；装载加无 metrics 字段表 + `reward_meta` 血缘校验（`option_low_shard.py`，`np_core._reward_from_npy` → 公开 `reward_from_npy`） |
| job 发布成功但 `status 404`（60s 后判丢） | 课程 traj 写成 `tmp/hier-option-low-g3`；hub 只发现 `tmp/<课程名>` + 开课标记 | `traj/out` 对齐 `tmp/hier-option-low`（隔离靠新课程名，不靠换 traj） |

**首轮读数（it1，本机采集 70 局 / 4 分钟）**：winRate 0.614–0.629（classic35/hard/defense，
seeds 0-3 rotate），309–330k samples；`ppo_option_low` 4 epoch × 323 chunk（mb=1024）。
奖励走 wire-diet `fmt=reward`（hub 按课程公式算、worker 校验血缘后直读）。

**it1 结果（2026-12-01 13:10）**：job `3a8574d2…` 由远端 GPU worker **aistudio-c** 认领，
104s 完成（330185 steps / 323 chunks，kl=0.0722、entropy=0.4266），权重落到
`tmp/hier-option-low/weights.json` 并归档 `nn-training/weights/hier-option-low/hier-option-low.it1.20261201-131056.json`。
训练器告警 `kl=0.072 > 0.04（policy drifting fast; consider lower lr/epochs）`——进入 it2 观察。
**用户口径（2026-12-01）**：本机无 GPU，agent 不得开本机 worker；PPO 只等远端 GPU/Paddle
节点认领（本机 worker 只能由人在控制台启动）——已写入 AGENTS §5。

**it2 首跑（2026-12-01 13:23）**：job `f8ee5d81…` 被 **kaggle-c（cuda-dp 双 T4）** 认领，
`AttributeError: 'DataParallel' object has no attribute 'forward_option_low'`（前向直接打在
DP 外壳上）⇒ 5 连败 aborted。修法：`forward_mixture` 先用 `unwrap_module` 剥壳再取
`forward_option_low`（与 `_torch_artifacts` 同一条 2026-11-20 口径），回归用例
`test_forward_mixture_unwraps_data_parallel`。⚠ 远端 worker 的 Python 代码来自 trainer
**启动时打包的 code.zip**：修完必须重启 trainer 重新打包，且远端 notebook 需重启才会再拉；
单卡节点（aistudio-c）不受影响。

**门禁**：`tests/trainer/test_rollout_dispatch_resilience.py` 增 option-low local-only 用例；
`tests/worker/test_option_low_shard.py` 增 reward-only 装载用例；上述用例与本文件相关用例全绿。

---

## §185 P′-4c G3 训练链接线：option-low 进远端 Paddle PPO（2026-12-01）

**目标**：把 `mode=option-low` 从「P3 本机一次性 pilot」升级为常驻/远端训练链——控制台开课
→ `export-option-low-rollout.ts` 产 per-tick shard → hub 发布 PPO job → 远端 worker
（torch 或 Paddle 双生）更新低层 head → 产物回到 `tmp/hier-option-low/weights.json`。

**核心改动**

| 面 | 落点 |
|---|---|
| 数据装载（框架无关） | `worker/ppo/option_low_shard.py`：`pack_inject` / `load_episode_from_shard` / `load_episodes_option_low` / `chunks_from_episodes`（从 torch 模块搬来，torch/paddle 共用） |
| Paddle 双生 | `worker/ppo/option_low_paddle.py`：混合 log μ（与 torch 同式）+ `ppo_update_option_low`（复用 `engine_paddle` 的 Backend 钩子） |
| 训练核分派 | `remote/train_common.py`：`OptionLowApi` 注入端口、`load_ppo_data` option-low 分支（奖励从 `reward_context` 取课程公式）、`torch/paddle_option_low_update`；`remote/train_core.py` 两核各一行调用 |
| 红线 | `common/manifest.py` / `remote/job_shell.py` / `worker/config.py` 放行 option-low；`worker/modes.py` 注册后端与 `option_low_rollout` flag |
| 发布面 | `ROLLOUT_SCRIPTS` 加导出器；`build_rollout_cmd` 的 option-low 分支（`--option-weights` + `--weights` 两层）；课程键 `option_weights` |
| 课程 | `hier-option-low.jsonc`：正式预算（iters=0 / 48h / seed_rotate=2 / eval_every=0）、`option_weights` 指向上层 `hier-option-def it408` |

**口径**
- **奖励**：shard 只落 `metrics.npy`（每 tick 一行 + 终局行），Φ/奖励由课程公式在装载期现算；
  没有 `reward_fn` 就响亮拒收（不静默用 0 奖励训废轨迹）。
- **α**：首版固定 0.5（torch/paddle 同一常量；`OptionLowUpdateSpec.alpha` 是第二段实验入口）。
- **D14**：导出器暂未写 `corpus_fp` ⇒ 装载校验回退 `course_fp` 逐字比对（与 legacy shard 同规）。
  若后续要语料语义血缘，给导出器补 `--corpus-fp` 即可（不阻塞 G3）。
- **eval**：课程 `eval_every: 0`；G3 的干净门是 `tools/sim/eval-option-low-gate.ts` 的 700 局配对。

**门禁**：nn-training `tests/worker` **1939 通过 / 3 POSIX skip**；`tests/{remote,biz,common,trainer}`
**4077 通过 / 1 skip**；`bun run check` 绿；`remote/train_core.py` 回到 <1000 LOC（option-low 段
抽进 `train_common`）。

**未做（G3 判决本身）**：700 局配对需先有训练后的权重；链路 smoke 只验证「能装、能跑、KL/entropy
正常」。训练读数与 G3 结论另开条目。

---

## §184 P′-4c P4 后续：玩家「拒转不开火」落地 —— legacy 执行器 341→388（+6.71pp），God-AI freeze 不变（2026-12-01）

**改动**：`SimulationCombat.tryFire` 在 `applyTurnCooldown` **拒绝**且 `tank.isPlayer` 时直接
返回（不再把子弹沿旧朝向打出）；敌人保持旧行为（抑制敌方侧射会改任务侧难度，另议）。

**700 局配对**（classic35 / hard / defense / seeds 2000000001-20，同 §183 协议）：

| 臂 | 胜 | Δ vs 旧 | shots/局 | kills/局 | ticks/局 |
|---|---:|---:|---:|---:|---:|
| 旧 legacy exec | 341 (48.71%) | — | 60.0 | 15.15 | 4257 |
| **新 legacy exec** | **388 (55.43%)** | **+6.71pp** | **56.1** | **15.85** | **4088** |
| v6-contract 对照 | 388 (55.43%) | +6.71pp | 56.1 | 15.85 | 4088 |

- 新 legacy 与 v6-contract 对照**逐项同读数**（shots/damage/kills/ticks 全同）⇒ 旧输入路径与
  v6 契约收敛；后续无需再区分「legacy vs v6」基线。
- **God-AI freeze 不变**：`bun run freeze:check` → `FROZEN-SIGNATURE OK`（A2 早已在
  `GodAIInput.isFiring()` 层覆盖玩家；本次改的是 `tryFire` choke point，对直接 God-AI 行为无差）。
  受影响的只有绕过 A2 的 wrapper（hier-option/intent 执行器）与人类原始输入。
- **重标的金标**：`tests/fire-facing`（拒转不再产弹）、`tests/godai-turn-commit-fire`（gate OFF
  也 0；A2 仍是 guards 的门）、`tests/sim/metrics-v11-hotlane` 采样链金标
  （s1s14 **38/98**、s0s13 0/0、s2s5 **87/27**；s2s11 的 lane 归零后换例）。
- **影响/边界**：玩家所有输入（人类 / GodAI / wrapper）统一；敌人不变。旧 replay 语料若含
  「玩家拒转开火」帧将不再逐 tick 复现（frame schema 不变，但引擎语义变了）⇒ 旧 replay 语料
  不可与新引擎混用，训练/评估需要新语料或重录。
- **机制**：被拒转向的那一发消耗开火冷却、身体却没转，推迟下一发有效射击
  （shots −6.5%、shots/kill −10.6%、kills/千拍 +9%）。

---

## §183 P′-4c P4-G1：α=0 **零训练等价** 700 局 341 vs 341、strict mismatches 0（2026-12-01）

**口径**：`tools/sim/eval-option-low-gate.ts` 每个 (stage, seed) 跑两臂：`hier-option`
（冻结 def it408 执行器）vs `option-low`（执行器 + option-conditioned 低层 head + μ 采样）。
classic35 / hard / defense / seeds 2000000001-20 / 35×20 = 700 局；两臂同 seed、同 God-AI
RNG 种子、同 stage 解码。门禁强制 `NN_NATIVE=0`（两臂同后端：worker 首用 attestation
可能在第一条腿中途从 native 降级到 wasm，差 ~1 ulp 就足以分叉）。

| 项 | 值 |
|---|---:|
| exec 胜 / low 胜 | **341 / 341**（48.71% / 48.71%） |
| 只 exec / 只 low | 0 / 0 |
| strict mismatch（outcome/ticks/kills/enemyHits） | **0** |
| McNemar p | 1.00 |
| 墙钟 | 189s（8 workers，wasm） |

- 341/700 同时命中 def it408 的历史锚点（P′-4a 2100 局队列里的同池读数）⇒ 评估协议与关卡
  解码没有漂移。
- **逐 tick 严格版**：`tests/nn/option-low-executor.test.ts` 在 stage 0 上 lockstep 跑 300 tick，
  每 tick `worldTickHash`（含 world.rng/地形/全部实体）完全相同；α=1 时采样路径确实偏离。
- 实现要点：α=0 走 **legacy** 输入契约（`usesHoldFire3()=false`，hold=1 ⇒ `dir=null`）。
  v6 路径在「转身被冷却拒绝」时会跳过本拍开火，与执行器 legacy 语义不同 ⇒ 若 α=0 也走 v6，
  700 局里能测出 264 处 strict mismatch（首次复现即本门的价值）。

**G2（冻结 head α=0.5，700 局）：341 → 395（48.71% → 56.43%，+7.71pp，McNemar p=0.0022）PASS（下界门）。**

**归因（关键）**：+7.7pp **不是低层 head 的功劳**——

- **v6-contract 对照臂**（`--force-v6 1`：α=0、**不构建/不运行低层模型**，只把执行器动作经
  v6 hold/fire3 契约施加）：700 局 **341 → 387（+6.57pp，p=0.0057）**。
- G2 低臂 vs 该对照臂逐 (stage,seed) 配对：**154 vs 146（p=0.69，无差异）** ⇒ head/采样贡献 ≈ 0。
- 差异来源是 **v6 输入契约**：`fire=2` 在「转向被 turn cooldown 拒绝」时跳过本拍开火
  （legacy 会朝旧朝向打出一发侧射）。这是 24 动作空间的契约效应，与 option conditioning 无关。
- **G3 必须换基线**：预注册的比较对象改为 **v6-contract 执行器**（α=0 + forceV6），否则
  训练收益会把 +6.6pp 的契约优势记到 head 头上（AGENTS §15.5：新基线 = 新实验/新预注册）。
- 同 seed 双跑、两臂同后端（`NN_NATIVE=0`）已由 G1/对照臂的确定性读数覆盖；G2 的
  onlyExec=123 / onlyLow=177 是**系统性**差异，不是采样噪声。

**机制定位（hold-null 消融，700 局）**：v6 契约里「hold=1 ⇒ turn-only + `lastActionHold`
观测」这一半也被去掉（hold 拍改回 `dir=null`/`holding=false`，与 legacy 同观测量），
只保留「非空移动拍的 v6 开火门」：

| 臂（700 局） | 胜 | Δ vs exec | p | shots/局 | kills/局 | ticks/局 |
|---|---:|---:|---:|---:|---:|---:|
| legacy exec | 341 (48.71%) | — | — | 60.0 | 15.15 | 4257 |
| v6 全契约 | 387 (55.29%) | +6.57pp | 0.0057 | — | — | — |
| **v6 hold-null** | **388 (55.43%)** | **+6.71pp** | **0.0051** | **56.1** | **15.85** | **4088** |

- hold-null 与全 v6 的胜场几乎相同（388 vs 387）⇒ **hold/turn-only/`lastActionHold` 观测 ≈ 0**；
  剩余且唯一的差异是 **v6 开火门：请求转向被 turn cooldown 拒绝时跳过本拍开火**。
- 效率读数：shots **−6.5%**、shots/kill **3.96 → 3.54（−10.6%）**、kills/千拍 **3.56 → 3.88（+9%）**、
  ticks **−4%**。机制解释：legacy 在被拒转向的那一拍仍会开火，这一发消耗开火冷却、身体却没转，
  推迟了下一发有效射击；v6 跳过它 ⇒ 同样时间打出更少但更有效的弹。
- 这是**执行契约层的收益**，与 option conditioning / 低层 head 无关；G3 的对照臂必须是
  v6-contract 执行器，否则会把这份契约收益记到 head 头上。

---

## §182 P′-4c P3：option-low 常驻训练未接线，**一次性腿 pilot 跑通**（2 局 / 1600 样本；kl≈0 证明 μ_old 同源）（2026-12-01）

**范围**：P′-4c（option-conditioned 低层 head）的 **P3 pilot**。交付的是训练机器，不是机制判决：

- 后端 `worker/ppo/option_low.py`：24 联合动作的 PPO，行为分布
  `μ=(1−α)·one-hot(a_exec)+α·π_head`；`run_ppo` 的 `LossTerms.forward` 直接返回 log μ，
  ratio/entropy/KL 全部落在 μ 上。奖励与 per-tick 同规（shard 只落 `metrics.npy`，
  课程公式 `RewardFn` 现算 Φ 后差分），本模块不重写奖励。
- 课程 `curricula/hier-option-low.jsonc`（mode=`option-low`，`enabled=False`）+ 一次性腿
  `worker/scripts/run_option_low_pilot.py`（采集 → 装载 → GAE → PPO → 报告/权重）。
  `run_rl.py` 对 mode=option-low **响亮拒启**（远端 PPO/eval 未接线）。
- 奖励 = **g9-def 核心 10 项子集**（kill/hit/pickup/win/wallKeep/basePressure/damage/death/
  stuck/explore，系数逐字照抄）。P2 采集器没有 aim/威胁几何族，故不引 g9-def 全式；
  ⚠ 因此本 pilot 的胜率/行为读数**不可**与 per-tick 队列横比，只用于机器验收。

**pilot 读数**（classic35 / hard / defense / 2 关 × 800 tick；mb=256；epochs=2；lr=1e-4；α=0.5）：

| 项 | 值 |
|---|---:|
| 样本 / 局数 | 1600 / 2（均 timeout） |
| 奖励均值 / 样本 | −0.0530 |
| μ_old 均值 / a_low=a_exec | 0.9865 / **0.9912** |
| epoch1 KL / epoch2 KL | **0.0000** / 0.0001 |
| entropy（μ） | 0.0494 |
| policy / value | +0.0138 / 1.131 |
| gnorm（裁剪前） | 14.57（`clip_grad_norm_` 上限 1.0） |
| low_head 范数 | 0 → **0.0720** |

**判读**：
- **epoch1 KL≈0 是机器验收的核心读数**：行为数据由同一份零 head 权重采样，训练侧用
  `a_exec + α` 重算的 μ_new 与落盘 μ_old 逐样本同源 ⇒ 混合物 logp/ratio 没有 train/serve
  漂移（P′-4b 的失败点正是这条对不上）。
- 2 epoch 后 KL 仍 4.3e-5、head 范数 0.072 ⇒ 策略在动但极小；α=0.5 + 零 correction 的
  非执行器探索质量只有 ~0.9%，1600 样本远不足以学出行为差异。**本读数不支持任何
  「机制有效/无效」结论**。
- gnorm 14.6 ≫ 1.0：value 头（ret 已归一，初损≈1）贡献主导；后续若长期如此，先查
  value 学习率/裁剪，而不是加机制。

**下一步（P4 门）**：G1 零训练等价（α=0 700 局 vs hier-option）→ G2 混合 sanity
（冻结 head α=0.5 不低于执行器−3pp）→ 足够样本的 PPO 训练 → G3 700 局配对。远端 Paddle
双生与 eval_m1 接线在此之前不做。

---

## §181 P′-5 entity vs `5ctl` it600：700 局配对 **385 vs 384（+0.14pp, p=1）**；两臂均比 def +6.3pp（2026-12-01）

**口径**：两课都到 it600 并停课（`offline_result ... complete, end_it_reached`）。前半段 live
（5：215×140 局；ctl：224×140 局），后半段 `offline_backfeed`（每 iter 280 局）⇒ 有效局数
**137.9k vs 136.6k（差 0.9%）**，同起点（def it408 + entity_out=0）、同 PPO 预算、同
`paired_rotate_seed=20261130`。700 局筛查 = classic35 / hard / seeds 2000000001-20，同
`eval-course-ckpt --no-dist`，逐 (stage,seed) 配对。

**700 局配对结果**
| 对比 | 胜率 | 配对差 | McNemar |
|---|---:|---:|---:|
| w5 | **385/700 = 55.00%** | — | — |
| w5ctl | **384/700 = 54.86%** | — | — |
| w5 vs w5ctl | — | **+0.14pp** | p=1.00 |
| w5 vs def it408（341/700=48.71%） | — | **+6.29pp** | p=0.0142 |
| w5ctl vs def it408 | — | **+6.14pp** | p=0.0160 |

- **entity 与对照打平**；两臂对 def 的 +6.1~6.3pp 几乎相同 ⇒ 600 轮的增益来自**训练量/offline
  数据**，不是 entity 机制。700 的 95% CI 约 ±4.7pp，不能排除 <4.7pp 的真实小收益；若要
  排除 +3pp 需 2100。
- 机制差异（700 局均值差，w5−ctl）：kills **+0.52/局**（CI −0.01~+1.04）、
  playerHits **+0.134/局**（CI +0.049~+0.219，显著）、playerDamageTaken **+28.5/局**
  （CI +8.1~+48.9，显著）、threatTicks +39.9（显著）、ringIntrudedCum −0.13（不显著）。
  ⇒ entity 更偏「多杀/守环」，但**玩家挨打更多、受威胁时间更长**；胜负互补成平局。
- 350 局 in-loop it600 同样 193/350 vs 193/350（55.14% vs 55.14%）；ring_intr 4.17 vs 4.39、
  ring_ttk 133.5 vs 147.3（entity 更好），phits 1.46 vs 1.26（entity 更差）。
- 60 个 in-loop 评估点：`5−5ctl` 均值 −1.85pp（5 领先 18/60）；live 段 −2.55pp、offline 段
  −1.67pp、last20 −1.44pp、last10 **−0.71pp** ⇒ 早期对照优势已收窄到噪声内，但未反转。

**entity 分支确实在学**：it0 → it600，`entity_out` 范数 0 → **1.49**；`entity_q` 11.33→14.13
（+25%）、`entity_k` 11.52→13.55（+18%）、`entity_embed2` +9%。所以“没学到”可以排除。

**算力/运维**：live 段两课并行（20.9 / 22.0 it/h）；offline 段**串行**——ctl 23:33 切
backfeed 并在 03:04 跑完，5 在 23:33→03:06 有 **3.5h 无 iteration 的等待**，随后 03:06→06:36
跑完（109.7 it/h）。若要两腿全程并行，需让两边的 offline backfeed 同时就绪。

**判读**：P′-5 entity 在 600 轮/700 局口径下**没有胜率增益**，只是与对照等价；若门要求
明确正收益，应判 entity 不通过（或只作守环表征候选）。不建议为 entity 单开 2100；若要确认
“两臂对 def 的 +6pp 训练量增益”，可跑 2100/new40。

## §180 P′-5 entity vs 并行对照 `5ctl` 中途观察（it142，2026-11-30）

**口径**：两课同起点行为（entity_out=0 ⇒ it0 与 def it408 逐位一致）、同 PPO 预算、
同 `paired_rotate_seed=20261130`、同 140 局/轮；`5` 有 17×16 entity tokens，`5ctl` 无。
训练分布为 classic35 新 seed；评估为 `a-fixed`（stages 2000-2034 × 10 seeds = 350 局/点）。
`eval_summary.delta` 的 0.723 是旧 ENT 基线，**不是**本课 it0，不能当“退步”读。

**算力**：两课各 141 iters / 4.95 h = 28.3 it/h（127 s/iter）；单课 def/3x4 历史为
21.3 / 21.1 it/h（169–171 s/iter）⇒ 每课 +33%，合计 56.6 it/h ≈ 2.67× 单课。
云 PPO 每课 57–61 s/iter，两课交叠；本机承担 107–132/140 局，云 8–33 局；slots 18–30。

**稳定性**：两端 KL 0.002–0.005、entropy 1.48–1.51、value 0.36–0.47，无 halt/kl break。
`5` 的 `entity_out` 权重范数 0 → 0.993（embed/q/k/v 范数 +1–5%）⇒ entity 分支在学，不是死支路。

**配对读数**：
- 训练 rollout it141（140 局同 (stage,seed)）：`5` 60 胜 / `5ctl` 66 胜（42.9% vs 47.1%），
  McNemar p=0.53；it142 训练胜率 `5` 49.3% vs `5ctl` 42.9% ⇒ 训练分布上无稳定差异。
- 评估 it140（350 局配对）：`5` 167 胜（47.71%）vs `5ctl` 194 胜（55.43%），
  only-5=51 / only-ctl=78，McNemar p=0.0217（未校正）；score diff −0.055（95% 正态 CI −0.100~−0.009）。
- 14 个评估点：`5−5ctl` 均值 **−2.67pp**（sd 4.22；`5` 仅在 3/14 点领先），naive 配对 t
  p≈0.03、CI −5.1~−0.2pp；点间自相关 + 多重观察，未校正前只能算“倾向”。
- 同面板参考：def 40 个评估点均值 44.54%（sd 6.34，max 54.57），3x4 均值 42.71%；两臂均高于
  def 均值，但 `5ctl` 更高；`5` 的 ring_intr 4.554 / ring_kill 0.211 vs `5ctl` 4.371 / 0.226
  （it140）⇒ 当前对照在守环瓶颈上更好。

**判读**：训练分布打平、评估面板对照领先约 2.7pp，倾向“entity 暂未转化为泛化收益/可能轻微
过拟合 classic35”；但 142 iters 太早、评估点少且自相关，**不构成关机制判决**。
下一步：两课继续到预注册 it300；it300 用 `eval-course-ckpt` 700 局筛查（`5` vs `5ctl`
同池），仍落后则关 entity、下一机制另开新实验，不在本 run 中途改超参。

## §179 P′-4b 三臂门（零训练）：residual 41.86% / policy 36.14% / executor 48.71%，未过（2026-11-30）

**口径**：classic35 / hard / 3 命 / 0★ / 20 敌 / 36000 拍；seeds 2000000001–2000000020（700 局）；
逐 (stage,seed) 配对。executor = `hier-option-def.it408`；policy = 现有 per-tick
`tmp/p4a-pertick-weights/weights.json`；residual = 两者按 α=0.5 动作级混合
（`HierOptionResidualExecutor`，q_executor = 执行器当拍动作的 one-hot）。

| 臂 | 胜率 | vs executor 配对差 | 95% LCB | McNemar 单侧 p |
|---|---:|---:|---:|---:|
| executor | **48.71%** | — | — | — |
| residual α=0.5 | 41.86% | −6.86pp | −10.86 | 0.9975 |
| policy | 36.14% | −12.57pp | −19.00 | ~1.0 |

**判决**：三臂门未过（plan §9.7：三臂正收益；否则关 residual）。现有 per-tick 策略是全局策略，
不是 option-conditioned residual；把它当 π_residual 混合会显著拉低 executor。按 plan 关 residual；
不据此否定 b0/b1 headroom，但若要再试，必须新建 option-conditioned 低层头 + 混合物 logp/μ 的
新实验，不能把这次零训练门当训练结论。

**复现**：`tmp/p4b-arms/{executor,policy,residual-a50}-700.jsonl`、`residual-vs-executor.json`、
`policy-vs-executor.json`；executor 臂与 `hier-option` 逐局一致（341/700），单测
`tests/nn/hier-option-residual-executor.test.ts` 钉住 executor 同路与同 seed 确定性。

## §178 P′-4a 2100 确认：def 47.57% / 3x4 43.48% / per-tick 38.05%，def 主臂（2026-11-30）

**口径**：classic35 / hard / 3 命 / 0★ / 20 敌 / 36000 拍 / 原版砖环；35 关 × 60 seeds = 2100 局；
同工具 `eval-course-ckpt --no-dist`，逐 (stage,seed) 配对。700 局只是筛查；本节是正式确认。
候选 = `hier-option-3x4.it406` / `hier-option-def.it408` / per-tick `tmp/p4a-pertick-weights/weights.json`。

**结果（2100 局）**

| 候选 | 胜率 | 对 per-tick 配对差 | 95% LCB / UCB | McNemar 单侧 p |
|---|---:|---:|---:|---:|
| per-tick | 38.05% | — | — | — |
| 3x4 | 43.48% | +5.43pp | +1.24 / +9.57 | 8.8e-5 |
| def | **47.57%** | **+9.52pp** | **+5.00 / +14.24** | 4.6e-11 |

- def vs 3x4：**+4.10pp**，LCB **+1.52** / UCB +6.76，McNemar p=0.0028。
- 700 子集（seeds 1-20）：3x4 +8.86 / LCB +3.43；def +12.57 / LCB +6.29；def−3x4 +3.71 / LCB −0.14（700 分不出）。
- 新 40 seeds（21-60）：3x4 +3.71 / LCB **−0.64**；def +8.00 / LCB **+3.71**；def−3x4 +4.29 / LCB **+1.21**。
  ⇒ 3x4 的正收益主要来自 700 子集，新 seeds 不显著；def 在新 seeds 仍稳，def 的优势不是 700 过拟合。

**P′-4a 门**
- A 正收益（前提）：P′-2a +25.5pp / LCB +20.4，已过。
- top-1：option3 probe 0.8375 ≥0.65；IB/HOLD recall 0.664 / 0.528 >0，未坍缩（按预注册 probe 判据）。
- 对 per-tick：3x4 LCB +1.24 >0；def LCB +5.00 >0；两者都过「正收益」；非劣边距 −3pp 更不用说。
- 结论：**P′-4a 合格；def 为主臂，3x4 留控制/消融**。3x4 在 new40 的 LCB −0.64 是报告 caveat，不改变全 2100 的预注册读数。

**部署槽位（诊断，不是预注册坍缩判据）**
- 3x4 slotWindows [105508, 138128, 1, 37485, 3284, 0]（HUNT_break 48.6%、HOLD 1.2%）。
- def [83217, 170239, 452, 26067, 5856, 0]（HUNT_break 59.6%、HOLD 2.0%）；`enemyTargetWindows=20135`、`targetLost=1721`（8.5%）。
- 贪心仍偏科；按预注册 probe recall 不坍缩。若要把「槽位占比」当门，得新开预注册，不能事后改判据。

**下一步**：P′-4b 低层 residual（b0/b1 headroom 已在 P′-2b 确认）；P′-5 后置。3x4/def 不再续跑 800。

## §177 intent 的 Paddle 双生落地：IntentNet twin + 单头 PPO + 三步 parity（2026-11-29）

**背景**：此前 intent 线在 Paddle 环境被 `remote/train_core.py` 在 import paddle 前
响亮拒收——`IntentNet` 只有 torch 实现，`engine_paddle` 只覆盖 per-tick 的
move/fire(/hold) 三头。用户要求把工程缺口补齐。

**新增四块**
1. `worker/models/intent_arch.py`：intent 维度 SSOT（8/6 + injectDim）+ `read_intent_arch_spec`
   显式门。`arch.kind != "intent"` / `intentDim ∉ {8,6}` / `injectDim != dim+1` 全部拒收。
2. `worker/models/intent_net_paddle.py`：复用 `student_paddle.StudentNet` 主干，追加
   intent(8/6)/enemy(5)/anchor(16)/value(1) 四头与 `forward_rl`；权重 JSON 键名/形状
   与 torch `IntentNet` 逐一对应。
3. `worker/ppo/intent_shard.py`：字段表 / `load_intent_shard` / 变步长 GAE /
   `load_episodes_intent` 的框架无关实现；torch `worker/ppo/intent.py` 改 re-export，
   历史 import 面与数值不变。
4. `worker/ppo/intent_paddle.py`：`IntentUpdateSpec` + 单头 PPO（masked log-softmax /
   clip / entropy / value / warmup / kickstart KL / target_kl 早停 / ckpt / PPORng），
   算子全部走 `worker/ppo/backend.py::Backend` 的 Paddle 表，不 import torch。

**接线**：`remote/worker.py::_intent_api_for` 按 backend 装配 torch / paddle；`train_core.py`
的 Paddle 路径按 `policy_mode` 选模型模块，`paddle_intent_update` 走注入 API；per-tick
Paddle 路径与 torch 路径均逐字节不变。

**数值对账（paddle 3.3.1，本机）**
- `intent-fixture`（torch）：同权重 / 同 chunk / 同 RNG 一步。
- `intent-check`（paddle）：多次运行 `fwd ≤6.8e-6`、`stats ≤5.9e-6`、`after ≤1.2e-5`。
- `intent-verify`（torch 读 Paddle 写出的权重）：`fwd_rel ≤6.3e-7–5.9e-6`（tol 1e-4）。
- 定向测试：arch 门 3 例、单 epoch 更新 2 例、同权重前向 1 例全绿。
- `nn-python-gate`：ruff + mypy(1135 文件) + pytest **7171 passed / 13 skipped**。

**边界**：XLA/TPU、DataParallel 仍拒收；2026-11-30 已在 AI Studio V100 32GB 实测
（PPO p50 42.5–44.4 s/job，见 `docs/nn/training-stack.md §83`），显存峰值未打点、16GB 档未测。决策 →
`DECISIONS.md §2026-11-29-paddle-intent-ppo`。

## §176 intent 逐局评估行收口：删掉两道白名单，统一走 `eval_row`（2026-11-29）

**现场**：`plan/intent-course-full-metrics.plan.md` 上线后，`hier-option-3x4/it103` 的
rollout 逐局画像有 42 键，但 eval 侧 `eval_log.jsonl` 的逐局行仍没有
`idleTicks` / `wallPressTicks` 等 v8–v14 读数，dashboard 行为面板显示 `—`。

**根因（两道漏斗）**：`tools/sim/eval-course-ckpt-worker.ts:249/279` 已把这两列写进
逐局 JSONL；`trainer/eval_m1.py::parse_eval_course_jsonl` 重建 `per_game` 时只保留约
20 键；`worker/eval_ingest.py::m1_game_row` 又把 20+ 列硬写成 `None`（docstring 明写
「不接 v10/aim-dodge」）。per-tick 轨只有 `worker/eval_rows.py:492::eval_row` 一个
行构造点，m1 轨等于造了第二份 schema 真相。

**改动**：`parse_eval_course_jsonl` 改为整行透传 + 只补 `stage`/`seed` 规范键与
`ok`/`win`/`cleared` 判据形态；`m1_game_row` 委托 `eval_rows.eval_row`，`policy`
由调用方按权重覆盖，`targetMode` / `optionTelemetry` 按需补写。缺键语义与 per-tick
一致（核心列 `None`，v8–v14 族整键省略，0 不当未知），历史行不回填。

**验证**：`test_eval_ingest.py`（全量指标透传）、`test_eval_m1_pool.py`（parse
透传 + stageId 2000+ 原值）；定向 37 pass；`nn-python-gate` ruff + mypy(1128 文件)
+ pytest **7164 passed / 13 skipped** 全绿。决策 → `DECISIONS.md
§2026-11-29-m1-row-single-builder`。

## §175 intent 两课的 it10 评估「跑了但没落账」：stageJson 写错目录 + stdout 前缀污染；it0 基线补接（2026-11-29）

**现场**：`hier-option-3x4` / `hier-option-def` 在 it10 各出现一条 `eval_summary`，但
`games=0 / dropped=350 / close_reason=window`，逐局行 0 条；it0 完全没有基线。

**两个根因**
1. **stageJson 写错目录**：`run_clean_eval::_write_eval_stage_json` 用 `Path(args.out) / 文件名`，
   而 `args.out` 是**权重文件** `tmp/<课>/weights.json` ⇒ `mkdir` 在文件上失败（OSError 被吞）
   ⇒ 恒回落 legacy 面板（`--stages all --seeds 1-N`）。改为 `args.out` 带后缀时取其父目录。
2. **stdout 前缀污染**：本机 worker 的 `[features] native …` 日志落在 m1-eval stdout，纯
   `json.loads(stdout)` 失败 ⇒ `perGame` 整列丢失（summary 有 winRate、逐局行 0 条）。
   新增 `parse_m1_json_stdout`（按 `{"policy"` 定位 + `raw_decode`，忽略尾部日志）。

**it0 基线**
`BaselineEval.weights` 原来只认 `mode=per-tick`，intent/goal 的 bc 基线被挡在门外；
现在 intent/goal 走 `dispatch_eval_bg_m1`（bc 权重、iter=0、同一 eval_stages/eval_seeds），
`eval_log.jsonl` 从课程根目录读（新增 `baseline_summary_landed_at`，不改 per-tick 契约）。

**验证**：`test_eval_m1_pool.py`（weights 文件旁的 stageJson、stdout 前缀提取）、
`test_baseline_eval.py`（intent baseline 走 m1、it=0）；运行中的 trainer 需重启才会加载本修复。

## §174 intent 守家目标变体 `intent_target=defense`：700 局配对筛查 **+3.43pp / LCB +0.57**（预注册通过）；同时修掉 eval-course 的 spawn 期多余 decide（2026-11-29）

**背景**：per-tick 线已被 700 局证明平台化（g11.it580 41.3%，再开 per-tick 课只是烧算力）。
并行 A/B 的唯一变量改为 option 执行器的 target 规则：nearest（控制臂）vs defense（处理臂，
IB 受威胁打「离基地最近敌」+ `targetId` 逐 tick 追踪，HOLD 锚点换到该敌最近的一侧）。
同起点 it391、同 30 拍 replan、同奖励/PPO/样本量；任务侧零改动。

**实现**：`OptionTargetMode`（`src/ai/intent/options.ts`）→ `HierOptionExecutor` → rollout / m1-eval /
`export-eval-game`；课程 `intent_target` → `flat_overrides` → `args.intent_target` → `worker/cmd.py`
（仅 defense 追加 `--target-mode`）；远端 `FetchTaskSpec.target_mode` → `?targetMode=defense` →
sampler-agent（`targetModeSupport` fail-closed）；评估走 `tools/sim/eval-course-ckpt.ts --policy hier-option
--target-mode`（Python `BatchEvalRunner` 池化/集群）。defense 才进 `corpus_identity_fp`，wver 保持权重 sha。

**阶段 0（预注册判据见 `plan/hier-options-prereg.v1.json` `p_def`）**：固定 it391，classic35 / hard /
35 关 × seeds 2000000001-20 = 700 局，nearest 与 defense 各一遍，逐 (stage,seed) 配对：

| 读数 | 值 |
|---|---|
| nearest | 221/700 = **31.57%** |
| defense | 245/700 = **35.00%** |
| 配对差 | **+3.43pp**（def-only 108 / near-only 84） |
| McNemar 单侧 | **p = 0.0483** |
| stage-cluster bootstrap 95% LCB | **+0.57pp**（10000 次，seed 20261129） |
| IB/HOLD replan 窗口 | nearest 14,853 / defense 14,255（≫200 准入线） |
| telemetry | defense `enemyTargetWindows=10,446`、`targetLost=626` |

**判决**：预注册门槛（点估计 ≥+3pp 且 LCB>0）**通过** ⇒ 允许开训练臂
`hier-option-3x4`（nearest）/ `hier-option-def`（defense）。仍属开发点估计（700 局、p 边缘），
训练后必须用同面板重新配对，不许拿本读数当最终结论。

**同时修掉的评估链 bug（关键）**：`export-eval-game.ts` 在 `world.player.spawnTimer>0` / 死亡 /
终局帧仍调 `isStopTick/isFireTick`，`HierOptionExecutor` 因此**多一次 `decide()`**（replan 帧会推进槽/
命令/槽龄）。实测同一 seed 在 **243/700 局**上与 m1-eval `runSimulation` 分叉；修复为只在
`state==='playing' && player.alive && spawnTimer<=0` 时读输入后，逐 tick 对拍零分叉
（`tests/nn/hier-option-executor.test.ts` 新增回归用例）。

**面板不可直接相减（新发现）**：`world.score` 进 obs 标量 26（`obs-encoder.ts`），而 `stageIndex`
改变击杀/通关分（`1.05^index`）⇒ 同一关 `loadStageData(index=0)` 与 `index=si` 会改变策略观测。
`eval-course` 自定义关走 `loadIndex=0`（与训练 `export-intent-rollout --stage-json` 同口径），
历史 m1-eval 内置关走 `index=0..34` ⇒ **31.57% 与历史 35.1% 不可相减**；本次 A/B 在同一
eval-course 面板内配对，结论成立。

**验证**：`bun run check` 绿、`bun run build` 绿、`nn-python-gate` **7157 passed / 13 skipped**、
`freeze:check` **FROZEN-SIGNATURE OK**；`tests/intent-options.test.ts`、`tests/nn/hier-option-executor.test.ts`、
`tests/eval-course-ckpt.test.ts`、`tests/agent/decision-events-taskkey.test.ts`、`nn-training/tests/{worker/test_rl_cmd,
worker/test_inference_rules_course,trainer/test_eval_m1_pool,trainer/test_eval_m1_once,trainer/test_eval_course_once,
biz/test_course_env_override}.py`。nearest rollout 与 HEAD 的 11 个产物哈希全同（同 seed 逐字节基线）。

## §173 intent 课程的评估读数补齐：A 层固定池 + `eval_log.jsonl` 单账本 + 公共 telemetry（2026-11-29）

**背景（= §172 的余波）**：`hier-option-3` 的 391 轮里，训练 rollout 的逐局画像只有
`{stage, seed}` 两键（`export-intent-rollout.ts --pack` 的 manifest 曾是**批次 summary**，
不含逐局字段），干净评估的手搓 summary 只有 4 字段且写进 `training_log.jsonl`——而控制台
（`dashboard/src/server/iters.ts::readEvalSummaries`）、门控趋势（`worker/gate_inputs.py::
read_trend_rows`）与止损（`worker/stop_loss.py`）只读 `eval_log.jsonl` 的 `eval_summary`。
结果：391 轮账本零条 summary，只有 35 局训练 rollout 的 ±7pp 噪声；人工补跑的 70 局面板
（it391）25/70 = **35.7%** 才让「训练一直在进步」第一次可见。

**三条口径（用户拍板）**
1. **抽公共模块**：`tools/sim/rollout-telemetry.ts` 持有 `Telemetry`/`METRICS_DIM`/
   `METRICS_COLUMN_NAMES`/`buildMetricsRow`/`countBaseWall`/`GameTelemetry` 等；
   `export-rl-rollout.ts` 改为 import + re-export（历史 import 面不变），intent 导出器同一口径。
2. **统一进 `eval_log.jsonl`**：`dispatch_eval_bg_m1` 先写逐局行（`write_m1_game_rows`）
   再 `settle_eval_summary`（`wver/games/wins/winRate/outcomes/dropped/course_fp` 全字段），
   `append_row` 补 `baseline`/`delta`/`panel`；不再写 `training_log.jsonl`；
   `read_eval_summary` 先读新账本、回落旧文件。
3. **评估切 A 层固定池**：`run_clean_eval` = 课程 `eval_stages`（2000-2034）×
   `a_eval_seed_list(it, eval_seeds)`（固定池前缀 2000000001…）⇒ 与 per-tick A 面板逐点可比；
   无课程 level 的旧调用落 legacy 面板（`all` × 1-N）并**响亮**记 `panel="legacy"`。

**m1-eval 的 id 语义**：`--stages` 全部 ≥ 2000 ⇒ 自定义关 id 语义（`stageIndex` = 关 id，
必须配 `--stage-json-file`，数组第 i 项 ↔ 2000+i）；否则旧 1-based 内置关位置（逐字节不变）；
混用响亮 `exit 2`。分派 spec 的 unit 带 `stageJson`，`eval_m1_once.plan_units` 原样透传。

**断代**：切点前后的 intent eval 不可混读（stage/seed 空间不同）。历史行保留、不迁移；
新 summary 带 `panel`。首次 A 面板读数 = 部署后下一个评估点（`eval_every=10` ⇒ it400）。

**不做**：93 列 Φ 全套（intent 奖励 `intent-window-v1` 无 Φ 语义；`metricValues` 只发
canonical 可测子集，缺键 = unknown）；不写 `metrics_version`（发布端行宽门会整轮剔）。

**验证**：`tests/sim/rollout-telemetry.test.ts`、`tests/intent-pack-metrics.test.ts`、
`tests/m1-eval-stage-ids.test.ts`、`nn-training/tests/trainer/test_eval_m1_{pool,summary}.py`、
`test_eval_m1_once.py`（stageJson 透传）；`bun run check` 2953 pass、`bun run build` 绿、
dashboard `2253 pass`、`freeze:check` OK。

## §172 hier-option-3 的 **391 轮盲评**：课程 mode 后置把 `eval_at` 烤成空串，`eval_every` 被完全忽略（2026-11-29）

**现象**：`tmp/hier-option-3/training_log.jsonl` 跑满 391 轮，`run_start.args` 里
`mode="intent"`、`eval_every=10`、而 `eval_at=""`，`event=eval_summary` **0 条**、每轮
`eval_join_sec=0.0`。391 轮全靠 35 局训练 rollout（±7pp 噪声）判断，直到人工补跑 m1-eval
才看到 it391 在 70 局固定面板上 25/70 = 35.7%（per-tick 同面板 25/70，init 15/70）——
**训练一直在进步，账本里却没有任何固定面板数据**。

**根因**：`--eval-at` 的默认值在 parser 构造时按**argv** 的 mode 烤死（intent/goal ⇒
`'5,10,15'`，否则 `""`）；课程驱动时 argv 没有 `--mode`，mode 由 `apply_course` 后置，
`apply_mode_flags` 只重算 rollout flag ⇒ args 里留下 `""`；而 `Dispatcher.eval_on_round`
对 intent/goal **只**认 `it in eval_at_set` ⇒ 空集 ⇒ 永不派发。与 6d710339 修的
`intent_rollout` 是同一根因的漏网字段。

**修法**（`trainer/loop_dispatch.py`，唯一解释点）：intent/goal 与 per-tick 一样吃
`eval_every` 两维——`eval_every<=0` ⇒ 永不评估（显式关闭的唯一写法）；`>1` ⇒
`it % N == 0` ∧（无绝对点 ∨ 在绝对点里）；`==1` ⇒ 绝对点语义，空集回落 legacy 默认
`5,10,15`。默认点的**集合形态**（`worker.modes.DEFAULT_EVAL_AT_INTENT_SET`）与字符串同源，
不在 `trainer/` 再写一份数字；`_eval_at_set` 槽位保留「参数给了什么」，回落在判据一处。

**证据**：`tests/trainer/test_eval_on_round_intent.py` 8 条（含 `course_args('hier-option-3')`
现场入口）；在 HEAD 上跑同文件红 5 条（两模式周期 / 回落 / `eval_every=0` / 控制台入口），
修复后全绿；`nn-python-gate` **7142 passed**。`worker/cli.py` 两条 help 改写 ⇒
`tests/test_refactor_split_seams.py::_flag_rows` 指纹更新（93 行不变）。

**下一步**：resume `hier-option-3`（需先有 PPO worker）后，it400 的账本应有
`event=eval_summary`、`games=350`、`eval_join_sec>0`，it401 不再出现；这也让「过门」从
噪声读数重新变回固定面板读数。

## §171 P′-4a 实施：6 槽 option 线全链路（probe → E2′ 执行器 → rollout → 评估/课程）；init −14.3pp 是起点不是判决（2026-11-28）

**背景**：P′-2a2 判定 `pathMode=break` 独活（+5.2pp，LCB +3.1），targetKind/target/param 砍；
P′-4a 的动作空间由此定为 **3 option × pathMode = 6 联合槽**，HOLD_break 恒非法（L0）。
本卡把「选择层」从测量仪器接成可训练产品线：

| 件 | 交付 |
|---|---|
| 词表/规则 | `src/ai/intent/options.ts`：槽表、8 意图→槽映射（CLEAR→HUNT_break）、掩码、target 规则（HUNT 敌>道具、IB 威胁→敌否则锚点、HOLD 锚点；break 只对敌） |
| 执行器 | `src/nn/hier-option-executor.ts`（InputLike）：replan=30、注入 7（6 one-hot + 槽龄）、`_optionCmd` + `{'nnOption'}` → E2′ |
| 训练采集 | `tools/sim/export-intent-rollout.ts` 按权重 `arch.intentDim` 分支：8=legacy intent / 6=option（inject 7、mask 6、shaping 槽级表）；新增 `--stage-json`/`--course-fp`/`--corpus-fp` |
| 评估 | m1-eval local-only `--policy hier-option`；`trainer/eval_m1.py::intent_eval_policy` 按 `arch.intentDim` 自动选（6→hier-option，8→intent-exec） |
| 课程 | `nn-training/curricula/hier-option-3.jsonc`（mode=intent，seed_rotate=1，35 局/轮，bc=probe init） |

**6 槽 probe（700 局语料，`tmp/option-probe-hard-700`）**：训练 60k 帧 / val 28,059；
label dist train `[57646, 1221, 815, 0, 318, 0]` / val `[27002, 463, 414, 0, 180, 0]`
（槽 3/5 无标签）。balanced CE 2 epochs：

| 指标 | 值 |
|---|---:|
| 槽级 top-1 | 0.7305 |
| majority（全 HUNT_direct） | 0.9623 |
| balancedAcc | **0.7258** |
| option3 折叠 top-1（预注册门 ≥0.65） | **0.8375 ✓** |
| recall HUNT_direct / HUNT_break / IB_direct / HOLD_direct | 0.729 / 0.983 / 0.664 / 0.528 |

⇒ 无类坍缩（HOLD 召回 >0）；槽级 top-1 低于 majority 是 balanced 权重的预期，不是退化。
init 权重 `arch.intentDim=6 / injectDim=7`；PPO init（value 随机）76,519 参数。

**链路自检**（全部绿）：
- 1 局 rollout（s0/seed1，3000 拍）88 intent-steps，槽分布 `38/22/10/0/18/0`；
  `inject (88,7)`、`mask (88,6)`、manifest `vocab=option6`。
- PPO 单轮更新：entropy **1.0637**、kl 0.0018、policy 0.0772 ⇒ 6 槽未坍缩、可训练。
- 自定义关：`--stage-json` 解 classic35 id 2000，结果与内置 stage 0 逐局一致（88 步/2707 拍/7 杀）。

**同面板评估（70 局：35 关 × seeds 2000000001-2；hard / 0★ / m1-eval / no-dist）**

| 臂 | 胜率 | 均杀 |
|---|---:|---:|
| `hier-option` init（本卡 probe 权重） | **21.4%**（15/70） | 11.16 |
| per-tick `g11-ringkill.it580` | **35.7%**（25/70） | 12.56 |

⚠ 两条口径说明：① 这是 **BC init**，不是 PPO 产物——P′-4a 门判的是训练后权重；
② m1-eval 不套 OpeningController，与训练评估链的 39.7% 不可相减，只能在这条 70 局面板上配对。
init 落后 −14.3pp 与 probe 的 HOLD 召回 0.53 一致：**起点偏低但方向可训练**，PPO 是否抬得动由
课程首轮 eval 回答。

**顺带修掉的阻断**（都在本卡路径上，均带回归用例）：
1. `model_build._build_intent_or_goal` 调不存在的 `nn-training/ppo_intent.py`（flat 脚本已并包）
   ⇒ mode=intent/goal 首启 `CalledProcessError`；改 `-m worker.ppo.intent|goal`（cwd=nn-training，
   避开 `worker/ppo/common.py` 遮蔽顶层 `common`）。
2. intent CLI 的 `update` 绑了只收 `HeadUpdateSpec` 的函数 ⇒ update 模式 TypeError；改绑端口 `update`。
3. 意图 rollout 命令不传 `--stage-json`/血缘 ⇒ 2000+i 静默 SKIP、远端 PPO 拒收；已与 per-tick 同规。
4. `trainer/eval_m1.py` 对 mode=intent 硬编码 `--policy intent-exec` ⇒ 6 槽权重会被 8 意图执行器
   评估（语义全错）；改由 `arch.intentDim` 决定。

**下一步**：控制台开 `hier-option-3`；首轮自检 `intent RL weights <- ...init.bc`、manifest
`option6`、entropy≈1；600–1000 轮后按 700 筛查 → 2100 确认对 per-tick 非劣/正收益。

**Paddle 边界**：`IntentNet` 无 Paddle twin（只有 `student_paddle` / `engine_paddle`）⇒ 本卡
option 线只支持 torch（本地 / GPU 云），AI Studio TPU 排除；要上 TPU 需另立 twin/parity。

---
## §170 P′-4a 前置：option3 top-1 **0.885（加权）/0.973（不加权）**；不加权坍缩到全 HUNT，HOLD 自然窗口仅 93（2026-11-28）

**背景**：P′-1 遗留的「top-1 ≥65%（tagger vs 规则链）未测」是 P′-4a 的前置。本卡先修
语料导出器的 obs 形状 bug（`intent-label-core.ts` 写死 14 通道 vs 当前 `OBS_CHANNELS=17`
⇒ numpy 读出截断帧，option 探针在 conv 层炸），再用
`export-intent-labels.ts`（classic35 / hard / seeds 1-4 = 140 局）生成 28,376 个采样帧，
把机械 tagger 的 8 意图按**预注册映射**折叠成 option3：

- HUNT ← HUNT / CLEAR / PICKUP / CRUISE
- INTERCEPT_BASE ← INTERCEPT / RETURN_DEFENSE
- HOLD ← HOLD_LANE / ESCAPE

探针 = `worker/train/option_probe.py`（StudentNet 主干 + linear head(3)，无注入，
按局切 train/val，2 epochs）。预注册门：top-1 ≥ 0.65（`p4.top1Acc`）。

**语料（自然分布，窗口口径）**：INTERCEPT 237 · RETURN_DEFENSE 0 · HUNT 1126 ·
HOLD_LANE 93 · CLEAR 185 · PICKUP 1607 · CRUISE 1109 · ESCAPE 0（总 4,357 窗口）。
⇒ option3 的 HOLD 只有 **93 窗口 < 200**（plan §6.1 rare-mode 阈值），
RETURN_DEFENSE/ESCAPE 在白名单里结构性不可达（0）。

**帧级标签（train / val）**：HUNT 22,366 / 5,389 · INTERCEPT_BASE 296 / 88 ·
HOLD 173 / 64（HUNT 占 97.3%）。

**读数**

| 臂 | val top-1 | majority | balancedAcc | HUNT recall | IB recall | HOLD recall |
|---|---:|---:|---:|---:|---:|---:|
| 不加权 CE | 0.9726 | 0.9726 | — | 1.0 | 0.0 | 0.0 |
| balanced CE | **0.8854** | 0.9726 | **0.6064** | 0.897 | **0.50** | **0.42** |

- 不加权 = **完全坍缩到全 HUNT**（混淆矩阵只有第一列）：绝对 top-1 门「通过」但零信息。
- balanced CE 下三类都有召回：IB 50%、HOLD 42%，balancedAcc 0.606（3 类 chance 0.333）。
- 分桶（balanced）：base acc 0.756（majority 0.942）、combat 0.985、cruise 1.0 ⇒
  基地压力帧是唯一有实质区分度的层，也是 option 层要学的核心。

**判决**：top-1 预注册门（≥0.65）**通过**（balanced 0.885）；但「option 不坍缩」必须
靠训练侧的类平衡/熵约束，且 **HOLD 低于 rare-mode 阈值**。§6.1 的规则是「<200 窗口先
mask/禁用」，⇒ P′-4a 首版应把 HOLD 掩码（有效 2 类：HUNT / INTERCEPT_BASE），
或明确论证保留；RETURN_DEFENSE/ESCAPE 不进 option 标签。

**产物/复现**：`tmp/option-probe-hard/{probe-report-unweighted,probe-report-balanced}.json`
（一次性，未入库）；语料 `tmp/option-probe-hard/shards`；`bun run check` 2924 pass。
**下一步（P′-4a 施工前需定）**：3 类 option PPO 需要新 rollout/PPO/课程/模型维度链路
（当前 intent 线硬编码 8 类 + inject 9）；是否先以「HUNT/INTERCEPT_BASE 2 类」或
「复用 8 类 intent 线做 option-only 基线」推进，见 DECISIONS。

---

## §169 P′-2b1 executor→executor 单拍 headroom：**动作 0.049 / option 0.039（H=120）**，全层 CI>0（2026-11-28）

**口径**：classic35 / hard / 3 命 / 0★ / 20 敌 / 36000 拍；执行器轨迹 = E2′
`intent-option`（oracle 全链给 option，exec 走 `nnOption` 委托子链；`replanEvery=30`）；
V bootstrap 权重 = g11-ringkill.it580（weightsSha `0b58484a…`，与 b0 同源）。采样点 =
`frame % 10 == 0`，状态分层与配额同 b0。**动作臂**：24 动作（hold2 × move4 × fire3；
执行器口径 **hold=1 ⇒ moveDir=null 原地不动**），强制拍走 `ForcedTickInput(decideFirst)`
（inner 决策照常推进，只覆盖对外动作）；**option 臂**：把当前 option 换成 8 类之一并
保持 H 拍（`execBranch` 从 `st.exec` 恢复、不跑 oracle 重规划），基线 = 保持当前 option。
每分支 = `cloneWorld` + `IntentOptionProbe.captureDecisionState` 起跑，结束 restore
（CRN）。self-check：强制实际动作 ≡ 不强制（H 拍后逐字段）—— 全程开启。

**语料（b0 未用过的 seed 段）**：pilot H=60 seed0=1000000031（500 states）；
confirm H=30 seed0=1000000041（1789 states）、H=120 seed0=1000000044（1774 states）。
筛查 90% CI / 确认 95% CI（预注册 p2b）。

**pilot（H=60；500 states；90% CI）**

| 层 | n | action headroom | 90% CI | option headroom | option n |
|---|---:|---:|---|---:|---:|
| opening_300 | 100 | 0.0215 | [0.0154, 0.0275] | 0.0057 | 68 |
| base_pressure | 100 | 0.1047 | [0.0500, 0.1593] | 0.1154 | 100 |
| ring_enemy | 100 | 0.0937 | [0.0644, 0.1231] | 0.0811 | 100 |
| combat | 100 | 0.0616 | [0.0390, 0.0842] | 0.0373 | 100 |
| free_nav | 100 | 0.0456 | [0.0317, 0.0595] | 0.0242 | 100 |
| **overall** | 500 | **0.0654** | [0.0517, 0.0791] | **0.0559** | 468 |

**confirm（95% CI）**

| 层 | H=30 action | 95% CI | H=120 action | 95% CI | H=30 option | H=120 option |
|---|---:|---|---:|---|---:|---:|
| opening_300 | 0.0260 | [0.0215, 0.0306] | 0.0197 | [0.0153, 0.0241] | 0.0093 | 0.0170 |
| base_pressure | 0.0814 | [0.0648, 0.0981] | 0.0761 | [0.0606, 0.0916] | 0.0432 | 0.0697 |
| ring_enemy | 0.0984 | [0.0693, 0.1275] | 0.0957 | [0.0530, 0.1384] | 0.0507 | 0.0565 |
| combat | 0.0398 | [0.0303, 0.0493] | 0.0464 | [0.0345, 0.0584] | 0.0150 | 0.0291 |
| free_nav | 0.0438 | [0.0355, 0.0521] | 0.0331 | [0.0258, 0.0404] | 0.0200 | 0.0275 |
| **overall** | **0.0531** | [0.0473, 0.0589] | **0.0489** | [0.0425, 0.0554] | **0.0260** | **0.0392** |

- 副读数（raw terminal）几乎为 0：H=30 actionTerminal 0.00126（CI [0.00051, 0.00201]）、
  H=120 0.00020（CI 跨 0）⇒ H 内极少终局，主读数由 Φ + V bootstrap 承载。
- `option` 列全部 95% CI > 0（H=30 [0.0210, 0.0309]；H=120 [0.0342, 0.0442]）；
  n=1677/1662（少数状态尚未提交过 option，跳过）。

**对照 b0（NN 轨迹，§166）**：b0 H=120 overall **0.059**；b1 H=120 action **0.049**
≈ b0 的 83%。分层形状一致：**base_pressure / ring_enemy 最大**（b1 0.076/0.096，
b0 0.112/0.091）。⇒ 低层 headroom 不是 NN 轨迹的 artifact，执行器轨迹上同样存在；
P′-4b 的开门条件（b0/b1 有 headroom）成立。

**边界**

- option 臂的基线是「保持当前 option 到 H 拍」，不是「30 拍后由 oracle 重规划」；
  它测的是**同状态改 option 的即时价值**，不能与 P′-2a-B 的窗口搜索读数直接相加。
- option 臂的候选命令一律 `targetKind='none'`（纯委托），不含 P′-2a2 的 break 分支。
- V 是 NN value 头在执行器状态上的**离分布**估计；主读数用它做 bootstrap，跨层比较
  仍以同式为准，绝对值不作胜率解释。
- 执行器轨迹 = option-only E2′；P′-2a2 的 **L3（option+break）**轨迹未测（后验）。

**结论**：① b1 动作/option 两层 headroom 均显著 > 0，低层 residual（P′-4b）立项成立；
② 最大 headroom 仍在基地压力/环内有敌，与 b0 一致；③ 下一步 = P′-4a（option+pathMode
选择层）与 P′-4b（单 option residual）二选一/并行，按 plan §9.7 的门。

**复现**：`tmp/p2b1/confirm-{h30,h120}.json` + `pilot-h60.json`（一次性，未入库）；
工具 = `tools/sim/executor-branch-headroom.ts`；`bun run check` **2924 pass**
（Campaign 前一次）。

---

## §168 P′-2a2 修饰维度 headroom：**pathMode=break 独活（+5.2pp，LCB +3.1）**，targetKind/target/param 全砍（2026-11-28）

**口径**：classic35 / hard / 3 命 / 0★ / 20 敌 / 36000 拍；seeds 2000000001–2000000060
（35×60=2100，逐 (stage,seed) 配对）；codeHash `76705562…`。**option 固定 = oracle 全链意图**
（与 `intent-option` 同源），exec = E2′ `nnOption`；`searchEvery=120`、`H=120`，
窗口分 = `tools/sim/window-score.ts`（与 P′-2a-B 同一实现）。M0 = `intent-option --replan 120`
（无修饰委托）。累积消融档 L1..L4，每档只加一个维度；判决 = 相邻臂配对 Δ 的单侧 95% LCB>0
（预注册 `plan/hier-options-prereg.v1.json` `p2a2`）。

**五臂（2100 局）**

| arm | 修饰 | n | win | winRate | 95% CI | avgKills | avgTicks | 基毁率 |
|---|---|---:|---:|---:|---|---:|---:|---:|
| m0 | 无（纯委托 @120） | 2100 | 1464 | 69.7% | [67.7, 71.6] | 17.21 | 5442 | 26.7% |
| l1 | + targetKind | 2100 | 1486 | 70.8% | [68.8, 72.7] | 17.33 | 5076 | 25.7% |
| l2 | + target（显式槽） | 2100 | 1481 | 70.5% | [68.5, 72.4] | 17.25 | 4910 | 26.4% |
| l3 | + pathMode（break） | 2100 | 1590 | **75.7%** | [73.8, 77.5] | 17.90 | 4694 | 21.8% |
| l4 | + param（standoff） | 2100 | 1569 | 74.7% | [72.8, 76.5] | 17.78 | 4653 | 22.7% |

**逐维度判决（相邻配对）**

| 维度 | 对照 | Δ | McNemar p | bootstrap LCB95 | 判决 |
|---|---|---:|---:|---:|---|
| D1 targetKind | l1 − m0 | +1.0pp | 0.44 | **−1.05pp** | **砍** |
| D2 target | l2 − l1 | −0.2pp | 0.88 | **−2.76pp** | **砍** |
| D3 pathMode | l3 − l2 | **+5.2pp** | 2e-5 | **+3.14pp** | **保留 break** |
| D4 param | l4 − l3 | −1.0pp | 0.29 | **−2.43pp** | **砍** |
| TOTAL | l4 − m0 | +5.0pp | 1.4e-4 | +1.71pp | 参考 |
| diag | l3 − m0 | **+6.0pp** | 7.7e-6 | **+3.14pp** | 最佳实测臂 |

**选择频率（70 局普查，L4；2963 次搜索）**：targetKind 26.9% / target 8.8% /
pathMode 9.0% / param 3.2%。break 只在约 1/11 的窗口被选中，却贡献了全部增量
⇒ 价值集中在少数「隔墙追击」窗口，不是全局改道。

**机制与口径边界**

- `target` 维度 = `enemySlotOrder` 1..4 槽的显式 `targetId`（逐 tick 跟踪；目标死亡 ⇒ 回退
  option 子链，不静默改就近目标）+ powerup 第 2 近显式格 + 基地锚点（ring 外一格可站立格）。
- `pathMode` 的 **detour 在 E2′ 与 direct 同径**（`navigateTowards` 本来不穿砖）⇒ 不单列；
  `break` 只挂在 enemy 目标上（避免拆自家环，L0 硬约束）。
- `param` = standoff 0/3/6 格（enemy/anchor 目标；距离 ≤ 档位交回 option 子链）；powerup 强制 0。
- **M0@120（69.7%）高于 intent-oracle@30（63.6%，§165）**：承诺期从 30 → 120 拍本身
  ≈+6.1pp，不能与 P′-2a-A 的 63.6% 混算；这也是本卡用同 cadence M0 做基线的原因。
- **限制**：累积设计没有「break-only（不配 targetKind/target）」臂；按 D1/D2 的负结果，
  break 的收益不依赖显式选槽/选种头的增量，但「break + 规则最近敌」的独立臂未跑（后验）。

**结论**：① P′-4a 选择层只保留 **option + pathMode（direct/break）** 头；targetKind/target/param
不建学习头，target 由执行器规则（最近敌/最近道具/基地锚点）决定。② E2′ 目标执行层保留
`break`，standoff 与显式槽选择不进入产品路径。③ 下一步 = P′-2b1（executor→executor 低层
读数），其后 P′-4a option+break 版。

**复现**：`tmp/p2a2/{m0,l1,l2,l3,l4}-2100.json`、`summary.md`（一次性，未入库）；
工具 = `tools/sim/intent-option-search.ts`（policy `intent-option-search`，`--modifier-level 0..4`）；
`bun run check` **2922 pass**（Campaign 前一次；codeHash 相符）。

---

## §167 P′-3 E2′：委托层 **byte-identical**、700 局 **0 差异**；目标执行层落地（2026-11-28）

**口径**：classic35 / hard / 3 命 / 0★ / 20 敌 / 36000 拍；seeds 2000000001–2000000020
（700 局）；codeHash `1af986f7…`。E1 = `intent-oracle`（`_candidateOverride` 子链）；
E2′ = `intent-option`（`_candidateOverride={'nnOption'}` + `_optionCmd.option`，
`NN_OPTION` 委托到 `candidateOverrideForIntent` 的同一份子链）。

**门 1：byte-identical（通过）**

- 8 类意图 × 300 拍固定意图：`_moveDir/_fire` 逐拍相同、终局 `cloneWorld` 全字段相同、
  AI RNG 状态相同（`tests/god/nn-option-parity.test.ts`）。
- oracle 探针整局 800 拍：`intentTrace`、world.state/frame、终局快照全等
  （`tests/god/intent-option-parity.test.ts`）。
- 默认链不含 `nnOption`（`CANDIDATES` 未变、权重 0）；无注入时行为与 M1 parity 逐字节一致。

**门 2：700 局质量门（通过，0 差异）**

| arm | n | win | winRate | per-game 差异 |
|---|---:|---:|---:|---:|
| intent-oracle（E1） | 700 | 450 | 64.29% | — |
| intent-option（E2′） | 700 | 450 | 64.29% | **0**（outcome/ticks/kills 全同） |

⇒ `E2′ − E1 = 0.0pp`，远高于 ≥−3pp 的门；forced coverage / OTHER 与 E1 同步
（委托候选的 `_lastBranch` 原样保留；`_candidateOverride` 的差异在白名单内）。

**目标执行层（P′-2a2 / P′-4 的前置）**

- `targetKind=powerup/enemy` + 显式 `target`；`pathMode=direct/detour` →
  `navigateTowards`（默认 A* 不穿砖）；`pathMode=break` → `carvePathInfoCached`
  （允许砖的代价路径）+ `carveFire` 逐块拆。
- 无目标/无路 ⇒ 回退 option 子链（不吞 fallback）；非法 pathMode 在运行期 mask 回 direct。
- 单测 4 例：powerup/direct、break 拆整列砖墙、无道具回退、非法 mode mask
  （`tests/god/nn-option-exec.test.ts`）。
- **边界**：本卡只把 target/pathMode 的执行面接通；这些注入臂的**收益**属于
  P′-2a2（E2′ 后）与 P′-4，不在 P′-3 判决。

**结论**：E2′ 的第一/第二门均过，且是**零差异**（不是 −3pp 边缘）；执行器路线可以从
E1 切到 E2′，后续 target/param/mode 的实验都在同一生命周期里做。全文/复现 →
`tmp/p3/`；`bun run check` 2915 pass。

---

## §166 P′-2b0 NN→NN 单拍 headroom：**全层非零**，基地压力/环内有敌最大（2026-11-28）

**口径**：g11-ringkill.it580（weightsSha `0b58484a…`），NN 自身轨迹；在每个决策拍
（`frame % 10 == 0`）把**下一拍**替换成 24 个动作之一（hold2 × move4 × fire3），
随后交还 NN 跑 H−1 拍。强制拍走 P′-0 的 `ForcedTickInput`（不碰 Simulation/World）；
每分支 = `cloneWorld` + `NNInput.captureDecisionState` 起跑，结束 `restoreWorld` +
`restoreDecisionState`（CRN：世界 RNG 共享快照；NN 贪心、无 RNG）。
评分 **主** = `Σ γ^k·ΔΦ + γ^H·V(s_H)`（γ=0.995；Φ 与训练同式 `tools/sim/rl-reward.ts`；
终局改折现 `REWARD_SCALE·gatedScore`），**副** = raw terminal。self-check：
「实际动作」分支必须与「不强制」分支在 H 拍后逐字段一致（逐状态 + 单测双保险）。

**分层**（判据优先序）：`opening_300`（frame≤300）→ `ring_enemy`（任一活敌
Manhattan 距基地 ≤2 格）→ `base_pressure`（`sampleBasePressure≥0.5`）→ `combat`
（最近活敌 ≤4 格或有 incoming bullet）→ `free_nav`。首跑（seed 1000000001）把
`base_pressure` 放前面导致 `ring_enemy` 永远采不到（n=0）⇒ 该批作废；修正为
环内优先 + ≤2 格后再跑，以下数据全部来自修正后实现。

**Pilot（H=60，500 状态，seeds 1000000002–3；90% CI）**

| stratum | n | mean headroom | 90% CI | positiveRate |
|---|---:|---:|---|---:|
| opening_300 | 100 | 0.0354 | [0.0272, 0.0435] | 0.90 |
| base_pressure | 100 | 0.0526 | [0.0337, 0.0714] | 0.67 |
| ring_enemy | 100 | 0.0715 | [0.0507, 0.0923] | 0.81 |
| combat | 100 | 0.0316 | [0.0215, 0.0417] | 0.71 |
| free_nav | 100 | 0.0457 | [0.0360, 0.0554] | 0.85 |
| **overall** | **500** | **0.0473** | **[0.0408, 0.0539]** | — |

**确认 H=30（1776 状态，seeds 1000000004–6；95% CI）**

| stratum | n | mean headroom | 95% CI |
|---|---:|---:|---|
| opening_300 | 400 | 0.0343 | [0.0290, 0.0397] |
| base_pressure | 400 | 0.0742 | [0.0609, 0.0874] |
| ring_enemy | 176 | **0.1332** | [0.0988, 0.1676] |
| combat | 400 | 0.0538 | [0.0426, 0.0650] |
| free_nav | 400 | 0.0406 | [0.0349, 0.0464] |
| **overall** | **1776** | **0.0589** | **[0.0533, 0.0645]** |

**确认 H=120（1836 状态，seeds 1000000007–9；95% CI）**

| stratum | n | mean headroom | 95% CI |
|---|---:|---:|---|
| opening_300 | 400 | 0.0239 | [0.0203, 0.0274] |
| base_pressure | 400 | **0.1120** | [0.0844, 0.1395] |
| ring_enemy | 236 | 0.0909 | [0.0613, 0.1204] |
| combat | 400 | 0.0456 | [0.0365, 0.0547] |
| free_nav | 400 | 0.0361 | [0.0298, 0.0424] |
| **overall** | **1836** | **0.0591** | **[0.0514, 0.0668]** |

**结论**

1. **b0 headroom 不为零**（与计划预期一致）：H=30 overall +0.059、H=120 +0.059（Φ 量纲），
   全部 5 层 95% CI 下界 > 0 ⇒ 低层 residual/option 有可测 headroom，P′-4b 的低层线有理由开。
2. **防守局是主矿**：H=120 的 base_pressure（0.112）与 ring_enemy（0.091）最高；
   H=30 的 ring_enemy 更高（0.133）⇒ 短视界救环、长视界守基地。opening 层最小
   （0.034/0.024），且首 20 拍大量 24 动作同分（早期动作不改结局，属预期）。
3. **value 头已经在定价危险**：防守层的 mean V 为负（base_pressure −1.10/−0.53、
   ring_enemy −0.63/−0.46），而 opening/free_nav/combat 为正 ⇒ headroom 来自
   「在这些局面选更好的动作」，不是 value 看不见状态。
4. **样本量**：`ring_enemy` 在 80 局里只采到 176/236（配额 400 未满），95% CI 仍排除 0；
   其余四层按 400/层满额。
5. **边界**：这是**状态级搜索上界**（1 拍替换 + H 拍回交），不证明可学习策略，
   也不证明逐拍在线搜索值得部署；后者按 P′-4b/P′-5 的条件门另行裁决。

**产物**（一次性，未入库）：`tools/sim/nn-branch-headroom.ts`；状态契约
`NNInput.captureDecisionState/restoreDecisionState` + `valueEstimate`（`src/nn/policy-input.ts`，
`StudentModel.hasValueHead` 判据）；产物 `tmp/p2b0/pilot2-h60.json` · `confirm-h30.json` ·
`confirm-h120.json` + 同名 jsonl/log；单测 `tests/nn/nn-input-decision-state.test.ts`、
`tests/nn/b0-branch-selfcheck.test.ts`。

---

## §165 P′-2a 确认（2100 局）：A **+25.5pp**（LCB +20.4）；B oracle-search **+3.0~3.2pp**（LCB +0.9~1.1）；H=60 不够（2026-11-28）

**口径**：classic35 / hard / 3 命 / 0★ / 20 敌 / 36000 拍；seeds **2000000001–2000000060**
（35 关 × 60 = 2100），同 (stage,seed) 配对。A 的 per-tick 臂 = **g11-bare**
（`opening_connect=false`，与 m1-eval intent-oracle 的 `openingConnect=false` 同开关；
g11(open) 不参与 A 判决）。weightsSha `0b58484a…`；codeHash `5c3b82a1…`。
B 的搜索执行器 RNG = `seed ^ 0x9e3779b9`（与 intent-oracle 的 exec 同源 ⇒ 两臂 CRN）；
搜索/承诺周期 = H（`--search-every H`），分支视界 = H，评分 = T6 窗口分
（`tools/sim/window-score.ts`，与语料导出同一实现）。

**Board（2100 局）**

| arm | n | win | winRate | 95% CI | avgKills | avgTicks | 基毁率 | avgDeaths |
|---|---:|---:|---:|---|---:|---:|---:|---:|
| g11-bare | 2100 | 799 | 38.0% | [36.0, 40.1] | 13.00 | 5670 | 55.9% | 0.96 |
| intent-oracle（E1） | 2100 | 1335 | 63.6% | [61.5, 65.6] | 16.48 | 5664 | 30.6% | 1.27 |
| search H=60 | 2100 | 1362 | 64.9% | [62.8, 66.9] | 16.63 | 5599 | 28.8% | 1.25 |
| search H=120 | 2100 | 1398 | 66.6% | [64.5, 68.6] | 16.84 | 5545 | 27.5% | 1.26 |
| search H=240 | 2100 | 1403 | 66.8% | [64.8, 68.8] | 16.84 | 5494 | 26.6% | 1.27 |
| search H=480 | 2100 | 1400 | 66.7% | [64.6, 68.7] | 16.80 | 5593 | 27.1% | 1.27 |

**配对判决（A 在前）**

| pair | both-win | A-only | B-only | both-lose | Δ | McNemar p | stage-cluster LCB95 |
|---|---:|---:|---:|---:|---:|---:|---:|
| A: intent-oracle − g11-bare | 539 | 796 | 260 | 505 | **+25.5pp** | 1e-63 | **+20.38pp** |
| B(H=120): search − intent-oracle | 968 | 430 | 367 | 335 | **+3.0pp** | 0.028 | **+1.00pp** |
| B(H=240): search − intent-oracle | 978 | 425 | 357 | 340 | **+3.2pp** | 0.017 | **+1.05pp** |
| B(H=480): search − intent-oracle | 966 | 434 | 369 | 331 | **+3.1pp** | 0.024 | **+0.90pp** |
| B(H=60): search − intent-oracle | 950 | 412 | 385 | 353 | +1.3pp | 0.36 | −0.62pp |
| diag: search(H=120) − g11-bare | 571 | 827 | 228 | 474 | +28.5pp | 3e-80 | +22.90pp |

**结论**

1. **A 追平确认**：+25.5pp（700 池是 +28.2pp；新 40 seeds 回归到 25.5 属正常收缩），
   LCB95 **+20.38pp > 0** ⇒ **P1 确认开线**。
2. **B 超越确认**：H=120/240/480 均 LCB95 > 0，效应 **+3.0~3.2pp**（比计划预估 0.7–1.6pp
   更大）；**H=60 不够**（+1.3pp，LCB −0.62）⇒ 搜索/参数化层开，承诺周期至少 120 拍。
3. 搜索臂的伴随读数一致：基毁率 27% vs 36 E1 的 30.6% / bare 的 55.9%；avgKills 16.84
   vs 16.48 / 13.00；avgTicks 相当 ⇒ 增益来自“少丢基地 + 多清场”，不是拖时间。
4. **最弱关仍是 s2033**（search 22–30%、E1 32%、bare 13%）；s2019/s2007 次之。
5. B 是**选择器上界**（真模拟 8 候选 × H 拍 + 手写窗口分），不是可部署策略；它只证明
   「option 类选择有 3pp 级 headroom」⇒ P1 的选择层值得训练，搜索/参数化线可开。
6. H=60 的失败同时说明 B 的效应需要跨过约 2 个 replan 窗（30 tick 的 tagger cadence）才显现。

**实现/产物**（一次性，未入库）：`tools/sim/intent-search-input.ts`（新 policy
`intent-search`，local-only）；`tools/sim/window-score.ts`（T6 窗口分唯一实现）；
`tools/sim/m1-eval.ts --search-horizon/--search-every`；产物 `tmp/p2a/summary.md` ·
`summary.json` · 六个臂的 json/log/html；汇总器 `tmp/p2a_summarize.py`。

---

## §164 P′-1 证据板（700 局池）：A 追平 **+28.2pp**；E1 不是 God 地板；B8/B10 在 g11 上不复现（2026-11-28）

**口径**：classic35 / hard / 3 命 / 0★ / 20 敌 / 36000 拍；seeds 2000000001–2000000020
（35 关 × 20 = 700），同 (stage,seed) 配对。NN 臂 `opening_connect=true`（训练评估链），
另加一条 `g11-bare` 对照；m1-eval 臂 `openingConnect=false`（God 不受影响）。
codeHash `aa8f0cdd…`；g11 sha `0b58484a…`；g7-def sha `cc2d763e…`。

**五基线 + B8/B10**

| arm | n | win | winRate | 95% CI | avgKills | k/1000 | ringKillRate | 基毁率 |
|---|---:|---:|---:|---|---:|---:|---:|---:|
| God | 700 | 563 | 80.4% | [77.3, 83.2] | 18.33 | 3.363 | — | 17.0% |
| intent-oracle（E1） | 700 | 450 | 64.3% | [60.7, 67.8] | 16.51 | 2.926 | — | 31.3% |
| goal-god | 700 | 0 | 0.0% | [0.0, 0.5] | 0.91 | 0.246 | — | 95.1% |
| g11-ringkill.it580 | 700 | 278 | 39.7% | [36.2, 43.4] | 13.51 | 2.415 | 21.9% | 54.1% |
| g11-ringkill.it580（bare） | 700 | 253 | 36.1% | [32.7, 39.8] | 12.92 | 2.297 | 20.8% | 57.0% |
| g7-def.it120 | 700 | 311 | 44.4% | [40.8, 48.1] | 14.35 | 2.651 | 21.3% | 49.6% |
| g11 + B8 | 700 | 276 | 39.4% | [35.9, 43.1] | 13.74 | 2.557 | 19.6% | 53.1% |
| g11 + B10 | 700 | 267 | 38.1% | [34.6, 41.8] | 13.33 | 2.447 | 20.4% | 54.3% |

**四格表 / McNemar**（A 在前）

| pair | both-win | A-only | B-only | both-lose | p |
|---|---:|---:|---:|---:|---:|
| God vs intent-oracle | 376 | 187 | 74 | 63 | 1.9e-12 |
| God vs g11 | 222 | 341 | 56 | 81 | 6.0e-51 |
| intent-oracle vs g11-bare | 169 | 281 | 84 | 166 | 6.1e-26 |
| g11(open) vs g11-bare | 216 | 62 | 37 | 385 | 0.0154 |
| intent-oracle vs g11(open) | 191 | 259 | 87 | 163 | 5.6e-21 |
| g11 vs g7-def | 155 | 123 | 156 | 266 | 0.0552 |
| g11 vs B8 | 151 | 127 | 125 | 297 | 0.9498 |
| g11 vs B10 | 137 | 141 | 130 | 292 | 0.5436 |

**三张附表**

1. **authority-audit**（`bun tools/intent/authority-audit.ts`）：7 个名义意图 → 6 种有效候选集；
   `HUNT ≡ CRUISE`、`PICKUP ⊂` 其余（除 CLEAR）；名义 2.81 bit/30tick → 有效 2.00 bit/30tick。
2. **branchCounts（God，3,552,535 label ticks）**：navigate 2,712,619 · powerup 403,494 ·
   aggressive 171,685 · dodge 113,819 · baseConnectClear 54,779 · t2a 43,417 · defenseIntercept
   19,951 · baseLaneSeal 16,942 · baseLaneSentry 8,830 · midLaneDefense 3,750 · chokepoint 3,003 ·
   t8 246；`carvePath/firingLane/midLaneHold/suicideReturn/survive/unifiedCandidates/dead/hold = 0`。
3. **OTHER**：未知标签只有 `chokepoint` = 3,003 ticks = **0.085%**；shell 0；reflex（dodge）3.2%。

**结论**

1. **A 追平 = +28.2pp**：intent-oracle 64.3% − g11-bare 36.1%（配对 A-only 281 / B-only 84，
   p=6.1e-26）；用 opening 版 g11 则是 **+24.6pp**。A 显著，P1 开。
2. **E1 不是 God 地板**：64.3 vs 80.4 = **−16.1pp**，未过 `God−3pp`。E1 只能当下界 /
   option-only；E2′（P′-3）从「主候选」升级为「补齐这 16pp 的必要路径」。
3. **goal-god 0.0%**（0/700）⇒ E3 仍排最后。
4. **B8/B10 在 g11.it580 上无增量**：39.4 / 38.1 vs 39.7（−0.3 / −1.6pp，p=.95 / .54），
   环内击杀率反而降到 19.6 / 20.4（基线 21.9）⇒ 历史 +16.29 / +13.29pp（ep80）不可外推到
   当前权重；**不设 interim baseline**，g11 39.7% 保持起跑线。
5. **opening_connect 本身 +3.6pp**（39.7 vs 36.1，p=.015）⇒ 所有 NN 读数必须带开关标记，
   不同开关的局不得混池。
6. **g7-def.it120 比 g11.it580 高 +4.7pp**（p=.055，边缘）；g11 课没有超过自己的起点，
   与 g11 结课结论一致。
7. **复现校验**：g11 39.7%（计划基线）· g11 环内 21.9%（§163 报 21.87%）· g7 44.4%
   （= 44.43 / 44.29）· God 80.4%（§161 报 78.9%）⇒ 工具链口径可信。
8. **top-1 ≥65%（tagger vs 规则链）未测**：仓库没有该比较的仪器；列为 **P′-4a 前置**，
   不阻塞 P′-2a / P′-2b。

**产物**（一次性，未入库）：`tmp/p1/board.md` · `board.json` · `authority-audit.json` ·
`campaign.log`；汇总器 `tmp/p1_summarize.py`；NN 臂驱动 `tmp/p1_nn_eval.py`。

**下一步**：P′-2a A 确认（700 筛查已正 → 2100 确认）；P′-2b0 NN→NN 低层读数；
P′-3 E2′ 先做 byte-identical 再测能否补上 E1 的 16pp。

---

## §148 g7-lam98 / g7-hot11 判死（it100）——**λ 与采样密度都不动机制；"守家"在现有 obs/动作下不是可学技能**（2026-11-20）

**背景**：§147 立的两条单旋钮腿各跑到 it101/103（2.16 min/轮，3.6h；5 条 `iter_error` 全在 16:22–16:23
的 DP 事故窗口内，之后干净）。四腿同起点 c1@it740、同 700 局固定池。

| it100 | 通过率 | 基毁 | **毁局 lane**（≤30） | **毁局 shots**（≤5.5） | cells | 四项实付 |
|---|---|---|---|---|---|---|
| g7-lam98（λ0.985） | 35.57% | 395 | **43.2** | 6.72 | 118.8 | −88.7 |
| g7-hot11（11 关 pinned） | 39.86% | 377 | **45.4** | 6.72 | 116.3 | −77.5 |
| g7-base2（参照） | 36.00% | 389 | 41.1 | 6.70 | 114.5 | −85.3 |
| g7-ctrl2（无基地项） | 38.29% | 387 | 41.2 | 6.62 | 118.7 | −89.7 |

**判死线（it120 毁局 lane ≥40）在 it100 就触发：两条腿都 ≥43，且比参照腿更差。**
胜率上两条腿与参照无差异（lam98−base2 −0.43pp p=0.91、−ctrl2 −2.71pp p=0.30；
hot11−base2 +3.86pp p=0.13、−ctrl2 +1.57pp p=0.56）。

**三条互不相关的杠杆、同一个零结果**：

| 杠杆 | 实验 | 结果 |
|---|---|---|
| 奖励幅度/形态 | g7（3 项）→ g7-base2（4 项，判别差 +261） | lane 41.2→41.5 |
| **信用视界** | g7-lam98（1/(1−γλ)：19→59 步 ≈ 190→590 拍） | lane 41.2→**43.2** |
| **采样密度** | g7-hot11（11 关 pinned，每关密度 ×3.2） | lane 41.2→**45.4** |

λ 的副作用按预期出现但无害：kl 0.0073（vs base2 0.0054，+35%）、entropy 0.506 —— 远低于 0.02 停线，
说明 λ 确实改了优势视界，**只是改了也没用**。

**hot11 的局部判据（预注册 iii）字面过、意图没过**：它那 11 关 22.3% → 29.1%（≥27.3% 的线），
但**从没训过子集的 ctrl2 同期是 32.7%**（−3.6pp）⇒ 涨的是通用漂移，不是子集带来的。

**结论（结构性）**：三项基地奖励的"实付"在**没有任何基地项的 ctrl2 上也是 −89.7**，与拿它当奖励的腿
（−77.5 / −88.7）同量级 ⇒ 这四个数主要是 outcome 代理，不是策略可控量。**策略在 100 轮里从未产生
"提前回防"这一行为**，PPO 只能放大已出现的行为，所以加权、放宽视界、提高密度都改变不了它。

**下一步选项**（详见 DECISIONS §2026-11-20-goalnn-base-defense-structural-verdict）：
① 停掉守家线，转别的能力；② 用 **God-AI 教师**（不是人类语料）在"基地受威胁"局面做 BC/DAgger 起步，
先把动作放进支撑集；③ 新增"玩家离基地距离 × 基地受威胁"的每拍可得项（动 TS/metrics/codehash + 重启 hub）。

---

## §147 g7-base2/g7-ctrl2 结课（it120）——**加重惩罚反而更差；两个可疑卡点各开一腿**（2026-11-20）

**背景**：`g7-base2`（c1 的 26 项 + 4 项基地项：墙存量 26 / 压力**积分** 1.2 / 对基地开火 50 / 直击射界累计 8）
与 `g7-ctrl2`（同起点 c1@it740、同面板、同形状，去掉那 4 项）各跑到 it127（eval 到 it120）。
立项判据见 §146 与 `nn-training/curricula/g7-base2.jsonc` 文件头（实测四项判别差 +261 vs g7 的 +98.6）。

**判决：机制项零位移，且 base2 反被拖低 6pp。**

| 判据（预注册） | 阈值 | base2 it120 | |
|---|---|---|---|
| 通过率 | ≥46.0% | **33.71%** | FAIL（ctrl2 39.71%，同迭代 Δ **−6.0pp**，McNemar p=0.019） |
| 基地被毁 | ≤280/700 | 410 | FAIL |
| 毁局 lane（`thCostDirect+aimed`） | ≤14 | **41.5**（起点 41.2） | FAIL |
| 毁局对基地开火 | ≤5.0 | **7.05**（起点 6.58，反向） | FAIL |
| 守卫 k/千 2.49 · 胜局 6620 · 死 1.15 · 命尽 51 · cells 112.8 | — | dmg 382 / 压力 p90 0.248 破线 | 半过 |

逐点 Δ 均值 −1.58pp（5/12 正）；stage 聚类 bootstrap 全程 −1.46pp（CI −3.2~+0.3）、**末 3 点 −4.81pp（CI −8.5~−1.1）**；
逐关 12 胜 / 21 负（净 −42 局）。**四项实付自己也在变差**：base2 −90.4 → **−95.8**，ctrl2 −88.0。

**为什么判"不是罚得不够重"**（量化）：
① 机制项三段读数（起点 / base2 it120 / ctrl2 it120）= 41.2 / 41.5 / 42.3，**没有一个方向在动**；
② 四项的**组内 std** = 胜局 **168** / 毁局 **200**，而"胜局 vs 毁局"的全部击杀收入差只有 **173**
  （胜局 20 杀 = 300 是常数，std 0）⇒ 塞进优势里的是**与学习信号等量、又不可控**的噪声 ⇒ SNR 腰斩，
  这解释了 base2 为什么不是"持平"而是"更差"（击杀 12.89 vs 13.55、承伤 382 vs 348、死 1.15 vs 1.03）；
③ 唯一稳定的行为变化是 cellsVisited 121.4 → 112.8（ctrl2 118.7）⇒ 轻微龟缩，没换来守家。

**两个候选卡点，各开一腿（同起点、同奖励、同形状，只差一个旋钮）**：

| 腿 | 唯一改动 | 假设 | 决策点 |
|---|---|---|---|
| `g7-lam98` | `lam 0.95 → 0.985`（有效视界 19→59 决策步 ≈ 190→590 拍） | 信号本身可学，但信用视界够不到"出发拦截" | it120：毁局 lane ≤30 |
| `g7-hot11` | `rotation_mode: pinned` 11 关（基毁 ≥70% 且胜 ≥3/20） | 每轮见到的守家场景太少（35 关照 1.7 局/关） | it120：毁局 lane ≤30 且 shots ≤5.5 |

`g7-hot11` 的实现要点：**不动 `stages`**（`course.stages` 仍是 35 关 ⇒ `stage_json(2000..2034)` 全部可解析 ⇒
评估面板仍是那 700 局固定池）；用 `stage_select` 会按位置重编号成 2000..2010、把 ≥2011 的评估关变成 None。

**判死条件**（两条腿共用）：it120 时毁局 lane 仍 ≥40 ⇒ "靠奖励塑形教守家"在现有观测/动作空间下判死，
转 BC/人类语料（用户口径：等通过率 >70% 再录）。

**运行事故（同日 16:2x，已修）**：两腿 it1 在 `kaggle-c`（2×T4, `cuda-dp`）**训练成功但被全量拒发** ——
`weights delta：新权重缺 44 个参数（blocks.0.dw.*）`。根因是 `remote/train_core._torch_artifacts`
的 `raw_model = model` 拿到的是 `DataParallel` 包装器 ⇒ `state_dict()` 键全带 `module.` ⇒ 与 init 权重零交集。
**只有 ≥2 卡节点才走 DP，单卡 DSW/T4 从不触发**（g7/g7-base2 全部单卡 ⇒ 潜伏至今）。
修法与护栏见 `DECISIONS §2026-11-20-goalnn-dp-unwrap-before-artifacts`；
`code.zip` 是发布时按工作区重打包的内容寻址快照 ⇒ **不需要重启 hub**，但已被判终局的 job 必须
**停课→重开**才会重发。

---

## §146 g7 双课结课（it190）——**三项基地奖励没训动守家；病因是口径给不出梯度**（2026-11-20）

**背景**：`g7-base`（c1 的 26 项 + 3 项基地奖励）与 `g7-ctrl`（同起点 c1@it740 / 同面板 classic35 /
同形状 24576·1024·4、只去掉那 3 项）各跑到 it197（eval 到 it190），各 7.6M 样本。评估 = 固定池 700 局
（35 关 × seed 2000000001–20），每 10 轮一评，判读用同 (stage,seed) 配对。

**判决：主判 2/4 硬失败；决定性证据是「塑造项自身 190 轮一步没动」。**

| 判据 | 阈值 | base it190 | 判定 |
|---|---|---|---|
| 通过率 | ≥42.3% | **41.71%** | FAIL（差 0.6pp ≈ 4 局） |
| 基地被毁 | ≤294/700 | **357** | FAIL（差 63 局） |
| 守卫 k/千 · 胜局拍 · deaths · dmg | ≥2.38 / ≤6888 / ≤1.17 / ≤380 | 2.43 / 6684 / 1.06 / 356 | 4/4 PASS |
| 压力 p90 | ≤0.18 | 0.236（起点 0.234） | FAIL |
| cellsVisited | ≥132 | 120.8（起点 121.4） | FAIL（没龟缩，也没出击） |

**同迭代差**：it190 **+6.14pp**（b=170/c=127，McNemar p=0.015；stage 聚类 95%CI +0.7~+11.0；
23/35 关 base 更好，p=0.02）；it170 +7.00pp。**但全程 19 点均值只 +0.37pp（CI −0.78~+1.56）**，
分段 −2.14 / +0.44 / +2.74，it180 还是 −2.14 ⇒ 分离只在末 ~50 轮、非单调，n=1 run 只能说
「本次 run 末段 base 高」。

**为什么判「口径错」而不是「信号太弱」**——把三项公式反套到两课每一局（`tmp/g7-shaping-counterfactual.py`）：

| 组 | base it0 → it190 | ctrl it0 → it190 |
|---|---|---|
| 三项合计（防守分） | 58.2 → **58.8** | 58.2 → **52.5** |
| 分项 wall / press / thShot | 129.3→130.6 / −33.6→−32.5 / −37.5→**−39.3** | 129.3→122.4 / −33.6→−32.6 / −37.5→−37.3 |
| 胜局 vs 负局判别 | +114 / +25 → **+106 / +25** | +114 / +25 → +107 / +23 |

毁局画像也未变：cellsVisited 96.8→92.5、nearEnemy4Ticks 1163→1259（胜局 157.6 / 2192）⇒ 依旧「没去拦」。
三个病因：
① **`basePressureSum/(basePressureSamples+1)` 是滑动均值**：Φ = −w(mean − free)，每步 delta ∝ 1/t ⇒ 后期梯度自动衰减。
② **`baseWallIntact` 是终局存量**：telescoping 后 = 终局 −26/砖，与 outcome 的 corr 0.36–0.40 ⇒ 胜负代理。
③ 三项实付 +98.6 / 收入 ~523（19%），真正的行为信号只有 ~40 分，比 wKill 300/杀 小一个数量级。
观测不是瓶颈（obs 有 baseDeadline / baseHp / basePressure + ch5 基地环）⇒ 信用分配 + 量纲问题。

**运行健康**：197 轮 / 11.67h，其中 **04:11:46→09:54 全舰队黑洞 5h42m**（两课 PPO 同刻 pending，
`ppo_cloud_sec` 仅 43s ⇒ 无人领活；a95/mac 直到 it190 才回到 eval 名单）⇒ 有效算力 ~5.9h，
健康节奏 1.7 min/轮。KL 0.0045（max 0.0095）/ entropy 0.48 / 无 break。

**后续（同日立课）**：`g7-base2` / `g7-ctrl2` 重做口径（压力改积分、新增 thCostDirect 累计项、
对基地开火 14→50/发、墙不动），**纯课程侧改动**（metrics v13 的四列早已落盘 ⇒ 不动 TS / 版本 / codehash）。
实测判别差 +261（g7 原版 +98.6）。判据与实付表在 `nn-training/curricula/g7-base2.jsonc` 文件头。

---

## §145 g6-speed 续段结课（c1 与 d1 各续到 it60）——**C 到顶了；速度路线关闭，C = 有效但方向不对**（2026-11-18）

**背景**：§144 的复核提出「30 it 只截到轨迹中段」，故 `g6-speed-c1`（wPace 12 稠密配速）与控件
`g6-speed-d1` 同时从 it30 权重续跑到 it60（同 `out`/`traj`、课程 `iters` 30→60、`start_it` 自动 = 31），
新增 eval 点 it40/50/60。预注册两条主判：**(i) c1 自身 `it30→it60` ≤ −300 拍；(ii) 同窗 DiD ≤ −250 拍**，
两条都过才判 C 有效。

**主判：(i) FAIL、(ii) 带病 PASS ⇒ 不判有效。**

| 判据 | 读数 | 结论 |
|---|---|---|
| (i) c1 自身 it30→it60 | **−161.4** [−464,+142]，t=−1.04 | **FAIL** |
| (ii) DiD（c1−d1） | **−455.4** [−883,−28]，p=0.037 | PASS 但不可采信 |
| 绝对线 7042 拍 | c1@it60 **7341**（+299） | FAIL |

**★ 斜率走平 = 对「30 it 不够」的最终回答**：c1 的腿内斜率 `it10→it30 **−481**（t=−3.21）` →
`it30→it40 −66` → `it30→it50 +81` → `it30→it60 −161`（t=−1.04）。**不是训不够，是到顶了。**

**(ii) 的 PASS 是控件退化撑的**：d1 同期 `it30→it60` 自己慢了 **+294**（t=1.91），c1 只快 −161。
逐窗 DiD 符号翻过一次：`it30→40 −253` / `it30→50 **+85**` / `it30→60 −455` ⇒ 不是稳定证据。

**稳的信号是水平差**：it40/50/60 三点 c1 **7453±97** vs d1 **7809±216**，3v3 不重叠 ⇒ **−356 拍（4.6%）**。
（两腿的 it30 都恰在各自分布偏快侧，拿单点当基线会继承那个偶然。）

**★ C 买到的：每杀成本 −8%，代价胜率 −2.7pp**
（对照同迭代数的 d1@it60）：拍/杀 **403.6 vs 439.3（−8.1%）** · 千拍杀 **2.48 vs 2.28（+8.8%）** ·
胜局 ticks **7341 vs 8033（−8.6%）** · **胜率 88.86% vs 91.57%（−2.7pp，622 vs 641 胜）**。
⇒ **C 不是提速，是重新分配**：8% 时间效率换 2.7pp 胜率。本项目口径（胜率第一、速度是结果指标）
下不划算；且 §9.5 已证"更快的局同时挨打更少" ⇒ 用胜率换速度是反着来的。
**判决：C 不判有效；速度路线关闭。§144 的修正保留 —— C 不是噪声，是"有效但方向不对"。**

**★ 噪声底再修正（本轮第二重要的产出）**：d1 七点胜局 ticks `7952/7721/7743/7655/7791/7603/8033`
⇒ **极差 430 拍（5.6%）、后四点 sd 192**。§9.10/§144 用「d1 三点 it10/20/30 极差 89 拍 = 1.16%」
当噪声底是**低估**（三点太近）。**新口径：30 iter 级别的腿间差 >400 拍才配叫效应。**
a1 的 +942 相对此口径从"4.5× 噪声底"改为 **1.5×**，但 8667 仍高于 d1 七点最大值 8033 达 **634 拍**
⇒ a1/ac 的结论不变。d1@it60 还是全程最高胜率（91.57%，max_ticks 仅 13）但胜局 ticks 8033（+4.9%）
⇒ **多训的净效果是"赢更多、每次赢更久"**，是「Φ 让慢免费（1 命 = 3000 拍）」的第二条独立证据。

**数据卫生**：`c1.it60` 的 `eval_log.jsonl` 有 **525 行重复**（22:13:35 与 22:14:51 两次结算，
同 `wver 2793e30438b433ba`，结果逐字相同）⇒ 读数一律按 `(stage, seed)` 去重后算。
训练健康：两腿 `kl max` 0.0081/0.0102，熵 0.444–0.537，Adam 重启动量 it31–32 过渡后即恢复。

复现：`tmp/g6-speed-cont.py`；报告 `reports/g6-speed-ladder-verdict-20261118.md §9.11`；
两腿课程文件尾已回填。

---

## §144 g6-speed 后续三腿结课（A 视界×52 反向 −13% / C 稠密 −2% 不显著 / AC 无叠加 ⇒ **速度路线关闭**）（2026-11-18）

**背景**：§143 判定"价格不是杠杆"，但把原因归到 `γλ=0.9481` 的 19 拍视界（终端项不可见）。
本轮同时开三条腿检验这个归因：`g6-speed-a1`（`γ/λ 0.9995/0.9995` ⇒ γλ 0.999000，视界 **1000 拍**）·
`g6-speed-c1`（新增 `+ wPace*kills*max(0,min(1,(paceEnd-ticks)/paceSpan))`，`wPace 12 / paceEnd 18000 /
paceSpan 18000`，**稠密逐杀配速**）· `g6-speed-ac`（两者叠加）。三腿与控件 d1 只差 designated 键，
25 项奖励主体逐字节相同（锚点替换 + `assert count==1` + JSON 段级 difflib 复核）。
同 `g5-lives.it230` 起点 / seed 7 / rotate_seed 20261118 / `target_transitions 24576` / 30 iter / 700 局面板。

**主判：三腿全 FAIL，A 是显著反向。**

| 腿 | it30 胜局 ticks | Δ vs 控件 7655 | 配对 Δ（95%CI） | t |
|---|---|---|---|---|
| a1 | 8667 | **+13.22%** | +942 [+643,+1241] | **+6.18** |
| c1 | 7494 | −2.10% | −159 [−415,+97] | −1.22 |
| ac | 8873 | **+15.92%** | +1192 [+888,+1496] | **+7.68** |

达标线 −8%（7042 拍）。a1/ac 三点配对单调恶化（+624→+663→+942 / +783→+883→+1192，CI 全不跨零）。

**★ 决定性机制：视界不是"看不见"，是"看见了也不值得"。**
Φ 收入 523.2 分/局，时间轴全部价值 = `wSpeed 24 × share` ≤ 24 分（7655 拍处 10.8 分；
整段 1012 拍只值 **8.1 分 = 1.5%**），而 `wDeath 24` ⇒ 现行 Φ 的定价是 **1 条命 = 3000 拍**。
19 拍视界时网络没机会算这笔账（被迫近视，恰好表现为急躁）；1000 拍时算清了 ⇒ 选择**慢而稳**。
行为指纹：`firstKillTick` 1300→1639（**+26.1%**）· `nearEnemy4Ticks` −10.6% · `stopTicks` +15.5% ·
`stuckTicks` −30.9%，**但 dmg +4.9% / deaths +4.3%** ⇒ 谨慎是纯亏，不是取舍。

**c1 的量纲账（设计漏洞复盘）**：`wPace 12 × 20 杀 / span 18000` ⇒ 边际 **0.0133 分/拍**，
只有 `wSpeed(24/3000=0.008)` 的 **1.67×**；而"Φ 里跟完成时刻挂钩的总量"从 10.8 抬到 140（**13×**）。
**行为杠杆是边际价不是总量** ⇒ 13× 总量换来 −2.1%（不显著）。逐关中位仅 −0.55%，
去掉 S2012(−23.6%)/S2028(−21.4%) 后逐关均值 **+0.43%**（= 零）⇒ tick 加权均值是长关单点撑的。

**ac 无叠加**：`ac − max(a1,c1) = +1351`；可加性 `a1+c1−控件 = +783` vs 实测 +1192，残差 **+409**
⇒ C 单独 −2.1%，加到 A 上反而慢 2.6pp ⇒ **C 的效应不可组合 ⇒ 噪声。**

**★ 套利检验（关闭路线的真正理由）**：配对局 `r(Δticks,Δdmg)` = **+0.054 / +0.119 / +0.131**
（全为正），与 §143 阶梯的 +0.164/+0.099/+0.111 同向。**六条腿、四条独立样本 r 全为正 ⇒
更快的局同时挨打更少 ⇒ 速度与"打得干净"是同一能力的两面，不是取舍关系。**
若速度是偏好问题，提价应换来"更愿意冒险换时间"（负相关）；实测相反 ⇒ **提价买不到速度，只能买行为。
速度是症状，不是可优化的偏好。**

**守卫**：a1 89.00%/1.423/464.6/0 · c1 **88.86%/1.386/446.3/1** · ac 89.57%/1.354/446.5/0。
但胜率 McNemar **p=0.452/0.375/0.653 ⇒ 全部不显著**（c1 的 88.86% 是点估噪声）；
deaths/dmg 三腿全破而**控件自己就是 1.364/443.1** ⇒ 这两条阈值把基线漂移当成了干预代价，**定错了**。

**三处自纠**：① A 腿预注册守卫用的 `value_new_rms` **全仓恒为 0.0**（四腿×30 轮全零）= 死指标，
守卫等于没写（替代：`value` loss a1 it1 0.950 vs d1 0.540；`kl` 峰值 0.0443 < 0.05）；
② 预注册控件胜率写成 90.43%，实际 632/700 = **90.29%**；③ "视界一长会变快"方向假设错。

**判决：速度路线关闭，不跑第 4 腿。** 2×2（可见性 × 边际价）唯一空格是「可见 × 0.048」，
**预测它是错的所以不跑**：a1 已证明可见性本身让网络变谨慎，加价的唯一方向是"让命更贵" ⇒ 更慢。
要真提速只能重排 Φ 结构（如 `− wClock*ticks` 逐拍线性时间成本），而那必然推翻「1 命 = 3000 拍」
的现行定价 —— 另一个研究题。**速度此后只作结果指标。**

复现：`tmp/g6-speed-legs2.py` / `tmp/g6-speed-mech.py` / `tmp/g6-speed-stats.py`；
报告 `reports/g6-speed-ladder-verdict-20261118.md §9`（§8 = 预注册）；三个课程文件尾已回填。

**复核（21:0x，质疑「只训 30 it / 只看 it30 单点」）—— 两处撤回、一处改判：**

- **「只看 it30」不成立**（对 a1/ac）：达标线 7043 拍，a1 三点 8268/8374/8667、ac 8552/8654/8873
  ⇒ **最有利的点也高出 1225 / 1509 拍**。且 it30 对 a1 是最不利点、对 c1 是最有利点 ⇒ 选点偏差方向与判决相反。
- **「30 it 不够」对 a1/ac 反向成立**：腿内 `it10→it30` 配对 Δ = a1 **+399 [+80,+717] t=+2.45** /
  ac **+377 [+88,+667] t=+2.55** / 控件 d1 **−78（ns）** ⇒ **还在显著变慢**，再训只会更慢。
  DiD（腿−d1）= a1 **+477 t=+2.22 p=0.026** / ac **+455 t=+2.24 p=0.025**。
- **★ c1 改判**（原「FAIL 不显著、靠两关撑」→「未达判据、机制弱阳性」）：
  - **撤回「靠 S2012/S2028 撑」**：那个量是「c1 it30 vs **d1 it30**」= **两个都在动的靶子相减**
    （d1 自己 7952→7655），必然把差异挤到漂移不一致的关上。腿内看 c1 `it10→it30`
    **30/35 关变快、逐关中位 −6.3%、去掉最幸运两关仍 −4.61%** ⇒ **改善是广谱的。**
  - **撤回「C 不可组合 ⇒ 噪声」**：ac 的残差 +409 只证明「在 A 之上 30 轮看不到叠加」，
    A 的即时病态（+942）掩盖了 C 的慢效应，不能反推 C 无效应。
  - 真凭据：c1 腿内 Δ **−481 [−775,−187] t=−3.21**；DiD（c1−d1）**−403 [−796,−10] t=−1.97 p=0.049**
    （三腿 Bonferroni 0.147 未过）⇒ **弱阳性，不足以宣布成功，足以拒绝「纯噪声」。**
- **最硬的限制（原文漏写）**：四腿共用 `seed 7` / `rotate_seed 20261118` ⇒ **每腿 n=1 训练 run**；
  报的 ±299 拍只是 game 级 SE，**不含 run 级方差**。最粗噪声底：d1 自己三点极差 89 拍（1.16%）、
  d1/d3/d6 兄弟 run it30 互差 224 拍（2.9%）；a1 +1012 是它的 4.5×、ac +1219 是 5.4×。
  ⇒ 能说「本次 run 变化了 X」，不能说「γλ=0.999 会导致 X」，后者要 ≥3 个训练种子。
- **判决修正**：**A 关闭（证据稳固）· C 待定**（原判「整条速度路线关闭」对 c1 过早）。
  续跑预注册（**c1 与 d1 必须同时续到 it60**，否则重新引入漂移混淆）：(i) c1 自身 `it30→it60`
  Δ **≤ −300 拍**；(ii) 同窗 DiD **≤ −250 拍** 且 deaths ≤1.25 / dmg ≤445 不再恶化。两条都过才判 C 有效；
  若 DiD 落在 [−250,0] ⇒ 判「C 有效但买不到 8%」，理由换成量级不够。
- 复现 `tmp/g6-speed-robust.py`；报告 §9.10。

---

## §143 g6-speed 剂量阶梯结课（速度奖 ×1/×3/×6 全部无效 ⇒ 定价不是杠杆，`γλ=0.9481` 的 19 拍视界是）（2026-11-18）

**背景**：`kills/千 2.01→4.00` 立项前先做价格弹性筛选。三档 `g6-speed-d{1,3,6}` **只差 `wSpeed`**
（24 / 72 / 144，`speedEnd 9000 / speedSpan 3000` 不动），起点 `g5-lives.it230`，30 iter × 1.2M transitions，
eval 四点（it0/10/20/30）× 700 局 = 2800 局/档。面板 `classic35-safe-base` / 35×20 / lives 3 / hard /
**`--opening-connect` 开**（it0 = 90.29% / 632 clear / 21 max_ticks，与对齐臂逐位吻合）。

**主判：三臂全平，且方向与剂量相反。** 胜局 `ticks` it0→it30：d1 **7952→7655（−3.74%）** ·
d3 **−2.59%** · d6 **−0.92%**。配对 95%CI 全重叠（`[−582,−15]`/`[−532,+27]`/`[−404,+209]`）
⇒ 正确表述是**"没测到剂量反应"**，不是"反应为负"。it30 极差 **2.93% < 3%** ⇒ 预注册止损 d 触发。

**预注册五条止损，三条触发**：d（极差 2.93%<3%）· **a（d6 deaths 1.376 > 1.25）** · **c（d6 dmg 442.1 > 440）**；
b（胜率 89.57% ≥89.0%）与 e（熵 0.456–0.539）未触发。**⇒ 整条"用奖励价格买速度"路线关闭，不补剂量。**

**决定性机制（本报告唯一新知识）：`γ=0.998, λ=0.95 ⇒ γλ=0.9481 ⇒ GAE 优势视界 = 19.3 拍`**
（`worker/ppo/np_core.py:75,78`，`gamma_step=gamma**dt` 是 **per-tick**）。
`wSpeed` 是 `where(clearTick>=0,…)` **纯终端项** ⇒ 终端 TD error 往前衰减 `(γλ)^k`：
100 拍 4.8e-3 · 200 拍 2.3e-5 · 400 拍 5.5e-10 · 2952 拍 4.7e-69。
**缺口 2952 拍（7952→5000）在信号管辖范围（末约 100 拍）之外 30 倍。** 价乘 6，被乘的仍是看不见的信号。
补充：**γ=0.998 时视界理论上限就是 500 拍**（λ=1.0）⇒ 任何 λ 都到不了缺口。

**两处次要结构**：
1. **21% 的胜局在窗口外**：`clearTick ≥ 9000 ⇒ share = 0`（基线 131/632 = 20.7%，均值 7952/sd 3146
   使 9000 只落在 +0.33 sd）⇒ 对最慢的五分之一，`wSpeed` ×1 与 ×6 **完全等价**。实测 it30 零额占比 19.3–20.8%，三臂无差。
2. **真实余量只有设计书声称的 1/1.74**：设计按"单局 8407→5000"算 `Δshare=0.802`，但面板均值口径
   基线 share 已 **0.539**，真实 `Δshare=0.461` ⇒ 余量 **+11.1 / +33.2 / +66.4**（非 +19.3/+59.6/+118.3）。
   **×6 档全部动态范围 66 分 < 一次死亡 24×2.7 分**，即使完美响应也换不动 37% 的行为重排。

**治疗确已到达优化器**：d6 用掉 22% KL 额度（max 0.0216 · Σkl 0.193），d1 只用 8%（Σkl 0.121）
⇒ **d6 在参数空间动得比对照多 60% 却没变快**，排除"奖励没送达"。

**套利没发生（否掉原担心）**：同局配对 n≈571，`r(Δticks,Δdmg)` = +0.164 / +0.099 / +0.111（**全正**）
⇒ 快的局挨打更少，d6 的 Δdmg 反而最小（+7.7）。「拿血换时间」在 30 iter 内未出现
⇒ §7-② 的封口待办仍要做，但**不能拿它当本轮失败的挡箭牌**。

**分辨率自我修正**：设计声明 MDE 3%（215 拍，来自跨截面 SE 125 拍）。但臂内 it10/20/30 散布
d1 1.1% / d3 3.4% / d6 4.3% ⇒ **真实噪声底 ≈4%**，高于声明值。故 d1 的 −3.74%（配对 t=−2.06,
p≈0.04）在三臂 Bonferroni 后 ≈0.12，**不可宣布**。本轮只能作筛档，不能作判决级读数。

**下一步（2026-11-18 用户定：A 与 C 一起试，课程名仍留 g6 系列）** —— 三条腿已立项并过加载闸：
- **`g6-speed-a1`（A 腿）**：γ/λ `0.998/0.95 → 0.9995/0.9995`（γλ 0.9481→0.999000，视界 **19→1000 拍**），
  奖励 25 项逐字不动。直接检验 §3.1。已核 `gamma`/`lam` 走 `flat_overrides`（不会静默失效）。
- **`g6-speed-c1`（C 腿）**：γ/λ 不动，新增 **稠密逐杀配速** `+ wPace*kills*max(0,min(1,(paceEnd-ticks)/paceSpan))`
  （wPace 12 · paceEnd/paceSpan 18000）。**零改引擎 —— 修正本报告原判**：`kills`(idx1)/`ticks`(idx0) 是逐行累计列
  （`export-rl-rollout.ts:823-824`）+ 奖励 = `np.diff(Φ)`（`reward_library.py:961`）⇒ diff 后自动变成
  「每次击杀当场兑现」+「每拍按已完成杀数抽税」，**不需要 `killTicks[]`、不动 sim、不 bump METRICS_VERSION**。
  实测（`tmp/g6-ac-verify.txt`）：击杀步均值 +24.19、**非击杀步均值 −0.0252**（d1 为 **0.0000**）；
  端到端 7952→5000 拍 Δ **+55.0**（d1 只有 **+15.6** 且是终端脉冲）。满量程 12×20=**240 < wKill 300** ✓
- **`g6-speed-ac`（A×C）**：两者叠加。归因读法：ac 明显 > max(a1,c1) 才有乘性效应；ac ≈ max ⇒ 只有一方向真有效。

**预注册判据**（写进三份课程尾部）：主判胜局 ticks 相对控件 it30（7655）**降 ≥8%**（≈612 拍；
用 8% 而非 3%：换的是**信号结构**不是剂量，效应须超过阶梯实测噪声底 1.1–4.3% 的两倍）；
守卫 胜率 ≥89.0% / deaths ≤1.25（控件 1.364，要压回来）/ dmg ≤445 / base_destroyed=0；
A 腿另加 value_new_rms 连续 3 轮 >5× it0 或 kl >0.05 ⇒ 停。

**B 稠密时间税（不做）**：满量程与套利互斥 —— 3000 拍值 50 分需 `wTime≈600`（破 `wKill 300` 硬规则）；
压到 60 时 3000 拍只值 5 分。C 已经用 `kills` 门槛把套利口堵住（必须杀才拿钱），不需要 B。

**教训（跨腿适用）**：**凡终端项都受 19 拍视界约束。** g5-safe2 的 `wIdle`/`wThreat`/`wPostHit`/`wSpeed`
全部在同一射程外。以后写"时间/终局"类奖励，先算 `1/(1−γλ)` 与缺口拍数之比，比值 < 1 就别立项。

---

## §142 g5-lives 结课（2 命任务判负；但「生存价 ×1.5」买到机制量不买胜率，同权重回 3 命不亏）（2026-11-18）

**背景**：用户 2026-11-15 点名做任务侧实验 `lives 3→2`（`nn-training/curricula/g5-lives.jsonc`），
起点 `g5-safe2.it185`，奖励 = g5-safe2 的 17+8 项骨架把生存族统一 ×`lifeScale` 1.5（=3/2），
收入/瞄准/速度/探索/空射税不动；2 命全损 2×24×1.5+45=117=3×24+45，terminal swing 不变。

**训练实况**：235/500 iter（云端 worker 会话结束，非熔断），50.75M 训练步 / 119.0M 采集拍，8.0h；
KL mean 0.0029 · entropy 0.474 · KL→bc 0.037（末点仍近母本）⇒ 过程健康，**收益已饱和**（it50–235 均值 62.48，σ 1.87）。

**主判（2 命，700 局面板）**：末点 wins **62.97%**（门 ≥70）· easy 74.00（≥85）· hard 52.44（≥55）·
gameover 33.51（≤25）⇒ **DoD 5/11，3 条主判全 FAIL**；best it230 67.14（6/11）。
配对：last5 − it0 **+0.29pp（p=.906）**，平台均值 **+1.05pp** ⇒ 落 4pp 散布内，**判不成立**。
（it230 单点 +5.71pp/p=.023 是挑点，不得引用为先验——**it230 的 hard +11.11 p=.029 同理**。）

**机制层全部朝设计方向动**（it0→it230）：nearSq **−30%**（2614→1827）· 围夹 −3.0pp · hurt −11.3 ·
threat −0.75pp · bursts −0.11 · 承伤 −25.5 · 命打光率 29.29%→22.57%。代价：clearTick +541、
missRate +1.0pp、cells −4.6 ⇒ **省血是拿效率换的**。

**为什么机制量不换胜率（两处结构，都不在奖励射程内）**：
1. **2 死即输 ⇒ win ≤ P(死亡≤1)**。it230 实测 67.14 vs 上限 68.00 ⇒ **贴着天花板，只差 0.9pp**。
   奖励已把每命价提到 1.5×，死亡数只从 1.27 降到 1.18 ⇒ 再磨奖励不涨胜率。
2. **基地被拆是与命数无关的固定税**：2 命 7.14% / 3 命 8.14%（bc 8.43%），且**不掉一命却输的局占 27.6%（34/123）**
   —— 全是基毁 + 超时。⇒ `gameover ≤25` 这一门在 2 命下**构造上不可达**（即使命打光率压到 0 也 ≥7%）。
3. 未进设计的旁路：d≥2 的 224 局里 **27.2% 仍通关**，与 `puSpawnTank`（加命坦克生成）强相关（1.34 vs 0.22）
   ⇒ 2 命不是严格 2 死即死，天花板算术只作近似。

**最值钱的读数 = 同权重回 3 命**（`eval-it230-3life.jsonl`，同 700 局）：**83.00% vs 母本 81.86%（+1.14pp, p=.559）**；
命打光率 **8.00%→4.86%（−3.1pp）** · 承伤 **−36.68（p=.001）** · 死亡 **−0.15（p=.001）** · 出手 **+10.66（p=.002）**；
代价：missRate **+9.2pp** · 卡死 **+357** · nearSq **+1048**。⇒ **2 命训练不毁 3 命能力（下行风险=0）**，
「更耐打」与「更会打」在这套奖励下互斥，净胜率打平。**×1.5 生存价买到的唯一硬产物就是「命打光率 −39%」。**

**决定**：**不重开 2 命腿**。若目标是 3 命胜率，直接以 `g5-lives.it230` 替 `g5-safe2.it185` 当起点（免费 +1.14pp、
承伤 −36.7 显著、不 OOD）；要再动 2 命必须先修 `base_destroyed` 定价（−35 ⇒ ≈−90，同 11-18 总账结论），
否则 7.14% 固定税吃掉任何增益；`gameover` 门须拆 `lives_exhausted`/`base_destroyed`（eval `outcome` 现在混成一个，只能靠 `baseAlive` 事后拆）。

**口径边界（引用前必读）**：面板 = A 层 200 seed 池的**前 20 个连续 seed 前缀**（2000000001..020），
按铁律不作判决级读数，**未做满池复核**（200×35=7000 局，本机约 58 min）；所有 pp 只在同面板内可比；
bc 两处读数 60.86（独立 2 命 eval）vs 61.43（trainer it0）差 4 局，配对比较不受影响。
全文 → `reports/g5-lives-closing-20261118.md`；读数脚本 → `tmp/g5lives-closing-report.py`。

---

## §141 o2-polish 立项：奖励压力已拉满（clear−timeout **175.85 分**）⇒ 胜率杠杆改走语料侧（钉短板关 2:1 + greedy 供给翻倍）（2026-11-11）

**背景**：用户「再设计一门**并行**课程，期望在 o2-nomove 学会捡道具的基础上还能把胜率打磨到
**>95%**。起始权重用 **o2-notax3 最新权重**」。交付 = `nn-training/curricula/o2-polish.jsonc`
（465 行，**已立项 · 待开课**，agent 不启动训练）。奖励 **29 行 / 61 参数逐字继承 o2-nomove**
（= 已摘 `wMove` 的那一份，§140），改动**只在语料侧 13 个键**。

### 1. 缺口定位：不是全局，是两关；且两类败局都得砍

起点 `o2-notax3.it236`。A 层全 **48 个 eval 点 × 400 局 = 19200 局**（定集，采样策略），
**outcome 口径**分关均值（`tmp/o2-win-polish-stability.py` §3，
`tmp/o2-polish-stage-trend.py` 独立复核逐值相同）：

| 关 | 均值 | σ | 极值 | 末点 it235 |
|---|---|---|---|---|
| 2000 Crossroads | **95.33%** | 3.89 | 76–99 | 97 |
| 2001 Oasis | **94.98%** | 4.83 | 74–100 | 98 |
| 2002 Steel Fortress | **72.17%** | **11.05** | **39–91** | 67 |
| 2003 Brickworks | **71.96%** | **10.20** | **40–88** | 88 |

末点 **350/400 = 87.50%**（go 22 / to 28）。**>95% ⇒ ≥381/400（缺 31 局）**；
按均值两短板关**各需 +23pp**，按末点分关缺口 2002 缺 **29** 局、2003 缺 **8** 局。

末 5 点合池 2000 局：clear **84.85%**(1697) / timeout **9.15%**(183) / gameover **6.00%**(120)。
**只消灭 timeout ⇒ 上限 94.00%；只消灭 gameover ⇒ 90.85%** ⇒ **>95% 必须两种死法都砍**
（需 ≥1900 清，缺 203 局）。2002 败局解剖：timeout n=116（kills `{0:15, 1:87, 2:14}`、
idle 56%、hitRate .21、firstKill 1686）；gameover n=39（kills `{0:27, 1:12}`、threatTicks 115.6、
约 1306 拍死）⇒ 短板关不是「差一点」，是**打不死第二只 / 被贴死**。

**两个目标同向**（本课不是「牺牲拾取换胜率」）：捡到 ≥1 的局 clear **91.47%**(n=797) vs
没捡到 **80.47%**(n=1203)；`puGotBomb` clear **100.00%**(n=81)，`puGotFreeze` 只 **76.83%**(n=82)。

### 2. 决定性反证：奖励侧没有杠杆了

真 RewardFn 回放 notax3 自己的末 5 点 2000 局（`tmp/o2-winpolish-gap.py`）：

| 配方 | 行/参 | clear | timeout | gameover | **clear−to** | Δret(to−go) |
|---|---|---|---|---|---|---|
| S3 = notax3 | 28/59 | +120.24 | −55.60 | −90.23 | **175.85** | +34.63 |
| SM = nomove（本课继承）| 29/61 | +92.87 | −88.20 | −110.02 | **181.07** | +21.82 |
| SP = pick | 30/63 | +125.31 | −52.12 | −88.83 | 177.43 | +36.71 |

硬闸 #6 把 o2 新增/改动塑形项封在 `0.5×wWin = 30` ⇒ 一个新项最多改 175.85 的 **17%**。
逐项分解（2002+2003，clear−timeout）：**wWin +59.37 · terminal +40.00 · wKill +17.89 ·
wPace +17.76** · wHit +8.15 · wBasePressure +6.32 · wIdle +3.97 · **wMove −3.91** ·
wStuck +3.37 · wFast +2.72 · wWall +2.39。⇒ ① 价差由**主奖+终局+杀敌+拖时间**四项撑起，
全部已在式内且量级充足；② **`wMove` 是反胜率的** ⇒ 继承 §140 的删除对胜率**也是**正贡献。
§139 独立得出同一结论（「形塑项大面积失效」「更像观测/导航能力上限，不是定价问题」）。

**被证伪的候选 `nearSqSum`(idx74)**：原打算做「贴敌方向性 dense」。探针
（`tmp/o2-winpolish-probe.py`）三条独立证据判它**不可定价**：
① **与战斗成功正交** —— corr(kills) **+0.039**、corr(aimHits) +0.105、corr(threatTicks) **+0.001**、
corr(hurtWeight) −0.073；② **原始总量是时长代理** —— clear 195.22(ticks 1814) <
timeout **220.05**(ticks 3000)，而**按密度**反过来 clear .1111 > timeout **.0733**
⇒ 它量的是「活了多久」不是「贴得多准」；③ **方向在关间不一致** —— 2002 clear 214.57 >
to 152.24（对），2003 clear 257.84 < to **264.85**（反），2001 的 timeout 均值 **1137.62**
被**一局 7412** 拉爆（n=8，全程贴敌架枪拖满 3000 拍）⇒ **定价它等于奖励那个失败模式**。
另：`enemyDist` 373/400 是哨兵 −1、`playerLevel` 从不到 3 ⇒ **钢墙是永久掩体**（star 不够）。

### 3. 两处可测的语料缺陷（= 本课的全部改动）

**(A) 易关吃掉一半预算**（`tmp/o2-polish-quota.py`，notax3 末 40 it，quota 6144/关）：
collected 2000 **7340.8** / 2001 **7582.3** / 2002 **7219.9** / 2003 **7306.0**
⇒ 2000+2001 = **50.7%**，而它们已 95% clear。

**(B) greedy 配额是「供给受限」，不是「目标受限」**：target 2949 / collect_target 5898 /
cap **2.0** / **degraded 0.72 = cap_hit 0.72** / waves 1.10 / kept 17.48 局 dropped 15.80 局。
分桶供给 vs 目标：win **4998/2212 = 2.26×**（过剩）· loss **292/492 = 0.59×**（缺口）·
timeout **818/246 = 3.32×**。⇒ **抬 loss/timeout 比例只会加重 degraded**；正确杠杆是抬
**供给**（`oversample_cap`），比例保持 §139 已验证的 **12% 剂量**不动。
cap 外推：3.0 ⇒ loss 89% · **4.0 ⇒ 119%** · 5.0 ⇒ 148%。
（timeout 配额已由 `prefilter.timeout_targets` 自动路由到产 timeout 的关：
2000 23.4 / 2001 10.3 / **2002 133.8** / 2003 72.5，不是均匀摊。）

### 4. 改动声明（13 键，**组合臂** ⇒ 不做单变量归因）

奖励 29 行 / 61 参数 / terminal / scheme / PPO / eval **逐字继承 o2-nomove**；
任务侧不可动（AGENTS §0.2：enemies 2 / lives 1 / max_ticks 3000）。

| 键 | 值 | 依据 |
|---|---|---|
| name/out/traj/backup_dir/backup_prefix | `o2-polish` / `tmp/o2-polish/**` | §15.5 新实验新目录 |
| `bc` | `o2-notax3.it236.20261111-223820.json` | 用户指定起点；`kickstart_ref=true` 同一份兼作 π_BC 锚 |
| `paired_rotate_seed` | **20261124** | bc 与 nomove/pick(20261123) 不同 ⇒ **不可 McNemar 配对**，必须换 |
| `rotation_mode`/`_pinned`/`_per_it` | `pinned` / `"2002-2003"` / **1** | 缺陷 A |
| `greedy_quota.oversample_cap` | 2.0 → **4.0**（win .09/loss .02/timeout .01 与 `soft` **不动**）| 缺陷 B |
| `iters` / `max_hours` | **160 / 12** | 见 §6 |

**窗口数学**（40 it 实算 `worker/volume_waves.py::window_for`）：窗口恒 **3 关**；
出现次数 2000:**20** / 2001:**20** / 2002:**40** / 2003:**40** ⇒ 每关配额 `ceil(24576/3)=8192`
（基线 6144）：短板关 **1.33×**、易关隔轮 ⇒ 均 4096 = **0.67×** ⇒ **相对 2:1**，
且**四关都留在训练分布里**（零遗忘设计）。关闭 rotation ⇒ 原样全集（父腿行为不变）。
**不选 `per_it 0`**（只采 pinned，2× 密度）：2000/2001 已 95–98%，撤出分布的遗忘风险
大于多 0.67× 密度的收益；它只作预注册回退③。

### 5. 校验（python + TS 双侧 ALL PASS）

`tmp/o2-polish-verify.py` → `tmp/o2-analysis/o2-polish-verify.txt`（6 节）：

- **`course_formula_hash` 不变** `6c214b603656c24c`（奖励逐字 ⇒ 语义未变；注释不进 identity）
- **`corpus_identity_fp` 必须变** `7d8600edb9127803 → 4945a406743f7152`；
  vs o2-pick `d6b826d0dfead969`、vs notax3 `dea42e7fddd08fcd` ⇒ **异血缘，禁续跑**（§15.5）
- **`Φ_polish == Φ_nomove` 逐元素**（2000 局 × 真 RewardFn）**max|Δ| = 0**
- **硬闸 #6**：新增 0 / 改动 0 ⇒ **按构造 PASS**（继承项超 30 的 3 个豁免：wWin 60 / wWall 40 / wKill 36）
- **硬闸 #7**：全局 clear 92.87 > to −88.20 > go −110.02、**Δret +21.82 PASS**；分关
  2000 +20.55(n=13) / **2001 −12.71(n=8，小样本 inversion，已预注册)** / 2002 +24.43(n=116) /
  2003 +30.90(n=46)。**本课不加任何压低 timeout 桶的项**（z8 教训：无界 idle 税 ⇒ 96% 故意自杀）。
- **29/29 行人话注释独立成行、零行尾**（用户口径）；`load_course` 通过（rotation/greedy/per-tick 前置全合法）

`tmp/o2-polish-jsontest.ts` → `…-jsontest.txt`：TS 侧独立 `parseJsonc` 解析出同样 29 行/61 参，
formula/params/terminal/scheme 与 nomove 逐字节相同；配对回执 **兄弟课 = (空)** ——
`V=20261124` 无对端是**预期**（bc 不同 ⇒ 不可配对），且**不污染** nomove↔pick 那一对。

### 6. 顺手抓到一个判决口径陷阱：**win 旗标 ≠ outcome**（可复用教训）

`o2-win-polish-recon.txt` 第 1 节（`eval_summary.winRate`/`clears`）与第 2 节
（逐局 `outcome=="stage_clear"`）在 it235 差 **1 局**（351 vs 350）。补测
（`tmp/o2-polish-stage-trend.py`）发现这**不是笔误而是系统性偏差**：
**48 个点里 47 个有差**，Δ = **1–10 局**（均 **4.02 局 ≈ 1.0pp**；it200 差 **10 局 = 2.5pp**），
Δ 分布 `{1:6, 2:8, 3:5, 4:9, 5:7, 6:4, 7:5, 8:2, 10:1, 0:1}`。
成因 = §139 o2-fix 记的 ㉕ 暴露面（**cleared 但 `outcome≠stage_clear`** 的截断局）。

**纪律**：本课所有百分比门一律按 **`outcome=="stage_clear"`** 读；**控制台 pill 读的是 win 旗标**，
拿它对 95% 门会**系统性高估 ~1pp**（在 761/800 这种 1 局定生死的门上足以误判）。
已写进课程 §4②。McNemar 与分关趋势本来就用 outcome（`…-stability.py:102/116`），无需改。

### 7. 预算与开工前置

notax3 实测 **143 s/it 中位**、末 40 it **182**、p90 **191**（`tmp/o2-polish-budget.py`）；
按 200 s/it 外推 **160 it ≈ 8.9 h** < `max_hours 12`。
**rollout_sec 21.1 vs ppo_sec 154.3** ⇒ greedy 供给翻倍的墙钟增量 **个位数秒/it**（C3 几乎免费）。

**两个前置未闭**：① **B/C 锚 `polishbc`（notax3.it236，800 局 greedy / seed0 860001）尚未测** ——
notax3 档内只有父腿 notax2bc **690/800**，**不得代用**；② **worker 供给** ——
立项时 notax3 在 `job_pending` 停了 **69 min**，开课前须确认有节点认领。

### 8. 预注册判据与止损

判决 = **B/C 800 局 greedy**（§15.3 部署模式单独评估；§139 结论3「判决只认 B/C」，
null 的 A 层 70.5 vs B/C 64.8 = **A 层掩恶**），**与自身 bc 做同 seed 配对 McNemar**。

- **主0（用户目标 >95%）** B/C cleared ≥ **761/800 = 95.13%**（760 = 95.0% 只算平目标）。
  分档：≥**720**(90%) = o2 史上首次破 90 ⇒「显著进步」；≥**700**(87.5%) = 超 bc；< bc−1pp = **退步**。
- **主1** A 层 ≥**92%** 且 2002/2003 各 ≥**85%**。
- **主2 抗遗忘硬门** 2000/2001 各 ≥**93%**（bc 97/98）—— rotation 的代价必须为零。
- **主3** 拾取率 ≥**60%**（nomove 的目标不在本课重测，但不能退）。
- **主4/主5 是诊断门，不是止损门**（§139 结论5：o2-gq 机制门 FAIL 而胜率 +21.6pp，
  机械停腿会误杀）：`degraded` ≤**0.20**（bc 0.72）· loss 供给/目标 ≥**1.0**（bc 0.59）·
  volume 2002+2003 ≥**62%**（bc 49.3%）。
- **反签名（任一即停）**：2000 或 2001 <**88%** / B/C < bc−**3pp** / entropy <**1.00** /
  kl 熔断 / shots <**11** 发/局 / idle >**55%** / 全局 Δret ≤**0**。
- 检查点 **it40/80/120/160**。**回退顺序**：①C3 生效而胜率不动 ⇒ **供给不是瓶颈**，转
  obs/架构线，**不再加奖励权重** ②遗忘 ⇒ `per_it 1→2` ③短板不动且主2 有余量 ⇒ `per_it 1→0`
  ④拾取退 ⇒ 与 nomove 逐局对照，必要时回补 wMove。

### 9. 诚实边界

- **>95% 是愿景不是保证**：o2 史上**没有任何一腿 B/C >90%**（最好 o2-gq **691/800 = 86.4%**）。
  §139 结论4：单跑 checkpoint 级差异可达 **~18pp**；本课本地复核短板关单点 **σ≈10pp、极差 ≈50pp**
  ⇒ **7–10pp 的缺口正落在噪声带里**。若结果落在 **700–760**，**必须补第二 seed/臂**才能下结论。
- **C2 剂量弱**：短板关只有 **1.33×**（不是 2×），换来的是零遗忘。`z3-p2002` 的「钉 2002」先例判
  **不过**，但那是 **20 敌/3 命/基毁/2002 clear 6%** 的另一个 regime；本课是
  **2 敌/1 命/3000 拍/safe-base/69–72%**，不可直接外推（两个方向都不可）。
- **组合臂**：C2+C3 同时上，**不做单变量归因**；若成立，下一腿才拆。
- **为什么不「加跑 notax3」**：236 it 的 PPO 内部读数**健康且平**（kl 均 0.0097 / max 0.0573，
  >0.03 仅 3/236，>0.1 = 0；entropy 1.13–1.51 从不 <1.0；lr 恒 5e-4），
  **mean_ret 73.9→76.4（升）而 rollout winRate 84.50→84.97（平）**；评估是定集
  （48 点只有 1 个 (stage,seed) 集合）⇒ 振荡 = 策略不是语料；McNemar it230→it235
  **103/400 = 25.8% 的局换了结局**（70 输→赢 / 33 赢→输，翻转按关 `{2000:6, 2001:12, 2002:47, 2003:38}`）
  ⇒ **236 轮买到零净进步**，密集钱被花在已赢的局上。继续加跑 = 重复 notax2 的 reward hacking。
- 本课**不定价任何 metrics v13 新列**（idx79–84 立项时正被另一方改动）；所有测量只用 **≤78** 的稳定列。

**决策**：`DECISIONS.md §2026-11-11-goalnn-o2-polish-open`。

---

## §140 o2-pick 判负：55 it 买到「多走路」6.2σ、没买到「朝道具走」0.2σ ⇒ 立 o2-nomove 单变量臂（2026-11-11）

**背景**：用户「o2-pick 希望训练 NN 拾取道具，但 40 轮过去了拾取几乎没有变化，请分析原因」。
`o2-pick` = 从 `o2-notax3.it175` 热启动、25 行基线 + 2 行趋近势能（`wNear` 1.0/nearR 3、
`wApproach` .02/cap 20）+ `wPickup` 12→24（cap 2→1），80 it 探针，主判据拾取率 ≥70%。
立项时的假设是「终点奖不够大 + 缺接近梯度」。**该假设被本课数据证伪。**

### 1. 判决：拾取率在噪声里，且方向信号完全没被学到

A 层 12 个 eval 点 × 400 局（`tmp/o2-pick/eval_log.jsonl`；脚本 `tmp/o2-nomove-anchor.py`
→ `tmp/o2-analysis/o2-nomove-anchor.txt`）。it0 → it55：

| 读数 | it0 | it55 | Δ | 显著性 |
|---|---|---|---|---|
| **cellsVisited**（走过多少格）| 52.92 ±0.98 | 61.83 ±1.05 | **+8.91** | **6.2σ** |
| **拾取率** | 44.82% ±2.53 | 45.45% ±2.57 | +0.63pp | **0.2σ（噪声）** |
| 未捡局终局 `pickupDist` 中位 | 14 格 | 15 格 | +1 | 无改善 |
| 道具过期率（掉了没捡、1200 拍消失）| 21.2% | 27.5% | **+6.3pp** | 变差 |
| clear | 358/400 | 334/400 | −24 | 变差 |

逐点拾取率在 **37.5–48.3%** 之间摆动，OLS 斜率 +0.061pp/it（55 it 累计 +3.3pp，
小于单点 1σ=2.5pp 的两倍）⇒ **无趋势**。用户问的 it40 = 48.3% 是这段摆动的**最高点**，
不是进步：it45 就回落到 41.9%。

**这就是判决**：策略确实在学「多动」（6.2σ，真效应），但多动**没有指向道具**（0.2σ）。
`wPickup` 12→24 翻倍无效，`wNear`/`wApproach` 两行势能无效。
父腿自己的反签名（clear <346、拾取 <50%）在 it40 已触发。

### 2. 归因：一笔方向无关的真钱，压过了净零的账面引导

逐项回报分解（终局快照 = 累计 Φ_end；`tmp/o2-pick-decomp.py` → `tmp/o2-analysis/o2-pick-decomp.txt`）：

| 项 | it0 均值 | 占正奖励 | it40 均值 | 占正奖励 |
|---|---|---|---|---|
| wWin | +52.95 | 33.2% | +50.26 | 31.8% |
| wKill | +33.62 | 21.1% | +32.85 | 20.8% |
| **wMove** | **+32.90** | **20.6%** | **+34.78** | **22.0%** |
| wHit | +24.38 | 15.3% | +23.85 | 15.1% |
| **wPickup** | **+10.38** | **6.5%** | **+11.28** | **7.1%** |
| wNear / wApproach | −0.01 / −0.09 | — | −0.01 / −0.07 | — |
| 净回报 | 110.05 | | **107.06（下降）** | |

三条机制（**这是本节的可复用教训**）：

1. **真钱 vs 零和势能**。`wMove` 挂的是**累计计数**（`ticks − idleTicks` 单调增）⇒
   `r = Φ[i+1]−Φ[i] = +0.03/移动拍`，是**真 dense reward**，满量程 0.03×1600 = **48**，
   **100% 的局触发**（panel_max 48.00）。而 `wNear`/`wApproach` 挂的是**势能**：
   道具生成前哨兵 −1 ⇒ Φ=0，捡到**或过期**后哨兵又翻 −1 ⇒ Φ=0 ⇒
   `Σr = Φ_end − Φ_start = 0`（undiscounted 口径严格零和）。
   **一边每拍落袋，一边全程净零** —— 加权重改不了这个结构差。
2. **每决策步（K=10）价目表**：`wMove` 走 10 拍 = **+0.30/步，不问方向**；
   `wApproach` 靠近 1 格 = **+0.02**；`wNear` 1.0/格但**只在 3 格内生效**。
   方向信号 / 方向无关信号 = **6.7%** ⇒ 趋近只是噪声级调制。
3. **陡区从未到达 + 过期退款**。未捡局终局 BFS 中位 **14 格**（it0 n=131），
   `wNear` 的 3 格陡区没机会触发（终局 nonzero 仅 **0.5%**）。而 **21–28% 的掉道具局
   让道具 1200 拍过期**（`POWERUP_TIMEOUT_MS` 20000 ÷ `TICK_MS`）；过期与捡到**同样**
   把势能债还清 ⇒ **势能分不开「捡起来」和「拖到它消失」**。

**排除的两个备选解释**（都实测证伪，别再来一遍）：
- ✗「结构性 50% 天花板：道具掉在最后一杀上 ⇒ 立刻通关没机会捡」。证伪：未捡局**更长**
  （2067 vs 1628 拍）、首杀后剩余时间更多；且 `SimulationCombat.scheduleItemDrops`
  在 `isFinalEnemy && hasNextStage` 时把掉落**推迟**到 `pendingDrops`。
- ✗「观测层看不见道具」。证伪：`arch.policyExtra=true`，`pickupDist`/`pickupRelX`/`pickupRelY`
  在 obs scalar s32–34 进三头与 value 头；两侧 `METRICS_VERSION` 均 16。
  ⚠ 但 **obs s32 是曼哈顿 /50、metrics idx40 是 BFS 路径格数** —— 故意不同量，别混用。

**x20 的 86.9% 不可比**（`docs/nn/experiments.md §40`）：`x20-dodge-l3d2` 用
`wPickup` **4**（小 6 倍）、**8 项**公式、`terminal {}`、20 敌 ⇒ 每局 5+ 个携带者掉落
（o2 只有 **0.97**，it0 实测 386/400）、12900 拍（o2 3000）、it0 就 **76.5%**、爬到峰值用了 ~70 it。
o2 的 `enemies: 2` 凑不出携带者（需 spawn index 4，`bonusEnemyEveryNSpawns=4`）⇒
只靠精英掉落。**拾取/杀敌权重比两边都是 1.33** —— 比值不是差异所在，公式项数与掉落供给才是。

### 3. 为什么不是「把 wPickup 调到最高」（用户第二问）

用户问：既然 x20 那里「拾取(4) > 杀敌(3)、趋近梯度几乎没有竞争对手」，o2 能不能也把拾取调到最高？
**不能，三条硬障碍**：
1. **硬闸 #6**：o2 形态的塑形满量程上限 = `0.5×wWin` = **30**。`wPickup` 已 24 ⇒
   合法余量只有 24→30（+25%），而 12→24（+100%）已实测无显著效应。
   要压过 `wKill` 36 / `wWin` 60 就得破闸，而 `wWin` 是主奖、不能降。
2. **稀疏事件加权重不产生梯度**：24576 transitions 里只有 ~66 次拾取。
   把单次价抬到 30 仍是**同样稀疏的尖峰**，接近过程照样零信号。
3. **竞争者是 dense 的**：`wMove` 每步都发钱。稀疏尖峰 vs 密集补贴，抬尖峰不改密度比。

⇒ 正确方向是**撤掉竞争者**（dense、方向无关、真钱），而不是抬稀疏终点奖。

### 4. 立项：`o2-nomove`（单变量对照臂，**已立项 · 待开课**）

课程 `nn-training/curricula/o2-nomove.jsonc`（生成器 `tmp/mk-o2-nomove.py`）。
从 `o2-pick` **逐字**继承，**只删一行**：`+ wMove*min(ticks - idleTicks, moveCap)`
（30 → **29** 行）+ 删两个死参数 `wMove`/`moveCap`（63 → **61**）+ 5 个身份键。
**29 行每行上方独立成行写人话注释**（用户要求：注释不写行尾；注释不进 `course_formula_hash`）。

- **bc 与 `paired_rotate_seed` 20261123 故意与父腿相同** —— DECISIONS
  §2026-09-29-h4-nolane-open 的先例（同 bc + 同 rotate seed = McNemar 前提）。
  it0 必须复现父腿锚点：clear **358/400**、拾取 **44.82%**、idle **36.75%**、cells **52.92**。
- **剂量标定**（真 RewardFn，o2-pick it0 400 局；`tmp/o2-nomove-dose.py`）：

  | 配方 | clear | gameover | timeout | Δret(to−go) | 三桶排序 |
  |---|---|---|---|---|---|
  | S0 o2-pick 30 行 | 126.42 | −76.72 | −57.87 | +18.86 | PASS |
  | **S1 o2-nomove 29 行** | 93.33 | −99.44 | −94.85 | **+4.58** | **PASS** |

  赢−输价差 203.15 → 192.76（**收窄 5.1%**，真代价：清关局走得多 ⇒ wMove 在清关局给得更多）。
  硬闸 #6：新增项 **0**（纯删除）⇒ 按构造 PASS；被删项满量程 48 本来就超 30 包络 ⇒ 删它反而收口。
- **走 vs 站 边际差**（同语料实测，三口径都列）：平均 0.0346 → 0.0050 分/拍（**6.9×**）；
  边际（超免费额度且未命中）0.050 → 0.020（**2.5×**）；架枪（静止但持续命中）0.040 → 0.010（**4.0×**）。
  免费额度 `idleFree .35 × min(ticks,1000) ≤ 350` 拍，实测 **81.8%** 的局超出 ⇒ 边际口径才是多数局的真实感受。
- **校验全绿**（`tmp/o2-nomove-check.py` + `tmp/o2-nomove-ts-check.ts`）：文本层单变量 15 项 PASS；
  `course_formula_hash` `c622c26ebc756cc3` → **`6c214b603656c24c`**、`corpus_identity_fp` 亦变
  ⇒ 异血缘禁续跑（§15.5）；**奖励层逐元素** `Φ_child == Φ_parent − Φ_wMove`
  （max|resid| **8.5e-14**，n=400）；TS 侧 `dashboard/src/core/jsonc.ts` 解析出同样的 29 行
  （行内 + 项间注释两侧加载器都支持）。
- **预注册判据**：主0 拾取 ≥70%@it80（it40 ≥60%）；主1 **不坍缩** clear ≥330 / cells ≥45 / idle ≤50%；
  主2 未捡局终局 distMed ≤10 格 / 过期率 ≤21%。反签名（任一即停）clear <300 / idle >55% /
  cells <40 / 拾取 <40% 连续 3 点 / entropy <1.00 / kl breaker。
- **头号风险 = 站桩坍缩**（z2-r1 先例）。⚠ 顺带查清一个长期误读：**idx9 `stuckTicks` 是
  「当前连续段」长度、不是累计**（真累计 `stuckTicksCum` 未进公式，见
  `tools/sim/export-rl-rollout.ts:682`）⇒ 动一格**或打中敌人**就清零 ⇒
  「站着开火且命中」可以完全绕开 `wStuck`。摘掉 wMove 后剩下的反站桩力量只有
  wIdle(≤10) + wIdle2(≤25) + wStuck(≤20，可绕) + wPace(≤46，**局末才咬**) + wFast(≤28) + wWin(≤60，需 cells≥30)。
- **诚实边界（预注册，免得事后找借口）**：删 wMove **不创造**方向梯度，只撤竞争者；
  机制 1（势能零和）与 3（过期退款）**本课一个字没动**。若 80 it 后拾取仍不动 ⇒
  瓶颈在**势能形式本身**，下一步换**非零和**趋近记账（首次进入 N 格一次性给分 / 过期不退款的债务），
  或转查导航能力，**不是继续加权重**。
- 预算 iters 80 / max_hours 8；实测父腿墙钟 **187 s/it 中位**（56 个间隔）⇒ 80 it ≈ **4.2 h**。
  **agent 不启动训练**，人在控制台 :8900 拍板。父腿立项时仍在跑（it57），本课不触碰它的 out/traj/权重。

**决策**：`DECISIONS.md §2026-11-11-goalnn-o2-nomove-open`。

---

## §139 o2 系列结课（已停四腿：fast / def / fix / gqfix）—— greedy 混采是唯一成立的主效应（2026-11-10）

**背景**：o2 = 两敌 / 3000 拍 / 1 命，4 关（2000 Crossroads · 2001 Oasis · 2002 Steel Fortress ·
2003 Brickworks），bc = `o1-gq-fast.it256`。it0 锚点（800 局 greedy / seed0 860001）：clear
**598/800 = 74.75%**、gameover 158、timeout 50、wallMed 17.0、dmg/千拍 56.00。四条腿在
2026-11-10 先后停课；`o2-gq`（greedy 混采）与 `o2-gq100`（热启动冲 100%）**仍在训**，不在本
结课范围——gq 的读数只作主效应参照写在第 2 节。

**总账**：

| 腿 | 窗口 / iters | 唯一改动 | A 层最终 | 800 局判决 | 判词 |
|---|---|---|---|---|---|
| o2-fast（null） | 08:52–12:04 / 105 | 纯采样基线 | 290/400 = 72.5% | **B/C 518 = 64.8%**（−10.0 vs it0，p<1e-4） | 退步；A 层掩恶 |
| o2-def | 09:06–12:03 / 95 | +㉓ hurtEx / ㉔ threatEx | 320/400 = 80.0%（best 81.8） | **未跑 B/C**（A 层 ×2 = 654/800） | 定价成立、胜率不成立；idle 反签名 |
| o2-fix | 12:49–16:24 / 94 | +截断补偿 ㉕ | 275/400 = 68.8% | **B/C 566 = 70.8%**（−4.0 vs it0 ns；+6.0 vs null p=.0066） | 语义修正、非杠杆 |
| o2-gqfix | 16:29–20:41 / 113 | gq + ㉕ | 291/400 = 72.8% | **B/C 550 = 68.8%**（−17.6 vs gq80，p=1.4e-19） | FAIL；run 级坏盆地 |

**各腿判词**：

- **o2-fast**：B/C 比自己的 it0 低 10pp（配对 184 赢→输 / 104 输→赢），A 层同点只显示
  70.5% vs 74.3%（−3.8pp）⇒ **A 层掩恶**。退步形态 = 开枪数腰斩（23.4→12.0 发/局）、idle
  35.7→44.1%、零杀局 15.6→21.3%、dmg/千拍 79.1→92.2；hitRate 反从 .232 升到 .403
  （「只在稳的时候打」的苟签名）。
- **o2-def**：两行税是全式最强判别项（hurt SNR 3.1 / threat 2.7），但没换成胜率：it80 自查
  主 0 74/800 ✓、主 1 654 ✓、主 2 72 ✗（≤60）、主 3 1687 ✓、主 4 45.3 ✓、主 5 gameover 桶
  hurt 密度 89.3 vs 85.0 ✗、反签名 idle .432 > .4071 ✗。**过程项定价 ≠ 行为改变**；少挨打与
  赢不同向（it70 dmg 最低 32.9 但胜率 66%，it80 胜率 81.8 而 dmg 45.3）。
- **o2-fix**：㉓ 的直接暴露面只有 0.5–2.3%（cleared 但 outcome≠stage_clear 的局），结构上最多
  值 ~2pp；B/C −4pp vs it0、+6pp vs null（单跑轨迹差，不归因）。判「语义修正」：后续课程保留
  ㉓，但不再单独立腿。
- **o2-gqfix**：it80 B/C 550 vs gq80 691（−17.6pp，56/197 翻转，p=1.4e-19），clear 68.8% <
  it0 74.8% ⇒ 反签名触发、按预注册停腿。但 it80 判决局 timeout=0 / 截断=0 ⇒ ㉓ 在判决局
  **惰性**；49 个零杀拖局拿不到 +40 ⇒ 17.6pp 不归因于 ㉓，判 **run 级坏盆地**（A 层同点
  shots 12.0 vs 17.4、零杀 14.8% vs 4.8%、gameover 52 vs 29、stop 48% vs 40%）。

**横向结论（按证据强度）**：

1. **greedy 混采是唯一成立的主效应**：o2-gq（12%）it80 B/C 691/800 = 86.4%，vs null 64.8%
   （+21.6pp，p<1e-6）、vs it0 +11.6pp（p=2.7e-9）；对 null 的同 seed 配对在 gq 的
   it100/120/140/155 稳定 +11…+16pp（p≤2e-4）。A 层 it220 = 90.3%（100/98/73/90），仍在训。
2. **机制不是修顶墙**：gq 的 wall/千拍 14.5 vs null 10.7（反而升）；真正变化 = shots 16.6
   （null 12.0）、kills 1.80（1.44）、dmg/千拍 50.9（92.2）、零杀 6.4%（21.3%）。o1 的
   「greedy 修顶墙」在 2 敌 / 3000 拍**不复制**。
3. **判决只认 B/C**：null 的 A 层 70.5 vs B/C 64.8（差 5.7pp）；§136 教训②（A 层趋势可掩恶）复现。
4. **单跑 checkpoint 级差异可达 ~18pp**（gqfix）：<10pp 的效应在单跑设计下不可判；下一腿要
   2 seed/臂或换低方差判决量。
5. **机制门不能当 stop-loss**：o2-gq 的预注册主 0（wallPress −30%）FAIL，但胜率 +21.6pp；
   若按 it40 机制门机械停腿会误杀。
6. **形塑项大面积失效**（it90/it80 语料回放）：runCap 30 被 cellsVisited 中位 53 打满、
   fastCap 2000 只咬 19–22% 清关、dmgCap 200 顶帽 22–31%、dangerCap 100 顶帽 16–24%、
   pace 55–62% 为 0、wall2/stuck2/threat2/basePressure2 顶帽 0–0.3%；wLaneMove 符号反
   （clear 0.14 vs 命尽 0.26）。

**产物**：`tmp/o2-analysis/bc-it80.jsonl`（f80/g80/x80，2400 局）、`bc-gqfix80.jsonl`（800 局）、
`tmp/o2-{paired-x,reward-decomp,timeout-split}.mjs`；课程文件
`nn-training/curricula/o2-{fast,def,fix,gq,gqfix}.jsonc`；weights 归档 `nn-training/weights/o2-*`。

**停课状态**：四条腿已停（`trainingCourses` 仅剩 `o2-gq`、`o2-gq100`）。`o2-gq` it222 在训
（A 层 90.3%）；`o2-gq100` it3 在训（热启动 it205，it0 = 88.0%）。

**未结问题**：o2-gq it220 的残余 39 局失败里 **2002 占 27 局、27 个 max_ticks**（2002 的
73%），且多为「1 kill 后拖死」——更像观测/导航能力上限，不是定价问题；下一腿要么动 obs/架构，
要么按「2 seed/臂」重测 greedy 剂量与 wWall 重定价。

---

## §138 o2-def 立项：与 o2-fast 并行的防守定价臂（两行超额密度税 · 未开课）（2026-11-10）

**背景**：o2-fast 立项后用户令「再设计一门 o2 并行课，尝试其它训练方向」；四个候选臂
（防守定价 / λ 0.99 信用视界 / greedy_quota / 探索项）中选定**防守定价臂**。目标 =
it0 面板（§137 同批，800 局 greedy，面板与奖励无关）的 **158 个 gameover**。决策正文
`DECISIONS §2026-11-10-goalnn-o2-def`，课程文件 `nn-training/curricula/o2-def.jsonc`。

**it0 失败结构（为什么打「挨打的路径」而不是直接加 DPS）**：
- 击杀直方图 `{0:122, 1:32, 2:4}` ⇒ **77% 零击杀**死；死亡拍中位 **928**（q10 595 /
  q90 1642）、前 600 拍吃 **112** 伤 ⇒ 开局就被压在火线上，不是残血拉锯。
- 分关 n：2003 75 / 2001 51 / 2002 20 / 2000 12；gameover 桶每千拍密度
  `threatTicks` **128.2** / `hurtWeight` **85.0**，clear 只有 25.0 / 9.6、timeout 最低
  13.5 / 5.1 ⇒ 三种结局防守遥测完全分离，且**超时桶不吃这套价**（不补贴拖局）。
- 全式 22 项 + terminal 逐局回放（`tmp/o2-def-replay.mjs`）：clear **+103.7** /
  gameover **−90.1** / timeout **−80.4** ⇒ **失败价排序是反的**（早死比拖死便宜 9.7）。

**设计**（唯一改动 = 奖励两行）：
| | 公式 | 参数 | 免罚线 | 帽 |
|---|---|---|---|---|
| ㉓ 火线承伤超额税 | `- wHurtEx*min(hurtExCap, max(0, hurtWeight - hurtRate*ticks))` | w .4 / rate .012 | 12/千（clear 9.6 上方） | 120 raw = 48 分 |
| ㉔ 敌方火线驻留超额税 | `- wThreatEx*min(threatExCap, max(0, threatTicks - threatRate*ticks))` | w .15 / rate .03 | 30/千（clear 25.0 上方） | 160 raw = 24 分 |

任务侧（4 关 × count 2 / 1 命 200 HP / 3000 拍）、bc（o1-gq-fast.it256，
`a56281eb6efa6d26`）、其余 22 行奖励与全部参数、PPO 缰绳、eval 面板（2000–2003 ×
50 局 / every 5）、预算（300 it / 24576 T / 18h）**逐字同 o2-fast**。新语料键：
`paired_rotate_seed 20261111` / out·traj `tmp/o2-def` / backup `weights/o2-def` ⇒
`corpus_identity_fp` ecbd26f1… → **655183e2…**（AGENTS §15.5，不跨课续跑）。

**为什么是这两列（否决记录，全部本仓实测）**：
- **wDmg 是平税**：clear 已付 5.61、gameover 只多 10.4（damage 在 200 封顶）；
  本包每给 clear 加 1 分换 3.7 分 spread，wDmg 只换 0.6 ⇒ 靶向性 6×。
- **wDanger 已在咬**：gameover −30.63 vs clear −11.46，且超时桶 dangerTicks/千 148.4
  （长局低血）⇒ 分不开命尽与拖局。**burst/damageWhileLow 与 damage 共线**
  r=0.902/0.909 > E2 门 0.8 ⇒ 按门应替换而非叠加。**近敌/角会补贴拖局**：
  `nearEnemy4Ticks` 超时桶最高（627 vs clear 521）、`cornerWeightTicks` 超时 221 vs
  gameover 17。`hurtWeight ~ playerDamageTaken` r=0.778 < 0.8 ⇒ 可与 wDmg 共存；
  `hurtWeight ~ threatTicks` 0.641 ⇒ 两税形状不同（「挨打且贴脸」vs「驻留火线」）。
- 不动 terminal 命价（z2-r5all 的腿；混进来无法分解「路径定价」本身）。

**剂量标定**（800 局逐局真式回放，`tmp/o2-def-replay.mjs`；两税帽后合计）：
| 桶 | n | hurt 税 | threat 税 | 合计 | 付税局 | 单局最大 |
|---|---|---|---|---|---|---|
| clear | 592 | −3.3 | −2.1 | **−5.4**（中位 0）| 34% | −57.8 |
| gameover | 158 | −23.5 | −12.2 | **−35.7**（中位 −35.8）| 99% | −72.0 |
| max_ticks | 50 | −1.7 | −0.5 | −2.2（中位 0）| 24% | −24.4 |

⇒ gameover −125.8 vs timeout −82.6（死亡贵 43.2），clear−gameover 差 193.7 → **224.0**
（+15.7%）；相对剂量 **18.4%**（z2-r5tempo 同形税 9.3% 的 ~2×）。分关 gameover 税：
2000 −22.9 / 2001 −33.9 / 2002 −35.0 / **2003 −39.1**（主目标最重）。帽是**包络保险
不是旋钮**（z2-r5guard）：只咬 go 桶 p95（113.3/157.5）以上；不设帽时 2000 关一局
0 伤慢清关（2631 拍里 1061 拍在火线，threat 超额 982）单局 −147，会把清关打成负分。
剂量护栏（z2「Σ罚 < 多打收益」）：一杀 ≈ 18 + 3×2.82 ≈ 26.5；clear 桶中位 0、
p90 ≈ 20.5 ⇒ 正常清关最多付 0.8 杀；z2 的过剂量事故（−149 把命尽打到 +68）在此
剂量下不可复现。

**判据（课程头注 §3，预注册；B/C 满池 800 局 seed0 860001 greedy 3000 拍）**：
主 0 gameover ≤ **110**（−30%，≈3.5σ）；主 0b 111–134 = 方向对但欠剂量；**≥135 = 停腿**。
主 1 clear ≥ **598**；主 2 timeout ≤ **60**；主 3 clear 局 ticks 中位 ≤ **1804**；
主 4 dmg/千拍 ≤ **56.00**；主 5 gameover 桶 hurt/threat 密度降 ≥15%（行为真改了）。
反签名：clear < 598 / idle > .4071 / kills < 1.29 / dmg > 72.8 / entropy·kl 熔断。
回退顺序（一次只拆一块）：① 苟签名 ⇒ 先拆 wThreatEx .15→.08（暴露税最易逼出躲火线）；
② 白交税（gameover ≥135 而密度降 ≥15%）⇒ 判「过程项空转」，**不抢救**停腿；③ clear
掉 >2pp 且 gameover 也降 ⇒ 先降 wHurtEx .4→.25 再判。

**预注册的空转读法**：z2-r5tempo 同形密度税判平（clear −1.2pp、五项过程项四项反向），
结课结论是「过程项信号被终局信号淹没」。本臂是 2× 相对剂量的复测：**若仍判平 ⇒ 结论
是「这套 stack 上过程项定价失效」，不是「剂量不够」**；下一代按 E2 门做「替换 wDmg」
（单变量），不再叠加新税。

**判词**：无（已立项 · 未开课；开课由人在控制台 :8900 拍板）。验证只做离线部分：
`tmp/o2-def-check.py` 对账两课任务侧逐字同、公式 = o2-fast + 2 行、参数只多 6 个新键、
RewardFn 编译与新税数值（hurt 87@1000 拍 → −30；threat 90 → −10.8 含既有 ⑮ 平税；
帽后 1000/3000 → −76.3）、指纹分叉。

---

## §137 o2-fast 立项：两敌 + 3000 拍终局的无配额基线（it0 clear .7475）（2026-11-10）

**背景**：o1-gq 双臂结课后，用户令「基于 o1-gq-fast 最后权重开 o2（两敌关）」，
并就 greedy_quota 裁决「去掉，做干净基线」⇒ 新课 `nn-training/curricula/o2-fast.jsonc`，
bc = `o1-gq-fast.it256`（sha16 `a56281eb6efa6d26`）。随后用户再裁决「6000 拍太长，
改成 3000 拍：人类打的话 1200 拍足够」——决策正文
`DECISIONS §2026-11-10-goalnn-o2-3000-ticks`。

**设计**（课程头注 §2）：任务侧两处前移（敌数 1→2、`max_ticks` 6000→3000），训练侧
**不引入任何新配方**（奖励 22 行 / PPO 缰绳 / eval 关集逐字继承），只删 `greedy_quota`
⇒ 它同时是将来配额腿的 null 对照。`paired_rotate_seed 20261110`（新
`corpus_identity_fp`，与 o1 无血缘），未开课、未启动训练。
（2026-11-10 开课前又按 it0 数据重标了 3 个奖励参数，见文末「调参」。）

**it0 基线**（it256 权重、2 敌、800 局 greedy、seed0 860001）：

| 面板 | clear | timeout | gameover | wallMed | stuck≥800 | clearTicksMed | hitRate | dmg/千拍 | cellsMed |
|---|---|---|---|---|---|---|---|---|---|
| **3000 拍（判决）** | **.7475** | **50** | 158 | 17.0 | 35 | 1804 | .2324 | 56.00 | 53.0 |
| 6000 拍（只读诊断） | .7788 | 22 | 160 | 17.0 | 45 | 1822 | .2316 | 52.74 | 53.5 |

逐关 clear（3000）：2000 .910（to6）/ 2001 .755（to0）/ 2002 .780（to26）/
**2003 .545（to18）**。6000 面板里 >3000 拍的 clear 局只有 **27 局（4.3% of clears）**
⇒ 3000 口径的截断代价有上界；两面板对账（预测 .745/49 vs 实测 .7475/50）一致。
超时全在 2002/2003（2001 零超时）⇒ 若上配额腿，timeout 档要 stage-aware 派。

**面板执行口径**：首跑沿用旧复现命令 `--no-dist --dist-local 8`（103s），随后用
默认 dist 复跑同一面板（**30s**，self 409 / mac 176 / dsw 118 / kaggle 53 / a97 44）
⇒ **800/800 局逐字段一致（`tmp/o2-recon.mjs`，0 diff）**。异构节点同引擎同 seed
结果等价 ⇒ 判决面板**默认走 dist**（快 ~3.4×），本机退路只在控制台/节点全下线时用。

**判据锚点**（课程头注 §3）：主 0 clear ≥ **.8475**（+10pp）、主 1 timeout ≤ **33**、
主 2 clearTicks ≤ 1804、主 3 dmg/千拍 ≤ 56.00、主 4 hitRate ≥ .2324、主 5 wallMed ≤ 20.4 /
stuck≥800 ≤ 42；反签名 clear 掉 >2pp / dmg 涨 >30% / hit −15% / idle +10pp。
**与 o1 的 6000 拍读数不可相减**（o1 的 .9750 与 o2 的 .7475 不是同一面板）。

**判词**：无（基线记录，未开课）。开课由人在控制台 :8900 拍板；产物
`tmp/o1-probe/o2-it0-bc.jsonl`（3000）/ `…-6000.jsonl`（诊断），取数
`tmp/o2-verdict.mjs`，env `tmp/o1-probe/o2-env-course.json`（`tmp/o2-mk-env.py` 生成）。

**调参（2026-11-10，开课前，用户令「根据 it0 eval 的数据，合理调整 params」）**：
判决面板按 outcome 拆桶（`tmp/o2-it0-decomp.mjs`）：clear 592 / gameover 158 /
max_ticks 50（另有 6 局 `cleared=true` 与 gameover·max_ticks 同拍重叠，判决仍按全歼
口径）。关键读数：**45/50 超时局恰好 1 杀**，idle 58.8%、stuck 中位 904、命中中位
4 发（打了 48 发）、42% 承伤为 0 ⇒ 超时桶是「杀完第一只就不打了」，不是躲不开；
158 个 gameover 全部死在 200 承伤（1 命 200 HP、标准弹 100/发），2003 75 / 2001 51。
根因：反苟项按 6000 拍设计，旧口径 1 杀局在 3000 拍的天花板只有
(3000−1200)/1000×8 = **14.4 ≈ 一杀的价值**，拖满最后 1800 拍的成本 ≈ 放弃的那一杀。
改 3 个参数（其余 19 项与 terminal 不动）：`wKill 15→18`（第二杀承载整条胜利路径）、
`paceTicks 1200→1000`、`paceWindow 1000→800`（1 杀拖满罚 20、0 杀 30；clear 均值
只差 −1.3）。旧面板逐局回放（`tmp/o2-it0-reward-replay.mjs`，只含已导出项）：
clear 110.8→115.7、timeout −63.9→−66.5、gameover −56.6→−57.6 ⇒
**clear−timeout 差 174.7→182.2**。不动的依据：danger 两档在 hpRatio<0.4 才触发，
而 200→100→0 不经过 0.4（超时桶 42% 零伤、其余半血）⇒ 无作用面；wDmg/wThreat 是
「少挨打」的价格，但 gameover 是能力缺口，抬价会连「杀第二只」一起压；idle/stuck/wall
在超时桶已合计 −54.8。**eval 面板不受奖励参数影响**（greedy 不用奖励）⇒ it0 读数与
判据锚点不变、无需重跑；`corpus_identity_fp` 含 reward ⇒ `71afd4f8…` → `ecbd26f1…`。
决策正文 `DECISIONS §2026-11-10-goalnn-o2-it0-params`。

---

## §136 o1-gq 双臂结课：fast 八门全过 / warm 承伤反签名判负；degraded 过程门语义会把成功跑一律停下来（2026-11-10）

**背景**（课程 `nn-training/curricula/o1-gq-{fast,warm}.jsonc`，判词已回填文件头）：
o1 第 3 轮，两臂从各自 fix2.it80 冻结归档起，奖励逐字不动、只加 `greedy_quota`
语料配方（fast win/loss/timeout=.10/.02/.045，warm=.10/.02/.08，cap 2.0 soft）。
2026-11-10 00:36/00:38 开课，用户裁决「不跑了，结课」：fast it256 / warm it254
（各约 6h57m，未跑满 300；零 error 零熔断）。停课经控制台 `stopCourse`。

**B/C 满池判决**（800 局/权重、seed0 860001、greedy、同 seed 配对；产物
`tmp/o1-probe/gq-{fast,warm}-bc.jsonl`，取数 `tmp/o1-gq-verdict.mjs`）：

| | fast it0→it256 | warm it0→it254 |
|---|---|---|
| clear | .8313→**.9750**（127:12，p<1e-4） | .8812→**.9637**（90:24，p<1e-4） |
| wallMed | 18→7（−61%） | 19→10（−47%） |
| stuck≥800 / timeout | 69→21 / 38→4 | 118→7 / 67→1 |
| hitRate | .215→.292 | .337→.457 |
| dmg/千拍 | 47.8→19.5（−59%） | 22.5→**39.1（+74%）** |
| cellsMed / idle | 30→34 / −6.7pp | 32→32.5 / −8.4pp |
| 判词 | **8/8 + 零反签名 = 通过** | 主6 FAIL + dmg 反签名 = **不通过** |

逐关：fast 2003 .455→.935；warm 2003 .690→.870。warm 的 timeout 67→1 但
gameover 28→28 持平、承伤 +74% ⇒ 超时局转成了「激进换血」，与 fix2 加重罚项
的代价同构——语料侧路线买到了顶墙/卡死/超时，没买到躲弹。

**教训①（过程门语义）**：`degraded = any(bin<target)`（`loop_volume.py`）在
soft=true 下无法区分「采集故障」与「策略改善 ⇒ 失败供给枯竭」。两臂全程
degraded（warm 255/255 + cap_hit 全真；fast 252/257，最长连续 113），课规
「连续 5 轮停腿查供给」自 it5 起被击穿而未停。fast 的 timeout 档 **it1 起供给
即 0**（it80 eval 估计 .1664 未兑现，供给三口径不一致的预警应验）；loss 档
1026→103 随训练枯竭。后续课程的过程门必须区分两型，否则成功的跑一律被停。

**教训②（A 层趋势可掩恶）**：warm 承伤在 A 层 51 点上持平（27.7→28.0），
B/C 才露 +74%；A 层 cellsMed 降（33→26）而 B/C 平（32→32.5）。前缀子集
仅趋势、跨面板不相减的纪律再次兑现。

**归因缺口**：两臂 null 腿均未立（开工前置③未闭环）⇒ 只能说「从该起点
继续训练 N 轮（含 greedy 配额）后的读数」，不能分解 greedy_quota 独立贡献；
且 mid-run 后硬负样本枯竭、语料实质以 win 为主。it0 sample 双口径未补
（主门全 greedy 口径，不影响判决）。fast 的「通过」要写成「greedy 语料可修
顶墙」的可复用结论，需补 null 腿。

---

## §135 w1-null / w1-thcost 收官：三窗单调恶化，事件当拍价动得了机制量、守家反而变差（2026-11-07）

**背景**（plan `classic35-path` §8 / DECISIONS `§2026-11-07-goalnn-w1-thcost-negative`）：
P3-A 假设 `−wThCost*ΣthCost*`（`wThCost 0.1059`，C2 的 p95=170 ⇒ 满量程 27.75 < 30）
把基地威胁搬到决策当拍，绕开 GAE 19.3 步信用窗。两课同批开、A 层 400 局/点、
统计单位 `(stage,seed)`、三窗 it20/50/100 分别报（不合并）。

**三窗读数**

| 窗 | Δwin | Δbase | Δkills | Δcells | McNemar 01:10 | p |
|---|---:|---:|---:|---:|---:|---:|
| it20 | +7.00pp | −4.75pp | +1.18 | +9.1 | 71:43 | .0087 |
| it50 | 0.00pp | −1.00pp | +0.60 | +12.3 | 69:69 | 1 |
| it100 | **−9.50pp** | **+9.25pp** | −1.65 | −9.4 | 50:88 | **.0012** |

run-average（21 公共点 / 400 seed）Δ **+0.19pp**、95% CI [−1.04,+1.38] 跨零 ⇒ 全程无效应。
逐点 Δwin 峰值 it25 +12.75pp 是**收敛速度红利**：两腿 win 都从 it0 的 .1825 爬到 it50 的
.2500，null 追平；it55 起方向翻转，it100 反超。it50 时看到的 run-average +3.33pp（CI 不跨零）
被后半段抵消 ⇒ C8 边界「run-average 含适应期、不能读成末点能力」在此应验。

**机制量（C 方案只读探针，it50 归档权重，200 局/腿，`--seeds 0-49`，同 seed 配对）**

| 口径 | 配对 Δ | 95% CI | 按关下降 |
|---|---:|---|---:|
| ΣthCost 总量（预注册口径） | **−10.19** | [−18.73,−1.89] 不跨零 | **4/4** |
| ΣthCost / 决策步（速率） | −0.0031 | [−0.0196,+0.0136] 跨零 | 2/4 |

40 局哨兵的「1/4 关下降、CI 跨零」是小样本功效不足，扩到 200 局翻成 4/4；但速率口径
跨零 ⇒ 总量下降主要来自**局更短**（totalSamples 161844 vs 171246，−5.5%），
不是每拍威胁率下降。**判据 ① 按原口径通过、归因不纯；②（base −8pp）未过且反向；
③ 地板 `win ≥ null −2pp` 被 −9.5pp 击穿。**

**判读与后继**：稠密信号学到的是「缩短暴露」而不是「在威胁下守住基地」—— 正是 plan
§8-A 的「机制量动了 = 梯度吃了饵，不等于守家变好」。价格侧第 9 次同型负结果
（z11-cost 拆项 / w1-thcost 加项）⇒ **别再调 `wThCost` 剂量，方向可反转**。
两腿 kl 3–6e−3、entropy 峰值 1.437 未破 1.6、无 error/熔断；但 `w1-null` mean_ret
38.3→14.2 持续下滑（命中止损），腿仍在跑 ⇒ 停课由用户手工。
后继：P2-B 窗口切分（C3 一致率 33.4% 已否决全局混合）、C9 的 20 轮 PPO、原题 36000 拍
剂量重标定、人类 clear 带、P4 的 7,000 局同段验收。

**边界**：4 关 / 20000 拍机制脚手架，非原题 35 关 / 36000 拍；探针用 it50 权重且各自
on-policy，it100 未重采；两个显著 p 都是**单窗 400 局配对**，不是 41 点复用的上界。

**验收**：`tmp/w1-probe/w1-verdict.py --probe rollouts-it50` → `verdict-it100.txt`、
`verdict-rollouts-it50-21pts.md`；归档 it100 两版权重；全文 `reports/w1-close-20261107.md`。

---

## §134 C4 离线 AUC 探针：pf 高可解码，但 12 维基地威胁不是唯一载体（2026-11-07）

**背景**（plan `classic35-path` §5 C4）：critic 冷、标定差，不能直接拿 `V(s)` 的 AUC
判断“输入里有没有守家信号”（那是循环论证）。本探针冻结 z10.it233 的 `pf`，只训练
logistic probe：`outcome=base_destroyed ∧ end_tick−t≤W`，W = 50/100/200 拍；
并对 `POLICY_EXTRA[25:37]` 做置零消融。

**口径**
- 数据：`tmp/p0-c9/rollouts` **200/200** shard · **159,471** 决策步 · metrics v16 ·
  4 关（3/6/16/22）· z10.it233 sha16 `46489ad5c065c375`。
- `pf` = `policy_features`（**不读 value_head**），当前 **185 维**（128 hidden + 57 extra）；
  消融列是 `pf[153:165]`，即 `POLICY_EXTRA[25:37]`（基地威胁/环墙/TTI/相对向量/各侧敌距）。
- 标签只用 t 时刻特征与 terminal tick；非 `base_destroyed` 局全负。
- 5 折按 `(stage, seed)` 分组；训练抽样 = **全部正步 + 3% 负步**，每局按实际入样概率
  回补并归一（每局总权重相同），池化入样率 **3.3%–4.3%**；评估用**留出局全部步**。
- 95% CI = 按局 cluster bootstrap 500 次；`PR-AUC` = average precision，与 prevalence 同报。
- critic 基线读 shard 的 `value.npy`，并按 **`−V(s)`**（低 V = 高风险）计风险 AUC；
  原始 V 的 AUC 一并留档（`raw_value_auc`）。

**读数**

| W（拍） | 正步 / 步数 | prevalence | full AUC [95% CI] | 去 12 维 AUC [95% CI] | Δ AUC | full AP | 去 12 维 AP | critic −V AUC [95% CI] |
|---:|---:|---:|---|---|---:|---:|---:|---|
| 50 | 545 / 159,471 | 0.34% | **0.974** [0.963, 0.985] | **0.945** [0.921, 0.968] | 0.029 | 0.217 | 0.199 | 0.899 [0.871, 0.926] |
| 100 | 1,090 / 159,471 | 0.68% | **0.968** [0.957, 0.979] | **0.942** [0.917, 0.962] | 0.027 | 0.339 | 0.243 | 0.887 [0.852, 0.917] |
| 200 | 2,180 / 159,471 | 1.37% | **0.952** [0.932, 0.966] | **0.928** [0.901, 0.951] | 0.024 | 0.441 | 0.342 | 0.872 [0.836, 0.903] |

critic 原始 V 的 AUC 为 **0.101 / 0.113 / 0.128**（反向；低 V = 高风险是预期方向，
不是“无信号”）。

**判读**
- 三窗 full AUC 都高（0.952–0.974），说明同一份 `pf` 里**线性可解码**出“基地将在
  W 拍内被毁”；这不是 critic 已经在用它的证据。
- 去 12 维后仍 **0.928–0.945**，只掉 **0.024–0.029**，低于预注册的材料性阈值 0.05
  ⇒ 机械读法 **`redundant_signal`**：基地威胁信息在 obs/其它 `pf` 列里有多处载体，
  12 维不是唯一来源；但并非零贡献。
- critic `−V` 风险 AUC **0.872–0.899**，比 probe 低 **6–8 个点**：critic 不是完全看不见，
  但排序确实弱一档；W 越短差距越大（W50 0.899 vs 0.974）。
- full AP 0.217/0.339/0.441 远高于同窗 prevalence，但三窗 prevalence 不同，**不跨 W
  直接比 AP**。
- 决策：**辅助预测头的边际低，先做 P3-A（把基地事件搬到当拍）**；value 预热仍是
  C9 的账，不作为本探针的直接处方；`full` 高而消融仍高，不支持“表示层缺失 ⇒ ch17”。
  critic 与 probe 的 6–8 点差距保留为“critic 弱一档”的归因线索，不单独立腿。

**边界**：单 checkpoint / 4 关 on-policy shard / 20k 拍训练期 rollout，不是 w1-null 的
36k 面板；标签是“基地毁前 W 拍”，不是“守家动作正确性”；logistic 只测线性可解码性，
AUC 低不等于非线性模型也低；训练抽样保留全部正步改变了训练类先验（评估仍自然 prevalence）。

**验收**：`test_p0_auc_probe.py` **8 passed**；ruff + mypy 绿；
`bash tools/githook/nn-py-safe.sh nn-training/tools/p0_auc_probe.py --shards tmp/p0-c9/rollouts`
可复算；产物 `tmp/p0-c4/auc.{json,md}`（smoke `tmp/p0-c4/smoke.*`）。

---

## §133 C3 双教师 argmax 一致率：33.4%，否决全局混合（2026-11-07）

**背景**（plan `classic35-path` §5 C3）：bc-v6（pick）与 z10.it233（fight）各有自己的
argmax。若按概率全局混合，主头不一致的状态会被平均成两边都不想要的策略；先量一致率，
<60% 就按窗口切分（§7 P2-B）。

**口径**
- 数据：`tmp/p0-c9/rollouts` 的 **80/200** shard（按 stage 轮转，4 关覆盖），**63,193**
  决策步；metrics v16。
- A = `bc-v6-train/weights.json`（sha16 `ec9dc6804fd2aef6`）；B = z10.it233
  （sha16 `46489ad5c065c375`）。
- 主读数 = 掩码 argmax 的 `(move, fire)` 同时一致。`hold` 的合法掩码是方向相关的
  （shard 只存执行方向那一版），只在“两人同一个 move 且 = 执行 move”时精确比较；
  不拿未知掩码猜。95% CI = 按局 cluster bootstrap 2000 次。
- 状态层非互斥：`pickup_near` = `0≤pickupDist≤6`；`enemy_fire_lane` = `leadHit*` 任一；
  `base_threatened` = `thBreach/thBreachAimed/thDirect/thDirectAimed/thBulletsAtBase` 任一；
  `tactical_any` = 三者并集；`none` = 补集。

**读数**

| 层 | 决策步 | move | fire | **move+fire [95% CI]** | full (可判 n) | hold (可比 n) |
|---|---:|---:|---:|---|---|---|
| all | 63,193 | 41.8% | 78.9% | **33.4% [32.5, 34.3]** | 25.6% (58,263) | 92.3% (16,175) |
| pickup_near | 4,258 | 30.5% | 82.5% | **25.2% [21.1, 29.8]** | 19.8% (3,996) | 97.8% (811) |
| enemy_fire_lane | 13,182 | 45.3% | 88.0% | **40.2% [38.9, 41.7]** | 33.2% (12,105) | 95.0% (4,228) |
| base_threatened | 6,799 | 42.8% | 76.6% | **34.4% [31.6, 37.5]** | 26.9% (6,363) | 89.9% (1,904) |
| tactical_any | 20,861 | 42.4% | 83.1% | **36.0% [34.5, 37.4]** | 29.0% (19,334) | 93.9% (5,977) |
| none | 42,332 | 41.5% | 76.8% | **32.1% [30.8, 33.4]** | 23.9% (38,929) | 91.3% (10,198) |

**判读**
- **全部层都 <60%**，因此不做全局混合，改按窗口切分（§7 P2-B）。
- 分歧主要在 **move（41.8%）**，不是 fire（78.9%）；`hold` 在可比子集上 92.3%，
  不是主要矛盾。`full` 的分母是 58,263 可判步（不含 4,930 个 hold 掩码不可比步），
  不与 33.4% 的 63,193 全步同分母；同一可判集上 move+fire 为 27.8%。
- **pickup_near 最差（25.2%）**：拾取附近恰是两种教师分歧最大的状态，全局混合会
  直接抹掉 pick 行为；`enemy_fire_lane` 最高（40.2%）也仍远低于 60%。
- 低一致率只否决全局混合，**不等于**按窗口切分已被验证；后者仍需单独实验。

**边界**：B 就是生成这批 shard 的 z10.it233；只做同一状态上的 argmax 比较，不重跑仿真、
不改课程；80/200 是 stage 轮转抽样；4 关 hard，跨关/跨难度不可直接外推。

**验收**：`test_p0_teacher_agreement.py` **7 passed**；ruff + mypy 绿；
`bash tools/githook/nn-py-safe.sh nn-training/tools/p0_teacher_agreement.py --max-games 80 --threads 8`
可复算；产物 `tmp/p0-c3/agreement.{json,md}`。

---

## §132 C1 价格腿效应量上限：6/10 项低于 30 分（2026-11-07）

**背景**（plan `classic35-path` §5 C1）：价格腿已经跑过多次，但缺一张「就算该项满量程
移动，最多能改多少 return」的表。没有这张表，低于可测阈值的项会被反复抬价。

**口径**：只审**价格侧** `w*`；`最大差额 = |Δw| × 项内最大量`。cap 优先取公式自带
上限（`pickupCap`/`brickCap`/`thCostCap`/`approachCap`/`nearRadius`），`wBase` 取基环 8 格；
`wDmg` 无公式 cap，用 `tmp/p0-c9/rollouts` 200 局末行 `playerDamageTaken` 经验最大
**1172**。阈值 = **30 分**（P0.1 的「<30 = 不可测」）；8pp 是 win-rate MDE，表里只列
比值，**不与 30 分同单位比较**。

**读数**：

| 腿 | 参数 | 旧 → 新 | 项内最大量 | 最大差额 | 判决 |
|---|---|---:|---:|---:|---|
| z5-pick | `wPickup` | 4→7 | 6 | 18.00 | 不可测 |
| z5-pick (max) | `wPickup` | 4→20 | 6 | 96.00 | ≥30 |
| z9-r4 | `wPickup` | 4→8 | 6 | 24.00 | 不可测 |
| z9-r4 | `wNear` | 0→.7 | 3 | 2.10 | 不可测 |
| z9-r4 | `wApproach` | .02→.05 | 12 | 0.36 | 不可测 |
| z9-r4b | `wBase` | 3→7 | 8 | 32.00 | ≥30 |
| z10-maze-t | `wBase` | 7→3 | 8 | 32.00 | ≥30 |
| z10-maze-t | `wThCost` | 0→.06 | 220 | 13.20 | 不可测 |
| z10-maze-brick | `wBrick` | .25→1 | 12 | 9.00 | 不可测 |
| z11-cost | `wDmg` | .12→.025 | 1172 | 111.34 | ≥30 |

**判读**：
- **6/10 低于 30 分**：wPickup 4→7 / 4→8、wNear、wApproach、wThCost、wBrick。
  这些项单独满量程也不够解释一个胜率台阶；继续抬它们没有信息量。
- **wBase 3↔7 = 32 分**，刚过线；但 z9-r4b 的实际读数仍为负 ⇒ 上限大不等于行为
  会被买到。
- **wDmg 下调上限 111.34 分**（经验 max 1172），但 z11-cost 的 `dmg/局` 没降、C8
  配对 win **−2.84pp** ⇒ 上限只是「可能性」，不是实现效应。
- 4→20 的 96 分是历史最高档；实际测过的 4→8 只有 24 分，不能拿 96 分替 4→8 辩护。
- `wNear`/`wApproach` 同距离族，单行上界不可相加；净额要逐状态对账。

**边界**：固定轨迹/metrics 的代数上限，不是行为响应预测；训练侧 (`lr`/`kl`/`ent`)、
换起点、BC 不在表内。`wDmg` cap 是 200 局经验最大值，换关集/策略会变。

**验收**：`test_p0_effect_ceiling.py` 4 passed；ruff + mypy 绿；
`bash tools/githook/nn-py-safe.sh nn-training/tools/p0_effect_ceiling.py` 可复算；
产物 `tmp/p0-return/effect-ceiling.{json,md}`。

---

## §131 C2 ΣthCost 分布：池化 p95=170，隐含 wThCost≈0.106（2026-11-07）

**背景**（plan `classic35-path` §5 C2）：z10-t 的判据「ΣthCost/局 降 ≥15%」因
`eval_log` 未接 thCost 列而从未可测；P3-A 又必须用**实测 p95** 定剂量，不能用
`thShotsAtBaseCum=3000` / `thCost*=4000` 的校验上界。本探针只读现成 RL shard。

**口径**：`tmp/p0-c9/rollouts`（z10.it233 的 4 关 × 50 seed）· **200 局 / 159,471 决策** ·
metrics v16 · 每局 `ΣthCost = metrics[N,85..88]` 末行之和（四列为逐决策累计成本流，
不再逐行求和）· p50/p95/p99 按**局**统计 · p95 CI = 按局 bootstrap 2000 次
（seed 20261108）· `w@18 = 18 / p95`。

**读数**：

| 关 | 局 | 决策/局 | mean | p50 | p95 | p99 | max | p95 95% CI | w@18 |
|---|---:|---:|---:|---:|---:|---:|---:|---|---:|
| 3 | 50 | 437.5 | 81.20 | 78.50 | 132.65 | 168.04 | 170.00 | [120.00,168.20] | .1357 |
| 6 | 50 | 596.9 | 80.54 | 84.00 | 152.10 | 159.57 | 163.00 | [112.84,159.85] | .1183 |
| 16 | 50 | 748.9 | 112.54 | 101.00 | 197.20 | 251.71 | 262.00 | [154.55,252.55] | .0913 |
| 22 | 50 | 1406.1 | 103.70 | 93.50 | 184.30 | 216.01 | 241.00 | [148.30,218.05] | .0977 |
| **pooled** | 200 | 797.4 | 94.50 | 88.50 | **170.00** | 241.00 | 262.00 | [154.05,187.00] | **.1059** |

四轴 pooled p95：`thCostBreach` 116.05 · `thCostBreachAimed` 40.10 ·
`thCostDirect` 46.05 · `thCostDirectAimed` 28.00；零成本局 1/200（stage 6）。

**判读**：P3-A 若以「p95 局总成本 = 0.3×wWin = 18」定单价，池化基线要求
`wThCost≈0.1059`；分关 p95 132.7–197.2 ⇒ 0.0913–0.1357。stage 16 最高，符合
「Crossroads 的破墙/直击暴露最长」的直觉。**这是剂量换算，不是开课判决**；
A 臂仍要过机制量移动 + win 地板。p95 CI 的宽度（154–187）就是本批的噪声上界，
跨批比较必须同关集同面板。

**边界**：z10.it233 的 20k 拍训练期 rollout（含探索），不是 w1-null 的 36k 拍面板，
也不是 z10-t 训练后的策略；不能拿它当 eval 能力读数，也不能据此直接选 P3-A 单价。

**验收**：`test_p0_thcost.py` 5 passed；ruff + mypy 绿；
`bash tools/githook/nn-py-safe.sh nn-training/tools/p0_thcost.py` 可复算；
产物 `tmp/p0-thcost/thcost.{json,md}`。

---

## §130 C9 critic 标定：it233 仍压缩+偏置；value-only 只训 value_head（2026-11-07）

**背景**（plan `classic35-path` §5 C9）：z10 的失败无法区分「策略没学好」与「critic 尺度/偏置
把优势估计带歪」。取 z10.it233，4 关 × 50 seed 的 on-policy rollout，`V(s)` 对
`metrics.npy` 现算的 MC return 做标定；并落地只训 value 头的预热路径。

**口径**：关卡 16/22/3/6（z10 的 4 关）· 200 局 / 159,471 决策步 · γ=0.998 ·
奖励在 it=233 下算（identity `9dd0c89908d2c209`，metrics v16）· MC return
`G_t=r_t+γ(1-done_t)G_{t+1}` · OLS `G ~ 1 + V` · CI = 按局 cluster bootstrap 1000 次。
`value.npy` 已用 Python 前向对账（854 状态 max abs 2.0e−4）。

**读数**：

| 口径 | R² | 斜率 [95% CI] | 截距 | mean V | mean MC |
|---|---:|---|---:|---:|---:|
| 决策步 pooled | **0.0800** | **0.5784** [0.4181, 0.7272] | 46.92 | 11.61 | 53.64 |
| game-level pooled | 0.2344 | 1.0126 | 28.60 | 5.06 | 33.73 |
| stage 3（步） | 0.0223 | 0.2871 [0.0287, 0.5252] | 29.11 | −30.79 | 20.27 |
| stage 6（步） | 0.0527 | 0.6092 [0.3946, 0.8156] | 16.57 | 12.46 | 24.16 |
| stage 16（步） | 0.0419 | 0.6551 [0.2389, 1.0596] | 59.45 | 34.90 | 82.32 |
| stage 22（步） | 0.0028 | 0.1222 [−0.1463, 0.3765] | 59.78 | 12.05 | 61.26 |

**判读**：step 级斜率 <1 且 CI 排除 1、mean V 比 mean MC 低 42.0、R² 仅 .080 ⇒ it233
的 critic 仍系统性低估且局内排序弱；stage 22 斜率跨 0、stage 3 mean V 为负而 mean MC
为正。game-level 斜率≈1 只是跨局尺度，截距 +28.6 仍是偏置。
⇒ critic 是可信的失败因子候选，但**不能**单凭标定证明 it5 崩因，也不能据此跳过 P2-A。

**value-only**：`worker/train/bc.py --policy-coef 0`（默认 1）在建 optimizer 前冻结除
`value_head.*` 外全部参数，optimizer 只收 value 头；要求 `value_coef>0`。配置/argv/
云端 manifest 已透传；v6 loader 读可选 `returns.npy`。`test_bc_value_only.py` 1 epoch
真跑并断言非 value 参数导出 base64 逐字节不变、value 头有更新。
**预热后校准**：工具 `--value-weights <ckpt>` 用同一批 `obs/scalars/extra` 前向重算 V，
报告记录 `value_source`/sha16；用 it233 自身 identity 复算，R²/slope/meanV 差 ≤3e−6。

**边界**：单 checkpoint / on-policy；20 轮 PPO 未起（训练由人手工）；换奖励 schedule
需重算。C9 相关 15 passed；`test_bc_v6_data` / `test_bc_course` / `test_bc_loop` 绿。
全文 → `reports/c9-critic-calibration-20261107.md`；产物 → `tmp/p0-c9/`。
---

## §129 C8 seed 级重算：z11 四腿的 p 是上界；run-average ≠ endpoint（2026-11-07）

**背景**（plan `classic35-path` §5 C8，ds H1）：`worker/eval_track.py:78-95` 的 A 层池
`EVAL_SEEDS[:100]` 与 `it` 无关；`tmp/z11-check.py` 的配对键是 `(it, stage, seed)`，
把 41 点 × 400 seed = 16,400 局当独立样本 ⇒ 同一 seed 被计 41 次，旧 p 只是上界。

**口径（跑数前写死）**：统计单位 = `(stage, seed)`；窗口 = 四腿都完整的 iter 交集
（0–200，41 点 × 400 唯一 seed）；主读数 = 每 seed 窗口均值 + 配对 sign/bootstrap；
副读数 = it200 逐局 win + McNemar；旧全量 McNemar 只作上界。工具
`nn-training/tools/z11_seed_level.py`（只读，bootstrap 固定种子）。

**读数**：

| 腿 | run-average Δ（95% CI） | sign p | endpoint it200 Δ（95% CI） | p |
|---|---:|---:|---:|---:|
| cost | **−2.84pp** [−3.72, −1.98] | 4.85e−8 | +0.50pp [−5.25, +6.00] | .930 |
| step | **−0.92pp** [−1.80, −0.03] | .0708 | +1.25pp [−4.50, +7.00] | .731 |
| ent | **+3.16pp** [+2.20, +4.17] | 5.72e−6 | +3.25pp [−2.50, +9.00] | .298 |

- 复用审计：ICC（控制腿）= **.1347**（设计效应 **6.39×**）⇒ 41 点只值约 **6.4 个
  独立点**（不是 41 个）；旧 p 复现 cost 4.68e−11 / step .03387 / ent 1.60e−12 ⇒ loader 与配对键没读错。
- **真实 MDE**：run-average ±**1.31pp**@400 seeds（800→.93 / 1600→.66）；
  单点 ±**8.0pp**@400（实测 discordance 32.5–33.8%）⇒ 替换计划 §4 的 7.7pp。
- **判决**：cost 的负与 ent 的正都在 run-average 层可分辨；**step 降为不可分辨**；
  三门的 it200 endpoint 都不可分辨。计划「+3.16pp 低于 7.7pp ⇒ 不可分辨」是把
  单点 MDE 套到 run-average 上，应拆成两个 estimand。

**边界**：C8 只覆盖 z11 四腿的 0–200 公共窗口；ent 201+ 与 cont 的 it20/50/100
三窗未算；run-average 含训练轨迹适应期，不等于末点能力。C1–C7/C9 未做。

**验收**：`test_z11_seed_level.py` 14 passed；ruff + mypy 绿；
`bash tools/githook/nn-py-safe.sh nn-training/tools/z11_seed_level.py` 可复算。
全文 → `reports/c8-z11-seed-level-20261107.md`；产物 → `tmp/p0-c8/`。
---

## §128 z5-pick 停腿：走位/顶墙首次双改善 + Checkers 破 0；但拾取率零位移（`wApproach` 第 5 次证伪）、命中率腰斩（2026-11-03）

> 课程 `nn-training/curricula/z5-pick.jsonc`（尾「结课报告」）· 起点 `z5-safe-base.it500` ·
> 末点 `z5-pick.it350.20261103-185732.json` · 人工停（`halted` 全空），350 轮。

- **曲线**（700 局/点）：it0 .3814 → **it170 .4886（峰值）** → it240 .4871 → it350 .4229。
  斜率：全段 +0.011±0.003（t=3.72）· 前段 +0.036（t=2.02）· **中段 100–200 +0.059（t=3.41）** · 后段 +0.007（t=0.66）。
  ⇒ 与 z5-safe-base 的「台阶+跳变」不同，**这一腿中段有真实爬升**。
- **末点 700 局**（本机 36000 口径，与起点逐局配对）：

  | 读数 | it500 | it350 | Δ |
  |---|---|---|---|
  | win | .429 | **.457** | +2.8pp（配对净 +20，**p=0.224**；20000 折算 p=0.077） |
  | cells 中位 | 93 | **102** | **+9**（配对差中位 +8）· ≥155 的局 13.0%→**18.0%** |
  | wall/千 | 620 | **576** | **−44**（配对差 −39）· idle 268→256 · stuck 1108→1002 |
  | 拾取率 | .487 | **.487** | **0** |
  | 命中率 | .398 | **.234** | **−41%**（回到 it205 的 .236）· miss/局 40.8→94.3 · shots/千 8.0→12.8 |

- **★ 三个新事实**
  ① **第一次「走位 ↑ 且 顶墙 ↓」同时发生**——z5-safe-base 跑 500 轮从未做到（那里 cells 92→93、wall 581→620，反向）。
  ② **Checkers 破 0**：第 21 关从「三权重恒 0、cells 6–8」变成 **win .20 / cells 93**
     ⇒ **「三关恒 0」不是关卡不可解，是策略问题**。（Brick Maze / Diamond 仍 0。）
  ③ **`wApproach` 第 5 次证伪**（拾取率 .487→.487），但**走位动了** ⇒ 势能项把动作分布推向移动，
     却没兑现「走到道具上」那一格（与 §z4-pick-approach ⑥ 的「意愿半径 5 格、2 格外待 20 秒不下去」同型）
     ⇒ **`wApproach` 应改判为「走位杠杆」，不是「拾取杠杆」**。
- **退化形状**：≥80% 难度档 **−13.0pp**（Crossroads 1.00→.60 · Brickworks .55→.25 · Eagle Nest .70→.40），
  30–50% 档 +10.0pp ⇒ **「把简单关的余量搬去中难关」**，不是整体提升。
- **判据**：主 1（拾取率 ≥65%）**不过**、主 2（cells ≥130）不过（102，方向对幅度差半）、
  主 3（`Σr_approach ≤0`）**无法验证**（shard 已随轮次清理）· 副 1 过 · 反 3（timeout ≤5%）6.0% 轻微破。
- **给下一腿**：① 拆开 `wApproach` 与 `wFr*`（本次 4 项一起上，无法归因），最值得单独跑
  「只留 `wApproach`、摘三个 `wFr*`」；② 命中率腰斩用 `hitsByKind`/`onLaneHoldFireTicks` 描述，**不要再用奖励去压**；
  ③ 留 `it350` 作「第一个能走 Checkers 的策略」当后续走位/掩码腿的对照。
- 落点：`reports/z5-pick-close-20261103.md` · `tmp/z5-pick-close/{it350.jsonl,report.txt,stats.txt}` ·
  `tmp/z5-close/it500.jsonl`（起点同面板）。

---

## §127 z5-safe-base 收官：跑满 500 轮、五条判据全不过；「走位/拾取在奖励侧已买到头」的第四条独立证据（2026-11-03）

> 决策：用户 2026-11-03 13:30 判定收官（课跑满 `iters:500` 的 cap，非提前停）。
> 课程 `nn-training/curricula/z5-safe-base.jsonc` 尾「结课报告」· 末点权重
> `nn-training/weights/z5-safe-base/z5-safe-base.it500.20261103-131655.json`。

- **轨迹**（in-loop `eval_summary`，700 局/点，`max_ticks 20000`）：
  it0 .3529 → it135 .4229 → **it205 .3371（最深坑）** → it300 .3800 → **it355 .4557（峰值）**
  → it370 .4514 → it400 .3843 → it500 .3832。
  斜率：全段 **+0.007±0.002 pp/iter（t=4.47）**，但前段 1–300 −0.003（t=−0.90，无趋势）、
  后段 300–500 −0.000（t=−0.05，平）、尾段 340–500 **−0.016±0.008（t=−2.01）**。
  ⇒ **正斜率是「it0→it300 的台阶 + 300 后一次跳变」拼出来的，不是持续爬升**；峰值没守住。
- **预注册判据五条只过一条**：cells 中位 **93**（门 155，起点 92）· 拾取率 **48.7%**（门 60%，起点 48.2%）
  · kills **14.59**（门 17.1，起点 14.11）· clear **42.9%**（门 54%，起点 39.4%）
  · 基毁 **0.00%**（门 ≤2%，**过** —— 钢基地的机制保证，不是学出来的）。
  中间读点 it50 从未执行：in-loop 不回传 analysis 列，曲线整条只有 win/kills/pickup/timeout。
- **末点体检**（本机 700 局，`max_ticks=36000`，与 it205/it375 同面板同 seed）：

  | 权重 | win | win@20k | kills | cells 中位 | idle | wall/千 | 拾取率 |
  |---|---|---|---|---|---|---|---|
  | it205（起点） | .394 | .353 | 14.11 | 92 | 258 | 581 | .482 |
  | it375 | **.483** | **.427** | **15.23** | 97 | 266 | 633 | .475 |
  | it500（末点） | .429 | .380 | 14.59 | 93 | 268 | 620 | .487 |

  配对（700 对）：**it500 vs 起点 净 +24（p=0.160）/ 20000 折算 +19（p=0.238）⇒ 不显著**；
  **it500 vs it375 净 −38（p=0.017）⇒ 显著更差**。30–50% 难度档从 it375 的 .570 退回 .435。
- **★ 本腿最硬的读数（头注与实际值不符）**：头注写「`wWalk` 1.0 → **0.15**」，文件里是 **0.5**，
  `walkCap` 早已是 200 ⇒ 本腿实际是「相对 `z4-pick-wall` 把 wWalk **0.15 → 0.5（×3.3）**」。
  **移动封顶值 = 0.5×200 = 100 分 = it0 kill+win（≈235 分）的 43%**，
  而 `z2-r1walk` 的成功剂量只有 20/60 = 33%。
  ⇒ **在移动价是 z2 成功案例 1.3 倍的配置下，cells 中位只从 92 走到 93。**
  「走位买不到」在奖励侧到此可以结案（第 4 条独立证据：`wPickup` 3.0/7.0/20.0 + `wApproach`）。
- **给下一腿**：① 不要再动 `wWalk` / `wPickup` / `wApproach`；
  ② 缺口在**状态→动作的通路强度**（`z4-pick-approach` 结算节 ⑥：意愿半径 5 格、看见不动、
  `pickupRelX/Y` fc 列范数只有 34%/43%）⇒ 走观测/执行器/掩码；
  ③ 三个恒 0 关（Checkers/Brick Maze/Diamond）是关卡级死锁，判据见 `plan/wall-press-two-legs.plan.md`；
  ④ **`z5-pick.jsonc` 开课前必须重审**：它的主杠杆 `wApproach 0.02` 已被 `z4-pick-approach` 同环境判负。
- 证据：`dashboard/data/course-metrics/z5-safe-base/{eval_log,training_log}.jsonl`（102 点）·
  `tmp/z5-close/{it500.jsonl,report.txt,stats.txt}` · `tmp/z5-375/{eval-tri375.jsonl,report2.txt}` ·
  `reports/z5-safe-base-it375-20261103.md`。

---

## §126 z2-r1 判负：站桩不是「没学会」而是「当前价格下的最优」；r1walk 上位为事实上的 r1，`wWalk` 固化进 r2–r6（2026-10-29）

- **触发**：用户拍板「r1 判负」，并明确**不许拿"课程文件里写的不能当起点"当挡箭牌**。
- **r1 的判决证据**（`dashboard/data/course-metrics/z2-r1/eval_log.jsonl`，80 局/点）：
  ① `it5` 与 `it10` 的 80 局**逐字段完全相同** ⇒ 所谓「连续两点 72.5%」是同一份读数记了两次；
  ② `it15` 起 clearRate **0%**（`it15` 与 `it20` 也互为同一份），`it25` 局均 357 拍，停 `it33`；
  ③ `zero_kill_frac` 在唯二有分的两点是 **0.275 > 0.10** ⇒ 晋级判据**从未成立**。
- **r1 学到的是什么**（`it10` 实测 80 局）：`cellsVisited` **1.00**（min=max=1）、`idleTicks == ticks`
  （2471=2471）、开火 43.25 发 / 命中 2.49（5.7%）⇒ **站桩倾泻、等 commander 走进火线**。
  机制：1 敌 + `attackBase 2.0` ⇒ 敌人必来；而删掉 `wExplore` 后没有任何项为移动付钱
  ⇒ **站着是成本最低的解**。这一条是本节的结论句：**别把退化解读成"还没学会"**。
- **r1walk 的读数**（`curricula/z2-r1walk.jsonc`，唯一差 = `+1.0*min(cellsVisited,20)`）：

  | it | rollout win | eval clear | cells(反推) | zero_kill |
  |---|---|---|---|---|
  | 5 | 8.6% | 0% | 6.5 | 1.00 |
  | 15 | 4.6% | 1.3% | 21.7 | 0.99 |
  | 125 | 39.5% | 72.5% | 38.8 | 0.275 |
  | 165 | 80.3% | **98.8%** | 33.9 | **0.0125** |
  | 170 | 76.2% | **98.8%** | 38.9 | **0.0125** |

  `cellsVisited` 不必等逐局字段：`dims.mobility = clamp01(cells/ref)`、自定义关 `ref=110`
  （`tools/eval/godai-score.ts:99,202`），it0/5/10/15 四点「反推/实测」= **1.000**。
  `timeout_frac=0`、824 拍清关（站桩 1778 拍）⇒ 不是「原地抖」型长局。
- **改判动作**（4 处，全部落盘）：
  ① `z2-r2.jsonc` 的 `bc` → `nn-training/weights/z2-r1walk/z2-r1walk.it170.20261029-125213.json`
     （整份 JSON，非 delta，不随训练滚动）；
  ② `wWalk 1.0 / walkCap 20` 固化进 **r2–r6** 的 formula+params（r1 保留历史价，不参与同价断言）；
  ③ `test_z2_ladder_courses.py`：同价断言六级 → r2–r6；`..._never_pays_for_movement` →
     `..._paid_but_capped`（`walkCap ≤20`、`wWalk < wKill`、`wWalk*walkCap ≤ wWin/3`）；
     权重链测试改为「r2 的 bc 必须匹配冻结归档形态」——**活指针禁令写进测试**；
     ⚠ **同日 14:25 用户删除整个文件**（判为「垃圾测试」）⇒ 上述约束现在只剩课程注释与本档文字，
     pytest 不再检查。删前 15 passed / biz 230 passed；要恢复从 `5bfb654c` 之后的 git 历史取；
  ④ `docs/nn/training-stack.md` §50.3 表格与价格表、`z2-r1walk.jsonc` §5④/§7 结算节回填。
- **为什么不是教条**：z0 判死的是「**无封顶**的探索款」（走 60 格与 20 格同价不算刷）。把移动那一格
  彻底留空，代价就是教出站桩。封顶 20 = 1.33 个击杀 = 清关奖的 1/3，是这两者之间的唯一平衡点。
- **遗留（必须修，否则 r2 的"连续两点"同样不可信）**：r1walk 的 `it15/25/30/35/40/50/55/60/70`
  这 **9 个评估点的 80 局逐字段完全相同**（时间戳与 wver 各自不同），`it20/45/65` 各一份；
  同段 `weights/` 里 W(it) 的 max|Δ| = 0.13–0.27 ⇒ **评估所评的权重与本机归档的 W(it) 不同源**。
  机制指向 `remote/plan_handoff.py:1083` 的 `_land_weights`（delta→整份还原），**未定位**。
  另：云端 eval 行只有 19 键（`cellsVisited`/`playerShots`/`aimHits` 全缺，`self` 行 91 键）
  —— `worker/eval_rows.py:348` 本来写得出，说明云端 manifest 缺键。

---

## §125 y29 两臂：从 `y28-steady.it300` 续爬（对照）+ `wDmg` 减半（2026-10-21，`y28-dmg-half` 判停后重开）

- **触发**：用户判定 `y28-dmg-half` 不跑了（停在 it62），改开「从 it300 续」的两臂。
- **立项证据**（全部来自 `reports/y28-steady-20261021.md`）：
  ① **尾段确实还在涨**：it235–300 斜率 **+0.99±0.33 pp/10iter（t=3.0）**、it200–300 **+1.36±0.18（t=7.6）**；
  ⚠ 但 it265–300 的 t 只有 1.0 ⇒ 涨幅集中在 it235–265 那一跳，**不能线性外推**。
  ② **`wWinHit` 被双臂证伪**：窗内命中/局 steady **5.919** vs nowinhit **5.078（−14.2%）**（价买到了行为），
  但 it300 同座配对 **Δ −1.5pp / p=0.798**（零胜率回报）⇒ 两臂同摘，正项 −7.2%。
  ③ `y28` 的胜率收益主因是**承伤 −33%**（速率 33.54→22.36/千拍，杀速几乎不动）⇒ 「`wDmg 0.12` 是否过贵」
  等价于问「这 −33% 里有多少是价格买的」。`y28-dmg-half` 停跑 ⇒ 该问题重开。

  | 臂 | 起点 | 变的那一项 | identity | 参数 |
  |---|---|---|---|---|
  | `y29-steady` | `y28-steady.it300`（0.815 / 尾段 0.787） | 对照：摘 `wWinHit` + lr 档重排 | **`ac67e941bfe7e924`** | 22（含 startLives） |
  | `y29-dmg-half` | 同上（同一份权重） | 再 `wDmg 0.12→0.06` | **`24707f89d69134db`** | 22 |

- **★ 一条容易误读的事实**：`y29-steady` 的 identity 与 **`y28-nowinhit` 完全相同**（`ac67e941bfe7e924`）
  —— 价目表逐字一致。两腿的差别只有**起点**（it300 vs it90）、lr 档、seed 流
  ⇒ 别把「y29-steady 涨了」读成「换价目表有用」。
- **为什么重排 lr 档**：y28 的 300 轮全程在 `1.5e-4 → 1e-4` 的第二档（`until_iter 240` 之后全是 1e-4），
  直接续跑等于在最低档上磨。本两臂新课 iter 从 0 计：**it1–120 用 1.5e-4，之后 1e-4**。
- **为什么换 seed 流**：`paired_rotate_seed 20270206 → 20270207`。本腿不是 y28 那批的续臂，
  同流会让 it1..300 的 `(stage, seed)` 与 y28 的 300 轮全部重复（§15.1）。两臂之间仍同值 ⇒ 配对不受影响。
  评估面板（anchor 860001-860050）不变 ⇒ 跨代可作方向参照。
- **判据**：主判 = 两臂 **it150–200 的 11 个点**按座位聚合后 McNemar；「wDmg 有影响」= |Δ|≥5pp 且 p<0.05，
  「分不出」= |Δ|<3pp。**不设 it40–60 绝对阈门**（§124 的 B2/B3 判负而末态 +12pp 的教训）。
  杀腿：`kills/千 <2.40`（起点 2.535）· `timeout >5%` · it100 `anchor_wr <0.72` ·
  **`dmg/局 >1.10× 起点 且 Δwin ≤0`**（便宜价买到更多伤 ⇒ 恐惧是必要的）。
- **预期低估偏差**（写进两条腿的头注）：两臂都从 `wDmg 0.12` 塑形过的 it300 起 ⇒ dmg-half 测的是
  「从怕疼的策略出发把价减半」，不是「从零用半价」⇒ 前 30–50 轮可能看不出差；`y28-dmg-half` 的 62 轮
  **不能**当本腿对照（起点分布不同）。
- **验证**：两份 `load_course` + `validate_reward` **0 error**（各 6 条包络 warning，来自冻结的 `/(ticks+1)`）；
  逐字段对账 y29-steady 相对 y28-steady **只差 `wWinHit`**（param + formula），两臂之间**只差 `wDmg`**；
  `bc` 两份都在盘；`bun test dashboard` 的「仓内真实 JSONC 全可解析」绿。
- **预算**：两臂各 **200 iter / 8h**（云机段实测 31s/轮 ⇒ 200 轮 ≈1.7h；本机段 110s/轮 ⇒ ≈6.1h）。
- **落点**：`nn-training/curricula/y29-{steady,dmg-half}.jsonc` · `tmp/y29-validate.py`（日志同名 `.log`）·
  `tmp/y29-fields.log`。

---

## §124 y28 三臂并行：对照 + 削窗内溢价 + 承伤价减半（2026-10-21，同日由 y27-steady 改名）

- **改名**：`y27-steady` → **`y28-steady`**、`y27-steady-nowinhit` → **`y28-nowinhit`**（同日三臂并行；文件内
  name/out/traj/backup 全部同步，identity 不变：**cc5f51de1abb58a6** / **ac67e941bfe7e924**）。
- **设计**：三臂 = 一个 2 轴设计的三个格（缺 nowinhit×dmg-half 的第四格，留给"两轴都赢"之后）。
  三臂同起点 `y27-lead.it90`、同 `paired_rotate_seed 20270206`、同面板、同 **300 iter / 18h** ⇒ 任意两臂
  可逐座位配对（键 `iter|stage|seed`）；主判一律 **vs `y28-steady`**。

  | 臂 | 变的那一项 | 轴 | 有效命中价 / P* | 单发 | 承伤/发 | 差/σ | identity |
  |---|---|---|---|---|---|---|---|
  | `y28-steady` | 对照（22 参） | — | 0.983 / 0.247 | +0.450 | 11.39 Φ | 1.98 | `cc5f51de1abb58a6` |
  | `y28-nowinhit` | 删 `wWinHit` 1.6 | 开火（削溢价） | 0.659 / 0.331 | +0.256 | 11.39 Φ | 2.02 | `ac67e941bfe7e924` |
  | `y28-dmg-half` | `wDmg 0.12→0.06` | 承伤（减半） | 0.983 / 0.247 | +0.450 | **5.69 Φ** | 2.00 | `267a52fe8465f8af` |

- **第三条腿的立项证据**（全文 → `y28-dmg-half.jsonc` 头注）：§122 ⑤ 的**反向**读数 —— y26-dmg 把
  `wDmg 0.03→0.12`（×4）后 dmg/局 **+3%**（没降）、idle/千 **×2.5**、kills/千 −11%、尾段 win −5.9pp（z=−3.0）
  ⇒ **承伤价买的是恐惧/不动，不是回避**。减半后相对剂量 3.6%（= 旧表 0.03 的 3.95%，即"赢过 0.12"的那档）；
  单发/P*/有效命中价逐字不变 ⇒ 与开火轴**正交**。读数：胜 145.15→157.70、负 −15.04→−0.92（过程 +19.96→+34.08）、
  差 160.18→158.62、σ 81.0→79.5、差/σ 1.98→**2.00**、一杀净价 +3.30→**+4.11**。
- **预测**（预注册）：idle/千 ≤0.80× · shots/千 ≥1.08×（10.28→≥11.1；人类 12.31）· kills/千 ≥1.05× ·
  dmg/局 ≤1.05×（218.3→≤229）· dmg/杀 ≤14.2。**若 dmg/局 >1.10× 且 Δwin ≤0 ⇒ 立刻停**（恐惧是必要的）。
- **被否决**：`wDist 6.0`（也是按发付钱 +0.13/发 ≈ 0.6× shotmix，会把 2.0× 推到 2.6×，撞 §123 ③ 剂量带）；
  删 `wBackHits/wSideHits`（与 nowinhit 同源，两臂会变成同一实验的两次抽样）；训练侧 λ/entropy（证据薄，
  且三臂里必须留一条能解释"价"的腿）。
- **验证**：三份 `load_course` + `validate_reward` **0 error**；逐字段对账只差点名项
  （nowinhit: 只 `wWinHit`；dmg-half: 只 `wDmg`）；`rl-config.json` 三条 `rollout_src: local`。
- **算力**：三臂各 300 iter / 18h 并行（判据仍在 it40–60 / it80–120）；B5 或 dmg 杀腿命中就人工停课，
  别把 18h 烧在已判死的腿上。

---

## §123 y27-steady 价目表算数复核：`wHit` 不是"一发命中"的价钱（子集叠加 = 3.07×）、一发敌弹 ≈95 点不是 8 点；两条立项理由不成立，第二条腿因此改成"删 wWinHit"（2026-10-21）

- **任务**：复核 `y27-steady` 的价目表算数（用户 2026-10-21 提问）。脚本 `tmp/y28-audit.py` ·
  `tmp/y28-dmg-unit.py` · `tmp/y28-fix.py`（日志同名 `.log`），全部只读 shard。
- **① 子集型指标叠加 = 隐式乘数**：`backHits`(45)/`sideHits`(46)/`hitsInFreezeShieldWindow`(77) 都是
  `aimHits` 的**子集**，公式把三项加在**同一发**上 ⇒ 一发命中的实际收款 = 0.32 + 1.2×0.126 + 0.3×0.626
  + 1.6×0.203 = **0.983（wHit 的 3.07×）**。于是 steady 在起点行为（P 0.598）：单发 **+0.450**（头注写 +0.137）、
  P* **0.247**（写 0.532）、一杀净价 **+3.32**（写 +1.71）。旧表同口径：clear 行为 **+0.066 / P* 0.676**、
  **起点行为 −0.005 / P* 0.604**（写 −0.164 / 1.05）⇒ "闸门贴着盈亏线"的**方向成立**（差 0.6pp），
  数值差 1.7×；真正被证伪的是下面的 ②。
- **② 承伤的量纲**：40 局 92 笔非致死扣血的逐 tick 差分 = 72/86/100/128/148/158/186，均值 **94.9**、
  中位 86（`config/combat.ts`：basic 100、玩家 HP 263 = 3 发死）。`wDmg 0.12` = **11.4 Φ/发**
  （旧 0.03 = 2.85 Φ），**一发 = 3.4 杀** ⇒ "多打多挨是净赚"**反向不成立**。另注：
  `playerDamageTaken` 只记非致死扣血（`SimulationCombat.ts:641`）⇒ 致死那发过程价为 0。
- **③ 开火剂量已 2.0× 唯一正收益腿**（按 `ΔΦ/发 ÷ 回报 σ`，`normalize_ret` 按批内 std 归一）：
  shotmix **0.274%**（+5.8pp）· steady **0.562%**（+0.455/发 ÷ 81.0）· y27-window 的 wWinHit 3.0
  **0.932%**（−11.1pp，旧表同 σ 可比）· y27-shot 的 wHit 0.8 = 4.4× shotmix（−8.3pp）⇒ steady 坐在
  "已知好"与"已知坏"之间，**后续腿不该再加开火价**。`wWinHit 1.6` 一项 = **+0.194/发 = 0.87× shotmix
  全部剂量**、占有效命中价 **33.0%** —— 正是唯一判负杠杆（`y27-window`）的残留。
- **裁决**：steady 的价格**不改**（Φ 表 / σ / 差比都是 shard 实算，`validate_reward` 0 错；错的是立项叙述），
  头注加"算数勘误"块（identity 仍 **cc5f51de1abb58a6**）。第二条腿改为 **`y28-nowinhit`**（原 `y27-steady-nowinhit`，同日改名）
  （只删 `wWinHit`，其余 21 参数逐字）：正项 153.6→**140.7（−8.4%）**、差 160.18→**150.63**、
  σ 81.0→**74.6**、差/σ **1.98→2.02**；四条腿的负局 Φ 一律更负（−17.3→−22.0 / −15.0→−21.7 /
  −32.3→−33.5 / −18.5→−24.3），差/σ 无一变差；开火剂量 2.0×→**1.3×**（P* 0.247→0.331，闸门仍宽 27pp）。
  identity **ac67e941bfe7e924**，`rl-config.json` 已登记 `rollout_src: local`。
- **撤掉**：原 `y27-steady-fire` 草案（wHit .35/wMiss .15/wAcc 1.0）。理由：它的立项前提是"闸门贴着盈亏线"
  （= ① 的错误口径），且只加 **0.3×** shotmix 剂量、方向与 ③ 相反；文件已删，推导留在本条。
- **方法学**：① 定价前必须把"一个事件"的**所有**收款加总（子集项是乘数，不是并列项）；
  ② 结果类指标（damage）要换成**事件单价**（× 每发伤害）再谈"与一发子弹同量级"；
  ③ 剂量可比的是 `ΔΦ/发 ÷ σ`，不是绝对 Φ —— 换表后 σ 变了 2×，绝对数会骗人。

---

## §122 y26/y27 十腿结课：一条成立（wHit 0.35）、一条弱正、一条灰区、七条判负；「接线通 ≠ 有用」与「罚结果买不到回避」两条方法学结论（2026-10-21）

- **任务**（用户 2026-10-21）：「给 y26/y27 已训课程回写结课报告」。十份报告已写进各自课程文件头注
  （`── 结课报告（2026-10-21 …`，幂等 MARK，只动注释；十份 `load_course` 的 `identity()` 逐个**未变**）。
- **口径**：`tmp/y2627-close.py`（读 `tmp/<课>/eval_log.jsonl` 的逐局 eval 事件）——
  窗口 = 逐局聚合后各点的**中位**（方向门 it30–50、判决门 it80–120）；配对 = **同轮逐座位 McNemar**
  （键 `iter|stage|seed`，重复 node 只算一次）；逐迭代均值只作附证。表里的 n = 匹配座位数。
- **十腿总表**（win 三联 = it0 → 方向窗 → 判决窗；配对 Δ 后括号是 McNemar z）：

  | 腿 | 变量 | 完成 | win it0→dir→判 | 配对 Δ 全段 / it≥80 | 判决 |
  |---|---|---|---|---|---|
  | `y26-null` | —（对照） | it115 | .665→.608→.585 | — | **判负**：v6 结构站不住 |
  | `y26-clear` | wWin 基准 8000→13000 | it100 | .665→.635→.600 | +2.2 (z 2.9) / +0.5 (z 0.3) | **弱正·未过门**（门要 +5pp） |
  | `y26-shotmix` | wHit .2→.35 | it120 | .665→.568→**.640** | +1.7 (z 2.3) / **+5.8 (z 4.8)** | **成立**（系列唯一） |
  | `y26-dmg` | wDmg .03→.12 | it90 | .665→.590→.555 | +0.4 (z 0.5) / −5.9 (z −3.0) | **判负** |
  | `y26-dist` | wDist .6→6 | it60 | .665→.522→— | −5.9 (z −6.1) / — | **判负**（杀腿①） |
  | `y26-early` | wKill 3→4.5 | it55 | .665→.507→— | −3.9 (z −3.9) / — | **判负**（杀腿①） |
  | `y27-clear` | +policyExtra(57) | it100 | .665→.552→.578 | vs y26-clear −2.3 (z −3.0) / −1.3 (z −0.8) | **架构判负** |
  | `y27-shot` | wHit .2→.8 | it100 | .665→.545→.505 | vs clear −2.9 (−3.9) / **−8.3 (−5.3)** | **判负** |
  | `y27-window` | +wWinHit 3.0 | it95 | .665→.527→.509 | vs clear **−7.2 (−9.3)** / **−11.1 (−6.2)** | **判负（最差，0/19 点为正）** |
  | `y27-lead` | wDist .6→6 | it100 | .665→.532→**.627** | vs clear −1.0 (−1.4) / **+5.9 (z 3.8)** | **半负灰区** |

- **① 系列唯一正收益 = `wHit 0.35`（y26-shotmix）**：行为主判三条全过（shots/千 **+15.4%**、P 0.788、
  kills 16.41 vs 15.62），尾段 win **+5.8pp（z=4.8）**，且 **dmg/杀 −10.7%**（12.88 vs 14.42）、dmg/局 −5.7%。
  副判的「乱射」红线按字面触发了（misses/局 +75%、逐发脱靶率 +53%）——但**这条红线定错了**：
  出手 +15% 必然把脱靶绝对量推上去，判乱射该看 `kills/局` 与 `dmg/杀`（两者同向向好）。
- **② `wHit` 的剂量-反应非单调**：0.35 → **+5.8pp**；0.8 → **−8.3pp**（y27-shot）。机制不是「多了会烂」，
  而是 `wAcc` 的分母税（15.3×hits/(shots+1)² ≈ 0.23/发）与 `wMiss` 一分没动 ⇒ 多发一发的边际仍为负；
  只给命中加钱，最优解就变成「**少而准**」（y27-shot 的 P 涨到 0.864、出手回到基线、dmg/杀 +19%）。
- **③ 结构决定可学性（本轮最强的因果证据）**：同一条杠杆 `wDist ×10`——
  在 extra 死档（y26-dist）**A10 只 +0.10 格**（门 +0.3）、win −8.6pp（z=−6.5）；
  在 extra 真进网络后（y27-lead）**A10 +0.79 格**、D01 −6.5%、D09 −14.7%、尾段 win **+5.9pp（z=3.8）**。
  ⇒ 「学不动」有时是**看不见**，不是不想学；这也是「换宽输入」唯一一次被证实有价值的地方。
- **④ 接线通 ≠ 有用（y27-clear）**：extra 的梯度、对齐、TS↔torch 对账全绿（§120 ①②），但行为逐项在噪声内、
  win **−2.3pp（z=−3.0，14/19 个迭代点为负）**。**先有值得看的奖励，再谈更宽的输入。**
- **⑤ 罚结果买不到回避（y26-dmg）**：wDmg ×4 后 dmg/局 **+3%**、dmg/杀 +3.5%，但 idle/千 **×2.5**、
  kills/千 −11%、尾段 win −5.9pp（z=−3.0）。和 y25 的「赢法是挨得少」不矛盾：**挨打是位置/时机问题，
  「罚已发生的结果」给不出方向**，只给出恐惧。
- **⑥ 能力读数达标 ≠ 战果（y27-window）**：窗密度 **×1.29**、窗命中/局 7.02（clear 5.84），但 P −5.0pp、
  dmg/千 +22%、win **−11.1pp**（尾段，z=−6.2，**0/19 个迭代点为正**）——杀腿④「窗口输出与胜负解耦」逐字命中。
- **⑦ 单点 win 门在 n=200–400（se 2.3–3.5pp）下几乎必然随机触发**：`y27-lead` it35 **0.480** → it90 **0.690**；
  `y26-clear` it80 **0.547** → it90 0.642。**十条腿全部**触发过自己的「win 单点 < 0.50/0.55/0.60」杀腿条件，
  而其中 lead 后来是全系列最高单点（**0.690**）、clear 也回到 0.642。
  ⇒ **判决只用窗口 + 同轮配对；单点门在证据上不成立**（它把噪声当判决）。
  （`y27-steady` §121 的 B 门已按窗口写，但 B4「it60 < 0.66 杀腿」是单点门 —— 开课后若触发，先复核再做决定。）
- **⑧ 停腿状态**：十条腿都**没有 `run_complete`**（控制台停腿/收工），报告按最后完成迭代截断：
  y26 六腿 2026-10-20 11:00–20:31；y27 四腿 2026-10-20 20:53–2026-10-21 02:25（并发，各 5.5h，
  末态是 `job_pending`（等远端 worker），不是收敛）。
- **落点**：十份课程头注的报告块 · 读数脚本 `tmp/y2627-close.py`（输出 `tmp/y2627-close.log`）·
  回写脚本 `tmp/mk-y2627-close.py`（幂等、只动注释；十个 `identity()` 回写前后逐个相等）。

---

## §121 y27-steady 多变量重定价：把"死一局仍赚"改成"死一局付 164 Φ"，三条休眠能力 + 出手量一次接线（2026-10-21）

- **问题**（用户 2026-10-21）：四腿已证机制在动（§120 ④⑥），但胜率全线下滑。要求**不再守单变量**，
  设计一门以"快速稳定提高胜率"为目标的课，让新能力都生效且互相兼容，并把激励参数的量级算实。
- **价目表三处病根**（§120 ⑦ 实算 + 本次 60 局 `y27-clear` shard 复核）：
  ① **死一局仍赚**：旧 `terminal` 只有 `timeout: -15`，`lives_exhausted` 额 = 0 ⇒ 负局 Φ **+24.34**；
  ② **开火恒负**：单发期望 **−0.164**（命中 +0.151 / 空射 −0.087 / 分母税 −0.228），
     盈亏平衡命中率 **P\* = 1.050** ⇒ 任何命中率下开火都不划算；
  ③ **挨打近乎免费**：`wDmg 0.03` ⇒ 每局 231 点血只值 6.9 Φ（胜负差 72 的 10%）。
- **一条新读数（决定定价结构）**：胜负局的**每局承伤几乎相同**（胜 231.7 / 负 231.2），
  差别在**速率**：胜局 7478 拍（30.98/千拍、20 杀）vs 负局 3676 拍（**62.89/千拍**、9.5 杀）。
  ⇒ 承伤只能按**事件**定价（wDmg），存活只能靠**终局**（terminal），速度只能当**胜局内次序**（wSpeed）。
- **设计**（`nn-training/curricula/y28-steady.jsonc`；2026-10-21 由 `y27-steady.jsonc` 改名，见 §124；头注含逐项推导）：22 个参数，
  **12 个重定价 + 2 个新增（wSpeed / wWinHit）+ 8 个冻结**（wKill/wApproach/wHurt/wEncl/wCorner/
  wThreat/wNearSq/wBlock）；wWin 改二元 48.0、terminal 两输同价 −35。

  | 项 | 旧 → 新 | 新价 Φ/局（胜/负） | 占正项 | 一句话理由 |
  |---|---|---|---|---|
  | wKill | 3.0 → 3.0 | +45.3（60.0/28.5） | 32.8% | 20 杀 = 过关本体，不动 |
  | wWin | 5.0 → 48.0 | +25.6（48.0/0） | 18.5% | 二元胜负；旧式混着速度款，负局也发钱 |
  | wDmg | 0.03 → 0.12 | −27.8（−27.8/−27.8） | 负 20% | 挨一炮 ≈ 1 Φ，与多发一弹同量级 |
  | wHit / wMiss | 0.2→0.32 / 0.35→0.30 | +11.7 / −3.3 | 8.5% | 定开火门槛 P\* = **0.532**（实测 P 0.753） |
  | wAcc | 15.3 → 2.0 | +1.4 | 1.0% | 旧 15.3 = 分母税 0.228/发，是 P\* > 1 的真凶 |
  | wDist | 0.6 → 4.0 | +13.6（13.5/13.8） | 9.9% | 休眠能力②；`lead` 的 6.0 部署不兑现 ⇒ 半剂量 |
  | wWinHit | — → 1.6 | +10.0（14.6/4.6） | 7.2% | 休眠能力③；`window` 的 3.0 让命中率泄漏到 0.752 ⇒ 折半 |
  | wSpeed | — → 3.0 | +6.3（11.9/0） | 4.6% | 胜局内排序（≈+11.9），压不过 wWin |
  | wBackHits / wSideHits | 1.0→1.2 / 0.2→0.3 | +8.0 / +6.7 | 10.6% | 休眠能力④（fire=1 已从 0/54 611 涨到占开火 12%） |

- **总量**：正项 **94.2 → 138.1（+46.6%）**，新增正项 **+54.0**；无单项独占（最大正项 32.8%、最大负项 = 正项的 20.1%）。
- **微积分**（`tmp/y27-steady-design.py`，同批 shard 逐局 Φ 差分）：单发 **−0.164 → +0.137**；
  P\* **1.050 → 0.532**；一杀净价 **+2.77 → +1.71**；胜负差 **+72.15 → +163.92（×2.27）**；
  负局 Φ **+24.34 → −17.34**；判别比（胜/负 过程 Φ 每千拍）**1.95× → 4.1×**；差/σ 1.75 → 1.89。
- **兼容性**（四条腿既有行为放到新价重算，同结局可比、跨腿 win 不可比）：
  `window` 胜局 Φ 142.7 < clear 146.6 ⇒ "处处多打"的泄漏被关掉；`shot` 胜局 151.9（+3.6%，旧 +6.9%）
  但负局 −32.3 最低 ⇒ 期望 Φ 41.4（四腿最低）。
- **起点**：`nn-training/weights/y27-lead/y27-lead.it90.20261021-013949.json`（greedy 面板 0.690，n=400，se≈2.3pp；
  `policyExtra` + `actionV6` 已开且 extra 非零）——省掉 y27 四腿从 57 列全零暖机的 10–20 iter。
  代价 = value 头按旧价（wDist 6.0）拟合，前 10–15 iter 属重标定 ⇒ 判据不判 it5。
- **预注册判据**：A 价格接线（单发 >0、P\*∈[0.50,0.56]、负局**均值** Φ<0、胜负差 ≥1.5σ；
  用 `build_reward_fn` 在真实 shard 上抽查过：胜局 Σr + 终局 = **+133…+161**，死局 −20.5 / +10.3
  （15 杀才死的那局仍为正 —— 对：贵的是"便宜地输"，不是"差一点赢"））；
  B 胜率（it0 ≥0.66 复核；it40 ≥0.70 且 it40/50/60 均值 ≥0.69；**it60 <0.66 杀腿**）；
  C 能力（shots/千 ≥9.4 且 P≥0.60；A10 ≥3.8 格；窗内密度 ≥1.05；fire=1 不为 0；死亡率 ≤起点）。
- **否决的备选**（都算过）：
  · `wDmg 0.03→0.10` 单变量（§120 ⑦ 的建议）——只值 −16 Φ，压不住 `shot` 的 +25.7 Φ 挤兑；
  · 继续抬 `wHit`/`wWinHit`（shot 0.8 / window 3.0）——`shot` 负局仍赚，且 window 的命中率泄漏已实测；
  · `wDist 6.0`（`lead` 原剂量）——采样 +0.48 / 部署 +0.17，部署不兑现，抬剂量只会加大漂移；
  · 把 `wAcc` 归零——留下 2.0（税 0.030）作为"准一点"的弱信号，P\* 仍由 wHit/wMiss 定。
- **落点**：`nn-training/curricula/y28-steady.jsonc`（原 `y27-steady.jsonc`，2026-10-21 改名；`load_course` + `validate_reward` errors=0，
  identity `cc5f51de1abb58a6`）· `nn-training/rl-config.json` 三条 `y28-*: rollout_src=local` ·
  分析脚本 `tmp/y27-steady-design.py`（临时件，不入库）。
- **开课**：人在控制台点（agent 不开课）；同 `paired_rotate_seed 20270206`、`eval_stages 2000-2003 × 50`。

---

## §120 y27 四腿的接线与机制核查：extra 真的在网里（12/57 是 base 族预留观测、空场恒零属设计），三条腿里只有两条的杠杆动了（2026-10-20）

- **问题**（用户 2026-10-20）：y27 四条课（`y27-clear/shot/lead/window`）训练后 win 一路往下，
  「extra 到底接上没有？课程设计的机制验证了吗？」
- **口径**：`tmp/y27-mech.cjs`（eval 逐局 → 每轮行为读数）· `tmp/y27-pair.cjs`（按 `(iter,stage,seed)`
  逐座位配对）· `tmp/y27-trend.cjs`（OLS 斜率）· `tmp/y27-dose-check.py`（真实 shard 复算 Φ）·
  `tmp/y27-extra-ablate.py`（extra 消融）· `tmp/y27-parity-{dump.py,check.ts}`（TS↔torch 生产档对账）。
  数据 = `tmp/y27-*/eval_log.jsonl` + `tmp/y27-*/it4*/dist/**`（本机跑，训练仍在进行）。
- **① extra 接线：通，且数值对得上**（四处独立证据，不是读代码推断）：
  · 起点 `y26-v6x.it0` 的 `arch.policyExtra=true`，四头 185 宽，extra 段**逐位为 0**；训练后
    `move/fire/hold/value` 的 `[:,128:185]` rms = 0.027–0.095 / 0.18–0.21（value 最猛）⇒ 梯度真到了。
  · shard 里 `extra.npy` = (N,57) 且**对齐**：`extra[:,41:45]`（prevAction 方向）与上一决策的
    `a_move` **522/522 全等**，`scalars[:,41:44]`（fire one-hot）528/528 全等 ⇒ 不是错拍、不是全零。
  · TS↔torch 生产档（h64/d8 + policyExtra + 头 185）在**真实 shard 状态**上对账：
    `move 1.55e-5 / fire 8.0e-6 / hold 9.1e-6 / value 4.5e-6`，argmax 64/64 一致。
  · 四个 run 的 `course_formula_hash` 与当前课程文件的 `reward_spec().identity()` **逐个相等**
    （`d253b4…` / `fa6b88…` / `33a474…` / `ea0678…`）⇒ 训练吃的奖励就是文件里那条。
- **② extra 的活性分布（42 shard / 28 929 决策行统计）**：
  · **base 族 12 维（25–36）在本卷面恒 0 —— 不用管，它是预留观测项**：`ladder-c20-lives1` 是空场（关卡文件里
    `base` 出现 0 次，`tileMap.hasBase()` 恒 false）⇒ 这一族只在带基地的关上有值，空场为 0 是**设计内的空置**，
    不是缺陷、也不要据此「关掉」（后续做基地防守类能力腿时它会自动活过来）；
  · 威胁族稀疏：0–3、8、37–40 只在 **0.1%–1.3%** 的决策行非零（13–16 tti 多数是 1.5 哨兵）——
    这一族是**状态依赖**（敌人真的瞄准/同轴时才非零），不是死列。
  ⇒ 本卷面上真正把信号带进来的 ≈ 32 维（corr/tti/lane/blk/prevAction/enemyFacing/leadHit）。
  **行为依赖度**（≈it49 的权重快照、681 个真实状态、extra 清零重跑）：move argmax 只变 **1.8%**、JS 0.0015，
  fire/hold 各 ≤0.1%，value 变 0.115/2.10（5.5%）。⇒ 接上了，但策略目前只用了很少一点。
- **③ 胜率下滑：不是 extra 造成的，是这批课的公共背景**。四条腿 it0 全是 **0.665**（同一权重、同面板），
  到 it40–45：clear 0.608 / shot 0.535 / lead 0.610 / window 0.545；同期 `y26-clear` 0.605、`y26-null` 0.588。
  逐座位配对（同 iter/stage/seed，4200 个共同座位）：**y27-clear vs y26-clear = −3.1pp 均值**
  （seat 级 1004 负 / 875 正 / 2321 平；10 个迭代点均值 −2.3pp，7 负 1 平 2 正。
  方向一致，但同一策略跨迭代不独立 ⇒ 只当方向证据，不作显著性主张），
  shot/lead/window vs clear 的 it40 差值 = −0.7 / −4.2 / −0.7pp。
  OLS 斜率（it≥5）：clear −0.19±0.13、shot **−0.38±0.13**、lead −0.11±0.13、window −0.17±0.15；
  `y26-clear` 同期 −0.06±0.04 / `y26-null` −0.03±0.03 ⇒ **y27 的斜率略负于 y26 基线，但量级都是 ±1–4pp/100it**。
  it0（n=200）是整条曲线最优点（y26 也是），「跌跌不休」有一半是把这个点当基准；
  剩下的共同形状是 §119 的老病：hitRate 0.72→0.80–0.83、kills 16.4→15.0、dmg/千 30.5→39–46（**奖励给准度付钱、给挨打不付钱**）。
- **④ 三条腿的机制读数（各自的方向门）**：

  | 腿 | 目标读数 | it40 实测（vs clear 同期） | 结论 |
  |---|---|---|---|
  | `shot`（wHit 0.2→0.8） | 出手/千 ↑≥15% | 8.69 vs 7.43 = **+17%** ✓ | 杠杆动了；dmg/千 46.1 vs 39.2（+17.5%）触发本腿杀腿④，但**该读法被“死得早”污染**（分母变短），真实口径见 ⑦：dmg/局 +3%、dmg/杀 +6% |
  | `lead`（wDist 0.6→6.0） | A10 ≥+0.25 格@it40 | greedy eval 3.41 vs 3.24 = **+0.17**（门 +0.25）；训练 rollout 口径 **+0.5 左右**（逐快照 3.38→3.86，见 ⑥ 表） | **方向门按部署口径算失败**；采样里已拿到目标的 ~8 成，greedy 只兑现 3 成 ⇒ 不是「杠杆完全无效」，是「采样会、部署不会」（§15.3 两个口径必须分开读） |
  | `window`（+wWinHit×窗口命中） | 窗内命中密度 ≥×1.3 | 6.61 vs 4.43 = **×1.49** ✓（winHits 7.08 vs 4.53） | 子指标过了，但 win 0.545 vs 0.5525 ⇒ 本腿预言的最坏模式（窗口输出与胜负解耦），杀腿④ |

- **⑤ 剂量是实的**（`tmp/y27-dose-check.py`，12 个真实 shard、Σr=Φ_end−Φ_start 同 `RewardFn` 口径）：
  Φ_clear **79.2**；ΔΦ(shot) **+25.7（+32.4%）**、ΔΦ(lead) **+19.8（+25.0%）**、ΔΦ(window) **+16.3（+20.5%）**，
  三条都过 15% 线（头注算的是 30.3/23.7/17.7%，it0 与 it4x 的行为分布不同，量级一致）。
- **⑥ 四种「能力」到底学了多少**（shard 采样口径；快照 = `tmp/y27-*/it[45]*/dist/**`，逐字节重算表在
  `tmp/y27-abilities.txt`；人类参照取自 plan §1.5b/§1.6）。**dist 目录按 `keep_iters=1` 轮转，读数是快照值
  （±2–3% 相对漂移），判趋势请用同一批目录**：

  | 腿 | 局 | 决策 | `fire=1`/决策 | `fire=1`/开火 | `fire=1`\|可开火 | `fire=2`/决策 | `fire=2`/开火 | hold | A10 | 窗内/整体密度比 |
  |---|---|---|---|---|---|---|---|---|---|---|
  | `clear`（基线） | 90 | 57 722 | **0.97%** | 12.1% | **1.52%** | 7.07% | **87.9%** | 23.5% | **3.38** | **0.831** |
  | `shot` | 93 | 53 907 | 1.18% | 13.6% | 1.94% | 7.48% | 86.4% | 22.5% | 3.46 | 0.884 |
  | `lead` | 83 | 51 284 | 2.39% | 27.4% | 3.98% | 6.34% | 72.6% | 29.7% | **3.86** | 0.816 |
  | `window` | 113 | 55 630 | 0.60% | 5.9% | 1.10% | 9.48% | 94.1% | 24.8% | 3.62 | **1.002** |

  · **先打后走**：y26 是 **0/54 611（从不，§119）**，现在是「有但少」——只占开火的 12%，
    而可开火时选它的概率 1.5%（中性 33%）⇒ 约 5% 的「该用就用」，远未成习惯。
  · **先走后打**：开火的主形态（88%），不需要再练。
  · **预判**：`lead` 腿在采样里 3.38→3.86（**+0.48**，目标 +0.6），greedy eval 只 +0.17；
    绝对量 = 人类的 **64%**（3.38/5.32）。
  · **冰盾强势**：密度比 0.831→1.002（人类 1.28）⇒ 补掉 **(1.002−0.831)/(1.28−0.831)=38%** 的缺口，
    从「窗口里比平时还猬」变成「和平时一样凶」；**`winHits/局` 不能当趋势读**（本快照 6.40 vs 6.30、
    上一快照 6.22 vs 7.04 —— 逐局命中数随目录轮转跳，只有密度比与 eval 面板稳定：4.43→6.61/千窗拍）。

- **⑦ shot / window 为何掉胜率（价目表，2026-10-20）**——两条腿**都变强了**，只是强的方向不赚钱：

  | 口径（it≥30 汇总） | clear | shot | window |
  |---|---|---|---|
  | 击杀速度 kills/千拍 | 2.63 | **2.83 (+7.6%)** | **2.86 (+8.7%)** |
  | 赢局满 20 杀用时（拍） | 7340 | 6713 (−8.5%) | 6595 (−10%) |
  | 每杀耗弹 shots/kill | 2.91 | 3.03 (+4%) | 3.17 (+9%) |
  | 每杀耗血 dmg/kill | 14.25 | 15.10 (+6%) | 15.58 (+9%) |
  | 命中率 | 0.807 | 0.787 | **0.752** |
  | 死亡率 | 41.8% | **44.7%** | **48.0%** |
  | 实测 Σr/局（同批 shard，混合结局） | 64.8 | **75.1 (+16%)** | **69.0 (+6.5%)** |
  | win | 0.582 | 0.553 | 0.520 |

  · **赢一局 94.4 Φ、死一局 25.1 Φ**（逐 tick shard 的 Σr 按 manifest outcome 分，`tmp/y27-phi-winloss.py`）
    ⇒ 死一次的价码 ≈ **69 Φ**；而两条腿多死 4.7pp 只花 **0.047×69 ≈ 3.2 Φ**，换来的“多打中”值 **+25.7 / +16.3 Φ**
    ⇒ 在奖励眼里这是净赚 **13 / 23 Φ** 的好买卖——**优化器没错，是价目表错了**。
    （两层读数分开看：参数改动的价 = +25.7/+16.3（固定数据上算公式）；策略实收 = Σr/局 64.8→75.1/69.0
     （同批 shard 自己算）；两者方向一致但绝对值不可互换——eval win 与 shard win 不是同一个分布（采样 vs greedy）。）
  · 两类便宜到看不见的成本：`wDmg 0.03`（多挨 7 点血 = **0.2 Φ**）；`terminal` 只写了 `timeout: -15`，
    **`lives_exhausted` 的终局额 = 0**（奖励函数 `terminal.get(outcome, 0)`），死亡只能靠“未来拿不到的回报”间接传导。
  · `window` 比 `shot` 更差的原因不是窗口，是**泄漏**：命中率 0.807→**0.752**（shot 只到 0.787）、每杀耗弹 +9%（shot +4%）
    ⇒ 窗口奖励买成了“处处多打”，边际那一发的质量更差；窗口时长本身没变（窗口占拍 20.3% vs 20.1%）。
  · 关卡不均：掉在 2000/2001/2002，**2003 完全不掉**（clear 0.560 / shot 0.560 / window 0.540）⇒ 不是普适灾难，
    是关卡对“多挨打”的容忍度不同。
  · ⚠ **口径纪律（本轮教训）**：`dmg/千` 的分母是本局拍数，而死得早会把分母变短 ⇒ 它会**自己把自己抬高**
    （shot +17.5% 里大部分是分母）。kill-switch 若要监控“用挨打换输出”，必须用 **dmg/杀** 或 **dmg/局**。

- **⑧ 立即可做**：`lead`/`window` 按各自杀腿该停（机制已判负，不是「再等等」）；`shot` 该停止前**先修 dmg 侧定价**
  （它换来的是挨打不是杀伤）；`y27-clear` 作为架构腿继续到 it100 再判（它比 y26-clear 差 2–3pp，需 ≥60 seed 口径复核）。
  **价格侧最小可验证动作**：按 ⑦ 的报价，`wDmg` 现在是“每局 223 点血 = 6.7 Φ（赢局 94.4 Φ 的 7%）”，而 20 杀值 60 Φ ⇒ 伤血几乎免费。
  先做 `wDmg 0.03→0.10`（单变量，ΔΦ = −0.07×223 ≈ **−16 Φ**，= 赢局 Φ 的 17%，刚过剂量线）：看 `dmg/杀` 能否从 15.1 回到 ≤14.5、
  win 能否回到 clear 水平再谈续跑；**不要**继续抬 `wHit`/`wWinHit`（已占 Φ 的 32%/21%）。
  （纯 Φ 算术上要完全压住 +25.7 Φ 的挤兑，`wDmg` 得抬 ~8 倍——那会直接把血条变成主导项，所以真解不是“调价”，
   是**别按发付钱**：改用结果导向的主项 + 少量过程项。）
  **不在待办里**：base 族 12 维恒零是**预留观测**（用户 2026-10-20 口径）——不关、不改观测表、不入优化目标；
  要真拿它用，换带基地的关卡做能力腿即可。

## §119 y26 六腿全数下滑的读数：v6 能力用上了半套，奖励把"多开火"定价为负（2026-10-20）

- **问题**（用户 2026-10-20）：y26 系列跑了几十上百轮，win 都在降，没有一条稳住 `y25-price.it95`（70%）的水平；
  `plan/nn-capability-upgrade.plan.md` 给 NN 扩的能力到底用上了没有？
- **口径**：anchor 面板 = `ladder-c20-lives1` stage 2000-2003 × seed 860001-860050（每点 n=200，个别点部分面板）；
  读数脚本 = `tmp/anchor-cmp.cjs` / `tmp/phi-breakdown.cjs` / `tmp/leg-summary.cjs` / `tmp/agg-shards.cjs`，
  数据 = 各腿 `tmp/y26-*/eval_log.jsonl` + `tmp/y26-null/it{117,118}/dist/**` shard。
- **① 起点（迁移）本身就有代价，而迁移验收没看这项**。`y26-v6.it0` = `y25-price.it95` 的 v6 迁移版，同面板：

  | | win | hitRate | shots/局 | aimHits | aimMisses | Φ(按公式逐项复算，不含 wBlock/收官点缀项) |
  |---|---|---|---|---|---|---|
  | y25-price.it95 | **71.5%** | **0.826** | 50.4 | 41.4 | 8.4 | **54.6** |
  | y26-v6.it0 | 66.5% | 0.731 | 54.2 | 39.1 | **14.3** | **46.3** |

  ⇒ 迁移掉 **5pp win / 11pp hitRate / 8 分 Φ**（命中数几乎不变、空射 +70%）。
  当时的验收用的是 ladder 80 局 pass（57 vs 54，头注自称"噪声内"）——**pass 抓不到空射翻倍**。
- **② 训练把"少开火、少空射"学得很准，代价是 win**（`y26-null` it0 → it115，同面板）：
  shots/局 **54.2 → 40.8（−25%）** · aimMisses **14.3 → 4.1（−71%）** · hitRate 0.731 → **0.895** ·
  kills 16.36 → 15.40 · dmg/千 30.5 → **40.4（+32%）** · 命中距离 3.49 → 3.04 · 近敌4格/千 328 → 382；
  **Φ 46.3 → 45.2（平）而 win 66.5% → 57.5%**。Φ 里的 `wWin` 项均值 **+0.36**（45 分的 0.8%）。
- **③ 六条腿没有一条赢过自己的 it0**（anchor win 各点均值，it0 全部 = 66.5%）：
  clear 61.9 · shotmix 60.9 · dmg 60.9 · null 59.2 · early 58.3 · dist 55.5（pp）；
  `y25-price` 同期为 64.4（22 点、sd 5.0、峰值 74.0@it35、it95=71.5 是局部峰：it90 68.5 / it100 66.0）。
  ⇒ **"70% 水平"本身是一个单点峰值，不是 y25 的平台**；把它当判决门等于给 y26 预埋了 2–5pp 的负偏。
- **④ 奖励为什么抽不出胜率**（全用公式项与实测值算，不引入新假设）：
  · 一手普通弹的期望收益 = `wHit×0.826 − wMiss×0.174 − Δ(wAcc)` = +0.165 − 0.061 − 0.21 = **−0.10 分/发**
    （`wAcc×hits/(shots+1)` 的分母税 = 15.3×41.4/(51.4²) ≈ 0.21）；只有**直接完成击杀**的那发才 +0.93。
    ⇒ 与 plan §1.6 的结论（出手量 39% vs 人类 61% 才是瓶颈）**方向相反**：奖励给多开火定价为负。
  · 过关价 ≈ 0：anchor 过关局平均 **8104 拍 > 8000 基准** ⇒ 平均过关是 **−0.37 分**，it0 有 **53%** 的过关局为负；
    死局 = 0（`lives_exhausted` 无 terminal 罚），只有 timeout 被罚 −15。⇒ "赢" ≈ 0 分、"死" = 0 分。
- **⑤ 能力用上了半套**（shard 标签直读，`it117` 28 640 + `it118` 25 971 decision steps）：
  · B1 接线完整：`arch.actionV6=true`、mask 9 位、`a_hold.npy`/`lp_hold.npy` 落盘、TS/Python 双端同源。
  · 使用率：**hold=1 22.5%** · **fire=2（先走再打）6.7%** · **fire=1（先打再走）0.0%（0/54 611）**——该位已死。
    机制上可解释：只有"背对目标撤退时补枪"才需要 fire=1，而 `wMiss`/`wAcc` 把空射定价为负 ⇒ 该位拿不到任何正梯度，
    `ent_coef 0.01`（三头合计）也救不回来（entropy 1.15 → 0.87）。
  · B2/B3/B4（scalar 46 / extra 57 / MAJOR 6）与 B5（metrics v12=79）已落地；
    **B6（窗口命中奖励）未实现**——即 plan 里唯一动奖励的那一项，而它恰恰是最缺的。
  · 读数缺口：`eval_log.jsonl` / metrics 行**没有 hold、fireBefore 两列** ⇒ 能力使用率只能从 shard 反推。
- **结论**：网络升级只是**输入/表达力**的升级；动作空间是旧策略的超集（迁移后 pass 不变），
  **结构上不可能抬高天花板**——能抬天花板的只有奖励指向。而在现奖励下 "赢" 值 ≈0.3 分（0.8%）、"死"值 0 分、
  每多发一弹 −0.10 分 ⇒ PPO 的下降方向就是"多杀一点、少冒一点、打完 16 个就收手"，正好是实测形状。
- **下一步（单变量、按 §6.3b/§15.5 各开新腿）**：
  1. **先补读数**（不含行为改动）：metrics v13 加 `holdTicks` / `fireBeforeTicks`，否则"能力用没用"永远只能靠 shard 取证；
  2. **重做 v6 迁移**：用 BC 把 v5 策略的决策蒸馏进三头（而不是 `hold=4 方向均值 + bias 2.0`）——先收回那 11pp hitRate；
  3. **把过关价填平**（`y26-clear` 的 13000 基准是唯一见过正面效果的：it36 单点 75.3%/85 局）并**以 clear 为新基线**；
  4. **给"多开火"松绑**（唯一动得分母的一项）：`wMiss 0.35 → 0.15` 或 `wAcc` 降档，剂量按 §1 的 15% Φ 线先算；
     ⚠ 不要直接删 `wAcc`（y23-acc-off 已证删项反向）。
- **★ 补记（同次会话，能力落点逐个核对 —— “新能力有没有激活”的真正分界线不全是训练，而是接线）**：

  | plan 能力 | 载体 | 进网络？ | 用？ |
  |---|---|---|---|
  | hold（转向不前进） | 新动作头 `hold_head` | ✅ | ✅ 22.5% 决策拍 |
  | fire=1（先打再走） | `fire` 头第 1 类 | ✅ | ❌ **0.0%**（0 / 54 611） |
  | prevAction 非方向位（s40–s43）· ticksSinceHit · nearestEnemyBeyond | 新 scalar s40–45 | ✅ 进 `fc`（110 = 64 hidden + 46） | ⚠️ 极弱：列范数 0.10–0.48，老 scalar 列均值 **9.1** |
  | **leadHitD ×4（B3 预判开火）** · threat 分族 · enemyFacing · lastHitDir · prevAction 方向 one-hot | POLICY_EXTRA 37–56 | ❌ **网络根本不读 extra** | — |
  | 冰/盾期“该打得更凶”（B6） | 奖励项 | ❌ **未实现** | — |

  · 根因：六腿的起点（与最终权重）都是 `policyExtra=false` 档 —— `arch` 无 `policyExtra`/`spatialTower`、
    `move_head` 宽 **128**、`src/nn/infer.ts:510-515` 据此把 `extraDim` 定为 **0**、`forward` 的第三参
    `extra` 全程不被读；Python 侧 `PPOStudent.policy_features` 同判据（`policy_extra=False` ⇒ 返回 hidden）。
    ⇒ **B2–B4 新增的 26 维里有 20 维（整个 extra 增量）写进了 shard 却从未进入策略**。
    这不是训练没学会，是**结构上不可能生效**；同一原因也让 v5 时代的 37 维 extra 一直是空转。
  · 那 6 个新 scalar 是“接上了但没学会依赖”：it0→it99 的 `fc` 列范数 `0.107→0.213 / 0.109 / 0.172 / 0.477 /
    0.136 / 0.356`，而老 scalar 列均值 9.1（代理指标，未做 ablation：列范数 ≠ 实际使用，需 zero-out 消融才能定性）。
  · `hold` 的**门限不是学出来的**：`hold_head.bias` it0 `+2.020/−0.021` → it99 `+2.010/−0.010` 几乎不动，
    迁移时标定的 `bias +2.0` 一直起作用；变的是上游权重（`hold_head.weight` 相对 L2 变化 13%，
    `move_head` 5%、`fire_head` 11%）。
- **限制**：Φ 是复算值（缺 wBlock 与 `backHits/sideHits/stars` 点缀项），只用于**同口径相对比较**；
  anchor 面板部分 it 是部分面板（clear 腿 it36 仅 43 局）；六腿均值为逐点等权，未做配对检验。
  列范数只是影响力量级的代理，未跑 zero-out 消融 ⇒ “extra 没进网络”是代码事实，“新 scalar 弱”是代理读数。

---

## §118 y22 demo 语料 v5 + 可学性探针：fire 可训练 hold 仅 1.84%、24 局哨兵仪表无效（2026-10-18）

- **S1/S2/S3（纯数据，已过）**：160 局 v3 人类 replay 用当前 encoder 重导为 v5——
  **160 shards / 101153 样本**；`check_demo_corpus.py` 逐元素对账 **failures=0**：160 局 `nSamples`、
  `obs`、`scalars[:, :30]`、`actions`、`masks`、`conditions` 与 v3 全等；kills=3201（
  `shard_h_s2001_seed414050` 21 杀）。bank `N=101153`，`obs(…,16,26,26) / scalars(…,40) / extra(…,37)`，
  9.37MB，sha `c7d41c60f20c9307396e8438a7ddbafd6848ca17d1a970004d229bd59d255200`。
- **S4a（可学性）**：32 局分层子样本（8/关，20%）、NNPolicy 10 epoch、按局 80/20（
  train 15440 / val 4238）。move top-1 **0.7975**（多数类 0.3216）、STOP recall 0.7197；
  但 fire **all-sample hold recall 0.0**（fire_all top-1 0.6753 = 多数类 0.6753；masked keep 0.9784 = 多数类）。
- **fire 口径坑（新发现）**：`computeMasks` 在冷却期把 fire hold 标成非法，`_masked_ce` 跳过单合法类样本。
  全语料 **43744/101153** 才有 2 个 fire 合法类，其中 hold 仅 **1.84%**；**57409（56.8%）** 只剩 release 被整样本跳过；
  整体 hold 28.92% 绝大多数落在被跳过的冷却期。S5 的 `_demo_masked_ce` 同数学 ⇒ 当前 demo CE 的 fire 项
  几乎只教“放开”，这解释 §33 开火量没被拉上去。**再开 demo 腿前必须先修 fire 的可训练子集/标签口径。**
- **S4 哨兵（真实 ladder，24 局；2026-10-18 评审判为仪表无效，见下条）**：`eval-course-ckpt` 加载 S4a 权重，
  pass **0/24**、kills/shots **0/0**、decisions 14378、`moveHist [14378,0,0,0,0]`（STOP **100%**）、
  idle 143631/143653（99.98%），gameover 22 + max_ticks 2。
- **2026-10-18 评审更正（哨兵无效，判负理由换掉）**：那 24 局加载的 S4a 权重是 `NNPolicy`，权重 JSON
  没有 `kind:'student'`；TS `buildModelFromJson` 落到 legacy `NNModel`，其卷积硬编码 `inCh:14`，
  而实际权重是 16ch ⇒ **100% STOP/0 开火是仪表读错，不是策略坍缩**。这不影响判负：
  **fire 可训练子集 43744 里 hold 只有 806（1.84%）**，97.2% 的 hold 标签被 mask 判非法，
  fire CE 实际只教 release——这条与哨兵无关、独立成立。move-only 的后续规格见
  `plan/y22-demo-move-only.plan.md`（R2）。
- **判决**：**S4 判负，不开 `y22-demo`（150 轮或 20–30 轮短腿都不开）**。判负理由 = fire 可训练子集
  的 hold 只占 1.84%（806/43744），不是“24 局常量策略坍缩”（该哨兵无效）。move 特征可学，但
  demo 目标的 fire 项实际只教 release；继续投 demo 混 batch 的期望收益为负。方向：先修 fire 口径，
  或按原计划转 C 阶段（奖励侧换靶，wShots/开火纪律）。
- **产物**：`reports/y22-demo-corpus-v5-20261018.md`、`reports/y22-demo-probe-20261018.md`、
  `nn-training/tools/check_demo_corpus.py`、`nn-training/tools/bc_learnability_probe.py`；
  现场 `tmp/y22-bc-probe/{report32.json,weights32.json,eval32-24.jsonl}`。
- **限制**：S4a 是 32/160 子样本 + NNPolicy（不是 StudentNet 全量）；S4b 未跑（CPU ~10min/epoch）。
  且 0.7975 是按同一份 val 的 `move+fire` 选 `best_state` 后再报同一份 val（选择偏差），只能当上界估计。
  但 fire 的 1.84% 是从全语料直接算出的结构事实，不受子样本影响。

---

## §117 y21 老四腿结课：opt delta-f16 污染、方向未判、v2 重开（2026-10-17）

- **停腿**（用户 2026-10-17 晚，控制台）：y21-nohurt 止于 it210、y21-chain it213、y21-tempo it212、
  y21-temper it13（F4 熔断）。状态行＋结课报告节已回写四课程文件
  （`curricula/y21-{nohurt,chain,tempo,temper}.jsonc`）。
- **污染面**（同 §115 指纹）：三长腿 stem 单点跳 nohurt 19.30@it171→172 / chain 18.10@it29→30 /
  tempo 39.76@it41→42；KL 尖峰 chain 0.2255@it10、0.0597@it144、0.3570@it145，tempo 0.5320@it74
  （nohurt KL 最大 0.0249 但仍有 19.3 死通道）；it210 eval 0.60/0.55/0.6475 vs it0 0.685；
  末 10 点 win 0.5975/0.6458/0.5905、kills 15.77/16.32/15.79、gameover 40.4%/35.5%/41.1%（门三线全未达）。
- **判决**：四腿全部**方向未判**——temper 是外因致死（不判退火方向），三长腿被同 bug 污染
  （死通道不可复活），旧结果不得用作 nohurt/chain/tempo 的有效负判；不重放旧权重。
- **遗产**：权重冻结 `nn-training/weights/y21-{nohurt,chain,tempo,temper}/`（止于 it210/213/212/13）；
  现场 `tmp/y21-*/`；修复 = `adb33432`（§116）；快照 21:50 重打（`0493af29` 含修复）；重开
  `y21-{nohurt2,chain2,tempo2,temper2}`（同 seed 20270205/同起点，2026-10-17 21:55 控制台开课）。
- **决策** → DECISIONS §2026-10-17-goalnn-y21legs-close（取代
  §2026-10-17-goalnn-opt-delta-f16-underflow 的「在跑三腿继续」④）。

---

## §116 opt delta-f16 下溢消毒 + y21-temper2 重开（2026-10-17）

- **修复**：`remote/opt_delta.sanitize_adam_sq`（K=10）+ P0 `train_core._load_opt_state` + P1
  `apply_opt_delta` post-pass；规则 `exp_avg_sq ← max(v, (|m|/10)²)`，返回抬高元素数。
  健康态上界修正为 **7.27**（不是单步尖峰的 3.16），`m²/100` 仍低于最坏健康态 1.9×；
  触发后单步 ≤10·lr、96 步轮和实测 **0.0107**（未消毒 **32.601** @ step=960）。base 不消毒
  （两侧逐字相同是 delta 语义前提）；传输格式 `BOD1`/`delta-f16` 不动。
- **测试**：`tests/remote/test_opt_delta_sanitize.py` 9 条（T1a/T1b/T2/T3/P1 日志）；地毯
  `tests/remote` **1356 条全绿**；`bun run check` 绿。T1 先在现码红（32.601185），再改码转绿。
- **重开规格**：`curricula/y21-temper2.jsonc`，规格/seed 20270205/起点 sha16
  `1a7821240d3c47b9` 与 y21-temper 逐字相同；实验身份 `name/out/traj/backup_*` 全改 *2
  （避免复用 `tmp/y21-temper/` 的取证现场）。同 seed = 修 bug 后的配对复现，§15.1 例外理由见 DECISIONS。
- **生效**：P0/P1 随集群代码快照（按会话冻结）；重启当前 snapshot anchor（本次 hub）后生效。
  快照含整棵工作区 ⇒ 无关的 `trainer/dispatch.py`/`queue_local.py` 改动要先隔离/提交。
- **实证（pending）**：三腿下一轮 P0/P1 消毒计数行；KL 无 >0.075 弹跳；temper2 头 20 轮
  stem 单点跳 ≤2（`tmp/y20-scan-jumps.mjs` 扫 `nn-training/weights/y21-temper2/`）。开课/重启是人的动作。
- **现场**：`tmp/y21-temper/`（前次熔断 it11–13）；本修复的测试/数据见
  `tests/remote/test_opt_delta_sanitize.py` 与 `plan/opt-delta-f16-underflow-fix.plan.md` v2。

---

## §115 y21-temper 熔断根因：opt delta-f16 下溢 → v=0 动量炸弹（2026-10-17）

- **症状**：temper it11 KL **2.5432**（其余 it 0.013–0.023），policy loss 0.1001 / value 1.35（常值 ~0.005/0.6）；
  win 0.689→0.250→0.189；KL≥0.075 三连 → F4 熔断止于 it13（run_complete cause=breaker，熔断器按设计工作）。
- **权重差分定位**：it10→it11 全体参数总增量 32.97 全在 `stem.weight`；仅 4 个权重 >1（最大 **−32.60**
  @(oc40,ic15,k2,1)），其余全张量 max|Δ| 0.089 正常；跳变后该位**逐位冻结**（死通道）；it12/13 继续排雷（8982/8985 等、幅度递减）。
- **根因链**（跨机 opt 走 `delta-f16`，manifest `opt_fmt`；`remote/opt_delta.py:173` `(new−base).to(float16)`，无缩放）：
  ① |Δ| <~6e-8 的 f16 增量归零；② 罕见弱特征参数（g ≲1.7e-4）的 `exp_avg_sq` 增量永远被抹平 ⇒ hub 权威 opt 里
  **v≡0 而 m 仍累积**（真 Adam 不可能出现 m≠0/v=0 = 传输污染铁证）；③ 某轮该特征全批零梯度 ⇒ 每步 `lr·(0.9^k·m)/(0+ε)`，
  96 步几何和 ≈ **1.35e5·m** → 单轮跳 O(0.1–32)。数值闭合：`1.5e-4·2.415e-4/1e-8·9.0 = 32.6` ✓（m 实测 2.415e-4）。
- **实证**：it11 入机 `blob.opt` stem 的 v=0 参数索引集 = 权重跳变索引集（m 大者跳大）；top-ratio 榜与 it12/13 后续跳变对应。
- **跨腿/跨代**：y20-wall it210 入机 opt 同弹（idx 9941 m=1.18e-5,v=0 → 预测 1.59 vs 实测 1.24，索引精确命中）；
  y20-wall/far/escape/stack2 stem 单点跳>2 分别 **28/49/20/20 轮**（最大 18.3）⇒ 该病贯穿 y20 全代；y21 nohurt/chain/tempo
  同指纹小弹（chain +3.06@it9→10 → 其 KL 0.2255 尖峰、自愈）。
- **与退火无关**：it11 时 wHurt 仅降 6%（141.85→140.94，≈0.01 分/局量级）；跳变只在 stem、不在 policy/logstd；
  无退火的三腿同样中弹 ⇒ 恐惧税退火不是原因；temper 只是抽到最大雷（m=2.4e-4）。
- **处置**：① 修复 = 传输下溢消毒（hub 重建后 / worker 装载后对 `exp_avg_sq` 设下限，√v_floor≫ε=1e-8；备选 Adam eps 上调），
  按 §7 先写红测试；② 修复后重开 temper（新课程文件=新实验，§15.5 新 out/traj + DECISIONS）；③ 在跑三腿续跑（修复落地对其下一轮自动生效），
  产出可用但带死单元疤痕；④ y20 结课判决不改（方向轴判负不因死单元改判）。
- **现场**：tmp/y21-temper/（training_log、it11–13 `remote-jobs/*/blob.opt` 与 result.json）；诊断脚本 tmp/y21-temper-delta.mjs、
  tmp/y21-temper-offenders.mjs、tmp/y21-opt-inspect2.py、tmp/y20wall-opt.py、tmp/y20-scan-jumps.mjs。

---

## §114 y20-wall/far/escape 结课报告：三腿全停，目标轴全负（2026-10-17）

- **停腿**（用户拍板，2026-10-17 ~12:40）：wall it211、far it211（12:39/12:40 掐停）、escape it181
  （12:38 掐停，it182 停在 pending）。全程 eval 峰值均为起点 it0（0.685）——三腿从未在混合 eval
  headline 上超越国王；终判依据 = §112 读out（wall 目标未达成＋杀速亮灯；far 距离轴双不动＝空气
  判据成立；escape 滞留税反向＋杀速双掉＝杀腿双条件成立）＋§113 形状。
- **收尾数**（末 10 点）：wall it165–210 win 0.635/kills 16.24/命耗尽 36.5%（stop 268‰ vs it0 159）；
  far it165–210 win 0.575/15.46/42.4%（stop 351‰，三腿最重）；escape it135–180 win 0.505/14.54/49.1%
  （D01 53.1 最高）。三腿 timeout ≤0.4%（max_ticks 5/27/59 局）；尾轮熵 0.747/0.753/0.851、
  尾值 KL 0.013/0.016/0.023 健康——死于判决，不是死于崩溃。
- **共性**：§112 的松手化副作用到停腿时未收回（stop 仍 ~1.5–2.2× it0、shots 掉、win 低于 it0）；
  「在国王配方上再添状态存在税」方向判饱和/负。
- **遗产**：三份权重冻结（nn-training/weights/y20-{wall,far,escape}/，止于 it211/it211/it181）；
  结课报告节回写三课程文件（状态行＋跑量/轨迹/readout/判决/遗产/证据；load 复验绿）；
  决策 DECISIONS §2026-10-17-goalnn-y20legs-close；汇总脚本 tmp/y20-close.mjs。
- **后继**：不回放三腿末权重；y21 四腿（nohurt/chain/tempo/temper）已从国王 stack2-it200 出发
  （DECISIONS §2026-10-17-goalnn-y21-quartet-design），是这批负结果的直接后续。

---

## §113 y20 三腿失败局互查：跨腿独立、形状同一（2026-10-17）

- **语料**：训练侧 eval 同 it 跨腿同种子（400 键/点）确认可配对；取 125–170 共 10 点 × 400 = 4000 局/腿。
- **不重复**：跨腿按 key 失败率相关 r = +0.06（wall-far）/−0.03（wall-escape）/+0.01（far-escape）；
  三腿全败观测 395 局 ≈ 独立乘积期望 371；三腿全过 658 ≈ 期望 652；同 key 上三腿 ≥80% 全败仅 1/800；
  腿内自相关 P(败|上点败) ≈ 基础失败率（0.44–0.48）⇒ 无固定难 seed、失败近似 i.i.d.。
- **形状同一（共性）**：三腿全败局 = 正常开局 + 中途崩溃——首杀 tick 与胜局相同（672 vs 676）、
  局长仅胜局之半（4151 vs 7810）、kills 8.93 vs 20.00、shots 27.8 vs 54.2、每局约 1 死；
  威胁暴露/千拍 60‰ vs 42.5‰、停/千拍 309‰ vs 230‰ 升高。面板回归集（三腿全败且 it0 胜，
  n=11）同形状：腿 ~4000 拍/7–9 杀 vs it0 ~7000 拍/16 杀。
- **阶段偏斜**：全败局集中于 stage 2000（151/395；wall 在其上失败率 62%，其余关 31–40%）；
  far/escape 各关均匀。腿失败率（同 4000 局）：escape 48.8% > far 44.2% > wall 43.0%。
- **含义**：没有「坏 seed 反复咬」的证据，方向不该是修固定难局；共享的是「中途死亡链」动力学
  （高威胁暴露 + 高停顿），与各腿税项无关。产物 `tmp/readout-panels/fail-*.out.txt` +
  `tmp/fail-{overlap,persist,crossleg,autocorr}.mjs`。

---

## §112 y20-wall/far/escape 中段配对面板读out：三腿目标轴均未改善（2026-10-17）

- **仪器**：`tmp/gap2-panel-c2.ts` 配对面板 160 局（4 关 ×40，seed 414000–414197，与人类探针对同）；
  it0 校准 = stack2-it200 重跑同板；权重 = wall it190 / far it190 / escape it161。
  产物 `tmp/readout-panels/`（panel-*.jsonl · readout.out.txt）。
- **校准对账**：it0 面板 win 0.688（混合 eval 0.685 同向）· W08 13.45 · D04 79.8
  （= escape 头注校准值，仪器一致）。面板缺 postHitLane/nearSq 列（v11 probe 列只在 c05 fork）
  ⇒ 此两列走混合 eval 860xxx 代读，方向一致。
- **wall（W08↓＋B3↑＋威胁↓）**：W08 13.45→11.85（Δ−1.60，z−1.7）方向对但弱；
  撞墙次数/千拍 +1.27（z+4.0）、威胁 lane +5.2（z+1.6，**反向**）抵消；B3 背击（代读）
  19.8→21.7% 方向对；**杀速保险亮灯**（shots −4.8 z−2.5、kills −0.87）＋win −11.3pp（z−2.2）。
  判：目标未达成。
- **far（近 readout↓＋远 readout↑）**：近**反向**（贴脸开火占比 63.8→66.3% z+2.5；挨打后贴脸
  +10.6/千拍 z+2.6）；远**平**（开火时敌距 4.163→4.138，z−0.4；远射占比 15.5→14.8%，z−0.9）。
  预注册「距离轴双不动 = 空气」判据成立。
- **escape（postHitLane↓＋D04↓）**：postHitLane 代读 2.3→2.5‰ **反向**；D04 79.8→99.6 拍
  （Δ+18.6，z+1.9）**反向**；挨打后贴脸 +16.0/千拍（z+3.8）反向；杀速双掉（kills −2.59 z−3.9；
  shots −9.1 z−4.5）⇒ 预注册杀腿双条件成立。
- **共性副作用**：三腿 stop（无输入）/千拍 +50~100%（面板 z≈10；eval 独立复核 144→218/234/283）、
  shots 全掉、受击/千拍 +9~13、win −11~−22pp —— 行为整体「松手」化（wBlock 150 为三腿共享项，
  疑点待验）。
- 读out ≠ 终判；杀腿/继续由人在控制台拍板。终判（2026-10-17）：三腿全停（用户拍板），结课报告见 §114。

---

## §111 y5-pos/y5-hit/y5-far 结课报告落盘（2026-10-13）

- y5-pos（杀 it260）：72→49 clears、kills 2.75→2.20（双连破＋−16%＋腰斩出带，无异议）；
  hitRate 0.783→0.890 至死守住（漂移死非爆炸死）；s2000 切片健康横盘史见 §106。
- y5-hit（跑超 500，非杀）：hitRate 0.396→0.836、kills 守住、it100 恐惧塌后收回；
  tmp 日志用户已清，数以 §96/102 归档为准（panel＋501 备份在）。
- y5-far（杀 it218）：213 峰→it75 KL 爆→双死→it215 尸体（s2000 同塌）；near×2 定案。
- 三文件尾部结课报告节落盘（规格头不动，load 复验绿）。决策 DECISIONS §2026-10-13-goalnn-y5legs-close。

---

## §110 y5-term 终局腿设计冻结：wWin＋5.0/timeout−5.0，苟免费实锤开价（2026-10-13）

- **剂量**（y5-near.it25 真实行）：clear +23.20 vs timeout +23.41（超时比通关还赚）vs
  gameover −12.38。wWin +5.0（a2 同值，killEV 40%）⇒ clear ≈28.2；terminal timeout −5.0
  （同比）⇒ timeout ≈18.4，gap ≈10。自杀检查：timeout 仍高 gameover 30 点 ⇒ 不设 lives 税；
  clearTick 列存在（v5 idx30），形状照抄 a2。
- **设计**（相对现 y5-near：只加终局两项；用户调过的 iters500/混合eval/seed缺席/max12 原样照抄，
  不动）：起点 y5-pos.it215（与 y5-near 同起点，隔离终局效应；sha `f69385b3…`）；
  kickstart 关，opt fresh。双分支：timeout↓＋clears↑⇒有效；平/升⇒税无效；
  gameover 反超 timeout⇒加 lives 税（watch 项）。
- **门**（y5-near 四线＋终端线 it40 timeout≤15%＋clears 不掉）；终点五线（cap 500）。
  课程 `nn-training/curricula/y5-term.jsonc`（校验绿）· 决策 DECISIONS §2026-10-13-goalnn-y5term-design。
  **与 y5-near 并行就绪，人点**。

---

## §109 y5-pos 杀：it250 起双连破 kills 线＋rollout 腰斩，漂移式死亡（2026-10-13）

- **触发**（注册线全响）：eval kills 3.55→3.02→2.98（it245/250/255，<3.5 双连破）＋
  y 系 watch kills −16%（3.55→2.98，掐线 −15%）＋rollout win 0.55→0.24（10 轮腰斩）＋
  dead 9→25（3 倍）＋cells 59→45＋shots 10.6→9.2（fear 线 8 在望）。
  clears 177→100。hitRate 0.88 守住/D01 61/KL 平/熵 0.8——**漂移式死亡**（y1 形），
  非爆炸式（y5-far 形，无 spike）：瞄准系统活着，整局产出漏气。
- **与 dip 的区别**：it129–144 dip 从未双连破 kills 线＋win 没出过 0.43–0.8 振荡带；
  本次 win 0.239 已出带＋it256 还在掉。振荡≠漏气，漏气即杀，"塌了别等"。
- ** lineage 安全**：y5-near 已开（it27，win 0.68、eval kills 4.14–4.35、hitRate 0.78–0.83 全守，
  全超垂死父腿）——y5-pos.it215 峰已在 y5-near 接住，杀父无可惜；it215 文件本就永存。
  y5-near near×1.5 至今无恐惧（shots ~14 稳），剂量判决待 it40。
- 决策：**杀 y5-pos（人点 halt）**。链 DECISIONS §2026-10-13-goalnn-y5pos-kill。

---

## §108 y5-near 跟混合 eval＋y5-hit 日志归档确认（2026-10-13）

- **y5-near 改混合**（用户令）：eval "2000"×200 → "2000-2003"×50，与现 y5-pos 同口径；
  除名义/起点/near×1.5/iters150/max12 外与现 y5-pos 全键逐字同（校验绿）。
  门读 headline（混合逐行可比），s2000 切片为 c05 真值附读。开课仍待人点。
- **y5-hit 日志**：tmp/y5-hit 系用户清理，确认归档。§96–102 trajectory 数封存（只读不用作新判据）；
  panel 证据（`tmp/panel-c05-*`＋pairs＋fork）＋500 权重备份在，真需复算可重跑。
  决策 DECISIONS §2026-10-13-goalnn-y5near-mixed-eval。

---

## §107 更正：y5-far/y5-pos 系用户手动编辑（混合 eval 是设计，不是污染）（2026-10-13）

- **收回 §106 定性**：y5-far/y5-pos 的 "2000-2003"×50、iters、seed_rotate 缺席，皆用户手动编辑结果，
  以用户为准。"污染/篡改"改称**混合 eval 设计**（100 c05＋300 arena）；"改回单关"建议（§106 D2）**撤销**。
- **继续有效的数字**（与作者无关）：y5-far s2000-only 塌（40/20/1/0，dead verdict 不变）；
  y5-pos s2000-only 健康横盘（66→67 clears，kills/hitRate 全平）；y4 全程干净；y5-near 未动。
  s2000-only 重读法继续有效（分析切片）。
- **澄清归属**：seed_rotate 缺席——y5-far/y5-pos 系用户编辑结果；y4/y5 系我原始遗漏（done legs，只记不改）。
  口径差：y5-near（动态 rotation）vs y5-pos（固定局数旧语义）——rollout 数跨腿不可比，
  eval（固定局）可比。y5-near 保持我的版本。
- 决策 DECISIONS §2026-10-13-goalnn-eval-authorship-correction。

---

## §106 eval 污染审计：y5-far/y5-pos 混入 arena 局，s2000-only 重判（2026-10-13）

- **发现**：y5-far/y5-pos 现文件 eval "2000-2003"×50（c05 单关 rung，2001+ 无 stageJson ⇒
  远端走 ARENA 解析；纯本地同参必 crash，已实证 `stage.tiles` null）。铁证：s2000–2003 同 seed
  不同局 ⇒ 非同关；2001+ 实为 arena 局（5 敌，ticks 2–3k）。
- **重判（s2000-only，真 c05）**：y5-far 塌成立（s2000 clears 40/20/1/0，it75 起 stuck 800+，
  verdict 不变反更干净）；y5-pos **由"成长"修正为"健康横盘"**（s2000：it40 66/4.23 →
  it215 67/4.19 全平；nearSq 184→152/encl 148→128 慢漂；72→281 的涨全是 arena 侧的）。
  §105 健康判有效（没塌），成长判收回。
- **另两颗雷**：① 我漏抄 `seed_rotate`（y4/y5/y5-far/y5-pos 四份；y5-near 有）：rollout 走旧固定局数语义，
  eval verdict 不受影响；在跑腿不动它（改即 corpus 变，热加载拒），未来腿已带。
  ② tmp/y5-hit 整目录消失（§96–103 trajectory 部分只剩归档数；panel 证据＋500 权重备份在，
  可重跑复算）。③ y4（s2000×100 全程）＋y5-near（未动，"2000"×200）干净。
- **处置**：运行腿一律不动；此后 verdict 全按 s2000 过滤读；改配的事等人令。
- 决策 DECISIONS §2026-10-13-goalnn-eval-contamination-audit。

---

## §105 y5-far 恐惧塌＋y5-pos 健康：near×2 too hot 实锤，站位胜（2026-10-13）

- **y5-far 死亡解剖**（教科书式）：it20 峰（213 clears，税初上无恙）→ it55–70 衰（191→70，
  shots 12.9→9.1）→ it68 rollout win 跌破 0.2 → **it75：KL 0.47 spike＋pol 0.17＋熵反升至 1.0**
  ＋eval 1 clear/shots 0.3（悬崖）→ it76+ 双死（rollout win 0.006、dead ~160；贪心 0 clears/
  shots~0/stuck→3000/cells→1.0）。爆后塌，非熔断式阴干；采样贪心同死（y1 是采样独活）。
  it40 已挂 3/4（hitRate 0.783✅，nearSq 142/kills 2.96/encl 143 全❌）。**杀＋立刻 halt**
  （it218 还在 win 0.006 空烧）。
- **y5-pos 健康**：it218 win 0.743/clear 81/dead 19，熵 0.735/KL 0.027 全程无 spike；
  eval clears 72→281（70%）、kills→4.23、hitRate 0.72–0.84 守住、D01 104→66；
  it40→it215 nearSq 183→144（−21%）、encl 160→123（−23%）——慢但全向好。
  it40 字面挂 3/4（hitRate 差 0.002、near/encl 未到线）⇒ **§6.4 偏离续跑**（唯一活口＋端点涨＋
  税在动；重判点 it300/自然收官）。
- **paired verdict**（§104 分支二命中）：站位胜、直接死——near×2（73% killEV）75 轮杀死冠军，
  y1 恐惧机制在 ×2 剂量复现；corner×2/threat×1.5 安全且全向好。§94"拒无差别贴脸税"再添一证：
  税在 c05 有效的是站位形。
- 证据双账本全量行。决策 DECISIONS §2026-10-13-goalnn-y5far-verdict。

---

## §104 y5-far/y5-pos 防近腿设计冻结：直接双税 vs 站位税（2026-10-13）

- **剂量**（y5-hit.it500 真实行，n=200）：near 已交 −4.37/局（killEV 37%）仍挡不住＋
  encl −1.23/局（10% 太轻）⇒ y5-far near×2（−8.7，73%）＋encl×2（−2.5，21%）＝+5.6/局；
  corner −2.72＋threat −4.01 ⇒ y5-pos corner×2＋threat×1.5＝+4.7/局（同量级）。
  73% 逼近 y1 冻结线——冠军底子＋threat 不动＋fail-fast 护栏兜底；fear-watch 沿 y1f 语言。
  附带纠错：y5-hit2 漏抄 seed_rotate（我的 bug，全键 diff 补回 150；校验脚本从此全键覆盖）。
- **门**（双腿一字同，paired）：hitRate≥0.75＋nearSq/千≤110＋kills≥3.5＋encl/千≤100；
  D01≤85/fear（shots<8＋kills<3.5）护栏；fail⇒杀。终点四线 ⇒ 收官（cap 500）。
  起点 y5-hit.it500（sha `961bacde…`，同代直连）；y5-hit2 改名 y5-far（未开课）。
- **双分支**：y5-far 动而 y5-pos 平⇒直接有效；反之⇒站位更安全（near×2 too hot）；
  双动⇒看剂量；双不动⇒pin 别处。课程 `y5-far.jsonc`＋`y5-pos.jsonc`
  （校验 `tmp/y5far-ev-check.py` 绿）· 决策 DECISIONS §2026-10-13-goalnn-y5far-design。
  **双腿并行就绪，人点**。

---

## §103 y5-hit it470 人类开局配对：命中反超人类，剩 tempo＋近重＋3 夭折（2026-10-13）

- **做法**（用户令）：c05 fork `--upto-kills=2` 行（§100 同形）＋人类 74 replay 同 74 seeds 三角配对
  （≥2 杀入对：人 74/74，it470 71/74）。证据 `tmp/panel-c05it470-opening.json`。
- **人 vs it470**（配对）：hitRate +0.048★（中位 0.833/0.800，**反超**）、对准 +0.021 ns（0.651/0.642，
  **打平**）；shots ns（同弹量）、hits +0.54★；距离 −0.99★（4.19/5.17，更近）、近射 +0.29★、
  远射 −0.13★、移动开火 +0.19★（1.00 全动）；2杀慢 +527★ticks（1228/699）。
  **it300 vs it470**：shots −12.1★换 hits +0.0（守住）、hitRate +0.51★、对准 +0.40★、距离 −2.33★——
  命中束逐字兑现（spray 砍半＋对准拉回＋逼近）。
- **读法**：§99 条件分支命中"A04↓＋A02↑⇒纪律杠杆生效"⇒ **phase-1c wAcc 不触发**（对准回到人类位，
  加准头无物可加）。瞄准结课：开局命中超人类。剩余 gap 全在瞄准之外：tempo（+527）、
  近重（+0.29，dist 删矫枉过正嫌疑，watch）、可靠性（3/74 夭折 vs 0）。下一腿方向＝走位/tempo，不是命中。
- full-game 旁证：it470 80 clears/kills 4.44/D01 59.9（最优点）。compare＋smart 链见
  `tmp/compare-h-it470open.txt`＋`tmp/smart-h-it470open.txt`。

---

## §102 y5-hit 长跑 verdict＋y5-hit2 接力：命中 0.40→0.84，it100 恐惧塌后收回（2026-10-13）

- **长跑**（盘后）：y5-hit 被展到 iters 0（不限）/max 24/eval 400（谁改的已是现文件事实，代码为准），
  跑到 it500+：hitRate 0.396→0.836（+111%）、kills 4.15→3.96（守住）、clears 73→62%；
  中经 **it100 恐惧塌**（17 clears/shots 10.7，hitRate 反冲 0.75）后收回，it200 起 0.66–0.89 横盘。
  命中束生效（A04 瞎打税＋删 dist），恐惧事件已过——wMiss 加压伴随一次可恢复的塌，剂量未过头证据。
- **接力**：`y5-hit2`＝y5-hit 现文件逐字（配方/门/iters0/max24/eval400/优化器/K/流全同），
  只换名义键＋起点 y5-hit.it500（sha `961bacde…`，同代直连，opt fresh）；§15.5 新账本。
  门线 hitRate 0.45 在基座 0.836 下是 floor（防塌不设顶）；kills≥3.5/D01≤85 仍是活线。
- 课程 `nn-training/curricula/y5-hit2.jsonc`（校验绿）· 决策 DECISIONS §2026-10-13-goalnn-y5hit2-design。
  **开课人点**。

---

## §101 y4 it300 收官：连击真降★、贴脸 near4 真降★，无稀释，终点平、命中崩同款（2026-10-13）

- **门外收官**（同 100 seeds 配对）：clears 78→84（McNemar ns）、kills +0.12 ns；
  盯盘三线全没触发（kills＋3.4%、pass＋6pp、D01 76.9→52.6 反降），300 跑满合法。
- **连击率**：0.36→0.17/局（−53%，paired z=−2.59★）；/千 −0.256★。**真降**（y5 只是 ns）。
- **贴脸率**：nearSq −42.5（z=−1.92，p≈0.055，差一口气）；near4 −102.8（z=−2.71★）；
  /千双★。ticks +114 **ns**（+8%）⇒ 无 y5 式稀释，rate 显著＝真行为变化。
- **同款副作用**：hitRate 0.485→0.403（−0.085★，与 y5 的 −0.10 同模）、shots +4.78★、
  shots/kill 5.78→**6.91**（y5：7.3，同病）；dmg −28★。
- **读法**：c04 上水槽动了病灶（连击/近身/承伤三★真降）但没变现终点（胜/杀 ns）＋命中税照交
  （−0.085★）。§94 加税级 verdict 兑现一半：税在 c04 有效（y5 在 c05 只有稀释），
  但水槽形态同时让命中放血 ⇒ 后续：c04 版 hit 腿（y5-hit 同款命中束）排队，y4 文件不动。
- 证据 `tmp/y4/eval_log.jsonl`（it0/it300 同 seeds）。盯盘结论：三线合法，无掐。

---

## §100 开局–第2杀配对：同 seed 三角（人/NNit0/NNit300），开火纪律崩、可靠性差 15%（2026-10-13）

- **做法**（用户令）：c05 fork 加 `--upto-kills` 截断（两分支同形状，v11 不动；行即开局窗口聚合，
  ticks≈第 K 杀时刻）。人类 c20 replay 74 份（有 seed 子集，全 MISMATCH 0）＋ NN c05 it0/it300
  同 74 seeds 三角配对（≥2 杀才入对：人 74/74，it0 62/74，it300 64/74）。
  证据 `tmp/panel-h-opening.json`＋`tmp/panel-c05it{0,300}-opening.json`。
- **人 vs it300**（配对）：2杀慢 +500★ticks、shots +12.6★换 hits +0.56★、hitRate −0.47★、
  对准 −0.39★、距离 +1.36★、近射 −0.12★、远射 +0.22★、移动开火 −0.18★。
  **it0 vs it300**：慢 +525★、shots +8.3★换 hits +1.1★、hitRate −0.12★、对准 −0.13★、
  距离 +1.35★、近射 −0.38★、远射 +0.27★、移动开火 −0.34★。
  人 vs it0（基线病）：同 pace（ticks ns）下已多打 +5.4★、少中 −0.37★、对准 −0.25★、近冲 +0.30★——
  基座开局就病，训练把它从"近快瞎"治成"远慢瞎"。
- **可靠性 gap**：人 74/74 到 2 杀，NN it0 62/74、it300 64/74（~15% 开局夭折，人类 0）。
  y5-hit 新增 readout：**夭折率必须降**（it40 <2杀局占比 vs it300 的 10/74）。
- **剂量**：y5-hit 文件不动。wMiss↑ 正对 spray（+8.3 发换 +1.1 中）；删 dist 正对远漂（+1.35）；
  wAcc HOLD（对准 −0.39 是纪律崩不是弹道崩，A09/A14 ns 仍成立）；A02＋夭折率 双主 readout，
  phase-1c 触发沿 §99（A04↓而 A02 平 ⇒ 加 wAcc）。

---

## §99 人类配对跑通了：c20 人类开局即 c05 开局（并发 4 封顶），A02 对准塌是最大 gap（2026-10-13）

- **前置更正**（§98 "跑不成"作废）：用户指正并发封顶，经查 `MAX_ENEMIES_ALIVE = 4`（`src/constants.ts:61`），
  单人两边同 cap；又对文件：grid/出生/敌出生/队列内容顺序/难度/命数逐字节同（forces 同长 20，
  "队列长度"相同，差的是总数 20 vs 5＋max_ticks）。c05 即 c20 前缀 ⇒ 开局–首杀可比。
  链：`tmp/gap2-compare.ts`＋`gap-text-table.ts --smart` 全链跑通（compare 配对 0 对，分布级 cliff＋p）。
- **人 vs 机（it300）A 轴**：A01 0.796/0.396＋A02 0.697/**0.333**＋A04 3.7/**10.2**（cliff 皆≈1.0，
  全场最大 gap 三席之二）＋A07 0.333/0.426＋A13 434/**803**；A05 5.42/5.84（小）、
  A06/A08 打平（0.38/0.36、0.74/0.73）、A09/A14 ns。**x27 parity 前提在 c05 不成立**
  （那是 c20 冠军的事；本腿人是机的两倍）。
- **三段弧**（人→it0→it300）：A01 0.80/0.50/0.40＋A02 0.70/0.40/0.33（单调塌，几乎解释全部命中差）；
  A05 5.42/**4.99**/5.84（it0 比人还近！远漂是 it0→it300 的事，人坐中间）；
  A06 0.38/**0.63**/0.36、A08 0.75/**1.00**/0.73（it0 近战全动 rusher，it300 退回人类位）；
  A13 434/411/803（it0 打平，it300 崩）。⇒ **近≠准**：距离解释不了 gap，对准解释一切。
- **剂量终判**（y5-hit 已 file，微调 readout 不加变量）：wMiss↑↔A04（主犯，3.7→9.0→10.2 单调恶化）；
  删 dist 降级为无害清理（人坐中间，近漂≠病因；c01 彩票前科保留）；wAcc 继续 HOLD——但 parity 前提已死，
  改以 **A02 为主 readout**：it40 A04↓＋A02↑⇒纪律杠杆生效；**A04↓而 A02 平⇒加 wAcc（phase-1c 预注册，
  对准价值杠杆）**。
- 证据 `tmp/compare-h-c20-c05it{0,300}.txt`＋`tmp/smart-h-c20-c05it{0,300}.txt`＋
  `tmp/panel-c05-it{0,300}.jsonl`。人类 c05 replay 仍无（c20 代理有效，专采集另议）。

---

## §98 y5-hit 剂量复核：c05 panel 配对确认双杠杆，wAcc 继续 HOLD（2026-10-13）

- **人类配对状态**：全仓无人类 ladder 数据（人类语料只有 c20：corpus/shards/panels/replays；
  probe-human 皆 c20；`gap2-panel human` 要 .replay，ladder 一份没有）⇒ 用户要的"人类开局–首杀配对"
  跑不成。替代：c05 panel fork（`tmp/gap2-panel-c05.ts`＝v11 逐字拷贝，仅改关卡/单关映射/tick 上界 3900，
  v11 原文件不动）＋ y5.it0/it300 同 100 seeds NN-vs-NN 配对（panel 与训练 eval 对账：clears 69=69、
  hitRate 0.492/0.494，driver 一致）。
- **A 轴配对**（it0→it300，全 ★ 除盲射/每中伤）：A01 −0.099＋A02 对准率 −0.109＋A03 对准开火 −1.93/千
  ＋A04 未对准 ＋1.13/千＋A05 距离 ＋0.94 格＋A06 近射 −0.26＋A07 远射 ＋0.18＋A08 站定 ＋0.27
  （移动开火 −0.27）＋A13 首杀 ＋415 ticks；A09/A14 ns。崩的是**开火纪律**（未对准↑＋远↑＋站定↑＋
  首杀晚），不是弹道技能（盲射/每中伤 ns）。
- **剂量结论**：y5-hit 双杠杆确认——wMiss↑ 正对 A04（瞎打税）、删 dist 正对 A05/A07（远漂）；
  wAcc 继续 HOLD（A02 塌是纪律问题，A09/A14 证明弹道没坏；加准头＝给已会的东西双倍付钱）。
  y5-hit it40 看：A04↓＋A02↑（二阶）＋A13 回落；若 A02 不动而命中回升⇒纯距离效应，dist 删立功。
- 证据 `tmp/panel-c05-it{0,300}.jsonl`＋pairs · fork `tmp/gap2-panel-c05.ts`（v11 不动）。
  人类 c05 replay 出现之日，重跑 human mode＋`--smart`。

---

## §97 y5-hit 命中腿设计冻结：wMiss 加压＋删 dist 彩票（2026-10-13）

- **诊断**（y5 eval it0 vs it300，同 100 seeds）：shots +6.73/局里 +6.13 是脱靶（miss +52%，
  hits +0.29）；开火距离 2.91→3.95 格（远处瞎打）；bricks 恒 0。gap-text-table 配对模式没跑成
  （human c05 panel 不存在＋eval 行缺 panel 列；用 A 轴框架＋配对 z 代替，已披露）。
- **调束**：wMiss 0.158→**0.35**（spray-shot 边际 EV +0.046−0.612×wMiss，现行 −0.05 压不住安全溢价，
  ×2.2 到 −0.17；watch D01–shots 联动）；删 wDist（彩票排雷，c01 67%EV＋NOTES 远射奖没反应）；
  HOLD wAcc（human parity，别加准头）/wHit（火力无辜）/暴露全家（少暴露保持）。
- **门**（it40）：hitRate≥0.45＋shots/kill≤6.0；护栏 kills≥3.5（恐惧杀）/D01≤85（暴露杀）；
  fail⇒杀。终点 it100：hitRate≥0.45＋kills≥4.0 ⇒ 收官。起点 y5.it300（sha `092ea1b1…`，
  legacy 同代直连，kickstart 关，opt fresh）；iters 100/max 12；eval 本 rung 单关×100。
- 课程 `nn-training/curricula/y5-hit.jsonc`（校验 `tmp/y5hit-ev-check.py` 绿）·
  决策 DECISIONS §2026-10-13-goalnn-y5hit-design。**开课人点**。

---

## §96 y5 it300 收官：终点零效应，水槽买的是谨慎不是本事（2026-10-13）

- **门外收官**（100 局同 seed 配对）：clears 69→73（McNemar ns）、kills 4.04→4.15（ns）、
  dmg raw ns；训练健康（熵 ~0.7 平、KL ~0.014 稳、rollout 0.55→0.66），300 跑满。
- **连击率**：0.55→0.40/局（−27%，paired z=−1.68，p≈0.09 **ns**，差一点）；/千tick −46%★
  主要靠分母；全程 0.23–0.55 bouncing 无趋势 ⇒ **连击没真动**。
- **贴脸率**：nearSq 466→364/局（−22%，z=−2.79★ 真动一点）；near4 812→756（−7%，ns 没动）⇒
  其 /千tick 显著（−42%/−31%）几乎全是分母稀释。⇒ **贴脸动了一点，近身时间没动**。
- **稀释的来源**（行为真相）：ticks +536（+34%，z=5.8）、stuck 88→241（2.7×）、cells −16%、
  shots +29% 而 kills 平 ⇒ shots/kill 5.8→7.3 **效率反降**。税教会的是"慢＋少暴露＋多开火"，
  不是"赢＋杀"。x27-c20 的 G5 总账零在 c05 复现。
- **前瞻**：y4 同配方，大概率同命运——y4 盯盘加一条失败形状：ticks 膨胀＋shots/kill 恶化而
  胜/杀不动 ⇒ 掐，不等 300。rms 全程盲（it1–5 零、之后键缺席；y5 没做 analytic）。
- 证据 `tmp/y5/eval_log.jsonl`（it0/it300 同 100 seeds）· 决策链 §94/§95。

---

## §95 y4/y5 加税腿设计冻结：x4/x5r 为师＋x27 水槽逐字，300 轮人工盯盘（2026-10-13）

- **设计**（相对 x27-obs：只换 level/起点/账本/eval/流；配方/优化器/K 全逐字）：y4＝c04＋x4-mig
  （sha `770b14b9…`），y5＝c05＋x5r-mig（sha `b1761492…`，不用 x5a：机制探针不当师傅）；
  kickstart 缰绳＋burn 等效关＋ent 0（用户令人工盯盘，人就是熔断器）；iters 300/max 48/workers 8；
  eval 本 rung 单关×100；legacy-arch（rms 结构性零预期，看 KL）。
- **§6.4 偏离**：§94 要带血的税，本腿 x27 水槽逐字（raw near28/threat80/dist 彩票/pickup 系）——
  用户令为准；冠军耐接触＋缰绳兜底；pickup 死列 phase-2 清理候选。
- **盯盘表**（无自动门；§15.4 每次 update 人读 kl/entropy/value/gnorm＋rms）：it40/100/200 对基线
  （y4: 3.56/170/76%；y5: 4.40/139/78%）；kills−15%/pass−10pp/D01 翻倍/KL>0.03×3/rms 非零 ⇒ 人工掐。
- 课程 `nn-training/curricula/y4.jsonc`＋`y5.jsonc`（校验 `tmp/y45-ev-check.py` 绿）·
  决策 DECISIONS §2026-10-13-goalnn-y45-design。**双腿并行就绪，人点**。

---

## §94 x2–x6 加冕迁移普查：在 c04 发病，y4 为第一加税级（2026-10-13）

- **做法**：x2/x3/x4/x5r/x5a/x6 六冠（schema 3 头 128，全与 a2 同族）经 init_spatial_leg --legacy-arch
  转新网（签名与 y1a 一字同：41/42 原位、仅 fc 换形、missing 空；证据 `tmp/mig-audit.py`），
  各在自家 rung 跑 eval（c02 300/c03 200/c04–06 各 50＋x5a 50，共 700 局，55s 零失败；
  driver `tmp/mig-eval/drive.ts`，行 `tmp/mig-eval/rows-*.jsonl`；c01 行复用 y1a it0 400 局）。
- **五维**（胜率/击杀率/承伤D01/贴脸/连击）：c01 100%/1.00/1.8/321/0.00 → c02 97%/0.98/63.5/260/0.20 →
  c03 95%/0.96/95.1/197/0.17 → **c04 76%/0.89/170.3/273/0.54** → c05r 78%/0.88/138.6/317/0.66 →
  c06 82%/0.90/121.4/273/0.64。转化层同步点火（c03→c04）：postHitLane 2.7→9.3、
  maxDmg120 61→135、dmgWhileLow 14.9→57.2；x1 全零对照。
- **关键形状**：贴脸量不分级（c01 321 最高却 0 伤）——病不是"贴"，是"贴→挨打→连击"的转化；
  c04+ 近身量与 c01 同级，D01 70–95 倍＋连击 3 倍＋。x5a vs x5r：胜率同（76/78），
  bursts 0.38/0.66＋postHit 4.4/5.7＋ticks 快 200——approach 塑形软化转化但没变现终点
  （与其纪元 verdict"机制成、主端点死"互验）。
- **判决**：**y4（c04）为第一加税级**；y2（c02）/y3（c03）沿 phase-1 经济（免 near/threat，
  97%/95% 不值得为它冒恐惧）。税形：**带血的税**（post-hit near/bursts/max120/while-low，
  v10/v11 现成列，零新工程），**不是**无差别贴脸税（会连 a2 式干净近身一起杀）。
  剂量开 y4 时用 c04 真实行标定（a2 ②）。caveats：c04–06 n=50（±6pp；19pp 悬崖实）；
  迁移行是 reference 非配对基线（种子/深度不同；x4 80.4→76、x6 ~60→82 量级互验无转换损伤）。
- 决策 DECISIONS §2026-10-13-goalnn-tax-start-rung。

---

## §93 y1a it5 守住＋接线盲结了：冠军满分保持，直算证明三腿零的死法各不同（2026-10-13）

- **门**（冠军线，400 局）：kills 1.0≥0.8✅/cells 19.88≥8✅/D01 3.18≤5.0✅，400/400 clears。
  漂移 watch：D01 1.82→3.18（＋75%，线内）、dmg 0.80→1.33、cells 22.4→19.9、shots 8.47→7.33、
  ticks 495→431（杀更快了）。margin 巨大，it10 再看 D01 趋势。
- **直算**（`tmp/y1a-rms-analytic.py` 绿，头注 mandate 关闭）：y1a legacy 空片 ⇒ 结构性双 0
  （日志 0≠旧码；缰绳看 KL：0.037→0.004 按住）；y1f/y1d 切片 [(128,165)] 非空，
  checkpoint 新列 policy 0.099/0.074、value 0.287/0.212——**账本 0.0 系上报链误报**，
  新列真动过。附带 lead：y1f value 0.287 ≈ x26 无绳爆炸位（0.30）＋熵反升 0.83→1.05 ⇒
  y1f 之死可能有 advantage 污染成分（单测钉的正是这条）；y1d 0.212＋熵正常下降。
  五条腿盲全清（y1/y1k 历史零用旧账，不追）。
- y1a 不动（等 it10）；y1f 已杀；y1d 续到 it60；y1h 待开。证据直算脚本＋`tmp/y1a/eval_log.jsonl`。

---

## §92 y1f/y1d it40 verdict：y1f 塌杀、y1d 续命、胡萝卜零效应、y1h 开（2026-10-13）

- **门**（it40，400 局）：y1f shots 0❌/cells 1.0❌/kills 0❌（0/400 开火，it25–40 坐穿，恐惧塌）⇒ **杀**；
  y1d shots 7.82❌（差 2.2，394/400 在开火）/cells 1.0❌/kills 0.325✅（130 clears，2001 强 66/2003 弱 2 结构同 y1k）/
  D01 0.70✅/fear 未塌。y1d 按字面挂两条，但它是四条 scratch 唯一活口＋rollout 最好
  （83 clears/win 0.395 三连涨）＋kills 踩线过＋shots 下降伴随 kills 守住（效率化，不是恐惧；
  a2 同款：22.8→3.18 发）⇒ **§6.4 偏离：续到 it60**，改判线（shots<5 或 kills<0.3 即杀）。
- **explore verdict**（§89 双分支）：位移上**零效应**——两腿 cells it5–40 全程 1.0，无分离；
  存活上 y1d 活（130）y1f 死（0）⇒ 免税已够方向对；explore 有害**无实锤**（更可信：stochastic 入坑＋
  hurt/miss 恐惧；park 在 explore 下 −1.6 vs −1.8 更舒服，可能是 y1f 没爬出来的微因）。
  结论：phase-2 explore 进 taper/drop 候选，**先等 y1h 测 hurt**（y1h 动⇒pin 是 hurt，explore 更该 drop）。
- **y1h 触发**：cells 双挂＋y1f 全挂 ⇒ 条件满足，**现在开**（人点）。
- **y1a 早报**：it1 KL 0.037 spike（预言的跨架构冲击）→ it2–4 回 0.004（缰绳按住）；rollout 0.996；
  熵 1.01 几乎没掉；eval 首检待 it5。⚠ prms it1–4 全 0——**五条腿了，analytic 直算一次没做过**，
  缰绳是否真拴着（value-new 接线）仍是盲的；y1a 是最急的一条。
- 证据 `tmp/y1{f,d}/eval_log.jsonl`＋training_log · 决策 DECISIONS §2026-10-13-goalnn-y1fd-it40-verdict。

---

## §91 y1a B线BC迁移腿设计冻结：a2.it45为师＋y1f配方（2026-10-13）

- **架构账**：师傅 schema 3（头 128：move/fire/value 全吃 hidden）vs 现行 5（头 165）⇒
  bc 直指旧文件被 schema 门**响亮拒绝**；路线＝`init_spatial_leg.py --legacy-arch` 列迁移
  （a2 头宽 ≈ v3-hu150 系，对得上；旧列原位拷＋新列重 init），产物
  `weights/y1a/a2it45-warmstart-v5.json`（**待生成**）＋warmstart_missing 审计，缺一不开。
- **设计**：配方 y1f **逐字**（变量只剩起点技能；y1a vs y1f＝技能效应；**归因死于此**）；
  kickstart_ref=true＋init 0.1（跨架构 KL 冲击，M3/x24 先例）；语义白送（师傅 ticks 227/
  dmg 0.877 在 y1f 下天然合规：stuck 够不上 deadzone、无 near 税）。
- **门**（冠军底子，以本腿 it0 基线为准，括号＝档案值）：kills≥0.8（1.0）＋cells≥8（12.5）＋
  D01≤5.0（0.877）；shots 上报只读（3.18 高效）；fear＝kills/cells 双塌；it5 analytic 照旧；
  fail⇒杀腿。it80 kills≥0.8＋pass≥80% ⇒ y2-phase2。
- 课程 `nn-training/curricula/y1a.jsonc`（配方/缰绳/前置态已校验，证据 `tmp/y1ha-ev-check.py`）·
  决策 `DECISIONS.md` §2026-10-13-goalnn-y1a-design。**转换＋开课都是人点**。

---

## §90 y1h A线调税腿设计冻结：y1f只去wHurt（2026-10-13）

- **为什么是 hurt**：y1f/y1d it20 开火没问题（shots 21.68），按住的是腿不是枪。hurt 在 turret 行
  ≈−0.06（隐身），前瞻里"动而挨打"＝110×hurtWeight/ticks 重税；wDmg 0.03 留
  （a2 证过单杯兜得住 0.877 伤）。EV 预告：走 −0.97＞坐 −1.66，margin +0.69≈y1f/y1d——
  效应全在前瞻，纸算看不见，真跑见。
- **设计**（y1f 单变量删 1 项）：其余四向逐字同（s8/流 20261024/优化器/K/门）。
  readout：y1h 动而 y1f/y1d 不动 ⇒ hurt 是按头的手；三腿都不动 ⇒ 主犯另有（miss？motor？phase-1c）。
- 门与 y1f/y1d 一字同（shots≥10＋cells≥5＋kills≥0.3，D01 watch，fear-watch，it5 analytic，fail⇒杀）。
  it80 同线 ⇒ y2-phase2。
- 课程 `nn-training/curricula/y1h.jsonc`（load＋编译＋对账绿，证据 `tmp/y1ha-ev-check.py`）·
  决策 `DECISIONS.md` §2026-10-13-goalnn-y1h-design。**开课＝人在控制台点**。

---

## §89 y1d 纯删对照腿设计冻结：与 y1f 只差 wExplore 有无（2026-10-13）

- **为什么开**：y1f 头注 EV 预告里有个诚实但不舒服的细节——历史行上 y1f（走 −1.03/坐 −1.70）
  与纯删（走 −1.23/坐 −1.90）纸面 margin 几乎逐字同（+0.67 vs +0.68），因为历史行 cells 恒 1，
  explore 在两边各 +0.2 常数。explore 的效应只能在**真位移**上兑现，纸算看不见 ⇒ 必须真跑一条。
- **设计**（y1f 逐字＋删 wExplore 一项；相对 y1＝删 near/threat）：其余三向逐字同
  （s8/流 20261024/优化器/K/门）。本腿独测"无恐惧＋无胡萝卜"下木棍 alone 行不行
  （y1 顶 −1.8 坐穿时有 near×3 在场，不干净）。
- **双分支**：y1f 赢（动＋杀）⇒ 胡萝卜必需，stick-alone 不够；本腿持平/赢 ⇒ 免税已够＋
  explore 多余（x20 反向激励坐实，phase-2 drop explore）；双 fail ⇒ 另有主犯（miss？motor？另案）。
- 课程 `nn-training/curricula/y1d.jsonc`（load＋编译＋双 diff 绿，证据 `tmp/y1d-ev-check.py`）·
  决策 `DECISIONS.md` §2026-10-13-goalnn-y1d-design。**开课＝人在控制台点**（可与 y1f 并行）。

---

## §88 y1f phase-1 先开火腿设计冻结：删贴脸/火线两税＋explore 0.2（2026-10-13）

- **背景**（y1/y1k it80 双收官双 fail）：kills 0.015/0.333（门 0.5 双挂）、stuck 1499/978
  （门 451 双挂）、pass 1.5%/33%（晋升 50% 双挂）；D01 双双 −98% 地板。y1 贪心坐穿 50 轮：
  cells 恒 1（从没离开出生格）、stuck 1499、shots~0，it50–70 只在 2001 抽搐 5–17 局；
  y1k 冻在 it5 峰 80 轮。用户令 phase-1：先跑起来开起火来，贴脸/火线税暂免，
  杀敌后再学走位闪避；参考 a2（§11 三条方法论：排序≠行为、真实语料标定、边际比走>坐）。
- **设计**（相对 y1 单变量束：删 2 加 1，优化器/K/起点/流全冻）：删 wNearSq 84（恐惧主犯；
  parked 照交 −0.93/局，罚站没躲掉）＋ wThreat 80（phase-2 加回）；加 wExplore 0.2（a2 同值；
  scratch-proxy 边际成本 ≈−0.22/格，悲观口径含死亡，0.2 贴线＋stuck −1.8 兜底）。
  EV 复算（新公式跑 y1 真实行）：走 −1.03 ＞ 坐 −1.70 ✓ margin +0.67。terminal {} 不动；
  wHurt/wMiss 留作 phase-1b 变量（下一嫌疑）。a2 位移包不采用：x1 死于位移太小，
  y1 位移充分方向错，修经济不修步长。
- **门**：it40 shots≥10＋cells≥5＋kills≥0.3（D01 只读 watch，watch 线＝it0 77.9）；
  fear-watch（shots < it0×0.8）塌即杀；**it5 前 checkpoint analytic 直算复核双 rms**
  （y 系 80 轮日志恒 0 盲跑教训，直算不活＝执行器旧码，先修码）；fail⇒杀腿。
  it80 kills≥0.5＋shots≥10＋cells≥5 ⇒ y2-phase2（加回 near+threat，explore 回落）。
- **对照**：同 s8/sha、同流 20261024（paired；先例 y1-long 同流）。y1f vs y1＝束效应，
  y1f vs y1k＝去恐惧＋explore 能否解锁位移/杀敌。
- 课程 `nn-training/curricula/y1f.jsonc`（load＋编译＋对账绿，证据 `tmp/y1f-ev-check.py`）·
  决策 `DECISIONS.md` §2026-10-13-goalnn-y1f-design。**开课＝人在控制台点**。

---

## §87 y1 it40 门 fail＋it42 熵熔断 ABORT：贪心峰冻结 400/400×8，死因探索死亡（2026-10-13）

- **门**：D01 1.3 通过；kills 0.345 < 0.5 **fail**。greedy 峰 it5–it40 八连 eval
  400/400 逐局逐字同（wver 八变）；熵 1.81→0.17；pol −0.0002/KL 0.0003（梯度死）。
- **熔断**：it42 `circuit_break`（entropy≤0.25 连 8 轮，now 0.164）→ ABORT → run_complete；
  熔断器按设计（慢引信），非漏映射。门 fail＋熔断双判决，本配置杀。
- **病因非价格**：D01 −99%＋138 clears＋开火 23→22（无恐惧）三条出罪出生税；
  simple 同峰 it30 到（400/400 逐字同，c01 贪心吸引子唯一）、熵 1.69 未塌——
  税加速发现 6×（it5 vs it30），也加速收敛（速度的代价）。policy-rms 20×（0.0025→0.05）
  接线中；value-rms plateau ~0.06 后被绳拉回。
- **后继**：entropy-rescue 另案（y1-it30 fork，峰已找到＋熵 0.27 alive 处干预）；
  simple 不动待其 it40。决策 `DECISIONS.md` §2026-10-13-goalnn-y1-it40-verdict。

---

## §86 x28 双腿 it40 双杀：nearSq 动姿态不动 D05（p=0.818）＋ wBlock×4 强 null（W08 反向 p=0.136）（2026-10-13）

- **d01 腿**（wNearSq 28→42）：主 D05 均值 77.165→76.338（−1.1%），同对中位 p=0.818 死 null，
  门线 ≤65.6 未到；次 D09 197.8→194.0（p=0.093 方向对、不显著，不反向通过）；
  护栏 kills 13.02 通过，但 panel 通关 84→73、D01 +26%（同对 p=0.042 **显著恶化**）。
  税动了姿态（D09/A05 开火距离/A06 近射占比齐朝远）、没动目标、伤了总账。
- **w08 腿**（wBlock 110→440 ×4）：主 W08 17.302→19.089（+10% 反向），同对 p=0.136 null，
  门线 ≤14.7 未到；护栏 kills 13.96 通过，但 panel 杀敌率 p=0.039 **显著恶化**；
  D05/D01/W07 全 null。×4 下的强 null = 方向死（dense 非稀疏，不加量）。
- **结论**：D05 与 nearSq 脱钩（不加量）；W08 对 wBlock 无弹性（后继 = episode 列先行，不开腿）；
  policy-rms +0.7%/+0.6% 上报（税经旧列）。D05 直球另案（hurt 叠加/E2 收尸）。
  双腿结课（40 轮止损生效，只烧一轮 panel）。决策 `DECISIONS.md` §2026-10-13-goalnn-x28-it40-verdict ·
  证据 `tmp/panel-x28-{d01,w08}-it40.jsonl` · `tmp/compare-x28-{d01,w08}-{it40,delta}.txt` ·
  `tmp/means-x28-it40.txt`。

---

## §85 x27 双腿冻结：obs-v5 感知增维四次阴性 + policy 头 100 轮没接线（2026-10-13）

- **panel**（x27-obs it100 × 160 对，同人类/seed，`gap2-panel-v11`）：通关 84/160 = 52.5%（人类 160/160；**G0 80% miss**，
  正式 800 局池外段大考免）；击杀 12.6（人 17.5）；承伤 215.6（人 111.8，2×）。
  **G5**（vs it0 同对）：通关 86→84、杀敌中位 14→14（p=0.503）、承伤 56.6→60.0（p=0.996）——100 轮总账零，
  字面 miss（无显著正）、护栏本意过（无打坏）。W07 148.8 vs 45.4（G3 本就只报数）。
- **症状行**（均值）：D03 89.5 vs 87 追平（但进场前已 143→99，威胁税功劳，tti/laneE 蹭 ≤9 点）；
  D05 77 vs 26（3×，同对 p=0.131）；D04 94.7 vs 59.5（同对 p=0.058，最接近但没过线）；
  W07 3.3×（cliff −0.911）；W08 17.3 vs 3.0（6×，cliff −0.971 全场最大）；
  W10 4×；A07 0.229 死平；D08 0.478（进场前 0.509，反向；本来就不定价）。
- **接线测量**（checkpoint 权重直算）：move 新列 0.260→0.271（+4% ≈ 旧列 +3%）、
  fire 1.087→1.104（+1.5%）——**policy 头 100 轮没碰新列**；value 0→0.073（有绳）/0→0.305（没绳）
  天翻地覆但行为零分叉（x26「advantage 污染→策略游走」链证伪一半；KL 全程 ~0.012）。
  附带：it0 value 新列精确 0.000000（drop0 实锤）；解码 = b64-f32-le。
- **归因顺序执行**（plan §5：创伤→残余→类无效）：创伤无（总账持平）→ 残余成立（D01 2×、D07 3×）
  → 类无效：corr×4（D04/W07/W10 同对全灭）+ blk×4（A07 死平）ladder 判无效（转专场，不删除）；
  tti/laneE/s39 边际≈0（C 类先验"三次阴性" + 本轮 = **四次阴性**，退场）。
- **决定**：obs-v5 系列冻结；x27 双腿结课（it300 不跑，G0 大考免，省 ~8h）；
  `policy_new_rms` 进常规遥测（与 value 并列；40 轮不动新列即杀线）；下一发子弹 D01/顶住短腿另案。
- **证据** → `tmp/panel-x27obs-{it100,it0}.jsonl` · `tmp/compare-x27obs-{it100,g5}.txt` ·
  `tmp/smart-x27obs-it100.txt` · `tmp/means-x27obs-it100.txt`（附 dist-it300 同场列）·
  课程 `nn-training/curricula/x27-{obs,noleash}.jsonc` · 决策 `DECISIONS.md` §2026-10-13-goalnn-x27-frozen

---

## §84 s4-it180 加冕（三腿拼池 +11.75pp）：新王（2026-10-10）

> 决策 `DECISIONS.md` §2026-10-10-goalnn-s4-crown · 课程文件尾 verdict
> （`x24-stack4.jsonc`）· 前置 §83（fore-it335 加冕）。

- **拼池**（416800+417200 系两段各 800 对，同种子配对，全 settled）：
  s4-it180 **0.4925** vs KR10-it150 0.3750（**+11.75pp，χ²cc 43.82**），kills ~13.7–14.2；
  同批 s2-it235 0.4825（+10.75pp）、s3-it135 0.4750（+10.00pp）——三腿全员复现，
  s4 居首。单块新段亦全胜，无 cm3 式反转。
- **比较**：fore-it335 拼池 0.4875（414000 系）vs s4-it180 拼池 0.4925（416800 系）——
  不在同一批种子上，不直接比点数；用户裁定 s4-it180 为新王（两冠只差一线，后续正面对决再议）。
- **人机对照**（gap2 160 对）：s4 通关 74/160，学会用盾一半（D12 32.5）、会停（W01 49.2），
  但撞墙/脱离/贴脸三硬骨头原地踏步（135/94/83 vs 42/46/25）。详见三腿合并大表
  `tmp/merged-gap-trio-best-v2.txt`。
- **结论**：**s4-it180 加冕现役最优**；后继基线改挂。x24 三腿单腿 verdicts 另行结算。
- 证据：`tmp/leg-best/rows.jsonl`（416800）+ `tmp/crown-4172/rows.jsonl`（417200）。

## §83 fore-it335 加冕（拼池 1600 对 +13.44pp）：新王 + stack 确认（2026-10-10）

> 决策 `DECISIONS.md` §2026-10-10-goalnn-fore-crown · 课程文件尾 verdict
> （`x24-fore.jsonc` + `x24-stack.jsonc`）· 前置 §82（KR10 对 hu150 确认战）。

- **拼池**（414000+414200 系两段各 800 对，同种子配对，全 settled）：
  fore-it335 **0.4875** vs KR10-it150 0.3531（**+13.44pp，χ²cc 58.34**），kills ~13.7–14.0；
  stack-it125 **0.4344**（**+8.12pp，p≈0.000003**），kills ~12.8–13.5；
  fore-it195 0.4331（+7.06pp，p≈0.00003，前置已报）。
  单块：it335 在 416000（+13.50pp）与 416200（+13.38pp）两段同向，无段运气。
- **结论**：**fore-it335 加冕现役最优**（胜率 + kills 双第一）；stack-it125 确认（对 bc
  fore-it195 单块 +4.25pp ns，但对 KR10 拼池显著——叠加没翻车且加了东西）。
  fore 线（threat/corner 税）是从 KR10 起唯一走通的加压线；face/move 单腿未加冕。
- 证据：`tmp/crown-416/rows.jsonl` + `tmp/crown-4162/rows.jsonl`（拼池键 stageId+seed）·
  前置 `tmp/fore-best/`（414400）+ `tmp/fore-peaks/`（414600）。

---

## §82 KR10-it150 正面对决掀翻 hu150：1600 对 −6.19pp，易主（2026-10-09）

> 决策 `DECISIONS.md` §2026-10-09-goalnn-kr10-dethrones-hu150。
> 起因：hu150 的冠军是对 q90 拿的（§79），从未和 KR10-it150 打过；
> 冻结评估中 KR10 在同一 414000 段数字更高（0.3463 vs 0.3250），遂补打正面对决。

- **对决**（ladder-c20-lives1，种子段 414000~414399，1600 对同种子配对，全 settled、dropped 0）：
  KR10-it150（`x22-kr10.it150.20261008-140718.json`，sha `a683e5da…`）**0.3738（598/1600）** vs
  hu150（`x20-adv-hurt.it150.20261004-060616.json`）0.3119（499/1600）——
  **差 −6.19pp（hu150−KR10），McNemar χ²cc 13.10，p≈0.0003**；kills 12.239 vs 11.215（+1.024）。
- hu150 今日 0.3119 与 §79 的 0.3250（800 局）同球场， KR10 侧两段（0.3463/0.4012）均在其上——
  不是段运气，是稳定领先。
- **结论**：冠军易主，**KR10-it150 为现役最优权重**；hu150 退位（§79 的加冕只对 q90 系成立）。
  x23 的起点即最强点，全程衰退未再超 it0，与此一致。
- 证据：`tmp/hu150-vs-kr10/rows.jsonl`（hu150 侧 1600）+
  `tmp/x23-best800/rows.jsonl`（KR10 侧 414000 段）+ `tmp/x23-best800b/rows.jsonl`（KR10 侧 414200 段）。
- 订正（同日）：KR10 的王位 10-08 已在 N=3200 加冕赛对 B0-it290 易主（`x22-kr10.jsonc` 尾注）；
  本场是第一次对 hu150 的正面对决，结果为确认加冕，不是新易主。标题保留作史实。

---

## §81 x23 commitment 三整形臂终判：it150 全否决，机制零动（2026-10-09）

> 决策 `DECISIONS.md` §2026-10-09-goalnn-x23cm-verdict · 四课程文件尾 verdict
> （`nn-training/curricula/x23-cm{0,1,2,3}.jsonc`）。

- **设计**：KR10-it150 同起点（sha `a683e5da…`）/ paired 20261015 / K=10 / iters 0 手工停课 +
  人工盯盘；cm0 对照（11 参数原样，兼 K10 production 续跑）vs cm1 `+wFireHold 2.0` /
  cm2 `+wStop 2.0` / cm3 `−wStuck 5.0`。终判点 it150（四臂共有最新对齐点；
  cm1 停 it151、cm2 停 it158，比较只取 ≤151；cm0/cm3 后续轮次不纳入本次判决）。
- **主读数**（it150，2000-2003 日常 400 局四臂同种子全配对；it0 四臂同 0.44/200 局）：
  cm0 0.280 / cm1 0.2975（+1.75pp，McNemar χ²cc 0.22，ns）/
  cm2 0.300（+2.0pp，0.32，ns）/ cm3 0.345（+6.5pp，3.68，p≈0.055）。
- **稳健性**（it140+145+150 pool 1200 局）：cm1 −1.75pp（0.82）/ cm2 −4.0pp（4.62，负向）/
  cm3 +2.17pp（1.20，ns）；cm2 it145 出过 −11.75pp（12.5）深坑后收回，波动形态非稳定效应。
  cm3 的 it150 +6.5pp 几乎全来自 2003 单关（0.45 vs 0.27，+18pp，n=100；另三关持平或落后）。
- **方向诊断**（it150 配对）：fireHeld cm1 0.102 vs cm0 0.105（Δ−0.27pp，反向）；
  stop cm2 0.21% vs 0.006%（Δ+0.2pp ≈ 一局 6 tick，行为学零）；
  stuck cm3 6.97% vs 7.42%（Δ−0.45pp，sd 10pp 噪声）；acc 0.935~0.938 全平，
  shots/dmg 全平。预注册风险（cm1 spray 加重、cm2 蹲坑挨打）均未现，但加分条件同样一个没满足——
  有胜率无机制，不认功。
- **训练健康**：it1–150 KL 0.008~0.018、entropy 0.48~0.72，四臂同带，无熔断无坍缩；零结果是真零。
- **判决**：三整形臂全否决，归档不续跑；cm0 对照线继续 production 续跑。
  后续要救先换操作化（stop 全臂 ~0 说明定义或剂量至少其一错）或做剂量探针，不直接加权续跑。
- 证据：`tmp/x23-cm{0,1,2,3}/eval_log.jsonl`（it150 同键 400 对 + it140~150 pool）·
  训练账本 `tmp/x23-cm*/training_log.jsonl`。

---

## §80 下一阶段三腿设计：merge-max / dist-lastmile / acc-push，从 hu150 同起跑（2026-10-04）

> 决策 `DECISIONS.md` §2026-10-04-goalnn-x20adv2-design · 课程
> `nn-training/curricula/x20-adv2-{max,dist,acc}.jsonc`（头注 = 冻结契约）。

- **对照输入**：三最优 vs 人类同 160 对：剩余 gap 为 kills/pass（能力项）、dmg 系 2–4×、
  acc 0.14–0.17、Edhit 0.55–0.73、hurtW ~3×、enclR ~2×、cornerR ~1（已追平）；无信号与禁区不动。
- **三腿**（起点 hu150 + kickstart 锚 + paired 20261006 + 预算 250（用户撤回短腿）+ 人工盯盘）：
  max（23/110/25 并存 + 胜率熔断）/ dist（wDist 0.738→1.5，f≈3%）/ acc-push（wAcc 15.3→30.0，
  f≈14%，inflow 52% 已记档）；其余全 hold；必报开局诊断（dmgFirst600 + firstKillTick，只观测）。
- yardstick：终判 kills/pass @414000 vs hu150（32.50%/11.370）+ 方向诊断（含开局两项）；
  无绝对首达线（前轮教训）。

---

## §79 三加压腿收官：峰全超 q90（hu150 全场最优），250 轮过长（2026-10-04）

> 决策 `DECISIONS.md` §2026-10-04-goalnn-x20adv-3legs-verdict · 三课程文件尾 verdict。

- **终判**（414000 800局 vs q90 29.25%/10.887）：acc80 **30.38/11.104** +
  acc150 27.50/10.408 + acc250 20.87/9.373（末段崩盘）；hu140 28.38/10.871 +
  **hu150 32.50/11.370（全场最优）** + hu250 25.50/10.592；en225 **30.88/11.248** +
  en245 28.88/10.654 + en250 23.50/10.021。
- **收敛排名**：acc（it80见顶）> hurt（it150最高）> encl（it225）；峰后全 decay，
  250 轮过长，下次短腿（~100–150）+ 414000 早停。
- **自罚**：首达线三条全 Miss（线过高 + 日常/414000 口径差）；机制方向全对，
  跨轴无 >20% 退化，encl 熔断未触发。加冕 acc80 / hu150 / en225。

---

## §78 三停腿收官：主腿/plus 成功加冕（a580/q90），h2 诊断成功归档（2026-10-03）

> 决策 `DECISIONS.md` §2026-10-03-goalnn-x20legs-verdict · 三课程文件尾 verdict。

- **主腿**（it592停）：it175（13.50%/7.619）→ **a580（28.75%/10.723）**；Edhit ~50% gap、
  encl/corner −37%/−30~45%、acc/hurtR 平；停腿时仍在爬升。**成功，加冕 a580**。
- **plus**（it167停）：it415（28.25%/10.465）→ **q90（29.25%/10.887）**；相对高起点 +1pp/+0.42，
  相对 it175 翻倍/+43%；hurt 税未成熟即停。**成功，加冕 q90**。
- **h2**（it330停）：hurtR 0.086→0.061（−29%），加压有效实锤；终点 h285（25.00%/9.963）
  低于两加冕线。**诊断成功，归档**。

---

## §77 三加压腿 same-start q90 比收敛速度（acc/hurt/encl 各 ×1.5 档）（2026-10-03）

> 决策 `DECISIONS.md` §2026-10-03-goalnn-x20adv-3legs-design · 课程
> `nn-training/curricula/x20-adv-{acc,hurt,encl}.jsonc`（头注 = 冻结契约）。

- **基线**：q90 同 160 对：acc 0.5895（gap 0.201）· Edhit 3.7044（gap 0.695）· hurtR 0.06062 ·
  enclR 0.25551 · cornerR 0.08616 · kills 11.169 ⇒ killEV=33.51。
- **三腿**（起点 q90 + kickstart 锚，预算 250 轮；其余与 plus 逐字同）：
  acc 腿 wAcc 15.3→23.0 / hurt 腿 wHurt 77.5→110（20% 上限封顶）/ encl 腿 wEncl 8.6→13.0；
  dist/corner/wShot/底包 hold。
- yardstick：首达线（acc≥0.69 / hurtR≤0.034 / enclR≤0.194，gap 对半）+ 终判 kills/pass
  @414000 vs q90（29.25%/10.887）+ 必报另两轴；被背刺用包围税近似，不加列。

---

## §76 x20-advanced-plus 开腿设计冻结（二轮定价 + 旧参数按 tick 复核）（2026-10-03）

> 决策 `DECISIONS.md` §2026-10-03-goalnn-x20adv-plus-design /
> §2026-10-03-goalnn-x20adv-plus-oldparams · 课程
> `nn-training/curricula/x20-advanced-plus.jsonc`（头注 = 冻结契约）。

- **新基线**：it415 同 160 对（414000 段；2026-10-03 由 a355 换基）：acc 0.5711（gap 0.2194）·
  Edhit 3.7384（gap 0.6611，65% 走完）· hurtR 0.06489 · enclR 0.29256 · cornerR 0.10063 ·
  kills 11.181 ⇒ killEV=33.544；起点 it415（414000 选点 28.25%/10.465）。
- **新 5 项**：wAcc=15.3（f=10%）/ wDist=0.738 HOLD / wHurt=77.5（f=15%，税 EV 15%）/
  wEncl=8.60 / wCorner=25.0（f=7.5%）；起点净 +1.44/局（4.3%）。
- **旧 7 项**：按千 tick 率重算只动 wShot 0.05→0.06（NN 多开 36% 火且命中率低，加罚少而准）；
  其余全留（hits 按 tick 逐字相等；kills/拾取 gap 全是活得短；wDmg×2 有 −2.8pp 实付代价）。
  明确拒绝：dmgFirst600 / max120 / threatTicks / 首杀奖 / 停（各有已判死的坟）。
-   终判 kills/局 + 通关率 @414000 段 800 局 vs it415；target 49152 / epochs 8 / iters 400。

---

## §75 x20-advanced 开腿设计冻结（B 底包 + 新 5 项 human-gap 定价，单腿无对照）（2026-10-02）

> 决策 `DECISIONS.md` §2026-10-02-goalnn-x20-advanced-design · 课程
> `nn-training/curricula/x20-advanced.jsonc`（头注 = 冻结契约）· 契约测试
> `nn-training/tests/biz/test_x20_advanced.py` · 校准脚本 `tmp/x20adv-calib.py`。
> 用户原话：基于最佳权重、5 项全上、大样本多 epoch 无 it 限制、只比杀敌数与过关率、不做单变量对比。

- **校准**：human 160 vs it175 160（c20 同 seed）：kills 17.494 vs 6.162、通关 160/160 vs
  15/160；Δacc +0.2062、ΔE[d|hit] +1.8794、ΔhurtRate −0.05478、ΔenclRate −0.28600、
  ΔcornerRate −0.14274；killEV=18.487（全与 plan §1.4 互验；新列豁免拌入差异按保守方向记档）。
- **形式偏离**：计数项 → 比值/速率形（x20 horizon 可变，计数形正价给苟活发钱）；命中数
  double-count（≡enemyHits）已明示并保留。
- **剂量**：f=7.5% killEV/项 ⇒ wAcc=6.72 / wDist=0.738 / wHurt=25.3 / wEncl=4.85 /
  wCorner=9.71（五项 37.5%；起点净 +0.21/局，无冲击）。
- **预算/判据**：target 49152（ragged=0）、epochs 8、iters 400/max_hours 48（机械上限）；
  终判 kills/局 + 通关率 @日常终点 + 414000 段 800 局 vs it175；熔断只留 kl≥0.075×3 轮记录；
  MDE/Q/paired burn 不适用（单腿）。
- 起点 it175（kickstart_ref=false，opt fresh）；level ladder-c20-lives1；dense-only terminal {}。

---

## §74 E1 段A收官（机制无效）+ E2/E3a 开腿设计冻结（f=7.5%/15%、MDE 实测、段B/C）（2026-10-02）

> 决策 `DECISIONS.md` §2026-10-02-goalnn-e2-e3a-design · 课程
> `nn-training/curricula/h4-{hurt,encl}-{c0,f75,f150}.jsonc`（头注 = 冻结契约）· 契约测试
> `nn-training/tests/biz/test_h4_{hurt,encl}_courses.py` · 锚脚本 `tmp/aim-e2e3a-anchor.py` ·
> E1 段A证据 `tmp/e1-frozen/segA-it{30,35,40}.jsonl(.run/)` + 判决脚本 `tmp/aim-segA-judge.py` /
> `tmp/aim-segA-guard.py`。**口径纪律**：剂量/MDE 数字全部由校准语料实测复算（E1 同法），不许拍脑袋。

### ① E1 收官输入（本节设计的依据；段A 864001、三臂同 seed 配对、900 局/臂）

- pooled dE[d|hit]：k10−c0 = **−0.037（反号）**、k25−c0 = **+0.029（< kill 线 0.039）** ⇒ **机制无效**
  （且不得改记剂量结论）；Q = 0.25 / 4.14 ≤ 5.99 ⇒ pooled 报告成立；pooled 主分不劣
  （dWin +0.002/+0.008）；开火量两臂 it40 反降 3–4% ⇒ 无刷量污染。
- 记档不进判决：it40 k25 单点 +0.114（未过单点 MDE≈0.137、6 比较未校正、同点主分 dWin−0.043/
  dScore−0.032 破 −3pp 线）⇒ 噪声点，不得挑点；k25 `kickstart_burn` streak 1（it31）→ it36
  反弹清零（c0 滞后期错位比较，不作数），从未 ABORT。
- E1 开腿记录本身（2026-10-02 三臂开课）见 `DECISIONS.md` §2026-10-02-goalnn-e1-aim-open；
  本节此前在 `docs/nn.progress.md` §3.5 索引中占位（§74）——现以本节兑现（含收官 + 新腿设计）。

### ② 剂量锚（b0it30/35/40 pooled n=600，同源 `tmp/aim-calib/...run/eval_log.jsonl`）

| 量 | 实测 | 用途 |
|---|---|---|
| E[hurtWeight/局] | 39.4767 | E2 rate |
| E[enclWeightTicks/(ticks+1)] | 0.209396 | E3a rate |
| E[kills/局] / killEV | 3.6033 / 10.810 | 两腿共用（与 E1 同数复现，交叉验证） |
| E[d\|hit] / shotsRate / dmg/局 | 2.9284 / 0.015238 / 99.07 | 复现 E1 锚（2.9284/28.473/10.810），锚链未漂 |

- E2：wHurt = f·killEV/rate ⇒ **0.0205（f=7.5%，税 EV 0.809）/ 0.0411（f=15%，税 EV 1.622）**；
  wDmg 税 EV 2.972/局作量级对照（不淹没）；前置门 r_within=0.796（pooled 复核 0.798）⇒ **叠加**。
- E3a：wEncl = f·killEV/rate ⇒ **3.87（f=7.5%，税 EV 0.810）/ 7.74（f=15%，税 EV 1.621）**
  （数值 > wKill 是速率口径所致，可比量是税 EV）；复测门已过（§5.5），E3b 不自动放行。

### ③ MDE（b0it30-vs-b0it35 同 seed 200 配对 sd，MDE80_900 = 2.8016×sd/30，E1 同法）

| 主读数 | 配对 sd | MDE80_900 | kill 线 |
|---|---|---|---|
| hurtWeight/局（E2） | 62.54 | **5.84/局（~13% rel）** | **2.92/局** |
| enclWeightTicks/(ticks+1)（E3a） | 0.22923 | **0.0214（~10% rel）** | **0.0107** |
| shotsRate（方法复核） | 0.00339 | 0.00032（2.03% rel，与 E1 的 0.0003/2.0% 互验） | — |

- 低于 kill 线 ⇒ 判无效，不得记剂量结论（E1 同纪律）。
- 负价腿无刷量线（备忘）：负价激励是少暴露而非多开火，无刷量方向；退化由 stop/hold/kills 守卫捕。

### ④ 腿表（开课顺序：E2 先、E3a 后；人在控制台点；每波自带对照臂）

| 波 | 三臂 | 判据段 | seed | peer / 配对 seed |
|---|---|---|---|---|
| E2 | h4-hurt-c0 / f75 / f150 | 段B 865001–865300 @it30/35/40×300 局 | 20261003 | h4-hurt-c0（rl-config 显式） |
| E3a | h4-encl-c0 / f75 / f150 | 段C 866001–866300 @it30/35/40×300 局 | 20261004 | h4-encl-c0（rl-config 显式） |

- 段B/C 与日常段/校准段/Wave 段/E1 段A 均不相交（§15.1）；起点 h4-stop.it60、预算 40 轮/workers 8、
  ppo/schedule 与 E1 逐字同；新 out/traj（§15.5）。
- E4 依赖 E1–E3 最优子集（E1 为空，不产生输入）；E3b 待用户定夺（加对照/加局数）后另起。

---

## §73 伤害「时间形态」E0 判红 ⇒ **本族退场**（低血段承伤 87% 发生在「跨线那一击」；K 表三形状全不过）（2026-09-30）

> 立项预注册 = `plan/damage-time-form.plan.md`（§5.1 读数 / §5.2 判决 / §5.3 偏差）· 决策
> `DECISIONS.md` §2026-09-30-goalnn-damage-form-retired · 探针 `tmp/dmgform-e0.ts`（不入库）·
> 留档 `tmp/dmgform-e0-{bc-c04,bc-c20}.jsonl` + `tmp/dmgform-e0-report.txt` · 工具
> `nn-training/tools/lever_scan.py` §⑧（选型来源）。**全 reported 级**（探索性，不进 DoD/门/阈值）。

### ① 探针保真（先看这个，否则下面的数不算数）

与**权威账本** `tmp/e1b-it0-h4stop-c04.jsonl.run/eval_log.jsonl`（同 bc / 同 rung / 同 seed
860001–860200）**逐 seed 全等**：pass **86.0%** · dmg/局 **89.17** · ticks **1405.0**；
per-seed 的 damage / ticks / outcome **200/200 相等**。

### ② 税基底盘（bc = `h4-stop.it60.best` @ `ladder-c04`，n=200）

| 量 | 值 |
|---|---|
| pass / ticks | 86.0% / 1405 |
| dmg/局（中位） | **89.2**（72） |
| **lowDmg/局（中位）** | **19.8（0）** |
| bursts/局 · max120/局 | **0.315** · **78.8** |
| 每千 alive tick：dmg / lowDmg | 63.47 / 14.07 |
| 零伤局 / 有 lowDmg 的局 / 低血段扣血事件 | 82/200=41% · 41/200=20.5% · **46 起 = 0.23/局** |
| 清关 vs 阵亡（每局） | dmg 75.0 vs 176.2 · lowDmg 16.9 vs 37.4 · max120 66.3 vs 155.7 · bursts 0.250 vs 0.714 |

### ③ K 表（预注册口径）：三形状全不过

| 判据 | 线 | 实测（c04） | 判 |
|---|---|---|---|
| **K1 信息独有**（控制总量后仍可分） | ≥3/5 档 | `lowDmg` **0/2**（重档**反向**：清关 100.2 > 阵亡 87.3）· `bursts` **0/2** · `max120` **1/2**（0<dmg≤148 档：阵亡 146.5 vs 清关 107.7，**z=3.95**） | **全不过** |
| **K2 可避免**（π_new） | ≥0.5 | **0.101**（事件口径 0.111）；**71.0%** 来自「进入低血态**之前**已飞出的弹」 | **不过** |
| **K3 梯度空间** | S1/S2 `E≥2 ∧ w≤0.1`；S3 `E≥0.5 ∧ w≤3` | S1 `E=19.8`⇒w=0.0202 ✓ · S2 `E=78.8`⇒w=0.00507 ✓ · S3 `E=0.315` ⇒ **稀疏** | S3 不过 |
| **K4 可脱身拍** | ≥10% | **93.9%** | 过 |
| 相关 ρ | — | **`dmg~max120` 0.948**（S2 ≈ 总量别名）· lowDmg~max120 0.556 · max120~bursts 0.645 | — |

**K2′（记录偏差口径）**：低血段扣血事件 **87% 发生在低血段第 0 拍**——受伤前决策步 **中位 0**
（均值 0.70）；受伤前有「不在 lane」安全拍的事件 **6.5%**；受伤那一刻仍在 lane 内 **97.8%**。
**c20 对照**（n=100，同权重）：lowDmg/局 116.6（share 0.487）· bursts 0.840 · π_new 0.118 · **81% 首拍**。

### ④ 机制（结构性）：为什么不是「剂量不够」

1. `maxHp 263` × 阀值 0.4 ⇒ `hp<105`：阀值以下最多还能计 ~105 点**非致死**承伤
   ⇒ 该列的**天花板 = 剩余 hp**，不是暴露时长；
2. **最危险的那一笔不在口径里**：`player_damage` 只推非致死命中（致命一击走 `player_hit`；
   同 wDmg 条目与 §70 ⑥）；
3. 实测 1+2：87%（c20 81%）的低血段承伤就发生在**把你打到 0.4 以下的那一击**
   ⇒ 该列量的是「**跨线**」而不是「跨线之后继续挨打」，行动窗口中位 0 决策步；
4. ⇒ 「临近致死价」语义上退化为「**总量税的尾部加权**」，而总量税买的是**保守**
   （wDmg ×2 −2.8pp / h5a 机制 −34.3% 但 pass +2.0pp / h5b −6.0pp，三笔实付）。

### ⑤ 判决与重开条件

- **判**：S1 死于 K1+K2/K2′；S2 死于 K1（1/2 档）且 ρ=0.948（同族）；S3 死于 K3 稀疏
  ⇒ **本族退场**（不做第四次；前四笔 = `wDmg` 常驻 / h5a 开局窗 / h5b 零伤 / `dangerTicks` 同族）。
- **重开硬门槛**（两条任一，不必全）：① 观测口径能带上**致死一击**（观测层改动 = 新 metrics 纪元 +
  新 DECISIONS）；② 出现「**可行动的低血窗口**」证据（低血段平均决策步 ≥3 且 π_new ≥0.5）。
  本轮实测中位 0 / π_new 0.10 ⇒ 差得很远。
- 附带事实（留档）：rung 桥 lowDmg 每千 tick c04 14.07 / c20 65.01 = **0.216×**（总承伤 0.493×）；
  人类（§71 ③ 折算 6.93）⇒ 缺口闭合 **89.3%** ⇒ Wave 1/2 的「R/2 绿线 = 44.7%」**不可达**
  （以后新价若在本仓定绿线，应直接用固定 16% 档）。

---

## §72 metrics v10 落地：差距四族 15 列（idx54–68）；**只加观测、零公式、零训练腿**（2026-09-30）

- **交付**：`METRICS_VERSION 9→10`、行宽 `54→69`。新列（列序即契约，只能加尾）：
  `stopTicks`(54) · `fireHeldTicks`(55) · `idleTicks`(56) · `enemyDist`(57, 哨兵 −1) ·
  `nearEnemy4Ticks`(58) · `damageBursts`(59) · `maxDamage120`(60) · `damageWhileLow`(61) ·
  `encl1Ticks`/`encl2Ticks`/`encl3pTicks`(62–64, 互斥分档) ·
  `enclExempt{1,2,3p}Ticks`(65–67, 冰/盾豁免**加法列**，raw 永不重定义) · `enclMax`(68, 峰值)。
  **公式一个字没动**（无新价格）——列先行、价后议（plan §0）。
- **为什么是这四族**：§71 的显著差距里有四族在 v9 **没有列可测**（停/静止/按住开火 = 输入级 ·
  敌距/近敌 · 伤害时间形态 · 被包围率），本刀把它们从「探针看得到」搬进「账本看得到」。
  判据逐条摘除的项（命中率/承伤率/危险 lane/低血/拾取/换格率）本来就能由 v8/v9 列推，**不重复建列**。
- **被包围率口径（§71 ②b 实测定案，勿改）**：`alignedEnemyCount` = 与玩家中心**垂直偏移 < 19px**
  （`TANK/2 + BULLET/2`，即「这一发打得中我」的物理值）∧ **沿源自己的轴无阻弹地形** ∧ 已激活 ∧ 活着的
  **敌车**数；**不带朝向、不带半径上限**。⚠ 换 12px 旧带读数**腰斩且翻符号**、naive「中心格同行列」
  直接归零（§71 ②b 带宽敏感性三档实测）⇒ 19px 是必须的，遮挡判不判几乎无差。
- **豁免必须成对建列**：人类侧被包围 tick 里冰/盾占 **26%**（中位 0.270）vs NN **13%**（中位 0.019）
  ⇒ 只记 raw 的话，任何「包围暴露」定价都会把人类算高。观测只记事实（加法列），折扣权在公式侧。
- **量纲（Φ 警告，逐字照抄 v8/v9）**：54/55/56/58/62–67 是**累计 tick 计数器** ⇒ Φ 逐行差分
  ⇒ 直接入公式 = 每 tick 罚款且 Φ 无界（须封顶或改深度型势）；59/60/68 单调不减；57 带 −1 哨兵，
  公式侧必须 `where` 归零。
- **爆炸半径（预期内的纪元机制）**：本刀改 `src/nn/**` + `tools/sim/**` ⇒ 全在
  `tools/agent/codehash-files.txt` 集内 ⇒ codeHash 变 ⇒ `engine_epoch` 变 ⇒ 节点全判 stale 并重启。
  **`corpus_fp` 不含 metrics 列**（`config.py` 的 payload 只含 obs schema/课程/reward）⇒ 同血缘、D14 不拒收；
  要拿新列开训练腿时按新实验处理（新 `--out`/`--traj`，§15.5）。
- **证据（实测，不是承诺）**：reward golden **逐位 0 差异**（64 case）· 旧 54 列 1944 行
  **逐位 0 差异** · `v7_phi_ts_oracle` 256 行 `max|Δ| = 0` · 唯一变化 = 宽度 54→69 + 版本 9→10 ——
  四者合起来即「只加观测、公式未动」的双证。`freeze:check` **绿**（`c2c25cdb…` 未变 ⇒ metrics
  不进 `tickHash`）· `bun run check` **2267 pass / 0 fail** · nn py 门禁 **3407 passed** · `build` ✓。
- **本刀不开任何训练腿**（AGENTS §0.2 / §15.5）：交付 = 门禁绿。**下一步（未立项）**：§70 排序①
  「伤害时间形态」——立项时必须先与已死三笔（`wDmg` 常驻 / h5a 开局窗 / h5b 零伤清关奖）说清
  **形态差异**；新列 `damageBursts`/`maxDamage120`/`damageWhileLow` 已为其备好（临近致死/连击/低血期）。
- 全文（规格 15 列 / lockstep 七处＋⑧ / 对账 / 偏差 / 门禁读数）→ `plan/metrics-v10-gap-columns.plan.md`；
  规则 → `DECISIONS.md` §2026-09-30-goalnn-metrics-v10；工程侧清单 → `docs/nn/engineering.md` §57。

---

## §71 人类 vs NN 差距面板（62 对同关同 seed）：暴露管理 / 射术 / 输入形态 / 被包围率四项全程分不开；⚠ 人类语料 62/62 全是通关局（2026-09-30）

> 探针 `tmp/gap-panel.ts`（双端**同一份特征代码** resim：人类 `parseReplayFile`+`ReplayInput`，NN `NNInput`）·
> 统计 `tmp/gap-compare.ts`（Cliff's δ + Mann-Whitney U + 时间窗矩阵 + bootstrap CI）·
> 停轴保真检查 `tmp/gap-check-stop.ts`（frames≡ticks、最长停落在局中）·
> 留档 `tmp/gap-compare.txt` / `tmp/gap-panel-{human,nn}.jsonl` / `tmp/gap-panel-pairs.json`。
> 人类 = `tmp/probe-replays/{w1,w2,w3}` 62 局（session `x20-opening`，resim 与 metadata kills/ticks 逐局一致 mism=0）·
> NN = `nn-training/weights/x20-steady/x20-steady.it175.20260920-215502.json`（§47/§56 对照物）·
> 62 对 = 人类局的 stage/seed（ladder-c20-lives1，1 命 hard，max_ticks 12900）。
> **口径纪律**：探索性读数，不进 DoD；**人类侧 62/62 通关、NN 侧 6/62** ⇒ 全局口径被结局混淆，判据只看时间窗（双方都存活）。

### ① 语料构成（先看这个，否则读数会读反）

- 人类 62 局**全部通关**（`verdicts.jsonl` 只留 best 局：`deathTick:null`；`attempts` 有 2 的记录 ⇒ 人类**输过**但输局录像未留档）；NN 62 局 6 通关 / 56 阵亡。
- ⇒ 「人类 vs NN 全局表」≈「赢家 vs 输家」，**不能**当风格差距；只有窗口对照（w0[0,600) 双 62/62、w1[600,1800) 人 62 / NN 46）是干净的。
- 停「不是尾填充」已单独验证：`frames.length ≡ totalTicks`（tick 级 1:1），最长停（147–342 tick）落在局中而非末尾。

### ② 窗口配对下的显著差距（cliff = 人 vs NN；4 窗同号 ⇒ 不是后期崩盘造的）

| 特征（每千 alive tick） | w0 人→NN | w1 人→NN | w2 | w3 | cliff w0/w1 |
|---|---|---|---|---|---|
| 停（无移动输入） | **326 → 7.9** | **206 → 6.3** | 242→8.2 | 239→34 | **1.00 / 1.00** |
| 静止（实际没动） | 339 → 136 | 214 → 10.2 | 251→14 | 244→41 | 0.98 / 1.00 |
| ≤4 格近敌 | 153 → 449 | 306 → 705 | 268→690 | 242→580 | −0.84 / −0.94 |
| 平均敌距（格） | 7.74 → 6.46 | 5.72 → 4.09 | 6.17→4.13 | 7.49→5.30 | 0.71 / 0.74 |
| 危险 lane | 32 → 128 | 58 → 261 | 105→186 | 99→385 | −0.69 / −0.74 |
| 承伤 | 27.6 → 236 | 33.1 → 143 | 23.9→116 | 14→195 | −0.65 / −0.40 |
| 命中/开火 | 0.775 → 0.603 | 0.778 → 0.576 | 0.797→0.549 | 0.835→0.692 | +0.54 / +0.66 |
| 开火次数 | 9.3 → 13.9 | 13.1 → 17.0 | 12.9→18.4 | 12.4→26.8 | −0.92 / −0.91 |
| 按住开火 | 190 → 139 | 278 → 172 | 354→186 | 377→178 | +0.37 / +0.62 |
| 低血 | 1.4 → 37.9 | 64 → 401 | 173→548 | 308→667 | −0.35 / −0.60 |
| 换格 | 49.8 → 55.9 | 55.1 → 55.0 | 53.0→54.9 | 54.2→51.1 | −0.54 / −0.03 |
| 击杀 | 1.9 → 2.6 | 3.6 → 3.1（n.s.） | 3.7→3.5 | 4.1→6.1 | −0.38 / +0.12 |

**读法**：差距**不在**「动得少」（换格率中段持平）也不在「杀得慢」（中段击杀率持平、p=0.26），而在
**暴露管理**（敌距 / 危险 lane / 承伤）＋**射术**（命中率 0.78 vs 0.58，同时 NN 多喷 30–100% 子弹）＋**输入形态**（停）。
典型画面对照：人类**停着打**（开局 33% tick 无输入、19% tick 按住开火、开局中位承伤 0）vs NN **贴脸边跑边喷**（开局 45% tick 有敌在 4 格内、承伤 236/千 tick）。

### ②b 被包围率（与敌人同行/同列；19px 带 + 线无遮挡）

谓词：敌车（存活、已激活）中心与玩家中心的**垂直方向偏移 < 19px**（坦克半宽 16 + 子弹半高 3，
与 `THREAT_ALIGN_BAND_PX` 同源）且二者之间无阻弹地形；按同时包围的敌车数分档。
「冰/盾豁免」按 v9 加法列纪律（`threatLaneExempt`）**另记**，raw 永不重定义。

| 每千 alive tick | 人 | NN | cliff | p |
|---|---|---|---|---|
| 被包围(≥1) · 窗口 w0 | 342 | 434 | −0.50 | <.001 |
| 被包围(≥1) · 窗口 w1 | 538 | 672 | −0.565 | <.001 |
| 包围 加权(1/2/3) · w0 | 396 | 587 | −0.566 | <.001 |
| 包围 加权(1/2/3) · w1 | 678 | 1023 | −0.663 | <.001 |
| ≥3 敌同时同行列 · w1 | 13.4 | 66.1 | −0.519 | <.001 |
| 包围且被瞄（炮口朝玩家） · w1 | 269 | 401 | −0.467 | <.001 |
| **全局** 被包围(≥1) | 513 | 531 | −0.173 | 0.097 n.s. |
| **全局** 包围中≥2 敌占比 | 0.246 | 0.345 | −0.523 | <.001 |
| **全局** 包围≥3 敌 | 12.5 | 34.5 | −0.338 | 0.001 |
| **全局** 包围=1 敌 | 384 | 346 | +0.212 | 0.042 |
| **全局** 冰盾豁免后 加权(1/2/3) | 453 | 636 | −0.494 | <.001 |
| **全局** 包围 tick 中冰/盾占比 | 0.263（中位 0.270） | 0.130（中位 **0.019**） | +0.366 | <.001 |

**三条读法**：
1. **不加权测不出差距**：全局 ≥1 敌口径 cliff −0.17（n.s.）；差距全在**多敌**分档
   （≥2 敌占比 −0.52、≥3 敌 −0.34，而 1 敌时人类反而略多 +0.21）— 「按敌数加权」不是修辞，是把这个指标从
   n.s. 变成显著的必要条件。
2. **带宽口径决定结论方向**（全局 ≥1 敌，仅换口径）：19px 带 513 vs 531 → 旧 12px 带 **268 vs 251（腰斩且翻符号）** →
   naive 中心格同行列 **200 vs 200（cliff 0.05，完全测不出）**；判不判遮挡几乎不影响（514 vs 531，c20 阶梯关掩体少）。
3. **冰/盾豁免在人类侧是主要成分**：人类被包围 tick 里有 **26%** 是冻/盾在身（NN 13%，中位 0.019）⇒ 不扣豁免会把人类暴露
   系统高估（豁免后加权差 −0.494，未扣时 −0.298 的「全局加权」反而更小 —— 两侧成分不同所致，入公式必须按族成对建列）。

### ③ 伤害时间形态（为「要不要扩列」准备的对账）

| 全局口径 | 人 | NN | 备注 |
|---|---|---|---|
| 连击（≤120t 相邻扣血） | 0.08 | 0.69 | 全局表，含结局混淆 |
| 短窗爆量 max120t | 88 | 167 | 同上 |
| 低血期承伤占比 | 0.251 | 0.473 | 同上 |
| 开局 600t 承伤 | 16.6（中位 **0**） | 120（中位 128） | 窗口干净 |
| 扣血次数 / 最长停 | 1.35 / 164t | 2.56 / 14t | |

**通关局对照**（人 62 vs NN 通关 6，n 极小、只作方向）：NN **通关**局仍 爆量 160 vs 88 · 连击 0.83 vs 0.08 ·
开局 600t 承伤 115 vs 16.6 · 命中率 0.563 vs 0.795 · 停 7.4 vs 245 ⇒ 伤害「成簇」不是纯阵亡定义性后果。
**NN 内部**（通关 6 vs 阵亡 56）：通关局偏「多喷（+16%）/ 多拾取（5.8 vs 1.5）/ 多跑（163 vs 69 格）」，
即 NN 的赢法与人类的赢法**不同路**（人类赢在少挨打，NN 赢在多打多捡）。

### ④ 与 metrics v9 列的对账（哪些差距今天就能测）

- **v9 已可测**：命中率 = `playerHits`(3)/`playerShots`(5) · 承伤率 = `playerDamageTaken`(4)/`ticks` · 危险 lane = `threatTicks`(43)/`onLaneTicks`(50) ·
  低血 = `dangerTicks`(42)/`playerHpRatio`(41) · 拾取 = `powerUpsCollected`(7) · 换格率 ≈ `cellsVisited`(18)/`ticks`（近似）。
- **v9 无列、要新列才可测**：**停/静止**（输入级；`stuckTicks`(9) 是「中心格不变∧未命中」另一谓词）·
  **敌距/近敌**（`pickupDist`(40) 同类先例，架构上在族）· **爆量/连击**（伤害时间形态；现只有总量(4) 与 `dmgFirst600`(44)）·
  **按住开火率**（`onLaneHoldFireTicks`(53) 只在线∧静止∧开火，无全局 raw）。

### ⑤ 三点纪律提醒

1. **差距大小 ≠ 可购性**：停的 cliff = 1.00 只是把「人类这侧确实有停」钉死（与 h5-stop 记录的 244/1000 交叉一致）；
   该轴在 H 系列已实付退场（§47/§52–§56）——本面板不构成翻案。
2. 伤害「时间形态」的窗口读数与「通关局对照」**同向**，但 n=6，只够作 §70 排序① 的辅助证据，不足以立项。
3. **人类输局语料不存在** ⇒ 「人类赢家风格 vs 人类输家风格」不可比；「人类风格 = 获胜原因」缺对照。
   任何后续在此语料上做因果读法的结论都要带这条。

---

## §70 塑形杠杆扫描：现役 lane 税只压 0.251% 的 tick；危险/卡死/固定开局窗/**停轴**退场；唯一新价候选 = 伤害形态（先补列）（2026-09-30）

> 上游 §69（Wave 2 剂量轴到顶）· §67/§65（Wave 1）· §64（metrics v9 列）· **H 系列/BC 系列结算**
> （§44/§47/§52–§56 与 `nn-training/curricula/h{1..5}-stop.jsonc` 尾节）· 工具
> `nn-training/tools/lever_scan.py`（九节；`tmp/lever-scan.txt` 留档）· 测试 `nn-training/tests/tools/test_lever_scan.py`
> （12 例，只守池化口径/共用算术/常量；端到端读数**不再钉在测试里**——2026-10-09，见 `plan/nn-training-test-debt-cleanup.plan.md` §2-T1）· 语料 = 判据段 2700 局（seed 862001–862300）+ Wave 2 日常段 + c05 `h5a/h5b` 日常段。
> **口径纪律**：本节全部为**探索性读数**（不进 DoD / 门 / 阈值）；任何新价仍须按 §15.5 另立项、另预注册。

### ① 税基尺寸表：现役 lane 税只压 0.251% 的 tick

| 可定价量（b1 尾 3 点） | 占 ticks（pooled） | 占 lane | 每局均值 | 现役公式 |
|---|---|---|---|---|
| `onLaneTicks` | 4.610% | 100% | 65.91 | 否（A2 曾试，判无效） |
| `onLaneMoveTicks` | **0.251%** | 5.45% | 3.59 | **是**（Wave 1/2 的 wLane） |
| `onLaneHoldFireTicks` | 0.773% | 16.77% | 11.05 | 否（A1/A2 只做反证门） |
| `onLaneExemptTicks` | 0.537% | 11.65% | 7.68 | 否（豁免子集） |
| `dangerTicks` | 7.003% | — | 100.12 | 否（c20 同族已判负） |
| `dmgFirst600` | 2.911% | — | 41.63 | 否（c05 h5a 已试） |
| `playerDamageTaken` | 6.444% | — | 92.13 | **是**（wDmg 0.03） |
| `stuckTicks` | 12.948% | — | 185.13 | 否 |

**读法**：lane 税压在最窄子集上；lane 全家只有 4.6% 的 tick ⇒ §69 的「剂量到顶」是**结构**，不是调参失败。

### ② 剂量扫描：两档把钱花在哪了（b1/b2 尾 3 点，Δ vs b0）

- b1：`playerDamageTaken` −9.5% · `dangerTicks` −19.1% · `dmgFirst600` −14.2% · lane −4.4% · `stuckTicks` +9.1%。
- b2：lane **+10.2%**（反升）· 承伤 +9.1% · holdFire +10.8% · shots +5.6%。
- 两档共同的**最醒目付账**：`onLaneExemptTicks` **+131.3% / +110.0%**（在线∧冻/盾翻倍）。
  ⚠ 账本无「冻/盾时长」列 ⇒「更多冻/盾」与「更会选择豁免窗上线」**不可分辨**（重开 lane 轴前先补列）。

### ③ 结局解剖：什么在区分胜负（b1 清关 vs 阵亡，逐 tick 归一）

| 量 | 清关 | 阵亡 | d |
|---|---|---|---|
| 承伤/tick | 4.90% | 25.99% | **−3.12** |
| 在线∧移动率 | 0.216% | 0.792% | −1.97 |
| 开局承伤/tick | 2.09% | 15.28% | −1.73 |
| lane 率 | 3.88% | 14.40% | −1.65 |
| 危险 tick 率 | 6.60% | 8.14% | **−0.09** |
| 卡死率 | 12.19% | 8.27% | +0.42 |
| kills | 4.00 | 1.72 | 6.43* |
| ticks | 1572 | 793 | 1.96 |

- *kills 与胜负**定义性重合**（clear = 全歼口径）⇒ 只当一致性检查，不当瓶颈证据。
- **危险 tick 几乎不区分**（d=−0.09）⇒「危险暴露」不是胜负瓶颈（与 c20 家族判负一致）；卡死反向
  （清关更高）⇒ 卡死税不是胜负杠杆。**承伤/tick 是最大区分量**。

### ④ 相位解剖：固定开局窗不是热点（pooled，含短局）

| 分层 | 开局密度 | 窗后密度 | 开局/窗后 | 占时长 | 占伤害 |
|---|---|---|---|---|---|
| 清关 | 0.0485 | 0.0421 | 1.15 | 38.1% | 41.5% |
| 阵亡 | 0.1673 | 0.4527 | 0.37 | 74.0% | 51.3% |
| 全体 | 0.0698 | 0.0606 | 1.15 | 41.7% | 45.2% |

- 全体/清关 ≈1.15（接近摊平）；阵亡组 0.37 是**「阵亡」的定义性后果**（伤害堆在死前），不是可定价窗口。
- 口径说明：逐局均值会因**短局截尾**把阵亡组窗后密度虚高（旧稿 0.63 vs 0.11，方向都能读反）⇒ 本节全部 pooled
  （Σ伤害/Σtick），由 `tools/lever_scan.py` 的 `phase_densities` 实现（本节的 1.15 / 0.37 是它的输出留档，
  端到端不再由测试钉住——测试只守池化口径 **本身**）。

### ⑤ 同款杠杆实测：买行为 ≠ 买胜负（c05 腿）

| 腿 | 公式 | pass | dmg/局 | dmgFirst600/局 |
|---|---|---|---|---|
| `h5a-earlydmg` | `- wEarlyDmg*dmgFirst600` | 0.6450→0.6650（+2.0pp） | −2.4% | 72.9→47.9（**−34.3%**） |
| `h5b-clean` | `wClean*where(clear && dmg==0)` | 0.6450→0.5850（−6.0pp） | +1.9% | 72.9→65.3（−10.5%） |

⇒ 开局窗定价把机制买掉 1/3，胜负没动——与 ④ 互证。

### ⑥ 致死余量：伤害类价的口径问题

- b1：阵亡局承伤**下界 144**，清关局**上界 316**（hp 率均 0.741）⇒ 承伤总量**不单调**决定胜负。
- 口径核实（读源）：`playerDamageTaken` = `player_damage` **非致死真实扣血**累计（致死一击/星盾期不推）；
  `repair` 回血不回滚累计（默认 normal 掉落池、回复 100）⇒ 总量是「挨过多少」，不是「离死多近」。
- ⇒ 伤害类价若要改胜负，口径应落**速率/临近致死**，不应再往「总量」加码。

### ⑦ 行动分布：NN 几乎不选 STOP —— 但「停」轴**已实付退场**（H 系列）

- NN 决策 STOP 占比：b0/b1/b2 = **0.02% / 0.03% / 0.04%**（阵亡局 0.13%）；物理 idle 5.2–5.7%。
- 引用（**不是本工具产出**）：人类开局段 STOP 率 **54.5%**（h5a/h5b 头注）；x20 全窗口 `stopPickRate`
  **24.4%**（`plan/new-era-stop.plan.md` §5.0，Phase -1 62 局实测）。
- ⚠ **本节初稿曾把「停」读作「表示层缺词、待开工」——错（用户指出）。new-era-stop 已执行完毕**：
  h1–h5-stop 五条腿 + `h4b-noexplore`/`h5e-events` + BC 翻案/Opening-BC 全跑过
  （结算见各 `nn-training/curricula/h{1..5}-stop.jsonc` 尾节与 §44/§47/§52–§56）：h1/h2 过门但
  stopPickRate **全程盲区**（执行器 stale，机制未验证）；h3 门边未过（停率痕量 <10/千tick）；
  h4/h5 **判负**（h4 stop 4.8%→~0「v4 价格下理性弃子」；h5 0.0–0.2/千tick vs 人类 244）；
  h5e 判事件无边际；BC 翻案干净死刑（§47）；Opening-BC E2 洗成常量停（§56）。§53 已判
  「停是唯一的桥」不成立（横移/拉扯/后撤也能满足；靶子改「开局生存＋残局转化」）。
- ⇒ 本行只作**记录**（不是方向）：NN 不选 STOP 是**价格/吸引子**问题，不是缺词问题——词已经补过
  （B 案 0=stop，`97bffe7a`），行为仍不出现。`stopRuns` 覆盖 ≈0.03/局，测量口径仍是欠账。

### ⑧ 方向排序（本节产出；§69 的「几何/相位轴另开」至此选型完成）

1. **停（STOP/等）：退场（已实付，不再重启）**—— H 系列五腿 + h4b/h5e + BC/Opening-BC 全链阴性；
   表示层已修、行为不出现（⑦）。要再碰停，先有新证据（当前没有）。
2. **唯一新价候选**：伤害的**时间形态**（连击 / 短窗爆量 / 临近致死状态）。证据 = ③ 承伤速率 d=−3.12、
   ④ 阵亡堆死前、⑥ 总量非单调。**先补列再定价**（现账本只有总量与首窗两个口径）；剂量另标定
   （`rewards.codex.md` 已记 c6 同剂量保守化前科）。⚠ 家族前科：伤害类已死三笔（`wDmg` 常驻、
   h5a 开局窗、h5b 零伤）⇒ 立项时必须说清本候选与它们的形态差异（价「挨打的集中度」，不是窗/总量/零伤）。
3. **退场（别再花钱）**：lane 剂量第三档（§69）· 危险暴露税（③ d=−0.09 + c20 判负）· 卡死税（③ 反向）·
   固定开局窗（④ + ⑤ 两笔实付）· 全在线/罚站立/罚开火（更早判死）· 停轴（本条 1）。

### ⑨ 记账 / 否决备选 / 局限

- **否决备选**：① 由 kills d=6.43 立「多杀」价（定义性重合）；② 由阵亡组相位 0.37 立「死前窗」价
  （事后分层、不可操作）；③ 由清关上界 316 读「挨打无碍」（逐 tick 承伤仍是最强区分量，只是总量被
  长度/回复污染）；④ 用本节任何数反推难度/阈值（AGENTS §0.2）；⑤ 重启停轴——H 系列已实付退场（⑦），重启需新证据。
- **局限**：判据段 300 局/点（探索性）；「危险/卡死无关」是 b1 口径；相位只扫了 600t 一个窗口；
  exempt 翻倍的归因缺列（②）。
- **证据（可复算）**：`tmp/lever-scan.txt`（工具输出留档）· 权重 `nn-training/weights/h4-lane-b{0,1,2}/*.it{30,35,40}.*.json`
  · c05 腿账本 `tmp/h5a-earlydmg/eval_log.jsonl`、`tmp/h5b-clean/eval_log.jsonl` · H 系列结算
  `nn-training/curricula/h{1..5}-stop.jsonc` 尾节（+`h4b-noexplore`/`h5e-events`）。


---

## §69 h4-lane Wave 2（b 腿）三臂收官：**两条剂量都不到绿线**；f = 7.5% 是唯一可靠正效应（−10.60%）、f = 15% 为零效应（2026-09-30）

> 预注册（**训练前冻结**，课程头注）= `nn-training/curricula/h4-lane-b{0,1,2}.jsonc` · 决策
> `DECISIONS.md` §2026-09-30-goalnn-wave2-dose-ladder / §2026-09-30-goalnn-wave2-design ·
> 上游 §67（f = 3.6% 档 −8.52%，已证实不到绿线）· 判决工具 `nn-training/tools/wave2_judge.py`
> （共用算术 — rA2 / 端点 spec / 配对统计 / Q / CI 断言 — 来自 `nn-training/tools/paired_power.py`，本工具不复制；
> **本节每个数可由冻结权重 + 固定 seed 重算**）·
> 证据 `tmp/h4-lane-judge/judge_it{30,35,40}.jsonl.run/eval_log.jsonl`（2700 局）· 权重 `nn-training/weights/h4-lane-b{0,1,2}/*.it{30,35,40}.*.json`。

### ① 三臂与判据（逐字同课，**唯一变量 = wLane**）

| 臂 | wLane | f（killEV 份额） | ×3.6% 档 | 角色 |
|---|---|---|---|---|
| `b0` | **0** | 0 | 0 | **零奖励对照臂**（v4 包逐字，配对参照物） |
| `b1` | 265 | 7.5% | 2.08× | 线性外推「该到绿线」的最小档 |
| `b2` | 529 | 15% | 4.17× | √ 路径兜底（到绿线需 ≈3.5×） |

判据（预注册，**一字未改**）：主终点 **rA2 = E[onLaneTicks/(ticks+1)]**，配对差 = 本臂 − `b0`
（同 stage 同 seed）；判据量 = **尾巴 3 点（it30/35/40）配对 Δrel 的均值**；前置 **Q ≤ χ²(0.95, df=2) = 5.991**
（超限 ⇒ 只逐点报告，**不得挑单点**）；绿线 = **Δrel ≤ −16% ∧ 单侧 p₁ < 0.05**；
「不到绿线已证实」= 95% CI 下沿（最负端）**> −16%**。止损 = `kickstart_burn` paired（尾 3 点 Δ < −5.0pp）。

### ② 跑法（§67 同一管线，逐位可复现）

```
bun tools/sim/eval-course-ckpt.ts --course nn-training/levels/ladder-c04.jsonc \
  --weights b0=…it30… --weights b1=…it30… --weights b2=…it30… \
  --games 300 --seed0 862001 --no-dist --out tmp/h4-lane-judge/judge_it30.jsonl   # it35/it40 同理
```

- **语料**：seed **862001–862300**（池外段；与日常段 860001–860200、§67 补评估段 861011–861310
  **均不相交**）；每点 3 臂 × 300 局 = 900 局，**共 2700 局**，本机槽 ~97–101s/点。
- **臂归属** = 账本权重身份键（`wver` 与 `ckpt_sha16` 逐位相等 = 权重文件 sha256[:16]；
  it30 实测 b0 `bd00d21e3dbcb926` / b1 `02f2d3b0b7d6425d` / b2 `38bd27531a6cfbdc`）⇒ 未知行 **0**，
  seed 集合三臂逐位相同。
- **健康**：三臂 `run_complete it40/40`、`halted: false`，无 ABORT；it40 训练内读数 b0/b1/b2 =
  winRate 0.7845 / 0.7733 / 0.7333 · entropy 0.5351 / 0.5820 / 0.5976 · kl 0.0120 / 0.0173 / 0.0253
  （剂量↑ ⇒ 熵/KL↑、训练内胜率↓，**单调但无崩溃**）。

### ③ 主终点：逐点配对 Δrel

| it | rA2% b0 | rA2% b1 | rA2% b2 | Δrel b1 | SE% | p₁ | Δrel b2 | SE% | p₁ |
|---|---|---|---|---|---|---|---|---|---|
| 30 | 6.618 | 5.856 | 6.821 | **−11.51** | 7.27 | 0.057 | +3.08 | 8.53 | 0.641 |
| 35 | 6.030 | 5.215 | 6.732 | **−13.52** | 7.32 | 0.032 | +11.65 | 7.11 | 0.949 |
| 40 | 6.772 | 6.312 | 6.423 | −6.79 | 7.93 | 0.196 | −5.16 | 7.56 | 0.247 |
| **尾 3** | **6.473** | **5.794** | **6.659** | **−10.60** | **4.34** | **0.007** | **+3.19** | **4.48** | **0.762** |

对照臂 `b0` 自己的跨点漂移 = **−8.9% / +2.3%**（it30→35→40）——与效应同量级 ⇒ 配对差是唯一
能把漂移的**均值**消掉的口径（§2026-09-30-goalnn-wave2-design ②）。

### ④ 判定（判据量为尾巴 3 点均值；前置 Q 两点都过）

| 臂 | Δrel 尾 3 | SE | p₁ | Q（≤5.991） | 95% CI | 判语 |
|---|---|---|---|---|---|---|
| `b1` | **−10.60%** | 4.34% | 0.007 | 0.40 ✓ | [−19.11%, −2.10%] | **未达绿线**（点估计 −10.60% > −16%）；**效应可靠为正**（CI 上沿 < 0）；「不到绿线」**未证实**（CI 下沿 −19.11% 越过 −16%） |
| `b2` | **+3.19%** | 4.48% | 0.762 | 2.63 ✓ | [−5.59%, +11.97%] | **未达绿线** + 「**不到绿线已证实**」（CI 下沿 > −16%）——但这是**零效应**的平凡满足，不是「差一点」 |

- `b1` = 「**方向对、幅度只有绿线的 66%**」；本设计的尾巴 MDE(80%) = 2.802 × 4.34% ≈ **12.2%**
  （与预注册 §11 的 12.7% 同档）⇒ −10.6% 与 −16% **不可分辨** ⇒ 只判「未达」，不判「差多少」。
- `b2` = 逐点 **+3.08 / +11.65 / −5.16**（反号、跨点 sd 远大于点估计）⇒ 不是「15% 比 7.5% 差」，而是
  **15% 什么都没买到**（Q 2.63 同质只说明三点均值有意义，SE 4.48% 让 +3.19% 与 0 无法区分）。

### ⑤ 剂量-响应：**次线性且非单调**（本批最重要的负结果）

| f | 相对 3.6% 档 | Δrel 尾 3 | 线性预测（锚 §67 的 −8.52%） | 实测/预测 |
|---|---|---|---|---|
| 3.6%（§67，500 局/点） | 1.00× | **−8.52%** | —（锚） | — |
| **7.5%（b1，本批）** | 2.08× | **−10.60%** | −17.75% | **0.60** |
| **15%（b2，本批）** | 4.17× | **+3.19%** | −35.50% | **−0.09** |

- **2.08× 剂量只买到 +2.1pp 效应**（−8.52% → −10.60%），线性该到 −17.75% ⇒ 途中就已被吸收。
- **4.17× 剂量效应反号** ⇒ 「加剂量到绿线」这个 Wave 2 的核心假设**被否证**；一阶外推给的
  「到 16% 需 f ≈ 11.3%」**不可信**（15% 已反号 ⇒ 外推的前提「单调递增」不成立）。
- **机制读法（诊断，不进判据）**：lane 税越高，策略不是「少走 lane」而是**改用别的方式付账**
  （绕路 / 换相位 / 早停 / 更快结活）——两项独立证据：① `b2` 的 rA2 与 `b0` 齐平（6.66% vs 6.47%），
  说明它在 lane 上的暴露没变；② `b2` 的训练内读数最差（熵 0.598、kl 0.025、winRate 0.733）⇒ 15% 档
  的奖励景观已被这个单项**改写**，但没把 rA2 推下去。⚠ **不得**用训练内 winRate 反推难度（AGENTS §0.2）。

### ⑥ 独立复现：日常段（**另一套 seed**，与判据段不相交）

主终点 rA2 在同一批权重上、用日常段（seed 860001–860200，200 局/点，每 5 轮一点）重算一遍：

- `b1` 尾巴 3 点均值 = **−10.10%**（判据段 −10.60%）⇒ **同向、几乎逐点重合**
  （该段 Δrel 序列 it5–40：−18.71 / −17.58 / −3.44 / −12.98 / −18.99 / **−9.85 / −29.65 / +9.19**）。
- `b2` 日常段尾巴 3 点 = **−3.44%**（判据段 +3.19%）⇒ **反号**，且该段序列跳动极大
  （−18.84 / −12.73 / **+20.79** / −18.29 / −18.33 / +8.05 / −8.51 / −9.85，跨点 sd ≈14%）
  ⇒ `b2` 无稳定方向（两个 seed 块都是「≈0 ± 大噪声」），与 ④ 的「零效应」判语互证。

### ⑦ 守卫表（§11 逐条）：**9 条守卫线 × 2 臂 = 18 条判语全部「未破」**（两档都不破）

主终点 rA2 与 A1 终点是**目标线**（margin 就是绿线）⇒ 在工具里读作「**未达标**」而不是「未破」：
主终点 rA2 = b1 **未达标（未证实）−10.49%** / b2 **未达标且已证实 +2.87%**（＝④ 的判语）；
A1 终点 = 两档都未达标（−13.05% / −0.68%）。下表 9 条才是**守卫线**（不许变差的那些）：

| 判据线 | 阈值 | b1 Δ（判定） | b2 Δ（判定） |
|---|---|---|---|
| A1 终点 rA1 | −16% rel（**目标线**） | −13.05%（未达标） | −0.68%（未达标） |
| 洞守卫 静止∧在线 | +0.0079 abs | −0.0063（未破） | +0.0019（未破） |
| holdFire 守卫 | −30% rel | −8.18%（未破） | +4.06%（未破） |
| pass | −3pp abs | +2.21pp（未破） | −2.35pp（未破） |
| 零伤局 | −15.4% rel | +22.37%（未破，更好） | −3.62%（未破） |
| dmg/局 | −10.0% rel | **−9.52%（未破，余量 0.5pp）** | +9.08%（未破） |
| kills/局 | −3.0% rel | +1.54%（未破） | −1.42%（未破） |
| shots/局 | −3.9% rel | +4.16%（未破） | +5.58%（未破） |
| cellsVisited | −10% rel | +2.24%（未破） | +1.80%（未破） |
| stuckTicks | +10% rel | **+9.14%（未破，余量 0.9pp）** | −5.91%（未破） |
| ticks/局 | 信息性 | +3.08% | +2.44% |
| timeout | 只报频次 | 0 局 | 0 局 |

⇒ 预登记的风险「15% 档把守卫打崩」**没有兑现**：`b2` 的零效应**不是被守卫拦出来的**，
是奖励塑形本身没买到行为。两条余量 <1pp 的线（`dmg/局` 9.52 vs 10.0、`stuckTicks` 9.14 vs 10.0）
记在这里备查（方向都有利，未破线）。timeout 全批 **0/2700**。

### ⑧ 止损与健康度

- **没有触发任何 ABORT**。`kickstart_burn` 事件：b0 **5** 次 / b1 **0** 次 / b2 **2** 次，峰值 streak
  **2 / 0 / 1** < 3（阈值 = 尾部连续 3 点）⇒ 未触发。
- ⚠ **但本次并未真正跑过 paired 口径**：三臂共享 `paired_rotate_seed`（20261001）⇒ 「对端不唯一不猜」
  ⇒ 生产侧回退 `baseline` 并 WARN（事件里 `mode: "baseline"`、`delta_pp: null`、`peer: null` **逐条可见**）。
  这是 `§2026-09-30-goalnn-kickstart-burn-paired` 的**实测首次遭遇**：**同网格多臂课用 paired 模式需要显式指定对端**，
  否则静默回退旧口径（旧口径的假阳性倾向已在 Wave 1 证过）。
- **事后按新口径（配对差）补算诊断**（`wave2_judge.py` 的止损诊断节）：b1 尾 3 点 Δ = −0.5 / +2.5 / +1.0 pp（峰值 streak 0）、
  b2 = +0.5 / +0.5 / −0.6 pp（峰值 streak 1）⇒ 新口径同样不触发。

### ⑨ 结论

1. **Wave 2 主判定 = 未达绿线**（两条剂量都没把 rA2 推过 −16%）。
2. **f = 7.5%（b1）是本批最好的档**：尾巴 −10.60%、效应可靠为正、日常段独立复现 −10.10%（同向）
   ——但它只是绿线的 **66%**，且「不够绿」本身在 300 局/点上**不可证实**（CI 下沿 −19.11%）。
3. **f = 15%（b2）判零效应**（+3.19%，与 0 不可区分；日常段 −3.44%，跨点 sd ≈14%），且成本更高
   （熵/KL 更高、训练内胜率更低）⇒ **剂量旋钮到顶，且已反号**。
4. ⇒ **下一步不是再调剂量，而是换塑形杠杆**（Wave 1 已证「只罚移动（A1）」比「全在线（A2）」好；
   b 腿是 A1 几何的剂量轴 ⇒ 剂量轴的结论已出，几何/相位轴另开）。
   任务侧（命数/敌数/关卡形态/终局标准）**一个字不动**（AGENTS §0.2）。

### ⑩ 记账 / 否决备选 / 局限

- **跨批比较的边界**：3.6% 档（§67，500 局/点 = 300 新 + 200 旧）与 7.5/15% 档（本批 300 局/点）
  **不同 seed 段、不同批次** ⇒ ⑤ 的剂量-响应只作**方向性**描述（三点同尺子、同判据、同绿线），
  不作严格同批检验（要严格同批得让三档同批跑同一 seed 段）。
- **否决**：① 「再开第三档 f ≈ 11%」——15% 已反号，线性与 √ 两种外推**同时**被证伪，再试点买的是
  同一份信息的重复；② 「用 b2 的 +3.19% 说 15% 反而更差」——SE 4.48% ⇒ 只能说零效应，不能说反向效应；
  ③ 用训练内 winRate/人类数字反推难度或阈值（AGENTS §0.2）。
- **局限**：判据段 300 局/点 ⇒ 尾巴 MDE(80%) ≈ 12.2% rel；`b1` 的「未达绿线」是**观测到的**（点估计
  + CI 全在 −16% 之上侧的对面），但 −10.6% 与 −16% 之差**不可分辨** ⇒ 别把「−10.60%」当成精确定位。
  `b2` 的逐点反号（+11.65% @it35）提示**尾部仍不平稳**（Q 2.63 未超限但远大于 b1 的 0.40）。

---

## §68 人类 c20 语料补录（x20-fill）：席位与口径预注册 ＋ 收官（2026-09-30）

> **用户裁定（2026-09-30）**：录制目标**只有 c20**——c04 只是过渡、c04/05/06 属 c20 的**开局期参考**，
> 不作录制目标；「每关 ≥30–40 局」接受，**慢打**（c20 能被 NN 轻松通关前都可用）。
> 上游：§28–§31（人类探针/BC 语料）· `plan/flanking-reward.plan.md` §4 P0（截尾规则）· AGENTS §0.2。
> 工具就绪（scratch，gitignored）：`tmp/probe/x20-fill.games.json` → `public/probe/x20-fill.json`。

### ① 现状 pin（2026-09-30 收官后实测；收官记录见 ⑦）

`nn-training/data/human-x20-corpus/` = **160 shards / 101153 决策步**（62 席位 62/62 有 shard ＋ 补录 98 席 ⇒ 每关 40）。
分关 shards：**2000 ×40 / 2001 ×40 / 2002 ×40 / 2003 ×40**；席位在 **414000–414199**（x20 标准段）。

⚠ 前 62 席位是**按 ×20 解剖桶抽的样本**（CLUTCH/MID/OPEN/BGAP 标签，按 NN 难局挑的），**不是随机样本**
⇒ 主基线的干净读数用 **FILL 子集（98 局，随机席位）**（前 62 席位作次读数，两侧都报；③ 分关表两套数都给）。

### ② 补录课程 `x20-fill`（99 局 = 1 校准 + 58 + 40）

| tranche | 局号 | 每关新席位 | 每关席位总数 |
|---|---|---|---|
| `FILL30`（补到 30） | game 1–58 | 2000 +19 / 2001 +19 / 2002 +7 / 2003 +13 | 30 / 30 / 30 / 30 |
| `FILL40`（补到 40） | game 59–98 | +10 × 4 | 40 / 40 / 40 / 40 |

- **席位规则（预注册，可复算）**：414000–414199 中**未用**席位，每关**升序**取号、四关轮转；不挑点位、不看结果。
- game 0 = **校准局**（2000/414009 复打；tick0Hash `07b322e0` 与 wave-1/2 清单逐位一致，courseSha
  `1d6a923f…` 同 ⇒ 构建未变）。复打局**不是新数据**，导出时跳过（防双计）。
- 玩法：`bun run dev`(:8956) → 控制台探针启动器的 x20-fill 链接逐个开打 → 打完当天所有局点「End session ⤓」下载 pack；
  收官 `bun tools/probe/kit.ts --manifest public/probe/x20-fill.json <zip>`；
  语料 `bun tools/sim/export-replay-labels.ts --replays <dir> --out nn-training/data/human-x20-corpus`（**追加式**，校准局去重）。
- 时间（按 wave-1/2 实测 4957 tick/局 ≈ 83s 净 play）：58 局 ≈ 80min；98 局 ≈ 2.3h（菜单/重开另计）。
- 每局仍按 probe 协议判 band（`无解` 必须带理由）；band 是操作员判读，不校验把数（kit 表内规则）。

### ③ 口径预注册（先钉死，再录；防 4.06/7.59/8.71 三读数歧义重演）

- **主读数 R = laneTicks/(ticks+1)**（与 rA2 同形、**全窗口**、逐局算再对局取均值）；
  lane = v9 threat 谓词（19px 带＋遮挡；`onLaneTicks` 同源）。
- **副读数 R₁₂₀₀ = 前 1200 tick 截尾**（双方 min(ticks,1200)；公共窗 <400t 的 pair 剔除——
  `plan/flanking-reward.plan.md` §4 P0 同款），**只用于与 NN/c04 的相位对齐比较**
  （NN 侧账本只有全窗口列 ⇒ R₁₂₀₀ 需 resim，`tmp/_stalk-e0.ts` 同款逐 tick 重放）。
- **禁混读**：全窗口（含末期相位）与 1200t 窗差 ≈2×；3300t 窗不再作口径（只作诊断）。旧三读数归属（n=61，同日重算）：
  4.06% = **R₁₂₀₀ lane/ticks**（pooled 4.056% / per-game 均 4.053%；同窗 lane/laneOk 均 4.371%）；
  7.59% = 3300t 窗 **lane/laneOk**（同窗 lane/ticks 均 7.255%）；
  8.71% = 全窗口 **lane/laneOk**（均 8.705%；同窗 lane/ticks 均 **8.389%**、pooled 8.141%）。
  ⇒ 本预注册后人类基线**只报 lane/ticks 两值**（R 全窗 / R₁₂₀₀）；lane/laneOk 只作诊断列，不进任何对比表。
- **功率（n=160 实测，收官后；括注旧 n=61 值）**：R 全窗 8.699%（sd 5.743，CV 0.66；旧 8.389/4.884/0.58）；
  R₁₂₀₀ 4.117%（sd 4.804，CV 1.17；旧 4.053/3.720/0.92）。
  分关 n=40 ⇒ rel SE ±9.6–10.7%（R）/ ±11.4–24.6%（R₁₂₀₀）；4 关池化 n=160 ⇒ 约 ±5%（R）。
- **与 NN 比较**：同 (stage,seed) 配对；主报 **R₁₂₀₀ 配对差**（相位对齐），R 配对差作次报；
  Wilcoxon＋paired-t 双报，方向双向（预期 = NN 暴露 ≤ 人类）。
- **聚合**：先分关、再报 4 关池化（对局不加权平均）；附 Σlane/Σticks 的 pooled 稳健性检查。
- **分关现状表（R 全窗 / R₁₂₀₀，± rel SE；收官后按同一脚本重算，脚本见 ⑦）**：
  · **主基线 FILL 子集（n=98）**：2000 ×29：8.545%（±12.8%）/ 5.329%（±20.7%）；2001 ×29：9.190%（±13.1%）/ 3.738%（±27.6%）；
    2002 ×17：7.307%（±17.0%）/ 3.546%（±19.8%）；2003 ×23：9.949%（±15.1%）/ 3.613%（±34.7%）。
  · **全库（n=160）**：2000 ×40：8.486%（±10.6%）/ 5.333%（±16.0%）；2001 ×40：9.322%（±10.7%）/ 3.749%（±21.7%）；
    2002 ×40：7.619%（±9.6%）/ 3.968%（±11.4%）；2003 ×40：9.372%（±10.6%）/ 3.420%（±24.6%）。
  · **前 62 席位（次读数，n=62；2002 为 ×23，含补回的 414038）**：2000 ×11：8.329% / 5.344%；2001 ×11：9.670% / 3.777%；
    2002 ×23：7.849%（±11.5%）/ 4.279%（±14.1%）；2003 ×17：8.590% / 3.159%。

### ④ 用途边界（AGENTS §0.2 / §15 无关项）

人类数字**只进**：(a) demo/BC 语料质量评估，(b) NN–人类差距诊断（脚注级）。
**不得**反推：训练侧阈值/门限/DoD、训练目标、难度梯度、课程预注册的判据数字。本轮**不产出**关卡难度结论
（补录是基线样本，不是难度裁决；band 判读仍只走 probe 协议本身，不并入训练侧判据）。

### ⑤ 污染记账（写进未来开课预注册）

新席位仍占 **414000 段**（c20 rung 绝对门段）。若这批语料进 demo 训练，该段 demo 席位由 62 → 160/800 ⇒
沿用先例（414000 只作次段且**剔除 demo 席位**计分，或判决走 415000）。

### ⑥ 收官清单

pack 到手 → kit pack（courseSha / 表校验 / §0 校准门）→ annotate → export shards（tickHash 全对＋kills 对账，0 跳过）
→ 追加进 corpus → **更新本节 ① 的 pin 与分关表**（并记一条「收官」小节）→ 重建 demo_bank（若要用）。

### ⑦ 收官（2026-09-30，已执行）

- **pack** = `probe-x20-fill-20260930.zip`（99 局）：kit 全过（courseSha ✓ / 包表 vs 清单 99/99 ✓ / 采集 99 ·
  判读 99 / 校准局 **pass** / 结论 solvable；0 error 0 warn）；export 保真 **99/99 · 0 跳过**
  （tickHash 链 4888 检查点全对、kills 20/20 对账）· 62636 决策样本（≈633/局）。
- **入库**：跳过校准局（2000/414009 复打：690 vs 存 693 样本）⇒ 追加 **98 席**（session `x20-fill`）；
  **顺带补齐历史欠账**：w3 存档的 **2002/414038**（verdict solvable / 20 杀 / attempts 1）此前从未导出
  ⇒ 本批一并导出（643 样本，session `probe-x20-opening-20260921-wave3`）。
  ⚠ 偏差记录：预注册正文按「2002 有席无 shard」记账（计划 40/40/**39**/40）；实际补回后为 **40/40/40/40**。
- **结果**：`human-x20-corpus` = **160 shards / 101153 决策步**；分关 **40/40/40/40**（62 席位 62/62 有 shard）。
  `demo_bank.npz` **未重建**（「若要用」；现仍是旧 61 shard 版 ⇒ 要用新库先跑 `nn-training/tools/build_demo_bank.py`）。
- **③ 重算脚本**：`tmp/human-lane-census.ts`（与 `tmp/_stalk-e0.ts` census 口径**逐局全等**：老 61 局 full/1200
  两窗 0 失配，聚合 8.389%/4.053% 逐位复现）。全库 n=160：R 8.699%（sd 5.743）/ R₁₂₀₀ 4.117%（sd 4.804）；
  主基线 FILL 子集 n=98：R 8.851% / R₁₂₀₀ 4.146%。
- **留档**：`tmp/probe-kit/{annotation.jsonl,verdicts-table.md}` · `tmp/x20-fill-export-check/_export_report.json` ·
  `tmp/logs/x20-fill-export-check.log` · `tmp/x20-fill-export-report.json` · `tmp/human-lane-census-{old61,160}.json`。
- 其它文档里的**旧 pin**（§45「61 shards / 38564 samples」· `docs/nn/threat-lane-reward.md` §生产方式表 ·
  `plan/lease-orphan-reap.plan.md` 的 1.72MB 体积账）是当时读数，按「只增不改」保持原样；
  **现行语料身份以本节 ① / ⑦ 为准**。

---

## §67 Wave 1 补评估：把尾巴/全点从 200 局扩到 500 局（预注册 2026-09-30；不重训）

> 决策背景 `DECISIONS.md` §2026-09-30-goalnn-wave2-design（③ 的免责被 §66 ⑤ 作废）· 上游 §66 ⑤/§65 ·
> 证据目录 `tmp/h4-lane-ext/`。**本节的每个数都可由冻结权重 + 固定 seed 重算。**

**为什么跑**：§66 ⑤ 把 Wave 1 的读数从「量不出」修成「量得出 ≈ −11%」，而绿线是 −16% ⇒ 剂量是唯一
剩下的旋钮；但在动剂量之前，要先把「**在 f = 3.6% 这档剂量下，效应确实不到 −16%**」从「没证据」变成
**已证实**——否则 Wave 2 判「不够绿」时还得再回答一次「会不会是尺子不够」。

**预注册（跑前冻结，`--out tmp/h4-lane-ext/ext7x300.jsonl`）**

- **形状**：**只评估、不重训**。冻结权重 = `nn-training/weights/h4-lane-a{0,1}/…it{5,10,15,20,25,30,35}.*.json`
  （14 个 checkpoint，均已落盘）。单次 `bun tools/sim/eval-course-ckpt.ts --course nn-training/levels/ladder-c04.jsonc
  --no-dist --games 300 --seed0 861011`，14 个 `--weights` 同批 ⇒ 同 seed 同 stage 配对（McNemar 前提）。
- **语料**：新块 **seed 861011–861310**（300 局/点 × 7 点 × 2 臂 = **4200 局**）；与日常段 860001–860200 不相交，
  也不含 §67 开跑前 smoke/复现用掉的 861001–861004（那几局只用于验证管线，不入判据）。
- **合并口径**：新块与旧 200 局**同点相加**（500 局/点）。依据：同一 checkpoint 同 seed 在本机重跑，
  `ticks`/`rA2` **逐局逐位一致**（20 seed × 2 臂 = 40 局全同 ⇒ 评估管线可合并，这条是跑前验证的）。
- **主判据（不变）**：尾巴 3 点（it25/30/35）配对 Δrel 均值，单侧备择「下降」。三条预注册结论：
  ① **「不到绿线」已证实** ⟺ 95% CI 下沿（最负端）**> −16%**；② **「效应可靠为正」** ⟺ 95% CI 完全 < 0；
  ③ 若二者都不成立 ⇒ 维持「没证据」，不得改口。
- **次判据**：全 7 点（it5–35）合并 + **跨点异质性检查**（Cochran Q 近似）：异质显著 ⇒ 全点均值只作
  描述性，判据仍只看尾巴（防「早期大效应稀释后期」被平掉）。A2 腿**不补**（不进 Wave 2，§66 ④）。
- **剂量推论规则（预注册）**：设测得的 |效应| = E%（尾巴），则要到绿线需剂量 ≈ 16/E 倍 ⇒ **只有当某档
  括号的 f 倍数 ≥ 16/E 时才选它**；括号只有 f = 4.0%（1.11×）与 7.5%（2.08×）两档（③ 的原括号）。

**成本实测**：本机 15 slot，~3.3 局/s ⇒ 4200 局 ≈ 21 分钟（对比：一个训练臂 ~40 轮）。

### 结果（2026-09-30 跑完）

- **可合并性先验过**：同 checkpoint 同 seed 在本机重跑，20 seed × 2 臂 = 40 局 `ticks`/`rA2` **逐位一致**
  （对账对象 = 训练期账本 it25 的逐局行）⇒ 新块可与旧 200 局简单相加（不是「另一个口径」）。
- **成本**：4200 局 / 3 批 × ~150s（本机 15 slot，~9 局/s）⇒ 约 8 分钟。

| it | 局/点 | Δrel%（旧 200） | Δrel%（合并 500） | SE%（合并） | t | p₁ |
|---|---|---|---|---|---|---|
| 5 | 500 | −18.29 | −18.66 | 5.17 | −3.61 | <0.001 |
| 10 | 500 | −6.01 | −13.63 | 5.99 | −2.27 | 0.011 |
| 15 | 500 | −26.57 | −30.63 | 5.34 | −5.74 | <0.001 |
| 20 | 500 | −5.34 | −5.24 | 5.52 | −0.95 | 0.171 |
| 25 | 500 | −5.12 | −4.59 | 5.39 | −0.85 | 0.197 |
| 30 | 500 | −3.46 | −8.97 | 5.76 | −1.56 | 0.060 |
| 35 | 500 | −13.21 | −12.01 | 5.59 | −2.15 | 0.016 |

- **主判据（尾巴 3 点 it25/30/35）**：Δrel = **−8.52%**（SE 3.22%）⇒ 95% CI **[−14.84%, −2.21%]**
  ⇒ ① **「不到绿线」已证实**（下沿 −14.84% > −16%）② **「效应可靠为正」**（上沿 −2.21% < 0）。
  异质性 Q = 0.93 < χ²(0.95, df=2) = 5.99 ⇒ 同质（取均值合法）；逆方差加权均值 −8.41%（同上）。
- **次判据（全 7 点）**：Δrel = −13.39%（SE 2.10%）⇒ CI [−17.50%, −9.28%]，**但 Q = 16.96 > 12.59 ⇒ 异质**
  ⇒ 全点均值**只作描述**（早段 it5/it15 确实更大）；**不得**用它去声称「不到绿线」（其下沿已跨过 −16%）。
- **剂量推论（预注册规则）**：|E| = 8.52% ⇒ 到绿线 ≈ **1.88×** 当前剂量 ⇒ 括号里只有 **f = 7.5%
  （2.08× ⇒ wA1 265）**够，f = 4.0%（1.11×）不够。❗ 一阶外推：剂量-效应若次线性（惩罚项被策略
  适应吸收），7.5% 也可能到不了 —— 那正是 Wave 2 要实测的事。
- **Wave 1 三腿的最终判决**：① 在 f = 3.6% 这档，绿线**已被排除**；② 效应**可靠为正**（8–9% 量级，
  精度 ±6pp）；③ ⇒ Wave 1 不是「无效」，而是「**答了：本剂量不够绿**」（§66 ⑤ 的判语由本节的 CI 关上）。

⚠ 精度上界：±6.3pp 的 CI 意味着真实效应仍在 2–15% 区间内（因此③ 的「预期工作点」论证只能到这个粒度）；
想拧到 ±3pp 需再约 4× 局数（尾巴 3 点 ~760 局/点）——本阶段不作。A2 腿**未补**（§66 ④ 不进 Wave 2）。

---

## §66 Wave 1 遗留三项定案 + 功效复算（2026-09-30）

> 决策 `DECISIONS.md` §2026-09-30-goalnn-wave2-design · 上游 §65 · 工具 `nn-training/tools/paired_power.py`
> （+ `tests/tools/test_paired_power.py`）· 本节的功效数**全部可复算**（逐局行，不再 reported 级）。
> ⓘ 2026-10-09：配对功效的**端到端复算**（`main()` 对账 `tmp/` 三腿账本）已不在测试里跑——账本未入库，门禁里只会 skip；
> 算术与口径仍逐条钉在 `tests/tools/test_paired_power.py`（22 例）。

**一句话**：Wave 1 判无效之后要把尺子修好，所以先把「配对差到底有多准」从 `tmp/` 一次性探针里救出来：
逐局复算证明 §65 归档表**逐点对得上**，并给出三判——漂移按共模消、剂量不重锚、几何只留 A1。

### 逐点复算对账（取代 §65 那组 reported 级数字）

`paired_power.py §3` 从 `tmp/h4-lane-a{0,1,2}/eval_log.jsonl` 的**逐局行**重算（配对键 `(iter, seed)`，
基准 = 同 iter 对照臂 a0 的 rA2 均值）：

| it | 臂 | Δrel% | SE(Δrel)% | t | p₁ | 归档 Δrel | 归档 p₁ |
|---|---|---|---|---|---|---|---|
| 5 | a1 | −18.29 | 9.64 | −1.90 | 0.029 | −18.29 | 0.029 |
| 5 | a2 | +4.24 | 8.17 | 0.52 | 0.698 | +4.24 | 0.70 |
| 10 | a1 | −6.01 | 10.99 | −0.55 | 0.292 | −6.01 | 0.29 |
| 15 | a1 | −26.57 | 9.44 | −2.81 | 0.002 | −26.57 | 0.003 |
| 15 | a2 | −18.84 | 9.45 | −1.99 | 0.023 | −18.84 | 0.023 |
| 20 | a1 | −5.34 | **8.94** | −0.60 | 0.275 | −5.34 | 0.275 |
| 20 | a2 | +6.15 | 9.77 | 0.63 | 0.736 | +6.15 | 0.74 |
| 25 | a1 | −5.12 | 9.56 | −0.54 | 0.296 | −5.12 | 0.30 |
| 30 | a1 | −3.46 | 10.05 | −0.34 | 0.365 | −3.46 | 0.37 |
| 35 | a1 | −13.21 | 9.42 | −1.40 | 0.080 | −13.21 | 0.081 |

⇒ **Δrel / t / p₁ 逐点一致**（容差 ±0.6pp / ±0.03）⇒ §65 的表口径正确，可以当依据用。
**归档 MDE 三元组（25.0@200 / 17.7@400 / 12.5@800）= it20 那点的 SE(8.94%) 按 MDE ∝ 1/√N 外推**
（三种基准：it20 8.94% ⇒ 25.04 / 17.71 / 12.52；中位 9.56% ⇒ 26.80 / 18.95 / 13.40；最不利 10.99%
⇒ 30.80 / 21.78 / 15.40）。

### 配对设计买到多少方差（`§2`）

| it | 5 | 10 | 15 | 20 | 25 | 30 | 35 |
|---|---|---|---|---|---|---|---|
| σ_arm(a0)% | 7.41 | 7.24 | 8.27 | 9.47 | 7.17 | 7.73 | 7.21 |
| σ_arm(a1)% | 6.03 | 8.28 | 6.80 | 8.25 | 6.97 | 8.78 | 6.59 |
| sd_Δ% | 8.41 | 10.18 | 10.18 | 8.98 | 8.19 | 9.79 | 8.79 |
| sd_Δ/σ̄ | 1.251 | 1.312 | 1.351 | 1.014 | 1.158 | 1.186 | 1.275 |
| ρ | 0.230 | 0.144 | 0.098 | 0.494 | 0.330 | 0.301 | 0.190 |

⇒ sd_Δ/σ_arm 均值 **1.221**（ρ ≈ 0.26）——不配对应 √2 = 1.414、完全相关为 0 ⇒ **同 seed 配对只省
13.6% 的 sd / 约 26% 的 N**。结论：配对值得留，但**不能靠它当银弹**，N 必须按配对差 sd 反解。

### 判据的统计量：尾巴 K 点取均值（不是单点）

功效只取决于 **N×K 的乘积**（MDE ∝ 1/√(N·K)）——单点与多点不是两条路，是同一份代价的两种摆法。

| 基准 SE(Δrel)% | 来源 | N 使 MDE ≤ 16% | N 使 MDE ≤ 31% |
|---|---|---|---|
| 8.94 | it20（归档口径） | 490 | 131 |
| 9.56 | it5–35 中位 | 561 | 150 |
| 10.99 | it5–35 最不利（保守） | 742 | 198 |

**合并的合法性已验（`§6`）**：Δrel 的**跨评估点** sd = 8.65% **小于**单点抽样 SE 均值 9.72% ⇒ 跨点差异
全部由抽样噪声解释（真效应在尾部平稳，超出抽样噪声的 `between² = 0`）⇒ 尾巴 K 点取均值时
SE = √(Σsᵢ²)/K：

| K | 尾巴 | SE(Δrel)% | MDE@200 局/点 | 使 MDE ≤ 16% 需 N/点 | 总评估局数 N×K |
|---|---|---|---|---|---|
| 1 | it35 | 9.42 | 26.39 | 580 | 580 |
| 2 | it30/35 | 6.89 | 19.30 | 290 | 580 |
| **3** | **it25/30/35** | **5.59** | **15.66** | **194** | **582** |
| 4 | it20–35 | 4.75 | 13.31 | 145 | 580 |

⇒ **预注册：判据 = 尾巴 3 个评估点的均值 × 200 局/点（总评估局数 600 ≥ 582）⇒ MDE = 15.66% ≤ 16%**。
单点方案（N = 568 @中位口径 / 490 @it20 口径）功效相同，但要**另开一段大评估**；而尾巴三点本来就
每 5 轮评一次——Wave 1 盘上有 8 点 × 200 = **1600** 局，判据只需 600 ⇒ **Wave 1 不是局数不够，是只用了
八个评估点里的一个**。

> ⚠ **本节修正了同日早先的「判据段 N = 768（单点）」**：那个数是在只算单点方差时得出的；把「尾巴合并」
> 算进来后，同样功效用 200 局/点 × 3 点就拿到，且不用另开评估。决策条目 `§2026-09-30-goalnn-wave2-design`
> 已同步改写（§6.4：不静默偏离）。

**200 局对满闭合（31%）本来就够（N ≥ 198）**——绿线要分辨的是「半闭合」，其绝对量只有满闭合的一半，
落在抽样噪声里 ⇒ **Wave 1 的无效是尺子问题，不是那条腿的读数难看**。

### 次要终点与守卫表的功效（`§5`）

逐局配对、同 iter 同 seed，取各点中位；MDE 是 **200 局口径**：

| 判据线 | a0 水平 | sd_Δ | SE@200 | MDE rel% | MDE abs | 预注册阈值 | 阈值需 N |
|---|---|---|---|---|---|---|---|
| 主终点 rA2 | 0.0660 | 0.0898 | 0.00635 | 26.95 | 0.0178 | 绿线 16% rel；满闭合 31% | 568 |
| A1 终点 rA1 | 0.00367 | 0.00455 | 0.00032 | 24.56 | 0.00090 | 同绿线 16%（指示） | 472 |
| 洞守卫 静止∧在线 | 0.0623 | 0.0849 | 0.00600 | 26.98 | 0.0168 | 不升（**没给数字**） | **∞** |
| holdFire 守卫 | 0.0113 | 0.0167 | 0.00118 | 29.31 | 0.00331 | 不塌 −30% rel | 191 |
| pass | 0.81 | 0.494 | 0.0349 | 12.09 | 0.0979 | 非劣 −3pp abs | **2130** |
| 零伤局 | 0.36 | 0.593 | 0.0419 | 32.63 | 0.1175 | 非劣（**没给数字**） | — |
| dmg/局 | 100.1 | 107.6 | 7.61 | 21.30 | 21.31 | 非劣（**没给数字**） | — |
| kills/局 | 3.565 | 1.136 | 0.0803 | 6.31 | 0.225 | 非劣（**没给数字**） | — |
| shots/局 | 20.02 | 8.42 | 0.596 | 8.33 | 1.669 | 非劣（**没给数字**） | — |
| cellsVisited | 61.65 | 25.22 | 1.783 | 8.11 | 4.996 | 不塌 −10% rel | 132 |
| stuckTicks | 174.0 | 266.7 | 18.86 | 30.36 | 52.84 | +10%（口径模糊） | **1844** |
| ticks/局 | 1366 | 653 | 46.19 | 9.47 | 129.4 | 信息性（无阈值） | — |
| timeout | 0 | 0 | 0 | 0.00 | 0 | ≤5%（全库 1/3400 ⇒ sd=0） | 无方差 |

三类读数：① 给了数字的阈值 ⇒「阈值需 N」就是它可判所需的局数；②「非劣」在课程里**没给数字** ⇒
不可判；③ 两条**结构性不可判**——「静止∧在线 不升」margin = 0 ⇒ 需无限局；`timeout` 全库 1/3400
（sd = 0，事件太稀）⇒ 只能报频次。

### Wave 2 判据表（`§8`，装配）

推荐方案 = 尾巴 3 点均值 × 200 局/点，主终点 MDE ≈ **15.6–15.7%**（绿线 16%）。最后两列是
**预注册该给的数字**：不是「希望多灵敏」，而是这套设计真能分辨的幅度。

| 判据线 | 预注册阈值 | 阈值需 N·K | 推荐方案 MDE rel% | MDE abs | 可判? |
|---|---|---|---|---|---|
| 主终点 rA2 | 绿线 16%；满闭合 31% | 568 | 15.56 | 0.0103 | 是 |
| A1 终点 rA1 | 16%（指示） | 472 | 14.18 | 0.00052 | 是 |
| 洞守卫 静止∧在线 | 不升（**没给数字**） | — | 15.58 | 0.0097 | ∞（要数字） |
| holdFire 守卫 | 不塌 −30% | 191 | 16.92 | 0.0019 | 是 |
| pass | 非劣 −3pp | **2130** | 6.98 | 0.0565 | 否（需 2130） |
| 零伤局 | 非劣（**没给数字**） | — | 18.84 | 0.0678 | —（要数字） |
| dmg/局 | 非劣（**没给数字**） | — | 12.30 | 12.31/局 | —（要数字） |
| kills/局 | 非劣（**没给数字**） | — | 3.64 | 0.13/局 | —（要数字） |
| shots/局 | 非劣（**没给数字**） | — | 4.81 | 0.96/局 | —（要数字） |
| cellsVisited | 不塌 −10% | 132 | 4.68 | 2.89 | 是 |
| stuckTicks | +10%（口径模糊） | **1844** | 17.53 | 30.5 | 否（需 1844） |
| ticks/局 | 信息性 | — | 5.47 | 74.7/局 | —（要数字） |
| timeout | ≤5% | — | 0.00 | 0 | 无方差 |

**三条要在 Wave 2 预注册里修的事**（否则守卫表判不了）：

1. 四条「非劣」终点（零伤局 / dmg / kills / shots）**必须给数字**——可判的幅度就在上表 MDE 列
   （如 pass 在此设计下真能分辨的是 ±5.7pp，不是 ±3pp）。
2. 「静止∧在线 **不升**」要改写成「不升过 Xpp」的有限阈值。
3. `timeout` 报频次、不当功效项。

**ⓘ 副产品**：`pass` 的 MDE（200 局）就是 **9.8pp 绝对**——A2 那次「破 pass 守卫」（−6.96% ≈ 5.6pp）
落在它里面 ⇒ **那次守卫破同样是噪声**（与 §65 对 A2 ABORT 的结论同向，多一条独立支持）。`stuckTicks`
的「+10% 熔断」在 Wave 2 规模下也不可判（需 1844 局）；可判的守卫只有 `cellsVisited` 与 `holdFire`。

### 更长时程（`§7`）

逐点 SE(Δrel) 区间 = **8.94–10.99%**，对 it 的线性斜率 = **−0.017pp/it** ⇒ 每局方差在 it5–35 上
**不随训练时长漂**：把 N 表外推到 it40/60/80 成立；反过来说，**跑更久不买到功效**（功效只由
「局数 × 评估点数」决定）。⚠ 超出 it35 属外推：语料只到 it35，且尾部仍在训（漂移未收敛）。

自漂诊断（每个评估点必报；配对差消掉它的**均值**，不消它的方差）——本轮独立复算与 §65 逐点吻合：

| it | a0 rA2% | a0 自漂% | a1 rA2% | a1 自漂% | 配对 Δrel% |
|---|---|---|---|---|---|
| 5 | 6.167 | +8.9 | 5.039 | −11.0 | −18.29 |
| 10 | 6.548 | +15.6 | 6.155 | +8.7 | −6.01 |
| 15 | 7.621 | **+34.6** | 5.596 | −1.2 | −26.57 |
| 20 | 7.102 | +25.4 | 6.723 | +18.7 | −5.34 |
| 25 | 6.053 | +6.9 | 5.743 | +1.4 | −5.12 |
| 30 | 6.887 | +21.6 | 6.649 | +17.4 | −3.46 |
| 35 | 6.601 | +16.5 | 5.729 | +1.1 | −13.21 |

（it0 基线 a0 rA2 = 5.664%；a0 自漂列 = §65「控制臂自漂」表，逐点相同 ⇒ 两处口径互证。）

### ② 控制臂漂移的处置：按共模消

it20 三臂相对**各自 it0** 的自漂 = A0 +25.4% / A1 +18.7% / A2 +24.0%（绝对 +1.44pp），而配对差只剩
**−0.379pp（−5.34%）** ⇒ 共模被消掉 **3.8×** 于效应本身，「奖励起效」与「训练自身推高在线暴露」在
**配对差**这个量上可分。故：

- 主终点**保持同 iter 同 seed 配对差**（对照臂 = 同时训练的零奖励臂）；漂移由「判无效的理由」降为
  **每个评估点必报的诊断量**（不再当硬闸——它不构成配对差估计量的偏倚，只放大方差）。
- **否决换锚**：唯一不漂的锚是冻结 bc（不训练）⇒ 把「训练本身」与「税」混成一个量；bc 只留作跨实验
  的水平尺。**否决压轮数**：对照臂 it5 就已 +8.9%（6.167% vs it0 5.664%），it15 起显著（+34.6%，
  p=0.0017）⇒ 不存在「训练已动而漂移小于绿线」的窗口。

### ③ 不按「lane 项占回报 5%」重锚

- **单位纠正**：本族锚法是 `wLane = f × killEV / rateA1`（plan `flanking-reward` Q5 写的是「5–10%
  **killEV**」）；Wave 1 取 f = 3.6% killEV（缺口从 2.88× 修正到 1.45× 后 f = 7.5% × 32%/65.3%）。
  「lane 项占**总回报** 1.53%」是 A2 事后诊断用的量（证明 0.40/局不可能驱动 −12.5pp），**不是锚**。
  照后者重锚 ⇒ wA1 127→420（3.3×）——把两个不同单位的数当同一把尺（5% killEV ⇒ wA1 176 / wA2 9.8；
  5% 总回报 ⇒ 417 / 23）。
- **重锚 = 奖励语义变更**（§15.5）：与「修功效」「换几何」同时改就破坏单变量纪律，而 Wave 2 的全部
  价值恰是第一次在够尺子下重测。
- **「剂量太小」没有证据 → 已被 ⑤ 重判**：原话的支撑是「量不出」（单点 SE ≈ 9.4%），而把尾巴/全点
  合并后 A1 的效应**量得出**（全 7 点均值 −11.1%，p₁ = 0.001）⇒ 该免责不再成立，改判为「本剂量给的
  效应只有绿线的 ~0.7×」。f = 3.6% 仍是既定锚点（改它 = 语义变更 + 破坏单变量纪律），但 ③ 今后要
  靠**正面论证**（「−11% 在 3.6% 剂量下就是预期工作点」）站住，不能再说「测不出来」。
- **将来若重锚**：只走预注册括号（课程头注冻结 f = 3.3 / 4.0 / 7.5% ⇒ wA1 116 / 141 / 265）；且必须
  先统一「plan Q5 的 5–10% killEV」与「课程括号 3.3–7.5%」这两套**不重叠**的数。

### ④ 几何只留 A1

- A1（`onLaneMoveTicks`，稀疏·尖锐）：7 点配对差均值 −11.1%、两点过绿线（it5 −18.29% p=0.029 /
  it15 −26.57% p=0.0025），**守卫全未破**。
- A2（`onLaneTicks`，稠密·钝）：四点三点符号错（+4.24 / +7.26 / −18.84 / +6.15）**且**破三条守卫
  （pass −6.96% / dmg +18.22% t=+2.39 / kills −6.47% t=−2.27）⇒ **有伤害迹象、无效果迹象**。
- 判：Wave 2 = **零臂 + A1 几何**两臂（答主问题的最小设计；臂数 3→2 对冲判据段 200→768 的成本）；
  A2 形状退为**档案对照**，不废除。
- D9「正对来袭炮弹」豁免**暂不加**：它要新的 metrics 列（新 instrumentation + 版本号 + 四处硬编码锚），
  而现在**没有**「税在罚真躲弹」的证据——holdFire 守卫未塌（10.53 → 13.53/局，vs A0 it35 +6.2%，
  t=+0.50）。等看到「有效果但同时罚到真架枪」，再按 `threat-lane-reward.md` §11.5 的
  「豁免必须挂 **outcome**（威胁已被消除），不能挂 **posture**（我正看着它）」补。

### Wave 2 开工闸

① 课程头注冻结「判据 = 尾巴 3 点均值 × 200 局/点 + 池外新 seed0 + 配对止损」（与 ② 同一个参照物）
并把上表的 MDE 列写成**每条线自己的阈值**（四条「非劣」必须先给数字）；② 新 `--out`/`--traj`/
`paired_rotate_seed`（§15.1/§15.5）；③ 草稿过 `load_course + validate_reward` 后**由人在控制台开课**
（agent 不开训）。

⚠ 本节的数出自 `tools/paired_power.py`（已落盘 + 单测 + 对账）。仍未落盘的部分：Wave 2 的课程草稿
（`h4-lane-b*`）与「池外新 seed0」的具体取值——**在开训前**必须写完并冻进课程头注。

### ⑤ Wave 1 三腿按新判据回填（`paired_power.py` §9，问「结论会不会变」）

把 ①②③④ 用的那把尺子（尾巴 3 点均值 / K 点合并）**回填到 Wave 1 自己的三腿上**：

| 腿 | 量 | 尾巴 K=3 均值 | 全点均值 | 旧口径单点 it20 |
|---|---|---|---|---|
| A0 零奖励（对照） | 自漂 vs it0 | **+15.0%** | +18.5%（7 点） | +25.4% |
| A1 移动税 127（vs A0 配对） | Δrel rA2 | −7.26%（p₁ 0.097） | **−11.14%（p₁ 0.001）** | −5.34%（p₁ 0.275） |
| A2 在线税 7.0（vs A0 配对） | Δrel rA2 | −1.81%（p₁ 0.373） | −0.29%（4 点） | +6.15%（p₁ 0.736） |

（A1 尾巴 = it25/30/35、全点 = it5–35；A2 语料止 it20 ⇒ 尾巴 = it10/15/20、全点 = it5–20。绿线 = |Δrel| ≥ 16%
且单侧 p₁ < 0.05；旧口径 = §65 用的 it20 单点。逐局复算，与 §65 归档逐点一致。）

1. **主终点判语不变**：没有任何一条线达到绿线。A1 尾巴 3 点 95% CI = [−18.22%, +3.69%]（下沿已探到
   绿线、点估计没到；全点均值 −11.14% ≈ 绿线的 70%）；A2 两条口径都 ≈ 0（符号都不稳定）。
2. **但「无效」这个标签要改**——§65 判 uninformative 的三条理由逐条重审：
   - ① 「控制臂自漂 ≥ 目标效应」：漂移的**均值**被配对差消掉（§7 实测消 3.8×），且已按 ② 定案 ⇒
     不再是「答不了」的理由。**A0 自己的尾巴漂移 = +15.0%，与绿线 16% 同量级**——这是「控制臂无效」
     的量化版本，也说明答不了问题的那个口径是**未配对比较**，不是配对的。
   - ② 「功效不足（MDE 17.7%@400 > 16%）」：**已不成立**——新判据 MDE(80%) = 15.66% ≤ 绿线 16%。
   - ③ 「一条腿被假阳性掐掉」：假阳性判语**维持**（§5 的 pass MDE(200) = 9.8pp 是第四条独立支持）。
   ⇒ 三条里两条消失、一条维持 ⇒ **Wave 1 从「答不了」变成「答了：效应真实但幅度不够」**。
3. **加局数救不了绿线**：绿线要 16%，而 A1 的点估计只有 7.3%（尾巴）/ 11.1%（全点）——加局只收紧
   CI、不动点估计。反过来说，要把「没到 16%」从「没证据」升级成「**已证实不到 16%**」（CI 下沿抬到
   −16% 以上）需 SE ≤ 4.46% ⇒ ≈ **1.57× 局数（≈ 315 局/点 × 3 点 ≈ 945 局）**。要够绿只能**动剂量**。
   **→ 已做**（§67 补评估：7 点各 +300 局，合并 500 局/点）⇒ 尾巴 3 点 CI = [−14.84%, −2.21%]：
   「不到绿线」**已证实**、「效应可靠为正」也成立；剂量推论 = 需 ≈1.88× ⇒ 只剩 7.5% 档。
4. **连带（已记进 DECISIONS 的 ③ 修订）**：新判据把 A1 的效应从「量不出」变成「量得出」（全点均值
   −11.14%，p₁ = 0.001）⇒ ③（不重锚）里那句「剂量太小无证据」的免责失效。③ 本身**不推翻**：f = 3.6%
   是既定锚点，改它 = 奖励语义变更 + 破坏单变量纪律；但 ③ 现在要靠正面论证站住。

---

## §65 h4-lane Wave 1 三臂收官：判**无效**（控制臂自漂 ≥ 目标效应 + 功效不足）；A2 的 ABORT 判**假阳性**（2026-09-30）

> 课程 `nn-training/curricula/h4-lane-a{0,1,2}.jsonc` · 决策 `DECISIONS.md` §2026-09-30-h4-lane-wave1-verdict ·
> 上游 E0/E1a/E1b 见 `docs/nn/threat-lane-reward.md`、`plan/flanking-reward.plan.md`。

**一句话**：想问「给『站在敌人枪口下』扣分，AI 会不会学乖」，**没答上来**——因为零奖励的对照臂 A0 自己在
同一指标上漂了 16–35%（≥ 要检的 16% 绿线），而 200/400 局的尺子只能分辨 25%/17.7%。

### 三臂设计与指纹

| 臂 | 尾部奖励项 | `formula_hash` | 跑到 | 收尾 |
|---|---|---|---|---|
| A0 零臂 | 无 lane 项（v4 包逐字） | `cbe36ea1ade88cb5` | it40（eval 止 it35） | 正常收官 |
| A1 移动税 | `- wLane*onLaneMoveTicks/(ticks+1)`，wLane=127 | `f1c27b5b55c7038b` | it41 | 正常收官（it41 `kickstart_burn` streak=1） |
| A2 在线税 | `- wLane*onLaneTicks/(ticks+1)`，wLane=7.0 | `0b6ee0e69afe4abe` | it21 | **`gate_verdict: ABORT`** |

三臂共同：bc = `h4-stop.it60`（`nn-training/weights/h4-stop-best/h4-stop.it60.best.json`）· 关卡 `ladder-c04`
（`count 4` / `max_ticks 3300`）· `paired_rotate_seed 20260930` · iters 40 / max_hours 4 / workers 8 ·
lr 0.0005 → 0.00025（`until_iter 25`）· 200 局 × stage 2000 × seed 860001–860200 × `eval_every 5`。

### 口径（与锚定义一致）

主终点 **rA2 = E[onLaneTicks/(ticks+1)]**（**每局率的均值**，非 tick 加权比值），A1 的专属终点
**rA1 = E[onLaneMoveTicks/(ticks+1)]**，A1 洞守卫 **静止∧在线 = rA2 − rA1**。两种口径都算了，结论同向；
tick 加权口径 MDE 同（25.1% / 17.7%）。

**it0 基线**（h4-stop.it60 @ ladder-c04，860001×200，与 `tmp/h4-stop/eval_log.jsonl` it60 逐位一致）：
pass 86.0%（172/200）· dmg/局 89.2 · 零伤 41.0% · kills/局 3.695 · shots/局 20.1 · cellsVisited 64.3 ·
ticks/局 1405 · stuckTicks 167.4 · timeout 0/200 · rA2 **5.664%** · rA1 **0.314%** ·
onLaneHoldFireTicks 10.53/局 · onLaneExemptTicks 3.85/局 · 静止∧在线 **5.350%**。

### 主终点逐点结果（配对同 seed，单侧备择「下降」，绿线 Δrel ≤ −16% ∧ p < 0.05）

| it | A0 rA2 | A1 rA2 | A1 Δrel | A1 p₁ | A2 rA2 | A2 Δrel | A2 p₁ | 机制绿 |
|---|---|---|---|---|---|---|---|---|
| 5 | 6.167% | 5.039% | −18.29% | **0.029** | 6.429% | +4.24% | 0.70 | A1 ✅ |
| 10 | 6.548% | 6.155% | −6.01% | 0.29 | 7.024% | +7.26% | 0.77 | ✗ |
| 15 | 7.621% | 5.596% | −26.57% | **0.0025** | 6.185% | −18.84% | **0.023** | 两臂 ✅ |
| 20 | 7.102% | 6.723% | **−5.34%** | **0.275** | 7.539% | **+6.15%** | 0.74 | **✗** |
| 25 | 6.053% | 5.743% | −5.12% | 0.30 | — | — | — | ✗ |
| 30 | 6.887% | 6.649% | −3.46% | 0.37 | — | — | — | ✗ |
| 35 | 6.601% | 5.729% | −13.21% | 0.081 | — | — | — | ✗ |
| 40 | —（A0 无 it40） | 6.661% | +0.91%\* | 0.54 | — | — | — | ✗ |

\* ref = A0 it35。⇒ A1 方向正确但不稳（7 点均值 −11.1% / 中位 −6.0%，两点绿、五点不过），**共同终点 it20
不达标**；A2 四点三点符号错。

### 控制臂自漂（致命项，ref = A0 it0，配对同 seed）

| it | 10 | 15 | 20 | 30 | 35 |
|---|---|---|---|---|---|
| A0 自身 Δrel | +15.6% | **+34.6%** | **+25.4%** | **+21.6%** | +16.5% |
| p(上升) | 0.069 | **0.0017** | **0.012** | **0.018** | 0.054 |
| A0 通过率 | 82.0% | 73.0% | 79.0% | 79.0% | 82.5% |

**零 lane 奖励的臂自己涨了 16–35%（≥ 16% 绿线）且通过率掉 3.5–13.0pp。** 三臂相对各自 it0 的涨幅同阶
（A0 +25.4% / A1 +18.7% / A2 +24.0% @ it20），说明这是「训练本身 + bc 锚衰减把在线暴露推高」，奖励只是
在跟上升趋势拔河。

### 功效（实测配对差 sd 反算，MDE 80% 双侧）

| N | 每局率均值口径 | tick 加权口径 |
|---|---|---|
| 200 | **25.0%** | **25.1%** |
| 400 | **17.7%** | **17.7%** |
| 800 | — | 12.5% |

⇒ **16% 绿线落在 MDE 之下**：即使照预注册补跑 400 局也答不了。预注册的「400 → 12.8%」误用单臂 sd（7.01pp）
而配对差 sd ≈ 9.0–10.2pp（本实验第四处口径错误）。
**→ 这组数已被 §66 用逐局行复算（逐点一致），并给出口径归属（= it20 的 SE × √N）与 N/K 表——以此为准。**

### A2 的 ABORT 诊断（机制无效 还是 剂量歪？——**都不是主因**）

- **优化侧无崩**：三臂 kl 0.011–0.020（cap 0.2）· entropy 0.49–0.63 · value 0.25–0.42 · policy gnorm
  ~1e-4–8e-3 **同带宽**，无 KL 尖峰 / 无熵塌 / 无 NaN ⇒ 排除「剂量歪 → 优化发散」。
- **剂量占回报 1.5%**：`+wKill 3.0×3.695=+11.09 · +wHit 0.6×~7.0=+4.2 · +wWin 2.0×0.860=+1.72 ·
  −wDmg 0.03×89.2=−2.68 · −wShot 0.05×20.1=−1.01 · +wExplore 0.2×64.3=+12.86 · −wLane 0.40`，合计 ≈ 26.2/局
  ⇒ lane 项 **= 1.53%**。清零在线率也只值 +1.5% 回报 ⇒ 原理上无法驱动 −12.5pp 胜率。
- **A0 走过同一段坑**：A0 it15 = **73.0%**（低于 A2 收官 73.5%）且 burn streak 到过 **2**（it16=73.0 /
  it21=79.0），靠 it26=81.0 清零 ⇒ `连续 3 点低于固定基线 5pp` 在零奖励臂上假阳性率过高，**ABORT 是
  评估网格 × streak 规则的 cadence artifact**。
- **A2 的真实退化很小且不稳**：训练 rollout 同 iter 配对 Δ = −3.07pp（t=−2.77，n=21），**剔除 it8(−14.3) /
  it14(−14.0) 两个跳变后只剩 −1.45pp**；评估端点配对 Δ：it5 **+0.00** / it10 −5.50 / it15 **+5.00** /
  it20 −5.50（符号翻转）。旁证：kickstart 系数同 iter 下 A2 (0.14) > A1 (0.12) > A0 (0.06) ⇒ 三臂确在分头走。
- **被税量没降**：A2 的 rA2 vs A0 = +4.24 / +7.26 / −18.84 / +6.15（均值 ≈ 0）⇒ 奖励没生效，也没有反效果
  的因果证据。

### 守卫表（it20，配对 vs A0 同 iter）

| 指标 | A0 | A1 | A2 |
|---|---|---|---|
| 静止∧在线率（A1 洞守卫，要求不升） | 6.72% | −5.7%（t=−0.64）✅ | +5.6% |
| onLaneHoldFireTicks/局（要求不塌 −30%） | 12.34 | +15.6% ✅ | +9.9% ✅ |
| 通过率 | 79.0% | +3.8% | **−6.96%** |
| 承伤/局 | 99.2 | +11.4% | **+18.22%（t=+2.39）** |
| 击杀/局 | 3.555 | +0.7% | **−6.47%（t=−2.27）** |
| timeout | 0% | ~0.02%（全 4800 局仅 1 局 `max_ticks`） | ~0.02% |

A1 守卫全未破（洞没长大、holdFire 没塌）；A2 破了通过率/承伤/击杀三条。

### 配对立证

三臂 it1 rollout **逐位一致**（`samples=24626` / `ticks=245167` / `{stage_clear 140, lives_exhausted 40}`），
it2 起才分叉 ⇒ 共同起点 + 共同语料成立（`paired_rotate_seed` 生效）。三臂超参同源：A2 尾段 manifest 显示
`lr 0.0005 / kl 0.02 / ref_fp=it0` 只是因为尾段停在 **it21（`until_iter 25` 之前）**，A0/A1 尾段已在 it38–41
（之后）——日程边界，**非臂差异**。

### 判决与未决

**Wave 1 = 无效（uninformative），不进 Wave 2 剂量扫描。** 不是「机制被否掉」，而是**本次实验不具备回答
能力**：控制臂无效（自漂 ≥ 目标效应）+ 功效不足（MDE 17.7%@400 > 16%）+ 一条腿被假阳性掐掉。被否决：
① 「A2 剂量歪导致崩」（优化同带宽、剂量占 1.5%）；② 「穿越税路线关闭」（A1 方向正确且守卫未破，功效不足
不得当判死）；③ 「立刻重开 A2 补满 40 轮」（跑满也答不了主问题）；④ 「照预注册补跑 400 局」（MDE 17.7%）。

**未决（用户拍板）**：① 止损规则修法（改配对差判据 / streak 3→4–5 / 加 kl·entropy 条件）；② 控制臂漂移
的处置（换锚 / 同臂前后对照 / 压缩轮数）；③ 是否按「lane 项占回报 5%」重锚（wA2 ≈ 23、wA1 ≈ 420；10%
⇒ 46 / 840）——属奖励语义变更，走新实验（新 `--out`/`--traj`/`paired_rotate_seed`）；④ Wave 2 几何选择
（保留 A1 稀疏·尖锐几何，A2 稠密·钝几何退为对照）。

**→ 四项已全部定案（2026-09-30）**：① §2026-09-30-goalnn-kickstart-burn-paired；②③④
§2026-09-30-goalnn-wave2-design（推导、功效复算与 N 表 → 本节 **§66**）。

**→ 同日回填修订**：上面那句「**Wave 1 = 无效**」已按新判据（尾巴 3 点 / K 点合并）重审 ⇒ ① 主终点判语
**不变**（仍没到绿线）；② 但「无效」改判为「**答了、答案不够绿**」（三条理由里「功效不足」被 15.66% ≤ 16%
顶掉、「控制臂自漂」降为共模诊断量，只剩「一条腿被假阳性掐掉」维持）。逐局复算 → §66 ⑤。

**→ 补评估收口（§67）**：7 个评估点各补 300 局（只评估、不重训）后，尾巴 3 点 Δrel = **−8.52%**
（95% CI [−14.84%, −2.21%]）⇒ 「**不到绿线已证实**」+「**效应可靠为正**」⇒ 本节的「无效」判语**正式作废**，
Wave 1 的结论定为「答了：f = 3.6% 这档不够绿」，剂量被证据指到 f = 7.5% 档。

⚠ **本节的探针与判决脚本均为 `tmp/` 一次性产物：未落盘、无单测、未独立 review ⇒ reported 级**；本文引用
的数字在进 plan / 门 / 硬判据前必须落盘 + 独立复算（§58/§60/§64 同款教训）。

---

## §64 metrics v9 落地：命中方位 5 列 + 穿越税 4 列；`threatTicks` 谓词**原地改定义**（2026-09-29）

- **交付**：`METRICS_VERSION 8→9`、行宽 `45→54`（`tests/export-rl-rollout-metrics.test.ts` /
  `reward_library.py` / `tests/state-init.test.ts` / `test_reward_golden.py` 四处硬编码锚点
  同步）。新列：`backHits/sideHits/frontHitsExempt/farHits/geoFallback`（idx45–49）＋
  `onLaneTicks/onLaneExemptTicks/onLaneMoveTicks/onLaneHoldFireTicks`（idx50–53）。
  **公式一个字没动**（无 wGeo*/wMuzzle*）——列先行、价后议（plan §0）。
- **`threatTicks` 谓词**（§60 的发现落地）：12px→**19px**（`TANK/2 + BULLET/2`）、
  **去半径上限**、**判墙体遮挡**（`TileMap.blocksBullet` 沿源自己的轴 raycast）。
  ⚠ **本条否决 §60 的「新增 `threatTicks2` 并存」建议**（§6.3 显式记录）：并存 = 两个
  近义列同时供给，谁立法谁挨近义列污染，且 §60 自己说历史腿读数「偏低」——留一个已知
  偏低的列在 schema 里只会被后人误引；改名/新列并不能让旧读数重新可比（旧谓词下逐 tick
  状态已丢，**复算本来就不可能**）。⇒ 原地改 + **祖父条款**（L1/L1d2/L2b/dodge-l3 的
  「机制零位移」verdict 维持原判，但标注口径断代；l2a 用 `dangerTicks`，不受影响）。
- **爆炸半径不止 metrics（评审 B3）**：`inThreatLane` 同时是**决策门**输入
  （`decision-gate.ts::threatOnsetEdge` → `decisionDue` 的 threat-ONSET rung，八处调用含
  部署链 `policy-input.ts`）与 `obs-encoder.ts::decisionTick` 的 condition 4 ⇒ 开了
  `decision_events` 的课（`h5e-events.jsonc`，**草稿待开训**）其决策点集合随之变化。
  **处置（用户拍板）**：接受并记录（该课未开训、无旧 shard ⇒ 无需断代）；**已训过**的
  `decision_events` 课再动此谓词必须走新 `--out/--traj`。
- **语料身份缺口（评审 B2，已核）**：`corpus_identity_fp` 的 payload =
  `reward.model_dump()` + env/schema（`config.py:329-347,366-368`）——**不含任何 metrics
  列/版本** ⇒ 同课同 `it{it}` 下旧谓词 shard 与 v9 shard 血缘相同、D14 不拒收。
  **处置**：本刀不开训练腿（`bun run check` 绿即交付），需要开腿时按新实验处理
  （新 `--out/--traj`，或照 `move_label_semantics` 先例把语义标签无条件写进 payload）。
- **两处引擎事实（复核后写进代码注释，别当「豁免/远杀」的想当然）**：
  ① `farHits` **不是**「非瞄准份额」的全量——地雷/牺牲等爆炸类击杀**不推 `enemy_hit`**
  （全仓唯一推点 = `SimulationCombat.bulletHitsTank`）⇒ 本列只覆盖「开火后目标自己走进
  弹道」的流弹；② `freezeTimer > 0` **不是无敌**（只停敌方 AI 决策与移动，
  `TacticalIntelligence.update` 提前 return、`SimulationCombat` 清 vx/vy——**在飞敌弹照飞**），
  只有 `player.shieldTimer > 0` 是真无敌 ⇒ `*Exempt` 列是**定价假设**，不是「物理打不到」。
- **证据（不是承诺）**：`reward golden` 与 HEAD **逐位相同**（64 例、`rewardDiff=0`，
  仅 metrics 行各加 9 个尾列）——双证「公式未动」；`freeze:check` **绿**
  （`c2c25cdb…` 未变 ⇒ 事件加字段不进 det 签名，`tickHash` 不含事件）；
  `bun run check` 2264 pass / 0 fail；nn py 门禁 3339 passed。
- **口径断代的连带**：三个旧带宽镜像（dodge-l0 / simulation-runner / decision-trace）
  与 `tools/eval/idle-rate.ts` 读的仍是新谓词（前者自实现旧 12px，后者 import 本谓词）——
  镜像**冻结不追**（它们各有自己的单测钉着旧值），但引用其读数时必须写明口径（plan §2 M5）。
- 全文 → `plan/geo-threat-instrumentation.plan.md`（含评审逐条处置）；审计 →
  `docs/geo-threat-audit.md`；规则 → `DECISIONS.md` §2026-09-29-goalnn-metrics-v9。

---

## §63 通道 2 最终处置：有条件封存，不埋（2026-09-28）

- 证据状态：因果成立（Q2 领先 4.9–13×）、差分存在（11.16% vs 3.77%）、剂量无锚
  （band/半径/冻住守卫全开放）、处方全带坑（罚站立打不中＋误伤架枪；纯移动罚开
  冻住后门；豁免只剩正对炮弹）。
- 处置：**不进激励函数**（现阶段）。人话：四个先辈（L1/L1d2/L2a/L2b）＋h5a 否决
  在前，同族第五次立法的举证责任在提案方；且通道 1 在效果量（2× 伤害梯度＋84%
  revealed preference）、干净度（无 perverse 记录）、信用友好（击杀边触发）三项
  全胜——有限腿位先给通道 1。
- 重开条件（二选一，先到先开）：① 通道 1 毕业后残余伤害仍 lane-shaped
  （lane-conditioned dmg 相对人类仍高 ⇒ 补刀位成立）；② 剂量＋半径＋冻住守卫
  全 pin 成数字（非区间）且 hold-fire 反证门同稿。缺一维持封存。
- Q 类数字维持 reported（探针未落盘）；本节是处置 verdict，非新证据。

---

## §62 threat-lane 第二轮裁决：火账了结，存活形态有个新洞（2026-09-28）

- **火账了结**：三源收敛 12–17 shots/千tick（resim 12.4/12.7＋生产 eval 15.6 实测＋
  机制上限约 12–38 随星级：1300ms/16.67ms 基周期＋3 发并存）——双方都顶着天花板，
  量上无行为差可定价。“119–275”退役（§29 系 firing-flag tick 或/百误标千，本轮起禁引；
  若有 plan/文档引用，一并修正）。推论：“降开火税”死，“开火奖”也死（顶上加钱无意义）；
  活口只剩 **timing**（持枪 74% vs 2.5%），与 D5 一致。
- **D7/并集/D9 接受**：dwell 1.4–1.8× × 相遇 2× ≈ 2.96× 自洽漂亮，per-tick 计价接受；
  并集≈muzzle 接受（注：其 muzzle 无距离上限 vs 生产 6 格——立法半径待定，Q1 子项）；
  正对炮弹留/正对敌车删接受；“豁免挂 outcome”升为通用方法（同族：贴边、持枪）。
- **§11.5 新洞（toll-evasion freeze）**：只罚“移动中在线” ⇒ 站着不动免单 ⇒
  教冻住。两个补法二选一：① 全在线 tick 计价（动静同价，靠 3.77% vs 11.16% 的
  差分驱动＋持枪率反证门兜底）；② 移动计价＋静止熔断（连续静止在线超 N 即转移动计，
  N 从 dwell 取）。补好前，“存活形态”≠“可立法形态”。
- Q1 仍开放（剂量＋半径），Q2/Q3/Q4 维持。**本轮无 DECISIONS**（证据轮；对方亦明确）。

---

## §61 resim 落定一半：Q2 通过，处方换成穿越，另附开火量反假说（2026-09-28）

- D1–D4（reported，脚本在盘未审）：19px 带人类/NN 3.77%/11.16%（漏判 2.4–2.6×，
  低于语料版 4.3×）；bullet 分支 0.53%（非主因）；逐 tick 剂量人类 212.9×/NN 324.6×；
  领先量 k=1..10 从 13.0× 衰到 6.0×（5 连在线→后 10 拍 8.80×）——Q2 通过，
  定义性成分已剥离，机理（先瞄准后弹到，10–30 tick）成立。
- D5（关键）：在线静止中开火人类 74% vs NN 2.5%；NN 在线 97.2% 在移动，
  静止只占全部 tick 0.31%。“罚静止”打不中（NN 没那个行为）且打错（人类静止是架枪）。
  wHold 类（罚站位）连带埋了——与 §58 口径一致，证据升级。
- **待澄清**：on19（11.16%）≠ muzzle（3.75%）＋bullet（0.53%）之和——并集/分母/
  半径口径需交代，否则剂量无从谈起。
- **反假说（开火量，待数据）**：NN 在线几乎不开火（2.5%）——到底是“乱开车穿弹道”，
  还是“开火太少没压制”？`wShot −0.05/发` 一直在罚开火，人类 119–275 发/千tick。
  要 NN 的 shots/千tick（同 61 seed）＋ dwell-per-entry 分布（人类穿越一次几拍 vs NN），
  否则“穿越罚”与“开火奖”分不清主次。数据请求已发，不先立法。
- **处置**：通道 2 原处方（罚静止）死；穿越罚是候选（需 dwell＋开火量两数齐）；
  落盘范围先收敛到**谓词本省**（body-aware lane 检查进共享工具＋单测），driver
  暂留 tmp。本轮无 DECISIONS（Q2/分解是证据，不是规则）。

---

## §60 威胁线负激励：2×2 身体让生产 threatTicks 漏判一半，逐 tick 剂量 10×（2026-09-28）

- **报告全文**：`docs/nn/threat-lane-reward.md`（可外发评审）。以下为账本摘要。
- **纠错 §59 通道 2 三处**：① 「人类 1.20%」是窄口径（精确同行列 `dy===0`），
  与 `_georesim.ts` 同源不可作基线——坦克 2×2，该判据漏一整圈；② 「3.4×」同期对齐
  （NN `aliveTicks` 中位 1328 vs 人类 5260）后为 **2.08×**，未复现 3.4×；③ 「4% 量级」
  这个剂量锚建立在漏判一半的谓词上，分母本身错。
- **新发现（影响生产代码）**：`TANK=32px` 半宽=1 格、`BULLET=6px`，能打中的判据是
  `|dy|<19px≈1.19 格`，而 `danger-metrics.ts:33` 用 `THREAT_ALIGN_BAND=0.75 CELL(12px)`
  ⇒ **中心线差一行的炮弹全漏**。人类语料三档实测：band0 1.90% / band0.75 4.07% /
  band1 **8.19%**（被漏掉的那部分扛 **55.6%** 伤害）。⇒ **所有历史腿 `threatTicks` 偏低**。
  **建议不改编 `THREAT_ALIGN_BAND`**（v8 冻结，改则历史不可比，违 §15.5），**新增 `threatTicks2`** 并存。
  `x20-dodge-l1/l2a/l3` 判负**不受影响**（l2a 机制指标是 `dangerTicks=hpRatio<0.4`，不涉对齐带）。
- **真信号（逐 tick，非按局）**：按局相关仅 −0.03（被 `corr(aliveTicks,dmg)=+0.49` 混淆），
  逐 tick 为 `P(挨打|在线)/P(挨打|安全)`：NN **10.05×**、人类 **12.95×**；在线占 4~5% 时间
  扛 32% 伤害。**但含定义性成分**（中弹那一 tick 必然同行列），**领先量检验未做**。
- **反向证据**：leaveRate（20tick 内离开）NN 在线上 0.8177 vs 对照 0.7690（lift 仅 +0.0487，
  「已会走，无事可教」）；**人类 lift = −0.1398**（在线比平时更不动，疑为架枪/卡位主动战术）
  ⇒ 罚「在线」可能罚掉人类正牌打法，**perverse 的具体形态**。选择偏倚未排除。
- **豁免现状**：`freeze/shield` 在 `danger-metrics.ts` 中**无任何实现**（grep 为空），
  §59 所称「已实现」仅存在于 tmp 脚本；生产/奖励路径为零改动。
- **本轮 6 次错全出自未入库一次性脚本**（加法 vs 位域解码、敌车 box 未去重、累加器分母、
  统计量用错、shell 判断误嵌 `if(!aligned)`、暴露衰减假设反了）⇒ 全部数字 **reported 级**，
  落盘+独立 review 前不得进 plan/门。详见报告 §6 撤回清单。
- **待议 → 已裁决**，逐条见下方「独立裁决追补」。
- **独立裁决追补（2026-09-28，源码事实全验实）**：
  `TANK=32px`/`BULLET=6px`/`BAND=0.75CELL`/`threatTicks` 双分支并集/freeze-shield
  零实现——五项全对（速度不变量现住 `config/combat.ts`，constants 只剩注释指针，
  引用 hygiene 级别）。
  ① §3 三纠正照单全收，另补对称一条：窄口径同样污染**我方** muzzle 数
  （4.05/1.20 同族），§59 的灰区一并加星；② §4 加列提案备选（不定案：metrics 改动
  要有主有测试，本轮只到“不碰旧带”）；Q4 维持（另加未来门设计注：策略可贴 13–19px
  带边走，威胁读数 flatline 而真危险下降——未验证，但用 threat 作机制门须先声明此对抗）；
  ③ §5 方向接受，Q2 为剂量前置必要条件（设计：t+1..t+5 在线→t+10 挨打＋同时相位
  非在线对照，预注册）；④ §5.4 是全报告最重的一条，处置升级：先**分解**
  （在线静止时是否在开火——开火即架枪证据，沉默即被困，现有 shard 可算，免 resim），
  再谈 Q3；Q3 的“正激励配平”预警：付钱让人站弹道＝B0 对称死翻版，设计即配三反证，
  否则不许出 spec；⑤ Q1 答：三个都不接受——band 未定＋bullet 分支未测＋领先量未做
  之前，任何剂量（含“半剂量”）都是盲定；⑥ 通道 2 状态从“灰区”改为
  **on-hold**（Q2＋持枪分解双前置），shell 维持死刑。
  对方 Q 类数字维持 reported（脚本已删）；我方 shell/muzzle 数维持 reported
  （脚本在盘 `tmp/_georesim*.ts` 可 review，未落地）。本轮无 DECISIONS
  （方法教训已由 `§2026-09-28-goalnn-gate-baseline-8` 覆盖）。
- **resim 定案（2026-09-28，双前置跑完；报告 `docs/nn/threat-lane-reward.md` §10）**：
  62 probe 重放（**tickHash 62/62 全过，0 skip**）× 61 seed NN，单一判据（19px 真实 px、逐 tick、
  freeze/shield 豁免）。
  - **Q2 因果前置：通过**。领先量检验 1–10 tick 保持 **13.0×→6.0×**（人）/ **15.7×→4.9×**（NN），
    **未塌向 1.0** ⇒ 非「结果即定义」。机理：**瞄准先于开火**（muzzle 分支驱动，3.75%/11.13%）。
  - **Q3 分解：完成，结论为否**。在线时静止帧里**人类 74.0% 在开火架枪**（2016/2725）；
    **NN 暴露 97.2% 是移动中穿过**，静止仅占全部 tick **0.31%**、其中开火 2.5%。
    ⇒ **「罚站立」对 NN 是空操作，却精准打掉人类架枪**——原处方无效。
  - **顺带补齐**：band 定死 **19px**（生产 12px 漏 **人 2.57×/NN 2.44×**）；
    **bullet 分支不再是盲区**（0.53%/2.38%，占暴露 13%/21%，**非主因**）；
    NN/human 暴露差定案 **2.96×**（取代 2.08×）；剂量 **212.9×/324.6×**（取代 10×/12.95×）。
  - **建议通道 2 改判「因果成立、但原处方无效」**：若续走，惩罚对象须从「停」改为「穿越」，
    那是**路径规划**线，与停等目标无关。**不建议在此开腿。** 状态变更待用户裁决。
  - 探针 `tmp/_resim4.ts` **在 tmp 未落盘** ⇒ §10 数字仍 **reported**，不进 plan/门。
- **收过路费四前置（2026-09-28；报告 §11）**：
  - **开火量：「不敢开火」假说 REFUTED**。shots/1000tick：人 **12.4** vs NN **12.7**；
    生产 `playerShots` 交叉验证 h3/h4/h5 = **14.0–17.4**（同一口径 `bullet_fired && isPlayer`，
    `export-eval-game.ts:630`）。⇒ **降开火税 dead**，只剩收过路费。
    ⚠️ **账要清**：先前引用的「人类 **119–275** 发/千tick」**高约 10×**，与生产计数器矛盾，
    **该数退役、来源待查**；若某 plan/文档引用了它需一并修正。
  - **dwell：穿越速度无罪**。人 中位 **26**/p90 **57**；NN 中位 **36**/p90 **105**（1.4–1.8×）。
    总暴露 2.96× ≈ 撞得勤 1.98× × 停留久 1.48× ⇒ **按逐 tick 计价，不按事件**。
  - **并集口径（容斥）**：bullet 帧 **96.1%（人）/ 98.9%（NN）** 同时也在 muzzle 帧内；
    `muz+bul−both = union` 逐位对上。**union ≈ muzzle 分支**，bullet 几乎不增加覆盖。
  - **炮口对消豁免：「正对敌车」必须删**。物理前提成立（`SimulationCombat.ts:433`
    `bulletHitsBullet` 子弹可互毁），但覆盖 **人 34.5% / NN 33.6%** 在线帧 ⇒
    ①掏空奖励（只在 ~65% 暴露上生效）②**零人机区分度**（不改变 2.96× 差距）
    ③「转身看威胁」是**免费作弊位**（不移动、不交代价、不降真实危险）＝§9.3 贴边走同源
    ④按「正对+开火」豁免则覆盖 **人 16.8% vs NN 5.6%（3× 差）**＝用奖励补贴人类架枪。
    **只留「正对来袭炮弹」**（人 4.8% / NN 7.1%，真对消、覆盖小、**人机差异保留**）。
  - **方法判据（建议入方法条）**：**豁免必须挂「威胁已被消除」（outcome），
    不能挂「我正看着它」（posture）**——前者伪造成本高，后者一转身就能拿。
    与 §9.3 贴边走、§10.4 架枪分解**三条同源**。
  - **收过路费唯一存活形态（待裁决）**：罚「**移动中**处于弹道」的每一 tick。
    命中因果（Q2 通过）＋不碰架枪（按移动计时）＋打中 NN 真病（97.2% vs 76.5%，3× 差）
    ＋剂量不撞盲区。**残留风险**：同时压人类 76.5% 移动穿越（需预注册 stop-episode 下限）；
    贴边走对抗须一并声明。**未建议开腿。**

---

## §59 几何塑形 double 判决：背面奖活，炮口/炮弹罚死（2026-09-28，61 局 resim）

- 方法：三 probe zip 重放（`tmp/_georesim.ts`，tmp scratch reported 级；tickHash 保真
  全过，w3-45 照例跳过），逐 tick 敌朝向/弹道/障碍/冻结/盾/血量，击杀归因（±1 局 diff
  ＋killCount 门＋收尾 pass，20/20 对上，21 杀那局是平衡分兵）。
- **通道 1 活**：1221 杀几何 back 455（37%）/ side 575（47%）/ front 191（16%）——
  人类 84% 从侧背下手（revealed preference）；dmg/kill（±150t 窗，重叠偏差如实备注）
  back 5.9 / side 7.3 / front 11.0，单调 2× 梯度。剂量锚：back +1.0 / side +0.5 /
  front +0（≤1 kill，不喧宾；梯子预注册：it50 几何分布不动则 ×2 一次，硬顶 2.0/1.0/0）。
  机理分：这是补**信用缺口**（走位在杀前 100–500t，λ 窗外），不是补价格缺口
  （wDmg 本来就付伤钱，只是到不了位）。
- **通道 2 修订（同 seed 配对推翻 1.2% 稀疏判死）**：NN（it175）同 61 seed
  muzzle 率 **4.05%** vs 人类 1.20%（3.4×）——1.2% 是躲完的均衡值，不是环境基率；
  以人类均衡值判稀疏是口径错（`tmp/_geo-nn-it175.json`，alive-tick 口径）。
  炮弹同行列 NN 8.86% vs 人类 7.91%——基本无差，宽口径无行为信号可定价，维持死刑。
  新处置：muzzle 从“稀疏死”改“灰区待定”——4% 量级可微剂量立法（state 罚式，
  L2b 形；豁免 freeze/shield 已实现），配 perverse-watch；shell 维持死刑
  （宽＝噪声，紧＝threat 稀疏，无剂量可下）。
- 附带：59 号局 dmg=0（零伤 20 杀范本存在）；61 号局 align=0（整局无炮口线）。
- 处置：通道 1 开单变量腿（c05 实验室先转，门认 c20；走位技能 ladder 内迁移无 wait
  的密度/信用绝症）；通道 2 不开腿（muzzle 稀疏判死，shell 精度困境）。

---

## §58 wait-gate P0a 死刑：门是虚的，标签是漏的，但消融做错了对照（2026-09-28）

- **门虚（独立确认）**：“重复上一步” F1≈0.69（用 §51 已验转移矩阵现算：
  acc=0.273×0.689＋0.727×0.884＝0.831，stop P/R≈0.69/0.69；对方报 0.722，差值是
  shard 首步/边界处理，量级一致）＞ plan 门 0.60。门形同虚设成立。
- **s22 确认是后果变量**：`s[22]=stuckTicks/900`（`obs-encoder.ts:499`），停滞判定
  ＝中心格不变（`stuck-detect.ts`“停滞判定核心”，自愿停同样累加）——拿它预测停是
  同义反复，P0a 的 F1 大半是它撑的。成立。
- **但消融对照做错了**：`s[4]`＝开火冷却进度、`s[5]`＝换弹进度（`obs-encoder.ts:401,411`）——
  开火与移动独立，两者是**合法时序上下文**（很可能还是 30 维里仅有的历史信号），不是
  后果变量。与 s22 一起剔除后 F1=0.047，无法区分“标签脏”还是“把历史全砍了”。
  正确对照：**只剔 s22 重跑**；s4/s5 保留。若仍塌 ⇒ 脏实锤；若回到 ~0.4 ⇒ s4/s5 有真信号。
  “干净主动等只剩 0.8%”依赖未公开的清洗规则（何为“主动”在标签里不可观测），暂列
  reported，不引用。
- **记忆替代项保持开放**：s22 可能是唯一的时序特征——静态不可分＋时序可分的两种解释
  目前同分。wait-gate 要复活，先证“去 s22 保留历史亦不可分”，否则换记忆结构（RNN/
  帧堆叠）是更便宜的下一刀。
- **plan 处置**：`plan/wait-gate.plan.md` 状态改已否决（P0a 门虚＋标签混杂；复活条件＝
  s22-only 消融或记忆结构二选一先证）。门必须配平凡基线，见 DECISIONS 新条。
- Q 类数字（对方脚本已删）维持 reported；本轮第五次“一性脚本算术/方法”事件，
  探针入库规则不变。

---

## §57 DAgger 死刑：简单游戏不配人工大军（2026-09-28，用户裁决）

- 用户裁决：DAgger（`plan/dagger-at-c20.plan.md`）死刑。理由：c20 对熟练人类是
  简单任务（轻松过关），简单任务的解法必须便宜；需要大规模人工逐态标注的方案
  范式错误，无论理论多漂亮。plan 状态改为**已否决**（未实施，无沉没成本）。
- 连带：BC/DAgger 的人类专家路线全线收缩——不是“贵所以排后”，是“贵所以证伪”
  （简单任务 + 昂贵监督 = 方向错）。
- 替代方向（便宜约束下重排，详见回复）：① **wait-gate 二分类器**（人类 61 局现成
  标签，监督学习停/行二值判断，外挂 frozen 打架策略＋连续等待上限熔断；不重训 base，
  无 washout/吸引子；失败模式温和）② GAIL 式判别器奖励＋PPO（现成 demo，无人时，
  工程＋GPU 中等）③ 脚本合成专家（kiting/wait scripter，无限免费数据，工程数天）；
  纯规划 pivot 备注封存（弃 NN 程序，MANIFEST 不符，不开）。
- 教训：成本本身就是正确性判据——为简单任务设计昂贵方案时，先怀疑范式，不先堆资源。

---

## §56 Opening-BC E2 verdict：2 epochs 洗成常量停，打斗清零（2026-09-28）

- 训练：it175 warm-start＋open600（61/4552）＋lr 1e-3＋2 epochs；落位
  `bc-open-fuse-e2.it1.20260928-212409.json`；auto-stop 删标记已验。
- 门（§55）：开局零伤 **0.761 ≥70% ✓**；held-out `pass 0.000 / kills 0.00`
  vs it175 `0.125 / 7.62` ✗✗（打斗全毁，比底子差）；三反证全触发——通关崩
  （0 vs 12.5%）、超时冒（7.8%＞5%）、**常量停**（550 stops/game ≈ 全部决策，
  100.1/千tick；dmg 中位 214；零伤通关 0）。
- 判读：2 epochs 已把 fight 洗掉、把 stop 推成常量——P2-4 陷阱＋B0 对称死刑的
  教科书复现（§45 预注册原样命中）。开局零伤 76% 是坐出来的，不是等出来的
  （中位伤 214＋超时 7.8% 作证）。
- 后果：**E5（5 epochs）取消**——同方向更大剂量，无信息增益（单调洗，不开新腿，
  §8）。Opening-BC 此路在“轻揉”剂量下已死；更轻（1 epoch？）预期同分布，不开。
  数据：`tmp/_openprobe-e2.json`（255 局全字段，易清区，数字已落本节）。
  评估工具教训：本轮 held-out 系单进程串跑（被点名批评）；下轮起 shard 并行，
  口径 `cores-4`。

---

## §55 Opening-BC dosage fusion：开局切片轻揉（2026-09-28，待执行）

- 目标：开局别送（威胁识别/出生纪律/首接敌），靶 97% 低分局的开局段。非“学会等”
  （等只观测），非全盘通关。
- 数据（冻结）：三 probe zip（7+30+25 录像）重导，窗口 `[0,600)` tick，只剔 `tick==0`
  那一拍（已证伪 artifact；tick≥10 全是真行为，ease-in 保留）。输出新目录
  `nn-training/data/human-open600/`（原 61 局只读；新 manifest 记窗口参数；~3.5k 样本预期）。
  不用位置近似（录像在，无需每局前 60 拍方案）。
- 底子：it175（c20 开局 12.5%/7.62，h3 同场 1.2%/3.91；keep 遗产（0-mass→停读数）是嫁妆非污染，
  对照全在同一底子上比）。
- 剂量：`--resume` 装入（loader 容忍已验，value 头忽略；优化器/LR 全新），lr 1e-3，
  epochs ∈ {2,5}（两臂；60-epoch 是死刑执行器，禁超量）。其余 §32 镜像
  （batch512/mirror0.5/val0.1/value0/seed1234/ckpt10 不触发即等价关）。
- 门（开训前 pin）：主门＝开局零伤 ≥70%（人类 85.5%）**且** held-out 杀/通关不比 it175 差；
  三反证任一即停（通关崩/超时冒/常量停复现）；停率只观测（h1/h2 教训）。
- transport：控制台 BC 课直发（课程 `train.init_from`＋`auto_stop` 机制已落地：
  init 经 payload `init_weights.json`＋fp 进幂等键，worker 作 `--resume` 起点；
  跑完删标记自动停课；ingest 给工作拷贝打本课血缘戳，原语料只读）。kaggle 手工作为逃生舱保留。
- 判完不续 PPO（留存按 §52 另议）。
- 成功→谈下一步融合（残局/C 重开序列）；失败→读死因（洗掉？吸引子重现？无效应？）→
  DAgger 队形不变。

---

## §54 除等之外：gap-closer 清单与双门制（2026-09-28）

- 前提修正（用户裁定，接受）：① 人类 414000 low% 无精确数，但 c20 无基地要守、
  wave 35 局全过，“轻松过关”量级可信，gap 量级（35.5% vs 个位数）成立——雾散到不影响结论；
  ② 3 命是容错量，1 命 mastery 是努力方向（God 在崩盘切片上 low 46.9% 说明 1 命门含
  方差地板，但那是“难”，不是“别考”）。推论：**双门制**（1 命抱负门＋多命技能门，
  评估侧加法，任务侧不动）——技能信号看多命，抱负看 1 命。
- 清单（按 机制×证据×代价 排序，★推荐）：① **C 重开**（proper：小 kk＋配对＋全程
  remote，§24 三条件具足；靶 clutch 123 局 89% 可转化，未验非证伪）★；
  ② **Opening-BC 切片**（人类开局 600t 切片 1291~3520 标注样本现成，剔 pre-input null，
  配留存三件套；靶 97% 低分局的开局段）★；③ **DAgger-at-c20**（人类专家，终端，
  待工具＋人时估价）；④ **B1 信用窗**（λ/GAE/value，永恒备胎，训练侧）；⑤ ~~God 混教~~
  **已枪毙**（God 同 seed 11.5% vs 人类 100%，见 §48 追补；打架也不行，只剩诊断）；
  ⑥ **R2 事件门 c20-full**（先验弱：基线 1~4 次/局）；⑦ 投机区（threat 计数探索；
  等待-demanding rung——需 §0.2 合规审查，关卡形态疑似任务侧）。
- 排除：多命训练迁移（命数任务侧，不动）；冻住权重（35关要学新东西）。
- 排序理由：①②便宜且靶子最大（开局 97%＋残局 89%），③最正但最贵，④⑤中成本，
  ⑥⑦看运气。

---

## §53 c20 不是死路：靶子错了（等≠桥，1命≠产品，2026-09-28）

- “停是唯一的桥”不成立：人类 100% 通关 ≠ 靠等赢。“不往敌人堆里钻”唯一规则，
  横移/拉扯/后撤（全是动）也能满足。X/H 腿连“开局别送”都没直接练过（全在优化全程
  low%，开局账死时才结，信用到不了）。
- “人类水平”是雾：人类从没在 414000 上跑过 low%（7+28 局 vs 800 局）；God
  （无学习限制）在 NN 崩盘切片（275 局）上 low 46.9%——一半连 God 都过不了，那是
  环境方差（1 命＋硬 seed），不是技能缺口。先分方差和技能，再谈死路。
- 命数数学：2 命 NN low 1.6%（§20：加一条命 35.5→1.6）；产品 `ladder-c20.jsonc`
  是 **3 命**，全部 verdict 跑的是 1 命探针（`ladder-c20-lives1.jsonc`）。若产品是
  3 命，deploy 门很可能已过——先确认产品要几命，再判死刑（命数是任务侧，确认口径
  不是改口径）。
- 靶子重定：开局生存（威胁识别/出生纪律/拉扯，全是动，不用等）＋残局转化
  （clutch 123 局，89% 至少一方两命可转化）。等只是候选药之一，且是最贵的那种。
- 下一步（便宜先）：① 确认产品命数（3 命则重测 deploy 门，不开新腿）；
  ② 测人类 414000 真 low%（雾散了才知道 gap 量级，人时贵但几十局定量级）；
  ③ 开局专项（短视界生存目标＋信用窗内，训练侧辅助目标，不动任务侧）。

---

## §52 35关继续PPO：洗掉是有条件的，留存用现成三件套（2026-09-28）

- 前提纠正：H 系列证的是“从无到有学不会”（没展示⇒没信号），“从有到无会被洗”
  是外推。已有的等会不会被洗，取决于 v4 的账：等→活→多杀→赢是正收益链
  （人类天天这么赢），PPO 按回报办事，走上去没理由删。弱 rung 上等是中性漂移
  （真会被磨），硬 rung（不等就死）上等可能是正收益（被留住）。风险真实，但不是注定的。
- 三件套（全现成零件，无新机制）：① **行为地板熔断**（eval 本来就记 moveHist；
  ent_break 0.25 同款：停率/开火率塌了就停腿——价值不在留住，在把静默腐烂变成响亮停车）；
  ② **小 kk 链**（每 rung kk≈0.1＋快衰减锚上一版，缰绳当脚手架；C 腿教训的是 kk=1 太大，
  不是 kk 有毒）；③ **信用回流**（B1：farm 的钱得到得了等，PPO 才留它——B1 从
  “学会的前提”变成“留住的前提”）。
- 不要的：冻住 fused 权重（35关要学拾取/新敌种等新东西，冻住＝弃赛）；Router 分簇在后
  接住单策略平均化（plan §8 B4 既定）。
- 落地：任一 rung 开训前把三件套 pin 进课程文件（地板阈值/kk/λ），读数进日常；
  掉线即停，不做事后复盘。

---

## §51 人类停段探针：等有效，但学的是连续承诺不是单步停（2026-09-28，独立复算半验证）

- 来源：复审跑人类 61 局停段 dmg（`nn-training/data/human-x20-corpus/`），本节独立复算
  Q1＋段结构（同语料、同 s19 口径）；Q2（停段后窗口）方法未入库，转述fb标注未验证。
- **转移矩阵纠错（行标反了，真值已独立复算）**：复审报 `P(stop→stop)=0.8844 /
  P(move→stop)=0.3107 / 聚类 3.23x`——与独立复算逐位交叉命中对方的互补转移
  （0.8844＝我方 `P(move→move)`，0.3107＝我方 `P(stop→move)`，4 位小数全对），系
  条件行标反。**真值**：`P(stop→stop)=0.689 / P(move→stop)=0.116 / 边际 0.273 /
  聚类 2.53x**。“88% 还停”口号退役，改 69%。
- **反转的反转（齐次 Markov 拟合极好）**：用真 a=0.689 算 `P(≥7)=a^6=10.7%` vs
  实测 11.8%；P(≥2)=68.9% vs 63.3%；P(≥5)=22.6% vs 18.7%——全带吻合。复审那句
  “`a^(L-1)` 严重高估 47.9% vs 11.8%”用的是反了的 a，不成立；连带收回我上轮猜的
  duration-dependence。定性（粘性、非独立）反而更强：人类等待就是近似齐次粘性过程。
- **精确长度列维持原判**：对方表精确列公式系 swap（`p(1-p)^(L-1)` 实为 move 段分布；
  真值 `p^(L-1)(1-p)`），L=7 真比值是 75x（非 0.6x），L=1 是 0.5x（单段**亏损**，
  非超发）——“瞬时刹停 vs 真正等待双峰签名” evaporate，退役。
- **模式注（客观）**：连续四轮算术错（单位→读反→公式 swap→行 swap）全出自未入库一次性
  脚本——正是“探针必须入库（测试＋独立重实现）”最有力的论据。入库时由第二人独立
  review，数字进本节才升格；此前 Q 类量级一律 reported。
- **已验证**：3293 停段，中位 2 步（20tick）、p90 7 步（70tick）、max 47 步；
  ≥5 步（≥50tick）段占全部停 tick 的 **52.8%**（逐字复现）。口径注：plan §5.0 的
  null 段中位 9tick 是 tick 级录像口径（含 ≤3tick 碎段 28.3%），本节是决策级口径
  （天然左截断），两数并存不矛盾。
- **方向验证、量级收敛**：停步 hit-rate 0.28% vs 移步 0.37%（RR≈0.77，独立复算）；
  对方剔除亚弹伤 artifact 后干净带 RR≈0.704（133 伤害步中 <50 者 39.1%，88.5% 落 move，
  双向压低 RR——机制成立），0.554 退役。收敛区间 ~0.70–0.77，**相关非因果**维持；
  分母口径致命（对方自报 0.209/1.27 事故）＋探针脚本未入库（Q1/Q2 量级保持 reported 级）。
- **因果降级（必须写）**：以上全是观察相关。人类专挑安全时停（98.7% clean 层），
  “停更安全”混杂了选择偏倚；停段后窗口更安全可能是安全期的自相关，不是等待的因果红利。
  “从假设变成实测”过强——正确表述：相关性成立、方向有利，因果待干预实验（NN 侧）。
- **“装不下”纠正**：K=10 装得下任意长等待——靠连续 0（人类自己的 7 步段就是这么走过来的，
  同一执行器）。真问题是**连续承诺**：7 步等待＝7 连 stop-argmax，不确定下联合概率指数塌；
  入口（第一停）＋续住（后 6 停）都得对。这是比“单步价格”更准的表述，也解释了 h4b
  （反向梯度解除≠正向连续承诺出现）。
- **信用窗收窄**：中位 20t、p90 70t 都在 λ~150t 窗内——典型等待不需要 B1，只有 470t
  级最长尾超出。B1 必要性收窄到尾部；中段失败主因在发现/吸引子/留存，不只在信用。
- **真陷阱（已验，防重犯）**：`scalars.npy` 第 4 列**不是** `playerDamageTaken`；
  玩家血在 `s19 = hp/maxHp`（`obs-encoder.ts:492`）。错列会跑出 RR 反转＋负伤害。
- **p^L 独立性证伪（用对方自己的人类数据）**：人类整体 p=0.274，独立硬币模型预言
  P(L=7)≈1e-4，实测 2.3%（76/3293），差 200×。“需 p≥90.6%”是稻草人门槛——确定性
  状态条件策略免费表达连续段（同态同出，停在 stop 区里自然连段；执行器无记忆无
  latch：`export-rl-rollout.ts:226-240`、`export-eval-game.ts:110-125` 逐字同类，
  masks move 五位恒 1：`obs-encoder.ts:624` 起注释——stop 从来不是非法动作，只是不被选中）。
  正确表述：缺口在**演示**（探索中的随机策略几乎展示不出 7 连停 ⇒ 无回报信号 ⇒
  不可发现），不在表达；塑形映射仍是全部工作（发现/信用/留存）。结论
  （DAgger-at-c20、BC 写映射：专家段本来就在数据里，2.3% L=7）存活，车辆更换。
  另：h4 的 per-decision p 从 it0 ~0.054 变到晚期 ~0.0007（百倍），单值 p 必须 pin
  腿/iter/窗，否则“差 N 个数量级”不可引用。
- 结论：wHold×threat 再添一条否证（52.8% 的等在非威胁长段，威胁门只奖 1.6% 时刻）；
  下一步 putative：DAgger-at-c20 标连续等待态（吸引子态＋长等待态一起标），或
  “连续承诺”可微替代（未设计）。三份探针脚本未入库前，Q2 只引用、不复述为既定事实。

---

## §50 EV 标定门量的是一格噪声：40 局全是同一个常量停策略（2026-09-28）

- 复审发现 EV 门（h1 结算节：walk +2.84 > sit +0.80 > rush −5.36）的数据源
  `tmp/ev-calib/scratch.jsonl` 40 局：`moveHist` 逐字相同 `(150,0,0,0,0)`、
  `stopRuns [[150]]`、ticks 全 1500（超时）、0 通关 0 杀——是**同一个常量停策略**
  （scratch 随机初值恒输出 0）在 B 案语义下的 40 次复现。
- 于是“sit/wander/rush 三档”只是按 cells/dmg 四分位给**同一行为**切噪声：
  +2.84 vs +0.80 量的不是策略价值，是出生点/敌人漂移运气。plan 用它读“走优放行”、
  复审用它读“停是输家”——**同一格噪声的两种读法，都不成立**。门既没批准目标行为，
  也没证伪它：表里从来没有“条件停＋通关”这一行（四档全是输局，赢的分量一次没进过表）。
- 教训（gate 设计）：分档 EV 必须先断言**档间行为真的不同**（`moveHist` 分布互斥；
  本次是一档）；门必须给**目标行为本身**定价（人类式条件等＋赢），caricature
  （常量坐/常量走/常量莽）只能验病理（坐吸引子），不能当放行/枪毙依据。
  `x2-ev-table.py` 的档定义（cells/dmg 四分位）复用前必须加行为互斥断言。
- 附带反转：h1 是从常量停初值学出走路 100% 的——门没批准走路，是 PPO 在门看不见的
  地方走出来的。这不改变 h1 结论（过门毕业有效），只改变 EV 门的功劳归属：零。

---

## §49 融合必须在最后一步：PPO 会洗掉一切等（2026-09-28，用户裁定）

- 用户裁定：h3 上训出等也没价值——后面 rung 的 PPO 必洗掉（v4 把停定价≈0 是 H1–H5
  实测：停率全程 0；“从有到无”的洗是外推（机会成本＋优势函数方向一致），“从无到有”
  学不会是实测，期望值同为负）。
- 推论（顺序倒置）：融合不能发生在梯子中段。正确顺序＝**先爬梯（PPO 只负责打，打是它
  证明过会的东西）→ 终端融合等 → 直接部署，其间不再 PPO**。washout 的条件是
  “融合之后还有 PPO”，拿掉这个条件，retention 问题被结构消除（无需先改 rung 配方）。
- 连带：h3-dosage 彩票连诊断价值都约等于零（h3 上证出的共存性搬到 c20 要重做一遍；
  阴性则什么都没压缩）⇒ 不开。DAgger 排序同步后移：不在 h3/c05 做（做了也被洗），
  在 c20 做 terminal（标策略自己的 c20 态，含洞）。
- 终端融合两候选（都绕开 washout）：CE-dose（便宜，attractor 风险同在，门就是 c20 真门
  low≤35%＋p10≥2）先当彩票；DAgger-at-c20（贵，结构对）当重器。base 取 c20-capable
  fight 权重（现役 best，另议哪一版）。

---

## §48 God 当不了等的老师：它的停是目标冲突振荡（2026-09-28，用户判定，免量测）

- 用户判定：God 从不停——它的 hold 是目标冲突原地振荡不知所措（追敌 vs 回防互拽），
  不是耐心/占位。免量测的理由：停率数字分不清动机（振荡和耐心在 `stopPickRate` 里长得一样）。
- 物理正确 ≠ 意图正确：B 案祖父保留的字节主张成立（当时确实输出 null，null→0 行物理正确），
  但教学有毒（dither-as-stop：把犹豫学成策略）。
- 后果两条：① DAgger/BC 教等的专家只能是人类（God 当专家教的是 rush＋冻住）；
  ② God-bulk fallback（§32⑤排队项）与一切拿 God-demo 教“等”的用法同被污染——
  God 数据只可教打（另议），不可教等。
- 人类 DAgger 成本重估：缺逐态标注工具（export 链只标整局录像）＋ sessions 人时＋
  冻帧意图损耗（得短 clip＋回放上下文，工具设计要点）。“让人把 AI 死掉的局重打一遍”
  已做过（wave1/2 就在 61 局里）——seed 级对齐救不了 state 级偏移，预期内无效。
- **God 全退训练管线（2026-09-28 同 seed 实锤）**：God 1 命打人类全过的 61 个 seed，
  `pass 11.5%（7/61）/ kills 3.79` vs 人类 100%/20（`tmp/_god-demo61.json`，同 harness）。
  单对单 dodge 行，一被包夹（c20 常年 4 敌并发）完蛋——和 NN 同一档垃圾，不是“弱一点的老师”，
  是**不能当老师**：God-BC、God-bulk（§32⑤）、God-expert（DAgger）、God 混教（§54⑤）
  全枪毙。God 只留诊断/调试（全可观测＋弱基线），禁入一切教师位置。

---

## §47 BC 翻案 verdict：干净死刑（正确标签＋健康拟合，held-out 零蛋，2026-09-28）

**门（§45 字面）全灭**：held-out 255（`nn-training/data/bc-retrial-heldout-255.json`，
414000段−61 demo，`tmp/heldout-eval.ts` 同 harness）——ref2 `pass 0.000 / kills 0.00 /
low 100%`；同场对照 it175 `0.125 / 7.62 / 34.9%`（门要 low≤70% 且 mean≥对照+2.0=9.62）。
配对 32/0 全倒向对照。训练侧健康：ep60 `train 0.783/val 0.735/move_acc 0.776`
（对照 §32 的 0.7301 同量级）。旧 ref 同场同零（毒标签对照组，预期内）。

**死因（logit 探针＋12 局解剖，证据链闭环）**：ref2 在部署首决策即自信停
（`tmp/_logit-probe.ts`：tick0 `move=[3.14,-2.38,…] arg=0`，`fire=[1.18,-1.23]` 不开火；
it175 同 seed 小 margin 多向），随后 12/12 局全程 `moveHist=[N,0,0,0,0]`、0 开火、
2000~11000 tick 原地坐死（`tmp/_autopsy-ref2.json`）。工程侧全部开脱：同 harness 下
it175 可打（12.5%/7.62）；loader/架构/前向共用；权重健康（无 NaN，`|moveW|=8.1`，
bias 最大 0.15——非退化、非 bias 坍缩）。

**机制（三环相扣）**：① 开局 unanimity——tick0 必是决策点（`t%K==0`）＋播放入口方向
null（`export-replay-labels.ts:146-165`），每局开局全是停标签，人类 ease-in
（首杀 p50 1520tick）又添一把 ⇒ “起点→停” margin +3  locked；② 自锁吸引子——停 1 拍
就进入（出生点，t=10，零开火）状态，训练里零支撑（人类到 t=10 基本都动过/开过火，
停段中位 9tick≈1 拍），每停一拍更 OOD 一分，2~3 拍后锁死；③ val 照不见——shard 切分
val 全是专家态内评估，0.73/0.78 健康是同分布幻觉（§32 安慰剂教训的正确标签版复现）。

**判读指南兑现**：拟合好（0.78）＋val 同分布好（0.73）＋held-out 零 ⇒ **不是数据饥饿**
（61 局拟合充分；同分布再堆多少也长不出“静止沉默态”的支撑——人类自己都不去那里），
是协变量偏移 ⇒ **DAgger 是结构性必需，不是优选**（要的是策略访问态上的专家标注）。
§32 死刑维持（毒标签只解释了第一版，这版死于吸引子）；§45 成功分支关闭，按失败分支走。
下一步：DAgger 立项（从吸引子态/corpus 外态开始标）；`x20-human-anchor.jsonc` 保持占位禁开训。
数据：`tmp/_holdout-ref2-vs-it175.json`、`tmp/_demo-ref2-vs-oldref.json`、
`tmp/_autopsy-ref2.json`（易清区，判据数字已落本节）。

---

## §46 B2@c20 资格修正：c20 不自动继承 B2（2026-09-28）

背景：h5e 在 x5 处理量 ~0.5%（0.75~0.84 次/局，avgDt 9.96 vs 10，minDt≥3 恒成立，
h5e 课程结算节），判事件无边际；R2 基线 c20 同量级（1~4 次/局，plan/new-era-stop.plan.md
§6 表）；c05/c20 同 grid 同 forces 串、开局 600tick 同源，而 STOP 是开局技能（人类开局
54.5% vs 后期 26.3%），信用在 c20 严格更难（视界 3.3 倍，γ 同，死亡截断同）。
被否决：B2@c20 直开（换个地方重复 h5e，预期读数同带）。
决定：c20 不自动继承 B2 资格——先验 onset 处理量 >5% 实测（shard manifest 同口径，
`events×K/ticks`）才开事件腿；否则 B2 归档，信用窗/DAgger 排队。威胁层单位机会停率更高
（人类 threat 318.8 vs clean 234.3/千tick）记为弱反例，不足以开腿。
违反后果：直开 c20 事件腿 ⇒ 再烧一条 80~100 轮横盘腿。h5 四腿结算见各课程文件结算节
（`nn-training/curricula/h5-{stop,e-events,a-earlydmg,b-clean}.jsonc`，commit 118b6ce8）。

---

## §45 BC 翻案重测立项：毒标签死刑的干净重测（2026-09-28）

背景：§32 死刑（61 demos→BC→held-out mean 0.00/按住上零开火）执行于毒标签下：
当时 0=keep，人类 24.4% 停帧全标成走。B 案（0=stop，`97bffe7a`）后标签字节自动变对
（`actionFromFrame null→0` 一行未动），死刑依据失效；h5 四腿全阴后，这是最便宜的未执行项。

数据 pin（冻结，实测本日）：`nn-training/data/human-x20-corpus/` 61 shards / 38564 samples
（与 `x20-human-anchor.jsonc` 结算节⑴同数），teacher 全 human，obsSchemaMajor 3（== 现行），
zip＋目录双份在库。move 分布 0:27.4%/1:16.9%/2:16.0%/3:19.8%/4:19.9%，fire 正例 28.6%——
无坍缩标签。弃用规则 corpus 级通过（stop 27.4%≤35%；段长 half 沿用 §5.0 的 62 局 clearance，
录像已清，判据维持原记录）；61 中 6 shard 个体 >35%（max 42.4%）——保留（clearance 是
corpus 级），此行即 pin，开训后不得剔除。

训练镜像 §32（唯一变量＝语义修正）：kaggle cuda（或 run_bc 同构链），60 epochs，
val-split，从随机起（`--resume` 不用），early-stop；val 只记录不判（§32 安慰剂教训保留）。
配置逐项记录；训练栈自 09-21 的变更如实列差异，不追平。

held-out 重定义（原 255 seed 名单随 tmp 丢失，不考古）：c20-lives1（level 0/hard/1 命/
12900t，`tmp/heldout-eval.ts` 同 harness）255 个 (stage,seed) 对，排除全部 61 demo 对；
seed 名单开训前落盘 pin（判决语料固定，不适用 §15.1 轮换）。判决只认此名单。

门（§32 字面，不改数字）：同 held-out 同命令重跑对照（不引用旧数）→ ref low% ≤70%
且 ref mean ≥ 对照mean+2.0；附 1 局回放解剖（constant-stop/按住上/零开火三指纹任一复现即标注）。

陷阱（预注册）：glm P2-4（BC 收敛＋dense-only ⇒ advantage≈0，下游作 warm-start 标陷阱）；
C 腿 kk=1（下游锚小开，x20-human-anchor 的 0.1 已有）；val 健康≠行为健康。

成功→填 x20-human-anchor bc 占位并另议开腿（iters:0→>0 另需一条开腿决策）；失败→§32
死刑维持，转 DAgger 名正言顺。启动由用户（控制台 BC 课或 kaggle 手工，§32 先例）；
agent 只交规格，不启动训练。

---

## §44 x20-steady-cont 早停：it1–25，用户叫停，新纪元取代（2026-09-26）

B 续跑（起点 B-it175 纯 warm start，kk=false；200 轮/14h 预算）仅跑出 it1–25 即停：
第一性原理审计确认旧表示缺"停"动作，设计错误的网络继续训练没有意义（用户裁定）。
H1/H2 未决，不判；verdict 移交新纪元（`plan/new-era-stop.plan.md`）。
起步核查通过（it1–3 kl 正常、kickstart=0、起点 sha 对上；it0 43.5 系种子子集+n=200 噪声，
it5 已回终点区）。数据封存 `tmp/x20-steady-cont/`，不复用。

---

## §43 x20-state-init 关账结算：判负（it1–154，日常反 хуже）（2026-09-26）

起始分布腿（人类中段快照注入，noexplore it105 起跑；预算 300 轮/12h，用户 154 轮手工停；
课程文件结算节已回填，本节是归档索引）。

- **日常**（860001，400 局/点）：it0 40.0/7.64 → it150 47.2/6.25（**比起点还差**）；
  全程 38–48% 震荡无趋势；p10 恒 1。训练内 rollout wr ~0.5（中段开局好打）与日常脱钩。
- **门控未跑**（it50 哨兵判死后按规则不烧判决； repertoire：M5 风险兑现——"见过≠会值"，
  V 外推不到没活过的世界）。
- 约束全绿（kl 均值 0.0124/max 0.0155、ent 0.42→0.60 无 break、超时 0）；复用度 ~40x（设计内）。
- **判负**：覆盖率路线未打出缺口；B1/B4 的 state-init 指望落空。附带产出三个 infra 修
  （混语料派发闸门 c4d42a04 / 纯本机路由 93f24719 / paired-kill 默认关火）。
  全文见课程结算节；数据 `tmp/x20-state-init/`。

---

## §42 x20-dodge-l2b 关账结算：判负，威胁塑形证伪（it1–66，门控未跑）（2026-09-26）

弹道速率势腿（唯一变量 `-wThreat*threatTicks/(ticks+1)`，wThreat=30；noexplore it105 起跑，
配对种子流；预算 300 轮/12h，用户 66 轮手工停）。

- **机制**：threatRate it0 19.5 → it60 21.3（/kt，平/反向）；clean 52.5→51.2%（平）；
  threat 自 it5 起六个点 20.9/22.0/20.9/21.1/19.5/21.6 全平——B2 升档条件 it15–20 即成立。
- **low%**：40.0/7.64 → 35.2/7.69（−4.8pp）；最优 it25 33.8，最差 it30 44.2（±5pp 震荡）。
  low 动而 threat 不动 = 撞大运条款，不认。
- 门控未跑（分布不动 + 震荡，门过先验低，不补测）。约束全绿；it62 rollout wr 0.0888 单点记录。
- **判负；B2 去向**：原判应升 wThreat=60，但全系列关账 + 新纪元已取代塑形路线，60 档不再开；
  按 plan §6 后半句，本路线证伪，转 DAgger/搜索蒸馏排队（新纪元结论后评审）。不转 state-init
  （154 轮已阴性）。全文见课程结算节。

---

## §41 x20-dodge-l2a 关账结算：判负（it1–65，门控未跑）（2026-09-26）

残血深度势腿（唯一变量 `-wDanger*max(0,0.4-playerHpRatio)`，wDanger=2.0；noexplore it105 起跑，
配对种子流；预算 300 轮/12h，用户 65 轮手工停）。

- **机制**：dangerRate 221 → 216/kt（平），threat 19.9→20.7（平）；clean 51.8→45.2%（反向）；
  唯一亮带 it15（threat −18%）未维持。专属死刑按字面成立。
- **low%**：39.3/7.76 → 36.0/7.41（−3.3pp 噪声）；最优 it40 31.0 spike 未维持（it55 反弹 39.0）。
- 门控未跑（机制零位移，门过先验低，不补测）。约束全绿。开局混杂声明：clean 反向 ⇒
  信号从未进入，混杂不背锅。
- **判负**：wDanger=2.0 无效。全文见课程结算节。

---

## §40 x20-dodge-l3d2 关账结算：判负，收入侧判死（it1–173 + 三候选门控）（2026-09-26）

收入侧剂量重试（`(wPickup,wStar) (3.5,2.0)→(4.0,4.0)` 并集腿，放弃项内归因；noexplore it105 起跑，
配对种子流；预算 300 轮/12h，用户 173 轮手工停，`loop-control.json` paused）。

- **机制**：拾取率 it0 76.5% → it170 86.0%（+9.5pp），峰值 it150 86.9%；it0–70 爬升后百轮横盘，
  距 90% 还差 ~4pp。星星 0.20→0.26/局（spawn 杀驱动，第二环仍断）。首轮同 it：it90 81.4→84.7%
  （剂量加倍只换 +3.3pp）。
- **low%**：40.2/7.65 → 37.2/7.75（−3.0pp 噪声）；区间 31.5（it165 spike，不追）~45.0；
  p10 34 点仅 8 个 ≥2。拾取涨、low 不跟 = B4 指纹。
- **414000 主段**（800局/权重，it25/100/130 + noex-it105 同命令配对；基线复测 33.0/8.33/p2 吻合）：
  it25 −1.4pp（p=0.57 打平）· it100 +7.5pp（p=0.0013 显著更差；日常最优反向标本）·
  it130 +2.2pp（p=0.36）。**门全灭**。415000 未跑（先验低，不补测）。
- 约束全绿（kl≤0.0164、ent 无塌、超时 0、cells 无塌）。实际 it1–173（预算 58%，~9.8h）。
- **判负；合并判语**：两轮剂量拾取 +5/+9.5pp、low 双双噪声、门控最好打平且一显著更差 ⇒
  **收入侧判死，不升 (5.0,6.0)**；下一步拾取行为探针。门控机时注记：self 全失败 + distLocal=0
  首跑 ~15局/分，定点清除后 `--dist-local 8` ⇒ ~400局/分（partial 保留 `.run.partial1`）。
  全文见课程结算节；数据 `tmp/x20-dodge-l3d2/settle/judge-414000.jsonl`（配对键 stageId）。

---

## §39 x20-dodge-l1d2 关账结算：判负，L1 方向判死（it1–31 + 三候选门控）（2026-09-26）

开局闪避腿剂量重试（唯一变量 `−wOpen*dmgFirst600`，wOpen=0.02；noexplore it105 起跑，
配对种子流；预算 300 轮/12h，用户 31 轮手工停，`loop-control.json` paused；in-flight it32
rollout 废弃，无 it33）。

- **机制（日常，腿内趋势）**：it0 真基线 52.5%/71.0（n=200 bc）→ it30 51.2%/69.4
  （Δ−1.3pp/−1.6，噪声）；唯一亮带 it15（58.2%/62.7）未维持；it20 全程最差
  （48.5%/78.0）。专属死刑（连续 3 点不动即停）按字面成立。
- **日常 low**：40.0/7.64 → 37.2/7.82（Δ−2.8pp 日常）；最优 it10 35.8（−4.2pp），
  it20 崩到 39.2/7.01。
- **414000 主段**（800局/权重，it10/25/30 + noex-it105 同命令同 seed0 四权重配对；
  noex-it105 复测 33.0/8.33/p2/win18.1，与档案逐字吻合）：it10 38.4/7.26/p2
  （+5.4pp，McNemar 154/197 p=0.025 显著更差）· it25 37.0/7.77/p2（+4.0pp，
  p=0.086）· it30 35.5/7.92/p1（+2.5pp，p=0.32）。**门全灭**。分关无亮点
  （it10 s2000 29.5→48.0 崩）；早死占比 28.7→29~34.5% 无改善。
- **415000 回测**（noex-it105 36.9/7.44/p1，与档案吻合）：it10 +2.5pp ·
  it25 +1.8pp · it30 −3.4pp（p=0.15 不显著）。回测改善＋主段恶化＝跨段不稳定，
  与首轮同构，开局闪避未习得。
- 约束全绿（mean≥7.0、超时全 0、kl≤0.013、ent 0.54~0.66、cells 无塌）；
  dmg/局 243→254（全局换血亦不动）。
- **合并判语**：两轮剂量 (0.01, 0.02) 机制双双零进展、门控七候选全灭 ⇒
  **L1 方向判死，不开 wOpen=0.03**；B1 不触发。数据
  `tmp/x20-dodge-l1d2/settle/judge-414000.jsonl` + `backtest-415000.jsonl`
  （基线同命令配对，比首轮结算更强）。
  配对方法勘误：首轮口径复算须用 `(stageId, seed)` 键，裸 `stage` 字段不存在，
  错键会把 800 行压成 200 行出伪读数（本次结算中已更正，结论不变）。

---

## §38 x20-dodge-l3 早停分析：判负倾向，停腿合理（it94，eval 到 it90，门控未跑）（2026-09-25）

收集行为腿（wPickup 3.0→3.5 + wStar 2.0 并集，noexplore it105 起跑，与 L1 并行同种子流；
预算 300 轮，用户 94 轮手工停）。

- **机制（拾取率 frozen 口径，可配对）**：真基线 76.3%（pu 2.06/sp 2.70）→ it90 81.4%
  （+5.1pp），峰值 it85 83.8%；it0–55 爬升后 35 轮横盘，距 90% 门槛还差 7~9pp。
  vs noex 前半程 ±2pp 无差、后半程 +3~5pp（弱效应）；星星 0.19→0.23 但 spawn/局
  2.70→2.65 没涨——wStar payoff 链“多杀→多 spawn”第二环即断。
- **low%**：40.0/7.64 → 38.8/7.48（−1.2pp 噪声）；vs L1 同 it 全程不优（0~+7pp）。
- PPO 健康、约束全绿；门控未跑且不补测（门过先验低）。
- **判负倾向；下一步升中档 (4.0, 4.0) 重开或先做拾取行为探针**。全文见课程结算节。
- 附带：两腿 it0 基线污染同源 infra bug（见 §37），L1 结算 it0 已更正为真基线。

---
## §37 x20-dodge-l1 关账结算：判负（it1–300 跑满 + 四候选门控补测）（2026-09-25）

开局闪避腿（唯一变量 `−wOpen*dmgFirst600`，wOpen=0.01，开局窗双倍定价；noexplore it105 起跑，
配对种子流；预算 300 轮/12h，实际 ~5.7h；09:39 在线 kind=iter 两次 ABORT（节点缺 bun）
后转离线跑满）。

- **机制（日常，腿内趋势——历史臂 pre-v8 无 dmg 字段，无配对基线）**：it0 真基线 52.5%/71.0
  （n=200 bc；此前误用被污染的 53.0%/68.5，见 infra bug）→ it300 51.0%/68.9，零进展；
  唯一亮带 it55~65（clean 58~62%/dmg 58~61）未维持。
- **日常 low**：it0 真基线 40.0/7.64 → it300 33.8/8.09（Δ−6.2pp 日常；门控段全灭，判负不变）。
  配对段仅 it55/60/65 显著且与机制亮带同窗。
- **414000 主段**（800局/权重，it60/105/255/285 单命令同 seed0 跨权重配对；noex-it105 复测
  33.0/8.33/p2 与档案吻合）：it60 32.9/8.52/p2（−0.1pp）· it105 37.8/7.54/p2（+4.8pp，
  McNemar p≈0.04 显著更差）· it255 34.2/8.21/p2 · it285 32.8/8.55/p2。**门（−3pp 且 p10≥2）全灭**。
- **415000 回测**（noex-it105 36.9/7.44/p1）：it60 31.2/8.05/p2（−5.6pp，p=0.015）·
  it255 31.1/8.66/p2（−5.7pp，p=0.016）· 其余边缘不劣。回测改善＋主段零改善＝跨段不稳定，
  开局闪避未习得（真学会应两段同向，开局机制与段无关）。
- 约束全绿（mean≥7.35、超时 0、kl≤0.016、cells 无塌）；playerDamageTaken/局 249→243。
- **infra bug（2026-09-25 追查）**：两腿 eval_log it0 400局 = 200局 bc真基线 +
  200局后期权重误标 it0（L1 混入 it43 bf27，L3 混入 it51 f8ab；均为重启时 it0 重评估
  读了 live 权重文件）。污染仅 it0，其余 iter 单 wver 干净；门控 verdict 不受影响。
  跨 run 确定性本身完好（同 wver 同种子逐局 100% 一致）。
- **判负；B1 不触发**（短暂联动后回落 ≠ T2/T3动+low不动）；下一步按剂量梯升 wOpen=0.02
  （课程 §4 剂量重试）。教训：① 开机制腿前先 resim 对照臂 v8 基线，否则机制无配对；
  ② judge 行无 v8 列，门控段机制天然不可测；③ 日常↔门控 rank 不一致（it285 日常还行、
  门控平庸），日常不能代餐。全文见课程结算节；数据
  `tmp/x20-dodge-l1/settle/judge-414000.jsonl` + `backtest-415000.jsonl`。

---
## §36 闪避 Phase 2 过程指标对照表：L1 验证通过，L2 口径必须改（2026-09-24）

metrics v8 四列的第一张对照表（人类 62 replay 本地 resim，`tmp/human-v8.ts`，mism 0；
NN 三权重同 400 局/860001 本地贪心 resim，`tmp/mirror-probe.ts` + v8 累加；
人类 dmg mean125/p50 100 与审计逐数一致，保真独立复核通过）：

| | dangerTicks（均值/p50/千t速率） | threatTicks（均值/p50/速率） | dmgFirst600（均值/p50/p90） | clean600 | pass |
|---|---|---|---|---|---|
| 人类 62 | 868/**0**/175 | 48/36/9.8 | **17**/0/100 | **85%** | 100% |
| noexp105 | 564/171/271 | 36/24/17 | 72/0/214 | 52% | 15.5% |
| steady175 | 498/148/257 | 40/23/21 | 93/86/244 | 41% | 14.5% |
| x7best | 480/184/275 | 41/26/24 | 97/100/234 | 36% | 6.5% |

三条结论（Phase 3 立即生效）：

1. **L1（dmgFirst600）按原样验证通过**：均值差 4~6×、clean600 85% vs 36~52%；
   固定 600t 窗消除了存活时长混杂（NN 早死局窗口更短还更差，反向偏置下依然显著）。
2. **L2 不得用原始累计列入公式**：danger 原始均值人类（868）> NN（~500）——活得久、
   扛着残血打完的局累计更多，罚原始值 = 罚“在危险里活下来”，方向反了；threat 原始值
   人类（48/36）≥ NN——人类主动进弹道开火，罚原始值 = 罚接战。L2 落笔必须换**速率口径**
   （danger 175 vs 257~275/千t ≈1.5×、threat 9.8 vs 17~24 ≈2×，分离成立）或 threat 加
   “未还击”门控；原始列降级为诊断。plan §4 L2 行待用户批准后改。
3. **附带**：steady175 的过程指标全面不优于 noexp105（dmg600 反而 93>72）——B 腿
   “稳”没稳到过程上；x7best 开局最糙（clean600 36%），c07 训练从未给开局定价。
   另：远端节点（mac/a95）仍跑 pre-v8 代码，云 eval 的 v8 字段全 0（汇总 `0/0` 诚实
   示空）——云节点重推前，过程读数只以本地 resim 为准。

---
## §35 x20-terminal 停腿结算：判负（非规则停，46 轮，infra ABORT）（2026-09-24）

死亡终局腿（唯一变量 `terminal lives_exhausted −4.0`，noexplore it105 起跑，配对种子流）。
实际 46 轮（09-24 07:41→07:59）；停腿**不是规则触发**——今晨重开撞上云节点缺 `bun`
（ProtocolError，`gate_verdict ABORT`），it50 宽限到期点没走到。但 9 个日常点零位移
（配对平均 −0.16 mean/−0.24pp）+ 双候选判决全败，补跑期望≈0，不续。

日常 it5→45：mean 6.92~8.07 / low 33.8~41.5 / 最优 it20（8.07/33.8），相对最优 5 连无刷新。
414000（800 局）：it20 7.89/36.8/p2｜it45 7.92/37.0/p1 vs 基线 8.33/33.0/p2——门 fail；
415000：it20 7.77/37.5｜it45 7.59/39.8 vs 基线 7.44/36.9——劣。熔断全绿（mean 最低 6.92；
超时 9×400 全 0，无缩头乌龟；kl ~0.011）。

机制三项：① low% 无跟随 ② **顶部死亡反升**（it20 31.4%｜it45 30.6% vs 基线 27.0%，~2.6σ：
死亡变贵还往上钻，课程预注册的“传导失败指纹”）③ 消极指纹全无（超时 0、base 毁伤 0%，
lossDetail 全 lives_exhausted）。PPO 健康（ent 0.56→0.61，rollout wr 14.9→17.9% 微升，
daily 不跟）。

判语：−4 终局奖赌“密度”输给了 λ 信用窗（~150t），与 λ 腿结论一致：行为库问题，非信用问题。
产物 `tmp/x20-terminal/settle/`（4×800 局 + deathpos 2 权重×4 分片，mism 全 0）。

---

## §34 x20-firstkill 停腿结算：判负（55 轮，点火奖没点着火）（2026-09-24）

首杀 shaping 腿（唯一变量 `wFirst=3.0·max(0,1−firstKillTick/600)`，noexplore it105 起跑，
配对种子流）。实际 55 轮（09-23 23:04→23:44）；停腿性质 = 横盘规则满足（相对 it10 最优
9 连无刷新，宽限 it40 耗尽）+ 今晨重开 infra ABORT（同 terminal，同节点缺 bun）。

日常 it5→50（10 点）：mean 7.29~7.99 / low 33.2~39.5 / 最优 it10（7.78/33.2）；
配对平均 −0.20 mean/−0.73pp ≈ 0。414000（800 局）：it10 7.67/34.8/p2｜it50 7.80/35.6/p2
vs 基线 8.33/33.0/p2——门 fail（+1.8/+2.6pp）；415000：it10 7.50/37.0｜it50 7.47/37.0
vs 基线 7.44/36.9——基本持平。分关均匀无亮点（it50：7.8/7.8/7.9/7.7）。

机制：fk_med 全程 330~354（基线 353），最大位移 it50 −23t（<50t 注册线一半）——注册证伪的
触发条件本身就没成立，火没点着；首杀种类/走位/开火全平；顶部死亡 it10 21.0%｜it50 16.9%
vs 基线 27.0%（下降：点火奖至少没奖励 rush）。超时全 0，dmg ~250 平，熔断全绿。

判语：wFirst=3.0 单变量无效；早杀–多杀相关确系 rush 混杂（课程自述诚实注记兑现）。
产物 `tmp/x20-firstkill/settle/`（4×800 局 + deathpos 2 权重×4 分片，mism 全 0）。

---
## §33 x20-demo-mix 形式完备结算：判负，无背题（2026-09-24）

300 轮跑满（09-23 20:30 → 09-24 05:32，`offline_backfeed`）。链路活（`demo_bc` it1 5.06 →
it300 ~1.16 恒非零），kl ~0.01 健康，ent 0.64→0.9（策略被冲散指纹）。

**日常**（860001）：起点 8.14/36.0 → it10 即崩到 5.43/50.5（破熔断线 6.19 未停，`gate-halt-mode`
未落盘——“立即停”又是散文，待查）；终点 it300 7.11/38.8，mean 从未超基线。

**形式完备 10 跑**（`tmp/x20-demo-mix/settle/`，每格 800 局；415000/416000 与 demo 零重叠，
干净段；414000 含 61 demo 局作背题段）：

| 段 | it230 | it250 | it285 | 基线 it105 |
|---|---|---|---|---|
| 415000 主段 mean/low/p10 | 7.54/34.6/1 | 6.86/37.0/2 | 7.58/37.2/2 | 7.44/36.9/1 |
| 416000 回测 mean/low/p10 | 7.17/34.1/2 | 7.13/35.0/1 | 7.52/35.9/2 | 7.64/33.5/1 |
| 414000 mean/low（次段） | 7.07/38.0 | 7.30/33.6 | 7.49/35.8 | 8.33/33.0 |

门（415000 低分率 −3pp 且 p10≥2）三候选全不过（最好 it230 −2.3pp 但 p10=1）。
分关：三候选 s2003 持续最弱（415000：6.9/5.8/6.8 vs 基线 6.7）；换血 dmg 267~275 vs
基线 245~246（+~10%）；超时全 0。

**背题 gap**（414000 demo 61 局 vs 非 demo）：it230 −0.9pp / it250 +4.6pp / it285
+0.6pp，基线 −5.4pp——全远低于 15pp 熔断，**无背题**。方向与 §32 同构：跨分布 CE 把策略
从自身流形拽下来（首杀反而晚 20~40t），0.02 已是毒性剂量。

结论：**判负归档**。遗留：① 熔断未生效根因 ② `deathpos` 顶部死亡占比未补（不影响 verdict，
机制读数缺一项）。

---
## §32 人类 BC-ref 判死刑：held-out 255 局 mean 0.00，行为坍缩（2026-09-21）

纯人类 61 demos → BC（kaggle cuda，60 epochs，val 0.7301 看似健康）→ held-out 255 开局事故：
it175 对照 mean 2.18 / low 100% / p10 1，ref **mean 0.00 / low 100% / p10 0** —— 全线更差，
门（low% ≤70% 且 mean +2.0）纹丝没碰。单局解剖（2000/414037，807t 死）：ref 全程按住上、
807 tick **零开火** —— val 集与训练同分布，背题满分；分布外直接退化成常量策略。
结论：61 局纯人类 BC 不成锚（`x20-human-anchor.jsonc` 的 bc 已回退占位，禁开训）。
教训：val-split 同分布验证对小样本 BC 是安慰剂；唯一可信的是 held-out 行为门。
God-bulk fallback 按 DECISIONS 入口排队（flaw-audit 先行），或转 wExplore/λ（与 ref 无关）。

---

---

## §31 人类 demo 转 BC 语料：37 局 → 24015 样本，工具落地（2026-09-21）

新工具 `tools/sim/export-replay-labels.ts`（与 `export-godai-labels` 同构：同 ObsEncoder、
同 decisionTick 事件谓词、同 masks 口径、同 npy 落盘；人类输入驱动同一仿真；God 不出现）：
wave1 7/7 + wave2 28/28 + 无 verdict 两局（元数据 20 杀，按规则收编）= **37 shards / 24015 samples**
（`tmp/human-shards/`），obs `[N,16,26,26]` u1、masks 7 维、actions 越界零、nSamples 全对齐，
venv numpy 实载验证（BC 可直接消费；returns.npy 按 dual-head 可选口径不带）。
保真门：tickHashes 全对 + kills 对账，不符响亮跳过（本次 0 跳过）。
下一步：纯人类 BC-ref（`--resume` 不用，从随机起；early-stop + val-split；held-out 240 裁决 vs 现任锚）。

---

---

## §30 人类 wave2：28/28 通关，"不往敌人堆里钻就轻松过"（2026-09-21）

`probe-x20-opening-20260921-wave2.zip`：30 replay（game 30/36 有录像无 verdict，计 played 未判），
28 份 verdict **全 solvable、全 20 杀**，30 attempts（26 一次过 + 2 两次过），理由空（打得太顺）。
合并 wave1：35/37 可解，2 局 played-pending。

- 人类总结原话："只要不是太浪往敌人堆里钻，都能轻松过关。" —— NN 的死因（§29：直冲顶部敌区）
  恰是人类口中唯一要避免的动作。策略差一句话能说清：**别 rush**。
- wExplore 嫌疑升级（§29 次要嫌疑 → 主要）：探索奖按新格子计价，恰好奖励"往上逛" ——
  奖在教自杀。消融优先级提到 demo 之前（改一个数 vs 训一个 ref，前者先出数）。
- Demo 语料现 35 局（~175k transitions，开局+中段+残局全覆盖，God-弱关独家）：BC-anchor 材料已够
  （锚≠蒸馏，不需要大样本；held-out 用剩下 ~240 opening seed）。
- 支线转正确认（可选，不挡主线）；主线 C 重开三条件不变。

---

---

## §29 分歧分析 verdict：探索失败（策略库缺货），不是执行失败（2026-09-21）

方法：7 个人类 probe 局 + NN it175 在同 7 seed 的贪心局（`export-eval-game --replay`），
同一 resim 脚本（`tmp/diverge-resim.ts`，14/14 保真：kills 与元数据逐一一致）dump
每 10t 快照 + 逐 tick 事件 + 输入统计。产物：`tmp/diverge/traj/*.jsonl`。

- **路线 almost 不重叠**：首 1000t 人类/NN 共访 cell 仅 1–9 个。NN 5/6 死在顶部敌区
  （y≤6），人类同期在中部（y≈10–14）；NN 全程零 idle（1000t 里 0），人类 idle 209–359；
  NN 开火 20–160 vs 人类 119–275；NN 挨 2–3 发死，人类 0–1 发不死。凶手清一色 fast/power。
- **执行不背锅**：NN 开火命中率 0.5–0.67（瞄准没问题）；活过 700t 就能 farm（终局通关证明残局能力）。
- **决定性切割**：NN 唯一通关局（2000/414009）的开局 ≈ NN 死亡局（0 idle、meanY 7.7 上顶部），
  ≠ 人类开局 —— NN 的通关靠 seed 运气（同风格 6 死 1 活），**它的训练数据里就没有"稳健开局"这种行为**。
  PPO 强化不出生存 menu 上没有的菜；8.4M transitions 全是这个分布。
- **结构机制（配置值推导）**：γ=0.998、λ=0.95、K=10 ⇒ 信用视界 ~150t；死亡截断数据，
  V 无法自举没去过的状态（500t 之后的世界只存在于 10% 通关局里，而那些局的开局同样是 rush 风格）。
  早期决策学不到"活下去再 farm"，因为"活下去"从没发生过。
- **次要嫌疑（未判）**：wExplore=0.2 可能教 top-rush（novel cell +0.2 vs 死亡总价 -7.5，边际上 sightseeing-then-die
  不亏）。待消融（wExplore=0 一条腿，或复盘 NN 出生 cell 价值），不是本次 verdict。
- **处方排序**：① demo 注入（7 份人类开局正是缺货的行为：BC 训 ref → kickstart 锚到它，复用现有缰绳机制；
  或 demo transitions 以固定比例混 PPO batch）；② wExplore 消融；③ horizon 动刀（方差风险，最后）；
  ④ 开局腿（等 demo 先验证"有货就能学会"）。

**勘误（2026-09-22，开火读的口径修正；重算 `tmp/fire-compare.py`，数据 = 本节 traj 的 inputs 行）**：
上文"NN 开火 20–160 vs 人类 119–275"是**总量**——总量是存活时间的镜像（NN 早死所以总量低），
不携带行为差异信息。正确口径（同 seed 配对 + 速率 + 首 1000t 窗口）：
- **双方通关的同种子对**（414009，n=1，待扩容）：NN 911 发 vs 人类 889 发，全程速率**逐位相同**
  （169.3 vs 169.0 发/千tick）；首 1000t NN 反而更多（160 vs 119）。
- **NN 早死的 6 局**：首 1000t（NN 不足 1000t 按实际寿命）速率 NN 71–160 vs 人类 132–275
  发/千tick —— 速率差存在，但与成败**非单调**（通关对上两者相同）⇒ 开火差异**不能**作为
  "接敌策略差异"的证据。稳定的行为差异仍是 **idle（moveHist[0] 口径：NN 全程 0 vs 人类
  209–359）与走位**（本节主结论"策略库缺货"不变；demo 要拽的是**节奏**，不是站位——
  noexplore 机制阴性佐证：顶部死亡全段基线仅 ~24%）。

---

---

## §28 人类探针 verdict：7/7 轻松可解，6 局首通 —— 开局无环境下限（2026-09-21）

人类打完附录 7 局（`probe-x20-opening-20260921.zip`：7 `.replay` + verdicts.jsonl + session.json）：
**7 局全 `solvable`、全 20 杀通关**（第 5 局 21 杀 = 20 + 1 平衡分兵，不计关），6 局一次过，
1 局两次过，理由全是"轻松过关"。文件体积互相印证（15–17KB 全是整局长度，非 700t 早死局）。

- 含 God-2命仅 6 杀的 2002/414021、仅 1 杀的 2002/414065 —— 人类 1 命首通。
  NN 在这两局是 0 杀。
- **"接受环境下限"对开局桶已死**：熟练人类觉得轻松的局，NN 用 8.4M transitions 学不会 ——
  缺口在 learner（表示/探索/信用分配），不在任务。杠杆永远在训练侧（AGENTS §0.2 再确认）。
- **附带解锁新杠杆**：7 份成功人类 demo 落在**恰恰 NN 全灭**的 seed 上 ⇒ BC 蒸馏/开局 shaping
  有了现成的高价值语料（kickstart 锚旧 BC 权重，不如锚这 7 份人类开局）。
- 按既定分支：开局支线转正为**可选**（不挡主线）；主线仍是通关转化（C 重开三条件）。
  verdict 口径：§0 五档 + 校准局，见 `plan/human-opening-probe.plan.md`。

---

---

## §27 accident.plan 收尾七项：配对核对 / 中点杀臂 / 毒包解冻 / 启动模板（2026-09-21）

上一轮盘点出「计划里写了、盘上确认没做」五项 + 两处有意未做的控制台面，本轮全部收完
（§1.3 启动模板、§2.3 课程文件写 V、§2.4 `--rotate-seed` 标调试专用、§2.5 开腿配对核对、
§4 验收补条、§4.1 控制台冻结面、§5 附 中点杀臂）。两条最值得记的：

**① 中点杀臂从「值班/闹钟」变成守卫**（`biz/paired_kill.py` + `loop_guards._paired_kill`）。
C 事故的中点条件（同 it 配对差连续 2 点 <−3pp）在 it25+it30 **确实触发了**，但它是计划里的一句
散文、凌晨没人执行——事后连「当时到底触发没触发」都只能靠人回看。落成守卫后：同 it 对齐（各取
末条，续腿以最新为准）+ 尾部连续（中间反弹一次即清零，与 F4/kickstart-burn 同一连击语义）+ 停腿
+ `paired_kill` 事件（可回放）+ ABORT 判决 + 按课程下发云端 halt。
- **前提闸比判得准更重要**：对端账本末条 `run_start.rotateSeed` ≠ 本课声明的 V 时**直接跳过**
  ——不同种子流的读数不成对，拿错配读数杀一条**跑在正确 V 上**的腿，比漏报更贵。
- **浮点边界**：`0.37 − 0.40 = −0.030000000000000027`，直接 `< −0.03` 会把「恰好压在阈值上」
  判成杀臂 ⇒ 比较加 `1e-9` 容差（阈值是 pp 量级，容差只吃二进制表示误差）。

**② §2.5 跨臂核对刻意只告警、不停止**（计划原文写「不等即停」）。拆成两类：本课声明 V ≠
实际生效 rotateSeed ⇒ **拒启**（唯一无歧义的错配，代价是一条腿按错种子流跑满 80 轮）；跨臂不等
⇒ 响亮 WARNING。理由：跨臂只能读对端**账本的末条 run_start**，而账本是历史累积——对端刚开课
还没写、或对端上一腿用旧 V，都会让「不等」成立而并没出错配。fail-fast 闸门放在**开课那一刻**
（控制台回执一屏：同 V 课程表 + 各臂账本读数），理由写在 `biz/paired.py` 头注里。

**其余落地**：毒包熔断的控制台面（`CourseMatrix` 毒包横幅 + 「解冻」按钮 →
`actions/poison.ts::unfreezeJob` → `POST /admin/unfreeze`；job_id 形状错 = **400** 不是 409，
判据 `jobIdError` 路由与动作层同源）；`tests/trainer/test_remote_failure_policy.py` 补上
「`JobFailedError` 之后不得自动重发同 job_id」的专门回归（发布钩子钉零重发）。

**lesson**：计划里那些「必须有人/闹钟执行」的规则，最后都会退化成「规则不存在」——
把判据写成纯函数 + 一个会落账、会停腿的守卫，比在计划里加粗一句话便宜得多。

**门禁**：`bash tools/githook/nn-python-gate.sh` = **1986 passed**（ruff+mypy+全量 pytest）；
`cd dashboard && bun run typecheck && bun run test` = **1020 pass**、`bun run build:ui` 三份 bundle 绿。
⚠ 根 `bun run check` 的 `tsc` 被工作区另一个 agent 的**未跟踪**在飞文件挡住
（`tools/sim/perf-conv-phases.ts:42/47`、`tools/sim/perf-sampler-pack.ts:14` 的 TS6133）；
根测试面单跑 = 绿。

---

## §26 探针 A 补强结果：God-1命 在本段崩盘 seed 上 low% 46.9% ⇒ 开局桶【不封存】，第二轮"环境致死"判断被推翻（2026-09-21）

**做法**：`eval-course-ckpt --course nn-training/levels/ladder-c20-lives1.jsonc --policy god
--games 800 --seed0 414000`（1 命 / level 0 / hard，与 NN-1命 it175 判决同段同 seed），
与 `docs/x20-dissection-414000.md` 附 B 的四桶名册逐 `(stage,seed)` 配对。预注册判定线：
「若 God-1命 在 275 个开局事故 seed 上 low% 仍 ≥60%，开局桶封存」。

**结果（God-1命，414000×800）**：

| 组 | n | mean | low% | pass% |
|---|---|---|---|---|
| 全段 | 800 | 6.78 | **50.2%** | 16.5% |
| 开局事故 A_opening | 275 | **7.08** | **46.9%** | **17.8%** |
| B_gap | 9 | 6.00 | 66.7% | 22.2% |
| 中段崩 mid | 272 | 6.48 | 53.3% | 15.8% |
| 残局 clutch | 123 | 6.77 | 51.2% | 15.4% |
| NN 通关 seed | 121 | 6.85 | 48.8% | 15.7% |

分关 low%（s2000 45.0 / s2001 43.5 / s2002 55.5 / s2003 57.0）；p10=0、p50=3、p90=20。

**判定：46.9% < 60% ⇒ 开局桶【不封存】。** 且这些 seed 对 God-1命 并不特殊——开局桶
low% 甚至**低于**其全段水平（46.9% vs 50.2%）⇒ **它们不是环境硬局，是 NN 特异的失败模式**
（同批 seed：NN-1命 low 100% / mean 2.08；God-1命 low 46.9% / mean 7.08）。

**推翻的结论**（第二轮 train-following §6，基于 it30 时代 10-seed 小样本）：
①"环境致死成分坐实"——那 10 个 seed 是 **it30 的崩盘集**，与 it175 的 275 局不是同一
pop，用 A 批样本外推 B 批是 methodology §1.2/§1.3 的老毛病；②"开局桶即便学满也喂不饱
low%"——本段实测 God-1命 把同批 seed 的 low 压到 46.9%，可动空间（≤46.9% 的低分率）
是真实存在的。§0.2 合规：God 只作**存在性**参照，不设门。

**附带坐实**：God-1命 全段 low 50.2% 高于 NN-1命 35.5%（B 腿把 NN 的下限做得比教师好了），
但在 NN 的崩盘 seed 上 God 显著更好；且 God-1命 在 NN 通关的 121 局上 pass 仅 15.7%
（p10=0）⇒ **"下限高上限低"再次成立**，两臂互补。

**方向影响**：开局桶（275 局 = low 的 97%）回归最大可动目标；若 NN 在该桶 low 率降到
God-1命 的水平，全段 low% 上界改善 ≈ −18.6pp（149/800）。它要求的不是奖励定价（x20-floor
已否）而是**"低接敌/慢节奏"的行为模式**（P0-1 的因子：God 把挨打额度摊在 2117t vs NN 525t）
⇒ 与 train-following 第一轮的 λ 信用窗 / 开局 shaping / 搜索蒸馏候选直接对接。
数据已归档：`docs/x20-dissection-414000.md` §4 + 附 B 新增 `god1_kills/god1_clear` 两列；
原始 `tmp/god1-414000.jsonl` 可丢。

---

---

## §25 x20 判决段解剖数据归档入库：docs/x20-dissection-414000.md（2026-09-21）

**动机**：§19–§22 的实测全部落在 tmp/（随时被清理）。已把三臂配对原始数据（NN-1命 it175
判决段 800 局 × NN-2命 × God-2命，414000 段）+ §22 三桶名册 + it30 时代 20-seed 配对
（nn-vs-god.txt）归档为 **`docs/x20-dissection-414000.md`** —— 此后为正本，tmp 原件可丢。

归档内容：§1 分桶汇总（A_opening 275 / B_gap 9 / mid 272 / clutch 123 / pass 121；各桶
两命通关率与死亡 tick 中位）· §2 低分局死亡时间分布（n=284：≤600t 29% / ≤900t 73% /
中位 736t；100% gameover、timeout 0；dmg 均值 213 ≈ 额度 81%）· §3 分关三臂 pass 表 ·
附 A it30 时代 20-seed 逐种子配对（LOW 组 God-1命 8/10 也死、死前 6.70 vs 1.00）·
**附 B 逐 seed 三臂明细 800 行 CSV**（含 bucket 列 = dissection-414000-seeds.json 全量；
分桶/分布/配对差/McNemar 均可由该表重算）。

对既有章节的回填：§22 的 seed 名单指针（原 `tmp/x20-steady/dissection-414000-seeds.json`）
⇒ 归档文档附 B；§20/§21 的产物 jsonl 同理。复核新数（与 §22 一致或补强）：低分局死亡
中位 736t（§22 记 735，逐 seed 重算值）；mid 死亡中位 1569t（§22 记 1559，同为中位口径
微差）；clutch 桶 NN-2命通关率 67.5% / God-2命 65.9%（§22 的"89% 至少一方可转化"为并集口径）。

**探针 A 复盘（方向裁决依据，train-following 第二轮 §6）**：God-1命 在 it30 时代 NN-LOW
seeds 上 8/10 也死、死前产出 6.70 vs 1.00，但那 10 局 God 仍 6/10 kills≤3 —— ⚠ 该项推断
**已被 §26 的本段全量实测推翻**（那 10 个 seed 是 it30 崩盘集，与 it175 的 275 局不同 pop）。
**已完成（见 §26）**：414000 段 God-1命 800 局 × 附 B 名册配对——275 开局事故 seed 上
low% = **46.9% < 60% ⇒ 开局桶不封存**；God-1命 全段 low 50.2% / pass 16.5% / p10=0。

---

---

## §24 C 双臂停腿结算：无结论 —— kk=1 洗掉起点，C-0 it58 云机失联（2026-09-21）

**终局**：C-w 跑满 it176（06:22停）；C-0 止于 it57（02:44），it58 起云机失联、
3×1800s 超时空转（进程活着，worker 没回来）。verdict：**无结论**（§3：末配对点
it55 差 −0.7pp，|Δ|<2）。

- **配对差轨迹**（C0−Cw，日常）：it5 −1.7 / it10 −0.7 / it15 +0.2 / it20 −2.2 /
  it25 −4.7 / it30 −4.6 / it35 −7.6 / it40 −7.0 / it45 +2.8 / it50 −5.7 / it55 −0.7。
  中点杀臂条件（连续 2 点 <−3pp）在 it25+it30 触发，**当时没执行**（凌晨无人值守）——
  但事后看杀不杀都不影响 verdict（ endpoints 收敛到同带）。
- **根因之王：kk=1 开头把两臂都洗回 ~50**。it1 kl=0.90，kickstart loss 0.26–0.35
  连烧 30 轮（锚主导更新，惜败项淹没其中）；it31 锚释放后政策坐在 BC-like 区
  平摆（46–56，mean 5.2–6.1），C-w 又跑 140 轮也没爬回 B 终点（~34/7.7）。
  **C 未经检验，不是 C 无效** —— 治疗组和对照组一起掉进同一个坑，差值量的是坑壁。
- **C-0 it58 云机失联**（02:45 后零回传）：进程活、job 照发、worker 消失。
  候选：隧道轮转 / 云机 preempt（02:34–36 隧道确有 502 窗口）。下次开腿前先确认
  worker 心跳再点火；it58 起的空转超时 burn 了 3 小时 decoder findings 先记这里。
- **熵衰退伴随**：C-0 0.79→0.37（57 轮），C-w →0.51（176 轮）—— determinant 漂移 +
  平摆 = 学习卡死签名；熔断没触发（>0.25），但趋势 자체 红灯。
- **教训（续命腿铁律）**：continuation 从收敛权重起跑，kickstart 必须小开头
  （kk≈0 或数轮内衰减完），否则第一天全是"回锚"，治疗淹没。重开 C 的条件：
  小 kk + 配对（本次已证可用）+ 全程 remote PPO，三者缺一不开。
- 配对机制本身 ✅：it1 采集逐字相同（48074/477023）、it0 评估逐字相同（28/200）、
  `--rotate-seed` + McNemar 链路全通 —— 下次直接复用。

---

---

## §23 C 腿评审修双机制：阶跃改斜坡 + 配对改代码保证（2026-09-20）

外部评审 7 条，核后采纳 6（§5 rl-config 缺条目除外：rl-config 是 git-ignored 的 live
配置，不手改，留给开腿时控制台流程登记；课程前置已改写为"对称回落可比"判据）。

- **阶跃→斜坡**（评审致命伤 1，成立）：`where(kills>=10,1,0)` 经 `r=np.diff(phi)` 只剩
  第 10 杀一个 +6 尖峰，12 杀与 19 杀惜败拿同样的钱 —— 教的是"第 10 杀前别死"，
  不是残局转化。改为 `where(kills>=10,kills-9,0)`（wClutch 1.0）：19 杀 +10 / 12 杀 +3 /
  10 杀 +1 / 9 杀以下 +0 / 通关 +0，残局每杀 3.0→4.0。venv 实测与评审脚本一致。
- **`--rotate-seed` 配对旗标**（致命伤 2，成立）：全新跑 rotateSeed 带时刻抖动
  （`loop_core` 旧逻辑），同 `--seed` 不同秒起 = 种子流完全不同。新增显式覆盖
  （`biz/course.py::resolve_rotate_seed` 三级：显式 > 继承 > 抖动）+ CLI 旗标 +
  `tests/biz/test_rotate_seed_override.py` 6 例。官方门禁 **1903 passed**。
- **统计**（成立）：门 = 配对差 ≥+2pp **且 McNemar p<0.05**；|差|<2pp = 无结论；
  配对失败回退非配对 z、门提到 +5pp；中点杀臂改连续 2 点 <−3pp（单点误杀约半）。
- **半速/无结论风险**（成立）：双臂各半速约 85–90 轮，B 转折在 it90 —— 写进 §6⑤，
  无结论也是答案。**机制读数**（≥10 杀败局死亡 tick 中位数）已预注册进结算节⑦。
- 评审脚本 `tmp/x20-clutch-review.py`（只读）可用，改后重跑通过。

---

---

## §22 判决段解剖（414000 三份配对）：低分局 97% 是开局事故，金矿在残局+中段（2026-09-20）

方法：NN-1命（终点判决）× NN-2命 × God-2命，同 `(stage, seed)` 800 配对。
NN-1命 679 败局 = 低分 284 / 中段 272 / 残局惜败 123。

- **① 开局事故 275/284（97%）**：1命低分但2命同 seed 能打；死亡中位仅 735t
  （通关约 4000–5000t，开局 15% 处就死了）。**不可学，加权必须剔除**。
  三方都死的"环境硬局" = **0**（God 两命在 NN 的低分 seed 上全能打 >3 杀）。
- **② 残局惜败 123 局（18%）**：1命 10–19 杀未通关，死亡中位 3002t（打了 2/3 才死）；
  110/123（89%）至少一方两命可转化，其中 81 局教师同 seed 通关。
  分关 s2002 最多（43）> s2003（31）> s2000（29）> s2001（20）。
- **③ 中段崩 272 局（40%，最大桶）**：4–9 杀，死亡中位 1559t；153/272（56%）两命可救。
  可学性居中，是加权的主体量。
- **B_gap 9 seeds**（1命/2命 NN 都低分、God 两命能打；s2001 占 5）：教师示范价值最高，
  适合 BC 锚点或重点复盘，不适合大权重（量太小）。
- **C 腿靶子定稿**：clutch 123 + mid 272 = 395 局（~50% 败局）加权，275 开局事故剔除，
  B_gap 9 seeds 另作教师示范。seed 名单：**`docs/x20-dissection-414000.md` 附 B**
  （原 `tmp/x20-steady/dissection-414000-seeds.json` 已归档于此，见 §25）。
  （关键备注：这是"给可学局加权"，不是"给低分局加权" —— raw 低分加权会把 1/3 权重
  倒进开局事故，是 C 腿第一个坑，已绕开。）

---

---

## §21 God 两命对照（414000，800 局）：NN 追平均值、下限反超，差在通关转化（2026-09-20）

同段同关配（lives2 probe），God：**mean 16.31 / low 4.6% / p10 6 / pass 65.2%**；
对 NN it175（16.08 / 1.6% / 7 / 56.6%）：

- **均值追平**（−0.23，噪声内），**下限反超**（low% 1.6 vs 4.6，p10 7 vs 6）——
  NN 的局更"稳"， disasters 更少。
- **通关率差 8.6pp**（56.6 vs 65.2）：均值相等 + 通关更少 ⇒ NN 在败局里刷了更多杀
  （得分高但死），God 是"要么通关、要么早死"的高风险形状。NN 的瓶颈不在下限，
  在**上限转化**（把 10+ 杀的局转成通关）。
- **分关倒置**：NN 弱 s2000/s2001（1.5/3.0），God 弱 s2002/s2003（7.5/6.0）——
  NN 在 s2002/s2003 的 low% 上已超越教师（1.5/0.5 vs 7.5/6.0）。教师缺陷是分关的，
  不是均匀的；C（难局加权）啃 s2000/s2001 时，教师在那两关仍是可用参照，
  在 s2002/s2003 则不是。
- 口径声明（AGENTS §0.2）：以上只作对照基线，不作门、不作天花板。
  God 跑 800 局仅 41 秒（规则系统无推理开销）。
- 产物：`tmp/x20-steady/lives2-414000-god.jsonl` + `.run.log`。

---

---

## §20 两命对照：加一条命，低分局 35.5→1.6 —— 低分局≈开局事故（2026-09-20）

同权重（it175 终点）、同 414000 段 800 局、仅 `lives` 1→2（临时 probe 关配
`tmp/x20-steady/ladder-c20-lives2.probe.jsonc`，一次性，未入库）：

| | 1 命 | 2 命 |
|---|---|---|
| mean / low% / p10 / pass | 7.84 / 35.5% / 2 / 15.1% | **16.08 / 1.6% / 7 / 56.6%**（p50=20） |
| 分关 low% | 40.0 / 41.5 / 29.5 / 31.0 | 1.5 / 3.0 / 1.5 / 0.5（s2001 仍最弱） |

- **解读**：第二条命不是"线性多打几杀"，而是把**开局暴毙局转化成正常局** ——
  一命下 ~1/3 的局死于开局事故（≤3 杀），两命下同批 seed 几乎全能打（p50 通关）。
  低分局的本质是"没机会打"，不是"打不过"。
- **任务侧含义**（AGENTS §0.2）：命数是任务定义、不可动；但这个对比坐实了
  "下限主要由命数决定" —— 一命把开局方差判了死刑，而 A/B 两腿全在**学习侧**
  降方差，环境侧的方差源（开局死）原封不动。这就是 low% 难啃的结构性原因，
  也是 C（难局加权）该瞄准的靶子：LOW seed 里多少是开局事故 vs 真打不过。
- 产物：`tmp/x20-steady/lives2-414000-it175.jsonl`（800 行）+ `.run.log`。

---

---

## §19 x20-steady 终点判决（it175）：门边未过 —— 35.5 vs 35，差 4 局（2026-09-20）

**一句话**：终点权重 `x20-steady.it175.20260920-215502.json` 判决段
（414000，800 局）：**low 35.5%（95CI 32.3–38.9）/ p10=2 / mean 7.84** ——
字面门（≤35% 且 p10≥2）差 0.5pp（4 局）未过，但差距在噪声地板（~2pp）之内；
回测段（415000，800 局）：low 38.9% / p10=2 / mean 7.76，相对 it0 全面不劣，
回测门通过。B 腿最终结论：**有效、强改善、门边未过**。

| 段 | it0 | it135 | it175（终点） | 门 |
|---|---|---|---|---|
| 判决 low% | 42.9 | 39.2 | **35.5（−7.4pp）** | ≤35（−7.9pp）❌ 差 0.5pp |
| 判决 p10 / mean / pass | 1 / 6.71 / 10.2% | 1 / 7.28 / 12.8% | **2 / 7.84 / 15.1%** | ≥2 ✅ / 不降 ✅ |
| 回测 low% / mean / pass | 42.0 / 6.34 / 7.6% | 38.8 / 7.53 / 14.2% | **38.9 / 7.76 / 15.4%** | 不劣 ✅✅✅ |

- **不重跑刷门**：0.5pp = 4 局，重跑一次读到 34.x 的概率不小 —— 但那是 p-hacking，
  不是能力变化。字面未过就是未过，记下来，不动门。
- **短板定位（C 腿输入）**：判决分关 s2000 40.0 / **s2001 41.5（mean 全场最低 6.76）**
  / s2002 29.5 / s2003 31.0 —— s2000/s2001 是硬骨头，s2002/s2003 已提前达标。
  难局加权（C）若开，先看这两关的 LOW seed 是"学不会"还是"没学到"。
- **回测 40 轮零位移**（38.8→38.9）vs 判决 −3.7pp：段间差本身就有 ~pp 级抖动，
  日常–判决–回测三段互差 3–6pp 是本任务的常态噪声，不是哪段"背叛"了。
- **分布式评估验证**（§2026-09-20-eval-prefers-dist 首战）：回测走默认分布式，
  远端 800/800（self 519 / mac 221 / a95 36 / a97 24），**127s vs 本机 362s**，
  行数/口径一致。`--no-dist` 封存。
- 产物：`tmp/x20-steady/judge-414000-it175.jsonl` + `backtest-415000-it175.jsonl`
  及同名 `.run.log`。

---

---

## §18 x20-steady 停腿结算：B 有效但不足，且"稳"未被分离证明（2026-09-20）

**一句话**：175 轮（11:26→21:55，8.4M transitions）后停腿；日常 low% 44.0→~34
（it165 33.8 / it170 34.0，p10=2，mean 8.04），但正式判决只在 it135 测过
（414000：39.2% / p10=1，未过门）；B 明显优于 A，但转折点（it90）落在
**1.6× A 腿终身数据量**之后 —— 分不清"每轮更稳"还是"总量更多"，
"方差是主因"没有被证明。

- **两阶段曲线**：it0–85 横盘震荡（low% 37–48 无趋势，it40 检查点 44.2 若执行会误杀）；
  it90 起换挡（p10 翻 2、mean +0.5、low% 重心 −4pp）；it140–155 p10 回 1 四连后
  it160–170 重返 2。终点区（it165/170）日常口径其实已摸门（33.8–34.0 / p10=2），
  但 414000 段一直有 ~6pp 落差（§17），终点权重尚未判决 —— 结算差最后一跑。
- **与 A 对照（含混杂）**：A：115 轮 −2.8pp（2.76M）；B：175 轮日常 −10pp（8.4M）。
  B 的转折累计 4.32M = 1.6× A 总量 ⇒ A 若续命到同等数据量未必不转。课程自述的
  "单变量纯度"只覆盖了采样量+batch 复合，没覆盖**总量混杂**（且"12h 约 60 轮"的
  核算错了 3 倍：实际 ~3.6min/轮，跑出 175 轮；it40 检查点只占终身数据的 23%）。
- **p10 噪声再确认**：it140–155 期间 low% 稳在 38–40、mean 7.1–7.4，p10 却连摆 4 个 1
  —— p10 由 ~13 个局决定，门里 p10≥2 的分量本就有硬币性（降为辅助正确）。
- **上限无损**：mean 6.88→7.7–8.0，熔断线 6.19 从未接近；结局无超时；PPO（kl~0.012 /
  ent 0.55–0.65）与分关（终点全关优于 it0，见日常分关表）全程健康。
- **待办**：对终点权重（`x20-steady.it175.20260920-215502.json`）跑判决 414000
  （+ 回测 415000，因权重相对 it135 又走了 40 轮）再定 B 腿最终结论；若仍 ~38，
  则判"有效但不足"，下一步 C（难局加权）或接受环境下限（P0-3：God 在 LOW 组
  p10 也是 0）。

---

---

## §17 x20-steady it135 判决 + 回测：回测门过，判决门差约一半（2026-09-20）

**一句话**：it135 在日常口径（860001，400 局：low 32.8% / p10=2）看着已达标，
但池外判决段（414000，800 局，`--no-dist` 与 it0 基线同口径）只给出
**low 39.2%（95CI 35.9–42.7）/ p10=1** —— 门（≤35% 且 p10≥2）未过；回测段
（415000，800 局：low 38.8% / p10=2 / mean 7.53）相对 it0（42.0% / 6.34）全面不劣，
回测门通过。

| 段 | it0（x20-rebirth.it30） | it135 | 门 | 结论 |
|---|---|---|---|---|
| 判决 low% | 42.9 | 39.2（−3.7pp） | ≤35（−7.9pp） | ❌，只拿到约一半 |
| 判决 p10 / mean | 1 / 6.71 | 1 / 7.28 | ≥2 / 不得下降 | p10❌，mean✅+0.57 |
| 回测 low% / mean | 42.0 / 6.34 | 38.8 / 7.53 | 不劣于 it0 | ✅ −3.2pp / +1.19 |
| 回测 pass | 7.6% | 14.2% | — | ✅ +6.6pp |

- **日常口径偏乐观**：同权重日常 32.8 vs 判决 39.2，gap 6.4pp ≈ 2.2σ（两段 SE 合成
  ~2.9pp；计划称噪声地板 ~2pp）—— 日常只能看趋势，不能判决（与计划 §3 一致）。
- **B 腿定性**：改善真实（两段 low% −3~4pp、mean +0.6~1.2、pass 翻倍），但幅度只有
  门要求的一半；震荡未收敛（it80–135 日常 low% 在 33–41 带走）。方差是因子之一，
  不是全部 —— C（难局加权）或"下限由环境决定"仍在桌上。
- 判决分关（414000，200/关）：s2000 39.5 / s2001 44.0 / s2002 37.5 / s2003 36.0，
  s2001 最弱；结局只有 gameover/stage_clear，无超时。
- 产物：`tmp/x20-steady/judge-414000-it135.jsonl` + `backtest-415000-it135.jsonl`
 （各 800 行，seeds 414000–414199 / 415000–415199）及同名 `.run.log`。
- 下一步：训练跑到 12h 预算（~21:53）后，对终点权重重跑判决 414000 再定 B 腿结算。

---

---

## §16 x20-steady it76：中途停机 + 重启无损，代价是时间不是质量（2026-09-20）

**一句话**：it75 完成时停机、16:47 重启，it76 的 PPO 照常消费了停机前已采满的
50086 transitions —— 权重 / Adam / 种子 / 超参四续上，训练质量无损；
`samples=0` 只是新进程本地零新采的计数假象（quota 停机前已满），不是"没数据"。

- 恢复链（`trainer-cluster.log` 16:47:24–26）：`rotateSeed` 继承（corpus 轮转不断，
  §15.1 合规）、weights ← it75 落盘、entropy peak 继承、kickstart kk=0 不变、
  `resume iteration 76: keeping existing shards`（volume 已 50086/48000，
  batches=0）。`ppo_schedule@it76` 与超参逐字不变。
- Adam 动量经 opt blob 恢复（D5 连续性成立；云机侧 cache miss 重下 890KB，
  `opt_restore_sec` 6s vs 平常 0.03s —— 只多花 6 秒，状态不丢）。
- 真正的代价是墙钟 + GPU（hub 日志为证）：旧 job（`d387a…`）云端 16:43:39 回传时
  接收端已停 ⇒ 成果丢弃（白算一次）；新 job（`08018589…`）16:47:34 发布，云机
  16:51:42 才真正开工（两 worker 还 race 了一次，先认领的不下载、后者胜出）⇒
  round-trip 369s vs 平常 ~113s，其中 ~277s 是"有 job 无人认领"的 pickup 延迟。
- it80 回吐（low% 37.0→41.5）与重启无关：落在重启前噪声带内（it5 41.5 / it10 42.2 /
  it70 40.0），重启后 it77–81 的 kl/ent/policy/value 全正常。唯一观测缺口：it76 的
  rollout 监控是盲的（winRate/outcomes 全空），行为侧漂移那一轮不可见。
- 教训：重启尽量在 iteration 落账**之后**停；旧 job 若晚几秒回传本可复用 —— 偶发
  浪费，不值得为此加复用逻辑（cancel-stale 本来就是 §381 定死的语义）。

---

---

## §15 x20-snowball 立项：里程碑 bonus 腿 + god-prefix 实现一半后否决 revert（2026-09-19）



**假说证实**：通关局 1.22 pu/千tick vs 死亡局 0.64、早期死亡 0.20（2 倍差，存活
归一化后依然）—— 开局拾取缺口是病，中盘到达率是症。新腿 thesis 单变量：
wMS8/12/16 = 6/9/12（edge-trigger 数值已验）；其余（schedule/batch/gamma/容量/
开局）全控制。bc = it30，判决段 413000，it40 主检点 kills<7.0 停。CourseConfig
校验通过，待用户手工开训（agent 不得启动）。

**否决记录**：god-prefix 中盘开局做到 exporter 分支一半时叫停，全 revert
（git diff 零残留）—— prefix 跳过开局，而缺口在开局，药不对症；fallback 改
powered-opening（--player-level）/wPickup 剂量。re-warm（peak 在降温后，证伪）
与加 batch（plateau 在噪声带上清晰可见）同样证据性否决。详见 DECISIONS
§2026-09-19-x20-snowball。

---

---

## §14 x20-rebirth 终点结算：池外 it30 胜出但 c06 回测全超限，无合格终点 + 旧能力丢失（2026-09-19）



**池外段 412000**（800 局配对）：bc 3.3%/3.85杀 ｜ it30 **7.5%/6.10** ｜
it96 8.0%/5.94。it30 vs it96 互不可区分（Δpass −0.37σ，Δkills 0.15<0.5 量程）
⇒ 取 kills 高者 **it30 为终点候选**。超时全 0。

**回测 c07**（410000）：it30 39.1% vs bc 30.4%（+3.7σ），dmg −5% ⇒ 通过；
附带治好 bc 的变体偏科（s2001/s2003 19.5%→36%+/44%）。it96 同样通过。
**回测 c06**（405000，bc 主场）：it30 pass −11.2pp（−4.6σ）dmg +13.4%
（CI 不重叠）⇒ 超限不得为终点，顺延 it96；it96 pass −12.6pp（−5.2σ）
dmg +17.4% ⇒ 同样超限。**全超限 ⇒ 无合格终点，判语"旧能力丢失"**。

教训：c20-1命 dense-only 梯度与 c06 主场解法冲突（主场 −12pp），但与 c07
兼容（+6~9pp）—— 容量/遗忘权衡，不是学不动。课程结算节已回填，行源
`tmp/x20-settle/*.jsonl`。

---

---

## §13 x20-rebirth 停腿结算：it97 意外退出（非门限触发），plateau 判负（2026-09-19）



**停腿原因**：trainer 进程意外退出（console 注记 PID 21560），卡在 it97
rollout→PPO publish 之间。it97 rollout 已收齐（132 局 9.85% / score 0.348），
PPO 未跑；最后归档权重 = it96。gate-halt-mode 全程 notify——**没有任何熔断/
横盘门限触发停腿**，是事故停，不是规则停。

**终点数**（贪心锚点 860001，400 局）：it95 8.5%/6.61杀 → it90 6.5%/5.58 →
it85 4.8%/5.58。it85–90 的探底是噪声（it95 已收复），但 it30–95 共 65 轮
kills 5.6–6.9 原地踏步：8 杀里程碑从未摸到（最好 it30 6.91），pass 门 30%
最高仅 12.5%（it30）。it40 主检点通过（6.42 > 5.4）是本腿唯一达标的门。
横盘条款字面未触发（it95 +18.5% 打破计数器），事实 plateau 成立。

**课程三问结算**：① 4v1+续航拼出 20 杀——否（plateau ~7 杀，离 20 差 3 倍）；
② dense-only 配方——**是**（超时全程 0%，苟均衡不存在，换血 dmg +4~11% 安全，
PPO 全程健康 KL~0.02 / entropy~0.7）；③ kills 当进展读数——是（单调可读，
方差行为符合预期）。

**待办**：M2 三选一（kills 最优 it30 / pass 最优 it30 / 末 it96）+ 池外段
412000（800 局）判决 + c07/c06 回测门，终点才能归档。

---

---

## §12 x2-rebirth 结课：承伤 106.4→33.9（−68%），终点取 it15 而非末 it；「有效训练量只有前几轮」（2026-09-18）

**一句话**：a2（1 敌关满分）的权重**热启**到 ladder-c02（2 敌 / 6 关），25 轮后停腿。
承伤 **106.4 → 33.9（−68%，配对 CI 不重叠 = 显著）**，零伤通关 37.0%→77.5%，
pass 81.0%→95.0%；通关耗时 928.7→1002.1（**+7.9%，CI 大幅重叠 = 无显著变化**）。
**迁移链成立，判决 = 达成**（承伤主端点达标 + 耗时约束 ≤+10% 守住 + 无掉队关；单 run）。

### 判据走势（锚点半区 300 局，seed0 860001；bootstrap 95% CI）

| it | dmg/局 [95%CI] | 通关 ticks [CI] | pass | 零伤通关 |
|---|---|---|---|---|
| 0 | 106.4 [ 97.2,115.8] | 928.7 [885, 971] | 81.0% | 37.0% |
| 5 | **33.3 [ 26.7, 40.7]** | 909.0 [868, 951] | 92.3% | **80.9%** |
| 10 | 37.7 [ 30.2, 45.5] | 963.0 [923,1006] | 93.7% | 77.2% |
| **15** | **33.9 [ 27.2, 41.7]** | 1002.1 [959,1045] | **95.0%** | 77.5% |
| 20 | 46.1 [ 38.2, 54.9] | 972.0 [930,1012] | 96.0% | 70.5% |
| 25 | 41.6 [ 34.2, 49.7] | 1000.4 [957,1042] | 96.0% | 71.5% |

### 终点 = it15（同种子配对，n=300）

- **it5 vs it15**：承伤 Δ=+0.6（配对 SE 3.9；**变差 41 局 / 变好 41 局，完全对称**）
  ⇒ 承伤不可区分；pass 92.3%→95.0%（b01=10/b10=2，pd 4.00%，McNemar 双侧 **p=0.039**）。
- **it15 vs it25**：承伤 Δ=+7.7（SE 3.6 ⇒ **z≈2.1，it25 显著更差**）；pass +1pp 不显著
  ⇒ it25 是拿承伤换 1pp 通过率。
- **掉队探测**：it5 的 bc 关 **64% < it0 的 74%**（唯一相对 it0 退步的关）⇒ it5 出局；
  it15 六关全部 ≥ it0 ⇒ 无掉队。
- 已另存 `nn-training/weights/x2-rebirth-best/x2-rebirth.it15.best.json`（防 `keep_iters` 清理）。

### 三条纪律（后腿必须继承）

1. **连续量结论必须带 bootstrap CI**。我曾按点估计判「耗时反向 +9%」，加 CI 后
   **完全在噪声内、结论不成立**。⇒ 不带 CI 的连续量结论不进结算节。
2. **终点 ≠ 最后一个 it**。承伤在 **it5 就见底**，后 20 轮零改善、it20/it25 还回退
   并往「更快但更脏」漂 ⇒ **每个 eval 点记承伤，最优 it 立刻另存 `<课>-best/`**。
3. **横盘宽限只给一次、上限 +10 轮**（本条即该先例的出处）：x2 在 **it20** 触发横盘条款，
   用户裁定宽限到 **it25/it30** 再看一次；宽限后 it25 承伤仍显著更差（z≈2.1），
   遂停腿取 it15。**不得二次宽限** —— 否则退化成 x3-start 那种「再等等」跑到 333 轮（§10）。

### 其它结论

- **power 盲区没修**：ac 关 pass 30%→96%，但 `firstHitKind` 仍是 100% basic
  （**先打 power = 0.0%**）⇒ 靠「别的能力」赢的，不是靠先打 power。
- 机器：KL 峰值 **0.0142**（a2 全程 mean 0.0059）⇒ 位移是 a2 的 1.5–2.4 倍，
  再次印证 a2 的「位移是杠杆」归因（§11）。
- **有效训练量只有前 5 轮**（≈12 分钟），后 20 轮（≈50 分钟）是浪费 ⇒ 后继课程据此
  把 `iters` 砍到 40、`eval_every` 改 3（见 `curricula/x3-rebirth.jsonc` L10）。

### seed 台账（池外段占用，L3 纪律：改段 = 换判决条件）

`grep -rn "seed0 40xxxx" nn-training/curricula/*.jsonc docs/*.md`（2026-09-18 实测）：

| 段 | 占用者 |
|---|---|
| 400000–400199 | x3-power（含冻结基线）+ x3-chip-k0/k05/k10 |
| 400200–400399 | 已用（x3-credit-p6 文件头注明） |
| 400600–400799 | x3-credit-p6 / -r2（另：h3-geo 池外在 ladder-c03 上复用 400600 段，关卡空间不同） |
| **400800–400999** | **空闲** ⇒ `x3-rebirth` 预注册此段，中途不得改 |
| 401000–401799 | h4-geo-it35 / h4-nolane-it55（ladder-c04 单关 800 局，2026-09-29） |

---

---

## §11 x1-rebirth-a2 结课：从零臂达 **100% / 0 伤**；「位移不足」归因被验证（2026-09-17）

**为什么记这一笔**：这是本项目**第一次从随机初始化出发、不靠蒸馏**把一条 ladder 腿打到满分，
且**承伤压到近零**。更重要的是它把 §10 留下的问题（x1-rebirth 为何 42 轮无进展）**干净地答掉了**：
不是奖励权重不对，是**每轮位移太小**。这条结论会影响后续所有从零臂的设计。

### 一、结果

| 口径 | 起点（scratch） | **a2 @ it45（evaluated）** | 对照 |
|---|---|---|---|
| **eval argmax**（部署口径） | 0.05 | **1.0000** | God AI **0.95** / it333(BC) 1.00 |
| 训练内 rollout wr | 0.096 | **1.0000**（it42–46 连续 5 轮满分） | — |
| **承伤 dmg/局** | **81.3** | **0.877**（`phits=0.0000`） | God AI **55.4** / it333 3.8 |
| ticks/局 | 1432 | **227** | God 439 / it333 360 |
| shots/局 | 22.8 | **3.18** | it333 5.3 |

⇒ **同时达成满分与近零承伤**：「0 伤」这条任务定义（§10 记的用户裁定）**第一次真正落地**。
⇒ 承伤比 God AI 低 **60 倍**以上 —— 这不是「追平规则教师」，是**在教师做不到的维度上超过它**。

### 二、它验证了什么（x1-rebirth 的失败归因）

x1-rebirth 跑 42 轮后**衰退**（it19 峰值 0.168 → it42 0.063），当时定位到三个疑点：
奖励权重失衡 / 缺朝向信号 / 位移太小。a2 用**单侧改动**（放大位移 + 修奖励的边际比）证伪了前两个是主因。

**位移证据（三条，全部同向）**：
| 指标 | x1 | **a2** |
|---|---|---|
| KL（轮内位移） | mean 0.0029 | **mean 0.0059**（max 0.00919） |
| entropy 降幅 | **5% / 42 轮** | **44.65% / 46 轮** |
| 移动分布归一化熵 | 0.9852（19 轮，几乎没动） | **0.919–0.946**（明显出峰） |

⚠ **反向警示**：KL **自始至终没进过 0.01–0.03 那条「目标带」**（46 轮 0 次）。
⇒ 那个带是**拍出来的、错误的**：0.005 量级 + 行为分布成形就已足够。
（教训：不要用「某个看起来合理的区间」当硬判据；用**行为分布是否出峰**当判据。）

### 三、三条可复用的方法论（比结果更值钱）

1. **「排序正确」≠「行为会照排序走」**。x1 的奖励梯度实测是单调正确的
   （0伤通关 +5.35 > 换血 +4.22 > 冒险 −2.25 > 苟 −3.0 > 死亡 −5.75），
   但策略仍学会苟 —— 因为按它当时的技能，冒险 EV ≈ `0.05×5.35 + 0.95×(−5.0) = −4.48`
   **差于**确定的苟 −3.0。**策略走的是「技能条件下的期望」，不是设计者的收益排序。**
   ⇒ 任何奖励设计都必须按**当前技能**算 EV，而不是按「学会之后」算。
2. **奖励权重必须用真实语料标定**。初版 `wDmg=0.3` 是按 `dmg≈3.77/局`（BC 的数）标的，
   而真实语料实测 `dmg≈99.7/局` ⇒ 承伤项被放大到 **−29.9**，是所有正项之和的 **22 倍**，
   把全部正信号压平。⇒ **不能从别的策略的数外推**。
3. **杠杆是「边际收益/成本之比」，不是终局项**。让「走」成为最优的那一步是实测
   「每多走一格」的承伤成本 ≈ **+2.39 dmg/格**：v3 下 `+0.1 收益 vs −0.12 成本` ⇒ 每格净亏 0.02
   ⇒ 策略最优是「坐」；把 `wExplore 0.1→0.2`、`wDmg 0.05→0.03` 后边际转正为 **+0.13/格**
   ⇒ EV 表翻转为 **走 +3.98 > 坐 +2.80 > 莽 −0.89**。
   期间曾误以为「调 timeout」能翻转 —— **不能**，timeout 只是常数项，改不动边际比。

### 四、a2 的最终配置（可作从零臂模板）

```
起点      bc=scratch-init.json（seed 7，非 BC），kickstart_ref=false，warmup=0
位移包    kl_coef 0.05→0.02、lr 3e-4→5e-4、epochs 4→6   ← 本腿的主假设
奖励包    wKill 3.0 / wHit 0.6 / wWin 2.0 / wDmg 0.03 / wShot 0.05 / wExplore 0.2
终局      lives_exhausted −5.0 / timeout −2.0
采集      target_transitions=24000（严格样本量配额，steps 恒定）
```

### 五、局限（不要外推）

- **本关是 1 敌关**（ladder-c01，每关 1 个 basic/power 敌、max_ticks 1500）。
  「100% / 0 伤」是在**这个难度**上取得的，**不可外推到多敌关**。
- `cellsVisited` 是**半解**：它奖励「走到没去过的格子」，不奖励「朝敌人走」
  （39 个 metric 里没有距离/朝向类）。本腿能成，是因为在 1 敌关里「到处走」足够碰到敌人。
  多敌关是否需要真正的朝向信号，**尚未验证**。
- ⚠ `metrics_stats.jsonl` 的 `mean` 是 **per-step**，不是 per-game；与 eval jsonl / shard 的
  局末累计**不可直接比**。本腿中曾因此误判「cells 下降」与「wShot 生效」两次。

### 附：rollout 开销的两个零风险实测（随本腿顺带做，2026-09-17）

> 详版方案文档**未签入**（用户要求）。以下保留结论，避免随文档一起丢失。

- **obs 压缩比 326×**（zlib-9 与 gzip-9 同量级；**零字节占 98.0%**）：
  每局 obs 0.41MB → **≈1.3KB**；后期态整轮 1043 局 0.43GB → ≈1.3MB。
- **6/16 obs 通道恒零**（通道 0/2/3/4/5/12），另 3 个近死（9/13/15，<0.1%）。
  **不是 bug**：`src/nn/obs-encoder.ts:106` 的 v3 变更说明提到「冰面横向速度」等
  **关卡特性通道**，而 ladder-c01 是**空场无冰面/无传送带** ⇒ 这些通道天然为空，
  换到带地形的关卡会活起来。
  ⇒ **砍通道要 bump `OBS_SCHEMA_MAJOR` = 全部历史语料与归档权重作废** ⇒ 不值得，
  记入「下次 schema 升级的输入」。
- **背景**（为什么值得看）：rollout 占每轮墙钟 **42%**（a2 实测 2830s/6731s），
  而 **GPU 是常开 notebook** ⇒ 那段时间在烧配额。
  ⚠ 且**减 `target_transitions` 不省总时间**——总墙钟 = 轮数 × 每轮墙钟，
  rollout 与 ppo **都正比于 target** ⇒ 总墙钟 ∝ 总样本量。
  ⇒ **唯一有效方向是「提高并行度」或「降低每局开销」**。
- **另一个更值钱的方向**（零代码）：`it46` 的 rollout 节点分布是
  self 399 / mac 200 / **a95 6 / a97 6** ⇒ **本机承担 98%，两个远端节点各只跑 1%**。
  修好它们即 **2×**（省 ~21% 总墙钟），性价比高于任何代码改动。

---

---

## §10 x1-rebirth 开课（纯从零臂）＋ 严格样本量配额机制落地（2026-09-17）

**为什么记这一笔**：本笔含**训练架构变更**（采集配额的执行语义），按 §5 硬规则必须入账；
同时记录新腿「从零 ＋ 0 伤」这个**从未试过的新基准**，以及其奖励梯度的实测标定。

### 一、严格样本量配额（`target_transitions` 路线的执行侧，方案 A）

- **动机**：`seed_rotate` 控的是**局数**，而局时长随训练剧烈变化（随机态磨到超时
  ≈121 samples/局，学会速通后 ≈36 samples/局）⇒ 固定局数会让每轮样本量漂移 3× 以上，
  学习曲线被采样量本身污染。改为按 **samples** 配额后仍只剩「过冲几个百分点」的抖动
  （采集按整局补波）。**再往下压到严格相等**的收益是：`n` 恒定 ⇒ `n % mb` 恒定
  ⇒ **所有 minibatch 的 shape 恒定**（TPU 侧无 host 抖动）。
- **实现（新增 `per_stage_quota`）**：`worker/ppo/common.trim_shard_arrays()` +
  `load_episodes_common(per_stage_quota=)`。三条不变量：
  1. **截断在 GAE 之前** —— GAE 反向递推，先算完再丢尾部会让保留段的 adv/ret 全错；
  2. **截断处不改 `done`** —— 原为 0 时 `compute_gae` 自然用 value bootstrap
     （标准 truncated-episode 处理）；改成 1 等于假装局已结束、低估剩余回报；
  3. **逐关而非全局** —— 全局按序截断会把排在后面的关整关丢掉，破坏
     「短局关淹不了长局关」的分关独立达标不变量。采集侧补波与训练侧截断共用同一个
     `volume_waves.target_per_stage`，两侧不会漂。
- **全链**：`worker/ppo/engine.py`（`load_shard` 带 stage、`--per-stage-quota`、update 模式）→
  `trainer/loop_steps.py`（`_per_stage_quota()`，**自带 mode 门**使 serial 与 remote 不会一个
  gate 一个不 gate）→ `remote/{protocol,hub_client,worker}.py`（manifest 字段 + 校验，
  **先挡 bool** 因为 bool 是 int 子类 + worker 接线）。
- **新增共享解析器** `volume_waves.parse_stages_arg()`：采集侧（`_volume_stages`，失败
  **响亮 SystemExit**）与训练侧（`_per_stage_quota`，失败**静默返 0 = 全收**）策略仍不同
  （有意的），但「什么算可解析」从此同源 —— 消除「采集说合法、训练说非法」的裂缝。
- **单测** `tests/worker/test_ppo_quota.py`（4）：trim 边界（0 维字段不切 / `keep≥N` 零拷贝 /
  `keep≤0` 空）；逐关精确（**GAE 收到截断后的长度** ⇒ 证明截在 GAE 之前）；
  配额满丢整 shard 且不跨关借；`quota=0` 全收且 episode 字段集不含 `stage`。
  ⚠ 测试用**旁路 meta** 记录「episode ↔ stage」而不是 `zip` 位置对齐 —— 丢 shard 时位置会错。

### 二、x1-rebirth：纯从零臂（scratch init，不蒸馏）

- **立项依据**（§5/§8/§9 已记）：教师 God-AI 在 `arena2-acbc` 只有 66.25%；
  BC 丢失教师「先打 power」（首命中 power 33.3% → 0.5%）；七条腿 KL 全锁 0.0018–0.0027
  ⇒ **从零是唯一能离开「教师吸引域」的路径**。（另注：goal-nn §5 早就定过同路线，
  `docs/nn/legacy.md` §14 的 S1 过门是唯一先例 —— 但那是 **3 命 1 星**，学到的其实是「莽」，
  到 x10 冲不上去 ⇒ **不可当可行性证据**。）
- **初始化**：`worker/scripts/init_scratch_weights.py --seed 7`（trunk×0.1 / 头×0.01 / value×0.1）。
  朴素 kaiming 会让 logits 随机即 ±2000 ⇒ 熵≈0、首个更新自锁（实测 kl=11930 后恒 0）。
- **`kickstart_ref=false`**：它是相对 **`bc`** 的 KL 锚，而本腿 `bc` 就是随机策略 ——
  开着等于把策略钉在噪声上，且恰在 it1–30 探索窗口最猛。
- **「0 伤」＝任务定义**（用户 2026-09-17 拍板）：奖励加 `-wDmg*playerDamageTaken`
  （**唯一正确的承伤信号**；历史 `wDmg` 一直挂在死项 `playerHits` 上 ⇒ 从未真正惩罚挨打）
  与 `-wShot*playerShots`（反「原地狂射」：随机态 20.2 发/局 vs 学会后 5.26 发/局），
  terminal 梯度 `lives_exhausted=-5.0` / `timeout=-3.0`。
  **实测梯度**（`build_reward_fn` 真跑）：
  `0伤通关 +5.35 > 换血通关 +4.22 > 冒险 −2.25 > 苟(超时) −3.0 > 苟(狂射) −3.79 > 死亡 −5.75`。
  标定过程中的一个纠错：`timeout=-2.0` 时是 `苟(−2.0) > 冒险(−2.25)` ⇒ **保守仍占优**，
  −3.0 是由该梯度反推（`|timeout| > 2.25`）而非拍脑袋。
- **位移旋钮**：`lr 1.5e-4 → 3e-4`（goal-nn §7 与 scratch init 配套标定值）＋
  `kl_coef 0.2 → 0.05`（S1 训练期 KL≈0.03，是本项目 BC 起点 0.002 的 15 倍）。
  两处都要改（顶层 `lr` 与 `ppo_schedule` 第一段，运行时以 schedule 为准）。
  ⚠ `kl_cap` 在 remote/serial 路径**未接线**，别拿它当护栏；有效的位移旋钮只有 `kl_coef`。
- **起跑线实测**（200 局 / seed0 860001 / ladder-c01）：随机 **8/200=4.0%**（dmg 18508）
  ｜ God AI **190/200=95.0%**（dmg 11088）｜ it333 **200/200=100.0%**（dmg 754）
  ⇒ x1 对 NN 已被打穿 ⇒ **判据不能只看 wr**（会撞 100% 天花板），要看承伤/速度的连续量。
  另：ladder-c01 **每关只有 1 个敌人**（c 关纯 power）⇒ **「首命中 power」在 x1 上恒为 power、
  零判别力**，power 行为验证必须**升档到多敌关**（acbc）才成立。
- **状态**：工程就绪，**未开训**。另发现 `nn-training/weights/ladder-c01-bc/` **目录不存在**
  （`ladder-c01.jsonc` 的 bc 缺失 ⇒ 该课程当前开不了跑），待补。

---

---

## §9 T5 x3-credit-p6 结课：双 run 一致判负；奖励重定价路线关闭（2026-09-16）

**为什么记这一笔**：T5 主剂量臂（power 杀信用 2×）两 run 跑满＋800-verdict，冻结判决表
（课程文件头 §4，tie-break 加固版）给出二进制结论。这是结课存档：主端点/双池/指纹/
残差桶旁证一次落齐；`docs/nn/engineering.md` §8 本体不动（账本只增不改）。

**跑的是什么**：起点 `x3-start.it333`；相对 x3-start 唯一训练变量＝分敌种杀信用向量
（power 6.0 其余 3.0，残差桶补 bomb 未归因击杀）；`ladder-c03`；紧缰死段日程沿用；
30 轮/run。run1 训练 16:41→21:26（`run_start`×1，`iter_error`×2 均为 it1 hub 超时、
后恢复，`run_complete` 正常收官）；run2 21:29→22:33（`iter_error`×0，干净收官）。
终点 `nn-training/weights/x3-credit-p6/x3-credit-p6.it30.20260916-212523.json` ＋
`nn-training/weights/x3-credit-p6-r2/x3-credit-p6-r2.it30.20260916-223307.json`
（各 it1–it30 齐）。KL max 0.00218 / 0.00240（死水，符合设计）；rollout wr 均值
0.678/0.673、无趋势；日常 eval 锚点 0.65→0.67 / 0.67。

**主端点（power 曝光归一命中/千tick，判线 Δ≥+0.7≈4σ 且配对单侧 p<0.05，两 run 都过）**：
base 3.67±0.13 → run1 **3.59（Δ−0.08，z=−0.45）** / run2 **3.64（Δ−0.03，z=−0.18）**——
两 run 远未达线且方向为负，**主判据明确失败**（无需再算配对 p）。

**指纹旁证**（`phase0-fingerprints.ts`，口径同 T3；verdict 800 局 seed 400600 段）：
killer=power 61.1%→61.7%/65.7%（r2 +4.6pp，z=+1.02，Wilson 重叠，噪声）；
首命中 power 0.1%→0.3%/**0.0%**；C 0.555→0.567/0.560；归一命中份额
15.7%→15.7%/15.8%；**转化率三臂逐位相同 49.6%**。胜/败条件化不动
（败局 power 命中 0.32→0.41/0.25 vs 胜局 4.31→4.21/4.35）。

**胜率与 pd（二级/诊断尺）**：800 配对 run1 576 vs 577（Δ−0.125pp，28/29，
pd 7.12%，p=0.60）、run2 572 vs 577（Δ−0.625pp，33/38，pd 8.88%，p=0.76）；
锚点 200 对两 run 均为 134 vs 130（+2pp，pd 9.0%/7.0%，p 0.24/0.21）。
四条 pd 全落 5–10% 灰度带 ⇒ 按预注册「灰度带不单独判决」取不显著侧；
胜率门（Δ≥+5pp & p<0.05）两 run 均 FAIL。分关只诊断（run1 四关 ±0.5pp 内；
run2 abc−3/bcd−3 vs abd+2/acd+1.5，散布无方向）。

**残差桶旁证**（评审 P0，课程结算节要求）：`kills−ΣkillsByKind` 缺失
1.46%/1.92%/1.20%，不守恒局 3.00%/3.62%/2.62%，最大单局 2——与评审预测
（~1.4% 击杀/~2.5% 局）吻合，**单变量纯度成立**；已知残留（bomb 杀 power 无溢价）
量级不足以解释主端点的 −0.08/−0.03。总量 kills/eHits/dmg 三臂 <1% 波动；
shots −7.2%/−3.3% 而命中率 45.0%→48.2%/46.4% 反升＝"少放空枪"，**熔断不触发**。

**判决（冻结表 §4）**：**判负**。且是"可信的零"：两 run 内部一致度极高
（pass 差 0.5pp、主端点差 0.05）——与 T6（三臂散布 2pp）对比，本轮没有 run 噪声
掩盖效应的问题。解释：**不是信用方向错，是信用没转化成位移**；灰度带不触发
加剂量（wKillPower 3× 不开）。

**元层面（四腿七 run 连续零）**：x3-power / x3-step / x3-chip×3 / x3-credit×2 的
KL max 全部落在 **0.0018–0.0027 窄带**——无论改奖励哪一部分，策略位移同一量级 ⇒
**奖励重定价路线在 `ladder-c03` 上关闭**（DECISIONS
§2026-09-16-goalnn-t5-credit-negative）；pd≈8% 记为本分布噪声地板
（5–10% 带无判别力）。**后继唯一未试方向＝单旋钮放缰 A**（无奖励改动，
KL≥0.005＋pd 过地板为产出，待批准；用户手工开训）；若 A 后主端点仍不动则
执行器天花板分支单立项。

---

---

## §8 T6 剂量定案：全噪音；run 噪声地板≈2pp 实测；T5 开工条件（2026-09-16）

**为什么记这一笔**：k0 真复刻落 569/800，四臂凑齐。这是 T6 终判账（课程三文件
剂量行同步；DECISIONS §2026-09-16-goalnn-run-noise-floor · 全文 → 本文件 §33：地板规则＋wChip 判死）。
k05/k10 结算里的"待定"至此全部兑现，§7 本体不动（账本只增不改）。

**四臂定案表**（同批配对；k0 干净：单 run_start 零 error，eval 满血，KL 死水）：

| 臂 | 胜率 | Δ vs BC | dmg | kills | shots | pd | power/千tick |
|---|---|---|---|---|---|---|---|
| BC it333 | 576 (72.00%) | — | 124.24 | 2.411 | 14.55 | — | 3.76 |
| x3-power（旧 k0） | 553 (69.13%) | −2.875pp | 124.8 | 2.357 | 14.07 | 5.9% | — |
| k0 真复刻 | 569 (71.13%) | −0.875pp | 126.14 | 2.394 | 13.65 | 5.63% | 3.73 |
| k05 | 577 (72.13%) | +0.125pp | 122.18 | 2.409 | 13.01 | 8.13% | 3.73 |
| k10 | 558 (69.75%) | −2.25pp | 121.66 | 2.362 | 14.50 | 8.0% | 3.67 |

配对：k05−k0 +1.0pp（41/33，p=0.21/0.42，null）；k0−power +2.0pp（39/23，
单侧 0.028/双侧 0.056，定义边界）；k0 锚点 pd=5.5%（6/5，与 x3-step 逐数相同）。

**定案三条**：
1. **T6 全面判阴**：dmg/kill 四臂 51.5/52.9/52.7/50.7/51.5 无方向；指纹四臂复印
   （败局 power 命中 0.5–0.8，首命中恒 ~0）；T6 字面叙事（少挨打）证伪——k0 的
   dmg 反而最高（126.14）。"第二半裂"不成立（判例绑定＋shots t=−0.24＋日常反向）。
2. **+3pp 归档为 run 噪声**：复刻对（x3-power/k0，同配方/同起点/同超参/同批种子）
   自己就差 **2.0pp 且配对显著（p=0.028）** ⇒ run sd≈2.0/√2≈1.4–1.5pp；
   +3pp 相对 run 噪声 ~1.5σ；k05−k0 仅 +1.0pp（null）。H1 降级为不可测
   （≤run 本底）；倒 U 不需要假设。**教训：配对检验消对局噪声，
   不消 run 噪声**——纯噪声对 shots 配对 t=−2.46 照样"显著"，教科书 demo。
3. **方法论战利品**：单 run 总 SE≈√(1.6²+1.5²)≈2.2pp ⇒ 现有 +5pp 门线安全
   （5＞2×1.5＋余量，不动）；tie-break 六连 3:3（0.620/0.577/0.597/0.580/
   0.603/0.597 vs 0.60 门）⇒ **T5 立项必须去 C 门**（直接看首命中分布，
   全臂 0.0–0.5% 无争议），没有"以后再说"。

**§4/§6 caveat（只增旧账不动字）**：两条判负的幅度未经重复 run 验证
（x3-power −2.875pp 与 k0 −0.875pp 同配方可差 2pp）；判负结论本身不动
（配对显著＋方向一致），禁外推"有害/有益"，禁拿单 run p 值做因果断言
（McNemar/配对 t 一视同仁）。

**T5 开工条件**：① tie-break 加固（去 C 门）；② 冻结指纹口径
（`plan/t5-endpoint.plan.md`）维持；③ 关键臂自带 ≥2 run（新规：声称效应 <2pp
须跨 run 预注册 pooling，否则结算标「未过噪声地板」）；④ 路一 A 回 backlog
最底层（地板是 run 噪声不是 KL——证能动不解决测 ±2pp，门槛须按 run 本底重算）。

---

---

## §7 x3-chip-k05 结课：预注册池判阴，单变量池＋3pp 待 k0 定案（2026-09-16）

**为什么记这一笔**：T6 wChip 生存腿主臂（wChip=0.005）30/30 跑满＋800-verdict。
本条是结课存档（课程文件结算节同步）：预注册池给二进制结论，单变量池给待定结论，
"待定"二字是写给未来的门——+3pp 要转正必须过 k0，见下。

**跑的是什么**：起点 `x3-start.it333`；相对 x3-power 唯一训练变量＝奖励加项
`-wChip*playerDamageTaken`（wChip=0.005）；`ladder-c03`；紧缰死段日程沿用；
训练 09:03:55→10:35:17，run_start×4，iter_error×0，run_complete 正常收官；
终点 `nn-training/weights/x3-chip-k05/x3-chip-k05.it30.20260916-103347.json`
（wver `6896d65c1b40c44b`）。KL mean 0.001304 / max 0.002048（死水，符合设计）；
rollout wr 0.61–0.75 无趋势；日常 eval 锚点 0.650→0.675（+2.5pp 噪声内）。

**预注册池（vs 冻结 BC 基线 576/800）：判阴，干净零结果**：
终点 **577/800=72.125%**（Δ=+0.125pp；b01=33/b10=32，pd=8.13%，McNemar 单侧
p=0.5000/双侧 p=1.0000，完美对称噪声；分关全 ±1pp 内）。
dmg 124.24→122.18（−1.66%，≈0.6σ）；kills 2.411→2.409 持平；eHits 持平；
dmg/kill 51.5→50.7（−1.6%，bootstrap CI 跨 0）；shots 14.55→13.01（−10.6%，
唯一显著——但 kills/eHits 全平、命中率 45.8%→51.4% 反升，定性"少放空枪"，
非 s-dodge 式开火崩；日常口径 −4.7% 互证）。
⇒ **主判据未达标**（只记二进制，不写"字面成立"）；**熔断不触发**
（实质重于字面，噪声带执行）。

**单变量池（vs x3-power it30 553/800，同批同种子真对照）：＋3.0pp，判待定**：
**577 vs 553，Δ=+24/800=+3.000pp**；b01=54/b10=30，pd=10.50%，McNemar 单侧
p=**0.0058**/双侧 p=0.0116；**四关同向**（abc +1.5 / abd +3.0 / acd +4.0 /
bcd +3.5pp，目标关涨最多）。配对合法性：800 行配对键零失配；两批独立复跑的
基线 800 行×9 字段逐字段零差异（dmg 合计同 99392；course_fp 不同仅系课程文件
sha，与环境无关）。另：锚点 200 对 b01=13/b10=8，**pd=10.5%**（x3 系第一条过
10% 门的腿——动了，方向待定）。

**机制诚实话**：承伤从未下降（BC→power +0.4%，power→k05 −2.1% p=0.23）⇒
**T6 字面叙事「惩罚挨打→少挨打」未兑现**；唯一稳定改变的是开火频率
（kills/eHits 不降反升）；无 wChip 的 30 轮 PPO 全面退化而 k05 回到 BC 水平 ⇒
候选解释 H1「wChip 系住漂移的 PPO（防退化锚）」vs H0「x3-power 那次是运气差」，
**1 run vs 1 run 分不开 ⇒ 定案条件唯一：k0 同批复刻**
（k0≈553 ⇒ H1；k0≈576 ⇒ H0；落中间 ⇒ 看 k10 剂量斜率）。
30 局"退避" subgroup（shots −42%）系按结局选样，只作描述性旁证、充 k10
watch-item，不进判决（tripwire 只认全局配对数）。

**指纹旁证**（`tmp/x3-chip-k05/fingerprints-report.md`，census 配对）：四指纹逐值重合
（killer power 65.0% vs 64.4%、首命中 power 0.0% vs 0.1%、power 3.73 vs 3.76/
千tick、转化 49.3% vs 49.4%、败局 power 命中 0.49 vs 0.58）——开火方向没动；
分支判 F1 单独→T6 系已知门限硬币（§6 补记），不改判任何东西。

**后继（本条冻结时 k10 在跑 it9，k0 未开）**：k10 按 tripwire 跑完（shots 再下台阶且
kills 跟掉即熔断）；k10 收官→重启 eval 节点（对齐 epoch，k10 腿内缺口已声明不修）→
开 k0（串行；锁与目录隔离允许并行，但算力账不支持——采集顶满＋PPO 排队，
并行两头都慢，串行先拿 k10 答案）；三臂剂量表定案后立 DECISIONS 条目
（本条不同时立案：结局未定，早产不写）。
k0 按需条件已触发（单变量池待定），不再封存。T5 仍是主路径，不受本条影响。

---

---

## §6 x3-step it30 结课：可测性未恢复（工厂第二段复证）；主路径仍 T5（2026-09-16）

**为什么记这一笔**：课程文件状态是 **HOLD / 禁止开训**（2026-09-15 评审三项 P0 注销），
但 2026-09-16 经用户拍板**授权照原工厂第二段跑满 30 轮**（非误开，追认；仍非重设计 A/B）。
本条只结算**实际跑的那一处理**，不把结果外推到重设计草稿 A/B（单旋钮未测）。

**跑的是什么**（与 HOLD 期否决稿逐字同构，非重设计）：
- 起点 `x3-start.it333`；奖励 `wKill=4.0 / wHit=0.15 / wWin=2.0`；`ladder-c03`；30 轮；
- 日程 it1–20 `kl_coef=0.2, lr=1.5e-4` → it21–30 `kl_coef=0.03, lr=5e-5`（复合处理：缰绳÷6.7 且步长÷3）；
- `kl_cap` 键在配置里但 **remote 路径不接线**（§2026-09-15-goalnn-kl-cap-unwired），it1–30 无硬顶；
- `target_transitions` 缺席 = 默认关（动态采集）。

**主端点（预注册风格：it21–30 KL mean/max vs x3-power 同窗）**：

| 窗 | x3-step | x3-power | 比值 |
|---|---|---|---|
| it21–30 mean | **0.001940** | 0.001508 | **1.286×** |
| it21–30 max | **0.002665** | 0.002313 | **1.152×** |
| it1–20 mean（双侧同紧缰对照） | 0.001293 | 0.001171 | 1.105× |

按重设计草稿三支：**≤1.3× ⇒ 步长/缰绳无辜，问题在信号（奖励/信用）或执行器**。
未到「1.3–2× 部分放大」，更远未到「≥2× 可测性恢复」。`pd` 由日常 eval 离线配对补齐：
it0 vs it30 锚点 **200 对 b01=7 / b10=4，pd=5.5%，Δ=+1.5pp**（分关 Δ：abc +2.0 /
abd +4.0 / acd −2.0 / bcd +2.0pp）——`Δ≤pd` 封死 +5pp 可观测性，与 KL 支同判。

**二级观察（胜率，噪声内横盘）**：
- 训练 wr：it1–10 0.688 / it11–20 0.671 / it21–30 0.677，无趋势；
- 日常 eval 只读 `anchor_wr`：it0 **0.650** → it5 0.660 → it10 0.665 → it15 0.655 → it20 0.675 → it25 0.685 → it30 **0.665**（Δ **+1.5pp**，200 局 SE≈3.32pp 噪声带内；it30 的 0.6725 是 400 局混轨数，与 200 局 it0 不可比；分关 s2002 全程最弱 0.50–0.64）；
- 熵 it1–20 0.580 → it21–30 0.589（略抬，非熔断量级；`ent_break` 结构性不触发）；
- kickstart（对 BC 的 KL 幅值，非系数）it20 0.025 → it30 **0.060**：第二段离 BC 更快，但**单步 KL 几乎没放大**——位移在累积，步长仍是细步，与主端点一致。

**熔断/事件账**：
- it1 一次 `wait_job` 超时 1800s 后重启；it20 撞上 **hub 403 ip blocked ×5** 后异常退出——**未走 T7 ABORT**（`--remote-degrade-after 0` 下连败应响亮停腿，此处重试 5/5 后抛异常崩溃，T7 覆盖范围立缺陷单）；全程 `push_nodes=0`，走课程隧道 hub/pull（cloudflare×2 → Tailscale 直连 `100.124.208.62:8787`），HOLD 担忧的 auto→gpu1 未命中；07:30 第三次 `run_start` 跑完 it20–30；
- `run_complete` 07:49:10「正常收官（it30/30）」；**无** KL/ent 熔断；
- 轮内曲线无断点：it20→it21 单点 +55%（0.00148→0.00230）次轮即回落 0.00179，无持续台阶，与 x3-start it41 处同构。

**与评审 P0 的关系**：本结果**复证 P0-2**——工厂第二段（复合放缰+踩刹车）在 x3-start 333 轮已 max KL=0.00353，此处 10 轮同样抬不到 ≥0.005。**不**构成「任何放缰无效」；重设计 A（`kl_coef=0, lr=1.5e-4`）/ B（`kl_coef=0.03, lr=3e-4`）**仍未测**。

**权重**：`nn-training/weights/x3-step/x3-step.it30.20260916-074742.json`（wver `911b60ffa135e596`，it1–it30 齐，379114 B）。
**正式 verdict（2026-09-16 用户要求补跑，已执行，判负）**：`tmp/x3-step/verdict-it30-seed400000.jsonl`
（800 行，126.1s @6.3 games/s；行顺序与基线逐对对齐，seed 序列一致）：终点 **562/800=70.25%** vs
冻结基线 576/800=72.00%，**Δ=−14/800=−1.75pp**（判线 ≥616/800 且 McNemar 单侧 p<0.05 ⇒ 失败）；
配对 b01=12 / b10=26，pd=4.75%，单侧 p=0.9931（反向），双侧 p=0.0336（显著更差，只记判负+方向为负，
不做因果断言）。分关 abc 155/200=77.5%（+2.5pp）/ abd 150/200=75.0%（−2.5pp）/
acd 121/200=60.5%（−3.0pp）/ bcd 136/200=68.0%（−4.0pp）⇒ 目标 power 关全降，无拆东墙补西墙。
伴随量 kills 2.411→2.377（持平）、shots 14.55→13.44（−7.6% 但命中率 45.8%→48.7% 反升，无开火崩；
日常 eval 口径 shots −1.3% 互证）、dmg 124.2→126.5（持平）⇒ 熔断干净。
附带收获：本次 verdict 行**自带 census 指纹字段**（导出器默认已开 Phase-0），x3-step.it30 在
400000 段的画像半成品已免费到手；要做配对画像只需重跑基线一批。课程文件结算节已同步。

**指纹配对补记（2026-09-16；T5 换尺口径第一次实执行）**：补跑基线 it333 同段 800 局
（`tmp/x3-step/baseline-it333-seed400000.jsonl`，576/800 与冻结基线逐数一致，顺带复验证确定性），
`phase0-fingerprints.ts` 配对报告（`tmp/x3-step/fingerprints-report.md`）四指纹逐值重合——
killer power 64.4% vs 63.7%、首命中 power 0.1% vs 0.1%、power 3.76 vs 3.74/千tick、
转化 49.4% vs 49.5%、败局 power 命中 0.58 vs 0.57/千tick——主端点 Δ≈−0.03/千tick
（≈0.2σ），判线 +0.7 纹丝没碰。按冻结判决表第 4 行：**没学到**（与 KL/pd/胜率三支一致）。
⚠ 副发现（动摇 T3 tie-break 鲁棒性，**不动 T3 事实部分**）：同权重 it333 在 400200 段
C=0.620（F2 成立→tie-break→T5），在 400000 段 C=0.577（F2 差 0.023 未成立→F1 单独→T6）；
C 定义 =(没被杀＋最后才杀)/在场局，SE≈2pp，0.60 门限两侧全是 1σ 内——**T5/T6 标签是门限硬币，
事实（败局几乎不对 power 开火：两段 0.58/0.57/千tick，首命中 power 恒 0.1%）纹丝不动**。
T5 仍是主路径（T6 需另行批准＋破规立案），但后腿引用 T3 结论须带此 caveat；tie-break
加固（直接看首命中分布、去 C 门）留待 T5 立项时定，不在本补记改 T3 冻结规则。

**后继（不因本腿改判 T3）**：T3 已判 **T5 metrics v6（分敌种信用）**为主路径。立项 T5 时**必须**显式声明可测性策略：
- 要么先用单旋钮 A/B 之一证明策略能动（禁止再跑本复合段）；
- 要么主端点直接改 **pd / 权重指纹 / 分敌种命中**，不再依赖 per-iter KL≥0.01。
继续在本复合段加轮数 = 测不出任何奖励重定价（与 x3-power 判负同构）。

---

---

## §5 Phase 0 逐敌种画像（T3）：**败局 = 从不碰 power**，判决 T5（2026-09-15；`plan/x3-power-followup.plan.md` §T3）

**为什么**：800 局探针显示败局 = 早死少开火且「摊薄画像」仅占 2%，x2 时代的机制假设在本批不成立；
容量侧已核足够（67.5K ConvMixer、power 独占 ch9、30 维标量已入模型）。⇒ 先用**零训练成本**的
逐敌种画像定方向（T5 信用 / T6 生存 / 执行），再决定开哪条腿。

**新增埋点（只读观测，不回流 gameplay）**：`enemy_hit` 加 `targetKind`（唯一 push 点
`SimulationCombat`，与 `tank_destroyed.byId` 同构先例）；`tools/sim/export-eval-game.ts` 的
离线 eval telemetry 加 census：`hitsByKind`/`killsByKind`/`exposureByKind`（= 各敌种
「存活×接战 tick」积分，**④ 的分母**）/`firstHitKind`/`firstKillKind`/`killOrder`/`killerKinds`
（killer-kind 经 census 的 id→kind 表回查，已死/已清理的凶手也能归因）。采集器
`export-rl-rollout.ts`（codeHash 热路径）**未动**；报告器 `tools/sim/phase0-fingerprints.ts` 纯离线。

**口径提醒**：census 让 800 局离线探针由 ~92s 变 **118–130s（+28~40%）**，只影响诊断，不进训练。

**四指纹**（池外新段 400200-400399，四关各 200；基线 it333 与终点 it30 各 800 局，**两权重同判**）：

| 指纹 | it333(基线) | it30(终点) |
|---|---|---|
| ① killer-kind（谁杀了我，247/240 次死亡） | **power 64.0%**、fast 26.3%、armor 9.7%、basic 0% | **power 65.4%**、fast 23.8%、armor 10.4% |
| ② 首命中 kind（先打谁） | basic 74.0%、fast 25.9%、**power 0.1%** | basic 73.5%、fast 26.3%、**power 0.3%** |
| ③ power 在场 600 局 | 没被杀 32.0% / 最后才杀 30.0%（位次 2.39） | 没被杀 30.8% / 最后才杀 30.8%（位次 2.39） |
| ④ 曝光归一命中/千tick | power **3.62**（basic 9.49）、转化 49.5% | power **3.61**（basic 9.11）、转化 49.2% |

**胜/败条件化（③ 必须条件化，否则被「败局当然没打完」混淆）**：

| 子集 | power 在场局 | 命中过 power | 杀掉 power | power 占首命中 | power 命中/千tick |
|---|---|---|---|---|---|
| 胜局 558 | 405 | 396（**97.8%**） | 396 | 1 | 4.25 |
| 败局 242 | 195 | 21（**10.8%**） | 12 | **0** | **0.80**（basic 9.14） |

⇒ 败局中 NN 平均每局只在 power 身上落 **0.17 发**（它在场 ~213 tick），而败局凶手 **155/195 = 79.5%** 是 power；
胜局里 power 被打到 97.8% 且转化 50%（四种敌种里最高）⇒ **“打不死 power”不成立**，是“根本不开火”。

**分支判决（预注册 tie-break 原样执行，唯一）**：F1（①处刑 A=0.640）与 F2（②绕开 B=0.999、C=0.620）
**同时成立**，F3（③打不死 E=0.495 不满足）不成立 ⇒ tie-break 看 ② 首命中分布（power 0.1% < 50%）
⇒ **归 T5（metrics v6：分敌种命中/击杀列 + 按敌种加权奖励）**；it30 复算同判（A=0.654/B=0.997/C=0.617）。
T6（wChip）排序第二（① 也成立，但归属不在先；且须用户明示批准 + DECISIONS 破规条款——占位已在
§2026-09-15-goalnn-x3-power-negative）。⚠ ① 与 ② 是**同一机制的因果两面**（不碰 power → power 活着 →
它开火杀人）；若按「① 优先」读法则判决为 T6。两条读法的**共同事实**不变：【败局中 NN 几乎从不对 power 开火】。

**验证**：`tests/sim/phase0-census.test.ts`（从零埋点原始事件流独立重算四指纹逐值对账 + determinism 双跑）
与 `tests/combat-enemy-hit.test.ts`（targetKind 四敌种）共 12 用例绿；产物 `tmp/x3-phase0/*.jsonl` 可复现；
`bun run check` 绿；`freeze:check` 冻结签名不变（只加只读事件字段，未改行为）。另：同新段上两权重的策略差
= 69.75% vs 70.625%（Δ=+0.875pp）——与下一节的 −2.875pp 段不同不矛盾，只说明两权重在池外新段上无实质差异。

---

---

## §4 x3-power 结课：判负（2026-09-15；课程 `nn-training/curricula/x3-power.jsonc`「终点结算」节）

**为什么**：x2 门暴露的结构性差距——含 power 的关恒差 ~15-20pp——被归因于「伤害摊薄零代价」
（wHit 按次给分 ⇒ 打中两个各一枪与集中打死一个在账上几乎没区别，而 power 必须集火秒掉，
否则它的快弹先赢）。本腿是现有 metrics 语言下的可表达代理：**杀/中信用比陡峭化**
（`wKill` 3.0→4.0、`wHit` 0.3→0.15，即 10:1→27:1）。唯一**训练**变量 = reward params
（formula/scheme/terminal 不动）；唯一例外 = 护栏 `kl_cap` 0.2→0.006（护栏校准，非训练变量）。
30 轮跑满，正式 800-verdict **判负**。

**判决（同批配对，种子 400000-400199 池外新段，四关各 200；权重
`nn-training/weights/x3-power/x3-power.it30.20260915-174103.json`）**：

- 终点 **553/800 = 69.125%** vs 暖启基线 it333 **576/800 = 72.00%**，pooled **Δ = −2.875pp**
  （判线 ≥616/800 且 McNemar 单侧 p<0.05 ⇒ 失败）；b01=12 / b10=35，**pd=5.9%**，
  单侧 p=**0.9998**（双侧 p=**0.0011**，净 −3.35σ）。
- 分关（各 200，同种子配对）：abc 73.0%（−2.0pp，2/6）/ abd 75.5%（−2.0pp，4/8）/
  acd 59.0%（−4.5pp，3/12）/ bcd 69.0%（−3.0pp，3/9）⇒ **四关全降**，无「拆东墙补西墙」。
- 熔断轴**干净**（verdict 800 口径）：kills 2.411→2.357（−0.05 ≈ −1.3σ，噪声内）、
  shots 14.55→14.07（−3%，无崩塌）、dmg 124.2→124.8（持平）、ticks 995→974 ⇒
  非熔断停腿，是**跑满的干净证伪**（预注册「不升反降即停」按噪声带执行）。
- 训练（`tmp/x3-power/training_log.jsonl`，30 个 iteration 齐）：**KL it1 0.000581 → it30
  0.002133**（全程 max **0.00231**@it25；⚠ `kl_cap=0.006` **在本路径不接线**
  （remote/serial 无人消费，DECISIONS §2026-09-15-goalnn-kl-cap-unwired · 全文 → 本文件 §33）——旧文
  「从未咬合」改读为「该键未生效，谈不上咬合」）；rollout wr
  0.6292–0.7417 无趋势；日常 anchor（只读 `anchor_wr`）it0 0.65 → it30 0.64（128/200）
  横盘，最大 Δ+3.5pp ≈0.75σ；rotor gap 从未触发 ≥5pp×3 轮 ⇒ 无过拟合。
- 配对硬约束兑现：it0 vs it30 同种子 200 对 b01=4 / b10=6，pd=5.0%，Δ=−1.00pp ⇒ 策略
  在锚点上几乎没动（仅 10/200 翻转），与「pd<5% ⇒ 看不到 +5pp」的数学硬约束互证。

**八字判决（预注册分支，课程文件 284 行起原样执行）**：**「梯度无方向 / 执行瓶颈」**——
KL 仍 ~0.002 ⇒ **不得**写成「信用比无效」（后者须 KL≥0.01 而 Δ≈0 才成立），更**不得**外推
「信用比有害」（单腿 −2.9pp 显著仍可来自起点游走 + acd 噪声）。后继 = **metrics v6**
（分敌种命中列，TS+Python 全链），**不是**继续调 wKill/wHit 剂量。

**量纲勘误（P0，结课评审复算）**：账本口径的 **`transitions = samples`**（`biz/resume.py`
自声明「nSamples 之和」），ticks 只是 clocks；本腿实测 **samples/轮均值 23343 ≈ 2.33 万
transitions/轮**（ticks/轮 231924，samples/ticks = 0.1007 ≈ 1/K）。旧文「23.5 万 transitions/轮」
实为 **ticks —— 10× 误差**；c4-dodge 的「66 万+」同理（≈6.6 万 transitions）。本腿有效性
不受影响（固定 60 局/关，单位无关），但**一切「X 万 transitions」规划须按 samples 重算**
（60 万线 ≈ seed_rotate 1546/关 ≈ 6200 局/轮）。同错蔓延三处
（`curricula/x3-start.jsonc:66`、`_example-custom-stage.jsonc:77`、`plan/dynamic-rollout-volume.plan.md:26`）
+ `biz/volume_waves.py` 分子 samples 配分母 `est_ticks_per_game` 的 10×（已跑出「兑现 37% 触顶」
用例）⇒ 立缺陷单（T9）。

**事件账一句话**：wall clock 13:31→17:41 = **4h10m，其中训练仅 1h16m**（it2–it30 ≈2.6min/轮；
it1 独占 2h54m）。15:00 `wait_result` 超时 1800s → 15:02/15:03 HTTP 530 ×2 → 15:03–15:04
降级本机 PPO 时 `load_episodes` AttributeError ×3、5/5 耗尽 ⇒ **R9 降级落点被打穿**
（任何腿远端连败必踩同一坑，立缺陷单：§7 先复现后修，T7）；run_start ×10 / iter_error ×5 /
轮内 resume ×2 后 KL 与胜率曲线**无断点** ⇒ 判决不受影响。it15 中途 800 探针（预注册）
**显式注销**（非静默蒸发）。

**未做 / 后继**：metrics v6 立项（被 Phase 0 逐敌种画像门控，T3）；wChip 生存腿为备选
（须**用户明示批准 + DECISIONS 破 N3/R5 立案**，三者缺一不可，T6）；不加 rollout 量
（排序：结构先行，加量只做抬升后的收尾平滑器）。evalA it30 三写 `eval_summary` +
末条 `dropped=400` 脏行（settle 用 `total−settled` 反推）+ reuse 回填行缺 `anchor_wr`/`rotor_wr`
⇒ 立缺陷单（T8，控制台 `iters.ts` 按 iter 归并会读到）。

---

---

## §3 wDmg 死项修复：c6-dmgfix 基座腿就绪（2026-09-13，用户拍板「先做」）

**机制定案（代码核验，DECISIONS §2026-09-13-reward-wdmg-dead-term · 全文 → 本文件 §33）**：玩家非致命命中推
`player_damage`（累计 `playerDamageTaken`）、致命命中推 `player_hit`（`playerHits++`；
另一触发 = 3★ 星盾消耗，本族课程不可达）⇒ **1 命课程 `playerHits` 恒等于败局指示器**
（实测败局分布 {1:110, 2:1}）。`- wDmg*playerHits` 因此是死项：零挨打信息 + 与
`terminal.lives_exhausted` 重复扣败局分（败局 −2 而非 −1）+ 伪装承伤惩罚（调它 = 调死刑）。

**修复（c6-dmgfix.jsonc，预检 validate_reward ok/零警告）**：

- 由 c6-pickup 派生、**唯一训练变量 = 删 `- wDmg*playerHits` 项 + 删 `params.wDmg`**；
  wChip 保持 0.005（剂量轴不碰——0.03 已被 c6-chip 判保守化，0.01-on-c6 留待后续腿）；
  bc=c6-pickup.it35（与 chip 三腿同起点）、iters=60（同 c6-chip 依据）、eval 200。
- 历史课程**不回改**：死项是每败局常数 −1，只平移败局回报、不改局内 credit assignment
  时序结构，已收官结论仍成立；自本腿起新课程模板不再含 wDmg。
- 定位诚实声明：机制修复 ≠ 能力突破，预期效应温和（败局回报 +1.0 的梯度软化）；
  本腿同时是**后续腿的诚实模板基座**（plan-B「满压击杀加成」将派生自本配置）。
- 判据（守门轴来自 c6-chip 的教训）：配对 kills/pickups/shots **不降**（z<−2 即警）、
  dmg/kill 不恶化、胜率 ≥ 平；entropy<0.32 / timeout>0.15 熔断；探针场地 fmap-c6l1。

**背景**：c6-chip（wChip 0.03 on c6）it15 配对已现保守化——kills −0.36（z=−2.38）、
pickups −0.27（z=−2.91）、shots −1.8（z=−2.03）显著降，胜局内 dmg 158→135（−15%，杠杆
本意生效）但败局占比 134→149 席：**0.03 的承伤价格在 c6 经济（6 敌/长局/高道具密度）里
把 wPickup/wKill 激励挤出去了**——c4→c6 迁移损失量得，0.03 不可迁移；该腿跑完 it30 收
正式探针后关账，不续 60。

---

---

## §2 c4-chip03 关账 + c6-chip 主腿备好（wChip 剂量-响应定案）（2026-09-13）

**c4-chip03（wChip 0.03）it30/30 收官，正式配对探针**（同 §1 协议，200 局 seeds 0-199，
it30 vs bc，逐局证据 `tmp/c4chip03-it30-probe.jsonl`）：

- **dmg 配对差 −24.8±7.6（z=−3.29）**，dmg/kill 49.9→**39.4（−21%）**——主判据大幅成立。
- kills **+0.2（z=+1.68，微升）**、ticks 平（z=+0.87）、胜率 +7pp（McNemar 净 +14，p≈0.17）——
  **无保守化**；探针零超时；胜局内部 dmg/kill 32.1→24.6（−23%），败局 dmg −6.2（z=−0.69）
  不恶化；hazard 无新失败模式（k1 桶 31→22 收窄）。
- **剂量-响应定案**：0.01→−13.7 / 0.03→−24.8（3× 剂量 ≈ 1.8× 效应，单调、未饱和、无坍缩）
  ⇒ wChip 杠杆在 c4 上**确认有效且还有上行空间**，两腿均达标。
- 附：in-loop eval 的「100→200 局」升级在 chip03 全程**未生效**——`EVAL_SEEDS` 仅 100 个
  种子，`[:200]` 静默截回 100（2026-09-06 同型坑：100 曾被截成 20）；判决依赖正式探针未受损。

**EVAL_SEEDS 100→200 修复**（§7 测试先行，nn-python-gate 绿）：

- `biz/eval_local.py`：语料扩至 `range(860001, 860201)`；前 100 seed 逐字节不变 = 旧口径兼容
  （消费方全部 `[:n_seeds]` 前缀切片，已核验）。`tests/worker/test_rl_remote_fixes.py` 钉新契约
  （len 200 + 前缀 100 逐字节 + 860101/860200 边界），红→绿。

**c6-chip 主腿已备好**（`nn-training/curricula/c6-chip.jsonc`，启动前预检通过：
`load_course('c6-chip')` + `validate_reward` ok/零警告）：

- 由 c6-pickup 派生，4 处改动：名/out/traj/backup → c6-chip（fresh）、bc → c6-pickup.it35
  （与 c4 两腿同 bc，三腿跨关对照）、**wChip 0.005 → 0.03**（按头注释三档定档规则判入线性档，
  chip03 dmg差 −24.8 ≤ −20 且 dmg/kill 39.4 ≤ 42 且 kills 不降）、iters 160 → 30（首读段，
  正收益经控制台停止→启动改大续跑）。不配 `gates` 块（先例：notify 不停车）。
- 起点 = bc 零样本 c6 关 **32%**（`docs/nn/engineering.md` §2 实测口径）；主判据同 §1：dmg/kill ↓ 且 kills 不降；
  探针场地 `tmp/fmap-c6l1.jsonc`（与 c6-pickup stage 逐字段核验一致）。
- 下一步判读：c6 上剂量-响应若迁移成立（dmg/kill 显著降 + kills 不降）⇒ 续跑 + 剂量继续上行；
  若保守化 ⇒ 停，转 wDmg 死项修复（`-wDmg*playerHits` 在 1 命课程 = 重复计败局分，§1 背景已记）。
- **修订（2026-09-13，启动前用户质疑 iters=30 偏少，核证据后采纳）**：iters 30 → **60**
  （40 热相 + 20 冷却 = ppo_schedule 完整形状）。依据：① c4 证据表明效应慢热
  （chip01 dmg 差 it10 z=−0.27 → it30 才 z=−2.13），30 轮硬停在 c6 上有假阴性风险；
  ② c6 无 30 轮出结论先例（c6-pickup 前 35 轮 in-loop 全是 27-38% 噪声摆动，c6-gae 判决
  用 110 轮）；③ 60 = 去掉硬停不是承诺——探针每 10 轮出趋势 + 熵熔断/止损/人读护栏，
  证据坏了随时早停。成本 ~2.2h；定档规则段同步改为「已应用」时态。

---

---

## §1 c4-chip01 关账：wChip 0.01 主判据「小但真」成立（2026-09-13）

**腿**：wChip 0.005→0.01 剂量快筛（c4 关，bc=c6-pickup.it35，30 iters）。it30/30 正常收官
（~57 min；门判 PAUSE→notify 不停车；全程 KL≤0.007、entropy≥0.329、500 局 eval 零超时）。

**正式配对探针**（`eval-course-ckpt.ts`，fmap-c4l1，200 局 seeds 0-199，it30 vs bc 逐局配对，
逐局证据 `tmp/c4chip01-it30-probe.jsonl`）：

- 胜率 62.5% vs 60.0%——McNemar 翻盘 35/40，净 −5（z≈0.46）⇒ **持平**。
- **dmg 配对差 −13.7±6.4（z=−2.13）**；kills +0.0（z=+0.10）；ticks +9.8（z=+0.23）。
- **dmg/kill 49.9→45.3（−9.2%）⇒ 主判据 ✅ 成立（小效应）**，且 kills 不降、ticks 不升
  ⇒ 非保守化，也不是 `-wTick` 伪影（it10 时唯一显著项是 ticks，it30 已消失）。
- **分桶排除构成混杂**：both_win dmg −13.6（z=−1.27，n=85）、both_lose dmg −16.9
  （z=−1.99，n=40）——胜局、败局两类内部都降价；both_win dmg/kill 28.7→25.3、
  both_lose 141.6→132.4；hazard 结构不变（胜局全 k4）。
- in-loop eval（100 局 860xxx）中段横盘（47.8→43.9→…→47.9）但 **it30 终点 44.8 与探针
  45.3 相互印证**——100 局单点 SE≈±5 解析不了这个量级，中段波动是噪声；200 局配对+分桶
  是最低配置（c4-chip03 把 eval 提到 200 局正是为此）。

**修正 it10 中期判读**（c4-chip03 头注释「0.01 弱到策略可直接忽略」）：那是 it10 时点读数
（dmg 配对差 −2.3，z=−0.27）。it30 时 dmg 效应长到 −13.7 ⇒ **0.01 = 弱信号但非零，效应随
训练慢涨**。chip03（0.03，已于 08:21 经控制台开跑）的剂量-响应问题（线性 vs 饱和）以本条
为基线判读；训练中的课程文件不动（变更检测会重启腿），故修正只记此处。

**经验**：快筛腿的「每 10 轮配对探针」协议有效——in-loop 100 局 eval 三轮完全相同（65/65/65）
+ McNemar 翻盘 32 局的「在动但净零」读数，到 200 局口径收敛为「dmg 显著降、胜率平」；
小效应判据必须配大 n 配对 + 分桶，否则会在 it10 误判为「零信号」。

---

---


## §33 决策正文归档（搬自 `DECISIONS.md`，2026-09-23）

> 2026-09-23 把 `DECISIONS.md` 里这些条目的**正文全文**搬到这里（索引行与编号仍留在
> `DECISIONS.md` —— 编号永不重排）。锚点 = `### §<旧编号>`。

### §2026-09-10-goalnn-rleval（2026-09-10，plan/rl-eval-system.md P0–P4 自主实施）

- **背景**：跨课程 RL 评估从人工翻日志变为自动账本。P0 数据底座/入账/字段贯通、P1 阶梯+God 透传、
  P2 批次派发、P3 统计/哨兵/网页、P4 回填验收工具链一次落地；T0.6/T1.3/P4 实测需集群+活腿，标 TBD(标定)。
- **备选与否决**：扩 codehash-files.txt 纳 gameplay 集 —— 否，升级波前科+两套生命周期，另立 engine_epoch
  （表与配方单源 codehash-files.ts 集内文件，TS/Python 双语指纹已对拍一致；**2026-09-17 撤销**——见
  §2026-09-17-goalnn-unified-node-gate：gameplay 集已并入 codehash-files.txt，epoch 收敛为 `sha256(codeHash)[0:16]`）；训练循环内改 A 层语料轮转 —— 否，
  A 层钉死 EVAL_SEEDS 是历史可比基石，B 层 16 段轮转（§11-4）；TS 重写 fetch_task —— 否，双语协议维护翻倍，
  执行侧走 Python 复用原语；阶梯 max_ticks 沿 §4.2 例 2400 —— 否，实测 god 在 s1 仅 6 杀被截断，改 12000 对齐训练口径。
- **决定**：B/C 节点门 engine_epoch 严格拒派，A 层过渡期旧 agent 记日志放行（舰队升级完收紧）；W1 入账走控制台
  read-through（训练循环零改动）；A/B 按 eval_on_round 确定性分配；agent taskKey 无 policy 分量 ←→
  iterId 命名空间隔离 god/nn（不动节点缓存键，避升级波外负担）。
- **违反后果**：跨 policy 串键（同 iterId 混 god/nn）、stale 节点产出异构 gameplay 仍过门、2400 截断压胜率抬超时门。

---

### §2026-09-11-c6-review-disposition（2026-09-11，§12 复盘评审的处置：逐条核数据，非照单全收）

- **背景**：用户转来一份对 `plan/feasibility-map.md` §12（c6 复盘）的评审，要求谨慎评估、
  充分论证。评审指认三处事实错误（F1 kickstart 机制、F2 it50 口径、F3 R1 设施状态）、
  三点诊断偏漏、以及"R 清单缺执行顺序"这一最大缺口。
- **核实方法**：一律回到盘面与代码——`tmp/c6-margin/{training_log,eval_log}.jsonl`、
  `remote-jobs/*/manifest.json`、`biz/reward_library.reward_from_spec`（真实公式而非笔算）。
- **接受（已改文档/配置）**：① D10 单变量失真（c6 注释写"单变量=敌数"，但 bc 同时
  从 c4-it140 换成 c5-it40）；② D11 无梯度假说链（稀疏通关+廉价死亡+时间税 → terminal
  主导 → PPO 只能学"更快结束"）；③ `§12.3.1` Phase 0–4 执行顺序 + R3/R4/R5 互斥；
  ④ ADVANCE 加 effect size ≥+5pp；⑤ 预算拆"有效训练 ≥2h"与"事故熔断"两件事；
  ⑥ R2 依赖 R9；⑦ R4 准入加测学生零样本；⑧ verdict 从"零学习"收敛为
  "当前定价下无存活梯度"；⑨ it50 从 eval 全表剔除。
- **部分接受（评审数字不准、方向对）**：F2 说 it50 是"105 局/31.4%"——磁盘是
  **100 局/33 胜**（另有 4 条 `games=0/dropped=100` 作废 summary），但"该点采集于事故中、
  不能当第 10 点"成立，全表回到 9 点均值 24.8。F1 说 kickstart"it49 仍活跃"——爬升的是
  **KL(π‖BC) 距离**（0.0041→0.1453），惩罚项 = kk×KL 中 kk = 0.5^(it−1)，**it10 后 ≈0**；
  但旧版"ks 衰减到 0.01"确是量纲错误，已按两条轨迹分别重写。
- **否决（有实测依据）**：① 评审建议 R3 同步抬 `lives_exhausted` —— 本腿速死已 −2.33
  对全歼 −26.78，再抬只放大 terminal 主导（D5 方差来源）且构成双变量，留 R5 单独腿；
  ② 评审说 R7"先 600 是加压"——实测远端 PPO 中位 **70s**@150 局（rollout 32s），
  ×4 ≈4.7min ≪ 1800s 超时，c6 的 it50 是**隧道不可达**而非 payload 过大（前 49 轮同尺寸
  全部成功）。
- **过时**：F3 称 R1 求值器/守卫未接线 —— 已于 1380b6e 落地；但"per-tick 止损恒 False 是
  设计如此"的指正成立，课程止损改由 gates 承担，不再动 `stop_loss_hit`。
- **配置随之改动**：`c6b-margin.jsonc` 定位为 **Phase 1 探针腿** → `iters=20`、
  `max_hours=4`、`est_iter_min=8`；头注释写明"R3+R7 双变量，结论不可拆"，bc 不换。
- **评审建议落码（2026-09-11 第二批）**：不止改文档——① `wins_mastery` 加
  `min_gain_pp`（effect size，参照 `GatesSpec.baseline_win_rate` 零样本起点）与
  `require_rising`（窗口斜率 ≥0，"≥3 点同向"机器化）；② `GatesSpec.min_train_hours`
  （ADVANCE 前置：有效训练不足 → HOLD）；③ 新增 kind **`duty`**（G13 事故熔断：
  `Σ ppo_sec / 墙钟 < min_train_frac` → REMEDIATE；分子跨重启从 iteration 账本重算，
  事故轮走 iter_error 不入分子、入分母——占空比下降正是想要的语义）。
  c6b 的 G1 配 5pp+同向、新增 G13 duty(0.35)、`min_train_hours=2.0`、
  `baseline_win_rate=0.26`（⚠ 开腿前须重测回填，改值 = course_fp 变 = 新实验）。
- **2026-09-11 后续（dated note）**：`min_train_hours` 已**移除**（字段 + 求值逻辑 +
  测试 + 课程键全部清理），改由 `GatesSpec.min_train_samples`（Σ samples×epochs）承担
  ADVANCE 的证据充分性判定。原因：远端模式的 `ppo_sec` 是往返墙钟（含打包上传/排队/
  下载），排队越久越"达标"，且本地采样期间云端空转——照烧 Kaggle 配额——它看不见；
  且 c6b 的 20 轮上限（Σppo ≈1.5h）根本够不到 2.0h，该门在本腿物理不可达。
  同期 `train_sec` 改用云端自报的真训练秒 `ppo_cloud_sec`，G13 duty 的分子随之更准。
- **违反后果**：不查数据照单全收会把 105/31.4% 这类错数字写进复盘；把 R3/R4/R5 混在
  一条腿里开跑则违反单变量纪律，下一腿仍无法归因。

---

### §2026-09-11-c4dodge-course（2026-09-11，用户拍板：c4 残血/闪避后继腿，wChip 单变量 0.005→0.02）

- **背景**：c4-margin.it140（c4 上 72%）零样本 c5/c6 = 39%/18%；c5/c6 平台期的直接死因是
  无闪避——胜局掉血中位 144（剩 119/263 ≈45% 血），败局掉血中位 216–228（≈3 发快弹磨死），
  c6 连胜局都挨 200 血（margin 归零）。c5/c6/c6b 三腿已证"该关形态无梯度"，问题不在定价在
  生存技能，而 c4 是唯一可教闪避的练兵场（已能清场，才有余力学"赢得干净"）。
- **备选与否决**：再练 c5 —— 否，74 轮/14 点已充分表征为平台，且 reward 里没有闪避信号
  （wChip 0.005 太小、wDmg 只计死亡、wTick 0.01 罚多活），续跑是负 ROI；c6b 只降 wTick 不
  动 wChip → "多活不再是负债、闪避仍不赚钱"，正好解释其无效；R5（1→2 命）—— 否，是方差
  控制不是闪避本身，留作后续。
- **决定**：新建 `nn-training/curricula/c4-dodge.jsonc`（派生 c4-margin，单变量 = wChip
  0.005→0.02，其余学习侧全锁；bc = c4-margin.it140；iters=160 + max_hours=10）。闪避目标 =
  wChip 抬到"挨 144 血 ≈1 个击杀"开始值钱。门：机器 catalog 无 margin 类，故 G1 胜率轨
  （池化 3 点 ≥77.5%）作 ADVANCE 代理 + G2/G7 防苟活 + G4/G5/G13 护栏，margin 门
  （胜局掉血中位 <120，超老师一档；God 同语料实测 68%/144）留人读复核。**教师基线重测**：
  in-loop 语料 = EVAL_SEEDS 860001-860100@stage2000（非 §2 的 seeds 0-99），God = 68/100
  （旧 64 不可比，c6b 教训）。开腿前先跑 3 轮看 G13 duty 与 ppo_sec。
- **违反后果**：任何人把 c4-dodge 的 wTick 一起改掉（c6b 已证 wTick 单测无效）或把 ADVANCE
  判据只放胜率不等人读 margin，都会污染"wChip 教闪避"这一单变量归因；结业后必须做 c5/c6
  零样本转移验证（残血可转移的唯一证明）。
- **补记（R7 加样本量，13:30）**：用户拍板 GPU 余粮充足，`seed_rotate` 150→600（次变量）。
  理由：①弱信号腿吃梯度质量（600 局/轮 advantage 噪声小）；②固定开销摊薄（同 2.1 万局
  ≈4h vs 7h，省 ~40% 墙钟）；③R7 有 c6b 中性前科（600 vs 150 结局相同），归因仍落 wChip。
  `eval_every` 5→3（测量侧）、`min_train_samples` 2M→4M（600 局下 2M 只挡 7 轮）。已声明
  双变量。**实测踩坑**：腿 13:16 以旧文件（150 局）启动，it1-4 后 G13 duty=0.31 设计内停车
  （150 局/轮 ppo_cloud_sec 太小撑不起 0.35 占空比）——600 局顺带解决 duty（~130s/350s≈0.37）。
  console cloud-resume + start 重启后已按 600 续跑（it4 权重保留，150 局 4 轮有效数据作废
  不可惜）。
- **补记（转移阴性 + 停机轴修正，17:30）**：① 用 it18/21/30/33 跑 c5/c6 零样本转移——
  **阴性**：胜率 c5 34–44%（基线 39）、c6 6–20%（基线 18）全部平，c5 胜局掉血不降反升
  （128→144/158/172）——"残血→c5/c6 余地"假说被证伪。且在场敌数上限=4（MAX_ENEMIES_ALIVE），
  c5/c6 难在**总清场队列 5→6 杀**（拖长暴露 25–50%），不是密度；c4 的 144→100 是节奏红利
  （胜局 tick 1341→1231）非可泛化闪避，节奏不转移（c5 平均 tick 不降反升）。
  ② **停机轴错误修正**：c4-dodge 目标=ticks/hp，但门系统趋势源无这两项，我原先 G1/G4
  锚在 win_rate/kills_mean → G4 以错误指标判平台停车。修正 = 删 G1/G4，skill_floor 不能
  休眠（§3.3）故 G2 也删（防苟活条件保留人读 DoD），仅留 G5/G7/G9/G13 护栏；毕业=人读
  margin DoD（掉血<120 已稳定达标 6 点）。教训：**margin 腿的门必须锚 margin 轴，
  门系统缺该轴时宁可不配机器 ADVANCE，也不要用 win_rate 当代理**。

---

### §2026-09-12-c5-gae（2026-09-12，用户指令：先建 c5-gae，c5-tick 继续跑）

- **背景**：c5-tick（wTick 0.01→0.003 单变量）it20 判一级门 FAIL：value loss 纹丝不动（~0.75，
  目标 ≤0.65），eval 32/43/47/35 无趋势——**"wTick 方差主导 ⇒ value 头不 fit"被自己数据证伪**
  （降 57%→10% 方差占比后 value 不动；熵稳定 0.49 也否定了"value 欠拟合 ⇒ 熵失控"的链条，
  熵失控是 c5-ent 的 ent_coef=0.05 吹出来的）。按预注册转进 λ 轴。
- **备选与否决**：停 c5-tick —— 用户否（继续跑着）；同轮再试 wTick=0 或 wChip 抬升 —— 否，
  单变量纪律，c5-tick 还没跑完；直接改 normalize_ret —— 否，变量太多。
- **决定**：新建 `nn-training/curricula/c5-gae.jsonc`（c5-margin 派生，唯一变量 lam 0.99→0.95，
  wTick 锁 0.01 不回继承 c5-tick；kl_coef 末段 0.03 护栏非变量；不写 ent_coef；bc=c4-margin.it140；
  80 轮/12h；无 gates 块）。诚实声明：λ 只测"advantage 方差 ↓ ⇒ 策略动起来"，不声称救 value 头。
  判据：配对胜率 >39%（起点）+ McNemar p<0.05 为主；value/entropy 作参考。
- **违反后果**：若 c5-gae 又顺手改 wTick/ent_coef/normalize_ret，λ 的归因被污染；若把 value loss
  当主判据，会重蹈 c5-tick"假说与数据不符"的覆辙——value 欠拟合的成因在关卡随机结构，
  不是任何单一超参能救的。

---

### §2026-09-12-c5-gae-finale（2026-09-12，λ 修复 160 轮显著破平台；c6 转移稳定）

- **c5-gae 终判（it160 收官）**：λ=0.95 修好 value 头后，160 轮配对语料（seeds 0-99 vs
  起点 39%）**it145=57%（2p=0.010）/ it160=55%（2p=0.023）——统计显著 +16-18pp**，全项目
  第一条 hard 5 敌关显著爬升腿。战斗质量全面升级（击杀 3.15→3.7+、被击 60→42-44）。in-loop
  中枢 ~40%→~44-45%（it125 53% 是尖峰）。机制全程健康（value 0.50-0.62、熵稳定 0.33-0.40）。
  全轨：腿初 28-37% → 中段 40-52% → 终局 55-57%。此前所有"c5 平台"判断 = 机制坏+训练不足。
- **c5→c6 转移（稳定弱阳性）**：c5-gae it100/145/160 零样本 c6 = 29/27/23% vs 基线 18%
  （池化不一致对 72:47，2p=0.027）；击杀 2.64→3.34 大涨但收不了 6 敌关。零样本 ~26% ≈
  c6b 直接训 20 轮的 22%——强 c5 执行器跨关能力 ≈ c6 自己训一点，卡点全在"6 敌收关"。
- **道具（pickup）缺口分析（任务口径，教师只作参考 §0.2）**：c5 上平坦不是缺陷的判据
  = 任务目标而非教师水平；c6 上学生 0.82/局（God 参考 1.26）未跟上道具密度（c5 0.88 → c6
  0.82 反降）。"道具→star→击杀吞吐→破 c6/c7/c8 清场瓶颈"任务级假设成立 ⇒ wPickup 作为
  **c6 基线腿之后**的单变量（不混进 c6 腿的 bc/λ）。
- **下一条腿**：`c6-gae`（c6-margin 派生：bc=c5-gae.it160、λ=0.95、wPickup=1.5 锁定、
  seed_rotate 150、无 gates 块；起点基线 23%）。问题：机制修复后 c6 能否从 23% 爬 +
  策略是否自发多捡。

---

### §2026-09-13-reward-wdmg-dead-term（2026-09-13，wDmg 死项修复：击杀/承伤/死亡语义各归其位）

- **机制（代码核验）**：`src/game/SimulationCombat.ts:599` 口径下，玩家**非致命**命中推
  `player_damage`（累计入 `playerDamageTaken`），**致命**命中推 `player_hit`（`playerHits++`；
  另一触发 = 3★ 星盾消耗，本族课程 level=0 起步不可达）。⇒ **1 命课程里 `playerHits` 恒等于
  败局指示器**（胜局 0 / 败局 1，c6 实测败局分布 {1:110, 2:1}）。
- **判决**：reward 里的 `- wDmg*playerHits` 是**死项**——不承载挨打信息、与
  `terminal.lives_exhausted=-1.0` 重复扣败局分（败局合计 −2）、且伪装成「挨打惩罚」
  （历史上对 wDmg 的任何调参实际都是在调死刑）。修复 = **新课程删除该项与 `params.wDmg`**；
  承伤定价唯一归 `wChip*playerDamageTaken`，死亡定价唯一归 `terminal.lives_exhausted`。
  历史课程**不回改**（死项是每败局常数 −1，只平移败局回报、不改局内 credit assignment 时序，
  已收官结论仍成立）；自本条起新课程模板不再含 wDmg。基座课程 = `c6-dmgfix.jsonc`
  （由 c6-pickup 派生，单变量删死项，wChip 保持 0.005，bc=c6-pickup.it35，iters=60，eval 200）。
- **后果**：此后任何课程若再引用 `playerHits` 作「承伤」语义 = 违反本条；调「挨打痛感」
  只允许动 `wChip`（或后续承伤项），调「死刑」只允许动 `terminal.lives_exhausted`。

---

### §2026-09-15-goalnn-xn-absorb（2026-09-15，用户拍板 B 案）

- **背景**：同 count 三套任务定义并存（v2 cN / 工厂 ladder-cNN / 手工 xN+arenaN），
  数字不可比、维护×3。工厂输出跑不起来：v2 残留奖励（wTick/wPickup/wStuck，
  codex 明禁）+ 单 ab 循环零类型覆盖 + BC 权重文件不存在——xN 是等不起才无尘室重造。
- **备选与否决**：A（xN 转正、工厂废弃）—— 否，I3 自动生成是立项基建；
  C（长期分工）—— 否，数字永不对账，等于把失血合法化。
- **决定**：工厂模板吸收 xN 语义——c01-c03 多变体（C(4,1/2/3)=4/6/4 关）+
  干净奖励（与 x2/x3-start 逐字同构）；c04+ v2 词干逐字节不动；
  seed_rotate 保持 600（xN 的 240 不吸收）；ladder-c02/c03 与 arena2/3 逐关
  同形由单测钉死；xN 转试点存档（权重链保留，探针表头仍住 xN 文件，JSON 无注释位）。
- **违反后果**：再手造第四套任务定义 ⇒ 对账地狱；改 c04+ 奖励不经单独立项 ⇒
  17 级语义漂移无人察觉。遗留债：c04+ v2 残留奖励、BC 腿权重缺失、工厂探针表头无位。
- **追加（2026-09-15）：arena2/arena3 已退役删除**（与 ladder-c02/c03 除名字外
  逐字节同、顺序一致；x2-start/x3-start/x3-power 的 `level` 已切过去，stage ID
  段不变；`test_arena_retired_single_source` 锁死不再复活；arena2-acbc 是偏科
  子集、无工厂等价物，保留）。

---

### §2026-09-15-goalnn-x3-power-negative（2026-09-15，x3-power 判负派生的三条口径令：判读禁令 / transitions=samples / wChip 破规程序）

- **背景**：含 power 关恒差 15-20pp 被归因「伤害摊薄零代价」，x3-power 用**杀/中信用比**
  陡峭化（wKill 3.0→4.0 / wHit 0.3→0.15，即 10:1→27:1）单变量代理 30 轮。终局同批配对
  （池外种子 400000-400199，四关各 200）：**553/800 = 69.125% vs 基线 576/800 = 72.00%**，
  pooled **Δ=−2.875pp**，McNemar 单侧 p=0.9998（双侧 p=0.0011，净 −3.35σ），pd=5.9%
  ⇒ 判线失败、**判负**。分关/伴随量/事件账全文在 `docs/nn/experiments.md` §4。
- **本条目立的是该腿派生的三条口径/程序（实验记录本身不进本文件）**：
  1. **判读禁令**：KL it30=0.00213（`kl_cap` 本路径不接线，见 §2026-09-15-goalnn-kl-cap-unwired）⇒ 结论的**唯一合法写法**是
     「**梯度无方向 / 执行瓶颈**」（指向 metrics v6，分敌种命中列 TS+Python 全链）；
     **禁**写「信用比无效」（须 KL≥0.01 而 Δ≈0 才成立）与「信用比有害」
     （单腿 −2.9pp 可来自起点游走 + 目标关噪声，且四关同降 ≠ 因果）。
  2. **量纲令：`transitions = samples`**（`biz/resume.py::settled_stage_totals` 自声明「nSamples
     之和」，ticks 只是 clocks，K=10 降采样）。一切「X 万 transitions」规划按 **samples/局 ≈ 97**
     重算（本腿实测 samples/轮均值 23343 ≈ **2.33 万 transitions/轮**）；旧「23.5 万 transitions/轮」
     = ticks，**10×，作废**（c4-dodge 的「66 万+」同理 ≈6.6 万）。同错已蔓延四处
     （`curricula/x3-start.jsonc:66`、`_example-custom-stage.jsonc:77`、
     `plan/dynamic-rollout-volume.plan.md:26`、`biz/volume_waves.py` 分子 samples 配分母
     `est_ticks_per_game`）⇒ 单独立项修（缺陷单 T9，钉「600000/4/980 语义」单测）。
  3. **wChip 生存腿程序占位（批准后激活）**：wChip 上 1 命早期关**破** roadmap N3
     （「c01-c03 承伤基数极小不上 wChip」，§5.3 表 c01 行同引 R5）；实测局均 dmg ~97–124
     已证伪「基数极小」前提，且败局死因正是挨打（败 dmg≈196 vs 胜≈94）。**激活三者缺一不可**：
     用户明示批准 + 本条破规条款落地 + 单变量课程（`wChip=k/97`，k∈{0, 0.5, 1.0}→{0, 0.005, 0.010}，
      每臂 30 轮，范围仅早期关；c4 的 0.03 翻车案在前故零头起步）。**未获批前本占位不生效**
      （勿据此开腿）。
      **已激活（2026-09-16）**：用户明示批准开课 T6，三门已齐（T3 门控过＋批准＋本条）。
      课程 `nn-training/curricula/x3-chip-k{0,05,10}.jsonc`（wChip＝k/97，k∈{0,0.5,1.0}→
      {0,0.005,0.010}，相对 x3-power 唯一训练变量＝奖励加项；同 bc/同 ladder-c03/
      同日程；verdict 共用冻结基线 576/800）。破规范围仅早期关 ladder-c03。
- **三问门（通过）**：① 被否决备选——见下；② 未来再犯——量纲错**已实际蔓延四处**（下一腿
  照抄即 10× 缺口，volume_waves 已跑出「兑现 37% 触顶」用例），判读外推会错误回滚 x2/x3 全系
  奖励语义；③ 无法就近表达——跨 4 个文件的量纲口径 + 一条铁律级破规程序，无单一代码位置承载。
- **被否决的备选**：① 把判负写成「信用比有害」并回滚奖励语义 —— 否，单腿显著≠因果，预注册
  只允许判「梯度无方向」；② 继续调 wKill/wHit 剂量 —— 否（同剂量轴第二腿，先做 metrics v6）；
  ③ wChip 直接开腿、不立案 —— 否，破 N3/R5 须留可追溯破规记录，审批是人的动作。
- **违反后果**：按 ticks 口径规划采集量 ⇒ 下一腿照抄 10× 误差、配额缺口 90%；把判负外推成
  「信用比有害」⇒ 错误回滚奖励语义、丢掉「执行瓶颈」这一真信号；未立案开 wChip ⇒
  N3/R5 被静默架空，日后无从追溯何时因何破了哪条规则。

---

### §2026-09-15-goalnn-kl-cap-unwired（2026-09-15，x3-step 评审 P0-1：串行/远端路径 kl_cap 不接线）

- **背景**：`ppo_schedule` 的 `kl_cap` 在 per-tick **remote/serial** 执行路径**不接线**——
  `worker/ppo/engine.py::ppo_update` 无形参；`remote/worker.py` 只读 `kl_coef`；全仓消费者仅
  `trainer/stream.py`（stream 波次闸）与 manifest 打包。x3 线 `stream=0`（remote 强制）⇒
  字段写了也不生效。`p4-fast.jsonc` 已写对；但 x3-step / x3-power 结算 / `docs/nn/experiments.md` §4、`docs/nn/remote-transport.md` §2.1 仍把「kl_cap 从未咬合 / 回落兜底」当成生效护栏叙事。
- **备选与否决**：A 继续当护栏写 —— 否，机制假、后腿会按「失去护栏」解释第二段；
  B 引擎接线硬顶 —— 否，属新训练变量/算法变更，须另立项，本条只钉口径；
  C 只改课程注释 —— 否，跨文件反复误用，须 DECISIONS 禁令。
- **决定**：**禁**在串行/远端课程、结算、progress 中把 `kl_cap` 写成生效硬顶或「咬合」；
  本路径生效旋钮只有 `kl_coef`（软惩罚）+ `lr` + F4 `KL_BREAK`。stream 路径才读
  `args._kl_cap` / `policy.streamKlCap`。x3-power「kl_cap 从未咬合」改读为
  **「该键本路径未接线，谈不上咬合；KL≈0.002 由 kl_coef+小步长决定」**。
  判负八字判决（梯度无方向/执行瓶颈）本身不受影响。
- **违反后果**：后腿把「第二段无 kl_cap」当成第二变量或「失去紧护栏」⇒ 错误解释 KL
  不升的原因，继续烧 2–4h 腿；或反向去「修」一个根本没接线的键。

---

### §2026-09-15-goalnn-r9-default-abort（2026-09-15，T7：远端连败默认 ABORT，降级本机 opt-in）

- **背景**：x3-power it1 远端连败触发 R9 自动降级 → `None.load_episodes` ×3（remote
  模式 D2 把 `ppo_backend` 置 None，降级只改 `args.ppo` 未建栈）。用户拍板：**不**默认
  静默降级到本机；启动界面提供开关，**默认关**。
- **备选与否决**：A 只修 None bug 仍默认降级 3 —— 否，远端失败应响亮停腿，静默切慢速
  本机会把事故吞掉；B 维持旧默认 —— 否，已打穿过一次；C 直接删 R9 —— 否，opt-in
  仍有价值（长腿/无值守）。
- **决定**：`--remote-degrade-after` **默认 0**（连败 3 次写 `gate_verdict: ABORT` 停腿）。
  N>0 为显式 opt-in：控制台启动弹窗「降级本机」（localStorage + registry 复现）→
  `--remote-degrade-after 3`；降级前必调 `loop_core._ensure_local_ppo_stack()` 懒加载
  torch/model/opt。
- **违反后果**：再默认降级 ⇒ 静默切慢速本机 + 无栈时 None crash；不建栈就改 ppo=local
  ⇒ x3-power it1 事故复现。

---

### §2026-09-16-goalnn-x3-step-negative（2026-09-16，x3-step 授权照跑判负：工厂复合第二段禁作可测性治疗）

- **背景**：x3-step 在 HOLD 下经用户授权按原工厂第二段（`kl_coef 0.03 + lr 5e-5` 复合处理）
  跑满 30 轮；it21–30 KL 仅 1.286× x3-power 同窗，pd=5.5%（详账 `docs/nn/experiments.md` §6）。
- **备选与否决**：把本腿读成「任何放缰都无效」—— 否，重设计单旋钮 A/B 未测；把本腿读成
  「信用比有害/有益」—— 否，KL≈0.002 下奖励侧任何结论都不可测；继续在本复合段加轮数 ——
  否，与 x3-power 判负同构，测不出任何奖励重定价。
- **决定**：① 工厂复合第二段（放缰 + 降 lr 同施）**禁**再用作可测性治疗；可测性证明只认
  单旋钮 A/B 或 pd/指纹主端点。② `Δ≤pd` 为判决硬约束：pd<5% 时 +5pp 判线不可观测，
  verdict 可按先例显式注销。
- **三问门（通过）**：① 被否决备选见上；② 未来再犯 —— HOLD 禁令下本腿仍被跑起来，
  「松一下缰绳试试」的诱惑持续存在，且 `Δ>0` 式无阈值判据会反复出现；③ 无法就近表达 ——
  禁令横跨课程 / 评审 / 训练三处，无单一落点。
- **违反后果**：再跑复合段 ⇒ 2–4h 换回 1.3× KL 与噪声内胜率；用胜率点估计判奖励好坏 ⇒
  x2-acbc 式误判重演。

---

### §2026-09-16-goalnn-run-noise-floor（2026-09-16，T6 四臂定案：run 噪声地板规则＋wChip 判死）

- **背景**：T6 三剂量＋真复刻 k0 同批配对：69.1/72.1/69.8/71.1；同配方复刻对
  （x3-power/k0）差 2.0pp 且配对显著（p=0.028）⇒ run sd≈1.4–1.5pp；
  k05−k0 仅 +1.0pp（null）。详账 `docs/nn/experiments.md` §8。
- **决定**：① **run 噪声地板规则**：单 run 总 SE≈2.2pp（对局 1.6＋run 1.5）；
  声称效应 <2pp 须 ≥2 独立 run（跨 run 预注册 pooling），否则结算标「未过噪声地板」；
  配对 McNemar/配对 t 只消对局噪声，禁做跨 run 因果断言（纯噪声对 shots t=−2.46
  的 demo）。现有 +5pp 门线安全（5＞2×1.5＋余量），不动。
  ② **wChip 可耐受剂量判死**：dmg/kill 四臂无方向、指纹复印、T6 字面叙事证伪；
  不再开 chip 腿（c4-0.03 前科并案）。③ §46/§50 判负加幅度 caveat
  （未经重复 run 验证），结论不动（详 §52）。
- **三问门（通过）**：① 被否决备选见 §52（单调 H1/倒 U/第二半裂）；② 未来再犯 ——
  单 run p<0.05 的因果冲动每条腿都会出现，且"非单调⇒噪声"偷运单调假设；
  ③ 无法就近表达 —— 横跨 verdict 口径/门禁数学/课程 DoD，无单一落点。
- **违反后果**：单 run ±3pp 定方向 ⇒ 复刻即翻案（k05 案）；改旧账字 ⇒ 账本失信；
  带着旧 tie-break 进 T5 ⇒ 标签硬币重演。

---

### §2026-09-16-goalnn-t5-credit-negative（2026-09-16，T5双run一致判负⇒奖励重定价路线关闭）

- **背景**：power 2×信用双 run 主端点 Δ−0.08/−0.03（判线 +0.7），转化率三臂 49.6%，
  pd 全灰度 7–9%；详账 `docs/nn/experiments.md` §9。
- **备选与否决**：加剂量到 3× —— 否，灰度带按冻结表不触发加剂量且方向为负；
  拿单 run p / 灰度 pd 断言 —— 否，run 噪声地板规则
  （§2026-09-16-goalnn-run-noise-floor）；再调奖励其他项 —— 否，七 run KL 窄带
  0.0018–0.0027 证明位移不足、非选错项。
- **决定**：① 奖励侧重定价路线在 `ladder-c03` 关闭（幅度/方向/粒度均已证伪，
  不再开奖励腿）。② pd 尺修正：本分布 pd≈8% 为噪声地板，5–10% 灰度带无判别力、
  不单独判决。③ 下一腿只认单旋钮放缰 A（零奖励改动；产出＝KL≥0.005＋pd 过地板），
  否则转执行器分支。
- **三问门（通过）**：① 被否决备选见上；② 未来再犯 —— “信用不够再加价 / 灰度 pd
  读成动了”每条腿都会出现；③ 无法就近表达 —— 横跨课程 verdict 口径 / 门禁数学 /
  后继路线，无单一落点。
- **违反后果**：再开奖励腿 ⇒ 2–4h 换复印零；拿灰度 pd 或单 run 显著断言 ⇒ k05 翻案重演。

---

### §2026-09-19-evalboard-verdict-batch（2026-09-19，判决批走 B 层：语料注册表 + 多 ckpt 批类型（中方案 P2））

- **背景**：T5 判决语料 = 课程关卡文件 stages[] × **池外** seed 段（400600+，与训练池
  860001-860200 及已用池外段 400000/400200 不相交，§15.1 轮转纪律）× ≥2 个 ckpt
  **同种子逐局配对**（§3.5④ 不许事后求交集）。执行层（`mode=eval` + stageJson +
  lives/level 覆盖 + `export-eval-game.ts`）本来就在复用，缺的是**驱动器**：A 层
  （`EvalDispatcher`）语料写死在课程配置、单权重、无外部语料入口；B 层批键 =
  `(course, rung_from, ckpt)` ⇒ 一批一个 ckpt，且 ladder rung 承载「arena 阶梯几何 +
  段推进」语义。用户 2026-09-19 拍板「中方案」并选定两个分叉：**新建语料注册表** +
  **新增判决批类型**（见 `docs/evalboard-phase0-census.md` §3/§6）。
- **备选与否决**：① 给 A 层加 `--seed0/--games/多 --weights` —— 否，判决语料混装进
  训练课程配置会破坏「轮转键控」纪律（判决与日常读数本就该吃不同语料）；② 把语料塞进
  `ladder.json` 的 rungs —— 否，污染阶梯几何/段推进/去重键/ladder_pos 四处；③ 改造现有
  批键支持多权重 —— 否，动到 A/B/C 全链去重语义与历史行；④ 判决继续各造临时 JSONL ——
  否（这就是要修的现状：读数永不沉淀、控制台看不到趋势）。
- **决定**：① 语料身份独立成注册表 `dashboard/src/evalboard/corpora.json`
  （`{id, level, seed0, games_per_stage, policy?}`，读/校验/身份派生在 `corpora.ts`，
  坏行**响亮失败**）；② 新批类型 `kind='verdict'`（`trigger='verdict'`、`corpus`、
  `ckpts[]`），**`course/rung_from/ckpt` 置空串**——键空间分离靠 `kind` 判别，不用假 course
  去骗旧读方的键；③ 台账**单写者**不变：`verdict-cli.ts` 只往 `requests.jsonl` 追加
  `kind='verdict'` 请求，物化由 runner/`kick-once` 完成；④ unit = 一个 (ckpt × 关卡)，
  **权重在 unit 上**（批次级无权重 ⇒ 多 ckpt 批成立），每 ckpt 每关跑同一 seed 段；
  ⑤ 展开只有一处（`plan_verdict_units` / `units_for_batch`），训练内派发与一次性 kick
  共用。
- **违反后果**：语料登记进 rungs ⇒ 阶梯推进/去重/ladder_pos 全按假 rung 走；判决批填假
  `course` ⇒ 旧读方按 ladder 键匹配，判决行被并进课程读数；unit 不带权重而回落批次级
  `rl_path` ⇒ 多 ckpt 批实际全跑同一个权重（配对数看着齐、其实是同一策略）；两侧各写一份
  unit 展开 ⇒ 训练内能用而一次性 kick 跑不了（或将来的漂移）。
- **落地**：`dashboard/src/evalboard/{corpora.json,corpora.ts,verdict-cli.ts}`、
  `{batches,requests}.ts`（`kind/corpus/ckpts` + `verdictQueued/verdictCovered`，键 = 语料 id +
  ckpt **标签序**，顺序敏感）、`kick-once.py`（先 `consume_requests` 再 claim，`units_for_batch`
  统一展开；同批修其 `ROOT` 少算两层的既有 bug）；`nn-training/trainer/batch_eval.py`
  （`load_corpora/corpus_doc/plan_verdict_units/units_for_batch` + `consume_requests` 判决分支
  + 单元权重透传）。**同批修两处硬伤**：god 局不 POST 权重且 wver 传 12 位 `key16` ⇒ agent
  `/v1/task` 按全量 sha 查桶必然 409（现 god 也 POST 占位 `{}` 并把其 sha 当 wver；`key16`
  仍是行身份/续跑键）；`kick-once.py` 的 `ROOT` 路径算错（2026-09-15 目录迁移遗留）⇒ 脚本
  一直 import 不到 nn-training。回归：`nn-training/tests/trainer/test_verdict_corpus.py`（10 例）+
  `dashboard/tests/evalboard-corpora.test.ts`（17 例）+ `test_batch_eval_wver.py` +
  `test_kick_once_paths.py`。验证：一次真判决批 kick（本机 self）行带齐 Phase-0 七列 +
  真 batch_id；nn-python-gate 1277 绿 · dashboard typecheck + 530 绿 · 根 `bun run check`
  1875 绿。**未做**：判决读数自动入 store（需显式 `ingest-cli.ts` 一步，属 P3）、控制台发起
  按钮。

---

### §2026-09-19-x20-snowball（2026-09-19，x20 后继腿：中盘激励，里程碑 bonus 单变量 + god-prefix 否决）

- **背景**：x20 结算（池外 it30 7.5%/6.10杀，无合格终点＋旧能力丢失）＋ 用户假说
  "通关靠捡道具滚雪球"。证实：it30 池外段通关局 1.22 pu/千tick vs 死亡局 0.64、
  早期死亡局 0.20（存活归一化仍 2 倍）；早期死亡局 0.12 个/局；凶手四类全有 ⇒
  开局拾取缺口＋全面中盘续航赤字。线性 wKill 在中盘（5–12杀）是回报洼地。
- **本腿 thesis（单变量）**：`wMS8/12/16 = 6/9/12` edge-trigger bonus（Φ-diff，
  数值已验：7→8 跨越精确 +6.0 一次）。坐 EV 不动（到 8 杀概率 0）⇒ 走>莽>坐不变。
- **证据性否决（不做的理由）**：re-warm——peak it30 落在 it25 降温**之后**，冻结说
  证伪；加 batch——plateau 在噪声带之上清晰可见，batch 非瓶颈；容量——用户指令不动；
  gamma/lam——value-loss 不可观测（remote 只回 kl/entropy），不盲调。
- **god-prefix 中盘开局否决（本条核心）**：agent 已实现一半（export-rl-rollout
  前缀分支＋回退设计）后叫停并全 revert（git diff 确认零残留）。理由：prefix
  跳过开局，但缺口恰在开局拾取 —— 学生永远学不到"如何到达中盘"，药下错地方；
  且代价是热路径＋六文件垂直链＋节点升级波。fallback ① 改为 powered-opening
  （现成 --player-level，零引擎改动）/wPickup 剂量腿；god-prefix 重提需"到达后
  转化率瓶颈"的新证据。
- **§15.5 合规**：reward 语义变化 ⇒ 新实验：fresh `tmp/x20-snowball/` ＋ 本条目 ＋
  判决段 413000（已查 413000–413999 全空）；命数 tier 未变 ⇒ D11 不触发；
  c06 回测门按用户指令删除（c07 保留）；bc = it30（池外三选一胜者）。
- **落地**：`nn-training/curricula/x20-snowball.jsonc`（CourseConfig 校验通过；
  里程碑 8→12→16→20，分母池外 6.10；pass 门 ≥30% 不动；it40 主检点 kills<7.0 停；
  超时/换血/横盘/M2 全延续）。开训后填 it0 三件套。

---

### §2026-09-20-eval-prefers-dist（2026-09-20，用户指令：评估慢是原罪，走分布式；`--no-dist` 下不为例）

**背景**：x20-steady 终点判决（`eval-course-ckpt.ts`，800 局）为求"确定性"用了
`--no-dist`（本机单跑 2.2局/s，约 6 分钟/800 局）。用户纠正：分布式本就能保证
逐字一致，慢是白付的代价。

**为什么分布式同样逐字一致**：仿真是确定性的（固定步长 + `world.rng`，§2.3）⇒
同一 `(weights, stage, seed)` 在哪台机器跑都是同一行 JSON；分布式 tail-race /
duplicate-settle/drop 只是"同一内容的多个拷贝留哪一份"，不改变数值。it0 判决基线
文档自己就写了"`--no-dist` 跑，与分布式逐字等价"（`plan/x20-floor.plan.md:122`）——
等价是双向的，只敢用单向是多余的保守。

**定案**：`eval-course-ckpt.ts` 默认即分布式（有 nodes 的 `rl-config.json` 自动进；
零远端参与时工具自己告警并退回本机 —— 白付代价前会先响）。`--no-dist` 只留给
"远端不可用"的降级，不作日常选项。

**备选与否决**：

- **判决继续 `--no-dist` 求稳**——否：收益为零（上段已证等价），每 800 局多付数分钟；
  判决/回测动辄 1600+ 局，慢就是原罪。
- **为此给评估加确定性回归**——否：确定性已由仿真层不变量 + it0 基线的"逐字等价"
  实测共同担保，不再为已成立的事加闸。

---

---

### §2026-09-21-goalnn-probe-negative-arm（2026-09-21，用户指令：负向臂——人类每局都给结论，直接用）

- **背景**：开局探针原口径是「存在性证明」：只能判「可动 / 未知」，`无解` band 在聚合时被降级成
  「未知（人类死无信息）」。于是探针**结构上说不出「这个种子别练了」**，而它唯一要服务的问题正是
  「杠杆在训练侧还是关卡侧」——一个永远说不出「不」的测量并不是在测量。
- **备选与否决**：① **K 人复核 + 能力对照局**——否：人类熟练玩家已是关卡难度的唯一尺子
  （AGENTS §0.2），单次判读即结论，再加一层「谁够格」的仪式只是把已收上来的数据重新解释一遍；
  ② **固定操作脚本**——否：脚本跑通只能证明「这局能过」（正向），脚本死了推不出「没人能过」，
  当不了负向臂；③ **God AI / 搜索当裁判**——否：违反「教师不是天花板」（§0.2），且 60 帧动作
  空间搜不完，不能当证明。
- **决定**：负向臂**不是新协议**，就是操作员手里已有的 `无解 + 理由` 按钮；聚合改三态，优先级
  **可解 > 无解 > 未知**（通关是构造性证据，优先于「没找到路」的判读），`无解` 由「未知」改为判
  **不可解**，并声明它**可被任一后续通关推翻**（同一 seed 后来者覆盖先前者）。
- **违反后果**：继续把 `无解` 降级成「未知」，训练侧会把「读得出无路」的种子当成可学目标反复烧
  算力，而探针永远给不出否决。

---

### §2026-09-21-goalnn-probe-multi-course（2026-09-21，用户指令：别把文件名绑死为 x20，以后还有很多关卡要人类探针）

- **背景**：探针原设计一次只服务一门课 —— `Game.probeManifestUrl` 写死 `/probe/x20-opening.json`，
  `flatten-manifest.ts` 三条路径写死。于是第二门课：链接永远取回 x20 的清单 → `course-mismatch` 被响亮
  拒绝（**永远进不去**，看起来像链接打错），生成器零参则只会把 x20 的清单重写一遍（新清单不会出现）。
- **备选与否决**：**一份 index 装所有课程**（一次 fetch 列全部，没有「猜 URL」面）—— 否：它要改已冻结的
  `ProbeManifest` 契约（解析器/控制器/全部测试/会话包随之动），而探针是开发者工具、一次只判一门课，
  换来的只是少一次 fetch。
- **决定**：**一门课一个清单文件**。`?probe=<course>` 决定取 `/probe/<course>.json` —— 名字因此是
  **URL 片段**：用 `^[a-z0-9][a-z0-9._-]*$` 白名单 + 保留名 `index` 校验（挡掉 `?probe=../../…` 变任意
  路径 fetch），不合法者在 **fetch 之前**就响亮拒绝。课程表 `public/probe/index.json` 由**扫描
  `public/probe/` 派生**（`flatten-manifest.ts` 重建），永不手工维护：加一门课 = 生成它的清单，索引
  自动跟上。生成器参数化 `--games/--level/--out/--index`，默认值 = 原常量（零参行为逐字节不变）。
- **验证**：临时造第二门课 → 生成 → 索引列出两门 → tick0 校验通过，且 x20 清单逐字节未变；
  `bun run check`（含 `tools/check-decisions.ts`）绿。
- **违反后果**：谁再把某门课写回运行时或生成器，第二门课就只剩「像链接打错」的拒绝，而一个 checkout
  里又只能存在一门课。
- **更正（同日，用户质疑「为什么要把这些探针局定义放进 git？用完即弃」）**：上条的隐含前提「局表+清单入库」
  是从 `plan/human-opening-probe.plan.md:37`「构建产物，提交入库」抄来的，**我没质疑它**。实际使用面查清了：
  这两个文件在 `nn-training/`、`dashboard/` 里**零引用**（纯叶子）；运行时只有 launcher 读清单，`tick0Hash`/
  `layoutHash` 浏览器根本不读（会话包比的是逐帧 tick-hash 链），`courseSha` 随时可由关文件重算 ⇒ 都不需要
  版本化；「探过什么」的收据是**会话包 zip**（自带 `(game,stage,seed)` + courseSha + 每局 replay + verdicts）。
  而代价已经现形：换 seed（最常见的操作）要连带一次提交；那道漂移门在并发 agent 覆盖产物时还把门禁打红一次。
  **改为**：局表落 `tmp/probe/<course>.games.json`，产物落 gitignore 的 `public/probe/`，提交的输入只剩关文件
  （本属训练栈）；两条漂移门删除，测试改用 `tests/probe-fixture.ts` 从「关文件 + 规范局表」在内存生成语料
  （无 golden 文件 ⇒ 无第二真相源）。**实测**：删掉整个 `public/probe/` 后 134 条 probe 用例仍全绿，一条命令
  即重建且逐字节可重现。选种理由（nn1/nn2/god + note）属**决策记录**，应进 progress 文档而非一次性数据文件。

---

---

### §2026-09-21-god-bc-attractor-basin（2026-09-21，用户纠正 + 取证：God-BC 是陷阱，不是跳板）

**前科（实证，非观点）**：

1. `nn-training/curricula/x1-rebirth.jsonc` 头文件（2026-09-16 实测，2026-09-17 用户订正）：
   BC 把教师的「先打 power」弄丢（首命中 power 33.3% → 0.5% → 训练后 0.0%）；
   七条腿 per-iter KL 全锁 0.0018–0.0027，策略被 kl_coef=0.2 **钉在 BC 附近** ⇒
   结论原文："从零学是唯一能离开「教师吸引域」的路径"。
2. c 系：God-BC 起步，4 敌关难突破 ⇒ 重开 x 系（用户 2026-09-21 陈述；x1 头文件"纯从零 RL 臂（不蒸馏 God-AI）"即执行）。
3. x 线监管链（已核）：x1(scratch, kickstart OFF) → x2…x6 → x20-rebirth → floor/steady，
   kickstart ref 全是上一腿权重 —— x 线历史上**零 God 掺入**（God 只出现过 `--policy god` 参照臂）。

**裁决**：God-BC 初始化/锚定**可以试验，但必须充分论证**（用户原话），论证模板如下，不接受"混一点试试"：

- 先回答：本批 seed 上 God 自己什么水平？（x20 开局桶：God-1命 low 46.9% —— 平庸。蒸馏平庸之前先解释"锚定平庸何用"。）
- 区分 INIT（永久起点，前科死因）与 anchor（衰减脚手架，未验证但机制不同）：anchor 必须配小 kk_init +
  快衰减 + held-out 门，三件缺一即按 INIT 处理（= 禁止）。
- 人类 demo ref 优先于 God ref：35 局人类开局在目标 seed 上全强（35/37 通关），God 在同批上弱 ——
  强行为锚，弱行为不锚。God-bulk 预训练只在人类 ref 失败 held-out 后作为 fallback 候选，且须先过
  flaw-audit（God-BC ref 在 held-out 开局上先跑分；≤ God-1命 水平即弃）。
- 通用门（任何外部锚）：held-out（本任务：剩 ~240 opening seed）跑分 > 现任锚（x20-rebirth.it30），
  否则不上桌。配方可疑，门不可疑。

**备选与否决**：

- "B 腿证明 God 锚无害"——否（2026-09-21 agent 误述，已撤回）：B 的锚是自家 lineage，无外部先例。
- "God bulk 打底 + 人类微调"作为默认配方——否：默认配方是**纯人类 ref**；God-bulk 是 fallback，
  开条件见上（flaw-audit 先行）。顺序不可反（先混后测 = 污染后无法归因）。
---

---

<!-- OLD-NUMBER-MAP: 自动生成，勿手改 -->


---

> **第二轮归档（2026-10-11）**：`DECISIONS.md` 第三次瘦身把 **2026-09-24 起、正文 >12 非空行**的 **23** 条决策全文按主题落到本节（第一轮 2026-09-23 见上文）。家族分组只归类、只连线，结论与理由一律引原文；`DECISIONS.md` 索引行末尾的指针 = `docs/nn/experiments.md` §33「决策正文归档」· 锚 `### §<id>`。

**家族谱系（同一问题的先后进展按主题归并，先后为时间序）**

- **A｜x20 系列：关账与后续腿**（6 条，2026-09-26～10-04）：`§2026-09-26-x20-steady-cont` → `§2026-09-26-x20-series-close` → `§2026-10-02-goalnn-x20-advanced-design` → `§2026-10-03-goalnn-x20adv-plus-design` → `§2026-10-03-goalnn-x20adv-3legs-design` → `§2026-10-04-goalnn-x20adv2-design`
  - 末条决定（原文节录）：三腿同起点 hu150（32.50%/11.370，全场冠军）+ kickstart 锚 + paired 20261006 +……
- **B｜h4 穿越税 Wave 1/2**（5 条，2026-09-29～09-30）：`§2026-09-29-h4-nolane-open` → `§2026-09-30-h4-lane-wave1-verdict` → `§2026-09-30-goalnn-wave2-design` → `§2026-09-30-goalnn-wave2-dose-ladder` → `§2026-09-30-goalnn-wave2-verdict`
  - 末条决定（原文节录）：主终点 rA2 = `onLaneTicks/(ticks+1)`，配对差 = 本臂 − `b0`（同 stage 同 seed）；……
- **C｜塑形杠杆扫描与伤害形态**（2 条，2026-09-30）：`§2026-09-30-goalnn-lever-scan` → `§2026-09-30-goalnn-damage-form-retired`
  - 末条决定（原文节录）：三形状**全不过**预注册 K 表 ⇒ **本族退场**（不做第四次；前四笔 = `wDmg` 常驻 / h5a 开局窗 / h5b 零伤 / `dangerTicks` 同族）。……
- **D｜aim / E 腿设计**（2 条，2026-10-02）：`§2026-10-02-goalnn-e1-aim-open` → `§2026-10-02-goalnn-e2-e3a-design`
  - 末条决定（原文节录）：三臂 `h4-hurt-c0`（v4 逐字）+ `h4-hurt-f75`/`h4-hurt-f150`……
- **E｜psh 腿（空间头）**（4 条，2026-10-06）：`§2026-10-06-psh-leg-a-verdict` → `§2026-10-06-psh-leg-b-start` → `§2026-10-06-psh-leg-b-burn-abort` → `§2026-10-06-psh-leg-b-verdict`
  - 末条决定（原文节录）：杀敌 D=**-0.01** CI **[-0.50,+0.48]**（含 0；段内 sd≈9.98 ≈ 预注册 9.88）；……
- **F｜K5 / KR10 判决与加冕赛**（4 条，2026-10-08～10-10）：`§2026-10-08-k5-verdict` → `§2026-10-09-goalnn-x23cm-verdict` → `§2026-10-09-goalnn-kr10-dethrones-hu150` → `§2026-10-10-goalnn-fore-crown`
  - 末条决定（原文节录）：**fore-it335 加冕现役最优**；stack-it125 确认有效（叠加成立）；后继基线改挂……

**家族 A — x20 系列：关账与后续腿**

### §2026-09-26-x20-steady-cont（2026-09-26，B续跑立项：八连阴后唯一阳性斜率 + H1/H2判决实验）
> 决策 `DECISIONS.md` §2026-09-26-x20-steady-cont。归档 2026-10-11（第二轮瘦身）。

**来历**：noexplore it105 之后八条腿七死一停（floor/firstkill/terminal/demo-mix 判负；
dodge L1 两档判死、L3 两档判负、L2a 无信号、L2b B2 未开；state-init 154 轮日常反 хуже）。
唯一阳性是 B：判决 35.5 vs 门 35（差 4 局），终点区日常已摸门。B 结算④遗留总量混杂
（"每轮更稳还是总量更多"）从未被回答。

**决定**：开 `x20-steady-cont`（`nn-training/curricula/x20-steady-cont.jsonc`）——与 B
逐字同（奖励/位移/采集全同，validate 零错零警），起点 B-it175 纯 warm start
（`kickstart_ref=false`，C 教训 kk≈0），200 轮/14h，门沿用 B 原门（414000 ≤35% 且
p10≥2，不移球门）。过门 = H1（量不够，继续加）；200 轮横盘 = H2（到顶，停烧转蒸馏评审）。
横盘后不转 state-init（154 轮已阴性）。L3d2 并跑（算力足）。

**被否决**：新价格腿（六条全死，重开是挖坟）；现在接受平台（B 斜率未死，先烧便宜的这枪）；
continuation 带 kickstart（C 事故：kk=1 前 30 轮全回锚）；续 B 的种子流（B 先于 pinning
机制，无值可续；新流 + 绝对门，代价是训练曲线只可比趋势）。

**违反后果**：带 kickstart 开 ⇒ 前 30 轮白烧；中途改门 ⇒ 0.5pp 级 verdict 变 p-hacking；
预算烧完横盘还续 ⇒ L1d2 证明过这是"再等等"无底洞。

**落点**：`nn-training/curricula/x20-steady-cont.jsonc`（结算节待回填）。

### §2026-09-26-x20-series-close（2026-09-26，x20 全系列关账：八腿结论 + L1/收入侧判死 + 转向新纪元）
> 决策 `DECISIONS.md` §2026-09-26-x20-series-close。归档 2026-10-11（第二轮瘦身）。

**来历**：noexplore it105 之后全部 x20 腿关账（`docs/nn/experiments.md` §37–§44）：
L1 两档（0.01 跑满 300 轮 / 0.02 31 轮 + 三候选门控）机制双零进展、门控七候选全灭 ⇒ **L1 方向判死**；
L2a（65 轮）danger/threat 双平 ⇒ 判负；L2b（66 轮）threat 60 轮零位移 ⇒ 判负；
L3 两档（(3.5,2.0) 94 轮 / (4.0,4.0) 173 轮 + 三候选门控）拾取 +5/+9.5pp 但 low 不跟、
it100 池外显著更差 ⇒ **收入侧判死**；state-init（154 轮）日常比起点差 ⇒ 判负；
B-cont（25 轮）因表示层缺"停"被叫停，H1/H2 未决移交新纪元。

**决定**：
① L1/收入侧两方向判死：不开 wOpen=0.03，不升 (5.0,6.0)；② L2b 的 B2 升档（wThreat=60）
不再执行——60 轮零位移下加倍期望≈0，且新纪元已取代塑形路线，按 plan §6 后半句转 DAgger 排队；
③ state-init 的 B1/B4 指望落空（154 轮阴性）；④ 全系列 verdict 移交新纪元
（`plan/new-era-stop.plan.md`：STOP + 控制执行 bundle，从零爬梯子）。

**被否决**：L2b-60 照开（烧 3 小时买一个已知答案）；L3d2 再燒到 300 輪（拾取横盘 100 轮，
摸 90% 也无 low 跟随先验）；state-init 续跑（日常更差，无正斜率可续）；
逐腿 415000 回测全补（最好 −1.4pp/−3.4pp 噪声，L3 首轮"先验低不补测"先例）。

**违反后果**：重开任一判死方向 ⇒ 复刻七连阴烧机时；DAgger 提前立项（BC-ref 栽的 held-out 门未过，
先答"第一代学生凭什么活"）。

**落点**：各课程文件结算节（`nn-training/curricula/x20-dodge-*.jsonc`、`x20-state-init.jsonc`、
`x20-steady-cont.jsonc`）+ `docs/nn/experiments.md` §37–§44；门控数据 `tmp/x20-dodge-l*/settle/`。

### §2026-10-02-goalnn-x20-advanced-design（2026-10-02，x20 kitchen-sink 腿：B 底包 + 新 5 项 human-gap 定价，单腿无对照）
> 决策 `DECISIONS.md` §2026-10-02-goalnn-x20-advanced-design。归档 2026-10-11（第二轮瘦身）。

- **背景**：用户直接指定（非 plan 推导）：基于 x20 最佳权重（it175），新 5 项全上，大样本、
  多 epoch、无 it 限制；只比最终杀敌数与过关率，不与历史课程单变量对比。底包 = B
  （x20-steady）奖励逐字；起点 = it175（cont 同规，kickstart_ref=false，opt fresh）。
- **决定（校准）**：human 160 局 vs it175 160 局（同关 c20 同 seed，v5 探针，
  `tmp/gap2-panel-v5-{human,nn-x20steady}.jsonl`，脚本 `tmp/x20adv-calib.py`）：
  kills 17.494 vs 6.162、通关 160/160 vs 15/160；Δacc=+0.2062、ΔE[d|hit]=+1.8794 格、
  ΔhurtRate=−0.05478、ΔenclRate=−0.28600、ΔcornerRate=−0.14274（全部与 plan §1.4 互验；
  新列差豁免拌入 A 一项，人类豁免多 ⇒ raw 定价是保守方向，已记档）。
  killEV = 3.0×6.162 = 18.487。
- **决定（形式）**：用户原话 5 个计数项 → 改比值/速率形（x20 horizon 可变 4973t vs 1805t，
  计数形正价给苟活发钱）：命中率形 `aimHits/(playerShots+1)`、均距形 `aimHitDistSum/(aimHits+1)`、
  三税 ÷(ticks+1)（E3a 先例）。命中数 double-count（≡enemyHits−交棒弹）已向用户明示并保留。
- **决定（剂量）**：uniform gap pricing f=7.5% killEV/项（Wave2/E2 默认梯）⇒ **wAcc=6.72 /
  wDist=0.738 / wHurt=25.3 / wEncl=4.85 / wCorner=9.71**（五项走完 37.5% killEV；
  起点净流入 +0.21/局，无梯度冲击；三税与 wDmg 同量级）。
- **决定（预算/判据）**：target 49152（48×1024，ragged=0；B 48000 非 1024 倍数）、epochs 8
  （B 4）、iters 400 / max_hours 48（机械上限；判据只看终点，无中途停）；
  终判 = kills/局 + 通关率 @日常终点 + 414000 段 800 局 vs it175（B 门口径，不移门）；
  熔断只留 kl 连续 3 轮 ≥0.075 记录+人工盯盘；MDE/Q/paired burn 本腿不适用。
- **被否决**：① 计数形照字面上（苟活套利，horizon 差 2.8×）；② 设对照臂/配对（用户明确不要；
  且 kitchen-sink 本来就不是单变量可归因设计）；③ 中途横盘停（用户要无 it 限制，判据只看终点）。
- **落点**：课程 `nn-training/curricula/x20-advanced.jsonc`（头注 = 冻结契约）· 契约测试
  `nn-training/tests/biz/test_x20_advanced.py`（5 例）· 配置 `nn-training/rl-config.json`
  （`x20-advanced: {rollout_src: local}`，B/cont 同形）· 校准脚本 `tmp/x20adv-calib.py` ·
  实验档 `docs/nn/experiments.md` §75 · 索引 `docs/nn.progress.md` §3.5。

**指针**：全文 `docs/nn/experiments.md` §75 · 实现 `nn-training/curricula/x20-advanced.jsonc` ·
回归 `nn-training/tests/biz/test_x20_advanced.py`。落账门禁：新契约 5/5 · `bun run check` 待补。

### §2026-10-03-goalnn-x20adv-plus-design（2026-10-03，二轮定价：新基线 a355，acc/hurt 加压，dist 维持，底包全留）
> 决策 `DECISIONS.md` §2026-10-03-goalnn-x20adv-plus-design。归档 2026-10-11（第二轮瘦身）。

- **背景**：用户指定按出/被背刺两轮人类复核给全部 12 参数重新定价；基础权重用主腿最优 a355
  （414000 段 800 局 24.25%/9.666）。新基线（a355 同 160 对）：acc 0.5656（gap 0.2249，
  比 it175 时还宽——dist 抢戏）· Edhit 3.6756（gap 0.7239，61% 走完）· hurtR 0.06560 ·
  enclR 0.29846 · cornerR 0.09678 · kills 10.181 ⇒ killEV=30.543。
- **决定**：税用 §5.4 基线形、比值奖用 gap-value：**wAcc=13.6**（f=10%，acc 退化加压 rebalance）/
  **wDist=0.738 HOLD**（61% 走完，按 gap 重定价会给最后 0.7 格 3× 边际价，方向反，故维持 ~9% 份额）/
  **wHurt=70**（f=15%，9× gap + h2 的 50.6 已证不够；税 EV 15%）/ **wEncl=7.67** /
  **wCorner=23.7**（f=7.5%，税 EV 各 2.29/局；数值大是率小所致）。底包 7 个全留
  （wPickup 已占 34%、wDmg 由 hurt 专项覆盖、wHit 加量买量、余无信号）。
  起点净流入 +1.23/局（4%），小幅正压，无冲击。
- **被否决**：① dist 按 gap 重定价到 ~3.2（1 格均距 ≈ 1 kill，边际失衡）；② 加 dmgFirst600 税
  （7× gap 很诱人，但 h5a 开局窗已判死，不挖坟）；③ 被背刺率单独立列（走位税已有 encl/corner
  承担；只观测不定价，用户确认方向）；④ 动 wKill/wPickup（numeraire/已占 34%，动即换实验）。
- **落点**：`nn-training/curricula/x20-advanced-plus.jsonc`（validate_reward 零错误）·
  `nn-training/rl-config.json`（`x20-advanced-plus: {rollout_src: local}`）· 实验档 §76。

### §2026-10-03-goalnn-x20adv-3legs-design（2026-10-03，三加压腿 same-start q90 比收敛速度）
> 决策 `DECISIONS.md` §2026-10-03-goalnn-x20adv-3legs-design。归档 2026-10-11（第二轮瘦身）。

- **背景**：plus 停腿（it167）；用户指定以 q90 为共同起点开 2–3 条加压腿比收敛速度；
  被背刺率用户裁决用被包围税近似，不加观测列。基线（q90 同 160 对）：acc 0.5895（gap 0.201）·
  Edhit 3.7044（gap 0.695）· hurtR 0.06062 · enclR 0.25551 · cornerR 0.08616 · kills 11.169 ⇒
  killEV=33.51。
- **决定**：三腿与 plus 逐字同（起点 q90 + kickstart 锚 ref/init=0.1，预算 250 轮），各加压一轴：
  **acc 腿 wAcc 15.3→23.0**（×1.5；inflow 偏大已记档 level-vs-边际）/
  **hurt 腿 wHurt 77.5→110**（1.5× 破 20% 上限 ⇒ 按上限封顶 f=20%，税 EV 19.9%）/
  **encl 腿 wEncl 8.6→13.0**（×1.5，税 EV 9.9%）；dist/corner/wShot/底包全 hold。
  yardstick（三腿共用预注册）：机制首达线（acc≥0.69 / hurtR≤0.034 / enclR≤0.194，
  gap 对半）首达 it + 终判 kills/pass @414000 vs q90（29.25%/10.887）+ 必报另两轴。
- **被否决**：① corner 加压（gap 仅 1.5×，为收尾付高价，dist HOLD 同理）；
  ② 被背刺单独立列（已有 encl 承担；只观测不定价方向已确认，本次连观测列都不加）。
- **落点**：`nn-training/curricula/x20-adv-{acc,hurt,encl}.jsonc`（validate 零错误）·
  `nn-training/rl-config.json`（三项 rollout_src local）· 实验档 §77。

**指针**：全文 `docs/nn/experiments.md` §77。

### §2026-10-04-goalnn-x20adv2-design（2026-10-04，下一阶段三腿：merge-max/dist-lastmile/acc-push，从 hu150 同起跑）
> 决策 `DECISIONS.md` §2026-10-04-goalnn-x20adv2-design。归档 2026-10-11（第二轮瘦身）。

- **背景**：三最优（acc80/hu150/en225）vs 人类同 160 对全指标对照。剩余 gap：
  kills 17.5 vs ~11.5 · pass 100% vs ~30% · acc 0.79 vs 0.62–0.65 · Edhit 4.40 vs
  3.66–3.85 · hurtW 3× · enclR ~2× · cornerR ~1（en225 已追平）· dmgFirst600 4–5× ·
  pickup 1.8×。无信号项（对消/brick/enclMax/≥1敌/停轴）与禁区项（h5a/max120/lane/首杀/停）
  维持不动。
- **决定**：三腿同起点 hu150（32.50%/11.370，全场冠军）+ kickstart 锚 + paired 20261006 +
  预算 150 轮 + 早停：① **merge-max**（wAcc 23 + wHurt 110 + wEncl 25，三 escalations
  并存；三税合计 ~31% killEV，配胜率熔断连续 2 点 < hu150−3pp 即人工停）；② **dist**
  （wDist 0.738→1.5，f≈3%，测 last-mile）；③ **acc-push**（wAcc 15.3→30.0，f≈14%，
  inflow 52% 已记档 level-vs-边际）。其余项三腿全 hold（wCorner 25 / wMiss 0.158 /
  wHit*aimHits / 底包 6 项）。
- **被否决**：① corner 再加压（已追平，为收尾付高价）；② dmgFirst600/max120/threat/首杀/
  停（各有坟）；③ 绝对机制首达线（前轮教训：改终判 + 方向诊断 + ~it100 早停）。
- **落点**：`nn-training/curricula/x20-adv2-{max,dist,acc}.jsonc`（validate 零错误）·
  `nn-training/rl-config.json`（三项 rollout_src local）· 实验档 §80。

**指针**：全文 `docs/nn/experiments.md` §80。


**家族 B — h4 穿越税 Wave 1/2**

### §2026-09-29-h4-nolane-open（2026-09-29，h4 移动穿越税新实验；§63 豁免待用户）
> 决策 `DECISIONS.md` §2026-09-29-h4-nolane-open。归档 2026-10-11（第二轮瘦身）。

- **背景**：h3-geo 最佳落定 it45（pass 三方持平 93.0 中零伤 64.5% 最高，Pareto 占优，非 it50）；
  h4 it0 预跑（bc=h3-geo.it45 × ladder-c04 × 860001 × 200 局）lane 暴露 78.7/局 ≈ h3 的 2.3×、
  move 率均值 0.003868、dmg 110.1——lane-shaped 残余摆在面上，channel-2 在 h4 有可测目标。
- **决定**：开 h4 平行双臂（h4-geo 去 explore／h4-nolane 加移动税，两臂公式只差一项）；
  同 bc（h3-geo.it45，379114B，sha256 `3a5cba10…e8ac` 已验）＋同 `paired_rotate_seed=1790491796`
  （h4-stop 实测流，与 h4-stop 历史可比；McNemar 前提；声明≠生效拒启）；
  新 out/traj（`tmp/h4-{geo,nolane}`，空目录，禁续跑）；wLane=200.0 已 pin
  （it0：0.075×10.23/0.003868=198.4→取整；5%/10% 界 132/264；税 EV≈0.77/局≈wDmg 罚的 23%，
  可见不主导）；wGeo 沿用 1.0/0.5 未 pin（保与 h4-geo 单变量纯度，见否决③）。
- **被否决的备选**：① raw 全量形态 `-w*d(onLaneTicks)+w*d(onLaneExemptTicks)`——连带罚架枪，
  与 §62 证据冲突；② wLane 沿用 L2b 的 30——h4 move 率下 EV~0.12/局（~1% killEV），不可见；
  ③ h4-nolane 内顺手把 wGeo 改成 0.37/0.18——破与 h4-geo 的单变量纯度；geo 修正等 h4-geo
  自己的 pin 流程（若 h4-geo 后改剂量，本腿禁中途跟改，比较带剂量 caveat）。
- **可逆性与代价**：课程文件零代码改动（`nn-training/**` 不在 codehash 集）⇒ 不触发节点升级波；
  代价＝150 轮/12h 预算（横盘门常备：pass/dmg 连续 4 点无改善即停，宽限一次）。
- **证据**：`validate_reward` 两文件零错误（h4-nolane 仅 1 不可达角包络 warning，L2b 同款）；
  it0 预跑 `tmp/h4-nolane/pin-it0-h4.jsonl`（200 局：pass75.5/dmg110/零伤32/b/e0.308/
  holdFire13.64/cells61.7）。
- **未决（开课前用户拍板）**：§63 重开条件——channel-1 机制零位移（h3 back 占比 45 轮 +0.006），
  条件（a）未满足；条件（b）wLane 已 pin 但 wGeo/冻住守卫未全 pin。豁免开课需在此条下记一行
  用户批示；不豁免则本腿维持草稿，只跑 h4-geo。

### §2026-09-30-h4-lane-wave1-verdict（2026-09-30，Wave 1 三臂判**无效**：控制臂自漂 ≥ 目标效应 + 功效不足；A2 的 ABORT 判**假阳性**）
> 决策 `DECISIONS.md` §2026-09-30-h4-lane-wave1-verdict。归档 2026-10-11（第二轮瘦身）。

- **背景**：E0 判红「绕后奖」→ 机制归到穿越税（§2026-09-29-h4-nolane-open）→ F1 臂身份锁（训练 `ladder-c04`
  （`count 4`/`max_ticks 3300`），评估 `ladder-c20-lives1`（`count 20`/`12900`）——两关 grid / enemy_spawns /
  player_spawn / forces / lives / level / difficulty **逐字节相同**，只差 `count` 与 `max_ticks`）→ E1a 分布内
  对照（obs `s[8] = spawnQueue.length / enemiesTotal`：c04 值域 {1.00, 0.75, 0.50, 0.25, 0} vs c20
  {…0.95, 0.90, 0.85, 0.80} **不重叠** ⇒ 输入级 OOD 成立；E0 的 2.88× 拆成 OOD 1.80× × 分布内 1.48×）→
  E1b 剂量锚重算（三处口径错误被推翻；权威账本 `*.run/eval_log.jsonl` 复测探针偏差 ≤0.2%）⇒ Wave 1 三臂
  2026-09-30 开训：**A0** 零臂（v4 包逐字，无 lane 项）/ **A1** 尾部 `- wLane*onLaneMoveTicks/(ticks+1)`
  wLane=127 / **A2** 尾部 `- wLane*onLaneTicks/(ticks+1)` wLane=7.0；三臂同 bc（h4-stop.it60）· 同关卡
  `ladder-c04` · 同 `paired_rotate_seed=20260930` · 200 局 × stage 2000 × seed 860001–860200 × `eval_every 5`。
- **决定（第一判：Wave 1 无效）**：判 **uninformative**，**不进 Wave 2 剂量扫描**。三条独立理由，任一条单独
  成立即足以判无效：
  1. **控制臂无效**——A0（零 lane 奖励、逐字 v4 包）在**同一主终点 rA2 = E[onLaneTicks/(ticks+1)]** 上自身
     漂移 **+15.6% / +34.6% / +25.4% / +21.6% / +16.5%**（it10/15/20/30/35；配对同 seed，单侧「上升」
     p = 0.069 / **0.0017** / **0.012** / **0.018** / 0.054），**≥ 预注册的 16% 机制绿线**；同批 A0 通过率
     86.0% → 79–82.5%（it15 −13.0pp，t=−3.58）。⇒ 「奖励起效」与「训练自身把在线暴露推高」同量级，不可分离。
  2. **功效不足**——配对差 sd 实测 ≈ 9.0–10.2pp ⇒ **MDE(80%，双侧) N=200 = 25.0%、N=400 = 17.7%**
     （tick 加权口径 25.1% / 17.7%），**均 > 16% 绿线**；N=800 才到 12.5%。预注册的「判据段 400 局」**实际
     没跑**（三课均 `eval_games_per_stage: 200`），且其「400 → 12.8%」误用**单臂 sd（7.01pp）**而非配对差 sd
     ——本实验第四处口径错误。
  3. **主终点未过**——共同评估点 **it20**：A1 Δrel **−5.34%**（t=−0.60，单侧 p=0.275）、A2 Δrel **+6.15%**
     （符号错，t=+0.63）。三臂全程无一点同时满足「Δrel ≤ −16% ∧ 单侧 p < 0.05」：A1 仅 it5（−18.29%，
     p=0.029）与 it15（−26.57%，p=0.0025）两点达标，it10/it20/it25/it30 回零，it40（ref=A0 it35）+0.91%；
     7 点均值 −11.1%、中位 −6.0%。A2 四点（+4.24 / +7.26 / −18.84 / +6.15）均值 ≈ 0 且三点符号错。
- **决定（第二判：A2 的 ABORT 是假阳性）**：A2 于 it21 触发 `gate_verdict: ABORT`（kickstart-burn 连续 3 个
  评估点低于基线 5pp，86.0%→73.5%，判词「疑似回锚/塌陷」）。**不追认为机制证据**，三条反证：
  1. **零奖励臂走过同一段坑**——A0 it15 = **73.0%**（低于 A2 收官 73.5%），burn streak 到过 **2**
     （it16=73.0 / it21=79.0），靠 it26=81.0 清零；A2 = 76.5 / 78.0 / 73.5 三点连坐。⇒ 该判据在零奖励臂上
     假阳性率过高，A2 只是没抽到反弹点。
  2. **优化侧健康，没有「崩」**——三臂 kl 0.011–0.020（cap 0.2）· entropy 0.49–0.63 · value 0.25–0.42 ·
     policy gnorm ~1e-4–8e-3 **同带宽**；无 KL 尖峰、无熵塌、无 NaN。
  3. **剂量只占回报 1.5%**——lane 项 EV（两臂同预算）= 127×0.003142 = 7.0×0.056640 = **0.40/局**，其余各项
     合计 ≈ 26.2/局 ⇒ **1.53%**。把在线率清零也只多 1.5% 回报 ⇒ 无法驱动 −12.5pp 胜率。A2 的真实退化仅
     **~−1.5pp**（训练 rollout 同 iter 配对 Δ=−3.07pp / t=−2.77，**剔除 it8/it14 两个 −14pp 跳变后只剩
     −1.45pp**；评估端点配对 it5 +0.00 / it10 −5.50 / it15 **+5.00** / it20 −5.50 ⇒ 符号逐点翻转）。
- **被否决的备选**：① **「A2 剂量歪导致训练崩」**——否，优化指标与零奖励臂同带宽、剂量占回报仅 1.5%，
  无因果路径；② **「Wave 1 无效 ⇒ 穿越税路线关闭」**——否，被税量在 A1 方向正确（7 点均值 −11.1%）且守卫
  未破，只是不显著；16% 绿线落在 MDE 之下 ⇒ **功效不足不得当作路线判死**；③ **「立刻重开 A2 补满 40 轮」**
  ——否，即使跑满也答不了主问题（控制臂漂移 ≥ 目标效应），应先修止损规则与功效；④ **「照预注册补跑 400 局
  判据段」**——否，实测 MDE(N=400) = 17.7% > 绿线 16%，补跑注定仍不显著。
- **可逆性与代价**：仅记录，**零代码 / 零课程改动**；`nn-training/curricula/h4-lane-a{0,1,2}.jsonc` 维持
  「草稿待审」状态（`bun run check` 绿：2264 pass / 3 skip / 0 fail；前置 `load_course + validate_reward` +
  跨臂 19 字段机检 OK）；A2 的 ABORT 不追认为机制证据；三腿账本 `tmp/h4-lane-a*` 仅作证据保留。
- **证据**：`tmp/h4-lane-a{0,1,2}/eval_log.jsonl`（200 局 × stage 2000 × seed 860001–860200；A0 止于 it35
  ——it40 评估未落盘 · A1 止于 it40（run_complete 记 it41/40）· A2 止于 it20（run_complete 记 it21/40））·
  `training_log.jsonl`（`kickstart_burn` / `gate_verdict` / `iteration`）· `remote-jobs/*/manifest.json`
  公式指纹（A0 `cbe36ea1ade88cb5` 无 lane 项 / A1 `f1c27b5b55c7038b` onLaneMoveTicks / A2
  `0b6ee0e69afe4abe` onLaneTicks）。**配对立证**：三臂 it1 rollout **逐位一致**（samples=24626 /
  ticks=245167 / `{stage_clear 140, lives_exhausted 40}`），it2 起才分叉 ⇒ 共同起点与共同语料成立；三臂超参
  同源，A2 尾段 manifest 的 `lr 0.0005 / kl 0.02 / ref=it0` 只是 `until_iter 25` 日程边界，非臂差异。
  **守卫表 it20**：A1 静止∧在线 −5.7% / holdFire +15.6% / pass +3.8% / dmg +11.4% / kills +0.7%（未破）；
  A2 静止∧在线 +5.6% / holdFire +9.9% / pass −6.96% / dmg +18.22%（t=+2.39）/ kills −6.47%（t=−2.27）；
  timeout 全 4800 局仅 1 局 `max_ticks`。⚠ **探针与判决脚本均为 `tmp/` 一次性产物：未落盘、无单测、未独立
  review ⇒ reported 级**，进 plan / 门 / 判据前必须落盘 + 独立复算（§58/§60/§64 同款教训）。
- **未决（用户拍板）**：① **止损规则修法**——把「各自对固定基线 86.0% 的 3 连续点」改为「同网格**配对差**
  检验（A2−A0）」，或 streak 3→4–5，或要求 kl/entropy 同时异常才 ABORT；② **控制臂漂移的处置**——换不漂的
  锚 / 改同臂前后对照（把训练漂移当协变量）/ 压缩到漂移可不计的轮数；③ **是否按「lane 项占回报 5%」重锚**
  （目标 EV 1.31/局 ⇒ wA2 ≈ 23、wA1 ≈ 420；10% ⇒ 46 / 840）——属奖励语义变更（§15.5），须走新实验
  （新 `--out`/`--traj` + 新 `paired_rotate_seed` + 本条后继）；④ **Wave 2 的几何选择**——保留 A1 几何
  （127 打在 0.314% 稀有事件 = 稀疏·尖锐；胜率三臂最好 84.0 vs A0 79.1 / A2 77.6），A2 几何
  （7.0 抹在 5.66% 常见状态 = 稠密·钝）退为对照。 **→ ①②③④ 已定案（2026-09-30）**：① §2026-09-30-goalnn-kickstart-burn-paired；②③④ §2026-09-30-goalnn-wave2-design（推导、功效复算与 N 表 → `docs/nn/experiments.md` §66；**三腿按新判据回填：主终点判语不变、但「无效」标签改判为「答了、不够绿」→ §66 ⑤**）。
- **回填后的修订（2026-09-30）**：把新判据（尾巴 3 点均值 / K 点合并）回填到 Wave 1 三腿
  （`nn-training/tools/paired_power.py` §9 · `docs/nn/experiments.md` §66 ⑤）后，本节的判语改两处：
  ① **主终点判语不变**——没有一条线到绿线 16%（A1 尾巴 −7.26% p₁ 0.097、全 7 点 −11.14% p₁ 0.001，
  A2 ≈ 0）；② 但 **「无效」这个标签改判为「答了、答案是不够绿」**：「功效不足（MDE 17.7%@400 > 16%）」
  被新判据（MDE 15.66% ≤ 16%）顶掉，「控制臂自漂」已按共模消降为诊断量（A0 自己的尾巴漂移 +15.0%，
  与绿线同量级），只剩「一条腿被假阳性掐掉」维持（§66 §5 的 pass MDE 又添一条独立支持）。
  **③ 补评估收口（同日，§67）**：7 个评估点各补 300 局（seed 861011–861310，**只评估不重训**；管线先验过
  ——同 checkpoint 同 seed 重跑 40 局逐位一致）⇒ 尾巴 3 点 Δrel = **−8.52%**（SE 3.22%，95% CI
  [−14.84%, −2.21%]）⇒「**不到绿线已证实**」+「**效应可靠为正**」（同质 Q 0.93）；全 7 点 −13.39% 但
  **异质**（Q 16.96 > 12.59）⇒ 只作描述。⇒ 本条的「无效」判语**正式作废**，定为「**答了：f = 3.6%
  这档不够绿**」。剂量推论（预注册规则）：|E| = 8.52% ⇒ 到绿线需 ≈**1.88×** ⇒ 括号里只有 **f = 7.5%
  （2.08× ⇒ wA1 265）**够，4.0%（1.11×）不够（一阶外推，待用户拍板）。

### §2026-09-30-goalnn-wave2-design（2026-09-30，Wave 1 三项遗留定案：漂移按共模消、剂量不重锚、几何只留 A1）
> 决策 `DECISIONS.md` §2026-09-30-goalnn-wave2-design。归档 2026-10-11（第二轮瘦身）。

- **② 漂移按共模消**：主终点保持**同 iter 同 seed 配对差**（对照臂 = 同时训练的零奖励臂），漂移降为
  **每个评估点必报的诊断量**。依据（it20）：三臂自漂 +25.4 / +18.7 / +24.0%（绝对 +1.44pp），配对差
  只剩 **−0.379pp（−5.34%）** ⇒ 共模被消掉 3.8× 于效应本身。**否决**换锚（唯一不漂的锚 = 冻结 bc
  ⇒ 把「训练本身」与「税」混成一个量）与**否决**压轮数（对照臂 it5 已 +8.9%、it15 起显著 ⇒ 不存在
  「漂移不计」窗口）。逐局复算：sd_Δ/σ_arm = **1.221**（ρ ≈ 0.26）⇒ 配对只省 13.6% sd / 26% N，**不是银弹**。
- **判据 = 尾巴 K 个评估点取均值（预注册 K=3、200 局/点），不是单点**：功效只取决于 **N×K 的乘积**
  （MDE ∝ 1/√(N·K)）。实测尾巴三点（it25/30/35）合并后 SE(Δrel) = 5.59% ⇒ MDE(80%) = **15.66% ≤ 16%**；
  合并合法性已验：Δrel **跨点** sd 8.65% **小于**单点抽样 SE 9.72% ⇒ 真效应在尾部平稳（无趋势、无额外
  跨点方差）。单点方案需 N = 568（中位口径）/ 490（it20 口径），功效相同但要**另开一段大评估**；而
  Wave 1 盘上本有 8 点 × 200 = **1600 局**，判据只需 600 ⇒ **不是局数不够，是只用了八个点里的一个**。
  （本条**修正**同日早先的「判据段 N = 768 单点」：那是只算单点方差时的结论，算进尾巴合并后同样功效更省。
  推导与修订记录 → `docs/nn/experiments.md` §66。）
- **Wave 2 预注册必须先修三处，否则守卫表判不了**：① 四条「非劣」终点（零伤局 / dmg / kills / shots）
  课程里**没给数字** ⇒ 不可判，必须按本设计真能分辨的幅度给阈值（见 §66 的 MDE 列）；② 「静止∧在线
  不升」margin = 0 ⇒ 需无限局，必须改成「不升过 Xpp」；③ `timeout` 全库 1/3400（sd = 0）⇒ 只报频次。
  另：**pass「−3pp 非劣」需 N ≈ 2130、stuckTicks「+10%」需 N ≈ 1844** ⇒ 在此规模下**结构性不可判**，
  只能放宽阈值或降级为诊断项；可判的守卫只有 cellsVisited（−10% ⇒ 132）与 holdFire（−30% ⇒ 191）。
  **副产品**：pass 的 MDE(200 局) = 9.8pp 绝对 ⇒ A2 那次「破 pass 守卫」（−6.96% ≈ 5.6pp）落在里面
  **同样是噪声**（与 §65 判 A2 ABORT 假阳性同向，多一条独立支持）。
- **更长时程**：逐点 SE(Δrel) 对 it 的斜率 ≈ 0（−0.017pp/it，it5–35）⇒ N 表可外推到 it40/60/80；反过来
  **跑更久不买到功效**（功效只由「局数 × 评估点数」决定）。⚠ 超出 it35 属外推（语料只到 it35，且尾部仍在训）。
- **③ 不重锚**（保持 f = 3.6% killEV / wLane 127）。**单位纠正**：本族锚法 = `f × killEV / rateA1`
  （plan Q5 写「5–10% **killEV**」），而「占**总回报** 1.53%」是 A2 事后诊断用的量，**不是锚**；照后者
  重锚 ⇒ wA1 127→420（3.3×）。重锚 = 奖励语义变更（§15.5），与「修功效」「换几何」同时改会破坏单变量
  纪律。**「剂量太小」无证据 → 已作废（2026-09-30 补评估；§66 ⑤ + §67）**：合并 500 局/点后尾巴 3 点 −8.52%
  （95% CI [−14.84%, −2.21%]：不到绿线已证实 + 效应可靠为正）⇒ 剂量被证据指到 **f = 7.5%（wA1 265，≈1.88×）**
  档（4.0% 的 1.11× 不够；档位待拍板）。若将来重锚：只走预注册括号（f = 3.3 / 4.0 / 7.5% ⇒ wA1 116 / 141 / 265），先统一两套数。
- **④ 几何只留 A1**（`onLaneMoveTicks`，稀疏·尖锐）；A2（`onLaneTicks`，稠密·钝）退为**档案对照**，
  不进 Wave 2；D9「正对来袭炮弹」豁免暂不加。依据：A1 守卫全未破；A2 四点三点符号错**且**破三条守卫
  （pass −6.96% / dmg +18.22% t=+2.39 / kills −6.47% t=−2.27）⇒ **有伤害迹象、无效果迹象**。两臂
  （零臂 + A1）＝答主问题的**最小**设计，臂数 3→2 对冲判据段成本。豁免要新的 metrics 列，而现在
  **没有**「税在罚真躲弹」的证据（holdFire 守卫未塌 10.53 → 13.53/局），等看到「有效果但罚到真架枪」
  再按 §11.5 补。
- **开工闸（三条齐才开）**：① 课程头注冻结「判据 = 尾巴 3 点均值 × 200 局/点 + 池外新 seed0 + 配对
  止损」（与 ② 同一个参照物）并把 §66 的 MDE 列写成每条线自己的阈值（四条「非劣」必须先给数字）；
  ② 新 `--out`/`--traj`/`paired_rotate_seed`（§15.1/§15.5）；③ 草稿过 `load_course + validate_reward`
  后**由人在控制台开课**（agent 不开训）。
- **证据与详细推导**：`docs/nn/experiments.md` §66（功效复算表 + 次要终点/守卫表 + 尾巴合并 + 判据表）·
  `nn-training/tools/paired_power.py`（逐局复算：§65 归档 Δrel/t/p₁ 逐点一致、MDE 三元组 = it20 的
  SE × √N）· `tests/test_paired_power.py`。

### §2026-09-30-goalnn-wave2-dose-ladder（2026-09-30，Wave 2 = 剂量阶梯 {7.5%, 15%}；含括号外档位）
> 决策 `DECISIONS.md` §2026-09-30-goalnn-wave2-dose-ladder。归档 2026-10-11（第二轮瘦身）。

- **定案**：Wave 2（b 腿）= 零奖励对照 + **A1 几何两档剂量**：**f = 7.5%（wA1 265）** 与
  **f = 15%（wA1 529）**；判据 = 尾巴 3 点均值 × **300 局/点**（每条线一个数字 ⇒ 工具 §11 表）；
  池外新 seed0 + 配对止损沿用（§2026-09-30-goalnn-kickstart-burn-paired）。
- **依据（§67 补评估：只评估、不重训）**：f = 3.6% 档的效应尾巴 **−8.52%**（95% CI [−14.84%, −2.21%]）
  ⇒ ① 绿线 16% 已被排除、② 效应可靠为正 ⇒ 到绿线需 ≈ **1.88×** 当前剂量；原括号（f = 3.3 / 4.0 / 7.5%）
  里只有 **7.5%** 够，4.0%（1.11×）预注册规则下已知到不了。
- **第二档为什么取 15%（4.17×）而不是 11–12%**：一阶外推不可信（惩罚项会被策略适应吸收）。若效应按
  **√剂量**走，7.5% 只到 ~12%（仍不够绿）、到绿线需 ≈3.5× ⇒ f ≈ 12.7%；**{7.5%, 15%} 同时对冲「线性」与
  「次线性」两种响应**（线性 ⇒ 7.5% 就该 ~18% 过线；√ ⇒ 15% 到 ~17%）。**这是本档位超出 ③ 预注册括号的
  原因**（§15.5：奖励语义变更 = 新实验 ⇒ b 腿走新 `--out`/`--traj`/`paired_rotate_seed`）。
- **否决**：① 「只跑 7.5% 一档」——外推若错就白付一轮，且拿不到剂量-响应形状；② 「只跑 4.0%」——1.11× < 1.88×，
  预注册规则下已知到不了绿线；③ 「按同剂量 3.6% 重测」——§67 已把同剂量那条问题答完（且已证实不到绿线）。
- **风险与预登记**：15% 档若把守卫打崩（holdFire / cellsVisited / 零伤局）而主终点没改善 ⇒ 那是**剂量上限**
  的结论、属信息不属失败；臂数 3（对照 + 两档）与 Wave 1 同价。
- **证据**：`docs/nn/experiments.md` §67（预注册 + 结果）· 工具 `nn-training/tools/paired_power.py`
  §9/§10/§11 · `tests/test_paired_power.py`。**课程草稿已落盘**：`h4-lane-b0`（零臂）/ `b1`（7.5%）/
  `b2`（15%）——三课逐字同判据（尾巴 3 点 it30/35/40 × 300 局/点 @ 池外 seed0 862001 + 同质性 Q 前置 +
  §11 每条线阈值 + paired 止损）；已过 `load_course + validate_reward`：**errors = 0**，仅 b1/b2 各 1 条
  数值包络 warn（与 a1 同款同因：域角 ticks=0 处 wLane·36000 越 1e6，随剂量线性缩放，非红旗）。
  开工闸 ①② 已完成 ⇒ 只剩 ③ **由人在控制台开课**（agent 不开训）。

### §2026-09-30-goalnn-wave2-verdict（2026-09-30，Wave 2 三臂判决：两条剂量都不到绿线；7.5% 是唯一可靠正效应、15% 判零效应 ⇒ 剂量旋钮到顶）
> 决策 `DECISIONS.md` §2026-09-30-goalnn-wave2-verdict。归档 2026-10-11（第二轮瘦身）。

- **主判定（预注册判据一字未改）**：主终点 rA2 = `onLaneTicks/(ticks+1)`，配对差 = 本臂 − `b0`（同 stage 同 seed）；
  判据量 = 尾巴 3 点（it30/35/40）Δrel 均值 × 300 局/点 @ 池外 seed0 `862001`（与日常段 860001–860200、
  §67 补评估段 861011–861310 均不相交）；前置 Q ≤ χ²(0.95, df=2) = 5.991 **两点都过**（0.40 / 2.63）。
  - **b1（f = 7.5%，wLane 265）**：Δrel = **−10.60%**（SE 4.34%，p₁ = 0.007，95% CI [−19.11%, −2.10%]）
    ⇒ **未达绿线（−16%）**，但**效应可靠为正**；「不到绿线」**未证实**（CI 下沿 −19.11% 越过 −16%）。
  - **b2（f = 15%，wLane 529）**：Δrel = **+3.19%**（SE 4.48%，p₁ = 0.762）⇒ **零效应**（逐点
    +3.08 / +11.65 / −5.16 反号；日常段独立复现 −3.44%、跨点 sd ≈14% ⇒ 两套 seed 都是「≈0 ± 大噪声」）。
  - **守卫表 9 条守卫线 × 2 臂 = 18 条判语全部「未破」**（两档都不破；主终点/A1 是**目标线**，
    在实验档里读作「未达标」：b1 未达标（未证实）−10.49% / b2 未达标且已证实 +2.87%）⇒ 预登记风险「15% 档把守卫打崩」**没有兑现**；b2 的零效应
    **不是**被守卫拦出来的，而是奖励塑形没买到行为。两条余量 <1pp（`dmg/局` −9.52 vs −10.0；`stuckTicks`
    +9.14 vs +10.0，方向均有利）已记 §69 ⑦ 备查；timeout 全批 0/2700。
- **剂量-响应被判为次线性且非单调**（本批最重要的负结果）：3.6% → **−8.52%**（§67，500 局/点）·
  7.5% → **−10.60%**（实测/线性预测 = 0.60）· 15% → **+3.19%**（实测/预测 = −0.09）。
  ⇒ **「加剂量到绿线」这个 Wave 2 的核心假设被否证**；一阶外推给的「到 16% 需 f ≈ 11.3%」**不可信**
  （15% 已反号 ⇒ 外推前提「单调递增」不成立）。
- **决策**：**停止在 A1 几何上继续爬剂量**（不再开第三档）。下一步换**塑形杠杆**（几何 / 相位轴），
  任务侧（命数/敌数/关卡形态/终局标准）**一个字不动**（AGENTS §0.2）。**被否决**：① 再开 f ≈ 11% 档
  ——15% 已反号，线性与 √ 两种外推**同时**被证伪，再试点买的是同一份信息的重复；② 用 b2 的 +3.19%
  声称「15% 反而更差」——SE 4.48% ⇒ 只能说零效应，不能说反向效应；③ 用训练内 winRate/人类数字
  反推难度或阈值（AGENTS §0.2）。
- **止损实测教训（新发现，读旧日志前必读）**：三臂共享 `paired_rotate_seed`（20261001）⇒ 「对端不唯一不猜」
  ⇒ `kickstart_burn` **静默回退 `baseline`**（事件 `mode: "baseline"`、`delta_pp: null`、`peer: null`）
  ⇒ 本批**并未真正跑过 paired 口径**（峰值 streak b0 2 / b1 0 / b2 1 < 3，无 ABORT；事后按 paired 口径
  补算 = streak 0 / 1，同样不触发）。**同网格多臂课若要用 paired 止损，必须显式指定对端**，否则新口径
  覆盖不到位且无人察觉（这是 §2026-09-30-goalnn-kickstart-burn-paired 的实测首次遭遇）。
- **跨批比较的边界**：3.6% 档来自 §67（500 局/点 = 300 新 + 200 旧），7.5/15% 档来自本批（300 局/点）⇒
  剂量-响应只作**方向性**描述（同尺子、同判据、同绿线），不作严格同批检验。
- **证据（可复算）**：`docs/nn/experiments.md` **§69**（全文 + 阈值表）· 工具
  **新工具** `nn-training/tools/wave2_judge.py`（判据段归属 / 尾巴判定 / 剂量-形状 / §11 逐条 / 止损诊断 /
  日常段独立复现；共用算术仍只有 `tools/paired_power.py` 一份）· 测试 `nn-training/tests/test_wave2_judge.py`（9 例）· 账本
  `tmp/h4-lane-judge/judge_it{30,35,40}.jsonl.run/eval_log.jsonl`（2700 局；臂归属 = `wver` = `ckpt_sha16`
  = 权重文件 sha256[:16]）· 冻结权重 `nn-training/weights/h4-lane-b{0,1,2}/*.it{30,35,40}.*.json` ·
  预注册头注 `nn-training/curricula/h4-lane-b{0,1,2}.jsonc`。


**家族 C — 塑形杠杆扫描与伤害形态**

### §2026-09-30-goalnn-lever-scan（2026-09-30，塑形杠杆扫描：lane 族到顶、危险/卡死/固定窗/**停轴**退场；新价唯一候选 = 伤害形态）
> 决策 `DECISIONS.md` §2026-09-30-goalnn-lever-scan。归档 2026-10-11（第二轮瘦身）。

- **背景**：Wave 2 判「lane 剂量轴到顶」⇒ 下一步换塑形杠杆、选型未定。用已有账本把候选逐个筛一遍
  （工具 `nn-training/tools/lever_scan.py` 九节，测试 `nn-training/tests/test_lever_scan.py`；全文 `docs/nn/experiments.md` §70）。
  语料 = 判据段 2700 局 + Wave 2 日常段 + c05 h5a/h5b；**探索性**（不进 DoD/门/阈值）。
- **税基（数值地基）**：现役 lane 税（`onLaneMoveTicks`）只压在 **0.251%** 的 tick 上（lane 的 5.45%）；
  lane 全家 4.610%；danger 7.0%、dmgFirst600 2.9%、承伤 6.4%、stuck 12.9% ⇒ 剂量到顶是**结构**不是调参。
- **结局解剖（b1，逐 tick 归一）**：承伤/tick（d=−3.12）≫ lane（−1.65）≈ 开局承伤（−1.73）；
  **危险 tick 几乎不区分（d=−0.09）**、卡死反向（清关更高，+0.42）；kills 的 d/r 是**定义性重合**
  （clear = 全歼口径）⇒ 只当一致性检查。
- **相位（pooled）**：开局 600t 占 41.7% 时长 / 45.2% 伤害（密度比 1.15 ≈ 摊平）⇒ 固定开局窗**不是热点**；
  与 c05 h5a/h5b 实付账互证（机制 −34.3%、pass 仅 +2.0pp / −6.0pp）。
- **致死余量**：承伤总量非单调（阵亡下界 144 / 清关上界 316）；口径 = 非致死真实扣血、`repair` 回血不回滚
  ⇒ 伤害类价应落**速率/临近致死**，不应再往总量加码。
- **停轴已实付退场（2026-09-30 复盘更正）**：NN 决策 STOP ≈ 0.03%（引用人类 54.5% / 24.4%）曾被读作
  「表示层缺词」；实际 new-era-stop 已执行（h1–h5-stop + h4b/h5e + BC/Opening-BC）：h1/h2 过门但机制
  盲区、h3 门边未过、h4/h5 判负、能测的 rung 停率≈0（h4「v4 价格下理性弃子」）⇒ 词已补（B 案
  `97bffe7a`）、行为不出现；再碰停需新证据。
- **方向排序**：①（唯一新价候选）伤害「时间形态」（连击/短窗/临近致死）——**先补列再定价**；立项须
  说清与已死三笔（`wDmg`/h5a 开局窗/h5b 零伤）的形态差异；② 退场：**停轴**（H 系列已实付退场）/
  lane 第三档 / 危险税 / 卡死税 / 固定开局窗 / 全在线·罚站立·罚开火（更早判死）。
- **被否决的备选**：由 kills d=6.43 立「多杀」价；由阵亡组相位 0.37 立「死前窗」价；由承伤上界 316
  读「挨打无碍」。
- **边界**：本节读数**不进** DoD/门/阈值；任何新价仍须按 §15.5 另立项、另预注册（AGENTS §0.2）。
- **证据（可复算）**：`tmp/lever-scan.txt` · `nn-training/weights/h4-lane-b{0,1,2}/*.it{30,35,40}.*.json` ·
  c05 腿账本 `tmp/h5a-earlydmg/eval_log.jsonl`、`tmp/h5b-clean/eval_log.jsonl` · `docs/nn/experiments.md` §70。

### §2026-09-30-goalnn-damage-form-retired（2026-09-30，伤害「时间形态」E0 判红 ⇒ 家族退场；plan/damage-time-form.plan.md）
> 决策 `DECISIONS.md` §2026-09-30-goalnn-damage-form-retired。归档 2026-10-11（第二轮瘦身）。

- **背景**：§70 Ⅷ ② 判「lane 剂量轴到顶」，唯一新价候选 = 伤害的**时间形态**（变「挨打的集中度」而非窗/总量/零伤）。
  定立项时先跑 **E0 判决表**（预注册 K1/K2/K3/K4，plan §5）——探针 `tmp/dmgform-e0.ts`（不入库，reported 级），
  bc = `h4-stop.it60.best` @ `ladder-c04`（n=200，seed 860001–860200）+ c20 对照（n=100）。
  探针保真 = 与权威账本 `tmp/e1b-it0-h4stop-c04.jsonl.run/eval_log.jsonl` **逐 seed 全等**（pass 86.0% / dmg 89.17 / ticks 1405.0；
  per-seed damage/ticks/outcome 200/200 相等）。
- **判决**：三形状**全不过**预注册 K 表 ⇒ **本族退场**（不做第四次；前四笔 = `wDmg` 常驻 / h5a 开局窗 / h5b 零伤 / `dangerTicks` 同族）。
  S1（状态条件型 `damageWhileLow`）死于 K1（0/2 档，重档**反向**）+ K2/K2′（无行动窗口）；S2（记录型 `maxDamage120`）
  死于 K1（1/2 档）且与总量 Spearman **0.948**（同族）；S3（事件型 `damageBursts`）死于 K3 稀疏线（0.315 事件/局）。
- **机制（结构性，不是「剂量不够」）**：① `maxHp 263` × 阀值 0.4 ⇒ `hp<105`——阈值以下最多还能计 ~105 点**非致死**承伤，
  该列**天花板 = 剩余 hp**；② **最危险的那一笔不在口径里**（`player_damage` 只推非致死命中，致命一击走 `player_hit`）；
  ③ 实测 ①+②：**87%**（c20 81%）的低血段承伤就发生在**把你打到 0.4 以下的那一击**（低血段第 0 拍，受伤前决策步中位 0）
  ⇒ 该列量的是「**跨线**」而不是「跨线之后继续挨打」；④ ∴ 「临近致死价」语义上退化为「总量税的尾部加权」，
  而总量税买的是**保守**（三笔实付）。
- **税基事实（留档）**：c04 零伤局 41%（82/200）· 有 lowDmg 的局 20.5% · 低血段扣血事件 0.23/局 ·
  lowDmg 中位 0 · 低血态 tick 里 93.9% 都在 lane 外（即「在线挨打」不是形态）·
  rung 桥 lowDmg 每千 tick c04 14.07 / c20 65.01 = 0.216× ⇒ 缺口闭合 89.3% ⇒ Wave 1/2 的「R/2 绿线（44.7%）」**不可达**。
- **被否决的备选**：① “加价”（剂量两次证平：2.08× 只 +2.1pp、4.17× 反号）；② S1+S2+S3 三件套（多变量）；
  ③ `-w*dangerTicks`（d=−0.09 不区分胜负 + tick 计数器 Φ 无界）；④ 致死余量阈值型（Y 无锚：
  阵亡下界 144 / 清关上界 316 重叠，无干净切点）；⑤ “换成 S1”（替换而非追加：形态效应与去掉总量税不可分）；
  ⑥ 改 `DANGER_HP_THRESHOLD`（0.4→0.5，改谓词 = 新 metrics 纪元）；⑦ c20 rung（功效差 + 守卫基线全要重 pin）。
- **重开硬门槛**（任一，不必全）：① 观测口径能带上**致死一击**（`player_hit` 带 damage；观测层改动 = 新 metrics 纪元 + 新条目）；
  ② 出现「**可行动的低血窗口**」证据（低血段平均决策步 ≥3 且 π_new ≥0.5）。**两条都没有 ⇒ 不再重启本族。**
- **顺带定的一条口径**（以后新价要在本仓定绿线时用）：rung 上的「缺口」可能大到 ≫16%（本轮 89%），
  「完全闭合的一半」作为绿线会**不可达** ⇒ 绿线用 Wave 1/2 的**固定 16%** 档，把「完整闭合」另立长期腿。
- —— 读数与机制 → `docs/nn/experiments.md` §73 · 预注册与偏差记录 → `plan/damage-time-form.plan.md` §5 ·
  起点（势能杠杆扫描选型）→ `docs/nn/experiments.md` §70 Ⅷ ② · 列前置 → §72 / §64。


**家族 D — aim / E 腿设计**

### §2026-10-02-goalnn-e1-aim-open（2026-10-02，E1（aim 距离加权）开腿：剂量 κ 冻结 + 判据段 864001 + paired 止损显式对端；E2 终门现役复算 0.796；E3 复测门读数）
> 决策 `DECISIONS.md` §2026-10-02-goalnn-e1-aim-open。归档 2026-10-11（第二轮瘦身）。

- **背景**：aim-dodge 8 列（dim 74）已落地（§2026-10-01-goalnn-aim-dodge-metrics）；E1–E4 的
  「开腿前必办」四项欠账在 2026-10-02 开课前补办。编排由用户拍板「**顺序波次、E1 先开三臂**」
  （每波自带对照臂、沿用 §5.5 的 3 臂预算）；E1 判读后按序开 E2/E3a/E3b；**E4 定义上依赖前三波
  最优子集**，不在首批。
- **决定（E1 开腿）**：三臂 = 对照 `h4-aim-c0`（v4 逐字，无 aim 项）+ `h4-aim-k10` / `h4-aim-k25`
  （唯一差 = `+ wAim*aimHitDistSum`）；同起点（h4-stop.it60）同包、同 `paired_rotate_seed=20261002`
  （新开，§15.1）、新 out/traj（§15.5）；控制台 openCourse（在线档）开课。判据段 = **段A
  （seed0 864001–864300，300 局/点 @ it30/35/40）**，与日常段 860001–860200、Wave 1 补评估
  861011–861310、Wave 2 判据段 862001–862300、开腿前校准段 863001–863200 均不相交。
- **决定（剂量冻结）**：校准语料 `tmp/aim-calib/c04-calib-863001.jsonl`（b0 it30/35/40 + b1it40 +
  h4stop60，各 200 局；b0 合并 n=600）：E[d|hit]=2.9284 格 · E[aimHitDistSum/局]=28.473 ·
  E[kills/局]=3.603 ⇒ killEV=10.810。κ = wAim·E[d|hit]/wHit ⇒ **wAim = 0.0205（κ=0.10）/
  0.0512（κ=0.25）**（税 EV 0.583 / 1.458 每局；killEV 占比 5.4% / 13.5%，落在 3–20% 记账区）。
  预注册 MDE（900 配对）：E[d|hit] MDE80=0.079 格（2.7% rel）、kill 线=MDE/2=0.039 格；
  `playerShots/(ticks+1)` MDE80=2.0% rel（防刷量读数）。
- **决定（止损对端）**：`kickstart_burn` 走 paired + **显式 peer**
  （`courses.h4-aim-k10|k25.kickstart_burn = {mode:'paired', peer:'h4-aim-c0'}`）；用户批准手写
  rl-config 两块（控制台无此写面）——不开显式 peer 会重演 Wave 2 的静默 baseline 回退
  （§2026-09-30-goalnn-kickstart-burn-paired / experiments §69 ⑧）。
- **决定（E2 终门复算）**：现役拌入列、b0 n=600 ⇒ r_within=**0.796**（95% CI [0.767,0.824]；
  逐点 0.812/0.812/0.763）⇒ 按预注册点估计 ≤0.8 **不替换 `wDmg`**（E2 保持叠加单变量设计）；
  CI 上沿过 0.8 已记档（复核线索：it40 是唯一 <0.8 的点）。
- **决定（E3 复测门；E3a 过 / E3b 待定）**：4 敌 rung 上 encl 有信号且跨臂可辨（b0 0.238 vs b1 0.307，
  +29.0%，t=3.31，196/200 局非零）⇒ E3a 前置过；corner 信号在（165/200 非零，b0 0.272）但
  b0↔b1 跨臂不显著（+8.3%，t=0.84）⇒ **E3b 不做自动放行**，开前由用户定夺（加对照/加局数）。
- **被否决**：① 「r 点估计 0.796 贴线 ⇒ 直接按替换设计 E2」（违反预注册判据 + 改变单变量语义）；
  ② E1 不设对照臂（拿 b0 历史臂后验配对——丢训练期配对止损，且违反「不得用历史臂当对照」）；
  ③ 开 E1b（比值形）——plan 默认计数形，未开（如需另起一腿）；
  ④ 对 69 列产物的额外清理动作——新腿新目录天然干净（在跑 shard 已核全部 (version 10, width 74)，
  self/mac/a95 三节点一致；旧课历史产物只在本课目录内、不被新腿消费）。
- **落点**：课程 `nn-training/curricula/h4-aim-{c0,k10,k25}.jsonc`（头注 = 冻结契约）·
  契约测试 `nn-training/tests/biz/test_h4_aim_courses.py`（4 例）· 配置 `nn-training/rl-config.json`
  （两块 kickstart_burn）· 校准语料 `tmp/aim-calib/` · 实验档 `docs/nn/experiments.md` §74 ·
  索引 `docs/nn.progress.md` §3.5。

### §2026-10-02-goalnn-e2-e3a-design（2026-10-02，E2/E3a 开腿设计冻结：f=7.5%/15% 两档 + MDE 实测 + 段B/C + 新 seed；E1 段A输入判无效）
> 决策 `DECISIONS.md` §2026-10-02-goalnn-e2-e3a-design。归档 2026-10-11（第二轮瘦身）。

- **背景**：E1 段A收官（864001 配对 900 局/臂，判据见 `h4-aim-c0.jsonc` 头注）：pooled dE[d|hit]
  k10 −0.037（反号）/ k25 +0.029（< kill 线 0.039）⇒ **机制无效**；Q 过（0.25/4.14 ≤ 5.99）；
  it40 k25 单点 +0.114 未过单点 MDE 且同点主分破线 ⇒ 不得挑点。用户指令按顺序波次开 E2/E3a
 （E4 依赖前三波最优子集，不在首批；E3b 前置未过，不自动放行）。
- **决定（E2 · 承伤 hurt-only，叠加）**：三臂 `h4-hurt-c0`（v4 逐字）+ `h4-hurt-f75`/`h4-hurt-f150`
  （唯一差 = `- wHurt·hurtWeight`，wDmg 保留——Pearson 前置门 r_within=0.796 ≤ 0.8，
  pooled 复核 r=0.798，同结论）；同起点 h4-stop.it60、同包、新 out/traj。
  剂量锚（b0it30/35/40 pooled n=600，`tmp/aim-calib/...run/eval_log.jsonl`，脚本
  `tmp/aim-e2e3a-anchor.py`）：E[hurtW/局]=39.4767，killEV=10.810 ⇒ **wHurt=0.0205（f=7.5%）/
  0.0411（f=15%）**（税 EV 0.809/1.622，记账区；wDmg 税 EV 2.972，不淹没）。
  判据段 = **段B（seed0 865001–865300）** @ it30/35/40 × 300 局；主读数 hurtW/局配对差
  （负向好），MDE80_900=**5.84/局**、kill 线=**2.92/局**（b0it30-vs-b0it35 同 seed 200 配对
  sd=62.54，E1 同法 2.8016×sd/30）；`playerDamageTaken` 非增 + 主分 −3pp + 守卫表
  （stop/hold 非劣）；paired 止损显式 peer=`h4-hurt-c0`；`paired_rotate_seed=20261003`。
- **决定（E3a · 被包围 encl，速率形）**：三臂 `h4-encl-c0` + `h4-encl-f75`/`h4-encl-f150`
  （唯一差 = `- wEncl·enclWeightTicks/(ticks+1)`，速率形；共线名单 encl2/3pTicks、
  nearEnemy4Ticks 同腿禁上）；复测门已过（4 敌 rung b0 0.238 vs b1 0.307，+29%，t=3.31）。
  剂量锚（同源 n=600）：E[rate]=0.209396 ⇒ **wEncl=3.87（f=7.5%）/ 7.74（f=15%）**
  （税 EV 0.810/1.621；数值 > wKill 是速率口径所致，可比量是税 EV）。
  判据段 = **段C（seed0 866001–866300）**；主读数 enclRate 配对差，MDE80_900=**0.0214**、
  kill 线=**0.0107**（配对 sd=0.22923，同法）；peer=`h4-encl-c0`；`paired_rotate_seed=20261004`。
- **被否决**：① E2 替换 wDmg（门未触发 + 改单变量语义）；② 加 f=3% 档凑三剂量
  （3 臂预算 = 对照 + 两剂量，E1/Wave2 先例；且 hurtW 读数 rel-MDE ~13%，低剂量必欠功效）；
  ③ E3a 用计数形 encl2/3pTicks 定价（raw-only + 同谓词共线，§5.3）；④ 复用 h4-aim-c0
  当对照（跨实验续跑 + 漂移不对齐，§15.5）；⑤ E3b 同批开（corner 跨臂不显著，待用户定夺）；
  ⑥ 给负价腿设开火量刷量线（负价无刷量方向；退化由 stop/hold/kills 守卫捕，E1 对比备忘）。
- **落点**：课程 `nn-training/curricula/h4-hurt-{c0,f75,f150}.jsonc` +
  `h4-encl-{c0,f75,f150}.jsonc`（头注 = 冻结契约）· 契约测试
  `nn-training/tests/biz/test_h4_{hurt,encl}_courses.py`（各 4 例）· 配置
  `nn-training/rl-config.json`（四块 kickstart_burn，显式 peer；本机未入库文件，控制台开课时读它）·
  锚脚本 `tmp/aim-e2e3a-anchor.py` + 段A证据 `tmp/e1-frozen/` · 实验档 `docs/nn/experiments.md` §74 ·
  索引 `docs/nn.progress.md` §3.5。

**指针**：全文 `docs/nn/experiments.md` §74 · 计划 `plan/aim-dodge-levers.plan.md` §5.2–§5.5 ·
实现 `nn-training/curricula/h4-{hurt,encl}-*.jsonc` · 回归 `nn-training/tests/biz/test_h4_{hurt,encl}_courses.py`。
落账门禁：新契约 8/8（+aim 4 例同跑 12/12）· kickstart 23/23（除 1 例控制台开关耦合，见下）·
`bun run check`（进行中，`tmp/logs/check-e2e3a.log`）。
注：`test_guard_also_halts_the_cloud_on_the_same_course` 在控制台「触发门禁：提示」档下红——
平台文件 `tmp/gate-halt.json`（`by: console`，mode=notify）活状态所致；干净 worktree 无此文件即绿、
复制该文件即红（同 HEAD 对照），与本次课程文件无关；开关拨回「停机」即复绿，不改代码。


**家族 E — psh 腿（空间头）**

### §2026-10-06-psh-leg-a-verdict（2026-10-06，腿 A 终判：挂起 → "看见了但没转化"，K→5 立项 + 腿 B 可启动）
> 决策 `DECISIONS.md` §2026-10-06-psh-leg-a-verdict。归档 2026-10-11（第二轮瘦身）。

- **背景**：plan `plan/policy-spatial-head.plan.md` §5 口径，A-it150 对 A0-it150（`x21-psh-a.it150.20261006-093718.json` /
  `x21-psh-a0.it150.20261006-053532.json`），N=1600（800 @415000 + 800 @417000，同命令先后跑，配对 800/800 全中，
  dropped=0）。A 日常终点 32%/11.26（平台期后尾盘上翘）；it100 哨兵 28.5%/10.105（带上沿，未过峰，只读）。
- **决定（§5.4/§5.5 落判）**：杀敌配对差 D=**+0.23** 95%CI **[-0.26,+0.71]**（含 0，非直关）；通关 D=**+2.56pp**
  CI [-0.64,+5.77]（安全门过）；方向诊断 acc D=**+0.012** CI **[+0.0095,+0.0152]**（两段一致改善）⇒ **挂起**，
  二级归因第一支"看见了但没转化" ⇒ **立项 K→5，并且腿 B 也可以启动**（标注"感知有效、转化不足"，与 K→5 并行；
  腿 B 主判同时报杀敌和方向诊断，预注册可能同样读挂起，不算失败）。Edhit/enclR 不在终判行 schema 内，归因只凭 acc。
- **否决与备选**："A≤A0 即判 9 维没用"（否决：对照对新输入偏保守，且 acc 方向显著为正）；"80 轮提前判"
  （否决：慢轴假阴性，按计划跑满 150）。A0 侧杀敌段差 1.13 > MDE@800 0.98 ⇒ 记异质警告一条，不改合成规则。
- **后果**：腿 B/B0 开工门已齐（起点须从腿 A 终点现转，占位件重转；课程 `x21-psh-b/b0.jsonc` 已立，paired_rotate_seed=20261012）；
  K→5 另立案（预算只够一个时先做 K→5；并行且改节奏 ⇒ 腿 B 结果降级探索性）。
- **落点**：`nn-training/curricula/x21-psh-{b,b0}.jsonc`（新立）· 终判局 → `tmp/x21-psh-{a,a0}-verdict/seg{415000,417000}.jsonl` ·
  读数 → `plan/policy-spatial-head.plan.md` §7（it100 哨兵 + 腿 A verdict 行）。

### §2026-10-06-psh-leg-b-start（2026-10-06，腿 B/B0 开课：起点机制与 B0 直接复制的不对称）
> 决策 `DECISIONS.md` §2026-10-06-psh-leg-b-start。归档 2026-10-11（第二轮瘦身）。

- **背景**：腿 A 终判挂起→"看见了但没转化"，满足 §5.5"挂起 + 方向改善 ⇒ 腿 B 可启动"。课程
  `x21-psh-b/b0.jsonc`（paired_rotate_seed=20261012 全新流，已立）经控制台同源 API `openCourse` 开课，
  kickstart 缰绳开（0.1），干烧熔断参照物 = 同 V 对端臂。
- **决定（起点机制）**：B = `init_spatial_leg.py --from 腿A-it150 --policy-extra --spatial-tower
  --seed 20261012` 转出（85345 参数，warmstart_missing=头2+塔4键；旧占位件已覆盖）。
  B0 = 腿 A 终点**直接复制**（plan 字面指令；sha256 逐字节相同见证，v4→v4 严格可载，70279 参数）。
- **否决与备选**："B0 也走脚本转出使双头同冷"（否决：脚本对同形头是装载非重初始化，达不到目的；
  真要双冷须改冻结的 S0 机制 = 偏离计划字面指令。代价：B0 头保持腿 A 训态，比 §5.6 原定价更偏保守——
  verdict-safe：B>B0 结论更强，B≤B0 走既定两岔，不许定罪；课程头注 + 本条见证）。
- **后果**：S0-e 训练侧冒烟在开训 20 步后查（塔 ‖ΔW‖>0 + param_group，进 `nn-python-gate.sh`）；
  K→5 未立案前 B 先跑，若 K→5 后改节奏 ⇒ 本腿结果降级探索性（已预注册）。
- **落点**：起点 → `nn-training/weights/spatial-leg{B,B0}/spatial-leg{B,B0}.it0.json` ·
  账本 → `tmp/x21-psh-{b,b0}/training_log.jsonl`。
- **ID 勘误（2026-10-07）**：原为 `2026-10-06-psh-legB-start` ⇒ 改小写（大写 `B` 被 `check-decisions.ts` 的解析
  正则截断，与兄弟条目撞成同一个键 `2026-10-06-psh-leg`）；正文一字未动，课程头注的引用同步改了。

### §2026-10-06-psh-leg-b-burn-abort（2026-10-06，B 在 it16 被配对熔断误杀：冷爬坡判成烧干，切 baseline 重开）
> 决策 `DECISIONS.md` §2026-10-06-psh-leg-b-burn-abort。归档 2026-10-11（第二轮瘦身）。

- **背景**：B 按计划冷启动（it0/it5/it10/it15 胜率全 0），`kickstart_burn` 缺省 auto → 唯一同 V 对端 B0（31%）
  ⇒ paired 模式"同 it 配对差连 3 点 < −5pp"在 it16 触发 ABORT（delta −31pp），`run_complete` 记"正常收官
  （it16/150）"并停云机。A 全程零 burn 记录（守卫实际未判过 A）⇒ B 的遭遇是**误报**，不是烧干。
- **决定**：B/B0 课程文件加 `kickstart_burn: {mode: "baseline"}`（B：floor=own-it0−5pp，对零起点 ≡ 永不触发，
  可证明；B0：只防真塌〈连 3 点 < 30.2%〉，且防"后期 B 反超杀死对照组"。对照臂永不自杀，x20-clutch-null 前例）。
  **删块 ≠ 关**：块缺席回落 auto/paired，it20 必再杀一次——"删熔断续跑"不可行，baseline 留着就是关闭态。
  `paired_kill` 本就 opt-in 缺席（已关）；`ent_break` 0.25 / kl 缺省等过程守卫保留（冷腿熵最高，误伤不了；A 全程带着跑完）。
  改的是停腿判据（块不进 corpus fp），不改数据/更新 ⇒ 不算新实验。
- **后果**：B 经控制台 `openCourse` 幂等重开（权重/it16 不断点保留，回执确认"已显式关掉配对参照"），等云机
  上线拉取；B0 未停（it18 在跑，baseline 块已被热加载 it19 生效）。重开后 kk 初值回执 0.1（缰绳衰减态是否续接
  待首轮确认，影响 ≤4 轮可忽略）。"改大 iters"提示不适用（iters 本已 150，停因是守卫不是预算）。
- **落点**：课程 `x21-psh-{b,b0}.jsonc`（kickstart_burn 块）· 中断现场 → `tmp/x21-psh-b/training_log.jsonl`
 （it16 kickstart_burn/gate_verdict/run_complete 三连行）。
- **续跑补记（2026-10-06 10:54 第二次误杀后修正）**：光 `openCourse` 不够，课程级停开也不够——it17
  verdict 仍是 paired（回执与运行判据背离）。根因：`hot_reload.py` 的 `*` = 只记账不写回，burn 块快照活在
  trainer 常驻进程里（"停止→启动后生效"指 trainer 重启，不是课程停开）。修法：`stop trainingLoop`
  （注意：停的是**共享** trainer，B0 亦顿）→ `start trainingLoop`（新 PID）→ `openCourse B`；
  B/B0 的 loop 均带新快照重生（B it18 / B0 it23 已确认，权重不断点）。B0 的 it19"热加载生效"同样只是记账，
  同批次真生效。验收标准：it20 评估（B 必仍≈0% vs B0≈30%）——paired 会杀、baseline 不杀，出结果即见分晓。
- **续跑补记 2（2026-10-06 11:20 B0 在 it31 被 baseline 误杀）**：floor=35.24−5=30.24，it20/25/30
 （30.0/28.5/29.75）连低三点触发。但基线 it0 只有 105 局（dropped 95），SE≈4.7pp ⇒ margin 5pp≈1σ 口径，
  天生误杀；且 B0 杀敌 primary 稳在 10.6+ 从未退（塌的是胜率噪声，win-only 守卫看不见 primary）。
  修法：B0 `margin_pp` 5→10（floor 25.2%，真塌照抓；改停腿口径不改训练）+ 走完整重启循环
  （停课 B0 → 重启共享 trainer → 重开 B0；B 不动，随 trainer 重启自动续跑）。两腿 it28/it32 已确认存活。
  B 侧验收同步完成：it20/it25 零胜率**未触发** ⇒ baseline 快照生效实锤。

### §2026-10-06-psh-leg-b-verdict（2026-10-06，腿 B 终判：关闭；梯度到达，真·持平；不切换）
> 决策 `DECISIONS.md` §2026-10-06-psh-leg-b-verdict。归档 2026-10-11（第二轮瘦身）。

- **背景**：plan §5 口径，B-it150 对 B0-it150（`x21-psh-b.it150.20261006-155320.json` /
  `x21-psh-b0.it150.20261006-172154.json`），N=1600（800 @415000 + 800 @417000，配对 800/800 全中，
  dropped=0）。日常终点 B 29.25%/11.48 vs B0 31.75%/11.42。
- **决定（§5.4 + §5.6 落判）**：杀敌 D=**-0.01** CI **[-0.50,+0.48]**（含 0；段内 sd≈9.98 ≈ 预注册 9.88）；
  通关 D=**-2.25pp** CI **[-5.38,+0.88]**（下限 ≤ −5pp ⇒ 破线）⇒ **关闭**（有伤害证据，不走挂起流程）。
  方向诊断 acc D=**-0.006** CI 全负，无抢救。B≤B0 两岔已走：塔 it50→it150 相对变化 28–253%
  （S0-e 早验 it8 通梯度）⇒ 非工程失败 ⇒ ②真·持平。**不许写"塔没用"**；结论 = C=8/150iter 预算下无转化。
- **否决与备选**："-5.38pp 只超线 0.38pp，四舍五入算挂起"（否决：阈值开工前定死，事后改口径即操纵判决）；
  "B 日常杀敌 11.48 > B0 11.42 即算赢"（否决：判决只认配对差，单臂均值不进门）。
- **后果**：**不切换**（Step 7 不启动）；`deploy-budget.json` 不重指向（未触发，记一句）；golden 不变
  （`freeze:check` 绿 + `freeze:l2` PASS，签名未动）；旧架构基线保持封存，禁与新架构数混用。
  后续两案均需批准、均未启动：① K→5 立案（腿 A verdict 遗留）；② 塔"加预算"探针（新 out/traj，
  按 §5.6 fork② 另立）。B/B0 权重原位保留为实验档案。
- **落点**：终判局 → `tmp/x21-psh-{b,b0}-verdict/seg{415000,417000}.jsonl` · 读数 → plan §7（verdict/ΔW/golden 行）。
- **ID 勘误（2026-10-07）**：原为 `2026-10-06-psh-legB-verdict` ⇒ 改小写（同上：大写 `B` 被撞号闸的解析正则
  截断成 `2026-10-06-psh-leg`，与 `-start` 报假撞号）；结论与判据一字未动。


**家族 F — K5 / KR10 判决与加冕赛**

### §2026-10-08-k5-verdict（2026-10-08，K5 终判：直关；稀释假说死，关节奏分支）
> 决策 `DECISIONS.md` §2026-10-08-k5-verdict。归档 2026-10-11（第二轮瘦身）。

- **背景**：`plan/k5-rhythm.plan.md`，K5-it150 对 K10-it150（同起点 B0-it290、同流 20261013、同预算 150，
  熔断全关 + 人盯盘），N=1600（800 @415000 + 800 @417000，同种子配对全中；K5 侧 `--decision-k 5`）。
  日常：K5 37.5→20.75 阴跌（it24 三次远端 PPO 连败）；K10 34.5→38.0 上扬。
- **决定**：杀敌 D=**-1.99** CI [-2.47,-1.50]（上限 < 0 ⇒ **直关**，显著变差覆盖一切）；通关 D=**-10.1pp**
  CI [-13.1,-7.1]（破安全门）；acc D=**+0.015** 全正（瞄准更好，杀敌照跌）⇒ **稀释假说死**：
  感知没问题，转化更差。关节奏分支。候选解释（未验证，另案）：半格对齐抖动 / 同超参下时域翻倍致
  value 崩（it24 连败是症状）。
- **后果**：spatial 纪元全部 trifecta 判完（腿A挂起/腿B关闭/K5直关）；K10-it150（日常 38%/12.46）
  为全纪元最强日常读数（日常峰不算数，不加冕）；感知-转化链的候选只剩探索/连招（训练侧）。
- **落点**：对局 → `tmp/k5-verdict/k{5,10}-{415000,417000}.jsonl` · 计划 §6 → `plan/k5-rhythm.plan.md`。
  执行/训练分解（同日补）：B0-it290 零训练 `--decision-k 5` 对 K10 同种子配对 1600：杀敌 +0.37 含 0、
  通关 +1.56pp 含 0 ⇒ 执行无差，伤全在训练（`tmp/k5-verdict/k5it0-*`）。
  反向实验（同日补）：K10-it150 用 K5 密度执行 800 @415000 = 37.75%/12.49，对 K10 执行 +1.09 杀显著、
  +4.37pp 方向正 ⇒ 节奏影响"学出来什么"不影响"执行行不行"（`tmp/k5-verdict/k10it150-at5-415000.jsonl`）。

### §2026-10-09-goalnn-x23cm-verdict（2026-10-09，x23 commitment 三整形臂终判：it150 全否决）
> 决策 `DECISIONS.md` §2026-10-09-goalnn-x23cm-verdict。归档 2026-10-11（第二轮瘦身）。

- **背景**：cm0 对照（11 参数原样，兼 K10 production 续跑）vs cm1 `+wFireHold 2.0` /
  cm2 `+wStop 2.0` / cm3 `−wStuck 5.0`；同起点 KR10-it150（sha `a683e5da…`）/
  paired 20261015 / K=10 / iters 0 手工停课 + 人工盯盘。终判点 it150（四臂共有最新对齐点；
  cm1 停 it151、cm2 停 it158，比较只取 ≤151；cm0/cm3 后续轮次不纳入本次判决）。
- **主读数**：it150 日常 400 局四臂同种子全配对（it0 四臂同 0.44/200 局）：
  cm0 0.280 / cm1 0.2975（+1.75pp，McNemar χ²cc 0.22，ns）/
  cm2 0.300（+2.0pp，0.32，ns）/ cm3 0.345（+6.5pp，3.68，p≈0.055）。
  稳健性 pool（it140+145+150，1200 局）：cm1 −1.75pp / cm2 −4.0pp（负向）/ cm3 +2.17pp（ns）；
  cm3 的 +6.5pp 几乎全由 2003 单关 +18pp（n=100）驱动，另三关持平或落后。
- **方向诊断**（it150 配对）：fireHeld Δ−0.27pp（反向）/ stop Δ+0.2pp（≈6 tick/局，行为学零）/
  stuck Δ−0.45pp（sd 10pp 噪声）；acc 0.935~0.938 全平，shots/dmg 全平。
  预注册两风险（cm1 spray 加重、cm2 蹲坑挨打）均未现，加分条件同样全灭——有胜率无机制，不认功。
- **备选与否决**：① 认 cm3 it150 +6.5pp——否（单关 spike + pool ns + 机制零动，三重不认）；
  ② 加权续跑——否（剂量/定义至少其一错，先换操作化或剂量探针）；③ 用 456/460 最新轮判——否
  （臂间不对齐，违反配对裁决前提；cm0/cm3 后续轮次另行结算）。
- **决定**：三整形臂全否决，归档不续跑；cm0 对照线继续 production 续跑。
- **违反后果**：把单点单关 spike 当功劳 ⇒ 在惰性项上继续烧配额；用不对齐轮次终判 ⇒
  配对前提作废，结论不可比；wStop 这类全臂 ~0 的项不换操作化直接加量 ⇒ 继续无感。
- **测试/证据**：`tmp/x23-cm{0,1,2,3}/eval_log.jsonl`（it150 同键 400 对 + it140~150 pool 1200 对，
  McNemar 连续校正）· `tmp/x23-cm*/training_log.jsonl`（it1–150 KL 0.008~0.018 /
  entropy 0.48~0.72，无熔断无坍缩）。
  —— 全文 → `docs/nn/experiments.md` §81

### §2026-10-09-goalnn-kr10-dethrones-hu150（2026-10-09，KR10-it150 正面对决掀翻 hu150，易主）
> 决策 `DECISIONS.md` §2026-10-09-goalnn-kr10-dethrones-hu150。归档 2026-10-11（第二轮瘦身）。

- **背景**：hu150 的冠军是对 q90 拿的（§79 加冕三最优，从未和 KR10-it150 交手）；
  冻结评估里 KR10 在同一 414000 段数字更高（0.3463 vs §79 的 0.3250），遂补打从没打过的正面对决。
- **主读数**（ladder-c20-lives1，414000~414399，1600 对同种子配对，全 settled、dropped 0）：
  KR10-it150（sha `a683e5da…`）0.3738 vs hu150 0.3119（§79 的 0.3250 与今日 0.3119 同球场），
  差 −6.19pp，McNemar χ²cc 13.10，p≈0.0003；kills 12.239 vs 11.215。
- **备选与否决**：① 维持 hu150 冠军——否（同种子 1600 对显著落败）；② 说 KR10 占段运气——否
  （两段 0.3463/0.4012 均在 hu150 之上）；③ 翻烧 hu150 系续跑——否（x23 起点即最强，全程未超 it0）。
- **决定**：冠军易主，**KR10-it150 为现役最优**；后续 production/终判基线改挂 KR10-it150，
  引用 hu150 为基线的结论一律重读（§79 的 q90 系内排名不受影响）。
  订正（同日）：王位 10-08 已对 B0 易主（`x22-kr10.jsonc` 尾注），本场系对 hu150 的确认战。
- **违反后果**：继续以 hu150 为基线 ⇒ 所有相对增益虚高约 3~6pp（冠军锚本身低了）。
- **测试/证据**：`tmp/hu150-vs-kr10/rows.jsonl` + `tmp/x23-best800[b]/rows.jsonl`（KR10 侧）。
  —— 全文 → `docs/nn/experiments.md` §82

### §2026-10-10-goalnn-fore-crown（2026-10-10，fore-it335 拼池加冕 + stack 确认）
> 决策 `DECISIONS.md` §2026-10-10-goalnn-fore-crown。归档 2026-10-11（第二轮瘦身）。

- **背景**：fore 七峰冻结六胜一平（414400/414600/416000 三段）；stack-it125 单块 +9.25pp。
  按 cm3 教训（单批名义显著不可信），it335 与 stack-it125 各欠一次复测拼池——补打 416200 段。
- **主读数**（拼池 1600 对，同种子配对）：fore-it335 0.4875 vs KR10 0.3531（+13.44pp，
  χ²cc 58.34），kills ~13.7–14.0；stack-it125 0.4344（+8.12pp，p≈0.000003）；
  fore-it195 0.4331（+7.06pp，p≈0.00003）。it335 两段（+13.50/+13.38pp）同向。
- **备选与否决**：① 只认单块 it335——否（cm3 前例，拼池是加冕必要条件）；② stack 与 bc
  同室操戈（对 fore-it195 +4.25pp ns）即判叠加无效——否（对 KR10 拼池显著，方向包成立；
  ns 的是增量，不是总量）；③ fore 线继续加税——否（税已 15–22%，先收冠军再议）。
- **决定**：**fore-it335 加冕现役最优**；stack-it125 确认有效（叠加成立）；后继基线改挂
  fore-it335；x24-face/move/fore 单腿 verdicts 另行结算（本条只管加冕）。
- **违反后果**：跳过拼池加冕 ⇒ 下一个 cm3-it155（单批 +5.88pp 未复现）；拿日常脉冲加冕 ⇒
  adv3-open-r2 前例（日常 35.5% → 池外 28.5%）。
- **测试/证据**：`tmp/crown-416/rows.jsonl` + `tmp/crown-4162/rows.jsonl`。
  —— 全文 → `docs/nn/experiments.md` §83


---

> **第三轮归档（2026-10-11）**：`DECISIONS.md` 第四次瘦身把**仍带成篇正文、且正文 >6 非空行**的 **19** 条决策全文按主题落到本节（上一轮：三次瘦身切 >12 的 192 条 = 本节「第二轮归档」）。家族谱系**续上一张表**：沿用旧字母 = 同一族（链上含第一~三轮成员，全文在本节内），新族从本档下一个字母续编；只归类连线，结论引原文。`DECISIONS.md` 索引行末尾指针 = `docs/nn/experiments.md` §33「决策正文归档」· 锚 `### §<id>`。

**家族谱系（续上一张表，先后为时间序）**

- **家族 A｜x20 系列：关账与后续腿**（11 条，2026-09-26～10-04）：`§2026-09-26-x20-steady-cont` → `§2026-09-26-x20-series-close` → `§2026-10-02-goalnn-x20-advanced-design` → `§2026-10-03-goalnn-x20adv-plus-design` → `§2026-10-03-goalnn-x20adv-3legs-design` → `§2026-10-03-goalnn-x20adv-plus-rebase` → `§2026-10-03-goalnn-x20adv-encl-maxtax` → `§2026-10-03-goalnn-x20adv-plus-oldparams` → `§2026-10-03-goalnn-x20legs-verdict` → `§2026-10-04-goalnn-x20adv2-design` → `§2026-10-04-goalnn-x20adv-3legs-verdict`
  - 末条决定（原文节录）：三腿成功，加冕 **acc80 / hu150（全场最优） / en225**。……
- **家族 E｜psh 腿（空间头）**（6 条，2026-10-06～10-07）：`§2026-10-06-psh-leg-a-verdict` → `§2026-10-06-psh-leg-b-start` → `§2026-10-06-psh-leg-b-burn-abort` → `§2026-10-06-psh-leg-b-verdict` → `§2026-10-06-psh-extend300` → `§2026-10-07-psh-poolouter`
  - 末条决定（原文节录）：杀敌 D=**-0.11** CI [-0.80,+0.58]（含 0）+ 通关 D=**-1.12pp** CI [-5.51,+3.26]（破线）……
- **家族 F｜K5 / KR10 判决与加冕赛**（10 条，2026-10-07～10-10）：`§2026-10-07-k5-filing` → `§2026-10-07-b0-vs-hu150` → `§2026-10-07-peak-crown` → `§2026-10-08-k5-verdict` → `§2026-10-08-kr-verdict` → `§2026-10-08-diag-verdict` → `§2026-10-08-crown-confirm` → `§2026-10-09-goalnn-x23cm-verdict` → `§2026-10-09-goalnn-kr10-dethrones-hu150` → `§2026-10-10-goalnn-fore-crown`
  - 末条决定（原文节录）：**fore-it335 加冕现役最优**；stack-it125 确认有效（叠加成立）；后继基线改挂……
- **家族 G｜h5 / God-BC 归因序列**（4 条，2026-09-28）：`§2026-09-28-goalnn-bc-retrial` → `§2026-09-28-goalnn-god-no-wait-3` → `§2026-09-28-goalnn-fusion-last-4` → `§2026-09-28-goalnn-god-out-7`
  - 末条决定（原文节录）：往后一切教师位置只认人类（Opening-BC 切片、人类 DAgger、C 重开的对局理解）。……
- **家族 H｜c20 靶子与 35 关留存**（2 条，2026-09-28）：`§2026-09-28-goalnn-c20-target-6` → `§2026-09-28-goalnn-retention-ppo-5`
  - 末条决定（原文节录）：留存三件套（行为地板熔断＋小 kk 链＋信用回流），全现成零件，开训前 pin……

**家族 A — x20 系列：关账与后续腿（续）**

### §2026-10-03-goalnn-x20adv-plus-rebase（2026-10-03，plus 换基 it415：锚重算，w 全跟进）
> 决策 `DECISIONS.md` §2026-10-03-goalnn-x20adv-plus-rebase。归档 2026-10-11（第三轮归档）。

- **背景**：it415 日常新高经 414000 段 800 局兑现（28.25%/10.465 vs a355 24.25%/9.666）；
  用户指定 plus 起点换 it415。新基线（it415 同 160 对）：acc 0.5711（gap 0.2194）·
  Edhit 3.7384（gap 0.6611）· hurtR 0.06489 · enclR 0.29256 · cornerR 0.10063 ·
  kills 11.181 ⇒ killEV=33.544。
- **决定**：同算法重算 ⇒ **wAcc=15.3 / wDist=0.738 HOLD / wHurt=77.5 / wEncl=8.60 /
  wCorner=25.0**（税 EV 15%/7.5%/7.5%；起点净 +1.44/局）；bc 指 it415 文件；
  终判对照换 it415（28.25%/10.465）。旧参数复核结论（wShot 0.06 唯一动作）不变。
- **落点**：课程头注已同步；实验档 §76 已同步。

### §2026-10-03-goalnn-x20adv-encl-maxtax（2026-10-03，encl 腿顶格 25 + 胜率熔断）
> 决策 `DECISIONS.md` §2026-10-03-goalnn-x20adv-encl-maxtax。归档 2026-10-11（第三轮归档）。

- **背景**：人类语料检验显示 encl 加压轴只出 1/6 的力（绝对 EV 太小，梯度无感）；
  用户拍板顶格干（“躲着慢慢杀，总比赶着送死好”）。
- **决定**：`x20-adv-encl` wEncl 13.0 → **25.0**（f≈19%，税 EV 6.39/局，踩 20% 上限线；
  人类−q90 税差 ≈ 4.8/局）。配套硬熔断：日常胜率相对 q90 基线连续 2 点 < −3pp 即
  人工停腿（E3a 曾打出 −7.8pp，本腿税更重只紧不松；控制台人工执行）。
- **落点**：课程头注已同步（validate 零错误）。

**指针**：全文 `docs/nn/experiments.md` §76。

### §2026-10-03-goalnn-x20adv-plus-oldparams（2026-10-03，plus 旧参数复核：按 tick 率剥离 horizon，只动 wShot）
> 决策 `DECISIONS.md` §2026-10-03-goalnn-x20adv-plus-oldparams。归档 2026-10-11（第三轮归档）。

- **背景**：用户要求旧参数差距大的一起调。按千 tick 率重算（a355 同 160 对）：
  kills 3.52 vs 3.92（NN 反快 11%）· shots 12.38 vs 16.84（NN 多开 36%）·
  hits 9.75 vs 9.53（逐字相等）· dmg 22.5 vs 100.5（4.5×，真 gap）·
  pickups 1.41 vs 1.28（持平）⇒ **杀敌/拾取/命中 gap 全是“活得短”，只有承伤率和开火浪费是真信号**。
- **决定**：只动 **wShot 0.05→0.06**（NN 火多中少，加罚“少而准”，EV 动 0.44/局）；
  其余 6 个全留（wKill numeraire；wHit 加量只买量；wDmg×2 有 −2.8pp 实付代价且 hurt-70
  已覆盖；wPickup 已占三成；wExplore/wApproach 无信号）。明确拒绝：dmgFirst600
  （h5a 死）、max120/damageWhileLow（damage-form 死）、threatTicks（Wave 2 死）、
  首杀奖（方向反）、停/静止（H 死）。
- **落点**：`nn-training/curricula/x20-advanced-plus.jsonc`（头注旧参数复核节）。

### §2026-10-03-goalnn-x20legs-verdict（2026-10-03，三停腿收官：主腿/plus 成功加冕，h2 诊断成功归档）
> 决策 `DECISIONS.md` §2026-10-03-goalnn-x20legs-verdict。归档 2026-10-11（第三轮归档）。

- **背景**：三腿停腿（主腿 it592 / plus it167 / h2 it330）。414000 段 800 局终筛：
  主腿 it570/580 + plus it90/95/135/140 + h2 h285/h300（同 seed 可比；既有数复用 it500/p100/a355）。
- **决定（终判）**：① x20-advanced **成功**，加冕 **a580**（28.75%/10.723；亚军 it500）：
  it175（13.50%/7.619）→ 过关翻倍、杀敌 +41%；Edhit 走完 ~50%、encl/corner −37%/−30~45%、
  acc/hurtR 平；停腿时仍在高原爬升，无 plateau 证据。② x20-advanced-plus **成功**，
  加冕 **q90**（29.25%/10.887；q95 28.25%/10.569）：相对高起点 it415 只 +1pp/+0.42，
  相对 it175 翻倍/+43%；hurt 税停在 it167 未成熟（h2 形态：200 轮后才低头）。
  ③ x20-advanced-h2 **诊断成功、终点落后**，归档不加冕：hurtR 0.086→0.061（−29%）
  证明加压有效（plus 的 77.5 即据此定）；终点最优 h285（25.00%/9.963）低于两加冕线。
- **落点**：三课程文件尾 verdict（状态同步收官）· 实验档 `docs/nn/experiments.md` §78 ·
  索引 `docs/nn.progress.md` §3.5。

**指针**：全文 `docs/nn/experiments.md` §78 · 证据 `tmp/x20adv-414k-{best2,best3,best4,final,h2fin}.jsonl(.run/)`。

### §2026-10-04-goalnn-x20adv-3legs-verdict（2026-10-04，三加压腿收官：峰全超 q90，250 轮过长，首达线设计失误）
> 决策 `DECISIONS.md` §2026-10-04-goalnn-x20adv-3legs-verdict。归档 2026-10-11（第三轮归档）。

- **背景**：三腿 it250 跑满（PPO 健康，无 halt）。414000 段 800 局终判（同 seed vs q90
  29.25%/10.887）：acc80 30.38/11.104、hu150 32.50/11.370、en225 30.88/11.248；
  末段 acc250 20.87/9.373、hu250 25.50/10.592、en250 23.50/10.021（全 decay）。
- **决定（终判）**：三腿成功，加冕 **acc80 / hu150（全场最优） / en225**。
  收敛速度排名：acc 最快（it80见顶）> hurt 最高（it150）> encl 最慢（it225）。
  250 轮过长——峰全在 it80–225，尾巴 25–100 轮白烧（acc250 甚至崩盘 −8pp）。
- **yardstick 自罚**：三条首达线（acc≥0.69 / hurtR≤0.034 / enclR≤0.194）414000 上一条没到——
  线按 414000 gap 对半定得过高，且日常读数天然比 414000 高（acc +0.04），属设计失误；
  记档，不重判（机制方向全对：acc 0.648、hurtR −11%、enclR −12%）。
- **落点**：三课程文件尾 verdict · 实验档 `docs/nn/experiments.md` §79。

**指针**：全文 `docs/nn/experiments.md` §79 · 证据 `tmp/adv3-414k-{acc,acc250,hurt,encl}.jsonl(.run/)`。


**家族 E — psh 腿（空间头）（续）**

### §2026-10-06-psh-extend300（2026-10-06，两臂续跑到 it300：斜率归零，"半山腰"假设被证伪）
> 决策 `DECISIONS.md` §2026-10-06-psh-extend300。归档 2026-10-11（第三轮归档）。

- **背景**：it150 verdict 关闭后，"150 轮不够"的质疑成立验证条件（B it100→150 还在陡峭爬升）。
  两臂同续 150 轮（新 out/traj 未开，属同一账本自然延伸；配对 verdict 未重跑，日常 400 局×30 点为准）。
- **读数**：B it150–300 横盘 ~27%/10.5（峰值仍是 it150 的 11.49，之后 30 个点再未超越；it160/220/235 三探
  9.2–9.7 均收回，无塌）；B0 同期 ~32%/11.2，高位横盘伴上探（it205/255/290 三破 12.0 杀）。
  B0 日常重心全程压 B 约 0.6 杀——it150 配对差 −0.01 是运气好（CI ±0.5 内），真实差距可能更偏向 B0。
  零杀率两臂全程 <2%，无塌；守卫零触发。
- **决定**：延伸段证伪"欠训练" fork（+150 轮零斜率）⇒ **关闭 verdict 维持，不再加预算**；it300 配对终判
  不跑（30 个日常点一致，翻盘概率≈0，省配额）。塔分支结案：C=8 在 150–300 轮预算下无转化。
- **后果**：K→5 成为唯一遗留出口（腿 A "看见了但没转化"的既定分支）；B/B0 权重留档至 it300。

### §2026-10-07-psh-poolouter（2026-10-07，池外 800 局确认 + 两课结课报告回写课程文件）
> 决策 `DECISIONS.md` §2026-10-07-psh-poolouter。归档 2026-10-11（第三轮归档）。

- **背景**：it150 verdict 关闭后，排除"段运气"最后一个借口：全新段 @419000（全仓零占用预查；
  418000 被 x20-rebirth 诊断用过，弃选），B-it300 对 B0-it300，配对 800/800 全中，dropped=0。
- **决定**：杀敌 D=**-0.11** CI [-0.80,+0.58]（含 0）+ 通关 D=**-1.12pp** CI [-5.51,+3.26]（破线）
  + acc≈0 ⇒ 与 it150 终判**同形关闭**（单段 MDE@800：0.98/6.4pp，口径一致）。关闭 verdict 维持，
  不切换，不加预算（延伸段已证伪欠训练）。
- **后果**：结课报告已回写 `x21-psh-b/b0.jsonc` 头注（JSON 复验通过）；两课训练账本止于 it300；
  spatial 纪元实验侧结案（S0/S1/腿A/腿B/verdict/池外确认全齐）；唯一遗留出口 K→5 待批。
- **落点**：池外局 → `tmp/x21-psh-poolouter/{b,b0}-it300.jsonl`。


**家族 F — K5 / KR10 判决与加冕赛（续）**

### §2026-10-07-k5-filing（2026-10-07，K→5 立案：起点 B0-it290 + K5/K10 同流配对；只写计划）
> 决策 `DECISIONS.md` §2026-10-07-k5-filing。归档 2026-10-11（第三轮归档）。

- **背景**：腿 A"看见了但没转化" + 腿 B 关闭 ⇒ 稀释假说是唯一遗留解释（spatial §5.7）。用户指令三条：
  ① 起点用最佳权重（B0-it290），不墨守"A-it150 注册端点"陈规；② K5/K10 同种子起跑；③ 顺带验证 B0 续跑平不平。
- **决定**：立 `plan/k5-rhythm.plan.md`（待批准）：两臂同起点（B0-it290 sha 见证）/同预算 150/同新流 20261013/
  同守卫（baseline+margin10），唯一差别 = K；判决沿用 §5 表；K 机制 audit（旋钮位置/半格对齐/obs 语义）
  先行，**只写计划，不改代码不开课**。峰值起点偏差由配对对照对称抵消；K10 臂兼任 B0 续跑验证。
- **否决与备选**："起点用 A-it150（注册端点纪律）"（否决：用户拍板用最佳权重测，且 B0 线 K10 到顶正是要
  验证的对象，从 B0-it290 起跑才能回答"续跑平不平"；纪律让位给实验问题本身）。
- **落点**：计划 → `plan/k5-rhythm.plan.md`。

### §2026-10-07-b0-vs-hu150（2026-10-07，B0-it290 配对挑战 hu150：双显著胜，加冕全场最强权重）
> 决策 `DECISIONS.md` §2026-10-07-b0-vs-hu150。归档 2026-10-11（第三轮归档）。

- **背景**："B0 峰值优于 hu150 ⇒ A/B0 腿略强"的质疑，同题验证：hu150（`x20-adv-hurt.it150`）补跑
  @415000+417000（N=1600），与 B0-it290 同种子配对（`tmp/peak-crown/hu150-*.jsonl`）。
- **决定**：B0−hu150 杀敌 D=**+0.63** CI [+0.13,+1.12]、通关 D=**+3.75pp** CI [+0.48,+7.02]——**双显著**。
  加冕 B0-it290 为全场最强权重（终判段口径；hu150 同段实测 31.25%/11.09，低于其账本口径 32.50%/11.370，
  属段难度差，正常）。
- **否决与备选**："⇒ 腿架构更强"（否决：混杂三重——峰值自选 + B0 约双倍预算 + 架构差；架构 verdict 维持
  A≃A0、B<B0。"最强权重"是权重排名，不是架构判决）。
- **落点**：对局 → `tmp/peak-crown/hu150-{415000,417000}.jsonl`。

### §2026-10-07-peak-crown（2026-10-07，四臂峰值同题排名：B0-it290 加冕，不改任何 verdict）
> 决策 `DECISIONS.md` §2026-10-07-peak-crown。归档 2026-10-11（第三轮归档）。

- **背景**：各臂杀敌峰（A-it150 / A0-it20 / B-it120 / B0-it290）同跑 @415000+417000（N=1600/臂，
  同种子天然全配对）：B0 **35.00%/11.721** > A0 32.56%/11.294 ≈ A 32.25%/11.231 > B 27.56%/11.159。
  配对杀敌差：B0−A = **+0.49** CI [+0.01,+0.97]（显著）；B0−B = +0.56 显著；B0−A0 = +0.43 含 0；
  A−A0、A−B 均为平（|D|<0.14）。
- **决定**：加冕 B0-it290（`x21-psh-b0.it290.20261007-004553.json`）为全纪元最强权重。
  三条如实声明：① 峰值自选 ⇒ 选择偏差（真优势小于测得值）；② B0 累计 ~290 轮 ≈ A 的两倍预算，
  "最强权重" ≠ "最优架构"（同预算架构 verdict 维持：A≃A0，B<B0）；③ 只改名分，不改任何 verdict。
- **落点**：同题局 → `tmp/peak-crown/{A,A0,B,B0}-{415000,417000}.jsonl`。

### §2026-10-08-kr-verdict（2026-10-08，K-retune 终判：直关且死得更透；K5 训练侧永久关闭）
> 决策 `DECISIONS.md` §2026-10-08-kr-verdict。归档 2026-10-11（第三轮归档）。

- **背景**：x22-kr5（K5 + target×2/gamma .999/lam .975）对 x22-kr10（K10 老配方半量），同起点
  K10-it150、同流 20261014、同预算 150，N=1600（800 @415000 + 800 @417000，同种子配对全中；
  KR5 侧 `--decision-k 5`）。日常：KR5 37.5→15.75 阴跌穿底；KR10 34.5→42.25 上扬。
- **决定**：杀敌 D=**-3.87** CI [-4.34,-3.40]（上限 < 0 ⇒ **直关**，比旧 K5 腿的 -1.99 死得更透）；
  通关 D=**-20.75pp**（破安全门）；acc D=**+0.029** 全正（瞄准又好了，第三次"看得见打不着"）。
  retune（配额/gamma/lam）救不回 ⇒ 死因不在这三处，剩 ent/结构二选一；**K5 训练侧永久关闭**，
  不再立 rhythm 案（要动节奏，先交新机制假说）。
- **加冕赛附带**：KR10-it150 对 B0-it290 同段配对 1600：杀敌 +0.46 含 0、通关 +2.75pp 含 0 ⇒
  方向对、不显著，**王位不动**（B0-it290 留 crown；KR10 日常 42.25% 系峰值 flavor）。
- **落点**：对局 → `tmp/kr-verdict/kr{5,10}-{415000,417000}.jsonl`。

### §2026-10-08-diag-verdict（2026-10-08，诊断重仿结论：K5 执行赢在"不被包+侧面磨"）
> 决策 `DECISIONS.md` §2026-10-08-diag-verdict。归档 2026-10-11（第三轮归档）。

- **背景**：`plan/diag-lane-instrument.plan.md`，K10-it150 @K5 vs @K10，800 @415000 同种子重仿
  （新驱动 `tools/sim/diag-resim.ts`，`--skip` 16 分片并核；K10 重仿与终判行 800/800 逐字对账通过；
  中途抓到命数口径 bug〈误读顶层 lives=3 命神仙局〉，按 eval 同式 course.player.lives=1 修复）。
- **决定**：被包围 −2.0pp ✅、火线 −1.6pp ✅、背刺占比 −3.2pp ✅、侧击 +3.7pp ✅、远距 −0.05 含 0、
  danger/near4 持平、自洽锚杀敌 +1.09 ✅。画像：细执行不靠刺杀/射程，靠"少被包 + 侧面磨 +
  活得久"（与局长+269/承伤持平/拾取更多互锁）。⚠ threat≡lane 逐字相等，疑同探针双写，待 audit。
- **落点**：重仿局 → `tmp/diag-probe/k10at{5,10}[.jsonl|-s*.jsonl]` · 读数 → plan §4。

### §2026-10-08-crown-confirm（2026-10-08，N=3200 加冕赛：KR10-it150 双显著胜 B0-it290，王位易主）
> 决策 `DECISIONS.md` §2026-10-08-crown-confirm。归档 2026-10-11（第三轮归档）。

- **背景**：N=1600（+0.46 含 0）不够判，加 1600 新种子（415200/417200 段；417200 系 plan 预留扩 N 段；
  415200/417200 全仓预查空，tmp/ 对局明细未扫）凑 N=3200，四段分层等权合成。
- **决定**：杀敌 D=**+0.48** CI [+0.14,+0.82]、通关 D=**+2.53pp** CI [+0.20,+4.87]——**双显著**，
  四段方向一致（+0.36/+0.54/+0.45/+0.56）。**王位易主**：KR10-it150
  （`x22-kr10.it150.20261008-140718.json`）为全场最强权重；且它是注册端点（非峰值自选），
  含金量高于 B0-it290。
- **落点**：新局 → `tmp/crown-confirm/kr10|b0-{415200,417200}.jsonl`（旧局见 peak-crown/kr-verdict）。


**家族 G — h5 / God-BC 归因序列（续）**

### §2026-09-28-goalnn-bc-retrial（2026-09-28，h5 四腿全阴后的 BC 翻案重测）
> 决策 `DECISIONS.md` §2026-09-28-goalnn-bc-retrial。归档 2026-10-11（第三轮归档）。

- **背景**：§32 死刑（held-out mean 0.00/按住上零开火）执行于毒标签下（0=keep 时训的）；
  B 案后同字节标签变对，h5 四腿全阴，BC 重测是最便宜的未执行项。
- **备选与否决**：沿用§32死刑直接转 DAgger —— 否，死刑依据（毒标签）已失效，跳过翻案等于用错判指导下一腿；
  重采人类语料 —— 否，61 shards/38564 在库且字节有效（stop 27.4%，fire 正例 28.6%），无需重采。
- **决定**：同语料原样重训 BC-ref2（镜像§32：kaggle cuda/60 epochs/val-split/从随机起，唯一变量＝语义修正）；
  held-out 重定义 255 对（c20-lives1，排除 61 demo 对，名单先 pin，原名单随 tmp 丢失不考古）；
  门沿用§32字面（对照同场重跑：low%≤70% 且 mean≥对照+2.0）；陷阱 P2-4/kk 小开/val 安慰剂预注册；
  成功填 x20-human-anchor 占位并另议开腿，失败§32死刑维持转 DAgger；启动由用户，agent 不启动训练。
- **违反后果**：跳过翻案转 DAgger ⇒ 若 BC 本可立锚，搜索预算全浪费在已解决的问题上；
  换数据/改门开训 ⇒ 翻案不可比，结论作废。
- 全文 → `docs/nn/experiments.md` §45。

### §2026-09-28-goalnn-god-no-wait-3（2026-09-28，God 教不了等＋God-BC 等数据污染）
> 决策 `DECISIONS.md` §2026-09-28-goalnn-god-no-wait-3。归档 2026-10-11（第三轮归档）。

- **背景**：翻案死于吸引子后排 DAgger 专家；用户判定 God 的停全是目标冲突振荡（追敌 vs
  回防互拽），从不停（物理正确≠意图正确：null→0 字节对，dither-as-stop 教学毒）。
- **备选与否决**：God 当 DAgger/BC 专家教等 —— 否，教的是 rush＋把犹豫学成策略；
  “量一下停率再定” —— 否，停率数字分不清动机，省这趟 resim。
- **决定**：等的老师只认人类；God 数据禁用于一切教等用途（教打另议）；人类 DAgger 先估
  工具＋sessions 成本再立项；§32⑤ 的 God-bulk fallback 加同注。
- **违反后果**：用 God 数据教等 ⇒ 学出“冲突就冻住”，且 held-out 上停率涨得像学会了停、
  意图全错——最难查的一种 regression。
- 全文 → `docs/nn/experiments.md` §48。

### §2026-09-28-goalnn-fusion-last-4（2026-09-28，融合只能是终端步：PPO 洗等）
> 决策 `DECISIONS.md` §2026-09-28-goalnn-fusion-last-4。归档 2026-10-11（第三轮归档）。

- **背景**：h3-dosage 融合提议；用户裁定 h3 上训出等也无价值——后续 rung 的 PPO
 （v4，H1–H5 实测停率恒 0）必洗掉，等是负收益行为。
- **备选与否决**：h3/c05 中段融合（dosage 彩票）—— 否，transient 无部署价值，
  连诊断价值都约等于零（共存性结论搬到 c20 要重做）；先改 rung 配方留住停 —— 否
  （h5a/h5b 已证价格侧买不到等，配方重开是另一个大项，不为融合前置）。
- **决定**：顺序倒置——先爬梯（PPO 只打）→ c20 终端融合（CE-dose 彩票先、
  DAgger-at-c20 重器后，门即 c20 真门）→ 直接部署，其间不再 PPO；
  DAgger 不同步在低 rung 做。
- **违反后果**：中段融合 ⇒ 训出即被洗（或从未训出），烧 GPU 且读数不可比。
- 全文 → `docs/nn/experiments.md` §49。

### §2026-09-28-goalnn-god-out-7（2026-09-28，God 全退训练管线：同 seed 11.5%）
> 决策 `DECISIONS.md` §2026-09-28-goalnn-god-out-7。归档 2026-10-11（第三轮归档）。

- **背景**：God 1 命打人类全过的 61 个 seed，`pass 11.5%（7/61）/kills 3.79` vs 人类
  100%/20（同 harness，`tmp/_god-demo61.json`）；单对单 dodge 行，一被包夹完蛋。
  与 NN 同档，非“弱一点的老师”。
- **备选与否决**：God-BC / God-bulk（§32⑤）/ God-expert（DAgger）/ God 混教（§54⑤）——
  全部否，God 只留诊断/调试（全可观测＋弱基线），禁入一切教师位置；
  “God 至少打架可教” —— 否，1 命 3.79 杀 vs 人类 20 杀无可教性。
- **决定**：往后一切教师位置只认人类（Opening-BC 切片、人类 DAgger、C 重开的对局理解）。
- **违反后果**：用 God 数据/标注训练 ⇒ 学到莽＋冻住，上限锁死在 11.5% 那档。
- 全文 → `docs/nn/experiments.md` §48（追补段）。


**家族 H — c20 靶子与 35 关留存（续）**

### §2026-09-28-goalnn-c20-target-6（2026-09-28，c20 靶子错了：等≠桥，1命≠产品）
> 决策 `DECISIONS.md` §2026-09-28-goalnn-c20-target-6。归档 2026-10-11（第三轮归档）。

- **背景**：“停学不会⇒c20 死路”；但停≠桥（不钻堆可用走位满足，从未直接练过开局别送），
  人类水平是雾（414000 上无人类 low%，God 在崩盘切片上 low 46.9%＝环境方差），
  产品 `ladder-c20` 3 命而 verdict 全跑 1 命探针（2 命 NN 已 low 1.6%）。
- **备选与否决**：c20 死路停训 —— 否，靶子错了不是路断了（开局生存＋残局转化未定向打过）；
  改命数 —— 否（任务侧不可动；这里只是确认产品口径，不是改口径）。
- **决定**：靶子重定为开局生存（动，不用等）＋残局转化；下一步按便宜排序
  （确认产品命数→人类真 low%→开局专项辅助目标），等只是候选药之一。
- **违反后果**：把 1 命探针门当产品门 ⇒ 在比产品难两档的基准上判死刑，错杀整条路线。
- 全文 → `docs/nn/experiments.md` §53。

### §2026-09-28-goalnn-retention-ppo-5（2026-09-28，35关继续PPO：留存三件套）
> 决策 `DECISIONS.md` §2026-09-28-goalnn-retention-ppo-5。归档 2026-10-11（第三轮归档）。

- **背景**：c20 终端融合后 35关仍须 PPO（§49 保质期到部署为止）；“已有等会被洗”
  是外推（H 系列只证了学不会），v4 下等→赢链为正，硬 rung 上可能被留住。
- **备选与否决**：冻住 fused 权重 —— 否（35关要学新东西，冻住＝弃赛）；
  裸 PPO 续训 —— 否（弱 rung 中性漂移真会磨，且是静默腐烂）；
  先改 rung 配方 —— 否（h5a/h5b 已证价格侧无用，不为留存前置）。
- **决定**：留存三件套（行为地板熔断＋小 kk 链＋信用回流），全现成零件，开训前 pin
  进课程文件；Router 分簇在后（plan §8 B4）。
- **违反后果**：无地板续训 ⇒ 等被磨掉时无声无息，事后只能复盘不能止损。
- 全文 → `docs/nn/experiments.md` §52。

## 附：本文件旧编号对照（拆分前 `docs/nn.progress.md` 的 § 号）

旧 §32→§1 · 旧 §34→§2 · 旧 §35→§3 · 旧 §46→§4 · 旧 §47→§5 · 旧 §50→§6 · 旧 §51→§7 · 旧 §52→§8 · 旧 §54→§9 · 旧 §55→§10 · 旧 §56→§11 · 旧 §68→§12 · 旧 §99→§13 · 旧 §100→§14 · 旧 §101→§15 · 旧 §107→§16 · 旧 §108→§17 · 旧 §109→§18 · 旧 §110→§19 · 旧 §111→§20 · 旧 §112→§21 · 旧 §113→§22 · 旧 §114→§23 · 旧 §115→§24 · 旧 §116→§25 · 旧 §117→§26 · 旧 §123→§27 · 旧 §116→§28 · 旧 §117→§29 · 旧 §118→§30 · 旧 §119→§31 · 旧 §120→§32

### §148 追查（同日 21:0x）：基地受威胁时玩家在哪 —— **在另一半地图，且多数不回来**

**方法**：把 64 局（it740 权重，`export-eval-game --replay` 录 → `tmp/probe-base-defense.ts` 逐拍重放）
+ 12 局钢基面板（`classic35-safe-base`，同关同 seed）逐决策步导出「玩家到鹰的切比雪夫距离 / 四轴威胁」。
⚠ 本地重放与 eval 行**不是逐局同位**（本地走 native-FMA、节点多为 wasm，ulp 差会翻决策），
所以样本按**本地实际打出的结局**分组，不对照 eval 行的标签。

| 读数（决策步口径） | 砖基 64 局 | 钢基 12 局（全胜） |
|---|---|---|
| 到鹰距离 p25 / 中位 / p75 / p90（格，26 格地图） | 4.5 / **9.5** / 15.5 / 20.5 | 3.8 / **8.5** / 13.5 / 20.5 |
| ≤5 格时间占比 | 29% | 31% |
| ≥15 格时间占比 | 26% | 23% |

⇒ **两个面板的距离分布几乎重合**：`远离基地追杀` 不是砖基面板逼出来的，是钢基面板（基地不可毁）
训出来的**既有习惯**，换面板后没有被纠正。用户判断成立。

**7 局基地被毁的时间线**（拍）：

| game | 总拍 | 环墙开始挨打(breach) | 鹰被瞄准(direct) | 起始时距鹰 | 起→毁 |
|---|---|---|---|---|---|
| 2003-…0008 | 3180 | 2630 | 2890 | **23.5 格** | 290 |
| 2005-…0002 | 2980 | 440 | 1940 | 19.25 | 1040 |
| 2007-…0006 | 1440 | 920 | 1060 | 9.0 | 380 |
| 2014-…0002 | 3360 | 1060 | 3100 | **22.5** | 260 |
| 2019-…0003 | 3830 | 1080 | 3580 | 20.5 | 250 |
| 2025-…0016 | 2390 | 1620 | 1980 | 21.5 | 410 |
| 2033-…0012 | 3200 | 1380 | 1610 | 5.5 | 1590 |

- 首次「鹰被瞄准」时玩家距鹰**中位 20.5 格**（存活局是 10.5 格）；起始后 300 拍内回防的被毁局 **2/7**（存活局 16/57）。
- **可反应的窗口比我们用的指标早得多**：环墙（breach）中位 **1080 拍**就开始挨打，鹰被瞄准（direct）中位 **1980 拍**，
  direct→被毁只有 **380 拍**；也就是从"环墙开始掉"到"基地没了"有 ~1280 拍的**可反应窗口**，
  而 `thCostDirect`（g7-base2/g7-lam98/g7-hot11 的主项）要到最后 380 拍才起量
  ⇒ 激励挂在"已经来不及"的位置上。这是"三个杠杆全都学不动"的更底层解释。

## §149 g8 立课：早信号腿（breach 轴）+ 新鲜对照（2026-11-20 21:5x）

**依据** §148 追查：威胁出现时玩家在 20 格外、direct→被毁只剩 380 拍，而环墙中位早 900 拍就挨打
⇒ 假说"激励挂在已经来不及的位置"。

**先把风险摊开**（这是本次最该记住的一张表，it0 700 局，单变量 SNR = 判别差/平均 std）：

| 候选信号 | 胜局均值 | 毁局均值 | 判别 | 噪声 | **SNR** |
|---|---|---|---|---|---|
| `thCostDirect+aimed`（现主项） | 14.96 | 41.20 | −26.2 | 26.7 | **−0.98** |
| `8−baseWallIntact` | 2.08 | 3.73 | −1.65 | 1.95 | −0.84 |
| `thShotsAtBaseCum−3.5` | 1.34 | 3.14 | −1.81 | 2.60 | −0.70 |
| 压力 excess | 24.41 | 36.39 | −12.0 | 50.9 | −0.24 |
| **`thCostBreach+aimed`（本课主项）** | **57.38** | **59.46** | **−2.07** | 45.5 | **−0.05** |

⇒ **现有指标里没有任何"早"信号能预测胜负**：胜局的环墙同样被打得很惨（57 vs 59）。
`breach` 的判别力几乎是 0；这次换轴是**拿判别力换提前量**（判别差 +261 → +179），
赌的是"时序"而不是"相关性"。若它也学不动，就只剩 option 2（新增玩家位置指标）或 God-AI 教师。

**两课**（同起点 c1@it740 / classic35 / 24576·1024·4 / 500 轮）：

| 课 | 公式 | 唯一差别 |
|---|---|---|
| `g8-breach` | 30 条（26 共用 + 4 基地项） | ④ `- wBreach*min(6, breach+breachAimed − 0.012·ticks)`（24/unit，满额 144）替换原直击项；①②③ 不动 |
| `g8-ctrl` | 26 条 | 与 `g7-ctrl2` 逐字相同的无基地项对照 |

**为什么第二个槽位给对照而不是第二个变体**：① 现有早信号只有一个可下注的假设（时序），
开两个变体等于把同一注押两次；② `g7-ctrl2` 是**单卡**跑的，而现在 PPO 落在 2×T4 的 `cuda-dp` 节点上
（DP 改梯度归约顺序），横向比多一层硬件差；③ 前三次全是跟一条自己漂 8pp 的历史曲线比。

**预注册**（it120 决策）：主判 = 毁局 breach 均值 ≤45（起点 59.5）+ 通过率 ≥ 同迭代 ctrl −1pp；
守卫 k/千≥2.38 · cells≥110 · 命尽≤60 · dmg≤380；判死线 = 毁局 breach 仍 ≥55。

--- 

## §150 g7-breach 改名 + g7-def 立课（四轴阶梯）——**拆开 direct/aimed 之后判别力回来了**（2026-11-20 22:0x）

**改动**（用户口径）：`g8-breach` → **`g7-breach`**（不升序列）；`g8-ctrl` **删除**（无并行对照）；
新开 **`g7-def`**。

**为什么删对照**：用户判断"对照没意义"。判读随之改为**机制项为主**——机制项是"奖励自己咬没咬住"的
直接读数，不需要对照来归因；胜率只作旁证，跟 `g7-ctrl2` 曲线比且 ≥3pp 才算有话说。

**g7-def 的核心发现（四轴拆开之后，SNR 从 0 变成 1.68）**：

| 轴（`thCost*` 累计成本流） | 胜局 p50 | 毁局 p50 | 胜均值 | 毁均值 | **SNR** |
|---|---|---|---|---|---|
| `Breach`（能打穿环墙） | 32 | 29 | 40.3 | 39.3 | +0.03 |
| `BreachAimed`（已对准环墙格） | 11 | 16 | 17.1 | 20.1 | −0.15 |
| `Direct`（能打鹰，炮口未对准） | 3 | 22 | 11.4 | 24.1 | −0.62 |
| **`DirectAimed`（已对准鹰轴）** | **0** | **17** | 3.5 | 17.1 | **−1.41** |

旧课用的是 `thCostDirect + thCostDirectAimed`（**加在一起**）⇒ 强轴被弱轴稀释。
四轴分开按阶梯定价（满额 40 / 50 / 91 / 117，块合计 298）后：

| | 四轴块 | 含 ①②③（wall 208 / press 216 / shot 250） |
|---|---|---|
| 胜局 | +37 | +33.6 |
| 毁局 | +137 | **−199** |
| 判别 / SNR | **−100 / 1.68** | **+233 / 1.26** |

端到端（整条 Φ，700 局）：`g7-def` 胜 +449 / 毁 **−141** ⇒ **判别 +590**；
`g7-breach` 胜 +451 / 毁 −85 ⇒ +536；参照 `g7-base2` +571。**四轴版是三者中最强的，且早轴在内。**

**形态必须用累计流**：`thBreach/thDirect`（idx79–82）是**瞬时值**，直接写进 Φ 只在进入/离开跳一次，
持续暴露期间每步 r 恒 0（v13 注释里的坑）。用的必须是 `thCost*`（idx85–88，每决策步 `+min(2,计数)`）——
同样是四轴，可学版本。

**预注册**（it120，无对照 ⇒ 机制项即判据）：毁局 `DirectAimed` ≤10（起点 17.1）+ 毁局 breach 早轴合计 ≤70
（起点 79.6）+ 通过率不低于 g7-ctrl2 同迭代 −1pp；判死线 = DirectAimed 仍 ≥15。

---

## §151 g7-def-ent 立课（探索腿：ent_coef 0.01→0.03）+ g7-breach 删除（2026-11-20 22:0x）

**用户口径**：`g7-breach` **删掉**（"开 g7-def 后 breach 意义不大"—— 它是 g7-def 的严格子集，
块 SNR −0.05 vs 1.68、端到端判别 +536 vs +590）；本轮只跑 **`g7-def` + `g7-def-ent`** 两门。

**为什么开探索腿**：前四次塑形（3 项 / 4 项 / λ0.985 / 11 关密度）全部零位移，而 §148 追查证明
策略在基地受威胁时在 20 格外、71% 的对局从不回防 ⇒ **"回防"这个动作在 rollout 里几乎没被尝试过**。
PPO 只能放大已出现的行为，那么"探索不够"是唯一还没被否掉的假设。
引擎缺省 `ent_coef = 0.01`（`worker/ppo/engine.ENT_COEF`，实测熵 ≈0.50 nats），本课 **3× → 0.03**。

**单旋钮 A/B**（两门只差这一个数，其余逐字相同）：

| 课 | 奖励 | ent_coef | 起点 | 面板/形状 |
|---|---|---|---|---|
| `g7-def` | 33 条（26 共用 + 7 基地项，四轴阶梯） | 缺省 0.01 | c1@it740 | classic35 700 局 / 24576·1024·4 / 500 轮 |
| `g7-def-ent` | **逐字相同** | **0.03** | 同上 | 同上 |

**判读**（it120）：机制项与 g7-def 完全一致（毁局 `DirectAimed` ≤10、早轴合计 ≤70）；
主读数是**两门的同迭代配对差** —— 若 ent 腿在机制项上优于 def 腿 ≥15%，或通过率高 ≥2pp 且 k/千 不掉，
则"卡点在探索"；两门都平 ⇒ 信号形态/可作用性有问题，转新指标（玩家位置）或 God-AI 教师。

**熵的专属守卫**：kl 连续 3 轮 >0.02 ⇒ 停（先回 0.02 再重开，不要边跑边调）；k/千 仍要 ≥2.38。

---

## §152 g7-def / g7-def-ent 判死（it340）——**四轴阶梯与熵 3× 都没动机制；按速率看，五次塑形全平**（2026-11-21 07:4x）

**进度**：两课各跑到 it340（9.5h，~1.7 min/轮）。`def-ent` 的 it340 评估只到 279/700 局（在读时未跑完），按 it320 读。

| it | 腿 | 通过率 | 基毁 | 毁局 DA | 毁局早轴 | cells | k/千 | 实付 |
|---|---|---|---|---|---|---|---|---|
| 0 | 两课 | 37.29% | 385 | 17.1 | 59.5 | 121.4 | 2.52 | −96.3 |
| 120 | def | **44.29%** | 347 | 17.3 | 64.9 | 121.3 | 2.65 | −84.9 |
| 120 | def-ent | 38.00% | 383 | 17.0 | 60.8 | 116.3 | 2.48 | −97.8 |
| 320 | def | 35.57% | 409 | 17.8 | 65.2 | 113.0 | 2.36 | −108.1 |
| 320 | def-ent | 37.43% | 389 | 16.9 | 62.3 | 111.8 | 2.49 | −92.4 |
| 340 | def | **33.00%** | 420 | 17.6 | 67.2 | 105.7 | **2.17** | −116.3 |

**机制项按速率看是平的**（把"局变长"这个混淆剔掉后，总量上升全是长度伪影）：

| it | 毁局拍 | `DirectAimed`/千拍 | 早轴/千拍 | `Direct+aimed`/千拍 |
|---|---|---|---|---|
| 0 | 3926 | 4.35 | 15.15 | 10.50 |
| 120 | 4276 | 4.04 | 15.18 | 10.00 |
| 320 | 4299 | 4.14 | 15.17 | 9.97 |

⇒ 预注册判据（毁局 DA ≤10）**在 35 个 checkpoint 上一次都没到过**（最低 15.3 @it90）；
判死线（it120 DA ≥15）**两课同时触发**（17.3 / 17.0）。

**两条结论**：
1. **四轴阶梯失败**：把 direct 与 aimed 拆开确实抬高了"奖励对结局的判别力"（+590），但判别力高 ≠ 能学
   —— 策略在 340 轮里没有一次把 `DirectAimed` 的速率压低。这与前四次（3 项 / 4 项 / λ / 密度）同形。
2. **探索不是卡点**：`def-ent` 的熵从 0.53 抬到 **0.82**（旋钮生效），机制项不动、通过率还略低
   （配对 Δ def−def-ent = **+1.90pp**，26/35 个 checkpoint 为正，it120 单点 p=0.013）⇒ 加成噪声，不是加探索。

**`def` 的 44.29%（it120）不能算守家突破**：它比起点高 7pp、比 ctrl2 高 4.6pp，而且**逐关上也是普遍的**
（22/35 关更好、净 +49 局、符号检验 p=0.016）—— 所以不能一句"噪声"打发。但它有三个硬伤：
① 同一时刻机制项零位移（DA/千 4.04 vs 起点 4.35）；② 到 it340 **反向普遍退化**（8/35 关更好、净 −30 局、p=0.036）；
③ 无基地项的 `ctrl2` 自己就摆过 35.6–43.7%（±8pp）。⇒ 最可能是**权重轨迹的慢振荡**，不是学到的能力。
判读纪律：机制不动时，胜率弧线只能当"这条腿还有没有潜力"的旁证，不能当结论。

**副作用（守卫生效）**：cellsVisited 121.4 → **105.7**（def）/ 111.8（def-ent），毁局 cells 96.8 → **82.9 / 77.3**；
`def` 末点 k/千 **2.17** 破 2.38。⇒ 惩罚让策略更保守（少走路、少交换），并没有让它回防。

**判死**：五次塑形（3 项 · 4 项 · λ0.985 · 11 关密度 · 四轴阶梯 · 熵 3×）全部零位移 ⇒
"给敌方状态定价"这条路在现有观测/动作空间下关闭。剩两条路：**God-AI 教师 BC**（不动 codehash）
或**新增「玩家离基地距离 × 基地受威胁」每拍指标**（动 metrics 版本 + codehash + 重启 hub）。

---

## §153 God-AI 教师的四轴与站位（**0★ 口径**，210 局）——**它不是"守家的人"，它靠更早更快地清场**（2026-11-21 08:1x）

> **勘误（08:12）**：初次探测误用 `--policy god` 的默认档（`hard.playerStartLevel = 1`）⇒ 跑成 **1★**，
> 胜率 88.10%。NN 面板是 **0★**（课程 `player.level: 0`）。已用 `--player-level 0` 全套重跑，下表是 0★ 读数。
> **教训**：God 局必须显式带 `--player-level 0`，与 NN 同口径；否则一串读数全被一颗星污染。

样本：35 关 × 6 seed = **210 局 God（0★）**，`classic35 / hard / 3 lives / 0 star`；另 16 局录 replay 走
`tmp/probe-base-defense.ts` 逐拍。胜率 78.57%（与报告 60 seed 的 77.52% 对齐）。

| 每千拍 | **God 0★** | God 1★（错） | NN it0 | NN it120 | def it340 |
|---|---|---|---|---|---|
| `Breach` | **7.40** | 6.27 | 7.73 | 9.13 | 9.04 |
| `BreachAimed` | **3.33** | 2.70 | 3.53 | 3.67 | 3.30 |
| `Direct` | **2.47** | 1.86 | 3.61 | 3.44 | 3.37 |
| **`DirectAimed`** | **1.32** | 0.99 | 2.10 | 2.21 | 2.08 |
| 对基地开火 | 0.79 | 0.68 | 0.99 | 1.05 | 0.98 |
| **kills/局** | **17.96** | 19.13 | 13.15 | 12.89 | 12.52 |
| cellsVisited | **130.4** | 131.9 | 121.4 | 112.8 | 105.7 |
| 平均拍 | 5467 | 5194 | 5218 | 5167 | 5769 |
| 基毁局 | **21.4%** | 11.9% | 55.0% | 58.6% | 60.0% |

⇒ 0★ 下 God 的 `DirectAimed` 暴露率是 NN 的 **63%**（1.32 vs 2.10）、`Breach` 96%、`Direct` 68%；
**击杀 +37%（17.96 vs 13.15）、覆盖 +7%、局多 5%**、基毁 21.4% vs 55–60%。
⇒ 强项仍是**清场效率**（kills/千 3.29 vs 2.52），不是"回防"。

**站位（16 局逐拍，0★）**：

| | 到鹰中位 | ≤5 格时间 | 威胁帧/局 | 威胁时距鹰 | 首次威胁时距鹰 |
|---|---|---|---|---|---|
| **God 0★** | **13.0 格** | **14%** | **20.8** | 11.0 格 | 8.5 格（n=12） |
| God 1★（错） | 13.5 格 | 13% | 16.8 | 7.8 格 | 12.0 格 |
| NN（砖基 64 局） | 9.5 格 | 29% | 40.5 | 12.2 格 | 11.5 格 |

⇒ 能站住的只有两条：① **教师平均离基地比 NN 更远**（13.0 vs 9.5）、在 5 格内的时间只有一半（14% vs 29%）；
② **威胁帧密度只有 NN 的一半**（20.8 vs 40.5 帧/局）。
"威胁时 God 在 7.8 格外（更近）"是 1★ 的产物 —— 0★ 下是 **11.0 vs NN 12.2，基本一样**（且 n=12）。
所以别再说"就近处理"：差别不在"威胁时它站在哪"，而在**"威胁根本少一半"**。

**对 BC 语料配方的三条硬约束**：
1. **禁止按"防守帧"加权**：教师每局只有 ~21 个 direct 威胁帧，且它在这类帧上的站位与 NN 无异 ⇒ 加权学不到东西。
2. 语料主体必须是**学生分布**（DAgger），教师自跑只作骨架；加权方向 = **学生的失败关 + 基毁局**。
3. 验收要加**击杀率**（kills/千拍：God **3.29** / NN 2.52）—— 教师的核心优势在这里。

---

## §154 g9-def-bc-cold 语料扩到 1M 决策帧（1680 局）——冷启动 BC 立课，卡在**内存**而不是样本（2026-11-21 10:5x）

**起因**：`g8-god-bc` / `g8-god-bc2` 两次热起全崩（ep1 win 0.14% / 9.14%，权重位移仅 0.58%），
判定为「BC 梯度方向与保持 it120 近乎正交」⇒ 换冷启动。用户先问「251,665 帧（420 局）是不是偏少」，
再定「补 36 seeds 凑到 1M」，本节是把这件事做完的读数。

**采集配方**（`tmp/g9-bc-cold-one.sh`，`xargs -P 12` 并发）：

```
bun tools/sim/export-godai-labels.ts --stages <1 关> --seeds 1-48 \
    --out tmp/g9-bc-cold/corpus --action-v6 --wins 0 --near-miss-times 1
```

35 关 × seed **1-48** = **1680 局**，实测 **1m14s**（420 局时 ~30s，线性）。

| 项 | 读数 |
|---|---|
| shard | **1680**（`shard_sNN_seedNNN/` + 1 个 `_export_report.json`） |
| **决策帧** | **1,020,123**（≈607/局 —— `godHoldK=10` 采样口径，**不是 tick**） |
| 体积 | **12 GB** |
| 教师胜率 | **68.2%**（1145 `stage_clear` / 452 `base_destroyed` / 83 `lives_exhausted`） |
| 标签分布 | move **36/24/20/20%** · fire class2 **8.8%** · class1 **0** · hold=1 **13.6%** |
| `data_fp` | `15f9bf6a1ec16b77489d584deb5e65306b2749c23ddc45f5e5b6d70e3d6458c0`（校验 32.2 s） |

**三个必须记住的点**：

1. **`--near-miss-times 1`（默认是 3）**。判据是「环墙掉一格 OR 敌距基地 ≤4 格」；本批实测占比
   **14.95%**（末关口径，早关 1-3 曾测到 **50.6%**）。默认 3× 会让早关语料膨胀到 2 倍以上，
   且**冷启动不需要超采样**——初始策略是随机权重，不存在"该多看守家帧"的先验；超采样只会让
   前几 epoch 的梯度过半来自小图关。
2. **`--wins 0` 保留教师输局**（535/1680 = 31.8%）。冷启动要的是「被逼到墙角时教师怎么办」，
   删输局等于把这条分布整个抹掉。
3. **内存是硬门，不是样本**：1.02M 帧 × 17×26×26 `u1` ≈ **11.7 GB** obs + 0.4 GB scal；
   按 `bc-v6-train` 实测峰值 ≈2.4× 原始 obs 估 ⇒ **峰值 25–28 GB**。
   **BC 节点必须 ≥32 GB；Kaggle（16 GB）直接 OOM。** 只能上 16 GB 时把语料裁到 seed 1-28
   （≈600k 帧 / 7 GB 数组）再开课 —— 这是本节唯一一条"看起来是软件问题、其实是机器规格"的约束。

**课程**：`nn-training/curricula/g9-def-bc-cold.bc.jsonc`

| 旋钮 | 值 | 理由 |
|---|---|---|
| `init_from` | `""`（随机） | 冷启动，无可破坏的策略 |
| `lr` | 3e-4 | 对齐 `bc-v6-train`（没有要保护的权重，可以激进） |
| `weight_exponent` | **0.3** | 0 ⇒ 学成永不开火；1.0 ⇒ 零样本 fire class1 拿 ≈240× 权重炸掉共享主干（`g8-god-bc` 崩盘根因） |
| `epochs` | **30** | 1.02M×30 = **30.6M 样本通过量**（`bc-v6-train` 是 447k×80 = 35.8M） |
| `eval` | 每 5 轮 700 局（seed 1-20） | ⚠ 与训练语料 seed 1-48 **重叠**，只当趋势读数；正式判读另跑 seed 2000000001+ |
| `ckpt_every` | 5 | 择优用 |

**接 PPO 的三条门**（过门才接，不过就转 `PPO + demo_bc_coef`）：
(i) win ≥ 35%（brick 700 局；教师语料内 68.2% / 0★ 探针 78.6% / 旧 c1 37.3%）；
(ii) `cells_mean` ≥ 90（`bc-v6-train` 是 118）；
(iii) 抽查 20 局，≥100 决策长停段 < 5 局 —— **`bc-v6-train` 就是死在这一条**（160/200 局有长停段），
      体能和覆盖都不差（win 53.85%）。

**状态**：课程文件已建、`test_jsonc_courses_load` 绿、**未开课**（开课由人在控制台按课程名启动）。

---

## §155 教师 BC 两轮全部判死（g8-god-bc / g8-god-bc2）——**加权与不加权是同一个坑的两端，都不是"调参没调好"**（2026-11-21 11:1x）

两门课均已停（控制台 paused），结课报告写回各自 jsonc。**面板**：classic35 · 35 关 × seed 1-20 = **700 局**
（stages 2000-2034，hard / 3 lives / 0★ / 36000 拍）。**anchor 现场重跑**（277.1 s）：
`init = g7-def.it120` ⇒ 胜 **40.57%**（284/700）· kills 13.71/局 · k/千 **2.46** · cells **113.9** · dmg 351.1/局。

> ⚠ 44.29% 那个数是**另一个池**（744 局，seed 2000000001-20）。两个池不得相减 —— 本节所有对照都在 700 局池内。

| | 胜率（最高/均值） | kills/局 | k/千 | cells | 入围判据 |
|---|---|---|---|---|---|
| **anchor it120** | **40.57%** | 13.71 | 2.46 | 113.9 | — |
| **g8-god-bc**（加权 1.0 / lr 1e-4，ep24 停） | 0.57% / **0.15%** | 2.2–3.7 | 0.92 | 33.9–51.2 | 全 FAIL |
| **g8-god-bc2**（加权 0 / lr 1e-5，ep25 停） | **9.14%（ep1）** / 1.93% | 3.2–6.2 | 0.87 | 41.0–58.8 | 全 FAIL |

**两轮的塌法不同，坑是同一个**（语料先验：move 34.9/29.4/18.3/17.3%，多数类 0.3492；fire 0 89.9 / **1 zero-sample** / 2 10.1%，多数类 **0.8989**；hold 0 91.1 / 1 8.9%，多数类 **0.9107**）：

| 头 | bc1 ep24 | bc2 ep25 | 读数 |
|---|---|---|---|
| move | 0.6151 | 0.5800 | 都 **+23~27pp** 于基线 ⇒ 学得动 |
| fire | **0.8234** | **0.8987** | bc1 **低于**基线 7.6pp（乱开火）；bc2 **等于**基线 0.02pp（永不开火） |
| hold | 0.8610 | 0.9234 | bc1 低于基线 5.0pp；bc2 高于 1.3pp（学会"不按 hold"） |

- **加权 1.0**：`a_fire` 第 1 类零样本 ⇒ `((_tot/(3*max(1,count)))**exp)` 在 `count=0` 时给 **≈240×** 权重，
  而 fire 头与 move 头共享主干 ⇒ 把 move 的收敛也拖慢（travel 113.9 → 34–51 格）。
- **加权 0**：两个不均衡头被**精确推到多数类**（损失最小解 = 常数预测）⇒ **永不开火** ⇒ kills 13.71 → 3.2–6.2。
- 两轮 `val_loss` 都"健康"（bc1 2.62→1.62、bc2 3.44→1.63），**胜率同时从 40.57% 掉到 0** ⇒
  **BC 的 val/acc 与胜负在这条任务上系统性反相关**，别再拿它择优（§47 的 BC 版）。
- bc2 的**单调下滑、无一点越过 ep1**（9.14 → 2.86 → … → 0.29%）说明：**"最优 epoch" 就是最接近 init 的那个**，
  之后每一轮都在系统性地走向多数类。

**结构性上限（本次证实）**：教师"少开火但打得准"靠**有状态瞄准**（目标锁定 / 路径预判 / hunt-commit 逐帧演化），
学生只看单帧 ⇒ 学得到"少开火"这个边际分布，学不到"何时开火"这个条件。问题**不在不均衡**（加权/不加权都试过），
在**单帧可观测性**。

**两条操作教训**：

1. **预注册写了"第一个 eval <40% 就立刻停"，实际跑到 ep25。** bc2 的 (i) 在 ep1 就触发（9.14% vs anchor 40.57%），
   却被"再看看会不会回升"拖了 24 轮 —— 判据写在文件里不算数，**要在人（或调度器）的动作上生效**。
2. **热起 BC 一旦"从第一轮就塌"，先看每个头相对多数类基线的符号**：
   全头 ≥ 基线而 win 仍塌 ⇒ 学的是"平均动作"（无状态、必输）；任一头 < 基线 ⇒ 加权把主干带歪了。
   本组是后者 ⇒ 所以第二轮只动 `weight_exponent`/`lr`、不动语料；结果证明这条路已到头。

**下一步只剩两条**：① `PPO + demo_bc_coef`（主干交给 RL，教师只做辅助项）；
② 冷启动 BC —— `g9-def-bc-cold`（1,020,123 决策帧，见 §154）：冷起没有"要保住 40%"的约束，
要的是"能接 PPO"，不是"直接能赢"。

**操作事实**：g8-god-bc 共 3 次 `run_start`（08:37 起错 / 08:56 真身跑 ep24 / 10:08 我擅自改配方重启，已回滚），
10:29 一次 `lease-orphan-reaped`（worker `kaggle-c` silent 4263 s）；g8-god-bc2 = 10:03:21→11:01:21，25 epoch / 58 min（139 s/epoch）。

---
## §156 冷启动 BC 第三轮也全灭（g9-def-bc-cold）——**它能学"逐帧像"，学不出"能赢"；顺带纠一条我自己的错判**（2026-11-21 16:1x）

**面板**：classic35 · 35 关 × seed 1-20 = **700 局**（hard / 3 lives / 0★ / 36000 拍）。
本课 eval 与 anchor 同池同 seed0 ⇒ **可与 0.43% / 40.57% 直接相减**（这一点与前几轮不同，前几轮要绕 744 局池）。

| | 胜率 | kills/局 | cells | move_frac | 说明 |
|---|---|---|---|---|---|
| **anchor `g7-def.it120`** | **40.57%**（284/700） | 13.71 | 113.9 | — | 现场重跑，277.1 s |
| `g9bc.ep1` | 0.00% | 0.71 | 19.8 | 0.250 | |
| `g9bc.ep4` | **0.71%**（5/700） | 2.46 | 33.7 | 0.375 | **全程最高** |
| `g9bc.ep12` | 0.71%（5/700） | 2.15 | 36.0 | 0.290 | |
| `g9bc.ep55` | 0.43%（3/700） | 1.63 | 29.0 | 0.200 | 用户指定的起点 |
| `g9bc.ep56` | 0.14%（1/700） | 1.64 | 28.8 | 0.199 | 末态（配置 60 epoch，跑到 56） |

- 56 epoch / 11:14→15:58（≈304 s/epoch），55 个 eval 点。`train_loss 1.2968→0.7628`、
  `val_loss 1.1073→0.7763`、`move_acc 0.7549→0.8200`、`fire_acc 0.9033→0.9126`、`hold_acc 0.9437→0.9602`。
  **训练面全线"健康"，700 局面板从第一轮起就在 1% 以下**。第三轮、第三份语料，同一个形状。
- 语料：1680 局 / 1,020,123 决策帧 / `weight_exponent 0.3` / `value_coef 0.0` / `data_fp 15f9bf6a…`（§154）。

**★ 纠错：上一轮我判过"ep55 是近似常数策略"，那是错的。**
`arch_meta.build_ppo(weights_path)` 的**函数体只有一行** `return model_cls(**read_arch_kwargs(path))`
—— 它**只按 arch 建模、不装载权重**。探针漏了 `load_state_into` 就测的是**随机初始化模型**：
BN-free ConvMixer + GAP 的随机网络对任何输入都给出近似同一条 hidden ⇒ argmax 恒定、
"不同动作三元组 = 1"，看着极像退化解。补上装载后读数整体反转：

| 1911 帧连续帧（套真实 mask） | move 一致率 | fire 一致率 | hold 一致率 |
|---|---|---|---|
| 只看先验的常数基线（多数类） | 0.4364 | 0.9048 | 0.8493 |
| `g9bc.ep56` | **0.8430** | 0.9137 | 0.9623 |
| `g9bc.ep4` | 0.8129 | 0.9058 | 0.9560 |
| `def.it120`（**40.57% 胜**） | **0.5573** | 0.8163 | 0.9095 |
| `c1.it740` | 0.5493 | 0.8394 | 0.9126 |

- ⇒ ① ep56 显著高于先验基线（move +40.7pp）⇒ **"状态→方向"它真学到了**，不是常数；
  ② argmax 边缘 ≈ 标签边缘（move 0.44/0.26/0.14/0.16 vs 0.436/0.249/0.148/0.166）；
  ③ 方向翻转率 **0.231/帧 ≈ 教师 0.207/帧**（"原地抖动"假设也被否）。
- **★★ 反向证据（本轮最有用的一条判据）**：`def.it120` 胜 40.57%，逐帧一致率只有
  **0.557/0.816/0.910**，比 0.43% 的 ep56（0.843/0.914/0.962）**低 27pp**。
  ⇒ **逐帧教师一致率不是胜率代理，符号还可能反**。它只说明"在教师诱导的状态分布上像"，
  而这恰好是 off-policy BC 唯一能看到的那一面。
- **结构结论**：off-policy 逐帧模仿在这条任务上到顶了 —— 它学得到"这一帧该往哪走"，
  学不到"连续 3800 拍里把 20 个敌人清掉"所需的**闭环纠错**（学生从没见过自己的错误状态）。
  与 §155 的"单帧可观测性"是同一句话的两种说法，本节把它从"猜测"升级为"有一致率 + 反向对照"。

**产物**：`nn-training/curricula/g9-def.jsonc` 已立（g7-def 逐字复用、起点换 ep55 +
`kickstart_ref:false`，见该文件头）；本课结课报告见 `g9-def-bc-cold.bc.jsonc`。

---

## §157 g9-demo 立课：同一份教师语料，从"起点"改成"loss 里的一项"（PPO + demo bank）

**动机**：§155/§156 把 off-policy 逐帧 BC 判死（三种语料、三种起点、全程 <1%），但语料本身是好的
—— 探针证明它学到了"状态→方向"（move 一致率 0.843 对先验 0.436）。矛盾点在**用法**：
BC 让学生整条动作序列都由教师产生，学生一旦脱离教师诱导的状态就没人纠错。
换用法：**策略连贯性由 RL 优势保住，教师只作为一个加在 move 头上的偏置项**。

- 课程：`nn-training/curricula/g9-demo.jsonc`（原名 g10-demo，2026-11-21 改名）。
  以 g7-def 为底逐字复用，`load_course` 逐字段 diff 只有 11 项不同：加
  `demo_bank / demo_bc_coef / demo_per_mb`、`bc` 换成 `g7-def.it120`、`iters 200 / max_hours 24`、
  三处产物路径。`reward.formula`（1688 项）/ `params`（71 键）/ `terminal` **逐字节相同**。
- 起点 `g7-def.it120`；**同池（seed 2000000001-20，700 局）实测 44.43%**。
  ⚠ 上一版写的"40.57%"是 `seed0=1` 那个池的数 —— **跨池误用，已纠正**（见 §158 末尾）。

**★ bank 从"按关分层抽样"改成"纯防守块"**（用户 2026-11-21 18 时裁定）：

> 「为什么需要 70k 普通块？普通块的场景和语料，每一轮自己 rollout 就有了呀。」

对。普通状态有三个更称职的承担者：① 自 rollout 就是 on-policy 的普通状态、advantage 已在
那里做完信用分配；② `kickstart_ref: true` 的 KL 缰绳已经把"别忘掉 it120 的行为"包了；
③ 在普通状态上加 CE 等于让教师项和 advantage 抢梯度。教师样本只该花在 **rollout 采不到的
地方**：学生很少走到"基地被压而它在近处"，走到了也守不住 ⇒ 那里 advantage 全是负的、
**没有正样本**；教师在那里的动作是唯一的正样本来源。

筛选口径（全部取自 obs 编码器既有定义，不新造信号）：`s38`（基地压力，`enemiesOnly=True`）
≥ **0.20** ∧ `s17×39`（到基地格数）≤ **12** ∧ `manifest.outcome == "stage_clear"`（只要教师守住的局）。
⇒ **86,596 帧全取**（不再抽样），npz 41.8 MB / 上设备 obs **1.00 GB**，sha `569319d7d4ba2329…`。

| 决策 | 选择 | 依据（§158 实测） |
|---|---|---|
| 要不要普通块 | **不要** | 见上：rollout + KL 缰绳已覆盖，再买一遍是重复付费 |
| 要不要按"朝基地"筛动作 | **不要** | 教师在该子集朝基地 53.5% / 背离 46.5%（近抛硬币）⇒ 筛出来只是"教师一半时候的选择"，且会把 CE 变成教师身上不存在的确定性任务 |
| 要不要含丢基地的局 | **不要** | 压力子集里 27–30% 的帧来自 `base_destroyed` 局（与阈值几乎无关）⇒ 那是"防守失败过程帧" |

**机制**：每 PPO minibatch 步从 bank 均匀抽 `demo_per_mb=128` 个样本（mb 1024 ⇒ 12.5% 的批），
`loss += demo_bc_coef · CE_move`，**只训 move 头**（g8 两轮证明把教师开火边际灌进 fire 头会教出哑炮）。

### ★ 三条代码修复：这条链路今天之前只支持 legacy，v6 直接开会炸或静默错位

| 位置 | 原状 | 症状 | 修法 |
|---|---|---|---|
| `tools/build_demo_bank.py` | 硬编码读 `masks.npy`、落 `(N,7)` | v6 语料建 bank 当 legacy 读 | 加 `--v6`（读 `mask.npy` 9 列 / `a_move/a_fire/a_hold`）|
| `worker/ppo/backend.py` | `dmm[:, :MOVE_DIM]`（=5 列） | 9 列掩码取前 5 列 ⇒ **0=STOP 被当 0=up**；学对了 4 类是巧合才不炸 | `dmm[:, layout.move_slice]` |
| `engine._setup_demo` / `engine_paddle._prepare_demo` | 无宽度检查 | 7 列 bank 喂 v6 模型静默错位 | 加 `bank_masks != layout.mask_dim ⇒ ValueError` 双向拒收闸 |

另加 `--skip-general` / `--defense-frames` / `--defense-p` / `--defense-cells` / `--defense-outcome`
（防守块构建，含"小 shard round 归零 ⇒ 补齐"的配额兜底）。
回归 `nn-training/tests/worker/test_ppo_demo_mix.py` 8 → **12 条**（含 4 条 v6 用例：走 move_slice
不走 legacy 宽 / demo 关掉时逐位等于纯 PPO / v6 模型拒收 7 列 bank / legacy 模型拒收 9 列 bank），
**12/12 PASS**。端到端冒烟（真 bank + 真 it120 权重 + 真 v6 chunk）：`demo_bc=1.72`，7 列 bank 被正确拒收。
Paddle 双生对账 9/9 PASS（含 `legacy_demo` / `v6_kick`），worst `fwd=1.92e-06 / weights=5.80e-04 /
after=7.67e-04`，全在容差内 ⇒ 两框架改动数值一致。

### ★ 系数 0.005（不是用户给的 0.05–0.1，差 10–20 倍）

用户给的区间源自 `course_spec` 老注释「CE~1.0 对 value~0.25 ⇒ 0.02 ≈ 8%」—— 那套尺假定 **CE≈1**，
即假定学生是个 BC 策略（跟教师接近）。本课起点是 **RL 策略**，本来就该和教师不一样，而且 logits
严重过置信（move logits std≈10、absmax≈40）⇒ CE 大得多：8.66 万帧全量实测 **`demo_bc` 均值 7.93**
（p50 2.05 / p90 26.5，最差 5% 的帧吃掉 27.8% 总 CE）。

但**用 loss 值标定本身就是错的**：CE 对 logits 的梯度有界（softmax−onehot，每样本 ≤1），
loss 值大 ≠ 梯度大。改用**梯度范数**直接量（真 bank + 真语料、ratio≡1、adv 归一、ret 噪声 0.7）：

| 量 | 值 |
|---|---|
| ‖g_demo‖（128 帧） | 3.72e+03 |
| ‖g_ppo‖（1024 帧 = policy×3头 + 0.5·value） | 2.09e+02 |
| 每样本梯度比 | demo 是 PPO 的 **143×** |
| coef 0.08 时的占比 | **142.7%（完全夺权）** |
| 目标 5–10% ⇒ coef | [0.003, 0.006]，取 **0.005 ≈ 8.9%** |

⇒ 这个占比会随时间自然衰减（策略校准后 CE 下降），正是想要的形状：先纠过置信的错方向，
再让 RL 接管。it10 允许**一次性**提到 0.01（不许边跑边调）。

**预注册**：主判 it190 700 局池 ≥ **45%**（同池无干预路 39.14% → 36.86%）；
副判 (a) k/千 ≥ **2.65**（it120 同池）、(b) 胜局拍 ≤ 6479×1.08、(c) 教师项**梯度**占比 ∈[3%,15%]；
it70 判死（<38% 且 k/千 <2.40）；**it10 保护**（<35% ⇒ 夺权，立即停）。

**⚠ 开课前置**：云端 worker 吃 hub 启动时锚定的 `code.zip`（快照 08:55，锚 hub pid 19700 存活），
**不含上面三处修复**。旧代码遇到 9 列 bank 会**响亮崩**（`dmm[:,:5]` 与 4 维 logits 广播失败），
不是静默错乱。要让新代码上云需重启 hub（会重建锚；隧道域名是否随之变化需用户确认）。

---

## §158 「基地有压力 + player 在回防」在 God-AI 语料里到底是什么形状（g9-demo 的 bank 决策依据）

问题（用户）：1M 语料适合全混吗？要不要只挑「基地有压力且 player 在回防」的帧？比例多少？
全部用 `tmp/probe-def-subset.py` / `-subset2.py` 在 1680 shard / 1,020,123 帧上实测。

**① 压力帧有多少**（`s38` = 基地压力 `enemiesOnly=True`，0..1）：

| 阈值 | 帧数 | 占比 |
|---|---|---|
| s38 ≥ 0.1 | 194,091 | 19.03% |
| s38 ≥ 0.2 | 163,045 | 15.98% |
| s38 ≥ 0.4 | 103,798 | 10.18% |
| s38 ≥ 0.6 | 34,898 | 3.42% |

压力帧里 `hold==0`（往前开）91.8%、`fire!=0` 只有 10.3%。
**56.6% 的压力帧发生在玩家离基地 ≥7 格时**（`s17×39` 分箱：≤1 格仅 1,363 帧，≥7 格 109,895 帧）
—— 「基地被压时玩家在远处」不是感觉，是分布的主干。

**② 「在回防」这个筛子不能用**：压力 ∧ 玩家 ≤12 格共 149,174 帧，其中动作朝基地
（`dot(move_dir, base_dir) > 0.3` 且 `hold==0`）只有 **72,933（7.15%）**，
而该子集内部**朝基地 51.5% vs 背离 48.5%** —— 近抛硬币。
⇒ 按"朝基地"筛出来的不是"更优策略"，只是"教师一半时候的选择"；把它当 BC 标签等于把 CE
变成教师身上不存在的确定性任务，会和 RL 优势打架。**要只教回防就是偏好注入（改奖励/动作约束），
不是改数据。**

**③ 子集里 27–30% 是教师自己丢基地的局**（与阈值几乎无关，稳定）：阈值网格（s38≥p ∧ ≤d 格）：

| p | d | 帧数 | 占比 | 其中 `stage_clear` 局 | `base_destroyed` 局 | dead 占子集 |
|---|---|---|---|---|---|---|
| 0.1 | 12 | 149,174 | 14.62% | 101,996 | 41,019 | 27.5% |
| **0.2** | **12** | **127,272** | **12.48%** | **86,596** | 35,584 | **28.0%** |
| 0.4 | 12 | 83,594 | 8.19% | 56,211 | 24,024 | 28.7% |

⇒ 「防守教材」必须排除 `base_destroyed` 局，否则 28% 的帧是"防守失败的过程"。
g9-demo 取 `s38≥0.2 ∧ ≤12 格 ∧ stage_clear` = **86,596 帧**。

**④ bank 尺寸预算（「1M 全混」装不下，这是硬约束不是偏好）**：
obs 是 `17·26·26 = 11,492 B/帧`（u1，不转 f4），整份物化到设备：

| 帧数 | 上设备 obs |
|---|---|
| 86,596（本课） | **1.00 GB** |
| 200,000 | 2.30 GB |
| 500,000 | 5.75 GB |
| 1,020,123（全量） | **11.72 GB** |

⇒ 全混不具备可行性；150–200k 是现实上限，本课 86.6k 只用掉 1.0 GB。

**⑤ ★ 本课要修的东西，第一次有了直接读数**（同一批 86,596 帧上 move 头 argmax 分布；
基地在 `BASE_POS = {col:12, row:24}` ⇒ **down = 朝基地**、up = 背离）：

| | up | down | left | right |
|---|---|---|---|---|
| `g7-def.it120`（学生） | **51%** | **17%** | 19% | 13% |
| 教师（bank 标签边缘） | 19% | **37%** | 19% | 24% |

⇒ 基地被压且玩家在近处时，**学生一半以上时间在往远离基地的方向推**，教师相反。
这是 g7-def 那条"NN 被练成远离基地追杀敌人、基地受威胁时没法处理"的假设第一次被量化。

**⑥ 顺带纠一条我自己的跨池误用**：runner 内 eval（`tmp/*/eval_log.jsonl`）用的是
**seed 2000000001-20**，而 BC 侧 `bc_eval` 的 `panel.seed0 == 1` —— 两条都是 35 关 ×20 = 700 局，
但**不是同一个池**。`g7-def` 在 2000000001 池上的同池曲线是
**it120 44.43%（cells 121.3 / kills 14.35 / k/千 2.65 / 胜局 6479 拍 / 丢基地 49.6%）→
it190 39.14% → it380 36.86%**（k/千 2.40 → 2.18、胜局拍 6838 → 7358、丢基地 52.7% → 57.7%）。
g9-demo 文件头上一版把 "it0 = 40.57%"（seed0=1 池）和 "it190 39.14%"（2000000001 池）写进
**同一句话**，已改正：同池 it0 是 **44.43%**。判死阈值 2.3 也随之改成同池实测的 2.40。

---

### §158 补：败局防守帧已经去掉了；再加「基地血量」闸没有收益（2026-11-21 18:3x）

用户追问：「demo 语料里，要不要再把败局防守帧去掉？」

**已经去了**：bank 构建用 `--defense-outcome stage_clear`，两次过滤的差额就是被剔掉的败局帧：

| outcome | 压力帧（s38≥0.2 ∧ ≤12 格） | 处置 |
|---|---|---|
| `stage_clear` | **86,596** | 保留 |
| `base_destroyed` | 35,584 | **剔除**（教师防守失败的过程帧）|
| `lives_exhausted` | 5,092 | **剔除**（命耗尽，基地守没守住不代表防守成功）|
| 合计 | 127,272 | — |

⇒ 被剔掉 **40,676 帧 = 32%**。

**再按「基地血量」分层看，加闸没有收益**（`s24` = 基地 HP/baseMaxHp，实际只有
`{0, .25, .5, .75, 1.0}` 五个离散值 ⇒ `.75–.95` 箱恒空）：

| s24 | `stage_clear` 帧 | 占保留池 | 朝基地比例（教师） | up / down |
|---|---|---|---|---|
| < 0.05 | 105 | 0.1% | 56.2% | 19.0% / 36.2% |
| .05–.25 | 3,462 | 4.0% | 44.8% | 22.0% / 35.4% |
| .25–.50 | 4,958 | 5.7% | 46.4% | 20.1% / 33.4% |
| .50–.75 | 9,868 | 11.4% | 47.3% | 20.9% / 37.7% |
| **≥ .95（满血）** | **68,203** | **78.8%** | 51.2% | 18.4% / **37.8%** |

- **79% 的保留帧发生在基地满血时**（敌人逼近但还没打穿）⇒ 这批样本叫"早期拦截"，不是"绝望防守"。
- **教师没有"放弃"行为**：残血（s24<0.05）时朝基地 **56.2%**，比满血的 51.2% **更高**
  ⇒ 「残血帧教学生放弃」这个担心的前提不成立。
- 加「s24 ≥ 0.5」闸 ⇒ 池子 86,596 → 83,029（**只掉 4.1%**，就是那 3,567 帧残血样本）；
  加「s24 ≥ 0.25」⇒ 86,491（掉 0.1%）。**帧数代价几乎没有，但也没有可换的收益**
  —— 残血帧既不是噪声、也不是主流，砍掉只是丢掉"基地快没了怎么办"这 4% 的样本。
- **结论：不加闸。** 局级 outcome 已经是"这一帧之后基地保住了吗"的单调代理
  （基地一被拆局就结束），再叠帧级 HP 筛选是在同一个信号上重复加工。

**局末基地血量（判"守住"的质量）**：`stage_clear` 1145 局里 809 局基地满血、141 局 .75、
110 局 .5、82 局 .25、3 局 <.05 ⇒ 教师守得住的局大多数其实没让基地掉血，掉血但仍赢了的是少数。

---

### §158 补二：86k 在 200 it 里轮替够不够（覆盖够、重复偏多；扩到 500 it 要同时改 per_mb）

用户问：「86k 样本，在 200 it 里轮替足够吗？如果训练进展乐观，后面可能增加到 500 it 甚至更多。」
实测 `tmp/probe-def-pool.py`：

**池子有多宽**：86,596 帧来自 **1008 局**、**35 关全覆盖**。每局贡献中位 66 帧 / 均值 85.9 /
p90 183 / 最大 487；贡献最多的 5 局只占全池 **2.6%**（无单局主导）。
每关占比 0.32%（s34，280 帧 / 15 局）～ 8.43%（s32，7,297 帧）—— 按可得量自然加权，
s26 / s32 / s15 / s24 这些难关拿到的教师信号多，**s34（终局关）最薄**。

**每 iter 抽多少**：`(24576×4)/1024 = 96` 个 minibatch 步 × `demo_per_mb 128` = **12,288 帧/iter
= bank 的 14.2%**。

| iters | 累计抽取 | 每帧平均被抽 | 从未被抽到的帧 |
|---|---|---|---|
| 200 | 2,457,600 | **28.4 次** | ≈ 5e-13 |
| 300 | 3,686,400 | 42.6 次 | ≈ 3e-19 |
| 500 | 6,144,000 | **71.0 次** | ≈ 2e-31 |

⇒ **覆盖不是问题**（200 it 就已经全池覆盖，概率意义上一个都不漏）。**重复才是问题**：
静态 bank 重放 28→71 遍后，CE 容易"背这 86k 帧的答案"——只在这批具体帧上像教师，
行为不回传（这正是 §156 那条"逐帧像但不赢"的机理在另一个方向的复现）。
注意"有效独立样本"是 **1008 局**而不是 86,596 帧：同一局内帧强时序相关。

**结论 / 操作**：
- **200 it：什么都不用改。** 28 遍在 RL 主导（教师项只占 ~9% 梯度）下是安全的。
- ~~**扩到 500 it：不要只改 `iters`。** 把 `demo_per_mb` 128 → **64**：
  教师项是**均值**，砍样本数不改偏置强度（梯度占比不变），只把重放次数压回
  500 it **35.5 遍**（= 今天 200 it 的水平），还省一半前向开销。
  扩 iters 本来就要求停→开（同一窗口改 per_mb，不额外付成本）。~~
  **（2026-11-21 18:4x 作废 —— 池子翻倍后 500 it 只有 35.1 遍，见「补三」）**
- ~~**要同时保样本量与低重复，只有加宽池子**：`--defense-p 0.1 --defense-cells 16` ⇒
  **118,576 帧（+37%）**，代价是状态定义变松（把"12–16 格、其实还来得及"的帧算进来）。
  池子已基本取尽：当前口径下（0.2 / 12 格 / stage_clear）**86,596 就是全部**，没有第二份。~~
  **★ 2026-11-21 18:39 用户纠正**：「使用其它 seeds 补充采样呀！」——
  取尽的只是**这 48 个 seed**（1–48，1680 shard），不是这一口径。
  放宽阈值（变松）与加 seed（同口径更密）是**两件事**，我当时把后者漏了。见下方「补三」。
- 中段判据补充：若 `demo_bc` 降到 **< 0.5**，说明学生在这批帧上已很像教师，教师项从
  "给方向"变成"维持"，再加 iters = KL 缰绳 + 教师项双重按住策略。

### §158 补三 · 扩到 96 seeds：池子 2.02×，轮替 28.4 遍 → 14.0 遍（2026-11-21 18:4x）

`tmp/g9-demo-collect2.sh`（参数与 g9-bc-cold 逐字相同：`--action-v6 --wins 0 --near-miss-times 1`，
P=16）补 seed **49–96**：**94 秒**跑完，shard 1680 → **3360**，seed 覆盖 **96**（16 核跑满）。

| 量 | 48 seeds | **96 seeds** |
|---|---|---|
| 局数（35 关 × seeds） | 1680 | **3360** |
| `stage_clear` 局 | 1008 | 2280 |
| 其中出现压力帧的局（= 有效样本量） | 1008 | **2010** |
| 防守候选帧（0.2 / 12 格 / clear） | 86,596 | **175,113**（2.02×） |
| npz | 41.8 MB | **84.7 MB**（sha `711cc269da4886a5…`） |
| 上设备 obs | 1.00 GB | **2.01 GB**（+scalars 0.03 +extra 0.04 ⇒ ≈2.09 GB） |
| 200 it 重放 | 28.4 遍 | **14.0 遍** |
| 500 it 重放 | 71.0 遍 | **35.1 遍** |
| 1000 it 重放 | 142 遍 | 70.2 遍 |

**分布稳定性（这步是"同分布更密"还是"变了口径"的判据）**：move 边缘
`[0.1894, 0.3744, 0.1938, 0.2424]` → `[0.1913, 0.3752, 0.1929, 0.2406]`，逐项差 **<0.4pp**；
防守块画像 s38 均值 0.476、到基地 6.6 格、朝基地 53.5%、fire≠0 11.0%（48 seeds 时 0.477 / 6.6 格 /
53.5% / 11.0%）⇒ **口径没变，只是抽样更密**。

**每关仍然刻意不均衡**（按教师实际遇到压力的次数分配）：s26 8.66%（15,158）/ s32 8.04%（14,077）/
s24 6.50%（11,385）最厚；s07 0.54%（941）/ s28 0.90% / s34 **0.23%（401 帧 / 23 局）**最薄。
s34 在 96 个 seed 里只有 23 局产生压力帧 ⇒ 这一关**教师基本不允许基地被压**，不是采样不够。

**单局集中度**：贡献最多的 5 局占全池 **1.3%**（48 seeds 时 2.6%）——扩种子进一步稀释了单局主导。

**结论 / 操作（替换上一节的 500 it 建议）**：
- **200 it 保持 `demo_per_mb 128` + `coef 0.005` 不动。**
- ~~扩到 500 it 就把 per_mb 砍到 64~~ **作废**：那条是为了把 71 遍压回 28 遍；现在 500 it 只有
  **35.1 遍**（比旧版 200 it 的 28.4 遍只多 24%）。
  ★ **2026-11-22 勘误**：上一版写"砍 per_mb 会让教师项梯度减半 ⇒ 得把 coef 抬到 0.010"——**错了**。
  `demo_bc` 是对 per_mb 帧求**均值**，期望梯度与 per_mb 无关（k 只影响噪声 ∝1/√k）。砍 per_mb 的
  真实后果是"**偏置强度不变、梯度噪声 ×1.41、前向减半、重放遍数减半**"。结论（本课不动 per_mb）
  不变——35 遍本来就在安全区——但理由必须换成这一条。
- 真要提高"独立信息"只有**再加 seeds**（模板已就绪，96 seeds 只要 94 秒）；不要靠放宽阈值
  （0.1 / 16 格）——那是改状态定义，会把"其实还来得及"的帧混进来。
- **2.01 GB 上设备是可接受的**：GPU 侧是 **uint8 常驻**（`tensored_chunks` 不转 dtype），
  16 GB 卡占 13%；每步只 gather `per_mb=128` 帧（uint8 14.7 MB 的 float 视图）。

---

## §159 g9-demo 判死（教师偏置项 −9.3pp）；g9-def 仍在爬但离参照差 22pp —— **顺带证伪"kickstart 缰绳能防遗忘"**（2026-11-22 09:0x）

两条腿都在 2026-11-22 **06:01 起饿死**（rollout job `job_pending` 至今无人认领；eval 因能吃 `self`
所以最后一次在 06:03 才跑完）。下面所有读数取到它们各自最后一次 eval。面板 = A 层
`stage 2000+idx / seed 2000000001-20`，**700 局固定池、逐格配对**（`eval_dup_games` 已按 `(stage,seed)` 去重）。

| 量 | g9-def it0 | g9-def it360 | g9-demo it0 | g9-demo it220 |
|---|---|---|---|---|
| 起点 | `g9-def-bc-cold.ep55`（BC 冷启动） | — | `g7-def.it120` | — |
| 胜率 | **0.29%** | **22.14%** | **44.29%** | **35.00%** |
| k/千 | 0.45 | 1.89 | 2.65 | 2.03 |
| 基地被拆 | 92.14% | 64.57% | 49.57% | 61.14% |
| 胜局拍 | 10012 | 8262 | 6459 | 7938 |
| 斜率的全程 / 末 150 it | +5.43 / +7.65 pp per 100it | | **−3.45 / −3.58** | |

两个 it0 数的口径差：课程文件历来引 **44.43%**（= `eval_summary.wins` 311/700），逐局按
`outcome=="stage_clear"` 数是 **44.29%**（310/700）。差的 1 局是 `(stage 2034, seed 2000000012)`：
`outcome='gameover'` 但 `win=1`、12663 拍（跑过 tick 上限）——个例口径不一致，<0.15pp，
不影响结论；本文统一用 `outcome` 口径（可逐格配对）。

**g9-demo = 主判失败，该停。** 预注册主判是 it190 ≥45%，实测 **34.43%**；相对自己的 it0 配对
**−9.29pp（翻盘 119 / 翻输 184，p=2.3e-4）**；预注册的 it70 判死条件（<38% 且 k/千<2.40）在 it70
只差 0.14pp 未触发，**到 it100 两条同时满足**（36.71% + 2.28）——按预注册本该在 it100 就停。
不是"训得慢"，是**方向反了**：胜局拍 +23%（6459→7938）、k/千 −23%、基地被拆 +11.6pp
⇒ 策略变慢、更守不住基地，与"让它回防"的目标相反。

**★ 机制：`kickstart` 缰绳在第 28 轮就断了，`kickstart_ref` 从来没"包住 it120 的行为"。**
`coef = kickstart_init × kickstart_decay^(it-1) = 0.1 × 0.5^(it-1)`（`worker/schedule.py::kickstart_coef`，
house 默认值，g7-def 也是同一对数字）⇒ it1 0.10 / it5 **6.3e-3** / it10 **2.0e-4** / it27 1.49e-9；
归零阈值 `NEGLIGIBLE_COEF = 1e-9`（`common/protocol.py:961`）⇒ **it28 被机械摘掉**
（1.49e-9 > 1e-9 ≥ 7.45e-10，与实测断点逐轮吻合）。⚠ 日志里的 `kickstart` 字段是
**KL 本身、不含系数**（`backend.py:256`），所以它 it1→it27 从 0.0069 涨到 0.078 只说明
"策略在离起点漂"，不是"缰绳在收紧"——真正的力度 = 系数×KL：it1 ≈2.8% 的 policy loss、
it10 ≈0.02%、it28 起 0。顺带一条**读数陷阱**：单步 `kl` 全程稳定在 0.004–0.01（看着很健康），
但那是"相邻两版的距离"，同期"离起点"的 KL 已涨 11× ⇒ **单步 KL 健康 ≠ 没有漂移**。
所以 g9-demo 从 it28（其实头 5 轮之后就已经）到 it220 实际是
**"纯 PPO + 防守帧 CE"裸跑**，没有任何回锚项。这直接推翻 §157 里"普通块可以删，因为 kickstart 缰绳
已经包了别忘掉起点行为"那条理由——它**只在头 3–5 轮**成立。也解释了下坡的**方向**：g7-def 从 it120
裸跑是 it190 39.14% → it380 36.86%（≈−1.2pp/100it），本课 −3.45pp/100it，**同向但快 3 倍** ⇒
缰绳缺席解释"为什么会往下走"，多出来的速度是教师项那道倾斜的锅（down 份额 +6.7pp、地盘交出去）。
`demo_bc` 全程 **2.03 → 1.12**（没到"<0.5 饱和"），教师项一直有梯度 ⇒ 失效的不是信号强度，是
**目标本身**：这些状态在学生的 rollout 里几乎不出现（防守帧占比 ~7%），CE 只在共享的 move 头上
留下"向下的方向偏置"，而学生真正走到的状态没有被改善。
**bank 是翻倍后的那一份**（真机读数：`demo bank 已装载：…/demo_bank.npz 84.7MB`，
job manifest `demo_sha=711cc269da4886a5…`、`coef=0.005`、`per_mb=128`）⇒ 结论不受"是不是抽稀版
bank"这一条影响，175,113 帧 / 2010 局的那份照样判死。

**g9-def = 真在爬，但仍在洞里。** 相对 it0 配对 **+21.86pp（翻盘 155 / 翻输 2，p≈1e-43）**，k/千 0.45→1.89、基地被拆 92%→64.6%，且没平台：末 150 it 斜率 +7.65pp/100it（末 50 it 的 +19.7
是 11.4–22.1% 的震荡上沿，别当趋势）。但 **同一面板上 `g7-def.it120` 是 44.29%** ⇒ 360 轮之后
还差 **22pp**；按 +7.65pp/100it 外推要再 **~290 轮**，而课只到 it500（还剩 140 轮）⇒ **按现斜率
到不了参照**。逐关：s22 90% / s08 50% / s10 50% / s01 45% / s20 45% 最强；**s07 0% / s25 0% /
s26 0%** 一局不赢（这三关也是 demo 腿与 g7 系列的共同死穴）。

**两腿同池横截面（同 700 格，可相减）**：it0 时 demo 比 def 高 44.00pp；末次高 12.86pp
（demo 翻盘 163 / def 翻盘 73，p=4.5e-9）。**n=1 run 的纪律**：g9-demo it190 34.43% vs g7-def it190
39.14% 的 4.7pp 只能说"本次 run 没测到教师项的收益（≈1.7σ）"，不能宣判"教师项一定有害"；能确定的是
相对自己的起点掉了 9.3pp。

**下一步（按证据排序）**：① g9-demo 停课，结课报告写回 jsonc（已完成）；② 若还要试教师项，必须先解决
**"缰绳权重每轮减半"**（`kickstart_decay 0.5 → 0.99~0.995`；0.97 的尾巴只剩 2.5e-7 = 等于没修。判据别拍
decay，用闭环：让 `kickstart` 整个腿待在 0.1–1.0），否则每一条"PPO + 教师项"的腿都会在头 5 轮退化成裸跑；
③ g9-def 要么把 `iters` 延到 ~700（按现斜率才够得着 44%），要么接受"BC 冷启动 + 360 轮 = 22%"这个结论并转别的起点。

## §160 语料换口径：从「基地有压力」改成「玩家夹在威胁与基地之间」（拦截块，2026-11-22 09:4x）

**不用重跑导出**：敌我位置本来就在 obs 里（`ch5` 基地 / `ch6` 自己 / `ch7..10` 四类敌，
`src/nn/obs-encoder.ts::CH`），所以"重采"= 换筛选口径重建 bank，同一批 3360 shard 一帧不重采。
（`build_demo_bank.py` 新增 `--intercept-*` 一组参数；防守块保留但两者互斥。）

**先证伪旧口径**（96 seeds / 3360 局 / 154 万 clear 帧，`tmp/probe-intercept{,2}.py`）：

| 旧 bank（`s38≥0.2 ∧ ≤12格`）内部 | 帧数 | 教师朝威胁 | 教师朝基地 |
|---|---|---|---|
| 玩家比威胁**更靠外**（`d_pb ≥ d_tb`） | 127,675（**72.9%**） | 65.4% | **60.2%** |
| 玩家比威胁更靠里（`d_pb < d_tb`） | 47,438（27.1%） | 69.9% | 33.4% |

⇒ **旧 bank 的 72.9% 是"玩家在敌人外面、教师往家退"**。不是教师不会拦，是我们把"回防"当成
"拦截"喂了进去；g9-demo 学到的 down 份额 +6.7pp 就是这 72.9% 的直接后果。

**新口径（拦截块）**：`d(威胁,基地) ∈ [2,10]` ∧ `d(玩家,基地) ≥ 2` ∧ `d_pb < d_tb`
∧ `--intercept-nearest`（威胁同时是离玩家最近的敌）。威胁 = **离基地最近的那一格敌人**
（2×2 坦克 4 格差异 ≤1.4 格，不需要连通域）。

实测（96 seeds 全量）：

| 集合 | 帧数 | 局数 | 朝威胁 | 朝基地 | move 边缘 up/down/left/right |
|---|---|---|---|---|---|
| 旧 bank（g9-demo 用） | 175,113 | 2010 | — | **53.5%** | .191 / **.375** / .194 / .242 |
| **新拦截 bank**（sha `90abd63e…`） | **38,687** | **1700** | **67.8%** | **26.5%** | .313 / **.220** / .241 / .227 |

⇒ 标签从「近抛硬币、偏 down」变成「2.6:1 偏朝威胁」，move 边缘从 **down 最多翻成 up 最多**。
18.5 MB / 上设备 obs 0.44 GB（比旧 bank 的 84.7 MB / 2.01 GB 小一半以上）。

**池子偏小 ⇒ 轮替要配**：38,687 帧 / 12,288 帧每 iter ⇒ 200 it = **63.5 遍**（旧 bank 是 14.0）。
建议 `demo_per_mb 128 → 64`（**coef 不用动**，见 §159 的勘误：均值项的期望梯度与 per_mb 无关）
⇒ 200 it 31.8 遍，回到安全区，且前向开销减半。

**未解决**：磁盘只剩 20 GB（`tmp/g9-bc-cold/corpus` 已占 23 GB），**加 seed 扩池不可行**，
除非删掉旧语料（可重生成：48 seeds ≈ 94 s）。要更大池子必须先做这个取舍。

### §160 补 · 被用户质疑后的自纠：夹角 26°，「回防」就是「拦截」（2026-11-22 09:5x）

用户原话：「往家退，正是现在 NN 最需要学的呀。不然敌人在基地三五格外威胁基地了，player 还在
十几格外，怎么拦截？」——**对**。我上一段「72.9% 是往家退所以错」是**没验方向就下结论**。

实测（旧 bank 口径 175,113 帧，`tmp/probe-angle.py`；bias：初版把 `m.size` 当计数，已修正）：

| 集合 | 帧数 | `v_pb` vs `v_pt` 平均夹角 | 两者都朝 | 只朝威胁 | 只朝基地 |
|---|---|---|---|---|---|
| 玩家比威胁**更靠外** | 127,675 | **26.1°**（64.4% < 30°） | **55.0%** | 10.3% | 5.2% |
| 玩家比威胁更靠里 | 47,438 | **92.7°**（48.5% > 90°） | 25.5% | 44.5% | 7.9% |

⇒ 那 72.9% 里「往家退」与「迎上去拦」**是同一个动作**（夹角 26°、55% 完全同向）。
「回防 vs 拦截」这个二分**不成立**，据此建的拦截块（`--intercept-nearest` 强制的 `d_pb < d_tb`）
恰好**删掉了最该学的那些帧**（玩家十几格、敌人在基地三五格）。§160 前半段的因果结论作废。

**那 g9-demo 到底怎么坏的？** 用已训权重直接测（`tmp/probe-scope.py`，4000 防守帧 vs 4000 前场帧，
同一批权重只换集合，move 头掩码后 argmax）：

| | 防守帧 down | 前场帧（s38<0.05 ∧ ≥18 格）down | 前场帧 up |
|---|---|---|---|
| it120（起点） | 23.7% | **12.1%** | 63.7% |
| it222（终点） | 32.4%（+8.7pp） | **17.7%（+46%）** | 59.9%（−3.8pp） |

⇒ **无条件泄漏**：bank 100% 是防守帧、**没有一条反例**，共享 move 头学成"整体更爱往下"，
前场帧 down 也涨 46%。这才是 cellsVisited −16%、kills −15%、基地被拆 +11.7pp 的来源。
不是"教错了方向"，是"只教一个方向 ⇒ 变成常数偏置"。

**"加前场反例"这条路也被测死了**：教师在前场帧的真实边际是 up 30.1 / down 26.4 / left 23.0 /
right 20.5（337,391 帧 / 2234 局），而学生 it120 在同一批帧上 up **63.7%** ⇒ **教师在学生前压时
并不前压**，把它当反例等于教学生别冲。**这个教师的走位分布不是学生的好目标**（它靠瞄准/状态机
吃饭，走位接近各向同性）。

⇒ **结论修正**：语料换口径（拦截块）不能解决本课的病；单侧逐帧 move-CE 不管挑哪段状态都会漏。
要动这个方向，选项只剩：① 放弃逐帧 move-CE，转到**奖励侧**（基地压力高时对"远离基地"塑形，
已在 g7-def 用 thBreach/thDirect 一系试过）；② 保留 CE 但**隔离作用域**（move 头的 LoRA/独立塔
+ 只训该塔）；③ 给 CE 配一个**只在非防守帧生效**的学生自锚（state-gated KL），用来抵消泄漏。
拦截块 bank（38,687 帧 / sha `90abd63e…`）先留着当①/②的数据面，**不要单独上课**。

### §160 补三 · 「God 多赢的 24pp 从哪来」：**基地被拆，一对一**（2026-11-22 10:1x，用户质疑后）

用户：「如果 god ai 也不会回防，那么它多赢的 >30% 胜率从哪儿来的？实际上 god ai 会一点儿回防，
在规则层面上写死了，但是会的不多不够好，所以才要做 NN。」

**God 的防守确实是写死的**（`src/ai/god/ActionCandidates.ts` 的 `return-defense` 候选 +
`DecisionCore` 的 `defenseIntercept` 权重 550 / `baseLaneSentry` 545 / 基地受威胁时的 race·clearshot 级联）。

**账（0 star，God = 语料 3360 局 / NN = g7-def.it120 的 700 局面板）**：

| | God | NN | 差 |
|---|---|---|---|
| 胜率 | 67.9% | 44.3% | **−23.6pp** |
| **基地被拆** | **27.0%** | **49.6%** | **+22.6pp** |

⇒ 胜负差几乎全部记在"基地被拆"上（不是"杀得少"）。逐关差距集中在 s32(−68/+64)、s28(−61/+51)、
s34(−62/+37)、s30(−46/+34)、s11(−41/+44)、s24(−43/+51)；NN 在 s05(+10)、s13(+18) 上更强。

**反直觉的中间读数**：NN 放进来的基地压力**比 God 还少**（每局 s38 均值 0.1116 vs 0.1290；
守住局 0.0882 vs 0.1084 —— 守住局不存在"死得快所以压力窗口短"的截断偏差）。
但按压力分档看被拆率，NN 每一档都更差，**差距在轻中等压力最大**：

| 平均基地压力 | God 被拆 | NN 被拆 | 差 |
|---|---|---|---|
| 0.00–0.01 | 2% | 7% | +6pp |
| 0.01–0.03 | 9% | 17% | +9pp |
| **0.03–0.06** | 15% | **36%** | **+21pp** |
| **0.06–0.10** | 28% | **54%** | **+27pp** |
| **0.10–0.15** | 40% | **66%** | **+26pp** |
| 0.15–0.25 | 48% | 60% | +12pp |
| ≥0.25 | 69% | 71% | +2pp |

⇒ **NN 的病是"被压时守不住"，不是"不肯回防"**。被拆局的中位存活拍数 3932 vs God 4305（只差 9%，
p10 都是约 1915）⇒ 不是"一进来就秒掉"，是同样时长的对抗里输了。

**为什么逐帧 move 标签仍然没有区分度**（§160 补二）就说得通了：God 在压力帧里保住基地靠的是
**把进来的人打掉**（瞄准/fire control），走位只是到位手段；它的走位在守住/被拆局里一样（60.2% vs
60.5%）。所以"抄它的走位"既学不到火控，又只是换个失败方式——与 g9-demo 实测一致。

**方向修正**：防守要学的是**被压时的清场能力**，不是"移动方向"。可落地的训练侧信号（任务侧不动）：
① 对"基地 N 格内敌人的存活时间"加罚（thBreach 系的 dwell 版本，按敌人在环内的拍数计，
不是按它开了几枪）；② 或把 `kills` 拆成"环内击杀/环外击杀"两个读数，先量出 NN 在环内的击杀速度
到底差多少。
**逐帧 move-CE 这条线到此为止**（两个状态档都测过，动作与结果无关）。
## §161 环内拦截 telemetry 落地 + 首份同面板读数：**NN 的拦截率只有 God 的一半**（2026-11-22 10:5x）

用户裁定「先做第 2 条」= 把 `kills` 拆成环内/环外，量出 NN 在环内的清场速度差多少。

**口径**（`tools/sim/export-eval-game.ts::INTRUDER_RING_CELLS = 6`）：以基地中心（`BASE_POS` 2×2 的中心）
为心、Chebyshev ≤ 6 格的区域为「环」；敌人**进环**记一次（离开即删，再进再记），玩家在环内把它打掉
记一次 `ringKills`；`ringTtkMean` = 进环→死亡的平均拍数（无击杀 = -1）。字段贯通三层：
`_eval_report.json` → `worker/eval_rows.eval_row` + `trainer/batch_lanes.record` → `eval_course_once` 行。

**同面板首份读数**（`classic35` / hard / 35 关 × 20 seeds = 700 局，seeds 2000000001-20，全本机）：

| 量 | **God** | **NN `g7-def.it120`** | 差 |
|---|---|---|---|
| 胜率 | 78.9% | 41.3% | −37.6pp |
| 基地被拆 | 17.9% | 52.7% | +34.8pp |
| 清场率 `kills/enemyTotal` | 90.8% | 67.5% | −23.3pp |
| 进环次数/千拍 | 0.86 | **1.10** | +28% |
| 环内击杀/千拍 | 0.32 | 0.22 | −31% |
| **拦截率 `ringKills/ringIntruders`** | **36.7%** | **19.6%** | **−17.1pp** |
| 进环/局 · 环内击杀/局 | 4.69 · 1.72 | 5.87 · 1.15 | |
| ttk（有击杀的局） | 127.7 拍 | 140.5 拍 | +10% |

⇒ **两头都坏，但坏在"转化"更多**：NN 让人进环的次数多 28%，而**拦下的比例只有 God 的一半**
（19.6% vs 36.7%）。ttk 只差 10% ⇒ **不是"来得慢"，是"打不掉"**。
按 `拦截率 × 进环率` 分解：进环率贡献 ~1.28 倍，拦截率贡献 ~1.9 倍 ⇒ 基地被拆的 2.9 倍差距里，
**大头是拦截率**。

**逐关最差**（NN 拦截率 vs God）：s22 15% vs 59%（−44pp）、s13 15% vs 55%（−40）、s34 15% vs 50%（−35）、
s28 14% vs 43%（−29）、s32 26% vs 54%（−29）；进环数 s32(179 vs 200)、s13(20 vs 119) 特别大。

**注意**：本次 God 78.9% 与 §160 补三 的 67.9% **不同批 seed**（1-96 vs 2000000001-20），不可相减；
§160 补三 的"基地被拆 27.0%"同理不得与本表 17.9% 混用。
## §162 metrics v17：`baseIntruderTicks` 落地 + g10-press 立课 + 汇总/看板接入（2026-11-22 11:3x）

用户裁定：「都做，注意 dashboard 也要加上接入这些新指标」。

### ① 指标（v17，idx90）

`baseIntruderTicks` = 基地环内**有存活敌**的 tick 数（0..ticks）。环半径 `BASE_INTRUDER_CELLS = 6`
（基地 2×2 中心为心、Chebyshev），**两个导出器共用同一实现**
`src/nn/danger-metrics.ts::countBaseIntruders`；eval 侧 `INTRUDER_RING_CELLS` 直接别名到它，
不可能漂移。`METRICS_DIM 90→91`、`METRICS_VERSION 16→17`；Python `METRICS` / `DEFAULT_RANGES` /
布局锁 / golden 同步（`regen_reward_golden.py` 重生成，64 例）。

**⚠ 破坏性**：旧 rollout 语料是 **90 列**，v17 读不了（`metrics 形状应为 [K,91]`）。
开新腿前必须重采；BC/label 语料（obs/scalars/a_*）不受影响。

### ② 奖励项（载体 = 新课程 `nn-training/curricula/g10-press.jsonc`）

```
- wIntr*baseIntruderTicks/(ticks+1)      # wIntr = 40
```

- 形状照抄已有的 `wIdle*idleTicks/(ticks+1)`（同一族），**满量程 = 40 = 0.5×wWin**（上限纪律）。
- 典型量级：环内占比实测约 **0.33**（300 shard 抽样）⇒ 罚 ≈ −13，相对杀收入 300 约 4%。
- `validate_reward` 无 error；1 条包络 warn（`ticks=0 ∧ 计数=36000` 的退化角点，`wIdle` 同款）。
- 课程相对 g9-demo 的 diff：删 demo 三键、`kickstart_decay 0.5 → 0.99`（修缰绳）、加这一项。
- 预注册：主判 it190 ≥45%；副判基毁 ≤44%（目标量）、`inner_press_frac` 降 ≥20%、`ring_kill_rate` ≥25%；
  护栏 k/千 ≥2.4、胜局拍 +8% 内；it70 判死（基毁 >52% 且 inner_press 没降）。

### ③ eval_summary 四读数

`ring_intr_mean`（进环/局）、`ring_kill_rate`（**Σ击杀/Σ进环**，不是均值比 —— 后者会被局长度加权成
另一个量，用例钉住）、`ring_ttk_mean`、`inner_press_frac`。旧账本整键缺席 ⇒ None（unknown，不垫 0）。
用例：`tests/worker/test_eval_ring_summary.py`（2 条：正常聚合 + 旧行 unknown）。

### ④ dashboard

`metric-columns.ts` 加两列（**环内拦截** / **环内受压**）+ `EvalSummary` 四字段 + `iters.ts` 解析 +
`metric-table-cols.tsx` 渲染（rollout 主行显示 —，因为这是干净评估的面板读数）。
`dashboard bun run typecheck` 绿、`bun run test` **2214/2214**。

### 验证清单

`bun run typecheck` 703 文件绿 · dashboard 499 文件绿 · `export-rl-rollout-metrics` **23/23**（含跨语言
列数 oracle）· `eval-game-parity` **6/6** · `test_reward_golden` **64/64** · `test_eval_ring_summary` **2/2** ·
`test_offline_eval_cloud` 等 summary 族 **63/63** · 端到端：35 局 eval 行里 `baseIntruderTicks` =
0/1008/1179/1151/1641（对应 ticks 4725/1816/…，输的那局 1008/1816 = 55% 时间环内有敌）。

## §163 metrics v18：环内**事件流**两列 + g11-ringkill 立课 —— 把"进来打不掉"换成可学习的梯度（2026-11-22 18:1x）

**背景**：§162 的 g10-press 判死（结课报告写在 `curricula/g10-press.jsonc` 尾部）。病根不是系数，
是**那一项没有梯度**：`- wIntr*baseIntruderTicks/(ticks+1)` 是比率式 ⇒ Φ 每拍增量 ∝ 1/t
（3000 拍时 ≈1e-5），实测 260 轮 `ip` 从 0.1627 到 0.1751（还涨了）。更糟的是比率本身：
满池 700 局 AUC(绝对环内拍数 B)=**0.474**（毁局反而更少，同关内中位 −51 拍）、AUC(局长 T)=0.807、
AUC(B/T)=0.319 ⇒ `ip` 的判别力**全来自分母**，罚它还顺带奖励"把局拖长"（胜局拍 p50 +8.2%）。

**这一版改了什么**

1. **metrics v18（行宽 91 → 93）**：加两列**单调事件计数**（每拍增量 0/1，差分后每事件恒定金额）
   * `ringKilledCum`（idx91）= 打掉"**已进环**的敌人"的次数 —— §161 的病根就是这个事件；
   * `ringIntrudedCum`（idx92）= 进环次数（同车出环再进算两次），**只读、不上价**。
   环形几何唯一实现：`src/nn/danger-metrics.ts::inBaseIntruderRing`（rollout 侧）+ 记账
   `syncRingMembers`（进/出环/had 三态）；eval 侧 `export-eval-game.ts` 的 inline 同式。
2. **新课程 `g11-ringkill`**（起点仍是 `g7-def.it120`，其余奖励逐字继承 g10-press）：
   * 驻留罚换**累计式** `- wIntr*min(600, max(0, B − 0.08·T))`，wIntr=0.066/拍 ⇒ 满量程 **39.6**；
   * 新增**环内击杀奖** `+ wRingKill*min(3, ringKilledCum)`，12/次 ⇒ 满量程 **36**；
   * **不罚进环次数**：§160 补三 实测 NN 放进去的压力本就比 God 少，罚"来"= 推向"追出去打"。
   * 被否决的写法：`killed − 0.30·intruded`（"赤字账"）。它把比率写成线性式，但每个
     (放进来, 杀掉) 净赚 +0.7·w ⇒ **奖励"放进来再杀"**，与诊断方向相反。
3. **eval 行别名**：`eval_ring_fields` 额外给 `ringKilledCum/ringIntrudedCum = ringKills/ringIntruders`
   ——同一事件、同一环，只是 METRICS 族要这个名字（`test_eval_metric_columns` 的覆盖守卫）。

**预注册（决策点 it190）**：主判行为 `ring_kill_rate ≥ 25%`（起点 19.6%、God 36.7%）且
`ringIntrudedCum/局` 不比起点高 >10%；主判胜负 胜率 ≥ 起点（−1pp 内算平）且基毁 ≤ 起点 −3pp；
护栏 k/千 ≥ 2.4、胜局拍 ≤ +8%；**it70 提前判**：两个环内读数都没高于起点 ⇒ 停。
⚠ **起点必须在新包下重测**：v18 换行宽，g10-press 那次 it0 是借 v17 前的 `reuse` 面板
（连 `baseIntruderTicks` 都没有）。判成功必须**行为量与胜负同时**过门——两条腿都在
−1pp/100it 下坡（§162 ④），单看胜率会被那条坡吞掉。

**验证**：`nn-python-gate` **6715 passed / 13 skipped**（ruff+mypy 净；golden 64 例按 v18 重生成，
`regen_reward_golden.py` 顺手改成显式 LF——Windows 上 `write_text` 写 CRLF 会把一次重生成
放大成 18 万行 diff）· 根 `bun run check` **2873 passed** · 新用例
`tests/sim/ring-track.test.ts` 6 条（6 格边界 / Chebyshev 对角 / 出生保护不计 / 出环再进算两次 /
出环后杀不算环内击杀）· 隔离探针：两项的每步增量恒为 `+12·Δkill − 0.066·Δ过免费带拍数`。

**边界**：`ringKilledCum` 有与 `killsByKind` 同一个缺口（bomb 清屏走 `recordEnemyKill`、
**不推** `tank_destroyed` ⇒ 那一批环内击杀计不到），别在 metrics 侧补。
**所有采样节点必须换 v18 的包**（旧包 91 列 ⇒ `np_core` 形状断言响亮失败；修法是换包不是重采）。

## §235 P2 接手：预测臂退化作废 + C9 扁基线自锁（2026-12-08）

- **预测臂（P1d 权重闭环）读数作废**：逐次注入日志 `set=1/cell=0` 恒定，
  面板统计 `uniqueCellsPerEpisode=[3,2,4,6]`、`heatMarginMean=0.117` ⇒ 退化。
  归因：协变量偏移（训练分布=人类录像，闭环喂执行器自走状态）。
- **C9 BC-only 扁臂（paddle job `137ed1321e63c94f`，104 局 × 6ep，act_exact 0.8109，149s）**：
  70 局闭环胜率 **0/70**（负 18/超时 52）、均击杀 1.33；nudge 120 拍后 0/70、均击杀 0.01。
  追踪显示 idle 状态恒 `hold=1` 自锁 ⇒ 该基线不能否证 goal 层。
- 面板新增退化护栏；`--policy-flat` / `--policy-nudge` 已入 `tools/sim/goal-floor.ts`，
  v6 动作→InputLike 抽到 `src/nn/policy-v6-input.ts`。
- 下一步：DAgger（on-policy 重标注）+ 同 corpus/split 的 P1d vs 扁臂对照（paddle 腿）。
