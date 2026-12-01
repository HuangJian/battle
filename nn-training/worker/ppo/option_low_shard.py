"""option_low_shard.py — P′-4c per-tick option-low shard 的框架无关装载面（2026-12-01）。

由 `tools/sim/export-option-low-rollout.ts::writeOptionLowShard` 产出；字段表与落盘端
逐项对应，改一侧必须同步另一侧（文件名/行宽/键名都是契约）。

与 per-tick shard 的差别只在**动作面**：
  · 24 联合动作 `a_low` + 行为密度 `mu_old` + 诊断 `lp_head_old`；
  · 执行器动作 `a_exec` 与 16 维 `option_ctx`（option one-hot + age/120 + exec 因素）；
  · 不再有 a_move/a_fire/lp_move/lp_fire；奖励与 per-tick 同规 —— 盘上只有
    `metrics.npy`（[N+1,METRICS_DIM]），Φ/奖励由 `biz/reward_library.py` 现算，
    **不在装载器里重写公式**。

这里只碰 numpy 与 `worker/ppo/np_core`，不 import torch/paddle（Paddle 镜像无 torch）。
"""

from __future__ import annotations

import numpy as np
import numpy.typing as npt
from common.option_low import OPTION_LOW_ACTION_DIM, OPTION_LOW_CONTEXT_DIM
from common.schema import BOARD, OBS_CHANNELS, POLICY_EXTRA_DIM, SCALAR_DIM
from common.shard import METRICS_NAME

from worker.ppo.np_core import discover_shards, load_shard_fields

#: 字段表：{key: (filename, dtype)}（与 TS writer 的 13 个文件一一对应）。
OPTION_LOW_SHARD_SPEC: dict[str, tuple[str, npt.DTypeLike]] = {
    "obs": ("obs.npy", np.uint8),
    "scalars": ("scalars.npy", np.float32),
    "extra": ("extra.npy", np.float32),
    "option_ctx": ("option_ctx.npy", np.float32),
    "a_exec": ("a_exec.npy", np.int64),
    "a_low": ("a_low.npy", np.int64),
    "mu_old": ("mu_old.npy", np.float32),
    "lp_head_old": ("lp_head_old.npy", np.float32),
    "value": ("value.npy", np.float32),
    "metrics": (METRICS_NAME, np.float32),
    "done": ("done.npy", np.int64),
    "dt": ("dt.npy", np.int64),
    "mask": ("mask.npy", np.int64),
}

#: 非批次维形状门（挡住旧 schema / 错宽度静默混装）。
OPTION_LOW_SHARD_SHAPES: dict[str, tuple[int, ...]] = {
    "obs": (OBS_CHANNELS, BOARD, BOARD),
    "scalars": (SCALAR_DIM,),
    "extra": (POLICY_EXTRA_DIM,),
    "option_ctx": (OPTION_LOW_CONTEXT_DIM,),
    "mask": (OPTION_LOW_ACTION_DIM,),
}


def discover_option_low_shards(root: str) -> list[str]:
    """扫描 option-low shard 目录（obs + a_low + metrics 三者齐）。"""
    return discover_shards(root, ("obs.npy", "a_low.npy", METRICS_NAME))


def load_option_low_shard(dirpath: str) -> dict[str, npt.NDArray]:
    """读一个 shard 的原始字段（含 metrics；不含 reward —— 见模块头）。"""
    return load_shard_fields(dirpath, OPTION_LOW_SHARD_SPEC, OPTION_LOW_SHARD_SHAPES)


__all__ = [
    "OPTION_LOW_SHARD_SHAPES",
    "OPTION_LOW_SHARD_SPEC",
    "discover_option_low_shards",
    "load_option_low_shard",
]
