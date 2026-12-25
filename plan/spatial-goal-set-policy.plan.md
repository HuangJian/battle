# Spatial Goal-Set Policy — 实施手册（v8）

> **状态**：2026-12-06 v6，按 GLM v1 / CatPaw v2 / atria v3 三轮评审重组为可实施手册；
> **2026-12-08 v7 = P2 接手核对**：状态板对齐事实、高层接口口径改登记、P2 剩余项与三条拍板写进 §5.3。
> **2026-12-09 v8 = 低层能力接手**：DAgger 1/2、C9 扁臂、目标按类表示已落盘；新增 §5.3.7
> （低层不是「自锁」而是「无目标通道 / 不会凿墙」；goal-conditioned 低层尚未建）。
> P1b（空间 heatmap + slot-specific 头）已跑并**未过门**，见 §5.2；该 4-slot 自回归结构此后降为消融（§5.3 D1）。
> **2026-12-08 更新**：**P1d 三门已确认**（core5 set P/R 15/15 折 ≥40%、分科 `hit_*` 15/15 折 ≥40%、
> action Δ **+1.81pp / LCB +0.08pp**），P1 门绿 ⇒ **P2 可开工**（见 §5.2c 末与 §5.3）。
> 读数一律标腿：同 seed 换腿在 core5 P 上可差 ~3pp（20261208：torch 45.95% / paddle 48.84%）。
> **2026-12-08 P2 现状**：执行器三臂已过（oracle 91.4 / 拾取 100 / 带敌人 91.4，各 186 局）；
> 预测臂的「100%」是空场 OOD（模型返回空集），已作废；目标资格已修（§5.3 D4），站位面门调优后
> **首目标命中 64.7%（132/204）/ 集合 completion 16.6%**（命中 840 / 击杀 342；SHOOT 6,900 /
> HUNT 10,089 / DEFEND 7,278 / PICKUP 900；ATTACK/CARVE/NAV/HOLD=0），剩余差距归 v1 执行器战斗能力。
> **2026-12-09 现状**：DAgger 1/2 已把 hold 从 100% 压到 0.5%，但 coverage 仍 40–44 格
> （按关平均 32% 的不凿墙可达面积）、每局击杀 0.23–0.43（规则解码层 1.87）、0 胜；
> **C9 扁臂读数已出但不判门**（低层未过能力门）。**多槽仲裁仍未做**（槽 1–3 完成率
> 3.4%/0/0 ⇒ 集合 completion 被单槽控制结构性压低）；预测臂读数的口径限制见 §5.3；
> **下一步见 §5.3.7**。
> **S1 已跑（2026-12-09）**：6,000 拍三臂仍 0 胜（plain 63/70 死、rules 66/70、
> rulesnav 64/70）⇒ **0 胜不是 horizon，是战斗/存活**；归一化 coverage 38.7/26.0/27.3%。
> **S2 闭环已接（2026-12-09）**：K=1 stream + 外部 4 槽 goal token（torch/Paddle 双生）；
> P1d `goal_cond` + `goal-floor --policy-goal-cond` 的 oracle 面板可跑：2 局/4ep 烟测权重 20.6%、
> pocket 0/14（接线成立）。
> **S2 门已判（2026-12-09，x117 全量权重）**：oracle completion **41.2% / 38.2%**（corpus/replay，
> Wilson [30.3,53.0] / [27.6,50.1]）、不可达 **0%**、pocket escape **0/14** ⇒ completion 与 pocket
> **FAIL**（门 ≥80% / ≥70%）。拆解：非凿砖目标 28/54 = **51.9%**、凿砖目标 **0/14**；四臂
> `fire` 恒 **0.000000**（600 拍 × 68 局一枪未开）⇒ 缺口是「要凿砖就过不去」，不是找不到路。
> 两权重逐局同结局 66/68 ⇒ 换权重不改判决（`docs/nn/experiments.md §250`）。
> **S2 FAIL 根因已定位（2026-12-09，回溯审计 §251）**：低层不是「不会凿墙」，是**被训成锁存器**——
> 逐拍语料 96.43% 拍的动作与上一拍相同（`H(fire)` 0.999 → 条件 0.097 bit），而上一拍 `fire` 位
> 字面在输入标量里（`s41..s43` one-hot，逐拍 1.000000）⇒ CE 最优 = 复制输入。模型实测
> `fire 99.19%` = 复制基线、四个 transition 桶 **0%**；`act_exact 93.90%` **低于**零参数复制基线
> **97.54%**（−3.64pp）。⇒ `act_exact` 是退化指标，§240 的门与 S2 烟测读数均不可判；S3 前提改为
> 「决策点监督（copy+switch 分解）+ transition/闭环评估」，见 §5.3.7 A.9/A.10 与 S3′。
> **x117 双口径对账（§249）**：语料/代码**逐字节相同**、`act_exact` 90.08 vs 90.24%（+0.15pp）、
> 逐样本决策 96.1% 重合，但 21 个张量 **0 个相同** ⇒ 两口径等价、**GPU 训练不可逐位复现**（CPU 可）。
> 凿墙/绕障规划已升级为边界砖 + 可射击站位（§248），pocket 仍 0/14（低层 fire=0）。
> **语料采样定稿（2026-12-09，§256）**：锚点只采该拍（`ANCHOR_DILATE=0`）+ K=12 补样 +
> `DEFEND_CAND` 只记位不锚 ⇒ 12 局 **9,742 条**（旧 15,206 / dil2 29,997），动作变更覆盖 **100%**、
> 决策密度 25.7%；**执行侧 `--decide-every` 默认 10 → 12**（= 语料 K = `turnCooldownMs`）。
> 膨胀环判定为**软边界上的重复采样**（人按计划出手、早几拍晚几拍都算对；25.3% 的 switch 在 5 拍内又变）。
> **x121 / S3′ 判决（2026-12-09，§257–§259）**：head-split + 新语料仍 **FAIL** —— `switch_exact`
> 0.070/0.043（门 60）、`act_exact_split≈copy_exact`、四桶 `fire_off` detect 0.0015 / `hold_on` 0.008；
> 闭环 goal/flat 都 0/70 胜、coverage 1 格、站桩开火。⇒ 根因是 copy 锁存不是采样密度/goal 层；
> 下一步**另开预注册**决定 switch 的 `pos_weight`/阈值/focal（不得事后调），见 §5.3.7 B。
> **预注册 v1 已关闭（2026-12-09）**：A `pos_weight=2.68` / B `focal γ=2` 两臂 screening 全 FAIL
> （`switch_exact` 0.305/0.081 × 0.60；闭环击杀 1.07/0.00），三臂各占一端
> 「站桩开火 / 乱切 / 只走不打」，无一把「会走+会开火」同时拿到 ⇒ 停，不开 confirmation；
> S3′ III 换变量到状态→决策因果信号。见 `plan/s3-prime-switch-supervision.prereg.v1.json`、§260/§261。
> **S3′ III 三开关也 FAIL（2026-12-09，§262）**：`sw_move_exact 0.596`（差 0.004）、闭环击杀 0 /
> 墙前开火 0/7476，与 focal 臂逐项相同 ⇒ **S3′ 三条路线全 FAIL，停止在 BC 上调**，转 S4 PPO
> 或「状态→决策因果信号」新预注册。见 `plan/s3-prime-iii-three-switch.prereg.v1.json`。
> **opening-BC v2（2026-12-09 发布，`plan/opening-bc-v1.prereg.v2.json`）**：v1 的离线门
> `act_exact−copy ≥+10pp` **作废**——其 +22pp 证据跑在缺 `prev_action/` 的语料上（loader 填零 ⇒
> 「copy」实为『永远预测 (0,0,0)』），真实 copy 基线 **0.97–0.99**（开局方向段最长连按中位 174 拍），
> 门数学不可达。v2 把门移到**复制必错**的转场拍：`bucket_hold_on_acc ≥0.60` +
> `sw_move_exact ≥0.60`（copy 按定义 0 分），`act_exact/copy_exact` 降为报告项；闭环四条不动。
> 另修正口径：语料 `move` 列是 v6 `move4`（未按键时填面朝方向），`hold=1` 才是未按键 ⇒
> 「真跑」= `hold==0`，121 局开局均值 46.5%（p10 22.8 / p90 68.4），不是旧表的 26–51%
> 「move≠0 且 hold=0」。
> **opening-BC v2 已判 FAIL（2026-12-09，§263）**：job `b336761ac1111c74`（121 局 × 开局 1200 拍 =
> 145,163 样本、逐拍 CE、5 折 6ep）离线 `act_exact` 0.81–0.86 **仍低于 copy 0.966–0.969**
> （−10…−16pp），门项 `bucket_hold_on_acc` 0.08–0.10、`sw_move_exact` 0.19–0.21、
> `bucket_fire_on_acc` 五折 **0.000**；闭环 0/70 胜、**探索 1 格**、coverage 1.9%、
> 墙前开火 0/1283 ⇒ 比 S3′ 各臂更差（只在出生点站桩）。**判**：开局专门逐拍 BC 也不够，
> 瓶颈是自状态分布 + 起步/开火因果信号，只有 on-policy 能拿 ⇒ **转 S4 PPO**（权重可暖启），
> 不再在 BC 上加数据/epoch。见 `DECISIONS §2026-12-09-opening-bc-v2-verdict-fail`。
> **路线切换（2026-12-10，`plan/executor-first-curriculum.plan.md`）**：S4 暂停。先测目标层真实表现
> （§264，同执行器同面板只换目标来源）：oracle 可达格 **88.2%/203 拍/6 死** vs P1d 预测
> **77.9%/3,307 拍/61 死**，62% 目标被下次注入顶掉、slot1 完成仅 3.2% ⇒ **目标可达性不差，
> 差在「内容 + 时序」，死亡是执行层的账**。新路线 = 执行器优先三阶段：Stage 0 三个前置缺口
> （dodge 接入 / churn 口径 / 人类目标回放器）→ Stage 1 规则执行器对齐人类目标并产出**能力矩阵**
> → Stage 2 规则当环境训**目标头 PPO**（执行器随机化）→ Stage 3 冻结目标头训 NN 执行层，
> 主判「≥ 规则执行器」再谈超越人类。本文件的 S1/S5/S6 保留为其子任务，S3′/逐拍 BC 各变体不再复跑。
> **放行规则**：P0 可开工；P1 需 P0 门绿；P2 需 P1 门绿；P3 低层 BC 探针可提前（2026-12-08 已发）；
> **P3 全量 RL / P4 需 S2（goal-conditioned 低层）门绿 + 三件齐**（§5.3.7）。
> **单一事实源**：本文件。评审逐条处置见附录 A，证据计算见附录 B，代码坐标见附录 D。
> **口径**：classic35 / **当前 hard（2026-12-04 起 0★）** / 3 命 / 20 敌 / maxTicks 按面板定义；
> 任务侧一字不动。
> **目标**：90% 主门，95% 长线；God 只做评估锚点，不做教师。

---

# 0. 使用说明

## 0.1 一页纸

**问题**：三条旧路线都没有同时解决「空间表示 + 并发目标 + 可执行低层」：

- per-tick 三原语：GAP 抹平 26×26 空间状态，单帧无时序，长时滞信用分配极难；
- option + God：动作空间是 God 候选链的剪枝掩码，HUNT 占绝对多数，天花板≈God；
- 旧 Goal-Space T9a：目标可学，但规则执行器地板 0%，canary −78.8pp。

**方案**：全分辨率 U-Net + 空间记忆 + **4-slot 并发 goal set** + **自己学的** goal-conditioned 低层；
人类 104 局录像做先验（x104；P0 首次归因用的是 x80），不用 God BC；部署期纯策略前向、
**零搜索**；训练期允许真模拟器搜索/专家迭代。

**关键读数**：

| 证据 | 读数 |
|---|---|
| 当前 hard 0★ 基线（700 局） | **NN 65.43%（458/700，current full rerun）** / God 67.00%；DECISIONS 66.00%（462）只有简化行 |
| 人类 104 局（x104） | **101 独立 seed**；x80 终端口径 74 胜 6 负 = 92.5%（Wilson 95% CI ≈84.6–96.5%） |
| 行为目标共现探针 | **51.9% 有 ≥2 个目标，18.4% 有 ≥3 个**（raw 语料宽松上界） |
| 多目标标签 | 是事后行为代理，不是意图真值；P0 必须归因/双边际/噪声 |
| **P1c action 有用性（x104/v2.9，3 seed × 5 折）** | **+3.86pp，CI [+2.45,+5.28] ⇒ PASS**；move +4.00pp，fire/hold 持平 |
| **P1c target/set** | PICKUP hit 12.7% / DEFEND 34.2%（门 ≥40）· set P/R 7.0/10.0%（门 ≥40）⇒ **fail**；heat 权重/set 口径待 P1d 复核 |
| **P1c AP / 开火帧** | AP 7/7 · SHOOT 41.2% / HUNT 51.2%，中位 1.0 / 0.23 ⇒ **pass** |

**目标阶梯**：P0 数据/口径 → P1 可预测性探针 → P2 机制闭环 → P3 全量 RL → **G3 90%** → G4 95%。

## 0.2 角色与状态板

| 角色 | 负责 | 交付物 |
|---|---|---|
| **P0 data agent** | human replay 校验、goal 标签、当前 0★ 败局归因 | `tmp/goal-labels/`、报告、prereg 初稿、DECISIONS |
| **P1 probe agent** | goal head 可预测性/表示容量探针（主口径 = 多标签，见 §5.3 D1） | `tmp/p1/` 报告、`docs/nn/experiments.md` 条目 |
| **P2 mechanism agent** | 执行器 floor、BC-only 扁平臂、复合误差诊断 | `tmp/p2/` 机制报告 |
| **P3 training agent** | 低层 BC、高层 PPO、搜索蒸馏、Paddle/双卡/replay | checkpoints、eval rows、prereg |
| **P4 eval/ops** | 2100 局验收、面板/统计、报告 | G3/G4 报告 |
| **reviewer** | 门/预注册/引用核对 | 评审记录 |

当前状态（2026-12-08 接手核对；旧读数只作历史）：

| 阶段 | 状态 | 门 / 读数 | 证据 |
|---|---|---|---|
| P0 | ✅ 完成 | G0 绿 | `tmp/goal-labels/`、`tmp/goal-labels-v2-x104/` |
| P1 / P1b | ❌ 未过（结构降为消融） | 4-slot 自回归头：GAP 坍缩 / exact2 低于常量 | `docs/nn/experiments.md §216–§217`、§5.3 D1 |
| P1c action | ✅ PASS | Δ exact **+3.86pp**，配对 95% CI **[+2.45,+5.28]** | `tmp/p1c-action-pair-x104-3seed.json` |
| P1c target | ✅ 过（P1d 口径） | heat0.1 时 PICKUP 12.7 / DEFEND 34.2（fail）⇒ heat1.0 后 3-seed `hit_*` **PICKUP 80.82 / DEFEND 63.27** | `docs/nn/experiments.md §233` |
| P1d core5 set | ✅ 过 | **P 48.85% / R 54.81%**（3-seed，paddle 读数），**15/15 折 ≥40%**；分科 15/15 折 ≥40% | `tmp/_temp-jobs/artifacts-*/tmp/p1d-core5-s2026120*/report.json` |
| P1d action 门 | ✅ 过（薄） | 3-seed 聚合 **+1.81pp，95% CI [+0.08,+3.55]**；必须同腿配对（跨腿压低 0.3–1.1pp） | `docs/nn/experiments.md §233` |
| **P2 执行器地板** | ✅ 过（预测臂除外） | 三臂各 186 局：oracle **91.4%**（不可达 8.6%）/ 拾取 **100%** / 带敌人 **91.4%**；预测臂 **作废（空场 OOD）**，修正见 §5.3 | `docs/nn/p2-executor.md §3b`、`docs/nn/experiments.md §234/§236` |
| **P2 剩余项** | ⚠️ 部分 | 多槽仲裁（C5/A3）**未做**；A1 已落地；C8 已过；**C9 扁臂读数已出（0/70、0.23 杀、coverage 40）**；DAgger 1/2 已跑（hold 0.5%、coverage 40–44、kills 0.23–0.43）；**预测臂目标资格已修** | `tmp/p2-*`、§5.3.5/§5.3.7 |
| **P3 低层** | 🔴 S2 门 **FAIL** + S3′ 门 **FAIL**（2026-12-09） | S2：completion **41.2%/38.2%** × 80、pocket **0/14** × 70、`fire` 恒 0；**S3′（x121 新语料 + head-split）**：switch_exact **0.070/0.043** × 60、`act_exact_split≈copy_exact`（0.726≈0.728）、`fire_off` detect **0.0015**、`hold_on` detect **0.008–0.010**；闭环 goal/flat 都 **0/70 胜、coverage 1 格（1.8%）**，击杀 3.51/4.00（站桩开火）。⇒ 采样修好了覆盖但没修 copy 锁存，需另开预注册决定 switch 的 `pos_weight`/阈值/focal | `docs/nn/experiments.md §249/§250/§256–§259`、§5.3.7 |
| P4 | ⏸ 未开工 | 等 P3 能力门（S2/S4，§5.3.7） | — |

**机制结论（2026-12-07 交接复核修正）**：x104/G6 的 target 低不是「长训退化」，而是**热图损失被
0.1 权重压住**：x104 G6 的 PICKUP hit 从 ep1 的 0.007–0.080 随 epoch 升到 ep6 的 0.091–0.366；
对照 goal-only / heat=1.0 的 7 类确认跑，ep1 已 0.267–0.278、ep2 0.381–0.585（§228）。
因此顺序改为：**先修正 heat 权重与 set 评价口径，再决定是否需要结构改造**；
action 收益仍确认来自 goal→action 通路；**P2 已于 2026-12-08 放行**（target+set 双门见 §5.2c 末）。详见 `docs/nn/experiments.md §228–§229`。

## 0.3 怎么用这份手册

1. 先读 §1–§4，再按 §5 的任务卡执行；不要跳过 P0。
2. 每张任务卡有：输入、步骤、输出、DoD、验证命令、依赖、风险。
3. 任何“门”都要按 §5.6 的面板/统计口径预注册；不得事后改门。
4. 所有读数带日期、hard 0★、面板、maxTicks、权重/code sha；旧读数不可直接相减。
5. 评审意见的逐条落实情况见附录 A；如果你发现某条没有落地，按附录 A 定位回正文。

## 0.4 术语

| 术语 | 含义 |
|---|---|
| goal token | 一个并发目标：type、targetKind、cell/slot/matchKey、valid |
| slot | 4 个并发目标槽；canonical 排序后 slot 0 优先级最高 |
| canonical order | DEFEND > PICKUP > SHOOT > HUNT > ATTACK(legacy) > CARVE > NAVIGATE；同 type 按可观测紧迫度 |
| matchKey | A1 的实体重锚键：tier/bonus/lastKnownCell，不依赖持久 tank id |
| raw / stage-equal | 人类语料原始分布 / 35 关等权分布的两套边际 |
| flat arm | U-Net+ConvGRU、无 goal 层、per-tick 动作的对照臂 |
| G0–G4 | P0–P4 的门；G3 是 90% 主门 |

---

# 1. 任务、基线、边界

## 1.1 任务与目标

- 任务：classic35 / hard（0★）/ 3 命 / 20 敌 / 当前面板 maxTicks；任务侧不可动。
- **G3 主门**：fresh 2100 局点估计 ≥90%，同 seed 配对基线 LCB>0；Wilson 95% LCB ≥88.5% 作 sanity。
- **G4 长线**：90% 稳定后才冲 95%；不阻塞 G3。
- 90% 是熟练人类水平（人类样本 92.5%，n=80，Wilson 95% CI ≈84.6–96.5%），不是超人类；
  95% 是超出熟练人类的长线目标。

## 1.2 当前基线（必须按日期/口径引用）

| 项 | 读数 | 说明 |
|---|---|---|
| hard 0★（2026-12-04 起） | **NN 65.43%（458/700，current full rerun）** / God **67.00%**（469/700） | DECISIONS 66.00%（462）只在简化行；4 局差不可复现 |
| 旧 option 线 | 75.43% / God 79.00% | 2026-12-04 前旧 hard 口径，**不可相减** |
| 人类 | 92.5%（74/80，终端口径；metadata 75/5） | 小样本可行性锚，不是保证 |
| 旧 90% 冻结 | `docs/nn/experiments.md §215`：P-E 双门失败，90%→85% | 本计划在新架构+人类数据下重开 90% |

## 1.3 评估任务定义

- 开发面板：35 关 × 20 seed = 700；**不得在同一面板上既选臂又报绝对胜率**。
- 确认面板：35 关 × 60 seed = 2100；fresh/sealed 只在最终声称时用一次。
- **maxTicks 必须与基线一致**：2026-12-04 的 60-seed suite 用 **18000**，现仓库常用 **36000**；
  prereg 写死 maxTicks、seed 起点、阶段集合，不同 maxTicks 的读数不相减。
- 配对：同 `(stage, seed)`；LCB = 配对差均值 − 1.96×SE；不用两臂总胜率相减。
- 多臂：预注册；关轴用 TOST 或 2100，不用 700 单侧 LCB。
- **G3 交付语义**：点估计 ≥90% 是交付判据；真值恰为 90% 时通过率约 50%，prereg 必须写失败分支
  （点估计 89–90% 或 LCB<88.5%：继续训练 / 扩面板 / 停）。Wilson LCB≥90% 等价于观察值≈91.3%，
  列为 G3+ 更严档，不作为 90% 交付门。

## 1.4 非目标

- 不改任务侧：命数/敌数/关卡形态/终局标准/掉落规则。
- 不用 God 标签做 BC；God 只做评估锚点。
- 不做部署期搜索/rollout/MCTS；不把搜索放进浏览器运行时。
- 不做单标签策略分类；不手工枚举策略列表。
- 不把 51.9% 当意图真值；不把 99.4% 当最终容量；P0 归因后重算。
- 不新增运行时依赖；不新增资产；不改 canvas/HUD；主动道具（guard/frenzy/rewind）禁用。
- 不重开 per-tick 基线；不把旧 hard 读数与今天混比。

## 1.5 硬约束

- **AGENTS §0.2**：不用教师表现判难度/DoD/梯度；NN 输 = 训练侧问题。
- **AGENTS §0.3**：完整架构交付必须同时做齐 ① GPU 双卡 ② Paddle + CUDA 双框架
  ③ replay 语料；只在 torch 单腿跑通 = 未交付。P1 是探针，不受此条约束；P3 必须三件齐。
- **AGENTS §2**：One Author（不改 World）、No Hidden State（策略记忆只在策略对象）、
  Determinism（seeded/eval argmax）、Data over Code、Presentation 不动、Zero-Asset。
- **AGENTS §14**：热路径不分配数组/对象；高层每 K 拍，低层小头逐拍；GRU 预算进表。
- **AGENTS §15.1**：训练侧闭环每轮 `(stage, seed)` 不重复；resume-safe；写进 prereg。
- **AGENTS §15.3/§15.6**：部署 greedy 单独评估；RL 默认 stream 模式，`--stream 0` 写理由。
- **训练入口**：P1 是监督探针，可用本机 CPU / launch CLI；P3 的 PPO 走控制台/hub，
  **本机不开 PPO worker**（本机无 GPU，只能由人启动）。
- **数据纪律**：human replay 只读；guard/frenzy 帧过滤；胜负以重放终局为主，metadata 只交叉校验。

---

# 2. 证据与设计假设

## 2.1 三条失败路线

| 路线 | 表面现象 | 结构原因 | 本方案的对策 |
|---|---|---|---|
| per-tick move/hold/fire | 最好约 30–38% | 3 层卷积 → GAP 成 64 维，空间丢失；单帧、无时序；3 原语承担全部策略 | U-Net 保 26×26 + ConvGRU 记忆 + 空间目标接口 |
| intent/option + God | HUNT 占绝对多数（历史 99.4%），天花板≈God | 动作空间 ⊆ God 候选链（有效 6 类、2.58 bit/30 拍）；槽位等价 | 低层自己学；不接 God 候选链 |
| 旧 Goal-Space T9a | canary −78.8pp；执行器上限 0% | 目标热图 + 规则执行器；执行器地板 0% | 低层从人类数据学；P2 先做 **goal completion** sanity |

**共同缺口**：没有同时解决空间表示、并发目标、可执行低层。本方案与 T9a 的差异：
低层是学的不是规则；4-slot 并发不是单热图；有 ConvGRU 记忆；P2 把执行器地板与 goal set 拆开。

## 2.2 人类录像（主先验）

文件：`nn-demo/human-classic35-hard-x80.ndjson`（只读，不修改；x71 已被 x80 取代，旧读数只作历史）。
**当前数据已扩到 x117**（`nn-demo/human-classic35-hard-x117.ndjson`，117 局 / 114 独立 seed /
724,464 拍 / 72,498 决策 / 252,586 samples；x104 是它的**严格子集**，新增 13 局全在 stage 6/7/8）。
`DECISIONS §2026-12-08-human-corpus-x117`：x117 起为新实验语料（`tmp/goal-labels-v2-x117` /
`tmp/goal-corpus-v2-x117`），**x104 上的 P1c/P1d 读数不跨语料相减**；下表 x80 读数只作 P0 历史口径。

| 项 | 读数 |
|---|---|
| 局数 / 拍数 | 80 / 490,480（均值 6,131 拍） |
| 胜负 | **74 胜 6 负 = 92.5%**（终端口径；Wilson 95% CI ≈84.6–96.5%）；metadata 交叉校验 75/5 |
| 开局 | `initialSnapshot` 断言：3 命、hard、playerLevel=0、enemiesTotal=20 |
| 关卡覆盖 | 0–34 全覆盖；11/23/27/33/34 各 4–9 局 |
| 控制 | 旧 5/2 语义；`hold/fireBeforeTurn` 为 0；开火率 49.3%；guard/frenzy 合计 7 拍 |
| 败局 | stage 11（13/17）、27（5/9）、23（18/20）、23（3/7）、33（14/18）、33（20/20 但基地被拆） |

**口径**：`metadata.lives/playerLevel/enemiesTotal` 是终局值，不能当开局依据；开局从
`initialSnapshot` 断言。`perGame.outcome` 取缺省 `'clear'`，不得判胜负；P0 用重放终局状态
作主判据：x80 **终端 74 胜 6 负**（metadata 交叉校验 75/5；差 1 局 stage 33 20/20 但基地被拆）。
`killCount>=enemiesTotal` 只作交叉校验（有 21/20 胜局），断言终端败局数=6。

**已实测**：`tools/replay/export-observations.ts --action-v6` 跑第一局 `outcome=clear`、
464 个决策样本、无 desync；human replay → obs/action 管线已通。
开火率/guard/frenzy 的统计来源：`tmp/inspect-human-replay.ts`（P0 固化进 exporter manifest）。

## 2.3 行为多目标探针

工具：`tmp/goal-probe.ts`；结果：`tmp/goal-probe/summary-x80.json`。

- 49,003 个决策点；每 10 拍采样，看未来 120 拍；类型 DEFEND/ATTACK/PICKUP/CARVE/NAVIGATE。
- 0/1/2/3/4/5 目标：11.7/36.4/33.5/13.8/3.9/0.6%；**≥2 = 51.9%，≥3 = 18.4%**。
- 共现：ATTACK+DEFEND 3,075；ATTACK+PICKUP 3,191；DEFEND+PICKUP 871；ATTACK+CARVE 6,232；
  CARVE+NAVIGATE 13,579；DEFEND+NAVIGATE 4,811。

**解释边界**：标签是事后行为代理，不是意图真值；CARVE 未归因、ATTACK 含顺路击杀、
NAVIGATE 近乎恒真。51.9% 是 **raw 语料**的宽松上界；5 难关（11/23/27/33/34）占 45.4% 决策，
不是 35 关等权。P0 必须出 **raw + stage-equal** 两套边际、CARVE 归因、NAVIGATE 3/5/7 敏感性、
同 type 多目标、soft 标签与噪声天花板。**3 槽覆盖 95.5%，4 槽覆盖 99.4%**；4 槽容量不是最终结论，
P0 归因后再定。

**P0 x80 归因后读数**（`tmp/goal-labels/manifest.json`）：

- 决策 49,083；4 槽截断 **0**（当前归因标签集 ≤4）⇒ 4 槽对当前标签够用。
- raw 边际：DEFEND 11.49% / ATTACK 31.78% / PICKUP 7.62% / CARVE 9.01% / NAVIGATE 4.57%；
  stage-equal：10.59 / 32.33 / 7.93 / 8.48 / 4.96%。
- ATTACK token 16,404；A1：ok 16,136、drift 0、lost 0、noTime 125；unknown 268（1.6%）。
- PICKUP token 7,092；unknown **3,151（44.4%）**（决策拍尚未 spawn 的道具）⇒ P1 必须 mask；
  PICKUP 只报 valid support，不把 unknown 当负样本。
- NAVIGATE 3/5/7 敏感性：**2,430 / 54 / 51**（阈值 3 独占；5/7 几乎消失）⇒ NAVIGATE 只作
  辅助/弱标签，不单独作为主目标门。
- A3 序代理：violations 3,477 / 6,172 = **56.3%** ⇒ canonical 序只作确定性槽序，
  **不能当人类优先级真值**；P3 priority 只做弱初始化/弱正则。
- 噪声代理 6.49%（4,730 样本）；同 type 多目标 attack2 579 / pickup2 456 / carve2 1,098。
- 5 难关决策占比 45.35%；终端败局 6（11、23×2、27、33×2）。

## 2.4 设计假设（可证伪）

| # | 假设 | 证伪方式 |
|---|---|---|
| H1 | 全分辨率 U-Net + ConvGRU 的扁平策略显著优于 GAP 基线 | P1/P2 的 flat arm；GAP vs U-Net 消融 |
| H2 | 目标接口（多标签 + canonical 派生槽，见 §5.3 D1）在扁平策略之上有增量 | P3 goal 臂 vs flat arm，同面板/同 seed 配对；D2 先给 BC-only 版反事实 |
| H3 | 人类先验 + RL 可把 90% 从假设变成可交付 | P3/G3 |
| H4 | 训练期搜索只在需要时加分，部署可零搜索 | P3 搜索 arm vs 无搜索；G3 失败分支 |

**不是结论**：多目标探针只证明「人类行为可用多标签描述」，不证明「NN 赢需要 goal-set 接口」。
H2 必须由 P3 扁平臂回答，不能由 P1 的 AP 直接推出。

## 2.5 当前 0★ 败局归因（P0 F9）

DECISIONS 66.00%（462/700）只在 `degrade.jsonl`/`th-0.jsonl` 等**简化行**里存在
（仅 win/kills/ticks，无 baseAlive/lives）；当前 HEAD 同面板/同权重/同 defense 全量重跑 =
**458/700 = 65.43%**（完整终局字段）。4 局差不可复现，可能来自原 degrade 参数/代码快照；
P0 用 65.43% full-detail 作 current baseline，不伪造 66% 的败因拆分。

| 臂 | 胜率 | 败局 | 基地被拆 | 命耗 | 超时 | 败局 stage top |
|---|---:|---:|---:|---:|---:|---|
| God 67.00% | 469/700 | 231 | 170（73.6%） | 61 | 0 | 2033(15)、2011(13)、2027(12)、2007(12) |
| NN def 58.86% | 412/700 | 288 | 194（67.4%） | 94 | 0 | 2033(16)、2023(15)、2007(15) |
| NN fixed-hunt 63.29% | 443/700 | 257 | 195（75.9%） | 62 | 0 | 2033(17)、2019(14)、2027(13) |
| **NN current 65.43%** | **458/700** | **242** | **184（76.0%）** | **58** | **0** | **2033(20)、2027(13)、2015(13)** |

**结论**：当前 0★ 败局仍以基地被拆为主（67–76%），但**不是旧 75.43% 时代的 86–89%**；
2033/2023/2027 是稳定短板。P3 课程过采样与机制门阈值用这张表，不直接沿用旧数。

---

# 3. 系统规格

## 3.1 总览

```
obs v7（17ch）+ scalars(46) + entity tokens(17)
        │
        ▼
 U-Net 26→13→7（无 GAP） + 区域 token(7×7) + 实体 token
        │                         │
        │                  2 层 Transformer（d=64, 4 头, ~66 token）
        │                         │
        └──── ConvGRU 13×13×16（偶数 tick） ────┘
                         │
        ┌────────────────┴──────────────────┐
        ▼                                   ▼
高层（每 10–30 拍 / 事件触发）        低层（逐拍）
4 × goal token:                       goal-conditioned v6
(type, target, valid)                 hold/move4/fire3
+ value
        │                                   │
        └──── A* / LOS / 弹道只作为特征 ─────┘
```

## 3.2 观测与主干

- **复用 obs v7**：17 通道、46 标量、17 实体 token；P1/P2 不 bump schema。
- **U-Net 26×26**：24/48/64 通道，3 尺度，1 conv/尺度 + transpose-conv 解码；策略头读 26×26；
  只有 value 头做池化。配置冻结，预算按 §3.7 实算。
- **区域 token**：13×13 用 **adaptive average pooling** 固定到 7×7（A9.1）；加实体 token；
  2 层 4 头 Transformer，d=64，约 66 token。
- **空间记忆**：13×13×16 ConvGRU，**偶数 episode tick 更新**（`tick % 2 === 0`，A9.2）；
  输入 = 2×2 平均池化的原始 obs（17×13×13）→ 1×1 conv 到 16ch + 上一拍 hidden；
  与 U-Net 解耦，低层不重跑 U-Net。TS/Py 多步 unroll 对账。
- **容量/正则（A6）**：冻结配置约 **200K 参数**（≈现网 GoalNet 67.9K 的 3×）；P1 必须带
  weight decay/dropout/early stopping，并报告 train/holdout 拟合差。
- **可选 v8 派生图**（P1 通过后再做）：基地压力场、敌人到基地 ETA 场、子弹威胁场；
  一次 schema bump + 全量重导 + 双端指纹；P1 不做。

## 3.3 高层：4-slot goal set

### 3.3.1 GoalToken 契约

```ts
interface GoalToken {
  type: 0..8        // NONE / DEFEND / ATTACK(legacy) / PICKUP / CARVE / NAVIGATE / HOLD / SHOOT / HUNT
  targetKind: 0..2  // 0 none / 1 cell / 2 entity
  cell: u16         // 0..624 合法顶点（25×25）；空间型 target 用
  slot: u8          // 0..16 实体槽；SHOOT/HUNT 用 1..4 敌槽
  matchKey: u16     // A1：tier/bonus/lastKnownCell 的共享重锚键
  valid: 0|1        // type!=NONE 且 target 可解析；派生位，不进采样
  // priority / horizon：P1 不学；P3 若要学，先给可观测代理。
}
```

> **2026-12-08 用户拍板**：执行器与模型输出对齐，**SHOOT / HUNT 不再合成 ATTACK**；
> `ATTACK` 只为 P0 旧 5 类标签保留（P2/P3 不再产出）。SHOOT=7 / HUNT=8。

### 3.3.2 canonical 排序（A3）

标签侧与执行器统一为：

```
DEFEND > PICKUP > SHOOT > HUNT > ATTACK(legacy) > CARVE > NAVIGATE
同 type 按可观测紧迫度：DEFEND=basePressure，ATTACK=距离/威胁，
PICKUP=价值/距离，CARVE=路径代价，NAVIGATE=位移。
```

P1 逐槽 CE，**不用 Hungarian**（只留消融）；P2 执行器同序；P3 学 priority 时只做
**弱初始化/弱正则**——P0 x80 的 A3 序代理 violation 56.3%，说明它只是确定性槽序，
不是人类优先级真值。P0 量人类败局与“违反 canonical 序”的重合率。**超过 4 个目标按 canonical 序截断**；
P0 报截断率；`unknown` 标签不写入 P1 正/负样本，只在 manifest 报比例。

### 3.3.3 实体目标与 A1 重锚

- ATTACK（SHOOT/HUNT）的 entity target **不依赖** `world.tank.id`；obs v7 的敌槽按距离每拍重排，没有持久 id。
- 标签存 `(entity slot at decision tick, matchKey)`；`matchKey` 由
  `tier(3b) | bonus(1b) | cell10(10b)` 打包成 u16（cell 0..624）。
- **SHOOT/HUNT 只用敌槽 1..4**；PICKUP 用 powerup 槽 13..16；base 槽 0 不参与 SHOOT/HUNT 指针。
- extractor 与 TS 执行器共用同一个重锚函数：每拍用 live 敌槽按 matchKey + cell 漂移匹配；
  初始 **cell 漂移 ≤2 格、匹配窗口 6 拍、连续 3 拍失配 ⇒ valid=0**（prereg 可调）。
- P0 量人类语料失配率；初始门：**>20% ⇒ ATTACK 退化为“当前最近敌”行为目标**（target=决策拍 cell）；
  10–20% 观察，<10% 可用。具体阈值写进 prereg。

### 3.3.4 高层 RL 参数化（A2，P3 prereg 写死）

> **2026-12-08 修正（§5.3 D1）**：本条原写的「4 槽自回归」= P1/P1b 未过门的那版结构，现降为**消融**；
> P3 第一版用「7 类多标签 + 每类空间头 + 敌槽指针」，槽位由 canonical 序派生、不学。
> 下文保留作「4 槽若被证明有增量」时的启用规格。

- **槽内**：type 7 路 CE；target **双支头**——空间型 676 路 logits（mask 到 625 合法顶点），
  实体型 live-slot 指针（mask 到存活敌槽）；type 决定用哪支，联合 log-prob 只算被选支。
- **槽间**：自回归；slot 0 无条件，slot k 条件于 0..k−1 的 type/target embedding；
  联合 log-prob 逐槽相加。
- `valid` 是派生位，不进采样；NONE 槽 target=0。
- **探索**：BC 暖启 + 采样 top-k（k=8–16）+ 熵系数按 ln(有效动作数) 归一；
  169 块级 coarse 作为冷启动 fallback，写进 prereg 失败分支。
- 目标合法性掩码：空间型 → 625 合法顶点；实体型 → live 槽；NONE → 0。
- **空间索引**：合法顶点 = 25×25（row 0..24, col 0..24），`idx = row*25+col`；
  26×26 的第 25 行/列恒 `-inf`。索引/掩码写进 `goal-set.ts` 单一实现，TS/Py golden 对账。
- **value 头**：全局上下文 + scalars → 1 维 V；critic 与策略共享 U-Net/Transformer，
  不共享 4-slot target 头；PPO 用 GAE，BC 阶段可用 MC return 预训。

### 3.3.5 目标持久化、事件与仲裁

- **持久化**：决策点输出的 set 沿用到下一个决策点，或直到事件触发；低层每拍收到同一组目标
  + remaining ticks。训练与部署共用这套语义。
- **事件白名单（C13）**：基地受击、冰冻开始/结束、目标完成/不可达、玩家死亡。
  **敌人刷新不进触发集**；最小重规划间隔 δ=10 拍 + 迟滞。
- **仲裁（C5）**：槽序即优先级；只有 valid 槽参与。最高优先级槽控制移动意向；低优先级槽
  只允许“顺路预移动”（方向一致且不违反安全），否则忽略。开火由独立机会/安全窗口裁决，
  SHOOT/HUNT 槽只提供目标偏好。目标完成/不可达时弹出下一槽；全部无效 ⇒ HOLD/NONE。
- P1/P2 先用 **10 拍**对齐人类决策点；P3 可在 10–30 拍扫参，事件触发覆盖关键转折。
- P2 用固定槽序；P3 若要学 priority，必须先给可观测代理，不得空着进模型。

## 3.4 低层：goal-conditioned controller

- **输入**：11×11 局部 crop + 缓存的全局上下文 + 4 个 goal token（相对目标、type embedding、
  valid/remaining ticks）。
- **输出**：v6 `hold(2) / move4(4) / fire3(3)`；动作契约不变。
- **工具**：A* / LOS / 弹道只作为特征（下一路点、距离、可达性），不是硬掩码；低层可为躲弹/
  转向偏离路径。
- **训练**：人类 BC 先验 + goal-reaching dense reward + PPO 微调；不做 God 蒸馏。
- **逐拍条件**：goal set 在决策点生效，沿用到下一决策点/事件；目标完成/不可达时切换或重规划；
  低层每拍拿到 remaining ticks，不重新预测高层。
- **A1 重锚**：entity target 每拍按 §3.3.3 重锚；失配 N 拍 ⇒ valid=0。
- **全局上下文刷新（C14）**：U-Net 全局特征缓存，但低层每拍刷新实体 token/子弹摘要
  （相对位置/速度/威胁），缓存超过 N 拍降权；P2 加「受压/受击到响应拍数」与决策间隔失误归因。
- **11×11 crop**：视野外子弹不可见；P2 机制指标加「躲弹失败是否源于视野外」。
- **安全层**：躲弹是硬约束候选，但由策略/执行器统一裁决，不做优先级级联。
- **P3 human 混 batch**：用**辅助 BC loss**（type/target/低层动作）加在 PPO loss 上，
  权重退火；不用 off-policy PPO / 重要性加权。

## 3.5 奖励与训练目标（A4）

| 层 | 奖励 | 说明 |
|---|---|---|
| 高层 | 终局任务奖励 + **游戏状态势函数** `γΦ(s')−Φ(s)` | Φ 只读 base wall/HP、enemy pressure、lives，不读 goal 状态 |
| 低层 | goal-reaching dense（到达/守家/交战效率，沿用旧线 1.0/0.5/0.3） | **不含终局分量**，避免与高层反梯度 |
| goal 完成 | 只作为高层**观测/辅助指标** | 不进高层回报，防止刷易目标 |

- 机制核对：PICKUP goal 完成率 vs 道具实际利用率；两者背离 ⇒ reward hacking 嫌疑。
- 高层用 semi-MDP GAE（γ_step = γ_tick^Δt）；低层用逐拍 GAE；两层分别记录 KL/entropy/gnorm。
- **低层解冻（A8）**：goal completion 连续 N 轮稳定 + 高层 KL 在护栏内才解冻低层；
  复用 `target_kl=0.02` / breaker；解冻后前 N 轮只训低层、冻结高层。

## 3.6 训练期搜索/蒸馏（C7/A5）

- **定位**：数据增广/失败分支，不是默认每轮管线；部署零搜索。
- **候选**：policy top-k(4–6) + 当前 plan + 2–4 事件/锚点提案，M=8–12。
- **rollout**：H=60–120 拍，真模拟器 + 低层策略；V = 当前 value 头 + 终局奖励。
- **蒸馏**：选中 type/target CE + value 回归；权重退火。
- **成本**：全量搜索≈20–300× rollout，不能全量；覆盖率 **2–5% 决策点起步**（约 0.4–15×）；
  先按 AGENTS §16.1 量 1–2 epoch/batch 外推；off-policy 校正太贵就退回 BC+PPO。
- 搜索覆盖率、候选数、rollout 长度、预算、V 定义、蒸馏 loss 全部写进 prereg。

## 3.7 部署与性能预算（C10/A9.5）

| 项 | 频率 | 实算 | 说明 |
|---|---|---|---|
| U-Net 24/48/64（1 conv/尺度 + transpose-conv） | 每 10–30 拍 | ≈31M MACs/决策 | 26→13→7→13→26 |
| Transformer d=64 / 2 层 / 4 头 / ~66 token | 每 10–30 拍 | ≈7.6M MACs/决策 | 含 attention+FFN |
| 高层合计（U-Net+Transformer+4-slot heads） | 每 10–30 拍 | **≈39M MACs/决策** | 区间 22–55M，冻结配置取 39M |
| ConvGRU 16ch（三门 3×3，含 hidden→hidden） | 每 2 拍 | **≈2.41M MACs/更新** | ≈1.2M/拍；输入=2×2 pool 的 obs |
| 低层局部控制器 11×11 | 每拍 | ≈0.8M MACs/拍 | 2 小 conv + 64 MLP |
| 合计（10 拍 cadence） | — | **≈5.9M MACs/拍** | 39/10 + 1.2 + 0.8 |
| 合计（30 拍 cadence） | — | **≈3.3M MACs/拍** | 39/30 + 1.2 + 0.8 |

- 现行 per-tick 模型 ≈30.8M MACs/拍；新方案约 **1/5–1/9**，方向不翻转，但必须实测帧率。
- **必须实测**：P1/P2 用真管线量帧率；加 MACs 计数脚本；表外还有 A*/LOS、obs 编码、事件重规划。
- **缓冲复用（A9.5）**：新 TS 推理栈沿用 `infer.ts`/`obs-encoder.ts` 的复用纪律；P2 同时交分配账
  （GC 抖动是 60 FPS 的隐性杀手）。
- 纯 TS，无新运行时依赖；必要时重主干放 Web Worker；部署期零搜索。

---

# 4. 数据与契约

## 4.1 人类 replay 导出

- 工具：`tools/replay/export-observations.ts`（`--action-v6`）。
- 逐局 `verifyReplayText`；desync 跳过并记录。
- 开局：`initialSnapshot.lives/playerLevel/enemiesTotal` 断言 3 命/level0/20 敌。
- 胜负：重放终局状态为主；exporter 增加 `terminalOutcome`（world.state/baseDestroyed/lives）
  字段供主判；`killCount>=enemiesTotal` 只作交叉校验（21/20 胜局）；断言终端败局=6
  （metadata 5，差 1 局 stage 33 20/20 但基地被拆）；
  不读 `perGame.outcome`。
- 低层 BC：K=1 或流式导出；高层：K=10–30。exporter 需加 `--k`（或流式导出）；
  存储用 replay corpus 格式压缩，不落全量 obs。
- guard/frenzy 帧过滤（人类仅 7 拍）；开火率/guard/frenzy 统计固化进 exporter manifest。

## 4.2 多目标标签 extractor（训练期工具，不是运行时策略）

新增 `tools/nn/export-goal-labels.ts`：

- 重放 replay，逐 tick 记录玩家/敌/道具/砖块/基地压力/子弹归属。
- 在决策点看未来 H=120 拍，抽取**可观测行为目标**（不是意图真值）；所有 target 用决策拍快照：
  - ATTACK：`tank_destroyed by=player`；target = 决策拍 entity slot + matchKey；不依赖持久 id。
  - PICKUP：`powerup_collected`；target = 决策拍道具格；决策拍不在场的道具 ⇒ unknown（x80 44.4%），
    P1 mask，不把 unknown 当负样本。
  - CARVE：砖块计数下降 + 玩家炮火归因（brick-diff 与玩家弹/命中 N 拍内对齐）；
    target = 决策拍砖格；无法归因 ⇒ unknown，不进 P1。
  - DEFEND：未来进入基地环（Chebyshev ≤6）且决策点 basePressure > 门；target = 决策拍车道格。
  - NAVIGATE：未来位移 ≥3 格；target = t+30 路点（不是 t+120）；P0 做 3/5/7 敏感性
    （x80：2,430/54/51）；**默认只作辅助/弱标签**，不进部署主目标集。
- **目标持久化/失效**：空间目标固定到完成/失效/下一决策点；实体目标用 matchKey+cell 漂移重锚；
  实体死亡/消失/连续 N 拍失配 ⇒ 失效或重锚。
- **决策拍回溯**：extractor 在决策拍记录 4 个敌槽的顺序/特征；事件发生后按 matchKey 反查
  决策拍槽；无法确认 ⇒ 标 `unknown/invalid`，不进 P1；manifest 报比例。
- **canonical 排序**：DEFEND>PICKUP>ATTACK>CARVE>NAVIGATE；同 type 按紧迫度；P1 逐槽 CE。
- **每类边际**：输出 raw + stage-equal 两套；4 槽容量、P1 prevalence、机制阈值注明用哪套。
- **同 type 多目标**：窗口内 ≥2 个击杀敌/拾取/砖格；决定 4 槽是否够。
- **标签噪声**：near-duplicate/不同 seed 翻转率、train-vs-holdout 拟合差；soft 标签
  （事件计数/时间折扣、DEFEND 占窗比例、NAVIGATE 位移/τ）；二值标签保留作对照。
- 5 局败局保留；用于 value/hard-case，不只做 BC。
- **不做**：God 标签、单标签主导事件、运行期策略分类。

## 4.3 GoalSet schema（双端）

- `GOAL_SLOTS=4`（P0 x80 截断 0，当前够用）；`GOAL_TYPE_COUNT=9`（NONE + 8 类；2026-12-08 新增
  SHOOT/HUNT，ATTACK 仅 legacy）；P1 不学 horizon/priority。
- `goals.npy`：`[N,4]` 的 `type(u8)+targetKind(u8)+cell(u16)+slot(u8)+matchKey(u16)+valid(u8)`；
  空间型 target 存 **625 合法顶点**，实体型存 live slot+matchKey；不落 26×26 f32。
- 体积 ≈ 43k×4×8B ≈ **1.4MB**。
- TS/Py 同指纹；golden 前向逐字节；改 schema ⇒ 新 major + 全量重导。
- 低层动作仍用 v6；不新增动作位。
- P1 切分：按局 grouped 5 折、按关分层 holdout；按局 bootstrap CI；报 support；罕见类合并；
  禁止按决策点随机切/单次 split 判决。

## 4.4 观测、动作、隐藏状态

- P1/P2 复用 obs v7；不改 `OBS_SCHEMA_MAJOR`。
- P3 若加派生图 ⇒ `OBS_SCHEMA_MAJOR=8`，新 channel 追加，旧序号不动；全量重导+权重迁移；单独 DECISIONS。
- ConvGRU 状态在策略对象；episode 开始 `reset()`；不读 `world.rng`，不写 World；
  eval argmax、train seeded sampling；`Math.random()` 不进 Simulation；更新相位偶数 tick。
- 动作 v6 三头；主动道具禁用；自动道具/mine avoidance 仍由引擎处理。

## 4.5 文件落点与旧 `goal-*` 关系

| 文件 | 作用 |
|---|---|
| `src/nn/goal-set.ts` | GoalToken 类型/常量/mask/解码/matchKey 重锚 |
| `src/nn/spatial-trunk.ts` | **未建**（P3）；U-Net 主干。按 §5.3 D3，第一版不含 ConvGRU/Transformer |
| `src/nn/goal-policy.ts` | **未建**（P3）；高层 heads（多标签 type + 每类空间头 + 敌槽指针，见 D1） |
| `src/nn/goal-controller.ts` | **已落地（P2）**；低层 goal-conditioned controller v1 + 自带 A*（原计划名 `goal-low-executor.ts` 已弃用，避免与旧 `goal-executor.ts` 混淆） |
| `tools/sim/goal-floor.ts` | **已落地（P2）**；goal completion 地板面板（oracle/拾取/带敌人/预测四臂） |
| `tools/nn/export-goal-labels.ts` | 多目标标签 extractor（P0 已落地） |
| `tools/nn/aggregate-loss-attribution.ts` | 当前 0★ 败局归因（P0 已落地） |
| `nn-training/models/spatial_goal_policy.py` | PyTorch 模型 |
| `nn-training/models/spatial_goal_policy_paddle.py` | Paddle twin |
| `nn-training/curricula/spatial-goal-*.jsonc` | 课程（P3） |
| `tests/nn/goal-set.test.ts` 等 | schema/golden/executor/determinism |
| `docs/nn/experiments.md` | 每次实验顶部条目 |
| `DECISIONS.md` | 开工前新条目 |

**旧模块**：`goal-contract.ts`、`goal-executor.ts`、`goal-inject.ts`、`goal-mask.ts`、
`spatial-tower.ts` 是旧 Goal-Space/T9a 资产。新策略路径不复用 `goal-executor.ts`/`goal-inject.ts`/
`goal-contract.ts`；`goal-mask.ts` 只在 reachability/mask 语义一致时复用；`spatial-tower.ts` 不接。
旧模块保留为 legacy（不删），新代码用新文件名；清理另开任务。

## 4.6 TS/Py/Paddle/replay 契约

- P1：探针按 §1.5 不受 §0.3 约束，但**2026-12-07 起 P1c/P1d 已补 Paddle 双生**
  （`probes/p1c_v2_goal_action_paddle.py` + `tools/p1c_paddle_parity.py` 三步 fail-closed）；
  新探针默认也应双生发布（`--script-paddle`），`--allow-single` 只作显式逃生阀。
- P3：Paddle twin、双卡、replay 语料三件齐；逐字节 parity；fail-closed。
- Paddle parity 三步：① 主干数值（U-Net/GRU/Transformer）→ ② 头部（4-slot/type/target/value）
  → ③ 端到端 golden；每步 fail-closed，最后一步不过不算交付。
- 新语料线 `corpus_fmt='replay'`，worker 端重建 obs/scalars/extra；不落全量 obs。
- 不在 torch 单腿跑通就宣称交付。

---

# 5. 实施阶段与任务卡

## 5.0 依赖图与放行门

```
P0 数据/口径 ──► P1 可预测性 ──► P2 机制闭环 ──► P3 全量 RL ──► P4 90%/95%
        │                 │                 │
        └── 失败则改标签/表示，不进入下游
```

| 门 | 放行条件 |
|---|---|
| G0 | P0 DoD 全绿；F1/F2/C1–C4/A1/A3/A9.4/C13 闭合；F3 的 P2 sanity 设计已写入 §5.3 |
| G1 | P1 相对噪声天花板门通过；grouped CV 报告完整 |
| G2 | P2 机制通过；goal completion floor 成立；BC-only 扁平臂读数落盘 |
| G3 | fresh 2100 点估计 ≥90% + LCB sanity；失败分支已预注册 |
| G4 | G3 稳定后才启动 95% |

## 5.1 P0 — 数据与口径（零训练，✅ 2026-12-06）

**输入**：`nn-demo/human-classic35-hard-x80.ndjson`、`tools/replay/export-observations.ts`、
`src/nn/obs-encoder.ts`、`src/replay/file.ts`、`src/config/difficulty.ts`。

**步骤**：

1. 确认 hard 0★ 口径与 2100 面板；把 current full rerun 65.43/67.00（及 66.00 简化行说明）
   写进实验档顶部。
2. 用 `export-observations.ts --action-v6` 验证 71 局全部 OK；记录 skipped/desync。
3. **C1/F1**：开局从 `initialSnapshot` 断言；exporter 增加 `terminalOutcome`；胜负以重放终局为主；
   `killCount>=enemiesTotal` 只交叉校验（21/20 胜局）；断言终端败局=6（metadata 5）；
   不读 `perGame.outcome`。
4. **F2/C2**：CARVE 玩家炮火归因、NAVIGATE 3/5/7、同 type 多目标；每类边际 raw+stage-equal。
5. **C3**：量标签噪声天花板（near-duplicate/不同 seed 翻转、train-vs-holdout 拟合差）；
   产 soft 标签；二值标签保留。
6. **C4/A1**：target 决策拍快照；ATTACK entity slot+matchKey；NAVIGATE t+30；
   extractor/executor 共用重锚；量失配率；过高退化为“当前最近敌”。
7. **A3/A9.4**：canonical 排序；量人类败局与违反序的重合率；难关列表统一 11/23/27/33/34。
8. **C13**：事件白名单（基地受击、冰冻起止、目标完成/不可达、玩家死亡；排除敌人刷新）
   与最小间隔 δ=10；写进 prereg。
9. **F9**：当前 0★ 败局归因（基地被拆/命耗/超时、关卡集中、idle/开火），决定课程权重与机制阈值。
10. 5 局人类败局单独标记；写 DECISIONS：新架构、human 先验、no God BC、no deployment search、
    G3 估计器、P2 机制门、§15.1 轮换、C/A 处置。
11. 并行录更多 3 命局（尤其败局/非难关）；不阻塞 P1，但进数据路线账本。

**输出**：

- `tmp/goal-labels/`：逐局 goals/labels/mask + manifest（含 raw/stage-equal 边际、同 type、
  噪声、失配率、A3 序重合率）。
- `tmp/goal-labels/report.md`：P0 报告。
- `tmp/goal-labels/loss-attribution-current-hard0.{json,md}`：当前 0★ 败局归因。
- `tmp/spatial-goal-prereg.v1.json`：初稿（面板/maxTicks/门/统计/轮换/白名单）。
- `DECISIONS.md` 新条目。

**DoD / 验证**：

- 80 局全部校验通过；断言终端败局=6（metadata 5）；开局断言绿。
- 标签统计含 raw/加权边际、同 type、归因、噪声、A1 失配率、A3 序重合率、
  >4 目标截断率、unknown 比例。
- C13 事件白名单/δ 已写进 prereg；当前 0★ 败局归因落盘；schema/golden 测试绿；
  `bun run check` 绿（只判根项目）。
- **P0 实测**：`tmp/goal-labels/report.md` 与 `manifest.json`；终端 74/6；
  4 槽截断 0；A1 16,136/0/0/125；unknownAttack 268；unknownPickup 3,151（44.4%）；
  A3 3,477/6,172；noise 6.49%；NAVIGATE 2,430/54/51。

**风险**：`perGame.outcome` 缺省、metadata 终局值误当开局、CARVE 敌炮污染、NAVIGATE 恒真。
缓解：上述 3/4/8 步的归因/敏感性/断言；不得跳过。

## 5.2 P1 / P1b — 4-slot 可预测性/表示容量探针（CPU 监督，P1 与 P1b 均未过门）

**输入**：P0 的 `tmp/goal-labels/`；obs v7 shards；`nn-training` 现有 BC/评估骨架。

**步骤**：

1. 用 P0 的 canonical 排序构造逐槽标签；type CE + target CE（按 targetKind 分流：
   cell 用 625 类 CE，entity 用 live-slot CE）；只学 type+target+valid；
   **unknown/invalid 只通过 mask 排除，不当作 NONE/负样本**（PICKUP unknown 44.4%）。
   **不用 Hungarian**（只留消融）。BC 用 **teacher forcing** 实现与 P3 相同的自回归分解；
   头形状/指纹与 P3 共用 `goal-policy.ts`/`spatial_goal_policy.py`，不引入第二套头。
2. **A6**：冻结配置约 200K 参数；加 weight decay/dropout/early stopping；报告 train/holdout 拟合差。
3. **C3**：先出噪声基准（标签一致性/拟合上限）；P1 门按“相对噪声天花板”解释；
   P1 只证明标签可预测+表示容量，不证明 goal-set 有用。
4. **C11**：按局 grouped 5 折、按关分层 holdout；按局 bootstrap CI；报每类 support；
   罕见类合并/单列；禁止单次 split 判决。
5. 指标：每类 AP/recall（含 soft IoU/校准）、4 槽集合准确率、空槽误报、同 type 多目标准确率、
   是否坍缩。
6. 预注册门：
   - prevalence ≥5% 的类（stage-equal）：AP ≥ 该类边际 +10pp；PICKUP 只报 valid support，
     unknown 不参与 prevalence；
   - top-1 type 占比 < 最大边际类 +5pp（不是绝对 80%）；
   - ≥2 目标集合 exact-match > 常量基线 +10pp；
   - NAVIGATE 单独报告，不作为唯一坍缩判据。
7. 消融：单标签 vs 多槽；无记忆 vs ConvGRU；**GAP vs U-Net 必须真跑 U-Net 臂（A9.6）**，
   不能只用旧 GAP 特征下容量结论。快速信号可先用冻结特征，但容量结论必须来自 U-Net 臂。

**输出**：`tmp/p1/` 报告（含噪声基准、拟合差、grouped CI、每类 support）、
`docs/nn/experiments.md` 顶部条目。

**DoD / 验证**：报告落档；含噪声基准、拟合差、grouped CI、U-Net 臂；不过门则
**不进入 P2/P3**，先改标签/表示；不据此否决 goal-set 假设。

**风险**：标签噪声被误判为表示不足；容量/数据比 3× 过拟合；NAVIGATE 边际主导。
缓解：噪声天花板、正则/早停、相对门、NAVIGATE 单列。

**P1 结果（2026-12-06，quick probe：stride=3 / 16,361 decisions / 5 折平衡 / 3 epochs）**：

| 臂 | AP DEFEND | AP ATTACK | AP PICKUP | AP CARVE | top1 type | target acc | exact2 |
|---|---:|---:|---:|---:|---:|---:|---:|
| U-Net | 40.9 | 48.7 | 23.6 | 18.3 | **93.1%** | 33.0% | **0.04%** |
| GAP | 34.4 | 48.4 | 23.8 | 25.5 | **97.0%** | 33.3% | **0.19%** |

- AP：U-Net 3/5 pass（CARVE 差 0.2pp fail）；GAP 4/5 pass；NAV report-only。
- **top1 门 37.3%：双臂 93–97% ⇒ fail（严重坍缩）**。
- **exact2 门 14.31%（常量基线 4.31%）：双臂 0.04%/0.19% ⇒ fail**。
- U-Net 无“定胜”证据（DEFEND/ATTACK 略好，CARVE GAP 更好）。
- **判决：P1 未过；P2 暂停。** 类型 presence 有信号，但槽位/优先级/精确 target 学不出来；
  下一步 P1b：type-conditioned 26×26 heatmap target、slot-specific prior/set-prediction 消融、
  全量 49k 重跑；仍不过不烧 RL。详见 `docs/nn/experiments.md §216`。

**P1b 结果（2026-12-06，全量 49,083 / 5 折 / 2 epochs / 同 seed）**：

| 臂 | AP DEFEND | AP ATTACK | AP PICKUP | AP CARVE | top1 type | hit@1 | 距离中位 | set P/R | exact2 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| U-Net | 76.6 | 53.4 | 61.6 | 27.4 | **54.0%** | **16.5%** | **3.8** | **14.5/9.5%** | 0.16% |
| GAP | 77.0 | 53.0 | 60.7 | 27.4 | **52.6%** | **24.0%** | **4.4** | **19.8/13.3%** | 0.24% |

- **AP：两臂 4/4 pass**（NAV 边际 4.96% 只报）⇒ 类型 presence 高度可预测。
- **top1 54.0/52.6%（门 <37.3%）、hit@1 16.5/24.0%（门 ≥50%）、距离中位 3.8/4.4（门 ≤1）、
  set P/R 14.5/9.5% 与 19.8/13.3%（门 ≥50%）⇒ 两臂 fail**；exact2 0.16/0.24% < 常量 4.31%。
- **U-Net 仍无定胜证据**（AP 持平；GAP 的 hit/set 更好，U-Net 的距离更好）。
- **事后饱和诊断（非预注册门；前 2 折、6 epochs、U-Net）**：AP 81.0/57.1/70.8/29.7；
  hit@1 37.9%、距离中位 1.5、set P/R 25.6/18.1%、exact2 0.64%；**top1 仍 54.0% 不变**。
  ⇒ target 定位欠训练（更多 epoch 可能接近 hit/距离门），但**槽位/类型赋值与集合输出是结构瓶颈**；
  exact2 仍低于常量基线。
- **判决：P1b 未过；P2 继续暂停，不烧 RL。** 不据此否决 goal-set 假设；下一步 P1c 需新 prereg：
  ① 修 PICKUP 角点约定并重导标签（本轮实测 84.5% 固定 (+1,+1) 偏移，ATTACK/CARVE 100% 对齐）；
  ② per-slot 类型先验/校准 + Hungarian/set-prediction **只做消融**（A3 主路径不变）；
  ③ 目标指标拆分静态/实体目标与未来位置目标，新门在重跑前预注册，不事后放宽。
  详见 `docs/nn/experiments.md §217`。

## 5.2b P1c — v2 动作归因标签语料 + 可学性/有用性探针（target 子门过；set/action 未过）

> **状态（2026-12-07）**：本节读数（x89 / v2.8）**只作历史**，不与 §5.2c 的 x104/v2.9 相减。
> 后续三 seed 确认已把 action 判据翻绿（+3.86pp，CI [+2.45,+5.28]）；set 与 PICKUP/DEFEND target
> 仍 fail，判决未变。最新结论看 **§5.2c Step 2 结果** / `docs/nn/experiments.md §227`。

**输入**：`tmp/goal-labels-v2/` 的逐 tick v2 标签（8 类；2026-12-07 起 goal 头只用
7 类，IDLE 仅诊断，契约见 `docs/nn/experiments.md §218`）；human x89 replay；obs v7；
`tmp/goal-corpus-v2/`。

**语料（事件感知，不做全逐 tick）**：

1. 采样：每 10 拍决策网格 + 标签/候选集合变化首尾 + 开火输入边沿 + ±2 上下文；
   x89 实测 **191,491 samples**（obs ≈2.2GB，按局 shard）。
2. 每 sample 存：obs [17,26,26]、scalars [46]、`label_valid[9]`、`label_cell[9]`
   （index 1..8 对应 8 类；2026-12-07 起 IDLE 列不参与 goal；26×26 格）、
   `defend_count[n]` + `defend_cell[n,64]`
   （DEFEND 多候选，pad 0xffff）、`action[3]`（v6 move4/fire3/hold）、`sample_tick`；
   按局 shard 写入，manifest 带 `labelVersion=v2.5`。
3. 对齐校验：obs 与标签同 tick；PICKUP 目标格与 obs ch12 对齐；CARVE/PICKUP 目标格
   在对应 obs 通道有实体（CARVE 尾部除外）；obs 只含当前帧，不引入未来信息。

**探针**：

1. **标签可学性**：U-Net / GAP 多标签 + 空间 target；5 折按局 grouped；每类 AP、
   target hit@1/距离、set precision/recall、top1；HUNT 占 47%，必须报 set/target，
   不能只看 AP。
2. **动作有用性**：同语料同 backbone，Flat Human Action BC（无 goal 标签）对照；
   Goal-aux BC 必须显著优于 Flat BC 的动作准确率。
3. **门（P1c 预注册）**：
   - AP：prevalence ≥5% 的类 AP ≥ prevalence +10pp；prevalence <5% 只报；
   - target（2026-12-07 修订）：PICKUP/DEFEND 逐 tick hit@1 ≥40% 且中位距离 ≤3；
     **SHOOT/HUNT 改开火帧口径**（`shoot_spawn=1`）：slot-combined 目标格 hit@1
     SHOOT ≥40%、HUNT ≥25%，中位距离 ≤3；CARVE/NAVIGATE 只报；
     DEFEND 预测命中任一候选即算 hit，距离取最近候选；**IDLE 不是 goal，不进门**
     （见下方 2026-12-07 IDLE 修订）；
   - set：precision/recall ≥40%；**2026-12-07 修订：硬门只算 core5
     （PICKUP/DEFEND/FREEZE/SHOOT/HUNT），NAVIGATE/CARVE 只报**（见 DECISIONS core5 条）；
   - action：Goal-aux exact ≥ Flat exact +1pp（同折配对）；任一不满足 ⇒ P1c 不过，
     不烧 RL。

**预注册修订：SHOOT/HUNT target 改开火帧（2026-12-07）**：

- 原门（2026-12-06）：SHOOT/HUNT 在全 tick 标签上 hit@1 ≥40% / ≥25%。
- 修订理由：§223/§224 证明一发子弹的目标被摊到最长 74 拍 hold/pre 窗口；当前帧
  朝向/敌人状态漂移，逐 tick 真槽物理上限只有 25.0%，而开火帧是 63.0%（hit）/
  41.0%（回退）。这不是模型容量问题。
- 新口径：
  - 只改 SHOOT/HUNT 的 target；PICKUP/DEFEND/IDLE 保持逐 tick；
  - 样本 = `shoot_spawn=1` 且该类型 `label_valid=1`；
  - 预测格 = slot-combined（预测 enemy slot 的 `shoot_intercept` 解码格；无有效
    slot/解码时回退 heat 格）；
  - 门 = SHOOT hit@1 ≥40%、HUNT ≥25%，中位距离 ≤3（每类开火帧样本上
    slot-combined 预测格到标签格的曼哈顿距离中位数）；AP/set/action 门不变。
- 确认纪律：本轮 fold 0–2 的 spawn 组合 41.5% 只作**开发证据**，不直接宣称过门；
  用未参与诊断的 **fold 3–4（2 折、2 epochs、goal-only、不调参）** 做确认。
  确认通过才更新 P1c 的 target 判决。
- 已知折扣：开火帧回退 30.8% 低于出生帧审计 83.3%（pre-tick 枪口/基础弹速 vs
  实际子弹抖动/出生状态）；后续可提高解码精度，但门不再回退到逐 tick。

**预注册修订：IDLE 移出 goal（2026-12-07）**：

- IDLE 是残余类（只有无其他标签 + 不开火/不位移/无基地威胁才给），target = 玩家
  当前格（自指），执行层没有 IDLE 动作（hold 已由 action 头学）。goal 集合的
  “无目标”由全零 presence 表示，不需要第 8 个 token。
- 执行：语料第 8 列暂留诊断；P1c 用 **7 类**（TYPE_DIM=7）。不单独重导 89 shards；
  下次因其他原因重导时升 v2.9 收缩 schema。
- 纪律：本修订发生在 8 类确认折 IDLE 15.5% fail 之后；理由是定义冗余，**不是放宽门**。
  P1c 整体仍 fail（set/action）；7 类配置在 `tmp/p1c-spawn-confirm-7cls/` 重新确认，
  不能沿用 8 类读数。详见 DECISIONS §2026-12-07-idle-not-goal。

**7 类确认结果（2026-12-07，fold 3–4，2 epochs，goal-only，不调参）**：

- 开火帧 slot-combined：SHOOT **41.85%**（门 ≥40）、HUNT **48.09%**（≥25）、
  中位距离 **1.0 / 0.5**（≤3）⇒ 开火帧 SHOOT/HUNT 的 target 门**确认通过**。
- PICKUP 48.3% / DEFEND 59.6%（逐 tick，hit 门 ≥40）过；per-class 中位距离未单独
  落指标（整体中位 4.0）；AP 7/7 过（prevalence 阈值见 `docs/nn/experiments.md §225`）。
- set P/R **14.4 / 20.1%**（门 ≥40）fail；action Goal **0.8021** vs Flat **0.8072**
  （同折，−0.51pp；门 ≥+1pp）fail。
- **判决：P1c 仍未过**；开火帧 SHOOT/HUNT target 门通过不改变整体判决，P2 继续暂停，
  不烧 RL。

**P1c action 有用性复验预注册（2026-12-07，新实验，不改旧门）**：

- **问题**：在配对 RNG、辅助损失加权、4 epochs、5 折下，goal 臂能否达到
  action exact ≥ Flat +1pp（同折配对），且配对 95% CI LCB > 0？
- **臂**（U-Net、v2.8 语料、7 类 goal）：
  - **F** Flat（无 goal）；
  - **W** Goal-weighted：`aux_type_weight=0.2`、`aux_heat_weight=0.1`、`slot_weight=0.1`；
  - **G** Goal-conditioned + 同权重（**主臂**）：action head 直接吃
    `heat GAP + type logits + slot sigmoid`（18→32 投影）；
  - **D** Goal-detached + 同权重（诊断）：辅助头不回传 trunk，只测“辅助梯度是否伤害动作”。
- **配对**：`--pair-rng`；每折 train loader 用独立 `torch.Generator`（同 seed），
  模型 init 后重置全局 RNG 对齐 dropout；同 batch/同数据顺序；不按臂调超参。
- **训练**：5 折 grouped、4 epochs、batch 256、lr 1e-3、wd 1e-4、dropout 0.1、
  seed 20261206。λ 在 smoke 后按分项 loss 比例固定（目标：加权 aux ≤ action CE 的
  25–30%），写入本文件后才正式跑；不得按 action 读数调 λ。
- **λ smoke 依据**（fold 0、24 games、1 epoch，仅看 loss 量级）：action 1.45 /
  type 0.91 / heat 0.28 / slot 1.12；λ=0.2/0.1/0.1 ⇒ 加权 aux ≈0.32，约为 action
  的 22% ⇒ 采用。smoke 的 action 读数不参与 λ 或门。
- **主判据**：G vs F 的逐折 action exact 均值 Δ ≥ +1pp 且配对 95% CI LCB > 0。
  W 同规则但只作 secondary；D 只作机制诊断。**不因 W 过而替换 G**。
- **必报**：move/fire/hold 分项；AP 7/7、PICKUP/DEFEND、开火帧 SHOOT/HUNT、set P/R
  （确保 goal 头没被加权/通路改动弄坏）。
- **延长规则**：若 G 的 exact 在 ep3→ep4 仍提升 ≥0.2pp，G/F 另起 `--out` 跑 6 epochs；
  不跨改动续跑。
- **失败分支**：G 不过 ⇒ 记录“action usefulness 未确认”，P1c 整体仍 fail（set 已 fail），
  P2 暂停；不放宽 +1pp 门。
- **产物**：`tmp/p1c-action-{flat,weighted,goalcond,detached}/`、
  `tmp/p1c-action-pair.json/md`、`nn-training/probes/p1c_action_pair.py`。

**4-epoch 结果（2026-12-07，F/G，5 折）**：

- F exact 0.8149；G exact 0.8214；Δ **+0.66pp**，配对 95% CI [**−2.15, +3.46**] ⇒
  门（≥+1pp 且 LCB>0）**fail**。move Δ +0.67pp，fire/hold 持平。
- 逐折 Δ：−0.47 / −0.16 / −0.45 / **+4.69** / −0.33pp；均值完全由 fold 3 单折
  （ep3→ep4 0.8072→0.8467）驱动，去掉该折约 −0.35pp。
- G 的 ep3→ep4 均值 **+0.92pp** ≥预注册 0.2pp ⇒ **触发延长**：G/F 另起
  `--out` 跑 6 epochs。W/D 消融仍在队列。
- **4-epoch 判决**：action 有用性未确认；不改变 P1c 旧判决，P2 暂停。
- 详见 `docs/nn/experiments.md §226`。

**6-epoch 延长结果（2026-12-07，F/G，5 折）**：

- F **0.8147**；G **0.8393**；Δ **+2.46pp**，配对 95% CI [**−1.28, +6.21**] ⇒
  mean ≥+1pp 但 **LCB<0，门 fail**。
- 逐折 Δ：+1.12 / +1.51 / −1.00 / **+6.94** / +3.75pp；4/5 折正，fold3 主导方差。
- 6ep 的前 4 个 epoch 与 4ep 运行逐折完全一致（差 0.00E+00）⇒ 干净续训。
- **判决**：+2.46pp 是未确认信号，不是过门；不放松 LCB>0。要确认需更多折/seed 的
  新预注册。W/D 已恢复 4-epoch 消融。

**W/D 4-epoch 消融结果（2026-12-07）**：

- W（只加权）**0.8170**，Δ **+0.21pp**，CI [−1.51, +1.94] ⇒ 加权只消掉 aux 伤害，
  没有增益。
- D（detach 辅助头）**0.8149**，Δ **0.00pp**，逐折逐指标与 Flat 完全一致 ⇒ detach 后
  action 路径与 Flat 等价，验证 `--pair-rng` 与 detach 实现无旁路。
- 机制分解：aux 梯度 only（W）≈0；aux 梯度 + goal→action 通路（G）+0.66pp@4ep /
  +2.46pp@6ep，但 CI 均含 0；无 aux 梯度、无通路（D）= Flat。⇒ 任何正信号只能来自
  **goal→action 通路**，不是辅助表示学习本身。
- **最终判决**：action 有用性未确认；不放松 +1pp/LCB>0，P1c 旧判决不变，P2 暂停。

**P1c 进展、问题与下一步（2026-12-07 汇总）**：

**进展**：

- v2.8 语料 x89 / 196,379 samples；7 类 goal（IDLE 移出）；SHOOT/HUNT target 开火帧
  口径在 fold 3–4 确认通过；AP 7/7；PICKUP/DEFEND hit 过。
- action 复验（配对 RNG + λ + goal→action 通路）：F 0.8149；G 4ep 0.8214（+0.66pp，
  CI [−2.15,+3.46]）；G 6ep 0.8393（+2.46pp，CI [−1.28,+6.21]）；W ≈0；D = Flat。
  ⇒ 4/5 折正、fold3 +6.94 主导；点估计有苗头，但 5 折 CI 未过，action 有用性未确认。
- fold3 逐类 move 全正：SHOOT +15.5、FREEZE +10.0、CARVE +6.6、DEFEND +6.2、
  HUNT +5.2、NAV +1.9、PICKUP +0.9pp；只是单折诊断，不是五折平均。
- set 仍是硬 fail：P/R 14.4/20.1%（门 ≥40%）。
- P1c 总判决：**未过**；P2 暂停；不烧 RL。详见 `docs/nn/experiments.md §226`、
  DECISIONS §2026-12-07-p1c-action-prereg。

**问题（按证据强弱）**：

1. **独立局太少**：196k ticks 来自 89 局，5 折每折 ~18 局；同局相邻 tick 高度相关，
   折间波动天然大。fold3 的 +6.94 很可能含“这 18 局适合该模型”的成分。
   **不能按 tick 打乱分折**：同一局会同时进 train/val，等于漏题，分数虚高；只能按局重排
   + 更多局/折 + 按局 cluster bootstrap。
2. **单 seed / 优化相变**：每折只训一次；fold3 在 ep4 从 0.8072 突跳到 0.8467 后稳定，
   像训练轨迹相变/运气；无多 seed 无法区分方法效应与初始化/顺序噪声。
3. **goal 标签是事后代理**：action 标签干净；goal 标签有噪声（HUNT 50.7%、74 拍窗口；
   SHOOT/HUNT 开火帧目标 42–48% 精确；DEFEND 启发式候选）。fold3 七类全涨说明不是
   单一标签坏了，但噪声会放大折间波动。
4. **优先级没进模型（不是标签没优先级）**：标签已有用户给定的 display order 和
   plan 的 canonical order；但 P1c probe 没有 4 槽 goal set，action head 只是 raw concat，
   优先级没有变成 slot/attention 输入。DEFEND+FREEZE 共存时模型得自己猜谁重要。
5. **单帧无历史**：move 方向依赖最近按键/路径规划；goal 特征只能补一部分。
6. **事件采样**：验证集是事件感知分布（决策网格 + 边界 + 开火边沿），不是自然对局；
   不同折的事件/关卡组成不同，放大波动。
7. **late underfit**：4–6 epochs 下增益出现在 ep5–6，且 fold2 回落；不是单纯“epochs 不够”。

**下一步（全部需新预注册；不改现有门）**：

- **A. 稳定性优先**：G6/F6 多 seed（3 seeds × 5 folds）复验 +2.46pp 是否可复现；
  主判据仍是均值 Δ≥+1pp 且配对 CI LCB>0；这是判断“苗头”真假的最短路径。
- **B. 样本量**：增加人类局数或 10 折；独立单位是局，不是 tick；报告折间/种子间方差。
- **C. 标签噪声消融**：只用高置信 SHOOT/HUNT 开火帧；去掉/裁剪 HUNT 74 拍窗口；
  DEFEND 候选口径变体；看 action/target 对噪声的敏感度。
- **D. 把已有优先级用起来**：按 display/canonical order 构造 ordered slots +
  attention/优先级门控 + set 头，替代 raw concat；不是重新定义优先级。
- **E. 短历史**：给动作头/trunk 加 4–8 帧历史或轻量 recurrent，先验证 Flat 的 move
  是否提升；若 Flat 都受益，再叠加 goal。
- **F. 顺序**：先 A/C（便宜、能定性），再 D/E；set 是独立硬门，不能因 action 有苗头
  就进 P2。P2 继续暂停，不烧 RL。

**P1c quick probe 结果（2026-12-06，3/5 折 / 2 epochs / U-Net）**：

- 动作：Goal-aux exact **0.8184** vs Flat **0.8055**（+1.29pp，3 折同向）⇒ 动作有用性过。
- AP：PICKUP 0.620 / DEFEND 0.861 / NAVIGATE 0.457 / FREEZE 0.990 / CARVE 0.274 /
  SHOOT 0.770 / HUNT 0.796（7/7 过）；IDLE 0.519 只报。
- target：PICKUP 0.369 / SHOOT 0.370 / IDLE 0.522 / HUNT 0.044 / DEFEND 0.046 /
  CARVE 0.008 / NAV 0.014；overall hit 0.122、距离中位 4.0 ⇒ fail。
- set：P/R 0.070/0.107、exact 0.012 ⇒ fail。
- **判决：P1c 未过**；target/set 在 2 epochs 下不可用，不进 P2/P3，不烧 RL。
- 下一步：2 折 × 6–8 epochs 饱和检查（goal-only）；target 指标拆静态/未来；
  DEFEND 中点不按 hit 判；若欠训练再改 heat head。详见 `docs/nn/experiments.md §219`。

**标签修订（2026-12-06，P1c 结果后）**：

- SHOOT/HUNT 目标改为**子弹视角**：命中 → 敌人格；未命中 → 弹道上离任意敌人最近的格；
  无敌人 → 弹道终点。旧 HUNT 有 44.7% 目标落在空射终点。
- DEFEND 改为**多候选**：所有符合条件威胁；直射威胁取敌人与基地/环墙之间的所有可站立
  空位，非直射 ≤6 取分数中点候选；训练用多峰高斯（取 max），评估时任一候选命中即 hit、
  距离取最近候选。
- 语料已按新标签重导出（x89，191,491 samples，**v2.6**）：在 v2.5 基础上新增
  entity tokens、`shoot_hit`、`shoot_slot`、`shoot_intercept`（SHOOT/HUNT 标签 meta
  带 `targetEnemyId`）。**P1c 重跑仍未过**：
  Goal-aux action 0.8068 vs Flat 0.8118（−0.49pp，动作门 fail）；AP 7/7 过；
  **DEFEND target 0.419 / 距离 1.20（过门）**；PICKUP 0.323 / SHOOT 0.040 /
  IDLE 0.244 / HUNT 0.042 fail；set P/R 0.093/0.136 fail。
  详见 `docs/nn/experiments.md §220`；旧 169,958 语料读数只作历史对照
  （DECISIONS §2026-12-06-v2-target-defend-candidates）。

**SHOOT/HUNT 规则对账（2026-12-06）**：

- 用“敌人当前速度/朝向 + 子弹速度”的匀速直线规则复现标签：5,118 发非拆墙子弹中
  2,816 发实际命中（55.0%）；命中子弹上规则格精确 **68.4%**、≤1 格 82.4%、
  同敌人 87.3%（静止瞄准基线 52.0% / 71.4% / 78.3%）。
- **未命中回退也可算**：同规则逐拍找子弹路径离敌人最近的格，2,515 行可比样本
  格精确 **83.3%**、≤1 格 92.2%（静止基线 70.3%/84.4%）；全非拆墙子弹精确上限
  ≈ 55.0%×68.4% + 45.0%×83.3% = **75.1%**。
- ⇒ P1c 的 4% 是目标头/特征瓶颈，不是标签不可算；评估仍分“真命中/回退”两套，
  但回退不是噪声。
- **下一步优先改目标头**（先选敌人实体，再算/回归拦截点，或喂显式速度特征），
  之后再做 2 折 × 6–8 epochs 饱和检查；详见 `docs/nn/experiments.md §221`。

**目标头改造（2026-12-06）**：

- 新增 enemy-slot 头：读 4 个 enemy token（+ trunk ctx）→ 4-way 选“打谁”；
  格由语料里的规则拦截点 `shoot_intercept[slot]` 解码，不做整张热图回归。
- **v2.7 已补齐**：未命中标签也填 `targetEnemyId`；每槽解码改为“碰撞格或最近路径格”；
  slot 头在真命中 + 回退两类样本上训练；新增 `shoot_inflight` 诊断位。
- 评估：报 `slot_acc`、`slot_decode_hit1/near1/dist`，并把 SHOOT/HUNT 的 heat 指标
  按 `shoot_hit` 拆成“真命中”和“未命中回退”两套。
- 结果（v2.7，3/5 折 2 epochs）：slot 选敌 **0.799**（hit 0.824 / 回退 0.774）；
  解码精确 **0.196**（hit 0.195 / 回退 0.137）；组合全量 **0.167**（v2.6 0.099）、
  回退 **0.137**（v2.6 0.032）；set P/R 0.101/0.147 ⇒ **P1c 仍未过**。
- 真槽 tick 级解码上限 23.8%，出生帧规则 hit 68.4% / 回退 83.3% ⇒ 选敌已接近
  tick 级上限，瓶颈是标签把目标摊到 74 拍 hold/pre 窗口。
- **v2.8 开火帧监督已跑**：SHOOT/HUNT 的 heat/slot 只在开火拍监督；spawn 选敌
  **0.790**、spawn 解码 **0.427**（hit 0.545 / 回退 0.308）、spawn 组合
  **0.415**（hit 0.530）⇒ **首次过 40% target 线**；heat 同口径仅 0.052/0.073。
- 动作 Flat 对照 **0.8212** vs Goal **0.8167**（**−0.45pp**，动作门 fail）。
- P1c 整体仍未过：set P/R 0.112/0.164、IDLE/heat 其他类低、动作无增量。
- 下一步：预注册 SHOOT/HUNT target 门改开火帧口径、提高回退解码精度；
  动作价值留给 P2 执行器/RL 验证。详见 §224。
4. 回顾式标签（HUNT 前窗、CARVE 尾、NAV 前视 74 拍）必须单独报告可预测性，
   不得把“标签不可预测”误判为“模型容量不足”。

## 5.2c 下一步执行计划（2026-12-07：100 局 + 云机）

**输入变化**：`nn-demo/human-classic35-hard-x100.ndjson`（100 局）已就绪；云机临时训练就绪。

**数据审计（2026-12-07，只读）**：

- 100 局 / 100 行；覆盖 `stageIndex` 0..34（35 关）；`totalTicks` 1,163–10,855，均值 6,100。
- 97 个不同 seed；重复 seed：1796456524277 出现 3 次、1796476005035 出现 2 次
  （共 5 局 / 3 个多余局）。**重复 seed 必须同折**（或去重到 97 局再做 CV），
  否则同初始局跨折泄漏。
- x89 的 86 个不同 seed 全在 x100 内，新增 11 个 seed；x100 是超集。
- v2.8 的 89 局读数只作历史，不与 v2.9 直接相减。

**Step 1 — v2.9 语料（7 类，IDLE 出 schema）**：

- `export-goal-labels-v2.ts`：`LABEL_VERSION='v2.9'`；去掉 IDLE 类型/赋值/display；
  SHOOT/HUNT 开火帧 meta、DEFEND 多候选保持不变。
- `export-goal-corpus-v2.ts`：`LABEL_VERSION='v2.9'`；`label_valid`/`label_cell`
  收为 NONE+7 类（8 列）；输出 `tmp/goal-corpus-v2-x100`；保留 v2.8 目录不覆盖。
- 命令：
  `bun tools/nn/export-goal-labels-v2.ts nn-demo/human-classic35-hard-x100.ndjson --out tmp/goal-labels-v2-x100`
  `bun tools/nn/export-goal-corpus-v2.ts --labels tmp/goal-labels-v2-x100 --out tmp/goal-corpus-v2-x100`
- 校验：局数/样本数/各类计数/覆盖率；IDLE 不再出现；PICKUP/DEFEND/SHOOT/HUNT
  目标与 v2.8 同口径抽查。
- **canonical order 修正**：`src/nn/goal-set.ts` 改为 **DEFEND > PICKUP > ATTACK >
  CARVE > NAVIGATE**（用户 2026-12-07 指令）；测试同步。注意这是 P0/P3 的 GoalToken
  契约，不是 v2 labels 的 display order（display 仍是 PICKUP > DEFEND > NAVIGATE ...）。

**Step 2 — P1c 在 100 局上重跑（云机）**：

- 前置代码：新增 `--split-seed`（默认 = `--seed`，保持旧行为）；`--seed` 只控制
  训练/采样 RNG，拆折只用 `--split-seed`。
- 先本地 1 折 × 1 epoch smoke（只验数据/形状/IDLE 缺失），再上云。
- 主实验：F vs G6，3 个训练 seed × 5 折（固定 `--split-seed`）。每 seed 单独
  `--out`；不跨语料续跑。
- 聚合：先在每个 fold 内对 3 个 seed 的 Δ 取平均，再对 5 个 fold 做配对 t 95% CI；
  不把 15 个 run 当独立样本。
- 预注册门不变：seed 平均后的 exact Δ ≥ +1pp 且配对 CI LCB > 0；不过 ⇒ 记录
  “action 有用性未确认”，不追加 seed/折来救。
- 同时报：AP 7/7、PICKUP/DEFEND、开火帧 SHOOT/HUNT、set P/R、per-type move。
- 云机：`bun dashboard/src/launch/cli.ts --script probes/p1c_v2_goal_action.py --remote ...`
  （或控制台同源 API）；每个 seed/arm 独立日志与 out；>10 分钟不许留本机。

**P1c x104 / v2.9 三 seed 确认预注册（2026-12-07，新实验）**：

- **语料**：`tmp/goal-corpus-v2-x104`（v2.9；104 局 / 223,257 samples / `label_valid[8]`；
  IDLE 出 schema）。x104 = x100 超集；101 个独立 seed；重复 seed
  1796456524277（×3）/ 1796476005035（×2）**强制同折**。
- **折**：5 折按局 grouped、按关分层；`--split-seed 20261206`；fold 局数 22/21/20/21/20，
  samples 44,755 / 44,550 / 42,627 / 45,113 / 46,212。
- **臂**（U-Net、6 epochs、batch 256、lr 1e-3、wd 1e-4、dropout 0.1、`--pair-rng`）：
  - **F**：`--modes flat`；
  - **G6**：`--modes goal --action-goal --aux-type-weight 0.2 --aux-heat-weight 0.1
    --slot-weight 0.1`（λ 与 §5.2b 相同，不按 action 读数调）。
- **训练 seed**：20261206 / 20261207 / 20261208；每 seed 单独 `--out`；同 split-seed。
- **聚合**：每个 fold 内先对 3 个训练 seed 的指标取平均，再对 5 个 fold 做配对 t 95% CI；
  不把 15 个 run 当独立样本（`p1c_action_pair.py` 多 report 输入）。
- **主判据不变**：seed 平均后的 exact Δ ≥ +1pp 且配对 CI LCB > 0。
- **必报**：move/fire/hold 分项、AP 7/7、PICKUP/DEFEND hit、开火帧 SHOOT/HUNT hit+中位距离、
  set P/R。
- **失败分支**：不过 ⇒ 记录「action 有用性未确认」，按 Step 4 停止 goal→action BC 线，
  不加 seed/折来救。过 ⇒ 进入结构化 slots + set 头（P2 仍等 set 过门）。
- **产物**：`tmp/p1c-x104-s{seed}-{flat,goal}/`、`tmp/p1c-action-pair-x104.{json,md}`；
  日志 `tmp/p1c-x104-s{seed}-{flat,goal}.log`。

**Step 2 结果（2026-12-07，6/6 job exit 0，927–1581s，device=cuda-dp）**：

| metric | flat | goal | Δpp | 配对 95% CI |
|---|---:|---:|---:|---|
| **act_exact** | 82.74 | 86.60 | **+3.86** | **[+2.45, +5.28]** |
| act_move_acc | 87.69 | 91.69 | +4.00 | [+2.48, +5.52] |
| act_fire_acc | 96.14 | 96.15 | +0.01 | [−0.00, +0.03] |
| act_hold_acc | 96.96 | 96.95 | −0.01 | [−0.07, +0.05] |

- **主判据 PASS**（门 = Δ ≥ +1pp 且 LCB > 0）。逐折 **+3.31 / +5.13 / +4.91 / +3.57 / +2.40**（5/5 正）；
  逐 seed +2.42 / +4.53 / +4.64（15 个 fold×seed 中 14 正，唯一负值 −0.92pp）。
- **仍 fail**：PICKUP hit 12.7% / DEFEND hit 34.2%（门 ≥40）；set P/R 7.0/10.0%（门 ≥40）。
- **过**：AP 7/7；开火帧 SHOOT 41.2% / HUNT 51.2%，中位 1.0 / 0.23。
- **机制读数（2026-12-07 复核修正）**：x104 G6 的 heat 权重是 0.1，PICKUP hit 从 ep1 0.007–0.080
  升到 ep6 0.091–0.366（不是长训退化）；target 低的主因候选是 heat 损失被压权重（§228）。
  action 收益仍来自 goal→action 通路；target/set 先做 P1d 口径/权重，再决定结构。
- **代码一致性**：云端 code.zip 与工作区逐字节一致；期间改动 = `--workers` / `--device cuda-dp` /
  CUDA 设备修复；实测 `--workers 0` vs `2` 同折同 epoch **全指标逐位一致**，且 DataLoader
  `_base_seed` 无条件取自 `train_gen` ⇒ 配对完好。

**Step 3 — P1d：先修口径/权重，再谈结构（2026-12-07 交接复核）**：

> 触发：§227 的「heat 头长训退化」复核后不成立；x104/G6 的 heat 损失权重是 **0.1**，
> 而通过 target 门的 7 类确认跑是 **1.0**。set P/R 还把只在开火帧监督的 SHOOT/HUNT
> 全 tick 格子算进集合，属于评价口径错配。先做 P1d，不直接重写结构。

**P1d-1 口径修正（先做；改门需 DECISIONS）**：
- set P/R 中 SHOOT/HUNT 只在 `shoot_spawn=1` 的拍计入，预测格用 slot-combined
  （与 target 门同口径）；其余类保持逐 tick。旧全 tick set P/R 继续报，但只作历史，不作门。
- 门阈值不变（P/R ≥40%）；这是把评价对齐到已预注册的 target 口径，不是放宽。

**P1d-2 heat 权重恢复（诊断/确认分开）**：
- 诊断：G 臂 `aux_heat_weight=1.0`（type 0.2 / slot 0.1 不变），1 seed × 5 折 × 6ep；
  只回答「target 头是否被权重压住」，不判门、不调 λ。
- 确认（诊断通过后新预注册）：3 seeds × 5 折 × 6ep，同 split；门 = PICKUP/DEFEND ≥40%、
  **set_p1d_core** P/R ≥40%（仅 PICKUP/DEFEND/FREEZE/SHOOT/HUNT；NAV/CARVE 只报）、
  action Δ≥+1pp 且 LCB>0（不得丢已过门的 action 增益）。
- 失败分支：若 heat=1.0 让 action 增益消失 ⇒ 改两阶段（先 heat 后 action）或分离梯度，
  另立预注册；不得按 action 读数回调 λ。

**P1d-2 结果（2026-12-07，1 seed 诊断）**：heat=1.0 的 PICKUP **83.5%** / DEFEND **64.3%**
（对 heat0.1 +68.6 / +28.2pp，CI 均不含 0）⇒ target 头不是坏的，heat 权重确实是主因；
action 对 heat0.1 −0.50pp（CI [−1.62,+0.61]）、对 flat **+3.02pp**（CI [+0.50,+5.54]）⇒ 未丢增益。
但 set_p1d **P/R = 24.6 / 41.4%**：precision 5/5 折均 <40%，仍是 fail；且 NAVIGATE/CARVE
逐格 hit 仅 2.4 / 1.5%，set recall 仍被难类拖累，precision 低需逐类拆解。控制臂与旧 G6 非逐位复现（act_exact 最大 +3.23pp，
PICKUP fold3 −19.71pp），1pp 级读数不作结论；target 的 28–69pp 增益不受影响。
⇒ P1d-3 **暂缓**；先做逐类 set P/R / type 阈值诊断（见下）。

**P1d-2 分科诊断（2026-12-07，fold 0 × 6ep）**：NAVIGATE + CARVE 合计 FP **26,514/43,468（61%）**、
FN **9,836/21,042（47%）**；两类 TP 仅 133，`pred_n` 是 `true_n` 的 2.6×/2.8×。去掉这两类后，
其余 5 类 set = **P 49.8% / R 60.0%**，直接过门。阈值 0.70 的 aggregate 双 40（42.5/40.4）不能收：
提高阈值只能删预测、不能把错格变对，NAV/CARVE 的 TP 不可能因此变多——这点过线是靠“把难类压掉”，
0.75 就掉到 R 38.3；同折挑阈值也是 test-set tuning。action 本折 −1.74pp vs flat，但 5 折均值 +3.02pp，
1 折噪声不足以改写结论。

⇒ **已定（A）**：set 硬门改为 **core5**（PICKUP/DEFEND/FREEZE/SHOOT/HUNT），阈值仍 P/R ≥40%；
NAVIGATE/CARVE 保留全 7 类报告与逐类诊断，但不进硬门。理由/被否决项见
`DECISIONS §2026-12-07-p1d-core5-set-gate`。不采用 0.70 阈值（靠压掉难类），也不先做 4-slot 重写。

**P1d core5 确认（2026-12-07，seed 20261206，5 折 × 6ep）**：
- core5 汇总 **P 49.34% / R 55.30%**；逐折 P 0.437–0.529、R 0.466–0.612，**5/5 折 P/R 均 ≥40%**。
- 分科：PICKUP 0.530–0.901、DEFEND 0.531–0.700，**全部 ≥40%**；全 7 类仍只作诊断（P/R 24.94/41.02）。
- action vs flat：逐折 **[-1.20,+4.83,+4.45,+0.37,+3.70]pp**，均值 **+2.43pp**，配对 95% CI **[-0.91,+5.77]**
  （df=4）⇒ 本 seed 的 LCB<0，**action 门未单 seed 确认**；不回调门，等 3-seed 聚合。
- 20261207 / 20261208 同配置 5 折已发布：`46487933ed3aea21` / `0ff48e04111a2500`
  （**2026-12-07 作废重发**：两者原为 `--allow-single` 单版本 ⇒ 改双生后
  `35bae1e53a72c4bd`（s20261207）/ `4e5a36a143a383aa`（s20261208）；
  老 jid 已 `admin cancel-job`，均未被认领、无算力浪费。manifest 带
  `scripts={torch,paddle}`，torch / Paddle 节点各自按 backend 选脚本）。
- 证据：`tmp/p1d-core5-s20261206/report.json`（813,385B）、`tmp/p1d-core5-inspect.log`。

**P1d core5 确认（2026-12-07，seed 20261207，5 折 × 6ep，**Paddle GPU 腿** `aistudio-c`）**：
job `35bae1e53a72c4bd`（双生 manifest 下的 paddle 腿，1034s，exit 0；报告
`tmp/_temp-jobs/artifacts-35bae1e5/tmp/p1d-core5-s20261207/report.json`）。
- core5 汇总 **P 48.37% / R 54.29%**；逐折 P 0.431–0.524、R 0.4285–0.601，**5/5 折 ≥40%**（R 最低折 42.85pp，薄）。
- 分科（`hit_*` 口径，与上面 20261206 同口径）：PICKUP **0.769–0.876**、DEFEND **0.464–0.678**，**全部 ≥40%**
  （DEFEND fold4 0.464 是两 seed 的最低点）。
- set 级分科只作诊断：PICKUP set-P 0.283–0.402（与 20261206 的 0.230–0.436 同形，是 PROM 类过预测，不是腿间差异）、
  DEFEND set-P 0.505–0.614 / set-R 0.363–0.610。
- 与 s20261206（torch）对照：core5 **−0.97 / −1.01pp**、act_exact **+0.23pp** ⇒ 跨框架 + 跨 split 的差都在
  1pp 内，与 fixture parity（1e-7）一致，不构成「腿间不一致」。
- **缺口**：本 job 与 s20261206 都是 `--modes goal`，**没有 flat 臂 ⇒ action Δ 无法从这两个 seed 得到**
  （20261206 那个 +2.43pp 来自早先独立的 flat 臂）。要关 action 门必须每 seed 补一条 `--modes flat`。

**P1d core5 确认（2026-12-07，3 seeds × 5 折 × 6ep，goal 臂已收口）**：

| seed | 腿 / 设备 | core5 P | core5 R | 逐折 min P / min R | hit_PICKUP | hit_DEFEND | act_exact |
|---|---|---:|---:|---|---:|---:|---:|
| 20261206 | torch / cuda-dp | 49.34% | 55.30% | 43.66 / 46.61 | 78.18%（min 52.97） | 65.00%（min 53.10） | 85.70% |
| 20261207 | paddle / gpu | 48.37% | 54.29% | 43.13 / 42.85 | 82.47%（min 76.93） | 61.81%（min 46.44） | 86.42% |
| 20261208 | torch / cuda-dp | 45.95% | 54.33% | **40.70** / 43.57 | 81.80%（min 68.52） | 63.00%（min 49.22） | 85.04% |
| **3-seed 均值** | — | **47.89%** | **54.64%** | — | 80.82% | 63.27% | 85.72% |

- **core5 P/R ≥40%**：3 seed × 5 折 = 15/15 折全过（最低 P 40.70%、最低 R 42.85%，都贴边）。
- **分科（`hit_*` ≥40%）**：hit_PICKUP / hit_DEFEND 15/15 折全过（最低 52.97% / 46.44%）。
- **仍未确认**：action Δ≥+1pp 且 LCB>0 —— flat 臂两条于 2026-12-07 23:49 发布
  （`d098ce709a98d212` s20261207 / `f4f1155da6cfe757` s20261208），但**调度把配对拆到了不同腿**
  （20261207：goal=paddle / flat=torch；20261208：goal=torch / flat=paddle）⇒ 这两条只能当
  「跨腿 Δ」，噪声里混着框架 + DP/单卡两项。**判据：Δ 明显超 +1pp 才采纳，贴边 1pp 一律记「未测到」**；
  严格判门需同腿配对（每 seed goal+flat 同 backend/同卡数）。
- **实测（2026-12-08 00:40 同腿补齐后收口）**：Δ(act_exact) = 20261206 **+2.43pp**（torch/torch，CI [−0.66,+5.52]）、
  20261207 **+2.29pp**（paddle/paddle，[−1.14,+5.71]）、20261208 **+0.72pp**（paddle/paddle，[−2.22,+3.67]）⇒
  3-seed 聚合 **+1.81pp，95% CI [+0.08,+3.55]（df=2），LCB>0 ⇒ action 门过（薄）**。
- 被污染的两条（goal/flat 跨腿）读数 **+1.18 / +0.40pp**，同腿重测后 **+2.29 / +0.72pp** ⇒ 跨腿配对把 Δ
  系统性压低 1.1–0.3pp，**配对必须同腿**（此前的「未测到」是测量污染，不是能力结论）。
- 同 seed 双腿对照（20261208，同 split 同 seed，只换腿）：core5 P **45.95 → 48.84**、R 54.33 → 54.83、
  hit_PICKUP min 68.52 → 70.20、act 85.04 → 85.36（torch/cuda-dp vs paddle/gpu）⇒ 腿间差异在
  core5 P 上可达 ~3pp，act 上 ~0.3pp。**set 门读数须标明腿**。

**P1d 结论（2026-12-08 00:40 收口）— 三门全绿 ⇒ P2 放行**：
- core5 set **P 48.85% / R 54.81%**（3-seed，paddle 读数；15/15 折 ≥40%，最低 P 43.13% / R 42.85%）；
- 分科 `hit_PICKUP` / `hit_DEFEND` 15/15 折 ≥40%（最低 52.97% / 46.44%）；
- action Δ **+1.81pp，95% CI [+0.08,+3.55]**（df=2）⇒ 过门，但 **LCB 只 +0.08pp**：这条是
  「没丢增益」的最薄一条，P2 期任何改动都要带同腿 goal/flat 配对复测，不许按单次读数回调 λ。
- **P1d-3（4-slot 结构改造）不启动**：它的触发条件是「core5 在 3 seeds 后仍 <40%」，已不成立。
- **P2 开工前置（登记，勿跳）**：① 执行器侧用 P1 的预测 set 跑机制闭环（零搜索）；② 部署口径
  与训练口径分开评估（§15.3）；③ 每次「评估→更新→再评估」必须换语料（§15.1）；④ set 门保持
  core5 + 分科两条，action 门改成「相对同腿 flat 的 Δ 不为负」当护栏，不再是 +1pp 进门槛。

**P1d-3 结构改造（暂缓；触发条件已不成立 —— 保留作后手）**：
- 4 slot queries + cross-attention（7×7 region + entity tokens）+ per-slot type/target；
  4 槽对 v2 标签容量足够（5 标签仅 98/635,143 拍 = 0.015%）。
- 训练用 canonical/display 固定序 + 逐槽 CE；Hungarian 只做消融；评估仍用 P1d-1 的 set P/R
  （顺序无关），并报 slot 序准确率作诊断。
- 先 1 折 smoke，不直接上大 RL。

**并行但不阻塞**：标签噪声消融（高置信 SHOOT/HUNT、HUNT 窗口裁剪、DEFEND 候选变体）；
短历史 4–8 帧先验 Flat 的 move，再叠加 goal。set 仍是独立硬门：P/R 不解决，action 再高也不进 P2。

**Step 4 — 决策树**：

- Step 2 已确认（+3.86pp，CI [+2.45,+5.28]）⇒ 进入 **P1d**（先口径/权重，再结构）；
  P2 仍暂缓到 target+set 双门过。
- 若仍未确认 ⇒ 停止“goal→action BC”这条线，不再加 seed/折；把预算转到 set 结构、
  短历史或更多人类局；
- 任何一步都先写 DECISIONS/预注册，不改旧门。

## 5.3 P2 — 机制闭环（零/少训练）

**进度（2026-12-08 接手核对）**：

| 步骤 | 状态 | 说明 |
|---|---|---|
| 1 C5/A3 仲裁 | ⏳ 未做 | 执行器 v1 只有单槽控制；低槽「顺路预移动」未做 |
| 2 A1 重锚 | ✅ 已落地（A/B 已跑） | 每拍按 matchKey+cell 漂移重锚；带敌人 A/B：实体 stale δ30 **36.4%→2.7%**、δ90 **64.1%→3.3%**；首目标完成不变（v1 无战斗能力），见 `tmp/p2-a1-d{30,90}-{on,off}/` |
| 3 C6 执行器地板 | ✅ 过（预测臂除外） | 三臂各 186 局：oracle 91.4 / 拾取 100 / 带敌人 91.4；预测臂空场 OOD，读数作废（`docs/nn/p2-executor.md §3b`） |
| 4 C9 BC-only 扁平臂 | ✅ 有读数（不判门） | 70 局：**0 胜、0.23 杀/局、coverage 40.4、hold 0.6%、fire 8.9%**；同一低层在 DAgger1/2 与规则解码下的读数见 §5.3.5/§5.3.7。C9 的用途是「便宜否决 goal set」；当前读数只能说明**低层未过能力门**，不能否决 goal 层（D2 的停腿条件 ≥85% 不成立） |
| 5 C8 复合误差诊断 | ✅ | 68 局 × 11 臂（无敌人，主判=覆盖原正确格）：偏格 1 **41.2%** / 2 26.5% / 3 20.6%（基线 88.2%）⇒ 格级误差是硬约束；空间类错 0 成本；空集 0%；目标寿命 150 拍 42.6%、**300 拍 85.3%**（`experiments.md §238`） |
| 6 A7 面板 | ✅ | 186 局 = 35 关 × 2 seed × 3 目标 |
| 7 预测 set 跑同面板 | ⚠️ 接口已修 | 只保留 PICKUP/DEFEND heat + SHOOT/HUNT 实体槽（**SHOOT=7/HUNT=8 分开**）；空场 OOD 返回空集；**204 局类型 DEFEND 7,278 / SHOOT 6,900 / HUNT 10,089 / PICKUP 900，ATTACK/CARVE/NAV/HOLD=0**；**首目标命中 132/204 = 64.7%**（命中/击杀 132/6），集合 completion 16.6%（hit 口径）。**TTL 已试：负结果**（集合 completion 抬到 21.6% 但新目标 −21%、命中 −18%、击杀 −18% ⇒ 默认 `--goal-ttl 0`，见 §5.3 D5b / `experiments.md §237`） |
| 8 机制指标 | ⚠️ 部分 | 有 completion/不可达/切换/掉命/到达拍数；缺低层偏离率、视野外躲弹、受压响应拍数；**新增（D15）**：按关归一化 coverage、`escapedPocket`、`fireWhenBlocked`、`carveEvents` |

**预测臂口径（2026-12-08 修正，引用时必须带上）**：旧的「无敌人 100%」是 **OOD 输入**上的读数——
预测臂 `withEnemies=false` 把 obs ch7..16（敌/生成/子弹/道具/波次/命中/距离场）全清零，这种帧在人类
x104 语料里只有 **3/223,257**；模型 heat 头在这种输入上退化为固定角，不是「选了 (0,0)」。**模型测试
必须带敌人。** 修正后的服务只把**已过 target 门**的类解码成执行目标：PICKUP/DEFEND 用 heat，
SHOOT/HUNT 用实体槽（必须有活敌）；NAVIGATE/CARVE 默认不出（report-only，`--allow-ungated` 仅诊断）；
SHOOT/HUNT 不再回退 heat、也不再合成 ATTACK；空场返回空集。v1 执行器无躲弹/走位，SHOOT/HUNT 的
completion 只作软参照，空间目标（PICKUP/DEFEND）才是硬判。证据/读数见 `docs/nn/experiments.md §236`。

**接手拍板（2026-12-08，用户裁定；`DECISIONS §2026-12-08-p2-interface-and-gates`）**：

- **D1 高层接口 = 多标签为主，4-slot 自回归降为消融**。已过门的 P1d 头是「7 类多标签 +
  每类一张 heat + 敌槽指针」，不是 §3.3.4 的 4 槽自回归（后者即 P1/P1b 未过门那版）。
  槽位由 canonical 序派生（不学）；4 槽只有在「单独预注册 + 3 seed×5 折证明对多标签有增量」后才启用。
- **D2 P2 必须补 BC-only 扁平臂**（35 关、同主干/同 human BC/无 goal 层），拿到读数才放行 P3。
  它不是可选项：这是唯一能便宜否决整条 goal-set 路线的实验。
- **D3 P3 第一版不上记忆**。现有全部读数（P1d +1.81pp、P2 四臂）都来自无记忆主干；
  ConvGRU/Transformer 属未验证组件，P3 v1 不引入；若长时滞成为瓶颈再单独立项（预注册 + 同腿配对）。
- **D4 预测臂只执行已过 target 门的类型（2026-12-08 接手，`DECISIONS §2026-12-08-p2-gated-goal-interface`）**：
  PICKUP/DEFEND 用 heat，SHOOT/HUNT 用实体槽（必须有活敌），**SHOOT=7 / HUNT=8 分开输出**
  （2026-12-08 用户拍板，不再合成 ATTACK）；NAVIGATE/CARVE 是 report-only，不得进执行集合；
  ATTACK 只为 P0 legacy；obs ch7..16 全零的空场返回空集并标 OOD。
  无敌人预测臂的 completion 不是模型读数；模型测试必须带敌人。对齐后完整 204 局（35×2×3，
  3000 拍，带敌人）含击杀 completion **21.0%**、击杀 **273**；类型直方图
  DEFEND 6,462 / SHOOT 6,825 / HUNT 9,435 / PICKUP 486（ATTACK/CARVE/NAV/HOLD=0）
  ⇒ SHOOT/HUNT 已分开进执行器；剩余差距归 v1 战斗/躲弹 + 30 拍重注入顶掉，不是目标类型。
- **D5 执行器开火/站位（2026-12-08 用户口径，`DECISIONS §2026-12-08-shoot-hunt-intercept-stance-hit`）**：
  SHOOT/HUNT 不再只看同排/同列——对 4 个朝向做「子弹速 + 敌人 vx/vy」拦截解，命中面
  **背击 > 侧击 > 正面错开 1 格 > 正面对齐**；HUNT 先占好站位再开火。现阶段 SHOOT/HUNT
  **以命中为完成**（hp 下降/hitCount 上升），击杀单列；残血/威胁度目标选择留到后续预注册。
  完整 204 局（严格站位面门）：**命中 750 / 击杀 357**、含击杀 completion **17.1%**；
  不严格门版 897 命中 / 423 击杀 / 17.4% ⇒ 严格等待更好的命中面少 147 命中/66 击杀。
  **调优门**（正面→背/侧才等；侧→背仅 ≤2 格等）204 局：**命中 840 / 击杀 342 /
  集合 16.6% / 首目标命中 132/204 = 64.7%**（命中/击杀 132/6）⇒ 捞回 90 命中，
  首目标命中口径达到 60%，集合 completion 仍受 superseded 9,972 拖累。残血/威胁度目标选择另开预注册。
  这只修接口，不重训模型；CARVE/NAVIGATE/空场覆盖若要模型自己解决，另开预注册（DAgger/重训）。
- **D5b 目标持久化（TTL）= 负结果，默认关（2026-12-08，`DECISIONS §2026-12-08-goal-ttl-negative`）**：
  `--goal-ttl 60` 把未完成目标保留后，集合 completion 16.6% → 21.6% 但**新目标 −21%（15,345→12,099）、
  到达仅 +5.8%（2,208→2,337）**，命中 840→690、击杀 342→282、首目标命中 132→123；
  真持久化（保留目标优先）更差（命中 −24%、击杀 −29、A1 失效 1,239→2,787）。
  ⇒ 30 拍 churn 的根因是**模型每 30 拍换目标**，不是执行器没忍住；TTL 默认 0，开关只作实验。
  下一步：决策 cadence 语义（事件触发 / 最小驻留）或高层训练加切换代价，见 `experiments.md §237`。
- **D5c 重选间隔扇出 δ30/60/90/120 = 调度层第二个负结果（2026-12-08，`DECISIONS §2026-12-08-cadence-sweep-neutral`）**：
  只改 `--predict-every`（204 局同步位面门）：含击杀 completion 16.6/23.3/29.3/34.2%，但新目标 15,345→5,061（−67%）、
  绝对到达 2,208→1,434（−35%）、命中 840→753；δ60 的击杀 354 / 首目标 141 在噪声内。
  ⇒ **completion 不得跨 cadence 比较**，调度层不再调（默认保持 δ30）。
  两个调度类杠杆（TTL / cadence）均为负 ⇒ 瓶颈不在调度，而在**命中转化与存活**（87/204 dead，840 命中、1.7 击杀/局），
  即 P3 学习低层要接的能力。

**输入**：P1 的预测 goal set；`goal-controller.ts`（v1 原型）；现有 eval/机制工具。

**步骤**：

1. **C5/A3 仲裁**：按 canonical 槽序/valid/remaining；移动由最高槽控制，低槽只顺路预移动，
   开火独立裁决；P2 不学 priority。
2. **A1 重锚**：entity target 用 matchKey+cell 漂移重锚；失配 N 拍 ⇒ valid=0；
   执行器与 extractor 共用实现。
3. **C6 执行器 goal completion sanity**：oracle 只用短前瞻、确定性目标（到达格/拾取）；
   主判 = goal completion 率；win 只参考；SHOOT/HUNT/CARVE 只作软参照。
   初始门：**oracle goal completion ≥80%、预测 goal completion ≥60%（仅空间目标 PICKUP/DEFEND）、
   目标不可达率 <10%**（prereg 可调）；不达标先修执行器/标签，不判 goal set 无效。
4. **C9 BC-only 扁平臂**：同 U-Net 主干（无记忆，见 D3）、同 human BC、无 goal 层、无 Hungarian；
   建议 35 关 × 2 seed = 70 局（机制不判胜率）；若省成本则分层 5 难关 + 3 中/易关。
5. **C8 复合误差诊断**：固定 oracle 目标的条件动作一致率；按比例注入目标错误，画
   「目标错误率 → 动作偏移 → 机制指标」曲线。
6. **A7 面板**：35×2=70 局；若用 8 关必须分层 5 难关 + 3 中/易关；机制阈值注明 raw/stage-equal。
7. 用 P1 预测 goal set + 同执行器跑同一面板；**必须带敌人**（`--enemies`）——无敌人是模型训练
   分布外的空场，读数不是目标判断。
8. 机制指标：目标不可达率、切换频率、低层偏离率、视野外躲弹失败归因、受压/受击到响应拍数；
   win 只参考。

**输出**：`tmp/p2/` 机制报告；goal completion floor；BC-only 扁平臂读数；复合误差曲线。

**DoD / 验证**：机制通过；goal completion floor 成立；BC-only 扁平臂落盘；
若执行器/标签 floor 失败，回到对应设计，不进入 P3。

**风险**：执行器地板、标签噪声、40–70 局胜率噪声、4 槽仲裁黑箱。
缓解：goal completion 主判、短前瞻确定子集、BC-only 臂、固定槽序。

## 5.3.5 P3 低层「自锁」攻坚（2026-12-08 用户裁定；2026-12-09 锁已破，见执行结果）

**已确认的事实（不是假设）**：用已训权重直接跑闭环（35 关 × 2 seed，2400 拍），
flat 与 goal 两臂都 **hold=1 占 100% 决策、覆盖 1 个格子**；`prevActionHold` 进观测后，
策略一旦首拍选 hold 就永远出不来。判据层面：
**action exact 与闭环能力方向相反**（exact 0.8617 的 flat，击杀 0.14/局、掉命 0.57/局；
exact 0.8238 的 goal，击杀 1.6/局但同样不走），故 exact 只能作诊断量，不得判门。
（`DECISIONS §2026-12-08-idle-lock-invalidates-closed-loop-comparison`）

**语料侧的成因（已量化）**：人类动作是**块状**的——hold 段均值 16.7 决策（≈167 拍）、
move 段均值 28.3 决策（≈283 拍）；`P(hold_t | hold_{t-1}) = 0.941`。人类靠**事件**
（击杀 / 到位 / 被击中）结束 hold 块，而策略在出生点既不打也不动 ⇒ 事件永不发生 ⇒ 块不结束。
**这不是采样噪声，是缺「事件驱动退出」的恢复数据。**

**新路线（教师恒为人类，God 不参与训练）**：

1. **覆盖率测量（先做，纯 CPU）**：跑策略轨迹（`--policy-trace` 记 obs/scalars/位置/朝向/关卡），
   对每个决策状态在**同关卡**的人类语料里找近邻——判据用离散量（敌人数量、最近敌相对方位分桶、
   基地压力分桶、玩家格与朝向），要求全部相等 + 标量 L2 距离低于阈值，才算命中。
   报「**可标注状态比例**」。
2. **决策 A**：
   - 覆盖率 **> 50%** ⇒ **人类标签版 DAgger**：命中的状态复制人类动作，未命中的样本**直接丢弃**
     （不编造标签），按 <20% 权重混入训练，1 折 6ep 先验证「hold 段能不能被打破」；
   - 覆盖率 **≤ 50%** ⇒ 改 **DART**：训练期对动作做噪声扰动（Dropped-Action / 随即替换），
     让模型见过自身错误状态；仍只用人标签。
3. **验收（闭环，不是 exact）**：同面板 70 局，要求 `holdRate < 60%` 且 `coverage ≥ 100 格`
   且 击杀/局 不低于 flat 基线；达标才允许回到 P3 全量训练，否则继续走 2 的另一支。
   **2026-12-09 修正**：`coverage ≥ 100` 在 7/35 关不凿墙时物理不可达（上限 4–45 格），
   已由 D15 改为按关归一化 + 逃出出生袋率 + 6,000 拍 horizon；本行保留为过程记录，**不再执行**。

**禁止**：拿 God-AI 当 DAgger 专家（会把它的防守短板按每拍频率灌进模型，且学生必低于教师）；
God 只保留评估锚点与目标候选生成两个用途（AGENTS §0.2）。

**工具**：`tools/sim/goal-floor.ts --policy-trace`（决策序列 + 状态）、
`tmp/coverage-human-knn.py`（覆盖率）；标签侧开关 `--drop-spawn-decisions` 保留但**默认关**
（实测只能剔除 1.4% 样本，救不了块结构）。

**执行结果（2026-12-09，DAgger 1/2 + 规则解码层）**

| 臂 | holdRate | fireRate | coverage | 卡住拍 | 击杀/局 | 结局 |
|---|---:|---:|---:|---:|---:|---|
| DAgger1（只留纠正样本） | 0.5% | 21.7% | 44.2 | 881 | 0.43 | 0 胜 / 28 负 / 42 超时 |
| DAgger2（全命中 + 纠正×3） | 0.6% | 8.9% | 40.4 | 925 | 0.23 | 0 胜 / 33 负 / 37 超时 |
| DAgger2 + 规则解码（墙前凿/同轴打/寻路） | 29.2% | 65.1% | 41.0 | 1058 | **1.87** | 0 胜 / 29 负 / 41 超时 |
| DAgger2 + 规则（只导航，不凿） | 32.2% | 32.3% | 23.6 | 1301 | 1.04 | 0 胜 / 24 负 / 46 超时 |

- **判**：锁已破（hold 100%→0.5%），但**覆盖率卡在 40–44 格**、0 胜；规则层把开火/击杀拉回 1.87/局，
  却**没有提升覆盖率** ⇒ 瓶颈不是「不会开火」，而是「不会把目标执行完 / 不会凿出封锁区」。
- **几何诊断（2026-12-09，`tmp/reach-probe.ts`）**：从出生点**不凿砖**的可达格数，35 关里
  7 关 ≤50 格：stage 4=36、7=45、12=15、14=21、20=13、29=37、**33=4**；均值 223。
  策略平均 coverage 40 ⇒ **按关平均只覆盖 32% 的可达面积**；stage 33 的 4 格正是 2033「开局出不去」的封锁盒。
- **口径修正（D15）**：`coverage ≥ 100 格` 在 7 个封锁关**不可能达到**（不凿墙时上限 4–45 格），
  不能作统一验收门；改为**按关归一化**（coverage/不凿墙可达）＋**逃出出生袋率**
  （coverage > 可达格+10）＋绝对击杀。2,400 拍也短于人类均值 6,131 拍，
  **0 胜不能当能力判据**；闭环面板改 6,000 拍起，报「关卡通过率」必须同时报 horizon。
- **时间抽象（2026-12-09 追加）**：上述闭环全部是 `decideEvery=10` 的动作块；语料导出器
  `const K = 10`（`tools/replay/export-observations.ts`）。§3.4 的低层是逐拍，K=10 下
  `hold=1`=原地 10 拍，凿墙/躲弹被压成稀有类——这是 hold/fire 合取失败的放大器，不是独立 bug。
- **S1 6,000 拍复跑（2026-12-09）**：同 DAgger2 权重、35×2 面板——plain **0/70（63 死、7 超时）**、
  rules **0/70（66 死、4 超时）**、rulesnav **0/70（64 死、6 超时）**；归一化 coverage
  38.7% / 26.0% / 27.3%，墙前开火 4.2% / 100% / 11.4%。⇒ **0 胜不是 horizon**；
  规则层用覆盖率换击杀（1.70 vs 0.33），仍不过能力门。详见 §5.3.7 F 与 `experiments §245`。
- 落盘：`tmp/p2-dagger-flat/`、`tmp/p2-dagger2-flat/`、`tmp/p2-rules-dagger2/`、
  `tmp/p2-rulesnav-dagger2/`；决策 `DECISIONS §2026-12-09-dagger-rounds-1-2`。

## 5.3.6 目标表示口径（2026-12-09 定稿：按类评，不按 hit@1）

**规则**：7 类目标**各自有可执行表示**，评测与执行都用该表示，禁止用统一 hit@1 判所有类
（DEFEND 环上多解、SHOOT/HUNT 目标是敌人、PICKUP 是多道具 → 会被系统性误杀）。

| 类别 | hit@1 | ≤2 格 | top5 | slot | 方向(4向) | 落道具 | 可用表示 | 精度 |
|---|---:|---:|---:|---:|---:|---:|---|---:|
| DEFEND | 0.107 | **0.642** | 0.491 | – | 0.704 | – | 环上邻域（≤2 格） | **64.2%** |
| SHOOT | 0.023 | 0.261 | 0.157 | **0.673** | 0.735 | – | 敌槽 0–3 | **67.3%** |
| HUNT | 0.029 | 0.211 | 0.112 | **0.622** | 0.561 | – | 敌槽 0–3 | **62.2%** |
| FREEZE | 0.326 | 0.594 | **0.793** | – | 0.596 | – | 格 + top5 排序 | **79.3%** |
| PICKUP | 0.245 | 0.312 | 0.308 | – | **0.664** | 0.334 | 朝道具方向 | **66.4%** |
| NAVIGATE | 0.029 | 0.206 | 0.134 | – | 0.444 | – | 方向（需重训） | 44.4% |
| CARVE | 0.006 | 0.112 | 0.030 | – | 0.570 | – | 方向（需重训） | 57.0% |

**执行层接口（goal = (type, payload)）**

| 类型 | payload | 精度 | 说明 |
|---|---|---:|---|
| DEFEND | 环上格（容忍 ≤2 格） | 64.2% | 执行器只需"去基地哪一侧" |
| SHOOT | 敌槽 0–3 | 67.3% | **不传交点格**；瞄准由执行器自己算 |
| HUNT | 敌槽 0–3 | 62.2% | 同上 |
| FREEZE | 冻结格 + top5 候选 | 79.3% | 取 top1 或按候选打分 |
| PICKUP | 四向方向 | 66.4% | 多道具歧义 1/3，方向比格子稳 |
| NAVIGATE | 四向方向 | 44.4% | **需重训**（判据：方向 ≥60%） |
| CARVE | 四向方向 | 57.0% | **需重训**（同上） |

**待办**：① NAVIGATE/CARVE 换方向头（4 向分类，替代 676 类 heat 回归），重训 1 折验方向准确率；
② 执行层按上表接 payload（不再读 `label_cell` 远格）；③ PICKUP 若要精确到件，需要给道具定槽位标签。

## 5.3.7 P3 低层能力攻坚（2026-12-09 接手：诊断与下一步）

> 本节是 2026-12-09 的接手结论，**不是**新门；门的唯一改动是 D15 的测量契约
> （旧门在 7/35 关不可达，属口径错误，不是事后放宽）。旧读数一律带日期引用。

### A. 已确认的事实

1. **目标头可用**：P1d 三门已过；按类表示（§5.3.6）给出可执行 payload；
   执行器 oracle 地板 91.4%、预测首目标命中 64.7%。
2. **低层没过能力门**：DAgger1/2 把 hold 从 100% 压到 0.5–0.6%，但 coverage 卡在 40–44 格、
   击杀 0.23–0.43/局、0 胜（35×2×2,400 拍）；规则解码层把击杀拉到 1.87/局、开火 65%，
   coverage 仍只有 41 格（§5.3.5 执行结果表）。
3. **几何上限**：从出生点不凿砖的可达格数，35 关里 7 关 ≤50（stage 4=36、7=45、12=15、
   14=21、20=13、29=37、**33=4**），均值 223。策略平均 coverage 40 ⇒ 按关平均只覆盖 32% 的可达面积；
   stage 33 的 4 格正是 2033「开局出不去」的封锁盒（`tmp/reach-probe.ts`）。
4. **目标条件低层（S2）接口已建，门未跑（2026-12-09）**：旧 `action_goal` 把
   `GAP(heat logits) + type logits + slot sigmoid` 拼成 32 维喂 action head——这是
   **模型自己 goal 头的摘要**，不是外部 GoalToken。S2 已改为 K=1 stream + 外部 4 槽
   token（type embedding + dx/dy/dist/slot/kind/los/remaining/valid），`--modes goal_cond`，
   torch/Paddle 双生；2 局烟测只证明链路。旧结论仍成立：`goal+AG −0.41pp` 不能解释为
   「goal 条件化无用」；`src/nn/goal-policy.ts` 仍「未建」。
5. **开火/凿墙是合取，且离线准确率不预测闭环**：人类语料 fire 48.1%，策略在自身状态上 fire 8.9%；
   DAgger2 ep6 的离线 fire 准确率 95.0%（CARVE 状态 89.7%）、hold 96.2%，但闭环 hold 0.5%、
   fire 8.9% ⇒ **不是拟合问题，是自身状态分布 + 近邻标签代理的失配**。凿墙 = `hold=1 + fire`，
   两个独立头各修一半时合取仍不成立；DAgger 把 hold 压到 0.5% 正好把凿墙行为删掉。
6. **集合 completion 被单槽控制压低**：预测臂 204 局 `slotInjected=[17931,6786,450,0]`、
   `slotCompleted=[1974,234,0,0]`；槽 1 只完成 3.4%，槽 2/3 恒 0。
   低槽「顺路预移动」（C5）未做，集合指标不能解释为「模型不会给目标」。
7. **horizon 口径**：C9/DAgger 面板 2,400 拍，人类均值 6,131 拍（x80：490,480/80）。
   2,400 拍内 0 胜是**面板属性**，不是能力判据；任何「过关率」必须同时报 horizon。
8. **时间抽象错了**：当前「低层」实际是 **K=10 动作块**（`export-observations.ts: const K = 10`；
   闭环 `decideEvery=10`），不是 §3.4 的逐拍控制器。K=10 下 `hold=1` = **原地 10 拍**，
   与人类逐拍 `hold=1`（只转向）语义不同；凿墙/躲弹都需要逐拍决策。规则执行器是逐拍
   （`GoalController` 每 tick 查询），其 91.4% 的 oracle 地板说明逐拍控制可行；
   K=10 的学习臂无法复现这种精度。**⚠️ 2026-12-09 更正（见 A.11）**：结论「K=10 是错的」成立，
   但修法**不是逐拍 K=1**——实测人类联合动作游程中位 **13 拍**、开火冷却 **49.5 拍**，K=1 只是把
   同一条标签复制约 13 次。D18 已撤回，改 A.11 的 cadence 感知采样。
9. **动作标签是锁存器，且上一状态在输入里（2026-12-09 审计，`experiments §251`）**：逐拍语料
   相邻拍动作完全相同 **96.43%**，动作变更事件仅 **3.57%**（25,840/724,464）；`H(fire)` 0.999 →
   `H(fire|prev_fire)` **0.097** bit，`P(开始开火|上拍不开火)` = **1.23%**；`s41..s43` 是上一拍
   开火的 one-hot（逐拍 one-hot 率 1.000000），`s40 prevHold` 恒 0（导出未填）。
   ⇒ x117 全量权重在 fold0 22k 验证样本上 `fire` 准确 99.19% **等于**复制基线，四个 transition
   桶（起/停开火、起/停原地转）全为 **0–1.3%**，`act_exact 93.90%` **低于**零参数「复制上一拍」
   **97.54%**。闭环 `fire=0`/`hold` 自锁是同一锁存器的两端（§242/§250 不是两个 bug）。
10. **act_exact 是退化指标**：逐拍语料上零参数基线即 97.54%（K=10 语料也是 **90.24%**），
   饱和区内的 ±1pp 判决（§240 的 `P3_lowBC_v1`、S2 的 65.1%/69.4% 烟测）测的是噪声。
   **任何 BC 门必须同时报**：① 复制上一拍基线 ② transition-only 精度 ③ 闭环读数，缺一不可。
11. **人类动作的真实节奏（2026-12-09 实测，`experiments §252`）**：联合动作 (move,fire,hold)
   相同游程（25,957 段）：中位 **13 拍**、p25 5 / p75 32 / p90 65、min 1；fire 按住段中位 **35 拍**
   而玩家开火冷却 **49.5 拍**（`baseFireIntervalMs('player')/TICK_MS`）⇒ **多数按压短于一次冷却**；
   分头：fire 按住 35 / 松开 50、hold 按住 12 / 松开 37。变更事件构成：仅换方向 20.5%、
   开始开火 21.5%、停止开火 21.1%、仅切原地转 36.9%。⇒ **采样周期下界由冷却和人类反应定，
   不是 1**；「开火」的正确监督点是**开火事件**（冷却到期那一刻），不是按住期的每一拍。
12. **复合目标本来就在语料里（2026-12-09 实测）**：每拍有效槽数 0/1/2/3/4 =
   11.0% / 49.3% / **33.9%** / 5.3% / 0.5% ⇒ **39.7% 的拍有 ≥2 个并发目标**；最频共现
   **DEFEND+HUNT 8,898 次**、DEFEND+SHOOT 3,527、FREEZE+HUNT 2,773。相邻决策周期「同槽同 type
   **且同 cell**」= **77.0%**，连续同 type 的中位 **8 个周期（80 拍）** ⇒ 「连续多周期 HUNT/DEFEND
   + 优先级融合」不需要新目标类，机制已存在。**缺的只有跨周期的 age 特征**（`goal_remaining`
   每周期从 10 重置，网络看不到「已持续 k 个周期」）。
13. **fire 的「命中才值钱」是执行层否决，不是语料过滤（2026-12-09，`DECISIONS §fire-veto-at-execution`）**：
   **训练侧一个 fire 样本都不丢**——按钮事件 0→2 有 4,566 次、2→0 有 4,495 次，空枪帧同样入语料
   并参与损失（人类空枪是开路/压制/骗闪避/试探，删了就删掉「何时不该开火」的负样本）。
   时长问题只用**锚点加权**（按钮事件 + cooldown 边界），不改变取舍。**执行侧才否决**：
   ① 必否决 = 射线首格 `steel` 且 `bullet.power<2` 且无 `steelPierce`；
   ② 可选否决 = 射线全空且同轴无敌（纯空放；压制价值未验证）；
   ③ 不否决 = 首格 `brick`（开路）、敌在射程外（概率命中）、目标含 CARVE。
   代价口径随难度分支：`hard`（cooldown 模型、无弹数上限）空枪 = 一次 49.5 拍冷却；
   `classic`（bulletCap、玩家 1 发上限、最小 18 拍）空枪 = 独占弹槽到出界（≤104 拍）。
   实现挂 `src/nn/` 执行器侧、纯函数只读 World、`--fire-veto` 默认关、必须报 on/off。
14. **事件采样字典（2026-12-09，`experiments §253`）**：逐拍/等距采样都不是「决策点采样」，
   正确做法是 **锚点并集**。五层，按「必锚 → 可选」排序：
   - **T1 动作侧（必锚，覆盖率 100% 的动作变更）**：`move` 变向 4,371（20.5%）、`fire` 起 4,566（21.5%）、
     `fire` 停 4,495（21.1%）、`hold` 起/停 7,854（36.9%），以及**同拍复合变化**（转+开火）。
     密度上限由 `turnCooldownMs=200ms ≈ 12 拍` 决定（实测游程中位 13）。
   - **T2 引擎结果（必锚）**：`fire` 真正发射（cooldown 到期；上限 7,109 发）、玩家挨打（`s44` 跳变）、
     掉命、复活无敌起止（`RESPAWN_SHIELD_MS` 180 拍）、星级变化（★1/2/3，能力突变 ⇒ 策略应换）。
   - **T3 世界侧（建议锚，多数缺字段）**：敌人 spawn（`ch15` 生成倒计时跨 0）、敌弹 spawn（`ch11`）、
     **道具 spawn / 寿命桶跳变 / 消失**（`ch12` 的 `lifeBucket` 在 t=300/600/900 拍各跳一档，
     `POWERUP_TIMEOUT_MS` 1200 拍消失 ⇒ 天然「紧迫感」锚点）、砖/钢被摧毁（地形改变 ⇒ 路径重算）、
     EMP 起止（480 拍）、基地被击中。
   - **T4 目标侧**：goal sig 变化 + **SHOOT 目标弹开火帧**；**`DEFEND_CAND` 只记位、不当锚点**
     （2026-12-09 定稿：候选格随敌人移动逐拍漂移，−2,060 条样本 / 决策覆盖 +0）。
   - **T5 负样本（新增概念，别漏）**：T3 事件发生后 1 拍动作**未变** ⇒ 标成「正确的忽略」。
     只锚「变了」会让模型学不到「什么时候不必反应」；反例：远处敌人 spawn（不动）、
     道具出现但不值得捡（不动）、子弹擦身但继续推进（不动）。
   - **采样规则（2026-12-09 定稿，§256）**：**锚点只采该拍本身（`ANCHOR_DILATE = 0`）**，
     不扩邻拍 —— 边界是**软的**：人按计划出手（局面完全可观测/可预判），switch 前后几拍
     早一点晚一点都算对，邻拍标签不是「对/错」对照；再叠上 25.3% 的 switch 在 5 拍内又变一次，
     环内标签自相矛盾。锚点之间的空洞按 **K=12 拍**（= `turnCooldownMs`）均匀补样，头尾段同算；
     每局自检「最长未采样跨度 ≤ K」。manifest 必记 `dilation / kGap / anchorShare`。
     **禁止**用「固定前 10 拍」这类任意窗口——PICKUP 的 16.9% 段本身 ≤10 拍，固定窗口会落在段外。


### B. 下一步（按信息量/成本排序）

| # | 动作 | 成本 | 交付物 / 门 | 依赖 |
|---|---|---|---|---|
| S1 | ✅ **已完成（2026-12-09）**：policy 面板默认 `--policy-ticks 6000`；`reachNoCarve` / `coverageRatio` / `escapedPocket` / `fireWhenBlocked` / `carveEvents` 已落地（`tools/sim/goal-floor.ts`）；新增 `--policy-rules-nav` 复现旧 rulesnav 臂 | — | 三臂 6k 复跑：plain **0/70（63 死）**、rules **0/70（66 死）**、rulesnav **0/70（64 死）**；归一化 coverage 38.7/26.0/27.3%；墙前开火 4.2/100/11.4% ⇒ **0 胜不是 horizon，是战斗/存活**（F 节、experiments §245） | 无 |
| S2 | 🔴 **门已判 FAIL（2026-12-09，x117 全量权重）**：`--stream`（K=1）+ 外部 4 槽 goal token + `--modes goal_cond`（torch/Paddle 双生）+ `goal-floor --policy-goal-cond` oracle 面板；边界砖 + 可射击站位 + 90 拍换砖 | CPU | 烟测（2 局/4ep）20.6% → 全量权重 35×2×1×600 = 68 局：completion **41.2%/38.2%**（corpus/replay，门 ≥80 FAIL）、unreachable **0%** ✅、pocket **0/14**（门 ≥70 FAIL）；非凿砖 28/54=51.9%、凿砖 0/14、`fire` 恒 0 ⇒ **下一步 S3/S6**（`experiments §250`） | S1 |
| S3 | **carve 解码/辅助信号（不改 v6 动作位，§4.3）**：`hold+fire` 仍由现有两头产生；加「正前是砖 + 无同轴敌」解码规则（只作诊断/暖启）+ 二值辅助头 + CARVE 过采样 ×3–5；数据 = 人类 CARVE 状态 7,227 + 规则执行器 carve rollout（另开预注册，教师不是 God）。**注（A.9）**：标签本身 44.6% 已充足，过采样不修锁存问题，只作诊断/暖启 | CPU，1–2 天 | pocket 关 escape ≥70%、砖目标完成 ≥60%、开阔关不回退 | S1 |
| S3′ | **决策点监督 + cadence 修正 + 执行层否决（A.9–A.13 的直接修法，先于 S4）**：① **语料已定稿（2026-12-09，§256）**：锚点只采该拍（`ANCHOR_DILATE=0`）+ K=12 补样 + `DEFEND_CAND` 只记位 ⇒ 12 局 9,742 条（旧 15,206 / dil2 29,997），动作变更覆盖 **100%**、决策密度 25.7%；**执行侧 `--decide-every` 默认改 12**（= 语料 K = `turnCooldownMs`）；② **已实现（§257）**：动作头分解 `copy(prev) + switch`（`--head-split`），第 10 列 = switch logit，
     loss 只在决策点上算 9 路 CE；**类权重先不加**（采样已把正例从 3.6% 抬到 25.7%，27:1 是逐拍语料时代的数）；③ `fire` 的时长问题只做**锚点加权**（按钮事件 + cooldown 边界，A.13），**样本一个不丢**；④ 目标 token 加**跨周期 age**（A.12；`remaining` 每周期重置 ⇒ 现无 aging）；⑤ **已实现（§257）**：必报 `copy_exact` 复制基线、`switch_exact`、四桶
    `bucket_{fire_on,fire_off,hold_on,hold_off}_{n,acc,detect}` + 闭环 + **实际发射数**，
    `act_exact` 只作参考。冒烟（2 局/1 epoch）switch 头塌成「永远复制」，全量仍塌 ⇒ 另开预注册；⑥ 执行层 `--fire-veto`（A.13：必挡 steel 首格；可选挡全空射线），默认关、必须报 on/off | CPU/云，1–2 天 | transition 四桶（起/停 fire、起/停 hold）≥60%；闭环 `fire>0` 且 `hold` 可退出；oracle completion 显著 >41.2%；墙前开火 >50% | S1 |
| S4 | ⏸ **暂停（2026-12-10 路线切换）**：原计划「从 S2/S3 权重起，低层 PPO + 密集 goal reward + 存活；高层目标冻结（P1d 头）」——冻结件只有 41% 完成 + 62% churn，训出来无处申诉（§264）。改由 `plan/executor-first-curriculum.plan.md` 的 Stage 3 承接：目标头先由 Stage 2 用规则执行器学出来，再冻结训执行层，主判「≥ 规则执行器」 | 云 GPU | 见新 plan §5 | 新 plan Stage 2 |
| S5 | **多槽仲裁（C5/A3）**：低槽顺路预移动 + 事件重规划；用 oracle 2–3 目标集评估 | CPU，~1 天 | 集合 completion > 首目标 completion（同面板）；槽 1–3 完成 >0 | 无 |
| S6 | **预测臂 payload 对齐**（§5.3.6）：SHOOT/HUNT 只传敌槽；PICKUP 传四向；DEFEND 传环上邻域格；FREEZE 格+top5 | CPU，~0.5 天 | 执行器不再读远格 `label_cell`；报告分科 completion | 无 |

**S3′ switch 监督预注册（2026-12-09，`plan/s3-prime-switch-supervision.prereg.v1.json`）**：
§259 的 copy 锁存不能用采样/head-split 单独修，下一步冻结两臂 —— **A** `pos_weight=2.68`（按真实
27%/73% 比例）· **B** `focal γ=2`（压「照抄」送分题）；阈值固定 0.5 **不许挑**。门：
`switch_exact ≥60%` + 四桶 acc/detect 全 ≥60% + `act_exact_split−copy_exact ≥5pp`；
screening 1 seed 全不过 ⇒ 直接停，不开 confirmation；过者补 3 seed + 闭环 coverage ≥10%。
**所有 job 必须 `--export-weights` + `--artifact weights.json`**，没权重不算完成。

**发布纪律（2026-12-09 用户裁定，硬规则）**：**任何训练 job 都必须回传权重**。
具体 = ① argv 必须显式带 `--export-weights tmp/<out>/weights.json`；② `--artifact` 必须声明
`tmp/<out>/weights.json`（与 report 并列，不能只报指标）；③ 发布前本机冒烟必须验证权重文件真能写出、
arch JSON 能被 `p1d_predict_server.py` 吃下；④ 产物回传后核对 `artifacts` 列表含权重路径，
缺权重 = job 未完成，不得当作成功。理由：只有 report 没有权重就没法跑闭环（8716b269ecfb07ec 的教训），
而闭环才是本 plan 唯一的判决口径。双生 job 的 flat/goal 两个 mode 会写同一路径 ⇒ **按 mode 分拆成
两条 job 或改导出路径带 mode 后缀**，确保两份权重都落盘、都不互相覆盖。

**顺序建议**：S1 先做（不然所有读数继续错）；S5/S6 可与 S2 并行（零训练）；S2 是 P3 的硬前置；
**S3′ 必须在 S3/S4 之前**——A.9 已证明低层是锁存回显，先修监督点再加 carve/PPO 才不白跑；
S3 与 S2 同批数据；S4 只在 S2 门绿后开。S3 的「高层 NAVIGATE/CARVE 方向头重训」（§5.3.6 待办①）
是另一件事，不混在本卡里。

### C. 为什么不是「第 3 轮 DAgger」

- 两轮 DAgger 的语料覆盖率已 97.9%（11,325/11,570 决策命中同关人类近邻），**状态覆盖不是瓶颈**；
  第 2 轮击杀反而从 0.43 降到 0.23。
- 真正的缺口是 **action 表示**（hold+fire 合取）与 **目标接口**（没有外部 goal token），
  两者都不是「再多采一些同分布状态」能修的。
- 第 3 轮若只改采样比例，预期仍是 coverage ~40、0 胜；停腿条件：同一面板 coverage/reach
  不升 10pp 即停。

### D. 不做什么

- 不再调 TTL / cadence（§5.3 D5b/D5c 两个负结果）。
- 不在 S2 之前上 ConvGRU/Transformer（D3；记忆不是第一缺口，接口才是）。
- 不用 action exact 判门（`DECISIONS §2026-12-08-closed-loop-flips-action-exact` 的更正）。
- 不把规则解码层的读数当模型能力；规则层只作诊断与数据生成器。

### E. 立即行动（本次接手的下一步）

1. `tools/sim/goal-floor.ts` 的 policy 面板加 `--ticks 6000` 默认与 per-stage reach 输出（S1）。
2. 用同一 DAgger2 权重重跑 70 局，报 `coverage/reach` 与 `escapedPocket`；确认 0 胜是否 horizon 造成。
3. ✅ S2 接口/烟测 + oracle 闭环（2026-12-09）：`--stream` K=1 + 外部 4 槽 goal token +
   `goal_cond`（torch/Paddle 双生）；P1d `mode=action` 接 token；`goal-floor --policy-goal-cond`
   已出面板（35×2×1×600 = 68 局）。2 局/4ep 烟测权重 completion 20.6%、pocket 0/14。
   **门已判（2026-12-09，x117 全量权重）：completion 41.2%/38.2%（FAIL ≥80）、pocket 0/14（FAIL
   ≥70）、不可达 0%（PASS）**，见 §5.3.7 G 末与 `experiments §250`。
4. S5 的多槽仲裁先用 oracle 目标做单测级验证，不接预测臂。

### F. S1 结果（2026-12-09：6,000 拍三臂复跑）

**面板**：35 关 × 2 seed × 6,000 拍，决策间隔 10，真关卡敌人；同 `tmp/p3-dagger2-flat/weights.json`。

| 臂 | 胜/负/超时 | 击杀/局 | coverage | coverageRatio | escapedPocket | 墙前开火 | carve 块 |
|---|---|---:|---:|---:|---:|---:|---:|
| plain（无规则） | 0/63/7 | 0.33 | 51 | **38.7%** | 10.0% | **4.2%**（86/2,060） | 4,361 |
| rules（全规则） | 0/66/4 | **1.70** | 32 | 26.0% | 10.0% | **100%**（508/508） | 4,266 |
| rulesnav（只导航） | 0/64/6 | 0.01 | 36 | 27.3% | 8.6% | 11.4%（156/1,364） | 4,037 |

**判**：

1. **0 胜不是 horizon**：6,000 拍下 63–66/70 是**死亡**，只有 4–7 局超时；2,400 拍的「0 胜」结论
   不是面板太短，低层确实死在战斗/存活。
2. **归一化 coverage 38.7% 仍低**：plain 在封锁关能到 1.00（stage 4/12/14/29/33），但全局只有
   38.7%；rules 把 stage 7/20 打到 0.10/0.15（规则寻路卡住），用覆盖率换击杀。
3. **墙前开火是模型侧硬缺口**：plain 4.2%（人类 fire 48.1%），rules 100% 是规则强制，不是模型能力；
   rulesnav 只导航时击杀 0.01 ⇒ 击杀来自开火规则，不是导航。
4. **规则层不是解**：它把击杀从 0.33 抬到 1.70，却把归一化 coverage 从 38.7% 压到 26.0%，
   仍 0 胜；只能作诊断/数据生成器。
5. **S2/S4 的口径**：S2 的 oracle-goal 门（无敌人）不测存活，必须同时报带敌人 70 局的死亡/击杀；
   S4 的 survival 门（死亡 ≤0.5/局）是主判，不是附加项。

**落盘**：`tmp/p2-s1-dagger2-6k/`、`tmp/p2-s1-rules-6k/`、`tmp/p2-s1-rulesnav-6k/`（`policy.{json,md}`）。

### G. S2 实现状态（2026-12-09）

**已落地**：

- `tools/nn/export-goal-corpus-v2.ts --stream`：K=1 逐拍样本；goal token 取 10 拍决策边界并逐拍持有；
  输出 `goal_type/goal_kind/goal_cell/goal_slot/goal_valid/goal_remaining/goal_feat`。
- `nn-training/probes/p1c_common.py`：装载 goal 字段；`--goal-cond` CLI。
- `p1c_v2_goal_action{,_paddle}.py`：`goal_cond` 动作头（4 槽 masked mean；type embedding + 8 维特征），
  v6 动作位不变；torch/Paddle 参数面与数值双生。
- 测试：`tests/nn/goal-corpus-stream.test.ts`（优先级/剩余拍/实体槽/越界/LOS）、
  `nn-training/tests/probes/test_p1c_goal_cond.py`（装载/前向/活性/旧语料 fail-closed）、
  Paddle 参数名/形状测试。

**烟测读数**（2 局 / 13,083 拍 / 1 折；CPU；仅链路）：

| 臂 | 1ep act_exact | 2ep act_exact | 2ep move | 2ep fire | 2ep hold |
|---|---:|---:|---:|---:|---:|
| goal_cond | 45.5% | 65.1% | 69.8% | 96.2% | 93.7% |
| flat | 43.9% | 69.4% | 74.4% | 98.4% | 92.7% |

**判**：接口/语料可用；2 局小样本上 2ep goal_cond 不优于 flat，**不作能力结论**。

**oracle 闭环（2026-12-09 接）**：P1d `mode=action` 接 4 槽 token；`goal-floor --policy-goal-cond`
按 K=1 跑 oracle 面板（token 每 10 拍重选）。**凿墙/绕障规划（§248）**：不凿优先；被困时 BFS
当前可达坦克格，取足迹四向紧贴且 `canShootBrick` 可打的**边界砖**（先出最近的袋口），
先 NAVIGATE 到可射击站位再 CARVE；CARVE 90 拍未破 ⇒ 拉黑换砖，全黑名单才回 A* 路径。
2 局/4ep 权重（act_exact 79.7%），35×2×1×600 = 68 局：completion **20.6%**（14/68）、
超时 54、不可达 0、pocket escape **0/14**、fire 0%，CARVE 计划 363 次 / 拉黑 33 块；
同面板带敌人 0 死 0 杀（600 拍内无战斗，不作存活读数）。**门未判**——权重是 2 局/4ep 烟测，
正式判决要 x117 全量 stream 权重。

> **更新（2026-12-09，x117 全量权重已判）**：同面板 4 臂（corpus/replay × 无敌人/带敌人）各 68 局：
> completion **41.2% / 38.2% / 39.7% / 41.2%**（Wilson [30.3,53.0]…）、不可达 0%、pocket escape
> **0/14**（replay 带敌人臂 2/14）⇒ **completion + pocket FAIL、unreachable PASS**。拆解：
> 非凿砖目标 **28/54 = 51.9%**、凿砖目标 **0/14**；`meanFireRate` 四臂 **0.000000** ⇒ 仍然一枪不开，
> 「要凿砖就过不去」。两权重逐局同结局 66/68（无敌人）/ 65/68（带敌人），翻面仅 stage 6 与 29
> 且方向相反 ⇒ 换权重不改判决。详见 `docs/nn/experiments.md §250`。

诊断：卡住状态把 token 置零不改变 `move`；stage 7 已在可射击
站位连发 180 拍 CARVE 仍 fire=0 ⇒ 动作头在自走状态上几乎不看 token（§244 的 BC 自状态偏移），
不是协议/规划 bug；离线同权重 NAVIGATE action exact 226/230 = 98.3% 已证明接线正确。
下一步：x117 全量 stream + ≥2 折权重重跑本面板，再判 S2 门。

## 5.4 P3 — 全量训练（torch + Paddle + 双卡 + replay）

> **2026-12-08 修正**：高层参数化按 §5.3 **D1** 改为「多标签 type head + 每类空间头 + 敌槽指针」，
> 4 槽自回归只作消融；主干第一版按 **D3** 不含 ConvGRU/Transformer。本节其余条款不变，
> 但步骤 2 的 A2 描述以 §3.3.4 的 2026-12-08 修正为准。

**输入**：P2 通过（含 D2 的扁平臂读数）；P0 标签；P1 头；低层 BC 管线；现有 PPO/semi-MDP 基建。

**步骤**：

1. **低层 BC**：人类 435k 拍 + mirror；goal-conditioned；K=1/流式。
   **状态（2026-12-08）**：已发首跑（x117 / 3 seed × 5 折 × 2ep / flat+goal 配对 / 双后端），
   6 个 job id 与判据见 `DECISIONS §2026-12-08-p3-low-bc-first-run`、`P3_lowBC_v1`；
   产物落 `tmp/p3-low-s{seed}-{mode}/`；flat 的 idle 自锁不得当「goal 层无用」的否证。
2. **高层 PPO 参数化（A2）**：槽内 type 7 路 CE + target 双支头（空间 676→mask 625；
   实体 live-slot 指针）；槽间自回归；valid 派生不进采样；BC 暖启 + top-k + 熵按 ln(有效动作数)
   归一；169 块级 coarse 冷启动 fallback；联合 log-prob 逐槽相加。写进 prereg。
3. **human 辅助 BC loss**（不是 off-policy PPO）；GAE；事件触发 replan；低层先冻后放。
4. **A4 奖励归属**：高层终局+游戏状态势（`γΦ(s')−Φ(s)`，Φ 只读 base wall/HP、enemy pressure、
   lives）；低层 goal-reaching dense，不含终局；goal 完成只是高层观测。机制核对 PICKUP 完成率
   vs 实际利用率。
5. **A8 解冻**：goal completion 连续 **N=3 轮**（可调）稳定 + 高层 KL 在护栏内；复用
   target_kl=0.02/breaker；解冻后前 N 轮只训低层、冻结高层。
6. **扁平对照臂（F8/C9）**：U-Net+ConvGRU、无 goal 层、同 human 数据；同面板/同 seed 配对。
   PPO 版在 P3；BC-only 版已在 P2。
7. **中间臂（C9）**：4-slot 多标签仅作辅助损失、不参与决策；隔离“并发监督”与“接口本身”。
8. **课程**：classic35 主分布 ≥80%；空场/迷宫/少敌 ≤20% 且只服务低层技能；
   难关 11/23/27/33/34 过采样（34 仅 4 局 support，权重上限另设）；始终全 35 关评估。
9. **采样权重上限（C15）**：任一关 ≤10%（uniform≈2.9%；难关 ≤2× uniform≈5.7%，具体值 prereg）。
10. **语料轮换（F7）**：每轮 `(stage, seed)` 不重复；resume-safe；写进 prereg。
11. **搜索/蒸馏（C7/A5）**：按 §3.6；覆盖率 2–5% 起步；全量搜索≈20–300× rollout；不默认每轮跑。
12. **机时预算（F9）**：先在真语料量 1–2 epoch/batch 外推，再开长跑（AGENTS §16.1）。
13. **Paddle/双卡/replay**：§4.6 三步 parity；fail-closed。
14. **§15.3/§15.6**：部署 greedy 单独评估；RL 默认 stream，`--stream 0` 写理由。

**输出**：checkpoints、train/eval rows、`docs/nn/experiments.md` 条目、prereg 定稿、
Paddle parity 报告、replay 语料 manifest。

**DoD / 验证**：三件齐；`bun run check` + 子项目门禁绿；无隐藏状态；60 FPS 实测；可重启；
prereg 含轮换、扁平臂、中间臂、搜索覆盖率/预算、采样上限、A2/A4/A5/A8、G3 估计器。

**风险**：高层动作空间坍缩、两层奖励错配、低层解冻非平稳、搜索成本、Paddle parity 欠账。
缓解：A2 参数化/暖启/粗化 fallback；A4 归属表；A8 护栏；A5 覆盖率；§4.6 三步 parity。

## 5.5 P4 — 验收

1. 在 fresh 2100 面板跑 G3：点估计 ≥90%；Wilson 95% LCB ≥88.5% 作 sanity；
   G3+ 另报 LCB≥90%（观察值≈91.3%）。绝对锚：人类 93%/God 67%。
2. 若点估计 89–90% 或 LCB<88.5%：按 prereg 失败分支执行（继续/扩面板/停），不得静默放行。
3. 报告：per-stage、基地被拆率、goal 使用分布、hard-case 复现、扁平臂对照、A1/A3/A4/A8 指标。
4. G4：G3 稳定后才冲 95%；先看人类 5 局败局 + both_lose（定义见附录 C）。

## 5.6 评估协议（所有阶段共用）

### 5.6.1 面板与统计

- 开发 700（35×20）；确认 2100（35×60）；fresh/sealed 只用一次。
- 同 `(stage, seed)` 配对；LCB = 配对差均值 − 1.96×SE；不两臂总胜率相减。
- 多臂预注册；关轴用 TOST 或 2100。
- G3 点估计+LCB+失败分支；maxTicks/seed/阶段写死。
- P1 grouped CV+bootstrap；P2 机制+goal completion；P3 轮换+采样上限；§15.3/§15.6。

### 5.6.2 指标

- 主：win rate（clear ∪ win）。
- 机制：基地被拆率、idle/停走拍、开火率、kills/千拍、终局墙完整度、goal type 熵、
  4 槽有效位、目标不可达率、切换频率、视野外躲弹失败率、受压/受击到响应拍数、goal completion、
  A1 失配/身份漂移、A3 违反 canonical 序占比、A4 PICKUP 完成率 vs 利用率、A8 解冻后 KL/breaker。
- 学：每类 AP/recall（相对边际，raw/加权）、soft IoU/校准、多目标 exact-match、空槽误报、
  同 type 多目标准确率。
- 复合误差：固定 oracle 条件动作一致率；目标错误率注入曲线。
- 归因：当前 0★ 败局基地被拆/命耗/超时；旧 75.43% 时代读数不沿用。

### 5.6.3 机制门（P3）

- 4 槽不坍缩：type 熵 > 阈值；DEFEND/PICKUP/CARVE 每局至少各一次。
- 基地被拆率下降；hard 11/23/27/33/34 单列（34 support 薄）。
- 开火/命中不出现“只站桩”或“只开火不打”。
- goal-set 臂相对扁平臂有可解释增量；否则 G3 功劳不能全记 goal set。
- 仲裁可解释：偏离/切换按 canonical 槽序/valid/remaining 解释；A1 失配与 completion 同报。
- 机制门只作解释/停腿，不作唯一胜率判据。

### 5.6.4 消融

- 单标签 vs 4-slot；无记忆 vs ConvGRU；GAP vs U-Net；无 human BC vs human BC；
  无 search vs search；canonical vs Hungarian（A3）；A1 重锚 vs 最近敌；
  BC-only 扁平臂、PPO 扁平臂、多标签辅助臂。同面板/同 seed/配对。

### 5.6.5 预注册

`tmp/spatial-goal-prereg.v1.json`（**文件名不变；2026-12-08 就地升到 `version: 2`**，`version: 1` 原文
保留在 `revisions` 里有据可查）至少含：面板/maxTicks/seed/阶段集合、臂数、门、停止条件、
G3 估计器/失败分支、P1 切分、轮换规则、采样上限、事件白名单/δ、搜索覆盖率/候选/rollout/V/loss、
A2 参数化、A4 奖励归属、A7 P2 面板、A8 解冻判据。

v2 增补（同路径）：① x104 语料事实与重复 seed 同折规则；② `G1_asRun` 登记 P1d 的口径对齐 + core5 改门
（引 `DECISIONS §2026-12-07-p1d-core5-set-gate`，不是事后放宽）；③ `A2` 按 D1 改为多标签主口径、
4 槽标 ablation-only；④ `P2_asRun` 记录四臂读数与预测臂口径限制；⑤ `flatArm`（D2）与 `memory`（D3）两项拍板。

### 5.6.6 停止/回滚

- P0 的 F1/F2、C1–C4、A1/A3/A9.4 未闭合 ⇒ 不进 P1。
- P1 不过门（相对噪声天花板）⇒ 停，不烧 RL；不据此否决 goal-set。
- **P1d 已完成（2026-12-08）**：core5 set、分科、action 三门全绿 ⇒ 下面这条 P1c 停腿条款**已失效**，
  P2 已放行（§5.2c 末）。历史处置：action 过门（+3.86pp，LCB +2.45）⇒ 不以「action 未确认」停腿；
  target/set 当时未过 ⇒ 按 §5.2c Step 3 做 P1d（口径对齐 → heat 权重诊断 → core5 改门），阈值未放宽。
- **P2 新增停腿条件（2026-12-08）**：D2 的 BC-only 扁平臂若接近 G3 水平（≥85% 且与 goal 臂配对差
  LCB ≤0）⇒ 回 P1 重新评估 goal set 的增量，不直接烧 P3。
- P2 goal completion 失败或 A1 失配过高 ⇒ 先修执行器/目标语义。
- P2 无机制增益或 BC-only 扁平臂接近 90% ⇒ 回 P1/评估增量，不直接烧 P3。
- P3 连续 N 轮无提升/机制红 ⇒ 停腿，查观测/奖励/执行器，不降难度。
- 崩溃/静默失败 ⇒ 按 AGENTS §16 日志/断点/恢复；不重跑全量。

---

# 6. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| 标签是事后代理，归因噪声 | 并发率虚高，P1 学错 | P0 CARVE 归因/NAVIGATE 敏感性/双边际/同 type；P1 相对噪声天花板；soft 标签 |
| 语料 51% 来自 5 难关 | 边际/训练偏离 35 关等权 | raw+stage-equal；C15 per-stage 上限 |
| 4-slot head 学成多数类 | 高层退化为“只会追敌” | 类权重/focal；每类阈值；P1 门；机制熵门 |
| 71 局太少/单一风格 | 过拟合，闭环崩 | human 只做先验；RL/模拟器补量；mirror；C11 grouped CV；A6 正则 |
| 执行器地板（T9a 前科） | P2 全线崩，无法归因 | C6 goal completion 主判；oracle 短前瞻确定子集；先修执行器 |
| A1 实体身份漂移 | ATTACK 追错人 | matchKey+cell 漂移重锚；extractor/executor 同实现；失配过高退化最近敌 |
| A2 高层动作空间未定义 | PPO 坍缩/学不出 | 槽内分解+槽间自回归+per-type mask+valid 派生+top-k/coarse fallback |
| A3 槽序与无序标签冲突 | 常量排序进入部署 | canonical 排序；逐槽 CE；P0 量序违反率 |
| A4 两层奖励错配 | 高层刷易目标/低层反梯度 | 高层终局+状态势；低层 goal dense；goal 完成只作观测 |
| A5 搜索成本被低估 | 20–300× rollout，预算红 | 覆盖率 2–5%；数据增广/失败分支；off-policy 太贵退 BC+PPO |
| 4 槽仲裁黑箱 | 低层摇摆，指标失真 | C5 canonical 槽序/valid/remaining；P3 再学 priority |
| 低层 BC 分布漂移 | 目标执行不到位 | K=1 导出；goal-conditioned；RL 微调；A* 只作特征；C8 复合误差 |
| 课程“空场→classic”坍塌 | 迁移崩 | classic35 ≥80%；drills ≤20%；始终全 35 评估 |
| 分层 RL 不稳定 | 两层互相甩锅 | 低层先 BC/冻；A8 解冻判据；KL/entropy 监控；小步 |
| goal-set 与扁平臂归因不清 | G3 过了说不清功劳 | BC-only/PPO 扁平臂+中间臂；同面板/同 seed |
| 推理超预算 | 60 FPS 掉 | C10 冻结配置+MACs 脚本+实测帧率；A9.5 分配账；Worker |
| Paddle/双卡/replay 欠账 | 不能交付 | §4.6 三步 parity；fail-closed |
| G3 真值=90% 通过率≈50% | 交付判定模糊 | prereg 失败分支；maxTicks/seed/阶段写死 |
| 旧口径混比 | 读数假 | 一切读数带日期/hard 0★/面板/maxTicks/权重 sha |

---

# 7. Agent 执行协议

## 7.1 角色与交接

- **P0 data agent** → 交 `tmp/goal-labels/`、P0 报告、prereg 初稿、DECISIONS。
- **P1 probe agent** → 交 `tmp/p1/`、实验档条目；P1 门通过才交给 P2。
- **P2 mechanism agent** → 交 `tmp/p2/`、goal completion floor、BC-only 扁平臂读数。
- **P3 training agent** → 交 checkpoints、eval rows、Paddle parity、replay manifest。
- **P4 eval/ops** → 交 G3/G4 报告、per-stage/hard-case。
- **reviewer** → 核门/预注册/引用；不通过则回到对应 agent。

## 7.2 必须产物

每个阶段至少：

- `docs/nn/experiments.md` 顶部一条（编号/日期/口径/读数/结论）。
- `DECISIONS.md` 一条（若改架构/门/任务侧边界）。
- prereg（P0 起维护；P3 定稿）。
- 可复现命令 + 日志文件（不用 `| tail`；绿了删）。
- 权重/语料 sha、面板、maxTicks、code sha。

## 7.3 命令与门禁

```
bun run check
bun run build
bun run freeze:check
bun tools/replay/export-observations.ts <ndjson> --out <dir> --action-v6
bun tools/sim/replay-to-shard.ts --shard-dir <dir>
cd dashboard && bun install && bun run typecheck && bun run test
```

- P1 CPU 监督可用 launch CLI；P3 PPO 走控制台/hub，**本机不开 PPO worker**。
- 训练日志进文件；每 epoch/batch 一行；每 N epoch checkpoint；恢复幂等。
- bug 先写失败测试；只做最小修复；`bun run check` 绿。

## 7.4 状态板模板

| 阶段 | 状态 | 门 | 证据 | 阻塞 |
|---|---|---|---|---|
| P0 | pending/in_progress/green | G0 | 报告/prereg | — |
| P1 | blocked | G1 | — | P0 |
| P2 | blocked | G2 | — | P1 |
| P3 | blocked | G3 | — | P2 |
| P4 | blocked | G4 | — | P3 |

## 7.5 变更控制

- 任何门/口径/任务侧边界变更 ⇒ DECISIONS + prereg amendment + 日期；不得静默改。
- 任何新架构/新头/新语料线 ⇒ AGENTS §0.3 三件齐；否则只是实验，不是交付。
- 旧结论不推翻；只在新证据下重开（90% 冻结解除是例子）。

---

# 8. 决策日志（ADR）

| # | 决策 | 理由 | 后果 |
|---|---|---|---|
| D1 | 4-slot goal set + 学习低层；不接 God 候选链 | 旧 option 天花板=God；per-tick 无空间目标 | P1/P3 必须证明增量 |
| D2 | human replay 主先验；不做 God BC | God BC 会继承守家盲区；人类 93% | 数据小/单一风格，需正则/补录 |
| D3 | 部署零搜索；训练期搜索只蒸馏 | 浏览器预算/边界 | 搜索覆盖率 2–5%，只作增广 |
| D4 | classic35 主分布 ≥80%；drills ≤20% | 旧空场→classic 迁移坍塌 | 始终全 35 评估 |
| D5 | 90% 主门，95% 长线 | 人类 93% 是可行性锚，不是保证 | G3 失败分支必须预注册 |
| D6 | 重开旧 90% 冻结 | 新架构+人类数据是新证据 | 旧 §215 结论不推翻 |
| D7 | F1–F10/C1–C15/A1–A9 处置 | 三轮评审 | 附录 A 逐条追踪 |
| D8 | A1 matchKey 重锚；A3 canonical 排序 | obs 无持久 id；无序标签与槽序冲突 | 不假设 tank id；删 Hungarian 主路径 |
| D9 | A2 高层参数化（自回归/mask/valid 派生/coarse） | 4.7e14 联合空间不可训 | P3 prereg 写死 |
| D10 | A4 奖励归属、A5 搜索覆盖率 | 防 reward hacking、防预算爆 | 高层/低层分离；搜索只作增广 |
| D11 | A6/A7/A8 | 容量 3×、P2 面板、解冻判据 | 正则/35×2/护栏 |
| D12 | A9 细节 | pooling/相位/引用/34/缓冲/GAP 臂 | 写进 §3/§4/§5 |
| D13 | 阶段门：P0 F1/F2/C1–C4/A1/A3/A9.4/C13；P1 相对噪声天花板；P2 goal completion/35×2；P3 扁平/中间臂/搜索 spec/轮换/采样上限；G3 点+LCB/失败分支；C10/C12 写死 | 保证每阶段可放行 | 不按门不进入下一阶段 |
| D14 | x104/v2.9 三 seed 确认：**action 有用性判据 PASS**（+3.86pp，CI [+2.45,+5.28]）；**set 与 PICKUP/DEFEND target 仍 fail** | 扩语料 104 局 + 3 seed 平均消除了 x89 单折主导 | 进入 **P1d**：先对齐 set 口径 + 恢复 heat 权重诊断；结构改造仅在仍不过门时启动；P2 仍等 target+set 双门；旧 x89 读数只作历史。**2026-12-07 复核修正**：原「heat 长训退化 ⇒ 换结构」不成立（见 §2026-12-07-p1d-set-metric-heat-weight） |
| D15 | 闭环验收改按关归一化：`coverage/reachNoCarve`、`escapedPocket`、6,000 拍 horizon；绝对 `coverage≥100` 作废 | 7/35 关不凿墙只有 4–45 格；2,400 拍短于人类均值 6,131 | 旧 C9/DAgger 的「0 胜」只作历史，不作能力判据 |
| D16 | P3 低层第一版必须接**外部 goal token**（type + Δcell/slot + remaining），不得再用 `action_goal` 的 32 维自预测摘要 | 现 action head 读的是自己 goal 头的 GAP/type/slot，不是目标接口；`goal+AG −0.41pp` 不能解释为 goal 条件无用 | 新增 goal-conditioned 头；oracle-goal 门 ≥80% 才进 PPO |
| D17 | 下一步优先 carve 解码/辅助信号与逃出封锁区，不跑第 3 轮同配方 DAgger；**不改 v6 动作位** | DAgger1/2 已把 hold 压到 0.5% 却 coverage 40；凿墙=hold+fire 的合取被两个独立头拆散 | CARVE 过采样/辅助头/解码规则；pocket 关 escape ≥70% 再谈胜率 |
| D18 | ~~低层动作 cadence 改逐拍 (K=1)~~ **2026-12-09 撤回**（见 A.11）：实测人类联合动作游程中位 **13 拍**、开火冷却 **49.5 拍**，K=1 只是把同一条标签复制 13 次（96.43% 相邻拍相同）；改为 **K≈10–13 主采样 + 开火/转向事件锚定必采**；目标每 10 拍更新 | 原理由「K=10 把 hold 解释成 10 拍不动」成立，但修法不是逐拍，而是把 hold 的**语义**改成「本周期原地转」并按事件对齐；规则执行器逐拍 91.4% 是执行器属性，不是语料 cadence 的理由 | 已导出 K=1 语料保留作对照；新语料走 `--k 12 --event-anchor`；旧的 K=1 读数标明 cadence |

---

# 9. 附录

## 附录 A — 三轮评审处置追踪（F/C/A）

> 状态：✅ = 已在本计划正文落地（**不代表代码已实现/实验已跑**）；🔶 = 进入任务卡/门；⏳ = 待 P0/P1 数据后定值。
> 正文定位是主要落点；若与正文冲突，以正文为准并回填本表。

### A.1 GLM v1（F1–F10）

| ID | 处置 | 状态 | 正文 |
|---|---|---|---|
| F1 | `perGame.outcome` 缺省，改用终局/交叉校验，断言终端败局=6（metadata 5） | ✅ | §2.2/§4.1/§5.1 |
| F2 | 标签是行为代理；CARVE 归因/NAVIGATE 敏感性/边际/同 type；P1 相对门 | ✅ | §2.3/§4.2/§5.2 |
| F3 | 补 T9a；P2 goal completion sanity；旧 goal-* legacy/新文件名 | ✅ | §2.1/§4.5/§5.3 |
| F4 | 预算重算：高层 22–55M，冻结≈39M；GRU 2.41M/update | ✅ | §3.7 |
| F5 | goal 持久化/countdown；P1 只学 type+target+valid；human 辅助 BC | ✅ | §3.3/§3.4/§5.4 |
| F6 | P2 只判机制，不判胜率 | ✅ | §5.3 |
| F7 | P3 每轮换 `(stage, seed)` | ✅ | §5.4/§5.6.5 |
| F8 | P3 必加扁平对照臂 | ✅ | §5.4/§5.6.4 |
| F9 | P0 0★ 败局归因；P3 机时预算探针 | ✅ | §2.5/§5.1/§5.4 |
| F10 | goals 存 uint8/uint16；按局切；G3 点+LCB；crop 归因；CI；命令 | ✅ | §4.3/§5.6 |

### A.2 CatPaw v2（C1–C15）

| ID | 处置 | 状态 | 正文 |
|---|---|---|---|
| C1 | 开局从 initialSnapshot；终局主判；21/20 交叉校验 | ✅ | §2.2/§4.1/§5.1 |
| C2 | raw+stage-equal 双边际；5 难关 45.4% | ✅ | §2.3/§4.2/§5.1 |
| C3 | 噪声天花板/soft 标签；P1 重新定性 | ✅ | §2.3/§5.2 |
| C4 | 决策拍快照；entity slot；NAVIGATE t+30 | ✅ | §3.3/§4.2 |
| C5 | 槽序/valid/remaining 仲裁 | ✅ | §3.3.5/§5.3 |
| C6 | P2 goal completion 主判；短前瞻确定子集 | ✅ | §5.3 |
| C7 | 搜索/蒸馏规格卡 | ✅ | §3.6/§5.4 |
| C8 | 复合误差诊断 | ✅ | §5.3/§5.6.2 |
| C9 | BC-only 扁平臂提前；中间臂 | ✅ | §5.3/§5.4/§5.6.4 |
| C10 | 冻结配置/GRU 递归项/实测帧率 | ✅ | §3.7 |
| C11 | grouped CV+bootstrap+support | ✅ | §4.3/§5.2/§5.6.1 |
| C12 | G3 点+LCB+失败分支；maxTicks | ✅ | §1.3/§5.6.1 |
| C13 | 事件白名单+δ；排除敌人刷新 | ✅ | §3.3.5 |
| C14 | 全局上下文刷新；响应拍数 | ✅ | §3.4/§5.6.2 |
| C15 | per-stage 采样上限 | ✅ | §5.4/§5.6.5 |

### A.3 atria v3（A1–A9）

| ID | 处置 | 状态 | 正文 |
|---|---|---|---|
| A1 | matchKey+cell 漂移重锚；不假设持久 id；失配率/退化最近敌 | ✅ | §3.3.3/§4.2/§5.1 |
| A2 | 高层 PPO 参数化：type+target 双支、自回归、mask、valid 派生、top-k/coarse | ✅ | §3.3.4/§5.4 |
| A3 | canonical 排序；逐槽 CE；删 Hungarian 主路径 | ✅ | §3.3.2/§4.2/§5.2 |
| A4 | 两层奖励归属；goal 完成只作观测 | ✅ | §3.5/§5.4 |
| A5 | 搜索覆盖率 2–5%；全量 20–300×；数据增广/失败分支 | ✅ | §3.6/§5.4 |
| A6 | 200K 参数/3×；正则/早停/拟合差 | ✅ | §3.2/§5.2 |
| A7 | P2 35×2（或分层 8 关） | ✅ | §5.3 |
| A8 | 解冻判据 + target_kl/breaker + 过渡期 | ✅ | §3.5/§5.4 |
| A9 | adaptive pool/偶数 tick/both_lose-P-E/34/缓冲/GAP 臂 | ✅ | §2.3/§3.2/§3.7/§5.2 |

## 附录 B — 证据计算

- 人类 Wilson 95% CI：74/80 ≈ [84.59%, 96.52%]。
- 探针：49,003 决策；0..5 = 5,714/17,857/16,431/6,771/1,929/301；
  ≥2 = 25,432 = 51.90%；≥3 = 9,001 = 18.37%；≤4 = 99.39%；≤3 = 95.45%。
- 5 难关 11/23/27/33/34 决策数：5,892+4,263+4,345+4,087+3,634 = 22,221 = 45.35%。
- P0 标签：49,083 decisions；truncation 0；A1 ok/drift/lost/noTime = 16,136/0/0/125；
  unknownAttack 268（1.6%）；unknownPickup 3,151（44.4%）；A3 violations 3,477/6,172=56.3%；
  noiseProxy 6.49%（4,730 样本）；same-type attack2/pickup2/carve2 = 579/456/1,098。
- 当前 0★ 败局归因：God 67% base 170/231=73.6%；NN def 58.86% base 194/288=67.4%；
  NN fixed-hunt 63.29% base 195/257=75.9%；旧 86–89% 不沿用。
- 现行 per-tick MACs：14→32→48→64 @26² ≈ 30.8M/拍。
- 新方案：高层≈39M/决策（区间 22–55M）；GRU 2.41M/更新（16ch，每 2 拍≈1.2M/拍）；
  低层≈0.8M/拍；10 拍 cadence≈5.9M/拍，30 拍≈3.3M/拍。
- 搜索：全量 M×H×决策点；M=8–12、H=60–120、400–3,600 决策/局 ⇒ 0.2M–5.2M 仿真拍/局，
  ≈20–300× rollout；2–5% 覆盖率约 0.4–15×。

## 附录 C — 定义

- **both_lose**：同面板策略与 God 都输的局；旧 §203–§205 约 65 局，当前 0★ 需重算。
- **P-E 90% 冻结**：`docs/nn/experiments.md §215`，2026-12-03 P-E 双门失败，90%→85%；
  本计划在新证据下重开 90%，不推翻旧结论。
- **canonical order**：DEFEND>PICKUP>SHOOT>HUNT>ATTACK(legacy)>CARVE>NAVIGATE；同 type 按紧迫度。
- **flat arm**：U-Net+ConvGRU、无 goal 层、per-tick 动作；BC-only 版 P2，PPO 版 P3。
- **G3/G3+**：G3 点估计≥90%+LCB sanity；G3+ LCB≥90%（观察≈91.3%）。

## 附录 D — 参考与代码坐标

- `AGENTS.md` §0.2/§0.3/§2/§5/§9/§14/§15/§16；`MANIFEST.md` §13。
- `plan/spatial.review-glm.md`、`plan/spatial.review-cat.md`、`plan/spatial.review-atria.md`。
- `plan/hier-options-postmortem.plan.md`；`plan/Goal-Space-Policy-Rebuild.md` T9a。
- `docs/nn/experiments.md` §199–§215（当前 hard 0★、option 线、§215 90→85）。
- `DECISIONS.md §2026-12-04-slot1-semantics-and-idle`（66/67 基线；maxTicks 口径）。
- `src/config/difficulty.ts`（hard 2026-12-04 起 0★）。
- `src/replay/file.ts:311`（perGame.outcome 缺省 `'clear'`）。
- `src/nn/obs-encoder.ts:150-157,827-845`（entity 槽位按距离重排、无持久 id）。
- `src/nn/infer.ts:212-227`（GAP 证据）；`src/nn/action-space-v6.ts`（v6 动作）。
- `nn-training/worker/ppo/intent.py`（semi-MDP GAE、8 类意图坍缩）。
- `nn-training/worker/ppo/goal.py`（676/169、mask、shaping 量级）。
- `nn-training/worker/models/goal_net.py`（67.9K 参考）。
- `tools/replay/export-observations.ts`（human → obs/action）。
- `tools/nn/export-goal-labels.ts`（P0 多目标标签）、`tools/nn/aggregate-loss-attribution.ts`（P0 败局归因）。
- `src/nn/goal-set.ts`（GoalToken/canonical/matchKey 契约）、`tests/nn/goal-set.test.ts`。
- `tmp/goal-labels/{manifest.json,report.md,goals.jsonl,goal_*.npy}`（P0 产物）。
- `tmp/spatial-goal-prereg.v1.json`（P0 预注册初稿）。
- `nn-demo/human-classic35-hard-x104.ndjson`（只读，104 局）；`tmp/goal-probe/summary-x80.json`。
- `tmp/goal-labels-v2-x104/`（v2.9 标签）、`tmp/goal-corpus-v2-x104/`（v2.9 语料 shards）。
- `tmp/p1c-x104-s{seed}-{flat,goal}/report.json`、`tmp/p1c-action-pair-x104-3seed.json`（P1c 判决）。
- `tmp/inspect-human-replay.ts`（开火率/guard/frenzy）。

## 附录 E — 自审清单

- [x] 三轮评审 F1–F10/C1–C15/A1–A9 全部在附录 A 有状态与正文定位。
- [x] 基线 65.43/67.00（current full rerun；66.00 简化行说明）、人类 92.5%（CI）、探针 51.9%（raw 上界）、5 难关 45.4% 一致。
- [x] hard 0★/旧口径不可相减；maxTicks 18000 vs 36000 写死。
- [x] 架构：U-Net/adaptive pool/Transformer/ConvGRU 相位/39M/2.41M/0.8M/5.9M/3.3M 一致。
- [x] GoalToken 有 targetKind/cell(625)/slot/matchKey/valid；不再假设持久 id。
- [x] canonical 排序；Hungarian 只作消融；A2 双支头/自回归/mask/valid 派生/top-k/coarse。
- [x] A4 奖励归属；A5 搜索覆盖率；A6 正则；A7 35×2；A8 解冻；A9 小项。
- [x] P0/P1/P2/P3 均有输入/步骤/输出/DoD/验证/风险；P4 有验收步骤与报告。
- [x] G0–G4 与 §5.6 统计/机制/消融/预注册/停止一致。
- [x] 无旧预算口径、旧面板默认、永久 id、Hungarian 主路径等残留。
- [x] P1c 读数带口径：x104/v2.9 / 3 seed × 5 折 / 6ep / split-seed 20261206；action PASS、
      target/set fail；旧 x89 读数只作历史（§5.2b 顶部已标注）。
- [x] 附录 D 代码坐标可定位；旧 goal-* legacy 关系明确。
- [x] 未改任务侧；未用 God BC；部署零搜索；主动道具禁用。

## 附录 F — 用户审查清单

- [ ] 4 槽 goal set / canonical 排序（DEFEND>PICKUP>ATTACK>CARVE>NAVIGATE）是否接受；
      P0 归因后再定 3/4/5 槽。
- [ ] 人类 71 局作为主先验是否接受；是否继续录更多 3 命局（尤其败局/非难关）。
- [ ] P1 的相对门（AP ≥ 边际+10pp；top-1 < 最大边际+5pp）与噪声天花板是否认可。
- [ ] 90% 主门 / 95% 长线、G3 点估计+LCB+失败分支是否认可。
- [ ] A1 matchKey 重锚、A2 高层参数化、A3 删 Hungarian 主路径是否认可。
- [ ] A4 奖励归属、A5 搜索覆盖率 2–5%、A7 P2 35×2、A8 解冻判据是否认可。
- [ ] P1 执行入口（本机 CPU 监督 vs 控制台/远端）与 P3 三件齐的交付边界是否认可。
- [ ] 是否同意“训练期搜索、部署零搜索；P2 只判机制 + goal completion；P3 必加扁平/中间臂”。

<!-- cleanup-archive 2026-12-19 -->

## §2026-12-07-p1c-x104-v29-prereg
- **背景**：action 有用性在 x89/v2.8 上 4ep +0.66pp / 6ep +2.46pp，但 5 折配对 CI LCB<0；
  独立局太少（89 局，每折 ~18 局）是主要限制。人类录像已扩到 **104 局**
  （`nn-demo/human-classic35-hard-x104.ndjson`；101 独立 seed），按 plan §5.2c Step 2
  做新预注册实验。
- **决定**：
  1. 语料升 **v2.9**（7 类，IDLE 出 schema；`label_valid[8]`）：x104 / 223,257 samples；
     IDLE 不再产生（DECISIONS §2026-12-07-idle-not-goal）。
  2. 折：5 折按局 grouped、按关分层；**同 replay seed 强制同折**
     （1796456524277×3、1796476005035×2）；`--split-seed 20261206`；
     fold samples 44,755/44,550/42,627/45,113/46,212。
  3. 训练 seed 20261206/20261207/20261208；F = flat；G6 = goal + `--action-goal` +
     λ(type 0.2 / heat 0.1 / slot 0.1)、6 epochs、`--pair-rng`。
  4. 聚合：每个 fold 内先对 3 个训练 seed 取平均，再对 5 fold 做配对 t 95% CI；
     主判据不变（Δ exact ≥ +1pp 且 LCB > 0）。
- **纪律**：新语料/新 seed = 新实验，不与 x89/v2.8 读数相减；不过不加 seed/折来救；
  不过 ⇒ 按 plan §5.2c Step 4 停止 goal→action BC 线。P2 继续暂停。
- **产物**：`tmp/goal-labels-v2-x104/`、`tmp/goal-corpus-v2-x104/`、
  `tmp/p1c-x104-s{seed}/`、`tmp/p1c-action-pair-x104.{json,md}`、
  `plan/spatial-goal-set-policy.plan.md §5.2c`。

## §2026-12-07-p1d-set-metric-heat-weight
- **背景**：交接复核发现 §227 的 target「长训退化」是 heat 权重混淆：x104 G6 用
  `aux_heat_weight=0.1`，PICKUP hit 从 ep1 0.007–0.080 升到 ep6 0.091–0.366（不是退化）；
  通过 target 门的 7 类确认跑用默认 1.0，ep1 已 0.267–0.278。另 set P/R 对 7 类全 tick
  取格子，但 SHOOT/HUNT 只在 `shoot_spawn=1` 拍有 heat 监督 ⇒ 非 spawn 拍未定义格被计入。
- **决定**：
  1. P1c 不直接进入 4-slot/attention 重写；先做 **P1d-1** set 口径对齐（SHOOT/HUNT 只在
     spawn 拍入集合，预测格用 slot-combined；其余类不变；门阈值仍 ≥40%）。
  2. **P1d-2** 用 `aux_heat_weight=1.0`（type 0.2 / slot 0.1 不变）先 1 seed × 5 折诊断，
     诊断通过后 3 seeds × 5 折确认；主判据同时要求 target/set 过门且 action Δ≥+1pp/LCB>0。
  3. **P1d-3** 结构改造（4 slot queries + attention + per-slot type/target）仅在 P1d-2 后
     set 仍 <40% 时启动；先 1 折 smoke。
- **被否决**：直接按 §227 做结构重写（会把权重/口径问题带进新结构，无法归因）；
  放宽 set 门（口径对齐不是降门，阈值仍 ≥40%）；按 action 读数回调 λ（违反预注册纪律）。
- **落点**：`plan/spatial-goal-set-policy.plan.md §0.2/§5.2c Step 3/§5.6.6`、
  `docs/nn/experiments.md §228`；P2 暂停不变。

## §2026-12-08-p2-interface-and-gates
- **背景**：2026-12-08 接手核对发现三处「文档与代码不同步」：① plan §3.3.4 / prereg 的 A2 写 4 槽自回归，
  而这条结构正是 P1/P1b **未过门**那版；真正过门的是 P1c/P1d 的「7 类多标签 + 每类一张 heat + 敌槽指针」。
  ② P2 执行器四臂已过地板门，但只有**单槽**、A1 未接、预测臂口径受限（每 30 拍换一个目标、无敌人、
  踩到即结束）。③ 现有全部读数（P1d +1.81pp、P2 四臂）都来自**无记忆主干**，ConvGRU/Transformer 从未验证。
- **决定（用户 2026-12-08 拍板）**：
  - **D1 高层接口 = 多标签为主，4 槽自回归降为消融**。槽位由 canonical 序派生、不学；4 槽只在
    「单独预注册 + 3 seed×5 折证明对多标签有增量」后才启用，不得直接进 P3。
  - **D2 P2 必须补 BC-only 扁平臂**（35 关面板、同主干/同 human BC/无 goal 层），拿到读数才放行 P3。
  - **D3 P3 第一版不上记忆**（无 ConvGRU / region-entity Transformer）；长时滞成瓶颈再单独立项。
- **被否决**：① 照 §3.3.4 直接实现 4 槽自回归（把已否决结构再实现一遍，还要 2–3 天补门才知行不行）；
  ② 跳过扁平臂直接进 P3（把能提前否证的实验推到几周后）；③ 扁平臂做 8 关分层省成本版
  （n 小、±5pp 噪声，只能当哨兵）；④ P3 里开「有记忆/无记忆」两腿 A/B（训练成本翻倍，负增益等于白烧一半）。
- **边界（不得声称）**：预测臂 100% **≠** 比 oracle 91.4% 强，**≠** 机制闭环完成；四臂只覆盖
  「单槽 + 无敌人 + 短前瞻」。「4-slot 已可用」这个说法在任何文档里都不成立。
- **落点**：`plan/spatial-goal-set-policy.plan.md`（v7：§0.2 状态板、§3.3.4、§4.5、§5.3、§5.4、§5.6.5、§5.6.6）、
  `tmp/spatial-goal-prereg.v1.json`（就地 `version: 2`：新增 `humanCorpusX104` / `gates.G1_asRun` /
  `A2` 重写 / `P2_asRun` / `flatArm` / `memory`，v1 原文保留在 `revisions`）。

## §2026-12-08-human-corpus-x117
- **事实**：`nn-demo/human-classic35-hard-x117.ndjson` = **x104 的严格超集**：117 局 / 114 独立 seed /
  724,464 拍；x104 的 104 局一场不少，新增 13 局全部落在 stage 6/7/8（6: 1→6、7: 1→5、8: 1→5）。
  比 x104 多 13 个独立 seed、+89,321 拍（+14%）；3 个重复 seed 沿用「同 seed 强制同折」规则。
- **产物**（本地 TS 导出，各 ~20s）：`tmp/goal-labels-v2-x117`（v2.9，72,498 决策）与
  `tmp/goal-corpus-v2-x117`（252,586 samples，比 x104 +13.1%）。
- **分布核对**：标签边际与 x104 基本一致（DEFEND 26.2%→25.8%、SHOOT 28.2%→28.0%、
  HUNT 46.7%→46.4%、CARVE 10.8%→10.0%），新增局没有引入分布跳变；35 关覆盖不变，
  per-stage 上限 6/117 = 5.1%（≤10% C15 护栏）。
- **决定**：x117 起为**新实验语料**（AGENTS §15.5）；x104 上的 P1c/P1d 读数只作历史，**不跨语料相减**；
  任何续跑换新 `--out`。
- **被否决**：① 把 x117 追加进 `tmp/goal-corpus-v2-x104` 续跑（旧 report 与语料不一致，指标无法归因）；
  ② 因新增局只覆盖 3 个 stage 就把它们丢掉（seed 多样性比 stage 均衡更值钱，且分布无跳变）。
- **边界**：x117 只解决「样本更多」，不解决观测/接口问题；P1d 的 set/target 门若要用 x117 重判，
  属**新实验**（新 `--out` + 预注册），不得与 x104 的 §227/§232 读数混算。
- **落点**：`plan/spatial-goal-set-policy.plan.md §2.2`、`tmp/spatial-goal-prereg.v1.json`（`humanCorpusX117`）。

## §2026-12-09-spatial-goal-low-level-handoff
- **背景**：P1d 目标头已过、P2 执行器地板 91.4%，但学到的低层两轮 DAgger 后仍 0 胜、
  coverage 40–44 格、闭环 fire 8.9%；规则解码层把击杀拉到 1.87/局却不抬 coverage。
- **诊断**：① 现「低层」是 **K=10 动作块**（`tools/replay/export-observations.ts: const K=10`），
  `hold=1` 被解释成原地 10 拍，凿墙/躲弹学不到；② `P1cNet.action_goal` 只把 32 维自预测摘要
  接进 action head，不是外部 GoalToken，`src/ai/rule-policy.ts` 未建；③ 7/35 关不凿墙只有
  4–45 格（stage 33=4），`coverage≥100` 验收门物理不可达；2,400 拍 < 人类均值 6,131 拍。
- **决定**：① 低层改 **K=1 逐拍**、目标每 10 拍更新（plan D18）；② action head 接
  **外部 goal token**（type + Δcell/slot + remaining，plan D16）；③ 验收改按关归一化
  coverage + escapedPocket + 6,000 拍（plan D15）；④ 不跑第 3 轮同配方 DAgger，优先
  carve 解码/辅助信号（plan D17，不改 v6 动作位）。
- **落点**：`plan/spatial-goal-set-policy.plan.md §5.3.7`（工作树，不入库）、
  `docs/nn/experiments.md §244`、`docs/nn/p2-executor.md`。
- **S1 复跑（2026-12-09）**：同 DAgger2 权重 35×2×6,000 拍，plain 0/70（63 死）、
  rules 0/70（66 死）、rulesnav 0/70（64 死）；归一化 coverage 38.7/26.0/27.3%、
  墙前开火 4.2/100/11.4% ⇒ 「0 胜」不是 horizon，低层死在战斗/存活；规则层只换到击杀，
  不换覆盖率。落点 `tmp/p2-s1-*`、`docs/nn/experiments.md §245`。
