# plan: Executor-First Curriculum — 先做执行器，再学目标，最后换 NN 执行层

> **状态：v6（2026-12-10）。三轮评审已处置（§12），其中 G-3 由用户 09:12 当面**翻案**：
> Stage 2 目标头改为**多槽并发**（不是单槽）。
> **§14 起已开工**：单目标场景目录 + 执行器跑台已落地（用户追加口径，见 §14 / `DECISIONS §2026-12-10-scenario-executor-r1`）。
> 未发训练 job、未改 Stage 2/3 任何代码。
> 上游：`plan/spatial-goal-set-policy.plan.md`（§5.3.7 / §263 / §264）· `docs/nn/experiments.md §262–§264` ·
> `DECISIONS §2026-12-09-opening-bc-v2-verdict-fail` / `§2026-12-10-executor-first-*`
> **一句话**：把规则执行器做到「给人类拆解出来的目标也能接近人类」，用它当环境把**目标头**学出来，
> 最后冻结目标头训练 **NN 执行层**。

---

## 0. 为什么换这条路线（证据，不是主张）

| 读数 | 数值 | 说明 |
|---|---|---|
| oracle 目标 + 规则执行器（6000 拍带敌，68 局） | 完成 **88.2%**、到位 **203 拍**、死 6 | 单目标执行，规则可解 |
| P1d 预测目标 + 同一执行器（同上） | 首目标 77.9%、**3,307 拍**、死 **61** | 目标可达，但「有毒且慢」 |
| 目标被下次注入顶掉 | **62%**（pe=30）/ 68%（pe=12） | 集合完成 16.3% 被 churn 污染 |
| 多槽完成 | slot0 9.9% / slot1 **3.2%** / slot2 **0/103** | 多目标整合从未发生 |
| S1 规则臂（6000 拍，70 局） | 0 胜、击杀 1.70、coverage 26.0%、死 66/70 | 规则会打，但活不下来 |
| S2 goal_cond 低层（**oracle 目标**，x117 全量） | completion **41.2% / 38.2%**（门 ≥80） | 执行层地板，不是「冻结头训执行」的读数 |
| opening-BC v2（§263） | 离线转场拍 hold_on 0.08–0.10；闭环 1 格 | 逐拍 BC 学不出起步 |
| S3′ 三路（§260–262） | 全 FAIL | 锁存/开关/权重都不是解 |

**v4 新增的三条事实**（gemini 评审核查，我已复核）：

| 事实 | 数值 | 影响 |
|---|---|---|
| 人类 x121 局长 | min 1,163 / **p50 6,050** / mean 6,190 / max 10,855；**68/121（56.2%）> 6,000 拍**；`killCount` 均值 19.55（114/121 清完 20 敌） | 6,000 拍面板会砍掉过半人类局的后半程 ⇒ 改 **12,000 拍**（§6） |
| opening-BC 权重架构 | `arch.kind = p1c-unet-paddle`（`UNetTrunk`）；`src/nn`/`worker`/`trainer`/`remote` 里 `UNet` **0 命中**（生产栈全是 ConvMixer） | Stage 3 的 UNet 暖启要**先建 3a 基建**（§5） |
| `potential()` 作用域 | `-basePressure` 只在距基地 **≤12 格**的活敌上非零；威胁圈外 `ΔΦ ≡ 0` | `GOAL_SHAPING_MULT` 在非威胁期无差异化信号 ⇒ 必须补 `SWITCH_COST` + 类型熵（§4.2） |

⇒ **三个结论**：
1. **单目标执行对规则是简单的**（88.2%），**长局存活 + 多目标整合对规则不是**（66–61/68 死、多槽空转）；
2. **选择层现在不可测**：62% 的目标被顶掉，token 里没有代价/紧迫度，学也没有抓手；
3. 死亡归因**未分解**：oracle 流死 6、P1d 流死 61 ⇒ 「无 dodge」与「目标把坦克按在火线上」是**共同必要条件**，
   效应量待 §2 探针测。

⇒ 因此**冻结任何部件去训另一部件都拿不到好结果**（已实测：S2 在 oracle 目标上 41.2%；
opening-BC 冻死目标只学开局 = 1 格）。本 plan 的顺序是：**先把「环境」做扎实，再学策略。**

> **§0.3 三件齐（继承上游）**：Stage 2/3 属新架构交付，硬性包含 ① GPU 双卡 ② Paddle + CUDA 双框架
> ③ `corpus_fmt='replay'` 语料线。**③ 不是待办**：`plan/replay-corpus.plan.md` 已封口（2026-11-18，
> 判据 C PASS、lazy 已切生产缺省），但**它只支持 per-tick / intent / option-low 三条腿**，
> goal/goal_cond 需五处实改（§4.1）。

## 1. 结构总览

```
Stage 0  前置缺口（零训练）: G1 dodge 接入 + 双流探针 · G2 集合口径并报 · G3 人类目标回放器 · G4 受击计量
  └ 依赖：G1 的**探针**需要 G3（人类目标流）+ G4（hitsTaken）+ dodge 接入三者都在。顺序 =
    dodge 接入（可与 G3/G4 并行）→ G3 → G4 → **探针**。「接入」与「探针」是两步。
Stage 1  执行器对齐人类目标（规则，零训练；**含「主+副双目标并发执行」**）⇒ 产出「执行器能力矩阵」
Stage 2a 目标头基建（采集器 + 单槽 A2 头 + PPO + 课程解冻 + Paddle + 双卡 + goal 模式 replay 线）
Stage 2b 目标头训练（规则执行器当环境；单槽）
Stage 3a NN 执行层基建（UNet + goal_cond：双框架模型 + value 头 + PPO + replay 转换 + TS 推理）
Stage 3b NN 执行层训练（冻结目标头；**关闭 dodge-l0**）
```

## 2. Stage 0 — 四个前置缺口（零训练，3–4 天）

### G1 把 `dodge-l0` 接进规则执行器 + 双流探针

- **现状**：`src/nn/dodge-l0.ts` 已实现并有测试（`tests/nn/dodge-l0.test.ts`），全仓仅
  `tools/sim/export-rl-rollout.ts`、`tools/sim/record-games-video.ts` 调用；`goal-controller.ts` **零调用**。
- **接入修法（gemini P0-3 的三处工程 Bug，直接进实施清单）**：
  1. `goal-controller.ts:404-408` 的 `enteredNewCell ⇒ path.shift()` 会在 dodge 横移一格时**丢掉没走的那一步**
     ⇒ 改为「仅当新格 == `lastCell + path[0]` 才 shift，否则触发重规划」；
  2. dodge 成功执行时清 `replanTimer = 0`、`heldDir = null`、`heldTicks = 0`；
  3. **感知转向冷却**（`turnCooldownMs = 200ms ≈ 12 拍`，`SimulationCombat.ts:122`，对所有移动坦克每拍生效）：
     dodge 目标方向若落在冷却窗口内，强行转向会被引擎整条回退并置 `moving = false`（= 把坦克钉在弹道中央）
     ⇒ 冷却内退化为「继续前进 / 沿弹道后退」，不强行横移；
  4. `tools/sim/goal-floor.ts:598` 的 `replanEvery: 10000` 恢复 **30**，并在 dodge 触发时清零。
- **探针（D1：先量再定）**：跑**双流探针**，**每流 n = 判决面板局数（x121 = 121 局）**，seed 照抄人类：
  | 流 | 基线 | 用途 |
  |---|---:|---|
  | oracle 可达格（中性目标，6–12 格） | 6/68 = 0.09 局 | 执行器自有死亡底线 |
  | 人类目标流（G3） | **必须补跑「无 dodge」配对零点**（P2-2） | 真实场景，G1 主判面 |
  只量不算门；**阈值在探针读数后写进预注册**。统计：n=121，按局 SE ≈ 0.05/局，同 (stage,seed) 配对差 + LCB，
  同时报「按局」「按关分层」。
- **Kill-switch**：dodge 使完成率掉 >3pp 或人类流受击无改善 ⇒ 停，先查覆盖触发条件（`≤6 格弹道`阈值、
  是否只覆盖移动轴），不加别的规则遮掩。

### G2 集合指标的报表约定（不是缺口，原是口径误述）

- **现状**：`goal-floor.ts:2068-2070` 已有三口径；v2 的 `completion_closed` 与代码 `completionOfClosed`
  **语义相反**（后者分母**含** superseded）。
- **命名对齐 + 判门主体**：
  | 名字 | 公式 | 用途 |
  |---|---|---|
  | `completion_incl_kill`（= 代码 `completionInclKillRate`） | (完成+击杀)/**新目标总数**（含顶掉、含未结算） | **判门主体** |
  | `completion_of_closed`（= 代码 `completionOfClosed`） | (完成+击杀)/已结算（**含**顶掉） | 诊断 |
  | `completion_excl_churn`（新名） | 分母去掉顶掉 | **只报不判** |
- **门**：报告必出三个完成率 + 顶掉率 + 不可达率；**判门只用 `completion_incl_kill`**；顶掉率独立上限
  （初值 ≤30%，探针后定）。

### G3 人类目标回放器（把 121 局拆解出来的目标喂给执行器）

- **输入**：`tmp/goal-labels-v2-x121`（**尚不存在，须先生成**：`export-goal-labels-v2.ts`，121 局 0 desync）。
- **采样**：目标签名变化点（锚点并集）∪ K=12 补洞，不用 12 拍均匀网格（§256）。
- **三处坐标/实体断层（gemini P0-2，必做）**：
  1. **26×26 → 25×25 可覆盖顶点映射**：标签 `target.{col,row}` 在 26 网格（实测首行 `row=25`），
     而 `GoalToken.cell` 是 **25×25 合法顶点（0..624）** ⇒ 直接 `row*25+col` 会静默错位、`row=25` 被判 unreachable。
     映射：在 `{col-1,col} × {row-1,row} ∩ [0,24]²` 里挑能 2×2 覆盖且无硬障碍的顶点（同 `tankCanCoverCell` 语义）；
     无解 ⇒ 记 `unmappable`，**不注入**。
  2. **实体目标不许用 `targetEnemyId`**：标签只有 `targetEnemyId`（无 `matchKey/slot`），而执行器世界一旦与人类局
     分叉，`genId()` 立刻错位 ⇒ 必须**重放人类局该拍**提取 `(tier, bonus, centerCell26)` 现场构造 `matchKey` + `slot`
     （与 A1 同一打包口，`goal-set.ts:102`）。
  3. **空标签与 FREEZE**：x117 实测 **11.0% 的拍 `labels` 为空**（最长连续 500 拍）；`FREEZE` 是
     `freezeTimer > 0` 的 10 秒清场期（不是「去捡道具」，捡道具已归 PICKUP）⇒ 空集拍**沿用上一有效目标集**
     （不主动清空成 HOLD）；FREEZE 拍按 §4.2 的「冰冻期」处理，**不映射 HOLD**。
- **门**：5 关（0 开阔 / 4 迷宫 / 11 走廊 / 23 砖迷宫 / 33 封锁盒）跑通；前 2,000 拍失配率 <15%；
  同 (stage, seed) 双跑逐字节一致；`unmappable` 单列报。

### G4 受击计量（Q3 的第三门需要它，现在不存在）

- **现状**：`Tank.hitCount` 是渲染装饰（`SimulationCombat.ts:653` 的 `Math.min(...,4)`）；真实伤害走事件
  `player_hit` / `player_damage{damage}`。
- **做法**：面板侧订阅两事件计 `hitsTaken` / `damageTaken`，跨复活累计；**并算 `hitsPer1kAliveTicks`**
  （每千存活拍受击率，防「死得早 ⇒ 受击少」的倒挂，G-5）。人类侧用 `verify-replay` 的确定性重放数同一指标。
- **门**：同 (stage, seed) 重放两遍 `hitsTaken` 相同；人类 121 局全部可重放（失配 0）。

## 3. Stage 1 — 执行器对齐人类目标（规则，零训练，4–6 天）

- **面板**：判决面板 `panel-x<N>`（x121），**12,000 拍**；决策点目标流来自 G3；先 5 关，再全量。
- **判据**：
  0. **人类锚（Stage 0 先量）**：人类自拆目标在 4 类上的**自身达成率**。80% 这条门只有在「锚 ≥80%」时才是
     「接近人类」；锚 <80% ⇒ 门改「≥ 锚 − 5pp」并写进预注册。
  1. **目标完成率 ≥ 80%**——硬判**可执行的 4 类**：`PICKUP(3)/DEFEND(1)/SHOOT(7)/HUNT(8)`
     （`TYPE_MAP=[3,5,1,6,4,7,8]`）。`FREEZE` **不判**（阶段，不是目标）；`NAVIGATE/CARVE` 标签弱（44.4%/57.0%）只报。
  2. **空间目标的 `time-to-goal` ≤ 1.5×**：只对「靠位移完成」的目标算（`PICKUP` 与需要位移的 `DEFEND` 到达段），
     且 `dist_BFS ≥ 3`（`<3` 剔除，避免除零/短路径放大）；分母 `t_BFS` 用**带砖代价**的期望拍数
     （格数 × 16px/speed + 破砖层数 × 单层常量），不是纯无障碍 BFS。
  3. **`SHOOT/HUNT` 改用「注入 → 首次命中/击杀的拍数」**（ticks-to-hit / ticks-to-kill），与 `t_BFS` 解耦。
  4. **受击：`hitsPer1kAliveTicks` ≤ 1.5×人类**（主）；`hitsTaken` 总数与掉命数并报。
  5. 失配率（`invalid+stalled+targetGone+unmappable`）≤10% —— **只报不作门**（量的是世界发散）。
- **新增能力（G-3 翻案的直接前提）：双目标并发执行**。规则执行器必须能同时跑「主目标 + 副目标」
  （例：`NAVIGATE` 去 A 的同时 `SHOOT` 打 B；或 `SHOOT` 站定打靶时 `PICKUP` 顺路）。没有这个载体，
  Stage 2 的多槽输出无处落地。判据：同一 (stage,seed) 下「主目标完成率不因挂副目标掉 >3pp」，
  副目标单独报完成率（`secondary_completion`），**不作门**。
- **不作门**：死亡数、击杀数；**冰冻期**（含早期/后期两段）的完成/受击/目标组合单列诊断。
- **统计**：判据面板 n=121；**按局配对差 + LCB 主判**，**按关分层均值作护栏**（不得结构性负向回退；
  单局关不做方差推断 —— G-6 A）。
- **产出**：能力矩阵 `{goal_type × stage} → completion / mean_time / hitsPer1k / failure_class`
  （`failure_class ∈ {走不到, 走到被打死, 目标失效, 卡死}`）。**定性归档、供 Stage 2 当特征**，不作定量门
  （每格 2–3 局；archetype 5 分类尚无定义，先用 2 原型）。
- **迭代规则**：只按 `failure_class` 补规则——走不到 ⇒ 寻路/凿墙（`goal-controller.ts:786` 的 `carvePlan`）；
  走到被打死 ⇒ dodge/走位（G1）；目标失效 ⇒ 重锚/过期。**禁止**为了让数好看改判据。
- **停止条件**：连续 2 轮**全部**判据都低于各自收敛带 ⇒ 停，残余缺口写进 Stage 2 特征。
  收敛带：完成率 +5pp、`time-to-goal` −10%、`hitsPer1k` −10%（比值/计数类不许用 pp）。
- **已知口径缺陷（写死）**：执行器在首个分叉动作后即与人类局发散 ⇒ 失配率随局长增长；失配分段报
  （前 2,000 拍 / 全程），目标是绝对格/实体键。

## 4. Stage 2 — 目标头 PPO（规则执行器当环境）

### 4.1 Stage 2a：基建（5–8 天，不是「现成」）

| 项 | 现状（已核实） | 结论 |
|---|---|---|
| `export-goal-rollout.ts` | 驱动**旧 `GoalExecutor` + 9 维 `GOAL_INJECT`**，不驱动 `GoalController` | 须新采集器 |
| `MODE_PROFILES["goal"]` | `enabled=False`、`paddle_supported=False` | 须解冻 |
| `worker/ppo/goal.py` | 只有 676/169 热图头，无 type 双支、无实体槽 | 复用 PPO 引擎，头要换 |
| `goal_paddle.py` / `src/nn/goal-policy.ts` | **不存在** | 须新建 |
| `export-rl-rollout.ts` | **零 goal token** | Stage 3 也要新接链路 |
| `replay-to-shard.ts:486-491` | `entities.npy` **只在 `isIntent` 分支写出** | 非 intent 的 goal 语料拿不到 entities ⇒ 须改分支 |
| `replay_corpus.py::corpus_products` / `shard.py::shard_files_for` | 无 goal/goal_cond 清单项 | 须同步 |
| `train_common.py:233` | 对 `intent/option-low` **硬拒 `demo_bank/demo_coef`** | 须放行 goal 模式并实现双框架辅助 BC |

**2a 交付清单**：新采集器（`GoalController` 驱动 + **多槽 A2** 采样/mask + 事件触发）· **多槽 A2 头**
（主槽 + 副槽自回归：type 7 路 + 空间 coarse 169→fine 676 + SHOOT/HUNT 实体槽；副槽含 `none`）·
torch PPO · 课程解冻 · Paddle 双生 +
**parity 三层** · **goal 模式 replay 线五处实改**（上表）· GPU 双卡 · 接口契约冻结 + 层形状对齐表 ·
噪声规格 · `GOAL_SHAPING_MULT` / `FREEZE_MULT` 权重表。

**parity 三层（照 `replay-corpus.plan.md` 判据 C）**：① 契约层：同一参考实现 + 固定输入 ⇒
`|Δ| ≤ max(实测噪声底, 2×ulp32)`；② 钉死层：`NN_NATIVE=0` 下 obs/scalars/extra **sha256 逐字节一致**；
③ 指标层：腿间差 ~3pp（单列，不并入门）。**禁止**把跨框架逐字节当验收对象。

**工时**：replay 线**不是接线，是五处实改**（TS + Py 各端协议校验）⇒ 2a 由 v3 的 3–6 天改 **5–8 天**。

### 4.2 Stage 2b：训练（3–5 天）

- **动作空间（G-3 翻案：**多槽并发**，用户 2026-12-10 09:12 当面推翻评审 ★A）**：
  每步输出**主槽 + 副槽**两个目标（副槽可为 `none`）；自回归采样——先主槽，再以主槽为条件采副槽；
  联合 logp = 两槽 logp 之和（PPO ratio 用联合值，per-slot clip 防方差）。
  **为什么不是 4 槽**：人类语料实测并发槽数（`goal_valid` 逐拍）1 槽 ~66–83%、**2 槽 13–20%**、
  3 槽 ≤2%、4 槽 0% ⇒ **N_max=2 覆盖 ≥98% 的并发意图**；4 槽留作消融（多一次连乘采样，ratio 方差更大）。
  **副目标必须由学习产生，不是规则白名单**：监督信号 = 人类并发目标（标签脚本的 `goal_type[n,4]` /
  `goal_valid[n,4]` canonical 前 2 槽），BC 辅助 loss 直接学「该不该挂副目标、挂哪个」；
  **禁止**在执行器里写死「冰期只允许 PICKUP/CARVE 当副目标」这类规则。
  ⇒ **S5（多槽仲裁）由本阶段的多槽输出承接**，不再单独立项（§9）；`slot1` 完成率从 3.2% 起不来就
  说明策略没学会并发，这是 Stage 2 的一条硬指标。
- **承诺步**：事件触发 + **最小承诺 12 拍**；事件集：`goal_done` · `goal_invalid` · `powerup_spawn`
  （含 `lifeBucket` 跳变）· `player_hit` · `base_threat` · `freeze_start` / `freeze_end` · `idle_timeout=60`。
  **承诺期内事件入队不打断**，12 拍期满按最新世界状态**合并重选一次**；只有 `goal_done` / `goal_invalid`
  可提前打断。
- **封堵 `DEFEND` 刷 `goal_done` 漏洞（gemini P1-3）**：`DEFEND` 完成判据改为**进入 2×2 足迹并停留 ≥12 拍**，
  否则「指脚边防御格 ⇒ 每 1–2 拍解锁承诺」会把最小承诺架空。
- **奖励**：`R_event` 全表（`KILL 4.0 / BRICK_CLEAR 0.5 / PICKUP 2.0 / CLEAR_STAGE 50 / BASE_DESTROYED −50 /
  LIVES_EXHAUSTED −30 / LIFE_LOSS −5 / BASE_WALL_LOSS −3 / TIMEOUT −1`）
  + **复用 `intent-rl-reward.potential()`** 的 shaping × `GOAL_SHAPING_MULT[type]`
  （`DEFEND 1.8 / PICKUP 1.0 / SHOOT 1.0 / HUNT 1.0 / CARVE 0.6 / NAVIGATE 1.0` 初值）
  + **`SWITCH_COST 0.05`**（无产出切换罚；`potential` 在威胁圈外恒 0，没有它就只剩「12 拍到了就换」）。
  **多槽下 shaping 归属（v1 约定，写死）**：`mult = max(活跃槽的 GOAL_SHAPING_MULT × FREEZE_MULT)`，
即「只要本步挂了防守类目标，防御 shaping 就按防守算」；副槽的贡献只体现在它自己导致的
击杀/清砖/拾取事件里（事件奖励天然分得到）。**不走加权平均**（会把防守信号稀释成两槽各一半）。
**删「目标完成小额」**（上游 §3.5：完成不进回报，防刷易目标）。
- **冰冻期（用户两次修正后的口径：20 秒、可叠加、**由学习决定**、分早/晚段）**：
  `freezeTimer > 0` 期间敌人全定住，是**零风险容错窗口**；但「冰期该干什么」**不是规则说了算**：
  1. **是阶段不是目标**：`FREEZE` 不进目标类型；冰期作为特征进 obs/scalars——除 `freeze_active` 外
     **必须给 `freeze_remaining`**（剩余拍 / 归一化）。没有剩余时间，网络分不出「刚冻住」和「快解冻」。
  2. **时长 20 秒**（`POWERUP_DURATION_MS = 20000`，`constants.ts:102`），且**可叠加**
     （`SimulationPowerUps.ts:404` 是 `+=`）⇒ 剩余时间可能 >20s，阶段判定一律用归一化剩余。
  3. **早/晚两段的语义（用户给的先验，作为训练信号而非硬规则）**：
     早期（剩余 >25%）：敌人定住 ⇒ 多打敌人、多捡道具、无弹干扰下拆砖；
     后期（剩余 ≤25%）：敌人即将恢复 ⇒ 转向防守、清理基地附近敌人、回到安全位。
     这两段的**目标组合**由策略输出（主+副槽），人类并发标签是监督；
     `FREEZE_MULT = {PICKUP 1.5, CARVE 1.5, SHOOT 1.2, HUNT 1.2, DEFEND 0.4}` 只作**shaping 先验**
     （配合 `freeze_remaining` 的分段再乘：后期把 `DEFEND/HUNT` 抬回 1.0 以上），**不决定动作**，
     且允许梯度覆盖这条先验。
  4. **多目标融合在这里是刚需**：冰期最佳行为常是「移动到 X **同时**打 Y / 捡 Z」——目标层用双槽表达
     （NAVIGATE + SHOOT、NAVIGATE + PICKUP），**执行层**（Stage 3）负责边开火边移动与选开火位置。
     目标层不编码"怎么走"，只编码"同时做哪两件"。
  5. `freeze_start` / `freeze_end` 是重选事件（一开一关都要重新权衡目标组合）。
- **噪声规格（D-D）**：训练 7:3（确定性:加噪），加噪 = `p_jit`（方向抖动）/ `p_fire`（开火抖动）/
  `d_react`（反应延迟拍）/ 独立 `rng` seam；四参数在 2a 定值入 manifest。**评估一律确定性**；噪声只作稳健性；
  **P1d 基线必须在确定性评估下重测，且跑在与 Stage 2b 同款的「事件触发 + 12 拍承诺」调度下**
  （`DECISIONS §2026-12-08-cadence-sweep-neutral` 已证完成率极度依赖重选频率，不锁调度就会把「分母缩水」当 +10pp）。
- **门**：
  1. 集合完成 `completion_incl_kill` **+10pp**（同口径、同 (stage,seed) 配对差；按局 LCB 主判、按关护栏）；
  2. 首目标完成 ≥ P1d 同调度基线（注明两侧动作空间不同：P1d 只出 type+cell，A2 还有实体槽）；
  3. 死亡：配对差 + LCB（不设绝对 0.5 线）；
  4. **类型分布熵 ≥ 人类同口径熵 × 50%**（连续 2 轮不达 ⇒ 停，判坍缩）。
- **Kill-switch**：2 轮无提升 / 死亡配对上升 >0.2/局 / 熵坍缩 ⇒ 停，回 Stage 1。

## 5. Stage 3 — NN 执行层（3a 基建 3–6 天 + 3b 训练 5–7 天）

### 5.1 Stage 3a：基建（UNet + goal_cond 不在生产栈里，必须新建）

- **现状**：`opening-BC` 权重是 `p1c-unet-paddle`（`UNetTrunk`：enc0 17→24 / enc1 24→48 / enc2 48→64 / up1 / up2 /
  fc 24+46→128），而生产 PPO/推理栈（`worker/models/*`、`src/nn/infer.ts`）是 **CoordConv-ConvMixer**
  ⇒ **形状互不兼容，暖启直接失效**。
- **3a 交付**：`worker/models/` 的 UNet + `goal_cond` + value 头（torch **与 Paddle 双生**）·
  `worker/ppo/` 的 goal_cond 更新器 · rollout 采集器支持「冻结目标头 → 注入 token → 低层动作」·
  `replay-to-shard.ts` / `replay_corpus.py` 支持随 replay 重建 **goal token**（仿 option-low 的 `option_ctx.npy`）·
  **`src/nn/infer.ts` 的纯 TS UNet 运行时前向** · 层形状对齐表 · parity 三件套。
- **门**：parity 三层 + 双卡读数 + 形状对齐表（不匹配 ⇒ trunk 从头训，**禁静默 reshape**）。

### 5.2 Stage 3b：训练

- **形态**：`π(a_t | obs_t, goal_token_t)`，v6 九路动作（不加 head-split / 三开关，§262 已判死）。
- **暖启**：**只暖启 trunk，动作头重初始化**（两份旧权重都是 §263 站桩退化态）。
- **`dodge-l0`（G-4 A）**：**Stage 3 训练与部署都关闭**。理由：v6 的 `hold` 掩码在 dodge 之后按「实际执行方向」
  算，Q5 的「只记采样动作」会与掩码条件不一致；且 NN 输出 `hold=1` 时 dodge 只改方向不改 `hold`，
  坦克仍停在弹道里。安全网留给 Stage 0–2；Stage 3 自己学躲弹，用课程兜早期高死亡
  （课程从 `panel-x121` 里死亡最少的 1/3 关卡起）。
- **主判（不许回退）**：同目标头、同判决面板（12,000 拍、带敌）：NN 执行层 **≥ 规则执行层**——
  完成率、空间 `time-to-goal` / `ticks-to-hit`、`hitsPer1kAliveTicks`、死亡（配对差 + LCB）。
- **过此才谈「超越人类」**：同关同 seed 下 `killCount ≥ 人类均值（19.55）`、通关率提升、`playTime` 不劣化。
  人类基线只报数，不进 DoD（AGENTS §0.2）。
- **Kill-switch**：3 轮无提升 ⇒ 回 Stage 2（目标分布与执行层不匹配）。

## 6. 评测口径

- 面板：**判决面板 `panel-x<N>`（x121）× `maxTicks = 12,000`**，`decideEvery=12`，带敌人
  （100% 覆盖人类局长 max 10,855）。**Stage 1 附报「前 6,000 拍切片」**；Stage 2/3 另跑 35×4 稳健性。
- **主判 = 按局配对差 + LCB；按关分层均值作护栏**（不得结构性负向回退；单局关不做方差推断）。
- 集合指标：`completion_incl_kill`（判门）/ `completion_of_closed` / `completion_excl_churn`（只报）
  + 顶掉率 + 不可达率 + **类型分布熵**。
- 受击：`hitsPer1kAliveTicks`（主）+ `hitsTaken` 总数 + 掉命数。
- **多槽指标**：并发槽数分布（0/1/2，与人类标签同口径对比）、`slot1` 完成率（基线 3.2%）、
  冰期早/晚两段的完成率与目标组合直方图。
- 跨面板/跨语料相减禁止（AGENTS §15.5）；每数附 n 与 Wilson 区间。

### 6.1 语料可增长，判决面板必须冻结

1. 面板 = 语料**冻结切片** `panel-x<N>.json`（`panel_id / corpus_sha256 / games[{stage,seed,replay_sha}] / n /
   per_stage_counts`），从 manifest 派生，不许手抄。
2. **新增语料只进训练池**（人类 BC、G3 目标流立即生效）；统计功效增额走 `panel-x<N>-ext`，**只报不判**。
3. **换面板 = 新纪元**：新 DECISIONS + 在新面板重跑基线（规则执行器 / P1d / 上轮最优）+ 更新 golden；
   换后旧读数标「不可跨版本相减」。
4. 现状 `panel-x121`：121 局，**按关极不均**（12 关各 1 局；stage 11 有 9 局；23/27/33 各 8 局 ⇒ 4 关占 27%）
   ⇒ 主判按局、护栏按关，缺一不可。

## 7. 风险与未决

| # | 风险 | 缓解 |
|---|---|---|
| R1 | 人类标签噪声（NAV/CARVE 44.4%/57.0%；FREEZE 是阶段；11% 空标签） | 硬判只用 4 类；空标签沿用上一有效集；FREEZE 走冰期设计（§4.2） |
| R2 | 能力矩阵过拟合面板 | 未见 seed 复核；定性归档，不进定量门；先 2 原型 |
| R3 | 676 路 + 实体槽样本效率 | **G-3 单槽**；coarse 169 先行；top-k；mask 先行 |
| R4 | 目标头过拟合规则执行器 | 7:3 噪声；Stage 3 主判「NN ≥ 规则」当回退线；回环补一轮 |
| R5 | 121 局只覆盖 classic35/hard | 跨难度不写入门 |
| R6 | 规则加规则 → 组合爆炸 | 每轮只按 failure_class 补一类，回归绿 |
| R7 | 世界发散使 time/失配失真 | BFS 归一（带砖代价）；失配分段报；绝对格/实体键 |
| R8 | 面板分布不均 | 主判按局配对 LCB + 按关护栏 |
| R9 | Stage 2 基建被低估 | 2a/2b 分开；2a 未完成不开 2b；replay 五处实改已计入 |
| R10 | Stage 3a 与 ConvMixer 双栈并行维护 | 3a 单独立项；若双栈维护成本 > 收益，下一纪元评估「ConvMixer + goal token」替换 |
| R11 | G3 坐标/实体断层（26↔25、id 漂移） | 映射规则 + `matchKey` 重建 + `unmappable` 单列 |
| R12 | dodge × 转向冷却的物理碰撞 | 冷却感知 + `path.shift` 修正 + `replan` 30 |

## 8. 成本与顺序

| 阶段 | 内容 | 预估 |
|---|---|---|
| Stage 0 | G1（含 3 处 Bug 修）+ G2 · G3（含 x121 标签）· G4 · 双流探针 | 3–4 天 |
| Stage 1 | 5 关调通 → 121 局全量（12k 拍），两轮迭代 + 能力矩阵 + **双目标并发执行** | 5–7 天 |
| Stage 2a | 单槽 A2 + 采集器 + PPO + 课程解冻 + Paddle + 双卡 + goal 模式 replay 五处实改 | 5–8 天 |
| Stage 2b | 目标头训练（**多槽**，样本效率低于单槽） | 4–6 天 |
| Stage 3a | UNet + goal_cond 基建（双框架 + value 头 + PPO + replay token + TS 推理） | 3–6 天 |
| Stage 3b | NN 执行层训练（关 dodge） | 5–7 天 |
| 回环 | Stage 3 早期 ckpt 反哺 Stage 2 采样池，补一轮微调 | +5 天（**全 plan 上限 1 次**） |

总账 **5–7 周**（多槽 + 双目标执行器各加约 1 天）。
吞吐：本机 v1 口径 68 局 × 6,000 拍 / 30 s ≈ 13.6k 拍/秒/进程（示例）；**换 GoalController + 目标头前向后必须重测**，
且 12,000 拍面板的仿真时长翻倍（早死局不翻）。GPU 卡时：Stage 2b/3b 首轮实测后回填。

## 9. 与旧路线的关系

- **暂停** `spatial-goal-set-policy` 的 **S4**（执行层 PPO on 冻结 P1d 头）：冻结件 41% 完成（oracle 口径）
  + 62% churn，训出来无处申诉。改由本 plan Stage 3 承接。
- **S1（口径）** 并入 §6；**S5（多槽仲裁）**：G-3 翻案为多槽 ⇒ **S5 被 Stage 2 的多槽输出直接承接**，
  不再单独立项；「低槽顺路执行」由 Stage 1 的双目标执行器提供载体；**S6（payload 对齐）** 并入 G3 映射。
- **不参加**：DAgger 第三轮、head-split/三开关复跑、逐拍 BC 任何变体（§263 已判死）。

## 10. 已拍板

| # | 问题 | 决定 | 来源 |
|---|---|---|---|
| Q1 | 承诺步 | 事件触发 + 最小承诺 12 拍；事件入队、期满合并重选 | 用户 + 前两轮评审 |
| Q2 | Stage 2 动执行器？ | 全冻结，只做噪声扰动 | 用户 |
| Q3 | Stage 1 门槛 | 完成 ≥80%（4 类）· 空间 time ≤1.5× · `hitsPer1k` ≤1.5×人类 | 用户 + gemini 修正 |
| Q4 | God-AI 轨迹 | 完全不用 | 用户 |
| Q5 | dodge 记账 | Stage 0–2 视为环境动力学（记采样动作 + logp + `dodgeOverride`）；**Stage 3 直接关 dodge**（G-4 A），Q5 不再适用 | AI + gemini 收敛 |
| G-1 | Stage 3 主干 | **UNet + goal_cond，增设 3a 基建（3–6 天）**，双框架 + TS 推理 | 用户（★A） |
| G-2 | 面板拍数 | **12,000 拍**（覆盖 max 10,855）；Stage 1 附报前 6,000 切片 | 用户（★A） |
| G-3 | Stage 2 动作空间 | ~~单槽~~ ⇒ **多槽并发（N_max=2，主+副槽，副槽可为 none）**；副目标由学习产生；S5 由多槽承接 | **用户 09:12 翻案**（原 ★A 作废） |
| G-4 | Stage 3 的 dodge | **训练与部署都关**（安全网只在 Stage 0–2） | 用户（★A） |
| G-5 | FREEZE 语义 / 受击口径 | FREEZE 是**阶段**不是目标（冰期激进设计见 §4.2）；受击主判 `hitsPer1kAliveTicks` | 用户（★ + 追加要求） |
| G-6 | 两套汇总谁判门 | **按局配对差 + LCB 主判**；按关分层作护栏 | 用户（★A） |
| G-7 | 冰冻期时长 | **20 秒**（`POWERUP_DURATION_MS=20000`），且 `+=` 可叠加；阶段判定用归一化剩余 | 用户 09:12 修正 |
| G-8 | 冰期目标组合由谁决定 | **由学习决定**（主+副槽），人类并发标签监督；`FREEZE_MULT` 只作 shaping 先验 | 用户 09:12 修正 |

## 11. 本 plan 的可证伪点

1. Stage 0 双流探针里 dodge 对人类流受击**无显著下降**（配对差 CI 含 0）⇒「规则执行器的存活假设」不成立，
   路线重心转向目标层时序改造（不是「路线作废」）。
2. Stage 2 同执行器下 `completion_incl_kill` 涨不上 10pp ⇒ **候选诊断**：① 瓶颈不在选择层；② 头容量/样本效率；
   ③ 奖励坍缩（看类型熵）；④ 动作空间在预算内学不动。**甄别**：固定目标分布只看时序误差 / 关掉实体槽 / 熵曲线三联。
3. Stage 3 NN 打不过规则执行层 ⇒ **候选诊断**：观测/动作表示不足 / trunk 暖启不匹配 / 目标分布错位。
   先做形状对齐表与同目标逐局配对再下结论。
4. **多槽若学不出并发**（`slot1` 完成率 ≤5% 且并发槽数分布塌成 0/1）⇒ 多槽是「纸面特性」：回退到
   单槽 + 执行器顺路（S5 规则版），并把「并发」列为 Stage 3 的观测目标而非 Stage 2 能力。
5. **3a 若使「UNet + ConvMixer」双栈维护成本 > 收益**（判据：3b 门过后两栈 bugfix 工时占比）⇒ 下一纪元评估
   「ConvMixer + goal token」替换 UNet（G-1 A 的已知代价）。

## 12. 评审处置追踪

### 12.1 ink（`review-ink.md`）→ v2

| 评审项 | 结论 | 处置 |
|---|---|---|
| P0-1 G1 归因被自己的证据表反驳 | **接受** | §0 结论 3 改为「共同必要条件、效应量未测」；§2-G1 改双流探针，阈值后置 |
| P0-2 0.5/局未校准 + §3/§11 一软一硬 | **接受** | D2：Stage 1 不作门；Stage 2/3 配对差+LCB；§11.1 删「作废」 |
| P0-3 Stage 2 不是「现成」 | **接受（已逐条核实）** | §4.1 列基建缺口 + 2a/2b 拆分 |
| P0-4 「早期 NN」不存在 | **接受** | 6:3:1 → 7:3；Stage 3 ckpt 后补一轮 |
| P1-1 完成小额奖励冲突 | **接受** | §4.2 删除；奖励表补全 9 项 |
| P1-2 去 churn 单独作门可被粘性 hack | **接受** | G2 双口径并报 + 顶掉率上限 |
| P1-3 12 拍网格 vs 锚点采样 | **接受** | G3 改「签名变化点 ∪ K=12 补洞」 |
| P1-4 n=68 功效不足 | **接受（v4 更新）** | 面板后定为 `panel-x121`（n=121）+ 配对差 + LCB；35×4 只作稳健性 |
| P1-5 time 分母 | **接受** | BFS 归一（v4 再按 gemini P1-2 细化为「带砖代价 + dist≥3」） |
| P1-6 5 类未枚举 / FREEZE 无类型 | **接受（v4 更新）** | 硬判 4 类；FREEZE 由「只报」升级为**阶段设计**（G-5） |
| P2-1..P2-6 | **接受** | 见 v2 各节 |
| Q5 建议 F3 记录法 | **不采纳** | dodge 是 `f(s,a)`；v4 进一步改为 Stage 3 关 dodge（G-4） |
| Q1 建议「12 拍 + 事件触发」 | **部分采纳** | 事件触发 + 最小承诺 12 拍 |

### 12.2 cat（`review-cat.md`）→ v3

| 评审项 | 结论 | 处置 |
|---|---|---|
| P0-1 两个完成率口径语义撞车 | **接受**（`completionOfClosed` 分母**含** superseded） | §2-G2 三口径改名，判门主体 = `completion_incl_kill` |
| P0-2 没继承 M8 意图坍缩教训 | **接受**（`intent-rl-reward.ts:46-61` 熵 0.38→0.006） | `potential()` + `GOAL_SHAPING_MULT` + 类型熵监控 |
| P0-3 parity 不可判 + replay 重复计工 | **接受** | parity 三层；replay 改「接线」（v4 再修正为**五处实改**，见 12.3） |
| P0-4 噪声规格未定义 | **接受** | 7:3 噪声四参数 + 评估确定性 + P1d 重测 |
| P1-1..P1-7 | **接受** | 停止条件/人类锚/事件交互/形状表/基线空间/诊断清单/回环上限 |
| P2 矩阵维度不一致 | **不成立** | v2 起 R2 已是 `(type × stage)` |

### 12.3 gemini（`review-gemini.md`）→ v4

| 评审项 | 结论 | 处置 |
|---|---|---|
| P0-1 UNet 与生产栈互斥、缺 3a | **接受（已核实：`arch.kind=p1c-unet-paddle`；`UNet` 在生产栈 0 命中）** | §5.1 新增 3a（3–6 天）；§8 总账 5–6 周；R10 记双栈代价 |
| P0-2 G3 三重断层 | **接受（已核实：首行 `row=25`；`cell` 域 0..624；只有 `targetEnemyId`；11% 空标签；FREEZE=`freezeTimer>0`）** | §2-G3 三步转换写死；`unmappable` 单列；空集沿用上一有效集 |
| P0-3 dodge × path.shift × 转向冷却；Q5 与 hold 头冲突 | **接受（已核实 `:404-408`、`replanEvery:10000`、`turnCooldownMs=200`）** | §2-G1 三处 Bug 写死；G-4 选「Stage 3 关 dodge」，Q5 只在 Stage 0–2 生效 |
| P0-4 A2 单槽/多槽悬空、S5 脱节 | **接受** | G-3 单槽；S5 移出前置（§9） |
| P1-1 6,000 拍 vs 人类 56.2% > 6,000 | **接受（已复核：p50 6,050 / max 10,855 / 68 局）** | G-2 改 12,000 拍；受击加 `hitsPer1kAliveTicks` |
| P1-2 time-to-goal 在 SHOOT/HUNT/砖图失真 | **接受** | §3 判据 2/3 拆分：空间目标 BFS 带砖代价且 `dist≥3`；SHOOT/HUNT 用 ticks-to-hit |
| P1-3 四处衔接坑 | **接受（4 项均核实）** | §4.1 五处实改；§4.2 `SWITCH_COST` + DEFEND 停留 12 拍 + P1d 同调度重测；`entities.npy` 分支改 |
| P1-4 两套汇总谁判门 | **接受** | G-6：按局配对 LCB 主判、按关护栏 |
| P2-1 x121 标签不在盘上 | **接受** | §13 前置项 1 |
| P2-2 G1 缺人类流无 dodge 基线 | **接受** | §2-G1 表内写死「必须补跑配对零点」 |
| P2-3 S5 排期脱节 | **接受** | §8/§9 同步（单槽 ⇒ 移出前置） |
| P2-4 `GoalController` 两处小维护 | **接受** | §2-G1 写死恢复 `replanEvery=30` + dodge 清零 |
| 「13 个关卡只有 1 局」 | **部分不成立** | 实测 **12** 关各 1 局（非 13）；其余分布一致（11 关 9 局、23/27/33 各 8 局） |

### 12.4 用户 09:12 当面修正（覆盖 gemini 的 G-3）

| 修正 | v4 写法 | v5 改为 | 依据 |
|---|---|---|---|
| 冰期副目标 | 规则白名单（`PICKUP/CARVE`） | **由策略学习输出**，人类并发标签监督 | 用户：副目标要训练 |
| 冰期内部 | 单一阶段 | **早期（多打多捡/拆砖）· 后期（防守/清基地附近敌人）**，靠 `freeze_remaining` 区分 | 用户 |
| 冰期时长 | 10 秒 | **20 秒**（`POWERUP_DURATION_MS=20000`）+ 可叠加 | 用户 + `constants.ts:102` |
| 目标槽数 | 单槽（G-3 ★A） | **多槽并发 N_max=2**（主+副），4 槽作消融 | 用户「多目标！」 |
| 并发槽数据 | — | 人类 `goal_valid` 逐拍实测 2 槽占 13–20%、3 槽 ≤2% ⇒ N_max=2 覆盖 ≥98% | 本次实测 |

## 13. 开工前置（无待批项）

1. 生成 `tmp/goal-labels-v2-x121`（`export-goal-labels-v2.ts`，121 局 0 desync）；
2. 生成 `panel-x121.json`（从语料 manifest 派生，字段见 §6.1）；
3. 在 `panel-x121` 上补跑**无 dodge 的人类目标流基线**（G1 配对零点）；
4. 2a/3a 交付时回填：噪声四参数（`p_jit/p_fire/d_react/rng`）与 GPU 卡时。

## 14. 阶段 1.0 已落地：单目标场景目录 + 执行器跑台（2026-12-10，零训练）

> 用户追加口径：把录像里「只有单个目标且人类真的完成」的片段拆出来，重放到片段起点让执行器接管，
> 从易到难打磨。**这是 §3 Stage 1 的取样基础设施**，不替代 §3 的判据面板（`panel-x121`）。

- **目录**：`tools/sim/scenario-catalog.ts` — 五类 × 三档（pickup K=3/5/7/10 · hunt N=1/2/3 ·
  shoot T=12/30/90 · navigate 距离档 · carve M=1/3/6），每段一拍 `WorldSnapshot` + 目标集 + 成功判据 +
  人类预算；`--fresh` 只清本工具产物，manifest 带 source 戳。121 局 × 12,000 拍 ⇒ 2404 个场景。
- **跑台**：`tools/sim/scenario-run.ts` — 父进程分片 + K 个**常驻** bun worker（无逐场景冷启动）；
  逐快照 `restoreWorld` → 注入单目标 → `GoalController` 接管 → 判成败；`--compare <prev>` 直接出 `Δrate`。
- **已修的口径 bug**（详见 `DECISIONS §2026-12-10-scenario-executor-r1`）：shoot 按开火拍（不是命中拍）回退、
  快照起点必须玩家在场、`entityGoal.cell` 用 25 网格、人类轨迹覆盖到片段结束拍。
- **已修的执行器 bug**：HUNT 击杀才算完成（旧版命中即弹槽）· A1 漂移窗口时间化（固定 ±2 ⇒ 排队目标必失配）·
  当面命中优先于匀速外推 · 实体目标格不可达时退邻域而非弹槽。
- **读数**（`reports/scenario-executor-20261210.md`）：pickup 94.7–95.6% · navigate 93.6% ·
  carve 92.7/74.0/62.5% · hunt 91.7/53.3/40.0% · shoot 79.8/69.9/68.2%（档位由易到难）。
  HUNT 修复配对 A/B（112 场景）：由败转胜 34 / 由胜转败 5。
- **下一轮**：hunt n03 的 `state_end`（不守基地）· shoot 无火线时的二级策略（凿穿/绕位，不是加宽预测）·
  carve 访问顺序按 A* 路径长度排。
- **shoot 开火数口径（2026-12-10 追加）**：引擎计数（`SimulationCombat.tryFire`）显示执行器窗口内
  2,341 发 = 51.1 拍/枪，已是冷却上限；换向取消 81 拍、弹数 0、先撞砖 18 发。人类 3,114 发里
  671/799 段的差额恰等于执行器窗口前那 1 发（窗口从人类首枪开始 ⇒ 首枪免费），另 40 发是狂暴弹幕。
  ⇒ **不补开火数**；shoot 的缺口是命中率（37.4% vs 60.1%），只改瞄准模型
  （`DECISIONS §2026-12-10-fire-gate-attribution`）。
- **shoot 命中率（2026-12-10 追加）**：窗口内 55% 的枪射线上没有敌人（空放，命中率 16.4%）⇒
  `BLIND_MIN_PROB=0.2` 恢复为默认（`--shoot-min 0` 复现无门臂）。对齐快照窗口：
  3,102 枪/1,324 中/42.7% → 2,015/1,391/**69.0%**，通过 425→467；旧窗口 869/37.4%→971/64.5%。
  枪数 −35% 是代价；下一轮恢复枪数只能增加**瞄准机会**（走位/凿穿/多假设拦截），不是放空枪
  （`DECISIONS §2026-12-10-shoot-empty-shot-gate`）。
- **shoot 命中数（2026-12-10 追加，用户口径反转为命中数优先）**：先修尾流——人类命中用 `hitOf`
  追到整段录像，跑台到窗口末就停；episode 后空跑 ≤120 拍（HOLD、不开火）补窗口内子弹命中，
  单项 +205…+245 中。再扫门限：**0.02 门 + 提前量门 0.8** = 2,943 枪 / **1,721 中** / 58.5% /
  通过 599（人类 3,114 / 1,871 / 60.1%）；0.03 门命中率 60.3% 已追平人类，但命中数 1,716。
  命中率已不是瓶颈：瞄准 80.6% ≈ 人类 80.1%，空放 35.4% vs 38.6%；剩余 150 中来自枪数
  （瞄准枪 1,502 vs 1,615）。`BLIND_MIN_PROB=0.02`、`LEAD_MIN_PROB=0.8` 定为默认
  （`DECISIONS §2026-12-10-hit-parity-tail-and-gate`；报告 §25）。下一轮只做「等横穿时机」模型，
  不再靠调门限/放空枪。
- **shoot 横穿时机（2026-12-10 追加）**：解析敌人矩形近边进入射线的拍 `tEnter`，减子弹飞行得应等拍
  `d`，四向取最近交会点，`d≤12` 时持火/转向，再用 `interceptTickAt(delay)` + `leadProbability` 验证；
  `--cross-wait 0` 为旧臂。A/B：1,721→**1,724**（+3，58.5→58.7%，通过 599→600，持火 23 拍）。
  **不是 150 发主杠杆**：6,810 次触发仅 23 个可等机会；剩余缺口在站位/选靶（g56 38 发死线 0 中）。
  默认开；下一步改窗口内换火线/死站位判无效（`DECISIONS §2026-12-10-crossing-timing`；报告 §26）。
- **shoot 转向开火 / 两发视野（2026-12-10 追加）**：人类 64/799 段转向开火（261/168，换向 70）；
  执行器对齐口径 229/152（66.4%），换向 53、26 段零换向。转向优势 1.2：1,724→**1,738**/59.5%/604；
  两发视野 1.25/0.9：1,738/605（命中中性、通过 +1）；距离衰减 1,728、可命中方向优先 1,722，均否决。
  **命中率已超人类，缺口是枪数 32 发与 17 次换向**；下一步多目标选靶切换，26 个零换向片段作验收集
  （`DECISIONS §2026-12-10-turnfire-two-shot`；报告 `reports/scenario-turnfire-20261210.md`）。
- **SHOOT 站定不闪避（2026-12-10 追加）**：`GOAL_SHOOT` 时跳过 dodge；shoot 1,738→**1,766**/59.6%/612，
  全类 1,570→1,577，0 死亡。64 段转向片段 231/154（66.7%）、换向 55、25 段零换向。
  g54（−15）是站位上被打死重生，g55（−16）人类 20/21 发是狂暴弹幕；下一步是站位生存/威胁选靶，
  不是距离、密度或换向权重（`DECISIONS §2026-12-10-shoot-no-dodge`）。
- **PICKUP 差距计量（2026-12-10 追加，用户口径「先算差距再打磨」）**：新增
  `tools/sim/pickup-gap.ts`——同一拍快照起跑**配对双臂**（`GoalController` vs `ReplayInput` 续播人类输入），
  自检「人类臂完成拍 == 目录人类预算」550/550 逐拍相等。
  **修判据 bug**：旧 `scenario-run` 的 pickup 判据是「道具消失」，而 `POWERUP_TIMEOUT_MS=20000` 会过期消失
  ⇒ 4× 预算下虚高 7 局（k10 99.1% vs 真实 96.8%）；改为「消失那一拍玩家足迹与道具矩形相交」。
  **读数**（550 场景 / 4× 预算）：完成 **98.4%**（1.5× 判据线 96.0%，人类锚 100% 由构造）；
  完成拍 / `t_BFS` **1.28 vs 人类 2.56**、配对耗时比 0.65 ⇒ **速度与路径效率已优于人类**；
  总接触/1k 存活拍 **1.17 vs 0.37（3.2×）**、damageTaken 5,372 vs 2,992，两臂 0 死亡 ⇒ 质量缺口在受击不在到达。
  9 例失败全部「走不到」：`oscillation` 3（2 格走廊差 0.3px 换格失败，`replanEvery` 无关）·
  `tank_blocked` 2（含生成中敌人）· `start_in_terrain` 2（船期 `boatTimer` 压水面，规划器判起点非法）·
  `expired_or_slow` 2。**已修一条**：微移探针距离改为 `player.speed`（`DECISIONS §2026-12-10-pixel-probe-equals-step`），
  pickup 97.5%→98.4%（+7 局）、shoot 逐位不变、hunt n03 −2。
  下一轮：对齐微步（到位即停）→ 坦克挡路（生成中 vs 活敌）→ 船期水面（须连运动层一起改）。
  报告 `reports/pickup-gap-20261210.md`。
- **PICKUP 走不到三类修复（2026-12-10 追加，用户「按这样做」）**：按例数依次修，每项独立 A/B。
  ① **垂直轴 snap 同口径**（主修复）：引擎 `updateMovement` 在 `attemptMove` 前把垂直轴 `snap(x|y, CELL)`，
  执行器 `stepStatus`/`pixelStepBlocked` 少建模这一步 ⇒「差 1px 未对齐」被判不可走 ⇒ 振荡
  （g61-k07：15 次反转、净位移 0；人类同局 x=96.00 直接拐上）。修后 pickup 98.4→**99.1%**、振荡 3→0。
  ② **生成中敌人**：`tankBlocksStep` 跳过 `spawnTimer>0`，但引擎 `tankHitsTank` 让它照样挡路 ⇒
  顶着空转（g67 304/304 拍，113 拍生成中）。新增 `tankBlockingStep` + 原地等落地；`spawnBlocked` 1.8→0.2。
  ③ **船期水面**：三处足迹判定认 `boatTimer`，`chooseAim` 同步 `ignoreWater`（只改规划器 = 有路走不动）；
  `start_in_terrain` 2→0。合并：pickup **99.5%**（1.5× 判据线 97.1%），全类翻转 22 胜 4 负、shoot 逐位不变。
  剩余 3 例：2 例活敌堵走廊（350HP 装甲车打不完预算，**绕行已 A/B 否决** −1.5pp）、1 例到期。
  下一轮只剩**受击 3.2×**（1.20 vs 0.37 接触/1k，合计仅 9 次接触，样本不足，需扩面板）。
  `DECISIONS §2026-12-10-goal-perp-snap-and-blockers`；报告 `reports/pickup-gap-20261210.md §6`。
- **PICKUP 顺路开火（2026-12-10 追加，用户追问「人类捡道具路上会打敌人，执行器会吗」）**：配对双臂实测
  人类 396 发瞄敌枪中 **229 发（58%）顺路打、167 发改向打**；执行器改向 **0 发**、瞄敌仅 85 发
  （全来自「被挡才打」）。实现 `opportunisticFire()`：3 格内、横向 ≤0.75 格、朝向射线通、不朝基地
  就置 `firing`，**不碰 `moveDir`**；阈值 `OPFIRE_MAX_CELLS=3`（扫描 3/5/无上限，无上限多打 276 发空枪、
  完成 −3）。瞄敌 85→119、命中 103→141；全类回归 pickup k10 +2、其余逐位不变（2 胜 0 负）、shoot 不变。
  **改向开火不采纳**（要改移动方向，同类改动已实测振荡）；留作 Stage 2/3 的行为分布目标。
  `DECISIONS §2026-12-10-opportunistic-fire-on-spatial-goals`；报告 §6.6。
- **PICKUP 顺路开火追加三试（2026-12-10，用户要求）**：① **预判开火采纳**——火线没敌人时复用
  shoot 的 `futureLeadScore`（interceptTickAt + leadProbability），不改 `moveDir`；瞄敌 132→163、
  命中 152→192、接触 1.17→1.13；全类 pickup k05 +3、k10 +4，其余逐位不变、shoot 不变。
  ② **去距离限制证伪**：26 格无上限 k10 177 / 完成 546，劣于 4 格 179 / 547，保留 4 格。
  ③ **转头并 hold 证伪**：v3 hold 契约（转向不前进）试 13/4/1 拍、每目标限 1 次、不 replan、
  不停步共 7 档，最好一档 k10 151 vs 对照 175（−11pp）。引擎里转向无法保留路径进度，
  「不换格」前提不成立 ⇒ 全部撤回，不留开关。
  `DECISIONS §2026-12-10-turnfire-rejected-and-lead-fire`；报告 §6.6。
- **PICKUP 转向开火 ②（2026-12-10 追加，用户「侧/背面也转向开火，冷却后转回」）**：
  行进途中侧/背火线出现大概率命中（`aim.shotSolution` ≥0.5、≤4 格、横向 ≤0.75 格）的敌人
  就转头开枪，保持满转向冷却（13 拍）后请求回原路径并强制重规划；转向期间跳过 dodge。
  触发再要求 `fireReady` + `turnWillCommit` + 剩余路径 ≥6 格（收尾段一次回头足以让 1× 预算局 timeout）
  + 正前方 `free` 且未被敌车挡。A/B：`scenario-run` 2,023 场景 / 1.5× **逐档逐位不变**；
  `pickup-gap` 550 场景完成 547 不变、瞄敌 163→170、命中 192→199。默认开
  （`DECISIONS §2026-12-10-turnfire-route-pickup`；报告 `reports/pickup-turnfire-20261210.md`）。
