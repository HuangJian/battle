"""option_low_paddle.py — P′-4c 低层 PPO 的 Paddle 双生（2026-12-01）。

与 `worker/ppo/option_low.py`（torch）**同一训练顺序**：per-tick shard → 混合物
log μ 前向 → PPO clip → 反向/裁剪/step → 一次 host 同步。差别只在算子：

  · 前向 `OptionLowNetPaddle.forward_option_low`（模型双生已存在）；
  · 混合分布 `μ = (1−α)·one-hot(a_exec) + α·π_head`，`π_head = softmax(logits + log prior)`，
    log μ 用与 `masked_logsoftmax` 同一份手写稳定公式（Paddle 的 `log_softmax` 对
    极低概率截断，会让 ratio 假爆）；
  · 训练步的通用钩子（zero_grad / backward / clip / sync）复用 `engine_paddle`
    的 `Backend` 算子表。

数据装载 / `inject` 打包 / 分块全部来自 `worker/ppo/option_low_shard.py`（框架无关，
Paddle 镜像没有 torch 也不能反向 import torch 模块）。

统计行键集与 torch 侧 `run_ppo` 一致（policy/value/entropy/kl/gnorm/mean_ret/
early_stopped），parity 按同一口径对账。
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass
from typing import Protocol

import paddle

from common.log import log
from common.option_low import EXEC_PRIOR_EPS, OPTION_LOW_ACTION_DIM
from worker.models.option_low_net_paddle import (
    OptionLowNetPaddle,
    build_option_low_model,
    load_state_into,
    save_weights_json,
)
from worker.ppo.backend import advance_param_steps
from worker.ppo.engine_paddle import (
    _paddle_backend,
    cat_logprob,
    empty_stats,
    tensored_chunks,
)
from worker.ppo.option_low_shard import (
    PACK_CTX,
    PACK_EXTRA,
    chunks_from_episodes,
    discover_option_low_shards,
    load_episode_from_shard,
    load_episodes_option_low,
    pack_inject,
)
from worker.ppo.rng import PPORng

GAMMA = 0.995
LAM = 0.95
CLIP_EPS = 0.2
VF_COEF = 1.0
#: 0.0 = 关（2026-12-01 熵坍塌诊断；与 torch `option_low.py` 同步，测试钉 twin）。
#: 0.08 会把 π_head 推向均匀（μ 熵上限≈2.19）⇒ 半随机低层动作；全文 →
#: docs/nn/experiments.md §191。
ENT_COEF = 0.0
LR = 1e-4
MAX_GRAD_NORM = 1.0
TARGET_KL = 0.02
HB_SEC = 60.0
TAG = "ppo_option_low_paddle"
#: 首版 α 固定 0.5（plan §5：先固定，第二段才试学习/门控）。
#: 远端 manifest 不携带 α；要改 α 走本常量或 update spec 的显式字段。
DEFAULT_ALPHA = 0.5


class _PaddleParam(Protocol):
    stop_gradient: bool


class _PaddleModel(Protocol):
    """option-low 训练循环只需要的三件事（torch / Paddle / 测试替身都满足）。"""

    def train(self) -> object: ...

    def parameters(self) -> Iterable[_PaddleParam]: ...

    def named_parameters(self) -> Iterable[tuple[str, _PaddleParam]]: ...

    def __call__(self, *args: object, **kwargs: object) -> tuple: ...


@dataclass(frozen=True, kw_only=True)
class OptionLowUpdateSpec:
    """一次 option-low PPO update 的全部输入（字段与 torch `run_ppo` 对齐）。"""

    model: _PaddleModel
    opt: object
    chunks: list[dict]
    epochs: int
    device: str | None = None
    ckpt_path: str | None = None
    target_kl: float = TARGET_KL
    seed: int = 7
    value_warmup_epochs: int = 0
    on_epoch_done: Callable[[int, object], None] | None = None
    rng: PPORng | None = None
    steps_out: dict[str, int] | None = None
    #: 混合行为分布的 α（首版固定 0.5；显式传入 = 第二段实验的入口）。
    alpha: float = DEFAULT_ALPHA
    #: 逐参数 Adam `step`（长度 = 参数数；引擎**原地** +1，只给拿到梯度的参数）。
    param_steps: list[int] | None = None


def _log_softmax_stable(z: paddle.Tensor) -> paddle.Tensor:
    """稳定 log-softmax（无 mask；与 `engine_paddle.masked_logsoftmax` 同一公式）。

    Paddle 的 `log_softmax` 会把低于 ~-64 的对数概率截断；混合分布里 prior 的
    ε/24 项（log≈-3.18）不会触底，但为了 ratio/KL 与 torch 侧逐位同口径，仍手写。
    """
    z = z - z.max(axis=-1, keepdim=True)
    return z - paddle.log(paddle.exp(z).sum(axis=-1, keepdim=True))


def mixture_logp_paddle(
    logits: paddle.Tensor,
    exec_oh: paddle.Tensor,
    alpha: float,
    eps: float = EXEC_PRIOR_EPS,
) -> paddle.Tensor:
    """[B,24] logits + one-hot(a_exec) → log μ（与 `src/nn/option-low.ts` 同式）。"""
    if not (0.0 <= alpha <= 1.0):
        raise ValueError(f"alpha must be in [0,1]: {alpha}")
    prior = eps / OPTION_LOW_ACTION_DIM + (1.0 - eps) * exec_oh
    log_head = _log_softmax_stable(logits + paddle.log(prior))
    mu = (1.0 - alpha) * exec_oh + alpha * paddle.exp(log_head)
    return paddle.log(mu)


def forward_mixture(
    model: OptionLowNetPaddle,
    obs: paddle.Tensor,
    scalars: paddle.Tensor,
    packed: paddle.Tensor,
    *,
    alpha: float,
) -> tuple[paddle.Tensor, paddle.Tensor]:
    """packed inject → (log μ, value)。mask 只记录不参与 μ（与 torch 侧同口径）。"""
    ctx = packed[:, :PACK_CTX]
    extra = packed[:, PACK_CTX : PACK_CTX + PACK_EXTRA]
    exec_oh = packed[:, PACK_CTX + PACK_EXTRA :]
    logits, value = model.forward_option_low(obs, scalars, extra, ctx)
    return mixture_logp_paddle(logits, exec_oh, alpha), value


def _step(
    model,
    opt,
    e: dict,
    bk,
    *,
    alpha: float,
    warmup: bool,
) -> dict[str, float]:
    obs, sc, inj = e["obs"], e["scalars"], e["inject"]
    a, lp_old, adv, ret = e["a_low"], e["lp_low"], e["adv"], e["ret"]
    lp_new, val = forward_mixture(model, obs, sc, inj, alpha=alpha)
    lp_new_a = cat_logprob(a, lp_new)

    value_loss = bk.mse_loss(val.squeeze(-1), ret)
    entropy = -(paddle.exp(lp_new) * lp_new).sum(axis=-1).mean()
    if warmup:
        policy_loss = bk.zeros()
        loss = VF_COEF * value_loss
    else:
        ratio = bk.exp(lp_new_a - lp_old)
        surr1 = ratio * adv
        surr2 = bk.clip(ratio, 1.0 - CLIP_EPS, 1.0 + CLIP_EPS) * adv
        policy_loss = -bk.minimum(surr1, surr2).mean()
        loss = policy_loss + VF_COEF * value_loss - ENT_COEF * entropy

    bk.zero_grad(opt)
    bk.backward(loss)
    gn = bk.clip_grad_norm(model.parameters(), MAX_GRAD_NORM)
    bk.optimizer_step(opt)
    kl_t = bk.zeros() if warmup else bk.approx_kl(lp_old, lp_new_a).mean()
    m = bk.sync(
        {
            "policy": policy_loss,
            "value": value_loss,
            "entropy": entropy,
            "kl": kl_t,
            "mean_ret": ret.mean(),
            "gnorm": gn,
        }
    )
    return {k: float(m[k]) for k in ("policy", "value", "entropy", "kl", "mean_ret", "gnorm")}


def ppo_update_option_low(spec: OptionLowUpdateSpec) -> dict[str, float | bool]:
    """跑 epochs 遍 Paddle option-low PPO；返回与 torch 侧同形状的聚合字典。"""
    from worker.ppo.checkpoint_paddle import load_ckpt, save_ckpt

    model = spec.model
    chunks = spec.chunks
    if not chunks:
        return empty_stats()
    model.train()
    bk = _paddle_backend()
    device = spec.device
    if device is not None:
        paddle.set_device(str(device))
    rng = spec.rng if spec.rng is not None else PPORng.from_seed(spec.seed)
    tensored = tensored_chunks(chunks)
    stats: list[dict[str, float]] = []
    param_steps: list[int] = spec.param_steps if spec.param_steps is not None else []
    start_epoch, steps_done = load_ckpt(
        model, spec.opt, spec.ckpt_path, rng, param_steps_out=param_steps
    )
    early_stopped = False
    for ep in range(start_epoch, spec.epochs):
        warmup = ep < spec.value_warmup_epochs
        for name, p in model.named_parameters():
            # Paddle 的 stop_gradient 是 torch requires_grad 的镜像（语义相反）。
            p.stop_gradient = bool(warmup and not name.startswith("low_value_head."))
        perm = rng.epoch.permutation(len(tensored))
        n_start = len(stats)
        for i in perm:
            stats.append(
                _step(
                    model,
                    spec.opt,
                    tensored[int(i)],
                    bk,
                    alpha=spec.alpha,
                    warmup=warmup,
                )
            )
            steps_done += 1
            if param_steps:
                advance_param_steps(model, param_steps)
        if spec.ckpt_path:
            save_ckpt(
                model,
                spec.opt,
                spec.ckpt_path,
                epochs_done=ep + 1,
                steps_done=steps_done,
                rng=rng,
                node_steps=param_steps or None,
            )
        if spec.on_epoch_done is not None:
            spec.on_epoch_done(ep + 1, model)
        ep_stats = stats[n_start:]
        ep_kl = sum(s["kl"] for s in ep_stats) / max(1, len(ep_stats))
        log(
            f"[{TAG}] epoch {ep + 1}/{spec.epochs}{'[warmup]' if warmup else ''} done "
            f"kl={ep_kl:.4f} "
            f"entropy={sum(s['entropy'] for s in ep_stats) / max(1, len(ep_stats)):.4f}"
        )
        if not warmup and ep_kl > spec.target_kl:
            log(f"[{TAG}] target_kl={spec.target_kl} exceeded (epoch {ep + 1} kl={ep_kl:.4f})")
            early_stopped = True
            break
    if spec.steps_out is not None:
        spec.steps_out["steps_done"] = int(steps_done)
    if not stats:
        out = empty_stats()
    else:
        out = {k: sum(s[k] for s in stats) / len(stats) for k in stats[0]}
        out["early_stopped"] = early_stopped
    return out


def update(model, opt, chunks, epochs, device, **update_kwargs) -> dict[str, float | bool]:
    """backend 端口：5 位置 + option-low 私有旋钮关键字。"""
    spec = OptionLowUpdateSpec(
        model=model, opt=opt, chunks=chunks, epochs=epochs, device=device, **update_kwargs
    )
    return ppo_update_option_low(spec)


def build_ppo(weights_path: str | None) -> OptionLowNetPaddle:
    """按权重 arch 构建（装载由训练核的 opt 段统一做；arch 门在 `read_arch_spec`）。"""
    if weights_path is None:
        raise ValueError("option-low 训练需要起点权重（arch.kind=option-low）——拒收 None")
    return build_option_low_model(str(weights_path))


def build_rl_net(weights_path: str | None) -> OptionLowNetPaddle:
    return build_ppo(weights_path)


__all__ = [
    "DEFAULT_ALPHA",
    "LR",
    "OptionLowUpdateSpec",
    "build_ppo",
    "build_rl_net",
    "chunks_from_episodes",
    "discover_option_low_shards",
    "forward_mixture",
    "load_episode_from_shard",
    "load_episodes_option_low",
    "load_state_into",
    "mixture_logp_paddle",
    "pack_inject",
    "ppo_update_option_low",
    "save_weights_json",
    "update",
]
