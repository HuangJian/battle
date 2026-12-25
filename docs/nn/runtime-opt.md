# rollout / eval 运行时优化 — 技术档案

> native 内核 / 并发口径 / 派发 / 单局看门狗。
>
> **来源**：2026-09-23 由 `docs/nn.progress.md`（单文件 7.9k 行）按主题拆分；本节内编号
> 为本文件局部编号（倒序：新条目置顶、号大，`§1` 最旧），旧编号对照见
> `docs/nn.progress.md` 附录。每节内容拆分时**未改写**（只更新了内部交叉引用）。

---

## §47 单局看门狗的 20s/30s 没跟上面板的 tick 预算：36000 拍的合法长局每轮被判「异常慢」（2026-11-18）

**现场（g5-pilot，TPU 云机 224 核 / 222 并发）**：一份日志里 **1415 行**「单局异常慢」
（rollout 504 / eval 914），每轮 eval 的 `≥20s 有 11–27 局`、`max 26–27.5s`，而
`重试过的局 0 个`、`失败 0`——**没有一局真卡住**，全部正常跑完。

**第一步：先证明它们不是异常。** 云机逐局真数据（`tmp/g5-pilot/it72/per-game.json`，446 局）：
`ticks` p50 **7470** / p90 12001 / p99 **23955** / max **36000**；同轮墙钟 p50 5.26s / p99 13.90s
⇒ **0.48–0.85 ms/拍**，墙钟就是拍数的线性函数。超过 20s 的那批 = 24000–36000 拍的局，
其中拉满的局就是关卡终局线（`nn-training/levels/classic35-safe-base.jsonc`：`max_ticks 36000`，
35 关共用）——**这是任务侧的终局标准，不是机器问题**。

旁证（同一条分布的三件事）：

* 慢局点名集中在一个关：**s2020 占 766/1415（54%）**（其后 s2012 105、s2008 73、s2032 63），
  而 s2020 的 ticks 均值 16147（面板 p50 的 2.2 倍）；
* **同一个 `(stage,seed)` 每轮都慢**（`s2020/d2000000006` 在 37 轮里 37 次）⇒ 确定性，不是抖动；
* eval 比 rollout 尾巴重（max 27.5s vs 22.4s）：eval 是固定 A 层语料 35 关 × 20 seed，
  s2020 的 20 局全在里面；rollout 每关只抽 4–5 个 seed。

**根因：口径没跟面板走。** 20s/30s 这对数是 2026-10-26 按「经典 35 关长局 6–15s」标定的
（当时的长局是 18057/16151 拍，**从没跑到终局线**）。这一版面板的终局线是 36000 拍 ⇒ 一条
**合法**的拉满局就是 17–30s，于是：

1. 点名线 20s **结构性假警报**：每轮 4% 的 eval 局（max-tick 那批）必然越过它；
2. 硬顶 30s 离合法最坏值只差 0–4s（实测 max 27.45s = **92% 的上限**）——机器稍慢一点就会把
   **最贵的那几局**杀掉再重跑一遍（白烧 25s+，且烧在最贵的局上），重试上限还是 ×4。

**修法（`common/game_watch.py`，两条腿共用一份口径）**：

* 缺省硬顶由面板自己的终局线推：`game_timeout_sec(max_ticks) = max(30s, max_ticks × 1.2ms)`
  （1.2ms = 实测上限 0.85 的 1.4×）；`--max-ticks` 从**这一局自己的 argv** 取
  （`max_ticks_of`；rollout 的三种导出器与 eval 都带它），缺席 = 0 ⇒ 逐字回到兜底 30s；
* 点名线给硬顶让出**同一份**余量：`slow_warn_sec(cap) = 20s + max(0, cap − 30s)` ——
  缺省档**逐字仍是 20s**（2026-10-26 的标定一个字不改），36000 拍的面板 ⇒ 硬顶 43.2s / 点名 33.2s；
* 写入端三处（一次性 rollout、`serve_pool._submit`、`run_eval_runner_capture`）与两处分布行
  （`game_time_summary(warn_sec=…)`）统一读这两个函数 —— 不再各自数一份秒数。

**效果（按 it75 的实测分布）**：`≥20s 有 14 局` 与 1415 行点名全部消失（合法局最慢 27.5s <
33.2s），而任何**真**退化（36000 拍仍 >33.2s）照样先打 WARN、43.2s 才杀；短面板
（≤25000 拍，例如 12000 拍的老课）行为**逐字节不变**。代价：一条真卡住的局多等 13.2s 才被
杀（点名线先说话，`STALL_WARN_SEC=120s` 的整轮停滞线不受影响）。

**复现**：`tests/common/test_game_watch.py::test_panel_tick_budget_lifts_the_default_cap_and_the_warn_line`
（修前 `game_timeout_sec` 不存在/硬顶 30s 压着 27.45s 的合法最坏值）与
`::test_max_ticks_of_reads_the_exporter_flag`。

---

## §46 采集 α 档的「在飞不算账」：222 宽云机每轮多派 ~2.5 倍局（2026-11-18）

**现场（g5-pilot it72–74，TPU 自助云机，35 关 × 3072 配额）**：`kind=iter rollout done` 里
`games=435–455`、`已采 357571/107520`、`过采 250051`，每轮都一样；PPO 侧 `dropped 276 shards`
——采到的样本里 **70% 直接丢弃**，rollout 墙钟 22s（≈ 两个满波）里一半以上是白烧。
计划侧没有问题：首批 138 局（`Σ ceil(3072/est_hi)`，4–5 seed/关）刚好对得上课程注释里的
「35×3072（4–5 seed/关）」；多出来的局全是**现场调度器派的**。

**根因 = `worker/stream_collect._next_alpha` 只在「`collected < quota`」上判停，在飞的局不进账**。
槽位一空就问下一局（`iter_rollout._fill`），222 个槽位在配额早就够了的情况下还在同一批关上加派，
直到最后一局结算才停 ⇒ 多派的量 ≈ 一整个池宽（现场 435 vs 需要 ~140）。
`quota` 档有这条闸（`got + 在飞 × est ≥ quota`），α 档当初以「不读 est」为名把它一起丢了 ——
但这条闸**不需要** est：用实测 `samples_s`（一局结算就有）就能算「在飞的局预计算不算补齐」。

**修法**：α 的候选循环加同一口径的在飞闸（`got + 在飞 × 实测局均 ≥ quota ⇒ 本关先不派`），
没有实测的关只留一局在飞；全部候选都被在飞挡住时返回 `[]`（软停，供给不关），只有「满额 /
触顶 / no_data」才返回 `None`（终局）。

**标定**（离散热事件仿真：35 关、配额 3072、每局 822 样本、222 槽、8 seed × 5 变体）：

| 档 | 派局 | 已采 | 过采 | 缺口 |
|---|---|---|---|---|
| α（修前） | 392 | 322224 | 214704 | 0 |
| quota（旧口径对照） | 175 | 143850 | 36330 | 0 |
| **α（修后）** | **140** | **115080** | **7560** | **0** |

5 个变体（est 全 0 / 窄池 4 槽 / 每局 300 / 2000 样本）× 8 seed 全部 `缺口 0`：省算力没有省成短采。
过采下限 = 「每关最后一局超出的部分」（每局 2000 样本时 30%，不可再压）。

**为什么不只是把 `sched` 改回 `quota`**：α 的派发顺序（wall × 剩余局数 / 在飞）在**结算顺序**上
比 quota 的 est 反解更省墙钟，缺的只是这条闸；而且生产缺省就是 α（`loop_export` 缺省写 alpha），
改缺省等于把现场所有云机轮的采集形态一起动一遍（`test_default_sched_is_alpha...` 钉住的是产品
口径，不是 bug）。

**复现**：`tests/worker/test_stream_alpha.py::test_alpha_counts_in_flight_games_on_a_wide_pool`
（12 槽 / 3 关 / 每关 3 局 ⇒ 修前 18 局、修后 9 局，且短采为空）。

---

## §45 x64 发两份内核产物（基线 + `-fma`）+ 子进程试跑选；arm64 真机验 FMA（2026-11-16）

**用户口径**：①「x64 CPU 基线从 Sandy Bridge 抬到 Haswell —— 能不能保留两个 prebuilt，不支持 FMA
的用无 FMA 的那份？」②「本机没有 arm64 —— a95 节点已 USB 连本机，adb 可用」。

### 一、双产物（`src/nn/conv/native-prebuilt.ts`）

矩阵 6 → **9 个 native 目标**：x64 三平台各两条（`<p>-x64` = `-mavx -msse4.2`，Sandy Bridge 2011+；
`<p>-x64-fma` = `+ -mfma`，Haswell 2013+），**独立目录 + 独立 manifest 条目**；arm64 仍一条（FMA 属
基础 ISA，`-ffp-contract=fast` 一条 flag 就融合）。本机构建（`hostTarget`）固定基线 flags —— 它是
「未知机器的便利路径」，不该跟 `-mfma`。

### 二、怎么选（新 `src/nn/conv/native-variant.ts`）

**子进程试跑，不信字符串**：`bun -e` 里 dlopen 变体产物 → 问 ABI → 用 dummy 权重跑一次
`cf_student_features`；**退出码 0 才算本机可用**。SIGILL 死在子进程里，父进程只看到非 0。
解析 `/proc/cpuinfo` / `sysctl` / 注册表一律否决：三套平台三套解析会漂，且「字符串里有 fma」不代表
OS/虚拟化真让你用；而选错的代价是**节点整局挂**。结果落盘 `tmp/nn-native-variant.json`（键 = 平台/架构
+ 探针版本 + 产物 sha），一台机器一次 ~40–120 ms；写不进去只影响速度（每进程多一次 spawn）。

调用链：`nativeLibCandidates()` → `variantOrder()`（探针不过 ⇒ 变体**连候选都不进**）→
`preferredVariants()`；`NativeStatus.variant` 让「这局到底用了哪份」可查；`rollout-runner` 按
`resolveNativeLib().targetId` 把库镜进 bundle 同名目录（**变体不能混装**：镜到基线目录会让适配器以为
自己用了基线）。

### 三、证据

- **本机 win32-x64**：默认解析 `win32-x64-fma`；`NN_NATIVE_LIB=<基线>` 走基线且 attest 通过。
  生产 A/B（s16/seed860001，同权重，6 对交替）：fma 2180/2200/2375/2392/2445/2518 ms vs 基线
  2556/2690/2720/2728/2793/2881 ms（成对中位比 **≈0.86×**）；outcome/score/ticks 完全相同。
- **WSL 真机**：`linux-x64` 基线与 wasm **逐字节 0 差**（无 FMA ⇒ 融合不可能发生）、`linux-x64-fma`
  最大差 1.43e-6。两条产物都在门禁里真 dlopen。
- **a95（Android 12 / arm64-v8a / M2002J9E）真机**：**两条臂都是入库产物，设备上零编译**
  （用户 2026-11-16 点名「不要现编，用代码库里的老版本」）——参考臂 = `git show
  HEAD:src/nn/conv/prebuilt/linux-arm64/conv_native.so`（clang 20、`-ffp-contract=off`、`fmla 0`，
  即老版本/本机 wasm 等价物），被测臂 = 现役 `prebuilt/linux-arm64/conv_native.so`（同 clang 20、
  `-ffp-contract=fast`、`fmla 60`）⇒ 两臂之间**唯一的变量就是乘加融合**（没有 clang 21 vs 20 这类
  额外差异）。harness 用设备上的 python3 + ctypes（`.so` 只有 9 KB，`adb push` 即用，不需要 clang）：
  ① 入库产物在 bionic 上**真能 dlopen**（此前只有设计声明）；② 真实权重 × 3 组随机输入：worst
  `bufA` 9.155e-5 @ 张量 max 198.7（相对 4.6e-7，容差线 1.99e-3 ⇒ 余量 21×），`pooled` 4.77e-7 ⇒
  **ATTEST=PASS**；③ 内核稳态 **6.42–6.70 ms → 4.36–4.49 ms（−30~35%，3 次重跑 0.697/0.651/0.683×）**。
  旁证：早一版「设备上现编 clang 21 参考臂」给出的差值逐位相同（4.768e-7 / 9.155e-5）⇒
  编译器版本确实不是变量，但结论不该依赖这个巧合。

⇒ arm64 的 FMA 收益比 x64（+8.4%）大得多，「训练侧全 native」在 arm64 节点上是强赚的；x64 老机器
则自动落到基线产物，既不会 SIGILL 也不丢新机器的 8%。

**复核已固化成一条命令**（2026-11-16，用户点名「提成正式脚本」）：

```
bun tools/diag/arm64-prebuilt-probe.ts     # USB 连着 arm64 设备即可；约 15 s；exit 0 = PASS
```

它自己干完这些：`git show HEAD:src/nn/conv/prebuilt/linux-arm64/conv_native.so` 取参考臂 →
训练机侧用真实权重（`buildModelFromText`）产 blob + 3 组 ±1 输入（与 `attest()` 同种子）→ `adb push`
到 Termux 并 `run-as` 执行 `tools/diag/arm64-prebuilt-probe.py`（设备自带 python3 + ctypes，
**零编译**，两臂都直接 dlopen 入库产物）→ 打印逐张量差值/容差线/吞吐比 → 清理设备侧目录。
开关：`--serial`（多设备点名）/ `--weights`（默认取 `tmp/**` 最新）/ `--rev` 或 `--old-lib`（换参考臂）/
`--new-lib` / `--keep`（保留设备侧文件）。无设备/非 arm64/缺 `python3` 都响亮 exit 1 并指路
`tools/agent/agent-setup.md` §3。

## §44 native 内核 FMA 落地：x64 `-mfma` + 全目标 `-ffp-contract=fast`，逐位门变容差门（2026-11-16）

**用户口径**：「所有训练提速都是有价值的，FMA 能上尽量上」。此前 `-ffp-contract=off` 的唯一理由是
native↔wasm 逐位一致，代价就是丢掉乘加融合（决策与实测 → `DECISIONS.md`
§2026-11-16-goalnn-conv-fma）。

**改了什么**：`native-prebuilt.ts::nativeFlags()` 全目标 `-ffp-contract=fast`；x64 三个目标 vector
加 `-mfma`；arm64 不需要 `-mfma`（FMA 属基础 ISA，`fast` 单 flag 就融合）；`-fno-fast-math` 不变；
wasm 仍 `off`（产物字节不变，仍 `6e506781…`）。

**证据（本机 clang 20.1.0）**：

- 内核 ffi 微基准成对 100 轮 **0.9228× 时间 / +8.4% 吞吐**；`vmulps 151→35`、`vaddps 158→42`、
  `vfmadd 0→166`；`fma8` / `fma24` / `avx2+fma` 都不如 `fma16` ⇒ px16 仍最优。
- 端到端 A/B（s16/seed860001，同权重交替 5 轮）：native 1448 ms → FMA **1340 ms（−7.5%）**。
- **生产路径零旁路**（入库 prebuilt + 真 attestation）13 种子 860001–860013 对 wasm 臂：
  `a_move/a_fire/a_hold/obs/mask/scalars` **13/13 局全 0 元素不同**，outcome/score/ticks 相同；
  native/wasm 单局墙钟比 0.59–0.67×。⇒ FMA 只动 `lp_*`/`value` 末位（PPO 梯度数值），不动采样轨迹。
- 三个逐位门改容差门：运行期 attestation（`ATTEST_TOLERANCE = 1e-5 × max(1, max|wasm 张量|)`）、
  `tests/native-parity.test.ts`、`tests/native-prebuilt.test.ts` 的 WSL 真机（实测最大差 1.43e-6）。

**代价**：x64 CPU 基线抬到 **Haswell(2013)**（更老的 CPU 首用即 SIGILL，保命开关 `NN_NATIVE=0`）；
arm64 融合是 clang 自动收缩，真值证据只能来自节点自己的容差 attestation（产物 `fmla 60` 已核实）。

**顺带**：`nativeStaleReason()` 补上 flags 比对（此前只改编译参数的改动会 reuse 旧库，实测踩中）。

## §43 云机 serve pool 跨轮保留 + 采集 α 单腿（2026-11-04，P0a/P0b/P1）

**现场**：TPU 云机 330GB 内存只用了 ~16GB，但每个 kind=iter 轮、每个 eval 点都要重付 94 个 bun
的冷启动（exec + 模块/TS 树遍历 + wasm 实例化 + 首用 attestation×3）。池在轮内已经有效，浪费只在
轮与轮之间。

**P0 落地**：

- 新 `remote/cloud_pool.py`（L0）：`CloudPoolKeeper` 按 `ts_code_sha256` 保存**一个**池；
  `take()` 摘走并调 `begin_round()`，`put()` 存回，`close_all()` 幂等收池。
- `worker/serve_pool.py::begin_round()`：清零 served/spawned/killed/fallback/disabled，`unready`
  按仍在 booting 的实数重算；轮边界上的 dead worker **kill/reap**，不是只从列表剔掉。
- rollout：`remote/worker.py` 的 `run_job` 在 `try` 内 `take`，finally 先 `rctx.pool = None` 再
  `put`；`worker_loop`、`run_standalone`、`run_plan_job` 段末 `close_all`，`atexit` 兜底。
- eval：`run_cloud_eval` 从 `manifest.ts_code_sha256` 显式收 key（**不从 scratch 路径反推**；
  `nn-rollout-ts-<48hex>` 不是 sha），轮末在 finally 里读 `finished` 并写 `out["servePool"]`；
  在飞时 `close_all` 跳过，避免硬杀正在写盘的子进程。
- notebook：`keep_serve_pool` 缺省 `None/auto`，按 `MemAvailable` 落 `0/1`（≥48GB 开、<32GB 关）；
  显式 `True/False` 优先。

**P1 已切默认 alpha**（2026-11-04 用户指令；`quota` 是显式回退档）：`volume.sched` 是计划/实验身份（`quota`/`alpha`），不是运行时覆盖；缺省/无键 = alpha，导出侧缺省写 alpha，显式 quota 也必须落键；
`StreamCollector` 用 `samples_s`/`wall_s` 的 EWMA、`rem_games×wall/(inflight+0.3)` 派发，冷启动
轮转、近分交错、进入 α 时冻结 cap；`observe` 收 `wall_sec/now`，轮报带 `t_fill_sec`/`t_drain_sec`、
`no_data_stages`、`capped_stages`。`T_fill` 只在全关首次达配额时有定义；P1 门禁是 `T_fill` 改善
≥10% **且** `T_round`/`T_drain` 不回归 >2%。

**边界**：rollout/eval 不共享池；不取消在飞局、不做 hedge；不改任务侧关卡/敌数/命数/奖励；
`sched` 不进 `data_fp`，切换 quota/alpha 必须新 `--out`，不得混训。

**验收**：`tests/remote/test_cloud_pool.py`、`tests/worker/test_stream_alpha.py`、
`tests/remote/test_offline_eval_pool.py`、`tests/worker/test_remote_serve_pool.py` 绿；真机连续两轮
`spawned=0`、段末无 `serve-any` 残留。

---

## §42 rollout 绝对优先、eval 排队吃间隙：进程级 eval 闸 + 去掉让位 floor + 窗口从权重就绪起算（2026-11-03 用户口径）

> **已被取代**（2026-11-04）：FIFO / 并发上限 / `Preempt` 收手随任务级统一派发退役——
> 「rollout 优先」改为冻结 eval 新投递、在飞局自然落账。现行全文见
> `docs/nn/engineering.md` §111 与 `DECISIONS.md` §2026-11-04-goalnn-task-level-eval-arbitration。

**用户口径（本次改动的唯一依据）**：

> 「前一个 eval 未完成，不启动后面的 eval ！！！不管多少课程，rollout 和 eval 都是排队！
> 所有 rollout 优先级都高于 eval，一个 it 的 rollout 完全结束后才派发另一个 it 的
> rollout/eval；rollout 进行过程中，不会被插队，它内部可以满铺可以竞速；eval 进行过程中，
> 可以被新到的 rollout 插队。」
> 「rollout 和 ppo 是训练的两大主体，必须保证！eval 只需要利用 rollout 间隙来完成，就算
> 训练过程中赶不及，可以等训练结束后再继续补！」

**现场**（z5-safe-base it25）：700 局 / 窗口 1800s，收工只落 589 —— 93 局从未派出、
18 局 lost。三条叠加原因：

1. **让位留 floor**：`eval_slot_cap` 旧口径 `max(1, concurrency − inflight)` ⇒ 节点被
   rollout 占满时 eval 仍各开 1 条线程（4 节点 = 4 线程拖 700 局，1838s 只跑 589）。
2. **多轮 eval 并发**：兄弟课程各自到点就派，后来者不排队，**一起分同一批节点的剩余槽位**
   （同课 it30/it35、z5-idle12 每 ~10 分钟一发）。
3. **窗口从派发起钟**：kaggle 的一次权重 POST 挂 187s（`WinError 10054`），窗口白烧；
   其余节点还在等最后一个 POST 才开采（整轮 eval 被一个慢节点钉住）。

**落地（判据与实现分居，派发器只消费）**：

| 改动 | 位置 | 判据 / 契约 |
|---|---|---|
| 进程级 eval 闸：FIFO 取号 + **最多 2 轮并发**（2026-11-04 由单飞上调，见 `engineering.md` §109）+ rollout 插队 + 原位续跑 | `worker/eval_gate.py`（新，零依赖叶子） | `submit(job)` 的 `job(token)` 返回真值 = 被插队（票留原位，下一间隙续跑）；假值 = 完成；开跑条件 = 无 rollout ∧ 在跑 < `MAX_CONCURRENT` ∧ 票在前 K 位 |
| `eval_slot_cap` **去掉 floor**：`max(0, concurrency − inflight)` | `worker/eval_yield.py` | 占满时 eval 0 线程——「全力保证 rollout」；空出来的槽由 `EvalConsumers._grow_slots` 每 15s 补 |
| 收工第五态 `preempted`（优先于 machine-fault/workers-gone） | `worker/eval_yield.py::eval_close_reason` | 被插队 = 主动收手，不是异常；票会续跑，所以不报丢局 WARN |
| rollout 作用域只包采集段：`with eval_gate().rollout():` | `trainer/loop_round_steps.py::step_rollout` | 组合轮体与细粒度 Supervisor 都经本方法 ⇒ 两路共用一张闸；作用域一开，正在跑的 eval 立刻收手 |
| `dispatch_eval_bg` = 把票交给闸（不再直接起派发线程） | `trainer/eval_dispatch.py` | 返回的线程 join 到「任务真正完成」（被插队时线程继续等间隙续跑） |
| 窗口从**权重就绪**起算（POST 前先给临时上限 `window + post_budget`，POST 收工后改写） | `trainer/eval_dispatch.py::EvalDispatcher.run` | POST 挂死不再白烧窗口；`post_budget = min(300s, max(60s, taskTimeoutSec))` |
| 权重下发**流水线**：`on_alive` 一到就孵化该节点的消费线程 | `common/distribution.py` + `EvalConsumers.spawn_node_once` | 先就绪的节点先开采，不再等最后一个 POST；`spawn_node_once` 去重（on_alive 与 POST 收工后补齐两条路会撞车） |

闸为什么是**进程级**而不是按课程：生产是**一个** `run_rl_cluster --serve` 进程装所有课程
（dashboard 的 trainer spec 不带 `--course`，发现模式永不退出）⇒ 全局一张闸就够，且排队中的
eval 在训练收尾后还能继续补（用户口径「训练结束后再继续补」）。手工 `evalA` /
`dispatch_eval_round` 直调不过闸（人点名的一次性评估）。

**范围（有意不接闸的地方）**：`dispatch_eval_bg_m1`（intent/goal 旧派发流）与预采集子进程
（`--precollect-early`，后台预取）不过闸——前者是另一条评估产品线，后者是采集本体的一部分；
接上会把 eval 饿死在默认 stream 模式下。显式课程模式（非发现模式）在 `all_settled` 后进程退出，
排队中的 eval 只保证在发现模式（生产）里补完。

**用例**：`tests/worker/test_eval_gate.py`（默认 2 并发 / 第三票等空槽补位 / rollout 收全部在跑轮且
原位续跑 / 单槽 FIFO（`max_concurrent=1`）/ rollout 期间不启动 / 拿新令牌 / 钩子幂等与迟到钩子 /
作用域计数 / 任务异常不卡队 / 进程单例）·
`tests/worker/test_eval_yield_split.py`（`eval_slot_cap` 去 floor 的边界、`close_reason=preempted`
的五态互斥）· `tests/trainer/test_eval_dispatch_resilience.py`（`on_alive` 流水线：慢节点 POST
未收工、快节点已取活；插队：`run()` 返回 True + summary `preempted` + 不熔断节点 + 不再取活）。

**被否决**：保留 `floor=1`（rolling 优先级被 eval 反超）· 按课程各建一张闸（同进程里它们仍是
同一批节点，逐课排队等于没排）· 插队 = 取消本轮（重跑整轮重复计费，已落盘行还得去重）·
窗口继续从派发起钟（一个挂死的 POST 就吃掉 10% 窗口）· 让 EvalGate 决定节点份额（那是
`eval_yield` 的判据，闸只回答「现在能不能开跑」）。

---

## §40 兄弟课程 eval 互杀：断连作用域缺课程身份 + 权重 POST 裸 socket 异常炸整轮（2026-11-02）

**现场**（`tmp/trainer-cluster.log`，z4-nav 与 z4-polish 同进程同 codeHash 并跑）：

| 课 | eval 行（it0/5/10/15） | summary |
|---|---|---|
| z4-nav | 800 / 800 / 800 / 800 | 00:04:27 · 00:14:22 · 00:24:57 · 00:34:14 全部落盘 |
| z4-polish | 800 / **0** / 800 / **517** | 只有 it0（00:22:35）、it10（00:38:45） |

两臂每 5 轮一次「同秒互杀」，一次停派十几分钟：

```
nav it0  settled 00:04:26 → polish 00:04:27 起成片 aborted: settled complete
nav it5  settled 00:14:22 → polish 00:14:59 整轮 URLError（下面第二条）
nav it10 settled 00:24:56 → polish 00:24:57 起成片 aborted（00:37:51 本机兜底才接上）
nav it15 settled 00:34:13 → polish 00:34:14 起成片 aborted（卡在 517/800）
```

### 根因 A：`req_scope` 只有 iterId，没有课程身份

* `eval_dispatch` 的断连作用域是 `f"evalscope:{eval_iter_id}"`，而 `eval_iter_id =
  {RUN_ID}.{it}ev`；`RUN_ID` 是**进程级**（`trainer/dispatch_queue.py:17`）。同一 trainer
  进程承载的兄弟课程同轮 eval ⇒ 作用域字符串逐字节相同。
* 任一课 settled/收工就 `abort_active_requests(req_scope)`（收工路径与 `_settle_complete`
  两处）——它按 tag 置全局中止并关同 tag 的在飞响应 ⇒ **另一门课的在飞请求全被掐死**。
* 后果链：每节点连续 9 次瞬时失败 → 整轮停派；本机兜底要等 `live_workers` 归零，而阻塞在
  `urlopen` 等响应头的连接不在 `_ACTIVE` 注册表（`common/distribution.py` 自己写了这条
  局限），abort 关不到，只能等 `taskTimeoutSec≈900s` ⇒ 停派后 13–15 分钟才兜底。
* 代码在 D14 已承认「多课程同进程共享 RUN_ID ⇒ eval iterId 恒同」（`eval_dispatch.py`
  的 course_fp 段），当时只给节点 resultCache 加了课程分量，**漏了断连作用域**。

### 根因 B：单节点的裸 socket 异常炸掉整轮权重 POST

* z4-polish it5：00:11:10 派发 W5，00:11:23–28 权重已到 self/a97/gcs；第 4 台 kaggle
  的 POST 拖到 00:14:59 抛 `URLError: [WinError 10054]`，**一局都没派**。
* `post_weights_parallel._push` 只捕 `DistError`；`_request` 不包装 `OSError` ⇒ 裸
  `URLError` 穿过 `fut.result()` 终止整批，「失败节点记日志后排除」的语义被跳过。
  同型异常 00:41:14 也杀过 z4-nav 的一轮 eval —— 这条路径碰一次中一次。

### 修法（全部带回归用例）

| 改动 | 位置 |
|---|---|
| 新的纯函数 `eval_request_scope(eval_iter_id, course_fp)`：作用域 = `evalscope:{course_fp or '-'}:{iter}` | `worker/eval_yield.py` |
| `clear_abort(tag="")` 支持按作用域清除（空参仍是全清，旧调用方不变）；eval/batch 两个单元开头改传自己的 scope | `common/distribution.py` · `trainer/eval_dispatch.py` · `trainer/batch_runner.py` |
| `_push` 改捕 `(DistError, OSError)`：单节点剔除，不炸整批 | `common/distribution.py` |

用例：`tests/trainer/test_eval_dispatch_resilience.py::test_eval_request_scope_is_per_course`
（两门课同 iter_id 跑真实派发器，scope 必须不相交）·
`tests/worker/test_eval_yield_split.py::test_eval_request_scope_carries_course_identity` ·
`tests/common/test_dist_common_poll.py::test_clear_abort_is_scope_selective` ·
`tests/common/test_dist_weights.py::test_post_weights_parallel_excludes_node_on_raw_socket_error`。

**遗留**：z4-polish 的 it5（W5）已是 0 行，修法不回溯；该轮可由收官 drain
（`_drain_pending_eval` 按归档权重逐轮补，≤600s/轮）或手工 evalA 补评。it15 会在本机
兜底接上后自行补满。

---

## §41 eval 账本的两个写者：每路径单写者（不靠调用方加锁）（2026-11-02）

**现场**（`tmp/z4-polish/eval_log.jsonl`）：it60 的 summary 报 799 局 / `dropped=1`，
missing 是 `(2003, 2000000199)`、reason `undispatched`；而派发器同一时刻的收工行是
「派出=800 认领=800 落盘=800 缺口=0」（01:51:13，内存里的 `landed` 满 800）。

* 账本第 7671 行是一条 **119 字节断头行**（`er"], "killerKinds": … "stopRuns": [7]}\r`）：
  某行的**行首被覆盖**，只剩尾部；`dist-agent-meta.jsonl:13068` 同病（孤立一个 `}`）。
* 逐 stage 数 it60：2000/2001/2002 各 200，2003 只有 199（唯一集 799）；meta 的
  `ok=true` 同样 799（it50/it55/it65 都是 800）。
* 两轮 eval **本来就会重叠**：`_sweep_eval_tail` 刻意不 join it55 的尾巴
  （01:44:27–01:56:03），it60 在 01:47:52 就开评（到 01:51:12）——两条腿写同一个账本。

### 根因：锁住在「轮」上，挡不住「轮与轮」

* 每个 `EvalDispatcher.run()` 自建一把 `jsonl_lock`，`record()` / summary 各自
  `open(..., "a")`。两轮各持自己的锁 ⇒ 对同一文件是**两个写者**。
* Windows 的追加句柄不是原子 `O_APPEND`（各写各的句柄偏移，CRT 在 write 时才 seek 到
  EOF）⇒ 后写者覆盖前写者刚写的行首。
* summary 的读数来自**重扫账本**（`settle_eval_summary`），于是 799 覆盖了内存里的 800，
  缺口被归成 `carried`（语料全集 − 台账）+ `undispatched` —— 事故当天看不出是写坏了。

### 修法：写入口收敛到「每路径一个写者」

* `common.fs.append_jsonl` 改为队列 + ack：调用方只投递**已编码的整行**，写者线程逐行
  `open/append/close`；**同一路径任何时刻至多一个追加句柄**，返回即已落盘（成功边界不变）。
  写失败把 `OSError` 原样回给调用方（`_record_with_retry` 的语义不动）；写者自身不死。
  空闲 30s 自行退场（不持句柄），下次 append 重建。
* `trainer/eval_dispatch.py`：`record()` 改 `append_jsonl(eval_jsonl, row)`；summary 通过
  `settle_eval_summary(append_row=…)` 注入**同一个**写者；本轮的 `jsonl_lock` 删除。
* `worker/eval_track.py`：`settle_eval_summary` 的 `jsonl_lock` 形参改为注入式
  `append_row: Callable[[dict], None]`——纯逻辑底座仍不 import `common.fs`（分层守卫）。
* 同一棵树上的写点一并收口：`remote/offline_eval.py`（云机槽位线程）、
  `trainer/batch_runner.py`（B/C 行与 A 层共用账本）、`trainer/eval_a_once.py`（手动补
  summary）。`worker/agent_meta.py` 经 `common.fs.append_jsonl` 自动获得串行化。
* **范围**：只保证**同进程**（本仓的 eval/rollout 都住在 trainer 进程内）。跨进程同时写
  同一账本不在本原语保证内——各课程各有自己的 `eval_log.jsonl`。

### 判据

* `tests/common/test_jsonl_writer.py::test_same_path_never_has_two_append_handles`：
  打桩 `open` 统计同路径追加句柄的并发数（放大持有窗口，不赌 OS 时序）。修前实测
  **6 个并发句柄**（确定红），修后恒为 1；并校验 30 行全部可解析、每线程行序不乱。
* `test_write_error_reaches_caller_and_writer_keeps_running`：一次 `PermissionError`
  之后写者继续服务后续行（`_record_with_retry` 依赖这条）。
* `tests/trainer/test_eval_dispatch_resilience.py::test_eval_rows_and_summary_go_through_the_single_writer`：
  真实派发一轮，逐局行 + summary 必须都经过 `common.fs` 的写者（绕过它直接 open 即红）。

---

## §39 节点 503 busy 的归因：多腿 × 多课共用一个准入池（2026-11-01 排查）

### 事实链（代码）

* **节点准入是一个全局计数、且没有队列**：`tools/agent/sampler-agent.ts` 的 `activeWorkers` 是整进程
  在飞局数；`activeWorkers >= workers` 立刻回 `503 {"error":"busy"}` + `Retry-After: 5`（同步腿与
  `x-async` 腿各一处同判据）。`workers` 是 agent 自己的池上限（`--workers`，缺省 `physicalCores()`）；
  **rollout 与 eval 共池**，池满就是池满，与「这条腿是谁」无关。
* **协调器每条腿各开满 per-node 线程**：`c_n = max(1, 配置 concurrency or ping.cpus)`，rollout 在
  `trainer/dispatch.py` 里是 `for _ in range(nd["c"])` 起消费线程，eval 在 `trainer/eval_dispatch.py`
  里同样按 `c_n` 起线程。两条腿的在飞账**互不可见**；跨课程（不同 trainer 进程）更是各算各的。
  ⇒ 一台节点的需求 = Σ(每条腿 × 每门课) 的 `concurrency`，与节点 `workers` 没有任何对齐。
* **`busy` 是瞬断**：`common.distribution.is_transient_error` 判它可恢复 ⇒ 只回队、**不消耗 attempt
  配额**（`trainer/dispatch.py` 的 `transient_err` 分支），于是整个窗口内反复撞同一堵墙。

### 实测（`tmp/trainer-cluster.log`，24h / 451 万行 + 2026-11-01 18:xx 活探针）

| 指标 | 读数 |
|---|---|
| busy 行 | **239,512**（占日志 5.31%）· dist 151,131 / eval 88,364 |
| 回队 vs 丢弃 | requeued 227,590 / dropped 11,922（后者日志里写作 `fanout copy … main in flight, dropped`） |
| 唯一 (course, stage, seed) | 121,033 ⇒ **1.98 次 503/任务**；最惨 64 次（`y36-explore s2010/seed2000000015`） |
| 单秒突发 | 最大 **81 条同秒**（07:44:26 `y20-escape`）；同秒 ≥8 条的簇 ≥6,379 个 |
| 并发课程 | 同一分钟里最多 **16 门课**各自撞过 503（常见 7–8 门） |
| eval × rollout 叠加 | 1,525 个「同课同分钟两腿都 busy」；只 eval 1,699 / 只 rollout 5,239 |

活探针（`GET /v1/status`，authKey 取自 `rl-config.json`）：

| 节点 | 配置 `concurrency` | agent `workers` | agent `cpus` |
|---|---|---|---|
| self | 6 | 8 | 8 |
| mac | 5 | 6 | **4** |
| a95 | 6 | 7 | 8 |
| a97 | 6 | 7 | 8 |
| kaggle | 4 | 4 | **2** |

两点：① 配置的 `concurrency` 已经≈节点整池 ⇒ **一条腿就能把节点占满**，第二条腿（rollout + in-loop
 eval）或第二门课必然溢出（实测的形状正是「同秒一批 18 次 503」这种波次起步）。② mac / kaggle 的池
比物理核还大（6 worker / 4 核、4 worker / 2 vCPU）：单局更慢 ⇒ 池被占得更久 ⇒ busy 更密
（`--workers` 是节点侧手配值，不走 `physicalCores()` 缺省）。

### 结论（按杠杆排序）

1. **节点侧有界排队**（首选）：把「立刻 503」换成「有界 FIFO + 等一个槽（带超时）」。节点已有常驻池与
   就绪帧（`__SERVE_READY__`），要加的是等待队列本身；收益是 12.1 万个任务的重复请求里绝大部分变成等待。
2. **协调器侧共享每节点预算**：一个节点一份 token（hub 中介或文件锁），rollout / eval / 多课共用
   `workers`，而不是各拿 `concurrency`。跨进程共享账是根；单机内先做「eval 腿上限 =
   `max(1, concurrency − 本课 rollout 在飞)`」也能消掉一半重复。
3. **配置护栏**：`Σ(启用课程 × concurrency) > 节点 workers` 时开课即响亮告警；`concurrency` 不超过
   `ping.cpus`，节点 `--workers <= physicalCores()`（今天的 mac / kaggle 都超了）。
4. **fanout 别往忙节点发**：11,922 个丢弃多数是竞速副本撞 busy；`pick_race_target` / `fanout copy`
   前先读一次 `/v1/status`（或在候选里排掉 `busy`）即可省下这部分流量。

### 落地（2026-11-01，同日跟进）

前两条先做「单机可验证」的一半；第 3/4 条留作后续。

* **节点侧有界排队**（杠杆 1）：`tools/agent/admission-queue.ts` 有界 FIFO（缺省等 12s / 队列 32），
  池满不再立刻 503；队列满 / 超时 / 客户端断开仍回**逐字节相同**的 `503 {"error":"busy"}` +
  `Retry-After: 5`，`--admission-wait-ms 0` 是回退档。`/v1/status` 新增 `admission.{active,waiting}`
  与 `admitted/timedOut/rejected` 计数。
* **eval 让出在飞槽**（杠杆 2 的单机口径）：`/v1/ping` 加法新增 `inflight`（整进程在飞局数），
  `eval_slot_cap(concurrency, inflight) = max(1, concurrency − inflight)` ⇒ 本课 rollout 占着的槽
  eval 不再重复要一遍。floor=1 是「让位不饿死」（否则 800 局退化成纯等窗口 = `workers-gone` 形状）。
* 用例：`tests/agent/admission-queue.test.ts`（FIFO 唤醒 / 超时 / 队满 / abort / 容量 2 五排队者
  active≤2）· `test_eval_yields_to_inflight_on_the_same_node`（inflight=3 ⇒ 峰值并发 1；空节点对照
  ≥2，防夹具自证）· `test_eval_slot_cap_semantics`（真值表 + floor）。
* 仍未做：跨进程共享每节点预算（hub 中介 / 文件锁，杠杆 2 的完整版）· 配置护栏（杠杆 3）·
  fanout 排掉忙节点（杠杆 4）。真机读数（`admission.waiting` / busy 行数）等下一轮饱和集群。

## §38 逐局流式采集：采完一局就判差额最大的关（2026-10-27 用户口径）

**用户口径原话**（2026-10-07 起第 N 次重申，所以这次直接钉成集成用例）：

> 采完一局，立即判断差额最大的关卡，立即用空出来的 worker 采集该差额关卡的样本，
> 直到所有关卡样本量满额。**不需要一轮一轮的补。**

### 病：前几版都错在「批」这个粒度

旧形态 = `worker/iter_topup.topup_rollout` 的 `while batches < max_batches`：初波
（`games_per_stage_by_stage` 预排）→ 整批跑完 → 重算缺口 → 再一批。三件事一起错：

1. **不是「采完一局就判」**——批里最慢的那局（35 关 6–15s、偶尔 30s 撞硬顶）决定下一次决策
   的时刻，短局关交出的槽位只能干等；
2. **局均 est 只能事后校准**——批尾才知道真实的 `samples/局`，于是批次越补越小、越补越偏
   （现场 41–47 批，一轮撞满 `OFFLINE_LEASE_TTL_SEC=900`）；
3. **账目按批走**（`topup{k}/` 子目录、逐批 spec/data_fp/报告合并）⇒ 每批重扫盘、重新聚合，
   `merge_iter_reports` 还要在调用方手工装配四个轮级键。

### 修法：一个调度器 + 一个池，整轮只有一段

```
槽位空出 → 问调度器「下一局派哪一关」→ 派一局 → 它结算 → 立刻回到第一步
```

* 新模块 `worker/stream_collect.StreamCollector`（纯逻辑 + 轻量账本：无 IO / 无子进程 / 无随机）：
  判据是**已结算样本的差额** `quota − collected`，最大的先派，同额按 stage 升序（确定性）。
* `next_game()` **三态**，混了就是静默短采：`[argv]` 派这一局；**空列表** = 本拍没活（在飞的
  局预计就补齐，供给不关）；`None` = **终局**（所有关满额或撞硬顶）。冷启动（无局均估计、每关
  已有一局在飞）返回空列表——返回 `None` 会让调用方关掉供给、只采到「关数」局。
* **在飞的局也算账**（`collected + unsettled × est ≥ quota` ⇒ 本关先不派）：否则宽槽位会在同一
  关上叠派，过采放大到「槽位数 × 局均样本」。没有估计时只留一局在飞（它回来就有估计）。
* **不猜局数**：本模块只回答「下一局是哪一关」；满额是每局结算后重算出来的。硬顶只作兜底
  （显式 `max_games_per_stage` → 计划 est 反解 → 本关实测 est 反解 → `DEFAULT_TOPUP_MAX_BATCHES_UNKNOWN`，
  先到先冻），触顶的关进 `capped_stages`（响亮，不静默短采）。
* **同一条连续流**：第 k 局 = `stage_seeds(rotate_seed, it, stage, start=k, n=1)`，与
  `volume_waves.initial_wave_pairs_by_stage` / `volume_quota.continuous_pairs` 同一个 `0x5EED`
  流 ⇒ 「接着抽」是构造性的；`--out` 全局续号（`w{i}` 不与计划里任何一条重号）。
* 接线：`worker/iter_rollout.run_iter_rollout` 新增 `next_game` / `on_game_settled` 两个钩子；
  `next_game` 缺席 ⇒ **逐字老行为**（argv 就是全部要跑的局）。流式档里 `workers` = 槽位
  （不再被「本批局数」夹小，否则 4 核只跑 1 局）。`remote/worker.py` 用
  `StreamCollector.from_spec(manifest["rollout"])` 一处接线，`volume` 缺席（在线 kind=iter /
  老计划）= 不开流。

### 「实产 == 声明」一个字没放宽

计划里的 argv 在流式档只当**每关一条模板**（自定义关的 `--stage-json` 只在自己模板里，
跨关取模板会把它删掉/带错）。轮末的声明集 = **实际派出去**的那一组，`iter_rollout` 用它重建
spec 再算 `data_fp`，`verify_shards` 逐位不变。

⚠ **判据必须是内容不是条数**（本轮实撞）：局数与计划**恰好相等**时（每关计划 1 局、实测就满额
的冷启动轮），计划与现场只差 `--out`，按 `len()` 判会漏掉重建 ⇒ `collect_reports` 去
`job/w0/_rl_report.json` 读一份不存在的报告、整轮拒收。复现用例：
`e2e/test_stream_collect_e2e.py::test_declaration_is_the_dispatched_set_even_when_the_count_matches_the_plan`
（旧写法在它下面必红，已当场验过）。

### 否决的备选

* **继续调批次宽度 / 批数上限**——批的粒度决定了「慢局顶住决策时刻」，调参数治不了；
* **让 hub 算下一局**（服务端下发逐局 argv）——每局一个 HTTP 往返，且把「节点本地槽位」这个
  只有节点知道的事实搬到服务端；
* **按 est 反解每关要采几局**——误差 ±40%，多派/少派都变成过采或短采（反探针见
  `plan/rollout-estfree-worksteal.plan.md` §4.1）；
* **保留 `iter_topup` 作降级路径**——两套采集形态各有一份账本，正是「一批一轮」被写回来的入口；
  离线任务包版本门（`code.zip` 与 worker 同源）保证没有在飞的旧包要兼容。

### 落地与守卫

* 新：`worker/stream_collect.py`、`tests/worker/test_stream_collect.py`(12)、
  `tests/helpers/stream_spec.py`（单测与 e2e 共用一份 spec 工厂）、`e2e/test_stream_collect_e2e.py`(4)。
* 改：`worker/iter_rollout.py`（钩子 + 动态 argv + 按内容重建声明集）、`remote/worker.py`（接线）、
  `worker/{plan,volume_alloc,rollout_argv}.py`（注释/`retarget_argv` 的下沉与续号）、
  `trainer/{loop_export,loop_transport}.py`。
* 删：`worker/iter_topup.py` + `tests/worker/test_iter_topup.py`（含 `merge_iter_reports`）。
* 轮报 `volumeTopup` 键与旧形态同源（`rule`/逐关账/缺口/浪费/触顶），另加 `mode=per-game-stream`、
  `dispatched_games`、`planned_games`（计划局数留作读数面：证明「计划 46 局 / 实采 52 局」这类差额）。
* 日志：开场一行 + 收尾一行（`StreamCollector.summary_line()`），不逐局打。

## §37 离线 notebook 的训练放大：`sample_mult` / `epoch_mult`（2026-10-24）

**用户口径**：高配云机执行 `battle.offline.ipynb` 时，希望提高每轮采样量与 PPO 更新波次，
加快收敛。两个旋钮都只在**训练侧**生效，缺省 `1.0` = 任务包/课程原样；评估语料不变
（评估是测量，跟着放大就没有可比性）。

| 旋钮 | 缺省 | 语义 |
|---|---|---|
| `CFG.sample_mult` | 1.0 | 每轮训练采样量 × N。带 `volume` 块的课重算 `target_transitions`、`per_stage_quota`、`games_per_stage_by_stage`（同一纯函数族，节点同源校验照过）；固定对集课补 `ceil(n×N)−n` 局**新种子**（`SAMPLE_SEED_STRIDE = 2**30`，不是重跑同一局） |
| `CFG.epoch_mult` | 1.0 | 每轮 PPO `epochs × N`，向上取整、最少 1；只改逐轮 manifest 的 `epochs`，不改方针/关卡/命数 |

* 传递链：notebook → `offline_boot.build_run_argv`（**非缺省才传** `--sample-mult`/`--epoch-mult`，
  旧任务包 argv 逐字不变）→ `remote.run_loop` → `RunContext.sample_mult/epoch_mult` →
  `remote.plan_run._run_iteration`。
* **不改计划身份**：盘上的 `plan.json`/`manifest.json` 不重写；放大发生在逐轮执行面，因此
  续跑、hub 对账、产物指纹的既有契约不动。同一组倍数 + 同一 `(plan, it)` 重放仍是确定性的
  （固定对集的新种子是按序纯函数，volume 是同一 `alloc_games_by_stage` 重算）。
* `volume.topup.max_games_per_stage > 0` 时跟着抬（否则放大后的配额会被旧硬顶卡住）；
  `0 = 无顶` 保持 0。老五字段 `volume`（无 `est_s_by_stage`/分关局数，在飞计划）只放大
  `target_transitions`/`per_stage_quota`/`games_per_stage`，块形状不变。
* 观测：`offline_boot` 启动日志打印 `样本×N epochs×N`；每轮 `LogBundle` 有「放大」一行
  （实际局数 + 生效 epochs）；`plan_handoff` 开段时也打一行。
* 守卫：`tests/remote/test_offline_notebook.py`（CFG 键）·
  `tests/remote/test_offline_boot.py`（缺省不传 / 非缺省原样 / 非法值拒）·
  `tests/remote/test_run_loop.py`（固定对集补新种子、volume 三件同源放大、老五字段形状不变、
  端到端倍率生效）。
* **代价/边界**：放大直接增加墙钟与产物体积；`sample_mult` 只放大训练采样，不改
  `eval_games_per_stage`；`epoch_mult` 不改变学习率/裁剪等 PPO 超参，只增加遍数。
* **兼容**：只有**非缺省**才发新 flag；旧任务包（`run_loop` 还不认这两个参数）若显式设了
  倍数会以 argparse 报错收尾——用当前分支重导任务包即可；缺省 1.0 的旧包行为逐字不变。

## §36 落点链再砍一刀：**删掉网络盘测速探针** —— 默认本地盘，网络盘只在回传失败时出现（2026-10-14）

> ⚠ **本节推翻 §35.1（探针上界）与 §34.2 的速度闸（评审 F6）**。上游：`plan/offline-local-disk-first.plan.md`
> （v2，2026-10-14）+ 评审 `plan/offline-local-disk-first.review-bf.md`；用户当日三条拍板（① 默认写本地盘、
> ② **全腿**（含产物目录）本地盘、③ 只在回传失败时备份网络盘）；落地记录 → `DECISIONS.md`
> §2026-10-14-goalnn-offline-local-disk-first。
> 现场（云机 `y5-hit`，02:48:49 → 02:51:08）：**139s 静默**——`轮次补传检查` 的 `ticks 5→6` 而 `cpu 只 +0.91s`
> （纯阻塞 IO），同一轮 rollout 腿刚报过 `probe_probe=超界回退｜5s 内没返回`，缺口末尾才打出 `_layout()` 的
> 正常支路唯一一行；eval 本体只用了 2.0s。

* **为什么「上界」治不了它**（§35.1 的解法被推翻的理由）：`call_bounded` 是「可放弃的等」**不是熔断**
  （被放弃的线程是 daemon：不杀、不 join）⇒ 5s 上界买到的是「5s + **一条仍在写 8MB+fsync 的残留线程**」，
  而残留线程继续压同一个挂载点。真正的问题是**这笔等根本不该存在**：网络盘的速度不是我们需要的决策输入。
* **删掉的东西**（生产路径上不再有任何对网络盘的测速调用）：`common/scratch.probe_write_speed_mbps`
  （8MB 顺序写 + fsync + 回读）· `SCRATCH_PROBE_BYTES` · `SCRATCH_PROBE_MIN_SPEEDUP`（F6 速度闸）·
  `resolve_scratch_root`/`open_scratch` 的 `probe=` 注入缝 · `common/game_watch.PROBE_CEILING_SEC`（§35.1 的
  5s 上界）。判据只剩**容量**一条（`free ≥ need × 1.5`，`need` 不含比值）。**代价（明写）**：不再证明
  本地比网络快，直接假定它快（拍板-1 就是这个假定）；「`/tmp` 是不是本地介质」（§34.2 原话 = 仓内无取证）
  改由落点读数 + 首轮墙钟取证。
* **rollout 腿**（`worker/iter_rollout.py`）：落点段从 `call_bounded(open_scratch, PROBE_CEILING_SEC)` 改回
  **裸调**——剩下的只有本地盘操作（mkdir / 写探针 / unlink / statvfs），「挂住的挂载点」这个物理来源消失。
  `install_tree`/`mirror_inputs` 仍是真网络 IO ⇒ **保留** `call_bounded(SCAN_CEILING_SEC=60s)`。轮报读数
  `probe_probe` → **`落点=本地:<path>｜建布局 x.xxs`** ∨ `落点=网络(回退原地｜成因=…)｜建布局 x.xxs`
  （成因取自 `open_scratch` 的说明行：`off` 一族 / 不可写 / `free=… < need=…`）。
* **eval 腿**（`remote/plan_handoff._eval_job_builder`）：五处裸调用一律包上界、与 rollout 腿同口径
  （`install_tree`→`SCAN_CEILING_SEC`；`clear_dir`×2 / `install_file`→`DRAIN_CEILING_SEC`），任一步超界/失败
  ⇒ **本段**降档回退原地（`state["layout"]=None`：不再每轮各付一次注定等满的上界）+ 响亮一行；并补上
  `[eval-cloud] 落点=…｜建布局 x.xxs` 读数（此前该腿**零读数**，现场因此只能靠时间戳推断）。
* **`submit()` 的装配后移**（`remote/offline_eval.CloudEvalRunner`）：`submit(it)` 只入队一个 thunk，
  `dict(self._build(it))` 挪进后台 `_loop` 里求值 ⇒ 装配的任何挂死只拖 eval 自己，不再拖训练循环。
  安全性 = 调用点在 `_checkpoint` **之后**（`it-NNN/weights.json` 已原子落盘，`wver` 不变、账本可配对）。
* **逃生门补真语义**：`NN_ROLLOUT_SCRATCH=off`（同族 `none/0/false/no`，大小写不敏感）⇒ **强制回退档**
  （跳过整条候选链、不建目录、不探针）。此前它被当成路径 ⇒ 在 cwd 下建一个叫 `off` 的目录并当 scratch 根用
  （文档承诺的一键回退是坏的）。
* 守卫：`tests/remote/test_rollout_scratch.py`（落点解析在 job 目录上**零写入**的哨兵 mtime 对账 · `off` 档不建目录 ·
  落点读数 · eval 腿超界降档的墙钟上界 + 回退档三件读数 · 注入慢 build 后 `submit()` 仍 < 0.1s）·
  `tests/remote/test_round_ctx.py`（落点解析一轮一次）· `tests/remote/test_offline_eval_cloud.py`（thunk 后移）。
  文本断言基线抬一格（1457 → 1460 = 新增 5 条读数行 − 删 2 条旧读数行，账在
  `tests/test_source_text_assert_budget.py` 模块头）。
* ★ **两个根 + 恢复腿（同日 B1/C2 腿落地）**：
  · **热面**（scratch，`common/scratch`）：`/dev/shm` > `/tmp`，随时可重建（§34 的壳）；
  · **持久面**（产物根）：默认 **节点本地盘** —— `<NN_LOCAL_ROOT ∨ /tmp>/battle2-offline[-<课>]`
    （`remote/offline_deliverable.resolve_local_root`，显式 `CFG.local_root` 也可；不可写/不可建 ⇒
    **回落网络侧产物根 + 响亮一行**，不改成响亮失败：产物根没有第二处落脚）。落地形态：
    `course_work_dir` 拆成 `net_root`（下载缓存/job 目录/包/token）与 `net_artifacts_dir`
    （= 今天的 `work/run`，**常态零写入**），`run_one_course` 的 `dest` 与 `--artifacts` 改指本地根；
    `remote/artifacts.resolve_artifact_dir` 的「本地优先」**只是兜底**（生产路径恒有显式 `--artifacts`），
    新增 `resolve_backup_root`（备份必须是网络侧）；`--backup-root` 从 `offline_boot` 递到 `run_loop`
    （落点 = `<网络产物根>/backup`，**名字不许带 `it-` 前缀** —— 那是交付包的轮次视图）。
  · **恢复腿**（没有它「产物落本地」= 静默删掉续跑能力）：`offline_boot.restore_from_backup`
    —— 本地三件不齐 ∧ 备份齐（三件 + `it-<last_it>/weights.json`）⇒ 原子反向铺回本地根（逐件
    `os.replace`，三件锚点最后才进 ⇒ 「三件齐」判据不会在途中短暂成立），本地非空**一个字都不动**；
    优先级 = **本地根 > hub 锚点（`--resume-dir`，run_loop 自己会丢旧锚点）> 网络 `backup/`**。
  · **口径改写**（不是顺带）：`ArtifactStore` 模块头/类 docstring 的「新会话用同一个目录再跑一次
    即可续上」 ⇒ **可续跑性 = hub 已收轮次 ∪ 网络盘 `backup/`**（`/tmp` 不抗容器回收）；
    `package_partial`（会话中途、人点的 cell）改读**本地根**（否则它会在产物搬走之后响亮地说
    「目录为空」，把人拿产物的路整条断掉）。
  · 守卫：`tests/remote/test_offline_local_first.py`（缺省落点/显式优先/回落成因/`--artifacts` 指本地
    且网络侧不存在/恢复后本机优先/本地非空不覆盖/备份缺权重不算齐/`install_backup` 自身一致）·
    `tests/remote/test_offline_boot.py`（`package_partial` 三例改读本地根）· `e2e`（首跑：产物目录
    在本地根存在且 `--bundle` 路径不变）。
* ★ **网络盘 `backup/` 的写方 + 段末交付面（同日 C1/B4 腿落地）**：
  · `remote/offline_deliver.backup_pending()`：判据 = `pending()`（磁盘上有、`delivered.json` 里没有）
    —— 「回传失败」的持久化定义。**常态零写入**（零欠账连抽屉目录都不建）；每轮观测（后台腿
    `_push_backlog` 末尾 / 同步腿 `sync()` 末尾）+ 段末强制 sweep（`close()`）；幂等、逐件有界
    （`call_bounded(DRAIN_CEILING_SEC)`）、绝不抛、不改 job 状态。**进程模式由父侧扫**
    （子进程可能是导出那一刻的老快照，新键它不认 ⇒ 静默不备比不实现更糟）。
  · 段末交付档（`deliver-<课>.zip`）改成**有条件**：只有 ① 无 hub（纯手工递送）② 网络侧**有备份抽屉**
    ③ 人显式给了 `download_dir` 才落；否则只打一行「产物在本地根…（补传全成功 ⇒ 没有交付档）」
    —— 一次段末大 zip 拷到慢挂点，正是本计划要移除的那类等待。
  · 至此「网络盘在常态路径上出现 **0 次**，且只在回传失败时出现 **1 次**」两个方向都成立（除
    「首次 TS 树拷贝」与「下载缓存/job 目录」这两笔本就不变的网络 IO）。
* **仍未落地**（`plan/offline-local-disk-first` 的尾巴）：B2（持久面容量判据：本地 free ≥ 段内产物预算）
  与 `docs/nn/remote-transport.md` 的离线版（§81 同族）。

---

## §35 rollout 热路径四刀：scratch 探针有上界 · 补差批按机器宽度铺满 · 轮级 `RoundContext` · **取消搬回**（2026-10-11）

> 起因（`plan/rollout-topup-fastpath.plan.md`，评审 `plan/rollout-topup-fastpath.review-bf.md`）：
> Kaggle 自主 worker（96 核 / 94 槽）上**同一轮内相邻两批天差地别** —— it34 补差1（18 局）3.35s、
> 补差2（**1 局**）48.90s；it49 同形（3.00s → 52.49s）。54 轮里 p50 11.8s / p90 88.9s / max 111.2s。
> 两条根因性质不同（一个是**无界的等**，一个是**批粒度口径**），所以是两刀。

### 35.1 探针上界（真根因）

> ⚠ **本节已被推翻**（2026-10-14，`plan/offline-local-disk-first` §3.1 → 本文件 §36）：探针**连同这个上界**
> 整个删了 —— 上界买到的是「等满 5s + 一条仍在写 8MB 的残留线程」，而「网络盘测速」本身就不该存在。
> 下文保留为历史判断的记录（当时的取舍可读），**不要再把探针接回去**。

`worker/iter_rollout.py` 的落点解析 `scratch.open_scratch(jd, …)` 是这条热路径上**唯一没有上界**
的一步：`probe_write_speed_mbps` 只有 `except OSError`（挂住的挂载点既不返回也不抛），而它跑在
`install_tree` / `mirror_inputs` 的 `call_bounded` **之外**。网络盘一抖，8MB + fsync + 回读
（共 `1 + 候选数` 次）就是几十秒，而这笔等待**每批付一次**。

* **上界另立** `game_watch.PROBE_CEILING_SEC = 5.0`，**不复用** `SCAN_CEILING_SEC`：
  `call_bounded` 超界要**等满 timeout** 才返回（它是「可放弃的等」，不是熔断）⇒ 复用 60s 会让
  「补差批 < 8s / rollout max < 30s」从定义上不可达；而扫盘那 60s 另有语义（几百个小 JSON +
  一遍内容哈希），不能被探针压低。取值 = 本机实测 8MB 探针 **0.009–0.015s / 690–1250 MB/s**
  （tmpfs 与普通盘同量级）× 300 余量，且小于补差批目标。
* **超界的行为** = 逐字回退档（不换根 / 不搬 / 不 drain）+ 响亮一行 + 轮报 `probe_probe`
  读数（`超界回退` / `换根｜探测 x.xxs`）——它是**盘抖动的直接读数**，不是失败。
* 守卫：`tests/remote/test_rollout_scratch.py` 两条新用例（超界 ⇒ 回退且**不挂住**——未包上界时
  实测 4.09s；界内 ⇒ 照旧换根）。新判据里三条是**行为**判据（墙钟上界 / 候选盘有无
  `nn-rollout-*` / 产出在不在 `job_dir`），文本断言基线只抬 1 格（理由在
  `tests/test_source_text_assert_budget.py` 模块头）。

### 35.2 补差批满铺（结构性）

补差批的大小原来由**缺口方程**决定（`topup_games_by_stage` = `ceil(缺口/est)`）⇒ 批必然小、
越补越小；而**批次级固定开销与批内局数无关**（scratch 落点/探针、TS 树安装、权重镜像、
建池冷启动、轮末扫盘与清理）⇒ 批越小，固定开销占比越接近 100%（§34 的「逐局 spawn 重付启动
成本」在**批次**层面的重演）。

* 新纯函数 `worker/volume_alloc.spread_games_by_stage`：本批恰好 `width` 局，轮转均分给
  「未达标且未触顶」的关（顺序 = `stages` 给定序 ⇒ 确定性，不吃随机）；不吃 est /
  不吃 `last_lo_factor`（签名即契约，有用例钉住）。
* `width` 来路 = 首批**实际用过的** workers（`iter_info["workers"]`，`remote/worker.py` 传）
  → `spec["workers"]` → 首批 argv 条数；都拿不到 ⇒ **不补差**（不猜宽度：批大小直接决定墙钟）。
* `game_cap` 仍是**硬顶**（与 plan v3 文本「不做 cap 截断」相反，这是落地的有意修正：既保住
  `test_topup_records_shortfall_when_cap_binds` 的活判据，也不让课程旋钮失效）；批小于 `width`
  的唯一情形 = 所有 eligible 关都到顶。
* 超采（相对 quota）是故意的 ⇒ `wasted_samples` 上升；它是**软指标**（不进任何门禁），
  训练语义不变（`per_stage_quota` 截断在 GAE 之前 ⇒ 多跑的局只烧墙钟）。
* 旧口径归置：`topup_games_by_stage` 的**唯一生产调用点**就是被换掉的那个（`kind=run` 的补波走
  `volume_waves.topup_games`/`plan_topup`）⇒ 保留不删但标注「无生产调用点」，身份 = 对账规格。
* 守卫：新增 `tests/worker/test_spread_games.py`（7 例；含「无顶被写成余量 0 ⇒ 满铺静默成空」
  这个真 bug 的回归）+ `test_iter_topup.py` 按满铺口径重算常量。

### 35.3 轮级 `RoundContext`（同一病的另一半：批间重复固定开销）

补差批复用的是同一个 `run_iter_rollout` ⇒ 在 35.1/35.2 之前，**每一批**都重付一遍与批内局数无关的
壳子：落点探针（8MB+fsync）、TS 树安装、权重镜像、以及最贵的**建池 + 冷启动**（94 个 bun：
`exec` + `traverse` + `wasm` + `attest`×3）。批越小占比越高（it34 补差2 只有 **1 局**，却付了 48.9s）
——§34 的「逐局 spawn 重付启动成本」至此在**批**这一层也复现了一次。

* `iter_rollout.RoundContext`（dataclass）只装**轮级**四件：`root`（探针结论，`None` = 回退档）、
  `ts_home`、`pool`、`workers`（+ `resolved`/`probe_sec` 两个状态/读数）。
  **批级**的 `jd` / `s_layout` / `exec_dir` / `gate` **不进** ctx：每批有自己的 `topup{k}/`、自己的
  `--out` 续号与批级清理 ⇒ 布局由每批自己 `layout_for(root, jd)` 推，TS 树那份才是跨批共用的。
* **池的生涯 = 轮**（S2）：首批建、补差批复用；所有权随之转移给调用方——`remote/worker.py`
  在**补差跑完、PPO 之前** `rctx.close()`（不让 94 个常驻 bun 陪 PPO 吃内存）。
  `ctx=None`（老调用）⇒ 本轮自建自收，行为逐字今天。
* 池**建不起来**（`make_pool` 返回 `None`：开关关 / 脚本不在准入名单；或 `start()` 0 就绪）⇒
  **不**缓存进 ctx ⇒ 下一批允许再试一次（有意：冷启动失败多为瞬态，确定性拒绝重试也只是常数级判断）。
* 守卫：新增 `tests/remote/test_round_ctx.py`（3 例）——探针/TS 树**一轮一次**（含回退档也只探一次）、
  池**一轮只建一次且只冷启动一次**、所有权随 ctx（`ctx=None` 自建自收 + `close()` 幂等）；
  `ctx=None` 的逐字行为仍由 `tests/remote/test_remote_iter.py` / `test_rollout_scratch.py` 守（两文件一字未改）。
* 副作用：`plan §3.7`（补差批池宽）被本节**吸收**——补差批根本不建池了，而「批内并发 = 批内局数」
  不是损失（15 局最多 15 路并行）。

### 35.4 取消搬回（用户第 1 条；含评审 P0-1/P0-3）

滚到现在这句才是真句：**产出就住在节点本地盘上，不再搬回 job 目录**。搬回在 §34 当年是必要的
（节点自己的 PPO 读 `job_dir`），但它同时是「每局一次拷贝 + 一次对账 + 每批一次清盘」的源头。

* **读取根由产出方给出**（评审 P0-1）：`iter_info["shards_root"]` = **轮产出根**（换根档 = 轮 scratch
  目录，回退档 = 真 job 目录），`remote/train_core.ppo_shards_root(job_dir, iter_info)` 消费它
  （空串/缺键/`iter_info is None` 逐字回落 `job_dir`）。**漏了这一步 = 读 0 局语料静默训空**。
* **批产出根镜像进轮目录**：补差批各有 `topup{k}/` ⇒ 批的产出根 = 轮 scratch 目录下镜像真 job 目录
  相对位置的子目录（`scratch.batch_layout` / `batch_rel`，越界响亮 `ProtocolError`）。
  于是「单一读取根 + 递归扫」同时成立，且**每批实产 == 每批声明**的逐位判据仍然成立。
* **轮初清场 + 轮末回收**：产出住在这里 ⇒ ① 首批判定换根后先清一次轮 scratch 目录（上轮/上次尝试的
  残留会被轮末对账当成实产）；② 回收移到**全 job 收尾、PPO 之后**（`RoundContext.cleanup()`，
  `remote/worker.py` 的 `finally`）——PPO 读完才清，ts 家不在这个目录里。
* **容量判据按整轮算**（评审 P0-3）：`_round_need_bytes` = 单批局数 × (1 + `volume.topup.max_batches`)
  × per_game。产出不再搬走 ⇒ 峰值 = Σ批（只按单批算会在轮中途 ENOSPC，而缺盘本该在**进这一轮之前**
  就回退档）。偏严的估算，偏严的失败方向是「回退原地」（今天的行为，安全）。
* **结算判据简化 + 发现前移**（代价）：F7「搬不回去的局不算结算」随搬回消失，结算 = 「跑局 future
  正常返回」；「结了算却没产出」的发现从**搬回那一刻**退到**轮末逐位对账**（实产集 ≠ 声明集 ⇒
  响亮 `ProtocolError`）——失败不静默，但**变晚**。
* 搬回原语（`scratch.drain_tree` / `InstallGate` / `drop_drain_stage`）保留但**已无生产用点**（模块头已标注）。
* 守卫：`tests/remote/test_train_core_shards_root.py`（新）、`tests/remote/test_round_ctx.py`（批镜像 +
  两批同一个 `shards_root` + `cleanup()`）、`tests/remote/test_rollout_scratch.py`（产出在 scratch 且
  轮末**不再清**、job 目录零产出副本、轮容量预算、结算=future 返回 + 空局轮末响亮）。

### 35.5 扫盘去重 + 轮级装配契约（§3.4，就地降级）

plan §3.4 原本要上一个 `verify_round`（「扫全轮再按声明集分组」）——**§3.5 之后它已无必要**：批产出根
镜像进轮目录后，**批根本身就是分组单位**（每批各验各的 = 按批分组，且失败当场）。剩下真正值得做的
只剩两件，都已落：

* **同一批 manifest 不再读两遍**：`run_iter_rollout` 为 `perGame` 读过本批全部单局 manifest，
  `iter_topup._totals` 又为记账扫一遍盘（一轮 300+ 个小 JSON）⇒ `_batch_totals` 优先吃批次报告里的
  **逐局画像**（字段与磁盘单局 manifest 逐字同名，见 `reports._PER_GAME_FIELDS`），
  缺画像（注入的 `run_fn` / 老信息形状）回落磁盘扫。守卫：等价性
  （`test_batch_totals_from_the_portrait_equal_the_disk_scan`）+ 扫盘次数 == 1
  （`test_topup_batches_do_not_rescan_the_same_manifests`）。
* **轮级装配契约进代码**（`remote/worker.py`）：`shards`/`perGame`/`perGameSecs`/`elapsedSec` 四个
  收尾键由调用方一次装配、同键同型；`clean_sec`/`搬回` 无 TS 读方的查证也在那条注释里。

### 35.6 未落地（下一刀；前置判据已写进 plan）

§3.6 回传失败备份 · §3.7 池宽（已被 §3.2 吸收，见 plan 重判）· §3.8 探针缓存（§3.2 后是冗余保险）·
§3.9 读数五分项 · §3.10 LAN 队列同理念。
⚠ §3.5 有一处**已定案但未实现**的连通项：节点自己的 PPO 读的是 `job_dir`
（`remote/train_core.py:526` `shards_root = str(job_dir)`）⇒ 搬回是**承重段**；取消它必须同时把
`shards_root` 指向 scratch 的 exec 根（评审 P0-1 的修法已写进 §2.2-S6 / §3.5 动作表）。

DECISIONS → `DECISIONS.md §2026-10-11-goalnn-rollout-topup-fastpath`（①–④）。

---

## §34 热路径 IO 换节点本地盘：rollout / eval 两条腿的 TS 树 · 每局产出 · 权重落 scratch（2026-10-08）

> ⚠ **2026-10-11 更新（只加指针、不改正文）**：下面关于「搬回（drain）」的时序与判据
> （§34.3 的 1/2/3 三条 + 「搬回的时序」）**已被 §35.4 取消**：产出入住节点本地盘的轮 scratch 目录、
> 不再搬回 job 目录，节点自己的 PPO 改读 `shards_root`。那一段仍成立的部分 = 换根本身（TS 树 /
> 每局产出 / 权重的落点）与三条硬约束作为**原语**的形态（原语保留、当前无生产用点）。

> 起因（plan/rollout-local-scratch）：云机 rollout 一轮 85 个 bun **同时**打 `/kaggle/working`
> （Kaggle 的持久化网络挂载点）—— 读的是同一棵 TS 运行时树（traverse + dlopen `.so` + 读 stage json）、
> 写的是每局 2–3MB 的 shard、还各读一遍权重。卡住的进程末行 = `[features] native 启用`
> （attest 3/3 打完、写产出之前）⇒ 读写都在那一档。
> **判定性对照**：本机同样 85 并发、同样 bun、同样 shard 尺寸**从不生病**，因为本机写的是本地盘 `tmp/`
> ⇒「85 并发」不是病，**「85 并发 × 网络挂载点」才是**。

### 34.1 被搬走的三样热数据（两条腿共用一套机制）

| 数据 | 原落点 | 谁在读/写 |
|---|---|---|
| TS 运行时树 | `run/ts_code_cache/<sha>/` | **rollout 85 个 bun 各读一遍；eval 94 个各读一遍（同一棵树）** |
| 每局 shard | `job_dir/w{i}/rl_s*_seed*/` | 85 个 bun 各写一份 |
| 初始权重 | `job_dir/init_weights.json` | 85 个 bun 各读一遍 |
| （eval 腿）每局 `game_dir` + 当轮权重 | `work_dir/eval-*` / `it-NNN/weights.json` | 94 个 bun 各写/各读一份（200 个目录） |

eval 腿的病**不在写量**（200 × 3.4KB ≈ 680KB），在：① 94 路冷启动读同一棵网络盘上的树；
② 200 次 mkdir+写+读的**元数据操作**落在网络盘上；③ 它与下一轮 PPO 并行（`plan_handoff` 的设计）。
**逐局账本 `eval_log.jsonl` 刻意不动**（见 34.3）。

### 34.2 落点链与布局（`common/scratch.py`）

候选链 `NN_ROLLOUT_SCRATCH`（env，无条件）> `/dev/shm` > `/tmp` > **`None`（回落 `job_dir`）**；
两个闸：容量（`free ≥ need × 1.5`，`need` 不含比值 —— 只乘一次）与**速度**
（16→8MB 顺序写 + fsync 粗测；不比 job 目录快 5× 就不用手）。

* **为什么量速度**（评审 F6）：「`/tmp` 是本地盘、IOPS 高一到两个数量级」在仓内无取证；
  若 Kaggle 的 `/tmp` 也在同一块慢后端上，本 plan 收益为 0 而 drain/清理/拷贝三条失败面照旧
  ⇒ **测出来不够快就回落**（宁可原地跑）。
  ⚠ **这条闸已删**（2026-10-14，本文件 §36 / `plan/offline-local-disk-first` §3.1）：参照值必须在**网络盘
  （job 目录）上现场测**（每轮一次 8MB + fsync），于是它是整条路径上唯一必须碰坏挂载点、又唯一没有上界的
  一步；「/tmp 是否真是本地介质」改由落点读数 + 首轮墙钟取证。
* **为什么不用 `/dev/shm`**：Docker/Kaggle 默认 64MB，85 局需 170–280MB ⇒ 由容量闸弹掉；
  它仍是候选链第 2 档（TPU/大内存实例上可能真够）。
* **布局**：作业私有目录 `<根>/nn-rollout-<作业名>-<hash8(作业根绝对路径)>/`（**同机多会话互不误删**，
  评审 F5）；其中 `r/` = rollout 的 job 相对镜像、`eval/` = 云机评估的 game 目录（互不相干、各清各的）；
  TS 家 `nn-rollout-ts-<sha>/` 在根下、**内容寻址**（两条腿/跨轮命中同一份，先到先拷、后到复用）。
* **回退档 = 逐字今天的行止**（评审 F9）：不搬、不 drain、不换 `_exec_argv` 的根（连候选探针都不跑）。
  非 POSIX 上候选链为空 ⇒ 单测默认跑的就是回退档。

### 34.3 三条硬约束（评审 F1/F3/F4，都改了实现形态）

1. **暂存在 job 目录之外**（F1）：搬回先拷到 `<job_dir>__drain__/<out>/`，对完账再 `os.replace` 改名。
   `scan_shard_dirs` 是 `job_dir.rglob("rl_s*_seed*")`（**目录层级任意**），而 `copytree` 不保证
   `manifest.json` 最后落盘 ⇒ 暂存住在 job 目录里 = 一个「有 manifest、`obs.npy` 还差几 MB」的目录
   会被认成产出；更糟的是 `data_fp` 只读 manifest 的 `{wver,stage,seed}`，**半截拷贝与真产出逐位相同**
   ⇒ 对账也拦不住。该后缀同时被 `prune_job_dirs` 豁免（它就在 `work_dir` 下，否则会挤掉 keep-2 窗口）。
2. **确定性失败不进重投**（F3）：`ENOSPC/EROFS/EACCES/EPERM/EDQUOT` ⇒ `ProtocolError` 响亮上抛。
   整轮重投缺省**不限次**（对「机器卡住」合理，会自愈），对「job 目录满/只读」却是**空转**。
3. **安装闸**（F4）：`call_bounded` 只弃线程、**不杀** ⇒ 被放弃的 copier 会拷完并在挂载点恢复时把
   （已过期的）数据 rename 进 `job_dir`。修法 = 每局一张**安装票**，主线程超界时作废它，copier 在
   **同一把锁下**复核票据后才 `os.replace` ⇒ 判据与安装原子地串在一起（没有竞态窗口）。

* **搬回的时序**（评审 F7）：**结算一局搬一局**，且 drain 在 `settled_n += 1` / 进度行 / `progress_hook.report`
  **之前** —— 搬不回去的局**不算结算**，与机器级停滞同口径并入 `stuck` 交整轮重投。
* **eval 腿只搬三样**（P0-5-1/2/3）：TS 树（同一个内容寻址的家）、当轮权重（逐字节拷贝 ⇒ 账本里的
  `wver`/key16 **不变**，两腿读数可配对）、每局 `game_dir`；**账本留在产物目录**（P0-5-4 已删，评审 F2：
  `settle_eval_summary` 的聚合读面是**文件**，且逐局行是 cell 死后续跑的唯一凭据；而它换掉的只有
  `open` 的目标 —— 收益最小、新面最多）。

### 34.4 协议零改动（这是本案最大的安全性来源）

`--out`/`--weights` 在**协议层**仍是 job 目录内相对路径（`protocol.validate_rollout_spec` 校验的就是它）；
只在**节点侧绝化**时换根（`_exec_argv`）。搬回之后 `job_dir/w{i}/rl_s*_seed*/` + `w{i}/rollout.log`
与今天**逐字一致** ⇒ `scan_shard_dirs` / `collect_reports` / `collect_shard_manifests` / `data_fp`
**全部零改动**，wire 形状与声明集一个字节不动。
`_clean_attempt`（半截产出的唯一防线）改成**两个根都扫**（R1），第二个根走关键字参数 `exec_root=`
⇒ 回退档的调用形状与今天逐字相同。

### 34.5 落地与未取证

* 实现：`common/scratch.py`（新，L0 叶子层；不落 `remote/job_fs.py` 是因为 `worker → remote` 是
  `tests/remote/test_job_fs_split.py` 钉死的禁向）· `worker/iter_rollout.py`（exec 根 + 流式搬回 +
  轮账 `产出落点=`/`搬回=N 局/失败 M 局`——⚠ **轮账里的 `搬回=` 已随 §35.4 删除**）· `remote/plan_handoff._eval_job_builder`（eval 三样）·
  `remote/job_fs.prune_job_dirs`（豁免暂存根）· `common/game_watch.DRAIN_CEILING_SEC = 30.0`。
* 单测：`tests/remote/test_rollout_scratch.py`（30 例：落点链两道闸 / env 不可写响亮失败 / 布局与清理
  只动自己那份 / 原子安装 / drain 跨设备与校验 / 致命 errno / 安装票 / 暂存不可见 / 换根档真跑 +
  回退档逐字 / drain 失败不算结算 / R1 双根 / eval 三样与账本不动 / prune 豁免）；
  四处反探针（暂存放回 job 目录 · 票据不查 · errno 不映射 · 清理不看 exec 根）**逐条转红**。
* **未取证**（如实记）：① `/tmp` 在 Kaggle 上的真实介质与 `/dev/shm` 大小 —— 由落点自检行实测；
  ② `est_shard_bytes` 的「上一轮实测 p90」**没有生产者**（轮报告里只有墙钟）⇒ 先用缺省 8MB，
  把「逐局字节之和进轮报告」留作 P1。
* **真机验收**（`plan/rollout-local-scratch.plan.md` §7，agent 不起训练）：`产出落点=…（本地盘…）`
  不得是「回退原地」（**除非**速度闸测出不够快 —— 那是正当例外）；`单局超界`=0、`整轮重投`不出现；
  `搬回=85 局/失败 0 局` 且 `job_dir/w{i}/rollout.log` 存在（直接断言，逐局画像来自单局 manifest，
  **不是**它的间接证据）；eval 那轮的单局 p50/p90 同步改善且 `eval_log.jsonl` 行数 == settled 局数。

---

## §33 长驻池「假就绪」+ 重试路径裸文件 IO：真就绪判据 / 分批冷启动 / 有界清理（2026-10-07）

> 起因（Kaggle 离线课 `x21-psh-b` it253，job `031e17e61777d09c`）：一轮 **355s**（正常 32s）。四行现场：
>
> ```
> [14:59:42] [serve-pool] 一局回退一次性 spawn（kind=rollout s2000/d902616182 timeout: rc=<仍在运行>；尾行：[features] native 启用 …
> [14:59:42] [serve-pool] 熔断：本轮停掉**补位**（fallback=23 ≥ 阈值23；served=104 spawned=94 killed=22｜timeout=23）
> [15:02:12] [run] WARN rollout 单局超界（155s 内整条链路都没返回）：s2000/d965058053 …
> [15:05:32] [run] … 单局耗时（148 局）：p50=0.81s p90=1.50s p99=1.80s max=1.87s｜≥5s 有 0 局｜重试过的局 0 个
> ```
>
> 三个读数合起来就是结论：① `p50=0.81s` 与「155s 超界」并存 ⇒ 超界不是在跑局；②「重试过的局 0 个」
> 与 44 条线程各自卡了 155s 并存 ⇒ **重试行不是没发生，是打不出来**；③ `94/94 就绪` 是**假满**
> （真含义 = 94 个进程没退出）。

### 33.1 根因：假就绪 → 假 worker 被发出去 → 回退 + 二次冷启动；重试又卡在无上界的清理里

* `serve_pool.start()` 旧形态只判 `w.dead`（`for w in ws: if w.dead: … else: ready.append(w)`）
  ⇒ 「起来了但没打 `__SERVE_READY__` 也没退」的 worker 被当成暖 worker 收进池。94 个 bun 又是
  **一次性并发 `Popen`**（冷启动风暴：exec + traverse `ts_code_cache` + wasm 实例化 + attest×3，
  且紧挨着 PPO 落盘之后 5 秒内全砸在同一块盘上）⇒ 它就在「冷启动中」这一档里被发出去。
  证据闭合：这些 worker 的冷启动 stdout 被 `_submit` 的 `w.drain()` 捞出来、经 `_write_log` 落进
  **该局**的 rollout.log ⇒ 回退行的「尾行 = `[features] native 启用`」正是
  `src/nn/conv/conv_native_adapter.ts` 打完 attest、还没到 READY 的那一刻。任务写进 stdin 没人读
  ⇒ 5s/20s 超时 ⇒ `_drop` ⇒ **第二次冷启动**。
* 那一局的**第二次尝试**卡在 `_clean_attempt`（rglob + rmtree 半截产出）里：它是**裸调**的（无上界），
  而它排在 `retry_line` **之前** ⇒ 挂住的挂载点上它既不返回也不抛：44 条线程各自吃满整条链路的
  上界（`game_ceiling_sec(5.0)` = 155s），而日志里连「重试了」都看不到。对照：同一份活在**整轮重投**
  里是被 `call_bounded` 包着的 —— **同一份活，两道口径**，主路径漏了。

### 33.2 修法（按评审 `plan/rollout-serve-pool-readiness.review-hy.md` 的两处判据）

* **判据唯一化**：`w.ready.is_set() and not w.dead` 才算真就绪，`_acquire` **只发放**这种 worker
  ⇒ 假就绪再也不可能被发出去；`start()` 返回真就绪数（读数语义随之改变）。
* **分批冷启动**（`SPAWN_BATCH_SIZE = 16`，定值）：批内并发 `Popen`、批内统一等、批间串行；
  `ready_timeout_sec` 是**整池共用**的一句（不按批重置）。16 ≈ 94//6：不追求最优批大小，
  只消灭「94 并发同时砸盘」（这个 94 并发本身就是现场成因之一）。
* **未就绪不杀**（采纳评审备选 (h)）：仍活着但没就绪的**留在池里**（`unready` 计数），读线程点亮
  `ready` 就自动可发放 —— 杀掉 = 这批冷启动白付 + 之后补位再付一次（「一次超时 → 三份进程」的第三份）；
  而「只发真就绪」已经让 `fallback` 读数诚实，不需要再靠杀来保证池的纯度。
* **`retry_line` 前置 + 清理有上界**（`game_watch.CLEAN_CEILING_SEC = 5.0`；正常清理亚秒级）。
* **清理超界 ⇒ 不就地重跑**（评审 P0-1，本次最关键的一处判据修正）：被放弃的那条 daemon 线程还在
  rmtree，它删的正是**新一次尝试**要写的同一批路径（`--out`/shard 名都没变）⇒「目录齐、obs 截断」
  = 静默错数据（`_clean_attempt` 存在的全部理由）⇒ 归入机器级停滞（`UnreapableChildError`）交整轮重投。
* **两条链的重投语义（已核）**：hub `kind=iter` 重领与自主段 `plan_run._run_with_retries` → `run_job`
  → **同一个** `download._ensure_payload`，且清场在 `preloaded`（payload_zip）那条来源上**同样执行**
  ⇒ 两条链的「重投」都是**先整目录清场再重写**，不是同目录裸重写。残留风险（不当成已修）：清场本身
  无上界（`rmtree_best_effort`，主线程）；被放弃的删除者**晚于清场**恢复仍可能删新文件。
* **弃线自杀（P1-1，同族缺口）**：`call_bounded` 的契约里没有子进程处置 —— 被放弃的尝试现持一个随
  调用链走的 `abandoned` 标记，`_run_one_game` 在**进函数（`mkdir` 前）**与 **`Popen` 返回后**两处查：
  命中 ⇒ 就地处决刚起的进程 + 不产出。第二处覆盖评审点名的 **exec 握手窗口**（进程已在跑、父线程刚
  拿回 pid）。**没覆盖**：线程卡在 `Popen` 内部**永不返回** ⇒ 拿不到 pid、无人可杀 —— 那是 `subprocess`
  的固有形状，靠下一轮整目录清场 + 同名写入截断兜底。

### 33.3 归因修正（评审 P1-3/P1-7：别把卫生项写成病因）

* 旧叙述「44 个进程继续吃 IO / 继续写」在本轮**不成立**：那 44 条被放弃的线程卡在 rmtree 里、
  **手里没有子进程**；池里超时的 worker 已被 `_drop` 杀掉（`kill_process_tree` 连进程组）。
  15:02:13 → 15:05:31 那 200s 更可能是**挂载点还坏着**（重投后每局的 `mkdir`/`open`/`Popen` 仍在无界
  那一侧 ⇒ 又一次超界）。⇒ 弃线自杀是**卫生项**，不是本次事故的因。
* `spawned 恒 94` 有两个同样成立、且都与阈值无关的解释（① 假就绪槽位总能满足 `_acquire`；
  ② 熔断自己关掉了补位）⇒ **本次失效与熔断阈值无关**，不动阈值、只加诊断。

### 33.4 读数变化与验收（别把预期读成回归）

* 池行现在是 `长驻 worker 池：N/M 真就绪（另 K 个仍在冷启动，就绪即入池）…`；`summary()` 与轮报
  `serve_pool` 计数带 `unready=`；熔断行带真就绪占比。**慢节点上 `N < M`、`fallback` 上升是预期**
  （不再拿假就绪顶数），不是回归。
* 下一次云机轮看五条：① 真就绪行；② `unready=` 有值；③「单局超界（155s）」= 0；
  ④ **逐局重试行**能出现；⑤ 轮级墙钟 / `spawned` 不回归。
* ⚠ 轮末 `重试过的局 N 个` **不是** P0-2 的判据：它只统计**已结算**局的返回值（`iter_rollout.py` 的
  `sum(1 for a in game_attempts if a > 1)`），整轮重投会把没结算的局重置成 attempt 1 ⇒ 同一现场那条
  读数**不会**变非零。真正的判据是**逐局重试行**（诊断真值）与单局墙钟不再被无界 rmtree 吃满。

### 33.5 落点

* 代码：`worker/serve_pool.py`（判据 + 分批 + `unready`）· `worker/iter_rollout.py`（`retry_line` 前置 +
  有界清理 + 超界上抛 + 弃线自杀 + 池行）· `common/game_watch.py`（`CLEAN_CEILING_SEC` +
  `clean_ceiling_line`）。
* 单测：`tests/worker/test_remote_serve_pool.py`（真就绪两面 / 分批时序 / 补位不杀 / 零就绪不退池）；
  `tests/remote/test_remote_iter.py`（清理超界=机器级 + 弃线自清 ×2）。
* 计划：`plan/rollout-serve-pool-readiness.plan.md`（v2）；决策：`DECISIONS.md §2026-10-07-goalnn-serve-pool-readiness`。

---

## §32 云机离线轮**三次**卡死：一局「不可取消的阻塞」把整轮当人质（2026-10-06）

> 起因（用户真机日志，Kaggle 离线轮 `x21-psh-a` / `node-9b695f3a`，22:36–22:43）：§24 那套护栏
> （有界回收 + 整轮重投 + 停滞点名）**都在**，但整轮还是十几分钟一局都不结算：
>
> ```
> [22:36:11] [serve-pool] 熔断：本轮停掉**补位**（fallback=23 ≥ 阈值23；served=212 spawned=94 killed=22｜timeout=23）
> [22:36:20] WARN rollout 单局子进程杀不掉：s2001/d343296285 —— SIGKILL 之后 5s 内回收不了（pid=1343193，很可能卡在不可中断的 IO 里）
> [22:38:20] WARN rollout 整轮停滞：120s 里一局都没结算（还有 55 局在飞：s2002/d91898199、s2002/d784333296、s2003/d709048516…）
> [22:40:20] …240s 里一局都没结算（还有 55 局在飞）…  [22:42:20] …360s 里一局都没结算（还有 55 局在飞）
> ```
>
> 三个读数合起来就是结论：① **没有**「整轮重投」行 ⇒ `stuck` 一直是空的；② 「还有 55 局在飞」
> 的**数字十几分钟不变**（且点的是同几个局）⇒ 那 55 条线程谁也不返回；③ 单局看门狗（5s 硬顶）
> 此刻根本没被走到 —— 卡住的那一步在它**之前**。

### 32.1 根因：轮内重投的触发条件是**异常**，而阻塞可以不抛

`run_iter_rollout` 的轮内重投只有一个入口：某个 future **抛了** `UnreapableChildError`
（`stuck.append(i)` 只在那个 `except` 分支里）。而「一局」的路径上有一批**无法从 Python 里
取消**的阻塞点，它们卡住时既不返回也不抛：

| 不可取消的阻塞点 | 位置 |
|---|---|
| 挂住的挂载点上的 `mkdir` / `open` / `write` / `unlink` | `_run_one_game` 起手、`serve_pool._write_log`、`_clean_attempt`（`rglob`+`rmtree`） |
| **`subprocess.Popen` 等子进程 exec 成功的那一手 `os.read`** | `_run_one_game` / `serve_pool._spawn`（C 实现的 `fork_exec` 要等 errpipe 关闭；子进程卡在 D 状态的 `execve` 里，父进程就跟着无限等） |
| 向池 worker 的 stdin 写任务行（管道满） | `serve_pool._submit` |

于是：一条线程卡住 ⇒ 它的 future 永不结算 ⇒ 轮循环的 `wait()` 永远收不齐 ⇒ **永远出不了
`while inflight`** ⇒ 重投那套护栏一次也触发不了；而「整轮停滞」那行只是**说了一声**，它没有任何
处置权（它拿不到 future 的结局，唯一能做的就是再报一次）。这就是「熔断行之后 900s+ 一行不动」
的**第三次**同族事故（前两次：§24 的无上限 `wait()`、§25 的同类；本条的残余恰好是 §24.5 ⑤
预言的「卡点在写盘/挂载点 IO 那一侧」）。

⚠ 与 §24 的分工：§24 修的是「**子进程**收不了尸」（`reap_bounded` 有界，已经修好；本场它按预期
响了那一声）；本条修的是「**调用线程自己**根本没走到有界回收那一步」。

### 32.2 落地：一局有了自己的墙钟上界（`call_bounded` + `game_ceiling_sec`）

| 位置 | 改动 | 用例 |
|---|---|---|
| **新增 `common.platform_utils.call_bounded(fn, timeout)`** | 在一条 **daemon** 线程里跑 `fn`，本线程只在预算内等：预算内返回 `(True, 值)`；超界返回 `(False, None)` 且**绝不 join**（那条线程不拖任何东西）；`fn` 抛的异常在**调用方线程**里原样重抛（调用点的 `except` 语义不变） | `test_platform_utils_proc::test_call_bounded_returns_the_value_and_reraises_in_the_caller`、`::test_call_bounded_gives_up_instead_of_waiting_forever`、`::test_call_bounded_does_not_join_the_abandoned_thread` |
| **新增 `common.game_watch` 常量/函数** | `GAME_IO_SLACK_SEC=20` + `game_ceiling_sec(base, explicit)` = `GAME_MAX_ATTEMPTS × (2 × 最宽尝试硬顶 + KILL_REAP_SEC) + 余量`（**「2 ×」= 池回退那份**：先试长驻池吃满硬顶、再一次性 spawn 吃满一次，漏掉它会把正常回退误判成机器卡住）+ `ceiling_line()` | `test_game_watch::test_game_ceiling_covers_every_attempt_plus_the_pool_fallback`、`::test_ceiling_line_names_the_game_and_the_bound` |
| `worker/iter_rollout` | 轮循环提交的不再是 `_run_one_game_with_retries`，而是 **`_run_one_game_bounded`**（超界 ⇒ `UnreapableChildError` + `ceiling_line`）；`_clean_attempt` 也走 `call_bounded`（删不动就响亮一行照常重投）；轮账/重投文案改「没产出（收不了尸/超界）」 | `test_remote_iter::test_a_game_stuck_in_uncancellable_io_cannot_hold_the_round_hostage`（替身：第一次跑就永不返回 ⇒ 整轮 30s 内跑成、有超界行、有整轮重投行、不走单局重跑） |
| `remote/offline_eval` | 同一条口径（`ex.map` 是同一个死结）：每局包一层 `call_bounded`，超界同样落 `UnreapableChildError` ⇒ 轮内重投只补没评的局 | `test_offline_eval_cloud::test_eval_game_stuck_in_uncancellable_io_is_resubmitted_in_round` |
| `worker/iter_rollout`（**轮末扫盘**，同日收尾） | `_scan_bounded`：`verify_shards` / `collect_reports` / `collect_shard_manifests` 各套一层 `call_bounded`（`game_watch.SCAN_CEILING_SEC=60` + `scan_ceiling_line`）；超界 ⇒ `UnreapableChildError`（本轮产物结不了算 ⇒ 还租约 + 立即重领），**但 `verify_shards` 自己的 `ProtocolError` 照旧原样上抛**（确定性拒收不许被上界改读成「机器卡住」） | `test_remote_iter::test_a_round_end_scan_that_never_returns_stalls_the_round_loudly`（详见 §32.5） |

口径：**超界 = 机器级停滞**（不是「这一局慢」）：不就地重跑（同一个 `w{i}/` / `eval-<it>-s…/`
上可能还有活写者，见 `_clean_attempt` 存在的理由），而是清掉半截产出后与本轮其它没产出的局
一起重投；不报失败、不退租约、云机不停（用户 2026-09-25 口径）。

被放弃的那条线程**不回收**（还在跑）：假设机器恢复后它自己跑完了 —— 它写的是同
`(stage,seed,wver)` 的**确定性**产物（与重投那一份逐字节同内容，本仓多处已依赖这个性质），
所以这条与 §24「收不了尸的局整轮重投」是同一档已接受的代价；代价上限由「上界 + 只补没产出的局」
封住（不是每轮把所有局重跑）。池侧一个已知后果：若被放弃的那一局正握着一个暖 worker，那个 worker
的 `busy` 会被永久占着（池退化成「余下局走一次性 spawn」）——只慢不错，且 §23 的熔断本来就会把
“回退越多越慢”这条回路刹住。

上界只负责「不许无限等」，
**不**负责「掐慢局」（那是 `SLOW_GAME_WARN_SEC` / 硬顶）：所以它是保守的大数（默认毫秒级的局
要跑满 ~155s 才够线），且**只在机器卡住时**才会到。

### 32.3 否决项

* **把轮循环的 `wait()` 改成「等不到就放弃这一局」**：放弃一个 future 不等于停掉它的线程；
  而 `ThreadPoolExecutor.__exit__` / `_python_exit` 会 **join** 这些（非 daemon）线程 ⇒ 只是把
  「卡在游戏线程」换成「卡在解释器退出」。真活挪进可放弃的 daemon 线程才能真的走开。
* **靠把 60s 就绪上限 / 5s 硬顶调大**：卡住的那一步在那些闸**之后**，调大只会让机器更久地
  停在卡死态（§23.3 已否过一次同形）。
* **超界后原地重跑同一局**：两个写者写同一份 shard / `_eval_report.json` ⇒ 静默错数据。
* **把超界当「这一轮的确定性失败」扔出去**：那是把机器的病记在内容头上（`report_job_failure`
  ⇒ hub 落终局 ⇒ 停腿 ⇒ 反过来把云机停掉），与 §24/§25 的口径直接冲突。
* **超界后重启进程（`HOT_RELOAD_EXIT`）**：确实能连线程一起清掉，但会丢本进程的 PPO 状态与
  整轮已产出的 shard 计数，代价远大于重投那几局；机器的病现场（本场 900s 量级）不值得为它
  重启进程。若将出现「**超界后连重投也一直不降**」（机器长时间不恢复）再考虑这条。

### 32.4 下次真机该看的读数

① `WARN rollout 单局超界（155s 内整条链路都没返回）：sX/dY —— 大概率卡在不可中断的 IO…`
（有它 ⇒ 卡点在文件 IO / exec 握手那一侧，且已按纪律收场）；② 同场应当**紧跟**一条
`WARN rollout 整轮重投第 N 次：…（机器级停滞：收不了尸/单局超界，已结算 X/Y 局）`（**§24.5 ④
那种「停滞几十秒却一条重投也没有」的形态不允许再出现**）；③ `WARN rollout 半截产出清不掉：…`
（挂载点 IO 还没好；照常重投，**不是失败**）；④ 轮末 `整轮重投=N 次（机器级停滞：收不了尸/超界）`
——正常轮恒空；⑤ `WARN rollout 轮末扫盘超界（60s 内没返回）：verify_shards|collect_reports|
collect_shard_manifests`（main 线程自己卡住那一档，见 §32.5；它后面紧跟的是 job 级
「机器级停滞 → release 租约 → 立即重领」，不是 `report_job_failure`）；⑥ 若出现「整轮停滞」
且**连一条超界行都没有** ⇒ 卡点在还没上界的路径上（当前已知未覆盖：`_ensure_ts_code` 解包 /
`unpack_payload` 那些**轮首**的盘 IO）——按同一条纪律给它加上界，而不是等下一次十几分钟。

### 32.5 轮末扫盘（main 线程自己）也有上界（同日收尾）

§32.4 ⑤ 当初预言的下一个位置被当场补上：`verify_shards` / `collect_reports` /
`collect_shard_manifests` 都在**主线程**上做全量文件 IO（rglob 扫 shard、逐局读
`manifest.json`/`_rl_report.json`，`data_fp` 还要哈希每个 shard 的内容）——挂住的挂载点上它们
**一样不返回也不抛**，而那里**连「整轮停滞」都没有**（那行只在轮循环里打）⇒ 整轮对日志完全
静默，比游戏线程那一档更难查（连「还有几局在飞」都没有）。

* **`common/game_watch.SCAN_CEILING_SEC = 60.0`**（单列的第三个数）：扫盘没有子进程/重试/写盘
  ⇒ 不能拿 `game_ceiling_sec`（那个含尝试次数与回收预算，会大到让挂死的扫盘也过关）；正常一轮
  的扫盘是亚秒级（几百个小 JSON + 一遍内容哈希）⇒ 60s 是「机器挂了」而不是「盘慢」。
* **`worker/iter_rollout._scan_bounded(what, fn, log, where)`**：超界 ⇒ `ceiling_line` 的同族行为
  `scan_ceiling_line` + **`UnreapableChildError`**（本轮产物结不了算 ⇒ 交回 worker 还租约 + 立即
  重领重投，不报失败、云机不停）。
* **异常分类不许被上界改掉**：`verify_shards` 的 `ProtocolError`（实产集 ≠ 声明集）由
  `call_bounded` 原样重抛 —— 确定性拒收**不能**因为套了一层上界就被读成「机器卡住」（那是把
  内容的错记在机器头上，正好与 §24/§25 的分岔逻辑相反）。
* 用例：`test_remote_iter::test_a_round_end_scan_that_never_returns_stalls_the_round_loudly`
  （替身永不返回 ⇒ 30s 内上交、有「轮末扫盘超界 verify_shards」行、上抛的是机器级那一档；
  A/B 工作树上旧形态被 60s 外墙钟 kill = 真红）、`test_game_watch::test_scan_ceiling_line_names_what_and_the_bound`。

---

## §31 sampler 内存盘点 + 核数口径/空闲回收/超时定时器（2026-10-04）

> 触发：用户「检查 sampler 的内存占用，找出优化空间」；落地指令四连：「`--workers` 缺省改为物理核」→
> 「上报 cpus 也改为物理核」→「做空闲回收（floor + 长阈值）」→「修 clearTimeout」。
> 决策 → DECISIONS §2026-10-04-goalnn-sampler-workers-physical-cores ·
> §2026-10-04-goalnn-sampler-idle-reap-and-task-timeout-fix。

**live 盘点**（本机 self 节点，uptime 26.5h / 13.6 万局，2026-10-04）：

| 组件 | RSS | 说明 |
|---|---|---|
| sampler-agent 主进程 | **~54MB**（稳定） | 内部状态全部有界：resultCache 32 项 ≈ 38KB–1.5MB（cap 32 项 / 2048MB，实测远未触顶）；权重桶只存文件路径（不打字节）；inflight / failedTasks 随任务增删 |
| 长驻池 worker ×4 | **~304MB**（74–77MB/个，观测区间 74–100） | `serve-any.ts --serve`：bun 运行时 + 全图 TS transpile + JIT + **native 卷积库**（bun:ffi + prebuilt；wasm 仅作首用 attestation 参考与 native 失效回退）/权重装载 —— **单进程地板**，瘦身空间 <10% |
| **合计** | **≈358MB** | 池规模 = 在飞并发（当前 self concurrency=4） |

**上限**：池最大涨到 `--workers`（旧缺省 = `effectiveCores()` 逻辑核，本机 8c/16t ⇒ 16，且只涨不回缩）
⇒ 最坏常驻 **~1.2GB**。同日两道指令收口：① `--workers` 缺省与 `/v1/ping` 上报的 `cpus`
**统一为 `physicalCores()`**（单一 `CPUS`，派工回落与实际接单能力同口径；本机封顶 ~600MB）；
② **空闲回收**——`--pool-idle-ms`（缺省 30min，`0` 关）× `--pool-floor`（缺省 4，被 `workers` 夹取）
把长闲时超出 floor 的 worker 收回（纯计划 `reapPlan`，只收空闲、绝不碰在飞；60s 节拍）。
floor 保底让常见波次（并发 4–6）零冷启，只有**多余**容量被收；要更大并发仍可显式 `--workers N`。

**预期下界**：`≈54MB + 并发数 × ~75MB`（持续负载下本机即当前值——单 worker 无进一步压缩空间）；
空闲/低谷时经空闲回收收敛到 `≈54MB + min(poolFloor, workers) × ~75MB`（本机 floor=4）。

**超时定时器修复（同日）**：`runViaPersistWorker` 的 600s 定时器旧实现任务完成后**不 clearTimeout**
——旧定时器撞上新任务时按「此刻有没有 `pending`」判超时 ⇒ 健康 worker 被误杀（live 指纹：每 ~10 分钟一批
`persist worker closed ... SIGTERM (was busy=true)` + 秒速重生，在飞局弃去走冷启动兜底、并误触
「连败 3 次 → 停补位」）。修法 = `persist-pool.armTaskTimeout`（可撤销句柄）+ 三态结算后 `cancel()`；
回归钉子 `tests/agent/persist-pool.test.ts`。

## §30 并发口径小机器校准：CPU ≤ 4 核全给（2026-10-04，用户口径）

**用户口径**（逐字）：「rollout worker 现在为 max(cores−2, cores×0.8)，我希望改成如果 cpu
少于等于 4 核，则使用全部 cores」。

**改动**：`common.platform_utils.cpu_worker_slots`（rollout 与 eval 的**唯一口径**）新增
`CPU_ALL_SLOTS_CORES = 4`：`n ≤ 4 ⇒ n`（全给）；否则照旧 `max(n − CPU_RESERVE, floor(n×0.8))`。
效果：Colab TPU（cgroup 配额 4）⇒ **4**（不再是 3）；3/2/1 核 ⇒ 各自全给；5 核 ⇒ 4；
8 ⇒ 6、16 ⇒ 14、24 ⇒ 22、96 ⇒ 94 不变。理由：核数本来就少，再让 1 个就是 25% 的产能；
大机器上真正生效的 20% 那支不受影响。

**同步**：`plan_run` 日志行 / `run_loop` 两个 argparse help（原文还停在预留 4 的旧公式，
一并修正）· `iter_rollout` 夹取注释 · `offline_boot` / `plan_handoff` 注释 ·
`rollout.cloudflared.ipynb`（内联回退 + 注释）· `battle.offline.ipynb`（配置表两行 + CFG 注释）。

**回归**：`tests/common/test_platform_utils_cores.py::test_cpu_worker_slots_gives_all_cores_on_small_machines`
（1/2/3/4 ⇒ 全给；5 ⇒ 4；8 ⇒ 6；96 ⇒ 94）· `tests/remote/test_offline_eval_cloud.py`
口径表 `(4, 3)` → `(4, 4)`，另加 `(5, 4)`。

**门槛**：nn python gate 3612 pass/7 skip（ruff+mypy 干净）。

## §29 一个 node id 只准有一个 agent 在听：`SO_REUSEPORT` 把 EADDRINUSE 护栏关掉了（2026-09-29）

> 落地 = `plan/sampler-single-instance.plan.md`；决策 = DECISIONS §2026-09-29-goalnn-single-instance-lock。
> 触发：h3-geo / x20-geo it1 云端 `grad` 5 连炸（`ValueError: metrics 形状应为 [N+1,54]，收到 (74,45)`）
> ⇒ `aborted ppo 连续失败 5 次`。

### 29.1 现场：一台节点、一轮、两个代码版本

`tmp/h3-geo/it1/dist/a98/` 同一轮（09:57）里两种版本并存：

| shard（同 job、同轮） | metrics.npy | metrics_version | `node` 字段 |
|---|---|---|---|
| `rl_s2001_seed248545960` | **(74, 45)** | `8` | `bun-26105` |
| `rl_s2000_seed167983141` | (136, 54) | `9` | `bun-12841` |

`bun-26105` 的 `/v1/status` 实测 `uptimeSec≈50600`（起于前一天 20:06）、`codeHash=c3cc5d88…`
= **v9 之前**那棵树的哈希；同轮另外四台（self/mac/a95/a97）全部产 54 列。用户在 a98 上重启，
旧进程消失、现象停止。**根因 = a98 上两个 agent 同时在听 8443**，一轮 192 局的请求被内核按 4 元组
哈希分到两个代码版本上（旧版本 shard 进 payload ⇒ 云 worker 的 `code.zip` 是 v9 ⇒ 第 1 秒就炸，
内容决定性 ⇒ 连炸 5 轮 ⇒ 整门课 aborted）。

### 29.2 机制：为什么 Linux 允许，为什么护栏失效

**①「不允许多进程监听同一端口」只是默认值，不是禁令。** Linux ≥3.9 的 `SO_REUSEPORT`：
**所有** socket 都设该选项、且**同一 euid** 时，多进程可绑同一 `addr:port`，新连接由内核按 4 元组
哈希分发（nginx / haproxy 多 worker 就靠它）。Termux/proot **没有豁免**——它跑的就是同一个 Linux
内核：proot 只伪造 `getuid()` 的视图，内核看到的真实 UID 仍是 Termux app UID（同 euid 约束天然
满足）；8443 是非特权端口，Android 的 SELinux / `ip_unprivileged_port_start` 只管 <1024。

**② 本仓库的 agent 正是开着它**（`sampler-agent.ts::serveWithRetry`）：

```ts
...(process.platform === 'linux' ? { reusePort: true } : {})   // 重启链：TIME_WAIT 期间即时重绑
```

动机（写在函数头注释里）：`/v1/restart` 后新实例撞 `EADDRINUSE` 有两种来源——① 旧实例尚在退出；
② 旧实例退出后 socket 留在 `TIME_WAIT`（最长 ~60s，`lsof` 看不到任何进程）。处置 = 开
`SO_REUSEPORT` 即时重绑 + `240 × 500ms` 重试预算兜底（`restart-guard.ts` 管的是另一个面：重启风暴）。

**③ 于是 EADDRINUSE 这条「第二实例会被拒」的护栏在 Linux 上被静默拆掉了。** `Bun.serve` 不报错
⇒ 重试循环不进 ⇒ 两个 agent 长期并存、连接按 4 元组哈希乱归。三平台对照（代码为什么只在 linux 开）：

| 平台 | 同端口多监听 | 语义 | 本仓库 |
|---|---|---|---|
| Linux（Android 内核 / proot / Termux） | `SO_REUSEPORT` 允许 | 新连接按 4 元组哈希分发（真多 worker） | **开** ⇒ 双实例静默共存 |
| macOS / BSD | 也有 `SO_REUSEPORT`，但 BSD 系是「后绑者接管」语义（按连接哈希分发要 FreeBSD 12+ 的 `SO_REUSEPORT_LB`） | 不是我们要的「短窗口热接管」 | 不开 ⇒ 靠 EADDRINUSE + 重试 |
| Windows | `SO_REUSEADDR` 语义更松（**能抢占已有绑定**），安全做法是 `SO_EXCLUSIVEADDRUSE` | 容易「端口被偷」 | 不开 |

⇒ **正解不是删 `reusePort`**（删了 TIME_WAIT 那条腿会退化成 120s 重试 / 崩），而是把互斥搬到
**应用层**：起听前先证明「这个端口 / 这个 node id 没有人正在服务」。

**④ 为什么「一个 node id 两个代码版本」是致命的**：`codeHash` 门的前提是**一个 node = 一个版本**。
双实例下这个前提不成立：`/v1/ping` 落哪个进程看 4 元组哈希 ⇒ 门看到的是**抽签结果**（09:57 抽到
新进程 ⇒ 判 online；10:10 的 curl 抽到旧进程 ⇒ 看到 stale）；`/v1/restart` 同样抽签 ⇒ **升级可能
重启错那个实例**，旧的照旧服务。另：交接链本身是「先 `stop(true)` 再 spawn」的（无并存窗口），但
**任何非交接启动**（手工敲命令、Termux/proot 会话重启脚本、supervisor 重新拉起、控制台 stop 漏杀）
都不走那条腿，而 `reusePort` 让它们**全部成功**。

### 29.3 新契约：起听前的互斥判定（`tools/agent/single-instance.ts` + `sampler-agent`）

判定表（纯函数 `decideSingleInstance`，按序第一命中；判据优先级 = **HTTP 探活 > pid 锁文件**——
锁只在交接路径写、pid 会被系统复用，而「真的有人在服务」的自我证明最可靠）：

| # | 条件 | 动作 |
|---|---|---|
| 1 | `--takeover` | `serve`（显式接管，随后覆盖锁） |
| 2 | 探活命中且 pid ≠ self | `handoff` 且父子核对通过 ⇒ `serve-handoff`；否则 **`refuse`** |
| 3 | 探活落空但锁在活进程手上（非 self） | 同上二分（保守；正常交接不会走到这里——父进程先删锁） |
| 4 | 锁陈旧（owner 已死 / 是自己上一代） | `serve-took-over-stale`（自愈，不要求人工清盘） |
| 5 | 其余 | `serve`（fresh） |

* **锁**：`<WORK_DIR>/agent.lock`（`tmp/dist-agent/agent.lock`），内容 `{pid, bootId, startedAt,
  codeHash8}`。`fs` 的 **`'wx'` 独占创建是唯一互斥原语** ⇒ 同时冷启动只有一个赢家（输家 `exit 2`）。
  锁在**预热之前**就抢（预热在弱机上可达 ~80s，先预热再抢锁 = 两个冷启动实例双双通过判定）；
  起听成功后再刷新一次（把「已在服务」写实）。
* **交接标记**：父进程 spawn child 时注入 `SAMPLER_HANDOFF=1`（+ `SAMPLER_HANDOFF_BOOTID=<父的 bootId>`）；
  child 只准接管**自己的父进程**（对不上就拒起——防误传到别的 agent 上把一台真在服务的机器顶掉）。
  父在 `stop(true)` 之后、spawn 之前删锁；spawn 失败则把锁写回（父仍在服务）。
* **探活**：起听**之前** `fetch('http://127.0.0.1:<port>/v1/status')`（带 `AUTH_KEY`，1s 超时，任何失败 =
  探不到）。**不能靠 bind 探测**——`reusePort` 下 bind 必成功。
* **拒起**：`console.error` 一行（含既有实例的 `pid`/`codeHash`/`uptime` 与「怎么停它」）+ `exit(2)`；
  **不许** fallback 到「换个端口」或「不带 reusePort 再试」。
* **观测**：`/v1/status` 与 `/v1/ping` 新增 `pid` / `bootId`（进程启动随机 8 hex）/ `instanceGuard`
  （`fresh` / `handoff` / `took-over-stale`）——**加法**，旧字段逐字不变；起听日志追加
  `guard=<verdict> pid=<pid> bootId=<bootId>`。训练侧暂不看这些字段（先给人看，见 plan §8-Q2）。

### 29.4 真机排查配方（无需 root，Termux/proot 可用）

```bash
# 8443 = 0x20FB；同一 addr:port 出现**两行** st=0A ⇒ 两个监听 socket
awk '$4=="0A" && $2 ~ /:20FB$/' /proc/net/tcp /proc/net/tcp6
ps -ef | grep sampler-agent          # 期望只剩一个
curl -s -H "Authorization: Bearer $(cat tools/agent/agent.auth)" \
     http://127.0.0.1:8443/v1/status  # 看 pid / bootId / instanceGuard / codeHash
```

对账手法：`/proc/<pid>/fd` 与 `/proc/net/tcp` 的 inode 列对得上，就知道哪个 pid 持有监听 socket。
正常重启交接全程**不应出现两行** `st=0A`（本机 dev 复验：交接窗口内 0 行 → 换版后 1 行）。

### 29.5 落地代价与证据

* `tools/agent/sampler-agent.ts` **在 codehash 集内** ⇒ 本次改动触发**升级波**（全节点 stale）；
  新模块 `tools/agent/single-instance.ts` 已登记进 `tools/agent/codehash-files.txt`（改它必须触发升级波）。
  **落地后每台节点需各重启一次**（预期内）。
* 本机 dev 复验（2026-09-29，空 workdir + 备用端口，`--no-persist --no-prewarm --no-node`）：
  ① 第二个实例 `exit=2` + 日志点名 `pid/codeHash/bootId/uptime` 与 `kill <pid>` 指路；
  ② `/v1/restart` 交接：父 2305811 → child 2305851，`/proc/net/tcp` 交接窗口 0 行 → 换版后 1 行（**从未出现 2 行**）；
  ③ 陈旧锁（`pid=999999` 已死）⇒ `guard=took-over-stale` 正常起服；④ SIGTERM 后锁文件消失。

---
## §28 Python 侧长驻池也同质：单入口 + 每任务 mode token（本机腿 / 节点腿 / 云机离线 eval，2026-09-28）

> 接 §27.10（agent 侧池同质化）· §26（本机腿入池）· §20/§21/§22（池的收益与纪律）。

TS 侧池改成同质入口（`tools/sim/serve-any.ts` + 每行 mode token，§27.10）后，Python 侧那份池
（`worker/serve_pool.py`，服务三条腿：节点 `iter_rollout`、本机 `trainer/queue_local`、云机离线 eval）
立刻显出旧形状的残留：**池的身份就是导出器**——建池时烧死一个脚本（`bun <exporter>.ts --serve`），
每条任务还要 `owns(argv[0])` 对一次脚本。

### 28.1 改了什么

* **入口固定**：`ServePool` 一律起 `tools/sim/serve-any.ts --serve`（`SERVE_ANY_SCRIPT`，与 TS 侧
  `PERSIST_SERVE_ENTRY` 同值）；送进 stdin 的行改成 `[mode token, ...该导出器的 argv]`，
  token 由 `common/manifest.serve_mode_for(argv[0])` 推出（= `PERSIST_MODE_BY_ENTRY` 的 Python 镜像）。
  `owns()` 退化成「池认不认得这个导出器 + 在不在准入门槛内」（`mode_for`），仍是**每条任务**
  再过一遍的门（池不认识 ⇒ `not-ours` ⇒ 调用方一次性路径）。
* **门槛与形状解耦**：`make_pool(bun, ts_dir, workers, log, *, for_script=…)` —— `for_script` 不是
  「池是哪种 worker」，而是「**本轮要池化的是哪条腿**」。`SERVE_CAPABLE_SCRIPTS` 保留为**策略**
  （用户点名：本机 goal/intent 轮继续逐局 spawn；要放开只需往名单加一行，池不需任何改动）。
* `trainer/queue_local.make_local_pool` / `worker/iter_rollout._make_pool` / `remote/offline_eval`
  三个建池点跟着改；iter 的「整轮只能一个脚本」保留（准入是**按轮**判的，不是池的能力限制）。

### 28.2 判例（都在现成文件里，不新建目录）

| 钉什么 | 在哪 |
|---|---|
| 送进 stdin 的行 = `[mode, ...argv[1:]]`（**逐字**核对 JSON；脚本路径不得进去） | `tests/worker/test_remote_serve_pool.py::test_pool_sends_the_mode_token`（新桩 `_STUB_ECHO` 把收到的行落盘） |
| 池入口恒为 `SERVE_ANY_SCRIPT`（两条腿拿到的池同一形状） | 同文件 `test_make_pool_is_the_shared_gate_for_both_legs` |
| 门槛仍是策略：`goal/intent` 不建池、开关 `NN_SERVE_POOL=0` 不建池 | 同文件 `test_make_pool_gates_on_env_allowlist_and_single_script`、`test_local_rollout_pool.py` 的探针用例 |
| 脚本 → token 表 = 四个真导出器、路径容错（`./` / `\\` / 绝对路径） | `test_serve_mode_table_mirrors_the_ts_dispatcher` |
| **跨语言同源**：TS 的 `PERSIST_MODE_BY_ENTRY` 逐条对得上 `nn-training/common/manifest.py` 的常量+token | `tests/serve-any.test.ts`（读 Python 源对拍，同 `eval-course-ckpt.test.ts` 的先例） |

桩的接法也变了：池入口不再能由「池自己那个脚本」充当，所以 `_write_stub` 之外新增
`_install_entry(ts_root, …)` —— 把同一个 python 桩再写一份到**生产入口路径**
`<ts_root>/tools/sim/serve-any.ts`（python 不关心扩展名），于是走生产 `make_pool` 的端到端用例
（`run_iter_rollout` 那一族）不需要任何注入也能起来；直接建 `ServePool` 的用例则用
`entry=` 注入，并有一个 autouse 夹具把 `stub_*` 放行过「准入 + mode 解析」两道（真脚本名仍走真表）。

### 28.3 本轮 nn 门禁的读数

`pytest tests/ e2e/` **3328 passed / 1 skipped**（含上述改动）；`ruff check .` 全绿。
mypy 那条**与本次无关的既有**红：`tests/biz/test_reward_golden.py:1141`（数值塔把 `bool` 并进
`dict[str, float]`，摊参时 `cleared: bool` 报 arg-type）已修（`hide: dict[str, Any]`，同文件既有袋式惯例），
但按用户裁定**留在工作树**：它和 h5 奖励臂的 191 行在制同处一个 hunk，由那条线自己落地。

参见 DECISIONS §2026-09-28-goalnn-local-serve-pool-homogeneous。

### 28.4 a95 生产形态实测（跑 01daa814 的设备 checkout，2026-09-28）

设备这次不是推文件：GitHub 从手机网络不可达（`git pull` = `Connection timed out after 300103 ms`），
改用宿主 `git bundle create … 60c4abcd..goal-nn`（2.2MB）→ `adb push` → 容器内 `git fetch <bundle>`
+ `merge --ff-only`（SHA 不变，落点 = origin/goal-nn）。读数因此是**已提交的生产代码**。

启动命令与生产 harness 同形（`--workers 8 --port 8443`），两轮：

| 段 | 读数 |
|---|---|
| 启动（8 worker） | `prewarm 8/8 ready` **+77 / +83s** → `listening` **+81 / +86s** → ping 可连 +0.2s（预热自身 58–60s） |
| 池构成 | `serve-any.ts --serve` **×8**、导出器入口 **×0**（腿在进程表上不存在） |
| 首批 8 路 rollout（真并发） | WALL 8.26s / 9.95s ⇒ **1.03 / 1.24 s/局**；每局 body 26–51KB（gzip 头 `1f8b`） |
| 紧接着 4 路 eval（**无任何权重 POST**） | WALL 6.47s ⇒ **1.62 s/局**；body 0.99–1.06KB |
| 第二批 8 路 rollout | WALL 10.33s ⇒ 1.29 s/局 |
| 单局（热池、在一发坏任务之后） | **0.90s** |
| ping | 6–9ms（空载 / 批后 / 批中均无 8s 超时） |
| 坏任务对照（缺 `--lives-override`） | t=4.04s、**size=0**、日志恰好 1 条 `task failed`；池仍 8/8、streak 0、stopped false |
| 池事件（spawned / top-up / 停补位 / closed） | **0 条** |

对照（同机、上一轮同脚本的旧形态）：首批冷池 **31.6s/局**；eval 腿错配 **3.1s/局**且必须先 POST 换腿。

**方法与两个坑（写给下一个上机的人）**：① 同步路径**失败也回 HTTP 200** ⇒ 正信号只能是 body：
成功 = gzip/BCV2 头 + KB 级体积，失败 = `size=0`（本轮用一条故意坏任务证伪了这个信号，
对照恰好留下 1 条 `task failed`）。② 上一轮探针用的 `find _result.pack` 计数**不可用**——
`gameDir` 在 `finally` 里 `rmSync`（`sampler-agent.ts:1285`），pack 从不落盘。
③ 探针脚本的 CMD 文本本身就在会话 argv 里，任何 `sampler-agent` 之类的字面量都会让
`pkill -f` 命中自己（本轮复现过一次：会话被 SIGTERM）；日志路径也得用变量拼。

启动代价记账：8 worker 逐个预热 ⇒ a95 上 **~80s 端口不可连**（旧形态 26s 上线，但那段本来也要付：
上线即失联 50s + 首批全冷，§27.5–27.7）。快机上 fork 是 ms 级，这部分基本只剩 worker 启动成本。

### 28.5 a98（第二台 Termux 节点）同代码对拍：它在生产并发下与 a95 同级（+9%）（2026-09-28）

设备 a98 = adb `4P7TY5SWOJ6HK7S8`（MT6789，Android 14，8 核 / 5.9GB，proot；与 a95 同布局）。
它**已经自己拉到 `01daa814`**（`goal-nn`、工作区 clean、`tools/sim/serve-any.ts` 在位），agent 是人工起的
（`bun tools/agent/sampler-agent.ts --port 8443 --workers 7`，stdout 在 `/dev/pts/0`、**没有日志文件**）。

同一份工作负载（stage 7 / 同 seed / 同权重 `f3c5ec0f`（已同时放进两个节点的 dist 缓存）/ 7 worker / bun）：

| 项 | a95（6444d390） | a98（4P7…） | 比值 |
|---|---|---|---|
| 启动：`prewarm 7/7` | 51.8–55.3s（≈7.5s/worker） | **15.4–17.6s**（≈2.2s/worker） | a98 **快 3×** |
| 启动：到 `listening` | 63.7s | 19.3s | 3.3× |
| 逐局（并发 1，8 rollout + 4 eval seed） | 合计 35.0s | 合计 47.8s | a98 慢 **1.37×** |
| 6 路 rollout（同 6 seed，设备回环） | 9.3–11.7s ⇒ 1.55–1.95 s/局 | 11.7–13.2s ⇒ 1.94–2.19 s/局 | a98 慢 ~1.2× |
| **生产路径**（宿主 → 节点经局域网，同 6 seed） | WALL 7.13s ⇒ **1188 ms/局** | WALL 7.78s ⇒ **1296 ms/局** | **a98 +9%** |
| 负载中 ping（协调器超时 3s） | max **0.167s**，全 200 | max **0.173s**，全 200 | 都远低于 3s |
| 池健康 / 失败 | 7/7、0 fail、0 池事件 | 7/7、0 fail、0 池事件 | 同 |
| 每局 body | 22–91KB（gzip/BCV2） | 22–91KB，**逐 seed 同量** | 同工作、同内容 |

⇒ **生产并发下 a98 与 a95 同级（差 ~9%），不是「一半」**。a98 的单局（单核）确实慢 ~1.35×，但它有 8 个
可用核，而 **a95 只有 6**：`/proc/cpuinfo` = 8、`/sys/.../cpu/online = 0-7`，但 proot 里 `nproc` = **6**（a98 = 8）
—— Android 对后台 app 的 cpuset 限制；agent 仍起 7 worker ⇒ a95 长期超订。两边在 6–7 并发都被打满，
单核差距被抹平，这也把「a95 天生更强」这个前提削掉了。

**「贡献差一倍」不在 CPU，在配置与环境**（两条都可查）：

1. `nn-training/rl-config.json` 里 **a95/a97/a98/a96/lite/gcs 全是 `"enabled": false`**，只有 self/mac 为 true；
   `rl/dispatch.py:214` 就是 `[n for n in cfg["nodes"] if n.get("enabled", True)]` ⇒ 这两台今天**一局都没拿到**。
   控制台同口径（`/api/pool?days=all`）：a95/a98 均 `disabled`、`lastContrib = -1`、`ok = 0`。
2. 账本（`tmp/**/dist-agent-meta.jsonl` 全量 ≈24 万行）：**a98 全期为 0 行**；a95 全期 4218 局、近 7 天 871 局
   （631 rollout / 240 eval，平均 elapsed 11.7s、墙钟 17.7s/局 —— 全是旧形态的数），最后一局停在 **09-26 17:49**。
   即：这个仓库的账本里找不到「a98 ≈ a95 的一半」对应读数；若读数来自别处，需要那个窗口/来源才核得动。

**结论**：新代码对 a98 的改善是实的（同质池 / 预热先于 bind / 任务级错误不重铺 worker 都生效：两节点
0 fail、0 池事件、负载中 ping ≤0.17s）；**a98 能达到 a95 的生产级水平（+9%），启动还快 3×**。
若要它真正开始贡献，动作在配置侧（`enabled: true`）而不是代码侧。

**探针与副作用如实记**：① 两台的 agent 都是我按生产形状起的（a98 原来那只是人工起的，被我的探针重启过，
现已恢复并改为 `/data/data/com.termux/files/home/sampler-agent.log` 落盘）；② 自包含探针必需 ——
**proot 会话退出会把它里面 `nohup setsid` 起的 agent 一起带走**；持久起法 = 在 termux 侧
`nohup setsid proot-distro login ubuntu -- bash -lc "... exec bun …"`；③ `wait` 不带参数会把无限 ping 循环
也等下去（本轮又踩一次）；④ proot 里没有 `bc`，计时别用它；⑤ 复用同一 `(wver,stage,seed)` 会命中 agent 的
`resultCache` 秒回（测吞吐必须每次换 seed）。

---
## §27 a95（Android/Termux·proot）贡献量 1/10 归因：每批首批 N 次冷启（2026-09-28）

> 接 §26 / §19（节点吞吐）。用户报障：「a95(concurrency 6) 贡献 ≤ mac(concurrency 5) 的 1/10，
> 两者同局域网，CPU 与单任务表现不该差这么多」。上机 = `adb`（设备 `6444d390` = a95：身份由
> rootfs `tools/agent/agent.auth` 与 rl-config 的 authKey 一致双证；proot 布局是
> `var/lib/proot-distro/containers/<distro>/rootfs`，**不是** `agent-setup.md` §0 写的 `installed-rootfs`）。

### 27.1 账本读数（不是推断）

| 指标（同窗口） | mac | a95 |
|---|---|---|
| 参与轮数（共 5119） | 几乎每轮 | **567**（`ping failed — excluded` **2029** 次；半路回线 **174** 次） |
| 同轮份额 | **35.1%** | **3.9%**（≈1/9） |
| 单局服务时长 med（settled / 账本） | **1.1s** | **9.1s**（eval 行 09-24 起 11.7s；09-18~20 还是 1.8s） |
| codeHash | 与训机同步 | `971d3ccf ≠ 85045e2f` 被排除，且 `restart suppressed (dirty-tree:1)` |

### 27.2 真机读数：CPU / 引擎都不是原因

* 引擎：启动行 `engine=bun — bun 6.91ms[native] vs node 7.42ms[wasm] → bun`；`engine-bench` 直跑
  `BENCH 6.473 / BENCH-ARM native`（linux-arm64 prebuilt attest 3/3 过）。
* 机器：8 核全在线（2×A76@2.2/2.4G + 6×A55@1.8G），无热节流；8 个游戏进程 RSS 合计 **304MB**、
  MemAvailable 稳 2.6G（无 swap 参与）；6 并发 `user≈real`（CPU-bound，不是阻塞）。
* 单局独立跑（`export-eval-game`，1433 tick）**1.6–1.9s**。

### 27.3 根因：首批的 N 次冷启（6 路**真并发**、独立 curl 进程经 agent）

| 批次 | 每局墙钟 | 6 局合计 |
|---|---|---|
| 冷池（agent 刚起 / 掉线回线后） | **31.6s** | ~33s |
| 热池（同一 agent，池已暖） | 2.7–10.8s | **9.1–11.0s ≈ 1.6s/局** |

机理：6 个 `bun <exporter> --serve` 同起互踩 —— agent 日志里 6 条 `persist worker spawned` 拉开 **25s**
（每个 ~4s；冷启 = bun + 整图 TS transpile + JIT + native/权重装载）。⇒ **稳态与 mac 同量级**，
差距全在「每批首批冷池」+「轮参与率 11%」。

### 27.4 落地

* `tools/agent/persist-pool.ts`（新，纯策略 + 单测）：`prewarmEntryPlan`（主腿吃满 `workers-(其它腿数)`，
  其它腿各留 1 —— 池上限是 `workers` 且一波任务几乎总是同一 kind，摊开会让主腿撞上限）、
  熔断状态机 `notePersistAttempt` / `persistSpawningAllowed`。
* sampler-agent：启动预热 `prewarmPersistPool()`（按盘上权重桶 kind 定主腿，`--no-prewarm` 关）；
  `runViaPersistWorker` 三态 `ok|busy|failed` ⇒ **只有「worker 挂 + 一次性跑通」记连败**，
  `busy`（池满 / 停补位冷却）不记；熔断 = **只停补位**（不再 `persistEnabled=false`），冷却
  `PERSIST_REARM_MS=60s` 后放一次探针（半开）；`/v1/status` 新增 `persistPoolSize` /
  `persistFailStreak` / `persistStopped` 三读数。
* 判例 `tests/agent/persist-pool.test.ts`（20 例：分配规则 / 三态记账 / 半开重臂 / 源级接线钉子）。

### 27.5 第三轮上机：**fork 本身**就阻塞事件循环 ~7s（这才是 `ping failed` 的机制）

第一版预热是「先 bind、再后台铺 7 个 worker」。上机复验（三次独立跑，读数互相自洽）暴露：
它把「首批冷」换成了「上线即失联」。

| 观测 | 读数 |
|---|---|
| `listening on` → `persist prewarm` 日志 | **51s**（16:12:48 → 16:13:39） |
| 同窗口 `/v1/ping`（`-m 8`） | 连续 **8.00s 超时**（t=37s…77s，≈40s 无应答） |
| 对照组 `--no-prewarm`（同一脚本、同一台机） | ping 全程 **2–8ms**，一次超时也没有 |
| 机理直测（`tmp/measure-spawn.mjs`） | 7 次 `spawn` 返回合计 **49.8s**（≈7s/次），其间 50ms 定时器 **ticks=0** |
| 是不是「子进程太大/启动慢」 | **不是**：`spawn('/bin/true')` **7.1s**、`Bun.spawn` 7.06s、绝对路径 7.0s —— 而 `bun -e '1'` 自身启动只要 **34ms** |

⇒ a95/proot 上**每一次 fork 都把父进程事件循环占死 ~7s**，与子进程无关。而协调器侧
`node_ping(timeout=3s)`（`nn-training/trainer/dispatch.py`）⇒ fork 只要落在探针窗口里，节点当场被判
`ping failed — excluded` —— 账本那 **2029** 次的同一机制（掉线回线后的首批、以及此后每次冷补位，
各欠一次）。

**修法**：预热改成「**bind 之前** await、**逐个** spawn、等这个 worker `__SERVE_READY__` 再铺下一个」，
带单槽 60s / 整体 180s 预算（`--no-prewarm` 仍是总开关）。理由：① 启动期失联是诚实的——端口还没开，
探针拿到的是即时 `ECONNREFUSED`，而不是挂住 8s；② 上线即热池，此后不再有 fork 落在在线窗口里；
③ 逐个等 READY 顺带避免 N 个 CPU-bound 启动（TS transpile/JIT）把慢机饿死。

| 修后观测 | 读数 |
|---|---|
| 日志顺序 | `persist prewarm: 7/7 worker(s) ready … (49301ms)` → **4s 后** `listening on` |
| 上线那一刻 `/v1/status` | `persistPoolSize=7 persistReady=7 persistFailStreak=0 persistStopped=false` |
| 上线后 ping | **2–25ms**，无一次超时（bind 前 `http=000`，连接被即时拒） |
| 首批 6 路 rollout（真并发） | **WALL 8.3s ≈ 1.39s/局**（热池量级） |
| 非主腿 3 路 eval（主腿启发式猜错腿） | WALL 9.0s ≈ **3.0s/局**（1 暖 + 2 次冷补位；残差 ~2×，不是 20×） |

**代价**：a95 的上线时间 ~26s → **~95s**（bun 启动 26s + 预热 49s + bind）——但这段时间本来就
要付（旧形态 = 上线后失联 50s + 首批全冷）；快机（mac/Windows，fork ~ms 级）只多付 worker 启动时间。

### 27.6 任务级错误不再动 worker（同日第四版）

* **改前**：`__SERVE_ERR__` 就地 recycle（杀 + 摘）⇒ 连发 5 条缺 `--lives-override` 的 rollout 后
  池 **7→2**，且每条还要白付一次冷启（7–8s/条 vs 热池 1.4s/条）。但 serve-loop 捕的是 `main`
  抛的异常、捕完**继续收下一行** ⇒ 那个 worker 本身是好的。
* **改后**：`runViaPersistWorker` 返回 `{ outcome, worker }`，把「算不算池的账 / 要不要换 worker」
  留给调用方在拿到一次性兜底的结果之后定：
  · worker 报错 + 一次性也只 rc≠0 ⇒ **任务/数据问题：池无责，worker 留用**（只记一笔 `taskErr`，状态不变）；
  · worker 报错而一次性同 argv 却跑通 ⇒ **两路结论不一致**（serve 与一次性在 argv / 环境上起了分歧，
    正是池的收益会被静默抵消的形态）⇒ 回收那个 worker + 照池的失败记连败（`notePoolFailure()` 唯一入口）；
  · worker 进程死 / 无产物 / 超时 ⇒ 照旧回收 + 记连败（`rc≠0` 时仍不记）。
* 上机复验（同一套 C/D 段）：`C after` = `persistPoolSize=7 persistReady=7`（改前 **2**）、日志里
  **一条** `persist worker closed` 都没有；5 条坏任务 4.8–5.8s/条（改前 7.0–7.9s）；D 段 5.8/4.6/2.6s
  仍正常服务，`persistFailStreak=0 persistStopped=false`（旧实现第 3 条就把池永久关掉）。
* 判例：`tests/agent/persist-pool.test.ts` 新增三例 —— `__SERVE_ERR__` 不当场杀 worker、
  回收只在「两路结论不一致」时、池的连败只经 `notePoolFailure`。

### 27.7 权重 POST 后的补位预热（待办落地，同日第五版）

启动预热的主腿是「**盘上 mtime 最新的 kind**」——那只是「上一代跑过什么」。真正知道「**这一波**要用什么」
的只有协调器的权重 POST（`x-kind`）。两条独立动机：新节点盘上还没任何权重（启动计划为空，首批永远冷）；
老节点猜错腿时**池满**（`persistPool.length >= workers`）会让这一波的每一局都退回一次性 spawn。

改法：`POST /v1/weights` 里 `queuePersistTopUp(kind)`——把点名的 kind 当主腿重算同一个
`prewarmEntryPlan`（新增第三参 `primaryKind`，它不参与新鲜度窗过滤），按计划把池换到位：
**只回收「超出计划且空闲」的 worker**（`retireSurplusPlan`，busy 的一个都不动 = 不丢局），再逐个 spawn
到位。串行队列 + 先让出一拍：POST 的响应不等 spawn（同拍 spawn 会把本机 POST 拖到 **7.7s**，实测）。

| 观测（a95，3 路 eval 真并发） | 补位前 | 补位后 |
|---|---|---|
| 池子构成 | `rollout=6 eval=1`（启动按 mtime 铺的） | `rollout=1 eval=6` |
| 每局墙钟 | 6.85 / 8.56 / 9.16s ⇒ **3.1s/局** | 2.41 / 2.80 / 4.51s ⇒ **1.55s/局** |
| `POST /v1/weights` 本机响应 | — | **115ms**（未 await；日志 `persist top-up kind=eval: 5/5 ready (39357ms)`） |
| 回收痕迹 | — | 5 条 `persist worker closed … (was busy=false)`（全空闲） |

判例：`prewarmEntryPlan` 的 `primaryKind` 四例（换腿 / 空盘 / 过期照当主腿 / 未知 kind 退回 mtime）+ 回收计划五例
（够室不收 / 一次选完不重不漏 / busy 不动 / 不拿还要用的腿顶罪 / 纯函数）。

⚠️ 写这段时踩到的**真 bug**：回收会 `splice` 池，直接 `for...of persistPool` 边迭代边删会隔一个漏一个 ——
首次上机只腾掉 3 个位置（池停在 `rollout=3 eval=4`）。所以回收选择被抽成纯函数 `retireSurplusPlan`，
先选下标、再映射成 worker 引用才收。

### 27.8 一条要记账的老行为

* **失败任务在 sync 路径上仍回 HTTP 200**：同步腿返回 `new Response(stream)`（没带 status）、
  错误走 `controller.error` ⇒ 客户端只能从 body 截断看出来（协调器靠 `unpackContainer` 兜住）。
  探针别把 `%{http_code}` 当健康信号，要看 curl 退出码 / body。

### 27.9 待办

* ① **已由 §27.10 从根上解决**（不再需要补位/换腿）：池改成同质（单入口 + 每行 mode token），
  「腿」这个概念消失。历史读数留档：按腿分种类时，猜错腿的批 **3.1s/局**、对腿 **1.39–1.55s/局**，
  换腿一次要退役空闲 worker 再补满（a95 ~39s）。
* ② a95 的 89% 轮不可达（网络/休眠/掉线回线）与 codeHash 陈旧（升级被 `dirty-tree:1` 抑制）是
  **另一个独立故障**：保活（wake-lock + 关电池优化）+ 固定 IP + 工作区 clean 后升级，不在本条范围。
* 探针（一次性，不入库）：`tmp/probe-a95*.sh`、`tmp/a95-agent-probe.ts`（设备侧 `/tmp/probe-a95/*`）。

### 27.10 同质池：单入口 + 每任务 mode token，**删掉**整套「腿」策略（同日第六版，用户点名）

用户问的是关键一问：**「eval / rollout 都是无状态外壳，为什么不能复用同一个 bun 进程？」** 查完代码，
答案是：**拦路的三件事都与状态无关**，「分家」本来就是历史包袱：

| 事实 | 读数 |
|---|---|
| 「腿」在物理上 = 「哪个 entry 文件」 | worker spawn 时烧死 `bun <exporter>.ts --serve`，池的 key 就是 `argv[0]`；任务只送 `args.slice(1)`（**不含 entry**）⇒ 一个 worker 只能跑那个导出器 |
| 两个导出器都是**无状态外壳** | 都只是 `runServe(main)`（`serve-loop.ts` 是协议唯一实现），每局新建 World；`grep '^let \|new Map\|new Set'` 在两个 exporter 里**一个都没有**；eval 的 import 表里已有 `GodAIInput`/`IntentExecutor`/`GoalExecutor` |
| 原始分家理由已过期 | eval 头注释写的「别动 `export-rl-rollout.ts`（codeHash 红线）」在 `codehash-files.txt` 里**四个 exporter + serve-loop 全在集内**之后就不成立了（eval 自己也注明「2026-08-31 起入集」） |

**改法**（新 `tools/sim/serve-any.ts` + 每行首元素 = mode token）：

* `PERSIST_SERVE_ENTRY = 'tools/sim/serve-any.ts'`：一个池 worker 按每行第一个元素（`rollout` / `eval` /
  `goal` / `intent`）在**进程内**分派到对应 `main`（`serve-loop.ts` 一行未改）。未知/缺失 mode **抛**
  （响亮报错，不静默跑默认网格——分派错了不再有进程边界挡着）。
* agent 侧：「用哪个导出器」从 **spawn 时的 argv** 变成 **每行的 token**（`persistModeFor(entryTs)`，
  表外条目如 BC ⇒ `null` ⇒ 一次性 spawn）；挑 worker 只按「**空闲**」（不再 `x.key === key`）。
* **删掉**：`prewarmEntryPlan`（按盘上 mtime 猜主腿）、`retireSurplusPlan`（腾位）、`queuePersistTopUp`
  （权重 POST 后补位换腿）以及 `POST /v1/weights` 里的钩子、池的 `key` 字段 —— 预热退化成「铺 `workers`
  个 `serve-any`」。后端**少一个概念**，而不是多一层节流。

| 观测（a95，同一台机、`workers 6`） | 读数 |
|---|---|
| 启动预热 | `persist prewarm: 6/6 worker(s) ready — tools/sim/serve-any.ts (47461ms)`，随后 4s 才 `listening` |
| 进程表 | `serve-any --serve` = **6**，任一导出器入口 = **0**（「腿」在进程表上就不存在） |
| 首批 6 路 rollout（真并发） | WALL **8.57s** ≈ **1.43s/局**（热池量级） |
| **紧接着** 3 路 eval（**无任何 POST**） | WALL **5.06s** ≈ **1.69s/局** ← 改前同形态是 3.1s/局，且必须先 POST 换腿 |
| 任务级错误 ×3（缺 `--lives-override`） | 池 `6/6` 不动、`persistFailStreak=0`、`persistStopped=false` |
| 全程池事件 | `persist worker spawned`（预热之外）/ `top-up` / 停补位 = **0** 条；`agent_errors=3`（=3 条故意坏任务，其余 11 局全成） |

判例：`tests/serve-any.test.ts`（① 两张表同集；② **同一进程**交替 `eval` → `goal` → 坏 mode → `eval`，
每局容器与一次性调用**逐字节一致**（除墙钟 `elapsedSec`），坏 mode 后 worker 不倒；③ `persistModeFor`
对 BC 给 `null`）+ 源级钉子（池只 spawn 同质入口 ×2 处、送 `[mode, ...args.slice(1)]`、旧腿部策略
不许回来）。本地：**2244 pass / 3 skip / 0 fail（219 files）**，`bun run build` 过。

**代价与风险**（都记账）：

* rollout 的执行路径**多一个 entry** ⇒ `tools/sim/serve-any.ts` 已入 `codehash-files.txt`（否则改分派语义
  不触发节点升级 ⇒ 节点间行为静默分歧）+ 进 `NODE_BUNDLE_ENTRIES`（否则 node 引擎机器上「一次性走 node
  产物、池 worker 走 bun 源码」两条引擎混用）。
* 丢掉「worker 物理隔离」这条边界：分派错不会被进程边界挡住，只靠「未知 mode 抛」+ 等价性钉子。

#### 上机过程抓到的两个坑（都不是同质化本身，但都因它才暴露）

1. **设备仓库停在 `60c4abcd`（= `origin/goal-nn` 尖端）而宿主工作树更新且未推送** ⇒ 把宿主那版
   `export-rl-rollout.ts` 推上去，设备上会缺 `src/nn/action-space` ⇒ **导入期**就是 `Cannot find module`：
   池 worker 与一次性 spawn **一起死**（一次性任务 `rc≠0`，而 sync 路径仍回 **HTTP 200**（§27.8）⇒ 只看
   http_code 的探针会把它读成成功）。探针的正信号是墙钟 + `agent_errors` 计数。
2. **预热缺一条「入口坏了」的自我中止**：上述情形下每个 worker 活 ~7.5s 就 `code=1`，重试把 **180s**
   预算耗光，而这段时间**端口还没开**（既没上线、也没预热）。新增 `PREWARM_DRY_LIMIT=2`：连着两个
   worker 到不了 READY 就中止预热（`persist prewarm 中止：连续 2 个 worker 起不来（入口坏？）`），
   上机实测 **14–15s** 就放行并走一次性兜底。

参见 DECISIONS §2026-09-28-goalnn-persist-homogeneous-serve。

---
## §26 本机腿入池：trainer 自己的两条本机腿（`run_rollout` / dispatcher 本机槽）接长驻池（2026-09-25）

> 接 §20/§21/§22。§22 把池接进了**节点侧** rollout 与云机离线 eval，但**训练机自己**的两条
> 本机腿一直是逐局 `Popen`：`trainer/queue_local.py::run_rollout`（无可用节点时的整轮本机采集，
> 也是 state_init 的唯一可跑腿）与 `RolloutDispatcher` 的本机槽（`run_local_rollout`）。
> 两者都在每局重付「进程启动 + 模块加载 + wasm 编译 + 权重解析」——而它们跑的局往往更短
> （x20-state-init 一局 ≈ 250 样本 vs 标准局 ≈ 1290），固定开销占比反而更高。

### 26.1 改了什么

* `trainer/queue_local.py::make_local_pool`：拿**真 argv**（`build_rollout_cmd` 为第一个 pair 拼出的
  那份，`out_dir` 只用于取名、不落盘）去问 `worker/serve_pool.make_pool`——脚本不在
  `SERVE_CAPABLE_SCRIPTS`（goal / intent 两种 RL 模式）就返回 None，整轮退回逐局 spawn，与
  改动前**逐字节相同**。不再抄一份「哪个模式用哪个导出器」的判断（那是脚本选择的唯一来源）。
* `run_rollout`：整轮建一个池（宽度 = `max(1, min(args.workers, len(pairs)))`，即本轮本机并发），
  每局先 `pool.try_pool(cmd[1:], w{i}/rollout.log, LOCAL_GAME_TIMEOUT_SEC, …)`，拿不准就回退原来的
  `Popen`；`finally` 里打一行 `pool.summary()` 再 `close()`。
* `run_local_rollout`：新增可选 `pool=` 参数（默认 None = 旧行为）；dispatcher 在
  `local_slots > 0` 时建池（宽度 = 本机槽位数）并透传。
* 池的**生命周期**：`run_rollout` = 一轮采集；dispatcher = 一次 `run()`。为此 `run()` 拆成
  `run()`（只管 try/finally 收池并打汇总行）+ `_run()`（原函数体）——`_run` 有多条提前 return，
  池必须在**每一条**出口收掉（否则每轮留下 `local_slots` 个常驻 bun 等 stdin）。
* `LOCAL_GAME_TIMEOUT_SEC = 1800.0`：本机口径一直是「不限」（本机卡住的是自己的终端，
  云机才等于「一个卡住的 bun 永远等下去」），这个数只给池一个「死 worker 最终能被收掉」的
  兜底。**故意不给本机腿加 5s 硬顶**：本机 8 并发实测单局 p99 16.8s（§8），超订下更慢；
  5s 会把合法长局成批变成「kill worker + 回退一次性 spawn」——正是 §23 那条回退放大回路。

### 26.2 等价性与证据（`--serve` 的硬前提是「一个任务一局、每局新建 World」）

* `tests/state-init.test.ts` 新增 `P1b`：同一 argv（**带 `--init-snapshot`**）——A 各开一个子进程、
  B 同一个 serve 进程连跑两局——shard 目录**逐文件逐字节**相同，且两边 manifest 都带 `initTick`。
  起始分布是这条前提上最容易被突破的一处（restore 换世界；池里任何跨局残留都会让账本写着
  「中段起跑」而样本来自别的世界）。
* `nn-training/tests/worker/test_local_rollout_pool.py`（真 bun + `tests/fixtures/student-golden.json`）：
  池开 vs `NN_SERVE_POOL=0`，同一批 `(stage, seed)` 的 shard **逐文件逐字节**相同；并断言
  `serve_pool: served=2`（池真的服务了，不是静默回退）。
* 桩级：`tests/worker/test_state_init.py` 断言池服务时每局 argv 仍带 `--init-snapshot`（送错一段 argv、
  或忘了注入，都是「跑起来了但起始分布不是那个」）；`make_local_pool` 对 goal/intent 返回 None。
* hermetic 边界：e2e 层（不需要 bun）用 **autouse 夹具** `NN_SERVE_POOL=0` 关池。
  ⚠ 不能写在 `e2e/conftest.py` 模块级：门禁跑的是 `pytest tests/ e2e/` 一次进程，模块级 setenv
  会把 `tests/` 里的三个真 bun 池用例一并关掉（实测全红，报「长驻 worker 池」不在日志里）。

### 26.3 读数（待真机 A/B）

本机腿的收益**尚未在真机上量**：§20 的 1.59× 是同一份协议在 self 节点上 100 局的对照，
本机腿少了网络与 agent 一层，预期同量级；正式读数用现成口径（同一语料两臂、只差
`NN_SERVE_POOL`），并按 §15 的语料轮换纪律记账。

---
## §25 eval 腿的机器级停滞：收到尸与收不了尸必须分两档，收不了尸在**轮内**重投（2026-09-25）

> 接 §24：rollout 腿当天就改成了「机器级停滞 ⇒ 轮内重投、只补没产出的局」（DECISIONS
> `§2026-09-25-goalnn-rollout-reap-wedge`）。**eval 腿当时只改了一半**：有界回收接上了，但
> 「收不了尸」被当成普通超时上抛 —— 这一节把它对齐（用户口径：eval 腿的机器级停滞也要轮内重投、
> 只补没评的局，而且不许把内容面失败的那条出路堵死）。

### 25.1 eval 腿原来的半拉状态（为什么它不是「已经安全了」）

§24 给两条 CPU 腿都装了有界回收，但分类只做在 rollout 腿上：

| 腿 | 收不了尸时的行为（改前） | 后果 |
|---|---|---|
| rollout（`iter_rollout`） | 抛 `UnreapableChildError` ⇒ 轮内接住 ⇒ 只补没产出的局 | ✅ |
| eval（`run_cloud_eval.run_one`） | `keep_unreaped` 后抛 `TimeoutExpired` ⇒ 通用分支：原地重跑 3 次 ⇒ 记一轮 `failed` | ❌ 这一轮永远缺那个读数 |

`failed` 不是「可见的失败」，而是**这一轮少一局**：`settle_eval_summary` 按 `pairs` 结算，缺的那局
只会体现在 `dropped` 里。而评估腿**没有任何重订机会** —— 调用方 `CloudEvalRunner` 只把 `run_cloud_eval`
的返回记一行日志（它「永不抛」），云机自主段那 3 次重试只盖 rollout 腿。

### 25.2 分类就住在抛出点上：`UnreapableChildError` 是两腿共用的

* **定义上移**到 `common/protocol.py`（紧挨 `RetryableError`：它是「可重试、非确定性拒绝」里最特殊的
  一档 —— 重试的**粒度**由各腿自己定）。`worker/iter_rollout.py` 只 `import` 它当模块属性，
  `remote/worker.py` 与既有用例零改动（`_iter_rollout.UnreapableChildError` 仍是同一个类）。
  为什么不放在 `common.platform_utils`：那是**没有** `RetryableError` 概念的最底层（wire/分类异常都在 protocol）。
* `worker/eval_local.run_eval_runner_capture`：`communicate(timeout=KILL_REAP_SEC)` 再超时就
  `keep_unreaped(proc)` + 抛 `UnreapableChildError`（日志照旧点名「单局子进程杀不掉」）。
  **普通超时（收得了尸）仍是 `TimeoutExpired`** —— 两档绝不能混：
  * 普通超时 = 这一局慢（内容/负载）⇒ 原地重跑同一 argv，几次之后仍是这一轮的确定性失败（写 `failed`）；
  * 收不了尸 = 机器卡住 + 旧写者**可能还活着** ⇒ 在同一目录上重跑 = 两个写者写同一份
    `_eval_report.json`（半截/交错 = 静默错读数）。

### 25.3 `run_cloud_eval` 的轮循环（只补没评的局）

```
while True:
    跑一趟 pending（ThreadPoolExecutor，局内各自重试不变）
    没有 machine_stuck ⇒ break
    到操作员上限 ⇒ 把还没评的局记成本轮 failed，照常收尾（不上抛）
    pending = 账本缺口（eval_done_keys 里没有、且不在 failed 里的局）
    清 pending 的半截产出（旧写者可能还在）→ 再跑
```

* 缺口算在**盘上账本**上（`eval_done_keys`）而不是内存 `seen`：断点续跑/上次漏账也能对得上，
  而且天然满足「已落账的局一个字不重跑」（不空转）。
* 内容面失败（rc≠0 / 落账失败）**不**进重投集合 —— 那是这一轮该接受的结局（它的出路是 `failed`
  那一笔 + 下一轮/下次导入重评）。
* 次数缺省**不限**；`NN_EVAL_ROUND_RETRY_MAX`（=0 不限，非法值回落不限）是操作员的退出阀。到上限
  **不能上抛**：评估腿「永不抛」，抛出去这一轮连 summary 都没有（是整轮作废，比少一局更坏）。
* 日志（正常轮零噪音）：

```
WARN [eval-cloud] it12 整轮重投第 1 次：本次尝试有 1 局收不了尸（机器级停滞，已结算 335/336 局）
     ——只补这 1 局，先清掉它们的半截产出（旧写者可能还在）；不报失败、不睡、不占用外层重试预算、云机不停
[eval-cloud] it12 DONE：336/336 局落账（失败 0，41.2s，wver=1462bb4a1d3f…，整轮重投 1 次）
```

* `out["roundRetries"]` 只进日志/诊断（与 `servePool` 同理：**不进 wire**，hub 不认识这个键）。

### 25.4 下次该看的读数

1. `[eval-cloud] itN DONE` 里有没有「整轮重投 N 次」——正常轮**恒空**，出现即「机器卡过」。
2. `WARN [eval-cloud] itN 整轮重投第 M 次：…只补这 K 局`：`K` 应当远小于本轮局数（它是**没做完的**
   那几局，不是整轮重跑）；`K` 每趟不降反而是机器越来越糟的指纹。
3. `WARN eval 单局子进程杀不掉：sX/dY —— SIGKILL 之后 5s 内连输出都收不回来`：收不了尸的现场
   （带局身份），与 `common.platform_utils.unreaped_count()` 那本账对应。
4. 轮末「失败 N」里有没有成批的机器级停滞：只有操作员设了 `NN_EVAL_ROUND_RETRY_MAX` 才该出现
   （缺省不限 ⇒ 机器一好就自己接上）。

### 25.5 用例（钉住的契约）

* `tests/worker/test_eval_local_capture.py::test_capture_distinguishes_an_unreapable_child_from_a_plain_timeout`
  —— 替身子进程（`communicate` 永远超时）⇒ 抛的是 `UnreapableChildError`、回收等待有上限（无上限的
  `communicate` 会让用例直接炸）、账本记了 1 个；对照组：收得了尸的超时仍是 `TimeoutExpired`。
* `tests/remote/test_offline_eval_cloud.py::test_unreapable_eval_game_is_resubmitted_in_round_never_failing`
  —— 一局第一次收不了尸、第二次真跑 ⇒ 整轮 4/4 落账 + `failed=0` + `roundRetries=1`；其余三局**各只
  跑一次**（只补缺口）。
* `…::test_eval_round_retry_cap_is_the_operators_exit_valve` —— `NN_EVAL_ROUND_RETRY_MAX=2` ⇒ 重投 2 次
  后把该局记成失败、其余照落账（整轮不抛、不白评）。
* `…::test_run_cloud_eval_survives_single_game_failures` 追加断言：**内容面**失败不触发任何轮内重投。

---
## §24 云机 rollout **二次**卡死：`kill` 之后无上限的 `wait()` + 熔断把整轮推去冷启动（2026-09-25）

> 起因（用户真机日志，`battle.offline.ipynb` × `x20-dodge-l3`，96 核配额的 Kaggle TPU 会话）：
> §23 的三件套**都已生效**（`workers=92` 夹取、健康轮 336 局 **3.29s**、单局 p50=0.47s p90=1.12s，
> 熔断会响）—— 而卡死照旧复现。这一轮拿到了它的指纹，而且它**不是** §23 那三条。

### 24.1 现场读数（两次，各损失 15–24 分钟）

| 读数 | 值 |
|---|---|
| 熔断行（07:30:40 / 07:54:34） | `fallback=23 ≥ 阈值23；served=219/270 spawned=92 killed=22｜timeout=23`——开跑 **5s 内**就 ≥23 局踩了 5s 硬顶 |
| 回退详情 | `timeout: rc=<仍在运行>；现场 …/w97/rollout.log`（**尾行是空的**：worker 活着，但这一局 5s 内一个字都没吐） |
| 停滞中的那轮（08:09:37） | `进度=271/336 games settled (910s)` —— 5s 时的 270 就是它的**终点**，之后 890s 一局都没结算 |
| 同一秒出现的两条 | `rollout 单局重试 2/3（上次：rollout 单局超时（5.0s > 硬顶 5s）…）`，正是 07:54:33 那批回退局 |

### 24.2 根因：`p.kill(); p.wait()` 没有上限（而日志仍写着「5.0s」）

从「attempt 1 以 5s 超时结束」到「attempt 2 的重试行」之间只有 `_clean_attempt` 与
`p.kill(); p.wait()` 两件事；**而超时行里的 `elapsed` 是 kill 之前算的** ⇒ 890s 就花在 kill 之后的
**回收**上：SIGKILL 递进去了，子进程却卡在**不可中断的 IO** 里（云机上被挂住的挂载点/慢盘就是
D 状态），`waitpid` 要等那个系统调用返回才收得到尸。后果不是「这一局慢」，而是：

* 那一条游戏线程永远不返回 ⇒ `as_completed` 永远收不齐 ⇒ **整轮**结束不了；
* 92 条线程里剩下的都在等它 ⇒ 排在后面的 65 局**连开始都开始不了**（`271/336` 里少的就是它们）；
* 两条线程在**同一秒**解封 ⇒ 是 OS 层面的事件（挂载点/IO 恢复），不是某一局自己的毛病。

**触发**与**放大**要分开看：5s 内成批踩硬顶那一下，前 270 局跑得和健康轮一样快（5s 内结算完）⇒
机器当时并没有全面过载，慢的是那 23+ 个被判超时的局（`rc=<仍在运行>`、尾行空）。所以 5s 线不动
（用户口径），要修的是它后面那三件事：**无上限的等待**、**熔断的放大器语义**（下一段）、
以及**重投放在哪一层**（§24.3 末：放外层 = 三次就把整段训练判死）：
熔断把余下每一局推去**一次性冷启动**（bun + wasm 编译 + attestation），而手上 70 个**暖** worker
空转 —— 机器已经卡住了，这正好是熔断要掐掉的那条正反馈（§23 的原意是「不再补位」，
实现却写成了「余下局全走一次性」）。

### 24.3 落地（两处语义 + 一处可观测）

| 位置 | 改动 | 用例 |
|---|---|---|
| **新增 `common.platform_utils` 四个原语** | `popen_own_group()`（POSIX 下自带进程组）· `kill_process_tree()`（SIGKILL 整个进程组、**不等回收**）· `reap_bounded()`（有界回收，超时 False）· `keep_unreaped()`/`sweep_unreaped()`（收不了尸的记账 + 之后非阻塞再收）· `KILL_REAP_SEC=5.0` = 全仓唯一那个数 | `test_platform_utils_proc`（真进程：孙进程跟着进程组一起走（**管道 EOF** 作判据）、有界回收活着的子进程返回 False、记账只收死的不收活的） |
| `worker/iter_rollout` | 超时路径改 `_kill_and_reap`（进程组 + 有界回收）；**回收不了 ⇒ `UnreapableChildError`**（本局**不就地重跑** —— 直接重跑会在同一 `w{i}/` 上再起一个写者）；主循环从 `as_completed` 改**带超时的 `wait`** + 停滞按 `STALL_WARN_SEC` 点名；**机器级停滞在轮内重投**（只补没产出的那几局，先 `_clean_attempt`；不睡、不报失败、不消耗调用方重试预算；次数缺省不限，`ENV_ROUND_RETRY_MAX` = 操作员退出阀） | `test_remote_iter::test_a_child_that_cannot_be_reaped_is_retried_in_round_never_failing`（替身：第一次收不了尸、第二次真跑桩脚本 ⇒ 整轮**跑成**；无上限 wait = 0；不走单局重跑；轮账带 `整轮重投=1 次`）· `::test_reap_stall_round_retry_is_unbounded_unless_operator_caps_it`（`ENV_ROUND_RETRY_MAX=2` ⇒ 重投两次后响亮上抛，每轮仍有界）· `::test_kill_and_reap_bounds_the_wait_and_books_the_leftover` · `::test_a_round_that_stalls_names_the_games_still_in_flight` |
| `worker/serve_pool` | 熔断语义收窄为「**只停补位**」：暖 worker 继续服务、**一个都不许新建**；worker 也走 `popen_own_group` + `kill_process_tree`（孤儿吃 CPU ⇒ 机器越跑越卡） | `test_remote_serve_pool::test_breaker_stops_replenishing_but_keeps_serving_warm_workers` |
| `common/game_watch` | `STALL_WARN_SEC=120` + `stall_line()`：整轮停滞时点名（带**还在飞的局身份**）——进度行/心跳只在「有局结算」时才打，全卡住时它们**一起哑**（这就是 890s 里一行都没有的成因） | `test_game_watch::test_stall_line_names_the_games_still_in_flight` |
| `remote/worker`（`worker_loop`） | 回落档（轮内已接住的不会到这里：只有操作员设了 `ENV_ROUND_RETRY_MAX` 或非 rollout 腿抛的同一个类才上抛）：`UnreapableChildError` ⇒ 还租约 + **立即**重领，**不睡、不**报 `report_job_failure`（那是把机器的病记在内容头上 ⇒ hub 落终局 failed ⇒ 停腿 ⇒ 反手把云机停掉） | `test_worker_reap_stall`（立即重领而不是等；反复连卡仍继续重领；**对照腿**：普通 `RetryableError` 同路） |
| `worker/eval_local` | 同源的裸 `communicate()`（kill 之后无上限，读不到 EOF 就永远不返回）改成有界；收不回尾巴就响亮一行、按超时上抛 | 既有 `test_eval_local_capture` 覆盖硬顶语义 |

口径：`KILL_REAP_SEC` / `popen_own_group` / `kill_process_tree` / `reap_bounded` 是**跨腿共用**的
（rollout 与 eval 两条腿都在云机 CPU 上跑子进程）；`UnreapableChildError` 归到 `RetryableError`
的子类是有意的 —— 卡住的是**机器**不是这一局的内容，它必须落在「重试」而不是「失败」那一侧
（`ProtocolError` 会走 `report_job_failure` ⇒ hub 终局 failed ⇒ 停腿 ⇒ 反手下发停机指示把云机停掉）。
重投由 `run_iter_rollout` 在轮内做（只补没产出的局），上抛到 `worker_loop` 的那一段只做
「还租约 + 立即重领」（它的出口语义与其它 `RetryableError` 一样，只是多一行点名）。

★ **重投放哪里：轮内，不是外层**（用户 2026-09-25：失败就重试，不许关云机让任务失败，也不许空转
烧配额）。三条一起看才能定这个位置：

* **放外层 = 把整段训练判死**：云机自主段 `remote/run_loop._run_with_retries` 只有 `ITER_RETRIES=2`
  （共 3 次）⇒`_run_iteration`（它就在同一进程里调 `run_job` → `run_iter_rollout`）一抛，三次就把
  「自主段」结账成 `failed`；hub 腿那侧更窄（5 连击）。而机器的病现场持续 **890s**、健康轮只要
  3.3s ⇒ 「一台机器短暂卡住」绝不能等于「这一轮失败」。
* **只补没产出的局**（而不是重跑整轮）：卡死那一次已经结算的 270 局直接复用（它们的 shard 已经
  在盘上、同 (stage,seed,wver) 确定性），只重投没产出的那几局——这是「不空转烧配额」的正解，
  也是把“不可重投”降到“可以重投”的关键（旧写法怕的是「同一目录上再起一个写者」；现在先
  `_clean_attempt` 把半截产出删掉，写者只会在已删除的 inode 上写）。
* **不睡**：那 15 分钟里睡掉的每分钟都是白烧的云机会额（试过 30s 冷却，当天被用户否决）。
  不睡的成本（重投打在被卡住的机器上）由「只补那几局 + 池不再补位」共同封顶（后者见 §24.2 末）。

**对照组**：普通 `RetryableError`（单局三次尝试都失败）**照旧上抛**，不由这条循环接住 —— 那是
“内容面”的失败（可能真的有个局跑不完），必须有一条出去的路（否则就是另一个形态的卡死）。

### 24.4 否决项

* **收不了尸就原地重跑这一局**：同一个 `w{i}/` 上会再起一个写者，而旧的那个可能还活着 ⇒ 两个进程
  写同一份 shard（半截/交错）⇒ **静默错数据**（`_clean_attempt` 存在的全部理由）。
* **熔断 = 停用整池**（§23 的实现）：等于在最挤的时刻把每一局都换成一次冷启动 —— 见 §24.2 末。
* **抬高 5s 硬顶**：同上（§23.3 已否一次）；本条的慢局是被系统事件挤慢的，抬高只会让机器更久地
  停在卡死态。
* **给「回收不了」加固定重试/固定等待**：把机器的问题记在内容头上，且等待本身又是无上限的风险。
* **继续用 `p.wait()`（无参）**：那就是本条本身。

### 24.5 下次真机该看的四个读数

① `WARN rollout 单局子进程杀不掉：sX/dY —— SIGKILL 之后 5s 内回收不了`（有它 ⇒ 机器/挂载点层面
卡住，且已按纪律收场：本局不重跑、整轮重发）；② `WARN rollout 整轮停滞：Ns 里一局都没结算
（还有 M 局在飞：…）`（有它 ⇒ **卡住的是哪几局**一眼可见）；③ 熔断行现在读作「停掉**补位**」+
轮末 `已熔断（停补位）：余下 N 局没有暖 worker 可用，走一次性`；④ `WARN rollout 整轮重投第 N 次：本次尝试有 M 局收不了尸（机器级停滞，已结算 X/Y 局）
——只补这 M 局`（有它 ⇒ 机器级停滞已被轮内接住，且**没白烧配额**：X 局没重跑；M 一直不降
而 N 一直涨 ⇒ 机器真的还没好，但训练没死、也没停云机）；⑤ **若出现「整轮停滞」却没有
「子进程杀不掉」** ⇒ 卡点在 `_clean_attempt` / 写盘（挂载点 IO）那一侧：那条路径**不能**靠超时
收场（半截 shard 会被当成产出，静默错数据），下一步是把它挪到「独立目录 + 持久重试账本」。

---
## §23 云机「rollout 卡死」三件套：两条 CPU 腿真交替 + 池熔断/背压 + 并发按核数夹取（2026-09-25）

> 起因（用户真机日志，`battle.offline.ipynb` × `x20-dodge-l1`，**96 核配额**的 Kaggle TPU 会话——
> 而 `os.cpu_count()` 在容器里报宿主机的 **224**）：
> it43 的 rollout 还是健康的（336 局 / 220 workers / **4.07s**，`served=336 spawned=220
> killed=0 fallback=0`，单局 p50=1.42s p90=2.62s），**下一轮**在开跑 5s 后一次刷出 60+ 行
> `[serve-pool] 一局回退一次性 spawn（timeout: rc=<仍在运行>；尾行：[features] native 启用…）`，
> 然后 `[run]` **整整 4 分钟一行都没有**（连 60s 进度心跳都没有）——训练停摆。

### 23.1 四条根因（都能落到代码行）

1. **两条 CPU 腿同时开满**（主因）。`remote/run_loop._maybe_cloud_eval` 在**本轮 checkpoint
   之后**提交评估，而**下一轮的第一步就是 rollout**（`_run_with_retries` → `run_job` →
   `run_iter_rollout`）⇒ 评估(220 局) 与 rollout(220 局) 是**同时**开跑。旧注释写的
   「rollout 与 eval 交替跑、互不预留」（`common.platform_utils.cpu_worker_slots`、
   `offline_eval.default_slots`、`run_loop` 启用日志）**与代码事实不符**：两条腿同时各开满一份
   ⇒ 超订。而超订**还不止一层**：`cpu_worker_slots()` 用的 `os.cpu_count()` 在容器里报的是
   **宿主机**的核数（224），不是 cgroup 配额（96）⇒ 单人 220（= 按 224 算出来的）本身就是
   2.3× 超订，叠加 2× 后单局墙钟从 p90≈2.6s 推到 **5s 硬顶之外** ⇒ 成批被判超时。
   顺带解释了读数形态：`rc=<仍在运行>` + 尾行只有 native 一行 = **活着的慢局**，不是卡死的局。
2. **池没有熔断/背压**（放大器）。`worker/serve_pool.ServePool` 一次超时 = ① kill worker
   ② 这一局改一次性 `spawn`（再冷启动 bun）③ `_acquire` 补位又冷启动一个 = **一次超时放大
   成三份进程**；过载时「回退越多 → 进程越多 → 越慢」是正反馈。且 `_acquire` 对新 worker 的
   `ready.wait(60s)` 会**把一个游戏线程按 60s**（远超 5s 硬顶），而看门狗在这段里什么都打不出来
   （静默四分钟的另一半成因）。
3. **回退行无法归因 + 刷屏**。`_log_fallback` 不带 `kind/label/where`，而 rollout 与 eval
   共用同一个池类 ⇒ 一屏同形行，分不出哪条腿、哪一局、现场在哪；且无节流、每条都塞一段
   200+ 字符的 `.so` 路径。
4. **核数按宿主机而不是按物理配额**（同上的另一半）。`cpu_worker_slots()` 原来只读
   `os.cpu_count()` —— 容器里它报宿主机核数（224），而 cgroup 只给 96 ⇒ `workers=220`
   本身就是从那个误读里算出来的（`max(224−4, 224×0.8)`）。所以「两条腿各开满」时真实超订是
   96 核上的 220+220 = **4.6×**，而不是「224 核上的 220+220」。修法：`effective_cores()`
   按 **min(cgroup 配额, 亲和掩码)** 定核，`os.cpu_count()` 只当最后的兜底。

### 23.2 落地

| 位置 | 改动 | 用例 |
|---|---|---|
| `remote/run_loop` | `EVAL_ALTERNATE_WAIT_SEC=300`：`_maybe_cloud_eval` 提交后**有界等本轮评估收线**再交回训练循环（超时只记一行 WARN，训练照常）——「交替」从注释假设变成代码保证；两者共用 `cpu_worker_slots()` 的口径因此才自洽 | `test_offline_eval_wiring::test_maybe_cloud_eval_waits_for_the_round_so_the_two_legs_really_alternate`、`::test_close_eval_drains_and_is_safe_when_disabled` |
| `worker/serve_pool` | **熔断**：累计回退 ≥ `max(4, workers//4)` ⇒ 停用池、不再补位、余下局直接一次性（只打一行刹车现场）；回退**详情**只留前 5 条，且**带 kind/label/where**；`_acquire` 的补位就绪等待受**本次尝试硬顶**约束（等不到就交回调用方，不再固定 60s） | `test_remote_serve_pool::test_fallback_breaker_stops_rebuilding_workers`、`::test_fallback_detail_lines_are_capped_and_carry_kind_and_where`、`::test_acquire_gives_up_within_the_game_cap_instead_of_the_ready_timeout` |
| `worker/iter_rollout` | hub 给的 `workers` 按**本机核数**夹取（旧状态只有 `MAX_WORKERS=256` 一道闸）——云机上 `220 → 92`；夹取进轮末日志；`NN_ROLLOUT_WORKERS_MAX` 可覆盖、`=0` = 不夹（实验用） | `test_remote_iter::test_rollout_workers_are_clamped_to_the_local_core_budget`、`::test_workers_cap_reads_the_container_quota_not_the_host`、`::test_workers_cap_falls_back_to_cores_on_garbage_env` |
| `common.platform_utils` | **核数改走物理数目**：`effective_cores()` = min(cgroup 配额, 亲和掩码) 优先，两者都读不到才回落 `os.cpu_count()`；`cpu_worker_slots()` 缺省用它（96 核配额 ⇒ 92，不再是 220） | `test_platform_utils_cores::test_cgroup_v2_quota_converts_to_cores`、`::test_cgroup_v1_quota_converts_to_cores`、`::test_effective_cores_takes_the_smallest_signal_then_falls_back`、`::test_cpu_worker_slots_uses_the_effective_cores` |

读数与口径：熔断阈值随池宽度走（220 宽 ⇒ 55；小池 4 条起步），熔断后 `summary()` 打
`已熔断：余下 N 局走一次性`；`disabled` 后的局**不计进 fallback**（否则计数与日志被余下几百局灌满）。

### 23.3 否决项

* **抬高 5s 硬顶**：那是用户口径「单局 >5s 肯定不正常」的落地（§8），而本案的慢局正是
  「被 2× 超订挤慢」——抬高只会让机器更久地停在超订态，且把真正的卡死也一起放过。
* **给 eval 预留核数**（`--eval-slots = cores − rollout`）：用户 2026-09-22 已明确否过；
  且按物理数目定池后 rollout 就把 96 核吃得差不多 ⇒ 预留会把 eval 挤到极少数局，等于停掉云机
  评估。真交替能同时满足两边（各自满配、互不交叠），所以选排程而不是分账。
* **把 eval 挪到另一台机器**：没有这条设施，且评估的语料/口径必须与 in-loop 同一份，
  跨机反而多一层对齐风险。

### 23.4 下次真机该看的四个读数

① 段首那行 `云机 A 层评估已启用…并发 N 局；rollout 并行 M（同一口径、互不预留，但**本轮的
评估跑完才开下一轮 rollout**，最多等 300s）`；② 每个评估轮前后各一条 `it<N> 评估落账`（它现在
应紧跟在提交轮之后、下一轮 rollout 之前）；③ 若出现 `WARN: 云机评估 it<N> 超过 300s 未收线`
⇒ 评估本身在超订/回退里，下一步看它的 `serve_pool` 计数与 `fallback_reasons`；④ rollout 轮末的
`并发夹取=…`（节点腿）与 `serve_pool: …｜已熔断…`（有熔断才出现）。

### 23.5 「本机几核」只有一个答案：口径铺满 TS / 脚本 / notebook（同日收尾）

`effective_cores()` 先在 python 侧落地，但**读核数的地方远不止 python** —— 任何一处还在用
「宿主机裸数」都是同一个 224/96 误读的孪生体。所以第二天把口径铺到所有**定并行度**的入口：

| 位置 | 原来读什么 | 现在 |
|---|---|---|
| **新增 `tools/lib/cores.ts`** | — | TS 侧镜像：`cgroupCpuQuota()`（v2 `cpu.max` / v1 cfs_quota÷period）+ `affinityCores()`（`/proc/self/status` 的 `Cpus_allowed_list`，Node/Bun 没有 `sched_getaffinity`）+ `hostLogicalCores()` 兜底；三个解析器都是纯函数，`resolveEffective()` 钉优先级 |
| `tools/lib/worker-pool.ts::physicalCores` | `os.cpus().length`（Linux）/ `sysctl hw.physicalcpu`（darwin） | 再 `min(…, effectiveCores())` —— ⇒ `defaultWorkerCount` 的下游（`eval-course-ckpt` / `export-*` / `sim-pool` / `m1-eval` / `base-loss-forensics`）在容器里不再按宿主机排 worker |
| `tools/agent/sampler-agent.ts::CPUS` | `os.cpus().length` | `effectiveCores()`（2026-09-25 当日）；**2026-10-04 起 `CPUS`（上报）/ `--workers`（并发门）统一为 `physicalCores()`**（见 §31） |
| `tools/sim/perf-cmp-rollout.ts::detectPhysicalCores` | `availableParallelism() ?? os.cpus().length` | 再 `min(…, effectiveCores())` |
| `dashboard/src/core/venv.ts::resolveTorchThreads` | `navigator.hardwareConcurrency` | `effectiveCores()`（仍 clamp 1..12） |
| `nn-training/biz/cli.py --workers` | `min(os.cpu_count() or 4, 12)` | `min(effective_cores(), 12)` |
| `tools/githook/nn-python-gate.sh` 的 `-n` | `os.cpu_count()` | `effective_cores()`（求值在 nn-training 目录内，`-S` 下 `sys.path[0]` = cwd）；`test_githook_scripts::test_gate_worker_count_scales_with_cores` 改成钉这条 |
| `ipynb/rollout.cloudflared.ipynb`（并发度单元格）、`ipynb/battle-bc.ipynb`（EVAL_WORKERS） | `os.cpu_count()` | `effective_cores()`，拉不到 common.platform_utils 时才回落 `os.cpu_count()`（兜底语义保留） |

**夹取只降不升**：裸机/Windows/macOS 上没有 cgroup 配额可读 ⇒ `effective_cores()` 就等于宿主机
核数，所有下游读数**逐位不变**（本机 16 核：`effectiveCores()==16`，与改前一致）。真机收益：
96 核配额的 Kaggle 会话上，`eval-course-ckpt` 的默认 worker 从 223 收到 92 量级，
sampler-agent 上报的 `cpus` 从 224 变 96。

**一处耦合**：dashboard 因此多消费一个仓根模块（`tools/lib/cores.ts`）⇒ 已同步
`.github/workflows/dashboard.yml` 的 paths（`dashboard/tests/ci-scope.test.ts` 会把这条边钉红）。

**用例**：`tests/effective-cores.test.ts`（10 条：v2/v1 配额解析、`Cpus_allowed_list` 区间/逗号/
垃圾格式、取小优先级、永不为 0、本机不变量 `1 ≤ effectiveCores() ≤ hostLogicalCores()`）。

> ⚠ **2026-10-03 起本表里「门禁 / worker 池」那几行改按物理核**（`physicalCores`、
> `nn-python-gate.sh` 的 `-n`、`perf-cmp-rollout` 的探测）—— 见 §23.6；**2026-10-04 起
> `sampler-agent` 的 `CPUS`/`--workers` 也改物理核**（§31）。

### 23.6 门禁 / 本地 worker 池改按**物理核数**：新增 `physical_cores()` 第二口径（2026-10-03）

> 触发：`bun test` 裸 `--parallel` 的缺省 = **逻辑核**（本机 8c/16t ⇒ 16 worker），实测把
> Windows 的提交上限顶穿（`RegisterWaitForSingleObject 1455 paging file is too small`）⇒
> worker `0x80000003` 崩 + 兄弟 worker 连环 abort，出一片**假红**（一次提交里 32 个"失败"）。
> 用户裁决：**所有门禁的并发数 = 所在机器的物理核数**。

**两类口径，按消费域分**（不再是"只有一个答案"，但每一域仍只有一个答案）：

| 口径 | 值 | 消费域 |
|---|---|---|
| `effective_cores()` / `effectiveCores()` | min(cgroup 配额, 亲和掩码) 否则 `os.cpu_count()`（**逻辑核**） | **训练运行时**：`cpu_worker_slots()`（rollout/eval 槽位）、`biz/cli.py --workers`、notebook、`dashboard/src/core/venv.ts` 的 torch 线程数 |
| **`physical_cores()` / `physicalCores()`**（新） | **min(真物理核, cgroup 配额, 亲和掩码)**，都读不到才回落 `os.cpu_count()` | **门禁与本地 worker 池**：`nn-python-gate.sh` 的 `NPROC`、`tools/task.py` / `Makefile` / CI 的 `-n`、`bun test --parallel=N`（根 + dashboard）、`forkdist --forkdist auto`、`worker-pool::defaultWorkerCount` / `gateCoreCount`、`perf-cmp-rollout`、**`sampler-agent` 的 `CPUS`/`--workers`**（2026-10-04，§31） |

- **为什么物理核**：门禁开的是「每核一个重型进程」，HT sibling 共享执行单元与 L1/L2 ——
  加 worker 只涨内存与切换（`-n12` 在这台 8c/16t 上 ≈ `-n8`：21~28s vs 24~27s，本就在噪声内），
  而 16 worker 的内存代价是**真的**（见上）。
- **探测实现**（零新依赖；venv 里没有 psutil）：Windows ctypes `GetLogicalProcessorInformationEx
  (RelationProcessorCore)`（本机实测 = 8，比 spawn 快一个数量级）/ macOS `sysctl hw.physicalcpu` /
  Linux（其余）`/proc/cpuinfo` 的 `(physical id, core id)` **唯一对**。TS 侧镜像同一套（Windows 走
  `pwsh` CIM，实测 ~1.5s ⇒ **进程内记忆化**；顺带修掉了 `perf-cmp-rollout` 内联副本里的裸 `powershell`）。
- **已知灰区**（两边 docstring 都写明）：cpuset 恰好只给 HT sibling 时会**高估**；要精确需把
  affinity 的 cpu id 与 `/sys/.../topology/{core_id,physical_package_id}` 求交，本版不做。
- **落点**：`common/platform_utils.py::{parse_cpuinfo_physical_cores,host_physical_cores,physical_cores}` ·
  `tools/lib/cores.ts::{parseProcCpuinfoPhysicalCores,hostPhysicalCores,physicalCores}`（**合并**了
  `worker-pool.ts` 里那份「名叫物理核、返回逻辑核」的副本，re-export 保值）· 两个 launcher
  `tools/run-root-tests.ts` / `dashboard/scripts/run-tests.ts`（JSON 脚本串做不了算术）·
  `nn-training/tools/nproc.py`（CI 现探核数的**真文件**入口 —— `uv run python -c` 会被 CI 路径门禁
  当成名叫 `-c` 的路径）· `gateCoreCount` 默认 4 → 物理核（`GATE_CORES` 仍是逃生口）。
- **上界**：`nn-python-gate.sh` 的 `min(核数, 12)` → `min(核数, **32**)`（只给大机器兜内存）。
- **实测（本机 8c/16t，2026-10-03）**：nn python gate 8 worker **3586 pass / 7 skip / 52s**
  （旧 12 worker ≈61s）· 根套件 `bun run check` **2365 pass / 0 fail / 62.6s**（banner `8x PARALLEL`）·
  dashboard **1305 pass / 0 fail / 19.5s**（对照：`--parallel=4` 31.8s）· **sim 打分门禁**
  8 worker **min 23.1s** vs 4 worker min 27.9s（旧注释里「4 最优」在这台机器上已不成立 ——
  那份实测是 700 局 classic 的单模块场景，整门 2100 局下 8 更快）。
- **未测（如实记）**：`defaultWorkerCount` 15→7 之后 sim 批处理工具（`m1-eval` / `export-*`）的吞吐
  —— 本工作区 `nn-training/weights` 为空，跑不起来。复核命令：
  `bun tools/sim/m1-eval.ts --stages 1-4 --seeds 1-3 --policy nn --workers 8`（对照 `--workers 4`）。

---
## §22 A 方案落地：节点侧 rollout **与**云机离线 eval 接入长驻池（`worker/serve_pool.py`）—— 1.45–1.47× / 1.19–1.39×，产物逐位不变（2026-09-23）

> 起因：§21 追证出「离线（云机自主段）三条腿全是逐局 spawn」；用户拍板走 **A 方案**（把 `--serve`
> 长驻协议接进节点侧执行器），随后点名「云机离线 eval 也要池化」。本条 = 落地记录：改了什么、
> 实测多少、踩到哪几个坑。
>
> **两条腿都吃到了**：rollout（kind=iter + kind=run）**1.45–1.47×**（§22.2）、云机离线 eval
> **1.19–1.39×**（随每 lane 局数，§22.5）；两边的产物对拍都是**逐位/逐字段相同**。

### 22.1 改了什么

| 位置 | 内容 |
|---|---|
| **新增 `nn-training/worker/serve_pool.py`** | 节点侧池：协议与 `tools/sim/serve-loop.ts` **逐字对齐**（`__SERVE_READY__`/`__SERVE_OK__`/`__SERVE_ERR__`，stdin 一行 = 一局 argv 的 JSON **数组且不含入口路径**） |
| `worker/iter_rollout.py` | **rollout 腿**：`run_iter_rollout` 建池（每 job 一个）→ `_run_one_game_with_retries` **先试池**、任何不确定立刻回退原本的逐局 `Popen`；轮末打一行 `serve_pool:` 汇总 |
| `remote/offline_eval.py` + `biz/eval_local.py` | **云机离线 eval 腿**（同一份池，另一种消费方式）：`run_cloud_eval` 每轮建池 → 交给每局的 `run_local_eval_game` → 池里跑成就用它的输出行拼一个 `CompletedProcess`（该腿只把 stdout 当**失败尾巴**用，不需要逐局日志文件）；轮末 `finally` 关池 |
| 开关 / 白名单 | `NN_SERVE_POOL=0` 整轮退回旧行为；`SERVE_CAPABLE_SCRIPTS`（= `sampler-agent.ts::PERSIST_SERVE_ENTRIES` 的节点侧镜像）外的脚本**连池都不建** |
| wire 形状 | **零改动**：池的计数只进节点本地返回字典（`out["serve_pool"]`），不进 `report` ⇒ hub 侧不需要任何改动、不可能因此拒收 job |
| 复用粒度 | rollout = **一个 job = 一个权重版本**；eval = **一轮评估**（两个 `finally` 都关池）。权重在池里**不需要作 key**：每局的 `--weights` 在 `main(argv)` 里逐局重读 ⇒ agent 侧那套 key（含 wver）匹配在这里天然不需要，也没有「槽位重建」 |
| 诊断口径 | worker 的 stdout 是混流（所有局的日志挤一条），池**按任务收集、落回该局自己的 `w{i}/rollout.log`** —— 看门狗的超时行与 `_first_rollout_log_tail` 的诊断口径一字不变 |

回退路径共 6 种（`no-slot` / `write-failed` / `no-stdin` / `err` / `dead` / `timeout`），**两条腿全部照此退回自己的
一次性 `Popen`**：池只可能让这一局更快，**不可能把它变失败**（「只慢不错、绝不丢局」）。协议只有一个入口
`_submit`，rollout 用 `try_pool`（顺手把该局 stdout 落回 `w{i}/rollout.log`）、eval 用 `try_capture`（行交回调用方）。

### 22.2 实测（win32-x64 · Ryzen 7 5800H 16 线程 · 真 bun + 真导出器 + 真权重）

口径：`stage 0`、`seeds 0..N-1`、`max-ticks 12900`、`hard`、`lives=1`、**workers=8**、
`ts_dir` = 仓根、权重 = `bc-c4-v3.it1`；每档 **spawn / pool 交替跑两轮**（`bun` 臂 = `NN_SERVE_POOL=0`）。

| 局数 | 每 lane 局数 | spawn（两轮） | pool（两轮） | 倍率 |
|---|---|---|---|---|
| 8 | 1 | 1.054 / 1.043 s | 0.923 / 0.951 s | 1.10–1.14× |
| 16 | 2 | 2.111 / 2.119 s | 1.734 / 1.762 s | 1.20–1.22× |
| 32 | 4 | 4.174 / 4.046 s | 2.839 / 2.845 s | 1.42–1.47× |
| **328（生产形态）** | **41** | **37.791 / 38.209 s** | **25.644 / 26.298 s** | **1.45–1.47×** |

* **复跑离散度（要引用就得带这个）**：同一份入库台架（`tools/perf/bench-iter-pool.py`）
  在门禁刚跑完（机器有背景负载）时全套重跑一遍：8 局 **1.02–1.03×** · 16 局 **1.19–1.25×** ·
  32 局 **1.36–1.37×** ⇒ 4 局/lane 的比值实际在 **1.36–1.47×** 之间漂，1 局/lane 的“+10%”落回 ≈1.0 ——
  即**无复用时的差值是噪声**，有复用后的增益真实且稳定。
* **逐位中性**：四个档的两臂 `data_fp` 完全相同（`f777d15b…` / `44e88f13…` / `624bafc2…` / `594331a0…`），
  `totalTicks` 也全等（12686 / 27153 / 58328 / 553437）⇒ 池不改语义，纯提速。
* pool 臂的 `spawned` 恒为 **8**（=workers）、`served` = 局数、`fallback=0`、`killed=0`。
* **规律**：收益 ∝ 每 lane 局数 —— 每 lane 只省一次「冷启动 + 每局重启」，所以 1 局/lane 时两臂工作量相同
  （≈1.0–1.14×，噪声）、2 局/lane 起单调拉开（1.19–1.25×）、4 局/lane 约 1.4×。生产一轮是 41 局/lane ⇒ 吃满。
* 与 §20 的 1.59× 不矛盾：那条是**单局更长**（满 12900 tick）的训练机口径；本条这些局平均只 ~1700 tick，
  单局越短、冷启动占比越高，池的**绝对**收益越大但两臂比值反而被「spawn 臂的固定成本本来就少」压住。

### 22.3 实测抓到的两个坑（都已修，都写进代码注释）

| # | 现象 | 根因 | 修法 |
|---|---|---|---|
| ① | 真 bun 端到端跑通、但 `served=0 / fallback=1(err)` —— **池白建**，全靠回退撑住 | worker 的 cwd 是 **TS 代码根**，而 `--out`/`--weights` 是**相对 job 目录**的；池直接送原始 argv ⇒ worker 拿着错的权重路径报错 | 池送 `_exec_argv(argv, job_dir)`（与一次性路径**同一条**绝化规则）。抓到它的是 `test_remote_iter_real_bun` 新加的 `served==1` 断言 —— **协议漂移的哨兵**（池失败只回落不报错，没这条断言就永远发现不了） |
| ② | 8 局的轮上池**反而慢**（0.79–0.86×） | `start()` 串行等 8 个 worker 就绪 ⇒ 8 次冷启动排成一行；而逐局 spawn 臂的冷启动是彼此并发的 | `start()` 改成**并发起**（先全部 `Popen`、再统一等就绪，就绪上限整批共用）⇒ 8 局轮变 1.10× |

**教训**：冷启动是可并行的资源，**永远不要串行化它**；以及「池接上了」本身需要一条断言，
否则性能特性会静默消失（回落路径太快、太安静）。

### 22.4 测试

* 新增 `nn-training/tests/worker/test_remote_serve_pool.py`（**23 用例**，池本体）：复用（`spawned` 不随局数涨 + 日志 pid 一致）/ 日志隔离（每局日志只含自己）/ `try_capture`（行交回、**不落盘**）/ 三类回退（ERR、进程死掉、硬顶超时）/ 白名单与开关（两条腿共用 `make_pool`）/ 同名脚本拒绝 / 端到端接线（同一批 shard + 报告 + 计数诚实）/ 开关退回旧行为 / 混脚本不建池。
* 新增 `nn-training/tests/remote/test_offline_eval_pool.py`（**8 用例**，eval 腿）：接线（一轮一池、每局拿到同一个池、`min(slots, 局数)` 上限、轮末关池且异常路径不漏关、池起不来则整轮一次性）+ 执行面（池优先时**绝不** spawn、池拒绝则回退且返回值形状不变、不传池时行为与加池前相同、`wver` 口径不变）。
* `tests/worker/test_remote_iter_real_bun.py` 补 `served == 1`（全仓唯一「真 bun + 真导出器」走池的路径）、`tests/worker/test_eval_local_capture.py` 补「池优先于一次性」的源码顺序断言。
* `tests/remote/test_offline_eval_cloud.py` 加 autouse fixture 关池（那一层的假执行器让池无意义；接线由上面那个新文件验）。
* 门禁：`bash tools/githook/nn-python-gate.sh` 绿（ruff + mypy + **2217 passed**）。

### 22.5 云机离线 eval 腿（同日落地，用户点名）

**接法**：§21 列出的三个差异点各自有了归属，没有一个是「照抄」能过的：

| 差异点 | 处理 |
|---|---|
| ① 那条路走 `run_eval_runner_capture`（**捕获** stdout/stderr） | 池新增 `try_capture`：成功把行**交回调用方**（不落盘），`run_local_eval_game` 用它拼一个 `CompletedProcess(cmd, 0, "\n".join(lines), "")` ⇒ 下游（`rc != 0` 判定、失败尾巴）一字不改 |
| ② 权重快照每轮变 | **不需要 key**：`--weights` 在导出器的 `main(argv)` 里逐局重读（池本就是「一个任务一局」）。池的生命周期 = **一轮评估**（`run_cloud_eval` 建/关），换轮自然换权重 |
| ③ 重试在外层（`offline_eval` 的 attempt 循环） | 池只保证「**要么服务、要么立刻回退**」，失败语义全归调用方：池回退后 `run_local_eval_game` 当场走一次性 `run_eval_runner_capture`（硬顶/告警口径同一份 `game_watch`，`kind="eval"`）⇒ 与池不存在时逐字相同 |

**实测**（win32-x64 / 真 bun + 真导出器 + 真权重 / workers=12 / max-ticks 12900 / 3 关 × seeds）：

| 局数 | 每 lane | spawn（两轮） | pool（两轮） | 倍率 | 产物 |
|---|---|---|---|---|---|
| 24 | 2 | 4.115 / 4.199 s | 3.459 / 3.300 s | **1.19–1.27×** | 逐字段相同 |
| 48 | 4 | 8.325 / 8.462 s | 6.061 / 6.098 s | **1.37–1.39×** | 逐字段相同 |

「逐字段相同」= 逐局 `_eval_report.json` 全部字段（`elapsedSec` 除外）+ `ticks` 两臂完全一致
（每臂 `served` = 局数、`spawned` = workers、`fallback=0`）。**台架**：`tools/perf/bench-eval-pool.py`。

**密度决定收益**（与 rollout 同律）：云机这一腿的并发面很宽（`cpu_worker_slots()`：8 核→6、
16 核→12、96 vCPU 的 Kaggle TPU 会话→92），而一轮 A 层语料是 `关数 × eval_games_per_stage`
（典型 100 局）⇒ 96 vCPU 会话上约 1 局/lane，**基本持平（≈1.0）**；本地/中等节点 8 局/lane 则 1.19–1.39×。
两个因此必须做的保守化：

* **池上限取 `min(slots, 本轮局数)`**（否则 92 slots + 8 局的轮会为 8 局预热 92 个进程）；
* 池**每轮建、轮末关**（不把常驻进程留到段末）——下一轮冷启动一轮只付一次，且 `close()` 幂等（
  内层 `finally` 已关过就是空操作），`run_cloud_eval` 的多条 `return out` 出口都不会漏。

**第三个坑（真机实测才暴露）**：`run_local_eval_game` 的 `cmd[0]` 是 **bun**，而池的任务口径与
iter 腿一致（argv 以**导出器脚本**开头）⇒ 送 `cmd[1:]`。送错的症状是最难查的那种：
池静默拒绝（`not-ours`）、一局都没服务、两臂看起来一样快（首轮实测 1.000×，`served=0`）。
⇒ 再一次印证：**「池真接上了」需要断言**（`tests/remote/test_offline_eval_pool.py` 钉 `try_capture` 的入参，
`tests/worker/test_remote_iter_real_bun.py` 钉真 bun 路径的 `served==1`）。

### 22.6 复跑

```bash
# rollout 腿 A/B（真 bun + 真导出器；交替两轮，逐档给倍率 + data_fp 对拍）
bash tools/githook/nn-py-safe.sh tools/perf/bench-iter-pool.py        # 默认 8,16,32
NN_BENCH_GAMES=328 bash tools/githook/nn-py-safe.sh tools/perf/bench-iter-pool.py
# eval 腿 A/B（同一台机器同一套纪律；EV_BENCH_* 调口径）
bash tools/githook/nn-py-safe.sh tools/perf/bench-eval-pool.py        # 3 关 × 8 种子
EV_BENCH_SEEDS=0,1,...,15 bash tools/githook/nn-py-safe.sh tools/perf/bench-eval-pool.py
# 关池（两条腿一起回到旧行为，随时可回退）
NN_SERVE_POOL=0 <原来那条命令>
# 单测（池本体 + 两条腿的接线）
bash tools/githook/nn-py-safe.sh -m pytest nn-training/tests/worker/test_remote_serve_pool.py \
  nn-training/tests/remote/test_offline_eval_pool.py -q
```

---
## §21 离线模式（云机自主段）**没有**长驻池：rollout/eval 都是逐局新建进程（2026-09-23 代码追证）

> **后续（§22）**：本条的 **(A) 方案已落地，且 rollout 与 eval 两条腿都入池** ——
> rollout（kind=iter + kind=run）实测 **1.45–1.47×**（§22.2）、云机离线 eval **1.19–1.39×**（§22.5）；
> 本表三行的「❌」自本条起作废。

> 起因：§20 量到「池 vs 逐局直开 = 1.59×」，那**离线（云机）模式**吃到这笔了吗？——**没有**。
> 三条腿全部逐局 spawn，长驻池只存在于 sampler-agent 的 `/v1/task` 路径上。

**证据链**（每个入口都读过实现）：

| 腿 | 入口 | 执行方式 | 池？ |
|---|---|---|---|
| 逐轮上云（kind=iter） | `remote/worker.py:2236` | `worker/iter_rollout.py::run_iter_rollout` → **逐局 `subprocess.Popen([bun, export-rl-rollout.ts, …])`**（线程池控并发，:202） | ❌ |
| 半离线整段 / 全离线包（kind=run） | `remote/plan_run.py`（模块 docstring：每轮合一个与 kind=iter **逐字段同构**的 job 再喂回 `run_job`；CLI/入口在 `remote/run_loop.py`） | 同上（走的就是同一条 iter 路径） | ❌ |
| 云机离线 eval | `remote/offline_eval.py` → `biz/eval_local.py::run_local_eval_game` | 逐局 Popen `bun export-eval-game.ts`（:596–630 组 cmd + `game_watch`） | ❌ |

* **池只存在于 `tools/agent/sampler-agent.ts`**（`persistPool` + `PERSIST_SERVE_ENTRIES` 里的 `--serve` 常驻进程），
  而它只在 **hub/agent 的 `/v1/task` 认领路径**（`common.distribution.fetch_task`）上被用到。离线包/半离线段
  **不启动 agent**（`nn-training/**` 里 `sampler-agent` 只出现在注释里）⇒ 那条路永远拿不到池。
* 池的**复用粒度 = 一次权重版本内**：`persistPool` 按 `key`（含 wver/argv）匹配，换 wver 后旧槽位被丢弃
  （`sampler-agent.ts:828–831`）⇒ 每轮（新 wver）每槽重起一次、轮内所有局复用 —— §20 的 1.59× 正是这个口径。
* **代价（实测口径）**：rollout 腿 = §20 的 **1.59×**（PC 19.60 → 12.12 s / 100 局 8 并发；手机 2165 → 3435 局/h 同值）。
  对**整轮**的影响 = 由 rollout 占轮时比例决定，**不是** 1.59× 全量。
* **要吃到这条路只有两种改法（都要立项，不是顺手改）**：
  - **(A) 把 `--serve` 长驻协议接进 `iter_rollout.py`**：TS 侧已就绪（`tools/sim/serve-loop.ts`；rl/eval/goal/intent
    四个导出器都支持，agent 池用的就是它），改动集中在 Python 侧的进程管理与**权重切换时的槽位重建**；
  - **(B) 离线包里起本地 sampler-agent**，让 rollout/eval 走同一 `/v1/task` 协议（复用面最广，但要在 plan 里
    重新论证离线包的「自包含」边界：agent 是本地进程，协议不出网）。

---
## §20 本机（self）100 局三口径对照：**长驻池 vs 每局直开 = 1.59×**；池的价值 = 免去每局 spawn（2026-09-23）

> 问题：同一台机器、同样 8 并发、同样 100 局，**经过 sampler-agent（长驻池）** 与 **直接开导出器** 各是多少？
> 结论：**agent 11.88–12.35 s vs 每局直开 19.60 s ⇒ 1.59×**，而 vs 「批化直开」只差 ~5%
> ⇒ **池的收益全部来自「不再每局新建进程」**。

**口径**（三者完全相同：同权重、`stage 0`、`seeds 0-99`、`max-ticks 12900`、`hard`、`lives=1`、并发 8、PC = Ryzen 7 5800H 16 线程；
每个口径都校验了 `_rl_report.json` 里 `games` 求和 = 100、`totalTicks` 合计 = **272675**）：

| 口径 | 100 局墙钟 | 吞吐 | 每局 ms（mean / p50 / p90 / max） |
|---|---|---|---|
| **A 经 agent（长驻池，`tools/perf/agent-bench.ts`）** | **11.88 / 12.35 s**（两轮） | **30306 / 29139 局/h** | 913 / **866** / 1562 / 1871（rep2） |
| B2 直开 · 每进程连续 12-13 局（批化，**仅诊断口径**） | 12.60 s | 28508 局/h | 846 / 856 / 925 / 925 |
| B1 直开 · **每局一个进程**（池前训练栈口径） | **19.60 s** | 18343 局/h | 1304 / 1277 / 1938 / 2193 |

* **A ÷ B1 = 1.59×**（19.60 / 12.12 平均）；**A ÷ B2 = 1.05×**。
* 分解：B1 每局比 A 多花 **~0.41 s**（p50 1277 → 866 ms）= bun 启动 + 模块加载 + 首用 attestation×3 + 权重加载
  —— 在 8 条 lane 上就是 100 局 × 0.41 s ÷ 8 = **5.1 s**，正好是 19.60 − 12.12 的差。
* ⚠ **B2 不是可部署选项**：hub 用 `worker/cmd.build_rollout_cmd` **逐局一条 argv**（`worker/iter_rollout.py` 也是），
  批化只是用来把「池」与「批化」两个效应分开。两者都能干掉 per-game spawn ⇒ **池的独立价值很小（~5%）**，
  真正值钱的是「别每局新起进程」（~1.6×）。
* 手机侧同口径（均为 8 并发、100 局）：**逐局直开 13.30 s / 8 局 = 2165 局/h**（§18 并发实验）
  对**池 104.80 s / 100 局 = 3435 局/h** ⇒ **1.59×**，与 PC 同值。
  ⇒ **arm64/小设备节点不要跑「每局 spawn」的路径**（如 `worker/iter_rollout.py` 那种逐局 spawn）：
  它把启动成本按局重付，而 §19 的 hub/agent 路径没这一项。
* ⚠ **本节曾写过一条错的手机推论**（「池在手机上 ≈2.1–2.3×」）：那是拿「8 进程各跑 1 局」的单局延迟
  （12.2–13.1 s，含 8 个启动同时抢 CPU）去比池的**稳态** p50（5.77 s）—— 两种结构不可比。
  正确口径按时长除局数（已改成上面的 2165 → 3435 局/h）。
* 新工具：`tools/perf/direct-bench.sh <spawn|batch> <并发> <局数> <标签>`（直开口径，自带产物校验）。
* **踩过的坑（写进工具纪律）**：第一版脚本 `cd "$(dirname "$0")/.."` 少退一层（脚本在 `tools/perf/` 下）
  ⇒ cwd 变成 `tools/`，100 次启动全部因找不到入口而秒退，却打出了「**8.6 s / 41643 局/h**」的漂亮数字。
  ⇒ 长任务的度量脚本**必须校验产物**（本脚本：report 里 `games` 求和 ≠ 期望值 或 有非零退出 ⇒ 响亮失败退出），
  否则「快速失败」会伪装成「性能突破」。

---
## §19 真实训练路径下的节点吞吐实测（sampler-agent 100 局 · PC 驱动）：**8.2–8.9×**，修正 §18 的「4–5×」（2026-09-23）

> §18 量的是**单进程直跑**（4.2×）—— 只覆盖了 ISA 那一层；本节把**机器宽度与并发**也加进来
> （真实 HTTP 协议 + 常驻池 + 各自 worker 数），得到训练栈真正会看到的数字：**8.5×**。
> 两节都对，量的不是同一件事 —— **引用节点产能请用本节**。

**方法**：手机上拉真 agent（`bun tools/agent/sampler-agent.ts --port 8443 --workers N`，proot 会话内常驻）；
PC 侧新驱动 **`tools/perf/agent-bench.ts`** 走训练栈同一协议：
`POST /v1/weights`（gzip 体 + `x-weights-sha256` = 未压缩 sha）→ 并发
`GET /v1/task?iterId&wver&stage&seed&maxTicks&difficulty&livesOverride`（sync 直回整包；自动 strip 保活空格 + `unpackContainer` 校验）。
同一份权重（wver `46e6285876a2…`）、同一批 `(stage 0, seed 0-99)`、同 `max-ticks 12900`、同 `difficulty hard`。

| 机器 | workers | 100 局墙钟 | 吞吐 | 单局 mean / p50 / p90 / max |
|---|---|---|---|---|
| PC（Ryzen 7 5800H · 16 线程） | 8 | **12.35 s** | **29139 局/h** | 0.95 / 0.91 / 1.64 / 2.00 s |
| 手机（SD865 · 8 线程 big.LITTLE） | 8 | 104.80 s | 3435 局/h | 8.23 / 5.77 / 12.14 / 40.92 s |
| 手机 | **6** | **101.26 s** | **3555 局/h** ← 吞吐最优 | 5.93 / 4.34 / 9.67 / 30.13 s |
| 手机 | 4 | 109.96 s | 3274 局/h | 4.31 / 3.77 / 6.81 / 24.65 s |

* **吞吐比 8.2×（手机最优 6w 对 PC 8w）～ 8.5×（8w 对 8w）**；8w 对 8w 的单局延迟比 **8.7×**。
  ⇒ **用户的「一个数量级」在真实路径上成立**（§18 的 4.2× 只是 ISA 那一半）。
* **分解 = ISA 4×（§14/§15）× 机器宽度 ~2.1×**（16 线程全大核 vs 8 线程里只 1 个大核）。
* **并发档位（每档两轮 100 局，交替跑）**：

  | 手机 workers | 墙钟 rep1 / rep2 | 吞吐 rep1 / rep2 | p50 | p90 | max |
  |---|---|---|---|---|---|
  | 4 | 109.96 / 112.67 s | 3274 / **3195** 局/h | 3.77 / 3.79 s | 6.81 / 6.67 s | 24.7 / 26.1 s |
  | **6** | **101.26 / 103.30 s** | **3555 / 3485** 局/h | 4.34 / 4.45 s | 9.67 / 9.05 s | 30.1 / 38.0 s |
  | 8 | 104.80 / 113.87 s | 3435 / **3162** 局/h | 5.77 / 6.31 s | 12.14 / 13.37 s | 40.9 / 44.3 s |

  ⇒ 重复后**吞吐排序稳定：6 > 8 ≈ 4**（6 对 4 两轮都 +9%；6 对 8 为 +3.5% / +10%），
  而**延迟排序单调：4 < 6 < 8**（p90 6.7 / 9.1 / 13.4 s）；`rep` 内部离散：4 = 2.5% · 6 = 2.0% · **8 = 8.7%**
  （8 worker 的离散度也最大——小核被抢得最凶）。
* **结论（手机上该开几个 worker）**：**6** —— 吞吐最优（两轮一致）、且正好等于 python 侧
  `cpu_worker_slots(8) = 6`（`common/platform_utils.py` 无需改）；**8 是双输**（吞吐无优势、延迟与离散度最差）。
  只有**在乎单局延迟**（eval、以及 `common/game_watch.py` 那个 5s 首轮硬顶，见下）时才降到 **4**
  （p90 6.7 s vs 9.1 s，代价 ≈9% 吞吐）。
* ⚠ **要核对的旋钮（本次未直接复现，但数摆着）**：`common/game_watch.py` 的单局看门狗
  首次尝试硬顶 **5s**（重试放宽 ×4 = 20s，最多 3 次）——手机上 8w 的 **p50 已经是 5.77 s**
  ⇒ 走**节点侧逐局 spawn** 的路径（`worker/iter_rollout.py`，以及 eval 的 `--eval-game-timeout-sec`）时
  会大量「首轮被砍→重跑」；而 hub/agent 路径（本节测的）trainer 只是等 HTTP，不受该硬顶影响。
  建议：arm64/手机节点跑 iter/eval 时显式给 `--remote-iter-game-timeout`（给 ≥ 60s）并同步 eval 那一侧。
* **跨平台确定性**：四种配置（含两端）`总 tick` 全部 **272675**，`unpack 失败=0`、`503 重试=0`
  ⇒ HTTP 通道 + 常驻池不改语义，节点 shard 可被 PC 侧正常 unpack。
* **常驻池确实生效**：agent 日志 `[sampler-agent] persist worker spawned (export-rl-rollout.ts)` ×N
  （每槽惰性拉起、之后复用）⇒ §4.6 的固定成本收益在这条路径上真的拿到了。
* **顺带实证 §17**：手机 codeHash `def22c1d…`（提交 `3c16255`）vs PC `7d3704…`（同一提交 + 本批把
  `conv-optimize.plan.md` 移出 `src/nn/`）⇒ 「`src/nn/` 下**增删任何文件**（含 `.md`）都改 codeHash」。

**复跑**：`tools/perf/phone-agent.sh`（手机侧起停，需在长驻 proot 会话内——`proot --kill-on-exit` ⇒ 会话结束即杀）
+ `tools/perf/agent-bench.ts`（PC 侧驱动，参数见文件头）；手机侧记得
`bash /tmp/phone-agent.sh start 6 8443`，PC 侧 `--url http://<手机IP>:8443 --key $(cat agent.auth)`。

---
## §18 Android(arm64 · big.LITTLE) 上的 rollout 究竟慢多少：**实测量 4–5×**，不是 10×（adb 直驱分解，2026-09-23）

> 起因：用户报告「Android 上 rollout 一局比 self/mac 慢一个数量级」。用 **adb 直驱**（Redmi K30 Pro ·
> SD865 = 4×1.8G 小核 + 1×2.4G 大核 · Android + proot/Ubuntu · bun 1.4.2）复现并逐层分解。
> **结论先行**：同一命令 / 同一权重 / 同一 (stage, seed) 下，手机只是 PC（Ryzen 7 5800H · 16 线程）的
> **4.2×**（单局）与 **4.8×**（8 并发摊薄吞吐）—— **native 路径上不存在 10× 异常**，
> 且无热降频、无钉核收益、无 proot 现象级开销。能凑出「一个数量级」的只有两种**不同口径的比法**（见下）。
>
> ⚠ **口径修正（同日紧接补测）**：本节是**单进程直跑**口径，只含 **ISA** 那一层。真实训练路径
> （HTTP + 常驻池 + **各自 worker 数**）实测是 **8.2–8.9×** ⇒ 见 **§19**（含 4/6/8 worker 的吞吐与延迟表）。
> **引用节点产能用 §19**；本节用来回答「慢在哪一段」。

### 复现（与 PC 逐字相同的命令；两边的 `[OK]` 行逐字段相同 ⇒ 工作量相同）

```bash
bun tools/sim/export-rl-rollout.ts --weights <x20-noexplore.it181> --out /tmp/ro-ph \
  --stages 0 --seeds 0-3 --difficulty hard --lives-override 1 --max-ticks 12900
```

| | 4 局批（14318 ticks / 1433 决策） | 扣启动后每决策 |
|---|---|---|
| PC（win32-x64 · 16 线程） | **2.615 s** | **1.68 ms** |
| 手机（8 线程 big.LITTLE） | **10.83–11.30 s** | **7.06 ms** |
| 比值 | **4.2×** | **4.2×** |

* 进程启动（`--max-ticks 1`）：PC **0.203 s** / 手机 **0.715 s**（bun 启动 + 首用 attestation×3 + proot）。
* 每决策 **7.06 ms（手机） vs 内核单独 6.4 ms（§14）** ⇒ 内核占 91%，与 x64 侧的 95% 同构
  ⇒ **慢的全部是内核**，不是 JS/编码/仿真/GC。
* 反证三条：**热降频**（3 连跑 10.96 / 10.82 / 11.01 s，平的）· **钉大核**（`taskset -c 7` 11.10 s，无改善）·
  **调度迁移**（10.8–11.3 s 区间稳定）。

### 三条后端链在两侧的真实代价（1 局 · max-ticks 2000 · 200 决策 · 含启动）

| 后端 | PC | 手机 | 手机/PC | 每决策（扣启动）PC → 手机 |
|---|---|---|---|---|
| **native** | 0.614 s | 2.350 s | **3.8×** | 2.06 → 8.18 ms |
| wasm | 0.919 s | 2.438 s | 2.7× | 3.58 → 8.62 ms |
| **ts（兼底）** | 9.557 s | **23.795 s** | 2.5× | 46.8 → **115.4 ms** |

* ⚠ **手机上的 native 只比 wasm 快 ~5%**（1.64 s vs 1.72 s 工作量），而 **TS 兼底比 native 慢 10.1×**。
  ⇒ 「手机慢一个数量级」这个读数**只可能来自 TS 兼底**（或下面说的口径混比），**不可能是 native 路径**。
* **第一诊断动作**：看 shard manifest 的 `"feat"`（或日志里 `[conv-wasm] 加载失败，回退 TS 特征路径`）。
  `ts` ⇒ 10× 悬崖（产物没到位）· `wasm` ⇒ 只 +5%，可接受 · `native` ⇒ **无异常，慢的是 ISA**。

### 并发：big.LITTLE 的代价在「单局延迟」，不在吞吐（8 线程手机 vs 16 线程 PC）

| 并发 N（各 1 局 · seed0） | PC 每 worker 墙钟 | 手机 每 worker 墙钟 | PC 摊薄 ms/局 | 手机 摊薄 ms/局 |
|---|---|---|---|---|
| 1 | 1.08 s | 4.31 s | 1289 | 4548 |
| 4 | 1.38–1.46 s | 6.05–7.57 s | **435** | 1938 |
| 8 | 2.19–2.42 s | **12.2–13.1 s** | **348** | **1662** |

* 手机 8 并发时**单局延迟 3.0×**（4.31 → 12.9 s）——8 个进程里有 4 个落在 1.8 GHz 小核上；
  但**吞吐仍在涨**（1662 ms/局 @8 vs 4548 @1）⇒ 现行口径 `max(cores−4, cores×0.8)`（8 核 → 6 worker）
  对**吞吐**是对的，只是把**单局延迟**放大了。
* ⇒ **「一局慢一个数量级」极可能是两种口径混比**：手机在**自有 worker 数**下的单局延迟（~12.9 s）
  对比 mac/PC **闲置时单局**（~1.1 s）= **11.9×**。**同口径比是 4–5×**；吞吐口径（同并发摊薄）**4.8×**。

### 结论与可行动项

1. **arm64 节点的慢是 ISA 决定的**（§14 / §15：FP-op 受限 · 内核 3.9×），**不是 Android / proot / bun 的锅**。
2. **排课按 4–5× 折算**（吞吐），不按 10×；也**不要**把 x64 的内核提速算到 arm64 头上（§14）。
3. **部署体检先看 `feat`**：若是 `ts`，问题不是「手机慢」而是**产物没到位**（10× 悬崖）
   —— 先修分发再加机器；`wasm` 只 +5%。
4. **arm64 上 native 只比 wasm 快 ~5%** ⇒ 想简化 arm64 产物分发（省掉 `.so` + attestation）时，
   纯 wasm 是可接受的降级；**x64 则不行**（内核口径 native 比 wasm 快 2.2×，实测口径 1.7×）。

**adb 直驱的三个招式**（本次用到的，可复用）：`export MSYS_NO_PATHCONV=1` → 载荷推 `/data/local/tmp`
（Termux uid 读不到 `/sdcard`）→ `adb shell "run-as com.termux sh -c 'cp … <rootfs>/tmp/'"` 到 rootfs →
`run-as com.termux sh <run.sh>`，run.sh 里 `PATH=$PREFIX/bin:/system/bin proot-distro login ubuntu -- bash -lc "…"`
（`proot-distro` 需要显式 PATH，否则谎报「proot utility does not exist」）。这四个封装好的脚本已入
`tools/perf/phone-{run,roll2,par,eng}.sh`（`tools/perf/**` 不在 codehash 集里，不会惊动节点）：
`phone-run.sh "<容器内命令>"` · `phone-roll2.sh <标签> <max-ticks> <taskset 前缀>` ·
`phone-par.sh <N> <每进程局数> <标签>` · `phone-eng.sh <标签> <native|wasm|ts>`。

---
## §17 计划文档移出 codehash 集：`src/nn/conv/conv-optimize.plan.md` → `plan/conv-optimize.plan.md`（2026-09-23）

> **教训（值得下个 agent 记住）**：`tools/agent/codehash-files.txt` 收了**目录** `src/nn/`，而 F3 噪声过滤
> 只排除隐藏项 / `__pycache__` / `node_modules` / `.pyc .orig .rej .bak .tmp .log .swp` / `~` 结尾
> —— **`.md` 不在排除之列** ⇒ 放进 `src/nn/**` 的**任何文档改动都会改 codeHash ⇒ 触发一次节点升级波**
>（`docs/nn.progress.md` 记的「reorg 那次有意不碰它」就是这个原因）。实施计划 / 调研 / 台架属于
> `plan/**` · `docs/**` · `tools/perf/**`（都不在 codehash 集里）。

* 动作：文件系统 `mv`（**不是** `git mv`，`AGENTS §0.1` #2）⇒ `plan/conv-optimize.plan.md`；
  正文一字未动，只改了它自述的现址与顶部状态块里那条「旧号 §140–§142」的指向。
* 顺带解掉一处旧号例外：该文档内部的 `docs/nn.progress.md §140–§142` 现重写为 `docs/nn/runtime-opt.md` §9–§11
  ⇒ `docs/nn.progress.md`「旧号引用清理范围」第 3 条已标为**已解决**。
* 代价：从 codeHash 集里**移走**一个文件同样改一次哈希 ⇒ 本批仍会有**一次**升级波；此后改这份计划不再触发。
* 适用边界：`src/**` 只放**运行时语义**的东西（内核源码、适配器、分发矩阵）；文档与实验台架一律在外。
* 残留：`tools/agent/sampler-agent.ts:773` 的注释仍写旧路径 —— **故意不动**（该文件在 codehash 集内，
  改注释同样触发升级波；同 `docs/nn.progress.md` 里 `§126` 先例）。`tools/perf/conv-ab.ts` 不在集内，已改。

---
## §16 darwin-x64 实机计时：native **1.408×**（平台表补最后一格）（2026-09-23）

> 补齐 §9 / `conv-optimize.plan.md` §11.2 平台表的最后一个 x64 组合。**用户实机读数（macOS x64）**：
> `native speedup = 1.408×`（即 `tools/perf/conv-ab.ts` 的 `[native] … speedup=` 行）。

| 平台 | native（内核单函数） | wasm（同源 wasm32 目标） |
|---|---|---|
| win32-x64 | 1.38–1.46× | 1.67–1.71× |
| **darwin-x64** | **1.408×**（本次） | 未测 |
| linux-x64（WSL2） | 1.55–1.59× | 1.67–1.71× |
| linux-arm64（K30 Pro · proot） | **≈1.05×** | 1.28–1.30× |

* **读法：决定倍率的是 ISA 家族，不是操作系统 / 工具链。** 三个 **x64** 平台落在同一带
  （1.408 / 1.55 / 1.41），唯一掉到 ≈1.05 的是 **arm64（NEON）** —— 与 §15 的机制结论一致
  （x64 是**取数端口**受限 ⇒ 少取数的平铺重排值 40–60%；arm64 是 **FP-op** 受限 ⇒ 同样重排只值 ~5%）。
  ⇒ 后续评估这批内核优化**只需按 ISA 分（x64 / arm64）**，不必按 OS 分（darwin/win32/linux 同族同结论）。
* 口径：这是**内核单函数**（一次 `cf_student_features`）倍率，不是端到端 —— 端到端见 §12（win32 生产形态 1.48×）。
* 两个待澄清点（不影响上面读法，只影响可引用性）：① 若这台是 **Apple Silicon 上跑 x64 bun（Rosetta）**，
  那就是模拟层口径，不能代表真 Intel Mac；② 本次只记了倍率，没记 `old= / new= ms`。
  复跑一条命令即可补齐：`bun tools/perf/conv-ab.ts 80 5`
  （要与**历史 prebuilt（入库产物）**而非现编旧源对比：`CONV_AB_OLD_LIB=<旧 darwin-x64 dylib> bun tools/perf/conv-ab.ts 80 5`）。

---
## §15 arm64 逐阶段归因：那 6.4 ms 花在哪、以及**为什么四项不迁移**（`tools/perf/kernel-phases.ts`，conv-optimize.plan.md §11.6，2026-09-23）

> 承接 §14：既然四项在 arm64 上只值 ≈5%，就要回答「时间花在哪」与「为什么 x64 的 +44% 不迁移」。
> 一句话：**arm64 已贴着自己机器的 FP 吞吐上限（61–69%）**，x64 的短板是**取数端口** ⇒
> 「少取数」的重排在 arm64 上**没有瓶颈可治**。

**方法（新台架，已入库）**：`tools/perf/kernel-phases.ts` 把计时插桩（aarch64 `cntvct_el0` 19.2 MHz / x86 `rdtsc`）
**注入 `conv.c` 的一份副本**（断言过的文本替换；**生产源码一字未改**），导出 `cf_phase_profile` 抄回各阶段累计 ticks；
插桩库与生产库**逐字节同输出**（台架默认对拍，防拼错）。旋钮：`--target <id>`（只交叉构建）· `--lib <库>`（在目标机上跑，无需编译器）·
`KP_EXTRA_FLAGS=…` + `--no-eq`（破契约的上限实验）。

**相位表**（两侧都是**优化后**内核；x64 = win32-x64 AVX1 本机，arm64 = K30 Pro/proot `taskset -c 7`）

| 阶段 | x64 µs | x64 占比 | x64 GMAC/s | arm64 µs | arm64 占比 | arm64 GMAC/s | 倍差 |
|---|---|---|---|---|---|---|---|
| total | 1605 | 100% | 23.6 | **6463** | 100% | 5.85 | 4.0× |
| pad3 | 2.1 | 0.1% | — | 6.1 | 0.1% | — | 2.9× |
| conv3 | 343 | 21.4% | 20.4 | 1378 | 21.3% | **5.1** | 4.0× |
| pad5×8 | 36 | 2.2% | — | 146 | 2.3% | — | 4.0× |
| dw×8 | 594 | 37.0% | 14.6 | 1516 | 23.5% | **5.7** | 2.6× |
| pw×8 | 599 | 37.3% | **37.0** | 3377 | **52.3%** | **6.6** | **5.6×** |
| GAP | 30 | 1.9% | — | 36 | 0.6% | — | 1.2× |

（对照 §9 里引的**优化前** x64 口径：pw 54.2% / 17.5–19.2 GMAC/s · conv3 26.1% / 18.3 · dw 21.1% / 16.9 ——
pw 的吞吐翻倍正是 x64 +44%（§14）的来源。）

**① arm64 已经贴近自己的 FP 上限**：A77 只有 2 条 128-bit FP 管线（4 lane/条）且 mul 与 add **共用**它们；
`-ffp-contract=off` 下 1 MAC = 2 个 FP op ⇒ 上限 ≈ **9.6 GMAC/s**（4 MAC/cycle × 2.4 GHz）；
实测整体 **5.85**、pw **6.6** ⇒ **61–69% 上限**。x64（Zen3）有 4 条 FP 管线且 mul/add 分开（实测上限 52.4 GMAC/s），
它的短板是 2 个 **load 端口** ⇒ 同一批「少取数」的平铺重排：x64 **+44%**、arm64 只剩 **+5%**。
**不是某一项拖后腿，是这台机器没有那个瓶颈可治。**

**② FMA 上限实验**（`KP_EXTRA_FLAGS=-ffp-contract=fast`；**故意破契约、只量上限、不是可用配置**）

| | total | conv3 | dw | pw |
|---|---|---|---|---|
| arm64 无 FMA | 6463 µs | 5.1 | 5.7 | 6.6 |
| **arm64 +FMA** | **4893 µs（+32%）** | 6.8 | 7.0 | **9.1** |
| x64 无 FMA | 1605 µs | 20.4 | 14.6 | 37.0 |
| x64 +AVX2/FMA | **1414 µs（+14%）** | 20.5 | 17.7 | 43.0 |

⇒ 同一个杠杆在 arm64 值 **+32%**、在 x64 只值 **+14%**（plan §3.4 当年记的「~5%」是**优化前**代码口径）。
开 FMA = 改数值 = **new era**（权重/语料/基线全重做，`conv-optimize.plan.md` §0.5 红线 ①）⇒ **本批不动**，
只把价签挂出来；「要不要为此开新纪」列进未决事项（`docs/nn.progress.md` §3.3）。

**可行动结论**：**arm64 节点的内核已无微优化空间**（61–69% 贴顶），只剩「**减少 MAC 数**」或
「**接受 FMA 新纪**」两条路；反过来对 x64，取数侧的重排仍是有效手段（dw 现在反而是最大头 37%）。

**复跑**：`bun tools/perf/kernel-phases.ts 300`（本机 x64，应与上表一致）·
`bun tools/perf/kernel-phases.ts --target linux-arm64`（交叉构建）→ 拷到机器上
`taskset -c 7 bun tools/perf/kernel-phases.ts --lib /tmp/kernel-phases.so 300`（**必须钉核**）。

---
## §14 arm64 实机计时 + 逐项归因：**无负项、零回落**，但 x64 的 +44% 不迁移（`conv-optimize.plan.md` §11.4，2026-09-23）

> **关闭 §9 的「⚠ 待办：arm64 实机计时」**（该待办的判据「证明不慢」已达成并超额：连「每一项各值多少」也量了）。
> **编号来历**：这两条（§14/§15）在原 `docs/nn.progress.md` 里编 §144/§145，2026-09-23 拆分时尚未归档
> ⇒ 按本文件局部编号补入（接在 §12 之后；`§13` 已被「决策正文归档」占用）。
> 环境：Redmi K30 Pro（M2002J9E · SD865：4×1.8G + 1×2.4G）· Android + **proot/Ubuntu** · bun 1.4.2，
> 经 **adb 驱动**（`run-as com.termux` + `/data/local/tmp` 中转 + `proot-distro login ubuntu -- bash -lc`；
> 两个坑：Termux uid 读不到 `/sdcard`、`proot-distro` 要显式给 PATH）。

**方法**：old = git 里的历史 prebuilt（`/tmp/old.so`，sha256 `d3f18b2e…`，7664B，**当场核对**）；new = 仓库里的
`src/nn/conv/prebuilt/linux-arm64/conv_native.so`。**钉单个大核**（`taskset -c 7`，内核本来就单线程）+ best-of-N。

| 对比（100×6，注明除外） | 旧 | 新 | 比值 | n |
|---|---|---|---|---|
| **整批**（历史 prebuilt vs 现役） | 6.70–6.87 ms | 6.38–6.59 ms | **1.017 / 1.054 / 1.057 / 1.061** ⇒ **≈1.05×** | 4 |
| `pw8` 变体（`CF_PW_PX` 16→8） | 6.43–6.48 | 6.28–6.48 | **1.003 / 0.993 / 1.008** ⇒ **≈1.00** | 3 |
| `nog3` 变体（conv3 4oc 分组→展开） | 6.48–6.53 | 6.39–6.64 | **1.014 / 0.983 / 1.045** ⇒ **≈1.01** | 3 |
| `ctl`（**与现役逐字节相同**的库） | 6.38 | 6.27 | **1.017** = 噪声底线 | 1 |
| **wasm**（同一份源码的 wasm32 目标） | 9.44–9.53 | **7.29–7.42** | **1.275–1.295**（±0.5%） | 13 |

* **结论：四项没有一项在 arm64 上是负的 ⇒ 不回退、也不拆 `CF_PW_PX` 三档**（`pw8`≈1.00 ⇒ 16px 在 NEON 既不亏也不赚；
  `nog3`≈1.01 而 x64 是 1.14× ⇒ **保留**分组）。整批 arm64 **≈+5%**（x64 +44%）、wasm **+28%**（x64 +69%）
  ⇒ **给 arm64 节点排课程吞吐时，不能按 x64 的提速算产能**。
* **测量纪律（引用 arm64 / 手机数字必须带）**：同一台机器**不钉核**时逐次比值从 **0.988 到 1.096**（±5%，与要读的效应同阶）；
  钉单核 + best-of-N 后收敛到 ±2%。早先一轮报的 1.078/1.106 就落在这条噪声带内 —— **方向对、数值不可引用**。
* **顺带修掉探针的两个读数缺陷**：① 旧侧定位用 `git rev-list -1 HEAD -- <路径>`，而**路径限制的历史把「删除该路径的提交」也算一次改动**
  ⇒ 重组提交一进历史，命中的正是删除提交 ⇒ wasm 对比被**静默跳过**（改 `git log --diff-filter=AM -1 -- <路径>`；
  且 native 源码与 wasm 产物**各自定位**，实测最后增改不是同一提交：`6ed7f11f` vs `7664673e`）；
  ② 原计时「先跑完 A 的所有轮次、再跑 B」⇒ 频率漂移整段偏到一侧，同一份二进制跨相位 **±4%**
  （改**逐轮交错** `benchPair`，修后 x64 重复性 ≤1.5%）。
* 工具：`tools/perf/kernel-variants.ts`（从**现役单源**派生 `ctl`/`pw8`/`nog3` 变体库，断言过的文本替换；
  conv3 的优化前实现从 git 取，不手抄）+ `tools/perf/conv-ab.ts`（`CONV_AB_OLD_LIB` 可指任意库 ⇒ 变体库**不需要探针加接口**）。
  变体的 x64 先验：`ctl`≈1.00 / `pw8`≈1.07 / `nog3`≈**1.14**。
* 「6.4 ms 到底花在哪 + 为什么这四项不迁移」⇒ **§15**（逐阶段归因 + FMA 上限实验）。
* 平台表最后一格 **darwin-x64 = 1.408×**（与 x64 同族同带）⇒ **§16**。
* **arm64 在真实 rollout 里的端到端代价**（含并发放大 / 启动 / TS 兼底悬崖）⇒ **§18**。

---
## §12 端到端实测：内核优化在一局 rollout 里的确切倍率（`conv-optimize.plan.md` §11.2 补测，2026-09-23）

> 补 §9–§11 缺的那一格：之前只量了**内核**（win32 native 1.40–1.46× / linux-x64 1.55–1.59×、wasm 1.67–1.71×），
> plan §11.3 ③ 当时明写「端到端没有单独量，按占比估 1.3–1.45×，要引用确切数字请自己量一次」。本次用**真导出器**量了。

**方法（唯一变量 = 内核二进制，其余全部相同）**

* 同一份代码 + 同一权重（`nn-training/weights/x20-noexplore/x20-noexplore.it181.20260922-083734.json`）
  + 同 `--stages/--seeds/--difficulty/--lives-override`；走的正是训练路径 `export-rl-rollout.ts`。
* **旧内核臂** = 把重组前的入库产物取出来再用 env 指进去：
  `git show <重组前提交>:src/nn/native/prebuilt/win32-x64/conv_feats_native.dll > tmp/old.dll`，
  然后 `NN_NATIVE_LIB=tmp/old.dll`（适配器按 env → prebuilt 顺序解析；日志里 `lib=` 行可确认实际加载的是哪一个，
  两臂的 `attest=3/3 逐字节 vs wasm` 都通过）。⇒ 不需要旧工作区、不需要重编，同一进程结构对拍。
* 交错 **A/B/A/B**（各 3 轮取最优）；启动基线 = 同命令 `--max-ticks 1`（同一 env，两臂各测）。

**结果（win32-x64 · bun 1.4.2 · 真 FFI + 真权重）**

| 配置 | 决策 / tick | 旧内核 | 新内核 | 提速（raw 墙钟） | 扣启动 |
|---|---|---|---|---|---|
| `--max-ticks 12900 --seeds 0-3`（生产形态，= plan §7.3 的命令） | 1433 / 14318 | 4275 ms | **2897 ms** | **1.48×** | 1.49–1.52× |
| `--max-ticks 2500 --seeds 0-3`（定长局） | 1000 / 10000 | 2914 ms | **2085 ms** | **1.40×** | 1.46× |
| `--max-ticks 12000 --seeds 0`（4940 tick 后 gameover） | 494 / 4940 | 1527 ms | **1178 ms** | **1.30×** | 1.34× |

* **每决策边际成本**（生产形态，扣启动）：旧 2.76–2.80 ms → 新 **1.84–1.85 ms**（1.49–1.52×）；4 局批 = **1069 → 724 ms/局**。
* 三轮的离散度很小（旧 4275/4284/4340 · 新 2897/2898/2946）⇒ 比值稳在 **1.45–1.50×**。
* 三档 raw 比不同不是噪声，是**每进程固定成本**（plan §1.4：89–107 ms + bun 启动）摊薄比例不同：
  局越短 / 进程数越多，raw 越低。**引用时必须带配置**；对外一律用生产形态的 **1.48×**。
* **等价性**：三个配置、两臂的 npy shard sha256 **全等**（含 `--max-ticks 1` 的 `18201299dc637d68`）
  ⇒ 提速是白拿的，语料血缘不变（与 §9 的四重验证同结论，这次是**端到端**通道）。

**一处偏离预估（记为观察，未深究）**：按内核占比 86.5–95.2%（plan §1.2 / §4.7.2）+ 内核 1.40–1.46× 反推，
端到端应 ≈1.35–1.46×；实测生产形态 1.48× 略超上沿，且**每决策省 0.92–0.96 ms 大于内核单独口径的 0.67–0.75 ms**
⇒ 真训练进程里内核的实际时间占比高于 profiler 抽样给的那一份（采样器对 JS/native 混合栈的归属偏差所致，未进一步归因）。

**复跑**：见 `conv-optimize.plan.md` §11.2 的「端到端」块（Windows/WSL 同一套 `NN_NATIVE_LIB` 覆盖；
把 `<重组前提交>` 换成 `git log --format=%H -1 <重组前>`，即本批提交的父提交）。

---

## §11 卷积代码全部收进 `src/nn/conv/**` + wasm 产物可重现（2026-09-23）

> 接 §9/§10：用户要求「infer.ts 里的纯 TS 卷积实现也拆出来、native-prebuilt.ts 也移进去」。
> 于是**内核（C）/ 两个加速后端 / TS 孪生 / 分发矩阵**现在都在一个目录里。

### 做了什么

* **TS 孪生实现独立成模块**：`StudentModel` 的 `conv3x3` / `conv5x5dw` / `conv1x1` / `reluInPlace`
  与 features() 里的 GAP 循环 ⇒ **`src/nn/conv/conv_ts.ts::runStudentConvTs(view)`**（含 `ConvTsView`）。
  infer.ts 的兜底变成一行调用；视图在**构造期建一次**（`tsConvView`）⇒ 每 tick 零分配（AGENTS §14 口径不变）。
  为什么值得：三个后端并排可见（改 conv.c 时能一眼看到 TS 侧对应实现），且 conv_ts 不 import 任何模型
  类型（入参只是 buffer 视图）⇒ 可单独当作参考实现对拍。
* **`src/nn/native-prebuilt.ts` → `src/nn/conv/native-prebuilt.ts`**（分发矩阵 / 构建 flags / ABI 与内核同目录；
  `tools/agent/native-build.ts` 仍在 tools/ —— 它是构建器不是卷积代码）。引用同步：两个适配器 ·
  native-build · tests/native-prebuilt · tools/perf/conv-ab · `nn-training/tests/remote/test_ts_code_pack.py` 的
  打包清单。`src/nn/` 本就在 codeHash 目录集内 ⇒ 无需改 `codehash-files.txt`。
* **wasm 产物可重现（实测发现并修复）**：`conv.wasm` **每次重建 sha 都不同**（连编 3 次 3 个 sha）。
  定位：wasm-ld 把 `name` 自定义段的 **module name 写成输出文件名**，而构建为原子落盘写的是
  `${out}.tmp-<pid>` ⇒ 每次不同（直接 clang 对比确认差异就在文件尾 `name` 段，内容就是 `w-a.wasm` /
  `w-b.wasm`）。`-Wl,--name=` 参数 wasm-ld 不认 ⇒ 用 **`-Wl,--strip-all`** 去掉 `name` 段：实测
  「换输出名 → 字节相同」，连编 3 次同 sha，产物小 270B（7620→7350B），导出表
  （`cf_abi` / `cf_student_features` / `memory`）不受影响。代价：wasm 栈追踪少函数名。

### WSL / linux-x64 实测（2026-09-23 追加，`opencode` 发行版 · Ryzen 7 5800H · WSL2 6.18.33.2 · bun 1.4.2）

同一个探针在 Linux 上跑。WSL 里只有 gcc 没有 clang（现编旧内核那一步做不了），所以给探针加了
**`CONV_AB_OLD_LIB`** 覆盖：直接指向 git 里的旧 prebuilt 产物 —— 顺带让「没本地工具链的机器（含
arm64 节点）」也能测。取旧库：`git show <ref>:src/nn/native/prebuilt/linux-x64/conv_feats_native.so > old.so`。

| 后端（linux-x64） | 旧 | 新 | 提速 |
|---|---|---|---|
| native（入库 prebuilt，AVX1） | 2.37–2.47 ms | **1.53–1.55 ms** | **1.55–1.59×** |
| wasm（bun/JSC on Linux） | 4.34–4.50 ms | **2.59–2.63 ms** | **1.67–1.71×** |

* 四方（native 旧/新 × wasm 旧/新）**memcmp 全等**，`[verdict] bitexact=OK`；被计时的 native 新库
  sha256 就是 manifest 里 linux-x64 那一条（`35f32107…`）。
* **独立第二通道**（纯 python3 ctypes，无 bun-ffi 调用开销）：native 旧 2.31–2.40 → 新 **1.63** ms =
  **1.42–1.46×** —— 比值更低是因为去掉 ffi 开销后「内核占比」变大；两条通道结论一致（native **≥1.4×**）。
* 跨平台对照：**wasm 的比值在 Windows 与 Linux 上相同（1.67–1.71×）**；native 比值 Linux 略高（1.55–1.59×
  vs win32 1.40–1.46×）。绝对耗时 Linux 两侧都更快（wasm 3.59→2.60、native 1.64→1.53）—— 纯执行侧差异，
  与包大小/磁盘无关（内核数据全在几百 KB，计时循环内无 I/O）。
* 旧库口径说明：win32 的探针在同样口径下用**旧 prebuilt dll** 作基线是 1.378×（vs 现编旧源码 1.40–1.46×），
  即基线取「历史产物」还是「现编同一份源码」本身就有 ~3% 差；两个数都应记为 native **≈1.4×**。

### 验证

* `bun run check` 绿（2126 pass / 0 fail）· `bun run build` 绿 · `--check-prebuilt` 通过（6 native + wasm32 同源）。
* 逐位：`tests/native-parity.test.ts` + `tests/native-prebuilt.test.ts` 29 例全绿（含 WSL 真 dlopen 新
  linux-x64 `.so` ↔ 新 wasm 逐字节）；`bun tools/perf/conv-ab.ts 30 3` 四方（native 旧/新 × wasm 旧/新）
  **memcmp 全等**（native 1.46× / wasm 1.77× vs 重组前内核）。
* TS 兜底路径由 `tests/nn/student-infer.test.ts` 等 golden 锚定（h16/d2 瘦身 fixture **必走 TS**）——
  4 个文件 25 例全绿 ⇒ 抽取没有动算术。
* 顺带把「重建可重现」台账做实：只改注释后重建，**linux/darwin 四个目标 sha 逐字节不变**，只有 win32
  两个变了（lld-link `/Brepro` 把输入临时路径哈希进 TimeDateStamp，头注已录）。
* **文档**：计划 `src/nn/conv/conv-optimize.plan.md` 随本批入库并更新到「已落地」状态（顶部状态块 +
  §0.3 DoD 勾选 + §9 现址表 + 新增 **§11 落地记录与偏差**：四个 Stage 的实际做法、两平台 × 两后端
  实测表、八条与计划的偏差、arm64 复跑命令、最终文件地图）。

---

## §10 goal/intent 导出器入池 + `--serve` 协议收敛（`tools/sim/serve-loop.ts`，conv-optimize.plan.md §4.6 Stage 4，2026-09-23）

### 做了什么

* **协议收敛为单一实现**：新增 `tools/sim/serve-loop.ts::runServe(main)` —— rl / eval / goal / intent
  四个导出器共用一份 `--serve` 长驻协议（`__SERVE_READY__` / `__SERVE_OK__` / `__SERVE_ERR__ <msg>`）。
  原先 rl 与 eval 各抄一份（两份逐行相同）—— 进池的导出器将来只会更多，协议留在四处就是下次漂移的温床。
  顺手硬化：**合法但非数组**的 JSON（`123` / `{}`）也判 `bad-json` —— 放进去 `main` 拿不到 argv，会静默
  按默认网格跑 16 局（报错比跑错便宜）。
* **goal/intent 入池**：`export-goal-rollout.ts` / `export-intent-rollout.ts` 加 `--serve`
  （`main(argv)` 可注入，`GOAL_SHARD_FILES` / `INTENT_SHARD_FILES` 导出供测试对拍），
  `sampler-agent.ts::PERSIST_SERVE_ENTRIES` 加这两条 —— 这两个模式**局数多、单局短**，是 spawn 成本
  占比最高的地方（计划预估该模式 +15–19%）。
* **静态同规门禁**：`tests/export-goal-intent-serve.test.ts` 读 `PERSIST_SERVE_ENTRIES` 字面量，断言每个
  条目文件都存在且都走 `runServe(main)` —— 堵「加了池条目但导出器没实现 `--serve`」（一进池就 spawn 一个
  跑默认网格的进程再退出，只在 agent 的熔断计数上留痕）。

### 实测（本机 x64，120 tick 瘦身局，真子进程）

| 导出器 | 一次性 spawn | persist worker | 每局固定开销差 |
|---|---|---|---|
| goal | 176 ms/局 | 22 ms/局 | **8.15×**（省 154 ms） |
| intent | 172 ms/局 | 19 ms/局 | **8.93×**（省 152 ms） |

口径提醒（AGENTS §16.1）：这张表量的是**每局固定开销**（瘦身局 120 tick，游戏本体只占很小一块）；生产局
~1200 tick 时长得多，收益占比落在计划预估的 **15–19%** 量级 —— 而 a95/Termux 上 spawn 那一跳 ~2.5s
（本文件 §5 实测），占比比本机更高。

### 等价性（`tests/export-goal-intent-serve.test.ts`）

每个导出器只起**一个**子进程，基线在进程内跑：① READY/OK 握手；② serve 与一次性调用的 **shard 树逐字节
相同** + 容器内 shard 条目逐字节相同（manifest 只除墙钟 `elapsedSec`）；③ 坏行（非法 JSON / 非数组 JSON）
响亮报错、worker 不倒；④ 同 worker 换 seed 的第二局按本局成包（不串局、worker 仍挺）。
rl/eval 改用共享实现后 `tests/export-eval-game-serve.test.ts` 仍绿（协议未变）。

### 门禁

`bun run check` 绿（2126 pass / 0 fail，+3 用例）· `bun run build` 绿。

---

## §9 卷积内核单源化 + 四项循环重排（`src/nn/conv/**`，conv-optimize.plan.md 落地，2026-09-23）

> 编号来历：本批四条在原 `docs/nn.progress.md` 里编 §140–§143（刻意从 140 起：2026-09-22 的 memory
> 把「TPU ragged tail 收尾」记作 §139，而那一条在文件里编 §131，当日的编号出现过漂移）；
> 2026-09-23 拆分后按本文件局部编号排为 §9–§12。

### 做了什么

* **目录重组**：`src/nn/native/**` + `src/nn/wasm/**` ⇒ **`src/nn/conv/**`** ——
  `conv.c`（唯一算法源）· `conv_native.h`（共享常量 / blob 顺序 / `CF_ABI`）· `conv_wasm.h`（wasm 导出层）·
  `conv_cli.c`（对拍 CLI）· `conv.ts`（生产咽喉 native→wasm→TS）· `conv_native_adapter.ts`（bun:ffi + 首用 attestation）·
  `conv_wasm_adapter.ts`（wasm 后端）· `prebuilt/{win32,linux,darwin}-{x64,arm64}/conv_native.{dll,so,dylib}` +
  `prebuilt/wasm/conv.wasm` + `manifest.json`。**`tools/agent/native-build.ts` 留在原址**
  （它是构建器，不是卷积计算；`native-prebuilt.ts` 于 §11 一并移入本目录）。
* **四项循环重排**（conv-optimize.plan.md §2，全部**不动每元素累加次序** ⇒ 逐位不变）：
  ① `pad5` 只清边框（原实现先清整张 30×30 再覆盖内部）② `conv3` 4oc 分组 + 权标量预取
  ③ `conv5dw` 权预取 `kw[25]` ④ `conv1x1_res` 像素块 4 → `CF_PW_PX`（**native 16 / wasm 8**）。
* **单源双目标**：wasm 侧不再手写 `wasm_simd128` intrinsics（DECISIONS §368 那一版 4oc×4px）——
  **同一份纯 C** 编两个目标，唯一差异是目标条件常量 `CF_PW_PX`（它只决定「哪些像素进同一条向量寄存器」，
  不改累加序 ⇒ 两侧逐位相同）；ABI 统一为 native 的 **单 blob + 4 参**
  `cf_student_features(wblob,in16,pooled,bufA)`（wasm 侧原来的 bufB/bufC 由内核静态区承担）。
* **wasm 进门禁**：`conv.wasm` 进 `prebuilt/manifest.json`（`--wasm` 重建 + `--check-prebuilt` 核对），
  连同 6 个 native 目标**一次抓全**「改了 conv.c 却漏重编某个目标」——此前 wasm 漏编只能靠人记得，
  是仓库记录过的最危险失败模式（静默回落 TS = 41ms/forward > 帧预算）。
* **eval 每 tick 白编码**（conv-optimize.plan.md §4.7）：`export-eval-game.ts` 的 `encoder.encode(world)`
  移进 `t % K === 0` 守卫（与 `export-rl-rollout.ts` 里那条 DECISIONS §368 同式）。

### 实测（本机 x64 / bun，真 FFI + 真权重；探针已入库 = `bun tools/perf/conv-ab.ts 30 3`）

| 口径 | 旧 | 新 | 比 |
|---|---|---|---|
| native ms/forward（x64 AVX1，16px） | 2.38 | **1.63** | **1.47×** |
| wasm ms/forward（bun/JSC，8px 纯 C vs 手写 intrinsics 4px） | 6.13 | **3.64** | **1.69×** |
| eval 单局墙钟（stage7/seed860001，1294 tick，8 轮交错 min/median） | unfixed 494/504 | fixed 470/485 | **−19 ms/局** |

**逐位等价（四重）**：① 四方等价矩阵（native 旧/新 × wasm 旧/新）同一权重+输入下 pooled+bufA **memcmp 全等**；
② `tests/native-parity.test.ts` native(16px) ↔ wasm(8px) 逐字节（8 次随机输入 + 参考 CLI）；
③ 一局 rollout（`export-rl-rollout --stages 0 --seeds 0`）native 路径 vs `NN_NATIVE=0`（wasm 路径）
`obs/scalars/a_move/a_fire/lp_*/mask/done/metrics/value.npy` **逐字节相同**，仅 manifest 的 `feat` 字段不同；
④ eval 报告逐字段相同（outcome/ticks/win/score/kills/hitRate/pickups）。
回滚粒度：`NN_NATIVE=0`（真 wasm）或按 commit revert；内核无运行期开关。

### 栅栏（跨平台）

* 6 目标 prebuilt 全量重出（`--cross`，clang 20.1.0 + lld）；`prebuilt/linux-x64` 在 WSL+ctypes 真加载，
  与 wasm 逐字节一致（`tests/native-prebuilt.test.ts` ④）。
* **⚠ 待办：arm64 实机计时**（a95/a96 Termux + mac）——本机只有 x64，静态普查只能证「结构没坏」。
  复测命令：`bun tools/perf/conv-ab.ts 30 3`（**在 arm64 机器上跑**；探针自带旧内核定位
  `git rev-list -1 HEAD -- src/nn/native/conv_feats_native.c`，故重组后仍能取到旧源码现编对拍，
  最后一行 `[verdict] bitexact=OK` 是判据）。
  风险集中在 **conv3 4oc 分组**（arm64 栈引用 18→102、mem +14%）：若 arm64 变慢，**只回退这一项**，
  其余三项保留（plan §2.2 / §5 Stage 2）。
* `--check-prebuilt` 同时守 6 native + wasm32；`bun run check` / `bun run build` 绿；
  nn-training `test_ts_code_pack.py` 绿（白名单已跟着换路径）。

### 决策

`DECISIONS.md §2026-09-23-goalnn-conv-single-source`（单源 + `CF_PW_PX`；被否决的「全局 8px」实测白吐 ~5pp）。

---
## §8 云机 rollout/eval 的单局看门狗：**>5s 即杀、原地重跑同一 argv**（2026-09-22）

用户口径（原话）：「或者超时重试！单局 >5s 肯定不正常。」起因是 it34 的一次现场：

```
[11:03:39] kind=iter rollout: 310/328 games settled (4s)
[11:14:25] kind=iter rollout: 320/328 games settled (651s)   ← 剩下几局卡住，日志只有计数
```

10 局卡死、日志里既没有「哪一局」也没有「卡多久」——旧口径 `timeout=off`（0 = 不限）是
**本机历史行为**，搬到云机上等于「一个卡住的 bun 子进程永远等下去」。

### 口径（唯一定义点 `common/game_watch.py`，rollout 与 eval 共用一份）

| 常量 | 值 | 含义 |
|---|---|---|
| `SLOW_GAME_WARN_SEC` | 5.0 | 点名线：超过它打一行带局身份（`s3/d7`）的 WARN |
| `DEFAULT_GAME_TIMEOUT_SEC` | 5.0 | **首次尝试**硬顶（= 点名线）：超时 ⇒ kill + 原地重跑 |
| `RETRY_TIMEOUT_FACTOR` | 4.0 | **重试**尝试上限倍数（5s → 20s）；调用方显式配了就一字不改 |
| `GAME_MAX_ATTEMPTS` | 3 | 一局最多跑几次（种子在 argv 里 ⇒ 重跑是确定性的） |
| `GAME_POLL_SEC` | 0.5 | 轮询粒度（软告警与硬顶都靠它发现） |

为什么重试反而**放宽**上限：单局墙钟是重尾的（本机强并发实测 rollout `perGameSecs`
p50 1.8s / p90 3.4s / p99 16.8s；eval `wallSec` p50 1.2~1.6s / p90 3.2~4.2s / p99 7~8s，
`tmp/x20-*/eval_log.jsonl`）。首次 >5s 已属异常（用户口径）值得杀；但重试是**兜底**——
一次主机抖动把同一局连杀三次，代价是「整轮作废重发」或「评估少一局」（读数有偏），
比多等十几秒贵得多。显式配置（`--remote-iter-game-timeout` / `--eval-game-timeout-sec`）
对每次尝试一视同仁：配置说了算。

### 为什么重试而不是「竞速副本」（用户提的另一条路）

argv 不变 ⇒ out 目录不变 ⇒ 声明的 shard 集（`data_fp`）逐字节不变；副本会多产一个同
(stage,seed) 的 shard 目录，直接撞上「实产集 == 声明集」那道门。竞速在**多节点**在线路径上
成立是因为那里有 hub 侧候选表（`trainer/queue_local.py::pick_race_target`）；云机离线只有一个节点，
重试是同一效果的最小实现。

### 落地

* `common/game_watch.py`（新）：五个常量 + `attempt_timeout_sec` / `warn_is_redundant` /
  四行日志（`slow_warn_line` / `hard_cap_line` / `retry_line` / `game_time_summary`）。
  **调用点一律模块属性读**（`game_watch.X`）——`from ... import X` 会抄出第二份绑定，
  patch 了 game_watch 那份而调用点还在读旧绑定就是静默的错口径。
* `worker/iter_rollout.py`：`Popen` + 轮询代替一次 `wait(timeout)`（卡住期间就有告警）；
  `_run_one_game_with_retries` 逐尝试算上限、清理上一次的半截 shard 后重跑；整轮收尾打
  **单局耗时分布**（p50/p90/p99/max + ≥5s 计数 + 重试次数 + 最慢 3 局点名）。
* `remote/offline_eval.py` + `biz/eval_local.py`：同款看门狗（`run_eval_runner_capture` 的
  Popen 轮询版保留 `TimeoutExpired` 的 captured output —— 诊断不被超时吃掉）；单局失败
  原地重跑，且 `wall_sec` 与 in-loop 腿同字段（两腿逐条可比）。
* `common/protocol.py`：`game_timeout_sec` 的注释口径改写（0 = 节点兜底，不是「不限」）；
  `remote/run_loop.py` 的 eval 侧**原样传 0**（不提前解析——「显式 vs 兜底」决定重试要不要
  放宽，解析一次就丢了这个信息）。
* 测试：`tests/common/test_game_watch.py`（7 条纯函数：默认值即用户口径 / 首试 vs 重试 / 显式优先 /
  告警冗余判定 / 四行日志带局身份 / 分布行 / 零局不崩）；`tests/remote/test_remote_iter.py` 加
  「重试上限只在 plan 没给时放宽」与「轮末分布行」；`tests/remote/test_offline_eval_cloud.py` 加
  「首次 5s、重试 20s；显式 120 ⇒ 两次都 120」。

### 未做（明确留白）

* **在线多节点腿**（`trainer/dispatch.py`）不变：它有 `taskTimeoutSec`（缺省 900s）+ 竞速候选表 +
  超时冷却黑名单，是另一套成熟机制；本节只治云机离线这条腿。
* **本机 in-loop eval**（`trainer/eval_dispatch` / `trainer/batch_eval`）的上限仍由调用方显式给：本机实测
  eval p90 已 3~8s（机器慢、并发高），拿 5s 当硬顶会频繁误杀；云机 96 核上的 p50 亚秒，
  两者不是同一档。

---

---

## §7 并发口径统一：rollout 与 eval 共用 `max(cores−4, cores×0.8)`（2026-09-22）

> ★ **2026-10-03 更新（预留 4 → 2：公式改 `max(cores−2, cores×0.8)`）**：用户校准 + Colab TPU
> 现场取证（cgroup 配额 4 核 vs 宿主/亲和 24 的误读现场）见 `docs/nn/remote-transport.md` §60 ·
> `DECISIONS.md §2026-10-03-goalnn-cpu-slots-reserve2`。本节其余内容（交替语义 / 两条腿同口径 /
> `--rollout-workers` 覆盖链）逐字仍有效；下方示例数字按新口径：96 核 → 94、40 → 38、16 → 14、
> 8 → 6、Colab TPU（配额 4）→ 3。
>
> ★★ **2026-10-04 更新（≤4 核全给）**：用户校准「如果 cpu 少于等于 4 核，则使用全部 cores」
> ⇒ `cpu_worker_slots(4) = 4`（上文与 §23 的「Colab ⇒ 3」已过期，以此为准）；5 核起仍是
> `max(cores−2, cores×0.8)`。全文见本文件 §30 · `DECISIONS.md §2026-10-04-goalnn-cpu-slots-small-full`。

用户口径：**「rollout 和 eval 是交替进行的，所以不应该为 eval 保留 CPU 核数，两者都使用
`max(cores − 4, cores × 0.8)`；只要留两三个核给数据回传任务就够了。」**

* **唯一口径落地**：`common.platform_utils.cpu_worker_slots(cores=None)`（新）= `max(1, min(n, max(n−4,
  floor(n×0.8))))`。96 核 → 92；40 → 36；16 → 12；8 → 6（留 2）；1 → 1。
* **eval 侧**：`remote/offline_eval.default_slots()` 直接跟着它（**删掉**「扣 `plan.workers` 再卡
  64」的老口径——96 核上那是白掉整三成；也删掉 `DEFAULT_SLOTS_CAP/RESERVE` 两个常量）。
* **rollout 侧（云机）**：`remote/run_loop` 新增 `--rollout-workers`（0 = 同口径自动），装配时解析一次
  写进 `RunContext.rollout_workers`，每轮用 `with_rollout_workers(spec, n)` 覆盖计划里钉着的
  `plan.workers`——**那是导出机的规模**（常在 8~16 核的本机导出，却要在 96 vCPU 云机整段跑）。
  `workers` 不进 `data_fp`（`iter_declared_entries` 只取 argv 的 stage/seed）⇒ 换并行度不动摇
  任何指纹；每段开跑时把「本机值 / 计划值」一并日志报出（两者不同时能当场归因「为什么不见快」）。
* **notebook**：`CFG.rollout_workers`（0 = 自动）+ 启动回显；配置表两行的口径文案同步（说明与代码
  说的必须是同一个公式）。

为什么不再互相预留：云机离线段是 rollout → PPO → eval **交替**推进的，给 eval 扣掉 rollout 的
并行度等于两笔账扣同一份钱；真正需要一直活着的只有补传/日志/守护线程，几个核足够。

测试：`test_offline_eval_cloud`（口径=同一公式，逐核数对账）、`test_offline_eval_wiring`
（缺省不吃 `plan.workers`；`with_rollout_workers` 只换 workers、`data_fp` 不变、0/同值不动原对象）、
`test_offline_notebook`（说明面写了公式与旋钮）。

---

---

## §6 手动 evalA 慢 6.7 倍的根因：绕开了节点池（339s → ~18s，改走 in-loop 同一派发器）（2026-09-22）

现象：控制台指标表里手动点的 evalA 耗时 **339s**（x20-noexplore it177），而 in-loop eval ~60s。
读数（同一份 `tmp/<课>/eval_log.jsonl` 的 `eval_summary`）：

| 轮 | sec | nodes |
|---|---|---|
| it165/170/175/180（in-loop） | 50.8 / 57.8 / 50.8 / 63.7 | local 100–118 · mac 64–133 · self 167–218 |
| **it177（手动 evalA）** | **339.2** | **`{"local-evalA": 400}`** |

根因：**不是评估变慢，是手动触发绕开了节点池**。in-loop 的 ~60s 靠三台节点分摊 400 局；
`trainer/eval_a_once.py`（控制台 evalA 按钮 + 导入后自动评估的**唯一**启动点）自带一个
`for stage, seed in todo:` **本机串行**循环 —— 339.2 / 400 = 0.848 s/局，与串行假设逐位吻合
（`local-evalA` 这个 node 标签本身就是「自己跑的」指纹；同时刻并跑的 judge-414000 只贡献次要噪声）。

修复（**用户 2026-09-22 指令：evalA 不要只在 local 跑，和 in-loop 等同对待**）：删掉自带的串行
循环，改为**薄包装 `trainer/eval_dispatch.py::dispatch_eval_round`**（= in-loop 的同一个
`EvalDispatcher`），于是语料（`a_eval_seed_list` 双轨）、去重（`eval_done_keys(min_iter=1)`）、
**节点门**（evalSupport / stageJsonSupport / bun 版本 / codeHash）、并行 ping + 并行权重下发、
本机份额（`policy.evalLocalSlots`，缺省 4）、账本 schema（`node=<节点 id>` / `wallSec`）、
summary 落账全部与 in-loop 同一份实现 —— 手动行与 in-loop 行从此可比。

- 脚本自己要管的只剩一件：`EvalDispatcher` 在「同 wver 语料已评完」时**早退不写 summary**
  （in-loop 有 `_drain` 覆盖判定兜底，手动触发没有）⇒ 保留按同 wver 回填本 iter 读数的
  `_write_summary_for_wver`（控制台按 iter 挂 evalData，缺本 iter 的 summary 表上永远空）。
- 布局与 in-loop 对齐：冻结权重快照 + 本机局目录都落 `traj/it<N>/`（`eval_replays_once` 的
  权重解析按 `traj/it*/_eval_frozen_weights*.json` 找，同址才有得找）；本机局目录收工即清。
- 本机 gate **立即置位**：手动评估不在训练的 PPO 窗口里，没有要让位的对象
  （不置位 = 本机槽位一路空等到 deadline）。
- ⚠ 一个必须先摘掉的坑：`trainer/dispatch_queue.py` 遮蔽 stdlib `queue`（脚本目录被插进 `sys.path[0]`），
  而节点派发要走 `common.distribution.ping_nodes_parallel` / `post_weights_parallel` 的
  `concurrent.futures`（内部 `import queue`）⇒ **导入派发器之前必须先 scrub 脚本目录**，
  否则一 ping 就炸（旧实现从不派发，所以这个坑从没暴露过；同 `eval_replays_once.py`）。

验证（scratch 课程 `tmp/evala-smoke/smoke.jsonc`，1 关 × 双轨 100 局，**不碰任何真实账本**）：

```
[evalA] it105 … → 派发（与 in-loop 同路：节点池 ['self','mac','a97','a96'] + 本机份额）
[eval] it105: dispatch 100 greedy games (corpus=100, done=0) [dual-track anchor+rotor]
       -> [('self',8), ('mac',5), ('a97',7), ('a96',7)] [local tail-reserved ×4]
[evalA] DONE it105 sec=17.8 games=100 winRate=0.11 nodes={'local': 63, 'mac': 37} elapsed=18s
```

节点确实参与（mac 37 局；self 背压停派、a97/a96 未结算 = 派发器既有的节点门/软失败熔断行为，
in-loop 同样如此），100 局 18s 完成；it177 折算 339s → **~50s**（400 局，与 in-loop 50–64s 同量级）。
回归测试 `tests/trainer/test_eval_a_once.py`（派发器接线 + summary 读回契约）。

半路被否的方案（留档）：先只做了「本机并发」——`--workers`（min(8,CPU)）+ ThreadPoolExecutor，
实测 7.3×（scratch 100 局 144.3s → 19.9s）。用户口径：手动 evalA 不是「另一套本机评估」，
而是**同一次评估的手动触发**，必须与 in-loop 等同（节点池也不例外）；本机并发只是把单机吃满，
仍然拿不到集群那 5–8 倍并发。**别再往「本机并行度」方向调**——那不是这条路径的杠杆。

---

---

## §5 真机验收：mac(darwin-arm64) / a95(linux-arm64·Termux) 上 native 全绿（plan/rollout-eval-opt.plan.md T2/T3/T4，2026-09-21）

**起因（用户指令）**：「mac 和 a95 节点都已经更新到最新代码，请做一轮真机 rollout/eval 测试」——
补上 T2 DoD 唯一剩项（本机无法代跑的那一条）。

**方法**（生产同源，不绕协议）：读 `rl-config.json` 的 mac/a95 → `common.distribution.node_ping`（含
`check_code_hash`）→ `post_weights`（rollout/eval 两个 kind）→ `fetch_task` 真派任务（
per-tick rollout `kind=rollout` + 干净评估 `mode=eval,kind=eval`）→ 解容器读 manifest。
环境与课程逐字同源：`x20-clutch`（stage 2000、stageJson 577B、lives 1、level 0、hard、12900 ticks），
权重 = `it176`（wver `b414e7d7…`），3 个 seed（4242/4243/4244）。临时探针在 `tmp/probe-realnode-native.py`。

**结果**：

| 项 | mac (192.168.0.88) | a95 (192.168.0.95) |
|---|---|---|
| codeHash | `e96d12b8…` == 训练机 | 同 |
| agent / 引擎 | `6ed7f11` / bun | 同 |
| rollout ×3 · eval ×3 | **`feat=native` 6/6** | **`feat=native` 6/6** |
| `validate_result` / `validate_eval_result` | 全 ok | 全 ok（无 409/超时/校验拒收） |
| 服务时长（manifest `elapsedSec`） | rollout 0.3–0.6s · eval 0.3–1.1s | rollout 0.5–1.2s · eval 0.9–2.4s（手机 CPU，量级合理） |

- **跨平台读数一致（最硬的一条）**：以本机 win32-x64 native 为基准，mac(darwin-arm64) 与
a95(linux-arm64) 在 3 seed ×（rollout, eval）= **12 组上 outcome/ticks/score/kills/enemyHits 逐值相同**
（例 s4242 rollout：`lives_exhausted` / 1062 ticks / score `0.23758612136100288` / kills 1 / enemyHits 6，三平台同）。
`codeHash` 相等已保证三边拿的是**同一份 prebuilt 库字节**（`src/nn/**` 在 codeHash 集内）⇒ 这是
「跨平台逐位一致」在真机上的证明，而不是单机声明。
- **本机 A/B 对照臂**（`tmp/probe-local-ab.py`，win32-x64，同 stage/seed/权重，`NN_NATIVE=0` 关 native）：
native 与 wasm **除 `feat` 外逐字段相同**，native 快 **1.38–1.75×（rollout）/ 1.54–1.67×（eval）**。

**顺带发现（已查清，与 native 正交）**：a95 上 eval 局的客户端往返明显大于 manifest 服务时长
（3.4–7.0s vs 0.8–1.1s）。两个实验定位到**两个独立问题**（探针 `tmp/probe-a95-eval-root-cause.py`、
`tmp/probe-a95-spawn-timeline.py`）：

**① 真因 = 每局一个新子进程的手机冷启动（~2.5s），且它会拖慢同节点其它请求。** 证据链：
· eval / bc（都不在 `PERSIST_SERVE_ENTRIES` ⇒ 每局 `spawn` 一个新 bun）的 `提交→202` = 2.5s / 3.0s；
  同节点 rollout（走长驻 persist worker）= 0.07s；mac 的同一个 eval = 0.03s（同一段代码 ⇒ 差异只可能在
  `spawn()` 这一处）。
· 该 2.5s **不是异步的**：任务进行中每 0.1s 打一次 `/v1/status`，第一次轮询的**应答被拖到 2.59s**，
  随后的轮询都在 0.02–0.45s 内回 ⇒ 事件循环在那段被占满（子进程冷启动把手机 CPU 吃满/占着调度）。
  实践含义：**手机上每局 eval 都会把 agent 卡死 ~2.5s**，并发吞吐被吃。
· 量级对得上：同局生命周期 3.2s − 子进程内口径 0.7s = 2.5s（见②的两份读数）。

**② 为什么它看起来像「接单前」且一直看不到真相：同步路径回给客户端的是**未盖章**的容器（真 bug）。**
`tools/agent/sampler-agent.ts:1575-1582`：`lruPut(key, stampServiceSec(key, buf))` 把**盖章副本**放进缓存，
但紧接着 `controller.enqueue(new Uint8Array(buf))` 发的是**原 buf**（子进程内口径）。⇒ 客户端第一次拿到
0.7s，同一局再请求一次（结果缓存命中，走 `cached.buf`=已盖章）拿到 **3.2s**：同一局两个 elapsedSec。
影响：生产 `fetch_task` 默认走同步路径 ⇒ **节点上报的「服务耗时」系统性漏掉子进程冷启动**（手机上漏 2.5s/局），
控制台的节点耗时会被低估；异步路径（1191 行）无此问题。

**两个修法已落地并真机验证（2026-09-21，commit `4a14987`，已 push）**：
· ② 结构上修：新增唯一出口 `serveResult(key, buf)`（盖章一次），同步/异步两处都只发它的返回值
  —— 「盖章值 == 对外值」由代码结构保证。判例 `tests/agent/result-stamp.test.ts`（纯函数，~2ms；含一条
  结构钉子：源码里不得再出现 `enqueue(new Uint8Array(buf))`）。
· ① `export-eval-game.ts` 加 `--serve`（协议与 `export-rl-rollout` 一字不差）+ 入 `PERSIST_SERVE_ENTRIES`
  ⇒ eval 走长驻 worker，手机上每局省下 ~2.5s 与那次事件循环卡顿。判例
  `tests/export-eval-game-serve.test.ts`（握手 / 与一次性调用等价（除 `elapsedSec`）/ 坏行不致命 / 不串局；
  自带 ~0.3s，另一次 agent over-HTTP 的端到端判例实测在 `bun test` 里起不来（30s 超时）已弃用）。

**真机复验（mac/a95 拉到 `4a14987` 后，同 stage/seed/权重）**：

| 指标（a95） | 修前 | 修后 |
|---|---|---|
| 同步 eval 一局（含首次冷启动那轮） | wall 3.43s，manifest `elapsedSec` 0.7（真值 3.2） | wall **0.45s**，`elapsedSec` **0.4** |
| 同局第二次（缓存命中） | 0.83s / 3.2（与第一次不等） | 0.06s / **0.4（与第一次相同）** |
| 任务期间 `/v1/status` 首轮应答 | 被拖 **2.59s**（事件循环卡住） | **0.04s**（无卡顿） |
| eval `feat` / 读数 | native / 同 | native / 同（`lives_exhausted` 与 ticks/score 逐值不变） |

全节点复验：mac + a95 各 3 seed ×（rollout, eval）仍 **`feat=native` 12/12**，且与本机 win32-x64 native
在 12 组上逐值一致（跨平台逐位一致未受影响）。仍存的一次性成本：**节点重启后的第一局**要付一次长驻
worker 冷启动（a95 实测服务侧 6.6s/首局，之后回到 0.6–1.2s）——这是新口径（真实生命周期）下应看到的数。

**未做**：云机（`ts_code.zip` 通道）仍只有 real-bun 哨兵 + 打包门禁的间接证据，没在真云机上确认
一行 `feat=native`——那条通道的验收要等下一次离线训练任务时看 shard 的 `feat`。

---

---

## §4 prebuilt 交叉编译分发：节点不再需要 clang（plan/rollout-eval-opt.plan.md §2.5/T2，2026-09-21）

**起因（用户提问）**：「rollout 节点机器上可能没有 clang，能本机编译出所有平台 windows/macos/linux/
android termux 的 native 库直接给它们使用吗？」——查节点池：self(win x64) / mac / a95·a96·a97·a98
(Android-Termux arm64) / lite / gcs，**异质且多数没有 clang**。原 T2「节点上自己编一次」等于 native 臂
在远端永远开不起来（只会打一行「编译器不可用」）。答：能，且这正是 T2 的正解。

**做了什么**：

1. 训练机交叉编译 6 目标 → `src/nn/native/prebuilt/<id>/conv_feats_native.{dll,so,dylib}` + `manifest.json`
   （源码 sha + flags + cc 版本 + 每目标 sha；共 ~78 KB），随既有 `git pull` 升级通道分发。
   目标 = win32/linux/darwin × x64/arm64；**Termux 用 linux-arm64 那份**（platform 报 linux、arch 报 arm64）。
2. **内核改免 libc**：交叉编译没有目标平台 sysroot，碰 `string.h`/`memset`/`memcpy` 就链不出来。
   内核的零填与整行拷贝换成 `cf_zero/cf_copy`（float 按值赋值，结果逐字节不变 ⇒ 本机 parity 仍 8/8 绿）。
   收益 = 产物**零动态依赖**（无 DT_NEEDED / LC_LOAD_DYLIB / PE 导入表）⇒ glibc / musl /
   **bionic(Termux)** 都能 dlopen；代价 = padding 从 libc 向量化实现降级为自己写，实测 ~0–2%（2.52 → 2.53ms）。
3. **x64 只到 AVX1**（`-mavx -msse4.2`）而不是 `-mavx2`：实测 SSE2/SSE4.2 = 3.46–3.53ms、
   AVX1 = 2.60–2.64ms、AVX2 = 2.51–2.59ms ⇒ AVX1 已拿到全部收益（~27%），AVX2 只多 ~2%，
   而 prebuilt 是发给别人用的，`-mavx2` 的代价是「2013 年前的 x64 CPU SIGILL」。依旧禁 `-march=native`。
4. **解析顺序**：`NN_NATIVE_LIB` → **prebuilt** → `tmp/native` 本机构建 →（有编译器时）编一次。
   节点走第 2 条 ⇒ **零工具链**。两处实现同序（`src/nn/native-conv.ts` 与 tools 侧 `resolveNativeLib`，
   因 src/ 不许依赖 tools/）。
5. **新鲜度只在仓库侧**（`--check-prebuilt` + `tests/native-prebuilt.test.ts`，跑在常规套件里 ⇒ 提交必然过闸）；
   **不做运行期源码 sha 校验**——运行期真闸门是首用 attestation（native↔wasm 逐字节，不过即关 native）。

**证据（本机可复跑）**：

| 项 | 结果 |
|---|---|
| 6 目标产物 | linux/darwin 两份**逐字节可重现**；win32 差 9–13 字节（见坑 ① ） |
| 零依赖（机械核对） | 逐目标断言 ELF ET_DYN+EM_X86_64/AARCH64、Mach-O MH_DYLIB+cputype、PE machine+`IMAGE_FILE_DLL`；且产物里不出现 `libc.so`/`ld-linux`/`libSystem`/`KERNEL32`/`ucrtbase`/`VCRUNTIME`；`llvm-nm -u` 空、ELF `NeededLibraries []` |
| **真执行** | **WSL + python3 ctypes 加载入库 linux-x64 `.so`**：pooled+bufA 与 wasm **逐字节相同**（本机唯一能真跑非本平台产物的通道） |
| win32-x64 | 生产入口 bun:ffi 真加载入库 DLL，attestation **3/3 逐字节 vs wasm**（`tests/native-parity.test.ts`，现加载的就是 prebuilt） |
| 门禁 | `tests/native-prebuilt.test.ts` 16 例 + `bun run check` + `bun run build` 绿 |

**踩到的三个坑（都写进注释/DECISIONS 免得重踩）**：

① **Windows 免 CRT 的两件事**：任何浮点使用都会引用 `_fltused`（否则 `lld-link: undefined symbol: _fltused`）
⇒ 内核在 `CF_FREESTANDING` 下自带该符号；免 CRT 的 DLL 没有 `_DllMainCRTStartup` ⇒ 链接期 `-Wl,-noentry`
（PE 规范允许入口点 0，加载器跳过 init）。实测 bun:ffi 能正常加载。
② **Mach-O 的可重现性**：不显式给 `-no_uuid` + `-install_name` 时，lld 会把**临时输出文件名**（带 pid）
写进 LC_ID_DYLIB/UUID ⇒ 两次构建差 6 字节。给了这两个 flag 后 linux/darwin 均字节相同。
③ **COFF 不追可重现**：lld-link 的 `/Brepro` 把 TimeDateStamp 换成含临时 .o 路径的哈希，`-fno-temp-file`
也压不住（实测仍差 9–13 字节）。正确性靠 attestation、新鲜度靠 manifest sha256，都不依赖「重建字节相同」。

**仍未做**：真节点上确认一行日志（`native 资产就绪 source=prebuilt …`）与一局 shard 的 `feat=native`
—— 本机无法代跑；其余（格式/零依赖/本机加载/linux-x64 真执行）已全部进门禁。

**补（同日，用户点名）：云机通道也得带库。** 离线训练任务的 rollout 是在 **PPO 云机**上执行的
（`kind=iter`：训练侧把 TS 运行时打成 `ts_code.zip` 下发，worker 解到 `ts_cache/<sha>` 再
`bun tools/sim/export-rl-rollout.ts`）。云机既没 clang 也不持仓库，那条白名单原本只收
`.ts/.jsonc/.wasm` ⇒ 库根本不进包 ⇒ `native-conv` 找不到库 ⇒ 首用 attestation 直接跳过 ⇒
**静默回落 wasm**（不报错，只是每局回到 1338ms）—— 正是最难查的那种。修法：新增
`TS_CODE_BINARY_DIRS=("src/nn/native/prebuilt",)` + `TS_CODE_BINARY_SUFFIXES=(".dll",".so",".dylib")`
（只对该目录生效，不给 `.so` 开全局口子），6 目标全带、写 0755，目录缺失就 `HubClientError`
+ 提示重建命令。门禁两道：`tests/remote/test_ts_code_pack.py`（4 例）+ real-bun 哨兵里「把 zip 解到临时树、
以它为 cwd 跑 rollout，断言 shard manifest `feat == native`」（探针验过断言是活的）。

---

---

## §3 rollout/eval 优化落地：native features 内核进生产（plan/rollout-eval-opt.plan.md，2026-09-21）

**做了什么**：Student `features`（rollout/eval 的绝对瓶颈，本机一局 1338ms 里九成）接入 native 内核，
与 wasm 逐位一致、且**门禁化**；选择的进程模型是**共享库 + `bun:ffi`**，不是起进程。

**为什么不是「CLI + 常驻子进程」**（这一条是本轮最贵的判断）：features 是**逐决策顺序依赖**的
（动作 → 下一状态），跨决策无法批量；每局 ~236 次调用，而本机进程启动实测 **42–54ms/次**
（`cmd.exe` 42.1 / `hostname` 54.4，n=30）—— 起进程比整局 sim 还贵，等于负优化。
FFI 每次 ~0.5µs，且 `in16/pooled/bufA` 直接传 JS 数组地址，连 wasm 的「拷进 48KB + 回拷 169KB」都省了。
代价是 native 只在 bun 引擎可用（node 无 FFI）⇒ 引擎选择必须把 bun+native 当独立臂与 node+wasm 比。

**实测（本机，可复跑）**：

| 臂 | ms/次 forward | 出处 |
|---|---|---|
| TS（兜底） | 52.38 | `bun tools/sim/perf-conv-wasm.ts --iters 400` |
| wasm | 6.04（对 TS 8.68×） | 同上 |
| **native** | **2.62（对 wasm 2.31×、对 TS 20.0×）** | 同上 |

单局端到端（同 seed 同权重，x20-clutch.it99，2400 ticks）：**1447ms → 853ms（1.70×）**，
且 outcome/score/kills/ticks 逐字段一致。引擎选择实测：
`bun 2.66ms[native] vs node 3.52ms[wasm] → bun` —— 在 native 之前这里会选 node（3.5 vs bun-wasm 6.2）。

**四条纪律**（都写进了 `DECISIONS.md §2026-09-21-goalnn-native-features-engine · 全文 → 本文件 §9`）：

1. **flags 钉死 + 禁 `-march=native`**：它会开 FMA/AVX-512，而 clang 默认 `-ffp-contract=fast`
   ⇒ 乘加融合 ⇒ 与 wasm 不再逐位 ⇒ 异质节点 shard 字节抖动。
2. **首用 attestation**（本机真实权重 + 3 次 native↔wasm 逐字节）：节点是异质的，
   「本机 8/8 逐位」不能外推，只能在**本机**验；不过就关 native + 一行 warning。
   单测直接用「编一个输 0 的 poison 库」钉住这条守卫。
3. **算法单源**：共享库与对拍 CLI 都链接 `src/nn/native/conv_feats_native.c`（CLI 只剩编解码）。
   wasm 侧那份动不得（`wasm_simd128` intrinsics = 产品字节），所以两侧一致性交给
   `tests/native-parity.test.ts` 逐字节断言，而不是「同序」的口头约定。
4. **记账**：shard manifest 加 `feat`（native/wasm/ts），但**不进 `data_fp`**
   （protocol.py 只对 dir/wver/stage/seed 求 sha）——「以为开了 native 其实回落了」事后能查。

**顺手修掉的两个历史坑**：

* `tools/agent/engine-bench.ts` 旧版**自绘 wasm 内存布局**，按 v2 的 16 通道算而 v3 已是 18 通道 ⇒
  `offIn` 只留 16×SP，越界写进 bufA 区（dummy 数据所以没炸，但基准与生产不同构）。现已改为
  调用生产入口，顺便让基准能测到 native 臂。
* 旧的「8/8 逐位一致」只活在一个手工脚本里（硬编码 `tmp/conv_features_cli.exe`、脚本还不负责构建），
  tmp 一清即失效。现由 `tools/agent/native-build.ts`（钉死 flags + 指纹 `native-build.json`）
  + 门禁用例取代。

**eval 侧端到端验收（T4，2026-09-21）**：`export-eval-game.ts` 与 rollout 共用 `infer.features`，
它的 features 调用次数与 rollout 同量级（贪心逐步 argmax），所以收益同理：
同权重（x20-clutch.it99）/同关（s0）/同 max-ticks（2400），**5 个 seed 逐个跑两臂**——
单局 **1846ms → 1013ms（1.82×）**（5 局总计 9228ms → 5064ms）；
报告 `_eval_report.json` 的**全部字段逐字段一致（唯一不同的字段是 `feat`：native vs wasm）**，
即「换后端不改评估读数」（也再次印证逐位一致的工程价值）。
同时给 eval 报告补上 `feat` 记账（与 rollout 的 shard manifest 同口径）——
greedy eval 是节点侧跑的量最大的一类任务，这里看不见后端就等于「以为开了 native 其实回落」。
注：`export-eval-game.ts` 在 dist 哈希集内 ⇒ 改它意味着节点需随新代码同步（既有惯例）。

**补上的门禁（§3 遗留项）**：`tests/pack-memory-parity.test.ts`（3 例，~2.3s）把 `--pack-memory`
与写盘路径的字节等价从「一次手工冒烟」变成门禁：① `shardNpyEntries` ≡ `writeRlShard` 落盘文件
（逐字节 + 名字集合/顺序 == 导出的 `RL_SHARD_FILES`）；② `buildPack` 两份 entries 字节相同；
③ 真跑两次 exporter：内存模式不写 npy 目录，且用消费端读者 `unpackContainer` 解回后
10 个 npy **逐字节同一**、manifest 除 `elapsedSec` 外逐字段同一。

**③ 这个用例本身抓到一个真事实**（第一次进全量套件时红了）：**pack 不是字节确定的** ——
`packManifest` 带墙钟 `elapsedSec`（0.1s 粒度），并行负载下两条路径分别 0.3s / 0.2s ⇒ 包字节不等，
而失败现场的 10 个 npy 与 manifest 其余字段**逐字节相同**（已从失败产物直接验证）。
所以原稿「同 seed 冒烟两包字节相等（5561B）」是**舍入巧合**，已改成上面那条准确边界。
教训：把「手工冒烟偶然成立」写成结论，会在门禁里以「看起来是 flaky」的形式还回来。

**未做（诚实标注）**：真节点上的 T2（预编译库上传 / 本机编译）未验——代码路径在
（`ensureNativeAssets` 三态 + bundle 复制 + `NN_NATIVE_LIB`），需在节点上跑一次
`bun tools/agent/native-build.ts` 看启动日志与 shard 的 `feat=native`；
`--pack-memory` 的两路径字节等价仍只有手工冒烟、未进门禁；P1 实验内核（`tools/agent/native/conv_feats_opt.c`）不接生产。

**门禁**：`bun run check` 绿（tsc + 全量根套件，27s）；`bun run build` 绿；
新增 `tests/native-parity.test.ts`（8，含 eval 侧 `feat` 记账用例）与 `tests/pack-memory-parity.test.ts`（3），
`tests/agent/rollout-runner.test.ts` 扩到 32（含 native 臂反超 node、`nativeSha` 缓存失效、`parseBench`）。

---

## §2 x20-rebirth it19 rollout 208s 复盘：权重并行下发 + kept 短路径 + tail-join grace 默认 0（2026-09-19）


**一句话**：it19 `rollout_sec=208.4s` 不是仿真慢（真采集 ~26s / 12%），而是 volume 补波
每波重跑「串行权重 POST + tail-join grace 30s」叠出来的墙钟。三处收紧 + GBK 门禁修复。

### 根因（training-loop.log it19 时间线）

| 阶段 | 耗时 | 说明 |
|------|------|------|
| 权重 POST w0 | 50s | 串行 6 节点，单节点 7–12s（purged 整包上传） |
| 真仿真 w0 | 21s | 124/124 局 |
| tail-join grace | 30s | 结果已齐仍等僵尸 worker |
| 补波 w1/w2 同构 | ×2 | kept 仍整包 POST + 又各 30s grace |
| **合计** | **~209s** | **仿真仅 ~26s** |

- 权重 POST 原为裸 `for nd in nodes` 串行；ping 早已 ThreadPool 并行（v4.0）。
- 补波时 agent 返回 `kept`（同 sha 幂等），但 HTTP body 仍整包上传。
- `tailGraceJoinSec` 默认 30s：all_settled 后在飞副本只剩竞速输家，结果注定被 dedup
  丢弃——等待无数据价值；旧实现的问题是「无上界」（join window+taskTimeout≈2700s），
  不是「必须等 30s」。

### 改动

1. **`common.distribution.post_weights_parallel`** + dispatch/eval_dispatch/batch_eval 接线：
   ThreadPool 并行 POST，日志按配置顺序回放。`pure_collect_sec` 锚点**不变**
   （仍 = 全部节点权重就绪时刻）。
2. **kept 短路径**：`GET /v1/weights/cached`（头 X-Weights-Sha256 / X-Kind）→
   命中则不传 body 直接 kept。旧 agent 404 → 回退完整 POST。trainer
   `post_weights` 内先探针；agent `sampler-agent.ts` 新增该 GET + 纯函数
   `weightsCachedInBucket`。
3. **`resolve_tail_join_sec`**（`trainer/dispatch.py`）：all_settled/halt 默认 **0**；
   窗口到期未齐默认 5s（`tailGraceJoinSecDeadline`）。policy 可覆写（e2e 用 2s）。
4. **同 it 波次权重复用**（本条追加）：`common.distribution` 进程内 `_WEIGHTS_PUSHED[wver]→nodes`。
   `partition_weights_nodes` 拆 reuse/need；补波只对 need POST。ping/codeHash/bun
   exclude 时 `forget_weights_node`。`post_weights_parallel` 成功后自动 note。
5. **边分发边开采 + rollout 口径**（用户 2026-09-19，DECISIONS §2026-09-19-rollout-pipeline-metric · 全文 → 本文件 §9）：
   `pure_collect_sec` = **权重开始分发 → 样本齐可交 PPO**（`last_settle − t_dist_start`，
   含与采集重叠的分发墙钟）。`post_weights_parallel(..., on_alive=)` 每节点成功即 spawn
   采样线程；local/reuse 先开采。旧口径「末局 − 全节点 ready」作废。
   **多波聚合**：`worker/reports.aggregate_rollout_collect`——volume 各波带
   `weights_dist_start_ts`/`collect_end_ts`，`combine_reports` 压成 it 级
   `min(start)→max(end)`（首波分发→全部样本齐）；iteration 事件写
   `rollout_collect_aggregated` / `rollout_collect_waves`。
6. **连续配额采集 VOLUME_RULE_V2**（用户 2026-09-19，DECISIONS
   §2026-09-19-volume-continuous-quota）：**退役离散补波**——串行 volume 路径改为
   `loop_core._volume_collect_continuous`（S4 第十八刀后搬到 `trainer/loop_volume.py::TrainingVolume`，
下文方法名与路径不变）：读账本 → 按分关差额+软停
   （`collected+inflight*est_s≥quota` 不再派）→ 小批派发 → 直到达标/game_cap/
   batch 安全阀。种子 `(it,stage,k)`；`resume.trailing_stage_samples_per_game`
   提供 est_s。wave 纯函数保留（旧 e2e）；生产不再走 `_volume_topup`。
7. **GBK 门禁**（`docs/nn/engineering.md` §3 同源）：`test_remote_iter_real_bun` / `test_tpu_probe_notebook`
   改 `tests.subproc_util.run_utf8`；`bun_version` 三处显式 `encoding=utf-8`。
   real_bun 另补 `lives_override=1`（exporter 2026-09-19 起无 flag 即响亮失败）。

### 未做（有意）

- **边分发边开采**：会改 `pure_collect_sec` 用户口径（起点 ≠ 全部权重就绪）——属决策项，
  不在本次执行范围。
- volume 多波跨波聚合 `pure_collect_sec`：dashboard 在无 dist 字段时仍回退
  `rollout_sec`（整段墙钟）；观测口径问题，非调度路径。

### 回归

- `nn-training/tests/common/test_dist_weights.py`（探针命中/404 回退/并行顺序）
- `nn-training/tests/trainer/test_tail_grace.py`（grace 默认 0 / deadline 5s）
- `e2e/test_run_rl.py::test_it_tail_join_grace_v317`（policy 覆写仍有界）
- `tests/dist-agent.test.ts` weightsCachedInBucket
- `bash tools/githook/nn-python-gate.sh` 绿（1243+ 用例）
- 根 `bun run test` 绿

### 预期效果（量级，非承诺）

- w0 权重：串行 ~50s → 最慢节点 ~10s（并行）+ 探针。
- 补波 kept：~16–20s/波 → ~2s/波（只探针）。
- tail grace：30s×3 波 → 0s（all_settled）。
- it19 同类轮次 rollout 墙钟有望从 ~200s 压到 ~40–60s（仿真 + 少量调度）。

---

---

## §1 in-loop eval 墙钟：软等可配（180s→30s）+ 本机份额提前放行（2026-09-17）

**为什么记这一笔**：用户检查训练流程后确认「eval 已藏进下一轮 PPO」——`_dispatch_delayed_eval(it)`
排在 `_serial_ppo(it)` **之前**、读归档 W(it-1)、事后只软等（`select_delayed_eval_it(6)==5`）。
但仍有**两段墙钟暴露在 PPO 之后**（写这段时都在 `trainer/loop_steps.py` —— S4 第十七刀（2026-09-24）后这一簇（`_join_eval` /
`_sweep_eval_tail` / `_dispatch_delayed_eval` 等 8 个成员）搬到了 `trainer/loop_eval.py::TrainingEval`；
下文方法名不变）：

```
改前： it6 collect(W5) ─┬─ 派发 eval(W5) ─┬─ PPO(6)  ◄── 节点侧 eval 藏在这里 ✅
                        │                 └─ _join_eval：软等 ≤180s（硬编码）❌①
                        └─ 本机份额 gate 只在 _join_eval 置位 ⇒ 本机 eval 局
                           在 PPO 收尾后才开跑（local_slots ≈ 5% 语料）❌②

改后： ① **不站等固定秒数**：尾巴交下一轮 rollout 收官这个自然边界收拢（_sweep_eval_tail，非阻塞）
          应急旋钮 policy.evalJoinSoftSec **缺省 0**（>0 = 回到 “PPO 后最多站等 N 秒”）
       ② 本机份额按「本轮 PPO 是否占本机核心」分档放行（policy.evalLocalEarlyEpochs，默认 1）
          · 远端 PPO（--ppo remote）/ 整轮上云（rollout=node）/ stream 轮
              → immediate：本机核心此刻空闲 ⇒ 派发即开闸（节点 hold_for_local 预留同步解除）
          · 本机 PPO → last_epoch：末 early 个 epoch 完成即开闸（复用 ppo_update 的
              on_epoch_done 钩子，判据 `ep_done >= epochs - early`，与吞吐 T4 预采同口径）
          · early=0 → on_join：维持 R6 原语义（纯让位）
          · 远端降级本机（_serial_ppo 落到本地）⇒ _regate_local_eval 收回我们提前放的 gate
```

**为什么是“边界收拢”而不是“站等 N 秒”（2026-09-17 同日修正）**：固定秒数两个方向都错——
尾巴早落地就白站（最常见），尾巴更晚就照样丢。尾巴在**下一轮整段采集**（分钟级）里自己能跑完、
自己写 summary（wver 键控、续跑幂等），所以到下一个自然同步点（下一轮 rollout 收官，即
`_dispatch_delayed_eval` 入口；另加收官 `_drain_pending_eval`）只需零成本观测/清账：已收官的
打一行 `tail settled during rollout`，还在跑的（异常：节点慢/挂）打 WARN 后交后台——时间基准用它
**自己的** `eval_window_sec`（不引入新魔数），它自己的 deadline 会结束它。intent/goal 模式**不动**：
止损判门要吃同轮 summary，仍走全预算 join（`window+60`）。

**验证**：`nn-training/tests/worker/test_eval_timing.py` 新增/更新为 16 例（含「缺省零 join」「边界收拢」）——旋钮读数与坏值回落、放行档三分支、
`early_epoch_reached` 边界（early=0 / early>epochs）、派发即放行 + 降级收回、本机 PPO 未放行 /
epoch 钩子到点放行 / `evalLocalEarlyEpochs=0` 不加钩子、缺省零 join + 边界收拢（已收官/在跑/应急旋钮>0/无尾巴）、`evalJoinSoftSec` 应急值超预算夹回。
门禁：`e2e/test_run_rl.py -k "eval_deferred|eval_post_ppo_weights|eval_local_gate|tail_join_grace|early_race"
5 passed`；nn python 全量 **绿**（**1200 passed / 3 skipped，第一次无 any deselect/跳过**——
`docs/nn/engineering.md` §10 记的那条平台性存量红已在 §1.1 修掉）；ruff + mypy 干净。

### §1.1 顺带清掉存量红：盘符/UNC 路径在任何平台都被拒（2026-09-17）

**红点**：`test_remote_iter::test_spec_argv_weights_must_be_relative` 在 Linux 上恒失败——
`_iter_rel_path`（`common/protocol.py`）只挡 `..` / `~` / POSIX 绝对路径，`os.path.isabs` 与
`Path.is_absolute` 都只看**当前内核**规则 ⇒ `C:/weights.json` 在 Linux 上静默过门。
这不只是“测试红”：Windows 盘符路径真能过 hub 的门，到节点上却指向**宿主盘**（或直接跑挂）——
节点的 cwd 契约不随 hub 内核变。

**修**：`_iter_rel_path` 增两条跨平台判定（只多拒、不放松）：盘符前缀 `^[A-Za-z]:`（绝对值与
**drive-relative `c:x`** 都算）与 UNC（`\\host\share`）。回归用例扩为参数化 5 例（`C:/`、`C:\`、
`c:weights.json`、两种 UNC）+ 一条反向断言（`weights.json`、`sub/dir/w.json`、`./w.json`、
`w-1.2.json`、`a_b/c.json` 照旧放行，防收紧误伤正常相对路径）。修前 4/5 参数化用例红（`//host/…`
本就命中 `os.path.isabs`），修后全绿。

**门禁**：`nn-python-gate.sh` **1200 passed / 3 skipped，rc=0**（首个无 deselect、无跳过的全绿）；
ruff + mypy 干净。

**仍暴露的墙钟（有意保留）**：① 收官 drain（`_drain_pending_eval`，无 PPO 可藏，
≤min(window+60,600)s）；② intent/goal 全预算 join。per-tick 主链现在**不为 eval 站等一秒**。
另：stream 路径「标签超前一轮 + 同 iter 双点」的缺陷**未动**（`--ppo remote` 下不可达，本地
stream 腿才可见），已在上一轮的流检查中记录，待单独处置。

### §1.2 in-loop eval 的本机只做兜底（2026-10-26 改判）

**用户口径**：训练课程时 in-loop eval 只有在 rollout/eval 集群**全部不可用**时才启用本机；
健康集群上本机不参与。**本条取代 §1 中「本机份额按 PPO 是否在本机分档放行」的 in-loop 适用范围**：
`local_gate_release_plan` / `evalLocalEarlyEpochs` 与尾段预留（`[local tail-reserved ×N]`）
收窄为**份额模式 / 手动 evalA / B/C** 专用；in-loop 走 `local_fallback_only=True`。

**根因（不是单行写错）**：`_dispatch_delayed_eval` 在单一 PPO 路径下恒建并置位 `local_gate`
（`ppo_remote=True` ⇒ `local_gate_release_plan` 恒 `immediate`），`EvalDispatcher` 把
「有 gate + slots>0」当作固定本机份额 ⇒ 每轮先建冻结快照、预留 `min(4,total)` 局、在节点门之前
孵化 4 条 `eval-local`；节点 worker 的 `hold_for_local` 又把最后 4 局留给本机。

**改判后的判据**：只认 `nodes_ok`（通过 eval 能力门 + 权重 POST 成功的节点）。
`len(nodes_ok) > 0` ⇒ 本机 0 线程 / 0 局 / 不预留；`len(nodes_ok) == 0` ⇒ 才按
`policy.evalLocalSlots`（缺省 4，0 = 连兜底也不跑）启动本机，读派发时冻结快照。
**不在轮中接管**：派发后节点全掉，由下一轮幂等派发或收官 drain 补缺口。
手动 `evalA` / B/C / 离线 eval 的份额语义不变。

**落地**：`trainer/eval_dispatch.py` 新增 `local_fallback_only`；`trainer/loop_eval.py`（per-tick /
drain）、`trainer/loop_baseline.py`（it0）、`trainer/rollout_phase.py`（stream 旧路径）四处接线。
**回归**：`tests/trainer/test_eval_dispatch_resilience.py`（健康纯远端 / 无节点兜底 / POST 全败兜底 /
slots=0 skip）、`tests/trainer/test_eval_local_fallback_guard.py`（四个派发点源码守卫）、
`tests/worker/test_eval_timing.py`、`tests/worker/test_baseline_eval.py`、
`e2e/test_run_rl.py::test_eval_fallback_only_healthy_remote`。

---


## §13 决策正文归档（搬自 `DECISIONS.md`，2026-09-23）

> 2026-09-23 把 `DECISIONS.md` 里这些条目的**正文全文**搬到这里（索引行与编号仍留在
> `DECISIONS.md` —— 编号永不重排）。锚点 = `### §<旧编号>`。

### §2026-09-12-rollout-flag-bug（2026-09-12，local rollout 3命1星污染事件；已修、已记录、暂不重训）

- **背景**：`nn-training/biz/cmd.py` `build_rollout_cmd` 用 `f"--{k}"` 拼 override 键
  （`lives_override`/`player_level` 下划线），而 `tools/sim/export-rl-rollout.ts` 只认连字符
  `--lives-override`/`--player-level`（未知 flag 静默忽略）⇒ **local 直跑全程以 hard 缺省
  （3命1星）执行，远端节点以课程覆盖（1命0星）执行**。commit `1ee8955`（2026-09-12 16:55）
  修复（下划线→连字符，`tests/worker/test_rl_cmd.py` 锁死口径）。bug 自 `e828331`（2026-09-02 22:55，
  M1 配置化）引入。
- **污染范围**：e828331 → 1ee8955 之间所有课程的 **local 直跑 rollout 轨迹**（PPO 吃进
  3命1星环境的样本）。各课程 local 局占比实测（`tmp/<course>/dist-agent-meta.jsonl`）：
  c4-kb1 **39.1%**、c4-margin 28.3%、c6-gae 21.1%、c5-gae/c5-margin/c5-ent ~14-15%、
  c6-margin/c6b-margin 11-13.6%、c5-tick/c6-pickup 13.3-13.8%。**样本量权重更高**：it160
  local 45 局 7204 样本（avgTicks 1595）vs remote 105 局 11631 样本（avgTicks 1103）⇒
  c6-gae 污染在 PPO 中的实际权重 ≈ **38%**（> 局数占比 21%，3命局活更久）。
- **关键事实（判定可信的依据）**：eval 链路（`export-eval-game.ts` + `run_local_eval_game` +
  sampler-agent）与 rollout 命令模板（cmd.py）是**两套独立代码**，eval 一直用正确连字符
  flag ⇒ **所有 eval 口径结论（c5-gae 55% 爬升、c6-gae +7pp 等）未被污染**。修复后实测
  it160 归档权重 1命0星采样 rollout = 27% ≈ eval 29% ≈ 配对 30%，三口径回归一致。
- **c6-pickup 探针（污染窗口内训的 it35，修复后评估）**：c6 关 seeds 0-99 配对
  **38% vs 起点 23% = +15pp，McNemar p=0.025 显著**；且高于 c6-gae 160 轮的 30%（in-loop
  eval it5=38%/it35=34% 同步确认，非单点假象）。污染排除：污染更重的 c6-gae 反而不如它 ⇒
  **38% 落在 wPickup 1.5→3.0 杠杆上（唯一变量）**，道具杠杆真效初证。
- **处置（用户拍板）**：① 已收官课程（c5-gae/c6-gae/c5-tick 等）**不重训**——判定全走 eval
  （干净），权重保留作 bc/参考，但出身含 X% 多命样本需知情；② c6-pickup **暂不重启**
  （it36 权重 PPO 未完成即停，归档停在 it35；训练进程内存旧 cmd.py，修复不会热更新）；
  重启时须用修复后代码、以 c6-pickup.it35 为 bc 续跑 it36+。
- **违反后果**：任何人拿 training_log 的 rollout winRate 当能力口径（虚高 17pp 量级）；
  任何人把污染窗口课程的权重当作"纯 1命0星数据"训出的（引用前必须查本条目占比表）；
  任何人未经"修复后代码 + 冻结快照"就用本地直跑出教训性结论。

---

### §2026-09-19-rollout-pipeline-metric（2026-09-19，边分发边开采 + rollout 耗时口径，用户定义）

- **口径（用户拍板）**：rollout 耗时 = **权重就绪开始分发 → 所有样本采集完毕可交 PPO**。
  `pure_collect_sec` = `last_settle − t_dist_start`（**含**与采集重叠的分发墙钟，端到端）。
  旧口径（2026-08-24：末局结算 − **全部**权重分发完毕）作废——在「先等全节点再开采」下
  把分发墙钟藏进 net/dist_phase，volume 多波时 dashboard 显示的 rollout 与真实采集周期脱节。
- **实现**：`common.distribution.post_weights_parallel(..., on_alive=)` 每节点 POST 成功即回调；
  `trainer/dispatch.py` 先起 local/reuse 采样线程，need 节点后台 POST 成功立刻 spawn（边分发边开采）。
  `weights_dist_start_at` / `weights_dist_done_at` 作诊断锚点；`dist_phase_sec` 仍为
  ping→权重分发完成（与采集重叠部分不再从 rollout 里抠掉）。
- **备选与否决**：保持「等全节点 ready 再开采 + pure_collect=末局−全 ready」——否，与用户
  端到端口径冲突，且 it19 实测串行分发 50s×多波白白空转；rollout 只记纯仿真（末局−各节点
  自 ready）——否，用户明确要「开始分发→样本齐」一体读数。
- **落地**：`common.distribution.rollout_collect_sec` / `partition_weights_nodes` / `_WEIGHTS_PUSHED`
  同 it 补波复用；dashboard `phaseSecs` 注释同步。DECISIONS 本条 = 口径变更备案（防再
  「优化」回旧锚点）。
- **多波聚合（同日补充）**：`worker/reports.aggregate_rollout_collect`——volume 各波报告带
  `weights_dist_start_ts` / `collect_end_ts`，`combine_reports` 压成 it 级
  `pure_collect_sec = min(start)→max(end)`（首波分发→全部样本齐，含波间空隙）。无 ts
  时回退 max(per-wave) 并标 `rollout_collect_aggregated=False`。iteration 事件附加
  `rollout_collect_aggregated` / `rollout_collect_waves`。

---

### §2026-09-19-volume-purecollect-stale-merge（2026-09-19，bugfix：指标表 rollout 时间轮轮累加）

- **背景**：x20-powered/x20-snowball 的 `pure_collect_sec`（指标表 rollout 列）it1≈30s
  起每轮 +70~100s，it6 达 425s；同轮真采集 `rollout_sec` 始终 ~25–36s。
- **根因**：`_volume_collect_continuous` 收官时 `combine_reports([self._report, combined])`，
  而 `self._report` **未在轮初清空**——仍带上一轮 `weights_dist_start_ts`；
  `aggregate_rollout_collect` 的 min(start) 被钉在 run 起点，pure_collect ≈ 累计墙钟。
  同路径 `totalSamples` 也被跨轮相加（jsonl `samples` 虚高；`transitions_collected` 正常）。
- **备选与否决**：在 combine 前手工剥掉 prior 的 ts —— 否，prior 整份都不该进本轮报告
  （games/score 会双计）；dashboard 改读 `rolloutSec` 回避 —— 否，掩盖错误账本；
  保留跨轮 combine「凑完整 run 窗口」—— 否，与用户定义的「本轮采集」口径冲突。
- **决定**：轮初 `self._report = {}`；continuous 收官只采纳本轮
  `adopt_volume_report(combined)`（无 batch 时返回**合法空 shape** `combine_reports([])`，
  绝不返回 `{}` —— 否则 `_log_report`/events 读 `games` KeyError，2026-09-19 同日回归已修：
  combine 跳过空 dict、日志/events 用 `.get`）。历史 jsonl 的
  pure_collect/samples 累加行**作废对照**，请改看同轮 `rollout_sec`/`transitions_collected`。
- **违反后果**：任何把上一轮 `_report` 再 combine 进本轮采集的改动，都会让指标表
  rollout 列再次单调暴涨；任何让 volume 收官后 `_report` 停在 `{}` 的改动都会
  在 `_log_report` 打 KeyError 打死 trainer。
- **落地**：`nn-training/biz/reports.py`（`adopt_volume_report`/`empty_collect_report`/combine 跳空）、
  `loop_core.py`（轮初复位 + continuous 恒 adopt）、`loop_steps.py`/`events.py`（.get）；
  回归 `tests/worker/test_rl_reports.py::test_adopt_volume_report_*`。

---

### §2026-09-19-m1-eval-python-dispatch（2026-09-19，m1-eval 分派链回归 Python：TS 只写 spec/读行/打分）

- **决定**：上一轮的「仍留的重复」点名的就是 `m1-eval.ts` 自己的分派链（判门/rescan/尾竞速/权重下发
  ≈300 行）。用户裁定同一口径——**Python 侧已有实战版，别再在 TS 重建**。新增
  `nn-training/trainer/eval_m1_once.py`（spec → `trainer/batch_eval.BatchEvalRunner` → 逐局行），TS 只做
  「写 spec → 经 nn-py-safe.sh 调 Python → 读回逐局行 → scoreV7/报告/HTML/banner」。
- **边界（明确划出，不是半途而废）**：只有**分派**回归 Python。`--no-dist` 仍走本机 in-process
  worker 池——那是游戏引擎本身、不涉节点通信，且 `tools/perf/scan-intent-concurrency.ts` 正是量它的
  并发度；非分派 policy（`nn` 走 `--weights-dir` 自动发现、无文件可上传，`intent`/`intent-oracle`
  与 cadence 探针）也留在本机池。`goal-god` **不再分派**：远端 goal 执行器需要 goal 权重桶，
  而它按 kind='none' 分派时远端必然缺权重（旧实现看似分派、实则不可用）⇒ 要跑用 `--no-dist`。
- **Python 侧三处扩展（都是加法；既有调用方行为逐字节不变）**：
  1. `trainer/batch_eval.py`：`kind` 由 policy 推（`KIND_FOR_POLICY`：intent-exec→'intent'、goal→'goal'、
     nn/god→'rollout'），**上传与查询同 kind**（此前写死 'rollout' ⇒ intent/goal 一律 409）；
     `include_scorable`（默认关；True 时逐局行多带 agent 报告的原始 `scorable` = scoreV7 的完整输入，
     原样回传、不做字段级搬运 ⇒ 不可能两端漂移）；unit 的 `lives`/`level` 缺省 = **不覆盖**
     （difficulty/关卡默认说了算；写死 3 会把「难度默认」硬编码成常数，改难度即错）。
  2. `trainer/eval_m1.py`：`subprocess.run(text=True)` 补 `encoding="utf-8", errors="replace"`——父进程不传
     encoding 时按 locale 解码（zh-CN Windows = cp936），而 m1-eval 的 stderr 带中文 ⇒
     UnicodeDecodeError 被 `dispatch_eval_bg_m1` 的 except 吞成「clean eval failed (ignored)」，
     **干净评估静默消失**（2026-09-19 实测：本地/分布式两种调用都复现；与 gate_check §30 同类坑，
     那边靠 ensure_ascii 免疫）。
  3. 两个一次性入口（m1 / course）把 `sys.stdout` 改道 stderr：训练栈 `biz.log.log()` 按设计写 stdout，
     而这两个入口的 stdout 是调用方的**产物通道**（m1 的 JSON 报告 / 课程行）——实测 `[dist] weights[…]`
     行混进 stdout 后 `json.loads(stdout)` 取 perGame 会**静默失败**（D5(a) 入账缺口）。
- **验证（真集群 + 真消费方）**：
  - 三种分派 policy 实跑（`god` / `intent-exec` 用 `tools/gen-intent-weights.ts` 生成的全尺寸权重 /
    `goal` 用形状合法的合成权重）：6 节点在线、配置 `rl.local_slots: 0` ⇒ 逐局 `node:…` 全远端、本地 0；
  - **跨 runner 对拍**（同 stage/seed/权重，dist=export-eval-game vs 本机池=sim-worker）：逐字段一致，
    唯一差异是 `firstKillTick` ±1 tick 的采样口径（scoreV7 suite 完全相同）；
  - **训练循环真入口** `trainer/eval_m1.py::run_clean_eval` 实跑 35 关 × 1 seed →
    `winRate=0.714 total=35 cleared=25 error=0 retries=0 perGame=35`；
  - 断点：dist 走 Python run dir 台账（二次运行 `already settled — skip`，0.0s；`--fresh` 才清），
    本机池仍走 TS ledger（`ledger resume: N/M already settled`）——两套各自完整，不叠加。
- **门禁**：根 `bun run check` 绿 · `nn-python-gate` 绿（ruff/mypy）。新增 Python 6 例
  （spec→unit 归一/行映射/kind 表与 DISPATCHABLE 对齐）+ TS 7 例（spec 构造/行映射/白名单）。

---

### §2026-09-21-goalnn-native-features-engine（2026-09-21，落地 `plan/rollout-eval-opt.plan.md` §4：native 内核进入**生产** features 路径）

**背景**：Student `features` 是 rollout/eval 的绝对大头（本机实测：TS 52.4ms / wasm 6.0ms /
native 2.6ms per forward；每局 ~236 次调用 ⇒ 单局 sim 1338ms 里九成）。native 与 wasm
**逐字节一致**（`tests/native-parity.test.ts` 现为门禁，8 次随机输入 pooled+bufA 逐位相等），
但「怎么接进生产」此前没有任何裁决：进程模型没定、跨平台字节一致没保、资产分发没写。

**决定**：

1. **单一咽喉 + 选择链**：`src/nn/conv-wasm.ts::runStudentFeatures` = `native → wasm → TS`，
   `infer.features` 只调它 ⇒ rollout 与 eval **同引擎**（T4 免费达成）。native 失败一律回落，
   调用方永不感知；TS 实际生效时 `noteFeaturesTs()` 记账（防「以为开了加速其实在 TS」）。
2. **进程模型 = 共享库 + `bun:ffi`（同步零 IPC）**，不是「CLI + 常驻子进程」。features 是
   **逐决策顺序依赖**的（动作→下一状态）⇒ 跨决策不能批量；而本机进程启动实测 42–54ms/次
   （`cmd.exe` 42.1 / `hostname` 54.4，n=30），×236 次/局比整局 sim 还贵 ⇒ 起进程 = 负优化。
   FFI 每次调用 ~0.5µs，且 `in16/pooled/bufA` 直接以 JS 数组地址传入（连 wasm 的拷进 48KB+
   回拷 169KB 都省了）。代价：**native 只在 bun 引擎可用**（node 无 FFI，不做 napi 插件）——
   故 bun 臂的基准数字就是 native 的数字，与 node+wasm 比完再定引擎（见第 5 条）。
3. **准入 = 本机首用 attestation**：加载后先拿**真实权重**做 3 次 native↔wasm 逐字节对拍，
   过了才投产；不过 / 库缺失 / ABI 不符 / 参考不可用 ⇒ 本进程关闭 + 一行 warning；
   运行期任何异常 ⇒ 本进程**永久**关闭（不静默重试）。理由：节点是异质的，
   「本机 8/8 逐位一致」不能外推，只能在**本机**验（评审 B2/B4）。
4. **构建钉死 flags + 指纹**（`tools/agent/native-build.ts`）：`-O3 -ffp-contract=off
   -fno-fast-math`（x64 另加 `-mavx2 -msse4.2`；**已被 §2026-09-21-goalnn-native-prebuilt-distribution
   第 3 条修订为 `-mavx -msse4.2`** —— 收益已由 AVX1 吃满，AVX2 只多 ~2% 而代价是老 CPU SIGILL），
   **禁 `-march=native`** —— 它会打开 FMA/
   AVX-512，而 clang 默认 `-ffp-contract=fast` ⇒ 乘加融合 ⇒ 与 wasm 不再逐位、跨节点
   shard 字节抖动。产物 + `native-build.json`（源码 sha + flags + cc 版本 + 产物 sha）
   落在 `tmp/native/`（gitignored）；`--check` 判「盘上产物是不是这份源码编的」。
   native 侧**单源**：共享库与对拍 CLI 都链接 `src/nn/native/conv_feats_native.c`。
5. **引擎选择纳入 native 臂**：`tools/agent/engine-bench.ts` 改为调用**生产入口**（不再自绘
   wasm 内存布局——旧版按 v2 的 16 通道算、v3 已是 18 通道），输出 `BENCH` + `BENCH-ARM`；
   `chooseByBench` 语义不变（node 需快过 bun 臂 3% 才入选），但 `EngineChoice` 新增
   `bunArm/nodeArm/nativeSha`，**native 库指纹进缓存键**（重建过就重测）。
   资产进 bundle（`ensureNativeAssets`）+ 构建失败/缺库只降级不抛。
6. **记账**：shard manifest 新增 `feat`（`native|wasm|ts`）；**不进 `data_fp`**
   （`protocol.py::data_fp` 只对 dir/wver/stage/seed 求 sha，已核）。

**备选与否决**：

* **常驻子进程 + 二进制分帧 IPC**——否：见第 2 条的实测（42–54ms/次 vs 236 次/局），且要自己
  写同步管道读（Node 侧 pipe 非阻塞、`fs.readSync` 要 EAGAIN 重试），复杂度全换来负收益。
* **让 wasm 与 native 共享同一份 C 源**——否：wasm 内核用 `wasm_simd128` intrinsics，**改它就是
  改产品字节**（= 新 era，浏览器路径也要重验）。改为「native 侧单源 + 两侧逐字节对拍进门禁」。
* **用 golden 哈希替代本机 wasm attestation**——暂不做：省下的只是 ~10ms/进程，却要多维护一套
  golden 版本化；本机 wasm 参考一直都在（缺 wasm 时本模块直接关 native，保守优先）。
* **`-march=native` 换一点速度**——否：见第 4 条。
* **node 侧也用 native（napi 插件 / node-gyp）**——否：要每个节点有编译工具链 + ABI 随 node
   主版本漂，收益已被「bun+native < node+wasm」覆盖（本机 2.66ms vs 3.52ms）。

**gate**：`tests/native-parity.test.ts`（7 例：共享库 8 次逐字节 / 参考 CLI 逐字节 /
架构守卫 / 选择链 / 库路径候选 / poison 库 attestation 守卫 / 指纹过期）；
`tests/agent/rollout-runner.test.ts` 32 例（含 native 臂反超 node、nativeSha 失效、parseBench）；
`bun run check` + `bun run build` 绿。实测（`bun tools/sim/perf-conv-wasm.ts`）：
TS 52.4ms / wasm 6.0ms / native 2.6ms（**对 wasm 2.3×、对 TS 20×**）；
单局端到端（同 seed 同权重、x20-clutch.it99、2400 ticks）：**1447ms → 853ms（1.70×）**，
outcome/score/kills/ticks 完全一致；引擎选择实测 `bun 2.66ms[native] vs node 3.52ms[wasm] → bun`。

---

---

### §2026-09-21-goalnn-native-prebuilt-distribution（2026-09-21，落地 `plan/rollout-eval-opt.plan.md` §2.5/T2：native 库改「训练机交叉编译 + 随仓库分发」）

**背景**：原 T2 是「节点上自己 `bun tools/agent/native-build.ts` 编一次」。用户提问（2026-09-21）：
「rollout 节点机器上可能没有 clang，能本机编译出所有平台的 native 库直接给它们使用吗？」——查节点池
（docs/goal-nn-handoff.md §4：self(win) / mac / a95·a96·a97·a98(Android-Termux) / lite / gcs）可见节点是
异质的且**多数没有 clang**，原设计等于 native 臂在远端永远开不起来（只会得到「编译器不可用」一行）。

**决定**：

1. **训练机交叉编译 6 目标入库**：`src/nn/native/prebuilt/<platform>-<arch>/conv_feats_native.{dll,so,dylib}`
   + `manifest.json`（源码 sha + flags + cc 版本 + 每目标产物 sha，共 ~78 KB）。目标 = `win32/linux/darwin ×
   x64/arm64`。分发通道就是既有的 `git pull`（节点升级本来就是同一分支 ff-only）。
   **Termux 不单列目标**：它 `process.platform=linux`、arch=arm64 ⇒ 用 linux-arm64 那一份。
2. **内核改免 libc（freestanding）**：交叉编译时只有 Windows 的 MSVC 头/库、没有目标平台 sysroot，
   一旦 `#include <string.h>` / 引用 `memset/memcpy` 就链不出来（`-nostdlib`）。内核里 padding 的零填与
   整行拷贝改为本地 `cf_zero/cf_copy`（float 按值赋值，语义与 memset/memcpy 逐字节等价 ⇒ 不改结果）。
   收益：产物**零动态依赖**（无 DT_NEEDED / LC_LOAD_DYLIB / PE 导入表）⇒ 同一份 linux-arm64 在
   glibc / musl / **bionic(Termux)** 上都能 dlopen，不必为 Termux 单独出目标。
3. **x64 只到 AVX1（`-mavx -msse4.2`），不用 `-mavx2`**：实测量化（ffi 微基准，x20-clutch.it176）
   SSE2/SSE4.2 = 3.46–3.53ms · AVX1 = 2.60–2.64ms · AVX2 = 2.51–2.59ms ⇒ AVX1 已拿到全部收益（~27%），
   AVX2 只多 ~2%；而 prebuilt 是**发给别人**用的，`-mavx2` 的代价是「2013 年前的 x64 CPU 直接 SIGILL」。
   依旧**禁 `-march=native`**（FMA 收缩 ⇒ 与 wasm 不再逐位，见 §2026-09-21-goalnn-native-features-engine 第 4 条）。
4. **新鲜度判断只在仓库侧**（`--check-prebuilt` + `tests/native-prebuilt.test.ts`），**不做运行期源码 sha 校验**：
   提交时 prebuilt 与源码必然同源（门禁钉死）；而运行期真闸门始终是**首用 attestation**（真实权重下
   native↔wasm 逐字节，不过即关 native + 响亮回落）。节点上多读 3 个源文件换不来更安全的结论，只会把
   「库在 bundle 里、源码不在」这种正常情形误判成不可用。
5. **解析顺序统一为 env → prebuilt → 本机构建**（`src/nn/native-conv.ts` 与 `tools/agent/native-build.ts::resolveNativeLib`
   两处同序，因 src/ 不许依赖 tools/ 而各写一份）。prebuilt 排在「本机构建」之前：它是所有节点都会拿到的
   那一份，让本机也用它 = 暴露差异的机会最多。**节点因此完全不需要编译器**。
6. **prebuilt 放在 `src/nn/` 下 ⇒ 进 codeHash 集**（`tools/agent/codehash-files.txt` 的 `src/nn/`）：换了库
   就触发一次正常的节点升级波（与 `src/nn/wasm/conv_feats.wasm` 同一先例：受跟踪的构建产物）。
7. **云机通道也要带库（`ts_code.zip`，2026-09-21 用户点名）**：离线训练任务的 rollout 在 PPO 云机上
   执行（`kind=iter`：训练侧把 TS 运行时打成 `ts_code.zip` 下发，worker 解到 `ts_cache/<sha>` 后跑
   `bun tools/sim/export-rl-rollout.ts`）——云机**既没 clang 也不持仓库**，所以那条白名单
   （`src/**` + `tools/**` 的 `.ts/.jsonc/.wasm`）漏了库就等于「无库可加载 ⇒ attestation 跳过 ⇒
   **静默**回落 wasm」。故新增 `TS_CODE_BINARY_DIRS = ("src/nn/native/prebuilt",)` +
   `TS_CODE_BINARY_SUFFIXES = (".dll",".so",".dylib")`（**只对该目录生效**，不给 `.so` 开全局口子），
   6 个目标全带（云机 arch 打包时未知），二进制写 `0755`，目录缺失则 `HubClientError` + 提示重建命令。

**备选与否决**：

* **让节点各带工具链**——否：异质（Windows/mac/Android）且多数装不上/不该装；也要为每台机器维护编译
  环境，收益却只是「native 在少数机器可用」。
* **hub 侧下发二进制 / LFS / 独立 CDN**——否：节点升级链路已经是 git pull；多一条分发通道就多一处
  版本错配与运维面（且 codeHash 升级波无法覆盖它）。
* **`-march=native` / `-mavx2` 换一点速度**——否：见第 3 条（AVX2 收益噪声级、代价是 SIGILL）。
* **追 COFF 字节可重现**——不追：lld-link 的 `/Brepro` 把 TimeDateStamp 换成含临时 .o 路径的哈希
  （`-fno-temp-file` 也压不住），win 两份差 9–13 字节；而正确性靠 attestation、新鲜度靠 manifest sha256，
  都不依赖「重建字节相同」。（linux/darwin 两份**已**字节相同：darwin 需显式 `-no_uuid` + `-install_name`，
  否则 LC_ID_DYLIB 里带临时文件名的 pid。）
* **node 侧也吃 prebuilt（napi）**——否：node 无 FFI（沿用前述条目的否决）。

**gate / 证据**：`tests/native-prebuilt.test.ts`（16 例）——
① 同源：`prebuiltStaleReason` 为空、6 目标 sha/尺寸/ABI 与 manifest 一致；
② 格式与依赖：逐目标断言文件头与架构（ELF ET_DYN/EM_X86_64|AARCH64、Mach-O MH_DYLIB + cputype、
PE `PE\0\0` + machine + `IMAGE_FILE_DLL`）、两个导出符号在、且**不出现** libc.so/ld-linux/libSystem/
KERNEL32/api-ms-win/ucrtbase/VCRUNTIME；有 llvm 时再断言 `llvm-nm -u` 空 + ELF `NeededLibraries []`；
③ 解析优先级（env/prebuilt/local/无，含路径映射）；
④ **真执行**：WSL + python3 ctypes 加载入库的 linux-x64 `.so`，pooled+bufA 与 wasm **逐字节相同**
   （本机唯一能真跑非本平台产物的通道；win32-x64 那份由 `tests/native-parity.test.ts` 在生产入口真加载
   + attestation 3/3 覆盖；darwin/*-arm64 只能靠节点首用 attestation）。
⑤ **云机通道**：`nn-training/tests/remote/test_ts_code_pack.py`（4 例：manifest 每个目标都进包且字节数/可执行位对、
   `.ts/.wasm/native-conv.ts/native-prebuilt.ts` 仍在包、同内容两次打包 sha 相同、缺目录响亮报错）；
   并在 `tests/worker/test_remote_iter_real_bun.py`（真 bun 哨兵）里把 zip 解到临时树、**以它为 cwd 跑 rollout**，
   断言 shard manifest 的 `feat == "native"`（探针验过这条断言是活的：改成期望 wasm 会红）。
   `bun run check` / `bun run build` / `nn-python-gate.sh` 绿。

### §2026-09-23-goalnn-conv-single-source

- **背景**：卷积内核占一步 rollout 的 95%（features ~2.4ms/次），原为**两份实现**：native 纯 C 4oc×4px
  / wasm32 手写 `wasm_simd128` intrinsics 4oc×4px（§368），两者的一致性只靠 `native-parity` 逐字节对拍。
- **备选与否决**：① **全局 8px 单一常量** —— 否：native 白吐 ~5pp（实测 iso 8px 31.8–33.0 vs 16px
  35.1–37.4 GMAC/s；本机端到端 1.47× vs 预计 ~1.5×）；② **wasm 也设 16px** —— 否：wasm 只有
  16×v128 = 64 float 寄存器容量，16px 需 20/16 ⇒ 溢写（实测 locals 373→455 ⇒ 局部变量爆表）；
  ③ **保留两份实现、各自优化** —— 否：同一份算术两份代码 ⇒ 同步链漏编（wasm 漏编 = 静默回落 TS
  = 41ms/forward > 帧预算，仓库记录过的最危险失败模式）。
- **决定**：单源 `src/nn/conv/conv.c`（纯 C，无 intrinsics）编 native 与 wasm32 两目标，差异只有目标
  条件常量 `CF_PW_PX`（wasm 8 / 其余 16）；它**只决定哪些像素进同一条向量寄存器，不改每元素的累加
  次序** ⇒ 两侧输出逐位相同（`native-parity` 是它的守卫）。wasm 产物与 6 个 native 目标**同入** prebuilt
  manifest，`--cross` / `--check-prebuilt` 一次抓全漏编；ABI 统一为单 blob + 4 参 `cf_student_features`。
- **违反后果**：把 `CF_PW_PX` "简化"成单一常量 ⇒ native 白丢 ~5pp 或 wasm 溢写（两者都有实测数字）；
  任何**改动累加次序**的"优化"都会让 `native-parity` 红——那是语义变更（新 era），不在本决策范围内。

---

<!-- OLD-NUMBER-MAP: 自动生成，勿手改 -->


---

> **第二轮归档（2026-10-11）**：`DECISIONS.md` 第三次瘦身把 **2026-09-24 起、正文 >12 非空行**的 **15** 条决策全文按主题落到本节（第一轮 2026-09-23 见上文）。家族分组只归类、只连线，结论与理由一律引原文；`DECISIONS.md` 索引行末尾的指针 = `docs/nn/runtime-opt.md` §13「决策正文归档」· 锚 `### §<id>`。

**家族谱系（同一问题的先后进展按主题归并，先后为时间序）**

- **A｜长驻池：同质化与真就绪**（8 条，2026-09-25～10-07）：`§2026-09-25-local-rollout-serve-pool` → `§2026-09-28-goalnn-persist-prewarm-breaker` → `§2026-09-28-goalnn-persist-homogeneous-serve` → `§2026-09-28-goalnn-local-serve-pool-homogeneous` → `§2026-10-04-goalnn-sampler-workers-physical-cores` → `§2026-10-04-goalnn-sampler-idle-reap-and-task-timeout-fix` → `§2026-10-04-goalnn-cpu-slots-small-full` → `§2026-10-07-goalnn-serve-pool-readiness`
  - 末条决定（原文节录）：判据唯一化 = `w.ready.is_set() and not w.dead`（`_acquire` **只发放**真就绪的）；……
- **B｜引擎池 / IO 上界 / 分关采样**（6 条，2026-10-02～10-08）：`§2026-10-02-goalnn-engine-pool-midround-pin` → `§2026-10-02-goalnn-eval-final-round-and-dropped` → `§2026-10-06-goalnn-rollout-io-ceiling` → `§2026-10-06-goalnn-round-end-scan-ceiling` → `§2026-10-07-rollout-stage-balance` → `§2026-10-08-goalnn-rollout-local-scratch`
  - 末条决定（原文节录）：新 `common/scratch.py`（L0 叶子层）提供落点链（`NN_ROLLOUT_SCRATCH` > `/dev/shm` > `/tmp` >……
- **C｜节点单实例互斥**（1 条，2026-09-29）：`§2026-09-29-goalnn-single-instance-guard`
  - 末条决定（原文节录）：「一个 node = 一个监听实例」是 codeHash 门的前提，必须由 agent 自己保证。起听**之前**做一次……

**家族 A — 长驻池：同质化与真就绪**

### §2026-09-25-local-rollout-serve-pool（2026-09-25，本机腿入池：trainer 自己的两条本机腿接 `--serve` 长驻池）
> 决策 `DECISIONS.md` §2026-09-25-local-rollout-serve-pool。归档 2026-10-11（第二轮瘦身）。

**来历**：用户问「local 节点的 bun 进程是 persist 的吗？如果不是，要改！」。追证结论：**不是**——
`rl/queue_local.py` 的两条本机腿（无可用节点时的整轮 `run_rollout` / dispatcher 本机槽的
`run_local_rollout`）都是**逐局 `Popen`**，而长驻池（`docs/nn/runtime-opt.md` §22）当时只接在
节点侧 rollout 与云机离线 eval 上。本机腿的局往往更短（x20-state-init 一局 ≈250 样本 vs 标准局
≈1290），固定开销占比反而更高；而 state_init 轮的唯一可跑腿正是 `run_rollout`。

**决定**：① 要不要建池由**真 argv**（`build_rollout_cmd` 为第一个 pair 拼出的那份）决定，
`make_local_pool` 只转发给 `serve_pool.make_pool` 的白名单——脚本不在名单里（goal / intent 两种
RL 模式）⇒ None，本轮与本改动前**逐字节相同**（不再抄一份「哪个模式用哪个导出器」的判断）；
② 池宽度 = 本机槽位数，生命周期 = 一轮采集 / 一次 `dispatcher.run()`；
③ 单局硬顶 `LOCAL_GAME_TIMEOUT_SEC=1800`——本机口径一直是「不限」（本机卡住的是自己的终端），
这个数只给池一个「死 worker 最终能被收掉」的兜底，**刻意不加 5s 硬顶**；
④ 回退与熔断完整复用节点侧那一份（池拿不准就地回退逐局 `Popen`，只慢不错）；
⑤ `dispatcher.run()` 拆成 `run()`（只管 try/finally 收池 + 打 `summary()`）+ `_run()`：`_run` 有多条
提前 return，池必须在**每一条**出口收掉（否则每轮留下 `local_slots` 个常驻 bun）；
⑥ e2e 层用 **autouse 夹具**关池（该层 hermetic，不许起真 bun）。

**被否决**：自建一份常驻进程池（= 第二份协议，必漂）· 把 `local_slots=0` 当「纯本机」开关用
（并发配额 ≠ 派发模式，会让配额调参改变采集分布）· 给本机腿也上节点侧那个 5s 硬顶（本机 8 并发单局
p99 已 16.8s，超订更慢 ⇒ 成批变成「kill worker + 回退一次性」，正是 `docs/nn/runtime-opt.md`
§23 的回退放大回路）·
在 `e2e/conftest.py` **模块级** `os.environ` 关池（门禁是 `pytest tests/ e2e/` 一次进程——
实测把 `tests/` 三个真 bun 池用例一并关红）。

**违反后果**：池里留跨局状态（不重建 World）⇒ 账本写「中段起跑」而样本来自别的世界 ·
池不收 ⇒ 每轮留一批常驻 bun 等 stdin · 给本机腿加 5s 硬顶 ⇒ 回退放大回路（runtime-opt §23）·
e2e 真起 bun ⇒ hermetic 层失约且门禁变慢 · 抄一份「哪个模式用哪个导出器」⇒ 新导出器入池时两边漂。

—— 全文（改了什么 / 等价性证据 / 真机 A/B 待办）→ `docs/nn/runtime-opt.md` §26 · 锚 `## §26` ·
同源条目 `§2026-09-25-goalnn-cloud-cpu-ledger`（池的熔断/背压/核数夹取定义在本条）·
`§2026-09-25-state-init-snapshot`（起始分布是池化最容易被突破的一处：restore 换世界）

### §2026-09-28-goalnn-persist-prewarm-breaker（2026-09-28，a95 贡献量 1/10 归因：池启动预热 + 熔断收窄为「只停补位」）
> 决策 `DECISIONS.md` §2026-09-28-goalnn-persist-prewarm-breaker。归档 2026-10-11（第二轮瘦身）。

**现场**：a95（Android/Termux/proot，SM7250，rl-config concurrency 6）rollout 贡献 ≤ mac 的 1/10。
真机取证（adb 上机）：轮参与率 **567/5119**（`ping failed — excluded` 2029 次 + 半路回线 174 次）、
同轮份额 **3.9% vs mac 35.1%**、单局服务时长 med **9.1s vs mac 1.1s**；而**引擎与 CPU 都不是原因**
（`engine=bun` + `BENCH-ARM native` 6.47ms、8 核在线无节流、无 swap 参与、单局独立跑 1.6–1.9s、user≈real）。

**根因**：**每批首批必付 N 次冷启**。6 路**真并发**（独立 curl 进程）经 agent 实测：**冷池 31.6s/局**
（6 个 spawn 互踩、拉开 25s）vs **热池 6 局共 9–11s ≈ 1.6s/局**。冷启成本 = bun + 整图 TS transpile
+ JIT + native/权重装载，而节点每轮（尤其掉线回线后）都是冷池。

**三处落地**（`tools/agent/persist-pool.ts` 纯策略 + sampler-agent 接线）：
① **启动预热**：按盘上最近用过的权重桶 kind 预 spawn `workers` 个池位，主腿吃满 `workers-(其它腿数)`、
其它腿各 1（池上限是 `workers` 且一波任务几乎总是同一 kind，摊平会让主腿撞上限退回一次性）；`--no-prewarm` 关。
② **熔断收窄为「只停补位」**：`runViaPersistWorker` 改三态，**只有「worker 挂但一次性跑通」才记连败**；
`busy`（池满 / 停补位冷却）是背压不记；熔断不再 `persistEnabled=false`（暖 worker 继续服务），
冷却 `PERSIST_REARM_MS=60s` 后放一次探针（半开）。**与云端池同规**
（§2026-09-25-goalnn-cloud-cpu-ledger、§2026-09-25-goalnn-rollout-reap-wedge ④），
后者已把「熔断=停用整池」明确列为被否决项。

**被否决**：靠调低 concurrency 治（实测 6 路稳态够快，降并发只会更闲）· 靠 `--no-persist` 治
（每局一次性在慢机上更贵：6 局 29–34s/局）· 预热平均摊给各 kind（见①）· 半开探针失败再升格惩罚
（只重计时）· 把池满当失败（旧实现这条 + 任务级错误一起把池 3 连打死）。

③ **预热必须在 bind 之前**（同日第三轮上机追加，同一条目）：第一版是「先 bind 再后台铺 worker」，
上机复验暴露它把「首批冷」换成了「上线即失联」：`listening on` → `persist prewarm` 隔 **51s**，其间
`/v1/ping` 连续 **8.00s 超时**（`--no-prewarm` 对照组 ping 全程 2–8ms）。机理直测：a95/proot 上
**每一次 fork 都把父进程事件循环占死 ~7s**，与子进程无关——`spawn('/bin/true')` 也要 **7.1s**
（`Bun.spawn` 7.06s、绝对路径 7.0s），而 `bun -e '1'` 自身启动只要 34ms；7 个槽位连发 = 全程失联 ~50s。
协调器 `node_ping(timeout=3s)` ⇒ 这 50s 里的探针必被判 `ping failed — excluded`，**即账本 2029 次的
同一机制**。故改为「bind 之前 await、逐个 spawn、等 `__SERVE_READY__` 再铺下一个」，带单槽 60s /
整体 180s 预算。修后同套探针：预热日志在前、4s 后 bind，上线即 `persistPoolSize=7 persistReady=7`，
ping 2–25ms，首批 6 路 rollout **WALL 8.3s ≈ 1.39s/局**。代价：a95 上线时间 ~26s → ~95s（但这段时间
旧形态本来也要付：上线后失联 50s + 首批全冷）。

**违反后果**：熔断写成停用整池 ⇒ 在最挤的时刻把每一局换成冷启动（a95 实测慢 20×）· 不预热 ⇒
首批永远冷（轮内份额 1/9）· 把池满/任务级错误记成失败 ⇒ 一条缺参数的请求就能永久关掉节点最快路径 ·
**先 bind 再预热 ⇒ 对着协调器的 3s 探针失踪 ~50s（比不预热还糟）**。

④ **任务级错误不再动 worker**（同日第四版）：`__SERVE_ERR__` 只说明**这一局**错了——serve-loop 捕的是
`main` 抛的异常、捕完继续收下一行，worker 本身是好的；旧写法就地 recycle ⇒ 连发 5 条缺 `--lives-override`
的 rollout 把池 7 打亏到 2、每条还白付一次冷启。改为：worker 报这一局错 + 一次性**也只 rc≠0** ⇒ 任务/数据
问题，池无责、**worker 留用**（只记一笔 `taskErr`，状态不变）；worker 报错而一次性同 argv **却跑通** ⇒
两路结论不一致（serve 与一次性在 argv / 环境上起了分歧）= 池这一路可疑 ⇒ 回收那个 worker + 记连败；
worker 进程死 / 无产物 / 超时 ⇒ 照旧回收。上机复验：`C after` = `persistPoolSize=7 persistReady=7`
（改前 2），日志零条 `persist worker closed`，坏任务 4.8–5.8s/条（改前 7.0–7.9s）。

⑤ **权重 POST 后的补位预热**（同日第五版）：启动预热的主腿是「盘上 mtime 最新的 kind」——那只是「上一代
跑过什么」；真正知道这一波用什么的是协调器的权重 POST（`x-kind`）。改为 `POST /v1/weights` 里
`queuePersistTopUp(kind)`，把点名的 kind 当主腿重算同一个 `prewarmEntryPlan`（新增第三参 `primaryKind`，
不参与新鲜度窗过滤）并**把池换到位**：只回收「超出计划且空闲」的 worker（`retireSurplusPlan`，busy 的
一个都不动 = 不丢局），再逐个 spawn。串行队列 + 先让出一拍——POST 的响应不等 spawn（同拍 spawn 会把本机
POST 拖到 7.7s，实测 115ms）。同时治了两个病：① 新节点（盘上无权重，启动计划为空）首批永远冷；
② 老节点猜错腿时池满 ⇒ 这一波每一局都退回一次性 spawn。a95 实测（3 路 eval 真并发）：补位前
`rollout=6 eval=1` → **3.1s/局**；POST `x-kind=eval` 后 `rollout=1 eval=6` → **1.55s/局**，5 条回收印记
全是 `was busy=false`。

**待办**：换腿会退役空闲 worker（a95 一次 ~39s），**rollout / eval 轮次交替频繁**时理论上会来回切
（本轮未量、未做节流）。
另记一条老行为（本轮只记录不改）：sync 路径上失败任务仍回 HTTP 200（错误走 `controller.error`，
客户端只能看 body 截断）——探针别拿 `%{http_code}` 当健康信号。
—— 全文（真机读数表 / 探针清单）→ `docs/nn/runtime-opt.md` §27

### §2026-09-28-goalnn-persist-homogeneous-serve（2026-09-28，长驻池改**同质进程**：单入口 + 每任务 mode token，删掉整套「腿」策略）
> 决策 `DECISIONS.md` §2026-09-28-goalnn-persist-homogeneous-serve。归档 2026-10-11（第二轮瘦身）。

**问题**（用户提出）：池按导出器分「腿」（rollout 一类、eval 一类……），于是预热得**猜腿**
（按盘上权重 mtime）、猜错腿的那一波每局都退回一次性 spawn（a95 实测 **3.1s/局** vs 对腿 **1.39–1.55s/局**），
换腿还要退役空闲 worker 再补满（一次 **~39s**）。而用户的问题切中要害：**eval / rollout 都是无状态外壳，
为什么不能复用同一个 bun 进程？** 查证 ⇒ 拦路的三件事**都与状态无关**，「分家」是历史包袱：

* 「腿」在物理上就是「哪个 entry 文件」——worker spawn 时烧死 `bun <exporter>.ts --serve`，池的 key =
  `argv[0]`，任务只送 `args.slice(1)`（**不含 entry**）⇒ 一个 worker 只能跑那一个导出器；
* 两个导出器都只是 `runServe(main)` 的**无状态外壳**（每局新建 World；`grep '^let |new Map|new Set'`
  在两个文件里**一个都没有**；eval 的 import 表已含 `GodAIInput`/`IntentExecutor`/`GoalExecutor`/`danger-metrics`）；
* 原始分家理由（「别动 `export-rl-rollout.ts`，它在 codeHash 红线里」）**已过期**：`codehash-files.txt`
  现在把四个导出器 + `serve-loop.ts` 全收进去了（eval 自己也注明「2026-08-31 起本文件入集」）。

**决策**：池改成**同质进程**——`PERSIST_SERVE_ENTRY = 'tools/sim/serve-any.ts'`，一个 worker 按每行第一个
元素（`rollout` / `eval` / `goal` / `intent`，即 mode token）在进程内分派到对应导出器的 `main`
（`serve-loop.ts` 一行未改；未知/缺失 mode **抛**，不静默跑默认网格——分派错了不再有进程边界挡着）。
agent 侧「用哪个导出器」从 **spawn 时的 argv** 变成 **每行的 token**（`persistModeFor(entryTs)`，
表外条目如 BC ⇒ `null` ⇒ 一次性 spawn），挑 worker 只按「**空闲**」。**删掉**：`prewarmEntryPlan`
（mtime 主腿）、`retireSurplusPlan`（腾位）、`queuePersistTopUp` + `POST /v1/weights` 钩子（补位换腿）、
池 worker 的 `key` 字段——预热退化成「铺 `workers` 个 `serve-any`」。**机制被删掉，不是又加一层节流。**

**证据**：
* 本地 `tests/serve-any.test.ts`：① `PERSIST_MODE_BY_ENTRY` 值域 == `SERVE_MODES` 键集（两侧任何一边加
  导出器都红）；② **同一进程**交替 `eval` → `goal` → 坏 mode → `eval`，每局容器与一次性调用**逐字节一致**
  （除墙钟 `elapsedSec`），坏 mode 报 `__SERVE_ERR__` 后 worker 不倒；③ `persistModeFor` 对 BC 给 `null`。
  加源级钉子（池只 spawn 同质入口 ×2 处、送 `[mode, ...args.slice(1)]`、旧腿部策略不许回来）。
* a95 真机（同机 `workers 6`）：`persist prewarm: 6/6 worker(s) ready — tools/sim/serve-any.ts (47461ms)`
  → 4s 后 `listening`；进程表 `serve-any --serve`=**6**、任一导出器入口=**0**；首批 6 路 rollout WALL **8.57s**
  ≈ **1.43s/局**；**紧接着** 3 路 eval（**无任何 POST**）WALL **5.06s** ≈ **1.69s/局**；任务级错误 ×3 后池
  `6/6` 不动、`persistFailStreak=0`、`persistStopped=false`；全程 `spawned`（预热之外）/`top-up`/停补位 = 0 条，
  `agent_errors=3`（=3 条故意坏任务，其余 11 局全成）。本地门禁 **2244 pass / 3 skip / 0 fail（219 files）**。

**代价（已记账）**：rollout 执行路径多一个 entry ⇒ `tools/sim/serve-any.ts` 已入 `codehash-files.txt`
（否则改分派语义不触发节点升级 ⇒ 节点间静默分歧）并进 `NODE_BUNDLE_ENTRIES`（否则 node 引擎机器上
「一次性走 node 产物、池 worker 走 bun 源码」两条引擎混用）。丢掉「worker 物理隔离」这条边界。

**被否决**：① **保持异构、把上限解耦**（池容量抬到 `2×workers`，两腿各留满宽）——改动更小，但「腿错配」
与「上线后换腿」这类问题仍在，且常驻进程翻倍（a95 8 worker ≈ 304MB ⇒ 12–14 个 ≈ 500MB）；同质化是**删代码**
而不是加容量。② 给换腿加节流（治标：仍在猜腿）。③ 保留 `POST /v1/weights` 补位——同质后它无事可做。

**违反后果**：再按 kind/导出器给池分种类 ⇒ 预热又得猜（猜错整批退回一次性 + 换腿退役重补），
且这类错配**在账本上表现为节点变慢**（不是报错），最难发现 · 把 mode token 分派成「静默兜底默认网格」
⇒ 整批数据静默错（故未知 mode 一律抛）· 同质入口不进 codehash 清单 ⇒ 改分派语义不触发升级、
节点间行为漂移（本仓最敏感的面：准入靠 codehash）。

**顺带（同一条目，上机过程抓到的真缺口）**：`prewarmPersistPool` 新增 `PREWARM_DRY_LIMIT=2` ——
连着两个 worker 到不了 READY 就**中止预热**并走一次性兜底。上机实测（推错版本的 exporter 引了设备上不存在的
模块）：每个 worker 活 ~7.5s 就 `code=1`，重试把 **180s** 预算耗光，而这段时间**端口还没开**（既没上线、
也没预热）；加限制后 **14–15s** 就放行。
—— 全文（读数表 / 上机两个坑 / 判例清单）→ `docs/nn/runtime-opt.md` §27.10

### §2026-09-28-goalnn-local-serve-pool-homogeneous（2026-09-28，Python 侧长驻池也同质：单入口 + 每任务 mode token，门槛与池的形状解耦）
> 决策 `DECISIONS.md` §2026-09-28-goalnn-local-serve-pool-homogeneous。归档 2026-10-11（第二轮瘦身）。

**问题**（用户点名）：TS 侧 agent 池已改成同质入口（`tools/sim/serve-any.ts` + 每行 mode token，
§2026-09-28-goalnn-persist-homogeneous-serve），而 Python 侧那份池（`remote/serve_pool.py`，
服务三条腿：节点 `iter_rollout`、本机 `rl/queue_local`、云机离线 eval）**还停留在旧形状**：
池的身份就是导出器——建池时烧死一个脚本（`bun <exporter>.ts --serve`），每条任务还要
`owns(argv[0])` 对一次脚本；于是「腿」这个概念在 Python 侧继续活着，「哪条腿能进池」与
「池是哪种 worker」被绑成同一件事。

**决策**：
① **入口固定** —— 池一律起 `tools/sim/serve-any.ts --serve`（`SERVE_ANY_SCRIPT`，与 TS 侧
`PERSIST_SERVE_ENTRY` 同值）；送进 stdin 的行 = `[mode token, ...该导出器的 argv]`，token 由
`common/manifest.serve_mode_for(argv[0])` 推出（`SERVE_MODE_BY_SCRIPT` = TS
`PERSIST_MODE_BY_ENTRY` 的 Python 镜像，值域 = `serve-any.ts::SERVE_MODES` 的键集）。
`owns()` 退化成 `mode_for()`：**池认不认得这个导出器**（仍按每条任务再过一遍门，池不认识 ⇒
`not-ours` ⇒ 调用方一次性路径）。
② **门槛与形状解耦** —— `make_pool(bun, ts_dir, workers, log, *, for_script=…)`：`for_script`
是「**本轮要池化的是哪条腿**」，不是「池是哪种 worker」。三个建池点（`rl/queue_local.make_local_pool`、
`remote/iter_rollout._make_pool`、`remote/offline_eval.run_cloud_eval`）跟着改；iter 保留
「整轮只能一个脚本」——准入是**按轮**判的，不是池的能力限制。
③ **准入门槛保持现状**（用户明确选择）：`SERVE_CAPABLE_SCRIPTS` 仍是
`{export-rl-rollout.ts, export-eval-game.ts}` ⇒ **本机 goal/intent 轮继续逐局 spawn**。要放开
只需往那个 frozenset 加一行（`serve_mode_for` 已经认这两个脚本），池侧零改动。

**证据**：送 stdin 的行逐字核对（新桩 `_STUB_ECHO` 把收到的行落盘 ⇒
`["rollout", ...argv[1:]]`，脚本路径不得进去）· 池入口恒为 `SERVE_ANY_SCRIPT`（两条腿同一形状）·
门槛仍按真名单（goal/intent 不建池、`NN_SERVE_POOL=0` 不建池）· 脚本→token 表四个真导出器 +
路径容错 · **跨语言同源**（TS 侧 `tests/serve-any.test.ts` 读 `nn-training/common/manifest.py`
逐条对拍：常量定义 + token 值）。桩的接法随之变：新增 `_install_entry()` 把同一个 python 桩写到
生产入口路径 `<ts_root>/tools/sim/serve-any.ts`，端到端用例（`run_iter_rollout` 那族）因此
不需要任何注入；直接建 `ServePool` 的用例用 `entry=` 注入 + autouse 夹具把 `stub_*` 放行两道门
（真脚本名仍走真表）。
读数：`pytest tests/ e2e/` **3328 passed / 1 skipped**，`ruff check .` 全绿。

**被否决**：① 顺手把本机 eval 腿（`EvalDispatcher` / 批评估的本机槽）也建池（今天只有云机离线
eval 有池）—— 范围更大、与本次「机制同质化」不同题，留作独立决策。② 顺手放开 goal/intent
（同质化后它们在结构上已经可以进池）—— 用户点名保持现状，避免把「机制改造」与「把两种模式
推上生产池」混成一次改动。③ 保留「池按脚本建」而只把 `serve-any` 当一个特殊脚本 —— 那等于
两套形状并存，迟早要再同质化一次。

**违反后果**：再在 Python 侧按导出器建池 ⇒ 「腿」复活（谁进池、池是什么，重新绑成一件事）·
`serve_mode_for` 与 `PERSIST_MODE_BY_ENTRY` 漂移 ⇒ worker 当场 `unknown mode`（响亮，但等到
上机才知道；故有跨语言对拍钉子）· 把 `for_script` 又当成池的身份 ⇒ 同一轮混 mode 时又要建多个池。

—— 全文（判例表 / 读数 / 桩接法）→ `docs/nn/runtime-opt.md` §28

### §2026-10-04-goalnn-sampler-workers-physical-cores（2026-10-04，sampler `--workers` 缺省改**物理核**：池常驻内存封顶减半）
> 决策 `DECISIONS.md` §2026-10-04-goalnn-sampler-workers-physical-cores。归档 2026-10-11（第二轮瘦身）。

- **背景（内存盘点，本机 live）**：sampler-agent 主进程 ~54MB（26.5h / 13.6 万局稳定，内部状态全部有界）；
  长驻池 worker **74–100MB/个**（bun + 全图 + native 卷积库/权重装载；wasm 仅 attestation 参考/回退）。
  池上限 = `--workers`，旧缺省 =
  `effectiveCores()` **逻辑核**（本机 8c/16t ⇒ 16，且只涨不回缩）⇒ 最坏常驻 ~1.2GB。
  用户 2026-10-04 指令：「`--workers` 缺省改为物理核」。
- **决定**：`physicalCores()`（`tools/lib/cores.ts`：min(真物理核, cgroup 配额, 亲和掩码)，Windows 走
  pwsh CIM 记忆化——与 §2026-10-03 门禁/本地池口径同源）为 `sampler-agent` 的**唯一核数口径**：
  `const CPUS = physicalCores()`，`workers` 缺省 = `CPUS`；`/v1/ping`/`/v1/status` 上报的 `cpus` 同值
  （**同日追加指令**：上报也改物理核——无 `concurrency` 配置的节点按 cpus 派工回落，与并发门同口径）。
  **并发门与池上限只有 `workers` 一个**，需要更高/更低并发时显式 `--workers N`。
- **被否决/同日修订**：① 改 `effectiveCores()` 本身（会连训练运行时的 rollout/eval 槽位一起改——
  另一消费域，沿用 §2026-10-03 否决 ②，仍否）；② **原「上报 cpus 保持逻辑核」被同日用户指令推翻**
  ——改为 `cpus` 也按物理核（否则无 `concurrency` 配置的节点派工 2× 超订 + 503 重试）。
- **违反后果**：按逻辑核预铺/放行池 ⇒ 常驻内存翻倍（HT 不承担额外的重型进程）；把上报 cpus 与并发门
  混成一个口径 ⇒ 节点派工与实际接单能力出现静默差（503 busy 重试）。
- **落点**：`tools/agent/sampler-agent.ts`（import / 缺省 / help 与注释）· 源级钉子
  `tests/agent/persist-pool.test.ts` · 手册 `tools/agent/agent-setup.md` §2；盘点与口径
  `docs/nn/runtime-opt.md` §31（§23.5/§23.6 同日注记）。
- **指针**：全文 `docs/nn/runtime-opt.md` §31；同批机制的回收/定时器条目见下。

### §2026-10-04-goalnn-sampler-idle-reap-and-task-timeout-fix（2026-10-04，sampler 池：空闲回收 + 600s 超时定时器误杀修复）
> 决策 `DECISIONS.md` §2026-10-04-goalnn-sampler-idle-reap-and-task-timeout-fix。归档 2026-10-11（第二轮瘦身）。

- **背景（同日内存盘点续）**：池「只涨不回缩」——按需长到 `workers` 上限后即使负载回落也不释放；
  且 live 日志每 ~10 分钟一批 `persist worker closed ... SIGTERM (was busy=true)` + 秒速重生。代码追证：
  `runViaPersistWorker` 的 600s 定时器任务完成后**不 clearTimeout**，旧定时器撞上新任务时按「此刻有没有
  `pending`」判超时 ⇒ 误杀健康 worker（在飞局弃去走冷启动兜底、内存 churn、误触「连败 3 次 → 停补位」）。
  用户同日指令：「做空闲回收（floor + 长阈值）」+「修 clearTimeout」。
- **决定**：
  ① **空闲回收**：`PERSIST_IDLE_MS = 30min`（长阈值；`--pool-idle-ms 0` 关）× `PERSIST_POOL_FLOOR = 4`
     （`--pool-floor`；被 `workers` 夹取）。纯计划 `reapPlan`（只收空闲 ≥ 阈值、绝不碰在飞、先收最久空闲、
     收后不小于 floor）住 `persist-pool.ts`；agent 60s 节拍接线（`unref`）。回收 = SIGTERM + 摘池，
     下次缺位按需再 spawn——用一次冷启换长闲时 ~75–100MB/个常驻；floor 保常见波次零冷启。
  ② **超时定时器**：`persist-pool.armTaskTimeout`（可撤销句柄 + `unref`），`runViaPersistWorker` 在
     三态结算（ok/taskErr/dead）与两个早退（stdin 缺失 / 写失败）后一律 `cancel()`；早退同时清 `pending`。
- **被否决**：① 回收也收忙 worker（在飞局作废——绝不允许）；② floor=0 允许收空（下一局无条件冷启）；
  ③ 阈值收短到分钟级（热路径首批被无谓冷启动拖慢；长阈值 + floor 才能「只在长闲时省内存」）；
  ④ 只把 600s 调大不修 clearTimeout（误杀窗口只是推迟，语义仍是「旧定时器管新任务」）。
- **违反后果**：收忙 worker ⇒ 局作废 + 池熔断误触；收过 floor / 阈值太短 ⇒ 热路径成批冷启（正是
  §27 冷池 31.6s/局 的机制）；定时器不再可撤销 ⇒ 每 ~10min 一次全池误杀回来。
- **落点**：`tools/agent/persist-pool.ts`（reapPlan / armTaskTimeout / 常量）· `tools/agent/sampler-agent.ts`
  （CLI `--pool-idle-ms`/`--pool-floor`、`reapIdleWorkers` + 节拍、任务定时器接线、/v1/status 增
  `persistFloor`/`persistIdleMs`）· 用例 `tests/agent/persist-pool.test.ts`（reapPlan 4 例 + 定时器 1 例 +
  源级钉子 2 例）· 手册 `tools/agent/agent-setup.md`；盘点与口径 `docs/nn/runtime-opt.md` §31。
- **指针**：全文 `docs/nn/runtime-opt.md` §31。

### §2026-10-04-goalnn-cpu-slots-small-full（2026-10-04，并发口径小机器校准：CPU ≤ 4 核全给）
> 决策 `DECISIONS.md` §2026-10-04-goalnn-cpu-slots-small-full。归档 2026-10-11（第二轮瘦身）。

- **口径（用户逐字）**：「rollout worker 现在为 max(cores−2, cores×0.8)，我希望改成如果 cpu
  少于等于 4 核，则使用全部 cores」。
- **决定**：`common/platform_utils.cpu_worker_slots()`（rollout 与 eval 的**唯一口径**）新增
  `CPU_ALL_SLOTS_CORES = 4`：`n ≤ 4 ⇒ n`（全给）；否则照旧 `max(n − CPU_RESERVE, floor(n×0.8))`。
  效果：Colab TPU（cgroup 配额 4）⇒ **4**（不再是 3）；3/2/1 核 ⇒ 各自全给；5 ⇒ 4；
  8 ⇒ 6、16 ⇒ 14、24 ⇒ 22、96 ⇒ 94 不变。
- **被否决**：① 只改 rollout 不改 eval——否：唯一口径（交替语义，2026-09-22 立）必须同源，
  两处各写一份就是下一次误读；② 给小机器另立一套公式——否：同一个函数里一个阈值即可，
  多一条公式多一个分歧面。
- **落点**：`nn-training/common/platform_utils.py`（常量 + 公式 + docstring）· 口径文案同步
  `remote/plan_run` / `remote/run_loop`（help 原文还停在预留 4 的旧公式，一并修正）/
  `worker/iter_rollout` / `remote/offline_boot` / `remote/plan_handoff` ·
  `ipynb/rollout.cloudflared.ipynb`（内联回退）· `ipynb/battle.offline.ipynb`（配置表两行 + CFG 注释）。
- **回归**：`tests/common/test_platform_utils_cores.py::test_cpu_worker_slots_gives_all_cores_on_small_machines`
  （1/2/3/4 ⇒ 全给；5 ⇒ 4；8 ⇒ 6；96 ⇒ 94）· `tests/remote/test_offline_eval_cloud.py`
  口径表 `(4, 3)` → `(4, 4)`，另加 `(5, 4)`。
- **指针**：全文 `docs/nn/runtime-opt.md` §30（更新旗标挂在同文件 §7）·
  `docs/nn/remote-transport.md` §60 旗标。

### §2026-10-07-goalnn-serve-pool-readiness（2026-10-07，长驻池「假就绪」+ 重试路径裸文件 IO：真就绪判据 + 有界清理；清理超界改判「交整轮」）
> 决策 `DECISIONS.md` §2026-10-07-goalnn-serve-pool-readiness。归档 2026-10-11（第二轮瘦身）。

- **背景**：Kaggle 离线课 `x21-psh-b` it253（job `031e17e61777d09c`）一轮 **355s**（正常 32s）：
  `94/94 就绪` 是假满（真含义 = 94 个进程没退出）⇒ 假就绪 worker 被当暖的发出去 ⇒ 5s/20s 超时回退一次性 ⇒
  第二次尝试卡在重试路径上**无上界**的 `_clean_attempt`（rglob+rmtree）里 ⇒ 44 条线程各自吃满 155s。
  计划 `plan/rollout-serve-pool-readiness.plan.md`（v1 → 评审 `plan/rollout-serve-pool-readiness.review-hy.md`
  两处 P0 判据 + 七条 P1 → v2 修订；本条目 = v2 的落地）。
- **决定（P0-1）**：判据唯一化 = `w.ready.is_set() and not w.dead`（`_acquire` **只发放**真就绪的）；
  冷启动**分批**（`SPAWN_BATCH_SIZE=16`，批间串行、deadline 整池共用）；**未就绪不杀**（采纳评审备选 (h)）——
  留在池里标 booting（`unready` 计数），`ready` 一亮点就自动可发放（杀掉 = 这批冷启动白付 + 补位再付一次）；
  零真就绪但有一批在冷启动 ⇒ **不退池**，只有 `unready == 0`（一个都没起出来）才关池走一次性。
- **决定（P0-2）**：`retry_line` **前置**（顺序即判据：「重试过的局 0 个」是那行被清理卡住的假象）+
  `_clean_attempt` 套上界（新常量 `CLEAN_CEILING_SEC=5.0`，住 `common/game_watch.py`）；**超界 ⇒ 不就地重跑**
  （评审 P0-1）：被放弃的删除者晚到时会删掉新写者刚写的同一批路径（`--out`/shard 名都没变）⇒「目录齐、obs 截断」
  的静默错数据 ⇒ 归入机器级停滞（`UnreapableChildError`）交整轮重投。预算从 slack 出：
  `3×(2×20+5)+2×5 = 145 ≤ 155` ⇒ **`game_ceiling_sec` 公式不动**（`tests/common/test_game_watch.py` 一字不改）。
- **两条链语义（已核，写进 plan）**：重投**都**在新写者开写前整目录清场 —— hub `kind=iter` 重领与自主段
  `plan_run._run_with_retries` → `run_job` → **同一个** `download._ensure_payload`，且清场在 `preloaded`（payload_zip）
  来源上**同样执行** ⇒ 评审担心的「同目录裸重写」不成立。残留（不当成已修）：清场自身无上界；被放弃的删除者晚于
  清场恢复仍可能删新文件；`Popen` **永不返回**那一档拿不到 pid（`subprocess` 固有形状）。
- **决定（P1-1，卫生项）**：`call_bounded` 只弃线程、不给子进程处置 —— 被放弃的尝试现持随调用链走的
  `abandoned` 标记（不用模块级墓碑：同 label 在新一轮是新尝试，全局表会误伤）；`_run_one_game` 在**进函数**
  与 **`Popen` 返回后**两处查 ⇒ 就地处决刚起的进程 + 不产出（覆盖评审点名的 exec 握手窗口）。
- **诊断**：池行 `N/M 真就绪（另 K 个仍在冷启动…）`；`summary()` 与轮报 `serve_pool` 带 `unready=`；熔断行带真就绪占比。
  慢节点上 `fallback` 上升是**预期**（不再拿假就绪顶数），不是回归。
- **归因修正（评审 P1-3/P1-7）**：①「44 个进程继续吃 IO/继续写」在本轮**不成立**（线程卡在 rmtree、手里没子进程；
  池里超时的 worker 已被 `_drop` 杀掉）⇒ 弃线自杀降级为卫生项；② `spawned 恒 94` 的两个解释都与阈值无关
  ⇒ **不动熔断阈值**、只加诊断。
- **验收（真机，见 `docs/nn.progress.md` §3.3 #23）**：① 真就绪行（`N < M` 是预期）；② `unready=` 有值；
  ③「单局超界」= 0；④ **逐局重试行**能出现（轮末 `重试过的局 N 个` **不是**判据：它只统计已结算局，
  整轮重投会把它重置为 1）；⑤ 轮级墙钟 / `spawned` 不回归（变差 ⇒ 先撤分批、只留真就绪判据）。
- **落地**：`worker/serve_pool.py`（判据 + 分批 + `unready`）· `worker/iter_rollout.py`（`retry_line` 前置 + 有界清理
  + 超界上抛 + 弃线自杀 + 池行）· `common/game_watch.py`（`CLEAN_CEILING_SEC` + `clean_ceiling_line`）·
  单测 `tests/worker/test_remote_serve_pool.py`（真就绪两面 / 分批时序 / 补位不杀 / 零就绪不退池）·
  `tests/remote/test_remote_iter.py`（清理超界=机器级 + 弃线自清 ×2）。
- **门禁**：nn python gate **3795 passed / 15 skipped**（ruff + mypy + tests/+e2e/）；根 `bun run check`。
- **落点**：全文 → `docs/nn/runtime-opt.md` §33（按主题图：长驻池 / 单局看门狗 / 一局的墙钟上界归运行时档；
  plan v2 原写 engineering §66，已按索引 §2 的归属修正）；计划 → `plan/rollout-serve-pool-readiness.plan.md`（v2）。


**家族 B — 引擎池 / IO 上界 / 分关采样**

### §2026-10-02-goalnn-engine-pool-midround-pin（2026-10-02，引擎缓存上限不再钉死 5 + 轮内不许抽引擎 + `_node_rollout` 初值）
> 决策 `DECISIONS.md` §2026-10-02-goalnn-engine-pool-midround-pin。归档 2026-10-11（第二轮瘦身）。

- **背景（事故）**：7 门课同时开课（h4-hurt-{c0,f75,f150} · h4-encl-{c0,f75,f150} · x20-advanced），
  而 `EnginePool` 数量上限是死值 `DEFAULT_CACHE_COURSES = 5` ⇒ 按 LRU 互逐。被逐的课下一拍
  `EnginePool.get()` **重建一个全新 `TrainingLoop`**，而 supervisor 的 `CourseQueue.tasks` 已走到
  `ppo`/`cleanup` ⇒ 重建引擎缺轮内属性 `_node_rollout`（它只在 `step_course_iter` 里赋值，
  `__init__` 从未初值）⇒ `AttributeError` ⇒ 该课每秒重启一次、一轮都跑不完。
  实测 `tmp/h4-hurt-f75/training_log.jsonl` = **1076 条 `run_start` / 1073 条 `iter_error` / 0 条
  `iteration`**（h4-hurt-f150 同形）。
- **决定（P0，止血）**：`loop_core.TrainingLoop.__init__` 补 `self._node_rollout: bool = False`；
  `loop_round_steps` 的两处裸读（`step_ppo` / `step_cleanup`）改 `getattr(..., False)` 兜底。
  初值 `False` = 本地轮：即便读到早值也只是把采集判成本地，不改变采集行为。
  **不变量**：引擎被重建后必须能安全续跑（与上限怎么调无关）。
- **决定（P1，驱逐语义）**：`EnginePool.pinned`（新，注入式判据，保持本类纯逻辑）；候选为空的
  ⇒ 不驱逐 + 响亮记一行（宁可超预算也不中途抽栈）。判据 = `CourseQueue.mid_round`（新字段，
  本轮已动过手）—— **不能**用 `tasks` 非空：`_finish_round` 会立刻为下一轮重新规划，两者形状相同，
  用它等于永久禁止驱逐。这补的是本类 docstring 早就写着的那句「绝不驱逐正在用的引擎」
  （此前 `keep` 只护住「本次被取的那一门」）。
  连带：`test_serve_bc.test_bc_round_is_not_republished_when_the_engine_is_evicted` 的**触发方式**
  改为显式关钉住（该用例验的是「重建后认领而非重发」，与「何时驱逐」正交）。
- **决定（P2，上限从哪来）**：`serve(cache_courses=0)` = **自动** `max(DEFAULT_CACHE_COURSES, 开课数)`；
  显式正值原样尊重（e2e/单测要靠它构造驱逐）但越界时响亮告警；自动抬升也打一行。
  理由：真约束是**字节顶**（每课栈 MB 级，256MB ≈ 130 课，`scripts/measure_checkpoint_rss.py`），
  数量顶在这里没有保护价值；而「开课数」是人手点的操作面事实。
- **被否决**（都记录备选）：① 只把 5 改大 —— 不修 P1，下次字节顶触发照样崩，且「文档说可配、
  代码不认」继续存在；② 上限设无限 —— 丢掉「越界要可见」这个信号（RSS 实测表就是为它做的）；
  ③ 重建时保留旧引擎的轮内状态 —— 等于持久化 E 类轮内瞬态，本文件已明确否决过。
- **文档口径更正**：`rl.checkpointCacheCourses` / `checkpointCacheMb` **从未被任何生产代码读取**
  （唯一调用点 `run_rl_cluster --serve` 不传参，也无对应 CLI flag）⇒ 本文件 §2026-09-18-goalnn-r2-loop-task-queue
  第四问与 `docs/nn/training-stack.md` 里「可配」的说法作废，改以本条为准（自动 = 开课数；
  要显式上限只能改调用方传参）。**接线该配置键**留作后续（需跨 rl-config schema + launch 透传）。
- **落点**：`trainer/loop_core.py`（初值）· `trainer/loop_round_steps.py`（两处 getattr）·
  `worker/engine_pool.py`（`pinned` / `_is_pinned` / `_log_once` / `_evict`）·
  `worker/loop_scheduler.py`（`CourseQueue.mid_round` + 三处置位、两处清零）·
  `trainer/loop_serve.py`（`pinned_mid_round` + P2 自动上限）· 回归
  `tests/worker/test_engine_pool.py`（3 例）· `tests/trainer/test_loop_park.py`（P0 1 例）·
  `tests/trainer/test_serve_wiring.py`（P1 1 例 + P2 1 例）· 调整 `tests/trainer/test_serve_bc.py`（1 例触发方式）。

**指针**：实况账本 `tmp/h4-hurt-f75/training_log.jsonl` · 相关 plan `plan/course-pill-precision.plan.md`
（同源事故的展示面：pill 的 `已收官` 与节点「贡献 0」另有独立缺陷，另行处理）。

### §2026-10-02-goalnn-eval-final-round-and-dropped（2026-10-02，收官轮 eval 缺失 + dropped 局静默丢失）
> 决策 `DECISIONS.md` §2026-10-02-goalnn-eval-final-round-and-dropped。归档 2026-10-11（第二轮瘦身）。

- **背景**：h4-aim-k25 真机产物显示 ① it40（收官轮）训练期间 eval 零局——多课程 serve 的收官
  `finish_course` 没有 drain，而延迟派发只到 it-1 ⇒ 最后一轮权重永远没有 eval 路径；② it0 缺 8 局、
  it25 缺 2 局——`seen`（认领）在 `record()` 落盘之前计数且异常逃逸，缺口既不补派也不带原因
  （plan/eval-final-round-and-dropped §1–§2）。
- **备选与否决**：把 `seen.add` 直接下移到 `record()` 之后 —— 否：tail-race 副本可在原件 record
  进行中结算（去重全看 `seen`），下移后同 (stage,seed) 记两行、wins/n 双计（W0 fanout 用例可证）；
  「同 wver 旧轮并入本轮 pending」补旧轮 —— 否：`wver = sha256(权重字节)` 每轮变，结构性无效；
  「dropped 口径留给读方兜」—— 否：口径必须单一（谁喂公式只有一处）。
- **决定**：`finish_course(it, *, drain=True, block=True)` 收编收官 eval drain（serve 的 RL 传
  `block=False` 不冻其它课；BC 另一份实现按 kind 分派、不带 kwargs）；claim 集（`seen`，位置不动）
  与 landed 集拆分——`_settle_complete` 与 `settle_eval_summary` 只认**落盘**（参数 `seen`→`landed`，
  `dropped` 公式一字未动，语义=结算→落盘）；`record()` 失败本线程重试 `EVAL_RECORD_RETRY_MAX` +
  `record-failed` meta + WARN，仍失败计入缺口；summary 新增 `missing`（有界 20，原因
  record-failed/node-failed/undispatched）；收官 drain 按归档权重**逐轮**补（不再只 cand[-1]）。
- **违反后果**：把 `seen` 下移 ⇒ fanout 双计（账本行与胜率分母漂移）；给 BC 的 `finish_course`
  传 kwargs ⇒ TypeError 带崩 serve；serve 用 `block=True` ⇒ 冻住其它课（plan N4）。
- **指针**：计划 `plan/eval-final-round-and-dropped.plan.md` · 全文 → `docs/nn/engineering.md` §61 ·
  回归 `tests/trainer/test_finish_course_drains_eval.py` · `tests/trainer/test_eval_dispatch_resilience.py`
  （2026-10-02 节）。

### §2026-10-06-goalnn-rollout-io-ceiling（2026-10-06，云机离线 rollout 第三次「整轮卡死十几分钟」：一局有了自己的墙钟上界，不可取消的阻塞不再把人质扣到整轮）
> 决策 `DECISIONS.md` §2026-10-06-goalnn-rollout-io-ceiling。归档 2026-10-11（第二轮瘦身）。

- **背景**：用户真机日志（Kaggle 离线轮 `x21-psh-a`）——§24 的有界回收/整轮重投/停滞点名三件套都在，
  熔断行之后仍是每 120s 一条「整轮停滞：… 还有 55 局在飞」、一局都不结算，十几分钟不动；
  **没有**一条「整轮重投」行，且「在飞」的数字一直不变 = 那 55 条线程谁也不返回。
- **根因**：轮内重投的**唯一入口**是「某个 future 抛了 `UnreapableChildError`」；而一局的路径上有一批
  **无法从 Python 里取消**的阻塞点（挂住的挂载点上的 `mkdir`/`open`/`write`/`rmtree`，以及
  `Popen` 等子进程 exec 成功的那一手 `os.read`）——它们既不返回也不抛 ⇒ future 永不结算 ⇒
  轮循环的 `wait()` 永远收不齐 ⇒ 永远出不了 `while inflight` ⇒ 护栏一次也触发不了。
  「整轮停滞」那行只负责说，不管处置（拿不到 future 的结局）。⚠ 与 §24 的分工：那条修的是
  「**子进程**收不了尸」，本条修的是「**调用线程自己**根本没走到有界回收那一步」。
- **决定**：① 新增 `common.platform_utils.call_bounded(fn, timeout)`：真活跑在一条 **daemon** 线程里，
  调用线程只在预算内等，超界返回 `(False, None)` 且**绝不 join**（`concurrent.futures` 的线程不是
  daemon，解释器退出时会 join ⇒ 卡住的线程会把「进程退出」也一起按死，故不能用它兜这一层）；
  `fn` 的异常在**调用方线程**里原样重抛（调用点 `except` 语义不变）。② 新增
  `game_watch.GAME_IO_SLACK_SEC` + `game_ceiling_sec(base, explicit)` = `GAME_MAX_ATTEMPTS ×
  (2 × 最宽尝试硬顶 + KILL_REAP_SEC) + 余量`（「2 ×」= 池回退那份）+ `ceiling_line()`。
  ③ rollout 腿：轮循环提交 `_run_one_game_bounded`（超界 ⇒ `UnreapableChildError`，与「收不了尸」
  同一条处置：**不就地重跑** + 清半截产出 + 整轮重投只补没产出的局）；`_clean_attempt` 也走
  `call_bounded`（删不动就响亮一行照常重投）。④ eval 腿同一口径（`ex.map` 是同一个死结）。
  ⑤ 轮账/重投文案改「没产出（收不了尸/超界）」。
- **备选与否决**：① 轮循环 `wait()` 到点就放弃 future（放弃 future ≠ 停线程，且
  `ThreadPoolExecutor.__exit__` 会 join 它们 ⇒ 只是把「卡在游戏线程」换成「卡在解释器退出」）；
  ② 调大 5s 硬顶/就绪上限（卡住的那一步在那些闸**之后**）；③ 超界后原地重跑（两个写者写同一份
  shard ⇒ 静默错数据）；④ 超界当「这一轮的确定性失败」扔出去（把机器的病记在内容头上 ⇒ hub 终局
  ⇒ 停腿 ⇒ 反手停云机，与 §24/§25 口径冲突）；⑤ 超界即重启进程（丢 PPO 状态与整轮产出，代价远大于
  重投那几局；留作「重投一直不降」时的下一档）。
- **违反后果**：任何人再把「一局的整条链路」放回**没有上界**的等上面 ⇒ 十几分钟整轮静默会原样回来，
  且日志里只会重复那行已经不再具有处置权的「整轮停滞」。
- **落点**：`nn-training/common/{platform_utils,game_watch}.py` · `nn-training/worker/iter_rollout.py` ·
  `nn-training/remote/offline_eval.py` · 测试：`nn-training/tests/{common/test_platform_utils_proc,
  common/test_game_watch,remote/test_remote_iter,remote/test_offline_eval_cloud}.py`。
- **指针**：全文（现场读数 / 不可取消阻塞点清单 / 下次真机该看的五个读数）→ `docs/nn/runtime-opt.md` §32。

### §2026-10-06-goalnn-round-end-scan-ceiling（2026-10-06，轮末扫盘也有上界：主线程上的全量盘 IO 不再让整轮对日志静默）
> 决策 `DECISIONS.md` §2026-10-06-goalnn-round-end-scan-ceiling。归档 2026-10-11（第二轮瘦身）。

- **背景**：`§2026-10-06-goalnn-rollout-io-ceiling` 的同日收尾（当时 §32.4 ⑤ 就点名了下一个位置）。
  `verify_shards` / `collect_reports` / `collect_shard_manifests` 在**主线程**上做全量文件 IO
  （rglob 扫 shard、逐局读 `manifest.json`/`_rl_report.json`，`data_fp` 还要哈希每个 shard 的内容）
  ——挂住的挂载点上它们**一样不返回也不抛**，而那里**连「整轮停滞」都没有**（那行只在轮循环里打）
  ⇒ 整轮对日志完全静默（比游戏线程那一档更难查：连「还有几局在飞」都没有）。
- **决定**：① 新增 `common/game_watch.SCAN_CEILING_SEC = 60.0`（**单列的第三个数**：扫盘没有子进程/
  重试/写盘 ⇒ 不能沿 `game_ceiling_sec`，那个含尝试次数与回收预算，会大到让挂死的扫盘也过关；
  正常一轮扫盘亚秒级 ⇒ 60s 是「机器挂了」不是「盘慢」）+ `scan_ceiling_line()`；
  ② `worker/iter_rollout._scan_bounded` 把三步各套一层 `call_bounded`，超界 ⇒ `UnreapableChildError`
  （本轮产物结不了算 ⇒ 还租约 + 立即重领重投；不报失败、云机不停）；
  ③ **异常分类不许被上界改掉**：`verify_shards` 的 `ProtocolError`（实产集 ≠ 声明集）由 `call_bounded`
  原样重抛 —— 确定性拒收不能被读成「机器卡住」（那是把内容的错记在机器头上）；`combine_reports`
  是纯 CPU 聚合，不包。
- **备选与否决**：① 复用 `game_ceiling_sec`（≈155s 起，对「扫一遍几百个小 JSON」太宽，等于没闸）；
  ② 只要 `SCAN_CEILING_SEC` 报一行、不处置（那就是 §24.5 ④ 那种「说了但不动」的形态，正是本次事故的
  成因）；③ 把超界当 `ProtocolError`（确定性拒收）上抛（会触发 `report_job_failure` ⇒ hub 终局 ⇒ 停腿
  ⇒ 反手停云机，与 §24/§25 口径冲突）。
- **落点**：`nn-training/common/game_watch.py` · `nn-training/worker/iter_rollout.py` ·
  测试：`nn-training/tests/{common/test_game_watch,remote/test_remote_iter}.py`。
- **指针**：`docs/nn/runtime-opt.md` §32.5（含「先红」取证：A/B 工作树上旧形态被 60s 外墙钟 kill）。

### §2026-10-07-rollout-stage-balance（2026-10-07，分关采样平衡：est 上界初批 + 有界多批补差；不改身份，事件可见化）
> 决策 `DECISIONS.md` §2026-10-07-rollout-stage-balance。归档 2026-10-11（第二轮瘦身）。

- **背景**：动态采集的**全离线腿**（`kind=run`）一轮只跑一批，局数按**全局** est 反解 ⇒ 每关同一个局数，
  而达标线是**分关** quota。x21-psh-b it168 真机实测：缺 4405 样本、同时丢 3333 样本（关间 samples/局 差 1.75×）。
  计划 `plan/rollout-stage-balance.plan.md`（v1 立案 → 评审 `plan/rollout-stage-balance.review-hy.md`
  四条 P0 + 六条 P1 → v2 修订）；交付 = 规则 `per-stage-v3`。
- **决定（两条链共用一套数学）**：① 首批按**分关** `est_hi = ceil(est_s × 1.15)` 反解（取上界 ⇒ 欠采小）；
  ② 节点侧**有界多批补差**（≤3 补差批 ⇒ ≤4 次 `run_iter_rollout`；每批用**实测均值**重估，末批 `×0.85`
  偏保守——缺口不可恢复、浪费可恢复）；③ 分关局数硬顶 `4 × ceil(quota/est_s)`（旧的**全局** est 口径会让
  低 est 关「配额未满就触顶」，而 DoD 把触顶当合格路径 ⇒ 静默短采）；④ 缺口是**硬指标**、浪费是**软指标**：
  触 cap / 批数用尽仍有缺口 ⇒ 轮报可见 + WARN，不静默。
- **常量冻结（真机 142 轮 per-game，bootstrap 2×10⁴ 轮）**：`DEFAULT_EST_HI_FACTOR=1.15`（首批过采 10.6%）、
  `DEFAULT_TOPUP_MAX_BATCHES=3`、`DEFAULT_LAST_BATCH_LO_FACTOR=0.85`。口径结果：P(本轮有缺口)
  **91.1% → 3.0%**（今天 → 本计划）、E[局数/轮] 157.8 → 162.0（+2.7%）、E[浪费] ≈ 2056 样本（≈17% 配额，只烧节点时间）。
- **否决与备选（评审 P0，逐条有现场数据）**：① **单批补差 + 末批实测均值**（P(缺口) 71.6%，与 DoD 互斥）；
  ② **放宽 `verify_shards` 为闭集**（`data_fp` 在云机两条链上都是**回显** ⇒ 那是净放松；改为「补差批各带自己的
  spec/`data_fp`」= 两次 `run_iter_rollout`）；③ **冷启动用课程声明 est + 无历史不派批**（回归：147 vs 真机 338.6，
  首波 84 局/关；且无历史 ⇒ 永不派批 = 全冷死锁）；④ **只在 `kind=iter` 上做**（该链 `rollout_src=node` ×
  `target_transitions>0` 被 `trainer/loop_remote_drive.py` 硬禁，打在死路上）⇒ 范围 = 本机连续配额链 + 全离线 `kind=run`。
- **身份**：分关分配与 est 同类（预算/运行参数）⇒ **不进** `corpus_identity_fp`、**不 bump** `VOLUME_RULE`（用户拍板），
  在训课程不拒收、不重开。代价：hub 重启后云机腿每关局数会变（§15.5 意义上的断点）⇒ 用**可见化**兜：本机链
  iteration 事件带 `volume_alloc_rule` / `volume_stage_stats`（additive，旧行 None），云机腿轮报带
  `volumeTopup{rule,batches,est_hi_factor,collected/games/shortfall_by_stage,wasted_samples,capped_stages}`。
- **落地**：`worker/volume_alloc.py`（纯函数 + 常量 + 同源校验）· `worker/iter_topup.py`（节点侧补差：子目录
  `job_dir/topup{k}/` 隔离 + 全局 `--out` 续号 + **同关**取 argv 模板）· `worker/rollout_argv.py`（`retarget_argv`
  从 `worker/plan.py`(L4) **下沉**成 L0 叶子——L2 的补差模块 import L4 是上向边，而 L5 的 `remote/worker.py`
  顶层 import 补差模块）· `worker/volume_waves.py`（分关字段 + 同源校验；秩 L0→L2）· `worker/plan.py` ·
  `common/manifest.py`（`volume` 进白名单）· `remote/worker.py` · `trainer/loop_{volume,export,steps,core}.py`。
- **门禁**：nn python gate 全绿（ruff + mypy + tests/ + e2e/）；根 `bun run check` 2418 pass / 0 fail。
- **落点**：全文 → `docs/nn/training-stack.md` §30；单测 → `nn-training/tests/worker/test_{volume_alloc,iter_topup}.py`（含跨重启逐批 byte 相同）。

### §2026-10-08-goalnn-rollout-local-scratch（2026-10-08，rollout/eval 热路径 IO 落节点本地盘：共用一套 scratch，回落即今天的行为；立案 plan/rollout-local-scratch）
> 决策 `DECISIONS.md` §2026-10-08-goalnn-rollout-local-scratch。归档 2026-10-11（第二轮瘦身）。

- **背景**：云机 rollout 一轮 85 个 bun **同时**把 TS 运行时树（读）· 每局 shard（写）· 权重（读）
  压在 `/kaggle/working`（网络挂载点）上；本机同样 85 并发从不生病（它写本地盘 `tmp/`）
  ⇒ 病在「并发 × 网络挂载点」。eval 腿（94 并发 / 200 局 / 与下一轮 PPO 并行）读的是**同一棵树**。
- **备选与否决**：① 只写 `/dev/shm`（用户原话的「内存」）——否（Docker 默认 64MB，一轮需 170–280MB），
  降为候选链第 2 档；② 整轮跑完再一次性搬回——否（峰值占满本地盘 + 盘坏要等 85 局跑完才知道）⇒ 流式；
  ③ 起后台 drain 线程——否（主线程在 `wait()` 循环里本就串行，多一套队列与锁只换来跨线程回传 stuck）；
  ④ 只搬产出、TS 树留网络盘——否（它是**每进程读一遍**且文件数最多，治不干净）；
  ⑤ 把 `run/` 整体搬 `/tmp`——否（`run/` 是产物目录 = 跨会话续跑的锚点）；
  ⑥ 把 eval 的逐局账本也搬 scratch——否（`settle_eval_summary` 的聚合读面是**文件**，且它是 cell 死后
  唯一的续跑凭据，而换掉的只有 open 的目标）⇒ 账本留在产物目录；⑦ 硬指定 `/tmp`（不测速度）——否（无取证）。
- **决定**：新 `common/scratch.py`（L0 叶子层）提供落点链（`NN_ROLLOUT_SCRATCH` > `/dev/shm` > `/tmp` >
  **`None`**；容量**与速度**两闸）+ 作业私有布局（`r/`、`eval/`）+ 内容寻址的共用 TS 家
  （`nn-rollout-ts-<sha>`）+ 闸内原子 drain；`worker/iter_rollout` 与 `remote/plan_handoff` 分别在
  **装载期**换根、**结算一局搬回一局**（eval 轮末清）；**回退档 = 逐字今天的行为**（不搬 / 不 drain /
  不换根），协议与 `data_fp` 一个字节不改。三条写死的判据：暂存在 job 目录**之外**（`scan_shard_dirs`
  是 rglob、`data_fp` 只读 manifest 三项 ⇒ 半截拷贝拦不住）· 确定性 errno（`ENOSPC`/`EROFS`/`EACCES`…）
  响亮上抛、**不进无界重投** · **安装票**（锁内复核 + `os.replace`）让被放弃的 copier 永远装不进去。
- **违反后果**：暂存放回 job 目录 ⇒「目录齐、obs 截断」静默错一局；被放弃的 copier 装旧数据 ⇒
  跨轮静默错数据；账本搬 scratch ⇒ summary 欠计 + cell 一死整轮重评；往不比 job 目录快的盘换根 ⇒
  零收益 + 多两条失败面。
- **测试**：`tests/remote/test_rollout_scratch.py`（30 例；四处反探针逐条转红）·
  `tests/remote/test_remote_iter.py` **一个字不改**全绿（协议零改动的验收点）· `bun run pygate` /
  `bun run check` 绿。—— 全文（背景 / 备选与否决 / 证据 / 后果）→ `docs/nn/runtime-opt.md` §34


**家族 C — 节点单实例互斥**

### §2026-09-29-goalnn-single-instance-guard（2026-09-29，一个 node id 只准有一个 agent 在听：互斥在应用层，不靠内核 EADDRINUSE）
> 决策 `DECISIONS.md` §2026-09-29-goalnn-single-instance-guard。归档 2026-10-11（第二轮瘦身）。

**决策**：「一个 node = 一个监听实例」是 codeHash 门的前提，必须由 agent 自己保证。起听**之前**做一次
互斥判定（`tools/agent/single-instance.ts` 纯函数，判定表见全文）：**HTTP 探活 `/v1/status` 优先于 pid
锁文件**；`<WORK_DIR>/agent.lock`（`tmp/dist-agent/agent.lock`）用 `fs` 的 `'wx'` 独占创建作唯一互斥
原语（同时冷启动只有一个赢家），且锁在**预热之前**就抢。缺省 **fail-closed：拒起**（`exit(2)` + 一行
指路日志：既有实例的 `pid`/`codeHash`/`bootId`/`uptime` + 怎么停它）；接管只认两个显式入口——
`--takeover`、或 `/v1/restart` 交接时由父进程注入的 `SAMPLER_HANDOFF=1`（+父的 bootId；child 只准接管
**自己的父进程**）。`/v1/status` 与 `/v1/ping` 加法新增 `pid`/`bootId`/`instanceGuard`（旧字段逐字不变）。

**为什么**（h3-geo / x20-geo it1 云端 `grad` 5 连炸）：`serveWithRetry` 为重启链在 Linux 开了
`SO_REUSEPORT`（TIME_WAIT 期间即时重绑），副作用是**第二个实例绑同一端口也静默成功**——EADDRINUSE
这条护栏被拆掉了。a98 上两个 agent 并存 ⇒ 一轮 192 局被内核按 4 元组哈希分到两个代码版本 ⇒ 旧版本
（metrics 45 列）shard 进 payload、云 worker 是 v9 ⇒ 5 轮连炸、整门课 aborted；同时 `/v1/restart` 可能
重启错那个实例、`codeHash` 门变成抽签。Termux/proot 无豁免（proot 只伪造 `getuid()` 视图，内核看到的
仍是同一个 Termux app UID ⇒ 同 euid 约束天然满足）。

**被否决**：① 删 `reusePort`（TIME_WAIT 那条腿会退化成 120s 重试 / 崩——内核那条路是重启链的底座，
不能拿来当互斥）· ② 只靠 pid 文件当判据（pid 只在交接路径写、且会被系统复用；`reusePort` 下 bind 必
成功 ⇒ 没有「真的有人在服务」的判据）· ③ 缺省自动杀旧实例（共享 Termux/proot 环境里杀错进程代价高；
要接管就显式说）· ④ 「换个端口 / 不带 `reusePort` 再试」当兜底（把「同 node 两版本」变成「同 node 两
端口」，门与账本照样失效）。

**违反后果**：退回「第二个实例静默共存」⇒ `metrics_version` 混血、`grad` 连炸、整门课 aborted（发布端
的行宽版本门只拦得住「已进 payload 的旧版本」，拦不住「一个 node 两个版本」这个更上游的事实）；把
`'wx'` 换成「先 stat 再 write」⇒ 同时冷启动的两个实例双双通过判定。

—— 全文（现场 / 三平台对照 / 判定表 / 交接标记 / 观测字段 / 真机排查配方 / 本机复验读数）
→ `docs/nn/runtime-opt.md` §29

## 附：本文件旧编号对照（拆分前 `docs/nn.progress.md` 的 § 号）

旧 §66→§1 · 旧 §95→§2 · 旧 §124→§3 · 旧 §125→§4 · 旧 §126→§5 · 旧 §127→§6 · 旧 §131→§7 · 旧 §136→§8 · 旧 §140→§9 · 旧 §141→§10 · 旧 §142→§11 · 旧 §143→§12 · 旧 §144→§14 · 旧 §145→§15

<!-- cleanup-archive 2026-12-19 -->

## §2026-12-06-conv-round2
- **背景**：conv 形状运行期化之后重审 native/wasm 内核的性能余量（用户 2026-12-06 指令：
  「试验仍然值得做的前 4 项，任何微小提升都要，只要正确且稳定」）。
- **采纳①（pad5 单通道化）**：原实现一次铺 h 个通道的 30×30（h=64 ⇒ 230 KB 写 + 回读），
  再逐通道读；现在在 `conv5dw` 的通道循环里每通道铺一张 3.6 KB 小图（放**工作区**，不是栈：
  3.6 KB 栈帧会引入 `__chkstk`，破坏 freestanding 零符号）。写入字节与拷贝内容不变 ⇒ 逐位相同。
  工作区契约不变（仍按 `workspaceFloats` 的上界分配，`pad5` 区只用到前 900 个 float，不 bump ABI）。
- **采纳②（conv3 组宽 = `CF_CONV3_OC`，wasm 8 / native 4）**：wasm 单层 1.23–1.34×（4 条累加链
  藏不住 FMA 延迟）；native 8 组在寄存器压力下无稳定收益（0.81–1.20×，噪声内）。组宽只决定
  「哪几个 oc 共用一次像素循环」⇒ 两侧输出仍逐位相同。
- **实测否决③（bias 初写 / relu 尾扫融进 conv3 像素循环）**：native ≈1.00×、wasm **0.905×**
  （每像素多一个 first/last 分支，破坏像素向量化）；而两趟整张扫本来就只值 ~1%（173 KB×2）。
- **实测否决④（dw+pw 行融合，去掉 bufB 往返）**：native **0.90×**、wasm **0.59×**（逐位相同）。
  pw 已在 FMA 峰值，按 26 像素行切块只能出 16+8+2 的碎 tile；dw 也失去整行 26px 的矢量循环。
- **测量方法（本轮教训）**：本机墙钟抖动 ±40%，同一进程 dlopen 两个库还会让权重工作集翻倍
  （绝对时间近似 ×2）。可信做法 = 单库单进程、逐次计时取**最小值/分位数**，两库交替跑多轮；
  `kernel-phases.ts` 的插桩库在 pw 阶段与生产库差 ~20%（插桩改变内联/寄存器分配），**不能**
  当生产 A/B 用，只能看阶段占比。
- **收益（保守口径）**：native ≈ +1%（min/p10，噪声内偏正）、wasm ≈ +2–6%（各进程最小值的
  中位数）；四项合起来是「小优化」，不是大改。
- **验证**：4 个形状（含 `h=17` ⇒ 8-oc 与 4-oc 尾路径、`in_ch=18`）native/wasm 输出与 HEAD
  **逐位相同**；prebuilt 重建 9 native + wasm32（wasm 7350→9963 B），`--check-prebuilt` 绿；
  `bun run check` 2894 pass / 9 skip / 0 fail；`bun run build`；conv-wasm / native-parity /
  native-prebuilt 37 pass（含 WSL dlopen 两条 linux-x64，最大差 1.43e-6）。
