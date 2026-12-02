"""option_low_features.py — option-low 双网共用的 policy 特征拼装（无 torch/paddle import）。

torch 与 paddle 的 `OptionLowNet` 在这里只差张量类型；「spatial_tower 开时先算 buf
再算 hidden」这段顺序是同一条契约，逐字节抄两份会被复用账本（`tests/test_reuse_ledger.py`）
当场抓住。落点刻意不 import 任一框架：三个能力以 callable 注入，返回类型由调用点推断。
"""

from __future__ import annotations

from collections.abc import Callable
from typing import TypeVar

T = TypeVar("T")


def policy_features_from(
    *,
    spatial_tower: bool,
    spatial: Callable[[T], T],
    features: Callable[..., T],
    policy_features: Callable[..., T],
    obs: T,
    scalars: T,
    extra: T | None,
) -> T:
    """拼出 `[pf | context]` 里的 pf；spatial 分支的 buf/hidden 顺序不可调换。"""
    if spatial_tower:
        buf = spatial(obs)
        h = features(obs, scalars, buf)
        return policy_features(obs, scalars, extra, hidden=h, buf=buf)
    h = features(obs, scalars)
    return policy_features(obs, scalars, extra, hidden=h)
