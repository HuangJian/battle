"""tests/remote/test_offline_eval_wiring.py —— 离线三件套的「接线」守卫（第 3、4、5 条指令）。

  * 云机评估的**装配与段末收线**（`setup_cloud_eval` / `maybe_cloud_eval` / `close_eval`）：
    开着且课程配了语料 ⇒ 台账里有后台执行者、到点提交、段末 drain；没配语料 ⇒ 不假装评。
  * notebook → `run_loop` 的 argv 形状（`--eval-on-cloud` / `--eval-slots` / `--resume-dir`）
    与续跑锚点的**拉取**（三件不齐就放弃整个锚点，绝不半套）。
  * 人工导入那条回程：`deliver-<课>.zip` 里的 `eval_log.jsonl` 并进课程账本。
  * 多课程（`CFG.course` 列表）的解析口径。

为什么单独一个文件：这些点全是「两个模块之间的缝」，任一缝断开都**不会**让任何单元用例变红
（云机照跑、控制台照显示），只会让「云上评了但读数没回来」或「重领从头再来」这类事
静默发生——正是要钉的地方。
"""

from __future__ import annotations

import json
import sys
import time
import urllib.parse
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import common.platform_utils as pu
import remote.plan_run as plan_run_mod
import remote.run_loop as run_loop
from common.game_watch import DEFAULT_GAME_TIMEOUT_SEC
from common.platform_utils import cpu_worker_slots
from remote import offline_boot, offline_eval
from remote import weights_delta as wd
from remote.artifacts import ArtifactStore, sha256_bytes
from remote.offline_eval import CloudEvalSpec
from remote.plan_handoff import RunSetup, setup_cloud_eval
from remote.plan_run import close_eval, maybe_cloud_eval
from remote.run_loop import open_run_context, with_rollout_workers


# P0-8 第一百五十八刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)




COURSE = "c5-gae"


def _quiet(_msg: str) -> None:
    pass


def _boot(monkeypatch: pytest.MonkeyPatch, **fields: Any) -> None:
    _set(monkeypatch, offline_boot, BOOT=offline_boot.BOOT._replace(**fields))


def _cloud_eval(monkeypatch: pytest.MonkeyPatch, fn) -> None:
    """云机评估执行者换 `fn`（7 个用例共用；原先每处各改一次模块全局）。"""
    _set(monkeypatch, offline_eval, run_cloud_eval=fn)


def _cores(monkeypatch: pytest.MonkeyPatch, n: int) -> None:
    """核数读数（`effective_cores` = 容器配额 / 亲和掩码的唯一来源）。"""
    _set(monkeypatch, pu, effective_cores=lambda: n)


def _course(**over: object) -> SimpleNamespace:
    base: dict = {
        "eval_stages": "0-1",
        "eval_games_per_stage": 2,
        "eval_every": 2,
        "difficulty": "hard",
        "max_ticks": 900,
        "stage_ids": [0, 1],
        "player": SimpleNamespace(lives=1, level=None),
        "stage_json": lambda _s: None,
    }
    base.update(over)
    return SimpleNamespace(**base)


def _wjson(seed: int) -> bytes:
    """最小合法 `nn-weights-json`（一个参数）：够 delta 打包/重建走完整条链。"""
    import base64

    import numpy as np

    arr = (np.linspace(0.0, 1.0, 4, dtype="<f4") + float(seed)).astype("<f4")
    return json.dumps(
        {
            "format": "nn-weights-json",
            "version": 1,
            "arch": {"hidden": 8},
            "params": {
                "w": {
                    "shape": [4],
                    "data": base64.b64encode(arr.tobytes()).decode("ascii"),
                }
            },
        }
    ).encode("utf-8")


# ─────────────────────────── 云机评估的装配 / 提交 / 收线 ───────────────────────────


def _run_ctx(
    tmp_path: Path,
    *,
    eval_on_cloud: bool = False,
    course: object = None,
    plan_workers: int = 0,
    eval_slots: int = 0,
    rollout_workers: int = 0,
) -> tuple[Any, list[str]]:
    (tmp_path / "job").mkdir(parents=True, exist_ok=True)
    (tmp_path / "job" / "init_weights.json").write_bytes(b'{"w":0}')
    logs: list[str] = []
    ctx = open_run_context(
              RunSetup(
                  plan={"start_it": 1, "end_it": 5, "pair_args": {}, "workers": plan_workers},
                  plan_sha256="x" * 64,
                  manifest={"runId": "run-eval", "it": 2, "commit": "c" * 40, "course_fp": "f" * 16},
                  job_dir=tmp_path / "job",
                  work_dir=tmp_path / "work",
                  artifacts_dir=tmp_path / "art",
                  eval_on_cloud=eval_on_cloud,
                  eval_slots=eval_slots,
                  rollout_workers=rollout_workers,
                  course=course,
                  log=logs.append,
              )
          )
    return ctx, logs


def test_cloud_eval_is_wired_as_a_background_runner(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[CloudEvalSpec] = []

    def fake(spec: CloudEvalSpec) -> dict:
        calls.append(spec)
        return {"ran": True, "it": spec.it}

    _cloud_eval(monkeypatch, fake)
    course = _course()
    ctx, logs = _run_ctx(tmp_path, eval_on_cloud=True, course=course)
    try:
        setup_cloud_eval(ctx)
        assert ctx.eval_runner is not None, "开着却没装配执行者 = 静默不评"
        assert any("与下一轮 PPO 并行" in m for m in logs), "启用日志要说清它与 PPO 并行"
        # 不到点不提交；到点才提交（eval_every=2 ⇒ it2、it4）
        maybe_cloud_eval(ctx, 1)
        maybe_cloud_eval(ctx, 2)
        maybe_cloud_eval(ctx, 3)
        assert ctx.eval_runner.wait_idle(10.0), "后台线程没跑完"
        assert [c.it for c in calls] == [2]
        assert calls[0].course is course
        assert calls[0].eval_jsonl == ctx.store.root / ArtifactStore.EVAL_LOG_NAME
        assert calls[0].course_fp == "f" * 16
        # 0 = **原样传「没指定」**（不在这里提前解析）：由 `run_cloud_eval` 按 game_watch 解析成
        # 「首次尝试 = DEFAULT_GAME_TIMEOUT_SEC、重试 ×4」——提前解析就丢掉「显式 vs 兜底」
        # 这个区别，而它决定重试要不要放宽。旧值 900s 会让一个卡住的局占着 slot 15 分钟
        # （本轮 drain 只有 600s ⇒ 整轮读数丢），2026-09-22 收掉。
        # 2026-10-26：兜底硬顶 5s → 30s（经典 35 关 3 命的长局在 4 核 CPU 上常态 6–15s，
        # 5s 会把每局都杀掉重跑）；点名线同步 20s，重试仍 ×4 ⇒ 120s。
        assert calls[0].game_timeout_sec == 0.0
        assert DEFAULT_GAME_TIMEOUT_SEC == 30.0
        # 缺省并发在装配时解析成**真实数字**（与 rollout 同一口径），日志里报的也是它
        assert ctx.eval_slots == offline_eval.default_slots() > 0
        assert calls[0].slots == ctx.eval_slots
        assert all("缺省" not in m for m in logs)
        # 该轮的权重快照是**不可变**的 it-NNN/weights.json（不是活指针）
        assert Path(str(calls[0].weights_path)).name == "weights.json"
    finally:
        close_eval(ctx)


def test_option_low_does_not_misreport_missing_eval_corpus(tmp_path: Path) -> None:
    """option-low 的评估走 G3 门禁：A 层语料字段课程根本不读（validator 拒收）⇒ 不该报「没配语料」。"""
    course = _course(mode="option-low", eval_stages="", eval_games_per_stage=0)
    ctx, logs = _run_ctx(tmp_path, eval_on_cloud=True, course=course)
    setup_cloud_eval(ctx)
    assert ctx.eval_on_cloud is False
    assert ctx.eval_runner is None
    assert (
        logs.count("云机 A 层评估对 option-low 不适用（干净评估走 G3 门禁）——本段不跑 A 层") == 1
    ), logs


def test_cloud_eval_weights_are_landed_before_the_exporter_parses_them(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """离线段 `it-NNN/weights.json` 装的是 delta 容器 ⇒ 交出去的必须是**整份**。

    现场（2026-10-16 云机 y5-back it60）：eval 腿把容器原样交给 TS 导出器 ⇒ 400 局每局
    `JSON Parse error: Unexpected identifier "BWD1"`（`tools/sim/export-eval-game.ts:1418`,
    rc=1），serve-pool 回退 23 次触发熔断，整轮 served=0；同一份权重走 rollout 腿却没事——
    它在 `plan_run._run_iteration` 里先 `standard_weights_copy` 再装载，eval 腿此前没这一步。

    顺带钉住 `wver`：它是权重**字节**的 sha256，拿容器算就与本机/节点评的同一 W(it) 配不上对。
    """
    calls: list[CloudEvalSpec] = []

    def fake(spec: CloudEvalSpec) -> dict:
        calls.append(spec)
        return {"ran": True, "it": spec.it}

    _cloud_eval(monkeypatch, fake)
    ctx, _logs = _run_ctx(tmp_path, eval_on_cloud=True, course=_course())
    store = ctx.store.root
    base = _wjson(1)
    (store / "it-001").mkdir(parents=True, exist_ok=True)
    (store / "it-001" / "weights.json").write_bytes(base)  # 基准：上一轮的整份
    delta = wd.pack_weights_delta(base, _wjson(2), base_sha=sha256_bytes(base))
    (store / "it-002").mkdir(parents=True, exist_ok=True)
    (store / "it-002" / "weights.json").write_bytes(delta)
    try:
        setup_cloud_eval(ctx)
        maybe_cloud_eval(ctx, 2)
        assert ctx.eval_runner.wait_idle(10.0), "后台线程没跑完"
        assert len(calls) == 1, calls
        got = Path(str(calls[0].weights_path)).read_bytes()
        # TS 侧是 `JSON.parse` 的：撞魔数 = rc=1 = 这一局废掉
        assert not got.startswith(b"BWD1"), "交出去的仍是 delta 容器——整轮都会报 BWD1"
        assert json.loads(got.decode("utf-8"))["params"], "不是能装载的整份"
        assert sha256_bytes(got) != sha256_bytes(delta), "wver 必须算在整份上（否则账本配不上对）"
        # 落地件走**旁路缓存** ⇒ 产物本体保持 delta（deliver 腿字节 / hub 判据 / 账本指纹全不动）
        assert (store / "it-002" / "weights.json").read_bytes() == delta
    finally:
        close_eval(ctx)


def test_cloud_eval_skips_the_round_when_the_delta_base_is_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """容器且基准不在本机 ⇒ **本轮不评**（响亮记一行，不抛、不拖训练）。

    `standard_weights_copy` 找不到基准会 `ProtocolError`（绝不猜基准：落错 = 形状对、数值错）；
    评估是旁路 ⇒ 它只值一行 WARN 加这一轮缺读数，不能把整段按死在这一格上。
    """
    calls: list[CloudEvalSpec] = []

    def fake(spec: CloudEvalSpec) -> dict:
        calls.append(spec)
        return {"ran": True, "it": spec.it}

    _cloud_eval(monkeypatch, fake)
    ctx, _logs = _run_ctx(tmp_path, eval_on_cloud=True, course=_course())
    store = ctx.store.root
    orphan = wd.pack_weights_delta(_wjson(1), _wjson(2), base_sha=sha256_bytes(_wjson(1)))
    (store / "it-002").mkdir(parents=True, exist_ok=True)
    (store / "it-002" / "weights.json").write_bytes(orphan)  # 基准 nowhere
    try:
        setup_cloud_eval(ctx)
        maybe_cloud_eval(ctx, 2)
        assert ctx.eval_runner.wait_idle(10.0), "后台线程没跑完"
        assert len(calls) == 1, calls
        # 空路径 =「没有权重可评」：`run_cloud_eval` 按「权重不在盘上」早退（绝不喂容器给 TS）。
        # 判据停在**行为**上（交出去的到底是什么），不验日志文案——空路径只可能来自缺基准那一档
        # （正常档一定交出整份），行为面已唯一确定分支；`logs` 留着只为排障时看得到现场。
        assert calls[0].weights_path == Path(""), f"落不了地就别把容器交出去：{calls[0]}"
    finally:
        close_eval(ctx)


def test_default_slots_does_not_reserve_for_the_planned_rollout_workers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """计划里的 rollout 并行度**不进**缺省公式：两者交替跑，按对方扣一次等于两笔账扣同一份钱

    用户 2026-09-22 立口径（2026-10-03 校准预留 4 → 2；2026-10-04 校准 ≤4 核全给）：「不应该为
    eval 保留 CPU 核数，两者都使用同一口径 max(cores − 2, cores × 0.8)（≤4 核全给）」。
    其中 cores 走 `common.platform_utils.effective_cores`（容器配额/亲和掩码，**不是**宿主机的
    `os.cpu_count()`——见它那节的 224/96 事故）⇒ 用例 patch 的也是那个单一来源。
    """
    _cores(monkeypatch, 40)
    _cloud_eval(monkeypatch, lambda spec: {"ran": True, "it": spec.it})
    ctx, logs = _run_ctx(
        tmp_path, eval_on_cloud=True, course=_course(), plan_workers=8
    )
    setup_cloud_eval(ctx)
    assert ctx.eval_slots == cpu_worker_slots(40) == 38, "40 核 → 38（与 rollout 同一口径）"
    # rollout 的并行度仍然报出来（只是不再从公式里扣）：日志是排障时的第一手读数
    assert any(f"rollout 并行 {ctx.rollout_workers}" in m for m in logs)
    close_eval(ctx)
    # 显式配置优先：给了正数就完全按它（不夹取、不重算）
    ctx2, _ = _run_ctx(tmp_path / "explicit", eval_on_cloud=True, course=_course(), eval_slots=12)
    setup_cloud_eval(ctx2)
    assert ctx2.eval_slots == 12
    close_eval(ctx2)


def test_rollout_workers_default_is_the_same_formula_as_eval(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """rollout 并行度缺省 = `max(cores − 2, cores × 0.8)`（与云机 eval **同一口径**）。

    为什么不能沿用计划里钉着的 `plan.workers`：那是**导出机**的规模（常在 8~16 核的本机导出），
    而整段是在云机（Kaggle TPU 会话 = 96 核配额）上跑的；两侧还交替跑，没理由互相预留。
    """
    _cores(monkeypatch, 96)
    ctx, _ = _run_ctx(tmp_path / "auto", plan_workers=8)
    assert ctx.rollout_workers == cpu_worker_slots(96) == 94, "计划里的 8 不参与缺省"
    # 显式给数就完全按它（不夹取、不重算）
    ctx2, _ = _run_ctx(tmp_path / "explicit", plan_workers=8, rollout_workers=7)
    assert ctx2.rollout_workers == 7


def test_with_rollout_workers_replaces_only_the_workers_field() -> None:
    """换并行度不得动摇声明集：`workers` 不进 `data_fp`（它只算 argv 的 stage/seed）。"""
    from common.protocol import iter_expected_data_fp

    spec = {
        "argv": [["bun", "export.ts", "--stages", "3", "--seeds", "11"]],
        "wver": "w" * 16,
        "workers": 8,
        "game_timeout_sec": 900.0,
        "bun": "bun",
    }
    before = iter_expected_data_fp(spec)
    got = with_rollout_workers(spec, 92)
    assert got["workers"] == 92
    assert got["argv"] == spec["argv"] and got["wver"] == spec["wver"]
    assert iter_expected_data_fp(got) == before, "data_fp 不因并行度而变"
    assert spec["workers"] == 8, "不改原对象（调用方可能还拿着它）"
    # 0/负数 = 不动（online/节点腿沿用计划值）；与计划相同也不重造对象
    assert with_rollout_workers(spec, 0) is spec
    assert with_rollout_workers(spec, 8) is spec


def test_eval_landing_triggers_a_repost_of_that_round(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """评估落账 ⇒ 重投该轮（否则逐局行只能等段末 artifacts zip）。"""
    _cloud_eval(monkeypatch, lambda spec: {"ran": True, "it": spec.it, "settled": 2})

    class _Deliverer:
        def __init__(self) -> None:
            self.reposts: list[int] = []

        def submit_eval_round(self, it: int) -> None:
            self.reposts.append(int(it))

    ctx, logs = _run_ctx(tmp_path, eval_on_cloud=True, course=_course(eval_every=1))
    deliv = _Deliverer()
    ctx.deliverer = deliv
    setup_cloud_eval(ctx)
    maybe_cloud_eval(ctx, 2)
    assert ctx.eval_runner is not None and ctx.eval_runner.wait_idle(10.0)
    # 重投动作由 `deliv.reposts` 实证（幂等补传，把刚产生的逐局行补齐）。原先那行
    # `已请求重投该轮` 人类可读日志在 2026-10 的 log 节食里被删（动作本身才是信号，
    # 日志串不再钉它）——见 `remote/plan_handoff.py::_eval_round_done`。
    assert deliv.reposts == [2]


def test_close_eval_drains_and_is_safe_when_disabled(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """段末收线：在飞的那一轮必须被**有界**等着落账（超时就只记一笔）。

    刻意**不经 `maybe_cloud_eval`**（它现在会先有界等本轮收线，那条语义由
    `test_maybe_cloud_eval_waits_for_the_round_so_the_two_legs_really_alternate` 钉），
    这里直接 `submit` 把轮次置于「在飞」状态，才能确定性地断到收线那一支。
    """
    release = __import__("threading").Event()
    started = __import__("threading").Event()

    def slow(_spec: object) -> dict:
        started.set()
        release.wait(30)
        return {"ran": True}

    _cloud_eval(monkeypatch, slow)
    ctx, logs = _run_ctx(tmp_path / "on", eval_on_cloud=True, course=_course(eval_every=1))
    setup_cloud_eval(ctx)
    assert ctx.eval_runner is not None
    assert ctx.eval_runner.submit(2) is True
    assert started.wait(10), "评估没起跑"
    close_eval(ctx, timeout=0.3)  # 在飞 ⇒ 打收线行 + 收线超时也不报错
    assert any("段末收线" in m and "it2" in m for m in logs), logs
    release.set()
    assert ctx.eval_runner.wait_idle(10.0)
    assert ctx.eval_runner.results == [{"ran": True}]

    # 没开评估 / 没装配 ⇒ 空操作（不抛）
    ctx_off, _ = _run_ctx(tmp_path / "off")
    close_eval(ctx_off)


def test_maybe_cloud_eval_waits_for_the_round_so_the_two_legs_really_alternate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """**「交替」现在是代码保证的**（2026-09-25 云机卡死）：提交后要等本轮收线才交回训练循环。

    事故机制：旧版提交点与下一轮 rollout 的开跑点是同一个瞬间 ⇒ 两条腿同时各开满一份
    （96 核配额上 220+220，而那个 220 本身就是把宿主机 224 核读成配额的产物）⇒ 2× 超订 ⇒
    成批踩 5s 硬顶 ⇒ 池回退放大 ⇒ 整轮停摆。
    这里钉两件事：① 默认就会等（收线前不返回）；② 等是**有界**的（超时只记一行，训练继续）。
    """
    release = __import__("threading").Event()
    started = __import__("threading").Event()

    def slow(_spec: object) -> dict:
        started.set()
        release.wait(30)
        return {"ran": True, "settled": 1}

    _cloud_eval(monkeypatch, slow)
    # patch 面 = `remote.plan_run`：`EVAL_ALTERNATE_WAIT_SEC` 由**引擎**读（`_drain_cloud_eval`
    # 是引擎的函数），`run_loop` 是入口门面、不转发引擎的模块全局（分档见
    # `tests/remote/test_plan_run_split.py`：patch 门面 = 静默空操作，所以这里改指真家）。
    _set(monkeypatch, plan_run_mod, EVAL_ALTERNATE_WAIT_SEC=0.3)
    ctx, logs = _run_ctx(tmp_path, eval_on_cloud=True, course=_course(eval_every=1))
    setup_cloud_eval(ctx)
    maybe_cloud_eval(ctx, 2)  # 在飞 + 等待超时 ⇒ 必须已返回（否则本用例挂到超时）
    assert started.is_set(), "该提交的轮次没提交"
    assert any("未收线" in m and "训练继续" in m for m in logs), logs
    release.set()
    assert ctx.eval_runner is not None and ctx.eval_runner.wait_idle(10.0)
    close_eval(ctx)


def test_cloud_eval_not_assembled_without_corpus(tmp_path: Path) -> None:
    ctx, logs = _run_ctx(
        tmp_path / "nocorpus", eval_on_cloud=True, course=_course(eval_games_per_stage=0)
    )
    setup_cloud_eval(ctx)
    assert ctx.eval_runner is None
    assert any("不会真评" in m for m in logs)


# ─────────────────────────── notebook → run_loop 的 argv ───────────────────────────


def _argv(cfg: dict, tmp_path: Path, resume: Path | None = None) -> list[str]:
    return offline_boot.build_run_argv(
        offline_boot.RunArgvSpec(
            cfg, tmp_path / "task-c5-gae.zip", tmp_path / "run", "https://hub.example", "tok", resume
        )
    )


def test_argv_carries_cloud_eval_switches(tmp_path: Path) -> None:
    argv = _argv(
        {"course": COURSE, "eval_on_cloud": True, "eval_slots": 6, "eval_game_timeout_sec": 120},
        tmp_path,
    )
    assert "--eval-on-cloud" in argv
    assert argv[argv.index("--eval-slots") + 1] == "6"
    assert argv[argv.index("--eval-game-timeout-sec") + 1] == "120.0"
    # ★ 2026-10-03（plan/auto-offline-handoff U5/T7）：缺省**开**（与 notebook 的 CFG 同值）——
    #   缺键也要带 `--eval-on-cloud`；显式 `False` 才不带（不能把「设了 False」当成缺省）。
    on_by_default = _argv({"course": COURSE}, tmp_path)
    assert "--eval-on-cloud" in on_by_default
    off = _argv({"course": COURSE, "eval_on_cloud": False}, tmp_path)
    assert "--eval-on-cloud" not in off and "--eval-slots" not in off


def test_argv_carries_the_resume_dir_only_when_it_exists(tmp_path: Path) -> None:
    d = tmp_path / "resume"
    d.mkdir()
    argv = _argv({"course": COURSE}, tmp_path, d)
    assert argv[argv.index("--resume-dir") + 1] == str(d)
    assert "--resume-dir" not in _argv({"course": COURSE}, tmp_path, tmp_path / "missing")


def test_fetch_resume_pulls_all_three_parts_or_gives_up(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """三件不齐 ⇒ 放弃整个锚点（不是「有两件也凑合」）：半套锚点比没有更危险。"""
    meta = {
        "course": COURSE,
        "resume": {
            "it": 7,
            "run_id": "run-a",
            "source": "backfeed",
            "weights_fp": "a" * 64,
            "opt_bytes": 3,
        },
    }
    seen: list[str] = []

    class _Resp:
        def __init__(self, body: bytes) -> None:
            self._body = body

        def read(self) -> bytes:
            return self._body

        def __enter__(self) -> _Resp:
            return self

        def __exit__(self, *_a: object) -> None:
            return None

    def fake_open(req: object, timeout: float = 0) -> _Resp:
        url = getattr(req, "full_url", "")
        seen.append(url)
        if "name=" not in url:
            return _Resp(json.dumps(meta).encode("utf-8"))
        # 动量那件**两个形态**都拿不到 ⇒ 整个锚点作废（只缺一个形态时下一个候选名会顶上）。
        if "name=opt.tar" in url or "name=opt.delta" in url:
            raise RuntimeError("boom")
        return _Resp(b'{"w":7}')

    _boot(monkeypatch, build_opener=lambda: SimpleNamespace(open=fake_open))
    logs: list[str] = []
    assert offline_boot.fetch_resume("https://h", "t", COURSE, tmp_path / "r", logs.append) is None
    assert any("放弃该锚点" in m for m in logs)
    assert len(seen) == 4 and "name=weights.json" in seen[1]
    # ★ 2026-10-14 事故（plan/offline-segment-restart §1.3）：三件的**字节**必须走 `.../resume/blob`。
    # hub 按**路径等值**分派（`hub/http_face.py:425/427`），把 `?it=&name=` 加在元信息那条路径上会
    # 被整个忽略 ⇒ 每次拿回 55KB 元信息 JSON ⇒ `run_loop` 的指纹闸判「传输损坏」⇒ **锚点在云机侧
    # 100% 失效**（一直静默退回包自带起点）。当年这条缺口没有用例 ⇒ 这里钉死两条 URL 的形状。
    assert seen[0] == f"https://h{offline_boot.OFFLINE_RESUME_PATH}?course={COURSE}"
    for u, name in zip(seen[1:], ("weights.json", "opt.tar", "opt.delta"), strict=True):
        assert u.startswith(f"https://h{offline_boot.OFFLINE_RESUME_BLOB_PATH}?course={COURSE}&"), u
        assert u.endswith(f"&it=7&name={name}"), u

    # 顺利路径：三件落盘 + resume.json（含来源，供 run_loop 采纳时打日志）
    def ok_open(req: object, timeout: float = 0) -> _Resp:
        url = getattr(req, "full_url", "")
        if "name=" not in url:
            return _Resp(json.dumps(meta).encode("utf-8"))
        name = url.split("name=")[1]
        return _Resp(b'{"w":7}' if name == "weights.json" else b"x")

    _boot(monkeypatch, build_opener=lambda: SimpleNamespace(open=ok_open))
    got = offline_boot.fetch_resume("https://h", "t", COURSE, tmp_path / "ok", logs.append)
    assert got == tmp_path / "ok" and (got / "resume.json").exists()
    assert (got / "it-007" / "weights.json").read_bytes() == b'{"w":7}'
    assert (got / "it-007" / "opt.tar").exists() and (got / "it-007" / "row.json").exists()

    # hub 说没有 ⇒ None（正常应答，不是失败）
    _boot(
        monkeypatch,
        build_opener=lambda: SimpleNamespace(
            open=lambda req, timeout=0: _Resp(b'{"course": "c", "resume": null}')
        ),
    )
    assert offline_boot.fetch_resume("https://h", "t", COURSE, tmp_path / "none", logs.append) is None


def _fake_hub(
    meta: dict, *, bodies: dict[str, bytes], fail: tuple[str, ...] = ()
) -> SimpleNamespace:
    """造一个只认三条 URL 形状的假 hub（`name=`/`it=` 从查询串里读）。

    `bodies` 的键 = `"<it>:<name>"`（缺键 ⇒ 404 风格的 RuntimeError，与 `_resume_blob` 的容错路径一致）。
    """

    class _Resp:
        def __init__(self, body: bytes) -> None:
            self._body = body

        def read(self) -> bytes:
            return self._body

        def __enter__(self) -> _Resp:
            return self

        def __exit__(self, *_a: object) -> None:
            return None

    def open_(req: object, timeout: float = 0) -> _Resp:
        url = getattr(req, "full_url", "")
        if "name=" not in url:
            return _Resp(json.dumps(meta).encode("utf-8"))
        q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
        key = f"{q['it'][0]}:{q['name'][0]}"
        if key in fail or key not in bodies:
            raise RuntimeError(f"404-ish: {key}")
        return _Resp(bodies[key])

    return SimpleNamespace(open=open_)


def test_fetch_resume_follows_the_names_the_hub_advertises(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """hub 在 meta 里报**实际文件名**（`files`）⇒ 客户端照它取（不拿另一个名白撞一次）。

    为什么要有这个键：hub 树里名字跟着内容走（整份 `weights.json` / 旧数据的 `weights.delta`）；
    客户端固定写死一种名字，遇上另一种就是 404 ⇒ 整个锚点静默失效。落盘也照 hub 给的名字
    （`run_loop` 那边两态都认）。这里用整份名（2026-10-15 用户口径：hub 只交整份）。
    """
    meta = {
        "course": COURSE,
        "resume": {
            "it": 7,
            "run_id": "run-a",
            "source": "backfeed",
            "weights_fp": "a" * 64,
            "files": {"weights": "weights.json", "opt": "opt.tar", "row": "row.json"},
        },
    }
    seen: list[str] = []
    fake = _fake_hub(
        meta,
        bodies={
            "7:weights.json": b'{"w":7}',
            "7:opt.tar": b"x",
            "7:row.json": b"{}",
        },
    )
    inner = fake.open

    def open_(req: object, timeout: float = 0) -> object:
        seen.append(getattr(req, "full_url", ""))
        return inner(req, timeout)

    _boot(monkeypatch, build_opener=lambda: SimpleNamespace(open=open_))
    logs: list[str] = []
    got = offline_boot.fetch_resume("https://h", "t", COURSE, tmp_path / "r", logs.append)
    assert got == tmp_path / "r"
    assert (got / "it-007" / "weights.json").read_bytes() == b'{"w":7}'
    assert (got / "it-007" / "opt.tar").exists()
    names = [urllib.parse.parse_qs(urllib.parse.urlparse(u).query).get("name", [""])[0] for u in seen]
    assert names[1:4] == ["weights.json", "opt.tar", "row.json"], names  # [0] = 元信息那条

    # 旧 hub 没报 `files`（或者只留下 `*.delta`）⇒ 两个候选名各试一次，拿到就停。
    meta2 = {"course": COURSE, "resume": {"it": 7, "run_id": "run-a", "weights_fp": ""}}
    fake2 = _fake_hub(
        meta2,
        bodies={"7:weights.delta": b"BWD1-legacy", "7:opt.tar": b"x", "7:row.json": b"{}"},
    )
    _boot(monkeypatch, build_opener=lambda: SimpleNamespace(open=fake2.open))
    got2 = offline_boot.fetch_resume("https://h", "t", COURSE, tmp_path / "r2", logs.append)
    assert got2 == tmp_path / "r2"
    assert (got2 / "it-007" / "weights.delta").read_bytes() == b"BWD1-legacy"



# ─────────────────────────── 人工导入那条回程 ───────────────────────────


def test_deliver_import_merges_carried_eval_rows_into_the_course_ledger(tmp_path: Path) -> None:
    import zipfile

    from remote.deliver_zip import import_deliver_zip

    src = tmp_path / "deliver-c5-gae.zip"
    rows = [
        {"event": "eval", "iter": 3, "wver": "a" * 16, "stage": 0, "seed": 860001, "node": "cloud"},
        {"event": "eval", "iter": 3, "wver": "a" * 16, "stage": 0, "seed": 860002, "node": "cloud"},
        # summary 也要并：控制台的 eval 列只读它（2026-09-23 修）
        {"event": "eval_summary", "iter": 3, "wver": "a" * 16, "games": 400, "wins": 30},
    ]
    with zipfile.ZipFile(src, "w") as z:
        z.writestr("plan.json", "{}")
        z.writestr("manifest.json", "{}")
        z.writestr("state.json", json.dumps({"run_id": "run-x"}))
        z.writestr(f"{ArtifactStore.IT_PREFIX}003/weights.json", '{"w":3}')
        z.writestr(ArtifactStore.EVAL_LOG_NAME, "\n".join(json.dumps(r) for r in rows) + "\n")

    course_dir = tmp_path / "tmp" / COURSE
    got = import_deliver_zip(src, course_dir / "deliver", course=COURSE, log=_quiet)
    assert (got["eval_rows"], got["eval_summaries"]) == (2, 1), (
        "逐局行与 summary 都要并进课程账本（后者是控制台 eval 列的唯一数据源）"
    )
    ledger = course_dir / "eval_log.jsonl"
    merged = [json.loads(ln) for ln in ledger.read_text(encoding="utf-8").splitlines()]
    assert [r.get("seed") for r in merged] == [860001, 860002, None]
    assert merged[-1]["event"] == "eval_summary" and merged[-1]["games"] == 400

    # 再导一次（同一个包）⇒ 去重，两类都不会再写
    got2 = import_deliver_zip(src, course_dir / "deliver", course=COURSE, log=_quiet)
    assert (got2["eval_rows"], got2["eval_summaries"]) == (0, 0)
    assert len(ledger.read_text(encoding="utf-8").strip().splitlines()) == 3


def test_deliver_zip_without_eval_log_is_unaffected(tmp_path: Path) -> None:
    import zipfile

    from remote.deliver_zip import import_deliver_zip

    src = tmp_path / "deliver-c5-gae.zip"
    with zipfile.ZipFile(src, "w") as z:
        z.writestr(f"{ArtifactStore.IT_PREFIX}001/weights.json", '{"w":1}')
    course_dir = tmp_path / "tmp" / COURSE
    got = import_deliver_zip(src, course_dir / "deliver", course=COURSE, log=_quiet)
    assert got["eval_rows"] == 0 and not (course_dir / "eval_log.jsonl").exists()


# ─────────────────────────── 多课程（第 4 条） ───────────────────────────


def test_courses_of_accepts_string_list_and_comma_forms() -> None:
    assert offline_boot.courses_of({"course": "c5-gae"}) == ["c5-gae"]
    assert offline_boot.courses_of({"course": ["c5-gae", "c6-gae"]}) == ["c5-gae", "c6-gae"]
    assert offline_boot.courses_of({"course": "c5-gae, c6-gae"}) == ["c5-gae", "c6-gae"]
    # 去重保序（列表即执行顺序）；空白/逗号混写也认
    assert offline_boot.courses_of({"course": ["b", " a", "a", "b"]}) == ["b", "a"]
    for bad_cfg in ({}, {"course": []}, {"course": "  "}):  # type: ignore[var-annotated]
        with pytest.raises(SystemExit):
            offline_boot.courses_of(bad_cfg)
    for bad in ({"course": "a/b"}, {"course": ["../x"]}, {"course": "a" * 65}):
        with pytest.raises(SystemExit, match="非法"):
            offline_boot.courses_of(bad)


def test_multi_course_gets_its_own_work_dir_per_course(tmp_path: Path) -> None:
    """多课时逐课一层子目录：两门课共用 `<work>/run/` 会让第二门把第一门的产物当续跑点。"""
    cfg = {"work_dir": str(tmp_path / "wd")}
    assert offline_boot.course_work_dir(cfg, "a", multi=False) == tmp_path / "wd"
    assert offline_boot.course_work_dir(cfg, "b", multi=True) == tmp_path / "wd" / "b"
    # 缺省（没给显式 work_dir）逐课一层：单课与多课一致
    plain = {"download_dir": str(tmp_path / "dl")}
    assert offline_boot.course_work_dir(plain, "a", multi=False) == tmp_path / "dl" / "battle-offline" / "a"


# ─────────────────────────── 补传体带上本轮的评估行（一次性接线守卫） ───────────────────────────


def test_backfeed_body_includes_eval_rows_for_the_round(tmp_path: Path) -> None:
    """`_post_artifact` 的体里必须有 `eval_rows` —— 少了它，云上评的读数只能等整段结束。"""
    from remote.deliver_spec import OfflineDelivererSpec
    from remote.offline_deliver import OfflineDeliverer

    art = tmp_path / "art"
    store = ArtifactStore(art, run_id="run-x", log=_quiet)
    store.start({"start_it": 1, "end_it": 3, "pair_args": {}}, {"runId": "run-x"}, plan_sha256="s" * 64)
    store.checkpoint(2, weights_json=b'{"w":2}', opt_tar=b"o", row={"it": 2})
    (art / ArtifactStore.EVAL_LOG_NAME).write_text(
        "\n".join(
            json.dumps(r)
            for r in (
                {"event": "eval", "iter": 2, "wver": "a" * 16, "stage": 0, "seed": 1},
                # summary 一并随体（重投那次才有的那份）：控制台的 eval 列只认它
                {"event": "eval_summary", "iter": 2, "wver": "a" * 16, "games": 4, "wins": 1},
            )
        )
        + "\n",
        encoding="utf-8",
    )
    sent: list[dict] = []

    def opener(_url: str, raw: bytes, _headers: dict, _timeout: float) -> tuple[int, bytes]:
        sent.append(json.loads(raw.decode("utf-8")))
        return 200, b"{}"

    d = OfflineDeliverer(
        OfflineDelivererSpec(
            base_url="https://h",
            token="t",
            run_id="run-x",
            artifacts_dir=art,
            opener=opener,
            now_fn=time.time,
            log=_quiet,
        )
    )
    posted = d._post_artifact(2)
    assert posted
    assert sent and [r["event"] for r in sent[0]["eval_rows"]] == [
        "eval",
        "eval_summary",
        "eval_agg",
    ]
    assert sent[0]["it"] == 2 and sent[0]["weights_json"]


def test_deliverer_reposts_a_delivered_round_for_late_eval_rows(tmp_path: Path) -> None:
    """已投递的轮次仍可被**重投**（评估后到的读数）——hub 幂等但会并账。"""
    import threading

    from remote.deliver_spec import OfflineDelivererSpec
    from remote.offline_deliver import OfflineDeliverer

    art = tmp_path / "art"
    store = ArtifactStore(art, run_id="run-x", log=_quiet)
    store.start({"start_it": 1, "end_it": 3, "pair_args": {}}, {"runId": "run-x"}, plan_sha256="s" * 64)
    store.checkpoint(1, weights_json=b'{"w":1}', opt_tar=b"o", row={"it": 1})
    posted: list[int] = []
    reposted = threading.Event()

    def opener(_url: str, raw: bytes, _h: dict, _t: float) -> tuple[int, bytes]:
        posted.append(int(json.loads(raw.decode("utf-8"))["it"]))
        if len(posted) == 2:
            reposted.set()
        return 200, b"{}"

    class _ProbeOk(OfflineDeliverer):
        """探活不是本用例的被测面（不真打网络）；后台线程由公开 `start()` 启动。"""

        def probe(self, force: bool = False) -> bool:
            return True

    d = _ProbeOk(
        OfflineDelivererSpec(
            base_url="https://h",
            token="t",
            run_id="run-x",
            artifacts_dir=art,
            background=True,
            opener=opener,
            log=_quiet,
        )
    )
    d.start()
    try:
        sent_n = d._sync()
        assert sent_n == 1 and posted == [1], "首投按常规积压走"
        sent_n = d._sync()
        assert sent_n == 0 and posted == [1], "投过了就不再重复"
        d.submit_eval_round(1)
        assert reposted.wait(10), "评估落账后必须重投该轮（否则读数等段末）"
    finally:
        d.close()
    assert posted == [1, 1]
    assert d.sync() == 0 and posted == [1, 1], "重投只补一次（幂等，不刷屏）"
