"""payload 级内容寻址缓存：push 侧探针 / 428 / 服务端读取（plan/minimize-payload §4.6/M5）。

pull 侧的命中/损坏回源在 `test_download_split.py`；本文件钉 push 这条线：

  1. `/payload-sha` 命中 ⇒ `submit_job` 不把 payload 放进 body（v2 的 payload 段长度为 0）；
  2. 节点 428 `payload-missing` ⇒ 下一轮补上 payload，且**不**顺手把 code 也置真；
  3. 服务端在 body 无 payload 时按 manifest sha 从本地缓存取；缓存没有则 428（不静默跑空）。

缓存键的唯一权威是 `manifest.payload_sha256`，job id 不参与。
"""

from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path

import pytest

from common.ports import PortPair
from common.protocol import normalize_manifest, unpack_job_v2
from remote import job_fs
from remote.push_client import JobUpload, submit_job
from remote.worker_server import WorkerServerState, decode_job_body
from tests.helpers.push_fixtures import push_manifest


# P0-8 第一百五十九刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)





def _sha(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _manifest(jid: str, payload: bytes) -> dict:
    m = push_manifest(jid)
    m["payload_sha256"] = _sha(payload)
    return normalize_manifest(m)


def _json_body(man: dict, *, payload: bytes | None) -> bytes:
    body: dict = {"manifest": man, "code_b64": base64.b64encode(b"code").decode("ascii")}
    if payload is not None:
        body["payload_b64"] = base64.b64encode(payload).decode("ascii")
    return json.dumps(body, ensure_ascii=False).encode("utf-8")


@pytest.fixture
def payload_probe(monkeypatch: pytest.MonkeyPatch):
    """把两条缓存探针固定为命中，并收集 POST 体（避免每条用例重抄一遍）。"""
    import remote.push_client as pc

    hits = {"payload": True, "code": True}
    bodies: list[dict] = []
    posts = {"n": 0}

    def fake_request(url, token, path, *, data=None, method=None, headers=None, timeout=30.0):
        if path.startswith("/payload-sha"):
            return 200, json.dumps({"cached": hits["payload"]}).encode()
        if path.startswith("/code-sha"):
            return 200, json.dumps({"cached": hits["code"]}).encode()
        assert data is not None
        bodies.append(unpack_job_v2(data))
        posts["n"] += 1
        return 202, b'{"status":"accepted"}'

    _set(monkeypatch, pc, WIRE=PortPair(fake_request))
    _set(monkeypatch, pc.time, sleep=lambda _s: None)
    return hits, bodies, posts


def test_payload_cache_hit_skips_payload_segment(payload_probe) -> None:
    _hits, bodies, _posts = payload_probe
    payload, code = b"payload-bytes", b"code-bytes"
    out = submit_job(
        "http://node",
        "tok",
        JobUpload(manifest=_manifest("j" * 16, payload), payload_zip=payload, code_zip=code),
    )
    assert len(bodies) == 1
    assert bodies[0]["payload_b64"] == "", "缓存命中时 v2 的 payload 段必须是空的"
    assert out["payload_bytes"] == 0


def test_payload_missing_428_retries_with_payload(payload_probe, monkeypatch) -> None:
    hits, bodies, _posts = payload_probe
    hits["payload"] = True  # 探针误报命中；节点 428 会翻面
    payload, code = b"payload-428", b"code-428"
    import remote.push_client as pc

    real_request = pc.WIRE.request
    attempts = {"n": 0}
    first: list[dict] = []

    def fake_request(url, token, path, *, data=None, method=None, headers=None, timeout=30.0):
        if path == "/job":
            attempts["n"] += 1
            if attempts["n"] == 1:
                assert data is not None
                first.append(unpack_job_v2(data))
                return 428, b'{"error":"payload-missing"}'
        return real_request(
            url, token, path, data=data, method=method, headers=headers, timeout=timeout
        )

    # 探针继续答命中（模拟「节点刚清掉缓存」的竞态）；428 必须让本轮补传。
    _set(monkeypatch, pc, WIRE=PortPair(fake_request))
    out = submit_job(
        "http://node",
        "tok",
        JobUpload(manifest=_manifest("k" * 16, payload), payload_zip=payload, code_zip=code),
    )
    assert attempts["n"] == 2
    assert first[0]["payload_b64"] == ""
    assert bodies[-1]["payload_b64"] == base64.b64encode(payload).decode("ascii")
    assert out["payload_bytes"] == len(payload)


def test_server_reads_payload_from_cache_when_body_omits_it(tmp_path: Path) -> None:
    payload = b"cached-corpus"
    man = _manifest("c" * 16, payload)
    state = WorkerServerState(tmp_path / "work")
    assert job_fs.cache_payload(state.work_dir, _sha(payload), payload) is True
    fields, err = decode_job_body(_json_body(man, payload=None), state, lambda _m: None)
    assert err is None
    assert fields["payload_zip"] == payload


def test_server_428_when_payload_is_neither_sent_nor_cached(tmp_path: Path) -> None:
    payload = b"missing-corpus"
    man = _manifest("d" * 16, payload)
    state = WorkerServerState(tmp_path / "work")
    fields, err = decode_job_body(_json_body(man, payload=None), state, lambda _m: None)
    assert fields == {}
    assert err is not None and err[1] == 428
    assert err[0]["error"] == "payload-missing"


def test_server_428_when_the_cached_payload_is_corrupt(tmp_path: Path) -> None:
    """缓存文件与 sha 不符 ⇒ 删掉并 428，绝不把坏字节当语料跑（§1.3-4 响亮失败）。"""
    payload = b"corrupt-corpus"
    sha = _sha(payload)
    man = _manifest("e" * 16, payload)
    state = WorkerServerState(tmp_path / "work")
    cache = job_fs.payload_cache_path(state.work_dir, sha)
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_bytes(b"not-the-payload")
    fields, err = decode_job_body(_json_body(man, payload=None), state, lambda _m: None)
    assert fields == {}
    assert err is not None and err[1] == 428
    assert err[0]["error"] == "payload-missing"
    assert not cache.exists(), "损坏的缓存必须被删掉，否则下一轮探针仍会答命中"
