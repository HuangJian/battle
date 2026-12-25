"""P1c torch↔Paddle 双生：参数面 + 三步对账 + fail-closed（plan §4.6）。

守三件事：
  ① 两腿参数**名字/形状**逐一相同（否则权重 JSON 这条接口就是假的）；
  ② 同权重同批次的前向差在容差内、argmax 逐元素一致（主干/头部/端到端三步）；
  ③ 夹具**真的会红**——把权重改坏或删掉一个键，`check` 必须返回非零，不能「差不离就过」。
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from typing import Any

import numpy as np

NN_ROOT = Path(__file__).resolve().parents[2]
PROBES = NN_ROOT / "probes"
TOOLS = NN_ROOT / "tools"
for p in (NN_ROOT, PROBES, TOOLS):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))


def _load_parity() -> Any:
    spec = importlib.util.spec_from_file_location(
        "_p1c_parity_under_test", TOOLS / "p1c_paddle_parity.py"
    )
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


P = _load_parity()


def test_param_names_and_shapes_match(tmp_path: Path) -> None:
    import torch

    from probes.p1c_v2_goal_action import P1cNet as TorchNet
    from probes.p1c_v2_goal_action_paddle import P1cNet as PaddleNet

    t = TorchNet("unet", 0.0, True, action_goal=True)
    p = PaddleNet("unet", 0.0, True, action_goal=True)
    ts = {k: list(v.shape) for k, v in t.state_dict().items()}
    ps = {k: list(v.shape) for k, v in p.state_dict().items()}
    assert ts == ps, {
        "missing_in_paddle": sorted(set(ts) - set(ps)),
        "missing_in_torch": sorted(set(ps) - set(ts)),
        "shape_mismatch": {k: (ts[k], ps[k]) for k in ts if k in ps and ts[k] != ps[k]},
    }
    assert len(ts) == 28  # 与夹具实测的参数量对齐（改动网络必须同步这条）
    _ = torch  # 保持 torch 已导入：只造模型，不跑前向


def test_goal_cond_param_names_and_shapes_match() -> None:
    """S2 外部 goal token 头也必须双生：名字/形状逐一相同。"""
    from probes.p1c_v2_goal_action import P1cNet as TorchNet
    from probes.p1c_v2_goal_action_paddle import P1cNet as PaddleNet

    t = TorchNet("unet", 0.0, False, goal_cond=True)
    p = PaddleNet("unet", 0.0, False, goal_cond=True)
    ts = {k: list(v.shape) for k, v in t.state_dict().items()}
    ps = {k: list(v.shape) for k, v in p.state_dict().items()}
    assert ts == ps, {
        "missing_in_paddle": sorted(set(ts) - set(ps)),
        "missing_in_torch": sorted(set(ps) - set(ts)),
        "shape_mismatch": {k: (ts[k], ps[k]) for k in ts if k in ps and ts[k] != ps[k]},
    }
    assert {"goal_type_emb.weight", "goal_mlp.0.weight"} <= set(ts)


def test_three_step_parity_passes(tmp_path: Path) -> None:
    out = tmp_path / "parity"
    out.mkdir()
    assert P.phase_fixture(out) == 0
    assert P.phase_check(out) == 0
    assert P.phase_verify(out) == 0


def test_check_fails_closed_on_corrupted_weight(tmp_path: Path) -> None:
    out = tmp_path / "parity-bad"
    out.mkdir()
    assert P.phase_fixture(out) == 0
    params = P.load_weights(out / "weights_torch.json")
    # 把 type 头的权重整体置零：形状不变、名字不变，只破坏数值 ⇒ 只有数值判据能抓住它。
    params["type_head.weight"] = np.zeros_like(params["type_head.weight"])
    P.save_weights(out / "weights_torch.json", params)
    assert P.phase_check(out) == 2


def test_check_fails_closed_on_missing_param(tmp_path: Path) -> None:
    out = tmp_path / "parity-miss"
    out.mkdir()
    assert P.phase_fixture(out) == 0
    params = P.load_weights(out / "weights_torch.json")
    params.pop("slot_head.2.bias")
    P.save_weights(out / "weights_torch.json", params)
    assert P.phase_check(out) == 2
