"""P1d 预测服务的目标资格/解码（`probes/p1d_predict_server.py`）。

守 2026-12-08 的三条修正：
  · NAVIGATE/CARVE 的 heat 未过 target 门 ⇒ 默认不得进执行集合；
  · SHOOT/HUNT 必须指向真实敌人槽，无敌人时**不得回退到 heat 格**；
  · obs ch7..16 全零（空场 OOD）⇒ 返回空集，不伪造 (0,0) 目标。
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from typing import Any

import numpy as np

NN_ROOT = Path(__file__).resolve().parents[2]
PROBES = NN_ROOT / "probes"
for p in (NN_ROOT, PROBES):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))


def _load_server() -> Any:
    spec = importlib.util.spec_from_file_location(
        "_p1d_predict_server_under_test", PROBES / "p1d_predict_server.py"
    )
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


S = _load_server()
BOARD = 26


def _probs(**kw: float) -> np.ndarray:
    out = np.zeros(7, dtype=np.float32)
    names = {n.lower(): i for i, n in enumerate(S.TYPE_NAMES)}
    for k, v in kw.items():
        out[names[k]] = v
    return out


def _heat() -> np.ndarray:
    return np.zeros((7, BOARD, BOARD), dtype=np.float32)


def test_ood_only_when_all_enemy_channels_zero() -> None:
    empty = np.zeros(17 * BOARD * BOARD, dtype=np.uint8)
    assert S.is_ood(empty) is True
    enemy = empty.copy()
    enemy[7 * BOARD * BOARD + 5] = 3
    assert S.is_ood(enemy) is False
    dist = empty.copy()
    dist[16 * BOARD * BOARD + 100] = 200
    assert S.is_ood(dist) is False


def test_ungated_types_not_executed_by_default() -> None:
    probs = _probs(navigate=0.9, carve=0.9)
    goals, fallback = S.select_goals(probs, _heat(), 0, [])
    assert goals == [] and fallback is False
    goals, _ = S.select_goals(probs, _heat(), 0, [], allow_ungated=True)
    assert [g["raw_type"] for g in goals] == ["CARVE", "NAVIGATE"]


def test_attack_requires_live_enemy_slot() -> None:
    probs = _probs(shoot=0.9)
    goals, fallback = S.select_goals(probs, _heat(), 0, [])
    assert goals == [] and fallback is False, "无敌人时 SHOOT 不得回退成 heat 空间目标"
    goals, _ = S.select_goals(probs, _heat(), 0, [[12, 7]])
    assert len(goals) == 1
    g = goals[0]
    assert g["type"] == S.GOAL_SHOOT and g["targetKind"] == 2
    assert g["slot"] == 1 and g["cell"] == 7 * 25 + 12


def test_shoot_and_hunt_are_distinct_goals() -> None:
    probs = _probs(shoot=0.9, hunt=0.8)
    goals, _ = S.select_goals(probs, _heat(), 0, [[12, 7]])
    assert [g["type"] for g in goals] == [S.GOAL_SHOOT, S.GOAL_HUNT]
    assert [g["raw_type"] for g in goals] == ["SHOOT", "HUNT"]


def test_fallback_only_entity_when_low_confidence() -> None:
    probs = _probs(hunt=0.44, pickup=0.40, defend=0.35)
    goals, fallback = S.select_goals(probs, _heat(), 0, [])
    assert goals == [] and fallback is False, "无敌人时低置信不得猜空间目标"
    goals, fallback = S.select_goals(probs, _heat(), 0, [[3, 4]])
    assert fallback is True and len(goals) == 1
    assert goals[0]["type"] == S.GOAL_HUNT and goals[0]["raw_type"] == "HUNT"


def test_spatial_goals_use_heat_and_canonical_order() -> None:
    probs = _probs(pickup=0.8, defend=0.9)
    heat = _heat()
    heat[0, 0, 0] = 5.0  # PICKUP -> cell 0
    heat[2, 3, 4] = 5.0  # DEFEND -> cell 3*25+4
    goals, fallback = S.select_goals(probs, heat, 0, [])
    assert fallback is False
    assert [g["type"] for g in goals] == [S.GOAL_DEFEND, S.GOAL_PICKUP]
    assert [g["cell"] for g in goals] == [3 * 25 + 4, 0]
    assert all(g["targetKind"] == 1 for g in goals)


def test_freeze_is_not_a_goal_and_not_fallback() -> None:
    probs = _probs(freeze=0.9)
    goals, fallback = S.select_goals(probs, _heat(), 0, [[1, 2]])
    assert goals == [] and fallback is False
