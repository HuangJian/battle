# plan: 分层技能库 + 选项策略 + 搜索验证（v5 实施版）

> **状态：v7（2026-12-03 守家轴关账版）· 待用户批准下一步。**
> 本文是**施工唯一依据**：历史评审（k3/glm/qw）的结论已并入正文，原文摘要只在附录 A。
> 本文不改代码、不开课、不重导语料；批准后由实施 agent 按 §9 任务卡施工。
>
> **目标口径（任务侧一字不动）**：classic35 / hard / 3 命 / 0 星 / 20 敌 / 36000 拍 / **原版环（砖）**。
> **长期目标**：>90% 胜率；延伸 >95%。
> **批准边界**：先批 **P′-0（工具/状态契约）+ P′-1（证据板）**；P′-2a/2b 在状态契约与基线口径修好后开；P′-3/4/5 条件启动。
>
> **一句话**：先修测量（P′-0），再钉基线（P′-1），把“追平 God 执行器”的 A headroom 与“超过规则选择器”的 B headroom 分开测；P1 由 A 决定，不由 B 决定。执行器用 E1 地板 / E2′ 合成 candidate / E2″ 后置 / E3 最后。
>
> **v6 一句话（2026-12-03 结账，保留作背景）**：执行器、选择层、效率、超参**全部到顶**
> （单臂 76.43%，God 79.00%，胜局效率逐位相同）；但 **12 个 ≥525 胜的臂逐局并集 = 96.71%**
> ⇒ 当时的推论是「90% 是路由问题，不是能力问题；下一阶段 = P′-6 路由层」。
>
> **v7 一句话（2026-12-03 同日，**修正 v6 的推论**，作为当前指导）**：P′-6 路由层三张卡
> （瞬时路由 / 预测式时机 / 压力门控）**全部未过门**（−1.86~+2.00pp，最好一臂 p=0.94）。
> **并集 oracle ≠ 可学/可实现的选择器**——96.71% 只证明「这些行为都在手上」，
> 不证明「存在一个用当前可观测量实现的开关能挑出它们」。守家轴可用净增益**上界 ≈ +1pp**（§214 算术封顶）
> ⇒ **该轴关账。下一刀 = 清场效率（F 项）**：20 杀的**时间预算**，而不是再找一个「什么时候用哪套」的开关。

---

## 0. 阅读指南

### 0.1 角色与阅读顺序

| 角色 | 读什么 | 不读什么 |
|---|---|---|
| 实施 agent | §3 架构 → §4 契约 → §9 任务卡 → §8 门禁 | 附录 A 历史 |
| 评审/用户 | §0.5 决策 → §1 目标 → §2 证据 → §8 门禁 → §11 开放项 | 实现细节 |
| 数据分析 | §2 证据 → §5 场景 → §8 指标 → 附录 C 数字 | 训练代码 |

### 0.2 术语

- **A 追平 headroom**：`intent-oracle/P1 − per-tick NN`；约 35pp 量级；决定 P1 开闭。
- **B 超越 headroom**：`oracle search − intent-oracle`；0.7–1.6pp 量级；只决定搜索/参数化。
- **E1**：白名单子链，只过滤 candidate id，**不能注入 target**。
- **E2′**：合成 `nn-option` candidate，进现有 `thinkImpl→runChain→endFrame`，可注入 option/target/param。
- **E2″**：独立 `OptionExecutor`，持 `GodAIInput` 当函数库，不跑 runChain；会绕过 tick 生命周期，后置。
- **E3**：纯 primitive 重写；`goal-god` 0.0%，最后。
- **cold-start headroom**：分支从干净 executor 状态开始，不是“同状态切换 option”的价值。
- **CRN**：common random numbers；世界流共享 snapshot，executor 流同种子独立。
- **P1**：选择层训练卡（= P′-4a 的选择层线）；不是任务卡编号前缀。

### 0.3 事实基线（引用必须带口径）

| 项 | 数字 | 口径/出处 |
|---|---|---|
| 当前起跑线 | **39.7%** | g11-ringkill.it580，同池 700 局 |
| 44.43% | 单点峰/参照点 | g7-def.it120，`eval_summary.wins` 311/700 |
| 44.29% | 逐局 `outcome` 310/700；差一局 | §150/§155 |
| God 同面板 | **78.9%** vs NN 41.3% | §161，700 局，seeds 2000000001-20 |
| God 另一池 | 67.9% vs NN 44.3% | §160 补三，3360 局，seeds 1-96；不可与 78.9 相减 |
| 环内拦截率 | God 36.7% vs NN 19.6% | §161；ttk 127.7 vs 140.5 |
| 清场 | God kills 17.96 vs NN 13.15 | §153，0★ 210 局 |
| 吞吐 | 胜局 3.01 杀/千 ≈ 出怪上限 3.10；0 死败局 1.67 | g11b-horizon 头注 |
| 当前 StudentNet | **73,668** 参数（v6+policyExtra） | `worker/models/student.py` |
| deploy-budget | baseline 76,519 / max 800,000；P′-5 entity = 106,663 | `nn-training/deploy-budget.json` |
| conv 输入 | **19ch**（17 obs + 2 coord）硬编码 | `src/nn/conv/conv-shape.ts` |
| **P′-2a-A（2100）** | **+25.5pp**，stage-cluster LCB95 **+20.4pp** | intent-oracle 63.6% − g11-bare 38.0%；§165 |
| **P′-2a-B（2100）** | **+3.0~3.2pp**（H=120/240/480；H=60 不过） | oracle-search − intent-oracle；LCB +0.9~1.1；§165 |
| **E1 地板** | 63.6%（God 80.4%，差 **16.8pp**） | 未过 `God−3pp` ⇒ E2′ 是关键路径；§165 |
| **P′-2b0（状态级）** | overall **0.059**（H=120）；5 层 CI>0 | Φ 量纲；base_pressure 0.112 / ring_enemy 0.091；§166 |
| **P′-2b1（执行器轨迹）** | action **0.049** / option **0.039**（H=120）；5 层 CI>0 | 零训练 headroom；b1≈b0 的 83%；§169 |
| **P′-5 entity（600 iters）** | 700 局 **385 vs 384（+0.14pp, p=1）**；两臂 vs def **+6.3/+6.1pp** | 增益来自训练量，不是 entity；§181 |
| **★ 当前主臂（2026-12-03 修正）** | **75.43%**（528/700） | `hier-option-def.it408` + `--target-mode defense`（与训练口径一致）。**此前全天误用 nearest，得 54.29/72.43 —— 全部作废**，见 §205 |
| **口径错误留档** | 旧 nearest 54.29% / 新代码 nearest 72.43% / defense 75.43% | `intent_target` 只进训练侧，eval 必须显式 `--target-mode defense`；判据 = 日志里有 `targetMode=defense` 行 |
| **四格同口径重测（2026-12-03）** | 策略 **54.29** / E1 **74.00** / noFilter **71.86** / God **79.00** | 同一 700 局面板、同执行器修复后；E1 `intent-oracle` 首次接回统一入口 |
| **headroom 分解（★ 2026-12-03 二次修正）** | **策略 75.43 已超 E1 74.00（+1.43pp）**；真正要追的是 **God − 策略 = 3.57pp** | 选择层 headroom **为负**（NN 的选择已优于 God tagger 的意图）；§198 的 +19.71pp 是 nearest 口径的产物，作废 |
| **★ 选择层之谜（终解）** | 策略 99.4% 恒选 HUNT、tagger 99.3% 同；**balanced acc 33.55% ≈ 随机** | 选择层没有 headroom；差异全在「HUNT 怎么执行」 |
| **★ 执行路径 A/B（决定性）** | 策略 **54.29%** → 同一权重 + `targetKind='none'`（纯委托）**76.43%** | **+22.14pp（LCB +18.18，p<10⁻⁴）**；与 E1 74.00 / 固定 HUNT 75.14 / God 79.00 两两不显著 |
| **白名单不是损失** | `E1 − noFilter` = **+2.14pp**（LCB −1.07，p=0.306） | 点估计为**正**：意图白名单是信息注入，不是候选集裁掉 |
| **opening 方案 A（按需接管，2026-12-03）** | 基线 **75.43%** → A(stuck=10) **76.29%**（534/700，+0.86pp，LCB −0.55，**p=0.405 未测到**）；b/c 仅 15/21 | 判据 = **连续 10 拍零位移**才借 controller 动作，**不看关卡 id**（可泛化到新关卡）；全接管/C 是 39/39、39/42 的大面积翻转。2014 由 C 的 13/20 恢复 17/20、2004 12→16/20。**opening 线天花板 ≈1–2pp**（2033 全救只值 +0.43pp），§210 |
| **P′-4c α 网格** | 12 格，11 格 p>0.29；唯一显著格被邻档证伪 | **零均值扰动**；`reports/option-low-alpha-grid-20261203.md` |
| **承诺时长（replanEvery）** | 5 档（5/10/60/120/240）最大 **Δ 3.14pp**（p=0.222），LCB 全负 | **不是旋钮**；commit 桶撤销；`reports/option-commit-ticks-20261203.md`、§197 |
| **★ 池分解（defense, 700）** | both_win **433** / only_us **95** / **only_god 120** / both_lose **52** | `tmp/e1-gap/{def-policy,god}`；90% = 630 ⇒ **差 102 局**；only_god 全救 = 648 = **92.6%**（**不需要动 both_lose**） |
| **★ 单臂 vs 并集（v6 结账）** | 我方单臂最好 **76.43%**；**12 个 ≥525 胜的臂并集 677/700 = 96.71%**；5 个 ≥530 并集 **92.57%**；29 臂并集 99.43%（仅 4 局无解） | 逐局 oracle、**事后**期望上界 ⇒ 只证明「行为都在手上」，**不证明选择器可学**；`tmp/union-good.py` |
| **only_god 掉速点** | 前 1000 拍**逐位相同**；1500 起分叉；5500 拍 **−2.88 杀**；首杀我们更早（695 vs 736）；存活 4150 vs 5820 | `def-policy-kt` vs `god-kt` 的 `killTrace`，逐 500 拍均值；`tmp/pool-def-kt.py` |
| **only_god 死时杀数** | 15–19 杀 **42 局** / 10–14 杀 29 / 5–9 杀 29 / 0–4 杀 20 | **七成打到 10 杀以上才输**；不是「打不动」，是「清场没清完基地先倒」 |
| **死因（两口径）** | 基地被拆 **86%**（hunt-fix）/ **89%**（defense）；玩家 78% 几乎没死（0 死 71 + 1 死 63） | §200 / §206；超时 **0 局** |
| **targetMode 二值切换 oracle** | nearest 507 / defense 528 / **并集 589 = 84.14%**（**+8.71pp，61 局**） | 两臂**只差**「IB/HOLD 受压窗口打谁」（HUNT 已纯委托、不受影响；受影响窗口 ≈7%）；`tmp/oracle-switch.py` |
| **已测空的旋钮（合并清单）** | commit 5 档 / α 12 格 / 转向纪律 / 去抖 N=2·N=3 / 守家四层（−11.9…−33.7pp）/ 守家 E1 两层（+2.14pp 不显著）/ **守家时机（race 4/6/8）与瞬时路由（三条规则）** / **压力门控（四档）** / opening 全系（≤1–2pp） | §197、§201、§202、§207–§214；**守家轴可用净增益上界 ≈ +1pp**（`experiments.md §214` 算术封顶） |
| **守家轴交互（★ 唯一正面发现，但不可兑现）** | 效应按**本局累计受压占比**翻符号：低压力局 **−4.9~−5.6pp** / 高压力局 **+4.9~+5.5pp** | 处理前分层（分层量取**基线自己**的 `threatened/replans`）；两池合并 DiD **+7.81（SE 2.57，LCB +2.77，z 3.03）**；在线门控后 DiD +4.70（z 2.16）但**净 +0.4pp**；`nearest` 同向 ⇒ 任何「更守家」的偏离都服从它 |
| **静止率与胜率反向** | 总静止 **28.79%→23.87%**（−54.89‰，SE 3.07）伴随胜率 **528→160（−52.57pp）**；**34/35 关**同向 | §213；**「降卡住率」不是可优化目标**；`idleTicks` 才是累计（`stuckTicks` 是 max） |

### 0.4 不可违反的边界

- **任务侧不动**：命数/敌数/关卡形态/终局标准/难度；**原版砖环**；不改 `g7-def.jsonc` 的错注释（课程字节进 `course_fp`）。
- **One Author**：只有 `Simulation` 改 `World`；NN/executor 只读。
- **确定性**：固定步长；随机只走 seeded RNG；Simulation 禁 `Math.random()`；replay 逐字节/容差契约。
- **TS 可复现**：BN-free；ReLU/softmax/GRU/attention 可手写；权重 JSON 同源；golden 对拍。
- **训练入口**：控制台或同源 API；不裸跑 per-course `run_rl`（AGENTS §5）。
- **不改 God 默认参数**：P′-0/P′-3 不得为覆盖率开 `carvePathMode` 等；开 = 新纪元三件套，另案。

### 0.5 一页纸决策

| # | 决策 |
|---|---|
| D1 | 执行器：**E1 地板 / E2′ 合成 candidate 主候选 / E2″ 后置 / E3 最后**；不把 `Candidate.evaluate()` 当无状态技能 |
| D2 | 首版 option：**3 类动作**（`HUNT/INTERCEPT_BASE/HOLD`）+ **嵌套修饰维度** `targetKind`（enemy/anchor/powerup）与 `pathMode`（direct/break/detour）；5 类留作后续消融 |
| D3 | P′-2a 拆 **A 追平 / B 超越**；A/B 均 2100 局 LCB>0；700 只筛查；**P1 由 A 决定**，B 只决定搜索/参数化 |
| D4 | 先 **P′-0 工具/状态契约**；`GodAIInput` 必须 capture/restore 或 replay，否则分支只叫 cold-start |
| D5 | P′-2b 拆 **b0 NN→NN / b1 executor→executor**；强制 tick 走 forceTick/endFrame |
| D6 | B8/B10 先做 **interim baseline 分叉**；进 P′-4 前训练化 fire mask/action lineage |
| D7 | Mask 分 **L0 硬约束** / **option 软约束白名单**；“不迎弹”不是硬 mask |
| D8 | throughput 是一等公民：`kills/1000`、首杀、shots/kill、travel/kill |
| D9 | 评估三池；**700 开发目标 85%（点估计）**；**90 用 C（2100 筛查→3500 确认）**；**95 先不做** |
| D10 | 模型 73,668；目标 0.4–0.8M；先修 deploy-budget；conv 19ch；24 动作四端联动 |
| D11 | 课程 **B 小家族**（`hier-option-3` 主用，5/-5p 后续）；Paddle **B**：twin/parity/fail-closed |
| D12 | 执行边界：P′-0 + P′-1 先批；P′-2a/2b 后开；P′-3/4/5 条件 |
| **D13** | **v6（2026-12-03）**：P′-0…P′-5 全部结清，结论「已到顶」；**唯一新开的是 P′-6 路由层**（§9.10）。90% 的缺口是路由而非能力（12 臂并集 96.71%，单臂 76.43%）。不再做任何「更多/更少/更长/更短」型旋钮实验。 |
| **D14** | **v7（2026-12-03 同日）**：**P′-6 全部结账且全负**（瞬时路由四臂 ≤+2.00pp、预测式五臂 −0.29~−1.86pp、压力门控净 +0.4pp）。D13 的「路由而非能力」是**并集 oracle 的过度解读**：oracle 只证行为在手上，不证选择器可实现。唯一正面发现「按局类型翻符号」的交互（两池合并 DiD +7.81 / z 3.03）**在线上门控后净效应仍 ≈0**，且算术上封顶 +1pp。⇒ 守家轴关账，主轴改**清场效率（kills/千拍 与 20 杀的时间预算）**。 |

---

## 1. 目标与成功标准

### 1.1 任务口径

- classic35 / hard / 3 命 / 0 星 / 20 敌 / 36000 拍 / 原版砖环。
- 评估用同 (stage,seed) 配对；不跨池相减。
- 不降难度；不用 God 表现做关卡/门/梯度判据。

### 1.2 目标分层

| 层 | 目标 | 判定 |
|---|---|---|
| **A 追平** | `intent-oracle/P1` 显著高于 per-tick NN 39.7% | A 决定 P1 开闭；约 35pp 量级；2100 LCB>0 |
| **B 超越** | 搜索/参数化选择高于规则选择器 | B 只决定搜索/参数化；0.7–1.6pp 先验；2100 LCB>0 |
| **85% 开发** | 700 局点估计到 85% | 开发目标；不作最终 LCB 声称 |
| **90%** | 低层 residual/搜索超过 God 执行器 | **C：2100 筛查 → 3500 确认** |
| **95%** | 长尾/结构性可行 | **先不做**；90% 过后再定 |

> **2026-12-03 结账：上表第三行的措辞已过时。** 90% 现在不是「超过 God 执行器」——
> 执行器兑现只剩 3.57pp（God 79.00 − 策略 75.43），且胜局效率逐位相同。
> 新算术（defense 口径 700 局）：**90% = 630，现 528，差 102 局**；`only_god` 池正好 120 局
> ⇒ **救回其中 85% 就到 90%**。而 12 个已实现臂的逐局并集是 **96.71%** ⇒ 瓶颈是**路由**。详见 §2.7。

### 1.3 非目标

- 不改任务侧；不追求 10M+ 参数；不在第一版做完整 MuZero/Dreamer。
- 不先训选择层再测 headroom；不用 `oracle−intent-oracle` 门控 P1。
- 不把 God AI 当 policy；不复用固定 `ACTION_WEIGHTS`/`runChain`。

### 1.4 成功标准

- **机制成功**：每张卡过 §8.3 的可执行谓词；不是只看胜率。
- **统计成功**：确认门 one-sided 95% LCB > 预注册阈值；n=1 run 噪声 ±5pp；30 iter 级腿间差 <5% 只说“没测到”。
- **交付成功**：`bun run check` 绿；TS/Py golden；旧线可回退；文档/账本齐。

---

## 2. 证据与诊断

### 2.1 历史谱系（只列与架构有关）

| 时间 | 事件 | 数字 | 教训 |
|---|---|---|---|
| 2026-08 | Intent NN（8 类意图 + God 执行器） | hard 2100 局 **75.0%**（旧代码）；oracle 76.6%@36；同 cadence oracle@30 73.4 vs NN@30 75.0 | 分层选择器可行；**God 执行器值钱**；与当前池不可相减 |
| 2026-08/09 | Goal-Space（676 格 + 新执行器） | T9a −78.8pp；goal-god 执行器 **0.0%** | **0% 是执行器自己的**，不是目标空间大小 |
| 2026-11 | per-tick 策略（当前线） | g11.it580 **39.7%**；g7-def.it120 44.43% 单点峰；it190 39.14%；it380 36.86% | 端到端小网无稳定提升方向 |
| 2026-11 | 教师逐帧 BC | g8 0.15–0.57%、g8b 1.93–9.14%、g9 冷启 0.43–0.71% | 逐帧 BC 判死；option 层 BC 未证 |
| 2026-11 | §153/§160/§161/g11b | God 78.9 vs NN 41.3；环内拦截 36.7 vs 19.6；首杀中位 945 拍 | **低层转化/吞吐是主瓶颈** |

### 2.2 同面板诊断

- **God 不是“守家的人”**：离基地更远（13.0 vs 9.5 格）、5 格内时间只有 NN 一半；强项是清场（kills/千 3.29 vs 2.52）。
- **NN 不是“不肯回防”**：压力比 God 还少；被压时守不住（§160）。
- **不是“来得慢”**：环内 ttk 只差 10%；拦截率只有 God 的一半。
- **吞吐**：胜局 3.01 杀/千 ≈ 出怪上限 3.10；败局 1.67；0 死败局首杀中位 945 拍。
- **结论**：先拿 A（追平 God 执行器），再找 B（超过规则选择器）与低层 residual/搜索。

### 2.3 两个 headroom（不许混）

| 问题 | 对照 | 量级 | 决定 |
|---|---|---|---|
| A 追平 | `intent-oracle/P1 − per-tick NN` | 计划 ~35pp；**实测 +25.5pp（LCB +20.4）**；**2026-12-03 同口径重测 = +19.71pp（LCB +15.75）** | P1 开闭 |
| B 超越 | `oracle search − intent-oracle` | 计划 0.7–1.6pp；**实测 +3.0~3.2pp（H≥120）** | 搜索/参数化开闭 |
| C 执行器兑现 | `God − intent-oracle` | **未计划；2026-12-03 实测 +5.00pp（LCB +1.52），其中 ~2.14pp 是双实例 RNG 底噪** | **不构成方向：≤3pp 有效** |

> 最坏情况：B=0 但 A 很大。若用 B 门控 P1，会在拿到最大一块已知收益前停线。
> **2026-11-28 实测更新**：A/B 都已确认（2100 局）；A 的幅度比计划低约 9.5pp，
> B 的上界比计划高约 1.5–2.5pp；E1 仍差 God **16.8pp** ⇒ 关键路径是 E2′（P′-3）。
>
> **2026-12-03 更新（两次，后一次推翻前一次）：A/B 已被「四格同口径」重测重写。**
> 第一次只重测了策略腿（54.29%），按旧 oracle 64.3 推出「选择层 10.0 / 执行器 16.1」；
> 随后把 E1 接回统一入口并补了 `noFilter` 诊断臂，**四格同面板**得到：
> 策略 **54.29** / E1 **74.00** / noFilter **71.86** / God **79.00**。
> ⇒ **真正的分解是：选择层 +19.71pp（LCB +15.75）、执行器兑现 +5.00pp（LCB +1.52）**，
> 而且那 5pp 里约 2.14pp 是两个 God 实例 RNG 分化的底噪（`E1−noFilter` 不显著）。
> **结论：执行器几乎到顶（≤3pp 有效），剩余 19.7pp 全在选择层。** 下一阶段只做选择层。
> 旧记的「A ≈ 25.5pp / E1 差 God 16.8pp」是**旧执行器口径**的数字，一律作废，不得再引用。
>
> **2026-12-03 第三次更新（终解，推翻上一条的「选择层」归因）：** 选择层一致率诊断显示
> 策略 **99.4% 恒选 HUNT**、tagger 99.3% 同，balanced acc **33.55% ≈ 随机**
> ⇒ **选择层没有 headroom**。真正的差异在「HUNT 怎么执行」：`buildOptionCommand` 在有敌时
> 给 HUNT 填 `targetKind='enemy'` ⇒ `NNOption` 自己导航/开火，绕过 God 的 7 候选链。
> 只把 `targetKind` 强制 `'none'`（`--option-delegate`，同一权重同一选择）：
> **54.29% → 76.43%，+22.14pp（LCB +18.18，p<10⁻⁴）**，与 E1 74.00 / 固定 HUNT 75.14 /
> God 79.00 两两不显著。⇒ **P′-4a 的执行路径有 22pp 级缺陷；选择层与低层头的全部后续
> 实验都要在修好这条路径后重跑。** 证据 → `reports/option-exec-path-20261203.md`、§199。

### 2.4 God 缺陷（按 hard 默认对账）

| 缺陷 | hard 默认 | 现状 |
|---|---|---|
| 追击不预判 | `pursuitTailMode:7` / `predictiveFireGate:1` | **已开**；仍缺按局面选择追/切角/放弃 |
| 不会清墙 | `baseConnectClearMode:1`；`carvePathMode:0` | **部分已开**；仍缺拆/绕权衡，且 baseConnectClear 一次性 |
| 冰冻期目标摇摆 | `huntCommitTicks:0` | **仍开**；HUNT + commit 桶对症 |
| 防守拦截条件死 | `defenseInterceptMode:1` / `baseLaneSealMode:2` | 条件/ trade-off 手写 |
| 躲弹固定规则 | `dodge-l0` | 安全层，不是策略 |
| 固定仲裁 | `ACTION_WEIGHTS` + `runChain` | 只读教师，不复用 |

### 2.5 已排除路线

- 继续加标量/`POLICY_EXTRA`（obs-v5 四次阴性）。
- spatial tower（关闭）、`policyExtra` 本身（y27-clear −2.3pp）、K→5（关闭）。
- 676 格 goal 从零学（T9a −78.8pp）。
- 只靠 reward shaping 教守家（§148 三杠杆零）。
- 纯 primitive 新执行器（goal-god 0.0%）。
- **【2026-12-03 新增】** commit 桶 / `replanEvery` 5 档（§197）、α 12 格（§195）、
  **转向纪律与转向去抖 N=2·N=3**（§212/§213）、**「降低静止率/卡住率」本身**（§213，34/35 关反向）、
  **守家四层**（§201，−11.9…−33.7pp）、**守家 E1 两层**（§202，+2.14pp 不显著）、
  **opening 全系**（§207–§211，天花板 1–2pp；对 God 也是负的）。
- **【结论】** 执行器侧与超参侧**已无未测的旋钮**；再往下调任何"更大/更小/更多次"都是零均值扰动。

### 2.6 结论

**先测量，再训练；先拿 A，再谈 B；执行器用 E2′，不是独立 executor。**
（A 已于 2026-12-03 结清：策略已超 E1，剩余 3.57pp 属执行器兑现，不是选择层。）

---

### 2.7 ★ v6→v7 结账：能力齐全，但「路由」这条推论已被**当日证伪**（2026-12-03）

**一句话**：29 个已实现的「我方行为」里单臂最高 **76.43%**，但 **12 个 ≥525 胜的臂逐局并集
= 677/700 = 96.71%**（5 个 ≥530 并集 92.57%；全部 29 臂并集 99.43%，只有 4 局无解）。
v6 由此推出「90% 不是做不到，是『什么时候用哪一套』没解」。

> ★ **v7 修正（同日，`experiments.md §214`）**：这条推论**错了**，错在把 oracle 上界当成可达。
> P′-6 三张卡把「什么时候用哪一套」在**两个最有希望的维度**上各测一遍：
> ① 瞬时路由（受压/进环时打威胁者 vs 打最近者）：四臂 **≤ +2.00pp**，反向对照更好；
> ② 预测式时机（提前 4/6/8 格开始回防）：五臂 **−0.29~−1.86pp**，触发 33~36% 窗口、82% 局轨迹真被改写，结果不动；
> ③ 压力门控（按局内累计受压占比条件化）：选局准确（8.6 倍集中度）但净 **+0.4pp**。
> ⇒ **96.71% 的正确解读是「这些行为都在手上」，而不是「存在一个可实现的选择器能挑出它们」。**
> 缺的不是开关，是**能提供选择信息的观测量**（这局会不会变高压局，前 40 窗口看不出来）。
> **主轴改清场效率**：only_god 的死因链是「清不完」不是「没守住」（下方 §2.7-2 的 −2.88 杀/5500 拍）。

> **这条上界的诚实边界**：并集是**逐局、事后**的选择 ⇒ 它是「一个完美的局面级路由器」
> 能拿到的期望值上界，**不证明路由器可学**，也不等于「把 12 个臂做成 option 就能 96%」。
> 它的用途只有一个：**否掉「必须造新行为才能过 90%」这个假设**，把预算从"造"移到"选"。

#### 1. 池分解（defense 口径，`tmp/e1-gap/{def-policy,god}`，700 局）

| 池 | 局数 | 含义 |
|---|---:|---|
| both_win | **433** | 都赢 |
| only_us | **95** | 只有我方赢（含 2019 Bastion 反超） |
| **only_god** | **120** | God 赢我输 = 差距主场 |
| both_lose | **52** | 都不赢（2033 Battlement 占 15） |

**90% = 630，现 528 ⇒ 差 102 局**；only_god 120 全救 = 648 = **92.6%**
⇒ **只要救回 only_god 的 85% 就到 90%，完全不需要动「God 也输」的 52 局。**

#### 2. only_god 120 局：不是打不动，是掉速 + 基地先倒

逐 500 拍平均 kill（`killTrace`）：

| tick | 500 | 1000 | 1500 | 2500 | 3500 | 4500 | 5500 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 我们 | 0.27 | 1.46 | 3.12 | 6.28 | 9.57 | 12.17 | 13.50 |
| God | 0.27 | 1.46 | 3.52 | 7.28 | 11.21 | 14.50 | 16.38 |
| 差 | 0.00 | **0.00** | −0.40 | −1.00 | −1.64 | −2.33 | **−2.88** |

- **前 1000 拍逐位相同**，首杀我们还更早（695 vs 736）⇒ **开局不是缺口**。
- 分叉从 1500 拍开始单调拉大 ⇒ **「第 3 杀之后」持续掉速**，不是某一拍崩掉。
- 存活 4150 vs 5820 拍；死因 **基地被拆 103/120**。
- 死时杀数：**15–19 杀 42 局**、10–14 杀 29、5–9 杀 29、0–4 杀 20
  ⇒ **七成打到 10 杀以上才输，35% 打到 15+ 才输**。「差一点」是主形态，不是「打不动」。

#### 3. 唯一还没被否掉的杠杆：`targetMode` 是**全局常量**

`nearest`（507）与 `defense`（528）**权重、槽选择、执行器全同**，唯一差别是
「IB/HOLD 在受压窗口里打谁/守哪侧环格」（HUNT 已纯委托，**不受 targetMode 影响**；
受影响的窗口约占 **7%**）。但两臂逐局并集 = **589 = 84.14%（+8.71pp / 61 局）**。

⇒ **一个 7% 窗口里的二值选择，杠杆 8.71pp，而它现在被写死成全局常量。**
这正是"选项层"该管的事，而当前选项层 99.4% 恒选 HUNT、退化成常量 ⇒ **不是选择层没用，
是选项集里没有值得选的东西**。

#### 4. 由 §2.7 推出的下一步判据

1. **先做「窗口级路由」的零训练验证**：把 `targetMode` 从构造期常量改成**逐 replan 决策**
   （规则版先行），看能吃到 8.71pp 里的多少。吃不到 ⇒ 说明二值选择的条件不可观测，
   路由假设本身要证伪。
2. **收尾段（kills 10→20）单独看**：42 局打到 15+ 杀才输 ⇒ 这一段的行为（边清场边回防）
   在 6 槽里**根本没有**（§201），而 §202 用 E1 路径测的守家两层只有 `INTERCEPT` +2.14pp（`RETURN_DEFENSE` 仅 +0.14/+1.29），全不显著
   ⇒ 窗口定义（`threatened` = 已经受压）太晚，要换成**预测式**。
3. **不再做的事**：任何以「更多/更少移动」「更长/更短承诺」「更大/更小 α」为旋钮的实验。

---

## 3. 系统架构

### 3.1 三层系统

```
Tier 1 快速策略先验（每决策 6–20Hz）
  global map CNN + local crop + entity tokens → attention → GRU
  → option head + targetKind/pathMode/target/param/commit + low-level head + aux + value
Tier 2 搜索/验证器（离线教师；关键局面在线）
  真模拟器 1–2 ply + 小价值网/启发式
Tier 3 技能执行器（每拍）
  E1 / E2′ / E2″ / E3 + L0 硬约束 + option 软约束
```

> **分阶段**：P1/P′-1/P′-2 只用现有 `17+46+57` + option 头；local crop/entity/GRU 是 P′-5 的单机制，不提前上。

### 3.2 执行器四路线

| 路线 | 机制 | 现成度 | 已知水平 | 首版 |
|---|---|---|---|---|
| **E1 白名单子链** | `_candidateOverride` 过滤 candidate id；**不能注入 target** | 全部现成；`--policy intent-oracle` 可测 | 旧代码 hard：oracle 73.4–76.6%、NN 75.0% | **地板/option-only** |
| **E2′ 合成 candidate** | 注册 `nn-option`，进 `thinkImpl→runChain→endFrame`；读 option/target/param/commit | 需新建（中）；接口具备 | 未测；先 byte-identical | **主候选** |
| **E2″ 独立 executor** | 持 `GodAIInput` 当函数库，逐 tick 调 Impl，不跑 runChain | 需新建（大）；绕过生命周期 | 未测；高风险 | **后置** |
| **E3 纯 primitive** | perception + A* + 谓词，火控重写 | 需新建（大） | goal-god 0.0% | **最后** |

**E2′ 关键收益**：保留 per-tick 前缀、缓存失效、turn gate、RNG 位置、跨 tick tracker；天然支持 target/param；等价性门=委托 God candidate 时行为逐字节一致（telemetry/branch label 除外）。

### 3.3 数据流

```
ObsEncoder → P1 policy (option/target/param/commit)
  → E2′/E1 executor (per-tick actions)
  → World/Simulation
  → shard: obs/scalars/extra/option/low-level/mask/logp/μ/seq_id/h0
  → PPO / DAgger / search labels
```

### 3.4 复用边界

- **复用**：`canStep`、几何/弹道谓词、`findPath`、A*、FireControl 纯函数、GodAIInput 的导航/火控 Impl（仅在 E2′/E2″ 的正式生命周期内）。
- **不复用**：`ACTION_WEIGHTS`/`runChain` 固定仲裁；`Candidate.evaluate()` 当无状态技能。
- **DecisionCore**：只读教师/对照；`canStart/commit` 双阶段拆分另案（God-AI 行为等价重构 + golden）。

### 3.5 关键决策 D1–D12

见 §0.5；施工时不得违反。新增决策必须写进 `DECISIONS.md` 并同步本文。

---

## 4. 接口与数据契约

### 4.1 OptionDecision

```ts
type OptionDecision = {
  optionId: 'HUNT' | 'INTERCEPT_BASE' | 'HOLD'
  targetKind: 'enemy' | 'anchor' | 'powerup'
  targetId: number
  pathMode: 'direct' | 'break' | 'detour'
  paramBucket: number    // 0..2，按 option 解释
  commitBucket: number   // 0..2 → 120/240/360 tick
}
```

**语义**：

- `PICKUP` = `targetKind='powerup'`（挂在 HUNT/HOLD 下，不是第 5 类）。
- `BREAK_OR_DETOUR` = `pathMode`（direct/break/detour，不是第 5 类）。
- `HUNT` 语义是“seek 目标”：target 可以是 enemy 或 powerup；HOLD 的 target 可以是 anchor 或 powerup。

**联合分布**（自回归，第一版全离散）：

```
π(o | s,h) = π(option) · π(targetKind|option) · π(target|option,targetKind)
           · π(pathMode|option,target) · π(param|option,target,pathMode)
           · π(commit|option,target,pathMode,param)
```

每个头有 mask：

- `targetKindMask[s, optionId]`：HUNT 支持 enemy/powerup；HOLD 支持 anchor/powerup；INTERCEPT_BASE 支持 lane/anchor。
- `targetMask[s, optionId, targetKind]`：该 targetKind 下的 token/槽。
- `pathModeMask[s, optionId, target]`：无砖强制 `direct`；有砖才允许 break/detour；L0 禁止拆基地保护环。
- `paramMask / commitMask`：按 option/target/pathMode 约束。

记录：option/targetKind/target/pathMode/param/commit、终止原因、低层动作由 executor 还是网络决定。

> **已拍板：3 类动作 + 嵌套修饰维度**。`BREAK_OR_DETOUR/PICKUP` 是动作因子，不是只诊断的 aux；联合 logp 精确，不需要 override μ；5 类留作后续消融。

### 4.2 低层动作

- **P1**：沿用现有 v6 三头（hold2/move4/fire3），legacy 5/2 默认；不训练低层。
- **P′-4**：24 组 `(hold,move,fire)` 联合或 `π(hold)π(move|hold)π(fire|hold,move)`；joint mask；schema/rollout/loader/TS 四端联动。
- **耦合事实**：`hold[0]` 必须在最终 move 后由 `restrictAdvanceMask` 更新；三头独立 masked softmax 会失真。

### 4.3 观测

- **P1/P′-1/P′-2**：现有 `17×26×26 + scalars 46 + extra 57`。
- **P′-5 候选**：global map 17ch（保持 conv 19ch 内核）+ local crop（候选几何通道）+ entity tokens（≤24）。
- **不新增手写长尾标量**；obs-v5 已四次阴性。
- **主图不变** ⇒ 现有 conv 内核/ABI 可继续用；local crop 复用得把通道 padding 到 19，否则新建 kernel。

### 4.4 行为分布与 override

- **P1**：只要 option 选择本身不被 override；被 override 的步 `policy_mask=0`。不需要完整 μ。
- **P′-4**：完整定义 `μ(a|s)=Σ_b π_old(b|s)·I[T(b)=a]`；或显式 mixture `μ=(1−α)π+α q_T`。
- **Residual**：`π_exec = mask[(1−α(s))·q_executor(a|s) + α(s)·π_residual(a|s)]`；`q_executor` 必须是显式分布，不是 argmax 向量混合。
- **训练默认关闭不可证明的 override**；L0 只部署/消融。

### 4.5 技能注册表 / E2′

```ts
interface Skill {
  id: string
  targetKind: 'enemy'|'anchor'|'powerup'|'lane'
  paramSchema: ParamSchema
  precondition(w: World, s: State): boolean
  start/step/shouldTerminate/serializeState
  hardMasks: MaskSet
}
```

E2′：

- 注册 `nn-option` candidate；
- `evaluate(self, ctx)` 读 NN decision，调用现有 Impl，设置 `_moveDir/_fire`，返回 true；
- 外层仍走 `thinkImpl→runChain→endFrame`；
- reflex 需要时把 `dodge` 加入白名单。

### 4.6 Mask 分层

| 层 | 内容 | 可覆盖 |
|---|---|---|
| **L0 硬约束** | 引擎非法动作、直接打自己基地/保护环、出界 | 否 |
| **option/reflex 软约束** | 不打钢墙、不空枪、对枪消弹、预开火、拆砖、堵枪眼、换向 | 可由 option/搜索/residual 覆盖 |

> “不迎弹”不能既是 L0 硬 mask 又允许堵枪眼。

### 4.7 Shard / manifest

必须字段：

- `obs/scalars/extra/actions/masks`；
- `option_id/target_id/param_bucket/commit_bucket`；
- `a_hold/a_move/a_fire`（P1 仍记 v6）；
- `logp_option/low_level/μ`；
- `policy_mask`（override 步）；
- `seq_id/h0/dt`（GRU 前置）；
- `executor/网络归属`。

Manifest 带：schema fingerprint、arch、action lineage、corpus identity、pool id。

### 4.8 TS/Py/golden/schema

- **新算子**：attention、GRU、local conv；TS typed array；固定 token；零分配。
- **Golden**：torch↔TS 每模块对拍；conv 1e-5 容差；其余 1e-4。
- **Schema 分阶段**：P′-0/P′-1/P′-3 先实验 exporter；P′-2/P′-4 通过后才决定 MAJOR bump/全量重导；obs/action/metrics/arch 分开。
- **Paddle**：twin 只有 StudentNet；无 IntentNet；要集群必须 twin + parity fixture + publish fail-closed；否则 local/torch-only 并排除 AI Studio。

### 4.9 文件与接口落点

| 层 | 文件 | 实施内容 |
|---|---|---|
| 观测 | `src/nn/obs-encoder.ts`、`nn-training/common/schema.py` | P1 保持 17+46+57；P′-5 才加 local/entity；指纹同步 |
| 模型 | `nn-training/worker/models/student.py`、`arch_meta.py`、`src/nn/infer.ts` | option/target/param/commit 头；arch 元数据；TS golden |
| 执行器 | `src/ai/god/think.ts`、`src/ai/god/DecisionCore.ts`、新 `src/nn/option-executor.ts` | E2′ `nn-option` candidate 注册；DecisionCore 只读 |
| 输入/决策 | `src/nn/policy-input.ts`、`src/nn/decision-gate.ts` | option 决策门；low-level 保持 v6；mask 同源 |
| 数据 | `nn-training/common/shard.py`、`worker/data/*`、`tools/sim/export-rl-rollout.ts` | option/param/commit、μ、seq_id/h0 落盘 |
| 评测 | `tools/sim/m1-eval.ts`、`sim-worker.ts`、`simulation-runner.ts`、`export-eval-game.ts` | fail-closed policy；B8/B10/branchTotals 透传 |
| 训练 | `worker/ppo/intent.py`、`worker/cli.py`、`trainer/run_rl.py` | P′-4a 复用 intent 模式；P1 不训低层 |
| 课程 | `nn-training/curricula/<course>.jsonc`、控制台 | P′-4a 预置 `mode:intent` 课程 |
| 反事实 | `tools/sim/export-counterfactual-goals.ts` + 新 harness | World/Simulation/Input 状态契约；CRN |

> 具体文件名以仓库现状为准；新增模块名仅为建议，施工时按控制台/包结构落位。

### 4.10 Option 默认槽位与桶

| 项 | 默认 | 说明 |
|---|---|---|
| enemy target | 0–3 | 距基地 Manhattan 升序 + 行主序 tie-break（Intent 先例） |
| anchor target | 0–7 | Chokepoint/CoveragePlanner 输出，P′-3 冻结生成规格 |
| `targetKind` | enemy/anchor/powerup | HUNT: enemy/powerup；HOLD: anchor/powerup；INTERCEPT_BASE: lane/anchor |
| pickup target | 0–3 | 修饰维度；距玩家/基地排序 |
| `pathMode` | direct/break/detour | 无砖强制 direct；有砖才允许 break/detour |
| `leadTicksBucket` | 0/1/2 → 0/60/120 tick | HUNT |
| `urgencyBucket` | 0/1/2 | INTERCEPT_BASE |
| `durationBucket` | 0/1/2 → 120/240/360 tick | HOLD |
| `brickCostBucket` | 0/1/2 | break 模式的代价档 |
| `deadlineBucket` | 0/1/2 | powerup 拾取时限 |
| commit | ~~0/1/2 → 120/240/360 tick~~ **撤销** | ~~所有 action option~~ |

> **2026-12-03 撤销**：commit 桶从未实现（`hier-option-executor.ts:150` 恒 30），且 700 局 × 5 档
> 实测（5/10/60/120/240）最大 |Δ| 3.14pp、p=0.222、b/c 对称 ⇒ 时间粒度不是旋钮。
> 判据 → `reports/option-commit-ticks-20261203.md`、`docs/nn/experiments.md §197`、
> `DECISIONS §2026-12-03-option-commit-ticks-dead`。旋钮留在代码（`--replan-ticks`，缺省 30），
> **不进课程面**。表中 `durationBucket` / `leadTicksBucket` / `urgencyBucket` 等**语义参数**
> 不受影响（它们是「目标多久到期」，不是「承诺多久」）。

**mask 规则**：target 必须在该 option 的合法集合；param/commit 必须在该 target 下合法；非法组合 logit = −∞；训练/TS 同一份 mask。

---

## 5. 关键场景规格

### 5.0 优先级

| 优先级 | 场景 | 判别器 | 处置 |
|---|---|---|---|
| **高** | 开局吞吐 | 首杀拍、kills/千、清场率、出怪率比 | 先测/先训 |
| **高** | 环内转化 | 环内拦截率、环内 ttk、基地被拆 | 先测/先训 |
| **高** | 开火纪律 | 空枪/钢墙、B8/B10 增量 | 先测 |
| 条件 | 基地压力/追守 | `defense_switch_latency`、slack | P′-2b1 后 |
| 条件 | 蹲守/突围/堵枪眼 | anchor/escape/base_saved | P′-2b1 后 |

**throughput 主指标**：`kills_per_1000_ticks`、`time_to_first_kill`、`shots_per_kill`、`travel_cells_per_kill`；`living_enemy_ticks` 诊断。

**廉价对照臂**：当前 NN + B8/B10 + E1/E2′；可能拿到 35pp 中的大部分。

### 5.1 开局吞吐

- **现状**：g11b 42.9% 败局 0 死、首杀中位 945 拍；胜局 3.01 杀/千 ≈ 出怪 3.10。
- **规格**：首杀拍、kills/千、清场率、travel/kill、shots/kill；不喂 stage id。
- **训练信号**：B8/B10 先行；DAgger 学生失败状态；不按防守帧加权。
- **门**：P′-1 出 interim baseline；P′-4a 后 kills/千 不降且 win 非劣。

### 5.2 环内转化

- **现状**：NN 进环多 28%，拦截率 19.6% vs 36.7%，ttk 140.5 vs 127.7。
- **规格**：`ringIntruders`、`ringKills`、`ringTtkMean`、`baseIntruderTicks`。
- **训练信号**：DAgger 只喂“被压失败”状态；God 防守动作不作黄金标签；搜索/反事实。
- **门**：环内拦截率、基地被拆、ttk 改善；不只看 win。

### 5.3 开火纪律

- **现状**：B8/B10 +16.29/+13.29pp（ep80/hard）；默认关，只在推理侧。
- **规格**：四方向 first-blocker；fire mask 训练化；`shot_outcome` 辅助头。
- **例外**：敌弹在线上、路径上的砖、预开火（软约束白名单）。
- **门**：`shots_at_steel`、`useless_fire_rate`、`hit_rate`、`ammo_per_kill`；B8/B10 A/B 显著则设 interim baseline。

### 5.4 基地压力/追守

- **规格**：per-enemy `deadline/slack/canShootBase/aimedAtBase/pathDistToBase/ringBricks`；base token；`HUNT/INTERCEPT_BASE/HOLD`。
- **训练**：DAgger 学生被压失败；critic 只排序 return；势函数 `−min_slack` 后置。
- **门**：`defense_switch_latency`、`slack_at_commit`、`damage_prevented`；同时看 `idle/cellsVisited`。

### 5.5 战略点蹲守

- **规格**：4–8 个 anchor（Chokepoint/CoveragePlanner/base throat/lane）；`HOLD(anchor,duration)`。
- **训练**：God 候选只作参考；critic 用 prevented damage + kills − exposure。
- **门**：`anchor_occupancy_when_threat`、`damage_prevented_per_anchor`、`idle_at_anchor_without_threat`。

### 5.6 拆墙 vs 绕路

- **现状**：`carvePath` 出厂关，`baseConnectClear` 一次性；标签不足。
- **规格**：**嵌套 `pathMode`**：`direct`（绕砖）/`break`（穿砖，A* 按 `brickCost` 计价，FireControl 逐块打）/`detour`（强制绕路）。`BREAK_OR_DETOUR` 是 pathMode，不是第 5 类。
- **训练**：反事实/搜索；势函数 `destructible_distance`；事件 `path_opened`。
- **门**：`wall_vs_detour_regret`、time_to_target、bricks/path、ammo_wasted；标签 <200 windows 则降级/另立 skill。

### 5.7 追击/敌人掉头

- **规格**：`HUNT(target, leadTicks, interceptCell?)`；敌人运动预测辅助头。
- **训练**：搜索真敌人 AI 掉头；反事实三种追法；residual 修开火拍/提前量。
- **门**：`chase_hit_rate`、time_to_kill、shots_missed_due_to_turn、cutoff_success。

### 5.8 躲弹

- **规格**：`dodge-l0` 保持 L0；`COUNTER_FIRE/KEEP_ATTACK` 低层动作；P′-5 local crop/bullet token。
- **训练**：反事实“闪/对枪/继续打”；critic 只排序 return。
- **门**：`dodge_success`、counterfire_success、damage_taken、crossfire_deaths；不过度闪避。

### 5.9 跳出包围

- **规格**：`reachable_area/exits/crossfire`；首版 `HOLD/HUNT` 参数模式；`BREAKOUT` 后续。
- **训练**：反事实/搜索；势函数 reachable area；DAgger from Survive。
- **门**：escape_success、mobility_after_escape、stuck_ticks、damage_taken。

### 5.10 堵枪眼

- **规格**：敌人→基地 firing line、player ETA、bullet ETA、`block_feasible/value`；首版 `INTERCEPT_BASE(lane, urgency)`，lane 由 firing line 生成；tradeThreshold 作为参数模式。
- **训练**：事件 `base_saved_by_block`；价值头学 trade；God 防守动作只作几何参考。
- **门**：base_saved_by_block、life_traded_per_save、unnecessary_sacrifice；软约束允许迎弹。

### 5.11 90/95 长尾

- **85% 开发**：700 局点估计；不作最终 LCB 声称。
- **90%**：**C 两阶段**：2100 筛查 → 3500 确认；低层 residual/搜索。
- **95%**：**先不做**；90% 过后再定；败局 taxonomy + 四格表 + 结构性证据；不得用 God 输赢直接证明不可胜。
- **过拟合**：classic35 固定地图；若只声称 classic35 可接受；若声称泛化需 stage-heldout。

### 5.12 公式与默认值（实现参考，P′-3 冻结）

> 这些是**规划特征/标签**的定义，不是要替换 God 的权威公式；实现时优先复用 `ThreatBudget`/`Chokepoint`/`CoveragePlanner`。

- **敌人基地 deadline**：
  `deadline(e) = travel_to_firing_cell(e) + ring_bricks_between * brick_ticks + shots_to_kill(e) * fire_interval(player)`
- **slack**：
  `slack(e) = deadline(e) − player_kill_eta(e) − player_intercept_eta(e)`
- **拆/绕代价**：
  `break_cost ≈ bricks_on_path * brick_ticks + shots * fire_interval + exposure_risk`
  `detour_cost ≈ path_len * ticks_per_cell + exposure_risk`
  > 首版不靠手写比较，交给 option critic/搜索。
- **追击提前量**：
  `leadTicks ∈ {0, 60, 120}`；`interceptCell` = 预测敌人路径与玩家可达路径的交点。
- **躲弹 TTI**：
  `TTI = lane_distance / bullet_speed`；只对有威胁的弹计算；local crop 旋转到玩家朝向。
- **包围**：
  `reachable_area` = BFS 连通块（砖可通行计成本，钢/水/基地阻断）；`exits` = 各方向开口数。
- **堵枪眼**：
  `player_eta = path_len * ticks_per_cell`；`bullet_eta = distance_to_base / bullet_speed`；
  `block_feasible = player_eta + margin < bullet_eta`；`block_value = base_damage_prevented − life_cost`。
- **默认桶**：见 §4.10；P′-1 可按 branchCounts 调整。

### 5.13 场景风险

| 场景 | 风险 | 护栏 |
|---|---|---|
| 基地防守 | 过度龟缩 | `idle/cellsVisited`；critic 同时看 chase_value |
| 蹲守 | 学成躲角落 | `idle_at_anchor_without_threat`；只奖励有用驻守 |
| 拆墙 | 拆基地环/自困 | L0 硬约束；不拆保护环；测试用例 |
| 追击 | 过拟合敌人 AI | 多 seed；stage-agnostic；搜索裁决 |
| 躲弹 | 过度闪避、输出不足 | critic 看击杀/基地压力；crossfire 检测 |
| 突围 | 一直往开阔地跑 | 与基地/击杀目标联合定价 |
| 堵枪眼 | 无谓送命 | `unnecessary_sacrifice`；价值/搜索学 trade |
| 开火纪律 | mask 过头，禁掉有用预开火/消弹 | 软约束白名单；A/B 验证 |
| throughput | 只刷 kills 不赢 | win/base_destroyed 联合门；不是单一指标 |

---

## 6. 技能库与 option 集

### 6.1 已拍板：3 类动作 + 嵌套修饰维度

- **动作类**：`HUNT`、`INTERCEPT_BASE`、`HOLD`。
- **修饰维度（动作因子）**：`targetKind`（enemy/anchor/powerup）与 `pathMode`（direct/break/detour）；联合 logp 训练，不是只诊断的 aux。
- **PICKUP** = `targetKind='powerup'`；**BREAK_OR_DETOUR** = `pathMode`。
- **5 类**：留作后续消融（`hier-option-5`/`-5p`），不是首版。
- **DODGE**：保持 L0，不进 option。
- **rare 模式**：<200 windows 先 mask/禁用，回退 direct/anchor；不要为凑数开 God 默认参数。

### 6.2 首版动作 option 表

| option | targetKind | 参数桶 | 覆盖 |
|---|---|---|---|
| `HUNT` | enemy/powerup | lead 0/1/2 | 追击/交战/拾取 seek |
| `INTERCEPT_BASE` | lane/anchor | urgency 0/1/2 | 防守/堵枪眼 |
| `HOLD` | anchor/powerup | duration 0/1/2 | 蹲守/突围/拾取 |

**修饰维度**

| 维度 | 取值 | 作用 |
|---|---|---|
| `targetKind` | enemy/anchor/powerup | 选目标类型；mask 决定合法集 |
| `pathMode` | direct/break/detour | 绕砖/穿砖/强制绕路；无砖强制 direct |
| `brickCostBucket` | 0/1/2 | break 模式代价档 |
| `deadlineBucket` | 0/1/2 | powerup 拾取时限 |

### 6.3 God 候选映射（hard 默认对账）

| God 候选 | hard 默认 | 首版归属 | 后续语义 | 备注 |
|---|---|---|---|---|
| `dodge` | reflex | **L0** | — | 不迎弹 |
| `interceptBase` | on | **INTERCEPT_BASE** | — | 不打基地环 |
| `baseLaneSentry` | on | **HOLD** | HOLD_ANCHOR | — |
| `defenseIntercept` | on | **INTERCEPT_BASE** | INTERPOSE | 与 §6.2 统一 |
| `midLaneDefense` | on | **HOLD** | HOLD_ANCHOR | — |
| `midLaneHold` | off | — | HOLD_ANCHOR | OTHER/无标签 |
| `baseLaneSeal` | on(mode2) | **INTERCEPT_BASE** | INTERPOSE | — |
| `unifiedCandidates` | off | — | INTERCEPT_BASE/HOLD | 出厂关 |
| `pickupHigh/Mid/Low` | on | **targetKind=powerup** | — | 动作修饰 |
| `aggro/engage` | on | **HUNT** | ENGAGE | — |
| `hunt` | on | **HUNT** | CHASE | — |
| `firingLane` | off | — | HOLD/HUNT | 出厂关 |
| `carvePath` | off | — | **pathMode=break** | 开=新纪元 |
| `baseConnectClear` | on | **pathMode=break** | — | 一次性 480 拍 |
| `survive` | off | — | HOLD/HUNT | 出厂关 |
| `suicideReturn` | off | — | INTERCEPT_BASE | 出厂关 |
| `closePickup` | on | **targetKind=powerup** | — | 动作修饰 |

**可达性警告**：出厂关的候选在 `DecisionCore` 只读时教师不打标签；`BREAK_OR_DETOUR` 只有一次性标签，`PICKUP` 是子集。P′-1 先量；不足则降级/另立 skill，不偷偷开 `carvePathMode`。

### 6.4 OTHER / 覆盖率（已拍板 B）

- P′-0/P′-1 出 `authority-audit` + `branchCounts` + `OTHER` 三表。
- **OTHER ≤10%**、**forced coverage ≥85%**、**top-1 ≥65%**；同时报 `targetKind`/`pathMode` 覆盖率与 rare 模式计数。
- 若 OTHER 主要来自出厂关候选（`midLaneHold`/`firingLane`/`carvePath`/`survive`/`suicideReturn`/`unifiedCandidates`）：**不许开 God 默认参数**；合并/加 OTHER 桶，或接受覆盖缺口并写进结论。
- 无法映射的分支进 OTHER 覆盖桶，首版 head 不输出 OTHER。

### 6.5 新 skill 准入

- 必须：有明确 target/params/precondition/termination/serialize；
- 必须：P′-3 强制覆盖率 + 质量门；
- 不得：为凑覆盖率开 God 默认参数（新纪元）。

---

## 7. 训练方案

### 7.1 数据

| 数据 | 来源 | 用途 |
|---|---|---|
| God option 标签 | `export-godai-labels` | DAgger 标签参考 |
| 反事实 rollout | 真模拟器 | option critic/偏好 |
| 搜索标签 | top-k + 合法 skill + 随机 | expert iteration |
| Hard-case | 学生失败状态 | DAgger |
| 辅助标签 | 模拟器自监督 | aux heads |

**BC 风险**：逐帧 BC 已判死；P1 只用 DAgger（学生选、教师标）；forced execution 只用于 P′-3 覆盖率。

**DAgger 协议**：学生跑局 → 在访问状态查询教师（规则链/搜索）→ 只对 option/target/param/commit 打标 → 聚合重训；不按“防守帧”加权；每轮报告学生分布 vs 教师分布。

**option critic 协议**：同状态跑 M 个候选 option（短 H）→ 记录课程 return/Φ + `V(s_{t+H})` bootstrap → 回归；critic 只排序，不单独生成标签；H 敏感度报告。

### 7.2 损失

```
L = L_option + L_low + L_value + L_critic + L_aux + β·KL
```

- `L_option`：自回归联合 logp（option/targetKind/target/pathMode/param/commit）。
- `L_low`：P1 不训练；P′-4 用 24 联合/自回归。
- `L_critic`：折扣任务 return + V bootstrap；其余诊断。
- `L_aux`：base_damage/bullet_hit/shot_outcome/mobility/enemy_next_cell；`brickCost/pickupValue` 只作诊断表征，不再承担动作选择。
- override：P1 `policy_mask=0`；P′-4 完整 μ。

### 7.3 PPO

- option-level GAE：`γ_step=γ_tick^dt`；option 边界 bootstrap；option 内低层 GAE。
- 承诺：最小/最大持续；release 条件；option 不坍缩。
- Masked softmax：option/target/param/commit；P′-4 低层 joint。
- Batch：按 stage/option 分层；entropy 分头；KL 早停。
- GRU：先 sequence shard/loader/burn-in/TBPTT/hidden reset；P′-5 再上。

### 7.4 搜索教师

- 候选：top-k option + 合法 `targetKind/pathMode` 组合 + 全部合法 skill + 随机；记录 oracle 是否在 top-k。
- 深度：1–2 ply；H ∈ {60,120,240,480} 敏感度。
- 评分：折扣任务 return + `V(s_{t+H})` bootstrap；其余诊断。
- 状态：World clone；branch Simulation；`GodAIInput` capture/restore 或 replay；在线禁 restore live World。
- 随机：world 流共享 snapshot；executor 流同种子独立；必要时语义 key 预采样。
- 禁止自确认：标签由真模拟器 return 产生；critic 只排序/加速。

### 7.5 课程/采样

- 任务侧固定；新 `out/traj`。
- 三池：挖掘/训练、选择、封存终验；终验池不参与 rotation/挖掘。
- 采样：先 throughput/ring/fire；条件场景 P′-2b1 后再上 quota。
- AGENTS §15：每轮换 (stage,seed)；采样/greedy 分开报；读 kl/entropy/value/gnorm；新语义 = 新实验。

### 7.6 可复现性

- seeded RNG；搜索固定 seed；记录 option/target/param/commit、低层动作、μ/logp、seq_id/h0/dt、executor 归属。
- 日志每轮一行；权重/轨迹分离；checkpoint 按现有纪律。
- 不跨改动续跑。

### 7.7 奖励/辅助信号表

| 信号 | 类型 | 启用时机 | 说明 |
|---|---|---|---|
| B8/B10 fire mask | 规则/mask | P′-1 评估；P′-4 训练化 | 先 interim baseline；训练化要 action lineage |
| `kills_per_1000` / `time_to_first_kill` | 课程读数 | P′-1/P′-4a | throughput 主指标 |
| `−min_slack` | potential | P′-4a（行为进支撑集后） | 不要一开始靠它造行为 |
| `destructible_distance` | potential | P′-4a | 拆/绕；只在 support 后 |
| `reachable_area` | potential | P′-4b | 突围；防止龟缩 |
| `base_saved_by_block` | event | P′-4b | 堵枪眼正事件 |
| `ringKills` / `ringTtk` | 课程读数 | P′-4a | 环内转化 |
| base_damage_next_N | aux | P′-4 | 表征/ critic |
| bullet_hit_next_tick | aux | P′-5 | 躲弹 |
| shot_outcome | aux | P′-4 | 开火纪律 |
| mobility_after_N | aux | P′-5 | 包围 |
| enemy_next_cell | aux | P′-4b | 追击 |

> 奖励塑形只在行为已进支撑集后加；先 DAgger/搜索，不要用 shaping 凭空造行为。

---

## 8. 评估与门禁

### 8.1 三池

| 池 | 规模 | 用途 |
|---|---:|---|
| 挖掘/训练 | 可反复用 | hard-case、DAgger、搜索标签 |
| 选择 | 700/2100 | checkpoint/阶段门；SE≈1.9/0.95pp |
| 封存终验 | 3500+ | 阶段末/最终；90/95 判决 |

- 同 (stage,seed) 配对；McNemar；stage-cluster bootstrap；Wilson/LCB。
- 不跨池相减；历史数字注口径。
- 不喂 stage id 不能防地图记忆；若声称泛化需 stage-heldout。

### 8.2 指标

- **主**：win rate、base destroyed、deaths、lives exhausted、clear tick。
- **throughput**：kills/1000、time_to_first_kill、shots/kill、travel/kill、living_enemy_ticks（诊断）。
- **环内**：ringIntruders、ringKills、ringTtkMean、baseIntruderTicks。
- **开火**：shots_at_steel、useless_fire_rate、hit_rate、ammo_per_kill、useful_prefire。
- **防守**：defense_switch_latency、slack_at_commit、base_damage_prevented。
- **蹲守**：anchor_occupancy_when_threat、idle_at_anchor_without_threat。
- **拆墙**：wall_vs_detour_regret、time_to_target、bricks/path、ammo_wasted。
- **追击**：chase_hit_rate、time_to_kill、shots_missed_due_to_turn、cutoff_success。
- **躲弹**：dodge_success、counterfire_success、damage_taken、dodge_into_crossfire。
- **包围**：escape_success、mobility_after_escape、stuck_ticks。
- **堵枪眼**：base_saved_by_block、life_traded_per_save、unnecessary_sacrifice。

### 8.3 机制门（可执行谓词）

> 每门必须写成 `metric + 分母 + 阈值 + 池 + seed + 命令`；只写文字不算门。700 只做筛查，2100 确认；n=1 run 噪声 ±5pp；30 iter 级腿间差 <5% 只说“没测到”。

| 卡 | 机制门 | 失败处置 |
|---|---|---|
| **P′-0** | 未知 policy exit 2；B8/B10/branchTotals 可用；replay 逐字节；restore 后续写一致；CRN；forceTick | 不进 P′-1 |
| **P′-1** | 五基线 + 四格表 + 三表；B8/B10 A/B；**OTHER≤10%、forced≥85%、top-1≥65%**；`intent-oracle ≥ God−3pp` ⇒ E1 地板；`goal-god≈0` ⇒ E3 最后 | 不进 P′-2 |
| **P′-2a-A** | `intent-oracle − per-tick`；700 筛查；2100 LCB**>0**；H 先 `{120,240}`；决定 P1 | A 不显著 ⇒ 修 executor/tagger |
| **P′-2a-B** | `oracle−intent-oracle`；E1 option-only；2100 LCB**>0**；只决定搜索 | B 不过只砍搜索 |
| **P′-2a2** | targetKind/pathMode/target/param 只在 E2′ 后测；LCB**>0** | 不过只砍相应修饰维度 |
| **P′-2b0** | NN→NN，24 动作替 1 拍，forceTick；pilot 500 → 2000；H60 筛查/30/120 确认；V bootstrap 主 | 为零才奇怪 |
| **P′-2b1** | executor→executor，动作/option 分支；同上 | 为零不否定长程 |
| **P′-3** | E2′ byte-identical（严格白名单）；700 质量门 ≥−3pp；forced coverage；OTHER≤10% | 不过回 E1 |
| **P′-4a** | A 过才开；**3 类 + targetKind/pathMode 修饰**；top-1≥65% + 对 per-tick 正收益/非劣；option/mode 不坍缩 | 关选择层 |
| **P′-4b** | b0/b1 有 headroom；三臂配对；π_exec/μ 对账 | 关 residual |
| **P′-5** | 一次一个机制；在线只在 b1 后；replay/lead-time/Worker | 关机制/回离线 |

> **实测状态（2026-11-30）**：P′-2a-A ✅（+25.5pp / LCB +20.4）· P′-2a-B ✅（H≥120 LCB>0）·
> P′-2b0 ✅（5 层 CI>0）· P′-4a ✅（def 47.57% / LCB +5.00；3x4 43.48% / LCB +1.24）·
> P′-4b ✗（三臂门未过，关 residual）· **P′-5 + P′-2b1 并行**；P′-5 第一机制 entity tokens。

### 8.4 统计

- 700：p≈0.5 SE≈1.9pp；n=1 噪声 ±5pp；**筛查/开发**。**700 局点估计到 85% 是开发目标，不作最终 LCB 声称。**
- 2100：p≈0.75 SE≈0.95pp；**确认**。
- 3500：p≈0.90 SE≈0.51pp；p≈0.95 SE≈0.37pp。
- **90% 用 C**：2100 筛查 → 3500 确认；2100 点估计 <85% 停，≥90% 进 3500，中间带预注册处理。
- **95% 先不做**：等 90% 过后再定池/序贯/结构性证据。
- 最终门 = one-sided 95% LCB > target；95.0% 观测的 LCB 必低于 95%。
- sequential alpha spending；中途查看只止损。
- 四格表：双赢/God 赢 NN 输/双输/NN 赢 God 输；人类证据是 ladder-c20-lives1，不是本任务。
- 阈值/分母/命令写死；机器可读 preregistration。

### 8.5 消融

| 消融 | 阶段 |
|---|---|
| A vs B 分开 | P′-2a |
| E1 vs E2′ | P′-3 |
| b0 vs b1 | P′-2b |
| entity/GRU/local crop 单机制 | P′-5 |
| executor-only/policy-only/residual | P′-4b |
| joint 24 vs 三头 | P′-4b |
| B8/B10 on/off | P′-1 |
| God teacher vs search teacher | P′-2 |

### 8.6 预注册模板（P′-0 落盘）

```jsonc
{
  "version": 1,
  "pools": {
    "mining":   { "stages": "2000-2034", "seeds": "..." },
    "selection":{ "stages": "2000-2034", "seeds": "2000000001-20" },
    "sealed":   { "stages": "2000-2034", "seeds": "..." }
  },
  "baseline": { "name": "g11-ringkill.it580", "b8": false, "b10": false, "playerLevel": 0 },
  "options": { "classes": 3,
               "modifiers": ["targetKind:enemy|anchor|powerup",
                             "pathMode:direct|break|detour"],
               "commit": [120, 240, 360] },
  "p2a": {
    "A": { "metric": "winRate(intent-oracle) - winRate(per-tick)",
           "screening_n": 700, "confirm_n": 2100, "confirm_lcb": 0.0,
           "H_first": [120, 240], "H_add_if_positive": [60, 480] },
    "B": { "metric": "winRate(oracleSearch) - winRate(intent-oracle)",
           "confirm_n": 2100, "confirm_lcb": 0.0, "mode": "option-only" }
  },
  "p2b": {
    "pilot_n": 500, "confirm_n": 2000,
    "H_screen": 60, "H_confirm": [30, 120],
    "return_primary": "V_bootstrap", "return_secondary": "raw_terminal",
    "strata": ["opening_300", "base_pressure", "ring_enemy", "combat", "free_nav"]
  },
  "p3": { "byteIdentical": true, "quality_n": 700, "quality_lcb": -0.03,
          "otherMax": 0.10,
          "whitelist": ["branchCounts", "_lastBranch", "trace", "telemetry", "_candidateOverride"] },
  "p4": { "top1Acc": 0.65, "nonInferior": -0.03, "residualArms": 3 },
  "eval": { "dev700Target": 0.85, "p90": "two-stage 2100->3500", "p95": "deferred" }
}
```

脚本必须断言：池互斥、阈值非空、命令存在、seed 不重叠；不得留 `X%/阈值` 文字门。

---

## 9. 实施任务卡

### 9.0 依赖图与边界

```
P′-0 工具/状态
  → P′-1 证据板
  → P′-2a A/B
  → P′-2b0（NN→NN，可在 P′-3 前跑）
  → P′-3 执行器（E2′）
  → P′-2a2（target/param，E2′ 后）
  → P′-2b1（executor→executor，E2′ 后）
  → P′-4a/4b
  → P′-5
```

- **状态（2026-12-03 更新）**：P′-0/1/2a/2b0/3/4a 已完成；P′-4a 2100 合格（def 47.57% vs per-tick
  38.05%，LCB +5.00；def 优于 3x4 +4.10/LCB +1.52）。P′-4b 三臂门未过（executor 48.71% /
  residual 41.86% / policy 36.14%）⇒ 关 residual；state-gated rescue 不做。
  **同策略换到修复后的执行器（§184 拒转不开火）= 54.29%（380/700）** ⇒ 之前的 48.71 系列
  数字一律按「旧执行器」读，跨这条线只能当新实验臂，不得相减。
  P′-4c 低层头两条路都测空：α（12 格）与承诺时长（5 档）都是零均值扰动 ⇒ 关低层 mixed；
  P′-5 entity 中性（§181）。
  **P′-5 表示层与 P′-2b1 搜索线并行**；P′-5 第一机制 = entity tokens，先更新 deploy-budget。
- **并行边界**：P′-5 与 P′-2b1 可并行（P′-2b1 只做离线/教师测量；b1 前不做在线逐拍搜索）；
  同一模型上一次只加一个表示机制（entity → GRU → local crop）。
- **搜索线（实测后）**：只保留 H=120/240；H=60 不达门；b1 前不做在线逐拍搜索。
- 每卡过 `bun run check` / python 门禁 / 课程纪律。
- 不改任务侧；不改 God 默认参数。
- **v6 状态（2026-12-03 结账）**：P′-0…P′-5 **全部结清，且结论是「已到顶」** ——
  P′-4a 选择层无 headroom（策略 75.43 > E1 74.00）；P′-3 执行路径修复是唯一大收益（+22.14pp）；
  P′-4c 两条线（α / 承诺）全测空；P′-5 中性。
  **新开的只有 P′-6 路由层（§9.10）**：它是 §2.7 的唯一直接推论，**待用户拍板**（§11.3）。

### 9.1 P′-0 — 工具与状态契约（零训练）

**目标**：先让测量可信。

**交付**
- eval fail-closed：未知 policy exit 2；`intent-oracle`/`goal-god` local-only。
- B8/B10/branchTotals 透传 `m1-eval → sim-worker → simulation-runner`；或明确 B8/B10 走 `export-eval-game` 独立脚本。
- `GodAIInput.captureDecisionState()/restoreDecisionState()`（或确定性 replay）；字段分类；same-seed 对拍。
- CRN：world 共享 snapshot；executor 同种子独立；语义 key 预采样。
- forceTick/endFrame 钩子。
- 三池 seed 分配 + 机器可读 preregistration。
- E2′/tagger 若进 `codehash-files`，按云端升级审批；P′-0 优先只读/离线工具。

**门**
- 同 seed replay 逐字节；restore 后续写一致；未知 policy exit 2；批量入口可用。

**回退**
- 未过不进 P′-1；仍可用旧 eval 做非正式读数，但不得当门。

### 9.2 P′-1 — 证据板（零训练）

**目标**：钉地板与最大便宜收益。

**交付**
- 五臂：God / intent-oracle / goal-god / g11.it580 / g7-def.it120；同池同口径（**显式 `--player-level 0`**、`opening_connect` 同值、`outcome`）。
- 报告必列：code hash、weight hash、stage/seed 池、`opening_connect`、dodge 模式、inference rules、`player_level`、outcome。
- B8/B10 各一次；本机/集群分开写。
- 四格表；authority-audit/branchCounts/OTHER 三表。
- 口径：原版砖环；44.43 vs 44.29 写清。

**门**
- 五基线+四格表+三表；**top-1≥65% 在 P′-1 指 tagger vs 规则链**（不是训练后 selector）；intent-oracle ≥ God−3pp ⇒ E1 地板；goal-god≈0 ⇒ E3 最后。
- B8/B10 显著且无退化 ⇒ interim baseline；后续门重算。

**回退**
- 工具错/口径不齐 ⇒ 回 P′-0。

**P′-1 实测（2026-11-28，700 局池 seeds 2000000001-2000000020，硬/3命/0★）**

| arm | winRate | 95% CI | 备注 |
|---|---:|---|---|
| God | **80.4%** | [77.3, 83.2] | m1-eval，opening=false |
| intent-oracle（E1） | **64.3%** | [60.7, 67.8] | m1-eval |
| goal-god | **0.0%** | [0.0, 0.5] | 复现历史 0% |
| g11.it580 | **39.7%** | [36.2, 43.4] | opening=true（=基线） |
| g11.it580 bare | 36.1% | [32.7, 39.8] | opening=false |
| g7-def.it120 | 44.4% | [40.8, 48.1] | opening=true |
| g11 + B8 | 39.4% | [35.9, 43.1] | Δ −0.3pp, p=.95 |
| g11 + B10 | 38.1% | [34.6, 41.8] | Δ −1.6pp, p=.54 |

- **A 追平 = +28.2pp**（intent-oracle − g11-bare，配对 p=6.1e-26）；用 opening 版 g11 为 +24.6pp。
  ⇒ P1 开。
- **E1 地板门失败**：64.3 vs God 80.4 = −16.1pp（未过 `God−3pp`）。E1 只作下界/option-only；
  E2′ 是补齐这 16pp 的必要路径，P′-3 的优先级上调。
- **goal-god≈0 成立** ⇒ E3 最后。
- **B8/B10 不设 interim baseline**：在 g11.it580 上无增量（且环内击杀率下降）；
  历史 +16.29/+13.29pp 只属于 ep80，不外推。起跑线保持 39.7%。
- **opening_connect 本身 +3.6pp**（p=.015）：NN 读数必须标注开关，禁止混池。
- **top-1≥65%（tagger vs 规则链）未测**：仓库无该仪器，列为 P′-4a 前置，不阻塞 P′-2。
- 全文/四格表/三表 → `docs/nn/experiments.md` §164；产物 `tmp/p1/board.md`。

### 9.3 P′-2a — 选择层双读数（零训练）

**A 追平**：`intent-oracle/P1 − per-tick NN`；700 筛查，2100 确认 **LCB>0**；决定 P1。
**B 超越（option-only）**：`oracle search − intent-oracle`；E1 option-only；2100 确认 **LCB>0**；只决定搜索。

> E1 option-only 的 target/pathMode 由 God 内部选；P′-2a 只测“option 类”的 headroom，**不测 targetKind/pathMode/target/param head**。这些修饰维度的 headroom 是 P′-2a2/E2′。
> H 先 `{120,240}`；B 为正再补 60/480。搜索预算先跑 10 局 pilot，按实测外推，不写死。

**门**
- A 显著 ⇒ P1 开；A 不显著 ⇒ 修 executor/tagger。
- B 显著 ⇒ 搜索/参数化；不显著 ⇒ 只砍搜索。

**实测（2026-11-28，2100 局，35 关 × 60 seeds）**：A **+25.5pp**（LCB95 **+20.38**，
McNemar p=1e-63）⇒ **P1 确认**；B **+3.0/+3.2/+3.1pp**（H=120/240/480，LCB
**+1.00/+1.05/+0.90**），**H=60 +1.3pp（LCB −0.62）不过** ⇒ 搜索/参数化开，
承诺周期 ≥120 拍。全文 → `docs/nn/experiments.md` §165。

### 9.4 P′-2a2 — 修饰维度超越（条件，E2′ 后）

- 在 E2′ 上测 `option × targetKind/pathMode/target/param`；E1 不参与。
- 门：LCB > 预注册；不过只砍相应修饰维度，不影响 option-only P1。

**实测（2026-11-28，2100 局 × 5 臂）**：option 固定 oracle；M0@120 69.7% → targetKind
**+1.0pp（LCB −1.05，砍）** → target **−0.2pp（LCB −2.76，砍）** → pathMode=break
**+5.2pp（LCB +3.14，保留）** → param **−1.0pp（LCB −2.43，砍）**；最佳臂 L3（option+break）
**75.7%**，L3−M0 **+6.0pp（LCB +3.14）**。break 仅在 9.0% 搜索窗口被选中却贡献全部增量
（70 局普查）⇒ **P′-4a 只建 option+pathMode 头，target 走执行器规则**。全文 →
`docs/nn/experiments.md` §168。

### 9.5 P′-2b0/1 — 低层双读数（零训练）

**b0**：NN 轨迹，24 动作替 1 拍，交还 NN；forceTick。**可在 P′-3 前跑**，直接服务追平。
**b1**：executor 轨迹，动作/option 分支，交还同 executor 快照。**必须在 P′-3 后跑**。
**共同**：状态分层（**opening 前 300 拍**/基地受压/环内有敌/交战中/自由导航）；**pilot 500 → 有信号层 2000**；**H=60 筛查、30/120 确认**；评分 **V bootstrap 为主、raw terminal 为副**；筛查 90% CI、确认 95% CI；CRN。

**门**
- b0 为零才奇怪；b1 为零不否定长程/option。
- 强制 tick 必须走正式钩子。

**实测（2026-11-28）**：b0 五层 95% CI 全 >0；H=120 overall **0.059**（base_pressure
**0.112**、ring_enemy **0.091** 最高）；H=30 overall 0.059（ring_enemy 0.133）。
`ring_enemy` 稀有，配额 400 只采到 176（H=30）/236（H=120），CI 仍排除 0。
全文 → `docs/nn/experiments.md` §166。

**实测 P′-2b1（2026-11-28）**：executor 轨迹（E2′，replan=30），动作臂 24 动作
（hold=1 ⇒ 原地）、option 臂 = 换 option 保持 H 拍 vs 保持当前。confirm H=30
（1789 states）动作 **0.0531**（95% CI [0.0473, 0.0589]）、H=120（1774）**0.0489**
（[0.0425, 0.0554]），五层全 >0，base_pressure/ring_enemy 最大（0.076/0.096）；
option **0.0260 / 0.0392**（CI 均 >0）。b0 H=120 0.059 ⇒ b1 约为其 83%、分层同形
⇒ **P′-4b 立项成立**。self-check（强制实际动作 ≡ 不强制）全程通过
（`ForcedTickInput(decideFirst)`）。全文 → `docs/nn/experiments.md` §169。

**状态（2026-12-01）**：P′-2b1 只完成了**离线零训练 headroom**（上面读数）；**在线搜索线尚未落地**。
P′-4b 已因「全局 per-tick 策略混入执行器」失败（§9.7），所以低层若重试，必须走
**option-conditioned head + 混合 logp/μ**，不能复用这次 residual 的混法。

**状态（2026-12-03 补）**：option-conditioned 低层头已建成（§9.7 P′-4c），混合系数 α 经
**12 格零训练网格测空**：α ∈ {0.25, 0.5, 0.75, 1.0} 在三条腿上都不改变胜率（11/12 格 p>0.29），
头有偏离但**翻转对称、无方向**。⇒ 「低层双读数有 headroom」与「低层头能兑现这个 headroom」
是两件事：b0/b1 测到的 5–6pp headroom 仍然成立，但当前低层头的**偏离分布**兑现不了它。
全文 → `reports/option-low-alpha-grid-20261203.md`。

### 9.6 P′-3 — 执行器（条件）

**交付**
- E1/E2′/E2″/E3；E2′ 主候选。
- E2′ `nn-option` candidate；进 thinkImpl→runChain→endFrame；注入 option/targetKind/target/pathMode/param。
- 执行：`targetKind=powerup` 走到拾取点；`pathMode=break` A* 穿砖并逐块打；`detour` 绕砖；没有合法 mode 时 mask 回 direct。
- 第一门 byte-identical（严格白名单：`branchCounts/_lastBranch/trace/telemetry/_candidateOverride` 可差；`_moveDir/_fire/world.rngState/tank/bullet/cache` 必须一致）；第二门 700 局 ≥−3pp；forced coverage；OTHER≤10%。
- 不改 God 默认参数。

**优先级（2026-11-28）**：A/B 已确认、E1 仍差 God **16.8pp** ⇒ 本卡从「主候选」升级为
**关键路径**；先做 byte-identical，再做 700 质量门。P′-4a option-only 可并行，但不阻塞本卡。

**实测（2026-11-28）**：委托层 byte-identical（8 意图 × 300 拍 + oracle 探针 800 拍）；
700 局 E1 450/700 vs E2′ 450/700，**per-game 0 差异**（0.0pp）⇒ 第一/第二门均过，
E1→E2′ 可切换。目标执行层（powerup/break/detour/mask）单测 4 例已落地；
target/param/mode 的**收益**属 P′-2a2/P′-4。全文 → `docs/nn/experiments.md` §167。

**门**
- 等价性不过 ⇒ 回 E1；质量门不过 ⇒ 回 E1；E2″/E3 后置。

### 9.7 P′-4a/4b — 学习（条件）

**P′-4a 选择层**：A 过才开；**option-only 版可用 E1，先于 P′-3 启动，target 头删除/辅助**；target/param/mode 版等 E2′。option PPO；**3 类动作 + targetKind/pathMode 修饰**；联合 logp；预置 **课程 B 小家族**（`hier-option-3` 主用，`hier-option-5/-5p` 后续）；控制台；policy_mask；**Paddle B：twin/parity/fail-closed**。**intent rollout 目前 per-game spawn、不支持 serve；预算按此计。**

**P′-4b 低层**：b0/b1 有 headroom 才开；单 option residual；π_exec/μ；三臂配对。

> **2026-11-30 实测**：三臂门未过（executor 48.71% / residual 41.86% / policy 36.14%；
> residual−executor −6.86pp / LCB −10.86）。按门关 residual；state-gated rescue 不做。
> 全文 → `docs/nn/experiments.md §179` / `DECISIONS.md §2026-11-30-p4b-three-arm-gate`。

**P′-4c（2026-12-01 启动）**：重试 = **option-conditioned 低层 head + 混合 logp/μ**。
P0/P1/P2/P3-pilot 已落地：24 联合动作、16 维 option/exec context、
`μ=(1−α)q_exec+απ_head`、先验 ε-smoothed、24 联合 mask；双端
`src/nn/option-low.ts` ⇄ `nn-training/common/option_low.py`（指纹 `4560eaa2`）；
torch/Paddle/TS 三端 + golden；per-tick 采集器 + `OPTION-LOW-RL` shard/loader；
一次性腿 `trainer/run_option_low_pilot.py` 跑通（1600 样本，epoch1 KL≈0 证明 μ_old
同源；2 局 pilot 不作机制判决，见 `docs/nn/experiments.md §182`）。课程
`hier-option-low`（mode=option-low，`enabled=False`；常驻/远端 PPO 与 eval 未接线）。
P4-G1 已过（700 局 341 vs 341、strict 0）；P4-G2 341→395（+7.71pp）但归因对照显示
**全部来自 v6 输入契约**（341→387，+6.57pp；低臂 vs 对照 p=0.69），G3 基线已改为
v6-contract 执行器。该规则随后落地到 `SimulationCombat.tryFire`（仅玩家）：legacy
执行器 **341→388（+6.71pp）**，与 v6 同读数；God-AI freeze 不变，详见
`docs/nn/experiments.md §183/§184`。
门 G1–G4 见 `plan/option-conditioned-low-head.plan.md`。

> **2026-12-03 α 网格实测（零训练，12 格 × 700 对，集群）**：三条腿各取最新 checkpoint
> （ent0.it21 / lr3e5.it15 / wall10.it15）、low_head 与 option 策略全冻结，只变
> α ∈ {0.25, 0.50, 0.75, 1.00}；面板固定 `stages 2000-2034 × 20`、seed0 2000000001、
> hard / max_ticks 36000 / lives 3 / player_level 0（与 G3 判决面同一批 (stage, seed)）；
> 每对两臂在同一节点、同一 seed 上跑完（`tools/sim/export-option-low-gate.ts`），
> 统计用逐局原始读数在 trainer 侧重算。采样 6–8 节点、96→61 局/分，约 3.5 小时。
>
> Δ（low − exec，700 对/格，pp；SE 2.07–2.52）：
>
> | ckpt | α=0.25 | 0.50 | 0.75 | 1.00 |
> |---|---|---|---|---|
> | ent0.it21 | +1.14 | −2.71 | −2.14 | −0.57 |
> | lr3e5.it15 | +0.86 | **−5.14** | +0.71 | −0.86 |
> | wall10.it15 | +0.43 | −0.86 | +0.29 | +0.71 |
>
> **判决：α 不是旋钮。** 11/12 格 `p > 0.29`；唯一 `p = 0.038`（lr3e5-a050）被自己
> 的相邻档（+0.86 / +0.71）证伪 —— α 真有系统效应时，夹在中间的 0.5 不可能是唯一谷底；
> 12 次检验 Bonferroni 后 `p_adj ≈ 0.46`。
>
> 决定性证据是**分歧矩阵**（逐行比 exec/low 的 win），不是 Δ：两臂**不是**同一策略
> （分歧 210–311/700 = 30–44%，α 越大分歧越多，0.25 最少），但翻转**对称**
> （`only_exec` 101–161 vs `only_low` 109–158，每格差 8–36 局、无方向）
> ⇒ 低层头当前是**零均值扰动源**，α 只把这个扰动按比例缩放。这与头的偏离量级一致：
> ent0 0.238%/拍（logits 范数 0.88）、lr3e5 3.40%/拍（1.85）。
>
> **内部一致性（以后每批都查）**：exec 臂 12 格全部 **388/700 = 55.43% 逐位相同**。
> exec 臂不读 low 权重 ⇒ 不同 checkpoint 的格子必须完全一致；不一致 = 两臂隔离或配对面板串了。
> **隐藏前提**：α≠0 时 `usesHoldFire3()` 为真（v6 hold/fire3 语义）、exec 臂恒 legacy
> ⇒ 每个 Δ 含语义差；契约臂（`--alpha 0 --force-v6 1`）700 局 **−0.14pp / SE 0.47**
> 已把这个差兜住，否则整张表不可解读。
>
> **对 G3 判决面的影响（待拍板，§11.2 第 9 条）**：α=0.5 测的是「98% 执行器 + 2% 头」，
> 信噪比天然低，且恰是唯一出假阳性那档；α=1.0 三腿读数全在噪声内 ⇒ 若继续用 α，
> 应改 1.0。**杠杆不在 α，在「让偏离有方向」**（信用分配 / 观测 / 动作空间）。
> 全文 → `reports/option-low-alpha-grid-20261203.md`；数据 `tmp/alpha-scan/cluster/`。

**门**
- 4a：A 正收益；top-1 复现；对 per-tick 非劣/正收益；option 不坍缩。
- 4b：三臂正收益；否则关。

### 9.8 P′-5 — 表示/在线（条件）

> **状态（2026-12-01）**：entity 600 轮已停课；700 局配对 385 vs 384（+0.14pp, p=1），
> 两臂对 def 各 +6.1~6.3pp ⇒ entity 胜率中性，增益来自训练量；GRU 未开。
> **历史（2026-11-30，用户裁定）**：P′-5 与 P′-2b1 并行；P′-5 第一机制 = entity tokens；
> 先更新 `deploy-budget.json`（当前 73,668 > 70,087），再单机制 paired；不一次上三件套。

- **deploy-budget 已更新（2026-11-30）**：baseline = hier-option-def it408 76,519；P′-5 entity
  candidate = 106,663（+30,144）；`params_max` 800,000；MAdds 待实测后填。
- **entity token v1 契约（2026-11-30 落地）**：17 槽 × 16 维（≤24 token），槽序 =
  `base 1 · enemy 4 · enemyBullet 6 · playerBullet 2 · powerup 4`；特征 = 5 类 one-hot +
  `dx/dy/vx/vy/dirX/dirY` + `vital/threat/align/tier/aux`。双端常量
  `src/nn/obs-encoder.ts` ⇄ `nn-training/common/schema.py`，指纹 `3d453cd0`。
  - 模型：CNN hidden 作 query 的单头 cross-attention（H=64），`entity_out` **零初始化**
    ⇒ `hier-option-5.it0` 与 def it408 行为逐位相同，机制收益可归因。
  - 数据：intent shard 追加 `entities.npy` / `entity_mask.npy`，manifest 带
    `entityTokens`（旧 shard 无键 ⇒ 清单不变、零反向拒收）；replay 语料由
    `replay-to-shard.ts` 用同一 `ObsEncoder` 重建。
  - 训练/推理：torch `IntentNet`、Paddle twin、TS `intentForward` 三端同签名
    （`entities`/`entity_mask` 可选；entity 权重缺输入 ⇒ 响亮拒绝）。
- **并行对照臂（2026-11-30）**：`hier-option-5ctl` = def it408 + 同一套 PPO 预算 +
  同一 `paired_rotate_seed=20261130`，**没有 entity 分支**。它分离「entity 机制」与
  「def 继续多训 800 轮」；与 5 的 shard 因缺 `entity_schema` 异血缘（D14 拒混）。
  ⚠ 只有 ≥2 个可并行 worker/GPU 槽时才开；单卡会时间切片，优先跑 `hier-option-5`。
- **实测（2026-12-01，it600 停课）**：`hier-option-5` 与 `hier-option-5ctl` 各 600 iters
  （live 215/224 + offline 385/376，每 offline iter 280 局；有效局数 137.9k vs 136.6k）。
  700 局配对（classic35/hard/seeds 1-20）：**385 (55.00%) vs 384 (54.86%)，+0.14pp，p=1**；
  两臂对 def it408（341/700=48.71%）**+6.29/+6.14pp（p≈0.014/0.016）** ⇒ **+6pp 是训练量/
  offline 数据收益，不是 entity**。entity 分支在学（out 范数 0→1.49，q +25%、k +18%），
  但胜率中性；行为上是多杀/守环（kills +0.52/局）换玩家挨打（+0.134 hits、+28.5 dmg/局）。
  in-loop 60 点 `5−5ctl` 均值 −1.85pp、last10 −0.71pp、it600 193/350 打平。
  ⇒ **P′-5 entity 作为胜率机制不通过/中性**；700 的 95% CI 约 ±4.7pp，未跑 2100。
  全文 → `docs/nn/experiments.md` §181。
- **GRU（短期记忆）决策（2026-12-01，未开）**：GRU 是计划中的下一单机制，但**不建议现在
  直接开**——entity 已证明“表示不是当前瓶颈”，control 同样拿到 +6pp；可行动 headroom 在
  低层（P′-2b1 action 0.049 / option 0.039，P′-4b 失败是混入方式而非 headroom 不存在）。
  若用户拍板做 GRU：必须新建 `hier-option-5g` + 新 seed/账本，先补 sequence shard / loader /
  burn-in / TBPTT / hidden reset，仍用 paired control；不得在 5/5ctl 上续跑。
- local crop 复用 conv 需通道 padding 19 或新 kernel；24 动作四端联动。
- 在线搜索只在 b1 有 headroom 后；replay/fixed lead-time/Worker 回退。P′-2b1 目前只完成
  离线 headroom，在线搜索线尚未落地。
- 部署：决策在固定 `T_dispatch + T_lead` 生效；决策记录进 replay；**Worker 返回时机不得决定实际动作**。

### 9.9 文件/命令速查（施工用）

| 卡 | 主要文件 | 命令/验收 |
|---|---|---|
| P′-0 | `tools/sim/m1-eval.ts`、`sim-worker.ts`、`simulation-runner.ts`、`export-eval-game.ts`、`src/ai/GodAIInput.ts` | 未知 policy exit 2；replay 对拍；B8/B10/branchTotals 透传；prereg JSON |
| P′-1 | 同上 + `src/nn/intent-oracle-probe.ts` | `bun tools/sim/m1-eval.ts --stages all --seeds 2000000001-20 --difficulty hard --policy god/intent-oracle/goal-god`（local-only）；B8/B10 走 `export-eval-game` |
| P′-2a | `tools/sim/export-counterfactual-goals.ts` + 新 harness | A/B 配对；E1 option-only；2100 确认 |
| P′-2a2 | 新 harness + E2′ | target/param 只在 E2′ 后；LCB |
| P′-2b | 新 harness + forceTick | b0/b1；Φ；CRN |
| P′-3 | `src/ai/god/think.ts`、新 `src/nn/option-executor.ts`、`DecisionCore.ts` | byte-identical；700 质量门；forced coverage |
| P′-4a | `worker/ppo/intent.py`、`worker/cli.py`、`trainer/run_rl.py`、`hier-option-3/-5/-5p` JSONC | 控制台启动 `mode:intent`；`policy_mask`；A 门；Paddle B twin/parity |
| P′-4b | `worker/ppo/engine.py`、`src/nn/policy-input.ts` | 24 联合/自回归；三臂；μ |
| P′-5 | `worker/models/student.py`、`src/nn/infer.ts`、conv kernel | 单机制 paired；golden；Worker/lead-time |

> 命令是形状，不是可直接复制的最终参数；P′-0 后按 prereg 填 seed/阈值。

### 9.10 P′-6 — 路由层（2026-12-03 新增；**同日结账：6.0 证伪 · 6.2 证伪 · 6.3 未过门 ⇒ 守家轴关账**）

> **结账摘要（全文 → `docs/nn/experiments.md §214`）**：A 四臂（瞬时路由）全 ≤ +2.00pp（对 nearest 507，
> 对 defense 528 全负；**反向对照组也不差**）⇒ 6.0 证伪。B 五臂（预测式回防 lead 4/6/8）−0.29 ~ −1.86pp
> （触发窗口 32.6~36.0%、82% 局轨迹被改写、杀/伤/中弹全在噪声内）⇒ 6.2 证伪。
> **唯一正面发现**：效应按「本局累计受压占比」翻符号（低压力局 −4.9~−5.6pp / 高压力局 +4.9~+5.5pp），
> 两池合并 DiD **+7.81（SE 2.57, LCB +2.77, z 3.03）**；做成在线门控（6.3）后保留 DiD **+4.70（z 2.16）**、
> 低层伤害被削掉一半，但**净效应仍 +0.4pp**（528 → 525/532）。
> 算术封顶：高压力局占 44%，要净 +3pp 需高层 +6.8pp，实测最好 +5.5（SE 3.2，区间含 0）
> ⇒ **守家轴可用净增益 ≈ +1pp 量级**。

**依据**：§2.7。执行器/选择层/超参都已到顶（单臂 76.43%），但 12 个已实现臂的逐局并集 96.71%
⇒ 剩余 14pp 只能来自「什么时候用哪一套」。

**P′-6.0 — 路由条件的可观测性（零训练，半天，**唯一的必做前置**）**

- 目的：证伪或证实「二值选择的条件是可观测的」。
- 做法：把 `targetMode` 从构造期常量改成**逐 replan 决策**（`buildOptionCommand` 已每窗口调用，
  见 `src/ai/intent/options.ts:272`）；先跑三条规则臂：
  R1 = 恒 `defense`（= 现行基线，作对照）；R2 = 恒 `nearest`（= 旧臂，作对照）；
  R3 = **受压且最近敌不在 3 格内 ⇒ defense，否则 nearest**；
  R4 = **基地墙完整度 ≥6/8 ⇒ nearest，否则 defense**。
- 门：R3/R4 任一 ≥ 基线 +4pp（700 局，配对，LCB95 > 0）⇒ 路由假设成立，进 P′-6.1；
  全部 ≤ +2pp ⇒ **路由假设在 `targetMode` 这一维上被证伪**，转 P′-6.2（收尾段）。
- 为什么是这一维：它是**唯一**测到 8.71pp oracle 的二值选择，且零训练可测。
- **实测（2026-12-03，700 局同池）**：`dIffThreatened` 518（+1.57 / SE 1.48 / LCB −1.32 / p .334）·
  `nIffThreatened`（反向对照）521（+2.00 / p .135）· `dIffRing` 511（+0.57 / p .731）；
  对 defense 528 分别 −1.43 / −1.00 / −2.43（p .13~.56）。
  ⇒ **门未过（全 ≤ +2.00pp），且反向对照更好 ⇒ 该维证伪**。机制侧也自洽：`targetMode` 只作用在
  ≈7% 窗口（IB 的 `targetId` 仅 `threatened` 时有、HOLD 锚点朝向；HUNT 纯委托不读）⇒ 与 8.71pp 并集
  oracle 不在同一量级。**并集 oracle 证「行为都在手上」，不证「选择器可学」——第二次独立确认（§2.7 同）。**

**P′-6.1 — 把「打谁/守哪」升为 option 维度（条件，训练）**

- 在 §4.2 的 `targetKind`/`pathMode` 之外加第三个修饰维度 `targetFocus ∈ {nearest, threat}`，
  与槽联合 logp；课程 `hier-option-3` 续段，不动 task 侧。
- 门：2100 局 LCB>0 且 ≥ 现行 `defense` 单臂；否则回退到 R3/R4 规则版。

**P′-6.2 — 收尾段行为（条件，零训练优先）**

- 依据：only_god 120 局里 42 局打到 15+ 杀才输，死因基地被拆。
- 先测**预测式**窗口（不是 `threatened` 的"已受压"，而是「敌人距基地 ≤X 且朝向基地 ≤Y 拍」
  的提前量），动作仍用 E1 `candidateOverrideForIntent(...)`（§202 里 `INTERCEPT` 臂 +2.14pp、
  `RETURN_DEFENSE` 臂 +0.14/+1.29，均不显著）；§202 的窗口是**已经受压**，本卡改的是**时机**这唯一变量。
- 门：700 局 +3pp 且 LCB>0 ⇒ 再做成真 option（8 槽，需重训头）。
- **实测（2026-12-03，700 局同池，base = defense 528）**：`thr` 515（−1.86）· `race4` 523（−0.71）·
  `race6` 526（−0.29）· `race8` 523（−0.71）· `rothr4` 523（−0.71），p 0.34~0.94 ⇒ **门未过**。
  **不是「没触发」**：触发窗口 32.6~36.0%，与基线逐局全等的局只有 17.6~18.0%（82% 轨迹被改写），
  而杀/局、承伤/局、中弹/局三件套全在噪声内 ⇒ **干预很强、结果不动**。
  §202 的 522 与本次 515 不同源（§202 基准是 HUNT 纯委托 507，本次是 defense 528），各自基准上都是噪声。

**P′-6.3 — 压力门控（零训练，2026-12-03 当日做完并结账）**

- 依据：本刀唯一正面发现——效应按**本局累计受压占比**翻符号（低压力局 −4.9~−5.6pp、高压力局
  +4.9~+5.5pp，两池合并 DiD +7.81 / z 3.03；关级相关仅 r 0.24~0.32、五档切点 0.25~0.40 稳定 ⇒ 不是关卡效应、
  不是切点挑出来的）。`nearest` 也同向 ⇒ **任何「更守家」的偏离都服从这个符号**，这就是 §201/§202/6.2
  全局读数全 0 的原因：两半互抵。
- 做法：`pressure = threatened窗口 / replan窗口`（局内累计，纯在线）≥ gate 才触发；`--pressure-gate` /
  `--pressure-warmup`（局首几窗该量恒 0/1，需预热）。
- 实测：门**选得准**——`g30w40` 低压力局触发 4.2% / 高压力局 36.2%（8.6 倍集中度），低层伤害
  −4.85 → −2.55；但高层收益同步缩水 +5.52 → +2.27 ⇒ 净 **+0.4pp**（518/525/524/531 四档无单调趋势，
  gate .30 warm 0 = 532）。
- 判决：**未过 +3pp 门；算术上封顶**（高层占 44%，净 +3pp 需高层 +6.8pp vs 实测 +5.5±3.2）
  ⇒ 门控不是刻度问题，是收益上限问题。**该维关账，不再开守家变体。**

**明确不做（写进卡里防复发）**：调 `replanEvery`、调 α、降静止率、加更长/更短承诺、
把 opening 再翻一遍（天花板 1–2pp 已封）。

---

## 10. 风险与回退

| 风险 | 影响 | 缓解/回退 |
|---|---|---|
| A/B 混用 | 停掉 35pp 追平收益 | A 决定 P1；B 只决定搜索 |
| E1 不能 target | P′-2a 循环依赖 | option-only；target/param P′-2a2/E2′ |
| Input 无 serialize | 分支是冷启动 | P′-0 capture/restore 或 replay；否则标 cold-start |
| E2″ 绕过 tick 生命周期 | 缓存/RNG 坏 | E2′ 主候选；E2″ 后置 |
| 工具静默回退 | 基线错误 | P′-0 fail-closed；未知 policy exit 2 |
| B8/B10 只在推理侧 | train/deploy 分布差 | interim baseline；P′-4 训练化 fire mask/action lineage |
| 硬 mask 冲突 | 堵枪眼/对枪消弹被禁 | L0 硬约束 vs option 软约束 |
| 700 局统计门 | 假阴性/假阳性 | 筛查/确认分层；阈值写死 |
| 控制台无 intent 课程 | P′-4a 无法启动 | 预置 **课程 B 小家族**；控制台；不裸跑 run_rl |
| Paddle 无 IntentNet | 不能上 AI Studio | **Paddle B**：twin/parity/fail-closed；不达则阻塞发布 |
| 模型预算 stale | P′-5 误红 | 更新 deploy-budget（73,668） |
| 3 类 + 修饰维度学不动 | 模式无收益 | rare mode <200 windows 先 mask/回退 direct；5 类留作消融 |
| 700 局统计门 | 85% 被误当最终声称 | 700 只作开发点估计；90 用 C；95 先不做 |
| 评估泄漏 | 过拟合固定池 | 三池；终验封存 |
| 0 星不可胜 | 95% 不可达 | 四格表/taxonomy；不用 God 直接判死 |

**回退开关**：P′-0 工具、P′-3 E2′、P′-4a/4b、P′-5 各自 feature flag；可回 E1/当前 per-tick。

---

## 11. 需要拍板的决策

### 11.1 已拍板（2026-11-28 用户决策）

| # | 项 | 结论 |
|---|---|---|
| 1 | Option 粒度 | **A 结构**：敌人 0–3、anchor 0–7、参数 3 桶；~~commit = 120/240/360 拍~~ **2026-12-03 撤销：commit 桶测空，不实现**（→ §4.10） |
| 2 | 覆盖率门 | **B + 规则**：OTHER ≤10%、forced coverage ≥85%、top-1 ≥65%；OTHER 主要来自出厂关候选时**不许开 God 默认参数**；合并/加 OTHER 桶或接受缺口并写结论 |
| 3 | A/B 门 | A 2100 局 LCB **>0**；B 2100 局 LCB **>0**；700 只筛查；H 先 `{120,240}`，为正再补 60/480；搜索预算先 10 局 pilot 外推 |
| 4 | P′-2b | pilot 500；有信号层再 2000；H=60 筛查、30/120 确认；**V bootstrap 主、raw terminal 副**；筛查 90% CI、确认 95% CI；加 **opening 前 300 拍**层 |
| 5 | byte-identical | **A 严格**：只允许 `branchCounts/_lastBranch/trace/telemetry/_candidateOverride`；`_moveDir/_fire/world.rngState/tank/bullet/cache` 必须一致 |
| 6 | 课程/Paddle | **课程 B 小家族**：`hier-option-3` 主用，`hier-option-5`/`-5p` 后续；**Paddle B**：实现 twin/parity/fail-closed |
| 7 | Option 类数 | **3 类动作 + 嵌套修饰维度**：`targetKind`（enemy/anchor/powerup）、`pathMode`（direct/break/detour）；`PICKUP`=powerup target，`BREAK_OR_DETOUR`=pathMode；联合 logp；5 类留作后续消融 |
| 8 | 评估 | **700 局开发目标 85%**（点估计，不作最终 LCB 声称）；**90 用 C**（2100 筛查 → 3500 确认）；**95 先不做**，等 90 过再定 |
| — | 任务口径 | classic35/hard/3 命/0 星/36000 拍/原版砖环 |
| — | 起跑线 | 39.7%；44.43 单点峰 |
| — | 执行器 | E1 地板 / E2′ 主候选 / E2″ 后置 / E3 最后 |
| — | Input 状态 | P′-0 capture/restore 或 replay；CRN |
| — | B8/B10 | interim baseline 分叉；P′-4 训练化 |
| — | Mask | L0 硬约束 / option 软约束 |
| — | 模型 | 73,668；deploy-budget stale |

### 11.2 仍开放（已缩小）

1. `targetKind/pathMode` 的具体 mask（powerup 安全条件、无砖强制 direct、L0 保护环）与 rare 模式阈值。
2. ~~commit 桶 `120/240/360` 的桶编号与 mask；P′-1 是否按 branchCounts 调整。~~
   **2026-12-03 关闭**：700 局 × 5 档测空（最大 3.14pp，p=0.222），commit 桶撤销。
3. `hier-option-3/-5/-5p` 的具体 JSONC 参数（stage/seed/rotation/out/traj/player_level）。
4. Paddle parity fixture 的字段/负责人/失败路径；twin 与 TS 的 golden 对齐。
5. 90% 两阶段的具体止损/确认规则（例如 2100 点估计 <85% 停、≥90% 进 3500；中间带怎么处理）。
6. 95% 的启用条件（90% 通过后，用序贯还是固定池；结构性可行证据门槛）。
7. 搜索预算 pilot 的外推公式与上限。
8. P′-3 白名单字段的落地实现（trace/telemetry 具体字段名）。
9. **G3 判决面的 α 用 0.5 还是 1.0**：0.5 = 历史口径、与已有 `eval_log` 可比，
   但测的是「98% 执行器 + 2% 头」、信噪比低且恰是唯一出假阳性那档；1.0 = 纯头、
   真正测头本身质量，12 格读数显示它不白送损失（−0.57 / −0.86 / +0.71，全在噪声内）。
   改动点 `worker/ppo/option_low.py:137`、`:197`、`worker/option_low_gate.py:66`，
   改完须跑 Paddle 双生 parity。证据 → `reports/option-low-alpha-grid-20261203.md`。
   **2026-12-03 追记：这条已不重要** —— α 是零均值扰动（b/c 对称），选 0.5 或 1.0
   都不改变头的质量判定；若还跑 G3，用 **1.0**（不白送损失、信噪比更高），但不值得
   为它单开一刀。
10. **（2026-12-03 结账后新开）`targetMode` 是否从全局常量改为窗口级决策**：
    见 §9.10 P′-6.0。oracle 上界 +8.71pp，但**条件是否可观测未验**；这是 P′-6 的唯一前置。
11. **（新开）IB/HOLD 是否也纯委托**（= `--option-delegate` 变默认）：
    **在正确 defense 口径下只值 +1.00pp（p=0.666，LCB 负）** ⇒ **不建议**，且它会废掉
    `intent_target=defense` 这一变体（§204 的 +4pp 是 nearest 口径的产物，已作废）。
    **本项建议直接关闭**，等 P′-6.1 给出"打谁"的学习版再一起重开。
12. **（新开）目标是否下调到 85%**：12 臂并集 96.71% 说明 85% 在能力上确定可达；
    但**单臂最好 76.43%**，85% 需要 +8.6pp 的近完美路由 ⇒ 85% 是"路由层做对"的合理首站，
    90% 是"路由层做对 + 收尾段做对"。是否把 90% 的门从"下一阶段"推到"85% 之后"。

### 11.3 待用户拍板（2026-12-03 结账）

| # | 候选下一步 | 成本 | 期望 | 风险 |
|---|---|---|---|---|
| ~~A~~ | ~~P′-6.0 路由条件可观测性~~ | 已跑完 | **证伪**：四臂 ≤ +2.00pp，反向对照更好（§214） | — |
| ~~B~~ | ~~P′-6.2 预测式回防窗口~~ | 已跑完 | **证伪**：五臂 −0.29~−1.86pp，触发 33~36% 仍不动（§214） | — |
| ~~E~~ | ~~P′-6.3 压力门控~~ | 已跑完 | **未过门**：DiD 保留 +4.70 但净 +0.4pp，算术封顶 +1pp（§214） | — |
| **C** | **P′-6.1 把 targetFocus 升为 option 维度**（训练） | 中（续段 + 2100 局） | 唯一「学到」路由的路 | A 已证瞬时条件无信息 ⇒ **本项应降级**：先做 F 再考虑 |
| **F** | **清场效率轴**：`kills/千拍` 与「20 杀的时间预算」 | 训练侧（奖励/观测/架构） | §200 已指认 86% 输在基地被拆、且不是「该守不守」而是「清不完」；守家三刀全 ≤ +1pp 后，这是唯一没被否的主轴 | 慢变量，30 iter 级才能读；不能靠调 eval |
| **D** | **承认执行体系到顶，目标改 85%** | 零 | 目标可交付性 | 放弃 90%；但 85% 也需近完美路由 |

> **v7 结论（2026-12-03 结账）**：守家轴（实现层 §201 / 语义层 §202 / 时机+路由层 §214）三次独立实验，
> **可用净增益上界 ≈ +1pp** ⇒ 关账。原推荐顺序 A → B 已全部执行且全部为负，
> 下一刀改 **F（清场效率）**：它是 §200 唯一指认、且从未被实验否掉的轴；
> C（targetFocus 训练版）降到「F 无果时的备选」，因为 A 已证明**瞬时条件这一维不含可用的信息**。

> **P′-6.3 的技术遗产（值得留）**：`pressure`（局内累计受压占比）+ `--pressure-gate/--pressure-warmup`
> 这条通路让任何「按局类型条件化」的臂都能零训练试一遍；本刀证明它**能在选对局（8.6 倍集中度）**，
> 只是这类「局类型」信息对当前执行器没有可兑现的增益。

---

## 12. 附录

### A. 评审历史摘要

- **review-k3（v1）**：要求概率闭环、option 联合分布、低层 mask、GRU 序列、搜索状态契约、机制门、三池、LCB。已并入 §4/§7/§8。
- **review-glm（v2）**：指出优先级倒置、D1 独立执行器风险、E1/E2/E3、P0 质量门、5 类映射、P1 target、μ 过度设计、历史权重、离线 restore、基地环事实、39.7 基线。已并入 §2/§3/§6/§8。
- **review-qw（v3）**：指出 A/B 门控混用、E1 不能 target、Input 状态、E2′、P′-1 工具链、控制台/Paddle、P′-2b 交还对象、统计门、B8/B10、mask 冲突、throughput、模型数字、3/5 类。已并入 §0/§3/§4/§8/§9。

### B. 代码地图

| 文件 | 作用 |
|---|---|
| `nn-training/worker/models/student.py` | StudentNet/PPOStudent |
| `nn-training/common/schema.py` | obs/action schema |
| `src/nn/obs-encoder.ts` | TS 观测编码 |
| `src/nn/infer.ts` | TS 推理 |
| `src/nn/policy-input.ts` | 决策门/输入 |
| `src/ai/god/DecisionCore.ts` | 候选 + 固定权重（只读） |
| `src/ai/god/think.ts` | thinkImpl/runChain/endFrame 生命周期 |
| `src/ai/god/Navigator.ts` | 导航 Impl（E2′ 调用） |
| `src/ai/god/FireControl.ts` | 火控 Impl |
| `src/ai/god/ThreatAssessor.ts` | 威胁/躲弹 |
| `src/ai/god/Chokepoint.ts` | 咽喉/威胁点 |
| `src/ai/god/CoveragePlanner.ts` | coverage |
| `src/ai/god/candidates/CarvePath.ts` | 拆墙 |
| `src/ai/god/candidates/DefenseIntercept.ts` | 防守拦截 |
| `src/nn/dodge-l0.ts` | L0 安全层 |
| `src/nn/goal-executor.ts` | 执行器先例（不直接复用 676 格） |
| `tools/sim/export-counterfactual-goals.ts` | 分支 rollout |
| `src/nn/intent-oracle-probe.ts` | intent-oracle |
| `nn-training/deploy-budget.json` | stale 预算 |
| `src/nn/conv/conv-shape.ts` | conv 19ch |

### C. 历史数字

| 数字 | 口径 |
|---|---|
| 39.7% | g11-ringkill.it580，700 局 |
| 44.43% / 44.29% | g7-def.it120，wins/outcome 差一局 |
| God 78.9% / NN 41.3% | §161，700 局 |
| God 67.9% / NN 44.3% | §160 补三，3360 局，不同 seed |
| 环内拦截 36.7/19.6 | §161 |
| ttk 127.7/140.5 | §161 |
| kills 17.96/13.15 | §153 |
| B8/B10 +16.29/+13.29 | ep80/hard 700 对 |
| Intent 75.0 / oracle 76.6@36 / 73.4@30 | 旧代码 |
| Goal T9a −78.8 / goal-god 0% | Goal-Space |
| 逐帧 BC 0.15–9.14% | §155/§156 |
| 当前 73,668 | v6+policyExtra |
| deploy-budget 70,087 | stale |
| α 网格 Δ −5.14…+1.14 | 3 ckpt × α{0.25,0.5,0.75,1.0}，700 对/格，exec 388/700 恒定（2026-12-03） |
| low_head 偏离率 0.238% / 3.40% | ent0.it21（4629 拍）/ lr1e4.it8（5028 拍），per-tick shard |
| 75.43% / 528 | `hier-option-def.it408` + `--target-mode defense`，700 局（**当前主臂**，2026-12-03） |
| 76.43% / 535 | 同权重 + `--option-delegate`（三类全纯委托）；对 75.43 为 +1.00pp（p=0.666） |
| 433 / 95 / 120 / 52 | defense 池分解 both_win / only_us / only_god / both_lose |
| 96.71% / 92.57% / 99.43% | 12 臂（≥525 胜）/ 5 臂（≥530 胜）/ 29 臂 逐局并集（2026-12-03） |
| 84.14% / +8.71pp | `nearest ∪ defense` 并集（589/700），即 targetMode 二值切换 oracle |
| 1500 拍 / −2.88 杀 | only_god 120 局里我们与 God 的击杀分叉起点与 5500 拍差距 |
| 28.79%→23.87% | 总静止率（`idleTicks`）defense 基线 → 去抖 N=2；胜率 528→160 同步 |

### D. 参考论文

IMPALA 2018 · R2D2 2019 · AlphaStar 2019 · OpenAI Five 2019 · Options 1999 · FeUdal 2017 · HIRO 2019 · UNREAL 2016 · DAgger 2011 · AlphaZero 2018 · Expert Iteration 2017 · Gumbel MuZero 2022 · Invalid Action Masking 2020 · Relational Deep RL 2018 · DreamerV3 2023（不作为第一步）。

### E. 术语表

- **A/B**：追平/超越 headroom。
- **E1/E2′/E2″/E3**：执行器路线。
- **cold-start**：分支从干净 executor 状态开始。
- **CRN**：common random numbers。
- **forceTick**：强制一拍但保持 endFrame 语义。
- **throughput**：kills/1000、首杀、shots/kill、travel/kill。
- **OTHER**：无法映射到 option 的 branch 覆盖桶。

### F. 自审记录（v5）

**已核对/已修**

- [x] 任务口径：classic35/hard/3 命/0 星/36000 拍/原版砖环；`g7-def` 错注释不改。
- [x] 基线：39.7 起跑线；44.43 单点峰；44.29 口径差。
- [x] A/B 分开：A 决定 P1；B 只决定搜索/参数化。
- [x] P′-0：fail-closed、B8/B10/branchTotals、Input capture/restore、CRN、forceTick、prereg。
- [x] E1 不能 target；E2′ 主候选；E2″/E3 后置。
- [x] P′-2a option-only；P′-2a2 target/param 在 E2′ 后（2026-11-28：break 独活，其余砍；§168）。
- [x] P′-2b0/1；交还对象/forceTick。
- [x] 三池；**700 开发目标 85%**；**90 用 C（2100→3500）**；**95 先不做**。
- [x] B8/B10 interim；train/deploy gap。
- [x] mask L0/软约束；堵枪眼/对枪消弹不被硬禁。
- [x] throughput 主指标；廉价对照臂。
- [x] 73,668；deploy-budget stale；conv 19ch；24 动作四端。
- [x] **3 类动作 + 嵌套修饰维度**（targetKind/pathMode；BREAK/PICKUP 是动作因子；5 类后续消融）。
- [x] **课程 B 小家族**（`hier-option-3/-5/-5p`）；**Paddle B**（twin/parity/fail-closed）。
- [x] 风险/回退/开放项；文件/命令速查。

**已拍板（详见 §11.1）**

- commit 120/240/360；OTHER≤10%、forced≥85%、top-1≥65%。
- A/B 2100 LCB>0；700 只筛查；H 先 120/240；pilot 10 局。
- P′-2b pilot 500→2000；H60 筛查/30/120 确认；V bootstrap 主；opening 层。
- P′-3 严格白名单；P′-4a 3 类 + targetKind/pathMode 修饰；Paddle B。
- 700 开发 85%；90 用 C；95 先不做。

**仍开放（见 §11.2）**

1. targetKind/pathMode 的 mask 与 rare 模式阈值。
2. commit 桶 120/240/360 的编号/mask。
3. `hier-option-3/-5/-5p` 的 JSONC 参数。
4. Paddle parity fixture 的字段/负责人/失败路径。
5. 90% 两阶段的中间带/止损规则。
6. 95% 的启用条件。
7. 搜索预算 pilot 外推公式/上限。
8. P′-3 白名单字段的落地实现。

**明确不确定（不装懂）**

- `intent-oracle` 在当前 classic35/0★ 的真实水平未知；“~35pp 追平”是量级推断，P′-1 回答。
- `goal-god` 0.0% 可能含 canary 期 bug；P′-1 重跑后再定 E3。
- E2′ 未实现；byte-identical 质量门未跑。
- P′-2b 只测短视 headroom；为零不判死长程/option 级。
- God 对池敏感（78.9 vs 67.9）；所有“God 地板”以 P′-1 钉的池为准。
- 成本/延迟均为估算；以 P′-0 pilot 实测为准。

**有意移出正文**

- k3/glm/qw 的逐条评审原文与 v1–v4 历史 P 卡不在正文；结论已并入 §0–§9，摘要在附录 A。需要追溯时看 `plan/hierarchical.review-*.md` 与 git 历史。
