"""`worker/ppo/loop.run_ppo` 的 XLA 图边界：每个 minibatch 一步。

背景（2026-11-30，TPU 自主 intent 审计）：per-tick 的 `worker/ppo/engine.py` 每步
`xla_mark_step(device)`（2026-09-11 根因修复：惰性图跨步累积，TPU 单步 24→45→52s
递增）；intent 走的 `run_ppo` 没有这行，只在整轮 update 收尾由 `train_core` mark
一次 ⇒ 一轮内所有 minibatch 的 backward/optimizer 节点都在同一张图上。

本文件把「每步一次边界」钉成行为：把模块级 `xla_mark_step` 换成计数器，跑
`epochs × chunks` 步，断言计数逐项相等。非 XLA 设备上真实现是 no-op，所以
CPU 用例既确定性又不需要 TPU；修复前计数为 0 ⇒ 红。
"""

from __future__ import annotations

import numpy as np
import torch

import worker.ppo.loop as ppo_loop
from worker.ppo.loop import HeadSpec, LossTerms, PPOSpec, run_ppo


class _TinyModel(torch.nn.Module):
    """只让 loss 依赖一个标量参数：够真跑 backward/optimizer，又不用建整张网。"""

    def __init__(self) -> None:
        super().__init__()
        self.p = torch.nn.Parameter(torch.tensor(0.1))


def _forward(model, obs, _scalars, _inject, _mask):
    n = int(obs.shape[0])
    logits = model.p * torch.ones(n, 8)
    logp = torch.log_softmax(logits, dim=-1)
    value = model.p * torch.ones(n)
    return logp, None, value


def _chunk(n: int) -> dict[str, np.ndarray]:
    return {
        "obs": np.zeros((n, 4, 26, 26), dtype=np.uint8),
        "scalars": np.zeros((n, 12), dtype=np.float32),
        "inject": np.zeros((n, 9), dtype=np.float32),
        "a": np.zeros(n, dtype=np.int64),
        "lp": np.full(n, -2.0, dtype=np.float32),
        "mask": np.ones((n, 8), dtype=np.int64),
        "adv": np.zeros(n, dtype=np.float32),
        "ret": np.zeros(n, dtype=np.float32),
    }


def test_run_ppo_marks_xla_boundary_per_minibatch(monkeypatch) -> None:
    marks: list[object] = []
    # raising=False：修复前 loop 模块还没有这个名字（本用例先红、不因 AttributeError 红）。
    monkeypatch.setattr(ppo_loop, "xla_mark_step", marks.append, raising=False)
    model = _TinyModel()
    opt = torch.optim.SGD(model.parameters(), lr=0.1)
    chunks = [_chunk(4), _chunk(4)]
    epochs = 2
    out = run_ppo(
        PPOSpec(
            model=model,
            opt=opt,
            chunks=chunks,
            epochs=epochs,
            device="cpu",
            head=HeadSpec(tag="t", a_key="a", lp_key="lp", mask_key="mask"),
            terms=LossTerms(forward=_forward, ent_coef=0.0),
        )
    )
    assert out["early_stopped"] is False
    assert len(marks) == epochs * len(chunks), (
        f"每个 minibatch 后必须落一次 XLA 图边界：期望 {epochs * len(chunks)} 次，实际 {len(marks)} 次"
    )
