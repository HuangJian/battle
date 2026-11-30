"""intent semi-MDP shard 的**框架无关**装载面（2026-11-29）。

`worker/ppo/intent.py`（torch 后端）与 `worker/ppo/intent_paddle.py`（Paddle 后端）
共用这一份字段表 / npy 装载 / 变步长 GAE。这里只碰 numpy 与 `worker/ppo/np_core`，
**不 import torch / paddle** —— Paddle 镜像没有 torch，不能从那边复用 torch 模块。

字段表与 `tools/sim/export-intent-rollout.ts::writeIntentShard` 逐项对应；
改一侧必须同步另一侧（行宽与文件名都是契约）。
"""

from __future__ import annotations

from typing import cast

import numpy as np
import numpy.typing as npt

from common.contracts import INTENT_EPISODE_FIELDS, IntentEpisode
from worker.ppo._episode import episode_from_shard
from worker.ppo.np_core import (
    LoadEpisodesSpec,
    compute_gae,
    discover_shards,
    load_episodes_common,
    load_shard_fields,
)

#: 意图 shard 字段表：{key: (filename, dtype)}。
INTENT_SHARD_SPEC: dict[str, tuple[str, npt.DTypeLike]] = {
    "obs": ("obs.npy", np.uint8),
    "scalars": ("scalars.npy", np.float32),
    "inject": ("inject.npy", np.float32),
    "a_intent": ("a_intent.npy", np.int64),
    "lp_intent": ("lp_intent.npy", np.float32),
    "value": ("value.npy", np.float32),
    "reward": ("reward.npy", np.float32),
    "done": ("done.npy", np.int64),
    "mask": ("mask.npy", np.int64),
    "dt": ("dt.npy", np.int64),
}


def discover_intent_shards(root: str) -> list[str]:
    return discover_shards(root, ("reward.npy", "obs.npy", "dt.npy"))


def load_intent_shard(dirpath: str) -> dict[str, np.ndarray]:
    return load_shard_fields(dirpath, INTENT_SHARD_SPEC)


def compute_gae_intent(
    rewards,
    values,
    dones,
    dt,
    gamma_tick: float,
    lam: float,
):
    """意图步 GAE：每步折扣 γ_step = γ_tick^Δt（Δt = 窗口时长 tick）。

    Δt≡1 时与 per-tick 定长 GAE 逐字节一致（`tests/worker/test_ppo_intent.py` 断言）。
    `rewards[t]=r_{t+1}`、`values[t]=V(s_t)`、`dones[t]`=是否终局步。
    """
    return compute_gae(rewards, values, dones, gamma_tick, lam, dt)


def load_episode_from_shard(
    dirpath: str, gamma: float = 0.995, lam: float = 0.95
) -> IntentEpisode | None:
    """流式 backend 接口：单 shard → 可训练 episode（adv/ret 未归一）。"""
    ep = episode_from_shard(
        load_intent_shard(dirpath),
        lambda d: compute_gae_intent(d["reward"], d["value"], d["done"], d["dt"], gamma, lam),
        fields=INTENT_EPISODE_FIELDS,
    )
    return None if ep is None else cast(IntentEpisode, ep)


def load_episodes_intent(
    data_root: str, gamma: float = 0.995, lam: float = 0.95, normalize_adv: bool = True
) -> list[dict]:
    """全盘装载（intent semi-MDP：变步长 GAE + adv/ret 双归一）。"""
    return load_episodes_common(
        LoadEpisodesSpec(
            data_root=data_root,
            label="ppo_intent",
            shard_kind="intent RL",
            need_files=("reward.npy", "obs.npy", "dt.npy"),
            shard_loader=load_intent_shard,
            gae=lambda d: compute_gae_intent(
                d["reward"], d["value"], d["done"], d["dt"], gamma, lam
            ),
            gae_name="variable-step GAE",
            normalize_ret=True,
            normalize_adv=normalize_adv,
        )
    )


__all__ = [
    "INTENT_SHARD_SPEC",
    "compute_gae_intent",
    "discover_intent_shards",
    "load_episode_from_shard",
    "load_episodes_intent",
    "load_intent_shard",
]
