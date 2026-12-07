"""临时任务的运行时能力闸（2026-12-07）：hub 只把 `requires=["torch"]` 的 job 发给
自报 torch 能力的 worker，Paddle 机领不到（避免 `import torch` 当场炸）。"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from common.protocol import CAP_TORCH
from hub.server import JobStore, make_server
from remote.hub_publish import publish_script_job
from remote.job_lifecycle import ClaimSpec, claim_job
from remote.publish_spec import ScriptPublishSpec
from tests.helpers.http_server import serve_fast


def _publish(job_root: Path, jsonl: Path) -> str:
    return str(
        publish_script_job(
            ScriptPublishSpec(
                job_root=job_root,
                jsonl_path=jsonl,
                manifest={
                    "proto": 1,
                    "kind": "script",
                    "commit": "dirty",
                    "seed": "20261207",
                    "script": "probes/x.py",
                    "requires": ["torch"],
                    "argv": [],
                    "inputs": [],
                    "artifacts": [],
                    "timeout_sec": 60,
                },
                code_zip=b"PK\x05\x06" + b"\x00" * 18,
            ),
            allow_single=True,
        )["jid"]
    )


def test_claim_rejects_worker_without_required_runtime(tmp_path):
    job_root = tmp_path / "jobs"
    jsonl = tmp_path / "training_log.jsonl"
    jid = _publish(job_root, jsonl)
    srv = make_server(JobStore(job_root, jsonl), 0, "tok", host="127.0.0.1")
    th = serve_fast(srv)
    th.start()
    base = f"http://127.0.0.1:{srv.server_address[1]}"
    try:
        # 纯 Paddle 机（没有 torch 能力）领不到
        assert claim_job(ClaimSpec(base, "tok", jid, worker_id="w", capabilities=[])) is None
        # torch 机可以
        got = claim_job(
            ClaimSpec(base, "tok", jid, worker_id="w", capabilities=[CAP_TORCH])
        )
        assert got is not None and got.get("status") == "ok"
    finally:
        srv.shutdown()
        th.join(timeout=5)
