"""P′-4c option-low 混合数学：Python 镜像契约（与 TS 测试同锚）。"""

from __future__ import annotations

import numpy as np

from common.option_low import (
    EXEC_PRIOR_EPS,
    OPTION_LOW_ACTION_DIM,
    OPTION_LOW_CONTEXT_DIM,
    OPTION_LOW_FINGERPRINT,
    decode_low_action,
    executor_action_index,
    low_action_index,
)
from worker.ppo.option_low_math import (
    encode_option_low_context,
    exec_prior,
    head_probs,
    joint_mask_from_heads,
    mixture_logp,
    mixture_probs,
    mixture_ratio,
)


def test_action_index_roundtrip() -> None:
    assert OPTION_LOW_ACTION_DIM == 24
    for h in range(2):
        for m in range(4):
            for f in range(3):
                assert decode_low_action(low_action_index(h, m, f)) == (h, m, f)
    for fn in (
        lambda: low_action_index(2, 0, 0),
        lambda: decode_low_action(-1),
        lambda: decode_low_action(24),
    ):
        try:
            fn()
        except ValueError:
            pass
        else:
            raise AssertionError("out-of-range action must raise")


def test_executor_action_semantics() -> None:
    assert executor_action_index(None, False) == low_action_index(1, 0, 0)
    assert executor_action_index(2, False) == low_action_index(0, 2, 0)
    assert executor_action_index(0, True) == low_action_index(0, 0, 2)
    assert executor_action_index(0, True, True) == low_action_index(0, 0, 1)
    # G1：null-move 必须带真实朝向（hold=1 + 该朝向 = 不前进不转向）。
    assert executor_action_index(None, False, facing=1) == low_action_index(1, 1, 0)
    assert executor_action_index(None, True, facing=2) == low_action_index(1, 2, 2)


def test_context_layout() -> None:
    assert OPTION_LOW_CONTEXT_DIM == 16
    exec_action = executor_action_index(3, True)
    ctx = encode_option_low_context(3, 60, exec_action)
    assert ctx.shape == (16,)
    assert ctx[3] == 1
    assert abs(float(ctx[6]) - 0.5) < 1e-6
    h, m, f = decode_low_action(exec_action)
    assert ctx[7 + h] == 1 and ctx[9 + m] == 1 and ctx[13 + f] == 1
    assert abs(float(np.sum(ctx)) - 4.5) < 1e-6


def test_prior_and_head() -> None:
    exec_action = low_action_index(0, 1, 2)
    prior = exec_prior(exec_action)
    assert abs(float(np.sum(prior)) - 1.0) < 1e-6
    assert abs(float(prior[exec_action]) - (1 - EXEC_PRIOR_EPS + EXEC_PRIOR_EPS / 24)) < 1e-6
    head = head_probs(np.zeros(24, dtype=np.float32), prior)
    assert np.allclose(head, prior, atol=1e-6)
    assert abs(float(np.sum(head)) - 1.0) < 1e-6


def test_mixture_and_logp_ratio() -> None:
    exec_action = low_action_index(1, 3, 0)
    prior = exec_prior(exec_action)
    logits = np.zeros(24, dtype=np.float32)
    logits[low_action_index(0, 2, 2)] = 1.5
    head = head_probs(logits, prior)
    mu0 = mixture_probs(exec_action, head, 0.0)
    assert mu0[exec_action] == 1.0
    mu1 = mixture_probs(exec_action, head, 1.0)
    assert np.allclose(mu1, head, atol=1e-6)
    mu = mixture_probs(exec_action, head, 0.4)
    assert abs(float(np.sum(mu)) - 1.0) < 1e-5
    assert float(mu[exec_action]) >= 0.6 - 1e-6
    for a in range(24):
        lp = mixture_logp(exec_action, head, 0.4, a)
        assert abs(lp - float(np.log(mu[a]))) < 1e-5
        assert abs(mixture_ratio(exec_action, head, float(mu[a]), 0.4, a) - 1.0) < 1e-5


def test_joint_mask() -> None:
    hold = np.array([1, 1], dtype=np.uint8)
    move = np.ones(4, dtype=np.uint8)
    fire = np.array([1, 0, 1], dtype=np.uint8)
    mask = joint_mask_from_heads(hold, move, fire)
    assert mask.shape == (24,)
    assert mask[low_action_index(0, 0, 1)] == 0
    assert mask[low_action_index(1, 3, 2)] == 1
    mask2 = joint_mask_from_heads(np.array([1, 0], dtype=np.uint8), move, fire)
    assert mask2[low_action_index(1, 0, 0)] == 0
    assert mask2[low_action_index(0, 0, 0)] == 1


def test_fingerprint_matches_ts() -> None:
    assert OPTION_LOW_FINGERPRINT == "4560eaa2"
