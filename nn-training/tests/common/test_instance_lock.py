"""common/instance_lock.py 单测 —— 启动守卫（第二道闸）：原子 PID 单实例锁。

覆盖：
  1. 取锁写 `PID|EXE|TS`、释放只清自己的；
  2. **同一程序**的第二个实例 → 拒启（身份指纹命中）；
  3. 陈旧锁（持有者已死）→ 自动接管（锁在、进程没了，不该永远启不来）；
  3b. **写入窗口**（锁文件空/残缺且新鲜）→ 拒启且**一个字节都不动**；够久的残缺残留仍接管
     （2026-10-11 满载 flake 回归：创建与写 PID 之间那个毫秒级窗口被后来的 starter 穿过）；
  3c. **收敛护栏**（2026-10-11 用户指令）：全仓生产码只有 `common/instance_lock.py` 手写
     `O_CREAT|O_EXCL`（AST 判据），且四个历史调用点里三处薄壳（`loop_util.acquire_lock` ·
     `run_rl.acquire_run_rl_lock` · `code_snapshot._acquire_pack_lock`）在写入窗口里同行为；
  4. **PID 复用**（持有者活着但不是本程序）→ 核验身份后接管；
  5. 身份**读不到** → fail-closed 拒启（绝不静默双监听）；
  6. 默认锁路径按**端口**键控；
  7. 真进程集成：顺序双启 → 第二个被锁拒绝；**同时三启** → 恰好存活一个
     （2026-09-17 要关的就是这个「探测 → bind」TOCTOU + Windows SO_REUSEADDR 双绑窗口）。
"""
from __future__ import annotations

import ast
import os
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

import pytest

NN_TRAINING = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(NN_TRAINING))

from common import instance_lock as il
from tests.helpers import source_scan
from tests.subproc_util import (
    PortStolenError,
    port_race_seen,
    retry_on_port_stolen,
    spawn_bound_port,
)


# P0-8 第一百六十一刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)




# ────────────────────────── 单元：取锁 / 释放 ──────────────────────────


def test_acquire_writes_pid_lock_and_release_removes_it(tmp_path: Path) -> None:
    lock = tmp_path / ".hub_server.lock"
    assert il.acquire_instance_lock(str(lock), marker="hub_server") is True
    pid, exe, ts = il.read_lock(str(lock))
    assert pid == os.getpid()
    assert exe == sys.executable
    assert ts and ts > 0

    il.release_instance_lock(str(lock))
    assert not lock.exists(), "自己持有的锁必须被释放"


def test_release_never_removes_someone_elses_lock(tmp_path: Path) -> None:
    lock = tmp_path / ".hub_server.lock"
    dead = _dead_pid()
    lock.write_text(f"{dead}|{sys.executable}|1", encoding="utf-8")
    il.release_instance_lock(str(lock))
    assert lock.exists(), "锁已易主/属他人时绝不动别人的锁"


# ────────────────────────── 单元：拒启 / 接管 三分支 ──────────────────────────


def test_second_instance_of_same_program_refused(
    tmp_path: Path, capsys: pytest.CaptureFixture
) -> None:
    """身份指纹命中 → 拒启（**不得**接管正在运行的同程序实例）。

    用**真子进程**当持有者（不是本测试进程）：它的命令行含 `hub_server`（= 同程序指纹），
    正是真实双开现场的形状；也避免把「本进程命令行长什么样」写进断言（xdist / wall
    包装下 argc 形态各不相同）。
    """
    lock = tmp_path / ".hub_server.lock"
    holder = _spawn_lock_holder(lock)
    try:
        holder_pid = _wait_lock_owner(lock, holder)
        assert holder_pid, "持有者子进程未能取到锁"
        assert il.acquire_instance_lock(str(lock), marker="hub_server", tag="hub-server") is False
        out = capsys.readouterr().out
        assert "已有实例在运行" in out and "拒绝启动" in out
        assert il.read_lock(str(lock))[0] == holder_pid, "拒启不得改动他人持有的锁"
    finally:
        _kill(holder)


def test_stale_lock_taken_over_when_holder_dead(tmp_path: Path, capsys: pytest.CaptureFixture) -> None:
    lock = tmp_path / ".hub_server.lock"
    dead = _dead_pid()
    lock.write_text(f"{dead}|{sys.executable}|1", encoding="utf-8")
    assert il.acquire_instance_lock(str(lock), marker="hub_server", tag="hub-server") is True
    assert "陈旧锁" in capsys.readouterr().out
    assert il.read_lock(str(lock))[0] == os.getpid()


def test_partial_lock_in_the_write_window_is_not_taken_over(tmp_path: Path) -> None:
    """★ 2026-10-11 满载 flake 回归（`test_simultaneous_*` 偶发红）：创建与写 PID 之间的**空文件**
    不得被当成陈旧锁接管。

    现场形状：`create_exclusive` 的 `O_CREAT|O_EXCL` 与随后的 `os.write` 是两次系统调用，
    中间那个毫秒级窗口里文件是**空的**（解析不出持有者）。旧实现把「解析不出」一律读成
    「陈旧锁（已残缺不可解析）」⇒ **删掉先行者刚创建的锁**再接管；满载下三个 starter 抢同一个
    锁时，后来的进程能完整穿过这个窗口，后果两层：① 真持有者的锁文件被删/易主，
    「锁在 ∧ 端口答 200」的读数从此撒谎（`_wait_ready` 等到超时）；② 两个进程都以为自己
    是唯一实例。新行为：残缺 ∧ **太新** ⇒ 响亮拒启（fail-closed）且不动那个文件。
    """
    lock = tmp_path / ".hub_server.lock"
    lock.write_text("", encoding="utf-8")  # 窗口里的形状：刚 O_EXCL 创建、PID 还没写
    assert il.acquire_instance_lock(str(lock), marker="hub_server", tag="hub-server") is False
    # 判据全是**行为**（文本形态断言的预算见 `tests/test_source_text_assert_budget.py`）：
    # 拒启 ∧ 文件一字未动——旧行为会把这一行读成「陈旧锁」、把它删掉重敲成自己的 PID
    # （空文件 ⇒ 内容变非空就是接管），所以这两条就足够把新旧两个分支区分开。
    assert lock.exists() and lock.read_text(encoding="utf-8") == "", "不得删/改别人的半成品锁"


def test_stale_partial_lock_is_still_taken_over(tmp_path: Path) -> None:
    """上一条的反面（防越拧越紧）：崩溃残留的残缺锁**够久**之后仍按陈旧锁接管。

    没有这条，“写不完的锁”就变成永久拦路鬼——要操作员手删锁，而它本来就只是个残片。
    年龄用 `os.utime` 做旧（不睡钟；mtime 是这条规则的唯一输入）。
    """
    lock = tmp_path / ".hub_server.lock"
    lock.write_text("", encoding="utf-8")
    old = time.time() - (il.PARTIAL_LOCK_GRACE_SEC + 1)
    os.utime(lock, (old, old))
    assert il.acquire_instance_lock(str(lock), marker="hub_server", tag="hub-server") is True
    assert il.read_lock(str(lock))[0] == os.getpid(), "够久的残缺残留仍按陈旧锁接管"
    assert lock.read_text(encoding="utf-8") != "", "接管 = 把锁敲成自己的（空文件已不再空）"


def test_pid_reuse_taken_over_after_identity_check(
    tmp_path: Path, capsys: pytest.CaptureFixture
) -> None:
    """持有者**活着**但不是本程序（PID 被系统复用）→ 核验身份后接管。

    这是「锁在、PID 活着、却永远启不来」那一类死锁的正面解法：只看存活会永久拒启。
    """
    lock = tmp_path / ".hub_server.lock"
    lock.write_text(f"{os.getpid()}|{sys.executable}|1", encoding="utf-8")
    # 本测试进程的命令行不含 "hub_server" ⇒ 身份不符 ⇒ 应接管
    assert il.acquire_instance_lock(str(lock), marker="hub_server", tag="hub-server") is True
    out = capsys.readouterr().out
    assert "PID 复用" in out and "接管陈旧锁" in out
    assert il.read_lock(str(lock))[0] == os.getpid()


def test_proc_cmdline_readable_without_wmic() -> None:
    """本机必须**真能**读到命令行：`wmic` 已在 Win11 24H2 被移除，回落 `pwsh Get-CimInstance`。

    没有这条回落时 `proc_cmdline` 在新机上恒 None ⇒「PID 复用接管」整条分支不可达，
    表现为「锁在、持有者 pid 还活着 ⇒ 永远拒启」（要操作员手删锁）。2026-09-17 本机实测：
    `which wmic` 找不到、`System32/wbem/WMIC.exe` 不存在，而本用例在修复前红。
    """
    if os.name != "nt":
        pytest.skip("Windows 专用回落（POSIX 走 /proc）")
    if shutil.which("wmic") is None and shutil.which("pwsh") is None:
        pytest.skip("wmic 与 pwsh 都没有 ⇒ 回落不可用（fail-closed 已由另一用例覆盖）")
    cmd = il.proc_cmdline(os.getpid())
    assert cmd, "能读到自己的命令行（读不到 = 新机上永久拒启）"
    assert "python" in cmd.lower() or "pytest" in cmd.lower(), cmd


def test_proc_cmdline_includes_full_argv_on_windows() -> None:
    """原生 PEB 读取必须拿到**整条 argv**，不只是 exe 路径。

    `RTL_USER_PROCESS_PARAMETERS` 里 `ImagePathName`（x64 +0x60）紧挨 `Environment`，
    `CommandLine` 在 +0x70；偏移错一格时命令里没有 `-m hub.server` 这类 marker，
    活着的持有者会被判成「PID 复用」而接管锁 ⇒ 双监听窗口回来（2026-11-27 全量 7 红）。
    """
    if os.name != "nt":
        pytest.skip("Windows 原生 PEB 读取")
    import ctypes

    k32 = ctypes.__dict__["WinDLL"]("kernel32")
    get_cli = k32.GetCommandLineW
    get_cli.restype = ctypes.c_wchar_p
    api = get_cli()
    assert il.proc_cmdline(os.getpid()) == api


def test_unreadable_cmdline_fails_closed(
    tmp_path: Path, capsys: pytest.CaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    """身份读不到（无 /proc、wmic 不可用）→ 拒启，而不是猜「大概没事」放行。"""
    lock = tmp_path / ".hub_server.lock"
    lock.write_text(f"{os.getpid()}|{sys.executable}|1", encoding="utf-8")
    _set(monkeypatch, il, proc_cmdline=lambda _pid: None)
    assert il.acquire_instance_lock(str(lock), marker="hub_server", tag="hub-server") is False
    out = capsys.readouterr().out
    assert "身份未知" in out and "fail-closed" in out


def test_default_lock_path_is_kind_and_port_keyed() -> None:
    a = il.default_instance_lock_path("hub_server", 8787)
    b = il.default_instance_lock_path("hub_server", 8877)
    w = il.default_instance_lock_path("worker_server", 8787)
    assert a.endswith(".hub_server.8787.lock")
    assert w.endswith(".worker_server.8787.lock")
    assert a != b, "不同端口必须是不同的锁（多课程槽位并行）"
    assert a != w, "不同服务（同端口）必须是不同的锁"
    assert Path(a).parent == NN_TRAINING == Path(w).parent


def test_multiple_markers_any_hit_refuses(
    tmp_path: Path, capsys: pytest.CaptureFixture
) -> None:
    """多指纹：同一个服务有多个合法入口（`-m remote_worker_serve` / 模块名拉起）时，
    任一枚命中就算同一程序，仍然拒启（不得因为指纹表没写全而误接管）。"""
    lock = tmp_path / ".worker_server.8790.lock"
    holder = _spawn_lock_holder(lock, marker="remote.remote_worker_serve")
    try:
        assert _wait_lock_owner(lock, holder)
        assert (
            il.acquire_instance_lock(
                str(lock), marker=("remote.remote_worker_serve", "worker_server"), tag="worker-serve"
            )
            is False
        )
        assert "已有实例在运行" in capsys.readouterr().out
    finally:
        _kill(holder)


def test_unwritable_lock_fails_open(
    tmp_path: Path, capsys: pytest.CaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    """只读 FS / 权限不足 → **fail-open** 且响亮告警：写不下锁不该变成启动拦路鬼
    （守卫是第二道闸，第一道端口守卫仍在）。"""

    def _boom(_p: str) -> int:
        raise OSError(30, "Read-only file system")

    _set(monkeypatch, il, create_exclusive=_boom)
    assert il.acquire_instance_lock(str(tmp_path / "x.lock"), marker="hub_server", tag="hub") is True
    out = capsys.readouterr().out
    assert "WARN" in out and "无法创建" in out


# ────────────────────────── 集成：真进程双启 ──────────────────────────


def test_real_second_instance_refused_by_lock(tmp_path: Path) -> None:
    lock = tmp_path / ".hub_server.lock"
    # 端口竞态由 helper 消化：它只在**这个子进程**自报 listening 后才交出端口，
    # 否则换端口重试（裸「探端口 → 起子进程」在 xdist 并行下会撞「禁止双监听」→ 假红）
    first = spawn_bound_port(
        lambda port: _hub_argv(port, lock, tmp_path), cwd=str(NN_TRAINING)
    )
    port, p1 = first.port, first.proc
    argv = _hub_argv(port, lock, tmp_path)
    try:
        assert _wait_ready(port, lock, p1, None), f"第一实例未就绪：{first.tail()}"

        # 定位明确用 bytes + 显式 utf-8 解码（AGENTS §17.6）：本机用户级
        # `PYTHONIOENCODING=UTF-8` 让子进程写 UTF-8，而 `text=True` 会按控制台代码页
        # （gbk）解码 → 子进程输出含中文时直接 UnicodeDecodeError，`stdout` 变成 None
        # （2026-09-17 实测；同 `test_remote_degrade` 的 reader-thread 告警同源）。
        p2 = subprocess.run(argv, cwd=str(NN_TRAINING), capture_output=True, timeout=60, check=False)
        out2 = p2.stdout.decode("utf-8", "replace")
        assert p2.returncode != 0, f"第二个实例必须响亮拒启，实际 rc={p2.returncode}"
        assert "已有实例在运行" in out2 and "拒绝启动" in out2, out2
        assert _ping_ok(port), "第二实例不得干扰第一实例的服务"
    finally:
        _kill(p1)


def test_simultaneous_starts_leave_exactly_one_instance(tmp_path: Path) -> None:
    """三个 starter 同时启动 → 恰好一个成为实例，其余非零退出。

    这正是端口守卫**单独**挡不住的窗口（探测都能过、Windows 还能双绑成僵尸）；
    锁把它关掉：任一道闸拦下都是响亮拒启，不会有静默共存者。

    三个进程必须抢**同一个**端口，所以用不了 `spawn_bound_port`（它只起一个）；端口若在
    探测后被外人抢走，三个都会死在端口守卫上或裸 `EADDRINUSE` 上（`port_race_seen()` 两种
    脸都认）——那不是被测行为不对，而是场景作废 ⇒ 抛 `PortStolenError` 让
    `retry_on_port_stolen` 换端口重跑。**「存活的那个没在服务」也按同一个口径归类**（2026-10-13）：
    胜者若死在 `ensure_port_free` 探测 → `make_server` bind 之间（端口被别的 xdist worker 抢走），
    旧形状传 `proc=None` 会空烧满 30s 预算，再把「端口被抢」误报成「存活的那个必须真的在服务」
    （实测正常耗时 0.56s ⇒ 命中预算的不是「慢」，是「死了」）。
    """
    lock = tmp_path / ".hub_server.lock"

    def scenario(port: int) -> tuple[int, list[tuple[subprocess.Popen, Path]]]:
        argv = _hub_argv(port, lock, tmp_path)
        procs: list[tuple[subprocess.Popen, Path]] = []
        for i in range(3):
            log = tmp_path / f"boot{i}.log"
            with open(log, "w", encoding="utf-8") as f:
                procs.append(
                    (subprocess.Popen(argv, cwd=str(NN_TRAINING), stdout=f, stderr=subprocess.STDOUT), log)
                )
        try:
            # 等「其余进程已退」这个**状态**（判据 = poll()），deadline 只当挂起兜底。
            deadline = time.time() + 30
            alive = len(procs)
            while time.time() < deadline:
                alive = sum(1 for p, _ in procs if p.poll() is None)
                if alive <= 1:
                    break
                # sleep-ok: 轮询步长（等的是「其余进程已退」这个状态，deadline 只当挂起兜底）
                time.sleep(0.3)
            if alive != 1:
                raise _scenario_verdict(
                    procs,
                    f"必须恰好一个实例存活，实际 {alive}（静默双监听机会）"
                    if alive > 1
                    else "三启全灭——锁/端口守卫把唯一实例也拒了",
                )
            # ★ 2026-10-13：把**存活进程**交给就绪等待。它死了（端口竞态）就立刻返回 False，
            # 由 `_scenario_verdict` 归类为「场景作废」换端口重跑——而不是空烧 30s 再误报。
            survivor = next(p for p, _ in procs if p.poll() is None)
            if not _wait_ready(port, lock, survivor, None):
                raise _scenario_verdict(procs, "存活的那个必须真的在服务")
            # 落败者非零退出（响亮失败，绝不静默变僵尸）
            assert all(
                p.returncode != 0 for p, _ in procs if p.poll() is not None
            ), "落败进程必须非零退出"
            return port, procs
        except BaseException:
            # 场景作废 / 断言失败：**就地收尸** —— 重试不能带着上一轮的持有者跑
            # （残留的锁持有者会把下一次尝试全部拒启，于是一路红到重试耗尽）。
            for p, _ in procs:
                _kill(p)
            raise

    port, procs = retry_on_port_stolen(scenario)
    for p, _ in procs:  # 成功路径：这一刻还活着的那个（唯一实例）由这里收尸
        _kill(p)


def test_scenario_verdict_separates_a_port_race_from_a_real_bug(tmp_path: Path) -> None:
    """★ 2026-10-13（满载 flake 的残余根因）：就绪失败必须**先归类**。

    回归的场景形状（旧 `_wait_ready(port, lock, None, None)` 的行为）：胜者拿到锁、探测端口
    （此刻空闲），`ensure_cluster_snapshot` 之后 bind 时端口已被别的 xdist worker 抢走 ⇒ 胜者带
    `Address already in use` 退出；而两个落败者先退，`alive == 1` 早已成立 ⇒ 旧形状空烧满 30s
    预算，再把「端口被抢」误报成「存活的那个必须真的在服务」（`docs/nn/engineering.md` §74：
    该用例历史失败**全部**落在这一行，从未落在 `alive == 1`）。

    真起三进程复现不了这个窗口（要卡在探测与 bind 之间）⇒ 这里用**夹具日志**把两张判词钉死：
    端口竞态 ⇒ 场景作废（换端口重跑，带日志尾巴）；非端口死法 ⇒ 响亮断言，绝不吞成重试。
    """
    holder = subprocess.Popen([sys.executable, "-c", "pass"])
    try:
        raced = tmp_path / "raced.log"
        raced.write_text(
            "[hub-server] 已有实例在运行（PID 1）——拒绝启动。\n"
            "Traceback (most recent call last):\n"
            '  File "hub/server.py", line 1, in <module>\n'
            "OSError: [Errno 98] Address already in use\n",
            encoding="utf-8",
        )
        bug = tmp_path / "bug.log"
        bug.write_text(
            "Traceback (most recent call last):\nValueError: 真 bug\n", encoding="utf-8"
        )
        # 2026-11-19 全量门禁（三启胜者 bind 抛 WSAEACCES）：Windows 的 10013 也是
        # 「这个端口此刻不可 bind」，必须同样归成场景作废——旧判据把它读成真 bug。
        forbidden = tmp_path / "forbidden.log"
        forbidden.write_text(
            "Traceback (most recent call last):\n"
            '  File "remote/worker_server.py", line 603, in make_worker_server\n'
            "PermissionError: [WinError 10013] An attempt was made to access a socket in a "
            "way forbidden by its access permissions\n",
            encoding="utf-8",
        )
        why = "存活的那个必须真的在服务"
        stolen = _scenario_verdict([(holder, raced)], why)
        assert isinstance(stolen, PortStolenError), stolen
        assert "Address already in use" in str(stolen), "归类为场景作废了，但没把日志尾巴带上"
        # 只判类型（行为面）：文本形态断言的口径只许降不许升，日志尾巴已由上面那条钉住。
        wsa = _scenario_verdict([(holder, forbidden)], why)
        assert isinstance(wsa, PortStolenError), wsa
        broken = _scenario_verdict([(holder, bug)], why)
        assert isinstance(broken, AssertionError), broken
        assert "真 bug" in str(broken), "真 bug 的日志尾巴被吞了"
    finally:
        holder.wait(timeout=30)


# ────────────────────────── 收敛护栏：全仓只有一份「创建后写盘」 ──────────────────────────

#: 允许直接引用 `os.O_EXCL` 的生产文件（唯一实现自己；它才是做原子创建的地方）。
_EXCL_ALLOWED = frozenset({"common/instance_lock.py"})

#: 生产码扫描面（`tests/`+`e2e/`+`tmp/` 不算生产码；`common/`/`remote/`/`hub/` 不在
#: `source_scan.logic_py_files` 的三棵树里，故在这里显式列出）。
_PROD_ROOTS = ("common", "remote", "hub", "trainer", "worker", "biz", "tools")


def test_only_the_primitive_references_o_excl() -> None:
    """★ 2026-10-11 收敛护栏（用户指令）：生产码里 `os.O_EXCL` 只许出现在唯一实现里。

    为什么钉这个：`loop_util` / `run_rl` / `code_snapshot` 三处各自写了一份
    `os.open(O_CREAT|O_EXCL)` + `os.write` ⇒ **三份写入窗口**（同一类 bug，修一处只修一处）。
    收敛之后谁再手写一份，三件事同时回来：窗口、分叉的接管规则、各自漂移的守卫。

    判据走 **AST**（`O_EXCL` 是以 `os.O_EXCL` 属性形式出现在代码里的），不是字符串匹配：
    本仓注释/文档到处在讨论 `O_CREAT|O_EXCL`，字符串匹配会把说明文字判成违规。
    """
    offenders: list[str] = []
    for root in _PROD_ROOTS:
        for path in sorted((NN_TRAINING / root).rglob("*.py")):
            rel = path.relative_to(NN_TRAINING).as_posix()
            if rel in _EXCL_ALLOWED:
                continue
            src = source_scan.read_text(str(path))
            if "O_EXCL" not in src:  # 廉价预筛（缓存读；合法 Python 里它就是字面量）
                continue
            tree = source_scan.parse(str(path))
            if any(
                isinstance(n, ast.Attribute) and n.attr == "O_EXCL" for n in ast.walk(tree)
            ):
                offenders.append(rel)
    assert offenders == [], (
        f"这些生产文件自己手写了 O_EXCL 锁（应收敛到 common/instance_lock）：{offenders}"
    )


def test_former_lock_sites_share_the_write_window_gate(tmp_path: Path) -> None:
    """★ 收敛的**行为**面：三处薄壳在「残缺且新鲜」的锁上同行为（拒启 ∧ 一个字未动）。

    为什么不只扫 import：窗口是**运行期**的事，源码变形（把 `acquire_instance_lock` 换成一个
    同名本地函数、或包一层自己写 O_EXCL）骗得过 import 扫描。三处各自跑同一份剧本，才真的
    钉住「一个实现」。
    """
    from remote import code_snapshot as cs
    from trainer.run_rl import acquire_run_rl_lock
    from worker.train.loop_util import acquire_lock

    def _partial(name: str) -> Path:
        p = tmp_path / name
        p.write_text("", encoding="utf-8")  # 窗口里的形状：刚 O_EXCL 创建、pid 还没写
        return p

    cases: list[tuple[str, str, Path]] = []
    for label, name, call in (
        ("loop_util.acquire_lock", ".run_rl.course-a.lock", lambda p: acquire_lock(str(p))),
        ("run_rl.acquire_run_rl_lock", ".run_rl.course-b.lock", lambda p: acquire_run_rl_lock(str(p))),
        ("code_snapshot._acquire_pack_lock", ".pack.lock", lambda p: cs._acquire_pack_lock(p, lambda _m: None)),
    ):
        lock = _partial(name)
        assert call(lock) is False, f"{label}：窗口里的残缺锁应拒启"
        assert lock.read_text(encoding="utf-8") == "", f"{label}：不得删/改别人的半成品锁"
        cases.append((label, name, lock))
    assert len(cases) == 3


# ────────────────────────── 辅助 ──────────────────────────


def _hub_argv(port: int, lock: Path, tmp_path: Path) -> list[str]:
    job_root = tmp_path / "jobs"
    job_root.mkdir(exist_ok=True)
    jsonl = tmp_path / "training_log.jsonl"
    jsonl.touch()
    return [
        sys.executable,
        "-m",
        "hub.server",
        "--port",
        str(port),
        "--host",
        "127.0.0.1",
        "--token",
        "t0k",
        "--job-root",
        str(job_root),
        "--jsonl",
        str(jsonl),
        "--lock-file",
        str(lock),
    ]


def _ping_ok(port: int, token: str = "t0k", timeout: float = 2.0) -> bool:
    import urllib.request

    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/ping", headers={"Authorization": f"Bearer {token}"}
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return bool(r.status == 200)
    except Exception:
        return False


def _wait_ready(
    port: int,
    lock: Path,
    proc: subprocess.Popen | None,
    log: Path | None,
    budget: float = 30.0,
) -> bool:
    deadline = time.time() + budget
    while time.time() < deadline:
        if proc is not None and proc.poll() is not None:
            return False
        if lock.exists() and _ping_ok(port):
            return True
        # sleep-ok: 轮询步长（等的是「锁 + 端口都就绪」这个状态，budget 只当挂起兜底）
        time.sleep(0.25)
    return False


def _kill(p: subprocess.Popen) -> None:
    if p.poll() is None:
        p.terminate()
        try:
            p.wait(timeout=10)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait(timeout=10)


def _tail(log: Path, lines: int = 6) -> str:
    try:
        return "\n".join(log.read_text(encoding="utf-8", errors="replace").splitlines()[-lines:])
    except OSError:
        return f"<无法读取 {log}>"


def _scenario_verdict(
    procs: list[tuple[subprocess.Popen, Path]], why: str
) -> Exception:
    """「三启」场景的判词：**先分清「场景作废」与「真 bug」**，再把三个日志带上。

    `port_race_seen()` 认端口不可用的**三张脸**（守卫拒启文案 / 裸 `EADDRINUSE` /
    Windows `10013` 权限拒绝）⇒ 那只是这一轮场景作废（xdist 并行的端口竞争），换端口重跑
    即可；非端口死法（真 bug）照旧响亮失败，并附日志尾巴（否则只剩一句断言，现场查不动）。
    `lines` 取 40：`Address already in use` 常被 traceback 压在 `_tail` 缺省 6 行之外。
    """
    outs = [_tail(lg, 40) for _, lg in procs]
    blob = "\n".join(outs)
    if port_race_seen(outs):
        return PortStolenError(f"{why} —— 端口在探测后被外人抢走（场景作废，换端口重跑）：{blob}")
    return AssertionError(f"{why} —— 三启日志：{blob}")


def _dead_pid() -> int:
    """一个**确定已死**的 pid（起一个立即结束的子进程取它的 pid，并等它退出）。"""
    p = subprocess.Popen([sys.executable, "-c", "pass"])
    p.wait(timeout=30)
    return p.pid


def _spawn_lock_holder(lock: Path, marker: str = "hub_server") -> subprocess.Popen:
    r"""起一个真子进程持有锁：其命令行含 `marker`（当作同程序指纹），自身驻留直至被杀。

    ⚠ 身份看**锁文件里那个 pid**，不看 `Popen.pid`（2026-09-17 实测）：本机 venv 的
    `Scripts\python.exe` 是拉起真解释器的 shim，真解释器 re-exec 后是**另一个** pid
    （观测：`Popen.pid=29856` 而锁里写的是 `10656`）⇒ 拿 `Popen.pid` 等锁会永远等不到，
    而锁其实**已经取到了**。子进程因此把 `HOLDER <本进程 pid> <是否取到锁>` 打在 stdout
    首行，由 `_wait_lock_owner` 解析。
    """
    code = (
        "import os, sys, time;"
        f"sys.path.insert(0, {str(NN_TRAINING)!r});"
        "from common.instance_lock import acquire_instance_lock;"
        f"print('HOLDER', os.getpid(),"
        f" acquire_instance_lock({str(lock)!r}, marker={marker!r}), flush=True);"
        "time.sleep(120)"
    )
    # stdout 用 bytes（不 `text=True`）：本机用户级 PYTHONIOENCODING=UTF-8 而控制台
    # 代码页是 gbk，`text=True` 的读取线程会在子进程输出含中文时 UnicodeDecodeError
    # （同下面双启用例的说明）——解码一律显式 utf-8。
    return subprocess.Popen(
        [sys.executable, "-c", code],
        cwd=str(NN_TRAINING),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )


def _wait_lock_owner(lock: Path, proc: subprocess.Popen, budget: float = 20.0) -> int | None:
    """等 `proc`（的子/孙进程）拿到锁；成功 → 返回**持锁 pid**，否则 None。

    返回 pid 而不是 bool：调用方还要用它断言「拒启不得改动他人持有的锁」。
    """
    assert proc.stdout is not None
    line = proc.stdout.readline().decode("utf-8", "replace").strip()
    parts = line.split()
    if len(parts) < 3 or parts[0] != "HOLDER" or parts[2] != "True":
        print(f"[instance-lock] 持有者未取到锁，子进程首行={line!r}")
        return None
    try:
        pid = int(parts[1])
    except ValueError:
        return None
    deadline = time.time() + budget
    while time.time() < deadline:
        if il.read_lock(str(lock))[0] == pid:
            return pid
        # sleep-ok: 轮询步长（等的是「锁文件里已经写着这个 pid」这个状态，deadline 只是兜底）
        time.sleep(0.1)
    return None
