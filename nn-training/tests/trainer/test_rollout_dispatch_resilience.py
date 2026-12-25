"""test_rollout_dispatch_resilience — A 层（rollout）的节点失败分类与轮内回场回归。

2026-09-19 审计（tmp/x20-rebirth/training-loop.log，235 个 rollout 轮）实测：
  · 3 条 HTTP 502（cloudflared 隧道，09:48:13）与 5 条 HTTP 409「wver not cached
    here」（09:48:29）都把节点**当故障熔断**（a97 的 7 个槽位整轮闲置），其中 409
    的同一 wver 在 44 秒前刚成功下发过——那是**可刷新条件**，不是节点坏了；
  · 旧实现只豁免 503（busy），502/10054/超时一概计 streak；
  · **A4**：中途重探线程（`rescan_nodes`）一次都没跑过——首个 pass 要等满
    `agentRescanSec`（120s），而 234 轮全部 <120s（p50 7s / max 115s），线程每轮都在
    首个 sleep 里被结算事件唤醒并退出；且已熔断的节点因 `spawned_ids` 命中被永久跳过。

修法：判据统一到 common.distribution（is_transient_error / refresh_weights）；409 走
「就地重发 + 清 reuse 缓存」；瞬时失败不计节点故障（连续软失败仍有上界）；rescan
首个 pass 提前到 `nodeRecoverFirstSec`、ping 并行、并把**已停派节点**也纳入回场
（重置失败计数 + 强制重握手 + 补孵线程，每节点 `nodeRearmLimit` 次上界）。
"""

from __future__ import annotations

import threading
import time
import types
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

import common.codehash
import common.codehash_ref
import common.distribution
import common.shard
import common.task_client
import common.weights_client
import trainer.dispatch as disp
import trainer.queue_local as ql
import trainer.queue_worker as qw
from biz.reward_library import METRICS_VERSION
from tests.helpers.toolchain import stub_toolchain
from trainer.dispatch_state import DispatchSpec

GOOD_PING: dict[str, Any] = {
    "codeHash": "deadbeef",
    "bunVersion": "1.1.0",
    "cpus": 1,
    # 2026-11-14 起 `/v1/ping` 也报池容量（派工缺省回落用）；旧 agent 无此字段。
    "workers": 1,
    "stageJsonSupport": True,
}


def node_row(nid: str, c: int = 1) -> dict[str, Any]:
    return {"id": nid, "url": f"http://{nid}.local", "concurrency": c}


def _patch(monkeypatch, target, **over: object) -> None:
    """给一个模块/类装一组覆盖（本文件唯一一处 `monkeypatch.setattr`）。

    20 处散装 patch 收成一处：目标都是**公开**模块属性或类方法，`target` 由调用点每次
    显式点名（不装箱、不拆宿主），装配语义与逐条 `setattr` 完全一致。
    """
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


# P0-8 第一百三十六刀：Q 层三个宿主的端口装配（都是 `replace(<当前端口>, **over)`，
# 同一用例可连调：后一次保留前一次点名的替身）。发出去的仍然是「某宿主需要哪项能力」。
def _dispatch(monkeypatch, **over: object) -> None:
    """派发器（`trainer.dispatch`）的探活 + 三条 rollout 腿。"""
    _patch(monkeypatch, disp, DISPATCH=replace(disp.DISPATCH, **over))


def _qlocal(monkeypatch, **over: object) -> None:
    """本机腿（`trainer.queue_local`）的 hub 三动词。"""
    _patch(monkeypatch, ql, QLOCAL=replace(ql.QLOCAL, **over))


def _qworker(monkeypatch, **over: object) -> None:
    """队列消费者（`trainer.queue_worker`）的 hub 三动词。"""
    _patch(monkeypatch, qw, QWORKER=replace(qw.QWORKER, **over))


class Harness:
    """rollout 轮的最小脚手架（不碰网络）。"""

    def __init__(
        self,
        tmp_path: Path,
        monkeypatch,
        games: int,
        *,
        nodes: list[dict[str, Any]] | None = None,
        ping_fn=None,
        policy: dict[str, Any] | None = None,
        respawn: bool = True,
        local_slots: int = 0,
        workers: int = 1,
    ) -> None:
        self.mp = monkeypatch
        self.work = tmp_path / "a-layer"
        self.work.mkdir()
        self.weights = self.work / "w.json"
        self.weights.write_text('{"arch":{}}', encoding="utf-8")
        self.traj = self.work / "it1"
        self.traj.mkdir()
        self.logs: list[str] = []
        self.refreshed: list[dict] = []
        #: 两桶 POST 的顺序 + 该时刻已发生的 fetch 次数（“两层就绪才孵化”的判据）。
        self.post_log: list[tuple[str, int]] = []
        self.fetch_n = [0]
        self.args = types.SimpleNamespace(
            workers=workers,
            max_ticks=10,
            difficulty="hard",
            lives_override=None,
            player_level=None,
            course_obj=None,
        )
        self.cfg: dict[str, Any] = {
            "nodes": nodes if nodes is not None else [node_row("a97")],
            "policy": {
                "nodeFailStreak": 3,
                "queueWindowSec": 30,
                "tailGraceJoinSec": 0,
                # 窗口到期后的在飞 join grace（生产默认 5s）：这里给得极小——
                # 「全员停派/回场用尽」的用例里在飞 worker 本就结算不了任何一局，
                # 5s 只是白等墙钟（2026-09-29，§43：实测每例 ~0.4s 花在这上面）。
                # 窗口到期的**语义**仍被覆盖（join 照跑，只是别拖长）。
                "tailGraceJoinSecDeadline": 0.1,
                # 测试用小节奏（真实缺省 5s / 20s / 5s）
                "nodeRecoverFirstSec": 0.05,
                "recoverPingSec": 0.05,
                # 瞬断/背压退避拉满 5s×N 次是纯 sleep（不占 CPU），把这几个用例
                # 从 15~26.5s 压回 <1s。断言只看取活次数与日志，不看时长。
                "transientBackoffSec": 0.02,
                **(policy or {}),
            },
        }
        self.games = games
        self.local_slots = local_slots
        # 本机腿的测试统一打桩：不启真 bun、不建长驻池。
        _dispatch(monkeypatch, make_local_pool=lambda *a, **k: None)
        _patch(monkeypatch, common.codehash, compute_code_hash=lambda: "deadbeef")
        stub_toolchain(monkeypatch, disp, "1.1.0")
        # 探活**不走**端口：派发器与 `queue_local.rescan_nodes` 共用
        # `common.distribution.node_ping`（只收一半 = 回场用例看不到动画上的节点）。
        _patch(
            monkeypatch,
            common.distribution,
            node_ping=ping_fn or (lambda *a, **k: dict(GOOD_PING)),
            validate_result=lambda manifest, files, wver, pairs, seen: "",
            write_shard=lambda *a, **k: {},
        )
        _qlocal(monkeypatch, post_weights=lambda *a, **k: "kept")
        _patch(monkeypatch, disp, log=self.logs.append)
        # rescan 线程在自己的模块里持有 log 引用（trainer.queue_local.log），单 patcher 不够。
        _patch(monkeypatch, ql, log=self.logs.append)

        def fake_refresh(spec: common.weights_client.RefreshWeightsSpec) -> bool:
            self.refreshed.append({**vars(spec), "node": spec.node["id"]})
            return True

        _qworker(monkeypatch, refresh_weights=fake_refresh)

        def fake_post(nodes, iter_id, wver, weights_bytes, timeout, kind="rollout", hooks=None):
            self.post_log.append((kind, self.fetch_n[0]))
            on_alive = hooks.on_alive if hooks is not None else None
            out = []
            for n in nodes:
                nd = {
                    "id": n["id"],
                    "url": n["url"],
                    "key": "",
                    "c": int(n.get("c") or 1),
                    "ping": n.get("ping", {}),
                }
                if respawn and on_alive is not None:
                    on_alive(nd)  # 边分发边开采：POST 成功瞬间孵化采样线程
                out.append(nd)
            return out

        _qworker(monkeypatch, post_weights_parallel=fake_post)

    def run(
        self,
        fetch,
        halt_event=None,
        on_shard=None,
        on_queue_drained=None,
        on_queue_active=None,
        pool_halt: bool = False,
    ) -> dict:
        common.distribution.weights_push_cache_reset()

        def counted(*a, **k):
            self.fetch_n[0] += 1
            return fetch(*a, **k)

        _qworker(self.mp, fetch_task=counted)
        pairs = [(2000, i + 1) for i in range(self.games)]
        return disp.RolloutDispatcher(
            DispatchSpec(
                bun="bun",
                rl_path=str(self.weights),
                traj_dir=self.traj,
                pairs=pairs,
                args=self.args,
                cfg=self.cfg,
                iter_id="rid.7",
                local_slots_max=self.local_slots,
                halt_event=halt_event,
                on_queue_drained=on_queue_drained,
                on_queue_active=on_queue_active,
                on_shard=on_shard,
                pool_halt=pool_halt,
            )
        ).run()

    def stop_when_rearm_exhausted(self, monkeypatch) -> threading.Event:
        """回场上界用尽 = **确定性的「派发已死」信号**，直接当 `halt_event` 用。

        上界用尽后本节点不会再补孵线程，也不会再有取活 ⇒ 轮可以在这一刻收工，
        取活次数只由常量（软停/熔断阈值 × `nodeRearmLimit`）决定，与窗口长度、
        机器快慢都无关。此前要靠 `deadline` 结束（「剩余局谁也结算不了」），于是
        「8 次取活」变成了「8 次取活**在窗内**完成」——门禁并行时同一用例实测 7 次
        （详见用例 docstring），判据不可靠。
        """
        halt = threading.Event()

        def _sink(msg: str) -> None:
            self.logs.append(msg)
            if "回场上界" in msg and "已用尽" in msg:
                halt.set()

        _patch(monkeypatch, ql, log=_sink)
        return halt

    def manifest(self) -> dict:
        return {
            "outcome": "timeout",
            "ticks": 10,
            "win": 0,
            "score": 0.1,
            "quality": 0.2,
            "dims": {},
            "elapsedSec": 0.001,
            "_dir": str(self.work),
        }


def test_on_shard_gets_the_memory_bytes_before_the_disk_write(tmp_path, monkeypatch) -> None:
    """零落盘注入点（plan/payload-zero-disk §3.1）：**收到就交出去，再落盘**。

    三件事一起钉：①名字是 `rl_s{stage}_seed{seed}`（= 落盘目录名 = `pack_segmented` 的键——
    对不上就只是安静地退回读盘，白干一场）；②拿到的是 `fetch_task` 回传的**内存字节**；
    ③回调在 `write_shard` **内部**、写盘之前触发（段里的成员集必须就是将要落盘的那份，
    `manifest.json` 由回调按 `common.shard.manifest_bytes` 补——先写盘再打段只会多一次读盘）。
    """
    h = Harness(tmp_path, monkeypatch, games=2)
    order: list[tuple[str, str]] = []
    got: list[tuple[str, dict, dict]] = []

    def on_shard(name, files, manifest):
        got.append((name, dict(files), dict(manifest)))
        order.append(("on_shard", name))

    # 包**真** write_shard（不是替身）：回调顺序 + **materialize 透传**是判据的一部分。
    from common.shard import write_shard as real_write_shard

    outs: list[Path] = []

    def spy(files, man, out, on_receive=None, **kw):
        outs.append(Path(out))
        real_write_shard(files, man, out, on_receive, **kw)
        order.append(("write_shard", Path(out).name))

    _patch(monkeypatch, common.distribution, write_shard=spy)

    def fetch(*_a, **_kw):
        files = {name: b"filler" for name in common.shard.SHARD_FILES}
        files["obs.npy"] = b"mem-bytes"
        return h.manifest(), files

    report = h.run(fetch, on_shard=on_shard)
    # 失败时把 dispatch 的日志带上：这例曾在并行门禁里偶发（两局都 missing），
    # 没有日志就只能看到空 list；原因几乎总在日志那一行 fetch/write 的错误里。
    assert report["missing"] == [], (report.get("missing"), h.logs)
    assert len(got) == 2, (got, h.logs)
    for name, files, _man in got:
        assert name.startswith("rl_s2000_seed"), name
        assert files["obs.npy"] == b"mem-bytes", "必须是内存里那份，不是落盘后的副本"
        # 同一 shard：回调先于「写盘完成」（两条线程并发不影响各自 shard 的内部顺序）
        assert order.index(("on_shard", name)) < order.index(("write_shard", name)), order
    # ★ 2026-10-28 用户口径（「根本就不需要保存到硬盘」）：有段账 ⇒ materialize=False，
    #   这些目录一个都不该存在（不是「写过再删」）。
    assert outs and not any(p.exists() for p in outs), outs


def test_transient_502_does_not_circuit_break_node(tmp_path, monkeypatch) -> None:
    """502 隧道抖动不计节点故障：节点继续供样，全轮 zero missing（旧实现回队即熔断）。"""
    h = Harness(tmp_path, monkeypatch, games=4)
    calls = {"n": 0}

    def fetch(*_a, **_kw):
        calls["n"] += 1
        if calls["n"] <= 3:
            raise common.distribution.DistError(502, "")
        return h.manifest(), {}

    report = h.run(fetch)
    assert report["missing"] == [], report.get("missing")
    assert report["dist"]["nodes"] == {"a97": 4}, report["dist"]
    joined = "\n".join(h.logs)
    assert "circuit-broken" not in joined
    assert "瞬断/背压（不计节点故障）" in joined
    # P0-1 读数接线（2026-10-21，plan/rollout-corpus-supply §3.4）：4 局、无竞速副本 ⇒
    # dupRate=0；分子（Σ局服务时长）必须真的被累加（manifest 每局 0.001s）；在线槽 = 1。
    d = report["dist"]
    assert d["dupRate"] == 0.0 and d["raceDrops"] == {}, d
    assert d["slotsOnline"] == 1, d
    assert d["sumGameSec"] == pytest.approx(0.004), d  # 4 局 × elapsedSec 0.001


def test_hard_failure_trips_then_bounded_rearm(tmp_path, monkeypatch) -> None:
    """确定性真失败仍熔断（瞬断豁免没废掉护栏）；轮内回场有上界，不会无限重试。

    契约：每熔断一次 → 回场一次（3×`nodeFailStreak` 次取活），回场次数达
    `nodeRearmLimit`(=3) 后不再补孵 ⇒ 4 轮 × 3 = 12 次取活，一局也不结算。
    """
    h = Harness(tmp_path, monkeypatch, games=4)
    calls = {"n": 0}

    def fetch(*_a, **_kw):
        calls["n"] += 1
        raise common.distribution.DistError(0, "validate: bad manifest")

    report = h.run(fetch)
    assert report["dist"]["nodes"] == {}, report["dist"]
    assert calls["n"] == 12, f"熔断+有界回场应共 12 次取活（实测 {calls['n']}）"
    joined = "\n".join(h.logs)
    assert "circuit-broken for this round" in joined
    assert joined.count("回场（此前停派）") == 3
    # 注：本用例里 4 局被 3 次尝试打光 ⇒ 结算集满了整轮就收工，上界告警不会出现；
    # 上界告警由 test_rescan_rearm_bounded_by_limit 钉住。


def test_wver_409_reposts_and_keeps_node(tmp_path, monkeypatch) -> None:
    """409 wver-not-cached = 可刷新：就地重发权重，同一节点继续跑完（不熔断、不丢局）。"""
    h = Harness(tmp_path, monkeypatch, games=1)
    calls = {"n": 0}

    def fetch(*_a, **_kw):
        calls["n"] += 1
        if calls["n"] == 1:
            raise common.distribution.DistError(409, '{"error":"wver not cached here"}')
        return h.manifest(), {}

    report = h.run(fetch)
    assert report["dist"]["nodes"] == {"a97": 1}, report["dist"]
    assert report["missing"] == []
    assert len(h.refreshed) == 1, "409 必须触发一次就地重发 + 清 reuse 缓存"
    assert h.refreshed[0]["node"] == "a97"
    assert h.refreshed[0]["kind"] == "rollout"
    joined = "\n".join(h.logs)
    assert "circuit-broken" not in joined


def test_task_lost_404_requeues_without_tripping_node(tmp_path, monkeypatch) -> None:
    """F1：节点重启导致取包丢失（/v1/result 404）⇒ 不计故障、不耗 attempt、清 reuse 账本。

    旧实现把它当确定性失败记 streak ⇒ 3 条就把**刚重启**的节点熔断整轮（`circuit-broken`），
    第 4 次起连取活都不给 ⇒ 整轮 0 局、missing 全满。
    """
    h = Harness(tmp_path, monkeypatch, games=2)
    forgotten: list[str] = []
    real_forget = common.distribution.forget_weights_node

    def spy_forget(nid: str, kind: str | None = None) -> int:
        forgotten.append(nid)
        return real_forget(nid, kind)

    _patch(monkeypatch, common.distribution, forget_weights_node=spy_forget)
    calls = {"n": 0}

    def fetch(*_a, **_kw):
        calls["n"] += 1
        if calls["n"] <= 4:
            raise common.distribution.DistError(
                404,
                f"{common.task_client.TASK_LOST_MARKER} (restart/purge): "
                '{"error":"unknown task (expired/purged/restart)"}',
            )
        return h.manifest(), {}

    report = h.run(fetch)
    assert report["missing"] == [], report.get("missing")
    assert report["dist"]["nodes"] == {"a97": 2}, report["dist"]
    joined = "\n".join(h.logs)
    assert "circuit-broken" not in joined
    assert "任务丢失（节点重启/清场，已回队、不计故障）" in joined
    assert forgotten.count("a97") >= 1, "404 必须清该节点这条腿的 reuse 账本"


@pytest.mark.parametrize("status", [500, 502, 503, 504])
def test_soft_streak_still_bounded_when_cluster_is_down(tmp_path, monkeypatch, status) -> None:
    """整体脉停（一直是瞬时错误）仍有上界：停派该节点，不把整轮拖到窗口超时。

    契约：软停一次 → 轮内回场一次（`nodeRearmLimit`=3）⇒ 4 轮 × 2 = 8 次取活。

    2026-10-22（判据换状态，修门禁 flake）：此前「8 次取活」要靠窗口兜住——回场上界
    用尽后已无任何可服务的 worker（candidates 空、alive 空），剩余 4 局谁也不会去结算，
    整轮只能空等到 deadline（pytest-timeout 线程栈实测，见 docs/nn/engineering.md §14）。
    于是「取活 8 次」被悄悄换成了「**在窗内**取活 8 次」：机器一被调度停住就漏第 8 次。
    实测：窗 1.5s 时门禁并行（8 路）抓到 **7 次**（504 参数），单跑 12/12 绿；同族记录见
    docs/nn/engineering.md §21（「判据在测机器」）。加窗（0.6 → 0.9 → 1.5s）只是把
    概率压低，没消除依赖。
    现在：`stop_when_rearm_exhausted` 把「上界用尽」（= 再也不会补孵、再也不会取活）
    这个**状态**当收工信号，窗只留作挂起护栏。次数于是纯粹由常量决定：
    软停阈值 2 × (1 + `nodeRearmLimit` 3) = 8 次，与机器快慢无关。
    注：回场节奏的 1.0s 地板当轮也会随之暴露（旋钮 0.05s 不生效）——已在
    trainer/queue_local.py 改为与 wait 同源地板，故 4 轮在这里只需零点几秒。
    （遗留议题：生产缺省窗 1800s，「全员停派且回场用尽」时整轮会空等到窗口——
     已在 docs/nn/engineering.md §83 记录，属终止语义变更，未擅自改；本用例只钉「取活有界」＋
     「上界用尽即收工」，不再钉那段空等。）
    """
    h = Harness(
        tmp_path,
        monkeypatch,
        games=4,
        # 窗**不是判据**，只是挂起护栏：上界用尽 ⇒ sink 立即 halt，轮在 ~0.2s 工时 +
        # 一次 0.5s 唤醒步长内收工。留 10s 是为了让「判据成立」与「机器多快」彻底解耦——
        # 真正卡死的回归（上界信号永不出现）还要等满这个窗才红，代价可控。
        policy={"nodeSoftFailStreak": 2, "queueWindowSec": 10},
    )
    calls = {"n": 0}

    def fetch(*_a, **_kw):
        calls["n"] += 1
        raise common.distribution.DistError(status, "")

    halt = h.stop_when_rearm_exhausted(monkeypatch)
    report = h.run(fetch, halt_event=halt)
    # 收工必须由「上界用尽」触发（日志措辞是这个状态的唯一机读信号，改措辞要同步这里）。
    assert halt.is_set(), "没等到『回场上界用尽』——收工判据失效（它才是本用例的时钟替身）"
    assert report.get("halt_aborted") is True, report
    assert calls["n"] == 8, f"软停 + 有界回场应共 8 次取活（实测 {calls['n']}）"
    joined = "\n".join(h.logs)
    assert "连续 2 次瞬时失败" in joined
    assert "circuit-broken" not in joined  # 措辞上必须与真故障区分
    # 停派后有界收场：4 局全部进 missing（喂 volume 补波 / 下轮 resume），不静默丢。
    assert report["dist"]["nodes"] == {}, report["dist"]
    # missing 经 JSON 往返是 list（报告口径），比较前归一为 tuple。
    assert [tuple(m) for m in report["missing"]] == [(2000, i + 1) for i in range(4)], report[
        "missing"
    ]


def test_rescan_discovers_node_online_mid_round(tmp_path, monkeypatch) -> None:
    """A4：开局 ping 失败被挡在门外的节点，轮内首个 pass（不等 120s）就能上线供样。

    事件驱动（2026-09-24 修 CPU 满载下的门禁 flake）：原来是「self 每局 `sleep(0.05)`
    让出窗口」——满载时 self 的慢与 a97 的上线谁先发生就成了掷硬币（a97 可能一局都拿不到）。
    现在 self 的第一局**等 a97 真的供满 2 局**才返回：「a97 中途进场并供样」是构造性的，
    旧形态（rescan 等到 120s）下等不到 ⇒ 兜底 20s 后 `by_node[a97] == 0` ⇒ 响亮地红。

    2026-09-26（burner 满载扫尾）：gate 只在 **self 真被派到**时才存在 —— a97 带 4 并发
    把 6 局全接了（实测 `by_node={'a97': 6}`）时 self 一局没拿到，`self_gate` 为空。
    那不是回归（a97 确实中途上线并供满 6 局）；旧断言 `self_gate and self_gate[0]` 把
    「self 会被派到」当成了前提，于是假红。现在只要求「若 self 被 gated，gate 必须成功」
    （`all(self_gate)`），真正的钉子交给下面的 `by_node[a97] >= 2`（与 self 是否被派无关）。
    """
    a97 = {"n": 0}

    def ping(url: str, _auth: str = "", timeout: float = 3.0):
        if "a97" in url:
            a97["n"] += 1
            if a97["n"] == 1:
                return None  # 开局未上线（旧实现：本轮永久出局）
        return dict(GOOD_PING)

    h = Harness(
        tmp_path,
        monkeypatch,
        games=6,
        nodes=[node_row("self"), node_row("a97", 4)],
        ping_fn=ping,
    )

    served = {"a97": 0}
    a97_served_twice = threading.Event()
    self_gate: list[bool] = []

    def fetch(url: str, *_a, **_kw):
        url = getattr(url, "url", url)
        if "a97" in str(url):
            served["a97"] += 1
            if served["a97"] >= 2:
                a97_served_twice.set()
        elif not self_gate:
            self_gate.append(a97_served_twice.wait(20.0))
        return h.manifest(), {}

    report = h.run(fetch)
    assert report["missing"] == [], report["missing"]
    by_node = report["dist"]["nodes"]
    # self 未被派到（a97 全接了）时 self_gate 为空——空即无需让位，不算失败。
    assert all(self_gate), f"self 让位期间 a97 一直没供满 2 局: self_gate={self_gate}"
    assert by_node.get("a97", 0) >= 2, f"中途上线节点必须真的供样: {by_node}"
    assert "online mid-run" in "\n".join(h.logs)


def test_rescan_rearms_tripped_node_within_round(tmp_path, monkeypatch) -> None:
    """A4：被熔断的节点在**轮内**回场（重置失败计数 + 重握手 + 补孵），剩余任务照常结算。"""
    h = Harness(tmp_path, monkeypatch, games=6)
    calls = {"n": 0}

    def fetch(*_a, **_kw):
        calls["n"] += 1
        if calls["n"] <= 3:
            raise common.distribution.DistError(0, "validate: bad manifest")  # 真失败 → 熔断
        return h.manifest(), {}

    report = h.run(fetch)
    assert report["missing"] == [], f"回场后剩余任务必须跑完: {report['missing']}"
    assert report["dist"]["nodes"] == {"a97": 6}, report["dist"]
    joined = "\n".join(h.logs)
    assert "circuit-broken for this round" in joined  # 先熔断
    assert "回场（此前停派）" in joined  # 再回场


def test_rescan_rearm_bounded_by_limit(tmp_path, monkeypatch) -> None:
    """回场有上界：`nodeRearmLimit` 次用尽后不再补孵（防「永远失败的节点」无限起线程）。"""
    h = Harness(
        tmp_path,
        monkeypatch,
        games=6,
        # 同 `test_soft_streak…`：窗只当挂起护栏（上界用尽是确定性收工信号）。
        # 这里原先是 0.6s —— 6 次取活全靠窗口兜住，与上一例同一类墙钟依赖。
        policy={"nodeRearmLimit": 1, "queueWindowSec": 10},
    )
    calls = {"n": 0}

    def fetch(*_a, **_kw):
        calls["n"] += 1
        raise common.distribution.DistError(0, "validate: bad manifest")

    halt = h.stop_when_rearm_exhausted(monkeypatch)
    report = h.run(fetch, halt_event=halt)
    assert halt.is_set(), "没等到『回场上界用尽』——本用例的收工判据失效"
    assert report.get("halt_aborted") is True, report
    # 熔断 3 次 → 回场 1 次（再 3 次）→ 上界用尽，不再补孵。
    assert calls["n"] == 6, f"回场上界失效（实测 {calls['n']} 次取活）"
    assert "回场上界 1 次已用尽" in "\n".join(h.logs)


def test_sibling_reuse_filters_tasks_before_any_dispatch(tmp_path, monkeypatch) -> None:
    """同族课程的现成局**不进派发队列**：没本机槽（集群模式）也不许重算一遍。

    派发前过滤（`worker.sibling_reuse.reuse_rollouts`）是本轮唯一不看「派给谁」的接缝：
    命中局的 shard 拷进本课 traj 后由 `resumed_manifests` 收进聚合，`fetch_task` 一次
    都不该为它被调用。
    """
    import json

    from biz.course_resolve import load_course
    from worker import sibling_reuse as sr

    global_yaml = Path(__file__).resolve().parents[2] / "curricula"
    me = load_course(global_yaml / "y30-pickup.jsonc")
    sib = load_course(global_yaml / "y30-speed.jsonc")
    h = Harness(tmp_path, monkeypatch, games=4)
    h.args.course_obj = me
    monkeypatch.setenv("NN_REUSE_SIBLINGS", "1")
    sib_root = tmp_path / "sib"
    # 兄弟课那一局：同权重（wver 由 harness 的 weights 文件算出）、同 (stage,seed)
    shard = sib_root / "it1" / "w0" / "rl_s2000_seed1"
    shard.mkdir(parents=True)
    wver = common.distribution.weights_fingerprint(str(h.weights))
    (shard / "manifest.json").write_text(
        json.dumps(
            {
                "stage": 2000,
                "seed": 1,
                "wver": wver,
                "nSamples": 30,
                # 2026-11-23：复用面加了版本门（旧 shard 不借）；真导出器必写这个键。
                "metrics_version": METRICS_VERSION,
            }
        ),
        encoding="utf-8",
    )
    for name in ("obs.npy", "metrics.npy"):
        (shard / name).write_bytes(b"\x00")
    (shard.parent / "_rl_report.json").write_text(
        json.dumps(
            {
                "games": 1,
                "wver": wver,
                "outcomes": {"stage_clear": 1},
                "totalSamples": 30,
                "totalTicks": 900,
                "scoreList": [2.0],
                "dimLists": {},
                "elapsedSec": 8.0,
            }
        ),
        encoding="utf-8",
    )
    _patch(
        monkeypatch, sr, resolve_dir=lambda raw: sib_root if str(raw) == str(sib.traj) else None
    )
    calls = {"n": 0}

    def fetch(*_a, **_kw):
        calls["n"] += 1
        return h.manifest(), {}

    report = h.run(fetch)
    assert report["missing"] == [], report.get("missing")
    assert calls["n"] == 3, f"命中局被派给节点重算了（取活 {calls['n']} 次）"
    # 借来的局照样进本轮报告（否则出队 = 丢局）
    assert report["games"] == 4, report


def test_halt_stops_round_without_waiting_window(tmp_path, monkeypatch) -> None:
    """KL 熔断后不得白等窗口：halt 置位 → worker 退出、回场线程退出、join 不再等满。"""
    h = Harness(tmp_path, monkeypatch, games=4, policy={"queueWindowSec": 30})
    halt = threading.Event()

    def fetch(*_a, **_kw):
        # 首局一取活就置位（确定性）：旧写法用 0.3s 定时器，隐含前提是「0.3s 时轮
        # 还在跑」——2026-09-20 回场节奏地板修正后轮在 <0.3s 就跑完了，halt 落空、
        # `halt_aborted` 缺失（测试自身的时间依赖，不是生产行为回归）。
        halt.set()
        raise common.distribution.DistError(0, "validate: bad manifest")

    t0 = time.monotonic()
    report = h.run(fetch, halt_event=halt)
    elapsed = time.monotonic() - t0
    assert report.get("halt_aborted") is True, report
    # 外部置位（KL 熔断等）必须与配额收工区分（2026-11-15：原来一律写「KL halt active」）。
    assert report.get("halt_kind") == "external", report
    # 同一行把 missing 的三去向分开报（外部停派：没派出去的局也算缺口）。
    assert report["halt_split"] == {
        "inflight": 1,
        "never_dispatched": 3,
        "failed": 0,
    }, report
    # timing-ok: 上界兜底（halt 后不得白等窗口，3s 只挡挂起）
    assert elapsed < 3.0, f"halt 后不得白等窗口（实测 {elapsed:.1f}s）"


def test_quota_halt_reports_kind_and_splits_missing(tmp_path, monkeypatch) -> None:
    """配额收工（`pool_halt=True`）与外部熔断分开报，`missing` 的三个去向也分开报。

    现场（2026-11-15 g5 四腿）：这一行原写死「KL halt active — (24 task(s) left
    undispatched/unsettled)」，而停派全是 volume 的逐关配额；`missing=24` 被读成
    「24 局没派出去」，实际是**在飞**（结果迟到、无人读）。

    pool_halt 的语义（候选池「满额即停」）：没派出去的候选不算缺口 ⇒ `missing` 只含
    派过的局；日志行仍把 `never_dispatched` 单独报出来，两种口径可对账。
    """
    h = Harness(tmp_path, monkeypatch, games=4, policy={"queueWindowSec": 30})
    halt = threading.Event()

    def fetch(*_a, **_kw):
        # 首局一取活就置位（确定性）：worker 的 while 条件在下一次迭代前就会看到 halt。
        halt.set()
        raise common.distribution.DistError(0, "validate: bad manifest")

    report = h.run(fetch, halt_event=halt, pool_halt=True)
    assert report.get("halt_aborted") is True, report
    assert report.get("halt_kind") == "quota", report
    # 只派过 1 局 ⇒ 池语义下缺口就 1（其余 3 局从未派出，不进 missing）。
    # 具体是哪一局不定（队列按 RUN_ID 洗牌）——只钉「缺口=已派过的那些」。
    assert len(report["missing"]) == 1, report["missing"]
    assert tuple(report["missing"][0]) in {(2000, i + 1) for i in range(4)}, report["missing"]
    # 三个去向分开报（行里同一组数）：池语义下 never_dispatched 不进 missing，但照样报出来。
    assert report["halt_split"] == {
        "inflight": 1,
        "never_dispatched": 3,
        "failed": 0,
    }, report


def test_alloc_timeout_aborts_original_and_requeues(tmp_path, monkeypatch) -> None:
    """分配超时重排必须**取消原请求**，不能只在队列里再放一份。

    场景：单节点 2 槽、一局。A 槽的主副本卡在 fetch（模拟闪断/隧道挂住），
    B 槽空闲 → 30s reaper（用例里 0.05s）把它回队。旧实现随后会再取一次活、
    同一局在节点上跑第二遍；新实现先对原 attempt 的 tag 调
    `abort_active_requests`，再回队。

    判据：① 取活恰好 2 次（原请求 + 重排后的一次），不是无限重排；
    ② abort 被调用且 tag 是 rollout 作用域；③ 缺局为空。
    """
    node = {
        **node_row("a97", 2),
        "c": 2,
        # fake_post 从配置节点拷 ping；不打能力位 ⇒ 训练侧不会登记取消目标。
        "ping": {**GOOD_PING, "cpus": 2, "cancelSupport": True},
    }
    h = Harness(
        tmp_path,
        monkeypatch,
        games=1,
        nodes=[node],
        ping_fn=lambda *_a, **_k: {**GOOD_PING, "cpus": 2, "cancelSupport": True},
        policy={"taskFetchTimeoutSec": 0.05, "queueWindowSec": 3.0},
    )
    calls: list[str] = []
    aborted: list[str] = []
    cancelled: list[tuple[str, str, str]] = []
    cancel_seen = threading.Event()
    real_abort = common.distribution.abort_active_requests

    def spy_abort(tag: str = "") -> int:
        aborted.append(tag)
        return real_abort(tag)

    def spy_cancel(url: str, auth: str, key: str) -> bool:
        cancelled.append((url, auth, key))
        cancel_seen.set()
        return True

    _qlocal(monkeypatch, abort_active_requests=spy_abort, cancel_task=spy_cancel)
    release = threading.Event()

    def fetch(spec, *_a, **kw):
        url = getattr(spec, "url", spec)
        calls.append(url)
        on_key = getattr(spec, "on_key", None) or kw.get("on_key")
        if on_key is not None:
            on_key("it-cancel:rollout:rollout:0:1")
        if len(calls) == 1:
            release.wait(2)  # 第一份卡住；重排的第二份立刻返回
        return h.manifest(), {}

    edges: list[str] = []
    try:
        report = h.run(
            fetch,
            on_queue_drained=lambda: edges.append("drain"),
            on_queue_active=lambda: edges.append("active"),
        )
    finally:
        release.set()

    assert report["missing"] == [], report.get("missing")
    # 单局回队后立刻又被取走 ⇒ 队列仍是「已全部派出」，只需 drain 边沿；
    # active（回队后仍有剩活）由 stream 的假 `rollout_phase` 用例直接钉住。
    assert edges.count("drain") >= 1, f"派发清空没有触发 eval 闸的 drain 边沿：{edges}"
    assert report["dist"]["waste"]["alloc_timeout_requeued"] >= 1, report["dist"]
    assert report["dist"]["waste"]["local_idle_thread_sec"] >= 0.0, report["dist"]
    assert len(calls) == 2, f"同一局应只执行两次（原请求 + 重排），实测 {len(calls)}；logs={h.logs}"
    assert any(t.startswith("rollout:") for t in aborted), (
        f"reaper 没有取消原请求的断连作用域：{aborted}"
    )
    assert cancel_seen.wait(2), f"reaper 没有给远端发 /v1/cancel；logs={h.logs}"
    assert any(key == "it-cancel:rollout:rollout:0:1" for _, _, key in cancelled), (
        f"取消请求没有带上 taskKey：{cancelled}"
    )
    assert any(url == node["url"] for url, _, _ in cancelled), (
        f"取消请求没有发到持有任务的节点：{cancelled}"
    )


def test_local_slots_zero_spawns_no_local_threads(tmp_path, monkeypatch) -> None:
    """B3：local_slots=0 不再预孵化 cap_full 条空转本机线程。"""
    h = Harness(tmp_path, monkeypatch, games=4, nodes=[node_row("a97")], workers=4)
    local_calls: list[tuple[int, int]] = []
    spawned: list[int] = []
    real_spawn = ql.LocalLane.spawn

    def spy_spawn(self, n):
        spawned.append(n)
        real_spawn(self, n)

    def local_run(spec):
        local_calls.append(spec.task)
        return h.manifest()

    _patch(monkeypatch, ql.LocalLane, spawn=spy_spawn)
    _dispatch(monkeypatch, run_local_rollout=local_run)

    report = h.run(lambda *_a, **_k: (h.manifest(), {}))

    assert report["missing"] == [], report.get("missing")
    assert local_calls == [], f"local_slots=0 仍跑了本机局: {local_calls}"
    assert spawned == [0], f"local_slots=0 仍孵化了本机线程: {spawned}"


def test_local_slots_caps_initial_local_threads(tmp_path, monkeypatch) -> None:
    """B3：初始本机线程数 = local_slots，不再取 max(local_slots, cap_full)。

    只钉**首次** spawn：收尾竞态里 watcher 可能为空槽补孵 1 条（全集并行实测
    `[2, 1]`），那是保活/收尾，不是「初始预孵化 cap_full」。
    """
    h = Harness(tmp_path, monkeypatch, games=4, nodes=[node_row("a97")], workers=4, local_slots=2)
    spawned: list[int] = []
    real_spawn = ql.LocalLane.spawn

    def spy_spawn(self, n):
        spawned.append(n)
        real_spawn(self, n)

    _patch(monkeypatch, ql.LocalLane, spawn=spy_spawn)
    _dispatch(monkeypatch, run_local_rollout=lambda *_a, **_k: h.manifest())

    report = h.run(lambda *_a, **_k: (h.manifest(), {}))

    assert report["missing"] == [], report.get("missing")
    assert spawned and spawned[0] == 2, f"首次本机 spawn 数不等于 local_slots: {spawned}"


def test_local_slots_zero_falls_back_when_remote_dead(tmp_path, monkeypatch) -> None:
    """B3：本机 0 线程时，远端失联仍要按 cap_full 补孵并接盘。"""
    h = Harness(
        tmp_path,
        monkeypatch,
        games=2,
        nodes=[node_row("a97")],
        workers=2,
        policy={"remoteDeadSecs": 0.05, "queueWindowSec": 2.0},
    )
    local_calls: list[tuple[int, int]] = []
    spawned: list[int] = []
    real_spawn = ql.LocalLane.spawn

    def spy_spawn(self, n):
        spawned.append(n)
        real_spawn(self, n)

    def local_run(spec):
        local_calls.append(spec.task)
        return h.manifest()

    _patch(monkeypatch, ql.LocalLane, spawn=spy_spawn)
    _dispatch(monkeypatch, run_local_rollout=local_run)

    def fetch(*_a, **_k):
        raise common.distribution.DistError(503, '{"error":"busy"}')

    report = h.run(fetch)

    assert report["missing"] == [], report.get("missing")
    assert spawned == [0, 2], f"失联补孵不是 0 -> 2: {spawned}"
    # 覆盖（两局都落到本机）是契约；**重复派发不是**。同一局被本机跑第二遍是已知且被
    # 度量的行为（`race_metrics` 的 `dupRate` 分子 = 真跑过的副本）：0.05s 的失联判定下
    # watcher 补孵槽位与「结算 → 回队」之间没有同步，满载（xdist -n 12）时同一 task 会被
    # 两个槽取到。旧断言按**多重集**比 ⇒ 全量门禁偶发红（2026-12-02 实测
    # `[.., (2000, 2), (2000, 2)]`；单跑 5/5 绿）。只留上界，挡住病态重跑。
    assert {t for t in local_calls} == {(2000, 1), (2000, 2)}, local_calls
    assert len(local_calls) <= 2 * h.games, f"重复派发应有上界: {local_calls}"
    assert report["dist"]["nodes"] == {"local": 2}, report["dist"]


def test_successful_round_does_not_leave_aborted_attempt_tags(tmp_path, monkeypatch) -> None:
    """成功结算的 attempt tag 不许留在登记表的收工标记里。

    旧实现先 `clear_abort(task_tag)`、再在结算分支把**本任务的所有** tag（含刚成功
    这一份）标成 aborted ⇒ 下一波 dispatcher 的 `_tag_seq` 从 1 重来，同名 tag 一取活
    就抛 `aborted: settled complete`，整波白等 rescan（volume e2e 实测 +5s）。
    """
    common.distribution.clear_abort()
    h = Harness(tmp_path, monkeypatch, games=2)

    def fetch(*_a, **_k):
        return h.manifest(), {}

    report = h.run(fetch)
    assert report["missing"] == [], report.get("missing")
    assert not common.distribution.aborted_tags(), common.distribution.aborted_tags()


def test_requeue_line_names_the_node(tmp_path, monkeypatch) -> None:
    """503 回队行带 node（2026-11-15）：只有池级总数时无法归因到哪台节点被压。

    判据用 token 全等而不是子串（行本身是操作员接口；文本断言预算只许降）。
    """
    h = Harness(tmp_path, monkeypatch, games=2, nodes=[node_row("a97")], workers=1)
    calls: list[int] = []

    def fetch(*_a, **_k):
        if not calls:
            calls.append(1)
            raise common.distribution.DistError(503, '{"error":"busy"}')
        return h.manifest(), {}

    report = h.run(fetch)
    assert report["missing"] == [], report.get("missing")
    tokens = [tok for line in h.logs for tok in line.split()]
    assert any(tok == "node=a97" for tok in tokens), h.logs


def test_dev_code_sync_routes_rollout_through_ensure_cluster_code(tmp_path, monkeypatch) -> None:
    """`rl.dev_code_sync=true` ⇒ rollout 门走 `ensure_cluster_code`（不是 self 自报）。"""
    from remote.dev_code import CodeSyncResult

    h = Harness(tmp_path, monkeypatch, games=1)
    h.cfg["rl"] = {"dev_code_sync": True}
    calls: list[tuple] = []

    def fake_ensure(nodes, probes=None, *, sync=None, log=None):
        calls.append((list(nodes), probes, sync))
        return CodeSyncResult(expected="deadbeef", probes=probes or [], mode="clean")

    _patch(monkeypatch, disp, ensure_cluster_code=fake_ensure)
    report = h.run(lambda *_a, **_k: (h.manifest(), {}))

    assert report["missing"] == [], report.get("missing")
    assert len(calls) == 1, calls
    nodes, probes, sync = calls[0]
    assert sync is True
    assert [n["id"] for n in nodes] == ["a97"]
    assert probes is not None and probes[0][0] == "a97"


def test_reference_code_hash_prefers_self_node() -> None:
    """集群基准 = self 自报的那份（2026-11-15）：不是 hub 工作区现算的那份。"""
    probes: list[tuple[str, dict | None]] = [
        ("a97", {"codeHash": "aaa"}),
        ("self", {"codeHash": "bbb"}),
    ]
    nodes = [
        {"id": "a97", "url": "http://a97:8443"},
        {"id": "self", "url": "http://127.0.0.1:8443"},
    ]
    assert common.codehash_ref.reference_code_hash(nodes, probes) == "bbb"


def test_reference_code_hash_falls_back_to_workspace(monkeypatch) -> None:
    """self 不在候选表 ⇒ 回落本机现算（老行为不变）。"""
    _patch(monkeypatch, common.codehash, compute_code_hash=lambda: "local")
    nodes = [{"id": "a97", "url": "http://a97:8443"}]
    assert common.codehash_ref.reference_code_hash(nodes, [("a97", {"codeHash": "aaa"})]) == "local"


def test_reference_code_hash_pings_only_self_when_no_probes(monkeypatch) -> None:
    """eval/batch/BC 腿没有现成 ping 结果 ⇒ 只探 self 一台（不是全集群再来一遍）。"""
    seen: list[str] = []

    def fake_ping(url, _key="", timeout=0):
        seen.append(url)
        return {"codeHash": "selfhash"}

    _patch(monkeypatch, common.distribution, node_ping=fake_ping)
    nodes = [
        {"id": "a97", "url": "http://a97:8443"},
        {"id": "self", "url": "http://127.0.0.1:8443"},
    ]
    assert common.codehash_ref.reference_code_hash(nodes) == "selfhash"
    assert seen == ["http://127.0.0.1:8443"], seen


def test_dirty_workspace_does_not_exclude_the_cluster(tmp_path, monkeypatch) -> None:
    """hub 有未提交改动 ⇒ 仍以 self 报的 hash 为准，self+远端都不被排除（旧实现全群红）。"""
    cluster = "c" * 64
    h = Harness(
        tmp_path,
        monkeypatch,
        games=2,
        nodes=[node_row("self"), node_row("a97")],
        ping_fn=lambda *_a, **_k: dict(GOOD_PING, codeHash=cluster),
    )
    # 工作区现算的是「谁都没在跑」的那份（模拟本地改代码未 commit/push）
    _patch(monkeypatch, common.codehash, compute_code_hash=lambda: "d" * 64)

    report = h.run(lambda *_a, **_k: (h.manifest(), {}))

    assert report["missing"] == [], report.get("missing")
    assert report["dist"]["slotsOnline"] == 2, report["dist"]


def test_spawn_failure_rolls_back_so_rescan_can_retry(monkeypatch) -> None:
    """`Thread.start()` 抛（并行门禁实测 `can't start new thread`）⇒ 回滚 spawned_ids。

    旧实现先打标记再 start ⇒ 该节点整轮静默判死，任务在窗口到期时全记 missing
    （2026-11-15 门禁偶发：一轮两局都 missing，日志里只有 push 线程被 abort）。
    """

    class _Boom:
        def __init__(self, fail: bool) -> None:
            self.fail = fail

        def start(self) -> None:
            if self.fail:
                raise RuntimeError("can't start new thread")

    started: list[str] = []
    state = {"fail": True}

    def _factory(target, args):
        t = _Boom(state["fail"])
        real_start = t.start

        def start() -> None:
            real_start()
            started.append("started")

        t.start = start  # type: ignore[method-assign]
        return t

    _patch(monkeypatch, ql, thread_for=_factory)
    alive: list = []
    threads: list = []
    extra: list = []
    spawned: set[str] = set()
    nd = {"id": "a97", "c": 1}
    spec = ql.SpawnWorkersSpec(
        nd=nd,
        lock=threading.Lock(),
        alive=alive,
        spawned_ids=spawned,
        threads=threads,
        extra_threads=extra,
        worker=lambda _nd: None,
        log=lambda _m: None,
    )
    ql.spawn_node_workers(spec)
    assert spawned == set(), "一线程都没起来就必须回滚，rescan 才能补孵"
    state["fail"] = False
    ql.spawn_node_workers(spec)
    assert spawned == {"a97"} and started == ["started"] and len(threads) == 1


def test_fatal_400_is_not_requeued_and_stops_the_round(tmp_path, monkeypatch) -> None:
    """确定性 4xx（400/401/403）：**不回队、不落本机兜底、轮末响亮停腿**。

    2026-11-30 现场（hier-option-5.it209）：节点侧仍拒 intent+replay ⇒ 每局 400。
    旧行为 = 回队重试（3 节点 × 3 attempt）+ 最后本机单飞 197.9s；日志刷了 130 行
    `requeued (attempt 1/3)` 才有人读出真因，期间 26 个在线槽位一个没派到。

    判据是行为面（不是文案）：每局只被取一次（`calls == games`）、整轮直接抛
    SystemExit（不发布缺件 payload），而 5xx 那族仍照旧回队（见上面 soft_streak 用例）。
    """
    h = Harness(tmp_path, monkeypatch, games=3)
    calls = {"n": 0}

    def fetch(*_a, **_kw):
        calls["n"] += 1
        raise common.distribution.DistError(400, "corpusFmt=replay 只支持 per-tick RL rollout")

    with pytest.raises(SystemExit):
        h.run(fetch)
    assert calls["n"] == 3, f"每局只该被取一次（不回队/不重试），实际 {calls['n']} 次"


@pytest.mark.parametrize("status", [401, 403])
def test_fatal_auth_status_also_stops_round(tmp_path, monkeypatch, status) -> None:
    """401/403（鉴权 / IP 拦）同族：重发同一份请求不会变，判据与 400 同一条常量。"""
    h = Harness(tmp_path, monkeypatch, games=2)
    calls = {"n": 0}

    def fetch(*_a, **_kw):
        calls["n"] += 1
        raise common.distribution.DistError(status, "unauthorized")

    with pytest.raises(SystemExit):
        h.run(fetch)
    assert calls["n"] == 2


def _option_low_harness(h: Harness) -> None:
    """option-low 轮的最小前置：课程键 option_weights + 第二份权重文件。"""
    h.args.option_low_rollout = True
    opt = h.work / "option.json"
    opt.write_text('{"arch":{"kind":"intent"}}', encoding="utf-8")
    h.args.option_weights = str(opt)


def test_option_low_routes_to_capable_nodes(tmp_path, monkeypatch) -> None:
    """P′-4c option-low：能力位齐全 ⇒ 两桶 POST，且两层都就绪才孵化。

    判据是行为面：①两桶 kind 顺序 = option → option-low；②option 层 POST 那一刻
    fetch 还是 0（低层 reuse 的节点不得提前孵化）；③真 fetch 了 2 局；④不进本机腿。
    """
    h = Harness(
        tmp_path,
        monkeypatch,
        games=2,
        nodes=[node_row("n1"), node_row("n2")],
        ping_fn=lambda *a, **k: {**GOOD_PING, "optionLowRolloutSupport": True},
    )
    _option_low_harness(h)
    _dispatch(
        h.mp,
        run_rollout=lambda *a, **k: (_ for _ in ()).throw(
            AssertionError("capable 节点存在时不得整轮回本机")
        ),
    )

    specs: list = []

    def fetch(spec, **_kw):
        specs.append(spec)
        m = h.manifest()
        m["wver"] = spec.wver
        m["option_wver"] = spec.option_wver
        return m, {}

    h.run(fetch)

    assert [kind for kind, _ in h.post_log] == ["option", "option-low"], h.post_log
    assert h.post_log[0][1] == 0, "option 层 POST 前不得孵化任何采样线程"
    # 竞速副本可能多取一次（同 pair 的 dup 会被 dedup 丢弃），判据是任务真的带了两层。
    assert len(specs) >= 2, specs
    assert all(s.kind == "option-low" and s.option_wver for s in specs), specs


def test_option_low_no_capable_node_falls_back_loudly(tmp_path, monkeypatch) -> None:
    """全池缺 optionLowRolloutSupport ⇒ 本机兜底，但日志必须响亮（不静默）。"""
    h = Harness(tmp_path, monkeypatch, games=2)
    _option_low_harness(h)
    seen: dict = {}

    def fake_local(bun, rl_path, traj_dir, pairs, args):
        seen["pairs"] = list(pairs)
        return {"games": len(pairs)}

    _dispatch(h.mp, run_rollout=fake_local)

    def fetch(*_a, **_kw):
        raise AssertionError("无 capable 节点时不得向 pool 派发")

    report = h.run(fetch)

    assert seen["pairs"] == [(2000, 1), (2000, 2)], seen
    assert report == {"games": 2}
    assert any(m.startswith("[dist] option-low: no capable node") for m in h.logs), h.logs


def test_option_low_option_layer_failure_blocks_spawn(tmp_path, monkeypatch) -> None:
    """option 层 POST 失败 ⇒ 该节点本轮不孵化（低层即使就绪也不够）。"""
    h = Harness(
        tmp_path,
        monkeypatch,
        games=1,
        ping_fn=lambda *a, **k: {**GOOD_PING, "optionLowRolloutSupport": True},
    )
    _option_low_harness(h)
    h.cfg["policy"]["queueWindowSec"] = 0.3
    # 关 rescan：否则 0.05s 后它会把“未孵化”节点当新节点重新握手（那条腿有自己的两层
    # POST 语义，本用例只钉 _push_need 的阻断）。
    h.cfg["policy"]["recoverPingSec"] = 0

    def fake_post(nodes, iter_id, wver, weights_bytes, timeout, kind="rollout", hooks=None):
        h.post_log.append((kind, h.fetch_n[0]))
        return [] if kind == "option" else list(nodes)

    _qworker(h.mp, post_weights_parallel=fake_post)

    def fetch(*_a, **_kw):
        raise AssertionError("缺 option 层的节点不得孵化")

    report = h.run(fetch)

    assert [kind for kind, _ in h.post_log] == ["option"], h.post_log
    assert h.fetch_n[0] == 0, (h.logs, h.post_log)
    assert report["missing"] == [[2000, 1]]

