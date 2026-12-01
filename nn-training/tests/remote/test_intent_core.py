"""远端训练核的 intent 分支（P′-4a，2026-11-28）。

三件事：
  ① 建网/装载分派：intent → `ppo.intent`，per-tick → `ppo.engine`；
  ② semi-MDP 语料装载：`a_intent`/`inject`/`dt` 字段能进 chunks（变步长 GAE 不在这里验，
     那是 `tests/worker/test_ppo_intent.py` 的活）；
  ③ 边界：paddle 无 IntentNet twin ⇒ 响亮拒收；课程无 reward 块时 intent 不为它编译
     reward_fn（reward 由导出器按窗口落进 `reward.npy`）。
"""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import numpy as np
import pytest
from torch import nn

from biz.reward_library import METRICS_VERSION, FormulaError
from common.errors import ProtocolError
from common.log_bundle import LogBundle
from remote.hub_client import ShardScanSpec, iter_shard_dirs
from remote.job_shell import check_mode_and_d14
from remote.train_common import CoreRun, IntentApi, build_policy, course_prep, load_ppo_data
from remote.train_core import TrainSpec, run_training_core
from remote.worker import intent_api_for
from worker.config import load_course
from worker.ppo import engine as ppo_engine
from worker.ppo import intent as ppo_intent
from worker.ppo.intent import load_episodes_intent
from worker.ppo.rng import PPORng


def _write_intent_shard(root: Path, n: int = 8) -> Path:
    """最小 intent shard（字段表 = `ppo.intent._INTENT_SHARD_SPEC`）。"""
    shard = root / "rl_s2000_seed1"
    shard.mkdir(parents=True)
    np.save(shard / "obs.npy", np.zeros((n, 17, 26, 26), dtype=np.uint8))
    np.save(shard / "scalars.npy", np.zeros((n, 46), dtype=np.float32))
    np.save(shard / "inject.npy", np.zeros((n, 7), dtype=np.float32))
    np.save(shard / "a_intent.npy", np.zeros(n, dtype=np.int64))
    np.save(shard / "lp_intent.npy", np.zeros(n, dtype=np.float32))
    np.save(shard / "value.npy", np.zeros(n, dtype=np.float32))
    np.save(shard / "reward.npy", np.zeros(n, dtype=np.float32))
    np.save(shard / "done.npy", np.zeros(n, dtype=np.int64))
    np.save(shard / "mask.npy", np.ones((n, 6), dtype=np.int64))
    np.save(shard / "dt.npy", np.ones(n, dtype=np.int64))
    (shard / "manifest.json").write_text(
        json.dumps(
            {
                "stage": 2000,
                "seed": 1,
                "wver": "w" * 64,
                "nSamples": n,
                "score": 0.0,
                "outcome": "timeout",
                "ticks": n,
                "course_fp": "f" * 64,
                # 真实 intent shard 必带 collector（`export-intent-rollout.ts` 落盘）；
                # 发布端的「文件集齐」判据按 manifest 形态认清单（2026-11-30，intent+replay
                # 事故），夹具缺了这个键会退化成 per-tick 清单、判不完整。
                "collector": "INTENT-RL",
            }
        ),
        encoding="utf-8",
    )
    return shard


def testload_ppo_data_dispatches_intent_loader(tmp_path: Path) -> None:
    _write_intent_shard(tmp_path)
    manifest = {
        "mode": "intent",
        "gamma": 0.995,
        "lam": 0.95,
        "adv_norm": "auto",
        "mb": 4,
        "shuffle": True,
    }
    st = CoreRun(
        base_url="",
        token="",
        spec=SimpleNamespace(jid="j", manifest=manifest, t_prep=0.0, intent_api=ppo_intent),
    )
    st.prep_b = LogBundle(lambda _m: None)
    st.shards_root = str(tmp_path)
    st.rng = PPORng.from_seed(1)

    load_ppo_data(st, engine=None)  # intent 分支不读 engine

    assert st.total_steps == 8
    assert len(st.chunks) == 2
    for key in ("obs", "inject", "a_intent", "dt", "mask"):
        assert key in st.chunks[0]


def test_build_policy_dispatches_by_mode() -> None:
    """两条线都走**注入的**建网函数；本模块不 import ppo.intent（L4→L4 反向边）。"""
    intent_model = cast("nn.Module", object())
    ppo_model = cast("nn.Module", object())
    intent_api = cast("IntentApi", SimpleNamespace(build_rl_net=lambda _p: intent_model))

    def build_ppo(_p: str | None) -> nn.Module:
        return ppo_model

    assert build_policy({"mode": "intent"}, None, intent_api, build_ppo) is intent_model
    assert build_policy({"mode": "per-tick"}, None, None, build_ppo) is ppo_model


def _minimal_spec(backend: str, manifest: dict) -> TrainSpec:
    return TrainSpec(
        jid="j",
        job_dir=Path("."),
        work_dir=Path("."),
        manifest=manifest,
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
        backend=backend,
    )


def test_worker_injects_intent_api_for_torch_and_paddle() -> None:
    """注入面：两种后端各自拿到本框架的 intent API；per-tick 不注入。"""
    for backend in ("torch", "paddle"):
        api = intent_api_for({"mode": "intent"}, backend)
        assert api is not None
        for name in ("build_rl_net", "load_episodes_intent", "chunk_episodes", "update"):
            assert callable(getattr(api, name)), (backend, name)
    assert intent_api_for({"mode": "per-tick"}, "torch") is None
    assert intent_api_for({"mode": "per-tick"}, "paddle") is None


def test_paddle_core_selects_intent_model_api() -> None:
    """Paddle 训练核按 mode 选模型模块；intent 不再被拒（2026-11-29 twin 落地）。"""
    from types import SimpleNamespace
    from typing import Any, cast

    from remote.train_common import paddle_model_api

    def st(mode: str, api: object | None) -> Any:
        return cast(
            "Any",
            SimpleNamespace(spec=SimpleNamespace(manifest={"mode": mode}, intent_api=api)),
        )

    import worker.ppo.intent_paddle as intent_paddle

    assert paddle_model_api(st("intent", intent_paddle)).__name__.endswith("intent_paddle")
    assert paddle_model_api(st("per-tick", None)).__name__.endswith("student_paddle")


def test_course_prep_intent_skips_reward_formula(tmp_path: Path) -> None:
    """无 reward 块的 intent 课程可开训；同一门课按 per-tick 走进来仍响亮失败。"""
    course_path = tmp_path / "course.jsonc"
    course_path.write_text(
        '{"version": 5, "name": "no-reward", "mode": "intent", "level": "classic35"}',
        encoding="utf-8",
    )
    course = load_course(str(course_path))
    base = {
        "course": course_path.read_text(encoding="utf-8"),
        "formula_hash": course.reward_spec().identity(),
        "it": 1,
        "metrics_version": 1,
        "gamma": 0.995,
        "lam": 0.95,
    }
    prep = LogBundle(lambda _m: None)

    got, _epochs = course_prep({**base, "mode": "intent"}, tmp_path, 1.0, prep)
    assert got.name == "no-reward"

    with pytest.raises(FormulaError, match="既无 formula 也无 builtin"):
        course_prep({**base, "mode": "per-tick"}, tmp_path, 1.0, prep)


def _job_state(mode: str) -> Any:
    return SimpleNamespace(
        manifest={"mode": mode, "course_fp": "f" * 64, "corpus_fp": ""},
        shard_dirs=[],
    )


def test_job_shell_mode_redline_allows_intent_rejects_goal() -> None:
    check_mode_and_d14(_job_state("intent"))  # 不抛 = 允许
    with pytest.raises(ProtocolError, match="per-tick / intent"):
        check_mode_and_d14(_job_state("goal"))


def test_intent_loader_reads_our_shard(tmp_path: Path) -> None:
    """防「测试夹具与真实装载器字段表漂开」：用生产装载器读同一份 shard。"""
    _write_intent_shard(tmp_path)
    episodes = load_episodes_intent(str(tmp_path), gamma=0.995, lam=0.95)
    assert len(episodes) == 1
    assert episodes[0]["obs"].shape[0] == 8


def test_publish_keeps_intent_shards_without_metrics_filter(tmp_path: Path) -> None:
    """intent shard 没有 metrics.npy：传 None 才留得下，按 METRICS_VERSION 筛会清空 payload。"""
    _write_intent_shard(tmp_path / "it1")
    kept = iter_shard_dirs(ShardScanSpec(traj_dir=tmp_path, it=1))
    assert [p.name for p in kept] == ["rl_s2000_seed1"]
    assert (
        iter_shard_dirs(ShardScanSpec(traj_dir=tmp_path, it=1, metrics_version=METRICS_VERSION))
        == []
    )
