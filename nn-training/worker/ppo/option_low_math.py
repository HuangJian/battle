"""option_low_math.py — option-low 的 numpy 向量数学（P′-4c，2026-12-01）。

布局常量与标量索引的唯一来源在 `common/option_low.py`（L0，stdlib-only）；
本模块是它的**向量执行面**：prior / softmax / 混合 / 联合 mask 都要 numpy，
因此不能住 `common/`（云机没有 numpy，层契约由 `tests/common/test_common_layer.py`
守住）。两侧同表、公式逐字对应 `src/nn/option-low.ts`。
"""

from __future__ import annotations

import numpy as np

from common.option_low import (
    CTX_AGE,
    CTX_FIRE,
    CTX_HOLD,
    CTX_MOVE,
    CTX_OPTION,
    EXEC_PRIOR_EPS,
    FIRE3_DIM,
    HOLD_DIM,
    MOVE4_DIM,
    OPTION_LOW_ACTION_DIM,
    OPTION_LOW_AGE_NORM,
    OPTION_LOW_CONTEXT_DIM,
    OPTION_LOW_OPTION_DIM,
    decode_low_action,
    low_action_index,
)


def encode_option_low_context(
    option_slot: int,
    option_age: int | float,
    exec_action: int,
) -> np.ndarray:
    out = np.zeros(OPTION_LOW_CONTEXT_DIM, dtype=np.float32)
    if 0 <= option_slot < OPTION_LOW_OPTION_DIM:
        out[CTX_OPTION + option_slot] = 1.0
    out[CTX_AGE] = float(np.clip(float(option_age) / OPTION_LOW_AGE_NORM, 0.0, 1.0))
    h, m, f = decode_low_action(exec_action)
    out[CTX_HOLD + h] = 1.0
    out[CTX_MOVE + m] = 1.0
    out[CTX_FIRE + f] = 1.0
    return out


def _check_action(index: int) -> None:
    if not isinstance(index, (int, np.integer)) or not (0 <= int(index) < OPTION_LOW_ACTION_DIM):
        raise ValueError(f"low action out of range: {index!r}")


def exec_prior(exec_action: int, eps: float = EXEC_PRIOR_EPS) -> np.ndarray:
    _check_action(exec_action)
    if not (0.0 < eps < 1.0):
        raise ValueError(f"eps must be in (0,1): {eps}")
    p = np.full(OPTION_LOW_ACTION_DIM, eps / OPTION_LOW_ACTION_DIM, dtype=np.float32)
    p[int(exec_action)] += 1.0 - eps
    return p


def head_probs(logits: np.ndarray, prior: np.ndarray) -> np.ndarray:
    logits = np.asarray(logits, dtype=np.float32)
    prior = np.asarray(prior, dtype=np.float32)
    if logits.shape != (OPTION_LOW_ACTION_DIM,) or prior.shape != (OPTION_LOW_ACTION_DIM,):
        raise ValueError("head_probs expects 24-dim logits/prior")
    if np.any(prior <= 0):
        raise ValueError("prior entries must be > 0")
    z = logits + np.log(prior)
    z -= float(np.max(z))
    e = np.exp(z)
    return (e / float(np.sum(e))).astype(np.float32)


def mixture_probs(exec_action: int, head: np.ndarray, alpha: float) -> np.ndarray:
    _check_action(exec_action)
    head = np.asarray(head, dtype=np.float32)
    if head.shape != (OPTION_LOW_ACTION_DIM,):
        raise ValueError("mixture_probs expects 24-dim head probs")
    if not (0.0 <= alpha <= 1.0):
        raise ValueError(f"alpha must be in [0,1]: {alpha}")
    mu = head * float(alpha)
    mu[int(exec_action)] += 1.0 - float(alpha)
    return mu.astype(np.float32)


def mixture_logp(exec_action: int, head: np.ndarray, alpha: float, action: int) -> float:
    _check_action(action)
    p = float(mixture_probs(exec_action, head, alpha)[int(action)])
    return float(np.log(p)) if p > 0 else float("-inf")


def mixture_ratio(
    exec_action: int,
    head_new: np.ndarray,
    mu_old: float,
    alpha: float,
    action: int,
) -> float:
    if not (mu_old > 0):
        return 0.0
    _check_action(action)
    return float(mixture_probs(exec_action, head_new, alpha)[int(action)]) / float(mu_old)


def joint_mask_from_heads(
    hold: np.ndarray, move: np.ndarray, fire: np.ndarray
) -> np.ndarray:
    hold = np.asarray(hold)
    move = np.asarray(move)
    fire = np.asarray(fire)
    if hold.shape[0] < HOLD_DIM or move.shape[0] < MOVE4_DIM or fire.shape[0] < FIRE3_DIM:
        raise ValueError("joint_mask_from_heads expects hold2/move4/fire3")
    out = np.zeros(OPTION_LOW_ACTION_DIM, dtype=np.uint8)
    for h in range(HOLD_DIM):
        for m in range(MOVE4_DIM):
            for f in range(FIRE3_DIM):
                out[low_action_index(h, m, f)] = (
                    1 if hold[h] and move[m] and fire[f] else 0
                )
    return out
