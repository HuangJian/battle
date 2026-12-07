"""
p1b_goal_head.py — P1b：空间 heatmap target + slot-specific type head（P1 失败后的修正版）。

改动（相对 P1）：
  * target 不再 629-way 平铺 CE，改为每槽 26×26 heatmap（高斯软标签 + BCE）；
  * type 头改为 slot-specific，取消共享头/自回归，直接测“槽位先验”能否阻止 ATTACK 坍缩；
  * 指标保留 AP/top1，新增 target hit@1、target 距离、set precision/recall；
  * 默认全量 49k、5 折平衡 grouped CV；可 --stride 做快速信号。

用法：
  bun dashboard/src/launch/cli.ts --script probes/p1b_goal_head.py -- \
      --data tmp/goal-labels --out tmp/p1b --folds 5 --epochs 2 --arms unet
"""
from __future__ import annotations

import argparse
import json
import math
import os
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from p1_goal_head import (
    GOAL_NONE,
    GOAL_SLOTS,
    TYPE_DIM,
    TYPE_NAMES,
    GapTrunk,
    UNetTrunk,
    average_precision,
    class_weights,
    make_folds,
    set_seed,
)
from torch.utils.data import DataLoader

CELL_DIM = 625


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser()
    p.add_argument("--data", default="tmp/goal-labels")
    p.add_argument("--out", default="tmp/p1b")
    p.add_argument("--folds", type=int, default=5)
    p.add_argument("--epochs", type=int, default=2)
    p.add_argument("--batch", type=int, default=256)
    p.add_argument("--lr", type=float, default=1e-3)
    p.add_argument("--weight-decay", type=float, default=1e-4)
    p.add_argument("--dropout", type=float, default=0.1)
    p.add_argument("--patience", type=int, default=2)
    p.add_argument("--arms", default="unet")
    p.add_argument("--fold-limit", type=int, default=0, help="post-hoc diagnostic: only first N folds")
    p.add_argument("--stride", type=int, default=1)
    p.add_argument("--limit", type=int, default=0)
    p.add_argument("--seed", type=int, default=20261206)
    p.add_argument("--sigma", type=float, default=0.8)
    p.add_argument("--pos-weight", type=float, default=5.0)
    return p.parse_args()


@dataclass
class HeatLabels:
    gtype: np.ndarray
    type_mask: np.ndarray
    row: np.ndarray
    col: np.ndarray
    heat_mask: np.ndarray


def make_heat_labels(
    gtype: np.ndarray,
    gkind: np.ndarray,
    gcell: np.ndarray,
    gmatch: np.ndarray,
    gvalid: np.ndarray,
) -> HeatLabels:
    n = gtype.shape[0]
    row = np.full((n, GOAL_SLOTS), -1, dtype=np.int64)
    col = np.full((n, GOAL_SLOTS), -1, dtype=np.int64)
    heat_mask = np.zeros((n, GOAL_SLOTS), dtype=bool)
    type_mask = (gtype == GOAL_NONE) | (gvalid == 1)
    for s in range(GOAL_SLOTS):
        for i in range(n):
            if gtype[i, s] == GOAL_NONE or gvalid[i, s] != 1:
                continue
            if gkind[i, s] == 1:
                cell = int(gcell[i, s])
                if 0 <= cell < CELL_DIM:
                    row[i, s] = cell // 25
                    col[i, s] = cell % 25
                    heat_mask[i, s] = True
            elif gkind[i, s] == 2:
                cell26 = (int(gmatch[i, s]) >> 4) & 0x3FF
                if 0 <= cell26 < 26 * 26:
                    row[i, s] = cell26 // 26
                    col[i, s] = cell26 % 26
                    heat_mask[i, s] = True
    return HeatLabels(gtype, type_mask, row, col, heat_mask)


class HeatHead(nn.Module):
    def __init__(self, context_dim: int, spatial_ch: int, dropout: float) -> None:
        super().__init__()
        self.slot = nn.Embedding(GOAL_SLOTS, 8)
        self.type_heads = nn.ModuleList(
            [
                nn.Sequential(
                    nn.Linear(context_dim + 8, 128),
                    nn.ReLU(inplace=True),
                    nn.Dropout(dropout),
                    nn.Linear(128, TYPE_DIM),
                )
                for _ in range(GOAL_SLOTS)
            ]
        )
        self.heat_heads = nn.ModuleList(
            [nn.Conv2d(spatial_ch, 1, 1) for _ in range(GOAL_SLOTS)]
        )
        self.heat_bias = nn.Parameter(torch.zeros(GOAL_SLOTS, 1, 26, 26))

    def forward(self, ctx: torch.Tensor, spatial: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        b = ctx.shape[0]
        type_logits = []
        heat = []
        for s in range(GOAL_SLOTS):
            slot = self.slot.weight[s].unsqueeze(0).expand(b, -1)
            type_logits.append(self.type_heads[s](torch.cat([ctx, slot], dim=1)))
            heat.append((self.heat_heads[s](spatial) + self.heat_bias[s].unsqueeze(0)).squeeze(1))
        return torch.stack(type_logits, dim=1), torch.stack(heat, dim=1)


class P1bNet(nn.Module):
    def __init__(self, arm: str, dropout: float) -> None:
        super().__init__()
        self.trunk = UNetTrunk(dropout) if arm == "unet" else GapTrunk(dropout)
        self.head = HeatHead(self.trunk.out, self.trunk.spatial_ch, dropout)

    def forward(self, obs: torch.Tensor, scalars: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        ctx, spatial = self.trunk(obs, scalars)
        return self.head(ctx, spatial)


def gaussian_target(
    row: torch.Tensor,
    col: torch.Tensor,
    mask: torch.Tensor,
    sigma: float,
) -> torch.Tensor:
    b, s = row.shape
    yy = torch.arange(26, dtype=torch.float32, device=row.device).view(1, 1, 26, 1)
    xx = torch.arange(26, dtype=torch.float32, device=row.device).view(1, 1, 1, 26)
    rr = row.float().view(b, s, 1, 1)
    cc = col.float().view(b, s, 1, 1)
    g = torch.exp(-((yy - rr) ** 2 + (xx - cc) ** 2) / (2 * sigma * sigma))
    g = g * mask.float().view(b, s, 1, 1)
    denom = g.amax(dim=(2, 3), keepdim=True).clamp_min(1e-6)
    return g / denom


def loss_of(
    type_logits: torch.Tensor,
    heat: torch.Tensor,
    labels: HeatLabels,
    idx: np.ndarray,
    type_weight: torch.Tensor,
    sigma: float,
    pos_weight: float,
) -> tuple[torch.Tensor, torch.Tensor]:
    gt = torch.from_numpy(labels.gtype[idx]).long()
    gm = torch.from_numpy(labels.type_mask[idx]).bool()
    tloss = F.cross_entropy(
        type_logits.reshape(-1, TYPE_DIM),
        gt.reshape(-1),
        weight=type_weight,
        reduction="none",
    ).reshape(gt.shape)
    tloss = tloss[gm].mean() if gm.any() else tloss.sum() * 0
    hm = torch.from_numpy(labels.heat_mask[idx]).bool()
    if hm.any():
        target = gaussian_target(
            torch.from_numpy(labels.row[idx]),
            torch.from_numpy(labels.col[idx]),
            hm,
            sigma,
        )
        bce = F.binary_cross_entropy_with_logits(
            heat,
            target,
            reduction="none",
            pos_weight=torch.tensor(pos_weight, device=heat.device),
        )
        # mean over masked slots and all pixels
        hloss = (bce * hm.float().view(hm.shape[0], hm.shape[1], 1, 1)).sum() / (
            hm.sum().clamp_min(1) * 26 * 26
        )
    else:
        hloss = type_logits.sum() * 0
    return tloss, hloss


@torch.no_grad()
def eval_metrics(
    model: P1bNet,
    loader: DataLoader,
    labels: HeatLabels,
    device: torch.device,
) -> dict[str, Any]:
    model.eval()
    all_type_probs = []
    all_pred_type = []
    all_pred_row = []
    all_pred_col = []
    all_idx = []
    with torch.no_grad():
        for x, s, idx_t in loader:
            x = x.to(device)
            s = s.to(device)
            tl, heat = model(x, s)
            all_type_probs.append(F.softmax(tl, dim=-1).cpu().numpy())
            all_pred_type.append(tl.argmax(dim=-1).cpu().numpy())
            flat = heat.reshape(heat.shape[0], heat.shape[1], -1).argmax(dim=-1).cpu().numpy()
            all_pred_row.append(flat // 26)
            all_pred_col.append(flat % 26)
            all_idx.append(idx_t.numpy())
    type_probs = np.concatenate(all_type_probs, axis=0)
    pred_type = np.concatenate(all_pred_type, axis=0)
    pred_row = np.concatenate(all_pred_row, axis=0)
    pred_col = np.concatenate(all_pred_col, axis=0)
    idx = np.concatenate(all_idx, axis=0)
    n = idx.shape[0]

    true_presence = np.zeros((n, TYPE_DIM), dtype=np.int64)
    for t in range(TYPE_DIM):
        true_presence[:, t] = np.any((labels.gtype[idx] == t) & labels.type_mask[idx], axis=1)
    scores = np.max(type_probs, axis=1)
    metrics: dict[str, Any] = {}
    for t in range(1, TYPE_DIM):
        metrics[f"AP_{TYPE_NAMES[t]}"] = average_precision(scores[:, t], true_presence[:, t])
        if np.any(true_presence[:, t]):
            metrics[f"recall50_{TYPE_NAMES[t]}"] = float(
                np.mean(scores[true_presence[:, t] == 1, t] >= 0.5)
            )
        else:
            metrics[f"recall50_{TYPE_NAMES[t]}"] = float("nan")
    flat_t = pred_type.reshape(-1)
    flat_t = flat_t[flat_t != GOAL_NONE]
    if flat_t.size > 0:
        counts = np.bincount(flat_t, minlength=TYPE_DIM)
        metrics["top1_type_share"] = float(counts.max() / flat_t.size)
        metrics["top1_type"] = TYPE_NAMES[int(counts.argmax())]
    else:
        metrics["top1_type_share"] = 1.0
        metrics["top1_type"] = "NONE"

    # target hit / distance for correct-type slots
    target_hit = 0
    target_total = 0
    dists = []
    for i in range(n):
        j = int(idx[i])
        for s in range(GOAL_SLOTS):
            if not labels.heat_mask[j, s]:
                continue
            if pred_type[i, s] != labels.gtype[j, s]:
                continue
            target_total += 1
            d = abs(pred_row[i, s] - labels.row[j, s]) + abs(pred_col[i, s] - labels.col[j, s])
            dists.append(float(d))
            target_hit += int(pred_row[i, s] == labels.row[j, s] and pred_col[i, s] == labels.col[j, s])
    metrics["target_hit1"] = target_hit / max(1, target_total)
    metrics["target_total"] = target_total
    metrics["target_dist_mean"] = float(np.mean(dists)) if dists else float("nan")
    metrics["target_dist_median"] = float(np.median(dists)) if dists else float("nan")

    # set exact / precision / recall for decisions with >=2 true goals
    exact_num = 0
    exact_den = 0
    tp = fp = fn = 0
    for i in range(n):
        j = int(idx[i])
        true_set = set()
        for s in range(GOAL_SLOTS):
            if labels.heat_mask[j, s]:
                true_set.add((int(labels.gtype[j, s]), int(labels.row[j, s]), int(labels.col[j, s])))
        if len(true_set) < 2:
            continue
        pred_set = set()
        for s in range(GOAL_SLOTS):
            if pred_type[i, s] != GOAL_NONE:
                pred_set.add((int(pred_type[i, s]), int(pred_row[i, s]), int(pred_col[i, s])))
        exact_den += 1
        exact_num += int(pred_set == true_set)
        tp += len(pred_set & true_set)
        fp += len(pred_set - true_set)
        fn += len(true_set - pred_set)
    metrics["exact2"] = exact_num / max(1, exact_den)
    metrics["exact2_n"] = exact_den
    metrics["set_precision"] = tp / max(1, tp + fp)
    metrics["set_recall"] = tp / max(1, tp + fn)
    return metrics


def train_fold(
    arm: str,
    fold: int,
    train_idx: np.ndarray,
    val_idx: np.ndarray,
    obs: np.ndarray,
    scalars: np.ndarray,
    labels: HeatLabels,
    args: argparse.Namespace,
    device: torch.device,
) -> dict[str, Any]:
    torch.manual_seed(args.seed + fold)
    train_ds = ObsIndexDataset(obs, scalars, train_idx)
    val_ds = ObsIndexDataset(obs, scalars, val_idx)
    train_loader = DataLoader(train_ds, batch_size=args.batch, shuffle=True, num_workers=0)
    val_loader = DataLoader(val_ds, batch_size=args.batch, shuffle=False, num_workers=0)
    model = P1bNet(arm, args.dropout).to(device)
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
        for x, s, idx_t in train_loader:
            x = x.to(device)
            s = s.to(device)
            idx = idx_t.numpy()
            tl, heat = model(x, s)
            ltype, lheat = loss_of(tl, heat, labels, idx, tw, args.sigma, args.pos_weight)
            loss = ltype + lheat
            opt.zero_grad(set_to_none=True)
            loss.backward()
            opt.step()
            total += float(loss.item()) * x.shape[0]
            n += x.shape[0]
        train_loss = total / max(1, n)
        val = eval_metrics(model, val_loader, labels, device)
        aps = [v for k, v in val.items() if k.startswith("AP_") and not math.isnan(v)]
        score = (sum(aps) / len(aps) if aps else 0.0) + val.get("target_hit1", 0.0)
        history.append({"epoch": epoch, "train_loss": train_loss, "val_score": score, "val": val, "sec": time.time() - t0})
        print(
            f"[{arm} fold{fold}] ep{epoch} loss={train_loss:.4f} val={score:.4f} "
            f"top1={val.get('top1_type_share', 0):.3f} hit1={val.get('target_hit1', 0):.3f} "
            f"dist={val.get('target_dist_median', 0):.2f}",
            flush=True,
        )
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
    val_metrics = eval_metrics(model, val_loader, labels, device)
    return {"arm": arm, "fold": fold, "history": history, "val": val_metrics}


class ObsIndexDataset(torch.utils.data.Dataset):
    def __init__(self, obs: np.ndarray, scalars: np.ndarray, indices: np.ndarray) -> None:
        self.obs = obs
        self.scalars = scalars
        self.indices = indices

    def __len__(self) -> int:
        return int(self.indices.shape[0])

    def __getitem__(self, index: int) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        j = int(self.indices[index])
        x = torch.from_numpy(np.array(self.obs[j], dtype=np.float32, copy=True) / 255.0)
        s = torch.from_numpy(np.array(self.scalars[j], dtype=np.float32, copy=True))
        return x, s, torch.tensor(j, dtype=torch.long)


def main() -> None:
    args = parse_args()
    root = Path(__file__).resolve().parents[2]
    data = Path(args.data)
    if not data.is_absolute():
        data = root / data
    out = Path(args.out)
    if not out.is_absolute():
        out = root / out
    os.makedirs(out, exist_ok=True)
    set_seed(args.seed)
    device = torch.device("cpu")
    obs = np.load(data / "obs.npy", mmap_mode="r")
    scalars = np.load(data / "scalars.npy", mmap_mode="r")
    gtype = np.load(data / "goal_type.npy")
    gkind = np.load(data / "goal_target_kind.npy")
    gcell = np.load(data / "goal_cell.npy")
    gslot = np.load(data / "goal_slot.npy")
    gvalid = np.load(data / "goal_valid.npy")
    gmatch = np.load(data / "goal_match_key.npy")
    goals = []
    with open(data / "goals.jsonl", encoding="utf-8") as f:
        for line in f:
            if line.strip():
                goals.append(json.loads(line))
    n = gtype.shape[0]
    if args.limit > 0:
        n = min(n, args.limit)
        obs, scalars = obs[:n], scalars[:n]
        gtype, gkind, gcell, gslot, gvalid, gmatch = (
            gtype[:n], gkind[:n], gcell[:n], gslot[:n], gvalid[:n], gmatch[:n],
        )
        goals = goals[:n]
    if args.stride > 1:
        keep = np.arange(0, n, args.stride, dtype=np.int64)
        obs, scalars = obs[keep], scalars[keep]
        gtype, gkind, gcell, gslot, gvalid, gmatch = (
            gtype[keep], gkind[keep], gcell[keep], gslot[keep], gvalid[keep], gmatch[keep],
        )
        goals = [goals[int(i)] for i in keep]
        n = len(keep)
    labels = make_heat_labels(gtype, gkind, gcell, gmatch, gvalid)
    _, folds = make_folds(goals, args.folds)
    fold_ids = list(range(args.folds))
    if args.fold_limit > 0:
        fold_ids = fold_ids[: args.fold_limit]
    report: dict[str, Any] = {
        "data": str(data),
        "n": n,
        "folds": args.folds,
        "config": vars(args),
        "summary": {},
        "folds_detail": [],
    }
    for arm in [a.strip() for a in args.arms.split(",") if a.strip()]:
        results = []
        for k in fold_ids:
            val_idx = folds[k]
            train_idx = np.concatenate([folds[j] for j in range(args.folds) if j != k])
            print(f"[{arm}] fold {k}: train={len(train_idx)} val={len(val_idx)}", flush=True)
            res = train_fold(arm, k, train_idx, val_idx, obs, scalars, labels, args, device)
            results.append(res)
            report["folds_detail"].append(res)
        keys = [
            k for k in results[0]["val"]
            if k.startswith("AP_") or k.startswith("recall50_")
            or k in ("top1_type_share", "target_hit1", "target_dist_mean", "target_dist_median",
                     "exact2", "set_precision", "set_recall")
        ]
        summary = {}
        for key in keys:
            vals = [r["val"][key] for r in results if not (isinstance(r["val"][key], float) and math.isnan(r["val"][key]))]
            if vals:
                summary[key] = float(np.mean(vals))
                summary[f"{key}_std"] = float(np.std(vals))
        report["summary"][arm] = summary
        print(f"[{arm}] summary {json.dumps(summary, ensure_ascii=False)}", flush=True)
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    (out / "report.md").write_text(
        "# P1b heatmap goal-head\n\n" + json.dumps(report["summary"], ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print(json.dumps(report["summary"], ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
