"""类型检查配置的漂移护栏（§2026-11-14-warn-unused-ignores-and-pinned-platform）。

原决定的一对值：mypy `warn_unused_ignores = true` + `platform = "linux"`。
2026-12-02 ty 1.0 取代 mypy（§2026-12-02-ty-replaces-mypy）之后：

* **平台钉**活在 `[tool.ty.environment].python-platform`（同一口径：门禁跑 Linux，
  钉住后 Windows 开发机拿到同一份 typeshed 判定）；
* **`warn_unused_ignores` 无对应键**——ty 用 `[tool.ty].baseline`
  （`tests/golden/ty_baseline.json`）冻结存量诊断，「无用 ignore」不再由开关表达。

所以这里钉的是**现存**的两条：平台仍是 linux；旧的 `[tool.mypy]` 段不得悄悄长回来
（长回来 = 类型检查链分裂回两套，正是当年成对钉平台要避免的事）。
"""

from __future__ import annotations

from pathlib import Path

import tomllib

ROOT = Path(__file__).resolve().parents[1]


def _pyproject() -> dict:
    with open(ROOT / "pyproject.toml", "rb") as f:
        return tomllib.load(f)


def test_typechecker_platform_stays_linux() -> None:
    env = _pyproject()["tool"]["ty"]["environment"]
    assert env["python-platform"] == "linux"


def test_mypy_section_has_not_returned() -> None:
    tool = _pyproject().get("tool", {})
    assert tool.get("mypy") is None
    # warn_unused_ignores 的继任落点：存量抑制仍在基线里冻结。
    assert _pyproject()["tool"]["ty"]["baseline"].endswith("tests/golden/ty_baseline.json")
