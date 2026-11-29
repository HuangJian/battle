"""产物行与 pending 映射入口的 P0-3 契约：一个 spec 入参、字段闭集、frozen + kw_only。"""

from __future__ import annotations

import dataclasses
import inspect

import pytest

from remote import artifacts, course_cache

CASES = (
    (
        artifacts.MetricsRowSpec,
        artifacts.metrics_row,
        ("agg", "report", "wall_sec", "ppo_sec", "rollout_sec", "steps", "chunks", "extra"),
    ),
    (
        course_cache.PendingSpec,
        course_cache.record_pending,
        ("cache_root", "course_fp", "job_id", "it", "run_id", "weights", "opt", "log"),
    ),
)


@pytest.mark.parametrize(("spec_type", "writer", "fields"), CASES)
def test_artifact_writer_takes_one_closed_spec(spec_type, writer, fields) -> None:
    assert tuple(field.name for field in dataclasses.fields(spec_type)) == fields
    assert list(inspect.signature(writer).parameters) == ["spec"]


@pytest.mark.parametrize(("spec_type", "writer", "fields"), CASES)
def test_artifact_spec_is_frozen_and_keyword_only(spec_type, writer, fields) -> None:
    del writer, fields
    params = inspect.signature(spec_type).parameters
    assert params
    assert {param.kind for param in params.values()} == {inspect.Parameter.KEYWORD_ONLY}
    values = {field.name: None for field in dataclasses.fields(spec_type)}
    spec = spec_type(**values)
    with pytest.raises(dataclasses.FrozenInstanceError):
        spec.__setattr__(next(iter(values)), object())
