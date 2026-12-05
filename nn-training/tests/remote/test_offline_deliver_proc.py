"""tests/remote/test_offline_deliver_proc.py —— 补传腿的**独立子进程**（2026-10-07 P1）。

慢层（本文件）：真起子进程 + 真 HTTP（`ThreadingHTTPServer` + 端口 0 —— 子进程里没法注入
opener，所以这一层用真 socket 说真话）。快层（假对象、秒级）在
`tests/remote/test_offline_deliver_async.py`；两层拆开是为了「只跑慢的那个」。

本文件钉住的是 `plan/offline-deliver-isolation.plan.md` §3/§10 里那些**错了就静默丢数据**的点：

  1. `submit_*` **非阻塞**（入队与网络无关）且积压能被推完（`delivered.json` 记满）；
  2. `close(timeout)` **有界**：hub 卡住时按预算收线，卡在 HTTP 里的子进程会被 terminate；
  3. `stop` 之后子进程退出码 0（非零退出要响亮——降级用例里也是这条）；
  4. **token 不进 argv**（`/proc/<pid>/cmdline` 全机可读），只从 `$BATTLE_HUB_TOKEN` 读；
  5. 控制文件**增量消费**：半行 `final` 留在缓冲区，拼好后仍然送达（C4）；
  6. **重启不重放**：子进程被杀后按需重启，从已写字节处继续（C15）；
  7. **起不来 = 上线后的常态**（在飞的 `code.zip` 里没有本模块）⇒ **sticky 降级线程模式 +
     响亮一行 + 补传仍然送达**（C8/C9；这是本功能在真机上的主路径）。
"""

from __future__ import annotations

import io
import json
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

from remote.deliver_proc import DelivererSpec

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from common.protocol import AUTH_HEADER, OFFLINE_ARTIFACT_PATH, OFFLINE_RESULT_PATH
from remote import deliver_proc as dp
from remote.artifacts import atomic_write_json
from remote.deliver_outbox import FINAL_NAME, read_state, round_path
from remote.deliver_proc import DelivererProcess
from remote.offline_deliver import SEG_END_KIND_ENV, OfflineDeliverer
from tests.helpers.http_server import serve_fast
from tests.helpers.offline_fixtures import RUN, make_artifacts


# P0-8 第一百五十八刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)




TOKEN = "sekret-proc"


def _wait_until(pred, *, timeout: float = 30.0, step: float = 0.02) -> bool:
    """等一个**状态**成立（`timeout` 只是挂起兜底，不是同步手段）。"""
    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return True
        # sleep-ok: 轮询步长（等的是谓词/状态，超时只当挂起兜底）
        time.sleep(step)
    return bool(pred())


class _HubStub:
    """最小 hub：`GET /ping`（验 token）+ `POST /offline/{artifact,result}`（记账体）。

    只要这三条就够：补传腿的探活在 `/ping`，投递在 `/offline/artifact`，段末摘要在
    `/offline/result`；`fail` 开关 = 隧道断线（530，**不是** 401/403 ⇒ 不停用整条腿）。
    """

    def __init__(self) -> None:
        self.requests: list[tuple[str, str]] = []
        #: 收到的**全部**请求路径（含被卡住/被 530 的那些——`requests` 只记走到业务处理面的）。
        self.hits: list[str] = []
        self.bodies: dict[str, list[dict]] = {}
        self.fail = False
        self.hang_path = ""  # 命中它的请求会「卡住」（模拟隧道挂死）
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: object, **kwargs: object) -> None:  # 静音（门禁不稀罕 access log）
                pass

            def _serve(self, body: bytes | None) -> None:
                outer.hits.append(self.path)
                # 卡死优先于 530：这两个开关一起用时，要的是「隧道挂死」而不是「快速失败」。
                if outer.hang_path and self.path.endswith(outer.hang_path):
                    # sleep-ok: 夹具模拟的工作量：一个卡死的隧道（客户端只能等自己的超时）
                    time.sleep(30.0)
                    return
                if outer.fail:
                    self._reply(530, b"{}")
                    return
                if self.headers.get(AUTH_HEADER) != f"Bearer {TOKEN}":
                    self._reply(403, b'{"error":"bad token"}')
                    return
                outer.requests.append((self.command, self.path))
                if self.command == "GET":
                    self._reply(200, b"{}")
                    return
                raw = body or b""
                got: dict = {}
                if raw:
                    try:
                        loaded = json.loads(raw.decode("utf-8"))
                        got = loaded if isinstance(loaded, dict) else {}
                    except ValueError:
                        got = {}
                outer.bodies.setdefault(self.path, []).append(got)
                self._reply(200, b"{}")

            def _reply(self, code: int, payload: bytes) -> None:
                try:
                    self.send_response(code)
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                except OSError:
                    pass

            def do_GET(self) -> None:  # BaseHTTPRequestHandler 的约定命名
                self._serve(None)

            def do_POST(self) -> None:  # BaseHTTPRequestHandler 的约定命名
                n = int(self.headers.get("Content-Length") or 0)
                self._serve(self.rfile.read(n) if n else b"")

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        self._thread = serve_fast(self._server)
        self._thread.start()

    def artifact_bodies(self) -> list[dict]:
        return self.bodies.get(OFFLINE_ARTIFACT_PATH, [])

    def result_bodies(self) -> list[dict]:
        return self.bodies.get(OFFLINE_RESULT_PATH, [])

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5.0)


@pytest.fixture
def hub() -> Iterator[_HubStub]:
    stub = _HubStub()
    try:
        yield stub
    finally:
        stub.close()


@pytest.fixture(autouse=True)
def _no_real_hub_token(monkeypatch: pytest.MonkeyPatch) -> None:
    """开发机的真 `$BATTLE_HUB_TOKEN` 不进这个文件：子进程**继承环境**，而本层打的是本地 stub。

    token 由构造参数显式给（走 ctl 文件），环境里留着真的只会多一条「打到真面」的路
    （`plan/offline-deliver-isolation.plan.md` §10.6-4）。
    """
    monkeypatch.delenv("BATTLE_HUB_TOKEN", raising=False)


class _State:
    """一个段的工作面：产物目录 + work/ + 交付器（进程模式）。"""

    def __init__(self, tmp_path: Path, hub: _HubStub, **kw: Any) -> None:
        self.root = make_artifacts(tmp_path / "art", iters=(1, 2, 3))
        self.work = tmp_path / "work"
        self.logs: list[str] = []
        # 收线要等子进程从 `time.sleep(tick_sec)` 醒来；生产缺省 0.5s 在这里只是壁钟。
        # 测试显式调到下限（`deliver_worker` 会钳到 >= 0.05），投递判据与生产缺省无关。
        kw.setdefault("tick_sec", 0.05)
        self.d = DelivererProcess(
            DelivererSpec(base_url=hub.url,
            token=TOKEN,
            run_id=RUN,
            artifacts_dir=self.root,
            work_dir=self.work,
            log=self.logs.append,
            **kw),  # type: ignore[arg-type]
        )

    def ledger(self) -> dict:
        """读账本；**没读到时算空账本** —— 重启那几条判据要 poll 它，而「没读到」有两种：

          * 子进程第一次落盘之前这个文件并不存在（`FileNotFoundError`）；
          * 账本的写者是**子进程**（`atomic_write_json` = 写 `*.tmp` 再 `os.replace`）⇒ Windows 上
            `open()` 会撞上改名窗口抛 `PermissionError(13)`（Linux 的 rename 原子换 fd、没这一档）。

        两者都是「这一拍没读到」≡「还没落盘」，不能用异常把 poll 变成竞态 —— 生产侧的三个读面
        （`deliver_proc._result_done_from_disk` / `unsent_reposts` / `_child_status`）同吞
        `(OSError, ValueError)`，这里与它们对齐（2026-10-14 满载 flake 的修复点）。"""
        try:
            data = json.loads((self.root / "delivered.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}


def test_process_mode_pushes_the_backlog_and_exits_cleanly(tmp_path: Path, hub: _HubStub) -> None:
    """端到端：入队非阻塞 → 积压推完 → `stop` 后子进程干净退出（code 0）。"""
    st = _State(tmp_path, hub)
    d = st.d
    d.start()
    try:
        assert d.status()["mode"] == "process"
        assert d.status()["drain_alive"] is True, f"子进程没起来：{st.logs}"
        t0 = time.time()
        for it in (1, 2, 3):
            d.submit_round(it)
        queued = time.time() - t0
        assert queued < 0.1, f"入队被网络拖住了 {queued:.3f}s（应只 append 一行即回）"
        assert _wait_until(lambda: len(hub.artifact_bodies()) == 3), (
            f"三轮回传没推完（实到 {len(hub.artifact_bodies())}）——日志：{st.logs}"
        )
        assert sorted(int(b.get("it") or 0) for b in hub.artifact_bodies()) == [1, 2, 3]
        assert all(str(b.get("weights_fp", "")) for b in hub.artifact_bodies()), "权重指纹缺失"
        # 状态面：子进程把「它自己看到的」写进文件（父侧只读它，不猜）。
        # 等它**落到盘上**再断言：写状态在一个 tick 的末尾（推完积压之后），而上面那几条
        # 断言可能正好抢在那一刻之间（delivered 是从账本读的，所以它先到）—— 不要赌。
        status_file = Path(str(d.status()["status_file"]))
        assert _wait_until(lambda: status_file.exists(), timeout=15.0), (
            f"子进程从未写出状态文件：{st.logs}"
        )
        assert _wait_until(lambda: int(d.status()["delivered"]) == 3, timeout=15.0), st.logs
        status = d.status()
        assert status["pending"] == 0 and status["reposts_unsent"] == 0
        assert status["restarts"] == 0 and status["mode"] == "process"
    finally:
        d.close(timeout=20.0)
    assert d.pending() == []
    assert sorted(st.ledger()["artifacts"]) == [1, 2, 3]
    assert not any("非零退出" in m for m in st.logs), f"子进程应干净退出：{st.logs}"
    assert any("补传" in m for m in st.logs), f"子进程的日志必须被逐行转发上来：{st.logs}"


def test_worker_name_reaches_the_child_and_the_body(tmp_path: Path, hub: _HubStub) -> None:
    """端到端（真子进程 + 真 HTTP）：可读名经 env 走进去，再落进**每一份**补传体。

    ★ F2 的另一半，**不可省**：三种模式里 `process` 是缺省，而真正 POST 的是被拉起的子进程
    —— 名字只算在父侧 / 只存在于构造参数里等于没算（父侧一个体都不发）。
    """
    st = _State(tmp_path, hub, worker_name="kaggle-o")
    d = st.d
    d.start()
    try:
        assert _wait_until(lambda: len(hub.artifact_bodies()) == 3), f"三轮回传没推完：{st.logs}"
        assert all(b.get("worker_name") == "kaggle-o" for b in hub.artifact_bodies()), (
            hub.artifact_bodies()
        )
    finally:
        d.close(timeout=20.0)


def test_no_worker_name_means_no_key_at_all(tmp_path: Path, hub: _HubStub) -> None:
    """没给可读名 ⇒ 体里**不带**这个键（不是空串）：hub 把「带没带」当判据。"""
    st = _State(tmp_path, hub)
    d = st.d
    d.start()
    try:
        assert _wait_until(lambda: len(hub.artifact_bodies()) == 3), f"三轮回传没推完：{st.logs}"
        assert all(b.keys().isdisjoint({"worker_name"}) for b in hub.artifact_bodies()), (
            hub.artifact_bodies()
        )
    finally:
        d.close(timeout=20.0)


def test_close_is_bounded_when_the_child_hangs_in_http(
    tmp_path: Path, hub: _HubStub, monkeypatch: pytest.MonkeyPatch
) -> None:
    """hub 卡住时按预算收线：子进程卡在 HTTP 里 ⇒ 余量过后 `terminate()`（有界，不无限等）。

    余量在测试里缩到 1s（生产 10s）——判据是「升级路径真的走到了」，不是墙钟数字。
    """
    _set(monkeypatch, dp, PROC_CLOSE_GRACE_SEC=1.0)
    st = _State(tmp_path, hub)
    d = st.d
    hub.hang_path = "/ping"  # 从头就把探活卡死：子进程第一次探活就出不来（只能被 terminate）
    d.start()
    assert _wait_until(lambda: any(p.endswith("/ping") for p in hub.hits), timeout=15.0), (
        f"子进程没探到 /ping（卡死夹具没生效）：{st.logs}"
    )
    spent = None
    try:
        t0 = time.time()
        d.close(timeout=0.5)
        spent = time.time() - t0
    finally:
        hub.hang_path = ""
    # timing-ok: 上界兜底（只兜「有界收线失效」；预算 0.5 + 余量 1 + 升级时间，余量 4×）
    assert spent is not None and spent < 6.0, (
        f"close 拖了 {spent:.2f}s（有界收线失效；budget 0.5 + 余量 1 + 重启余量）"
    )
    assert d.status()["drain_alive"] is False, "收线后子进程必须已经不在"
    assert any("terminate" in m or "未按预算收线" in m for m in st.logs), f"升级路径没走：{st.logs}"


def test_control_file_is_consumed_incrementally_and_half_lines_survive(
    tmp_path: Path, hub: _HubStub
) -> None:
    """控制通道的 C4 纪律：半行 `final` 留在缓冲区，拼好后**仍然送达**（不许丢）。"""
    st = _State(tmp_path, hub)
    d = st.d
    d.start()
    try:
        assert _wait_until(lambda: bool(d.status()["ctl"])), st.logs
        ctl = Path(str(d.status()["ctl"]))
        # 父侧写到一半（`{"final": …}` 完全可能 > 4KB：POSIX 单次 write 的原子边界只有 ~4KB）
        partial = b'{"final": {"it_end": 7, "state": "comp'
        with ctl.open("ab") as f:
            f.write(partial)
            f.flush()
        # 等子进程**真的读到了那半行**（状态面里的 `ctl_offset` 是它自己的读偏移）：它必须把它
        # 留在缓冲区里等下半截，而不是当「坏行」跳过去 —— 跳过去就永远拼不回来了。
        assert _wait_until(
            lambda: int(d.status().get("ctl_offset") or 0) >= len(partial), timeout=10.0
        ), f"子进程没读到半行：{st.logs}"
        with ctl.open("ab") as f:
            # 段末三态（J2）也走这一行：它是**新键穿控制文件协议**的现场（老快照子进程不认它）
            f.write(
                b'lete", "summary": {"last_it": 7}, "end_it_reached": true,'
                b' "seg_end_kind": "open"}}\n'
            )
            f.flush()
        assert _wait_until(lambda: len(hub.result_bodies()) == 1, timeout=20.0), (
            f"半行 final 没被拼起来送达：{st.logs}"
        )
        got = hub.result_bodies()[0]
        assert got["it_end"] == 7 and got["end_it_reached"] is True
        assert got["summary"] == {"last_it": 7}
        assert got["seg_end_kind"] == "open"
    finally:
        d.close(timeout=10.0)


def test_old_control_line_without_segment_kind_is_tolerated(
    tmp_path: Path, hub: _HubStub, monkeypatch: pytest.MonkeyPatch
) -> None:
    """J2 容忍读 + 父侧兜底：控制行**不带** `seg_end_kind`（老父侧）时看 env（父侧另带那份）。

    两个方向一起钉：
      * 带 env ⇒ 子进程仍然报出正确的三态（重启后那一行已被消费的场景）；
      * 都不带 ⇒ 空串（**不是**报错、也不是猜一个值），hub 那边退回从包里反推。
    """
    monkeypatch.setenv(SEG_END_KIND_ENV, "segment")
    st = _State(tmp_path, hub)
    d = st.d
    d.start()
    try:
        assert _wait_until(lambda: bool(d.status()["ctl"])), st.logs
        ctl = Path(str(d.status()["ctl"]))
        # 老形状的一行：只有四格（没有 `seg_end_kind`）
        with ctl.open("ab") as f:
            f.write(b'{"final": {"it_end": 3, "state": "complete", "end_it_reached": true}}\n')
            f.flush()
        assert _wait_until(lambda: len(hub.result_bodies()) == 1, timeout=20.0), st.logs
        assert hub.result_bodies()[0]["seg_end_kind"] == "segment", "env 兜底那条路没走"
    finally:
        d.close(timeout=10.0)
    # 两个通道都没有 ⇒ 空串（“未知”，不是“非段末”也不猜）
    monkeypatch.delenv(SEG_END_KIND_ENV, raising=False)
    st2 = _State(tmp_path / "b", hub)
    d2 = st2.d
    d2.start()
    try:
        assert _wait_until(lambda: bool(d2.status()["ctl"])), st2.logs
        ctl2 = Path(str(d2.status()["ctl"]))
        with ctl2.open("ab") as f:
            f.write(b'{"final": {"it_end": 3, "state": "complete", "end_it_reached": true}}\n')
            f.flush()
        assert _wait_until(lambda: len(hub.result_bodies()) == 2, timeout=20.0), st2.logs
        assert hub.result_bodies()[1]["seg_end_kind"] == ""
    finally:
        d2.close(timeout=10.0)


def test_restart_does_not_replay_consumed_commands(tmp_path: Path, hub: _HubStub) -> None:
    """★C15：子进程被杀后按需重启 ⇒ 从已写字节处继续，**不重放**已消费的请求。

    判据（都在**确定性的杀点**上成立）：段末摘要只被投一次（若从头重放，就会看到第二次
    `/offline/result` POST）· 控制文件里那行 `final` 只有一行 · 已投过的逐轮产物**各恰好一次**
    —— 而重启后**新的**那一轮照样被推上去（respawn 不是罢工）。

    ⚠ 杀子进程的**时机**必须落在「上一批活全干完、且结果都落了盘」之后（下面两条 poll）：
    hub 收到 POST 与子进程把结果落盘之间隔着一趟真网络，在那窗口里杀 ⇒ 父侧所有磁盘证据
    都还说着「没送到」⇒ 按设计**重发一次**（at-least-once；hub 侧覆盖写，重发安全）。
    那是**设计行为，不是重放**，而「恰好一次」在那个窗口里**不可判定** —— 这正是本用例
    2026-10-10 那条满载 flake 的根因（只读探针实测：窗口里账本与状态面快照两边都还没落）。
    窗口那条路仍被快层钉住：
    `test_offline_deliver_async.py::test_restart_restating_the_final_does_not_self_lock`
    （把 `result_done` 钉成 False ⇒ 确定性触发重述 + 有界返回）。
    """
    st = _State(tmp_path, hub)
    d = st.d
    d.start()
    try:
        d.submit_final(it_end=3, state="complete", summary={"last_it": 3}, end_it_reached=True)
        assert _wait_until(lambda: len(hub.result_bodies()) == 1, timeout=20.0), st.logs
        # 安静点 = 一批活全干完**且落了盘**（账本是子进程自己写的：一轮推完/摘要送完当即落）。
        # 只等 hub 那边的计数不够：POST 到了 hub 而子进程还没落盘时杀，重启会照设计重发
        # （逐轮产物同那个道理），计数就会比预期多一次。
        assert _wait_until(
            lambda: sorted(st.ledger().get("artifacts") or []) == [1, 2, 3], timeout=25.0
        ), st.logs
        assert _wait_until(lambda: bool(st.ledger().get("result_done")), timeout=20.0), st.logs
        proc = d._proc
        assert proc is not None
        proc.kill()  # 夹具模拟的工作量：子进程「崩了」（OOM / 被平台杀掉）
        proc.wait(timeout=10.0)
        # 下一轮唤醒 ⇒ 发现子进程已死 ⇒ 按需重启（offset = 已写字节）+ 响亮一行
        d.submit_round(1)
        assert _wait_until(lambda: d.status()["restarts"] == 1, timeout=20.0), st.logs
        assert any("按需重启" in m for m in st.logs), f"重启必须响亮：{st.logs}"
        # 重启之后摆上第 4 轮：新积压必须被推上去（respawn 之后这条腿照常干活）
        make_artifacts(st.root, iters=(1, 2, 3, 4))
        assert _wait_until(lambda: len(hub.artifact_bodies()) == 4, timeout=25.0), (
            f"重启后新积压没推上去：{st.logs}"
        )
    finally:
        d.close(timeout=10.0)
    assert len(hub.result_bodies()) == 1, (
        f"重启重放了已消费的 final（result POST 出现 {len(hub.result_bodies())} 次）"
    )
    assert sorted(int(b.get("it") or 0) for b in hub.artifact_bodies()) == [1, 2, 3, 4], (
        "重启后已投过的轮次被重投了（每轮恰好一次）"
    )
    # 最直接的那条判据：控制文件里的 `final` 行数（重述会让它在文件里再出现一次）
    ctl = Path(str(d.status()["ctl"]))
    lines = [json.loads(x) for x in ctl.read_text(encoding="utf-8").splitlines() if x.strip()]
    n_final = sum(1 for x in lines if "final" in x)  # 计数写在 assert 外（见 text_asserts 口径）
    assert n_final == 1, f"已落盘的段末摘要不许被重述：{lines}"


def test_boot_failure_degrades_to_thread_mode_and_still_delivers(
    tmp_path: Path, hub: _HubStub, monkeypatch: pytest.MonkeyPatch
) -> None:
    """★C8/C9 主路径：包太旧（没有 `remote.deliver_worker`）⇒ **sticky 降级 + 照样送达**。

    在飞的 `code.zip` 是导出那一刻的快照，里面**没有**本模块 ⇒ 上线后第一次遇到的形态**必然**
    是「起不来」。所以这不是异常路径，是常态路径：降级一次、记一行、之后不再重试 `Popen`，
    而补传本身照旧工作（训练永远不受影响）。
    """
    calls: list = []
    real_popen = subprocess.Popen

    def counting_popen(argv, *a, **kw):
        calls.append(list(argv))
        return real_popen(argv, *a, **kw)

    _set(monkeypatch, subprocess, Popen=counting_popen)
    st = _State(tmp_path, hub, worker_module="remote.deliver_worker_missing_on_purpose")
    d = st.d
    try:
        d.start()
        assert d.status()["mode"] == "thread", f"没降级：{st.logs}"
        assert any("降级为进程内线程模式" in m for m in st.logs), f"降级必须响亮：{st.logs}"
        first = len(calls)
        d.submit_round(1)
        assert _wait_until(lambda: bool(hub.artifact_bodies()), timeout=25.0), (
            f"降级之后补传必须照常工作：{st.logs}"
        )
        assert len(calls) == first, "降级必须 sticky（不许每轮重试 Popen）"
    finally:
        d.close(timeout=15.0)
    assert d.status()["mode"] == "thread"
    assert d.pending() == [], "线程兜底也要把积压推完"


def test_process_parent_sweeps_the_backup_drawer(tmp_path: Path) -> None:
    """★ 拍板-3 ①（`plan/offline-local-disk-first` §3.4 C1）：备份由**父侧**扫，幂等。

    为什么在父侧：子进程可能是**老快照**（导出那一刻的 `code.zip`），新键它不认 ⇒ 静默不备；
    而 `pending()` 的判据（磁盘有 − 账本无）两处逐字相同，父侧自己扫与子进程新旧无关。
    """
    root = make_artifacts(tmp_path / "art", iters=(1, 2))
    drawer = tmp_path / "net" / "backup"
    d = DelivererProcess(
        DelivererSpec(base_url="http://127.0.0.1:9/",
        token=TOKEN,
        run_id=RUN,
        artifacts_dir=root,
        work_dir=tmp_path / "work",
        backup_root=drawer,
        log=lambda _m: None),
    )
    # ★ 2026-10-29（用户口径「只在回传失败时才写网络盘」）：**正常的每轮那条路不写**——
    #   轮次还新，宽限期内一个字节都不许碰（旧实现每轮写 1.5MB，投递成功后再删）。
    assert d.backup_pending() == 0, "新鲜轮次不备份"
    # 段末 sweep（`force=True`）才是「欠着的全备」那一档
    assert d.backup_pending(force=True) == 2, "没起子进程也能扫（只读账本 + 写抽屉）"
    assert (drawer / "it-001" / "weights.json").is_file()
    assert (drawer / "it-002" / "opt.tar").is_file()
    assert d.backup_pending(force=True) == 0, "幂等：已备的轮次不重写"
    # 没配抽屉（纯离线腿 / 老调用方）⇒ 空操作
    plain = DelivererProcess(
        DelivererSpec(base_url="http://127.0.0.1:9/",
        token=TOKEN,
        run_id=RUN,
        artifacts_dir=root,
        work_dir=tmp_path / "work2",
        log=lambda _m: None),
    )
    assert plain.backup_pending() == 0


def test_ledger_reader_tolerates_atomic_rewrite_race(tmp_path: Path, hub: _HubStub) -> None:
    """账本读面必须容忍「写者正在原子改名」——2026-10-14 满载 flake 的**确定复现面**。

    账本的写者是**子进程**（`atomic_write_json` = 写 `*.tmp` 再 `os.replace`）；父侧/本文件
    在轮询里读它。Windows 上 `open()` 撞上 `os.replace` 的窗口会抛 `PermissionError(13)`
    （Linux 的 rename 原子换 fd，看不到这一档）。生产侧的三个读面——`deliver_proc.
    _result_done_from_disk` / `unsent_reposts` / `_child_status`——**都吞 `(OSError, ValueError)`**
    （「这一拍没读到」≡「还没落盘」）；只有本文件的 `_State.ledger()` 只吞 `FileNotFoundError`
    ⇒ 满载门禁里它以 `PermissionError` 红（实测 2026-10-14，同一用例连续两轮各红一次）。
    """
    root = tmp_path / "art"
    root.mkdir(parents=True, exist_ok=True)
    stop = threading.Event()

    def _writer() -> None:
        while not stop.is_set():
            atomic_write_json(
                root / "delivered.json",
                {"run_id": RUN, "artifacts": [1, 2, 3], "result_done": True},
            )

    st = _State(tmp_path, hub)  # 只借它的 `ledger()`（写者与它同目录，正是被测的那条路）
    t = threading.Thread(target=_writer, daemon=True)
    t.start()
    seen = False
    try:
        for _ in range(8000):
            data = st.ledger()  # 不得抛：读竞态 ≡ 「这一拍没读到」
            if data.get("result_done"):
                seen = True
                break
    finally:
        stop.set()
        t.join(timeout=5.0)
    assert seen, "写者一直在写，读面必须至少读到一次完整内容"



# ─────────────────────────── 本地 outbox（push 腿，2026-10-23 W3） ───────────────────────────


def test_outbox_mode_child_writes_the_files_and_needs_no_hub(tmp_path: Path) -> None:
    """P0-1 的进程面：`--outbox` 是子进程**认得的**参数（不是 unrecognized ⇒ 不该降级）。

    没有 hub、没有 token：只靠 `run_id` 就该把 body 写出来。这条用例同时钉住
    `make_deliverer` 的「outbox 分支先于 hub_url/token 早退」那个判定的下游形态。
    """
    root = make_artifacts(tmp_path / "art", iters=(1, 2))
    out = tmp_path / "outbox"
    logs: list[str] = []
    d = DelivererProcess(
        DelivererSpec(base_url="",
        token="",
        run_id=RUN,
        artifacts_dir=root,
        outbox_dir=out,
        work_dir=tmp_path / "work",
        tick_sec=0.05,  # 同 `_State`：只收窄测试壁钟，生产缺省不动
        log=logs.append),
    )
    try:
        d.start()
        assert d.status()["mode"] == "process", f"outbox 子进程没起来（降级了）：{logs}"
        d.submit_round(1)
        d.submit_round(2)
        assert _wait_until(lambda: round_path(out, 2).exists(), timeout=25.0), f"outbox 空：{logs}"
        d.submit_final(it_end=2, state="complete", seg_end_kind="course")
        assert _wait_until(lambda: (out / FINAL_NAME).exists(), timeout=25.0), f"没有 final：{logs}"
    finally:
        d.close(timeout=15.0)
    st = read_state(out)
    assert [int(k) for k in st["rounds"]] == [1, 2]
    assert st["rounds"]["1"]["rev"] == 1 and st["rounds"]["2"]["rev"] == 1
    assert st["final_ready"] is True
    assert not any("降级" in m for m in logs), logs


def test_thread_fallback_keeps_the_new_flags(tmp_path: Path) -> None:
    """★ 评审 P1-6：降级到线程模式不能把 `adaptive`/`metrics_parts`/`eval_every` 丢掉。

    §8.1 写的是「功能不退、只慢一档」；旧 fallback 构造时三项都没传，实际会退回
    「只发锚点、不发统计」的旧行为。这里直接调 `_degrade`，不真起子进程。
    """
    d = DelivererProcess(
        DelivererSpec(base_url="",  # 空 ⇒ fallback 不启线程，单测不碰网络
        token="",
        run_id=RUN,
        artifacts_dir=tmp_path / "art",
        adaptive=True,
        metrics_parts=True,
        eval_every=7,
        log=lambda _m: None),
    )
    d._degrade("unit-test")
    fb = d._fallback
    assert isinstance(fb, OfflineDeliverer)
    assert fb.adaptive is True
    assert fb.metrics_parts is True
    assert fb.eval_every == 7


def test_outbox_boot_failure_degrades_to_in_process_and_still_writes(tmp_path: Path) -> None:
    """★ P1-10 的 outbox 版：旧 `code.zip` 不认 `--outbox` ⇒ 降级 —— **outbox 不能是空的**。

    不测这一条就会看到「降级成功、outbox 空」：训练照跑、hub 永远拉不到东西，而日志一片绿。
    """
    root = make_artifacts(tmp_path / "art", iters=(1,))
    out = tmp_path / "outbox"
    logs: list[str] = []
    d = DelivererProcess(
        DelivererSpec(base_url="",
        token="",
        run_id=RUN,
        artifacts_dir=root,
        outbox_dir=out,
        work_dir=tmp_path / "work",
        worker_module="remote.deliver_worker_missing_on_purpose",
        log=logs.append),
    )
    try:
        d.start()
        assert d.status()["mode"] == "thread", f"没降级：{logs}"
        assert any("降级为进程内线程模式" in m for m in logs), f"降级必须响亮：{logs}"
        d.submit_round(1)
        assert _wait_until(lambda: round_path(out, 1).exists(), timeout=25.0), (
            f"降级之后 outbox 必须照样产出：{logs}"
        )
        assert d.status()["degrade_reason"], "降级理由要能看见（否则排障只能靠猜）"
    finally:
        d.close(timeout=15.0)
    assert read_state(out)["rounds"]["1"]["rev"] == 1
    assert d.pending() == [], "线程兜底也要把积压物化完"


def test_forward_keeps_watching_after_log_callback_raises() -> None:
    """日志回调抛了 ⇒ 仍继续读流：`_boot` 只有这条线程会置位。

    旧写法让回调的异常直接结束转发线程 ⇒ 子进程其实已经打了 `boot ok`，父侧却只能看到
    「等 boot ok 超时」并 sticky 降级（现场零线索）。`self.log` 在生产里会抛：它最终是往
    stdout 写，父进程的 stdout 被关/管道断掉时 `print` 抛 `ValueError`。
    """
    probe = object.__new__(DelivererProcess)
    probe._boot = threading.Event()
    seen: list[str] = []

    def boom(msg: str) -> None:
        seen.append(msg)
        raise ValueError("I/O operation on closed file")

    probe.log = boom
    probe._forward(io.StringIO("第一行就抛\nboot ok\n"))  # 不抛

    # 判据 = 「回调抛了还继续读」：`boot ok` 那行也走到了回调（置位由同一个 callback 先做，
    # 所以它到了这里就等于 `_boot` 已置位 —— 不去读混入的私有 Event）。
    # 末尾那一条是行泵的收尾报数（`log` 传的就是这个必然抛的回调，所以也进 `seen`）。
    assert seen[:2] == ["第一行就抛", "boot ok"]
    assert seen[2].startswith("行泵：2 行被回调丢弃")


def test_spawn_failure_is_systemic_only(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """`_spawn` 的异常面（P0-7 第二十五批）：起不来的真形态 ⇒ sticky 降级；我们自己的 bug ⇒ 穿出。

    `start()` 的契约是「子进程起不来是常态 ⇒ 本段降级为进程内线程模式」。`OSError`/`ValueError`/
    `SubprocessError` 是那一族；而 `env` 形状读错（`AttributeError`）是**我们**的 bug，把它也
    读成「Popen 失败」会把一个永不工作的配置伪装成正常的降级路径。
    """
    import remote.deliver_proc as dp

    def _proc(tmp_path: Path) -> dp.DelivererProcess:
        return dp.DelivererProcess(
            DelivererSpec(base_url="http://127.0.0.1:9/",
            token=TOKEN,
            run_id=RUN,
            artifacts_dir=make_artifacts(tmp_path / "art"),
            work_dir=tmp_path / "work",
            log=lambda _m: None),
        )

    def denied(*_a: object, **_k: object) -> object:
        raise OSError(13, "Permission denied")

    _set(monkeypatch, dp.subprocess, Popen=denied)
    degraded = _proc(tmp_path)
    degraded.start()
    assert degraded.status()["mode"] == "thread", "起不来的真形态 ⇒ sticky 降级（训练不受影响）"

    def buggy(*_a: object, **_k: object) -> object:
        raise AttributeError("env lost .copy")

    _set(monkeypatch, dp.subprocess, Popen=buggy)
    broken = _proc(tmp_path / "b")
    with pytest.raises(AttributeError):
        broken.start()
