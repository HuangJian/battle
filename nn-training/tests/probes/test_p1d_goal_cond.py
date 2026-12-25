"""P1d 预测服务的 goal_cond 接线（S2）。

守三件事：
  · goal_cond 权重能被加载（不再被 fail-closed 挡掉），且不带 goal 头；
  · `mode=action` 必须带 4 槽 goal_type/goal_feat/goal_valid，缺字段响亮失败；
  · goal_cond 权重走目标模式（预测 goal set）必须报错，不能静默产空集。
"""

from __future__ import annotations

import base64
import importlib.util
import json
import sys
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import torch

NN_ROOT = Path(__file__).resolve().parents[2]
PROBES = NN_ROOT / "probes"
for p in (NN_ROOT, PROBES):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

def _load_probe() -> Any:
    """按文件路径装载 torch 探针（与 test_p1c_goal_cond 同款：ty 不解析动态导入）。"""
    spec = importlib.util.spec_from_file_location(
        "_p1c_v2_goal_action_p1d_goal_cond", PROBES / "p1c_v2_goal_action.py"
    )
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


P1cNet = _load_probe().P1cNet


def _load_server() -> Any:
    spec = importlib.util.spec_from_file_location(
        "_p1d_predict_server_goal_cond", PROBES / "p1d_predict_server.py"
    )
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


S = _load_server()
OBS_N = 17 * 26 * 26


def _goal_cond_payload(feat_dim: int = 8) -> dict[str, Any]:
    model = P1cNet("unet", 0.0, False, goal_cond=True)
    params = {}
    for k, v in model.state_dict().items():
        raw = np.ascontiguousarray(v.detach().cpu().numpy(), dtype=np.float32)
        params[k] = {
            "shape": list(raw.shape),
            "data": base64.b64encode(raw.tobytes()).decode("ascii"),
        }
    return {
        "arch": {
            "kind": "p1c-unet",
            "mode": "goal_cond",
            "use_goals": False,
            "action_goal": False,
            "goal_cond": True,
            "goal_feat_dim": feat_dim,
        },
        "params": params,
    }


def _b64_u8(a: np.ndarray) -> str:
    return base64.b64encode(a.tobytes()).decode("ascii")


def _b64_f32(a: np.ndarray) -> str:
    return base64.b64encode(np.ascontiguousarray(a, dtype="<f4").tobytes()).decode("ascii")


def _req(**extra: Any) -> dict[str, Any]:
    req: dict[str, Any] = {
        "mode": "action",
        "obs": _b64_u8(np.zeros(OBS_N, dtype=np.uint8)),
        "scalars": _b64_f32(np.zeros(46, dtype=np.float32)),
        "ent": _b64_f32(np.zeros(17 * 16, dtype=np.float32)),
        "mask": _b64_u8(np.zeros(17, dtype=np.uint8)),
    }
    req.update(extra)
    return req


def _tokens() -> dict[str, Any]:
    feat = [[0.0] * 8 for _ in range(4)]
    feat[0] = [0.1, -0.2, 0.3, -1.0, 0.5, 1.0, 0.7, 1.0]
    return {
        "goal_type": [2, 0, 0, 0],
        "goal_feat": feat,
        "goal_valid": [1, 0, 0, 0],
    }


def test_load_model_accepts_goal_cond_weights(tmp_path: Path) -> None:
    path = tmp_path / "weights.json"
    path.write_text(json.dumps(_goal_cond_payload()), encoding="utf-8")
    model = S.load_model(path)
    assert model.goal_cond is True
    assert model.use_goals is False
    assert not hasattr(model, "type_head")


def test_goal_feat_dim_mismatch_fails_loud(tmp_path: Path) -> None:
    path = tmp_path / "weights.json"
    path.write_text(json.dumps(_goal_cond_payload(feat_dim=6)), encoding="utf-8")
    with pytest.raises(SystemExit, match="goal_feat_dim"):
        S.load_model(path)


def test_action_mode_requires_goal_tokens(tmp_path: Path) -> None:
    path = tmp_path / "weights.json"
    path.write_text(json.dumps(_goal_cond_payload()), encoding="utf-8")
    model = S.load_model(path)
    with pytest.raises(ValueError, match="goal_type/goal_feat/goal_valid"):
        S.predict(model, _req())
    with pytest.raises(ValueError, match="goal_feat"):
        S.predict(model, _req(goal_type=[2, 0, 0, 0], goal_feat=[[0.0] * 8] * 3, goal_valid=[1, 0, 0, 0]))
    with pytest.raises(ValueError, match="goal_type"):
        S.predict(model, _req(goal_type=[9, 0, 0, 0], goal_feat=[[0.0] * 8] * 4, goal_valid=[1, 0, 0, 0]))


def test_action_mode_runs_with_goal_tokens(tmp_path: Path) -> None:
    path = tmp_path / "weights.json"
    path.write_text(json.dumps(_goal_cond_payload()), encoding="utf-8")
    model = S.load_model(path)
    out = S.predict(model, _req(**_tokens()))
    assert set(out).isdisjoint({"error"})
    act = out["action"]
    assert 0 <= act["move"] <= 3
    assert 0 <= act["fire"] <= 2
    assert 0 <= act["hold"] <= 1
    # 纯动作臂没有 goal 头：诊断字段为空，不伪造目标。
    assert act["diag"] == {}


def test_goal_cond_rejects_goal_set_mode(tmp_path: Path) -> None:
    path = tmp_path / "weights.json"
    path.write_text(json.dumps(_goal_cond_payload()), encoding="utf-8")
    model = S.load_model(path)
    req = _req()
    req.pop("mode")
    with pytest.raises(ValueError, match="纯动作臂"):
        S.predict(model, req)


def test_goal_tensors_do_not_change_flat_model(tmp_path: Path) -> None:
    """flat 权重由架构定义，不应因请求里带了 goal_* 而要求/读取它们。"""
    model = P1cNet("unet", 0.0, True, action_goal=False)
    assert model.goal_cond is False
    # predict_action 只在 model.goal_cond 时解析 token；这里用随机模型验证不抛错。
    out = S.predict_action(model, _req(**_tokens()))
    assert set(out["action"]) >= {"move", "fire", "hold"}
    assert torch.isfinite(torch.tensor(float(out["action"]["move"])))
