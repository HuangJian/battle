"""dev-code bundle/push 契约（fake node_request，不打网络）。"""

from __future__ import annotations

import gzip
import json
from pathlib import Path

import pytest

from remote import dev_code


def _repo(tmp_path: Path) -> Path:
    root = tmp_path / "repo"
    (root / "src" / "nn" / "conv" / "prebuilt").mkdir(parents=True)
    (root / "sampler").mkdir()
    (root / "tools").mkdir()
    (root / "src" / "a.ts").write_text("export const a = 1\n", encoding="utf-8")
    (root / "sampler" / "codehash-files.txt").write_text("src/a.ts\n", encoding="utf-8")
    return root


def _bundle(new: str, body: bytes = b"body") -> dev_code.PackedBundle:
    return dev_code.PackedBundle(code_hash=new, digest="c" * 64, body=body, files=2, raw_bytes=10)


def test_pack_dev_bundle_separates_code_hash_and_digest(tmp_path: Path) -> None:
    root = _repo(tmp_path)
    first = dev_code.pack_dev_bundle(root)
    second = dev_code.pack_dev_bundle(root)
    assert first.body == second.body
    assert first.code_hash == second.code_hash

    payload = json.loads(gzip.decompress(first.body))
    assert payload["v"] == 1
    assert payload["codeHash"] == first.code_hash
    assert payload["digest"] == first.digest
    assert payload["codeHash"] != payload["digest"]
    paths = [entry["p"] for entry in payload["entries"]]
    assert set(paths) >= {"src/a.ts", "sampler/codehash-files.txt"}
    assert paths == sorted(paths)


def test_ensure_sync_off_is_old_reference_and_no_push() -> None:
    calls: list[tuple] = []
    nodes = [{"id": "self", "url": "http://127.0.0.1:1", "authKey": "k"}]
    probes: list[tuple[str, dict | None]] = [("self", {"codeHash": "a" * 64})]
    out = dev_code.ensure_cluster_code(
        nodes,
        probes,
        sync=False,
        hooks=dev_code.CodeSyncHooks(request=lambda *a, **k: calls.append((a, k)) or (500, b"")),
    )
    assert out.mode == "off"
    assert out.expected == "a" * 64
    assert calls == []


def test_ensure_pushes_mismatched_node_and_repings() -> None:
    old, new = "a" * 64, "b" * 64
    pings = {
        "n1": {"codeHash": old, "devCodeSupport": True},
        "n2": {"codeHash": new, "devCodeSupport": True},
    }
    calls: list[tuple] = []
    pushed = False

    def fake_request(url: str, key: str, timeout: float, **kwargs):
        nonlocal pushed
        calls.append((url, kwargs))
        if kwargs.get("method") == "POST":
            pushed = True
            pings["n1"] = {"codeHash": new}
            return 200, b'{"ok":true}'
        return 200, b'{"cached":false,"active":false}'

    def fake_ping(url: str, key: str, timeout: float = 0):
        nid = url.rsplit("/", 1)[-1]
        return {**pings[nid], "devCodeSupport": True}

    nodes = [
        {"id": "n1", "url": "http://n1", "authKey": "k"},
        {"id": "n2", "url": "http://n2", "authKey": "k"},
    ]
    probes: list[tuple[str, dict | None]] = [
        ("n1", {"codeHash": old, "devCodeSupport": True}),
        ("n2", {"codeHash": new, "devCodeSupport": True}),
    ]
    out = dev_code.ensure_cluster_code(
        nodes,
        probes,
        sync=True,
        hooks=dev_code.CodeSyncHooks(
            expected_hash=new,
            pack=lambda: _bundle(new),
            request=fake_request,
            ping=fake_ping,
        ),
    )
    assert pushed
    assert out.mode == "dev"
    assert out.expected == new
    assert out.pushed == ("n1",)
    assert out.probes == [
        ("n1", {"codeHash": new, "devCodeSupport": True}),
        ("n2", {"codeHash": new, "devCodeSupport": True}),
    ]
    assert len([c for c in calls if c[1].get("method") == "POST"]) == 1


def test_ensure_skips_nodes_without_dev_code_capability() -> None:
    """能力位门：旧 agent / `--dev-code` 关闭 ⇒ 不打包、不探针、不 POST。"""
    new = "b" * 64
    calls: list[tuple] = []
    logs: list[str] = []

    def fake_request(*args, **kwargs):
        calls.append((args, kwargs))
        return 200, b'{"ok":true}'

    out = dev_code.ensure_cluster_code(
        [{"id": "old", "url": "http://old"}, {"id": "off", "url": "http://off"}],
        [
            ("old", {"codeHash": "a" * 64}),
            ("off", {"codeHash": "a" * 64, "devCodeSupport": False}),
        ],
        sync=True,
        log=logs.append,
        hooks=dev_code.CodeSyncHooks(
            expected_hash=new,
            pack=lambda: (_ for _ in ()).throw(AssertionError("must not pack")),
            request=fake_request,
        ),
    )
    assert out.mode == "local-only"
    assert out.expected == new
    assert calls == []
    assert out.unsupported == ("old", "off")


def test_ensure_partial_push_failure_isolated_and_all_failure_local_only() -> None:
    """单节点 401/超时只排除它；全失败仍返回 desired + local-only。"""
    old, new = "a" * 64, "b" * 64
    nodes = [
        {"id": "n1", "url": "http://n1", "authKey": "k"},
        {"id": "n2", "url": "http://n2", "authKey": "k"},
    ]
    probes: list[tuple[str, dict | None]] = [
        ("n1", {"codeHash": old, "devCodeSupport": True}),
        ("n2", {"codeHash": old, "devCodeSupport": True}),
    ]
    pings = {
        "n1": {"codeHash": old},
        "n2": {"codeHash": new},
    }

    def request(url: str, key: str, timeout: float, **kwargs):
        if kwargs.get("method") == "POST":
            return (500, b"boom") if "n1" in url else (200, b'{"ok":true}')
        return 200, b'{"cached":false,"active":false}'

    def ping(url: str, key: str, timeout: float = 0):
        return pings[url.rsplit("/", 1)[-1]]

    hooks = dev_code.CodeSyncHooks(
        expected_hash=new,
        pack=lambda: _bundle(new),
        request=request,
        ping=ping,
    )
    out = dev_code.ensure_cluster_code(nodes, probes, sync=True, hooks=hooks)
    assert out.mode == "dev"
    assert out.pushed == ("n2",)
    assert out.failed == (("n1", "HTTP 500: boom"),)
    assert out.expected == new

    # 全部推送失败：不拿旧节点凑数，协调器本轮只能走 local-only。
    def all_fail(url: str, key: str, timeout: float, **kwargs):
        return 401, b"unauthorized"

    out2 = dev_code.ensure_cluster_code(
        nodes,
        [("n1", {"codeHash": old, "devCodeSupport": True})],
        sync=True,
        hooks=dev_code.CodeSyncHooks(
            expected_hash=new,
            pack=lambda: _bundle(new),
            request=all_fail,
            ping=lambda *a, **k: {"codeHash": old},
        ),
    )
    assert out2.mode == "local-only"
    assert out2.pushed == () and out2.cached == ()
    assert {nid for nid, _ in out2.failed} == {"n1"}


def test_ensure_post_push_ping_mismatch_excludes_node() -> None:
    """节点回 200 但自报仍是旧 hash（旧进程还在听）⇒ 不得算 dev。"""
    old, new = "a" * 64, "b" * 64
    out = dev_code.ensure_cluster_code(
        [{"id": "n1", "url": "http://n1", "authKey": "k"}],
        [("n1", {"codeHash": old, "devCodeSupport": True})],
        sync=True,
        hooks=dev_code.CodeSyncHooks(
            expected_hash=new,
            pack=lambda: _bundle(new),
            request=lambda *a, **k: (200, b'{"ok":true}'),
            ping=lambda *a, **k: {"codeHash": old},
        ),
    )
    assert out.mode == "local-only"
    assert out.pushed == () and out.cached == ()
    assert out.failed and "post-push codeHash" in out.failed[0][1]


def test_ensure_repushes_after_node_restart() -> None:
    """节点中途重启回旧 hash：下一轮仍会重推（内容寻址只影响已激活的快照）。"""
    old, new = "a" * 64, "b" * 64
    pings = {"n1": {"codeHash": old}}
    packs = 0

    def pack() -> dev_code.PackedBundle:
        nonlocal packs
        packs += 1
        return _bundle(new)

    def request(url: str, key: str, timeout: float, **kwargs):
        if kwargs.get("method") == "POST":
            pings["n1"] = {"codeHash": new}
            return 200, b'{"ok":true}'
        return 200, b'{"cached":false,"active":false}'

    def ping(url: str, key: str, timeout: float = 0):
        return pings["n1"]

    hooks = dev_code.CodeSyncHooks(expected_hash=new, pack=pack, request=request, ping=ping)
    for _ in range(2):
        pings["n1"] = {"codeHash": old}
        out = dev_code.ensure_cluster_code(
            [{"id": "n1", "url": "http://n1", "authKey": "k"}],
            [("n1", {"codeHash": old, "devCodeSupport": True})],
            sync=True,
            hooks=hooks,
        )
        assert out.mode == "dev" and out.pushed == ("n1",)
    assert packs == 2


def test_ensure_pack_failure_is_local_only() -> None:
    def fail() -> dev_code.PackedBundle:
        raise dev_code.DevCodeError("boom")

    out = dev_code.ensure_cluster_code(
        [{"id": "n1", "url": "http://n1"}],
        [("n1", {"codeHash": "b" * 64, "devCodeSupport": True})],
        sync=True,
        hooks=dev_code.CodeSyncHooks(expected_hash="a" * 64, pack=fail),
    )
    assert out.mode == "local-only"
    assert out.expected == "a" * 64
    assert out.failed == (("pack", "boom"),)
