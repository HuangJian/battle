"""tests/hub/test_offline_push_dispatch.py —— hub 侧离线 push 派发器（W5）的 loopback 用例。

这里跑的是**真的两半**：真的 `ThreadingHTTPServer`（`remote.offline_push_face` 那一份）
+ 真的 `OfflinePushDispatcher`（真的 `urllib` 出站、真的 zip、真的 `store_offline_*`）。
注入的只有两件：

  * **假训练**：worker 的 starter 直接在 outbox 里写「一轮 + 段末」，不跑 `run_loop`
    （那是 W4 的 e2e 要覆盖的面，不是这里要判的「hub 会不会拉」）；
  * **假墙钟**：运行期节拍用 `pump_sec`/`heartbeat_sec` 的小数值，等待用有界轮询。

判据按**盘上的事实**取（hub 的 `offline/<run>/it-NNN/`、worker 的 outbox 文件、租约），
不按日志措辞：措辞会改，事实不会。
"""

from __future__ import annotations

import base64
import hashlib
import json
import threading
import time
import types
import urllib.error
import urllib.request
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

from common.http_respond import respond_json
from common.protocol import (
    COURSE_ENABLE_MARKER,
    OFFLINE_PUSH_PACK_DIR,
    OFFLINE_PUSH_PROTO,
    OFFLINE_PUSH_RESUME_DIR,
    OFFLINE_PUSH_TASK_NAME,
)
from hub import offline_push as disp_mod
from hub.offline_ingest import IngestArtifactSpec, ingest_offline_artifact
from hub.offline_push import (
    OfflinePushDispatcher,
    OfflinePushSpec,
    OfflinePushWorkers,
    SettlePlan,
)
from hub.server import HubQueue, JobStore, ServerWiring, make_server
from remote.offline_push_face import PushFaceState, make_face_server
from tests.helpers.http_server import serve_fast


def _set(monkeypatch, target, **over) -> None:
    """按名批量换模块属性（P0-8 第一百二十三刀）。

    本文件的 patch 面是 dispatcher 触发 / hub 读数，全是公开位。
    """
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


TOKEN = "t0k3n"
COURSE = "c5-gae"


# ------------------------------------------------------------------ 夹具


def _mk_hub(tmp_path: Path, *, pack: bool = True) -> tuple[HubQueue, Path]:
    """一个「在训 + 有包」的离线课程（发现模式：课程根 = tmp_path）。"""
    course_dir = tmp_path / COURSE
    course_dir.mkdir(parents=True, exist_ok=True)
    (course_dir / COURSE_ENABLE_MARKER).write_text("", encoding="utf-8")
    store = JobStore(course_dir / "remote-jobs", course_dir / "training_log.jsonl")
    hub = HubQueue({COURSE: store}, order=[COURSE], discover_root=tmp_path)
    pack_path = course_dir / f"task-{COURSE}.zip"
    if pack:
        # 真包的最小形状：索引（run_id 是 assignment 权威面的起点）+ 计划（end_it）。
        with zipfile.ZipFile(pack_path, "w") as zf:
            zf.writestr(
                "tools.task.json",
                json.dumps({"run_id": "run-1", "it": 0, "commit": "c0ffee"}),
            )
            zf.writestr("plan.json", json.dumps({"start_it": 0, "end_it": 4}))
    return hub, pack_path


def _offline_root(hub: HubQueue) -> Path:
    """`<job_root>/offline`（`job_root_of` 的注解是 `Path | None`；这里一次性断言掉）。"""
    root = hub.job_root_of(COURSE)
    assert root is not None
    return root / "offline"


def _artifact_body(
    *, run_id: str, it: int, weights: bytes = b"W" * 64, course: str = COURSE
) -> dict:
    """与 `deliver_parts.build_round_body` 同形的**最小** wire body（够 `store_offline_artifact`）。"""
    fp = hashlib.sha256(weights).hexdigest()
    return {
        "course": course,
        "run_id": run_id,
        "it": int(it),
        "weights_json": base64.b64encode(weights).decode("ascii"),
        "weights_fp": fp,
        "row": {"it": int(it), "run_id": run_id, "weights_fp": fp, "opt_bytes": 0},
        "eval_rows": [],
    }


def _result_body(*, run_id: str, it_end: int, course: str = COURSE) -> dict:
    return {
        "course": course,
        "run_id": run_id,
        "it_end": int(it_end),
        "state": "done",
        "end_it_reached": False,
        "seg_end_kind": "",
        "delivered": int(it_end),
        "summary": {},
    }


class _Worker:
    """一台「离线 push worker」：真 face 服务 + 一个把 outbox 写好的假训练。"""

    def __init__(
        self,
        tmp_path: Path,
        *,
        run_id: str = "run-1",
        round_it: int = 1,
        body_run_id: str | None = None,
        write_final: bool = True,
        finish_now: bool = True,
        metrics: bool = False,
        oversize: bool = False,
        late_round: bool = False,
        follow_task_identity: bool = False,
    ) -> None:
        self.run_id = run_id
        self.round_it = round_it
        self.body_run_id = body_run_id or run_id
        self.write_final = write_final
        self.finish_now = finish_now
        self.metrics = metrics
        self.oversize = oversize
        self.late_round = late_round
        #: 多课程夹具用：假训练的产物按**收到的那一单的 (course, run_id)** 盖章（真 worker 就是这样）。
        self.follow_task_identity = follow_task_identity
        self.body_course = COURSE
        self.late_body: tuple[int, bytes] | None = None
        self.task: dict | None = None
        self.state = PushFaceState(work_dir=tmp_path / "worker", log=lambda _m: None)
        self.state.set_starter(self._starter)
        self.server = make_face_server(self.state, 0, TOKEN, host="127.0.0.1")
        serve_fast(self.server).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def _starter(self, task: dict, task_dir: Path, outbox: Path) -> None:
        # 就绪信号 `self.task` 在**末行**才置上（见 `_starter_done`）：它是用例等「这台机器
        # 接到单、产物已落盘」的唯一旋钮，而 `_starter` 是在 HTTP 处理线程里跑的——先置信号
        # 再写 `outbox/state.json` 就会让 `_wait(lambda: worker.task is not None)` 之后紧跟的
        # `worker.finish()` 读到不存在的 state.json（2026-11-22 门禁实测：并行负载下偶红在
        # `FileNotFoundError: .../outbox/state.json`）。
        if self.follow_task_identity:
            # 权威面（`store_offline_artifact`）按 assignment 的 (course, run_id) 校验体自报值：
            # 假训练必须按**收到的那一单**盖章，否则会被判成「冲突」而不是「入账」。
            self.body_run_id = str(task.get("run_id") or self.body_run_id)
            self.body_course = str(task.get("course") or self.body_course)
        outbox.mkdir(parents=True, exist_ok=True)
        rounds = outbox / "rounds"
        rounds.mkdir(exist_ok=True)
        rounds_doc: dict[str, dict] = {}
        if self.oversize:
            # 超 `OFFLINE_ARTIFACT_BODY_MAX` 的轮：没有权重体，只有统计（F5 的唯一读数面）。
            rounds_doc[str(self.round_it)] = {
                "rev": 0,
                "file": "",
                "bytes": 0,
                "sha256": "",
                "oversize": True,
            }
        else:
            body = _artifact_body(
                run_id=self.body_run_id, it=self.round_it, course=self.body_course
            )
            raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
            (rounds / f"it{self.round_it:04d}.json").write_bytes(raw)
            rounds_doc[str(self.round_it)] = {
                "rev": 0,
                "file": f"rounds/it{self.round_it:04d}.json",
                "bytes": len(raw),
                "sha256": hashlib.sha256(raw).hexdigest(),
                "oversize": False,
            }
        if self.metrics:
            self._write_metrics(outbox, self.round_it)
        if self.late_round:
            # 账本先声明的第二轮，body 稍后才落（`write_late_round`）——F1 的积压形状。
            it2 = self.round_it + 1
            raw2 = json.dumps(
                _artifact_body(run_id=self.body_run_id, it=it2, course=self.body_course),
                ensure_ascii=False,
            ).encode("utf-8")
            self.late_body = (it2, raw2)
            rounds_doc[str(it2)] = {
                "rev": 0,
                "file": f"rounds/it{it2:04d}.json",
                "bytes": len(raw2),
                "sha256": hashlib.sha256(raw2).hexdigest(),
                "oversize": False,
            }
        (outbox / "state.json").write_text(
            json.dumps(
                {
                    "rounds": rounds_doc,
                    "final_ready": True,
                    "final_acked": False,
                    "updated_at": time.time(),
                }
            ),
            encoding="utf-8",
        )
        (outbox / "progress.json").write_text(
            json.dumps(
                {
                    "seq": 1,
                    "at": time.time(),
                    "kind": "round",
                    "it": self.round_it,
                    "done": 10,
                    "total": 10,
                }
            ),
            encoding="utf-8",
        )
        if self.write_final:
            (outbox / "final.json").write_text(
                json.dumps(
                    _result_body(
                        run_id=self.body_run_id, it_end=self.round_it, course=self.body_course
                    )
                ),
                encoding="utf-8",
            )
        if self.finish_now:
            self.state.note_child_exit(0)
        # 就绪信号（末行；见 `_starter` 头的理由）——此时 state/metrics/final 都已落盘。
        self.task = dict(task)

    def _write_metrics(self, outbox: Path, it: int) -> None:
        """写这一轮的统计体（`/offline/push/metrics` 的读面；F5）。"""
        fp = hashlib.sha256(b"W" * 64).hexdigest()
        doc = {
            "run_id": self.run_id,
            "course": COURSE,
            "rows": [
                {
                    "it": it,
                    "weights_fp": fp,
                    "row": {"it": it, "run_id": self.run_id, "weights_fp": fp},
                }
            ],
        }
        (outbox / "metrics").mkdir(exist_ok=True)
        (outbox / "metrics" / f"it{it:04d}.json").write_text(json.dumps(doc), encoding="utf-8")

    def write_late_round(self) -> None:
        """补上 `late_round` 那一轮的 body（模拟「训练刚写到第二轮」；F1 的积压解除点）。"""
        assert self.late_body is not None and self.state.outbox is not None
        it, raw = self.late_body
        (self.state.outbox / "rounds" / f"it{it:04d}.json").write_bytes(raw)

    def write_round(self, it: int) -> None:
        """训练又写完一轮（**hub 不在也照写**；需求 3「断线不耽误训练」的夹具动作）。"""
        outbox = self.state.outbox
        assert outbox is not None
        raw = json.dumps(
            _artifact_body(run_id=self.body_run_id, it=it, course=self.body_course),
            ensure_ascii=False,
        ).encode("utf-8")
        (outbox / "rounds" / f"it{it:04d}.json").write_bytes(raw)
        doc = json.loads((outbox / "state.json").read_text(encoding="utf-8"))
        doc["rounds"][str(it)] = {
            "rev": 0,
            "file": f"rounds/it{it:04d}.json",
            "bytes": len(raw),
            "sha256": hashlib.sha256(raw).hexdigest(),
            "oversize": False,
        }
        (outbox / "state.json").write_text(json.dumps(doc), encoding="utf-8")

    def finish(self) -> None:
        """补上段末（用于「hub 重启后还在拉」那条用例：先让 worker 停在运行态）。"""
        outbox = self.state.outbox
        assert outbox is not None
        (outbox / "final.json").write_text(
            json.dumps(
                _result_body(run_id=self.body_run_id, it_end=self.round_it, course=self.body_course)
            ),
            encoding="utf-8",
        )
        doc = json.loads((outbox / "state.json").read_text(encoding="utf-8"))
        doc["final_ready"] = True
        (outbox / "state.json").write_text(json.dumps(doc), encoding="utf-8")
        self.state.note_child_exit(0)

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


#: 公开别名：e2e 跨测试模块复用同一个夹具（G21 只数私有名 import）。
Worker = _Worker


def _wait(pred, *, timeout: float = 30.0, step: float = 0.05) -> bool:
    """轮询一个谓词（「主路径」用例等的是**派发器自己的进度**，不是等对方先跑）。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if pred():
            return True
        time.sleep(step)  # sleep-ok: 轮询步长 —— 等 pump 线程把轮次拉完，谓词为真即退
    return False


def _dispatcher(
    hub: HubQueue,
    tmp_path: Path,
    *,
    client_mod: object = None,
    cooldown_sec: float = 60.0,
    log: Any = None,
) -> tuple[OfflinePushDispatcher, OfflinePushWorkers]:
    workers = OfflinePushWorkers(tmp_path / "rl-config.json", log=lambda _m: None)
    kw: dict = {} if client_mod is None else {"client_mod": client_mod}
    disp = OfflinePushDispatcher(
        OfflinePushSpec(
            hub=hub,
            workers=workers,
            token=TOKEN,
            root=tmp_path / "push-state",
            port=0,
            pump_sec=0.02,
            heartbeat_sec=0.02,
            cooldown_sec=cooldown_sec,
            log=log or (lambda _m: None),
            **kw,
        )
    )
    return disp, workers


def _mk_hub_multi(tmp_path: Path, courses: list[str]) -> HubQueue:
    """多门「在训 + 有包」的离线课程（一次只能接一门/一台机器的用例需要第二门）。"""
    stores: dict = {}
    for course in courses:
        d = tmp_path / course
        d.mkdir(parents=True, exist_ok=True)
        (d / COURSE_ENABLE_MARKER).write_text("", encoding="utf-8")
        with zipfile.ZipFile(d / f"task-{course}.zip", "w") as zf:
            zf.writestr(
                "tools.task.json",
                json.dumps({"run_id": f"run-{course}", "it": 0, "commit": "c0ffee"}),
            )
            zf.writestr("plan.json", json.dumps({"start_it": 0, "end_it": 4}))
        stores[course] = JobStore(d / "remote-jobs", d / "training_log.jsonl")
    return HubQueue(stores, order=list(courses), discover_root=tmp_path)


# ------------------------------------------------------------------ 主路径


def test_dispatcher_dispatches_pulls_rounds_acks_and_finishes(tmp_path: Path) -> None:
    """派单 → 拉轮 → 入账 → ack（删 body）→ 段末 → release（P2 的 hub 侧 happy path）。"""
    hub, _pack = _mk_hub(tmp_path)
    worker = _Worker(tmp_path)
    disp, workers = _dispatcher(hub, tmp_path)
    try:
        workers.add({"id": "w1", "url": worker.url, "authKey": TOKEN})
        disp.tick(ping=True)  # 探活 + 版本门
        assert workers.snapshot()[0]["proto_ok"] is True
        disp.tick(ping=False)  # 派发
        assert _wait(lambda: disp.assignments.get(COURSE) is None), "pump 没在 30s 内收摊"

        # worker 收到的单：proto/course/包名/run_id 都来自 hub 的 assignment
        assert worker.task is not None
        assert worker.task["proto"] == OFFLINE_PUSH_PROTO
        assert worker.task["course"] == COURSE
        assert worker.task["pack_name"] == f"task-{COURSE}.zip"
        assert len(worker.task["task_id"]) == 16

        # hub 盘上：`offline/<run>/it-001/` 三件里至少权重 + 行落了
        it_dir = _offline_root(hub) / "run-1" / "it-001"
        assert it_dir.is_dir(), f"没落到 {it_dir}"
        assert (it_dir / "weights.json").is_file()
        # 段末摘要覆盖写
        assert (_offline_root(hub) / "run-1" / "result.json").is_file()

        # ack 生效：worker 的 outbox 里那一轮的 body 已被删（result=true 也清了 final）
        outbox = worker.state.outbox
        assert outbox is not None
        assert not (outbox / "rounds" / "it0001.json").exists()
        assert not (outbox / "final.json").exists()

        # 收尾：租约交还、worker 回到 idle
        assert hub.offline_lease(COURSE) is None
        assert worker.state.phase == "idle"
        assert disp.dispatched == 1 and disp.conflicts == 0
    finally:
        disp.stop()
        worker.close()


def test_hub_restart_resumes_an_assignment_without_reuploading(tmp_path: Path) -> None:
    """hub 重启：盘上的 assignment 被重新 claim（`mine`）后接着拉，**不**重派新单。"""
    hub, _pack = _mk_hub(tmp_path)
    # worker 先停在「跑着、还没收尾」——否则整单会在这一拍内跑完，没有可续的东西。
    worker = _Worker(tmp_path, write_final=False, finish_now=False)
    try:
        # 第一次派发（走到 running 后立刻停掉派发器，模拟「hub 被重启」）
        disp1, workers1 = _dispatcher(hub, tmp_path)
        workers1.add({"id": "w1", "url": worker.url, "authKey": TOKEN})
        disp1.tick(ping=True)
        disp1.tick(ping=False)
        assert _wait(lambda: (disp1.assignments.get(COURSE) or {}).get("phase") == "running")
        task_id = str((disp1.assignments.get(COURSE) or {}).get("task_id") or "")
        disp1.stop()
        for st in list(disp1._pumps.values()):
            st.stop.set()
        _wait(lambda: not disp1._pumps)
        rec = disp1.assignments.get(COURSE)
        assert rec is not None and rec.get("phase") == "running"
        assert (_offline_root(hub) / "run-1" / "it-001").is_dir()

        # 「新进程」：同一份 assignment 文件 + 同一台 worker
        disp2, workers2 = _dispatcher(hub, tmp_path)
        workers2.add({"id": "w1", "url": worker.url, "authKey": TOKEN})
        resumed = disp2.tick(ping=True)["resumed"]
        assert resumed == [COURSE]
        worker.finish()  # 收尾：段末出现 ⇒ pump 拉 result → release → ack
        assert _wait(lambda: disp2.assignments.get(COURSE) is None)
        assert (_offline_root(hub) / "run-1" / "result.json").is_file()
        # 同一单（task_id 没变 ⇒ 没有重新上传一份新任务）
        assert rec.get("task_id") == task_id
        assert worker.task is not None and worker.task["task_id"] == task_id
        disp2.stop()
    finally:
        worker.close()


# ------------------------------------------------------------------ 接管的四条口径（2026-10-24 用户指令）


def test_takeover_happens_only_after_the_cloud_machine_accepts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """需求 1：**包就绪 ≠ 接管**。提议阶段不写 hold；云机受理（202）之后才 claim。"""
    hub, _pack = _mk_hub(tmp_path)
    worker = _Worker(tmp_path)
    disp, workers = _dispatcher(hub, tmp_path)
    seen: list[tuple[bool, bool]] = []
    real_claim = hub.claim_offline

    def _spy(course: str, wid: str, **kw: Any) -> tuple[dict, str]:
        # 记「此刻云机受理了没有」+「此刻 hold 是不是空的」（这次调用才会写它）。
        seen.append((worker.task is not None, bool(hub.hold_of(course))))
        return real_claim(course, wid, **kw)  # type: ignore[arg-type]

    _set(monkeypatch, hub, claim_offline=_spy)
    try:
        workers.add({"id": "w1", "url": worker.url, "authKey": TOKEN})
        disp.tick(ping=True)
        disp.tick(ping=False)
        assert _wait(lambda: disp.assignments.get(COURSE) is None), "这一单没收摊"
    finally:
        disp.stop()
        worker.close()
    assert seen == [(True, False)], (
        "接管必须发生在「云机已受理」之后，且那一刻 hold 还是空的（包就绪不接管）"
    )


def test_one_course_at_a_time_per_cloud_machine(tmp_path: Path) -> None:
    """需求 2：一台云机同时只接一门；**跑完一门**之后下一拍才提议第二门。"""
    a, b = "c-a", "c-b"
    hub = _mk_hub_multi(tmp_path, [a, b])
    worker = _Worker(tmp_path, write_final=False, finish_now=False, follow_task_identity=True)
    disp, workers = _dispatcher(hub, tmp_path)
    try:
        workers.add({"id": "w1", "url": worker.url, "authKey": TOKEN})
        disp.tick(ping=True)
        disp.tick(ping=False)
        assert _wait(lambda: worker.task is not None), "一台机器都没接到单"
        assert worker.task is not None
        first = str(worker.task["course"])
        other = b if first == a else a

        # 第一门在跑：再拍两次，第二门连 assignment 都不许有（更不许被接管）
        disp.tick(ping=True)
        disp.tick(ping=False)
        assert disp.assignments.get(other) is None
        assert len(disp.assignments.snapshot()) == 1
        assert hub.hold_of(other) == {}

        # 第一门收尾 ⇒ 这台机器才空出来；下一拍提议**另一门**（先给第一门停课，模拟
        # 「这一段跑完、换下一门」——否则轮转还会把同一门排在最前）。
        worker.finish()
        assert _wait(lambda: disp.assignments.get(first) is None), "第一门没收摊"
        (tmp_path / first / COURSE_ENABLE_MARKER).unlink()
        disp.tick(ping=True)
        disp.tick(ping=False)
        assert _wait(lambda: disp.assignments.get(other) is not None), "第一名跑完了却不提议第二门"
    finally:
        disp.stop()
        worker.close()


def test_training_keeps_going_while_the_hub_is_away_then_backfills(tmp_path: Path) -> None:
    """需求 3：hub 断线 ⇒ 云机照跑照写（outbox 只增不减）；hub 回来后逐轮补传。"""
    hub, _pack = _mk_hub(tmp_path)
    worker = _Worker(tmp_path, write_final=False, finish_now=False)
    disp1, workers1 = _dispatcher(hub, tmp_path)
    try:
        workers1.add({"id": "w1", "url": worker.url, "authKey": TOKEN})
        disp1.tick(ping=True)
        disp1.tick(ping=False)
        it1 = _offline_root(hub) / "run-1" / "it-001"
        assert _wait(lambda: it1.is_dir()), "第一轮没入账"

        # ── hub 掉线（进程收线）──
        disp1.stop()
        for st in list(disp1._pumps.values()):
            st.stop.set()
        assert _wait(lambda: disp1.pump_count() == 0)

        # 云机继续训练：又写完两轮，hub 那边一条都没有（也没人 ack ⇒ 一轮都没删）
        worker.write_round(2)
        worker.write_round(3)
        outbox = worker.state.outbox
        assert outbox is not None
        assert (outbox / "rounds" / "it0003.json").exists()
        assert not (_offline_root(hub) / "run-1" / "it-003").exists()

        # ── hub 回来：同一份 assignment + 同一台 worker ⇒ 续跑，按 cursor 逐轮补传 ──
        disp2, workers2 = _dispatcher(hub, tmp_path)
        workers2.add({"id": "w1", "url": worker.url, "authKey": TOKEN})
        disp2.tick(ping=True)
        assert _wait(lambda: (_offline_root(hub) / "run-1" / "it-003").is_dir()), (
            "断线期间的轮没补传"
        )
        assert (_offline_root(hub) / "run-1" / "it-002").is_dir()
        disp2.stop()
    finally:
        worker.close()


def test_floor_it_is_one_below_the_pack_start(tmp_path: Path) -> None:
    """★ 2026-10-25 真机（y34-hitfix it126 训完却没回传）：`--floor-it` 写错一位，整轮被杀。

    包起点 `it=N` 表示「**从第 N 轮开始跑**」（包里的 `init_weights` 是 N-1 的输出）⇒ 云机 outbox
    的地板（`it <= floor` 一律不物化）下界必须是 **N-1**。写成 N 就会把云机**刚跑完的那一轮**
    跳过：hub 的 `cursor_it` 永远停在 0，产物躺在云机的 outbox 里不上传。
    """
    hub, pack = _mk_hub(tmp_path)
    # 把包的起点改成 126（重写 `tools.task.json`）——真机就是这份形状
    with zipfile.ZipFile(pack, "w") as zf:
        zf.writestr(
            "tools.task.json", json.dumps({"run_id": "run-1", "it": 126, "commit": "c0ffee"})
        )
        zf.writestr("plan.json", json.dumps({"start_it": 126, "end_it": 300}))

    worker = _Worker(
        tmp_path, round_it=126, write_final=False, finish_now=False, follow_task_identity=True
    )
    disp, workers = _dispatcher(hub, tmp_path)
    try:
        workers.add({"id": "w1", "url": worker.url, "authKey": TOKEN})
        disp.tick(ping=True)
        disp.tick(ping=False)
        assert _wait(lambda: worker.task is not None, timeout=15.0), "没派单"
        task = worker.task or {}
        assert int(task.get("resume_it") or 0) == 125, task
        assert int(task.get("it") or 0) == 126, task
    finally:
        disp.stop()
        worker.close()


def test_a_stale_pack_is_dispatched_anyway_when_a_resume_anchor_exists(
    tmp_path: Path, monkeypatch
) -> None:
    """★ 2026-10-25 真机：注册 → 受理 **163s**，日志只有三行「包过期 ⇒ 请控制台重导」。

    包起点落后于课程当前权重**是常态**（本机一直在训，每几分钟推进一轮）——hub 手里有比包
    更新的**整份**锚点时，「旧包 + `resume/`」就是设计好的续跑路径（地板抬到锚点那一轮）
    ⇒ 本拍就派，**不等重导**。只有拿不到锚点时才请控制台重导。
    """
    hub, _pack = _mk_hub(tmp_path)
    # 一份「同轮齐全」的整份轮（`resume_anchor` 只认三件齐且非容器的那一轮）
    it2 = tmp_path / COURSE / "remote-jobs" / "offline" / "run-1" / "it-002"
    it2.mkdir(parents=True)
    (it2 / "weights.json").write_text("{}", encoding="utf-8")
    (it2 / "opt.tar").write_bytes(b"o")
    (it2 / "row.json").write_text("{}", encoding="utf-8")
    assert int((hub.resume_anchor(COURSE) or {}).get("it") or 0) == 2, hub.resume_anchor(COURSE)

    real = hub.offline_tasks

    def _stale_tasks(**kw):
        rows = real(**kw)
        for r in rows:
            if r.get("course") == COURSE:
                r["stale_reason"] = "包起点 sha12=8029f566c65c… ≠ 课程当前权重 sha12=33ea5cd0…"
        return rows

    _set(monkeypatch, hub, offline_tasks=_stale_tasks)

    worker = _Worker(tmp_path, write_final=False, finish_now=False, follow_task_identity=True)
    logs: list[str] = []
    disp, workers = _dispatcher(hub, tmp_path, log=logs.append)
    try:
        workers.add({"id": "w1", "url": worker.url, "authKey": TOKEN})
        disp.tick(ping=True)
        disp.tick(ping=False)
        assert _wait(lambda: worker.task is not None, timeout=15.0), logs
        # 地板抬到锚点那一轮（= hub 已持有的最高轮），云机不再从包起点重跑
        task = worker.task or {}
        assert int(task.get("resume_it") or 0) == 2, task
        assert not any("请控制台重导" in m for m in logs), logs
    finally:
        disp.stop()
        worker.close()


def test_takeover_warns_when_the_local_machine_is_ahead_of_the_floor(tmp_path: Path) -> None:
    """★ 2026-10-25 真机（y34-hitfix it103–105）：本机在飞 it103/it104 时云机从 it102 接管
    ⇒ 两边各算一遍，本机那两轮白烧，归档里同号出现两份不同分支的权重。

    本机「被接管即让出」的机制本来有（`resolve_collect` 的 `COLLECT_HELD`，it105 就被挡住了），
    **挡不住的是已经在飞的那一轮**。所以接管成立时必须把这件事说出来（不假装能避免）。
    """
    hub, _pack = _mk_hub(tmp_path)
    worker = _Worker(tmp_path, write_final=False, finish_now=False, follow_task_identity=True)
    logs: list[str] = []
    disp, workers = _dispatcher(hub, tmp_path, log=logs.append)
    (tmp_path / COURSE / "it103").mkdir(parents=True, exist_ok=True)  # 本机正在这一轮里
    try:
        workers.add({"id": "w1", "url": worker.url, "authKey": TOKEN})
        disp.tick(ping=True)
        disp.tick(ping=False)
        # 判据是**结构**（告警出现且只出现一次），措辞由实现负责（文本断言预算不为此记账）
        assert _wait(
            lambda: any(m.startswith("WARN") and COURSE in m for m in logs), timeout=10.0
        ), logs
        assert sum(1 for m in logs if m.startswith("WARN")) == 1, logs
    finally:
        disp.stop()
        worker.close()


def test_a_delivered_round_is_announced_once_on_the_hub_log(tmp_path: Path) -> None:
    """用户口径（2026-10-25）：**一个 it 的回传完毕**要写一行，且只写一次。

    这一行与进度行的 `round-done` 是两件事：后者是云机**跑完那一轮**的时刻，这一行是
    hub **收妥**（权重 + 统计两件都入了账）的时刻 —— 中间隔着整段回传。
    """
    hub, _pack = _mk_hub(tmp_path)
    worker = _Worker(tmp_path, write_final=False, finish_now=False, follow_task_identity=True)
    logs: list[str] = []
    disp, workers = _dispatcher(hub, tmp_path, log=logs.append)
    try:
        workers.add({"id": "w1", "url": worker.url, "authKey": TOKEN})
        disp.tick(ping=True)
        disp.tick(ping=False)
        assert _wait(lambda: (_offline_root(hub) / "run-1" / "it-001").is_dir()), "第一轮没入账"
        # 等那一行出现（有界）：入账落盘与写日志是同一条腿，但进度行可能先于它到 ⇒ 不能拿
        # 「日志条数」当信号（真机 -n 8 下就是那么闪的）。
        assert _wait(lambda: any(disp_mod.ROUND_BACKFILL_NOTE in m for m in logs), timeout=10.0), (
            f"入账了却没写那一行：{logs}"
        )
        # 已入账的轮不许每拍重播同一行（那正是「15s 刷屏」要治的东西）
        for _ in range(2):
            disp.tick(ping=False)
            # sleep-ok: 夹具模拟的工作量：让 pump 真转一拍，再看它会不会重播那一行
            time.sleep(0.15)
        n = sum(1 for m in logs if disp_mod.ROUND_BACKFILL_NOTE in m)
        assert n == 1, f"回传完毕那一行应该只出现一次，实际 {n} 次：{logs}"
    finally:
        disp.stop()
        worker.close()


def test_disabling_the_node_stops_pulling_and_releases_the_course(tmp_path: Path) -> None:
    """需求 5：控制台停用这台「自主云机」⇒ hub 停止请求结果 + 自动释放抢占的课程。

    停用的真实链路：`setNodeEnabled` 回写 rl-config 的 `enabled:false` → hub 热重载后这台机器
    从登记表消失。这里照同一条链走（写文件 + `reload(force=True)`），不调 `remove()`。
    """
    hub, _pack = _mk_hub(tmp_path)
    worker = _Worker(tmp_path, write_final=False, finish_now=False, follow_task_identity=True)
    disp, workers = _dispatcher(hub, tmp_path)
    cfg = tmp_path / "rl-config.json"

    def _write_node(enabled: bool) -> None:
        """控制台「启用/停用」的真实落点：rl-config 的 `nodes[].enabled`。"""
        cfg.write_text(
            json.dumps(
                {
                    "nodes": [
                        {
                            "id": "w1",
                            "url": worker.url,
                            "authKey": TOKEN,
                            "offline_push": True,
                            "enabled": enabled,
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )

    try:
        _write_node(True)
        disp.tick(ping=True)  # 热重载登记表 + 探活 + 协议门
        disp.tick(ping=False)
        assert _wait(lambda: (_offline_root(hub) / "run-1" / "it-001").is_dir()), "第一轮没入账"
        assert hub.hold_of(COURSE) != {}, "接管之后本该持有这门课"

        _write_node(False)
        assert workers.reload(force=True) is True
        assert workers.snapshot() == [], "停用后这台机器不该还在登记表里"

        assert _wait(lambda: disp.assignments.get(COURSE) is None, timeout=5.0), "停用后还在拉结果"
        assert hub.hold_of(COURSE) == {}, "抢占的课程没释放"
        assert hub.offline_lease(COURSE) is None

        # 停用 ≠ 撤单：云机的训练子进程可能还在跑，**不写 stop**、不 ack(result) ——
        # 没入账的轮留在它自己的 outbox 里（按 task_id 分目录），别替下一任主人删。
        assert worker.state.task_dir is not None
        assert not (worker.state.task_dir / "stop").exists(), "停用不是撤单，别替云机停训练"

        # 停用期间不再派单（不在登记表 ⇒ 不是候选），课程回到可领
        disp.tick(ping=True)
        assert disp.assignments.snapshot() == {}
        rows = {r["course"]: r for r in hub.offline_tasks(worker="push:w1")}
        assert rows[COURSE]["claimable"] is True
    finally:
        disp.stop()
        worker.close()


class _GatedClient:
    """`post_task` 拿到应答后**卡住**不返回：模拟「云机已受理、hub 还没记账」那个窗口。"""

    def __init__(self, real: object) -> None:
        self.real = real
        self.uploaded = threading.Event()
        self.release = threading.Event()

    def post_task(self, *a: object, **kw: Any):
        out = self.real.post_task(*a, **kw)  # ty: ignore[missing-attribute]
        self.uploaded.set()
        assert self.release.wait(30.0), "用例没放行"
        return out

    def __getattr__(self, name: str):
        return getattr(self.real, name)


def test_a_pack_that_goes_stale_before_takeover_is_re_exported(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """需求 4：导包结束 → 接管之间本机又跑完一轮 ⇒ **不接管**，按最新进度重导包。

    窗口用 `_GatedClient` 卡住：包已上传、云机已受理（202 到手前），此时把课程的
    `weights.json` 换一份 —— 包的起点就不再是本机当前起点，接管必须让位给重导包。
    """
    hub, pack_path = _mk_hub(tmp_path, pack=False)
    weights = b"A" * 64
    course_dir = tmp_path / COURSE
    (course_dir / "weights.json").write_bytes(weights)  # 本机当前起点
    with zipfile.ZipFile(pack_path, "w") as zf:
        zf.writestr(
            "tools.task.json",
            json.dumps(
                {
                    "run_id": "run-1",
                    "it": 0,
                    "commit": "c0ffee",
                    # 索引里的 parts 是「包起点」的权威声明：过期判据拿它与本机当前权重比。
                    "parts": {"init_weights.json": {"sha256": hashlib.sha256(weights).hexdigest()}},
                }
            ),
        )
        zf.writestr("plan.json", json.dumps({"start_it": 0, "end_it": 4}))
        zf.writestr("init_weights.json", weights)  # 包起点 = 导包那一刻的权重

    worker = _Worker(tmp_path, write_final=False, finish_now=False)
    gated = _GatedClient(__import__("remote.offline_push_client", fromlist=["x"]))
    exports: list[str] = []

    def _fake_export(_hub: object, course: str) -> dict:
        exports.append(course)
        return {"state": "triggered", "note": "stub"}

    _set(monkeypatch, disp_mod, trigger_pack_export=_fake_export)
    disp, workers = _dispatcher(hub, tmp_path, client_mod=gated)
    try:
        workers.add({"id": "w1", "url": worker.url, "authKey": TOKEN})
        disp.tick(ping=True)
        disp.tick(ping=False)
        assert gated.uploaded.wait(30.0), "pump 没把包传上去"
        assert worker.task is not None, "云机还没受理就卡住了（窗口不对）"

        # ★ 这个窗口里本机又跑完一轮：课程当前权重换了。
        (course_dir / "weights.json").write_bytes(b"B" * 64)
        gated.release.set()

        assert _wait(lambda: disp.assignments.get(COURSE) is None), "过期了还接管"
        assert exports == [COURSE], "过期必须请控制台重新导包"
        assert hub.hold_of(COURSE) == {}, "包过期就不该写 hold"
        assert hub.offline_lease(COURSE) is None
        assert worker.state.task_dir is not None
        assert (worker.state.task_dir / "stop").exists(), "云机那单要被撤（写 stop 文件）"
    finally:
        gated.release.set()
        disp.stop()
        worker.close()


# ------------------------------------------------------------------ 积压 / 统计 / 续跑锚点


def test_a_missing_round_body_blocks_the_final_until_caught_up(tmp_path: Path) -> None:
    """F1：账本里已经有两轮、第二轮 body 还没落 ⇒ **不许**收 final。

    final 一 ack 就会让 worker 删掉整个 outbox —— 还没拉的轮次会永久丢。
    """
    hub, _pack = _mk_hub(tmp_path)
    worker = _Worker(tmp_path, late_round=True)
    disp, workers = _dispatcher(hub, tmp_path)
    try:
        workers.add({"id": "w1", "url": worker.url, "authKey": TOKEN})
        disp.tick(ping=True)
        disp.tick(ping=False)
        it1 = _offline_root(hub) / "run-1" / "it-001"
        assert _wait(lambda: it1.is_dir()), "it1 没入账"

        # 有界观察窗：settle 只需一拍（pump_sec=20ms）——它若没等积压，这里必然已经收摊。
        time.sleep(0.5)  # sleep-ok: 夹具模拟 —— 让 pump 至少转十几拍，判据是「一直不收摊」
        assert disp.assignments.get(COURSE) is not None, "第二轮还没拉到就收摊了（outbox 会被删）"
        assert worker.state.outbox is not None
        assert (worker.state.outbox / "final.json").exists(), "final 被提前 ack 删掉了"
        assert not (_offline_root(hub) / "run-1" / "result.json").exists()
        assert not (_offline_root(hub) / "run-1" / "it-002").exists()

        worker.write_late_round()
        assert _wait(lambda: disp.assignments.get(COURSE) is None), "补上 it2 后仍没收摊"
        assert (_offline_root(hub) / "run-1" / "it-002").is_dir()
        assert (_offline_root(hub) / "run-1" / "result.json").is_file()
        assert not (worker.state.outbox / "final.json").exists()
    finally:
        disp.stop()
        worker.close()


def _metrics_lines(hub: HubQueue) -> list[dict]:
    mpath = _offline_root(hub) / "run-1" / "metrics.jsonl"
    assert mpath.is_file(), f"没有 {mpath}"
    return [json.loads(line) for line in mpath.read_text(encoding="utf-8").splitlines() if line]


def test_round_metrics_are_pulled_alongside_the_body(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """F5：有权重体的轮也要拉统计腿（同 `(it, weights_fp)` 时 hub 侧幂等跳过，不重复记账）。"""
    hub, _pack = _mk_hub(tmp_path)
    calls: list[str] = []
    orig = hub.store_offline_metrics

    def spy(course: str, body: dict) -> dict:
        calls.append(course)
        return orig(course, body)

    _set(monkeypatch, hub, store_offline_metrics=spy)
    worker = _Worker(tmp_path, metrics=True)
    disp, workers = _dispatcher(hub, tmp_path)
    try:
        workers.add({"id": "w1", "url": worker.url, "authKey": TOKEN})
        disp.tick(ping=True)
        disp.tick(ping=False)
        assert _wait(lambda: disp.assignments.get(COURSE) is None)

        assert calls == [COURSE], "统计腿没被调用（旧行为：只拉权重体）"
        rows = _metrics_lines(hub)
        assert any(int(r["it"]) == 1 and r["weights_fp"] for r in rows)
        # ack 按 rev 收下后统计体也被删（否则 outbox 永远清不掉）
        outbox = worker.state.outbox
        assert outbox is not None
        assert not (outbox / "metrics" / "it0001.json").exists()
    finally:
        disp.stop()
        worker.close()


def test_an_oversize_round_still_delivers_its_metrics(tmp_path: Path) -> None:
    """F5 的正身：`oversize` 的轮**没有** body，统计体是它唯一的读数面（y31-null 的教训）。"""
    hub, _pack = _mk_hub(tmp_path)
    worker = _Worker(tmp_path, oversize=True, metrics=True)
    disp, workers = _dispatcher(hub, tmp_path)
    try:
        workers.add({"id": "w1", "url": worker.url, "authKey": TOKEN})
        disp.tick(ping=True)
        disp.tick(ping=False)
        assert _wait(lambda: disp.assignments.get(COURSE) is None), "只有统计的轮把整单卡死了"

        rows = _metrics_lines(hub)
        assert [int(r["it"]) for r in rows] == [1]
        assert rows[0]["event"] == "offline_metrics", "没有权重体的轮只能靠统计腿留读数"
        # 没有权重 ⇒ 不建 `it-001/`（那是 `resume_anchor` 会误认的脏轮）
        assert not (_offline_root(hub) / "run-1" / "it-001").exists()
        assert (_offline_root(hub) / "run-1" / "result.json").is_file()
    finally:
        disp.stop()
        worker.close()


def test_task_zip_carries_resume_json_and_a_deterministic_id(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """F2 + F4：锚点要带 `resume.json`（`apply_resume_overlay` 的入口判据）；task_id 可复算。"""
    import shutil

    hub, pack = _mk_hub(tmp_path)
    adir = tmp_path / "anchor" / "it-002"
    adir.mkdir(parents=True)
    weights = b'{"w":2}'
    (adir / "weights.json").write_bytes(weights)
    (adir / "opt.tar").write_bytes(b"OPT")
    (adir / "row.json").write_text(json.dumps({"it": 2}), encoding="utf-8")
    anchor = {
        "course": COURSE,
        "it": 2,
        "run_id": "run-1",
        "source": "artifact",
        "weights_fp": hashlib.sha256(weights).hexdigest(),
        "files": {"weights": "weights.json", "opt": "opt.tar", "row": "row.json"},
        "opt_bytes": 3,
        "metrics": {"it": 2},
        "_dir": str(adir),
    }
    _set(monkeypatch, hub, resume_anchor=lambda _course: dict(anchor))
    disp, _workers = _dispatcher(hub, tmp_path)
    zpath = Path()
    zpath2 = Path()
    zpath0 = Path()
    try:
        zpath, meta = disp.build_task_zip(COURSE, pack, "run-1", resume_it=2)
        assert meta["resume_it"] == 2
        want = disp._task_id(COURSE, hashlib.sha256(pack.read_bytes()).hexdigest(), 2)
        assert meta["task_id"] == want and len(want) == 16
        with zipfile.ZipFile(zpath) as zf:
            task = json.loads(zf.read(OFFLINE_PUSH_TASK_NAME).decode("utf-8"))
            assert task["resume_it"] == 2 and task["task_id"] == want
            assert task["run_id"] == "run-1"
            assert zf.read(f"{OFFLINE_PUSH_PACK_DIR}/{pack.name}") == pack.read_bytes()
            resume = json.loads(zf.read(f"{OFFLINE_PUSH_RESUME_DIR}/resume.json").decode("utf-8"))
            assert resume["it"] == 2 and resume["weights_fp"] == anchor["weights_fp"]
            assert resume["files"]["weights"] == "weights.json"
            assert not any(str(k).startswith("_") for k in resume), "内部键（_dir）泄进了包"
            base = f"{OFFLINE_PUSH_RESUME_DIR}/it-002"
            assert zf.read(f"{base}/weights.json") == weights
            assert zf.read(f"{base}/opt.tar") == b"OPT"
            assert zf.read(f"{base}/row.json") == b'{"it": 2}'

        # 同一份包 + 同一个地板 ⇒ 同一个 task_id（重派/重复投递不会被当成新单）
        zpath2, meta2 = disp.build_task_zip(COURSE, pack, "run-1", resume_it=2)
        assert meta2["task_id"] == meta["task_id"]
        # 没有地板 ⇒ 不带锚点目录（也不该误读 hub 上的旧锚点）
        zpath0, meta0 = disp.build_task_zip(COURSE, pack, "run-1")
        assert meta0["task_id"] != meta["task_id"]
        with zipfile.ZipFile(zpath0) as zf:
            assert not any(n.startswith(f"{OFFLINE_PUSH_RESUME_DIR}/") for n in zf.namelist())
    finally:
        for z in (zpath, zpath2, zpath0):
            if z.name:
                shutil.rmtree(z.parent, ignore_errors=True)


def test_adoption_accepts_only_the_same_unfinished_task(tmp_path: Path) -> None:
    """F9/F10：上传没拿到 202（超时/409）时，确定性 task_id 让「同一单」可判。"""
    state: dict = {}
    client = types.SimpleNamespace(get_state=lambda _url, _key: dict(state))
    hub, _pack = _mk_hub(tmp_path)
    disp, _workers = _dispatcher(hub, tmp_path, client_mod=client)
    try:
        disp.assignments.put(
            {
                "course": COURSE,
                "worker_id": "push:w1",
                "run_id": "run-1",
                "lease_token": "L",
                "phase": "dispatching",
            }
        )
        tid, sha = "0123456789abcdef", "s" * 64
        state.update(
            {
                "phase": "running",
                "ack": False,
                "task": {"task_id": tid, "course": COURSE, "pack_sha256": sha},
            }
        )
        meta = {"task_id": tid, "pack_sha256": sha, "resume_it": 2}
        adopted = disp._adopt_existing(COURSE, "http://w", "k", meta)
        assert adopted is True
        rec = disp.assignments.get(COURSE)
        assert rec is not None
        # 认领的是**同一单**（task_id/resume_it）；`phase` 仍是 `dispatching` —— 接管由
        # `_pump` 在「云机已受理」之后统一做（用户口径 2026-10-24，别在这里抢先写 running）。
        assert rec["task_id"] == tid and rec["phase"] == "dispatching" and rec["resume_it"] == 2

        # 别人的单（id 不同）⇒ 不接管，账本原样
        disp.assignments.set_fields(COURSE, task_id="", phase="dispatching")
        state["task"] = {**state["task"], "task_id": "fedcba9876543210"}
        adopted = disp._adopt_existing(COURSE, "http://w", "k", meta)
        assert adopted is False
        assert (disp.assignments.get(COURSE) or {}).get("task_id") == ""

        # 同 id 但已收尾（ack=true 且非 running）⇒ 重投只会 duplicate，不接管
        state["task"] = {**state["task"], "task_id": tid}
        state.update(phase="done", ack=True)
        adopted = disp._adopt_existing(COURSE, "http://w", "k", meta)
        assert adopted is False
    finally:
        disp.stop()


def test_settle_without_an_answer_is_parked_then_replayed(tmp_path: Path) -> None:
    """F3：收摊时 worker 没答（None/5xx）⇒ 记 `settling` 原样重放；有答（404/409）才算完。"""
    client = types.SimpleNamespace(
        cancel_task=lambda *_a, **_k: None, post_ack=lambda *_a, **_k: None
    )
    hub, _pack = _mk_hub(tmp_path)
    disp, _workers = _dispatcher(hub, tmp_path, client_mod=client)
    try:
        disp.assignments.put(
            {
                "course": COURSE,
                "worker_id": "push:w1",
                "task_id": "t" * 16,
                "run_id": "run-1",
                "lease_token": "L",
                "phase": "running",
                "cursor_it": 1,
                "revs": {"1": 0},
            }
        )
        rec = disp.assignments.get(COURSE)
        assert rec is not None
        # 替身走构造期的 `client_mod` 端口，不 patch `disp._client`：后者是模块对象，
        # 进程内所有 dispatcher 共享；打补丁会让别的用例留下的 pump 线程也打到假函数上
        # （2026-10-29 门禁红现场：`calls == ["cancel", "ack", "ack"]`，第三个 ack 不属于本单）。
        settled = disp._settle_assignment(
            COURSE,
            "http://w",
            "k",
            rec,
            SettlePlan(reason="conflict", cancel=True, free_worker=True, failed=True),
        )
        assert settled is False
        parked = disp.assignments.get(COURSE)
        assert parked is not None and parked["phase"] == "settling"
        assert parked["settle_reason"] == "conflict"
        assert parked["settle_cancel"] is True and parked["settle_free"] is True
        assert parked["settle_failed"] is True and parked["settle_at"] > 0

        calls: list[str] = []

        def fake_cancel(_url: str, _key: str, **_kw):
            calls.append("cancel")
            return 200, {}

        def fake_ack(_url: str, _key: str, _payload: dict, **_kw):
            calls.append("ack")
            return 200, {}

        client.cancel_task = fake_cancel
        client.post_ack = fake_ack
        retried = disp._settle_retry(
            COURSE, "http://w", "k", disp.assignments.get(COURSE) or parked
        )
        assert retried is True
        assert calls == ["cancel", "ack"]
        assert disp.assignments.get(COURSE) is None
    finally:
        disp.stop()


# ------------------------------------------------------------------ 拒绝面


class _OldWorker:
    """旧 worker：只有 GPU 那套 `/ping`（没有 `/offline/push/state`）。"""

    def __init__(self) -> None:
        class H(BaseHTTPRequestHandler):
            def log_message(self, *args: object, **kwargs: object) -> None:
                pass

            def do_GET(self) -> None:
                if self.path.split("?")[0] == "/ping":
                    respond_json(self, {"ok": True, "busy": False, "queued": 0, "done": 0})
                else:
                    respond_json(self, {"error": "not found"}, 404)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        serve_fast(self.server).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def test_old_worker_without_push_endpoints_is_never_dispatched(tmp_path: Path) -> None:
    """版本门（评审 P1-7）：`/state` 404 ⇒ `proto_ok=False`，一拍都不派。"""
    hub, _pack = _mk_hub(tmp_path)
    old = _OldWorker()
    disp, workers = _dispatcher(hub, tmp_path)
    try:
        workers.add({"id": "old", "url": old.url, "authKey": TOKEN})
        assert disp.tick(ping=True)["started"] == []
        assert workers.snapshot()[0]["proto_ok"] is False
        assert disp.tick(ping=False)["started"] == []
        assert disp.assignments.snapshot() == {}
        assert hub.offline_lease(COURSE) is None  # 没有白占租约
    finally:
        disp.stop()
        old.close()


def test_missing_pack_asks_the_console_to_export_instead_of_skipping(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """缺包 ⇒ pending_export + 触发导包（P0-4：push-only 部署的唯一导包入口），且只触发一次。"""
    hub, _pack = _mk_hub(tmp_path, pack=False)
    worker = _Worker(tmp_path)
    disp, workers = _dispatcher(hub, tmp_path)
    calls: list[str] = []

    def fake_trigger(_hub, course):
        calls.append(course)
        return {"decision": "trigger", "state": "triggered", "ok": True, "note": "ok"}

    _set(monkeypatch, disp_mod, trigger_pack_export=fake_trigger)
    try:
        workers.add({"id": "w1", "url": worker.url, "authKey": TOKEN})
        disp.tick(ping=True)
        disp.tick(ping=False)
        assert calls == [COURSE]
        assert hub.pending_export_of(COURSE).get("by") == "push:w1"
        # 冷却窗里不再打扰控制台（同一拍又过了一次）
        disp.tick(ping=False)
        assert calls == [COURSE]
        assert worker.task is None  # 没派单
    finally:
        disp.stop()
        worker.close()


def test_round_authority_mismatch_becomes_a_conflict_and_releases(tmp_path: Path) -> None:
    """worker 自报的 `run_id` 与 assignment 不符 ⇒ 不落盘、不推进 cursor、release（P0-5）。"""
    hub, _pack = _mk_hub(tmp_path)
    worker = _Worker(tmp_path, body_run_id="somebody-else", write_final=False)
    disp, workers = _dispatcher(hub, tmp_path)
    try:
        workers.add({"id": "w1", "url": worker.url, "authKey": TOKEN})
        disp.tick(ping=True)
        disp.tick(ping=False)
        assert _wait(lambda: disp.assignments.get(COURSE) is None)
        assert disp.conflicts == 1
        # 没落盘：hub 上没有 run-1 的产物目录
        assert not (_offline_root(hub) / "run-1").exists()
        assert hub.offline_lease(COURSE) is None
    finally:
        disp.stop()
        worker.close()


# ------------------------------------------------------------------ 共享 ingest 的权威面


def test_ingest_injects_the_assignment_run_id_when_the_body_omits_it(tmp_path: Path) -> None:
    """体里缺 `run_id` ⇒ 用 assignment 的（旧 outbox 可能没这个键，权威在 hub）。"""
    hub, _pack = _mk_hub(tmp_path)
    body = _artifact_body(run_id="", it=2)
    body.pop("run_id")
    status, res = ingest_offline_artifact(
        IngestArtifactSpec(hub, COURSE, body, run_id="assignment-run"), log=lambda _m: None
    )
    assert status == 200 and res["status"] == "accepted"
    assert (_offline_root(hub) / "assignment-run" / "it-002").is_dir()


def test_ingest_rejects_a_body_for_another_course_without_writing(tmp_path: Path) -> None:
    hub, _pack = _mk_hub(tmp_path)
    body = _artifact_body(run_id="run-1", it=1, course="other-course")
    status, res = ingest_offline_artifact(
        IngestArtifactSpec(hub, COURSE, body, run_id="run-1"), log=lambda _m: None
    )
    assert status == 409 and "course" in str(res.get("error") or "")
    assert not (_offline_root(hub) / "run-1").exists()


# ------------------------------------------------------------------ 控制台读面（W6）


def _admin_get(base: str, path: str) -> tuple[int, dict]:
    req = urllib.request.Request(base + path, headers={"Authorization": f"Bearer {TOKEN}"})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode("utf-8"))


def test_admin_offline_push_workers_exposes_state_without_secrets(tmp_path: Path) -> None:
    """W6-3：控制台读面给「谁在跑哪门课 / 每台在不在线」，但**不回** authKey / 租约 token。"""
    hub, _pack = _mk_hub(tmp_path)
    disp, workers = _dispatcher(hub, tmp_path)
    workers.add({"id": "w1", "url": "https://w1.example", "authKey": "sekret-key"})
    disp.assignments.put(
        {
            "course": COURSE,
            "worker_id": "w1",
            "task_id": "0123456789abcdef",
            "pack_sha256": "",
            "pack_name": "",
            "pack_path": "",
            "run_id": "run-1",
            "lease_token": "lease-secret",
            "resume_it": 0,
            "cursor_it": 3,
            "revs": {"1": 0, "2": 0, "3": 0},
            "phase": "running",
            "conflict": "",
            "created_at": 1.0,
            "updated_at": 2.0,
        }
    )
    srv = make_server(hub, 0, TOKEN, host="127.0.0.1", wiring=ServerWiring(offline_push=disp))
    serve_fast(srv).start()
    try:
        base = f"http://127.0.0.1:{srv.server_address[1]}"
        status, body = _admin_get(base, "/admin/offline-push-workers")
        assert status == 200
        assert body["capability"] == "offline_push"
        rows = body["workers"]["workers"]
        assert [w["id"] for w in rows] == ["w1"]
        assert rows[0].keys().isdisjoint({"key"}), "读面不许回 authKey（plan §6.7）"
        rec = body["assignments"][0]
        assert rec["course"] == COURSE and rec["cursor_it"] == 3
        assert rec.keys().isdisjoint({"lease_token"}), "租约 token 能续 TTL，不能回给读面"
    finally:
        srv.shutdown()
        srv.server_close()
        disp.stop()

    # 没挂离线派发器的 hub ⇒ 409（控制台据此显示「未挂载」，不把整行画成空）
    srv2 = make_server(hub, 0, TOKEN, host="127.0.0.1")
    serve_fast(srv2).start()
    try:
        base2 = f"http://127.0.0.1:{srv2.server_address[1]}"
        assert _admin_get(base2, "/admin/offline-push-workers")[0] == 409
    finally:
        srv2.shutdown()
        srv2.server_close()


# ── P0-7 第十八批：派发器的「读不到」与「我们错了」分开（2026-11-18）────────────


def test_a_dispatcher_with_no_root_asks_the_hub_instead_of_guessing(
    tmp_path: Path, monkeypatch
) -> None:
    """`traj_root()` 说 None ⇒ cwd（契约）；它自己抛 ⇒ 穿出去（不是「推不出来」）。"""
    hub, _ = _mk_hub(tmp_path)
    workers = OfflinePushWorkers(tmp_path / "rl-config.json", log=lambda _m: None)

    _set(monkeypatch, hub, traj_root=lambda: None)
    disp = OfflinePushDispatcher(
        OfflinePushSpec(hub=hub, workers=workers, token=TOKEN, port=0, log=lambda _m: None)
    )
    assert disp.assignments is not None  # 构造成功 = 落到了 cwd，没有拿 bug 去换缺省

    def boom():
        raise AttributeError("discover root descriptor changed")

    _set(monkeypatch, hub, traj_root=boom)
    with pytest.raises(AttributeError):
        OfflinePushDispatcher(
            OfflinePushSpec(hub=hub, workers=workers, token=TOKEN, port=0, log=lambda _m: None)
        )


def test_still_mine_treats_no_hold_as_mine_and_lets_our_bug_through(
    tmp_path: Path, monkeypatch
) -> None:
    """`hold_of` 返回 None = 没人持有（仍是我的）；`AttributeError` 不该被读成「还是我的」。"""
    hub, _ = _mk_hub(tmp_path)
    disp, _workers = _dispatcher(hub, tmp_path)
    rec = {"lease_token": "tok"}

    _set(monkeypatch, hub, course_open=lambda _c: True)
    _set(monkeypatch, hub, hold_of=lambda _c: None)
    assert disp.still_mine(COURSE, rec) is True

    def boom(_c):
        raise AttributeError("hold record shape changed")

    _set(monkeypatch, hub, hold_of=boom)
    with pytest.raises(AttributeError):
        disp.still_mine(COURSE, rec)


def test_an_unreadable_store_still_fails_open(tmp_path: Path, monkeypatch) -> None:
    """真失败形态：盘读不出来 ⇒ 不编（`still_mine` fail-open，`resume_ok` 保守）。"""
    hub, _ = _mk_hub(tmp_path)
    disp, _workers = _dispatcher(hub, tmp_path)

    def broken(_c):
        raise OSError("course tree is gone")

    _set(monkeypatch, hub, course_open=broken)
    assert disp.still_mine(COURSE, {"lease_token": "tok"}) is True
    _set(monkeypatch, hub, resume_anchor=broken)
    assert (
        disp.resume_ok(COURSE, {"pack_path": str(tmp_path / COURSE / f"task-{COURSE}.zip")})
        is False
    )
