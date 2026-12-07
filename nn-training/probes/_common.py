"""probes/_common.py — 探针公共层（2026-12-07）：设备 / DataLoader / 报告落盘统一口径。

为什么需要：P1c 曾踩过两个各花一次云机往返的坑——`torch.arange/full` 没跟 `cells` 同
设备（goal 首次上 CUDA 当场炸）、`DataLoader(num_workers=0)` 让主进程做逐样本
numpy→tensor（T4×2 每 epoch 50s，开 3 worker 后 30s）。新探针不应各写一遍。

依赖面：torch + stdlib；不 import `common.*`（探针在云机按 job code.zip 独立执行）。
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

import torch
from torch.utils.data import DataLoader


def resolve_workers(requested: int, *, cuda: bool) -> int:
    """`--workers`：-1=auto（CUDA 留 1 核给主进程，CPU=0）；显式值原样返回。"""
    if requested >= 0:
        return int(requested)
    if not cuda:
        return 0
    return max(1, min(4, (os.cpu_count() or 2) - 1))


def resolve_device(requested: str) -> tuple[torch.device, str, bool]:
    """`--device auto|cpu|cuda|cuda-dp` → `(device, 标签, 是否 DataParallel)`。

    `auto`：多卡 → `cuda-dp`，单卡 → `cuda`，否则 `cpu`。显式 `cuda/cuda-dp` 缺卡时
    响亮退出（不静默降级）。
    """
    dev = str(requested or "auto").strip().lower()
    if dev == "auto":
        if not torch.cuda.is_available():
            dev = "cpu"
        else:
            dev = "cuda-dp" if torch.cuda.device_count() > 1 else "cuda"
    if dev in ("cuda", "cuda-dp") and not torch.cuda.is_available():
        raise SystemExit(f"--device {dev} 但本机没有可用 CUDA——改用 auto 或 cpu")
    if dev == "cuda-dp" and torch.cuda.device_count() < 2:
        raise SystemExit("--device cuda-dp 但可用 CUDA 卡少于 2 张——改用 auto 或 cuda")
    use_dp = dev == "cuda-dp"
    return torch.device("cuda" if use_dp else dev), dev, use_dp


def make_loader(
    dataset: Any,
    *,
    batch_size: int,
    shuffle: bool,
    workers: int,
    cuda: bool,
    generator: torch.Generator | None = None,
) -> DataLoader:
    """统一 DataLoader 参数：多 worker 时 pin_memory / persistent_workers / prefetch。

    索引仍由主进程的 `generator` 决定 ⇒ 样本顺序与 workers=0 相同（数值可复现）。
    """
    kw: dict[str, Any] = {"num_workers": int(workers)}
    if workers > 0:
        kw.update(pin_memory=bool(cuda), persistent_workers=True, prefetch_factor=2)
    return DataLoader(
        dataset, batch_size=batch_size, shuffle=shuffle, generator=generator, **kw
    )


def dump_report(out: Path, report: dict) -> None:
    """原子写 `report.json`（半截报告比没有更糟：读取方会把它当完整结果）。"""
    out.mkdir(parents=True, exist_ok=True)
    p = out / "report.json"
    tmp = p.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, p)
