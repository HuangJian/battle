"""tests/hub/test_offline_resume_anchor.py —— 离线断点续跑：hub 侧的锚点选轮 + 读数回程。

用户指令（2026-09-22）两半，本文件各钉一半：

  * 「云机回传**或者**人工导入 权重/opt/指标 后，云端 worker 再来领离线任务，应传递这些内容
    给云机，让云机继续执行」⇒ `/offline/resume` 必须从**两个来源**（自回传产物目录 + 控制台
    导入的 deliver 目录）里选出可交回的那一轮；
  * 「必须同轮齐全，否则退到更早轮」⇒ 三件（weights/opt/指标）缺一就**不能**当锚点，
    宁可退到更早那一轮——缺 opt 是 Adam 动量归零，缺指标行是曲线少一个点，两者都
    「看起来能跑」所以在选轮那一步就得拦住。

另一半（云机如何采纳、以及「与下一轮 PPO 并行」）在 `tests/remote/test_offline_eval_cloud.py`。
"""

from __future__ import annotations

import json
import sys
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from common.protocol import (
    AUTH_HEADER,
    OFFLINE_ARTIFACT_PATH,
    OFFLINE_RESUME_BLOB_PATH,
    OFFLINE_RESUME_PATH,
    encode_weights_json,
)
from hub.server import HubQueue, JobStore, make_server
from tests.helpers.http_server import serve_fast

TOKEN = "sekret"
COURSE = "c5-gae"


@pytest.fixture(autouse=True)
def _isolate_weights_archive(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """把**权重归档根**指到 tmp（与 `test_offline_deliver` / `test_backfill_offline` 同一份工装）。

    `POST /offline/artifact` 会顺手把这一轮归档成 `<根>/<课>/<课>.it<N>.<时间戳>.json`
    （`hub/store_offline._land_offline_round_extras`）；不隔离就往真 `nn-training/weights/` 撒。
    代价不是“多一个文件”而是**别的用例被它带红**（2026-09-25 并入实测）：
    `tests/worker/test_remote_iter_real_bun.py` 的权重夹具兜底会挑走 `weights/*/` 下任意一个 json，
    撞上这个 `{"w":1}` 桩 ⇒ 真 bun 导出器在 `json.params` 上响亮失败。
    """
    monkeypatch.setenv("BCITY_WEIGHTS_ARCHIVE_ROOT", str(tmp_path / "weights-archive"))


def _boot(tmp_path: Path) -> tuple[str, HubQueue, ThreadingHTTPServer]:
    store = JobStore(tmp_path / COURSE / "remote-jobs", tmp_path / COURSE / "training_log.jsonl")
    hub = HubQueue({COURSE: store}, order=[COURSE])
    srv = make_server(hub, 0, TOKEN, host="127.0.0.1")
    serve_fast(srv).start()
    return f"http://127.0.0.1:{srv.server_address[1]}", hub, srv


def _get(base: str, path: str, *, token: str | None = TOKEN) -> tuple[int, bytes]:
    headers = {} if token is None else {AUTH_HEADER: f"Bearer {token}"}
    req = urllib.request.Request(base + path, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def _post(base: str, path: str, body: dict) -> tuple[int, bytes]:
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        base + path,
        data=data,
        headers={AUTH_HEADER: f"Bearer {TOKEN}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def _round(dir_: Path, it: int, *, parts: tuple[str, ...] = ("weights.json", "opt.tar", "row.json")) -> Path:
    """造一轮产物（三件齐全；`parts` 用来故意缺件、或换成压缩版名 `weights.delta`/`opt.delta`）。"""
    d = dir_ / f"it-{it:03d}"
    d.mkdir(parents=True, exist_ok=True)
    blob = f'{{"w":{it}}}'.encode()
    if "weights.json" in parts:
        (d / "weights.json").write_bytes(blob)
    if "weights.delta" in parts:  # 压缩版：头 4 字节是容器魔数（读侧据此判形）
        blob = b"BWD1" + f'{{"w":{it}}}'.encode()
        (d / "weights.delta").write_bytes(blob)
    if "opt.tar" in parts:
        (d / "opt.tar").write_bytes(b"opt")
    if "opt.delta" in parts:
        (d / "opt.delta").write_bytes(b"BOD1opt")
    if "row.json" in parts:
        import hashlib

        (d / "row.json").write_text(
            json.dumps(
                {
                    "it": it,
                    "weights_fp": hashlib.sha256(blob).hexdigest(),
                    "opt_bytes": 3,
                    "agg": {"kl": 0.01},
                }
            ),
            encoding="utf-8",
        )
    return d


# ─────────────────────────── 选轮（纯逻辑） ───────────────────────────


def _resume_anchor(hub: Any, course: str) -> dict:
    """Narrow the optional anchor for tests that index it."""
    row = hub.resume_anchor(course)
    assert row is not None
    return row


def test_resume_anchor_picks_the_newest_fully_complete_round(tmp_path: Path) -> None:
    base, hub, srv = _boot(tmp_path)
    try:
        offline = tmp_path / COURSE / "remote-jobs" / "offline" / "run-a"
        _round(offline, 1)
        _round(offline, 2)
        _round(offline, 3, parts=("weights.json", "row.json"))  # 缺 opt ⇒ 不齐
        anchor = hub.resume_anchor(COURSE)
        assert anchor is not None
        assert anchor["it"] == 2, "最新一轮不齐 ⇒ 退到更早的完整轮（用户口径）"
        assert anchor["source"] == "backfeed" and anchor["run_id"] == "run-a"
        assert anchor["weights_fp"] and anchor["opt_bytes"] == 3
        assert anchor["metrics"]["agg"] == {"kl": 0.01}
    finally:
        srv.shutdown()


def test_resume_anchor_sees_manual_imports_and_prefers_the_newest_source(tmp_path: Path) -> None:
    """人工导入（`<traj>/<课>/deliver/<run>/it-NNN/`）与自回传同权：新进度优先。"""
    base, hub, srv = _boot(tmp_path)
    try:
        _round(tmp_path / COURSE / "remote-jobs" / "offline" / "run-a", 2)
        assert _resume_anchor(hub, COURSE)["it"] == 2  # type: ignore[index]
        _round(tmp_path / COURSE / "deliver" / "deliver-c5-gae", 5)
        got = hub.resume_anchor(COURSE)
        assert got is not None and got["it"] == 5 and got["source"] == "import"
        # 同一 it 两个来源：取目录 mtime 更新的那份（人刚导完的更可信）
        import os
        import time

        a = _round(tmp_path / COURSE / "remote-jobs" / "offline" / "run-b", 5)
        os.utime(a, (time.time() + 10, time.time() + 10))
        again = hub.resume_anchor(COURSE)
        assert again is not None and again["source"] == "backfeed"
    finally:
        srv.shutdown()


def test_resume_anchor_is_none_without_a_complete_round(tmp_path: Path) -> None:
    base, hub, srv = _boot(tmp_path)
    try:
        assert hub.resume_anchor(COURSE) is None
        _round(tmp_path / COURSE / "remote-jobs" / "offline" / "run-a", 4, parts=("weights.json",))
        assert hub.resume_anchor(COURSE) is None
    finally:
        srv.shutdown()


# ─────────────────────────── 端点 ───────────────────────────


def test_resume_endpoints_serve_meta_then_the_whitelisted_blobs(tmp_path: Path) -> None:
    base, hub, srv = _boot(tmp_path)
    try:
        _round(tmp_path / COURSE / "remote-jobs" / "offline" / "run-a", 3)
        status, raw = _get(base, f"{OFFLINE_RESUME_PATH}?course={COURSE}")
        assert status == 200
        meta = json.loads(raw.decode("utf-8"))
        assert meta["resume"]["it"] == 3 and meta["resume"]["source"] == "backfeed"
        assert "_dir" not in meta["resume"], "内部路径不进应答"

        for name in ("weights.json", "opt.tar", "row.json"):
            st, body = _get(
                base, f"{OFFLINE_RESUME_BLOB_PATH}?course={COURSE}&it=3&name={name}"
            )
            assert st == 200 and body, (name, body[:120])
        st_w, body_w = _get(
            base, f"{OFFLINE_RESUME_BLOB_PATH}?course={COURSE}&it=3&name=weights.json"
        )
        assert st_w == 200 and body_w == b'{"w":3}'

        # 白名单：不许借名读别的文件（路径穿越在这里被断掉）
        st_bad, _ = _get(base, f"{OFFLINE_RESUME_BLOB_PATH}?course={COURSE}&it=3&name=../../etc/passwd")
        assert st_bad == 400
        # 不是当前锚点的 it ⇒ 409（响亮：锚点可能已被更新的轮次取代）——
        # ★ 2026-10-15 用户口径：锚点**只发整份**，端点也不再服务「链上更早的轮」（delta 只在
        #   「回传进程 + hub 落地器」之间流转，hub 树里剩下的就是整份）。
        st_old, body_old = _get(
            base, f"{OFFLINE_RESUME_BLOB_PATH}?course={COURSE}&it=2&name=weights.json"
        )
        assert st_old == 409 and b"anchor_it" in body_old
        # 未知课程 ⇒ 404；未鉴权 ⇒ 401
        assert _get(base, f"{OFFLINE_RESUME_PATH}?course=nope")[0] == 404
        assert _get(base, f"{OFFLINE_RESUME_PATH}?course={COURSE}", token=None)[0] == 401
        # ★ 2026-10-14（plan/offline-segment-restart §1.3）：`name=` 加在**元信息**路径上曾被静默
        # 忽略（拿回元信息 JSON 当权重 ⇒ 云机判「传输损坏」⇒ 锚点 100% 失效且不报错）。必须响亮
        # 400 并指路 blob 路径 —— 这条门就是那个缺陷的告警器。
        st_name, body_name = _get(
            base, f"{OFFLINE_RESUME_PATH}?course={COURSE}&it=3&name=weights.json"
        )
        assert st_name == 400 and b"resume/blob" in body_name, (st_name, body_name[:200])
    finally:
        srv.shutdown()


def test_resume_anchor_skips_rounds_that_are_still_delta_containers(tmp_path: Path) -> None:
    """★ 2026-10-15（用户口径）：锚点**只发整份** —— 还是容器的轮次退到更早的整份轮。

    为什么：delta 只在「回传进程 + hub 落地器」之间流转（hub 受理时就地重建），客户机没有
    链可解 ⇒ 把一份 `.delta` 当锚点交回去，只会让它在 PPO 之前 `JSON.parse` 报 `BWD1`。
    还是容器的轮次 = 「hub 落地失败过」（基准不在 hub 侧）——交给人工/清扫工具，不往云机递。
    """
    base, hub, srv = _boot(tmp_path)
    try:
        run = tmp_path / COURSE / "remote-jobs" / "offline" / "run-a"
        _round(run, 1)  # 整份轮（可当锚点）
        _round(run, 2, parts=("weights.delta", "opt.delta", "row.json"))  # 容器轮
        anchor = hub.resume_anchor(COURSE)
        assert anchor is not None and anchor["it"] == 1, anchor
        assert anchor["files"] == {
            "weights": "weights.json",
            "opt": "opt.tar",
            "row": "row.json",
        }
        # 递出去的整份：指纹 = 它自己的字节地址（客户端拿它判传输损坏）
        import hashlib

        raw = (run / "it-001" / "weights.json").read_bytes()
        assert anchor["weights_fp"] == hashlib.sha256(raw).hexdigest()
        status, meta_raw = _get(base, f"{OFFLINE_RESUME_PATH}?course={COURSE}")
        assert status == 200
        assert json.loads(meta_raw.decode("utf-8"))["resume"]["it"] == 1
        # 只有整份轮能被递给端点（容器轮既不是锚点 ⇒ 409）
        st_ok, body_ok = _get(
            base, f"{OFFLINE_RESUME_BLOB_PATH}?course={COURSE}&it=1&name=weights.json"
        )
        assert st_ok == 200 and body_ok == raw
        st_d, _ = _get(base, f"{OFFLINE_RESUME_BLOB_PATH}?course={COURSE}&it=2&name=weights.delta")
        assert st_d == 400  # 白名单只有整份三件：`.delta` 在入口就被拒（连拿都拿不到）
    finally:
        srv.shutdown()


def test_resume_anchor_is_none_when_every_round_is_a_delta_container(tmp_path: Path) -> None:
    """整棵树只剩容器（旧数据、还没清扫）⇒ 没有可交回的进度（退回包自带起点，响亮）。"""
    base, hub, srv = _boot(tmp_path)
    try:
        run = tmp_path / COURSE / "remote-jobs" / "offline" / "run-a"
        _round(run, 5, parts=("weights.delta", "opt.delta", "row.json"))
        assert hub.resume_anchor(COURSE) is None
    finally:
        srv.shutdown()


def test_resume_endpoint_says_null_when_there_is_nothing_to_hand_back(tmp_path: Path) -> None:
    """`resume: null` 是**正常应答**（云机要能区分「hub 说没有」与「端点不可用」）。"""
    base, hub, srv = _boot(tmp_path)
    try:
        status, raw = _get(base, f"{OFFLINE_RESUME_PATH}?course={COURSE}")
        assert status == 200 and json.loads(raw.decode("utf-8"))["resume"] is None
    finally:
        srv.shutdown()


# ─────────────────────────── 补传的读数回程 ───────────────────────────


def test_backfeed_eval_rows_land_in_the_course_ledger(tmp_path: Path) -> None:
    base, hub, srv = _boot(tmp_path)
    try:
        wj = b'{"w":1}'
        summary = {
            "event": "eval_summary",
            "iter": 2,
            "wver": "a" * 16,
            "games": 4,
            "wins": 1,
            "winRate": 0.25,
            "nodes": {"cloud": 4},
        }
        rows = [
            {
                "event": "eval",
                "iter": 2,
                "wver": "a" * 16,
                "stage": 0,
                "seed": 860001,
                "node": "cloud",
                "win": 1,
            },
            # summary **要**进账本：控制台 eval 列 / 弹窗 / 开课回执与门判据只认它
            # （2026-09-23：只并逐局行 ⇒ 云腿整段的读数在控制台上不可见）
            summary,
        ]
        body = {
            "run_id": "run-a",
            "it": 2,
            "weights_fp": __import__("hashlib").sha256(wj).hexdigest(),
            "weights_json": encode_weights_json(wj),
            "row": {"it": 2, "weights_fp": __import__("hashlib").sha256(wj).hexdigest()},
            "eval_rows": rows,
            "course": COURSE,
        }
        status, raw = _post(base, OFFLINE_ARTIFACT_PATH, body)
        assert status == 200, raw[:200]
        ledger = tmp_path / COURSE / "eval_log.jsonl"
        got = [json.loads(ln) for ln in ledger.read_text(encoding="utf-8").splitlines()]
        assert [r["event"] for r in got] == ["eval", "eval_summary"], got
        assert got[0]["seed"] == 860001 and got[0]["node"] == "cloud"
        assert got[1]["games"] == 4 and got[1]["winRate"] == 0.25

        # 幂等重投（补传天然会重传）：两类都不再写第二次
        status2, _ = _post(base, OFFLINE_ARTIFACT_PATH, body)
        assert status2 in (200, 409)
        got2 = [json.loads(ln) for ln in ledger.read_text(encoding="utf-8").splitlines()]
        assert len(got2) == 2
    finally:
        srv.shutdown()


def test_course_specific_ledger_helper_reports_both_kinds(tmp_path: Path) -> None:
    base, hub, srv = _boot(tmp_path)
    try:
        row = {"event": "eval", "iter": 1, "wver": "b" * 16, "stage": 3, "seed": 7}
        # 返回 (逐局行, summary) 两个计数；「junk」与无身份的形状不计（不猜）
        assert hub.merge_eval_rows(COURSE, [row, "junk", {"event": "eval_summary"}]) == (1, 0)
        assert hub.merge_eval_rows(COURSE, [row]) == (0, 0)
        assert hub.merge_eval_rows(COURSE, None) == (0, 0)
        ledger = tmp_path / COURSE / "eval_log.jsonl"
        assert json.loads(ledger.read_text(encoding="utf-8").strip())["seed"] == 7
    finally:
        srv.shutdown()
