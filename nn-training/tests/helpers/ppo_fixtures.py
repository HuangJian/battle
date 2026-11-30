"""Shared deterministic PPO fixtures for tests."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np

from biz.reward_library import METRICS_DIM
from common.schema import OBS_CHANNELS, SCALAR_DIM


def write_shard(
    dirpath: Path, stage: int, seed: int, wver: str = "w" * 64, course_fp: str | None = "f" * 64
) -> dict:
    """写一个最小完整 shard（obs.npy + metrics.npy + manifest.json）。"""
    dirpath.mkdir(parents=True, exist_ok=True)
    np.save(dirpath / "obs.npy", np.zeros((4, 14, 26, 26), dtype=np.uint8))
    np.save(dirpath / "metrics.npy", np.zeros((5, METRICS_DIM), dtype=np.float64))
    np.save(dirpath / "value.npy", np.zeros(4, dtype=np.float32))
    mm = {
        "stage": stage,
        "seed": seed,
        "wver": wver,
        "nSamples": 4,
        "score": 10.0,
        "outcome": "win",
        "ticks": 100,
    }
    if course_fp is not None:
        mm["course_fp"] = course_fp
    (dirpath / "manifest.json").write_text(
        json.dumps(mm, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return mm


def kick_chunks() -> list[dict]:
    """B=8 synthetic minibatches for kickstart numerical regressions."""
    rng = np.random.RandomState(3)
    n = 8
    return [
        {
            "obs": rng.randint(0, 255, (n, OBS_CHANNELS, 26, 26)).astype(np.uint8),
            "scalars": (rng.randn(n, SCALAR_DIM)).astype(np.float32),
            "a_move": rng.randint(0, 5, n).astype(np.int64),
            "a_fire": rng.randint(0, 2, n).astype(np.int64),
            "lp_move": (rng.randn(n) * 0.2).astype(np.float32),
            "lp_fire": (rng.randn(n) * 0.2).astype(np.float32),
            "adv": (rng.randn(n)).astype(np.float32),
            "ret": (rng.randn(n) * 2 + 1).astype(np.float32),
            "mask": np.ones((n, 7), dtype=np.int64),
        }
    ]


def kick_models():
    import torch

    from worker.models.arch_meta import NetSpec
    from worker.models.student import PPOStudent

    torch.manual_seed(0)
    m = PPOStudent(NetSpec())
    torch.manual_seed(0)
    m2 = PPOStudent(NetSpec())
    torch.manual_seed(1)
    ref = PPOStudent(NetSpec())
    ref.eval()
    for p in ref.parameters():
        p.requires_grad = False
    return torch, m, m2, ref
