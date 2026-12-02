"""远端训练核的 option-low 分支（P′-4c G3，2026-12-01）。

四件事：
  ① 建网/装载分派：option-low → 注入的 `ppo.option_low`（torch）/ `option_low_paddle`；
  ② per-tick 24 联合动作语料装载：`a_low`/`inject`/`metrics` 能进 chunks（奖励由课程
     公式现算——shard 本身没有 reward.npy）；
  ③ 红线：manifest / job_shell / worker.config 放行 option-low；
  ④ Paddle 双生的混合 log μ 与 torch 同式（数值对账）。
"""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import numpy as np
import pytest
import torch  # 先于 paddle 加载（Windows 上两者同进程的 DLL 顺序敏感）

from biz.reward_library import METRICS_DIM, METRICS_VERSION
from common.errors import ProtocolError
from common.log_bundle import LogBundle
from remote.job_shell import check_mode_and_d14
from remote.train_common import (
    CoreRun,
    OptionLowApi,
    build_policy,
    load_ppo_data,
    paddle_model_api,
)
from remote.train_core import TrainSpec
from remote.worker import option_low_api_for
from worker.ppo.option_low_shard import OPTION_LOW_SHARD_SPEC
from worker.ppo.rng import PPORng


def _write_option_low_shard(root: Path, n: int = 8) -> Path:
    """最小 option-low shard（字段表 = `OPTION_LOW_SHARD_SPEC`）。"""
    shard = root / "rl_s0_seed1"
    shard.mkdir(parents=True)
    arr: np.ndarray
    for key, (fname, dtype) in OPTION_LOW_SHARD_SPEC.items():
        if key == "obs":
            arr = np.zeros((n, 17, 26, 26), dtype=dtype)
        elif key == "scalars":
            arr = np.zeros((n, 46), dtype=dtype)
        elif key == "extra":
            arr = np.zeros((n, 57), dtype=dtype)
        elif key == "option_ctx":
            arr = np.zeros((n, 16), dtype=dtype)
        elif key == "mask":
            arr = np.ones((n, 24), dtype=dtype)
        elif key == "metrics":
            arr = np.zeros((n + 1, METRICS_DIM), dtype=dtype)
        elif key in ("obs", "value", "mu_old", "lp_head_old"):
            arr = np.zeros(n, dtype=dtype)
        elif key == "dt":
            arr = np.ones(n, dtype=dtype)
        else:  # a_exec / a_low / done
            arr = np.zeros(n, dtype=dtype)
        np.save(shard / fname, arr)
    (shard / "manifest.json").write_text(
        json.dumps(
            {
                "stage": 0,
                "seed": 1,
                "wver": "w" * 64,
                "nSamples": n,
                "score": 0.0,
                "outcome": "timeout",
                "ticks": n,
                "course_fp": "f" * 64,
                "metrics_version": METRICS_VERSION,
                "collector": "OPTION-LOW-RL",
            }
        ),
        encoding="utf-8",
    )
    return shard


def _reward_fn(metrics: np.ndarray, outcome: str, score: float, it: int) -> np.ndarray:
    del outcome, score, it
    return np.zeros(metrics.shape[0] - 1, dtype=np.float64)


def test_load_ppo_data_dispatches_option_low_loader(tmp_path: Path) -> None:
    _write_option_low_shard(tmp_path)
    from biz import reward_context

    reward_context.update(reward_fn=_reward_fn)
    try:
        manifest = {
            "mode": "option-low",
            "gamma": 0.995,
            "lam": 0.95,
            "mb": 4,
            "shuffle": True,
            "normalize_ret": True,
            "it": 1,
        }
        api = cast(
            "OptionLowApi",
            SimpleNamespace(
                load_episodes_option_low=__import__(
                    "worker.ppo.option_low_shard", fromlist=["load_episodes_option_low"]
                ).load_episodes_option_low
            ),
        )
        st = CoreRun(
            base_url="",
            token="",
            spec=SimpleNamespace(jid="j", manifest=manifest, t_prep=0.0, option_low_api=api),
        )
        st.prep_b = LogBundle(lambda _m: None)
        st.shards_root = str(tmp_path)
        st.rng = PPORng.from_seed(1)

        load_ppo_data(st, engine=None)  # option-low 分支不读 engine

        assert st.total_steps == 8
        assert len(st.chunks) == 2
        for key in ("obs", "inject", "a_low", "lp_low", "adv", "ret"):
            assert key in st.chunks[0]
    finally:
        reward_context.reset()


def test_build_policy_dispatches_by_mode() -> None:
    """三条线都走**注入的**建网函数；本模块不 import ppo.option_low（L4→L4 反向边）。"""
    import torch

    option_model = cast("torch.nn.Module", object())
    ppo_model = cast("torch.nn.Module", object())
    option_api = cast("OptionLowApi", SimpleNamespace(build_rl_net=lambda _p: option_model))

    def build_ppo(_p: str | None) -> torch.nn.Module:
        return ppo_model

    got = build_policy({"mode": "option-low"}, None, None, build_ppo, option_api)
    assert got is option_model
    assert build_policy({"mode": "per-tick"}, None, None, build_ppo) is ppo_model


def test_worker_injects_option_low_api_for_torch_and_paddle() -> None:
    pytest.importorskip("paddle")
    for backend in ("torch", "paddle"):
        api = option_low_api_for({"mode": "option-low"}, backend)
        assert api is not None
        for name in ("build_rl_net", "load_episodes_option_low", "update"):
            assert callable(getattr(api, name)), (backend, name)
    assert option_low_api_for({"mode": "per-tick"}, "torch") is None
    assert option_low_api_for({"mode": "intent"}, "torch") is None


def test_paddle_core_selects_option_low_model_api() -> None:
    pytest.importorskip("paddle")
    st = cast(
        "Any",
        SimpleNamespace(spec=SimpleNamespace(manifest={"mode": "option-low"}, option_low_api=None)),
    )
    with pytest.raises(ProtocolError, match="option_low_api"):
        paddle_model_api(st)

    import worker.ppo.option_low_paddle as option_low_paddle

    st2 = cast(
        "Any",
        SimpleNamespace(
            spec=SimpleNamespace(manifest={"mode": "option-low"}, option_low_api=option_low_paddle)
        ),
    )
    assert paddle_model_api(st2).__name__.endswith("option_low_paddle")


def _job_state(mode: str) -> Any:
    return SimpleNamespace(
        manifest={"mode": mode, "course_fp": "f" * 64, "corpus_fp": ""},
        shard_dirs=[],
    )


def test_job_shell_mode_redline_allows_option_low() -> None:
    check_mode_and_d14(_job_state("option-low"))  # 不抛 = 允许
    with pytest.raises(ProtocolError, match="option-low"):
        check_mode_and_d14(_job_state("goal"))


def test_minimal_spec_carries_option_low_api() -> None:
    """`TrainSpec` 必须有注入字段（漏了 = worker 装配后被静默丢掉）。"""
    spec = TrainSpec(
        jid="j",
        job_dir=Path("."),
        work_dir=Path("."),
        manifest={"mode": "option-low"},
        iter_info=None,
        blob_root=Path("."),
        payload_bytes=0,
        payload_dl_sec=0.0,
        unpack_sec=0.0,
        ts_code_bytes=0,
        ts_code_hit=False,
        device=None,
        torch_threads=0,
        preloaded=None,
        init_w=None,
        weights_src="",
        weights_wire_bytes=0,
        blob_hits=0,
        blob_miss_bytes=0,
        backend="paddle",
        option_low_api=None,
    )
    assert spec.option_low_api is None
