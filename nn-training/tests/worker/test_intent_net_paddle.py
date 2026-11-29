"""test_intent_net_paddle — IntentNet 的 Paddle twin 与 arch 门（2026-11-29）。"""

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
    pytest.skip(f"torch 不可用，跳过 torch↔paddle 对账: {exc}", allow_module_level=True)
# 必须先 torch 后 paddle：反序会让 paddle 预载的 MKL 与 torch shm.dll 冲突。
paddle = pytest.importorskip("paddle")

from common.errors import ProtocolError
from common.schema import BOARD, OBS_CHANNELS, SCALAR_DIM
from worker.models.intent_net_paddle import build_ppo, load_state_into
from worker.ppo.intent import build_rl_net, export_intent_weights


def test_intent_paddle_twin_same_weights_same_forward(tmp_path: Path) -> None:
    w = tmp_path / "intent.json"
    net = build_rl_net(None)
    export_intent_weights(net, str(w))
    pnet = build_ppo(str(w))
    assert load_state_into(pnet, str(w)) == []

    rng = np.random.default_rng(7)
    obs = rng.integers(0, 256, size=(2, OBS_CHANNELS, BOARD, BOARD), dtype=np.uint8)
    sc = rng.normal(size=(2, SCALAR_DIM)).astype(np.float32)
    inj = rng.normal(size=(2, 9)).astype(np.float32)
    net.eval()
    with torch.no_grad():
        t = net.forward_rl(torch.from_numpy(obs), torch.from_numpy(sc), torch.from_numpy(inj))
    pnet.eval()
    with paddle.no_grad():
        p = pnet.forward_rl(paddle.to_tensor(obs), paddle.to_tensor(sc), paddle.to_tensor(inj))
    for i in range(4):
        assert np.abs(t[i].numpy() - p[i].numpy()).max() < 1e-4


def test_intent_arch_gate_rejects_per_tick_weights(tmp_path: Path) -> None:
    w = tmp_path / "pertick.json"
    from worker.data.weights_io import save_weights_json as torch_save
    from worker.ppo.engine import build_ppo as build_torch_ppo

    torch_save(build_torch_ppo(None), str(w))
    with pytest.raises(ProtocolError, match="intent"):
        build_ppo(str(w))
