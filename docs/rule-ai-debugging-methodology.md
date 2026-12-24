# Rule AI 调试优化方法论

> **适用范围**：用户给出一段录制回放（如 `reports/replays/*.replay`）并指出几个问题时刻，要求修 Rule AI 且不能把整池胜率改坏。
> **来源**：2026-12-19 对 `g24-t2000-rule-takeoff.replay` 的 5 个问题修复（回放 `gameover k=3667, 19/20` → `stageclear k=2348, 20/20`；2100 局 `1620` → `1688`）；
> 2026-12-22 对 `g183-t2500-rule-takeoff.replay` 的两问修复追加经验见 **§8**（回放 `timeout k=6098 base=56 kills=16` → `stageclear kills=19/20 base=120`；满池 `1840` 净 0）。
> **读者**：接手 Rule AI 行为修复/调优的 agent。按下面流程走，不要跳步。

---

## 0. 一句话总纲

> **回放是复现器，不是判决器。先用精确接管把单局症状变成可测的规则不变式；再用“回放转胜/延长 + 满池 2100 不倒退”双门验收。中间任何胜率回退，先找触发过宽的具体机制，再收紧条件，不要盲目回退全部改动。**

> **机制类 bug 处置硬门（2026-12-24 用户裁定，优先级高于「微降即回退」）**：**「机制类bug，严格论证确认后，就算胜率微降也要修。如果满池胜率降低超过 1%，就要深入分析原因，修复bug后还要重新优化 Rule AI把胜率找补回来。」** 这条只豁免「已确证违反机械不变式/自身契约」的机制 bug（判据与流程见 §5.1）；阈值调优、启发式分支仍按原双门与 §5 收紧/否决执行，不得以「胜率微降」为由回退已确证的机制 bug。

> **效率纪律（2026-12-21 用户口径）**：发现负翻转时，**不要动辄重跑满池 2100 局（2~4 分钟/次）**。按 §1.5：先用 `flips` 选分歧严重的负翻转局 → 用 `trace` 单局逐 tick 分析并从逻辑上修到该局胜 → 用 `rerun` 只重跑上次满池的翻转局（缓存复用）→ **翻转局净胜后才跑满池**（用 `--reuse-jsonl` 跳过已跑翻转局）；翻转局净负则回到第 1 步换下一个严重负翻转局。

> **执行方式（Bun 1.5 AOT，2026-12-21）**：`tools/sim/eval-course-ckpt.ts` **默认就是 AOT**——
> 直接 `bun tools/sim/eval-course-ckpt.ts …` 也会先经 `tools/aot-run.ts` 编译执行
> （缓存键含 src/tools 指纹，改码即重编）；`EVAL_CKPT_NO_AOT=1` 可强制 JIT（对比用），
> `bun run eval:course -- …` 等价。实测 70 局 JIT 14.0s → AOT 6.2s，满池 2100 局 −28%；
> `rule-pool-debug rerun` 内部同样自动走 AOT。JIT 与 AOT 输出**逐字节一致**
> （同 course+seed 对账过），口径不会漂移；详见 `DECISIONS.md`
> §2026-12-21-rule-sim-aot-default-and-gate。

---

## 0.5 回放可信度硬门（2026-12-23 事故后必读）

**凡根据 replay 判断 Rule AI 行为或调优先级，先验回放，再读世界。**

```bash
bun tools/replay/verify-replay.ts <file.replay> --verbose
```

- 输出必须 `OK` 且 `hash=ok`。非 `OK`、`hash=mismatch@...` 或终局与录制不一致 = **DESYNC**。
- DESYNC ⇒ 播放世界是 open-loop 重放：输入来自录制，但世界已经分叉。**禁止**用播放世界里的敌车/道具/开火状态判断 Rule AI，**禁止**据此改 hunt / pickup / fire 优先级；先修回放本身（`parseReplayFile` / `reconcileSnapshotStage` / `InputRecorder` / `OpeningOverride` / `initialSnapshot`）。
- 任何改动触及初始 snapshot、`stageIndex`、录制器或输入包装器，必须跑端到端回归：`tests/replay-file.test.ts`（哈希链回放不改写 `stageIndex`）与 `tests/export-eval-game-replay.test.ts`（`--course` rule replay 录制不改变轨迹，且回放 `tickHashes`/终局一致）。
- 事故：`hard-s34-clear-l2-t108-seed43895740.replay`（stage 33 / hard / seed 43895740）。`reconcileSnapshotStage` 把课程导出回放的 `initialSnapshot.stageIndex` 0→33，播放从 t700 起 hash 失步；播放世界 t3317 出现贴基地敌车、t3452 出现 EMP，t3606 后像乱开火——三处均为 DESYNC 假象，真实 Rule AI 无此问题。另 `OpeningOverride` 缺只读 `peek*` 使录制器扰动轨迹（带 `--replay` clear@6501 vs 真实 gameover@6241）。详见 `docs/rule-ai-decisions.md` §「hard-s34 replay 三问题 = 回放 DESYNC」。

---

## 1. 先建立四条基线（动手前）

0. **先读满池账本 `tmp/rule-ai-pool-history.md`**（2026-12-20 用户口径）：每次接到新的 Rule AI 优化任务，先读它了解**当前基线**（最近一次已提交版本的 2100 局胜局数/胜率与对应 jsonl 路径）和**过往进展**（各次 commit 的胜率变化、翻转数、已试过/否决的方向），用于设计本次优化与判断效果；不要只凭记忆或旧会话猜基线。
   - 账本和结果 jsonl（`tmp/rule-hard-*.jsonl`）都放在 `tmp/`，**不进 git 仓库、随时可能被清理**。
   - 若账本或基线 jsonl 已被清理：按第 3 条口径**重新跑一次 2100 局**（`--seed0 43895720 --games 2100`），把结果补记进 `tmp/rule-ai-pool-history.md` 并注明「重建基线」；不要拿短前缀/小批读数当基线。
1. **读契约**：`MANIFEST.md` → `DECISIONS.md` → `docs/rule-ai.md` + `docs/rule-ai-decisions.md` → `AGENTS.md`。
   特别确认当前版本的 Rule AI 分层：`core → predict → nav/survival → goals → exec`；只读 `World`，只有 `Simulation` 能写 `World`。
2. **固定回放接管口径**：不要只重放整局，要复现“从该回放初始目标集接管”的同一入口（例如 g24 案例用 `tmp/run-g24.ts` 注入 `tmp/human-goal-labels-x202/24.ndjson` 的初始 labels 再接管）。
   - 记录改前精确结局：`END state=... k=... base=... kills=.../... lives=... playerAlive=...`。
   - 接管器可放 `tmp/`，但把命令、种子、注入方式写进记录；`tmp/` 会被清理，方法论不依赖脚本永久存在。
   - 必要时用项目现成接管工具（`tools/sim/human-replay/last100-cmp.ts`、`last-shoot-cmp.ts`、`auto-goal-game-run.ts`）而不是自己改游戏规则。
3. **锁定满池基线**：以 `tmp/rule-ai-pool-history.md` 里最近一条已提交记录为基线；基线 jsonl 存在时**不要重复跑**（若账本/jsonl 被清理，先按第 0 条重跑重建）。保存口径：
   ```bash
   bun tools/sim/eval-course-ckpt.ts --course nn-training/levels/classic35.jsonc \
     --policy rule --games 2100 --seed0 43895720 --jobs 8 --out tmp/rule-hard-x60.jsonl
   ```
   - 本仓库现行纪律：**判腿用满池**。短前缀/小批只可作为定位线索，不能写进验收结论。

---

## 1.5 高效调试主流程（单局 → 翻转局 → 满池；2026-12-21）

> 适用：Rule AI 改动导致负翻转过多的改动/回退。核心是**先用单局与翻转局子集验证，净胜才付满池成本**，且满池不重复跑已跑过的翻转局。
> 工具：`tools/sim/rule-pool-debug.ts`（`flips` / `trace` / `rerun`）+ `tools/sim/eval-course-ckpt.ts`（`--ids` / `--ids-file` / `--reuse-jsonl`）。

### 第 1 步：从上次满池里选「分歧严重」的负翻转局

用上次已知基线满池 jsonl（`--ref`）与当前/出问题的满池 jsonl（`--cur`）对比；负翻转 = **ref 胜、cur 负**（脚本标记 `negative(lost)`），按分歧严重度排序：

```bash
bun tools/sim/rule-pool-debug.ts flips \
  --ref tmp/rule-hard-<baseline>.jsonl \
  --cur tmp/rule-hard-<current>.jsonl \
  --limit 30
```

- 输出含每局 `id / stage / local / stageId / seed / severity` 与 ref/cur 的 outcome/ticks/kills/damage/powerUps/lives/baseAlive。
- **分歧严重度**（脚本 `severityScore`，确定性）：`|Δtick| + 200×|Δkills| + 100×|Δ道具有| + 50×|Δ承伤(百点)| + 300×|Δ剩余命| + 100×|Δ访问格| + outcome/baseAlive 差`。先挑 **negative 且 severity 最大**的局；`--negative-only` 可只看负翻转，`--json` 便于脚本处理。
- 注意：`--cur` 必须是**上次满池 2100 局**结果；不要用短前缀/小批代替翻转局集合。

### 第 2 步：逐 tick 分析该局行为并修到单局胜利

对新 code 运行该局并打逐 tick trace（`--id` 按 `stageLocal = id % 35, seed = 43895720 + floor(id/35)` 反查，也可用 `--stage <0-based> --seed <seed>`）：

```bash
# 先看全量或只落盘（JSONL 体积大，建议 --out）
bun tools/sim/rule-pool-debug.ts trace --id <id> --out tmp/trace-<id>.jsonl
# 仅看决策/状态发生变化的拍，便于定位第一处分叉
bun tools/sim/rule-pool-debug.ts trace --id <id> --changes --to <tEnd>
# 聚焦某个窗口
bun tools/sim/rule-pool-debug.ts trace --id <id> --from <t0> --to <t1>
```

- 每拍 trace 含：`tick`、玩家格/朝向/HP/出生保护/护盾、`baseAlive/baseHp`、`lives/kills`、`strategy`（`lastStrategy`）、当前注入 `goals`、`activeGoal/goalCell/pathLen`、`move/moveSrc/fire/fallback`、存活敌人、场上道具、本拍事件（击杀/道具/受击/砖块/子弹等）。
- 用法：对比 ref 胜局与 cur 负局同一拍或从**第一处分叉**开始，逐 tick 看 `goals/strategy/move/fire` 与几何/威胁是否出现逻辑错误（例如不该改目标、该开火没开火、走位把基地/玩家送掉）。**根因修复**，不要只针对单局加特判；遵守 Rule AI 分层只读 World、确定性、热路径纪律。
- 修改后重复同一个 `trace --id <id>`，直到输出 `RESULT ... win=true`（或至少该局 `outcome=stage_clear`）；同时补/更新对应回归测试与 `docs/rule-ai-decisions.md` 口径（如属行为口径）。

### 第 3 步：先只重跑翻转局（带缓存），不要立刻跑满池

```bash
bun tools/sim/rule-pool-debug.ts rerun \
  --ref tmp/rule-hard-<baseline>.jsonl \
  --cur tmp/rule-hard-<current>.jsonl \
  --cache tmp/rule-flips-<tag>.jsonl \
  --jobs 8
```

- 只取两份满池的翻转局 id（ref/cur 胜负不同），通过 `eval-course-ckpt --ids-file` 重跑；结果写入 `--cache`，同路径 `.meta.json` 记录 `codeHash/course/seed0/games`。
- **缓存失效规则**：`codeHash` 变了（又改了 `src/` 或评估代码）⇒ 自动判定旧缓存过期并**重跑全部翻转局**，不会拿旧代码结果冒充新代码；没改代码重跑时全部命中缓存，不重复跑。
- 脚本汇总 `fixed / still_lost / held_gain / regressed`，并计算 **`net_vs_ref = newWins - refWins`**（翻转局集合内，修复后胜局数 − 基线胜局数；同时显示参考 `net_vs_cur`）。

#### 3.a 翻转局净胜（`net_vs_ref > 0`）→ 跑满池（复用已跑翻转局）

```bash
bun tools/sim/eval-course-ckpt.ts \
  --course nn-training/levels/classic35.jsonc --policy rule \
  --games 2100 --seed0 43895720 --jobs 8 \
  --reuse-jsonl tmp/rule-flips-<tag>.jsonl \
  --out tmp/rule-hard-<tag>.jsonl
```

- `--reuse-jsonl` 会按 `id` 跳过缓存里已跑过的翻转局，把缓存行与其余局的本次结果**合并成完整 2100 行**（按 id 排序），避免重复计算；同时校验 label/stageId/seed 映射，若有 `.meta.json` 还会校验 codeHash，防止混入旧代码结果。
- 满池仍在后台跑、期间不要改 `src/`（AGENTS §5/§16）；跑完用 `flips` 对比基线与新满池，确认胜局数 ≥ 基线（例：g24 最终 `1824/2100`）。

#### 3.b 翻转局净负或持平（`net_vs_ref <= 0`）→ 回到第 1 步

- **不要跑满池**（省 2~4 分钟）。脚本会列出仍未修好的负翻转（`ref W && new L`）及下一个建议 `trace` 命令。
- 从第 1 步挑另一个分歧严重的负翻转局，重复第 2 步逐 tick 定位 → 修到单局胜 → 再 `rerun`；直到 `net_vs_ref > 0` 才进 3.a。
- 备注：`rerun` 默认重跑**全部翻转局**（gained+lost），这样 `net_vs_ref` 才是完整集合的净胜；`--negative-only` 仅用于定位/缩小范围，不要拿它当满池放行判据。

---

## 2. 把“录像问题”翻译成机械不变式

对每个问题时刻，逐项回答并写下来（不要先猜修复）：

| 问题 | 要查的东西 |
|---|---|
| 什么时候 | tick / 秒（录像回放时间），当时 `state`、玩家 `goalType`、目标 id/kind、是否 DEFEND |
| 双方几何 | 玩家/敌车坐标、`dir`、2×2 足迹左上角格、中心格 |
| 弹道几何 | 炮口真实出生点、弹速方向、弹丸宽度（**6px**）、地形遮挡、是否跨格 |
| 已有炮弹 | `world.bullets` 的位置/方向/速度/存活、将在哪拍穿过哪里 |
| 规则链路 | 这个拍由哪个层决定：`goal-planner` / `stand` / `fire-control` / `drive` / `survival/evade` / `controller` 门 |

**案例映射（g24）**：

- 问题1（1:00 站炮口下方）：旧代码只看玩家中心格；6px 弹丸带只压在 2×2 车体边缘，中心格判不在线 → 要用“6px 弹丸矩形 × 2×2 足迹 × 地形”的 box 口径。
- 问题2（0:37 已有炮弹还挪半格）：旧 `threat-step` 看的是“下一步/下一发”组合；要拆出“只看已在飞弹”的 `existingBulletWouldHitStep`，并且只有原地也中弹时才放行（否则禁止移动=等死）；基地封路例外。
- 问题3（0:29 北退 DEFEND 拉人）：`defendThreats` 驱赶玩家守位；满足条件的“向北远离且与基地无交叉列、前方 ≥4 格空”的目标应暂时过滤。
- 问题4（0:13 龟缩）：`lowHpRetreat` / `safeEntry` / 站位避火线让玩家不敢上前；对单个非 power 目标应允许对齐行/列对枪。
- 问题5（0:04 同排多炮口）：站位评分未硬拒 ≥2 炮口；已入位后需要横向脱离到覆盖数更低的相邻格。

**先写失败测试（AGENTS §7）**：在 `tests/` 按关注点建最小确定性用例（固定 seed、无 `Math.random()`/墙钟、独立几何构造）；并在未改代码上确认红。测试命名直接对应问题编号，便于回归追溯。

---

## 3. 最小改动与分层落位

原则：**几何/预测进 `core` 或 `predict`，目标选择进 `goals`，走位仲裁进 `survival`/`exec`，控制门进 `controller`。** 不要在渲染/表现层补规则，不要把玩法状态写进模块变量。

### 3.1 先建共享几何原语，再改调用点

g24 新增/复用的纯函数（都在 `src/ai/rule/predict/threat.ts`）：

- `enemyLaneCoversBox(world, e, x, y, w, h, maxCells)`：真实炮口 + 逐格推进 + 地形阻挡 + 6px 弹丸 AABB 与车体矩形相交。
- `laneCoverCountOnBox` / `laneCoverCountOnCell`：按车去重的覆盖数。
- `singleNonPowerLaneCover(Tank)`：只被一辆非 power 炮口覆盖。
- `multiLaneEscapeDir`：已覆盖 ≥2 时找降低覆盖数的横向方向。
- `duelAlignDir`：单非 power 覆盖时把车体沿垂直轴对齐到与敌车同一像素列/行。
- `existingBulletWouldHitStep/Stay`：只看已有敌弹（`simulatedHit` 可关下一发）。

**关键纪律**：新 box 几何不要直接改旧单格函数的语义。旧 `inEnemyLane` 被 `laneCoversFootprint` / `laneCoversLeading` 用于“逐格展开 2×2”，若把 `inEnemyLane` 改成 box 会二次扩张，误伤 `goal-cover-stop`。做法：

- 保留 `inEnemyLane` 旧单格口径；
- 需要足迹口径的调用点显式调 `enemyLaneCoversBox` / `laneCoverCountOnBox` / `laneCoverCountOnCell`；
- 在函数注释写清口径与调用方，避免下一位 agent 再次改错。

### 3.2 对每个改动问四个兼容问题

1. **会不会改变无关分支？**
   - 例：`goal-planner` 的 `spotMuzzled` else 分支恢复“任意炮口覆盖即退出 SHOOT”；只有 `shootDuel:true` 分支使用 `uncoveredMuzzles`。否则旧测试 `auto-goal.test.ts` 的 `shootDuel:false → GOAL_HUNT` 会红。
2. **会不会抢已有优先级？**
   - 例：`stance-selector.finalizeStance` 里 `edgeInterceptCell` 不能被 `soloDuel` 禁用；去掉 `|| soloDuel` 后 `rule-ai-x202-polish` 恢复。
3. **触发条件是否过宽？**
   - 例：规则4/5 改走位若在每一拍、包括行进中强制横移，会打断路线/开火节奏并掉胜率；最后收紧为**只在站定**（`ctx.standingAtGoal || baseMove.dir === null`）触发。
   - 例：规则4 `duelAlignDir` 仅 HUNT，不碰 SHOOT（SHOOT 有自己的钢墙/火线门，g3 钢墙“不开火”用例要求）。
4. **例外是否覆盖“等死”与基地优先？**
   - 规则2：原地也会中弹时放行移动；`base-seal` 与落点封住裸奔基地弹道（`sealsLaneAt`）放行。
   - 规则3：`isDefendThreat` 本身保持 true，只在 `defendThreats` 列表过滤，避免破坏其他依赖真值的判断。

**热路径纪律（AGENTS §14）**：预测函数每 tick 调用，不能新建大量数组/对象；原语只读 `World`、返回原始值或复用简单结构。

---

## 4. 验证循环（三级门：单局 trace → 翻转局净胜 → 满池）

> **2026-12-21 起**：负翻转/胜率回退先走 §1.5 的 `flips → trace → rerun`；**翻转局没有净胜不要跑满池**。门 A 适用于带录像回放的问题；门 A2/门 B/门 C 是高效调试流程。

### 门 A：回放接管

```bash
bun tmp/run-g24.ts 0 0 0
```

- 合格：**转胜**；若不能转胜，至少**存活的射击拍数/时长增加**。
- 若“更早 gameover + 更少击杀/更短时长” ⇒ 视为负向，必须检查触发条件是否过宽或改动是否错层。
- 注意：新代码轨迹会与旧回放不同，不能拿旧时间点的逐拍对比当作新轨迹事实；只能比较总结局与统计。
- 改完必须重跑一次回放，因为一个小 tightening（如 evade 范围）可能让结果从 `k=2348` 变成 `k=3295`，只要仍转胜且基线不倒退即可。

### 门 A2：负翻转单局（§1.5 第 2 步）

```bash
bun tools/sim/rule-pool-debug.ts flips --ref tmp/rule-hard-<baseline>.jsonl --cur tmp/rule-hard-<current>.jsonl
bun tools/sim/rule-pool-debug.ts trace --id <id> --changes --to <tEnd>
```

- 选 `severity` 最大的负翻转局；逐 tick 看 `goals/strategy/activeGoal/move/fire` 与几何威胁，找到逻辑根因。
- 合格：同一 `trace --id <id>` 输出该局 `win=true`（附关键 tick 证据）；修复必须是通用规则/契约修正，不是单局特判。

### 门 B：翻转局净胜（§1.5 第 3 步）

```bash
bun tools/sim/rule-pool-debug.ts rerun --ref tmp/rule-hard-<baseline>.jsonl \
  --cur tmp/rule-hard-<current>.jsonl --cache tmp/rule-flips-<tag>.jsonl --jobs 8
```

- 只重跑上次满池的翻转局（缓存 + codeHash 失效）；`net_vs_ref > 0` 才算净胜。
- **净负/持平** ⇒ 不跑满池，按脚本提示回到 §1.5 第 1 步换下一个严重负翻转局继续；**净胜** ⇒ 才进门 C。

### 门 C：满池 2100 局（净胜之后才跑）

- 用同一 `--seed0 43895720 --games 2100`，但**必须加 `--reuse-jsonl <翻转局缓存>`** 跳过刚跑过的翻转局（不要把同一批翻转局重算一遍）：
  ```bash
  bun tools/sim/eval-course-ckpt.ts --course nn-training/levels/classic35.jsonc \
    --policy rule --games 2100 --seed0 43895720 --jobs 8 \
    --reuse-jsonl tmp/rule-flips-<tag>.jsonl --out tmp/rule-hard-<tag>.jsonl
  ```
- 与基线做**逐局配对**比较：胜/负翻转数、`gameover`、`baseAlive`、玩家死亡、平均 ticks/kills/playerDamageTaken。
- 验收：胜局数 ≥ 基线（例：`1688/2100` vs `1620/2100`）。
- 仅在门 B 净胜后跑；耗时约 2~4 分钟，按 AGENTS 用后台跑；**跑的过程中不要改 `src/`**。否则 worker 加载的代码版本不一致，结果作废。
- 跑完这条 jsonl 就是 §6 第 5 步 HTML 报告的输入：commit 后用 `tools/sim/rule-pool-report.ts --cur <本次jsonl> --baseline <基线jsonl>` 出一页报告（也可先出报告再看翻转）。

---

## 5. 胜率回退时怎么收紧（本次最重要经验）

本次第一版全量曾掉到 `1586/2100`（基线 1620）。没有回滚所有修改，而是按机制隔离：

> **2026-12-21 更新**：出现负翻转时先按 §1.5 用 `flips` 选严重负翻转 → `trace` 单局逐 tick 定位 → `rerun` 翻转局净胜判定；只有净胜才跑满池。下面单机制隔离中的“短批/子集”定位仍可用，但最终放行仍按门 B（翻转局净胜）+ 门 C（满池 2100 不倒退 + `--reuse-jsonl`）。

1. **先按结果分类翻转局**：`win→lose` 里大多 `baseAlive=0`（基地被拆）还是玩家死亡？
   - 本次多数是基地被拆 → 优先怀疑“平白减少守家/封路/打断防御”的改动，而不是“对枪不够激进”。
2. **一次只隔离一类机制**（临时开关/短批配对诊断，只作定位；最终仍跑满池）：
   - 规则2 在飞弹移动门：关掉后少 60+ 胜 ⇒ 必须保留，且它本身是大正收益。
   - 规则4/5 的 evade 全时强制横移：只在站定触发后从 `542` 升到 `564`（700 局定位口径），且回放仍胜 ⇒ 保留收紧版。
   - `lowHpRetreat` / `drive safetyMove` 的规则4豁免：若收得太后掉胜率（`520` vs `540`），说明“残血不退”对保住局面有价值，保留较宽版本并用规则4语义限定（非 power）。
   - 规则3 过滤：只影响少量局（约 -2/700），但它是用户明确要求，保留。
   - 规则4/5 的 `duelAlign` 正面权重、`avoidThreat` 默认开启：分别有正收益/可接受，不在无证据时删。
3. **常见过宽触发点清单（以后优先检查这些）**：
   - 每拍都触发的强制转向/横移（应限制在站定、到位、或真正受威胁的拍）；
   - 全局关闭安全系统（`safeEntry`、sticky、`flatFace`、`faceScale`）的副作用；能去掉就去掉，g24 中 `safety`/`sticky`/`faceScale` 的放宽对回放并非必需；
   - 把 `avoidThreat` / 多炮口拒绝应用到 DEFEND、护盾期、终局侧翼本应保留的例外；
   - 把 SHOOT 的站位/开火逻辑混进 HUNT 规则（g3 钢墙用例）；
   - 修改旧单格 API 导致调用方双重扩张（`goal-cover-stop`）；
   - 抢走已有优先级（`edgeInterceptCell` 的 x202 用例）；
   - 改了 `else` 兜底分支（`spotMuzzled` 的 auto-goal 用例）。
4. **收紧的正确形状**：
   - 只加“触发条件”，不改规则语义与输出结构；
   - 优先用上下文门（`!defendPeriod`、`!flank`、`goalType === HUNT`、`atStance`、`singleNonPowerLaneCover`）；
   - 例外显式化（base seal / 原地也不安全 / 护盾 / 冰冻）；
   - 每收紧一次就重跑回放 + 相关单测；不要一次叠多个未验证变更。

### 5.1 机制类 bug 与启发式调优的分流（2026-12-24 用户裁定，硬规则）

**适用范围**：只针对**机制类 bug**；阈值扫档（如 `BRICK_ROUTE_COST`）、启发式旋钮（如 `huntFocusBias` / `southNoBrickSuppress` / 站位权重）仍按 §5「回退即按机制收窄，收不回就否决」。

**「机制类 bug」的严格判定门槛（三条必须同时成立，缺一按启发式处理）**：
1. **机械不变式 / 自身契约违反**，有代码级铁证，不是「胜率不好看」。例：越界或错步长索引（25×25 的 `walkDistField` 用 26 列 `GRID` 当步长）、已达成的空间目标被重复注入导致当拍 `completeGoal` 弹空槽、队列越过队尾 `goalCell=null` 只跑 `runDodgeOnly`、同一状态 100+ 拍零进展。
2. **确定性逐拍/逐弹证据**：从满池逐局 trace / `damageBase` 与开火源钩子定位到具体 game id 与 tick 区间，不是靠单局直觉或短子集横截面差。
3. **先红失败测试**：`tests/nn/` 写最小确定性用例，在未改源码上确认红，并附正例对照（证明夹具不是 vacuous pass）。

**处置流程**：
- 确认成立后**直接修**，满池胜率微降（≤1%）**不构成否决理由**，记入 `docs/rule-ai-decisions.md` 并留档。
- **降幅 >1%（相对当前满池基线 >21 局）**：必须 `rule-pool-debug.ts flips → trace` 深挖负翻转机制，排除「修复过宽/漏补下游护栏」；修完 bug 后**重新优化 Rule AI 把胜率找补回来**（继续按 §1.5 / §5 迭代），再回到满池门 C 验收。禁止直接用「降太多所以回退机制修复」结案。
- **修机制要连同下游护栏一起补齐**，不要只改索引/条件就收；隔离每个机制的消融贡献（逐项跑满池），避免把旧坏机制共适应造成的「孤立微降」误判为机制有害。

**2026-12-24 实证（S34 Battlement 拆家治理）**：`c0525375` 基线上三处确证机制 bug 被分别测得 1866（−2）、1862（−6）、1859（−9）而暂缓——按本硬规则重审并在 `14ff7307` 上补齐后：① `goal-planner.ts::leashHold` 跳过玩家 2×2 已覆盖守位格的 NAVIGATE（修 S34 id=2098 连续 132 拍、id=1258 连续 117 拍 `goalCell=null` 停摆）；② `stance-selector.ts::edgeInterceptCell` 与 `finalizeStance defend-fallback` 两处 `walkDistField` 步长 25 修正；③ **`defend-fallback` 同步补 `cellCanHit || sealsLaneAt` 门**——裸修 stride 之所以 −6，是让更多只过 `isPassable` 的 `defendCell` 格覆盖掉 `pickStance` 已验证有射线的射击格。消融结果：仅 leash 1872（净 0）、仅 stance 两处+门 **1887（+15）**、三处全收 **1886（+14 vs `14ff7307`，+18 vs `c0525375`）**，S34 38→47/60、拆家 22→13，S34 相对 `14ff7307` 零新增负翻转。教训：**孤立微降可能是与旧坏机制（当时仍开着的尾部顺手凿砖）共适应；单关提升也不可外推全池**（`BRICK_ROUTE_COST=3` 在 S34 得 39 但满池 1834、−34）。

---

## 6. 收尾门禁与记录

1. **测试**：
   - 新增回归测试（本次 `tests/nn/rule-ai-g24-fixes.test.ts` 6 条）；
   - 必跑之前踩过的契约测试子集：`goal-cover-stop`、`rule-ai-x202-polish`、`auto-goal`、`rule-ai-g3-fixes`、`rule-ai-g24-fixes`；
   - 再跑全量 `bun run check`（本次 3256 pass / 16 skip / 0 fail）。
2. **构建**：`bun run build`（oxlint + typecheck + vite build）必须绿；改动格式跑 `bun fmt --no-script <改动文件>`（不能只改截断的格式）。
3. **记录**：
   - Rule AI 行为决策**不再进 `DECISIONS.md`**（2026-12-19 用户裁定）：可测的落 `tests/nn/`；口径 / 禁令 / 验收基线 / 否决清单 / 诊断结论追加到 `docs/rule-ai-decisions.md`；纯 A/B 读数 / 调参进 `docs/*.progress.md` 或报告；
   - `.workbuddy/memory/YYYY-MM-DD.md` 追加一行事实与坑；
   - **不要 commit/push**，除非用户明确要求；未跟踪 `*.md` 不入库。
4. **更新满池账本（commit 时）**（2026-12-20 用户口径）：每次优化 Rule AI 并 **commit**（经用户明确同意后）时，在 `tmp/rule-ai-pool-history.md` 追加一条记录，至少包含：
   - commit hash + 标题、日期；
   - 本次 2100 局胜局数/胜率（`--seed0 43895720 --games 2100` 口径）；
   - 相对上一基线的翻转数（WL / LW 与净胜局数）；
   - 各局结果 jsonl 路径（如 `tmp/rule-hard-<tag>.jsonl`）——**同一条 jsonl 也是第 5 步 HTML 报告的输入**。
   - 账本和 jsonl 都放 `tmp/`、**不进 git 仓库、随时可能被清理**；若被清理，下次需要时重跑 2100 局仿真并补记（见 §1 第 0 条）。
5. **commit 后生成满池 2100 局 HTML 报告**（2026-12-22 用户口径）：commit 落地后，用本次满池 jsonl + 上一基线 jsonl 生成一页 HTML 报告（总体概览、逐关表现、对基线的逐局翻转：负翻转/新胜/净胜），随汇报附上：
   ```bash
   bun tools/sim/rule-pool-report.ts \
     --cur tmp/rule-hard-<tag>.jsonl \
     --baseline tmp/rule-hard-<baseline>.jsonl \
     --course classic35 --difficulty hard --seed0 43895720 \
     --label "<commit-short> <变更说明>"
   ```
   - **只读 jsonl、不跑仿真**（聚合/翻转逻辑在 `tools/sim/report-html.ts`）。
   - 输出统一 `reports/html/rule-pool-<commit>.html`：**文件名带 git commit short hash**（缺省取 `git rev-parse --short HEAD`，可用 `--commit` 显式覆盖；`--out` 可整体改写路径）；这样报告不受 `tmp/` 清理影响，且一眼对上代码版本。
   - `--label` 缺省为 jsonl 文件名；无基线可省略 `--baseline`，此时报告不含「基线对比」卡片。
6. **汇报要诚实**：只报告实际跑过的命令和观察到的结果；没跑过的（如其它设备 UI）明确说未验证。

---

## 7. 可复制检查清单（给下一位 agent）

- [ ] 已读 `MANIFEST / DECISIONS / docs/rule-ai.md / AGENTS`
- [ ] 已读 `tmp/rule-ai-pool-history.md` 确认当前基线与过往进展（被清理则重跑 2100 局并补记）
- [ ] 已固定回放接管器与改前 `END` 结果
- [ ] 已确认满池 2100 基线文件与命令（不重复跑基线）
- [ ] 每个问题时刻已写清：tick、goalType、坐标、炮口/弹丸 6px 几何、world.bullets
- [ ] 已写确定性失败测试（先红）；若属机制类 bug，已按 §5.1 三条门槛逐条确证（确认后微降也修，>1% 才深挖并重新优化找补）
- [ ] 接管复现器逐字镜像录制 runner 的状态维护（`lastHitFrame` / PICKUP 裁剪 / frozen 注入），轨迹对账过（§8.1）
- [ ] 日志/trace 统计前先打印真实样本确认字段格式，再下结论（§8.2）
- [ ] 「连续 N 次」类判据已写清触发时机（本拍 or 下一拍对账）与 armed 门（冻结期/站定）（§8.3–8.4）
- [ ] 新几何在 `predict/threat.ts` 等纯层；旧单格 API 语义未被破坏
- [ ] 四个兼容检查：无关分支 / 已有优先级 / 触发过宽 / 等死与基地例外
- [ ] 回放转胜（或至少不更早更差）
- [ ] 负翻转：用 `rule-pool-debug.ts flips` 按 severity 选负翻转局（不直接重跑满池）
- [ ] 单局 `rule-pool-debug.ts trace --id <id>` 逐 tick 定位根因；修到该局 `win=true`
- [ ] `rule-pool-debug.ts rerun` 只重跑翻转局（缓存）；`net_vs_ref > 0` 才跑满池；净负回到下一个严重负翻转局
- [ ] 满池 2100 带 `--reuse-jsonl <缓存>` 且**显式同一 `--seed0`** 跳过已跑翻转局；启发式倒退则回到 `flips → trace → rerun` 流程（§8.7）；机制类 bug 按 §5.1 微降照收、>1% 深挖并找补
- [ ] 字面方案未连带翻转共享意图标志（如 `ctx.firing`）；同等目标的替代机制优先，否决记数字+机制（§8.5）
- [ ] 看门狗分类（地形阻挡 / 被车顶），脱困有 latch；周期性行为断言「曾生效」而非固定拍位置（§8.6）
- [ ] 新阈值满池扫过至少两档并记录最优/被否档（§8.7）
- [ ] `bun run check` 绿 + `bun run build` 绿 + `bun fmt` 过
- [ ] 已按 Rule AI 归档规则落测试 / `docs/rule-ai-decisions.md` / progress，并写 memory 日志；未 commit/push
- [ ] commit 时已在 `tmp/rule-ai-pool-history.md` 追加本次 2100 局胜率、翻转数与结果 jsonl 路径（tmp 不进 git）
- [ ] commit 后已用 `tools/sim/rule-pool-report.ts --cur <本次jsonl> --baseline <基线jsonl>` 生成满池 HTML 报告到 `reports/html/rule-pool-<commit>.html`（文件名带 commit hash），并随汇报附上路径

---

## 8. g183 案例追加经验（2026-12-22）：从坑到方法

> 来源：`g183-t2500-rule-takeoff.replay` 两问修复（接管 `timeout k=6098 base=56 kills=16`
> → `stageclear kills=19/20 base=120 lives=4`；满池 2100 `1840` 净 0，vs 基线 `dfe1d680`）。
> 这次踩的坑大多不在规则本身，而在**复现保真、证据口径、共享意图标志**。逐条给「现象 → 机制 → 方法」。

### 8.1 接管复现器必须逐字镜像录制 runner 的全部状态维护

- **现象**：自建 diag 复现回放，k=13–15 与录制一致，之后轨迹完全发散（位置/击杀都不同）。
- **机制**：漏了 `lastHitFrame` 更新（录制 runner 在 `enemy_hit` 事件里维护）、PICKUP 150 拍裁剪、
  frozen 重注入口径；这些状态会反过来影响目标推断与站位，缺一个就分叉。
- **方法**：写复现脚本时把录制工具的**事件消费与全部 `let` 状态**逐字对齐
  （`prevGoals`/`lastShotFrame`/`lastHitFrame`/`fireDoneSeen`/注入裁剪），再与录制逐拍对账。
  **轨迹发散先怀疑复现器缺状态，不要先怀疑规则或录制本身。**

### 8.2 统计证据先验格式，再下结论

- **现象**：按 `HIT:` 前缀统计命中，得到「0 命中」假象。
- **机制**：该工具实际序列化是 `H:t<id>:<damage>:<P|E>`，前缀不同。
- **方法**：任何日志/trace 统计前先打印一条真实样本确认字段格式；前缀不符会制造假根因，浪费整轮诊断。

### 8.3 「命中」用账本延迟对账时，显式定义触发时机

- **现象**：测试期望「连续两发未中」在第 2 发就触发；实现是**下一发开火时对账上一发**，第 3 发才触发。
- **方法**：ledger 口径写清触发时机（本拍 or 下一拍对账上一发），测试断言与实现同一时机；
  注释写明语义（「打了两发空枪后、第三发前换站位」）。**计数边界（N 次）要显式定义，别默认读者同口径。**

### 8.4 「放空枪」判据要加 armed 上下文门

- **现象**：把移动中的未命中也算「瞄敌放空枪」⇒ 满池 −28～−48。
- **机制**：移动中未命中多为走位射击，不是「该打却没打中」；真正浪费 freeze 的是**站定/冻结期**的空枪。
- **方法**：`armed = world.freezeTimer > 0 || !playerMoving`；只有 armed 才计入未中账本，
  被击中/命中即清零。给「问责类」判据加 armed 门，避免把正常节奏当浪费。

### 8.5 不碰共享意图标志：同等目标换机制

- **现象（被否决方向）**：直接抑制「打不中的挡路盲开火」能转胜 g183，但满池 −28～−48。
- **机制**：`ctx.firing` 被 evade 规则 4/5 与「先打再转」转向协调共用，置 false 会**翻转走位语义**；
  且被压掉的子弹含穿车命中、崩砖开线、对消敌弹等隐形价值。
- **方法**：字面方案若会连带翻转共享标志语义，优先找**同等目标、不触碰耦合标志**的机制
  （本次用用户口径本身：「连续两发未中 ⇒ 清 `stanceCell/path/replan` 换对齐」，不动 firing）。
  用户口径允许「换对齐站位 **或** 换目标敌人」二选一：实测 `advanceGoal` 弹槽换目标会顶掉当前目标
  承诺、代价明显更大，优先 realign-only。否决要记数字 + 机制（见 `docs/rule-ai-decisions.md` 同日条目）。

### 8.6 看门狗分两类卡住；脱困要 latch，测试断言「曾生效」

- **现象**：`motionStall` 只统计地形零进展；g183 是**被敌车顶死**，需要独立 stall 计数与后撤 latch。
- **方法**：① 分清「被地形挡」与「被车顶」，看门狗各管各的零进展；② 脱困用 latch 强制后撤 N 拍再
  `replanTimer=0`，否则会原地抖动（right/left 震荡）；③ 测试对周期性行为断言「minX 曾左移 + latch 激活」，
  **不断言某固定拍到达固定位置**（会因周期复发而假失败）。

### 8.7 阈值要满池扫档；复用缓存必须同 seed0

- **脱困阈值**：`30/20` 可用但比 `60/12` 多约 5 胜负；满池取 `60/12`。新阈值至少对比两个档位，记录最优/被否档。
- **`--reuse-jsonl`**：合并按 `id` 校验 stage/seed 映射，缺省 `--seed0` 会漂移；必须显式带基线同一
  `--seed0 43895720`，否则映射校验失败或混入错 seed 结果。

### 8.8 pwsh 执行纪律（补充 details §5.7）

多行/含引号的分析逻辑写成**临时文件**（`tmp/*.py` / `tmp/*.ts`）再执行；不要在 pwsh 命令行拼
heredoc / 内联引号 / `$(cat <<EOF)`——解析器会先抛错或静默改写参数。提交消息同理走 `-F tmp/<ascii>`。

---

## 9. 本次 g24 的可复用文件索引

| 文件 | 复用价值 |
|---|---|
| `src/ai/rule/predict/threat.ts` | 6px 弹丸 × 足迹 box 覆盖、在飞弹判定、多炮口脱离、单非 power 对枪探测 |
| `src/ai/rule/goals/goal-planner.ts` | 目标层：低血回撤豁免、pickup 安全 box、SHOOT 炮口门 |
| `src/ai/rule/goals/defend-threat.ts` | 北退无害 DEFEND 目标过滤（可复用于类似真假威胁判断） |
| `src/ai/rule/exec/controller.ts` | 在飞弹移动硬门 + base 封路例外 |
| `src/ai/rule/survival/evade.ts` | 按“站定/到位”触发规则4/5 改走位，避免打断行进 |
| `tests/nn/rule-ai-g24-fixes.test.ts` | 5 类问题的确定性回归样例 |
| `docs/rule-ai-decisions.md` | Rule AI 用户口径 / 验收基线 / 否决清单 / 诊断结论的唯一归档（原 DECISIONS 条目已迁出） |
| `tools/sim/rule-pool-debug.ts` | `flips` 负翻转严重度排序、`trace` 单局逐 tick Rule AI 行为 trace、`rerun` 翻转局缓存与净胜判定 |
| `tools/sim/export-eval-game.ts` | `runEvalOne` 可选 `ruleTrace` 钩子 + `runRuleTraceOne` 单局 trace 入口（不影响默认评估） |
| `tools/sim/eval-course-ckpt.ts` | `--ids`/`--ids-file` 只跑指定 game id；`--reuse-jsonl` 满池复用已跑翻转局并合并输出 |
| `tools/sim/rule-pool-report.ts` | commit 后把满池 jsonl（可选基线 jsonl）渲染成 HTML 报告，默认输出 `reports/html/rule-pool-<commit>.html`（文件名带 commit hash）；聚合/翻转逻辑在 `tools/sim/report-html.ts` |
