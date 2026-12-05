"""P0-1 第十三刀：四叶护栏协作对象与共享 sink 的契约守卫。"""

from __future__ import annotations

import ast
import json
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from tests.helpers import source_scan
from tests.trainer.guard_fixtures import GuardHost

NN_ROOT = Path(__file__).resolve().parents[2]
HOMES = {
    "worker/loop_guards_trip.py": ("GuardTrip", ("_breaker", "_stop_loss")),
    "worker/loop_guards_leg.py": ("GuardLeg", ("_kickstart_burn", "_paired_kill", "burn_view", "land_burn_streak")),
    "worker/loop_guards_gate.py": (
        "GuardGate",
        ("_gate", "_apply_verdict", "_warn_min_train_unreachable", "_budget_hard_cut"),
    ),
    "worker/loop_guards_sweep.py": ("GuardSweep", ("_rotate_cleanup",)),
}


def _methods(rel: str, cls: str) -> set[str]:
    tree = ast.parse((NN_ROOT / rel).read_text(encoding="utf-8"))
    node = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == cls)
    return {n.name for n in node.body if isinstance(n, ast.FunctionDef)}


def _imports(rel: str) -> set[str]:
    tree = ast.parse((NN_ROOT / rel).read_text(encoding="utf-8"))
    return {alias.name for n in tree.body if isinstance(n, ast.Import) for alias in n.names} | {
        n.module or "" for n in tree.body if isinstance(n, ast.ImportFrom)
    }


@pytest.fixture(autouse=True)
def _gate_halt_files(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("NN_GATE_HALT", str(tmp_path / "gate-halt.json"))
    monkeypatch.setenv("NN_GATE_HALT_APPLIED", str(tmp_path / "gate-halt.applied.json"))
    monkeypatch.setenv("NN_GATE_HALT_LEG", "local")


def test_four_leaves_are_objects_and_root_keeps_only_shared_sinks() -> None:
    from trainer.loop_core import TrainingLoop
    from trainer.loop_guards import TrainingGuards

    assert TrainingGuards.__bases__ == (object,)
    assert _methods("trainer/loop_guards.py", "TrainingGuards") == {
        "guard_state",
        # 三个公开写面（第一百六十八刀）：用例种子走具名入口，不再裸写私有槽。
        "land_ledger",
        "land_cloud_halted",
        "land_soft_remediate_count",
        "_ledger_apply",
        "_is_soft_verdict",
        "_gate_halt_mode",
        "_sync_cloud_halt",
    }
    for rel, (cls, members) in HOMES.items():
        assert set(members) <= _methods(rel, cls)
        assert getattr(TrainingLoop, cls, None) is None
        assert cls not in TrainingLoop.__mro__


def test_leaf_dependencies_never_point_back_to_orchestration() -> None:
    forbidden = {
        "trainer.loop_core",
        "trainer.loop_guards",
        "trainer.loop_lifecycle",
        "trainer.loop_round_steps",
    }
    for rel in HOMES:
        assert not (_imports(rel) & forbidden), rel


def test_patch_anchors_stay_in_the_shared_root() -> None:
    root = source_scan.logic_module(str(NN_ROOT), "loop_guards.py").read_text(encoding="utf-8")
    assert "set_cloud_halt" in root
    assert "common.distribution" in root


def _rows(values: list[float | None]) -> list[dict]:
    return [
        {"event": "eval_summary", "iter": i, "winRate": value, "games": 50}
        for i, value in enumerate(values)
    ]


def test_trip_breaker_really_trips_on_nonfinite(tmp_path: Path) -> None:
    host = GuardHost(tmp_path)
    host.agg["kl"] = float("nan")
    assert host.trip._breaker(7) is True
    assert "non-finite" in (host.tripped or "")
    assert host.stop_cause == "breaker"
    assert any(e.get("verdict") == "ABORT" for e in host.events)


def test_trip_stop_loss_needs_two_consecutive_significant_rounds(tmp_path: Path) -> None:
    host = GuardHost(tmp_path, mode="intent")
    rec = {"delta": -0.1, "games": 400, "winRate": 0.5}
    assert host.trip._stop_loss(5, rec) is False
    assert host.trip._stop_loss(6, rec) is True
    assert host.stop_cause == "stop_loss"


def test_leg_kickstart_burn_really_stops_the_leg(tmp_path: Path) -> None:
    (tmp_path / "eval_log.jsonl").write_text(
        "".join(json.dumps(row) + "\n" for row in _rows([0.35, 0.29, 0.28, 0.27])),
        encoding="utf-8",
    )
    host = GuardHost(tmp_path, kickstart_ref=True, kickstart_burn={"mode": "baseline"})
    assert host.leg._kickstart_burn(3) is True
    assert host.burn_view().streak == 3
    assert host.stop_cause == "kickstart_burn"


def test_leg_paired_kill_is_inert_without_a_paired_course(tmp_path: Path) -> None:
    host = GuardHost(tmp_path)
    assert host.leg._paired_kill(5) is False
    assert host.events == []


def test_gate_budget_hard_cut_really_stops(tmp_path: Path) -> None:
    started = datetime.now() - timedelta(hours=10)
    (tmp_path / "training_log.jsonl").write_text(
        json.dumps({"event": "run_start", "time": started.strftime("%Y-%m-%d %H:%M:%S")}) + "\n",
        encoding="utf-8",
    )
    host = GuardHost(tmp_path, max_hours=1.0)
    assert host.gate._budget_hard_cut(9) is True
    assert host.stop_cause == "max_hours"


def test_gate_is_inert_without_a_gates_block(tmp_path: Path) -> None:
    host = GuardHost(tmp_path)
    assert host.gate._gate(3) is False
    host.gate._warn_min_train_unreachable(
        3, SimpleNamespace(min_train_samples=None), SimpleNamespace(iters=0, cur_iter=0)
    )


def test_sweep_really_rotates_the_iter_dirs(tmp_path: Path) -> None:
    for name in ("it1", "it2", "it3"):
        (tmp_path / name).mkdir()
    host = GuardHost(tmp_path, keep_iters=1)
    host.sweep._rotate_cleanup(3)
    assert not (tmp_path / "it1").exists()
    assert not (tmp_path / "it2").exists()
    assert (tmp_path / "it3").exists()


def test_root_ledger_view_advances_by_increment() -> None:
    seen: list[str] = []

    class View:
        def apply_event(self, event: dict) -> None:
            seen.append(event["event"])

    host = GuardHost(Path("."))
    host.land_ledger(View())
    host._ledger_apply({"event": "iteration"})
    assert seen == ["iteration"]
    host.land_ledger(None)
    host._ledger_apply({"event": "iteration"})


def test_patch_anchor_really_intercepts_the_cloud_halt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sent: list[tuple[str, str, bool]] = []

    def fake(url: str, token: str, halt: bool, **kw: Any) -> bool:
        sent.append((url, token, halt))
        return True

    monkeypatch.setattr("trainer.loop_guards.set_cloud_halt", fake, raising=True)
    host = GuardHost(tmp_path, remote_hub_url="http://hub", remote_token="tok")
    host._sync_cloud_halt(5, "ABORT")
    host._sync_cloud_halt(6, "ABORT")
    assert sent == [("http://hub", "tok", True)]


def test_wall_clock_is_only_used_by_the_budget_guard() -> None:
    users: list[str] = []
    for rel, (cls, _members) in HOMES.items():
        tree = ast.parse((NN_ROOT / rel).read_text(encoding="utf-8"))
        node = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == cls)
        for fn in node.body:
            if isinstance(fn, ast.FunctionDef) and any(
                isinstance(n, ast.Attribute) and n.attr in {"time", "mktime", "strptime"}
                for n in ast.walk(fn)
            ):
                users.append(fn.name)
    assert sorted(users) == ["_budget_hard_cut", "_gate"]


def test_sweep_removes_terminal_leftovers_but_keeps_open_ones(tmp_path: Path) -> None:
    job_root = tmp_path / "remote-jobs"
    jsonl = tmp_path / "training_log.jsonl"
    (tmp_path / "it5").mkdir()

    def job(jid: str, it: int, *, result: bool = False, fail: bool = False) -> Path:
        path = job_root / jid
        path.mkdir(parents=True)
        (path / "manifest.json").write_text(json.dumps({"job_id": jid, "it": it}), encoding="utf-8")
        if result:
            (path / "result").mkdir()
            (path / "result" / "result.json").write_text("{}", encoding="utf-8")
        if fail:
            (path / "fail.json").write_text("{}", encoding="utf-8")
        return path

    done = job("done", 3, result=True)
    failed = job("failed", 3, fail=True)
    cancelled = job("cancelled", 3)
    fresh = job("fresh", 5, fail=True)
    open_ = job("open", 3)
    jsonl.write_text(
        "".join(
            json.dumps(row) + "\n"
            for row in [
                {"event": "job_pending", "job_id": "cancelled", "it": 3, "ts": 1.0},
                {"event": "job_cancelled", "job_id": "cancelled", "it": 3, "ts": 2.0},
                {"event": "job_pending", "job_id": "open", "it": 3, "ts": 3.0},
            ]
        ),
        encoding="utf-8",
    )
    host = GuardHost(tmp_path, keep_iters=1, remote_job_root=str(job_root))
    host.sweep._rotate_cleanup(5)
    assert not done.exists() and not failed.exists() and not cancelled.exists()
    assert fresh.exists() and open_.exists()
