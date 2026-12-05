"""自主离线交接（plan/auto-offline-handoff，2026-10-03）——★M4b 版本（课程无模式）。

治什么：开课时不再指定离线/在线 —— 一块离线盘（或云机）领走某门课**就是**「它在离线跑」，
hub 把「谁在跑」记成接管（hold）；协作派发被 hold 闸压住。本文件钉 hub 这一侧的判据：

  * **P0-1 无包死锁**：清单对每门在训课都允许「无包也 claimable」；claim 遇缺包 = 写
    `pending_export` 软态 + 请控制台导包 + 409 指路（不是 404），**不建 hold、不占闸**。
  * **P0-2 一拖一**：U2「一台盘一次只 drain 一门」是 **hub 侧不变量**（云机不可信），
    闸在 claim 的临界区、按 **worker** 判；release 后自动解除。
  * **唯一 opt-out = 停课**（删 `training-enabled.txt`）：默认清单不列，claim 409 `not_offline`。
  * **live 的 hold 不可被顶**（不变量 3）：`?takeover=1` 也不能覆盖活着的接管；要清只有
    两条路 —— 进度静默超阈（新主自动接管）或人到控制台点「强制解除接管」。
  * **§3.8 数据损坏防线**：hold 落 `offline-dispatch.json`，hub 重启后仍在。
  * **U3 waiting**：租约过期 ⇒ 该课照旧可被重领（不缩回任何「模式」）。
  * **U6 completed**：段末摘要报到跑满 ⇒ 不可再领；重导包（sha 变）自动解封。
  * **T4 排序**：按开课时间（`training-enabled.txt` 的 mtime）；读不到 ⇒ `+inf` 排最后。
  * **T8 stalled**：有人接管但无进度 / 有导包意向却超窗 ⇒ 出告警。

★M4b（2026-10-08，plan/worker-type-dispatch-model §3-M4b）把**模式**从这份文件里清掉了：
`mode_of` / `pinned` / `authority` / `seize` / `auto_handoff` 这些名字一律不再存在，
取而代之的是三件套：**hold**（谁在跑）· **pending_export**（有人在导包）· **completed**
（这段跑满了）。旧盘上的 mode/pinned/claimed_* 键**读到即忽略**（下方纯判据第一例钉死），
带模式参数的 admin POST 响亮 400（同文件 `test_admin_courses_rejects_the_retired_mode_actions`）。
"""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.error
import urllib.request
import zipfile
from collections.abc import Callable
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import cast

import pytest

from common.protocol import (
    AUTH_HEADER,
    COURSE_ENABLE_MARKER,
    OFFLINE_CLAIM_PATH,
    OFFLINE_HEARTBEAT_PATH,
    OFFLINE_HOLD_PATH,
    OFFLINE_PROGRESS_PATH,
    OFFLINE_RELEASE_PATH,
    OFFLINE_RESULT_PATH,
    OFFLINE_TASK_PACK_PATH,
    OFFLINE_TASKS_PATH,
)
from hub import offline as offline_mod
from hub import offline_ingest as ingest_mod
from hub import task_pack as task_pack_mod
from hub.queue_offline import (
    auto_claimable,
    dispatch_record_default,
    dispatch_record_merge,
    open_time_key,
    stall_verdict,
)
from hub.seams import NetPort
from hub.server import HubQueue, make_server
from hub.store_leases import LeaseSpec
from hub.task_pack import lease_verdict
from tests.helpers.http_server import serve_fast


# P0-8 第一百五十七刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)




TOKEN = "sekret"
#: autouse 夹具会把 `console_export_status` 打桩；这里的解析用例要拿**真函数**（import 期抓一份）。
_REAL_CONSOLE_EXPORT_STATUS = task_pack_mod.console_export_status
#: 「这个键没出现在响应里」的哨兵（与「给了 null」区分开：旧控制台不返回 `exporting`）。
_MISSING = object()

#: 清单行的字段全集（★M4b 守卫：mode/authority/pinned/seize/auto_handoff 一个都不许回来）。
ROW_KEYS = {
    "course",
    "kind",
    "state",
    "claimable",
    "reason",
    "busy",
    "open_time",
    "pack",
    "run_id",
    "it",
    "end_it",
    "stale_reason",
    "holder",
    "bc_owner",
    "bc_job",
    "hold",
    "pending_export",
    "progress",
}


# ------------------------------------------------------------------ 夹具


def _boot(
    tmp_path: Path, now_fn: Callable[[], float] | None = None
) -> tuple[str, HubQueue, ThreadingHTTPServer]:
    hub = HubQueue({}, discover_root=tmp_path, now_fn=now_fn)
    srv = make_server(hub, 0, TOKEN, host="127.0.0.1")
    serve_fast(srv).start()
    return f"http://127.0.0.1:{srv.server_address[1]}", hub, srv


def _req(
    base: str, path: str, *, method: str = "GET", token: str = TOKEN
) -> tuple[int, bytes]:
    req = urllib.request.Request(
        base + path, headers={AUTH_HEADER: f"Bearer {token}"}, method=method
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def _json(raw: bytes) -> dict:
    try:
        loaded = json.loads(raw.decode("utf-8"))
    except ValueError:
        return {}
    return loaded if isinstance(loaded, dict) else {}


def _course(tmp_path: Path, hub: HubQueue, course: str, *, marker: bool = True) -> None:
    """造一门被 hub 发现的课（目录 + 账本 + 开课标记）。"""
    (tmp_path / course / "remote-jobs").mkdir(parents=True, exist_ok=True)
    (tmp_path / course / "training_log.jsonl").touch()
    if marker:
        (tmp_path / course / COURSE_ENABLE_MARKER).write_text("", encoding="utf-8")
    hub.discover(force=True)


def _pack(tmp_path: Path, course: str, payload: bytes | None = None) -> Path:
    d = tmp_path / course
    d.mkdir(parents=True, exist_ok=True)
    p = d / f"task-{course}.zip"
    p.write_bytes(payload if payload is not None else f"PK-test-{course}".encode())
    return p


def _stub_auto_handoff(monkeypatch, result: tuple[bool, str] = (True, "ok")) -> list[str]:
    calls: list[str] = []

    def fake(course: str, log=None):
        calls.append(course)
        return result

    # patch 面 = 两个调用点所在的模块：`hub.offline`（claim / 交接腿）与 `hub.offline_ingest`
    # （段末滚下一段 + 缺包请导包 —— W5 把它们抽成共享入账面后住在这里）。两者都是真调用点，
    # 只打一边会漏真发 HTTP。
    _set(monkeypatch, offline_mod, trigger_auto_handoff=fake)
    _set(monkeypatch, ingest_mod, trigger_auto_handoff=fake)
    return calls


def _stub_console_export_status(
    monkeypatch,
    *,
    unknown: bool = True,
    ok: bool = False,
    reason: str = "",
    at_now: bool = True,
    at: float = 0.0,
    present: bool | None = None,
    exporting: bool | None = None,
) -> list[str]:
    """打桩**网络**那一层（`hub.task_pack.console_export_status`）。

    只打这一层：限频 / 「只认新事实」/ 记账那半是**真实逻辑**，用例要盖它（plan §3.3）。
    `at` 缺省取**调用时刻**（= 晚于上一次触发 ⇒ 这份失败算这一轮的）；要造「上一轮的失败」
    就传 `at_now=False, at=<很小的数>`。

    `exporting` ★ 2026-10-22 三态：`True` 在跑 / `False` 确认没有 / `None` 控制台没给（旧版本）。
    缺省 `None` ⇒ 现有用例走「旧控制台」语义，行为不变。
    """
    calls: list[str] = []

    def fake(course: str, log=None, timeout=None, net=None):
        calls.append(course)
        if unknown:
            # `present` 缺省跟随 `unknown`：不可达时不给（调用方也不该用）。
            return {
                "unknown": True,
                **({"present": present} if present is not None else {}),
                "exporting": exporting,
            }
        return {
            "ok": ok,
            "reason": reason,
            "at": (time.time() if at_now else at),
            "present": True if present is None else present,
            "exporting": exporting,
        }

    _set(monkeypatch, task_pack_mod, console_export_status=fake)
    return calls


@pytest.fixture(autouse=True)
def _clean_trigger_books(monkeypatch):
    """每个用例都从「控制台可达 + 触发账本干净」起步。

    ★ 2026-10-04：**默认把控制台触发打桩**——有包那条腿（claim 成功）现在也会请控制台核对
    包的新鲜度（`hub/offline._ask_console_freshness`），真发 HTTP 会打到开发机上正在跑的
    控制台（:8900，会给这里的假课程写真配置）。需要自定义结果的用例自己再调
    `_stub_auto_handoff(monkeypatch, ...)`——后打的桩生效（同一个 MonkeyPatch 实例）。
    """
    from hub.task_pack import reset_auto_handoff_triggers

    _stub_auto_handoff(monkeypatch)
    # ★ 2026-10-15（J3）：**控制台导出状态的只读回读**也要打桩——导包窗里云机每 ~60s 重试一次
    #   claim，那条路会去问控制台「上次导出成没成」；真发 HTTP 会打到开发机上正在跑的控制台
    #   （:8900）。需要自定义结论的用例自己再调 `_stub_console_export_status(...)`。
    _stub_console_export_status(monkeypatch, unknown=True)
    reset_auto_handoff_triggers()
    yield
    reset_auto_handoff_triggers()


# ------------------------------------------------------------------ 纯判据


def test_dispatch_record_merge_ignores_the_retired_mode_keys() -> None:
    """★M4b：旧文件的 mode/pinned/claimed_*/flipped_at **读到即忽略**（不报错、不复活）。

    为什么宽容：派发状态是「重启后能不能继续跑」的唯一依据，一个写半行的 json 不该让
    hub 起不来；而旧键若被当成「有人持有」，就是幽灵接管（派发闸与本机 held 派生一起停摆）。
    """
    old = dispatch_record_merge(
        {
            "mode": "offline",
            "pinned": True,
            "claimed_offline": True,
            "claimed_by": "w1",
            "claimed_at": "x",
            "flipped_at": 1.0,
        }
    )
    assert old == dispatch_record_default()
    # ★ 2026-10-21（plan/offline-deliver-stall §2.3）：形状多了 `hold_restored_for_at`
    # （恢复宽限的代次水位）；它**不是**玩法状态，缺省 0.0，旧文件读到即 0。
    assert set(old) == {
        "v",
        "completed_pack_sha",
        "hold",
        "pending_export",
        "hold_restored_for_at",
        "updated_at",
    }
    assert old["hold_restored_for_at"] == 0.0
    assert old["v"] == 2
    # v2 的三个真字段照归一（含坏值退回「没有」而不是幽灵）
    good = dispatch_record_merge(
        {
            "hold": {
                "worker_id": "w1",
                "token": "t",
                "at": 5.0,
                "last_progress_at": 6.0,
                "touch_at": 7.0,
            },
            "pending_export": {"by": "w2", "at": 8.0},
            "completed_pack_sha": "abc",
            "updated_at": "9",
        }
    )
    assert good["hold"]["worker_id"] == "w1" and good["pending_export"]["by"] == "w2"
    assert good["completed_pack_sha"] == "abc" and good["updated_at"] == 9.0
    assert dispatch_record_merge({"hold": {"worker_id": "", "token": ""}})["hold"] == {}
    assert dispatch_record_merge(None) == dispatch_record_default()


def test_open_time_key_sentinel_sorts_last_not_first() -> None:
    assert open_time_key(123.0) == 123.0
    assert open_time_key(None) > 1e18  # +inf：升序里排最后（0.0 会排最前）


def test_auto_claimable_table() -> None:
    """清单/claim 同源的唯一判据（★M4b：`auto`/`offline`/`pack_exists` 三个形参已删）。"""
    ok: dict = {}
    assert auto_claimable(holder_present=False, completed=False, busy=False, **ok) is True
    assert auto_claimable(holder_present=False, completed=False, busy=True) is False  # 一拖一
    assert auto_claimable(holder_present=False, completed=True, busy=False) is False  # 跑满
    # 有主 ⇒ 不可领；但主失联（stale）或已成墓碑（revoked）⇒ 不算挡领（五轮 P0-A）
    assert auto_claimable(holder_present=True, completed=False, busy=False) is False
    assert (
        auto_claimable(
            holder_present=True, completed=False, busy=False, holder_stale=True
        )
        is True
    )
    assert (
        auto_claimable(
            holder_present=True, completed=False, busy=False, holder_revoked=True
        )
        is True
    )


def test_stall_verdict_covers_both_legs() -> None:
    """① running 无进度 / ② 有导包意向却超窗（★M4b：去掉了 `treat_offline`/`authority`）。"""

    def verdict(
        *,
        holder: bool,
        now: float,
        last_progress: float = 0.0,
        pending_export_at: float = 0.0,
        export_window: float = 0.0,
    ) -> str:
        return stall_verdict(
            completed=False,
            holder_present=holder,
            last_progress_mtime=last_progress,
            threshold=100.0,
            now=now,
            pending_export_at=pending_export_at,
            export_window=export_window,
        )

    assert verdict(holder=True, now=1000.0) == "running-stale"
    assert verdict(holder=True, now=1000.0, last_progress=950.0) == ""
    # 无人接管、没有导包意向 ⇒ 不报警（不能平白把「刚开课还没人领」算成停滞）
    assert verdict(holder=False, now=1e9) == ""
    assert verdict(holder=False, now=1000.0, pending_export_at=500.0, export_window=100.0) == (
        "pending-export"
    )
    assert verdict(holder=False, now=1000.0, pending_export_at=950.0, export_window=100.0) == ""
    assert stall_verdict(
        completed=True,
        holder_present=True,
        last_progress_mtime=0.0,
        threshold=100.0,
        now=1000.0,
    ) == ""


def test_stall_verdict_pending_export_leg_uses_the_export_window_and_anchor() -> None:
    """★M1b：② 的锚是**导包意向**的时刻（`pending_export.at`），窗是导包窗（独立常量）。

    为什么不能拿 ① 的 threshold 当 ② 的窗：前者是「在跑但没进度」的容许量（1800s），后者是
    「说了要导包、多久没动静算出事」（= 导包窗 900s），两个语义不同值也不同。
    """

    def verdict(
        *,
        now: float,
        pending_export_at: float,
        export_window: float = 0.0,
    ) -> str:
        return stall_verdict(
            completed=False,
            holder_present=False,
            last_progress_mtime=0.0,
            threshold=100.0,
            now=now,
            pending_export_at=pending_export_at,
            export_window=export_window,
        )

    # 只有导包意向：窗内不算停、超窗算停（窗 = export_window，不是 threshold）
    assert verdict(now=1000.0, pending_export_at=950.0, export_window=100.0) == ""
    assert (
        verdict(now=1000.0, pending_export_at=899.0, export_window=100.0) == "pending-export"
    )
    # 不给 export_window ⇒ 退回 threshold（旧调用点/旧形状的缺省，不制造新的失败态）
    assert verdict(now=1000.0, pending_export_at=899.0) == "pending-export"
    assert verdict(now=1000.0, pending_export_at=950.0) == ""


def test_lease_verdict_six_states() -> None:
    """P0-1 表驱动：expired→revoked→mine→stale→foreign（顺序即语义）。"""
    now = 1000.0
    live = {
        "worker_id": "w1",
        "at": now - 10.0,
        "expires_at": now + 500.0,
        "last_progress_at": now - 10.0,
        "revoked": False,
    }
    assert lease_verdict(now, None, "w1") == "free"
    assert lease_verdict(now, dict(live), "w1") == "mine"
    assert lease_verdict(now, dict(live), "w2") == "foreign"
    assert lease_verdict(now, {"worker_id": "w1", "expires_at": now - 1.0}, "w1") == "expired"
    tomb = dict(live, revoked=True)
    # 墓碑是全局否决、不看身份：老主与新主都判 revoked（且排在 mine 之前）
    assert lease_verdict(now, tomb, "w1") == "revoked"
    assert lease_verdict(now, dict(tomb), "w2") == "revoked"
    silent = dict(live, last_progress_at=now - 901.0)
    assert lease_verdict(now, silent, "w2") == "stale"
    # 自己静默后回来判 mine（不被自己 409）——顺序里 mine 在 stale 之前
    assert lease_verdict(now, silent, "w1") == "mine"
    # ★M4b：没有**进度**字段 = 不可证明活着 ⇒ stale（旧的 `beat_at` + 180s 退回腿已删：
    # 心跳只续 TTL，「心跳活、进度死」正是两条事故的原形）
    beat_only = {
        "worker_id": "w1",
        "at": now - 10.0,
        "expires_at": now + 500.0,
        "beat_at": now - 1.0,
    }
    assert lease_verdict(now, beat_only, "w2") == "stale"


# ------------------------------------------------------------------ 清单面


def test_open_course_without_pack_is_claimable(tmp_path: Path) -> None:
    """P0-1 的回归锚：无包的在训课在清单里可领（缺包不是「不可领」），且行里没有模式键。"""
    hub = HubQueue({}, discover_root=tmp_path)
    _course(tmp_path, hub, "c5-gae")
    rows = hub.offline_tasks()
    row = next(r for r in rows if r["course"] == "c5-gae")
    assert row["state"] == "no_pack"
    assert row["claimable"] is True
    assert row["pack"] is None
    assert row["hold"] == {} and row["pending_export"] == {}
    assert set(row) == ROW_KEYS, sorted(set(row) ^ ROW_KEYS)
    for dead in ("mode", "authority", "pinned", "seize", "auto_handoff", "claimed_offline"):
        assert dead not in row, dead


def test_stopped_course_is_hidden_from_the_offline_disk(tmp_path: Path) -> None:
    """唯一 opt-out = 停课（删 `training-enabled.txt`）：默认清单不列，`?include=all` 给
    `not_offline`，claim 409 `not_offline`。"""
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae")
    os.remove(tmp_path / "c5-gae" / COURSE_ENABLE_MARKER)
    assert {r["course"] for r in hub.offline_tasks()} == set()
    rows_all = {r["course"]: r for r in hub.offline_tasks(include_all=True)}
    assert rows_all["c5-gae"]["state"] == "not_offline"
    assert rows_all["c5-gae"]["claimable"] is False
    assert rows_all["c5-gae"]["reason"].startswith("not_offline")
    st, raw = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")
    body = _json(raw)
    assert st == 409 and body["not_offline"] is True, body
    assert "不在训练中" in body["error"], body


def test_stopped_residue_is_excluded_from_default_list(tmp_path: Path) -> None:
    """★M4b：停课残留（盘上还留着 mode=offline 的旧记录、标记已删）默认清单**不列**——
    「唯一 opt-out = 停课」不被任何旧记录绕过；`?include=all` 里可见（state=not_offline）。"""
    hub = HubQueue({}, discover_root=tmp_path)
    _course(tmp_path, hub, "residue")
    _course(tmp_path, hub, "live")
    for c in ("residue", "live"):
        _pack(tmp_path, c)
    # 旧形状的派发记录（v1：mode=offline）——读到即忽略，既不列也不可领
    (tmp_path / "residue" / "offline-dispatch.json").write_text(
        json.dumps({"mode": "offline", "pinned": True, "claimed_offline": True}),
        encoding="utf-8",
    )
    # 标记在发现之后删掉（真实场景：控制台停课删标记，而 hub 的表在下次扫描前还记着它）
    os.remove(tmp_path / "residue" / COURSE_ENABLE_MARKER)
    os.utime(tmp_path / "live" / COURSE_ENABLE_MARKER, (100.0, 100.0))
    rows = [r["course"] for r in hub.offline_tasks()]
    assert rows == ["live"]
    assert hub.open_time_of("residue") > 1e18
    all_rows = {r["course"]: r for r in hub.offline_tasks(include_all=True)}
    assert all_rows["residue"]["state"] == "not_offline"
    assert all_rows["residue"]["claimable"] is False


def test_course_without_pack_sorts_last_not_first(tmp_path: Path) -> None:
    """T4 + P1-5：同级时无包课排最后（升序里 `0.0` 会把它顶到最前）。"""
    hub = HubQueue({}, discover_root=tmp_path)
    _course(tmp_path, hub, "with-pack")
    _pack(tmp_path, "with-pack")
    _course(tmp_path, hub, "no-pack")
    rows = hub.offline_tasks()
    assert [r["course"] for r in rows] == ["with-pack", "no-pack"]
    # 无包课的状态名次更高（no_pack=3 > ready=0）——同时钉住「不是靠 mtime 碰巧」。
    assert rows[1]["state"] == "no_pack"


def test_sort_key_is_open_time_not_pack_mtime(tmp_path: Path) -> None:
    hub = HubQueue({}, discover_root=tmp_path)
    for c in ("old-course", "new-course"):
        _course(tmp_path, hub, c)
        _pack(tmp_path, c)
    # 包 mtime 故意反向：新开的课包更旧（旧实现按包 mtime 会把它排前）
    os.utime(tmp_path / "new-course" / "task-new-course.zip", (100.0, 100.0))
    os.utime(tmp_path / "old-course" / "task-old-course.zip", (900.0, 900.0))
    os.utime(tmp_path / "old-course" / COURSE_ENABLE_MARKER, (1000.0, 1000.0))
    os.utime(tmp_path / "new-course" / COURSE_ENABLE_MARKER, (5000.0, 5000.0))
    rows = [r["course"] for r in hub.offline_tasks()]
    assert rows == ["old-course", "new-course"]


def test_cold_course_follows_the_open_marker(tmp_path: Path) -> None:
    """不在表的冷课：判据只看**开课标记**（★M4b：`authority`/`seize` 已删）。

    为什么看盘不看表：课程表是「1 小时新鲜度扫描」的产物，而自主课本机不训练 ⇒ 冷掉或
    hub 重启后它从表里消失；那时只认表就会让「缺包自愈」在最需要它的场景里静默失效。
    """
    hub = HubQueue({}, discover_root=tmp_path)
    d = tmp_path / "cold"
    (d / "remote-jobs").mkdir(parents=True)
    (d / COURSE_ENABLE_MARKER).write_text("", encoding="utf-8")
    _pack(tmp_path, "cold")
    row = next(r for r in hub.offline_tasks() if r["course"] == "cold")
    assert row["claimable"] is True and row["state"] == "ready"
    # 标记删掉（停课）⇒ 从候选面消失（唯一 opt-out）；冷课连 `?include=all` 也不复活——
    # ★M4b：`not_offline` 行只服务**表里**（发现过）的课（`_order`），而冷课从没进过表。
    os.remove(d / COURSE_ENABLE_MARKER)
    assert [r["course"] for r in hub.offline_tasks()] == []
    assert [r["course"] for r in hub.offline_tasks(include_all=True)] == []


# ------------------------------------------------------------------ claim 面


def test_claim_without_pack_records_pending_export_and_triggers_export(
    tmp_path: Path, monkeypatch
) -> None:
    """P0-1：claim 建模入口 —— 缺包不再是 404，而是记 `pending_export` + 触发导包 + 409 指路。"""
    calls = _stub_auto_handoff(monkeypatch)
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    st, raw = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")
    body = _json(raw)
    assert st == 409, body
    assert body["pending_export"] is True and body["triggered"] is True
    assert body["give_up"] is False
    assert "auto_handoff" not in body, "★M4b：响应里不再有模式时代的 auto_handoff 键"
    assert calls == ["c5-gae"]
    # 软态落盘：by=本 worker、at>0；**不建 hold、不建租约**（Q1）
    assert hub.pending_export_of("c5-gae")["by"] == "w1"
    assert hub.pending_export_of("c5-gae")["at"] > 0
    assert hub.hold_of("c5-gae") == {} and hub.offline_lease("c5-gae") is None
    disk = json.loads(
        (tmp_path / "c5-gae" / "offline-dispatch.json").read_text(encoding="utf-8")
    )
    assert "mode" not in disk and "claimed_offline" not in disk and "pinned" not in disk
    # 再问一次：节流（不重复打扰控制台）
    st2, raw2 = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")
    assert st2 == 409 and _json(raw2)["triggered"] is False
    assert calls == ["c5-gae"]


def _arm_trigger_aged(course: str, age: float) -> None:
    """把触发账本拨到 `age` 秒前（造「本窗口已触发过、且已过启动宽限」的现场）。"""
    task_pack_mod.note_auto_handoff_trigger(course, now=time.time() - age)


def test_throttled_window_says_no_export_process_when_console_confirms(
    tmp_path: Path, monkeypatch
) -> None:
    """★ 2026-10-22：节流窗里的话必须是**控制台确认过的事实**，不是「我触发过」的同义词。

    现场（22:33 y31-*）：y30-stack 的导出占着**全局**锁 8s，四门课的自动交接在同一秒全被
    skip；hub 只知道自己触发过 ⇒ 云机连收 8 分钟「已经在导包了（节流窗内不重复触发）」，
    而 `tmp/y31-{pickup,horizon,null}/` 下连 `export-bundle.log` 都没有（进程一次没起）。

    现在：控制台明说 `exporting=false`、且已过 `EXPORT_START_GRACE_SEC` ⇒ 说「没有导出进程」
    并 `give_up`（云机换下一门课，不在一次**从没启动**的导出上空等到 deadline）。
    """
    _stub_auto_handoff(monkeypatch)
    _stub_console_export_status(monkeypatch, unknown=True, present=False, exporting=False)
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _arm_trigger_aged("c5-gae", task_pack_mod.EXPORT_START_GRACE_SEC + 30)
    body = _json(
        _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")[1]
    )
    assert body["triggered"] is False, body
    assert body["give_up"] is True, body
    assert body["export_state"] == "not_started", body
    # 唯一保留的**文本**判据：钉住旧谎言不回来（`trigger_note` 本身就是给云机/人看的交付物；
    # 同族先例 = 2026-10-15 J3 那条 `trigger_note`，见 `test_source_text_assert_budget` 模块头）。
    assert "已经在导包了" not in body["trigger_note"], body


def test_throttled_window_says_running_when_console_confirms(
    tmp_path: Path, monkeypatch
) -> None:
    """反向：控制台确认进程在跑 ⇒ 如实说「正在跑」，**不** give_up。

    为什么这两个必须成对：只加「没起」那一半，等于把「正在导」也判成 `give_up` —— 而
    导出长达数分钟，云机会在导出最需要等待的时候换课（比原 bug 更糟）。
    """
    _stub_auto_handoff(monkeypatch)
    _stub_console_export_status(monkeypatch, unknown=True, present=True, exporting=True)
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _arm_trigger_aged("c5-gae", task_pack_mod.EXPORT_START_GRACE_SEC + 30)
    body = _json(
        _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")[1]
    )
    assert body["give_up"] is False, body
    assert body["export_state"] == "running", body


def test_throttled_window_old_console_is_never_read_as_not_running(
    tmp_path: Path, monkeypatch
) -> None:
    """旧控制台不返回 `exporting` ⇒ `None` ⇒ **不许**判成「没起」（会误伤正在跑的导出）。

    `None` 与 `False` 必须分开：前者是「不知道」，后者是「确认没有」。把不知道当没有，
    等于把一次 6 分钟的导出在 90 秒时判死。
    """
    _stub_auto_handoff(monkeypatch)
    _stub_console_export_status(monkeypatch, unknown=True, exporting=None)
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _arm_trigger_aged("c5-gae", task_pack_mod.EXPORT_START_GRACE_SEC + 30)
    body = _json(
        _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")[1]
    )
    assert body["give_up"] is False, body
    assert body["export_state"] == "unknown", body


def test_console_export_failure_stops_the_blind_retries(tmp_path: Path, monkeypatch) -> None:
    """★ J3（`plan/offline-open-ended-iters-and-loud-export` §3.3）：控制台说「上次导出失败」⇒
    hub **不再盲重试**，并把**第一手原因**写进读面。

    现场（2026-10-14 用户报障第二条）：导出每次都失败，而 hub 的 `give_up` 与读面**完全不知道**
    「导出失败」，只能演成「一直在试」（重试上界又是进程内记忆，重启即清零 ⇒ 看起来永远在失败）。
    """
    from hub.task_pack import auto_handoff_failure

    _stub_auto_handoff(monkeypatch)
    asked = _stub_console_export_status(
        monkeypatch,
        unknown=False,
        ok=False,
        reason="SystemExit: [run_rl] --export-bundle 需要 --run-iters 说明整段长度",
    )
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    url = f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1"
    # ① 第一次：正常触发导包
    assert _json(_req(base, url, method="POST")[1])["triggered"] is True
    # ② 第二次（节流窗内）：问一次控制台 ⇒ 看到**新**失败，原因进 line
    b2 = _json(_req(base, url, method="POST")[1])
    assert b2["triggered"] is False
    assert "--run-iters" in b2["trigger_note"], b2
    # ★ 2026-10-22：问到失败就**当场** `give_up`（原来要等下一次 claim 走 `failed` 分支），
    #   而 `export_failed` 跟着一起亮——云机与面板都该一眼看出是「导出失败」而非「没起」。
    assert (b2["give_up"], b2["export_failed"]) == (True, True), b2
    # ③ 第三次：已知失败 ⇒ 直接 `failed`（不再触发），`give_up` 与 `export_failed` 一起递给云机
    b3 = _json(_req(base, url, method="POST")[1])
    assert (b3["give_up"], b3["export_failed"]) == (True, True), b3
    assert auto_handoff_failure("c5-gae")[0] == (
        "SystemExit: [run_rl] --export-bundle 需要 --run-iters 说明整段长度"
    )
    # 限频：整段里只向控制台问过一次（导出是分钟级，每 60s 一次没有意义）
    assert asked == ["c5-gae"], asked


def test_stale_failure_and_unknown_status_never_change_the_verdict(
    tmp_path: Path, monkeypatch
) -> None:
    """两条**不归罪**的口径：上一轮的失败文件（`at` 早于本次触发）与不可知（没写过状态 / 不可达）。

    为什么必须分开（同 P0-1 那族坑）：拿上一轮的失败去归罪这一轮 = 误伤；把「不可知」当失败
    = 把「正在跑」读成「坏了」（旧读面正是把两者折叠在一起的）。
    """
    from hub.task_pack import auto_handoff_failure

    _stub_auto_handoff(monkeypatch)
    asked = _stub_console_export_status(
        monkeypatch, unknown=False, ok=False, reason="上一轮留下的失败", at_now=False, at=1.0
    )
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    url = f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1"
    assert _json(_req(base, url, method="POST")[1])["triggered"] is True
    b2 = _json(_req(base, url, method="POST")[1])
    assert b2["export_failed"] is False, b2
    # 未记账（「不可知」与「上一轮的失败」都不该进读面）
    assert auto_handoff_failure("c5-gae") == ("", 0.0)
    assert asked == ["c5-gae"]


def test_console_status_running_stale_or_expired_is_unknown(monkeypatch) -> None:
    """`running`/`stale`/`expired` 一律映射 `unknown`：不把「进行中」当失败、不把陈旧当成功。

    v1 的新 bug：启动写 `ok:false, running:true` ⇒ 这里若只看 `ok`，hub 会立刻
    记一笔失败（`pack_triggers().note_failure`）并停试 900s（导出还在跑）。
    """

    class _Resp:
        def __init__(self, status: dict | None, exporting: object = _MISSING) -> None:
            self._status = status
            self._exporting = exporting

        def __enter__(self):
            return self

        def __exit__(self, *_a) -> None:
            return None

        def read(self) -> bytes:
            doc: dict = {"status": self._status}
            if self._exporting is not _MISSING:
                doc["exporting"] = self._exporting
            return json.dumps(doc).encode("utf-8")

    def ask(status: dict | None, exporting: object = _MISSING) -> dict:
        class _Net:
            def open(self, _req, timeout=None):
                return _Resp(status, exporting)

        _set(monkeypatch, task_pack_mod, console_export_status=_REAL_CONSOLE_EXPORT_STATUS)
        return _REAL_CONSOLE_EXPORT_STATUS("c1", net=cast(NetPort, _Net()))

    # ★ 2026-10-22：返回值多了 `present` / `exporting` 两个事实字段（`exporting` 三态，
    #   旧控制台不给 ⇒ `None`，**不许当 False**）。
    base = {"running": False, "stale": False, "expired": False, "reason": "", "at": 1.0}
    unknown = {"unknown": True, "present": True, "exporting": None}
    assert ask({**base, "ok": False, "running": True, "reason": "导出进行中"}) == unknown
    assert ask({**base, "ok": True, "stale": True}) == unknown
    assert ask({**base, "ok": False, "expired": True, "reason": "超时"}) == unknown
    assert ask({**base, "ok": False, "reason": "boom", "at": 2.0}) == {
        "ok": False,
        "reason": "boom",
        "at": 2.0,
        "present": True,
        "exporting": None,
    }
    # 控制台给了在跑判据就原样透出（hub 靠它说真话，不靠 status 字段猜）
    assert ask({**base, "ok": False, "running": True}, exporting=True) == {
        "unknown": True,
        "present": True,
        "exporting": True,
    }
    # 没有状态文件（从没跑过导出）：present=False + exporting=False 是**两个独立事实**
    assert ask(None, exporting=False) == {
        "unknown": True,
        "present": False,
        "exporting": False,
    }


def test_auto_handoff_decision_failed_window_expires() -> None:
    """`failed` 的窗口锚是**那份状态的写入时刻**（持久），不是进程内计数（重启即清零）。

    窗口过 ⇒ 回到正常档（允许再试一次）；这正是「试满 3 次就 give_up」做不到的事
    （`reset_auto_handoff_triggers` 在换主/超窗时清零 ⇒ 每 900s 又能重试）——evaluating P1-6。
    """
    from hub.task_pack import (
        TASK_BUNDLE_FAILURE_WINDOW_SEC,
        auto_handoff_decision,
        note_auto_handoff_trigger,
        pack_triggers,
        reset_auto_handoff_triggers,
    )

    reset_auto_handoff_triggers()
    try:
        now = time.time()
        note_auto_handoff_trigger("c5-x", now=now)
        pack_triggers().note_failure("c5-x", "boom", now)
        assert auto_handoff_decision("c5-x", now=now + 1) == "failed"
        assert auto_handoff_decision("c5-x", now=now + TASK_BUNDLE_FAILURE_WINDOW_SEC + 1) == "trigger"
        # 包出现 / 换主清零 ⇒ 失败记录一并清掉（新事实优先）
        reset_auto_handoff_triggers("c5-x")
        assert auto_handoff_decision("c5-x", now=now + 1) == "trigger"
    finally:
        reset_auto_handoff_triggers()


def test_claim_without_pack_degrades_when_console_unreachable(
    tmp_path: Path, monkeypatch
) -> None:
    _stub_auto_handoff(monkeypatch, (False, "OSError"))
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    st, raw = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")
    body = _json(raw)
    assert st == 409 and body["pending_export"] is True
    assert "控制台" in body["trigger_note"], body
    # 半状态可见：软态已记下（别的盘排序靠后）但没人跑 ⇒ 由 stalled 告警兜（另一条用例）


def test_stopped_course_with_pack_is_rejected(tmp_path: Path) -> None:
    """★六轮 F3 + ★M4b：停课 ⇒ 409 `not_offline`（**有包也不可领**：停课不是「等人导包」）。

    旧判据（`mode != offline` 才拒）随模式删除——那个洞（停课后旧 `mode=offline` 记录让云机
    整段跑）在新判据下不存在：判据是**开课标记**，与任何历史记录无关。
    """
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae")
    (tmp_path / "c5-gae" / "offline-dispatch.json").write_text(
        json.dumps({"mode": "offline", "pinned": True}), encoding="utf-8"
    )
    os.remove(tmp_path / "c5-gae" / COURSE_ENABLE_MARKER)
    assert [r["course"] for r in hub.offline_tasks()] == []
    st, raw = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")
    body = _json(raw)
    assert st == 409 and body["not_offline"] is True, body
    # 缺包也走同一条 409：不替停掉的课触发导包
    os.remove(tmp_path / "c5-gae" / "task-c5-gae.zip")
    st2, raw2 = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")
    body2 = _json(raw2)
    assert st2 == 409 and body2["not_offline"] is True, body2
    assert hub.pending_export_of("c5-gae") == {}


def test_claim_with_pack_grants_hold_and_leaves_the_job_queue_alone(tmp_path: Path) -> None:
    """★M4b 行为变更：claim 成功 = **建 hold**，不再翻模式、不再撤单。

    为什么撤单那条腿必须走：旧写法「claim 自动课 ⇒ 撤掉未认领的在线 job」的前提是
    「这门课被切成离线、在线 job 不再有人领」。新模型里没有切模式，在线 job 照旧可被协作盘
    领走（hub 的一拖一只管同一台盘）——所以领走一门课**不许**动它的队列，否则会静默吃掉
    在线盘的活（这正是本轮重构要拆的耦合）。
    """
    base, hub, srv = _boot(tmp_path)
    try:
        _course(tmp_path, hub, "c5-gae")
        _pack(tmp_path, "c5-gae")
        hub._stores["c5-gae"].publish(
            "job-1", {"job_id": "job-1", "it": 3, "role": "online"}, b"PK\x03\x04fake"
        )
        st, raw = _req(
            base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST"
        )
        assert st == 200, raw[:200]
        assert hub.hold_of("c5-gae")["worker_id"] == "w1"
        assert (hub.offline_lease("c5-gae") or {}).get("worker_id") == "w1"
        disk = json.loads(
            (tmp_path / "c5-gae" / "offline-dispatch.json").read_text(encoding="utf-8")
        )
        assert disk["hold"]["worker_id"] == "w1" and disk["v"] == 2
        assert "mode" not in disk and "claimed_offline" not in disk
        # 队列一字不动（既没撤单、也照旧可被在线盘领）
        assert hub.claimable_job_ids("c5-gae") == ["job-1"]
        assert not (tmp_path / "c5-gae" / "remote-jobs" / "job_cancelled.jsonl").exists()
    finally:
        srv.shutdown()


def test_claim_with_pack_asks_console_for_freshness(tmp_path: Path, monkeypatch) -> None:
    """★ 2026-10-04 用户报障的回归锚（抢占在训课 ⇒ 在线权重/动量白丢？）。

    有包那条腿（claim 成功）过去**不问控制台** ⇒ 盘上的旧包被直接取走；而离线腿的
    续跑锚点只认回传/导入的轮次（`queue_resume.resume_sources`），**看不见本机在线轮**。
    现在 claim 成功也要请控制台按「包比权重/源码新?」判一次（旧包由控制台**同步**作废 +
    重导 ⇒ 云机随后取包拿到的一定是新包）。
    """
    calls = _stub_auto_handoff(monkeypatch)
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae")
    st, raw = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")
    assert st == 200, raw[:200]
    body = _json(raw)
    assert calls == ["c5-gae"], "有包的抢占也要问一次控制台（不然旧包直接开跑）"
    assert "新鲜度" in body.get("handoff", ""), body
    # 交还后另一门课：stub 账本清零再 claim，确认「每次 claim 都会问一次」
    token = body["lease"]["token"]
    assert (
        _req(base, f"{OFFLINE_RELEASE_PATH}?course=c5-gae&lease={token}", method="POST")[0]
        == 200
    )
    calls.clear()
    _course(tmp_path, hub, "c-other")
    _pack(tmp_path, "c-other")
    st2, raw2 = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c-other&worker=w1", method="POST")
    assert st2 == 200, raw2[:200]
    assert calls == ["c-other"]


def test_claim_hold_anchor_is_stamped_when_the_lease_reaches_the_client(
    tmp_path: Path, monkeypatch
) -> None:
    """claim 的进度锚打在**响应时刻**（不是 claim 开头）：控制台核对是阻塞调用。

    真事故（2026-10-08 e2e 三条红）：`_ask_console_freshness` 在 claim 成功后、响应前同步跑
    （控制台不可达时实测 ~2s，上限 `TASK_PACK_TRIGGER_TIMEOUT_SEC=8s`），而 hold 的第一个
    进度锚在 claim 开头就打了 ⇒ 秒级判活窗（e2e 的 2s）下，刚交到客户端手里的 hold 当场
    是 stale：`GET /offline/hold` 回 `state=stale`、清单 `claimable` 翻 true、同一台盘的
    busy 闸同时失效（一拖一形同虚设）。
    """
    monkeypatch.setenv("BCITY_HOLD_PROGRESS_STALE_SEC", "2")
    clock = [1000.0]

    def slow_console(course: str, log=None) -> tuple[bool, str]:
        clock[0] += 5.0  # 控制台核对耗 5s（> 判活窗 2s）
        return True, "ok"

    _set(monkeypatch, offline_mod, trigger_auto_handoff=slow_console)
    base, hub, _srv = _boot(tmp_path, now_fn=lambda: clock[0])
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae")
    st, raw = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")
    assert st == 200, raw[:200]
    hold = hub.hold_of("c5-gae")
    assert hold["state"] == "live", hold
    assert hold["last_progress_at"] == pytest.approx(1005.0)
    # 闸的镜像同拍跟随（否则「拿到租约」与「别人能不能碰这门课」分叉）
    store = hub.course_store("c5-gae")
    assert store is not None
    assert store.hold_blocked() == "held:w1"


def test_claim_with_pack_degrades_when_console_unreachable(tmp_path: Path, monkeypatch) -> None:
    """控制台不可达：claim 照常成功，只在回执里说清（不制造新的失败态）。"""
    _stub_auto_handoff(monkeypatch, (False, "OSError"))
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae")
    st, raw = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")
    assert st == 200, raw[:200]
    assert "控制台不可达" in _json(raw).get("handoff", ""), raw[:300]


def test_restart_keeps_the_hold_from_disk(tmp_path: Path) -> None:
    """§3.8 数据损坏防线（★M4b 版）：重启后正在跑的课**仍被接管**（不被启动参数解封）。

    旧版钉的是「盘上 `mode=offline` ⇒ 启动参数说 online 也照跑」；模式没了之后，同一个防护
    责任整个落在 **hold**（「谁在跑」是唯一的独占判据）。
    """
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae")
    assert (
        _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")[0]
        == 200
    )
    # 模拟重启：同一目录、带一个「模式段」（旧启动参数，现在只记 WARN）
    hub2 = HubQueue({}, discover_root=tmp_path, order=["c5-gae"], ignored_modes={"c5-gae"})
    hub2.discover(force=True)
    assert hub2.hold_of("c5-gae")["worker_id"] == "w1"
    assert hub2.mode_ignored("c5-gae") is True, "启动参数的模式段只记 WARN 标记"
    row = next(r for r in hub2.offline_tasks() if r["course"] == "c5-gae")
    assert row["state"] == "claimed" and row["claimable"] is False
    store2 = hub2.course_store("c5-gae")
    assert store2 is not None
    assert store2.hold_blocked() == "held:w1"


def test_busy_gate_blocks_the_same_worker_and_releases(tmp_path: Path) -> None:
    """U2 一拖一：**同一台盘**任一时刻至多一门 running（Q3/D3）；release 后闸自动解除。

    ★M1b 语义变更：一拖一按 **worker** 判（不再是「全局只有一门」）——两台盘各跑一门是
    多机并行的本意。而清单的 `busy`/`claimable` 只有**带 `?worker=`** 才知道「你在跑什么」，
    不带就是**上界**语义（`claimable=true` 只保证「无并发时能领」，plan §1.5.4-P2-x/§69）。
    """
    base, hub, _srv = _boot(tmp_path)
    for c in ("c-a", "c-b"):
        _course(tmp_path, hub, c)
        _pack(tmp_path, c)
    st, raw = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c-a&worker=w1", method="POST")
    assert st == 200, raw[:200]
    # 不带 worker ⇒ 上界：两台盘的多机并行在这里必须看起来「都可领」。
    upper = {r["course"]: r for r in hub.offline_tasks()}
    assert upper["c-b"]["claimable"] is True
    assert upper["c-b"]["busy"] is False
    # 带 worker=w1 ⇒ 一拖一生效（同一台盘）：c-b 看着不可领，拒因说得清「你在哪门课上」。
    rows = {r["course"]: r for r in hub.offline_tasks(worker="w1")}
    assert rows["c-b"]["claimable"] is False
    assert str(rows["c-b"]["reason"]).startswith("busy:")
    assert "c-a" in str(rows["c-b"]["reason"])
    st2, raw2 = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c-b&worker=w1", method="POST")
    body2 = _json(raw2)
    assert st2 == 409 and body2["busy"] is True, body2
    # 而**另一台盘** w2 领 c-b 不受 w1 影响（多机并行）
    st_w2, raw_w2 = _req(
        base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c-b&worker=w2", method="POST"
    )
    assert st_w2 == 200, raw_w2[:200]
    # release c-a ⇒ w1 的 c-b 不再吃 busy，而是被别人带 held
    token = _json(raw)["lease"]["token"]
    rel = _req(base, f"{OFFLINE_RELEASE_PATH}?course=c-a&lease={token}", method="POST")
    assert rel[0] == 200, rel[1][:200]
    rows2 = {r["course"]: r for r in hub.offline_tasks(worker="w1")}
    assert rows2["c-b"]["claimable"] is False  # 现在挡它的是 w2 的 hold（不是 busy）
    assert str(rows2["c-b"]["reason"]).startswith("held:")
    rel_w2 = _req(
        base,
        f"{OFFLINE_RELEASE_PATH}?course=c-b&lease={_json(raw_w2)['lease']['token']}",
        method="POST",
    )
    assert rel_w2[0] == 200, rel_w2[1][:200]
    st3, raw3 = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c-b&worker=w1", method="POST")
    assert st3 == 200, raw3[:200]


def test_pending_export_soft_state_does_not_gate_others(tmp_path: Path, monkeypatch) -> None:
    """★M1b / Q1 反转（旧名 `test_pending_export_window_also_blocks_second_course`）：

    导包窗口（包还没出现 / `pending_export` 软态）**不占任何闸**——旧行为是「一次导包把所有
    盘冻住」，那正是本次重构要拆的痛点（F11：`_busy_locked` 的腿②整条删）。现在：同一台盘
    可以同时让两门课进入导包态（导包是几十分钟的后台活），而**包到手那一刻**才由 `note_hold`
    建 hold、才吃一拖一。
    """
    _stub_auto_handoff(monkeypatch)
    base, hub, _srv = _boot(tmp_path)
    for c in ("c-a", "c-b"):
        _course(tmp_path, hub, c)
    st_a, raw_a = _req(
        base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c-a&worker=w1", method="POST"
    )
    assert st_a == 409 and _json(raw_a)["pending_export"] is True
    row_a = next(r for r in hub.offline_tasks(worker="w1") if r["course"] == "c-a")
    assert row_a["state"] == "no_pack"
    assert row_a["pending_export"]["by"] == "w1"
    assert row_a["hold"] == {}  # Q1：无包 claim **不建 hold**
    # 同一台盘的 c-b 照旧可领（导包软态不占闸），且 c-b 的 claim 也走导包腿。
    rows = {r["course"]: r for r in hub.offline_tasks(worker="w1")}
    assert rows["c-b"]["claimable"] is True
    assert rows["c-b"]["busy"] is False
    st, raw = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c-b&worker=w1", method="POST")
    assert st == 409 and _json(raw)["pending_export"] is True
    assert _json(raw).get("busy") is None


def test_waiting_course_is_reclaimable_after_lease_expiry(tmp_path: Path) -> None:
    """U3：掉线后一直等待（无人持有），过期后照旧可被重连续领。"""
    clock = [0.0]
    base, hub, _srv = _boot(tmp_path, now_fn=lambda: clock[0])
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae")
    st, raw = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")
    assert st == 200, raw[:200]
    clock[0] += 1000.0  # 租约 TTL=900 ⇒ 过期
    assert hub.offline_lease("c5-gae") is None
    rows = {r["course"]: r for r in hub.offline_tasks()}
    assert rows["c5-gae"]["state"] == "ready"  # 可被重连续领（waiting 的出口之一）
    assert rows["c5-gae"]["claimable"] is True
    # 盘上的 hold 仍写着 w1：但它的进度已静默超阈 ⇒ 新主自动接管（清单说得出理由）
    assert rows["c5-gae"]["holder"]["worker_id"] == "w1"
    assert rows["c5-gae"]["holder"]["stale"] is True
    assert str(rows["c5-gae"]["reason"]).startswith("held-stale")
    st2, raw2 = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w2", method="POST")
    assert st2 == 200, raw2[:200]


def test_completed_pack_cannot_be_reclaimed_until_re_export(tmp_path: Path) -> None:
    """U6 + 二轮 P1-1：跑满锚在**包 sha** 上；重导包（sha 变）自动解封。"""
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae", b"PK-old")
    assert (
        _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")[0]
        == 200
    )
    hub.note_offline_completed("c5-gae")
    st, raw = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")
    body = _json(raw)
    assert st == 409 and body["completed"] is True, body
    rows = {r["course"]: r for r in hub.offline_tasks()}
    assert rows["c5-gae"]["state"] == "completed" and rows["c5-gae"]["claimable"] is False
    # 重导：新 sha ⇒ 自动解封
    from hub.task_pack import file_sha256

    _pack(tmp_path, "c5-gae", b"PK-new")
    assert (
        hub.completion_blocked(
            "c5-gae", file_sha256(tmp_path / "c5-gae" / "task-c5-gae.zip")
        )
        is False
    )


def test_stalled_alert_covers_pending_export_window(tmp_path: Path, monkeypatch) -> None:
    """T8：记了导包意向、没人跑 ⇒ 告警（不能靠「人总会看到」）。"""
    _stub_auto_handoff(monkeypatch)
    clock = [1000.0]  # 不用 0：`pending_export.at=0` 与「没有锚点」不可区分（生产时钟恒为墙钟）
    base, hub, _srv = _boot(tmp_path, now_fn=lambda: clock[0])
    _course(tmp_path, hub, "c5-gae")
    assert (
        _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")[0]
        == 409
    )
    assert hub.offline_stalled() == []  # 刚开始导包：不算停
    clock[0] += 2000.0  # 超过缺省阈值 1800s
    stalled = hub.offline_stalled()
    assert [s["course"] for s in stalled] == ["c5-gae"]
    assert stalled[0]["why"] == "pending-export"
    st, raw = _req(base, "/admin/offline")
    assert st == 200 and _json(raw)["stalled"][0]["course"] == "c5-gae"


def test_stalled_age_is_the_hold_age_when_there_never_was_progress(
    tmp_path: Path, monkeypatch
) -> None:
    """2026-10-25 真机假警报：从没有过产物/进度时，`age_sec` 不能给 0。

    0 会被控制台读成「0 分钟没有新进度」——真实语义是「接管之后一条进度都没有」，
    静默时长正是**接管龄**（`holder.age_sec`）。
    """
    _stub_auto_handoff(monkeypatch)
    clock = [1000.0]
    base, hub, _srv = _boot(tmp_path, now_fn=lambda: clock[0])
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae")
    st, raw = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")
    assert st == 200, raw  # 接管成立（hold 落盘，at=1000）
    clock[0] += 2000.0  # 超过停滞阈 1800s
    stalled = hub.offline_stalled()
    assert [s["course"] for s in stalled] == ["c5-gae"]
    assert stalled[0]["why"] == "running-stale"
    assert stalled[0]["age_sec"] >= 1900.0, f"age_sec={stalled[0]['age_sec']}（不许是 0）"


def test_admin_courses_exposes_hold_and_release_hold_clears_it(
    tmp_path: Path, monkeypatch
) -> None:
    """★M1b：控制台的「强制解除接管」= `/admin/courses?...&release_hold=1`。

    两个面一起钉：① 读面（`/admin/courses` 的 `held`/`holder`/`pending_export`）——控制台
    据此渲染徽标；② 写面（release_hold）= 立墓碑 + 清 hold，且**进程重启后仍然有效**
    （hold 是落盘的，而内存租约可能已经没了 —— 那正是人在现场最可能遇到的情形）。
    """
    _stub_auto_handoff(monkeypatch)
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    hub.note_hold("c5-gae", worker_id="cloud-1", token="tok-1")
    st, raw = _req(base, "/admin/courses")
    row = next(r for r in _json(raw)["courses"] if r["course"] == "c5-gae")
    assert st == 200 and row["held"] is True and row["holder"] == "cloud-1", row
    assert set(row) == {"course", "training", "held", "holder", "pending_export", "mode_ignored"}
    # 清掉内存租约（模拟「hub 重启过，盘上还有 hold」）⇒ release_hold 仍要清得掉
    hub._leases.clear()
    st, raw = _req(base, "/admin/courses?course=c5-gae&release_hold=1", method="POST")
    assert st == 200 and _json(raw)["released"] is True, raw
    assert hub.hold_of("c5-gae") == {}
    st, raw = _req(base, "/admin/courses")
    row = next(r for r in _json(raw)["courses"] if r["course"] == "c5-gae")
    assert row["held"] is False and row["holder"] == ""
    # 本来就没接管 ⇒ 409（「没得解」要说出来，别谎报成功）
    st, raw = _req(base, "/admin/courses?course=c5-gae&release_hold=1", method="POST")
    assert st == 409 and _json(raw)["released"] is False, raw


def test_admin_courses_rejects_the_retired_mode_actions(tmp_path: Path) -> None:
    """★M4b 退役钉：带 `mode`/`pin`/`drop_jobs` 的 POST ⇒ **400 + 退役文案**（响亮，不静默失败）。

    为什么不是 200 静默忽略：旧控制台 / 老脚本 / 人手里的 curl 会以为「切模式成功」，
    而实际上什么都没发生——响亮 400 是唯一能让人去刷新页面的信号（兼容矩阵：旧 console ×
    新 hub ⇒ 400 退役文案）。
    """
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    for qs in ("mode=offline", "mode=online&pin=1", "mode=offline&pin=1&drop_jobs=1", "drop_jobs=1"):
        st, raw = _req(base, f"/admin/courses?course=c5-gae&{qs}", method="POST")
        body = _json(raw)
        assert st == 400, (qs, st, body)
        assert "已退役" in body["error"], (qs, body)
    # 未知动作同样 400（不是 200 的空承诺）
    st, raw = _req(base, "/admin/courses?course=c5-gae&boom=1", method="POST")
    assert st == 400 and "未知动作" in _json(raw)["error"], raw
    assert hub.hold_of("c5-gae") == {}


def test_admin_queue_has_no_mode_or_authority_fields(tmp_path: Path) -> None:
    """★M4b：`/admin/queue` 每课行**不再**有 `mode`/`authority`/`pinned`；`/admin/offline`
    的租约带 stale/revoked（接管面的两个读点口径一致）。"""
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae")
    assert (
        _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")[0]
        == 200
    )
    q = _json(_req(base, "/admin/queue")[1])
    row = q["courses"]["c5-gae"]
    for dead in ("mode", "authority", "pinned"):
        assert dead not in row, dead
    # 接管读数在（嵌套 `hold`，与 /admin/courses 同源——控制台 holdFacts 读的正是它）
    assert row["hold"]["state"] == "live" and row["hold"]["worker_id"] == "w1"
    assert q.get("offline") is None, "★M4b：队列观测顶层不再有 offline 课程清单"
    leases = _json(_req(base, "/admin/offline")[1])["leases"]
    assert leases["c5-gae"]["worker_id"] == "w1"
    assert leases["c5-gae"]["revoked"] is False and leases["c5-gae"]["stale"] is False
    # 强制解除接管 ⇒ 墓碑（保留在 /admin/offline，不静默删）且清单行可渲染 held-revoked
    assert (
        _req(base, "/admin/courses?course=c5-gae&release_hold=1", method="POST")[0] == 200
    )
    leases2 = _json(_req(base, "/admin/offline")[1])["leases"]
    assert leases2["c5-gae"]["revoked"] is True
    row2 = next(r for r in hub.offline_tasks() if r["course"] == "c5-gae")
    assert row2["holder"] is not None and row2["holder"]["revoked"] is True
    assert str(row2["reason"]).startswith("held-revoked")
    assert row2["claimable"] is True


def _post_json(base: str, path: str, body: dict) -> tuple[int, bytes]:
    req = urllib.request.Request(
        base + path,
        data=json.dumps(body).encode("utf-8"),
        headers={AUTH_HEADER: f"Bearer {TOKEN}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def test_result_end_it_reached_marks_completed_and_is_served(tmp_path: Path) -> None:
    """T6：段末摘要自报跑满 ⇒ `/admin/offline.results` 按 run_id 带出 ∧ 该包记 completed。

    三件事一起钉（缺任何一件 T6 的链就断在这）：
      ① `end_it_reached` 进白名单（rec + 应答）；② 真的联动 `note_offline_completed`
      （此前它只有测试直接调 = 死代码）；③ 读面能按 run_id 被控制台取走。
    """
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae", b"PK-done")
    st, raw = _post_json(
        base,
        OFFLINE_RESULT_PATH,
        {
            "course": "c5-gae",
            "run_id": "seg-1",
            "it_end": 110,
            "state": "complete",
            "end_it_reached": True,
        },
    )
    assert st == 200 and _json(raw)["end_it_reached"] is True, raw[:200]
    st2, raw2 = _req(base, "/admin/offline")
    rec = _json(raw2)["results"]["c5-gae"]["seg-1"]
    assert rec["end_it_reached"] is True and rec["it_end"] == 110 and rec["state"] == "complete"
    # 生产链：completed ⇒ 不可再领（U6；claim 409 + completed 标记）
    from hub.task_pack import file_sha256

    sha = file_sha256(tmp_path / "c5-gae" / "task-c5-gae.zip")
    assert hub.completion_blocked("c5-gae", sha) is True
    st3, raw3 = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")
    assert st3 == 409 and _json(raw3)["completed"] is True, raw3[:200]


# ─────────────────── J2：段末三态（封课 vs 滚下一段） ───────────────────
#
# plan/offline-open-ended-iters-and-loud-export §3.2.2/§3.2.3：
#   * 段末**照旧盖章**（`completed_pack_sha` = 「这份包别再发了」的唯一机制，不动它）；
#   * 事先**主动触发**一次下一段导出（与 claim 无关 ⇒ 解掉 completed 死锁）；
#   * 只有**课末**（`course`）不发下一段；未知也不发（宁可少滚一次，不白烧一次导出）。


def _pack_with_plan(tmp_path: Path, course: str, plan: dict) -> Path:
    """写一份**真 zip** 的包（含 `plan.json`）—— hub 的反推兜底读的就是它。"""
    d = tmp_path / course
    d.mkdir(parents=True, exist_ok=True)
    p = d / f"task-{course}.zip"
    with zipfile.ZipFile(p, "w") as zf:
        zf.writestr("plan.json", json.dumps(plan))
    return p


def _post_segment_end(
    base: str, course: str, *, run_id: str, it_end: int, kind: str | None
) -> tuple[int, dict]:
    body: dict = {
        "course": course,
        "run_id": run_id,
        "it_end": it_end,
        "state": "complete",
        "end_it_reached": True,
    }
    if kind is not None:
        body["seg_end_kind"] = kind
    st, raw = _post_json(base, OFFLINE_RESULT_PATH, body)
    return st, _json(raw)


def _sealed_and_claimable(tmp_path: Path, hub: HubQueue, course: str) -> tuple[bool, bool]:
    from hub.task_pack import file_sha256

    sha = file_sha256(tmp_path / course / f"task-{course}.zip")
    row = next(r for r in hub.offline_tasks() if r["course"] == course)
    return hub.completion_blocked(course, sha), bool(row["claimable"])


def test_open_segment_end_seals_and_triggers_the_next_segment(
    tmp_path: Path, monkeypatch
) -> None:
    """J2 正例：无限课的段末（`open`）⇒ 盖章（不可再领）∧ 触发下一段。

    三件一起钉：① 盖章照旧；② 触发了一次（`calls`）；③ 读面带出三态（控制台凭它决定
    要不要转交 `run_complete`——每一段都亮「已完成」就是漏了这个键）。
    """
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack_with_plan(
        tmp_path,
        "c5-gae",
        {"start_it": 0, "end_it": 500, "iters_total": 0, "open_ended": True},
    )
    calls = _stub_auto_handoff(monkeypatch)
    st, doc = _post_segment_end(base, "c5-gae", run_id="seg-open-1", it_end=500, kind="open")
    assert st == 200 and doc["completed_sealed"] is True, doc
    assert doc["seg_end_kind"] == "open", doc
    assert calls == ["c5-gae"], "段末必须主动请控制台出下一段（与 claim 无关）"
    sealed, claimable = _sealed_and_claimable(tmp_path, hub, "c5-gae")
    assert sealed is True and claimable is False, "这份包不得再被第二个节点领走"
    st2, raw2 = _req(base, "/admin/offline")
    rec = _json(raw2)["results"]["c5-gae"]["seg-open-1"]
    assert rec["seg_end_kind"] == "open" and rec["end_it_reached"] is True


def test_course_end_seals_without_triggering_a_next_segment(tmp_path: Path, monkeypatch) -> None:
    """J2 反例（课末）：`course` ⇒ 照旧盖章但**不发**下一段（课跑完了，没有下一段）。"""
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack_with_plan(
        tmp_path,
        "c5-gae",
        {"start_it": 0, "end_it": 10, "iters_total": 10, "open_ended": False},
    )
    calls = _stub_auto_handoff(monkeypatch)
    st, doc = _post_segment_end(base, "c5-gae", run_id="seg-last", it_end=10, kind="course")
    assert st == 200 and doc["completed_sealed"] is True and doc["seg_end_kind"] == "course"
    assert calls == []


def test_partial_finite_segment_triggers_the_next_segment(tmp_path: Path, monkeypatch) -> None:
    """J2 第三格（P0-3）：有限课程被 `--run-iters` 截短的一段 = **段末**，不是课末。

    v1 的「`end_it_reached` ∧ 非开区间 ⇒ 课末」会把这一格误判成课末 ⇒ 课被提前封死
    （而它本该续下一段——今天的人手动续段路径也是这一格）。
    """
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack_with_plan(
        tmp_path,
        "c5-gae",
        {"start_it": 0, "end_it": 5, "iters_total": 10, "open_ended": False},
    )
    calls = _stub_auto_handoff(monkeypatch)
    st, doc = _post_segment_end(base, "c5-gae", run_id="seg-part", it_end=5, kind="segment")
    assert st == 200 and doc["seg_end_kind"] == "segment", doc
    assert calls == ["c5-gae"]


def test_missing_segment_kind_falls_back_to_the_pack_plan(tmp_path: Path, monkeypatch) -> None:
    """P1-8 兜底：老快照子进程不认新键 ⇒ hub 从**包里的 `plan.json`** 反推三态。

    为什么不接受「没自报就当课末」：那会让无限课的段末永远滚不起来；也不接受「没自报就
    当段末」：课末会白烧一次导出（而每次触发 = 一次 code-snapshot + 一次 git push）。
    包里那份计划与云机读的是同一份只读事实 ⇒ 反推不造第二份事实源。
    """
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack_with_plan(
        tmp_path,
        "c5-gae",
        {"start_it": 0, "end_it": 500, "iters_total": 0, "open_ended": True},
    )
    calls = _stub_auto_handoff(monkeypatch)
    st, doc = _post_segment_end(base, "c5-gae", run_id="seg-old", it_end=500, kind=None)
    assert st == 200 and doc["completed_sealed"] is True, doc
    assert doc["seg_end_kind"] == "open", doc  # 反推出的那一格
    assert calls == ["c5-gae"]


def test_unknown_kind_with_unreadable_pack_does_not_trigger(tmp_path: Path, monkeypatch) -> None:
    """反探针：包里的计划也读不到（不是真 zip）⇒ **不触发**（宁可少滚一次）。"""
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae", b"PK-not-a-real-zip")
    calls = _stub_auto_handoff(monkeypatch)
    st, doc = _post_segment_end(base, "c5-gae", run_id="seg-unknown", it_end=500, kind=None)
    assert st == 200 and doc["seg_end_kind"] == "", doc
    assert calls == []


def test_a_known_export_failure_blocks_the_next_segment_trigger(
    tmp_path: Path, monkeypatch
) -> None:
    """J3 Ⓞ J2 的交点：已知导出失败（窗口锚 = 那份状态的写入时刻）⇒ 段末这条腿也不重试。

    否则段末会绕过「失败就不烧快照」的纪律（而它是**新**建的那条触发路）。
    """
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack_with_plan(
        tmp_path,
        "c5-gae",
        {"start_it": 0, "end_it": 500, "iters_total": 0, "open_ended": True},
    )
    calls = _stub_auto_handoff(monkeypatch)
    task_pack_mod.pack_triggers().note_failure("c5-gae", "静态拒因：轮数 > 硬上界", time.time())
    st, doc = _post_segment_end(base, "c5-gae", run_id="seg-open-2", it_end=500, kind="open")
    assert st == 200 and doc["completed_sealed"] is True, doc
    assert calls == [], "已知导出失败还在窗口内 ⇒ 不重复触发"


def test_result_without_end_flag_does_not_mark_completed(tmp_path: Path) -> None:
    """半段摘要（没有 `end_it_reached`）不得把包封成 completed（T6 负向）。"""
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae", b"PK-mid")
    st, raw = _post_json(
        base,
        OFFLINE_RESULT_PATH,
        {"course": "c5-gae", "run_id": "seg-mid", "it_end": 40, "state": "budget"},
    )
    assert st == 200 and _json(raw)["end_it_reached"] is False, raw[:200]
    st2, raw2 = _req(base, "/admin/offline")
    assert _json(raw2)["results"]["c5-gae"]["seg-mid"]["end_it_reached"] is False
    # 未跑满 ⇒ 照旧可领（回归锚：别把每一次段末摘要都封包）
    assert (
        _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")[0]
        == 200
    )


def test_admin_courses_get_reports_hold_state(tmp_path: Path) -> None:
    """`/admin/courses` 的 GET 行读的是 **hold**（★M4b：`claimed_offline`/`pinned` 已删）。"""
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae")
    assert (
        _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")[0]
        == 200
    )
    st, raw = _req(base, "/admin/courses")
    row = _json(raw)["courses"][0]
    assert st == 200
    assert row["held"] is True and row["holder"] == "w1"
    assert row["training"] is True and row["pending_export"] is False
    for dead in ("claimed_offline", "pinned", "mode", "authority"):
        assert dead not in row, dead
    # 交还 ⇒ held 立刻回 false（清完协作派发当天恢复）
    tok = str((hub.offline_lease("c5-gae") or {}).get("token") or "")
    assert _req(base, f"{OFFLINE_RELEASE_PATH}?course=c5-gae&lease={tok}", method="POST")[0] == 200
    row2 = next(r for r in _json(_req(base, "/admin/courses")[1])["courses"] if r["course"] == "c5-gae")
    assert row2["held"] is False and row2["holder"] == ""


# ------------------------------------------------------------------ 队列面（撤单 vs claim）


def _publish_job(hub: HubQueue, course: str, jid: str, *, it: int = 3) -> None:
    """往某课 store 发一份未结算 job（payload 落盘即进可领池）。role 显式给 online。"""
    hub._stores[course].publish(
        jid, {"job_id": jid, "it": it, "role": "online"}, b"PK\x03\x04fake"
    )


def _cancelled_ids(hub: HubQueue, course: str) -> set[str]:
    return {
        str(e.get("job_id"))
        for e in hub._stores[course]._read_ledger()
        if e.get("event") == "job_cancelled"
    }


def test_missing_pack_claim_does_not_drop_unclaimed_jobs(tmp_path: Path, monkeypatch) -> None:
    """★M4b 行为变更（旧名 `test_auto_claim_offline_drops_unclaimed_jobs`）：claim **不再撤单**。

    旧写法把「切模式」与「撤掉未认领的在线 job」绑在一起；模式退役后撤单腿一并删除
    （裁决 Q2 的原意是「与人的开关共用同一条切模式链」，而那条链整体不存在了）。
    后果是**可见的**：一门课的队列要么由在线盘照常领走，要么由离线盘 claim 后照常取走
    ——不再有任何路径静默作废别人的活。要撤单只有人工动作（`cancel_unsettled_jobs`）。
    """
    _stub_auto_handoff(monkeypatch)
    base, hub, srv = _boot(tmp_path)
    try:
        _course(tmp_path, hub, "c5-gae")
        _publish_job(hub, "c5-gae", "stale-1")
        st, raw = _req(
            base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=tpu-1", method="POST"
        )
        assert st == 409 and _json(raw)["pending_export"] is True, raw[:200]
        assert _cancelled_ids(hub, "c5-gae") == set()
        assert hub.claimable_job_ids("c5-gae") == ["stale-1"]
        # 有包的那条腿同样不撤单
        _pack(tmp_path, "c5-gae")
        st2, raw2 = _req(
            base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=tpu-1", method="POST"
        )
        assert st2 == 200, raw2[:200]
        assert _cancelled_ids(hub, "c5-gae") == set()
        assert hub.claimable_job_ids("c5-gae") == ["stale-1"]
    finally:
        srv.shutdown()


def test_cancelled_job_is_rejected_even_with_stale_peek(tmp_path: Path) -> None:
    """作废有两道：账本（真闸，重启后仍作废）+ 进程内 set（挡「拿作废前 peek 的 jid 硬领」）。

    ★M4b：作废的唯一入口是 `cancel_unsettled_jobs`（人的动作 / 停课链）；claim 不再撤单。
    """
    base, hub, srv = _boot(tmp_path)
    try:
        _course(tmp_path, hub, "c5-gae")
        _publish_job(hub, "c5-gae", "gone-1")
        store = hub.course_store("c5-gae")
        assert store is not None
        assert store.cancel_unsettled_jobs(reason="test") == ["gone-1"]
        assert store.claimable_job_ids() == []  # 账本真闸：池子里没有它了
        assert store.claim(LeaseSpec("gone-1", worker_id="w1")) is None  # 即时闸：硬领也被拒
        assert store.lease_worker("gone-1") == "", "被拒的认领不该留下租约"
    finally:
        srv.shutdown()


def test_republish_after_cancel_revives_job(tmp_path: Path) -> None:
    """六轮 F1：生产 republish = 磁盘 IPC 写一条**晚于** `job_cancelled` 的 `job_pending`
    （`remote/hub_client.publish_job` 无条件追加，`hub_client.py:1058-1075`）。hub 的即时闸
    （`_cancelled`）必须按账本净态对账放行——否则「peek 可见 ∧ claim 永远 cancelled」。"""
    base, hub, srv = _boot(tmp_path)
    try:
        _course(tmp_path, hub, "c5-gae")
        _publish_job(hub, "c5-gae", "rev-1")
        st = hub.course_store("c5-gae")
        assert st is not None
        assert st.cancel_unsettled_jobs(reason="test") == ["rev-1"]
        assert st.claim(LeaseSpec("rev-1", worker_id="w1")) is None  # 未复活：净态仍是撤单
        # 逐字复刻生产写者的那一行（同一 jsonl、同一事件形状）
        with open(st.jsonl_path, "a", encoding="utf-8") as f:
            f.write(
                json.dumps(
                    {"event": "job_pending", "job_id": "rev-1", "runId": "r1", "it": 3, "ts": 1.0}
                )
                + "\n"
            )
        assert "rev-1" in st.claimable_job_ids()  # 池可见
        token = st.claim(LeaseSpec("rev-1", worker_id="w1"))  # 即时闸对账 ⇒ 放行
        assert token is not None
        assert st.is_cancelled("rev-1") is False
    finally:
        srv.shutdown()


# ------------------------------------------------------------------ 六轮评审（2026-10-05）


def test_stale_lease_is_reclaimed_by_new_worker(tmp_path: Path, monkeypatch) -> None:
    """T3（hub 侧）：**进度**静默超阈 ⇒ 清单 stale+claimable、新主 claim 200（带 reclaimed）、
    旧主心跳 409 `taken`；同一 worker 回来仍判 mine。

    ★M1b/F2：超阈的尺子从「心跳静默 180s」换成「**进度**静默 900s」——两者是**两个量级**
    （心跳 60s 一跳，进度按轮/按检查点）。本用例用 env 把新阈值调到 180s，保持原来的
    时间尺（这同时钉住「生效的是新阈值，不是那个旧常量」）。
    """
    monkeypatch.setenv("BCITY_HOLD_PROGRESS_STALE_SEC", "180")
    clock = [1000.0]
    base, hub, _srv = _boot(tmp_path, now_fn=lambda: clock[0])
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae")
    st, raw = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")
    assert st == 200, raw[:200]
    tok1 = _json(raw)["lease"]["token"]
    clock[0] += 200.0  # 进度静默超阈（env 调成 180s）但未过 TTL
    row = next(r for r in hub.offline_tasks() if r["course"] == "c5-gae")
    assert row["claimable"] is True and row["holder"]["stale"] is True
    assert str(row["reason"]).startswith("held-stale")
    st2, raw2 = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w2", method="POST")
    body2 = _json(raw2)
    assert st2 == 200 and body2["lease"].get("reclaimed") is True, body2
    assert body2["lease"]["reclaimed_from"] == "w1"
    assert body2["lease"]["worker_id"] == "w2"
    # 旧主心跳：409 taken（token 不符）
    st3, raw3 = _req(base, f"{OFFLINE_HEARTBEAT_PATH}?course=c5-gae&lease={tok1}", method="POST")
    assert st3 == 409, raw3[:200]
    # 新主自己再来（同 id）⇒ mine 续上，不被自己的静默 409（顺序：mine 在 stale 之前）
    clock[0] += 200.0
    st4, raw4 = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w2", method="POST")
    assert st4 == 200 and _json(raw4)["lease"].get("reclaimed") is not True, raw4[:200]


def test_busy_gate_ignores_stale_lease(tmp_path: Path) -> None:
    """§3.4：死盘（**进度**静默超阈）不占「一拖一」闸——同一台盘能接着领别的课。

    ★M1b：静默的尺子从「别的课的**心跳** 180s」换成「**进度** 900s」（活性只认进度）。
    """
    clock = [1000.0]
    base, hub, _srv = _boot(tmp_path, now_fn=lambda: clock[0])
    for c in ("c-a", "c-b"):
        _course(tmp_path, hub, c)
        _pack(tmp_path, c)
    assert (
        _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c-a&worker=w1", method="POST")[0]
        == 200
    )
    clock[0] += 1000.0  # c-a 进度静默超阈（900）⇒ 它不再算「w1 在跑」
    st, raw = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c-b&worker=w1", method="POST")
    assert st == 200, raw[:200]


def test_busy_gate_ignores_revoked_lease(tmp_path: Path) -> None:
    """§3.4/六轮：墓碑（revoked）不算「在跑」——「强制解除接管」留下的墓碑不该冻结全池。

    对账：同形状但租约仍活（`test_busy_gate_blocks_the_same_worker_and_releases`）⇒ 409。
    """
    base, hub, _srv = _boot(tmp_path)
    for c in ("c-a", "c-b"):
        _course(tmp_path, hub, c)
        _pack(tmp_path, c)
    assert (
        _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c-a&worker=w1", method="POST")[0]
        == 200
    )
    assert hub.revoke_offline_lease("c-a", "人强制解除接管") is True
    lease = hub.offline_lease("c-a")
    assert lease is not None and lease["revoked"] is True
    st, raw = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c-b&worker=w2", method="POST")
    assert st == 200, raw[:200]


def test_handoff_trigger_budget_resets_on_new_round(tmp_path: Path, monkeypatch) -> None:
    """P0-B + F4：导包触发账本烧满 3 次后——换主 ⇒ 重置；**同主重开会话（超窗）** 也重置
    （`.worker-id` 持久，同机重开沿用同一 id，只判换主会漏这一档）。

    ★M4b：入口改成 `begin_pending_export`（旧 `begin_auto_handoff`）——它只写软态，
    不翻模式、不撤单。
    """
    from hub import task_pack as tp

    _stub_auto_handoff(monkeypatch)
    clock = [1000.0]
    base, hub, _srv = _boot(tmp_path, now_fn=lambda: clock[0])
    _course(tmp_path, hub, "c5-gae")
    _, why = hub.begin_pending_export("c5-gae", "w1")
    assert why == ""
    for _ in range(3):
        tp.note_auto_handoff_trigger("c5-gae", now=clock[0])
        clock[0] += 700.0
    assert tp.auto_handoff_decision("c5-gae", now=clock[0]) == "give_up"
    hub.begin_pending_export("c5-gae", "w2")  # 换主 ⇒ 重置
    assert tp.auto_handoff_decision("c5-gae", now=clock[0]) == "trigger"
    for _ in range(3):
        tp.note_auto_handoff_trigger("c5-gae", now=clock[0])
        clock[0] += 700.0
    assert tp.auto_handoff_decision("c5-gae", now=clock[0]) == "give_up"
    clock[0] += 1000.0  # 距上次导包意向超 AUTO_HANDOFF_PENDING_SEC=900
    hub.begin_pending_export("c5-gae", "w2")  # 同主、超窗 ⇒ 仍是「新一轮」
    assert tp.auto_handoff_decision("c5-gae", now=clock[0]) == "trigger"


def test_begin_pending_export_refuses_stopped_and_unknown(tmp_path: Path) -> None:
    """★M4b：软态写入的两条前置闸（开课标记在 ∧ 课程在表里），拒因分开说。"""
    hub = HubQueue({}, discover_root=tmp_path)
    _course(tmp_path, hub, "c5-gae")
    assert hub.begin_pending_export("ghost", "w1")[0] == "not_open"
    os.remove(tmp_path / "c5-gae" / COURSE_ENABLE_MARKER)
    hub.discover(force=True)
    assert hub.begin_pending_export("c5-gae", "w1")[0] == "not_open"
    assert hub.pending_export_of("c5-gae") == {}


def test_pending_export_soft_state_does_not_gate_and_expires(tmp_path: Path, monkeypatch) -> None:
    """★M1b 替换旧 `test_handoff_window_anchor_is_claimed_at`（Q1 + F8 + F11）：

    旧用例钉的是「导包窗口占一拖一闸」（腿②）——那条腿按 Q1 **已整条删**（一次导包不该把
    整个生态冻住）。新语义分两半：① 软态**不占闸**（同一台盘领别的有包课照旧成功）；
    ② 读面有**窗**（`AUTO_HANDOFF_PENDING_SEC`）——崩溃/换机的导包者不该在盘上留一条
    永久「有人在导包」（惰性过期，不养清理线程）。`pending_export.at` 仍被每次缺包 claim
    刷新（它服务两件事：读面的窗 + 停滞告警的锚）。
    """
    _stub_auto_handoff(monkeypatch)
    clock = [1000.0]
    base, hub, _srv = _boot(tmp_path, now_fn=lambda: clock[0])
    _course(tmp_path, hub, "c-a")
    _course(tmp_path, hub, "c-b")
    _pack(tmp_path, "c-b")
    assert (
        _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c-a&worker=w1", method="POST")[0]
        == 409
    )
    row = next(r for r in hub.offline_tasks(worker="w1") if r["course"] == "c-a")
    assert row["pending_export"]["by"] == "w1" and row["hold"] == {} and row["busy"] is False
    st, raw = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c-b&worker=w1", method="POST")
    assert st == 200, raw[:200]  # 软态不占闸
    clock[0] += 2000.0
    anchor = float(hub.dispatch_record("c-a")["pending_export"]["at"])
    assert (
        _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c-a&worker=w2", method="POST")[0]
        == 409
    )
    assert float(hub.dispatch_record("c-a")["pending_export"]["at"]) > anchor  # 重试刷新锚点
    clock[0] += 1000.0  # 再超窗（900s）且无人重试 ⇒ 读面不再当有人在导
    assert hub.pending_export_of("c-a") == {}
    row2 = next(r for r in hub.offline_tasks(worker="w1") if r["course"] == "c-a")
    assert row2["pending_export"] == {}


def test_discovered_course_inherits_hold_from_dispatch_record(tmp_path: Path) -> None:
    """P0-8（R3-a）+ ★M1c：hub 以 discover 起、盘上已有 **live hold** ⇒ 闸的镜像立刻为真
    （否则接管中的课重启后被解封队列，在线盘能领走残留 job）。

    旧版这条钉的是 `mode=offline ⇒ st.parked`；`parked` 随 mode 退役后，同一个防护责任
    整个搬到 hold（「谁在跑」是唯一的独占判据）。
    """
    d = tmp_path / "c5-gae"
    (d / "remote-jobs").mkdir(parents=True)
    (d / "training_log.jsonl").touch()
    (d / COURSE_ENABLE_MARKER).write_text("", encoding="utf-8")
    rec = dispatch_record_default()
    rec["hold"] = {
        "worker_id": "cloud-1",
        "token": "tok-1",
        "at": 1.0,
        "last_progress_at": time.time(),
        "touch_at": time.time(),
    }
    (d / "offline-dispatch.json").write_text(json.dumps(rec), encoding="utf-8")
    hub = HubQueue({}, discover_root=tmp_path)
    hub.discover(force=True)
    assert "c5-gae" in hub.courses()
    assert hub.hold_of("c5-gae")["worker_id"] == "cloud-1"
    store = hub.course_store("c5-gae")
    assert store is not None
    assert store.hold_blocked() == "held:cloud-1"


# ───────────────── M1b（plan/worker-type-dispatch-model §3-M1b，2026-10-07）─────────────────
#
# 这一节钉的是**消费点切换**：新端点（`/offline/hold` · `/offline/progress`）、旧端拒收
# （`?proto=2`）、取包 lease 门（P1-2）、以及「心跳活 / 进度死」的四象限（§68 的防线）。


def test_old_client_without_proto_is_rejected_loudly(tmp_path: Path) -> None:
    """★DoD#3：claim 缺 `?proto=2` ⇒ 409，且响应**同时**含 `busy:true` + `error` 全文 +
    `proto_required:2`。为什么借 `busy`：旧码的 409 分流只有 busy 腿会把 `error` 打进日志
    且本拍不跑（不耗 idle 预算、绝不静默双跑）——「请刷新 notebook」得真能到达现场。"""
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae")
    st, raw = _req(base, f"{OFFLINE_CLAIM_PATH}?course=c5-gae&worker=w1", method="POST")
    body = _json(raw)
    assert st == 409 and body["busy"] is True and body["proto_required"] == 2, body
    assert "battle.offline.ipynb" in body["error"], body
    # 拒在入口：没有租约、没有 hold、磁盘记录一字未动
    assert hub.offline_lease("c5-gae") is None and hub.hold_of("c5-gae") == {}
    assert not (tmp_path / "c5-gae" / "offline-dispatch.json").exists()


def test_hold_endpoint_reads_liveness_for_the_trainer(tmp_path: Path) -> None:
    """★M1b / P0-5①：`GET /offline/hold` 是 trainer 的只读解锁通道。

    只读（不建 hold、不刷活性）；`held` 只在 **live** 时为真 —— stale 必须给 false，
    否则「云机掉线了本机该立刻恢复」这条腿会被一个陈旧的 hold 永久钉死。
    """
    clock = [1000.0]
    base, hub, _srv = _boot(tmp_path, now_fn=lambda: clock[0])
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae")
    st, raw = _req(base, f"{OFFLINE_HOLD_PATH}?course=c5-gae")
    body = _json(raw)
    assert st == 200 and body["held"] is False and body["state"] == "", body
    assert hub.hold_of("c5-gae") == {}  # 只读：读一次不建 hold
    assert (
        _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")[0]
        == 200
    )
    body = _json(_req(base, f"{OFFLINE_HOLD_PATH}?course=c5-gae")[1])
    assert body["held"] is True and body["state"] == "live"
    assert body["worker_id"] == "w1" and body["progress_ago"] == 0.0
    assert body["pending_export"] is False
    # 进度静默超阈（默认 900s）⇒ held=false（本机该恢复协作），但 holder 仍看得见
    clock[0] += 1000.0
    body = _json(_req(base, f"{OFFLINE_HOLD_PATH}?course=c5-gae")[1])
    assert body["held"] is False and body["state"] == "stale"
    assert body["worker_id"] == "w1" and body["progress_ago"] == 1000.0
    # 课程名缺失 = 400（不是 500、也不是「held=false」的假答案）
    assert _req(base, OFFLINE_HOLD_PATH)[0] == 400
    assert _req(base, f"{OFFLINE_HOLD_PATH}?course=c5-gae", token="bad")[0] in (401, 403)


def test_progress_endpoint_refreshes_liveness_only_for_the_holder(tmp_path: Path) -> None:
    """★M1b / Q2：`POST /offline/progress` 与心跳同一套 token 分流，效果多一条：

    **只认进度的活性**被刷（心跳刷 TTL 但不刷活性 —— §68 的假活就是心跳当活性算出来的）。
    非持有者 / 过期 / 被撤销一律 409（不是 200 的静默 no-op：云机要能据此收尾）。
    """
    clock = [1000.0]
    base, hub, _srv = _boot(tmp_path, now_fn=lambda: clock[0])
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae")
    tok = _json(
        _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")[1]
    )["lease"]["token"]
    clock[0] += 800.0  # 心跳与 TTL 还活着，但进度快超阈了
    assert _json(_req(base, f"{OFFLINE_HOLD_PATH}?course=c5-gae")[1])["held"] is True
    # 心跳不刷活性：推它一把，态度不变（仍会走向 stale）
    assert (
        _req(base, f"{OFFLINE_HEARTBEAT_PATH}?course=c5-gae&lease={tok}", method="POST")[0]
        == 200
    )
    clock[0] += 200.0  # 距上次**进度** 1000s > 900
    body = _json(_req(base, f"{OFFLINE_HOLD_PATH}?course=c5-gae")[1])
    assert body["held"] is False and body["state"] == "stale", body
    # 进度打点把它救回来（同一拍：TTL + 活性都刷）
    st, raw = _req(
        base, f"{OFFLINE_PROGRESS_PATH}?course=c5-gae&lease={tok}", method="POST"
    )
    assert st == 200 and _json(raw)["ok"] is True, raw[:200]
    body = _json(_req(base, f"{OFFLINE_HOLD_PATH}?course=c5-gae")[1])
    assert body["held"] is True and body["progress_ago"] == 0.0
    assert hub.hold_of("c5-gae")["last_progress_at"] == clock[0]  # 活性锚 = 打点那一刻
    # 换主后旧 token 打点 = 409 taken（旧主的 ping 不续新主的命）
    st, raw = _req(base, f"{OFFLINE_PROGRESS_PATH}?course=c5-gae&lease=deadbeef", method="POST")
    assert st == 409 and _json(raw)["ok"] is False, raw[:200]
    # 没有租约的课：打点不建 hold（Q1）——只为不存在的租约开一条 200 会把「谁在跑」稀释掉
    _course(tmp_path, hub, "c-cold")
    assert (
        _req(base, f"{OFFLINE_PROGRESS_PATH}?course=c-cold&lease={tok}", method="POST")[0]
        == 409
    )
    assert hub.hold_of("c-cold") == {}


def test_heartbeat_alive_progress_dead_is_stale_and_auto_takeover(tmp_path: Path) -> None:
    """★DoD#1 反面（§68 的假活）：**心跳一直活着、进度整段死** ⇒ 判掉线、可被自动接管。

    这正是 2026-10-05/06 两条事故的原形：旧判据只看心跳 ⇒ 云机挂死也能永久占着课。
    """
    clock = [1000.0]
    base, hub, _srv = _boot(tmp_path, now_fn=lambda: clock[0])
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae")
    tok1 = _json(
        _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")[1]
    )["lease"]["token"]
    for _ in range(6):  # 每 200s 一拍心跳：TTL 一直被续（旧判据下这盘永远「活」）
        clock[0] += 200.0
        assert (
            _req(base, f"{OFFLINE_HEARTBEAT_PATH}?course=c5-gae&lease={tok1}", method="POST")[0]
            == 200
        )
    row = next(r for r in hub.offline_tasks() if r["course"] == "c5-gae")
    assert row["holder"]["stale"] is True and row["holder"]["progress_ago"] == 1200.0
    assert row["claimable"] is True and str(row["reason"]).startswith("held-stale")
    assert row["state"] != "claimed", "主已掉线 ⇒ 清单不该还说「有人在跑」"
    # 新盘无需任何参数即自动接管；旧主心跳立刻 409 taken
    st2, raw2 = _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w2", method="POST")
    assert st2 == 200 and _json(raw2)["lease"]["reclaimed_from"] == "w1", raw2[:200]
    assert (
        _req(base, f"{OFFLINE_HEARTBEAT_PATH}?course=c5-gae&lease={tok1}", method="POST")[0]
        == 409
    )


def test_live_hold_requires_the_lease_token_to_fetch_the_pack(tmp_path: Path) -> None:
    """★M1b / P1-2：取包门 = 「无 live hold ∨ 持 lease 且 token 相符」**加在**旧门上。

    live hold ⇒ 不带 `?lease=` 的旧客户端拿 409（旧端兜底第二道闸：包在盘上不等于发给你）；
    带对 token 的持有者照取。stale 的 hold 不再拦（那是接管窗口）。
    """
    clock = [1000.0]
    base, hub, _srv = _boot(tmp_path, now_fn=lambda: clock[0])
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae")
    tok = _json(
        _req(base, f"{OFFLINE_CLAIM_PATH}?proto=2&course=c5-gae&worker=w1", method="POST")[1]
    )["lease"]["token"]
    st, raw = _req(base, f"{OFFLINE_TASK_PACK_PATH}?course=c5-gae")
    body = _json(raw)
    assert st == 409 and body["held"] is True and body["holder"]["worker_id"] == "w1", body
    st, _raw = _req(base, f"{OFFLINE_TASK_PACK_PATH}?course=c5-gae&lease={tok}")
    assert st == 200, _raw[:200]
    # stale ⇒ 放行（新主会在取包前先 claim；旧客户端在这里也拿得到，包旧只是起点旧）
    clock[0] += 1000.0
    assert _req(base, f"{OFFLINE_TASK_PACK_PATH}?course=c5-gae")[0] == 200


def test_tasks_route_serves_the_same_rows_as_the_list(tmp_path: Path) -> None:
    """★M4b：`GET /offline/tasks` 与 `hub.offline_tasks()` 逐字段同源（清单面无第二份真相），
    且行里没有模式键（HTTP 面也走同一条守卫）。"""
    base, hub, _srv = _boot(tmp_path)
    _course(tmp_path, hub, "c5-gae")
    _pack(tmp_path, "c5-gae")
    st, raw = _req(base, OFFLINE_TASKS_PATH)
    body = _json(raw)
    assert st == 200
    rows = body["tasks"] if isinstance(body.get("tasks"), list) else body["courses"]
    got = {r["course"]: r for r in rows}
    want = {r["course"]: r for r in hub.offline_tasks()}
    assert set(got) == set(want)
    for dead in ("mode", "authority", "pinned", "seize", "auto_handoff"):
        assert dead not in got["c5-gae"], dead
