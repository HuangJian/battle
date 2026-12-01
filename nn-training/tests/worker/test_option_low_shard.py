"""P′-4c P2：option-low per-tick shard 的装载/清单契约（2026-12-01）。"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import common.shard as shard_mod
from common.option_low import OPTION_LOW_ACTION_DIM, OPTION_LOW_CONTEXT_DIM
from common.schema import BOARD, OBS_CHANNELS, POLICY_EXTRA_DIM, SCALAR_DIM
from worker.ppo.option_low_shard import (
    OPTION_LOW_SHARD_SPEC,
    discover_option_low_shards,
    load_option_low_shard,
)

N = 4


def _write_shard(root: Path, *, extra_width: int = POLICY_EXTRA_DIM) -> Path:
    d = root / "rl_s0_seed0"
    d.mkdir(parents=True)
    n = N
    arrays: dict[str, np.ndarray] = {
        "obs.npy": np.zeros((n, OBS_CHANNELS, BOARD, BOARD), dtype=np.uint8),
        "scalars.npy": np.zeros((n, SCALAR_DIM), dtype=np.float32),
        "extra.npy": np.zeros((n, extra_width), dtype=np.float32),
        "option_ctx.npy": np.zeros((n, OPTION_LOW_CONTEXT_DIM), dtype=np.float32),
        "a_exec.npy": np.arange(n, dtype=np.uint8) % OPTION_LOW_ACTION_DIM,
        "a_low.npy": (np.arange(n, dtype=np.uint8) + 1) % OPTION_LOW_ACTION_DIM,
        "mu_old.npy": np.full((n,), 0.5, dtype=np.float32),
        "lp_head_old.npy": np.full((n,), -0.7, dtype=np.float32),
        "value.npy": np.zeros((n,), dtype=np.float32),
        "metrics.npy": np.zeros((n + 1, 93), dtype=np.float32),
        "done.npy": np.zeros((n,), dtype=np.uint8),
        "dt.npy": np.ones((n,), dtype=np.uint16),
        "mask.npy": np.ones((n, OPTION_LOW_ACTION_DIM), dtype=np.uint8),
    }
    for name, arr in arrays.items():
        np.save(d / name, arr)
    (d / "manifest.json").write_text(
        json.dumps(
            {
                "collector": "OPTION-LOW-RL",
                "stage": 0,
                "seed": 0,
                "nSamples": n,
                "metrics_version": 18,
            }
        ),
        encoding="utf-8",
    )
    return d


def test_load_option_low_shard_fields(tmp_path: Path) -> None:
    d = _write_shard(tmp_path)
    data = load_option_low_shard(str(d))
    assert set(data) == set(OPTION_LOW_SHARD_SPEC)
    assert data["obs"].shape == (N, OBS_CHANNELS, BOARD, BOARD)
    assert data["extra"].shape == (N, POLICY_EXTRA_DIM)
    assert data["option_ctx"].shape == (N, OPTION_LOW_CONTEXT_DIM)
    assert data["mask"].shape == (N, OPTION_LOW_ACTION_DIM)
    assert data["metrics"].shape == (N + 1, 93)
    # 动作/done/dt 一律 int64（与 intent loader 同口径）。
    for key in ("a_exec", "a_low", "done", "dt", "mask"):
        assert data[key].dtype == np.int64
    assert int(data["a_low"][0]) == 1


def test_load_rejects_wrong_extra_width(tmp_path: Path) -> None:
    d = _write_shard(tmp_path, extra_width=POLICY_EXTRA_DIM - 9)
    with pytest.raises(ValueError, match=r"extra\.npy"):
        load_option_low_shard(str(d))


def test_discover_option_low_shards(tmp_path: Path) -> None:
    d = _write_shard(tmp_path)
    assert discover_option_low_shards(str(tmp_path)) == [str(d)]
    # 缺 a_low.npy ⇒ 不是 option-low shard。
    (d / "a_low.npy").unlink()
    assert discover_option_low_shards(str(tmp_path)) == []


def test_shard_files_for_option_low_collector() -> None:
    files = tuple(shard_mod.OPTION_LOW_SHARD_FILES)
    assert "a_low.npy" in files and "option_ctx.npy" in files
    assert "a_intent.npy" not in files and "a_move.npy" not in files
    assert shard_mod.shard_files_for({"collector": "OPTION-LOW-RL"}) == files
    assert shard_mod.shard_files_for({"a_low.npy": 1}) == files


def test_shard_files_for_option_low_replay() -> None:
    """replay 变体：去 obs/scalars/extra + replay 两成员；`option_ctx` 仍是标签。"""
    replay_files = shard_mod.option_low_replay_shard_files()
    for name in ("obs.npy", "scalars.npy", "extra.npy"):
        assert name not in replay_files
    for name in ("option_ctx.npy", "a_low.npy", "metrics.npy", "replay.json", "replay_meta.json"):
        assert name in replay_files
    assert (
        shard_mod.shard_files_for({"collector": "OPTION-LOW-RL", "corpus_fmt": "replay"})
        == replay_files
    )
    assert shard_mod.shard_files_for({"a_low.npy": 1, "corpus_fmt": "replay"}) == replay_files
    # full 臂逐字节不变（缺 corpus_fmt 键 = full）。
    assert (
        shard_mod.shard_files_for({"collector": "OPTION-LOW-RL", "corpus_fmt": "full"})
        == shard_mod.OPTION_LOW_SHARD_FILES
    )


def test_validate_result_accepts_option_low_replay_file_set() -> None:
    manifest = {
        "collector": "OPTION-LOW-RL",
        "corpus_fmt": "replay",
        "wver": "w1",
        "stage": 0,
        "seed": 0,
    }
    files = {name: b"x" for name in shard_mod.option_low_replay_shard_files()}
    assert shard_mod.validate_result(manifest, files, "w1", {(0, 0)}, set()) is None
    missing = dict(files)
    missing.pop("option_ctx.npy")
    err = shard_mod.validate_result(manifest, missing, "w1", {(0, 0)}, set())
    assert err is not None  # 缺清单成员 ⇒ 拒收（具体措辞不钉，避免文本形态断言）


def test_validate_result_accepts_option_low_file_set() -> None:
    manifest = {"collector": "OPTION-LOW-RL", "wver": "w1", "stage": 0, "seed": 0}
    files = {name: b"x" for name in shard_mod.OPTION_LOW_SHARD_FILES}
    assert shard_mod.validate_result(manifest, files, "w1", {(0, 0)}, set()) is None
    missing = dict(files)
    missing.pop("a_low.npy")
    err = shard_mod.validate_result(manifest, missing, "w1", {(0, 0)}, set())
    assert err is not None and "a_low.npy" in err


IT = 7
FH = "f" * 16


def _as_reward_only(d: Path) -> np.ndarray:
    """把一份 full shard 改造成 wire-diet 形态：删 metrics、写 reward.npy + 血缘 meta。"""
    from common.shard import REWARD_META_NAME, REWARD_NAME

    (d / "metrics.npy").unlink()
    # 均值 ≠ 0：直读分支必须返回这批值；若误走公式（零系数）均值会是 0。
    reward = np.linspace(-0.5, 1.0, N, dtype=np.float32)
    np.save(d / REWARD_NAME, reward)
    (d / REWARD_META_NAME).write_text(
        json.dumps(
            {
                "reward_version": 1,
                "it": IT,
                "metrics_version": 18,
                "formula_hash": FH,
            }
        ),
        encoding="utf-8",
    )
    return reward


def _zero_formula_fn():
    """系数全 0 的公式臂：reward.npy 分支不该调它（均值会从 0.25 变 0）。"""
    from biz.reward_library import RewardSpec, build_reward_fn

    return build_reward_fn(
        RewardSpec(formula="wKill*kills", params={"wKill": 0.0}, terminal={}, scheme="toy")
    )


def test_reward_only_shard_loads_without_metrics(tmp_path: Path) -> None:
    """wire-diet 的 reward.npy 形态：发现要认它，装载直读（不调公式），GAE 用同一份奖励。

    2026-12-01 G3 首轮现场：hub 打包把 metrics.npy 换成 reward.npy 后，发现器仍要求
    metrics ⇒ 70 个 shard 一个都扫不到（`no option-low shards`），整轮 PPO 白跑。
    """
    from biz.reward_context import Scoped
    from worker.ppo.option_low_shard import load_episodes_option_low

    d = _write_shard(tmp_path)
    want = _as_reward_only(d)
    assert discover_option_low_shards(str(tmp_path)) == [str(d)]

    with Scoped(
        reward_fn=_zero_formula_fn(),
        gamma=0.995,
        lam=0.95,
        it=IT,
        metrics_version=18,
        identity={"course": "hier-option-low", "formula_hash": FH},
    ):
        episodes, meta = load_episodes_option_low(
            str(tmp_path), _zero_formula_fn(), gamma=0.995, lam=0.95, it=IT
        )
    assert len(episodes) == 1
    assert meta["games"] == 1 and meta["samples"] == N
    assert meta["reward_mean"] == pytest.approx(float(want.mean()), rel=1e-6)

