"""test_eval_timing —— P0 修复（in-loop eval 标签超前一轮）的回归锚。

旧语义：在轮 N 采集收官后派发读活指针 = W(N-1) 却标 itN。
新语义：轮 N 采集收官后为 W(N-1) 派发，标权重轮 M=N-1，读不可变归档；
收官后 drain 为最新未覆盖评估轮补派发并等收官。
"""

from __future__ import annotations

import json
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import cast

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from trainer.loop_eval import EvalSupport, EvalSupportHost
from worker.archive import find_archive_weights
from worker.eval_local import (
    EVAL_JOIN_SOFT_SEC_DEFAULT,
    EVAL_LOCAL_EARLY_EPOCHS_DEFAULT,
    early_epoch_reached,
    eval_join_soft_sec,
    eval_local_early_epochs,
    eval_tail_overran,
    local_gate_release_plan,
)
from worker.eval_yield import select_delayed_eval_it


def _set(monkeypatch, target, **over) -> None:
    """按名批量换模块属性（P0-8 第一百零十九刀）。

    本文件的 patch 面是 `dispatch_eval_bg` 与 loop_eval 日志，全是公开位。
    """
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


def _every5(m: int) -> bool:
    return m % 5 == 0


def test_select_delayed_eval_it() -> None:
    """派发轮 it → 权重轮 M=it-1（M≥1 且为评估轮，否则 None）。"""
    assert select_delayed_eval_it(6, _every5) == 5
    assert select_delayed_eval_it(1, _every5) is None  # M=0：init 由 it0 基线流覆盖
    assert select_delayed_eval_it(2, _every5) is None  # M=1 非评估轮
    assert select_delayed_eval_it(7, _every5) is None  # M=6 非评估轮
    assert select_delayed_eval_it(11, _every5) == 10


def test_find_archive_weights(tmp_path: Path) -> None:
    """归档定位：同 it 取最新、前缀隔离、缺席 None。"""
    bdir = tmp_path / "weights" / "x"
    bdir.mkdir(parents=True)
    (bdir / "x.it5.20260101-000000.json").write_text("{}", encoding="utf-8")
    new = bdir / "x.it5.20260102-000000.json"
    new.write_text("{}", encoding="utf-8")
    (bdir / "y.it5.20260103-000000.json").write_text("{}", encoding="utf-8")
    got = find_archive_weights(str(bdir), "x", 5)
    assert got == str(new)
    assert find_archive_weights(str(bdir), "x", 6) is None
    assert find_archive_weights("", "x", 5) is None
    assert find_archive_weights(str(bdir), "", 5) is None
    assert find_archive_weights(str(tmp_path / "nope"), "x", 5) is None


def _steps(tmp_path: Path, **over) -> EvalSupport:
    host = SimpleNamespace()
    tag = str(over.pop("_tag", "d"))
    base_dir = tmp_path / tag
    bdir = base_dir / "weights"
    bdir.mkdir(parents=True, exist_ok=True)
    base = {
        "mode": "per-tick",
        "out": str(tmp_path / "weights.json"),
        "backup_dir": str(bdir),
        "backup_prefix": "x",
        "eval_games_per_stage": 2,
        "eval_stages": "0-1",
        "eval_window_sec": 60,
        "smoke": False,
    }
    base.update(over)
    host.args = SimpleNamespace(**base)
    host.bun = "bun-stub"
    host.traj_dir = base_dir / "traj" / "it6"
    host.traj_dir.mkdir(parents=True, exist_ok=True)
    host.traj_root = base_dir / "traj"
    host.jsonl_path = base_dir / "traj" / "training_log.jsonl"
    host.report = {"winRate": 0.5}
    host.last_dist_cfg = {}
    host.eval_thread = None
    host.eval_gate = None
    host._eval_on_round = _every5
    def land_handles(thread, gate) -> None:
        host.eval_thread = thread
        host.eval_gate = gate

    host.land_eval_handles = land_handles
    ts = EvalSupport(cast(EvalSupportHost, host))
    # 补账（F1）默认关：本文件的既有用例只钉单轮派发 / 收尾；补账矩阵自带专属用例
    # （`test_dispatch_backfills_old_gaps_one_per_round` 显式把 `eval_backfill` 复位成 None）。
    ts.eval_backfill = []
    return ts


def _host(ts: EvalSupport) -> SimpleNamespace:
    return cast(SimpleNamespace, ts._host)


def _archive(ts: EvalSupport, it: int, body: str) -> Path:
    p = Path(str(_host(ts).args.backup_dir)) / f"x.it{it}.20260101-000000.json"
    p.write_text(body, encoding="utf-8")
    return p


def test_dispatch_delayed_eval_wiring(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """接线回归：第 6 轮派发标 it=5、读 it5 归档（P0 核心断言）。"""
    import trainer.eval_dispatch as ed

    calls: list[dict] = []

    def _fake_bg(spec):
        calls.append(
            {
                "rl_path": spec.rl_path,
                "it": spec.it,
                "local_gate": spec.local_gate,
                "local_fallback_only": spec.local_fallback_only,
            }
        )
        th = threading.Thread()
        return th

    _set(monkeypatch, ed, dispatch_eval_bg=_fake_bg)
    ts = _steps(tmp_path)
    a5 = _archive(ts, 5, '{"w":5}')
    ts.dispatch_delayed_eval(6, {})
    assert len(calls) == 1
    assert calls[0] == {
        "rl_path": str(a5),
        "it": 5,
        "local_gate": None,
        "local_fallback_only": True,
    }
    view = ts.timing()
    assert view.round_thread is not None
    assert view.gate is None, "in-loop 不再建 local 份额门（只在集群全不可用时兜底）"


def test_dispatch_delayed_eval_skips(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """非评估权重轮不派发；intent 模式不碰 m1 线；归档缺席回落活指针。"""
    import trainer.eval_dispatch as ed

    calls: list = []

    def _fake_bg(spec):
        calls.append(spec)
        return threading.Thread()

    _set(monkeypatch, ed, dispatch_eval_bg=_fake_bg)
    ts = _steps(tmp_path)
    _archive(ts, 5, "{}")
    ts.dispatch_delayed_eval(7, {})  # M=6 非评估轮
    view = ts.timing()
    assert calls == [] and view.round_thread is None and view.gate is None

    ts2 = _steps(tmp_path, _tag="i", mode="intent")
    ts2.dispatch_delayed_eval(6, {})
    assert calls == []  # m1 流不受影响

    ts3 = _steps(tmp_path, _tag="l")  # 独立目录无归档 → 回落活指针
    Path(str(_host(ts3).args.out)).write_text("{}", encoding="utf-8")
    ts3.dispatch_delayed_eval(6, {})
    assert len(calls) == 1 and calls[0].rl_path == str(_host(ts3).args.out) and calls[0].it == 5


# ---- in-loop eval 墙钟（2026-09-17）：软等可配 + 本机份额提前放行 ----------------


def test_eval_policy_knobs() -> None:
    """policy 旋钮读数：缺省/坏值回落安全默认（配置写错不得崩或荒谬时长）。"""
    assert eval_join_soft_sec(None) == EVAL_JOIN_SOFT_SEC_DEFAULT
    assert eval_join_soft_sec({}) == EVAL_JOIN_SOFT_SEC_DEFAULT
    assert eval_join_soft_sec({"evalJoinSoftSec": 0}) == 0.0  # 显式 0 = 不站等
    assert eval_join_soft_sec({"evalJoinSoftSec": 12.5}) == 12.5
    assert eval_join_soft_sec({"evalJoinSoftSec": -5}) == 0.0  # 负值夹到 0，不倒扣
    assert eval_join_soft_sec({"evalJoinSoftSec": "junk"}) == EVAL_JOIN_SOFT_SEC_DEFAULT
    assert eval_join_soft_sec({"evalJoinSoftSec": float("nan")}) == EVAL_JOIN_SOFT_SEC_DEFAULT

    assert eval_local_early_epochs(None) == EVAL_LOCAL_EARLY_EPOCHS_DEFAULT
    assert eval_local_early_epochs({"evalLocalEarlyEpochs": 0}) == 0  # 0 = 严格 R6
    assert eval_local_early_epochs({"evalLocalEarlyEpochs": 3}) == 3
    assert (
        eval_local_early_epochs({"evalLocalEarlyEpochs": "junk"}) == EVAL_LOCAL_EARLY_EPOCHS_DEFAULT
    )


def test_local_gate_release_plan() -> None:
    """放行档：本机不跑 PPO（远端/上云/stream）⇒ 立刻；本机 PPO ⇒ 末 epoch / on_join。"""
    assert (
        local_gate_release_plan(
            ppo_remote=True, node_rollout=False, stream_round=False, early_epochs=1
        )
        == "immediate"
    )
    assert (
        local_gate_release_plan(
            ppo_remote=False, node_rollout=True, stream_round=False, early_epochs=1
        )
        == "immediate"
    )
    assert (
        local_gate_release_plan(
            ppo_remote=False, node_rollout=False, stream_round=True, early_epochs=0
        )
        == "immediate"  # stream 轮 PPO 已在轮内跑完，即使 early=0 也立刻放
    )
    assert (
        local_gate_release_plan(
            ppo_remote=False, node_rollout=False, stream_round=False, early_epochs=1
        )
        == "last_epoch"
    )
    assert (
        local_gate_release_plan(
            ppo_remote=False, node_rollout=False, stream_round=False, early_epochs=0
        )
        == "on_join"
    )


def test_early_epoch_reached() -> None:
    """末 early 个 epoch（1 基）完成即放行；early=0 永不放；epochs<early 夹到下界。"""
    assert early_epoch_reached(1, 4, 0) is False
    assert early_epoch_reached(1, 4, 1) is False
    assert early_epoch_reached(3, 4, 1) is True  # 最后 1 个 epoch 开始
    assert early_epoch_reached(2, 4, 2) is True
    assert early_epoch_reached(1, 4, 9) is True  # 提前量 > epochs 也不得为负
    assert early_epoch_reached(4, 4, 1) is True


def test_dispatch_delayed_eval_never_builds_a_local_gate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """in-loop 派发不再建/置位 local_gate：本机只在 `nodes_ok` 为空时由派发器兜底。

    历史：这条路径曾恒建 `threading.Event()` 并按 `local_gate_release_plan` 放行，
    `EvalDispatcher` 于是每轮固定预留队尾、预孵化本机线程。2026-10-26 改为
    `local_fallback_only=True` + `local_gate=None`。

    为什么用**裸 args**（连 `ppo` 键都没有）钉：旧实现读的就是 `args.ppo` 附近的分档，
    那条读路径一旦复活，这个用例当场红。
    """
    import trainer.eval_dispatch as ed

    seen: list[dict] = []

    def _fake_bg(spec):
        seen.append({"local_gate": spec.local_gate, "local_fallback_only": spec.local_fallback_only})
        return threading.Thread()

    _set(monkeypatch, ed, dispatch_eval_bg=_fake_bg)
    ts = _steps(tmp_path, epochs=4)
    _archive(ts, 5, "{}")
    ts.dispatch_delayed_eval(6, {})
    view = ts.timing()
    assert view.gate is None
    assert view.round_thread is not None
    assert seen == [{"local_gate": None, "local_fallback_only": True}]
    # ★ 两个本机 PPO 专属方法随 §3 删除：复活即红（它们是「本机核心留给 PPO」的残留）
    assert not hasattr(ts, "_regate_local_eval")
    assert not hasattr(ts, "_local_gate_epoch_hook")


class _AliveThread(threading.Thread):
    """挂着的 eval 线程替身：只记 join 收到的超时。"""

    def __init__(self, rec: list) -> None:
        self.rec = rec

    def is_alive(self) -> bool:
        return True

    def join(self, timeout=None) -> None:
        self.rec.append(timeout)


def test_eval_tail_overran() -> None:
    """尾巴是否跑过自己的窗口（唯一时间基准；window<=0 = 不做这个判定）。"""
    assert eval_tail_overran(100.0, 1500.0, 200.0) is False
    assert eval_tail_overran(100.0, 1500.0, 1601.0) is True
    assert eval_tail_overran(100.0, 0.0, 99999.0) is False


def test_join_eval_does_not_wait_by_default(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """缺省不站等：`_join_eval` 一次 join 都不发，尾巴整根交棒给下一步。"""
    joins: list = []
    ts = _steps(tmp_path)
    _host(ts).eval_gate = threading.Event()
    _host(ts).eval_thread = _AliveThread(joins)
    ts.eval_tail_start = 100.0
    ts.join_eval(2)
    view = ts.timing()
    assert joins == []  # 零固定秒数
    assert view.gate is not None and view.gate.is_set()  # 收官必放行（本机份额不得被卡死）
    assert view.tail is not None  # 交棒
    assert view.tail[0] is view.round_thread and view.tail[1] == 100.0


def test_join_eval_soft_wait_is_opt_in_escape_hatch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """应急旋钮：policy.evalJoinSoftSec>0 才回到旧语义；上限仍受窗口预算夹住。"""
    joins: list = []
    ts = _steps(tmp_path, _tag="z")
    _host(ts).last_dist_cfg = {"policy": {"evalJoinSoftSec": 12.5}}
    _host(ts).eval_gate = threading.Event()
    _host(ts).eval_thread = _AliveThread(joins)
    ts.eval_tail_start = 5.0
    ts.join_eval(2)
    view = ts.timing()
    assert joins == [12.5]
    assert view.tail is not None and view.tail[1] == 5.0

    # 显式值超过窗口预算 ⇒ 仍以预算为上限（不得等超过 eval_window_sec+60）
    joins.clear()
    ts3 = _steps(tmp_path, _tag="y", eval_window_sec=30)
    _host(ts3).last_dist_cfg = {"policy": {"evalJoinSoftSec": 9999}}
    _host(ts3).eval_gate = threading.Event()
    _host(ts3).eval_thread = _AliveThread(joins)
    ts3.join_eval(2)
    assert joins == [90.0]


def test_sweep_eval_tail_at_rollout_boundary(tmp_path: Path) -> None:
    """收拢点（下一轮 rollout 收官）：已收官的尾巴只清账；在跑的零等待，只记日志。"""
    joins: list = []
    ts = _steps(tmp_path)
    ts.eval_tail = (_FinishedThread(joins), time.time() - 120.0)
    ts.eval_join_sec = 0.0
    ts.sweep_eval_tail()
    view = ts.timing()
    assert joins == [] and view.tail is None

    # 仍在跑：不 join、不计入 eval_join_sec（缺省 0 ⇒ 不补等）
    ts2 = _steps(tmp_path, _tag="running")
    ts2.eval_tail = (_AliveThread(joins), time.time() - 30.0)
    ts2.sweep_eval_tail()
    view2 = ts2.timing()
    assert joins == [] and view2.tail is None
    assert view2.join_sec == 0.0

    # 应急旋钮 >0：边界处补等，秒数计入 eval_join_sec
    ts3 = _steps(tmp_path, _tag="soft")
    _host(ts3).last_dist_cfg = {"policy": {"evalJoinSoftSec": 5}}
    ts3.eval_tail = (_AliveThread(joins), time.time())
    ts3.sweep_eval_tail()
    assert joins == [5]

    # 无尾巴 = 纯空转（非评估轮也会走这里）
    ts4 = _steps(tmp_path, _tag="none")
    ts4.sweep_eval_tail()
    assert ts4.timing().tail is None


def test_tail_harvested_when_next_rollout_ends(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """集成：上一轮尾巴在下一轮采集落幕时被收拢（_dispatch_delayed_eval 入口）。"""
    import trainer.eval_dispatch as ed

    _set(monkeypatch, ed, dispatch_eval_bg=lambda *a, **k: threading.Thread())
    ts = _steps(tmp_path)
    ts.eval_tail = (_FinishedThread([]), time.time() - 300.0)
    _archive(ts, 5, "{}")
    ts.dispatch_delayed_eval(6, {})  # 下一轮 rollout 收官
    assert ts.timing().tail is None  # 已收拢

    # 非评估轮（m=None）也要收拢：不是等评估轮才清账
    ts2 = _steps(tmp_path, _tag="none")
    ts2.eval_tail = (_FinishedThread([]), time.time())
    ts2.dispatch_delayed_eval(7, {})
    assert ts2.timing().tail is None


class _FinishedThread(threading.Thread):
    """已收官的尾巴替身。"""

    def __init__(self, rec: list) -> None:
        self.rec = rec

    def is_alive(self) -> bool:
        return False

    def join(self, timeout=None) -> None:
        self.rec.append(timeout)


def _summary(eval_log: Path, it: int, dropped: int) -> None:
    eval_log.parent.mkdir(parents=True, exist_ok=True)
    with open(eval_log, "a", encoding="utf-8") as jf:
        jf.write(json.dumps({"event": "eval_summary", "iter": it, "dropped": dropped}) + "\n")


def _course(ts: EvalSupport, *, opened: bool = True) -> Path:
    """夹具切「课程模式」：开课标记住 traj 根（= `_traj_dir` 的父级）。

    控制台「停课」只删这个标记（暂停保留它）⇒ 它是训练侧唯一能区分两者的信号。
    `course_obj is None` 的老路径本来就没有标记，所以缺省夹具不受停课闸影响；
    本 helper 只给停课矩阵用。返回标记路径（用例可随时 unlink/重建模拟停/开课）。
    """
    from common.protocol import COURSE_ENABLE_MARKER

    _host(ts).args.course_obj = object()
    root = Path(_host(ts).traj_dir).parent
    _host(ts).traj_root = root
    marker = root / COURSE_ENABLE_MARKER
    if opened:
        marker.write_text("", encoding="utf-8")
    else:
        marker.unlink(missing_ok=True)
    return marker


class _DummyThread:
    def __init__(self, rec: list) -> None:
        self.rec = rec

    def join(self, timeout=None) -> None:
        self.rec.append(timeout)

    def is_alive(self) -> bool:
        return False


def test_drain_pending_eval(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """drain：未覆盖评估轮**逐轮升序**按各自归档权重派发 + 各自 join（P0-4）；全覆盖/无归档跳过。"""
    import trainer.eval_dispatch as ed

    calls: list[dict] = []
    joins: list = []


    def _fake_bg(spec):
        calls.append({"rl_path": spec.rl_path, "it": spec.it})
        return _DummyThread(joins)

    _set(monkeypatch, ed, dispatch_eval_bg=_fake_bg)
    ts = _steps(tmp_path)
    elog = Path(str(_host(ts).traj_dir).replace("it6", "")) / "eval_log.jsonl"
    _archive(ts, 5, "{}")
    a10 = _archive(ts, 10, "{}")
    a15 = _archive(ts, 15, "{}")
    _summary(elog, 5, 0)  # it5 完整⇒不派；it10/15 未覆盖⇒升序逐轮
    ts.drain_pending_eval()
    assert calls == [
        {"rl_path": str(a10), "it": 10},
        {"rl_path": str(a15), "it": 15},
    ], calls
    assert len(joins) == 2, "每轮派发各自等收官（预算各算）"

    calls.clear()
    joins.clear()
    _summary(elog, 10, 0)
    _summary(elog, 15, 0)
    ts.drain_pending_eval()
    assert calls == [] and joins == []  # 全覆盖 → 跳过

    ts2 = _steps(tmp_path)  # 无归档 → 跳过（elog 同文件已有完整 summary）
    _host(ts2).traj_dir = _host(ts).traj_dir
    ts2.drain_pending_eval()
    assert calls == []


def test_drain_early_exits_are_logged(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """G8：drain 的每条早退各打一行（现场 grep 零命中曾无法区分「没跑」与「跑了没做事」）。"""
    logs: list[str] = []
    import trainer.loop_eval

    _set(monkeypatch, trainer.loop_eval, log=logs.append)

    ts = _steps(tmp_path, _tag="mode", mode="intent")
    ts.drain_pending_eval()
    assert any("非 per-tick" in s for s in logs), logs

    logs.clear()
    ts = _steps(tmp_path, _tag="smoke", smoke=True)
    ts.drain_pending_eval()
    assert any("smoke" in s for s in logs), logs

    logs.clear()
    ts = _steps(tmp_path, _tag="noarch")
    ts.drain_pending_eval()
    assert any("无归档权重" in s for s in logs), logs

    logs.clear()
    ts = _steps(tmp_path, _tag="cov")
    _archive(ts, 5, "{}")
    elog = Path(str(_host(ts).traj_dir).replace("it6", "")) / "eval_log.jsonl"
    _summary(elog, 5, 0)
    ts.drain_pending_eval()
    assert any("均已完整 summary" in s for s in logs), logs


# ── 重启补账（F1，2026-11-04 z6/z7 的 13 轮缺号）────────────────────────────────


class _RoundStub:
    """仲裁器里的「本课已有一轮在跑」替身。

    池线程可能在本替身登记期间醒来调 `take()` ⇒ 发牌用到的面也要给全（一律「不要牌」）。
    """

    course_fp = ""

    def register_clock(self, now: float) -> None:
        pass

    def pause_clock(self, now: float) -> None:
        pass

    def resume_clock(self, now: float) -> None:
        pass

    def wants(self, nid: str, now: float) -> bool:
        return False

    def claim_unique(self, nid: str, now: float) -> None:
        return None

    def replica_candidates(self, nid: str, now: float) -> list:
        return []


def test_dispatch_backfills_old_gaps_one_per_round(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """旧缺口每轮补一个、升序、只扫一次；已覆盖与当前轮（`m >= it-1`）不进补账。

    病根：进程重启把「已派发、未开跑」的轮次整批丢掉，而 `select_delayed_eval_it` 只看
    `it-1`，它们从此无人再提（z6-porter it50/55/65/70/80/85、z6-speed 同号段 + it90
    等共 13 轮）。一次全排会让新轮的票排在整串旧缺口之后（当前读数被饿死）⇒ 每轮只补
    一个，且**新轮先入队**。

    §113 起每课同时只开一轮：当前轮在场时不补账（同一迭代最多一轮），补账吃下一个
    真正空闲的迭代。
    """
    import trainer.eval_dispatch as ed

    calls: list[tuple[int, str]] = []


    def _fake_bg(spec):
        calls.append((spec.it, spec.rl_path))
        _summary(Path(spec.traj_dir).parent / "eval_log.jsonl", spec.it, 0)  # 整轮完整收工
        return threading.Thread()

    _set(monkeypatch, ed, dispatch_eval_bg=_fake_bg)
    ts = _steps(tmp_path)
    ts.eval_backfill = None  # 打开补账（夹具默认关）
    a50 = _archive(ts, 50, "{}")
    _archive(ts, 55, "{}")
    _archive(ts, 60, "{}")
    a90 = _archive(ts, 90, "{}")
    elog = Path(str(_host(ts).traj_dir).replace("it6", "")) / "eval_log.jsonl"
    _summary(elog, 60, 0)  # 60 已完整覆盖 ⇒ 不补

    ts.dispatch_delayed_eval(91, {})  # 正常派发 90（it-1）；本轮不再塞补账
    assert calls == [(90, str(a90))], calls
    assert ts.timing().backfill is None, "当前轮在场时不扫描旧缺口"

    ts.dispatch_delayed_eval(92, {})  # 91 非评估轮、上一轮已不在跑 ⇒ 补 50
    assert calls[-1] == (50, str(a50)) and len(calls) == 2, calls
    backfill = ts.timing().backfill
    assert backfill is not None
    assert [mm for mm, _p in backfill] == [55], "每轮只放行一个缺口"

    ts.dispatch_delayed_eval(93, {})  # 队列空：补 55
    assert [it for it, _ in calls][-1] == 55 and len(calls) == 3, calls
    assert ts.timing().backfill == (), "缺口补完即止"

    ts.dispatch_delayed_eval(94, {})  # 队列空：不再派
    assert len(calls) == 3, calls


def test_backfill_skips_smoke_and_is_a_noop_without_gaps(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """smoke 轮不补账；全新课程（无旧缺口）扫一次即空转——不得凭空重派已覆盖的轮。"""
    import trainer.eval_dispatch as ed

    calls: list[int] = []


    def _fake_bg(spec):
        calls.append(spec.it)
        _summary(Path(spec.traj_dir).parent / "eval_log.jsonl", spec.it, 0)  # 整轮完整收工
        return threading.Thread()

    _set(monkeypatch, ed, dispatch_eval_bg=_fake_bg)
    ts = _steps(tmp_path, _tag="smoke", smoke=True)
    ts.eval_backfill = None
    _archive(ts, 50, "{}")
    ts.dispatch_delayed_eval(91, {})
    assert ts.timing().backfill is None, "smoke 不做补账扫描"
    assert 50 not in calls, calls

    fresh = _steps(tmp_path, _tag="fresh")
    fresh.eval_backfill = None
    _archive(fresh, 5, "{}")
    fresh.dispatch_delayed_eval(6, {})  # 唯一的归档轮就是 it-1（正常派发负责）
    assert calls.count(5) == 1, "5 只由正常派发一次"
    fresh.dispatch_delayed_eval(7, {})  # 上一轮已不在跑 ⇒ 这一刻才扫补账
    assert fresh.timing().backfill == (), "扫过且无缺口 ⇒ 空表"


def test_backfill_yields_when_arbiter_has_same_course_round(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """本课已有轮在仲裁器里跑 ⇒ 本轮**不补账也不扫描**（当前轮照派/顺延）。

    单轮服务数分钟，而训练 ~90s/轮：按训练轮速灌旧缺口 = 需求翻倍，当前读数会被旧账
    永久压在队尾（2026-11-04 08:34 实测 36 张/小时 vs 单飞服务 ~15 张/小时）。补账只吃
    真空隙，训练不停时旧缺口留给收官 drain。
    """
    import trainer.eval_dispatch as ed
    from worker.eval_arbiter import eval_arbiter

    calls: list[int] = []


    def _fake_bg(spec):
        calls.append(spec.it)
        return threading.Thread()

    _set(monkeypatch, ed, dispatch_eval_bg=_fake_bg)
    arb = eval_arbiter()
    busy = _RoundStub()
    arb.register(busy)  # ty: ignore[invalid-argument-type]
    try:
        ts = _steps(tmp_path, _tag="busy")
        ts.eval_backfill = None
        _archive(ts, 50, "{}")
        _archive(ts, 90, "{}")
        ts.dispatch_delayed_eval(91, {})
        assert calls == [], f"本课已有轮在跑，却又派了新轮: {calls}"
        view = ts.timing()
        assert view.pending_m == 90, "最新权重轮没有顺延"
        assert view.backfill is None, "闸忙时连扫描都不做（下一轮再看）"
    finally:
        arb.unregister(busy)  # ty: ignore[invalid-argument-type]


# ── 每课单轮上限 + latest-wins 顺延（§113，2026-11-04 z7 两课 15 轮堆积）─────────


def test_dispatch_caps_open_rounds_and_keeps_latest_pending(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """本课同时只开一轮；到期的更新轮覆盖顺延位（latest-wins），轮收工后派最新。

    旧实现每 5 轮无条件再开一轮：134 分钟派出 19 轮/课、只收 5 轮 ⇒ 15 轮平分一条
    涓流，每轮 700 局只落 300–500，`never_dispatched` 涨到 300+。单轮上限让每一轮
    拿到全部本课份额；被顺延掉的旧轮由补账/收官 drain 从归档补。
    """
    import trainer.eval_dispatch as ed

    calls: list[int] = []
    hold = threading.Event()


    def _fake_bg(spec):
        calls.append(spec.it)

        def _job() -> None:
            hold.wait(30.0)

        th = threading.Thread(target=_job, daemon=True)
        th.start()
        return th

    _set(monkeypatch, ed, dispatch_eval_bg=_fake_bg)
    ts = _steps(tmp_path, _tag="cap")
    _host(ts)._eval_on_round = lambda m: True
    for m in (5, 6, 7, 8):
        _archive(ts, m, "{}")

    ts.dispatch_delayed_eval(6, {})  # m=5：开一轮
    assert calls == [5], calls
    ts.dispatch_delayed_eval(7, {})  # m=6：顺延
    ts.dispatch_delayed_eval(8, {})  # m=7：覆盖顺延位（6 被更新值顶掉）
    assert calls == [5], f"单轮上限失效: {calls}"
    assert ts.timing().pending_m == 7, "顺延位不是最新的权重轮"

    hold.set()
    for th in ts.timing().open_threads:
        th.join(5)
    assert ts.timing().open_threads == ()

    ts.dispatch_delayed_eval(9, {})  # 轮已收工：顺延位(7) 与当前(8) 取最新 = 8
    assert calls == [5, 8], f"收工后没有派最新的顺延轮: {calls}"
    assert ts.timing().pending_m is None
    for th in ts.timing().open_threads:
        th.join(5)


def test_dispatch_defers_when_same_course_round_is_registered(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """本课轮已登记在仲裁器（收尾/补账起的轮）也算在飞：延迟派发只记顺延位。"""
    import trainer.eval_dispatch as ed
    from worker.eval_arbiter import eval_arbiter

    calls: list[int] = []


    def _fake_bg(spec):
        calls.append(spec.it)
        return threading.Thread()

    _set(monkeypatch, ed, dispatch_eval_bg=_fake_bg)
    arb = eval_arbiter()
    busy = _RoundStub()
    arb.register(busy)  # ty: ignore[invalid-argument-type]
    try:
        ts = _steps(tmp_path, _tag="registered")
        _host(ts)._eval_on_round = lambda m: True
        _archive(ts, 5, "{}")
        _archive(ts, 6, "{}")
        ts.dispatch_delayed_eval(6, {})
        assert calls == [] and ts.timing().pending_m == 5
    finally:
        arb.unregister(busy)  # ty: ignore[invalid-argument-type]

    ts.dispatch_delayed_eval(7, {})  # 当前(6) 比顺延位(5) 新 ⇒ 派 6
    assert calls == [6], calls
    assert ts.timing().pending_m is None


# ── 停课闸（2026-11-04 用户指令）：控制台停课 ⇒ 该课不再补任何 eval 空缺 ──────────


def test_stopped_course_dispatches_no_eval(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """停课（开课标记被控制台删掉）⇒ 延迟 eval 与旧缺口补账都不再派；重开即恢复。"""
    import trainer.eval_dispatch as ed

    calls: list[int] = []


    def _fake_bg(spec):
        calls.append(spec.it)
        return threading.Thread()

    _set(monkeypatch, ed, dispatch_eval_bg=_fake_bg)
    ts = _steps(tmp_path, _tag="stopped")
    marker = _course(ts, opened=False)
    _archive(ts, 5, "{}")
    ts.eval_backfill = None  # 打开补账：停课时连扫描都不该发生
    ts.dispatch_delayed_eval(6, {})
    assert calls == [], "停课还在派 eval"
    view = ts.timing()
    assert view.backfill is None, "停课还去扫旧缺口"
    assert view.round_thread is None and view.gate is None

    marker.write_text("", encoding="utf-8")  # 重新开课
    ts.dispatch_delayed_eval(6, {})
    assert calls == [5], "重开课后没恢复派发"


def test_stopped_course_skips_drain(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """停课 ⇒ 收官 drain 一局都不派（未覆盖轮不补）；重开课后照旧逐轮补。"""
    import trainer.eval_dispatch as ed

    calls: list[int] = []


    def _fake_bg(spec):
        calls.append(spec.it)
        return _DummyThread([])

    _set(monkeypatch, ed, dispatch_eval_bg=_fake_bg)
    ts = _steps(tmp_path, _tag="stopped-drain")
    marker = _course(ts, opened=False)
    _archive(ts, 10, "{}")
    _archive(ts, 15, "{}")
    ts.drain_pending_eval()
    assert calls == [], "停课后 drain 还在补空缺"

    marker.write_text("", encoding="utf-8")
    ts.drain_pending_eval()
    assert calls == [10, 15], "重开课后 drain 没恢复"


def test_drain_stops_between_rounds(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """drain 途中停课 ⇒ 已派的不动（在飞局不收回），后面的轮不再派。"""
    import trainer.eval_dispatch as ed

    calls: list[int] = []


    def _fake_bg(spec):
        calls.append(spec.it)
        marker.unlink(missing_ok=True)  # 第一轮派出去之后用户点了停课
        return _DummyThread([])

    _set(monkeypatch, ed, dispatch_eval_bg=_fake_bg)
    ts = _steps(tmp_path, _tag="mid-drain")
    marker = _course(ts, opened=True)
    _archive(ts, 10, "{}")
    _archive(ts, 15, "{}")
    ts.drain_pending_eval()
    assert calls == [10], f"停课后仍派了后面的轮: {calls}"
    assert ts.timing().round_thread is not None, "已派的轮不得被收回（在飞局不动）"


def test_legacy_non_course_run_keeps_dispatching(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """老的无课程路径没有开课标记——停课闸不得把它静默关掉（判据只在课程模式生效）。"""
    import trainer.eval_dispatch as ed

    calls: list[int] = []


    def _fake_bg(spec):
        calls.append(spec.it)
        return threading.Thread()

    _set(monkeypatch, ed, dispatch_eval_bg=_fake_bg)
    ts = _steps(tmp_path, _tag="legacy")
    assert getattr(_host(ts).args, "course_obj", None) is None
    from common.protocol import COURSE_ENABLE_MARKER

    assert not (tmp_path / "legacy" / "traj" / COURSE_ENABLE_MARKER).exists()
    _archive(ts, 5, "{}")
    ts.dispatch_delayed_eval(6, {})
    assert calls == [5], "无课程路径被停课闸误伤"
