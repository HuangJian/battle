"""`Dispatcher.eval_on_round` 在 intent/goal 下也认 `eval_every`（plan/eval-at-intent-course）。

## 事故形状（2026-11-29，已确认）

`hier-option-3` 跑到 it391：`run_start.args.eval_at == ""`、`eval_every == 10`、
`training_log.jsonl` 里 `event=eval_summary` **0 条**、每轮 `eval_join_sec = 0.0`。根因链：

1. `--eval-at` 的默认值是**启动时按 argv 的 mode 烤死**的（`worker/cli.py`：intent/goal ⇒
   `'5,10,15'`，否则 `""`）；
2. 课程驱动时 argv 里**没有** `--mode`（mode 由 `apply_course` 后置成 intent），于是默认值
   `""` 被烤进 args；`apply_mode_flags` 只重算 rollout flag，不重算 eval_at；
3. 旧 `eval_on_round` 对 intent/goal 只认 `it in eval_at_set` ⇒ 空集 ⇒ 永不派发干净评估，
   `eval_every` 被完全忽略。

结果：391 轮全部靠 35 局训练 rollout 的 ±7pp 噪声读数判断，直到人工补跑 m1-eval 才看到
it391 在 70 局固定面板上 25/70。

## 本文件钉住什么（只测行为，不读源码文本）

1. `eval_every > 1` + `eval_at` 空 ⇒ 按 `it % N == 0` 触发（intent 与 goal 都要）；
2. legacy（`eval_every == 1`）绝对点语义不变；空集回落到 `5,10,15`（不再静默关闭）；
3. `eval_every == 0` = **显式关闭**（唯一写法）；
4. per-tick 分支零行为变化（三条件照旧）；
5. `eval_at` 与 `eval_every > 1` 叠加 = 取交集；
6. **控制台入口**（`worker.course_args.course_args`，argv 不含 `--mode`）构造出的 args
   也走对 —— 这是本 bug 的真正现场，只测 `--mode intent` 会漏掉它。
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import cast

import pytest

from trainer.loop_dispatch import Dispatcher, DispatchHost
from worker.modes import DEFAULT_EVAL_AT_INTENT_SET


def _dispatcher(
    *,
    mode: str,
    eval_every: int,
    eval_at_set: set[int] | None = None,
    eval_games_per_stage: int = 0,
) -> Dispatcher:
    """最小宿主（`Dispatcher` 只读这三个属性；其余成员与评估判据无关）。"""
    host = SimpleNamespace(
        args=SimpleNamespace(
            mode=mode,
            eval_games_per_stage=eval_games_per_stage,
        ),
        eval_every=eval_every,
        eval_at_set=set(eval_at_set or ()),
    )
    return Dispatcher(cast(DispatchHost, host))


@pytest.mark.parametrize("mode", ["intent", "goal"])
def test_periodic_eval_every_when_no_absolute_points(mode: str) -> None:
    """`eval_every=10` + 空 eval_at ⇒ 10/20/30 派发，9/11 不派发（两种模式都要修）。"""
    d = _dispatcher(mode=mode, eval_every=10)
    assert [it for it in (9, 10, 11, 20, 30) if d.eval_on_round(it)] == [10, 20, 30]


def test_legacy_absolute_points_unchanged() -> None:
    """legacy：`eval_every=1` + 显式 5,10,15 ⇒ 只在那些点派发（逐字节不变）。"""
    d = _dispatcher(mode="intent", eval_every=1, eval_at_set={5, 10, 15})
    assert [it for it in (5, 6, 10, 15, 16) if d.eval_on_round(it)] == [5, 10, 15]


def test_empty_absolute_points_fall_back_to_legacy_default() -> None:
    """`eval_every=1` + 空 eval_at ⇒ 回落到 5/10/15（「空字符串 = 关闭」不再是隐式语义）。"""
    d = _dispatcher(mode="intent", eval_every=1)
    assert [it for it in (5, 6, 10, 15, 16) if d.eval_on_round(it)] == [5, 10, 15]
    assert {5, 10, 15} == DEFAULT_EVAL_AT_INTENT_SET


def test_eval_every_zero_disables_eval_explicitly() -> None:
    """`eval_every=0` = 显式关闭：任何迭代点都不派发（包括 legacy 默认点）。"""
    d = _dispatcher(mode="intent", eval_every=0, eval_at_set={5, 10, 15})
    assert not any(d.eval_on_round(it) for it in (0, 5, 10, 20))


def test_per_tick_branch_is_unchanged() -> None:
    """per-tick 三条件照旧：eval-games > 0 ∧ eval-every > 0 ∧ 周期 ∧ eval-at 过滤。"""
    d = _dispatcher(mode="per-tick", eval_every=10, eval_games_per_stage=2)
    assert d.eval_on_round(10) is True
    assert d.eval_on_round(11) is False
    # 显式绝对点 ⇒ 周期命中也要被过滤掉
    d_at = _dispatcher(mode="per-tick", eval_every=10, eval_at_set={10}, eval_games_per_stage=2)
    assert d_at.eval_on_round(10) is True
    assert d_at.eval_on_round(20) is False
    # eval-games = 0 ⇒ 永不派发（与是否命中周期无关）
    d_none = _dispatcher(mode="per-tick", eval_every=10, eval_games_per_stage=0)
    assert d_none.eval_on_round(10) is False


def test_eval_at_filters_periodic_points() -> None:
    """`eval_every>1` + 显式 eval_at ⇒ 取交集（10 不在集合里就不派发）。"""
    d = _dispatcher(mode="intent", eval_every=10, eval_at_set={20, 30})
    assert [it for it in (10, 20, 30, 40) if d.eval_on_round(it)] == [20, 30]


def test_course_driven_args_evaluate_periodically() -> None:
    """现场入口：`worker.course_args.course_args('hier-option-3')`（argv 无 `--mode`，mode 由课程后置）。

    这条是本 bug 的真正现场 —— 只测 `--mode intent` 的 argv 走不到「默认 eval_at 被烤成空串」
    那一支。断言的是 args 的三个事实 + 调度器在 it10/it20 上的行为。
    """
    from worker.course_args import course_args

    args = course_args("hier-option-3")
    assert args.mode == "intent"
    assert int(args.eval_every) == 10
    assert str(args.eval_at) == ""

    host = SimpleNamespace(
        args=args,
        eval_every=int(args.eval_every),
        eval_at_set={
            int(x) for x in str(args.eval_at or "").split(",") if x.strip()
        },
    )
    d = Dispatcher(cast(DispatchHost, host))
    assert d.eval_on_round(10) is True
    assert d.eval_on_round(20) is True
    assert d.eval_on_round(9) is False
