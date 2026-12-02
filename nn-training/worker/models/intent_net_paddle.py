"""Paddle twin of `worker.models.intent_net.IntentNet`（2026-11-29）。

主干直接复用 `student_paddle.StudentNet`（与 torch 侧同名同形，权重 JSON 的
stem/blocks/fc 键逐字节一致），只追加 4 个头：intent(8/6) / enemy(5) / anchor(16)
/ value(1)，并把运行时注入拼进 128 维隐藏（head_in = 128 + injectDim）。

`forward_rl` 是训练侧用的四元组入口；`forward` 与 torch 侧同形（三元组），
用于 kickstart ref 前向与权重对账。**不 import torch** —— Paddle 镜像没有 torch。
"""

from __future__ import annotations

import math

import paddle

from common.schema import ENTITY_FEAT_DIM, ENTITY_TOKENS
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
        self.entity = bool(spec.entity)
        self.entity_hidden = spec.entity_hidden
        if self.entity:
            h = spec.entity_hidden
            self.entity_embed1 = TorchLinear(
                ENTITY_FEAT_DIM,
                h,
                weight_attr=_kaiming_uniform(ENTITY_FEAT_DIM),
                bias_attr=_zero_bias(),
            )
            self.entity_embed2 = TorchLinear(
                h,
                h,
                weight_attr=_kaiming_uniform(h),
                bias_attr=_zero_bias(),
            )
            self.entity_q = TorchLinear(
                self.head_hidden,
                h,
                weight_attr=_kaiming_uniform(self.head_hidden),
                bias_attr=_zero_bias(),
            )
            self.entity_k = TorchLinear(
                h,
                h,
                weight_attr=_kaiming_uniform(h),
                bias_attr=_zero_bias(),
            )
            self.entity_v = TorchLinear(
                h,
                h,
                weight_attr=_kaiming_uniform(h),
                bias_attr=_zero_bias(),
            )
            self.entity_out = TorchLinear(
                h,
                self.head_hidden,
                weight_attr=_kaiming_uniform(h),
                bias_attr=_zero_bias(),
            )
            # 行为门：residual 出投影从 0 起（首步与基线逐位相同），与 torch 侧一致。
            self.entity_out.weight.set_value(paddle.zeros_like(self.entity_out.weight))
            self.entity_out.bias.set_value(paddle.zeros_like(self.entity_out.bias))

    def _entity_context(
        self,
        h: paddle.Tensor,
        entities: paddle.Tensor,
        entity_mask: paddle.Tensor,
    ) -> paddle.Tensor:
        e = paddle.nn.functional.relu(self.entity_embed1(entities.astype("float32")))
        e = paddle.nn.functional.relu(self.entity_embed2(e))
        q = self.entity_q(h)
        k = self.entity_k(e)
        v = self.entity_v(e)
        scores = paddle.matmul(q.unsqueeze(1), k, transpose_y=True).squeeze(1)
        scores = scores / math.sqrt(self.entity_hidden)
        mask = entity_mask.astype("float32") > 0
        scores = paddle.where(mask, scores, paddle.full_like(scores, -1e9))
        alpha = paddle.nn.functional.softmax(scores, axis=1)
        ctx = paddle.matmul(alpha.unsqueeze(1), v).squeeze(1)
        any_valid = paddle.any(mask, axis=1, keepdim=True).astype("float32")
        return self.entity_out(ctx) * any_valid

    def _head_input(
        self,
        obs: paddle.Tensor,
        scalars: paddle.Tensor,
        inject: paddle.Tensor,
        entities: paddle.Tensor | None = None,
        entity_mask: paddle.Tensor | None = None,
    ):
        h = self.features(obs, scalars)
        if self.entity:
            if entities is None or entity_mask is None:
                raise ValueError("IntentNetPaddle(entity=True) 必须喂 entities/entity_mask")
            h = h + self._entity_context(h, entities, entity_mask)
        return h, paddle.concat([h, inject.astype("float32")], axis=1)

    def forward(  # ty: ignore[incompatible-method-override]
        self,
        obs: paddle.Tensor,
        scalars: paddle.Tensor,
        inject: paddle.Tensor | None = None,
        value: bool = False,
        entities: paddle.Tensor | None = None,
        entity_mask: paddle.Tensor | None = None,
        *,
        extra: paddle.Tensor | None = None,
    ) -> tuple[paddle.Tensor, ...]:
        inject = inject if inject is not None else extra
        if inject is None:
            inject = paddle.zeros([obs.shape[0], self.inject_dim], dtype="float32")
        _h, h = self._head_input(obs, scalars, inject, entities, entity_mask)
        out: tuple[paddle.Tensor, ...] = (
            self.intent_head(h),
            self.enemy_head(h),
            self.anchor_head(h),
        )
        if value:
            return (*out, self.value_head(h))
        return out

    def forward_rl(
        self,
        obs: paddle.Tensor,
        scalars: paddle.Tensor,
        inject: paddle.Tensor,
        entities: paddle.Tensor | None = None,
        entity_mask: paddle.Tensor | None = None,
    ) -> tuple[paddle.Tensor, paddle.Tensor, paddle.Tensor, paddle.Tensor]:
        """训练入口：value 与三头并列吃同一份 137 维隐藏。"""
        out = self.forward(
            obs, scalars, inject, value=True, entities=entities, entity_mask=entity_mask
        )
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
        if self.entity:
            d.update(
                {
                    "entityTokens": ENTITY_TOKENS,
                    "entityFeatDim": ENTITY_FEAT_DIM,
                    "entityHidden": self.entity_hidden,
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
