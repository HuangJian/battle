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
import os
import time
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from _common import make_loader, resolve_device, resolve_workers

# p1_goal_head.py 是随脚本同目录分发的伴生模块；运行时由脚本目录解析
# （云机按 job code.zip 与脚本同层展开，见 remote/script_job.py）。
from p1_goal_head import GapTrunk, UNetTrunk, set_seed
from p1c_common import (
    BOARD,
    ENEMY_SLOT_START,
    ENEMY_SLOTS,
    ENTITY_FEAT_DIM,
    HUNT_IDX,
    SHOOT_IDX,
    TYPE_DIM,
    TYPE_NAMES,
    ShardSet,
    build_parser,
    compute_metrics,
    dump_report,
    make_folds,
    spawn_drop_indices,
    summarize,
)
from torch.utils.data import DataLoader, Dataset

# 常量/分折/指标住在 `p1c_common.py`（numpy-only，Paddle 双生共用同一份算术）；
# 这里只留 torch 专属的张量算子与训练循环。
DEFEND_IDX = TYPE_NAMES.index("DEFEND")


def parse_args() -> argparse.Namespace:
    return build_parser().parse_args()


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
        gt = torch.from_numpy(self.shards.goal_type[g][j].astype(np.int64))
        gf = torch.from_numpy(
            np.array(self.shards.goal_feat[g][j], dtype=np.float32, copy=True)
        )
        gm = torch.from_numpy(self.shards.goal_valid[g][j].astype(np.int64))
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
            gt,
            gf,
            gm,
            torch.tensor(index, dtype=torch.long),
            torch.from_numpy(self.shards.prev_action[g][j].astype(np.int64)),
        )


class P1cNet(nn.Module):
    def __init__(
        self,
        arm: str,
        dropout: float,
        use_goals: bool,
        action_goal: bool = False,
        detach_aux: bool = False,
        goal_cond: bool = False,
        head_split: bool = False,
        three_switch: bool = False,
    ) -> None:
        super().__init__()
        self.trunk = UNetTrunk(dropout) if arm == "unet" else GapTrunk(dropout)
        self.use_goals = use_goals
        self.action_goal = bool(action_goal and use_goals)
        self.detach_aux = bool(detach_aux and use_goals)
        self.goal_cond = bool(goal_cond)
        self.head_split = bool(head_split)
        self.three_switch = bool(three_switch)
        if self.goal_cond and use_goals:
            raise ValueError("goal_cond 是纯动作臂：不要再开 use_goals/action_goal")
        ctx = self.trunk.out
        action_in = ctx + (32 if self.action_goal else 0) + (32 if self.goal_cond else 0)
        self.action_head = nn.Sequential(
            nn.Linear(action_in, 128),
            nn.ReLU(inplace=True),
            nn.Dropout(dropout),
            # move4(4)+fire3(3)+hold(2)；head_split=+1 列（整体 switch）；
            # three_switch=+3 列（move/fire/hold 各自 switch，S3′ III）。
            nn.Linear(128, 12 if self.three_switch else (10 if self.head_split else 9)),
        )
        if self.goal_cond:
            # 外部 goal token：type embedding + 8 维连续特征（dx/dy/dist/slot/kind/los/remaining/valid）。
            self.goal_type_emb = nn.Embedding(8, 8)
            self.goal_mlp = nn.Sequential(
                nn.Linear(8 + 8, 32),
                nn.ReLU(inplace=True),
                nn.Linear(32, 32),
                nn.ReLU(inplace=True),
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
        self,
        obs: torch.Tensor,
        scalars: torch.Tensor,
        ent: torch.Tensor,
        ent_mask: torch.Tensor,
        goal_type: torch.Tensor | None = None,
        goal_feat: torch.Tensor | None = None,
        goal_mask: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor | None, torch.Tensor | None, torch.Tensor, torch.Tensor | None]:
        ctx, spatial = self.trunk(obs, scalars)
        if self.goal_cond:
            if goal_type is None or goal_feat is None or goal_mask is None:
                raise ValueError("goal_cond forward 需要 goal_type/goal_feat/goal_mask")
            e = self.goal_type_emb(goal_type.clamp(0, 7))
            h = self.goal_mlp(torch.cat([e, goal_feat], dim=-1))
            m = goal_mask.unsqueeze(-1).float()
            pooled = (h * m).sum(dim=1) / m.sum(dim=1).clamp_min(1.0)
            return None, None, self.action_head(torch.cat([ctx, pooled], dim=-1)), None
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
        self,
        obs: torch.Tensor,
        scalars: torch.Tensor,
        ent: torch.Tensor,
        ent_mask: torch.Tensor,
        goal_type: torch.Tensor | None = None,
        goal_feat: torch.Tensor | None = None,
        goal_mask: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
        tl, heat, action, slot = self.inner(
            obs, scalars, ent, ent_mask, goal_type, goal_feat, goal_mask
        )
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


def action_loss_split(
    action_logits: torch.Tensor,
    action: torch.Tensor,
    prev: torch.Tensor,
    switch_weight: float = 1.0,
    pos_weight: float = 1.0,
    focal_gamma: float = 0.0,
) -> torch.Tensor:
    """copy(prev) + switch 分解（S3′ ② + §259 后的预注册旋钮）。

    - `switch`：二分类「这一拍要不要变」，正例 = 动作与上一拍不同；
    - `action`：9 路只在**决策点**上算 CE（照抄上一拍的那部分由 copy 免费负责）；
    - `pos_weight`：BCE 正例权重（`pos_weight=1` 是 §257/§259 的原口径，已判 FAIL）；
    - `focal_gamma`：focal 降易例权重（`0` = 普通 BCE）。两者都由**预注册**固定，
      不得跑完再挑（DECISIONS §2026-12-09-s3-prime-verdict-fail）。
    """
    changed = (action != prev).any(dim=1)
    target = changed.float()
    if focal_gamma > 0:
        logits = action_logits[:, 9]
        bce = F.binary_cross_entropy_with_logits(logits, target, reduction="none",
                                                  pos_weight=torch.tensor(pos_weight, device=logits.device))
        p = torch.sigmoid(logits)
        pt = p * target + (1 - p) * (1 - target)
        switch = ((1 - pt).pow(focal_gamma) * bce).mean()
    else:
        switch = F.binary_cross_entropy_with_logits(
            action_logits[:, 9], target,
            pos_weight=torch.tensor(pos_weight, device=action_logits.device),
        )
    if changed.any():
        sub = action_logits[changed]
        ce = (
            F.cross_entropy(sub[:, :4], action[changed, 0])
            + F.cross_entropy(sub[:, 4:7], action[changed, 1])
            + F.cross_entropy(sub[:, 7:9], action[changed, 2])
        )
    else:
        ce = action_logits.sum() * 0.0
    return switch_weight * switch + ce


def action_loss_three_switch(
    action_logits: torch.Tensor,
    action: torch.Tensor,
    prev: torch.Tensor,
    switch_weight: float = 1.0,
    pos_weight: float = 1.0,
    focal_gamma: float = 0.0,
) -> torch.Tensor:
    """S3′ III：move/fire/hold 三个独立 switch，各自 BCE + 各自动作 CE（只在变更拍）。"""
    slices = [(0, 4, 0, 9), (4, 7, 1, 10), (7, 9, 2, 11)]
    total = action_logits.sum() * 0.0
    for lo, hi, axis, sw_col in slices:
        changed = action[:, axis] != prev[:, axis]
        target = changed.float()
        logits = action_logits[:, sw_col]
        if focal_gamma > 0:
            bce = F.binary_cross_entropy_with_logits(
                logits, target, reduction="none",
                pos_weight=torch.tensor(pos_weight, device=logits.device))
            p = torch.sigmoid(logits)
            pt = p * target + (1 - p) * (1 - target)
            sw = ((1 - pt).pow(focal_gamma) * bce).mean()
        else:
            sw = F.binary_cross_entropy_with_logits(
                logits, target, pos_weight=torch.tensor(pos_weight, device=logits.device))
        if changed.any():
            ce = F.cross_entropy(action_logits[changed, lo:hi], action[changed, axis])
        else:
            ce = action_logits.sum() * 0.0
        total = total + switch_weight * sw + ce
    return total


@torch.no_grad()
def evaluate(
    model: nn.Module,
    loader: DataLoader,
    type_pos_weight: torch.Tensor,
    args: argparse.Namespace,
    device: torch.device,
    goal_cond: bool = False,
) -> dict[str, Any]:
    model.eval()
    probs_all: list[np.ndarray] = []
    heat_all: list[np.ndarray] = []
    valid_all: list[np.ndarray] = []
    cell_all: list[np.ndarray] = []
    act_all: list[np.ndarray] = []
    prev_act_all: list[np.ndarray] = []
    switch_prob_all: list[np.ndarray] = []
    three_prob_all: list[np.ndarray] = []
    pred_act_all: list[np.ndarray] = []
    dc_all: list[np.ndarray] = []
    df_all: list[np.ndarray] = []
    slot_pred_all: list[np.ndarray] = []
    shoot_hit_all: list[np.ndarray] = []
    shoot_slot_all: list[np.ndarray] = []
    shoot_inter_all: list[np.ndarray] = []
    shoot_spawn_all: list[np.ndarray] = []
    for x, s, v, c, a, dc, df, ent, em, hit, slot, inter, spawn, gt, gf, gm, _idx, prev in loader:
        x = x.to(device)
        s = s.to(device)
        ent = ent.to(device)
        em = em.to(device)
        gt = gt.to(device)
        gf = gf.to(device)
        gm = gm.to(device)
        if goal_cond:
            tl, heat, al, slot_logits = model(x, s, ent, em, gt, gf, gm)
        else:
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
        prev_act_all.append(prev.numpy())
        if getattr(args, "head_split", False) and not getattr(args, "three_switch", False):
            switch_prob_all.append(torch.sigmoid(al[:, 9]).float().cpu().numpy())
        if getattr(args, "three_switch", False):
            three_prob_all.append(
                torch.sigmoid(al[:, 9:12]).float().cpu().numpy()
            )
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
    prev_acts = np.concatenate(prev_act_all, axis=0) if prev_act_all else None  # [N,3]
    pred_acts = np.concatenate(pred_act_all, axis=0)  # [N,9]
    pred_acts_split = None
    if getattr(args, "head_split", False) and prev_acts is not None:
        if getattr(args, "three_switch", False) and three_prob_all:
            # S3′ III：每轴独立判定「切 or 复制上一拍」。
            probs3 = np.concatenate(three_prob_all, axis=0)
            sw3 = probs3 >= float(args.switch_threshold)
            pred_acts_split = np.where(sw3, pred_acts, prev_acts)
        elif switch_prob_all:
            sw = np.concatenate(switch_prob_all, axis=0) >= float(args.switch_threshold)
            pred_acts_split = np.where(sw[:, None], pred_acts, prev_acts)
    defend_count = np.concatenate(dc_all, axis=0)  # [N]
    defend_cell = np.concatenate(df_all, axis=0)  # [N,64]
    shoot_hit = np.concatenate(shoot_hit_all, axis=0)  # [N]
    shoot_slot = np.concatenate(shoot_slot_all, axis=0)  # [N]
    shoot_inter = np.concatenate(shoot_inter_all, axis=0)  # [N,4]
    shoot_spawn = np.concatenate(shoot_spawn_all, axis=0)  # [N]
    slot_pred = np.concatenate(slot_pred_all, axis=0) if slot_pred_all else None  # [N]
    probs = np.concatenate(probs_all, axis=0) if probs_all else None  # [N,7]
    heat_cell = np.concatenate(heat_all, axis=0) if heat_all else None  # [N,7] cell 0..675
    # 指标算术全部在 `p1c_common.compute_metrics`（numpy-only）——Paddle 双生跑同一份，
    # 否则「两腿读数相近」只是两个各自漂移的实现碰巧接近。
    return compute_metrics(
        valid=valid,
        cells=cells,
        acts=acts,
        pred_acts=pred_acts,
        defend_count=defend_count,
        defend_cell=defend_cell,
        shoot_hit=shoot_hit,
        shoot_slot=shoot_slot,
        shoot_inter=shoot_inter,
        shoot_spawn=shoot_spawn,
        probs=probs,
        heat_cell=heat_cell,
        slot_pred=slot_pred,
        prev_acts=prev_acts,
        pred_acts_split=pred_acts_split,
        pred_switches=(np.concatenate(three_prob_all, axis=0)
                       if getattr(args, "three_switch", False) and three_prob_all else None),
    )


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
    goal_cond = mode == "goal_cond"
    if goal_cond and not train_shards.has_goal_tokens:
        raise ValueError(
            "--modes goal_cond 需要 --stream 语料的 goal_type/goal_feat/goal_valid；"
            "当前 corpus 没有这些文件"
        )
    train_ds = ShardDataset(train_shards)
    val_ds = ShardDataset(val_shards)
    if args.drop_spawn_decisions > 0:
        # 出生段全是「等」样本（hold=1）——闭环自锁的根因，剔除它们再训（2026-12-08）。
        keep = spawn_drop_indices(train_shards, args.drop_spawn_decisions)
        train_ds = torch.utils.data.Subset(train_ds, keep)
        print(
            f"[{arm}/{mode} fold{fold}] drop-spawn K={args.drop_spawn_decisions} "
            f"⇒ 训练样本 {len(keep)}/{train_shards.total}",
            flush=True,
        )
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
        goal_cond=goal_cond,
        head_split=bool(getattr(args, "head_split", False)),
        three_switch=bool(getattr(args, "three_switch", False)),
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
        for x, s, v, c, a, dc, df, ent, em, _hit, slot, _inter, spawn, gt, gf, gm, _idx, prev in train_loader:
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
            gt = gt.to(device)
            gf = gf.to(device)
            gm = gm.to(device)
            if goal_cond:
                tl, heat, al, slot_logits = model(x, s, ent, em, gt, gf, gm)
            else:
                tl, heat, al, slot_logits = model(x, s, ent, em)
            prev = prev.to(device)
            if getattr(args, "three_switch", False):
                action_l = action_loss_three_switch(
                    al, a, prev, float(args.switch_weight),
                    float(args.switch_pos_weight), float(args.switch_focal_gamma),
                )
            elif getattr(args, "head_split", False):
                action_l = action_loss_split(
                    al, a, prev, float(args.switch_weight),
                    float(args.switch_pos_weight), float(args.switch_focal_gamma),
                )
            else:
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
        val = evaluate(model, val_loader, type_pos_weight, args, device, goal_cond=goal_cond)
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
            f"setP1d={val.get('set_p1d_precision', float('nan')):.3f} "
            f"setR1d={val.get('set_p1d_recall', float('nan')):.3f} "
            f"c5P={val.get('set_p1d_core_precision', float('nan')):.3f} "
            f"c5R={val.get('set_p1d_core_recall', float('nan')):.3f}",
            flush=True,
        )
    # P2 预测臂：把 fold0 的权重导出成 TS/Python 共用的 base64-f32 JSON。
    # 只导 fold0（验证折的读数不影响导出），路径相对仓库根。
    export = getattr(args, "export_weights", "")
    if export and fold == 0 and mode in ("goal", "flat", "goal_cond"):
        import base64

        root = Path(__file__).resolve().parents[2]
        dest = Path(export)
        if not dest.is_absolute():
            dest = root / dest
        dest.parent.mkdir(parents=True, exist_ok=True)
        raw = model.state_dict()
        payload = {
            "arch": {
                "kind": f"p1c-{arm}",
                "mode": mode,
                "use_goals": mode == "goal",
                "action_goal": bool(args.action_goal and mode == "goal"),
                "goal_cond": bool(goal_cond),
                "head_split": bool(getattr(args, "head_split", False)),
                "three_switch": bool(getattr(args, "three_switch", False)),
                "goal_feat_dim": 8,
            },
            "params": {
                k: {
                    "shape": list(v.shape),
                    "data": base64.b64encode(np.ascontiguousarray(v.detach().cpu().numpy(), dtype=np.float32).tobytes()).decode("ascii"),
                }
                for k, v in raw.items()
            },
        }
        dest.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        print(f"[p1c] exported weights -> {dest} ({len(raw)} params)", flush=True)
    return {"arm": arm, "mode": mode, "fold": fold, "history": history, "val": history[-1]["val"]}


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
            summary = summarize(results)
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
