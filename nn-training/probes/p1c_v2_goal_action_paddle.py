"""
p1c_v2_goal_action_paddle.py — P1c 探针的 **Paddle 双生**（torch 版 = p1c_v2_goal_action.py）。

为什么要双生（2026-12-07）：P1d core5 确认的两个 job（s20261207 / s20261208）此前用
`--allow-single` 以 torch 单腿发布 —— 那是仓库「临时 job 必双生」规则下的显式逃生阀
（`remote/temp_submit.py` 的 `--allow-single`）。补齐 Paddle 腿后，同一份 manifest 既能被
torch 节点跑，也能被 Paddle 节点跑（`manifest.scripts = {torch,paddle}`，
`remote/script_job.py` 按节点 backend 选脚本）。

契约（plan/spatial-goal-set-policy.plan.md §4.6 三步 parity）：
  ① **主干数值**：U-Net / GAP 主干与 torch 同名同形、同前向（`tools/p1c_paddle_parity.py`）；
  ② **头部**：4-slot type/heat/slot/action 头，逐张量对账；
  ③ **端到端**：同一批样本、同一份权重 ⇒ 指标逐项一致（放 `check` 的 e2e 段）。
  **fail-closed**：任一步超容差即非零退出，不允许「差不离就算过」。

与 torch 版的差异**只允许**出现在这几处（其余一律视为 bug）：
  · 迭代器：无 DataLoader worker（paddle 侧单进程切片，`--workers` 接受但只记日志）；
  · 多卡：`cuda-dp` 走 `paddle.DataParallel`，单卡不足时降为单卡并**响亮记日志**
    （双卡 parity 是 P3 交付门，不是本探针的门）；
  · 报告多一个 `backend` 字段。

数据/分折/指标算术**不在这里**：全部来自 `p1c_common.py`（numpy-only），两腿同源。

用法（与 torch 版**同一份 argv**，节点按 backend 自己选脚本）：
  bun dashboard/src/launch/cli.ts --script probes/p1c_v2_goal_action.py \
      --script-paddle probes/p1c_v2_goal_action_paddle.py -- \
      --corpus tmp/goal-corpus-v2-x104 --out tmp/p1d-core5-s20261207 ...
"""
from __future__ import annotations

import json
import math
import os
import random
import time
import warnings
from pathlib import Path
from typing import Any

import numpy as np

# Paddle 3.x 在 import 期探测 ccache，找不到就 warn；本仓从不用 cpp_extension 编译算子，
# 这条永远是噪声。只按文案屏蔽这一条（与 `remote/paddle_env.silence_import_warnings` 同口径，
# 探针不 import `common.*`，所以就地复制这一行规则）。
warnings.filterwarnings("ignore", message=r"No ccache found\.", category=UserWarning)
import paddle
import paddle.nn as nn
import paddle.nn.functional as F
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

DEFEND_IDX = TYPE_NAMES.index("DEFEND")


# ------------------------------------------------------------------ 初始化 / 权重布局


def _torch_uniform(fan_in: int) -> paddle.ParamAttr:
    """torch 缺省初始化的等价物：`kaiming_uniform_(a=√5)` ⇒ U(−1/√fan_in, 1/√fan_in)。

    为什么不直接 `nn.initializer.KaimingUniform()`：torch 的 `a=√5` 把增益算成
    `6/(6·fan_in)`，与 Paddle 缺省 `a=0` 的 `2/fan_in` 不是同一个分布。两腿要「同分布
    初始化」才对得起 parity，所以这里显式算界。
    """
    bound = 1.0 / math.sqrt(max(1, fan_in))
    return paddle.ParamAttr(initializer=paddle.nn.initializer.Uniform(-bound, bound))


def _conv(in_ch: int, out_ch: int, k: int, stride: int = 1, padding: int = 0) -> nn.Conv2D:
    """torch `nn.Conv2d` 的等价物：权重布局 [out,in,kh,kw] 两框架相同，只需对齐 init。"""
    return nn.Conv2D(
        in_ch,
        out_ch,
        k,
        stride=stride,
        padding=padding,
        weight_attr=_torch_uniform(in_ch * k * k),
        bias_attr=_torch_uniform(in_ch * k * k),
    )


class TorchLinear(nn.Layer):
    """`nn.Linear` 的 torch 布局等价物：weight 是 (out, in)，不是 Paddle 的 (in, out)。

    权重 JSON / torch `state_dict` 都按 (out, in) 解释；直接换 Paddle `nn.Linear` 会得到
    「形状错」或「静默转置」两种坏结局之一。前向用 `matmul(x, W, transpose_y=True)` 复现
    torch 语义，参数名与形状随之一致（parity 的载入段靠这一点）。
    """

    def __init__(self, in_features: int, out_features: int):
        super().__init__()
        self.weight = self.create_parameter(
            [out_features, in_features],
            attr=_torch_uniform(in_features),
            default_initializer=nn.initializer.XavierUniform(),
        )
        self.bias = self.create_parameter(
            [out_features],
            is_bias=True,
            attr=_torch_uniform(in_features),
            default_initializer=nn.initializer.Constant(0.0),
        )

    def forward(self, x: paddle.Tensor) -> paddle.Tensor:
        return paddle.matmul(x, self.weight, transpose_y=True) + self.bias


# ------------------------------------------------------------------ 主干（与 torch 同名同形）


class GapTrunk(nn.Layer):
    def __init__(self, dropout: float) -> None:
        super().__init__()
        self.conv1 = _conv(17, 32, 3, padding=1)
        self.conv2 = _conv(32, 48, 3, padding=1)
        self.conv3 = _conv(48, 64, 3, padding=1)
        self.fc = nn.Sequential(
            TorchLinear(64 + 46, 128),
            nn.ReLU(),
            nn.Dropout(dropout),
        )
        self.out = 128
        self.spatial_ch = 64

    def forward(self, obs: paddle.Tensor, scalars: paddle.Tensor):
        x = F.relu(self.conv1(obs))
        x = F.relu(self.conv2(x))
        x = F.relu(self.conv3(x))
        pooled = x.mean(axis=(2, 3))
        return self.fc(paddle.concat([pooled, scalars], axis=1)), x


class UNetTrunk(nn.Layer):
    def __init__(self, dropout: float) -> None:
        super().__init__()
        self.enc0 = _conv(17, 24, 3, padding=1)
        self.enc1 = _conv(24, 48, 4, stride=2, padding=1)
        self.enc2 = _conv(48, 64, 4, stride=2, padding=1)
        self.up1 = _conv(64 + 48, 48, 3, padding=1)
        self.up2 = _conv(48 + 24, 24, 3, padding=1)
        self.fc = nn.Sequential(
            TorchLinear(24 + 46, 128),
            nn.ReLU(),
            nn.Dropout(dropout),
        )
        self.out = 128
        self.spatial_ch = 24

    def forward(self, obs: paddle.Tensor, scalars: paddle.Tensor):
        e0 = F.relu(self.enc0(obs))
        e1 = F.relu(self.enc1(e0))
        e2 = F.relu(self.enc2(e1))
        u1 = F.interpolate(e2, size=e1.shape[-2:], mode="bilinear", align_corners=False)
        u1 = F.relu(self.up1(paddle.concat([u1, e1], axis=1)))
        u2 = F.interpolate(u1, size=e0.shape[-2:], mode="bilinear", align_corners=False)
        u2 = F.relu(self.up2(paddle.concat([u2, e0], axis=1)))
        pooled = u2.mean(axis=(2, 3))
        return self.fc(paddle.concat([pooled, scalars], axis=1)), u2


# ------------------------------------------------------------------ 网络（与 torch 同名同形）


class P1cNet(nn.Layer):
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
            TorchLinear(action_in, 128),
            nn.ReLU(),
            nn.Dropout(dropout),
            # move4(4)+fire3(3)+hold(2)；head_split=+1，three_switch=+3。
            TorchLinear(128, 12 if self.three_switch else (10 if self.head_split else 9)),
        )
        if self.goal_cond:
            self.goal_type_emb = nn.Embedding(8, 8)
            self.goal_mlp = nn.Sequential(
                TorchLinear(8 + 8, 32),
                nn.ReLU(),
                TorchLinear(32, 32),
                nn.ReLU(),
            )
        if use_goals:
            self.type_head = TorchLinear(ctx, TYPE_DIM)
            self.heat_head = _conv(self.trunk.spatial_ch, TYPE_DIM, 1)
            # SHOOT/HUNT 目标头：读 4 个 enemy token，选“打谁”，格由规则拦截点解码。
            self.enemy_proj = TorchLinear(ENTITY_FEAT_DIM, 32)
            self.slot_head = nn.Sequential(
                TorchLinear(32 + ctx, 64),
                nn.ReLU(),
                TorchLinear(64, 1),
            )
            if self.action_goal:
                # goal → action 直接通路：heat GAP + type logits + slot 概率。
                self.goal_proj = nn.Sequential(
                    TorchLinear(TYPE_DIM * 2 + ENEMY_SLOTS, 32),
                    nn.ReLU(),
                )

    def forward(
        self,
        obs,
        scalars,
        ent,
        ent_mask,
        goal_type=None,
        goal_feat=None,
        goal_mask=None,
    ):
        ctx, spatial = self.trunk(obs, scalars)
        if self.goal_cond:
            if goal_type is None or goal_feat is None or goal_mask is None:
                raise ValueError("goal_cond forward 需要 goal_type/goal_feat/goal_mask")
            e = self.goal_type_emb(paddle.clip(goal_type, min=0, max=7))
            h = self.goal_mlp(paddle.concat([e, goal_feat], axis=-1))
            m = paddle.cast(goal_mask.unsqueeze(-1), "float32")
            pooled = paddle.sum(h * m, axis=1) / paddle.clip(
                paddle.sum(m, axis=1), min=1.0
            )
            return None, None, self.action_head(paddle.concat([ctx, pooled], axis=-1)), None
        if not self.use_goals:
            return None, None, self.action_head(ctx), None
        ctx_aux = ctx.detach() if self.detach_aux else ctx
        spatial_aux = spatial.detach() if self.detach_aux else spatial
        type_logits = self.type_head(ctx_aux)
        heat_logits = self.heat_head(spatial_aux)
        enemy = ent[:, ENEMY_SLOT_START : ENEMY_SLOT_START + ENEMY_SLOTS, :]
        h = F.relu(self.enemy_proj(enemy))  # [B,4,32]
        ctx_e = paddle.expand(
            ctx_aux.unsqueeze(1), shape=[ctx_aux.shape[0], ENEMY_SLOTS, ctx_aux.shape[1]]
        )
        slot_logits = self.slot_head(paddle.concat([h, ctx_e], axis=-1)).squeeze(-1)  # [B,4]
        valid = ent_mask[:, ENEMY_SLOT_START : ENEMY_SLOT_START + ENEMY_SLOTS] > 0
        slot_logits = paddle.where(
            valid, slot_logits, paddle.full_like(slot_logits, -1e9)
        )
        if self.action_goal:
            slot_feat = F.sigmoid(slot_logits)
            goal_vec = paddle.concat(
                [heat_logits.mean(axis=(2, 3)), type_logits, slot_feat], axis=-1
            )
            action = self.action_head(paddle.concat([ctx, self.goal_proj(goal_vec)], axis=-1))
        else:
            action = self.action_head(ctx)
        return type_logits, heat_logits, action, slot_logits


# ------------------------------------------------------------------ 目标 / 损失


def gaussian_target(cells: paddle.Tensor, valid: paddle.Tensor, sigma: float) -> paddle.Tensor:
    """cells [B,7] 0..675, valid [B,7] → [B,7,26,26]（每类归一化高斯峰）。"""
    b = cells.shape[0]
    yy = paddle.arange(BOARD, dtype="float32").reshape([1, 1, BOARD, 1])
    xx = paddle.arange(BOARD, dtype="float32").reshape([1, 1, 1, BOARD])
    r = paddle.cast(cells // BOARD, "float32").reshape([b, TYPE_DIM, 1, 1])
    c = paddle.cast(cells % BOARD, "float32").reshape([b, TYPE_DIM, 1, 1])
    g = paddle.exp(-((yy - r) ** 2 + (xx - c) ** 2) / (2 * sigma * sigma))
    g = g * paddle.cast(valid, "float32").reshape([b, TYPE_DIM, 1, 1])
    denom = paddle.clip(paddle.amax(g, axis=(2, 3), keepdim=True), min=1e-6)
    return g / denom


def defend_target(cells: paddle.Tensor, count: paddle.Tensor, sigma: float) -> paddle.Tensor:
    """DEFEND 多候选 target：[B,26,26]，每个候选一个高斯峰（取 max），count=0 时全 0。"""
    b = cells.shape[0]
    yy = paddle.arange(BOARD, dtype="float32").reshape([1, 1, BOARD, 1])
    xx = paddle.arange(BOARD, dtype="float32").reshape([1, 1, 1, BOARD])
    d2_min = paddle.full([b, BOARD, BOARD], float("inf"), dtype="float32")
    k_total = cells.shape[1]
    chunk = 8
    for s in range(0, k_total, chunk):
        cc = paddle.cast(cells[:, s : s + chunk], "float32")  # [B,chunk]
        kk = cc.shape[1]
        r = (cc // BOARD).reshape([b, kk, 1, 1])
        c = (cc % BOARD).reshape([b, kk, 1, 1])
        d2 = (yy - r) ** 2 + (xx - c) ** 2
        keep = paddle.arange(s, s + kk, dtype="int64").reshape([1, kk]) < count.reshape([b, 1])
        d2 = paddle.where(
            keep.reshape([b, kk, 1, 1]), d2, paddle.full_like(d2, float("inf"))
        )
        d2_min = paddle.minimum(d2_min, paddle.amin(d2, axis=1))
    return paddle.exp(-d2_min / (2 * sigma * sigma))


def action_loss(action_logits: paddle.Tensor, action: paddle.Tensor) -> paddle.Tensor:
    move = F.cross_entropy(action_logits[:, :4], action[:, 0])
    fire = F.cross_entropy(action_logits[:, 4:7], action[:, 1])
    hold = F.cross_entropy(action_logits[:, 7:9], action[:, 2])
    return move + fire + hold


def action_loss_three_switch(
    action_logits: paddle.Tensor,
    action: paddle.Tensor,
    prev: paddle.Tensor,
    switch_weight: float = 1.0,
    pos_weight: float = 1.0,
    focal_gamma: float = 0.0,
) -> paddle.Tensor:
    """S3′ III：三个独立 switch；与 torch 腿逐式对齐。"""
    total = action_logits.sum() * 0.0
    for lo, hi, axis, sw_col in [(0, 4, 0, 9), (4, 7, 1, 10), (7, 9, 2, 11)]:
        changed = paddle.cast(action[:, axis] != prev[:, axis], "float32")
        logits = action_logits[:, sw_col]
        if focal_gamma > 0:
            bce = F.binary_cross_entropy_with_logits(
                logits, changed, reduction="none",
                pos_weight=paddle.to_tensor(float(pos_weight), dtype="float32"))
            p = F.sigmoid(logits)
            pt = p * changed + (1 - p) * (1 - changed)
            sw = paddle.mean(paddle.pow(1 - pt, focal_gamma) * bce)
        else:
            sw = F.binary_cross_entropy_with_logits(
                logits, changed,
                pos_weight=paddle.to_tensor(float(pos_weight), dtype="float32"))
        mask = changed > 0.5
        if bool(mask.any()):
            ce = F.cross_entropy(action_logits[mask, lo:hi], action[mask, axis])
        else:
            ce = action_logits.sum() * 0.0
        total = total + switch_weight * sw + ce
    return total


def action_loss_split(
    action_logits: paddle.Tensor,
    action: paddle.Tensor,
    prev: paddle.Tensor,
    switch_weight: float = 1.0,
    pos_weight: float = 1.0,
    focal_gamma: float = 0.0,
) -> paddle.Tensor:
    """copy(prev) + switch 分解；与 torch 腿逐式对齐（旋钮由预注册固定）。"""
    changed = paddle.cast(paddle.any(action != prev, axis=1), "float32")
    if focal_gamma > 0:
        logits = action_logits[:, 9]
        bce = F.binary_cross_entropy_with_logits(
            logits, changed,
            pos_weight=paddle.to_tensor(float(pos_weight), dtype='float32'),
            reduction='none',
        )
        p = F.sigmoid(logits)
        pt = p * changed + (1 - p) * (1 - changed)
        switch = paddle.mean(paddle.pow(1 - pt, focal_gamma) * bce)
    else:
        switch = F.binary_cross_entropy_with_logits(
            action_logits[:, 9], changed,
            pos_weight=paddle.to_tensor(float(pos_weight), dtype='float32'),
        )
    mask = changed > 0.5
    if bool(mask.any()):
        sub = action_logits[mask]
        ce = (
            F.cross_entropy(sub[:, :4], action[mask, 0])
            + F.cross_entropy(sub[:, 4:7], action[mask, 1])
            + F.cross_entropy(sub[:, 7:9], action[mask, 2])
        )
    else:
        ce = action_logits.sum() * 0.0
    return switch_weight * switch + ce


# ------------------------------------------------------------------ 批迭代（无 DataLoader worker）


def _take(shards: ShardSet, g: int, j: int) -> tuple[Any, ...]:
    return (
        np.asarray(shards.obs[g][j], dtype=np.float32) / 255.0,
        np.asarray(shards.scalars[g][j], dtype=np.float32),
        shards.valid[g][j].astype(np.int64),
        shards.cell[g][j].astype(np.int64),
        shards.action[g][j].astype(np.int64),
        np.int64(shards.defend_count[g][j]),
        shards.defend_cell[g][j].astype(np.int64),
        np.asarray(shards.entities[g][j], dtype=np.float32),
        shards.entity_mask[g][j].astype(np.int64),
        np.int64(shards.shoot_hit[g][j]),
        np.int64(shards.shoot_slot[g][j]),
        shards.shoot_intercept[g][j].astype(np.int64),
        np.int64(shards.shoot_spawn[g][j]),
        shards.goal_type[g][j].astype(np.int64),
        np.asarray(shards.goal_feat[g][j], dtype=np.float32),
        shards.goal_valid[g][j].astype(np.int64),
        shards.prev_action[g][j].astype(np.int64),
    )


def iter_batches(
    shards: ShardSet,
    batch: int,
    *,
    shuffle: bool,
    rng: np.random.Generator | None,
    keep: list[int] | None = None,
):
    """产出 `(x, s, v, c, a, dc, df, ent, em, hit, slot, inter, spawn)` 的 numpy 批次。

    shuffle 只用**传入的** rng ⇒ 与 arm/seed 配对；不 shuffle 时索引顺序即 `range(n)`。
    """
    order = np.asarray(keep if keep is not None else range(shards.total), dtype=np.int64)
    n = order.size
    if shuffle:
        if rng is None:
            raise ValueError("shuffle=True 必须显式给 rng（配对口径来自调用方，不在这里造）")
        rng.shuffle(order)
    for start in range(0, n, batch):
        idx = order[start : start + batch]
        rows = [_take(shards, *shards.locate(int(i))) for i in idx]
        cols = list(zip(*rows, strict=True))
        # 通用栈列：新增 `_take` 字段（如 S3′ 的 prev_action）不必再改这里——
        # 手写 cols[0..15] 漏一列的表现是「expected 17, got 16」，此前踩过。
        yield tuple(np.stack(col) for col in cols)


def _to_device(batch: tuple[np.ndarray, ...]) -> tuple[paddle.Tensor, ...]:
    return tuple(paddle.to_tensor(b) for b in batch)


# ------------------------------------------------------------------ 设备


def resolve_device(requested: str) -> tuple[str, bool]:
    """`--device` → `(place, use_dp)`；`place` 是 Paddle 的 'gpu'/'cpu'。

    torch 侧的 auto=多卡自动 DP，这里 auto **只取单卡**（多卡 DataParallel 的归约顺序与
    torch 不同，且双卡 parity 是 P3 交付门，不进探针）。显式 `cuda-dp` 才尝试多卡，
    卡数不足时降级并**响亮记日志**——不静默装作多卡。
    """
    dev = str(requested or "auto").strip().lower()
    has_gpu = bool(paddle.device.is_compiled_with_cuda()) and paddle.device.cuda.device_count() > 0
    n_gpu = int(paddle.device.cuda.device_count()) if has_gpu else 0
    if dev == "auto":
        return ("gpu" if has_gpu else "cpu"), False
    if dev in ("cuda", "gpu"):
        if not has_gpu:
            raise SystemExit(f"--device {dev} 但本机 Paddle 没有可用 GPU——改用 auto 或 cpu")
        return "gpu", False
    if dev in ("cuda-dp", "gpu-dp"):
        if not has_gpu:
            raise SystemExit(f"--device {dev} 但本机 Paddle 没有可用 GPU——改用 auto 或 cpu")
        if n_gpu < 2:
            print(f"[p1c-paddle] --device {dev} 但只有 {n_gpu} 张卡 ⇒ 降为单卡（记日志，不静默）",
                  flush=True)
            return "gpu", False
        return "gpu", True
    if dev == "cpu":
        return "cpu", False
    raise SystemExit(f"--device 只认 auto/cpu/gpu/cuda/cuda-dp，收到 {requested!r}")


class _DPWrap(nn.Layer):
    """DataParallel 的 forward 适配层：flat 臂的 `None` 输出换成空 tensor（同 torch 版）。"""

    def __init__(self, inner: P1cNet) -> None:
        super().__init__()
        self.inner = inner

    def forward(
        self,
        obs,
        scalars,
        ent,
        ent_mask,
        goal_type=None,
        goal_feat=None,
        goal_mask=None,
    ):
        tl, heat, action, slot = self.inner(
            obs, scalars, ent, ent_mask, goal_type, goal_feat, goal_mask
        )
        empty = paddle.zeros([0])
        return (
            empty if tl is None else tl,
            empty if heat is None else heat,
            action,
            empty if slot is None else slot,
        )


# ------------------------------------------------------------------ 评估 / 训练


def evaluate(
    model: nn.Layer,
    shards: ShardSet,
    batch: int,
    *,
    use_goals: bool,
    goal_cond: bool = False,
    device: str,
    head_split: bool = False,
    three_switch: bool = False,
    switch_threshold: float = 0.5,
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
    for raw in iter_batches(shards, batch, shuffle=False, rng=None):
        x, s, v, c, a, dc, df, ent, em, hit, slot, inter, spawn, gt, gf, gm, prev = _to_device(raw)
        if goal_cond:
            tl, heat, al, slot_logits = model(x, s, ent, em, gt, gf, gm)
        else:
            tl, heat, al, slot_logits = model(x, s, ent, em)
        pred_act_all.append(
            np.stack(
                [
                    al[:, :4].argmax(axis=-1).numpy(),
                    al[:, 4:7].argmax(axis=-1).numpy(),
                    al[:, 7:9].argmax(axis=-1).numpy(),
                ],
                axis=1,
            )
        )
        act_all.append(a.numpy())
        prev_act_all.append(prev.numpy())
        if head_split and not three_switch:
            switch_prob_all.append(F.sigmoid(al[:, 9]).numpy())
        if three_switch:
            three_prob_all.append(F.sigmoid(al[:, 9:12]).numpy())
        valid_all.append(v.numpy())
        cell_all.append(c.numpy())
        dc_all.append(dc.numpy())
        df_all.append(df.numpy())
        shoot_hit_all.append(hit.numpy())
        shoot_slot_all.append(slot.numpy())
        shoot_inter_all.append(inter.numpy())
        shoot_spawn_all.append(spawn.numpy())
        if slot_logits is not None and int(slot_logits.size) > 0:
            slot_pred_all.append(slot_logits.argmax(axis=-1).numpy())
        if use_goals and tl is not None and heat is not None and int(tl.size) > 0:
            probs_all.append(F.sigmoid(tl).numpy())
            heat_all.append(heat.reshape([heat.shape[0], TYPE_DIM, -1]).argmax(axis=-1).numpy())
    acts = np.concatenate(act_all, axis=0)
    pred_acts = np.concatenate(pred_act_all, axis=0)
    prev_acts = np.concatenate(prev_act_all, axis=0) if prev_act_all else None
    pred_acts_split = None
    if head_split and switch_prob_all and prev_acts is not None:
        sw = np.concatenate(switch_prob_all, axis=0) >= float(switch_threshold)
        pred_acts_split = np.where(sw[:, None], pred_acts, prev_acts)
    return compute_metrics(
        valid=np.concatenate(valid_all, axis=0),
        cells=np.concatenate(cell_all, axis=0),
        acts=acts,
        pred_acts=pred_acts,
        prev_acts=prev_acts,
        pred_acts_split=pred_acts_split,
        pred_switches=(np.concatenate(three_prob_all, axis=0) if three_switch and three_prob_all else None),
        defend_count=np.concatenate(dc_all, axis=0),
        defend_cell=np.concatenate(df_all, axis=0),
        shoot_hit=np.concatenate(shoot_hit_all, axis=0),
        shoot_slot=np.concatenate(shoot_slot_all, axis=0),
        shoot_inter=np.concatenate(shoot_inter_all, axis=0),
        shoot_spawn=np.concatenate(shoot_spawn_all, axis=0),
        probs=np.concatenate(probs_all, axis=0) if probs_all else None,
        heat_cell=np.concatenate(heat_all, axis=0) if heat_all else None,
        slot_pred=np.concatenate(slot_pred_all, axis=0) if slot_pred_all else None,
    )


def train_fold(
    arm: str,
    mode: str,
    fold: int,
    train_shards: ShardSet,
    val_shards: ShardSet,
    args: Any,
    place: str,
    use_dp: bool = False,
) -> dict[str, Any]:
    paddle.seed(args.seed + fold)
    goal_cond = mode == "goal_cond"
    if goal_cond and not train_shards.has_goal_tokens:
        raise ValueError(
            "--modes goal_cond 需要 --stream 语料的 goal_type/goal_feat/goal_valid；"
            "当前 corpus 没有这些文件"
        )
    rng = np.random.default_rng(args.seed + 100003 * fold + 17) if args.pair_rng else np.random.default_rng()
    net = P1cNet(
        arm,
        args.dropout,
        mode == "goal",
        action_goal=args.action_goal,
        detach_aux=args.detach_aux,
        goal_cond=goal_cond,
        head_split=bool(getattr(args, "head_split", False)),
        three_switch=bool(getattr(args, "three_switch", False)),
    )
    model: nn.Layer = paddle.DataParallel(_DPWrap(net)) if use_dp else net
    # `--pair-rng`：模型 init 若消耗 RNG，重置后 dropout mask 在臂间对齐（同 torch 侧语义）。
    if args.pair_rng:
        paddle.seed(args.seed + 200003 * fold + 29)
    opt = paddle.optimizer.AdamW(
        learning_rate=args.lr,
        parameters=model.parameters(),
        weight_decay=args.weight_decay,
    )
    if mode == "goal":
        counts = np.zeros(TYPE_DIM, dtype=np.float64)
        n = 0
        for g in train_shards.order:
            v = train_shards.valid[g][:, 1 : 1 + TYPE_DIM]
            counts += v.sum(axis=0)
            n += v.shape[0]
        pw = ((n - counts) / np.maximum(counts, 1.0)).clip(1.0, 10.0)
        type_pos_weight = paddle.to_tensor(pw.astype(np.float32))
    else:
        type_pos_weight = None
    history: list[dict[str, Any]] = []
    for epoch in range(1, args.epochs + 1):
        model.train()
        t0 = time.time()
        total_loss = 0.0
        comp_action = comp_type = comp_heat = comp_slot = 0.0
        n = 0
        keep = (
            spawn_drop_indices(train_shards, args.drop_spawn_decisions)
            if args.drop_spawn_decisions > 0
            else None
        )
        for raw in iter_batches(train_shards, args.batch, shuffle=True, rng=rng, keep=keep):
            x, s, v, c, a, dc, df, ent, em, _hit, slot, _inter, spawn, gt, gf, gm, prev = _to_device(raw)
            if goal_cond:
                tl, heat, al, slot_logits = model(x, s, ent, em, gt, gf, gm)
            else:
                tl, heat, al, slot_logits = model(x, s, ent, em)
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
                vt = paddle.cast(v[:, 1 : 1 + TYPE_DIM], "float32")
                type_l = F.binary_cross_entropy_with_logits(
                    tl, vt, pos_weight=type_pos_weight
                )
                valid_heat = paddle.cast(v[:, 1 : 1 + TYPE_DIM], "bool")
                # SHOOT/HUNT 目标只在开火帧监督（type presence 仍逐 tick）。
                spawn_b = paddle.cast(spawn, "bool")
                mask_cols = []
                for t in range(TYPE_DIM):
                    col = valid_heat[:, t]
                    if t in (SHOOT_IDX, HUNT_IDX):
                        col = paddle.logical_and(col, spawn_b)
                    mask_cols.append(col.unsqueeze(1))
                heat_mask = paddle.concat(mask_cols, axis=1)
                target = gaussian_target(c[:, 1 : 1 + TYPE_DIM], heat_mask, args.sigma)
                def_valid = valid_heat[:, DEFEND_IDX]
                dtarget = defend_target(df, dc, args.sigma)
                target[:, DEFEND_IDX] = paddle.where(
                    def_valid.reshape([-1, 1, 1]), dtarget, target[:, DEFEND_IDX]
                )
                bce = F.binary_cross_entropy_with_logits(
                    heat,
                    target,
                    reduction="none",
                    pos_weight=paddle.to_tensor(float(args.heat_pos_weight)),
                )
                heat_l = (bce * paddle.cast(heat_mask, "float32").reshape([heat_mask.shape[0], TYPE_DIM, 1, 1])).sum() / (
                    paddle.clip(paddle.cast(heat_mask, "float32").sum(), min=1) * BOARD * BOARD
                )
                slot_l = paddle.to_tensor(0.0)
                if slot_logits is not None:
                    valid_slot = paddle.logical_and(slot < ENEMY_SLOTS, spawn_b)
                    if bool(valid_slot.any()):
                        slot_l = F.cross_entropy(
                            paddle.masked_select(slot_logits, valid_slot.unsqueeze(1)).reshape([-1, ENEMY_SLOTS]),
                            paddle.masked_select(slot, valid_slot),
                        )
                loss = (
                    loss
                    + args.aux_type_weight * type_l
                    + args.aux_heat_weight * heat_l
                    + args.slot_weight * slot_l
                )
                comp_type += float(type_l.item()) * x.shape[0]
                comp_heat += float(heat_l.item()) * x.shape[0]
                comp_slot += float(slot_l.item()) * x.shape[0]
            loss.backward()
            opt.step()
            opt.clear_grad()
            total_loss += float(loss.item()) * x.shape[0]
            n += x.shape[0]
        val = evaluate(
            model, val_shards, args.batch, use_goals=mode == "goal",
            goal_cond=goal_cond, device=place,
            head_split=bool(getattr(args, "head_split", False)),
            three_switch=bool(getattr(args, "three_switch", False)),
            switch_threshold=float(getattr(args, "switch_threshold", 0.5)),
        )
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
            f"setP1d={val.get('set_p1d_precision', float('nan')):.3f} "
            f"setR1d={val.get('set_p1d_recall', float('nan')):.3f} "
            f"c5P={val.get('set_p1d_core_precision', float('nan')):.3f} "
            f"c5R={val.get('set_p1d_core_recall', float('nan')):.3f}",
            flush=True,
        )
    # 与 torch 腿同契约：fold0/goal 导出 base64-f32 权重（双生 job 被哪条腿领走都有产物）。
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
                "kind": f"p1c-{arm}-paddle",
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
                    "data": base64.b64encode(
                        np.ascontiguousarray(v.numpy(), dtype="<f4").tobytes()
                    ).decode("ascii"),
                }
                for k, v in raw.items()
            },
        }
        dest.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        print(f"[p1c-paddle] exported weights -> {dest} ({len(raw)} params)", flush=True)
    return {"arm": arm, "mode": mode, "fold": fold, "history": history, "val": history[-1]["val"]}


def main() -> None:
    args = build_parser().parse_args()
    root = Path(__file__).resolve().parents[2]
    corpus = Path(args.corpus)
    if not corpus.is_absolute():
        corpus = root / corpus
    out = Path(args.out)
    if not out.is_absolute():
        out = root / out
    os.makedirs(out, exist_ok=True)
    random.seed(args.seed)
    np.random.seed(args.seed)
    place, use_dp = resolve_device(args.device)
    paddle.set_device(place)
    paddle.seed(args.seed)
    print(
        f"[p1c-paddle] backend=paddle place={place} dp={use_dp} "
        f"paddle={paddle.__version__} workers={args.workers}(忽略：单进程切片) corpus={corpus}",
        flush=True,
    )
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
        "backend": "paddle",
        "corpus": str(corpus),
        "n_samples": int(manifest["samples"]),
        "games": len(all_games),
        "folds": args.folds,
        "split_seed": split_seed,
        "device_actual": f"{place}-dp" if use_dp else place,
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
                print(
                    f"[{arm}/{mode}] fold {k}: train={train_shards.total} val={val_shards.total}",
                    flush=True,
                )
                res = train_fold(
                    arm, mode, k, train_shards, val_shards, args, place, use_dp=use_dp
                )
                results.append(res)
                report["results"].setdefault(f"{arm}/{mode}", []).append(res)
            summary = summarize(results)
            report["results"].setdefault("summary", {})[f"{arm}/{mode}"] = summary
            print(f"[{arm}/{mode}] summary {json.dumps(summary, ensure_ascii=False)}", flush=True)
    dump_report(out, report)
    md = [
        "# P1c v2 goal/action probe (paddle)",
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
