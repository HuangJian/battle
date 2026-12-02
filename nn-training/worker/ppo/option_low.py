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

框架无关的 shard 装载 / `inject` 打包 / 分块住在 `worker/ppo/option_low_shard.py`
（torch / Paddle 双生共用同一份；Paddle 镜像没有 torch，不能反向 import 本模块）。
本文件只保留 torch 专属的混合 logp 与前向。
"""

from __future__ import annotations

import importlib.util as _ilu

if _ilu.find_spec("common") is None:  # 直接跑脚本时补仓库根
    import sys as _sys
    from pathlib import Path as _Path

    _sys.path.insert(0, str(_Path(__file__).resolve().parent.parent.parent))

from collections.abc import Callable
from dataclasses import dataclass

import torch
import torch.nn.functional as F

from common.option_low import EXEC_PRIOR_EPS, OPTION_LOW_ACTION_DIM
from worker.models.option_low_net import OptionLowNet, load_option_low_weights
from worker.ppo.common import _ppo_load as _ppo_load  # RolloutBackend 契约（stream.py 用）
from worker.ppo.common import is_parallel_wrapped, unwrap_module
from worker.ppo.loop import HeadSpec, LossTerms, PPOSpec, run_ppo
from worker.ppo.np_core import chunk_episodes as chunk_episodes  # RolloutBackend 契约
from worker.ppo.option_low_shard import (
    PACK_CTX,
    PACK_EXTRA,
    chunks_from_episodes,
    load_episodes_option_low,
    pack_inject,
)
from worker.ppo.option_low_shard import (
    load_episode_from_shard as _shard_load_episode,
)
from worker.ppo.rng import PPORng

# ---- 超参（与 intent 同源；α 由调用方显式给，首版固定 0.5） ----
GAMMA = 0.995
LAM = 0.95
CLIP_EPS = 0.2
VF_COEF = 1.0
#: 0.0 = 关（2026-12-01 熵坍塌诊断）：头从 ε 先验起步（μ 熵≈0.07），0.08 的熵奖励会把
#: π_head 单调推向均匀（μ 熵上限≈2.19）——实测 lr=1e-5 下 8 轮 winRate 55.7%→1.4%，
#: low_eq_exec 0.57（43% tick 偏离执行器）。per-tick 线只有 0.01；option-low 的探索
#: 由 μ 的 ε 先验提供（~0.5% 偏离样本/轮）。全文 → docs/nn/experiments.md §191。
#: ⚠ Paddle 双生 `option_low_paddle.py` 必须同步（twin parity 由测试钉住）。
ENT_COEF = 0.0
MAX_GRAD_NORM = 1.0
TARGET_KL = 0.02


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
    model: torch.nn.Module,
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
    # cuda-dp（kaggle 双 T4）：两条路都试过，结论是**必须分支**——
    #   · 直接 `model.forward_option_low` ⇒ AttributeError（DP 不代理自定义方法，2026-12-01 it2）；
    #   · 先 `unwrap_module` 再调 ⇒ 前向绕过 DP 的 scatter/gather，只有 device_ids[0] 在算
    #     （卡 1 util 恒 0%，2026-12-02 现场）。
    # 所以包装形态走 `model(...)`（`OptionLowNet.forward` 就是 `forward_option_low` 的传真机），
    # 非包装形态才调自定义方法。
    net = unwrap_module(model)
    if not isinstance(net, OptionLowNet):
        raise TypeError(f"forward_mixture: 期望 OptionLowNet，收到 {type(net).__name__}")
    if is_parallel_wrapped(model):
        logits, value = model(obs, scalars, extra, ctx)
    else:
        logits, value = net.forward_option_low(obs, scalars, extra, ctx)
    return mixture_logp_torch(logits, exec_oh, alpha), None, value


def build_rl_net(weights_path: str) -> OptionLowNet:
    """按权重 arch 构建并严格装载（kind 门在 `load_option_low_weights`）。"""
    from worker.models.arch_meta import read_arch_spec

    spec = read_arch_spec(weights_path)
    model = OptionLowNet(spec)
    load_option_low_weights(model, weights_path)
    return model


@dataclass(frozen=True, kw_only=True)
class OptionLowTrainSpec:
    """一次 torch option-low PPO update 的全部输入（1 个对象；参数面 >7 的收口）。"""

    model: OptionLowNet
    opt: torch.optim.Optimizer
    chunks: list[dict]
    epochs: int
    alpha: float = 0.5
    device: torch.device | str = "cpu"
    seed: int = 7
    target_kl: float = TARGET_KL
    ent_coef: float = ENT_COEF
    vf_coef: float = VF_COEF
    clip_eps: float = CLIP_EPS
    max_grad_norm: float = MAX_GRAD_NORM
    value_warmup_epochs: int = 0
    ckpt_path: str | None = None
    on_epoch_done: Callable[[int, object], None] | None = None
    rng: PPORng | None = None


def update_option_low(spec: OptionLowTrainSpec) -> dict:
    """一次 PPO update（复用 `worker.ppo.loop.run_ppo`；前向 = 混合物 log μ）。"""
    ppo = PPOSpec(
        model=spec.model,
        opt=spec.opt,
        chunks=spec.chunks,
        epochs=spec.epochs,
        device=spec.device,
        head=HeadSpec(tag="ppo_option_low", a_key="a_low", lp_key="lp_low", mask_key="mask"),
        terms=LossTerms(
            forward=lambda m, obs, sc, inj, mask: forward_mixture(
                m, obs, sc, inj, mask, alpha=spec.alpha
            ),
            ent_coef=spec.ent_coef,
            vf_coef=spec.vf_coef,
            clip_eps=spec.clip_eps,
            max_grad_norm=spec.max_grad_norm,
        ),
        target_kl=spec.target_kl,
        seed=spec.seed,
        value_warmup_epochs=spec.value_warmup_epochs,
        ckpt_path=spec.ckpt_path,
        on_epoch_done=spec.on_epoch_done,
        rng=spec.rng if spec.rng is not None else PPORng.from_seed(spec.seed),
    )
    return run_ppo(ppo)


def load_episode_from_shard(dirpath: str, gamma: float = GAMMA, lam: float = LAM) -> dict | None:
    """`RolloutBackend.load_episode_from_shard(shard, gamma, lam)` 的流式调用面。

    奖励从加载期 holder 取课程 reward_fn（shard 只有 metrics.npy）；没有就响亮失败。
    """
    from biz.reward_context import current as reward_ctx

    reward_fn = reward_ctx().reward_fn
    if reward_fn is None:
        raise ValueError(
            "option-low.load_episode_from_shard: 没有 reward_fn（reward_context 未设）——"
            "shard 只落 metrics.npy，必须在课程上下文里装载"
        )
    return _shard_load_episode(dirpath, reward_fn, gamma=gamma, lam=lam)


def update(model, opt, chunks, epochs, device, **update_kwargs) -> dict:
    """backend 端口：5 位置 + option-low 私有旋钮关键字（远端 torch 核走这里）。"""
    update_kwargs.setdefault("alpha", 0.5)
    return update_option_low(
        OptionLowTrainSpec(
            model=model, opt=opt, chunks=chunks, epochs=epochs, device=device, **update_kwargs
        )
    )


def load_episodes(
    data_root: str,
    gamma: float = GAMMA,
    lam: float = LAM,
    **kwargs,
) -> list[dict]:
    """`RolloutBackend.load_episodes(data_root, gamma, lam)` 的流式调用面。

    奖励不在 shard 里（只有 metrics.npy）⇒ 从加载期 holder 取课程 reward_fn。
    `trainer/stream.py` 的本地流式腿在课程上下文里调用，holder 一定有值；没有就
    响亮失败（不静默用 0 奖励训一条废轨迹）。
    """
    from biz.reward_context import current as reward_ctx

    reward_fn = reward_ctx().reward_fn
    if reward_fn is None:
        raise ValueError(
            "option-low.load_episodes: 没有 reward_fn（reward_context 未设）——"
            "shard 只落 metrics.npy，必须在课程上下文里装载"
        )
    episodes, _meta = load_episodes_option_low(data_root, reward_fn, gamma=gamma, lam=lam, **kwargs)
    return episodes


__all__ = [
    "CLIP_EPS",
    "ENT_COEF",
    "OptionLowTrainSpec",
    "_ppo_load",
    "build_rl_net",
    "chunk_episodes",
    "chunks_from_episodes",
    "forward_mixture",
    "load_episode_from_shard",
    "load_episodes",
    "load_episodes_option_low",
    "mixture_logp_torch",
    "pack_inject",
    "update",
    "update_option_low",
]
