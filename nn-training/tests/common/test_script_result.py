"""kind=script 的结果校验守卫（plan/temp-training-jobs.plan.md §3.3，2026-12-07）。

钉四件事：

1. script 结果**不需要** PPO 的 `data_fp` / `init_weights_fp` / `weights_json` /
   `commit_echo`，但 `job_id` 必须一致；
2. `artifacts` 索引与内联 zip **逐成员对账**（独立重实现，不信自述 sha）；
3. 压缩后 zip > 8MB ⇒ 拒收（真实门按 zip 字节判）；
4. PPO/BC 的信封要求**不变**（本早退只对 script 生效）。
"""

from __future__ import annotations

import base64
import hashlib
import io
import sys
import zipfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from common.errors import ProtocolError
from common.manifest import normalize_manifest
from common.protocol import SCRIPT_ARTIFACT_ZIP_MAX, validate_result


def _manifest(jid="abc123def4567890"):
    return normalize_manifest(
        {
            "proto": 1,
            "kind": "script",
            "job_id": jid,
            "runId": f"temp-{jid}",
            "it": 0,
            "commit": "deadbeefcafe",
            "code_sha256": "c" * 64,
            "payload_sha256": "p" * 64,
            "seed": "20261206",
            "script": "probes/hello.py",
            "argv": [],
            "timeout_sec": 60,
        }
    )


def _zip_b64(files: dict[str, bytes], *, compressed=True) -> str:
    buf = io.BytesIO()
    with zipfile.ZipFile(
        buf, "w", zipfile.ZIP_DEFLATED if compressed else zipfile.ZIP_STORED
    ) as zf:
        for name, data in files.items():
            zf.writestr(name, data)
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _result(**over):
    files = {"tmp/out/report.json": b'{"acc": 0.9}'}
    r = {
        "kind": "script",
        "job_id": "abc123def4567890",
        "exit_code": 0,
        "duration_sec": 1.5,
        "timeout": False,
        "log": {"tail": "ok\n", "lines": 1, "truncated": False},
        "artifacts": [
            {
                "path": "tmp/out/report.json",
                "sha256": hashlib.sha256(files["tmp/out/report.json"]).hexdigest(),
                "bytes": len(files["tmp/out/report.json"]),
            }
        ],
        "artifacts_zip_b64": _zip_b64(files),
    }
    r.update(over)
    return r


def test_valid_script_result_roundtrip():
    out = validate_result(_result(), _manifest())
    assert out["artifacts"][0]["path"] == "tmp/out/report.json"
    assert out["timeout"] is False


def test_job_id_must_match():
    with pytest.raises(ProtocolError, match="job_id"):
        validate_result(_result(job_id="someone-else"), _manifest())


def test_forged_artifact_sha_rejected():
    r = _result()
    r["artifacts"][0]["sha256"] = "0" * 64
    with pytest.raises(ProtocolError, match="与 zip 内容不符"):
        validate_result(r, _manifest())


def test_missing_member_rejected():
    r = _result()
    r["artifacts"].append({"path": "tmp/out/ghost.json", "sha256": "0" * 64, "bytes": 1})
    with pytest.raises(ProtocolError, match="不在 artifacts zip 内"):
        validate_result(r, _manifest())


def test_zip_over_8mb_rejected():
    big = b"x" * (SCRIPT_ARTIFACT_ZIP_MAX + 1)
    r = _result(
        artifacts=[{"path": "big.bin", "sha256": hashlib.sha256(big).hexdigest(),
                    "bytes": len(big)}],
        artifacts_zip_b64=_zip_b64({"big.bin": big}, compressed=False),
    )
    with pytest.raises(ProtocolError, match="缩小 --artifact"):
        validate_result(r, _manifest())


def test_timeout_and_exit_code_self_consistent():
    with pytest.raises(ProtocolError, match="自相矛盾"):
        validate_result(_result(timeout=True, exit_code=0), _manifest())
    # 超时 + 负退出码：合法
    ok = validate_result(_result(timeout=True, exit_code=-9), _manifest())
    assert ok["timeout"] is True and ok["exit_code"] == -9


def test_bad_types_rejected():
    with pytest.raises(ProtocolError, match="exit_code"):
        validate_result(_result(exit_code="0"), _manifest())
    with pytest.raises(ProtocolError, match=r"log\.lines"):
        validate_result(_result(log={"tail": "", "lines": -1}), _manifest())


def test_no_artifacts_is_fine():
    out = validate_result(_result(artifacts=[], artifacts_zip_b64=""), _manifest())
    assert out["artifacts"] == []


# ---------------------------------------------------------------- 旧信封不变


def _ppo_manifest():
    return normalize_manifest(
        {
            "proto": 1,
            "runId": "x3-rebirth-a2-1-2",
            "it": 0,
            "job_id": "j-" + "0" * 16,
            "commit": "b" * 12,
            "code_sha256": "c" * 64,
            "course": "{}",
            "course_fp": "d" * 64,
            "reward_formula": {},
            "formula_hash": "e" * 64,
            "metrics_version": 3,
            "gamma": 0.99,
            "lam": 0.95,
            "mode": "per-tick",
            "seed": "f" * 64,
            "epochs": 4,
            "mb": 4,
            "lr": 0.0003,
            "init_weights_fp": "0" * 64,
            "data_fp": "1" * 64,
            "payload_sha256": "2" * 64,
        }
    )


def test_ppo_envelope_still_required():
    with pytest.raises(ProtocolError):
        validate_result({"kind": "script"}, _ppo_manifest())
