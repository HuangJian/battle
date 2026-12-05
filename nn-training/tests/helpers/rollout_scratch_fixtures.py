"""Shared rollout scratch and round-context fixtures."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

import common.scratch as scratch
from common import game_watch
from common.protocol import INIT_WEIGHTS_NAME
from tests.helpers.iter_exec import stub_exec


# P0-8 第一百六十一刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)




#: 桩导出器：**照真导出器的形状**落盘（shard 在 `--out` **里面**，不是平铺），并把 `--weights`
#: 原样打出来 —— 换根有没有生效（`--weights` 指向 scratch）就靠这一行断言。
_STUB = """\
import json, sys
from pathlib import Path
a = sys.argv[1:]
def val(flag):
    return a[a.index(flag) + 1] if flag in a else ""
print("weights=" + val("--weights"))
mark = val("--mark")
if mark:
    with open(mark, "a", encoding="utf-8") as f:
        f.write("run\\n")
out = Path(val("--out"))
out.mkdir(parents=True, exist_ok=True)
stage, seed, wver = int(val("--stages")), int(val("--seeds")), val("--wver")
d = out / f"rl_s{stage}_seed{seed}"
d.mkdir(parents=True, exist_ok=True)
(d / "manifest.json").write_text(json.dumps({"stage": stage, "seed": seed, "wver": wver}))
(out / "_rl_report.json").write_text(json.dumps({
    "games": 1, "winRate": 1.0, "outcomes": {"stage_clear": 1},
    "totalSamples": 3, "totalTicks": 30, "scoreList": [1.0],
    "dimLists": {"kills": [2.0]},
}))
print("stub ok")
"""


def local_root(tmp_path: Path) -> Path:
    """假「节点本地盘」（候选链里唯一那一档）。"""
    root = tmp_path / "local-disk"
    root.mkdir(exist_ok=True)
    return root


def watchdog(monkeypatch: pytest.MonkeyPatch) -> None:
    """假 bun（本进程 python）+ 快轮询（生产 0.5s）。"""
    _set(monkeypatch, game_watch, GAME_POLL_SEC=0.05)
    stub_exec(monkeypatch, bun=sys.executable, ver="")


def stub_spec(
    tmp_path: Path, games: list[tuple[int, int]], *, with_weights: bool = True, mark: Path | None = None
) -> dict:
    stub = tmp_path / "stub_exporter.py"
    stub.write_text(_STUB, encoding="utf-8")
    argv = []
    for i, (st, sd) in enumerate(games):
        one = [str(stub), "--out", f"w{i}", "--stages", str(st), "--seeds", str(sd), "--wver", "W" * 64]
        if with_weights:
            one += ["--weights", INIT_WEIGHTS_NAME]
        if mark is not None:
            one += ["--mark", str(mark)]
        argv.append(one)
    return {
        "argv": argv,
        "wver": "W" * 64,
        "workers": 2,
        "game_timeout_sec": 3.0,
        "bun": sys.executable,
    }


def job_dir(tmp_path: Path, *, with_weights: bool = True) -> Path:
    job = tmp_path / "job"
    job.mkdir(exist_ok=True)
    if with_weights:
        (job / INIT_WEIGHTS_NAME).write_text('{"w": 1}', encoding="utf-8")
    return job


def only_candidate(monkeypatch: pytest.MonkeyPatch, root: Path) -> None:
    """候选链只留一个假本地盘（真 POSIX 候选在 Windows/CI 上不可控）。"""
    _set(monkeypatch, scratch, SCRATCH_CANDIDATES=(str(root),))
