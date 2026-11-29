"""取消环与优先级问询的 P0-3 契约：一个 spec 入参、字段闭集、frozen + kw_only。

`CancelWatchSpec` 的两个 `threading.Event` 是这道护栏的全部语义（见该类 docstring）；
`PriorityAsk` 的 `held` / `computing` / `ready_upload` 是同型异义的三个「本机在拿什么」槽位。
"""

from __future__ import annotations

import dataclasses
import inspect
import threading

import pytest

from remote import job_lifecycle

CASES = (
    (
        job_lifecycle.PriorityAsk,
        job_lifecycle.request_priority,
        ("base_url", "token", "worker_id", "held", "computing", "ready_upload", "timeout", "log"),
    ),
    (
        job_lifecycle.CancelWatchSpec,
        job_lifecycle.start_cancel_watcher,
        ("base_url", "token", "jid", "stop", "cancelled", "interval", "timeout", "log"),
    ),
)


@pytest.mark.parametrize(("spec_type", "entry", "fields"), CASES)
def test_job_lifecycle_entry_takes_one_closed_spec(spec_type, entry, fields) -> None:
    assert tuple(field.name for field in dataclasses.fields(spec_type)) == fields
    assert list(inspect.signature(entry).parameters) == ["spec"]


@pytest.mark.parametrize(("spec_type", "entry", "fields"), CASES)
def test_job_lifecycle_spec_is_frozen_and_keyword_only(spec_type, entry, fields) -> None:
    del entry, fields
    params = inspect.signature(spec_type).parameters
    assert params
    assert {param.kind for param in params.values()} == {inspect.Parameter.KEYWORD_ONLY}
    spec = spec_type(**{field.name: None for field in dataclasses.fields(spec_type)})
    with pytest.raises(dataclasses.FrozenInstanceError):
        spec.__setattr__(next(iter(params)), object())


def test_cancel_watch_keeps_its_two_events_distinct() -> None:
    """`stop` 与 `cancelled` 是两个字段：合成一个就没法表达「收工」与「已被人赢下」。"""
    stop, cancelled = threading.Event(), threading.Event()
    spec = job_lifecycle.CancelWatchSpec(
        base_url="http://hub", token="t", jid="job-1", stop=stop, cancelled=cancelled
    )
    assert spec.stop is stop and spec.cancelled is cancelled and stop is not cancelled
