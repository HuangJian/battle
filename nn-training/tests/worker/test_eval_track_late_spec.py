"""`reconcile_late_eval_rows` 的 P0-3 契约：一个 spec 入参、字段闭集、frozen + kw_only。

为什么这八个位置位值得一个对象：`key16` 与 `it` 互换后一条账本行都读不到，函数返回 0，
而 0 的语义正是「没有缺口」；`rollout_winrate` 与 `course_fp` 互换会静默把血缘写进读数位；
`append_row` / `log_line` 是两个形状不同的可调用（收 dict / 收 str）。这些都不抛。
"""

from __future__ import annotations

import dataclasses
import inspect
from pathlib import Path

import pytest

from worker.eval_track import LateEvalSpec, reconcile_late_eval_rows

FIELDS = (
    "eval_jsonl",
    "key16",
    "it",
    "pairs",
    "append_row",
    "rollout_winrate",
    "course_fp",
    "log_line",
)


def test_late_eval_writer_takes_one_closed_spec() -> None:
    assert tuple(field.name for field in dataclasses.fields(LateEvalSpec)) == FIELDS
    assert list(inspect.signature(reconcile_late_eval_rows).parameters) == ["spec"]


def test_late_eval_spec_is_frozen_and_keyword_only() -> None:
    params = inspect.signature(LateEvalSpec).parameters
    assert params
    assert {param.kind for param in params.values()} == {inspect.Parameter.KEYWORD_ONLY}
    spec = LateEvalSpec(
        eval_jsonl=Path("eval_log.jsonl"),
        key16="wver",
        it=1,
        pairs=[],
        append_row=lambda row: None,
        rollout_winrate=None,
        course_fp=None,
        log_line=lambda msg: None,
    )
    with pytest.raises(dataclasses.FrozenInstanceError):
        spec.__setattr__("key16", "other")
