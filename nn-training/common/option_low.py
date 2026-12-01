"""option_low.py — P′-4c option-conditioned 低层 head 的动作/混合数学（TS 镜像）。

与 `src/nn/option-low.ts` 逐字同表：

  context(16) = option one-hot(6) + option age/120(1) + exec action one-hot(2+4+3)
  action(24)  = hold(2) × move4(4) × fire3(3)，index = hold*12 + move*3 + fire
  prior       = ε-uniform + (1−ε)·one-hot(a_exec)
  π_head      = softmax(logits + log(prior))
  μ           = (1−α)·one-hot(a_exec) + α·π_head

所有函数都是纯函数；训练侧只依赖这里的定义，禁止在别处重写索引/混合公式。
"""

from __future__ import annotations

from typing import TYPE_CHECKING, cast

if TYPE_CHECKING:
    # 仅类型注解用：`from __future__ import annotations` 下运行时不需要 numpy，
    # 模块本身的 import 面保持 stdlib-only（L0 层契约）。
    import numpy as np


def _numpy():
    """延迟 import numpy（L0 层契约：`common/*` 模块级只许 stdlib + pydantic）。

    这些函数是训练/评估侧的数学契约，调用方必有 numpy（Paddle 镜像也带）；
    模块本身要能被「刚解完 code.zip、还没装依赖」的云机 import。
    """
    import numpy as np

    return np


HOLD_DIM = 2
MOVE4_DIM = 4
FIRE3_DIM = 3
OPTION_LOW_ACTION_DIM = HOLD_DIM * MOVE4_DIM * FIRE3_DIM  # 24
OPTION_LOW_CONTEXT_DIM = 16
OPTION_LOW_OPTION_DIM = 6
OPTION_LOW_AGE_DIM = 1
OPTION_LOW_EXEC_DIM = HOLD_DIM + MOVE4_DIM + FIRE3_DIM  # 9
OPTION_LOW_AGE_NORM = 120.0
EXEC_PRIOR_EPS = 0.01

#: context 切片（唯一来源；与 TS `OPTION_LOW_CTX` 同表）。
CTX_OPTION = 0
CTX_AGE = 6
CTX_HOLD = 7
CTX_MOVE = 9
CTX_FIRE = 13

#: 布局指纹（与 `src/nn/option-low.ts::OPTION_LOW_FINGERPRINT` 同串）。
OPTION_LOW_FINGERPRINT = "4560eaa2"


def low_action_index(hold: int, move: int, fire: int) -> int:
    if not (0 <= hold < HOLD_DIM and 0 <= move < MOVE4_DIM and 0 <= fire < FIRE3_DIM):
        raise ValueError(f"low action out of range: h={hold} m={move} f={fire}")
    return hold * (MOVE4_DIM * FIRE3_DIM) + move * FIRE3_DIM + fire


def decode_low_action(index: int) -> tuple[int, int, int]:
    if not (0 <= index < OPTION_LOW_ACTION_DIM):
        raise ValueError(f"low action out of range: {index}")
    fire = index % FIRE3_DIM
    rest = index // FIRE3_DIM
    move = rest % MOVE4_DIM
    hold = rest // MOVE4_DIM
    return hold, move, fire


def executor_action_index(
    move_dir: int | None,
    firing: bool,
    fire_before_turn: bool = False,
    facing: int = 0,
) -> int:
    """`move_dir` 用 0..3（up/down/left/right）；None ⇒ hold=1，move 取 `facing`。

    `facing` 是 executor 原地不动时实际保持的朝向。G1 等价性要求
    hold=1 + move=facing 回放 = 「不前进、不转向」；写死 0 会凭空转向。
    """
    hold = 1 if move_dir is None else 0
    move = int(facing) if move_dir is None else int(move_dir)
    fire = 1 if fire_before_turn else (2 if firing else 0)
    return low_action_index(hold, move, fire)


def encode_option_low_context(
    option_slot: int,
    option_age: int | float,
    exec_action: int,
) -> np.ndarray:
    _np = _numpy()
    out = _np.zeros(OPTION_LOW_CONTEXT_DIM, dtype=_np.float32)
    if 0 <= option_slot < OPTION_LOW_OPTION_DIM:
        out[CTX_OPTION + option_slot] = 1.0
    out[CTX_AGE] = float(_np.clip(float(option_age) / OPTION_LOW_AGE_NORM, 0.0, 1.0))
    h, m, f = decode_low_action(exec_action)
    out[CTX_HOLD + h] = 1.0
    out[CTX_MOVE + m] = 1.0
    out[CTX_FIRE + f] = 1.0
    return cast("np.ndarray", out)


def _check_action(index: int) -> None:
    _np = _numpy()
    if not isinstance(index, (int, _np.integer)) or not (0 <= int(index) < OPTION_LOW_ACTION_DIM):
        raise ValueError(f"low action out of range: {index!r}")


def exec_prior(exec_action: int, eps: float = EXEC_PRIOR_EPS) -> np.ndarray:
    _np = _numpy()
    _check_action(exec_action)
    if not (0.0 < eps < 1.0):
        raise ValueError(f"eps must be in (0,1): {eps}")
    p = _np.full(OPTION_LOW_ACTION_DIM, eps / OPTION_LOW_ACTION_DIM, dtype=_np.float32)
    p[int(exec_action)] += 1.0 - eps
    return cast("np.ndarray", p)


def head_probs(logits: np.ndarray, prior: np.ndarray) -> np.ndarray:
    _np = _numpy()
    logits = _np.asarray(logits, dtype=_np.float32)
    prior = _np.asarray(prior, dtype=_np.float32)
    if logits.shape != (OPTION_LOW_ACTION_DIM,) or prior.shape != (OPTION_LOW_ACTION_DIM,):
        raise ValueError("head_probs expects 24-dim logits/prior")
    if _np.any(prior <= 0):
        raise ValueError("prior entries must be > 0")
    z = logits + _np.log(prior)
    z -= float(_np.max(z))
    e = _np.exp(z)
    return cast("np.ndarray", (e / float(_np.sum(e))).astype(_np.float32))


def mixture_probs(exec_action: int, head: np.ndarray, alpha: float) -> np.ndarray:
    _np = _numpy()
    _check_action(exec_action)
    head = _np.asarray(head, dtype=_np.float32)
    if head.shape != (OPTION_LOW_ACTION_DIM,):
        raise ValueError("mixture_probs expects 24-dim head probs")
    if not (0.0 <= alpha <= 1.0):
        raise ValueError(f"alpha must be in [0,1]: {alpha}")
    mu = head * float(alpha)
    mu[int(exec_action)] += 1.0 - float(alpha)
    return mu.astype(_np.float32)


def mixture_logp(exec_action: int, head: np.ndarray, alpha: float, action: int) -> float:
    _np = _numpy()
    _check_action(action)
    p = float(mixture_probs(exec_action, head, alpha)[int(action)])
    return float(_np.log(p)) if p > 0 else float("-inf")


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


def joint_mask_from_heads(hold: np.ndarray, move: np.ndarray, fire: np.ndarray) -> np.ndarray:
    _np = _numpy()
    hold = _np.asarray(hold)
    move = _np.asarray(move)
    fire = _np.asarray(fire)
    if hold.shape[0] < HOLD_DIM or move.shape[0] < MOVE4_DIM or fire.shape[0] < FIRE3_DIM:
        raise ValueError("joint_mask_from_heads expects hold2/move4/fire3")
    out = _np.zeros(OPTION_LOW_ACTION_DIM, dtype=_np.uint8)
    for h in range(HOLD_DIM):
        for m in range(MOVE4_DIM):
            for f in range(FIRE3_DIM):
                out[low_action_index(h, m, f)] = 1 if hold[h] and move[m] and fire[f] else 0
    return cast("np.ndarray", out)
