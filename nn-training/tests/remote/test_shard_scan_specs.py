"""打包端两个 shard 扫描入口的 P0-3 契约：一个 spec 入参、字段闭集、frozen + kw_only。

两份 spec **故意不共用**：`round_name` / `data_root` / `name_pattern` 只在 BC 侧存在，
合进一份会把「fixed 源」的两种扫描口径揉成一堆都可选字段（同 §309 的裁定）。
"""

from __future__ import annotations

import dataclasses
import inspect

import pytest

from remote import hub_client

CASES = (
    (
        hub_client.ShardScanSpec,
        hub_client.iter_shard_dirs,
        (
            "traj_dir",
            "it",
            "log",
            "course_fp",
            "corpus_fp",
            "state_init",
            "metrics_version",
            "mem",
        ),
    ),
    (
        hub_client.BcShardScanSpec,
        hub_client.iter_bc_shard_dirs,
        (
            "traj_dir",
            "it",
            "round_name",
            "log",
            "course_fp",
            "corpus_fp",
            "data_root",
            "name_pattern",
        ),
    ),
)


@pytest.mark.parametrize(("spec_type", "scanner", "fields"), CASES)
def test_shard_scanner_takes_one_closed_spec(spec_type, scanner, fields) -> None:
    assert tuple(field.name for field in dataclasses.fields(spec_type)) == fields
    assert list(inspect.signature(scanner).parameters) == ["spec"]


@pytest.mark.parametrize(("spec_type", "scanner", "fields"), CASES)
def test_shard_scan_spec_is_frozen_and_keyword_only(spec_type, scanner, fields) -> None:
    del scanner, fields
    params = inspect.signature(spec_type).parameters
    assert params
    assert {param.kind for param in params.values()} == {inspect.Parameter.KEYWORD_ONLY}
    spec = spec_type(**{field.name: None for field in dataclasses.fields(spec_type)})
    with pytest.raises(dataclasses.FrozenInstanceError):
        spec.__setattr__(next(iter(params)), object())


def test_both_scanners_default_to_the_same_quiet_log() -> None:
    """缺省日志 = 模块级空实现（不是各自一个 lambda：两份「静音」只要漂一个就不是静音）。"""
    ppo = hub_client.ShardScanSpec(traj_dir=".", it=1)
    bc = hub_client.BcShardScanSpec(traj_dir=".", it=1)
    assert ppo.log is bc.log
    ppo.log("quiet")  # 不抛即可（返回 None 的调用不进 assert）
