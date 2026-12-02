"""ty 迁移基线：`tests/golden/ty_baseline.json` 只许缩小（2026-12-02）。

mypy 换成 ty 1.0 时，ty 的第一遍比旧门禁严格得多：无注解函数体、`**dict` 展开、
多继承覆写、只认 `ty:` 前缀的 `type: ignore` 规则码……一次性全修不现实，因此把
**迁移时已存在**的诊断冻结成 ty 官方 baseline，新代码由 `ty check` 自己拦（基线里
没有的违规 = 红）。本文件只做两件事：

1. 基线本身可读、路径真实、条目无重复（坏基线不能静默变成「什么都放行」）；
2. 基线只减不增——用 `--update-baseline` 重算一份临时基线，条目数必须 ≤ 已提交值。
   减少后不更新基线同样红：额度会回流，和 `whitebox_mutation_baseline` 同一纪律。
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASELINE = ROOT / "tests" / "golden" / "ty_baseline.json"


def _entries(data: dict) -> list[tuple[str, str, int, int, int]]:
    out: list[tuple[str, str, int, int, int]] = []
    for rel, rows in data["files"].items():
        for row in rows:
            out.append(
                (rel, row["rule"], row["startColumn"], row["endColumn"], row["lineCount"])
            )
    return out


def _count(data: dict) -> int:
    return sum(len(rows) for rows in data["files"].values())


def test_baseline_is_structurally_sound() -> None:
    data = json.loads(BASELINE.read_text(encoding="utf-8"))
    assert data["version"] == 0
    entries = _entries(data)
    assert entries, "迁移基线不应为空——生成后忘了保存？"
    # 同一 span 上可以有多条诊断（ty 的 baseline 不含 message，只记规则+位置），
    # 所以这里不去重，只验证路径仍然真实。
    missing = sorted({rel for rel, *_ in entries if not (ROOT / rel).is_file()})
    assert not missing, f"基线指向已不存在的文件（改名/删除后没重算基线）：{missing}"


def test_ty_check_is_green_with_the_baseline() -> None:
    proc = subprocess.run(
        [sys.executable, "-m", "ty", "check", ".", "--output-format", "concise"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=180,
    )
    assert proc.returncode == 0, f"ty 在基线下仍红：\n{proc.stdout}\n{proc.stderr}"


def test_baseline_only_shrinks(tmp_path: Path) -> None:
    """修掉存量后必须同步调小基线，否则旧额度会一直被放行。"""
    committed = json.loads(BASELINE.read_text(encoding="utf-8"))
    trial = tmp_path / "ty_baseline.json"
    trial.write_text(json.dumps(committed), encoding="utf-8")
    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "ty",
            "check",
            ".",
            "--baseline",
            str(trial),
            "--update-baseline",
            "--output-format",
            "concise",
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=180,
    )
    assert proc.returncode == 0, f"重算基线失败：\n{proc.stdout}\n{proc.stderr}"
    updated = json.loads(trial.read_text(encoding="utf-8"))
    before, after = _count(committed), _count(updated)
    assert after <= before, (
        f"ty 新增了 {after - before} 条诊断（基线 {before} → {after}）——"
        "新代码必须零新增：修掉它，确属第三方边界才显式讨论是否抬预算"
    )
    assert after == before, (
        f"ty 诊断已减少 {before - after} 条（{before} → {after}），"
        "请把 `tests/golden/ty_baseline.json` 调小到实际值"
    )
