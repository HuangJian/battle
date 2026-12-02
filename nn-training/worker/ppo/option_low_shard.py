"""option_low_shard.py — P′-4c per-tick option-low shard 的框架无关装载面（2026-12-01）。

由 `tools/sim/export-option-low-rollout.ts::writeOptionLowShard` 产出；字段表与落盘端
逐项对应，改一侧必须同步另一侧（文件名/行宽/键名都是契约）。

与 per-tick shard 的差别只在**动作面**：
  · 24 联合动作 `a_low` + 行为密度 `mu_old` + 诊断 `lp_head_old`；
  · 执行器动作 `a_exec` 与 16 维 `option_ctx`（option one-hot + age/120 + exec 因素）；
  · 不再有 a_move/a_fire/lp_move/lp_fire；奖励与 per-tick 同规 —— 盘上只有
    `metrics.npy`（[N+1,METRICS_DIM]），Φ/奖励由 `biz/reward_library.py` 现算，
    **不在装载器里重写公式**。

本模块同时持有 **episode 装载 / 打包 / 分块**（2026-12-01 从 `ppo/option_low.py` 搬来）：
torch 后端（`worker/ppo/option_low.py`）与 Paddle 后端（`worker/ppo/option_low_paddle.py`）
共用这一份，Paddle 镜像没有 torch 也不能反向 import 它。这里只碰 numpy /
`worker/ppo/np_core` / `biz.reward_library`（奖励定义源），不 import torch/paddle。
"""

from __future__ import annotations

import json
import os
from typing import cast

import numpy as np
import numpy.typing as npt

from biz.reward_library import METRICS_DIM, METRICS_VERSION, RewardFn
from common.log import log
from common.option_low import OPTION_LOW_ACTION_DIM, OPTION_LOW_CONTEXT_DIM
from common.schema import BOARD, OBS_CHANNELS, POLICY_EXTRA_DIM, SCALAR_DIM
from common.shard import METRICS_NAME, RL_REWARD_FILES
from worker.ppo.np_core import (
    compute_gae,
    discover_shards,
    load_shard_fields,
    reward_from_npy,
)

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

#: 只有 `reward.npy`（wire-diet 打包端已算好）时的字段表：与上表同一份**去掉 metrics**。
#: 判据与 per-tick 同源（`worker/ppo/np_core._RL_SHARD_SPEC_REWARD`）：有 metrics 按公式算，
#: 只有 reward 则校验 `reward_meta.json` 血缘后直读。
OPTION_LOW_SHARD_SPEC_REWARD: dict[str, tuple[str, npt.DTypeLike]] = {
    k: v for k, v in OPTION_LOW_SHARD_SPEC.items() if k != "metrics"
}

#: 非批次维形状门（挡住旧 schema / 错宽度静默混装）。
OPTION_LOW_SHARD_SHAPES: dict[str, tuple[int, ...]] = {
    "obs": (OBS_CHANNELS, BOARD, BOARD),
    "scalars": (SCALAR_DIM,),
    "extra": (POLICY_EXTRA_DIM,),
    "option_ctx": (OPTION_LOW_CONTEXT_DIM,),
    "mask": (OPTION_LOW_ACTION_DIM,),
}

#: `inject` 打包布局：`[option_ctx(16) | extra(57) | one-hot(a_exec)(24)]`。
#: `run_ppo` 只透传一个张量 ⇒ 这是训练侧的唯一约定（torch / paddle 同一条）。
PACK_CTX = OPTION_LOW_CONTEXT_DIM
PACK_EXTRA = POLICY_EXTRA_DIM
PACK_EXEC = OPTION_LOW_ACTION_DIM
PACK_DIM = PACK_CTX + PACK_EXTRA + PACK_EXEC


def discover_option_low_shards(root: str) -> list[str]:
    """扫描 option-low shard 目录（obs + a_low + metrics/reward 之一齐）。"""
    return discover_shards(
        root, ("obs.npy", "a_low.npy"), need_any=RL_REWARD_FILES
    )


def load_option_low_shard(dirpath: str) -> dict[str, npt.NDArray]:
    """读一个 shard 的原始字段（含 metrics；不含 reward —— 见模块头）。"""
    return load_shard_fields(dirpath, OPTION_LOW_SHARD_SPEC, OPTION_LOW_SHARD_SHAPES)


def pack_inject(option_ctx: np.ndarray, extra: np.ndarray, a_exec: np.ndarray) -> np.ndarray:
    """[N,16] + [N,57] + [N] → [N,97]（one-hot(a_exec) 在尾段）。"""
    n = option_ctx.shape[0]
    if extra.shape[0] != n or a_exec.shape[0] != n:
        raise ValueError("pack_inject: batch 维不一致")
    oh = np.zeros((n, OPTION_LOW_ACTION_DIM), dtype=np.float32)
    oh[np.arange(n), np.asarray(a_exec, dtype=np.int64)] = 1.0
    return np.concatenate([option_ctx.astype(np.float32), extra.astype(np.float32), oh], axis=1)


def _read_manifest(dirpath: str) -> dict:
    p = os.path.join(dirpath, "manifest.json")
    if not os.path.exists(p):
        return {}
    with open(p, encoding="utf-8") as f:
        return cast("dict", json.load(f))


def load_episode_from_shard(
    dirpath: str,
    reward_fn: RewardFn,
    *,
    gamma: float = 0.995,
    lam: float = 0.95,
    it: int = 1,
) -> dict | None:
    """单 shard → episode（字段名固定；`inject` 是本模块的打包槽）。"""
    has_metrics = os.path.exists(os.path.join(dirpath, METRICS_NAME))
    spec = OPTION_LOW_SHARD_SPEC if has_metrics else OPTION_LOW_SHARD_SPEC_REWARD
    d = load_shard_fields(dirpath, spec, OPTION_LOW_SHARD_SHAPES)
    n = int(d["obs"].shape[0])
    if n == 0:
        return None
    manifest = _read_manifest(dirpath)
    mver = manifest.get("metrics_version")
    if mver is not None and int(mver) != METRICS_VERSION:
        raise ValueError(
            f"{dirpath}: metrics_version={mver} != {METRICS_VERSION}"
            "——导出器与训练侧不同源（禁止静默错读）"
        )
    outcome = str(manifest.get("outcome") or "timeout")
    if has_metrics:
        metrics = np.asarray(d.pop("metrics"), dtype=np.float64)
        if metrics.shape != (n + 1, METRICS_DIM):
            raise ValueError(
                f"{dirpath}: metrics 形状 {metrics.shape} != ({n + 1},{METRICS_DIM})"
                "（每 tick 一行 + 终局行）"
            )
        reward = reward_fn(metrics, outcome, 0.0, it)
    else:
        # wire-diet：打包端已按同一公式算好 reward（reward_meta 校验 it / 公式指纹）。
        reward = reward_from_npy(dirpath, n)
    adv, ret = compute_gae(reward, d["value"], d["done"], gamma, lam, d["dt"])
    lp_low = np.log(np.maximum(np.asarray(d["mu_old"], np.float64), 1e-12)).astype(np.float32)
    return {
        "obs": d["obs"],
        "scalars": d["scalars"],
        "inject": pack_inject(d["option_ctx"], d["extra"], d["a_exec"]),
        "a_low": d["a_low"],
        "lp_low": lp_low,
        "mask": d["mask"],
        "value": d["value"],
        "adv": adv.astype(np.float32),
        "ret": ret.astype(np.float32),
        "_meta": {
            "stage": manifest.get("stage"),
            "seed": manifest.get("seed"),
            "outcome": outcome,
            "n": n,
            "reward_mean": float(np.mean(reward)),
            "mu_old_mean": float(np.mean(d["mu_old"])),
            "low_eq_exec": float(np.mean(np.asarray(d["a_low"]) == np.asarray(d["a_exec"]))),
        },
    }


def load_episodes_option_low(
    data_root: str,
    reward_fn: RewardFn,
    *,
    gamma: float = 0.995,
    lam: float = 0.95,
    normalize_ret: bool = True,
    normalize_adv: bool = True,
    it: int = 1,
) -> tuple[list[dict], dict]:
    """全盘装载 + 全局归一（adv 必归；ret 按 `normalize_ret`）。返回 (episodes, meta)。"""
    shards = discover_option_low_shards(data_root)
    if not shards:
        raise SystemExit(f"[ppo_option_low] no option-low shards under {data_root}")
    episodes: list[dict] = []
    metas: list[dict] = []
    for sd in shards:
        ep = load_episode_from_shard(sd, reward_fn, gamma=gamma, lam=lam, it=it)
        if ep is None:
            continue
        metas.append(ep.pop("_meta"))
        episodes.append(ep)
    if not episodes:
        raise SystemExit(f"[ppo_option_low] all shards under {data_root} are empty")
    if normalize_adv:
        all_adv = np.concatenate([e["adv"] for e in episodes])
        mean, std = float(all_adv.mean()), float(all_adv.std()) + 1e-8
        for e in episodes:
            e["adv"] = (e["adv"] - mean) / std
    if normalize_ret:
        all_ret = np.concatenate([e["ret"] for e in episodes])
        mean, std = float(all_ret.mean()), float(all_ret.std()) + 1e-8
        for e in episodes:
            e["ret"] = (e["ret"] - mean) / std
    meta = {
        "games": len(episodes),
        "samples": int(sum(m["n"] for m in metas)),
        "reward_mean": float(np.mean([m["reward_mean"] for m in metas])),
        "mu_old_mean": float(np.mean([m["mu_old_mean"] for m in metas])),
        "low_eq_exec": float(np.mean([m["low_eq_exec"] for m in metas])),
        "outcomes": _count([m["outcome"] for m in metas]),
    }
    return episodes, meta


def _count(xs: list[str]) -> dict[str, int]:
    out: dict[str, int] = {}
    for x in xs:
        out[x] = out.get(x, 0) + 1
    return out


def chunks_from_episodes(
    episodes: list[dict],
    mb: int,
    seed: int = 7,
    rng: np.random.Generator | None = None,
) -> list[dict]:
    """按全局随机置换切成 mb 大小的 minibatch —— **每个 chunk 恰为 `mb`**（丢尾对齐）。

    `rng` 给定时优先（远端两核传显式随机流 `PPORng.chunk`，§P1-7）；否则按 `seed`
    现造 —— 工具/机内 pilot 的调用面保持不变。

    mb 对齐（2026-12-02，追平 per-tick `np_core.chunk_episodes` 的 2026-09-23 改造）：
    旧行为「末块可小」在 TPU/XLA 上是**每轮一次新图编译** —— 图签名 `B{n % mb}` 每期
    都不同 ⇒ 编译缓存永远打不中（真机读数 B=1024 → 0.179s/步，B=709 → 12.5s/步，
    `docs/nn/tpu-perf.md §10`）。丢弃置换序列**尾部** `n % mb` 步即可让签名恒为
    `B{mb}`：丢的是均匀随机子集，无偏；`n % mb == 0` 时逐字节不变（抽样顺序未动）。

    ⚠ 这是**语义变更**，不是纯性能补丁：参与每步梯度的样本集合变了（少 ≤ `mb-1` 步）
    ⇒ 与 2026-12-02 及以前的 GPU 腿**不可逐位比**；跨这条线只能当新实验臂。
    `n < mb`（只在小样本冒烟/单测里出现）时不裁剪 —— 丢空会静默不训练，比多编一张
    小图糟（同 per-tick 的 WARN 分支）。
    """
    if mb <= 0:
        raise ValueError(f"mb must be > 0: {mb}")
    keys = tuple(episodes[0].keys())
    data = {k: np.concatenate([e[k] for e in episodes]) for k in keys}
    n = int(data["obs"].shape[0])
    gen = rng if rng is not None else np.random.default_rng(seed)
    perm = gen.permutation(n)
    n_used = (n // mb) * mb
    if n_used == 0:
        log(f"[chunk-ol] WARN 池子 {n} 步 < mb={mb} ⇒ 不裁剪（单独一块 ragged）")
        n_used = n
    elif n_used != n:
        log(f"[chunk-ol] 丢尾 {n - n_used} 步（n={n} mb={mb}）⇒ 每块恰为 {mb}，形状恒定")
    return [{k: data[k][perm[s : s + mb]] for k in keys} for s in range(0, n_used, mb)]


__all__ = [
    "OPTION_LOW_SHARD_SHAPES",
    "OPTION_LOW_SHARD_SPEC",
    "PACK_CTX",
    "PACK_DIM",
    "PACK_EXEC",
    "PACK_EXTRA",
    "chunks_from_episodes",
    "discover_option_low_shards",
    "load_episode_from_shard",
    "load_episodes_option_low",
    "load_option_low_shard",
    "pack_inject",
]
