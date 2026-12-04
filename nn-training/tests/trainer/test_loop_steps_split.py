"""P0-1 第十刀：课程/统计/取证是协作对象；第六刀的账本唯一写读面继续成立。"""

from __future__ import annotations

import ast
import time
from pathlib import Path
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, cast

import pytest

import biz.hot_reload as hot_reload
import trainer.loop_ledger as loop_ledger
import trainer.loop_remote_job as loop_remote_job
import trainer.loop_steps as loop_steps
import worker.config as worker_config
import worker.events as worker_events


# P0-8 第一百四十五刀：全文件唯一一处 `monkeypatch.setattr`。原先 patch 写的是**点分字符串**
# （`"trainer.loop_ledger.time.time"` / `"worker.config.load_course"` …），目标本身都是公开注入点；
# 现在按模块对象点名，装配语义与字符串解析逐字相同。
def _set(monkeypatch, target, **over: object) -> None:
    """给一个模块装一组覆盖（本文件唯一一处 `monkeypatch.setattr`）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


if TYPE_CHECKING:
    from tests.trainer.test_loop_eval_split import CLUSTER_SLOTS as CLUSTER_EVAL_SLOTS
    from trainer.loop_ledger import IterLedgerView
    from worker.loop_round import RemotePpoJob

NN_ROOT = Path(__file__).resolve().parents[2]
LEDGER_PY = NN_ROOT / "trainer" / "loop_ledger.py"
CORE_PY = NN_ROOT / "trainer" / "loop_core.py"
STEPS_PY = NN_ROOT / "trainer" / "loop_steps.py"
JOB_PY = NN_ROOT / "trainer" / "loop_remote_job.py"
DRIVE_PY = NN_ROOT / "trainer" / "loop_remote_drive.py"
ROUND_PY = NN_ROOT / "trainer" / "loop_round_steps.py"
TRIP_PY = NN_ROOT / "worker" / "loop_guards_trip.py"


def _methods(path: Path, cls: str) -> dict[str, ast.FunctionDef]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    node = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == cls)
    return {m.name: m for m in node.body if isinstance(m, ast.FunctionDef)}


def _self_attr_roles(fn: ast.FunctionDef) -> dict[str, set[ast.expr_context]]:
    roles: dict[str, set[ast.expr_context]] = {}
    for node in ast.walk(fn):
        if (
            isinstance(node, ast.Attribute)
            and isinstance(node.value, ast.Name)
            and node.value.id == "self"
        ):
            roles.setdefault(node.attr, set()).add(node.ctx)
    return roles


def _direct_ledger_accesses(fn: ast.FunctionDef, slots: set[str]) -> set[str]:
    return {attr for attr in _self_attr_roles(fn) if attr in slots}


def _self_stores(fn: ast.FunctionDef) -> set[str]:
    return {
        n.attr
        for n in ast.walk(fn)
        if isinstance(n, ast.Attribute)
        and isinstance(n.ctx, ast.Store)
        and isinstance(n.value, ast.Name)
        and n.value.id == "self"
    }


def _host(**over: Any) -> Any:
    base: dict[str, Any] = dict(
        args=SimpleNamespace(mode="per-tick", eval_window_sec=60),
        report={},
        stream_meta=None,
        traj_dir=None,
        jsonl_path=Path("unused.jsonl"),
        payload_parts=None,
        rotate_seed=0,
        eval_thread=None,
        node_rollout_sec=None,
        eval_join_sec=0.0,
        collect_fallback="",
        wire=None,
        ledger_view=None,
    )
    base.update(over)
    host = SimpleNamespace(**base)
    host.set_eval_thread = lambda thread: setattr(host, "eval_thread", thread)
    host.ledger_apply = lambda event: None
    host.sync_optimizer_lr = lambda lr: None
    host.land_deadline = lambda deadline: None
    host.volume = SimpleNamespace(
        volume_view=lambda: SimpleNamespace(
            target=None, collected=None, capped=False, stage_stats=None
        ),
        greedy_view=lambda: SimpleNamespace(stats=None, plan=None),
    )
    return host


def test_ledger_slots_are_written_only_through_the_entry() -> None:
    from tests.trainer.test_loop_eval_split import CLUSTER_SLOTS as CLUSTER_EVAL_SLOTS
    from trainer.loop_ledger import LEDGER_WRITE_SLOTS

    slots = set(LEDGER_WRITE_SLOTS)
    assert slots.isdisjoint(CLUSTER_EVAL_SLOTS)
    for path, cls in (
        (CORE_PY, "TrainingLoop"),
        (STEPS_PY, "TrainingSteps"),
        (STEPS_PY, "IterSupport"),
        (JOB_PY, "RemoteJob"),
        (DRIVE_PY, "RemoteDrive"),
        (ROUND_PY, "RoundSteps"),
        (TRIP_PY, "GuardTrip"),
    ):
        offenders = {
            f"{name}:{attr}"
            for name, fn in _methods(path, cls).items()
            for attr in _direct_ledger_accesses(fn, slots)
        }
        assert offenders == set(), f"{path.name} 还有直接读/写账本的路径：{sorted(offenders)}"


def test_direct_ledger_guard_includes_write_only_access() -> None:
    from trainer.loop_ledger import LEDGER_WRITE_SLOTS

    fn = ast.parse("def probe(self):\n    self._agg = {}\n").body[0]
    assert isinstance(fn, ast.FunctionDef)
    assert _direct_ledger_accesses(fn, set(LEDGER_WRITE_SLOTS)) == {"_agg"}


def test_entry_rejects_unknown_slots_loudly() -> None:
    from trainer.loop_ledger import IterLedger

    ledger = IterLedger(_host())
    with pytest.raises(TypeError, match="未知的结算账本槽位"):
        ledger.land({"agg": {}})


def test_log_report_lands_through_the_entry() -> None:
    from trainer.loop_ledger import IterLedger

    class _Recorder(IterLedger):
        def __init__(self, host: Any) -> None:
            super().__init__(host)
            self.landed: dict[str, object] = {}

        def land(self, fields: dict[str, object]) -> None:
            self.landed.update(fields)
            super().land(fields)

    host = _host(
        report={
            "_eval_thread": "thread-handle",
            "_stream": {
                "rollout_sec": 1.5,
                "ppo_sec": 2.5,
                "steps": 10,
                "chunks": 2,
                "agg": {"kl": 0.25},
                "tail_drain_sec": 0.5,
                "kl_cum": 0.25,
                "halted": True,
                "dropped_games": 3,
                "load_sec": 0.7,
                "waves": 4,
            },
            "games": 4,
        },
        stream_meta={"stream": True},
    )
    ledger = _Recorder(host)
    ledger.log_report(1, time.time())
    assert ledger.landed == {
        "_rollout_sec": 1.5,
        "_ppo_sec": 2.5,
        "_ppo_cloud_sec": 2.5,
        "_total_steps": 10,
        "_chunks_n": 2,
        "_agg": {"kl": 0.25},
        "_kl_cum": 0.25,
        "_halted_flag": True,
        "_dropped_games": 3,
        "_load_sec": 0.7,
        "_tail_drain_sec": 0.5,
        "_waves_n": 4,
    }
    assert ledger.view().eval_thread == "thread-handle"


def test_log_report_uses_the_node_rollout_clock(monkeypatch) -> None:
    from trainer.loop_ledger import IterLedger

    _set(monkeypatch, loop_ledger.time, time=lambda: 999.0)
    ledger = IterLedger(_host(node_rollout_sec=12.5))
    ledger.log_report(2, 1.0)
    assert ledger.view().rollout_sec == 12.5


def test_log_report_uses_the_local_wall_clock(monkeypatch) -> None:
    from trainer.loop_ledger import IterLedger

    _set(monkeypatch, loop_ledger.time, time=lambda: 10.0)
    ledger = IterLedger(_host())
    ledger.log_report(3, 6.0)
    assert ledger.view().rollout_sec == 4.0


def test_iter_ledger_reads_the_live_slots() -> None:
    from trainer.loop_ledger import IterLedger

    host = _host()
    ledger = IterLedger(host)
    agg = {"kl": 0.1}
    ledger.land(
        {
            "_agg": agg,
            "_chunks_n": 2,
            "_total_steps": 100,
            "_kl_cum": 0.1,
            "_ppo_sec": 3.0,
            "_ppo_cloud_sec": 2.5,
            "_rollout_sec": 4.0,
            "_halted_flag": False,
        }
    )
    view = ledger.view()
    assert view.chunks_n == 2 and view.total_steps == 100
    assert view.agg is agg
    host.eval_thread = "live-handle"
    assert ledger.view().eval_thread == "live-handle"
    ledger.land({"_chunks_n": 5})
    assert ledger.view().chunks_n == 5


def test_remote_settle_populates_the_shared_ledger_for_accept_log(monkeypatch) -> None:
    from trainer.loop_ledger import IterLedger
    from trainer.loop_remote_job import RemoteJob

    host = _host(args=SimpleNamespace(traj="traj", out="out", hub_push=None))
    host.ledger = IterLedger(host)
    host.land_iter_ledger = host.ledger.land
    host.iter_ledger = host.ledger.view
    job = RemoteJob(host)
    sess = cast("RemotePpoJob", _Sess())
    result = {"agg": {"chunks": 3, "steps": 9, "kl": 0.5, "entropy": 1.25}}
    job._land_settle_fields(sess, result)
    view = host.iter_ledger()
    assert view.chunks_n == 3
    assert view.total_steps == 9
    assert view.kl_cum == 0.5
    assert view.ppo_cloud_sec == view.ppo_sec

    logs: list[str] = []
    _set(monkeypatch, loop_remote_job, log=logs.append)
    job._land_accept_log(sess, result)
    assert logs[-1].endswith(
        f"steps=9 chunks=3 kl=0.50000 entropy=1.2500 ({view.ppo_sec}s round-trip) -> out"
    )


def test_hot_reload_restored_emits_event(monkeypatch) -> None:
    from trainer.loop_steps import IterSupport

    host = _host(
        args=SimpleNamespace(course_obj=object(), course_path="course.json", max_hours=2.0),
        jsonl_path=Path("events.jsonl"),
    )
    support = IterSupport(host)
    deadlines: list[float | None] = []
    host.land_deadline = deadlines.append

    def load_course(_path: str) -> object:
        return object()

    events: list[dict] = []
    _set(monkeypatch, worker_config, load_course=load_course)
    verdicts = iter(("hot", "same", "rejected", "same"))
    _set(
        monkeypatch,
        hot_reload,
        plan_reload=lambda _old, _new: (next(verdicts), {}, []),
        changed_field_names=lambda _old, _new: [],
        apply_hot_fields=lambda _args, _new: ["max_hours"],
    )
    _set(monkeypatch, worker_config, corpus_identity_fp=lambda _course: "new")
    _set(monkeypatch, worker_events, write_event=lambda path, event: events.append(event))
    _set(monkeypatch, loop_steps.time, time=lambda: 100.0)
    support.hot_reload_course(1)
    support.hot_reload_course(2)
    support.hot_reload_course(3)
    support.hot_reload_course(4)
    assert deadlines == [100.0 + 2.0 * 3600] and events[-1] == {
        "event": "course_edit",
        "verdict": "restored",
        "it": 4,
    }


def test_commit_journal_is_lazy_and_reused(tmp_path: Path) -> None:
    from trainer.loop_steps import IterSupport

    support = IterSupport(_host(traj_dir=tmp_path))
    first = support.commit_journal()
    first.start("ppo", "rl_s1_seed1")
    assert first is support.commit_journal() and (tmp_path / "commit_journal.jsonl").exists()


class _Sess:
    t_ppo = time.time() - 2.0
    nodes = None
    hub_push = False
    pack_sec = 0.0
    rollout_spec = None
    it = 2
    jid = "job-2"
    kick_on = False
    kick_kl = 0.0
