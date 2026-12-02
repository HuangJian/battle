"""test_job_code_refresh.py — hub 重启刷新「已发布、未回传结果」job 的代码（2026-12-02）。"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from hub.job_code_refresh import refresh_unresulted_job_code


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _job(
    root: Path,
    jid: str,
    *,
    kind: str = "ppo",
    result: bool = False,
    fail: bool = False,
    code_sha: str = "old-code-sha",
    ts_sha: str = "old-ts-sha",
) -> Path:
    jd = root / jid
    jd.mkdir(parents=True)
    m = {"kind": kind, "code_sha256": code_sha, "ts_code_sha256": ts_sha}
    (jd / "manifest.json").write_text(json.dumps(m), encoding="utf-8")
    (jd / "code.zip").write_bytes(b"old code")
    (jd / "ts_code.zip").write_bytes(b"old ts")
    if result:
        (jd / "result").mkdir()
        (jd / "result" / "result.json").write_text("{}", encoding="utf-8")
    if fail:
        (jd / "fail.json").write_text("{}", encoding="utf-8")
    return jd


def _snap(tmp_path: Path) -> SimpleNamespace:
    code = tmp_path / "code.new.zip"
    code.write_bytes(b"new code")
    ts = tmp_path / "ts.new.zip"
    ts.write_bytes(b"new ts")
    return SimpleNamespace(
        zip_path=code, sha256=_sha(b"new code"), ts_zip_path=ts, ts_sha256=_sha(b"new ts")
    )


def test_only_unresulted_ppo_jobs_are_refreshed_and_idempotent(tmp_path: Path) -> None:
    root = tmp_path / "remote-jobs"
    root.mkdir()
    snap = _snap(tmp_path)
    pending = _job(root, "a" * 16)
    done = _job(root, "b" * 16, result=True)
    failed = _job(root, "c" * 16, fail=True)
    bc = _job(root, "d" * 16, kind="bc")
    no_key = _job(root, "e" * 16, code_sha="")
    logs: list[str] = []

    counts = refresh_unresulted_job_code({"course": root}, snap, log=logs.append)

    assert counts == {"updated": 1, "skipped": 4}, logs
    assert (pending / "code.zip").read_bytes() == b"new code"
    assert (pending / "ts_code.zip").read_bytes() == b"new ts"
    m = json.loads((pending / "manifest.json").read_text(encoding="utf-8"))
    assert m["code_sha256"] == _sha(b"new code")
    assert m["ts_code_sha256"] == _sha(b"new ts")
    assert pending.name == "a" * 16, "目录名 = job_id，刷新不许改身份"
    for jd in (done, failed, bc, no_key):
        assert (jd / "code.zip").read_bytes() == b"old code", jd

    # 幂等：同快照再跑一遍什么都不做
    again = refresh_unresulted_job_code({"course": root}, snap, log=logs.append)
    assert again["updated"] == 0


def test_missing_snapshot_zip_changes_nothing(tmp_path: Path) -> None:
    root = tmp_path / "remote-jobs"
    root.mkdir()
    jd = _job(root, "f" * 16)
    logs: list[str] = []
    snap = SimpleNamespace(
        zip_path=tmp_path / "missing.zip", sha256="deadbeef", ts_zip_path=None, ts_sha256=""
    )
    counts = refresh_unresulted_job_code({"course": root}, snap, log=logs.append)
    assert counts == {"updated": 0, "skipped": 0}
    assert (jd / "code.zip").read_bytes() == b"old code"
    assert any("不可用" in line for line in logs)
