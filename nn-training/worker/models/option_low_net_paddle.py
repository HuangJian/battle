"""option_low_net_paddle.py — `OptionLowNet` 的 Paddle 双生（P′-4c P1，2026-12-01）。

主干直接复用 `student_paddle.StudentNet`（与 torch 侧同名同形，权重 JSON 逐字节一致），
只追加 option-conditioned 低层两头：

  · `low_head: (policy_input_dim + 16) -> 24`，**零初始化**（correction=0 ⇒ π_head=prior）；
  · `low_value_head: (policy_input_dim + 16) -> 1`（context 列由 warmstart 置零）。

`forward_option_low` 与 torch 版同签名；混合/logp/μ 公式在 `common/option_low.py`。
**不 import torch** —— Paddle 镜像没有 torch。
"""

from __future__ import annotations

import paddle

from common.option_low import OPTION_LOW_ACTION_DIM, OPTION_LOW_CONTEXT_DIM
from worker.models.arch_meta import NetSpec, read_arch_spec
from worker.models.student_paddle import (
    StudentNet,
    TorchLinear,
    _kaiming_uniform,
    _zero_bias,
    load_state_into,
    save_weights_json,
)


class OptionLowNetPaddle(StudentNet):
    """`OptionLowNet` 的 Paddle 双生；参数名/形状与 torch 版逐一对应。"""

    def __init__(self, spec: NetSpec, context_dim: int = OPTION_LOW_CONTEXT_DIM):
        self.context_dim = int(context_dim)
        super().__init__(spec)
        head_in = self.policy_input_dim + self.context_dim
        self.low_head = TorchLinear(
            head_in,
            OPTION_LOW_ACTION_DIM,
            weight_attr=_zero_bias(),
            bias_attr=_zero_bias(),
        )
        self.low_value_head = TorchLinear(
            head_in,
            1,
            weight_attr=_kaiming_uniform(head_in),
            bias_attr=_zero_bias(),
        )

    def _policy_features(
        self,
        obs: paddle.Tensor,
        scalars: paddle.Tensor,
        extra: paddle.Tensor | None,
    ) -> paddle.Tensor:
        if self.spatial_tower:
            buf = self._spatial(obs)
            h = self.features(obs, scalars, buf)
            return self.policy_features(obs, scalars, extra, hidden=h, buf=buf)
        h = self.features(obs, scalars)
        return self.policy_features(obs, scalars, extra, hidden=h)

    def forward_option_low(
        self,
        obs: paddle.Tensor,
        scalars: paddle.Tensor,
        extra: paddle.Tensor | None,
        context: paddle.Tensor,
    ) -> tuple[paddle.Tensor, paddle.Tensor]:
        if context.shape[-1] != self.context_dim:
            raise ValueError(
                f"OptionLowNetPaddle: context={tuple(context.shape)} 末维必须 {self.context_dim}"
            )
        pf = self._policy_features(obs, scalars, extra)
        z = paddle.concat([pf, context.astype("float32")], axis=1)
        return self.low_head(z), self.low_value_head(z)

    def arch(self) -> dict[str, object]:
        d: dict[str, object] = dict(super().arch())
        d["kind"] = "option-low"
        d["contextDim"] = self.context_dim
        d["actionDim"] = OPTION_LOW_ACTION_DIM
        return d


def build_option_low_model(weights_path: str) -> OptionLowNetPaddle:
    """按权重 arch 构建并装载（arch 门与 torch 侧同源：`read_arch_spec`）。"""
    model = OptionLowNetPaddle(read_arch_spec(weights_path))
    load_state_into(model, weights_path)
    return model


__all__ = [
    "OptionLowNetPaddle",
    "build_option_low_model",
    "load_state_into",
    "save_weights_json",
]
