"""停腿（ABORTED）课的复活通道与**复活卫生**（2026-10-11 事故；plan/aborted-course-revival M1）。

事故形状：调度器级 5 连败 ⇒ 队列 `ABORTED`，而三条复活通道（`reopened_parked` /
`reopenable_skipped` / `fresh`）在设计上都够不到它 ⇒ 不重启 serve 就是终身停车。
本文件钉住：

1. **W1/W2**：停腿课进 `done_hooked`（不写收官副作用）+ 记 `SKIP_KIND_STEP` 跳过判据；
2. **W5**：判据（课程文件 / 开课标记 / 账本）变了 ⇒ 复活；没变 ⇒ 不复活、不刷日志；
3. **W3 复活卫生**：复活后**连续两轮仍活**——旧 `_leg_abort` 不清 = 立再死 / 一轮假收官
   （假引擎 `_FlakyLoop` 按真实 `step_ppo` 的形状建模「陈旧死腿判决 ⇒ 本轮立刻失败」）；
4. **W4 去重**：同一「停→开」只复活一次（`revive_aborted` 不被二次触发）；
5. **W6**（2026-11-18，g6-speed-a1 it30 事故）：复活后跑满仍要收官——`done_hooked` 的旧名
   不摘 ⇒ 收官 drain（末点 eval）与 `run_complete` 一起静默丢失。

全部确定性：假时钟（不真睡）、注入 `open_course`/账本、tmp 目录夹具；不碰 torch/网络。
I-1（故障域）由既有 `tests/worker/test_loop_scheduler.py:262` 覆盖（D-7），此处不重复造。
"""

from __future__ import annotations

import os
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import trainer.loop_core as loop_core
import trainer.loop_plan as loop_plan
import trainer.loop_serve as loop_serve
import worker.train_ledger as train_ledger
from common.protocol import COURSE_ENABLE_MARKER
from trainer.loop_serve import CourseRuntime, ServeSpec, serve


def _set(monkeypatch, target, **over) -> None:
    """按名批量换模块属性（P0-8 第一百二十二刀）。

    本文件的 patch 面是控制面公开位（引擎 / 账本 / 课程目录 / 开课函数）。
    """
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


class _Ledger:
    """账本视图最小替身（`next_it` + `rows`）。"""

    def __init__(self, next_it: int = 1) -> None:
        self.next_it = next_it
        self.rows: list[Any] = []


class _Clock:
    """受控时钟：`sleep` 计数并可挂钩子（不真睡、不依赖墙钟顺序）。"""

    def __init__(self) -> None:
        self.t = 0.0
        self.sleeps = 0
        self.on_sleep: Any = None

    def now(self) -> float:
        return self.t

    def sleep(self, sec: float) -> None:
        self.sleeps += 1
        self.t += float(sec)
        if self.on_sleep is not None:
            self.on_sleep(self.sleeps)


class _FlakyLoop:
    """最小假引擎（轮粒度）：前 `fails_left` 次 `run_one_round` 抛普通异常（= 调度器级
    5 连败停腿的形状），并在失败时置**引擎级** `_leg_abort`（`RemoteFailPolicy` 写判决，
    宿主置停腿标记的形状）——复活卫生（W3）的断言对象。

    ★ 陈旧死腿判决的形状按真实 `step_ppo` 建模：`_leg_abort` 还在 ⇒ 本轮**立刻失败**
    （`loop_round_steps.py:398-401` 的 finish(ROUND_STOP) / raise 路径）。没有这条，
    假引擎会「不管死腿照跑」，W3 的用例就抓不住「不清 `_leg_abort` ⇒ 复活立再死」。
    """

    instances: list[_FlakyLoop] = []
    fails_left = 0
    #: 成功跑满多少轮后自中断（测试用它收尾——成功轮不打瞌睡，钩子拦不住）。
    succeed_cap = 3

    def __init__(self, args: Any, backend: Any, bun: str, update_kwargs: Any) -> None:
        self.args = args
        self.setups = 0
        self.finishes: list[int] = []
        self.rounds: list[int] = []
        self.leg_abort = False
        self.remote_failures = 0
        self._consec_fail = 0
        _FlakyLoop.instances.append(self)

    @property
    def leg_aborted(self) -> bool:
        """死腿判决的公开读数：`_leg_abort` 私有（`revive_hygiene` 按槽位清它），读数走这里。"""
        return self.leg_abort

    def _setup(self) -> None:
        self.setups += 1

    def reset_remote_fail(self) -> None:
        self.remote_failures = 0

    def release_torch(self) -> None:
        pass

    def finish_course(self, it: int, *, drain: bool = True, block: bool = True) -> None:
        self.finishes.append(int(it))

    def run_one_round(self, it: int) -> Any:
        if not str(getattr(self.args, "traj", "")).endswith("bad"):
            return loop_core.RoundOutcome(loop_core.ROUND_NEXT, int(it))
        if _FlakyLoop.fails_left > 0:
            # 原始 5 连败（调度器级停腿的成因）：每次失败都把死腿判决留在引擎上。
            _FlakyLoop.fails_left -= 1
            self.leg_abort = True
            self.remote_failures = 3
            self._consec_fail += 1
            raise RuntimeError("boom: 远端不可用（调度器级 5 连败形状）")
        if self.leg_abort:
            # 5 连败已判死腿，而判决**没被清**（未过复活卫生）——与真实 step_ppo 同形：
            # 复活后的每一轮都立刻失败（立再死）。
            self._consec_fail += 1
            raise RuntimeError("leg ABORTED（陈旧判决，未过复活卫生）")
        self.rounds.append(int(it))
        if len(self.rounds) >= _FlakyLoop.succeed_cap:
            raise KeyboardInterrupt
        return loop_core.RoundOutcome(loop_core.ROUND_NEXT, int(it))


@pytest.fixture(autouse=True)
def _isolate(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Any:
    """控制面/引擎/账本全部替身；控制文件重定向进 tmp（不碰操作员的活状态）。"""
    monkeypatch.setenv("NN_LOOP_CONTROL", str(tmp_path / "loop-control.json"))
    monkeypatch.setenv("NN_LOOP_CONTROL_APPLIED", str(tmp_path / "loop-control.applied.json"))
    _set(monkeypatch, loop_core, TrainingLoop=_FlakyLoop)
    _set(monkeypatch, loop_plan, load_ledger=lambda *a, **k: _Ledger())
    _set(monkeypatch, train_ledger, load_ledger=lambda *a, **k: _Ledger())
    _FlakyLoop.instances.clear()
    _FlakyLoop.fails_left = 0
    _FlakyLoop.succeed_cap = 3
    loop_serve.close_course_sinks()
    yield
    _FlakyLoop.instances.clear()
    loop_serve.close_course_sinks()


def _enable(root: Path, course: str) -> Path:
    """代操作员按下「开课」：写账本 + 开课标记（发现模式的课程表判据）。"""
    d = root / course
    d.mkdir(parents=True, exist_ok=True)
    (d / "training_log.jsonl").write_text("", encoding="utf-8")
    marker = d / COURSE_ENABLE_MARKER
    marker.write_text("", encoding="utf-8")
    return marker


def _runtime(root: Path, course: str, *, iters: int = 100) -> CourseRuntime:
    return CourseRuntime(
        course=course,
        args=SimpleNamespace(
            mode="per-tick",
            traj=str(root / course),
            # 复活后要能连续跑几轮（预算别提前耗尽；`iters` 由 planner 的判据读）。
            iters=iters,
            out_log="",
            remote_hub_url="",
            remote_token="",
            force=False,
        ),
    )


def _fake_open(root: Path, *, iters: int = 100) -> tuple[Any, list[str]]:
    calls: list[str] = []

    def _open(course: str, **kw: Any) -> CourseRuntime:
        calls.append(course)
        return _runtime(root, course, iters=iters)

    return _open, calls


def _serve_until_interrupt(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    courses: list[str],
    hook: Any,
) -> Any:
    _set(monkeypatch, loop_serve, enabled_courses=lambda root: list(courses))
    clock = _Clock()
    clock.on_sleep = hook
    return serve(
        ServeSpec(
            courses=None,
            prepare=False,
            bun="bun",
            traj_root=str(tmp_path),
            now=clock.now,
            sleep=clock.sleep,
            step_mode=False,
        )
    )


def _curricula(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    curricula = tmp_path / "curricula"
    curricula.mkdir()
    (curricula / "bad.jsonc").write_text("{}\n", encoding="utf-8")
    _set(monkeypatch, loop_serve, CURRICULA_DIR=curricula)
    return curricula


def _post_abort_idle_hook(*, on_first_idle: Any = None, stop_after_idle: int = 6) -> Any:
    """停腿后的空转拍钩子：`fails_left` 归零 = 5 连败已把课停腿。

    第一个空转拍可执行 `on_first_idle`（复活触发）；其后 `stop_after_idle` 拍内自中断
    （给「没触发/复活失败」的场景收尾——复活成功后成功轮不打瞌睡，钩子不再被调到，
    由假引擎的 `succeed_cap` 兜底中断）。
    """
    state = {"idle": 0}

    def hook(_n: int) -> None:
        if _FlakyLoop.fails_left > 0:
            return
        state["idle"] += 1
        if state["idle"] == 1 and on_first_idle is not None:
            on_first_idle()
        if state["idle"] >= stop_after_idle:
            raise KeyboardInterrupt

    return hook


# ─────────────────── W1/W2：停腿的记账形状（无敌意触发） ───────────────────


def test_aborted_course_gets_no_course_finish_but_records_skip(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """W1/W2：停腿**不写收官副作用**（不调 `finish_course`），但要记跳过判据（kind=step）。"""
    _curricula(tmp_path, monkeypatch)
    open_course, _calls = _fake_open(tmp_path)
    _set(monkeypatch, loop_serve, open_course=open_course)
    _enable(tmp_path, "bad")
    _FlakyLoop.fails_left = 5

    rep = _serve_until_interrupt(
        tmp_path, monkeypatch, courses=["bad"], hook=_post_abort_idle_hook()
    )

    assert rep.courses["bad"]["state"] == "aborted"
    # W2：停腿被记成一次「可复活的跳过」（判据 = 课程文件/开课标记/账本）。
    assert sorted(rep.skipped) == ["bad"] and sorted(rep.skipped_at) == ["bad"]
    assert rep.skipped_at["bad"]["kind"] == loop_serve.SKIP_KIND_STEP
    # W1/I-3：停腿课不得写假收官（`finish_course` 一次都没被调）。
    assert _FlakyLoop.instances[-1].finishes == []
    assert rep.courses["bad"]["rounds_done"] == 0


# ─────────────────── W1：停课再开课 ⇒ reopened_parked 复活 ───────────────────


def test_aborted_course_revives_on_marker_bump(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """W1：停腿课后「停课再开课」（标记 mtime 变新）⇒ 自动复活且**连续两轮仍活**。

    W3 的判别式：没有复活卫生时 `_leg_abort` 不清 ⇒ 复活后每一轮都立刻失败（立再死），
    `rounds_done` 永远到不了 2。
    """
    _curricula(tmp_path, monkeypatch)
    open_course, _calls = _fake_open(tmp_path)
    _set(monkeypatch, loop_serve, open_course=open_course)
    marker = _enable(tmp_path, "bad")
    _FlakyLoop.fails_left = 5

    def bump() -> None:
        st = marker.stat()
        os.utime(marker, ns=(st.st_atime_ns + 10**9, st.st_mtime_ns + 10**9))

    rep = _serve_until_interrupt(
        tmp_path,
        monkeypatch,
        courses=["bad"],
        hook=_post_abort_idle_hook(on_first_idle=bump),
    )

    assert rep.courses["bad"]["state"] in ("ready", "running")
    assert rep.courses["bad"]["rounds_done"] >= 2  # ★ W3：复活后真的续跑（不是立再死）
    assert _FlakyLoop.instances[-1].leg_aborted is False  # ★ W3：判决态已清零
    assert _FlakyLoop.instances[-1].finishes == []  # 不是「一轮假收官」
    assert not rep.skipped and not rep.skipped_at  # 复活成功即摘名


# ─────────────────── W2/W3/W5：改课程文件 ⇒ reopenable_skipped 复活 ───────────────────


def test_aborted_course_revives_via_skipped_channel(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """W2：停腿课「改一次课程文件」（`SKIP_KIND_STEP` 判据变）⇒ 走 `revive_aborted`
    复用原 runtime/引擎续跑（不重走 `open_course`、不重建引擎——C-0 前科）。"""
    curricula = _curricula(tmp_path, monkeypatch)
    open_course, calls = _fake_open(tmp_path)
    _set(monkeypatch, loop_serve, open_course=open_course)
    _enable(tmp_path, "bad")
    _FlakyLoop.fails_left = 5

    def fix() -> None:
        (curricula / "bad.jsonc").write_text('{"fixed": true}\n', encoding="utf-8")

    rep = _serve_until_interrupt(
        tmp_path,
        monkeypatch,
        courses=["bad"],
        hook=_post_abort_idle_hook(on_first_idle=fix),
    )

    assert rep.courses["bad"]["state"] in ("ready", "running")
    assert rep.courses["bad"]["rounds_done"] >= 2  # ★ 复活后连续两轮仍活（W3）
    assert calls == ["bad"]  # 没重走 open_course（课已开、只是被停腿）
    assert len(_FlakyLoop.instances) == 1  # 没重建引擎（热复用）
    assert _FlakyLoop.instances[-1].leg_aborted is False


# ─────────────────── W6：复活后跑满 ⇒ 收官副作用（drain）必须还在 ───────────────────


def test_revived_course_still_gets_finish_course_at_the_end(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """★ 2026-11-18（g6-speed-a1 it30 事故）：停腿→复活→真跑满，`finish_course` 必须还会跑。

    现场：三条 g6-speed 腿 19:44 同时 `aborted ppo 连续失败 5 次`（远端 replay 转换器炸），
    19:45–20:13 全部经本通道复活并跑到声明的 iters（账本里 it30 的 iteration 行都在），
    但**一条 `run_complete` 都没有**，日志里 `[eval] drain:` 零命中 ⇒ it30 的末点评估没人派，
    只能手点 evalA 补（a1 的 it10/it20 是自动跑出来的，唯独末点丢了）。

    根因：停腿时 `_settle_rounds` 把课记进 `done_hooked`（「本状态已处理过」），复活只清了
    引擎判决态（`revive_hygiene`），**没从 `done_hooked` 摘名** ⇒ 复活后真跑满时被当成
    「已处理过」跳过 ⇒ 收官 drain（末点 eval）与 `run_complete` 一起静默丢失。
    「收官后被重开」那条通道一直有 `done_hooked.discard`（W4），本通道漏了这一行。

    判据用 `finishes == [2]`：预算 2 轮，复活后跑满 it1–it2 ⇒ 收官副作用收到的指针 = it2。
    """
    curricula = _curricula(tmp_path, monkeypatch)
    open_course, _calls = _fake_open(tmp_path, iters=2)
    _set(monkeypatch, loop_serve, open_course=open_course)
    _enable(tmp_path, "bad")
    _FlakyLoop.fails_left = 5
    _FlakyLoop.succeed_cap = 5  # 两轮跑不满 5 次成功：让课真的走到预算尽头（队列 DONE）

    def fix() -> None:
        (curricula / "bad.jsonc").write_text('{"fixed": true}\n', encoding="utf-8")

    rep = _serve_until_interrupt(
        tmp_path,
        monkeypatch,
        courses=["bad"],
        hook=_post_abort_idle_hook(on_first_idle=fix, stop_after_idle=8),
    )

    assert rep.courses["bad"]["rounds_done"] == 2  # 复活后真的跑满了预算
    assert _FlakyLoop.instances[-1].finishes == [2], (
        "复活过的课跑满时必须照样收官（finish_course → 收官 eval drain）——"
        "`done_hooked` 里的旧名要在复活时摘掉"
    )


# ─────────────────── W4：同拍只复活一次（不双入队） ───────────────────


def test_stop_start_revives_once_not_twice(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """W4：同一「停→开」同时命中两条通道的判据 ⇒ 必须只复活一次。

    `reopened_parked` 复活成功后从 `skipped_at` 摘名 ⇒ 紧接着的 `reopenable_skipped`
    不再命中（否则会对同一 trigger 再 `_enqueue` 一次 = 双入队/双日志）。
    """
    _curricula(tmp_path, monkeypatch)
    open_course, _calls = _fake_open(tmp_path)
    _set(monkeypatch, loop_serve, open_course=open_course)
    marker = _enable(tmp_path, "bad")
    _FlakyLoop.fails_left = 5

    revive_calls: list[str] = []
    orig_revive = loop_serve.revive_aborted

    def spy(*args: Any, **kw: Any) -> Any:
        revive_calls.append(str(args[3]))
        return orig_revive(*args, **kw)

    _set(monkeypatch, loop_serve, revive_aborted=spy)

    def bump() -> None:
        st = marker.stat()
        os.utime(marker, ns=(st.st_atime_ns + 10**9, st.st_mtime_ns + 10**9))

    rep = _serve_until_interrupt(
        tmp_path,
        monkeypatch,
        courses=["bad"],
        hook=_post_abort_idle_hook(on_first_idle=bump),
    )

    assert rep.courses["bad"]["rounds_done"] >= 2  # 复活发生了（走 reopened_parked）
    assert revive_calls == []  # ★ W4：第二条通道没有被二次触发


# ─────────────────── I-2：判据没变 ⇒ 不复活、不刷日志 ───────────────────


def test_aborted_course_not_revived_when_fingerprint_unchanged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """I-2 回归防线：盘上事实没变 ⇒ 不复活（停腿 `state` 保持 aborted、零轮推进）。"""
    _curricula(tmp_path, monkeypatch)
    open_course, _calls = _fake_open(tmp_path)
    _set(monkeypatch, loop_serve, open_course=open_course)
    _enable(tmp_path, "bad")
    _FlakyLoop.fails_left = 5

    rep = _serve_until_interrupt(
        tmp_path, monkeypatch, courses=["bad"], hook=_post_abort_idle_hook()
    )

    assert rep.courses["bad"]["state"] == "aborted"
    assert rep.courses["bad"]["rounds_done"] == 0
    assert _FlakyLoop.instances[-1].finishes == []


# ─────────────────── W5 / W3：纯函数面 ───────────────────


def test_step_fingerprint_tracks_ledger_mtime(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """W5：`SKIP_KIND_STEP` 的判据含**账本 mtime**——「人作废/重发 job」改的就是它。"""
    _set(monkeypatch, loop_serve, CURRICULA_DIR=tmp_path / "curricula")
    (tmp_path / "curricula").mkdir()
    traj = tmp_path / "c-step"
    traj.mkdir()
    ledger = traj / "training_log.jsonl"
    ledger.write_text("", encoding="utf-8")
    rec = {
        "c-step": {
            "kind": loop_serve.SKIP_KIND_STEP,
            "fp": loop_serve._skip_fingerprint("c-step", loop_serve.SKIP_KIND_STEP, tmp_path),
        }
    }
    assert loop_serve.reopenable_skipped(rec, tmp_path) == []
    st = ledger.stat()
    os.utime(ledger, ns=(st.st_atime_ns + 10**9, st.st_mtime_ns + 10**9))
    assert loop_serve.reopenable_skipped(rec, tmp_path) == ["c-step"]


def test_revive_hygiene_clears_leg_state_and_only_this_course_context() -> None:
    """W3 纯函数面：清 `_leg_abort`/`_consec_fail`、复位失败策略、只 pop 本课 ctx、空件不炸。

    ★ 2026-10-15（y5-term 假收官事故）：**`runner.finished` 也清**。它原先刻意留着（"真硬边界/
    预算的语义"），代价是「收官 → 停课 → 开课」这条最自然的续跑通道**假收官**：热复用的 runner
    还带着上次的 `finished=True` ⇒ `planner` 第一行就 `return []`（**无日志、无判决、无原因**）
    ⇒ 队列 DONE ⇒ `_settle_rounds` 再走一遍收官副作用（`run_complete` 横幅「正常收官」+ 停车）。
    现场：`tmp/y5-term` 17:13 因 max_hours 收官（真判决）→ 17:17:53 停止→开课 → 17:18:40 正常跑完
    it239 → 队列一空 ⇒ 17:21:00 又收官一次；只有**重启 trainer** 才恢复。
    清它是安全的：`finished` 是内存加速器，盘上预算（`budget_exhausted`）与账本（`iteration_recorded`）
    都能重算 —— 真跑满的课清掉后第一次问 planner 立刻再置 True，只是白问一拍。
    """
    # 这里**只能**裸读三个槽位（G5 第十五批认定，不是欠账）：
    #  ① 本模块有 autouse fixture 把 `loop_core.TrainingLoop` 整体换成 `_FlakyLoop` ⇒ 真实例
    #     在这个文件里拿不到；失败策略则用真 `RemoteFailPolicy` 接到最小宿主上；
    #  ② `revive_hygiene` 是纯函数，它清的**就是这三个名字**（`hasattr` + `setattr` 的键）
    #     —— 名字本身即契约，换读数反而把「到底清了哪几个键」藏起来。
    from trainer.loop_remote_fail import RemoteFailPolicy

    class _ReviveEngine:
        def __init__(self) -> None:
            self.leg_abort = True
            self._consec_fail = 5
            self.policy = RemoteFailPolicy(self)
            self.policy.bump_remote_fail(0, "seed one")
            self.policy.bump_remote_fail(0, "seed two")

        @property
        def jsonl_path(self) -> Path:
            return Path("unused.jsonl")

        def abort_leg(self) -> None:
            self.leg_abort = True

        def reset_remote_fail(self) -> None:
            self.policy.reset()

    engine = _ReviveEngine()
    assert engine.policy.state().consecutive_failures == 2
    runner = SimpleNamespace(
        contexts={"bad": object(), "other": object()}, finished=True, finish_reason="硬边界停车"
    )
    rt: Any = SimpleNamespace(course="bad", engine=engine, runner=runner)

    loop_serve.revive_hygiene(rt)

    assert engine.leg_abort is False
    assert engine.policy.state().consecutive_failures == 0
    assert engine.policy.state().leg_aborted is False
    assert engine._consec_fail == 0
    assert sorted(runner.contexts) == ["other"]  # 只 pop 本课 ctx；别的课不动
    assert runner.finished is False  # ★ 2026-10-15：重开 = 人的续跑意图，收工态必须清
    assert runner.finish_reason == ""
    # 空件（引擎还没建 / 无 runner / rt 缺失）不得炸。
    loop_serve.revive_hygiene(None)
    empty_rt: Any = SimpleNamespace(course="c", engine=None, runner=None)
    loop_serve.revive_hygiene(empty_rt)
    cold_rt: Any = SimpleNamespace(course="c", engine=object(), runner=None)
    loop_serve.revive_hygiene(cold_rt)


def test_revive_hygiene_makes_the_reopened_course_actually_work_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """★ 2026-10-15（y5-term 假收官事故）：卫生之后，**同一个 runner** 真的还能派活。

    这是上面那条纯函数断言的**行为面**：`LoopRunner.planner` 的第一行是
    `if self.finished: return []` ⇒ 假收官的全部机理就在那一行（静默、无原因、无判决）。
    """
    from trainer.loop_runner import LoopRunner
    from worker.loop_scheduler import CourseQueue
    from worker.loop_tasks import RoundFacts, round_tasks

    _set(monkeypatch, train_ledger, load_ledger=lambda *_a, **_k: _Ledger(next_it=10))
    runner = LoopRunner(
        loop=SimpleNamespace(args=SimpleNamespace(traj=str(tmp_path))),
        course="c",
        iters=500,
        step_mode=True,
        facts_fn=lambda c, it: RoundFacts(it=it),
    )
    runner.finished = True
    runner.finish_reason = "硬边界停车（门/熔断/止损/预算）"
    rt: Any = SimpleNamespace(course="c", engine=SimpleNamespace(), runner=runner)
    queue = CourseQueue(course="c", next_it=10)

    assert runner.planner("c", 10, queue) == []  # 收工态：一条待办都不派（假收官的入口）

    loop_serve.revive_hygiene(rt)

    tasks = runner.planner("c", 10, queue)
    assert len(tasks) == len(round_tasks("c", 10)) > 0, "重开后的课必须真的还能干活"
