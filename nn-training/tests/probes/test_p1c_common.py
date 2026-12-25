"""P1c 共享层（`probes/p1c_common.py`）：分折契约 + 两腿共用 CLI 契约。

为什么这两条要单独守：
  · **分折**：torch/paddle 两腿各跑一遍，折不一致 ⇒ 读数不可配对，parity 变成噪声比较；
  · **CLI**：同一份 argv 会被两腿各读一次（`manifest.scripts` 双生）。任何只在 torch 侧
    存在的 flag，都会让 Paddle 节点在 argparse 当场崩——而这类崩法在云机上只表现为
    「job 失败」，看不出是参数契约破了。
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from typing import Any

NN_ROOT = Path(__file__).resolve().parents[2]
PROBES = NN_ROOT / "probes"
for p in (NN_ROOT, PROBES):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))


def _load_common() -> Any:
    spec = importlib.util.spec_from_file_location("_p1c_common_under_test", PROBES / "p1c_common.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


C = _load_common()


def test_make_folds_is_deterministic() -> None:
    # 同一 replay seed 的重复局**必然同关**（同一条 replay 重跑），所以 fixture 里
    # stage 与 seed 必须同步分组——分折单元是「(stage, seed) 组」，不是裸 seed。
    stages = {g: (g // 3) % 5 for g in range(30)}
    sizes = {g: 100 + 13 * g for g in range(30)}
    seed_of = {g: g // 3 for g in range(30)}
    a = C.make_folds(stages, sizes, 5, 20261206, seed_of)
    b = C.make_folds(stages, sizes, 5, 20261206, seed_of)
    assert a == b
    assert sum(len(f) for f in a) == 30
    fold_of = {g: k for k, games in enumerate(a) for g in games}
    for g in range(30):
        for h in range(30):
            if seed_of[g] == seed_of[h]:
                assert stages[g] == stages[h]
                assert fold_of[g] == fold_of[h], f"同 seed 的 {g}/{h} 被拆到不同折"


def test_make_folds_balances_sample_counts() -> None:
    stages = {g: g // 3 for g in range(30)}
    sizes = {g: 1000 + 37 * g for g in range(30)}
    folds = C.make_folds(stages, sizes, 5, 20261206, None)
    loads = [sum(sizes[g] for g in f) for f in folds]
    assert max(loads) - min(loads) <= max(sizes.values()), loads


def test_shared_cli_accepts_goal_cond() -> None:
    """S2：两条腿都必须接受 --goal-cond（同一份 argv 各读一遍）。"""
    args = C.build_parser().parse_args(
        ["--corpus", "tmp/goal-corpus-v2-stream2", "--modes", "goal_cond", "--goal-cond"]
    )
    assert args.modes == "goal_cond"
    assert args.goal_cond is True
    assert hasattr(args, "action_goal")


def test_shared_cli_accepts_production_argv() -> None:
    """P1d core5 确认 job 的真实 argv（`0ff48e04111a2500`）必须被解析成同一组字段。"""
    argv = [
        "--corpus", "tmp/goal-corpus-v2-x104",
        "--out", "tmp/p1d-core5-s20261208",
        "--folds", "5",
        "--epochs", "6",
        "--modes", "goal",
        "--action-goal",
        "--aux-type-weight", "0.2",
        "--aux-heat-weight", "1.0",
        "--slot-weight", "0.1",
        "--pair-rng",
        "--split-seed", "20261208",
        "--seed", "20261208",
        "--device", "auto",
    ]
    args = C.build_parser().parse_args(argv)
    assert args.corpus == "tmp/goal-corpus-v2-x104"
    assert args.out == "tmp/p1d-core5-s20261208"
    assert (args.folds, args.epochs, args.modes) == (5, 6, "goal")
    assert args.action_goal is True and args.pair_rng is True
    assert (args.aux_type_weight, args.aux_heat_weight, args.slot_weight) == (0.2, 1.0, 0.1)
    assert (args.split_seed, args.seed, args.device) == (20261208, 20261208, "auto")
    # 两腿都必须有这些键（少一个就会在另一条腿上炸）
    for key in ("workers", "arms", "sigma", "heat_pos_weight", "detach_aux", "limit", "dry_run"):
        assert hasattr(args, key), key


def test_shared_cli_accepts_head_split() -> None:
    """S3′ ②：两条腿共用 parser，任一腿缺这些旗标都会在云机 argparse 当场崩。"""
    args = C.build_parser().parse_args(
        ["--head-split", "--switch-weight", "1.0", "--switch-threshold", "0.5",
         "--switch-pos-weight", "2.68", "--switch-focal-gamma", "2.0", "--three-switch"]
    )
    assert args.head_split is True and args.three_switch is True
    assert (args.switch_weight, args.switch_threshold) == (1.0, 0.5)
    assert (args.switch_pos_weight, args.switch_focal_gamma) == (2.68, 2.0)


def test_compute_metrics_copy_baseline_and_transition_buckets() -> None:
    """S3′ ⑤：复制基线 / switch 正例 / 四桶必须与「照抄上一拍」区分开。"""
    import numpy as np

    acts = np.array([[1, 0, 0], [1, 1, 0], [1, 0, 1], [1, 0, 0]], dtype=np.int64)
    prev = np.array([[1, 0, 0], [1, 0, 0], [1, 0, 0], [1, 0, 1]], dtype=np.int64)
    n = len(acts)
    common = dict(
        valid=np.zeros((n, 8), dtype=np.uint8),
        cells=np.zeros((n, 8), dtype=np.uint16),
        acts=acts,
        defend_count=np.zeros(n, dtype=np.uint8),
        defend_cell=np.full((n, 64), 65535, dtype=np.uint16),
        shoot_hit=np.zeros(n, dtype=np.uint8),
        shoot_slot=np.full(n, 255, dtype=np.uint8),
        shoot_inter=np.full((n, 4), 65535, dtype=np.uint16),
        shoot_spawn=np.zeros(n, dtype=np.uint8),
        probs=None,
        heat_cell=None,
        slot_pred=None,
    )

    perfect = C.compute_metrics(
        **common,
        pred_acts=acts,
        prev_acts=prev,
        pred_acts_split=acts,
    )
    assert perfect["copy_exact"] == 0.25  # 只有 t0 照抄对了
    assert perfect["switch_rate"] == 0.75 and perfect["switch_n"] == 3
    assert perfect["switch_exact"] == 1.0 and perfect["act_exact_split"] == 1.0
    assert perfect["bucket_fire_on_n"] == 1
    assert perfect["bucket_fire_off_n"] == 0  # 空桶不落键
    assert set(perfect).isdisjoint({"bucket_fire_off_acc"})
    assert perfect["bucket_hold_on_acc"] == 1.0
    assert perfect["bucket_hold_off_detect"] == 1.0

    # 照抄上一拍的「模型」：act_exact_split 会掉，四桶 detect=0 ⇒ 指标抓得住锁存。
    lazy = C.compute_metrics(
        **common,
        pred_acts=acts,
        prev_acts=prev,
        pred_acts_split=prev,
    )
    assert lazy["act_exact_split"] == 0.25
    assert lazy["switch_exact"] == 0.0
    assert lazy["bucket_fire_on_acc"] == 0.0 and lazy["bucket_fire_on_detect"] == 0.0

    # 老语料（无 prev_action）不得凭空造基线键。
    legacy = C.compute_metrics(**common, pred_acts=acts, pred_acts_split=None)
    assert set(legacy).isdisjoint({"copy_exact", "switch_rate"})


def test_axis_switch_metrics_separates_move_fire_hold() -> None:
    """S3′ III：move 变了、fire/hold 没变 ⇒ 只有 move 轴有 switch 正例。"""
    import numpy as np
    acts = np.array([[2, 0, 0], [2, 0, 0]], dtype=np.int64)
    prev = np.array([[1, 0, 0], [2, 0, 0]], dtype=np.int64)
    pred = np.array([[2, 0, 0], [2, 0, 0]], dtype=np.int64)
    m = C.axis_switch_metrics(acts, prev, pred,
                              np.array([[1., 0., 0.], [0., 0., 0.]]))
    assert m['sw_move_n'] == 1 and m['sw_move_exact'] == 1.0
    assert m['sw_fire_n'] == 0 and m['sw_hold_n'] == 0
    assert m['sw_move_detect'] == 1.0 and m['sw_move_precision'] == 0.0
    # 概率口径必须按 0.5 二值化：0.6 算检出，0.4 不算。
    m2 = C.axis_switch_metrics(acts, prev, pred,
                              np.array([[0.6, 0.4, 0.1], [0.4, 0.1, 0.1]]))
    assert m2['sw_move_detect'] == 1.0  # 唯一变更拍概率 0.6 >= 0.5
