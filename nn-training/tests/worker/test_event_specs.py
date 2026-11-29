"""事件写入口的 P0-3 契约：一个 spec 入参、字段闭集、frozen + kw_only。"""

from __future__ import annotations

import dataclasses
import inspect

import pytest

from worker import events

CASES = (
    (
        events.PairedKillSpec,
        events.write_paired_kill,
        ("jsonl_path", "it", "streak", "peer", "delta_pp", "own", "peer_wr", "margin_pp"),
    ),
    (
        events.RolloutEndSpec,
        events.write_rollout_end,
        (
            "jsonl_path",
            "args",
            "it",
            "report",
            "rollout_sec",
            "rotation",
            "volume_stage_stats",
            "greedy_quota_stats",
        ),
    ),
    (
        events.CircuitBreakSpec,
        events.write_circuit_break,
        ("jsonl_path", "it", "tripped", "agg", "kl_streak", "ent_streak", "report", "args"),
    ),
)


@pytest.mark.parametrize(("spec_type", "writer", "fields"), CASES)
def test_event_writer_takes_one_closed_spec(spec_type, writer, fields) -> None:
    assert tuple(field.name for field in dataclasses.fields(spec_type)) == fields
    assert list(inspect.signature(writer).parameters) == ["spec"]


@pytest.mark.parametrize(("spec_type", "writer", "fields"), CASES)
def test_event_spec_is_frozen_and_keyword_only(spec_type, writer, fields) -> None:
    del writer, fields
    params = inspect.signature(spec_type).parameters
    assert params
    assert {param.kind for param in params.values()} == {inspect.Parameter.KEYWORD_ONLY}
    values = {field.name: None for field in dataclasses.fields(spec_type)}
    spec = spec_type(**values)
    with pytest.raises(dataclasses.FrozenInstanceError):
        spec.__setattr__(next(iter(values)), object())
