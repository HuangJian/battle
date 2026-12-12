# Rule AI — 规则目标层 + 执行器

> 正式名称：**Rule AI**（与 `src/ai/god/` 的 **God AI** 并列）。
> 以前的口头说法「规则目标 + 执行器」「纯规则目标」「规则臂」都指本文这套东西，文档与提交信息统一用 Rule AI。

## 一句话

Rule AI 读 `World`，先定一个**有具体格子**的目标（打谁 / 守哪 / 捡哪），再让 `GoalController` 把玩家开过去并执行。
两段式：**上层目标层**（`auto-goal.ts`）与**下层执行器**（`controller.ts`）。它不训练、不搜索、不评估候选动作，
只在当前局面选一个目标；所有决策都是可解释的规则。

God AI（`src/ai/god/`）走另一条路：生成候选动作 → 打分 → 选一个。两者并列，互不 import（除只读的 `World` 契约）。

## 目录（`src/ai/rule/`）

| 文件 | 职责 |
|---|---|
| `index.ts` | 对外门面：目标枚举、`GoalController`、冰期编排、调度层 |
| `auto-goal.ts` | **上层目标层编排器**：`inferGoals(world, opts) → GoalTokenLike[]`（选主威胁 → 守位 → 拾取 → 多槽 → SHOOT） |
| `goal-threat-score.ts` | 主威胁打分：离基地近 / 裸奔弹道 / 能直射基地 / 贴身 / 残血 |
| `goal-defend.ts` | 守位三种口径：能打到威胁（缺省）/ 覆盖多威胁 / 旧口径兜底 |
| `goal-pickup.ts` | 顺路拾取（8 格内最近道具；16 格内且绕路 ≤ 6 格的也捡；freeze/bomb/fence 近处优先） |
| `goal-shoot.ts` | 站定狙击与狙击位（`shootMode='spot'/'enemy'`、对枪优势、价值排序） |
| `goal-opening.ts` | 开局哨位（`opening` 臂，缺省关） |
| `goal-base-alert.ts` | 基地威胁识别与 `mergeBaseThreat`（把能拆家的车提前） |
| `goal-geom.ts` | 共用几何：基地距离、朝北长射界、从某格能否命中 |
| `types.ts` | 目标枚举 `GOAL_*`、`GoalTokenLike`、`GoalControllerOptions`、统计 |
| `controller.ts` | **下层执行器**：`GoalController` 本体（槽序仲裁、弹槽、看门狗、重锚、开火/走路） |
| `defend-threat.ts` / `base-threat.ts` / `seal.ts` | 守位与基地威胁的几何（上层用；`controller.ts` 共用同一套口径） |
| `threat.ts` | 威胁评分、炮口覆盖、压家判定 |
| `tracking.ts` / `predict.ts` / `lead.ts` | 目标跟踪与射击预判 |
| `freeze.ts` / `dispatch.ts` | 冰期（`world.freezeTimer > 0`）的阶段编排与执行器调度 |
| `grid.ts` / `pathing.ts` / `motion.ts` / `aim.ts` / `fire-route.ts` | 几何闸门、A* 选站、微观动作、拦截射击、开火路线 |
| `tuning.ts` | 全部魔法数（改数值先看这里） |
| `goal-set.ts` | 目标槽契约与 `matchKey` 编解码（NN 语料与执行器共用） |
| `dodge-l0.ts` | L0 保命层（弹道逼近时改判移动；缺省关，`--dodge` 打开） |

调用方 import 门面：`import { GoalController, inferGoals } from '../../ai/rule'`。
（`src/nn/` 只剩策略网络与训练侧：obs / 动作空间 / 掩码 / goal 语料导出。2026-12-12 之前这套代码住在
`src/nn/goal/` 与 `src/nn/goal-controller.ts`，现在整体迁入 `src/ai/rule/`，不留兼容层。）

## 数据流

```
World ──► inferGoals(world, opts) ──► GoalTokenLike[] ──► GoalController.setGoals()
                                                            │
                                         每 tick: getMoveDirection() / isFiring()
                                                            ▼
                                                      Simulation（唯一的 World 写者）
```

- 上层每 `every` 拍（面板缺省 12）重算一次；签名不变不重注入。
- 下层执行器按 canonical 槽序执行；目标失效会弹槽。全部弹空 = `HOLD`。
- 上层与下层都不碰 `World` 以外的状态，随机只走 `world.rng`。

## 怎么跑

```bash
# 185 局整局面板（缺省配置 = 当前交付版）
bun tools/sim/human-replay/auto-goal-game.ts --out tmp/agg-x

# 单局逐拍打印
bun tools/sim/human-replay/auto-goal-game.ts --trace 52

# 阵亡现场对比（人类 vs Rule AI）
bun tools/sim/human-replay/auto-goal-death-cmp.ts --out tmp/death-cmp

# 关卡 × seed 整局评估（本机常驻 bun worker 池；--policy god --local-pool 为同口径对照臂）
bun tools/sim/eval-course-ckpt.ts --course nn-training/levels/classic35.jsonc \
    --policy rule --games 2100 --seed0 1 --jobs 8 --out tmp/rule-hard-x60.jsonl
```

`--policy rule` 走 `tools/sim/export-eval-game.ts` 的 Rule AI 分支：执行器选项与目标层参数
缺省 = 上面板缺省（`auto-goal-game-run.ts::makeCtl` / `auto-goal-game.ts` parseArgs），
每 12 拍重算 `inferGoals`、签名不变不重注入。god 臂加 `--local-pool` 后两臂同进程口径，
配对比较（CRN 同关同 seed）。

当前读数（x185，人类录像开局起跑）：**缺省（SHOOT 开）118 胜 / 185（63.8%）**，基地被拆 52，玩家命尽 10（阵亡 216 次），超时 5；
`--no-shoot`（旧缺省）125 胜 / 基地被拆 46 / 命尽 9 / 226 阵亡。对照：人类同世界 175 胜。
两条臂逐局翻转 28 进 / 35 出（McNemar p≈0.38）⇒ 整局面板上统计不可分；「人类首个 SHOOT 起接管」实验里
SHOOT 把 84 胜提到 **104 胜**（151 局，从 tick 0 起跑 101）。

### SHOOT 目标（缺省开，`--no-shoot` 关）

面板/评估缺省 = `shoot:true` + `shootMode:'enemy'` + 同目标 HUNT 副槽 + 命中 ≤12 拍 + 开局 600 拍后生效：

| 变体（185 局） | 胜 | 说明 |
|---|---:|---|
| 旧 SHOOT（spot / 无副槽） | 73 | 命中即弹槽 → 真空期 + 找狙击位 |
| + 同目标 HUNT 副槽 | 106 | 命中后自动继续追同一辆 |
| + SHOOT 粘滞（上一目标还能打就沿用） | 111 | 少一次签名抖动/清路径 |
| + 命中 ≤12 拍 | 116 | 远距「猜直线」的站定不划算 |
| + 开局 600 拍后 | **118（缺省）** | 开局先推进/清墙 |
| + 玩家离基地 ≤16 格 | 121 | 整局面板更好的 A/B 臂；接管臂会掉到 85 |

接管臂：`tmp/shoot-takeover.ts`（人类首个 SHOOT 拍把世界交给 Rule AI；缺省 = 首拍注入人类 SHOOT 目标 +
全局 SHOOT）151 局 **104 胜（68.9%）**，同快照人类 144 胜；旧行为（不注入 SHOOT）84 胜。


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


## 命名规则

- 文档与提交信息：**Rule AI**（不写「规则 AI」「规则目标+执行」）。
- 新文件名 / CLI：`rule-ai-*`；已有模块名 `auto-goal.ts`、`goal-controller` 等保留，避免无收益改名。
- 面板输出标题一律 `Rule AI`；人类臂写「人类」。
