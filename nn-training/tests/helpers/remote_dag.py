"""remote_dag —— `remote/` + `hub/` + `worker/` **内部依赖的单一账本**（2026-09-23 S4 第八刀后补）。

> 2026-09-30（刀 1，hub 出包）：账本从「只管 `remote/`」扩到**两个包**。理由不是「顺便」：
> hub 本来就在这张图里（当时是 `remote/hub/`），拆包之后若把它挪到一份新账本，同一张依赖图
> 就有了两个各自会漂移的「谁在谁上面」名单 —— 而那正是本模块存在的理由。
>
> 2026-09-30（刀 3，`worker/` 出包）：同一理由再扩一次（**三个包**）。`serve_pool` /
> `iter_rollout` 从 `remote/` 搬到 `worker/`，它们与 `remote.*` 之间**有边**
> （`remote.worker` → `worker.iter_rollout`、`remote.offline_eval` → `worker.serve_pool`），
> 所以必须与 `remote.*` 同处**一套层号**里 —— 拆成两份账本就看不到那些边，
> 「谁在谁上面」立刻变成两份各自会漂的真相。**层号仍是全局秩**：`WORKER_DIR` 只是目录。

## 为什么要有它

S4 把 `worker.py` 拆成 `wire` / `http` / `job_fs` / `bc_job` / `download` / `job_lifecycle` 之后，
「新模块不得反向 import `remote.worker`」这句话在**六个**拆分守卫里各写了一遍（其中三个还各带一份
`ALLOWED_IMPORTS` / `PROJECT_ROOTS` 白名单）。同一件事写六遍的坏处不是啰嗦，而是**漂移**：
`tests/test_layering.py` 记过一次同类事故——首版判据只给 `remote` 展开子模块、没给 `rl`（今
`trainer`）展开，于是两条断言在反向探针下**静默不动**（测试全绿而守卫是瞎的）。

本模块把这件事收成**一张账本**：

```
LAYERS           : 模块 → 层号（数字越小越底层）
DEFERRED_CYCLES  : 唯一允许「环」的地方（仅限延迟 import，且必须写明理由）
```

**性质（由 `tests/test_remote_dag.py` 与六个拆分守卫一起钉住）**：

1. 账本**恰好**覆盖 `remote/` 下全部生产模块（增一个不给层号 ⇒ 红；删一个还留着 ⇒ 红）；
2. 每一条**顶层** import 边都严格向下（`LAYERS[src] > LAYERS[dst]`）⇒ 顶层图是无环 DAG
   （顶层环 = 启动即 ImportError，这条没有豁免）；
3. 每一条**函数内（延迟）**import 边同样严格向下，**除非**它落在 `DEFERRED_CYCLES` 声明的环里；
4. 全图（顶层 ∪ 延迟）的环**恰好**等于 `DEFERRED_CYCLES`——多一个环红，少一个也红。

## 延迟 import 为什么也要算边

本仓的既有结论（`tests/test_layering.py` 头部）：「函数内 import 同样是一条依赖边，只是它把失败
推迟到调用时——本仓就有过『延迟 import 掩盖了循环』的先例」。所以延迟边不豁免**分层**，
只豁免**环**（且必须声明）——而 `DEFERRED_CYCLES` 今天是**空的**：全仓 `remote/` 内部**零环**
（原来那一个 `run_loop ⇄ worker` 已由「引擎下沉 `plan_run` + 调用方注入 `run_job_fn`」拆掉）。

## 判据自身的坑（抄 `test_layering` 的教训）

`from <pkg> import <mod>` 这种写法只给出裸包名，必须展开成 `<pkg>.<mod>` 才看得见那条边；
相对 import（`from . import x`）同理，必须按「本模块所在包」解析。`_collect()` 两种都处理，
并且把**解析不出来的 `remote.*` 目标**原样返回（`unresolved`）——守卫会断言它是空的，
这样「解析失败 = 静默看不见一条边」这条盲路被堵死。
"""

from __future__ import annotations

import ast
from collections.abc import Iterator
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
REMOTE_DIR = ROOT / "remote"
#: hub 包目录（刀 1 出包）。
HUB_DIR = ROOT / "hub"
#: 节点侧执行体包目录（刀 3 出包；层号在 `remote/` **下面**）。
WORKER_DIR = ROOT / "worker"
#: 账本覆盖的**顶层包名**（键前缀即包名：`remote.wire` / `hub.boot` / `worker.serve_pool`）。
LEDGER_PACKAGES = ("remote", "hub", "worker")


def ledger_package(target: str) -> str | None:
    """点分名所属的**账本顶层包**（不在账本里 → None）。"""
    head = (target or "").split(".")[0]
    return head if head in LEDGER_PACKAGES else None


def package_roots() -> dict[str, Path]:
    """包名 → 目录。**函数形式且现读全局**：合成源码的自证用例 monkeypatch 目录后必须生效。"""
    return {"remote": REMOTE_DIR, "hub": HUB_DIR, "worker": WORKER_DIR}


#: `remote/` 内部的**分层账本**：数字越小越底层，每条边必须从大数指向小数。
#:
#: 这份数字不是拍脑袋排的，是**拓扑秩**（从叶子往上的最长路径长度）——所以它读起来就是架构：
#:
#: * **L0 原语/叶子**：产物存储、bulk 调度器、bundle、prefetch、结果上传器、
#:   `worker.serve_pool`（节点长驻池：只靠 `common.*`）、三个自包含引导模块、`hub.admin`、
#:   `colab_bc`、`hub.store_*` 里除 `store_offline` 外的五个状态混入（账本 / 计量 / 调度 / 租约 /
#:   结果：只靠 `common.protocol`）；
#: * **L1 单层传输/落盘**：`wire`（传输账）· `job_fs`（作业工作区）· `hub_client` ·
#:   `offline_deliver` · `offline_eval` · `deliver_zip` · `worker.iter_rollout`（靠 L0 的
#:   `worker.serve_pool`）·
#:   `hub.store_offline`（离线段产物：要靠 L0 的 `artifacts` + `common.fs`，比同族高一层）·
#:   `hub.task_pack`（任务包判据叶子：`offline` 与 `queue_offline` 的共同依赖）；
#: * **L2 传输核心**：`http`（所有业务簇的公共底座）· `push_client` · `plan_handoff`（半离线交接面：
#:   计划校验 / 取包播种 / `RunContext` / 评估装配 —— 第十三刀从 `plan_run` 下沉，`plan_run` 站在
#:   它上面）· `hub.store`（`JobStore` 组合类：六个混入的组装，因 `store_offline` 在 L1 ⇒ 它只能是 L2）；
#: * **L3 业务簇**：`bc_job` · `download`（取字节 + **物料落地三兄弟** `_ensure_payload` /
#:   `_ensure_code` / `ensure_ts_code`，因此也依赖 L1 的 `job_fs`）· `job_lifecycle` · `push_dispatch`
#:   · `plan_run`（半离线**驱动引擎**：迭代 / 检查点 / 收尾；站 L2 的 `plan_handoff` 上 ⇒ L3）；
#: * **L3 业务簇**：… · `hub.offline`（离线段面：`store` + `task_pack` ⇒ L3）；
#: * **L4 状态类/组合层**：`hub.queue`（`HubQueue` 组合类：八个 L3 混入的组装）· `hub.result`
#:   （回传路由：要让推与拉共用同一个校验函数，因此要 `push_dispatch` L3）· `train_core`
#:   （训练核：模型/opt/kickstart/demo/PPO/产物 —— 它靠 L3 的业务簇组装出一个轮次，因此
#:   **必须在宿主下面**）· `job_round`（每 job 一轮：旁路线程组 + 注入的 `run_job_fn` +
#:   交回传 —— 与 `train_core` 同层同理由）；
#: * **L5 HTTP 面**：`hub.http_face`（`HubHandler` = 五组路由混入的组装 + 通用助手 + 来源判定；
#:   最深依赖 `hub.result`(L4) ⇒ 只能是 L5）；**与 `worker` 同层**（作业壳：网络/校验/上报）；
#: * **L6 宿主编排/引导链**：`run_loop` · `notebook_runtime` · `worker_server` ·
#:   `hub.boot`（`as_hub` / `make_server` / `main`：argparse + 锁 + 端口守卫 + 发现线程）；
#: * **L7 入口门面 / 独立引导**：`hub_server`（hub-server 进程入口 + re-export 门面，第十七刀起
#:   它自己不再有实现）· `offline_boot` · `push_bootstrap`；
#: * **L8 站在门面之上的探针**：`smoke_loopback` · `tunnel_ab_probe`（都 import `hub_server`
#:   起真服务）· `notebook_boot`（最外层，只经延迟 import 碰其它模块）。
LAYERS: dict[str, int] = {
    # ⚠ 2026-09-30（刀 2）：`_instance_lock` / `_port_guard` / `net_http` 三个 L0 原语已从
    # `remote/` 搬进 `common/` ⇒ **从本账本删掉**（本账本只对账 `remote/` + `hub/`；
    # 留着它们的 `common.*` 键就是「账本腐烂」——`test_ledger_covers_exactly_every_remote_module`
    # 会当场报 stale）。它们是 stdlib-only 叶子（L0），搬走不改变任何残留边的方向。
    "remote.artifacts": 0,
    # 跨轮 serve pool 的纯归属层（无 worker/remote 业务 import；L0）。
    "remote.cloud_pool": 0,
    # 打包时的**整份提供者**（2026-10-22，`plan/offline-full-weights-backup` §7-Q5）：把
    # `standard_weights_copy` / `standard_opt_copy`（两个 L1 落地器）包成打包侧那个
    # `full_for(root, it)` 契约 ⇒ **L2**。读者只有 L6 的 `plan_run` 与 standalone 的
    # `offline_boot`（经 importlib 延迟装载，不算边）—— L0 的两个打包模块仍只认注入的形参。
    "remote.land_provider": 2,
    "remote.bulk_sched": 0,
    # 补传**实时体的投影**（2026-10-22，`plan/offline-deliver-stall` §9.6）：评估行白名单 /
    # `perGame` 摘键 / 锚点判据（`read_eval_iters`）三块纯函数。依赖面 = stdlib + `Path`
    # ⇒ **L0**；`offline_deliver`(L2) 站在它上面，秩不变。（与 `deliver_ledger` 同一条纪律：
    # 同一个 LOC 预算把腿本体顶到 1000 行，就把纯数据/判据下沉。）
    "remote.deliver_wire": 0,
    # `OfflineDeliverer` 的构造旋钮与缺省（2026-11-22，同一个 LOC 预算）：依赖面 = stdlib +
    # `common.logutil`（缺省 logger）⇒ **L1**；`offline_deliver`(L2) 站在它上面，秩不变。
    "remote.deliver_spec": 1,
    # `run_job` 的 17 个入参（2026-11-22，P0-3 第四十四刀）：`job_round` 顶层零 torch 且不许
    # import `remote.worker`（成环）—— 它要构造请求就只能依赖这个轻模块。依赖面 = stdlib +
    # `common.log_bundle` ⇒ **L1**；`worker`(L5) / `job_round` / `plan_run` / `run_loop` /
    # `worker_server` 都站在它上面，各自秩不变。
    "remote.job_spec": 1,
    # 补传**档位机**（2026-10-23，`plan/offline-deliver-full-and-gaps` §3.0）：三档判定 /
    # `need_bps` / `eta` 三块纯函数。依赖面 = stdlib + `collections.abc`
    # ⇒ **L0**；读者只有 `offline_deliver`(L2)，秩不变。
    "remote.deliver_mode": 0,
    # 补传「发什么」的装配（2026-10-23，LOC 下沉）：整份展开（落地器**注入**，不 import）+
    # 统计批组装。依赖 `delta_files`(L0) / `artifacts`(L0) / `weights_delta`+`opt_delta`(L0，只取魔数)
    # ⇒ **L1**；读者只有 `offline_deliver`(L2)。
    "remote.deliver_parts": 1,
    # push 腿的**本地 outbox**（2026-10-23，`plan/push-mode-notebooks` §6.4a）：body 只落盘、rev、
    # 带 rev 的 ack、统计。装配器（`deliver_parts`）**注入**而不 import（同类注入：`land_provider`）
    # ⇒ 依赖面只剩 `delta_files`(L0) + `common.*` ⇒ 拓扑秩 **L1**；`deliver_proc`(L3) 站在它上面，秩不变。
    "remote.deliver_outbox": 1,
    # ★ 2026-10-23（plan/push-mode-notebooks W4）：离线 push 的四个新模块。
    # `push_tunnel` 只碰 stdlib（subprocess/re/Path）⇒ **L0**；`offline_push_face` 站在
    # `deliver_outbox`(L1) 上（收包/ack/读面）⇒ **L2**；supervisor `offline_push` 只 import
    # 面(L2) + 注册(L0) + 隧道(L0) ⇒ **L3**；训练子进程入口 `offline_push_task` 站在
    # `offline_boot`(L8) 上 ⇒ **L9**（与「入口模块只做接线」的先例一致）。
    "remote.push_tunnel": 0,
    # 反向会合通道（2026-11-18）：只用 stdlib + `common.net_http`，不 import 任何 remote/hub
    # 模块 ⇒ 叶子。读者是 `remote.rollout_node`（supervisor）。
    "remote.rollout_relay": 0,
    "remote.offline_push_face": 2,
    "remote.offline_push": 3,
    "remote.offline_push_task": 9,
    # 控制面连接池（2026-10-10，plan/aistudio-transfer-hardening B2）：**零仓内依赖**（只用
    # stdlib `http.client` / `ssl` / `urllib.parse`）⇒ **L0**。读者只有 `remote.http`(L2)。
    "remote.control_pool": 0,
    "remote.worker_proc": 0,
    "remote.bundle": 0,
    "remote.colab_bc": 0,
    "hub.admin": 0,
    # 鉴权原语（S4 第十五刀）：`is_loopback` + `_AuthGuard`（D9 闭锁）从 `hub_server` 下沉到这里。
    # 只靠标准库 ⇒ L0；`hub.store`（组合类）与 `hub.queue_auth`（鉴权域混入）都站在它上面。
    "hub.auth": 0,
    # B7-P3：`HubQueue` 的两张状态表（课程表 / worker 板）——零仓内 import 的纯状态叶子。
    "hub.course_table": 0,
    "hub.worker_board": 0,
    # B7-P4：离线派发 / 观测旁表（锁由组合根建好后注入）——同样零仓内 import。
    "hub.dispatch_state": 0,
    # worker 静默哨兵（2026-10-31，`plan` 外的热修；见 `hub/worker_pulse.py` 头部）：只靠
    # stdlib（time/threading）⇒ **L0**。读者是 `hub.http_face`(L5) 的类属性与 `hub.boot`(L6)
    # 的后台线程——两条边都严格向上，秩不变。
    "hub.worker_pulse": 0,
    "hub.blob": 0,
    # 启动刷新未回传 job 的代码（2026-12-02）：只靠 stdlib + `common.protocol`（FAIL_NAME）
    # ⇒ L0；读者是 `hub.boot`(L6)。
    "hub.job_code_refresh": 0,
    # 反向会合面的**引擎**（2026-11-18）：纯 stdlib、零 hub/remote import ⇒ 叶子。HTTP 形状在
    # `hub.http_face._relay_route`（它 import 本模块，方向向下）。
    "hub.relay": 0,
    "hub.schedule": 0,
    # 状态类拆分（S4 第十四刀）：`JobStore` 的六个域混入。五个只靠协议层；`store_offline`
    # 另需 `remote.artifacts`（L0）⇒ 高一档住 L1。它们彼此**零 import**（跨域调用经 `self`）。
    "hub.store_ledger": 0,
    "hub.store_scheduling": 0,
    "hub.store_leases": 0,
    "hub.store_results": 0,
    "hub.store_wire": 0,
    "remote.prefetch": 0,
    # 下行腿的**进程模式**（2026-10-20，`plan/ppo-worker-transfer-isolation` 的下行半场）：
    #   * `payload_proc` = 父侧代理 `PayloadProcess` + 工厂 `make_prefetcher`（依赖面 =
    #     `prefetch`(L0) + `common.platform_utils` + stdlib ⇒ **L1**）；
    #   * `payload_worker` = 子进程入口（`python -m remote.payload_worker`）：要 `job_round`(L4)
    #     的 `_prefetch_fill`（唯一实现）与 `prefetch`(L0) 的 `PrefetchStore` ⇒ **L5**。
    # 两者与 `upload_proc`(L1) / `upload_worker`(L4) 同形：父側只拿 L0 常量，子侧只 import
    # 出唯一实现，两边**互不 import**（否则父側会被子侧的实现拖进一张更深的秩）。
    # ⚠ `payload_worker` **不是** standalone 引导文件（不进 `STANDALONE_BOOT_MODULES`）。
    "remote.payload_proc": 1,
    "remote.payload_worker": 5,
    # 子进程三件套（拉起 / 收线 / 行泵 + `repo_root`）的**唯一实现**（2026-10-20）：回传腿与
    # 下行腿两个代理共用。只 import stdlib + `common.platform_utils` ⇒ **L0**。
    # 它存在的理由就是复用账本：第三个副本（`_repo_root` / `_spawn` / `_stop_child`）会立刻
    # 变成三份各自会漂的真相。
    "remote.child_proc": 0,
    # hub 的第三方边界端口（2026-11-27，P0-8 单包样板）：只碰 stdlib + `common.net_http`
    # ⇒ **L0**。`hub.task_pack` 通过 `seams.NET` 出站，不再直连 `common.net_http`。
    "hub.seams": 0,
    # remote 的出站线路端口住 `common/ports.py`（不是 remote 模块，2026-11-28）：
    # `hub_http` 自己是 L0，端口若在 remote 内会撞「边必须严格向下」；住 common 两侧都成立。
    # 任务包新鲜度门 / 缺包自愈门 / 清单读数的**判据**：依赖 `hub.seams`(L0) +
    # `common.protocol` ⇒ **L1**。放在这里（而不是挂在 `hub/http_face`）是因为它有两个低层
    # 读者：`hub.offline`（取包端点）与 `hub.queue_offline`（离线清单）。
    "hub.task_pack": 1,
    # ★ 2026-10-24（plan/push-mode-notebooks §6.6/§6.7，W5）：离线 push 的 hub 侧四件。
    # `offline_ingest` 站在 `hub.task_pack`(L1) 上（共享入账 + 盖章/下一段）⇒ **L2**；
    # `offline_push_assign` 与 `offline_push_client` 只碰 stdlib/common ⇒ **L0**；
    # 派发器 `offline_push` 站在 `remote.push_dispatch`(L2) 与 `hub.offline_push_workers`(L3)
    # 上 ⇒ **L4**（`hub.offline` 仍是 L3：两条腿互不 import）。
    # `hub.offline`(L3) 反向 import `offline_ingest` 不改变它的秩（2 < 3）。
    "hub.offline_ingest": 2,
    "hub.offline_push_assign": 0,
    "hub.offline_push": 4,
    "remote.offline_push_client": 0,
    # ★ 2026-10-24（接管四条口径 + LOC 预算拆分）：从 `hub.offline_push` 拆出的两块。
    # `offline_pack_fresh` = 纯函数（活清单行 + assignment → 能不能接管），只碰 builtins
    # ⇒ **L0**；`offline_push_workers` = 登记表子类，站在 `remote.push_dispatch`(L2) 上
    # ⇒ 拓扑秩 **L3**（与派发器同秩；派发器 import 它，方向是 3 > 3 —— 同秩不算边）。
    "hub.offline_pack_fresh": 0,
    "hub.offline_push_workers": 3,
    # ★ 2026-10-25（LOC 预算拆出）：外层任务包组装（`build_task_zip` / `write_resume`）——
    # 只做文件 IO + 常量拼装，依赖 `hub.task_pack`(L1) 与 `common.protocol`(L0) ⇒ 拓扑秩 **L2**。
    "hub.offline_push_pack": 2,
    "remote.result_upload": 0,
    # 回传腿的**进程模式**（2026-10-20，`plan/ppo-worker-transfer-isolation`）：父侧代理
    # `UploaderProcess` + 工厂 `make_uploader`。依赖面 = `result_upload`(L0，共同接口/常量)
    # + `common.platform_utils`(L0) + stdlib ⇒ 拓扑秩 **L1**（`remote.worker`(L5) 站在它上面）。
    # ⚠ 它**不** import 子进程入口（那会把 `job_lifecycle` 拉进来并凭空加一层）：落定行前缀
    # `OUTCOME_PREFIX` 住在 `result_upload`(L0) —— 两边同时从那里 import。
    "remote.upload_proc": 1,
    # 云机错误上报腿（2026-10-16，plan/component-error-registry §4.3-S3b）：只 import
    # `common.*`（`net_http` / `protocol`）+ stdlib ⇒ **L0**；读者是 `job_round`(L4) 与
    # `run_loop`(L6) 两个宿主（顶层边，严格向上够不着它 ⇒ 无需改层）。
    "remote.error_report": 0,
    # 训练机对采样节点的**远控升级 / 重启护栏**（2026-11-19，B8 从 `common/distribution.py`
    # 整簇搬来）：`POST /v1/restart` + 去重/冷却/脏树判据。依赖面 = stdlib + `common.*`
    # （wire client 的 `node_request`/`node_ping`，**不在本账本内、不计边**）
    # ⇒ 拓扑秩 **L0**；读者是 `trainer.*` 与 `tools/dist_upgrade_cli.py`（都不入账本），
    # 所以把出口留在 `common.distribution`、只搬控制动作，不会制造反向边。
    # ⚠ 它**不**自备 HTTP 出口：`_request` 已改名为 `common.distribution.node_request`，
    # `tests/test_distribution_io_budget.py` 的零额度断言盯着这条（搬一次不许长一份 IO）。
    "remote.node_upgrade": 0,
    # worker 生命周期上发腿（2026-10-31，`remote/lifecycle.py`）：站在 `remote.error_report`(L0)
    # 上面（用它发、并且要用 `error_payload`/`post_error` 的同步档）⇒ **L1**。读者只有
    # `remote.worker`(L5) 一处（`Lifecycle` 四调用点），严格向上。
    "remote.lifecycle": 1,
    # 2026-09-30（刀 3）：`serve_pool` / `iter_rollout` 出包到 `worker/` ⇒ 键前缀随之改。
    # ⚠ 它们**不是**「搬走就不必入账」：与 `remote.*` 之间**有边**（`remote.worker` →
    # `worker.iter_rollout`、`remote.offline_eval` → `worker.serve_pool`），所以仍在**同一套**
    # 全局层号里（层号 = 拓扑秩，跨包一致）。谁把它们当成「另一个包的账本」挪走，
    # 那些边就会静默消失 —— `test_layer_numbers_are_dense_and_meaningful` 会当场报空洞。
    "worker.serve_pool": 0,
    # 轮级/批级状态（`RoundContext` / `IterRun`，2026-11-19 从 `iter_rollout` 搬出以守
    # 单文件 LOC 预算）：只 import `common.*` ⇒ **L0**；`iter_rollout`(L1) 站在它上面。
    "worker.iter_run": 0,
    "remote.tailscale_boot": 0,
    # 采样节点 quick tunnel 的日志/健康工具（2026-11-08，LOC 预算拆分）：依赖
    # `remote.tailscale_boot`(L0) 与 `remote.push_tunnel`(L0) ⇒ 拓扑秩 **L1**。
    # 读者只有 `rollout_node`。
    "remote.rollout_tunnel": 1,
    # 采样节点要用的二进制工具链（2026-11-18，G5 建接缝）：bun / cloudflared 的查找、下载、
    # 持久缓存只碰 `cfg` / `log` / 文件系统；依赖 `remote.tailscale_boot`(L0) 与账本外的
    # `common.*` ⇒ 拓扑秩 **L1**。读者是 `rollout_node`(L2)。
    "remote.node_toolchain": 1,
    # 采样节点运行时（2026-10-10，plan/rollout-node-auto-register v2）：cell 拆薄后逻辑住
    # 这里。依赖 `remote.tailscale_boot`(L0，经 clone 导入，**不是** standalone 引导文件)、
    # `remote.push_register`(L0)、`push_tunnel`(L0) 与 `rollout_tunnel`(L1)
    # ⇒ 拓扑秩 **L2**；`common.*` 不在账本内，不计边。
    "remote.rollout_node": 2,
    # 节点自动注册的**唯一实现**（2026-10-23，plan/push-mode-notebooks §4.3）：从
    # `rollout_node` 下沉出的纯函数 + HTTP + `Registry`，只靠 stdlib ⇒ **L0**；采样 / GPU / 离线
    # 三条腿都站在它上面（`rollout_node` 的 L1 秩不变，因为 push_register 更低）。
    "remote.push_register": 0,
    # 离线引导的交付面（S5 第十四刀）：从 `offline_boot` 搬出的 standalone 兄弟文件；
    # stdlib-only ⇒ 无仓内依赖 ⇒ **L0**（`offline_boot`(L7) 经 `importlib` 惰性装载——
    # AST 看不见该边，这是有意的：引导文件集按 raw 拉取，不参与包内环账本）。
    "remote.offline_deliverable": 0,
    "remote.deliver_zip": 1,
    # HTTP 面（S5 第五刀）：从 `hub_client` 整块搬出的传输薄壳 `_request` + 回传消费
    # （`probe_job_result` / `poll_job` / `wait_job`）+ 停机达令 + `HubClientError`。
    # 依赖面 = `common.protocol` + `net_http`(L0，延迟) ⇒ **L1**；`hub_client` 转而站在它
    # 上面（顶层边）⇒ 从 L1 升到 **L2**。
    "remote.hub_http": 0,
    # 发布端 payload 封装（2026-10-14，plan/wire-diet.plan.md §3）：从 `hub_client` 整块搬出的
    # `pack_payload_zip` + 两条自检 + 重打上限。只 import `common.*`/stdlib/`common.payload`
    # 的类型 ⇒ **L0**；`hub_client` 站在它上面仍是 L1（若把它搞成 import `remote.payload_slim`，
    # 它的秩会升到 1 ⇒ hub_client 被迫升到 2 ⇒ code_snapshot 那串全要连坐重排）。
    "remote.payload_pack": 0,
    "remote.publish_spec": 0,
    # wire-diet 的字节瘦身实现（同一 plan）：**只** import `common.*` + `numpy` +
    # `biz.reward_library` ⇒ **L0**。⚠ 它曾 import `worker.ppo.np_core` 拿文件名常量 —— 那会把
    # 它的秩抬到 2（np_core 是 L1），于是 hub_client(L1) 站在它上面就违规；常量因此下沉到
    # `common/shard.py`（两边都够得着的唯一定义处）。
    "remote.payload_slim": 0,
    # P2 replay 语料 pre-pass（2026-11-15）：只 import `common.errors` / `common.proc`（叶子）
    # + stdlib ⇒ **L0**。读者是 `download`(L3) 与 `hub_client`(L1)（只取 attach 辅助），边向下。
    "remote.replay_corpus": 0,
    # R0/M0：本机权威副本的**身份映射**（2026-10-14，plan/wire-diet.plan.md §3 R0）。只 import
    # stdlib（json/hashlib/os/time/pathlib）——刻意不碰 `common.*`/`worker.*` 以外的东西，
    # 也不 import `remote.*` ⇒ **L0**（写它的 `download`(L3)/`train_core`(L4) 都在它上面）。
    "remote.course_cache": 0,
    # R3/M4：opt 回传的 **delta 容器**（2026-10-14，`plan/wire-diet.plan.md` §3 R3 / §12）。顶层只
    # import stdlib + `common.errors`（叶子）⇒ **L0**；torch 惰性（**不住 `common/`** —— 那两条层
    # 守卫连函数内 `import torch` 也算「碰上层」，理由见模块头）。
    "remote.opt_delta": 0,
    "remote.weights_delta": 0,
    # ★ 2026-10-27：torch.save 的 zip 容器读写已搬去 `common/torch_pickle.py`（不在本账本包里）——
    # 两侧读者（`remote.opt_standard` L1 与 `worker.ppo.checkpoint_paddle` L2）都要向下取，
    # 而 `worker → remote` 是 `tests/test_layering.py` 的硬禁；`common/` 是唯一合法交叉点。
    # 两份**读侧落地器**（`weights_standard` / `opt_standard`）的共用零件（2026-10-15）：
    # 魔数判形 / 兄弟名 / traj 认根 / 候选扫描——抽出来之前两处各留一份逐字节相同的实现，
    # 复用账本当场多出 4 组。顶层只 import stdlib（连 `common.*` 都不碰）⇒ **L0**。
    "remote.delta_files": 0,
    # 读侧自动落地（2026-10-15，离线 delta 事故）：delta 容器 → 整份 nn-weights-json。
    # 只 import `common.errors` / `common.fs`（叶子）+ `remote.weights_delta`(L0) ⇒ **L1**；
    # 读者是 `remote.download`(L3，init 五源返回前落地) 与 `trainer.*`（推权重前落地）。
    "remote.weights_standard": 1,
    # opt 那一半的同款读侧落地（2026-10-15，同一场事故：`tmp/y5-term` it-237 的 opt.tar 头 4 字节
    # 就是 BOD1，消费者解包 `ReadError: invalid header`）。只 import `common.errors` / `common.fs`
    # （叶子）+ `remote.opt_delta`(L0) ⇒ **L1**；读者是 `remote.plan_run`(L6/`_run_iteration`)、
    # `remote.plan_handoff`(L5/起点播种) 与 `remote.train_core`(restore 段) —— 边一律严格向下。
    "remote.opt_standard": 1,
    # Paddle 运行环境适配（2026-10-27：`--threads` 在 Paddle 侧只能落成 OMP/MKL 环境变量，
    # 且必须早于 import paddle/numpy）。只 import `os` / `typing` / `common.protocol`（叶子）
    # ⇒ 拓扑秩 **L0**；读者只有 `remote.train_core`(L4)，边向下。
    # 为什么独立成模块：核的有效 LOC 已到 996（预算 1000），这段只服务「进程启动期」、
    # 不碰训练状态 ⇒ 独立所有者（与 opt/课程装配同一条拆法）。
    "remote.paddle_env": 0,
    # 轮形态（2026-10-23，`plan/anchor-full-rounds`）：判据（`deliver_wire` L0）+ 两个落地器（L1）
    # + `opt_delta`/`delta_files`(L0) ⇒ 拓扑秩 **L2**；torch 惰性。装配点 `plan_handoff`(L5) 与
    # 驱动侧 `plan_run`(L6) 都在它上面，边严格向下。`artifacts`(L0) **不** import 它 ——
    # 那里收的是注入进来的 `after_write`。
    "remote.round_forms": 2,
    "remote.hub_client": 1,
    # 发布腿（2026-11-23，LOC 预算那一刀）：从 `remote.hub_client` 整块搬出的
    # `_publish_facts` / `_publish_stage` / `_publish_commit` / `publish_job`。它要 hub_client 的
    # `cancel_stale_jobs` 与 `previous_job_id`（job 身份守卫要读上一轮）⇒ 拓扑秩 1 + 1 = **L2**；
    # 方向单向（hub_client **不** import 它，留门面就是环）⇒ 调用点直接 import 本模块。
    "remote.hub_publish": 2,
    # 2026-10-10（plan/cluster-code-snapshot）：集群代码快照——会话级 `code.zip` 锚点。
    # 它只 import `remote.hub_client`(L1) 的 `pack_code_zip` + `common.*` ⇒ 拓扑秩 1 + 1 = **L2**；
    # 消费侧（`hub.queue_observe` / `trainer.*`）都在它上面，边一律严格向下。
    "remote.code_snapshot": 2,
    # 2026-12-09（plan/dev-code-snapshot）：工作区 dev 快照打包/探针/推送。它延迟依赖
    # `remote.hub_client`(L1) 的 `pack_ts_code_zip` + `common.*` ⇒ 拓扑秩 1 + 1 = **L2**；
    # 消费侧（trainer 三条腿 / tools.dev_code_push）都在它上面，边严格向下。
    "remote.dev_code": 2,
    "hub.store_offline": 1,
    # 回传 delta 的 **hub 侧就地落地**（2026-10-15 用户口径：delta 只活在「回传进程 + hub 落地器」
    # 之间，hub 收到就地重建为整份，派发侧永远只发整份）。顶层只 import `remote.delta_files`(L0)
    # 与 stdlib；两个落地器（`remote.weights_standard` / `remote.opt_standard`，均 L1）是**函数体内
    # 惰性 import**（hub 的启动闭包不得拉 numpy/torch —— `test_hub_import_graph`；由控制台用 venv
    # python 起 hub-server，运行期本来就有）。层号按最深依赖算 = 1 + 1 ⇒ **L2**。
    "hub.deltas": 2,
    # `JobStore` 组合类（S4 第十五刀）：第十四刀把六个域混入拆到 `hub/store_*.py`，本刀把组合类
    # 本身也从 `hub_server` 搬出来 —— 不是对称好看，而是 `HubQueue` 的课程表域要**构造** store、
    # `_store_of` 要**注解**它，而 `hub/*` 不得 import `hub_server`（成环）。
    # 它依赖六个混入（最深 `store_offline` L1）⇒ 拓扑秩 **L2**。
    "hub.store": 2,
    # `HubQueue` 的七个域混入（S4 第十五刀）：全部站在 `hub.store`（L2）上 —— 不是「都往
    # 高层次凑」，而是每一簇都要**注解** `_stores` / `_solo` / `_store_of` 的形状，而
    # `from __future__ import annotations` 只推迟求值，mypy 仍要模块级能解析那个名字；
    # 又不能用 `TYPE_CHECKING` 包（`remote_dag._collect` 把 `if` 体当**顶层**边，会造成上向边）。
    # 于是八个都是 **L3**。
    "hub.queue_auth": 3,
    "hub.queue_claims": 3,
    "hub.queue_observe": 3,
    # 离线任务清单 + 租约域（合并 origin 时新拆的混入）：要 `hub.store`(L2) 与
    # `hub.task_pack`(L1) ⇒ 与其余七个同秩 **L3**。
    "hub.queue_offline": 3,
    "hub.queue_resume": 3,
    "hub.queue_scope": 3,
    "hub.queue_store_face": 3,
    # 离线段面：并入 origin 的新语义后它要 `hub.store`(L2，注解/构造 `JobStore`) 与
    # `hub.task_pack`(L1，过期门判据) ⇒ 从 L0 升到 **L3**（仍在 `hub.http_face` L5 之下）。
    "hub.offline": 3,
    # 刀 3：靠 L0 的 `worker.serve_pool`（同包）⇒ **L1**；它是 `remote.worker`(L5) 的
    # 直接依赖，也是本账本里唯一一条 `remote → worker` 的顶层边。
    "worker.iter_rollout": 1,
    "remote.job_fs": 1,
    # 备份抽屉的**拷贝策略**（2026-10-16，`plan/offline-backfeed-resilience` §3）：从
    # `offline_deliver` 整块搬出（单文件代码行 ≥ 1000 当场红）。依赖面 = `remote.artifacts`(L0，
    # `IT_PREFIX`/`METRICS_NAME`/`EVAL_LOG_NAME`) + `remote.offline_deliverable`(L0，锚点名单)
    # ⇒ 拓扑秩 **L1**。⚠ 代价是诚实的：`offline_deliver` 站在它上面 ⇒ 升到 L2（连带它的两个
    # 进程模式兄弟）。
    "remote.backup_drawer": 1,
    # 补传的**唯一记账**（2026-10-21，`plan/offline-deliver-stall` §4-W5）：从 `offline_deliver`
    # 搬出（同一个 LOC 预算又把它顶到 1000 行）。依赖面 = `common.protocol`（不在本账本）+
    # `remote.artifacts`(L0) ⇒ 拓扑秩 **L1**；`offline_deliver` 站在它上面，仍是 L2。
    "remote.deliver_ledger": 1,
    # 补传腿的**执行面只读快照**（2026-11-18，G5 接缝）：从 `offline_deliver` 搬出（同一个 LOC
    # 预算：读数加进去就 1008 行）。依赖面 = stdlib + `deliver_mode`(L0，只用于类型)
    # ⇒ 拓扑秩 **L1**；`offline_deliver` 站在它上面，仍是 L2。
    "remote.deliver_state": 1,
    # 补传**一拍编排**（2026-11-23，LOC 下沉）：`_sync` 的九段（起跑闸 → 选谁发 → 探活 →
    # 统计批 / 权重批 → 收尾记账）与 `_PassPlan`。依赖面 = stdlib + `deliver_mode`(L0，
    # 档位机与节奏常量) ⇒ **L1**；腿本体 `offline_deliver`(L2) 继承本混入，反向 import 不存在。
    "remote.deliver_sync": 1,
    # 补传腿本体（投递/探活/降级）：最深依赖是 `backup_drawer`/`deliver_ledger`(L1) ⇒ 拓扑秩 **L2**。
    "remote.offline_deliver": 2,
    # 补传腿的进程模式（2026-10-07，`plan/offline-deliver-isolation.plan.md` P1）：
    #   * `deliver_proc` = 父侧代理 `DelivererProcess` + 共同接口 + 工厂；
    #   * `deliver_worker` = 子进程入口（`python -m remote.deliver_worker`）。
    # 两个都只依赖 `offline_deliver`(L2) 与 stdlib ⇒ 拓扑秩 **L3**（2026-10-16 随抽屉下沉上移
    # 一层；L3 早已被 `download`/`job_lifecycle` 占用，故不产生层号空洞）。为什么另立模块而不是
    # 塞进 `offline_deliver`：`tests/test_python_loc_budget.py`（单文件代码行 < 1000）当场变红。
    # ⚠ `deliver_worker` **不是** standalone 引导文件：它住在 `code.zip` 里（由
    # `DelivererProcess` 用 `python -m` 拉起），不得进 `STANDALONE_BOOT_MODULES`。
    "remote.deliver_proc": 3,
    "remote.deliver_worker": 3,
    "remote.offline_eval": 2,
    "remote.wire": 1,
    "remote.http": 2,
    # 半离线交接面（第十三刀）：校验 / 取包播种 / `RunContext` / 评估装配；依赖最深
    # `offline_deliver`(L2) ⇒ L5（`plan_handoff` 自己还有更深的面：引擎与 hub 侧读面）。
    "remote.plan_handoff": 5,
    "remote.push_client": 1,
    "remote.bc_job": 4,
    "remote.download": 3,
    "remote.job_lifecycle": 3,
    # 半离线驱动引擎（第十三刀改判）：交接面下沉后它站 `plan_handoff`(L2) 上 ⇒ 2 → **L3**
    # （1 + max(deps)；仍在 `worker`(L5) / `run_loop`(L6) 之下）。
    "remote.plan_run": 6,
    "remote.push_dispatch": 2,
    # `QueuePeer`（S4 第十五刀）：七个混入的**共同声明面**（只声明跨域方法的真签名，不带实现）。
    # 它**不能**声明 `_store_of`（那要 import `hub.store` ⇒ 本模块 L3 ⇒ 七个混入 ≥L4 ⇒
    # `hub.queue` L5 ⇒ `hub_server` L6，与 `smoke_loopback`(L6) 同层而后者 import 前者）——
    # 那条名字由调用它的三簇自己声明。所以本模块只靠 `common.protocol` +
    # `store_leases`（`ClaimOutcome`）⇒ **L1**。
    "hub.queue_peer": 1,
    "hub.queue": 4,
    "hub.result": 3,
    "remote.job_round": 4,
    # 回传腿的**子进程入口**（2026-10-20，`plan/ppo-worker-transfer-isolation`）：
    # `python -m remote.upload_worker`，由 `remote.upload_proc` 用 `Popen` 拉起。
    # 依赖面 = `remote.job_lifecycle`(L3，`post_result` 的唯一实现) + `remote.wire`(L1，
    # `_wire_take` 把传输账交回父侧) + `result_upload`(L0) ⇒ 拓扑秩 **L4**。
    # 与 `deliver_worker` 同理它**不是** standalone 引导文件（不进 `STANDALONE_BOOT_MODULES`）。
    "remote.upload_worker": 4,
    # 训练核的**框架无关半场**（2026-10-27，Paddle 双生）：有效遍数 / kick 开关 / blob 需求 /
    # 课程装配 / demo bank 校验。顶层只碰 `common.protocol`（不在账本内）；`worker.config`(L1)
    # 与 `biz.reward_*` 都是**函数内**延迟 import。2026-11-18 P3 收尾：`load_ppo_episodes`
    # 在这里做 eager/lazy 的唯一分派，延迟 import `worker.ppo.lazy_corpus`(L2) ⇒ 秩 **L3**。
    # 读它的是 `remote.train_core`(L4)；两核必须共用同一份判据（分叉 = 混跑时一边收一边拒）。
    "remote.train_common": 3,
    "remote.train_core": 4,
    # HTTP 面（S4 第十六刀）：`HubHandler` 本体 + 通用助手 + 来源判定从 `hub_server` 搬到这里。
    # 它组装五组路由混入（最深 `hub.result` L4）⇒ 秩算出来是 **L5**（不是「随便挑一层」，
    # 而是 1 + max(deps)）；`boot` 与 `hub_server` 因此分别在 L6 / L7。
    "hub.http_face": 5,
    #: 云机轮内的 greedy 接线（2026-11-11，plan/greedy-offline-autonomous）：替 `remote/worker`
    #: 背掉「rollout + greedy 波 + 并账」，依赖 `worker.greedy_round`(L3) / `worker.iter_rollout`(L1)
    #: / `worker.reports`(L0) ⇒ **L4**（作业壳 L5 直接调它）。
    "remote.offline_greedy": 4,
    # worker 轮询壳的**会话级外件**（2026-11-18，LOC 预算 1000）：多 hub/缓存根装配、acquire
    # 退避、让路自适应复查、退出收线。依赖 `lifecycle`(L1) / `payload_proc`(L1) /
    # `bulk_sched`·`cloud_pool`·`prefetch`·`result_upload`(L0) ⇒ 拓扑秩 **L2**；
    # `remote.worker`(L5) 站在它上面，边严格向下。
    "remote.worker_session": 2,
    # `run_job` 的**作业壳相位**（2026-11-18，长函数存量第三十五刀）：下载前拒收 / 物料落地 /
    # bc 分叉 / 权重五源 / iter rollout / 红线与 D14 / 回显。最深依赖 `remote.download`(L3)
    # ⇒ 拓扑秩 **L4**；三个 L4 邻居靠宿主**注入**（`collect_round` / `resolve_ppo_backend` /
    # `_run_bc_job`），不 import `offline_greedy`·`bc_job`，否则会顶到 L5。
    # `remote.worker`(L5) 站在它上面，边严格向下。
    "remote.job_shell": 4,
    # kind=script（2026-12-07，plan/temp-training-jobs）的两个新模块：
    # · `script_job` 执行器——顶层只碰 `common.*`（L0），`remote.job_fs._persist_result`
    #   是函数内延迟 import（job_fs=L1）⇒ 拓扑秩 **L2**（读它的是 `remote.worker`(L5)，
    #   以及 job_shell 的延迟分叉）；纯 stdlib，不拉 torch。
    # · `temp_submit` 提交 CLI——依赖 `common.cli/logutil/paths/manifest`(L0) +
    #   `hub_client`(L1) + `publish_spec`(L0) + `hub_publish`(L2) ⇒ 秩 **L3**；
    #   走 `house_parser`/`run_main` 统一入口，不新增裸 argparse。
    "remote.script_job": 2,
    "remote.temp_submit": 3,
    "remote.worker": 5,
    # 引导链（S4 第十六刀）：`as_hub` / `make_server` / `main`。它站在 L5 的 `http_face` 上 ⇒ **L6**。
    # 读者是 `hub_server`（L7）—— 方向是「入口 → 引导链 → HTTP 面 → 路由混入」，不反向。
    "hub.boot": 6,
    "remote.notebook_runtime": 6,
    "remote.run_loop": 7,
    "remote.worker_server": 6,
    # hub-server 入口 + 门面（S4 第十六刀收口）：本模块自己**零实现**，只剩 re-export 与
    # `python -m hub.server` 的分发。依赖最深到 `hub.boot`(L6) ⇒ **L7**。
    "hub.server": 7,
    "remote.offline_boot": 8,
    "remote.push_bootstrap": 7,
    # 站在门面之上的探针：都 import `hub_server` 起真服务 ⇒ 随它 ****L6 → L8**（第十六刀的级联）。
    "hub.smoke_loopback": 8,
    "hub.tunnel_ab_probe": 8,
    "remote.notebook_boot": 8,
    # 一次性修复工具（origin 侧新增）：把**已经落地的回传轮**补做课程侧落位。它 import
    # `hub.server`（拿 `JobStore` 起真 store）——与探针同一个位置（L8，站在门面上）。
    "hub.backfill_offline": 8,
    # ── 2026-09-30（刀 7：入口脚本归位 —— 三个新模块入账）────────────────────────────
    # `remote.remote_worker`（云 worker 入口，刀 7 前住 `nn-training/` 顶层）只 import
    # `remote.worker`(L5) ⇒ 1 + 5 = **L6**；`remote.remote_worker_serve`（push 模式服务端
    # 入口）只 import `remote.worker_server`(L6) ⇒ **L7**（与 `remote.run_loop` 同层）。
    # 两者都是「模块名解析壳」（`python -m remote.remote_worker[_serve]`），本身不碰别的。
    # `worker.rl_config_schema`（rl-config 键白名单：json/functools/pathlib）⇒ **L0**。
    "worker.rl_config_schema": 0,
    "remote.remote_worker": 6,
    "remote.remote_worker_serve": 7,
    # ── 2026-09-30（刀 6：本地 torch 训练全栈搬进 worker/）────────────────────────────
    # 用户口径：`worker/` = 「所有支持本地 torch 训练的所有代码」，云机 worker = local worker
    # + remote；`biz/` 只留游戏业务。于是五大算法包（models/ppo/data/train/scripts 39 模块）
    # 与 52 个训练侧单体从顶层/biz 搬进 worker/ ⇒ **全部入账**（它们与 worker/remote 之间有边，
    # 不入账那些边会静默消失 —— 刀 3 的同一条理由）。层号仍是**算出来的**拓扑秩：
    # 搬进来同时抬了 12 条既有条目的秩（`remote.plan_run` 3→6 · `remote.plan_handoff` 2→5 ·
    # `remote.run_loop` 6→7 · `remote.bc_job` 3→4 · `remote.offline_boot` 7→8 等），
    # 因为它们的依赖从「账本外的 biz.*」变成了「账本内的 worker.*」。
    # L0（46 个）
    "worker.agent_meta": 0,
    "worker.archive": 0,
    "worker.backend": 0,
    "worker.bc_dispatch": 1,
    "worker.bc_ledger": 0,
    # G3 课程级 resume 只读判据：只依赖 `bc_ledger`(L0) ⇒ 拓扑秩 **L1**。
    "worker.bc_resume": 1,
    "worker.breaker": 0,
    "worker.commit_journal": 0,
    "worker.config_file": 0,
    "worker.data.mirror": 0,
    "worker.data.npyio": 0,
    "worker.data.shard_split": 0,
    "worker.data.weights_meta": 0,
    "worker.engine_pool": 0,
    "worker.eval_heartbeat": 0,
    # option-low G3 闭环（2026-12-01）：读 summary.json / 写 eval_log 行 + 纯判定 + 集群腿；
    # 依赖 `worker.eval_yield`(L0，槽位公式) ⇒ **L1**。
    "worker.option_low_gate": 1,
    # 2026-10-22（DECISIONS §2026-10-22-fixed-offpool-eval-seeds）：A 层语料池基址改为
    # **单一来源**（`worker.eval_track.EVAL_SEEDS_BASE`，池外固定池）⇒ 本模块不再自带
    # 860001 那份副本 ⇒ 顶层多一条 `worker.eval_track` 边 ⇒ 秩 **L1**（`worker.eval_track` L0）。
    "worker.eval_ingest": 1,
    # 2026-11-03（用户口径「rollout 绝对优先，eval 排队」）：进程级 eval 排队闸。
    # 2026-11-04 起闸只剩 freeze/thaw（转调 `worker.eval_arbiter`(L1)）⇒ 秩 **L2**。
    # 读者是 `trainer/eval_dispatch.py` 与 `trainer/loop_round_steps.py`（trainer 不在账本内）。
    "worker.eval_gate": 2,
    "worker.eval_rows": 0,
    "worker.eval_track": 0,
    "worker.eval_yield": 0,
    # 2026-11-04（任务级统一派发，plan/cloud-pool-cross-round）：eval 的全局仲裁器与执行池。
    # 仲裁器只 import `worker.eval_yield`(L0) + stdlib ⇒ **L1**；执行池站在仲裁器上
    # （+ `common.distribution`，不在账本内）⇒ **L2**。两者都是进程面模块，读者是
    # `trainer/eval_dispatch.py`（trainer 不在账本内，不计边）。
    "worker.eval_arbiter": 1,
    "worker.eval_exec": 2,
    "worker.events": 0,
    "worker.forensics": 0,
    # 2026-10-01（plan/gate-halt-platform-level）：门禁停机模式平台化的契约模块
    # （意图 + 回执；只 stdlib + common.log ⇒ **L0**，与 `worker.rl_config_schema` 同型）。
    "worker.gate_halt": 0,
    "worker.gate_inputs": 0,
    # greedy 结果配额的分层预筛（plan/greedy-outcome-quota rev4）：纯选择器，
    # 依赖面 = stdlib + `biz.course_spec`（不在本账本）⇒ **L0**。
    "worker.greedy_quota": 0,
    #: 云机轮内的 greedy 采集阶段（2026-11-11，plan/greedy-offline-autonomous）：编排器，
    #: 依赖面 = `worker.greedy_quota`(L0) + `worker.reports`(L0) + `worker.rollout_argv`(L0)
    #: + `worker.volume_quota`(L1) + `worker.volume_alloc`(L2) ⇒ 拓扑秩 **L3**（与
    #: `worker.stream_collect` 同层：两者都是「节点侧的采集调度」）。消费者 = `remote/worker`(L5)。
    "worker.greedy_round": 3,
    "worker.kickstart_burn": 1,
    #: 本机评估失败的保真类型（plan/eval-gap-honesty D1）：只用 stdlib（re）⇒ L0。
    "worker.local_eval_error": 0,
    #: 2026-11-16：控制台 ⇄ supervisor 的控制文件契约（从 `trainer/` 搬来）——
    #: 依赖面 = stdlib + `common.{hold_window,log,paths}` ⇒ **L0**，与 `worker.gate_halt` 同型。
    "worker.loop_control": 0,
    "worker.loop_tasks": 0,
    "worker.metrics_stats": 0,
    "worker.models.rl_model": 0,
    # 2026-10-27（Paddle 双生）：纯 numpy 的 torch⇄Paddle Adam 状态翻译 + 逐次 f32 幂重放
    # ——只 import numpy + `common.errors` ⇒ **L0**。
    "worker.ppo.ckpt_convert": 0,
    "worker.ppo.demo": 0,  # 2026-11-16：demo bank 的字段表（`TypedDict` + frozenset，只 import numpy/typing）
    #: 2026-11-17（§P1-7）：PPO 的三条显式随机流（`chunk`/`epoch`/`demo`）与 ckpt 状态——
    #: 只 import numpy + `common.runtime`（不在本账本内）⇒ **L0**。四条训练线的随机面都从这里取，
    #: 因此它必须待在 np_core(1)/common(2) 之下，不能反向。
    "worker.ppo.rng": 0,
    # 2026-11-22（P0-3 第四十二刀）：`ppo_update` 的参数对象（torch / Paddle 两份子类 + 端口
    # 适配器）。只靠 `worker.ppo.demo`(L0) / `worker.ppo.rng`(L0) / `common.log_bundle` ⇒ **L1**；
    # `engine`(L3) 与 `engine_paddle` 站在它上面，秩不变。
    "worker.ppo.update_spec": 1,
    "worker.modes": 0,
    "worker.node_identity": 0,
    "worker.paired_kill": 0,
    #: 2026-10-11（S3）：三个流式 backend（`np_core`/`goal`/`intent`）共用的**装载骨架**
    #: （`episode_from_shard`）——只 import numpy ⇒ 秩 0。
    "worker.ppo._episode": 0,
    "worker.ppo.trainer": 0,
    #: 2026-11-16 显存预检：纯判定 + `common.errors`（叶子），两侧 ppo engine 共用 ⇒ 秩 0。
    "worker.ppo.vram": 0,
    "worker.reports": 0,
    "worker.resume": 0,
    # 同族课程产物直取（plan/episode-reuse.plan.md）：`common.log` + 延迟 import 的
    # `biz.*`（不在本账本里）+ 派发前那一条要拿 D14 穿模（`worker.cmd` 的
    # `course_fp_for_args`/`corpus_fp_for_args`，L3）⇒ 拓扑秩 **L4**。
    # 唯一的消费者是 trainer（`queue_local`/`dispatch`/`eval_dispatch`，不在本账本里）。
    "worker.sibling_reuse": 4,
    # 逐局 argv 重定向原语（2026-10-07，plan/rollout-stage-balance）：从 `worker/plan.py`(L4)
    # **下沉**出来的纯字符串叶子——L2 的补差模块与 L5 的 `remote/worker` 都要用它，
    # 留 L4 会让 L2 长出上向边（见 `worker/rollout_argv.py` 头注与 `worker/plan.py` 的 import）。
    "worker.rollout_argv": 0,
    "worker.schedule": 0,
    "worker.scripts.validate_export": 0,
    "worker.stop_loss": 0,
    "worker.terminal_stats": 0,
    "worker.train.bc_core": 0,
    "worker.train.device": 0,
    "worker.train.loop_util": 0,
    # 2026-10-17（plan/single-resident-trainer S1/S2）：常驻训练准入闸（纯判据 + 逃生舱自报）与
    # trainer 心跳（独立写线程）——只 stdlib + `common.log`/`common.fs` ⇒ **L0**。
    "worker.trainer_gate": 0,
    "worker.trainer_heartbeat": 0,
    #: 2026-10-11（S3）：模型族共用小面（`param_count`）——只 import torch ⇒ 秩 0。
    "worker.models._common": 0,
    # 2026-12-01（option-low 双网）：spatial 分支的 pf 拼装只靠注入的 callable
    # （无 torch/paddle import）⇒ **L0**；numpy 向量数学只靠 common.option_low(L0，
    # 不在账本内) ⇒ 同为 **L0**（common/ 必须 stdlib-only，见 test_common_layer）。
    "worker.models.option_low_features": 0,
    "worker.ppo.option_low_math": 0,
    #: 2026-10-11（S3）：`volume_*` 三兄弟共用的最小数学层（`ceil_div` / `games_total`）——
    #: 只 import stdlib ⇒ 秩 0。**三个调用方因此各升一层**（0→1 / 1→2 / 2→3，见下三节；
    #: 层号是拓扑秩，加一条仓内依赖就必须重排）。
    "worker.volume_math": 0,
    "worker.workdir_sweep": 0,
    # L1（15 个）
    "worker.cli": 1,
    "worker.config": 1,
    "worker.data.dataset": 1,
    "worker.data.weights_io": 1,
    "worker.eval_local": 1,
    # 2026-11-01（轮中自救）：一轮 eval 的消费线程 + 回暖路径；2026-11-04 起还直接
    # 读仲裁器（`LOCAL_NODE`/`EvalRound`）判回场 ⇒ 顶层多一条 `worker.eval_arbiter`(L1)
    # 边，秩 **L2**。
    "worker.eval_self_rescue": 2,
    "worker.loop_guards_sweep": 1,
    "worker.loop_guards_trip": 1,
    "worker.loop_round": 1,
    "worker.loop_scheduler": 1,
    # 模型族的入口（`NNPolicy`）：2026-10-11（S3）起顶层多一条 `worker.models._common`(L0)
    # （`param_count` 的唯一实现）⇒ 从 L0 升为 **L1**。
    "worker.models.core": 1,
    # 2026-10-11（S3）：`np_core` 升到 L1（它现在靠 `worker.ppo._episode`(L0)）⇒ common 随之为 **L2**。
    "worker.ppo.common": 2,
    "worker.train_ledger": 1,
    # 配额感知连续采集（2026-10-11 S3）：顶层靠 `worker.volume_math`(L0) ⇒ 秩 1。
    "worker.volume_quota": 1,
    # L2（13 个）
    # 分关采样分配纯函数（2026-10-07，plan/rollout-stage-balance §3）：靠 `worker.volume_quota`(L1)
    # 的 `target_per_stage` 与 `worker.volume_math`(L0) ⇒ 2026-10-11 S3 起秩 2。
    "worker.volume_alloc": 2,
    # 2026-11-16（P3，plan/replay-corpus.plan.md D6）：PPO lazy 语料（obs 逐 shard
    # mmap + 常驻小字段 + row_map）。顶层靠 `worker.ppo.np_core`(L1) 与
    # `worker.data.npyio`(L0) ⇒ **L2**。读者是 `worker.ppo.engine`(L3，函数内延迟)
    # 与 `remote.train_core`(L5)；np_core **不**反向 import 它（否则就是环）。
    "worker.ppo.lazy_corpus": 2,
    # 结局分类（bc_dispatch 与 bc_corpus 共用；无 worker 依赖）⇒ **L0**。
    "worker.bc_outcome": 0,
    "worker.bc_config": 2,
    # 2026-11-06（BC #6）：ratio/fixed 语料读取与选择；靠 bc_config(L2) ⇒ **L3**。
    "worker.bc_corpus": 3,
    # 采集编排（bc_config L2 / bc_corpus L3 / bc_dispatch L1）⇒ **L4**。
    "worker.bc_collect": 4,
    # ★ 2026-10-05（plan/course-startup-recover）：课程解析/校验链从 loop_serve 抽出——顶层只
    # 用 `worker.modes`(L0) 与 `common.*`，函数内延迟用 `worker.cli`/`worker.config`(L1) ⇒ 秩 2。
    "worker.course_args": 2,
    "worker.bc_eval": 2,
    "worker.eval_replays_once": 2,
    "worker.gate_judges": 2,
    "worker.models.student": 2,
    # 2026-10-27（Paddle 双生 · 评审收敛）：模型族的**框架中立**共用面（arch 元数据 /
    # 头宽 / `build_ppo` 一份实现 + 两个转发名）。顶层只 import `worker.data.weights_meta`(L0)
    # ⇒ **L1**。torch 侧（`worker.models.student` L2）与 Paddle 侧（L1→**L2**）都从它取；
    # 三处逐字节重复的实现（`arch` / `policy_input_dim` / `value_anchor_slices`）+ 一处
    # `build_ppo` 就此收敛。
    "worker.models.arch_meta": 1,
    # 2026-11-29（Paddle intent twin）：intent 维度常量 + 权重 `arch` 门；顶层靠
    # `worker.models.arch_meta`(L1) 与 `worker.data.weights_meta`(L0) ⇒ **L2**。
    "worker.models.intent_arch": 2,
    # 2026-10-27（Paddle 双生）：`student` 的 Paddle 版（同键名/同形状/同布局）；顶层只
    # import `common.schema` 与 `worker.data.weights_meta`(L0) ⇒ **L1**。
    "worker.models.student_paddle": 2,
    # Paddle worker 的 torch 格式 checkpoint I/O（model.pt/opt.pt/state.json）：靠 `common.torch_pickle`
    # / `common.adam_sq`（都不在账本内）+ `worker.ppo.ckpt_convert`(L0) 与 `worker.ppo.rng`(L0)
    # ⇒ **L1**（2026-11-17 §P1-7：RNG 状态改存 `PPORng`，不再取 np_core(L1)，故降一层）。
    # 零 `remote.*` 依赖（分层硬禁：worker → remote）。
    "worker.ppo.checkpoint_paddle": 1,
    # 2026-10-11（S3）：`load_episode_from_shard` 的骨架提到 `worker.ppo._episode`(L0)
    # （np-core 不再自含那两行）⇒ 从 L0 升为 **L1**。
    "worker.ppo.np_core": 1,
    # 2026-11-29：intent semi-MDP shard 的框架无关装载面（字段表 / npy / 变步长 GAE）。
    # 顶层靠 `worker.ppo.np_core`(L1) / `worker.ppo._episode`(L0) ⇒ **L2**。
    "worker.ppo.intent_shard": 2,
    # 2026-12-01（P′-4c G3）：option-low 的框架无关装载面（字段表 / inject 打包 / 分块）。
    # 顶层靠 `worker.ppo.np_core`(L1) / `biz.reward_library`(L0) ⇒ **L2**。
    "worker.ppo.option_low_shard": 2,
    # 2026-11-19（B8 第十三刀）：torch / Paddle 共用的训练步与算子表。顶层只 import
    # `common.contracts` / `common.schema`（= common 面，L0）⇒ **L1**；两个后端的引擎
    # （`engine` L3 / `engine_paddle` L2）都向下指，反向为 0。
    "worker.ppo.backend": 1,
    "worker.paired": 2,
    "worker.scripts.eval_bridge": 2,
    "worker.scripts.regen_reward_golden": 2,
    "worker.scripts.regen_v7_ts_oracle": 2,
    "worker.state_init": 2,
    # L3（6 个）
    # 动态采集的计划块（初波构造 / `volume_block` / 同源校验）：2026-10-07 起它的分关公式
    # 从 `worker.volume_alloc` 取（`est_hi` / `alloc_games_by_stage` / `validate_*`——
    # **一份公式，不抄第二份**）；2026-10-11 S3：alloc 升到 L2 ⇒ 本模块 **L3**。
    # 唯一账本内读者 `worker.plan`(L4) 仍在它上面。
    "worker.volume_waves": 3,
    # 连续配额的一波规划（P0-1 第五刀从 `trainer/loop_volume` 切出的纯函数）：
    # 顶层只延迟 import `worker.volume_alloc`(L2) 的取局/估计助手 ⇒ 秩 3。
    "worker.volume_wave_plan": 3,
    # 云端采样覆盖（2026-11-15）：顶层只靠 `worker.volume_waves`(L3) 的 `parse_stages_arg`
    # ⇒ 秩 4（与 `worker.plan` 同级）；唯一账本内读者 `remote.plan_run`(L5) 在它上面。
    "worker.cloud_sampling": 4,
    # 逐轮采样子集（窗口，2026-10-27，plan/it-stage-ratation）：顶层只靠
    # `worker.volume_waves`(L3) 的 `parse_stages_arg`（pinned 规格串与 `--stages` 同一个解析器）
    # ⇒ 秩 4。消费者全在 `trainer/`（导出 / 本机连续配额 / `_per_stage_quota`），
    # 三条腿**只在这一个地方**算窗口（错法静默：采集 12 关、裁剪 35 关 ⇒ 2/3 样本白采）。
    "worker.stage_rotation": 4,
    # 节点侧**逐局流式采集**的调度器（2026-10-27；取代了旧的「有界多批补差」
    # `worker.iter_topup`）：顶层靠 `worker.volume_alloc`(L2) / `worker.volume_quota`(L1) /
    # `worker.rollout_argv`(L0) ⇒ 秩 **3**。
    # ⚠ 它**不得** import `worker.plan`(L4)：唯一的顶层读者 `remote/worker.py` 是 L5
    # （只能向下指）而 L5 → L3 才是向下边；为此把 `retarget_argv` 下沉到 L0。
    "worker.stream_collect": 3,
    "worker.cmd": 3,
    "worker.gate_check": 3,
    "worker.models.goal_net": 3,
    "worker.models.intent_net": 3,
    # 2026-11-29：IntentNet 的 Paddle twin（复用 student_paddle 主干 + 四个头）。
    # 顶层靠 `worker.models.intent_arch`(L2) / `worker.models.student_paddle`(L2) ⇒ **L3**。
    "worker.models.intent_net_paddle": 3,
    # 2026-12-01（P′-4c P1）：OptionLowNet 及其 Paddle 双生（StudentNet 主干 + 低层两头）。
    # 顶层靠 `worker.models.student[_paddle]`(L2) / `worker.models.arch_meta`(L1) ⇒ **L3**。
    "worker.models.option_low_net": 3,
    "worker.models.option_low_net_paddle": 3,
    "worker.ppo.engine": 3,
    # 2026-11-19（B8 ④）：goal / intent 共用的更新循环。顶层靠 `worker.ppo.common`(L2) /
    # `worker.ppo.np_core`(L1) / `worker.ppo.rng`(L0) / `worker.ppo.trainer`(L0) ⇒ **L3**；
    # 它不认识两个头（靠 `HeadSpec` / `LossTerms` 传入）⇒ 两个 L4 头的向下边成立。
    "worker.ppo.loop": 3,
    # 2026-11-19（B8 ④）：goal / intent 共用的 CLI 壳（parser 文案 + 顺序）。顶层只靠
    # `worker.ppo.common`(L2) / `worker.ppo.np_core`(L1) / `worker.ppo.rng`(L0) + `common.cli`
    # ⇒ **L3**；它不知道两个头的名字（五件事由 `CliSpec` 传进来）⇒ 两个 L4 头的向下边成立。
    "worker.ppo.cli": 3,
    # 2026-10-27（Paddle 双生）：`engine` 的 Paddle 版（update 数学逐行对应）；顶层靠
    # `worker.ppo.trainer`(L0) 与 `worker.ppo.checkpoint_paddle`(L1) ⇒ **L2**（随 checkpoint_paddle
    # 同日降层；它不 import torch 侧 engine）。
    "worker.ppo.engine_paddle": 2,
    # v4（plan/policy-spatial-head.plan.md S0-c）：腿 A/B 起点权重转换（一次性 CLI；
    # 函数内 import worker.models.student（L2）⇒ 拓扑秩 = L3）。
    "worker.scripts.init_spatial_leg": 3,
    # P′-5（2026-11-30）：entity token 起点权重转换（一次性 CLI）。顶层只 import
    # `common.*`；函数内 import `worker.data.weights_io`(L1) / `worker.models.arch_meta`(L1)
    # / `worker.models.intent_arch`(L1) / `worker.models.intent_net`(L3) ⇒ **L4**。
    "worker.scripts.init_entity_leg": 4,
    # v7（plan/r5-next.plan.md §3.4）：obs 通道迁移（stem 三段式；一次性 CLI）。顶层只
    # import `common.*`；函数内 import `worker.data.weights_io`(L1) /
    # `worker.models.arch_meta`(L1) / `worker.models.student`(L2) ⇒ 拓扑秩 **L3**。
    "worker.scripts.migrate_obs_channel": 3,
    "worker.train.bc": 3,
    # 2026-11-06（BC #10 Paddle 双生）：顶层靠 `worker.models.student_paddle`(L2) /
    # `worker.data.npyio`(L1) / `worker.train.bc_core`(L0) ⇒ **L3**；不 import remote.*。
    "worker.train.bc_paddle": 3,
    # L4（12 个）
    "worker.iter_job": 4,
    "worker.loop_guards_gate": 4,
    "worker.loop_guards_leg": 4,
    "worker.plan": 4,
    "worker.ppo.bench": 4,
    "worker.ppo.goal": 4,
    "worker.ppo.intent": 4,
    # 2026-11-29：intent 的 Paddle update（单头 + value，复用 Backend 算子表）。
    # 顶层靠 `worker.models.intent_net_paddle`(L3) / `worker.ppo.engine_paddle`(L2) /
    # `worker.ppo.intent_shard`(L2) ⇒ **L4**（与 torch intent 同层）。
    "worker.ppo.intent_paddle": 4,
    # 2026-12-01（P′-4c G3）：torch / Paddle 两个 option-low PPO 后端。
    # 顶层靠 `worker.models.option_low_net[_paddle]`(L3) / `worker.ppo.loop`(L3) /
    # `worker.ppo.option_low_shard`(L2) / `worker.ppo.engine_paddle`(L2) ⇒ **L4**。
    "worker.ppo.option_low": 4,
    "worker.ppo.option_low_paddle": 4,
    "worker.scripts.eval_intent_m5": 4,
    # 2026-12-01：option-low CLI 靠 option_low_net(L3) ⇒ **L4**（从模型文件搬出，
    # 走 house_parser/run_main；print 是 worker/scripts 豁免的机器读交付物）。
    "worker.scripts.option_low_cli": 4,
    "worker.scripts.gen_self_inj": 4,
    "worker.scripts.init_scratch_weights": 4,
    "worker.train.goal_bc": 4,
    "worker.train.intent_probe": 4,
    "worker.train.option_probe": 5,
    # L5（3 个）
    "worker.model_build": 5,
    "worker.ppo.config": 5,
    # 2026-12-01（P′-4c）：本机一次性 pilot（采集 → 装载 → PPO → 报告）；函数内 import
    # `worker.ppo.option_low`(L4) ⇒ **L5**。
    "worker.scripts.run_option_low_pilot": 5,
    "worker.scripts.measure_checkpoint_rss": 5,
}

#: 允许的环（键 = 参与环的模块集合，值 = 为什么这是对的）。
#:
#: **今天为空**——这是「引擎下沉 + 调用方注入」的结果，不是碰巧：原来 `remote/` 内部唯一那个环
#: （`run_loop ⇄ worker`）已拆掉：执行引擎下沉到 `remote/plan_run.py`（**不** import
#: `worker`；第十三刀后 L3——交接面 `remote/plan_handoff.py` 在它下面 L2），`worker` 与
#: `run_loop` 都从它上面拿 `verify_plan_file` / `run_plan_job`（两名字今天经门面转自
#: `plan_handoff`，路径不变），而「一轮怎么跑」由调用方**注入**（`worker` 传
#: `run_job_fn=run_job`；CLI 侧传 `_real_run_job`）。
#:
#: 机制保留是有用的：真要再引入一个环，必须写在这里 + 在 DECISIONS 里论证，且守卫会把它归入
#: 「已声明」（而不是静静绿着）。但 `test_remote_dag.py` 里那条**全图零环**的断言比它更严：
#: 即使有声明也会红——因为本仓已经有「下沉 + 注入」这个手段，无需再用环换任何东西。
DEFERRED_CYCLES: dict[frozenset[str], str] = {}

#: 四个**自包含引导模块**（从 GitHub raw 单独拉取，cell 拿到 `code.zip` 之前就要 import）：
#: 它们**顶层不得** import 任何 `remote.*`（见 `remote/__init__.py`）。延迟 import 允许
#: （那正是「先拉起自己、再拉别人」的实现方式）。`offline_deliverable` 是交付面兄弟文件
#: （S5 第十四刀）：notebook 与 `offline_boot` 一起拉取，`offline_boot` 惰性装载它。
STANDALONE_BOOT_MODULES = (
    "remote.tailscale_boot",
    "remote.notebook_boot",
    "remote.offline_boot",
    "remote.offline_deliverable",
)


def project_roots() -> set[str]:
    """nn-training 根下的**仓内顶层包/模块名**（`common` / `remote` / `rl` / `common.distribution` …）。

    动态推导（而不是写死一份清单）：新加一个顶层包不会让白名单判据静默失效。
    """
    out = {p.stem for p in ROOT.glob("*.py")}
    out |= {p.name for p in ROOT.iterdir() if p.is_dir() and (p / "__init__.py").exists()}
    return out


def _package_dir_key() -> tuple[str, ...]:
    """缓存键 = 三个包目录的**当前**取值。

    `package_roots()` 现读全局（合成源码的自证用例 monkeypatch 目录）⇒ 键里必须带上目录，
    否则合成用例会撞上真仓库那份缓存。
    """
    roots = package_roots()
    return tuple(str(roots[pkg]) for pkg in LEDGER_PACKAGES)


#: `remote_modules()` / `graph()` 的进程内缓存（键 = 包目录）。
#:
#: 2026-10-10（提速）：`graph()` 要把 161 个模块全 AST 扫一遍（实测 ~0.6s），而「纯逻辑不达
#: 传输面」（`reaches_transport` 在 5 个拆分守卫里各问一次）与全图对账（`test_remote_dag`
#: 多处）在**同一个 worker 进程**里会各问一次 ⇒ 白扫十来遍（--durations 实测
#: `test_gate_inputs_split::test_gate_inputs_stays_pure_logic` 1.35s、`test_gate_judges_split`
#: 1.32s，几乎全是它）。两份返回值都是**派生小结果**（模块名 / 边集合，字符串容器）
#: ⇒ 按 `tests/helpers/source_scan.py` 头部的规矩可以常驻；AST 仍现解析即释放（不缓存 AST）。
_MODULES_CACHE: dict[tuple[str, ...], dict[str, Path]] = {}
_GRAPH_CACHE: dict[
    tuple[str, ...], tuple[dict[str, set[str]], dict[str, set[str]], dict[str, set[str]]]
] = {}


def _list_modules() -> dict[str, Path]:
    """真的枚举一遍（`remote_modules()` 的未缓存实现）。"""
    out: dict[str, Path] = {}
    for top, base in package_roots().items():
        if not base.is_dir():
            continue
        for p in sorted(base.rglob("*.py")):
            if p.name == "__init__.py":
                continue
            rel = p.relative_to(base).with_suffix("").as_posix()
            out[f"{top}." + rel.replace("/", ".")] = p
    return out


def remote_modules() -> dict[str, Path]:
    """`remote/` 下的**生产模块**（dotted name → 路径）。

    `__init__.py` 不入账：它是包门面/文档，不是依赖图的节点（`hub/__init__.py` 同理）。
    返回值是副本（`_MODULES_CACHE` 的那份谁也不许改）。
    """
    key = _package_dir_key()
    got = _MODULES_CACHE.get(key)
    if got is None:
        got = _list_modules()
        _MODULES_CACHE[key] = got
    return dict(got)


def _package_of(module: str) -> str:
    """模块所在的包（`hub.admin` → `hub`）。"""
    return module.rsplit(".", 1)[0]


def _collect(path: Path, module: str, known: set[str]) -> tuple[set[str], set[str], set[str]]:
    """AST 扫全部 import 节点 → `(顶层边, 延迟边, 解析不出的 remote 目标)`。

    覆盖四种写法：`import remote.x` · `from remote.x import y` · `from remote import x` ·
    相对 `from . import x` / `from .x import y`。延迟边 = 出现在**函数/类体内**的 import。
    """
    tree = ast.parse(path.read_text(encoding="utf-8"))
    top: set[str] = set()
    deferred: set[str] = set()
    unresolved: set[str] = set()

    def add(target: str, depth: int) -> None:
        if target == module:
            return
        (top if depth == 0 else deferred).add(target)

    def resolve(module_name: str | None, level: int, names: list[str], depth: int) -> None:
        """把一条 `ImportFrom` 展开成它可能指向的子模块（含 `from <pkg> import <mod>`）。"""
        if level:
            base = _package_of(module)
            for _ in range(level - 1):
                base = _package_of(base)
            prefix = f"{base}.{module_name}" if module_name else base
        else:
            prefix = module_name or ""
        if ledger_package(prefix) is None:
            return
        raw = [prefix] if prefix else []
        raw += [f"{prefix}.{n}" for n in names]
        for cand in raw:
            if cand in known:
                add(cand, depth)

    def walk(node: ast.AST, depth: int) -> None:
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                walk(child, depth + 1)
                continue
            if isinstance(child, ast.Import):
                for alias in child.names:
                    if ledger_package(alias.name) is not None:
                        if alias.name in known:
                            add(alias.name, depth)
                        else:
                            unresolved.add(alias.name)
            # 门禁判据 = 「这个 from 可能落在账本里」，因此必须用 `ledger_package`（覆盖
            # `remote.*` 与 `hub.*`）—— 刀 1 之前这里写的是 `startswith("remote")`，
            # hub 出包后 `from hub.http_face import …` 会被整支跳过 ⇒ hub 内部边**静默全丢**
            # （实测：层号对账当场报 hub.boot 应为 L4，因为 hub 内部边一条都没进来）。
            elif isinstance(child, ast.ImportFrom) and (
                child.level or ledger_package(child.module or "") is not None
            ):
                names = [a.name for a in child.names if a.name != "*"]
                resolve(child.module, child.level, names, depth)
                if (
                    child.level == 0
                    and child.module not in known
                    and child.module not in LEDGER_PACKAGES
                ):
                    unresolved.add(str(child.module))
            walk(child, depth)

    walk(tree, 0)
    return top, deferred, unresolved


def graph() -> tuple[dict[str, set[str]], dict[str, set[str]], dict[str, set[str]]]:
    """整张图：`(顶层边, 延迟边, 解析不出的目标)`，三者都按模块分组。

    结果按包目录缓存（见 `_GRAPH_CACHE`）；返回**副本**，缓存里的那份没人能动。
    """
    key = _package_dir_key()
    got = _GRAPH_CACHE.get(key)
    if got is None:
        got = _build_graph()
        _GRAPH_CACHE[key] = got
    top, deferred, unresolved = got
    return (
        {m: set(v) for m, v in top.items()},
        {m: set(v) for m, v in deferred.items()},
        {m: set(v) for m, v in unresolved.items()},
    )


def _build_graph() -> tuple[dict[str, set[str]], dict[str, set[str]], dict[str, set[str]]]:
    """真的扫一遍（`graph()` 的未缓存实现）。"""
    known = set(remote_modules())
    top: dict[str, set[str]] = {}
    deferred: dict[str, set[str]] = {}
    unresolved: dict[str, set[str]] = {}
    for module, path in remote_modules().items():
        t, d, u = _collect(path, module, known)
        top[module] = t
        deferred[module] = d
        if u:
            unresolved[module] = u
    return top, deferred, unresolved


def reaches_transport(module: str) -> bool:
    """账本里 `module` 能否**经账本内边**到达 `remote.*`（= 传输面）。

    给「某模块保持纯逻辑（不达远端）」这类守卫用。比「不在 `LAYERS` 里」强：后者在
    2026-09-30（刀 6，`worker/` 整包入账）之后**恒为假**——写成它的守卫是哑的，
    测试全绿而判据早已失效（本文件头部记过同型的教训）。
    """
    top, deferred, _ = graph()
    edges = {m: set(top.get(m, ())) | set(deferred.get(m, ())) for m in remote_modules()}
    seen: set[str] = set()
    stack = [module]
    while stack:
        cur = stack.pop()
        if cur in seen:
            continue
        seen.add(cur)
        for dep in edges.get(cur, ()):
            if dep.split(".")[0] == "remote":
                return True
            if dep not in seen:
                stack.append(dep)
    return False


def cycles(edges: dict[str, set[str]]) -> list[list[str]]:
    """Tarjan SCC → 只返回**环**（自环或参与它的集合 > 1）。"""
    index: dict[str, int] = {}
    low: dict[str, int] = {}
    on_stack: set[str] = set()
    stack: list[str] = []
    found: list[list[str]] = []

    def strong(v: str) -> None:
        work: list[tuple[str, Iterator[str]]] = [(v, iter(sorted(edges.get(v, ()))))]
        index[v] = low[v] = len(index)
        stack.append(v)
        on_stack.add(v)
        while work:
            node, it = work[-1]
            for w in it:
                if w not in index:
                    index[w] = low[w] = len(index)
                    stack.append(w)
                    on_stack.add(w)
                    work.append((w, iter(sorted(edges.get(w, ())))))
                    break
                if w in on_stack:
                    low[node] = min(low[node], index[w])
            else:
                work.pop()
                if low[node] == index[node]:
                    comp = []
                    while True:
                        w = stack.pop()
                        on_stack.discard(w)
                        comp.append(w)
                        if w == node:
                            break
                    if len(comp) > 1 or node in edges.get(node, ()):
                        found.append(sorted(comp))
                if work:
                    parent = work[-1][0]
                    low[parent] = min(low[parent], low[node])

    for v in sorted(edges):
        if v not in index:
            strong(v)
    return found


def _in_declared_cycle(src: str, dst: str) -> bool:
    return any({src, dst} <= members for members in DEFERRED_CYCLES)


def layering_violations(
    top: dict[str, set[str]], deferred: dict[str, set[str]]
) -> tuple[list[tuple[str, str, str]], list[tuple[str, str, str]]]:
    """返回 `(顶层违规, 延迟违规)`：每条都是 `(src, dst, 人类可读的原因)`。"""
    top_bad: list[tuple[str, str, str]] = []
    deferred_bad: list[tuple[str, str, str]] = []
    for src, dsts in sorted(top.items()):
        for dst in sorted(dsts):
            if _in_declared_cycle(src, dst):
                top_bad.append(
                    (src, dst, "顶层边落在已声明的延迟环里——环只许出现在函数内延迟 import")
                )
            elif LAYERS[src] <= LAYERS[dst]:
                top_bad.append(
                    (src, dst, f"L{LAYERS[src]} → L{LAYERS[dst]} 不是严格向下（顶层必须单调向下）")
                )
    for src, dsts in sorted(deferred.items()):
        for dst in sorted(dsts):
            if _in_declared_cycle(src, dst):
                continue
            if LAYERS[src] <= LAYERS[dst]:
                deferred_bad.append(
                    (
                        src,
                        dst,
                        f"L{LAYERS[src]} → L{LAYERS[dst]} 不是严格向下；"
                        + (
                            f"若这是新的环，先想清楚再登记 DEFERRED_CYCLES（现已声明 {len(DEFERRED_CYCLES)} 个）"
                            if DEFERRED_CYCLES
                            else "本仓现在的形态是「下沉 + 参数注入」，`remote/` 内部零环"
                        ),
                    )
                )
    return top_bad, deferred_bad


def undeclared_cycles(
    top: dict[str, set[str]], deferred: dict[str, set[str]]
) -> tuple[list[list[str]], list[frozenset[str]]]:
    """返回 `(没声明的环, 声明了但已不存在的环)`——两个方向都要空。"""
    full = {m: set(top[m]) | set(deferred[m]) for m in top}
    declared = set(DEFERRED_CYCLES)
    actual = {frozenset(c) for c in cycles(full)}
    return sorted(c for c in cycles(full) if frozenset(c) not in declared), sorted(
        d for d in declared if d not in actual
    )


def module_deps(module: str, known: set[str] | None = None) -> set[str]:
    """单模块的**顶层** intra-remote 依赖（其余守卫拿它做单模块视角的对账）。"""
    known = known or set(remote_modules())
    top, _, _ = _collect(remote_modules()[module], module, known)
    return top


def module_project_imports(module: str, *, top_only: bool = True) -> set[str]:
    """单模块的仓内依赖（含 `common.*` / `biz.*` / `trainer.*` 等，不只 remote）。

    `top_only=True`（缺省）只看**模块级** import——白名单这类「这个模块声明依赖谁」的话
    只对顶层有意义；延迟 import 的方向由 `layering_violations` 统一对账。
    """
    tree = ast.parse(remote_modules()[module].read_text(encoding="utf-8"))
    nodes = tree.body if top_only else list(ast.walk(tree))
    out: set[str] = set()
    for node in nodes:
        if isinstance(node, ast.ImportFrom) and not node.level and node.module:
            out.add(node.module)
        elif isinstance(node, ast.Import):
            out.update(a.name for a in node.names)
    roots = project_roots()
    return {m for m in out if m.split(".")[0] in roots}


def assert_remote_module(
    module: str,
    *,
    allowed_project_imports: set[str] | None = None,
    allowed_biz: set[str] | None = None,
) -> None:
    """单模块视角的账本对账（**实现只有这一处**，六个拆分守卫都调它）。

    检查三件事：
      ① 该模块已在 `LAYERS` 里登记；
      ② 它的每条**顶层** intra-remote 边都严格向下——原先散在六个守卫里的
         「不得反向 import `remote.worker`」的**一般化**：不再特指 `worker`，而是
         「不许指向任何同层/上层模块」；延迟边的方向由全图对账（`layering_violations`）管；
      ③ **任何** import（含延迟）都不得碰**编排** `trainer`（2026-09-30 刀 5 前的 `rl`）——
         传输/落盘/作业层保持 L2-pure，编排只许出现在 L4+ 的入口模块（`run_loop` /
         `smoke_loopback` / `hub_client` / `offline_eval` 这几个已登记在 `test_layering.py` 的口径里）。
         **纯逻辑** `biz`（2026-09-30 刀 4 从 `rl/` 出包：课程/奖励/账本那类不达远端的模块）
         是**合法**的向下边（`biz` 零上层依赖 ⇒ 不构成环），但要**点名登记** ——
         `allowed_biz` 就是那张表（缺省空）：只有「这个模块必须落盘/归档一份课程侧产物，
         而那条路径的解析/备份实现住在 `biz/` 里」这种情形才该用
         （判据见 `test_layering.TRAINER_ORCHESTRATION`：`biz` = 编排树的补集）；
      ④ （传了白名单时）顶层仓内依赖 ⊆ 白名单。
    """
    known = set(remote_modules())
    assert module in known, f"{module} 不在 remote/ 或 hub/ 下（账本对账前先确认模块名）"
    assert module in LAYERS, f"{module} 没在 tests/helpers/remote_dag.py 的 LAYERS 里登记层号"
    mine = LAYERS[module]
    upward = sorted(
        (d, LAYERS.get(d)) for d in module_deps(module, known) if LAYERS.get(d, -1) >= mine
    )
    assert upward == [], (
        f"{module}（L{mine}）反向 import 了同层/上层：{upward}——"
        "remote/ 内部的边必须严格向下（见 tests/test_remote_dag.py 的分层账本）"
    )
    logic = sorted(
        m
        for m in module_project_imports(module, top_only=False)
        if m.split(".")[0] in {"trainer", "worker", "biz"}
    )
    orch = [m for m in logic if m.split(".")[0] == "trainer"]
    assert orch == [], (
        f"{module} 碰了编排态 `trainer`：{orch}——传输/落盘/作业层保持 L2-pure（延迟 import 也算一条边）；"
        "编排只许住 L4+ 的入口模块"
    )
    unlisted = sorted(
        m for m in logic if m.split(".")[0] == "biz" and m not in (allowed_biz or set())
    )
    assert unlisted == [], (
        f"{module} 碰了未登记的 `biz`：{unlisted}——纯逻辑是允许的向下边，但要在这里点名登记"
        "（延迟 import 也算一条边）"
    )
    if allowed_project_imports is None:
        return
    top = module_project_imports(module)
    extra = sorted(m for m in top if m not in allowed_project_imports)
    assert extra == [], f"{module} 顶层出现未登记的仓内依赖：{extra}"
