"""P0-1 第十四刀：主循环生命周期协作对象的契约与通电测试。"""

from __future__ import annotations

import ast
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import Mock, patch

NN_ROOT = Path(__file__).resolve().parents[2]
LIFE_PY = NN_ROOT / "trainer/loop_lifecycle.py"
CORE_PY = NN_ROOT / "trainer/loop_core.py"
CLUSTER = (
    "resume_state",
    "run",
    "run_one_round",
    "stop_reason",
    "collect_child",
    "finish_course",
    "park_after_completion",
    "setup",
    "setup_common",
    "evalboard_idle",
)
ROOT_SHELLS = {
    "resume_state": "resume_state",
    "run": "run",
    "run_one_round": "run_one_round",
    "stop_reason": "stop_reason",
    "collect_child": "collect_child",
    "finish_course": "finish_course",
    "_park_after_completion": "park_after_completion",
    "_setup": "setup",
    "_setup_common": "setup_common",
    "_evalboard_idle": "evalboard_idle",
}
CLUSTER_MODULE_NAMES = (
    "WAIT_RETRY_SEC",
    "_course_file_fp",
    "kickstart_startup_check",
    "paired_seed_startup_check",
    "KICKSTART_DEFAULT_WARN",
    "_kickstart_baseline_row",
    "should_park_on_done",
)
TOP_IMPORTS = frozenset(
    {
        "common.distribution",
        "worker.breaker",
        "biz.course",
        "worker.events",
        "worker.loop_guards_trip",
        "common.log",
        "common.paths",
        "trainer.loop_guards",
        "worker.loop_round",
        "trainer.loop_steps",
        "trainer.dispatch_queue",
        "worker.resume",
        "trainer.rollout_phase",
        "worker.train_ledger",
    }
)
STDLIB_IMPORTS = frozenset(
    {
        "collections.abc",
        "dataclasses",
        "subprocess",
        "sys",
        "threading",
        "time",
        "pathlib",
        "typing",
    }
)
FORBIDDEN_IMPORTS = frozenset(
    {
        "trainer.loop_core",
        "trainer.loop_eval",
        "trainer.loop_remote_drive",
        "trainer.loop_round_steps",
        "trainer.loop_volume",
    }
)


def _cls(path: Path, name: str) -> ast.ClassDef:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    return next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == name)


def _methods(path: Path, name: str) -> dict[str, ast.FunctionDef]:
    return {n.name: n for n in _cls(path, name).body if isinstance(n, ast.FunctionDef)}


def _host_names(path: Path, name: str) -> set[str]:
    out: set[str] = set()
    for method in _methods(path, name).values():
        for node in ast.walk(method):
            if (
                isinstance(node, ast.Attribute)
                and isinstance(node.value, ast.Attribute)
                and node.value.attr == "_host"
                and isinstance(node.value.value, ast.Name)
                and node.value.value.id == "self"
            ):
                out.add(node.attr)
    return out


def test_members_live_only_in_the_collaborator() -> None:
    home = _methods(LIFE_PY, "LoopLifecycle")
    core = _methods(CORE_PY, "TrainingLoop")
    assert set(CLUSTER) <= set(home)
    assert set(ROOT_SHELLS) <= set(core)
    for shell, target in ROOT_SHELLS.items():
        assert len(core[shell].body) == 1
        call = core[shell].body[0]
        assert isinstance(call, (ast.Expr, ast.Return)) and isinstance(call.value, ast.Call)
        assert ast.unparse(call.value.func) == f"self.lifecycle.{target}"
    for old in ("_park_after_completion", "_setup", "_setup_common", "_evalboard_idle"):
        assert old not in home
    life_attrs = {
        n.attr
        for m in home.values()
        for n in ast.walk(m)
        if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name) and n.value.id == "self"
    }
    assert life_attrs - set(home) == {"_host"}


def test_host_surface_is_closed_and_private_state_is_not_duplicated() -> None:
    from trainer.loop_lifecycle import LifecycleHost, LoopLifecycle

    props = {n for n, v in vars(LifecycleHost).items() if isinstance(v, property)}
    methods = {
        n
        for n, v in vars(LifecycleHost).items()
        if callable(v) and not isinstance(v, property) and not n.startswith("__")
    }
    assert (
        _host_names(LIFE_PY, "LoopLifecycle")
        == props | set(LifecycleHost.__annotations__) | methods
    )
    node = next(
        n
        for n in _cls(LIFE_PY, "LoopLifecycle").body
        if isinstance(n, ast.FunctionDef) and n.name == "__init__"
    )
    assert isinstance(node, ast.FunctionDef) and node.name == "__init__"
    assert len(node.body) == 1 and isinstance(node.body[0], ast.Assign)
    assert ast.unparse(node.body[0].targets[0]) == "self._host"
    assert not hasattr(LoopLifecycle, "_ledger")
    assert not hasattr(LoopLifecycle, "_tripped")


def test_module_level_names_have_no_old_aliases() -> None:
    import trainer.loop_core as core
    import trainer.loop_lifecycle as life

    for name in CLUSTER_MODULE_NAMES:
        assert hasattr(life, name)
        assert not hasattr(core, name)
    assert hasattr(core, "run_inspect")
    assert not hasattr(life, "run_inspect")


def test_top_level_imports_are_closed_and_have_no_reverse_edges() -> None:
    tree = ast.parse(LIFE_PY.read_text(encoding="utf-8"))
    got: set[str] = set()
    for n in tree.body:
        if isinstance(n, ast.Import):
            got.update(a.name for a in n.names)
        elif isinstance(n, ast.ImportFrom) and n.module:
            got.add(n.module)
    assert got & FORBIDDEN_IMPORTS == set()
    assert got >= TOP_IMPORTS
    assert got - TOP_IMPORTS - STDLIB_IMPORTS - {"__future__"} == set()


def test_one_round_runs_through_the_collaborator() -> None:
    from trainer.loop_core import TrainingLoop
    from trainer.loop_lifecycle import LoopLifecycle
    from worker.loop_round import (
        ROUND_NEXT,
        ROUND_RETRY,
        RoundOutcome,
        RoundYieldError,
        finish,
        wait_for,
    )

    obj = TrainingLoop.__new__(TrainingLoop)
    obj.lifecycle = LoopLifecycle(obj)
    seen: list[int] = []

    def ok_step(ctx: Any) -> Any:
        seen.append(ctx.it)
        return finish(ROUND_NEXT)

    cast(Any, obj).round_steps = lambda: [ok_step]
    out = obj.run_one_round(7)
    assert isinstance(out, RoundOutcome)
    assert out.status == ROUND_NEXT and seen == [7]

    def boom_step(ctx: Any) -> Any:
        raise ValueError("引擎炸了")

    def fake_failure(e: BaseException, it: int, backoff: bool) -> RoundOutcome:
        assert isinstance(e, ValueError) and backoff is True
        return RoundOutcome(ROUND_RETRY, it)

    cast(Any, obj).round_steps = lambda: [boom_step]
    cast(Any, obj).round_failure = fake_failure
    assert obj.run_one_round(8).status == ROUND_RETRY
    cast(Any, obj).round_steps = lambda: [lambda ctx: wait_for("等 job")]
    try:
        obj.run_one_round(9)
    except RoundYieldError:
        pass
    else:  # pragma: no cover
        raise AssertionError("让位没有响亮报错")


def test_resume_state_reads_live_host_and_ledger() -> None:
    from trainer.loop_core import TrainingLoop
    from trainer.loop_lifecycle import LoopLifecycle

    obj = TrainingLoop.__new__(TrainingLoop)
    obj.land_start_it(4)
    obj.land_rotate_seed(19)
    obj.land_soft_remediate_count(2)
    obj.land_training_totals(3.5, 8.0)
    obj.land_consec_fail(1)
    from worker.loop_guards_trip import GuardTrip

    obj.guard_trip = cast(GuardTrip, SimpleNamespace(kl_streak=3, ent_peak=0.25))
    obj.land_ledger(
        cast(
            Any,
            SimpleNamespace(
                verdicts=[SimpleNamespace(verdict="PASS")],
                last_verdict="PASS",
                iterations_n=3,
                next_it=4,
            ),
        )
    )
    state = LoopLifecycle(obj).resume_state()
    assert state.start_it == 4 and state.rotate_seed == 19
    assert state.kl_streak == 3 and state.ent_peak == 0.25
    assert state.verdicts == ("PASS",) and state.next_it == 4
    obj.land_ledger(None)
    assert LoopLifecycle(obj).resume_state().last_verdict is None


def test_finish_course_orders_side_effects_and_clears_stop() -> None:
    from trainer.loop_lifecycle import LoopLifecycle

    host = Mock()
    host.args = SimpleNamespace(iters=5)
    host.stop_cause = "iters"
    host.stop_detail = "done"
    host.jsonl_path = Path("training_log.jsonl")
    child = Mock()
    child.poll.return_value = None
    host.collect_child_handle = child
    calls: list[str] = []
    host.sync_cloud_halt.side_effect = lambda *a: calls.append("halt")
    host.drain_pending_eval.side_effect = lambda **kw: calls.append("drain")
    host.clear_stop.side_effect = lambda: calls.append("clear")
    with patch("trainer.loop_lifecycle.write_run_complete") as write:
        LoopLifecycle(host).finish_course(5)
    child.terminate.assert_called_once_with()
    host.set_collect_child.assert_called_once_with(None)
    assert calls == ["halt", "drain", "clear"]
    assert write.call_args.args[2] == 5
    assert write.call_args.kwargs["cause"] == "iters"


def test_evalboard_idle_reuses_live_thread_handle() -> None:
    from trainer.loop_lifecycle import LoopLifecycle

    host = Mock()
    host.eb_window = Mock()
    host.eb_thread = None
    host.bun = "bun"
    host.args = SimpleNamespace(out="run")
    host.traj_dir = Path("run/it1")
    thread = Mock()
    with (
        patch("worker.eval_heartbeat.write_state"),
        patch("trainer.batch_eval.maybe_dispatch_batch", return_value=thread),
    ):
        LoopLifecycle(host).evalboard_idle(1, None)
    host.eb_window.set.assert_called_once_with()
    assert host.eb_thread is thread
