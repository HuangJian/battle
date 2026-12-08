"""产物闸 + 持久盘备份（2026-12-08 事故的回归）。

事故：清单写裸文件名 `report.json`，脚本写到 `tmp/<run>/report.json` ⇒ glob 空手，
job 却以 exit=0 结算，产物只剩日志尾巴（6 个 P3 job 全中）。这里钉死三件事：
1) 全空 ⇒ ProtocolError（响亮失败）；
2) 部分缺 ⇒ 只记警告，不致命；
3) 有可用持久盘（BATTLE_BACKUP_DIR）⇒ 复制一份井备份清单，且失败不阻断结算。
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from common.protocol import ProtocolError
from remote.script_job import (
    ScriptJobSpec,
    backup_artifacts,
    collect_artifacts,
    require_artifacts,
)


def _spec(tmp_path: Path) -> ScriptJobSpec:
    job_dir = tmp_path / "work" / "jid1"
    job_dir.mkdir(parents=True)
    return ScriptJobSpec(jid="jid1", manifest={"artifacts": []}, job_dir=job_dir)


def _make(run_root: Path, rel: str, body: str = "{}") -> Path:
    p = run_root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(body, encoding="utf-8")
    return p


def test_bare_filename_does_not_match_nested_output(tmp_path: Path) -> None:
    """裸 `report.json` 命中不了 `tmp/<run>/report.json` —— 事故的根因。"""
    run_root = tmp_path / "jid1"
    _make(run_root, "tmp/p3-low-x/report.json")
    arts, missing = collect_artifacts(run_root, ["report.json"], _spec(tmp_path))
    assert arts == []
    assert missing == ["report.json"]


def test_nested_pattern_matches(tmp_path: Path) -> None:
    run_root = tmp_path / "jid1"
    _make(run_root, "tmp/p3-low-x/report.json")
    _make(run_root, "tmp/p3-low-x/weights.json", '{"w":1}')
    arts, missing = collect_artifacts(run_root, ["tmp/p3-low-x/*.json"], _spec(tmp_path))
    assert missing == []
    assert [a[0] for a in arts] == ["tmp/p3-low-x/report.json", "tmp/p3-low-x/weights.json"]


def test_all_missing_raises_protocol_error(tmp_path: Path) -> None:
    run_root = tmp_path / "jid1"
    run_root.mkdir()
    with pytest.raises(ProtocolError) as ei:
        require_artifacts(
            "jid1",
            ["report.json"],
            [],
            run_root,
            {"argv": ["--out", "tmp/p3-low-x"]},
        )
    msg = str(ei.value)
    assert "一个都没命中" in msg
    # 报错要带「你其实该写成什么」
    assert "tmp/p3-low-x" in msg


def test_partial_missing_is_not_fatal(tmp_path: Path) -> None:
    run_root = tmp_path / "jid1"
    _make(run_root, "tmp/a/report.json")
    arts, missing = collect_artifacts(run_root, ["tmp/a/report.json", "tmp/a/missing.md"], _spec(tmp_path))
    assert len(arts) == 1
    assert missing == ["tmp/a/missing.md"]
    # 有命中 ⇒ 不抛
    require_artifacts("jid1", ["tmp/a/report.json"], arts, run_root, {})


def test_backup_copies_to_persistent_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    run_root = tmp_path / "jid1"
    _make(run_root, "tmp/a/report.json", '{"ok":true}')
    backup_root = tmp_path / "drive"
    backup_root.mkdir()
    monkeypatch.setenv("BATTLE_BACKUP_DIR", str(backup_root))
    spec = _spec(tmp_path)
    arts, _ = collect_artifacts(run_root, ["tmp/a/report.json"], spec)

    dest = backup_artifacts(run_root, arts, "jid1", spec)

    assert dest, "有可用持久盘时必须返回落点"
    copied = Path(dest) / "tmp/a/report.json"
    assert copied.read_text(encoding="utf-8") == '{"ok":true}'
    meta = json.loads((Path(dest) / "backup.json").read_text(encoding="utf-8"))
    assert meta["job_id"] == "jid1"
    assert meta["files"][0]["path"] == "tmp/a/report.json"


def test_backup_skips_when_root_is_same_disk(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """兜底根落在工作目录同一棵树下（= 假备份）⇒ 不复制、返回空串。"""
    run_root = tmp_path / "jid1"
    _make(run_root, "tmp/a/report.json")
    monkeypatch.delenv("BATTLE_BACKUP_DIR", raising=False)
    spec = _spec(tmp_path)  # work_dir = tmp_path/work，兜底根 <work>/backup 在它下面
    arts, _ = collect_artifacts(run_root, ["tmp/a/report.json"], spec)

    assert backup_artifacts(run_root, arts, "jid1", spec) == ""
