"""Shared stage-rotation plan fixtures.

多轮计划用例（`tests/worker/test_plan_rotation_multiround.py`）与云机轮用例
（`tests/remote/test_plan_rotation_cloud.py`）必须建立在**同一组输入**上：窗口、分关账与
三态开关的判据一旦各用各的 args / est 表，两边就会各自漂移而互不报警。公开定义住这里，
测试模块只消费，不再跨测试 import 私有名。
"""

from __future__ import annotations

from types import SimpleNamespace

STAGES_TEXT = "2000-2003"
ALL_STAGES = [2000, 2001, 2002, 2003]
TARGET = 48000
EST = 147
# 全关 est 表：故意让各关不同（同源用例才有区分度）+ 一关 0（无估计 ⇒ 回退全局 est）。
ESTS_ALL = {2000: 100, 2001: 150, 2002: 80, 2003: 0}


def make_args(**over: object) -> SimpleNamespace:
    """最小 args（与 `tests/worker/test_volume_plan_block.py::_args` 同形）。"""
    base: dict = {
        "curriculum_stages": "",
        "curriculum_start": 4,
        "curriculum_every": 8,
        "curriculum_grow": 4,
        "seeds_per_stage": 2,
        "rotate_stages": 2,
        "stages": STAGES_TEXT,
        "seed_rotate": 150,
        "seeds": "1-2",
        "total_stages": 4,
        "max_ticks": 700,
        "difficulty": "hard",
        "goal_rollout": False,
        "intent_rollout": False,
        "dodge": "",
        "course_obj": None,
        "course_frozen_bytes": None,
        "mode": "per-tick",
        "target_transitions": TARGET,
        "est_samples_per_game": 0,
    }
    base.update(over)
    return SimpleNamespace(**base)


def make_recipe(mode: str = "even", per_it: int = 2, pinned: list[int] | None = None) -> dict:
    return {"mode": mode, "per_it": per_it, "pinned": list(pinned or [])}


def window_ests(window: list[int]) -> dict[int, int]:
    """导出那一轮窗口的 est（与 `loop_export` 同规：从全关表里切）。"""
    return {s: ESTS_ALL[s] for s in window}
