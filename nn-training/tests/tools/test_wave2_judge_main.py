from __future__ import annotations

import json
from collections.abc import Iterable
from pathlib import Path
from types import ModuleType
from typing import Literal, TypedDict, cast

import pytest

from tests.tools.probe_loader import load_probe


# P0-8 第一百五十八刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)




WJ = cast(ModuleType, load_probe("wave2_judge"))


class _Reports(TypedDict):
    healthy: str
    missing: str
    thin: str
    unhealthy: str


_Variant = Literal["healthy", "missing", "thin", "unhealthy"]


def _reports() -> _Reports:
    return cast(
        _Reports,
        json.loads(
            Path(__file__).with_name("wave2_judge_reports.json").read_text(encoding="utf-8")
        ),
    )


def _write_jsonl(path: Path, rows: Iterable[dict[str, object]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")


def _game(arm: str, it: int, seed: int) -> dict[str, object]:
    idx = seed - WJ.SEED0
    lane_shift = {"b0": 0, "b1": -3, "b2": 2}[arm]
    move_shift = {"b0": 0, "b1": 1, "b2": -1}[arm]
    return {
        "event": "eval",
        "iter": 0,
        "ckpt_sha16": f"{arm}-it{it}",
        "wver": f"{arm}-it{it}",
        "seed": seed,
        "ticks": 99 + idx % 5,
        "onLaneTicks": 12 + idx % 11 + lane_shift + (it - 30) // 5,
        "onLaneMoveTicks": 4 + idx % 5 + move_shift,
        "onLaneHoldFireTicks": 2 + idx % 3,
        "win": int(idx % 4 != 0),
        "outcome": "max_ticks" if idx == 127 else "stage_clear",
        "playerDamageTaken": 0 if idx % 7 == 0 else 20 + idx % 31,
        "kills": 2 + idx % 4,
        "playerShots": 8 + idx % 9,
        "cellsVisited": 40 + idx % 23,
        "stuckTicks": idx % 6,
    }


def _daily_game(arm: str, it: int, seed: int) -> dict[str, object]:
    row = _game(arm, it, WJ.SEED0 + (seed - 860001))
    row["iter"] = it
    row["seed"] = seed
    return row


def _prepare(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    variant: _Variant,
) -> int:
    ledgers = {it: tmp_path / f"judge-it{it}" / "eval_log.jsonl" for it in WJ.ITS}
    daily = {arm: tmp_path / arm / "daily" / "eval_log.jsonl" for arm in WJ.ARMS}
    wmap = {f"{arm}-it{it}": (arm, it) for arm in WJ.ARMS for it in WJ.ITS}
    _set(monkeypatch, WJ, ROOT=tmp_path)
    _set(monkeypatch, WJ, LEDGERS=ledgers)
    _set(monkeypatch, WJ, DAILY_LEDGER=daily)
    _set(monkeypatch, WJ, key_map=lambda: (wmap, []))
    if variant == "missing":
        return 0

    count = 1 if variant == "thin" else WJ.GAMES_PER_ARM
    for it in WJ.ITS:
        rows = [_game(arm, it, WJ.SEED0 + idx) for arm in WJ.ARMS for idx in range(count)]
        if variant == "unhealthy" and it == 35:
            rows = [
                row
                for row in rows
                if not (row["ckpt_sha16"] == "b2-it35" and row["seed"] == 862300)
            ]
            unknown = _game("b2", it, 862300)
            unknown["ckpt_sha16"] = "unknown"
            rows.append(unknown)
        _write_jsonl(ledgers[it], rows)

    if variant != "thin":
        for arm in WJ.ARMS:
            if variant == "unhealthy" and arm == "b2":
                continue
            rows = [
                _daily_game(arm, it, 860001 + idx) for it in (25, 30, 35, 40) for idx in range(20)
            ]
            _write_jsonl(daily[arm], rows)
        _write_jsonl(
            tmp_path / "tmp" / "h4-lane-b1" / "training_log.jsonl",
            [
                {"event": "kickstart_burn", "streak": 3, "mode": "baseline"},
                {"event": "other", "streak": 99, "mode": "ignored"},
                {"event": "kickstart_burn", "streak": 5, "mode": "paired"},
            ],
        )
        with (tmp_path / "tmp" / "h4-lane-b1" / "training_log.jsonl").open(
            "a", encoding="utf-8"
        ) as fh:
            fh.write("{broken\n")
        _write_jsonl(
            tmp_path / "tmp" / "h4-lane-b2" / "training_log.jsonl",
            [{"event": "kickstart_burn", "streak": 2, "mode": "baseline"}],
        )
    return 0 if variant == "healthy" else 1


def _run(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    variant: _Variant,
) -> None:
    expected_code = _prepare(monkeypatch, tmp_path, variant)
    assert WJ.main() == expected_code
    captured = capsys.readouterr()
    assert captured.err == ""
    # 报告里的路径随平台用 `\` 或 `/`；夹具统一按 POSIX 分隔符写，比较前归一化。
    assert captured.out.replace(str(tmp_path), "<TMP>").replace("\\", "/") == _reports()[variant]


def test_main_healthy_report(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _run(monkeypatch, tmp_path, capsys, "healthy")


def test_main_missing_ledgers_is_a_successful_skip(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _run(monkeypatch, tmp_path, capsys, "missing")


def test_main_thin_rows_report_insufficient_tail_points(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _run(monkeypatch, tmp_path, capsys, "thin")


def test_main_unhealthy_rows_and_missing_daily_ledger(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _run(monkeypatch, tmp_path, capsys, "unhealthy")
