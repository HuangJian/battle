"""`/jobs/{id}/status` 必须按 script 的 exit_code 判 failed（2026-12-07 用户报障）。

旧实现只看 `result/result.json` 在不在 ⇒ `state=done`，崩溃的临时任务在控制台显示「完成」。
受理时旁挂 `result/exit_code`，status 读它；旧结果没有旁挂 ⇒ 保持旧语义（done）。
"""

from __future__ import annotations

import json
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from hub.server import JobStore, make_server
from remote.hub_publish import publish_script_job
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


def test_status_reflects_script_exit_code(tmp_path):
    job_root = tmp_path / "jobs"
    jsonl = tmp_path / "training_log.jsonl"
    jid = _publish(job_root, jsonl)
    jd = job_root / jid
    (jd / "result").mkdir()
    (jd / "result" / "result.json").write_text('{"exit_code": 1}', encoding="utf-8")
    (jd / "result" / "exit_code").write_text("1", encoding="utf-8")

    srv = make_server(JobStore(job_root, jsonl), 0, "tok", host="127.0.0.1")
    th = serve_fast(srv)
    th.start()
    try:
        req = urllib.request.Request(
            f"http://127.0.0.1:{srv.server_address[1]}/jobs/{jid}/status",
            headers={"Authorization": "Bearer tok"},
        )

        def state() -> str:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return str(json.loads(resp.read())["state"])

        assert state() == "failed"
        (jd / "result" / "exit_code").write_text("0", encoding="utf-8")
        assert state() == "done"
        (jd / "result" / "exit_code").unlink()
        assert state() == "done"  # 旧结果（无旁挂）保持旧语义
    finally:
        srv.shutdown()
        th.join(timeout=5)
