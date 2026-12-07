"""
p1c_v2_goal_action.py — P1c：v2 标签可学性 + 动作有用性探针（CPU）。

标签：7 类多标签（PICKUP/DEFEND/NAVIGATE/FREEZE/CARVE/SHOOT/HUNT；IDLE 已移出
goal 与 v2.9 语料 schema，见 DECISIONS §2026-12-07-idle-not-goal），
每类一个 26×26 空间 target；动作：v6 [move4, fire3, hold]。

两模式：
  goal:  type BCE + heat BCE + action CE（Goal-aux）
  flat:  只用 action CE（Flat Human Action BC 对照）
同 trunk / action head；比较验证集动作准确率，判断 goal 标签是否有用。

数据：tmp/goal-corpus-v2-x104 shards（v2.9，label_valid[8]；每局 obs/scalars/
      label_valid/label_cell/action + defend_count/defend_cell 多候选；DEFEND 任一候选命中即算 hit）。
5 折按局 grouped（按关分层；同 replay seed 强制同折）；默认 U-Net，GAP 可另跑。

用法：
  bun dashboard/src/launch/cli.ts --script probes/p1c_v2_goal_action.py -- \
      --corpus tmp/goal-corpus-v2-x104 --out tmp/p1c --folds 5 --epochs 2 --modes goal,flat --arms unet
"""
from __future__ import annotations

import argparse
import json
import math
import os
import random
import time
from bisect import bisect_right
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from _common import dump_report, make_loader, resolve_device, resolve_workers

# p1_goal_head.py 是随脚本同目录分发的伴生模块；运行时由脚本目录解析
# （云机按 job code.zip 与脚本同层展开，见 remote/script_job.py）。
from p1_goal_head import (
    GapTrunk,
    UNetTrunk,
    average_precision,
    set_seed,
)
from torch.utils.data import DataLoader, Dataset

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
SHOOT_IDX = TYPE_NAMES.index("SHOOT")
HUNT_IDX = TYPE_NAMES.index("HUNT")


def parse_args() -> argparse.Namespace:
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
    p.add_argument("--pair-rng", action="store_true", help="固定 sampler/dropout RNG，跨臂配对")
    p.add_argument("--limit", type=int, default=0)
    p.add_argument(
        "--workers",
        type=int,
        default=-1,
        help="DataLoader worker 数：-1=auto（CUDA 留 1 核给主进程，CPU=0 旧行为）· 0=主进程加载",
    )
    p.add_argument("--device", default="auto",
                   help="auto（多卡自动 DataParallel / 单卡 CUDA / 否则 CPU）· cpu · cuda · cuda-dp（强制多卡）")
    p.add_argument("--seed", type=int, default=20261206)
    p.add_argument(
        "--split-seed",
        type=int,
        default=None,
        help="折划分 RNG 种子（缺省 = --seed，保持旧行为）；多训练 seed 复验时固定它",
    )
    p.add_argument("--dry-run", action="store_true", help="only print fold sizes")
    return p.parse_args()


class ShardSet:
    def __init__(self, corpus: Path, games: list[int]) -> None:
        self.games = games
        self.obs: dict[int, np.ndarray] = {}
        self.scalars: dict[int, np.ndarray] = {}
        self.valid: dict[int, np.ndarray] = {}
        self.cell: dict[int, np.ndarray] = {}
        self.action: dict[int, np.ndarray] = {}
        self.defend_count: dict[int, np.ndarray] = {}
        self.defend_cell: dict[int, np.ndarray] = {}
        self.entities: dict[int, np.ndarray] = {}
        self.entity_mask: dict[int, np.ndarray] = {}
        self.shoot_hit: dict[int, np.ndarray] = {}
        self.shoot_slot: dict[int, np.ndarray] = {}
        self.shoot_intercept: dict[int, np.ndarray] = {}
        self.shoot_spawn: dict[int, np.ndarray] = {}
        self.sizes: dict[int, int] = {}
        for g in games:
            tag = f"game{g:02d}"
            self.obs[g] = np.load(corpus / "obs" / f"{tag}.npy", mmap_mode="r")
            self.sizes[g] = int(self.obs[g].shape[0])
            self.scalars[g] = np.load(corpus / "scalars" / f"{tag}.npy", mmap_mode="r")
            self.valid[g] = np.load(corpus / "label_valid" / f"{tag}.npy")
            self.cell[g] = np.load(corpus / "label_cell" / f"{tag}.npy")
            self.action[g] = np.load(corpus / "action" / f"{tag}.npy")
            dc_path = corpus / "defend_count" / f"{tag}.npy"
            if dc_path.exists():
                self.defend_count[g] = np.load(dc_path)
                self.defend_cell[g] = np.load(corpus / "defend_cell" / f"{tag}.npy")
            else:
                self.defend_count[g] = np.zeros(self.sizes[g], dtype=np.uint8)
                self.defend_cell[g] = np.full((self.sizes[g], DEFEND_K), EMPTY_CELL, dtype=np.uint16)
            ent_path = corpus / "entities" / f"{tag}.npy"
            if ent_path.exists():
                self.entities[g] = np.load(ent_path, mmap_mode="r")
                self.entity_mask[g] = np.load(corpus / "entity_mask" / f"{tag}.npy")
                self.shoot_hit[g] = np.load(corpus / "shoot_hit" / f"{tag}.npy")
                self.shoot_slot[g] = np.load(corpus / "shoot_slot" / f"{tag}.npy")
                self.shoot_intercept[g] = np.load(corpus / "shoot_intercept" / f"{tag}.npy")
                spawn_path = corpus / "shoot_spawn" / f"{tag}.npy"
                self.shoot_spawn[g] = (
                    np.load(spawn_path) if spawn_path.exists() else np.ones(self.sizes[g], dtype=np.uint8)
                )
            else:
                self.entities[g] = np.zeros((self.sizes[g], ENTITY_TOKENS, ENTITY_FEAT_DIM), dtype=np.float32)
                self.entity_mask[g] = np.zeros((self.sizes[g], ENTITY_TOKENS), dtype=np.uint8)
                self.shoot_hit[g] = np.zeros(self.sizes[g], dtype=np.uint8)
                self.shoot_slot[g] = np.full(self.sizes[g], 255, dtype=np.uint8)
                self.shoot_intercept[g] = np.full((self.sizes[g], ENEMY_SLOTS), EMPTY_CELL, dtype=np.uint16)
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


class ShardDataset(Dataset):
    def __init__(self, shards: ShardSet) -> None:
        self.shards = shards
        self.n = shards.total

    def __len__(self) -> int:
        return self.n

    def __getitem__(self, index: int) -> tuple[torch.Tensor, ...]:
        g, j = self.shards.locate(index)
        x = torch.from_numpy(np.array(self.shards.obs[g][j], dtype=np.float32, copy=True) / 255.0)
        s = torch.from_numpy(np.array(self.shards.scalars[g][j], dtype=np.float32, copy=True))
        v = torch.from_numpy(self.shards.valid[g][j].astype(np.int64))
        c = torch.from_numpy(self.shards.cell[g][j].astype(np.int64))
        a = torch.from_numpy(self.shards.action[g][j].astype(np.int64))
        dc = torch.tensor(int(self.shards.defend_count[g][j]), dtype=torch.long)
        df = torch.from_numpy(self.shards.defend_cell[g][j].astype(np.int64))
        ent = torch.from_numpy(np.array(self.shards.entities[g][j], dtype=np.float32, copy=True))
        em = torch.from_numpy(self.shards.entity_mask[g][j].astype(np.int64))
        hit = torch.tensor(int(self.shards.shoot_hit[g][j]), dtype=torch.long)
        slot = torch.tensor(int(self.shards.shoot_slot[g][j]), dtype=torch.long)
        inter = torch.from_numpy(self.shards.shoot_intercept[g][j].astype(np.int64))
        spawn = torch.tensor(int(self.shards.shoot_spawn[g][j]), dtype=torch.long)
        return (
            x,
            s,
            v,
            c,
            a,
            dc,
            df,
            ent,
            em,
            hit,
            slot,
            inter,
            spawn,
            torch.tensor(index, dtype=torch.long),
        )


class P1cNet(nn.Module):
    def __init__(
        self,
        arm: str,
        dropout: float,
        use_goals: bool,
        action_goal: bool = False,
        detach_aux: bool = False,
    ) -> None:
        super().__init__()
        self.trunk = UNetTrunk(dropout) if arm == "unet" else GapTrunk(dropout)
        self.use_goals = use_goals
        self.action_goal = bool(action_goal and use_goals)
        self.detach_aux = bool(detach_aux and use_goals)
        ctx = self.trunk.out
        action_in = ctx + (32 if self.action_goal else 0)
        self.action_head = nn.Sequential(
            nn.Linear(action_in, 128),
            nn.ReLU(inplace=True),
            nn.Dropout(dropout),
            nn.Linear(128, 9),  # move4(4)+fire3(3)+hold(2)
        )
        if use_goals:
            self.type_head = nn.Linear(ctx, TYPE_DIM)
            self.heat_head = nn.Conv2d(self.trunk.spatial_ch, TYPE_DIM, 1)
            # SHOOT/HUNT 目标头：读 4 个 enemy token，选“打谁”，格由规则拦截点解码。
            self.enemy_proj = nn.Linear(ENTITY_FEAT_DIM, 32)
            self.slot_head = nn.Sequential(
                nn.Linear(32 + ctx, 64),
                nn.ReLU(inplace=True),
                nn.Linear(64, 1),
            )
            if self.action_goal:
                # goal → action 直接通路：heat GAP + type logits + slot 概率。
                self.goal_proj = nn.Sequential(
                    nn.Linear(TYPE_DIM * 2 + ENEMY_SLOTS, 32),
                    nn.ReLU(inplace=True),
                )

    def forward(
        self, obs: torch.Tensor, scalars: torch.Tensor, ent: torch.Tensor, ent_mask: torch.Tensor
    ) -> tuple[torch.Tensor | None, torch.Tensor | None, torch.Tensor, torch.Tensor | None]:
        ctx, spatial = self.trunk(obs, scalars)
        if not self.use_goals:
            return None, None, self.action_head(ctx), None
        ctx_aux = ctx.detach() if self.detach_aux else ctx
        spatial_aux = spatial.detach() if self.detach_aux else spatial
        type_logits = self.type_head(ctx_aux)
        heat_logits = self.heat_head(spatial_aux).squeeze(1)
        enemy = ent[:, ENEMY_SLOT_START : ENEMY_SLOT_START + ENEMY_SLOTS, :]
        h = torch.relu(self.enemy_proj(enemy))  # [B,4,32]
        ctx_e = ctx_aux.unsqueeze(1).expand(-1, ENEMY_SLOTS, -1)
        slot_logits = self.slot_head(torch.cat([h, ctx_e], dim=-1)).squeeze(-1)  # [B,4]
        valid = ent_mask[:, ENEMY_SLOT_START : ENEMY_SLOT_START + ENEMY_SLOTS] > 0
        slot_logits = slot_logits.masked_fill(~valid, -1e9)
        if self.action_goal:
            slot_feat = torch.sigmoid(slot_logits)
            goal_vec = torch.cat(
                [heat_logits.mean(dim=(2, 3)), type_logits, slot_feat], dim=-1
            )
            action = self.action_head(torch.cat([ctx, self.goal_proj(goal_vec)], dim=-1))
        else:
            action = self.action_head(ctx)
        return type_logits, heat_logits, action, slot_logits


class _DPWrap(nn.Module):
    """DataParallel 的 forward 适配层：把 flat 臂的 `None` 输出换成空 tensor。

    `nn.DataParallel.gather` 只认 tensor；flat 模式原返回 `(None, None, action, None)`，
    多卡 gather 会当场炸。空 tensor 不改变训练语义（flat 分支只读 action）。
    """

    def __init__(self, inner: P1cNet) -> None:
        super().__init__()
        self.inner = inner

    def forward(
        self, obs: torch.Tensor, scalars: torch.Tensor, ent: torch.Tensor, ent_mask: torch.Tensor
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
        tl, heat, action, slot = self.inner(obs, scalars, ent, ent_mask)
        empty = obs.new_zeros((0,))
        return (
            empty if tl is None else tl,
            empty if heat is None else heat,
            action,
            empty if slot is None else slot,
        )


def gaussian_target(cells: torch.Tensor, valid: torch.Tensor, sigma: float) -> torch.Tensor:
    # cells [B,8] 0..675, valid [B,8]; returns [B,8,26,26]
    # 网格必须跟 cells 同设备（2026-12-07 云机：goal 模式首次跑 CUDA 时 arange 留在 CPU →
    # `Expected all tensors to be on the same device`）。
    b = cells.shape[0]
    yy = torch.arange(BOARD, dtype=torch.float32, device=cells.device).view(1, 1, BOARD, 1)
    xx = torch.arange(BOARD, dtype=torch.float32, device=cells.device).view(1, 1, 1, BOARD)
    r = (cells // BOARD).float().view(b, TYPE_DIM, 1, 1)
    c = (cells % BOARD).float().view(b, TYPE_DIM, 1, 1)
    g = torch.exp(-((yy - r) ** 2 + (xx - c) ** 2) / (2 * sigma * sigma))
    g = g * valid.float().view(b, TYPE_DIM, 1, 1)
    denom = g.amax(dim=(2, 3), keepdim=True).clamp_min(1e-6)
    return g / denom


def defend_target(cells: torch.Tensor, count: torch.Tensor, sigma: float) -> torch.Tensor:
    """DEFEND 多候选 target：[B,26,26]，每个候选一个高斯峰（取 max），count=0 时全 0。"""
    b = cells.shape[0]
    yy = torch.arange(BOARD, dtype=torch.float32, device=cells.device).view(1, 1, BOARD, 1)
    xx = torch.arange(BOARD, dtype=torch.float32, device=cells.device).view(1, 1, 1, BOARD)
    d2_min = torch.full((b, BOARD, BOARD), float("inf"), device=cells.device)
    k_total = cells.shape[1]
    chunk = 8
    for s in range(0, k_total, chunk):
        cc = cells[:, s : s + chunk].float()  # [B,chunk]
        kk = cc.shape[1]
        r = (cc // BOARD).view(b, kk, 1, 1)
        c = (cc % BOARD).view(b, kk, 1, 1)
        d2 = (yy - r) ** 2 + (xx - c) ** 2
        keep = torch.arange(s, s + kk, device=cells.device).view(1, kk) < count.view(b, 1)
        d2 = torch.where(keep.view(b, kk, 1, 1), d2, torch.full_like(d2, float("inf")))
        d2_min = torch.minimum(d2_min, d2.amin(dim=1))
    return torch.exp(-d2_min / (2 * sigma * sigma))


def action_loss(action_logits: torch.Tensor, action: torch.Tensor) -> torch.Tensor:
    move = F.cross_entropy(action_logits[:, :4], action[:, 0])
    fire = F.cross_entropy(action_logits[:, 4:7], action[:, 1])
    hold = F.cross_entropy(action_logits[:, 7:9], action[:, 2])
    return move + fire + hold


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
                int(x)
                for x in (defend_cell[i, :cnt] if cnt > 0 else [true_cell[i, DEFEND_IDX]])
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


@torch.no_grad()
def evaluate(
    model: nn.Module,
    loader: DataLoader,
    type_pos_weight: torch.Tensor,
    args: argparse.Namespace,
    device: torch.device,
) -> dict[str, Any]:
    model.eval()
    probs_all: list[np.ndarray] = []
    heat_all: list[np.ndarray] = []
    valid_all: list[np.ndarray] = []
    cell_all: list[np.ndarray] = []
    act_all: list[np.ndarray] = []
    pred_act_all: list[np.ndarray] = []
    dc_all: list[np.ndarray] = []
    df_all: list[np.ndarray] = []
    slot_pred_all: list[np.ndarray] = []
    shoot_hit_all: list[np.ndarray] = []
    shoot_slot_all: list[np.ndarray] = []
    shoot_inter_all: list[np.ndarray] = []
    shoot_spawn_all: list[np.ndarray] = []
    for x, s, v, c, a, dc, df, ent, em, hit, slot, inter, spawn, _idx in loader:
        x = x.to(device)
        s = s.to(device)
        ent = ent.to(device)
        em = em.to(device)
        tl, heat, al, slot_logits = model(x, s, ent, em)
        pred_act_all.append(
            np.stack(
                [
                    al[:, :4].argmax(dim=-1).cpu().numpy(),
                    al[:, 4:7].argmax(dim=-1).cpu().numpy(),
                    al[:, 7:9].argmax(dim=-1).cpu().numpy(),
                ],
                axis=1,
            )
        )
        act_all.append(a.numpy())
        valid_all.append(v.numpy())
        cell_all.append(c.numpy())
        dc_all.append(dc.numpy())
        df_all.append(df.numpy())
        shoot_hit_all.append(hit.numpy())
        shoot_slot_all.append(slot.numpy())
        shoot_inter_all.append(inter.numpy())
        shoot_spawn_all.append(spawn.numpy())
        if slot_logits is not None and slot_logits.numel() > 0:
            slot_pred_all.append(slot_logits.argmax(dim=-1).cpu().numpy())
        if tl is not None and tl.numel() > 0 and heat is not None:
            probs_all.append(torch.sigmoid(tl).cpu().numpy())
            heat_all.append(heat.reshape(heat.shape[0], TYPE_DIM, -1).argmax(dim=-1).cpu().numpy())
    valid = np.concatenate(valid_all, axis=0)  # [N,9]
    cells = np.concatenate(cell_all, axis=0)  # [N,9]
    acts = np.concatenate(act_all, axis=0)  # [N,3]
    pred_acts = np.concatenate(pred_act_all, axis=0)  # [N,9]
    defend_count = np.concatenate(dc_all, axis=0)  # [N]
    defend_cell = np.concatenate(df_all, axis=0)  # [N,64]
    shoot_hit = np.concatenate(shoot_hit_all, axis=0)  # [N]
    shoot_slot = np.concatenate(shoot_slot_all, axis=0)  # [N]
    shoot_inter = np.concatenate(shoot_inter_all, axis=0)  # [N,4]
    shoot_spawn = np.concatenate(shoot_spawn_all, axis=0)  # [N]
    slot_pred = np.concatenate(slot_pred_all, axis=0) if slot_pred_all else None  # [N]
    metrics: dict[str, Any] = {}
    # action accuracy
    for k, name in enumerate(["move", "fire", "hold"]):
        metrics[f"act_{name}_acc"] = float(np.mean(pred_acts[:, k] == acts[:, k]))
    metrics["act_exact"] = float(np.mean(np.all(pred_acts[:, :3] == acts, axis=1)))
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
    if not probs_all:
        return metrics
    probs = np.concatenate(probs_all, axis=0)  # [N,7]
    heat_cell = np.concatenate(heat_all, axis=0)  # [N,7] predicted cell 0..675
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
    return metrics


def train_fold(
    arm: str,
    mode: str,
    fold: int,
    train_shards: ShardSet,
    val_shards: ShardSet,
    args: argparse.Namespace,
    device: torch.device,
    use_dp: bool = False,
) -> dict[str, Any]:
    torch.manual_seed(args.seed + fold)
    train_ds = ShardDataset(train_shards)
    val_ds = ShardDataset(val_shards)
    train_gen = None
    if args.pair_rng:
        train_gen = torch.Generator()
        train_gen.manual_seed(args.seed + 100003 * fold + 17)
    workers = int(args.workers)
    # 多 worker：逐样本 numpy→tensor 挪到子进程（主进程只剩 H2D + 反传）。索引仍由主进程的
    # `train_gen` 生成 ⇒ 样本顺序与 workers=0 相同（数值可复现）。
    cuda = device.type == "cuda"
    train_loader = make_loader(
        train_ds,
        batch_size=args.batch,
        shuffle=True,
        workers=workers,
        cuda=cuda,
        generator=train_gen,
    )
    val_loader = make_loader(
        val_ds, batch_size=args.batch, shuffle=False, workers=workers, cuda=cuda
    )
    net = P1cNet(
        arm,
        args.dropout,
        mode == "goal",
        action_goal=args.action_goal,
        detach_aux=args.detach_aux,
    ).to(device)
    # 多卡：DataParallel 把 batch 切到各卡，梯度在 device0 归约（归约顺序与单卡不同，
    # 数值不可逐位比——报告里 device_actual 会记 cuda-dp）。
    model: nn.Module = nn.DataParallel(_DPWrap(net)) if use_dp else net
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=args.weight_decay)
    if args.pair_rng:
        # 模型 init 会消耗全局 RNG；重置后 dropout mask 在臂间对齐。
        torch.manual_seed(args.seed + 200003 * fold + 29)
    # type pos_weight from train (goal only)
    if mode == "goal":
        counts = np.zeros(TYPE_DIM, dtype=np.float64)
        n = 0
        for g in train_shards.order:
            v = train_shards.valid[g][:, 1 : 1 + TYPE_DIM]
            counts += v.sum(axis=0)
            n += v.shape[0]
        pw = ((n - counts) / np.maximum(counts, 1.0)).clip(1.0, 10.0)
        type_pos_weight = torch.tensor(pw, dtype=torch.float32, device=device)
    else:
        type_pos_weight = torch.ones(TYPE_DIM, dtype=torch.float32, device=device)
    history: list[dict[str, Any]] = []
    for epoch in range(1, args.epochs + 1):
        model.train()
        t0 = time.time()
        total_loss = 0.0
        comp_action = comp_type = comp_heat = comp_slot = 0.0
        n = 0
        for x, s, v, c, a, dc, df, ent, em, _hit, slot, _inter, spawn, _idx in train_loader:
            x = x.to(device)
            s = s.to(device)
            v = v.to(device)
            c = c.to(device)
            a = a.to(device)
            dc = dc.to(device)
            df = df.to(device)
            ent = ent.to(device)
            em = em.to(device)
            slot = slot.to(device)
            spawn = spawn.to(device)
            tl, heat, al, slot_logits = model(x, s, ent, em)
            action_l = action_loss(al, a)
            loss = action_l
            comp_action += float(action_l.item()) * x.shape[0]
            if mode == "goal" and tl is not None and heat is not None:
                vt = v[:, 1 : 1 + TYPE_DIM].float()
                type_l = F.binary_cross_entropy_with_logits(tl, vt, pos_weight=type_pos_weight)
                valid_heat = v[:, 1 : 1 + TYPE_DIM].bool()
                # SHOOT/HUNT 目标只在开火帧监督（type presence 仍逐 tick）。
                heat_mask = valid_heat.clone()
                spawn_b = spawn.bool()
                heat_mask[:, SHOOT_IDX] &= spawn_b
                heat_mask[:, HUNT_IDX] &= spawn_b
                target = gaussian_target(c[:, 1 : 1 + TYPE_DIM], heat_mask, args.sigma)
                def_valid = valid_heat[:, DEFEND_IDX]
                dtarget = defend_target(df, dc, args.sigma)
                target[:, DEFEND_IDX] = torch.where(
                    def_valid.view(-1, 1, 1), dtarget, target[:, DEFEND_IDX]
                )
                bce = F.binary_cross_entropy_with_logits(
                    heat, target, reduction="none",
                    pos_weight=torch.tensor(args.heat_pos_weight, device=device),
                )
                heat_l = (bce * heat_mask.float().view(heat_mask.shape[0], TYPE_DIM, 1, 1)).sum() / (
                    heat_mask.sum().clamp_min(1) * BOARD * BOARD
                )
                slot_l = torch.zeros((), device=device)
                if slot_logits is not None:
                    valid_slot = (slot < ENEMY_SLOTS) & spawn_b
                    if valid_slot.any():
                        slot_l = F.cross_entropy(slot_logits[valid_slot], slot[valid_slot])
                loss = (
                    loss
                    + args.aux_type_weight * type_l
                    + args.aux_heat_weight * heat_l
                    + args.slot_weight * slot_l
                )
                comp_type += float(type_l.item()) * x.shape[0]
                comp_heat += float(heat_l.item()) * x.shape[0]
                comp_slot += float(slot_l.item()) * x.shape[0]
            opt.zero_grad(set_to_none=True)
            loss.backward()
            opt.step()
            total_loss += float(loss.item()) * x.shape[0]
            n += x.shape[0]
        val = evaluate(model, val_loader, type_pos_weight, args, device)
        m = max(1, n)
        history.append(
            {
                "epoch": epoch,
                "train_loss": total_loss / m,
                "train_components": {
                    "action": comp_action / m,
                    "type": comp_type / m,
                    "heat": comp_heat / m,
                    "slot": comp_slot / m,
                },
                "val": val,
                "sec": time.time() - t0,
            }
        )
        print(
            f"[{arm}/{mode} fold{fold}] ep{epoch} loss={total_loss/m:.4f} "
            f"aL={comp_action/m:.3f} tL={comp_type/m:.3f} "
            f"hL={comp_heat/m:.3f} sL={comp_slot/m:.3f} "
            f"act={val.get('act_exact', 0):.3f} hit={val.get('target_hit1', float('nan')):.3f} "
            f"slot={val.get('slot_acc', float('nan')):.3f} "
            f"dec={val.get('slot_decode_hit1', float('nan')):.3f} "
            f"comb={val.get('slot_combined_hit1', float('nan')):.3f} "
            f"spS={val.get('spawn_hit_SHOOT', float('nan')):.3f} "
            f"spd={val.get('spawn_slot_decode_hit1', float('nan')):.3f} "
            f"setP={val.get('set_precision', float('nan')):.3f} "
            f"setR={val.get('set_recall', float('nan')):.3f} "
            f"setP1d={val.get('set_precision_p1d', float('nan')):.3f} "
            f"setR1d={val.get('set_recall_p1d', float('nan')):.3f}",
            flush=True,
        )
    return {"arm": arm, "mode": mode, "fold": fold, "history": history, "val": history[-1]["val"]}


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


def main() -> None:
    args = parse_args()
    root = Path(__file__).resolve().parents[2]
    corpus = Path(args.corpus)
    if not corpus.is_absolute():
        corpus = root / corpus
    out = Path(args.out)
    if not out.is_absolute():
        out = root / out
    os.makedirs(out, exist_ok=True)
    set_seed(args.seed)
    device, _dev, use_dp = resolve_device(args.device)
    workers = resolve_workers(int(args.workers), cuda=torch.cuda.is_available())
    args.workers = workers
    _gpus = torch.cuda.device_count() if torch.cuda.is_available() else 0
    print(f"[p1c] device={_dev} gpus={_gpus} workers={workers} corpus={corpus}", flush=True)
    manifest = json.loads((corpus / "manifest.json").read_text(encoding="utf-8"))
    shards = manifest["shards"]
    stages = {int(s["game"]): int(s["stage"]) for s in shards}
    sizes = {int(s["game"]): int(s["samples"]) for s in shards}
    seed_of = {int(s["game"]): int(s["seed"]) for s in shards if "seed" in s}
    if len(seed_of) != len(shards):
        seed_of = None  # 旧语料无 seed 字段：退回按 game 独立分折
    all_games = sorted(stages)
    if args.limit > 0:
        all_games = all_games[: args.limit]
    split_seed = args.seed if args.split_seed is None else args.split_seed
    folds_all = make_folds(
        {g: stages[g] for g in all_games},
        {g: sizes[g] for g in all_games},
        args.folds,
        split_seed,
        seed_of,
    )
    fold_ids = list(range(args.folds))
    start = max(0, args.fold_start)
    fold_ids = fold_ids[start:]
    if args.fold_limit > 0:
        fold_ids = fold_ids[: args.fold_limit]
    if args.dry_run:
        for k, f in enumerate(folds_all):
            print(f"fold {k}: games={len(f)} samples={sum(sizes[g] for g in f)}")
        return
    report: dict[str, Any] = {
        "corpus": str(corpus),
        "n_samples": int(manifest["samples"]),
        "games": len(all_games),
        "folds": args.folds,
        "split_seed": split_seed,
        "device_actual": _dev,
        "config": vars(args),
        "results": {},
    }
    for arm in [a.strip() for a in args.arms.split(",") if a.strip()]:
        for mode in [m.strip() for m in args.modes.split(",") if m.strip()]:
            results = []
            for k in fold_ids:
                val_games = folds_all[k]
                train_games = [g for g in all_games if g not in set(val_games)]
                train_shards = ShardSet(corpus, train_games)
                val_shards = ShardSet(corpus, val_games)
                print(f"[{arm}/{mode}] fold {k}: train={train_shards.total} val={val_shards.total}", flush=True)
                res = train_fold(
                    arm, mode, k, train_shards, val_shards, args, device, use_dp=use_dp
                )
                results.append(res)
                report["results"].setdefault(f"{arm}/{mode}", []).append(res)
            keys = [k for k in results[0]["val"] if not (isinstance(results[0]["val"][k], float) and math.isnan(results[0]["val"][k]))]
            summary = {}
            for key in keys:
                vals = [r["val"][key] for r in results if not (isinstance(r["val"][key], float) and math.isnan(r["val"][key]))]
                if vals:
                    summary[key] = float(np.mean(vals))
                    summary[f"{key}_std"] = float(np.std(vals))
            report["results"].setdefault("summary", {})[f"{arm}/{mode}"] = summary
            print(f"[{arm}/{mode}] summary {json.dumps(summary, ensure_ascii=False)}", flush=True)
    dump_report(out, report)
    md = [
        "# P1c v2 goal/action probe",
        "",
        f"corpus={corpus} samples={report['n_samples']} games={report['games']} folds={args.folds}",
        "",
        "```json",
        json.dumps(report["results"].get("summary", {}), ensure_ascii=False, indent=2),
        "```",
    ]
    (out / "report.md").write_text("\n".join(md), encoding="utf-8")
    print(json.dumps(report["results"].get("summary", {}), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
