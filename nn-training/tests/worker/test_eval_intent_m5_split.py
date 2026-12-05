from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pytest
import torch

from worker.scripts import eval_intent_m5 as m5


# P0-8 第一百五十九刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)





class _PreviousIntentHead:
    def features(self, _obs: torch.Tensor, _scalars: torch.Tensor) -> torch.Tensor:
        return torch.zeros((_obs.shape[0], 128))

    def intent_head(self, x: torch.Tensor) -> torch.Tensor:
        return x[:, 128:136] * 10


def _write_shard(root: Path, intent: list[int], bucket: list[int]) -> Path:
    shard = root / f"shard-{intent[0]}-{intent[-1]}"
    shard.mkdir(parents=True)
    count = len(intent)
    np.save(shard / "obs.npy", np.zeros((count, 128), dtype=np.float32))
    np.save(shard / "scalars.npy", np.zeros((count, 1), dtype=np.float32))
    np.save(shard / "intent.npy", np.asarray(intent, dtype=np.int64))
    np.save(shard / "bucket.npy", np.asarray(bucket, dtype=np.int64))
    return shard


def _expected_report() -> dict:
    return {
        "weights": "fake.json",
        "shards": 1,
        "valShards": 1,
        "valFrames": 5,
        "seed": 7,
        "safetyGate": 0.05,
        "item1": {"teacherAcc": 0.4, "selfFeedAcc": 0.4, "gap": 0.0},
        "item2": {
            "perturbedPrevAcc": {
                "-3": 0.4,
                "-2": 0.2,
                "-1": 0.2,
                "0": 0.4,
                "1": 1.0,
                "2": 0.4,
                "3": 0.2,
            },
            "maxDropAt3": 0.2,
        },
        "item3": {
            "baseBucketFrames": 5,
            "confusion8x8": [
                [1, 0, 1, 0, 0, 0, 0, 0],
                [1, 1, 0, 0, 0, 0, 0, 0],
                [0, 1, 0, 0, 0, 0, 0, 0],
                [0] * 8,
                [0] * 8,
                [0] * 8,
                [0] * 8,
                [0] * 8,
            ],
            "safetyMisclassRate": 0.4,
            "safetyPass": False,
        },
        "item4": {
            "routeMismatchFrames": 2,
            "routePredDiffFrames": 3,
            "routeMismatchRate": 0.4,
        },
        "confusionTeacher8x8": [
            [1, 0, 1, 0, 0, 0, 0, 0],
            [1, 1, 0, 0, 0, 0, 0, 0],
            [0, 1, 0, 0, 0, 0, 0, 0],
            [0] * 8,
            [0] * 8,
            [0] * 8,
            [0] * 8,
            [0] * 8,
        ],
        "confusionSelf8x8": [
            [2, 0, 0, 0, 0, 0, 0, 0],
            [2, 0, 0, 0, 0, 0, 0, 0],
            [1, 0, 0, 0, 0, 0, 0, 0],
            [0] * 8,
            [0] * 8,
            [0] * 8,
            [0] * 8,
            [0] * 8,
        ],
        "perClassRecall": {
            "INTERCEPT": 0.5,
            "RETURN_DEFENSE": 0.5,
            "HUNT": 0.0,
            "HOLD_LANE": None,
            "CLEAR": None,
            "PICKUP": None,
            "CRUISE": None,
            "ESCAPE": None,
        },
    }


def test_main_report_characterization(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _write_shard(tmp_path / "shards", [0, 1, 1, 2, 0], [0, 0, 0, 0, 0])
    report_path = tmp_path / "nested" / "report.json"
    _set(monkeypatch, m5, load_weights_json=lambda _path: ({}, {}))
    _set(monkeypatch, m5, build_intent_model=lambda *_args, **_kwargs: _PreviousIntentHead())
    _set(
        monkeypatch,
        sys,
        argv=[
            "eval_intent_m5.py",
            "--data",
            str(tmp_path / "shards"),
            "--weights",
            "fake.json",
            "--out",
            str(report_path),
            "--val-shard-frac",
            "1.0",
            "--seed",
            "7",
        ],
    )

    m5.main()

    assert json.loads(report_path.read_text(encoding="utf-8")) == _expected_report()
    captured = capsys.readouterr()
    stdout_report = json.loads(captured.out)
    expected_stdout = _expected_report()
    for key in ("confusionTeacher8x8", "confusionSelf8x8"):
        assert key not in stdout_report
        expected_stdout.pop(key)
    assert stdout_report == expected_stdout
    assert captured.err == (
        f"[m5gate] shards=1 val=1 weights=fake.json\n[m5gate] done -> {report_path}\n"
    )
