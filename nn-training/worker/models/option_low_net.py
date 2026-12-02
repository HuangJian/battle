"""option_low_net.py — P′-4c option-conditioned 低层 head（torch）。

复用 per-tick `StudentNet` 主干/头，追加：
  · `low_head: (policy_input_dim + 16) -> 24`（24 联合动作 correction logits）
  · `low_value_head: (policy_input_dim + 16) -> 1`

`low_head` **零初始化**：correction=0 ⇒ π_head = 执行器先验（ε-smoothed one-hot），
不是随机策略；`low_value_head` 的 context 列零初始化、旧列可从 per-tick value 头拷贝
（`--warmstart-from`）。混合/logp/μ 公式在 `common/option_low.py`，本文件只负责网络。
"""

from __future__ import annotations

from pathlib import Path

import torch
import torch.nn as nn

from common.option_low import OPTION_LOW_ACTION_DIM, OPTION_LOW_CONTEXT_DIM
from worker.data.weights_io import load_weights_json, save_weights_json
from worker.models.arch_meta import NetSpec, read_arch_spec
from worker.models.option_low_features import policy_features_from
from worker.models.student import StudentNet


class OptionLowNet(StudentNet):
    """StudentNet trunk + option-context low head / value head."""

    def __init__(self, spec: NetSpec, context_dim: int = OPTION_LOW_CONTEXT_DIM):
        super().__init__(spec)
        self.context_dim = int(context_dim)
        head_in = self.policy_input_dim + self.context_dim
        self.low_head = nn.Linear(head_in, OPTION_LOW_ACTION_DIM)
        self.low_value_head = nn.Linear(head_in, 1)
        # 行为门：correction=0 ⇒ π_head=prior（执行器）；value 用常规初始化。
        with torch.no_grad():
            self.low_head.weight.zero_()
            self.low_head.bias.zero_()
        nn.init.kaiming_uniform_(self.low_value_head.weight, nonlinearity="relu")
        nn.init.zeros_(self.low_value_head.bias)

    def forward_option_low(
        self,
        obs: torch.Tensor,
        scalars: torch.Tensor,
        extra: torch.Tensor | None,
        context: torch.Tensor,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        if context.shape[-1] != self.context_dim:
            raise ValueError(
                f"OptionLowNet: context={(tuple(context.shape))} 末维必须 {self.context_dim}"
            )
        pf = policy_features_from(
            spatial_tower=self.spatial_tower,
            spatial=self._spatial,
            features=self.features,
            policy_features=self.policy_features,
            obs=obs,
            scalars=scalars,
            extra=extra,
        )
        z = torch.cat([pf, context.float()], dim=1)
        return self.low_head(z), self.low_value_head(z)

    def forward(
        self,
        obs: torch.Tensor,
        scalars: torch.Tensor,
        extra: torch.Tensor | None = None,
        context: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        """`forward_option_low` 的**位置参数别名**，唯一目的是让 `DataParallel` 能代理它。

        DP 只把 `forward` 分发到各卡；自定义方法名它不认识（直接调 = `AttributeError`），
        而先 `unwrap_module` 再调又让前向绕过 DP（只有 `device_ids[0]` 在算，2026-12-02
        kaggle 双 T4 现场：卡 1 util 恒 0%）。所以训练前向在包装形态下走
        `model(obs, scalars, extra, context)`，非包装形态仍走 `forward_option_low`。

        **不加关键字参数**：DP 的 kwargs 不 scatter，而 `alpha` 本来也不属于网络
        （它只在 `forward_mixture` 里参与混合物 log-prob）。

        `extra`/`context` 带默认值只为兼容 `StudentNet.forward` 的签名（mypy override 检查：
        子类只能加可选参数）；`context` 缺席时直接报错，不猜。
        """
        if context is None:
            raise ValueError("OptionLowNet.forward: context 必传（DP 代理入口）")
        return self.forward_option_low(obs, scalars, extra, context)

    def arch(self) -> dict:
        d = super().arch()
        d["kind"] = "option-low"
        d["contextDim"] = self.context_dim
        d["actionDim"] = OPTION_LOW_ACTION_DIM
        return d


def export_option_low_weights(model: OptionLowNet, out_path: str) -> None:
    save_weights_json(model, out_path)


def load_option_low_weights(model: OptionLowNet, weights_path: str) -> None:
    meta, params = load_weights_json(weights_path)
    if meta.get("arch", {}).get("kind") != "option-low":
        raise ValueError(f"{weights_path}: arch.kind != option-low")
    sd = model.state_dict()
    missing = [k for k in sd if k not in params]
    if missing:
        raise ValueError(f"{weights_path}: missing keys {missing}")
    for k, v in params.items():
        if k not in sd:
            raise ValueError(f"{weights_path}: unexpected key {k}")
        if tuple(v.shape) != tuple(sd[k].shape):
            raise ValueError(f"{weights_path}: {k} shape {tuple(v.shape)} != {tuple(sd[k].shape)}")
    model.load_state_dict(params, strict=True)


def build_option_low_model(weights_path: str) -> OptionLowNet:
    spec = read_arch_spec(weights_path)
    model = OptionLowNet(spec)
    load_option_low_weights(model, weights_path)
    return model


def warmstart_from_student(src_path: str, dst_path: str, seed: int = 20261201) -> dict:
    """per-tick StudentNet/PPOStudent → OptionLowNet（low_head 零；value 列拷贝）。"""
    meta, params = load_weights_json(src_path)
    arch = meta.get("arch") or {}
    if arch.get("kind") not in ("student", "ppo"):
        raise ValueError(f"warmstart 只认 per-tick student/ppo 权重，got {arch.get('kind')!r}")
    torch.manual_seed(seed)
    spec = read_arch_spec(src_path)
    model = OptionLowNet(spec)
    sd = model.state_dict()
    loaded: list[str] = []
    for k, v in params.items():
        if k in sd:
            if tuple(v.shape) != tuple(sd[k].shape):
                raise ValueError(f"{src_path}: {k} shape {tuple(v.shape)} != {tuple(sd[k].shape)}")
            with torch.no_grad():
                sd[k].copy_(v)
            loaded.append(k)
    # 源 value_head -> low_value_head 的前 policy_input_dim 列；context 列保持 0。
    vw = params.get("value_head.weight")
    vb = params.get("value_head.bias")
    if vw is not None:
        pf = model.policy_input_dim
        if int(vw.shape[1]) != pf:
            raise ValueError(f"{src_path}: value_head width {vw.shape[1]} != pf {pf}")
        with torch.no_grad():
            model.low_value_head.weight.zero_()
            model.low_value_head.weight[:, :pf].copy_(vw)
            if vb is not None:
                model.low_value_head.bias.copy_(vb.reshape(-1))
    missing = [k for k in sd if k not in params]
    bad = [k for k in missing if not k.startswith(("low_head.", "low_value_head."))]
    if bad:
        raise ValueError(f"{src_path}: 非 low 头键缺失 {bad}")
    Path(dst_path).parent.mkdir(parents=True, exist_ok=True)
    save_weights_json(
        model,
        dst_path,
        extra_meta={
            "warmstart_from": src_path,
            "warmstart_missing": sorted(missing),
            "option_low_init": "zero_low_head",
            "option_low_seed": seed,
        },
    )
    return {
        "out": dst_path,
        "loaded": len(loaded),
        "new_keys": sorted(missing),
        "params": sum(int(p.numel()) for p in model.parameters()),
        "arch": model.arch(),
    }
