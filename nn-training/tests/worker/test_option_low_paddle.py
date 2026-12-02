"""option_low_paddle — Paddle 双生的混合 log μ 与更新循环（P′-4c G3，2026-12-01）。

三件事：
  ① 混合 log μ 与 torch 侧逐式一致（同一 logits / one-hot / α）；
  ② `ppo_update_option_low` 在真实 Paddle 模型上能跑一步（ratio/KL/entropy 有限）；
  ③ 数据装载与 torch 共用 `option_low_shard`（同一份 numpy 字段表）。
"""

from __future__ import annotations

import numpy as np
import pytest

paddle = pytest.importorskip("paddle")

from typing import cast

from common.option_low import OPTION_LOW_ACTION_DIM, OPTION_LOW_CONTEXT_DIM
from common.schema import POLICY_EXTRA_DIM
from worker.models.arch_meta import NetSpec
from worker.models.option_low_net_paddle import OptionLowNetPaddle
from worker.ppo.option_low_paddle import (
    ENT_COEF,
    OptionLowUpdateSpec,
    mixture_logp_paddle,
    ppo_update_option_low,
)
from worker.ppo.rng import PPORng


def _torch_mixture(logits: np.ndarray, exec_oh: np.ndarray, alpha: float) -> np.ndarray:
    """独立重实现（不 import torch）：prior / log-softmax / μ 的同一公式。"""
    eps = 0.01
    prior = eps / OPTION_LOW_ACTION_DIM + (1.0 - eps) * exec_oh
    z = logits + np.log(prior)
    z = z - z.max(axis=-1, keepdims=True)
    log_head = z - np.log(np.exp(z).sum(axis=-1, keepdims=True))
    mu = (1.0 - alpha) * exec_oh + alpha * np.exp(log_head)
    with np.errstate(divide="ignore"):
        return cast("np.ndarray", np.log(mu))


def test_ent_coef_twin_is_zero() -> None:
    """与 torch `option_low.py` 同值（2026-12-01 熵坍塌；docs/nn/experiments.md §191）。"""
    assert ENT_COEF == 0.0


def test_mixture_logp_matches_reference() -> None:
    rng = np.random.default_rng(7)
    logits = rng.normal(size=(4, OPTION_LOW_ACTION_DIM)).astype("float32")
    exec_oh = np.zeros((4, OPTION_LOW_ACTION_DIM), dtype="float32")
    exec_oh[np.arange(4), [0, 3, 7, 23]] = 1.0
    for alpha in (0.0, 0.5, 1.0):
        got = mixture_logp_paddle(
            paddle.to_tensor(logits), paddle.to_tensor(exec_oh), alpha
        ).numpy()
        want = _torch_mixture(logits, exec_oh, alpha)
        np.testing.assert_allclose(got, want, rtol=0, atol=3e-6)


def test_mixture_logp_rejects_bad_alpha() -> None:
    logits = paddle.zeros([2, OPTION_LOW_ACTION_DIM])
    oh = paddle.zeros([2, OPTION_LOW_ACTION_DIM])
    with pytest.raises(ValueError, match="alpha"):
        mixture_logp_paddle(logits, oh, 1.5)


def _chunks(batch: int = 4) -> list[dict]:
    rng = np.random.default_rng(11)
    obs = rng.integers(0, 255, size=(batch, 17, 26, 26), dtype=np.uint8)
    scalars = rng.normal(size=(batch, 46)).astype("float32")
    extra = rng.normal(size=(batch, POLICY_EXTRA_DIM)).astype("float32")
    ctx = rng.normal(size=(batch, OPTION_LOW_CONTEXT_DIM)).astype("float32")
    a_exec = rng.integers(0, OPTION_LOW_ACTION_DIM, size=batch).astype("int64")
    a_low = a_exec.copy()
    oh = np.zeros((batch, OPTION_LOW_ACTION_DIM), dtype="float32")
    oh[np.arange(batch), a_exec] = 1.0
    inject = np.concatenate([ctx, extra, oh], axis=1)
    return [
        {
            "obs": obs,
            "scalars": scalars,
            "inject": inject,
            "a_low": a_low,
            "lp_low": rng.normal(size=batch).astype("float32"),
            "mask": np.ones((batch, OPTION_LOW_ACTION_DIM), dtype="int64"),
            "adv": rng.normal(size=batch).astype("float32"),
            "ret": rng.normal(size=batch).astype("float32"),
        }
    ]


def test_ppo_update_runs_one_epoch() -> None:
    spec = NetSpec(policy_extra=True)
    model = OptionLowNetPaddle(spec)
    chunks = _chunks()
    # 用模型自己的 log μ 当 lp_old ⇒ ratio=1、KL≈0（更新机器能跑且口径自洽）。
    with paddle.no_grad():
        e = chunks[0]
        packed = paddle.to_tensor(e["inject"])
        ctx = packed[:, :OPTION_LOW_CONTEXT_DIM]
        extra = packed[:, OPTION_LOW_CONTEXT_DIM : OPTION_LOW_CONTEXT_DIM + POLICY_EXTRA_DIM]
        exec_oh = packed[:, OPTION_LOW_CONTEXT_DIM + POLICY_EXTRA_DIM :]
        logits, _ = model.forward_option_low(
            paddle.to_tensor(e["obs"]), paddle.to_tensor(e["scalars"]), extra, ctx
        )
        lp = mixture_logp_paddle(logits, exec_oh, 0.5).numpy()
        e["lp_low"] = (
            np.take_along_axis(lp, e["a_low"].astype("int64")[:, None], axis=1)
            .squeeze(1)
            .astype("float32")
        )

    opt = paddle.optimizer.Adam(learning_rate=1e-4, parameters=model.parameters())
    steps_out: dict[str, int] = {}
    stats = ppo_update_option_low(
        OptionLowUpdateSpec(
            model=model,
            opt=opt,
            chunks=chunks,
            epochs=1,
            device="cpu",
            rng=PPORng.from_seed(3),
            steps_out=steps_out,
        )
    )
    assert stats["early_stopped"] is False
    for key in ("policy", "value", "entropy", "kl", "gnorm", "mean_ret"):
        assert np.isfinite(stats[key]), (key, stats[key])
    assert abs(float(stats["kl"])) < 1e-4
    assert steps_out["steps_done"] == 1
