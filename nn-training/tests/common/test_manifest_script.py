"""kind=script 的契约守卫（plan/temp-training-jobs.plan.md §3.1，2026-12-07）。

钉四件事：

1. **独立契约**——script manifest 只要求自己的必填集（不套 PPO 的 course/reward/γ/λ/
   init_weights/data_fp），`normalize_manifest` 在进入 PPO 模型前早退；
2. **路径守卫**——`script` / `inputs[].src|mount` / `artifacts[]` 一律相对路径（拒绝对路径、
   盘符、反斜杠、`..`）；`argv` 必须是数组（防「字符串拼命令」注入）；
3. **旧契约零变化**——PPO/BC manifest 经 `normalize_manifest` 的前后形状由内联快照钉死
   （仓库此前没有这类 golden，本文件是新建的基线）；
4. **枚举同步**——`MANIFEST_KINDS` / `KIND_ROLES` / `BOTH_ROLE_KINDS` 三份集合一致。
"""

from __future__ import annotations

import copy
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from common.errors import ProtocolError
from common.manifest import (
    BOTH_ROLE_KINDS,
    KIND_ROLES,
    KIND_SCRIPT,
    MANIFEST_KINDS,
    normalize_manifest,
)


def _script_manifest(**over):
    m = {
        "proto": 1,
        "kind": "script",
        "job_id": "abc123def4567890",
        "runId": "temp-abc123",
        "it": 0,
        "commit": "deadbeefcafe",
        "code_sha256": "c" * 64,
        "payload_sha256": "p" * 64,
        "seed": "20261206",
        "script": "probes/p1c_v2_goal_action.py",
        "argv": ["--limit", "2", "--epochs", "1"],
        "timeout_sec": 1800,
        "inputs": [
            {"src": "tmp/goal-corpus-v2", "sha256": "a" * 64, "bytes": 2600000000}
        ],
        "artifacts": ["tmp/p1c-*/report.json"],
    }
    m.update(over)
    return m


def _ppo_manifest():
    """最小合法 PPO manifest（与 tests/common/test_manifest_split.py 的 fixture 同形）。"""
    return {
        "proto": 1,
        "runId": "x3-rebirth-a2-1-2",
        "it": 3,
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


def _bc_manifest():
    return {
        "proto": 1,
        "kind": "bc",
        "runId": "bc-run-1-2",
        "it": 0,
        "job_id": "k-" + "0" * 16,
        "commit": "b" * 12,
        "code_sha256": "c" * 64,
        "course": "{}",
        "course_fp": "d" * 64,
        "mode": "bc",
        "arch": "student",
        "seed": "f" * 64,
        "epochs": 2,
        "mb": 8,
        "lr": 0.001,
        "init_weights_fp": "bc",
        "data_fp": "1" * 64,
        "payload_sha256": "2" * 64,
    }


# ---------------------------------------------------------------- 1. 独立契约


def test_script_manifest_defaults_and_roundtrip():
    out = normalize_manifest(_script_manifest())
    assert out["kind"] == KIND_SCRIPT
    assert out["timeout_sec"] == 1800  # 缺省补齐
    assert out["python"] == "venv"
    assert out["inputs"][0]["mount"] == "tmp/goal-corpus-v2"  # mount 缺省 = src
    assert out["artifacts"] == ["tmp/p1c-*/report.json"]


def test_script_manifest_does_not_require_ppo_fields():
    # 不带 course/reward/gamma/lam/init_weights/data_fp/mode 也必须合法——这是独立契约的意义。
    out = normalize_manifest(_script_manifest())
    for k in ("course", "course_fp", "reward_formula", "gamma", "lam", "mode",
              "init_weights_fp", "data_fp", "epochs", "mb", "lr"):
        assert k not in out, f"script manifest 不该凭空长出 PPO 字段 {k}"


@pytest.mark.parametrize("missing", ["script", "argv", "seed", "payload_sha256"])
def test_script_manifest_missing_required_rejected(missing):
    m = _script_manifest()
    del m[missing]
    with pytest.raises(ProtocolError):
        normalize_manifest(m)


# ---------------------------------------------------------------- 2. 路径守卫


@pytest.mark.parametrize(
    "bad",
    [
        "../evil.py",
        "/abs/path.py",
        "C:/win/path.py",
        "c:relative.py",
        r"probes\windows.py",
        "probes/../../evil.py",
    ],
)
def test_script_path_guard_rejects(bad):
    with pytest.raises(ProtocolError):
        normalize_manifest(_script_manifest(script=bad))


@pytest.mark.parametrize("bad", ["../corpus", "/etc", r"tmp\x", "C:/x"])
def test_inputs_src_guard_rejects(bad):
    with pytest.raises(ProtocolError):
        normalize_manifest(
            _script_manifest(inputs=[{"src": bad, "sha256": "a" * 64, "bytes": 1}])
        )


def test_artifacts_guard_rejects():
    with pytest.raises(ProtocolError):
        normalize_manifest(_script_manifest(artifacts=["../out/report.json"]))
    with pytest.raises(ProtocolError):
        normalize_manifest(_script_manifest(artifacts=["/abs/report.json"]))


def test_argv_must_be_list_not_string():
    with pytest.raises(ProtocolError):
        normalize_manifest(_script_manifest(argv="--limit 2"))
    with pytest.raises(ProtocolError):
        normalize_manifest(_script_manifest(argv=[1, 2]))


def test_timeout_bounds():
    with pytest.raises(ProtocolError):
        normalize_manifest(_script_manifest(timeout_sec=0))
    with pytest.raises(ProtocolError):
        normalize_manifest(_script_manifest(timeout_sec=3601))
    assert normalize_manifest(_script_manifest(timeout_sec=3600))["timeout_sec"] == 3600


def test_python_engine_whitelist():
    with pytest.raises(ProtocolError):
        normalize_manifest(_script_manifest(python="system"))


def test_input_sha_shape_and_bytes():
    with pytest.raises(ProtocolError):
        normalize_manifest(
            _script_manifest(inputs=[{"src": "tmp/c", "sha256": "xyz", "bytes": 1}])
        )
    with pytest.raises(ProtocolError):
        normalize_manifest(
            _script_manifest(inputs=[{"src": "tmp/c", "sha256": "a" * 64, "bytes": -1}])
        )


# ---------------------------------------------------------------- 3. 旧契约零变化


def _snapshot(m: dict) -> str:
    return json.dumps(normalize_manifest(copy.deepcopy(m)), sort_keys=True, ensure_ascii=False)


def test_ppo_manifest_snapshot_unchanged():
    """内联 golden：PPO manifest 的归一化形状**逐字段**钉死（仓库此前没有这类基线）。"""
    expected = _ppo_manifest() | {
        "kind": "ppo",
        "kl_coef": 0.0,
        "kl_cap": None,
        "ent_coef": None,
        "adv_norm": "auto",
        "normalize_ret": False,
        "kickstart_kl": 0.0,
        "ref_weights_b64": "",
        "ref_weights_fp": "",
        "shuffle": True,
        "ppo_loader": "eager",
        "schedule_raw": [],
        "opt_init": "",
        "per_stage_quota": 0,
        "opt_sha": "",
        "ref_sha": "",
        "opt_bytes": 0,
        "ref_bytes": 0,
        "demo_sha": "",
        "demo_bc_coef": 0.0,
        "demo_per_mb": 0,
        "slim": False,
    }
    out = normalize_manifest(_ppo_manifest())
    assert out == expected
    # 幂等：归一化两次形状不变（未知键保留）
    assert normalize_manifest(copy.deepcopy(out)) == out


def test_bc_manifest_snapshot_unchanged():
    out = normalize_manifest(_bc_manifest())
    # 关键旧语义：bc 豁免 gamma/lam，mode 必须是 bc，默认值补齐
    assert out["kind"] == "bc"
    assert out["mode"] == "bc"
    assert "gamma" not in out
    assert out["arch"] == "student"
    assert out["adv_norm"] == "auto"
    assert normalize_manifest(out) == out


# ---------------------------------------------------------------- 4. 枚举同步


def test_kind_sets_are_consistent():
    assert set(MANIFEST_KINDS) == set(KIND_ROLES)
    assert KIND_SCRIPT in MANIFEST_KINDS
    assert KIND_ROLES[KIND_SCRIPT] == "online"
    assert KIND_SCRIPT in BOTH_ROLE_KINDS
