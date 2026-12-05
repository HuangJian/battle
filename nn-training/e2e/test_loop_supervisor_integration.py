"""端到端（假件版）：单进程多课程训练调度跑通 —— **不跑真 rollout/PPO/eval**（R2c-2）。

用户口径（2026-09-18）：写集成测试验证流程，rollout/ppo/eval 一律用假件。
本文件把这三者的**内部运算**全部替换成假件，其余全部是真的：

```
真 TrainingLoop（真 args/真 _setup_common/真 run_one_round 控制流）
  ├─ 真账本写入（_record_iteration → training_log.jsonl）
  ├─ 真门禁/熔断/止损/预算判定（agg=None ⇒ 不熔断；per-tick ⇒ 不止损；无 gates ⇒ 门恒 False）
  └─ 假：rollout_phase / _serial_ppo / _join_eval / 预采 / 巡检 / 轮转 / 报告打印
真 Supervisor（按课分批 + 资源票 + 四态收敛 + 按课隔离）
真 LoopRunner（planner 读账本；RoundOutcome → 四态）
```

钉住的四件事：

1. **一个进程服务多门课**：两个 `TrainingLoop` 在同一进程里**按课分批**推进（一门课的一个
   it 跑完再换课，2026-10-22），互不串账；
2. **`WAIT` 让位**：一门课在等远端 PPO 回传时，另一门课照常跑完自己的轮次；
3. **账本是 SSOT**：进程重开后按账本续跑，绝不重复写 `iteration` 行（幂等铁律）；
4. **引擎异常 = 一次失败**：原地重试（it 不前跳、不静默跳轮）。
"""

from __future__ import annotations

import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import pytest

from trainer.loop_core import TrainingLoop
from trainer.loop_runner import LoopRunner
from worker.loop_scheduler import Supervisor


def _set(monkeypatch, target, **over) -> None:
    """按名批量换模块属性（P0-8 第一百二十刀）。

    本文件的 patch 面是 supervisor 各协作对象的公开方法 / hub_http 读数 / 时钟。
    """
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)

TS = "2026-09-18 12:00:00"


def _args(traj: Path, iters: int) -> types.SimpleNamespace:
    return types.SimpleNamespace(
        mode="per-tick",
        # PPO 后端：默认本机（假件跑）；远端课程由 `_make_loop(remote=True)` 改。
        ppo="local",
        traj=str(traj),
        out=str(traj / "weights.json"),
        iters=iters,
        seed=7,
        start_it=None,
        max_hours=0.0,
        eval_every=0,  # 关掉干净评估（eval 全用假件）
        eval_at="",
        rotate_stages=0,
        stages="1,2",
        seeds=1,
        total_stages=2,
        seeds_per_stage=1,
        curriculum_stages="",
        curriculum_start=1,
        curriculum_every=0,
        curriculum_grow=0,
        max_ticks=1000,
        epochs=1,
        mb=2,
        lr=1e-4,
        workers=1,
        local_slots=1,
        keep_iters=1,
        kickstart_ref=False,
        course_obj=None,
        course_name="",
        remote_hub_url="",
        remote_token="",
        remote_transport="",
        export_bundle="",
        run_iters=0,
        collect_only=0,
        # 真止损/门禁判定要读的两个参数（per-tick + at=0 ⇒ 永不止损，行为可预期）
        stop_loss_at=0,
        stop_loss_delta=0.0,
    )


REPORT = {
    "winRate": 0.5,
    "outcomes": {"win": 1, "loss": 1},
    "totalSamples": 100,
    "totalTicks": 1000,
    "scoreStats": {"mean": 1.0, "std": 0.1},
    "dimMeans": {},
}


def _stub(obj: object, name: str, fn: object) -> None:
    """实例级替换方法：字符串名通过 `setattr` ⇒ 不触发 mypy 的 method-assign。

    测试的**目的**就是「重活全假、记账全真」，替换是手段而非类型缺陷：引擎方法签名不变。
    """
    setattr(obj, name, fn)


def _make_loop(
    tmp_path: Path,
    course: str,
    *,
    iters: int = 2,
    job_ready=None,
    remote: bool = False,
    events: list[tuple[str, int]] | None = None,
    fail_rounds: set[int] | None = None,
) -> TrainingLoop:
    """造一个**真** TrainingLoop：重活全假，记账全真。

    `remote=True`：单一 PPO 路径 ⇒ 本轮 PPO 走三相路径（发布/探一次/落位），
    三个对外动作由 `_install_fake_remote` 替掉。
    """
    traj = tmp_path / course
    traj.mkdir(parents=True, exist_ok=True)
    ns = _args(traj, iters)
    loop = TrainingLoop(ns, None, "bun", {})
    loop._setup_common()  # 真：写 run_start、定 _traj_root/_total/_jsonl_path/...

    # ---- 假件：rollout / ppo / eval 的内部运算（本测试的题眼） ----
    # 一律用 `setattr(obj, "name", fn)`：字符串名绕过 mypy 的 method-assign（实例级替换
    # 是这个测试的**手段**，不是类型错误——引擎方法签名不变，只是本测试不跑真运算）。
    _stub(loop, "_prepare_iter_dir", lambda it: (traj / f"it{it}").mkdir(parents=True, exist_ok=True))
    for name in (
        "_hot_reload_course",
        "course_iter",
        "_volume_topup",
        "_dispatch_delayed_eval",
        "_maybe_dispatch_baseline_eval",
        "_export_weights",
        "_write_iter_stats",
        "_rotate_cleanup",
    ):
        _stub(loop, name, lambda *a, **kw: None)
    _stub(loop.lifecycle, "evalboard_idle", lambda *a, **kw: None)
    _stub(loop, "iteration_pairs", lambda it: [])
    _stub(loop, "evalboard_yield", lambda: None)
    _stub(loop, "_log_report", lambda it, t0: None)
    _stub(loop, "_join_eval", lambda it: None)

    def fake_rollout(it: int, pairs, dist_cfg, eval_on_round, on_collect_end=None, **_kw) -> None:
        loop.land_collect(dict(REPORT))  # 让真 _record_iteration 有一份可写的报告
        # 同步假 rollout：返回即采集收官 —— 真路径在 stream collector 退出时调它。
        if on_collect_end is not None:
            on_collect_end()

    # ---- PPO：单一路径（§3）⇒ 所有腿都走远端三相；本 fixture 统一装假件 ----
    # 故意**不**替换 `_remote_ppo_step`（让位点住在它里面，用例的价值就是走真驱动）；
    # 只换三个对外动作。fail_rounds 用 TimeoutError 注入（在可重试集合里 ⇒ 与真链路的
    # 连败计数/原地重试语义一致）。
    from worker.loop_round import RemotePpoJob

    def fake_publish(it: int) -> RemotePpoJob:
        if fail_rounds and it in fail_rounds:
            fail_rounds.discard(it)
            raise TimeoutError("fake 远端发布失败（模拟链路异常；第一次尝试）")
        return RemotePpoJob(
            it=it,
            jid=f"job-{course}-{it}",
            manifest={"job_id": f"job-{course}-{it}"},
            transport="hub",
            hub_url="http://hub.invalid",
            hub_token="t",
            timeout_sec=60.0,
        )

    def fake_probe(_sess: RemotePpoJob) -> dict:
        return {"agg": {"kl": 0.0, "entropy": 1.0, "chunks": 1, "steps": 10}}

    def fake_land(_sess: RemotePpoJob, result: dict) -> dict:
        loop.land_iter_ledger(
            {
                "_ppo_sec": 1.0,
                "_ppo_cloud_sec": 0.5,
                "_total_steps": 10,
                "_chunks_n": 1,
                "_agg": None,  # agg=None ⇒ 真 _breaker 短路（不进连击、不告警）
            }
        )
        return result

    _stub(loop, "rollout_phase", fake_rollout)
    _stub(loop, "_remote_ppo_publish", fake_publish)
    _stub(loop, "_remote_ppo_probe", fake_probe)
    _stub(loop, "_remote_ppo_land", fake_land)

    # 真记账 + 事件痕迹（顺序断言用）
    real_record = loop._record_iteration

    def record(it: int) -> None:
        if events is not None:
            events.append((course, it))
        real_record(it)

    _stub(loop, "_record_iteration", record)

    # ---- 远端 PPO 就绪钩子（轮粒度路径的让位入口；不存在 ⇒ 跑完即 DONE） ----
    if job_ready is not None:
        _stub(loop, "remote_job_ready", job_ready)
        _stub(loop, "inflight_job_id", lambda it: f"job-{course}-{it}")
    return loop


def _install_fake_remote(loop: TrainingLoop, course: str, ready: dict[str, bool]) -> None:
    """把远端 PPO 的**三相**换成假件（真驱动、真会话、真让位；不碰网络与 torch）。

    故意**不**替换 `_remote_ppo_step`：让位点就在那里面（R2c-3），整条用例的价值就是
    走真驱动。假掉的只有三个对外动作：发布（回一个会话）、探一次（说不就绪或给结果）、
    落位（把结算字段填成真引擎会填的样子）。
    """
    from worker.loop_round import RemotePpoJob

    def publish(it: int) -> RemotePpoJob:
        return RemotePpoJob(
            it=it,
            jid=f"job-{course}-{it}",
            manifest={"job_id": f"job-{course}-{it}"},
            transport="hub",
            hub_url="http://hub.invalid",
            hub_token="t",
            timeout_sec=60.0,
        )

    def probe(_sess: RemotePpoJob) -> dict | None:
        return {"agg": {"kl": 0.0, "entropy": 1.0, "chunks": 1, "steps": 10}} if ready[
            course
        ] else None

    def land(_sess: RemotePpoJob, result: dict) -> dict:
        # 结算字段：与真 `_remote_ppo_land` 同样的那几项（下游 breaker/止损/账本要用）
        loop.land_iter_ledger(
            {
                "_ppo_sec": 1.0,
                "_ppo_cloud_sec": 0.5,
                "_total_steps": 10,
                "_chunks_n": 1,
                "_agg": None,  # agg=None ⇒ 真 _breaker 短路（不进连击）
            }
        )
        return result

    _stub(loop, "_remote_ppo_publish", publish)
    _stub(loop, "_remote_ppo_probe", probe)
    _stub(loop, "_remote_ppo_land", land)


@pytest.fixture(autouse=True)
def _fake_dist(monkeypatch: pytest.MonkeyPatch) -> None:
    """把与本测试无关的 IO/配置读盘钉成常量（不碰真 rl-config、不起子进程）。

    ★ 补丁打在哪：轮内那 13 步的实现住在 `trainer.loop_round_steps`（mixin），它们**在自己模块的
    全局里**查这些平台函数——只补 `trainer.loop_core` 那份名字是打不中的（`common.distribution` / `time`
    是模块对象，补在哪个名字空间都算命中，故不在此列）。S4 第十九刀后主循环骨架（含它的
    `time.sleep`）住 `trainer.loop_lifecycle`——`time` 本来就是模块对象，故直接补模块本身。
    """
    import common.distribution
    import trainer.loop_round_steps as lrs

    # S4 第二十刀：`lc.common.distribution` 这个中间名字随采集派发簇一起消失了（loop_core 不再 import
    # common.distribution）⇒ 补 `common.distribution` **模块对象**本身，不再依赖任何中间命名空间。
    _set(monkeypatch, common.distribution, load_dist_config=lambda: {})
    # S4 第二十刀：不再带 `lc`（loop_core）——它的名字空间里早已没有这些平台函数（那四个名字
    # 随各簇搬进了 `loop_*` 混入）；仍在的只有 `lrs`（轮内步骤读它们的地方）。
    for mod in (lrs,):
        if hasattr(mod, "resolve_course_quota"):
            _set(monkeypatch, mod, resolve_course_quota=lambda cfg, key, w, s: (w, s, ""))
            _set(monkeypatch, mod, rollout_source=lambda args: "local")
        # ★M2：接管判据是**双通道 IO**（hub 直问 + 控制文件）——本文件的用例一律不碰网络/盘。
        # 要「被接管」的用例自己覆盖它（见 2b 那两条）。
        if hasattr(mod, "course_held"):
            _set(monkeypatch, mod, course_held=lambda args, **kw: False)
            _set(monkeypatch, mod, run_segment_iters=lambda args: 0)
        if hasattr(mod, "spawn_next_collect"):
            _set(monkeypatch, mod, spawn_next_collect=lambda *a, **kw: None)
    # 引擎的失败退避（time.sleep(30)）在测试里不真睡——失败语义本身仍然被验证。
    # S4 第十九刀：不再经 `trainer.loop_core.time` 这个中间名字访问——主循环骨架搬去
    # `trainer.loop_lifecycle` 后 loop_core 不再 import time，该属性路径消失（补丁会响亮
    # AttributeError，而不是静默打空）。直接补 `time` **模块对象**：与原先等价（那时
    # `lc.time` 本来就是同一个模块对象），且不再依赖任何中间名字空间。
    import time

    _set(monkeypatch, time, sleep=lambda *_a, **_kw: None)
    # 会看门狗（M1 `_remote_ppo_lost`）问一句「这份 job 还在不在」——会话里的 `hub_url` 是
    # `http://hub.invalid`（假件只建会话、不建服务），真发出去就是本机代理/DNS 的超时：
    # 一次 2s，本文件实测 4.4s 全在这（6 次 recv 全是它）。假云的默认现场就该是「hub 认识它、
    # 没丢」；要別的脸的用例（如 750 行那条）自己覆盖同一别名。
    import remote.hub_http as hub_http

    _set(monkeypatch, hub_http, job_liveness=lambda *_a, **_kw: hub_http.JOB_ALIVE)
    # 让位期间的「在等什么」打点同样会直问 hub 的状态端（`_wait_state_note` → `_request`）：
    # 它只是**观测**（生产里也是 best-effort，失败不影响等待语义），本文件逐条钉的是调度形状。
    # 打点自带的节流/文案由 `tests/trainer/test_ppo_watchdog.py` 与 wait-starvation 那批钉住。
    from trainer.loop_remote_drive import RemoteDrive

    _set(monkeypatch, RemoteDrive, remote_wait_report=lambda _self, sess, now: None)


def _ledger_iters(course_dir: Path) -> list[int]:
    import json

    rows = (course_dir / "training_log.jsonl").read_text(encoding="utf-8").splitlines()
    return [json.loads(r)["iter"] for r in rows if json.loads(r).get("event") == "iteration"]


def _drive(sup: Supervisor, max_steps: int = 200) -> None:
    sup.run_until_idle(max_steps=max_steps)


def _wrap_steps(
    loop: TrainingLoop,
    course: str,
    order: list[tuple[str, str]],
    entered: list[tuple[str, str]] | None = None,
) -> None:
    """给 13 步各套一层记录器（**顺序仍由表决定**）。

    两张痕迹刻意分开记：`entered` = 进过这一步（含让位后又回来的），`order` = **走完**
    的步（让位的那一次不算完）——R2c-3 之后「进入」与「走完」不再是同一件事，用例需要
    分别看见它们（让位不是失败、步骤也没丢，只是这一次没做完）。
    """
    from worker.loop_round import STEP_METHOD, StepResult

    for kind, method in STEP_METHOD.items():
        fn = getattr(loop, method)

        def inner(ctx, _fn=fn, _kind=kind, _course=course):
            if entered is not None:
                entered.append((_course, _kind))
            res = _fn(ctx)
            if not (isinstance(res, StepResult) and res.is_wait):
                order.append((_course, _kind))
            return res

        _stub(loop, method, inner)


def _step_runners(
    loops: dict[str, TrainingLoop], iters: int, clock: dict[str, float], **kw
) -> dict[str, LoopRunner]:
    """细粒度（13 步）runner：planner 用盘上事实出表（facts_fn 缺省 = 判据未知 ⇒ 宁可重做）。"""
    return {
        c: LoopRunner(
            loop=loops[c],
            course=c,
            iters=iters,
            step_mode=True,
            now=lambda: clock["t"],
            **kw,
        )
        for c in loops
    }


def _ledger_shape(course_dir: Path) -> list[tuple[str, int | None]]:
    """账本的事件**形状**（事件名 + it，不看时间戳/runId）：两种驱动必须逐行一致。"""
    import json

    rows = (course_dir / "training_log.jsonl").read_text(encoding="utf-8").splitlines()
    return [(r.get("event"), r.get("iter")) for r in (json.loads(line) for line in rows)]


# ------------------------------------------------ 1) 一个进程服务多门课

def test_two_courses_advance_in_one_process_without_cross_contamination(tmp_path: Path) -> None:
    events: list[tuple[str, int]] = []
    loops = {
        c: _make_loop(tmp_path, c, iters=2, events=events) for c in ("a-course", "b-course")
    }
    runners = {c: LoopRunner(loop=loops[c], course=c, iters=2) for c in loops}
    sup = Supervisor(
        executor=lambda task, q: runners[q.course].executor(task, q),
        planner=lambda c, it, q: runners[c].planner(c, it, q),
        capacities={"local_ppo": 1, "eval_local": 1, "local_rollout": 2},
    )
    from trainer.loop_plan import plan_course

    for c in loops:
        it, _tasks, _facts = plan_course(c, tmp_path / c)
        sup.add_course(c, it)

    _drive(sup)

    # 两门课都跑满 2 轮，各自的账本独立
    assert _ledger_iters(tmp_path / "a-course") == [1, 2]
    assert _ledger_iters(tmp_path / "b-course") == [1, 2]
    # 按课分批（2026-10-22）：a 的 it1 跑完才轮到 b 的 it1，之后各进 it2 ——
    # 不再逐步轮转（那样 A 的 rollout 会和 B 的 eval 交错）。
    assert events == [("a-course", 1), ("b-course", 1), ("a-course", 2), ("b-course", 2)]
    # 队列收敛到 done（planner 见 iters 跑满）
    snap = sup.snapshot()
    assert snap["courses"]["a-course"]["state"] == "done"
    assert snap["courses"]["b-course"]["state"] == "done"
    assert runners["a-course"].finish_reason.startswith("iters=2")


# ------------------------------------------------------- 2) WAIT 让位

def test_wait_for_remote_ppo_yields_to_the_other_course(tmp_path: Path) -> None:
    """a 在 it2 等远端 PPO 回传（WAIT），期间 b 必须跑完自己的轮次。"""
    events: list[tuple[str, int]] = []
    clock = {"t": 1000.0}
    ready = {"a2": False}

    def ready_a(it: int) -> bool:
        if it == 2:
            return ready["a2"]
        return True

    a = _make_loop(tmp_path, "a", iters=2, job_ready=ready_a, events=events)
    b = _make_loop(tmp_path, "b", iters=2, events=events)
    runners = {
        "a": LoopRunner(loop=a, course="a", iters=2, now=lambda: clock["t"]),
        "b": LoopRunner(loop=b, course="b", iters=2, now=lambda: clock["t"]),
    }
    sup = Supervisor(
        executor=lambda task, q: runners[q.course].run_round(task, q),
        planner=lambda c, it, q: runners[c].planner(c, it, q),
        capacities={},
        now=lambda: clock["t"],
    )
    sup.add_course("a", 1)
    sup.add_course("b", 1)

    _drive(sup)
    # a 卡在 it2：账本只有 it1；b 已经跑完 it1+it2（这正是「让位」的证据）
    assert _ledger_iters(tmp_path / "a") == [1]
    assert _ledger_iters(tmp_path / "b") == [1, 2]
    assert sup.courses["a"].state == "waiting"
    assert sup.courses["a"].inflight["a:it2:round"]["jid"] == "job-a-2"  # 在飞集带 job_id

    # 「云机回传」⇒ 只推进时钟（resume_at 到了）+ 置就绪 ⇒ a 继续
    ready["a2"] = True
    clock["t"] += 16.0
    _drive(sup)
    assert _ledger_iters(tmp_path / "a") == [1, 2]
    assert sup.courses["a"].state == "done"
    # 顺序：b 的两轮都发生在 a 的 it2 之前
    assert events.index(("b", 2)) < events.index(("a", 2))


# --------------------------------- 2b) ★T6：被接管的课 = 等待（不是假收官），解除即续跑


def test_held_course_waits_and_resumes_without_reopen(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """★T6（plan/offline-online-status-switch §6.2，报障一）：本课被接管 ⇒ **等待**不是收官。

    旧行为（R1-e）：接管早退当 `done(final=True)` —— 控制台显示「已收官」并写假
    `run_complete`（云机那边还在跑），队列里的这一轮也消失 ⇒ 接管解除后不会自动续跑。
    本用例一次钉住三件：①无 iteration、无 `run_complete`、队列留 `waiting`；
    ②接管解除后**同一引擎实例**下一拍继续推进（热复用，无停开课）；③`hold=False`
    （票已还，见下例）——与 `_map_outcome` 单测（`test_offline_leg_retired`）同层互证。

    ★M2：判据从 rl-config 的 `rollout_src=run` 换成 `loop_hold.course_held`（hub 的 hold）
    ⇒ 本用例 patch 的是后者的入口（与生产同一条缝：`loop_round_steps` 每轮边界问一次）。
    """
    import trainer.loop_round_steps as lrs
    from trainer.loop_hold import HoldFacts

    _set(monkeypatch, lrs, course_hold_facts=lambda _args, **_kw: HoldFacts(held=True))
    clock = {"t": 1000.0}
    a = _make_loop(tmp_path, "a", iters=2)
    runner = LoopRunner(loop=a, course="a", iters=2, now=lambda: clock["t"])
    sup = Supervisor(
        executor=lambda task, q: runner.run_round(task, q),
        planner=lambda c, it, q: runner.planner(c, it, q),
        capacities={},
        now=lambda: clock["t"],
    )
    sup.add_course("a", 1)
    _drive(sup)
    # ① 离线轮：不写账本、不写收官；队列停在等待态（不是 done）
    assert _ledger_iters(tmp_path / "a") == []
    assert ("run_complete", None) not in _ledger_shape(tmp_path / "a")
    assert sup.courses["a"].state == "waiting", sup.snapshot()
    assert runner.finished is False and runner.finish_reason == ""

    # ② 接管解除（云机交还 / 900s 无进度自动恢复）⇒ 下一拍同一引擎实例续跑
    _set(monkeypatch, lrs, course_hold_facts=lambda _args, **_kw: HoldFacts(held=False))
    clock["t"] += 16.0  # 越过 WAIT 的 resume_at（poll_interval=15s）
    _drive(sup)
    assert _ledger_iters(tmp_path / "a") == [1, 2]
    assert sup.courses["a"].state == "done"


def test_held_wait_does_not_block_other_courses(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """★T6 附带（§6.4 的 `hold=False` 调度面）：a 被接管等待期间 b 照常跑完两轮。"""
    import trainer.loop_round_steps as lrs
    from trainer.loop_hold import HoldFacts

    def _held(args: object, **_kw: object) -> HoldFacts:
        return HoldFacts(held=str(getattr(args, "traj", "")).endswith("a"))

    _set(monkeypatch, lrs, course_hold_facts=_held)
    clock = {"t": 1000.0}
    loops = {"a": _make_loop(tmp_path, "a", iters=1), "b": _make_loop(tmp_path, "b", iters=2)}
    runners = {
        "a": LoopRunner(loop=loops["a"], course="a", iters=1, now=lambda: clock["t"]),
        "b": LoopRunner(loop=loops["b"], course="b", iters=2, now=lambda: clock["t"]),
    }
    sup = Supervisor(
        executor=lambda task, q: runners[q.course].run_round(task, q),
        planner=lambda c, it, q: runners[c].planner(c, it, q),
        capacities={},
        now=lambda: clock["t"],
    )
    sup.add_course("a", 1)
    sup.add_course("b", 1)
    _drive(sup)
    # a 停在等待（没有假收官）；b 不受拖累，两轮跑完
    assert _ledger_iters(tmp_path / "a") == [] and sup.courses["a"].state == "waiting"
    assert _ledger_iters(tmp_path / "b") == [1, 2] and sup.courses["b"].state == "done"


# --------------------------------------------- 3) 账本是 SSOT（重开续跑）

def test_restart_resumes_from_ledger_and_never_rewrites_rows(tmp_path: Path) -> None:
    loops = {"a": _make_loop(tmp_path, "a", iters=2)}
    runners = {"a": LoopRunner(loop=loops["a"], course="a", iters=2)}
    sup = Supervisor(
        executor=lambda task, q: runners[q.course].run_round(task, q),
        planner=lambda c, it, q: runners[c].planner(c, it, q),
        capacities={},
    )
    sup.add_course("a", 1)
    _drive(sup)
    assert _ledger_iters(tmp_path / "a") == [1, 2]

    # 「进程重开」：另造一个 loop + runner，指针必须由账本给出（=3），且不重写任何行
    loop2 = _make_loop(tmp_path, "a", iters=3)
    runner2 = LoopRunner(loop=loop2, course="a", iters=3)
    sup2 = Supervisor(
        executor=lambda task, q: runner2.run_round(task, q),
        planner=lambda c, it, q: runner2.planner(c, it, q),
        capacities={},
    )
    from trainer.loop_plan import plan_course

    it, _, _ = plan_course("a", tmp_path / "a")
    assert it == 3  # ★ 指针从账本重建
    sup2.add_course("a", 1)  # 故意给个旧指针，planner 必须跟上账本
    _drive(sup2)
    assert _ledger_iters(tmp_path / "a") == [1, 2, 3]  # 无重复、无跳轮


# ------------------------------------------- 4) 引擎异常 = 原地重试

def test_engine_exception_retries_same_iteration(tmp_path: Path) -> None:
    loops = {"a": _make_loop(tmp_path, "a", iters=1, fail_rounds={1})}
    runner = LoopRunner(loop=loops["a"], course="a", iters=1)
    sup = Supervisor(
        executor=lambda task, q: runner.run_round(task, q),
        planner=lambda c, it, q: runner.planner(c, it, q),
        capacities={},
    )
    sup.add_course("a", 1)
    traces = sup.run_until_idle(max_steps=10)

    assert any(t.status == "retry" for t in traces)  # 第一次失败 → RETRY
    assert _ledger_iters(tmp_path / "a") == [1]  # it 不前跳，且最终成功落账一次


# ============================= R2c-3：轮内 13 步（细粒度） =============================

def test_step_mode_walks_all_steps_in_per_course_batches(tmp_path: Path) -> None:
    """细粒度驱动：每课各自走完全部 13 步，且**按课分批**（A 的 13 步连着走完再轮到 B）。"""
    from worker.loop_tasks import ROUND_TASKS

    order: list[tuple[str, str]] = []
    clock = {"t": 1000.0}
    loops = {c: _make_loop(tmp_path, c, iters=1) for c in ("a", "b")}
    for c in loops:
        _wrap_steps(loops[c], c, order)
    runners = _step_runners(loops, 1, clock)
    sup = Supervisor(
        executor=lambda task, q: runners[q.course].executor(task, q),
        planner=lambda c, it, q: runners[c].planner(c, it, q),
        capacities={"local_rollout": 1, "local_ppo": 1, "eval_local": 1},
        now=lambda: clock["t"],
    )
    sup.add_course("a", 1)
    sup.add_course("b", 1)
    _drive(sup, max_steps=200)

    assert _ledger_iters(tmp_path / "a") == [1]
    assert _ledger_iters(tmp_path / "b") == [1]
    assert [k for c, k in order if c == "a"] == list(ROUND_TASKS)
    assert [k for c, k in order if c == "b"] == list(ROUND_TASKS)
    # ★ 按课分批（2026-10-22 取代「步级轮转」）：A 的 13 步连着走完，再 B 的 13 步
    assert [c for c, _ in order] == ["a"] * len(ROUND_TASKS) + ["b"] * len(ROUND_TASKS)
    assert sup.snapshot()["courses"]["a"]["state"] == "done"


def test_step_mode_yields_at_ppo_and_the_other_course_finishes(tmp_path: Path) -> None:
    """a 在 `ppo` 步等远端回传（三相：已发布、未就绪）⇒ 后面 6 步不跑、执行权交给 b；
    回传后 a 从**同一步**接着走完（不重发布、不重开轮）。

    与旧版的区别（R2c-3）：旧版靠引擎侧 `remote_job_ready` 钩子在**步之前**挡一道；现在
    让位是 `_remote_ppo_step` 在步骤内部产生的，而且它落在「job 已经发布」这个**真状态**
    上——所以用例同时断言「在飞集里有那份 job 的 id」（发布发生过了）。
    """
    from worker.loop_tasks import ROUND_TASKS

    order: list[tuple[str, str]] = []
    entered: list[tuple[str, str]] = []
    clock = {"t": 1000.0}
    ready = {"a": False, "b": True}

    a = _make_loop(tmp_path, "a", iters=1, remote=True)
    b = _make_loop(tmp_path, "b", iters=1)
    for loop, course in ((a, "a"), (b, "b")):
        _wrap_steps(loop, course, order, entered)
        _install_fake_remote(loop, course, ready)
    runners = _step_runners({"a": a, "b": b}, 1, clock)
    sup = Supervisor(
        executor=lambda task, q: runners[q.course].executor(task, q),
        planner=lambda c, it, q: runners[c].planner(c, it, q),
        # 资源池必须**声明**（`PoolSet` 对未知池响亮报错）：细粒度下采集/PPO/本机 eval
        # 各占一步，容量 1 就是「跨课排队」这句话的机制本身。
        capacities={"local_rollout": 1, "local_ppo": 1, "eval_local": 1},
        now=lambda: clock["t"],
    )
    sup.add_course("a", 1)
    sup.add_course("b", 1)
    _drive(sup, max_steps=200)

    # a 卡在 ppo：**走完**的只有 ppo 之前的 7 步；`ppo` 进来过但让位了（不算走完）；
    # b 走完全部 13 步
    assert [k for c, k in order if c == "a"] == list(ROUND_TASKS[:7])
    assert [k for c, k in entered if c == "a"] == list(ROUND_TASKS[:8])
    assert [k for c, k in order if c == "b"] == list(ROUND_TASKS)
    qa = sup.courses["a"]
    assert qa.state == "waiting" and qa.current is not None and qa.current.kind == "ppo"
    assert [t.kind for t in qa.tasks] == list(ROUND_TASKS[7:])  # 剩下 6 步还在队列里
    assert qa.inflight["a:it1:ppo"]["jid"] == "job-a-1"  # 在飞事实（等谁）可读
    assert qa.tasks[0].attempt == 1  # 让位不是失败：重试计数不动
    assert _ledger_iters(tmp_path / "a") == []  # 未结算：账本不撒谎

    # 「云机回传」⇒ 置就绪 + 推进时钟（resume_at 到）⇒ a 从**同一步**接着走完
    ready["a"] = True
    clock["t"] += 16.0
    _drive(sup, max_steps=200)
    assert _ledger_iters(tmp_path / "a") == [1]
    # 走完的仍是 13 步各一次（让位那次不算完）；但 ppo **进过两次**（第一次让位、
    # 第二次才落位，所以它在 entered 里连着出现两次）——其余步各一次
    assert [k for c, k in order if c == "a"] == list(ROUND_TASKS)
    assert [k for c, k in entered if c == "a"] == [*ROUND_TASKS[:8], "ppo", *ROUND_TASKS[8:]]
    assert sup.snapshot()["courses"]["a"]["state"] == "done"


def test_step_mode_yields_at_precollect_and_the_other_course_finishes(tmp_path: Path) -> None:
    """R2c-3 的「长等待真让位」：a 的 `precollect_join` 在等预采 shard ⇒ 让位，
    b 照常跑完整轮；shard 就绪后 a 从**同一步**接着走完（不重开轮）。

    为什么这一步最值得让位：`join_precollect_child` 就绪前会每 2s 轮询、上限 1 小时
    （双缓冲预采的尾段）。旧形态下那一小时里整个进程都在原地等；单进程多课程下
    这一处就是「一个慢子进程拖垮所有课」的入口。
    """
    from worker.loop_tasks import ROUND_TASKS

    order: list[tuple[str, str]] = []
    clock = {"t": 1000.0}
    ready = {"a": False}

    a = _make_loop(tmp_path, "a", iters=1)
    b = _make_loop(tmp_path, "b", iters=1)
    for loop, course in ((a, "a"), (b, "b")):
        _wrap_steps(loop, course, order)
    # 事实源：引擎钩子说「预采 shard 还没到半波」（真实现是读盘算 completed_pairs）
    _stub(a, "precollect_ready", lambda it: ready["a"])
    runners = _step_runners({"a": a, "b": b}, 1, clock)
    sup = Supervisor(
        executor=lambda task, q: runners[q.course].executor(task, q),
        planner=lambda c, it, q: runners[c].planner(c, it, q),
        capacities={"local_rollout": 1, "local_ppo": 1, "eval_local": 1},
        now=lambda: clock["t"],
    )
    sup.add_course("a", 1)
    sup.add_course("b", 1)
    _drive(sup, max_steps=200)

    # a 一步都没走（连 `precollect_join` 本身都没进去 —— 让位点**在**步骤之前）
    assert [k for c, k in order if c == "a"] == []
    assert [k for c, k in order if c == "b"] == list(ROUND_TASKS)
    assert _ledger_iters(tmp_path / "a") == []  # 未结算：账本不撒谎
    qa = sup.courses["a"]
    assert qa.state == "waiting"
    assert qa.current is not None and qa.current.kind == "precollect_join"
    assert [t.kind for t in qa.tasks] == list(ROUND_TASKS)  # 整个队列原地不动
    # 读面三件套：状态 + 原因（在等什么）+ 在飞事实
    assert "预采" in qa.reason
    waited = [t for t in sup.traces if t.course == "a" and t.kind == "precollect_join"]
    assert waited and waited[0].status == "wait" and "预采" in waited[0].detail

    # 「shard 到半波」⇒ 置就绪 + 推进时钟 ⇒ a 从同一步接着走完
    ready["a"] = True
    clock["t"] += 16.0
    _drive(sup, max_steps=200)
    assert [k for c, k in order if c == "a"] == list(ROUND_TASKS)
    assert _ledger_iters(tmp_path / "a") == [1]
    assert sup.snapshot()["courses"]["a"]["state"] == "done"
    assert qa.reason == ""  # 推进过就不该再留着「在等什么」


def test_step_mode_writes_the_same_ledger_shape_as_round_mode(tmp_path: Path) -> None:
    """同一门课、同一内容：轮粒度与细粒度驱动的**账本形状逐行一致**（只换驱动）。"""
    clock = {"t": 1000.0}
    loops = {c: _make_loop(tmp_path, c, iters=1) for c in ("round-c", "step-c")}
    round_runner = LoopRunner(loop=loops["round-c"], course="round-c", iters=1)
    step_runner = LoopRunner(
        loop=loops["step-c"], course="step-c", iters=1, step_mode=True, now=lambda: clock["t"]
    )
    runners = {"round-c": round_runner, "step-c": step_runner}
    sup = Supervisor(
        executor=lambda task, q: runners[q.course].executor(task, q),
        planner=lambda c, it, q: runners[c].planner(c, it, q),
        # 细粒度的采集/PPO/本机 eval 各占一步 ⇒ 这些池必须**声明**（轮粒度任务不占池，
        # 故这里声明容量只是为了让两条驱动跑在同一个调度器里）。
        capacities={"local_rollout": 2, "local_ppo": 1, "eval_local": 1},
        now=lambda: clock["t"],
    )
    sup.add_course("round-c", 1)
    sup.add_course("step-c", 1)
    _drive(sup, max_steps=200)

    assert _ledger_shape(tmp_path / "step-c") == _ledger_shape(tmp_path / "round-c")
    assert any(e == "iteration" for e, _ in _ledger_shape(tmp_path / "step-c"))
    # 读面对比：细粒度队列的完成痕迹是**每一步**（13 条），轮粒度只有 1 条
    assert len(sup.courses["step-c"].completed) == 13
    assert len(sup.courses["round-c"].completed) == 1


# ------------------------------ 5) ★M3：重发本轮 PPO（意图 ⇒ 撤单 + 同 jid 重发 ⇒ 照常落位）

def test_redo_intent_cancels_and_republishes_the_same_jid(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """★M3（plan/ppo-job-lifecycle-ownership §4）端到端：等远端 PPO 时写一份重发意图 ⇒

    ① 账本记一条 `job_cancelled`（撤单事实，幂等净态门）；
    ② 下一拍用**同一 jid** 重新发布（幂等键不含 code/时间 ⇒ 同一份活复活，不是第二份）；
    ③ 回执落盘（`at` = 被消费的意图时间戳；控制台靠它分辨「读到没有」）；
    ④ 回传后照常落位结算（同 jid 复活的那份活完整跑完，账本出现 it1）。

    hub 面（解冻/作废）在本用例里被替成假件：它们是 best-effort 的网络腿，这里判的是
    「撤单与重发在**真驱动**里的顺序与身份」。整条链走真 `_remote_ppo_step` / 真 `_maybe_consume_redo`。
    """
    import json

    import remote.hub_http as hub_http
    from worker.loop_round import RemotePpoJob

    _set(monkeypatch, hub_http, unfreeze_job=lambda *a, **kw: False)
    _set(monkeypatch, hub_http, admin_cancel_job=lambda *a, **kw: hub_http.ADMIN_CANCEL_UNKNOWN)
    # 观測面（看门狗/打点）也一律不碰网络：本用例判的是撤单与重发的顺序与身份，
    # 不是 hub 可达性；真网络尝试在 `hub.invalid` 上要等 DNS 超时（非封闭且拖慢门禁）。
    _set(monkeypatch, hub_http, job_liveness=lambda *a, **kw: hub_http.JOB_ALIVE)

    clock = {"t": 1000.0}
    ready = {"a": False}
    a = _make_loop(tmp_path, "a", iters=1, remote=True)
    _install_fake_remote(a, "a", ready)

    published: list[str] = []
    real_publish = a._remote_ppo_publish
    ledger = tmp_path / "a" / "training_log.jsonl"

    def publish(it: int) -> RemotePpoJob:
        sess = real_publish(it)
        published.append(sess.jid)
        # 真 `publish_job` 的账本面：同 jid 重发**无条件**再追一条 `job_pending`
        # （「撤单后复活」在账本里就是「pending 晚于 cancelled」——hub 认领闸按净态对账）。
        with open(ledger, "a", encoding="utf-8") as f:
            f.write(json.dumps({"event": "job_pending", "job_id": sess.jid, "it": it}) + "\n")
        return sess

    _stub(a, "_remote_ppo_publish", publish)
    _stub(a, "_remote_wait_report", lambda sess, now: None)
    runners = _step_runners({"a": a}, 1, clock)
    sup = Supervisor(
        executor=lambda task, q: runners[q.course].executor(task, q),
        planner=lambda c, it, q: runners[c].planner(c, it, q),
        capacities={"local_rollout": 1, "local_ppo": 1, "eval_local": 1},
        now=lambda: clock["t"],
    )
    sup.add_course("a", 1)
    _drive(sup, max_steps=200)

    assert published == ["job-a-1"]  # 已发布、未就绪 ⇒ 让位在 ppo 步
    assert sup.courses["a"].state == "waiting"
    assert _ledger_iters(tmp_path / "a") == []

    # 控制台写意图（形状与 `dashboard/src/server/actions/redo-ppo.ts` 逐字同）
    (tmp_path / "a" / "redo-ppo.json").write_text(
        json.dumps({"version": 1, "it": 0, "at": 4242.5}), encoding="utf-8"
    )
    clock["t"] += 16.0  # 越过 WAIT 的 resume_at（poll_interval=15s）
    _drive(sup, max_steps=200)

    # ① 撤单事实进账本；② 同 jid 重发（账本净态回到 pending —— 复活）；③ 回执落盘
    job_rows = [e for e, _ in _ledger_shape(tmp_path / "a") if e.startswith("job_")]
    assert job_rows == ["job_pending", "job_cancelled", "job_pending"], job_rows
    assert published == ["job-a-1", "job-a-1"], published
    receipt = json.loads((tmp_path / "a" / "redo-ppo.applied.json").read_text(encoding="utf-8"))
    assert receipt["at"] == 4242.5 and receipt["it"] == 1
    assert sup.courses["a"].inflight["a:it1:ppo"]["jid"] == "job-a-1"  # 仍在等，等的是同一份活
    assert _ledger_iters(tmp_path / "a") == []

    # ④ 回传 ⇒ 同一份活完整落位（账本出现 it1）
    ready["a"] = True
    clock["t"] += 16.0
    _drive(sup, max_steps=200)
    assert _ledger_iters(tmp_path / "a") == [1]
    assert sup.snapshot()["courses"]["a"]["state"] == "done"
