"""course_lint：`eval_stages` 与 `eval_games_per_stage` 必须成对（P-A.3，2026-12-03）。

背景：2026-12-01 云机 A 层整段静默关闭，5 门 hier-option 课丢 4 个评估点。根因是三处
缺省（CourseConfig 0 / RLConfig 10 / CLI 2）——「有语料、没局数」不该靠人记得。
本文件钉住 lint 的判据：显式写 0 是合法「关闭」，漏写才是 error。
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from common.jsonc import load
from tools.course_lint import lint_course


def _has_games_error(errors: list[str]) -> bool:
    return any("eval_games_per_stage" in e for e in errors)


def test_stages_without_games_is_error() -> None:
    errs, _ = lint_course({"mode": "per-tick", "eval_stages": "0-1"})
    assert _has_games_error(errs)


def test_explicit_zero_is_a_legal_off_switch() -> None:
    errs, _ = lint_course({"mode": "per-tick", "eval_stages": "0-1", "eval_games_per_stage": 0})
    assert not _has_games_error(errs)


def test_no_stages_no_games_is_fine() -> None:
    """不评语的课（纯训练 / BC）不需要局数。"""
    errs, _ = lint_course({"mode": "per-tick"})
    assert not _has_games_error(errs)


def test_intent_course_with_both_keys_is_clean() -> None:
    errs, _ = lint_course(
        {"mode": "intent", "eval_stages": "2000-2034", "eval_games_per_stage": 10}
    )
    assert not _has_games_error(errs)


def test_all_curricula_lint_clean() -> None:
    """存量 369 门全绿（P-A.3 落地时已补上最后 5 门）。"""
    bad: dict[str, list[str]] = {}
    for p in sorted((ROOT / "curricula").glob("*.jsonc")):
        if p.name.endswith(".bc.jsonc"):
            continue
        errs, _ = lint_course(load(str(p)))
        if errs:
            bad[p.name] = errs
    assert bad == {}
