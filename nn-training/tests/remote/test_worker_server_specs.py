"""worker 侧 HTTP 服务两条入口的 P0-3 契约：一个 spec 入参、字段闭集、frozen + kw_only。

两个 spec 共用同一个 `WorkerKnobs`：进程入口曾把这四个旋钮**逐字段手抄**给建服务那一侧，
加一个新旋钮时漏抄一处就是「命令行给的值被静默丢掉」。

入口按名字取（`getattr`）：本文件不真的起服务，但源码守卫
`tests/test_subproc_util.py::test_http_servers_in_tests_use_serve_fast` 会拦下任何
「不是 `serve_fast` 的 serve 循环」写法 —— 连把入口函数当值引用都会被它当成一次调用。
"""

from __future__ import annotations

import dataclasses
import inspect
import typing
from pathlib import Path

import pytest

from remote import worker_server

CASES = (
    (
        worker_server.WorkerServerSpec,
        "make_worker_server",
        ("state", "port", "token", "knobs", "host"),
    ),
    (
        worker_server.WorkerServeSpec,
        "serve_forever",
        ("port", "token", "work_dir", "knobs", "lock_file"),
    ),
)


@pytest.mark.parametrize(("spec_type", "entry_name", "fields"), CASES)
def test_worker_server_entry_takes_one_closed_spec(spec_type, entry_name, fields) -> None:
    assert tuple(field.name for field in dataclasses.fields(spec_type)) == fields
    assert list(inspect.signature(getattr(worker_server, entry_name)).parameters) == ["spec"]


@pytest.mark.parametrize(("spec_type", "entry_name", "fields"), CASES)
def test_worker_server_spec_is_frozen_and_keyword_only(spec_type, entry_name, fields) -> None:
    del entry_name, fields
    params = inspect.signature(spec_type).parameters
    assert params
    assert {param.kind for param in params.values()} == {inspect.Parameter.KEYWORD_ONLY}
    spec = spec_type(**{field.name: None for field in dataclasses.fields(spec_type)})
    with pytest.raises(dataclasses.FrozenInstanceError):
        spec.__setattr__(next(iter(params)), object())


def test_both_entries_share_one_knobs_object() -> None:
    """旋钮只定义一次：两条入口取的是同一个 `WorkerKnobs` 类（不是各自四个同名字段）。"""
    knobs_type = worker_server.WorkerKnobs
    assert typing.get_type_hints(worker_server.WorkerServerSpec)["knobs"] is knobs_type
    assert typing.get_type_hints(worker_server.WorkerServeSpec)["knobs"] is knobs_type
    knobs = knobs_type(device="cuda:0", torch_threads=4, epoch_mult=2.0, hub_url="http://x")
    spec = worker_server.WorkerServeSpec(port=1, token="t", work_dir=Path("."), knobs=knobs)
    assert spec.knobs is knobs
