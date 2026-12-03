"""biz/bc_config.py + trainer/bc_loop.py + biz/bc_ledger.py 纯函数 — BC 课程与编排器测试
（plan/bc-cloud-integration.plan.md §2/§6；R3-4 后编排体归 `trainer/bc_loop`）。
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest

from common.ports import PortPair
from worker.bc_config import (
    bc_corpus_identity_fp,
    load_bc_course,
    resolve_bc_course,
    round_seeds,
)
from worker.bc_dispatch import landed_pairs


def _set(monkeypatch, target, **over) -> None:
    """按名批量换模块属性（P0-8 第一百三十二刀）。

    本文件的 patch 面是 BC 派发 / 配置 schema / hub 线，全是公开位。
    """
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


def test_load_bc_c4_course_with_level_injection() -> None:
    """真实 BC 课程（bc-c4）：arena4 关卡注入 stages/difficulty/max_ticks/player。"""
    c = load_bc_course("bc-c4")
    assert c.kind == "bc"
    assert c.name == "bc-c4-distill"
    assert c.is_custom_stages  # arena4 内联自定义关 → 2000+i
    assert c.stage_ids == [2000]
    assert c.max_ticks == 2400
    assert c.player.lives == 1
    assert c.corpus.games_per_stage == 40
    assert c.corpus.wins_only is True
    assert c.train.arch == "student"
    assert c.train.value_coef == 0.0


def test_bc_course_rejects_env_keys_alongside_level(tmp_path: Path) -> None:
    """引用 level 后课程侧重复声明环境键 = 配置冲突 raise（与 RL 课程同规）。"""
    p = tmp_path / "bad.bc.jsonc"
    p.write_text(
        json.dumps({"name": "bad", "level": "arena4", "difficulty": "classic"}),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="difficulty"):
        load_bc_course(str(p))


def test_bc_course_extra_forbid(tmp_path: Path) -> None:
    p = tmp_path / "typo.bc.jsonc"
    p.write_text(json.dumps({"name": "t", "epocs": 5}), encoding="utf-8")
    from pydantic import ValidationError

    with pytest.raises(ValidationError):  # extra=forbid（拼错键响亮报错）
        load_bc_course(str(p))


def test_bc_corpus_identity_fp_semantics() -> None:
    c = load_bc_course("bc-c4")
    fp = bc_corpus_identity_fp(c)
    assert len(fp) == 64
    # train 超参 / 预算 / 路径不构成语料身份（与 D14 分类学一致）
    import copy

    d = json.loads(json.dumps(c.model_dump()))
    d2 = copy.deepcopy(d)
    d2["train"]["epochs"] = 999
    d2["iters"] = 7
    d2["out"] = "tmp/other/weights.json"
    from worker.bc_config import BcCourseConfig

    c2 = BcCourseConfig(**d2)
    assert bc_corpus_identity_fp(c2) == fp
    # 语料参数变化 = 身份变化
    d3 = copy.deepcopy(d)
    d3["corpus"]["games_per_stage"] = 41
    c3 = BcCourseConfig(**d3)
    assert bc_corpus_identity_fp(c3) != fp


def test_bc_corpus_identity_fp_covers_obs_schema(monkeypatch: pytest.MonkeyPatch) -> None:
    """★ schema 必须在语料身份里（2026-09-13 修复的回归锁）。

    为什么致命：agent 结果缓存键 = `iterId:mode:kind:stage:seed`（common/distribution.py:813，
    不含 codehash），而 BC 的 iterId = `bc-it{it}-{fp12}`（bc_dispatch.py:109）**既不含
    课程名也不含 runId**。身份里漏掉 schema ⇒ v2→v3 的 MAJOR bump 后重跑同一课程 fp 逐字
    不变 ⇒ 同一 iterId ⇒ 节点直接回放旧 era 的 shard，v3 编码器一次都跑不到。
    """
    import common.schema

    c = load_bc_course("bc-c4")
    fp = bc_corpus_identity_fp(c)

    # ① 旧（不含 schema）时代的 fp —— 就是会被回放的那个 iterId 分量。修复后必须不同。
    assert not fp.startswith("f60406b20e78"), "fp 仍是旧 era 值 ⇒ 旧缓存会被回放"

    # ② 语料参数不同 ⇒ 身份必须不同。2026-09-14 前 bc-c4-v3 与 bc-c4 参数逐字相同
    #    （同一语料在 v3 上重跑 ⇒ 同 fp）；此后 bc-c4-v3 按「资源充裕」放大到
    #    300 局 / 150 epoch / auto fire_pos_weight —— 已是**另一份语料**，fp 必须变。
    #    （若将来把两者参数改回全同，本断言应改回 `==`。）
    assert bc_corpus_identity_fp(load_bc_course("bc-c4-v3")) != fp

    # ③ schema 的两个分量各自都在 payload 里（改任一个，身份必须变）。
    _set(monkeypatch, common.schema, OBS_SCHEMA_MAJOR=common.schema.OBS_SCHEMA_MAJOR + 1)
    assert bc_corpus_identity_fp(c) != fp
    _set(monkeypatch, common.schema, SCHEMA_FINGERPRINT="deadbeef")
    assert bc_corpus_identity_fp(c) != fp


def test_round_seeds_rotation() -> None:
    c = load_bc_course("bc-c4")
    r1 = round_seeds(c, 1)
    assert r1[0] == 1 and len(r1) == 40
    r2 = round_seeds(c, 2)
    assert r2[0] == 1 + c.corpus.seed_rotate  # §15.1 语料轮转
    assert not (set(r1) & set(r2))  # seed_rotate=64 > games=40 → 轮间严格不重


def test_resolve_bc_course_missing_fail_loud() -> None:
    with pytest.raises(FileNotFoundError):
        resolve_bc_course("no-such-bc-course-xyz")


def test_landed_pairs_reads_manifest(tmp_path: Path) -> None:
    d = tmp_path / "it1"
    shard = d / "bc_s2000_seed7"
    shard.mkdir(parents=True)
    (shard / "manifest.json").write_text(json.dumps({"stage": 2000, "seed": 7}), encoding="utf-8")
    (d / "bc_s2000_seed8").mkdir()  # 缺 manifest → 不算落盘
    assert landed_pairs(d) == {(2000, 7)}


def test_bc_collect_rejects_empty_collect_corpus(tmp_path: Path) -> None:
    """2026-11-21 g8-god-bc 事故回归：collect + games_per_stage=0 必须响亮拒。

    旧行为打"语料已齐（0 shards on disk）"后继续发布 ⇒ 发布端扫不到 shard ⇒
    serve 重试 5 次 abort 本课，日志里看不出真因，云机 worker 只能一直空转。
    这是配置错误的第一现场，绝不能放行到发布链。
    """
    from worker.bc_collect import CollectSpec, collect_corpus
    from worker.bc_dispatch import BcDispatchError

    c = load_bc_course("bc-c4")
    c = c.model_copy(
        update={
            "corpus": c.corpus.model_copy(
                update={"source": "collect", "games_per_stage": 0}
            )
        }
    )
    with pytest.raises(BcDispatchError, match="不可能的合法状态"):
        collect_corpus(
            CollectSpec(
                c,
                "course-fp",
                "corpus-fp",
                1,
                tmp_path / "it1",
                smoke=False,
                cfg=None,
                log=lambda _m: None,
            )
        )


def test_bc_ledger_completed_rounds(tmp_path: Path) -> None:
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from worker import bc_ledger

    j = tmp_path / "training_log.jsonl"
    j.write_text(
        "\n".join(
            [
                json.dumps({"event": "job_pending", "job_id": "a", "it": 1}),
                json.dumps({"event": "bc_round_completed", "it": 1}),
                json.dumps({"event": "job_completed", "job_id": "a"}),
                "not json",
                json.dumps({"event": "bc_round_completed", "it": "bad"}),
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    assert bc_ledger.completed_rounds(j) == {1}
    assert bc_ledger.completed_rounds(tmp_path / "missing.jsonl") == set()


def test_bc_loop_smoke_overrides() -> None:
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from trainer import bc_loop

    c = load_bc_course("bc-c4")
    ov = bc_loop.smoke_overrides(c)
    assert ov["games_per_stage"] == 1
    assert ov["max_ticks"] <= 300
    assert ov["epochs"] == 1


# ------------------------------------------------------------------ 节点熔断


def _loss_skipped_manifest(stage: int, seed: int):
    """合法的 wins-only 败局容器（validate_result 的 loss-skip 分支）。"""
    from common.distribution import BC_COLLECTOR, BC_WVER

    return {
        "wver": BC_WVER,
        "collector": BC_COLLECTOR,
        "kept": False,
        "stage": stage,
        "seed": seed,
        "outcome": "loss",
        "nSamples": 0,
    }


def test_bc_dispatch_trips_broken_node_and_requeues(tmp_path: Path, monkeypatch) -> None:
    """2026-09-14 mac 事故回归：单节点连续真失败 → 本轮熔断，剩余任务改派健康节点。"""
    from worker import bc_dispatch as D

    calls: dict[str, int] = {"bad": 0, "good": 0}

    def fake_fetch(spec, *args, **kw):
        kw = dict(spec.__dict__)
        url = spec.url
        nid = "bad" if "bad" in url else "good"
        calls[nid] += 1
        if nid == "bad":
            raise D.common.distribution.DistError(
                0, "TypeError: undefined is not an object (evaluating 's.obs')"
            )
        return _loss_skipped_manifest(int(kw["stage"]), int(kw["seed"])), {}

    _set(monkeypatch, D, fetch_task=fake_fetch)
    msgs: list[str] = []
    tasks = [(2000, s) for s in range(1, 13)]
    nodes = [
        {"id": "bad", "url": "http://bad", "concurrency": 2, "enabled": True},
        {"id": "good", "url": "http://good", "concurrency": 2, "enabled": True},
    ]
    stats = D.dispatch_bc_corpus(
        D.BcDispatchSpec(
            tasks=tasks,
            out_dir=tmp_path,
            it=1,
            corpus_fp="cfp",
            course_fp="xfp",
            difficulty="hard",
            max_ticks=100,
            nodes=nodes,
            node_fail_limit=3,
            # 熔断后的让位等待缺省 2s（生产配速）；本用例的节点是打桩的，没有任何真延迟，
            # 放回队列是轮开始后几毫秒内的事——8 轮（0.4s）已有百倍余量（实测 set 4/8/16/40
            # 四档的 games/failed/改派行完全一致）。§14 先例：测试侧拧小配速旋钮、生产缺省不变
            # （不拧的话每个健康节点槽都要空等满 2s = 本用例的全部耗时）。
            tripped_idle_polls=8,
            log=msgs.append,
        )
    )
    # 熔断：坏节点被摘掉并在统计里点名
    assert stats["failed_nodes"] == ["bad"]
    assert any("熔断" in m for m in msgs)
    # 全部任务有归宿（games + failed == 任务数），没有静默漏采
    assert stats["games"] + stats["failed"] == len(tasks)
    # ★ 被放回的任务必须真的被健康节点接手（而不是拖到收尾时被对账成 failed）——这条
    # 把上面那个让位旋钮钉住：窗口拧得太小时，余下的任务会走到「未被任何节点消费」
    # 那条收尾日志，这里就红（否则games+failed==任务数 依旧成立，旋钮拧坏也看不出来）。
    assert not any("未被任何节点消费" in m for m in msgs), msgs
    assert any("改派其它节点" in m for m in msgs), "没有被放回的任务：前提没成立"
    # 熔断生效：坏节点最多吃掉「阈值 × 槽位」个任务（每次 2 attempt），不再霸占整轮
    assert calls["bad"] <= 3 * 2 * 2, f"熔断太晚：bad 被调用 {calls['bad']} 次"
    assert calls["bad"] < len(tasks) * 2, "熔断后坏节点仍在霸占任务"
    # 全部任务有归宿（成功 + 失败 == 任务数），没有静默漏采
    assert stats["games"] + stats["failed"] == len(tasks)
    # 熔断后的任务改派给了健康节点
    assert calls["good"] == stats["games"]
    assert stats["games"] >= len(tasks) - calls["bad"]


def test_bc_dispatch_failfast_disabled_keeps_old_behavior(tmp_path: Path, monkeypatch) -> None:
    """node_fail_limit=0：关闭熔断（所有节点都试，行为与旧版一致）。"""
    from worker import bc_dispatch as D

    seen: list[str] = []

    def fake_fetch(spec, *args, **kw):
        dict(spec.__dict__)
        url = spec.url
        seen.append(url)
        raise D.common.distribution.DistError(0, "boom")

    _set(monkeypatch, D, fetch_task=fake_fetch)
    stats = D.dispatch_bc_corpus(
        D.BcDispatchSpec(
            tasks=[(2000, 1)],
            out_dir=tmp_path,
            it=1,
            corpus_fp="cfp",
            course_fp="xfp",
            difficulty="hard",
            max_ticks=100,
            nodes=[{"id": "bad", "url": "http://bad", "concurrency": 1, "enabled": True}],
            node_fail_limit=0,
            log=lambda _m: None,
        )
    )
    assert stats["failed"] == 1
    assert stats["failed_nodes"] == []
    assert len(seen) == 2  # attempt 1 + 2


def test_bc_dispatch_busy_is_not_a_node_fault(tmp_path: Path, monkeypatch) -> None:
    """busy（并发槽满）不计入失败 streak —— 否则健康节点会被误熔断。"""
    from worker import bc_dispatch as D

    calls = {"n": 0}

    def fake_fetch(spec, *args, **kw):
        kw = dict(spec.__dict__)
        calls["n"] += 1
        if int(kw["seed"]) == 1:  # seed1 一直 busy；其余正常
            raise D.common.distribution.DistError(0, "busy")
        return _loss_skipped_manifest(int(kw["stage"]), int(kw["seed"])), {}

    _set(monkeypatch, D, fetch_task=fake_fetch)
    stats = D.dispatch_bc_corpus(
        D.BcDispatchSpec(
            tasks=[(2000, 1), (2000, 2), (2000, 3)],
            out_dir=tmp_path,
            it=1,
            corpus_fp="cfp",
            course_fp="xfp",
            difficulty="hard",
            max_ticks=100,
            nodes=[{"id": "n1", "url": "http://n1", "concurrency": 1, "enabled": True}],
            node_fail_limit=2,
            busy_retry_limit=2,  # 背压上限（测试提速）
            busy_backoff_sec=0.01,
            log=lambda _m: None,
        )
    )
    # busy 不计入节点故障 ⇒ 不熔断（否则并发槽满的健康节点会被误摘）
    assert stats["failed_nodes"] == []
    assert stats["failed"] == 1  # 背压上限用尽后仍 busy 才算失败
    assert stats["games"] == 2


def test_bc_dispatch_busy_backpressure_then_success(tmp_path: Path, monkeypatch) -> None:
    """背压回归（2026-09-14）：短暂槽满 → 退避重排后成功，绝不记 failed。

    事故形态：40 局瞬间推送，节点并发槽占满，溢出任务两次「立刻重试」都撞 busy
    ⇒ 直接计 failed（实测 7 局）⇒ BcDispatchError 把整轮训练打死。
    """
    from worker import bc_dispatch as D

    state = {"busy": 3}

    def fake_fetch(spec, *args, **kw):
        kw = dict(spec.__dict__)
        if state["busy"] > 0:
            state["busy"] -= 1
            raise D.common.distribution.DistError(0, "busy")
        return _loss_skipped_manifest(int(kw["stage"]), int(kw["seed"])), {}

    _set(monkeypatch, D, fetch_task=fake_fetch)
    msgs: list[str] = []
    stats = D.dispatch_bc_corpus(
        D.BcDispatchSpec(
            tasks=[(2000, 1), (2000, 2)],
            out_dir=tmp_path,
            it=1,
            corpus_fp="cfp",
            course_fp="xfp",
            difficulty="hard",
            max_ticks=100,
            nodes=[{"id": "n1", "url": "http://n1", "concurrency": 1, "enabled": True}],
            node_fail_limit=2,
            busy_retry_limit=6,
            busy_backoff_sec=0.01,
            log=msgs.append,
        )
    )
    assert stats["failed"] == 0
    assert stats["games"] == 2
    assert stats["failed_nodes"] == []
    assert any("背压" in m for m in msgs)


def test_bc_loop_finish_all_rounds_writes_run_complete(tmp_path: Path) -> None:
    """2026-09-14 回归：BC 全轮完成的收尾必须同时做两件事 ——

    ① 打含 `ALL DONE` 的**尾行**：console exit-watchdog 用 `tailNormalCompletion`
      （日志尾行 includes('ALL DONE')，大小写敏感）判「正常完成」；原来只打小写
      `all rounds done` ⇒ BC 正常跑完被标「TrainingLoop 意外退出」（实测 07:32）。
    ② 落 `run_complete` 账本事件：console「✅ 训练已完成」横幅的派生源。
    """
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from trainer import bc_loop

    j = tmp_path / "training_log.jsonl"
    msgs: list[str] = []
    bc_loop.finish_all_rounds(j, 3, log=msgs.append)
    assert any("ALL DONE" in m for m in msgs)
    last = [ln for ln in j.read_text(encoding="utf-8").splitlines() if ln.strip()][-1]
    e = json.loads(last)
    assert e["event"] == "run_complete"
    assert e["iter"] == 3 and e["iters"] == 3
    assert "BC" in e["reason"]
    # 2026-09-14：收尾必须提示「云机可释放」（pull 架构下不给无 job 的 worker 发假停机令）
    assert any("云机可释放" in m for m in msgs)


# ------------------------------------------------------- 2026-09-14 可行动项


def test_wait_bc_round_zero_wait_sec_means_unlimited(tmp_path: Path, monkeypatch) -> None:
    """`--wait-sec 0` = 无上限（2026-09-14 用户定案）：排队中的 job 不能被"0 秒"判死。

    背景：BC 时长不可预测（语料 × epochs），而超时中断要重发 job ⇒ bc-resume 按 jid
    存 ⇒ 拿不到旧进度 ⇒ 从头训。所以默认改成无上限，用「无进展告警」兜底。
    """
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from remote import hub_http
    from trainer import bc_loop

    calls = {"n": 0}

    def fake_request(_base: str, _token: str, path: str, timeout: float = 0.0):
        if path.endswith("/result"):
            calls["n"] += 1
            if calls["n"] < 3:  # 头两轮：仍在排队（404）
                return 404, b"{}"
            return 200, json.dumps({"job_id": "j1", "metrics": {}}).encode("utf-8")
        return 404, b"{}"

    # 注入点 = HTTP 面的所有者（`bc_ingest` 向它取 `_request`）。
    _set(monkeypatch, hub_http, WIRE=PortPair(fake_request))
    _set(monkeypatch, bc_loop.time, sleep=lambda _s: None)  # 免真等 poll_sec

    out = bc_loop.wait_bc_round(
        bc_loop.WaitBcSpec(
            hub_url="http://hub",
            token="t",
            jid="j1",
            jsonl_path=tmp_path / "training_log.jsonl",
            it=1,
            course=load_bc_course("bc-c4-v3"),
            cfg=None,
            wait_sec=0.0,
        ),
        log=lambda _m: None,
    )
    assert out["job_id"] == "j1"
    assert calls["n"] == 3


def test_finish_all_rounds_issues_cloud_halt(tmp_path: Path, monkeypatch) -> None:
    """任务完成后执行停机操作（2026-09-14 用户定案）：向本课 hub 下发 halt=True。"""
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from remote import hub_client
    from trainer import bc_loop

    # `set_cloud_halt` 的调用点（`bc_loop.finish_all_rounds` 内的延迟 import）仍走
    # `hub_client` 的转发名 ⇒ 这里照旧 patch 它（不是 `_request` 那一档）。

    seen: dict = {}

    def fake_halt(
        base_url: str,
        token: str,
        halt: bool,
        timeout: float = 15.0,
        log=None,
        course: str = "",
        if_idle: bool = False,
    ) -> bool:
        seen.update(base=base_url, token=token, halt=halt, course=course, if_idle=if_idle)
        return True

    _set(monkeypatch, hub_client, set_cloud_halt=fake_halt)
    msgs: list[str] = []
    bc_loop.finish_all_rounds(
        tmp_path / "training_log.jsonl",
        1,
        hub_url="http://hub",
        token="t",
        course="bc-c4-v3",
        log=msgs.append,
    )
    assert seen == {
        "base": "http://hub",
        "token": "t",
        "halt": True,
        "course": "bc-c4-v3",
        "if_idle": True,
    }
    assert any("停机操作已执行" in m for m in msgs)
    assert any("云机可释放" in m for m in msgs)

    # 非 hub 传输（local/push）不得假装停机
    msgs2: list[str] = []
    bc_loop.finish_all_rounds(tmp_path / "l2.jsonl", 1, log=msgs2.append)
    assert any("停机操作跳过" in m for m in msgs2)


def test_bc_run_start_event_is_segmentation_anchor() -> None:
    """2026-09-14 混轮修复：`run_start` 是 console 的**分段锚**。

    同一份 training_log.jsonl 被多轮复用（traj 不变、只换语料口径）⇒ 两轮 bc_epoch
    同挂 it=1 ⇒ console 面板把它们拼成一条曲线（实测上一轮 59 行 + 本轮 150 行）。
    console 侧靠本事件的 `event` 定位最后一段，故字段不能随意改名。
    """
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from trainer import bc_loop

    c = load_bc_course("bc-c4-v3")
    e = bc_loop.bc_run_start_event(c, "bc-c4-v3", run_id="bc-unit-test")
    assert e["event"] == "run_start"
    assert e["runId"] == "bc-unit-test"
    assert e["course"] == "bc-c4-v3"
    assert e["epochs"] == int(c.train.epochs)
    assert e["seed"] == int(c.train.seed)  # R1 两臂的同一口径锚
    assert e["fire_pos_weight"] == c.train.fire_pos_weight
    assert isinstance(e["ts"], float)


def test_bc_job_extra_keeps_auto_fire_pos_weight() -> None:
    """2026-09-14 事故回归：job `extra` 必须**原值直传**课程配置。

    `fire_pos_weight` 曾被写成 `float(course.train.fire_pos_weight)`，而课程值允许
    `"auto"` ⇒ `float("auto")` 抛 ValueError ⇒ BC 采完语料 publish 时直接崩。
    """
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from trainer import bc_loop

    c = load_bc_course("bc-c4-v3")
    ex = bc_loop.bc_job_extra(c, 2)
    assert ex["fire_pos_weight"] == "auto"  # 原值，不被 float 化
    assert ex["train_seed"] == int(c.train.seed)
    assert ex["arch"] == str(c.train.arch)
    assert ex["notes"].endswith("it=2 smoke=False")
    assert ex.get("course_key") is None  # 空串不添键（旧调用字节不变）
    assert bc_loop.bc_job_extra(c, 2, course_key="bc-c4-v3")["course_key"] == "bc-c4-v3"
    # 数字型配置同样原样透传
    c2 = c.model_copy(update={"train": c.train.model_copy(update={"fire_pos_weight": 3.5})})
    assert bc_loop.bc_job_extra(c2, 1)["fire_pos_weight"] == 3.5


def test_resolve_bc_seed_prefers_course_seed() -> None:
    """R1 前置：BC job 的 `train_seed`（课程 train.seed）必须优先于 per-job 种子。

    旧行为下云端 BC 用 `job_seed(runId, it, init_weights_fp)`，runId 每轮都变 ⇒
    ① 同课程重跑不可复现；② v2/v3 两臂 seed 不同 ⇒ val 划分不同 ⇒ val_loss 不可比。
    键名用 `train_seed`：manifest 里 `seed` 已有 hex per-job 占位的历史口径
    （tests/test_bc_epoch_e2e.py 的 fixture），不复用避免歧义。
    """
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from remote.worker import resolve_bc_seed

    base = {"runId": "bc-abc", "it": 1, "init_weights_fp": "bc", "seed": "1a2b3c4d"}
    per_job, src1 = resolve_bc_seed(dict(base))
    assert src1 == "per-job" and isinstance(per_job, int)
    # 同 runId 重发 → 同一种子（D5 幂等语义保持不变）
    assert resolve_bc_seed(dict(base)) == (per_job, "per-job")
    # 显式课程 seed 优先且稳定
    with_seed = dict(base, train_seed=1234)
    assert resolve_bc_seed(with_seed) == (1234, "course")
    assert resolve_bc_seed(dict(with_seed)) == (1234, "course")
    # seed=0 也要被当作"显式指定"（0 是合法种子，不能用 falsy 判断吞掉）
    assert resolve_bc_seed(dict(base, train_seed=0)) == (0, "course")


def test_resolve_fire_pos_weight() -> None:
    """fire 头正例权重解析：auto = 训练集 neg/pos；数字直用；0/None 关闭。

    从 `train.bc_core` 取（2026-09-26）：那是这个纯函数的**家**，`train/bc.py` 只是再导出；
    从 `train.bc` 取会把整个训练器的 torch 拖进本用例（本文件其余用例都不需要 torch）。
    """
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from worker.train.bc_core import resolve_fire_pos_weight

    counts = {"move": {}, "fire": {0: 5969, 1: 473}}
    assert abs(resolve_fire_pos_weight("auto", counts) - 5969 / 473) < 1e-9
    assert resolve_fire_pos_weight("auto", counts) == resolve_fire_pos_weight("AUTO", counts)
    assert resolve_fire_pos_weight(3.5, counts) == 3.5
    # 本机 CLI 路径把配置值 str() 后传参 ⇒ 字符串数字必须能用（"0.0"/"3.5"）
    assert resolve_fire_pos_weight("3.5", counts) == 3.5
    assert resolve_fire_pos_weight("0.0", counts) == 0.0
    assert resolve_fire_pos_weight(0, counts) == 0.0
    assert resolve_fire_pos_weight(None, counts) == 0.0
    with pytest.raises(ValueError):
        resolve_fire_pos_weight("nope", counts)
    # 没有正例时不炸（权重退化为 0 = 关闭）
    assert resolve_fire_pos_weight("auto", {"fire": {0: 10}}) == 0.0


def test_bc_c4_v3_corpus_scaled_up() -> None:
    """2026-09-14：bc-c4-v3 课程按用户指令放大语料与轮次（CPU/GPU 资源充裕）。

    原口径 40 局 × 60 epoch ⇒ kept 29 局 / 6442 样本，70k 参数学生 11 轮进平台。
    """
    c = load_bc_course("bc-c4-v3")
    assert c.corpus.games_per_stage >= 300
    assert c.corpus.seed_rotate >= c.corpus.games_per_stage  # 多轮种子不重叠
    assert c.train.epochs >= 150
    assert str(c.train.fire_pos_weight) == "auto"
    assert c.eval.games_per_stage >= 30
    assert c.train.seed == 1234  # R1 两臂统一口径的锚


# --------------------------------------------------
# 课程 `eval` 块（2026-09-13 BC 每-epoch 评估；2026-09-26 自 test_bc_epoch_resume 分家）
# --------------------------------------------------


def test_bc_course_eval_block_multi_level() -> None:
    from worker.bc_config import load_bc_course

    c = load_bc_course("bc-c4")
    assert c.eval.enabled is True
    assert c.eval.every_epochs == 10
    assert c.eval.games_per_stage == 10
    assert c.eval.levels == ["arena4", "arena6"]  # 多地图

def test_bc_course_eval_block_default_off() -> None:
    from worker.bc_config import load_bc_course

    assert load_bc_course("bc-e2e").eval.enabled is False  # 夹具不配 eval


def test_bc_train_init_from_and_auto_stop_defaults() -> None:
    """warm-start 缺省关：init_from 空（从随机起）+ auto_stop 关（收官不清标记）。"""
    from worker.bc_config import load_bc_course

    c = load_bc_course("bc-c4")
    assert c.train.init_from == ""
    assert c.auto_stop is False


def test_bc_train_init_from_parses(tmp_path: Path) -> None:
    """train.init_from 透传（路径语义由发布端 resolve，配置层只收字符串）。"""
    import json as _json

    from worker.bc_config import load_bc_course

    p = tmp_path / "w.bc.jsonc"
    w = tmp_path / "w.json"
    w.write_text("{}", encoding="utf-8")
    p.write_text(
        _json.dumps({"name": "w", "train": {"init_from": str(w)}, "auto_stop": True}),
        encoding="utf-8",
    )
    c = load_bc_course(str(p))
    assert c.train.init_from == str(w)
    assert c.auto_stop is True


def test_bc_course_bc_and_init_from_must_agree(tmp_path: Path) -> None:
    """顶层 bc 与控制台要读的起点必须同源；两侧都写时不一致就拒课。"""
    import json as _json

    from worker.bc_config import load_bc_course

    w = tmp_path / "w.json"
    w.write_text("{}", encoding="utf-8")

    ok = tmp_path / "ok.bc.jsonc"
    ok.write_text(
        _json.dumps({"name": "ok", "bc": str(w), "train": {"init_from": str(w)}}),
        encoding="utf-8",
    )
    assert load_bc_course(str(ok)).bc == str(w)

    bad = tmp_path / "bad.bc.jsonc"
    other = tmp_path / "other.json"
    other.write_text("{}", encoding="utf-8")
    bad.write_text(
        _json.dumps({"name": "bad", "bc": str(w), "train": {"init_from": str(other)}}),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match=r"bc 与 train.init_from 不一致"):
        load_bc_course(str(bad))


# ── 环境覆盖（2026-10-28，docs/nn/training-stack.md §49）──────────────────────────
# BC 课程与 RL 课程共用 `biz.course_resolve.apply_level_file`：挑关/敌数/命/星/max_ticks
# 四个覆盖键 + max_ticks 在两条加载链上逐字同规。分叉的两份实现会在下一次改动时漂移
# （2026-09-07 ent_break 前科：漏映射 = 静默失效），所以这里锁的是「同一份规则」。


def test_bc_course_env_overrides_share_rl_rule(tmp_path: Path) -> None:
    p = tmp_path / "ov.bc.jsonc"
    p.write_text(
        json.dumps(
            {
                "kind": "bc",
                "name": "ov-bc",
                "level": "classic35",
                "stage_select": "23,9",
                "enemies": 5,
                "lives": 2,
                "star": 1,
                "max_ticks": 5000,
            }
        ),
        encoding="utf-8",
    )
    c = load_bc_course(str(p))
    assert c.stage_ids == [2000, 2001]  # 顺序即新关序，id 从 2000 重编号
    stages = c.stages
    assert isinstance(stages, list)
    assert [s.get("name") for s in stages if isinstance(s, dict)] == [
        "Ramparts",
        "Twin Towers",
    ]
    assert all(isinstance(s, dict) and s.get("count") == 5 for s in stages)
    assert c.player.lives == 2 and c.player.level == 1
    assert c.max_ticks == 5000

    plain = tmp_path / "plain.bc.jsonc"
    plain.write_text(
        json.dumps({"kind": "bc", "name": "plain-bc", "level": "classic35"}),
        encoding="utf-8",
    )
    assert bc_corpus_identity_fp(c) != bc_corpus_identity_fp(load_bc_course(str(plain)))


def test_bc_course_overrides_without_level_raise(tmp_path: Path) -> None:
    """没有 `level` 却写覆盖键 ⇒ 响亮拒（它们是「从关卡取环境」的修饰语）。"""
    p = tmp_path / "no-lvl.bc.jsonc"
    p.write_text(
        json.dumps({"kind": "bc", "name": "x", "stages": "0-1", "lives": 1}),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="没有 `level`"):
        load_bc_course(str(p))


# ── action_v6 单源 / label_mode 进指纹（2026-11-05 评审 B4）────────────────────


def test_bc_action_v6_top_level_is_single_source(tmp_path: Path) -> None:
    """顶层 `action_v6` 是唯一事实源；`bc_job_extra` 也必须读解析值。"""
    p = tmp_path / "v6.bc.jsonc"
    p.write_text(
        json.dumps(
            {
                "kind": "bc",
                "name": "v6",
                "action_v6": True,
                "corpus": {"games_per_stage": 0},
            }
        ),
        encoding="utf-8",
    )
    c = load_bc_course(str(p))
    assert c.action_v6 is True
    assert c.resolved_action_v6 is True

    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from trainer import bc_loop

    assert bc_loop.bc_job_extra(c, 1)["action_v6"] is True


def test_bc_action_v6_conflict_raises(tmp_path: Path) -> None:
    """顶层与显式 `train.action_v6` 不同 ⇒ 响亮报错（不静默覆盖）。"""
    for top, train in ((True, False), (False, True)):
        p = tmp_path / f"conflict-{top}.bc.jsonc"
        p.write_text(
            json.dumps(
                {"kind": "bc", "name": "c", "action_v6": top, "train": {"action_v6": train}}
            ),
            encoding="utf-8",
        )
        with pytest.raises(ValueError, match="action_v6 冲突"):
            load_bc_course(str(p))


def test_bc_v6_one_smoke_course_is_valid() -> None:
    """P3 示例课：1 关 × 20 局 / 1 epoch，v6 三件套齐（action_v6 / policy_extra / 标签权重）。"""
    c = load_bc_course("bc-v6-one")
    assert c.action_v6 is True
    assert c.stage_ids == [0]
    assert c.corpus.games_per_stage == 20
    assert c.corpus.label_mode == "argmax"
    assert c.corpus.label_policy.endswith("z7-maze.it0.json")
    assert c.train.epochs == 1 and c.train.policy_extra is True
    assert c.eval.every_epochs == 0
    assert c.auto_stop is True


def test_bc_action_v6_backward_compat_from_train_key() -> None:
    """存量 `bc-v6-train` 只写 `train.action_v6`：仍解析为 v6，不要求改课程文件。"""
    c = load_bc_course("bc-v6-train")
    assert c.action_v6 is None
    assert c.resolved_action_v6 is True

    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from trainer import bc_loop

    assert bc_loop.bc_job_extra(c, 1)["action_v6"] is True


def test_bc_corpus_identity_fp_v6_label_mode_conditional() -> None:
    """`label_mode` 只在 v6 进指纹：legacy 不变，v6 的 argmax/sampled 必须不同。"""
    legacy = load_bc_course("bc-c4")
    fp = bc_corpus_identity_fp(legacy)
    legacy_sampled = legacy.model_copy(
        update={"corpus": legacy.corpus.model_copy(update={"label_mode": "sampled"})}
    )
    assert bc_corpus_identity_fp(legacy_sampled) == fp

    v6 = load_bc_course("bc-v6-train")
    fp_v6 = bc_corpus_identity_fp(v6)
    v6_sampled = v6.model_copy(
        update={"corpus": v6.corpus.model_copy(update={"label_mode": "sampled"})}
    )
    assert bc_corpus_identity_fp(v6_sampled) != fp_v6
    v6_off = v6.model_copy(update={"action_v6": False})
    assert bc_corpus_identity_fp(v6_off) != fp_v6


def test_bc_shard_lineage_prefers_corpus_fp_over_file_sha(tmp_path: Path) -> None:
    """改课程 train 块/注释（course_fp 变）不应让已采 shard 失配——D14 首分支比 corpus_fp。

    这条锁的是 2026-11-05 评审 B1：`bc_dispatch` 已同时写 `course_fp`/`corpus_fp`，
    P5 不需要再补；只有 RL 血缘/手工改过 manifest 的存量 shard 才走 course_fp 回退。
    """
    from remote.hub_client import BcShardScanSpec, iter_bc_shard_dirs

    round_dir = tmp_path / "bc-data" / "it1"
    keep = round_dir / "bc_s2000_seed1"
    keep.mkdir(parents=True)
    (keep / "manifest.json").write_text(
        json.dumps(
            {
                "stage": 2000,
                "seed": 1,
                "course_fp": "old-file-sha",
                "corpus_fp": "stable-corpus-fp",
            }
        ),
        encoding="utf-8",
    )
    foreign = round_dir / "bc_s2000_seed2"
    foreign.mkdir()
    (foreign / "manifest.json").write_text(
        json.dumps(
            {
                "stage": 2000,
                "seed": 2,
                "course_fp": "old-file-sha",
                "corpus_fp": "other-corpus-fp",
            }
        ),
        encoding="utf-8",
    )
    got = iter_bc_shard_dirs(
        BcShardScanSpec(traj_dir=tmp_path, it=1, course_fp="new-file-sha", corpus_fp="stable-corpus-fp")
    )
    assert [p.name for p in got] == ["bc_s2000_seed1"]  # 改文件字节仍放行；异血缘剔除


# ------------------------------------------------ v6 采集（G2，2026-11-05）


def _v6_course_file(tmp_path: Path, *, label_policy: str = "", games: int = 1) -> Path:
    p = tmp_path / "v6.bc.jsonc"
    corpus: dict[str, object] = {"games_per_stage": games, "label_mode": "argmax"}
    if label_policy:
        corpus["label_policy"] = label_policy
    d = {
        "kind": "bc",
        "name": "v6-test",
        "action_v6": True,
        "corpus": corpus,
    }
    p.write_text(json.dumps(d), encoding="utf-8")
    return p


def test_bc_v6_collection_requires_label_policy(tmp_path: Path) -> None:
    """v6 采集必须有标签权重；纯训练课（games_per_stage=0）不强制。"""
    p = _v6_course_file(tmp_path)
    with pytest.raises(ValueError, match="label_policy"):
        load_bc_course(str(p))

    w = tmp_path / "label.json"
    w.write_text("{}", encoding="utf-8")
    p = _v6_course_file(tmp_path, label_policy=str(w))
    c = load_bc_course(str(p))
    assert c.label_policy_file == w
    assert len(c.label_policy_fp) == 64

    # 训练-only v6 课（bc-v6-train）不受新校验影响。
    assert load_bc_course("bc-v6-train").corpus.games_per_stage == 0


def test_bc_v6_label_policy_fp_joins_corpus_identity(tmp_path: Path) -> None:
    """同一路径换权重文件 = 新语料；label_mode 变化也必须换 fp。"""
    w = tmp_path / "label.json"
    w.write_text("one", encoding="utf-8")
    c = load_bc_course(str(_v6_course_file(tmp_path, label_policy=str(w))))
    fp = bc_corpus_identity_fp(c)
    old_weight_fp = c.label_policy_fp
    assert old_weight_fp == hashlib.sha256(b"one").hexdigest()

    sampled = c.model_copy(
        update={"corpus": c.corpus.model_copy(update={"label_mode": "sampled"})}
    )
    assert bc_corpus_identity_fp(sampled) != fp

    w.write_text("two", encoding="utf-8")
    assert c.label_policy_fp != old_weight_fp
    assert bc_corpus_identity_fp(c) != fp


def test_bc_capable_nodes_v6_requires_bc_v6_support(monkeypatch) -> None:
    from worker import bc_dispatch as D

    cfg = {"nodes": [{"id": "legacy", "url": "http://legacy", "enabled": True}]}
    _set(monkeypatch, D, node_ping=lambda *_a, **_kw: {"bcSupport": True})
    assert D.bc_capable_nodes(cfg, action_v6=True) == []
    _set(monkeypatch, D, node_ping=lambda *_a, **_kw: {"bcSupport": True, "bcV6Support": True})
    assert [n["id"] for n in D.bc_capable_nodes(cfg, action_v6=True)] == ["legacy"]


def test_bc_dispatch_v6_uploads_label_weights_and_filters_wins(
    tmp_path: Path, monkeypatch
) -> None:
    """v6 派发：权重按 label_policy sha 下发，manifest 可审计，wins-only 前缀过滤。"""
    from common import shard as shard_mod
    from common.hashing import sha256_file
    from worker import bc_dispatch as D

    w = tmp_path / "label.json"
    w.write_text(
        json.dumps(
            {
                "format": "nn-weights-json",
                "arch": {"actionV6": True},
                "params": {"hold_head.weight": {"shape": [2, 1], "data": ""}},
            }
        ),
        encoding="utf-8",
    )
    label_fp = sha256_file(w)
    posts: list[dict] = []
    calls: list[dict] = []

    def fake_post(nodes, **kw):
        posts.append(kw)
        return nodes

    def fake_fetch(spec, *args, **kw):
        kw = dict(spec.__dict__)
        calls.append(kw)
        stage, seed = int(kw["stage"]), int(kw["seed"])
        outcome = "stage_clear" if seed == 1 else "loss"
        manifest = {
            "wver": label_fp,
            "collector": "RL",
            "stage": stage,
            "seed": seed,
            "outcome": outcome,
            "nSamples": 3,
        }
        files = {name: b"x" for name in (*shard_mod.SHARD_FILES, *shard_mod.OPTIONAL_SHARD_FILES)}
        return manifest, files

    _set(monkeypatch, D, post_weights_parallel=fake_post)
    _set(monkeypatch, D, fetch_task=fake_fetch)
    stats = D.dispatch_bc_corpus(
        D.BcDispatchSpec(
            tasks=[(2000, 1), (2000, 2)],
            out_dir=tmp_path / "data",
            it=1,
            corpus_fp="cfp-v6",
            course_fp="xfp-v6",
            difficulty="hard",
            max_ticks=100,
            wins_only=True,
            nodes=[{"id": "n1", "url": "http://n1", "concurrency": 1, "enabled": True}],
            action_v6=True,
            label_policy_path=str(w),
            label_mode="sampled",
            log=lambda _m: None,
        )
    )
    assert stats["kept"] == 1
    assert stats["loss_skipped"] == 1
    assert stats["failed"] == 0
    assert (tmp_path / "data" / "bc_s2000_seed1" / "a_hold.npy").is_file()
    assert not (tmp_path / "data" / "bc_s2000_seed2").exists()

    assert posts and posts[0]["wver"] == label_fp
    assert posts[0]["kind"] == "rollout"
    assert calls[0]["mode"] == "bc-v6"
    assert calls[0]["wver"] == label_fp
    assert calls[0]["label_mode"] == "sampled"
    assert calls[0]["wins"] is None

    manifest = json.loads(
        (tmp_path / "data" / "bc_s2000_seed1" / "manifest.json").read_text(encoding="utf-8")
    )
    assert manifest["label_mode"] == "sampled"
    assert manifest["label_policy_fp"] == label_fp
    assert manifest["corpus_fp"] == "cfp-v6"


def test_bc_dispatch_v6_rejects_legacy_label_weights(tmp_path: Path) -> None:
    """legacy 5/2 权重不能当 v6 标签策略：否则采出 7 宽 shard，训练端才炸。"""
    from worker import bc_dispatch as D

    w = tmp_path / "legacy.json"
    w.write_text(
        json.dumps(
            {
                "format": "nn-weights-json",
                "params": {"move_head.weight": {"shape": [5, 1], "data": ""}},
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(D.BcDispatchError, match="legacy 5/2"):
        D.dispatch_bc_corpus(
            D.BcDispatchSpec(
                tasks=[(2000, 1)],
                out_dir=tmp_path,
                it=1,
                corpus_fp="cfp",
                course_fp="xfp",
                difficulty="hard",
                max_ticks=100,
                nodes=[{"id": "n1", "url": "http://n1", "enabled": True}],
                action_v6=True,
                label_policy_path=str(w),
                log=lambda _m: None,
            )
        )
