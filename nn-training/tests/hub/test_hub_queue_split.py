"""拆分的**契约守卫**：`_HubQueue` 的八个域混入永住 `hub/queue_*.py`（S4 第十五刀，2026-09-24）。

## 这一刀切了什么

`hub/server.py` 2072 → 889 行：`_HubQueue`（1033 行 / 76 个成员）按**域**拆成七个混入，
组合类住 `hub/queue.py`，只剩 docstring + 两个类常量 + `__init__`：

```
class _HubQueue(QueueScopeMixin, QueueAuthMixin, QueueClaimsMixin,
                QueueResumeMixin, QueueObserveMixin, QueueOfflineMixin, QueueStoreFaceMixin,
                _AuthGuard)
  queue_scope       课程表 · 归属路由 · 模式 · 停机达令 · worker 登记 · 自动发现三相
  queue_auth        鉴权面四覆写 + halt_workers 旧名的委派（本簇**继承** `_AuthGuard`）
  queue_claims      派发与认领：轮转挑选 · peek · 熔断告警 · 合法放弃 · 归属/停摆闸探针
  queue_resume      续跑锚点 · 离线段补传产物 · 课程路径
  queue_observe     观测面（只读）· job 路径解析 · 哨兵根 `_MISSING_ROOT` · 离线盘报名
  queue_offline     离线任务清单（发布端）· 课程级离线租约：认领 / 续租 / 释放
  queue_store_face  job 作用域门面：与 `_JobStore` 同名同签名的那批转发
```

> ★ 2026-09-25（并入 `origin/goal-nn`）：origin 侧新写的**离线任务清单 + 课程级离线租约**
> （`GET /offline/tasks`、`POST /offline/lease`、heartbeat / release 三端）在 origin 里住
> `_HubQueue` 的一个新域 ⇒ 本仓按同一刀法再切出**第八个混入** `queue_offline`
> （`QueueOfflineMixin`）。于是域成员从 75 涨到 91、同名门面从 31 涨到 33
> （`job_role` / `role_blocked` 是 store 上已有的两条，队列侧按同一「认领 → 转发」形状补上）。
>
> ★ 2026-10-03（plan/auto-offline-handoff）：`queue_offline` 再涨 **17** 个成员（派发状态
> 落盘 / pin / busy 闸 / 停摆告警）⇒ 域成员 91 → **108**、实现名 93 → **110**。
>
> ★ 2026-10-03（plan/auto-offline-handoff T6）：`queue_resume` 涨 **1** 个成员
> （`offline_results`，段末摘要按 run_id 读面）⇒ 域成员 **109**、实现名 **111**。
>
> ★ 2026-10-03（plan/switch-mode-drops-jobs T0）：`queue_offline` 再涨 **1** 个成员
> （`_drop_unsettled`，切模式撤单的收尾）⇒ 域成员 **110**、实现名 **112**。
>
> ★ 2026-10-08（M4b，plan/worker-type-dispatch-model）：**去模式收口** —— 删 14（`mode_of` /
> `offline_courses` / `set_mode` / `dispatch_effective_mode` / `pinned_of` / `authority_of` /
> `auto_handoff_allowed` / `is_runnable_offline` / `auto_eligible` / `_dispatch_disk_record` /
> `set_mode_pinned` / `_drop_unsettled` / `begin_auto_handoff` / `note_claim`）、增 3
> （`mode_ignored` / `course_open` / `begin_pending_export`）⇒ 域成员 **114**、实现名 **116**。
>
> ★ 2026-10-09（plan/dashboard-ppo-live-rows）：`queue_observe` 涨 **2** 个成员
> （`note_worker_prefetch` 的写入面 / `worker_prefetch_readout` 的读面——worker 软持有预取
> 状态上报，**纯观测**：只写一张 TTL 表，不进任何派发判据）⇒ 域成员 **118 → 120**、
> 实现名 **120 → 122**；状态表 +2（`_worker_prefetch` / `_pf_lock`）。
>
> ★ 2026-10-16（plan/component-error-registry §4.3-S3b）：`queue_observe` 再涨 **2** 个成员
> （`note_worker_error` 的写入面 / `worker_errors` 的读面 —— 云机错误上报的**中继 ring**，
> 纯观测：只写一张 TTL ring，不进任何派发判据）⇒ 域成员 **121 → 123**、实现名
> **123 → 125**；状态表 +2（`_worker_errors` / `_we_lock`）。

同一刀还把**两个组合类搬出自己的家**（这是本刀能成立的**使能缝**，不是顺手清洁）：第十四刀只搬了
`_JobStore` 的六个混入，组合类还在 `hub_server` 里；而 `queue_scope.add_course` 要**构造** store、
`_store_of` 要**注解**它，`hub/*` 又不得 import `hub_server`（成环）⇒
`_AuthGuard`/`is_loopback` → `hub/auth.py`、`_JobStore` → `hub/store.py`。

## 为什么是「混入」而不是「协作对象」（与第十四刀同源）

1. **一把锁是类的不变式**：`_lock` 有 5 个直接读者（`_serves_course` / `active_worker_count` /
   `claim_job` / `claim_next` / `note_worker`），它就是 `_AuthGuard.__init__` 建的那把。
   协作对象各持一把锁 = **换语义**；
2. **跨域互调是常态**：`claim_next` → `discover` / `_serves_course` /
   `active_worker_count` / `_announce_freeze`；`queue_state` → `halt_of` /
   `active_courses` / `all_halted` / `active_worker_count`；
   `resume_anchor` → `resume_sources`…混入把它们留在 `self.X` 上 ⇒ **零 seam**；
3. **tests 直读私有状态**（`hub._stores` / `._order` / `._halts` / `._locate_cache` /
   `._workers`，多处断言）——协作对象会让这些**全部改路**；混入是同一个对象 ⇒ **一行测试都不用改**。

## 本文件钉住的东西

1. **定义唯一**：120 个域成员各住一家，`_HubQueue` 不得再定义任何一个（组合类只组合）；
2. **接线正确**：`_HubQueue.X is Mixin.X`（同一函数对象）+ MRO 逐项 + 类常量经 MRO 可达；
3. **★ 门面契约**（`queue_store_face` 那一簇的**存在理由**）：与 `_JobStore` 同名的方法
   **逐参数对账**——30 个完全一致 + 3 个只多一个前置 `course`（课程寻址），且这份名单是**闭集**；
4. **状态归属唯一**：22 个字段的**写者集合**逐字段对账（含下标/原地变更三种写法）；
5. **带值声明只有一处**（组合类 `__init__`）+ `QueuePeer` 是**纯声明**（方法体全是 `...`）且
   与真实现逐参数一致；
6. **依赖方向**：八个混入彼此**零 import**、账本层号关系、`queue_resume` 的 `rl` 引用是**延迟**的；
7. **★ 功能性**：真的建一个 hub 跑一遍跨域链路（登记课程 → 发现 → peek/claim → 观测 → 门面），
   并证明**连最外层的门面也在同一把锁下**。
"""

from __future__ import annotations

import ast
import inspect
import sys
import textwrap
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import hub.queue_auth as auth_mix
import hub.queue_claims as claims_mix
import hub.queue_observe as observe_mix
import hub.queue_offline as offline_mix
import hub.queue_peer as peer_mod
import hub.queue_resume as resume_mix
import hub.queue_scope as scope_mix
import hub.queue_store_face as face_mix
import hub.store as store_mod
from hub import server as hs
from hub.queue import _HubQueue, make_hub_queue
from hub.store import _JobStore, make_job_store
from hub.store_leases import LeaseSpec
from tests.helpers import remote_dag as dag

NN_ROOT = ROOT
HUB_DIR = NN_ROOT / "hub"
HUB_SERVER = NN_ROOT / "hub" / "server.py"
#: 引导链的家（S4 第十六刀）：`main` 的 argparse 缺省值用到的那个常量住这里。
BOOT = HUB_DIR / "boot.py"
QUEUE_MOD = HUB_DIR / "queue.py"

#: 域 -> （混入类, 该域实现的成员）。八个域的并集**恰好**是拆分前 `_HubQueue` 的 91 个域成员
#: （第 92 个是组合类的 `__init__`）。
DOMAINS: dict[str, tuple[type, tuple[str, ...]]] = {
    "queue_auth": (
        auth_mix.QueueAuthMixin,
        (
            "halt_workers",
            "auth_failure",
            "auth_success",
            "is_blocked",
            "blocked_remaining",
            # 2026-11-18（G5）：D9 闭锁的只读快照（与鉴权四则同一条「单课程借 store」岔路）。
            "auth_state",
        ),
    ),
    "queue_claims": (
        claims_mix.QueueClaimsMixin,
        (
            "claim_next",
            "_announce_freeze",
            "claimable_job_ids",
            "claim",
            "peek_jobs",
            # 2026-11-07（plan/dead-lease-sweep）：`peek_jobs` 每轮顺手清扫死租约。
            "sweep_dead_leases",
            "_manifest_summary",
            "claim_job",
            "priority_view",
            "abandon",
            "job_role",
            "job_kind",
            # 2026-10-17（plan/export-must-not-cancel-live-job §5）：账本净态的 hub 侧同名转发——
            # `/jobs/{id}/status` 靠它与派发池同源（事故：池说「不可派」、status 说 pending）。
            "ledger_net_state",
            "role_blocked",
            # ★M5（Q5）：drain 互斥——「谁在带课 hold / 谁在跑 BC」的全视图只有 hub 层有
            # （store 只看得到自己那门课），而三个拉活面都要它 ⇒ 判据住本簇。
            "worker_holds",
            "worker_bc_drain",
            "_drain_blocked",
            # 2026-11-12：dashboard 的人工「解除 BC 独占」口（删课程级锁文件）。
            "clear_bc_exclusive",
        ),
    ),
    "queue_resume": (
        resume_mix.QueueResumeMixin,
        (
            "traj_root",
            "course_dir",
            "resume_sources",
            "merge_eval_rows",
            "resume_anchor",
            "task_pack_path",
            "offline_progress",
            "offline_results",
            "locate_offline_course",
            "store_offline_artifact",
            "store_offline_result",
            # 2026-10-23（`plan/offline-deliver-full-and-gaps` §3.4）：+1 —— 只带统计的补传
            # （没有权重那一半；抖动期 / `anchors` 档漏轮的唯一上行通路）。
            "store_offline_metrics",
        ),
    ),
    "queue_observe": (
        observe_mix.QueueObserveMixin,
        (
            "queue_state",
            "_job_dir",
            "job_root_of",
            "shared_code_zip",
            # 2026-11-23：`GET /ts_code` 的取件口（采样节点在 git 拉不动时 bootstrap）。
            "shared_ts_code_zip",
            "epoch_of",
            "job_status",
            "job_priority_of",
            "reclaims",
            "frozen_info",
            "consume_freeze_announcement",
            "unfreeze",
            # 2026-10-11（plan/aborted-course-revival W7）：单 job 定向作废的门面转发。
            "cancel_job",
            "frozen_jobs",
            "lease_expires_in",
            "last_heartbeat_ago",
            "note_offline_disk",
            "offline_disk_readout",
            # worker 预取状态上报的写面与读面（2026-10-09，plan/dashboard-ppo-live-rows）：
            # 写入面只碰 `_worker_prefetch`（纯观测），读面做 TTL 过滤 + jid→(course, it) 解析。
            "note_worker_prefetch",
            "worker_prefetch_readout",
            # 云机错误上报的中继面（2026-10-16，plan/component-error-registry §4.3-S3b）：
            # 写入面只碰 `_worker_errors`（纯观测 ring），读面做 TTL 过滤 + 增量游标。
            "note_worker_error",
            "worker_errors",
            # 2026-10-17（plan/hub-server-memory-slim L3）：常驻表规模读数（`/admin/mem`）。
            "mem_readout",
        ),
    ),
    "queue_offline": (
        offline_mix.QueueOfflineMixin,
        (
            "offline_task_courses",
            "offline_tasks",
            # 2026-11-23（P0-2 存量）：`offline_tasks`(197) 按「一门课怎么读 / 怎么判 / 怎么成型」
            # 拆成三段（engineering §330）。三个都是**私有**接缝，但混入的实现名一律登记：
            # 同名跨域才会让 MRO 顺序变成语义，这是本清单存在的理由。
            "_offline_view",
            "_offline_state",
            "_offline_row",
            "_lease_rec",
            "_lease_rec_locked",
            "offline_lease",
            "holder_info",
            "_holder_info_locked",
            "claim_offline",
            "_lease_pub",
            "heartbeat_offline",
            "progress_offline",
            "release_offline",
            "offline_leases",
            # 自主任务清单与派发状态（2026-10-03 起；★M4b：去模式的收口）
            "_dispatch_path",
            "dispatch_record",
            "_dispatch_load",
            "_dispatch_update",
            # 2026-10-21（plan/offline-deliver-stall §2.3）：恢复宽限的**代次水位**要在
            # `_dispatch_load`（锁内）落盘，而 `Lock` 不可重入 ⇒ 把原子写拆成无锁内核。
            "_dispatch_write",
            # 开课标记的唯一公开读面（停课 = 唯一 opt-out；claim/清单/停滞三处同源）。
            "course_open",
            "_marker_exists",
            "revoke_offline_lease",
            # claim 无包的软态写入（Q1：不建 hold、不占闸、不翻模式）。
            "begin_pending_export",
            "note_release",
            "note_offline_completed",
            "completion_blocked",
            "_busy_locked",
            "busy_reason",
            "open_time_of",
            "offline_stalled",
            # 接管（hold）的新面（2026-10-07，plan/worker-type-dispatch-model §3-M1a）
            "note_hold",
            "note_progress",
            "note_pending_export",
            "hold_of",
            "pending_export_of",
            # P1-1 的判据（2026-10-07，M1b）：补传能不能推进活动起点
            "offline_advance_ok",
        ),
    ),
    "queue_store_face": (
        face_mix.QueueStoreFaceMixin,
        (
            "start_job",
            "set_ready",
            "heartbeat",
            "release",
            "result_token_ok",
            "store_result",
            "store_job_failure",
            "job_failure",
            "get_result",
            "mark_completed",
            "record_payload_sent",
            "record_result_recv",
            "record_push_wire",
            "wire_stats",
            "store_bc_epoch",
            "get_bc_resume",
            # 2026-11-05（#12）：按 epoch 取不可变权重快照的门面转发。
            "get_bc_epoch_weights",
            "get_bc_metrics",
            "append_ledger",
        ),
    ),
}
DOMAIN_METHODS = tuple(m for _, (_, ms) in DOMAINS.items() for m in ms)
MIXIN_CLASSES = tuple(cls for cls, _ in DOMAINS.values())

#: B7-S2：`queue_scope` 从混入切成 `QueueScope` 协作者（26 个方法，组合类留 26 个转发）。
#: 它不再是基类，但仍要逐个核签名 / 核转发 / 核状态写者。
SCOPE_METHODS = (
    "halt_of",
    "all_halted",
    "halt_if_idle",
    "maybe_halt_when_idle",
    "_work_left",
    "set_halt",
    "add_course",
    "_adopt_solo",
    "_registry",
    "note_worker",
    "worker_registry",
    "active_worker_count",
    "courses",
    "course_of",
    "course_store",
    "_store_of",
    "mode_ignored",
    "active_courses",
    "_sync_hold",
    "_note_ambiguous",
    "ambiguous_jids",
    "drop_course",
    "discover",
    "_serves_course",
    "_course_dir_live",
    "_drop_dead_courses",
)

#: 组合类自己留的（进程级 + 构造 + B7-P3 的 10 条状态转发属性）。
OWN_METHODS = (
    "__init__",
    "_stores",
    "_order",
    "_solo",
    "_cursor",
    "_locate_cache",
    "_ambiguous",
    "_workers",
    "_halt_default",
    "_halts",
    "_halt_when_idle",
    "_peeked",
    "_dispatch",
    "_dispatch_lock",
    "_leases",
    "_lease_lock",
    "_offline_disks",
    "_disk_lock",
    "_worker_prefetch",
    "_pf_lock",
    "_worker_errors",
    "_we_lock",
    *SCOPE_METHODS,
)
#: 组合类里那个「形参缺省值要在类体作用域解析」的别名（`__init__` 因此逐字节不动）。
OWN_CONSTS = ("BC_EPOCH_BODY_MAX", "DISCOVER_FRESH_SEC", "DISCOVER_SCAN_MIN_SEC")

#: ★ 门面契约：与 `_JobStore` 同名的方法**逐参数完全一致**的那批（`inspect.signature` 对账）。
#: 前五个是鉴权面（`_JobStore` 经 `_AuthGuard` 继承，`_HubQueue` 覆写后转发）——所以它们也在
#: 这份名单里：门面不只是 `queue_store_face` 那一簇，而是**整个 `_HubQueue` 的对外承诺**。
FACADE_SAME_SIG = (
    "_job_dir",
    "auth_failure",
    "auth_state",
    "auth_success",
    "blocked_remaining",
    # 2026-10-11（plan/aborted-course-revival W7）：单 job 定向作废的门面转发
    # （签名与 `_JobStore.cancel_job` 逐参数一致 ⇒ 进同名闭集）。
    "cancel_job",
    "claim",
    "consume_freeze_announcement",
    "frozen_info",
    "get_bc_metrics",
    "get_bc_resume",
    # 2026-11-05（#12）：`GET /jobs/{id}/epoch-weights/{epoch}` 的门面（与 store 逐参数一致）。
    "get_bc_epoch_weights",
    "get_result",
    "heartbeat",
    "is_blocked",
    "job_failure",
    "job_kind",
    "job_role",
    # 2026-10-17（plan/export-must-not-cancel-live-job §5）：与 `_JobStore.ledger_net_state`
    # 逐参数一致的门面转发（status 与池同源的读面）。
    "ledger_net_state",
    "mark_completed",
    "note_worker",
    "reclaims",
    "record_payload_sent",
    "record_push_wire",
    "record_result_recv",
    "release",
    "role_blocked",
    "result_token_ok",
    "set_ready",
    "start_job",
    "store_bc_epoch",
    "store_job_failure",
    "store_result",
    "unfreeze",
    "wire_stats",
)

#: ★ 门面契约的**例外三条**：同名，但多一个**前置 `course`**。理由：store 是**每课程一份**
#: （`store_offline_*` 与 `claimable_job_ids` 都作用在某一门课上），而队列要**跨课程寻址**，
#: 所以队列侧先收课程名再转发。名字照旧、语义只多一层寻址 —— 这三条是本刀明确**不**统一的。
FACADE_COURSE_EXTRA = (
    "claimable_job_ids",
    "store_offline_artifact",
    "store_offline_result",
    # 2026-10-23（`plan/offline-deliver-full-and-gaps` §3.4）：只带统计的补传（门面多一个 course）。
    "store_offline_metrics",
)

#: ★ 门面的**改名**转发（同名承诺在 store 侧名字不同）。`abandon` 是唯一一条。
FACADE_RENAMED = {"abandon": "abandon_job"}

#: ★ 同名面里**不是转发门面**的那一条：`note_worker`。队列自己**就是**登记表的拥有者
#: （`_registry()` 在单课程时取出 store 的 `_workers`、多课程时用自己的）—— 它不把活交给
#: store，而是直接写生效的那张表。签名与 `_JobStore.note_worker` 相同是因为两边的目标
#: 是**同一份进程级状态**（多课程单 hub 下共享）。这条例外单独写明，不让名单暗示它也是转发。
FACADE_OWN = ("note_worker",)

#: 两个鉴权字段的声明点不在组合类体里：它们在 `hub/auth.py::_AuthGuard.__init__`（`_HubQueue.__init__`
#: 末尾调它 —— 这是**同一个对象**的两段 `__init__`，不是两个对象）。
AUTH_GUARD_FIELDS = frozenset({"_auth_blocked_until", "_auth_fail"})

#: B7-P3：两张状态表搬进协作者；组合类只保留同名转发属性（getter + setter）。
COURSE_TABLE_FIELDS = frozenset(
    {"_stores", "_order", "_solo", "_cursor", "_locate_cache", "_ambiguous"}
)
BOARD_FIELDS = frozenset({"_workers", "_halt_default", "_halts", "_halt_when_idle"})
DISPATCH_FIELDS = frozenset(
    {
        "_peeked",
        "_dispatch",
        "_dispatch_lock",
        "_leases",
        "_lease_lock",
        "_offline_disks",
        "_disk_lock",
        "_worker_prefetch",
        "_pf_lock",
        "_worker_errors",
        "_we_lock",
    }
)

#: 状态归属表：字段 -> 写它的方法集合（**三种写法都算**：`self.X = …` / `self.X[k] = …` /
#: `self.X.append(...)`）。这条是「状态声明分散到七个模块之后，谁动它」的唯一对账面。
STATE_WRITERS: dict[str, frozenset[str]] = {
    "_auth_blocked_until": frozenset({"_adopt_solo"}),
    "_auth_fail": frozenset({"_adopt_solo"}),
    # 2026-10-17（L3）：`drop_course` 摘课时要把四个旁表一起清（`_cursor` 若指向被摘的课，
    # 下一个轮转起点就是个空壳）⇒ 它是第五个写者。
    # B7-P3：10 个搬进协作者的字段不再由组合类 `__init__` 赋值（协作者自己的构造负责）。
    "_cursor": frozenset({"claim_job", "claim_next", "drop_course"}),
    "course_table": frozenset({"__init__"}),
    "board": frozenset({"__init__"}),
    "dispatch": frozenset({"__init__"}),
    # B7-S2：组合类只声明 `self.scope`；scope 自己不再持有状态字段。
    "scope": frozenset({"__init__"}),
    "_discover_fresh": frozenset({"__init__"}),
    "_discover_last": frozenset({"__init__", "discover"}),
    "_sweep_at": frozenset({"__init__", "sweep_dead_leases"}),
    "_discover_root": frozenset({"__init__"}),
    "_halt_default": frozenset({"_adopt_solo", "set_halt"}),
    "_halts": frozenset({"set_halt", "drop_course"}),
    #: 2026-11-12（干完才停）：被别家活儿挡住时置门闩，空闲取活那一拍重评（`set_halt` 清）。
    "_halt_when_idle": frozenset({"halt_if_idle", "maybe_halt_when_idle", "set_halt"}),
    "_locate_cache": frozenset({"course_of", "drop_course"}),
    #: ★M4b：模式表 `_modes` 随「课程无模式」删除；只剩启动参数的模式段标记（只读）。
    "_mode_ignored": frozenset({"__init__"}),
    #: 派发状态（课程 → 记录）：`dispatch_record` 首次载入时就地缓存（写），`_dispatch_update` 改，
    #: `note_progress` 的**节流腿**也在内存里就地改（落盘才走 `_dispatch_update`——节流基准
    #: 只认盘上那份的 `updated_at`）。
    "_dispatch": frozenset({"dispatch_record", "_dispatch_update", "note_progress"}),
    "_no_marker_warned": frozenset({"__init__", "_serves_course", "drop_course"}),
    "_leases": frozenset(
        {
            "_lease_rec_locked",
            "claim_offline",
            "heartbeat_offline",
            "progress_offline",
            "release_offline",
            "revoke_offline_lease",
        }
    ),
    "_now": frozenset({"__init__"}),
    "_offline_disks": frozenset({"note_offline_disk"}),
    #: worker 预取状态上报（2026-10-09，plan/dashboard-ppo-live-rows）：唯一写者是写入面
    #: （`note_worker_prefetch` 整体换记录），锁只被 `__init__` 建。
    "_worker_prefetch": frozenset({"note_worker_prefetch"}),
    #: 云机错误上报的中继 ring（2026-10-16，plan/component-error-registry §4.3-S3b）：唯一写者
    #: 是写入面（`note_worker_error` 追加 + 两条闸的剔除），锁只被 `__init__` 建。
    "_worker_errors": frozenset({"note_worker_error"}),
    "_order": frozenset({"add_course", "drop_course"}),
    #: 多课程预取窗口（2026-10-02，plan/course-pill-precision §4.1）：写点只有启动与 peek。
    "_peeked": frozenset({"peek_jobs", "drop_course"}),
    "_solo": frozenset({"_adopt_solo"}),
    "_stores": frozenset({"add_course", "drop_course"}),
    "_workers": frozenset({"_adopt_solo"}),
    "_ambiguous": frozenset({"_note_ambiguous"}),
}

#: 八个混入 + 声明面允许的仓内依赖（多一个就说明又搬漏/搬多了）。
#: `queue_resume` 不在表里：它有一处**延迟** `rl` 引用（见 `test_only_resume_touches_rl`）。
ALLOWED_IMPORTS = {
    # ★M1b：`queue_scope` 多一个向下依赖 —— `hub.task_pack.hold_progress_at`（推 hold 镜像时
    # 取进度锚；判据源与 `queue_offline` 同一份，不另抄一个「进度怎么读」）。
    # 2026-11-14（python.refactor.md §P0-6）：四个混入的行日志改走 `common.logutil`
    # （`[HH:MM:SS] [tag] msg` 的唯一实现）；它是 stdlib-only 的 L0 格式模块 ⇒ 层号不变。
    "hub.queue_scope": {
        "common.logutil",
        "common.protocol",
        "hub.store",
        "hub.task_pack",
    },
    "hub.queue_auth": {
        "hub.auth",
        "hub.queue_peer",
        "hub.store",
    },
    "hub.queue_claims": {
        "common.logutil",
        "common.protocol",
        "hub.queue_peer",
        "hub.store",
        "hub.store_leases",
    },
    "hub.queue_observe": {
        "common.protocol",
        "hub.queue_peer",
        "hub.store",
        # 离线盘读数的两个窗口常量住 `hub/task_pack.py`（与 `hub.offline` 共用同一份口径）
        "hub.task_pack",
        # 2026-10-10（plan/cluster-code-snapshot）：共享 `/code` 的取件口改为「集群代码
        # 快照优先」（同一个 hub 上代码只有一份），快照模块住在 `remote/`（L3，向下）。
        "remote.code_snapshot",
    },
    "hub.queue_offline": {
        "common.logutil",
        "common.protocol",
        "hub.queue_peer",
        "hub.store",
        "hub.task_pack",
        # 2026-11-13：BC 判据的课程目录必须与归档/控制台同一份（`hub.store_offline`
        # 的 `CURRICULA_DIR`）——旧实现按 `<discover_root>/../curricula` 推导，控制台起的
        # hub（`--traj-root <repo>/tmp`）下永远不存在，BC 课会被判成 RL。
        "hub.store_offline",
    },
    "hub.queue_store_face": {"hub.queue_peer", "hub.store"},
    "hub.queue_peer": {"common.protocol", "hub.store_leases"},
}


def _tree(path: Path) -> ast.Module:
    return ast.parse(path.read_text(encoding="utf-8"))


def _cls(tree: ast.Module, name: str) -> ast.ClassDef:
    return next(n for n in ast.walk(tree) if isinstance(n, ast.ClassDef) and n.name == name)


def _own_defs(path: Path, cls_name: str) -> set[str]:
    """类体内**自己定义**的方法名（不看裸注解：注解不产生 `__dict__` 条目）。"""
    return {n.name for n in _cls(_tree(path), cls_name).body if isinstance(n, ast.FunctionDef)}


def _own_consts(path: Path, cls_name: str, *, valued: bool = True) -> set[str]:
    """类体里的类级赋值名（`valued=False` 时连裸注解一起收）。"""
    out: set[str] = set()
    for n in _cls(_tree(path), cls_name).body:
        if isinstance(n, ast.Assign):
            out |= {t.id for t in n.targets if isinstance(t, ast.Name)}
        elif isinstance(n, ast.AnnAssign) and (n.value is not None or not valued):
            assert isinstance(n.target, ast.Name)
            out.add(n.target.id)
    return out


_MUTATORS = frozenset(
    {"append", "extend", "clear", "pop", "update", "add", "discard", "remove", "setdefault"}
)


def _self_attr(node: ast.AST) -> str | None:
    """`self.X` / `self.hub.X` → "X"（读取 / 赋值 / 下标 / 方法宿主四种形态都认）。

    B7-S2：`QueueScope` 协作者经 `self.hub._stores` 读写组合类状态；对它来说，这两
    种形态是**同一格**，所以写者表 / store 取用表不必分两套。
    """
    if not isinstance(node, ast.Attribute):
        return None
    if isinstance(node.value, ast.Name) and node.value.id == "self":
        return node.attr
    if (
        isinstance(node.value, ast.Attribute)
        and node.value.attr == "hub"
        and isinstance(node.value.value, ast.Name)
        and node.value.value.id == "self"
    ):
        return node.attr
    return None


def _writers(path: Path, cls_name: str) -> dict[str, set[str]]:
    """类里每个方法**写**了哪些 `self.X` —— 三种写法都算（这是本文件第 ④ 节的核心判据）。"""
    out: dict[str, set[str]] = {}
    for m in _cls(_tree(path), cls_name).body:
        if not isinstance(m, ast.FunctionDef):
            continue
        for sub in ast.walk(m):
            attr: str | None = None
            if isinstance(sub, ast.Attribute) and isinstance(sub.ctx, ast.Store):
                attr = _self_attr(sub)
            elif isinstance(sub, ast.Subscript) and isinstance(sub.ctx, (ast.Store, ast.Del)):
                attr = _self_attr(sub.value)
            elif (
                isinstance(sub, ast.Call)
                and isinstance(sub.func, ast.Attribute)
                and sub.func.attr in _MUTATORS
            ):
                attr = _self_attr(sub.func.value)
            if attr:
                out.setdefault(attr, set()).add(m.name)
    return out


# ───────────────────── ① 定义唯一 ─────────────────────


def test_every_domain_method_lives_in_exactly_one_mixin() -> None:
    """域成员各住一家；`_HubQueue` 不得再定义任何一个（组合类只组合）。"""
    # 域成员**不重名**（`halt_workers` 是属性对，一个名字两个 FunctionDef）；
    # 2026-10-07（M1a）新增 5 个：note_hold / note_progress / note_pending_export / hold_of /
    # pending_export_of；2026-10-07（M1b）再 +3：progress_offline（进度打点）与两个**无锁内核**
    # `_lease_rec_locked` / `_holder_info_locked`（busy 闸按 worker 判 ⇒ 要在 `_lease_lock`
    # 临界区里读持有面，而 Lock 不可重入——内核拆出来才不死锁）。
    # 2026-10-07（M1b 收尾）再 +2：`offline_advance_ok`（P1-1 的 advance 门，与 hold 判据同住）
    # 与 `_sync_hold`（queue_scope：把 hold 推给 store，供派发闸读）；★M1c −1：`_sync_parked`
    # 随 `parked` 一起退役。
    # ★M4b（课程无模式）：−14 删（`mode_of` / `offline_courses` / `set_mode` /
    # `dispatch_effective_mode` / `pinned_of` / `authority_of` / `auto_handoff_allowed` /
    # `is_runnable_offline` / `auto_eligible` / `_dispatch_disk_record` / `set_mode_pinned` /
    # `_drop_unsettled` / `begin_auto_handoff` / `note_claim`）；+3 增（`mode_ignored` /
    # `course_open` / `begin_pending_export`）⇒ 114。
    # ★M5（Q5）：+4（`job_kind` 的 hub 转发 / `worker_holds` / `worker_bc_drain` /
    # `_drain_blocked`——drain 互斥的两半都要全课程视图）⇒ 114 + 4；
    # 2026-10-11 W7（plan/aborted-course-revival）：+1（`cancel_job` 门面转发）⇒ 121。
    # 2026-10-16（plan/component-error-registry §4.3-S3b）：+2（`note_worker_error` /
    # `worker_errors` —— 云机错误上报的中继 ring 的写面与读面）⇒ 123。
    # 2026-10-17（plan/hub-server-memory-slim L3）：+3（`mem_readout` / `drop_course` /
    # `_drop_dead_courses`）⇒ 124。
    # 2026-10-17（plan/export-must-not-cancel-live-job §5）：+1（`ledger_net_state` 的 hub 转发
    # ——`/jobs/{id}/status` 认账本净态，status 与派发池从此同源）⇒ 127。
    # 2026-10-21（plan/offline-deliver-stall §2.3）：+1（`_dispatch_write`）⇒ 128。
    # 2026-10-23（plan/offline-deliver-full-and-gaps §3.4）：+1（`store_offline_metrics`）⇒ 129。
    # 2026-11-07（plan/dead-lease-sweep）：+1（`sweep_dead_leases`：周期清扫死租约）⇒ 130。
    # 2026-11-12：+1（`clear_bc_exclusive`：dashboard 的人工「解除 BC 独占」口）⇒ 135。
    # 2026-11-18（G5）：+1（`auth_state`：D9 闭锁的只读快照）⇒ 136；再 +1（`course_store`）⇒ 137。
    # B7-S2：`queue_scope` 的 26 个方法切成协作者 ⇒ 混入方法 138 → 112。
    # 2026-11-23：+1（`shared_ts_code_zip`：`GET /ts_code` 的共享取件口）⇒ 113。
    # 2026-11-23：+3（`_offline_view` / `_offline_state` / `_offline_row`：`offline_tasks`
    # 197 → 34 行时切出的三段私有接缝）⇒ 116。
    assert len(DOMAIN_METHODS) == len(set(DOMAIN_METHODS)) == 116, len(DOMAIN_METHODS)
    seen: dict[str, str] = {}
    for domain, (cls, methods) in DOMAINS.items():
        defined = _own_defs(HUB_DIR / f"{domain}.py", cls.__name__)
        # `halt_workers` 是属性对（getter + setter）⇒ 定义名比方法名多一个。
        missing = sorted(set(methods) - defined)
        assert missing == [], f"{domain}.py 少了 {missing}"
        for m in set(methods):
            assert m not in seen, f"{m} 同时住 {seen[m]} 与 {domain}（实现不唯一）"
            seen[m] = domain
    assert len(seen) == 116, len(seen)

    own = _own_defs(QUEUE_MOD, "_HubQueue")
    assert sorted(own) == sorted(OWN_METHODS), (
        f"组合类又定义了自己的方法：{sorted(set(own) - set(OWN_METHODS))}"
    )
    # 反向：整个类不得再在 hub_server 里出现（定义唯一是双向的），一个成员也不行。
    assert not any(
        isinstance(n, ast.ClassDef) and n.name == "_HubQueue" for n in _tree(HUB_SERVER).body
    ), "hub_server 又定义了一份 _HubQueue"
    # 结构判据（2026-11-01）：数「host 里还有没有同名实现」，不是数源码文本。
    # 子串只能证明「某种写法不存在」（`def m(` 跨行、带装饰器、缩进不同都照样是搬漏），
    # 而 AST 直接看定义表——同一条契约，换成抓得住真回归的写法。
    host_defs = {
        n.name
        for n in ast.walk(ast.parse(HUB_SERVER.read_text(encoding="utf-8")))
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
    }
    leaked = sorted(set(DOMAIN_METHODS) & host_defs)
    assert leaked == [], f"hub_server 里还有 _HubQueue::{leaked} 的实现（搬漏）"


def test_the_eight_mixins_do_not_share_any_realized_name() -> None:
    """八个混入的**实现名**（方法 + 类常量）两两不交（同名才会让 MRO 顺序变成语义）。"""
    seen: dict[str, str] = {}
    for domain, (cls, _) in DOMAINS.items():
        path = HUB_DIR / f"{domain}.py"
        realized = _own_defs(path, cls.__name__) | _own_consts(path, cls.__name__)
        for name in realized:
            assert seen.get(name, domain) == domain, f"{name} 同时住 {seen[name]} 与 {domain}"
            seen[name] = domain
    # 120 个域成员名 + 两个发现类常量（`halt_workers` 的 setter 与 getter 同名，不另算一项）；
    # 2026-10-11 W7：域成员名 120→121（`cancel_job`），故此刻不清点总数（见上一测的断言）。
    # B7-S2：发现两常量随 `queue_scope` 搬进协作者，不再由任何混入定义。
    expect = set(DOMAIN_METHODS)
    assert len(seen) == len(expect) and set(seen) == expect, (len(seen), sorted(set(seen) ^ expect))


# ───────────────────── ② 接线正确 ─────────────────────


def test_the_composed_class_is_wired_to_the_mixins_by_object_identity() -> None:
    """★ 对象级证明：混入 `is` 同一函数；scope 是**转发壳**（实现住协作者）。"""
    for domain, (cls, methods) in DOMAINS.items():
        for m in methods:
            assert getattr(_HubQueue, m) is getattr(cls, m), f"{domain}::{m} 没接上 _HubQueue"
    for m in SCOPE_METHODS:
        assert callable(getattr(_HubQueue, m)), f"QueueScope::{m} 没有转发壳"
        assert callable(getattr(scope_mix.QueueScope, m)), f"QueueScope 少了 {m}"


def test_the_mro_is_exactly_the_declared_order() -> None:
    """MRO 逐项对账。**顺序是语义**：同名时靠前者赢，所以按「越底层越靠后」排。

    `QueuePeer` / `Protocol` / `Generic` 出现在 `_AuthGuard` 之后是必然的：八个混入都继承
    那个 Protocol（共同声明面）。
    """
    assert [c.__name__ for c in _HubQueue.__mro__] == [
        "_HubQueue",
        *[cls.__name__ for cls, _ in DOMAINS.values()],
        "_AuthGuard",
        "QueuePeer",
        "Protocol",
        "Generic",
        "object",
    ]
    # B7-S2：`QueueScope` 不是基类（组合类只持有 `self.scope`），bases 表已隐含这一点。
    assert _HubQueue.__bases__ == (*MIXIN_CLASSES, hs._AuthGuard)


def test_queue_auth_inherits_the_guard_so_its_unbound_calls_type_check() -> None:
    """`queue_auth` 是本刀唯一一个**继承** `_AuthGuard` 的混入。

    理由是可执行的：它的四个覆写要调 `_AuthGuard.auth_failure(self, …)` 这种**未绑定**写法
    （显式点名要哪一份实现，不走 MRO），而 `self` 必须真是个 `_AuthGuard` 才过得了 mypy。
    """
    assert auth_mix.QueueAuthMixin.__bases__ == (hs._AuthGuard, peer_mod.QueuePeer)
    for m in ("auth_failure", "auth_success", "is_blocked", "blocked_remaining"):
        assert _calls_guard_with_self(getattr(auth_mix.QueueAuthMixin, m), m), (
            f"{m} 不再点名 `_AuthGuard` 的那一份实现（未绑定调用才是契约）"
        )
    # `_HubQueue.__init__` 仍显式调 `_AuthGuard.__init__`（`_lock` 与 `_now` 的唯一来源）。
    assert _calls_guard_with_self(_HubQueue.__init__, "__init__"), (
        "_HubQueue.__init__ 没调 `_AuthGuard.__init__(self, now_fn)`（锁/时钟的唯一来源）"
    )


def test_class_constants_are_reachable_through_the_mro() -> None:
    """类常量随簇搬走，但**名字是契约**（`hub.DISCOVER_FRESH_SEC` / `hub.BC_EPOCH_BODY_MAX`）。"""
    assert _HubQueue.DISCOVER_FRESH_SEC == scope_mix.QueueScope.DISCOVER_FRESH_SEC == 3600.0
    assert _HubQueue.DISCOVER_SCAN_MIN_SEC == scope_mix.QueueScope.DISCOVER_SCAN_MIN_SEC == 2.0
    assert _HubQueue.BC_EPOCH_BODY_MAX == _JobStore.BC_EPOCH_BODY_MAX == 4 * 1024 * 1024
    assert set(OWN_CONSTS) <= _own_consts(QUEUE_MOD, "_HubQueue")


# ────────────── ③ ★ 门面契约（`queue_store_face` 那一簇的存在理由） ──────────────
#
# `_HubQueue` 的类 docstring 写着「对外的 job 作用域方法与 `_JobStore` **同名同签名**」。
# 下面三条把这句话变成**可执行断言**——而不是一句随人漂的承诺。
#
# 侦察时逐条量了 33 个同名方法，分三档（名单写死在文件头，**闭集**）：
#   * 30 个逐参数完全一致（`FACADE_SAME_SIG`）；
#   * 3 个只多一个前置 `course`（`FACADE_COURSE_EXTRA`：store 是每课程一份，队列要跨课程寻址）；
#   * `abandon` 在 store 侧叫 `abandon_job`（`FACADE_RENAMED`）。
# 换出去、或漏接一条，下面立刻红。


def _params(fn: object) -> list[tuple[str, str, str]]:
    """签名的可比形状：`(参数名, 参数种类, 默认值)` 三元组列表。"""
    sig = inspect.signature(fn)  # type: ignore[arg-type]
    return [
        (
            p.name,
            p.kind.name,
            "<req>" if p.default is inspect.Parameter.empty else repr(p.default),
        )
        for p in sig.parameters.values()
    ]


def _callable_names(cls: type) -> set[str]:
    return {n for n in dir(cls) if not n.startswith("__") and callable(getattr(cls, n))}


def _calls_guard_with_self(fn: object, name: str) -> bool:
    """`fn` 里有没有一次 `_AuthGuard.<name>(self, ...)` 调用——AST 判据，不是源码文本。

    为什么不吃文本（2026-11-01）：`f"_AuthGuard.{m}(self" in src` 只证明「某种写法存在」，
    `self` 改名、参数换行、加注解都照样绿；反过来 `guard = _AuthGuard; guard.m(self)`
    这种等价写法会误红。AST 直接钉住「未绑定调用」这个契约本身。
    """
    tree = ast.parse(textwrap.dedent(inspect.getsource(fn)))  # type: ignore[arg-type]
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        callee = node.func
        if not (isinstance(callee, ast.Attribute) and callee.attr == name):
            continue
        owner = callee.value
        if not (isinstance(owner, ast.Name) and owner.id == "_AuthGuard"):
            continue
        if node.args and isinstance(node.args[0], ast.Name) and node.args[0].id == "self":
            return True
    return False


def _defined_names(path: Path) -> set[str]:
    """模块里定义/赋值的名字（顶层与 `if`/`try` 分支都算）——判据是 AST，不是源码文本。"""
    names: set[str] = set()
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, ast.Assign):
            names.update(t.id for t in node.targets if isinstance(t, ast.Name))
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            names.add(node.target.id)
    return names


def test_the_same_name_surface_is_exactly_the_declared_closed_set() -> None:
    """★ 同名面是**闭集**：换出去一条（或新冒出来一条）立刻红。"""
    common = _callable_names(_JobStore) & _callable_names(_HubQueue)
    declared = set(FACADE_SAME_SIG) | set(FACADE_COURSE_EXTRA)
    assert common == declared, (
        f"门面名单漂了：新增 {sorted(common - declared)}，消失 {sorted(declared - common)}"
    )
    # ★M5：33 → 34（`job_kind` 的 hub 转发：push 腿的备份过滤要读它）
    # 2026-10-11 W7：34 → 35（`cancel_job` 的门面转发：单 job 定向作废）
    # 2026-10-17（plan/export-must-not-cancel-live-job §5）：35 → 36（`ledger_net_state`
    # ——账本净态的读面；`/jobs/{id}/status` 与派发池同源）。
    # 2026-10-23（plan/offline-deliver-full-and-gaps §3.4）：36 → 37（`store_offline_metrics`）。
    # 2026-11-18（G5）：38 → 39（`auth_state` —— D9 闭锁的只读快照，鉴权面第五条）。
    assert len(declared) == 39, len(declared)
    # 改名那一条**不是**同名（store 侧没有 `abandon`）⇒ 它不属于这个闭集，另处单独钉。
    assert set(FACADE_RENAMED) == {"abandon"} and FACADE_RENAMED.keys() & common == set()
    assert _callable_names(_JobStore) >= {"abandon_job"}


def test_the_identical_signature_facade_is_byte_for_byte_same_signature() -> None:
    """★ 30 条「名字 + 参数名 + 参数种类 + 默认值」逐项相等。

    这条在本刀里是真能抓住东西的：门面有 6 个形参全用关键字传的转发（如 `claim`）、
    有 3 个纯 `if st: st.X(...)`（无返回）、有 1 个带参注解返回值；漏一个或改一个名字就红。
    """
    # ★M5：30 → 31（`job_kind` 的逐字转发）；2026-10-11 W7：31 → 32（`cancel_job`）；
    # 2026-10-17：32 → 33（`ledger_net_state`）；2026-11-18（G5）：34 → 35（`auth_state`）。
    assert len(FACADE_SAME_SIG) == 35
    for name in FACADE_SAME_SIG:
        want = _params(getattr(_JobStore, name))
        got = _params(getattr(_HubQueue, name))
        assert got == want, f"{name} 的签名不再是逐参数一致：\n  store={want}\n  hub  ={got}"


def test_the_course_addressed_three_differ_only_by_the_leading_course_param() -> None:
    """★ 三条例外：同名，且**只**多一个前置 `course`——不得多也不得少。"""
    # 2026-10-23（plan/offline-deliver-full-and-gaps §3.4）：3 → 4（`store_offline_metrics`）。
    assert len(FACADE_COURSE_EXTRA) == 4
    for name in FACADE_COURSE_EXTRA:
        want = _params(getattr(_JobStore, name))
        got = _params(getattr(_HubQueue, name))
        assert got[0][0] == "self" and got[1][0] == "course", f"{name} 的首个业务参数不是 course"
        assert got[2:] == want[1:], f"{name} 除 course 之外的参数不一致：\n  {want}\n  {got}"
        assert got[1][2] == "<req>", f"{name} 的 course 不该有默认值（跨课程寻址必须显式）"


def test_every_facade_method_actually_forwards_to_the_store() -> None:
    """★ 门面的**活性**：每条都真的把活交给一个 store（不是空实现/不再转发）。

    判据不看名字看**结构**：方法体里恰好一处「拿到 store」的取用，且转发目标名等于声明值
    （同名或 `FACADE_RENAMED` 里的改名）。取用有三种写法，**都是同一个东西**（一个 store 对象）：

    * `self._store_of(job_id)`   —— 按 job 认领（`queue_store_face`）；
    * `self._stores[course]`     —— 按课程子集寻址（`queue_resume`）；
    * `self._stores.get(course)` —— 同上，缺课程时得 `None`（`queue_claims`）；
    * `self._solo`               —— 单课程直通（`queue_auth` 的鉴权四则）。

    `FACADE_OWN` 那一条（`note_worker`）**不在**这份名单里 —— 它的判据在下一段单独写。
    """
    owner = {m: d for d, (_, ms) in DOMAINS.items() for m in ms}
    targets: dict[str, str] = dict.fromkeys((*FACADE_SAME_SIG, *FACADE_COURSE_EXTRA), "<same-name>")
    targets.update(FACADE_RENAMED)
    # 异常名单里的条目**仍受签名承诺约束**（它在 `FACADE_SAME_SIG` 里），只是不当转发。
    for own in FACADE_OWN:
        assert own in FACADE_SAME_SIG, f"{own} 不在同名闭集里 —— 它就没有签名承诺可谈"
        targets.pop(own)
    for name, want in targets.items():
        domain = owner[name]
        cls = DOMAINS[domain][0]
        path = HUB_DIR / f"{domain}.py"
        tree = _tree(path)
        fn = next(
            n
            for n in ast.walk(_cls(tree, cls.__name__))
            if isinstance(n, ast.FunctionDef) and n.name == name
        )
        called: list[str] = []
        taken = 0
        for sub in ast.walk(fn):
            if isinstance(sub, ast.Subscript) and _self_attr(sub.value) == "_stores":
                taken += 1
                continue
            if not isinstance(sub, ast.Call):
                continue
            f = sub.func
            if isinstance(f, ast.Attribute) and f.attr == "_store_of":
                taken += 1
                continue
            # `self._stores.get(course)`：与下标同源（缺课程得 None），也是「拿到 store」。
            if (
                isinstance(f, ast.Attribute)
                and f.attr == "get"
                and _self_attr(f.value) == "_stores"
            ):
                taken += 1
                continue
            if not isinstance(f, ast.Attribute):
                continue
            # 只收「在某个 store 上调的方法」：`st.X(...)` / `self._solo.X(...)` /
            # `self._stores[course].X(...)` / `_AuthGuard.X(self, ...)`（鉴权簇走最后那条
            # —— 它是 `_AuthGuard` 的未绑定调用，效果同样落在 store 上）。
            recv = f.value
            if isinstance(recv, ast.Name):
                if recv.id in ("st", "store", "_AuthGuard"):
                    called.append(f.attr)
            elif _self_attr(recv) == "_solo":
                taken += 1
                called.append(f.attr)
            elif isinstance(recv, ast.Subscript) and _self_attr(recv.value) == "_stores":
                called.append(f.attr)
        assert taken == 1, f"{domain}::{name} 的 store 取用不是恰好一次（{taken}）"
        expect = name if want == "<same-name>" else want
        # 分支可以不止一条（鉴权四则是「单课程直通 / 回退到 `_AuthGuard`」两路，同一个名字），
        # 但**每一条**都必须叫声明的那个名字 —— 混一个别的名字进来就红。
        assert called and set(called) == {expect}, (
            f"{domain}::{name} 转发到了 {sorted(set(called))}，期望 [{expect}]"
        )


def test_the_one_non_forwarding_same_name_method_owns_its_state() -> None:
    """★ `FACADE_OWN` 的判据是**反面**：它不取 store，而是直接写生效的登记表。

    `note_worker` 的 `_registry()` 在单课程时取 store 的 `_workers`、多课程时取自己的
    —— 所以它必须**碰不到** `_store_of` / `_stores` / `_solo`，否则就与下一段的
    「状态归属唯一」对不上（那张表有两个主人）。
    """
    assert FACADE_OWN == ("note_worker",)
    fn = next(
        n
        for n in ast.walk(_cls(_tree(HUB_DIR / "queue_scope.py"), "QueueScope"))
        if isinstance(n, ast.FunctionDef) and n.name == "note_worker"
    )
    picks = [sub for sub in ast.walk(fn) if isinstance(sub, ast.Call)]
    assert [p.func.attr for p in picks if isinstance(p.func, ast.Attribute)] == [
        "strip",
        "_registry",
        "_clock",
    ], [ast.unparse(p) for p in picks]
    assert not any(
        isinstance(sub, ast.Attribute) and _self_attr(sub) in ("_solo", "_stores")
        for sub in ast.walk(fn)
    )


def test_the_missing_store_default_is_the_declared_one_per_method(tmp_path: Path) -> None:
    """★ 缺归属时的返回值是**逐方法不同**的（这正是不能收成一个通用 `__getattr__` 的理由）。

    函数性地量：对**未知 job_id** 调一次，返回值必须等于声明值。这条同时钉住了
    `known` 反向那面：`False` / `None` / `{}` / `[]` / `0` 各自不能换成另一个假值。
    """
    hub = _HubQueue({"": _JobStore(tmp_path / "jobs", tmp_path / "log.jsonl")}, order=[""])
    unknown = "f" * 16
    expected: list[tuple[str, tuple[object, ...], object]] = [
        ("start_job", (unknown,), False),
        ("set_ready", (unknown,), False),
        ("heartbeat", (unknown, "tok"), False),
        ("release", (unknown, "tok"), False),
        ("result_token_ok", (unknown, "tok"), False),
        ("store_result", (unknown, {}), False),
        ("store_job_failure", (unknown, {}), False),
        ("store_bc_epoch", (unknown, {}), False),
        ("append_ledger", (unknown, {}), None),
        ("job_failure", (unknown,), None),
        ("get_result", (unknown,), None),
        ("frozen_info", (unknown,), None),
        ("consume_freeze_announcement", (unknown,), None),
        ("unfreeze", (unknown,), None),
        # 2026-10-11 W7：未知 job ⇒ 拒答明细（形状恒定：cancelled/inflight/why）。
        (
            "cancel_job",
            (unknown,),
            {"job_id": unknown, "cancelled": False, "inflight": False, "why": "未知 job"},
        ),
        ("reclaims", (unknown,), 0),
        ("wire_stats", (unknown,), {}),
        ("get_bc_metrics", (unknown,), []),
    ]
    seen: list[str] = []
    for name, args, want in expected:
        got = getattr(hub, name)(*args)
        assert got == want and type(got) is type(want), (name, got, want)
        seen.append(name)
    assert len(seen) == 18
    # `_job_dir` 走**哨兵路径**（返回类型不同，单独断言）：路径存在与否就是「有没有这个 job」。
    assert not (hub._job_dir(unknown) / "manifest.json").exists()
    # `claim` 未知 job → None（与 `claimable_job_ids` 空表同一语义）
    assert hub.claim(LeaseSpec(unknown)) is None
    assert hub.claimable_job_ids("") == []


def test_public_queue_factory_preserves_order_and_store_identity(tmp_path: Path) -> None:
    stores = {
        "b": make_job_store(tmp_path / "b" / "jobs", tmp_path / "b" / "log.jsonl"),
        "a": make_job_store(tmp_path / "a" / "jobs", tmp_path / "a" / "log.jsonl"),
    }
    hub = make_hub_queue(stores, order=["a", "b"])
    assert isinstance(hub, _HubQueue)
    assert hub.courses() == ["a", "b"]
    assert hub.course_store("a") is stores["a"]
    assert hub.course_store("b") is stores["b"]


def test_public_queue_factory_forwards_discover_root(tmp_path: Path) -> None:
    root = tmp_path / "traj"
    (root / "c1" / "remote-jobs").mkdir(parents=True)
    (root / "c1" / "training-enabled.txt").write_text("", encoding="utf-8")
    hub = make_hub_queue({}, order=[], discover_root=root)
    assert hub.discover() == ["c1"]
    assert hub.courses() == ["c1"]


# ────────────── ④ 状态归属（声明在八个模块里，但账只有一张） ──────────────


def test_the_state_writer_table_matches_reality() -> None:
    """★ 26 个字段的**写者集合**逐字段对账（含下标赋值与 `self.X.append(...)` 三种写法）。

    为什么需要它：状态声明分散到八个文件之后，「谁动它」是最容易漂的事。而**只数
    `self.X = …` 会瞎掉一半**——`_locate_cache` / `_halts` / `_order` /
    `_no_marker_warned` 全部是下标或方法式变更，只看赋值会得到「只有 `__init__` 写」的假表。
    """
    actual: dict[str, set[str]] = {}
    for domain, (cls, _) in DOMAINS.items():
        for attr, who in _writers(HUB_DIR / f"{domain}.py", cls.__name__).items():
            actual.setdefault(attr, set()).update(who)
    scope_writers = _writers(HUB_DIR / "queue_scope.py", "QueueScope")
    for attr in ("hub", "_lock", "_clock"):
        scope_writers.pop(attr, None)
    for attr, who in scope_writers.items():
        actual.setdefault(attr, set()).update(who)
    for attr, who in _writers(QUEUE_MOD, "_HubQueue").items():
        actual.setdefault(attr, set()).update(who)
    assert {k: frozenset(v) for k, v in actual.items()} == STATE_WRITERS, {
        k: (sorted(actual.get(k, set())), sorted(STATE_WRITERS.get(k, frozenset())))
        for k in set(actual) | set(STATE_WRITERS)
        if frozenset(actual.get(k, set())) != STATE_WRITERS.get(k, frozenset())
    }
    # `_cursor` 是唯一的**跨簇写**（`claim_next`/`claim_job` 都在 `queue_claims`）：
    # 它是「轮转起点」，只有真正拿到活的那一方才推进（R2-C2）——离开这张表就能看出来。
    assert STATE_WRITERS["_cursor"] == {"claim_job", "claim_next", "drop_course"}


def test_only_the_composed_init_declares_state_with_values() -> None:
    """★ 带值声明只在组合类 `__init__`；八个混入的状态一律是**裸注解**。

    这**与第十四刀刻意不同**（那时状态拆到四个 `_init_*` 钩子）：这里 `__init__` 只有 44 行
    而且几处咬合（`_solo` 决定 `_now`；`_discover_root` 决定 `_discover_last` 初值；
    `_adopt_solo` 运行期还要把三个字段从 store 搬到 `self`），按域切只会把直线扯成跳转。
    """
    for domain, (cls, _) in DOMAINS.items():
        path = HUB_DIR / f"{domain}.py"
        valued = _own_consts(path, cls.__name__)
        # 类常量随簇走（发现三相已并入 `queue_scope`，两个常量跟它走）；除此之外不得带值。
        allowed = (
            {"DISCOVER_FRESH_SEC", "DISCOVER_SCAN_MIN_SEC"} if domain == "queue_scope" else set()
        )
        assert valued == allowed, f"{domain} 冒出了带值声明：{sorted(valued - allowed)}"
    # 组合类的类体只有那两个常量（`_JobStore.BC_EPOCH_BODY_MAX` 的同源转发 + 形参缺省值）。
    assert _own_consts(QUEUE_MOD, "_HubQueue") == set(OWN_CONSTS)
    # ★ 反面对账：`__init__` 里的状态声明**逐条带值**——裸注解（"这就是我的域"）只住八个混入。
    init = next(
        n
        for n in _cls(_tree(QUEUE_MOD), "_HubQueue").body
        if isinstance(n, ast.FunctionDef) and n.name == "__init__"
    )
    bare: set[str] = set()
    for n in init.body:
        if not isinstance(n, ast.AnnAssign) or n.value is not None:
            continue
        tgt = n.target
        assert isinstance(tgt, ast.Attribute), ast.unparse(n)
        bare.add(tgt.attr)
    assert bare == set(), f"组合类 `__init__` 里出现无值声明：{sorted(bare)}"
    # 面正对账：`__init__` 里出现的实例字段**恰好**是状态表的键集（多一个就是漏登记的字段）。
    declared: set[str] = set()
    for n in init.body:
        if isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Attribute):
            declared.add(n.target.attr)
        elif isinstance(n, ast.Assign):
            declared |= {t.attr for t in n.targets if isinstance(t, ast.Attribute)}
    # 两个鉴权字段的声明点在 `hub/auth.py::_AuthGuard.__init__`；三张状态表的 21 个字段
    # 搬进 `course_table` / `board` / `dispatch`（B7-P3/P4），组合类只声明这两个协作者本身。
    want = (
        set(STATE_WRITERS)
        - AUTH_GUARD_FIELDS
        - COURSE_TABLE_FIELDS
        - BOARD_FIELDS
        - DISPATCH_FIELDS
    ) | {"course_table", "board", "dispatch", "scope"}
    assert declared == want, (
        f"`__init__` 申报的字段与状态表对不上：多 {sorted(declared - want)}，"
        f"少 {sorted(want - declared)}"
    )


def test_the_state_tables_live_on_their_collaborators(tmp_path: Path) -> None:
    """B7-P3/P4：课程表 / worker 板 / 派发旁表的 21 个字段只在协作者上，组合类只留转发属性。"""
    store = _JobStore(tmp_path / "jobs", tmp_path / "log.jsonl")
    hub = _HubQueue({"c1": store}, order=["c1"])
    table, board, dispatch = hub.course_table, hub.board, hub.dispatch
    assert (
        type(table).__name__ == "CourseTable"
        and type(board).__name__ == "WorkerBoard"
        and type(dispatch).__name__ == "Dispatch"
    )
    table_stores, hub_stores = table._stores, hub._stores
    table_order, hub_order = table._order, hub._order
    solo, workers = table._solo, board._workers
    hub_workers = hub._workers
    assert table_stores is hub_stores and table_order is hub_order
    assert solo is store, "单课程借表指针没有落在课程表上"
    assert workers is hub_workers
    for name in (*COURSE_TABLE_FIELDS, *BOARD_FIELDS, *DISPATCH_FIELDS):
        assert name not in hub.__dict__, f"{name} 又存了一份在组合类实例上"
    for name in DISPATCH_FIELDS:
        assert hasattr(dispatch, name), f"Dispatch 的 {name} 不在实例上"
    hub_lease_lock, dispatch_lease_lock = hub._lease_lock, dispatch._lease_lock
    assert hub_lease_lock is dispatch_lease_lock, "离线租约锁被复制成两把了"
    # 属性是**可写**的（`_adopt_solo` / `drop_course` 的整表替换语义），不是只读快照。
    hub._cursor = "c1"
    hub._halt_default = True
    cursor, halt_default = table._cursor, board._halt_default
    assert cursor == "c1" and halt_default is True
    assert hub.courses() == ["c1"], "协作者属性不能吃掉既有的 `courses()` 读法"


# ────────────── ⑤ 共同声明面 `QueuePeer` ──────────────


def test_queue_peer_is_declarations_only() -> None:
    """★ `QueuePeer` 是**纯声明**：每个方法体只有 `...`，无一个实现（否则就是第二份实现）。"""
    body = _cls(_tree(HUB_DIR / "queue_peer.py"), "QueuePeer").body
    funcs = [n for n in body if isinstance(n, ast.FunctionDef)]
    # 80 个成员 - `__init__` - `_store_of`（见下一条）；2026-10-03 自动交接 +3；
    # 2026-10-05 权威派生 +2（authority_of / pinned_of）；2026-10-07 接管新面 +5
    # （M1a：note_hold / note_progress / note_pending_export / hold_of / pending_export_of）；
    # 2026-10-07 M1b 再 +1（`_sync_hold`：hold 镜像的推送，每次改 hold 都要调）；★M1c −1
    # （`_sync_parked` 删：闸输入只剩 hold）；★M4b −7 删（`mode_of` / `offline_courses` /
    # `set_mode` / `dispatch_effective_mode` / `set_mode_pinned` / `pinned_of` / `authority_of`）、
    # +1 增（`course_open`：开课标记的唯一公开读面）；2026-10-11 W7 +1（`cancel_job`）⇒ 80；
    # 2026-10-23（plan/offline-deliver-full-and-gaps §3.4）+1（`store_offline_metrics`）⇒ 81。
    # 2026-11-05（#12）+1（`get_bc_epoch_weights`：按 epoch 取快照的读面）⇒ 82。
    # 2026-11-07（plan/dead-lease-sweep）+1（`sweep_dead_leases`）⇒ 83。
    assert len(funcs) == 83, len(funcs)
    for n in funcs:
        # 只滤掉文档字符串：`...` 也是 `Expr(Constant)`，滤它就把声明本身滤没了（本守卫
        # 第一版就是这么错的 —— `halt_of` 带 docstring 才暴露出来）。
        stmts = [
            s
            for s in n.body
            if not (
                isinstance(s, ast.Expr)
                and isinstance(s.value, ast.Constant)
                and isinstance(s.value.value, str)
            )
        ]
        assert len(stmts) == 1 and isinstance(stmts[0], ast.Expr), f"QueuePeer.{n.name} 不是纯声明"
        assert isinstance(stmts[0].value, ast.Constant) and stmts[0].value.value is Ellipsis, n.name
    assert {"_store_of"} & {n.name for n in funcs} == set(), (
        "`_store_of` 不该进 QueuePeer：那要 import hub.store ⇒ queue_peer 升 L3 ⇒ "
        "混入 ≥L4 ⇒ hub.queue L5 ⇒ hub_server L6，与 smoke_loopback(L6) 同层"
    )
    # 它因此只能靠协议层 + `store_leases`（ClaimOutcome）⇒ L1


dag.assert_remote_module(
    "hub.queue_peer", allowed_project_imports=ALLOWED_IMPORTS["hub.queue_peer"]
)


def test_queue_peer_signatures_match_the_real_implementations() -> None:
    """★ 声明面与真实现**逐参数一致**：漂了就是一个在骗 mypy 的柱子。"""
    for name in SCOPE_METHODS:
        declared = getattr(peer_mod.QueuePeer, name, None)
        if declared is None:
            continue  # 少数 hub 内部口（如 halt_if_idle）本来就不在共同声明面上
        assert _params(getattr(scope_mix.QueueScope, name)) == _params(declared), (
            f"QueueScope::{name} 与 QueuePeer 签名漂了"
        )
    for domain, (cls, methods) in DOMAINS.items():
        for name in methods:
            real = getattr(cls, name, None)
            declared = getattr(peer_mod.QueuePeer, name, None)
            if real is None or declared is None:
                continue
            # `halt_workers` 是 property（旧名的委派），不是方法 ⇒ 没有可比的 `signature`。
            if not callable(real) or not callable(declared):
                assert name == "halt_workers", f"{name} 不可调用，且不在已知例外里"
                continue
            assert _params(real) == _params(declared), (
                f"{domain}::{name} 与 QueuePeer 的声明不一致：\n  {_params(real)}\n  {_params(declared)}"
            )


def test_the_renamed_forward_is_declared_where_it_lives() -> None:
    """`abandon` 是本刀唯一的**改名**转发（store 侧叫 `abandon_job`）—— 它住 `queue_claims`，
    不是门面簇：它要在转发之外做「release 租约 + 清可见性 + **零** reclaim」的语义保证。"""
    calls = [
        n
        for n in ast.walk(ast.parse((HUB_DIR / "queue_claims.py").read_text(encoding="utf-8")))
        if isinstance(n, ast.Call)
        and isinstance(n.func, ast.Attribute)
        and n.func.attr == "abandon_job"
        and isinstance(n.func.value, ast.Name)
        and n.func.value.id == "st"
    ]
    assert calls, "queue_claims 没调 `st.abandon_job(...)`（改名转发的唯一落点）"
    face_defs = {
        n.name
        for n in ast.walk(ast.parse((HUB_DIR / "queue_store_face.py").read_text(encoding="utf-8")))
        if isinstance(n, ast.FunctionDef)
    }
    assert face_defs & {"abandon"} == set(), (
        "`abandon` 不该住门面簇（它带 release / 零 reclaim 语义）"
    )


# ────────────── ⑥ 依赖方向 / 账本 ──────────────


def _logic_layer_import(node: ast.ImportFrom) -> str:
    """该 `ImportFrom` 指向的**下层业务面**模块（`trainer` 编排 / `worker` 训练栈 / `biz`
    游戏业务），否则空串。

    2026-09-30（刀 4/刀 5/刀 6）判据改了两路：`rl`（编排，零容忍）→ 刀 5 整包改名
    `trainer`；刀 4 出包的 `biz` 与刀 6 搬进 `worker/` 的训练栈都是「要经豁免表点名登记」
    的那类（表在 `test_hub_job_store_split.ALLOWED_BIZ`）。
    """
    mod = node.module or ""
    return mod if mod.split(".")[0] in _LOWER_FACES else ""


#: 下层业务面（导入它们要经豁免表点名登记；`trainer` 零容忍）。
_LOWER_FACES = frozenset({"trainer", "worker", "biz"})


def _touched_logic_layers(tree: ast.Module) -> set[str]:
    """文件里**导入**到的下层业务面（`from x import y` 与 `import x.y` 都算；含函数体内）。

    判据是导入关系，不是源码里有没有那串字：注释/字符串里提到 `trainer.` 不该红，
    `from trainer import x` 这类等价写法一个都不能漏（2026-11-01）。
    """
    out: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.module:
            out.add(node.module.split(".")[0])
        elif isinstance(node, ast.Import):
            out.update(alias.name.split(".")[0] for alias in node.names)
    return out & _LOWER_FACES


def test_only_resume_touches_the_logic_layer_and_only_lazily() -> None:
    """六个混入的仓内依赖是登记过的那些；`queue_resume` 例外但**只准延迟**。

    `merge_eval_rows` 要 `from worker.eval_rows import append_eval_rows`（S5 第一刀后纯行/账本原语
    住 `worker.eval_rows` —— 刀 6 前在 `biz/`，更早是 `biz.eval_local`）—— 它本来就在
    `hub_server` 的函数体内（第十四刀没动），
    搬簇时原样带过来。`assert_remote_module` 的口径是「传输/落盘层保持 L2-pure」，所以这一簇单独
    按「延迟 + 只此一处」正面钉住。
    """
    # `queue_resume` 的那条延迟 `worker.eval_rows` 是本用例下面正面钉住的那一条（`merge_eval_rows`）
    # ⇒ 在共用账本判据这里点名登记（同 `test_hub_job_store_split.ALLOWED_BIZ` 的口径）。
    for mod, allowed in ALLOWED_IMPORTS.items():
        dag.assert_remote_module(
            mod,
            allowed_project_imports=allowed,
            allowed_biz={"worker.eval_rows"} if mod == "hub.queue_resume" else set(),
        )

    resume = HUB_DIR / "queue_resume.py"
    tree = _tree(resume)
    top_logic = {_logic_layer_import(n) for n in tree.body if isinstance(n, ast.ImportFrom)} - {""}
    assert top_logic == set(), f"queue_resume 顶层碰了业务层（trainer/biz）：{top_logic}"
    lazy: list[str] = []
    for n in ast.walk(tree):
        if isinstance(n, (ast.FunctionDef,)):
            for sub in ast.walk(n):
                if isinstance(sub, ast.ImportFrom) and _logic_layer_import(sub):
                    lazy.append(f"{n.name}->{_logic_layer_import(sub)}")
    assert lazy == ["merge_eval_rows->worker.eval_rows"], lazy
    for other in DOMAINS:
        if other == "queue_resume":
            continue
        # 判据是**导入关系**，不是源码里有没有那串字（2026-11-01）：注释/字符串里提到
        # `trainer.` 不该红，而 `from trainer import x` 这类等价写法一个都不能漏。
        # 三个下层业务面：`trainer` = 编排（零容忍），`worker` = 训练栈、
        # `biz` = 游戏业务（两者都要经 ALLOWED_BIZ 点名登记）。
        mixed = _touched_logic_layers(_tree(HUB_DIR / f"{other}.py"))
        assert mixed == set(), f"{other} 碰了业务层（需点名登记）：{sorted(mixed)}"


def test_the_mixins_never_import_each_other_nor_the_host() -> None:
    """★ 跨域调用**一律经 `self`**：混入之间零 import，也不得反向 import 组装模块。"""
    siblings = {f"hub.{d}" for d in DOMAINS}
    host_key = (
        hs.__name__
    )  # 从**对象**取名字，不写带引号的字面量（`test_subproc_util` 的 spawn marker）
    for domain in DOMAINS:
        tree = _tree(HUB_DIR / f"{domain}.py")
        got: set[str] = set()
        for n in ast.walk(tree):
            if isinstance(n, ast.ImportFrom) and n.module:
                got.add(n.module)
            elif isinstance(n, ast.Import):
                got.update(a.name for a in n.names)
        assert siblings & got == set(), f"{domain}.py import 了兄弟混入 {siblings & got}"
        assert host_key not in got, f"{domain}.py 反向 import 了组装模块"


def test_the_layers_match_the_ledger() -> None:
    """层号是算出来的：八个混入 L3（站在 `queue_peer`(L1) + `hub.store`(L2) 上），
    组合类 L4，HTTP 面（组装 `HubHandler` 的那层）L5，而 `hub_server` 这个**入口**在 L7
    （S4 第十六刀把它收口成薄门面，它下面还有 `hub.boot`(L6)）——`smoke_loopback` 站在入口上
    ⇒ 随迁 L8，必须仍严格向下。"""
    for domain in DOMAINS:
        assert dag.LAYERS[f"hub.{domain}"] == 3, domain
    # B7-P3 的两个纯状态协作者：零仓内 import ⇒ L0，组合类站在它们上面。
    assert dag.LAYERS["hub.course_table"] == 0
    assert dag.LAYERS["hub.worker_board"] == 0
    assert dag.LAYERS["hub.dispatch_state"] == 0
    assert dag.LAYERS["hub.queue_peer"] == 1
    assert dag.LAYERS["hub.store"] == 2
    assert dag.LAYERS["hub.queue"] == 4
    assert dag.LAYERS["hub.http_face"] == 5
    assert dag.LAYERS["hub.boot"] == 6
    assert dag.LAYERS[hs.__name__] == 7
    assert dag.LAYERS["hub.smoke_loopback"] == 8


def test_the_sentinel_moved_with_its_only_reader() -> None:
    """`_MISSING_ROOT` 的唯一读者是 `_job_dir` ⇒ 它随簇搬进 `queue_observe`，入口不再留一份。"""
    assert observe_mix._MISSING_ROOT.name == "hub-queue-missing"
    assert not hasattr(hs, "_MISSING_ROOT"), "hub_server 还留着一份 _MISSING_ROOT（搬漏）"
    # `DISCOVER_SCAN_SEC`（后台兜底线程的节拍）只被 `main` 的 argparse 缺省值用 ⇒ 随引导链住
    # `hub/boot.py`（S4 第十六刀；本刀之前住 `hub_server`），与发现簇的 `DISCOVER_SCAN_MIN_SEC`
    # （派发路径上的最小间隔闸）仍是两件事。
    assert hs.DISCOVER_SCAN_SEC == 5.0
    assert _defined_names(BOOT) >= {"DISCOVER_SCAN_SEC"}, (
        "常量没住在引导链里（换名/搬家会静默丢默认值）"
    )
    assert _defined_names(HUB_SERVER) & {"DISCOVER_SCAN_SEC"} == set(), (
        "hub_server 又留了一份（搬漏）"
    )


# ────────────── ⑦ ★ 功能性（跳出结构，真的跑） ──────────────


def _make_hub(tmp_path: Path, *, courses: dict[str, _JobStore] | None = None) -> _HubQueue:
    stores = (
        courses
        if courses is not None
        else {"": _JobStore(tmp_path / "jobs", tmp_path / "log.jsonl")}
    )
    return _HubQueue(stores, order=list(stores))


def test_cross_domain_chain_works_on_one_object(tmp_path: Path) -> None:
    """★ 跨域链路真的连通（经 `self`），落点全在**同一个**对象上。

    链路：`add_course`（课程表簇）→ `discover`（发现簇，因 `_discover_root` 已给）→
    `peek_jobs`（认领簇，要读 `_serves_course`/`_manifest_summary`）→
    `queue_state`（观测簇，要读另四簇）→ `reload_lock` 那一层（门面簇）。
    """
    root = tmp_path / "traj"
    (root / "c1" / "remote-jobs").mkdir(parents=True)
    (root / "c1" / "training-enabled.txt").write_text("", encoding="utf-8")
    hub = _HubQueue({}, order=[], discover_root=root)
    assert hub.courses() == []
    added = hub.discover()
    assert added == ["c1"], added
    assert hub.courses() == ["c1"]
    # 存储表本身是私有细节：公开口径是「观测面里有这一行」+「它是开着的」
    assert bool(hub.queue_state()["courses"]) and hub.course_open("c1") is True

    # 发布一份 job（走 store 本体 —— 队列不做发布）并让它可领
    st = hub._stores["c1"]
    jid = "a" * 16
    st.publish(jid, {"payload_sha256": "0" * 64}, b"PK\x03\x04fake")
    assert hub.claimable_job_ids("c1") == [jid]
    assert hub.course_of(jid) == "c1"  # 路由簇（一次 fs 探测 + 缓存）

    peeked = hub.peek_jobs(worker_id="w1", n=1)
    assert [p["job_id"] for p in peeked] == [jid], peeked
    assert peeked[0]["course"] == "c1"
    assert hub.active_worker_count() >= 1  # `peek_jobs` 顺带喂了避让链的登记表（R2-2）

    got = hub.claim_next(worker_id="w1")
    assert got is not None and got[0] == "c1" and got[1] == jid, got
    # 门面簇（最后一层）在同一对象上看得见前四簇的成果。租约本身（`_leases`）也是私有细节：
    # 公开证据是「认领带回的 token 对得上」+「epoch 被推到 1 以上」——两者都只在真租约下成立。
    assert hub.result_token_ok(jid, got[2]) is True
    assert hub.epoch_of(jid) >= 1

    # 轮转游标只由真正拿到活的那一方推（私有 `_cursor` 的公开口径就在观测面里）
    qs = hub.queue_state()
    assert qs["courses"]["c1"]["pending"] == [] and qs["cursor"] == "c1"
    assert qs["active_courses"] == 1


def test_one_lock_governs_even_the_outermost_facade(tmp_path: Path) -> None:
    """★ 同一把锁：持有 `hub._lock` 时，**最外层的门面**（零互调的那一簇）也必须被挡住。

    这是「一把锁是不变式」那条判据的功能性对账：若哪天有人给某一簇配了自己的锁，这条会挂。
    `note_worker` 是直接临界区，`claimable_job_ids`（门面）则要先经 `_stores` 再进 store 的锁
    —— 两者都必须停在同一把 `hub._lock` 后面。
    """
    hub = _make_hub(tmp_path)
    hub.note_worker("w0")
    done = threading.Event()

    def _reader() -> None:
        hub.note_worker("w1")
        done.set()

    hub._lock.acquire()
    try:
        t = threading.Thread(target=_reader, daemon=True)
        t.start()
        assert not done.wait(0.3), "note_worker 没被 hub._lock 挡住 ⇒ 它不是同一把锁"
    finally:
        hub._lock.release()
    assert done.wait(5.0), "释放锁之后读者仍没动静"
    assert set(hub.worker_registry()) >= {"w1"}


def test_adopt_solo_carries_process_state_across_the_domains(tmp_path: Path) -> None:
    """★ `_adopt_solo` 是**唯一**跨簇搬状态的写入点（停机 / worker 登记 / 鉴权计数三簇）。

    它存在的理由是一条真事故：单课程时这三份状态住在那一份 store 里（既有用例直接预热
    store 字段），一旦课程数变成 2，“不搬”就是「多发现一门课，把停机达令、worker 登记、
    鉴权闭锁全悄悄清了」。这条用例把它变成可执行的。
    """
    st = _JobStore(tmp_path / "jobs", tmp_path / "log.jsonl")
    st.halt_workers = True
    st._workers["w9"] = 123.0
    st._auth_fail["203.0.113.9"] = 4
    st._auth_blocked_until["203.0.113.9"] = 9e9
    hub = _HubQueue({"": st}, order=[""])
    assert hub.halt_of("") is True and hub._solo is st  # 单课程：一切借 store
    assert hub._registry() is st._workers

    # 第二门课出现 ⇒ 状态必须搬到自己身上，而**值不变**
    (tmp_path / "traj" / "c2" / "remote-jobs").mkdir(parents=True)
    (tmp_path / "traj" / "c2" / "training-enabled.txt").write_text("", encoding="utf-8")
    hub._discover_root = tmp_path / "traj"
    assert hub.discover() == ["c2"]
    assert hub._solo is None
    assert hub.halt_of("") is True, "停机达令被多发现一门课静默清了"
    # 读数面：登记表取副本（`worker_registry()`）、鉴权计数取快照（`auth_state()`）。
    assert hub.worker_registry().get("w9") == 123.0, "worker 登记被清了"
    assert hub.auth_state().failures.get("203.0.113.9") == 4, "鉴权计数被清了"
    assert hub.is_blocked("203.0.113.9") is True, "鉴权闭锁被清了"


def test_the_facade_reaches_a_real_store(tmp_path: Path) -> None:
    """★ 门面不是柱子：发布 → 认领 → 心跳 → 回传 → 读回，五步全经**门面**落在真 store 上。

    与第 ③ 节的结构对账互补：那条证「结构上是转发」，这条证「功能上真的到达」。
    """
    hub = _make_hub(tmp_path)
    st = hub._stores[""]
    jid = "b" * 16
    st.publish(jid, {"payload_sha256": "0" * 64}, b"PK\x03\x04fake")
    tok = hub.claim(LeaseSpec(jid, worker_id="w1"))
    assert tok, "门面 claim 没拿到租约"
    assert hub.heartbeat(jid, tok) is True
    assert hub.start_job(jid, "w1") is True
    assert hub.set_ready(jid, "w1") is True
    assert hub.store_result(jid, {"ok": True}) is True
    assert hub.get_result(jid) == {"ok": True}
    hub.record_payload_sent(jid, 12)
    hub.record_result_recv(jid, 3)
    assert hub.wire_stats(jid) == {"sent_bytes": 12, "recv_bytes": 3}
    hub.mark_completed(jid)
    assert hub.append_ledger is not None  # 存在（唯一调用方是 `/jobs/{id}/fail`）
    # 而 store 的**私有名**（`_append_ledger` / `claim_outcome` / `abandon_job`）**不经门面**：
    # 那是 store 的内部面，队列层只暴露它自己的那套（守卫第 ③ 节的闭集断言把这条钉住）。
    assert not hasattr(_HubQueue, "claim_outcome")
    assert not hasattr(_HubQueue, "_append_ledger")
    assert not hasattr(_HubQueue, "publish")
