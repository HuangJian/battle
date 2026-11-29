"""Shared loopback hub construction and JSON HTTP client fixtures."""

from __future__ import annotations

import json
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import Protocol

from common.protocol import AUTH_HEADER
from hub.server import make_server
from hub.store import make_job_store
from hub.store_leases import LeaseSpec
from tests.helpers.http_server import serve_fast


class HubStore(Protocol):
    jsonl_path: Path

    def offline_run_dir(self, run_id: str) -> Path: ...

    def claimable_job_ids(self) -> list[str]: ...

    def publish(self, job_id: str, manifest: dict, payload: bytes) -> None: ...

    def claim(self, spec: LeaseSpec) -> str | None: ...

    def store_result(self, job_id: str, result: dict) -> bool: ...


def boot_hub(
    tmp_path: Path, token: str = "sekret"
) -> tuple[str, HubStore, ThreadingHTTPServer, threading.Thread]:
    """Start an isolated loopback hub and return its URL, store, server and thread."""
    store = make_job_store(tmp_path / "jobs", tmp_path / "training_log.jsonl")
    srv = make_server(store, 0, token, host="127.0.0.1")
    port = srv.server_address[1]
    th = serve_fast(srv)
    th.start()
    return f"http://127.0.0.1:{port}", store, srv, th


def http_json(
    base_url: str,
    token: str,
    path: str,
    method: str = "GET",
    data: bytes | None = None,
    extra_headers: dict[str, str] | None = None,
) -> tuple[int, dict]:
    headers = {AUTH_HEADER: f"Bearer {token}"}
    if extra_headers:
        headers.update(extra_headers)
    req = urllib.request.Request(
        base_url + path,
        data=data,
        headers=headers,
        method=method,
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode("utf-8"))
        except ValueError:
            return e.code, {}
