from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pytest
import torch

from tests.tools.probe_loader import load_probe

probe = load_probe("spatial-probe")
LAB_NAMES = ["front", "back", "left", "right"]


# P0-8 第一百五十刀：全文件唯一一处 `monkeypatch.setattr`。目标都是公开注入点
# （被测脚本的模型/训练/评分动词、`sys.argv`）。
def _set(monkeypatch, target, **over):
    """给一个模块装一组覆盖（本文件唯一一处 `monkeypatch.setattr`）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


def _write_dump(root: Path) -> Path:
    dump = root / "dump"
    dump.mkdir()
    n = 10
    np.save(dump / "obs.npy", np.zeros((n, probe.OBS_CH, probe.BOARD, probe.BOARD), dtype=np.uint8))
    np.save(dump / "scalars.npy", np.zeros((n, 30), dtype=np.float32))
    extra = np.zeros((n, 9), dtype=np.float32)
    extra[:, 4:8] = probe.HIT_NONE
    np.save(dump / "extra.npy", extra)
    np.save(dump / "pooled.npy", np.zeros((n, probe.BUF_CH), dtype=np.float32))
    np.save(dump / "index.npy", np.asarray([[0, i] for i in range(n)], dtype=np.int64))
    (dump / "meta.json").write_text(
        json.dumps({"games": n, "weightsSha16": "sha", "weights": "fake.json"}),
        encoding="utf-8",
    )
    return dump


class _Classifier:
    def __call__(self, x: torch.Tensor) -> torch.Tensor:
        return torch.zeros(x.shape[0])


class _Tower:
    def __call__(self, x: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        return torch.zeros(x.shape[0]), torch.zeros((x.shape[0], 8, 4, 4))


class _Clock:
    @staticmethod
    def time() -> float:
        return 1.0


def _auc_rows() -> dict[str, dict[str, dict[str, float]]]:
    return {
        family: {name: {"test_auc": 0.75, "val_auc": 0.5} for name in LAB_NAMES}
        for family in ("threat", "hit")
    }


def _expected_readings(dump: Path) -> dict:
    return {
        "dump": str(dump),
        "N": 10,
        "games": 10,
        "weightsSha16": "sha",
        "pooled_ts_torch_max_abs_delta": 0.0,
        "label_prevalence": {
            "threat": {name: 0.0 for name in LAB_NAMES},
            "hit": {name: 0.0 for name in LAB_NAMES},
            "pincer": 0.0,
        },
        "split": {"train_games": 7, "val_games": 1, "test_games": 2},
        "S0p1_linear_bufA": {
            "threat_auc": _auc_rows()["threat"],
            "hit_auc": _auc_rows()["hit"],
            "confusion": {family: [[0.75] * 4 for _ in range(4)] for family in ("threat", "hit")},
            "pincer_auc": 0.75,
        },
        "S0p1b_linear_old_input": {
            f"{family}_auc": {name: {"test_auc": 0.75, "val_auc": 0.5} for name in LAB_NAMES}
            for family in ("threat", "hit")
        },
        "S0p2_tower": {
            "threat_auc": _auc_rows()["threat"],
            "hit_auc": _auc_rows()["hit"],
            "relu_nonzero_rate": {
                f"{family}/{name}": 0.25 for family in ("threat", "hit") for name in LAB_NAMES
            },
            "S0p2c_linear_auc": {
                f"{family}/{name}": 0.75 for family in ("threat", "hit") for name in LAB_NAMES
            },
            "S0p2c_acc": {
                f"{family}/{name}": {"acc": 1.0, "majority_base": 1.0}
                for family in ("threat", "hit")
                for name in LAB_NAMES
            },
        },
    }


def test_main_full_pipeline_characterization(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    dump = _write_dump(tmp_path)
    out = tmp_path / "nested" / "readings.json"
    events: list[tuple[str, int]] = []
    _set(
        monkeypatch,
        probe,
        time=_Clock,
        load_model=lambda _path: object(),
        bufa_forward=lambda _model, obs: torch.zeros(
            (obs.shape[0], probe.BUF_CH, probe.BOARD, probe.BOARD), dtype=torch.float32
        ),
    )

    def train_linear(spec) -> tuple[_Classifier, float]:
        events.append(("linear", spec.seed))
        return _Classifier(), 0.5

    def train_tower(spec) -> tuple[_Tower, float, float]:
        events.append(("tower", spec.seed))
        return _Tower(), 0.5, 0.25

    _set(
        monkeypatch,
        probe,
        train_linear=train_linear,
        train_tower=train_tower,
        tower_features=lambda _model, bufa: np.zeros((len(bufa), 128)),
        auc_score=lambda _scores, _labels: 0.75,
    )
    _set(
        monkeypatch,
        sys,
        argv=[
            "spatial-probe.py",
            "--dump",
            str(dump),
            "--out",
            str(out),
            "--seed",
            "7",
            "--batch",
            "4",
        ],
    )

    probe.main()

    readings = json.loads(out.read_text(encoding="utf-8"))
    region = readings.pop("S0p2b_region16")
    assert readings == _expected_readings(dump)
    assert set(region) == {"test_acc", "baseline_1of16", "n"}
    assert region["baseline_1of16"] == 0.0625
    assert region["n"] == 24
    assert isinstance(region["test_acc"], float)
    assert 0.0 <= region["test_acc"] <= 1.0

    expected_events = [("linear", 7 + d) for _family in range(2) for d in range(4)]
    expected_events.append(("linear", 24))
    expected_events += [("linear", 7 + d) for _family in range(2) for d in range(4)]
    for _family in range(2):
        for d in range(4):
            expected_events.extend((("tower", 7 + d), ("linear", 7 + d)))
    assert events == expected_events

    expected_err = (
        "[probe] N=10 games=10 weightsSha=sha\n"
        "[probe] trunk batch 4: 0.0s (含权重加载)\n"
        "[probe] pooled TS↔torch max|Δ| = 0.000e+00\n"
        "[probe] games train/val/test = 7/1/2\n"
        "[probe] S0′-1 线性探针（bufA 43k 维）...\n"
    )
    for family in ("threat", "hit"):
        for name in LAB_NAMES:
            expected_err += f"    {family}/{name}: testAUC=0.750 valAUC=0.500\n"
    expected_err += (
        "    pincer: testAUC=0.750\n[probe] S0′-1b 线性探针（pooled 64 + scalars 30）...\n"
    )
    for family in ("threat", "hit"):
        for name in LAB_NAMES:
            expected_err += f"    {family}/{name}: testAUC=0.750\n"
    expected_err += "[probe] S0′-2 / S0′-2c 小塔（1×1 64→8 + ReLU + 4×4 + FC）...\n"
    for family in ("threat", "hit"):
        for name in LAB_NAMES:
            expected_err += (
                f"    {family}/{name}: towerAUC=0.750 nzRate=0.250 "
                "2c-AUC=0.750 2c-acc=1.000 (base 1.000)\n"
            )
    expected_err += (
        "[probe] S0′-2b 原始区块 16 类线性分类...\n"
        f"    16-class acc={region['test_acc']:.3f} (baseline 0.0625, n=24)\n"
        f"[probe] readings → {out}  (0.0s)\n"
    )
    captured = capsys.readouterr()
    assert captured.out == ""
    assert captured.err == expected_err
