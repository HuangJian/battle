"""课程契约回归：`c4-dodge` 的单变量与 bc 指向（§2026-09-11-c4dodge-course）。

用户拍板：由 `c4-margin` 派生，**单变量** = `reward.params.wChip` 0.005→0.02；
其余学习侧全锁；`bc` 指向 c4-margin 的 it140 权重。本文件只读课程文件本身
（不硬编码整份 JSON），钉住这两点——防止后来者「顺手再改一处」把单变量腿
变成双变量腿，或把 bc 挪到别的检查点。
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from common.jsonc import load

COURSE = ROOT / "curricula" / "c4-dodge.jsonc"


def _course() -> dict:
    assert COURSE.exists(), f"课程文件不在：{COURSE}"
    return load(str(COURSE))


def test_wchip_is_the_pinned_single_variable() -> None:
    """主变量 = 闪避价格 0.02；同批「全锁」的最小对账（wTick/wDmg 不得漂）。"""
    params = _course()["reward"]["params"]
    assert params["wChip"] == 0.02
    assert params["wTick"] == 0.01
    assert params["wDmg"] == 1.0


def test_bc_points_at_c4_margin_it140() -> None:
    """bc 必须落在 `nn-training/weights/c4-margin/` 且文件名以 `c4-margin.it140` 起。"""
    bc = str(_course()["bc"])
    parts = [p for p in bc.replace("\\", "/").split("/") if p]
    assert parts[-3:-1] == ["weights", "c4-margin"], bc
    assert parts[-1].startswith("c4-margin.it140"), bc
