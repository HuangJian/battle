"""intent 网络的框架无关架构面（2026-11-29，Paddle twin 前置）。

torch `IntentNet` 与 Paddle `IntentNetPaddle` 共用这里的维度常量与权重 `arch` 读取；
`read_intent_arch_spec` 是**显式门**：`kind != "intent"` 的权重绝不许被建成 intent 模型
（否则 Paddle 侧会拿 per-tick 头静默跑完一整轮，日志还一片绿）。
"""

from __future__ import annotations

from dataclasses import dataclass

from common.errors import ProtocolError
from worker.data.weights_meta import read_weights_meta
from worker.models.arch_meta import NetSpec, read_arch_spec

INTENT_DIM = 8
ENEMY_HEAD_DIM = 5  # none + e0..e3
ANCHOR_HEAD_DIM = 16  # role 槽位（vocab.ANCHOR_ROLE_IDS）
INJECT_DIM = 9  # one-hot(8) + duration(1)


@dataclass(frozen=True, kw_only=True)
class IntentArchSpec:
    net: NetSpec
    intent_dim: int = INTENT_DIM
    inject_dim: int = INJECT_DIM

    @property
    def head_in(self) -> int:
        return self.net.head_hidden + self.inject_dim


def read_intent_arch_spec(weights_path: str | None) -> IntentArchSpec:
    """权重 `arch` → intent 构造规格；`None` = 8 维 legacy 默认档。

    已给的权重必须 `arch.kind == "intent"`；`intentDim` 只认 8（legacy）或 6（option 联合槽），
    `injectDim` 必须 = `intentDim + 1`。任何不符都响亮拒收——这是 Paddle 侧最容易
    「建错模型却照跑」的那一道门。
    """
    if not weights_path:
        return IntentArchSpec(net=read_arch_spec(None))
    meta = read_weights_meta(weights_path)
    arch = meta.get("arch") or {}
    kind = arch.get("kind")
    if kind != "intent":
        raise ProtocolError(
            f"intent 权重 {weights_path}: arch.kind={kind!r}，只认 'intent'——"
            "拒绝拿 per-tick / goal 权重建 intent 模型（静默错语义）"
        )
    try:
        dim = int(arch.get("intentDim", INTENT_DIM))
        inject = int(arch.get("injectDim", dim + 1))
    except (TypeError, ValueError) as exc:
        raise ProtocolError(f"intent 权重 {weights_path}: intentDim/injectDim 非整数") from exc
    if dim not in (INTENT_DIM, 6):
        raise ProtocolError(f"intent 权重 {weights_path}: intentDim={dim} 不支持（只认 8 / 6）")
    if inject != dim + 1:
        raise ProtocolError(
            f"intent 权重 {weights_path}: injectDim={inject} != intentDim+1={dim + 1}"
        )
    return IntentArchSpec(net=read_arch_spec(weights_path), intent_dim=dim, inject_dim=inject)


__all__ = [
    "ANCHOR_HEAD_DIM",
    "ENEMY_HEAD_DIM",
    "INJECT_DIM",
    "INTENT_DIM",
    "IntentArchSpec",
    "read_intent_arch_spec",
]
