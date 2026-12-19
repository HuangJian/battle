"""P1c 预注册修订的回归：SHOOT/HUNT target 改**开火帧**口径（§2026-12-07-p1c-spawn-target-prereg）。

钉两件事：

1. **指标真的被算出来、可查**：`compute_metrics` 在 `shoot_spawn=1` 的样本上按
   slot-combined 预测格产出 `spawn_combined_hit1_SHOOT/HUNT`（含距离中位与样本数）；
   没有开火帧时这些键**不凭空出现**。
2. **门阈不被悄悄改写**：SHOOT hit@1 ≥40%、HUNT ≥25%、中位距离 ≤3 只落在预注册
   文档里（代码不消费门），所以直接对 DECISIONS.md 的本条正文做原文钉——改门必须
   先改预注册，而不是悄悄在别处漂移。

数据是构造的：4 个开火帧样本（2 SHOOT + 2 HUNT），slot 解码距离分别为
SHOOT [0, 1] / HUNT [0, 2]，期望值可手算。
"""

from __future__ import annotations

import importlib.util
import re
import sys
from pathlib import Path
from typing import Any

import numpy as np
import pytest

NN_ROOT = Path(__file__).resolve().parents[2]
PROBES = NN_ROOT / "probes"
for p in (NN_ROOT, PROBES):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

REPO_ROOT = Path(__file__).resolve().parents[3]


def _load_common() -> Any:
    spec = importlib.util.spec_from_file_location("_p1c_common_under_test", PROBES / "p1c_common.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


C = _load_common()

_EMPTY = C.EMPTY_CELL
_SHOOT = C.SHOOT_IDX
_HUNT = C.HUNT_IDX


def _fixture(spawn: np.ndarray) -> dict[str, Any]:
    """4 个样本：0/1 = SHOOT 真值，2/3 = HUNT 真值；全部 `shoot_spawn` 由入参决定。"""
    n = 4
    valid = np.zeros((n, 8), dtype=np.uint8)
    valid[0, 1 + _SHOOT] = 1
    valid[1, 1 + _SHOOT] = 1
    valid[2, 1 + _HUNT] = 1
    valid[3, 1 + _HUNT] = 1
    cells = np.zeros((n, 8), dtype=np.uint16)
    cells[0, 1 + _SHOOT] = 100
    cells[1, 1 + _SHOOT] = 100
    cells[2, 1 + _HUNT] = 200
    cells[3, 1 + _HUNT] = 200
    acts = np.zeros((n, 3), dtype=np.int64)
    shoot_inter = np.full((n, C.ENEMY_SLOTS), _EMPTY, dtype=np.uint16)
    # slot_pred 全选槽 0 ⇒ decoded = shoot_inter[:, 0]
    shoot_inter[:, 0] = [100, 101, 200, 202]
    heat_cell = np.zeros((n, C.TYPE_DIM), dtype=np.float32)
    heat_cell[:, _SHOOT] = 100
    heat_cell[:, _HUNT] = 200
    return dict(
        valid=valid,
        cells=cells,
        acts=acts,
        pred_acts=acts,
        defend_count=np.zeros(n, dtype=np.uint8),
        defend_cell=np.full((n, C.DEFEND_K), _EMPTY, dtype=np.uint16),
        shoot_hit=np.ones(n, dtype=np.uint8),
        # 槽必须「有效」（< ENEMY_SLOTS）：spawn_combined_* 那一族挂在 `sp & vs` 下。
        shoot_slot=np.zeros(n, dtype=np.uint8),
        shoot_inter=shoot_inter,
        shoot_spawn=spawn.astype(np.uint8),
        probs=np.full((n, C.TYPE_DIM), 0.5, dtype=np.float32),
        heat_cell=heat_cell,
        slot_pred=np.zeros(n, dtype=np.int64),
    )


def test_spawn_combined_hit1_shoot_hunt_are_computed() -> None:
    """开火帧口径：SHOOT [0,1] / HUNT [0,2] ⇒ 两类 hit@1 都 0.5，距离中位 0.5 / 1.0。"""
    m = C.compute_metrics(**_fixture(np.array([1, 1, 1, 1])))
    assert m["spawn_combined_hit1_SHOOT"] == pytest.approx(0.5)
    assert m["spawn_combined_hit1_HUNT"] == pytest.approx(0.5)
    assert m["spawn_combined_dist_median_SHOOT"] == pytest.approx(0.5)
    assert m["spawn_combined_dist_median_HUNT"] == pytest.approx(1.0)
    assert m["spawn_combined_n_SHOOT"] == 2
    assert m["spawn_combined_n_HUNT"] == 2
    # 聚合键（所有真目标的开火帧）也一并落：距离 [0,1,0,2] ⇒ hit@1 = 0.5。
    assert m["spawn_combined_hit1"] == pytest.approx(0.5)


def test_spawn_metrics_absent_without_spawn_frames() -> None:
    """没有开火帧 ⇒ 键缺席（「没样本」与「键缺失」必须可分，不许造 0）。"""
    m = C.compute_metrics(**_fixture(np.array([0, 0, 0, 0])))
    assert set(m).isdisjoint(
        {
            "spawn_combined_hit1_SHOOT",
            "spawn_combined_hit1_HUNT",
            "spawn_combined_dist_median_SHOOT",
            "spawn_combined_dist_median_HUNT",
        }
    )


def test_shared_cli_accepts_fold_start() -> None:
    """本条新增的 `--fold-start`（fold 3–4 确认腿）必须是两腿共用 CLI 的一部分。"""
    parser = C.build_parser()
    assert parser.parse_args([]).fold_start == 0
    assert parser.parse_args(["--fold-start", "3"]).fold_start == 3


def test_prereg_gate_thresholds_are_unchanged() -> None:
    """门阈只存在于预注册文本：SHOOT ≥40% / HUNT ≥25% / 中位距离 ≤3 不得漂移。

    该 DECISIONS 条目在 2026-12-19 第二轮清理中删除，正文归档到
    docs/nn/experiments.md（本测试即归档副本的防漂移钉）。
    """
    text = (REPO_ROOT / "docs/nn/experiments.md").read_text(encoding="utf-8")
    m = re.search(
        r"## §2026-12-07-p1c-spawn-target-prereg.*?(?=\n## |\Z)", text, re.DOTALL
    )
    assert m is not None, "docs/nn/experiments.md 里找不到该预注册条目归档"
    body = m.group(0)
    assert re.search(r"SHOOT hit@1 ≥40%", body) is not None, "SHOOT 门被改动"
    assert re.search(r"HUNT ≥25%", body) is not None, "HUNT 门被改动"
    assert re.search(r"中位距离 ≤3", body) is not None, "中位距离门被改动"
