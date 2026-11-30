"""test_intent_paddle_update — Paddle intent PPO 更新链（不需要 torch）。"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

paddle = pytest.importorskip("paddle")

from common.schema import BOARD, OBS_CHANNELS, SCALAR_DIM
from worker.models.intent_net_paddle import build_rl_net
from worker.ppo.intent_paddle import IntentUpdateSpec, ppo_update_intent


def _chunk(n: int = 4) -> dict:
    rng = np.random.default_rng(3)
    return {
        "obs": rng.integers(0, 256, (n, OBS_CHANNELS, BOARD, BOARD), dtype=np.uint8),
        "scalars": rng.normal(size=(n, SCALAR_DIM)).astype(np.float32),
        "inject": rng.normal(size=(n, 9)).astype(np.float32),
        "mask": np.ones((n, 8), dtype=np.float32),
        "a_intent": rng.integers(0, 8, size=n).astype(np.int64),
        "lp_intent": rng.normal(size=(n,)).astype(np.float32) - 2.079,
        "adv": rng.normal(size=(n,)).astype(np.float32),
        "ret": rng.normal(size=(n,)).astype(np.float32),
    }


def test_paddle_intent_update_one_epoch() -> None:
    model = build_rl_net(None)
    opt = paddle.optimizer.Adam(learning_rate=1e-4, parameters=model.parameters())
    steps: dict[str, int] = {}
    agg = ppo_update_intent(
        IntentUpdateSpec(
            model=model,
            opt=opt,
            chunks=[_chunk()],
            epochs=1,
            device="cpu",
            seed=3,
            steps_out=steps,
        )
    )
    for key in ("policy", "value", "entropy", "kl", "gnorm", "mean_ret", "early_stopped"):
        assert key in agg
    assert all(np.isfinite(v) for v in agg.values() if isinstance(v, float))
    assert steps["steps_done"] == 1


def test_paddle_intent_update_value_warmup_keeps_kl_zero() -> None:
    model = build_rl_net(None)
    opt = paddle.optimizer.Adam(learning_rate=1e-4, parameters=model.parameters())
    agg = ppo_update_intent(
        IntentUpdateSpec(
            model=model,
            opt=opt,
            chunks=[_chunk()],
            epochs=1,
            device="cpu",
            seed=3,
            value_warmup_epochs=1,
        )
    )
    assert agg["kl"] == 0.0
    assert agg["policy"] == 0.0
