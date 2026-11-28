"""intent 课程的本地 iter 上下文：不为无 reward 块的课程编译 reward_fn。

远端核（`remote/train_common.course_prep`）已在 intent 下跳过；本地
`RoundSteps._course_iter` 也必须同源，否则开课时 `it1` 直接
`FormulaError: reward 既无 formula 也无 builtin`（2026-11-28 hier-option-3 现场）。
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import cast

from biz import reward_context
from trainer.loop_steps import TrainingSteps
from worker.config import load_course


def _course(tmp_path: Path):
    path = tmp_path / "course.jsonc"
    path.write_text(
        '{"version": 5, "name": "no-reward", "mode": "intent", "level": "classic35"}',
        encoding="utf-8",
    )
    return load_course(str(path))


def test_intent_course_iter_skips_reward_compile(tmp_path: Path) -> None:
    course = _course(tmp_path)
    args = SimpleNamespace(mode="intent", gamma=0.995, lam=0.95, course_obj=course)
    self = SimpleNamespace(args=args, _rotate_seed=7, _course_reward_fn="stale")

    reward_context.update(reward_fn=lambda *_a: 0.0, it=2)
    TrainingSteps._course_iter(cast("TrainingSteps", self), 3)

    # 可观察行为：intent 课程不编译 reward_fn，且上一门课的 per-tick 上下文被清掉。
    ctx = reward_context.current()
    assert ctx.reward_fn is None and not ctx.enabled
