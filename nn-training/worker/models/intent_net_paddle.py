"""Paddle twin of `worker.models.intent_net.IntentNet`（2026-11-29）。

主干直接复用 `student_paddle.StudentNet`（与 torch 侧同名同形，权重 JSON 的
stem/blocks/fc 键逐字节一致），只追加 4 个头：intent(8/6) / enemy(5) / anchor(16)
/ value(1)，并把运行时注入拼进 128 维隐藏（head_in = 128 + injectDim）。

`forward_rl` 是训练侧用的四元组入口；`forward` 与 torch 侧同形（三元组），
用于 kickstart ref 前向与权重对账。**不 import torch** —— Paddle 镜像没有 torch。
"""

from __future__ import annotations

import paddle

from worker.models.intent_arch import (
    ANCHOR_HEAD_DIM,
    ENEMY_HEAD_DIM,
    IntentArchSpec,
    read_intent_arch_spec,
)
from worker.models.student_paddle import (
    StudentNet,
    TorchLinear,
    _kaiming_uniform,
    _zero_bias,
    load_state_into,
    save_weights_json,
)


class IntentNetPaddle(StudentNet):
    """`IntentNet` 的 Paddle 双生；参数名/形状与 torch 版逐一对应。"""

    def __init__(self, spec: IntentArchSpec):
        self.intent_dim = spec.intent_dim
        self.inject_dim = spec.inject_dim
        super().__init__(spec.net)
        head_in = spec.head_in
        self.intent_head = TorchLinear(
            head_in,
            spec.intent_dim,
            weight_attr=_kaiming_uniform(head_in),
            bias_attr=_zero_bias(),
        )
        self.enemy_head = TorchLinear(
            head_in,
            ENEMY_HEAD_DIM,
            weight_attr=_kaiming_uniform(head_in),
            bias_attr=_zero_bias(),
        )
        self.anchor_head = TorchLinear(
            head_in,
            ANCHOR_HEAD_DIM,
            weight_attr=_kaiming_uniform(head_in),
            bias_attr=_zero_bias(),
        )
        self.value_head = TorchLinear(
            head_in,
            1,
            weight_attr=_kaiming_uniform(head_in),
            bias_attr=_zero_bias(),
        )

    def _head_input(self, obs: paddle.Tensor, scalars: paddle.Tensor, inject: paddle.Tensor):
        h = self.features(obs, scalars)
        return h, paddle.concat([h, inject.astype("float32")], axis=1)

    def forward(
        self,
        obs: paddle.Tensor,
        scalars: paddle.Tensor,
        inject: paddle.Tensor | None = None,
        value: bool = False,
    ) -> tuple[paddle.Tensor, ...]:
        if inject is None:
            inject = paddle.zeros([obs.shape[0], self.inject_dim], dtype="float32")
        _h, h = self._head_input(obs, scalars, inject)
        out: tuple[paddle.Tensor, ...] = (
            self.intent_head(h),
            self.enemy_head(h),
            self.anchor_head(h),
        )
        if value:
            return (*out, self.value_head(h))
        return out

    def forward_rl(
        self, obs: paddle.Tensor, scalars: paddle.Tensor, inject: paddle.Tensor
    ) -> tuple[paddle.Tensor, paddle.Tensor, paddle.Tensor, paddle.Tensor]:
        """训练入口：value 与三头并列吃同一份 137 维隐藏。"""
        out = self.forward(obs, scalars, inject, value=True)
        return out[0], out[1], out[2], out[3]

    def arch(self) -> dict[str, object]:
        d: dict[str, object] = dict(super().arch())
        d["intent"] = {k: v for k, v in d.items() if k != "kind"}
        d.update(
            {
                "kind": "intent",
                "intentDim": self.intent_dim,
                "enemyDim": ENEMY_HEAD_DIM,
                "anchorDim": ANCHOR_HEAD_DIM,
                "injectDim": self.inject_dim,
            }
        )
        return d


def build_ppo(weights_path: str | None) -> IntentNetPaddle:
    """`worker.ppo.intent.build_rl_net` 的 Paddle 双生；arch 门在 `read_intent_arch_spec`。"""
    return IntentNetPaddle(read_intent_arch_spec(weights_path))


def build_rl_net(weights_path: str | None) -> IntentNetPaddle:
    return build_ppo(weights_path)


__all__ = [
    "IntentNetPaddle",
    "build_ppo",
    "build_rl_net",
    "load_state_into",
    "save_weights_json",
]
