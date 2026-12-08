"""发布前闸：产物不能是裸文件名（2026-12-08 产物空手事故的客户端侧）。

事故：清单 `report.json` 相对 run_root 只匹配顶层，而脚本把文件写进 `--out` 子目录
⇒ 收集空手、job 仍以 exit=0 结算。服务端已改成响亮失败；这里钉住客户端**发布前**就拒绝，
免得白烧一次 GPU。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from remote import temp_submit


def _base_args(tmp_path: Path) -> list[str]:
    script = tmp_path / "probes" / "demo.py"
    script.parent.mkdir(parents=True)
    script.write_text("print('hi')\n", encoding="utf-8")
    inp = tmp_path / "tmp" / "corpus"
    inp.mkdir(parents=True)
    (inp / "manifest.json").write_text("{}", encoding="utf-8")
    return [
        "--script",
        "probes/demo.py",
        "--script-paddle",
        "probes/demo.py",
        "--input",
        "tmp/corpus",
    ]


def test_bare_artifact_is_rejected_before_publish(tmp_path: Path) -> None:
    args = [*_base_args(tmp_path), "--artifact", "report.json", "--argv", "--out", "tmp/p3-low-x"]
    with pytest.raises(SystemExit) as ei:
        temp_submit.main(args, temp_root=tmp_path)
    msg = str(ei.value)
    assert "裸文件名" in msg
    # 提示里要带「该写成什么」
    assert "tmp/p3-low-x" in msg


def test_nested_artifact_passes_preflight(tmp_path: Path) -> None:
    """带目录的产物必须过闸（真正发布失败没关系：这里只验证不因产物被拒）。"""
    args = [
        *_base_args(tmp_path),
        "--artifact",
        "tmp/p3-low-x/report.json",
        "--argv",
        "--out",
        "tmp/p3-low-x",
    ]
    with pytest.raises((SystemExit, Exception)) as ei:
        temp_submit.main(args, temp_root=tmp_path)
    assert "裸文件名" not in str(ei.value)
