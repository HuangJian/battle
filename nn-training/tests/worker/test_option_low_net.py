"""P′-4c P1：OptionLowNet 零初始化 / warmstart / Paddle 前向对账（2026-12-01）。"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

try:
    import torch
except (ImportError, OSError) as exc:  # gate 沙箱里 torch DLL 可能不可加载
    pytest.skip(f"torch 不可用，跳过 OptionLowNet 测试: {exc}", allow_module_level=True)

from common.option_low import OPTION_LOW_ACTION_DIM, OPTION_LOW_CONTEXT_DIM
from common.schema import BOARD, OBS_CHANNELS, POLICY_EXTRA_DIM, SCALAR_DIM
from worker.data.weights_io import load_weights_json, save_weights_json
from worker.models.arch_meta import NetSpec
from worker.models.option_low_net import (
    OptionLowNet,
    export_option_low_weights,
    load_option_low_weights,
    warmstart_from_student,
)
from worker.models.student import PPOStudent

SPEC = NetSpec(h=16, d=2, policy_extra=True, action_v6=True)


def _inputs(seed: int, n: int = 2) -> tuple[torch.Tensor, ...]:
    g = torch.Generator().manual_seed(seed)
    obs = torch.randint(0, 256, (n, OBS_CHANNELS, BOARD, BOARD), generator=g, dtype=torch.uint8)
    sc = torch.rand(n, SCALAR_DIM, generator=g) * 2 - 1
    extra = torch.rand(n, POLICY_EXTRA_DIM, generator=g) * 2 - 1
    ctx = torch.rand(n, OPTION_LOW_CONTEXT_DIM, generator=g) * 2 - 1
    return obs, sc, extra, ctx


def test_low_head_zero_init_is_prior_only() -> None:
    """行为门：零 correction ⇒ 24 个 logits 恒 0（训练端 π_head=执行器先验）。"""
    net = OptionLowNet(SPEC).eval()
    assert int(torch.count_nonzero(net.low_head.weight)) == 0
    assert int(torch.count_nonzero(net.low_head.bias)) == 0
    with torch.no_grad():
        logits, value = net.forward_option_low(*_inputs(3))
    assert float(logits.abs().max()) == 0.0
    assert bool(torch.isfinite(value).all())


def test_export_roundtrip_and_kind_gate(tmp_path: Path) -> None:
    net = OptionLowNet(SPEC).eval()
    with torch.no_grad():
        net.low_head.weight.normal_(0.0, 0.05)
        net.low_head.bias.normal_(0.0, 0.05)
    w = str(tmp_path / "option-low.json")
    export_option_low_weights(net, w)

    meta, params = load_weights_json(w)
    assert meta["arch"]["kind"] == "option-low"
    assert meta["arch"]["contextDim"] == OPTION_LOW_CONTEXT_DIM
    assert meta["arch"]["actionDim"] == OPTION_LOW_ACTION_DIM
    assert {"low_head.weight", "low_value_head.weight"} <= set(params)

    rebuilt = OptionLowNet(SPEC).eval()
    load_option_low_weights(rebuilt, w)
    obs, sc, extra, ctx = _inputs(5)
    with torch.no_grad():
        a = net.forward_option_low(obs, sc, extra, ctx)
        b = rebuilt.forward_option_low(obs, sc, extra, ctx)
    assert torch.equal(a[0], b[0]) and torch.equal(a[1], b[1])

    # 非 option-low 权重 ⇒ 响亮拒绝（不静默错档）。
    plain = str(tmp_path / "student.json")
    save_weights_json(PPOStudent(SPEC), plain)
    with pytest.raises(ValueError, match="option-low"):
        load_option_low_weights(OptionLowNet(SPEC), plain)


def test_warmstart_copies_value_and_zeroes_low(tmp_path: Path) -> None:
    src = PPOStudent(SPEC)
    with torch.no_grad():
        src.value_head.weight.normal_(0.0, 0.1)
        src.value_head.bias.fill_(0.25)
    src_path = str(tmp_path / "pertick.json")
    save_weights_json(src, src_path)

    dst_path = str(tmp_path / "option-low-warm.json")
    info = warmstart_from_student(src_path, dst_path)
    assert info["arch"]["kind"] == "option-low"
    assert not set(info["new_keys"]).isdisjoint({"low_head.weight"})

    net = OptionLowNet(SPEC)
    load_option_low_weights(net, dst_path)
    pf = net.policy_input_dim
    assert int(torch.count_nonzero(net.low_head.weight)) == 0
    assert int(torch.count_nonzero(net.low_head.bias)) == 0
    assert torch.equal(net.low_value_head.weight[:, :pf], src.value_head.weight)
    assert int(torch.count_nonzero(net.low_value_head.weight[:, pf:])) == 0
    assert torch.equal(net.low_value_head.bias, src.value_head.bias.reshape(-1))


def test_paddle_twin_forward_parity(tmp_path: Path) -> None:
    """同权重同输入：torch ↔ Paddle 的 24 logits / value 逐值对账（≤1e-4）。"""
    paddle = pytest.importorskip("paddle")
    from worker.models.option_low_net_paddle import build_option_low_model

    net = OptionLowNet(SPEC).eval()
    with torch.no_grad():
        net.low_head.weight.normal_(0.0, 0.05)
        net.low_head.bias.normal_(0.0, 0.05)
    w = str(tmp_path / "option-low.json")
    export_option_low_weights(net, w)

    pnet = build_option_low_model(w)
    pnet.eval()
    obs, sc, extra, ctx = _inputs(7)
    with torch.no_grad():
        t_logits, t_value = net.forward_option_low(obs, sc, extra, ctx)
    with paddle.no_grad():
        p_logits, p_value = pnet.forward_option_low(
            paddle.to_tensor(obs.numpy()),
            paddle.to_tensor(sc.numpy()),
            paddle.to_tensor(extra.numpy()),
            paddle.to_tensor(ctx.numpy()),
        )
    assert np.abs(t_logits.numpy() - p_logits.numpy()).max() < 1e-4
    assert np.abs(t_value.numpy() - p_value.numpy()).max() < 1e-4
