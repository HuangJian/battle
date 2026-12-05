"""option-low G3 门禁异步化（2026-12-02）。

**事故**：门禁原来在 `step_eval_join` 里同步跑完（cluster 300s），而它排在「本轮 PPO 完成」
与「下一轮 rollout 开始」之间 ⇒ 下一轮 rollout 被硬推后 300s（现场：11:06:59–11:11:58
lr3e5 gate、11:12:02–11:17:16 wall10 gate，it4 到 11:17:17 才开轮）。A 层 eval 的
「rollout 绝对优先」机制只包住采集段，管不到这里。

这里钉五件事（第 5 条 = 2026-12-02 it15 事故）：
  1. `_option_low_eval_join` **立刻返回**，慢门禁留在后台（用「后台已开跑、且尚未结束」
     证明没有同步等，不拿耗时当判据）；
  2. 无 free 槽 ⇒ `GateDeferredError` ⇒ **不 fallback 本机**（等下一轮）；
  3. 收割时落 `eval_log.jsonl` 并更新 streak；
  4. 上一轮 job 还在跑 ⇒ 本轮不重复提交；
  5. **数据面与轮次无关**：门禁跑完当拍由后台线程自己写 `eval_log`，不等 `eval_join`。
     `ppo` 排在 `eval_join` 之前，云机零 worker 时本轮永远走不到第 ⑨ 步（现场 it16 自
     13:22 pending 到 16:31，it15 两腿的读数在内存里饿了 3h，重启即蒸发）。

注入方式：`ol_gate_cluster` / `ol_gate_local` 是 RoundSteps 的公开缝（生产 = 模块函数），
测试直接赋实例属性，不 monkeypatch 模块名。
"""

from __future__ import annotations

import json
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import trainer.loop_round_steps as steps
from worker.option_low_gate import GateDeferredError, GateOutcome


class _Fake(steps.RoundSteps):
    """只带门禁会读到的字段的最小宿主（继承 RoundSteps 让类型与真实接收者一致）。"""

    def __init__(self, tmp_path: Path) -> None:
        self.args = SimpleNamespace(
            out=str(tmp_path / "weights.json"),
            option_weights=str(tmp_path / "opt.json"),
            level="classic35",
            mode="option-low",
        )
        (tmp_path / "weights.json").write_bytes(b"{}")
        (tmp_path / "opt.json").write_bytes(b"{}")
        self.bun = "bun"
        # 宿主的**公开**读数（RoundSteps 不碰私有槽；替身不再镜像 `_traj_root` / `_course_fp`）。
        self.traj_root = tmp_path / "traj"
        self.course_fp = "f" * 64

    def iter_ledger(self):
        return SimpleNamespace(agg={"entropy": 0.031})

    def _gate_level_facts(self, level_path: Path, it: int):
        return (('{"name":"s"}',) * 35, "hard", 36000, 3, 0)

    def _gate_weight_bytes(self, weights: Path, option_weights: str, it: int):
        return (b"{}", "a" * 64, b"{}", "b" * 64)

    def _evalboard_idle(self, *_a, **_k) -> None:
        return None


def _ctx(it: int = 3):
    return SimpleNamespace(it=it, dist_cfg={})


def _outcome(it: int = 3, *, lcb_pp: float = -9.27) -> GateOutcome:
    return GateOutcome(
        it=it,
        kind="sentinel",
        games=140,
        low_wins=83,
        low_win_rate=83 / 140,
        exec_win_rate=81 / 140,
        delta_pp=1.43,
        lcb_pp=lcb_pp,
        mcnemar_p=0.89,
        sec=12.0,
        wver="c" * 64,
        game_rows=(),
    )


def _wait_idle(fake: _Fake) -> None:
    deadline = time.monotonic() + 5.0
    while fake.ol_gate_busy() and time.monotonic() < deadline:
        time.sleep(0.01)  # sleep-ok: 轮询步长（等的是 ol_gate_busy 谓词，兜底只挡挂起）


def test_submit_returns_before_gate_finishes(tmp_path: Path) -> None:
    fake = _Fake(tmp_path)
    started = threading.Event()
    release = threading.Event()

    def slow(_spec) -> GateOutcome:
        started.set()
        release.wait(5.0)
        return _outcome()

    fake.ol_gate_cluster = slow
    fake._option_low_eval_join(_ctx())
    # 返回时后台已开跑、且还没结束 ⇒ 提交没有同步等门禁（不依赖机器速度）。
    assert started.is_set() or started.wait(1.0), "后台线程没起来"
    assert fake.ol_gate_busy(), "提交返回时门禁应当仍在后台跑"
    assert not release.is_set()
    release.set()
    _wait_idle(fake)
    fake._ol_gate_harvest()
    assert not fake.ol_gate_busy()


def test_no_free_slots_defers_without_local_fallback(tmp_path: Path) -> None:
    fake = _Fake(tmp_path)
    local_calls: list[object] = []

    def defer(_spec) -> GateOutcome:
        raise GateDeferredError("no free eval slots")

    def local(spec):
        local_calls.append(spec)
        return _outcome()

    fake.ol_gate_cluster = defer
    fake.ol_gate_local = local
    fake._option_low_eval_join(_ctx())
    _wait_idle(fake)
    fake._ol_gate_harvest()
    assert local_calls == [], "无槽时必须等下一轮，不许 fallback 本机（会与 rollout 抢 CPU）"
    assert not fake.ol_gate_busy()
    log_path = fake.traj_root / "eval_log.jsonl"
    assert not log_path.exists(), "defer 轮不许落账（没有读数可判）"


def test_harvest_writes_summary_and_updates_streak(tmp_path: Path) -> None:
    fake = _Fake(tmp_path)
    fake.ol_gate_cluster = lambda _spec: _outcome()
    fake._option_low_eval_join(_ctx())
    _wait_idle(fake)
    fake._ol_gate_harvest()

    log_path = fake.traj_root / "eval_log.jsonl"
    rows = [json.loads(x) for x in log_path.read_text(encoding="utf-8").splitlines() if x]
    assert rows and rows[-1]["event"] == "eval_summary"
    assert rows[-1]["gate"] == "G3-option-low"
    assert rows[-1]["iter"] == 3
    assert rows[-1]["entropy"] == 0.031, "entropy 必须用提交时抓的值（收割时账已翻页）"
    # 一行 summary / 一局一行：重复收割不许重复落账。
    assert sum(1 for r in rows if r["event"] == "eval_summary") == 1


def test_second_submit_is_skipped_while_previous_running(tmp_path: Path) -> None:
    fake = _Fake(tmp_path)
    release = threading.Event()
    calls: list[int] = []

    def slow(spec) -> GateOutcome:
        calls.append(spec.it)
        release.wait(5.0)
        return _outcome(spec.it)

    fake.ol_gate_cluster = slow
    fake._option_low_eval_join(_ctx(3))
    fake._option_low_eval_join(_ctx(4))
    assert calls == [3], "上一轮门禁在跑时本轮不许重复提交"
    release.set()
    _wait_idle(fake)


def test_harvest_runs_on_non_eval_round(tmp_path: Path) -> None:
    """收割不许绑在评估点上（2026-12-02：gate 跑完要等 1–2 轮才落账，白滞 20 分钟）。"""
    fake = _Fake(tmp_path)
    fake.ol_gate_cluster = lambda _spec: _outcome(3)
    fake._option_low_eval_join(_ctx(3))
    _wait_idle(fake)
    # it4 不是评估点：旧实现整段跳过，读数留在后台 job 里等 it6。
    fake.step_eval_join(cast(Any, SimpleNamespace(it=4, eval_on_round=False, dist_cfg={})))
    log_path = fake.traj_root / "eval_log.jsonl"
    assert log_path.is_file(), "非评估点也必须收割已完成的 gate"
    rows = [json.loads(x) for x in log_path.read_text(encoding="utf-8").splitlines() if x]
    assert rows[-1]["event"] == "eval_summary" and rows[-1]["iter"] == 3
    assert not fake.ol_gate_busy(), "收割后必须释放 job（否则下一评估点永远 busy）"


def test_gate_books_without_any_round_step(tmp_path: Path) -> None:
    """eval 与「其它 it 的 ppo」互不阻塞：门禁跑完当拍就落账，不等任何步骤。

    2026-12-02 it15 事故：`ppo` 在 `ROUND_TASKS` 里排在 `eval_join` 之前，云机零 worker 时
    本轮永远走不到第 ⑨ 步 —— 两腿 13:33/13:36 就跑完的读数一直躺在 `job.outcome` 里，
    16:31 重启即蒸发，`eval_log.jsonl` 里永远没有 it15。数据面必须由后台线程自己写。
    """
    fake = _Fake(tmp_path)
    fake.ol_gate_cluster = lambda _spec: _outcome(15)
    fake._option_low_eval_join(_ctx(15))
    _wait_idle(fake)

    log_path = fake.traj_root / "eval_log.jsonl"
    assert log_path.is_file(), "门禁跑完必须自己落账（不许等轮次走到 eval_join）"
    rows = [json.loads(x) for x in log_path.read_text(encoding="utf-8").splitlines() if x]
    assert rows[-1]["event"] == "eval_summary" and rows[-1]["iter"] == 15
    assert not fake.ol_gate_busy()

    # 轮次再来收割（控制面）也不许重复落账——数据面幂等。
    fake._ol_gate_harvest()
    rows2 = [json.loads(x) for x in log_path.read_text(encoding="utf-8").splitlines() if x]
    assert len(rows2) == len(rows), "重复收割不许重复写 eval_log"


def test_book_failure_falls_back_to_harvest(tmp_path: Path) -> None:
    """线程落账失败（盘满/权限）⇒ 主线程收割兜底补写，读数不许丢。

    用「`eval_log.jsonl` 被一个同名目录占住」制造写入失败（`IsADirectoryError ⊂ OSError`），
    不引入任何白盒注入。
    """
    fake = _Fake(tmp_path)
    log_path = fake.traj_root / "eval_log.jsonl"
    log_path.mkdir(parents=True)  # 目录占位 ⇒ 追加写必失败
    fake.ol_gate_cluster = lambda _spec: _outcome(3)
    fake._option_low_eval_join(_ctx(3))
    _wait_idle(fake)

    assert log_path.is_dir(), "前提：线程那次写必须失败（否则测不到兜底）"

    log_path.rmdir()
    fake.step_eval_join(cast(Any, SimpleNamespace(it=4, eval_on_round=False, dist_cfg={})))
    assert log_path.is_file(), "线程写失败时主线程必须兜底补账"
    rows = [json.loads(x) for x in log_path.read_text(encoding="utf-8").splitlines() if x]
    assert rows[-1]["event"] == "eval_summary" and rows[-1]["iter"] == 3
