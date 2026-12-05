"""tests/hub/test_node_register.py —— 采样节点自动注册的 hub 面（plan/rollout-node-auto-register v2 S3）。

覆盖：鉴权 401 · id/url/authKey/concurrency/label 校验 · 本机表节点保护 409 · ping 门 422 与
`skipPing` · **F1 状态机**（新条目 enabled=true；既有条目保留控制台 enabled/concurrency；
干净收工（`unregistered_at`）⇒ 再注册恢复）· unchanged 不写盘 · 原子写后 JSON 合法且只动
`nodes[]` · unregister 语义 · GET 脱敏。

文件面走 env `BCITY_RL_CONFIG`（fixture 自带的 tmp 配置），不碰本机那份未入库的 rl-config；
网络面 monkeypatch `common.distribution.node_probe`（`node_ping`/`push_node_ping` 的唯一实现）。
"""

from __future__ import annotations

import json
import threading
import urllib.error
import urllib.request
from email.message import Message
from io import BytesIO
from pathlib import Path
from typing import Any

import pytest

from common import distribution
from common.protocol import NODE_CAPABILITIES
from hub.admin import AdminRoutes
from tests.helpers.http_server import serve_fast


# P0-8 第一百五十七刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)





class _Stub(AdminRoutes):
    """最小宿主（与 `test_hub_admin_split._Stub` 同规）：鉴权/响应记录/请求体可控。"""

    def __init__(self, body: dict | None = None, *, authed: bool = True) -> None:
        self.sent: list[tuple[str, Any, int]] = []
        self._authed = authed
        self.client_address = ("100.64.0.9", 12345)
        self.path = "/admin/nodes"
        self.headers = Message()
        if body is None:
            self.rfile = BytesIO(b"")
        else:
            raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.headers["Content-Length"] = str(len(raw))
            self.rfile = BytesIO(raw)

    def _auth_ok(self) -> bool:
        if not self._authed:
            self._json({"error": "unauthorized"}, 401)
            return False
        return True

    def _json(self, obj: object, status: int = 200) -> None:
        self.sent.append(("json", obj, status))

    def _read_raw_body(self) -> bytes | None:
        try:
            return self.rfile.read(int(self.headers.get("Content-Length", "0")))
        except Exception:
            return None

    @property
    def last(self) -> tuple[str, Any, int]:
        return self.sent[-1]


@pytest.fixture(autouse=True)
def cfg_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = tmp_path / "rl-config.json"
    path.write_text(
        json.dumps({"version": 1, "nodes": [], "rl": {"agent_port": 8443}}), encoding="utf-8"
    )
    monkeypatch.setenv("BCITY_RL_CONFIG", str(path))
    return path


@pytest.fixture
def ping_ok(monkeypatch: pytest.MonkeyPatch) -> None:
    _set(
        monkeypatch,
        distribution,
        node_probe=lambda url, key, timeout=3.0, **kw: ({"ok": True}, ""),
    )


def _nodes(path: Path) -> list[dict]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    out = raw.get("nodes")
    assert isinstance(out, list), f"rl-config 里 nodes 应为列表，拿到 {type(out).__name__}"
    return out


def _register(body: dict) -> _Stub:
    st = _Stub(body)
    st._admin_nodes_register()
    return st


def _reg_default(**override: Any) -> _Stub:
    return _register({"id": "rollout-colab", "url": "http://100.64.0.5:8443", "authKey": "k1", **override})


# ---------------------------------------------------------------- 鉴权 / 文件面

def _http(
    base: str, path: str, method: str = "GET", payload: dict | None = None, token: str = "sekret"
) -> tuple[int, dict]:
    """真 HTTP 一发（返回 (状态码, JSON 体)）。"""
    raw = None if payload is None else json.dumps(payload).encode("utf-8")
    headers: dict[str, str] = {"Content-Type": "application/json"} if raw is not None else {}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(base + path, data=raw, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return int(resp.status), json.loads(resp.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as e:
        return int(e.code), json.loads(e.read().decode("utf-8") or "{}")


# ---------------------------------------------------------------- 真 HTTP 面（route 表 + 鉴权）


def test_http_face_dispatches_the_nodes_endpoints(
    cfg_path: Path, ping_ok: None, tmp_path: Path
) -> None:
    """端到端（真服务器 / 真 route 表 / 真鉴权 / 真落盘）。

    上面那批 stub 用例钉的是方法本身；**「请求能不能走到这个方法」只有真服务器能钉** ——
    `do_GET`/`do_POST` 的分派表少一行，stub 全绿而云机永远 404。
    """
    from hub.server import JobStore, make_server

    hub = JobStore(tmp_path / "jobs", tmp_path / "ledger.jsonl")
    srv = make_server(hub, 0, "sekret", host="127.0.0.1")
    base = f"http://127.0.0.1:{srv.server_address[1]}"
    serve_fast(srv).start()
    try:
        code, _ = _http(base, "/admin/nodes", token="")
        assert code == 401, "无 Bearer 必须 401（与其余 admin 端点同鉴权）"

        payload = {"id": "rollout-e2e", "url": "http://100.64.0.9:8443", "authKey": "k"}
        code, out = _http(base, "/admin/nodes/register", "POST", payload)
        assert code == 200 and out["action"] == "created", out
        node = _nodes(cfg_path)[0]
        assert node["id"] == "rollout-e2e" and node["managed"] is True and node["enabled"] is True

        code, out = _http(base, "/admin/nodes")
        assert code == 200 and out["count"] == 1 and out["nodes"][0]["id"] == "rollout-e2e", out

        # 心跳：同样的 url/authKey ⇒ unchanged（不重写文件 = 不打扰控制台）
        code, out = _http(base, "/admin/nodes/register", "POST", payload)
        assert code == 200 and out["action"] == "unchanged", out

        code, out = _http(base, "/admin/nodes/unregister", "POST", {"id": "rollout-e2e"})
        assert code == 200 and out["action"] == "unregistered", out
        node = _nodes(cfg_path)[0]
        assert node["enabled"] is False and bool(node.get("unregistered_at"))

        # 下个会话（新 authKey）回来 ⇒ 恢复启用（F1 的关键那条腿）
        code, out = _http(
            base,
            "/admin/nodes/register",
            "POST",
            {**payload, "url": "http://100.64.0.10:8443", "authKey": "k2"},
        )
        assert code == 200 and out["action"] == "updated", out
        node = _nodes(cfg_path)[0]
        assert node["enabled"] is True and node["url"] == "http://100.64.0.10:8443"
        assert node.get("unregistered_at") is None
    finally:
        srv.shutdown()
        srv.server_close()


def test_requires_bearer(cfg_path: Path) -> None:
    before = cfg_path.read_bytes()
    for call in ("_admin_nodes_list",):
        st = _Stub(authed=False)
        getattr(st, call)()
        assert st.last == ("json", {"error": "unauthorized"}, 401)
    st = _Stub({"id": "x", "url": "http://h:1", "authKey": "k"}, authed=False)
    st._admin_nodes_register()
    assert st.last[2] == 401
    assert cfg_path.read_bytes() == before, "未鉴权不得写盘"


def test_missing_config_is_a_clean_refusal(cfg_path: Path, ping_ok: None) -> None:
    cfg_path.unlink()
    st = _reg_default()
    assert st.last[2] == 409
    assert not cfg_path.exists(), "文件不存在时不凭空造配置"


# ---------------------------------------------------------------- 字段校验

@pytest.mark.parametrize("bad", ["", "a b", "a/b", "中文", "x" * 41, "a\\b"])
def test_id_charset_is_valid_worker_id(bad: str, ping_ok: None) -> None:
    st = _Stub({"id": bad, "url": "http://h:1", "authKey": "k"})
    st._admin_nodes_register()
    assert st.last[2] == 400 and st.last[1]["error"].startswith("id 非法")


def test_id_at_40_chars_is_accepted(cfg_path: Path, ping_ok: None) -> None:
    st = _reg_default(id="x" * 40)
    assert st.last[2] == 200 and st.last[1]["action"] == "created"


def test_url_requires_scheme(ping_ok: None) -> None:
    st = _Stub({"id": "n", "url": "100.64.0.5:8443", "authKey": "k"})
    st._admin_nodes_register()
    assert st.last[2] == 400 and st.last[1]["error"].startswith("url 必须是 http")


def test_authkey_required(ping_ok: None) -> None:
    st = _Stub({"id": "n", "url": "http://h:1", "authKey": "  "})
    st._admin_nodes_register()
    assert st.last[2] == 400 and st.last[1]["error"].startswith("authKey 不能为空")


@pytest.mark.parametrize("bad", [0, -1, 1025, "8", True, 2.5])
def test_concurrency_domain(bad: Any, ping_ok: None) -> None:
    st = _Stub({"id": "n", "url": "http://h:1", "authKey": "k", "concurrency": bad})
    st._admin_nodes_register()
    assert st.last[2] == 400 and st.last[1]["error"].startswith("concurrency 需为")


def test_label_domain(ping_ok: None) -> None:
    st = _Stub({"id": "n", "url": "http://h:1", "authKey": "k", "label": "has space"})
    st._admin_nodes_register()
    assert st.last[2] == 400 and st.last[1]["error"].startswith("label 非法")


# ---------------------------------------------------------------- ping 门

def test_ping_gate_blocks_write(cfg_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _set(
        monkeypatch,
        distribution,
        node_probe=lambda url, key, timeout=3.0, **kw: (None, "HTTPError 400"),
    )
    before = cfg_path.read_bytes()
    st = _Stub({"id": "n", "url": "http://h:1", "authKey": "k"})
    st._admin_nodes_register()
    assert st.last[2] == 422 and st.last[1]["error"].startswith("节点 ping 不通")
    assert cfg_path.read_bytes() == before


def test_ping_gate_failure_logs_url_reason_and_elapsed(
    cfg_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """422 必须留下**可归因**的一行：URL + 端点 + 原因 + 耗时（2026-11-17 现场）。"""
    _set(
        monkeypatch,
        distribution,
        node_probe=lambda url, key, timeout=3.0, **kw: (None, "HTTPError 400"),
    )
    st = _reg_default()
    assert st.last[2] == 422
    out = capsys.readouterr().out
    assert "节点探活失败" in out, out
    assert "http://100.64.0.5:8443/v1/ping" in out, out
    assert "HTTPError 400" in out, out
    assert "ms）——回 422，不写盘" in out, out
    # 机读面：云机拿 `probe` 直接打日志（不用人去翻 hub 日志对时间）。
    probe = st.last[1]["probe"]
    assert probe["url"] == "http://100.64.0.5:8443" and probe["path"] == "/v1/ping"
    assert probe["reason"] == "HTTPError 400" and probe["ms"] >= 0
    # 人读面逐字不变（节点侧按前缀识别 422）。
    assert st.last[1]["error"].startswith("节点 ping 不通")


def test_skip_ping_bypasses_the_gate(cfg_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    called: list[str] = []

    def _boom(url: str, key: str, timeout: float = 3.0, **kw: Any):
        called.append(url)
        raise AssertionError("skipPing 不该调探活")

    _set(monkeypatch, distribution, node_probe=_boom)
    st = _Stub({"id": "n", "url": "http://h:1", "authKey": "k", "skipPing": True})
    st._admin_nodes_register()
    assert called == []
    assert st.last[2] == 200 and st.last[1]["action"] == "created"


# ---------------------------------------------------------------- 本机表节点保护

def test_unmanaged_local_node_is_a_hard_409(cfg_path: Path, ping_ok: None) -> None:
    cfg_path.write_text(
        json.dumps(
            {
                "version": 1,
                "nodes": [{"id": "mac", "url": "http://mac:8443", "authKey": "x", "enabled": True}],
            }
        ),
        encoding="utf-8",
    )
    before = cfg_path.read_bytes()
    st = _Stub({"id": "mac", "url": "http://100.64.0.5:8443", "authKey": "k"})
    st._admin_nodes_register()
    assert st.last[2] == 409 and st.last[1]["error"].startswith("id mac 已被本机表节点占用")
    assert cfg_path.read_bytes() == before


# ---------------------------------------------------------------- F1 状态机 + upsert

def test_new_node_is_managed_enabled_and_keeps_other_keys(cfg_path: Path, ping_ok: None) -> None:
    st = _reg_default(concurrency=94, label="colab-t")
    assert st.last[1] == {"ok": True, "id": "rollout-colab", "action": "created"}
    raw = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert raw["version"] == 1 and raw["rl"]["agent_port"] == 8443  # 只动 nodes[]
    node = raw["nodes"][0]
    assert node == {
        "id": "rollout-colab",
        "url": "http://100.64.0.5:8443",
        "authKey": "k1",
        "managed": True,
        "enabled": True,
        "concurrency": 94,
        "label": "colab-t",
    }


def test_new_node_without_concurrency_omits_the_key(cfg_path: Path, ping_ok: None) -> None:
    """F2：缺省不写 `concurrency`（= 派发按 `ping.cpus`），绝不写 1。"""
    _reg_default()
    assert set(_nodes(cfg_path)[0]) == {"id", "url", "authKey", "managed", "enabled"}


def test_upsert_preserves_console_intent_and_restores_after_clean_shutdown(
    cfg_path: Path, ping_ok: None
) -> None:
    """F1 三路径：会话中停用不被顶；干净收工 ⇒ 再注册恢复；concurrency 归控制台。"""
    _reg_default(concurrency=94)

    # 控制台：停用 + 手工把并发调到 8（模拟控制台 saveConfig 整份回写）
    raw = json.loads(cfg_path.read_text(encoding="utf-8"))
    raw["nodes"][0]["enabled"] = False
    raw["nodes"][0]["concurrency"] = 8
    cfg_path.write_text(json.dumps(raw), encoding="utf-8")

    # 路径 A：会话进行中的停用（无 unregistered_at）⇒ 重注册只换地址，enabled/concurrency 不动
    st = _Stub({"id": "rollout-colab", "url": "http://100.64.0.6:8443", "authKey": "k2"})
    st._admin_nodes_register()
    assert st.last[1]["action"] == "updated"
    node = _nodes(cfg_path)[0]
    assert node["enabled"] is False and node["concurrency"] == 8
    assert node["url"] == "http://100.64.0.6:8443" and node["authKey"] == "k2"

    # 路径 B：干净收工（unregister）⇒ 再注册恢复 enabled=true，concurrency 仍归控制台
    st = _Stub({"id": "rollout-colab"})
    st._admin_nodes_unregister()
    assert st.last[1]["action"] == "unregistered"
    node = _nodes(cfg_path)[0]
    assert node["enabled"] is False and bool(node.get("unregistered_at"))

    st = _Stub({"id": "rollout-colab", "url": "http://100.64.0.7:8443", "authKey": "k3"})
    st._admin_nodes_register()
    assert st.last[1]["action"] == "updated"
    node = _nodes(cfg_path)[0]
    assert node["enabled"] is True and node.get("unregistered_at") is None
    assert node["concurrency"] == 8

    # 路径 C：崩溃退出（无 unregistered_at、enabled 保持 true）⇒ 再注册照旧可用
    st = _Stub({"id": "rollout-colab", "url": "http://100.64.0.8:8443", "authKey": "k4"})
    st._admin_nodes_register()
    node = _nodes(cfg_path)[0]
    assert node["enabled"] is True and node["url"] == "http://100.64.0.8:8443"


def test_push_registration_reenables_after_a_manual_disable(
    cfg_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """★ 2026-10-25 用户口径（两个方向都要）：

    * **人工停用必须保留** —— 云机配额用完时它**不会来注销节点**，人只能手动停；
    * **停用之后再来注册 ⇒ 自动启用** —— 那说明有新的云机/新的传输通道，就绪可用了。

    现场（10:20）：`colab-o` 被停用后重新起会话注册，hub 只回 `updated` 而不翻 enabled，
    ⇒ 派发表空、一个单不派，而云机日志一路正常。

    判据落点：`kind` 缺席（采样节点）**不**翻回（人按过的停用不该被每会话一次的注册顶掉）；
    声明了 push 角色才翻。
    """
    _push_ping(monkeypatch)
    _reg_default(kind="offline_push", label="offline-colab")
    node = _nodes(cfg_path)[0]
    assert node["enabled"] is True and node["offline_push"] is True

    # 人按了停用（控制台整份回写；没有 unregistered_at）
    raw = json.loads(cfg_path.read_text(encoding="utf-8"))
    raw["nodes"][0]["enabled"] = False
    raw["nodes"][0]["concurrency"] = 8  # 控制台手工值，注册不该顶
    cfg_path.write_text(json.dumps(raw), encoding="utf-8")

    # 新会话/新隧道 ⇒ 真注册（带 kind）⇒ 自动启用
    st = _Stub(
        {
            "id": "rollout-colab",
            "url": "http://100.64.0.9:8443",
            "authKey": "k9",
            "kind": "offline_push",
        }
    )
    st._admin_nodes_register()
    assert st.last[2] == 200 and st.last[1]["action"] == "updated", st.last
    assert st.last[1]["dispatchable"] is True, st.last
    node = _nodes(cfg_path)[0]
    assert node["enabled"] is True, node
    assert node["concurrency"] == 8, "控制台手工并发不该被注册顶掉"
    assert node["offline_push"] is True


def test_sampler_registration_does_not_override_a_manual_disable(
    cfg_path: Path, ping_ok: None
) -> None:
    """反面：`kind` 缺席（采样节点每会话都注册）**不得**顶掉人工停用。"""
    _reg_default()
    raw = json.loads(cfg_path.read_text(encoding="utf-8"))
    raw["nodes"][0]["enabled"] = False
    cfg_path.write_text(json.dumps(raw), encoding="utf-8")

    st = _Stub({"id": "rollout-colab", "url": "http://100.64.0.10:8443", "authKey": "k10"})
    st._admin_nodes_register()
    assert st.last[1]["action"] == "updated"
    assert _nodes(cfg_path)[0]["enabled"] is False


def test_unchanged_does_not_rewrite(cfg_path: Path, ping_ok: None) -> None:
    _reg_default()
    before = cfg_path.read_bytes()
    st = _Stub({"id": "rollout-colab", "url": "http://100.64.0.5:8443", "authKey": "k1"})
    st._admin_nodes_register()
    assert st.last[1]["action"] == "unchanged"
    assert cfg_path.read_bytes() == before


def test_atomic_write_leaves_valid_json_and_no_tmp(cfg_path: Path, ping_ok: None) -> None:
    _reg_default()
    json.loads(cfg_path.read_text(encoding="utf-8"))  # 可解析
    leftovers = list(cfg_path.parent.glob("*.tmp"))
    assert leftovers == [], f"原子写不应留临时文件：{leftovers}"


# ---------------------------------------------------------------- unregister / list

def test_unregister_only_touches_managed(cfg_path: Path, ping_ok: None) -> None:
    st = _Stub({"id": "nope"})
    st._admin_nodes_unregister()
    assert st.last[2] == 404

    cfg_path.write_text(
        json.dumps({"nodes": [{"id": "mac", "url": "http://mac:1", "authKey": "x"}]}),
        encoding="utf-8",
    )
    st = _Stub({"id": "mac"})
    st._admin_nodes_unregister()
    assert st.last[2] == 404 and _nodes(cfg_path)[0].get("unregistered_at") is None


def test_list_redacts_authkey_and_filters_managed(cfg_path: Path, ping_ok: None) -> None:
    _reg_default()
    raw = json.loads(cfg_path.read_text(encoding="utf-8"))
    raw["nodes"].append({"id": "mac", "url": "http://mac:1", "authKey": "secret"})
    cfg_path.write_text(json.dumps(raw), encoding="utf-8")

    st = _Stub()
    st._admin_nodes_list()
    body = st.last[1]
    assert body["count"] == 1
    assert body["nodes"][0]["id"] == "rollout-colab"
    # 清单只回这些键（`authKey` 不在其中 = 不回凭证）
    listed = {
        "id",
        "url",
        "label",
        "enabled",
        "concurrency",
        "unregistered_at",
        "gpu_push",
        "offline_push",
    }
    assert set(body["nodes"][0]) <= listed


# ---------------------------------------------------------------- 能力键（kind）
#
# 2026-10-23（plan/push-mode-notebooks §4.2，评审 P0-2/P1-6）：能力键是派发器唯一认的事实，
# 而 `kind` 只是**这一次注册的说法**。三条不可退让的语义：
#   ① `kind` 缺席 ⇒ 能力键原样不动（采样节点每会话都注册，不许抹掉手工挂的 gpu_push）；
#   ② 显式 `kind` ⇒ 先清全部能力键再写本次那一个（切角色不留残键）；
#   ③ 三条 200 出口（created/updated/unchanged）都回显 `capabilities`。


def _push_ping(monkeypatch: pytest.MonkeyPatch) -> tuple[list[str], list[str]]:
    """两个探活面各自记账：push kind 探 `/ping`，采样 kind 探 `/v1/ping`（同一 `node_probe`）。"""
    push_called: list[str] = []
    sample_called: list[str] = []

    def _probe(url: str, key: str, timeout: float = 3.0, *, path: str = "/v1/ping"):
        (push_called if path == "/ping" else sample_called).append(url)
        return {"ok": True, "busy": False}, ""

    _set(monkeypatch, distribution, node_probe=_probe)
    return push_called, sample_called


def test_gpu_push_kind_writes_the_capability_key(
    cfg_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    called, sample = _push_ping(monkeypatch)
    st = _reg_default(kind="gpu_push", label="gpu-colab")
    assert st.last[2] == 200
    assert st.last[1] == {
        "ok": True,
        "id": "rollout-colab",
        "action": "created",
        "kind": "gpu_push",
        "capabilities": ["gpu_push"],
        # 2026-10-25：**声明了 kind** 的注册还要回显「hub 会不会派单」——
        # `enabled=false` 的节点照样 200/updated，只是不进派发表（真机：云机注册成功、
        # 日志一路正常，hub 一个单都不派）。
        "enabled": True,
        "dispatchable": True,
    }
    assert called == ["http://100.64.0.5:8443"], "push kind 必须走 /ping"
    assert sample == [], "push kind 不该碰采样的 /v1/ping"
    node = _nodes(cfg_path)[0]
    assert node["gpu_push"] is True
    assert set(node) & {"kind", "offline_push"} == set(), "kind 只是 wire 值不落盘；旧能力键不得残留"


def test_sampler_registration_without_kind_keeps_capability_keys(
    cfg_path: Path, ping_ok: None
) -> None:
    """P0-2 的回归：不带 kind 的普通注册**不许**抹掉 gpu_push。

    现场形状：控制台手工挂了一台 `gpu_push`，同一台机器又跑采样节点、每会话注册一次。
    """
    cfg_path.write_text(
        json.dumps(
            {
                "nodes": [
                    {
                        "id": "rollout-colab",
                        "url": "http://100.64.0.5:8443",
                        "authKey": "k1",
                        "managed": True,
                        "enabled": True,
                        "gpu_push": True,
                    }
                ]
            }
        ),
        encoding="utf-8",
    )

    st = _reg_default()  # 采样节点：payload 里没有 kind
    assert st.last[1]["action"] == "unchanged"
    assert _nodes(cfg_path)[0]["gpu_push"] is True, "缺席 kind ≠ 声明 sampler"
    assert set(st.last[1]) == {"ok", "id", "action"}, "没带 kind 的旧形状必须逐字节不变"


def test_switching_kind_replaces_the_old_capability_key(
    cfg_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _push_ping(monkeypatch)
    _reg_default(kind="gpu_push")
    assert _nodes(cfg_path)[0]["gpu_push"] is True

    st = _reg_default(kind="offline_push", url="http://100.64.0.6:8791")
    assert st.last[1]["capabilities"] == ["offline_push"]
    node = _nodes(cfg_path)[0]
    assert node["offline_push"] is True
    assert "gpu_push" not in set(node), "旧能力键必须被清掉"

    # 显式转回采样：两个能力键都清掉（否则 GPU 派发器会推离线节点），且探活回到 `/v1/ping`
    _, sample = _push_ping(monkeypatch)
    st = _reg_default(kind="sampler")
    assert st.last[1]["capabilities"] == []
    assert sample, "显式 sampler 必须走采样探活面"
    node = _nodes(cfg_path)[0]
    assert set(node) & set(NODE_CAPABILITIES) == set()


@pytest.mark.parametrize("bad", ["gpu", "GPU_PUSH", "offline", "push", 1, True])
def test_kind_domain(bad: Any, cfg_path: Path, ping_ok: None) -> None:
    st = _reg_default(kind=bad)
    assert st.last[2] == 400 and st.last[1]["error"].startswith("kind 非法")
    assert _nodes(cfg_path) == [], "非法 kind 不得写盘"


def test_unchanged_also_echoes_capabilities(
    cfg_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P1-6：worker 重启后 url/token 都没变 ⇒ 命中 unchanged，也必须回 capabilities。"""
    _push_ping(monkeypatch)
    _reg_default(kind="gpu_push")
    before = cfg_path.read_bytes()
    st = _reg_default(kind="gpu_push")
    assert st.last[1] == {
        "ok": True,
        "id": "rollout-colab",
        "action": "unchanged",
        "kind": "gpu_push",
        "capabilities": ["gpu_push"],
        # 三条出口（created/updated/unchanged）共用同一个应答体 ⇒ `enabled`/`dispatchable`
        # 也必须在这条最常见的路上出现（2026-10-25）。
        "enabled": True,
        "dispatchable": True,
    }
    assert cfg_path.read_bytes() == before


def test_list_exposes_capability_keys(cfg_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _push_ping(monkeypatch)
    _reg_default(kind="offline_push")
    st = _Stub()
    st._admin_nodes_list()
    node = st.last[1]["nodes"][0]
    assert node["offline_push"] is True
    assert "authKey" not in set(node)
