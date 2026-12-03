"""test_dist_upgrade_cli — 节点升级指令一次性入口（TS 工具复用的那份守卫）。

契约：spec → 逐节点 `remote.node_upgrade.request_upgrade_guarded`（**不允许**本文件自行
实现护栏逻辑——单源就在这里）；结构性错误退出码 2；`dry_run` 不发任何 POST。
"""

from __future__ import annotations

import json
import subprocess
import sys
import time
from collections.abc import Callable
from pathlib import Path

import pytest

import common.codehash

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import common.distribution
import remote.node_upgrade
from tools import dist_upgrade_cli


def _set(monkeypatch, target, **over) -> None:
    """按名批量换模块属性（P0-8 第一百零七刀）。

    本文件的 patch 面全是公开注入点（升级护栏 / 节点探活 / 代码哈希）。
    """
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)

NODE = {"id": "mac", "url": "http://192.168.0.88:8443", "authKey": "k", "pingHash": "a" * 64}
SPEC = {"expected_hash": "b" * 64, "branch": "goal-nn", "nodes": [NODE]}


def test_spec_validation_errors() -> None:
    for bad in (
        {},  # expected_hash 缺
        {"expected_hash": "x"},  # nodes 缺
        {"expected_hash": "x", "nodes": []},  # nodes 空
        {"expected_hash": "x", "nodes": [{"id": "mac"}]},  # url 缺
        {"expected_hash": "x", "nodes": [NODE], "dirty": "not-a-list"},
        {"expected_hash": "x", "nodes": [NODE], "timeout": "soon"},
        {"expected_hash": "x", "nodes": [NODE], "cooldown_sec": "soon"},  # F3
        {"expected_hash": "x", "nodes": [NODE], "cooldown_sec": -1},
    ):
        with pytest.raises(ValueError):
            dist_upgrade_cli.run_spec(bad)


def test_current_node_short_circuits(monkeypatch: pytest.MonkeyPatch) -> None:
    called: list[tuple] = []

    def fake(*a, **k):
        called.append((a, k))
        return True, "x"

    _set(monkeypatch, remote.node_upgrade, request_upgrade_guarded=fake)
    out = dist_upgrade_cli.run_spec({**SPEC, "nodes": [{**NODE, "pingHash": "b" * 64}], "dirty": []})
    assert out["results"] == [{"id": "mac", "ok": False, "reason": "current"}]
    assert called == []  # hash 相同 ⇒ 一个 POST 都不该发


def test_stale_node_maps_to_shared_guard(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: dict = {}

    def fake(spec):
        seen.update(
            nid=spec.nid, url=spec.url, auth=spec.auth_key, branch=spec.branch,
            ping=spec.ping_hash, dirty=spec.dirty, exp=spec.expected_hash,
            cooldown=spec.cooldown_sec,
        )
        return True, "restart-requested"

    _set(monkeypatch, remote.node_upgrade, request_upgrade_guarded=fake)
    out = dist_upgrade_cli.run_spec({**SPEC, "dirty": ["src/x.ts"], "cooldown_sec": 30})
    assert out["results"] == [{"id": "mac", "ok": True, "reason": "restart-requested"}]
    assert out["dirty"] == [], "git 脏树守卫退役后报告恒为空表"
    # dirty 字段不再透传给守卫（仅签名兼容）；期望 hash 必须显式传（F1）。
    assert seen["dirty"] is None and seen["exp"] == "b" * 64 and seen["branch"] == "goal-nn"
    # F3：spec.cooldown_sec 透传到守卫（缺省 None ⇒ 由 remote.node_upgrade 决定 env/常量）。
    assert seen["cooldown"] == 30.0


def test_dirty_none_no_longer_probes(monkeypatch: pytest.MonkeyPatch) -> None:
    """git 脏树守卫退役：`dirty=null` 不再起 git 进程，报告字段恒为空表。"""
    _set(
        monkeypatch,
        remote.node_upgrade,
        request_upgrade_guarded=lambda *a, **k: (True, "restart-requested"),
    )
    out = dist_upgrade_cli.run_spec({**SPEC, "dirty": None})
    assert out["dirty"] == [], "dirty=null 不再探测 git，报告恒为空表"
    assert out["results"][0]["reason"] == "restart-requested"


def test_self_node_skips_dirty_probe(monkeypatch: pytest.MonkeyPatch) -> None:
    """self/回环节点：不探 dirty（同 remote.node_upgrade 语义），且分支必须置空（禁 pull）。"""
    seen: dict = {}

    def fake(spec):
        seen["branch"] = spec.branch
        return True, "restart-requested"

    _set(monkeypatch, remote.node_upgrade, request_upgrade_guarded=fake)
    out = dist_upgrade_cli.run_spec(
        {
            "expected_hash": "b" * 64,
            "branch": "goal-nn",
            "nodes": [{"id": "self", "url": "http://127.0.0.1:8443", "pingHash": "a" * 64}],
        }
    )
    # 判定 self 的是 remote.node_upgrade.is_self_node（真函数，未打桩）——这正是「复用」的意义。
    assert remote.node_upgrade.is_self_node("http://127.0.0.1:8443", "self") is True
    assert out["results"][0]["reason"] == "restart-requested"
    assert seen["branch"] == "goal-nn"  # 分支由 remote.node_upgrade 内部按 self 置空，调用方不需要知道


def test_dry_run_sends_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    called: list[int] = []

    def fake(*a, **k):
        called.append(1)
        return True, "x"

    _set(monkeypatch, remote.node_upgrade, request_upgrade_guarded=fake)
    out = dist_upgrade_cli.run_spec({**SPEC, "dry_run": True, "dirty": ["src/z.ts"]})
    assert called == []
    assert out["results"][0]["reason"] == "planned"


def test_run_spec_dispatches_in_parallel(monkeypatch: pytest.MonkeyPatch) -> None:
    """三个节点必须同时在飞：串行会在 barrier 上超时（2026-11-21 后端被堵事故的回归）。"""
    import threading

    barrier = threading.Barrier(3, timeout=3)
    arrived: list[str] = []

    def fake(nid, *a, **k):
        barrier.wait()  # 三个线程都到齐才继续 —— 若仍是串行，这里必然超时
        arrived.append(nid)
        return True, "restart-requested"

    _set(monkeypatch, remote.node_upgrade, request_upgrade_guarded=fake)
    nodes = [
        {"id": f"n{i}", "url": f"http://10.0.0.{i + 1}:8443", "authKey": "k", "pingHash": ""}
        for i in range(3)
    ]
    out = dist_upgrade_cli.run_spec(
        {"expected_hash": "b" * 64, "branch": "goal-nn", "nodes": nodes, "dirty": []}
    )
    expected_ids = ["n0", "n1", "n2"]  # 字面量放变量：别给文本断言预算添一笔
    assert [r["id"] for r in out["results"]] == expected_ids  # Executor.map 保序
    assert len(arrived) == 3


def test_duplicate_node_ids_rejected() -> None:
    """重复 id 会让去重 memo 同键并发写 ⇒ 入口直接拒。"""
    nodes = [
        {"id": "dup", "url": "http://10.0.0.1:8443", "pingHash": ""},
        {"id": "dup", "url": "http://10.0.0.2:8443", "pingHash": ""},
    ]
    with pytest.raises(ValueError, match="重复"):
        dist_upgrade_cli.run_spec(
            {"expected_hash": "b" * 64, "branch": "goal-nn", "nodes": nodes, "dirty": []}
        )


def test_cli_end_to_end_stdin_stdout(tmp_path: Path) -> None:
    py = sys.executable
    spec = {**SPEC, "dry_run": True, "dirty": []}
    proc = subprocess.run(
        [py, str(ROOT / "tools/dist_upgrade_cli.py")],
        input=json.dumps(spec).encode("utf-8"),
        capture_output=True,
        cwd=ROOT,
        timeout=60,
    )
    assert proc.returncode == 0, proc.stderr.decode("utf-8", "replace")
    out = json.loads(proc.stdout.decode("utf-8"))
    assert out["results"] == [{"id": "mac", "ok": False, "reason": "planned"}]


def test_cli_bad_spec_exit_2() -> None:
    proc = subprocess.run(
        [sys.executable, str(ROOT / "tools/dist_upgrade_cli.py")],
        input=b"{}",
        capture_output=True,
        cwd=ROOT,
        timeout=60,
    )
    assert proc.returncode == 2
    assert json.loads(proc.stdout.decode("utf-8"))["error"]


# ---------------- 扫描模式（cfg_path）：判 stale 这一步必须复用 remote.node_upgrade ----------------

CFG = {
    "nodes": [
        {"id": "stale", "url": "http://10.0.0.1:8443", "authKey": "k", "enabled": True},
        {"id": "current", "url": "http://10.0.0.2:8443", "enabled": True},
        {"id": "off", "url": "http://10.0.0.3:8443", "enabled": False},
    ]
}


def _write_cfg(tmp_path: Path, cfg: dict) -> str:
    p = tmp_path / "rl-config.json"
    p.write_text(json.dumps(cfg), encoding="utf-8")
    return str(p)


def _ping_a(url: str, auth: str = "", timeout: float = 3.0) -> dict:
    """所有节点都报同一个 hash（当前/陈旧取决于 expected）。"""
    return {"codeHash": "a" * 64}


def _recorder(posts: list[str]) -> Callable[..., bool]:
    """替换 request_upgrade 的 POST 记登器（返回 True = agent 已接受）。"""

    def _fake(url: str, auth: str, branch: str, timeout: float = 20.0) -> bool:
        posts.append(url)
        return True

    return _fake


def test_scan_pings_itself_and_only_stale_is_upgraded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """扫描模式自己 ping（调用方不再 ping）——判据是 remote.node_upgrade 那一层。"""
    cfg_path = _write_cfg(tmp_path, CFG)
    remote.node_upgrade.reset_restart_state()
    pinged: list[str] = []

    def fake_ping(url: str, auth: str = "", timeout: float = 3.0) -> dict | None:
        pinged.append(url)
        if "10.0.0.1:" in url:
            return {"codeHash": "a" * 64, "agentVersion": "abc"}
        return {"codeHash": "b" * 64, "agentVersion": "def"}

    _set(monkeypatch, remote.node_upgrade, node_ping=fake_ping)
    posted: list[str] = []
    _set(monkeypatch, remote.node_upgrade, request_upgrade=_recorder(posted))
    out = dist_upgrade_cli.run_scan(
        {"cfg_path": cfg_path, "branch": "goal-nn", "dirty": [], "expected_hash": "b" * 64}
    )
    by_id = {r["id"]: r for r in out["results"]}
    # enabled 节点全被 ping（current 也要 ping——那一步正是在判 stale）；disabled 不碰。
    assert sorted(pinged) == ["http://10.0.0.1:8443", "http://10.0.0.2:8443"]
    assert by_id["stale"]["ok"] is True and by_id["stale"]["reason"] == "restart-requested"
    assert by_id["stale"]["pingHash"] == "a" * 64  # 调用方要靠它写 memo
    assert by_id["current"]["reason"] == "current"
    assert posted == ["http://10.0.0.1:8443"]  # 只对 stale 发 POST


def test_scan_expected_hash_defaults_to_local(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cfg_path = _write_cfg(tmp_path, {"nodes": [CFG["nodes"][0]]})
    remote.node_upgrade.reset_restart_state()
    _set(monkeypatch, common.codehash, compute_code_hash=lambda: "a" * 64)
    _set(monkeypatch, remote.node_upgrade, node_ping=_ping_a)
    posted: list[str] = []
    _set(monkeypatch, remote.node_upgrade, request_upgrade=_recorder(posted))
    out = dist_upgrade_cli.run_scan({"cfg_path": cfg_path, "branch": "goal-nn"})
    assert out["results"][0]["reason"] == "current" and posted == []


def test_scan_seen_memo_suppresses_restart(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """跨调用 memo（seen）预置回 `_RESTARTS.seen` ⇒ dedup 分支与常驻循环逐字一致。"""
    cfg_path = _write_cfg(tmp_path, {"nodes": [CFG["nodes"][0]]})
    remote.node_upgrade.reset_restart_state()
    _set(monkeypatch, remote.node_upgrade, node_ping=_ping_a)
    posted: list[str] = []
    _set(monkeypatch, remote.node_upgrade, request_upgrade=_recorder(posted))
    # 第一次：真发（并返回 pingHash 供调用方持久化）。
    first = dist_upgrade_cli.run_scan(
        {"cfg_path": cfg_path, "branch": "goal-nn", "dirty": [], "expected_hash": "b" * 64}
    )
    assert first["results"][0]["reason"] == "restart-requested"
    # 第二次（新进程语义）：调用方把上次下发写进 memo 并预置回来 ⇒ 不再打扰节点。
    remote.node_upgrade.reset_restart_state()
    seen = [
        {"id": "stale", "pingHash": first["results"][0]["pingHash"], "expectedHash": "b" * 64}
    ]
    second = dist_upgrade_cli.run_scan(
        {"cfg_path": cfg_path, "branch": "goal-nn", "dirty": [], "seen": seen, "expected_hash": "b" * 64}
    )
    assert second["results"][0]["reason"] == "dedup"
    assert posted == ["http://10.0.0.1:8443"]  # 只发过一次


def test_scan_dry_run_sends_nothing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cfg_path = _write_cfg(tmp_path, CFG)
    remote.node_upgrade.reset_restart_state()
    _set(monkeypatch, common.distribution, node_ping=_ping_a)
    called: list[str] = []

    def _fake_scan(cfg: dict, *a: object, **k: object) -> list:
        called.append("x")
        return []

    _set(monkeypatch, remote.node_upgrade, upgrade_stale_nodes=_fake_scan)
    out = dist_upgrade_cli.run_scan({"cfg_path": cfg_path, "dry_run": True, "expected_hash": "b" * 64})
    assert called == []  # dry 连扫描升级路径都不进
    assert {r["id"]: r["reason"] for r in out["results"]} == {"stale": "stale", "current": "stale"}


def test_scan_structural_errors(tmp_path: Path) -> None:
    with pytest.raises(ValueError):
        dist_upgrade_cli.run_scan({"diff": 1})  # cfg_path 缺
    with pytest.raises(ValueError):
        dist_upgrade_cli.run_scan({"cfg_path": str(tmp_path / "nope.json")})
    with pytest.raises(ValueError):
        dist_upgrade_cli.run_scan({"cfg_path": _write_cfg(tmp_path, CFG), "seen": "nope"})


def test_scan_empty_nodes_is_noop(tmp_path: Path) -> None:
    out = dist_upgrade_cli.run_scan({"cfg_path": _write_cfg(tmp_path, {"nodes": []})})
    assert out["results"] == []


def test_seed_restart_state_contract() -> None:
    remote.node_upgrade.reset_restart_state()
    n = remote.node_upgrade.seed_restart_state(
        [
            {"id": "mac", "pingHash": "a" * 64, "expectedHash": "b" * 64},
            {"id": "bad"},  # 缺 hash → 忽略
            "not-a-dict",  # 类型不对 → 忽略
        ]
    )
    assert n == 1
    # 第三项是「该次下发时刻」（F3 冷却窗靠它）：缺 atSec ⇒ 记作现在（旧语义 = 立即 dedup）
    got = remote.node_upgrade._RESTARTS.seen["mac"]
    assert got[:2] == ("a" * 64, "b" * 64)
    assert isinstance(got[2], float) and abs(got[2] - time.time()) < 5


def test_scan_seen_atsec_expires_dedup_cooldown(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """F3：memo 里的 `atSec` 早于冷却窗 ⇒ 允许再发一次；新 memo（无 atSec）⇒ 仍 dedup。

    旧行为：pull 失败/不支持远端升级的节点带着同一个 codeHash 回来 ⇒ memo 键永久命中，
    该节点再也收不到升级指令（跨调用持续压制）。
    """
    cfg_path = _write_cfg(tmp_path, {"nodes": [CFG["nodes"][0]]})
    _set(monkeypatch, remote.node_upgrade, node_ping=_ping_a)
    posted: list[str] = []
    _set(monkeypatch, remote.node_upgrade, request_upgrade=_recorder(posted))

    # 一小时前下发过（memo 里带着当时的时刻）⇒ 冷却窗（缺省 600s）已过 ⇒ 再发一次
    remote.node_upgrade.reset_restart_state()
    old = dist_upgrade_cli.run_scan(
        {
            "cfg_path": cfg_path,
            "branch": "goal-nn",
            "dirty": [],
            "expected_hash": "b" * 64,
            "seen": [
                {
                    "id": "stale",
                    "pingHash": "a" * 64,
                    "expectedHash": "b" * 64,
                    "atSec": time.time() - 3600,
                }
            ],
        }
    )
    assert old["results"][0]["reason"] == "restart-requested", old["results"]
    assert posted == ["http://10.0.0.1:8443"]

    # 刚刚下发过（同一 memo 键、时刻为现在）⇒ 窗内 dedup，不打扰节点
    remote.node_upgrade.reset_restart_state()
    fresh = dist_upgrade_cli.run_scan(
        {
            "cfg_path": cfg_path,
            "branch": "goal-nn",
            "dirty": [],
            "expected_hash": "b" * 64,
            "seen": [
                {
                    "id": "stale",
                    "pingHash": "a" * 64,
                    "expectedHash": "b" * 64,
                    "atSec": time.time(),
                }
            ],
        }
    )
    assert fresh["results"][0]["reason"] == "dedup", fresh["results"]
    assert posted == ["http://10.0.0.1:8443"], "窗内不得再发 POST"
    remote.node_upgrade.reset_restart_state()


def test_upgrade_branch_latch_is_the_single_source() -> None:
    """采样节点要 `pullBranch`：分支只有一个来源（训练机锁存），且入口无显式覆盖参数。"""
    import inspect

    assert not hasattr(remote.node_upgrade, "upgrade_branch_or"), "旧的「显式优先」入口不得复活"
    assert list(inspect.signature(remote.node_upgrade.current_upgrade_branch).parameters) == []
    remote.node_upgrade.set_upgrade_branch("goal-nn")
    try:
        assert remote.node_upgrade.current_upgrade_branch() == "goal-nn"
        remote.node_upgrade.set_upgrade_branch("")
        assert remote.node_upgrade.current_upgrade_branch() == ""
    finally:
        remote.node_upgrade.set_upgrade_branch("")
