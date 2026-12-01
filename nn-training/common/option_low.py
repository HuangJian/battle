"""option_low.py — P′-4c option-conditioned 低层 head 的动作/布局定义（TS 镜像）。

与 `src/nn/option-low.ts` 逐字同表：

  context(16) = option one-hot(6) + option age/120(1) + exec action one-hot(2+4+3)
  action(24)  = hold(2) × move4(4) × fire3(3)，index = hold*12 + move*3 + fire
  prior       = ε-uniform + (1−ε)·one-hot(a_exec)
  π_head      = softmax(logits + log(prior))
  μ           = (1−α)·one-hot(a_exec) + α·π_head

本模块是 **L0**：只有 stdlib，随 `code.zip` 下发到没有 numpy/torch 的云机。
numpy 的向量实现（prior / softmax / 混合 / mask）住 `worker/ppo/option_low_math.py`；
标量索引与布局常量是这里的唯一来源，禁止在别处重写。
"""

from __future__ import annotations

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
