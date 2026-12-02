"""test_subproc_util —— `spawn_bound_port()` 消化掉「探测端口 → 起真进程 bind」的 TOCTOU。

2026-09-19 实测（R4 提交被 pre-commit 拦下的直接原因）：gate 跑 pytest xdist 时，A worker
探测到端口 P 后 close、再去起 hub-server（冷启动 ~1s），B worker 的探测在这窗口里拿到
同一个 P 并先绑上 ⇒ A 的 hub 被 `_port_guard` 拒启（「禁止双监听」）⇒ 报成与该用例毫无
关系的假红：`hub-server 未就绪或课程表不对`，真因只埋在子进程输出里。

本文件钉住 helper 的契约：
  ① 撞端口 ⇒ **换端口重试**（而不是把假红丢给调用方）；
  ② 非端口原因的死 ⇒ **立刻**响亮失败，不重试（重试只会把真 bug 藏起来）；
  ③ 重试上限到顶 ⇒ 响亮失败并指出是并行端口竞争；
  ④ 成功判据是**这个子进程自己**自报监听，不是「端口上有人监听」。

子进程用真 `common.port_guard.ensure_port_free`（文案不硬编码在测试里），
所以守卫文案一改，`PORT_TAKEN_MARKER` 就跟着红 —— 否则换端口重试会静默失效。

★ 撞端口有**两张脸**（2026-10-06 实测）：
  ① 守卫 probe 时已被占 ⇒ 子进程带 `PORT_TAKEN_MARKER`（干净拒启）；
  ② 守卫 probe **之后**才被人抢走 ⇒ bind 抛**裸** `OSError: [Errno 98] Address already in use`
     （Windows = `[WinError 10048]`）⇒ 旧版只认 ①，把 ② 读成「非端口冲突」当场红
     （实测：`bun run check` 与 gate 并发时 gate 被这条假红拦下）。两张脸都要认。
"""

from __future__ import annotations

import ast
import os
import socket
import sys
import time
from collections.abc import Generator
from contextlib import contextmanager
from functools import cache
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from common.port_guard import ensure_port_free
from tests.helpers import source_scan
from tests.subproc_util import (
    PORT_TAKEN_MARKER,
    SPAWN_PORT_ATTEMPTS,
    port_race_seen,
    spawn_bound_port,
)

#: 假服务：先过真端口守卫，再 bind/listen 并按 hub-server / worker-serve 的形状自报。
_CHILD_LISTEN = (
    "import socket, sys, time\n"
    "from common.port_guard import ensure_port_free\n"
    "port = int(sys.argv[1])\n"
    "ensure_port_free('127.0.0.1', port)\n"
    "s = socket.socket()\n"
    "s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)\n"
    "s.bind(('127.0.0.1', port))\n"
    "s.listen(8)\n"
    "print(f'listening on 127.0.0.1:{port}', flush=True)\n"
    "while True:\n"
    "    time.sleep(0.2)\n"
)

#: 什么都不 bind、也不自报的服务（钉「超时不表态 ⇒ 不硬失败」的兜底）。
_CHILD_QUIET = "import time\nprint('quiet-marker', flush=True)\nwhile True:\n    time.sleep(0.2)\n"

#: 非端口原因的死法（钉「不重试，立刻抛」）。
_CHILD_DEAD = "import sys; sys.stderr.write('boom\\n'); sys.exit(3)\n"

#: **裸**端口冲突：不过守卫，直接 bind 别人占着的端口 ⇒ 真 `OSError: [Errno 98] Address already
#: in use`（Windows = `WinError 10048`）。复刻「守卫 probe 通过之后才被抢走」的第二种脸。
#: 刻意**不设** `SO_REUSEADDR`：那正是裸 bind 会当场报错、而不是静默双绑的前提。
_CHILD_RAW_CONFLICT = (
    "import socket, sys, time\n"
    "port = int(sys.argv[1])\n"
    "s = socket.socket()\n"
    "s.bind(('127.0.0.1', port))\n"
    "s.listen(8)\n"
    "print(f'listening on 127.0.0.1:{port}', flush=True)\n"
    "while True:\n"
    "    time.sleep(0.2)\n"
)


def _spawn(make_argv, **kw):
    """按测试惯例给子进程配 PYTHONPATH（能 import remote.*）与 repo 根 cwd。"""
    return spawn_bound_port(
        make_argv, cwd=str(ROOT), env={**os.environ, "PYTHONPATH": str(ROOT)}, **kw
    )


@contextmanager
def _held_port() -> Generator[int]:
    """占住一个端口（有活监听者）——复刻竞争里的「先绑者」。"""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.bind(("127.0.0.1", 0))
        s.listen(8)
        yield int(s.getsockname()[1])
    finally:
        s.close()


def _connectable(port: int, *, timeout: float = 0.5) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            return True
    except OSError:
        return False


def _reap(proc) -> None:
    proc.kill()
    proc.wait(timeout=5)


def test_marker_matches_the_real_port_guard_message() -> None:
    """常量必须跟着真守卫走（文案漂移 ⇒ 换端口重试静默失效，假红回来）。"""
    with _held_port() as taken, pytest.raises(RuntimeError) as e:
        ensure_port_free("127.0.0.1", taken)
    assert PORT_TAKEN_MARKER in str(e.value), (
        "PORT_TAKEN_MARKER 与 common/port_guard.py 的拒绝文案不一致"
    )


def test_retries_with_a_new_port_when_the_first_is_taken() -> None:
    """本 helper 存在的理由：第一次撞上别人的端口 ⇒ 换端口重试，而不是把假红丢给调用方。"""
    with _held_port() as taken:
        calls: list[int] = []

        def argv(port: int) -> list[str]:
            calls.append(port)
            # 第一次刻意把子进程指向**别人占着**的端口（= xdist 竞争里「后绑者」的命运）
            target = taken if len(calls) == 1 else port
            return [sys.executable, "-u", "-c", _CHILD_LISTEN, str(target)]

        srv = _spawn(argv)
        try:
            assert len(calls) == 2, f"撞端口必须换端口重试（实际尝试 {len(calls)} 次）"
            assert srv.port == calls[1] and srv.port != taken
            assert _connectable(srv.port), "返回的端口必须真的在监听"
            assert any("listening on" in ln for ln in srv.lines), srv.lines
        finally:
            _reap(srv.proc)


def test_raw_bind_conflict_retries_with_a_new_port() -> None:
    """裸 bind 冲突（守卫 probe 之后被抢）也必须**换端口重试**，不得读成「非端口冲突」。

    2026-10-06 实测：gate 与 `bun run check` 并发时，某个 worker 的子进程死于
    `socketserver.server_bind` 里的裸 `OSError: [Errno 98] Address already in use`——
    输出里没有守卫文案 ⇒ 旧版直接抛 AssertionError（与本用例毫无关系的假红）。
    """
    with _held_port() as taken:
        calls: list[int] = []

        def argv(port: int) -> list[str]:
            calls.append(port)
            target = taken if len(calls) == 1 else port
            return [sys.executable, "-u", "-c", _CHILD_RAW_CONFLICT, str(target)]

        srv = _spawn(argv)
        try:
            assert len(calls) == 2, f"裸端口冲突必须换端口重试（实际尝试 {len(calls)} 次）"
            assert srv.port == calls[1] and srv.port != taken
            assert _connectable(srv.port), "返回的端口必须真的在监听"
        finally:
            _reap(srv.proc)


def test_port_race_seen_covers_every_face_and_spares_real_deaths() -> None:
    """判据函数本身：守卫文案 + 裸 errno + Windows 10013 三种脸都认，别的死法一律不认。"""
    assert port_race_seen([f"端口 127.0.0.1:1 {PORT_TAKEN_MARKER}（禁止双监听）"])
    assert port_race_seen(["OSError: [Errno 98] Address already in use"])
    assert port_race_seen(["OSError: [WinError 10048] 通常每个套接字地址只允许使用一次。"])
    assert port_race_seen(["socket.error: EADDRINUSE"])
    # 2026-11-19 全量门禁：三启的胜者 bind 时抛 WSAEACCES（端口被独占/落在保留段）——
    # 与「被占」同一件事（这个端口此刻不可 bind），必须换端口重试而不是判成真 bug。
    assert port_race_seen(
        ["PermissionError: [WinError 10013] An attempt was made to access a socket in a way forbidden by its access permissions"]
    )
    assert not port_race_seen(["boom"]), "非端口原因的死法绝不能被读成端口竞争"
    assert not port_race_seen([]), "空输出同理"


def test_non_port_death_fails_loudly_without_retry() -> None:
    """非端口原因的死法不重试——重试只会把真 bug 藏成偶尔红一次。"""
    calls: list[int] = []

    def argv(port: int) -> list[str]:
        calls.append(port)
        return [sys.executable, "-u", "-c", _CHILD_DEAD]

    with pytest.raises(AssertionError) as e:
        _spawn(argv)
    assert len(calls) == 1, "非端口冲突不该重试"
    assert "非端口冲突" in str(e.value)
    assert "boom" in str(e.value), "诊断消息必须带上子进程自己的输出"


def test_all_attempts_taken_fails_loudly() -> None:
    """上限到顶 ⇒ 响亮失败并说清是并行端口竞争，而不是无限重试或静默。"""
    with _held_port() as taken:
        calls: list[int] = []

        def argv(port: int) -> list[str]:
            calls.append(port)
            return [sys.executable, "-u", "-c", _CHILD_LISTEN, str(taken)]

        with pytest.raises(AssertionError, match="连续"):
            _spawn(argv, attempts=3)
    assert len(calls) == 3, f"应恰好重试到上限（实际 {len(calls)} 次）"
    assert SPAWN_PORT_ATTEMPTS >= 3, "默认上限不该低于测试里显式给的值"


def test_silent_child_is_accepted_after_timeout_and_tail_reads_output() -> None:
    """超时未表态 ⇒ 当成功（日志文案变了不该变硬失败），就绪判定交回调用方。"""
    srv = _spawn(
        lambda port: [sys.executable, "-u", "-c", _CHILD_QUIET], listen_timeout=0.3
    )
    try:
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and not srv.lines:
            # sleep-ok: 轮询步长（等的是「reader 收下第一行输出」这个状态，2s 只当挂起兜底）
            time.sleep(0.02)
        assert srv.lines[:1] == ["quiet-marker"], "reader 线程必须实时收下子进程输出"
        assert srv.tail().endswith("quiet-marker"), "tail() 是诊断出口，进程活着也要能取"
    finally:
        _reap(srv.proc)


def test_child_output_is_decoded_as_utf8_not_console_codepage() -> None:
    """子进程 stdout 必须显式 utf-8 解码（AGENTS §17.6）——`text=True` 按**控制台代码页**
    （zh-CN Windows = gbk）解 UTF-8 输出，读线程撞 UnicodeDecodeError 后静默死掉：`lines` 永远
    为空 ⇒ 自报监听看不见、端口竞争也识别不出（同一根因 2026-09-17 在本仓真实吃过一次）。
    """
    code = _code_of("tests/subproc_util.py")
    body = code[code.index("def spawn_bound_port(") : code.index("def _await_listening(")]
    assert 'encoding="utf-8"' in body
    assert 'errors="replace"' in body, "读线程不得因编码而死（乱码也要能认出关键行）"
    assert "text=True" not in body, "text=True 就是回到控制台代码页解码"


def test_child_output_survives_non_ascii_marker() -> None:
    """端到端：子进程输出中文时 `lines` 拿到的是**原文**（被编码吞掉的话竞争识别会失效）。"""
    child = (
        "import sys, time\n"
        "print('端口 127.0.0.1:1 已被占用——拒绝启动（禁止双监听）', flush=True)\n"
        "print('listening on 127.0.0.1:99999', flush=True)\n"
        "while True:\n"
        "    time.sleep(0.2)\n"
    )
    srv = _spawn(lambda port: [sys.executable, "-u", "-c", child], listen_timeout=0.4)
    try:
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and len(srv.lines) < 2:
            # sleep-ok: 轮询步长（等的是「两行输出都收到」这个状态，2s 只当挂起兜底）
            time.sleep(0.02)
        assert any(PORT_TAKEN_MARKER in ln for ln in srv.lines), (
            f"中文输出必须原样收下（编码错误会让它变乱码/空）: {srv.lines}"
        )
    finally:
        _reap(srv.proc)


#: 凡起真服务进程的测试文件，必须从本模块借端口 —— 自己探端口就会把 TOCTOU 带回来。
#: 判据用**带引号的 argv 元素**（`"-m", "hub.server"`）：`from remote.worker_server import`
#: 是进程内用法（bind 紧跟探测、窗口微秒级），不该被这条守卫扫进来。
#:
#: 2026-09-30（刀 1，hub 出包）：三个标记都改成**带尾逗号**的 argv 元素形态（`'"hub.server",'`）。
#: 原因：入口从 `remote.hub_server` 改名成 `hub.server` 之后，这个串不再只出现在 argv 里——
#: 账本 `tests/helpers/remote_dag.py` 的 `"hub.server": 7` 是字典键，拆分守卫里的
#: `imp == "hub.server"` 是名字比较；用旧标记（不带逗号）会把 `test_hub_admin_split.py` /
#: `test_hub_routes_split.py` 这两个**不起任何服务**的守卫误判成 spawner（实测当场红）。
#: 尾逗号正是「它是一个 argv 列表元素」这件事在源码里的形状。
_SERVICE_SPAWN_MARKERS = ('"hub.server",', '"remote.remote_worker_serve",', '"remote.worker_server",')

#: 本模块自身与本文（讲原理要引用那个名字）不参与守卫。
_GUARD_EXEMPT = {"tests/subproc_util.py", "tests/test_subproc_util.py"}


@cache
def _code_of(rel: str) -> str:
    """源码**剥掉注释**后的正文。

    防回流尺子必须这样做（R4 已栽过一次）：这些「已退役」的记录恰恰写在注释里，直接扫原文
    会把「写明它退役了」判成「它还在」（同 `dashboard/tests/push-config.test.ts::code()`）。

    走 `source_scan.read_text` 的文本缓存 + `@cache` 的剥注释结果：本文件 5 条守卫各扫一遍
    600+ 测试文件，裸 `read_text` 在 Windows 上把这两条守卫顶到 6.9s / 3.4s（2026-11-27
    `--durations`）；源码在一次 pytest 进程里不变（见 source_scan 模块头），派生小结果可缓存。
    """
    src = source_scan.read_text(str(ROOT / rel))
    return "\n".join(line.split("#", 1)[0] for line in src.splitlines())


@cache
def _test_files() -> tuple[str, ...]:
    """全部测试文件（相对 nn-training/，逐层递归），排除豁免名单。"""
    out: list[str] = []
    for layer in ("tests", "e2e"):
        for p in sorted((ROOT / layer).rglob("*.py")):
            rel = p.relative_to(ROOT).as_posix()
            if rel not in _GUARD_EXEMPT:
                out.append(rel)
    assert len(out) > 50, f"测试文件扫得太少（{len(out)}）——路径写错了？"
    return tuple(out)


def test_no_private_free_port_helper_anywhere() -> None:
    """源码守卫：测试里不许再出现私有的 `_free_port`（探测 → close 的 TOCTOU 假红会回来）。

    2026-09-19 之前每个文件各写一份，五份副本各自把「探一个端口」交给子进程 bind。
    端口来源现在只有 `subproc_util.free_port()`；子进程场景必须走 `spawn_bound_port()`
    （单进程）或 `retry_on_port_stolen()`（多进程抢一个端口）。
    """
    for rel in _test_files():
        code = _code_of(rel)
        assert "def _free_port" not in code, f"{rel} 又写了一份私有探端口助手——用 subproc_util"
        assert "_free_port()" not in code, f"{rel} 仍在调用私有 _free_port()"


def test_no_private_dead_port_helper_anywhere() -> None:
    """源码守卫：死端口一律走 `subproc_util.dead_port()`。

    2026-11-27：每个文件各写一份 `_dead_port()`（bind 后 close）时，Windows 上**每条**
    用到它的用例都白等 2–5.6s（`tests/remote/` 实测 4.09s vs 同机 WSL 0.01s）—— 闭回环口
    在 Windows 上是 timeout 而不是 refused（SYN 被丢，不回 RST）。`DeadPort` 反过来：
    接受连接后立刻 RST，~1ms，且两个平台一致。
    """
    # AST 而不是 `"_dead_port" in code`：这是「不许有这个名字的定义」的结构判据，不是比措辞
    # （文本形态断言预算只管后者）。
    offenders: list[str] = []
    for rel in _test_files():
        # 廉价预筛：名字为 `_dead_port` 的 FunctionDef 必然在源码里留下这个字面量。
        # 600+ 文件里只有几份注释/文档提到它 ⇒ AST 解析从全仓缩到那几份。
        text = source_scan.read_text(str(ROOT / rel))
        if "_dead_port" not in text:
            continue
        tree = ast.parse(text, filename=str(ROOT / rel))
        if any(
            isinstance(n, ast.FunctionDef) and n.name == "_dead_port" for n in ast.walk(tree)
        ):
            offenders.append(rel)
    assert offenders == [], f"这些测试又写了一份私有死端口助手——用 subproc_util.dead_port()：{offenders}"


def test_service_spawning_tests_borrow_ports_from_subproc_util() -> None:
    """源码守卫：起 hub/worker 真进程的测试必须借端口（否则 TOCTOU 假红回来）。"""
    checked = 0
    for rel in _test_files():
        code = _code_of(rel)
        if not any(m in code for m in _SERVICE_SPAWN_MARKERS):
            continue
        checked += 1
        assert "from tests.subproc_util import" in code, f"{rel} 应借 subproc_util 的端口"
        assert "spawn_bound_port(" in code or "retry_on_port_stolen(" in code, (
            f"{rel} 起真服务进程却没用 spawn_bound_port()/retry_on_port_stolen()——"
            "「探一个端口 → 交给子进程 bind」的竞态会把假红带回来"
        )
    assert checked >= 4, f"只扫到 {checked} 个起真进程的文件——标记清单落后于实际？"


#: 允许直接用 `serve_forever` 的文件：它就是那条 10ms 轮询的封装本身。
_SERVE_FOREVER_ALLOWED = {"tests/helpers/http_server.py"}


def _unfast_serve_forever_lines(src: str) -> list[int]:
    """源码里「用了缺省轮询周期」的 `serve_forever` 行号（显式给了间隔的不算）。

    判据是 AST 的**属性引用**，不是调用：`threading.Thread(target=srv.serve_forever)` 那种
    裸线程里 `serve_forever` 只是个值，按「找 Call 节点」扫会整片漏掉——而它正是要防的写法。
    """
    tree = ast.parse(src)
    explicit = {
        id(n.func)
        for n in ast.walk(tree)
        if isinstance(n, ast.Call)
        and isinstance(n.func, ast.Attribute)
        and n.func.attr == "serve_forever"
        and (n.args or any(k.arg == "poll_interval" for k in n.keywords))
    }
    return sorted(
        n.lineno
        for n in ast.walk(tree)
        if isinstance(n, ast.Attribute) and n.attr == "serve_forever" and id(n) not in explicit
    )


def test_http_servers_in_tests_use_serve_fast() -> None:
    """源码守卫：测试里起 HTTP 服务必须经 `serve_fast`。

    `BaseServer.serve_forever()` 的 `poll_interval` 缺省 **0.5s**，而 `shutdown()` 要等循环
    看见停止标志 ⇒ 每个服务白付 0–0.5s（起两个服务的用例实测 1.03s，几乎全是两次关服；
    2026-11-27 之前有 7 个文件各起裸线程）。合并到 `tests/helpers/http_server.py::serve_fast`
    后由这条守卫防回流；显式传了 `poll_interval` 的调用是知情选择，不拦。
    """
    offenders: list[str] = []
    for rel in _test_files():
        if rel in _SERVE_FOREVER_ALLOWED:
            continue
        src = source_scan.read_text(str(ROOT / rel))
        # AST 属性 `x.serve_forever` 必然留下该字面量：挡掉绝大多数文件的解析。
        if "serve_forever" not in src:
            continue
        offenders += [f"{rel}:{line}" for line in _unfast_serve_forever_lines(src)]
    assert offenders == [], (
        "这些地方用缺省 0.5s 轮询起了 HTTP 服务——改用 tests/helpers/http_server.serve_fast："
        f"{offenders}"
    )
