"""S2 外部 goal token：ShardSet 装载 + goal_cond 前向契约。

守两件事：
  ① 流式语料的 goal_type/goal_feat/goal_valid 能被共享装载层读成 [n,4]/[n,4,8]；
  ② goal_cond 动作头只吃外部 token，前向 shape 是 [B,9]，缺 token 必须响亮失败；
  ③ 旧（非 stream）语料没有 goal_* ⇒ `has_goal_tokens=False`，训练侧才能 fail-closed。
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import torch

NN_ROOT = Path(__file__).resolve().parents[2]
PROBES = NN_ROOT / "probes"
for p in (NN_ROOT, PROBES):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))


def _load(name: str) -> Any:
    """按文件路径装载探针模块（与既有 probes 测试同款：ty 不解析动态导入）。"""
    spec = importlib.util.spec_from_file_location(f"_under_test_{name}", PROBES / f"{name}.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


_common = _load("p1c_common")
_torch_probe = _load("p1c_v2_goal_action")
ShardSet = _common.ShardSet
P1cNet = _torch_probe.P1cNet
ShardDataset = _torch_probe.ShardDataset


def _write_corpus(root: Path, *, with_goals: bool) -> None:
    n = 4
    for sub in ("obs", "scalars", "label_valid", "label_cell", "action"):
        (root / sub).mkdir(parents=True)
    np.save(root / "obs/game00.npy", np.zeros((n, 17, 26, 26), dtype=np.uint8))
    np.save(root / "scalars/game00.npy", np.zeros((n, 46), dtype=np.float32))
    np.save(root / "label_valid/game00.npy", np.zeros((n, 8), dtype=np.uint8))
    np.save(root / "label_cell/game00.npy", np.zeros((n, 8), dtype=np.uint16))
    np.save(root / "action/game00.npy", np.zeros((n, 3), dtype=np.uint8))
    if not with_goals:
        return
    for sub in ("goal_type", "goal_feat", "goal_valid"):
        (root / sub).mkdir()
    gt = np.zeros((n, 4), dtype=np.uint8)
    gt[:, 0] = [3, 6, 1, 0]
    gt[:, 1] = [6, 3, 0, 0]
    gf = np.zeros((n, 4, 8), dtype=np.float32)
    gm = (gt > 0).astype(np.uint8)
    np.save(root / "goal_type/game00.npy", gt)
    np.save(root / "goal_feat/game00.npy", gf)
    np.save(root / "goal_valid/game00.npy", gm)


def test_shardset_loads_goal_tokens(tmp_path: Path) -> None:
    _write_corpus(tmp_path, with_goals=True)
    sh = ShardSet(tmp_path, [0])
    assert sh.has_goal_tokens is True
    assert sh.goal_type[0].shape == (4, 4)
    assert sh.goal_feat[0].shape == (4, 4, 8)
    assert sh.goal_valid[0].shape == (4, 4)
    row = ShardDataset(sh)[0]
    # 18 = 13 个旧列 + gt/gf/gm + index + prev_action（S3′ 后追加，列序见 __getitem__）
    assert len(row) == 18
    assert row[13].shape == (4,)
    assert row[14].shape == (4, 8)
    assert row[15].shape == (4,)
    assert row[17].shape == (3,)


def test_old_corpus_without_goal_tokens_fails_closed(tmp_path: Path) -> None:
    _write_corpus(tmp_path, with_goals=False)
    sh = ShardSet(tmp_path, [0])
    assert sh.has_goal_tokens is False
    assert sh.goal_type[0].shape == (4, 4)
    assert int(sh.goal_valid[0].sum()) == 0


def test_paddle_iter_batches_carries_goal_tokens(tmp_path: Path) -> None:
    """Paddle 腿的 batch 契约：最后一个 batch 元组仍带 3 个 goal 字段，不能退回 13 元组。"""
    _write_corpus(tmp_path, with_goals=True)
    iter_batches = _load("p1c_v2_goal_action_paddle").iter_batches

    raw = next(iter_batches(ShardSet(tmp_path, [0]), 2, shuffle=False, rng=None))
    # 17 = 13 个旧列 + gt/gf/gm + prev_action；`iter_batches` 按 `_take` 通用栈列，不手列下标
    assert len(raw) == 17
    assert raw[13].shape == (2, 4)
    assert raw[14].shape == (2, 4, 8)
    assert raw[15].shape == (2, 4)
    assert raw[16].shape == (2, 3)


def test_goal_cond_actually_reads_external_token() -> None:
    """活性钉子：换掉 goal token 必须改变动作 logits，防止 goal 分支静默变 no-op。"""
    torch.manual_seed(0)
    net = P1cNet("unet", 0.0, False, goal_cond=True).eval()
    obs = torch.zeros(1, 17, 26, 26)
    scalars = torch.zeros(1, 46)
    ent = torch.zeros(1, 17, 16)
    em = torch.zeros(1, 17)
    gt = torch.tensor([[3, 6, 0, 0]], dtype=torch.long)
    gf = torch.zeros(1, 4, 8)
    gm = torch.tensor([[1, 1, 0, 0]], dtype=torch.long)
    with torch.no_grad():
        a = net(obs, scalars, ent, em, gt, gf, gm)[2]
        gf2 = gf.clone()
        gf2[:, :, 0] = 0.8
        gt2 = gt.clone()
        gt2[:, 0] = 1
        b = net(obs, scalars, ent, em, gt2, gf2, gm)[2]
    assert not torch.allclose(a, b), "goal token 扰动没有改变动作 logits"


def test_goal_cond_forward_and_missing_token_guard() -> None:
    net = P1cNet("unet", 0.0, False, goal_cond=True)
    obs = torch.zeros(2, 17, 26, 26)
    scalars = torch.zeros(2, 46)
    ent = torch.zeros(2, 17, 16)
    em = torch.zeros(2, 17)
    gt = torch.tensor([[3, 6, 0, 0], [1, 0, 0, 0]], dtype=torch.long)
    gf = torch.zeros(2, 4, 8)
    gm = torch.tensor([[1, 1, 0, 0], [1, 0, 0, 0]], dtype=torch.long)
    out = net(obs, scalars, ent, em, gt, gf, gm)
    assert out[0] is None and out[1] is None and out[3] is None
    assert out[2].shape == (2, 9)
    with pytest.raises(ValueError, match="goal_type"):
        net(obs, scalars, ent, em)
