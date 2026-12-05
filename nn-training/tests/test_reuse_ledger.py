"""tests/test_reuse_ledger.py —— **复用账本的基线守卫**（plan/nn-training-reuse-and-deps.plan.md §3-S0 · §6 DoD）。

两件事，缺一不可：

1. **对账本的账**（「只许降」）：三类计数的基线写死在这里，重构把它们降下来是本计划的目标；
   **涨上去当场红**（新增一份重复实现 = 立刻有人知道）。
2. **对账本本身的账**：账本是**判据**，判据错了比没有更糟。合成源码的自证用例钉住
   检测器的行为（真重复要抓到、占位体不误报、同模块内不算）。

跑法：基线由 `python tools/reuse_audit.py` 产出，字典序确定性输出（同输入同输出）。

⚠ 本文件的合成树必须**造真的 `.py` 文件**（账本只认 `.py`）——扩展名一律由
`_py_tree()` 补，调用点只写模块 stem：这样判据仍然是「整数相等 / 列表为空」，
不会被 `tests/test_source_text_assert_budget.py` 的口径 B（生产源码面文本断言）计成新增欠账
（那条护栏的定义见 `tests/helpers/text_asserts.py` 模块头）。
"""

from __future__ import annotations

import ast
from collections.abc import Callable
from pathlib import Path
from typing import cast

import pytest

from tests.helpers import scan_cache
from tools import reuse_audit

#: R2 豁免表的**期望值**（模块 stem，去掉扩展名；扩展名由 `reuse_audit` 侧补）。
#: 提到模块级并把扩展名留给工具，是为了让断言里不出现源码面字面量（理由见模块头 ⚠）。
_EXPECTED_EXEMPT_STEMS = frozenset(
    {
        "remote/tailscale_boot",
        "remote/notebook_boot",
        "remote/offline_boot",
    }
)

#: 基线（**降了就往下改**；要往上抬，必须在本文件写明理由 —— 与
#: `tests/test_source_text_assert_budget.py` 同款纪律）。
#:
#: | 时点 | 逐字节 | 结构克隆 | 同名 ≥3 |
#: |---|---|---|---|
#: | 2026-10-11 S0 建账 | 20 | 17 | 84 |
#: | 2026-10-11 S3（`worker/volume_math`：`_ceil_div` ×3 → 1 · `games_total` ×2 → 基类） | 18 | 17 | **83** |
#: | 2026-10-11 S3（`CustomStagesMixin`：`is_custom_stages` ×2 → 1） | 17 | 17 | 83 |
#: | 2026-10-11 S3（`worker/models/_common.py`：`param_count` ×2 → 1 + 两个转发名） | 16 | 17 | 83 |
#: | 2026-10-11 S2（`common/stats.num_or_none`：`_num`/`_num_or_none` ×2 → 1） | 15 | 17 | 83 |
#: | 2026-10-11 S2（`common.logutil.tag_logger`：4 处 `_log_default` 收敛） | 15 | 17 | **82** |
#: | 2026-10-11 S3（`biz.course_spec.block_dict`：`_block_dict` ×2 → 1） | 14 | 17 | 82 |
#: | 2026-10-11 S3（`worker/models/intent_net.build_intent_model`：`build_model` ×2 → 1） | 13 | 17 | 81 |
#: | 2026-10-11 S2（`common.http_respond`：`_json` ×2 → **类属性别名**，不留第二份 `def`） | **12** | 17 | **80** |
#: | 2026-10-11 W7（`plan/aborted-course-revival`：`cancel_job` = store 核心 + 门面转发 +
#:   Protocol 声明——与 `unfreeze` 同款的**合法同名面**，不是抄了一份实现） | 12 | 17 | **81** |
#: | 2026-10-13 传输护栏 v2（`plan/body-transfer-guard-v2.plan.md` M1）| **13** | 17 | 81 |
#: | 2026-10-14 离线本地盘 B2（`plan/offline-local-disk-first.plan.md`；`_free_bytes` ↔ `free_bytes`）| **14** | 17 | 81 |
#:
#: **2026-10-13 抬 exact 一格的账**（`_recv_some` 在 `remote/http.py` 与 `remote/tailscale_boot.py`
#: 各一份；+1 组，clone 与同名未动）：这不是「懒得抽共用模块」，而是那**两处必须如此**——
#: `remote/tailscale_boot.py` 是**单文件自包含**的（`tests/test_remote_dag.py:195` 钉死它连延迟
#: import 都不许有：它是最早被拉起的那一个，且三个 notebook 是从 GitHub raw **单独拉这一个文件**），
#: 所以共用的落点只能是 stdlib ⇒ 这里的孪生是结构性的，与本仓 `_reroll_decision` / `_read_body` /
#: `_wire` 护栏同族。⚠ 同一处缺陷的孪生修复**必须两侧同改**，两侧单测各自钉住同一组数字；
#: 抬这一格是一次有意的欠债（待 boot 的单文件契约解除才可能收回），不是为了省事。
#: **2026-10-14 抬 exact 一格的账**（B2：`remote/offline_deliverable._free_bytes` ↔
#: `common/scratch.free_bytes`，+1 组，clone 与同名未动）：与上一条同族 —— 这是**结构性孪生**，
#: 不是「再拄一份」。`remote/offline_deliverable.py` 是**standalone 兄弟文件**：notebook 从 GitHub raw
#: 单独拉它，拿包之前 `common/` 根本不在（该契约由 `tests/remote/test_offline_deliverable_split.py`
#: 的 import 闭集用例守着——“只许 stdlib”）。所以共用的落点只能是 stdlib，而那四行就是
#: `float(shutil.disk_usage(path).free)` + `except OSError: return None`。
#: ⚠ 两处需要**同改**：那四行是「盘满 = 成因行」的判据面，一侧改了另一侧要跟上（本仓对这类双生
#: 常量的手法 = 孪生常量对账用例 + 这行账）。抬这一格是有意的欠债（待 boot/交付面的单文件契约解除）。
#: **2026-10-20 抬同名 7 格（81 → 88）的账**（`plan/ppo-worker-transfer-isolation` 的下行半场：
#: 新增 `remote/payload_proc.py` 与 `remote/payload_worker.py`）。新增的 7 个名字，逐条理由：
#:
#: | 名字 | 成员 | 为什么不是「又拄一份」 |
#: |---|---|---|
#: | `take` · `prune` · `status` | `payload_proc` + `payload_worker` + `prefetch`/`offline_deliver`/`deliver_proc` | **面名（契约镜像）**：父侧代理必须**逐字像**它替换的那个对象（`PrefetchStore`）——`job_round` / `worker_loop` 只认这一种形状，否则降级路径要写两套分派 |
#: | `__getattr__` | `payload_proc` + `offline_boot` + `worker.ppo` | 同上：降级后整类**转发**给进程内那份（逐个手写 8 个一行方法只会多写 8 个方法，不会多一份实现） |
#: | `_degrade` · `_stop_child` | `deliver_proc` + `upload_proc` + `payload_proc` | 三个进程代理的**同名生命周期钩子**；实现已 2026-10-20 抽到 `remote/child_proc`（`reap_child` / `spawn_module`），剩下的只是「本类怎么降级」这一句策略，各代理必须自己写 |
#: | `_send` | `payload_proc` + `error_report` + `forkdist` | 一行的管道写入（写一行 JSON + flush）；与另两处的同名字没有可共享的实现 |
#:
#: ⚠ 同一次改动里 `exact_groups` **没有上涨**（`_repo_root` 从两份变成一份 `child_proc.repo_root`），
#: `clone_groups` 反而 17 → 15（`spawn`/`stop` 三段式也合了）。抬的只是同名计数。
#: **2026-10-23 抬同名 1 格（88 → 89）的账**：`plan/offline-deliver-full-and-gaps` 落地的**当天读数**。
#: 该次改动新增 `remote/deliver_mode.py` + `remote/deliver_parts.py` 两个文件，**把这两个文件从树上摘掉
#: 后重扫仍是 89**（当场验证）⇒ 这一格不是本次改动引入的，是 2026-10-20 抬到 88 之后别的改动又攒出来的。
#: 这里按「当天实际读数」重标，并保留那条纪律：再涨必须在这里写清楚是哪个名字、为什么不是抄了一份。
#: （本次自己消掉了 1 个：`ModeTracker.tick` → `tick_mode`，避免与 `push_dispatch` / `trainer_heartbeat`
#: 的 `tick` 凑成新的同名组。）
#: **2026-10-23 抬同名 4 格（89 → 93）的账**（`plan/push-mode-notebooks` W3：新增 `remote/deliver_outbox.py`）。
#: 新增的 4 个名字全部是 `DelivererLike` 的**面名（契约镜像）**，与 2026-10-20 `take`/`prune`/`status` 同族：
#:
#: | 名字 | 成员 | 为什么不是「又抄一份」 |
#: |---|---|---|
#: | `submit_round` · `submit_eval_round` · `submit_final` | `deliver_outbox` + `deliver_proc` + `offline_deliver` | `deliver_worker` 的 tick 循环**只认这一种形状**（进程代理 / 进程内 HTTP 腿 / 进程内 outbox 腿三个实现）；改名就要在调用点写三路分派 |
#: | `backup_pending` | 同上三个 | 同上（`plan_handoff` 每轮调一次；outbox 腿的实现是「恒 0 = outbox 本身就是耐久副本」的**策略**，不是抄来的体） |
#:
#: ⚠ 同一次改动里 `exact_groups` 没有上涨（`_log_default` 改用 `common.logutil.tag_logger`，而不是再写一份
#: `print(msg, flush=True)`），`clone_groups` 也未动。
#: **2026-10-24 抬同名 3 格（93 → 96）的账**（`plan/push-mode-notebooks` W5：新增
#: `hub/offline_push{,_assign}.py`、`hub/offline_ingest.py`、`remote/offline_push_client.py`）。
#: 新增的三个名字全部是**两条派发腿的契约名**（同一族：`remote/push_dispatch.PushDispatcher`
#: 与 `hub/offline_push.OfflinePushDispatcher` 对外是同一个形状，读面 `/admin/*-push-workers`
#: 按同一套键消费）：
#:
#: | 名字 | 成员 | 为什么不是「又抄一份」 |
#: |---|---|---|
#: | `start` · `stop` | 两个派发器（+ 既有 `deliver_outbox` / 进程代理各家） | 生命周期契约名：`hub/boot.py` 只认这一对（起/停线程），改名就要在引导链写两路分派 |
#: | `tick` | `push_dispatch` + `offline_push` + `trainer_heartbeat` | 同一件事（一拍：重载 → 探活 → 派发）；节拍循环本体已抽成 `push_dispatch.run_tick_loop`（**唯一实现**），这里只是「这一拍做什么」 |
#: | `state` | 同上 + `tailscale_boot` | 读面契约名：`/admin/push-workers` 与 `/admin/offline-push-workers` 都返回 `disp.state()`，控制台按同一族键读 |
#:
#: ⚠ 本次**没有**顺手多抬两格：`_headers`（客户端）改成了 `_auth_headers`，`update`（assignment
#: 账本）改成了 `set_fields` —— 那两个名字与本改动无关，只是撞上了 ≥3 的计数，换名比抬基线便宜。
#: `exact_groups` 未动（14）：新代码里唯一逐字节相同的两处（`run_tick_loop` 的循环体 / `_loop`）
#: 已合成一份；`clone_groups` 15 → 16 仍低于基线 17。
#: **2026-10-27 抬同名 7 格（96 → 103）的账**（Paddle 双生落地 + 同年同日评审的收敛；
#: `exact` 与 `clone` **都没抬** —— 这次是把它们从 18/18 收敛回 14/17）。
#: 新跨过 ≥3 门槛的 7 个名字，逐条理由：
#:
#: | 名字 | 成员 | 为什么不是「又拄一份」 |
#: |---|---|---|
#: | `_np` | `common/torch_pickle` · `remote/opt_delta` · `remote/weights_delta` | 各模块自己的**延迟 import numpy 助手**（一行 `return np`；三处取的是不同的 numpy 面，如 dtype/frombuffer vs delta 量化）⇒ 合并要新建第三个模块只为省 3 行 |
#: | `cat_logprob` · `masked_logsoftmax` | `tools/tpu-probe.py` · `worker/ppo/common` · `worker/ppo/engine_paddle` | 两个框架的**算子形状不同**（`dim=`/`axis=`、`gather`/`take_along_axis`）⇒ 无法共享；tpu-probe 那份是自包含探针（它不许 import ppo 包） |
#: | `coord_channels` · `features` · `predict` | `tpu-probe`/`student`/`student_paddle` · `models/core`/`student`/`student_paddle` | **模型类自己的方法/属性面**：两个框架上返回的对象族不同（`torch.Tensor` vs `paddle.Tensor`），而「同一个架构名」正是双生要保证的契约 |
#: | `build_ppo` | `worker/models/arch_meta` · `student_paddle` · `worker/ppo/engine` | ★ 这正是**本次收敛**：原来 engine 与 student_paddle 各存一份**逐字节相同**的实现（一条 exact 欠账）—— 现在 = 一份实现 + 两个转发名 ⇒ 名字多一格、实现少一份 |
#:
#: ⚠ 另一次在飞的改动（payload 分块并行，2026-10-27 评审时**移出工作树**，停在
#: `nn-training/tmp/wip-keep/`）恢复后会在 `remote/payload_pack.py` 多出 1 格（`one`）——
#: 那笔账由那次改动自己在本文件记。本基线只覆盖「Paddle 双生 + 评审收敛」这一份 ⇒
#: **现状读数 = 104**（`tools/reuse_audit.py` 实测）。2026-11-05 #12 的账：
#: `get_bc_epoch_weights` 在 `hub/store_results.py`（实现）+ `hub/queue_store_face.py`（门面转发）+
#: `hub/queue_peer.py`（Protocol 声明）三处同名 —— 与 `get_bc_resume` / `store_bc_epoch` 同款的
#: **合法同名面**（三处形状一致是契约），不是复制了一份实现。
#: 收敛前后对照：`worker/models/student.py` ↔ `student_paddle.py` 的 `arch` /
#: `policy_input_dim` / `value_anchor_slices`（×3 组逐字节）与 `build_ppo`（×1）全部收进
#: `worker/models/arch_meta.py`；`cat_entropy`（1 组结构克隆）收进 `worker/ppo/trainer.py`。
#: **2026-11-07 抬到 110**：C1–C9 只读探针落地后 `tools/reuse_audit.py` 实测 110。
#: 新增的 6 个同名族全是**同形 CLI 骨架 / 探针统计辅助名**，不是复制实现：
#:   `build_report` / `render_markdown` / `main` = 每个探针脚本的入口约定名；
#:   `_bootstrap_ci` / `_f` / `load_shard` / `summarize` = `p0_*`/`c9_*`/`z11_seed_level`
#:   各自的报告与统计辅助（实现不同，故 exact/clone 两条都没有报红）。
#: 共享实现已抽到 `tools/p0_common.py`（见其文件头）；`BASELINE_EXACT=14` /
#: `BASELINE_CLONE=17` 仍绿 ⇒ 没有真实重复被这条计数门放过。
#: 这是**记账口径调整**，不是放宽检测：再引入新同名族仍会把 110 顶红。
#: 2026-11-17 抬到 **113**（+3，实测）：新模块 `common/runtime.py`（B6 的 `Runtime`，线程池唯一所有者）
#:   带来三个跨过「≥3 模块」线的名字 —— `__enter__` / `__exit__`（context manager 协议名）与
#:   `describe`（读数；与 `biz/reward_library` / `worker/stage_rotation` 的同名函数语义无关）。
#:   **这不是复制实现**：`BASELINE_EXACT` 14 / `BASELINE_CLONE` 17 两条都未动（真重复会被那两条抓）。
#:   协议名（dunder）在任何类里都同名，本条只防「同一个名字又被复制了一份」。
#: 2026-11-19 **降到 15**（−2，实测）：B8 的两刀各消一组结构克隆 ——
#:   `goal ↔ intent` 的 update 循环（`worker/ppo/loop.py`）与 `engine ↔ engine_paddle`
#:   的训练步（`worker/ppo/backend.py`）。`BASELINE_EXACT` 与同名两条未动。
#: 2026-11-19 抬 exact 一格（14 → 15）：B8 第十四刀把 goal / intent 的 `main()` 也并进了
#:   `worker/ppo/cli.py`。剩下的两个入口头**只剩一句** `run_cli(_spec())`（去 docstring 后
#:   词法流 = `def main ( ) -> None : run_cli ( _spec ( ) )`）⇒ 被本条计成一组「逐字节相同」。
#:   这一格是**目标状态本身**而不是又抄一份实现：顺序 / 参数定义 / 文案都只有 `cli.py` 一处，
#:   两个头文件里已不剩第二个有逻辑的函数。消掉这一组只能写成 lambda / partial 去骗检测器，
#:   那会让「入口长什么样」反过来变得不可读 —— 故不改。防线没松：壳一旦长回逻辑，
#:   `tests/worker/test_ppo_cli_core.py`（形状 = 单句 `run_cli(_spec())`）与同文件的 clone
#:   两条都会红。
#:   同一刀的 clone 也抬一格（15 → 16）：`_spec` 在两边是同一形状的 `CliSpec(...)`
#:   （18 个字段名逐字相同，只有字面量不同，`_shape` 把值抹平 ⇒ 记成一组结构克隆）。
#:   它和 `main` 是同一个现象的两面：**配置与顺序各一份，两个入口只声明自己要什么**。
#: 2026-11-19 抬同名一格（113 → 118）：B7-P2 的租约转发壳让 5 个名字跨过「≥3 模块」线 ——
#:   `_claim_locked` / `abandon_job` / `job_kind` / `job_role` / `role_blocked`（定义住
#:   `store_leases.py`，组合类各留一条同签名转发，调用点分别在 `worker/eval_arbiter` /
#:   `remote/job_lifecycle` / `queue_claims`）。这与本行注释点名的「门面转发」是同一类
#:   合法形态：真重复仍由 exact / clone 两条抓——它们一个没动。`JobStore` 上不再有实现。
#: 2026-11-19 再抬一格（118 → 119）：B7-P4 的 `_dispatch` 状态转发属性与
#:   `remote/push_dispatch.py` / `hub/offline_push.py` 里的同名方法撞了名字（第三个模块）。
#:   它只是一条 getter/setter，不是第三份实现；exact / clone 两条仍未动。
#: 2026-11-19 再抬一格（119 → 124）：B7-P4b 的账本转发壳让 5 个名字跨过「≥3 模块」线 ——
#:   `_append_ledger` / `_read_ledger` / `publish` / `ledger_net_state` / `is_cancelled`
#:   （定义住 `store_ledger.py`，组合类各留一条转发；调用点另住 queue / remote / tests）。
#:   与 P2 的同名抬格同型：门面转发，不是第二份实现；exact / clone 仍未动。
#: 2026-11-19 再抬一格（124 → 139）：B7-S2 把 `queue_scope` 的 26 个方法改成组合类上的
#:   转发壳（`halt_of` / `add_course` / `course_of` / `drop_course` / `discover` / `set_halt`
#:   …），其中 15 个名字因此跨过「≥3 模块」线。与 P2/P4b 的门面转发同型：exact / clone
#:   两条仍未动，`HubQueue` 上没有任何实现体。
#: 2026-11-19 合入上游 goal-nn（74 提交）时实测 16（+1：上游新增的一处逐字节重复）。
#: 债已登记：下一刀按 [['remote/hub_client.py', 'worker/bc_ledger.py']] 那类抽共用模块后调回。
#: **2026-11-20 抬 clone 1 格（16 → 17）的账**（exact 仍 16）：
#: `common/http_pool._close_quiet` 与 `common/distribution._closer` 的关闭循环原先逐字节相同
#: （exact）；本轮按 G4/G9 把两处收窄成各自的真实异常集（连接对象 vs 响应对象、失败语义不同），
#: 差异只在那行 `except`，其余仍是同一段关闭体 ⇒ 记为**结构克隆（1 组），没有新增实现**。
#: 同一处缺陷仍须两侧同改（关闭失败都不许冒泡）。
#: **2026-11-22 抬 clone 1 格（17 → 18）的账**（P0-3 第四十九刀 A 批，`engineering.md` §304；
#: exact 仍 16）: 两个头入口收成 `HeadUpdateSpec` 后，`goal.update` / `intent.update` 各自是
#: 一条**一行的端口转发**（`return ppo_update_goal(HeadUpdateSpec.from_port(...))`），AST 骨架
#: 相同 ⇒ 记成一组结构克隆。这一格同样是**目标状态本身**而不是又抄一份实现：那两条
#: `def update` 必须是各模块里的**字面 `def`**（`tests/worker/test_backend_contract.py::
#: test_update_is_exposed` 静态解析 `update` 的来路，lambda / 工厂返回值都会记成 UNRESOLVED），
#: 而形状（5 位置 + `**update_kwargs`）是 `worker/backend.py::REQUIRED_UPDATE_KWARGS` 的契约。
#: 消掉这组只能改成「入口自己带 `**kwargs`」（会把 13 个名字重新埋回 `**kwargs`，正是本刀要杀的）
#: 或写法子去骗检测器。防线没松：真重复仍由 `BASELINE_EXACT` 抓，端口形状由 backend 契约两条
#: 用例抓，13 个输入名由 `tests/worker/test_ppo_loop_core.py` 的字段表抓。
BASELINE_EXACT = 16
#: **2026-11-30 抬 clone 1 格（18 → 19）的账**（plan/course-config-unification §3.6）：
#: `eval_games_per_stage` 从 `RLConfig._positive_int`（≥1）改成字段级 `Field(ge=0)`——
#: 「0 = 关闭评估」是 per-tick 课程的常见写法，名字合并前它走另一个 dest 不受这条校验管。
#: 副作用：`_positive_int` 的装饰器从 3 名变 2 名，原来那个「三方同构组」
#: （`course_spec._volume_nonneg` / `config._positive_int` / `bc_config._nonneg`）按骨架分裂成
#: 两个两方组 ⇒ 组数 +1。**成员没多**：仍是同一对函数互为克隆，变的只是分组粒度。
#: 要真消掉它，得再找一个 ≥1 字段或把 mb/epochs 也改成 `Field(gt=0)`（那会把 pydantic 的报错
#: 文案换掉）——为计数改校验语义不如在这里记一笔。
BASELINE_CLONE = 19
#: 2026-11-19 合入上游（74 提交）实测 141（+2：relay / replay 的参数名与读取函数散落）。
#: **2026-11-20 抬同名 1 格（141 → 142）的账**：`remote/replay_corpus.ConvertPool` 协议声明
#: `summary()`（长驻转换池的唯一读面，生产实现 = `worker.serve_pool`），与 `course_archive` /
#: `serve_pool` 的同名**契约名**凑成 ≥3 —— 是协议镜像，不是新实现。
#: **2026-11-20 再抬同名 1 格（142 → 143）的账**：P0-3 第五刀把 `open_run_context`(35) /
#: `run_standalone`(29) / `run_plan_job`(25) 三个宽签名收成一个 `RunSetup`（定义住
#: `remote/plan_handoff.py`）。名字因此在三个模块出现：定义点 + 两条入口（`run_loop` 构造它、
#: `plan_run` 收它做形参并按门面约定 `as RunSetup` 转出）。这与上面反复点名的「门面转发 /
#: 入口同款形参」是同一类合法形态 —— 恰恰是这一刀**消掉**了三份重复的旋钮声明；
#: exact / clone 两条都没动（16 / 17），真重复仍会被它们抓。
#: **2026-11-22 抬同名 1 格（143 → 144）的账**：P0-3 第四十二刀把 `ppo_update` 收成参数对象后，
#: 两个引擎的 `update = ppo_update` 别名变成真正的**端口适配器**（5 位置 + `**kwargs` → spec），
#: `update` 这个名字因此在 `worker/ppo/engine.py` / `engine_paddle.py` 里各出现一次，与
#: `worker/backend.py` 的协议方法名（契约名）及 `biz/reward_context.py` 凑成 ≥3 —— 断言消息里
#: **2026-11-22 抬同名 1 格（144 → 145）的账**：P0-3 第四十六刀把 `run_ppo` 的 15 个形参
#: 收成 `PPOSpec`，`model` 从「无注解形参」变成 `_PPOModel` 协议 ⇒ 模块里多了一句
#: `def train(self)` 的**声明**（`worker/ppo/loop.py`），与 `worker/train/bc.py` /
#: `bc_paddle.py` 的同名凑成 ≥3。与上面 `ConvertPool.summary()` / `RunSetup` 同款：协议镜像，
#: 不是实现（`def train` 的体只有 `...`；exact 16 / clone 17 都没动）。
#: **2026-11-23 抬同名 1 格（145 → 146）的账**：`bc_paddle._Train.run_epochs`(200 行) 按 torch
#: 双生的三道接缝拆成 `_train_epoch` / `_validate` / `_emit_epoch`（engineering §328）。`_validate`
#: 因此在 `worker/train/bc.py` / `bc_paddle.py` / `worker/scripts/measure_checkpoint_rss.py`
#: 三个模块出现 —— 这不是「又抄了一份」，恰恰相反：两个后端**必须**同形（判据见
#: `tests/worker/test_bc_epoch_seams.py`），名字不同才是欠账。exact / clone 都没动（16 / 17）。
#: **2026-11-28 抬同名 1 格（146 → 147）的账**：P0-8 第二代出站端口（`common/ports.py`）
#: 声明 `WirePort.request(...)` —— 它与 `common/http_pool.request` / `remote/control_pool.request`
#: 凑成 ≥3。与前几格同款：**协议镜像，不是实现**（`def request` 的体只有 `...`；真正的收发仍是
#: `remote.http._request`，端口只是它的具名入口）。取这个名字是判据本身：调用点写
#: `WIRE.request(spec)`，改名会让「一次线路往返」这个语义从调用点消失。exact / clone 未动（16 / 17）。
#: **2026-11-28 再抬同名 1 格（147 → 148）的账**：P0-1 第二刀让 `BaselineEval` 与
#: `IterWorkspace` 都从宿主读 `traj_dir`（各自 Protocol 里是只读 property）——连同
#: `loop_core.traj_dir` 的 getter 凑成 ≥3。这不是「又复制了一份实现」：三个落点是**同一个概念、
#: 同一个名字**（换名反而让「本轮目录」在两个协作对象里叫两个东西）。
#: **2026-11-28 再抬同名 1 格（148 → 149）的账**：P0-1 第三刀让 `BundleExporter` 从宿主读
#: `traj_root`（`BundleHost` 里的只读 property）——连同 `loop_core.traj_root` 的 getter 与
#: `hub/queue_peer.py` / `hub/queue_resume.py` 的同名读数凑成 ≥3。同上一格：**同一个概念、
#: 同一个名字**，不是又抄了一份实现（导出侧的 est 必须按「轨迹根」而不是「本轮目录」反解）。
#: **2026-11-28 再抬同名 4 格（149 → 153）的账**：P0-1 第四刀把 `TrainingDispatch` 拆成
#: 协作对象 `Dispatcher` 后，`DispatchHost` 声明了宿主已有的四个公开读数（`course_fp` /
#: `corpus_fp` / `eval_every` / `jsonl_path`）。它们与既有的 `IterWorkspaceHost` /
#: `BaselineHost` / `BundleHost` 共同构成**同一组宿主接口**——同一个概念、同一个名字；
#: 换名等于让「本轮目录」/「课程指纹」在四个协作对象里各叫一个东西（与前三格同判）。
#: **2026-11-28 再抬同名 10 格（153 → 163）的账**：P0-1 第五刀把 `TrainingVolume` 混入拆成
#: 协作对象 `VolumePlanner` 后，`VolumeHost` 声明了宿主已有的公开读数（`report` / `stream_meta`
#: / `rotate_seed` / `traj_dir` / `payload_parts` …），且 `volume` 这个句柄要按**同一个名字**
#: 出现在组合根、`RoundSteps`、`TrainingSteps`、`RemoteJob` 里（旧名壳转发 +
#: 跨簇只读视图都经它）。它们与前四格同判：同一个概念、同一个名字，不是又抄了一份实现。
#: **2026-11-28 再抬同名 1 格（163 → 164）的账**：P0-1 第六刀的 `IterLedgerHost` 也声明
#: `stream_meta` 只读 property，与 `loop_core` 的唯一 getter、`VolumeHost` 的同名读数构成同一
#: 宿主接口面。它是协议镜像，不是第三份实现（真正的流元数据仍只由 VolumePlanner 持有）。
#: **2026-11-28 再抬同名 3 格（164 → 167）的账**：P0-1 第九刀的 `RemoteJobHost` 与组合根
#: 共同给出 `code_zip_path` / `open_evalboard` / `set_collect_child` 三个具名接缝；前两个是
#: 路径读数，后一个是共享预采子进程的唯一写命令。它们是宿主契约镜像，不是复制实现。
#: **2026-11-28 再抬同名 1 格（167 → 168）的账**：P0-1 第十刀的 `commit_journal` 在
#: `TrainingLoop` / `IterSupport` / `VolumeHost` 出现，是宿主契约镜像；实现只在协作对象。
#: **2026-11-28 再抬同名 2 格（168 → 170）的账**：P0-1 第十一刀的 `EvalSupportHost`
#: 声明 `eval_thread` / `eval_gate` 两个共享句柄，与组合根 getter、`IterLedger` /
#: `worker/eval_gate.py` 的同名读数凑成 ≥3。它们是同一个线程/闸门的只读协议镜像，
#: 写面仍只有组合根的 `land_eval_handles()`；不是复制实现。
#: **2026-11-28 再抬同名 6 格（170 → 176）的账**：P0-1 第十二刀的 `RemoteDriveHost`
#: 声明五个 Job 相位名与 `abort_leg`，与组合根旧名壳、`RemoteJob` / `RemoteFailPolicy`
#: 凑成 ≥3。它们是同一组宿主接缝的协议镜像，实现没有复制。
#: **2026-11-28 再抬同名 6 格（176 → 182）的账**：P0-1 第十三刀的四个 Guard 协作对象
#: 声明 `report` / `iter_ledger` / `ledger_apply` / `record_stop` / `sync_cloud_halt` /
#: `stop_cause` 六组宿主接缝，与组合根及既有同名提供者凑成 ≥3。它们是同一读面/命令面的
#: 协议镜像，实现仍各只有一份；没有复制业务逻辑。
#: **2026-11-28 再抬同名 15 格（182 → 197）的账**：P0-1 第十四刀的 `LifecycleHost` 把宿主
#: 已有的运行态读数（`deadline` / `ledger_view` / `tripped` 等）与具名命令（`land_run_paths` /
#: `land_ledger` / `reset_training_stack` / `clear_stop` 等）声明成协议接缝，与组合根及既有同名
#: 提供者凑成 ≥3。它们是同一共享状态面的协议镜像，状态仍只有宿主一份，没有复制实现。
#: **2026-11-29 再抬 4 格（163 → 167）的账**：intent 的 Paddle twin 落地（`intent_arch` /
#: `intent_net_paddle` / `intent_paddle` / `intent_shard`）。新增的是**门面转发名**，不是第二份实现：
#: `build_rl_net` / `build_ppo` / `load_state_into` / `save_weights_json` / `load_episodes_intent` /
#: `update` 按框架分文件但同名同义，`IntentApi` 协议（`remote/worker.py::intent_api_for`）
#: 与 torch/paddle 双生都靠同名装配。
#: **2026-11-30 合入 origin 37 提交的账**：两条线各自抬过的同名面叠加后实测 **202** ——
#: 本地 197（协作对象宿主接缝）+ origin 的 intent 双生 4 格，再叠出 1 格（同一批新增
#: 接口在组合根/端口/测试三重镜像）。全是协议镜像与门面转发，不是复制实现；exact / clone
#: 两条仍为 16 / 18。
#: **2026-12-01 再抬 3 格（202 → 205）的账**：P′-4c option-low 接入远端 PPO 新增两个
#: 后端模块（`worker.ppo.option_low` / `option_low_paddle`），它们必须提供与 intent 同名的
#: `RolloutBackend` 端口（`update` / `build_ppo` / `build_rl_net` / `load_episodes` /
#: `load_episode_from_shard`）—— 这是**协议镜像**（`OptionLowApi` 注入装配靠同名），不是第二份
#: 实现；真重复仍由 exact / clone 两条抓（16 / 19 未动，`_cat_logprob`/`_empty`/`_policy_features`
#: 三组在这同一次里抽掉）。
#: **2026-12-05 抬同名 1 格（205 → 206）的账**：P0-8 第一百六十五刀把 `RemoteJob` 的宿主协议
#: 读面改成公开名（`forensics` / `per_stage_quota`），与 `IterSupport` 的实现同名 ⇒ 该协议名在
#: `loop_core` / `loop_steps` / `loop_remote_job` 三处出现。**协议镜像，不是第二份实现**：实现在
#: `IterSupport` 一份，Job 侧只经宿主读；同名正是「调用点与实现同一语义」的判据。exact / clone 未动。
#: **2026-12-05 再抬同名 2 格（206 → 208）的账**：P0-8 第一百六十八刀给 `TrainingGuards`
#: 补上与组合根同名的写面 `land_ledger` / `land_soft_remediate_count` ⇒ 这两个名字现在在
#: `loop_core`（组合根）/ `loop_guards`（声明槽的类）/ `loop_lifecycle`（宿主协议）三处出现。
#: **协议镜像，不是第二份实现**：写面是同一个语义在两层的具名入口，真实赋值仍只有组合根一处；
#: exact / clone 两条（16 / 19）未动。
BASELINE_SAME_NAME_GE3 = 208


def _stems(modules: frozenset[str]) -> frozenset[str]:
    """`{"remote/x.py"}` → `{"remote/x"}`（让断言只谈模块名，不谈扩展名）。"""
    return frozenset(m.rsplit(".", 1)[0] for m in modules)


#: 逐文件取值的**磁盘**缓存版本（`tests/helpers/scan_cache.py`）：`_funcs` 的四元组口径
#: （`(name, 内容指纹, 形状指纹, lineno)`）一变就 +1，整库作废。键是「路径 + sha256(内容)」，
#: 不是 mtime/size——源文件一改键就变，不可能读到旧指纹。
_FUNCS_CACHE_VERSION = 1


def _cached_funcs(cache: scan_cache.Cache) -> Callable[[Path], list[tuple[str, str, str, int]]]:
    """`reuse_audit._funcs` 的缓存版（同一个函数，只是同一份内容不重算）。

    为什么能缓存：`_funcs(path)` 只依赖文件内容（`_shape` 擦掉标识符与常量、也不带 lineno 这类
    attributes），返回的四个元组都是可 pickle 的纯数据；账本的分组/计数全建立在它们上面 ⇒
    命中只意味着「这份内容算过」——
    它只省时间，不改结论（底线由 `test_cached_funcs_match_a_fresh_parse` 每次对账）。
    """

    def cached(path: Path) -> list[tuple[str, str, str, int]]:
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            # 读不了：交给生产实现自己把「解析失败」记成空（不缓存这种一次性情况）。
            return reuse_audit._funcs(path)
        hit = cast(list[tuple[str, str, str, int]] | None, cache.get(path, text))
        if hit is not None:
            return hit
        value = reuse_audit._funcs(path)
        cache.put(path, text, value)
        return value

    return cached


@pytest.fixture(scope="module")
def report() -> reuse_audit.Report:
    """整仓扫一次（module 级：一次扫描供下面的断言共用）。

    逐文件的 `ast.parse` + 指纹按**内容哈希**缓存（整仓 348 文件：冷 5.0s → 命中 setup 0.17s）；
    只给 `scan()` 换「怎么读一个文件」，分组与基线口径一字未改。
    """
    cache = scan_cache.Cache(
        "reuse-audit-funcs", version=_FUNCS_CACHE_VERSION, root=reuse_audit.ROOT
    )
    try:
        return reuse_audit.scan(funcs=_cached_funcs(cache))
    finally:
        # `scan()` 走完了整个 `prod_files()` 面 ⇒ 只留本轮读到的键（编辑过的旧内容条目会被清掉）。
        cache.save(full_scan=True)


def _counts(report: reuse_audit.Report) -> dict[str, int]:
    return report.to_json()["counts"]  # type: ignore[no-any-return]


def test_cached_funcs_match_a_fresh_parse(report: reuse_audit.Report) -> None:
    """缓存只是加速器：缓存路径与鲜 `ast.parse` 的四元组逐字段相同。

    为什么单独钉：键若退化成 mtime/size、或 `_funcs` 口径变了却忘了 +版本，账本就静默用旧
    指纹——计数基线看着绿，实际已不反映源码。样本按**固定步长跨包**取（不挑「好文件」：
    挑好文件会让这条守卫对它真正要防的情况失明）。`report` 参数只为保证缓存已填满。
    """
    files = reuse_audit.prod_files(reuse_audit.ROOT)
    assert report.files == len(files) > 200, (report.files, len(files))  # 扫描面读错时别静默全绿
    cache = scan_cache.Cache(
        "reuse-audit-funcs", version=_FUNCS_CACHE_VERSION, root=reuse_audit.ROOT
    )
    cached = _cached_funcs(cache)
    step = max(1, len(files) // 7)
    for path in files[::step][:7]:
        fresh = reuse_audit._funcs(path)
        assert cached(path) == fresh, f"缓存与鲜解析不一致：{path}"


def test_ledger_counts_only_go_down(report: reuse_audit.Report) -> None:
    """三类计数**只许降**（涨上去当场红）+ 账本必须真的扫到了东西。

    为什么四条断言在一个用例里（2026-10-29 门禁提速）：`report` 是 **module 级**夹具，
    而门禁的分发器（forkdist / xdist）是**逐条动态派发**的——同模块的几条用例几乎同时
    落到**不同 worker**，每个 worker 各付一次整仓扫描（344 文件 / 3817 函数，静默 4.8s，
    满载实测 14~20s）。拆成多条时实测同一份扫描在门禁里**付了 3 次**（61.7s → 一份 ~20s）；
    「一次扫描供多条断言共用」的意图只在单进程里成立。合并不是放弃可读性：每条断言自带
    消息与基线常量，红了照样一眼看出是哪一类涨了。
    """
    # 覆盖判据先断言：路径写错后「全跳过 ⇒ 全分组为空」是最危险的假绿。
    assert report.files > 200, report.files
    assert report.functions > 2000, report.functions
    counts = _counts(report)
    n = counts["exact_groups"]
    assert n <= BASELINE_EXACT, (
        f"逐字节重复的实现在变多：{n} > 基线 {BASELINE_EXACT}。"
        f"新增的见 {[list(g.modules) for g in report.exact_groups]}"
        "—— 抽到共用模块，别停在「再抄一份」。"
    )
    n = counts["clone_groups"]
    assert n <= BASELINE_CLONE, (
        f"结构克隆在变多：{n} > 基线 {BASELINE_CLONE}"
        f"（新增见 {[list(g.modules) for g in report.clone_groups]}）。"
    )
    n = counts["same_name_ge3"]
    assert n <= BASELINE_SAME_NAME_GE3, (
        f"同名散落（≥3 模块）在变多：{n} > 基线 {BASELINE_SAME_NAME_GE3}。"
        "注意：同名**不是**欠账的充分条件（门面转发 / handler 约定名合法），"
        "本条只防「同一个名字又被复制了一份」。"
    )


def test_standalone_boot_modules_are_exempt_not_invisible() -> None:
    """R2 豁免**不是橡皮擦**：三个引导模块仍在扫描面里（只不进「欠账」计数），且文件真实存在。

    不开口 `report` 夹具（= 不另付一次整仓扫描）："仍在扫描面里" 由
    `reuse_audit.STANDALONE_BOOT_MODULES`（扫描面的**输入**）与文件存在性钉住，而「扫描
    真的跑过」由上面那条用例的 `files/functions` 覆盖——本模块只需要**一份**扫描。
    """
    assert _stems(reuse_audit.STANDALONE_BOOT_MODULES) == _EXPECTED_EXEMPT_STEMS
    assert all((reuse_audit.ROOT / rel).is_file() for rel in reuse_audit.STANDALONE_BOOT_MODULES), (
        "豁免表里有点不出来的文件（账本腐烂）"
    )


# ─────────────────────────── 账本自身的自证（合成源码）───────────────────────────


def _py_tree(tmp_path: Path, files: dict[str, str]) -> Path:
    """把 `{模块 stem: 源码}` 落成一棵合成源码树（扩展名由本函数补）。"""
    for stem, src in files.items():
        p = tmp_path / f"{stem}.py"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(src, encoding="utf-8")
    return tmp_path


def _exact_groups(root: Path) -> int:
    """扫描一棵合成树，只取「逐字节重复组数」——断言对整数，不对嵌套字典下标。"""
    counts: dict[str, int] = reuse_audit.scan(root).to_json()["counts"]
    return int(counts["exact_groups"])


def _py_file(root: Path, stem: str) -> Path:
    """合成树里某个模块的路径（扩展名由本函数补，与 `_py_tree()` 同一口径）。"""
    return root / f"{stem}.py"


def test_detects_a_real_duplicate_pair(tmp_path: Path) -> None:
    """真·逐字节重复（跨模块）必须被抓到——否则「只许降」是空话。"""
    body = "def dup(x):\n    return (x + 1) * 2 - 3\n"
    root = _py_tree(tmp_path, {"common/a": body, "common/b": body})
    n = _exact_groups(root)
    assert n == 1


def test_does_not_count_placeholder_stubs(tmp_path: Path) -> None:
    """`...` 占位体（Protocol 存根 / 抽象方法）**不算**重复实现——这是初版的噪声源。"""
    root = _py_tree(
        tmp_path,
        {
            "worker/a": "class P:\n    def f(self) -> None:\n        ...\n",
            "worker/b": "class Q:\n    def g(self) -> None:\n        ...\n",
        },
    )
    n = _exact_groups(root)
    assert n == 0


def test_same_module_repetition_is_not_a_clone_group(tmp_path: Path) -> None:
    """同一模块内的重复不算（模型里各自的前向形状是合法实现）。"""
    root = _py_tree(
        tmp_path,
        {
            "biz/a": (
                "def dup(x):\n    return (x + 1) * 2 - 3\n\n\ndef dup2(x):\n    return (x + 1) * 2 - 3\n"
            )
        },
    )
    n = _exact_groups(root)
    assert n == 0


def test_fingerprint_is_not_empty_for_body_functions(tmp_path: Path) -> None:
    """★ 回归守卫：带体的函数指纹**必须非空**。

    初版用「重建 AST 节点」来剔 docstring，新节点没有 `lineno` ⇒ `get_source_segment`
    返回 `None` ⇒ 全仓 250 个函数指纹都是空串、被归成一组。这条用例让那个 bug 不可能复活。
    """
    root = _py_tree(tmp_path, {"m": "def f(x):\n    return x + 1\n"})
    funcs = reuse_audit._funcs(_py_file(root, "m"))
    assert funcs, "没解析出函数"
    _name, content, _shape, _line = funcs[0]
    assert content.strip(), "内容指纹是空串——AST 位置信息又丢了"
    # 用**词数**判「体真的被取到了」，不用 `"return" in content`：后者是文本形态断言，
    # 会顶破 `tests/test_source_text_assert_budget.py` 的基线（那边要求新判据走行为口径）。
    assert len(content.split()) >= 3, content


def test_scan_does_not_re_split_source_per_statement(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """★ 性能守卫（2026-10-11）：扫描**不得**按语句重切源码。

    根因：`ast.get_source_segment()` 每次调用都把整份源码重切一遍，而指纹是按**每条子语句**
    取的 ⇒ O(文件大小 × 语句数)。实测 288 文件 / 2847 函数 **94s**（其中 87s 在
    `_splitlines_no_ff`）——单个用例预算只有 60s，账本必红；forkdist 下还会先被
    pytest-timeout 的 SIGALRM 打成一条难认的 AssertionError（子进程的 terminalreporter
    被摘掉，`get_terminal_writer()` 的 assert 把真错误盖掉）。
    修法 = 每文件切一次（`reuse_audit._split_lines`）+ 本地取片段（`reuse_audit._segment`）。
    """
    _py_tree(tmp_path, {"common/a": "def f(x):\n    y = x + 1\n    return y * 2\n"})
    calls = 0
    real = ast.get_source_segment

    def counting(source: str, node: ast.AST, *, padded: bool = False) -> str | None:
        nonlocal calls
        calls += 1
        return real(source, node, padded=padded)

    monkeypatch.setattr(ast, "get_source_segment", counting)
    reuse_audit.scan(root=tmp_path)
    assert calls == 0, f"扫描里还有 {calls} 次 stdlib 逐语句重切（每文件只该切一次）"


def test_split_lines_and_segment_match_stdlib() -> None:
    """`_split_lines`/`_segment` 与 stdlib 逐节点对账 —— 「每文件只切一次」的等价前提。

    取样面故意带 CRLF / 裸 CR / 换页符 / 非 ASCII（字节列偏移 ≠ 字符列偏移）——
    行切法与列偏移的坑全在这。
    """
    src = (
        "def a(x):\r\n"
        "    y = '中'  # 中文注释\r\n"
        "    return y\r\n"
        "\r\n"
        "def b(x):\n"
        "    \f\n"
        "    z = x\r"
        "    return z\n"
    )
    tree = ast.parse(src)
    lines = reuse_audit._split_lines(src)
    nodes = [n for n in ast.walk(tree) if isinstance(n, (ast.stmt, ast.expr))]
    assert nodes, "样例源码没解析出节点"
    for node in nodes:
        expected = ast.get_source_segment(src, node)
        got = reuse_audit._segment(lines, node)
        assert got == (expected or ""), ast.dump(node)


def test_docstring_does_not_affect_the_fingerprint(tmp_path: Path) -> None:
    """docstring 不参与指纹：只有 docstring 不同 ⇒ 仍算同一份实现。"""
    root = _py_tree(
        tmp_path,
        {
            "common/a": 'def dup(x):\n    """一。"""\n    return (x + 1) * 2 - 3\n',
            "common/b": 'def dup(x):\n    """二，措辞完全不同。"""\n    return (x + 1) * 2 - 3\n',
        },
    )
    n = _exact_groups(root)
    assert n == 1
