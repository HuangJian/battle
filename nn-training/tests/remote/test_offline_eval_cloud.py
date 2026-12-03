"""tests/remote/test_offline_eval_cloud.py —— 云机 A 层评估（`remote/offline_eval.py`）与断点续跑锚点。

用户指令（2026-09-22）三条，本文件各钉一半：

  1. 「battle.offline.ipynb 增加配置项支持是否在云机跑 eval」+「A 层同口径（每 eval_every 轮）」
     ⇒ 语料/行 schema/`wver` 定义都必须与 in-loop **逐位同源**（不是「差不多」）：
     本文件用 in-loop 的同一批纯函数对照（`a_eval_seed_list` / `eval_row` /
     `settle_eval_summary`），并断言账本可配对。
  2. 「云机跑 in-loop eval 时，要像 trainer 一样与下一轮 PPO 并行执行」
     ⇒ `CloudEvalRunner.submit` 必须**立刻返回**（后台线程跑局）、同一时刻只评一轮、
     段末 `drain` 有界收线。这是本文件最要紧的一条：`test_submit_does_not_block_ppo`
     量的是「提交耗时」，一旦哪天有人把它改回同步，这个用例立刻红。
  3. 「再领任务时应传递权重/opt/指标给云机」⇒ hub 递回的锚点由
     `remote.run_loop.apply_resume_overlay` 采纳进产物目录（同轮齐全才认；更旧/指纹不符忽略）。

配合文件：`tests/hub/test_offline_resume_anchor.py`（hub 侧的选轮 + 端点）。
"""

from __future__ import annotations

import json
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import common.platform_utils as pu
from common import game_watch
from common.platform_utils import cpu_worker_slots
from common.protocol import UnreapableChildError
from remote import offline_eval
from remote.artifacts import ArtifactStore, sha256_bytes, sha256_file
from remote.deliver_spec import OfflineDelivererSpec
from remote.deliver_wire import EVAL_ROWS_HARD
from remote.offline_deliver import OfflineDeliverer
from remote.offline_eval import (
    CLOUD_NODE,
    CloudEvalRunner,
    CloudEvalSpec,
    eval_pairs,
    eval_plan_of,
    run_cloud_eval,
)
from worker import serve_pool
from worker.eval_local import a_eval_seed_list


@pytest.fixture(autouse=True)
def _no_serve_pool(monkeypatch: pytest.MonkeyPatch) -> None:
    """本文件的用例都把 `run_local_eval_game` 换成了假执行器 ⇒ **谢绝建池**。

    池由 `run_cloud_eval` 建（真进程），而这一层的关切是「语料/落账/收线」，不是执行面；
    不关的话每个用例会起几个真 bun 进程去跑一个假导出器。**池接线本身**由
    `tests/remote/test_offline_eval_pool.py` 专门验（那里用假池，不起进程）。
    """
    monkeypatch.setenv(serve_pool.ENV_SWITCH, "0")


def _quiet(_msg: str) -> None:
    pass


def _logs() -> tuple[list[str], Callable[[str], None]]:
    out: list[str] = []
    log: Callable[[str], None] = out.append
    return out, log


def _course(**over: object) -> SimpleNamespace:
    base: dict = {
        "eval_stages": "0-1",
        "eval_games_per_stage": 4,
        "eval_every": 2,
        "difficulty": "hard",
        "max_ticks": 900,
        "stage_ids": [0, 1],
        "player": SimpleNamespace(lives=1, level=None),
        "stage_json": lambda _s: None,
        "mode": "per-tick",
        "intent_target": "nearest",
    }
    base.update(over)
    return SimpleNamespace(**base)


# ─────────────────────────── 口径：与 in-loop 同源 ───────────────────────────



def _spec(it: int) -> CloudEvalSpec:
    """最小合法 spec（runner 的线程/收线用例只关心 `it`，plan 内容不参与）。"""
    return CloudEvalSpec(
        plan=eval_plan_of(_course()),
        it=int(it),
        weights_path=Path("w.json"),
        eval_jsonl=Path("eval.jsonl"),
        ts_root="ts",
        work_dir="work",
    )

def test_default_slots_is_the_same_formula_as_rollout(monkeypatch: pytest.MonkeyPatch) -> None:
    """缺省并发就是 rollout 的口径 `max(cores − 2, cores × 0.8)`——**不为 rollout 预留**。

    用户 2026-09-22 立口径（2026-10-03 校准预留 4 → 2；2026-10-04 校准 ≤4 核全给）：「rollout 和
    eval 是交替进行的，所以不应该为 eval 保留 CPU 核数，两者都使用同一口径；只要留两三个核给
    数据回传任务就够了」。老口径（先扣 `plan.workers` 再卡 64）在 96 核云机上只给 64 = 白扔三成。
    """
    # 核数的单一来源是 `common.platform_utils.effective_cores`（容器配额/亲和掩码 > os.cpu_count，
    # 见它那节的 224/96 事故）——所以这里 patch 它，而不是 `os.cpu_count`。
    # 4 核及以下全给（2026-10-04 用户校准：Colab TPU 配额 4 ⇒ 4，不再是 3）。
    for cores, want in ((96, 94), (40, 38), (24, 22), (16, 14), (8, 6), (5, 4), (4, 4), (1, 1)):
        monkeypatch.setattr(pu, "effective_cores", lambda c=cores: c)
        assert offline_eval.default_slots() == want, f"{cores} 核 → {want}"
        assert offline_eval.default_slots() == cpu_worker_slots(cores), "与 rollout 同一口径"
    monkeypatch.setattr(pu, "effective_cores", lambda: 1)
    assert offline_eval.default_slots() == 1, "读不到核数也要能跑"


def test_eval_plan_reads_the_course_and_gates_on_eval_every() -> None:
    plan = eval_plan_of(_course())
    assert plan.stages == (0, 1) and plan.n_seeds == 4 and plan.eval_every == 2
    assert plan.difficulty == "hard" and plan.max_ticks == 900 and plan.lives == 1
    assert plan.enabled
    assert [plan.due(it) for it in (0, 1, 2, 3, 4)] == [False, False, True, False, True]
    # 没配语料 = 不评（course 缺席同理）——静默「评了 0 局」比不评更坏
    assert not eval_plan_of(_course(eval_games_per_stage=0)).enabled
    assert not eval_plan_of(_course(eval_stages="", stage_ids=[])).enabled
    assert not eval_plan_of(None).enabled
    # `eval_stages` 空 = 与 in-loop 同义：评真实关（课程 stage_ids）
    assert eval_plan_of(_course(eval_stages="")).stages == (0, 1)


def test_eval_plan_applies_mode_default_when_games_key_is_silent() -> None:
    """P-A.3：课程没写 eval_games_per_stage 时按 mode 单一事实源补（intent=10）。

    云机只读课程对象（没有 `apply_course`），不补就会拿 `CourseConfig` 的 0 ⇒ 静默 disabled。
    显式写 0 仍然关——「没写」与「写了 0」必须可区分。
    """
    from biz.course_spec import CourseConfig

    silent = CourseConfig(mode="intent", eval_stages="0-1")
    assert "eval_games_per_stage" not in silent.model_fields_set
    plan = eval_plan_of(silent)
    assert plan.n_seeds == 10 and plan.enabled

    off = CourseConfig(mode="intent", eval_stages="0-1", eval_games_per_stage=0)
    assert not eval_plan_of(off).enabled


def test_eval_plan_marks_intent_courses_for_the_intent_executor() -> None:
    """intent 课要带执行器与 target 规则；per-tick 课逐字节保持旧口径。

    云机评估过去只认 per-tick（`export-eval-game --policy nn`）。intent 权重按 nn
    建学生模型会在 `src/nn/infer.ts` 的 `arch.kind !== 'student'` 处失败，而且
    `defense` 目标规则不传就等于评了另一个执行器（2026-11-30 审计）。
    """
    intent = eval_plan_of(_course(mode="intent", intent_target="defense"))
    assert intent.intent_mode is True
    assert intent.target_mode == "defense"
    plain = eval_plan_of(_course())
    assert plain.intent_mode is False
    assert plain.target_mode == ""


def test_run_cloud_eval_passes_intent_policy_and_target(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """云机逐局 spec 必须带上 intent 执行器与 target 规则（不是只改 plan 字段）。"""
    specs: list[Any] = []

    def fake_runner(spec, **_kw):
        specs.append(spec)
        Path(spec.out_dir).mkdir(parents=True, exist_ok=True)
        return {
            "win": True,
            "cleared": True,
            "outcome": "win",
            "kills": 0,
            "ticks": 10,
            "elapsedSec": 0.01,
            "stage": spec.stage,
            "seed": spec.seed,
        }

    monkeypatch.setattr(offline_eval, "run_local_eval_game", fake_runner)
    monkeypatch.setattr(offline_eval, "find_bun", lambda *_a, **_k: "bun")
    course = _course(
        mode="intent",
        intent_target="defense",
        eval_stages="2000",
        eval_games_per_stage=2,
        eval_every=1,
    )
    w = tmp_path / "intent-weights.json"
    w.write_text(json.dumps({"arch": {"kind": "intent", "intentDim": 6}}), encoding="utf-8")
    out = run_cloud_eval(
        CloudEvalSpec(
            plan=eval_plan_of(course),
            it=1,
            weights_path=w,
            eval_jsonl=tmp_path / "eval_log.jsonl",
            ts_root=_ts_root(tmp_path),
            work_dir=tmp_path / "work",
            course=course,
            bun="bun",
            slots=1,
            log=_quiet,
        )
    )
    assert out["ran"] and out["settled"] == 2
    assert len(specs) == 2
    assert {s.policy for s in specs} == {"hier-option"}
    assert {s.target_mode for s in specs} == {"defense"}


def test_eval_pairs_are_the_in_loop_corpus() -> None:
    """语料必须是 in-loop 的 `a_eval_seed_list`（固定池外、不轮换），且逐局同序。"""
    plan = eval_plan_of(_course(eval_stages="0-1", eval_games_per_stage=50))
    for it in (1, 2, 3, 4):
        want = [(s, sd) for s in (0, 1) for sd in a_eval_seed_list(it, 50)]
        assert eval_pairs(plan, it) == want
    # it 变化不改语料（日常档 50 配置 → 每关 100 局）：云机与 in-loop 同一口径
    p1, p2 = {sd for _, sd in eval_pairs(plan, 1)}, {sd for _, sd in eval_pairs(plan, 2)}
    assert p1 == p2
    assert len(p1) == 100, "n_seeds==50 ⇒ 日常档 100 局/关（与双轨总量持平）"


# ─────────────────────────── 逐局执行（含失败容忍 / 去重） ───────────────────────────


def _ts_root(tmp_path: Path) -> Path:
    ts = tmp_path / "ts"
    (ts / "tools" / "sim").mkdir(parents=True, exist_ok=True)
    (ts / "tools" / "sim" / "export-eval-game.ts").write_text("// fake\n", encoding="utf-8")
    return ts


def _weights(tmp_path: Path, blob: bytes = b'{"w":1}') -> Path:
    p = tmp_path / "weights.json"
    p.write_bytes(blob)
    return p


def test_run_cloud_eval_records_rows_and_settles_the_summary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[tuple[int, int]] = []

    def fake_runner(spec, **_kw):
        calls.append((spec.stage, spec.seed))
        assert spec.cwd == str(_ts_root(tmp_path)), "云机评估必须跑在 TS 树根上"
        Path(spec.out_dir).mkdir(parents=True, exist_ok=True)
        return {
            "win": spec.stage == 0,
            "cleared": True,
            "outcome": "win" if spec.stage == 0 else "loss",
            "kills": 2,
            "ticks": 100,
            "elapsedSec": 0.01,
            "stage": spec.stage,
            "seed": spec.seed,
        }

    monkeypatch.setattr(offline_eval, "run_local_eval_game", fake_runner)
    monkeypatch.setattr(offline_eval, "find_bun", lambda *_a, **_k: "bun")
    plan = eval_plan_of(_course(eval_stages="0-1", eval_games_per_stage=3, eval_every=1))
    eval_jsonl = tmp_path / "eval_log.jsonl"
    w = _weights(tmp_path)
    logs, log = _logs()
    out = run_cloud_eval(
        CloudEvalSpec(
            plan=plan,
            it=1,
            weights_path=w,
            eval_jsonl=eval_jsonl,
            ts_root=_ts_root(tmp_path),
            work_dir=tmp_path / "work",
            course=_course(eval_stages="0-1", eval_games_per_stage=3, eval_every=1),
            bun="bun",
            slots=4,
            log=log,
        )
    )
    assert out["ran"] and out["games"] == 6 and out["settled"] == 6 and out["failed"] == 0
    assert len(calls) == 6 and len(set(calls)) == 6
    key16 = sha256_file(w)[:16]
    rows = [json.loads(ln) for ln in eval_jsonl.read_text(encoding="utf-8").splitlines()]
    game_rows = [r for r in rows if r["event"] == "eval"]
    summary = [r for r in rows if r["event"] == "eval_summary"]
    assert len(game_rows) == 6 and len(summary) == 1
    assert {r["node"] for r in game_rows} == {CLOUD_NODE}
    assert {r["wver"] for r in game_rows} == {key16}, "wver 必须是权重字节的 sha256（与 in-loop 同定义）"
    assert summary[0]["games"] == 6 and summary[0]["wins"] == 3
    assert summary[0]["nodes"] == {CLOUD_NODE: 6}
    assert summary[0]["iter"] == 1 and summary[0]["wver"] == key16
    # 缺口细分（2026-10-08 plan/eval-baseline-undispatched §2 P0-2，评审 F2）：云机调用点
    # 是**位置参数**调用、不传新参 ⇒ 缺省形状必须自洽：云机没有「本机待办队列」这个概念，
    # `never_dispatched=0`、`lost` = 派出去没落盘、`carried` 只反映全集口径残留。
    assert summary[0]["never_dispatched"] == 0
    assert summary[0]["lost"] == 0 and summary[0]["carried"] == 0
    assert summary[0]["left_pending"] == 0 and summary[0]["close_reason"] is None

    # 幂等：同一 spec.wver 再来一次 ⇒ 一局不重跑（账本去重）
    again = run_cloud_eval(
        CloudEvalSpec(
            plan=plan,
            it=1,
            weights_path=w,
            eval_jsonl=eval_jsonl,
            ts_root=_ts_root(tmp_path),
            work_dir=tmp_path / "work",
            course=_course(eval_stages="0-1", eval_games_per_stage=3, eval_every=1),
            bun="bun",
            slots=4,
            log=log,
        )
    )
    assert again["games"] == 6 and again["settled"] == 0 and again["skipped"] == 6


def test_run_cloud_eval_survives_single_game_failures(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """单局失败只放弃那一局（响亮记一笔），其余照落账——评估是旁路，绝不拖垮训练。"""

    def flaky(spec, **_kw):
        if spec.stage == 1:
            raise RuntimeError("rc=1 (boom)")
        return {"win": True, "cleared": True, "outcome": "win", "elapsedSec": 0.01}

    monkeypatch.setattr(offline_eval, "run_local_eval_game", flaky)
    monkeypatch.setattr(offline_eval, "find_bun", lambda *_a, **_k: "bun")
    course = _course(eval_stages="0-1", eval_games_per_stage=2, eval_every=1)
    eval_jsonl = tmp_path / "eval_log.jsonl"
    logs, log = _logs()
    out = run_cloud_eval(
        CloudEvalSpec(
            plan=eval_plan_of(course),
            it=1,
            weights_path=_weights(tmp_path),
            eval_jsonl=eval_jsonl,
            ts_root=_ts_root(tmp_path),
            work_dir=tmp_path / "work",
            course=course,
            bun="bun",
            slots=3,
            log=log,
        )
    )
    assert out["failed"] == 2 and out["settled"] == 2
    assert any("失败" in m for m in logs)
    assert eval_jsonl.exists()
    # **内容面**的失败是这一轮该留的出路：它是确定的（同 argv 连跑 3 次都 rc≠0）⇒ 记成失败、
    # 整轮照常收尾，绝不该被「机器级停滞」的轮内重投当成可重试的机器问题反复重投。
    assert not any("整轮重投" in m for m in logs), logs


def test_run_cloud_eval_watchdog_caps_and_retries_in_place(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """单局看门狗（与 rollout 同一口径）：首次卡住 ⇒ 按 5s 杀、原地重跑（上限 ×4）。

    `game_timeout_sec=0`（= 没配）⇒ 首次 5s / 重试 20s；显式给了 120 ⇒ 每次都是 120。
    """
    timeouts: list[float] = []
    attempts: dict[tuple[int, int], int] = {}

    def flaky(spec, **_kw):
        timeouts.append(float(spec.timeout_sec))
        key = (spec.stage, spec.seed)
        attempts[key] = attempts.get(key, 0) + 1
        if attempts[key] == 1:  # 第一把卡死（被看门狗杀了）⇒ 原地重跑
            raise subprocess.TimeoutExpired(["bun", "export-eval-game.ts"], spec.timeout_sec)
        Path(spec.out_dir).mkdir(parents=True, exist_ok=True)
        return {"win": True, "cleared": True, "outcome": "win", "elapsedSec": 0.01}

    monkeypatch.setattr(offline_eval, "run_local_eval_game", flaky)
    monkeypatch.setattr(offline_eval, "find_bun", lambda *_a, **_k: "bun")
    course = _course(eval_stages="0", eval_games_per_stage=1, eval_every=1)
    logs, log = _logs()
    out = run_cloud_eval(
        CloudEvalSpec(
            plan=eval_plan_of(course),
            it=1,
            weights_path=_weights(tmp_path),
            eval_jsonl=tmp_path / "eval_log.jsonl",
            ts_root=_ts_root(tmp_path),
            work_dir=tmp_path / "work",
            course=course,
            bun="bun",
            slots=1,
            game_timeout_sec=0.0,
            log=log,
        )
    )
    assert out["settled"] == 1 and out["failed"] == 0, "重跑成功 ⇒ 这局算落账，不是失败"
    # 首次 = 兜底硬顶；重试 = ×RETRY_TIMEOUT_FACTOR（2026-10-26 硬顶 5→30 ⇒ 重试 20→120s。
    # 两个数都从常量拼，不再写死 —— 上次口径变更时这个 `20.0` 就是唯一的假红来源）。
    retry_cap = game_watch.DEFAULT_GAME_TIMEOUT_SEC * game_watch.RETRY_TIMEOUT_FACTOR
    assert timeouts == [game_watch.DEFAULT_GAME_TIMEOUT_SEC, retry_cap], timeouts
    assert any("单局重试 2/3" in m and f"本次上限 {retry_cap:g}s" in m for m in logs), logs
    assert any("单局耗时" in m for m in logs), logs
    rows = [json.loads(ln) for ln in (tmp_path / "eval_log.jsonl").read_text().splitlines()]
    assert next(r for r in rows if r["event"] == "eval")["wallSec"] is not None, "两腿同字段可比"

    # 显式给上限 ⇒ 每次尝试都用它（不对重试放大）
    timeouts.clear()
    attempts.clear()
    run_cloud_eval(
        CloudEvalSpec(
            plan=eval_plan_of(course),
            it=2,
            weights_path=_weights(tmp_path, b'{"w":2}'),
            eval_jsonl=tmp_path / "eval_log2.jsonl",
            ts_root=_ts_root(tmp_path),
            work_dir=tmp_path / "work2",
            course=course,
            bun="bun",
            slots=1,
            game_timeout_sec=120.0,
            log=log,
        )
    )
    # 2026-10-25：显式档的**重试**也放宽（`EXPLICIT_RETRY_FACTOR`）——一条卡住的评估局
    # 在云机 4 核上被同一个 120s 连杀三次，与 rollout 那条腿是同一个坑。
    assert timeouts == [120.0, 120.0 * game_watch.EXPLICIT_RETRY_FACTOR], timeouts


def test_unreapable_eval_game_is_resubmitted_in_round_never_failing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """★ eval 腿的**机器级停滞**（子进程 SIGKILL 之后收不了尸）也在**轮内重投**。

    与 rollout 腿同一口径（用户 2026-09-25）：不许睡、不许空转烧配额、不许把机器的问题
    记在内容头上（`report_job_failure` ⇒ hub 落终局 ⇒ 停腿 ⇒ 反过来把云机停掉）。四条一起钉：

      ① 整轮**不许出现失败记录**：这一局是机器卡住，不是内容错；
      ② **只补没评的局**：已落账的局一个字不重跑（不许空转烧配额）；
      ③ **不原地重跑**那一局（同一个 `eval-<it>-s<stage>-d<seed>/` 上可能还有活写者 ⇒
         半截/交错的 `_eval_report.json`）——重投前先把它的半截产出清掉；
      ④ 重投之后整轮**跑成**（summary 照落账），且走的是**轮内**（不消耗调用方的重试预算）。
    """
    calls: list[tuple[int, int]] = []
    course = _course(eval_stages="0-1", eval_games_per_stage=2, eval_every=1)
    plan = eval_plan_of(course)
    toy = eval_pairs(plan, 1)  # 语料里的一个真 (stage,seed)（种子是 860001+，不是 1）
    target = toy[-1]

    def flaky(spec, **_kw):
        calls.append((spec.stage, spec.seed))
        if (spec.stage, spec.seed) == target and calls.count(target) == 1:
            raise UnreapableChildError(
                f"eval 单局超时（5.0s > 硬顶 5s）：s{spec.stage}/d{spec.seed}；且 SIGKILL 之后 5s 内回收不了"
            )
        Path(spec.out_dir).mkdir(parents=True, exist_ok=True)
        return {
            "win": spec.stage == 0,
            "cleared": True,
            "outcome": "win" if spec.stage == 0 else "loss",
            "elapsedSec": 0.01,
            "stage": spec.stage,
            "seed": spec.seed,
        }

    monkeypatch.setattr(offline_eval, "run_local_eval_game", flaky)
    monkeypatch.setattr(offline_eval, "find_bun", lambda *_a, **_k: "bun")
    eval_jsonl = tmp_path / "eval_log.jsonl"
    logs, log = _logs()
    t0 = time.time()
    out = run_cloud_eval(
        CloudEvalSpec(
            plan=plan,
            it=1,
            weights_path=_weights(tmp_path),
            eval_jsonl=eval_jsonl,
            ts_root=_ts_root(tmp_path),
            work_dir=tmp_path / "work",
            course=course,
            bun="bun",
            slots=3,
            log=log,
        )
    )
    # timing-ok: 上界兜底（重投只需有界，30s 只挡挂起）
    assert time.time() - t0 < 30.0, "重投必须先有界、再谈次数（不许把线程按在等上面）"
    # ④ 整轮跑成：4 局全落账 + 一份 summary（读数不能因为机器抖一下就缺口）
    assert out["ran"] and out["settled"] == 4 and out["games"] == 4, out
    assert out["roundRetries"] == 1, out
    # ① 机器的问题不许记成失败
    assert out["failed"] == 0, out
    assert not any(f"局 ({target[0]},{target[1]}) 失败" in m for m in logs), logs
    # ③ 重投那一行要可见（带「只补几局」），并且点名了「机器级停滞」
    assert any(
        "整轮重投第 1 次" in m and "机器级停滞" in m and "只补这 1 局" in m for m in logs
    ), logs
    # ② 只补没评的那一局：其余三局各跑一次，那一局两次
    assert calls.count(target) == 2, calls
    assert sorted(c for c in calls if c != target) == [p for p in toy if p != target], calls
    rows = [json.loads(ln) for ln in eval_jsonl.read_text(encoding="utf-8").splitlines()]
    assert len([r for r in rows if r["event"] == "eval"]) == 4
    assert len([r for r in rows if r["event"] == "eval_summary"]) == 1


def test_eval_game_stuck_in_uncancellable_io_is_resubmitted_in_round(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """★ eval 腿同一条护栏：一局卡在**不可取消**的阻塞点上，不许把整轮当人质。

    与 rollout 腿同一个现场（2026-10-06）：挂住的挂载点上的 mkdir/open/写盘、`Popen` 等子进程
    exec 的握手都不返回也不抛 ⇒ 那个 slot 永远不回来、轮循环永远收不齐；而机器级停滞的重投只
    在「有局抛了 `UnreapableChildError`」时才触发 ⇒ 旧形态下一次都触发不了（日志只剩每 120s
    一条「整轮停滞」）。修法 = 一局有自己的墙钟上界（`game_watch.game_ceiling_sec` +
    `platform_utils.call_bounded`）：超界按机器级停滞收场，只补没评的局，整轮照常跑成。
    """
    release = threading.Event()
    calls: list[tuple[int, int]] = []
    blocked: list[tuple[int, int]] = []
    course = _course(eval_stages="0-1", eval_games_per_stage=2, eval_every=1)
    plan = eval_plan_of(course)
    toy = eval_pairs(plan, 1)  # 语料里的一个真 (stage,seed)（种子是 860001+，不是 1）
    target = toy[-1]

    def stuck(spec, **_kw):
        calls.append((spec.stage, spec.seed))
        if (spec.stage, spec.seed) == target and not blocked:
            blocked.append((spec.stage, spec.seed))
            release.wait()  # 不可取消：永不返回
            raise AssertionError("不可取消的阻塞不该返回（本用例靠超界收场）")
        Path(spec.out_dir).mkdir(parents=True, exist_ok=True)
        return {
            "win": spec.stage == 0,
            "cleared": True,
            "outcome": "win" if spec.stage == 0 else "loss",
            "elapsedSec": 0.01,
            "stage": spec.stage,
            "seed": spec.seed,
        }

    monkeypatch.setattr(offline_eval, "run_local_eval_game", stuck)
    monkeypatch.setattr(offline_eval, "find_bun", lambda *_a, **_k: "bun")
    # 上界只裁**替身那一次**（毫秒级）；替身之后的真跑给足（与 rollout 腿的用例同规：
    # 判据是「超界有没有收场」，与绝对长度无关）。
    monkeypatch.setattr(
        game_watch,
        "game_ceiling_sec",
        lambda base, explicit=False, reap_sec=None: 0.3 if not blocked else 60.0,
    )
    logs, log = _logs()
    t0 = time.time()
    try:
        out = run_cloud_eval(
            CloudEvalSpec(
                plan=plan,
                it=1,
                weights_path=_weights(tmp_path),
                eval_jsonl=tmp_path / "eval_log.jsonl",
                ts_root=_ts_root(tmp_path),
                work_dir=tmp_path / "work",
                course=course,
                bun="bun",
                slots=3,
                log=log,
            )
        )
        wall = time.time() - t0
    finally:
        release.set()  # 放掉替身那条 daemon 线程（别让它白占一条线程到套件结束）
    # timing-ok: 上界兜底（超界只需有界，30s 只挡挂起：旧形态在这里永远不会返回）
    assert wall < 30.0, f"整轮不许被一局按死：{wall:.1f}s"
    assert blocked == [target], "替身必须真的卡过一次（否则本用例什么都没测到）"
    # 超界必须当场点名（带局身份 + 上界值），且**不**走单局重跑（同一目录上可能还有活写者）
    assert any("单局超界" in m and f"s{target[0]}/d{target[1]}" in m for m in logs), logs
    assert not any("单局重试" in m for m in logs), logs
    # 整轮跑成：4 局全落账 + 重投一次 + 零失败
    assert out["ran"] and out["settled"] == 4 and out["games"] == 4, out
    assert out["roundRetries"] == 1 and out["failed"] == 0, out
    assert any("整轮重投第 1 次" in m and "机器级停滞" in m for m in logs), logs
    assert calls.count(target) == 2, calls


def test_eval_round_retry_cap_is_the_operators_exit_valve(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """重投次数**缺省不限**（机器一好就接上）；`NN_EVAL_ROUND_RETRY_MAX` 是操作员的退出阀。

    到了上限**不能上抛**（评估腿的纪律是「永不抛」：抛出去这一轮连 summary 都没有，读数整轮
    丢掉）：把还没评的局记成本轮 `failed`（响亮）并照常收尾。
    """
    monkeypatch.setenv(offline_eval.ENV_EVAL_ROUND_RETRY_MAX, "2")

    def always_stuck(spec, **_kw):
        if (spec.stage, spec.seed) == target:
            raise UnreapableChildError("eval 单局超时；SIGKILL 之后 5s 内回收不了")
        Path(spec.out_dir).mkdir(parents=True, exist_ok=True)
        return {"win": True, "cleared": True, "outcome": "win", "elapsedSec": 0.01}

    monkeypatch.setattr(offline_eval, "run_local_eval_game", always_stuck)
    monkeypatch.setattr(offline_eval, "find_bun", lambda *_a, **_k: "bun")
    course = _course(eval_stages="0-1", eval_games_per_stage=2, eval_every=1)
    plan = eval_plan_of(course)
    target = eval_pairs(plan, 1)[0]
    logs, log = _logs()
    out = run_cloud_eval(
        CloudEvalSpec(
            plan=plan,
            it=1,
            weights_path=_weights(tmp_path),
            eval_jsonl=tmp_path / "eval_log.jsonl",
            ts_root=_ts_root(tmp_path),
            work_dir=tmp_path / "work",
            course=course,
            bun="bun",
            slots=3,
            log=log,
        )
    )
    assert out["ran"] and out["roundRetries"] == 2 and out["failed"] == 1, out
    assert out["settled"] == 3, "别的局照落账（不因为一局卡住整轮作废）"
    assert len([m for m in logs if "整轮重投第" in m]) == 2, logs
    assert any(f"局 ({target[0]},{target[1]}) 失败" in m and "操作员" in m for m in logs), logs
    # 缺省（不设 env）不许退化成有上限——那是本轮唯一的「无限重投」口径
    monkeypatch.delenv(offline_eval.ENV_EVAL_ROUND_RETRY_MAX)
    assert offline_eval.eval_round_retry_max() == 0
    monkeypatch.setenv(offline_eval.ENV_EVAL_ROUND_RETRY_MAX, "不是数字")
    assert offline_eval.eval_round_retry_max() == 0, "非法值回落不限（响亮的事交给日志）"


def test_run_cloud_eval_skips_loudly_when_prerequisites_are_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """没有 bun / 没有 TS 树 / 权重不在盘上：记一笔原因、返回 ran=False，**不抛**。"""
    course = _course(eval_stages="0-1", eval_games_per_stage=1, eval_every=1)
    plan = eval_plan_of(course)
    monkeypatch.setattr(offline_eval, "find_bun", lambda *_a, **_k: "")
    logs, log = _logs()
    out = run_cloud_eval(
        CloudEvalSpec(
            plan=plan,
            it=1,
            weights_path=_weights(tmp_path),
            eval_jsonl=tmp_path / "eval_log.jsonl",
            ts_root=_ts_root(tmp_path),
            work_dir=tmp_path / "work",
            course=course,
            log=log,
        )
    )
    assert not out["ran"] and any("bun" in m for m in logs)
    missing_w = run_cloud_eval(
        CloudEvalSpec(
            plan=plan,
            it=1,
            weights_path=tmp_path / "nope.json",
            eval_jsonl=tmp_path / "eval_log.jsonl",
            ts_root=_ts_root(tmp_path),
            work_dir=tmp_path / "work",
            course=course,
            bun="bun",
            log=log,
        )
    )
    assert not missing_w["ran"] and any("权重不在盘上" in m for m in logs)


# ─────────────────────────── 并行（用户口径的核心） ───────────────────────────


def test_submit_does_not_block_ppo(monkeypatch: pytest.MonkeyPatch) -> None:
    """`submit` 必须立刻返回：后台线程跑局，提交方（下一轮 rollout/PPO）不等它。

    2026-10-22（flake 修）：第二条判据从「墙钟 < 1s」改成**状态判据**——"submit 返回时那一轮仍在飞、
    后台任务一次都没跑完"。原因：那条路径的合法等待只有 `handoff_wait_sec=0.05s`，而并行门禁里
    曾因**调度噪声**量到 1.30s（单跑 3/3 绿 0.2s）—— 墙钟在这个量级上测的是机器负载，不是契约。
    墙钟只留一条远离危险分支（等满 5s 的 fake job）的挂起护栏。
    """
    started = threading.Event()
    release = threading.Event()
    finished = threading.Event()

    def slow(spec: CloudEvalSpec) -> dict:
        started.set()
        try:
            release.wait(30)  # 兜底 30s：同步实现若跑在调用线程，这里会把 `done` 拖到超时
        finally:
            finished.set()  # 后台任务「跑完过」的唯一证据（与 submit 是否阻塞无关）
        return {"ran": True, "it": spec.it}

    monkeypatch.setattr(offline_eval, "run_cloud_eval", slow)
    logs, log = _logs()
    runner = CloudEvalRunner(_spec, log=log)
    # 判据是**状态**，不是耗时（2026-11-15 补：`submit_sec < 0.5s` 在并行门禁满载时会红，
    # 而它红在「线程创建 + 调度」上）。同步实现会当场跑 `slow`（卡在 release/30s）⇒ `done`
    # 到不了 ⇒ 10s 的挂起兜底把它变成可读的红。
    ok: list[bool] = []
    done = threading.Event()

    def _submit() -> None:
        ok.append(runner.submit(3))
        done.set()

    th = threading.Thread(target=_submit, daemon=True)
    th.start()
    assert done.wait(10.0), "submit 没回来 —— 那一局跑在调用线程里（串行 eval）"
    assert ok == [True], ok
    assert not finished.is_set(), "submit 返回时后台那一局已跑完 ⇒ 它等了"
    assert started.wait(5), "后台线程没有开始跑这一轮"
    assert runner.inflight_it() == 3
    # 在飞时提交下一轮：有界等一小会（这里 handoff 设得很短）后跳过，绝不自旋到死
    runner.handoff_wait_sec = 0.05
    assert runner.submit(4) is False
    # ★ 权威判据是**状态**，不是延迟：返回时 it3 仍在飞（它要等满 release/5s 才结束），且后台
    # 任务一次都没跑完 ⇒ submit 走的确实是「有界等一小会就跳过」那条路。
    assert runner.inflight_it() == 3 and not finished.is_set(), (
        "submit 等到了在飞那一轮结束 —— 那就变成串行 eval 了"
    )
    # 上面那条 `not finished.is_set()` 已经是权威判据；这里只兜「drain 之前任务莫名结束」。
    assert any("跳过本轮" in m for m in logs)
    release.set()
    assert runner.drain(timeout=5.0) is True
    assert runner.results == [{"ran": True, "it": 3}]


def test_submit_defers_the_job_build_to_the_background_thread(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """★ D1（`plan/offline-local-disk-first` §3.3 A4 / 评审 P0-3）：`submit()` **不在调用线程**求值 `_build`。

    现场（2026-10-14 y5-hit，139s 静默）：`submit` 里那句 `dict(self._build(it))` 跑在**训练主循环**
    线程上，而 `_build` 会做落点解析 + 逐字节拷当轮权重——网络盘一挂，整轮零日志地等下去。
    判据：注入一个睡 1s 的 build ⇒ `submit()` 的墙钟仍是毫秒级；那一秒由后台线程付。
    """
    built = threading.Event()
    release = threading.Event()
    built_done = threading.Event()

    def slow_build(it: int) -> CloudEvalSpec:
        built.set()
        try:
            release.wait(30)  # 兜底 30s：装配若回到调用线程，`done` 到不了 ⇒ 判据变红
        finally:
            built_done.set()
        return _spec(it)

    monkeypatch.setattr(
        offline_eval, "run_cloud_eval", lambda spec: {"ran": True, "it": spec.it}
    )
    logs, log = _logs()
    caller = threading.current_thread()
    build_thread: list[threading.Thread] = []

    def recording_build(it: int) -> CloudEvalSpec:
        build_thread.append(threading.current_thread())
        return slow_build(it)

    runner = CloudEvalRunner(recording_build, log=log)
    t0 = time.time()
    assert runner.submit(5)
    submit_sec = time.time() - t0
    # 契约本体是**不在调用线程**求值（2026-11-19：原来用 0.1s 秒表判，xdist 满载下
    # 0.11s 就假红 —— 秒表量到的是调度抖动，不是「在谁身上跑」）。
    # timing-ok: 上界兜底（真回到调用线程会等满 slow_build 的 5s；不量机器快慢）
    assert submit_sec < 5.0, f"submit 把装配等完了：{submit_sec:.2f}s（slow_build 诈 5s）"
    release.set()
    assert built.wait(5), "后台线程没开始装配"
    assert build_thread and build_thread[0] is not caller, "装配又回到调用线程了"
    assert built_done.wait(10.0), "放行后装配必须跑完"
    assert runner.drain(timeout=5.0) is True
    # 结果穿透 = 后台线程真的把 thunk 求了值（`_build` 抛的话这里不会有结果）
    assert runner.results == [{"ran": True, "it": 5}], logs


def test_drain_is_bounded_and_reports_overrun(monkeypatch: pytest.MonkeyPatch) -> None:
    """段末收线是**有界**的：跑不完就记一笔 WARN 返回 False（不无限挂住进程）。"""
    started = threading.Event()
    release = threading.Event()

    def slow(_spec: object) -> dict:
        started.set()
        release.wait(5)
        return {"ran": True}

    monkeypatch.setattr(offline_eval, "run_cloud_eval", slow)
    logs, log = _logs()
    runner = CloudEvalRunner(_spec, log=log)
    assert runner.submit(7)
    assert started.wait(5), "后台任务没开始跑"
    assert runner.drain(timeout=0.2) is False
    # ★ 权威判据是**状态**：drain 返回时该轮仍在飞（fake job 还停在 release.wait(5)）。
    # 如果 drain 忽略 timeout 等它跑完，会返回 True / `_current` 已清空 ⇒ 这里当场红。
    # 不拿墙钟当契约：2026-11-12 并行门禁 4 轮里这条 0.2s 路径曾量到 2.06s（假红）。
    assert runner.inflight_it() == 7
    assert any("WARN" in m and "收线超时" in m for m in logs)
    release.set()
    assert runner.wait_idle(5.0)


def test_maybe_cloud_eval_only_submits_when_due_and_never_raises(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from remote.plan_run import maybe_cloud_eval

    submitted: list[int] = []

    class _Runner:
        def submit(self, it: int) -> bool:
            submitted.append(it)
            return True

    class _Plan:
        def due(self, it: int) -> bool:
            return it % 3 == 0

    ctx: Any = SimpleNamespace(
        eval_on_cloud=True, eval_runner=_Runner(), eval_plan=_Plan(), log=_quiet
    )
    for it in range(1, 7):
        maybe_cloud_eval(ctx, it)
    assert submitted == [3, 6]

    class _Boom:
        def submit(self, _it: int) -> bool:
            raise RuntimeError("boom")

    ctx.eval_runner = _Boom()
    maybe_cloud_eval(ctx, 9)  # 不抛

    # 关掉开关 / 没装配 ⇒ 一律不动（不 import、不提交）
    ctx.eval_on_cloud = False
    maybe_cloud_eval(ctx, 12)


# ─────────────────────────── 断点续跑锚点（采纳侧） ───────────────────────────


def _ctx(tmp_path: Path, *, start_it: int = 1, end_it: int = 6):
    from remote.plan_handoff import RunSetup
    from remote.run_loop import RunContext

    plan = {"start_it": start_it, "end_it": end_it, "pair_args": {}}
    manifest = {"runId": "run-resume", "it": start_it, "commit": "c" * 40}
    store = ArtifactStore(tmp_path / "art", run_id="run-resume", log=_quiet)
    store.start(plan, manifest, plan_sha256="x" * 64)
    logs, log = _logs()
    ctx = RunContext(
        RunSetup(
            plan=plan,
            plan_sha256="x" * 64,
            manifest=manifest,
            work_dir=tmp_path / "work",
            log=log,
        ),
        store=store,
    )
    return ctx, logs


def _overlay(tmp_path: Path, *, it: int = 3, blob: bytes = b'{"w":"resumed"}') -> Path:
    d = tmp_path / "resume"
    (d / f"it-{it:03d}").mkdir(parents=True, exist_ok=True)
    (d / f"it-{it:03d}" / "weights.json").write_bytes(blob)
    (d / f"it-{it:03d}" / "opt.tar").write_bytes(b"opt-resumed")
    (d / f"it-{it:03d}" / "row.json").write_text(
        json.dumps({"it": it, "weights_fp": sha256_bytes(blob), "agg": {"kl": 0.01}}),
        encoding="utf-8",
    )
    (d / "resume.json").write_text(
        json.dumps(
            {
                "it": it,
                "run_id": "run-src",
                "source": "backfeed",
                "weights_fp": sha256_bytes(blob),
                "metrics": {},
            }
        ),
        encoding="utf-8",
    )
    return d


def test_resume_overlay_is_adopted_and_advances_the_artifact(tmp_path: Path) -> None:
    from remote.run_loop import apply_resume_overlay

    ctx, logs = _ctx(tmp_path)
    assert apply_resume_overlay(ctx, _overlay(tmp_path, it=3)) == 3
    assert (ctx.store.read_state() or {})["last_it"] == 3
    assert ctx.store.weights_path(3).read_bytes() == b'{"w":"resumed"}'
    assert ctx.store.opt_path(3).read_bytes() == b"opt-resumed"
    assert ctx.last_opt_sha == sha256_bytes(b"opt-resumed"), "Adam 动量必须接着传下去"
    rows = [json.loads(ln) for ln in (ctx.store.root / "metrics.jsonl").read_text().splitlines()]
    assert any(r["it"] == 3 and r.get("agg", {}).get("kl") == 0.01 for r in rows), "指标行也要过来"
    assert any("续跑锚点已采纳" in m for m in logs)

    # 幂等：同一次重领再铺一遍 ⇒ 不动（不重复记账）
    n_before = len(rows)
    assert apply_resume_overlay(ctx, _overlay(tmp_path, it=3)) == 0
    rows2 = [json.loads(ln) for ln in (ctx.store.root / "metrics.jsonl").read_text().splitlines()]
    assert len(rows2) == n_before


def test_resume_overlay_ignores_older_or_broken_anchors(tmp_path: Path) -> None:
    from remote.run_loop import apply_resume_overlay

    # ① 更旧：产物已到 it3，锚点 it1 ⇒ 忽略
    ctx, logs = _ctx(tmp_path)
    ctx.store.checkpoint(3, weights_json=b'{"w":3}', opt_tar=b"o", row={"it": 3})
    assert apply_resume_overlay(ctx, _overlay(tmp_path, it=1)) == 0
    assert (ctx.store.read_state() or {})["last_it"] == 3
    assert any("不新于产物当前进度" in m for m in logs)

    # ② 指纹不符（传输损坏）⇒ 忽略，且**不**把坏字节写进产物
    ctx2, logs2 = _ctx(tmp_path / "b")
    bad = _overlay(tmp_path / "b", it=4, blob=b'{"w":"tampered"}')
    meta = json.loads((bad / "resume.json").read_text(encoding="utf-8"))
    meta["weights_fp"] = "0" * 64
    (bad / "resume.json").write_text(json.dumps(meta), encoding="utf-8")
    assert apply_resume_overlay(ctx2, bad) == 0
    assert not ctx2.store.weights_path(4).exists()
    assert any("指纹不符" in m for m in logs2)

    # ③ 缺 resume.json / 缺权重 ⇒ 忽略（不抛）
    ctx3, logs3 = _ctx(tmp_path / "c")
    assert apply_resume_overlay(ctx3, tmp_path / "c" / "nothing") == 0
    empty = tmp_path / "c" / "resume"
    empty.mkdir(parents=True)
    (empty / "resume.json").write_text(json.dumps({"it": 5, "weights_fp": ""}), encoding="utf-8")
    assert apply_resume_overlay(ctx3, empty) == 0
    assert apply_resume_overlay(ctx3, None) == 0
    assert (ctx3.store.read_state() or {})["last_it"] == 1


# ─────────────────────────── 读数回程：artifacts zip / 补传体 ───────────────────────────


def test_artifacts_zip_carries_the_cloud_eval_ledger(tmp_path: Path) -> None:
    """`eval_log.jsonl` 必须进 artifacts.zip ——「云上评的读数怎么回来」只有这一条路。"""
    ctx, _ = _ctx(tmp_path)
    ctx.store.checkpoint(1, weights_json=b'{"w":1}', opt_tar=b"o", row={"it": 1})
    (ctx.store.root / ArtifactStore.EVAL_LOG_NAME).write_text(
        json.dumps({"event": "eval", "iter": 1, "wver": "a" * 16, "stage": 0, "seed": 1}) + "\n",
        encoding="utf-8",
    )
    ctx.store.finalize(state="complete")
    import zipfile

    with zipfile.ZipFile(ctx.store.root / ArtifactStore.ALL_ZIP) as z:
        assert ArtifactStore.EVAL_LOG_NAME in z.namelist()


def test_backfeed_body_carries_only_this_rounds_eval_rows(tmp_path: Path) -> None:
    d = OfflineDeliverer(
        OfflineDelivererSpec(
            base_url="", token="", run_id="run-x", artifacts_dir=tmp_path, log=_quiet
        )
    )
    rows = [
        {"event": "eval", "iter": 2, "wver": "a" * 16, "stage": 0, "seed": 1},
        {"event": "eval", "iter": 3, "wver": "a" * 16, "stage": 0, "seed": 1},
        {"event": "eval", "iter": 2, "wver": "a" * 16, "stage": 0, "seed": 2, "source": "batcheval"},
        # 本轮 summary 随体同行（控制台的 eval 列只认它；别轮的、B/C 的一律不带）
        {"event": "eval_summary", "iter": 2, "wver": "a" * 16, "games": 4, "wins": 1},
        {"event": "eval_summary", "iter": 3, "wver": "a" * 16, "games": 4, "wins": 2},
    ]
    (tmp_path / ArtifactStore.EVAL_LOG_NAME).write_text(
        "\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8"
    )
    got = d._eval_rows_for(2)
    assert [r["event"] for r in got] == ["eval", "eval_summary", "eval_agg"], got
    assert got[0]["seed"] == 1, "逐局行只发自家的、本轮的（source 行不随行）"
    assert got[1]["games"] == 4
    missing = d._eval_rows_for(9)
    assert missing == []

    # 上界（2026-11-03）：整轮读数放行；只有异常大才按关分层（宁少不错）。
    full = [
        {"event": "eval", "iter": 5, "wver": "a" * 16, "stage": 2000 + s, "seed": i}
        for s in range(35)
        for i in range(20)
    ]
    (tmp_path / ArtifactStore.EVAL_LOG_NAME).write_text(
        "\n".join(json.dumps(r) for r in full) + "\n", encoding="utf-8"
    )
    full_out = d._eval_rows_for(5)
    assert len([r for r in full_out if r["event"] == "eval"]) == 700, "z5 的 35×20 必须整轮放行"
    assert [r["event"] for r in full_out if r["event"] == "eval_agg"] == ["eval_agg"]

    many = [
        {"event": "eval", "iter": 6, "wver": "a" * 16, "stage": 2000 + s, "seed": i}
        for s in range(40)
        for i in range(80)
    ]
    (tmp_path / ArtifactStore.EVAL_LOG_NAME).write_text(
        "\n".join(json.dumps(r) for r in many) + "\n", encoding="utf-8"
    )
    got = d._eval_rows_for(6)
    game_rows = [r for r in got if r["event"] == "eval"]
    assert len(game_rows) == EVAL_ROWS_HARD, "异常大按硬上界裁"
    assert len({r["stage"] for r in game_rows}) == 40, "裁完仍覆盖全部关"
