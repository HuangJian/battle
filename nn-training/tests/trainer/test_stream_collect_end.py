"""stream 的采集收官回调（`on_collect_end`）。

背景：旧 `step_rollout` 用 `with eval_gate().rollout(...)` 包住整个
`rollout_phase`，而 stream 的 `run_rollout_stream` 把采集 + PPO + 尾部 drain
放在同一个调用里 ⇒ eval 闸在 PPO 期间仍然冻着，采集结束后也不解冻。

修法：stream 在 collector 线程真正退出后、尾部 drain 之前调 `on_collect_end`
一次；`step_rollout` 把它接到 `end_rollout`。本用例钉住两件事：

1. 回调**晚于** collector 退出（不能在采集还在跑时就解冻）；
2. 回调恰好触发一次（尾部 drain 不得重复触发）。
"""

from __future__ import annotations

import threading
import types

import common.distribution
import trainer.loop_round_steps as rsteps
import trainer.stream as stream
import worker.cmd as worker_cmd
from common.contracts import EpisodeLike
from trainer.loop_round_steps import RoundSteps
from worker.loop_round import COLLECT_LOCAL, RoundContext


# P0-8 第一百四十六刀：全文件唯一一处 `monkeypatch.setattr`。目标都是公开注入点
# （stream 两动词、`common.distribution.weights_fingerprint`、`loop_round_steps.eval_gate`、
# `worker.cmd.course_fp_for_args`、实例上的 `rollout_phase` 壳）。
def _set(monkeypatch, target, *, raising: bool = True, **over):
    """给一个模块/实例装一组覆盖（本文件唯一一处 `monkeypatch.setattr`）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)


class _NoWaveBackend:
    """只走「PPO 已在先前进程跑完、本轮无新波」路径的假后端。

    契约五个成员都要在（`RolloutBackend` 是结构契约，mypy 按它检查这里的实参）：
    除了 `_ppo_load`，其余四个在本条用例的路径上不该被调到 —— 调到就当场失败，
    这比“随便返回个空值”能钉住“没有白跑一轮装载/更新”。
    """

    def _ppo_load(self, *_a: object, **_kw: object) -> int:
        return 1  # 视为 PPO 已跑完 ⇒ 跳过空波更新

    def load_episode_from_shard(self, *_a: object, **_kw: object) -> EpisodeLike | None:
        raise AssertionError("本轮不该装载 shard（无新结算）")

    def chunk_episodes(self, *_a: object, **_kw: object) -> list[dict]:
        raise AssertionError("本轮不该切块")

    def load_episodes(self, *_a: object, **_kw: object) -> list[dict]:
        raise AssertionError("本轮不该全盘装载")

    def update(self, *_a: object, **_kw: object) -> dict:
        raise AssertionError("本轮不该更新")



def test_on_collect_end_fires_once_after_collector_exits(tmp_path, monkeypatch) -> None:
    order: list[str] = []
    collector_done = threading.Event()

    def fake_queue(*_a, **_kw):
        # 模拟 collector：真正退出前打一个可观测标记。
        order.append("collector")
        collector_done.set()
        return {"games": 0}

    _set(monkeypatch, stream, run_rollout_queue=fake_queue, completed_pairs=lambda *_a, **_kw: set())
    _set(monkeypatch, common.distribution, weights_fingerprint=lambda _p: "w0")

    def on_collect_end() -> None:
        assert collector_done.is_set(), "collector 还没退出就解冻了 eval"
        order.append("end")

    args = types.SimpleNamespace(
        workers=1,
        local_slots=0,
        mb=1,
        epochs=1,
        gamma=0.99,
        lam=0.95,
        adv_norm="none",
        stream=1,
        max_ticks=1,
        difficulty="hard",
        intent_rollout=False,
        goal_rollout=False,
        _kl_cap=None,
        course_name="",
    )
    report = stream.run_rollout_stream(
        stream.StreamRunSpec(
            bun="bun",
            rl_path=str(tmp_path / "w.json"),
            traj_dir=tmp_path,
            pairs=[],
            args=args,
            cfg={"policy": {}},
            iter_id="rid.1",
            model=None,
            opt=None,
            device="cpu",
            backend=_NoWaveBackend(),
            on_collect_end=on_collect_end,
        )
    )

    assert order == ["collector", "end"], order
    assert report["games"] == 0


def test_dispatch_gate_opens_on_drain_and_refreezes_on_refill(tmp_path, monkeypatch) -> None:
    """P0-2 的 stream 动态闸：队列清空 → 解冻；回队 → 重冻；收官再兜底解冻。"""
    order: list[str] = []

    def fake_queue(spec):
        spec.on_queue_drained()
        order.append("drained")
        spec.on_queue_active()
        order.append("active")
        spec.on_queue_drained()
        order.append("drained")
        return {"games": 0}

    _set(monkeypatch, stream, run_rollout_queue=fake_queue, completed_pairs=lambda *_a, **_kw: set())
    _set(monkeypatch, common.distribution, weights_fingerprint=lambda _p: "w0")

    args = types.SimpleNamespace(
        workers=1,
        local_slots=0,
        mb=1,
        epochs=1,
        gamma=0.99,
        lam=0.95,
        adv_norm="none",
        stream=1,
        max_ticks=1,
        difficulty="hard",
        intent_rollout=False,
        goal_rollout=False,
        _kl_cap=None,
        course_name="",
    )
    stream.run_rollout_stream(
        stream.StreamRunSpec(
            bun="bun",
            rl_path=str(tmp_path / "w.json"),
            traj_dir=tmp_path,
            pairs=[],
            args=args,
            cfg={"policy": {}},
            iter_id="rid.1",
            model=None,
            opt=None,
            device="cpu",
            backend=_NoWaveBackend(),
            on_dispatch_drained=lambda: order.append("release"),
            on_dispatch_active=lambda: order.append("freeze"),
            on_collect_end=lambda: order.append("end"),
        )
    )

    assert order == [
        "release",
        "drained",
        "freeze",
        "active",
        "release",
        "drained",
        "end",
    ], order


def test_step_rollout_gate_refcount_survives_drain_refill_cycles(monkeypatch) -> None:
    """drain/refill 交错时闸计数不得记反：每次 release 只 end 一次，refill 只 begin 一次。"""

    class _Gate:
        def __init__(self) -> None:
            self.depth = 0
            self.trace: list[tuple[str, int]] = []

        def begin_rollout(self, _fp=None) -> None:
            self.depth += 1
            self.trace.append(("begin", self.depth))

        def end_rollout(self, _fp=None) -> None:
            if self.depth > 0:
                self.depth -= 1
                self.trace.append(("end", self.depth))

    gate = _Gate()
    _set(monkeypatch, rsteps, eval_gate=lambda: gate)
    _set(monkeypatch, worker_cmd, course_fp_for_args=lambda _args: "fp")

    steps = RoundSteps()
    steps.args = types.SimpleNamespace(course_path="c.jsonc")
    # P0-1 第五刀：采集簇是协作对象（每轮清零 + 关集判据都在它上面）。
    steps.volume = types.SimpleNamespace(
        reset_greedy=lambda: None, volume_active=lambda: False
    )
    steps._volume_active = lambda: False  # 组合根壳（生产经 MRO 解析到它）

    def fake_rollout(
        _it: int,
        _pairs: list[tuple[int, int]],
        _cfg: dict | None,
        _eval: bool,
        on_collect_end=None,
        on_dispatch_drained=None,
        on_dispatch_active=None,
    ) -> None:
        assert on_collect_end and on_dispatch_drained and on_dispatch_active
        on_dispatch_drained()
        on_dispatch_drained()  # 重复 drain：不得二次 end
        on_dispatch_active()
        on_collect_end()
        on_dispatch_drained()  # 收官后重复 drain：不得把计数打成负数

    # P0-1 第四刀：`rollout_phase` 是组合根上的公开壳（裸 `RoundSteps` 没有它）⇒ 直接注入实例属性。
    _set(monkeypatch, steps, rollout_phase=fake_rollout, raising=False)
    ctx = RoundContext(it=1, pairs=[], collect_mode=COLLECT_LOCAL, eval_on_round=False)

    assert steps.step_rollout(ctx) is None
    assert gate.depth == 0, gate.trace
    assert gate.trace == [("begin", 1), ("end", 0), ("begin", 1), ("end", 0)], gate.trace
