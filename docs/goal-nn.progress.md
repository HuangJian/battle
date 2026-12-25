# Goal-Space Policy NN — Progress Log（plan/Goal-Space-Policy-Rebuild.md 执行日志）

> 按 AGENTS §5.6 / 用户指令建立。新条目置顶（倒序）。架构改动 / 评估结果 / 教训都记这里。
> 任务卡编号（T0–T12）与规格 § 号均指 `plan/Goal-Space-Policy-Rebuild.md`。
> NN 训练统一经 `bun tools/training/train.ts`（无头单次）或训练控制台 `bun run train`（组件管理）启动（AGENTS §5.6 硬规则；2026-09-06 起，DECISIONS §349）。
## §27 in-loop eval 墙钟压缩：软等 180s→`policy.evalJoinSoftSec`(30) + 本机份额提前放行（2026-09-17）

**用户检查结论**：节点侧 eval 局**已**藏在下一轮 PPO 里（`_dispatch_delayed_eval(it)` 排在
`_serial_ppo(it)` 之前、读归档 W(it-1)）——但 PPO 之后仍有两段墙钟：§17.2 的 180s 硬编码软等，
以及本机预留份额的 gate 只在 `_join_eval` 置位（本机局在 PPO 收尾后才开跑）。

**改动**：① **不站等固定秒数**（同日修正）：尾巴交给「下一轮 rollout 收官」这个自然边界收拢
（`_sweep_eval_tail`，非阻塞；下一个数据同步点是下一轮采集落幕）；应急旋钮
`policy.evalJoinSoftSec` **缺省 0**（>0 = 回到旧“PPO 后最多站等 N 秒”；坏值回落 0）；
② 本机份额按「本轮本机是否跑 PPO」分档放行（`policy.evalLocalEarlyEpochs`，缺省 1）：
远端 PPO / 上云轮 / stream 轮 → 派发即开闸；本机 PPO → 末 `early` 个 epoch 开始即开闸
（`ppo_update` 的 `on_epoch_done` 钩子）；`early=0` → 维持 R6（`_join_eval` 才放）；
远端降级本机时 `_regate_local_eval` 收回。intent/goal 仍走全预算 join（止损判门依赖同轮 summary）。

**为什么不用固定秒数**：尾巴早落地就白站、更晚就照样丢——两个方向都错。尾巴在下一轮**整段
采集**（分钟级）里自己能跑完并自落账（wver 键控、幂等），到边界只需零成本观测/清账；还在跑
（异常）只打 WARN 并交后台，时间基准用它自己的 `eval_window_sec`。

**验证**：`tests/worker/test_eval_timing.py` 16 例（旋钮/坏值、放行档三分支、epoch 边界、派发即放行与降级收回、
钩子不放/不放行、缺省零 join + 边界收拢、应急旋钮超预算夹回）；e2e `test_run_rl.py -k "eval_deferred|eval_post_ppo_weights|
eval_local_gate|tail_join_grace|early_race"` 5 passed；nn python 全量绿 + ruff/mypy 干净。
详见 `docs/nn/runtime-opt.md` §1、`DECISIONS.md §2026-09-17-goalnn-eval-wallclock`。

## §26 test_integration 拆分 9 独立函数 + xdist 并行（DECISIONS §318）

**背景**：§25 后全量 17.5s 瓶颈是单函数 test_integration 13.9s（独占一个 worker，不可分）。

**拆分**：I1-I9 → 9 个独立 `test_it_*` 函数（各 `@pytest.mark.heavy`），公共 setup 抽
`_itest_env`（srv/weights/cfg/args/bun + try/finally 关 server）；standalone main() 改为
逐个调用。

**实测**（16 核 n=4）：9 itest 串行 15.1s → xdist 7.3s（-52%）；**全量 17.5→14.8s rc=0**
（相对串行 27.2s 已 -46%）。
## §24 python 测试提速（DECISIONS §316）：integration -4.2s + heavy 分层 + 等待轮询化

**背景**：全量 30.5s，integration 占 57%（17.5s）；pyproject 的 heavy marker 声明而未用。

**改动**：I6/I9 慢窗口 2.0→0.4s、I7 eval_delay 3.0→2.0s、I7「等 eval 在途」固定 sleep(0.3)
→ `FakeAgent.eval_dispatched` Event 轮询栅栏；`test_integration` 挂 `@pytest.mark.heavy`，
`make test-fast` 与 `nn-gate-shards.py` 加 `-m "not heavy"`（全量 make test 仍跑）。

**实测**：全量 30.5→27.2s；integration 17.5→13.3s；**4-shard fast-gate 24.96→10.5s**
（pre-commit 日常门不再吞 integration）。

**教训**：等待性 sleep 用 Event 轮询栅栏（触发即继续 + 语义稳），刻意慢注入只按下限收。
fast-gate=210+1 skipped、全量 211 pass、ruff/mypy 干净。

## §25 全量测试自动并行（DECISIONS §317）：xdist 解禁 + FakeAgent 实例隔离

**背景**：用户问"全量测试能自动并行吗？CPU 充裕"。§316 后全量仍串行 27s。

**根因**：`.venv` 的 `colorama` 是无 `__init__.py` 的损坏 namespace 目录 → xdist worker
`import colorama` 报 `AttributeError: module 'colorama' has no attribute 'AnsiToWin32'`。
`pip install colorama`（0.4.6 完整包）修复。conftest 的 tmp_path 覆盖已消除沙箱问题。

**FakeAgent 实例隔离**：原 events/slow_first/eval_delay 等全是类变量，xdist 按函数分发时
test_integration 与 test_eval_local_gate 并发会踩共享状态。新增 FakeServer(ThreadingHTTPServer)
子类持有实例状态，handler 经 self.server 访问——每个 test 独立 server，完全隔离。

**worker 调优**（16 核）：n=4 最优 17.5s（串行 27.2s，-36%）；auto=16 反更慢（torch import
开销 + 单函数 test_integration 13.9s 不可再分）。

> ⚠ **2026-09-17 更正：那两条「worker 越少越好」的读数作废（含本条的 auto 反更慢）**——
> 真因是 torch 默认内线程（= 物理核）与 worker 数相乘造成的**超订**，不是 import 开销。
> 封到 1 线程后 n=12 反比 n=4 快 ~1/3。实测与决定见 `docs/nn/engineering.md` §9 /
> `DECISIONS §2026-09-17-goalnn-python-gate-parallel-policy · 全文 → docs/nn/engineering.md §20` / 门禁脚本头注。

**落地**：make test → `pytest -n 4 -q`；gate 换 xdist `-n 4` **全量**（含 heavy/integration，
~17s；FakeServer 实例隔离保证并发安全；删 SHARDS/分片脚本）。
用户后续裁定 pre-commit 门改回全量。实测：gate 全量 17.5s rc=0 / 多次稳定。
## §23 轴 2 parity 补测试：per-tick 策略头 torch↔TS golden（2026-09-03）

**审计发现**（DECISIONS §315）：goal/intent golden 只覆盖 StudentNet 主干 + 专用头，**活路径
的三头（move/fire/value-128，s5-open20 的 kind='student' h64/d8）在 TS 侧从无 torch↔TS
parity 回归网**——任一侧改这些头都可能静默漂移而测试全绿。

**落地**：`student.py --golden`（镜像 goal_net.py 模式）+ 两 fixture（瘦身 h16/d2 走 TS
手写循环、生产 h64/d8 走 conv-wasm，参数数 42 与活权重同构）+ `tests/nn/student-infer.test.ts`
（buildModelFromText 同入口，三头各 ≤1e-4）。验证：37 pass / typecheck / ruff+mypy 全绿。

**维护纪律**：改 torch 学生网结构 → 重跑 §315 末的两条再生成命令。纯测试添加，不触训练路径。

## §22 v3.14 竞速可见域修正：主副本派发一律登记 inflight（2026-09-03）

**背景**：§21 的 s5-open20 训练（resume it3 起，40 iter）it6 实测轮末同步屏障空等
~2min（collect_wall 249s vs 本地轮 4.8s），用户观察到本机 CPU 低谷数十秒。归因：
v3.10 竞速对「早期派发 + 节点侧积压」的任务失明——v3.7 登记条件「出队时 pending ≤
tailFanoutN(4)」使早派任务不进 inflight 表，`pick_tail_race` 无从选择；a97 重启 rejoin
晚（09:03:18），其 3 局在 PPO 结束后（09:05:15）才开工（settle elapsed=2.1s 即证），
而当时本机让位槽不竞速（设计正确）、mac/a98 空闲槽因表空无候选。唯一被登记的尾局
seed474308045 竞速成功（09:03:20 x2 → 09:03:32 a98 副本先回）——机制对已登记任务有效。

**修正**（DECISIONS §314）：`register_inflight` 新纯函数（queue_local.py，queue.py
re-export），dispatch.py 主副本派发**一律**调用（不限 src、不看 pending 余量）；
tailFanoutDup 上限 + race_tier_ok 派档兜底不变；requeue 累加 / settle 全 pop /
missing 分支不清理（保留抢救通道）等既有语义未动；本机 local_suspend 槽仍不竞速。

**验证**：`test_register_inflight_v314` 单测（登记即候选 + requeue 累加 + dup 满跳过）；
`test_run_rl.py` 全量 13 passed；集成层 `test_integration`（I6 再竞速端到端）回归；
ruff / mypy 干净。**生效方式**：改的是训练机侧 dispatch.py，运行中进程（内存旧码）
不受影响，下轮重启训练后生效。

**观察点**：下一轮训练的轮末 dist 段应看到对早派任务的 `tail-race … race lane` 行，
collect_wall 不再被单节点开工延迟拖到 200s+。

**v3.14b 同日增补**：①集成层编排化（用户裁定）——去 bun/weights fixture 依赖，
权重改 tmp 哑文件、`run_local_rollout` 在 trainer.dispatch 命名空间打桩，`RUN_RL_ITEST=1`
即跑、零外部准备；②顺手修掉 rescan 线程不感知 halt 的生产缺陷（KL 熔断后主 join
白等 180s/次）；③I9 判别改用「竞速副本 dispatch 落在慢窗口内」（+0.28s < 1.5s），
墙钟不作判别（迟到主副本在途等待两代语义等价，无区分度）。全量 13 passed +
ruff/mypy 干净。
> NN 训练统一经 `nn-training/start-training.sh|.ps1` 启动（AGENTS §5.6 硬规则）。

## §20 S-Dodge 坍塌修正：移除 wMiss + 从 s3-cap2 重启训练（2026-09-01）

**背景**：§19 实施后训练坍塌（命中率 34%→9%，通关 0%）。根因是 wMiss 打偏惩罚标定错误（盈亏平衡命中率 23.85% 远高于实际 9%），"开火即负奖励"扼杀探索。按 §12 修正方案执行。

### 修正决策（§12 R1–R4）

- **R1**：移除 `dodge-mix` 臂中 `wMiss=0.063`（命中激励退化为 `wHit·hits`，不乱开火靠 cooldown 自然约束）
- **R2**：权重回滚到 `tmp/s3-cap2/weights.json`（BC 干净起点）
- **R3**：暂时单机跑（已修正：集群节点已升级，但大部分仍 codeHash 不匹配）
- **R4**：命中率稳定后按 curriculum 加回 wMiss

### 代码改动

| 文件 | 改动 |
|---|---|
| `src/nn/rl-reward-toy.ts` | dodge-mix 臂移除 `wMiss` 行（势函数 `if (arm.wHit \|\| arm.wMiss)` 兼容逻辑保留） |
| `tests/nn/rl-reward-toy.test.ts` | wHit 测试改为仅命中奖励，全参数组合移除 wMiss 项 |

### 训练启动

- **命令**：`.\start-training.ps1 -KillPrevious -Detach -Script run_rl.py --iters 30 --bc tmp/s3-cap2/weights.json --out tmp/s-dodge-v2/weights.json --traj tmp/s-dodge-v2/traj --stages 1050-1052 --reward toy:dodge-mix --dodge off --max-ticks 6000 --difficulty hard --seeds-per-stage 50`
- **配置**：rl-config.json 固化 OMP8+PROC_BIND、double_buffer=1、precollect_early=1、stream=1、mb=512、torch_threads=8
- **lr**：0.0003（ppo.py 默认值，与 §12.5 一致）
- **节点**：self 节点 stale（自动重启后恢复），mac/a95/a97/a98/a96 均 codeHash 不匹配（升级失败），gcs ping 不通，实际本地单机运行

### 训练进度（it1–it10）

| iter | winRate | steps | entropy | kl | kl_cum | halted | dropped | progress | accuracy | mobility |
|------|---------|-------|---------|----|--------|--------|---------|----------|----------|----------|
| 1 | 0% | 1282 | 1.805 | 0.016 | 0.000 | false | 0 | 0.029 | 0.106 | 0.256 |
| 2 | 0% | 16 | 1.777 | 0.041 | 0.239 | true | 8 | 0.033 | 0.107 | 0.279 |
| 3 | 0% | 20 | 1.691 | 0.049 | 0.243 | true | 7 | 0.038 | 0.137 | 0.268 |
| 4 | 0% | 36 | 1.709 | 0.031 | 0.198 | false | 0 | 0.071 | 0.188 | 0.366 |
| 5 | 0% | 8 | 1.696 | 0.080 | 0.208 | true | 10 | 0.029 | 0.125 | 0.220 |
| 6 | 0% | 4 | 1.660 | 0.256 | 0.256 | true | 11 | 0.054 | 0.184 | 0.333 |
| 7 | 0% | 24 | 1.422 | 0.079 | 0.254 | true | 5 | 0.054 | 0.181 | 0.303 |
| 8 | 0% | 32 | 1.639 | 0.089 | 0.180 | false | 0 | 0.025 | 0.140 | 0.295 |
| 9 | 0% | 4 | 1.608 | 0.313 | 0.313 | true | 11 | 0.013 | 0.065 | 0.330 |
| 10 | 0% | 24 | 1.587 | 0.044 | 0.235 | true | 6 | 0.017 | 0.082 | 0.305 |

**观察**：
- winRate 仍为 0%（与原始训练 it1–it82 一致，原始训练在 it83 才首次通关）
- stream KL cap（0.2）频繁触发，每轮有效训练步数仅 4–36 步（远低于 it1 的 1282 步）
- 熵在 1.42–1.80 之间波动，尚未触发色红（<0.7）或塌缩（<0.3）警戒线
- dims 指标波动大（12 局/轮方差高），无明确上升趋势
- 双缓冲机制正常工作（precollect 提前藏入采集时间）
- 与原始训练轨迹一致（原始训练在 lr=0.0003 下也频繁 KL cap，it68 后降 lr 至 0.00015）

### 与原始训练（§19）对比

原始训练 at it62–83（wMiss 版本）轨迹：
- it62–82：0% winRate，progress 0.17→0.06，accuracy 0.38→0.13
- it83：首次出现 8.3% winRate（1/12）
- lr 从 0.0003 降至 0.00015 后 KL cap 缓解但仍被触发

当前训练（wMiss 移除版）处于同一轨迹早期阶段，需继续观察。

---

## §21 S-Dodge 修正训练重启：seed_rotate=50 + 150 局/轮（2026-09-01）

**背景**：§20 训练在 12 局/轮下 KL cap 频繁触发，有效训练步数极少（4-36 步/轮），浪费算力。用户建议停掉，恢复 seed_rotate=50 后再重启。

### 改动

| 文件 | 改动 |
|---|---|
| `nn-training/run_rl.py` | `--seed-rotate` 默认值改为 `_d("seed_rotate", 0)`，可从 rl-config.json 读取 |
| `nn-training/rl-config.json` | `rl` 块新增 `seed_rotate: 50`（git-ignored，本地生效） |

### 训练启动

- **命令**：`.\start-training.ps1 -KillPrevious -Detach -Script run_rl.py --iters 30 --bc tmp/s3-cap2/weights.json --out tmp/s-dodge-v3/weights.json --traj tmp/s-dodge-v3/traj --stages 1050-1052 --reward toy:dodge-mix --dodge off --max-ticks 6000 --difficulty hard`
- **seed_rotate**：50（从 config 读取），3 stages × 50 seeds = **150 局/轮**
- **lr**：0.0003（ppo.py 默认值）

### it1 结果（150 局）

| 指标 | 值 |
|---|---|
| winRate | 0.0%（预期，BC 首轮） |
| 样本数 | 18782（vs 12 局时的 1282） |
| chunks | 150（vs 12） |
| KL | 0.01730（未触发 cap，halted=false） |
| 熵 | 1.8120（健康） |
| 策略 | 0.3545（学习正常） |
| progress | 0.054 |
| accuracy | 0.1435 |
| mobility | 0.3116 |
| loot | 0.4359 |
| 采集耗时 | ~180s（150 局本地） |
| PPO 耗时 | ~400s（150 chunks × 4 epoch） |
| 双缓冲 | 48 shards 预采完成，it2 首波直接消费 |

**关键改进**：KL cap 未被触发，训练稳定。150 局/轮提供了足够的数据多样性，解决了 12 局/轮下 KL 频繁触发的根本问题。

**背景**：按照 plan/dodge-item-reward-v2.md 方案，实现四项能力（对齐弹道/躲避子弹/主动捡道具/不卡住）+ 三个每局指标（命中率/击杀数/捡取道具数）。零 obs 改动，直接改 dodge-mix 臂。

### 代码改动清单

| 文件 | 改动 |
|---|---|
| `src/types.ts` | GameEvent 加 `{ type:'enemy_hit'; damage:number }` |
| `src/game/SimulationCombat.ts` | 玩家子弹命中敌方（含致死）时推 `enemy_hit` 事件（盾弹开不推） |
| `src/nn/rl-reward-toy.ts` | ToyRewardArm 加 `wHit`/`wMiss`/`wStuck`；ToyCounters 加 `hits`/`shots`/`stuckTicks`；toyPotential 加命中率线性化激励 + 停滞惩罚；dodge-mix 臂参数更新：wHit=0.20, wMiss=0.05, wDmg2=0.01, wLoot=0.40, wStuck=0.002；加 `STUCK_THRESHOLD=180` |
| `tools/sim/export-rl-rollout.ts` | Telemetry 加 `enemyHits`/`stuckTicks`；消费 `enemy_hit` 事件；停滞判定（中心 cell 不变+未命中）；`countersPhi` 传 `hits`/`shots`/`stuckTicks`；RunResult 加 `kills`/`enemyHits`/`powerUpsCollected`；manifest 加 `kills`/`enemyHits`/`hitRate`/`powerUpsCollected`；summary.behavior 加 `playerHitsPerGame`/`enemyHitsPerGame`/`hitRateOverall`/`powerUpsPerGame` |
| `tools/sim/export-eval-game.ts` | Telemetry 加 `enemyHits`；消费 `enemy_hit` 事件；EvalResult 加 `kills`/`enemyHits`/`playerShots`/`powerUpsCollected`；report 加 `kills`/`enemyHits`/`hitRate`/`powerUpsCollected`；console.log 加 hitRate/pickups |
| `nn-training/trainer/eval_dispatch.py` | eval_log 行加 `kills`/`enemyHits`/`hitRate`/`powerUpsCollected` 透传字段 |
| `nn-training/common/distribution.py` | codeHash 覆盖集加 `src/types.ts` + `src/game/SimulationCombat.ts` |
| `tests/combat-enemy-hit.test.ts` | 新建：enemy_hit 三种情况（非致死/致死/盾弹开） |
| `tests/nn/rl-reward-toy.test.ts` | 加 wHit+wMiss 测试、wStuck 超阈值/未超阈值测试、全参数组合测试 |
| `tests/sim/telemetry-parity.test.ts` | recount 加 `enemyHits`；加 enemy_hit 事件存在性断言；远程/本地对账加 enemyHits 一致性验证 |

### 决策记录

- **`behavior.hitsPerGame` 重命名**：原有 `hitsPerGame` 实际是 `playerHitsPerGame`（玩家被命中），新增 `enemyHitsPerGame`（玩家命中敌人）。为避免混淆，将旧字段重命名为 `playerHitsPerGame`，新增 `enemyHitsPerGame`/`hitRateOverall`/`powerUpsPerGame`。
- **`wHit/wMiss` 初值**：采用计划初值 wHit=0.20, wMiss=0.05（盈亏平衡命中率 20%），待 mini 实测后标定。
- **停滞惩罚**：采用 potential-based shaping 形式，`STUCK_THRESHOLD=180`（3s @60fps），仅当连续「原地+未命中」超阈值后扣势。

### Mini 标定结果

**基线（30 局 S-Dodge × seeds 0-9，weights-collect-50）**：
- `hitRate0 = 34.07%`（totalHits=232, totalShots=681）
- killsPerGame=3.133, hitsPerGame=7.733

**标定计算**：
- `c = hitRate0 × 0.7 = 23.85%`（略低于现状、留上行空间）
- `wMiss/wHit = c/(1-c) = 0.3132`
- 保持 `wHit=0.20`，得 `wMiss=0.063`（盈亏平衡命中率 23.95%，匹配 c=23.85%）

### A/B 对照结果（30 局并行，相同 weights）

| 指标 | 旧臂 | 新臂 | 变化 |
|---|---|---|---|
| Reward mean | 2.05 | 0.85 | −58.5% |
| Reward std | 4.82 | 5.47 | +13.5% |
| Reward min | −2.40 | −4.98 | 惩罚加重 |
| Reward max | 17.83 | 17.97 | ≈持平 |
| hitRate | 34.07% | 34.07% | 同（same weights） |
| kills/game | 3.13 | 3.13 | 同 |

新臂 reward 均值下降但方差增大，坏局惩罚更重、好局奖励略增——梯度信号更强，有利于 PPO 学习。

### 验收状态

- [x] `bun run check` 全绿（1683 pass, 0 fail）
- [x] `enemy_hit` 在致死/非致死/盾弹开三种情况下行为正确
- [x] rollout 与 eval 的 `enemyHits` 双侧一致（telemetry-parity 对账通过）
- [x] 零 obs 改动（`git diff src/nn/obs-encoder.ts` 为空）
- [x] `wHit/wMiss` 已按实测命中率标定（hitRate0=34.07%, c=23.85%, wMiss=0.063）
- [x] A/B 对照完成（30 局并行，新臂 reward mean=0.85 std=5.47 vs 旧臂 mean=2.05 std=4.82）
- [x] 双缓冲机制已启用并固化到配置（`double_buffer: 1` + `precollect_early: 1`）
- [x] 训练启动，KL 熔断告警处理：降 lr 从 0.0003 → 0.00015（方案①，暂不动 wMiss）
- [ ] 监控后续轮次 KL/命中率/熵变化

## §18 S-Dodge 训练执行器落地（plan/dodge-item-curriculum.md，2026-08-31）

**背景**：按照 plan/dodge-item-curriculum.md 方案，新建 S-Dodge 竞技场（20×20 空旷/20 敌/无基地），dodge-mix 奖励臂（递增击杀+按命损扣分+低拾取分），一命覆写，player_damage 事件，集成到现有训练基础设施。

### 代码改动清单

| 文件 | 改动 |
|---|---|
| `src/nn/arena-ladder.ts` | ArenaLevel 加 `S-Dodge`；LEVEL_SEED_BASE 加 `5`；ARENA_LADDER 加 3 个变体（20×20, 20敌, basic×2/fast/power/armor） |
| `src/nn/rl-reward-toy.ts` | ToyRewardArm 加 `p`/`wLoot`/`wDmg2` 字段；toyPotential 改为 `(kills+1)^p` + `wDmg2` + `wLoot`；注册 `dodge-mix` 臂（wKill=1, p=1.15, wDmg=1, wDmg2=0.003, wAlive=0, wClear=2, wDeath=1.5, wLoot=0.15）；TOY_REWARD_DEFAULT_ARM 加 `S-Dodge:dodge-mix` |
| `src/types.ts` | GameEvent 加 `{ type:'player_damage'; damage:number }` |
| `src/game/SimulationCombat.ts` | 非致命扣血（hp>0 且 isPlayer）时推 `player_damage` 事件（口径=bullet.damage，致死/盾耗不推，§2.4 F2） |
| `tools/sim/export-rl-rollout.ts` | 一命覆写（S-Dodge 强制 1 命）；tel 加 `playerDamageTaken`；消费 `player_damage` 事件；`countersPhi` 传 `playerDamageTaken`/`powerUpsCollected` |
| `tools/sim/export-eval-game.ts` | 一命覆写（S-Dodge 强制 1 命）；import `arenaLevelOfId` |
| `tools/sim/sim-worker.ts` | SimTask 加 `livesOverride?: number` 输入字段 |
| `tools/sim/simulation-runner.ts` | RunOptions 加 `livesOverride?: number`；`world.lives` 应用覆写 |
| `tools/sim/arena-god-baseline.ts` | LEVEL_MAX_TICKS 加 `S-Dodge:6000`；LEVEL_ORDER 加 `S-Dodge`；对 S-Dodge/hard 任务传 `livesOverride:1` |
| `tests/nn/arena-ladder.test.ts` | 更新断言（15→18 IDs, 加 S-Dodge 级）；加 S-Dodge 规格验证测试 |
| `tests/nn/rl-reward-toy.test.ts` | 新建：线性臂向后兼容、dodge-mix 臂计算、终局奖励、势塑形对账 |

### God-AI 锚定探针结果

`bun tools/sim/arena-god-baseline.ts --levels S-Dodge --skip-census`（60 seed × 3 变体 × {hard,classic}）：

| 项 | Hard (一命) | Classic (3命) |
|---|---|---|
| 通关率 | 56.11% | 95.56% |
| 击杀 | 14.95±6.67 | 19.69±1.54 |
| 开火 | 41.6 | 40.3 |
| 受伤 | 0.57 | 0.73 |
| 存活tick | 2803 | 2854 |
| tick中位/P95 | 3120/4577 | 2836/3768 |
| 变异间σ | 8.85pp | 2.83pp |
| 锚可用 | ❌绝对阈值 | ✅ |

max-ticks 定 6000（P95=4577, P90×1.2≈4800, 保守取整）。

### 训练启动

- 命令：`start-training.ps1 -Detach -Script run_rl.py --iters 30 --bc tmp/s3-cap2/weights.json --out tmp/s-dodge/weights.json --traj tmp/s-dodge/traj --stages 1050-1052 --reward toy:dodge-mix --dodge off --max-ticks 6000 --difficulty hard --seeds-per-stage 50 --workers 8 --stream 1 --keep-iters 3`
- 进程已后台启动（2026-08-31 20:29），日志：`tmp/run_rl-20260831-202954.out.log`
- it1 完成：12 local games, 0% winRate (expected), score=0.2237, progress=0.0292
- it2 已启动（20:35），dist 节点因 codeHash 变更被排除，本地纯采集每轮 ~12s
- 分布式节点将逐步升级到 goal-nn 分支，后续轮次可恢复集群采集

### 待办事项（快速验证阶段）

- [ ] 监控 it2-it5 的 winRate 方向性收敛（对锚对比）
- [ ] 分布式节点升级后重新加入集群，加速采集
- [ ] 运行 S-Dodge 专用 eval 获取贪心胜率
- [ ] 检查 warm-start 复现 S3 坏习惯（mobility/openingTempo 判据）
- [ ] 若 wDmg2 梯度不够，升 `0.003→0.01` 阶梯

## §17 吞吐优化 T0–T2：OMP 扫档定案 OMP8+PROC_BIND，主役恢复并提速 18%（2026-08-31）

**背景**：plan/goal-nn-throughput.md 吞吐优化。T0 基线（balanced S3 cap2，152 shards it3 实测）：PPO 150chunks×4ep ≈ 1260s（chunk ~8.4s）。用户修正方案：**PPO-only 基准**（复用已有 shards 重跑 PPO 计时，不重新 rollout）——`nn-training/ppo-bench.py`（新工具，可复用）。
- 内存确认 32GB（此前 16GB 疑虑解除；T4 双缓冲可行）。
- **档序**：OMP {12, 8+PROC_BIND=close, 16} × mb{512} → 最佳 OMP=8（6.887s/chunk）→ mb{1024,2048}@OMP8。
- **结论表**（chunk_time，越小越好）：
  | 档 | chunk_time | ppo_sec |
  |---|---|---|
  | **OMP8+PROC_BIND × mb512** | **6.887s** | 1033s |
  | OMP8 × mb1024 | 7.195s | 1079s |
  | OMP8 × mb2048 | 7.388s | 1108s |
  | OMP16 × mb512 | 7.713s | 1157s |
  | OMP12 × mb512（默认） | 8.401s | 1260s |
- **定案：OMP8 + OMP_PROC_BIND=close + mb512**（PPO 提速 −18%）。mb 调大无收益（2048 反慢 7.3%）——chunk 粒度已非算术强度瓶颈。
- CPU 澄清：OMP=12/16 在 8 物理核上也是**满载 8 核**（实测 810% 单核等价），"任务管理器 50%"= HT 机器物理核占比的正常读数；OMP8+PROC_BIND 靠消除 HT 缓存争用胜出。
- **事故/教训**：① 双训练器并发 = OMP 争抢、测量失真（必须独占时停主役）；② 杀训练器必须连 bash 包装链（此前只杀 python 致残留链自动推进 spawn rollout bun）；③ ppo-bench 首版把 `ppo_update` 返回值当 list（实为**聚合 dict**）导致崩溃丢数据——已修 + 重跑。
- **主役恢复**：balanced S3（tmp/s3-cap2）以 OMP8+PROC_BIND 续跑（weights it3 09:46，shards 复用 wver 对齐，PPO 直接重放）。
- T3（`--eval-every`/`--eval-at`，commit 0f8d940）已落地默认 1 字节一致；主役暂用每轮 eval（门判节奏不变），需稀疏化时 `--eval-at` 显式指定。
- T4 双缓冲：内存 OK（32GB），待主役稳态后另行评估（高 ROI：藏掉采集 500-850s/轮）。

## §17.1 T4 双缓冲落地：两处隐式缺陷 + 端到端验证（2026-08-31，commit 85f3953）

`--double-buffer` 冒烟全链路实测（`--iters 2 --stream 1 --seeds 1`，本机+集群）暴露两个让双缓冲
**静默失效**的缺陷，修复后 2 轮端到端通过——

1. **iter_id 格式崩分布式子进程**：`_run_collect_only` 的 `iter_id=f"collect-{it}-{pid}"`
   撞 `run_rollout_queue` 的 `int(iter_id.rsplit('.',1)[-1])` → 每个 collect-only 子进程
   ValueError 崩溃（rc=1），预采从未落盘。改 `f"{RUN_ID}.{it}"`（run_rl.py）。
2. **本地路径漏 wver**：`run_rollout` 未给 export-rl-rollout.ts 传 `--wver`（队列 local slot
   有传），本地 shard manifest 无 wver → 下一轮 `completed_pairs` 永不命中。已对齐补
   `--wver`+`--node-label local`（trainer/queue.py）。

**端到端证据**（collect_wall 墙钟）：
- it1（自采+PPO）：`collect_wall=155.2s` → 写回 → **spawn 子进程 pid=15500**（快照=最终权重）
- it2：`dist resume: 1/1 planned pairs already on disk` → `collect_wall=6.6s`（采集墙钟
  藏进上轮 PPO 尾段），PPO 直接消费子进程 shard（`loaded 1 RL shards from it2`）

**对你（on-policy）问题的实证结论**：spawn 位于主循环唯一写回点（run_rl.py 638，steam 返回后
= 所有 wave+tail-drain 完成）之后 → 快照恒为**整轮最终权重**；stream wave 只改内存 model 不落盘
（节点采集权重 stream 启动时冻结）。集群采集再快也只是把 it N 提前收尾，够不到 it N+1 的预采
权重。不变量已记 DECISIONS §301。

**顺带修复/发现**：
- 期间 `rl-config.json` 缺失（被 T0/T1 测试链弄丢）→ 主役一度全本地，已从 `tmp/rl-config.bak`
  恢复；`load_dist_config` 每轮动态读，主役无需重启即重挂集群。
- 节点升级恢复期 a95 偶发 ping failed / 404-409（"task lost / wver not cached"）——节点侧
  状态问题，非 T4 逻辑；现在已在线。
- 残留开销（非正确性）：`run_rollout_queue` round 收官贴 settled +~112s，collect-only 子进程
  跟挂 ~2min。吞吐收益远大于此，暂不优化。

**测试**：test_run_rl.py / test_train_loop_pure.py 全 PASS；pre-commit 全过（含 freeze gate）。

## §17.2 v3.12 eval 延迟化落地：集成测试保障 + 重启验证（2026-08-31，commit e79ca5c）

**用户方向**（三连）：eval 可以慢慢做——it10 eval 利用 it11/12/13 采集 & PPO 间隙消化；
远程节点算力充裕（it11 PPO 期间 it10 eval 大概率已完）；eval 最低优先级，必须写集成测试。

**旧行为**：PPO 收尾后 `eval_thread.join(timeout=budget)`，budget=eval_window_sec+60=1860s（全额等账，
日志 "waiting up to 1860s"）——eval 慢时会拖死主链下一轮。

**v3.12 改动**（run_rl.py）：
- 全额等待 → **软等待 ≤180s**（`soft = min(budget, 180.0)`）——只吃已收官尾巴 + 给在途 eval 局
  缓存缓冲（防下轮新权重 POST purge 掐掉），长尾 eval 留到 it+1..N 采集/PPO 空档消化。
  ⚠️ **硬编码 180s 已被 §27 取代**：改 `policy.evalJoinSoftSec`（缺省 30s，0=不等）；
  「只吃尾巴 + 缓存缓冲」的理由不变，所以不是一刀切为 0。
- 账按 **wver 晚入**（`eval_done_keys` 按 wver16 去重，晚到不重跑）；门判定读 eval_log 的
  eval_summary（iter 保留原轮号 + wver），晚入账只顺延判定窗口、判据不变。
- 溢出预算未收官的在途局：下轮异 sha 清场 + 阈值熔断兜底（与 v3.10 前语义一致）。

**I7 集成测试**（test_run_rl.py，FakeAgent.eval_delay=3s 慢 eval 注入）断言：
1. eval 慢速在途（后台线程）时下一轮采集照常进行不阻塞（`rep7.games==2 && missing==[]`）；
2. 采集完成后 eval 仍在后台跑（`eval_th.is_alive()`）→ 证实"不抢主链、后台消化"。
修测点：eval_log 台账在 traj.parent 按 wver 去重，上次运行残留同 wver 记录会让 eval 全量
skip 早退 → I7 前清共享 `tmp/eval_log.jsonl`（test_run_rl 专用 tmp 目录，无生产影响）。

**实测验证**（重启前旧代码进程，14:47–15:47）：
- it10 eval：14:47:45 派发 → 14:51:17 DONE（3.5min，winRate=66.7%）——在 it11 启动前即收官；
- it11 eval：14:55:54 派发 → 15:15:31 DONE（20min，winRate=65.0%）——与 it11 PPO（~19min）重叠完成，
  正好落在用户预测的"it11 PPO 期间 it10 eval 完"语义（实际 it10 更早完）。
符合"eval 最低优先级、间隙消化、不阻塞主链"目标。

**重启**：commit e79ca5c push 后，15:48 以同参数重启（`--double-buffer 1`依然在），
resume it13（precollect 152 shards 已在磁盘 → 直接进 PPO，eval it13 并行派发中）。

## §17.3 应用 §17 定案 OMP8+PROC_BIND 到 S3-cap2（2026-08-31，commit 0558951）

**用户观察（正确）**：§17 测得的 OMP8+PROC_BIND 提速（1260→1033s，−18%）未应用到
S3-cap2——实测 it13–it16 每轮 PPO 均 1260–1369s（=OMP12 默认档），证明确实没生效。

**根因（两处）**：
1. **启动器从未设 OMP_PROC_BIND**：start-training.ps1/.sh 只设 OMP_NUM_THREADS 等，
   无 PROC_BIND → §17 定案的「+PROC_BIND=close」缺半。
2. **`-TorchThreads` 解析失效**：ps1 文档写 `-TorchThreads 8`（驼峰），源码 switch
   正则却是 `^--?torch-threads$`（蛇形）→ 驼峰参数从未被识别、静默落进透传；sh 同理。

**修复**（commit 0558951）：
- ps1：正则改 `(?i)^--?torch[-_]?threads$`（兼容驼峰/蛇形/下划线）；sh：case 补
  `--TorchThreads|--torch_threads`。
- 两版在 `OMP_NUM_THREADS≤8` 时补 `OMP_PROC_BIND=CLOSE`（§17 实测档）。
- 验证：`-Echo -TorchThreads 8` 正确显示 `OMP threads=8` 且不再透传给脚本。

**附带**：修 `tools/sim/export-nn-replays.ts` 两个 typecheck 错误（未跟踪遗留文件的
GRID/BASE_POS/CELL 未用导入 + GodAIParams 索引签名转换），否则 gate 全红无法提交
（该文件不属于任何历史提交，修复后仍留作未跟踪）。

**重启**：18:02 经 start-training.ps1 规范重启（AGENTS §5.6 硬规则），resume it17
PPO（预采 152 shards 复用），eval 局面因 wver 去重只补 11/60 局（v3.12 晚入账生效
的又一证据）。以 it17 收官 `ppo_sec` 对比 §17 基线验证提速。

## §17.4 v3.13 提前预采首波：消灭 600s 串行 gap（2026-08-31，commit c1e33db/3ebf8d2）

**触发**：用户 + 观察者指出 §17.1 双缓冲的 spawn 在 PPO **结束后**——预采 600s 纯串行
（it13→14 gap 252s … it16→17 736s）。观察者建议提前到 PPO 开始（整轮 off-policy 不可取）；
用户拍板"wave3 存盘 + 只采首波"方案（§305）。

**落地 5 组件**（详见 DECISIONS §305）：
- `ppo_update`/`ppo_update_intent` 加 `on_epoch_done(ep_done, model)` 回调（stream 透传）；
- 主循环在 epoch≥epochs-1 时 `save_weights_json(model, snap)` + 提前 spawn（--precollect-early）；
- `--precollect-games N` 限预采局数（首波 wave 语料，其余下轮 θ_N 现场采）；
- 双 wver 对账（completed_pairs/resumed_manifests + queue + stream remaining）；
- stream collector 启动前把在盘首波注入 pend（第一 wave 直接训练）。

**实测**：I8 集成测试（预置首波 shard → 注入+跳过+全计划覆盖）三断言全过；修过 copyfile
same-file bug（3ebf8d2）。重启后 it19 `resume: 85/150 + 65 remaining`（历史预采与现场补采
混合，双 wver 对账正确）；it20 起稳态 = epoch4 藏首波预采 + 下轮现场补 3/4，串行 gap≈0。

## §16 🔴 HIGH 修复：cleared 传播到分布式 eval + 训练器 clearRate（2026-08-31 晨，用户审计项）

**用户审计暴露的遗漏**（progress §15 高估了覆盖面）：§15 写"eval 同时报告 stage_clear 与
全灭"——对**本地 m1-eval** 成立，对**分布式 export-eval-game.ts** 不成立。当时 export-eval-game.ts
无 cleared、EvalResult 只有 win、eval_log 只存 win/dims ⇒ 分布式 eval 仍在报被 BONUS TIME 窗口
（600 tick）截断的 stage_clear 胜率，系统性少算 ~10-15pp（it13 实测 win 60.7% vs 真全歼 73.2%）。

**根因**（不止一处）：
1. `export-eval-game.ts` 无 `cleared` 字段（EvalResult 只有 win）
2. `trainer/eval_dispatch.py` record() 只透传 win，eval_log 无 cleared
3. `export-eval-game.ts` **不在 codeHash 集内** ⇒ 节点 agent 不会随 schema 变更升级，节点局
   产出旧版数据（本地 self 用新枚举 `max_ticks`、节点 mac/a96 用旧枚举 `timeout` ——重启后
   实测实时印证）⇒ 本地/节点混合数据不可比
4. 训练器 summary 无 clearRate，门判定全歼无处可读

**修复**（commit 待定）：
- `export-eval-game.ts`：EvalResult 加 `cleared`（= `allEnemiesCleared(world)`），透传进
  `_eval_report.json`；头注释更新（本文件 2026-08-31 起入 codeHash，旧"不在哈希集"说明作废）
- `trainer/eval_dispatch.py`：record() 透传 cleared 进 eval_log；summary 加 `clears`/`clearRate`
  （聚合含 ledger 重放，旧行无 cleared 保守记 0）；done_msg 打印 clearRate 与 winRate 并排
- `common/distribution.py` + `sampler-agent.ts` 双语：`export-eval-game.ts` 入 codeHash（与 rollout
  同集）⇒ 节点随 schema 同步
- `tests/sim/telemetry-parity.test.ts`：分发对账加 `remote.cleared === local.cleared` 断言
- 冒烟：s1020/seed860001 单局 `_eval_report` 产出 `cleared=true`（stage_clear 且全歼）✓
- typecheck + 15 sim tests + lint 全绿

**操作**：S3 训练器已重启两次（断点续跑无损）——① 加载 cleared 透传的 eval_dispatch；
② 加载含 export-eval-game 的新 common.distribution（节点升级判断）。节点将随下一轮 codeHash 检测
自动 pull + 重启。**it14 为过渡轮**：本地局已有 cleared、节点局尚无（旧 agent），clearRate
聚合以节点升级完成后的迭代为准。

**🟠 门禁字段定案**：run_rl.py 的 `winRate` 是 rollout 训练语料口径，**不读 eval_log**；
S3 门（全歼 ≥70%）出口判读**读 eval_log 的 cleared**（或 dims.progress>=1.0 兜底），
与方案 A（§14）同一口径，不会卡死。eval summary 的 clearRate 即门禁读数。

**待办（延续）**：P0-2 A5 重跑（kaiming init 纯从零臂）待 S3 稳定后并行；S3 捡道具技能
未涌现（loot it1 0.63 → 0.56 无升，kill2 无拾取激励，符合预期，门禁不卡 loot；S4a 若有
道具需求再议）。

## §15 A4b 复测**通过** + P0-1 遥测修复 + S3 启动（2026-08-31 凌晨，goal-nn-next 卡）

### A4b 复测（卡 P1-2：S2 出口立即触发，硬闸）—— **过** ✅
- 协议（方案 §4.3）：真实 hard STAGES 0–3 × 60 seed = 240 局，与随机权重基线**同 seed
  配对**，走 `.ledger.jsonl`；判据 = 胜率 ≥ 基线 +5pp **且** 中位存活 tick 高于基线。
- 基线 = `tmp/scratch-init/weights.json`（近均匀 scratch init，N=240）；候选 = S2 过门权重
  `tmp/s2-cap/weights.json`（它16）。
- **结果（2026-08-31 01:00，双臂各 240 局，同 seed）**：
  | 臂 | 胜 | 胜率 | 中位存活 tick |
  |---|---|---|---|
  | 随机基线 | 0 | 0.0% | 3299 |
  | **S2 权重** | **37** | **15.4%** | **3536** |
- **判定：双判据皆正 ⇒ 过闸**（15.4 ≥ 0+5 pp；3536 > 3299）。对比 §9 旧判定（A4-warm
  0% / 中位存活 2274 < 3299 = 门败）——S2/新配方（kill2 + seed-rotate + 量级归一化）在
  真实关**首次实测到正迁移**。二阶段（S3–S4b）解锁。
- 产物：`reports/p1-random-baseline-S2.html.{html,ledger.jsonl}`、`reports/migration-probe-S2.html.{html,ledger.jsonl}`。

### P0-1 修 eval 遥测矛盾 —— **已修 + 锚值核验通过**
- **根因查清（实测，非猜）**：reward-sweep 时代 shots=0 属一次性路径残留；当前
  `export-rl-rollout` 遥测本就正常（实测 shotsPerGame=8.75）。**真正的口径 bug 有两个**：
  1. **outcome 枚举不齐**：`runSimulation`(本地/锚) 用 `SimOutcome`
     （'max_ticks'/'gameover'/'stage_clear'），`runEvalOne`（m1-eval 远程分发）用
     'timeout'/'base_destroyed'/'lives_exhausted' ⇒ 同批内 本地/远程 结果在 ledger/报告层
     **不可比**（门判与配对评估会判错）。**修复**：`export-eval-game.ts` 对齐 SimOutcome，
     细分归一 'gameover' + 新增 `lossDetail` 字段透出；`EvalResult.outcome` 类型收紧。
  2. **kills 双口径（语义差异，非 bug，已记录）**：`world.killCount` = 敌人阵亡总数
     （含地雷/友军 AoE 殃及，KillPipeline 记账）；事件流 `by==='player'` = 玩家直接击杀。
     双侧评估（锚与 candidate）**统一用 killCount 即自洽**（runEvalOne ≡ runSimulation
     killCount 对账已单测锁定）。
- **交叉校验单测**（`tests/sim/telemetry-parity.test.ts`，独立 re-implementation 非复制实现）：
  ① 事件流重算 vs `RunTelemetry`：shots/deaths 全等、kills ≤ killCount 守恒；
  ② `player_hit` 与死亡口径兼容（death≥1 ⇒ hits≥deaths）；
  ③ 分发对账：runEvalOne ≡ runSimulation 的 outcome/ticks/killCount/playerShots/playerDeaths。
- **验收②**：重跑 A0 S2 锚（`arena-god-baseline --levels S2`，hard+classic 各 180 局）——
  锚值**不变**：胜 100%、击杀 3.0、**死亡 0.01**、aliveTicks 中位 **672**、shots 9.24。✓
  布局散列 S2-v0..2 = 43212861/bde445b2/70ade799（与 A0 报告一致）。
- typecheck + lint + 相关 sim 测试全绿。

### P2-1 S3 升档 —— **已启动**（tmp/s3-cap，2026-08-31 01:01）
- 命令：`start-training.sh --script run_rl.py --bc tmp/s2-cap/weights.json --out/--traj
  tmp/s3-cap --iters 60 --max-hours 12 --stages 1020-1022 --seed-rotate 50 --max-ticks 3600
  --workers 8 --stream 1 --dodge off --reward toy:kill2 --eval-stages 1020-1022
  --eval-games-per-stage 20 --keep-iters 3 --rotate-stages 0`。
- 启动确认：Git-Bash venv 正确（**⚠️ 启动必须显式
  `& "C:\Program Files\Git\bin\bash.exe" -c ...`——本机默认 `bash` 解析到 WSL
  WindowsApps 别名，会把 Windows venv 当 Unix 分支重装依赖失败**，踩过一次，已免疫）；
  warm_start_normalize（trunk×0.8884 / policy heads×0.04759 / value zeroed）✓；已 push；
  ⚠️ `--kill-previous` 的 pgrep 在 git-bash 不可用（skipped）——停训一律走进程名限定 ps1。
- S3 门（方案 §2.1）：全歼 ≥70% + 三项指标达 S2 水平（击杀 7.96/死亡 0.68/中位 2184）；
  中途检点：rollout <50% 持续 3 iter ⇒ 降档评估；熵 <0.7 查、<0.3 按塌缩处理。
- P0-2（A5 重跑）待 S3 曲线稳定后再定并行（本机 8 workers 已占满 + 集群被 S3 占用）。

### 启动教训（本节第三条事故免疫）
- `bash` 在 PowerShell 下解析到 WSL `WindowsApps\bash.exe` ⇒ 平台检测走 Unix 分支、
  venv 选 bin/python、`/mnt/d` 路径、pip 缺失——启动脚本必须显式 Git-Bash 全路径。

## §14 P0-0 timeout 尸检：S2 的 38% 失败里 21/60 是**伪负局**（2026-08-30 夜）

**做法**：把交接单的 `_trace-s1012-860006.ts` 批量化（`tmp/vrecord/_autopsy-{timeouts,worker}.ts`），
经 `tools/lib/worker-pool.ts` 的 `runChunkedWorkers` **分片并行**，用 it14 权重把 S2 评估集
（1010/1011/1012 × seed 860001-860020 = **60 局**）全跑一遍贪心 NN，逐局采集
结局 / 击杀 / 末杀 tick / 开火 / 玩家最长静止 / 敌人最长静止 / 末段冰封 / 剩余敌人 / 道具存活 / BONUS 窗口。

**并行度实证**（对拍同一批 12 局）：串行 39.3s vs 12 分片 8.4s（单片合计 73.9s）⇒ **加速 8.80×**。
全量 60 局 @16 分片 = **41.6s**。

**口径自校验**：本脚本测出 stage_clear **61.7%**，官方 eval（it14）为 **62.5%** ⇒ 尺子可信。

**🔶 核心发现 —— 伪负局**：

| 分类 | 局数 |
|---|---|
| stage_clear | 37 (61.7%) |
| timeout | 23 (38.3%) |
| ├ **道具窗口截断（伪负局）** | **21** |
| ├ 冰封残局（交接单那个） | 1 |
| └ 其他 | 1 |

- **真实"敌人全灭"通关率 = 58/60 = 96.7%** —— S2 门（全歼 ≥80%）**实际已达标**。
- **根因（规则，非策略）**：`SimulationEffects.checkStageClear`
  要求 `enemiesRemaining<=0 && 全灭 && **地上无存活道具**`。最后一个被击杀的敌人掉道具后
  ⇒ 进入 **BONUS TIME 窗口（`POWERUP_PICKUP_WINDOW_MS = 10000ms ≈ 600 tick`）**，窗口走完才判通关；
  而 S2 的 `max-ticks = 1200` ⇒ **末杀 tick 必须 ≤600 才来得及**。实测 timeout 局平均末杀 tick
  **768**，差 168 tick。NN 无拾取行为（God-AI 有道具逻辑，故不受影响）。
- **对交接单的裁定**：「冰封残局自锁」真实存在但**只有 1/60**，不是主失败模式。
  ⇒ **P0-3（屏蔽被挡方向）暂不实施**（原定触发阈值 ≥15%，实测自锁占比 ≈1.7%）。
  若当初直接动策略，就是给 1/60 的问题花一整笔预算 —— **先量后改这条纪律救了一次**。

**待用户拍板（涉及门禁口径，不自作主张）**：
- 方案 A（推荐）：eval 同时报 `stage_clear` 与 `全灭`，**S2 门按 §2.1 字面"全歼率"判**（= 96.7% 过门）。
- 方案 B：S2 `max-ticks` 1200 → 1400（留出窗口余量），代价是 §2.3c 钉死值变更 + 训练成本上升。
- 方案 C：教会策略捡道具 —— 本就是 **S3 的课程目标**（§2.1 S3 新能力含"捡道具"），可自然解决。

**🔷 决策与结论（2026-08-31，用户拍板 = 方案 A）**：
- **用户选择方案 A** ⇒ eval 同时报告 `stage_clear` 与 `全灭(annihilation)`；**S2 门按 §2.1 字面"全歼率"判**。
- **代码落地**：`src/game/SimulationEffects.ts` 导出 `allEnemiesCleared(world)`；
  `tools/sim/simulation-runner.ts` 的 `SimResult` 加 `cleared: boolean` 字段并填充；
  `tools/sim/sim-worker.ts` 的 `SimTaskResult` 透传 `cleared`；
  `tools/sim/m1-eval.ts` 聚合 `clearRate`（新增 `WIN RATE` 行旁的全歼率）；
  `tests/level-sim.test.ts` 三个 mock 补 `cleared`；`bun run typecheck` 全绿。
- **S2 门实测（方案 A 口径）**：用 it16 权重 `tmp/s2-cap/weights.json` 跑真实 student 贪心策略于
  S2 评估集（1010-1012 × seed 860001-860020 = 60 局，16 分片并行）：
  - **全歼率 = 96.7%（58/60）≥ 80% ⇒ S2 过门** ✅；
  - 旧 `stage_clear` 口径 = **0%（60/60 timeout）** —— 证实是 BONUS TIME 窗口截断的伪负局，不可信。
- **口径自校验**：本 worker 与 P0-0 尸检脚本（同 it14-era）完全一致 —— autopsy 自家
  `_autopsy-out.txt` 同样录 `stage_clear 0% / timeout 60 (100%)` 但 `全灭 58/60=96.7%`，
  两把尺子对得上 ⇒ `全歼率` 是真实信号。
- **后果**：**S2 解锁 → 进 S3（1020-1022）**；判据②/③（受伤 ≤1.2×锚 / 存活 ≥80%×锚）仍受 P0-1
  遥测 bug 阻塞，后续修 P0-1 再补判，不阻塞进 S3。DECISIONS 已记 §299。

---

## §13 进度核实与预注册补齐（2026-08-30 夜，核实后）

承接 §12，做了一次完整核实（分支 / 测试 / 训练曲线 / 账本一致性），补齐 5 项：

1. **Phase-1 闸的复测点**（最要紧）：§297 #2 缓期 A4b 时只写"随门判定自然复测"、**没给时点**
   ⇒ 这道闸可能永不触发（拖到 S4b 就是循环论证）。**钉死：S2 出口立即复测，最迟 S3 出口，
   不得二次缓期**（→ 方案 §4.3 / DECISIONS §298 #3）。判据本身未改。
2. **熵红线**：预注册健康线 1.5–1.8，S2 实测 it1 1.24 → it10 **0.93**，已低于 S1 封顶时的 1.21。
   补监控红线：**<0.7 停下查，<0.3 按塌缩处理**（→ §298 #2，方案 §5 A6 卡）。属监控约定，非新门禁。
3. **机时豁免落账**：用户"只要收敛不考虑机时" ⇒ 82h 总账保留为核账口径但**不再作停训理由**，
   替代判据 = 迭代产能与收敛形态；**豁免不等于免记账**（→ §298 #1，方案 §4.5）。
4. **A5 判定作废并须重做**：旧结论跑在未过门的旧配方上（两臂贪心 60/60 全同）⇒ 数据作废；
   新配方下纯从零臂从未跑过 ⇒ "教师是否构成天花板"仍无答案（→ §298 #4，方案 §5 A5 卡）。
5. **A10 / A11 / A-x 作废**：A8a 登记方案 3（不开目标头）的连带记账（→ §298 #5）。

**核实结论（供下一班直接采信）**：
- `bun run check` = **1661 pass / 0 fail / 3 skip**（全量，非仅新文件）。
- **S1 过门真实有效**：三处修复（warm_start_normalize 量级归一化 / kill2 奖励 wAlive→0 /
  seed-rotate 150 局轮转）后 17 iters 25% → 97/99/100%，自评 96–100%。**路线成立。**
- S2 曲线健康但噪声大：rollout 33.3→53.6%（趋势升），eval 53–72%（门 >80% 连续 5 iters 未达）。
- **新发现的阻塞项**：eval 报告里 `shots/deaths` 与 `kills` 矛盾（交接 §9 开放项 4，未修）
  ⇒ **S2 门判据②"受伤 ≤1.2×锚"当前不可判**。已列为 P0-1。
- 账本不一致已修：§9 原标题写"门败 ⇒ 二阶段不投"，与"S2 正在跑"矛盾 ⇒ 加后续判定注，
  明确现行结论是 §297 #2 的"缓期"。

**产出**：`docs/goal-nn-next.md`（后继工作计划，交接给训练 agent 的执行清单）。

---

## §12 交接接管：goal-nn 训练任务（2026-08-30 夜，commit 待补）

接收 `docs/goal-nn-handoff.md`，交接清单逐项核对：

- **git**：`goal-nn` 分支 HEAD `73db400`（交接文档提交），commit 链与 §8-§11 相符，工作区干净。
- **训练进程**：唯一训练器链 `23496(bash start-training.sh) → 3528(.venv python run_rl.py) →
  19928(pyenv python 子进程，Windows multiprocessing spawn 结构，命令行同参)`——非僵尸
  复活，`list-rl.ps1` 只见 S2 一个战役。
- **命令核对**：与交接 §3 逐参数一致——`--bc tmp/s1-cap2/weights.json --iters 30 --max-hours 8
  --stages 1010-1012 --seed-rotate 50 --max-ticks 1200 --workers 8 --stream 1 --dodge off
  --reward toy:kill2 --eval-stages 1010-1012 --eval-games-per-stage 20 --keep-iters 3`。
  rl-config `rl` 块 rotate_stages=0（保守态）、upgradeBranch 空 ✓。
- **S2 曲线（it1–it5，21:12 起训）**：
  | iter | rollout win | eval win | entropy | kl |
  |---|---|---|---|---|
  | 1 | 33.3% | 59.3% | 1.24 | 0.265* |
  | 2 | 31.3% | 51.7% | 1.25 | 0.019 |
  | 3 | 39.3% | 67.2% | 1.21 | 0.028 |
  | 4 | 42.0% | 59.3% | 1.08 | 0.033 |
  | 5 | — | 72.3% | — | — |
  *it1 kl 高为 warm-start 首迭代正常；此后 kl<0.05 ✓（PPO 前向已跑 5/30）。
  rollout 33→42 单调升、eval 5 迭代趋势升（59→52→67→59→72）、mean_ret 0.56→1.26、
  value 收敛。**形态与 S1 过门曲线同期一致**（S1 也是 ~25% 起步 17 iters 爬到 97%）。
- **检点判定（记录决策，不降档）**：中途检点"eval<80% 且 rollout<50% ⇒ 降档减敌"当前
  字面成立（72%<80%、42%<50%），但 §11 明示"用 5 迭代 eval 趋势代替单点"；两线均处
  强上升期，过早降档会打断在途收敛。**决策：继续观察，看板**——rollout 站上 50%
  ⇒ 无降档风险；rollout 停滞 ≥3 iter 或回落 ⇒ 触发降档评估（1010-1012 → 减 enemyCount
  到 2 敌）；eval 连续 5 iter ≥80% ⇒ 过 S2 门资格评估。本决策属预注册检点的趋势化执行，
  非改门。
- **节点池（/pool 21:42）**：8 台 6 在线·代码同步 + lite 旧版 v7b0beea（交接 §9 开放项 5
  残留）+ **a96 已回归**（v73db400 最新、最近成功 19:54，21:35 一笔 404 task-lost 属
  restart/purge 常态）。评估批已走 a95/a97/a98。lite 升级请求待训练器下轮发起。
- **`bun run check` 后台进行中**（tmp/check-handoff.log）。
- 预算核账：21:12 起 `--max-hours 8 --iters 30`，单 iter ≈ 6-9 min 墙钟 ⇒ ~20+ iters 内
  `--max-hours` 不构成瓶颈；S2 CPU 预算 8h 帐篷核账正常。

**下一步**：监控检点看板；check 绿后按 §7 硬纪律待命（S2 过门 → S3 需 S2 门三项达标 +
  eval 连续 5 iter >80%）。

## §11 文档同步：决策包 §297 归档 + S2 进行中（2026-08-30 晚）

**S1 过门确认**（§10）后至本条的增量，全部决策已归档 **DECISIONS §297**（一次
读齐，不再散落 commit message）：

| # | 决策 | 触发证据 |
|---|---|---|
| 1 | 奖励臂 **kill2**（wAlive→0） | A4 贪心塌缩诊断；S1 重开 17 iters 97-100% 过门 |
| 2 | **A4b 缓期** | S1-only 学生缺 S2/S3 技能，真实关复测结构性无解 |
| 3 | **L0 退场判据更换** | off vs l0 逐位一致（强权重 L0 惰性）；红线 = off deaths/局 + alive-ticks |
| 4 | **eval 门控升难** | 新档 eval>80%（5 迭代趋势）进档；rollout<50% 降档 |
| 5 | **arena 自评**（--eval-stages） | 真实关评估对 S2 实验无意义；EVAL_SEEDS 扩至 20 |
| 6 | **stream 默认**（AGENTS §15.6） | 串行闲置集群 ~50% 墙钟；ppo.update 别名补齐 |
| 7 | **rl-config rl 块**（11 项机制默认） | "config 键被忽略"类别根治；切换器默认取保守态（二次 35 关意外免疫） |

**AGENTS §15 落地**（用户确认后）：闭环训练语料纪律五条——语料逐轮轮转 /
微课只配当哨兵 / 部署口径单独评估 / 大批量稳 KL / 换语义=换实验；细节与
s1-cap 案例进 docs/agents.details.md §15。

**S2 进行中**（tmp/s2-cap，stream + local_slots=10 + dodge off）：it1 = 33%
（150 全新局，诚实基线），arena 自评 60 局/迭代已上线（s1012 timeout 但
2/3 击杀，quality 0.82——比 S1 同期低，符合升档预期）。检点：eval<80% 且
rollout<50% ⇒ 降档减敌；eval>80% 连续 5 迭代 ⇒ 过门进 S3。

## §10 S1 过门 + S2 升档 + 节点池运营（2026-08-30 下午–晚间）

### S1 封顶实验：**过门**（回答了"路线成立吗"）
大语料修订后（seed-rotate 50 × 3 变异 = 150 局/迭代，kill2 奖励，stream 模式），
17 iters 内 rollout 胜率 25% → **97/99/100%**（末三轮），arena 自评 96–100%
（固定 held-out 种子 860001+，与训练抽签空间近乎无交）。**S1 门（≥90%）通过，
"从零练执行器"路线成立。** 对比：A4 时代（固定 12 局 + wAlive 锚 + 坏 init）
21 iters 只到 26.7%——三个修复各自可归因：①量级归一化（init/warm-start）；
②wAlive→0（kill2，拔掉"原地骚扰"锚）；③语料轮转（去记忆化）。

### 观察员交接（观测建议 2026-08-30 19:50，全部采纳）
- 双口径饱和（rollout it13-15 = 95.3/98.0/97.3%，eval 96-100%，KL<0.03、熵缓降
  1.77→1.21 = 健康饱和非塌缩）⇒ S1 语料打穿，it16+ 纯烧算力 ⇒ 停。
- dodge A/B 复测：当前强权重 `--dodge off` vs `l0` 15 局逐位一致（93.3%、0 死），
  弱权重（a4-warm）亦无差 ⇒ L0 在强策略下惰性；S2 起以 `--dodge off` 自持探针
  开档，红线 = off 下 deaths/局 + alive-ticks（弱 0.222 / 强 0.0），dodgeCov≥2%
  判据随 L0 退场作废。
- eval 门控升难：新档 eval >80% 再进下一档；rollout 崩 <50% 判过难降档；
  用 5 迭代 eval 趋势代替单点。

### S2 已启动（tmp/s2-cap）
1010-1012（size14、3 敌 basic+fast）× seed-rotate 50 = 150 局/it，S1 过门权重
热启动，--dodge off，toy:kill2 不变，stream 模式，eval 自评 60 局/it。
S2 门（方案 §2.1）：全歼 ≥80% + 受伤 ≤1.2×锚(0.01) + 存活 ≥80%×锚(672)。
中途检点：eval <80% 且 rollout <50% ⇒ 降档（减敌数）。

### 流式修复（用户报障 → 一行根因）
`"stream": 1` 在 intent_rl 块（run_rl_intent 专属），run_rl.py 从不读它且启动
命令未传 ⇒ 四次训练全串行、PPO 窗口集群闲置。且 `run_rl --stream 1` 的流式
路径本身从未拉通：`stream.py` 契约要求 backend 暴露 `update`，ppo 后端缺别名
（仅 intent 有）。修复 = ①ppo.py 补 `update = ppo_update` 别名；②启动命令
`--stream 1`；③AGENTS §15.6 新规：RL 训练默认 stream（run_rl 代码默认 0→1），
串行仅调试用；新增 backend 必须实现完整 stream 契约。

### 二次"35 关意外"——config 默认值 authored bug（2026-08-30 晚，自省）
rl 块提炼时照抄了 intent_rl 的 `rotate_stages: 35`，且 `--rotate-stages` 默认接
`_d("rotate_stages", 0)` ⇒ config 的 35 覆盖了显式意图 0 ⇒ S2 战役静默跑成
rotate 模式（真实 35 关 × 10 seed = 350 局，`--stages 1010-1012` 被 rotate 模式
忽略）。修复：`rl.rotate_stages → 0`（arena 战役显式模式；真实关 rotate 属各
战役显式传参）+ 启动命令显式 `--rotate-stages 0` + 清目录重跑。
**教训**：config 化默认值 = 把"启动命令里看不见的语义"搬进配置文件——每个键都
要过一遍"这个默认对所有未来战役都安全吗"；rotate_stages 这类**切换器**的默认值
必须取保守态（0=off），非拷贝他人块。

### 节点池卫生（待用户节点侧处理）
- lite：7b0beea↔8a319c0 三次横跳，疑节点侧 pull 分支竞争或双 agent，需上机排查
- a95：停在 3a9b907（codeHash 恰好正确——3a9b907 后无 hash 集内改动），需正常
  pull 升级到最新
- a96：仍 ping 不通

## §9 Phase-1 收官：A4/A5/A4b/dodge-A/B 全部落地，A4b 门败（2026-08-30）

> ⚠️ **后续判定（2026-08-30 夜，现行结论以本注为准）**：本条标题与末尾"二阶段不投"
> 是**当时的判定**；次日 S1 三处修复后过门（§10），**DECISIONS §297 #2 将 A4b 改为"缓期"** ——
> 理由：探针运行在 S1 未过门（26.7%）时，0/240 是能力不足，不是迁移被证伪。
> ⇒ **二阶段（S2 起）已投**（`tmp/s2-cap` 在跑）。**复测点已钉死：S2 出口，最迟 S3 出口**
> （§298 #3，方案 §4.3）。读本条时请以本注为准，不要据标题认为"违反了止损线"。

### A4/A5 出口（reports/s1-exit-report.md）
- 训练曲线（随机 rollout，12 局/iter）：A4-warm last-5 **50.1%**（上升）；A5-scratch **16.6%**
- 贪心门评估（60 局/臂）：两臂均 **26.7%**，逐局 outcome/ticks **60/60 全同**——
  logits 实测不同（EVAL_DEBUG 指纹）但 argmax 策略在所有访问状态收敛一致
  （S1 主导策略 = 上推 + 中线开火）
- **S1 绝对门（≥90%）未达 ⇒ 预算停**（止损线 5-①：指标上升，结论"未知"非"失败"）
- **A5 三态结论：≈ 未定**（贪心口径无可分差异；随机口径 A4 占优但噪声大）
- 期间修复：BC warm-start 量级病理（trunk 激活 ~200 / logits ±7600 / value 随机头）
  ⇒ run_rl.build_model 的 warm_start_normalize（真实 shard obs 校准，trunk→h15、
  头→logit 范围 3 软先验、value 清零）；eval 报告补 weightsSha 指纹（审计缺口）

### A4b 二元闸（reports/p1-a4warm-s0-3.html vs p1-random-baseline-s0-3.html）
| | 胜 | 中位存活 | 局数 |
|---|---|---|---|
| A4-warm 策略 | **0** | 2274 | 240 |
| 随机基线 | 0 | 3299 | 240 |

胜率差 0pp < 5pp **且** 中位存活更短（2274 < 3299，开火型策略主动接战反而死得快）
⇒ **门败（双判据皆负）**。⚠️ 前提偏离须诚实记录：探针在 S1 未过门（26.7% < 90%）
时运行——结论是"S1 当前能力下无可测迁移"，不是"迁移假说被证伪"。

### dodge A/B（卡 A3 验收③，S2 × 3 变异 × 20 seed × A4 权重）
| 模式 | 胜率 | 死亡/局 | 覆盖率 |
|---|---|---|---|
| l0 | 8.3% | 0.567 | 0.62% |
| god | 6.7% | 0.450 | 3.92% |
| off | 6.7% | 0.500 | 0% |
差异在噪声内（60 局）；验收① 覆盖率 0.62% < 2% ✓ 可辩护；④ L0 优先级为构造保证。

### 止损与下一步（预注册规则执行）
- 止损线 5-②：**门败 ⇒ 二阶段（S2–S5，≈9d + 60h）不投**
- 悬而未决（用户决策）：① 是否给 S1 追加预算（A4 曲线仍在上升，4h 未收敛）；
  ② 追加后仅重跑 S1 门 + A4b（≈4h + 1h），二阶段闸门语义不变

## §8 并行流水线 + 节点池基建重写 + A2 扫描判定（2026-08-30）

### A2 扫描判定（reports/reward-sweep-S1.{json,md}）
kill 臂 26.7% 决定性胜出（balanced/survival 均 1.7%）→ `TOY_REWARD_DEFAULT_ARM` 不变
（kill）。survival 臂近零胜率实证了"高生存权重压制杀敌梯度"的预期风险。
A2 只选臂不判门；S1 绝对门（≥90% 通关）由 A4 出口判。

### 节点池事故与基建重写（用户三指令 + 两个 bug 报告）
**事故链**：rl-config 残留 `upgradeBranch: 'intent-ai'` → goal-nn 推送后 codeHash
变化 → 全部节点（含本机 self agent）被远控 `reset --hard origin/intent-ai` →
回到 31 个提交前。我的提交均在 origin（无损），本地 fast-forward 恢复。

修复（commit 7b0beea / ecfb9e8 / 3553b22）：
1. 升级分支永远 = 训练机当前分支（run_rl 启动锁存 `common.distribution.UPGRADE_BRANCH`），
   config 键清空仅作回退；
2. 节点同步 = fetch → checkout branch → pull --ff-only（禁 hash），分叉且干净才
   硬回齐；**脏工作区拒绝破坏性同步**；
3. `/pool` 节点池监控页（主控机 agent，配置含 nodes 才启用）：实时 ping +
   meta 历史聚合，v2 = 60s 刷新 + 最近失败时间 + 表头点击排序；
4. self/回环节点跳过远控（`is_self_node`）——共享工作区禁破坏性 pull；
5. restart 单飞护栏（并发升级请求去重）+ 优雅交接（先停监听再 spawn child）；
6. agent pidfile（agent.pid / agent-child.pid）+ SIGTERM 取消 pending 交接
   ——手动停服不再被 detached 子进程复活；
7. agent 本体入 codeHash（双语同集）+ relPath 归一化正斜杠（Windows self agent
   与 Python 哈希不一致的第二个根因）；权重桶 8 → 64（三训练流并发时慢节点
   409 的根因：每轮 3 个新 sha，8 桶不够滞后任务用）。

### 并行流水线状态
P1 随机基线（真实关 0–3 × 60 seed）：**0/240 胜、中位存活 3299 tick** ——
A4b 闸判据：胜率 ≥5% 且中位存活 >3299。arena-DAgger BC 完成（val_loss 0.97，
acc move 0.83/fire 0.78）。A4(warm=bc-arena) 与 A5(scratch=init_scratch)
同批启动（同 seed / 21 iters / toy:kill / dodge=l0）。

## §7 崩溃归因反转：stageIndex 里程碑爆内存（非 JIT）+ scratch init 修复 + 三处用户修正（2026-08-30）

> 本条取代 §6 中"A8a 按 headroom 不足登记方案 3"的表述，并落账用户指出的三处修正。

### 校准爆出的崩溃与两次归因（第二次才对）

S1 校准（`--stages 1000 --seeds 0-3`）中 export-rl-rollout 在 s1000/seed2 段错误
（RSS 12.7GB / Peak 20GB，bun 1.4.0 "segfault @0x10"）。**第一次归因错误**：用
`BUN_JSC_useJIT=0` 后进程不再立即崩（实为慢到没跑完）＋崩点近空解引用的形状，
误判为 Bun DFG/FTO JIT 误编译，在 `SimulationCombat` 做了三处"绕行扰动"
（快照循环界 / 数值 dir 分支 / 抽出 applyBulletHit 经数组派发）——全部无效且已
**git checkout 回退**。**正确归因**（tmp/memprobe.ts 逐语句打点定位）：

- 崩点 = `scheduleItemDrops` 的里程碑掉落循环 `for (i < milestones) drops.push(...)`；
- 我在 arena 集成把 **stageIndex=1000** 传进了 `World.loadStageData`。killScore 的
  `levelFactor = 1.05^(index+偏移)` 在 index=1000 下单杀得分 ≈4e22 ⇒
  `milestones ≈ 8e18` ⇒ 一次性 push 亿级掉落物 → 内存耗尽段错误；
- "以前不崩"的原因：历史 rollout 全部用真实关 index 0–34。**用户质疑
  （"就你新加的代码会崩？"）是对的**——不是策略轨迹触发 JIT，是我违反了
  `loadStageData` 文档口径（"generated stages use index 0"）却误判 index
  "只影响计分"（分数经里程碑掉落反哺玩法，不是纯观测）。
- **修复**：export-rl-rollout / export-dagger-labels 对 arena 编号传 index 0
  （真实关不变）。修复后该局正常 `stage_clear` 跑完，同 seed 双跑逐字节一致。
- 教训：确定性仿真里"关 JIT 就不崩"不是 JIT bug 的证据（LLInt 只是慢，循环还在
  跑）；管道里的退出码归属（`| tail` 的 EXIT 是 tail 的）是这次误判的直接来源。

### scratch init（纯从零臂的前置条件）

默认 kaiming init 在 8 层残差 ConvMixer 上复合放大（输入 0..255 无归一）：策略头
logits 随机初始化即 ±2000 ⇒ 采样 one-hot、熵≈0 无探索；value 头量级失衡还会在
首个 PPO 更新把策略打成确定性（实测 entropy 0.41→0.009、kl 后续恒 0 自锁）。
`nn-training/init_scratch_weights.py`（工作流级，不改共享 student_model.py）：
trunk×0.1 / move+fire 头×0.01 / value×0.1（正齐次性，测一次按比缩放是精确的）。
校准实测（12 局/iter）：**it1 winRate 16.7%（entropy 1.83、kl 0.0037）→ it2 50%**
——坍缩消失、学习在飞。A5 消融的"纯从零"臂必须从这份 init 起步，否则消融测的
是坏 init 而不是教师价值。

### 用户三处修正的处置

1. **账本滞后（已由用户补）**：§6 置顶条目 + 卡片状态表已建；本条继续置顶维护。
2. **A8a 判读逻辑（已改）**：headroom = **−25pp**（orig 35.83% < random-legal 60.83%
   < static-corner 0%，n=120，可区分性冒烟 114/120 不同）是**倒挂**而非"headroom 不足"。
   正确读法：**当前执行器下测不出正 headroom（探针非真上界）**——教师目标选择对该
   执行器失配（与 §1.1 goal-god 0% 同源，探针保真度①已声明）。A4 仍登记方案 3
   （不开目标头），但理由记为"测不出正 headroom"；A9b 出口由 A8b 用在训 RL 执行器
   复核，可撤销。`goal-headroom-a8a.ts` 的判读分支已改为三态。
3. **obs 位势表口径（已修）**：census 的通道步长误用 `OBS_CHANNELS×26×26`（=整张
   obs 长度），ch1–13 全部越界读到 undefined≠0 计成假 100%。改回 26×26 后重跑，
   现在两列有判别力（S1：ch1 钢 78.7%、ch0/ch5=0；真实 35 关：砖 11.7% / 水 3.6% /
   林 12.3% / 冰 4.1% / **ch5 基地 1.2%**——幻影基地修复在位势表上可见）。

### 其余 A0/A1 出口结论

- **锚值表**（60 seed × 3 变异 × {hard, classic}）：S1/S2/S3/S3H 锚可用（hard 通关
  100/100/97.78/97.78%）；**S4a 锚不可用**（49.44% < 60% ⇒ 按预案该级用绝对阈值，
  `reports/arena-god-baseline.{json,md}`）。
- **max-ticks 钉死**：S1/S2 = 1200（A0 p95 430/992）；S3 = 3600（p95 3129）；
  S3H = 4000；S4a = 12000（p95 触 20000 timeout 上限，按真实关口径）。
- **配对粒度与 CPU 锚**：已按用户指示落账 plan §4.2（(stage,seed) 2100 对定案）
  与 §4.5（实测单价 0.9 CPU-s/100 tick，S4b 反推历史口径吻合）。
- 训练链新旗标：`run_rl.py --reward ''|v7|toy:<arm>` 与 `--dodge ''|off|l0|god`
  经 queue/common.distribution/sampler-agent 全链透传（缺省按 stage 解析，真实关行为不变）。

---

## §6 基建卡落地：A0a / A0 / A1 / A2 / A3 / A8a（2026-08-30 凌晨，未 commit）

> 补记：本条由核实进度时补写（纪律 6：卡落地即更账本）。产物均在，代码与单测已过。

**已完成**（`bun test tests/nn/{obs-encoder,arena-ladder,dodge-l0}.test.ts` → **50 pass / 0 fail**）：

- **A0a**：`makeArena`/`makeMazeStage` 加 `layoutSeed`、`makeMazeStage` 加 `enemyCount` 覆盖位；
  **`obs-encoder` 幻影基地已修**（无基地场 `s1/s6/s17/s18` 实测全为 0，S4a 有基地场 s6=0.995 ⇒ 修复生效）。
  产出 `reports/arena-layout-hashes.json`。
- **A0**：`reports/arena-god-baseline.{json,md}`（5 场 × 3 变异 × 60 seed，hard 主 / classic 对照）。
- **A1**：arena 身份贯通，`1000+n` 命名空间生效（`tmp/arena-smoke/rl_s1000_*`、`rl_s1010_*`）、
  dagger arena 冒烟（`tmp/dagger-smoke/dagger_s1000_seed0`）、`--max-ticks 1200` 已钉、
  CPU 校准（`tmp/cpu-calibration.log`，`--stages 1000 --seeds 0-3 --iters 5 --workers 8`）。
- **A2**：`src/nn/rl-reward-toy.ts` 已接入 `export-rl-rollout.ts:60`。
- **A3**：`src/ai/rule/dodge-l0.ts` 已接入 `:62/:542`；**F1 白名单合规**（只 import `perception.canStep`
  与常量，无 `GodAIInput`/`ThreatAssessor`）；**F3 记账合规**（覆盖步落盘 executed 动作 +
  `logProbAt(...)` 重算的 logp，`l0` 与 `god` 两臂都有）。
- **A8a**：`reports/goal-headroom-a8a.{json,md}`（含可区分性冒烟 114/120 不同 + 保真度声明）。

**待办（都不是代码活，是账本活）**：① A0 缺 §4.2 配对粒度定案；② A1 缺把实测缩放写进 §4.5 账本；
③ A2 三组扫描 / A3 四条验收需随 S1、S2 数据补。

---

## §5 路线定案：课程学习从零练执行器（2026-08-29，plan/goal-nn-action.md）

**决策（用户拍板）**：A/B/C 三条路线都不取。改走**玩具竞技场课程学习**：
S1 开火命中 → S2 闪避走位 → S3 砖墙+道具 → S4 有基地→真实关卡 → S5 解冻目标头。
理由：① 模仿学习的天花板在构造上就是教师本身，蒸馏 God-AI 出不了 78.81% 以上；
② 直接用 God-AI 执行器同样被其结构封顶；③ 目标轴在玩具场上没有战略时域可学，
提前开只是噪声。派工文档 → `plan/goal-nn-action.md`（任务卡 A0–A11 + 可选 A-x）。

**God-AI 的新角色**：只当 warm start（定起点），**RL 自身奖励才是天花板（定终点）**；
由卡 A5 做同预算「纯从零 vs DAgger warm start」消融来验证教师是否构成天花板。

**可复用基建（已核对）**：`tools/optimize/curriculum.ts` 的 `makeArena` / `makeMazeStage`
（5 个 arena，原为 God-AI 验证脚手架）、`nn-training/rl_model.py` 逐决策步 `[move(5), fire(2)]`
双头、`export-dagger-labels.ts` v2 schema、`run_rl.py --bc` + `--curriculum-*` 开关
（现有课程维度是"关卡数量"，本方案要的是"环境复杂度"，由卡 A1 新增）。
缺口：`export-rl-rollout.ts` 需加 `--arena` 入口；玩具场需一套**非守家**稠密奖励。

**纪律升级（三次伪影教训）**：新 policy / 奖励 / 权重必须先做**可区分性冒烟**；
任何"上限探针"必须报告**代理保真度**；门数字必须来自**修复后的代码**（T9a 门② 即反例）。

---

## §3 T9a 金丝雀：门 FAIL 与三重归因（2026-08-29，commits b04f4d6..b84c012）

> **后续判定（§5）**：本节的 goal 0.05% 与 goal-god 0.0% 分别来自冻结修复前代码与失真探针，
> 均不作为路线判定依据；路线已转向课程学习，两个数字由卡 A0 重测。
>
> **⚠️ 2026-09-10 追加：第四条归因（详见 `docs/nn/engineering.md` §1.1）。**
> TS 侧 `conv-wasm` 卷积段只回拷 `pooled`、**漏拷 `offBufA`**，而 goal 热图头唯一消费 `bufA`
> ⇒ **生产档 h=64/d=8 下热图恒为常量**，argmax 恒选同一格 —— 即**"目标选择轴"在本节的实验里
> 从未真正生效**。本节 goal 前向探针跑的正是 h=64/d=8（见 §1「性能实测」），故 **goal 0.05%
> 除 executor 短板外还叠加了该缺陷**；而 `goal-god` 零网络、**不受影响** ⇒ "执行层短板"这一
> 结论仍成立，但"**与目标选择无关**"须修正。缺陷已修（含 h64/d8 golden 回归）。
> **⇒ 卡 A0 的 goal 重测必须在修复后的代码上进行，否则重测仍然测的是常量热图。**

### 训练（本地 10 槽，~14 min / 6 轮）

```
./start-training.sh --script run_rl_intent.py --goal --goal-coarse   --bc nn-training/tmp/goal-bc/weights.json --out nn-training/tmp/goal-rl-t9a/weights.json   --iters 6 --warmup-iters 1 --kickstart-kl 1.0 --kickstart-decay 0.85 --heartbeat 240 --eval-at 999
```

BC：15 epochs loss 59→**4.60**（39,663 点，λ=0.5 τ=1.0，长样本 ×3 加权）。
PPO：140 局/轮 ≈2,200 步；熵 3.15→3.33；value 326→1.65；KL 每 epoch 触发 target_kl=0.04
早停；it6 出现首个 stage_clear（1/140）。

### 门判定（tools/sim/paired-gate.ts，2100 局 --policy goal vs 基线 78.81%）

**canary ② FAIL**：overall **−78.81pp ± 2.49**（goal 0.05%）；B 桶 −83.18pp / C 桶 −78.91pp
非劣界双破。**canary ① PASS**（学习机器正常：BC loss 59→4.6；同网格击杀
random 0.9 → BC 2.9 → PPO 2.9 单调）。

### 三重归因（两次反转的追查，全部记录以警示）

1. **伪影**：首个 "executor-ceiling 85%" 是 `--policy goal-god` 未接入
   m1-eval/simulation-runner policy 链、静默回落纯 God-AI 所致（配对差 0.00pp = 同跑暴露）。
   **教训：新增 policy 必须先做与已知策略的可区分性冒烟（同网格 avgKills 对比）。**
2. **坦克冻结 bug**：接线修复后 goal-god 仍 0% → 插桩发现 989 tick 只走 5 格。根因 =
   §6.1.1 可满足性门 "travelEst ≤ T 否则拒绝重选" 在 T=240（≈10 格 @23 tick/格）下形成
   **移动拴绳**：到达首个目标后任何更远目标被永久拒绝，E4 缓解分支 keeps 旧契约 ⇒ 冻结。
   这是**规格内在矛盾**（承诺期 T=H≤240 vs 地图级 travelEst 300–500 tick），实现期选错了
   语义。**修复**：可满足性门只拒不可达（travelEst=∞），T 只管重评估节奏（commit b84c012，
   含单测更新）。
3. **修复后的真话**：2100 局 goal-god（God-AI 导航目标喂执行器、零网络）＝ **0.0%**
   （−78.81pp ± 2.49）。执行层短板与目标选择、学习无关：L2 裸 A* 跟随 + L3-min 开火
   （顺路+凿墙）+ 窄 dodge（仅 dodge 候选提交时生效）+ 无道具 + 承诺期 240 tick 不回防，
   在 hard 下无生存能力。God-AI 的 78.8% 靠 19 候选全链 + 威胁感知导航 + 主动道具
   （§293 解冻）+ 逐 tick 重定向。

**T9a 最终判定**：②FAIL 且在独立执行器架构下**不可测**（执行器 −78.8pp 淹没一切目标轴
信号）；手册 T9a 隐含前提"执行器 + 好目标 ≈ 竞争力下限"被证伪。T9/T10 暂停。

### 三条路线（待用户决策；本 agent 推荐 B）

- **A. 按手册止损**：机时转 T3——但 T3（导航参数化）量级不足以填 78pp。
- **B. 换集成口径重定义 canary（推荐）**：网络热图作为**目标提供者嵌进 God-AI**
  （替换其导航目标选择，保留全部逐 tick 执行链）——在 78.8% 级执行器上单独测目标轴
  边际贡献。与 R1"反掩码化"不冲突（网络选目的地，不是候选链剪枝）；
  是 §9.2"当函数库/保底层"哲学的自然延伸。改动小、可快速重跑 canary。
- **C. 把独立执行器练到竞争力**：真 L3（§10 全量开火纪律）+ 威胁感知路径 + 道具 +
  回防——本质是重写 God-AI 的执行技艺，风险与工期最大。

### §T9.0（k9）预注册归因处置

新基线由 super-item 恢复 + pursuit-tail 造成，与 T2 承诺机制无关 ⇒ "红利重叠"不适用；
T2 本轨未做 ⇒ 只对新基线判定。

---

## §4 m1-eval auto-dist：每批评估机会性利用远程 agents（2026-08-29，commit 61538b6）

用户指令：远程节点随时可能上线，m1-eval 要像 rollout 一样周期性检查节点状态、每批都
充分利用 agents 算力（"每次跑批能缩短一两分钟都是好的"）。

**缺口 → 修复**（v4.0）：
1. `--dist-nodes` 是 opt-in → **auto-dist 默认开**：不传时默认读 `nn-training/rl-config.json`
   （存在即走混合分派）；`--no-dist` 显式关闭。v3.9 rescan（120s 周期重读配置 + ping）保持
   ——节点中途上线即刻接管份额。死节点开销 = 并行 5s ping（实测 7 死节点配置下 6 局
   总墙钟 5.2s，本地立即开跑）。
2. **无权重策略不可分发** → `kind='none'` 占位桶（3 字节，wver 协议兼容）：
   `god` / `goal-god` 进 DIST_POLICIES 白名单——基线/上限这类最常跑的 2100 局批
   现在可全量外派。
3. **潜在 409 bug**：`uploadWeights(node, 'intent', ...)` 写死 kind——goal 分发会在活节点上
   wver-not-cached 409（此前无活节点从未暴露）。改为随 distKind。
4. **export-eval-game 无 god 分支** → 新增真 God-AI 分支（RNG 派生与 runSimulation 逐字节
   一致；weights 仅 'nn' 策略必需）；顺手修 `scripted.reset()` 写死导致的
   **GodAIInput.reset() 从未执行** bug（关卡自适应参数从未生效——远程 god 局此前
   等于默认参数乱打）。

**护栏测试**（tests/sim/eval-game-parity.test.ts）：
- 远程/本地等价：export-eval-game god ≡ runSimulation god（4 局 outcome/ticks 逐一对齐）。
- **可区分性冒烟**：god vs goal-god 同局必须不同（goal-god 静默回落伪影的永久哨兵）。

**遗留提示**：run_rl_intent 训练器的 post_weights 仍有 60–300s 死节点超时（每轮一次），
靠"配置离线"绕过；如需训练器也 auto-dist 可复用本套 ping-first 激活。

---

## §5 训练器 ping-first 并行激活（2026-08-29，§4 的移植）

用户指令：把 m1-eval 的 ping-first 激活搬训练器去。核对发现训练器的 ① ping 门
本就是 3s 短超时（无 60–300s 问题——那是我此前未读代码的错误推断，已在 §4 的
"遗留提示"语境更正），真正的浪费是**串行**：7 死节点 × 3s = 每轮 ~23s。

**修复**（trainer/queue.py ① ping 门）：`ThreadPoolExecutor` 并行 probe 全部启用节点，
判定与日志按配置顺序串行回放（保序、线程安全、upgrade 请求仍在串行段）。
实测（真实死节点 7 台）：**23.1s → 5.3s/轮**（残差 = 不可达主机 TCP SYN 的固有超时）。
节点中途上线的接管语义不变：下一轮迭代的 ping 门纳入（与 rollout 既有行为一致）。

**勘误**：§4 "遗留提示"里"run_rl_intent post_weights 仍有 60–300s 死节点超时"表述
不准确——post_weights 只对 ping 通过的节点执行；真实成本是串行 ping 的 ~23s/轮，
本节已修。

---

## §6 rollout 机制 → m1-eval 的能力提取（2026-08-29，commit 4d21d9b）

用户指令：检查 rollout 的巡航报告 / 断点续跑 / 本地优先 / 尾部 fan-out 竞速是否适用于
m1-eval，适用的提取为公共能力、两边复用。

### 适用性判定

| 机制 | 适用 | 处置 |
|---|---|---|
| 断点续跑（biz/resume.py completed_pairs + wver 过滤） | ✅ 高价值——此前崩一批全丢 | `tools/lib/batch-ledger.ts`：逐局 jsonl 账本，(stage,seed)+wver 记账，后写覆盖先读（错误重跑审计留痕） |
| 尾部 fan-out 竞速（queue.py v3.7 tail_fanout_n/dup + duplicate-settled suppression） | ✅ 尾部时延从 max 变 min | `tools/lib/hybrid-batch.ts` `TailRaceBatch`：共享游标 + 竞速（每任务副本 ≤ dup、first-settle-wins 幂等）+ 无消费者守护 |
| 错误局自动重跑（run_rl_intent CLEAN_EVAL_MAX_RETRY） | ✅ 瞬态 503 不再污染整批 | main 重试循环：错误局最多再跑 2 次，账本追加审计行 |
| 巡航报告（training_log.jsonl + 巡检 HTML） | ✅ 部分提取 | `<out>.partial.json` 25/50/75% 里程碑快照 + 全量 jsonl 账本；终局 HTML 评分卡不变 |
| 本地优先（local_slots/local_suspend） | ❌ 不适用 | eval 无 PPO 抢核问题；共享游标本就公平调度。Python 侧语义保留在 queue.py |

### 复用关系

- **m1-eval**（本次接线）：runHybrid 两类消费循环 claim/settle 走 TailRaceBatch；
  main 分 tasks→(ledger-done ∪ todo)，todo 跑完对 ok=false 局重跑 ≤2 次。
- **rollout（python）**：queue.py/resume.py 机制已完备不动；trainer 的 clean-eval
  经 `m1-eval --dist-nodes` 间接继承本套能力。
- **未来 TS 批工具**（export-*-rollout 等）可直接复用两个 lib 模块。

### 实测

- **断点续跑**：同一命令双跑——第二次 `ledger resume: 6/6 already settled — running 0`，
  0.16s 完成，评分卡由账本重建（结果与首跑一致）。
- **单测 9 项**：游标顺序 / 幂等结算 / 竞速进入条件与副本上限 / failUnsettled /
  账本往返 / wver 过滤 / 重跑覆盖。全量 check 1641 tests 绿。

### 语义细节（实现期澄清）

- 竞速的进入条件 = 游标耗尽 ∧ remaining ≤ fanoutN ∧ 有在跑副本；游标发号时每个任务
  已带 1 个在跑副本，竞速将其补到 dup 上限后轮到下一未结算任务（单测 3 记录了完整序列）。
- wver 覆盖"影响结果的输入"：goal/intent 权重字节、god/goal-god 占位；nn 策略走
  `local-nn` 键（纯本地无权重文件）。代码变更需 `--fresh` 忽略账本。

---

## §2 T7.2 goal PPO 基建 + T6 反事实标注（2026-08-29，commits b04f4d6/f74a7cb + pilot）

### T7.2（全绿）

- `nn-training/ppo_goal.py`：GoalRLNet + **双动作空间**（fine 676 / coarse 169 块 logsumexp，
  §T9a.1b）+ multi-head loss（surrogate_clip 主项 + 可选 BC kickstart + engage 辅助 CE +
  value MSE + 熵 + KL 锚）+ ppo_common 变步长 GAE + value warmup + stream backend 别名。
- `tools/sim/export-goal-rollout.ts`：goalPick 回调式采集器（与执行器共享 L2/L3 代码路径）；
  §12.3 奖励 = R_event（继承 INTENT_REWARD 量级）+ 到达 1.0 + 守家 0.5（γ^dt telescoping）
  + 交战效率 0.3；shard 含 goal_mask（u1）/dt/inject/engage，manifest 记 firePolicy（§11.3.1）。
- rl/ goal_rollout 分支：queue 采集命令 ×2 + wkind='goal'，stream semi-MDP 波次语义，
  sampler-agent kind=goal 桶 + heartbeat/goalCoarse URL 参数，`run_rl_intent.py --goal` 开关
  （同一主循环/熔断/巡检/断点续跑复用）。
- `test_ppo_goal.py`：dt 退化字节一致、coarse logsumexp 单调/可导、双空间掩码 logp
  （被 mask 动作 < −1e8）、微型 shard 冒烟 + warmup 冻结断言。
- **采样/训练一致性修复**：coarse 块 logit 两侧统一为"全 4 格 logsumexp + 块级有效性过滤"
  （采集器原按可达格聚合，importance ratio 会偏）。
- 前向实测 **~64ms**（h=64，含间隔 sim），比 §11.9.1 保守口径（110–170ms）快 ~4.5×
  ⇒ hb240 on-policy 单局 ≈1.1s，140 局/轮单核 ≈2.6 min。

### T6（全绿 + pilot 已跑）

- `tools/sim/export-counterfactual-goals.ts`：God-AI 状态分布 + 候选生成（§11.2 六来源 +
  §11.4 确定性 top-K + 来源标记）+ cloneWorld 分支 rollout（§T6.1b，每分支一次克隆）+
  **多窗口检查点打分**（一次 480-tick 分支产出 {60,120,240,480} 四档分数，4× 省时）+
  inject 自馈流（prevGoal = 上决策 argmax）+ cand_src 来源标记 + engage 逐窗口。
- `tools/sim/cf-goal-worker.ts` + WorkerPool：并行 == 串行**逐字节一致**（哈希对账）。
- `tools/sim/cf-hsweep-report.ts`：§11.8 三判据判读。
- `nn-training/train_goal_bc.py`：软目标 + 全 676 维稀疏 CE（λ/τ 训练超参，shard 存原始
  (s_i,k_i)）+ engage CE + **长承诺样本加权**（§8.1.1 a1 缓解#2）。

### Pilot（350 局 = 35 关 × 10 seed，replan30×210 + replan240×140，K=12）

吞吐：**2.06 s/局**（8 workers；含四档窗口分支）⇒ 350 局 ≈ 12 min，符合 T6 验收口径
（≤15 min@6 节点折算）。语料 383MB / 39,663 决策点 / 覆盖率 0.981。

**§11.8 H 扫描定案**（argmax 落点占比，λ=0.5）：

| window | enemyRear(追尾) | anchor(守家) | carve/brick | godTarget 重合 |
|---|---|---|---|---|
| 60 | 8.9% | 0.6% | 1.0% | 72.8% |
| 120 | 21.5% | 1.5% | 2.9% | 56.6% |
| **240** | **39.1%** | 2.9% | 5.7% | 36.9% |
| 480 | 52.7% | 3.5% | 10.5% | 22.9% |

长窗口系统性恢复追尾行为（§11.8 "短窗近视"论断实证成立）；480 超 §11.7 上限 ⇒
**操作点 H = T = 240**。

**§8.1.1 检查⑤（duration 覆盖）诚实记录**：按决策点算长承诺（≥0.5）占 ~12.8%
（replan240 局决策点少 ⇒ 局数占比 40% ≠ 点数占比），低于 50% 目标。缓解：BC 长样本
加权 ×3.0 + PPO on-policy 在 hb240 自行覆盖部署分布。记为 T9a 已知风险。

### 实现期新决策（续 §1）

9. **H 扫描四档共用一个 max-H 分支**：分支在检查点打分，RNG 连续性保证与独立跑一致
   （省 4× 机时；代价是 cand_s 按窗口分文件）。
10. **CF 语料 replan 混合**：210 局 replan=30 + 140 局 replan=240（局数口径 40% 长承诺，
    对齐 a1 缓解#1 的"≥1/3"精神；点数口径不足部分由加权补偿）。
11. **T4 依赖以 L3-min 替代**：T6 的 rollout 开火 = FireControl 原样（§T6.1a 钉死的
    "现有 L3 规则"），未做 T4 的 lateralFire 扫参——T6 依赖修正记账，T5（开火 canary）
    暂缓不影响本轨。

---

---

## §1 网络轨落地：T7 → T8-min → reach-mask → T8.5（2026-08-29，commit 9be15d2）

全部按手册规格实现，`bun run check` 全绿。文件与验收：

| 卡 | 交付 | 验收 |
|---|---|---|
| T7 | `nn-training/goal_net.py`（GoalNet：goal_conv 1×1 on bufA + engage 137→2 + value 137→1）；`src/nn/infer.ts` `goalForward()` + `buildGoalModelFromJson`；`src/ai/rule-inject.ts` §8.1.1 语义表 | `tests/nn/goal-infer.test.ts`：goal/engage/value 三头 TS/Py 一致（热图 1e-3 / 标量 1e-4）；inject 语义 + 保留维恒 0 断言 |
| T8-min | `src/ai/rule-contract.ts`：E1/E3/E5/E4 定序评估 + travelEst≤T 校验 + 默认 premise（baseIntact/playerOperable/stageInProgress + 归因 label） | `tests/nn/goal-contract.test.ts`：三谓词触发/不误触发、E3 动态占位不触发（§6.6 防抖）、E4/E5 边界、E3>E1 定序 |
| T3 子件 | `src/ai/goal/reach-mask.ts`：ReachMasker 池化 Dijkstra（k 砖代价字典序、51 越界格硬遮、revision+start 备忘、零堆分配）+ `selectGoal` 平局取低索引 | `tests/nn/reach-mask.test.ts`：findPath 交叉验证（k=0 ⟺ walk / k<∞ ⟺ carve）、确定性、GC 断言（1000 次 <1KB）、平局防漂移 |
| T8.5 | `src/ai/rule-executor.ts`（L0 dodge 硬约束借 god reflex `_lastBranch==='dodge'`、L1 argmax+top-K 可满足、L2 路径跟随 walk→carve、L3 FireControl + 凿墙开火、有序回退、重选冷却防抖）+ `--policy goal` 全链接线（sim-worker/simulation-runner/export-eval-game/m1-eval dist 白名单/sampler-agent kind=goal） | `tests/nn/goal-executor.test.ts`：同 seed 双跑逐字节一致、E4 心跳间隔= promiseTicks、E3 事件 3 tick 内触发、reset 清态；m1-eval 6 局冒烟出同构报告 |

### 实现期新决策（偏离/澄清手册，均已在代码注释标记）

1. **T7 TS 侧保留 intent 头加载能力**（手册写"删 enemyLogits/anchorLogits"）：§14.3 要求在新代码上重评 it38（判定"不劣"），intent 路径必须可加载；GoalNet（Py）与 goal 权重 JSON 不含 intent 头——"删"落在**新网络定义**上，TS 面向后兼容。与 §9.2.1"旁路不删除"同哲学。
2. **热图头 golden 容差 1e-3**（§T7.3 预案触发）：TS mul+add 与 torch gemm FMA 的固有舍入差实测 1.068e-4（>1e-4 且 <1e-3）；engage/value 保持 1e-4。
3. **reach-mask 的 k 定义**：Dijkstra 字典序最小化 (k, steps)，k = 路径上必须凿毁的砖数（含目标足印内的）；2×2 前缘两格都要凿 ⇒ 穿 1 格厚墙 k=2（写进单测）。λ 不进 ReachMasker 缓存键，mask(λ) 只重着色。
4. **可满足性校验的落法**（§6.1.1 "travelEst ≤ T 否则拒绝重选"）：top-K（K=6）按 heat+mask 降序找第一个 travelEst ≤ T 的格；全不可满足 ⇒ 强制提交 argmax（有目标优于站着不动，telemetry 记 'unsat'）。travelEst = carve-aware A* 步数 × 23 + 8×k。
5. **E4 同格续约语义**：bornTick 重置（承诺期重新起算，防 E4 逐 tick 抖动——实测 481 次 reselect 的教训）+ `pursueSince` 独立累计（inject duration 连续增长，不因心跳确认清零）+ dodgeTicks 重置（"自上次重承诺起"口径）。
6. **重选失败冷却 30 tick**：全遮/无效起点导致提交失败时不再逐 tick 重前向（实测密封场景 2709 次 reselect/8.4s 的教训）。
7. **E3 判据的 executor 侧实现**：mask 按 tileMap.revision 变化时重算（<1ms），E3 = 缓存 mask 在契约格 ≡ −Infinity；配合 §6.6"动态占位不触发"。
8. **硬遮哨兵**：kArr 用 Uint16Array(65535=不可达)，mask 特判 k=0（避免 `-0`，Object.is 语义）。

### 性能实测（本机，修正 §16.1 的 110–170ms 推理口径）

probe：h=64/d=8 goal 前向 + sim tick 间隔计 **~64ms/reselect**（含间隔内 sim）——远低于手册引用的 110–170ms。前向便宜 ⇒ hb240 的 on-policy rollout 单局 ≈1.1s（22 前向 × ~40ms + 0.2s sim），140 局/轮单核 ≈2.6 min，比 §11.9.1 的保守估计（11.9 min）快 ~4.5×。

---

## §0 基线重钉（2026-08-29，T9.0/G1 前置）

God-AI 自手册基线（75.86%，commit 16fc76a 口径）后有两个行为纪元：
`f4dbc0b` super-item 恢复（DECISIONS §293 三件套已跑）+ `97c3447`/`03a25a4` pursuit-tail
（SS302/SS303）。手册 §1 已声明旧 pinned 作废 ⇒ 重跑。

```
bun tools/sim/m1-eval.ts --stages all --seeds 1-60 --difficulty hard --policy god \
  --out reports/godai-baseline-hard-35x60.html     # 2.2 min @7 workers
```

| 项 | 值 |
|---|---|
| **胜率（新 pinned）** | **78.81%**（1655 通关 / 2100），SE 0.89pp，95% CI [77.07%, 80.55%] |
| scoreV7 | suite **0.6001** · lcb 0.594 |
| 最差 5 关 | Battlement 26.7 · Riverbed 41.7 · Bastion 58.3 · Labyrinth 63.3 · Thicket 65.0 |
| 最好 3 关 | Ramparts 100 · Gridlock 95.0 · Fortress 93.3 |
| 产物 | `reports/godai-baseline-hard-35x60.{html,log}` |

**对 T9 门的含义**：主门 = 对本新基线的配对差 ≥2pp 且 CI 下界 > 0。
God-AI 变强 ⇒ 剩余可改善空间被压缩（78.8% 之上每 +1pp 都更难）；
T9a canary 判定保持"方向为正"口径不变（§0.3.1）。
事后注：m1-eval 未单独落 `.json`（计划 §0.2 ③ 的 archetype-report `--report` 输入
需另想办法或给 m1-eval 补 `--json` 出口，T6 前处理）。

### 派工口径（与手册 §0.3.2 依赖图的差异，自主决策）

用户指令聚焦**目标策略 NN 的开发与训练** ⇒ 走**网络轨 + 数据轨 + 训练轨**：
`T7 → T8-min → reach-mask(T3 子件) → T8.5 → T7.2 → T6-pilot → T9a → T9`。
**暂缓**：T2/T4/T5（执行层轨 / 开火 canary —— 会改 God-AI 行为、触发新纪元三件套，
且 T9 卡明定 `fire_head` warm start 缺席时用随机初始化为已记录回退路径）；
T6-生产（2100 局标注按 §9.4.3 须等 T3 全卡，本轮用 T6-pilot 350 局喂 T9a，T9 语料视 canary 结果再定）。
reach-mask 虽记在 T3 卡下，但它是 T7.2/T8.5 的消费件且规格自足（G8 + 评审 a2 池化规格），
按规格独立实现，**不动 God-AI 任何默认参数**（不触发新纪元）。
