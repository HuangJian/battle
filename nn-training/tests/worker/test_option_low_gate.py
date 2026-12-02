"""option_low_gate —— option-low G3 闭环的纯判定与台账行（2026-12-01）。

训练侧语义不在本文件：这里只钉「哨兵/全量/坍塌怎么判、eval_summary 行长什么样」。
真实评估由 `tools/sim/eval-option-low-gate.ts --pass-mode g3` 跑（TS 单测在
`tests/sim/eval-option-low-gate.test.ts`）。
"""

from __future__ import annotations

import json
import sys
from dataclasses import replace
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from worker import option_low_gate as g


def _out(
    kind: str = "sentinel",
    lcb: float = 1.0,
    wr: float = 0.5,
    it: int = 3,
    games: int = 140,
) -> g.GateOutcome:
    return g.GateOutcome(
        it=it,
        kind=kind,
        games=games,
        low_wins=int(games * wr),
        low_win_rate=wr,
        exec_win_rate=0.5,
        delta_pp=lcb,
        lcb_pp=lcb,
        mcnemar_p=0.01,
        sec=0.0,
        wver="abcd" * 4,
    )


def test_sentinel_pass_streak_and_full_pass_stops() -> None:
    s, c, stop = g.decide(_out(lcb=0.5), 0, 0, None)
    assert (s, c, stop) == (1, 0, None)
    s, c, stop = g.decide(_out(lcb=0.5), 1, 0, None)
    assert (s, c, stop) == (2, 0, None)
    assert g.SENTINEL_PASS_STREAK == 2  # 调用方在 streak>=2 时选 full
    s, c, stop = g.decide(_out(kind="full", lcb=0.3, games=700), 2, 0, None)
    assert s == 0
    assert stop is not None and stop[0] == "option_low_g3_pass"


def test_sentinel_fail_resets_streak() -> None:
    s, c, stop = g.decide(_out(lcb=-0.2), 1, 0, None)
    assert (s, c, stop) == (0, 0, None)


def test_collapse_winrate_or_entropy_twice_stops() -> None:
    _, c, stop = g.decide(_out(wr=0.3), 0, 0, None)
    assert c == 1 and stop is None
    _, c, stop = g.decide(_out(wr=0.3), 0, 1, None)
    assert c == 2 and stop is not None and stop[0] == "option_low_collapse"
    # μ 熵单独也能记一个坍塌点（0.99 → 坍塌前的 B 腿现场）。
    _, c, stop = g.decide(_out(wr=0.6), 0, 0, 1.2)
    assert c == 1 and stop is None
    # 恢复健康则清零。
    _, c, stop = g.decide(_out(wr=0.6), 0, 1, 0.2)
    assert c == 0


def test_full_fail_returns_to_sentinel_without_stop() -> None:
    s, c, stop = g.decide(_out(kind="full", lcb=-0.1, games=700), 2, 0, None)
    assert s == 0 and stop is None


def test_summary_row_is_dashboard_compatible() -> None:
    row = g.summary_row(_out(kind="full", lcb=1.5, games=700), course_fp="fp", entropy=0.2)
    assert row["event"] == "eval_summary"
    assert row["iter"] == 3 and row["games"] == 700
    assert row["wins"] == row["clears"]
    assert row["lcbPp"] == 1.5 and row["gate"] == "G3-option-low"
    assert row["gateKind"] == "full"
    assert row["course_fp"] == "fp"
    assert row["winRate"] == 0.5


def test_paired_lcb_pp_matches_ts_vectors() -> None:
    assert g.paired_lcb_pp([]) == {"meanPp": 0.0, "sePp": 0.0, "lcbPp": 0.0}
    one = g.paired_lcb_pp([1])
    assert one == {"meanPp": 100.0, "sePp": 0.0, "lcbPp": 100.0}
    stats = g.paired_lcb_pp([1, 0, -1])
    assert stats["meanPp"] == 0.0
    assert abs(stats["sePp"] - 57.73502691896258) < 1e-9
    assert abs(stats["lcbPp"] - (-113.16065276116666)) < 1e-9


def test_mcnemar_exact_matches_ts_vectors() -> None:
    assert g.mcnemar_exact(0, 0) == 1.0
    assert abs(g.mcnemar_exact(5, 0) - 0.0625) < 1e-12
    assert abs(g.mcnemar_exact(4, 0) - 0.125) < 1e-12
    assert g.mcnemar_exact(2, 2) == 1.0  # 两侧和 >1 ⇒ cap（与 TS 同式）


def _cluster_spec(tmp_path: Path, *, games: int = 2) -> g.ClusterGateSpec:
    return g.ClusterGateSpec(
        it=3,
        kind="sentinel",
        iter_id="run.3",
        course_fp="fp",
        stages=(2000,),
        stage_jsons=('{"name":"s"}',),
        seed0=100,
        games_per_stage=games,
        difficulty="hard",
        max_ticks=100,
        lives=3,
        player_level=2,
        low_weights_bytes=b"low",
        low_wver="a" * 64,
        option_weights_bytes=b"opt",
        option_wver="b" * 64,
        cfg={"nodes": []},
        local_bun="",
        out_dir=tmp_path / "gate",
        timeout_sec=1.0,
        log=lambda _s: None,
    )


def _arm(win: bool) -> dict:
    return {
        "outcome": "stage_clear" if win else "timeout",
        "win": win,
        "ticks": 10,
        "kills": 1,
        "playerHits": 0,
        "playerDamageTaken": 1,
        "playerShots": 2,
        "score": 3,
        "slotWindows": [],
    }


def _row(spec: g.ClusterGateSpec, stage: int, seed: int, *, low: bool, ex: bool) -> dict:
    return {
        "id": 0,
        "stageId": stage,
        "stageName": "s",
        "seed": seed,
        "exec": _arm(ex),
        "low": _arm(low),
    }


def _hooks(spec: g.ClusterGateSpec, fetch, *, post=None, capable=None, slots=2):
    node = {"id": "n1", "url": "http://n1", "key": "k"}
    return g.ClusterGateHooks(
        capable_nodes=capable or (lambda _s: [(node, {"concurrency": 4, "inflight": 0})]),
        post_layers=post or (lambda _nodes, _s: [node]),
        fetch_row=fetch,
        slot_cap=lambda _c, _i: slots,
    )


def test_run_cluster_aggregates_pairing(tmp_path) -> None:
    spec = _cluster_spec(tmp_path)
    seen: list[tuple[int, int]] = []

    def fake_fetch(_node, sp, *, stage, seed, stage_json):
        seen.append((stage, seed))
        return _row(sp, stage, seed, low=seed % 2 == 0, ex=False)

    out = g.run_cluster(spec, _hooks(spec, fake_fetch))
    assert out is not None
    assert out.games == 2 and out.low_wins == 1
    assert out.delta_pp == 50.0
    assert len(out.game_rows) == 2
    assert seen == [(2000, 100), (2000, 101)]
    assert (spec.out_dir / "summary.json").is_file()
    assert (spec.out_dir / "rows.jsonl").is_file()


def test_run_cluster_no_capable_node_returns_none(tmp_path) -> None:
    spec = _cluster_spec(tmp_path)
    hooks = _hooks(spec, lambda *_a, **_k: {}, capable=lambda _s: [])
    assert g.run_cluster(spec, hooks) is None


def test_run_cluster_missing_row_returns_none(tmp_path) -> None:
    spec = _cluster_spec(tmp_path)

    def fake_fetch(_node, sp, *, stage, seed, stage_json):
        if seed % 2:
            raise ValueError("bad row")
        return _row(sp, stage, seed, low=True, ex=False)

    assert g.run_cluster(spec, _hooks(spec, fake_fetch)) is None


def test_run_cluster_retries_409_then_succeeds(tmp_path) -> None:
    spec = _cluster_spec(tmp_path, games=1)
    posts: list[int] = []

    def _post(_nodes, _s):
        posts.append(1)
        return [{"id": "n1", "url": "http://n1", "key": "k"}]

    calls = {"n": 0}

    def fake_fetch(_node, sp, *, stage, seed, stage_json):
        calls["n"] += 1
        if calls["n"] == 1:
            raise g.distribution.DistError(409, "weights not cached")
        return _row(sp, stage, seed, low=True, ex=False)

    out = g.run_cluster(spec, _hooks(spec, fake_fetch, post=_post))
    assert out is not None and out.games == 1
    assert len(posts) == 2  # 初次 + 409 自愈重发


def test_run_cluster_bad_row_is_not_judged(tmp_path) -> None:
    spec = _cluster_spec(tmp_path, games=1)

    def fake_fetch(*_a, **_k):
        raise ValueError("manifest wver mismatch")

    assert g.run_cluster(spec, _hooks(spec, fake_fetch)) is None


def test_capable_nodes_filters_by_self_reported_hash(tmp_path) -> None:
    """参考 codeHash 必须取 self 自报（与 rollout/eval 同口径），不是本机现算。"""
    nodes = [
        {"id": "n1", "url": "http://n1", "authKey": "k"},
        {"id": "n2", "url": "http://n2", "authKey": "k"},
    ]
    spec = replace(_cluster_spec(tmp_path), cfg={"nodes": nodes}, local_bun="1.2.3")
    seen: dict[str, object] = {}

    def _probe(_nodes, **_kw):
        return [
            {
                "codeHash": "selfhash",
                "evalSupport": True,
                "optionLowGateSupport": True,
                "stageJsonSupport": True,
                "bunVersion": "1.2.3",
            },
            {
                "codeHash": "stalehash",
                "evalSupport": True,
                "optionLowGateSupport": True,
                "stageJsonSupport": True,
                "bunVersion": "1.2.3",
            },
        ]

    def _resolve(_cfg_nodes, probes):
        seen["ids"] = [nid for nid, _ping in probes]
        return "selfhash"

    out = g._capable_nodes(spec, probe=_probe, resolve_hash=_resolve)
    assert [g.node_id(nd) for nd, _ping in out] == ["n1"]
    assert seen["ids"] == ["n1", "n2"]


def test_run_cluster_fatal_http_does_not_retry(tmp_path) -> None:
    """400 是协议错：立即停派，不得把同一个错按行重试 3 次（700 行 = 2100 次）。"""
    spec = _cluster_spec(tmp_path, games=2)
    calls = {"n": 0}

    def fake_fetch(*_a, **_k):
        calls["n"] += 1
        raise g.distribution.DistError(400, "bad request")

    assert g.run_cluster(spec, _hooks(spec, fake_fetch, slots=1)) is None
    assert calls["n"] == 1


def test_run_cluster_budget_exhausted_skips_fetch(tmp_path) -> None:
    """整批预算为 0 ⇒ 一局都不派、不判决（而不是把训练轮挂死在节点上）。"""
    spec = replace(_cluster_spec(tmp_path, games=1), budget_sec=0.0)
    calls = {"n": 0}

    def fake_fetch(*_a, **_k):
        calls["n"] += 1
        return _row(spec, 2000, 100, low=True, ex=False)

    assert g.run_cluster(spec, _hooks(spec, fake_fetch)) is None
    assert calls["n"] == 0


def test_run_cluster_rounds_like_ts_summary(tmp_path) -> None:
    """统计按 TS `summary.json` 精度落账（胜率 4 位 / LCB 2 位），两条腿判决不分叉。"""
    spec = _cluster_spec(tmp_path, games=3)

    def fake_fetch(_node, sp, *, stage, seed, stage_json):
        return _row(sp, stage, seed, low=seed != 102, ex=False)

    out = g.run_cluster(spec, _hooks(spec, fake_fetch))
    assert out is not None
    assert out.low_win_rate == 0.6667
    assert out.lcb_pp == 1.33


def test_run_cluster_no_free_slot_returns_none_by_default(tmp_path) -> None:
    """旧语义（默认）：全节点被 rollout 占满 ⇒ None，调用方 fallback 本机。"""
    spec = _cluster_spec(tmp_path)
    hooks = _hooks(spec, lambda *_a, **_k: {}, slots=0)
    assert g.run_cluster(spec, hooks) is None


def test_run_cluster_no_free_slot_defers_when_asked(tmp_path) -> None:
    """异步门禁：全节点占满 ⇒ `GateDeferredError`（不 fallback，等下一轮）。"""
    spec = replace(_cluster_spec(tmp_path), defer_when_cluster_unavailable=True)
    hooks = _hooks(spec, lambda *_a, **_k: {}, slots=0)
    with pytest.raises(g.GateDeferredError):
        g.run_cluster(spec, hooks)


def test_run_cluster_no_capable_node_does_not_steal_local_cpu(tmp_path) -> None:
    """登记了节点却零 capable ⇒ defer，**不许**本机兜底（2026-12-02 两腿：每点 140 局抢 92 核）。

    判据必须是 `cfg.nodes` 非空：那是「有集群可等」的唯一证据，capable 为空正是要区分的
    两种情形之一（配置不符 vs 单机腿）。
    """
    spec = replace(
        _cluster_spec(tmp_path),
        cfg={"nodes": [{"id": "n1", "url": "http://n1", "key": "k"}]},
        defer_when_cluster_unavailable=True,
    )
    hooks = _hooks(spec, lambda *_a, **_k: {}, capable=lambda _s: [])
    with pytest.raises(g.GateDeferredError):
        g.run_cluster(spec, hooks)


def test_run_cluster_no_capable_node_still_falls_back_on_single_machine(tmp_path) -> None:
    """单机腿（cfg 无节点）：零 capable 是本机唯一出路 ⇒ 仍返回 None 让调用方本机跑。

    这条与上一条是一对：只把「有集群可等」的情形改成 defer，不能顺手把单机腿也 defer 掉
    （那会让所有本机 run 的 G3 永不出读数）。
    """
    spec = replace(_cluster_spec(tmp_path), defer_when_cluster_unavailable=True)  # cfg.nodes = []
    hooks = _hooks(spec, lambda *_a, **_k: {}, capable=lambda _s: [])
    assert g.run_cluster(spec, hooks) is None


def test_run_cluster_unposted_weights_defer_on_cluster(tmp_path) -> None:
    """两层权重一个都没铺上 + 有集群可等 ⇒ defer（不是「集群没空」，也不是本机的活）。"""
    spec = replace(
        _cluster_spec(tmp_path),
        cfg={"nodes": [{"id": "n1", "url": "http://n1", "key": "k"}]},
        defer_when_cluster_unavailable=True,
    )
    hooks = _hooks(spec, lambda *_a, **_k: {}, post=lambda _n, _s: [])
    with pytest.raises(g.GateDeferredError):
        g.run_cluster(spec, hooks)


def test_run_cluster_fills_only_missing_rows(tmp_path) -> None:
    """集群缺行 ⇒ 本机**只补缺**（2026-12-02：全量重跑 140 行让评估点 17 分钟）。"""
    base = _cluster_spec(tmp_path, games=2)
    asked: list[tuple[int, int]] = []

    def fake_fetch(_node, sp, *, stage, seed, stage_json):
        if seed % 2:
            raise ValueError("bad row")
        return _row(sp, stage, seed, low=True, ex=False)

    def fill(missing):
        asked.extend(missing)
        return [_row(base, stage, seed, low=False, ex=True) for stage, seed in missing]

    spec = replace(base, fill_missing=fill)
    out = g.run_cluster(spec, _hooks(spec, fake_fetch))
    assert out is not None and out.games == 2
    assert asked == [(2000, 101)], "只许补缺，不许要全量面板"
    assert out.nodes == {"local": 1, "n1": 1}
    summary = json.loads((spec.out_dir / "summary.json").read_text(encoding="utf-8"))
    assert summary["nodes"] == {"local": 1, "n1": 1}, "summary.json 的 nodes 必须与账本同源"


def test_run_cluster_fill_incomplete_still_returns_none(tmp_path) -> None:
    """补缺也补不齐 ⇒ 仍不判决（下一评估点重试），不许拿缺行面板算 LCB。"""
    base = _cluster_spec(tmp_path, games=2)

    def fake_fetch(*_a, **_k):
        raise ValueError("bad row")

    spec = replace(base, fill_missing=lambda _missing: [])
    assert g.run_cluster(spec, _hooks(spec, fake_fetch)) is None


def test_run_cluster_busy_does_not_burn_attempts(tmp_path) -> None:
    """503 busy 是背压不是失败：退避重排、不计 3 次上限（旧实现 3 次就永久丢行）。"""
    spec = replace(_cluster_spec(tmp_path, games=2), busy_backoff_sec=0.0)
    hits: dict[tuple[int, int], int] = {}

    def fake_fetch(_node, sp, *, stage, seed, stage_json):
        k = (stage, seed)
        hits[k] = hits.get(k, 0) + 1
        if hits[k] <= 5:
            raise g.distribution.DistError(503, "busy", transient=True)
        return _row(sp, stage, seed, low=True, ex=False)

    out = g.run_cluster(spec, _hooks(spec, fake_fetch))
    assert out is not None and out.games == 2, "busy 超过 3 次仍应继续重试到成功"
    assert all(v == 6 for v in hits.values())


def test_summary_row_carries_real_node_sources(tmp_path) -> None:
    """账本的 nodes 必须是真实来源（节点 id / local），不是空对象。"""
    out = replace(_out(), nodes={"n1": 100, "local": 40})
    row = g.summary_row(out, course_fp="fp", entropy=0.2)
    assert row["nodes"] == {"n1": 100, "local": 40}


def test_capable_nodes_rejects_old_agent_when_alpha_off_default(tmp_path) -> None:
    """α≠0.5 时旧 agent 必须被拒：它把 0.5 硬编码进 argv，会静默产出别的一档的读数。"""
    nodes = [{"id": "n1", "url": "http://n1", "authKey": "k"}]
    spec = replace(
        _cluster_spec(tmp_path),
        cfg={"nodes": nodes},
        local_bun="",
        alpha=0.25,
    )

    def _probe(_nodes, **_kw):
        return [
            {
                "codeHash": "h",
                "evalSupport": True,
                "optionLowGateSupport": True,
                "stageJsonSupport": True,
                "bunVersion": "1.2.3",
            }
        ]

    assert g._capable_nodes(spec, probe=_probe, resolve_hash=lambda *_: "h") == []
    supports = replace(spec, alpha=0.5)
    assert len(g._capable_nodes(supports, probe=_probe, resolve_hash=lambda *_: "h")) == 1


def test_row_task_spec_sends_option_alpha_only_off_default(tmp_path) -> None:
    """α 偏离历史口径才进查询参数（0.5 = 缺省 ⇒ 旧 URL 逐字节不变）。"""
    base = _cluster_spec(tmp_path)
    node = {"url": "http://n1", "authKey": "k"}
    default = g.row_task_spec(node, base, stage=2000, seed=1, stage_json='{"name":"s"}')
    assert default.option_alpha is None
    off = g.row_task_spec(
        node, replace(base, alpha=0.25), stage=2000, seed=1, stage_json='{"name":"s"}'
    )
    assert off.option_alpha == 0.25
    assert off.option_wver == base.option_wver
