"""权重下发入口的 P0-3 契约：一个 spec 入参、字段闭集、frozen + kw_only。"""

from __future__ import annotations

import dataclasses
import inspect

import pytest

from common import weights_client

CASES = (
    (
        weights_client.PostWeightsSpec,
        weights_client.post_weights,
        ("url", "auth_key", "iter_id", "sha", "weights_bytes", "timeout", "kind", "course"),
    ),
    (
        weights_client.RefreshWeightsSpec,
        weights_client.refresh_weights,
        ("node", "iter_id", "wver", "weights_bytes", "timeout", "kind", "err", "log"),
    ),
)


@pytest.mark.parametrize(("spec_type", "writer", "fields"), CASES)
def test_weights_writer_takes_one_closed_spec(spec_type, writer, fields) -> None:
    assert tuple(field.name for field in dataclasses.fields(spec_type)) == fields
    assert list(inspect.signature(writer).parameters) == ["spec"]


@pytest.mark.parametrize(("spec_type", "writer", "fields"), CASES)
def test_weights_spec_is_frozen_and_keyword_only(spec_type, writer, fields) -> None:
    del writer, fields
    params = inspect.signature(spec_type).parameters
    assert params
    assert {param.kind for param in params.values()} == {inspect.Parameter.KEYWORD_ONLY}
    values = {field.name: None for field in dataclasses.fields(spec_type)}
    spec = spec_type(**values)
    with pytest.raises(dataclasses.FrozenInstanceError):
        spec.__setattr__(next(iter(values)), object())
