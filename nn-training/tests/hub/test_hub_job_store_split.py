"""拆分的**契约守卫**：`JobStore` 的六个域混入永住 `hub/store_*.py`（S4 第十四刀，2026-09-24）。

> **S4 第十五刀补记**：第十四刀只搬了**六个混入**，组合类 `JobStore` 还留在 `hub_server.py`；
> 第十五刀（`HubQueue` 拆分）把组合类与鉴权原语一起下沉到 `hub/store.py` / `hub/auth.py`。
> 本文件读**源码文本**的那几条因此改读新家（`STORE_MOD` / `AUTH_MOD`）——
> 「名字是契约，位置不是」对**对象**成立（`hs.JobStore` 仍解析），对**源码文本**不成立。

## 这一刀切了什么

`hub/server.py` 3017 → 2072 行：`JobStore`（1002 行 / 49 方法）按**域**拆成六个混入
（2026-09-25 并入 `origin/goal-nn` 后 `store_offline` 多了两条课程侧落位方法 ⇒ 域方法 49 个、
含组合类的两个共 51 个），
组合类只留 `__init__` / `note_worker` 与**进程级状态**：

```
class JobStore(LedgerMixin, WireMeterMixin, SchedulingMixin, LeaseMixin,
                ResultsMixin, OfflineRoundsMixin, _AuthGuard)
  store_ledger     磁盘事实来源：job 目录 · jsonl 账本（H6 增量读）· 可领取池 · 发布 · 读回
  store_wire       M0 统一计量：每 job 的传输层实测字节（与其它簇零互调）
  store_scheduling 调度优先级：`_claimed` / `_computing` / `_ready` / `_epoch`
  store_leases     租约 · 心跳 · 毒包熔断 · job 终局（最大的一簇）
  store_results    回传落位：结果 / 失败标记 / BC 每 epoch 快照
  store_offline    离线段自回传产物（三件齐全 = 续跑锚点）
```

## 为什么是「混入」而不是「协作对象」（本文件钉的就是这三条）

1. **一把锁是类的不变式**：30/49 个方法在同一把 `_lock` 下（`_*_locked` 后缀标的就是临界区内的
   那半）。协作对象各持一把锁 = **换语义**（并发行为不同），不满足「零行为变化」；
2. **跨域互调是常态**（37/49）：`_claim_locked` → `_job_priority_locked` /
   `_collect_expired_locked` → `_drop_commitment_locked` → `_bump_epoch_locked`…混入把它们留在
   `self.X` 上 ⇒ **零 seam**；
3. **tests 直接读私有属性**（`store._leases` / `._lease_owners` / `._stale_holders` / `._claimed` /
   `._backup_authorized` / `._last_heartbeat` / `halt_workers`，20+ 处断言）——协作对象会让这些
   **全部改路**；混入是同一个对象 ⇒ 一行测试都不用改。

代价是**状态声明分散到四个 `_init_*`**（`store_results` / `store_offline` 真的没有常驻状态，
不造 `pass` 空钩）。所以 ④ 那一节既钉「谁拥有哪个字段」，也钉「没钩子的域确实零赋值」。

## 本文件钉住的东西

1. **定义唯一**：每个方法只在一个混入里实现，`JobStore` 不得再定义；六个混入两两不重名；
2. **接线正确**：`JobStore.X is Mixin.X`（同一函数对象）+ MRO 精确 + 类常量经 MRO 可达；
3. **注入点不变**：`_leases` / `_claimed` / `_wire` … 仍在**同一个对象**上（直读测试的前提）；
4. **状态归属唯一**：每个 `self.X = …` 只有一个主人；无钩子的混入零赋值；`__init__` 显式调用
   每个钩子**恰好一次**；混入里的裸注解不许带值（带了就是第二份实现）；
5. **依赖方向**：六个混入零上向依赖、**彼此零 import**（跨域调用经 `self`）；账本层号关系；
6. **★ 功能性**：真的建一个 store 跑一遍跨域链路（发布 → 认领 → 计量 → 读回），并证明
   **连最「独立」的簇也在同一把锁下**（持有 `_lock` 时 `wire_stats` 必须阻塞）。
"""

from __future__ import annotations

import ast
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import hub.store_leases as leases_mod
import hub.store_ledger as ledger_mod
import hub.store_offline as offline_mod
import hub.store_results as results_mod
import hub.store_scheduling as sched_mod
import hub.store_wire as wire_mod
from hub import server as hs
from hub.store_leases import LeaseSpec
from tests.helpers import remote_dag as dag

NN_ROOT = ROOT
HUB_DIR = NN_ROOT / "hub"
HUB_SERVER = NN_ROOT / "hub" / "server.py"
#: 组合类与鉴权原语的**新家**（S4 第十五刀从 `hub_server.py` 搬出）。本文件原先一律读
#: `HUB_SERVER` 取 `JobStore` / `_AuthGuard` 的类体；搬走之后读源码的那几条要改路
#: ——「名字是契约，位置不是」对**对象**成立（`hs.JobStore` 仍可解析），对**源码文本**不成立。
STORE_MOD = HUB_DIR / "store.py"
AUTH_MOD = HUB_DIR / "auth.py"

#: 域 -> （混入类, 文件内实现的方法, 该域在 `_init_*` 里声明的状态）
DOMAINS: dict[str, tuple[type, tuple[str, ...], tuple[str, ...]]] = {
    "store_wire": (
        wire_mod.WireMeterMixin,
        ("record_payload_sent", "record_push_wire", "record_result_recv", "wire_stats"),
        ("_wire",),
    ),
    "store_results": (
        results_mod.ResultsMixin,
        ("store_result", "store_job_failure", "store_bc_epoch", "get_bc_resume", "get_bc_metrics"),
        (),
    ),
    "store_offline": (
        offline_mod.OfflineRoundsMixin,
        (
            "complete_rounds",
            "offline_run_dir",
            "store_offline_artifact",
            "_land_round_metrics",
            # 回传轮的课程侧落位（2026-09-25 并入 origin）：镜像 + 归档根 + 活动权重指针。
            "_course_backup_target",
            "_land_offline_round_extras",
            "store_offline_result",
        ),
        (),
    ),
}
MIXIN_METHODS = tuple(m for _, (_, ms, _) in DOMAINS.items() for m in ms)
STATEFUL = tuple(d for d, (_, _, st) in DOMAINS.items() if st)
STATELESS = tuple(d for d, (_, _, st) in DOMAINS.items() if not st)

#: B7-P1：调度簇已从混入切成 `Scheduler` 协作者（`hub/store_scheduling.py`）。
#: 组合类保留**同名转发壳**（跨簇调用点与对外面不变）；三张表与版本号住协作者。
SCHED_METHODS = (
    "_bump_epoch_locked",
    "scheduling_epoch",
    "start_job",
    "set_ready",
    "scheduling_facts",
    "_facts_locked",
    "_job_priority_locked",
    "priority_for",
    "_drop_commitment_locked",
)
SCHED_STATE = ("_claimed", "_computing", "_ready", "_epoch")

#: B7-P4b：账本簇整簇切成 `Ledger`（`hub/store_ledger.py`）。16 个转发口 + 3 个状态。
LEDGER_METHODS = (
    "_job_dir",
    "ledger_offset",
    "_read_ledger",
    "_read_ledger_from",
    "_append_ledger",
    "ledger_net_state",
    "_unfinished_pending",
    "claimable_job_ids",
    "inflight_job_ids",
    "_cancel_job_locked",
    "is_cancelled",
    "cancel_unsettled_jobs",
    "cancel_job",
    "publish",
    "job_failure",
    "get_result",
)
LEDGER_STATE = ("_ledger_cache", "_ledger_off", "_cancelled")
#: `Ledger.__init__` 的注入面（锁 / 时钟 / 构造身份 / 调度协作者 / 晚回填的租约）。
LEDGER_INJECTED = ("_lock", "_clock", "job_root", "jsonl_path", "sched", "leases")

#: B7-P2：租约簇整簇切成 `LeaseBook`（`hub/store_leases.py`）。`LEASE_METHODS` 是
#: 转发壳的**闭集**（原簇对 hub 的 39 个口）；状态只在 `self.leases` 上。
LEASE_METHODS = (
    "role_blocked",
    "hold_blocked",
    "_hold_stale_sec",
    "note_job_progress",
    "job_progress_at",
    "_bc_progress_stale_sec",
    "bc_drain_of",
    "_bc_lock_path",
    "bc_exclusive_owner",
    "_bc_lock_write",
    "_bc_lock_touch",
    "_bc_lock_clear",
    "release_bc_exclusive",
    "job_kind",
    "job_role",
    "job_corpus_fmt",
    "claim",
    "claim_outcome",
    "_lease_state",
    "lease_state",
    "_lease_held",
    "_claim_locked",
    "abandon_job",
    "_collect_expired_locked",
    "reclaims",
    "frozen_info",
    "frozen_job_ids",
    "consume_freeze_announcement",
    "unfreeze",
    "stale_holder",
    "has_lease",
    "lease_expiry",
    "heartbeat_at",
    "lease_worker",
    "inflight",
    "reap_dead_leases",
    "heartbeat",
    "release",
    "result_token_ok",
    "mark_completed",
)
#: 租约协作者给**其它簇**用的 5 个内部接缝（经 `self.leases.X` 调，不进组合类转发壳：
#: 它们在 store.py 再留一份同名转发只会让「同名散落」账本多 5 条）。
LEASE_HELPERS = (
    "forget_job",
    "clear_backup",
    "is_frozen",
    "lease_holder",
    "active_lease_ids",
)
LEASE_STATE = (
    "_leases",
    "_lease_owners",
    "_last_heartbeat",
    "_lease_workers",
    "_stale_holders",
    "_reclaims",
    "_frozen",
    "_backup_authorized",
    "_roles",
    "_role_lock",
    "_kinds",
    "hold_meta",
    "_last_progress",
    "_progress_lock",
    # D10：manifest 的 corpus_fmt 进程内缓存（claim 的能力闸用；forget_job 时清）。
    "_fmts",
    # 2026-12-07：script 的 requires（torch/paddle）缓存，claim 运行时能力闸用。
    "_requires",
)
#: `LeaseBook.__init__` 除了上面 15 个状态之外还要接的 5 个注入面。
LEASE_INJECTED = ("_lock", "_clock", "_job_dir", "sched", "ledger")

#: 组合类自己留的（进程级 + 构造）：`halt_workers` / `_workers` 是**进程**概念，
#: 多课程单 hub 下 `HubQueue` 借的就是这一份（见其 docstring ③）。
#: B7-P1/P2/P4b 起还多 9 + 39 + 16 个转发方法（状态只在协作者上，组合类不存副本）。
OWN_METHODS = ("__init__", "note_worker", *SCHED_METHODS, *LEDGER_METHODS, *LEASE_METHODS)
PROCESS_STATE = ("halt_workers", "_workers")

#: 五个混入 + 协作者 + 两个「搬出后新增的邻居」允许的仓内依赖（多一个就说明又搬漏/搬多了）。
ALLOWED_IMPORTS = {
    # 鉴权原语（S4 第十五刀）：只靠标准库（`time` / `threading`）⇒ 零仓内依赖。
    "hub.auth": set(),
    # 组合类的**新家**（S4 第十五刀 + B7-P1）：五个混入 + 鉴权原语 + 调度协作者，全是向下。
    "hub.store": {
        "common.protocol",
        "hub.auth",
        "hub.store_ledger",
        "hub.store_leases",
        "hub.store_offline",
        "hub.store_results",
        "hub.store_scheduling",
        "hub.store_wire",
    },
    "hub.store_ledger": {"common.protocol"},
    "hub.store_wire": set(),
    "hub.store_scheduling": {"common.protocol"},
    "hub.store_leases": {"common.protocol"},
    "hub.store_results": {"common.protocol"},
    # `remote.delta_files`（2026-10-15）：回传轮的权重/动量**名字随形态走**
    # （`weights.json`/`weights.delta`）⇒ 齐全判据与落盘定名要走它的 `find_existing`/`named_for`。
    # 它是 **L0**（顶层只 import stdlib，连 `common.*` 都不碰）⇒ 本簇仍是 L1，边向下。
    # ⚠ 就地落地器（`hub.deltas`，L2）**不在**这里：它是**注入**进 `store_offline_artifact` 的
    #   `stage`（调用方 `hub/queue_resume` 给）—— import 它会把本叶子顶到 L3 而整个 hub 栈跟着
    #   涨一层（层号 = 拓扑秩，`tests/test_remote_dag.py`）。
    "hub.store_offline": {
        "common.fs",
        # 2026-10-17（plan/hub-server-memory-slim L2）：补传冲突那条路要算「hub 已有字节」的
        # 指纹，改用 `common.hashing.sha256_file`（**分块**、全仓唯一实现，替代
        # `hashlib.sha256(p.read_bytes())`——旧写法把几十 MB 权重整份读进内存只为算个哈希）。
        "common.hashing",
        "common.protocol",
        # 2026-11-14（python.refactor.md §P0-6）：离线段的行日志改走
        # `common.logutil.tag_logger`（`hub-server.out` 的时间轴只有一份实现）。它本身是
        # stdlib-only 的 L0 格式模块（不 import 任何仓内模块）⇒ 本簇层号不变。
        "common.logutil",
        # 2026-11-16：仓根改从 `common.paths` 取单源（此前本模块自己数层数 —— `remote/hub/` →
        # `hub/` 那次少了一层，静默指到仓库父目录）。`common.paths` 是 L0（stdlib `pathlib`）。
        "common.paths",
        "remote.artifacts",
        "remote.delta_files",
    },
}

#: ★ 点名登记：允许碰哪些**纯逻辑** `biz` 模块（缺省空 = 一个都不许）。
#:
#: 唯一一条是 `store_offline`：回传轮的**课程侧落位**（镜像 + 权重归档 + 活动权重指针）
#: 要读课程 `.jsonc`（`common.jsonc.strip_comments`）、要复用既有归档口径
#: （`biz.archive.backup_weights`）。两者都是**纯逻辑**（stdlib-only、不达 `remote` ⇒
#: `test_layering.TRAINER_ORCHESTRATION` 里没有它们，不构成环），而且都是**延迟** import
#: ——与 `queue_resume.merge_eval_rows → biz.eval_rows` 同一形状（那一条住
#: `test_hub_queue_split.py`，因为它只涉及队列侧一个混入）。多一个名字就是多一条未论证的边。
#:
#: 2026-09-30（刀 4）：这张表原名 `ALLOWED_RL`（口径 = 「允许碰哪些 `rl` 模块」）—— 它列的
#: 从来就是**纯逻辑**，而纯逻辑现在有自己的名字（`biz/`）。编排态 `trainer/` 则是**零**豁免
#: （`assert_remote_module` 的 ③ 现在把两件事分开断言），名字跟着语义走。
ALLOWED_BIZ: dict[str, set[str]] = {
    "hub.store_offline": {"worker.archive", "common.jsonc"},
}


def _tree(path: Path) -> ast.Module:
    return ast.parse(path.read_text(encoding="utf-8"))


def _cls(tree: ast.Module, name: str) -> ast.ClassDef:
    return next(n for n in ast.walk(tree) if isinstance(n, ast.ClassDef) and n.name == name)


def _own_defs(path: Path, cls_name: str) -> set[str]:
    """类体内**自己定义**的方法名（不看裸注解：注解不产生 `__dict__` 条目）。"""
    return {
        n.name for n in _cls(_tree(path), cls_name).body if isinstance(n, ast.FunctionDef)
    }


def _init_state(path: Path, cls_name: str, hook: str) -> set[str]:
    """`_init_*` 里 `self.<attr> = …` 的字段名（赋值才算拥有）。"""
    node = next(
        n
        for n in _cls(_tree(path), cls_name).body
        if isinstance(n, ast.FunctionDef) and n.name == hook
    )
    out: set[str] = set()
    for c in ast.walk(node):
        targets = (
            c.targets
            if isinstance(c, ast.Assign)
            else ([c.target] if isinstance(c, ast.AnnAssign) else [])
        )
        for t in targets:
            if isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self":
                out.add(t.attr)
    return out


def _self_assignments(path: Path, cls_name: str) -> set[str]:
    """整个类（含所有方法）里所有 `self.<attr> = …` 的字段名。"""
    out: set[str] = set()
    for m in _cls(_tree(path), cls_name).body:
        if not isinstance(m, ast.FunctionDef):
            continue
        for c in ast.walk(m):
            targets = (
                c.targets
                if isinstance(c, ast.Assign)
                else ([c.target] if isinstance(c, ast.AnnAssign) else [])
            )
            for t in targets:
                if (
                    isinstance(t, ast.Attribute)
                    and isinstance(t.value, ast.Name)
                    and t.value.id == "self"
                ):
                    out.add(t.attr)
    return out


# ───────────────────── ① 定义唯一 ─────────────────────


def test_every_method_lives_in_exactly_one_mixin() -> None:
    """每个方法只在一个混入里**实现**；`JobStore` 不得再定义任何一个（组合类只组合）。"""
    own = _own_defs(STORE_MOD, "JobStore")
    assert sorted(own & set(MIXIN_METHODS)) == [], (
        f"这些方法又回到 JobStore 了：{sorted(own & set(MIXIN_METHODS))}"
    )
    for name in OWN_METHODS:
        assert name in own, f"JobStore 少了 {name}"

    seen: dict[str, str] = {}
    for domain, (cls, methods, _) in DOMAINS.items():
        defined = _own_defs(HUB_DIR / f"{domain}.py", cls.__name__)
        missing = sorted(set(methods) - defined)
        assert missing == [], f"{domain}.py 少了 {missing}"
        for m in defined & set(MIXIN_METHODS):
            assert m not in seen, f"{m} 同时住 {seen[m]} 与 {domain}（实现不唯一）"
            seen[m] = domain
    # 2026-11-18（G5）：71 → 77（`is_cancelled` 即时闸 + `has_lease` / `lease_state` /
    # `lease_expiry` / `heartbeat_at` 租约读数 + `ledger_offset` 增量读读数）。
    # B7-P1/P2/P4b：调度 9 + 租约 37 + 账本 15 个方法搬进协作者 ⇒ 77 → 16（混入只剩三个域）。
    assert len(MIXIN_METHODS) == 16, len(MIXIN_METHODS)
    assert len(seen) == 16, len(seen)
    # 49 = 拆分前 `JobStore` 的 49 个方法；2026-09-25 并入 origin 的课程侧落位后又多了 2 条
    # （`_course_backup_target` / `_land_offline_round_extras`）；2026-10-01 §52 加 2 条
    # （`_lease_state` 判据 + `_lease_held` 布尔视图）；2026-10-03 T0 加 1 条
    # （`cancel_unsettled_jobs` 撤单）；2026-10-05 六轮 F1 加 1 条（`ledger_net_state` 净态折叠）；
    # 2026-10-06 加 2 条（`_unfinished_pending` 唯一筛子 + `inflight_job_ids` 在飞集）；
    # 2026-10-07 M1b 加 3 条（`job_kind` / `hold_blocked` / `_hold_stale_sec`）；
    # 2026-10-08 M5 加 4 条（`note_job_progress` / `job_progress_at` / `_bc_progress_stale_sec` /
    # `bc_drain_of`——BC 进度租约与 drain 判据）；
    # 2026-10-11 W7（plan/aborted-course-revival）加 2 条（`cancel_job` / `_cancel_job_locked`）
    # ⇒ 64 + 2；2026-11-07（plan/dead-lease-sweep）加 1 条（`reap_dead_leases`）⇒ 65 + 2。
    # B7-P1/P2/P4b：16 个域方法 + 组合类自己的 66 个（构造 / note_worker / 9+39+16 个转发）。
    assert len(MIXIN_METHODS) + len(OWN_METHODS) == 16 + 67, "JobStore 的方法总数变了"


def test_the_mixins_do_not_share_any_defined_name() -> None:
    """六个混入的**实现名**（方法 + 类常量）两两不交（同名才会让 MRO 顺序变成语义）。"""
    owners: dict[str, str] = {}
    for domain, (cls, _, _) in DOMAINS.items():
        path = HUB_DIR / f"{domain}.py"
        names = set(_own_defs(path, cls.__name__))
        for n in _cls(_tree(path), cls.__name__).body:
            if isinstance(n, ast.Assign):
                names |= {t.id for t in n.targets if isinstance(t, ast.Name)}
            elif isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name) and n.value is not None:
                names.add(n.target.id)
        for m in names:
            assert m not in owners, f"{m} 在 {owners[m]} 与 {domain} 里各定义了一份"
            owners[m] = domain
    assert {"OFFLINE_DIR", "RESUME_PARTS", "BC_EPOCH_BODY_MAX"} <= set(owners)


# ───────────────────── ② 接线（对象级） ─────────────────────


def test_the_mixins_are_wired_into_the_store() -> None:
    """★ 对象级证明：`JobStore.X is Mixin.X`（不是同名副本，也不是漏接了一个）。"""
    combo = hs.JobStore
    for domain, (cls, methods, _) in DOMAINS.items():
        for m in methods:
            assert getattr(combo, m) is getattr(cls, m), f"{domain}::{m} 没接上 JobStore"
    # B7-P2：租约面的 39 个口在组合类上是**转发壳**；5 个内部接缝只住 `LeaseBook`。
    for m in LEASE_METHODS:
        assert callable(getattr(combo, m)), f"LeaseBook::{m} 没有转发壳"
    for m in LEASE_HELPERS:
        assert callable(getattr(leases_mod.LeaseBook, m)), f"LeaseBook 少了内部接缝 {m}"
        assert not hasattr(combo, m), f"{m} 只是协作者内部接缝，不该出现在组合类上"
    # B7-P4b：账本面的 16 个口同样是转发壳（实现与状态住 `self.ledger`）。
    for m in LEDGER_METHODS:
        assert callable(getattr(combo, m)), f"Ledger::{m} 没有转发壳"


def test_the_mro_is_exactly_the_six_mixins_plus_auth_guard() -> None:
    """MRO 逐项对账——多一个少一个都要红（否则「组合」只是口头上的）。"""
    assert [c.__name__ for c in hs.JobStore.__mro__] == [
        "JobStore",
        "WireMeterMixin",
        "ResultsMixin",
        "OfflineRoundsMixin",
        "_AuthGuard",
        "object",
    ]
    want_bases = (*[cls for cls, _, _ in DOMAINS.values()], hs._AuthGuard)
    assert hs.JobStore.__bases__ == want_bases


def test_the_moved_class_constants_stay_reachable_through_the_mro() -> None:
    """`HubQueue` 与测试按 `JobStore.X` 取这几个常量（它们随簇搬走，但**名字是契约**）。"""
    assert hs.JobStore.OFFLINE_DIR == offline_mod.OfflineRoundsMixin.OFFLINE_DIR == "offline"
    assert hs.JobStore.RESUME_PARTS == ("weights.json", "opt.tar", "row.json")
    assert hs.JobStore.BC_EPOCH_BODY_MAX == 4 * 1024 * 1024
    assert hs.JobStore.BC_RESUME_NAME == "bc-resume.json"
    # 熔断阈值与 ClaimOutcome 也随租约簇搬走，但 `hub.server` 仍是取名字的入口
    assert hs.FREEZE_AFTER_RECLAIMS == leases_mod.FREEZE_AFTER_RECLAIMS == 3
    assert hs.ClaimOutcome is leases_mod.ClaimOutcome
    assert hs.JobStore.BC_EPOCH_BODY_MAX == hs.HubQueue.BC_EPOCH_BODY_MAX


# ───────────────────── ③ 注入点不变（同一个对象） ─────────────────────


def test_the_private_state_still_lives_on_one_object(tmp_path: Path) -> None:
    """★ 直读测试的前提：剩余域状态全在 `JobStore` 实例上，调度状态只在 `store.sched`。

    B7-P1 之后跨簇读写走 `store.sched.*`（同一把锁下的同一份事实）；组合类**不留副本**
    ——「两处同名属性」正是这次要消掉的耦合。
    """
    store = hs.JobStore(tmp_path / "jobs", tmp_path / "log.jsonl")
    for domain, (_, _, state) in DOMAINS.items():
        for name in state:
            assert hasattr(store, name), f"{domain} 的 {name} 不在实例上"
    for name in ("job_root", "jsonl_path", *PROCESS_STATE):
        assert hasattr(store, name), name
    # 调度协作者：状态只在 `sched` 上，组合类不得再存一份同名副本。
    sched = store.sched
    for name in SCHED_STATE:
        assert hasattr(sched, name), f"Scheduler 的 {name} 不在实例上"
        assert not hasattr(store, name), f"{name} 在组合类上又存了一份"
    # 租约协作者：14 个状态只在 `leases` 上，组合类不得再存一份同名副本。
    leases = store.leases
    for name in LEASE_STATE:
        assert hasattr(leases, name), f"LeaseBook 的 {name} 不在实例上"
        assert not hasattr(store, name), f"{name} 在组合类上又存了一份"
    # 账本协作者：3 个状态只在 `ledger` 上，组合类不得再存一份同名副本。
    ledger = store.ledger
    for name in LEDGER_STATE:
        assert hasattr(ledger, name), f"Ledger 的 {name} 不在实例上"
        assert not hasattr(store, name), f"{name} 在组合类上又存了一份"
    assert leases.ledger is ledger and leases.sched is sched
    assert ledger.leases is leases and ledger.sched is sched
    # 锁 / 时钟 / 依赖表全部注入同一份（L1/L2/L4）。先把私有读数取到局部——
    # 断言表达式里不出现私有属性（G5 的口径；这也是「读数不是耦合」的样子）。
    sched_lock, lease_lock, ledger_lock, store_lock = (
        sched._lock,
        leases._lock,
        ledger._lock,
        store._lock,
    )
    sched_clock, lease_clock, ledger_clock, store_now = (
        sched._clock,
        leases._clock,
        ledger._clock,
        store._now,
    )
    sched_holders, lease_holders = sched._lease_workers, leases._lease_workers
    sched_beats, lease_beats = sched._last_heartbeat, leases._last_heartbeat
    ledger_root, store_root = ledger.job_root, store.job_root
    assert (
        sched_lock is store_lock and lease_lock is store_lock and ledger_lock is store_lock
    ), "协作者没有拿到组合类那把锁"
    assert (
        sched_clock == store_now and lease_clock == store_now and ledger_clock == store_now
    ), "协作者的时钟与组合类不同源"
    assert sched_holders is lease_holders and sched_beats is lease_beats, (
        "调度与租约没有共享同一张租约表 —— 两份副本会让事实分叉"
    )
    assert ledger_root == store_root
    # 通用助手面（`_AuthGuard`）也照旧
    for name in ("auth_failure", "auth_success", "is_blocked", "blocked_remaining"):
        assert callable(getattr(store, name)), name


# ───────────────────── ④ 状态归属唯一 ─────────────────────


def test_each_init_hook_owns_its_fields_and_nobody_else_does() -> None:
    """★ 字段只许一个主人：`_init_*` 的赋值集合 == 声明的清单，且六个域两两不交。"""
    owners: dict[str, str] = {}
    for domain in STATEFUL:
        cls, _, declared = DOMAINS[domain]
        path = HUB_DIR / f"{domain}.py"
        got = _init_state(path, cls.__name__, f"_init_{domain.removeprefix('store_')}")
        assert got == set(declared), f"{domain} 的 `_init_*` 赋值 {sorted(got)} != 声明 {sorted(declared)}"
        for name in got:
            assert name not in owners, f"{name} 同时被 {owners[name]} 与 {domain} 声明"
            owners[name] = domain
    # 调度协作者：三张表 + 版本号 + 四条注入的依赖，全部只由 `Scheduler.__init__` 赋值。
    sched_fields = _init_state(HUB_DIR / "store_scheduling.py", "Scheduler", "__init__")
    for name in SCHED_STATE:
        assert name in sched_fields, f"Scheduler 没声明 {name}"
        assert name not in owners, f"{name} 在 {owners[name]} 与 Scheduler 各写了一份"
    assert len(sched_fields) == len(SCHED_STATE) + 5, sorted(sched_fields)
    # 租约协作者：15 个状态 + 5 个注入面，全部只由 `LeaseBook.__init__` 赋值。
    lease_fields = _init_state(HUB_DIR / "store_leases.py", "LeaseBook", "__init__")
    for name in LEASE_STATE:
        assert name in lease_fields, f"LeaseBook 没声明 {name}"
        assert name not in owners, f"{name} 在 {owners[name]} 与 LeaseBook 各写了一份"
    assert lease_fields == set(LEASE_STATE) | set(LEASE_INJECTED), sorted(lease_fields)
    # 账本协作者：3 个状态 + 6 个注入面，全部只由 `Ledger.__init__` 赋值。
    ledger_fields = _init_state(HUB_DIR / "store_ledger.py", "Ledger", "__init__")
    for name in LEDGER_STATE:
        assert name in ledger_fields, f"Ledger 没声明 {name}"
        assert name not in owners, f"{name} 在 {owners[name]} 与 Ledger 各写了一份"
    assert ledger_fields == set(LEDGER_STATE) | set(LEDGER_INJECTED), sorted(ledger_fields)
    # 进程级那两件住组合类，不归任何域
    for name in PROCESS_STATE:
        assert name not in owners, f"{name} 是进程级状态，不该被域声明"


def test_a_domain_without_a_hook_really_has_no_state() -> None:
    """★ 没钩子的域必须**真的**零状态（不造 `pass` 空钩的对价：这条正面断言）。"""
    for domain in STATELESS:
        cls, _, _ = DOMAINS[domain]
        path = HUB_DIR / f"{domain}.py"
        assigned = _self_assignments(path, cls.__name__)
        assert assigned == set(), f"{domain} 冒出了常驻状态 {sorted(assigned)} —— 那就该有钩子"
        hooks = [n.name for n in _cls(_tree(path), cls.__name__).body if isinstance(n, ast.FunctionDef)]
        assert not [h for h in hooks if h.startswith("_init_")], f"{domain} 不该有钩子"


def test_the_init_calls_every_hook_exactly_once() -> None:
    """组合类的 `__init__` **逐个显式**调用钩子（不用 `super()` 链：顺序要读得出来）。"""
    src = STORE_MOD.read_text(encoding="utf-8")
    init = next(
        n
        for n in _cls(_tree(STORE_MOD), "JobStore").body
        if isinstance(n, ast.FunctionDef) and n.name == "__init__"
    )
    calls: list[str] = []
    for n in ast.walk(init):
        if not isinstance(n, ast.Call):
            continue
        f = n.func
        if (
            isinstance(f, ast.Attribute)
            and isinstance(f.value, ast.Name)
            and len(n.args) == 1
            and isinstance(n.args[0], ast.Name)
            and n.args[0].id == "self"
        ):
            calls.append(f"{f.value.id}.{f.attr}")
    want = sorted(f"{DOMAINS[d][0].__name__}._init_{d.removeprefix('store_')}" for d in STATEFUL)
    assert sorted(c for c in calls if c.endswith(tuple(f"_init_{d.removeprefix('store_')}" for d in STATEFUL))) == want, calls
    for domain in STATEFUL:
        cls, _, _ = DOMAINS[domain]
        call = f"{cls.__name__}._init_{domain.removeprefix('store_')}(self)"
        assert src.count(call) == 1, f"{call} 在 hub/store.py 里出现 {src.count(call)} 次"
    # `_lock` 只有一个来源（`_AuthGuard.__init__`）——旧 `JobStore.__init__` 自建的那把
    # 会被它覆盖掉（一个被丢弃的锁对象），第十四刀顺手删了；这条钉住不再长回来。
    assert "_lock" not in _init_state(STORE_MOD, "JobStore", "__init__"), (
        "组合类又在自建锁——`_lock` 由 `_AuthGuard.__init__` 提供"
    )
    assert "_lock" in _init_state(AUTH_MOD, "_AuthGuard", "__init__"), "`_AuthGuard` 不再建锁"
    # B7-P1：调度协作者**恰好构造一次**，五个依赖全部按名注入（锁不是它自己造的）。
    ctor = [
        n
        for n in ast.walk(init)
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "Scheduler"
    ]
    assert len(ctor) == 1, f"Scheduler 构造了 {len(ctor)} 次"
    assert sorted(k.arg for k in ctor[0].keywords if k.arg) == [
        "clock",
        "job_dir",
        "last_heartbeat",
        "lease_workers",
        "lock",
    ], [k.arg for k in ctor[0].keywords]
    assert "SchedulingMixin._init_scheduling" not in src
    # B7-P2：租约协作者**恰好构造一次**，七个依赖全部按名注入（那两把旁路锁留在它内部）。
    lease_ctor = [
        n
        for n in ast.walk(init)
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "LeaseBook"
    ]
    assert len(lease_ctor) == 1, f"LeaseBook 构造了 {len(lease_ctor)} 次"
    assert sorted(k.arg for k in lease_ctor[0].keywords if k.arg) == [
        "clock",
        "job_dir",
        "last_heartbeat",
        "lease_workers",
        "ledger",
        "lock",
        "sched",
    ], [k.arg for k in lease_ctor[0].keywords]
    assert "LeaseMixin._init_leases" not in src
    # B7-P4b：账本协作者同样恰好构造一次，五个依赖按名注入（它是构造链的第一环）。
    ledger_ctor = [
        n
        for n in ast.walk(init)
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "Ledger"
    ]
    assert len(ledger_ctor) == 1, f"Ledger 构造了 {len(ledger_ctor)} 次"
    assert sorted(k.arg for k in ledger_ctor[0].keywords if k.arg) == [
        "clock",
        "job_root",
        "jsonl_path",
        "lock",
        "sched",
    ], [k.arg for k in ledger_ctor[0].keywords]
    assert "LedgerMixin._init_ledger" not in src
    # 唯一的两相回填：LeaseBook 建好后写回 Ledger.leases。
    assert "self.ledger.leases = self.leases" in src


def test_mixin_declarations_are_annotations_or_owned_constants() -> None:
    """混入类体里带注解的名字只有两种合法形态：

    * **裸注解**（`_leases: dict[str, float]`，无值）= 兄弟簇/组合类提供，本模块只声明；
    * **类常量**（`RESUME_PARTS: tuple[str, ...] = (…)`）= 本簇自己拥有——但那就必须**只有一份**
      （全六个混入里同名带值的只允许出现一次）。
    """
    valued: dict[str, str] = {}
    for domain, (cls, _, _) in DOMAINS.items():
        for n in _cls(_tree(HUB_DIR / f"{domain}.py"), cls.__name__).body:
            if not (isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name)):
                continue
            name = n.target.id
            if n.value is None:
                continue
            assert name not in valued, f"{domain}::{name} 与 {valued[name]} 各定义了一份（值不唯一）"
            valued[name] = domain
    # 唯一一个「带注解又有值」的常量（`tuple[str, ...]` 需要一个注解才写得清）；其余常量
    # 是无注解的普通 `Assign`，它们的唯一性由上一节的「实现名两两不交」一并钉住。
    assert sorted(valued) == ["RESUME_PARTS"], sorted(valued)
    assert valued["RESUME_PARTS"] == "store_offline"


def test_process_state_names_are_declared_only_by_the_composed_class() -> None:
    """`halt_workers` / `_workers` 的**赋值**只许出现在组合类里（域混入最多裸注解声明）。"""
    for domain, (cls, _, _) in DOMAINS.items():
        assigned = _self_assignments(HUB_DIR / f"{domain}.py", cls.__name__)
        for name in PROCESS_STATE:
            assert name not in assigned, f"{domain} 动了进程级状态 {name}"
    combo = _self_assignments(STORE_MOD, "JobStore")
    for name in PROCESS_STATE:
        assert name in combo, f"组合类没声明进程级状态 {name}"


# ───────────────────── ⑤ 依赖方向 / 账本 ─────────────────────


def test_the_mixins_only_import_downward() -> None:
    """六个混入（+ `hub.auth` / `hub.store`）的仓内依赖是登记过的那些（多一个就说明搬漏/搬多了）。"""
    for mod, allowed in ALLOWED_IMPORTS.items():
        dag.assert_remote_module(
            mod, allowed_project_imports=allowed, allowed_biz=ALLOWED_BIZ.get(mod, set())
        )


def test_the_composed_class_moved_below_the_mixins() -> None:
    """★ 第十五刀的使能缝：组合类的家必须在六个混入**上面**、在宿主**下面**。

    这是「下游要构造/注解 `JobStore`，而 `hub/*` 不得 import `hub_server`」那条约束的
    机械化形式——若哪天有人把 `JobStore` 搬回 `hub_server`，层号算术当场对不上。
    """
    for domain in DOMAINS:
        assert dag.LAYERS[f"hub.{domain}"] < dag.LAYERS["hub.store"], domain
    assert dag.LAYERS["hub.auth"] < dag.LAYERS["hub.store"]
    assert dag.LAYERS["hub.store"] < dag.LAYERS[hs.__name__]
    # 组合类的类体只剩 docstring + 两条协作者类型注解 + 构造 / note_worker / 转发壳。
    body = _cls(_tree(STORE_MOD), "JobStore").body
    members = [n for n in body if not (isinstance(n, ast.Expr) and isinstance(n.value, ast.Constant))]
    anns = [n for n in members if isinstance(n, ast.AnnAssign)]
    assert [n.target.id for n in anns if isinstance(n.target, ast.Name)] == [
        "ledger",
        "sched",
        "leases",
    ] and len(anns) == 3, [ast.unparse(n) for n in anns]
    fns = [n for n in members if isinstance(n, ast.FunctionDef)]
    assert [n.name for n in fns] == list(OWN_METHODS), [n.name for n in fns]


def test_the_mixins_never_import_each_other() -> None:
    """★ 跨域调用**一律经 `self`**：混入之间零 import（有边就不是「一个对象一把锁」了）。"""
    siblings = {f"hub.{d}" for d in DOMAINS}
    for domain in DOMAINS:
        tree = _tree(HUB_DIR / f"{domain}.py")
        got = set()
        for n in ast.walk(tree):
            if isinstance(n, ast.ImportFrom) and n.module:
                got.add(n.module)
            elif isinstance(n, ast.Import):
                got.update(a.name for a in n.names)
        assert siblings & got == set(), f"{domain}.py import 了兄弟混入 {siblings & got}"
        # 组装模块的名字从**对象**取（`hs.__name__`），不写带引号的字面量：
        # `tests/test_subproc_util.py` 按带引号的 argv 元素扫「起真服务进程」，写死会误伤
        # （第十/十一刀连踩两次，这是第三次）。从对象取还更强：改名也不会失效。
        assert hs.__name__ not in got, f"{domain}.py 反向 import 了组装模块"
    # B7-P1/P2：两个协作者同样**谁都不 import**（只靠 `common.protocol`），更不 import 组合类。
    for collaborator in ("store_scheduling.py", "store_leases.py", "store_ledger.py"):
        got = set()
        for n in ast.walk(_tree(HUB_DIR / collaborator)):
            if isinstance(n, ast.ImportFrom) and n.module:
                got.add(n.module)
            elif isinstance(n, ast.Import):
                got.update(a.name for a in n.names)
        assert got & (siblings | {hs.__name__}) == set(), (collaborator, got)


def test_the_layers_match_the_ledger() -> None:
    """层号是算出来的：五个混入 + 调度协作者只靠协议层（L0），`store_offline` ⇒ L1，全在宿主下面。"""
    host_key = hs.__name__  # 不写带引号的组装模块名（`test_subproc_util` 的 spawn marker）
    for domain in DOMAINS:
        lv = dag.LAYERS[f"hub.{domain}"]
        assert lv < dag.LAYERS[host_key], domain
    assert dag.LAYERS["hub.store_scheduling"] == 0
    assert dag.LAYERS["hub.store_scheduling"] < dag.LAYERS["hub.store"]
    assert dag.LAYERS["hub.store_ledger"] == 0
    assert dag.LAYERS["hub.store_ledger"] < dag.LAYERS["hub.store"]
    assert dag.LAYERS["hub.store_leases"] == 0
    assert dag.LAYERS["hub.store_leases"] < dag.LAYERS["hub.store"]
    assert dag.LAYERS["hub.store_offline"] == 1
    for domain in (*STATEFUL, "store_results"):
        assert dag.LAYERS[f"hub.{domain}"] == 0, domain


def test_the_offline_writer_moved_with_its_only_caller() -> None:
    """`_write_bytes` 的唯一调用方是离线簇 ⇒ 它随簇搬走，`hub_server` 不再留一份。"""
    assert hasattr(offline_mod, "_write_bytes"), "store_offline 少了 _write_bytes"
    assert not hasattr(hs, "_write_bytes"), "hub_server 还留着一份 _write_bytes（搬漏）"
    def _calls(path: Path) -> int:
        return sum(
            1
            for n in ast.walk(_tree(path))
            if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "_write_bytes"
        )

    # 9 = 原有 5 处（自回传产物）+ 并入 origin 的 4 处（交付镜像 it-NNN 三件 + 活动权重指针）
    #     − 1（2026-10-15 后缀约定：权重/动量那处两形态各写各的名字，两个显式调用并成一个
    #     `for name, blob in to_write.items()` 循环）
    #     + 1（2026-10-15 幂等自愈：`_heal_round` 给「形态没到位」的名字补落，同一份内容）
    assert _calls(HUB_DIR / "store_offline.py") == 9, "离线簇的 _write_bytes 调用点变了"
    for other in DOMAINS:
        if other != "store_offline":
            assert _calls(HUB_DIR / f"{other}.py") == 0, f"{other} 里冒出了 _write_bytes 调用"
    assert "def _write_bytes" not in HUB_SERVER.read_text(encoding="utf-8"), (
        "hub_server 又定义了一份 _write_bytes"
    )


# ───────────────────── ⑥ ★ 功能性 ─────────────────────


def test_cross_domain_call_chain_works_on_one_object(tmp_path: Path) -> None:
    """★ 跨域链路真的连通（经 `self`）：发布 → 认领 → 计量，落点全在**同一个**对象上。

    这条是「混入 vs 协作对象」的正面证明：`publish`（账本簇）→ `claim_outcome`（租约簇，内部又经
    `self._job_priority_locked` 读调度簇的 `_claimed` / `self._job_dir` 读账本簇）→
    `record_payload_sent`（计量簇），三簇的状态都写在同一个实例上。
    """
    store = hs.JobStore(tmp_path / "jobs", tmp_path / "log.jsonl")
    jid = "j" * 16
    store.publish(jid, {"payload_sha256": "0" * 64}, b"payload-bytes")
    rows = [e for e in store._read_ledger() if e.get("job_id") == jid]
    assert rows and rows[0]["event"] == "job_pending", f"publish 没写 job_pending：{rows}"
    assert (store.job_root / jid).is_dir(), "publish 没落 job 目录"
    assert store.ledger_offset() > 0, "账本缓存没跟进到字节（H6 增量读）"

    out = store.claim_outcome(LeaseSpec(jid, mode="exclusive", worker_id="w1"))
    assert out.ok, out
    # 租约簇自己那份 —— 全是公开读数：`lease_worker` / `result_token_ok` / `inflight`
    # （`inflight` 只收「活」租约，而活 = 心跳晚于 claim 时刻，所以它也反向证了心跳落过）
    assert store.lease_worker(jid) == "w1", "claim 没设租约"
    assert store.result_token_ok(jid, out.token) is True, "claim 没记 owner token"
    assert jid in store.inflight(), "claim 没记心跳（租约不活）"
    # 调度簇那份（跨域：`_claim_locked` 里经 `self` 推 epoch / 写 `_claimed`）
    assert store.scheduling_facts(jid)["claimed"] is True, "claim 没写调度簇的 _claimed"
    assert store.scheduling_epoch() >= 1, "claim 没推 epoch"

    store.record_payload_sent(jid, 10)
    assert store.wire_stats(jid) == {"sent_bytes": 10}
    store.record_result_recv(jid, 4)
    assert store.wire_stats(jid)["recv_bytes"] == 4


def test_one_lock_governs_even_the_most_independent_domain(tmp_path: Path) -> None:
    """★ 同一把锁：持有 `store._lock` 时，计量簇（零互调的那块）也必须被挡住。

    这是「一把锁是不变式」那条判据的功能性对账——若哪天有人给某个簇配了自己的锁，这条会挂：
    它证明 `_lock` 是**同一个对象**，而不只是「同名属性」。
    """
    store = hs.JobStore(tmp_path / "jobs", tmp_path / "log.jsonl")
    done = threading.Event()

    def _reader() -> None:
        store.wire_stats("j" * 16)
        done.set()

    store._lock.acquire()
    try:
        t = threading.Thread(target=_reader, daemon=True)
        t.start()
        assert not done.wait(0.3), "wire_stats 没被 store._lock 挡住 ⇒ 它不是同一把锁"
    finally:
        store._lock.release()
    assert done.wait(5.0), "释放锁之后读者仍没动静"
