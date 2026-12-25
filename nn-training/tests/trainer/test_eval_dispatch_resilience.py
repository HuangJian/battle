"""test_eval_dispatch_resilience — 训练干净评估（C 层）的节点健壮性回归。

2026-09-19 审计（tmp/x20-rebirth/training-loop.log）实测两个真缺陷：
  1. 153 次 HTTP 503(busy) 全额计入 `streaks` —— 瞬断/背压被当节点故障，3 次即把
     该节点熔断整轮（旧实现只豁免 503 的只有 A 层 rollout，C 层什么都没豁免）；
  2. 409「wver not cached here」同样计 streak —— 而它其实是**可刷新**条件
     （节点侧那份归档权重被桶轮换/别的客户端挤掉了），09:48 a97 因此被熔断、
     7 个槽位整轮闲置。

本文件按行为钉住修法：瞬断不计节点故障且任务继续重排；409 就地重发权重后继续用
同一节点。判据本身（common.distribution.is_transient_error / refresh_weights）在
test_dist_common_poll.py 有单测。
"""

from __future__ import annotations

import ast
import json
import re
import threading
import types
from collections.abc import Iterator
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

import common.codehash
import common.distribution
import common.task_client
import common.weights_client
import trainer.eval_dispatch as ed
import worker.eval_exec as ee
import worker.eval_yield as eval_yield
from biz.reward_library import METRICS
from tests.helpers.toolchain import stub_toolchain
from trainer.eval_dispatch import EvalDispatchSpec

#: 慢节点的模拟单局耗时（秒）——用例断言一律与它比，不写死别的绝对数。
SLOW_NODE_SEC = 3.0


# P0-8 第一百四十三刀：全文件唯一一处 `monkeypatch.setattr`。原先 12 处散装 patch
# （三处端口 helper + 九处直打）把 G21 存量撑在本文件；目标都是公开面（三个端口对象、
# `common.codehash.compute_code_hash` / `common.distribution.node_ping` /
# `worker.sibling_reuse.resolve_dir`、`EvalRound.arm_window` / `EvalArbiter.register`
# ——后两者是用例要观测的真对象方法）。调用点每次显式点名目标，不装箱、不拆宿主，
# 装配语义与逐条 `setattr` 完全一致。
def _set(monkeypatch, target, **over: object) -> None:
    """给一个模块/类装一组覆盖（本文件唯一一处 `monkeypatch.setattr`）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


# 三处端口装配 helper：读**当前**值再改点名字段，同一用例可多次调用（后一次保留前次替身）。
def _ed(monkeypatch, **over: object) -> None:
    """派发器端口（`ED`）的替换。"""
    _set(monkeypatch, ed, ED=replace(ed.ED, **over))


def _exec(monkeypatch, **over: object) -> None:
    """执行面 hub 三个动词（`EXEC`）的替换，语义同上。"""
    _set(monkeypatch, ee, EXEC=replace(ee.EXEC, **over))


def _yield_secs(
    monkeypatch,
    *,
    requeue_first_sec: float | None = None,
    requeue_cap_sec: float | None = None,
    soft_comeback_first_sec: float | None = None,
) -> None:
    """让位判据的三个节拍常量（`YIELD`）；`YieldPorts` 是零依赖叶子里的手写类，无 `replace`。"""
    _set(
        monkeypatch,
        eval_yield,
        YIELD=eval_yield.YieldPorts(requeue_first_sec, requeue_cap_sec, soft_comeback_first_sec),
    )


@pytest.fixture(autouse=True)
def _fresh_eval_pools() -> Iterator[None]:
    """每例都从空仲裁器/空线程池开始。

    这两份状态是**进程级单例**（生产正确：线程跨轮复用）。但用例之间不隔离时，
    上一例的 a97 线程可以领走下一例的任务，窗口/轮转断言就会被并发与游标残留
    打穿（2026-11-04 pygate 实测：window 用例多落一局、round-robin 变成 A,A,B,B）。
    """
    from worker.eval_arbiter import reset_eval_arbiter
    from worker.eval_exec import reset_eval_executors

    # 顺序不能反：新执行器在构造时绑定当前仲裁器，先换仲裁器再换执行器。
    reset_eval_arbiter()
    reset_eval_executors()
    try:
        yield
    finally:
        reset_eval_arbiter()
        reset_eval_executors()


def _wait_until(pred: Any, *, timeout: float = 20.0, step: float = 0.02) -> bool:
    """等一个**事件/状态**成立（`timeout` 只是挂起兜底，不是同步手段，2026-09-24）。

    为什么要统一成这个形状：门禁在满载机器上跑时，任何「睡 N 秒后假设对方已经到了」
    都是把调度延迟当失败（04:xx 的 8 次连跑里 4 个不同的用例都因此红过）。等到状态
    成立才继续，既不用赌机器，也不会让断言变成恒真。
    """
    import time

    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return True
        # sleep-ok: 轮询步长（等的是谓词/状态，超时只当挂起兜底）
        time.sleep(step)
    return bool(pred())


class _Harness:
    """单节点干净评估轮的最小脚手架（节点门全放行，fetch 行为可编排）。"""

    def __init__(self, tmp_path: Path, monkeypatch, games: int) -> None:
        self.mp = monkeypatch
        self.work = tmp_path / "c-layer"
        self.work.mkdir()
        self.weights = self.work / "w.json"
        self.weights.write_text('{"arch":{}}', encoding="utf-8")
        self.traj = self.work / "it1"
        self.traj.mkdir()
        self.wver = common.distribution.weights_fingerprint(str(self.weights))
        self.logs: list[str] = []
        self.refreshed: list[dict] = []
        self.tasks: list[tuple[int, int]] = []
        self.args = types.SimpleNamespace(
            eval_games_per_stage=games,
            total_stages=1,
            eval_window_sec=30,
            eval_stages="2000-2000",
            max_ticks=10,
            difficulty="hard",
        )
        self.cfg: dict[str, Any] = {
            "nodes": [{"id": "a97", "url": "http://a97.local", "concurrency": 1}],
            "policy": {"nodeFailStreak": 3},
        }
        _set(monkeypatch, common.codehash, compute_code_hash=lambda: "deadbeef")
        _set(
            monkeypatch,
            common.distribution,
            node_ping=lambda *a, **k: {
                "evalSupport": True,
                "stageJsonSupport": True,
                "bunVersion": "1.1.0",
                "codeHash": "deadbeef",
                "cpus": 1,
            },
        )
        _ed(
            monkeypatch,
            post_weights_parallel=lambda nodes, *a, **k: [
                # `baseC` = 扩容判据（`c<baseC` ⇒ 派发时让过位）；单节点夹具恒满额。
                {"id": n["id"], "url": n["url"], "key": "", "c": 1, "baseC": 1}
                for n in nodes
            ],
            log=self.logs.append,
        )
        stub_toolchain(monkeypatch, ed, "1.1.0")

        def fake_refresh(spec: common.weights_client.RefreshWeightsSpec) -> bool:
            self.refreshed.append({**vars(spec), "node": spec.node["id"]})
            return True

        _exec(monkeypatch, refresh_weights=fake_refresh)

    def run(self, fetch) -> list[dict]:
        """装好假节点（不碰网络）后跑一轮，返回 eval_log.jsonl 全部行。"""
        common.distribution.weights_push_cache_reset()
        _exec(self.mp, fetch_task=fetch)
        ed.dispatch_eval_round(
            EvalDispatchSpec("bun", str(self.weights), self.traj, self.args, self.cfg, "rid.c", 5)
        )
        rows = [
            json.loads(line)
            for line in (self.work / "eval_log.jsonl").read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        return rows

    def manifest(self, stage: int, seed: int) -> dict:
        return {
            "stage": stage,
            "seed": seed,
            "wver": self.wver,
            "mode": "eval",
            "outcome": "timeout",
            "ticks": 10,
            "win": 0,
            "score": 0.1,
            "quality": 0.2,
            "dims": {},
            "elapsedSec": 0.001,
        }


def test_dev_code_sync_routes_eval_through_ensure_cluster_code(tmp_path, monkeypatch) -> None:
    """`rl.dev_code_sync=true` ⇒ eval 门走 `ensure_cluster_code`（复用并行 pings）。"""
    from remote.dev_code import CodeSyncResult

    h = _Harness(tmp_path, monkeypatch, games=1)
    h.cfg["rl"] = {"dev_code_sync": True}
    calls: list[tuple] = []

    def fake_ensure(nodes, probes=None, *, sync=None, log=None):
        calls.append((list(nodes), probes, sync))
        return CodeSyncResult(expected="deadbeef", probes=probes or [], mode="clean")

    _set(monkeypatch, ed, ensure_cluster_code=fake_ensure)

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        return h.manifest(kw["stage"], kw["seed"]), {}

    rows = h.run(fetch)

    assert [r for r in rows if r.get("event") == "eval"]
    assert len(calls) == 1, calls
    nodes, probes, sync = calls[0]
    assert sync is True
    assert [n["id"] for n in nodes] == ["a97"]
    assert probes is not None and probes[0][0] == "a97"


def test_transient_502_does_not_trip_node_and_games_settle(tmp_path, monkeypatch) -> None:
    """连续 3 次 502（隧道抖动）不得熔断节点，也不得丢局（旧实现：丢局 + 熔断）。"""
    h = _Harness(tmp_path, monkeypatch, games=4)
    calls = {"n": 0}

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        calls["n"] += 1
        h.tasks.append((kw["stage"], kw["seed"]))
        if calls["n"] <= 3:
            raise common.distribution.DistError(502, "")
        return h.manifest(kw["stage"], kw["seed"]), {}

    rows = h.run(fetch)
    played = [r for r in rows if r.get("event") == "eval"]
    assert len(played) == 4, (
        f"应 4 局全结算（旧实现会丢局/熔断）: {[r.get('seed') for r in played]}"
    )
    assert {r["node"] for r in played} == {"a97"}
    summ = [r for r in rows if r.get("event") == "eval_summary"]
    assert summ and summ[-1]["games"] == 4
    joined = "\n".join(h.logs)
    assert "circuit-broken" not in joined  # 瞬断不是节点故障
    assert "瞬断/背压，不计节点故障" in joined


def test_wver_409_reposts_weights_and_keeps_node(tmp_path, monkeypatch) -> None:
    """409 wver-not-cached = 可刷新：就地重发权重，同一节点继续跑（不丢节点/不丢局）。"""
    h = _Harness(tmp_path, monkeypatch, games=1)
    calls = {"n": 0}

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        calls["n"] += 1
        if calls["n"] == 1:
            raise common.distribution.DistError(409, '{"error":"wver not cached here"}')
        return h.manifest(kw["stage"], kw["seed"]), {}

    rows = h.run(fetch)
    played = [r for r in rows if r.get("event") == "eval"]
    assert len(played) == 1 and played[0]["node"] == "a97"
    assert len(h.refreshed) == 1, "409 必须触发一次就地重发"
    assert h.refreshed[0]["node"] == "a97"
    assert h.refreshed[0]["wver"] == h.wver
    # 重发必须与下发/请求同 kind——否则权重又进 rollout 桶，等于白修（B6）
    assert h.refreshed[0]["kind"] == ed.EVAL_WEIGHTS_KIND
    assert "circuit-broken" not in "\n".join(h.logs)


def test_task_lost_404_requeues_without_tripping_node(tmp_path, monkeypatch) -> None:
    """F1：节点重启导致取包丢失（/v1/result 404）⇒ 不丢局、不熔断、清 reuse 账本。

    旧实现：404 不计瞬断 ⇒ attempt 打光即 `dropped`（丢局）+ 3 次熔断整轮。
    """
    h = _Harness(tmp_path, monkeypatch, games=2)
    # 退避是**生产节拍**（1/2/4/8s 封顶），而这条用例的判据是「回队、不计故障、到点再取」——
    # 把首档压到 20ms 后仍走同一条 `retry_at` → `next_eval_wait` → `_take_ready_locked` 的路，
    # 形状与封顶由 `test_eval_yield_split.py::test_requeue_backoff_shape_and_cap` 钉住
    # （改前真等 1s+2s）。常量住 `worker/eval_yield.py`：函数在**调用时**读它自己的模块全局。
    _yield_secs(monkeypatch, requeue_first_sec=0.02, requeue_cap_sec=0.04)
    forgotten: list[str] = []
    real_forget = common.distribution.forget_weights_node

    def spy_forget(nid: str, kind: str | None = None) -> int:
        forgotten.append(nid)
        return real_forget(nid, kind)

    _exec(monkeypatch, forget_weights_node=spy_forget)
    calls = {"n": 0}

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        calls["n"] += 1
        h.tasks.append((kw["stage"], kw["seed"]))
        if calls["n"] <= 4:
            raise common.distribution.DistError(
                404,
                f"{common.task_client.TASK_LOST_MARKER} (restart/purge): "
                '{"error":"unknown task (expired/purged/restart)"}',
            )
        return h.manifest(kw["stage"], kw["seed"]), {}

    rows = h.run(fetch)
    played = [r for r in rows if r.get("event") == "eval"]
    assert len(played) == 2, f"404 不得丢局（旧实现 attempt 打光即 dropped）: {rows}"
    assert {r["node"] for r in played} == {"a97"}
    joined = "\n".join(h.logs)
    assert "circuit-broken" not in joined
    assert "任务丢失·节点重启，已回队、不计故障" in joined
    assert forgotten.count("a97") >= 1, "404 必须清该节点这条腿的 reuse 账本"
    assert h.refreshed == [], "404 不是 409：不得走权重重发路径"


def test_hard_failure_still_trips_node(tmp_path, monkeypatch) -> None:
    """真故障（确定性校验失败）仍要停派——瞬断豁免不得顺手废掉护栏。

    节点在 fail_streak_max(=3) 次连续真失败后 worker 返回（旧行为，未改）；
    4 局语料下因此只发生 3 次 fetch，其余任务永不被取走。
    """
    h = _Harness(tmp_path, monkeypatch, games=4)
    calls = {"n": 0}

    def fetch(*_a, **_kw):
        calls["n"] += 1
        raise common.distribution.DistError(0, "validate: wver mismatch")

    rows = h.run(fetch)
    assert [r for r in rows if r.get("event") == "eval"] == []
    assert calls["n"] == 3, f"真故障连续 3 次后应停派（实测 {calls['n']} 次）"


# ---------------------------------------------------------------------------
# 轮中自救（2026-11-01，z3-p2002ctl it25/it50 的 786 / 285 局缺口）：
#   ① 消费者归零但队列还有活 ⇒ **中途本机兜底**（冻结快照在派发前就建好了）；
#   ② 软失败（503 busy）停派的节点按退避**回场**，而不是一次拥堵就判死整轮。
# 旧实现在主循环里直接 break ⇒ 16.5s / 163.3s 收工（`workers-gone`），窗口还剩 1776s / 1631s。
# ---------------------------------------------------------------------------


def test_fallback_only_local_takes_over_when_nodes_die_midround(tmp_path, monkeypatch) -> None:
    """兜底模式 + 节点轮中被 503 busy 熔断 ⇒ 本机**中途**接盘（旧实现整轮 workers-gone）。

    现场：三节点 18 条线程在派发后十几秒全部退光，队列还剩 786/800 局；本机 0 线程，
    冻结快照 `_eval_frozen_weights.json` 已经建好却没人用。
    """
    _yield_secs(monkeypatch, requeue_first_sec=0.01, requeue_cap_sec=0.02)
    nodes = [{"id": "a97", "url": "http://a97.local", "concurrency": 1}]
    h = _LaneHarness(
        tmp_path,
        monkeypatch,
        games=6,
        nodes=nodes,
        local_slots=2,
        fallback_only=True,
        window_sec=20.0,
    )
    # 软失败熔断压到 2 次：既保证节点腿真的退光，又不让任何一局把瞬断预算（4）用尽
    # （用尽 = 那局被 drop，本机就补不出 6/6）。
    h.cfg["policy"]["nodeSoftFailStreak"] = 2
    calls = {"n": 0}

    def fetch(*_a, **_kw):
        calls["n"] += 1
        raise common.distribution.DistError(503, '{"error":"busy"}')

    rows, _ = h.play(fetch)
    played = [r for r in rows if r.get("event") == "eval"]
    assert len(played) == 6, f"本机必须中途接盘（旧实现 0 局 + workers-gone）: {rows}"
    assert {r["node"] for r in played} == {"local"}, played
    s = _summary(rows)
    assert s["dropped"] == 0 and s["games"] == 6 and s["close_reason"] == "settled", s
    # 不发文本断言：`close_reason == settled`（不是 workers-gone）+ 全是本机局 = 同一件事。


def test_soft_stopped_node_rejoins_after_backoff(tmp_path, monkeypatch) -> None:
    """软失败停派的节点**回场**重取：一次拥堵不是整轮判决。

    旧实现里 `worker()` 因 `soft_streaks` 满而 return 之后没有任何路径再进来 —— 即使
    集群 20s 后就空出来了（it25 收工时窗口还剩 1776s）。
    """
    _yield_secs(
        monkeypatch, requeue_first_sec=0.01, requeue_cap_sec=0.02, soft_comeback_first_sec=0.05
    )
    nodes = [{"id": "a97", "url": "http://a97.local", "concurrency": 1}]
    h = _LaneHarness(
        tmp_path,
        monkeypatch,
        games=4,
        nodes=nodes,
        local_slots=0,
        fallback_only=True,
        window_sec=20.0,
    )
    h.cfg["policy"]["nodeSoftFailStreak"] = 2
    calls = {"n": 0}

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        calls["n"] += 1
        if calls["n"] <= 2:
            raise common.distribution.DistError(503, '{"error":"busy"}')
        return h.manifest(kw["stage"], kw["seed"]), {}

    rows, _ = h.play(fetch)
    played = [r for r in rows if r.get("event") == "eval"]
    assert len(played) == 4 and {r["node"] for r in played} == {"a97"}, played
    s = _summary(rows)
    assert s["close_reason"] == "settled" and s["dropped"] == 0, s
    # 6 次取活 = 2 次 503 + 回场后 4 局（旧实现没有回场路径，只有那 2 次）。
    assert calls["n"] == 6, f"2 次失败 + 回场后 4 局（旧实现只有 2 次）: {calls['n']}"


def test_eval_yields_to_inflight_on_the_same_node(tmp_path, monkeypatch) -> None:
    """eval 让位（2026-11-01，§39）：节点自报在飞 3 / concurrency 4 ⇒ 只开 1 条线程。

    旧实现 eval 无条件按 `concurrency` 开满线程，而 rollout 与 eval 共用同一个节点池
    ⇒ 需求翻倍、池满即 503。这里用**峰值并发**判（不是日志文本）：让位生效 ⇒ 峰值 1，
    不让 ⇒ ≥2（4 条线程同时在跑 6 局）。
    """
    import threading

    nodes = [{"id": "a97", "url": "http://a97.local", "concurrency": 4}]
    live = {"n": 0}
    peak = {"n": 0}
    lock = threading.Lock()

    def make_fetch(h):
        def fetch(*_a, **kw):
            kw = dict(_a[0].__dict__) if _a else kw
            with lock:
                live["n"] += 1
                peak["n"] = max(peak["n"], live["n"])
            try:
                # sleep-ok: 夹具模拟工作量——让 4 条线程真的叠在同一时刻（否则顺序跑完看不出并发上限）
                h.time.sleep(0.05)
                return h.manifest(kw["stage"], kw["seed"]), {}
            finally:
                with lock:
                    live["n"] -= 1

        return fetch

    yielded = _LaneHarness(
        tmp_path,
        monkeypatch,
        games=6,
        nodes=nodes,
        local_slots=0,
        fallback_only=True,
        window_sec=20.0,
        ping_extra={"inflight": 3},
    )
    rows, _ = yielded.play(make_fetch(yielded))
    assert len([r for r in rows if r.get("event") == "eval"]) == 6
    assert peak["n"] == 1, f"在飞 3 / concurrency 4 ⇒ 只许 1 条线程（峰值 {peak['n']}）"

    # 对照组：同一个节点空闲（inflight=0）时 eval 拿满 concurrency（证明上限真的是被算出来的）
    live["n"] = 0
    peak["n"] = 0
    idle = _LaneHarness(
        tmp_path / "idle",
        monkeypatch,
        games=6,
        nodes=nodes,
        local_slots=0,
        fallback_only=True,
        window_sec=20.0,
    )
    rows2, _ = idle.play(make_fetch(idle))
    assert len([r for r in rows2 if r.get("event") == "eval"]) == 6
    assert peak["n"] >= 2, f"空节点不该只开 1 条线程（峰值 {peak['n']}）"


def test_hard_failed_node_never_rejoins(tmp_path, monkeypatch) -> None:
    """真故障（非瞬断）停派 ⇒ **不回场**：回场不得顺手拆掉节点护栏。"""
    h = _Harness(tmp_path, monkeypatch, games=4)
    h.cfg["policy"]["nodeFailStreak"] = 1
    calls = {"n": 0}

    def fetch(*_a, **_kw):
        calls["n"] += 1
        raise common.distribution.DistError(400, "boom")

    rows = h.run(fetch)
    assert calls["n"] == 1, f"真故障一次即停派；回场只对软失败开放（实测 {calls['n']} 次）"
    assert _summary(rows)["close_reason"] == "workers-gone"


@pytest.mark.parametrize("status", [502, 503, 504, 429, 408])
def test_shared_classifier_covers_tunnel_and_backpressure(status: int) -> None:
    """三层共用判据：隧道/背压状态码一律 transient（不得计节点故障）。"""
    assert common.distribution.is_transient_error(common.distribution.DistError(status, "")) is True


# ---------------------------------------------------------------------------
# 2026-09-19 审计 B1–B5（门/收工形态）行为钉：
#   B2 门串行 ping（Σ 每台延迟，两台超时即 ~7s）→ 改并行；
#   B4 ping 失败静默丢弃（日志里看不出是谁/为什么）→ 逐条留痕；
#   B5 权重 POST 全败时无条件 return（本机槽位可用却整轮 0 局）→ 走 local-only；
#   B3 门/权重是屏障：本机槽位干等（本地权重本就在盘上）→ 本机先开工；
#   B1 收工 join(window + taskTimeoutSec)：卡在 HTTP 的线程要等请求自己结束
#      （实测 4–76s/轮，行早已落盘）→ settled 满即断连 + 只等写行的赢家。
# ---------------------------------------------------------------------------


class _LaneHarness:
    """多节点 + 本机槽位脚手架（门/下发/本机直跑均可编排，时间线可断言）。"""

    def __init__(
        self,
        tmp_path: Path,
        monkeypatch,
        *,
        games: int,
        nodes: list[dict],
        local_slots: int = 0,
        ping_delay: float = 0.0,
        ping_hook: Any = None,
        ping_fail: tuple[str, ...] = (),
        #: 额外合并进 ping 载荷（例：`{"inflight": 3}` —— eval 让位的输入）。
        ping_extra: dict | None = None,
        post_ok: bool = True,
        post_delay: float = 0.0,
        gate_open: bool = True,
        window_sec: float = 60.0,
        fallback_only: bool = False,
    ) -> None:
        import threading
        import time

        self.mp = monkeypatch
        self.time = time
        self.work = tmp_path / "lanes"
        self.work.mkdir(parents=True)
        self.weights = self.work / "w.json"
        self.weights.write_text('{"arch":{}}', encoding="utf-8")
        self.traj = self.work / "it1"
        self.traj.mkdir()
        self.wver = common.distribution.weights_fingerprint(str(self.weights))
        self.logs: list[str] = []
        self.pinged: list[str] = []
        self.local_games: list[int] = []
        self.local_seen_at: list[float] = []
        self.gate_done_at: float | None = None
        #: `post_until` 的等待结果（`None` = 该用例没挂条件）；False = 条件在兜底时间内没成立。
        self.post_wait_ok: bool | None = None
        #: 权重门返回的那一刻已经跑起的本机局数（结构事实，与时钟粒度无关）。
        self.post_saw_local = 0
        #: 可选：权重门要**等它成立**再返回（例：等本机首局真的开跑）。构造之后挂，
        #: 这样 lambda 里引用 `h` 自己的属性时类型是确定的（mypy 友好）。
        self.post_until: Any = None
        self.args = types.SimpleNamespace(
            eval_games_per_stage=games,
            total_stages=1,
            eval_window_sec=window_sec,
            eval_stages="2000-2000",
            max_ticks=10,
            difficulty="hard",
        )
        # 注解不是装饰：子类/用例会往 `policy` 里按 key 改值（`nodeSoftFailStreak`），
        # 不标注时 mypy 把字面量推成 `dict[str, Collection[str]]` ⇒ 索引赋值报红（2026-11-01）。
        self.cfg: dict[str, Any] = {
            "nodes": nodes,
            "policy": {"evalLocalSlots": local_slots, "nodeFailStreak": 3},
        }
        self.gate = threading.Event()
        self.window_sec = window_sec
        self.fallback_only = fallback_only
        #: `play()` 开跑时刻 —— 用例可以用它表达「窗口已过期」这类**事件**，而不是猜时长。
        self.play_t0 = 0.0
        if gate_open:
            self.gate.set()
        id_of = {str(n["url"]): str(n["id"]) for n in nodes}

        def ping(url: str, _key: str, timeout: float = 3.0) -> dict | None:
            if ping_hook is not None:
                # 事件驱动编排点（例：并行性用 Barrier 证明，而不是比墙钟）
                ping_hook(id_of.get(url, url))
            if ping_delay:
                # sleep-ok: 夹具模拟的工作量：慢节点的 ping 往返
                time.sleep(ping_delay)
            self.pinged.append(id_of.get(url, url))
            if id_of.get(url, url) in ping_fail:
                return None
            return {
                "evalSupport": True,
                "stageJsonSupport": True,
                "bunVersion": "1.1.0",
                "codeHash": "deadbeef",
                "cpus": 1,
                **(ping_extra or {}),
            }

        def post(nodes_: list, *a: Any, **k: Any) -> list:
            if self.post_until is not None:
                # 事件驱动（2026-09-24 修 CPU 满载下的门禁 flake）：权重门**等条件成立**
                # 再返回（例：等本机首局真的开跑）——「本机不等门」从「机器够快」变成
                # 构造性事实。没等到也照样往下走：`post_wait_ok=False` 让用例响亮地红。
                self.post_wait_ok = _wait_until(self.post_until)
            self.post_saw_local = len(self.local_games)
            if post_delay:
                # sleep-ok: 夹具模拟的工作量：权重下发的往返耗时
                time.sleep(post_delay)
            self.gate_done_at = time.monotonic()
            if not post_ok:
                return []
            # 保留调用方**算出来的** `c`（eval 让位后的上限）：写死 `concurrency` 会让
            # 夹具在节点报 inflight 时仍按满额起线程，让位用例变成自证。
            return [
                {
                    "id": n["id"],
                    "url": n["url"],
                    "key": "",
                    "c": n.get("c", n.get("concurrency", 1)),
                    "baseC": n.get("baseC", n.get("concurrency", 1)),
                }
                for n in nodes_
            ]

        _set(monkeypatch, common.codehash, compute_code_hash=lambda: "deadbeef")
        _set(monkeypatch, common.distribution, node_ping=ping)

        def runner(spec, **kw) -> dict:
            # 本机直跑签名与生产一致（一个 `EvalGameSpec`）：字段名必须对齐，否则只会
            # 静默变成「本机局全失败」，门/收工的断言就测不到真东西。
            self.local_games.append(spec.seed)
            self.local_seen_at.append(time.monotonic())
            return self.manifest(spec.stage, spec.seed)

        _ed(
            monkeypatch,
            post_weights_parallel=post,
            log=self.logs.append,
            run_local_eval_game=runner,
        )
        _exec(monkeypatch, refresh_weights=lambda *a, **k: True)
        stub_toolchain(monkeypatch, ed, "1.1.0")

    def manifest(self, stage: int, seed: int) -> dict:
        return {
            "stage": stage,
            "seed": seed,
            "wver": self.wver,
            "mode": "eval",
            "outcome": "timeout",
            "ticks": 10,
            "win": 0,
            "score": 0.1,
            "quality": 0.2,
            "dims": {},
            "elapsedSec": 0.001,
        }

    def play(self, fetch, *, run_id: str = "rid.lane", it: int = 7) -> tuple[list[dict], float]:
        """跑一轮（假节点，不碰网络），返回 (全部日志行, 墙钟秒)。

        `run_id` 决定 `eval_iter_id`（= 节点 resultCache 的迭代键）：两轮并发用例靠它
        区分「这一局是谁的」——生产里同一门课的多轮共用一个 run_id + 不同 it，
        本夹具的固定种子池与 it 无关，故用 run_id 做轮身份；`it` 只进日志/summary。
        """
        common.distribution.weights_push_cache_reset()
        _exec(self.mp, fetch_task=fetch)
        t0 = self.time.monotonic()
        self.play_t0 = t0
        ed.dispatch_eval_round(
            EvalDispatchSpec(
                "bun",
                str(self.weights),
                self.traj,
                self.args,
                self.cfg,
                run_id,
                it,
                local_gate=self.gate,
                local_fallback_only=self.fallback_only,
            )
        )
        elapsed = self.time.monotonic() - t0
        ledger = self.work / "eval_log.jsonl"
        # 整轮跳过（无节点也无本机）时不建账本文件——退回空行集。
        rows = (
            [
                json.loads(line)
                for line in ledger.read_text(encoding="utf-8").splitlines()
                if line.strip()
            ]
            if ledger.exists()
            else []
        )
        return rows, elapsed


def _fast_fetch(h):
    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        return h.manifest(kw["stage"], kw["seed"]), {}

    return fetch


def test_eval_request_scope_is_per_course(tmp_path, monkeypatch) -> None:
    """同进程兄弟课程、同 iter_id 的 eval 轮，断连作用域必须不同。

    2026-11-02 z4-nav/z4-polish 现场：两门课共享 `RUN_ID` ⇒ `{RUN_ID}.{it}ev`
    逐字节相同；z4-nav settled 的 `abort_active_requests(req_scope)` 把 z4-polish
    的在飞请求成片掐成 `aborted: settled complete`（it0/it10/it15 各一次，每次
    停派十几分钟）。这里直接钉住「一轮内只用同一 scope、两门课之间 scope 不相交」。
    """
    seen_by_course: dict[str, set[str]] = {}
    current: list[set[str]] = [set()]

    def spy_abort(tag: str = "") -> int:
        current[0].add(tag)
        return 0

    _ed(monkeypatch, abort_active_requests=spy_abort)
    for name in ("z4-nav", "z4-polish"):
        work = tmp_path / name
        work.mkdir()
        h = _Harness(work, monkeypatch, games=1)
        h.args.course_obj = types.SimpleNamespace(name=name, stage_json=lambda _s: None)
        h.args.course_frozen_bytes = f"course:{name}".encode()
        current[0] = set()
        h.run(_fast_fetch(h))
        seen_by_course[name] = current[0]
    nav, polish = seen_by_course["z4-nav"], seen_by_course["z4-polish"]
    assert nav and polish, seen_by_course
    assert nav.isdisjoint(polish), f"两门课共用了断连作用域：{nav & polish}"
    assert len(nav) == 1 and len(polish) == 1, seen_by_course


def test_gate_pings_nodes_in_parallel(tmp_path, monkeypatch) -> None:
    """B2：门必须并行探测——3 台各 0.3s，串行 = 0.9s（实测两台超时即 ~7s）。

    事件驱动（2026-09-24 修 CPU 满载下的门禁 flake）：判据从「墙钟 < 0.7s」换成
    **`Barrier(3)`** —— 三台必须**同时**进入 ping 才可能一起通过。串行实现里第一个
    ping 永远等不到同伴 ⇒ 屏障超时（`broken` 非空）⇒ 响亮地红。原判据在满载机器上
    会把「并行但被抢占」误判成「串行」（04:xx 连跑里同类墙钟断言红过）。
    """
    nodes = [{"id": f"n{i}", "url": f"http://n{i}.local", "concurrency": 1} for i in range(3)]
    barrier = threading.Barrier(len(nodes))
    broken: list[str] = []

    def _hook(nid: str) -> None:
        try:
            barrier.wait(timeout=20.0)  # 兜底：串行时 20s 后 BrokenBarrierError
        except threading.BrokenBarrierError:
            broken.append(nid)

    h = _LaneHarness(tmp_path, monkeypatch, games=1, nodes=nodes, local_slots=0, ping_hook=_hook)
    rows, _ = h.play(_fast_fetch(h))
    assert not broken, f"门是串行的：这些 ping 没等到同伴（{broken}）"
    assert sorted(h.pinged) == ["n0", "n1", "n2"], "每台都要探到"
    assert any(r.get("event") == "eval" for r in rows)


def test_ping_failure_is_logged_with_node_id(tmp_path, monkeypatch) -> None:
    """B4：ping 失败的节点必须逐条留痕（旧实现静默 continue，排查黑洞）。"""
    nodes = [
        {"id": "a95", "url": "http://a95.local", "concurrency": 1},
        {"id": "a96", "url": "http://a96.local", "concurrency": 1},
    ]
    h = _LaneHarness(
        tmp_path,
        monkeypatch,
        games=1,
        nodes=nodes,
        ping_fail=("a96",),
        local_slots=1,
    )
    h.play(_fast_fetch(h))
    joined = "\n".join(h.logs)
    assert "node a96" in joined and "ping 失败/超时" in joined, joined
    assert "node a95" not in joined


def test_all_weight_posts_failed_falls_back_to_local(tmp_path, monkeypatch) -> None:
    """B5：POST 全败但本机槽位可用 ⇒ 走 local-only（旧实现整轮 0 局 + return）。"""
    nodes = [{"id": "a97", "url": "http://a97.local", "concurrency": 1}]
    h = _LaneHarness(tmp_path, monkeypatch, games=2, nodes=nodes, local_slots=2, post_ok=False)
    rows, _ = h.play(_fast_fetch(h))
    played = [r for r in rows if r.get("event") == "eval"]
    assert len(played) == 2 and {r["node"] for r in played} == {"local"}, played
    joined = "\n".join(h.logs)
    assert "all weight POSTs failed — local-only eval this round" in joined
    assert "— skipped this round" not in joined


def test_fallback_only_healthy_node_never_starts_local(tmp_path, monkeypatch) -> None:
    """兜底模式 + 健康节点 ⇒ 本机零线程、零局、零预留（in-loop 的正题）。"""
    nodes = [{"id": "a97", "url": "http://a97.local", "concurrency": 1}]
    h = _LaneHarness(
        tmp_path,
        monkeypatch,
        games=2,
        nodes=nodes,
        local_slots=2,
        fallback_only=True,
    )
    rows, _ = h.play(_fast_fetch(h))
    played = [r for r in rows if r.get("event") == "eval"]
    assert len(played) == 2 and {r["node"] for r in played} == {"a97"}, played
    assert h.local_games == [], f"健康集群不得跑本机局（实际 {h.local_games}）"
    summ = [r for r in rows if r.get("event") == "eval_summary"][-1]
    assert (summ.get("nodes") or {}).get("local") is None, summ


def test_fallback_only_no_nodes_runs_local(tmp_path, monkeypatch) -> None:
    """兜底模式 + 无节点 ⇒ 本机启动并落 local 行（集群全挂时的唯一执行面）。"""
    h = _LaneHarness(tmp_path, monkeypatch, games=2, nodes=[], local_slots=2, fallback_only=True)
    rows, _ = h.play(_fast_fetch(h))
    played = [r for r in rows if r.get("event") == "eval"]
    assert len(played) == 2 and {r["node"] for r in played} == {"local"}, played
    assert len(h.local_games) == 2


def test_fallback_only_all_weight_posts_failed_runs_local(tmp_path, monkeypatch) -> None:
    """兜底模式 + 节点 ping 通过但权重全发不出去 ⇒ 等同集群不可用，本机兜底。"""
    nodes = [{"id": "a97", "url": "http://a97.local", "concurrency": 1}]
    h = _LaneHarness(
        tmp_path,
        monkeypatch,
        games=2,
        nodes=nodes,
        local_slots=2,
        post_ok=False,
        fallback_only=True,
    )
    rows, _ = h.play(_fast_fetch(h))
    played = [r for r in rows if r.get("event") == "eval"]
    assert len(played) == 2 and {r["node"] for r in played} == {"local"}, played


def test_fallback_only_partial_post_success_is_remote_only(tmp_path, monkeypatch) -> None:
    """两个节点只有一个权重下发成功 ⇒ `nodes_ok` 非空，仍纯远端、不启动本机。"""
    nodes = [
        {"id": "a97", "url": "http://a97.local", "concurrency": 1},
        {"id": "a96", "url": "http://a96.local", "concurrency": 1},
    ]
    h = _LaneHarness(tmp_path, monkeypatch, games=2, nodes=nodes, local_slots=1, fallback_only=True)
    _ed(
        h.mp,
        post_weights_parallel=lambda alive, *a, **k: [
            {"id": n["id"], "url": n["url"], "key": "", "c": 1} for n in alive[:1]
        ],
    )
    rows, _ = h.play(_fast_fetch(h))
    played = [r for r in rows if r.get("event") == "eval"]
    assert len(played) == 2 and {r["node"] for r in played} == {"a97"}, played
    assert h.local_games == [], "只要还有一个可用节点，本机就不参与"


def test_fallback_only_slots_zero_skips_without_local(tmp_path, monkeypatch) -> None:
    """兜底模式 + 无节点 + evalLocalSlots=0 ⇒ 不跑本机，按既有 skip 路径收工。"""
    h = _LaneHarness(tmp_path, monkeypatch, games=2, nodes=[], local_slots=0, fallback_only=True)
    rows, _ = h.play(_fast_fetch(h))
    assert [r for r in rows if r.get("event") == "eval"] == []
    assert h.local_games == []


def test_weight_post_failure_without_local_still_skips(tmp_path, monkeypatch) -> None:
    """B5 的反面：本机也不可用时仍须响亮跳过（护栏不许被顺带拆掉）。"""
    nodes = [{"id": "a97", "url": "http://a97.local", "concurrency": 1}]
    h = _LaneHarness(
        tmp_path,
        monkeypatch,
        games=2,
        nodes=nodes,
        local_slots=0,
        post_ok=False,
        gate_open=False,
    )
    rows, _ = h.play(_fast_fetch(h))
    assert [r for r in rows if r.get("event") == "eval"] == []
    assert "all weight POSTs failed — skipped this round" in "\n".join(h.logs)


def test_local_slots_start_before_weight_gate(tmp_path, monkeypatch) -> None:
    """B3：本机槽位不等权重门（本地权重本就在盘上；旧形态里本地首个结果晚于门）。

    事件驱动（2026-09-24 修 CPU 满载下的门禁 flake）：原来是 `post_delay=1.0`（假装
    权重下发要 1s）+ `local_seen_at < gate_done_at` —— 满载时本机线程还没被调度，1s
    就过去了 ⇒ 用例红在环境上。现在门**等到本机首局真的开跑**才返回（`post_until`），
    「本机不等门」是构造性的；旧形态（门后才孵化本机线程）会让等待超时 ⇒
    `post_wait_ok=False` ⇒ 红。
    """
    nodes = [{"id": "a97", "url": "http://a97.local", "concurrency": 1}]
    h = _LaneHarness(tmp_path, monkeypatch, games=2, nodes=nodes, local_slots=2)
    h.post_until = lambda: bool(h.local_games)
    rows, _ = h.play(_fast_fetch(h))
    assert len([r for r in rows if r.get("event") == "eval"]) == 2
    assert h.post_wait_ok, "权重门没等到本机首局开跑（旧形态：门后才孵化本机线程）"
    assert h.gate_done_at is not None, "权重门必须跑过"
    assert h.local_seen_at, "本机槽位必须真跑了局"
    # 不用 `local_seen_at < gate_done_at` 判次序：Windows 的 `time.monotonic()` 粒度 ~15.6ms，
    # 事件驱动后两者只差几微秒 ⇒ 两次取样会落到**同一个** tick、`<` 变成掷硬币（2026-09-24
    # 实测：两个值逐位相等）。契约本身（门返回前本机已开跑）由上面的 `post_wait_ok` 钉住。
    assert h.post_saw_local >= 1, "权重门返回时本机还没开跑（旧形态：门后才孵化本机线程）"


def test_settled_full_teardown_does_not_wait_for_slow_node(tmp_path, monkeypatch) -> None:
    """B1：settled 满 → 立即收工（旧实现 join(window + taskTimeoutSec) 会等慢节点）。"""
    nodes = [
        {"id": "fast", "url": "http://fast.local", "concurrency": 1},
        {"id": "slow", "url": "http://slow.local", "concurrency": 1},
    ]
    h = _LaneHarness(tmp_path, monkeypatch, games=4, nodes=nodes, local_slots=0)

    slow_done: list[float] = []
    slow_started = threading.Event()
    fast_gate: list[bool] = []

    def fetch(spec, *_a, **kw):
        url = spec.url
        kw = dict(spec.__dict__)
        if url == "http://slow.local":
            slow_started.set()
            # sleep-ok: 夹具模拟的工作量：慢节点一口 SLOW_NODE_SEC（回包对结果无用，tail-race 已由快节点结算）
            h.time.sleep(SLOW_NODE_SEC)
            slow_done.append(h.time.monotonic())
            return h.manifest(kw["stage"], kw["seed"]), {}
        # 快节点的**第一口**先等慢节点真的在跑：否则快节点可能在慢节点线程被调度前
        # 就把 4 局全吃掉（实测如此）——用例的前提（慢节点拿着一局在途）会随机消失。
        if not fast_gate:
            fast_gate.append(slow_started.wait(20.0))
        return h.manifest(kw["stage"], kw["seed"]), {}

    rows, elapsed = h.play(fetch)
    returned_at = h.time.monotonic()
    summ = [r for r in rows if r.get("event") == "eval_summary"]
    assert summ and summ[-1]["games"] == 4, summ
    assert fast_gate and fast_gate[0], "慢节点没能在 20s 内开工（用例前提失效）"
    # 事件驱动（2026-09-24）：判据是**次序**（慢节点那局的回包在收工之后才到 ⇒ 收工没等它；
    # 通常收工时它还在飞，列表直接为空），不是「墙钟 < 2.0s」——那个数只反映机器快慢，
    # 反映不了「等没等」。
    # order-ok: 粗序事实（同进程 monotonic，只信先后，不信毫秒差）
    assert not slow_done or min(slow_done) > returned_at, (
        "收工等了慢节点：它的局在 play 返回前就结束了（旧实现 join(window + taskTimeoutSec)）"
    )
    # timing-ok: 相对判据（阈值 = 场景的 SLOW_NODE_SEC）
    assert elapsed < SLOW_NODE_SEC, f"settled 满后不该等慢节点（实测 {elapsed:.2f}s）"
    assert "settled 满（4/4）" in "\n".join(h.logs)


def test_window_expiry_still_lands_inflight_games(tmp_path, monkeypatch) -> None:
    """B1 的反面：墙钟到点**不砍在飞**——窗口内起跑的局照样落账（有界宽限）。

    事件驱动（2026-09-24）：慢节点的回包现在**等窗口真的过期**才落地（原来是 `sleep(0.6)`
    vs 窗口 1.0s —— 那局其实在窗口内就结算了，「到点仍在飞」这个契约根本没被测到）。
    宽限常量是 120s，所以就算机器满载，`elapsed` 也该、且只该在窗口后一点点就返回。
    """
    # 窗 1.0 → 0.4（2026-09-29，§43）：判据是「回包**在窗过期之后**才落地、但照样入账」，
    # 窗长就是本用例的固有开销（fetch 必须真等到窗过期）；局在 `play()` 一开局就派出去
    # （mock 节点、零延迟）⇒ 0.4s 对「在窗内起跑」仍有 10× 余量。
    nodes = [{"id": "a97", "url": "http://a97.local", "concurrency": 1}]
    h = _LaneHarness(tmp_path, monkeypatch, games=1, nodes=nodes, local_slots=0, window_sec=0.4)
    past_window: list[bool] = []

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        past_window.append(
            _wait_until(lambda: h.time.monotonic() - h.play_t0 >= h.window_sec + 0.05, timeout=30.0)
        )
        return h.manifest(kw["stage"], kw["seed"]), {}

    rows, elapsed = h.play(fetch)
    played = [r for r in rows if r.get("event") == "eval"]
    assert past_window and past_window[0], "回包没能等到窗口过期（用例前提失效）"
    assert len(played) == 1, f"窗口到点的在飞局必须落账: {rows}"
    # timing-ok: 相对判据（阈值 = 场景窗口 h.window_sec + 5s 宽限）
    assert elapsed < h.window_sec + 5.0, f"宽限不该失控（实测 {elapsed:.2f}s）"


@pytest.mark.parametrize("lane", ["node", "local"])
def test_result_returning_after_close_is_dropped(tmp_path, monkeypatch, lane) -> None:
    """收工后返回的僵尸局必须丢弃（2026-11-04 超额根因）。

    收工路径取**窗口到期 + 有界宽限**：任务级仲裁后 rollout 不再撤销在飞局，本轮也
    不会被插队收手，于是「summary 已落盘、回包才到」只剩这条腿。宽限
    （`inflight_grace_cap(task_timeout)`）用尽仍在飞的局，回包时本轮已 `closed`——
    旧实现照样写行 ⇒ 下一轮按看不到这行的 `done` 快照重派同一 (stage,seed) ⇒
    同轮两行、局数超出语料（z6-speed it90 实测：同一 `ticks` 的两行相隔 3s，
    一行 a98、一行 self）。
    """
    node_lane = lane == "node"
    nodes = [{"id": "a97", "url": "http://a97.local", "concurrency": 1}] if node_lane else []
    h = _LaneHarness(
        tmp_path,
        monkeypatch,
        games=1,
        nodes=nodes,
        local_slots=0 if node_lane else 1,
        fallback_only=not node_lane,
        window_sec=0.4,
    )
    # 宽限上界 = min(taskTimeoutSec, EVAL_INFLIGHT_GRACE_SEC)：缩到 1s 让用例可等
    # （默认 900s 会让「收工先于回包」这个前提要等 120s）。
    h.cfg["policy"]["taskTimeoutSec"] = 1.0
    started = threading.Event()
    release = threading.Event()
    #: 僵尸写者的线程对象：放行后 join 它 = 等「收包 → 结算」这条路走完（不靠日志文本同步）。
    writer: dict = {}

    def _blocking_fetch(*_a, **kw):
        writer["t"] = threading.current_thread()
        started.set()
        assert release.wait(timeout=30.0), "回包未被放行（用例内部死锁）"
        return h.manifest(kw["stage"], kw["seed"]), {}

    def _blocking_runner(spec, *_a, **_k):
        writer["t"] = threading.current_thread()
        started.set()
        assert release.wait(timeout=30.0), "本机局未被放行（用例内部死锁）"
        return h.manifest(spec.stage, spec.seed)

    _ed(monkeypatch, run_local_eval_game=_blocking_runner)
    box: dict = {}

    def _run() -> None:
        box["rows"], _elapsed = h.play(_blocking_fetch)

    t = threading.Thread(target=_run, daemon=True, name="zombie-eval-test")
    t.start()
    try:
        assert started.wait(timeout=20.0), "评估没开跑（用例前提失效）"
        # 窗口到期（0.4s）→ 有界宽限（1s）→ 收工；回包此刻仍被扣住 ⇒ 收工先于回包。
        t.join(timeout=20.0)
        assert not t.is_alive(), "在飞局把收工拖过了有界宽限"
        rows = box["rows"]
        summ = [r for r in rows if r.get("event") == "eval_summary"]
        assert summ and summ[-1]["close_reason"] == "window", summ
        assert summ[-1]["games"] == 0 and summ[-1]["dropped"] == 1, summ
        assert [r for r in rows if r.get("event") == "eval"] == []
    finally:
        release.set()  # 放行僵尸回包（旧实现会在这里补写一行）
    zombie = writer.get("t")
    assert zombie is not None, "僵尸写者线程未登记（用例前提失效）"
    zombie.join(timeout=20.0)
    assert not zombie.is_alive(), "僵尸写者未在放行后收尾"
    late = [
        json.loads(line)
        for line in (h.work / "eval_log.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    assert [r for r in late if r.get("event") == "eval"] == [], "收工后的回包不得补写行"


# ---------------------------------------------------------------------------
# B6（2026-09-19）：干净评估的权重 kind 独立成 'eval'，不再蹭训练 rollout 桶。
# 节点按 (kind, wver) 分桶缓存权重；同桶时训练每轮刷 churn 与 eval 那份互相驱逐/清场，
# eval 局随即 409「wver not cached here」，客户端只能靠 409 自愈重发兜底。
# ---------------------------------------------------------------------------


def test_eval_leg_uses_its_own_weights_kind(tmp_path, monkeypatch) -> None:
    """三处 kind 必须同源：权重 POST 的 x-kind、局请求的 ?kind=、409 重发的 kind。

    任一漏传都会取错桶（POST 进 eval 桶、请求去 rollout 桶取 ⇒ 整轮 409；反之亦然）。
    旧实现三处都是 'rollout'（与训练 churn 同桶）。
    """
    h = _Harness(tmp_path, monkeypatch, games=1)
    posted: list[dict] = []
    seen: list[dict] = []

    def spy_post(nodes, *_a, **kw):
        posted.append(kw)
        return [{"id": n["id"], "url": n["url"], "key": "", "c": 1} for n in nodes]

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        seen.append(kw)
        return h.manifest(kw["stage"], kw["seed"]), {}

    _ed(h.mp, post_weights_parallel=spy_post)
    rows = h.run(fetch)

    assert ed.EVAL_WEIGHTS_KIND == "eval"  # 节点侧桶名（协议的一部分）
    assert [r for r in rows if r.get("event") == "eval"], "该轮应有远端结算的局"
    assert posted and posted[0]["kind"] == ed.EVAL_WEIGHTS_KIND, posted
    assert seen and seen[0]["kind"] == ed.EVAL_WEIGHTS_KIND, seen


def test_eval_dispatch_kind_is_single_sourced() -> None:
    """源码守卫：eval 腿的权重桶名只有一个来源（防半途改回 rollout 桶）。

    三处使用分住两个文件：权重 POST 在派发器（`trainer/eval_dispatch.py`），局请求、
    409 重发与任务丢失后的桶清理在执行层（`worker/eval_exec.py`）。执行层经
    `Grant.round.weights_kind` 取常量而不是 import 派发器——分层守卫不允许 worker
    依赖 trainer。
    """
    disp = Path(ed.__file__).read_text(encoding="utf-8")
    exec_src = Path(ee.__file__).read_text(encoding="utf-8")

    def _str_consts(src: str) -> set[str]:
        return {
            n.value
            for n in ast.walk(ast.parse(src))
            if isinstance(n, ast.Constant) and isinstance(n.value, str)
        }

    assert _str_consts(disp).isdisjoint({"rollout"}), "派发器又写回了 rollout 桶名"
    assert _str_consts(exec_src).isdisjoint({"rollout"}), "执行层又写回了 rollout 桶名"
    assert disp.count("EVAL_WEIGHTS_KIND") >= 3  # 定义 + weights_kind 入轮 + POST
    assert exec_src.count("kind=rnd.weights_kind") == 3  # 局请求 / 409 重发 / 丢桶


# ---------------------------------------------------------------------------
# 2026-10-08：eval 腿任务缺课程血缘 ⇒ 兄弟课程的评估局在节点 resultCache 互串。
#   多课程同进程共享 RUN_ID ⇒ eval iterId=`{RUN_ID}.{it}ev` 恒同；stage/seed/sjHash
#   也同 ⇒ 同键。节点键配方（tools/agent/sampler-agent.ts::taskKey）里 course_fp 是
#   唯一的课程隔离分量——rollout 腿已带（D14），eval 腿漏了。
#   现场：2026-10-08 18:40 x23-cm3 it50 (2001,860141) 从 node mac 拿到 x23-cm2
#   it50 权重的结果（wver mismatch ×2、attempt 打光 ⇒ dropped=1）；同模式 2026-10-06
#   已在 x21-psh-b0 it155 (2003,860027) 发生过一次。
# ---------------------------------------------------------------------------


def test_eval_fetch_carries_course_fp(tmp_path, monkeypatch) -> None:
    """A-eval 的局请求必须带 course_fp（节点 resultCache 键的课程隔离分量）。

    缺它时，两门课**同秒**评估（同进程锁步）在任一节点上同 (stage,seed) 请求会命中
    对方先落的结果——回传对方 wver 被 `validate_eval_result` 拒绝；重试仍可能再命中
    同一霉点，两次 attempt 打光即 dropped（不是节点故障，是键串了）。
    """
    import hashlib

    class _FakeCourse:
        """最小课程桩：只需 course_fp 取值前提 + stage_json（非自定义关 ⇒ None）。"""

        def stage_json(self, stage: int) -> str | None:
            return None

    h = _Harness(tmp_path, monkeypatch, games=1)
    h.args.course_obj = _FakeCourse()  # 非 None ⇒ 课程路径（course_fp_for_args 的取值前提）
    h.args.course_frozen_bytes = b'{"name":"x23-cm3"}'
    expect = hashlib.sha256(h.args.course_frozen_bytes).hexdigest()
    seen: list[dict] = []

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        seen.append(kw)
        return h.manifest(kw["stage"], kw["seed"]), {}

    rows = h.run(fetch)
    assert seen, "该轮应有远端结算的局"
    assert all(kw.get("course_fp") == expect for kw in seen), (
        "eval 腿 fetch 必须透传课程血缘（缺 ⇒ 兄弟课程同 (stage,seed) 在节点同键互串，"
        f"回传对方权重结果被 wver 门拒绝）: {[kw.get('course_fp') for kw in seen]}"
    )
    # summary 的课程血缘与请求同源（同一份 course_fp_for_args 读数，不许两处各算）。
    summ = [r for r in rows if r.get("event") == "eval_summary"]
    assert summ and summ[-1]["course_fp"] == expect


# ---------------------------------------------------------------------------
# 2026-10-02：收官轮 eval 缺失 + dropped 局静默丢失（plan/eval-final-round-and-dropped）。
#   ① record 失败 = 「认领已计、行未落盘」（h4-aim-k25 it0 的 8 局）——成功边界必须是
#      **eval 行落盘**；失败要有 record-failed meta + WARN + summary missing 原因。
#   ② tail-race 副本可在原件 record() 进行中结算 —— 认领集（seen）不许下移，
#      否则同 (stage,seed) 记两行（W1 的「改坏必红」构造性证明）。
# ---------------------------------------------------------------------------


def test_record_failure_keeps_game_out_of_landed(tmp_path, monkeypatch) -> None:
    """record 失败（eval_row 抛错）⇒ 本局不算落盘：meta 记 record-failed、summary 缺口带原因。

    现状（W1 之前）红：异常逃出 worker（无 try/重试）、meta 无痕、summary 无 missing。
    """
    h = _Harness(tmp_path, monkeypatch, games=2)
    bad: list[dict] = []

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        m = h.manifest(kw["stage"], kw["seed"])
        if not bad:
            bad.append(m)  # 第一局模拟「行落盘失败」
        return m, {}

    orig_eval_row = ed.eval_row

    def flaky_eval_row(manifest, **kw):
        if bad and manifest is bad[0]:
            raise KeyError("kills")  # eval_row 缺键 = 行未落盘的现实形态
        return orig_eval_row(manifest, **kw)

    _ed(monkeypatch, eval_row=flaky_eval_row)
    rows = h.run(fetch)
    bad_seed = int(bad[0]["seed"])
    played = [r for r in rows if r.get("event") == "eval"]
    summ = [r for r in rows if r.get("event") == "eval_summary"]
    assert len(played) == 1, f"失败局不得有行（成功边界=行落盘）: {played}"
    assert summ and summ[-1]["games"] == 1 and summ[-1]["dropped"] == 1, summ
    assert summ[-1].get("missing") == [
        {"stage": 2000, "seed": bad_seed, "reason": "record-failed"}
    ], summ[-1].get("missing")
    meta = [
        json.loads(line)
        for line in (h.work / "dist-agent-meta.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    failed = [r for r in meta if r.get("mode") == "eval" and r.get("ok") is False]
    assert len(failed) == 1, f"落盘失败必须留 meta 痕（h4-aim-k25 it0 的 8 局就是无痕）: {meta}"
    assert str(failed[0].get("reason") or "").startswith("record-failed"), failed[0]
    assert "落盘失败" in "\n".join(h.logs)


def test_record_transient_failure_retries_then_lands(tmp_path, monkeypatch) -> None:
    """G4 可恢复面：首次落盘失败 ⇒ 本线程重试后成功落盘，缺口为 0、无 record-failed meta。

    成功边界 = eval 行 append 成功；重试次数 = 1 + EVAL_RECORD_RETRY_MAX（与 EVAL_TASK_ATTEMPTS
    同家，worker/eval_local.py）。
    """
    h = _Harness(tmp_path, monkeypatch, games=1)
    calls = {"n": 0}
    orig_eval_row = ed.eval_row

    def flaky_eval_row(manifest, **kw):
        calls["n"] += 1
        if calls["n"] == 1:
            raise OSError("disk hiccup")  # 首次失败，重试应恢复
        return orig_eval_row(manifest, **kw)

    _ed(monkeypatch, eval_row=flaky_eval_row)
    rows = h.run(lambda spec, *_a, **kw: (h.manifest(spec.stage, spec.seed), {}))
    played = [r for r in rows if r.get("event") == "eval"]
    summ = [r for r in rows if r.get("event") == "eval_summary"]
    assert len(played) == 1 and calls["n"] == 2, (played, calls)
    assert summ and summ[-1]["games"] == 1 and summ[-1]["dropped"] == 0, summ
    assert summ[-1].get("missing") == [], summ[-1].get("missing")
    meta_path = h.work / "dist-agent-meta.jsonl"
    meta = [
        json.loads(line)
        for line in meta_path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    assert [r for r in meta if r.get("ok") is False] == [], meta
    assert "落盘失败" in "\n".join(h.logs), h.logs


def test_fanout_copy_during_record_is_deduped(tmp_path, monkeypatch) -> None:
    """record 进行中副本结算 ⇒ 必须按 dup 丢弃，不得双计（认领集不许下移）。

    构造：3 节点 2 局——两个主副本各占一局（其中一条卡在 record() 里），第三个节点
    尾段竞速一局；副本腿等 record 开始后才返回 ⇒ 它结算时目标任务**已在 record 中**。
    正确实现（claim 先行）：副本命中 `seen` → `dup settle … — dropped`，账本 1 行。
    错误实现（seen.add 下移到 record 之后）：副本看不到认领 ⇒ 自己记一行 ⇒ 双计。
    """
    nodes = [
        {"id": "a97", "url": "http://a97.local", "concurrency": 1},
        {"id": "a98", "url": "http://a98.local", "concurrency": 1},
        {"id": "a99", "url": "http://a99.local", "concurrency": 1},
    ]
    h = _LaneHarness(tmp_path, monkeypatch, games=2, nodes=nodes, local_slots=0)
    rec_started = threading.Event()
    release_rec = threading.Event()
    calls_lock = threading.Lock()
    calls = [0]
    all_fetching = threading.Event()
    orig_eval_row = ed.eval_row

    def slow_eval_row(manifest, **kw):
        rec_started.set()
        assert release_rec.wait(timeout=30.0), "record 未被放行（用例内部死锁）"
        return orig_eval_row(manifest, **kw)

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        # 构造（2026-10-02 修满载 flake）：3 条腿（2 主副本 + 1 竞速副本）必须在**同一次
        # 在飞窗口**内齐到再放行——否则满载时竞速腿可能晚到、看到 inflight 已清而径直返回
        # （「没有副本」不是实现错，是构造没锁住）。两条主副本在 fetch 里等齐 ⇒ 竞速腿必然
        # 在 pick_race_target 时看到在飞任务。
        with calls_lock:
            calls[0] += 1
            if calls[0] >= len(nodes):
                all_fetching.set()
        assert all_fetching.wait(timeout=20.0), "3 条腿未能在飞窗口内齐到（用例前提失效）"
        return h.manifest(kw["stage"], kw["seed"]), {}

    _ed(monkeypatch, eval_row=slow_eval_row)
    box: dict = {}

    def _run() -> None:
        box["rows"], _elapsed = h.play(fetch)

    t = threading.Thread(target=_run, daemon=True, name="fanout-race-test")
    t.start()
    try:
        assert _wait_until(lambda: any("dup settle" in line for line in h.logs), timeout=20.0), (
            "副本没被认领集去重 —— seen 被下移了？（同 (stage,seed) 双计温床）"
        )
        assert rec_started.is_set(), "胜者必须有一局正在 record（用例前提失效）"
    finally:
        release_rec.set()
    t.join(timeout=20.0)
    assert not t.is_alive(), "派发轮未在放行 record 后返回"
    rows = box["rows"]
    played = [r for r in rows if r.get("event") == "eval"]
    assert len(played) == 2, f"每局只许一行（fanout 双计）: {played}"
    summ = [r for r in rows if r.get("event") == "eval_summary"]
    assert summ and summ[-1]["games"] == 2 and summ[-1]["dropped"] == 0, summ


# ── 收工自报：原因 + 队列剩余（plan/eval-baseline-undispatched §2 P0-1；评审 F1/F9/F10）──
# 断言面一律读 `eval_log.jsonl` 的 summary（**不**依赖日志行：eval 跑在后台线程，
# `log()` 只在 `prefix_scope` 内镜像课程日志 ⇒ 新增行不保证落盘）。日志只作辅助证据。


def test_close_reason_workers_gone_reports_left_pending(tmp_path, monkeypatch) -> None:
    """it0 那个形状（worker 线程归零、队列还剩一片）：summary 必须自报
    `close_reason=workers-gone` + 队列余量，且细分指出「没派」/「派了没落」各多少。

    `nodeFailStreak=1` + 确定性失败（`DistError(400)` —— **不是**瞬断：
    `TRANSIENT_HTTP_STATUS` 含 500/502/503/504）⇒ 第一个局失败回队后线程就退，
    剩余队列无人取。
    """
    h = _Harness(tmp_path, monkeypatch, games=4)
    h.cfg["policy"]["nodeFailStreak"] = 1

    def fetch(*_a, **_kw):
        raise common.distribution.DistError(400, "boom")

    rows = h.run(fetch)
    summ = [r for r in rows if r.get("event") == "eval_summary"]
    assert summ, "收工时必须落一条 summary"
    s = summ[-1]
    assert s["close_reason"] == "workers-gone", "21s/1500s 那种收工必须自报原因"
    # 4 局：1 局派过（失败回队、收工前没落盘）+ 3 局从未离开队列（F1 的分区在真轮里成立）。
    assert s["left_pending"] == 4
    assert s["never_dispatched"] == 3
    assert s["lost"] == 1
    assert s["dropped"] == 4 and s["carried"] == 0
    assert s["dropped"] == s["never_dispatched"] + s["lost"] + s["carried"]
    joined = "\n".join(h.logs)
    assert "worker 线程归零" in joined, joined
    assert "从未派出 3 局" in joined, joined
    assert "never-dispatched" in joined, joined


def test_close_reason_settled_when_all_land(tmp_path, monkeypatch) -> None:
    """全落盘 ⇒ `settled` 且队列余量/细分值全为 0（三条互斥的第一条）。"""
    h = _Harness(tmp_path, monkeypatch, games=4)

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        return h.manifest(kw["stage"], kw["seed"]), {}

    rows = h.run(fetch)
    s = [r for r in rows if r.get("event") == "eval_summary"][-1]
    assert s["close_reason"] == "settled"
    assert s["games"] == 4 and s["dropped"] == 0
    assert s["left_pending"] == 0 and s["never_dispatched"] == 0 and s["lost"] == 0
    assert "settled 满（4/4）" in "\n".join(h.logs)


def test_close_reason_window_when_deadline_hits(tmp_path, monkeypatch) -> None:
    """窗口到期收工 ⇒ `window`（**不是** workers-gone：窗口到点后消费线程本来就会退光，
    判定必须用「窗口还有没有余量」把两者分开 —— 否则这一档永远报不出来）。"""
    import time

    from worker.eval_arbiter import EvalRound

    h = _Harness(tmp_path, monkeypatch, games=2)
    h.args.eval_window_sec = 0.5
    armed = threading.Event()
    orig_arm = EvalRound.arm_window

    def spy_arm(self: EvalRound, now: float, *, paused: bool) -> None:
        orig_arm(self, now, paused=paused)
        armed.set()

    _set(monkeypatch, EvalRound, arm_window=spy_arm)

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        # 窗口从权重就绪起算；等它 arm 再睡，避免 arm 被调度推迟时这局在
        # 窗口开始前就跑完、把「窗口内跑不完」的夹具变成「跑得完」。
        assert armed.wait(timeout=10.0), "窗口没有 arm（用例内部死锁）"
        # sleep-ok: 夹具模拟「窗口内跑不完的一局」（0.6s > 窗口 0.5s）
        time.sleep(0.6)
        return h.manifest(kw["stage"], kw["seed"]), {}

    rows = h.run(fetch)
    s = [r for r in rows if r.get("event") == "eval_summary"][-1]
    assert s["close_reason"] == "window", "窗口到期不是 workers-gone"
    assert s["games"] == 1 and s["left_pending"] == 1, "第二局还在队列里"
    assert s["never_dispatched"] == 1
    assert s["lost"] == 0
    assert s["dropped"] == 1
    assert "窗口到期" in "\n".join(h.logs)


def test_settled_full_requires_landed_not_claimed(tmp_path, monkeypatch) -> None:
    """`settled 满` 只在**落盘满**时出现（认领满但有一局行未落 ⇒ 不进该分支）。

    现状（W1 之前）红：`_settle_complete` 由认领触发 ⇒ 落盘 1/2 也打「settled 满（2/2）」。
    """
    h = _Harness(tmp_path, monkeypatch, games=2)
    bad: list[dict] = []

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        m = h.manifest(kw["stage"], kw["seed"])
        if not bad:
            bad.append(m)
        return m, {}

    orig_eval_row = ed.eval_row

    def flaky_eval_row(manifest, **kw):
        if bad and manifest is bad[0]:
            raise KeyError("kills")
        return orig_eval_row(manifest, **kw)

    _ed(monkeypatch, eval_row=flaky_eval_row)
    rows = h.run(fetch)
    joined = "\n".join(h.logs)
    assert "settled 满（2/2）" not in joined, "认领满但落盘 1/2 时不得打「settled 满」：" + joined
    played = [r for r in rows if r.get("event") == "eval"]
    assert len(played) == 1


# ───────────────────── 本机腿（D1/D2/D3/D1b，plan/eval-gap-honesty）─────────────────────
# 为什么单开一族：上面全是**节点腿**（local_gate 未接线 ⇒ 本机不参与）。本机腿多了
# per-leg 重试、退避、共享熔断、改派，以及「scratch 不在 it<N>/」这条落点。


class _LocalHarness(_Harness):
    """本机直跑腿的脚手架：无节点（默认）或 1 个快节点，`run_local_eval_game` 可编排。"""

    def __init__(
        self,
        tmp_path: Path,
        monkeypatch,
        games: int,
        *,
        local_slots: int = 1,
        nodes: bool = False,
        window: float = 30.0,
        soft_streak: int | None = None,
    ) -> None:
        super().__init__(tmp_path, monkeypatch, games)
        self.args.eval_window_sec = window
        self.args.course = "t-local"
        policy: dict[str, Any] = {"nodeFailStreak": 3, "evalLocalSlots": local_slots}
        if soft_streak is not None:
            policy["nodeSoftFailStreak"] = soft_streak
        self.cfg = {
            "nodes": (
                [{"id": "a97", "url": "http://a97.local", "concurrency": 1}] if nodes else []
            ),
            "policy": policy,
        }

    def run_local(
        self,
        fake,
        fetch=None,
        *,
        gate_delay: float | None = None,
        gate: threading.Event | None = None,
    ) -> list[dict]:
        """ "gate_delay`/`gate`：控制本机份额何时放行（默认立即）。

        改派的确定性靠这里的窗口：gate 未放行时节点只消耗到队列剩 `reserved` 局就停手，
        本机拿到的那一局必然是本机先失败 — 否则调度快慢会决定「本机有没有撞过一局」。
        """
        common.distribution.weights_push_cache_reset()
        _ed(self.mp, run_local_eval_game=fake)
        _exec(self.mp, fetch_task=fetch or _never_fetch)
        own_gate = gate is None
        gate = gate or threading.Event()
        timer = None
        if own_gate:
            if gate_delay is None:
                gate.set()
            else:
                timer = threading.Timer(gate_delay, gate.set)
                timer.start()
        try:
            ed.dispatch_eval_round(
                EvalDispatchSpec(
                    "bun",
                    str(self.weights),
                    self.traj,
                    self.args,
                    self.cfg,
                    "rid.c",
                    5,
                    local_gate=gate,
                )
            )
        finally:
            if timer is not None:
                timer.cancel()
        return [
            json.loads(line)
            for line in (self.work / "eval_log.jsonl").read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]


def _never_fetch(*_a, **_kw):
    raise AssertionError("无节点时不该派到节点")


def _summary(rows: list[dict]) -> dict:
    return [r for r in rows if r.get("event") == "eval_summary"][-1]


def test_local_transient_retries_are_bounded(tmp_path, monkeypatch) -> None:
    """T3：瞬断回队到 `EVAL_TASK_ATTEMPTS_TRANSIENT` 就停 —— 队列必须收敛。"""
    from worker.local_eval_error import LocalEvalProcessError

    _ed(monkeypatch, attempts_transient_max=2)
    h = _LocalHarness(tmp_path, monkeypatch, games=1)
    calls: list[tuple[int, int]] = []

    def fake(spec, *_a, **_kw):
        calls.append((spec.stage, spec.seed))
        raise LocalEvalProcessError(1, "error: EBUSY: resource busy or locked, open 'w.json'")

    rows = h.run_local(fake)
    s = _summary(rows)
    assert len(calls) == 2, f"瞬断预算 = 2 ⇒ 两次尝试后 drop（实际 {len(calls)}）"
    assert s["dropped"] == 1 and s["games"] == 0
    meta = [
        json.loads(line)
        for line in (h.work / "dist-agent-meta.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    assert len(meta) == 1 and meta[0]["ok"] is False
    # T14：meta 带 errno / msg_head（旧的 reason 只剩栈尾，errno 被切掉）
    assert meta[0]["errno"] == "EBUSY"
    assert meta[0]["msg_head"].startswith("error: EBUSY")
    assert meta[0]["reason"].startswith("EBUSY:")


def test_local_soft_breaker_stops_all_local_threads(tmp_path, monkeypatch) -> None:
    """T4：连续瞬断到 `nodeSoftFailStreak` ⇒ 本轮停派（共享事件，不是线程局部）。"""
    from worker.local_eval_error import LocalEvalProcessError

    h = _LocalHarness(tmp_path, monkeypatch, games=3, local_slots=2, soft_streak=2)
    calls: list[tuple[int, int]] = []

    def fake(spec, *_a, **_kw):
        calls.append((spec.stage, spec.seed))
        raise LocalEvalProcessError(1, "error: EMFILE: too many open files")

    rows = h.run_local(fake)
    joined = "\n".join(h.logs)
    assert "本轮停派" in joined, joined
    assert len(calls) == 2, f"熔断后两条本机线程都不得再取任务（实际 {len(calls)} 次）"
    assert _summary(rows)["dropped"] == 3


def test_local_failure_is_redispatched_to_a_live_node(tmp_path, monkeypatch) -> None:
    """T5/T6：非瞬断失败 ⇒ 换机器重跑（节点线程还活着）；改派只发生一次/局。"""
    import time

    from worker.local_eval_error import LocalEvalProcessError

    h = _LocalHarness(tmp_path, monkeypatch, games=4, nodes=True, window=20.0)
    local_calls: list[tuple[int, int]] = []

    def fake(spec, *_a, **_kw):
        # sleep-ok: 夹具模拟的工作量：真机一局 ~1s；不等一下本机会在节点线程起来前烧完整队
        time.sleep(0.2)
        local_calls.append((spec.stage, spec.seed))
        raise LocalEvalProcessError(1, "error: ENOENT: no such file or directory, open 'w.json'")

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        # sleep-ok: 夹具模拟的工作量：慢节点（比本机慢 ⇒ 改派先发生）
        time.sleep(0.3)
        return h.manifest(kw["stage"], kw["seed"]), {}

    rows = h.run_local(fake, fetch)
    s = _summary(rows)
    joined = "\n".join(h.logs)
    assert s["dropped"] == 0, f"改派后不得丢局：{joined}"
    assert s["games"] == 4
    assert "改派给在线节点" in joined, joined
    rd = [ln for ln in h.logs if "改派给在线节点" in ln]
    pairs = [re.search(r"s(\d+)/seed(\d+)", ln).groups() for ln in rd]  # ty: ignore[missing-union-attribute]
    assert len(pairs) == len(set(pairs)), f"同一局不得被改派两次：{rd}"
    meta_path = h.work / "dist-agent-meta.jsonl"
    assert not meta_path.exists() or meta_path.read_text(encoding="utf-8").count('"ok": false') == 0


def test_redispatched_game_is_never_dispatched_twice(tmp_path, monkeypatch) -> None:
    """T6：改派过一次的局不得再被改派（防「改派-失败-改派」成环）。

    场景：节点先接走改派局、失败后自己退光（`nodeFailStreak=1`）；本机在节点死后重新拿到它
    —— 没有 `redispatched` 守卫时，本机每次失败都会再 appendleft 一次，直到窗口到期；
    有守卫时每局只改派一次，随后走本机重试/丢弃。
    """
    import time

    from worker.local_eval_error import LocalEvalProcessError

    h = _LocalHarness(tmp_path, monkeypatch, games=4, nodes=True, window=10.0)

    def fake(spec, *_a, **_kw):
        # sleep-ok: 夹具模拟的工作量：真机一局 ~1s（本机比节点快，才会先撞上失败）
        time.sleep(0.2)
        raise LocalEvalProcessError(1, "error: ENOENT: no such file or directory")

    gate = threading.Event()
    seen = {"n": 0}

    def fetch(*_a, **_kw):
        # sleep-ok: 夹具模拟的工作量：慢节点处理一局（它得活到本机失败那一刻）
        time.sleep(0.5)
        seen["n"] += 1
        if seen["n"] >= 2:
            # 队列已消耗到只剩尾段 ⇒ 放行本机；此刻节点正在睡，抢不走本机那一局
            gate.set()
        raise common.distribution.DistError(400, "boom")

    rows = h.run_local(fake, fetch, gate=gate)
    rd = [ln for ln in h.logs if "改派给在线节点" in ln]
    pairs = [re.search(r"s(\d+)/seed(\d+)", ln).groups() for ln in rd]  # ty: ignore[missing-union-attribute]
    # 每局**至多**改派一次（哪几局先被本机撞上取决于调度；没有任何一局能出现两次）
    assert len(pairs) == len(set(pairs)), f"同一局不得被改派两次：{rd}"
    assert 0 < len(pairs) <= 4
    assert _summary(rows)["dropped"] == 4


def test_machine_fault_close_reason_end_to_end(tmp_path, monkeypatch) -> None:
    """T7/T8：亏损集中在本机 ⇒ `machine-fault`；三键恒等式不变。"""
    from worker.local_eval_error import LocalEvalProcessError

    h = _LocalHarness(tmp_path, monkeypatch, games=8, window=20.0)

    def fake(spec, *_a, **_kw):
        raise LocalEvalProcessError(
            1,
            "error: ENOENT: no such file or directory, open 'it5/_eval_frozen_weights.json'",
        )

    rows = h.run_local(fake)
    s = _summary(rows)
    assert s["close_reason"] == "machine-fault", s
    assert s["lost"] == 8 and s["games"] == 0
    assert s["dropped"] == s["never_dispatched"] + s["lost"] + s["carried"]
    joined = "\n".join(h.logs)
    assert "机器级故障收工" in joined and "errno=ENOENT" in joined, joined


def test_small_loss_does_not_claim_machine_fault(tmp_path, monkeypatch) -> None:
    """T7 反探针：亏损量不足（4 < 8）⇒ 仍是 `workers-gone`（不能见集中就报机器故障）。"""
    from worker.local_eval_error import LocalEvalProcessError

    h = _LocalHarness(tmp_path, monkeypatch, games=4, window=20.0)

    def fake(spec, *_a, **_kw):
        raise LocalEvalProcessError(1, "error: ENOENT: no such file or directory")

    rows = h.run_local(fake)
    assert _summary(rows)["close_reason"] == "workers-gone"


def test_eval_scratch_lives_outside_the_iter_dir(tmp_path, monkeypatch) -> None:
    """T9：冻结快照与本机落点都在 `_eval-it<N>/`，`it<N>/` 里一份都不留。"""
    h = _LocalHarness(tmp_path, monkeypatch, games=1)
    seen: list[Path] = []

    def fake(spec, *_a, **_kw):
        seen.append(Path(spec.weights_snapshot))
        raise RuntimeError("scratch probe")  # 普通异常（BaseException 会穿出 worker 线程）

    h.run_local(fake)
    assert (h.work / "it1").exists()
    assert not (h.work / "it1" / "local-eval").exists(), "本机落点不得再住 it<N>/"
    assert (h.work / "_eval-it1").is_dir()
    assert seen and seen[0] == h.work / "_eval-it1" / "_eval_frozen_weights.json", seen


def test_sibling_eval_rows_land_without_dispatch(tmp_path, monkeypatch) -> None:
    """同族课程的现成读数**不进任务表**：命中局只移植一行账，节点不该为它被调一次。

    这是 eval 侧的「复用只替代计算、不替代账」：行照常落本课 `eval_log.jsonl`（带
    `reusedFrom` 出处，`node=reuse` 不进采样机健康账），未命中局照旧派发。
    """
    from biz.course_resolve import load_course
    from worker import sibling_reuse as sr
    from worker.eval_local import a_eval_seed_list

    h = _Harness(tmp_path, monkeypatch, games=2)
    curricula = Path(__file__).resolve().parents[2] / "curricula"
    h.args.course_obj = load_course(curricula / "y30-pickup.jsonc")
    sib = load_course(curricula / "y30-speed.jsonc")
    monkeypatch.setenv("NN_REUSE_SIBLINGS", "1")
    seeds = a_eval_seed_list(5, 2)
    assert len(set(seeds)) == 2, seeds
    sib_root = tmp_path / "sib"
    sib_root.mkdir()
    (sib_root / "eval_log.jsonl").write_text(
        json.dumps(
            {
                "event": "eval",
                "iter": 3,
                "wver": h.wver[:16],
                "time": "2026-10-22 10:00:00",
                "stage": 2000,
                "seed": seeds[0],
                "node": "a97",
                "outcome": "stage_clear",
                "win": 1,
                "cleared": 1,
                "score": 2.0,
                "dims": {"kills": 4},
                # 2026-11-23：复用面加了版本门（行必须带全本版指标列才可移植）；
                # 真 eval 行就是这个形状（`test_eval_metric_columns` 的覆盖守卫保证）。
                **{k: 0 for k in METRICS},
            }
        )
        + "\n",
        encoding="utf-8",
    )
    _set(
        monkeypatch,
        sr,
        resolve_dir=lambda raw: sib_root if str(raw) == str(sib.traj) else None,
    )
    calls = {"n": 0}

    def fetch(*_a, **_kw):
        calls["n"] += 1
        return h.manifest(2000, seeds[1]), {}

    rows = h.run(fetch)
    games = [r for r in rows if r.get("event") == "eval"]
    borrowed = [r for r in games if r["seed"] == seeds[0]]
    assert borrowed, "借来的局必须落本课账本（否则等于丢局）"
    assert borrowed[0]["node"] == sr.REUSE_NODE, borrowed[0]
    assert borrowed[0]["reusedFrom"] == "y30-speed", borrowed[0]
    assert borrowed[0]["dims"] == {"kills": 4}, "读数逐字段来自源行，不重算"
    assert calls["n"] == 1, f"命中局被派给节点重算了（取活 {calls['n']} 次）"
    assert any(r["seed"] == seeds[1] and r["node"] != sr.REUSE_NODE for r in games)


def test_eval_rows_and_summary_go_through_the_single_writer(tmp_path, monkeypatch) -> None:
    """A 层逐局行与 summary 必须走 `common.fs` 的每路径单写者（2026-11-02 it60 缺局）。

    旧实现每轮自己 `open(..., "a")`：两轮重叠时 Windows 上会互相覆盖行首。本用例把
    `ed.append_jsonl` 换成探针——绕过它直接 open 的代码路径收不到行即红。单写者本身
    「同路径至多一个句柄」的契约在 `tests/common/test_jsonl_writer.py` 钉住。
    """
    h = _Harness(tmp_path, monkeypatch, games=3)
    seen: list[dict] = []
    real_append = ed.append_jsonl

    def spy(path, row):
        seen.append(row)
        real_append(path, row)

    _ed(monkeypatch, append_jsonl=spy)
    h.run(lambda spec, *a, **kw: (h.manifest(spec.stage, spec.seed), {}))

    played = [r for r in seen if r.get("event") == "eval"]
    assert len(played) == 3, f"逐局行绕过了单写者：{seen}"
    summaries = [r for r in seen if r.get("event") == "eval_summary"]
    assert len(summaries) == 1, "summary 必须与逐局行走同一个写者"


# ---------------------------------------------------------------------------
# 2026-11-03（用户口径「rollout 绝对优先」）：
#   ① 权重下发是流水线：先就绪的节点先开采，不再等最后一个 POST（it25 kaggle
#      一次 WinError 10054 挂 187s，其余节点的评估线程陪着干等）；
#   ② 2026-11-04 起优先级落在**任务级**：rollout 活跃只冻结 eval **新**投递，
#      在飞 eval 局不动也不断连；窗口钟随冻结停走，解冻后同一轮继续派完。
# ---------------------------------------------------------------------------


def test_weights_post_pipelines_node_start(tmp_path, monkeypatch) -> None:
    """`on_alive` 一到就开采：慢节点的 POST 还没收工，快节点已经在跑局。"""
    nodes = [
        {"id": "fast", "url": "http://fast.local", "concurrency": 1},
        {"id": "slow", "url": "http://slow.local", "concurrency": 1},
    ]
    h = _LaneHarness(tmp_path, monkeypatch, games=4, nodes=nodes, local_slots=0)
    fast_started = threading.Event()
    slow_started = threading.Event()
    saw: dict[str, bool] = {"on_alive_passed": False, "pipelined": False}
    fetched = {"fast": 0, "slow": 0}

    def fetch(spec, *_a, **kw):
        url = spec.url
        kw = dict(spec.__dict__)
        nid = "fast" if url == "http://fast.local" else "slow"
        fetched[nid] += 1
        if nid == "fast":
            fast_started.set()
            # 快节点那一局先不结：等慢节点也真的开跑（否则它能在 POST 收工前把 4 局
            # 全烧完，用例退化成单节点，判据仍在但覆盖面变小）。
            _wait_until(slow_started.is_set, timeout=20.0)
        else:
            slow_started.set()
        return h.manifest(kw["stage"], kw["seed"]), {}

    def post(nodes_, *a: Any, **k: Any) -> list:
        hooks = k.get("hooks")
        on_alive = hooks.on_alive if hooks is not None else None
        saw["on_alive_passed"] = on_alive is not None
        if on_alive is not None:
            on_alive(nodes_[0])  # 快节点的权重先就绪
        # 此刻慢节点的 POST 仍在飞：快节点必须已经取到活（流水线判据）。
        saw["pipelined"] = _wait_until(fast_started.is_set, timeout=5.0)
        return [
            {
                "id": n["id"],
                "url": n["url"],
                "key": n.get("key", ""),
                "c": n.get("c", 1),
                "baseC": n.get("baseC", 1),
            }
            for n in nodes_
        ]

    _ed(h.mp, post_weights_parallel=post)
    rows, _ = h.play(fetch)
    assert saw["on_alive_passed"], "派发器没把 on_alive 传给权重下发（流水线断在参数上）"
    assert saw["pipelined"], "快节点在 POST 收工前没有开跑（旧形态：等最后一个节点就绪）"
    played = [r for r in rows if r.get("event") == "eval"]
    assert len(played) == 4, f"流水线不得丢局: {[r.get('seed') for r in played]}"
    # 不按逐局行的 node 判：快节点那局可能被慢节点的 tail-race 副本先落账（race lane
    # 记在慢节点名下，原件回包按已落盘去重），节点覆盖面只有 fetch 次数是确定的。
    assert fetched["fast"] >= 1 and fetched["slow"] >= 1, fetched


def _ledger_rows(h) -> list[dict]:
    ledger = h.work / "eval_log.jsonl"
    if not ledger.exists():
        return []
    return [
        json.loads(line) for line in ledger.read_text(encoding="utf-8").splitlines() if line.strip()
    ]


def test_rollout_freeze_stops_new_grants_and_keeps_inflight(tmp_path, monkeypatch) -> None:
    """rollout 活跃期：只冻结 eval 新投递，在飞局自然落账，窗口钟停走。

    用户口径（2026-11-04）：「在飞 eval 局不动，只是停止分派新的 eval 局，直至所有
    rollout 完成」。旧实现（`Preempt`）是整轮立刻收手 + 断连掐在飞局；本用例的首局
    正是在冻结中回包的——它必须落账。窗口 1.0s 而冻结跨过 1.3s：钟若不停走，本轮
    在冻结期内就被判「窗口到期」，解冻后不会再有局 ⇒ 只有冻结感知正确才会 settled。
    """
    from worker.eval_gate import eval_gate

    nodes = [{"id": "a97", "url": "http://a97.local", "concurrency": 1}]
    h = _LaneHarness(tmp_path, monkeypatch, games=3, nodes=nodes, local_slots=0, window_sec=1.0)
    started = threading.Event()
    release = threading.Event()
    calls = {"n": 0}

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        calls["n"] += 1
        if calls["n"] == 1:
            started.set()
            assert release.wait(timeout=30.0), "首局未被放行（用例内部死锁）"
        return h.manifest(kw["stage"], kw["seed"]), {}

    out: dict[str, Any] = {}

    def _play() -> None:
        out["rows"], out["elapsed"] = h.play(fetch)

    worker = threading.Thread(target=_play, daemon=True, name="freeze-eval-test")
    worker.start()
    gate = eval_gate()
    frozen = False
    try:
        assert started.wait(timeout=20.0), "节点没能在 20s 内取到第一局（用例前提失效）"
        gate.begin_rollout()
        frozen = True
        # 冻结时长跨过整个窗口：钟若不停走，本轮此刻已被判到期。
        assert _wait_until(
            lambda: h.time.monotonic() - h.play_t0 >= h.window_sec + 0.3, timeout=20.0
        ), "冻结没有持续到窗口之外（用例前提失效）"
        release.set()
        # 在飞局在冻结**期间**回包：必须落账（旧 Preempt 会把它掐成 lost）。
        assert _wait_until(lambda: len(_ledger_rows(h)) >= 1, timeout=10.0), (
            "冻结期回包的在飞局没有落账（在飞局被撤了？）"
        )
        h.time.sleep(0.3)  # sleep-ok: 轮询步长（有界观察窗，等的是「冻结期没再派新局」这个谓词）
        assert calls["n"] == 1, f"冻结期仍在派新局（实测 {calls['n']} 次）"
        assert not out, "冻结期本轮就收工了（窗口钟没有停走）"
        gate.end_rollout()
        frozen = False
        worker.join(timeout=30.0)
        assert not worker.is_alive(), "解冻后本轮没有收口"
    finally:
        release.set()
        if frozen:
            gate.end_rollout()
    rows = out["rows"]
    s = _summary(rows)
    assert s["close_reason"] == "settled", s
    assert s["games"] == 3, s
    assert calls["n"] == 3, f"解冻后应派完全部 3 局（实测 {calls['n']} 次）"


def test_course_rollout_does_not_freeze_sibling_course_eval(tmp_path, monkeypatch) -> None:
    """A 课 rollout 只冻结 A 课：B 课同进程的轮照常派完，A 课解冻后补齐（§113）。

    现场（2026-11-04 13:27–15:41 z7-maze-v2 / z7-maze-kill）：两课各 91 轮采集交替
    占满墙钟，进程级冻结覆盖 75%——任一课采集都把另一门课的 eval 一起停掉。按课程
    冻结后，B 课的线程在 A 课采集期间照常从仲裁器领局。
    """
    from worker.cmd import course_fp_for_args
    from worker.eval_arbiter import EvalArbiter, EvalRound
    from worker.eval_gate import eval_gate

    nodes = [{"id": "a97", "url": "http://a97.local", "concurrency": 1}]
    ha = _LaneHarness(tmp_path / "a", monkeypatch, games=2, nodes=nodes, local_slots=0)
    hb = _LaneHarness(tmp_path / "b", monkeypatch, games=2, nodes=nodes, local_slots=0)
    ha.args.course_obj = types.SimpleNamespace(name="A", stage_json=lambda _s: None)
    ha.args.course_frozen_bytes = b'{"name":"A"}'
    hb.args.course_obj = types.SimpleNamespace(name="B", stage_json=lambda _s: None)
    hb.args.course_frozen_bytes = b'{"name":"B"}'
    fp_a, fp_b = course_fp_for_args(ha.args), course_fp_for_args(hb.args)
    assert fp_a and fp_b and fp_a != fp_b

    calls = {"a": 0, "b": 0}

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        which = "a" if str(kw["iter_id"]).startswith("rid.a") else "b"
        calls[which] += 1
        h = ha if which == "a" else hb
        return h.manifest(kw["stage"], kw["seed"]), {}

    registered = threading.Event()
    armed = threading.Event()
    orig_register = EvalArbiter.register
    orig_arm = EvalRound.arm_window

    def spy_register(self: EvalArbiter, rnd: Any) -> None:
        orig_register(self, rnd)
        if rnd.course_fp == fp_a:
            registered.set()

    def spy_arm(self: EvalRound, now: float, *, paused: bool) -> None:
        orig_arm(self, now, paused=paused)
        if self.course_fp == fp_a:
            armed.set()  # 权重 POST 收工、窗口已 arm ⇒ 池线程此刻真有活可领

    _set(monkeypatch, EvalArbiter, register=spy_register)
    _set(monkeypatch, EvalRound, arm_window=spy_arm)

    gate = eval_gate()
    out: dict[str, tuple] = {}
    frozen = False
    try:
        gate.begin_rollout(fp_a)
        frozen = True
        a_thread = threading.Thread(
            target=lambda: out.setdefault("a", ha.play(fetch, run_id="rid.a", it=7)),
            daemon=True,
            name="course-a-eval",
        )
        a_thread.start()
        assert registered.wait(timeout=20.0), "A 课的轮没有登记"
        # B2：A 冻结期间连权重都不 POST（窗口不会 arm），但仍登记在仲裁器里；
        # B 课不因 A 的冻结而停。
        assert not armed.wait(0.2), "A 课冻结期间不应 POST/arm 权重"
        assert calls["a"] == 0, "A 课冻结期间仍在派新局"

        rows_b, _ = hb.play(fetch, run_id="rid.b", it=8)
        played_b = [r for r in rows_b if r.get("event") == "eval"]
        assert len(played_b) == 2, f"兄弟课的 eval 被 A 的 rollout 冻住了: {rows_b}\n" + "\n".join(
            hb.logs
        )
        assert calls["b"] == 2, calls

        gate.end_rollout(fp_a)
        frozen = False
        assert armed.wait(timeout=20.0), "解冻后 A 课的权重才应就绪"
        a_thread.join(timeout=30.0)
        assert not a_thread.is_alive(), "解冻后 A 课没有收口"
    finally:
        if frozen:
            gate.end_rollout(fp_a)

    assert calls["a"] == 2, calls
    rows_a = out["a"][0]
    assert len([r for r in rows_a if r.get("event") == "eval"]) == 2, rows_a


def test_two_eval_rounds_share_dispatch_round_robin(tmp_path, monkeypatch) -> None:
    """两轮 eval 并行：后启动的 B 不等 A 收尾，唯一任务按轮轮转均分。

    用户口径（2026-11-04 需求 1）：A 进行中又起 B ⇒ 两轮**平等**分派，而不是 B 排到
    A 收工之后；A 的尾部算力也不再拿去跑自己的竞速副本。旧实现是轮级闸 + 每轮各自
    一组线程，B 只能看着 A 收尾。
    """
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    nodes = [{"id": "a97", "url": "http://a97.local", "concurrency": 1}]
    ha = _LaneHarness(tmp_path / "a", monkeypatch, games=2, nodes=nodes, local_slots=0)
    hb = _LaneHarness(tmp_path / "b", monkeypatch, games=2, nodes=nodes, local_slots=0)
    order: list[str] = []
    release = threading.Event()
    # B 的「已进场」判据 = 在仲裁器登记（不是第一批 fetch：单槽节点被 A 占着，
    # B 的 gr 只能在 A 回包后才发得出来）。
    from worker.eval_arbiter import EvalArbiter

    registered: list[int] = []
    orig_register = EvalArbiter.register

    def spy_register(self: EvalArbiter, rnd: Any) -> None:
        orig_register(self, rnd)
        registered.append(int(rnd.it))

    _set(monkeypatch, EvalArbiter, register=spy_register)

    a_first = threading.Event()
    b_first = threading.Event()

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        who = "A" if str(kw["iter_id"]).startswith("rid.a") else "B"
        if who == "A":
            if not a_first.is_set():
                a_first.set()
                assert release.wait(timeout=30.0), "首局未被放行（用例内部死锁）"
            elif not b_first.is_set():
                # 2026-11-27 满载 flake：B 登记后它的首局还没排进 fetch，A 的第二局
                # 已经发出 ⇒ A,A,B,B。这里等的是「B 真的发了一局」，不是「B 登记了」，
                # 否则判据仍取决于 worker 线程谁先被唤醒（单跑绿、全量偶红）。
                assert b_first.wait(timeout=30.0), "B 的首局没发出来（用例内部死锁）"
        order.append(who)
        if who == "B":
            b_first.set()
        return hb.manifest(kw["stage"], kw["seed"]), {}

    out: dict[str, tuple] = {}

    def _run(key: str, h, rid: str, it: int) -> None:
        out[key] = h.play(fetch, run_id=rid, it=it)

    ta = threading.Thread(target=_run, args=("a", ha, "rid.a", 7), daemon=True)
    try:
        # 先单独起 A：它登记后首局被扣住（唯一线程），队列不会再被 A 吃掉。
        ta.start()
        assert _wait_until(lambda: a_first.is_set(), timeout=20.0), f"A 没有开派: {order}"
        # A 卡在首局，再起 B：B 登记后两条队列都在，放行首局 ⇒ 发牌按轮轮转。
        tb = threading.Thread(target=_run, args=("b", hb, "rid.b", 8), daemon=True)
        tb.start()
        assert _wait_until(lambda: 8 in registered, timeout=20.0), f"B 没有入场: {registered}"
        release.set()
        ta.join(timeout=30.0)
        tb.join(timeout=30.0)
        # 判据 = **两轮都交回了结果**（`out` 的键只在 `play()` 返回后才出现），不是线程
        # 存活标志：2026-11-30 全量门禁在满载机器上把「慢」读成了「没收口」——`it7` 那轮
        # 还在跑、`it8` 已 DONE，于是 `is_alive()` 直接红而看不出是谁慢。改判状态之后
        # 失败信息自带「哪一轮没回来」（本文件其余用例早已按事件驱动改过，见
        # `test_gate_pings_nodes_in_parallel` 的 2026-09-24 同款修法）。
        assert set(out) == {"a", "b"}, f"两轮没有都收口：{sorted(out)}（order={order}）"
    finally:
        release.set()
    # 唯一任务按轮轮转：A,B,A,B —— B 的第一局严格早于 A 的最后一局 = B 没等 A 收工。
    assert order[:4] == ["A", "B", "A", "B"], order
    sa = _summary(out["a"][0])
    sb = _summary(out["b"][0])
    assert sa["close_reason"] == "settled" and sa["games"] == 2, sa
    assert sb["close_reason"] == "settled" and sb["games"] == 2, sb
    # 4 局 = 4 次执行：唯一局没派完之前不开竞速副本（开了会有第 5 次 fetch）。
    assert len(order) == 4, order


def test_idle_worker_replicates_the_last_inflight_game(tmp_path, monkeypatch) -> None:
    """需求 2：唯一局都派出后仍空闲的 worker ⇒ 同一局复制到别的节点抢单。

    2 个单线程节点只评 1 局：拿到唯一局的节点被扣住，另一条空闲线程**没有唯一局
    可领**，只能进副本道（`tail-race ... race lane`）。谁先抢到唯一局是调度决定的，
    所以只钉结构事实：同一 `(stage, seed)` 被两个节点各跑一次、只落一局账。
    """
    nodes = [
        {"id": "n1", "url": "http://n1.local", "concurrency": 1},
        {"id": "n2", "url": "http://n2.local", "concurrency": 1},
    ]
    h = _LaneHarness(tmp_path, monkeypatch, games=1, nodes=nodes, local_slots=0)
    calls: list[str] = []
    release = threading.Event()

    def fetch(spec, *_a, **kw):
        kw = dict(spec.__dict__)
        calls.append(str(spec.url))
        if len(calls) <= 2:
            assert release.wait(timeout=30.0), "副本未能在 30s 内发出（用例前提失效）"
        return h.manifest(kw["stage"], kw["seed"]), {}

    out: dict[str, tuple] = {}

    def _play() -> None:
        out["r"] = h.play(fetch)

    worker = threading.Thread(target=_play, daemon=True, name="replica-lane-test")
    worker.start()
    try:
        assert _wait_until(lambda: len(calls) >= 2, timeout=20.0), (
            f"空闲节点没有进入副本道（实测 {len(calls)} 口）"
        )
        assert len(set(calls[:2])) == 2, f"两局落在同一个节点：{calls}"
    finally:
        release.set()
        worker.join(timeout=30.0)
    assert not worker.is_alive(), "副本回包后本轮没有收口"
    rows = out["r"][0]
    s = _summary(rows)
    assert s["close_reason"] == "settled" and s["games"] == 1, s
    assert len([r for r in rows if r.get("event") == "eval"]) == 1, "副本重复落账"
    # 1 局却执行了 2 次 ⇒ 第二次只能来自副本道（仲裁器的竞速分支）。
    assert len(calls) == 2, calls


def test_replica_lane_flattens_inflight_tasks_across_rounds() -> None:
    """需求 2 的「不用区分在飞局是哪个 it」：副本候选跨轮平铺，按 `(stage, seed)` 排序。

    纯逻辑用例（两轮用鸭子类型桩）：候选来自**不同轮**、登记序与任务序相反——发牌
    必须听任务序（`stage` 小的先），而不是听轮序；`_rep` 游标让第二次发牌轮到另一张
    候选 ⇒ 空闲槽在跨轮候选之间轮转，不会总喂同一轮。
    """
    from worker.eval_arbiter import EvalArbiter

    class _Rnd:
        def __init__(self, seq: int, tasks: list[tuple[int, int]]) -> None:
            self.seq = seq
            self.tasks = tasks
            self.claims: list[tuple[int, int]] = []

        def replica_candidates(self, _nid: str, _now: float) -> list[tuple[int, int]]:
            return list(self.tasks)

        def claim_replica(self, _nid: str, task: tuple[int, int], _now: float) -> object:
            self.claims.append(task)
            return object()

    early_round = _Rnd(1, [(2001, 5)])  # 先登记，但 stage 更大
    late_round = _Rnd(2, [(2000, 7)])  # 后登记，stage 更小 ⇒ 先发它的副本
    # 鸭子类型桩：`_replica_grant` 只碰 seq / replica_candidates / claim_replica 三面。
    rounds: list[Any] = [early_round, late_round]
    arb = EvalArbiter()
    first = arb._replica_grant(rounds, "n3", 100.0)
    assert first is not None
    assert late_round.claims == [(2000, 7)], late_round.claims
    assert early_round.claims == [], "副本按轮序而不是任务序发牌（跨轮没平铺）"
    second = arb._replica_grant(rounds, "n3", 100.0)
    assert second is not None
    assert early_round.claims == [(2001, 5)], "游标不转：另一轮的候选永远轮不到"


def test_unregister_does_not_rewind_round_robin_cursor() -> None:
    """一轮收工不得重置发牌游标：随后登记的新轮必须接在当前轮之后。

    旧实现 `unregister` 把 `_rr` 按**当时**轮数取模；A 发出首牌后第三轮收工
    （列表缩到 1）把游标压回 0，B 再登记时又从 A 起扫 ⇒ A 连拿两局。pygate
    2026-11-04 的 A,A,B,B 就是这条路径。
    """
    from worker.eval_arbiter import EvalArbiter

    class _Rnd:
        course_fp = ""

        def __init__(self, name: str) -> None:
            self.name = name
            self.claims = 0

        def register_clock(self, _now: float) -> None:
            pass

        def pause_clock(self, _now: float) -> None:
            pass

        def claim_unique(self, _nid: str, _now: float) -> _Rnd:
            self.claims += 1
            return self

    arb = EvalArbiter()
    a, stale, b = _Rnd("A"), _Rnd("stale"), _Rnd("B")
    arb.register(a)  # ty: ignore[invalid-argument-type]
    arb.register(stale)  # ty: ignore[invalid-argument-type]
    granted = arb._unique_grant(arb._rounds, "n1", 1.0)
    assert granted is a
    arb.unregister(stale)  # ty: ignore[invalid-argument-type]
    arb.register(b)  # ty: ignore[invalid-argument-type]
    granted = arb._unique_grant(arb._rounds, "n1", 2.0)
    assert granted is b, "游标被 unregister 归一化，A 又拿了一局"
    assert a.claims == 1 and b.claims == 1


def test_post_weights_is_deferred_until_thaw(tmp_path, monkeypatch) -> None:
    """B2：冻结期不得 POST 权重；解冻后补发并正常收工。

    旧顺序 register → ping → POST → arm_window：冻结只暂停窗口钟，权重仍会推给
    节点，白白占 rollout 的带宽/桶。新行为把 POST 门放在读权重之前。
    """
    from worker.eval_arbiter import eval_arbiter

    h = _Harness(tmp_path, monkeypatch, games=1)
    post_called = threading.Event()

    def post(nodes, *_a, **_k):
        post_called.set()
        return [{"id": n["id"], "url": n["url"], "key": "", "c": 1, "baseC": 1} for n in nodes]

    _ed(monkeypatch, post_weights_parallel=post)

    def fetch(*_a, **kw):
        kw = dict(_a[0].__dict__) if _a else kw
        return h.manifest(kw["stage"], kw["seed"]), {}

    _exec(monkeypatch, fetch_task=fetch)
    common.distribution.weights_push_cache_reset()
    arb = eval_arbiter()
    arb.freeze(None)
    t = threading.Thread(
        target=ed.dispatch_eval_round,
        args=(EvalDispatchSpec("bun", str(h.weights), h.traj, h.args, h.cfg, "rid.c", 5),),
        daemon=True,
    )
    t.start()
    try:
        assert not post_called.wait(0.2), "冻结期不得 POST 权重"
    finally:
        arb.thaw(None)
    t.join(timeout=10)
    assert not t.is_alive(), "解冻后 eval 轮应收工"
    assert post_called.is_set(), "解冻后必须补 POST 权重"
