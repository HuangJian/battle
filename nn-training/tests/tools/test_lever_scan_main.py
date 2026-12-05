from __future__ import annotations

import json
from pathlib import Path
from types import ModuleType
from typing import cast

import pytest

from tests.tools.probe_loader import load_probe


# P0-8 第一百五十七刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)




probe = cast(ModuleType, load_probe("lever_scan"))


def _expected_report() -> str:
    return cast(
        str,
        json.loads(Path(__file__).with_name("lever_scan_report.json").read_text(encoding="utf-8"))[
            "stdout"
        ],
    )


def _row(arm: int, offset: int) -> dict[str, object]:
    ticks = 1000 + arm * 100 + offset * 100
    lane = ticks // (20 - arm * 2)
    return {
        "outcome": "stage_clear" if offset == 0 else "gameover",
        "ticks": ticks,
        "onLaneTicks": lane,
        "onLaneMoveTicks": lane // 2,
        "onLaneHoldFireTicks": lane // 4,
        "onLaneExemptTicks": lane // 3,
        "kills": 20 + arm if offset == 0 else 10 + arm,
        "playerShots": 100 + arm * 10 + offset * 5,
        "cellsVisited": 200 + arm * 20 + offset * 10,
        "playerDamageTaken": 100 + arm * 50 + offset * 50,
        "dmgFirst600": 20 + arm * 10 + offset * 10,
        "dangerTicks": 30 + arm * 5 + offset * 5,
        "stuckTicks": 3 + arm + offset,
        "firstKillTick": 50 + arm * 10 + offset * 10,
        "playerHpRatio": 0.8 - arm * 0.1 - offset * 0.2,
        "idleTicks": ticks // 10 + arm,
        "moveHist": [1 + arm, 2 + offset, 3 + arm, 4 + offset, 5],
    }


def _patch_corpus(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    *,
    unknown: int = 0,
    problems: tuple[str, ...] = (),
) -> None:
    ledgers = {it: tmp_path / f"judge_it{it}.jsonl" for it in probe.WJ.ITS}
    for path in ledgers.values():
        path.touch()
    rows = {arm: [_row(i, offset) for offset in range(2)] for i, arm in enumerate(probe.WJ.ARMS)}
    iterations = {path: it for it, path in ledgers.items()}
    _set(monkeypatch, probe.WJ, LEDGERS=ledgers)
    _set(monkeypatch, probe.WJ, key_map=lambda: ({}, list(problems)))

    def load_rows(path: Path, _wmap: dict[str, tuple[str, int]]):
        it = iterations[path]
        part = {
            arm: {(it, i): row for i, row in enumerate(arm_rows)} for arm, arm_rows in rows.items()
        }
        return part, unknown if it == probe.WJ.ITS[0] else 0

    _set(monkeypatch, probe.WJ, load_rows=load_rows)
    nn_root = tmp_path / "nn"
    root = tmp_path / "repo"
    _set(monkeypatch, probe, NN_ROOT=nn_root)
    _set(monkeypatch, probe, ROOT=root)
    curricula = nn_root / "curricula"
    curricula.mkdir(parents=True)
    (curricula / "h5a-earlydmg.jsonc").write_text(
        json.dumps({"level": "c05", "iters": 2}), encoding="utf-8"
    )
    leg = root / "tmp" / "h5a-earlydmg" / "eval_log.jsonl"
    leg.parent.mkdir(parents=True)
    leg.write_text(
        "\n".join(
            json.dumps(row)
            for row in (
                {"event": "eval", "iter": 0, "win": 1, "playerDamageTaken": 100, "dmgFirst600": 20},
                {
                    "event": "eval",
                    "iter": 1,
                    "win": 0.5,
                    "playerDamageTaken": 80,
                    "dmgFirst600": 10,
                },
            )
        )
        + "\n",
        encoding="utf-8",
    )


def test_main_full_report_characterization(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _patch_corpus(monkeypatch, tmp_path)

    assert probe.main() == 0

    captured = capsys.readouterr()
    assert captured.err == ""
    assert captured.out == _expected_report()


@pytest.mark.parametrize(
    ("unknown", "problems", "exit_code"),
    [(1, (), 1), (0, ("重复权重",), 1)],
)
def test_main_diagnostics_set_failure_exit(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    unknown: int,
    problems: tuple[str, ...],
    exit_code: int,
) -> None:
    _patch_corpus(monkeypatch, tmp_path, unknown=unknown, problems=problems)

    assert probe.main() == exit_code

    out = capsys.readouterr().out
    expected = _expected_report()
    if unknown:
        expected = expected.replace("未知权重键 0 行", f"未知权重键 {unknown} 行")
    if problems:
        expected = f"  ✗ 权重定位：{problems[0]} ⇒ 面板不可信\n" + expected
    assert out == expected
