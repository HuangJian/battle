"""in-loop 评估协作对象的契约守卫：`TrainingSteps` → `EvalSupport`
（P0-1 第十一刀，2026-11-28）。

`TrainingEval` 混入改成 `EvalSupport` 协作对象：十五个成员（去掉 `_eval_on_round`
占位后）与八个私有槽位搬家；共享的 `_eval_thread` / `_eval_gate` 仍归宿主，经活
property 读取、经 `land_eval_handles()` 一次交接。`TrainingSteps` 只继承
`TrainingRemote`，组合根 MRO 13 → 12；旧方法名由组合根的一行壳保留。

本文件钉住定义归属、MRO 无评估混入、状态归属唯一、跨模块具名交棒、顶层 import
闭合，以及账本 → 宿主 → 评估的同实例流式交棒。
"""

from __future__ import annotations

import ast
import time
from pathlib import Path
from types import SimpleNamespace
from typing import cast

NN_ROOT = Path(__file__).resolve().parents[2]
EVAL_PY = NN_ROOT / "trainer" / "loop_eval.py"
STEPS_PY = NN_ROOT / "trainer" / "loop_steps.py"
LEDGER_PY = NN_ROOT / "trainer" / "loop_ledger.py"

CLUSTER = (
    "eval_policy_cfg",
    "course_stopped",
    "eval_open_threads",
    "timing",
    "join_sec",
    "eval_course_fp",
    "eval_join_soft_sec",
    "sweep_eval_tail",
    "join_eval",
    "dispatch_delayed_eval",
    "dispatch_eval_round",
    "eval_covered",
    "uncovered_eval_rounds",
    "backfill_eval_gaps",
    "drain_pending_eval",
)

#: 归评估对象的八个槽位；共享 `_eval_thread` / `_eval_gate` 仍住组合根。
CLUSTER_SLOTS = (
    "eval_tail",
    "eval_tail_start",
    "eval_join_sec",
    "_eval_drain_thread",
    "_eval_rt",
    "eval_backfill",
    "_eval_open",
    "_eval_pending_m",
)

#: 结算协作对象对评估簇的跨模块交棒（P0-1 第六/十一刀）。
CROSS_MODULE_HANDS = (
    ("log_report", "set_eval_thread", "Call"),
    ("record_iteration", "eval_join_sec", "Load"),
    ("view", "eval_thread", "Load"),
)

TOP_LEVEL_ALLOWED = {
    "__future__",
    "dataclasses",
    "json",
    "threading",
    "time",
    "pathlib",
    "typing",
    "trainer.eval_m1",
    "common.log",
    # `common.runtime` 是 L0、stdlib-only 的并发所有者。
    "common.runtime",
}

DI_MODULES = (
    "trainer.eval_dispatch",
    "worker.eval_yield",
    "trainer.dispatch_queue",
    "worker.archive",
)


def _tree(path: Path) -> ast.Module:
    return ast.parse(path.read_text(encoding="utf-8"))


def _class_node(path: Path, cls: str) -> ast.ClassDef:
    return next(n for n in ast.walk(_tree(path)) if isinstance(n, ast.ClassDef) and n.name == cls)


def _methods(path: Path, cls: str) -> dict[str, ast.FunctionDef]:
    node = _class_node(path, cls)
    return {m.name: m for m in node.body if isinstance(m, ast.FunctionDef)}


def _declared(path: Path, cls: str) -> set[str]:
    node = _class_node(path, cls)
    return {
        m.target.id
        for m in node.body
        if isinstance(m, ast.AnnAssign) and isinstance(m.target, ast.Name)
    }


def _self_attr_roles(fn: ast.FunctionDef) -> dict[str, set[str]]:
    roles: dict[str, set[str]] = {}
    for sub in ast.walk(fn):
        if (
            isinstance(sub, ast.Attribute)
            and isinstance(sub.value, ast.Name)
            and sub.value.id == "self"
        ):
            roles.setdefault(sub.attr, set()).add(
                "Store" if isinstance(sub.ctx, ast.Store) else "Load"
            )
    return roles


def _top_level_imports(path: Path) -> set[str]:
    out: set[str] = set()
    for node in _tree(path).body:
        body = node.body if isinstance(node, ast.If) else [node]
        for n in body:
            if isinstance(n, ast.Import):
                out.update(a.name for a in n.names)
            elif isinstance(n, ast.ImportFrom) and n.module:
                out.add(n.module)
    return out


def _in_function_imports(path: Path) -> set[str]:
    out: set[str] = set()
    for fn in [n for n in ast.walk(_tree(path)) if isinstance(n, ast.FunctionDef)]:
        for sub in ast.walk(fn):
            if isinstance(sub, ast.ImportFrom) and sub.module:
                out.add(sub.module)
            elif isinstance(sub, ast.Import):
                out.update(a.name for a in sub.names)
    return out


# ─────────────────────────────── 定义面 ───────────────────────────────


def test_cluster_is_defined_in_loop_eval_only() -> None:
    """十五个成员只定义在 `EvalSupport`，旧组合点不得再有同名实现。"""
    in_eval = set(_methods(EVAL_PY, "EvalSupport")) - {"__init__"}
    in_steps = set(_methods(STEPS_PY, "TrainingSteps"))
    assert set(CLUSTER) <= in_eval, sorted(set(CLUSTER) - in_eval)
    assert not (set(CLUSTER) & in_steps)
    assert in_eval == set(CLUSTER), sorted(in_eval ^ set(CLUSTER))


def test_composition_keeps_eval_out_of_the_mro() -> None:
    from trainer.loop_core import TrainingLoop
    from trainer.loop_guards import TrainingGuards
    from trainer.loop_lifecycle import LoopLifecycle
    from trainer.loop_round_steps import RoundSteps
    from trainer.loop_steps import TrainingSteps

    assert TrainingSteps.__bases__ == (object,)
    assert TrainingSteps.__mro__[1] is object
    assert TrainingLoop.__bases__ == (
        RoundSteps,
        TrainingSteps,
        TrainingGuards,
    )
    assert LoopLifecycle not in TrainingLoop.__mro__
    assert all("Eval" not in base.__name__ for base in TrainingLoop.__bases__)
    assert TrainingLoop._eval_on_round.__module__ == "trainer.loop_core"


# ─────────────────────────────── 状态面 ───────────────────────────────


def test_eval_slots_are_initialized_only_in_the_collaborator() -> None:
    from trainer.loop_eval import EvalSupport

    node = _class_node(EVAL_PY, "EvalSupport")
    init = next(m for m in node.body if isinstance(m, ast.FunctionDef) and m.name == "__init__")
    stores = {
        sub.attr
        for sub in ast.walk(init)
        if isinstance(sub, ast.Attribute)
        and isinstance(sub.ctx, ast.Store)
        and isinstance(sub.value, ast.Name)
        and sub.value.id == "self"
    }
    assert set(CLUSTER_SLOTS) <= stores
    assert not (set(CLUSTER_SLOTS) & _declared(STEPS_PY, "TrainingSteps"))
    support = object.__new__(EvalSupport)
    assert not hasattr(support, "eval_tail")


def test_cross_module_hands_are_the_declared_ones() -> None:
    """账本协作对象只经具名宿主面交棒，不直接碰评估簇的八个私有槽。"""
    methods = _methods(LEDGER_PY, "IterLedger")
    found: set[tuple[str, str, str]] = set()
    for name, fn in methods.items():
        for attr, roles in _self_attr_roles(fn).items():
            assert not (roles & set(CLUSTER_SLOTS) & {ast.Store}), (name, attr)
            if "Load" in roles:
                found.add((name, attr, "Load"))
        for node in ast.walk(fn):
            if (
                isinstance(node, ast.Attribute)
                and isinstance(node.ctx, ast.Load)
                and isinstance(node.value, ast.Attribute)
                and node.value.attr == "_host"
                and isinstance(node.value.value, ast.Name)
                and node.value.value.id == "self"
            ):
                found.add((name, node.attr, "Load"))
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and isinstance(node.func.value, ast.Attribute)
                and node.func.value.attr == "_host"
            ):
                found.add((name, node.func.attr, "Call"))
    called = {(name, attr) for name, attr, role in found if role == "Call"}
    hands = {
        row
        for row in found
        if row[1] in {"set_eval_thread", "eval_join_sec", "eval_thread"}
        and not (row[2] == "Load" and (row[0], row[1]) in called)
    }
    assert hands == set(CROSS_MODULE_HANDS), sorted(hands ^ set(CROSS_MODULE_HANDS))


# ─────────────────────────────── 依赖面 ───────────────────────────────


def test_top_level_import_surface_is_closed() -> None:
    got = _top_level_imports(EVAL_PY)
    assert got <= TOP_LEVEL_ALLOWED, sorted(got - TOP_LEVEL_ALLOWED)


def test_di_targets_are_lazy_only() -> None:
    top = _top_level_imports(EVAL_PY)
    inside = _in_function_imports(EVAL_PY)
    for mod in DI_MODULES:
        assert mod not in top, f"{mod} 被提到顶层了——测试的 patch 目标会漂"
    assert "trainer.eval_dispatch" in inside and "worker.eval_yield" in inside


def test_loop_eval_does_not_import_the_facade_or_core() -> None:
    got = _top_level_imports(EVAL_PY) | _in_function_imports(EVAL_PY)
    assert "trainer.loop_steps" not in got
    assert "trainer.loop_core" not in got


# ─────────────────────────────── 功能性 ───────────────────────────────


class _AliveThread:
    """假线程：报告自己还活着（交棒路径要它）。"""

    def __init__(self) -> None:
        self.joins: list[float | None] = []

    def is_alive(self) -> bool:
        return True

    def join(self, timeout: float | None = None) -> None:
        self.joins.append(timeout)


def test_stream_report_thread_hands_off_across_the_module_boundary() -> None:
    """★ 账本写宿主共享句柄，评估读同一宿主并把未完成尾巴交棒给下一轮。"""
    from trainer.loop_eval import EvalSupport, EvalSupportHost
    from trainer.loop_ledger import IterLedger, IterLedgerHost

    thread = _AliveThread()
    report = {
        "_eval_thread": thread,
        "_stream": {
            "rollout_sec": 1.0,
            "ppo_sec": 2.0,
            "steps": 10,
            "chunks": 2,
            "agg": {"kl": 0.0},
        },
        "games": 4,
        "winRate": 0.5,
    }
    host = SimpleNamespace(
        args=SimpleNamespace(mode="per-tick", eval_window_sec=60),
        report=report,
        stream_meta={},
        eval_thread=None,
        eval_gate=None,
        node_rollout_sec=None,
        last_dist_cfg={"policy": {"evalJoinSoftSec": 0}},
    )
    host.set_eval_thread = lambda value: setattr(host, "eval_thread", value)

    def land_handles(thread, gate) -> None:
        host.eval_thread = thread
        host.eval_gate = gate

    host.land_eval_handles = land_handles
    host._eval_on_round = lambda it: False
    support = EvalSupport(cast(EvalSupportHost, host))

    IterLedger(cast(IterLedgerHost, host)).log_report(5, time.time())
    assert support.timing().round_thread is thread, "stream 报告的线程句柄没进在飞轮"
    support.join_eval(5)

    view = support.timing()
    assert view.tail is not None, "没跑完的尾巴应交棒给下一轮 rollout 边界"
    assert view.tail[0] is thread
    assert thread.joins == [], f"缺省不该站等：{thread.joins}"
    assert view.tail_start is None, "交棒后时间基准复位"
