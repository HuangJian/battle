"""test_remote_iter.py — M3（rollout 上云，kind=iter）协议 + 规格 + 节点侧执行器单测。

plan/remote-wire-remediation.plan.md §5.2/§5.5。覆盖：
  * manifest：kind=iter 的必填（ts_code_sha256/rollout）、mode 互斥红线、rollout 规格
    逐字段校验（argv 白名单 / job 目录内相对路径 / 逐局 stage,seed 不重复）；
  * data_fp：声明集算的期望值与「实产目录算的 data_fp」同函数同结果（节点侧复算的
    正确性靠这条守着——两侧漂了就等于「实产集 == 声明集」不再成立）；
  * result：iter 结果必须带采集报告（冒烟回显豁免）；
  * v2 job 体：ts_code 段往返 + 旧体（无 has_ts）仍能解（wire 兼容红线）；
  * hub 侧 build_iter_spec：命令来自 `biz/cmd.build_rollout_cmd`（单源），路径一律
    job 目录内相对路径，bun 路径被剥掉（节点用自己的）；
  * 节点侧 run_iter_rollout：用**假 bun**（python 桩）跑全流程——产 shard、聚合报告、
    实产集与声明集不符时响亮拒绝。

真 bun + 真 exporter 的逐位对拍在 `e2e/test_iter_real_bun.py`（本文件不依赖 bun）。
"""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import numpy as np
import pytest

from remote.hub_publish import PublishSpec, publish_job

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import common.platform_utils as pu
import worker.iter_rollout as iter_rollout
from common import game_watch
from common.protocol import (
    INIT_WEIGHTS_NAME,
    ROLLOUT_SCRIPTS,
    TS_CODE_NAME,
    WIRE_JOB_MAGIC,
    ProtocolError,
    RetryableError,
    UnreapableChildError,
    data_fp,
    iter_declared_entries,
    iter_expected_data_fp,
    normalize_manifest,
    pack_job_v2,
    shard_name,
    unpack_job_v2,
    validate_result,
    validate_rollout_spec,
)
from remote.download import TsCodeAsk
from remote.publish_spec import LandSpec
from tests.helpers.iter_exec import stub_exec
from trainer.loop_remote_fail import RemoteFailPolicy
from worker.iter_job import build_iter_spec
from worker.iter_rollout import run_iter_rollout, scan_shard_dirs, verify_shards
from worker.iter_run import IterRunSpec
from worker.loop_round import RemotePpoJob

# ------------------------------------------------------------------ fixtures


def _mini_manifest(**over) -> dict:
    """最小合法 **iter** manifest（必填齐全；over 覆盖任意字段）。"""
    m = {
        "proto": 1,
        "runId": "test-run",
        "it": 3,
        "job_id": "j" * 16,
        "commit": "c" * 40,
        "code_sha256": "z" * 64,
        "ts_code_sha256": "t" * 64,
        "course": '// course jsonc\n{"reward": {"formula": "score"}}',
        "course_fp": "f" * 64,
        "reward_formula": "score",
        "formula_hash": "h" * 40,
        "metrics_version": 1,
        "gamma": 0.995,
        "lam": 0.95,
        "mode": "per-tick",
        "seed": "s" * 64,
        "epochs": 2,
        "mb": 512,
        "lr": 3e-4,
        "init_weights_fp": "w" * 64,
        "data_fp": "d" * 64,
        "payload_sha256": "p" * 64,
        "kind": "iter",
        "rollout": _spec(games=[(0, 0)]),
    }
    m.update(over)
    return m


def _argv(stage: int, seed: int, out: str, wver: str = "W" * 64) -> list[str]:
    return [
        "tools/sim/export-rl-rollout.ts",
        "--weights",
        INIT_WEIGHTS_NAME,
        "--out",
        out,
        "--stages",
        str(stage),
        "--seeds",
        str(seed),
        "--max-ticks",
        "12000",
        "--difficulty",
        "hard",
        "--wver",
        wver,
        "--node-label",
        "node",
    ]


def _spec(games: list[tuple[int, int]], **over) -> dict:
    s = {
        "argv": [_argv(st, sd, f"w{i}") for i, (st, sd) in enumerate(games)],
        "wver": "W" * 64,
        "workers": 2,
        "game_timeout_sec": 0.0,
        "bun": "bun",
    }
    s.update(over)
    return s


def _write_shard(d: Path, stage: int, seed: int, wver: str = "W" * 64) -> None:
    d.mkdir(parents=True, exist_ok=True)
    np.save(d / "obs.npy", np.zeros((2, 14, 26, 26), dtype=np.uint8))
    (d / "manifest.json").write_text(
        json.dumps({"stage": stage, "seed": seed, "wver": wver, "nSamples": 2}),
        encoding="utf-8",
    )


# ------------------------------------------------------------------ manifest


def test_iter_manifest_normalizes_and_keeps_spec() -> None:
    m = normalize_manifest(_mini_manifest())
    assert m["kind"] == "iter"
    assert m["ts_code_sha256"] == "t" * 64
    assert m["rollout"]["workers"] == 2
    assert m["rollout"]["argv"][0][0] == "tools/sim/export-rl-rollout.ts"


@pytest.mark.parametrize("drop", ["ts_code_sha256", "rollout"])
def test_iter_manifest_requires_new_fields(drop: str) -> None:
    m = _mini_manifest()
    m.pop(drop)
    with pytest.raises(ProtocolError) as e:
        normalize_manifest(m)
    assert drop in str(e.value)


def test_iter_manifest_requires_per_tick_mode() -> None:
    with pytest.raises(ProtocolError) as e:
        normalize_manifest(_mini_manifest(mode="bc"))
    assert "per-tick" in str(e.value)


def test_unknown_kind_rejected() -> None:
    with pytest.raises(ProtocolError) as e:
        normalize_manifest(_mini_manifest(kind="bogus"))
    assert "未知" in str(e.value)


def test_ppo_manifest_untouched_by_iter_support() -> None:
    """非 iter 的 manifest 不得被迫带 ts_code/rollout（wire 兼容的最基本要求）。"""
    m = _mini_manifest(kind="ppo")
    m.pop("rollout")
    m.pop("ts_code_sha256")
    out = normalize_manifest(m)
    assert out["kind"] == "ppo"
    assert "rollout" not in out or out.get("rollout") is None


# ------------------------------------------------------------------ rollout 规格


def test_spec_rejects_unknown_keys_not_ignores() -> None:
    with pytest.raises(ProtocolError) as e:
        validate_rollout_spec({**_spec([(0, 0)]), "surprise": 1})
    assert "未知字段" in str(e.value)


def test_spec_argv_whitelist_rejects_arbitrary_executable() -> None:
    bad = _spec([(0, 0)])
    bad["argv"][0][0] = "sh"
    with pytest.raises(ProtocolError) as e:
        validate_rollout_spec(bad)
    assert "白名单" in str(e.value)
    assert ROLLOUT_SCRIPTS == ("tools/sim/export-rl-rollout.ts",)


@pytest.mark.parametrize("evil", ["../escape", "/abs/path", "~/x", ""])
def test_spec_argv_paths_must_stay_inside_job_dir(evil: str) -> None:
    bad = _spec([(0, 0)])
    i = bad["argv"][0].index("--out") + 1
    bad["argv"][0][i] = evil
    with pytest.raises(ProtocolError):
        validate_rollout_spec(bad)


@pytest.mark.parametrize(
    "evil",
    [
        "C:/weights.json",  # Windows 盘符绝对（POSIX 下 os.path.isabs=None）
        "C:\\weights.json",  # 反斜杠写法
        "c:weights.json",  # drive-relative：同样不在 job 目录内
        "\\\\host\\share\\weights.json",  # UNC 共享
        "//host/share/weights.json",
    ],
)
def test_spec_argv_weights_must_be_relative(evil: str) -> None:
    """盘符/UNC 路径必须在**任何平台**都被拒（节点的 cwd 契约不随 hub 内核变）。"""
    bad = _spec([(0, 0)])
    i = bad["argv"][0].index("--weights") + 1
    bad["argv"][0][i] = evil
    with pytest.raises(ProtocolError):
        validate_rollout_spec(bad)


def test_spec_argv_plain_relative_paths_still_pass() -> None:
    """反向断言：收紧盘符判定不得误伤正常相对路径（含带点的目录名）。"""
    for ok in ("weights.json", "sub/dir/w.json", "./w.json", "w-1.2.json", "a_b/c.json"):
        good = _spec([(0, 0)])
        i = good["argv"][0].index("--weights") + 1
        good["argv"][0][i] = ok
        assert validate_rollout_spec(good)["argv"][0][i] == ok


def test_spec_rejects_duplicate_game() -> None:
    bad = _spec([(0, 0), (0, 0)])
    with pytest.raises(ProtocolError) as e:
        validate_rollout_spec(bad)
    assert "重复" in str(e.value)


def test_spec_rejects_duplicated_stage_flag() -> None:
    """`--stages 0 --stages 1` 会被导出器只吃一个，而声明集可能按另一个算 ⇒ 拒收。"""
    bad = _spec([(0, 0)])
    bad["argv"][0] += ["--stages", "1"]
    with pytest.raises(ProtocolError) as e:
        validate_rollout_spec(bad)
    assert "恰好出现 1 次" in str(e.value)


def test_spec_rejects_missing_out_or_weights() -> None:
    for flag in ("--out", "--weights"):
        bad = _spec([(0, 0)])
        a = bad["argv"][0]
        i = a.index(flag)
        bad["argv"][0] = a[:i] + a[i + 2 :]
        with pytest.raises(ProtocolError):
            validate_rollout_spec(bad)


def test_spec_workers_and_timeout_validated() -> None:
    # 0 = 节点自定（2026-10-09，plan/course-workers-removal §3-S2-1）；负值仍拒收。
    assert validate_rollout_spec(_spec([(0, 0)], workers=0))["workers"] == 0
    with pytest.raises(ProtocolError):
        validate_rollout_spec(_spec([(0, 0)], workers=-1))
    with pytest.raises(ProtocolError):
        validate_rollout_spec(_spec([(0, 0)], game_timeout_sec=-1))


# ------------------------------------------------------------------ data_fp


def test_expected_data_fp_equals_actual_dirs_fp(tmp_path: Path) -> None:
    """核心等价性：声明集算的期望值 == 实产目录算的 data_fp（两侧同函数）。

    这条是节点侧 `verify_shards` 的立论基础——不是「像」，是同一个函数的两次调用。
    """
    spec = validate_rollout_spec(_spec([(3, 7), (3, 8)]))
    for st, sd in ((3, 7), (3, 8)):
        _write_shard(tmp_path / shard_name(st, sd), st, sd)
    dirs = scan_shard_dirs(tmp_path)
    assert data_fp(dirs) == iter_expected_data_fp(spec)


def test_declared_entries_follow_argv_order_independent_of_input() -> None:
    spec = validate_rollout_spec(_spec([(9, 1), (3, 2)]))
    ents = iter_declared_entries(spec)
    assert [e[0] for e in ents] == [
        shard_name(9, 1),
        shard_name(3, 2),
    ]
    assert all(e[1] == "W" * 64 for e in ents)


def test_verify_shards_rejects_extra_and_missing(tmp_path: Path) -> None:
    import shutil

    spec = validate_rollout_spec(_spec([(3, 7), (3, 8)]))
    exp = iter_expected_data_fp(spec)
    _write_shard(tmp_path / shard_name(3, 7), 3, 7)  # 少一局
    with pytest.raises(ProtocolError) as e:
        verify_shards(tmp_path, exp)
    assert "声明不符" in str(e.value)
    # 换一个 seed（声明里没有）
    shutil.rmtree(tmp_path / shard_name(3, 7))
    _write_shard(tmp_path / shard_name(3, 9), 3, 9)
    with pytest.raises(ProtocolError):
        verify_shards(tmp_path, exp)
    # 补齐声明集 → 通过
    shutil.rmtree(tmp_path / shard_name(3, 9))
    _write_shard(tmp_path / shard_name(3, 7), 3, 7)
    _write_shard(tmp_path / shard_name(3, 8), 3, 8)
    assert len(verify_shards(tmp_path, exp)) == 2
    # 多一局也拒（「多采了」与「少采了」同样算错——多出来的那局不在任何人的账上）
    _write_shard(tmp_path / shard_name(3, 99), 3, 99)
    with pytest.raises(ProtocolError):
        verify_shards(tmp_path, exp)


def test_verify_shards_rejects_wver_drift(tmp_path: Path) -> None:
    """同 (stage,seed) 但 wver 不同 = 用别的权重采的语料 —— data_fp 必须露出来。"""
    spec = validate_rollout_spec(_spec([(3, 7)]))
    _write_shard(tmp_path / shard_name(3, 7), 3, 7, wver="X" * 64)
    with pytest.raises(ProtocolError):
        verify_shards(tmp_path, iter_expected_data_fp(spec))


def test_verify_shards_empty_dir_is_loud(tmp_path: Path) -> None:
    with pytest.raises(ProtocolError) as e:
        verify_shards(tmp_path, "d" * 64)
    assert "没有任何 shard" in str(e.value)


def test_scan_finds_nested_shards_but_ignores_incomplete(tmp_path: Path) -> None:
    """两种布局都要认：本模块产的在 `w{i}/` 下，payload 解包出来的平铺在 job 根。

    名字合法但没有 manifest.json 的半成品目录不算产出（与本仓 iter_shard_dirs 同口径）。
    """
    _write_shard(tmp_path / "w0" / shard_name(1, 1), 1, 1)  # 节点侧布局（嵌套）
    _write_shard(tmp_path / shard_name(2, 2), 2, 2)  # 解包布局（平铺）
    (tmp_path / "rl_s1_seed2").mkdir()  # 名字合法但没有 manifest
    (tmp_path / "w0" / "rl_sX_seedY").mkdir()  # 名字非法
    assert sorted(p.name for p in scan_shard_dirs(tmp_path)) == [
        shard_name(1, 1),
        shard_name(2, 2),
    ]


def test_per_game_comes_from_shard_manifests_not_batch_reports(tmp_path: Path) -> None:
    """逐局画像必须取自**单局 manifest**——批次 `_rl_report.json` 会让它全丢。

    2026-09-23 用户实测定位：「耗时/击杀/残血/道具」四列在云机腿上永远空。根因不是没回传，
    是回传体里的 `perGame` **恒为 `[]`**：它由 `compact_per_game` 从**批次摘要**
    （`collect_reports` 读的 `_rl_report.json`）生成，而那份摘要的 `stage`/`seed` 是复数
    数组 `stages`/`seeds`、没有 `kills` 这些单局字段 ⇒ 「无 (stage,seed) 就丢」把每行都丢掉
    ⇒ 落地方不写 `it<N>/per-game.json` ⇒ 读方（`readRoundActuals`）四列恒空。
    """
    from worker.reports import compact_per_game

    # 真实单局 manifest 的字段集（`tools/sim/export-rl-rollout.ts` 的 manifest 对象）：
    # 读方 `entryFromManifest` 读的就是这一套名字（两腿同字段，没有翻译层）。
    def _game(d: Path, seed: int, kills: int) -> None:
        d.mkdir(parents=True, exist_ok=True)
        (d / "manifest.json").write_text(
            json.dumps(
                {
                    "stage": 2000,
                    "seed": seed,
                    "nSamples": 220,
                    "kills": kills,
                    "ticks": 2100,
                    "outcome": "stage_clear",
                    "powerUpsCollected": 3,
                    "playerDamageTaken": 2,
                    "playerDeaths": 0,
                    "puGotTank": 1,
                    "startLives": 3,
                    "enemyTotal": 20,
                    "score": 0.42,
                }
            ),
            encoding="utf-8",
        )

    _game(tmp_path / "w0" / shard_name(2000, 11), 11, 5)
    _game(tmp_path / "w1" / shard_name(2000, 12), 12, 9)
    dirs = sorted(scan_shard_dirs(tmp_path))
    ms = iter_rollout.collect_shard_manifests(dirs)
    assert len(ms) == 2, "每个 shard 目录都有一份单局 manifest"
    pg = compact_per_game(ms)
    assert sorted(e["seed"] for e in pg) == [11, 12], "单局 manifest 带 (stage,seed) ⇒ 收得下"
    assert all(e["stage"] == 2000 for e in pg)
    # 四列的原始字段必须在（读方就是拿这些算 耗时/击杀/残血/道具）。
    by_seed = {e["seed"]: e for e in pg}
    assert by_seed[11]["kills"] == 5 and by_seed[12]["kills"] == 9
    for e in pg:
        assert {
            "ticks",
            "outcome",
            "powerUpsCollected",
            "playerDamageTaken",
            "playerDeaths",
            "puGotTank",
            "startLives",
            "enemyTotal",
            "score",
        } <= set(e), f"缺字段 {e}"
    # 反例（旧口径）：批次摘要抽不出任何一行 ⇒ perGame 空 ⇒ 四列没有数据源。
    batch = {"games": 2, "stages": [2000], "seeds": [11, 12], "totalTicks": 900}
    assert compact_per_game([batch]) == []


def test_collect_shard_manifests_skips_missing_manifest(tmp_path: Path) -> None:
    """缺/坏 manifest 只少一局读数（scan_shard_dirs 保证场上都有；真缺了不能拖垮整轮回传）。"""
    good = tmp_path / "w0" / shard_name(1, 5)
    _write_shard(good, 1, 5)
    bad = tmp_path / "w1" / shard_name(1, 6)
    bad.mkdir(parents=True)
    (bad / "manifest.json").write_text("{not json", encoding="utf-8")
    got = iter_rollout.collect_shard_manifests([bad, good])
    assert [m["seed"] for m in got] == [5], "坏行跳过，好行保留"


# ------------------------------------------------------------------ result


def _iter_result(**over) -> dict:
    r = {
        "job_id": "j" * 16,
        "data_fp": "d" * 64,
        "init_weights_fp": "w" * 64,
        "weights_json": "AAAA",
        "commit_echo": "c" * 40,
        "report": {
            "games": 2,
            "winRate": 0.5,
            "outcomes": {"stage_clear": 1, "timeout": 1},
            "totalSamples": 100,
            "totalTicks": 900,
            "elapsedSec": 12.5,
            "shards": 2,
        },
        "agg": {
            "policy": 0.1,
            "value": 0.2,
            "entropy": 0.3,
            "kl": 0.001,
            "mean_ret": 0.5,
        },
    }
    r.update(over)
    return r


def test_iter_result_requires_report() -> None:
    m = normalize_manifest(_mini_manifest())
    with pytest.raises(ProtocolError) as e:
        validate_result(_iter_result(report=None), m, commit_echo_must_match=False)
    assert "report" in str(e.value)
    out = validate_result(_iter_result(), m, commit_echo_must_match=False)
    assert out["report"]["winRate"] == 0.5


@pytest.mark.parametrize(
    "patch",
    [
        {"games": 0},
        {"outcomes": {}},
        {"totalSamples": -1},
        {"winRate": "x"},
        {"elapsedSec": "x"},
    ],
)
def test_iter_report_field_types_checked(patch: dict) -> None:
    m = normalize_manifest(_mini_manifest())
    r = _iter_result()
    r["report"].update(patch)
    with pytest.raises(ProtocolError):
        validate_result(r, m, commit_echo_must_match=False)


def test_iter_report_missing_key_named_in_error() -> None:
    m = normalize_manifest(_mini_manifest())
    r = _iter_result()
    r["report"].pop("shards")
    with pytest.raises(ProtocolError) as e:
        validate_result(r, m, commit_echo_must_match=False)
    assert "shards" in str(e.value)


def test_smoke_result_exempt_from_report() -> None:
    """冒烟回显刻意不跑 rollout：不该被报告校验挡住（否则 --smoke 直接不可用）。"""
    m = normalize_manifest(_mini_manifest())
    # 冒烟回显仍然有 agg（worker 的 echo 分支填零值），只是没有 report。
    r = _iter_result(report=None, smoke=True)
    out = validate_result(r, m, commit_echo_must_match=False)
    assert out["job_id"] == m["job_id"]
    assert out.get("report") is None  # 未被强行填一份空报告冒充采集口径


# ------------------------------------------------------------------ v2 job 体


def test_job_v2_carries_ts_code_and_keeps_backward_compat() -> None:
    m = _mini_manifest()
    payload, code, ts = b"payload-bytes", b"code-bytes", b"ts-code-bytes"
    body = pack_job_v2(m, payload, code, {"opt": b"o"}, ts)
    assert body.startswith(WIRE_JOB_MAGIC)
    out = unpack_job_v2(body)
    assert b"ts-code-bytes" in body  # 裸二进制段（不是 base64）
    assert out["manifest"] == m
    for field, raw in (("payload_b64", payload), ("code_b64", code), ("ts_code_b64", ts)):
        import base64 as _b64

        assert _b64.b64decode(out[field]) == raw
    assert out["blobs"] == {"opt": "bw=="}
    # 旧体（无 ts_code 段）仍要能解——additive 兼容。
    import base64 as _b64

    old = json.dumps(
        {
            "manifest": m,
            "has_code": True,
            "blob_names": [],
            "lens": [len(payload), len(code)],
        },
        separators=(",", ":"),
    ).encode()
    import struct as _struct

    old_body = WIRE_JOB_MAGIC + _struct.pack(">I", len(old)) + old + payload + code
    o = unpack_job_v2(old_body)
    assert "ts_code_b64" not in o
    assert _b64.b64decode(o["payload_b64"]) == payload


def test_job_v2_ts_code_included_in_sha_check() -> None:
    """ts_code 必须真进体（否则 hub 传了字节、节点收到的却是 None）。"""
    body = pack_job_v2(_mini_manifest(), b"p", None, None, b"TS" * 100)
    assert b"TS" * 100 in body


# ------------------------------------------------------------------ hub 侧规格


def _rollout_args(**over) -> SimpleNamespace:
    a = SimpleNamespace(
        goal_rollout=False,
        intent_rollout=False,
        max_ticks=12000,
        difficulty="hard",
        dodge="",
        course_obj=None,
        course_path="",
        course_frozen_bytes=None,
    )
    for k, v in over.items():
        setattr(a, k, v)
    return a


def test_build_iter_spec_paths_are_job_relative() -> None:
    spec = build_iter_spec(_rollout_args(), [(3, 7), (3, 8)], wver="W" * 64, workers=4)
    norm = validate_rollout_spec(spec)
    assert norm["workers"] == 4
    assert norm["wver"] == "W" * 64
    for i, argv in enumerate(norm["argv"]):
        assert argv[0] == "tools/sim/export-rl-rollout.ts"
        assert argv[argv.index("--out") + 1] == f"w{i}"
        assert argv[argv.index("--weights") + 1] == INIT_WEIGHTS_NAME
        assert not any(p.startswith(("/", "C:", "\\")) for p in argv)
        assert argv[argv.index("--node-label") + 1] == "node"


def test_build_iter_spec_never_leaks_hub_bun_path() -> None:
    spec = build_iter_spec(
        _rollout_args(), [(0, 0)], wver="W" * 64, hub_bun=r"C:\Users\x\.bun\bin\bun.exe"
    )
    assert spec["bun"] == "bun"
    assert all(not any(x.endswith(".exe") for x in argv) for argv in spec["argv"])


def test_build_iter_spec_workers_zero_means_auto() -> None:
    """`workers<=0` ⇒ `0`（节点自定），**不再**退化成 1（那会把 96 核云机钉死在训练机的 8）。

    2026-10-09，plan/course-workers-removal §3-S2-1：这是发布侧「不表达并发」的唯一 wire 形状。
    """
    assert build_iter_spec(_rollout_args(), [(0, 0)], wver="w", workers=0)["workers"] == 0
    assert build_iter_spec(_rollout_args(), [(0, 0)], wver="w", workers=-3)["workers"] == 0
    assert build_iter_spec(_rollout_args(), [(0, 0)], wver="w", workers=4)["workers"] == 4


def test_build_iter_spec_empty_pairs_is_refused() -> None:
    with pytest.raises(ValueError):
        build_iter_spec(_rollout_args(), [], wver="w")


def test_build_iter_spec_dodge_and_custom_stage_flow_through() -> None:
    """课程覆盖必须原样出现在节点侧命令里（否则节点采的语料与声明不符）。"""
    spec = validate_rollout_spec(
        build_iter_spec(_rollout_args(dodge="l0", lives_override=1), [(9, 9)], wver="w")
    )
    argv = spec["argv"][0]
    assert argv[argv.index("--dodge") + 1] == "l0"
    assert argv[argv.index("--lives-override") + 1] == "1"


# ------------------------------------------------------------------ 发布 / 落位（hub 侧整链）


def _publish_iter(
    tmp_path: Path,
    *,
    games=((3, 7),),
    slim: bool = False,
    init_weights_path: str | None = None,
    with_ckpt: bool = False,
) -> tuple[dict, Path]:
    """发布一份 kind=iter job。

    `with_ckpt`：造上一轮的 `ppo_ckpt_remote`（**新形状 = 只有 opt.pt**）⇒ `use_opt_blob=True`。
    它决定 payload 带不带 `init_weights.json`（旧条件 `not use_opt_blob or keep_init_weights`）：
    有 opt blob ⇒ 不带（权重走 init blob）；首轮/导出包无 opt blob ⇒ 带（bundle 要它）。
    """

    w = tmp_path / "init_weights.json"
    w.write_text('{"format":"nn-weights-json","params":{}}', encoding="utf-8")
    jsonl = tmp_path / "run.jsonl"
    jsonl.write_text("", encoding="utf-8")
    ts = tmp_path / TS_CODE_NAME
    ts.write_bytes(b"PK\x03\x04" + b"ts-bytes" * 10)
    spec = validate_rollout_spec(_spec(list(games)))
    ckpt = tmp_path / "it1" / "ppo_ckpt_remote"
    if with_ckpt:
        ckpt.mkdir(parents=True)
        (ckpt / "opt.pt").write_bytes(b"adam-state")
    m = publish_job(
        PublishSpec(
            job_root=tmp_path / "jobs",
            jsonl_path=jsonl,
            run_id="r",
            it=1,
            traj_dir=tmp_path / "traj",
            shard_dirs=[],
            commit="c" * 40,
            code_sha256="z" * 64,
            course='{"reward":{"formula":"score"}}',
            course_fp="f" * 64,
            corpus_fp="",
            reward_formula="score",
            formula_hash="h" * 40,
            metrics_version=1,
            gamma=0.995,
            lam=0.95,
            mode="per-tick",
            epochs=1,
            mb=512,
            lr=3e-4,
            init_weights_path=str(w) if init_weights_path is None else init_weights_path,
            ckpt_remote_dir=str(ckpt) if with_ckpt else None,
            kind="iter",
            rollout_spec=spec,
            ts_code_sha256="t" * 64,
            ts_code_zip_path=ts,
            slim=slim,
        ),
        log=lambda _m: None,
    )
    return m, w


def _payload_names(tmp_path: Path, m: dict) -> set[str]:
    import tarfile as _tarfile

    from common.protocol import find_payload

    payload = find_payload(tmp_path / "jobs" / str(m["job_id"]))
    assert payload is not None
    with _tarfile.open(payload, "r:*") as tf:
        return set(tf.getnames())


def test_publish_iter_slim_ships_init_blob_without_payload_weights(tmp_path: Path) -> None:
    """kind=iter + slim + 有 opt blob（即 it≥2 的形状）：权重走 `init` blob，payload 不带它。

    opt-blob-diet §3.4：这是「每轮上行 −35%」的另一半 —— iter 轮的 payload 也把那份
    281,782 B（gz）的权重拿掉（改由节点从内容寻址段取 = worker 的 W1，零下行）。
    """
    from common.protocol import BLOB_INIT, blob_path

    m, w = _publish_iter(tmp_path, slim=True, with_ckpt=True)
    jd = tmp_path / "jobs" / str(m["job_id"])
    assert m["slim"] is True and m["opt_sha"]
    assert m["init_weights_fp"] == hashlib.sha256(w.read_bytes()).hexdigest()
    assert blob_path(jd, BLOB_INIT).read_bytes() == w.read_bytes()
    assert "init_weights.json" not in _payload_names(tmp_path, m), (
        "有 opt blob 时（改造前由 kind=iter 强制带；现在不带了）权重只走 init blob"
    )
    assert (jd / TS_CODE_NAME).exists(), "TS 运行时仍随 job 目录（rollout 要它）"


def test_publish_iter_first_round_keeps_payload_weights(tmp_path: Path) -> None:
    """首轮/无 opt blob ⇒ payload **仍带** `init_weights.json`（worker 走 W0）。

    「不带」的判定门是 `use_opt_blob`（不是 `use_init_blob`）：拿不到「上一轮的 tar」时
    不可假定节点有状态，把权重随包发过去最稳（也就同时盖住了导出包与离线腿的起点）。
    首轮之后（it≥2 有 opt blob）两个 blob 都齐 ⇒ payload 那份才省掉（上一条用例）。
    """
    from common.protocol import BLOB_INIT, blob_path

    m, w = _publish_iter(tmp_path, slim=True)
    jd = tmp_path / "jobs" / str(m["job_id"])
    assert m["opt_sha"] == "", "首轮没有 ckpt_remote ⇒ 无 opt blob"
    assert blob_path(jd, BLOB_INIT).exists(), "init blob 仍落盘（节点走 W0，两条腿都在）"
    assert "init_weights.json" in _payload_names(tmp_path, m)
    assert blob_path(jd, BLOB_INIT).read_bytes() == w.read_bytes()


def test_publish_iter_requires_init_weights(tmp_path: Path) -> None:
    """发布端守卫（§3.4）：`rollout_spec` 非空而没有 init 权重 ⇒ **拒发**。

    云上没有权重就开跑 = 必然炸在半路（rollout 的 `--weights` 打不开、`build_ppo` 读不到
    arch）——要在发布端拦住，而不是等一条腿烧完 GPU。
    """
    from remote.hub_client import HubClientError

    with pytest.raises(HubClientError) as e:
        _publish_iter(tmp_path, init_weights_path="")
    assert "init 权重" in str(e.value)


def test_verify_and_land_extracts_opt_only_tar(tmp_path: Path) -> None:
    """落位链对新形状的处理：`opt` tar 只装 `opt.pt` ⇒ `ppo_ckpt_remote/` 里就没有 `model.pt`。

    这是形状指纹的下游面（§6.1-10）：hub 侧只当「一团字节」解包，不假设里面有 model.pt。
    """
    from common.protocol import encode_opt_tar, encode_weights_json
    from remote.hub_client import verify_and_land
    from remote.worker import pack_opt_tar

    m, w = _publish_iter(tmp_path)
    ckpt_src = tmp_path / "ckpt_src"
    ckpt_src.mkdir()
    (ckpt_src / "opt.pt").write_bytes(b"\x00" * 32)
    (ckpt_src / "model.pt").write_bytes(b"should-not-be-packed")
    new_weights = b'{"format":"nn-weights-json","params":{"x":1}}'
    good = {
        "job_id": m["job_id"],
        "data_fp": m["data_fp"],
        "init_weights_fp": hashlib.sha256(w.read_bytes()).hexdigest(),
        "weights_json": encode_weights_json(new_weights),
        "opt_tar_b64": encode_opt_tar(pack_opt_tar(ckpt_src)),
        "commit_echo": m["commit"],
        "agg": {"policy": 0.0, "value": 0.0, "entropy": 0.0, "kl": 0.0, "mean_ret": 0.0},
        "report": _iter_result()["report"],
    }
    out_w = tmp_path / "out" / "weights.json"
    verify_and_land(
        LandSpec(
            result=good,
            manifest=m,
            init_weights_path=str(w),
            traj_dir=str(tmp_path / "traj2"),
            it=1,
            out_weights=str(out_w),
            log=lambda _m: None,
        )
    )
    ckpt = tmp_path / "traj2" / "it1" / "ppo_ckpt_remote"
    assert (ckpt / "opt.pt").read_bytes() == b"\x00" * 32
    assert not (ckpt / "model.pt").exists(), "新形状的 tar 里没有 model.pt（权重走 init blob）"
    assert out_w.read_bytes() == new_weights


def test_publish_iter_manifest_and_layout(tmp_path: Path) -> None:
    """发布 iter job：无 shard、data_fp 是声明集、ts_code 拷进 job 目录、init 权重在 payload。"""
    import tarfile as _tarfile

    from common.protocol import find_payload


    spec = validate_rollout_spec(_spec([(3, 7), (3, 8)]))
    m, w = _publish_iter(tmp_path, games=((3, 7), (3, 8)))
    assert m["kind"] == "iter"
    assert m["data_fp"] == iter_expected_data_fp(spec)
    assert m["ts_code_sha256"] == "t" * 64
    assert m["rollout"]["argv"][0][0] == "tools/sim/export-rl-rollout.ts"
    jd = tmp_path / "jobs" / m["job_id"]
    assert (jd / TS_CODE_NAME).read_bytes() == (tmp_path / TS_CODE_NAME).read_bytes()
    pl = find_payload(jd)
    assert pl is not None
    with _tarfile.open(pl) as tf:
        names = tf.getnames()
    # 节点要用 init 权重跑 rollout ⇒ 即使开了瘦身也必须在 payload 里（M2 B4 的例外）
    assert INIT_WEIGHTS_NAME in names
    assert not any(n.startswith("rl_s") for n in names), "iter payload 不得含 shard"
    assert m["payload_sha256"]


def test_publish_iter_refuses_local_shards(tmp_path: Path) -> None:
    """混着发（既有本地 shard 又声明上云）= 双份采集 —— 发布端就拒。"""
    from remote.hub_client import HubClientError

    spec = validate_rollout_spec(_spec([(3, 7)]))
    sd = tmp_path / shard_name(3, 7)
    _write_shard(sd, 3, 7)
    w = tmp_path / "w.json"
    w.write_text("{}", encoding="utf-8")
    with pytest.raises(HubClientError) as e:
        publish_job(
            PublishSpec(
                job_root=tmp_path / "jobs",
                jsonl_path=tmp_path / "run.jsonl",
                run_id="r",
                it=1,
                traj_dir=tmp_path / "traj",
                shard_dirs=[sd],
                commit="c" * 40,
                code_sha256="z" * 64,
                course="c",
                course_fp="f" * 64,
                reward_formula="score",
                formula_hash="h" * 40,
                metrics_version=1,
                gamma=0.995,
                lam=0.95,
                mode="per-tick",
                epochs=1,
                mb=512,
                lr=3e-4,
                init_weights_path=str(w),
                kind="iter",
                rollout_spec=spec,
                ts_code_sha256="t" * 64,
            ),
            log=lambda _m: None,
        )
    assert "不接受本地 shard" in str(e.value)


def test_publish_iter_needs_ts_code_sha(tmp_path: Path) -> None:
    from remote.hub_client import HubClientError

    with pytest.raises(HubClientError) as e:
        _publish_iter_missing_ts(tmp_path)
    assert "ts_code_sha256" in str(e.value)


def _publish_iter_missing_ts(tmp_path: Path) -> dict:

    spec = validate_rollout_spec(_spec([(3, 7)]))
    w = tmp_path / "w.json"
    w.write_text("{}", encoding="utf-8")
    return publish_job(
        PublishSpec(
            job_root=tmp_path / "jobs",
            jsonl_path=tmp_path / "run.jsonl",
            run_id="r",
            it=1,
            traj_dir=tmp_path / "traj",
            shard_dirs=[],
            commit="c" * 40,
            code_sha256="z" * 64,
            course="c",
            course_fp="f" * 64,
            reward_formula="score",
            formula_hash="h" * 40,
            metrics_version=1,
            gamma=0.995,
            lam=0.95,
            mode="per-tick",
            epochs=1,
            mb=512,
            lr=3e-4,
            init_weights_path=str(w),
            kind="iter",
            rollout_spec=spec,
        ),
        log=lambda _m: None,
    )


def test_verify_and_land_iter_uses_declared_data_fp(tmp_path: Path) -> None:
    """落位链：上云轮的 data_fp 对的是**声明值**（本地无 shard 可重算）。

    同时守着「声明值也要真的比」——节点报一个别的 data_fp 必须被拒。
    """
    import base64
    import io
    import tarfile as _tarfile

    from common.protocol import encode_opt_tar, encode_weights_json
    from remote.hub_client import HubClientError, verify_and_land

    m, w = _publish_iter(tmp_path)
    buf = io.BytesIO()
    with _tarfile.open(fileobj=buf, mode="w:") as tf:
        info = _tarfile.TarInfo("model.pt")
        blob = b"\x00" * 32
        info.size = len(blob)
        tf.addfile(info, io.BytesIO(blob))
    new_weights = b'{"format":"nn-weights-json","params":{"x":1}}'
    good = {
        "job_id": m["job_id"],
        "data_fp": m["data_fp"],
        "init_weights_fp": hashlib.sha256(w.read_bytes()).hexdigest(),
        "weights_json": encode_weights_json(new_weights),
        "opt_tar_b64": encode_opt_tar(buf.getvalue()),
        "commit_echo": m["commit"],
        "agg": {"policy": 0.0, "value": 0.0, "entropy": 0.0, "kl": 0.0, "mean_ret": 0.0},
        "report": _iter_result()["report"],
    }
    out_w = tmp_path / "out" / "weights.json"
    verify_and_land(
        LandSpec(
            result=good,
            manifest=m,
            init_weights_path=str(w),
            traj_dir=str(tmp_path / "traj"),
            it=1,
            out_weights=str(out_w),
            log=lambda _m: None,
        )
    )
    assert out_w.read_bytes() == new_weights
    assert (tmp_path / "traj" / "it1" / "ppo_ckpt_remote" / "model.pt").exists()
    # 声明值不符 → 拒收（不是「没有本地副本就跳过校验」）
    bad = dict(good, data_fp="0" * 64)
    with pytest.raises(HubClientError) as e:
        verify_and_land(
            LandSpec(
                result=bad,
                manifest=m,
                init_weights_path=str(w),
                traj_dir=str(tmp_path / "traj"),
                it=1,
                out_weights=str(out_w),
                log=lambda _m: None,
            )
        )
    assert "data_fp" in str(e.value)
    # 声明集对应的 result.report 校验（协议层已经比过），这里补一条编码往返
    assert base64.b64decode(good["weights_json"])[:1] == b"\x1f"


# ------------------------------------------------------------------ 节点侧执行器

_STUB = """\
import json, sys
from pathlib import Path
a = sys.argv[1:]
def val(flag):
    return a[a.index(flag) + 1] if flag in a else ""
out = Path(val("--out"))
out.mkdir(parents=True, exist_ok=True)
stage, seed, wver = int(val("--stages")), int(val("--seeds")), val("--wver")
d = out.parent / f"rl_s{stage}_seed{seed}"
d.mkdir(parents=True, exist_ok=True)
(d / "manifest.json").write_text(json.dumps({"stage": stage, "seed": seed, "wver": wver}))
(out / "_rl_report.json").write_text(json.dumps({
    "games": 1, "winRate": 1.0, "outcomes": {"stage_clear": 1},
    "totalSamples": 3, "totalTicks": 30, "scoreList": [1.0],
    "dimLists": {"kills": [2.0]},
}))
print("stub ok")
"""


def _stub_spec(tmp_path: Path, games: list[tuple[int, int]], **over) -> dict:
    """假 bun（本进程的 python）+ 桩 exporter —— 不依赖真 bun 地跑完整执行器。"""
    stub = tmp_path / "stub_exporter.py"
    stub.write_text(_STUB, encoding="utf-8")
    argv = []
    for i, (st, sd) in enumerate(games):
        argv.append([str(stub), "--out", f"w{i}", "--stages", str(st), "--seeds", str(sd),
                     "--wver", "W" * 64])
    s = {"argv": argv, "wver": "W" * 64, "workers": 2, "game_timeout_sec": 0.0,
         "bun": sys.executable}
    s.update(over)
    return s


def test_run_iter_rollout_with_stub_bun(tmp_path: Path, monkeypatch) -> None:
    stub_exec(monkeypatch, bun=sys.executable, ver="9.9.9-stub")
    spec = _stub_spec(tmp_path, [(3, 7), (4, 1)])
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    out = run_iter_rollout(IterRunSpec(job_dir=job_dir, spec=spec, log=lambda _m: None))
    assert sorted(Path(p).name for p in out["shard_dirs"]) == [
        "rl_s3_seed7",
        "rl_s4_seed1",
    ]
    rep = out["report"]
    assert rep["games"] == 2 and rep["shards"] == 2
    assert rep["totalSamples"] == 6 and rep["totalTicks"] == 60
    assert rep["outcomes"] == {"stage_clear": 2}
    assert rep["winRate"] == 1.0
    assert rep["dimMeans"] == {"kills": 2.0}
    assert rep["rolloutSrc"] == "node"
    assert rep["elapsedSec"] >= 0.0
    assert out["bun_version"] == "9.9.9-stub"
    assert len(out["game_secs"]) == 2
    # 每局日志与报告都落盘（诊断口径与本机 rollout 同形）。
    # ⚠ 这条形状**只属于回退档**（产出住真 job 目录）：通用用例走回退档靠 `conftest.py::_scratch_off`
    #   把候选链钉空（见 `test_rollout_scratch.py::test_generic_tests_pin_the_fallback_path`）；
    #   换根档的同一件事（产出在 scratch；§3.5 取消搬回后不再回 job 目录）由
    #   `test_rollout_scratch.py` 自己守。
    assert (job_dir / "w0" / "rollout.log").exists()
    assert json.loads((job_dir / "w0" / "_rl_report.json").read_text())["games"] == 1


def test_rollout_workers_are_clamped_to_the_local_core_budget(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """hub 给的 workers 必须按**本机核数**夹取（2026-09-25 云机卡死的入口条件）。

    为什么不能只靠 `MAX_WORKERS=256`：8~16 核节点上 200+ 并发 ⇒ 每局都被挤过 5s 硬顶 ⇒
    成批超时 → 池回退放大 → 整轮停摆。夹取只改并行度：argv/wver/data_fp 一个字不动。
    """
    stub_exec(monkeypatch, bun=sys.executable, ver="")
    monkeypatch.setenv(iter_rollout.ENV_WORKERS_CAP, "2")
    msgs: list[str] = []
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    spec = _stub_spec(tmp_path, [(3, 7), (4, 1), (5, 2)])
    spec["workers"] = 220  # hub/导出机规模；本机上限 2
    before = iter_expected_data_fp(spec)
    out = run_iter_rollout(IterRunSpec(job_dir=job_dir, spec=spec, log=msgs.append))
    assert out["workers"] == 2
    assert len(out["shard_dirs"]) == 3, "夹取不动声明集/产出（只是别同时跑那么多）"
    assert iter_expected_data_fp(spec) == before
    assert any("并发夹取" in m and "220→2" in m for m in msgs), msgs
    # 夹取线的加入不得把原有的轮末读数排掉
    assert any("workers=2" in m for m in msgs), msgs

    # 显式关掉夹取（实验/排障）：完全按 hub 给的数走，且不再报「夹取」
    monkeypatch.setenv(iter_rollout.ENV_WORKERS_CAP, "0")
    msgs2: list[str] = []
    job_dir2 = tmp_path / "job2"
    job_dir2.mkdir()
    spec2 = _stub_spec(tmp_path, [(3, 7), (4, 1), (5, 2)])
    spec2["workers"] = 220
    out2 = run_iter_rollout(IterRunSpec(job_dir=job_dir2, spec=spec2, log=msgs2.append))
    assert out2["workers"] == 3, "3 局 / 不夹取 ⇒ 并发受局数限制 = 3"
    assert not any("并发夹取" in m for m in msgs2), msgs2


def test_auto_workers_use_the_local_core_budget(tmp_path, monkeypatch) -> None:
    """端到端钉（评审 R2）：`workers=0` 从**发布侧归一化**一路到节点 ⇒ 并发 = 本机核数口径。

    为什么必须过 `validate_rollout_spec`：手搓 spec 的单测会掩盖「归一化把 0 读成 1」这类真链路
    bug（2026-10-09 评审 P1 就是它）。核数取 3 + 5 局：若 auto 退化成 1 ⇒ 得 1；若错用
    MAX_WORKERS/局数 ⇒ 得 5；只有取核数基数才得 3。96⇒94 的公式本身由
    `tests/remote/test_offline_eval_wiring.py` 钉（同一个 `cpu_worker_slots`）。
    """
    stub_exec(monkeypatch, bun=sys.executable, ver="9.9.9-stub")
    monkeypatch.setattr(iter_rollout, "cpu_worker_slots", lambda cores=None: 3)
    monkeypatch.delenv(iter_rollout.ENV_WORKERS_CAP, raising=False)
    # ① 发布侧（hub 必经）：白名单 argv 的 spec，0 必须原样保留（不得被归一化成 1）。
    # ② 节点侧：用桩 argv 真跑（argv 白名单只在发布侧校验，节点执行器不重验）。
    pub = {
        "argv": [
            [
                "tools/sim/export-rl-rollout.ts",
                "--weights",
                "init_weights.json",
                "--out",
                "w0",
                "--stages",
                "1000",
                "--seeds",
                "1",
            ]
        ],
        "wver": "W" * 64,
        "workers": 0,
    }
    assert validate_rollout_spec(pub)["workers"] == 0
    msgs: list[str] = []
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    spec = _stub_spec(tmp_path, [(3, 7), (4, 1), (5, 2), (6, 3), (7, 4)], workers=0)
    out = run_iter_rollout(IterRunSpec(job_dir=job_dir, spec=spec, log=msgs.append))
    assert out["workers"] == 3, "节点自定 = 本机核数口径"
    assert any("并发定档" in m and "3" in m for m in msgs), msgs
    assert not any("并发夹取" in m for m in msgs), msgs  # 自定不是「夹」出来的

    # env=0（显式「不夹」）⇒ 自定仍取核数口径，**不能**塌成 MAX_WORKERS=256（评审 M4）
    monkeypatch.setenv(iter_rollout.ENV_WORKERS_CAP, "0")
    msgs2: list[str] = []
    job_dir2 = tmp_path / "job2"
    job_dir2.mkdir()
    out2 = run_iter_rollout(IterRunSpec(job_dir=job_dir2, spec=spec, log=msgs2.append))
    assert out2["workers"] == 3

    # env=正整数 = 上限（对自定档也生效）
    monkeypatch.setenv(iter_rollout.ENV_WORKERS_CAP, "2")
    msgs3: list[str] = []
    job_dir3 = tmp_path / "job3"
    job_dir3.mkdir()
    out3 = run_iter_rollout(IterRunSpec(job_dir=job_dir3, spec=spec, log=msgs3.append))
    assert out3["workers"] == 2


def test_workers_cap_falls_back_to_cores_on_garbage_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """env 写坏（非整数）⇒ 回落核数口径（不抛、不静默禁用夹取）。"""
    monkeypatch.setenv(iter_rollout.ENV_WORKERS_CAP, "lots")
    monkeypatch.setattr(iter_rollout, "cpu_worker_slots", lambda cores=None: 6)
    assert iter_rollout.workers_cap() == 6
    monkeypatch.setenv(iter_rollout.ENV_WORKERS_CAP, "0")
    assert iter_rollout.workers_cap() == 0


def test_workers_cap_reads_the_container_quota_not_the_host(monkeypatch: pytest.MonkeyPatch) -> None:
    """云机现场：`os.cpu_count()` 报 **224**（宿主机）而 cgroup 只给 **96** ⇒ 上限 **94**。

    这就是「不要把 96 核读成 240/224 核」那颗钉子：核数走 `common.platform_utils.effective_cores()`
    （配额/亲和掩码取小），于是日志里那个 `workers=220`（按 224 核算出来的）在云机上会被夹到
    94 —— 2.3× 超订就地消失，而不是等它把单局墙钟推过 5s 硬顶。
    """
    monkeypatch.delenv(iter_rollout.ENV_WORKERS_CAP, raising=False)
    monkeypatch.setattr(pu, "cgroup_cpu_quota", lambda: 96)  # 容器配额（物理数目）
    monkeypatch.setattr(pu, "affinity_cores", lambda: 224)  # 宿主机读数 / cpuset 放宽
    assert pu.effective_cores() == 96
    assert iter_rollout.workers_cap() == 94


def test_run_iter_rollout_rejects_undeclared_shard(tmp_path: Path, monkeypatch) -> None:
    stub_exec(monkeypatch, bun=sys.executable, ver="")
    spec = _stub_spec(tmp_path, [(3, 7), (4, 1)])
    spec["argv"] = spec["argv"][:1]  # 声明一局，但桩会按 argv 跑——先删声明集外的
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    # 声明集 = 1 局，但目录里多出一个（模拟导出器多产/串局）
    _write_shard(job_dir / shard_name(9, 9), 9, 9)
    with pytest.raises(ProtocolError):
        run_iter_rollout(IterRunSpec(job_dir=job_dir, spec=spec, log=lambda _m: None))


def test_run_iter_rollout_reports_rc_failure(tmp_path: Path, monkeypatch) -> None:
    stub_exec(monkeypatch, bun=sys.executable, ver="")
    bad = tmp_path / "bad.py"
    bad.write_text("import sys\nsys.exit(3)\n", encoding="utf-8")
    spec = {
        "argv": [[str(bad), "--out", "w0", "--stages", "0", "--seeds", "0"]],
        "wver": "w",
        "workers": 1,
        "game_timeout_sec": 0.0,
        "bun": sys.executable,
    }
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    from common.protocol import RetryableError

    with pytest.raises(RetryableError) as e:
        run_iter_rollout(IterRunSpec(job_dir=job_dir, spec=spec, log=lambda _m: None))
    assert "rc=3" in str(e.value)


# ------------------------------------------------------------------ 单局看门狗（2026-09-22 it34 651s 停滞）

#: 卡死的局：一个像素都不产（模拟 bun 子进程挂住）。
_STUB_HANG = """\
import time
time.sleep(3600)
"""

#: 第一次失败（留下半截 shard 并以 rc=3 退场）、第二次正常产出的局（marker 文件区分两次尝试）。
#:
#: 刻意用 **rc≠0** 而不是卡死来造第一次失败：测试要的是「重试 + 清理半截产出」这条路径，
#: 而卡死那条由看门狗用例（时间维度）覆盖——用 rc 就不依赖任何墙钟，重载机器上也不会闪红。
#: 同样刻意不 import numpy（它要几百毫秒，在 xdist 并行满载时会越过测试里那个小硬顶）。
_STUB_FLAKY = """\
import json, sys
from pathlib import Path
a = sys.argv[1:]
def val(flag):
    return a[a.index(flag) + 1] if flag in a else ""
out = Path(val("--out"))
out.mkdir(parents=True, exist_ok=True)
stage, seed, wver = int(val("--stages")), int(val("--seeds")), val("--wver")
d = out / f"rl_s{stage}_seed{seed}"
d.mkdir(parents=True, exist_ok=True)
marker = Path(r"@MARKER@")
if not marker.exists():
    # 半截产出：manifest.json 已写、obs.npy 还没写 —— 被杀/崩掉时它就留在盘上，
    # 而 scan_shard_dirs 只认「名字合法 + 有 manifest.json」，半截目录会被当成产出
    (d / "manifest.json").write_text(json.dumps({"stage": stage, "seed": seed, "wver": wver, "half": True}))
    marker.write_text("1")
    sys.exit(3)
(d / "obs.npy").write_bytes(b"OBS")
(d / "manifest.json").write_text(json.dumps({"stage": stage, "seed": seed, "wver": wver, "half": False}))
(out / "_rl_report.json").write_text(json.dumps({
    "games": 1, "winRate": 1.0, "outcomes": {"stage_clear": 1},
    "totalSamples": 2, "totalTicks": 20, "scoreList": [1.0], "dimLists": {"kills": [1.0]},
}))
"""


def _one_game_spec(tmp_path: Path, script: Path, **over) -> dict:
    """单局规格（假 bun = 本进程 python）。

    缺省硬顶 3s（而不是 0.2s）：假 bun 是**真 python 进程启动**，xdist -n 12 满载时启动
    就能到几百毫秒——0.2s 的硬顶会把「本该成功的局」误杀成失败（实测：整仓套件里闪红一次，
    单跑却绿）。所以只有**故意要超时**的用例才显式给小于启动开销的硬顶。
    """
    argv = [[str(script), "--out", "w0", "--stages", "0", "--seeds", "0", "--wver", "W" * 64]]
    s = {"argv": argv, "wver": "W" * 64, "workers": 1, "game_timeout_sec": 3.0,
         "bun": sys.executable}
    s.update(over)
    return s


def _fast_watchdog(monkeypatch: pytest.MonkeyPatch) -> None:
    """把轮询粒度调小（生产 0.5s）——否则每个用例都要等秒级。

    patch 的是 `common.game_watch` 的常量（**单一来源**）：调用点读的都是模块属性，
    所以改这一份就处处生效（import 成局部名会抄出第二份绑定，patch 不到）。
    """
    monkeypatch.setattr(game_watch, "GAME_POLL_SEC", 0.05)
    stub_exec(monkeypatch, bun=sys.executable, ver="")


def test_hung_game_is_retried_then_fails_loud(tmp_path: Path, monkeypatch) -> None:
    """卡死的局：原地重跑完所有尝试，报错里**点名是哪一局**（不是只有计数）。"""
    _fast_watchdog(monkeypatch)
    monkeypatch.setattr(game_watch, "GAME_MAX_ATTEMPTS", 2)
    script = tmp_path / "hang.py"
    script.write_text(_STUB_HANG, encoding="utf-8")
    msgs: list[str] = []
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    with pytest.raises(RetryableError) as e:
        run_iter_rollout(
            IterRunSpec(
                job_dir=job_dir,
                spec=_one_game_spec(tmp_path, script, game_timeout_sec=0.2),
                log=msgs.append,
            )
        )
    text = str(e.value)
    assert "连续 2 次失败" in text and "s0/d0" in text
    assert any("单局重试 2/2" in m and "s0/d0" in m for m in msgs), msgs


def test_flaky_game_is_retried_in_place_and_round_succeeds(tmp_path: Path, monkeypatch) -> None:
    """第一次卡死的局：重跑成功 ⇒ 整轮成功，且**半截 shard 被清掉后重写**。"""
    _fast_watchdog(monkeypatch)
    marker = tmp_path / "flaky.marker"
    script = tmp_path / "flaky.py"
    script.write_text(_STUB_FLAKY.replace("@MARKER@", str(marker)), encoding="utf-8")
    msgs: list[str] = []
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    out = run_iter_rollout(
        IterRunSpec(
            job_dir=job_dir,
            spec=_one_game_spec(tmp_path, script),
            log=msgs.append,
        )
    )
    assert len(out["shard_dirs"]) == 1
    shard = Path(out["shard_dirs"][0])
    assert (shard / "obs.npy").exists(), sorted(p.name for p in shard.iterdir())
    # 收下的必须是**重跑那一份**（`half=False`），不是被杀那一次留下的半截 manifest
    assert json.loads((shard / "manifest.json").read_text()) ["half"] is False
    assert out["report"]["games"] == 1 and out["report"]["totalSamples"] == 2
    assert any("单局重试 2/3" in m and "rc=3" in m for m in msgs), msgs
    assert marker.exists()


def test_clean_overrun_is_machine_stall_not_in_place_retry(
    tmp_path: Path, monkeypatch
) -> None:
    """★ 清理超界 ⇒ **机器级停滞**（不就地重跑），且**重试行先于清理**（2026-10-07 评审 P0-1/P0-2）。

    旧形态两处都反着：`_clean_attempt` 裸调、且排在 `retry_line` **之前** —— 挂住的挂载点上
    44 条线程各自吃满整条链路的上界（整轮 32s → 355s），而「重试过的局 0 个」是假象
    （那行永远打不出来）。修后：① 顺序反过来；② 超界 ⇒ `UnreapableChildError`（本局不产出，
    交整轮重投）—— 绝不「照常重跑这一局」：被放弃的删除者可能晚到，删掉新写者刚写的同一批
    路径（「目录齐、obs 截断」= 静默错数据，`_clean_attempt` 存在的全部理由）。
    """
    _fast_watchdog(monkeypatch)
    marker = tmp_path / "flaky.marker"
    script = tmp_path / "flaky.py"
    script.write_text(_STUB_FLAKY.replace("@MARKER@", str(marker)), encoding="utf-8")
    msgs: list[str] = []
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    release = threading.Event()
    calls: list[int] = []
    real_clean = iter_rollout._clean_attempt

    def clean(jd: Path, argv: list[str]) -> None:
        calls.append(1)
        if len(calls) == 1:  # 第一次（逐局重试前那次）永不返回 = 挂住的挂载点
            release.wait()
            return
        real_clean(jd, argv)

    stub_exec(monkeypatch, clean_attempt=clean)
    monkeypatch.setattr(game_watch, "CLEAN_CEILING_SEC", 0.1)
    games: list[list[str]] = []
    real_one = iter_rollout._run_one_game

    def counted(*a, **kw):  # 替身：只记「哪几局真的开跑过」
        games.append(list(a[0].argv))
        return real_one(*a, **kw)

    stub_exec(monkeypatch, run_game=counted)
    try:
        out = run_iter_rollout(
            IterRunSpec(
                job_dir=job_dir,
                spec=_one_game_spec(tmp_path, script),
                log=msgs.append,
            )
        )
    finally:
        release.set()  # 放掉被放弃的那条 daemon 线程（挂住的替身）
    # 整轮成功（只补那一局）——但走的是「清理超界 ⇒ 整轮重投」那条路
    assert out["report"]["games"] == 1 and len(out["shard_dirs"]) == 1
    assert any("半截产出清不掉" in m and "不就地重跑" in m for m in msgs), msgs
    assert any("整轮重投第 1 次" in m for m in msgs), msgs
    # 顺序即判据：重试行必须先于清理超界行（否则「重试过的局 0 个」永远是真的）
    i_retry = next(i for i, m in enumerate(msgs) if "单局重试 2/3" in m)
    i_clean = next(i for i, m in enumerate(msgs) if "半截产出清不掉" in m)
    assert i_retry < i_clean, msgs
    # 只开跑过**两局**：链 A 的 attempt 1 + 重投后链 B 的 attempt 1。旧语义（照常就地面跑）
    # 会看到第三局（链 A 的 attempt 2）——那正是「两个写者写同一份 shard」的那条路。
    assert len(games) == 2, games


def test_run_one_game_self_kills_when_the_attempt_was_abandoned(
    tmp_path: Path, monkeypatch
) -> None:
    """★ 被放弃的尝试在 `Popen` 返回那一刻**自清**（评审 P1-4 点名的 exec 握手窗口）。

    形态等价于真实现场：整条链路的墙钟上界正好在「子进程已经起来、父线程刚拿回 pid」这一瞬间
    超了。旧形态会照常跑完整局并往 `w{i}/` 写（=「同一目录上可能还有活写者」）；现在它必须就地
    处决自己刚起的进程、不产出。
    """
    _fast_watchdog(monkeypatch)
    script = tmp_path / "slow1s.py"
    script.write_text(_STUB_SLOW.replace("@SECS@", "1"), encoding="utf-8")
    msgs: list[str] = []
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    killed: list[object] = []
    real_kill = iter_rollout.kill_process_tree

    def _kill(p: object) -> None:
        killed.append(p)
        real_kill(p)

    monkeypatch.setattr(iter_rollout, "kill_process_tree", _kill)
    abandoned = threading.Event()

    class _AbandonOnReturnPopen:
        """真起进程，但**在返回给调用方之前**置位 `abandoned`（= exec 握手期间超界）。"""

        real: Any = subprocess.Popen

        def __init__(self, argv: object, **kw: object) -> None:
            self.proc = self.real(argv, **kw)
            abandoned.set()

        def __getattr__(self, name: str) -> object:
            return getattr(self.proc, name)

    monkeypatch.setattr(iter_rollout.subprocess, "Popen", _AbandonOnReturnPopen)
    argv = _one_game_spec(tmp_path, script)["argv"][0]
    with pytest.raises(UnreapableChildError) as ei:
        iter_rollout._run_one_game(
            iter_rollout.OneGameSpec(
                sys.executable, argv, job_dir, tmp_path, "w0", 5.0,
                log=msgs.append, abandoned=abandoned,
            )
        )
    assert "超界后自清" in str(ei.value) and "s0/d0" in str(ei.value)
    assert killed, "被放弃的尝试必须就地处决自己刚起的子进程"
    assert not (job_dir / "w0" / "rl_s0_seed0").exists(), "被放弃的尝试不许产出"


def test_run_one_game_refuses_to_start_when_already_abandoned(
    tmp_path: Path, monkeypatch
) -> None:
    """被放弃的链**不再开写**：`Popen` 根本不该被构造（连 `mkdir` 之前就拦住）。"""
    _fast_watchdog(monkeypatch)
    script = tmp_path / "ok.py"
    script.write_text(_STUB_SLOW.replace("@SECS@", "0"), encoding="utf-8")
    msgs: list[str] = []
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    abandoned = threading.Event()
    abandoned.set()

    def no_popen(*a: object, **kw: object) -> object:
        raise AssertionError("被放弃的尝试不许再起进程")

    monkeypatch.setattr(iter_rollout.subprocess, "Popen", no_popen)
    argv = _one_game_spec(tmp_path, script)["argv"][0]
    with pytest.raises(UnreapableChildError) as ei:
        iter_rollout._run_one_game(
            iter_rollout.OneGameSpec(
                sys.executable, argv, job_dir, tmp_path, "w0", 5.0,
                log=msgs.append, abandoned=abandoned,
            )
        )
    assert "不再开写" in str(ei.value)
    assert not (job_dir / "w0").exists(), "连 mkdir 都不该做"


def test_clean_attempt_removes_half_outputs_but_never_escapes_job_dir(tmp_path: Path) -> None:
    """清理只在 job 目录内删（半截 shard / out 目录），越界路径一律跳过。"""
    job_dir = tmp_path / "job"
    argv = ["stub.py", "--out", "w0", "--stages", "0", "--seeds", "0"]
    inside = job_dir / "w0" / "rl_s0_seed0"
    inside.mkdir(parents=True)
    (inside / "manifest.json").write_text("{}")
    (job_dir / "w0" / "rollout.log").write_text("x")
    # 同名的 shard 目录但**在 job 目录外面**（不得被删）
    outside = tmp_path / "other" / "rl_s0_seed0"
    outside.mkdir(parents=True)
    (outside / "manifest.json").write_text("{}")
    iter_rollout._clean_attempt(job_dir, argv)
    assert not (job_dir / "w0").exists()
    assert outside.exists() and (outside / "manifest.json").exists()


def test_plan_without_timeout_uses_node_fallback_cap(tmp_path: Path, monkeypatch) -> None:
    """plan 给 0 ⇒ **节点兜底硬顶**（旧口径「0 = 不限」= 卡住的局永远等下去）。"""
    _fast_watchdog(monkeypatch)
    monkeypatch.setattr(game_watch, "DEFAULT_GAME_TIMEOUT_SEC", 0.2)
    monkeypatch.setattr(game_watch, "GAME_MAX_ATTEMPTS", 1)
    script = tmp_path / "hang.py"
    script.write_text(_STUB_HANG, encoding="utf-8")
    msgs: list[str] = []
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    spec = _one_game_spec(tmp_path, script, game_timeout_sec=0.0)
    with pytest.raises(RetryableError) as e:
        run_iter_rollout(IterRunSpec(job_dir=job_dir, spec=spec, log=msgs.append))
    assert "硬顶 0.2s" in str(e.value)
    # 启动日志必须自报口径：是 plan 指定的还是节点兜底的（否则「为什么被杀了」无从归因）
    assert any("看门狗" in m and "兜底" in m for m in msgs), msgs


def test_retry_gets_relaxed_cap_only_when_plan_did_not_set_one(
    tmp_path: Path, monkeypatch
) -> None:
    """重试的上限：plan 没给 ⇒ ×4；plan 给了 ⇒ 首次一字不改、**重试** ×`EXPLICIT_RETRY_FACTOR`。

    2026-10-25 修正（真机 y34-hitfix 云机段）：plan 写死 20s、三次尝试全 20s ⇒ 一条 stage-2000
    的慢局在 4 核云机上永远过不去 ⇒ 整轮 `RetryableError`、段末 failed。重试的语义是兜底，
    不该被首次的配置锁死（放大比自定档保守一半）。
    """
    _fast_watchdog(monkeypatch)
    # 基准硬顶 0.1 → 0.05（2026-09-29，§43）：判据是「**倍率**」（非显式 ⇒ ×RETRY_TIMEOUT_FACTOR，
    # 显式 ⇒ 一字不改），而硬顶值就是本用例的固有开销（两个 hang 子进程各要真跑满它）。
    monkeypatch.setattr(game_watch, "DEFAULT_GAME_TIMEOUT_SEC", 0.05)
    script = tmp_path / "hang.py"
    script.write_text(_STUB_HANG, encoding="utf-8")
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    msgs: list[str] = []
    with pytest.raises(RetryableError):
        run_iter_rollout(
            IterRunSpec(
                job_dir=job_dir,
                spec=_one_game_spec(tmp_path, script, game_timeout_sec=0.0),
                log=msgs.append,
            )
        )
    assert any("本次上限 0.2s" in m for m in msgs), msgs  # 0.05s × RETRY_TIMEOUT_FACTOR(4)

    msgs_explicit: list[str] = []
    job_dir2 = tmp_path / "job2"
    job_dir2.mkdir()
    with pytest.raises(RetryableError):
        run_iter_rollout(
            IterRunSpec(
                job_dir=job_dir2,
                spec=_one_game_spec(tmp_path, script, game_timeout_sec=0.05),
                log=msgs_explicit.append,
            )
        )
    widened = 0.05 * game_watch.EXPLICIT_RETRY_FACTOR
    assert any(f"本次上限 {widened:g}s" in m for m in msgs_explicit), msgs_explicit


def test_round_logs_game_time_distribution(tmp_path: Path, monkeypatch) -> None:
    """每轮收尾必须打单局耗时分布（<5s 这条线靠真数据校准，不靠猜）。"""
    _fast_watchdog(monkeypatch)
    marker = tmp_path / "flaky.marker"
    script = tmp_path / "flaky.py"
    script.write_text(_STUB_FLAKY.replace("@MARKER@", str(marker)), encoding="utf-8")
    msgs: list[str] = []
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    run_iter_rollout(
        IterRunSpec(
            job_dir=job_dir,
            spec=_one_game_spec(tmp_path, script),
            log=msgs.append,
        )
    )
    dist = [m for m in msgs if "单局耗时" in m]
    assert len(dist) == 1, msgs
    assert "p50=" in dist[0] and "最慢：s0/d0=" in dist[0] and "重试过的局 1 个" in dist[0]


def test_slow_game_warn_names_the_game(tmp_path: Path, monkeypatch) -> None:
    """慢局（>软告警阈值、未到硬顶）⇒ 当场点名，且不影响整轮成功。"""
    _fast_watchdog(monkeypatch)
    monkeypatch.setattr(game_watch, "SLOW_GAME_WARN_SEC", 0.1)
    # 硬顶给得宽：这局只是慢（0.4s），不是卡死 —— 它必须跑完并成功
    script = tmp_path / "slow-ok.py"
    script.write_text(_STUB_SLOW.replace("@SECS@", "0.4"), encoding="utf-8")
    msgs: list[str] = []
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    out = run_iter_rollout(
        IterRunSpec(
            job_dir=job_dir,
            spec=_one_game_spec(tmp_path, script, game_timeout_sec=20.0),
            log=msgs.append,
        )
    )
    assert any("异常慢" in m and "s0/d0" in m for m in msgs), msgs
    assert out["report"]["games"] == 1
    assert not any("单局重试" in m for m in msgs), msgs  # 慢 ≠ 失败：不该重跑


#: 只是慢、最终成功的局（软告警用；不卡死也不留半截产出）。
_STUB_SLOW = """\
import json, sys, time
from pathlib import Path
a = sys.argv[1:]
def val(flag):
    return a[a.index(flag) + 1] if flag in a else ""
time.sleep(@SECS@)
out = Path(val("--out"))
out.mkdir(parents=True, exist_ok=True)
stage, seed, wver = int(val("--stages")), int(val("--seeds")), val("--wver")
d = out / f"rl_s{stage}_seed{seed}"
d.mkdir(parents=True, exist_ok=True)
(d / "obs.npy").write_bytes(b"OBS")
(d / "manifest.json").write_text(json.dumps({"stage": stage, "seed": seed, "wver": wver}))
(out / "_rl_report.json").write_text(json.dumps({
    "games": 1, "winRate": 1.0, "outcomes": {"stage_clear": 1},
    "totalSamples": 2, "totalTicks": 20, "scoreList": [1.0], "dimLists": {"kills": [1.0]},
}))
"""


# ------------------------------------------------------------------ 子进程回收 / 整轮停滞
# （2026-09-25 二次取证「rollout 卡死机器半天」：一条线程卡在无上限的 syscall 上 ⇒ 整轮收不齐）


class _UnreapablePopen:
    """「SIGKILL 之后仍收不了尸」的子进程替身（D 状态 / 挂住的挂载点 —— 真态在单测里造不出来）。

    契约就是被测的那一条：`wait(timeout)` 永远超时（真实现里要等不可中断的 IO 返回）。
    `wait()` **没有上限**时真实现永远不返回 —— 所以这里记一笔并立刻返回，好让断言说清
    「不许没有上限」，而不是让用例自己挂在那儿（那正是生产事故的形态）。
    """

    instances: list[_UnreapablePopen] = []

    def __init__(self, argv: object, **_kw: object) -> None:
        self.argv = argv
        # 一个不可能存在的 pid：killpg 会 ESRCH（助手自己吞掉、退回单进程 kill），
        # 所以真信号永远打不到任何东西上；同时它也不是 0（killpg(0) = 打自己那一组）。
        self.pid = 2**31 - 1
        self.killed = 0
        self.unbounded_waits = 0
        self.bounded_waits: list[float] = []
        self.returncode: int | None = None
        _UnreapablePopen.instances.append(self)

    def kill(self) -> None:
        self.killed += 1

    def poll(self) -> int | None:
        return self.returncode

    def wait(self, timeout: float | None = None) -> int:
        if timeout is None:
            self.unbounded_waits += 1
            return 1
        self.bounded_waits.append(float(timeout))
        raise subprocess.TimeoutExpired("unreapable", timeout)


class _FlakyPopen:
    """前 `fail_first` 个**本局的**子进程「SIGKILL 之后收不了尸」，之后委派真 `Popen`。

    为什么要能「后来好了」：轮内重投的语义是**只补没产出的那几局**（机器一好就接上）——
    用例要真走完这条路（真的产出 shard、真的走轮末校验），而不是靠断言「循环不会结束」。
    只数 `match` 命中的那些 argv：轮里还会有别的子进程（长驻池的 `serve-loop`），
    它们的死活不该被这个替身改掉（否则用例测的不再是「某一局收不了尸」）。
    """

    real: Any = None
    match = ""
    fail_first = 1
    made = 0
    instances: list[_FlakyPopen] = []

    def __new__(cls, argv: object, **kw: object) -> Any:
        joined = " ".join(str(a) for a in (argv if isinstance(argv, (list, tuple)) else [argv]))
        if not cls.match or cls.match not in joined:
            return cls.real(argv, **kw)
        cls.made += 1
        if cls.made > cls.fail_first:
            return cls.real(argv, **kw)
        return object.__new__(cls)

    def __init__(self, argv: object, **_kw: object) -> None:
        self.argv = argv
        self.pid = 2**31 - 1  # 不可能存在的 pid：killpg ESRCH（真信号打不到任何东西）
        self.killed = 0
        self.unbounded_waits = 0
        self.bounded_waits: list[float] = []
        self.returncode: int | None = None
        type(self).instances.append(self)

    def kill(self) -> None:
        self.killed += 1

    def poll(self) -> int | None:
        return self.returncode

    def wait(self, timeout: float | None = None) -> int:
        if timeout is None:
            self.unbounded_waits += 1
            return 1
        self.bounded_waits.append(float(timeout))
        raise subprocess.TimeoutExpired("unreapable", timeout)


def test_kill_and_reap_bounds_the_wait_and_books_the_leftover(monkeypatch) -> None:
    """★ 回收**有上限**：杀不掉的子进程不许把这一局的线程按在 `waitpid` 上（事故形态）。

    旧代码是 `p.kill(); p.wait()`：日志里那一局照旧写着「硬顶 5s」（elapsed 在 kill **之前**
    算），现场却是整轮 890s 一行不动。
    """
    monkeypatch.setattr(iter_rollout, "KILL_REAP_SEC", 0.05)
    killed: list[object] = []
    monkeypatch.setattr(iter_rollout, "kill_process_tree", lambda p: killed.append(p))
    msgs: list[str] = []
    p = _UnreapablePopen(["stub"])
    _UnreapablePopen.instances.clear()
    try:
        reaped = iter_rollout._kill_and_reap(
            p, label="s0/d0", log=msgs.append, where="w0/rollout.log"
        )
        assert reaped is False
        assert killed == [p], "kill 必须走进程组那一条（连 bun 自己带的子进程一起带走）"
        assert p.unbounded_waits == 0, "不许出现无上限的 wait（那正是整轮挂住的成因）"
        assert p.bounded_waits == [0.05], p.bounded_waits
        # 现场必须响亮（带局身份 + 已收不了的读数）：否则轮末只剩一个没信息量的计数
        assert any("子进程杀不掉" in m and "s0/d0" in m and "回收不了" in m for m in msgs), msgs
        assert pu.unreaped_count() == 1, "收不了的要记账（之后非阻塞地再碰一次）"
        p.returncode = 0  # 它后来退出了
        assert pu.sweep_unreaped() >= 1 and pu.unreaped_count() == 0
    finally:
        _UnreapablePopen.instances.clear()
        pu.sweep_unreaped()


def _flaky_popen(monkeypatch: pytest.MonkeyPatch, script: Path, *, fail_first: int) -> type[_FlakyPopen]:
    """把 `subprocess.Popen` 换成「前 `fail_first` 个**本局**子进程收不了尸」的替身。"""
    _FlakyPopen.real = subprocess.Popen
    _FlakyPopen.match = str(script)
    _FlakyPopen.fail_first = fail_first
    _FlakyPopen.made = 0
    _FlakyPopen.instances = []
    monkeypatch.setattr(iter_rollout.subprocess, "Popen", _FlakyPopen)
    return _FlakyPopen


def _sweep_leftovers() -> None:
    """收尸尽到就行（记账是模块级共享的，用例自己收干净，别给别的用例留僵尸候选）。"""
    for inst in _FlakyPopen.instances:
        inst.returncode = 1
    sweep = getattr(pu, "sweep_unreaped", None)
    if sweep is not None:
        sweep()


def test_a_child_that_cannot_be_reaped_is_retried_in_round_never_failing(
    tmp_path: Path, monkeypatch
) -> None:
    """★ 机器级停滞（SIGKILL 之后收不了尸）**在轮内重投**，整轮不许失败、不许挂住。

    用户 2026-09-25 口径：失败就重试，不许关云机让任务失败，也不许空转烧配额。三条一起钉：

      ① 整轮不许出现**无上限的 wait** —— 旧代码就是 `p.kill(); p.wait()`，真实现里那一刻
         永远不返回，而日志照旧写着「硬顶 5s」（elapsed 是 kill 之前算的）：890s 零行就是这么来的；
      ② 这一局**不就地重跑** —— 同一个 `w{i}/` 上会再起一个写者，而旧的那个可能还活着 ⇒ 两个
         进程写同一份 shard（半截/交错）⇒ 静默错数据（`_clean_attempt` 存在的全部理由）⇒
         它必须走「清半截产出 + 与本轮其它没产出的局一起重投」那条路；
      ③ 重投后整轮**成功**（不抛、不报失败、不去动调用方的重试预算），且只补没产出的局。
    """
    _fast_watchdog(monkeypatch)
    # 留 2 次好让「万一走了单局重跑」在日志里看得出来（默认 3 次会把重跑藏进正常重试里）
    monkeypatch.setattr(game_watch, "GAME_MAX_ATTEMPTS", 2)
    # ⚠ 硬顶值 = 本用例的固有开销：**第一次（替身）必须把硬顶跑满**才能走到「杀不掉」
    # 那条路。判据分档：**只裁替身那一次**（`_FlakyPopen.made < fail_first` = 替身还没
    # 被 spawn 过）—— 之后（整轮重投的真跑）给 20s。只按 `attempt <= 1` 分档不够：重投的
    # 真跑是它自己那局的**第 1 次尝试**，负载下再拿 0.5s 裁就是在测机器负载（真 python
    # 启动超顶 ⇒ 打出一行**合法**的「单局重试 2/2」，撞断言②；2026-10-02 全量 -n 12 实测、
    # 单跑恒绿）。真跑只要没死就成功，pytest 的 60s/用例外墙先兜底。
    def _cap_substitute_attempt_only(base: float, attempt: int, explicit: bool = False) -> float:
        if attempt <= 1 and _FlakyPopen.made < _FlakyPopen.fail_first:
            return float(base)
        return 20.0

    monkeypatch.setattr(game_watch, "attempt_timeout_sec", _cap_substitute_attempt_only)
    script = tmp_path / "ok.py"
    script.write_text(_STUB_SLOW.replace("@SECS@", "0"), encoding="utf-8")
    _flaky_popen(monkeypatch, script, fail_first=1)
    msgs: list[str] = []
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    t0 = time.time()
    try:
        out = run_iter_rollout(
            IterRunSpec(
                job_dir=job_dir,
                spec=_one_game_spec(tmp_path, script, game_timeout_sec=0.5),
                log=msgs.append,
            )
        )
        wall = time.time() - t0
    finally:
        spawned = list(_FlakyPopen.instances)
        _sweep_leftovers()
    # timing-ok: 上界兜底（重投只需有界，30s 只挡挂起）
    assert wall < 30.0, f"重投必须有界（不能把线程按在 waitpid 上）：{wall:.1f}s"
    assert spawned, "替身必须真的被起过"
    # ① 回收不许没有上限（旧形态）
    assert sum(i.unbounded_waits for i in spawned) == 0, "回收不许没有上限（那会永远不返回）"
    assert any("杀不掉" in m for m in msgs), f"「收不了尸」必须响亮留痕：{msgs}"
    # ② 收不了尸的局不走单局重跑（同一目录上可能还有活写者）
    assert not any("单局重试" in m for m in msgs), f"收不了尸的局不许就地重跑：{msgs}"
    # ③ 整轮重投 —— 可见、只补没产出的局 —— 而且整轮跑成了
    assert any("整轮重投第 1 次" in m for m in msgs), f"必须有整轮重投那一行：{msgs}"
    assert any("整轮重投=1 次" in m for m in msgs), f"重投这事要在轮账里留痕：{msgs}"
    assert out["report"]["games"] == 1, f"重投之后整轮必须成功：{out['report']}"
    assert out["report"]["shards"] == 1


def test_reap_stall_round_retry_is_unbounded_unless_operator_caps_it(
    tmp_path: Path, monkeypatch
) -> None:
    """重投次数**缺省不限**（机器一好就接上）；`NN_ROLLOUT_ROUND_RETRY_MAX` 是操作员的退出阀。

    为什么不能把「机器级停滞」当成一轮失败扔出去：外层每条腿的预算都很小
    （云机自主段 `remote/run_loop._run_with_retries` 只有 3 次）⇒「一台机器短管卡住」
    三次就把整段训练判死（用户口径：不许关云机让任务失败）。
    """
    _fast_watchdog(monkeypatch)
    monkeypatch.setenv(iter_rollout.ENV_ROUND_RETRY_MAX, "2")
    script = tmp_path / "ok.py"
    script.write_text(_STUB_SLOW.replace("@SECS@", "0"), encoding="utf-8")
    _flaky_popen(monkeypatch, script, fail_first=99)  # 一直是收不了尸（每次都走替身，不会真起进程）
    msgs: list[str] = []
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    t0 = time.time()
    try:
        with pytest.raises(RetryableError) as ei:
            run_iter_rollout(
                IterRunSpec(
                    job_dir=job_dir,
                    spec=_one_game_spec(tmp_path, script, game_timeout_sec=0.2),
                    log=msgs.append,
                )
            )
        wall = time.time() - t0
    finally:
        _sweep_leftovers()
    # timing-ok: 上界兜底（同上有界：每轮都不得按在 waitpid 上）
    assert wall < 30.0, f"连重投也必须每轮有界：{wall:.1f}s"
    assert len([m for m in msgs if "整轮重投第" in m]) == 2, msgs  # 上限 2：重投两次
    assert "机器级停滞" in str(ei.value), ei.value
    assert iter_rollout.ENV_ROUND_RETRY_MAX in str(ei.value), str(ei.value)
    # 缺省（不设 env）不许退化成有上限
    monkeypatch.delenv(iter_rollout.ENV_ROUND_RETRY_MAX)
    assert iter_rollout.round_retry_max() == 0


def test_a_round_that_stalls_names_the_games_still_in_flight(
    tmp_path: Path, monkeypatch
) -> None:
    """★ 整轮停滞必须当场点名（带还在飞的局身份）。

    为什么（2026-09-25 现场）：进度行与心跳都挂在「有局结算」上 ⇒ 所有线程一起卡住时它们
    **一起哑**，日志里从 5s 的 270/336 直接跳到 890s 之后的下一行。停机时唯一能回答
    「谁卡住了」的就是这条。
    """
    _fast_watchdog(monkeypatch)
    monkeypatch.setattr(game_watch, "STALL_WARN_SEC", 0.2)
    script = tmp_path / "slow-ok.py"
    script.write_text(_STUB_SLOW.replace("@SECS@", "0.6"), encoding="utf-8")
    msgs: list[str] = []
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    out = run_iter_rollout(
        IterRunSpec(
            job_dir=job_dir,
            spec=_one_game_spec(tmp_path, script, game_timeout_sec=20.0),
            log=msgs.append,
        )
    )
    stalls = [m for m in msgs if "整轮停滞" in m]
    assert stalls, f"停滞这么久必须有读数（否则停机时什么都看不见）：{msgs}"
    assert "s0/d0" in stalls[0] and "在飞" in stalls[0], stalls[0]
    assert out["report"]["games"] == 1  # 慢 ≠ 失败：它照常跑完
    # 跑得动的轮子不该有这条。注意别拿「亚秒级」当判据：xdist -n 12 满载时一个 python 桩的
    # 启动就是 ~0.5s（实测 ≤5s 警告线都被别人的用例踩到过）——这里把线放到 30s，钉的是
    # 「正常轮不报警」，不是「机器必须够快」（那正是本仓禁止的拿时长当同步）。
    monkeypatch.setattr(game_watch, "STALL_WARN_SEC", 30.0)
    fast = tmp_path / "fast-ok.py"
    fast.write_text(_STUB_SLOW.replace("@SECS@", "0"), encoding="utf-8")
    msgs2: list[str] = []
    job_dir2 = tmp_path / "job2"
    job_dir2.mkdir()
    run_iter_rollout(
        IterRunSpec(
            job_dir=job_dir2,
            spec=_one_game_spec(tmp_path, fast, game_timeout_sec=20.0),
            log=msgs2.append,
        )
    )
    assert not any("整轮停滞" in m for m in msgs2), msgs2


class _UncancellableStub:
    """第一次跑某一局时**永不返回**（模拟 D 状态的挂载点 IO / 不可取消的 syscall）。

    真态在单测里造不出来（要真的卡住的挂载点），所以替身只用一条永不置位的 `Event` 把那条
    线程钉住：它既不返回也不抛 —— 这正是整轮被当人质的形态（5s 硬顶、看门狗都在它之后）。
    """

    def __init__(self, real: Any) -> None:
        self.real = real
        self.calls = 0
        self.blocked = 0
        self.release = threading.Event()

    def __call__(self, *a: Any, **k: Any) -> Any:
        self.calls += 1
        if self.calls == 1:
            self.blocked += 1
            self.release.wait()  # 不可取消：永远不返回
            raise AssertionError("不可取消的阻塞不该返回（本用例靠超界收场）")
        return self.real(*a, **k)


def test_a_game_stuck_in_uncancellable_io_cannot_hold_the_round_hostage(
    tmp_path: Path, monkeypatch
) -> None:
    """★ 一局卡在**不可取消**的阻塞点上，不许把整轮当人质（2026-10-06 Kaggle 离线轮取证）。

    现场（用户真机日志）：`[serve-pool] 熔断` 之后每 120s 一条「整轮停滞：… 还有 55 局在飞」、
    一局都不结算，十几分钟不动；同屏还有「单局子进程杀不掉 … 很可能卡在不可中断的 IO 里」
    ——那行提示说的就是这一档：子进程 SIGKILL 都收不了尸（D 状态），**父进程自己**也一样会卡在
    挂住的挂载点上（`mkdir`/`open`/写盘/`Popen` 等子进程 exec 成功的那一手 `os.read`），
    这些调用既不返回也不抛。

    为什么旧形态一次都触发不了重投：`wait(FIRST_COMPLETED)` 只在「有 future 结算」时才醒来，
    而 future 结算的前提是「它的线程返回」——线程卡在不可取消的 syscall 上就永远不返回；
    于是轮循环永远出不了 `while inflight`，而轮内重投的触发条件是「有 future 抛了
    `UnreapableChildError`」——那条路也就永远走不到。

    修法 = 一局**整条链路**有自己的墙钟上界（`game_watch.game_ceiling_sec` +
    `platform_utils.call_bounded`，真活跑在一条可放弃的 daemon 线程里）：超界按机器级停滞
    收场（清半截产出 + 整轮重投，**不**就地重跑），被放弃的线程不 join。
    """
    _fast_watchdog(monkeypatch)
    script = tmp_path / "ok.py"
    script.write_text(_STUB_SLOW.replace("@SECS@", "0"), encoding="utf-8")
    stub = _UncancellableStub(iter_rollout._run_one_game)
    stub_exec(monkeypatch, run_game=stub)

    # 墙钟上界：只裁**替身那一次**（毫秒级）；替身之后的真跑给足 —— 否则会把「真 python 启动
    # 慢于 0.3s」误当成机器卡住，整轮在那里空转重投（判据是「超界有没有收场」，与绝对长度无关）。
    #
    # 上界在**每次尝试之前**算（`iter_rollout` 先算后跑）⇒ 还没跑过（`calls == 0`）才是替身那一次。
    # 2026-10-07 修：原写 `<= 1` 把**第一次重投**也裁到 0.3s —— 真跑（spawn + 导入 + 存盘）常在
    # 0.3–0.5s，静默时恰好压线、机器一忙必越界，于是多算一次重投（`整轮重投=2 次`）而假红。
    def _ceiling(base: float, explicit: bool = False, reap_sec: float | None = None) -> float:
        return 0.3 if stub.calls == 0 else 60.0

    monkeypatch.setattr(game_watch, "game_ceiling_sec", _ceiling)
    msgs: list[str] = []
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    t0 = time.time()
    try:
        out = run_iter_rollout(
            IterRunSpec(
                job_dir=job_dir,
                spec=_one_game_spec(tmp_path, script),
                log=msgs.append,
            )
        )
        wall = time.time() - t0
    finally:
        stub.release.set()  # 放掉替身那条 daemon 线程（别让它白占一条线程到套件结束）
    # timing-ok: 上界兜底（超界只需有界，30s 只挡挂起：旧形态在这里永远不会返回）
    assert wall < 30.0, f"整轮不许被一局按死：{wall:.1f}s"
    assert stub.blocked == 1, "替身必须真的卡过一次（否则本用例什么都没测到）"
    # 超界必须当场点名（带局身份 + 上界值）——否则停机时只知道「没结算」
    assert any("单局超界" in m and "s0/d0" in m and "0.3s" in m for m in msgs), msgs
    # 超界的局**不走单局重跑**（同一目录上可能还有活写者）；由整轮重投只补这一局
    assert not any("单局重试" in m for m in msgs), f"超界的局不许就地重跑：{msgs}"
    assert any("整轮重投第 1 次" in m for m in msgs), msgs
    assert any("整轮重投=1 次" in m for m in msgs), f"重投要在轮账里留痕：{msgs}"
    assert out["report"]["games"] == 1 and out["report"]["shards"] == 1, out["report"]


class _UncancellableScan:
    """轮末扫盘那一步**永不返回**（挂住的挂载点上 rglob/读 manifest/内容哈希的真实形态）。"""

    def __init__(self, real: Any) -> None:
        self.real = real
        self.calls = 0
        self.blocked = 0
        self.release = threading.Event()

    def __call__(self, *a: Any, **k: Any) -> Any:
        self.calls += 1
        self.blocked += 1
        self.release.wait()  # 不可取消：永远不返回
        raise AssertionError("不可取消的阻塞不该返回（本用例靠超界收场）")


def test_a_round_end_scan_that_never_returns_stalls_the_round_loudly(
    tmp_path: Path, monkeypatch
) -> None:
    """★ 轮末扫盘（主线程上的全量文件 IO）也有墙钟上界（2026-10-06 §32.4 ⑤ 的下一个位置）。

    为什么它比游戏线程那一档更难查：那一步在**主线程**上，卡住时既没有「整轮停滞」（那行只在
    轮循环里打），也没有任何还在飞的局 ⇒ 日志完全静默、整轮永不返回。所以上界超了必须
    ① 当场点名「是哪一步」（`verify_shards`/`collect_reports`/`collect_shard_manifests`），
    ② 按**机器级停滞**上交（`UnreapableChildError` ⇒ 外层还租约 + 立即重领重投），
    而**不是**把它读成「这一轮的确定性失败」（那是把机器的病记在内容头上）。
    """
    _fast_watchdog(monkeypatch)
    monkeypatch.setattr(game_watch, "SCAN_CEILING_SEC", 0.2)
    stub = _UncancellableScan(iter_rollout.verify_shards)
    monkeypatch.setattr(iter_rollout, "verify_shards", stub)
    script = tmp_path / "ok.py"
    script.write_text(_STUB_SLOW.replace("@SECS@", "0"), encoding="utf-8")
    msgs: list[str] = []
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    t0 = time.time()
    try:
        with pytest.raises(UnreapableChildError) as ei:
            run_iter_rollout(
                IterRunSpec(
                    job_dir=job_dir,
                    spec=_one_game_spec(tmp_path, script),
                    log=msgs.append,
                )
            )
        wall = time.time() - t0
    finally:
        stub.release.set()  # 放掉那条 daemon 线程（别让它占着线程到套件结束）
    # timing-ok: 上界兜底（超界只需有界，30s 只挡挂起：旧形态在这里永远不会返回）
    assert wall < 30.0, f"轮末扫盘不许把整轮按死：{wall:.1f}s"
    assert stub.blocked == 1 and stub.calls == 1, "替身必须真的卡过一次"
    # 超界必须点名**哪一步** + 上界值（现场唯一的读数）
    assert any("轮末扫盘超界" in m and "verify_shards" in m and "0.2s" in m for m in msgs), msgs
    # 处置：机器级停滞（不是「这一轮失败」）——消息里要说清交回 worker 重领重投
    assert "轮末 verify_shards 超界" in str(ei.value) and "重领重投" in str(ei.value), ei.value


def test_resolve_bun_missing_is_loud() -> None:
    with pytest.raises(ProtocolError) as e:
        iter_rollout.resolve_bun("definitely-not-a-real-binary-xyz")
    assert "找不到" in str(e.value)


# ------------------------------------------------------------------ 节点侧 TS 运行时缓存


def _ts_zip(files: dict[str, str]) -> bytes:
    import io
    import zipfile

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, content in files.items():
            zf.writestr(name, content)
    return buf.getvalue()


def test_ensure_ts_code_extracts_then_hits_cache(tmp_path: Path) -> None:
    """TS 运行时解包到内容寻址目录；第二次同 sha 直接命中（不再下载/解压）。

    这条缓存是本轮上云唯一「只付一次」的部分：命中失效 = 每轮多传一份 TS 树，
    而字节数又与 opt 同量级——且没有任何日志会显得不对劲。
    """
    from remote.worker import _ensure_ts_code

    raw = _ts_zip({"tools/sim/export-rl-rollout.ts": "// x", "src/a.ts": "// y"})
    sha = hashlib.sha256(raw).hexdigest()
    ts_root = tmp_path / "ts_code_cache"
    manifest = {"ts_code_sha256": sha}

    cache, n, hit = _ensure_ts_code(
        TsCodeAsk(
            base_url="http://unused",
            token="tok",
            jid="j1",
            manifest=manifest,
            ts_root=ts_root,
            preloaded={"ts_code_zip": raw},
        )
    )
    assert hit is False and n == len(raw)
    assert cache == ts_root / sha and (cache / "tools/sim/export-rl-rollout.ts").exists()

    # 第二轮：同 sha（不同 job）——不该再要字节，也不该再解一次
    cache2, n2, hit2 = _ensure_ts_code(
        TsCodeAsk(
            base_url="http://unused",
            token="tok",
            jid="j2",
            manifest=manifest,
            ts_root=ts_root,
            preloaded=None,
            log=lambda _m: None,
        )
    )
    assert hit2 is True and n2 == 0 and cache2 == cache
    assert not list(ts_root.glob("*.tmp"))  # 临时目录要么改名、要么清干净


def test_ensure_ts_code_sha_mismatch_is_retryable(tmp_path: Path) -> None:
    """sha 不符 = 传输损坏（瞬时）→ RetryableError（与 payload/code 同规）。"""
    from remote.worker import _ensure_ts_code

    manifest = {"ts_code_sha256": "0" * 64}
    with pytest.raises(RetryableError) as e:
        _ensure_ts_code(
            TsCodeAsk(
                base_url="http://unused",
                token="tok",
                jid="j1",
                manifest=manifest,
                ts_root=tmp_path / "ts_code_cache",
                preloaded={"ts_code_zip": b"not-the-right-bytes"},
                log=lambda _m: None,
            )
        )
    assert "ts_code_sha256 不匹配" in str(e.value)


def test_ensure_ts_code_requires_sha(tmp_path: Path) -> None:
    """manifest 缺 ts_code_sha256 → 响亮失败（不静默当成「没有 TS 运行时」）。"""
    from remote.worker import _ensure_ts_code

    with pytest.raises(ProtocolError) as e:
        _ensure_ts_code(
            TsCodeAsk(
                base_url="http://unused",
                token="tok",
                jid="j1",
                manifest={},
                ts_root=tmp_path / "ts_code_cache",
                preloaded=None,
                log=lambda _m: None,
            )
        )
    assert "ts_code_sha256" in str(e.value)


# ------------------------------------------------------------------ 上云轮失败语义


class _IterStub:
    """承载真实 `RemoteDrive` 的最小宿主（真远端要 hub/隧道/打包，这里只需失败分类）。"""

    def __init__(self, tmp_path: Path, exc: BaseException) -> None:
        w = tmp_path / "w.json"
        w.write_text("{}", encoding="utf-8")
        self.args = SimpleNamespace(
            target_transitions=0,
            out=str(w),
            remote_iter_workers=0,
            workers=1,
            remote_iter_game_timeout=0.0,
            course_path="",
            course="",
        )
        self.bun = "bun"
        from trainer.loop_remote_drive import RemoteDrive

        self._traj_root = tmp_path
        self.remote_drive = RemoteDrive(self)
        self._jsonl_path = tmp_path / "training_log.jsonl"
        self._jsonl_path.write_text("", encoding="utf-8")
        self._leg_abort = False
        self.remote_fail = RemoteFailPolicy(self)
        self._node_rollout = True
        self._report: dict = {}
        self._node_rollout_sec: float | None = None
        self.ledger_fields: dict[str, object] = {}
        self.calls = 0
        self.exc = exc

    @property
    def traj_root(self) -> Path:
        return Path(self._traj_root)

    @property
    def jsonl_path(self) -> Path:
        return Path(self._jsonl_path)

    @property
    def leg_abort(self) -> bool:
        return self._leg_abort

    def abort_leg(self) -> None:
        self._leg_abort = True

    def _remote_ppo_publish(self, *args: Any, **kwargs: Any) -> RemotePpoJob:
        raise AssertionError("整轮上云不走三相发布")

    def _remote_ppo_probe(self, sess: RemotePpoJob) -> dict | None:
        raise AssertionError("整轮上云不走相位探活")

    def _remote_ppo_fetch(self, sess: RemotePpoJob) -> dict:
        raise AssertionError("整轮上云不走相位取回")

    def _remote_ppo_land(self, sess: RemotePpoJob, result: dict) -> dict:
        raise AssertionError("整轮上云不走相位落位")

    def _handle_remote_failure(self, it: int, e: BaseException) -> bool:
        return self.remote_fail.handle_remote_failure(it, e)

    def _bump_remote_fail(self, it: int, what: str) -> bool:
        return self.remote_fail.bump_remote_fail(it, what)

    def _abort_node_failure(self, it: int, e: BaseException, *, where: str) -> None:
        self.remote_fail.abort_node_failure(it, e, where=where)

    @property
    def node_rollout_sec(self) -> float | None:
        return self._node_rollout_sec

    @property
    def report(self) -> dict:
        return self._report

    def land_remote_iter(self, report: dict, node_rollout_sec: float) -> None:
        self._report = report
        self._node_rollout_sec = node_rollout_sec
        self.land_iter_ledger({"_rollout_sec": node_rollout_sec})

    def land_iter_ledger(self, fields: dict[str, object]) -> None:
        self.ledger_fields.update(fields)

    def _remote_ppo(
        self,
        it: int,
        rollout_spec: dict | None = None,
        *,
        plan_bytes: bytes | None = None,
        wait_timeout_sec: float = 0.0,
        export_path: str | Path | None = None,
    ) -> dict:
        self.calls += 1
        raise self.exc

    def events(self) -> list[dict]:
        return [
            json.loads(ln)
            for ln in self._jsonl_path.read_text(encoding="utf-8").splitlines()
            if ln.strip()
        ]


def _stub_iter_spec(monkeypatch) -> None:
    """`build_iter_spec` 需要真课程对象——本用例只验失败分类，规格换桩。"""
    monkeypatch.setattr("worker.iter_job.build_iter_spec", lambda *a, **k: {"argv": [], "wver": "w"})


class _SuccessfulIterStub(_IterStub):
    def _remote_ppo(self, *args: Any, **kwargs: Any) -> dict:
        self.calls += 1
        return {
            "report": {
                "elapsedSec": 12.5,
                "games": 3,
                "totalSamples": 9,
                "perGameSecs": [1.0, 2.0, 3.0],
            }
        }


def test_composition_root_owns_remote_iter_shared_landing(monkeypatch) -> None:
    from trainer.loop_core import TrainingLoop

    loop = TrainingLoop.__new__(TrainingLoop)
    fields: dict[str, object] = {}
    monkeypatch.setattr(loop, "land_iter_ledger", fields.update)
    report = {"games": 3, "elapsedSec": 12.5}

    loop.land_remote_iter(report, 12.5)

    assert loop.report is report
    assert loop.node_rollout_sec == 12.5
    assert fields == {"_rollout_sec": 12.5}


def test_remote_iter_success_lands_node_clock_through_shared_entry(
    tmp_path: Path, monkeypatch
) -> None:
    _stub_iter_spec(monkeypatch)
    st = _SuccessfulIterStub(tmp_path, RuntimeError("unused"))
    rc = st.remote_drive.remote_iter(4, [(0, 0)])
    assert rc is None
    assert st.node_rollout_sec == 12.5
    assert st.ledger_fields == {"_rollout_sec": 12.5}
    assert st.report["games"] == 3
    assert set(st.report).isdisjoint({"perGameSecs"})


def test_remote_iter_fatal_http_aborts_without_retry(tmp_path: Path, monkeypatch) -> None:
    """401/403（鉴权/闭锁类）在**上云轮**也必须第一次就写 ABORT 停腿。

    上云轮不走 `_serial_ppo` 的远端三相（loop_core 在 `_node_rollout` 时跳过它，
    直接调 `_remote_ppo` 组合入口），所以那条路的「4xx 立即停腿」得在 `_remote_iter` 里补上——否则
    x3-step 事故的同一浪费会重演：5×30s 重发同一个 job 才死。
    """
    from remote.hub_client import HubClientError

    _stub_iter_spec(monkeypatch)
    st = _IterStub(tmp_path, HubClientError('wait_job: HTTP 403: {"error": "ip blocked"}'))
    with pytest.raises(HubClientError):
        st.remote_drive.remote_iter(4, [(0, 0)])
    ev = st.events()
    assert [e["event"] for e in ev] == ["gate_verdict"]
    assert ev[0]["verdict"] == "ABORT" and ev[0]["iter"] == 4
    assert "HTTP 403" in ev[0]["reason"] and "node" in ev[0]["reason"]
    assert st.remote_fail.state().leg_aborted is True
    assert st.calls == 1  # 一次就停，不重发


def test_remote_iter_transient_failure_stays_retryable(tmp_path: Path, monkeypatch) -> None:
    """网络抖动/超时：**不**写判决、不置停腿 —— 交给 loop 原地重试（既有语义）。"""
    from remote.hub_client import HubClientError

    _stub_iter_spec(monkeypatch)
    st = _IterStub(tmp_path, HubClientError("wait_job: HTTP 502: bad gateway"))
    with pytest.raises(HubClientError):
        st.remote_drive.remote_iter(4, [(0, 0)])
    assert st.events() == []
    assert st.remote_fail.state().leg_aborted is False
    assert st.calls == 1


def test_remote_iter_workers_zero_means_node_decides(tmp_path: Path, monkeypatch) -> None:
    """S2-3 钉子：发布侧不再把**训练机**的本机配额当成节点并发（§3-S2-3）。

    旧行为 `remote_iter_workers or args.workers` 会把课程/rl-config 的 8 发下去 ⇒ 96 核云机
    被钉死在 8（plan/course-workers-removal §0）。0 = 节点自定；正整数 = 操作员加压阀。
    """
    from remote.hub_client import HubClientError

    seen: dict = {}

    def _capture(_args, _pairs, **kw):
        seen.update(kw)
        return {"argv": [], "wver": "w"}

    monkeypatch.setattr("worker.iter_job.build_iter_spec", _capture)
    st = _IterStub(tmp_path, HubClientError("boom"))
    st.args.workers = 8  # 训练机配额（旧行为会把它发下去）
    with pytest.raises(HubClientError):
        st.remote_drive.remote_iter(4, [(0, 0)])
    assert seen["workers"] == 0, "0 = 节点自定；不得回退 args.workers"
    seen.clear()
    st.args.remote_iter_workers = 3
    with pytest.raises(HubClientError):
        st.remote_drive.remote_iter(4, [(0, 0)])
    assert seen["workers"] == 3, "正整数 = 操作员加压阀"


# ------------------------------------------------- 控制面迁移「最容易漏一半」的两处
#
# plan §5.4：上云轮的 shard 在节点上（跑完即毁），而本仓有两处会去数**本地** shard。
# 不排除就会拿「本地没有 shard」当成事故/空统计：前者每轮假告警（把真事故淹掉），
# 后者写一份 shards=0 的假精度统计。两处都已有显式跳过，这里锁住。


def test_iter_stats_and_quota_check_skip_on_node_rollout(
    tmp_path: Path, monkeypatch
) -> None:
    from trainer import loop_steps as ls
    from trainer.loop_steps import IterSupport

    msgs: list[str] = []
    monkeypatch.setattr(ls, "log", lambda m: msgs.append(m))
    support = IterSupport(cast(Any, SimpleNamespace(node_rollout_sec=12.5)))
    support.write_iter_stats(3)
    assert any("云节点" in m for m in msgs), msgs
    # 没写任何 jsonl（否则巡检页会出现一份 shards=0 的假统计）
    assert not (tmp_path / "metrics_stats.jsonl").exists()


def test_quota_incident_not_triggered_on_node_rollout(tmp_path: Path, monkeypatch) -> None:
    from trainer import loop_iter_dir as lid

    msgs: list[str] = []
    # `check_quota` 自 2026-11-28（P0-1）起住在协作对象 `IterWorkspace`——`log` 是**本模块**
    # 的全局，打 `trainer.loop_core.log` 会变成**静默空操作**（本仓撞过多次的同族陷阱）。
    monkeypatch.setattr(lid, "log", lambda m: msgs.append(m))
    # 被测对象只读宿主这几个声明面 ⇒ 用 SimpleNamespace 当宿主（不构造真 TrainingLoop 的 torch 栈）。

    def _host(node_rollout: bool) -> SimpleNamespace:
        return SimpleNamespace(
            traj_dir=tmp_path,
            node_rollout=node_rollout,
            extra_wver=None,
            course_fp=None,
            corpus_fp="",
            state_init=False,
            args=SimpleNamespace(course_name="c4"),
        )

    # 上云轮：本地零 shard 是**预期**（采集在节点），连续三轮也不该喊配额事故
    node = lid.IterWorkspace(_host(True))
    for it in (1, 2, 3):
        node.check_quota(it)
    assert msgs == [] and node.quota_state().zero_shard_streak == 0
    # 对照：本机轮行为逐字不变（连续 2 轮零 shard → 响亮告警）
    local = lid.IterWorkspace(_host(False))
    local.check_quota(1)
    assert msgs == []
    local.check_quota(2)
    assert any("连续 2 轮零 shard" in m for m in msgs), msgs


def test_rollout_reports_every_settled_game_to_the_progress_hook(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """★M3 / Q2：轮内打点的**事件源** = 每结算一局（HTTP / 节流 / 409 都在打点层）。

    为什么粒度必须这么细：hub 的 hold 活性只看 `last_progress_at`，而一轮 rollout 可能几十分钟
    —— 只在轮边界报就够不着 900s 的静默阈。同一条也钉住「薄上报口」：没有注册者时
    （本机训练）什么都不发生。
    """
    from types import ModuleType

    from common import progress_hook

    seen: list[tuple[str, dict]] = []

    def note_progress(kind: str = "", **kw: Any) -> bool:
        seen.append((kind, kw))
        return True

    mod = ModuleType(progress_hook.HOOK_NAME)
    mod.__dict__["note_progress"] = note_progress
    monkeypatch.setitem(sys.modules, progress_hook.HOOK_NAME, mod)
    stub_exec(monkeypatch, bun=sys.executable, ver="9.9.9-stub")
    spec = _stub_spec(tmp_path, [(3, 7), (4, 1), (5, 2)])
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    run_iter_rollout(IterRunSpec(job_dir=job_dir, spec=spec, log=lambda _m: None))
    assert [k for k, _kw in seen] == ["iter"] * 3
    assert [kw["done"] for _k, kw in seen] == [1, 2, 3]
    assert all(kw["total"] == 3 for _k, kw in seen)
    # 没有注册者 ⇒ 一次 dict 查找、零副作用（本机训练/老快照那条路）
    monkeypatch.delitem(sys.modules, progress_hook.HOOK_NAME)
    job_dir2 = tmp_path / "job2"
    job_dir2.mkdir()
    assert run_iter_rollout(
        IterRunSpec(
            job_dir=job_dir2,
            spec=spec,
            log=lambda _m: None,
        )
    )["report"]["games"] == 3


def test_volume_line_merges_into_the_rollout_line(tmp_path: Path, monkeypatch) -> None:
    """流式采集的收官读数并进**轮末那一行**（2026-10-29 日志瘦身）。

    现场：一轮里 `流式采集：动态加采 239 局｜逐关配额 …` 自己一行，而 `kind=iter rollout done`
    那行本来就带着 `进度=239/239 games settled` —— 同一件事说两遍。
    """
    stub_exec(monkeypatch, bun=sys.executable, ver="")
    msgs: list[str] = []
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    spec = _stub_spec(tmp_path, [(3, 7), (4, 1)])
    run_iter_rollout(
        IterRunSpec(
            job_dir=job_dir,
            spec=spec,
            log=msgs.append,
            volume_line=lambda: "流式采集：动态加采 2 局｜过采 0",
        )
    )
    done = [m for m in msgs if "kind=iter rollout done in" in m]
    assert len(done) == 1, msgs
    assert "流式采集：动态加采 2 局｜过采 0" in done[0], done[0]
    assert not any(m.startswith("流式采集：") for m in msgs), "不许再单起一行"

    # 读数拼接自己坏了 ⇒ 只记一行 WARN，轮末那行照打（观测腿不许把一轮弄挂）
    msgs2: list[str] = []
    job_dir2 = tmp_path / "job2"
    job_dir2.mkdir()

    def boom() -> str:
        raise RuntimeError("分关账读坏了")

    run_iter_rollout(
        IterRunSpec(
            job_dir=job_dir2,
            spec=_stub_spec(tmp_path, [(3, 7)]),
            log=msgs2.append,
            volume_line=boom,
        )
    )
    assert any("读数拼接失败" in m for m in msgs2), msgs2
    assert any("kind=iter rollout done in" in m for m in msgs2), msgs2
