"""test_dist_weights.py — 权重下发 kept 短路径 + 并行 POST 回归（2026-09-19）。

背景：x20-rebirth it19 rollout 208s 复盘——串行 6 节点 POST ~50s + 补波 kept 仍整包
上传。本文件钉死：
  ① 探针命中 → 不发 body、直接 kept；
  ② 探针 404（旧 agent）→ 完整 POST，语义不变；
  ③ 探针报未缓存 → 完整 POST；
  ④ post_weights_parallel 并行收集、失败排除、顺序稳定。
"""

from __future__ import annotations

import gzip
import json
import re
import threading
import time
from urllib.error import URLError

import pytest

import common.distribution
import common.weights_client


def _set(monkeypatch, target, **over) -> None:
    """按名批量换模块属性（P0-8 第一百零四刀）。

    本文件的 patch 面只有 `node_request` 与 `post_weights` 两个公开注入点，
    散写只是把 G21 存量撑大。
    """
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


@pytest.fixture(autouse=True)
def _reset_weights_push_cache():
    common.distribution.weights_push_cache_reset()
    yield
    common.distribution.weights_push_cache_reset()


class _Call:
    def __init__(self, method: str, url: str, headers: dict, data: bytes | None):
        self.method = method
        self.url = url
        self.headers = headers
        self.data = data


def _make_request_stub(script: list[tuple[int, bytes]], calls: list[_Call]):
    """按序回放 (status, body)；记录每次 node_request 的入参。"""

    def _request(url, auth_key, timeout, data=None, headers=None, method=None):
        calls.append(
            _Call(method or ("POST" if data is not None else "GET"), url, headers or {}, data)
        )
        if not script:
            raise AssertionError(f"unexpected extra request: {method} {url}")
        status, body = script.pop(0)
        return status, body

    return _request


def test_probe_hit_skips_body(monkeypatch) -> None:
    calls: list[_Call] = []
    script = [(200, json.dumps({"ok": True, "cached": True}).encode())]
    _set(monkeypatch, common.distribution, node_request=_make_request_stub(script, calls))

    mode = common.weights_client.post_weights(
        common.weights_client.PostWeightsSpec(
            url="http://node",
            auth_key="tok",
            iter_id="run.19",
            sha="a" * 64,
            weights_bytes=b'{"w":1}',
            kind="rollout",
        )
    )
    assert mode == "kept"
    assert len(calls) == 1
    assert calls[0].method == "GET"
    assert calls[0].url.endswith("/v1/weights/cached")
    assert calls[0].data is None
    assert calls[0].headers.get("X-Weights-Sha256") == "a" * 64
    assert calls[0].headers.get("X-Kind") == "rollout"
    assert not script, "探针命中后不得再发 POST body"


def test_probe_unsupported_falls_back_to_full_post(monkeypatch) -> None:
    """旧 agent 无 /v1/weights/cached → 404 → 完整 gzip POST，返回 kept/purged。"""
    calls: list[_Call] = []
    weights = b'{"w":2}'
    sha = "b" * 64
    script = [
        (404, b'{"error":"not found"}'),
        (204, b""),  # agent: 同 sha 幂等 kept（204 无 body）
    ]
    _set(monkeypatch, common.distribution, node_request=_make_request_stub(script, calls))

    mode = common.weights_client.post_weights(
        common.weights_client.PostWeightsSpec(
            url="http://node", auth_key="tok", iter_id="run.19", sha=sha, weights_bytes=weights
        )
    )
    assert mode == "kept"
    assert len(calls) == 2
    assert calls[0].method == "GET"
    assert calls[1].method == "POST"
    assert calls[1].url.endswith("/v1/weights")
    assert calls[1].data is not None
    body = calls[1].data
    assert body is not None
    assert gzip.decompress(body) == weights
    assert calls[1].headers.get("X-Weights-Sha256") == sha
    assert calls[1].headers.get("Content-Encoding") == "gzip"


def test_probe_uncached_full_post_purged(monkeypatch) -> None:
    calls: list[_Call] = []
    script = [
        (200, json.dumps({"ok": True, "cached": False}).encode()),
        (200, json.dumps({"ok": True, "cache": "purged"}).encode()),
    ]
    _set(monkeypatch, common.distribution, node_request=_make_request_stub(script, calls))

    mode = common.weights_client.post_weights(
        common.weights_client.PostWeightsSpec(
            url="http://node", auth_key="tok", iter_id="run.19", sha="c" * 64, weights_bytes=b"{}"
        )
    )
    assert mode == "purged"
    assert len(calls) == 2
    assert calls[1].method == "POST"
    body = calls[1].data
    assert body is not None
    assert gzip.decompress(body) == b"{}"


def test_probe_network_error_falls_back(monkeypatch) -> None:
    calls: list[_Call] = []

    def _request(url, auth_key, timeout, data=None, headers=None, method=None):
        calls.append(_Call(method or "?", url, headers or {}, data))
        if url.endswith("/v1/weights/cached"):
            raise OSError("connection reset")
        return 200, json.dumps({"cache": "purged"}).encode()

    _set(monkeypatch, common.distribution, node_request=_request)
    mode = common.weights_client.post_weights(
        common.weights_client.PostWeightsSpec(
            url="http://node", auth_key="tok", iter_id="run.19", sha="d" * 64, weights_bytes=b"x"
        )
    )
    assert mode == "purged"
    assert [c.method for c in calls] == ["GET", "POST"]


def test_probe_weights_cached_shapes(monkeypatch) -> None:
    def _ok(url, auth_key, timeout, data=None, headers=None, method=None):
        return 200, json.dumps({"cached": True}).encode()

    _set(monkeypatch, common.distribution, node_request=_ok)
    assert common.weights_client.probe_weights_cached("http://n", "k", "e" * 64) is True
    assert common.weights_client.probe_weights_cached("http://n", "k", "") is None

    def _boom(url, auth_key, timeout, data=None, headers=None, method=None):
        raise TimeoutError("t")

    _set(monkeypatch, common.distribution, node_request=_boom)
    assert common.weights_client.probe_weights_cached("http://n", "k", "e" * 64) is None


def test_post_weights_parallel_order_and_failures(monkeypatch) -> None:
    nodes = [
        {"id": "self", "url": "http://self", "key": "k1", "c": 8},
        {"id": "mac", "url": "http://mac", "authKey": "k2", "c": 8},
        {"id": "a97", "url": "http://a97", "key": "k3", "c": 7},
    ]
    seen: list[str] = []
    logs: list[str] = []

    def fake_post(spec):
        seen.append(spec.url)
        if "mac" in spec.url:
            raise common.distribution.DistError(503, "busy")
        return "kept" if "self" in spec.url else "purged"

    _set(monkeypatch, common.weights_client, post_weights=fake_post)
    alive = common.weights_client.post_weights_parallel(
        nodes,
        "run.19",
        "w" * 64,
        b"{}",
        timeout=5.0,
        kind="rollout",
        hooks=common.weights_client.PushHooks(log=logs.append),
    )
    assert [n["id"] for n in alive] == ["self", "a97"]  # 入参顺序
    assert sorted(seen) == ["http://a97", "http://mac", "http://self"]
    # 日志按完成顺序（as_completed）；内容点名成功/失败 + **逐节点耗时**（用户 2026-09-19：
    # 「权重传输完毕」与「结果返回」都要可判读，否则看不清阶段墙钟）。
    joined = "\n".join(logs)
    assert "weights[rollout] -> self (kept," in joined
    assert "weights POST to mac failed" in joined and "excluded" in joined
    assert "weights[rollout] -> a97 (purged," in joined
    # 阶段总计（分发起点）：ready on N/M + 总墙钟 + sha 前 12 位
    assert "ready on 2/3 nodes" in joined and "sha wwwwwwwwwwww" in joined


def test_post_weights_parallel_timings_come_from_the_injected_clock(monkeypatch) -> None:
    """§P1-6 的 clock 半边：阶段计时读的是 `Runtime(monotonic=)`，不是模块里的 `time`。

    判据刻意用**确定的数字**（注入 4 个 tick）而不是「日志里有 `0.xs`」—— 后者在任何人把计时
    换回 `time.monotonic()` 之后照样绿，而这道接缝存在的理由正是「这段时长能被固定下来」。
    """
    nodes = [{"id": "self", "url": "http://self", "key": "k", "c": 8}]
    logs: list[str] = []

    def fake_post(spec):
        return "kept"

    # 单节点 ⇒ 四个读数全在主线程、顺序确定：t0 / 提交 / 完成 / 收尾。
    ticks = iter([100.0, 100.5, 101.0, 102.5])
    _set(monkeypatch, common.weights_client, post_weights=fake_post)
    alive = common.weights_client.post_weights_parallel(
        nodes,
        "run.1",
        "w" * 64,
        b"{}",
        timeout=5.0,
        hooks=common.weights_client.PushHooks(log=logs.append, monotonic=lambda: next(ticks)),
    )
    assert [n["id"] for n in alive] == ["self"]
    # 判据是**数值**（不是子串）：两条行里的秒数必须恰好是注入时钟给的差
    # （逐节点 101.0-100.5=0.5s，阶段总计 102.5-100.0=2.5s）。
    got = [float(x) for line in logs for x in re.findall(r"(\d+\.\d+)s", line)]
    assert got == [0.5, 2.5], (got, logs)


def test_post_weights_parallel_excludes_node_on_raw_socket_error(monkeypatch) -> None:
    """单节点的裸 socket 异常（URLError / 10054）只剔除该节点，不得炸掉整批。

    2026-11-02 z4-polish it5 现场：kaggle 的权重 POST 抛 WinError 10054，而
    `_push` 只捕 `DistError` ⇒ 异常穿过 `fut.result()` 直接终止整轮 800 局 eval
    （0 局派出、无 summary）。「失败节点记日志后排除」对 OSError 同样成立。
    """
    nodes = [
        {"id": "self", "url": "http://self", "key": "k1"},
        {"id": "kaggle", "url": "http://kaggle", "key": "k2"},
        {"id": "a97", "url": "http://a97", "key": "k3"},
    ]
    logs: list[str] = []

    def fake_post(spec):
        if "kaggle" in spec.url:
            raise URLError(ConnectionResetError(10054, "forcibly closed by the remote host"))
        return "purged"

    _set(monkeypatch, common.weights_client, post_weights=fake_post)
    alive = common.weights_client.post_weights_parallel(
        nodes,
        "run.19",
        "w" * 64,
        b"{}",
        timeout=5.0,
        kind="eval",
        hooks=common.weights_client.PushHooks(log=logs.append),
    )
    assert [n["id"] for n in alive] == ["self", "a97"]
    # 「就绪 2/3」由上面的 alive 行为面覆盖；文本只钉操作员归因：为什么剔的是 kaggle。
    joined = "\n".join(logs)
    assert "weights POST to kaggle failed" in joined and "excluded" in joined


def test_post_weights_parallel_empty(monkeypatch) -> None:
    def fail(*a, **k):
        raise AssertionError("must not call post_weights on empty node list")

    _set(monkeypatch, common.weights_client, post_weights=fail)
    assert common.weights_client.post_weights_parallel([], "r", "s", b"", timeout=1.0) == []


def test_weights_push_cache_reuse_partition_and_forget(monkeypatch) -> None:
    """volume 同 it 补波：首波成功节点进 reuse，不再 POST；forget 后回到 need。"""
    common.distribution.weights_push_cache_reset()
    calls: list[str] = []

    def fake_post(spec):
        calls.append(spec.url)
        return "purged"

    _set(monkeypatch, common.weights_client, post_weights=fake_post)
    nodes = [
        {"id": "self", "url": "http://self", "key": "k"},
        {"id": "mac", "url": "http://mac", "key": "k"},
    ]
    wver = "a" * 64
    # 初波：全部 need
    reuse, need = common.distribution.partition_weights_nodes(nodes, wver)
    assert reuse == [] and need == nodes
    alive = common.weights_client.post_weights_parallel(nodes, "r.1", wver, b"{}", timeout=5.0)
    assert [n["id"] for n in alive] == ["self", "mac"]
    assert common.distribution.weights_already_pushed(wver, "self")
    assert common.distribution.weights_already_pushed(wver, "mac")
    # 补波：全部 reuse → 调用方跳过 POST
    reuse, need = common.distribution.partition_weights_nodes(nodes, wver)
    assert [n["id"] for n in reuse] == ["self", "mac"]
    assert need == []
    # 新 wver（PPO 更新后）→ 全量重发
    wver2 = "b" * 64
    reuse, need = common.distribution.partition_weights_nodes(nodes, wver2)
    assert reuse == [] and need == nodes
    # ping/codeHash exclude → forget → 该节点回到 need
    common.distribution.forget_weights_node("mac")
    reuse, need = common.distribution.partition_weights_nodes(nodes, wver)
    assert [n["id"] for n in reuse] == ["self"]
    assert [n["id"] for n in need] == ["mac"]
    common.distribution.weights_push_cache_reset()


def test_post_weights_parallel_notes_cache(monkeypatch) -> None:
    common.distribution.weights_push_cache_reset()

    def fake_post(spec):
        if "bad" in spec.url:
            raise common.distribution.DistError(500, "x")
        return "kept"

    _set(monkeypatch, common.weights_client, post_weights=fake_post)
    nodes = [
        {"id": "ok", "url": "http://ok", "key": "k"},
        {"id": "bad", "url": "http://bad", "key": "k"},
    ]
    wver = "c" * 64
    alive = common.weights_client.post_weights_parallel(nodes, "r", wver, b"x", timeout=5.0)
    assert [n["id"] for n in alive] == ["ok"]
    assert common.distribution.weights_already_pushed(wver, "ok")
    assert not common.distribution.weights_already_pushed(wver, "bad")
    common.distribution.weights_push_cache_reset()


def test_post_weights_parallel_on_alive_fires_per_success(monkeypatch) -> None:
    """边分发边开采：每个成功节点立刻回调，不必等全部 POST 结束；两台成功节点**同时在飞**。

    并行判据用**屏障**，不用墙钟（2026-11-01，§90 口径）：旧实现只弯了「总墙钟 < 0.4s」——
    但只有 slow 节点在 sleep，串行实现也只花 0.15s ⇒ 那条断言几乎恒真（伪绿），而且满载下
    反而会红。现在两台成功节点必须同时进入 POST 才可能一起通过：串行实现里第一台永远等不到
    同伴 ⇒ BrokenBarrierError 响亮地红。
    """
    common.distribution.weights_push_cache_reset()
    spawned: list[str] = []
    order: list[str] = []
    together = threading.Barrier(2, timeout=10.0)

    def fake_post(spec):
        order.append(f"post:{spec.url.rsplit('/', 1)[-1]}")
        if "fail" not in spec.url:
            together.wait()
        if "slow" in spec.url:
            # sleep-ok: 夹具模拟的工作量：慢节点收权重的那一段耗时
            time.sleep(0.15)
        if "fail" in spec.url:
            raise common.distribution.DistError(500, "x")
        return "purged"

    _set(monkeypatch, common.weights_client, post_weights=fake_post)
    nodes = [
        {"id": "fast", "url": "http://fast", "key": "k", "c": 1},
        {"id": "slow", "url": "http://slow", "key": "k", "c": 1},
        {"id": "fail", "url": "http://fail", "key": "k", "c": 1},
    ]
    alive = common.weights_client.post_weights_parallel(
        nodes,
        "r",
        "d" * 64,
        b"x",
        timeout=5.0,
        hooks=common.weights_client.PushHooks(on_alive=lambda nd: spawned.append(nd["id"])),
    )
    assert sorted(spawned) == ["fast", "slow"]
    assert "fail" not in spawned
    assert [n["id"] for n in alive] == ["fast", "slow"]
    # 屏障已在 fake_post 里判过并行：两台都进了 POST 才可能走到这里（没有墙钟阈值）。
    assert not together.broken
    common.distribution.weights_push_cache_reset()


def test_rollout_collect_sec_user_caliber_2026_09_19() -> None:
    """用户口径：权重开始分发 → 样本齐可交 PPO。"""
    assert common.distribution.rollout_collect_sec(100.0, 145.0) == 45.0
    assert common.distribution.rollout_collect_sec(None, 10.0) is None
    assert common.distribution.rollout_collect_sec(10.0, None) is None
    # 含与采集重叠的分发墙钟：起点在分发开始，不是全节点 ready
    t_start, t_done_all, t_settle = 0.0, 50.0, 80.0
    assert common.distribution.rollout_collect_sec(t_start, t_settle) == 80.0
    assert common.distribution.rollout_collect_sec(t_done_all, t_settle) == 30.0  # 旧口径（作废）


def test_push_cache_is_keyed_by_kind() -> None:
    """B6：同 sha 的不同 kind 各记各的账——A 腿的 note 不得让 B 腿跳过 POST。

    节点按 kind 分桶（sampler-agent weightsByKindSha），而训练 rollout 与其干净评估
    用**同一个权重文件**（同 sha）。键不含 kind 时：先跑的那条腿 note 完，另一条腿的
    `partition_weights_nodes` 会把它判成 reuse 而跳过 POST ⇒ 该节点对另一条腿整轮
    409「wver not cached here」（脏缓存，与 A1 同类陷阱、方向相反）。
    """
    common.distribution.weights_push_cache_reset()
    node = {"id": "a97", "url": "http://a97.local"}

    common.distribution.note_weights_pushed("w1", "a97", kind="rollout")
    assert common.distribution.weights_already_pushed("w1", "a97", kind="rollout") is True
    assert common.distribution.weights_already_pushed("w1", "a97", kind="eval") is False
    # 缺省 kind = 'rollout'（既有调用方/旧行为逐字不变）
    assert common.distribution.weights_already_pushed("w1", "a97") is True

    reuse, need = common.distribution.partition_weights_nodes([node], "w1", kind="eval")
    assert (reuse, [nd["id"] for nd in need]) == ([], ["a97"])
    reuse_r, need_r = common.distribution.partition_weights_nodes([node], "w1", kind="rollout")
    assert ([nd["id"] for nd in reuse_r], need_r) == (["a97"], [])

    # 清节点 = 两条腿的账一起清（否则脏缓存会跨腿复用）
    common.distribution.forget_weights_node("a97")
    assert common.distribution.weights_already_pushed("w1", "a97", kind="rollout") is False
    assert common.distribution.weights_already_pushed("w1", "a97", kind="eval") is False
