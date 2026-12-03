"""mode 专属缺省（`MODE_DEFAULTS`）与 eval 计数名的统一（plan/course-config-unification §3.5/§3.6）。

守两件事，都是「跑起来了但不是那个实验」的入口：

1. **intent 缺省不落 per-tick 口径**：课程没写 `lr` / `normalize_ret` 时，`apply_course`
   必须补 intent 的 1e-4 / 1（否则静默拿 3e-4 与 normalize_ret=0）；课程写了就以课程为准；
   per-tick 的缺省表是空的 ⇒ 存量 364 门课 args 一个数都不变。
2. **eval 计数只有一个名字**：`--eval-seeds` 与 `--eval-games-per-stage` 都是
   `args.eval_games_per_stage`（与课程字段同名），不再有第二份 `args.eval_seeds`。
"""

from __future__ import annotations

from argparse import Namespace
from typing import Any

from biz.course_modes import MODE_DEFAULTS, applied_defaults
from biz.course_spec import CourseConfig


def _args(**kw: Any) -> Namespace:
    """`apply_course` 需要的最小 args（mode 是课程之外唯一的输入）。"""
    base: dict[str, Any] = {
        "mode": "intent",
        "lr": 3e-4,
        "normalize_ret": 0,
        "eval_games_per_stage": 2,
        "kickstart_ref": False,
        "workers": 8,
    }
    base.update(kw)
    return Namespace(**base)


# ---------------------------------------------------------------- 缺省表本身


def test_per_tick_has_no_mode_defaults() -> None:
    """per-tick 与全局 CLI 缺省同口径 ⇒ 空表（否则会盖掉 rl-config 的显式值）。"""
    assert MODE_DEFAULTS["per-tick"] == {}
    assert applied_defaults("per-tick", frozenset()) == {}


def test_intent_defaults_are_lr_normalize_ret_and_eval_games() -> None:
    assert applied_defaults("intent", frozenset()) == {
        "lr": 1e-4,
        "normalize_ret": 1,
        "eval_games_per_stage": 10,
    }


def test_goal_defaults_include_eval_games() -> None:
    """goal 与 intent 同口径（350 局/点）；per-tick 不补（保持空表）。"""
    assert applied_defaults("goal", frozenset()) == {"eval_games_per_stage": 10}


def test_explicit_course_keys_win_over_mode_defaults() -> None:
    got = applied_defaults("intent", frozenset({"lr"}))
    assert got == {"normalize_ret": 1, "eval_games_per_stage": 10}


def test_unknown_mode_has_no_defaults() -> None:
    """未知 mode 的拒课由 `capability_errors` 管，这里只保证不炸、不猜。"""
    assert applied_defaults("world-model", frozenset()) == {}


# ---------------------------------------------------------------- 接线（apply_course）


def test_apply_course_fills_intent_defaults_when_course_is_silent() -> None:
    from worker.config import apply_course

    args = _args(mode="intent")
    apply_course(args, CourseConfig(mode="intent", seed_rotate=1))
    assert args.lr == 1e-4
    assert args.normalize_ret == 1
    # P-A.3：课程没写局数时按 intent 补 10（350 局/点），不再落到 per-tick 的 2。
    assert args.eval_games_per_stage == 10


def test_apply_course_keeps_explicit_zero_eval_games() -> None:
    """显式写 0 = 合法关闭（缺省补丁不得覆盖）。"""
    from worker.config import apply_course

    args = _args(mode="intent")
    apply_course(args, CourseConfig(mode="intent", seed_rotate=1, eval_games_per_stage=0))
    assert args.eval_games_per_stage == 0


def test_apply_course_keeps_course_values() -> None:
    from worker.config import apply_course

    args = _args(mode="intent")
    apply_course(args, CourseConfig(mode="intent", seed_rotate=1, lr=2e-4))
    assert args.lr == 2e-4
    assert args.normalize_ret == 1  # 没写的那一项仍按 intent 缺省补


def test_apply_course_does_not_touch_per_tick_args() -> None:
    from worker.config import apply_course

    args = _args(mode="per-tick")
    apply_course(args, CourseConfig(mode="per-tick", seed_rotate=1))
    assert args.lr == 3e-4 and args.normalize_ret == 0
    assert args.eval_games_per_stage == 2


# ---------------------------------------------------------------- eval 计数名


def _parse(argv: list[str], mode: str = "intent") -> dict[str, Any]:
    from worker.cli import build_argparser

    return vars(build_argparser(mode, {}).parse_args(argv))


def test_eval_flag_alias_lands_in_one_dest() -> None:
    assert _parse(["--eval-seeds", "7"])["eval_games_per_stage"] == 7
    assert _parse(["--eval-games-per-stage", "7"])["eval_games_per_stage"] == 7


def test_eval_default_is_mode_scoped() -> None:
    """合并名字不能合并缺省：per-tick 从来是 2（A 池），intent 是 10（m1 整批）。"""
    assert _parse([], "per-tick")["eval_games_per_stage"] == 2
    assert _parse([], "intent")["eval_games_per_stage"] == 10


def test_eval_flag_default_and_rl_config_alias() -> None:
    assert _parse([])["eval_games_per_stage"] == 10
    # rl-config 旧键仍被认（新名优先）
    from worker.cli import build_argparser

    old = vars(build_argparser("intent", {"eval_seeds": 4}).parse_args([]))
    new = vars(build_argparser("intent", {"eval_games_per_stage": 5}).parse_args([]))
    assert old["eval_games_per_stage"] == 4
    assert new["eval_games_per_stage"] == 5


def test_no_second_eval_namespace_key() -> None:
    """统一个名字的意义就在这里：不再有 `args.eval_seeds` 让读方猜。"""
    assert set(_parse([])).isdisjoint({"eval_seeds"})
