"""Paddle 后端的 intent semi-MDP PPO（2026-11-29）。

与 `worker/ppo/intent.py`（torch）**同一训练顺序**：意图步语料 → 变步长 GAE（已在
`np_core`，框架无关）→ 单分类头 + value 的前向 → warmup / kickstart / clip / early-stop
→ 可选 ckpt。差别只在算子：本模块经 `worker.ppo.backend.Backend` 的 Paddle 算子表
（与 `engine_paddle` 共用），不 import torch —— Paddle 镜像没有 torch。

统计行键集与 torch 侧 `_empty` 一致（policy/value/entropy/kl/gnorm/mean_ret/
early_stopped），parity harness 按同一口径对账。
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass
from typing import Protocol

import paddle

from common.log import log
from worker.models.intent_net_paddle import (
    build_ppo,
    build_rl_net,
    load_state_into,
    save_weights_json,
)
from worker.ppo.backend import advance_param_steps
from worker.ppo.engine_paddle import _paddle_backend, tensored_chunks
from worker.ppo.intent_shard import (
    discover_intent_shards,
    load_episode_from_shard,
    load_episodes_intent,
    load_intent_shard,
)
from worker.ppo.np_core import chunk_episodes
from worker.ppo.rng import PPORng

GAMMA_TICK = 0.995
LAM = 0.95
CLIP_EPS = 0.2
VF_COEF = 1.0
ENT_COEF = 0.08
LR = 1e-4
MAX_GRAD_NORM = 1.0
TARGET_KL = 0.02
HB_SEC = 60.0
TAG = "ppo_intent_paddle"


class _PaddleParam(Protocol):
    stop_gradient: bool


class _PaddleModel(Protocol):
    """intent 训练循环只需要的三件事（torch / Paddle / 测试替身都满足）。"""

    def train(self) -> object: ...

    def parameters(self) -> Iterable[_PaddleParam]: ...

    def named_parameters(self) -> Iterable[tuple[str, _PaddleParam]]: ...

    def __call__(self, *args: object, **kwargs: object) -> tuple: ...


@dataclass(frozen=True, kw_only=True)
class IntentUpdateSpec:
    """一次 intent PPO update 的全部输入（字段与 torch `HeadUpdateSpec` 对齐）。"""

    model: _PaddleModel
    opt: object
    chunks: list[dict]
    epochs: int
    device: str | None = None
    ckpt_path: str | None = None
    target_kl: float = TARGET_KL
    seed: int = 7
    value_warmup_epochs: int = 0
    ref_model: _PaddleModel | None = None
    kl_coef: float = 0.0
    on_epoch_done: Callable[[int, object], None] | None = None
    rng: PPORng | None = None
    steps_out: dict[str, int] | None = None
    #: 逐参数 Adam `step`（长度 = 参数数；引擎**原地** +1，只给拿到梯度的参数）。
    #: 调用方已自行 restore opt 时传初始值；不给就会在回写时把死分支参数拍平（§396）。
    param_steps: list[int] | None = None


def _forward(model, obs, sc, inj, mask, bk, ent=None):
    """`ent=(entities, entity_mask)` 或 None（P′-5；7 参上限内打包，不新增宽签名）。"""
    entities, entity_mask = ent if ent is not None else (None, None)
    out = model(
        obs,
        sc,
        inj,
        value=True,
        entities=entities,
        entity_mask=entity_mask,
    )
    i_log, _enemy, _anchor, val = out
    return bk.masked_logsoftmax(i_log, mask), val


def _step(model, opt, e: dict, bk, *, warmup: bool, ref_model, kl_coef: float) -> dict[str, float]:
    obs, sc, inj, mask = e["obs"], e["scalars"], e["inject"], e["mask"]
    a, lp_old, adv, ret = e["a_intent"], e["lp_intent"], e["adv"], e["ret"]
    ent = (e.get("entities"), e.get("entity_mask")) if "entities" in e else None
    lp_new, val = _forward(model, obs, sc, inj, mask, bk, ent=ent)
    lp_new_a = bk.cat_logprob(a, lp_new)

    value_loss = bk.mse_loss(val.squeeze(-1), ret)
    entropy = bk.cat_entropy(lp_new)
    if warmup:
        policy_loss = bk.zeros()
        loss = VF_COEF * value_loss
    else:
        ratio = bk.exp(lp_new_a - lp_old)
        surr1 = ratio * adv
        surr2 = bk.clip(ratio, 1.0 - CLIP_EPS, 1.0 + CLIP_EPS) * adv
        policy_loss = -bk.minimum(surr1, surr2).mean()
        loss = policy_loss + VF_COEF * value_loss - ENT_COEF * entropy
        if ref_model is not None and kl_coef > 0.0:
            with bk.no_grad():
                ref_lp, _ = _forward(ref_model, obs, sc, inj, mask, bk, ent=ent)
            loss = loss + kl_coef * bk.kl_rows(lp_new, ref_lp).mean()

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


def _empty() -> dict[str, float | bool]:
    return {
        "policy": 0.0,
        "value": 0.0,
        "entropy": 0.0,
        "kl": 0.0,
        "gnorm": 0.0,
        "mean_ret": 0.0,
        "early_stopped": False,
    }


def ppo_update_intent(spec: IntentUpdateSpec) -> dict[str, float | bool]:
    """跑 epochs 遍 Paddle intent PPO；返回与 torch 侧同形状的聚合字典。"""
    from worker.ppo.checkpoint_paddle import load_ckpt, save_ckpt

    model = spec.model
    chunks = spec.chunks
    if not chunks:
        return _empty()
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
            p.stop_gradient = bool(warmup and not name.startswith("value_head."))
        perm = rng.epoch.permutation(len(tensored))
        n_start = len(stats)
        for i in perm:
            stats.append(
                _step(
                    model,
                    spec.opt,
                    tensored[int(i)],
                    bk,
                    warmup=warmup,
                    ref_model=spec.ref_model,
                    kl_coef=spec.kl_coef,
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
        out = _empty()
    else:
        out = {k: sum(s[k] for s in stats) / len(stats) for k in stats[0]}
        out["early_stopped"] = early_stopped
    return out


def update(model, opt, chunks, epochs, device, **update_kwargs) -> dict[str, float | bool]:
    """backend 端口：5 位置 + intent 私有旋钮关键字。"""
    return ppo_update_intent(
        IntentUpdateSpec(
            model=model, opt=opt, chunks=chunks, epochs=epochs, device=device, **update_kwargs
        )
    )


__all__ = [
    "LR",
    "TAG",
    "IntentUpdateSpec",
    "build_ppo",
    "build_rl_net",
    "chunk_episodes",
    "discover_intent_shards",
    "load_episode_from_shard",
    "load_episodes_intent",
    "load_intent_shard",
    "load_state_into",
    "ppo_update_intent",
    "save_weights_json",
    "update",
]
