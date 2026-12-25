"""p1c_common.py — P1c/P1d 探针的 **numpy-only 共享层**（2026-12-07，torch/paddle 双生用）。

为什么存在：`p1c_v2_goal_action.py`（torch）与 `p1c_v2_goal_action_paddle.py`（Paddle）
必须跑**同一份**数据装载、同一份分折、同一份指标算术——否则「两腿读数相近」只是
两个各自漂移的实现碰巧差不多，parity 无从谈起。这里只放**不含任何后端**的东西：
分折、指标、CLI 契约、报告落盘。张量算子（UNet/GRU/损失）留在各自后端文件。

依赖面：numpy + stdlib；**不 import torch / paddle / common.***（探针在云机按 job
code.zip 独立执行，PYTHONPATH=nn-training，同目录伴生模块见 `_common.py` 约定）。
"""

from __future__ import annotations

import argparse
import json
import os
import random
from bisect import bisect_right
from pathlib import Path
from typing import Any

import numpy as np

# 必须与 labels.ndjson 的 type id 对齐（label_valid 列 = type id）：
# 1 PICKUP / 2 NAVIGATE / 3 DEFEND / 4 FREEZE / 5 CARVE / 6 SHOOT / 7 HUNT
# 8 IDLE 仍是语料列（诊断用），但不进 goal 类型/heat/target 门。
TYPE_NAMES = ["PICKUP", "NAVIGATE", "DEFEND", "FREEZE", "CARVE", "SHOOT", "HUNT"]
TYPE_DIM = len(TYPE_NAMES)
DEFEND_IDX = TYPE_NAMES.index("DEFEND")
DEFEND_K = 64
EMPTY_CELL = 0xFFFF
OBS_CHANNELS = 17
BOARD = 26
SCALAR_DIM = 46
ENTITY_TOKENS = 17
ENTITY_FEAT_DIM = 16
ENEMY_SLOT_START = 1
ENEMY_SLOTS = 4
# S2 外部 goal token：4 槽、8 维连续特征（type 另走 embedding）。
GOAL_SLOTS = 4
GOAL_FEAT_DIM = 8
SHOOT_IDX = TYPE_NAMES.index("SHOOT")
HUNT_IDX = TYPE_NAMES.index("HUNT")
# P1d 核心 set 门：NAVIGATE/CARVE 是弱标签/只报，不进硬门
# （DECISIONS §2026-12-07-p1d-core5-set-gate）。
SET_GATE_NAMES = ("PICKUP", "DEFEND", "FREEZE", "SHOOT", "HUNT")
SET_GATE_INDICES = tuple(TYPE_NAMES.index(name) for name in SET_GATE_NAMES)
SET_DIAG_THRESHOLDS = tuple(i / 20 for i in range(1, 20))  # 0.05 .. 0.95


def build_parser() -> argparse.ArgumentParser:
    """两腿共用的 CLI 契约。

    **同一份 argv 会被 torch 节点与 Paddle 节点各读一遍**（`manifest.scripts` 双生，
    `remote/script_job.py` 按节点 backend 选脚本）⇒ 这里的每个 flag 两腿都必须接受；
    后端专属的解释（device 取值、workers 语义）写在各脚本自己的帮助里。
    """
    p = argparse.ArgumentParser()
    p.add_argument("--corpus", default="tmp/goal-corpus-v2")
    p.add_argument("--out", default="tmp/p1c")
    p.add_argument("--folds", type=int, default=5)
    p.add_argument("--fold-start", type=int, default=0)
    p.add_argument("--fold-limit", type=int, default=0)
    p.add_argument("--epochs", type=int, default=2)
    p.add_argument("--batch", type=int, default=256)
    p.add_argument("--lr", type=float, default=1e-3)
    p.add_argument("--weight-decay", type=float, default=1e-4)
    p.add_argument("--dropout", type=float, default=0.1)
    p.add_argument("--arms", default="unet")
    p.add_argument("--modes", default="goal,flat")
    p.add_argument("--sigma", type=float, default=0.8)
    p.add_argument("--heat-pos-weight", type=float, default=5.0)
    p.add_argument("--slot-weight", type=float, default=1.0)
    p.add_argument("--aux-type-weight", type=float, default=1.0)
    p.add_argument("--aux-heat-weight", type=float, default=1.0)
    p.add_argument("--detach-aux", action="store_true", help="辅助头不回传 trunk（消融）")
    p.add_argument("--action-goal", action="store_true", help="action head 直接吃 goal 特征")
    p.add_argument(
        "--goal-cond",
        action="store_true",
        help="action head 接外部 goal token（S2；配合 --modes goal_cond，语料需 goal_type/goal_feat）",
    )
    p.add_argument("--pair-rng", action="store_true", help="固定 sampler/dropout RNG，跨臂配对")
    p.add_argument(
        "--drop-spawn-decisions",
        type=int,
        default=0,
        help="剔除每局出生后前 K 个决策（hold=1 的「等」样本；闭环自锁的根因，2026-12-08）",
    )
    p.add_argument("--limit", type=int, default=0)
    p.add_argument(
        "--head-split",
        action="store_true",
        help="动作头分解 copy(prev)+switch（S3′ ②）：第 10 个 logit = 「这一拍要不要变」",
    )
    p.add_argument(
        "--switch-weight",
        type=float,
        default=1.0,
        help="switch 项整体 loss 权重（不是类权重；默认 1.0）",
    )
    p.add_argument(
        "--switch-pos-weight",
        type=float,
        default=1.0,
        help="switch BCE 的正例权重（1.0=不加权；类平衡口径 = n_neg/n_pos ≈ 2.68）",
    )
    p.add_argument(
        "--switch-focal-gamma",
        type=float,
        default=0.0,
        help="switch focal 的 γ（0=普通 BCE；>0 时按 (1-p_t)^γ 降易例权重）",
    )
    p.add_argument(
        "--three-switch",
        action="store_true",
        help="S3′ III：三个独立 switch（move/fire/hold），动作头 9+3 路",
    )
    p.add_argument(
        "--switch-threshold",
        type=float,
        default=0.5,
        help="推理时 switch 概率阈值（≥ 阈值才改用动作头，否则复制上一拍）",
    )
    p.add_argument(
        "--workers",
        type=int,
        default=-1,
        help="DataLoader worker 数：-1=auto（CUDA 留 1 核给主进程，CPU=0 旧行为）· 0=主进程加载",
    )
    p.add_argument(
        "--device",
        default="auto",
        help="auto（多卡自动 DataParallel / 单卡 CUDA / 否则 CPU）· cpu · cuda · cuda-dp（强制多卡）"
        "（Paddle 腿：auto → gpu / cpu，另认 cuda 同义）",
    )
    p.add_argument("--seed", type=int, default=20261206)
    p.add_argument(
        "--split-seed",
        type=int,
        default=None,
        help="折划分 RNG 种子（缺省 = --seed，保持旧行为）；多训练 seed 复验时固定它",
    )
    p.add_argument(
        "--export-weights",
        default="",
        help="把 fold0 训练好的权重落成 base64-f32 JSON（P2 预测臂用）",
    )
    p.add_argument("--dry-run", action="store_true", help="only print fold sizes")
    return p


class ShardSet:
    """按局装载 shard（obs/scalars 用 mmap，其余常驻）；两腿共用。"""

    def __init__(self, corpus: Path, games: list[int]) -> None:
        self.games = games
        self.obs: dict[int, np.ndarray] = {}
        self.scalars: dict[int, np.ndarray] = {}
        self.valid: dict[int, np.ndarray] = {}
        self.cell: dict[int, np.ndarray] = {}
        self.action: dict[int, np.ndarray] = {}
        self.goal_type: dict[int, np.ndarray] = {}
        self.goal_feat: dict[int, np.ndarray] = {}
        self.goal_valid: dict[int, np.ndarray] = {}
        # 旧（非 --stream）语料没有 goal_*；goal_cond 训练必须响亮失败，不能静默喂全零。
        self.has_goal_tokens = False
        self.defend_count: dict[int, np.ndarray] = {}
        self.defend_cell: dict[int, np.ndarray] = {}
        self.entities: dict[int, np.ndarray] = {}
        self.entity_mask: dict[int, np.ndarray] = {}
        self.shoot_hit: dict[int, np.ndarray] = {}
        self.shoot_slot: dict[int, np.ndarray] = {}
        self.shoot_intercept: dict[int, np.ndarray] = {}
        self.shoot_spawn: dict[int, np.ndarray] = {}
        self.tick: dict[int, np.ndarray] = {}
        # S3′：上一拍动作（copy(prev)+switch 分解与复制基线都要它）。老语料没有 ⇒ 全零 + 响亮标记。
        self.prev_action: dict[int, np.ndarray] = {}
        self.has_prev_action = False
        self.sizes: dict[int, int] = {}
        for g in games:
            tag = f"game{g:02d}"
            self.obs[g] = np.load(corpus / "obs" / f"{tag}.npy", mmap_mode="r")
            self.sizes[g] = int(self.obs[g].shape[0])
            self.scalars[g] = np.load(corpus / "scalars" / f"{tag}.npy", mmap_mode="r")
            self.valid[g] = np.load(corpus / "label_valid" / f"{tag}.npy")
            self.cell[g] = np.load(corpus / "label_cell" / f"{tag}.npy")
            self.action[g] = np.load(corpus / "action" / f"{tag}.npy")
            gt_path = corpus / "goal_type" / f"{tag}.npy"
            if gt_path.exists():
                self.goal_type[g] = np.load(gt_path)
                self.goal_feat[g] = np.load(corpus / "goal_feat" / f"{tag}.npy")
                self.goal_valid[g] = np.load(corpus / "goal_valid" / f"{tag}.npy")
                self.has_goal_tokens = True
            else:
                self.goal_type[g] = np.zeros((self.sizes[g], GOAL_SLOTS), dtype=np.uint8)
                self.goal_feat[g] = np.zeros(
                    (self.sizes[g], GOAL_SLOTS, GOAL_FEAT_DIM), dtype=np.float32
                )
                self.goal_valid[g] = np.zeros((self.sizes[g], GOAL_SLOTS), dtype=np.uint8)
            tick_path = corpus / "tick" / f"{tag}.npy"
            if tick_path.exists():
                self.tick[g] = np.load(tick_path)
            else:
                # 老语料没有 tick 索引 ⇒ 用「样本序 × 10」近似（决策间隔固定 10 拍）
                self.tick[g] = (np.arange(self.sizes[g], dtype=np.uint32) * 10).astype(np.uint16)
            pa_path = corpus / "prev_action" / f"{tag}.npy"
            if pa_path.exists():
                self.prev_action[g] = np.load(pa_path)
                self.has_prev_action = True
            else:
                # 老语料（§256 之前）没有 prev_action ⇒ 复制基线/transition 桶算不出来。
                # 不抛错（旧 job 要能跑），但 `has_prev_action=False` 会让报告里这些键缺席。
                self.prev_action[g] = np.zeros((self.sizes[g], 3), dtype=np.uint8)
            dc_path = corpus / "defend_count" / f"{tag}.npy"
            if dc_path.exists():
                self.defend_count[g] = np.load(dc_path)
                self.defend_cell[g] = np.load(corpus / "defend_cell" / f"{tag}.npy")
            else:
                self.defend_count[g] = np.zeros(self.sizes[g], dtype=np.uint8)
                self.defend_cell[g] = np.full(
                    (self.sizes[g], DEFEND_K), EMPTY_CELL, dtype=np.uint16
                )
            ent_path = corpus / "entities" / f"{tag}.npy"
            if ent_path.exists():
                self.entities[g] = np.load(ent_path, mmap_mode="r")
                self.entity_mask[g] = np.load(corpus / "entity_mask" / f"{tag}.npy")
                self.shoot_hit[g] = np.load(corpus / "shoot_hit" / f"{tag}.npy")
                self.shoot_slot[g] = np.load(corpus / "shoot_slot" / f"{tag}.npy")
                self.shoot_intercept[g] = np.load(corpus / "shoot_intercept" / f"{tag}.npy")
                spawn_path = corpus / "shoot_spawn" / f"{tag}.npy"
                self.shoot_spawn[g] = (
                    np.load(spawn_path)
                    if spawn_path.exists()
                    else np.ones(self.sizes[g], dtype=np.uint8)
                )
            else:
                self.entities[g] = np.zeros(
                    (self.sizes[g], ENTITY_TOKENS, ENTITY_FEAT_DIM), dtype=np.float32
                )
                self.entity_mask[g] = np.zeros((self.sizes[g], ENTITY_TOKENS), dtype=np.uint8)
                self.shoot_hit[g] = np.zeros(self.sizes[g], dtype=np.uint8)
                self.shoot_slot[g] = np.full(self.sizes[g], 255, dtype=np.uint8)
                self.shoot_intercept[g] = np.full(
                    (self.sizes[g], ENEMY_SLOTS), EMPTY_CELL, dtype=np.uint16
                )
                self.shoot_spawn[g] = np.ones(self.sizes[g], dtype=np.uint8)
        self.order = games
        self.prefix: list[int] = []
        total = 0
        for g in games:
            self.prefix.append(total)
            total += self.sizes[g]
        self.total = total

    def locate(self, i: int) -> tuple[int, int]:
        k = bisect_right(self.prefix, i) - 1
        return self.order[k], i - self.prefix[k]


def spawn_drop_indices(shards: ShardSet, decisions: int, decision_ticks: int = 10) -> list[int]:
    """返回**保留**的全局样本下标：剔除每局「出生后前 `decisions` 个决策」。

    为什么：语料里 `hold=1` = 人类没移动；出生点人类在等 ⇒ 这些样本教的是「等」。
    闭环实测（2026-12-08）策略因此 100% hold 自锁、覆盖 1 格。剔除后前 K 个决策不进损失，
    让模型只学「已经动起来之后」的行为。缺 tick 的旧语料按「样本序×10」推。

    `decisions=0` ⇒ 全保留（旧行为）。
    """
    if decisions <= 0:
        return list(range(shards.total))
    cutoff = int(decisions) * int(decision_ticks)
    keep: list[int] = []
    for idx in range(shards.total):
        g, j = shards.locate(idx)
        if int(shards.tick[g][j]) >= cutoff:
            keep.append(idx)
    return keep


def make_folds(
    stages: dict[int, int],
    sizes: dict[int, int],
    n_folds: int,
    seed: int,
    seed_of: dict[int, int] | None = None,
) -> list[list[int]]:
    """按关分散 + 按样本量贪心平衡：每关的局依次放进当前样本量最小的折。

    seed_of 存在时，同一 replay seed 的多局视为一个不可拆单元（同折），
    避免同初始局跨折泄漏（plan §5.2c 数据审计）。
    """
    rng = random.Random(seed)
    by_stage: dict[int, list[int]] = {}
    for g in sorted(stages):
        by_stage.setdefault(stages[g], []).append(g)
    folds: list[list[int]] = [[] for _ in range(n_folds)]
    load = [0] * n_folds
    for s in sorted(by_stage):
        groups: dict[int, list[int]] = {}
        for g in by_stage[s]:
            key = seed_of[g] if seed_of is not None and g in seed_of else g
            groups.setdefault(key, []).append(g)
        units = list(groups.values())
        rng.shuffle(units)
        units.sort(key=lambda gs: -sum(sizes[g] for g in gs))
        for gs in units:
            k = min(range(n_folds), key=lambda f: (load[f], len(folds[f])))
            folds[k].extend(gs)
            load[k] += sum(sizes[g] for g in gs)
    return folds


def average_precision(scores: np.ndarray, labels: np.ndarray) -> float:
    pos = labels.sum()
    if pos <= 0:
        return float("nan")
    order = np.argsort(-scores)
    y = labels[order]
    tp = np.cumsum(y)
    precision = tp / np.arange(1, len(y) + 1)
    return float(np.sum(precision * y) / pos)


def compute_set_metrics(
    true_type: np.ndarray,
    true_cell: np.ndarray,
    pred_type: np.ndarray,
    pred_cell: np.ndarray,
    defend_count: np.ndarray,
    defend_cell: np.ndarray,
    shoot_spawn: np.ndarray,
    *,
    spawn_only_shoot_hunt: bool,
    prefix: str,
) -> dict[str, float]:
    """按 (type, cell) 元素算 set P/R。

    `spawn_only_shoot_hunt=True` 是 P1d-1 口径：SHOOT/HUNT 只在 `shoot_spawn=1` 的拍
    入集合（与 heat 监督 / target 门对齐）；False 是旧全 tick 口径，只作历史对照。
    """
    tp = fp = fn = 0
    exact = 0
    exact_n = 0
    for i in range(pred_type.shape[0]):
        ts: set[tuple[int, int]] = set()
        ps: set[tuple[int, int]] = set()
        for t in range(TYPE_DIM):
            if spawn_only_shoot_hunt and t in (SHOOT_IDX, HUNT_IDX) and not shoot_spawn[i]:
                continue
            if true_type[i, t] and t != DEFEND_IDX:
                ts.add((t, int(true_cell[i, t])))
            if pred_type[i, t]:
                ps.add((t, int(pred_cell[i, t])))
        ps_other = {(t, cell) for (t, cell) in ps if t != DEFEND_IDX}
        ps_def = [cell for (t, cell) in ps if t == DEFEND_IDX]
        has_defend = bool(true_type[i, DEFEND_IDX])
        if has_defend:
            cnt = int(defend_count[i])
            cand = set(
                int(x) for x in (defend_cell[i, :cnt] if cnt > 0 else [true_cell[i, DEFEND_IDX]])
            )
            matched = sum(1 for cell in ps_def if cell in cand)
            tp += matched
            fp += len(ps_def) - matched
            fn += 0 if matched > 0 else 1
            ok_def = matched > 0
        else:
            fp += len(ps_def)
            ok_def = len(ps_def) == 0
        tp += len(ts & ps_other)
        fp += len(ps_other - ts)
        fn += len(ts - ps_other)
        if len(ts) + (1 if has_defend else 0) >= 1:
            exact_n += 1
            if ok_def and ts == ps_other:
                exact += 1
    return {
        f"{prefix}_precision": float(tp / max(1, tp + fp)),
        f"{prefix}_recall": float(tp / max(1, tp + fn)),
        f"{prefix}_exact": float(exact / max(1, exact_n)),
        f"{prefix}_n": float(tp + fn),
    }


def _defend_match(
    true_type: np.ndarray,
    true_cell: np.ndarray,
    pred_cell: np.ndarray,
    defend_count: np.ndarray,
    defend_cell: np.ndarray,
) -> np.ndarray:
    """[N] 预测的 DEFEND 格是否命中任一真候选（count=0 回退到 true_cell）。"""
    pred = pred_cell[:, DEFEND_IDX]
    slot_ok = np.arange(DEFEND_K)[None, :] < defend_count[:, None]
    hit = np.any((defend_cell == pred[:, None]) & slot_ok, axis=1)
    fallback = (defend_count == 0) & (pred == true_cell[:, DEFEND_IDX])
    return hit | fallback


def _set_counts_at(
    true_type: np.ndarray,
    true_cell: np.ndarray,
    type_prob: np.ndarray,
    pred_cell: np.ndarray,
    active: np.ndarray,
    defend_ok: np.ndarray,
    threshold: float,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """按类返回 (tp, fp, fn, pred_n, true_n)，DEFEND 用候选匹配。"""
    tp = np.zeros(TYPE_DIM, dtype=np.int64)
    fp = np.zeros(TYPE_DIM, dtype=np.int64)
    fn = np.zeros(TYPE_DIM, dtype=np.int64)
    pred_n = np.zeros(TYPE_DIM, dtype=np.int64)
    true_n = np.zeros(TYPE_DIM, dtype=np.int64)
    for t in range(TYPE_DIM):
        if t == DEFEND_IDX:
            continue
        true_t = (true_type[:, t] == 1) & active[:, t]
        pred_t = (type_prob[:, t] > threshold) & active[:, t]
        cell_ok = pred_cell[:, t] == true_cell[:, t]
        tp[t] = np.count_nonzero(true_t & pred_t & cell_ok)
        fp[t] = np.count_nonzero(pred_t & ~(true_t & cell_ok))
        fn[t] = np.count_nonzero(true_t & ~(pred_t & cell_ok))
        pred_n[t] = np.count_nonzero(pred_t)
        true_n[t] = np.count_nonzero(true_t)
    true_def = (true_type[:, DEFEND_IDX] == 1) & active[:, DEFEND_IDX]
    pred_def = (type_prob[:, DEFEND_IDX] > threshold) & active[:, DEFEND_IDX]
    ok_def = true_def & pred_def & defend_ok
    tp[DEFEND_IDX] = np.count_nonzero(ok_def)
    fp[DEFEND_IDX] = np.count_nonzero(pred_def & ~ok_def)
    fn[DEFEND_IDX] = np.count_nonzero(true_def & ~ok_def)
    pred_n[DEFEND_IDX] = np.count_nonzero(pred_def)
    true_n[DEFEND_IDX] = np.count_nonzero(true_def)
    return tp, fp, fn, pred_n, true_n


def compute_set_diagnostics(
    true_type: np.ndarray,
    true_cell: np.ndarray,
    type_prob: np.ndarray,
    pred_cell: np.ndarray,
    defend_count: np.ndarray,
    defend_cell: np.ndarray,
    shoot_spawn: np.ndarray,
    *,
    spawn_only_shoot_hunt: bool,
    prefix: str,
) -> dict[str, Any]:
    """逐类 set P/R（阈值 0.5）+ 聚合 threshold sweep。

    与 compute_set_metrics 同口径；只增加可解释性，不改现有指标。
    """
    active = np.ones(true_type.shape, dtype=bool)
    if spawn_only_shoot_hunt:
        spawn = shoot_spawn.astype(bool)
        active[:, SHOOT_IDX] = spawn
        active[:, HUNT_IDX] = spawn
    defend_ok = _defend_match(true_type, true_cell, pred_cell, defend_count, defend_cell)
    metrics: dict[str, Any] = {}
    tp, fp, fn, pred_n, true_n = _set_counts_at(
        true_type, true_cell, type_prob, pred_cell, active, defend_ok, 0.5
    )
    for t, name in enumerate(TYPE_NAMES):
        metrics[f"{prefix}_{name}_precision"] = float(tp[t] / max(1, tp[t] + fp[t]))
        metrics[f"{prefix}_{name}_recall"] = float(tp[t] / max(1, tp[t] + fn[t]))
        metrics[f"{prefix}_{name}_tp"] = int(tp[t])
        metrics[f"{prefix}_{name}_fp"] = int(fp[t])
        metrics[f"{prefix}_{name}_fn"] = int(fn[t])
        metrics[f"{prefix}_{name}_pred_n"] = int(pred_n[t])
        metrics[f"{prefix}_{name}_true_n"] = int(true_n[t])
    metrics[f"{prefix}_tp"] = int(tp.sum())
    metrics[f"{prefix}_fp"] = int(fp.sum())
    metrics[f"{prefix}_fn"] = int(fn.sum())
    metrics[f"{prefix}_pred_n"] = int(pred_n.sum())
    metrics[f"{prefix}_precision"] = float(tp.sum() / max(1, tp.sum() + fp.sum()))
    metrics[f"{prefix}_recall"] = float(tp.sum() / max(1, tp.sum() + fn.sum()))
    metrics[f"{prefix}_n"] = int(true_n.sum())
    gate = list(SET_GATE_INDICES)
    gate_tp = int(tp[gate].sum())
    gate_fp = int(fp[gate].sum())
    gate_fn = int(fn[gate].sum())
    metrics[f"{prefix}_core_tp"] = gate_tp
    metrics[f"{prefix}_core_fp"] = gate_fp
    metrics[f"{prefix}_core_fn"] = gate_fn
    metrics[f"{prefix}_core_pred_n"] = int(pred_n[gate].sum())
    metrics[f"{prefix}_core_n"] = int(true_n[gate].sum())
    metrics[f"{prefix}_core_precision"] = float(gate_tp / max(1, gate_tp + gate_fp))
    metrics[f"{prefix}_core_recall"] = float(gate_tp / max(1, gate_tp + gate_fn))
    for tau in SET_DIAG_THRESHOLDS:
        tp_t, fp_t, fn_t, pred_t, _true_t = _set_counts_at(
            true_type, true_cell, type_prob, pred_cell, active, defend_ok, tau
        )
        tag = f"{prefix}_tau{tau:.2f}"
        metrics[f"{tag}_precision"] = float(tp_t.sum() / max(1, tp_t.sum() + fp_t.sum()))
        metrics[f"{tag}_recall"] = float(tp_t.sum() / max(1, tp_t.sum() + fn_t.sum()))
        metrics[f"{tag}_tp"] = int(tp_t.sum())
        metrics[f"{tag}_fp"] = int(fp_t.sum())
        metrics[f"{tag}_fn"] = int(fn_t.sum())
        metrics[f"{tag}_pred_n"] = int(pred_t.sum())
        core_tag = f"{prefix}_core_tau{tau:.2f}"
        core_tp = int(tp_t[gate].sum())
        core_fp = int(fp_t[gate].sum())
        core_fn = int(fn_t[gate].sum())
        metrics[f"{core_tag}_precision"] = float(core_tp / max(1, core_tp + core_fp))
        metrics[f"{core_tag}_recall"] = float(core_tp / max(1, core_tp + core_fn))
        metrics[f"{core_tag}_tp"] = core_tp
        metrics[f"{core_tag}_fp"] = core_fp
        metrics[f"{core_tag}_fn"] = core_fn
        metrics[f"{core_tag}_pred_n"] = int(pred_t[gate].sum())
    return metrics


def axis_switch_metrics(
    acts: np.ndarray,
    prev_acts: np.ndarray,
    pred_acts: np.ndarray,
    pred_switches: np.ndarray | None = None,
) -> dict[str, Any]:
    """S3′ III：move/fire/hold 三路独立的 switch 检出与准确率（两腿共用）。"""
    out: dict[str, Any] = {}
    names = ["move", "fire", "hold"]
    for k, name in enumerate(names):
        changed = acts[:, k] != prev_acts[:, k]
        out[f"sw_{name}_rate"] = float(changed.mean())
        out[f"sw_{name}_n"] = int(changed.sum())
        if changed.any():
            out[f"sw_{name}_exact"] = float(np.mean(pred_acts[changed, k] == acts[changed, k]))
            out[f"sw_{name}_copy"] = float(np.mean(prev_acts[changed, k] == acts[changed, k]))
        if pred_switches is not None:
            # `pred_switches` 是 sigmoid 后的**概率**（0..1），必须先按阈值二值化才是
            # 预注册定义的「检出比例」。直接 mean(概率) 得到的是平均置信度，不是 detect。
            hit = pred_switches >= 0.5
            out[f"sw_{name}_detect"] = float(np.mean(hit[changed, k]))
            out[f"sw_{name}_precision"] = float(
                np.mean(hit[:, k][~changed]) if (~changed).any() else 0.0
            )
    return out


def compute_metrics(
    *,
    valid: np.ndarray,
    cells: np.ndarray,
    acts: np.ndarray,
    pred_acts: np.ndarray,
    defend_count: np.ndarray,
    defend_cell: np.ndarray,
    shoot_hit: np.ndarray,
    shoot_slot: np.ndarray,
    shoot_inter: np.ndarray,
    shoot_spawn: np.ndarray,
    probs: np.ndarray | None,
    heat_cell: np.ndarray | None,
    slot_pred: np.ndarray | None,
    prev_acts: np.ndarray | None = None,
    pred_acts_split: np.ndarray | None = None,
    pred_switches: np.ndarray | None = None,
) -> dict[str, Any]:
    """验证集指标（**两腿共用**）：动作准确率 + AP + target hit/距离 + SHOOT/HUNT 槽位
    + set P/R（旧全 tick 与 P1d-1 口径双报）+ **S3′ ⑤ 的复制基线/transition 四桶**。

    入参全是 numpy；`probs/heat_cell` 为 None ⇒ flat 臂（只算动作指标）。
    `prev_acts` 为 None（老语料无 `prev_action`）⇒ 复制基线/四桶整块缺席，不猜。
    """
    metrics: dict[str, Any] = {}
    for k, name in enumerate(["move", "fire", "hold"]):
        metrics[f"act_{name}_acc"] = float(np.mean(pred_acts[:, k] == acts[:, k]))
    metrics["act_exact"] = float(np.mean(np.all(pred_acts[:, :3] == acts, axis=1)))
    if prev_acts is not None:
        metrics.update(axis_switch_metrics(acts, prev_acts, pred_acts, pred_switches))
    if pred_acts_split is not None:
        metrics["act_exact_split"] = float(np.mean(np.all(pred_acts_split[:, :3] == acts, axis=1)))
    if prev_acts is not None:
        # ---- S3′ ⑤：复制基线 + 只在决策点上看准确率 + 四个 transition 桶 ----
        # 复制基线 = 零参数「照抄上一拍」，act_exact 必须与它比才有意义（§251）。
        metrics["copy_exact"] = float(np.mean(np.all(prev_acts[:, :3] == acts, axis=1)))
        changed = np.any(acts != prev_acts, axis=1)
        metrics["switch_rate"] = float(changed.mean())
        metrics["switch_n"] = int(changed.sum())
        ref = pred_acts_split if pred_acts_split is not None else pred_acts
        if changed.any():
            metrics["switch_exact"] = float(np.mean(np.all(ref[changed] == acts[changed], axis=1)))
        buckets = {
            "fire_on": (acts[:, 1] > 0) & (prev_acts[:, 1] == 0),
            "fire_off": (acts[:, 1] == 0) & (prev_acts[:, 1] > 0),
            "hold_on": (acts[:, 2] == 1) & (prev_acts[:, 2] == 0),
            "hold_off": (acts[:, 2] == 0) & (prev_acts[:, 2] == 1),
        }
        for name, m in buckets.items():
            # `_n` 恒落（0 也要报，否则「没样本」与「键缺失」分不清）；空桶不报 acc/detect。
            metrics[f"bucket_{name}_n"] = int(m.sum())
            if not m.any():
                continue
            metrics[f"bucket_{name}_acc"] = float(np.mean(np.all(ref[m] == acts[m], axis=1)))
            # 检出率：这些拍里模型有没有「动」（不要求动对，只要求没照抄）
            metrics[f"bucket_{name}_detect"] = float(
                np.mean(np.any(ref[m] != prev_acts[m], axis=1))
            )
    # 按标签类拆动作准确率：一个 sample 可属于多个类，各类独立统计。
    valid_types = valid[:, 1 : 1 + TYPE_DIM].astype(np.int64)
    for t, name in enumerate(TYPE_NAMES):
        m = valid_types[:, t] == 1
        if not m.any():
            continue
        metrics[f"act_move_acc_{name}"] = float(np.mean(pred_acts[m, 0] == acts[m, 0]))
        metrics[f"act_fire_acc_{name}"] = float(np.mean(pred_acts[m, 1] == acts[m, 1]))
        metrics[f"act_hold_acc_{name}"] = float(np.mean(pred_acts[m, 2] == acts[m, 2]))
        metrics[f"act_n_{name}"] = int(m.sum())
    if probs is None or heat_cell is None:
        return metrics
    true_type = valid[:, 1 : 1 + TYPE_DIM].astype(np.int64)  # [N,7]
    true_cell = cells[:, 1 : 1 + TYPE_DIM].astype(np.int64)  # [N,7]
    for t in range(TYPE_DIM):
        metrics[f"AP_{TYPE_NAMES[t]}"] = average_precision(probs[:, t], true_type[:, t])
    # target hit / distance per true type
    hit_num = 0
    dist_sum = 0.0
    dists: list[int] = []
    for t in range(TYPE_DIM):
        m = true_type[:, t] == 1
        if not m.any():
            metrics[f"hit_{TYPE_NAMES[t]}"] = float("nan")
            metrics[f"dist_{TYPE_NAMES[t]}"] = float("nan")
            continue
        pr = heat_cell[m, t]
        if t == DEFEND_IDX:
            # 任一候选命中即 hit；距离取到最近候选的曼哈顿距离。
            cnt = defend_count[m]
            cand = np.where(cnt[:, None] > 0, defend_cell[m], true_cell[m, t][:, None])
            dd = np.abs((pr // BOARD)[:, None] - cand // BOARD) + np.abs(
                (pr % BOARD)[:, None] - cand % BOARD
            )
            hit = (dd == 0).any(axis=1)
            d = dd.min(axis=1)
        else:
            tr = true_cell[m, t]
            hit = pr == tr
            d = np.abs(pr // BOARD - tr // BOARD) + np.abs(pr % BOARD - tr % BOARD)
        hit_num += int(hit.sum())
        dist_sum += float(d.sum())
        dists.extend(d.tolist())
        metrics[f"hit_{TYPE_NAMES[t]}"] = float(hit.mean())
        metrics[f"dist_{TYPE_NAMES[t]}"] = float(d.mean())
    metrics["target_hit1"] = float(hit_num / max(1, int(true_type.sum())))
    metrics["target_dist_mean"] = float(dist_sum / max(1, int(true_type.sum())))
    metrics["target_dist_median"] = float(np.median(dists)) if dists else float("nan")
    # ---- SHOOT/HUNT 实体选择 + 规则拦截点解码（新目标头）----
    if slot_pred is not None:
        vs = shoot_slot < ENEMY_SLOTS
        has_shoot = true_type[:, SHOOT_IDX] == 1
        has_hunt = true_type[:, HUNT_IDX] == 1
        has_target = has_shoot | has_hunt
        label_cell = np.where(has_shoot, true_cell[:, SHOOT_IDX], true_cell[:, HUNT_IDX])
        pred_slot = np.clip(slot_pred, 0, ENEMY_SLOTS - 1)
        decoded = shoot_inter[np.arange(len(shoot_slot)), pred_slot]
        # 组合目标：有拦截点用 slot 解码，否则回退 heat 头（可比 heat 全量口径）。
        heat_pick = heat_cell[np.arange(len(shoot_slot)), np.where(has_shoot, SHOOT_IDX, HUNT_IDX)]
        combined = np.where(decoded != EMPTY_CELL, decoded, heat_pick)
        if vs.any():
            metrics["slot_acc"] = float((slot_pred[vs] == shoot_slot[vs]).mean())
            metrics["slot_n"] = int(vs.sum())
            for flag, tag in ((1, "hit"), (0, "fallback")):
                m_acc = vs & (shoot_hit == flag)
                if m_acc.any():
                    metrics[f"slot_acc_{tag}"] = float(
                        (slot_pred[m_acc] == shoot_slot[m_acc]).mean()
                    )
                    metrics[f"slot_n_{tag}"] = int(m_acc.sum())
            ok = vs & (decoded != EMPTY_CELL) & has_target
            if ok.any():
                dd = np.abs(decoded[ok] // BOARD - label_cell[ok] // BOARD) + np.abs(
                    decoded[ok] % BOARD - label_cell[ok] % BOARD
                )
                metrics["slot_decode_hit1"] = float((dd == 0).mean())
                metrics["slot_decode_near1"] = float((dd <= 1).mean())
                metrics["slot_decode_dist"] = float(dd.mean())
                metrics["slot_decode_n"] = int(ok.sum())
        for flag, tag in ((1, "hit"), (0, "fallback")):
            m2 = has_target & (shoot_hit == flag)
            if m2.any():
                d2 = np.abs(combined[m2] // BOARD - label_cell[m2] // BOARD) + np.abs(
                    combined[m2] % BOARD - label_cell[m2] % BOARD
                )
                metrics[f"slot_combined_hit1_{tag}"] = float((d2 == 0).mean())
                metrics[f"slot_combined_near1_{tag}"] = float((d2 <= 1).mean())
                metrics[f"slot_combined_n_{tag}"] = int(m2.sum())
        if has_target.any():
            d3 = np.abs(combined[has_target] // BOARD - label_cell[has_target] // BOARD) + np.abs(
                combined[has_target] % BOARD - label_cell[has_target] % BOARD
            )
            metrics["slot_combined_hit1"] = float((d3 == 0).mean())
        # ---- 开火帧（子弹出生拍）专用指标 ----
        sp = shoot_spawn == 1
        for t, name in ((SHOOT_IDX, "SHOOT"), (HUNT_IDX, "HUNT")):
            base_m = (true_type[:, t] == 1) & sp
            if base_m.any():
                pr = heat_cell[base_m, t]
                tr = true_cell[base_m, t]
                d = np.abs(pr // BOARD - tr // BOARD) + np.abs(pr % BOARD - tr % BOARD)
                metrics[f"spawn_hit_{name}"] = float((d == 0).mean())
                metrics[f"spawn_dist_{name}"] = float(d.mean())
                metrics[f"spawn_n_{name}"] = int(base_m.sum())
            for flag, tag in ((1, "hit"), (0, "fallback")):
                m3 = base_m & (shoot_hit == flag)
                if m3.any():
                    pr = heat_cell[m3, t]
                    tr = true_cell[m3, t]
                    d = np.abs(pr // BOARD - tr // BOARD) + np.abs(pr % BOARD - tr % BOARD)
                    metrics[f"spawn_hit_{name}_{tag}"] = float((d == 0).mean())
                    metrics[f"spawn_n_{name}_{tag}"] = int(m3.sum())
        sp_slot = sp & vs
        if sp_slot.any():
            metrics["spawn_slot_acc"] = float((slot_pred[sp_slot] == shoot_slot[sp_slot]).mean())
            metrics["spawn_slot_n"] = int(sp_slot.sum())
            for flag, tag in ((1, "hit"), (0, "fallback")):
                m4 = sp_slot & (shoot_hit == flag)
                if m4.any():
                    metrics[f"spawn_slot_acc_{tag}"] = float(
                        (slot_pred[m4] == shoot_slot[m4]).mean()
                    )
                    metrics[f"spawn_slot_n_{tag}"] = int(m4.sum())
            ok_sp = sp_slot & (decoded != EMPTY_CELL) & has_target
            if ok_sp.any():
                d5 = np.abs(decoded[ok_sp] // BOARD - label_cell[ok_sp] // BOARD) + np.abs(
                    decoded[ok_sp] % BOARD - label_cell[ok_sp] % BOARD
                )
                metrics["spawn_slot_decode_hit1"] = float((d5 == 0).mean())
                metrics["spawn_slot_decode_near1"] = float((d5 <= 1).mean())
                metrics["spawn_slot_decode_dist"] = float(d5.mean())
                metrics["spawn_slot_decode_n"] = int(ok_sp.sum())
                for flag, tag in ((1, "hit"), (0, "fallback")):
                    m6 = ok_sp & (shoot_hit == flag)
                    if m6.any():
                        d6 = np.abs(decoded[m6] // BOARD - label_cell[m6] // BOARD) + np.abs(
                            decoded[m6] % BOARD - label_cell[m6] % BOARD
                        )
                        metrics[f"spawn_slot_decode_hit1_{tag}"] = float((d6 == 0).mean())
            ok_comb = sp & has_target
            if ok_comb.any():
                d7 = np.abs(combined[ok_comb] // BOARD - label_cell[ok_comb] // BOARD) + np.abs(
                    combined[ok_comb] % BOARD - label_cell[ok_comb] % BOARD
                )
                metrics["spawn_combined_hit1"] = float((d7 == 0).mean())
                for flag, tag in ((1, "hit"), (0, "fallback")):
                    m8 = ok_comb & (shoot_hit == flag)
                    if m8.any():
                        d8 = np.abs(combined[m8] // BOARD - label_cell[m8] // BOARD) + np.abs(
                            combined[m8] % BOARD - label_cell[m8] % BOARD
                        )
                        metrics[f"spawn_combined_hit1_{tag}"] = float((d8 == 0).mean())
                        metrics[f"spawn_combined_n_{tag}"] = int(m8.sum())
            # 预注册门用：按 SHOOT/HUNT 分开的开火帧 slot-combined 命中。
            for t, name in ((SHOOT_IDX, "SHOOT"), (HUNT_IDX, "HUNT")):
                mc = sp & (true_type[:, t] == 1)
                if mc.any():
                    dc = np.abs(combined[mc] // BOARD - true_cell[mc, t] // BOARD) + np.abs(
                        combined[mc] % BOARD - true_cell[mc, t] % BOARD
                    )
                    metrics[f"spawn_combined_hit1_{name}"] = float((dc == 0).mean())
                    metrics[f"spawn_combined_dist_{name}"] = float(dc.mean())
                    metrics[f"spawn_combined_dist_median_{name}"] = float(np.median(dc))
                    metrics[f"spawn_combined_n_{name}"] = int(mc.sum())
                    for flag, tag in ((1, "hit"), (0, "fallback")):
                        m9 = mc & (shoot_hit == flag)
                        if m9.any():
                            d9 = np.abs(combined[m9] // BOARD - true_cell[m9, t] // BOARD) + np.abs(
                                combined[m9] % BOARD - true_cell[m9, t] % BOARD
                            )
                            metrics[f"spawn_combined_hit1_{name}_{tag}"] = float((d9 == 0).mean())
                            metrics[f"spawn_combined_n_{name}_{tag}"] = int(m9.sum())
    # ---- 真命中 vs 未命中回退：heat 指标拆分 ----
    for t, name in ((SHOOT_IDX, "SHOOT"), (HUNT_IDX, "HUNT")):
        base_m = true_type[:, t] == 1
        for flag, tag in ((1, "hit"), (0, "fallback")):
            m = base_m & (shoot_hit == flag)
            if not m.any():
                continue
            pr = heat_cell[m, t]
            tr = true_cell[m, t]
            d = np.abs(pr // BOARD - tr // BOARD) + np.abs(pr % BOARD - tr % BOARD)
            metrics[f"hit_{name}_{tag}"] = float((d == 0).mean())
            metrics[f"dist_{name}_{tag}"] = float(d.mean())
            metrics[f"n_{name}_{tag}"] = int(m.sum())
    # set P/R：旧全 tick 口径保留作历史；P1d-1 口径让 SHOOT/HUNT 只在开火帧入集合，
    # 预测格用 slot-combined（与 target 门同口径）。
    pred_type = (probs > 0.5).astype(np.int64)
    metrics.update(
        compute_set_metrics(
            true_type,
            true_cell,
            pred_type,
            heat_cell,
            defend_count,
            defend_cell,
            shoot_spawn,
            spawn_only_shoot_hunt=False,
            prefix="set",
        )
    )
    pred_cell_p1d = heat_cell.copy()
    if slot_pred is not None:
        slot_cell = shoot_inter[
            np.arange(shoot_spawn.shape[0]), np.clip(slot_pred, 0, ENEMY_SLOTS - 1)
        ]
        for t in (SHOOT_IDX, HUNT_IDX):
            pred_cell_p1d[:, t] = np.where(slot_cell != EMPTY_CELL, slot_cell, heat_cell[:, t])
    metrics.update(
        compute_set_metrics(
            true_type,
            true_cell,
            pred_type,
            pred_cell_p1d,
            defend_count,
            defend_cell,
            shoot_spawn,
            spawn_only_shoot_hunt=True,
            prefix="set_p1d",
        )
    )
    metrics.update(
        compute_set_diagnostics(
            true_type,
            true_cell,
            probs,
            pred_cell_p1d,
            defend_count,
            defend_cell,
            shoot_spawn,
            spawn_only_shoot_hunt=True,
            prefix="set_p1d",
        )
    )
    return metrics


def dump_report(out: Path, report: dict[str, Any]) -> None:
    """原子写 `report.json`（半截报告比没有更糟：读取方会把它当完整结果）。"""
    out.mkdir(parents=True, exist_ok=True)
    p = out / "report.json"
    tmp = p.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, p)


def summarize(results: list[dict[str, Any]]) -> dict[str, float]:
    """逐指标跨折均值/标准差（跳过 NaN；NaN 表示该折无支撑样本）。"""
    # 键取所有折的并集：开局段聚焦语料里某些 goal 类在某折根本没有样本，
    # 只看 results[0] 会让「析取式缺键」在折 1 上 KeyError。
    keys = sorted({k for r in results for k in r["val"]})
    summary: dict[str, float] = {}
    for key in keys:
        vals = [
            r["val"][key]
            for r in results
            if key in r["val"]
            and not (isinstance(r["val"][key], float) and np.isnan(r["val"][key]))
        ]
        if vals:
            summary[key] = float(np.mean(vals))
            summary[f"{key}_std"] = float(np.std(vals))
    return summary
