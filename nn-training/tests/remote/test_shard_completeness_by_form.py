"""发布端 shard 完整性判据必须按 manifest 自称的形态认清单（2026-11-30 事故回归）。

现场：`hier-option-5.it209` 的 140 个 intent+replay shard 都在盘上，
`worker.resume.scan_traj_shards` 报 140/140 齐，发布端 `iter_shard_dirs` 报 **0** ⇒
`_gate_round_shards` 抛「无完整 shard」⇒ 课程一步级 SystemExit、PPO 永远拿不到语料。

根因是老判据硬编码 `obs.npy or metrics.npy`：intent 线本就不产 `metrics.npy`，
replay 形态又去掉 `obs/scalars/extra` ⇒ 一个 intent+replay shard 两张都没有。
修法是让「完整」= manifest 形态对应的清单全在（唯一出处 `common.shard._shard_files_for`），
顺便把「只看一眼标签就放行」的半写 shard 挡回去。
"""

from __future__ import annotations

import json
from pathlib import Path

from common.shard import BC_COLLECTOR, SHARD_FILES, intent_replay_shard_files
from remote import hub_client

WVER = "w" * 12


def _mk_shard(
    root: Path,
    name: str,
    *,
    stage: int,
    seed: int,
    manifest: dict,
    files: tuple[str, ...],
) -> Path:
    d = root / name
    d.mkdir(parents=True)
    (d / "manifest.json").write_text(
        json.dumps({"stage": stage, "seed": seed, "wver": WVER, **manifest}), encoding="utf-8"
    )
    for f in files:
        (d / f).write_bytes(b"\x00")
    return d


def _scan(traj: Path, *, metrics_version: int | None = None) -> list[str]:
    got = hub_client.iter_shard_dirs(
        hub_client.ShardScanSpec(
            traj_dir=traj,
            it=1,
            metrics_version=metrics_version,
            mem={},
        )
    )
    return sorted(p.name for p in got)


def test_intent_replay_shard_is_publishable(tmp_path: Path) -> None:
    """intent + replay：没有 obs.npy / metrics.npy，但清单齐 ⇒ 必须被收。"""
    traj = tmp_path / "traj"
    _mk_shard(
        traj / "it1",
        "rl_s2000_seed11",
        stage=2000,
        seed=11,
        manifest={"collector": "INTENT-RL", "corpus_fmt": "replay"},
        files=intent_replay_shard_files(),
    )
    assert _scan(traj) == ["rl_s2000_seed11"]


def test_intent_replay_entity_shard_is_publishable(tmp_path: Path) -> None:
    """entity 线（`entityTokens > 0`）追加 entities/entity_mask，清单同样要齐。"""
    traj = tmp_path / "traj"
    _mk_shard(
        traj / "it1",
        "rl_s2026_seed62470846",
        stage=2026,
        seed=62470846,
        manifest={"collector": "INTENT-RL", "corpus_fmt": "replay", "entityTokens": 3},
        files=intent_replay_shard_files(entity=True),
    )
    assert _scan(traj) == ["rl_s2026_seed62470846"]


def test_per_tick_full_shard_still_publishable(tmp_path: Path) -> None:
    """老形态零回归：per-tick full 的清单第一项就是 obs.npy。"""
    traj = tmp_path / "traj"
    _mk_shard(
        traj / "it1",
        "rl_s2000_seed1",
        stage=2000,
        seed=1,
        manifest={},
        files=SHARD_FILES,
    )
    assert _scan(traj) == ["rl_s2000_seed1"]


def test_half_written_intent_replay_shard_is_skipped(tmp_path: Path) -> None:
    """缺 `replay.json` 的半写 shard 不能被「有 inject.npy 就算齐」放过。"""
    traj = tmp_path / "traj"
    files = tuple(f for f in intent_replay_shard_files() if f != "replay.json")
    _mk_shard(
        traj / "it1",
        "rl_s2000_seed11",
        stage=2000,
        seed=11,
        manifest={"collector": "INTENT-RL", "corpus_fmt": "replay"},
        files=files,
    )
    assert _scan(traj) == []


def test_bc_loss_skip_container_is_not_published(tmp_path: Path) -> None:
    """BC 败局（`kept:false` 空容器）不是可训 shard —— 一条文件都没有，不该被收。"""
    traj = tmp_path / "traj"
    _mk_shard(
        traj / "it1",
        "rl_s2000_seed7",
        stage=2000,
        seed=7,
        manifest={"collector": BC_COLLECTOR, "kept": False},
        files=(),
    )
    assert _scan(traj) == []
