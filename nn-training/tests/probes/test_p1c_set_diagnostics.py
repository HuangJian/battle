"""P1d set diagnostics: per-class counts + threshold sweep match the aggregate metric.

被测实现住在 `probes/p1c_common.py`（torch/paddle 双生共用同一份 numpy 指标算术）；
2026-12-07 从 `p1c_v2_goal_action.py` 抽出，断言与口径未改。
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from typing import Any

import numpy as np

NN_ROOT = Path(__file__).resolve().parents[2]
PROBES = NN_ROOT / "probes"
for path in (NN_ROOT, PROBES):
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))


def _load() -> Any:
    spec = importlib.util.spec_from_file_location(
        "_p1c_probe_under_test", PROBES / "p1c_common.py"
    )
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


C = _load()


def _fixture() -> tuple[np.ndarray, ...]:
    # 2 frames, 7 classes. Frame 0: PICKUP hit, NAV false positive, DEFEND
    # candidate hit, SHOOT predicted but not at spawn (must be excluded).
    # Frame 1: DEFEND wrong cell, SHOOT spawn hit, HUNT spawn miss.
    true_type = np.zeros((2, C.TYPE_DIM), dtype=np.int64)
    true_cell = np.zeros((2, C.TYPE_DIM), dtype=np.int64)
    probs = np.zeros((2, C.TYPE_DIM), dtype=np.float32)
    pred_cell = np.zeros((2, C.TYPE_DIM), dtype=np.int64)
    defend_count = np.array([2, 0], dtype=np.int64)
    defend_cell = np.zeros((2, C.DEFEND_K), dtype=np.int64)
    defend_cell[0, :2] = [10, 11]
    shoot_spawn = np.array([0, 1], dtype=np.int64)

    pickup, navigate, defend, _freeze, _carve, shoot, hunt = range(C.TYPE_DIM)
    true_type[0, pickup] = 1
    true_cell[0, pickup] = 5
    probs[0, pickup] = 0.9
    pred_cell[0, pickup] = 5

    probs[0, navigate] = 0.6
    pred_cell[0, navigate] = 7

    true_type[0, defend] = 1
    true_cell[0, defend] = 10
    probs[0, defend] = 0.9
    pred_cell[0, defend] = 11

    probs[0, shoot] = 0.9
    pred_cell[0, shoot] = 30

    true_type[1, defend] = 1
    true_cell[1, defend] = 20
    probs[1, defend] = 0.8
    pred_cell[1, defend] = 19

    true_type[1, shoot] = 1
    true_cell[1, shoot] = 30
    probs[1, shoot] = 0.9
    pred_cell[1, shoot] = 30

    true_type[1, hunt] = 1
    true_cell[1, hunt] = 40
    probs[1, hunt] = 0.4
    pred_cell[1, hunt] = 40

    return true_type, true_cell, probs, pred_cell, defend_count, defend_cell, shoot_spawn


def test_per_class_counts_and_spawn_mask() -> None:
    true_type, true_cell, probs, pred_cell, dc, df, spawn = _fixture()
    metrics = C.compute_set_diagnostics(
        true_type,
        true_cell,
        probs,
        pred_cell,
        dc,
        df,
        spawn,
        spawn_only_shoot_hunt=True,
        prefix="set_p1d",
    )

    assert metrics["set_p1d_PICKUP_tp"] == 1
    assert metrics["set_p1d_NAVIGATE_fp"] == 1
    assert metrics["set_p1d_DEFEND_tp"] == 1
    assert metrics["set_p1d_DEFEND_fp"] == 1
    assert metrics["set_p1d_DEFEND_fn"] == 1
    assert metrics["set_p1d_SHOOT_tp"] == 1
    assert metrics["set_p1d_SHOOT_pred_n"] == 1  # frame 0 non-spawn SHOOT excluded
    assert metrics["set_p1d_HUNT_fn"] == 1
    assert metrics["set_p1d_tp"] == 3
    assert metrics["set_p1d_fp"] == 2
    assert metrics["set_p1d_fn"] == 2
    assert metrics["set_p1d_precision"] == 0.6
    assert metrics["set_p1d_recall"] == 0.6
    # Core5 excludes NAVIGATE (the only FP in frame 0); CARVE has no label here.
    assert metrics["set_p1d_core_tp"] == 3
    assert metrics["set_p1d_core_fp"] == 1
    assert metrics["set_p1d_core_fn"] == 2
    assert metrics["set_p1d_core_precision"] == 0.75
    assert metrics["set_p1d_core_recall"] == 0.6


def test_aggregate_matches_compute_set_metrics() -> None:
    true_type, true_cell, probs, pred_cell, dc, df, spawn = _fixture()
    pred_type = (probs > 0.5).astype(np.int64)
    aggregate = C.compute_set_metrics(
        true_type,
        true_cell,
        pred_type,
        pred_cell,
        dc,
        df,
        spawn,
        spawn_only_shoot_hunt=True,
        prefix="set_p1d",
    )
    diag = C.compute_set_diagnostics(
        true_type,
        true_cell,
        probs,
        pred_cell,
        dc,
        df,
        spawn,
        spawn_only_shoot_hunt=True,
        prefix="set_p1d",
    )
    assert diag["set_p1d_precision"] == aggregate["set_p1d_precision"]
    assert diag["set_p1d_recall"] == aggregate["set_p1d_recall"]
    assert diag["set_p1d_n"] == aggregate["set_p1d_n"]


def test_threshold_sweep_changes_precision_and_keeps_recall() -> None:
    true_type, true_cell, probs, pred_cell, dc, df, spawn = _fixture()
    metrics = C.compute_set_diagnostics(
        true_type,
        true_cell,
        probs,
        pred_cell,
        dc,
        df,
        spawn,
        spawn_only_shoot_hunt=True,
        prefix="set_p1d",
    )
    # NAV .6 is dropped at tau=.70; the wrong DEFEND cell remains an FP.
    assert metrics["set_p1d_tau0.50_precision"] == 0.6
    assert metrics["set_p1d_tau0.70_precision"] == 0.75
    assert metrics["set_p1d_tau0.70_recall"] == 0.6
    assert metrics["set_p1d_core_tau0.50_precision"] == 0.75
    assert metrics["set_p1d_core_tau0.70_precision"] == 0.75
    assert metrics["set_p1d_core_tau0.70_recall"] == 0.6
