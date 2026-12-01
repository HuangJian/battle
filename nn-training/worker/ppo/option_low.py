"""option_low.py — P′-4c 低层 PPO 后端（24 联合动作 + 显式混合物）。

与 intent 后端（`worker/ppo/intent.py`）同一骨架：装载 per-tick shard → 奖励/GAE →
minibatch → `worker.ppo.loop.run_ppo`。三处不同：

  1. **动作 = 24 联合**（hold2 × move4 × fire3），行为分布是
     `μ = (1−α)·one-hot(a_exec) + α·π_head`，`π_head = softmax(logits + log prior)`。
     `run_ppo` 的 `LossTerms.forward` 直接返回 **log μ**（不是 logits），
     于是 ratio/entropy/KL 全部自动落在 μ 上，数学与 `src/nn/option-low.ts` 逐式相同。
  2. **奖励来自 metrics**：shard 与 per-tick 同规（`metrics.npy` [N+1,METRICS_DIM]），
     由课程公式 `RewardFn` 现算 Φ 后差分；本模块不重写奖励。
  3. **输入打包**：`run_ppo` 只透传 `inject` 一个张量 ⇒ 本后端把
     `[option_ctx(16) | extra(57) | one-hot(a_exec)(24)]` 拼成 97 维 inject，
     前向闭包再拆开。字段名 `inject` 只是运输槽，内容由本模块定义。

不 import paddle；P3 pilot 是 torch-only（Paddle 双生留给远端训练核接线时再做）。
"""

from __future__ import annotations

import importlib.util as _ilu

if _ilu.find_spec("common") is None:  # 直接跑脚本时补仓库根
    import sys as _sys
    from pathlib import Path as _Path

    _sys.path.insert(0, str(_Path(__file__).resolve().parent.parent.parent))

import json
import os

import numpy as np
import torch
import torch.nn.functional as F
from biz.reward_library import METRICS_DIM, METRICS_VERSION, RewardFn
from common.option_low import (
    EXEC_PRIOR_EPS,
    OPTION_LOW_ACTION_DIM,
    OPTION_LOW_CONTEXT_DIM,
)
from common.schema import POLICY_EXTRA_DIM

from worker.models.arch_meta import NetSpec, read_arch_spec
from worker.models.option_low_net import OptionLowNet, load_option_low_weights
from worker.ppo.loop import HeadSpec, LossTerms, PPOSpec, run_ppo
from worker.ppo.np_core import compute_gae
from worker.ppo.option_low_shard import discover_option_low_shards, load_option_low_shard
from worker.ppo.rng import PPORng

# ---- 超参（与 intent 同源；α 由调用方显式给，首版固定 0.5） ----
GAMMA = 0.995
LAM = 0.95
CLIP_EPS = 0.2
VF_COEF = 1.0
ENT_COEF = 0.08
MAX_GRAD_NORM = 1.0
TARGET_KL = 0.02

#: `inject` 打包布局（= run_ppo 运输槽的唯一约定）。
PACK_CTX = OPTION_LOW_CONTEXT_DIM
PACK_EXTRA = POLICY_EXTRA_DIM
PACK_EXEC = OPTION_LOW_ACTION_DIM
PACK_DIM = PACK_CTX + PACK_EXTRA + PACK_EXEC


def mixture_logp_torch(
    logits: torch.Tensor,
    exec_oh: torch.Tensor,
    alpha: float,
    eps: float = EXEC_PRIOR_EPS,
) -> torch.Tensor:
    """[B,24] logits + one-hot(a_exec) → log μ（与 TS/Py 契约同式）。

    `prior = ε/24 + (1−ε)·one-hot`；`π_head = softmax(logits + log prior)`；
    `μ = (1−α)·one-hot + α·π_head`。返回值是**概率**的 log，ratio 直接 exp 差。
    """
    if not (0.0 <= alpha <= 1.0):
        raise ValueError(f"alpha must be in [0,1]: {alpha}")
    prior = eps / OPTION_LOW_ACTION_DIM + (1.0 - eps) * exec_oh
    log_head = F.log_softmax(logits + torch.log(prior), dim=-1)
    mu = (1.0 - alpha) * exec_oh + alpha * log_head.exp()
    return torch.log(mu)


def forward_mixture(
    model: OptionLowNet,
    obs: torch.Tensor,
    scalars: torch.Tensor,
    packed: torch.Tensor,
    mask: torch.Tensor,
    *,
    alpha: float,
) -> tuple[torch.Tensor, torch.Tensor | None, torch.Tensor]:
    """`run_ppo` 的前向：packed inject → (log μ, None, value)。mask 只记录不参与 μ。"""
    del mask
    ctx = packed[:, :PACK_CTX]
    extra = packed[:, PACK_CTX : PACK_CTX + PACK_EXTRA]
    exec_oh = packed[:, PACK_CTX + PACK_EXTRA :]
    logits, value = model.forward_option_low(obs, scalars, extra, ctx)
    return mixture_logp_torch(logits, exec_oh, alpha), None, value


def pack_inject(option_ctx: np.ndarray, extra: np.ndarray, a_exec: np.ndarray) -> np.ndarray:
    """[N,16] + [N,57] + [N] → [N,97]（one-hot(a_exec) 在尾段）。"""
    n = option_ctx.shape[0]
    if extra.shape[0] != n or a_exec.shape[0] != n:
        raise ValueError("pack_inject: batch 维不一致")
    oh = np.zeros((n, OPTION_LOW_ACTION_DIM), dtype=np.float32)
    oh[np.arange(n), np.asarray(a_exec, dtype=np.int64)] = 1.0
    return np.concatenate(
        [option_ctx.astype(np.float32), extra.astype(np.float32), oh], axis=1
    )


def build_rl_net(weights_path: str) -> OptionLowNet:
    """按权重 arch 构建并严格装载（kind 门在 `load_option_low_weights`）。"""
    spec: NetSpec = read_arch_spec(weights_path)
    model = OptionLowNet(spec)
    load_option_low_weights(model, weights_path)
    return model


def _read_manifest(dirpath: str) -> dict:
    p = os.path.join(dirpath, "manifest.json")
    if not os.path.exists(p):
        return {}
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def load_episode_from_shard(
    dirpath: str,
    reward_fn: RewardFn,
    *,
    gamma: float = GAMMA,
    lam: float = LAM,
    it: int = 1,
) -> dict | None:
    """单 shard → episode（字段名固定；`inject` 是本模块的打包槽）。"""
    d = load_option_low_shard(dirpath)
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
    metrics = np.asarray(d["metrics"], dtype=np.float64)
    if metrics.shape != (n + 1, METRICS_DIM):
        raise ValueError(
            f"{dirpath}: metrics 形状 {metrics.shape} != ({n + 1},{METRICS_DIM})"
            "（每 tick 一行 + 终局行）"
        )
    outcome = str(manifest.get("outcome") or "timeout")
    reward = reward_fn(metrics, outcome, 0.0, it)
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
    gamma: float = GAMMA,
    lam: float = LAM,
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


def chunks_from_episodes(episodes: list[dict], mb: int, seed: int = 7) -> list[dict]:
    """按全局随机置换切成 mb 大小的 minibatch（末块可小）。"""
    if mb <= 0:
        raise ValueError(f"mb must be > 0: {mb}")
    keys = tuple(episodes[0].keys())
    data = {k: np.concatenate([e[k] for e in episodes]) for k in keys}
    n = int(data["obs"].shape[0])
    perm = np.random.default_rng(seed).permutation(n)
    chunks: list[dict] = []
    for start in range(0, n, mb):
        idx = perm[start : start + mb]
        chunks.append({k: data[k][idx] for k in keys})
    return chunks


def update_option_low(
    model: OptionLowNet,
    opt: torch.optim.Optimizer,
    chunks: list[dict],
    *,
    alpha: float,
    epochs: int,
    device: torch.device | str = "cpu",
    seed: int = 7,
    target_kl: float = TARGET_KL,
    ent_coef: float = ENT_COEF,
    vf_coef: float = VF_COEF,
    clip_eps: float = CLIP_EPS,
    max_grad_norm: float = MAX_GRAD_NORM,
) -> dict:
    """一次 PPO update（复用 `worker.ppo.loop.run_ppo`；前向 = 混合物 log μ）。"""
    spec = PPOSpec(
        model=model,
        opt=opt,
        chunks=chunks,
        epochs=epochs,
        device=device,
        head=HeadSpec(tag="ppo_option_low", a_key="a_low", lp_key="lp_low", mask_key="mask"),
        terms=LossTerms(
            forward=lambda m, obs, sc, inj, mask: forward_mixture(
                m, obs, sc, inj, mask, alpha=alpha
            ),
            ent_coef=ent_coef,
            vf_coef=vf_coef,
            clip_eps=clip_eps,
            max_grad_norm=max_grad_norm,
        ),
        target_kl=target_kl,
        seed=seed,
        rng=PPORng.from_seed(seed),
    )
    return run_ppo(spec)


__all__ = [
    "CLIP_EPS",
    "ENT_COEF",
    "build_rl_net",
    "chunks_from_episodes",
    "forward_mixture",
    "load_episode_from_shard",
    "load_episodes_option_low",
    "mixture_logp_torch",
    "pack_inject",
    "update_option_low",
]
