"""Shared worker-loop fixtures with a deterministic fake hub."""

from __future__ import annotations

import threading
import time
from pathlib import Path

import pytest

from remote import job_round as JR
from remote import worker as W
from remote.worker import WorkerLoopSpec


# P0-8 第一百五十七刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)




#: 一轮之内与 hub 打交道的那批名字，**实现与调用点都在 `remote/job_round.py`**（S4 第十刀把
#: `run_one_round` 从 worker 搬走）。所以要拦它们必须 patch **该模块**：patch `remote.worker.X`
#: 是**静默空操作**（worker 只是转发面，没人再读它）——那是本文件并入时踩到的第一个坑
#: （真 HTTP 打到 `http://hub` ⇒ 退避重试把用例拖成 9.9s）。
_HUB_FACES = ("job_ready", "start_cancel_watcher", "heartbeat")


def job(jid: str) -> dict:
    return {"job_id": jid, "manifest": {"job_id": jid}, "status": "ok", "lease_token": f"t-{jid}"}


def patch_hub(monkeypatch: pytest.MonkeyPatch, jobs: list[dict]) -> None:
    """把 worker_loop 的 hub 面全换成假的（只剩我们要测的那条路径是真的）。

    分档：`acquire_job` / `release_cloud_machine` / `post_result` 的调用点仍在 `worker` 命名
    空间（宿主），而那三个一轮之内才用的面（`_HUB_FACES`）住在 `remote.job_round`。
    """
    seq = list(jobs)
    _set(monkeypatch, W, raising=True, acquire_job=lambda *a, **k: seq.pop(0) if seq else None)
    _set(monkeypatch, JR, **{name: (lambda *a, **k: None) for name in _HUB_FACES})
    _set(monkeypatch, W, raising=True, release_cloud_machine=lambda *a, **k: None)
    # 回传也必须假（缺省 async：真 POST 会撞 502 然后退避重试 2+4+8+16s ⇒ 用例等成钟表）
    _set(monkeypatch, W, raising=True, post_result=lambda *a, **k: 200)


def run_loop(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    records: list[tuple[str, float]],
    fail_with: dict[str, BaseException],
    lock: threading.Lock,
    logs: list[str] | None = None,
) -> float:
    """跑一遍 worker_loop；`records` 记 `(jid, 开算时刻)`，`fail_with` 里的 jid 抛给定异常。"""

    def _run_job(spec):
        jid = spec.job["job_id"]
        with lock:
            records.append((jid, time.time()))
        boom = fail_with.get(jid)
        if boom is not None:
            raise boom
        return {"job_id": jid}

    _set(monkeypatch, W, raising=True, run_job=_run_job)
    t0 = time.time()
    W.worker_loop(
        WorkerLoopSpec(
            base_url="http://hub",
            token="tok",
            work_dir=tmp_path,
            poll_sec=0.0,
            max_idle_sec=0.2,
            prefetch_depth=0,  # 预取线程与本用例无关（省一条线程）
            log=(logs if logs is not None else []).append,
        )
    )
    return time.time() - t0
