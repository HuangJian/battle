"""P′-4c P3：option-low PPO 的混合物前向 / shard 装载 / 一步更新（2026-12-01）。"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

try:
    import torch
except (ImportError, OSError) as exc:  # gate 沙箱里 torch DLL 可能不可加载
    pytest.skip(f"torch 不可用，跳过 option-low PPO 测试: {exc}", allow_module_level=True)

from biz.reward_library import METRICS_DIM, RewardSpec, build_reward_fn
from common.option_low import (
    EXEC_PRIOR_EPS,
    OPTION_LOW_ACTION_DIM,
    OPTION_LOW_CONTEXT_DIM,
)
from common.schema import BOARD, OBS_CHANNELS, POLICY_EXTRA_DIM, SCALAR_DIM
from worker.models.arch_meta import NetSpec
from worker.models.option_low_net import OptionLowNet
from worker.models.student import PPOStudent
from worker.ppo.option_low import (
    ENT_COEF,
    PACK_CTX,
    PACK_EXTRA,
    OptionLowTrainSpec,
    build_rl_net,
    chunks_from_episodes,
    load_episode_from_shard,
    load_episodes_option_low,
    mixture_logp_torch,
    pack_inject,
    update_option_low,
)
from worker.ppo.option_low_math import exec_prior, head_probs, mixture_probs

SPEC = NetSpec(h=8, d=1, policy_extra=True, action_v6=True)
N = 8


def test_ent_coef_is_zero_after_the_2026_12_01_collapse() -> None:
    """熵奖励必须关：0.08 会把 π_head 单调推向均匀 ⇒ 半随机低层动作（docs/nn/experiments.md §191）。

    Paddle 双生同值由 `test_option_low_paddle.py` 钉住（twin parity）。
    """
    assert ENT_COEF == 0.0


def _reward_fn():
    return build_reward_fn(
        RewardSpec(
            formula="wKill*kills - wTick*ticks",
            params={"wKill": 15.0, "wTick": 0.01},
            terminal={"timeout": -60.0},
            scheme="toy",
        )
    )


def _write_shard(root: Path, *, outcome: str = "timeout") -> Path:
    d = root / "rl_s0_seed0"
    d.mkdir(parents=True)
    rng = np.random.default_rng(5)
    metrics = np.zeros((N + 1, METRICS_DIM), dtype=np.float32)
    metrics[:, 0] = np.arange(N + 1)  # ticks
    metrics[2:, 1] = 1.0  # kills
    arrays = {
        "obs.npy": rng.integers(0, 256, (N, OBS_CHANNELS, BOARD, BOARD), dtype=np.uint8),
        "scalars.npy": rng.normal(size=(N, SCALAR_DIM)).astype(np.float32),
        "extra.npy": rng.normal(size=(N, POLICY_EXTRA_DIM)).astype(np.float32),
        "option_ctx.npy": np.zeros((N, OPTION_LOW_CONTEXT_DIM), dtype=np.float32),
        "a_exec.npy": np.arange(N, dtype=np.uint8) % OPTION_LOW_ACTION_DIM,
        "a_low.npy": (np.arange(N, dtype=np.uint8) + 1) % OPTION_LOW_ACTION_DIM,
        "mu_old.npy": np.full(N, 0.5, dtype=np.float32),
        "lp_head_old.npy": np.full(N, -0.7, dtype=np.float32),
        "value.npy": rng.normal(size=N).astype(np.float32),
        "metrics.npy": metrics,
        "done.npy": np.concatenate([np.zeros(N - 1, np.uint8), np.ones(1, np.uint8)]),
        "dt.npy": np.ones(N, dtype=np.uint16),
        "mask.npy": np.ones((N, OPTION_LOW_ACTION_DIM), dtype=np.uint8),
    }
    for name, arr in arrays.items():
        np.save(d / name, arr)
    (d / "manifest.json").write_text(
        json.dumps(
            {
                "collector": "OPTION-LOW-RL",
                "stage": 0,
                "seed": 0,
                "outcome": outcome,
                "metrics_version": 18,
                "metricsDim": METRICS_DIM,
            }
        ),
        encoding="utf-8",
    )
    return d


def test_mixture_logp_matches_numpy_contract() -> None:
    """torch 前向的 log μ 与 common.option_low（TS/Py 契约）逐值一致。"""
    torch.manual_seed(3)
    logits = torch.randn(5, OPTION_LOW_ACTION_DIM)
    a_exec = torch.tensor([0, 3, 11, 17, 23], dtype=torch.long)
    oh = torch.nn.functional.one_hot(a_exec, OPTION_LOW_ACTION_DIM).float()
    lp = mixture_logp_torch(logits, oh, alpha=0.5)
    assert tuple(lp.shape) == (5, OPTION_LOW_ACTION_DIM)
    assert torch.allclose(lp.exp().sum(-1), torch.ones(5), atol=1e-5)

    lg = logits.numpy()
    for i in range(5):
        exec_i = int(a_exec[i])
        prior = exec_prior(exec_i)
        head = head_probs(lg[i], prior)
        mu = mixture_probs(exec_i, head, 0.5)
        assert np.abs(np.exp(lp[i].numpy()) - mu).max() < 1e-6
        # α=0 ⇒ 严格 one-hot(a_exec)
        mu0 = mixture_probs(exec_i, head, 0.0)
        assert mu0[exec_i] == pytest.approx(1.0)
        assert np.count_nonzero(mu0) == 1


def test_pack_inject_layout() -> None:
    ctx = np.zeros((3, OPTION_LOW_CONTEXT_DIM), np.float32)
    extra = np.zeros((3, POLICY_EXTRA_DIM), np.float32)
    a_exec = np.array([1, 4, 23], np.int64)
    packed = pack_inject(ctx, extra, a_exec)
    assert packed.shape == (3, PACK_CTX + PACK_EXTRA + OPTION_LOW_ACTION_DIM)
    tail = packed[:, PACK_CTX + PACK_EXTRA :]
    assert np.array_equal(tail.argmax(1), a_exec)
    assert np.all(tail.sum(1) == 1)


def test_load_episode_from_shard(tmp_path: Path) -> None:
    d = _write_shard(tmp_path)
    from biz import reward_context

    # 流式 backend 的调用面 `(shard, gamma, lam)`：奖励从加载期 holder 取。
    with reward_context.Scoped(reward_fn=_reward_fn()):
        ep = load_episode_from_shard(str(d), 0.995, 0.95)
    assert ep is not None
    assert ep["inject"].shape == (N, PACK_CTX + PACK_EXTRA + OPTION_LOW_ACTION_DIM)
    assert ep["inject"].dtype == np.float32
    assert np.allclose(ep["lp_low"], np.log(0.5))
    assert ep["a_low"].dtype == np.int64
    assert ep["adv"].shape == (N,) and ep["ret"].shape == (N,)
    assert np.isfinite(ep["adv"]).all() and np.isfinite(ep["ret"]).all()
    # GAE 契约：ret = adv + value；奖励来自 metrics 公式（本 shard 无 reward.npy）。
    assert np.allclose(ep["ret"], ep["adv"] + ep["value"], atol=1e-6)
    metrics = np.load(Path(d) / "metrics.npy")
    reward = _reward_fn()(metrics, "timeout", 0.0, 1)
    assert reward.sum() == pytest.approx(15.0 - 0.01 * N - 60.0, rel=1e-5)


def test_chunks_are_all_exactly_mb(tmp_path: Path) -> None:
    """每块恰为 `mb`（丢尾对齐）—— TPU/XLA 的图签名恒为 `B{mb}`，只编一次。

    旧行为「末块可小」让每轮多一张新图（B=709 → 12.5s/步 vs B=1024 → 0.179s/步，
    `docs/nn/tpu-perf.md §10`）。n=8、mb=3 ⇒ 丢尾 2 步、2 块各 3 行。
    """
    _write_shard(tmp_path)
    episodes, meta = load_episodes_option_low(str(tmp_path / "rl_s0_seed0"), _reward_fn())
    assert meta["samples"] == N == 8
    chunks = chunks_from_episodes(episodes, mb=3, seed=1)
    assert len(chunks) == 2
    assert {int(c["obs"].shape[0]) for c in chunks} == {3}, "不许出现 ragged 末块"
    rows = np.concatenate([c["a_low"] for c in chunks])
    assert len(rows) == 6, "丢的是尾部 8 % 3 = 2 步"
    # 池子不足一块时不裁剪（丢空 = 静默不训练，比多编一张小图糟）。
    tiny = chunks_from_episodes(episodes, mb=99, seed=1)
    assert len(tiny) == 1 and int(tiny[0]["obs"].shape[0]) == N


def test_load_episodes_and_chunks(tmp_path: Path) -> None:
    _write_shard(tmp_path)
    episodes, meta = load_episodes_option_low(str(tmp_path), _reward_fn())
    assert meta["games"] == 1 and meta["samples"] == N
    chunks = chunks_from_episodes(episodes, mb=4, seed=1)
    assert len(chunks) == 2
    assert chunks[0]["obs"].shape[0] == 4
    assert set(chunks[0]) >= {"obs", "scalars", "inject", "a_low", "lp_low", "mask", "adv", "ret"}


def test_update_option_low_one_epoch(tmp_path: Path) -> None:
    weights = str(tmp_path / "option-low.json")
    model0 = OptionLowNet(SPEC)
    from worker.data.weights_io import save_weights_json

    save_weights_json(model0, weights)

    d = _write_shard(tmp_path)
    episodes, _ = load_episodes_option_low(str(d), _reward_fn())
    chunks = chunks_from_episodes(episodes, mb=4, seed=1)
    model = build_rl_net(weights)
    assert int(torch.count_nonzero(model.low_head.weight)) == 0
    opt = torch.optim.Adam(model.parameters(), lr=1e-3)
    stats = update_option_low(
        OptionLowTrainSpec(
            model=model,
            opt=opt,
            chunks=chunks,
            alpha=0.5,
            epochs=1,
            device="cpu",
            seed=7,
            target_kl=10.0,
        )
    )
    for k in ("policy", "value", "entropy", "kl", "gnorm", "mean_ret"):
        assert np.isfinite(stats[k]), k
    # 零 head 起点也必须拿到非零梯度（α>0 ⇒ μ 对 logits 的导数非零）。
    assert int(torch.count_nonzero(model.low_head.weight)) > 0


def test_build_rl_net_rejects_per_tick_weights(tmp_path: Path) -> None:
    from worker.data.weights_io import save_weights_json

    p = str(tmp_path / "student.json")
    save_weights_json(PPOStudent(SPEC), p)
    with pytest.raises(ValueError, match="option-low"):
        build_rl_net(p)


def test_course_hier_option_low_is_registered() -> None:
    from biz.course_resolve import CURRICULA_DIR, load_course

    c = load_course(CURRICULA_DIR / "hier-option-low.jsonc")
    assert str(c.mode) == "option-low"
    assert c.intent_target == "defense"
    assert c.reward_spec().identity()  # reward 可编译
    assert EXEC_PRIOR_EPS > 0  # 契约常量被真实消费（防空 import）


class _CountingDP(torch.nn.DataParallel):
    """CPU 上的 DP（`device_ids=[]`）：只用来断言前向**确实经过 `DP.forward`**。

    真并行要 ≥2 张 CUDA 卡才验得了；这里钉的是「有没有走 DP」——那正是 2026-12-02
    kaggle 双 T4 事故里丢掉的东西（只剥壳 ⇒ 卡 1 util 恒 0%）。
    """

    def __init__(self, module: torch.nn.Module) -> None:
        super().__init__(module, device_ids=[])
        self.fwd_calls = 0

    def forward(self, *inputs: Any, **kwargs: Any) -> Any:
        self.fwd_calls += 1
        return super().forward(*inputs, **kwargs)


def test_forward_mixture_routes_through_data_parallel() -> None:
    """cuda-dp：包装形态必须走 `DP.forward`，不能剥壳直调自定义方法。

    两条现场都踩过：
      · 2026-12-01 it2：不剥壳 ⇒ `AttributeError: ... forward_option_low`；
      · 2026-12-02 kaggle 双 T4：只剥壳 ⇒ 前向绕过 DP 的 scatter/gather，卡 1 util 恒 0%。
    """
    from worker.ppo.option_low import forward_mixture

    net = OptionLowNet(SPEC).eval()
    dp = _CountingDP(net)
    n = 2
    obs = torch.zeros(n, OBS_CHANNELS, BOARD, BOARD)
    sc = torch.zeros(n, SCALAR_DIM)
    extra = torch.zeros(n, POLICY_EXTRA_DIM)
    ctx = torch.zeros(n, OPTION_LOW_CONTEXT_DIM)
    a_exec = torch.tensor([2, 5], dtype=torch.int64)
    oh = torch.zeros(n, OPTION_LOW_ACTION_DIM)
    oh[torch.arange(n), a_exec] = 1.0
    packed = torch.cat([ctx, extra, oh], dim=1)
    mask = torch.ones(n, OPTION_LOW_ACTION_DIM)
    with torch.no_grad():
        got_lp, _, got_v = forward_mixture(dp, obs, sc, packed, mask, alpha=0.5)
        want_lp, _, want_v = forward_mixture(net, obs, sc, packed, mask, alpha=0.5)
    assert dp.fwd_calls == 1, "包装形态必须经 DP.forward（剥壳直调 = 只用 device_ids[0]）"
    assert got_lp.shape == (n, OPTION_LOW_ACTION_DIM)
    assert torch.allclose(got_lp, want_lp)
    assert torch.allclose(got_v, want_v)

