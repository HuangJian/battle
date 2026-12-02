"""Shared deterministic hub-push fixtures without monkeypatch setup."""

from __future__ import annotations

import hashlib
import time
from collections.abc import Callable
from pathlib import Path
from typing import Protocol

from common.protocol import normalize_manifest
from hub.queue import make_hub_queue
from hub.store import make_job_store
from remote.push_dispatch import PushDispatcher, PushWorkers
from tests.helpers.push_worker import PAYLOAD


class StoreFace(Protocol):
    def publish(self, job_id: str, manifest: dict, payload: bytes) -> None: ...


class PushHub(Protocol):
    def course_store(self, course: str) -> StoreFace | None: ...

    def get_result(self, job_id: str) -> dict | None: ...

    def job_failure(self, job_id: str) -> dict | None: ...


def make_push_hub(tmp_path: Path, courses: list[str]) -> PushHub:
    """Build an isolated multi-course hub with the standard per-course disk layout."""
    stores = {
        course: make_job_store(
            tmp_path / course / "remote-jobs",
            tmp_path / course / "training_log.jsonl",
        )
        for course in courses
    }
    return make_hub_queue(stores, order=courses)


def quiet(_msg: str) -> None:
    pass


def push_manifest(jid: str, it: int = 1, *, dispatch: str = "push") -> dict:
    """Minimal valid manifest; dispatch marks jobs claimed by the hub push leg."""
    m: dict = {
        "proto": 1,
        "runId": "push-run",
        "it": it,
        "job_id": jid,
        "commit": "c" * 40,
        "code_sha256": "z" * 64,
        "course": '// course jsonc\n{"reward": {"formula": "score"}}',
        "course_fp": "f" * 64,
        "reward_formula": "score",
        "formula_hash": "h" * 40,
        "metrics_version": 1,
        "gamma": 0.995,
        "lam": 0.95,
        "mode": "per-tick",
        "seed": "s" * 64,
        "epochs": 2,
        "mb": 512,
        "lr": 3e-4,
        "init_weights_fp": "w" * 64,
        "data_fp": "d" * 64,
        "payload_sha256": "p" * 64,
    }
    if dispatch:
        m["dispatch"] = dispatch
    return normalize_manifest(m)


def publish_push(
    hub: PushHub, course: str, jid: str, it: int = 1, *, dispatch: str = "push"
) -> dict:
    """Publish through the real store with the payload hash the fake worker verifies."""
    m = push_manifest(jid, it, dispatch=dispatch)
    m["payload_sha256"] = hashlib.sha256(PAYLOAD).hexdigest()
    store = hub.course_store(course)
    assert store is not None
    store.publish(jid, m, PAYLOAD)
    return m


def wait_until(pred: Callable[[], bool], *, timeout: float = 5.0, step: float = 0.02) -> bool:
    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return True
        # sleep-ok: 轮询步长（等的是谓词/状态，超时只当挂起兜底）
        time.sleep(step)
    return bool(pred())


# Local HTTP normally answers in <5ms; loaded xdist workers need room to avoid false misses.
PING_TIMEOUT = 2.0


def pump(
    disp: PushDispatcher, pred: Callable[[], bool], *, timeout: float = 20.0, step: float = 0.02
) -> bool:
    """Drive explicit ticks until pred holds, keeping assertions and dispatch in one thread."""
    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return True
        disp.tick()
        # sleep-ok: 轮询步长（打拍节奏：等的是谓词/状态，超时只当挂起兜底）
        time.sleep(step)
    return bool(pred())


def push_workers(tmp_path: Path, factory, *specs, now_fn=None) -> PushWorkers:
    """Build an isolated registry so tests never consume the repository's real node list."""
    ws = PushWorkers(
        tmp_path / "push-config.json",
        log=quiet,
        ping_sec=0.0,
        ping_timeout=PING_TIMEOUT,
        now_fn=now_fn if now_fn is not None else time.time,
    )
    for i, (w, kw) in enumerate(specs):
        ws.add({"id": kw.pop("id", f"g{i}"), "url": w.url, "authKey": "sekret", **kw})
    return ws
