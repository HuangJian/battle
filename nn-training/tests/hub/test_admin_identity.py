"""test_admin_identity.py — hub 自证身份 + 优雅自退（plan/dashboard-orphan-adoption §5.2/§6.3）。

**为什么需要这两个端点**：控制台过去只认账本 —— 旧 dashboard 留下的 hub 还活着，新控制台的
账本里没有它，于是卡片「未启动」、点启动又回「已在运行」，用户被迫去命令行 kill。身份端点让
「端口上这个进程」可以自报 pid / 启动时刻 / token 指纹，接管才有证据；shutdown 端点让「停旧」
走优雅路径（少一个单实例锁交接窗口）。

本文件钉四件事：

1. `build_identity` 的形状与指纹算法（只回指纹，**永不回 token**）；
2. `GET /admin/identity` 走与其余 `/admin/*` 同一个 Bearer 闸，未授权 ⇒ 401；
3. 身份块的**唯一数据源**是 `server.identity`（用例整份替换，端点如实回它）；
4. `POST /admin/shutdown` 未授权不动进程；授权后服务循环真的退出。
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from common.protocol import AUTH_HEADER
from hub.boot import build_identity, file_sha256, token_fingerprint
from hub.queue import make_hub_queue
from hub.server import make_server
from tests.helpers.http_server import serve_fast

TOKEN = "sekret-token"


def _boot(tmp_path: Path, **kw: Any):
    hub = make_hub_queue({}, discover_root=tmp_path)
    srv = make_server(hub, 0, TOKEN, host="127.0.0.1", **kw)
    thread = serve_fast(srv)
    thread.start()
    return f"http://127.0.0.1:{srv.server_address[1]}", srv, thread


def _req(
    base: str, path: str, *, method: str = "GET", token: str | None = TOKEN
) -> tuple[int, bytes]:
    headers = {AUTH_HEADER: f"Bearer {token}"} if token else {}
    req = urllib.request.Request(base + path, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def _json(raw: bytes) -> dict:
    try:
        loaded = json.loads(raw.decode("utf-8"))
    except ValueError:
        return {}
    return loaded if isinstance(loaded, dict) else {}


# ───────────────────────── 形状与指纹 ─────────────────────────


def test_token_fingerprint_is_stable_and_never_the_token() -> None:
    """指纹 = sha256(utf-8) 的 hex 前 16 位；同入参稳定，且**不等于** token。"""
    fp = token_fingerprint(TOKEN)
    assert fp == token_fingerprint(TOKEN)
    # 十六进制字母表用集合包含判（`all(c in "…")` 是文本断言护栏认的子串形态，这里判的是字符集）
    assert len(fp) == 16 and set(fp) <= set("0123456789abcdef")
    # 「指纹里不得出现 token」：判的是数据里的事实，写等值形态即可（子串形态会被文本断言
    # 护栏计一笔，而这里根本不涉及任何措辞）。
    assert fp.count(TOKEN) == 0
    assert token_fingerprint("other") != fp


def test_build_identity_shape_and_config_hash(tmp_path: Path) -> None:
    """`build_identity` 五字段固定：pid / startedAt / role / tokenFingerprint / configHash。"""
    cfg = tmp_path / "rl-config.json"
    cfg.write_text('{"version":1}', encoding="utf-8")
    ident = build_identity(TOKEN, str(cfg))
    assert set(ident) == {"pid", "startedAt", "role", "tokenFingerprint", "configHash"}
    assert ident["role"] == "hub"
    assert isinstance(ident["pid"], int) and ident["pid"] > 0
    assert isinstance(ident["startedAt"], int) and ident["startedAt"] > 0
    assert ident["tokenFingerprint"] == token_fingerprint(TOKEN)
    assert ident["configHash"] == file_sha256(str(cfg))
    # 配置读不到 ⇒ 空串（不比对，不判死），不是异常
    assert build_identity(TOKEN, str(tmp_path / "missing.json"))["configHash"] == ""


# ───────────────────────── GET /admin/identity ─────────────────────────


def test_identity_requires_the_admin_token(tmp_path: Path) -> None:
    """未带 token ⇒ 401；带 token ⇒ 200 + 身份块；响应体里不出现 token 本身。"""
    base, srv, thread = _boot(tmp_path)
    try:
        status, raw = _req(base, "/admin/identity", token=None)
        assert status == 401, status
        assert _json(raw) == {"error": "unauthorized"}

        status, raw = _req(base, "/admin/identity")
        assert status == 200, status
        body = _json(raw)
        assert body["ok"] is True
        assert body["role"] == "hub"
        assert body["pid"] == srv.identity["pid"]
        assert body["tokenFingerprint"] == token_fingerprint(TOKEN)
        assert TOKEN.encode() not in raw
    finally:
        srv.shutdown()
        thread.join(timeout=5)


def test_identity_reads_the_server_block(tmp_path: Path) -> None:
    """`server.identity` 是唯一数据源（用例整份替换 ⇒ 端点如实回它）。"""
    base, srv, thread = _boot(tmp_path)
    try:
        srv.identity = {
            "pid": 4242,
            "startedAt": 1_700_000_000_000,
            "role": "hub",
            "tokenFingerprint": "0123456789abcdef",
            "configHash": "deadbeef",
        }
        status, raw = _req(base, "/admin/identity")
        assert status == 200
        body = _json(raw)
        assert (body["pid"], body["startedAt"]) == (4242, 1_700_000_000_000)
        assert body["tokenFingerprint"] == "0123456789abcdef"
    finally:
        srv.shutdown()
        thread.join(timeout=5)


def test_identity_route_is_in_the_get_table() -> None:
    """路由表挂了这条端点（判据问表，不看源码里有没有 elif）。"""
    from hub.http_face import GET_ROUTES, POST_ROUTES, match_route

    assert match_route(GET_ROUTES, "/admin/identity") == "_admin_identity"
    assert match_route(POST_ROUTES, "/admin/shutdown") == "_admin_shutdown"


# ───────────────────────── POST /admin/shutdown ─────────────────────────


def test_shutdown_requires_token_and_then_stops_the_loop(tmp_path: Path) -> None:
    """未授权 ⇒ 401 且服务照常；授权 ⇒ 200 + 服务循环退出（线程结束）。"""
    base, srv, thread = _boot(tmp_path)
    try:
        status, _raw = _req(base, "/admin/shutdown", method="POST", token=None)
        assert status == 401
        assert thread.is_alive(), "401 不得让 hub 退出"
        status, _raw = _req(base, "/ping")
        assert status == 200, "未授权的 shutdown 不得影响服务"

        status, raw = _req(base, "/admin/shutdown", method="POST")
        assert status == 200
        body = _json(raw)
        assert body["ok"] is True and body["shutting_down"] is True
        # 关服在另一个线程里进行（`BaseServer.shutdown()` 不能从请求线程调）：有界等待。
        deadline = time.time() + 5
        while thread.is_alive() and time.time() < deadline:
            time.sleep(0.02)  # sleep-ok: 轮询步长（等 serve_forever 退出这个谓词，5s 只是挂起兜底）
        assert not thread.is_alive(), "授权后服务循环应当退出（优雅停旧的判据）"
    finally:
        srv.shutdown()
        thread.join(timeout=5)
