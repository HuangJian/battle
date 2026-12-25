"""`remote/node_upgrade.py` —— 训练机对采样节点的远控升级 / 重启护栏（B8，2026-11-19）。

从 `tests/common/test_upgrade.py` 搬来（整簇随 `common.distribution` → `remote.node_upgrade`），
同时把原来的 `check()` + `FAILS` 脚本体改成真正的 pytest 断言 —— 旧写法在 pytest 下**判失败
也不红**（`check` 只往列表里记），搬家的同时把这个静默洞补上。

覆盖：
  1) stale 节点被指示升级（pullBranch 正确、auth 头正确）；
  2) codeHash 一致的节点不被重启；
  3) 不可达节点优雅跳过（不崩、不阻塞）；
  4) `request_upgrade` 失败（非 200/202）返回 False；
  5) 跨代去重（F1：dedup 键含期望 hash）与冷却窗（F3：窗过后允许重发）；
  6) `dirty` / `branch` 退役字段：传了也照常纯重启（git 脏树与分支锁已删除）；
  7) `RestartMemo` 的实例隔离（进程级状态只有默认实例，测试自己 new 一份）。
"""

from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import remote.node_upgrade as nu
from tests.helpers import net_seams
from tests.helpers.http_server import serve_fast


# P0-8 第一百六十一刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)





class MockAgent:
    """可配置的 mock agent：codeHash 按构造参数区分（stale/current 行为）。"""

    def __init__(self, code_hash: str = "stale-hash-abc") -> None:
        self.code_hash = code_hash
        self.restart_calls: list[dict] = []
        self.handler_cls = self._make_handler()
        self.server = HTTPServer(("127.0.0.1", 0), self.handler_cls)
        self.port = self.server.server_address[1]
        self.thread = serve_fast(self.server)
        self.thread.start()

    def _make_handler(self):
        mock = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *args: object, **kwargs: object) -> None:  # 静音
                pass

            def do_GET(self):
                u = urlparse(self.path)
                if u.path == "/v1/ping":
                    self._send_json(
                        {
                            "agentVersion": "test",
                            "codeHash": mock.code_hash,
                            "cpus": 4,
                            "bunVersion": "1.4.0",
                            "evalSupport": True,
                        }
                    )
                else:
                    self.send_response(404)
                    self.end_headers()

            def do_POST(self):
                u = urlparse(self.path)
                if u.path == "/v1/restart":
                    ln = int(self.headers.get("Content-Length", "0"))
                    body = self.rfile.read(ln).decode("utf-8") if ln else "{}"
                    mock.restart_calls.append(
                        {
                            "auth": self.headers.get("Authorization", ""),
                            "body": json.loads(body),
                        }
                    )
                    self._send_json({"ok": True})
                else:
                    self.send_response(404)
                    self.end_headers()

            def _send_json(self, obj):
                data = json.dumps(obj).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        return H

    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def _ask(nid: str, url: str, ping_hash: str, **kw: Any) -> nu.UpgradeAsk:
    """一次重启请求：用例只关心「哪个节点 / 哪个 agent hash / 期望 hash」，其余是固定布景。

    `auth_key` 与 `branch` 在整份文件里恒为 `"K"` / `"goal-nn"`（守卫本身在这两栏上只做透传，
    参见 `test_request_upgrade_guarded_dirty_tree` 的 self/pullBranch 断言）。
    """
    return nu.UpgradeAsk(nid=nid, url=url, auth_key="K", branch="goal-nn", ping_hash=ping_hash, **kw)


def test_request_upgrade_posts_the_branch_and_auth() -> None:
    """stale 节点 → `POST /v1/restart {pullBranch}` + Bearer；不可达 → False（不抛）。"""
    mock = MockAgent()
    try:
        ok = nu.request_upgrade(mock.url(), "KEY_X", "intent-ai")
        assert ok, "request_upgrade stale node → True"
        assert len(mock.restart_calls) == 1, "POST /v1/restart 恰好一次"
        call = mock.restart_calls[0]
        assert call["body"].get("pullBranch") == "intent-ai", call["body"]
        assert call["auth"] == "Bearer KEY_X", call["auth"]
        assert nu.request_upgrade(f"http://127.0.0.1:{mock.port + 1}", "K", "x", timeout=1.0) is False, (
            "request_upgrade 失败节点 → False（不抛）"
        )
    finally:
        mock.close()


def test_upgrade_stale_nodes_scans_and_upgrades_only_stale() -> None:
    """扫描：stale 升级、current 不动、不可达跳过、disabled 不参与。"""
    nu.reset_restart_state()
    expected = "current-hash-xyz"
    stale = MockAgent(code_hash="stale-hash-abc")  # ≠ expected → 应升级
    current = MockAgent(code_hash=expected)  # == expected → 不升级
    cfg = {
        "nodes": [
            {"id": "stale", "url": stale.url(), "authKey": "K1", "enabled": True},
            {"id": "current", "url": current.url(), "authKey": "K2", "enabled": True},
            # 死桩走 `net_seams`（当场拒绝）：写 `:1` 在本仓容器是 DROP ⇒ 白等满 status_timeout。
            {"id": "down", "url": net_seams.dead_loopback_url(), "authKey": "K3", "enabled": True},
            {"id": "disabled", "url": stale.url(), "authKey": "K4", "enabled": False},
        ]
    }
    try:
        res = nu.upgrade_stale_nodes(nu.UpgradeScanSpec(
            cfg=cfg,
            expected_hash=expected,
            branch="intent-ai",
            status_timeout=1.0,
            restart_timeout=3.0,
        ))
        by_id = {r["id"]: r for r in res}
        assert by_id["stale"]["upgraded"] is True, "stale 节点 → 指示升级"
        assert by_id["stale"]["reason"] == "restart-requested", by_id["stale"]["reason"]
        assert by_id["current"]["upgraded"] is False and by_id["current"]["reason"] == "current", (
            "current 节点不升级"
        )
        assert by_id["down"]["upgraded"] is False and by_id["down"]["reason"] == "unreachable", (
            "不可达节点优雅跳过"
        )
        assert set(by_id) == {"stale", "current", "down"}, "disabled 节点不参与"
        assert len(stale.restart_calls) == 1, len(stale.restart_calls)
        assert len(current.restart_calls) == 0, "current 未收到 restart"
    finally:
        stale.close()
        current.close()


def test_agent_code_is_stale_is_conservative_without_reference() -> None:
    """没有 self 参考时不得误判 exporter stale；缺参考 = agent 可能 stale ⇒ True。"""
    assert nu.agent_code_is_stale({"agentVersion": "v1"}) is True
    assert nu.agent_code_is_stale({"agentVersion": "v1"}, agent_version="v1") is False
    assert nu.agent_code_is_stale({"agentVersion": "v2"}, agent_version="v1") is True
    assert (
        nu.agent_code_is_stale(
            {"agentVersion": "v1", "agentCodeHash": "h2"}, agent_code_hash="h1"
        )
        is True
    )


def test_upgrade_stale_nodes_dev_code_skips_exporter_stale() -> None:
    """dev sync 活跃：codeHash 不符但 agent 本体一致 ⇒ 只排除，不重启（等 /v1/code 重推）。"""
    nu.reset_restart_state()
    stale = MockAgent(code_hash="stale-hash-abc")
    cfg = {"nodes": [{"id": "stale", "url": stale.url(), "authKey": "K1", "enabled": True}]}
    try:
        res = nu.upgrade_stale_nodes(nu.UpgradeScanSpec(
            cfg=cfg,
            expected_hash="current-hash-xyz",
            branch="goal-nn",
            status_timeout=1.0,
            restart_timeout=3.0,
            dev_code_sync=True,
            agent_version="test",
        ))
        by_id = {r["id"]: r for r in res}
        assert by_id["stale"]["upgraded"] is False, by_id["stale"]
        assert by_id["stale"]["reason"] == "dev-code", by_id["stale"]["reason"]
        assert stale.restart_calls == [], "exporter stale 不应触发 restart"
    finally:
        stale.close()


def test_upgrade_stale_nodes_dev_code_still_restarts_agent_stale() -> None:
    """dev sync 活跃但 agentVersion 变了 ⇒ agent 本体 stale，仍必须重启。"""
    nu.reset_restart_state()
    stale = MockAgent(code_hash="stale-hash-abc")
    cfg = {"nodes": [{"id": "stale", "url": stale.url(), "authKey": "K1", "enabled": True}]}
    try:
        res = nu.upgrade_stale_nodes(nu.UpgradeScanSpec(
            cfg=cfg,
            expected_hash="current-hash-xyz",
            branch="goal-nn",
            status_timeout=1.0,
            restart_timeout=3.0,
            dev_code_sync=True,
            agent_version="other-agent",
        ))
        by_id = {r["id"]: r for r in res}
        assert by_id["stale"]["upgraded"] is True, by_id["stale"]
        assert by_id["stale"]["reason"] == "restart-requested", by_id["stale"]["reason"]
        assert len(stale.restart_calls) == 1, stale.restart_calls
    finally:
        stale.close()


def test_request_upgrade_guarded_dedup() -> None:
    """跨代去重：同节点同 (agent codeHash, 期望 hash) 只杀一次；两栏任一变化 ⇒ 恢复资格。

    F1（plan/dist-codehash-stale-fix.md）：dedup 键纳入期望 hash——agent hash 没变但
    训练机期望值变了（本机 commit/切分支/改集内文件）⇒ 允许再发一次升级。
    """
    nu.reset_restart_state()
    mock = MockAgent(code_hash="stale-hash-abc")
    try:
        ok1, r1 = nu.request_upgrade_guarded(
            _ask("n1", mock.url(), "stale-hash-abc", dirty=[], expected_hash="expect-1")
        )
        assert ok1 and r1 == "restart-requested", r1
        assert len(mock.restart_calls) == 1, "首次恰好 1 次 POST"
        ok2, r2 = nu.request_upgrade_guarded(
            _ask("n1", mock.url(), "stale-hash-abc", dirty=[], expected_hash="expect-1")
        )
        assert ok2 is False and r2 == "dedup", f"同 (hash, 期望) 二次 → dedup, got {r2}"
        assert len(mock.restart_calls) == 1, "dedup 不再发 POST"
        # F1 核心回归：agent hash 没变但训练机期望 hash 变了 ⇒ 能收到第二次升级请求。
        ok3, r3 = nu.request_upgrade_guarded(
            _ask("n1", mock.url(), "stale-hash-abc", dirty=[], expected_hash="expect-2")
        )
        assert ok3 and r3 == "restart-requested", r3
        assert len(mock.restart_calls) == 2, "期望 hash 变化后的重启恰好发出"
        ok4, r4 = nu.request_upgrade_guarded(
            _ask("n1", mock.url(), "stale-hash-abc", dirty=[], expected_hash="expect-2")
        )
        assert ok4 is False and r4 == "dedup", f"同 (hash, 期望) 三次 → 仍 dedup, got {r4}"
        assert len(mock.restart_calls) == 2, "仍 dedup 不再发 POST"
        # 节点 hash 变化（pull 生效 / 手动更新成功但仍 stale）→ 恢复重启资格。
        mock.code_hash = "still-stale-but-new"
        ok5, r5 = nu.request_upgrade_guarded(
            _ask("n1", mock.url(), "still-stale-but-new", dirty=[], expected_hash="expect-2")
        )
        assert ok5 and r5 == "restart-requested", r5
        assert len(mock.restart_calls) == 3, "第三次重启恰好发出"
        # 不同节点互不影响（去重按 nid 隔离）。
        ok6, r6 = nu.request_upgrade_guarded(
            _ask("n2", mock.url(), "still-stale-but-new", dirty=[], expected_hash="expect-2")
        )
        assert ok6 and r6 == "restart-requested", r6
        assert len(mock.restart_calls) == 4, "n2 的首杀发出"
    finally:
        mock.close()


def test_request_upgrade_guarded_cooldown() -> None:
    """F3：去重是**冷却窗**而非永久压制；窗过后允许重发并重置时钟；落盘 memo 预置同理。"""
    nu.reset_restart_state()
    mock = MockAgent(code_hash="stale-hash-abc")
    try:
        ok1, r1 = nu.request_upgrade_guarded(
            _ask("n1", mock.url(), "stale-hash-abc", dirty=[], expected_hash="E", cooldown_sec=60)
        )
        assert ok1 and r1 == "restart-requested", r1
        ok2, r2 = nu.request_upgrade_guarded(
            _ask("n1", mock.url(), "stale-hash-abc", dirty=[], expected_hash="E", cooldown_sec=60)
        )
        assert ok2 is False and r2 == "dedup", f"窗内 → dedup, got {r2}"
        assert len(mock.restart_calls) == 1, "窗内不再发 POST"
        # 窗过期（cooldown=0 等价于「已过 10 分钟」）⇒ 允许再发一次（自愈路径）。
        ok3, r3 = nu.request_upgrade_guarded(
            _ask("n1", mock.url(), "stale-hash-abc", dirty=[], expected_hash="E", cooldown_sec=0)
        )
        assert ok3 and r3 == "restart-requested", r3
        assert len(mock.restart_calls) == 2, "重发恰好一次"
        # 重发后时钟重置：窗内再问又回到 dedup（防连环杀没被废掉）。
        ok4, r4 = nu.request_upgrade_guarded(
            _ask("n1", mock.url(), "stale-hash-abc", dirty=[], expected_hash="E", cooldown_sec=60)
        )
        assert ok4 is False and r4 == "dedup", f"重发后窗内 → dedup, got {r4}"
        assert len(mock.restart_calls) == 2, "重发后时钟重置，窗内不发 POST"
        # 调用方持久化 memo（TS 落盘那条腿）预置 atSec：一小时前的下发 ⇒ 已过期 ⇒ 可重发。
        nu.reset_restart_state()
        nu.seed_restart_state(
            [
                {
                    "id": "n1",
                    "pingHash": "stale-hash-abc",
                    "expectedHash": "E",
                    "atSec": time.time() - 3600,
                }
            ]
        )
        ok5, r5 = nu.request_upgrade_guarded(
            _ask("n1", mock.url(), "stale-hash-abc", dirty=[], expected_hash="E")
        )
        assert ok5 and r5 == "restart-requested", f"memo 里 1h 前的下发应已过期, got {r5}"
        assert len(mock.restart_calls) == 3, "过期 memo 后的重发发出"
        # 旧 memo（无 atSec）视作「刚刚下发」⇒ 保持旧的永久去重语义（向后兼容）。
        nu.reset_restart_state()
        nu.seed_restart_state([{"id": "n1", "pingHash": "stale-hash-abc", "expectedHash": "E"}])
        ok6, r6 = nu.request_upgrade_guarded(
            _ask("n1", mock.url(), "stale-hash-abc", dirty=[], expected_hash="E")
        )
        assert ok6 is False and r6 == "dedup", f"旧 memo（无 atSec）→ dedup, got {r6}"
    finally:
        nu.reset_restart_state()
        mock.close()


def test_request_upgrade_guarded_retired_dirty_field(monkeypatch) -> None:
    """git 脏树守卫已退役：`dirty` 字段仅为签名兼容保留，远端与 self 都照常放行。

    注意：mock agent 绑 127.0.0.1 会被 `is_self_node` 判为 self——用 monkeypatch 模拟
    真实远端（非回环主机）与 self 两种身份（与被测模块同一命名空间）。
    """
    nu.reset_restart_state()
    remote = MockAgent(code_hash="stale-hash-abc")
    self_mock = MockAgent(code_hash="stale-hash-abc")
    _set(monkeypatch, nu, is_self_node=lambda url, node_id="": node_id == "self")
    try:
        dirty = ["src/types.ts", "src/game/SimulationCombat.ts"]
        ok, r = nu.request_upgrade_guarded(
            _ask("remote", remote.url(), "stale-hash-abc", dirty=dirty)
        )
        assert ok is True and r == "restart-requested", f"dirty 已退役 → 照常下发, got {r}"
        assert len(remote.restart_calls) == 1, "远端应收到一次重启请求"
        assert remote.restart_calls[0]["body"].get("pullBranch") == "goal-nn", (
            "采样节点必须先 git pull 到训练机分支再重启"
        )
        # self 节点：纯重启且 pullBranch 强制空。
        ok2, r2 = nu.request_upgrade_guarded(
            _ask("self", self_mock.url(), "stale-hash-abc", dirty=dirty)
        )
        assert ok2 and r2 == "restart-requested", r2
        assert self_mock.restart_calls[0]["body"].get("pullBranch") == "", (
            "self 重启 pullBranch 强制为空（禁 pull）"
        )
        # dirty=None 也不再触发 git 探测：只按 dedup 与远端回执出结论。
        ok3, r3 = nu.request_upgrade_guarded(_ask("auto", remote.url(), "auto-hash", dirty=None))
        assert isinstance(ok3, bool) and isinstance(r3, str), f"dirty=None 不留悬挂分支, got {r3}"
    finally:
        remote.close()
        self_mock.close()


def test_upgrade_stale_nodes_ignores_retired_dirty(monkeypatch) -> None:
    """`upgrade_stale_nodes` 不再看 git 脏树：`dirty` 传什么都照常升级远端。"""
    nu.reset_restart_state()
    stale = MockAgent(code_hash="stale-hash-abc")
    cfg = {"nodes": [{"id": "stale", "url": stale.url(), "authKey": "K1", "enabled": True}]}
    _set(monkeypatch, nu, is_self_node=lambda url, node_id="": False)  # 模拟非回环远端
    try:
        res = nu.upgrade_stale_nodes(nu.UpgradeScanSpec(
            cfg=cfg,
            expected_hash="current-hash-xyz",
            branch="goal-nn",
            status_timeout=1.0,
            restart_timeout=3.0,
        ))
        by_id = {r["id"]: r for r in res}
        assert by_id["stale"]["upgraded"] is True, "dirty 已随签名退役 → 照常升级"
        assert by_id["stale"]["reason"] == "restart-requested", by_id["stale"]["reason"]
        assert len(stale.restart_calls) == 1, "应发出一次 restart POST"
        assert stale.restart_calls[0]["body"].get("pullBranch") == "goal-nn", (
            "节点先 git pull 再重启，pullBranch 不能为空"
        )
    finally:
        stale.close()


def test_branch_latches_are_independent_and_default_to_empty() -> None:
    """`BranchLatch` 是实例对象：两个实例互不相见，`set(None)` 收敛成 `""`。

    采样节点远控升级要 `pullBranch`；分支名由入口读 `.git/HEAD` 后锁存（零 git 子进程）。
    """
    a = nu.BranchLatch()
    b = nu.BranchLatch()
    assert a.get() == "" and b.get() == ""
    a.set("goal-nn")
    assert a.get() == "goal-nn"
    assert b.get() == "", "另一个实例不得看到别人的锁存"
    a.set(None)
    assert a.get() == "", "None 收成空串（空串 = 不升级，调用方只告警）"
    assert nu.BranchLatch("feature/x").get() == "feature/x"


def test_branch_from_head_reads_the_ref_without_git(tmp_path: Path) -> None:
    """`.git/HEAD` 直接读：分支名正确、detached HEAD / 无仓 ⇒ 空串（不抛）。"""
    (tmp_path / ".git").mkdir()
    (tmp_path / ".git" / "HEAD").write_text("ref: refs/heads/goal-nn\n", encoding="utf-8")
    assert nu.branch_from_head(tmp_path) == "goal-nn"
    (tmp_path / ".git" / "HEAD").write_text("a" * 40 + "\n", encoding="utf-8")
    assert nu.branch_from_head(tmp_path) == "", "detached HEAD 没有分支可 pull"
    # worktree：`.git` 是文件里的相对 `gitdir:`，必须相对 `.git` 文件所在目录解析
    real = tmp_path / "real"
    (real / ".git").mkdir(parents=True)
    (real / ".git" / "HEAD").write_text("ref: refs/heads/wt-branch\n", encoding="utf-8")
    wt = tmp_path / "wt"
    wt.mkdir()
    (wt / ".git").write_text("gitdir: ../real/.git\n", encoding="utf-8")
    assert nu.branch_from_head(wt) == "wt-branch"
    assert nu.branch_from_head(tmp_path / "nope") == ""


def test_restart_memos_are_independent() -> None:
    """`RestartMemo` 是两个独立实例（进程级状态住显式对象，测试自己 new 一份即可隔离）。"""
    a = nu.RestartMemo()
    b = nu.RestartMemo()
    a.seen["mac"] = ("ping", "expected", 1.0)
    assert a.seen == {"mac": ("ping", "expected", 1.0)}
    assert b.seen == {}
    b.reset()
    assert b.seen == {}
    assert a.seen.get("mac") == ("ping", "expected", 1.0)


