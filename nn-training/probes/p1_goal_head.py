"""
p1_goal_head.py — P1：4-slot goal-set 可预测性 / 表示容量探针（CPU 监督）。

口径（plan/spatial-goal-set-policy.plan.md §5.2）：
  * 输入：tmp/goal-labels/{obs,scalars,goal_*.npy} + goals.jsonl；
  * canonical 排序后逐槽 CE；type 7 + target 629（625 cell + 4 entity slot）；
  * unknown/invalid 只 mask，不当作 NONE/负样本；NONE 空槽参与 type CE；
  * 按局 grouped 5 折 + 按关分层；train/holdout 拟合差；GAP vs U-Net 两臂；
  * 输出 tmp/p1/report.{json,md}。

用法（经 launch CLI）：
  bun dashboard/src/launch/cli.ts --script probes/p1_goal_head.py -- \
      --data tmp/goal-labels --out tmp/p1 --folds 5 --epochs 12 --batch 128
"""
from __future__ import annotations

import argparse
import json
import math
import os
import random
import time
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from torch.utils.data import DataLoader, Dataset

GOAL_SLOTS = 4
GOAL_NONE = 0
GOAL_DEFEND = 1
GOAL_ATTACK = 2
GOAL_PICKUP = 3
GOAL_CARVE = 4
GOAL_NAVIGATE = 5
GOAL_HOLD = 6
TYPE_DIM = 7
CELL_DIM = 625
ENTITY_DIM = 4
TARGET_DIM = CELL_DIM + ENTITY_DIM  # 629
SPATIAL_TYPES = {GOAL_DEFEND, GOAL_PICKUP, GOAL_CARVE, GOAL_NAVIGATE}
TYPE_NAMES = ["NONE", "DEFEND", "ATTACK", "PICKUP", "CARVE", "NAVIGATE", "HOLD"]


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser()
    p.add_argument("--data", default="tmp/goal-labels")
    p.add_argument("--out", default="tmp/p1")
    p.add_argument("--folds", type=int, default=5)
    p.add_argument("--epochs", type=int, default=12)
    p.add_argument("--batch", type=int, default=128)
    p.add_argument("--lr", type=float, default=1e-3)
    p.add_argument("--weight-decay", type=float, default=1e-4)
    p.add_argument("--dropout", type=float, default=0.1)
    p.add_argument("--patience", type=int, default=3)
    p.add_argument("--arms", default="unet,gap")
    p.add_argument("--limit", type=int, default=0, help="debug only: use first N decisions")
    p.add_argument("--stride", type=int, default=1, help="subsample every Nth decision (compute reduction)")
    p.add_argument("--bootstrap", type=int, default=200)
    p.add_argument("--seed", type=int, default=20261206)
    return p.parse_args()


def set_seed(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    torch.set_num_threads(min(8, os.cpu_count() or 4))


class GoalDataset(Dataset):
    def __init__(
        self,
        obs: np.ndarray,
        scalars: np.ndarray,
        gtype: np.ndarray,
        gkind: np.ndarray,
        gcell: np.ndarray,
        gslot: np.ndarray,
        gvalid: np.ndarray,
        indices: np.ndarray,
    ) -> None:
        self.obs = obs
        self.scalars = scalars
        self.gtype = gtype
        self.gkind = gkind
        self.gcell = gcell
        self.gslot = gslot
        self.gvalid = gvalid
        self.indices = indices

    def __len__(self) -> int:
        return int(self.indices.shape[0])

    def __getitem__(self, index: int) -> tuple[torch.Tensor, ...]:
        j = int(self.indices[index])
        x = torch.from_numpy(np.array(self.obs[j], dtype=np.float32, copy=True) / 255.0)
        s = torch.from_numpy(np.array(self.scalars[j], dtype=np.float32, copy=True))
        t = torch.from_numpy(self.gtype[j].astype(np.int64))
        k = torch.from_numpy(self.gkind[j].astype(np.int64))
        c = torch.from_numpy(self.gcell[j].astype(np.int64))
        sl = torch.from_numpy(self.gslot[j].astype(np.int64))
        v = torch.from_numpy(self.gvalid[j].astype(np.int64))
        return x, s, t, k, c, sl, v, torch.tensor(j, dtype=torch.long)


def target_class_of(kind: np.ndarray, cell: np.ndarray, slot: np.ndarray) -> np.ndarray:
    out = np.zeros_like(cell, dtype=np.int64)
    # kind: 0 none / 1 cell / 2 entity
    cellMask = kind == 1
    entMask = kind == 2
    cellVals = cell[cellMask].astype(np.int64)
    out[cellMask] = np.clip(cellVals, 0, CELL_DIM - 1)
    entSlot = slot[entMask].astype(np.int64)
    out[entMask] = CELL_DIM + np.clip(entSlot - 1, 0, ENTITY_DIM - 1)
    return out


def type_mask_of(gtype: np.ndarray, gvalid: np.ndarray) -> np.ndarray:
    # NONE 空槽参与 type CE；非 NONE 但 invalid/unknown 只 mask。
    return (gtype == GOAL_NONE) | (gvalid == 1)


def target_mask_of(gtype: np.ndarray, gkind: np.ndarray, gvalid: np.ndarray) -> np.ndarray:
    # gcell 的合法性在 target_class_of 中 clamp；这里只要求 kind/valid，避免 unknown 进入 CE。
    return (gtype != GOAL_NONE) & (gvalid == 1) & (gkind != 0)


class GapTrunk(nn.Module):
    def __init__(self, dropout: float) -> None:
        super().__init__()
        self.conv1 = nn.Conv2d(17, 32, 3, padding=1)
        self.conv2 = nn.Conv2d(32, 48, 3, padding=1)
        self.conv3 = nn.Conv2d(48, 64, 3, padding=1)
        self.fc = nn.Sequential(
            nn.Linear(64 + 46, 128),
            nn.ReLU(inplace=True),
            nn.Dropout(dropout),
        )
        self.out = 128
        self.spatial_ch = 64

    def forward(self, obs: torch.Tensor, scalars: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        x = F.relu(self.conv1(obs))
        x = F.relu(self.conv2(x))
        x = F.relu(self.conv3(x))
        pooled = x.mean(dim=(2, 3))
        return self.fc(torch.cat([pooled, scalars], dim=1)), x


class UNetTrunk(nn.Module):
    def __init__(self, dropout: float) -> None:
        super().__init__()
        self.enc0 = nn.Conv2d(17, 24, 3, padding=1)
        self.enc1 = nn.Conv2d(24, 48, 4, stride=2, padding=1)
        self.enc2 = nn.Conv2d(48, 64, 4, stride=2, padding=1)
        self.up1 = nn.Conv2d(64 + 48, 48, 3, padding=1)
        self.up2 = nn.Conv2d(48 + 24, 24, 3, padding=1)
        self.fc = nn.Sequential(
            nn.Linear(24 + 46, 128),
            nn.ReLU(inplace=True),
            nn.Dropout(dropout),
        )
        self.out = 128
        self.spatial_ch = 24

    def forward(self, obs: torch.Tensor, scalars: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        e0 = F.relu(self.enc0(obs))
        e1 = F.relu(self.enc1(e0))
        e2 = F.relu(self.enc2(e1))
        u1 = F.interpolate(e2, size=e1.shape[-2:], mode="bilinear", align_corners=False)
        u1 = F.relu(self.up1(torch.cat([u1, e1], dim=1)))
        u2 = F.interpolate(u1, size=e0.shape[-2:], mode="bilinear", align_corners=False)
        u2 = F.relu(self.up2(torch.cat([u2, e0], dim=1)))
        pooled = u2.mean(dim=(2, 3))
        return self.fc(torch.cat([pooled, scalars], dim=1)), u2


class GoalHead(nn.Module):
    def __init__(self, context_dim: int, dropout: float) -> None:
        super().__init__()
        self.slot = nn.Embedding(GOAL_SLOTS, 8)
        self.prev_type = nn.Embedding(TYPE_DIM + 1, 8)  # +1 = start
        self.prev_target = nn.Embedding(TARGET_DIM + 1, 8)  # +1 = none/start
        self.mlp = nn.Sequential(
            nn.Linear(context_dim + 24, 128),
            nn.ReLU(inplace=True),
            nn.Dropout(dropout),
            nn.Linear(128, 128),
            nn.ReLU(inplace=True),
        )
        self.type_head = nn.Linear(128, TYPE_DIM)
        self.target_head = nn.Linear(128, TARGET_DIM)

    def forward(
        self,
        ctx: torch.Tensor,
        prev_type: torch.Tensor,
        prev_target: torch.Tensor,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        b = ctx.shape[0]
        type_logits: list[torch.Tensor] = []
        target_logits: list[torch.Tensor] = []
        for s in range(GOAL_SLOTS):
            slot = self.slot.weight[s].unsqueeze(0).expand(b, -1)
            pt = self.prev_type(prev_type[:, s])
            pg = self.prev_target(prev_target[:, s])
            h = self.mlp(torch.cat([ctx, slot, pt, pg], dim=1))
            type_logits.append(self.type_head(h))
            target_logits.append(self.target_head(h))
        return torch.stack(type_logits, dim=1), torch.stack(target_logits, dim=1)


class P1Net(nn.Module):
    def __init__(self, arm: str, dropout: float) -> None:
        super().__init__()
        self.trunk = UNetTrunk(dropout) if arm == "unet" else GapTrunk(dropout)
        self.head = GoalHead(self.trunk.out, dropout)

    def forward(
        self,
        obs: torch.Tensor,
        scalars: torch.Tensor,
        prev_type: torch.Tensor,
        prev_target: torch.Tensor,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        ctx, _ = self.trunk(obs, scalars)
        return self.head(ctx, prev_type, prev_target)


@dataclass
class Labels:
    gtype: np.ndarray
    gkind: np.ndarray
    gcell: np.ndarray
    gslot: np.ndarray
    gvalid: np.ndarray
    target: np.ndarray
    type_mask: np.ndarray
    target_mask: np.ndarray
    prev_type: np.ndarray
    prev_target: np.ndarray


def make_labels(
    gtype: np.ndarray,
    gkind: np.ndarray,
    gcell: np.ndarray,
    gslot: np.ndarray,
    gvalid: np.ndarray,
) -> Labels:
    target = target_class_of(gkind, gcell, gslot)
    type_mask = type_mask_of(gtype, gvalid)
    target_mask = target_mask_of(gtype, gkind, gvalid)
    n = gtype.shape[0]
    prev_type = np.full((n, GOAL_SLOTS), TYPE_DIM, dtype=np.int64)  # start
    prev_target = np.full((n, GOAL_SLOTS), TARGET_DIM, dtype=np.int64)
    for s in range(1, GOAL_SLOTS):
        prev_type[:, s] = np.where(type_mask[:, s - 1], gtype[:, s - 1], GOAL_NONE)
        prev_target[:, s] = np.where(target_mask[:, s - 1], target[:, s - 1], TARGET_DIM)
    return Labels(gtype, gkind, gcell, gslot, gvalid, target, type_mask, target_mask, prev_type, prev_target)


def target_logits_mask(type_logits: torch.Tensor) -> torch.Tensor:
    # type [B,4]; spatial -> cell 0..624; ATTACK -> entity 625..628; NONE/HOLD -> none.
    t = type_logits.argmax(dim=-1)  # [B,4]
    b, s = t.shape
    mask = torch.zeros((b * s, TARGET_DIM), dtype=torch.bool, device=t.device)
    flat = t.reshape(-1)
    cell = (flat == GOAL_DEFEND) | (flat == GOAL_PICKUP) | (flat == GOAL_CARVE) | (flat == GOAL_NAVIGATE)
    ent = flat == GOAL_ATTACK
    mask[cell, :CELL_DIM] = True
    mask[ent, CELL_DIM:] = True
    return mask.reshape(b, s, TARGET_DIM)


def loss_of(
    type_logits: torch.Tensor,
    target_logits: torch.Tensor,
    labels: Labels,
    idx: torch.Tensor,
    type_weight: torch.Tensor,
) -> tuple[torch.Tensor, torch.Tensor]:
    gt = torch.from_numpy(labels.gtype[idx]).long()
    gm = torch.from_numpy(labels.type_mask[idx]).bool()
    gtar = torch.from_numpy(labels.target[idx]).long()
    gtm = torch.from_numpy(labels.target_mask[idx]).bool()
    tloss = F.cross_entropy(
        type_logits.reshape(-1, TYPE_DIM),
        gt.reshape(-1),
        weight=type_weight,
        reduction="none",
    ).reshape(gt.shape)
    tloss = tloss[gm].mean() if gm.any() else tloss.sum() * 0
    if gtm.any():
        target_loss = F.cross_entropy(
            target_logits.reshape(-1, TARGET_DIM),
            gtar.reshape(-1),
            reduction="none",
        ).reshape(gtar.shape)
        target_loss = target_loss[gtm].mean()
    else:
        target_loss = type_logits.sum() * 0
    return tloss, target_loss


def class_weights(gtype: np.ndarray, type_mask: np.ndarray) -> torch.Tensor:
    counts = np.zeros(TYPE_DIM, dtype=np.float64)
    for t in range(TYPE_DIM):
        counts[t] = np.sum((gtype == t) & type_mask)
    counts = np.maximum(counts, 1.0)
    w = 1.0 / np.sqrt(counts)
    w = w / w.mean()
    return torch.tensor(w, dtype=torch.float32)


def average_precision(scores: np.ndarray, labels: np.ndarray) -> float:
    pos = labels.sum()
    if pos <= 0:
        return float("nan")
    order = np.argsort(-scores)
    y = labels[order]
    tp = np.cumsum(y)
    precision = tp / np.arange(1, len(y) + 1)
    return float(np.sum(precision * y) / pos)


def exact_sets(
    model: P1Net,
    loader: DataLoader,
    labels: Labels,
    device: torch.device,
) -> tuple[float, int]:
    """Batched free-running exact-set match for decisions with >=2 true goals."""
    model.eval()
    exact_num = 0
    exact_den = 0
    with torch.no_grad():
        for x, s, _gt, _gk, _gc, _gsl, _gv, idx_t in loader:
            x = x.to(device)
            s = s.to(device)
            b = x.shape[0]
            prev_t = torch.full((b, GOAL_SLOTS), TYPE_DIM, dtype=torch.long, device=device)
            prev_g = torch.full((b, GOAL_SLOTS), TARGET_DIM, dtype=torch.long, device=device)
            pred_t = torch.zeros((b, GOAL_SLOTS), dtype=torch.long, device=device)
            pred_g = torch.zeros((b, GOAL_SLOTS), dtype=torch.long, device=device)
            for sl in range(GOAL_SLOTS):
                tl, gal = model(x, s, prev_t, prev_g)
                pt = tl.argmax(dim=-1)
                tmask = target_logits_mask(tl)
                pg = gal.masked_fill(~tmask, -1e9).argmax(dim=-1)
                pred_t[:, sl] = pt[:, sl]
                pred_g[:, sl] = pg[:, sl]
                prev_t[:, sl] = pt[:, sl]
                prev_g[:, sl] = torch.where(
                    pt[:, sl] != GOAL_NONE,
                    pg[:, sl],
                    torch.full_like(pg[:, sl], TARGET_DIM),
                )
            idx = idx_t.numpy()
            for i in range(b):
                j = int(idx[i])
                true_set = set()
                for sl in range(GOAL_SLOTS):
                    if labels.type_mask[j, sl] and labels.gtype[j, sl] != GOAL_NONE:
                        true_set.add((int(labels.gtype[j, sl]), int(labels.target[j, sl])))
                if len(true_set) < 2:
                    continue
                pred_set = {
                    (int(pred_t[i, sl].item()), int(pred_g[i, sl].item()))
                    for sl in range(GOAL_SLOTS)
                    if int(pred_t[i, sl].item()) != GOAL_NONE
                }
                exact_den += 1
                exact_num += int(pred_set == true_set)
    return exact_num / max(1, exact_den), exact_den


def eval_metrics(
    model: P1Net,
    loader: DataLoader,
    labels: Labels,
    indices: np.ndarray,
    device: torch.device,
    free_running: bool = True,
) -> dict[str, Any]:
    model.eval()
    n = len(indices)
    type_probs = np.zeros((n, GOAL_SLOTS, TYPE_DIM), dtype=np.float32)
    pred_type = np.zeros((n, GOAL_SLOTS), dtype=np.int64)
    pred_target = np.zeros((n, GOAL_SLOTS), dtype=np.int64)
    target_hit = 0
    target_total = 0
    ptr = 0
    with torch.no_grad():
        for x, s, t, k, c, sl, v, idx_t in loader:
            x = x.to(device)
            s = s.to(device)
            idx = idx_t.numpy()
            pt = torch.from_numpy(labels.prev_type[idx]).long().to(device)
            pg = torch.from_numpy(labels.prev_target[idx]).long().to(device)
            tl, gal = model(x, s, pt, pg)
            type_probs[ptr : ptr + x.shape[0]] = F.softmax(tl, dim=-1).cpu().numpy()
            pred_type[ptr : ptr + x.shape[0]] = tl.argmax(dim=-1).cpu().numpy()
            # target teacher-forced argmax with type mask
            tmask = target_logits_mask(tl)
            masked = gal.masked_fill(~tmask, -1e9)
            pred_target[ptr : ptr + x.shape[0]] = masked.argmax(dim=-1).cpu().numpy()
            gt = t.numpy()
            gk = k.numpy()
            gcell = c.numpy()
            gsl = sl.numpy()
            gv = v.numpy()
            gtar = target_class_of(gk, gcell, gsl)
            gtm = target_mask_of(gt, gk, gv)
            hit = (pred_target[ptr : ptr + x.shape[0]] == gtar) & gtm & (pred_type[ptr : ptr + x.shape[0]] == gt)
            target_hit += int(hit.sum())
            target_total += int(gtm.sum())
            ptr += x.shape[0]

    true_presence = np.zeros((n, TYPE_DIM), dtype=np.int64)
    for t in range(TYPE_DIM):
        true_presence[:, t] = np.any((labels.gtype[indices] == t) & (labels.type_mask[indices]), axis=1)
    scores = np.max(type_probs, axis=1)  # [n,7]
    metrics: dict[str, Any] = {}
    for t in range(1, TYPE_DIM):
        ap = average_precision(scores[:, t], true_presence[:, t])
        rec = float(np.mean(scores[true_presence[:, t] == 1, t] >= 0.5)) if np.any(true_presence[:, t]) else float("nan")
        metrics[f"AP_{TYPE_NAMES[t]}"] = ap
        metrics[f"recall50_{TYPE_NAMES[t]}"] = rec
    # top-1 type share among predicted non-NONE slots
    flat = pred_type.reshape(-1)
    flat = flat[flat != GOAL_NONE]
    if flat.size > 0:
        counts = np.bincount(flat, minlength=TYPE_DIM)
        metrics["top1_type_share"] = float(counts.max() / flat.size)
        metrics["top1_type"] = TYPE_NAMES[int(counts.argmax())]
    else:
        metrics["top1_type_share"] = 1.0
        metrics["top1_type"] = "NONE"
    metrics["target_acc"] = target_hit / max(1, target_total)
    metrics["target_total"] = target_total

    # free-running exact set (only decisions with >=2 true goals), batched
    if free_running:
        exact, exact_den = exact_sets(model, loader, labels, device)
        metrics["exact2"] = exact
        metrics["exact2_n"] = exact_den
    return metrics


def train_fold(
    arm: str,
    fold: int,
    train_idx: np.ndarray,
    val_idx: np.ndarray,
    obs: np.ndarray,
    scalars: np.ndarray,
    labels: Labels,
    args: argparse.Namespace,
    device: torch.device,
) -> dict[str, Any]:
    torch.manual_seed(args.seed + fold)
    train_ds = GoalDataset(obs, scalars, labels.gtype, labels.gkind, labels.gcell, labels.gslot, labels.gvalid, train_idx)
    val_ds = GoalDataset(obs, scalars, labels.gtype, labels.gkind, labels.gcell, labels.gslot, labels.gvalid, val_idx)
    train_loader = DataLoader(train_ds, batch_size=args.batch, shuffle=True, num_workers=0)
    val_loader = DataLoader(val_ds, batch_size=args.batch, shuffle=False, num_workers=0)
    model = P1Net(arm, args.dropout).to(device)
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=args.weight_decay)
    tw = class_weights(labels.gtype[train_idx], labels.type_mask[train_idx]).to(device)
    best = None
    best_state = None
    bad = 0
    history = []
    for epoch in range(1, args.epochs + 1):
        model.train()
        t0 = time.time()
        total = 0.0
        n = 0
        for x, s, _gt, _gk, _gc, _gsl, _gv, idx_t in train_loader:
            x = x.to(device)
            s = s.to(device)
            idx = idx_t.numpy()
            pt = torch.from_numpy(labels.prev_type[idx]).long().to(device)
            pg = torch.from_numpy(labels.prev_target[idx]).long().to(device)
            tl, gal = model(x, s, pt, pg)
            ltype, ltar = loss_of(tl, gal, labels, torch.from_numpy(idx).long(), tw)
            loss = ltype + ltar
            opt.zero_grad(set_to_none=True)
            loss.backward()
            opt.step()
            total += float(loss.item()) * x.shape[0]
            n += x.shape[0]
        train_loss = total / max(1, n)
        val = eval_metrics(model, val_loader, labels, val_idx, device, free_running=False)
        # early stop on AP macro + target_acc (higher better)
        aps = [v for k, v in val.items() if k.startswith("AP_") and not math.isnan(v)]
        score = (sum(aps) / len(aps) if aps else 0.0) + val.get("target_acc", 0.0)
        history.append({"epoch": epoch, "train_loss": train_loss, "val_score": score, "val": val, "sec": time.time() - t0})
        print(f"[{arm} fold{fold}] ep{epoch} loss={train_loss:.4f} val_score={score:.4f} target_acc={val.get('target_acc', 0):.3f}", flush=True)
        if best is None or score > best:
            best = score
            best_state = {k: v.detach().clone() for k, v in model.state_dict().items()}
            bad = 0
        else:
            bad += 1
            if bad >= args.patience:
                break
    if best_state is not None:
        model.load_state_dict(best_state)
    val_metrics = eval_metrics(model, val_loader, labels, val_idx, device, free_running=True)
    sub_idx = train_idx[: min(len(train_idx), 4096)]
    train_sub_ds = GoalDataset(obs, scalars, labels.gtype, labels.gkind, labels.gcell, labels.gslot, labels.gvalid, sub_idx)
    train_metrics = eval_metrics(
        model,
        DataLoader(train_sub_ds, batch_size=args.batch, shuffle=False, num_workers=0),
        labels,
        sub_idx,
        device,
        free_running=False,
    )
    return {"arm": arm, "fold": fold, "history": history, "val": val_metrics, "train_subset": train_metrics}


def make_folds(goals: list[dict[str, Any]], folds: int) -> tuple[np.ndarray, list[np.ndarray]]:
    game_stage: dict[int, int] = {}
    game_count: dict[int, int] = defaultdict(int)
    for g in goals:
        game = int(g["game"])
        game_stage[game] = int(g["stage"])
        game_count[game] += 1
    by_stage: dict[int, list[int]] = defaultdict(list)
    for game, stage in game_stage.items():
        by_stage[stage].append(game)
    # Greedy balanced grouped split: keep every stage spread across folds, balance decision counts.
    fold_counts = [0] * folds
    fold_games = [0] * folds
    fold_of_game: dict[int, int] = {}
    for stage in sorted(by_stage):
        for game in sorted(by_stage[stage], key=lambda x: (-game_count[x], x)):
            k = min(range(folds), key=lambda j: (fold_counts[j], fold_games[j], j))
            fold_of_game[game] = k
            fold_counts[k] += game_count[game]
            fold_games[k] += 1
    n = len(goals)
    decision_fold = np.zeros(n, dtype=np.int64)
    game_arr = np.array([int(g["game"]) for g in goals], dtype=np.int64)
    for i, game in enumerate(game_arr):
        decision_fold[i] = fold_of_game[int(game)]
    return game_arr, [np.where(decision_fold == k)[0] for k in range(folds)]


def bootstrap_ci(
    scores_by_type: np.ndarray,
    presence: np.ndarray,
    exact: np.ndarray,
    game_ids: np.ndarray,
    n_boot: int,
    seed: int,
) -> dict[str, Any]:
    rng = np.random.default_rng(seed)
    games = np.unique(game_ids)
    idx_by_game = {int(g): np.where(game_ids == g)[0] for g in games}
    ap_samples: dict[str, list[float]] = {TYPE_NAMES[t]: [] for t in range(1, TYPE_DIM)}
    for _ in range(n_boot):
        pick = rng.choice(games, size=len(games), replace=True)
        idx = np.concatenate([idx_by_game[int(g)] for g in pick])
        for t in range(1, TYPE_DIM):
            ap_samples[TYPE_NAMES[t]].append(average_precision(scores_by_type[idx, t], presence[idx, t]))
        if exact.size > 0:
            # exact is per decision with >=2 goals; use same game ids subset
            pass
    out: dict[str, Any] = {}
    for t in range(1, TYPE_DIM):
        arr = np.array([x for x in ap_samples[TYPE_NAMES[t]] if not math.isnan(x)], dtype=np.float64)
        if arr.size:
            out[f"AP_{TYPE_NAMES[t]}_ci95"] = [float(np.percentile(arr, 2.5)), float(np.percentile(arr, 97.5))]
    return out


def main() -> None:
    args = parse_args()
    repo_root = Path(__file__).resolve().parents[2]
    data_dir = Path(args.data)
    if not data_dir.is_absolute():
        data_dir = repo_root / data_dir
    args.data = str(data_dir)
    out_dir = Path(args.out)
    if not out_dir.is_absolute():
        out_dir = repo_root / out_dir
    args.out = str(out_dir)
    set_seed(args.seed)
    device = torch.device("cpu")
    os.makedirs(args.out, exist_ok=True)
    obs = np.load(os.path.join(args.data, "obs.npy"), mmap_mode="r")
    scalars = np.load(os.path.join(args.data, "scalars.npy"), mmap_mode="r")
    gtype = np.load(os.path.join(args.data, "goal_type.npy"))
    gkind = np.load(os.path.join(args.data, "goal_target_kind.npy"))
    gcell = np.load(os.path.join(args.data, "goal_cell.npy"))
    gslot = np.load(os.path.join(args.data, "goal_slot.npy"))
    gvalid = np.load(os.path.join(args.data, "goal_valid.npy"))
    goals: list[dict[str, Any]] = []
    with open(os.path.join(args.data, "goals.jsonl"), encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                goals.append(json.loads(line))
    n = gtype.shape[0]
    if args.limit > 0:
        n = min(n, args.limit)
        obs = obs[:n]
        scalars = scalars[:n]
        gtype, gkind, gcell, gslot, gvalid = gtype[:n], gkind[:n], gcell[:n], gslot[:n], gvalid[:n]
        goals = goals[:n]
    if args.stride > 1:
        keep = np.arange(0, n, args.stride, dtype=np.int64)
        obs = obs[keep]
        scalars = scalars[keep]
        gtype, gkind, gcell, gslot, gvalid = (
            gtype[keep],
            gkind[keep],
            gcell[keep],
            gslot[keep],
            gvalid[keep],
        )
        goals = [goals[int(i)] for i in keep]
        n = len(keep)
    labels = make_labels(gtype, gkind, gcell, gslot, gvalid)
    game_ids, fold_indices = make_folds(goals, args.folds)
    arms = [a.strip() for a in args.arms.split(",") if a.strip()]
    report: dict[str, Any] = {
        "data": args.data,
        "n": n,
        "folds": args.folds,
        "arms": arms,
        "config": vars(args),
        "folds_detail": [],
        "summary": {},
    }
    for arm in arms:
        arm_results = []
        for k, val_idx in enumerate(fold_indices):
            train_idx = np.concatenate([fold_indices[j] for j in range(args.folds) if j != k])
            print(f"[{arm}] fold {k}: train={len(train_idx)} val={len(val_idx)}", flush=True)
            res = train_fold(arm, k, train_idx, val_idx, obs, scalars, labels, args, device)
            arm_results.append(res)
            report["folds_detail"].append(res)
            # save checkpoint
            # (state is inside train_fold; keep report only for now)
        # aggregate AP/target/exact by mean
        agg: dict[str, Any] = {}
        keys = [k for k in arm_results[0]["val"] if k.startswith("AP_") or k in ("target_acc", "exact2", "top1_type_share")]
        for key in keys:
            vals = [r["val"][key] for r in arm_results if key in r["val"] and not (isinstance(r["val"][key], float) and math.isnan(r["val"][key]))]
            if vals:
                agg[key] = float(np.mean(vals))
                agg[f"{key}_std"] = float(np.std(vals))
        # train/holdout fit gap (AP macro + target_acc)
        gap = {}
        for key in keys:
            if key in arm_results[0]["train_subset"] and key in arm_results[0]["val"]:
                tv = arm_results[0]["train_subset"][key]
                vv = arm_results[0]["val"][key]
                if isinstance(tv, float) and isinstance(vv, float) and not math.isnan(tv) and not math.isnan(vv):
                    gap[key] = tv - vv
        agg["train_holdout_gap_fold0"] = gap
        report["summary"][arm] = agg
        print(f"[{arm}] summary {json.dumps(agg, ensure_ascii=False)}", flush=True)
    with open(os.path.join(out_dir, "report.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    lines = ["# P1 goal-head probe", "", json.dumps(report["summary"], ensure_ascii=False, indent=2)]
    with open(os.path.join(out_dir, "report.md"), "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    print(json.dumps(report["summary"], ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
