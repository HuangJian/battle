"""
common/platform_utils.py — 跨平台进程/文件工具（工程化抽取，行为零变化）。

历史：train_bc.py / trainer/train_loop.py / trainer/run_rl.py / run_rl_intent.py / trainer/eval_dispatch.py /
trainer/dispatch_queue.py 各自维护了一份逐字节相同的 `_POPEN_NO_WINDOW`（Windows 下隐藏子进程
控制台窗口，避免黑窗弹窗抢焦点）。本模块统一这一份，其余文件改 import。

导出：
  POPEN_NO_WINDOW —— subprocess.run/Popen 的额外 kwargs（Windows 下含
    creationflags=CREATE_NO_WINDOW；非 Windows 为空 dict）。
  popen_kwargs(**extra) —— 便捷包装：返回 {**POPEN_NO_WINDOW, **extra}。
  rmtree_best_effort(path, ignore_errors=False) —— 递归删除目录，**沙箱删除保护
    （SystemExit）绝不外泄**；替代裸 shutil.rmtree / ignore_errors=True。
  sandbox_delete_blocked(anchor) —— 探针：当前是否正被沙箱删除保护拦截真实删除
    （门禁抖动归因用，见 docstring）。
  force_utf8_stdio() —— CLI 入口调用：把本进程 stdout/stderr 运行时钉成 UTF-8
    （压过 PYTHONIOENCODING / PYTHONUTF8 / 控制台代码页；详见 docstring）。
  effective_cores() —— 本进程**真正能用**的核数（容器配额/亲和掩码 > os.cpu_count()）。
  physical_cores() —— 本机可用的**物理核数**（排除超线程）：门禁 / 本地 worker 池的口径
    （与 effective_cores 的分工见 docstring）。
  cpu_worker_slots(cores=None) —— 本机 CPU 并行槽的**唯一口径**（见 docstring）：
    rollout 与 eval 都用它，谁都不为对方预留核数；≤4 核全给，5 核起 max(cores−2, 0.8×cores)。
  cores_note() —— 「可用核数」的**出处一行**（日志/诊断用）：cpu_count / 亲和 / cgroup
    配额三源原样报出 + 取小结果（压「可用核 4 被读成机器只有 4 核」那类误读）。
  available_memory_bytes() —— 本机当前**可用**物理内存字节数（训练前内存预检；
    读不到 ⇒ None，绝不猜）。
  popen_own_group(**extra) —— **自带进程组**的子进程 kwargs（POSIX 的 start_new_session）。
  kill_process_tree(proc) —— SIGKILL 掉整个进程组（连孤儿一起）；**不等回收**。
  reap_bounded(proc, timeout) —— 有界回收（waitpid）；超时返回 False，**绝不无限等**。
  KILL_REAP_SEC —— 回收预算的唯一数字（kill 之后最多等这么久）。
  keep_unreaped(proc) / sweep_unreaped() / unreaped_count() —— 收不了尸的进程记账。
  call_bounded(fn, timeout) —— **可放弃**地调用一个函数（自己的 daemon 线程 + 有上限的等）：
    调用点永远在预算内回来，被放弃的那条线程不 join（见 docstring）。
"""

from __future__ import annotations

import os
import shutil
import signal
import subprocess
import sys
import threading
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from common import runtime

# Windows：spawn 子进程时用 CREATE_NO_WINDOW，避免黑控制台窗口弹出抢焦点。
POPEN_NO_WINDOW: dict[str, Any] = {}
if sys.platform == "win32":
    POPEN_NO_WINDOW = {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)}


def force_utf8_stdio() -> None:
    """CLI 入口调用：把本进程 stdout/stderr 运行时钉成 UTF-8。

    为什么（2026-09-13 python-cli 编码问题复核）：被捕获的子进程字节流此前取决于
    启动环境的 locale——coding agent 沙箱间 PYTHONUTF8 / PYTHONIOENCODING 各异、
    zh-CN Windows 默认 cp936、Python 3.15 起（PEP 686）又默认 UTF-8。父进程的
    subprocess 解码默认值是启动期决定的、运行时改不了 ⇒ 唯一通用的做法是把「子进程
    输出什么编码」在子进程自己的入口处钉死：reconfigure 运行时覆盖 stdio 包装器，
    压过一切环境变量。消费方（测试 ``tests/subproc_util.run_utf8`` / agent）按
    utf-8 显式解码即可，无需任何环境变量协调。3.7+；3.15 下与运行时默认一致（no-op）。
    """
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue  # 非 TextIOWrapper（被捕获替换等）——保持现状，打印不该因此崩溃
        try:
            reconfigure(encoding="utf-8")
        except (ValueError, OSError):
            pass  # 流已关闭/底层不可重配——同上，尽力而为


def rmtree_best_effort(path: Any, *, ignore_errors: bool = False) -> bool:
    """递归删除 ``path``；返回值 True=已删或本就不存在，False=未删掉。

    **为什么不能直接用 shutil.rmtree(..., ignore_errors=True)**（2026-09-10 门禁事故）：
    本沙箱的 WorkBuddy 删除保护 shim 把 ``shutil.rmtree`` 改道回收站，批量删除守卫
    触发时 ``raise SystemExit(1)`` —— 那是 ``BaseException``，**不是** ``Exception``，
    所以 ``ignore_errors=True`` 完全挡不住它，调用线程会当场被打死。
    实证：门禁两条用例同源失败——``trainer/dispatch.py`` 的派发线程在 shard 清理处被
    SystemExit 打死，此后该线程不再派发任何任务，于是「慢任务仍 in-flight 时被空闲槽
    重赛」的竞态日志永远不出现，``test_it_early_race_v314`` 的 raced 断言随之失败。

    语义：
      * ``ignore_errors=False``（默认）：真的删不掉（OSError 等）照旧抛出 —— 与
        ``shutil.rmtree`` 一致，只额外吞掉删除保护的 SystemExit。
      * ``ignore_errors=True``：任何异常都不外泄（等价 shutil 的 ignore_errors，
        外加 SystemExit 防护）。
      * ``KeyboardInterrupt`` 一律照常传播。

    所有清理路径都应当走本函数：删不掉只是泄漏一个临时目录，绝不该杀掉线程或训练。
    """
    try:
        shutil.rmtree(path)
    except FileNotFoundError:
        return True
    except SystemExit:
        # 沙箱删除保护拦截：目录保留，调用方按 best-effort 继续。
        return False
    except Exception:
        if ignore_errors:
            return False
        raise
    return True


def sandbox_delete_blocked(anchor: Any) -> bool:
    """探针：当前环境是否正在拦截真实删除（沙箱 safe-delete 配额耗尽）。

    2026-09-12 门禁抖动根因：WorkBuddy safe-delete shim 按 turn 计批量删除配额
    （阈值 50，见 tools/githook/nn-python-gate.sh 头注）；同一会话反复跑全量门禁
    必然踩满，此后所有真实删除被拒并抛 SystemExit。rmtree_best_effort 把它转成
    False（best-effort），于是「断言删除落地」的测试（test_workdir_sweep /
    prune_job_dirs）转红——单跑（配额新鲜）又变绿，表现为偶发（实证：
    tmp/pre-commit-nn-*.log，assert 1 == 2 + [safe-delete] 行）。

    约定：**仅在删除断言已失败的路径调用**（绿路径零开销、零配额消耗）。在 anchor
    下建一个探针目录并用裸 shutil.rmtree 删除——SystemExit = 正在被拦 → True；
    删得掉 / OSError → False（失败是真回归，调用方测试应继续红）。必须用裸
    rmtree：rmtree_best_effort 会吞掉 SystemExit，探针就失灵了。
    """
    from pathlib import Path

    probe = Path(anchor) / "_shim_probe"
    try:
        probe.mkdir(parents=True, exist_ok=True)
        shutil.rmtree(probe)
    except SystemExit:
        return True
    except Exception:
        return False
    return False


#: CPU 并行槽的预留核数（给补传/日志/守护线程这类零碎常驻任务）。
#: ★ 2026-10-03 用户校准：预留 4 → **2**（逐字：「现在统一改为 max(cores−2, cores×0.8)」）。
#: 大机器上真正生效的是下面 20% 那一支；小核数（配额 4）上两条支都只让出 1~2 个槽位。
CPU_RESERVE = 2

#: ★ 2026-10-04 用户校准（逐字：「如果 cpu 少于等于 4 核，则使用全部 cores」）：小机器不再
#: 预留——4 核及以下（Colab TPU 配额 4 是唯一在档的实例）把核数**全给**并行槽；5 核起才按
#: CPU_RESERVE / 20% 两支夹取。理由：核数本来就少，再让出 1 个就是 25% 的产能。
CPU_ALL_SLOTS_CORES = 4

#: 容器 CPU 配额的 cgroup 文件（v2 优先；v1 兜底）。换算成核数见 `cgroup_cpu_quota`。
_CGROUP_V2_CPU_MAX = "/sys/fs/cgroup/cpu.max"
_CGROUP_V1_QUOTA = "/sys/fs/cgroup/cpu/cpu.cfs_quota_us"
_CGROUP_V1_PERIOD = "/sys/fs/cgroup/cpu/cpu.cfs_period_us"
#: cgroup v1 没写 period 时的约定缺省（内核文档：默认 100ms ⇒ 100000µs）。
_CGROUP_V1_PERIOD_DEFAULT = 100_000


def read_text(path: str) -> str | None:
    """读一个内核伪文件；读不到/无权限 ⇒ None（诊断用途，绝不抛）。"""
    try:
        with open(path, encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return None


def available_memory_bytes() -> int | None:
    """本机当前**可用**物理内存（字节）；探测不到 ⇒ None。

    为什么需要它（2026-11-13 g2-classic35）：Colab/Kaggle 的报错是内核把进程直接重启
    （"Your notebook tried to allocate more memory than is available"），训练侧没有
    任何机会解释原因。装载语料前先问一次可用内存，才能在分配之前响亮拒绝并给出
    「用 mmap / 换更大机器 / 裁语料」的处置，而不是把整个 notebook 赔进去。

    口径：Linux = `/proc/meminfo` 的 `MemAvailable`（已把可回收 page cache 算进来）；
    Windows = `GlobalMemoryStatusEx().ullAvailPhys`；macOS 没有零依赖的等价物 ⇒ None
    （诚实未知，不做「总量当可用」的猜测）。零新依赖：不引 psutil。
    """
    if sys.platform.startswith("linux"):
        for line in ((CORES.read_text or read_text)("/proc/meminfo") or "").splitlines():
            if line.startswith("MemAvailable:"):
                try:
                    return int(line.split()[1]) * 1024
                except (IndexError, ValueError):
                    return None
        return None
    if sys.platform == "win32":
        got = _win_memory_avail()
        return got[0] if got is not None else None
    return None


def _win_memory_avail() -> tuple[int, int] | None:
    """`(可用物理内存, 可用提交量)` 字节；非 Windows / 探测失败 ⇒ None（绝不抛）。

    两个字段是**两个不同的问题**：`ullAvailPhys` 回答「还有多少内存可用」，
    `ullAvailPageFile` 回答「还能再提交多少」（见 `available_commit_bytes`）。返回元组而非
    结构体：`ctypes.Structure` 的具体类型会是本函数内部类，拿它做返回标注只能标 `Any`
    （`test_any_budget` 的基线里没这笔）。
    """
    if sys.platform != "win32":
        return None
    try:
        import ctypes

        class _MemoryStatusEx(ctypes.Structure):
            _fields_ = [
                ("dwLength", ctypes.c_ulong),
                ("dwMemoryLoad", ctypes.c_ulong),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]

        status = _MemoryStatusEx()
        status.dwLength = ctypes.sizeof(_MemoryStatusEx)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            return int(status.ullAvailPhys), int(status.ullAvailPageFile)
    except Exception:  # 探测失败 = 拿不到事实，绝不打断训练
        return None
    return None


def available_commit_bytes() -> int | None:
    """本机还能**提交**多少字节（Windows 口径 = 提交上限 − 已提交）；探测不到 ⇒ None。

    与 `available_memory_bytes()`（可用物理内存）**不是同一个问题**：Windows 上「内存不够」
    的第一症状从来不是缺物理页，而是提交量顶到 `CommitLimit`（= 物理内存 + pagefile），
    报错是 `1455 paging file is too small` / `1450 insufficient system resources` 这类
    **分配当场失败**，进程直接消失、没有 Python 堆栈。要判断「这台机器还能不能再起 N 个
    worker」，必须问的是提交余量。

    口径：Windows = `GlobalMemoryStatusEx().ullAvailPageFile`（文档语义：本进程最多还能提交
    多少；等于或小于系统级余量 ⇒ 偏保守，正合适）；Linux = `/proc/meminfo` 的 `MemAvailable`
    （无 overcommit 记账，物理可用即事实上限）；macOS 没有零依赖等价物 ⇒ None（诚实未知）。
    """
    if sys.platform == "win32":
        got = _win_memory_avail()
        return got[1] if got is not None else None
    if sys.platform.startswith("linux"):
        return available_memory_bytes()
    return None


def memory_budget_workers(
    cores: int,
    free_bytes: int | None,
    *,
    per_worker_mb: int = 1024,
    reserve_mb: int = 1024,
) -> int:
    """在 `cores` 之内，再按**提交余量**封顶并行 worker 数（1 ≤ 结果 ≤ cores）。

    为什么（2026-11-20 两个开发环境同时跑门禁）：门禁的峰值提交量 = worker 数 × 每 worker
    峰值（本机 8 核 Windows/xdist 实测 6.58GB：每 worker 峰值 673~859MB，其中 378MB 是
    「收集并 import 全量用例」的地板，其余是跑起来后的累积增长）。两个环境同时跑 ≈ 13GB，
    再加上编辑器/浏览器，就顶穿页文件 ⇒ 两边一起出假红。**降 worker 是唯一不改变每 worker
    内存形状的旋钮**，所以这里只封顶、不改其他参数。

    语义刻意单向：
      * 余量充足 ⇒ 返回 `cores`（**时钟一点不变**，这是默认路径）；
      * 余量不足 ⇒ 返回能装下的数量（慢一点，但不会把两边一起打死）；
      * 探测不到（macOS / 权限）⇒ 返回 `cores`（诚实未知，不猜）。

    `per_worker_mb` / `reserve_mb` 是**预算**而非实测：1024MB/worker 是本机（8 核、Windows、
    xdist）实测峰值 859MB 向上取整；`reserve_mb` 留给操作系统、编辑器与本进程自身。
    """
    n = max(1, int(cores))
    if free_bytes is None:
        return n
    if per_worker_mb <= 0:
        return n
    budget_mb = free_bytes // (1024 * 1024) - max(0, reserve_mb)
    if budget_mb <= 0:
        return 1
    return max(1, min(n, int(budget_mb // per_worker_mb)))


def cgroup_cpu_quota() -> int | None:
    """容器 cgroup 允许的 CPU 核数（quota÷period，向上取整）；不限/读不到 ⇒ None。

    为什么需要它（2026-09-25 云机卡死）：容器里的 `os.cpu_count()` 报的是**宿主机**的逻辑
    核数，不是配额。Kaggle 的 TPU 会话实测报 224 而 cgroup 只给 96 核 ⇒ 按 224 算并发就是
    2.3× 超订（"把 96 核误读为 224 核"），单局墙钟直接被推过 5s 硬顶。
    v2：`/sys/fs/cgroup/cpu.max`（`"9600000 100000"`；`"max 100000"` = 不限）；
    v1：`cpu.cfs_quota_us`（`-1` = 不限）÷ `cpu.cfs_period_us`。
    """
    raw = (CORES.read_text or read_text)(_CGROUP_V2_CPU_MAX)
    if raw:
        parts = raw.split()
        if len(parts) >= 2 and parts[0] != "max":
            try:
                quota, period = int(parts[0]), int(parts[1])
            except ValueError:
                pass
            else:
                if quota > 0 and period > 0:
                    return max(1, -(-quota // period))  # 向上取整
    try:
        quota = int((CORES.read_text or read_text)(_CGROUP_V1_QUOTA) or "0")
        period = int(
            (CORES.read_text or read_text)(_CGROUP_V1_PERIOD) or str(_CGROUP_V1_PERIOD_DEFAULT)
        )
    except ValueError:
        return None
    if quota > 0 and period > 0:
        return max(1, -(-quota // period))
    return None


def affinity_cores() -> int | None:
    """进程亲和掩码允许的核数（Linux `sched_getaffinity`）；无此接口/取不到 ⇒ None。

    与 cgroup 配额是**两个不同的事实**（cpuset 绑核 vs 配额限流），任一比 `os.cpu_count()` 小
    都说明这台机器给不了那么多核 ⇒ `effective_cores` 取两者的小值。
    """
    fn = getattr(os, "sched_getaffinity", None)
    if fn is None:
        return None
    try:
        return len(fn(0)) or None
    except (OSError, AttributeError, NotImplementedError, TypeError):
        return None


def effective_cores() -> int:
    """本进程**真正能用**的核数（单一口径）：容器配额与亲和掩码取小，都没有才回 `os.cpu_count()`。

    这三个来源的优先级不是风格问题（见 `cgroup_cpu_quota` 的 224/96 事故）：
    `os.cpu_count()` 在容器里报宿主机的核数 —— 它是**最不可信**的一个，只能当最后的兜底
    （Windows、裸机、无 cgroup 的容器）。
    """
    candidates = [
        c
        for c in (
            (CORES.cgroup_quota or cgroup_cpu_quota)(),
            (CORES.affinity or affinity_cores)(),
        )
        if c
    ]
    if candidates:
        return max(1, min(candidates))
    return max(1, int((CORES.cpu_count or os.cpu_count)() or 1))


#: Linux `/proc/cpuinfo` 的位置（物理核解析用；读不到 ⇒ 回落）。
_PROC_CPUINFO = "/proc/cpuinfo"


def parse_cpuinfo_physical_cores(text: str) -> int | None:
    """`/proc/cpuinfo` 文本 → **物理核数**（`(physical id, core id)` 的**唯一对**数）。

    超线程的 sibling 在 cpuinfo 里各占一段 `processor : N`，同一物理核的几段共享同一个
    `(physical id, core id)`；故唯一对数 = 物理核数。ARM 等平台可能缺这两行（或只有
    `core id`）⇒ None —— 那是「拿不到事实」，不是 0，也不是假装 1。
    """
    pairs: set[tuple[str, str]] = set()
    cur_phys: str | None = None
    cur_core: str | None = None
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith("processor"):
            if cur_phys is not None and cur_core is not None:
                pairs.add((cur_phys, cur_core))
            cur_phys = cur_core = None
        elif line.startswith("physical id"):
            cur_phys = line.split(":", 1)[-1].strip() or None
        elif line.startswith("core id"):
            cur_core = line.split(":", 1)[-1].strip() or None
    if cur_phys is not None and cur_core is not None:
        pairs.add((cur_phys, cur_core))
    return len(pairs) or None


def _win_physical_cores() -> int | None:
    """Windows：`GetLogicalProcessorInformationEx(RelationProcessorCore)` 的条目数。

    本机实测（2026-10-03，Ryzen 7 5800H）返回 8 —— 与 `Get-CimInstance Win32_Processor`
    的 `NumberOfCores` 同值，但**不 spawn 子进程**（快一个数量级，且不取决于 pwsh 装没装）。
    老系统/接口缺失/任何异常 ⇒ None（不抛）。
    """
    try:
        import ctypes

        windll = getattr(ctypes, "windll", None)
        if windll is None:  # 非 Windows 解释器（理论上不会走到这里）
            return None
        from ctypes import wintypes

        kernel32 = windll.kernel32
        #: `PROCESSOR_RELATIONSHIP.RelationProcessorCore`（winnt.h，= 0）。
        relation_processor_core = 0
        length = wintypes.DWORD(0)
        # 第一次调用只为拿所需长度：返回 0 是预期的（ERROR_INSUFFICIENT_BUFFER）。
        kernel32.GetLogicalProcessorInformationEx(0, None, ctypes.byref(length))
        if length.value <= 0:
            return None
        buf = ctypes.create_string_buffer(length.value)
        if not kernel32.GetLogicalProcessorInformationEx(0, buf, ctypes.byref(length)):
            return None
        n = 0
        off = 0
        # 逐条走：头 8 字节 = {Relationship(DWORD), Size(DWORD)}，Size 含头。
        while off + 8 <= length.value:
            rel = ctypes.c_uint32.from_buffer(buf, off).value
            size = ctypes.c_uint32.from_buffer(buf, off + 4).value
            if size <= 0:
                break
            if rel == relation_processor_core:
                n += 1
            off += size
        return n or None
    except Exception:
        # 探测失败只能是「拿不到事实」，绝不打断调用方（不猜、不抛）。
        return None


def _macos_physical_cores() -> int | None:
    """macOS：`sysctl -n hw.physicalcpu`（失败 ⇒ None）。"""
    try:
        out = subprocess.run(
            ["sysctl", "-n", "hw.physicalcpu"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5,
            **POPEN_NO_WINDOW,
        )
        n = int(out.stdout.strip().split()[0])
        return n if n > 0 else None
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        return None


def host_physical_cores() -> int | None:
    """本机**物理核数**（排除超线程，且**只看硬件事实**，不夹容器配额）；探测不到 ⇒ None。

    零新依赖（venv 里没有 psutil，2026-10-03 实测）：Windows = ctypes
    `GetLogicalProcessorInformationEx`、macOS = `sysctl hw.physicalcpu`、
    Linux（其余）= `/proc/cpuinfo` 的唯一 `(physical id, core id)` 对。
    """
    if sys.platform == "win32":
        return _win_physical_cores()
    if sys.platform == "darwin":
        return _macos_physical_cores()
    return parse_cpuinfo_physical_cores((CORES.read_text or read_text)(_PROC_CPUINFO) or "")


def physical_cores() -> int:
    """**门禁 / 本地 worker 池**的并行度口径：本机可用的**物理核数**。

    与 `effective_cores()` 的分工（2026-10-03 决议，plan `gate-parallelism-physical-cores`）：
    两者都保留，因为消费域不同 ——
    · `effective_cores()`：**训练运行时**的 rollout/eval 槽位（`cpu_worker_slots`）。那里
      超线程也能吃进吞吐，且容器配额是硬约束。
    · `physical_cores()`：**门禁与本地 worker 池**。它们开的是「每核一个重型进程」，
      HT sibling 共享执行单元与 L1/L2，加 worker 只涨内存与切换。本机实测（8 物理 /
      16 逻辑）：`bun test` 按 16 开 worker 把 Windows 提交上限顶穿（`RegisterWaitForSingleObject
      1455 paging file is too small`）⇒ worker 崩 + 兄弟 worker 连环 abort，全绿只需 8。

    组合规则与 `effective_cores()` 同构：真物理核、cgroup 配额、亲和掩码取**小值**（容器里
    物理核探测未必读得到，而配额/掩码是硬事实）；三者都读不到才回落 `os.cpu_count()`。

    **已知灰区**：cpuset 恰好只给超线程 sibling 时，取 min 会**高估**物理核数（精确做法要把
    affinity 的 cpu id 与 `/sys/devices/system/cpu/cpuN/topology/{core_id,physical_package_id}`
    求交）。门禁场景收益极小，本版不做（写在这里免得下一个人误以为它是精确值）。
    """
    candidates = [
        c
        for c in (
            (CORES.host_physical or host_physical_cores)(),
            (CORES.cgroup_quota or cgroup_cpu_quota)(),
            (CORES.affinity or affinity_cores)(),
        )
        if c
    ]
    if candidates:
        return max(1, min(candidates))
    return max(1, int((CORES.cpu_count or os.cpu_count)() or 1))


def pytest_workers() -> int:
    """pytest 门禁的并行度：**1.5 × 物理核**，上界 = `effective_cores()`（超线程/配额/掩码）。

    为什么与 `physical_cores()` 分家（2026-11-27 实测，同机 8 物理 / 16 逻辑，Windows 原生）：
    那条「HT worker 只涨内存不涨吞吐」是 `bun test`（CPU 密集）的结论，而 **pytest 套件是
    wait-bound**：~770 个子进程、上千次 HTTP 与闭合端口探测，worker 大半时间在等，不是在算。
    这种负载下加 worker 是**重叠等待**，不是抢核。全套 `tests/ e2e/` 实测（各 1~2 轮）：
        -n 8  → 93.9 / 109.5s      -n 10 → 90.5s      -n 12 → 81.5 / 86.6s
        -n 14 → 87.7s              -n 16 → 85.7s
    ⇒ 8 核机器上 12 是最优（−13%~−26%），超过 12 后回吐（HT 抢执行单元 + 每 worker 的
    收集/import 地板）。Linux 侧同向：WSL forkdist 8 → 64.5s，12 → 52.7 / 55.6s。
    这与 2026-10-03 的物理核决议不冲突：那条的硬约束是**内存**（16 worker 顶穿提交上限），
    而内存现在由 `memory_budget_workers()` 按提交余量单独闸（门禁与 task.py 都接上了），
    所以核数口径可以按「等待型负载」取，内存风险不再靠压低 worker 数兜。

    上界取 `effective_cores()` 而不是固定 12：无超线程的机器（physical == logical）自然停在
    物理核数，容器配额/亲和掩码是硬事实（`os.cpu_count()` 在容器里报宿主机核数）。
    """
    phys = (CORES.physical_cores or physical_cores)()
    return max(1, min((CORES.effective_cores or effective_cores)(), phys + phys // 2))


def cpu_worker_slots(cores: int | None = None) -> int:
    """本机该开几个 CPU 并行槽：**`cores ≤ 4` ⇒ 全给（`cores`）**；否则
    ``max(cores − 2, floor(cores × 0.8))``（至少 1）。

    `cores` 缺省走 `effective_cores()`（容器配额/亲和掩码 > `os.cpu_count()`）——**按物理数目**
    算，不按宿主机报出来的大数字算（详见 `cgroup_cpu_quota` 的 224/96 事故）。

    **唯一口径**（用户 2026-09-22 立；2026-10-03 校准预留 4 → 2；**2026-10-04 校准小机器全给**，
    逐字「如果 cpu 少于等于 4 核，则使用全部 cores」）：「rollout 和 eval 是交替进行的，所以
    不应该为 eval 保留 CPU 核数——两者都使用同一口径，只要留两三个核给数据回传任务就够」；
    小机器例外：4 核及以下本来就少，再让 1 个就是 25% 的产能（`CPU_ALL_SLOTS_CORES`）。

    为什么不再「按对方留位」：云机离线段里 rollout 与 eval（以及 PPO）**本该是交替的**，
    给 eval 扣掉 rollout 的并行度等于两次扣同一份钱——两边都按本函数满配，谁在跑谁就用满。
    真正需要一直活着的只有补传线程/日志/守护，两三个核（大机器上 20% 的那一支还会多留一些）
    绰绰有余。

    ⚠ **前提得靠排程真正成立**（2026-09-25 云机卡死）：此前 eval 的提交点与下一轮 rollout
    的开跑点是同一个瞬间 ⇒ 两条腿同时各开满一份（96 核配额上 220+220，而那个 220 本身就是
    把 224 核的宿主机读数当成了配额），2× 超订把单局墙钟推过 5s 硬顶 ⇒ 成批超时 + 池回退
    放大 ⇒ 整轮停摆。所以「交替」现在是代码保证的（`remote/plan_run.maybe_cloud_eval`
    提交后**有界等**本轮评估收线），核数也走容器口径（`effective_cores`），而不是靠注释假设；
    同一份公式只在那个前提下才对。

    参照（2026-10-04 新口径）：96 核配额的 Kaggle TPU 会话 ⇒ 94；24 核 ⇒ 22；16 核 ⇒ 14；
    8 核 ⇒ 6（0.8 那一支生效）；5 核 ⇒ 4；**Colab TPU（配额 4 核）⇒ 4（全给，不再是 3）**。
    显式传 ``--eval-slots`` / ``--rollout-workers`` 仍然完全照用户给的数走（本函数只管缺省）。
    """
    n = max(1, int(cores if cores is not None else (CORES.effective_cores or effective_cores)()))
    if n <= CPU_ALL_SLOTS_CORES:
        return n
    return max(1, min(n, max(n - CPU_RESERVE, int(n * 0.8))))


def cores_note() -> str:
    """「本机可用核数」的**出处一行**（日志/诊断专用）：三源原始事实 + 取小结果。

    为什么要有它（2026-10-03 Colab 误读现场）：`effective_cores()` 只报最终数字 ——
    Colab TPU 上它 = 4（cgroup v2 配额 `400000 100000`），而宿主 `cpu_count` 与亲和掩码
    都是 24 ⇒ 日志里一个光秃秃的「可用核 4」被读成「这台机器只有 4 核」，进而怀疑
    workers=3 是假的。三源一起打出来，这类误读当场消失（Kaggle 的 96 同口径：宿主 224 /
    配额 96——2026-09-25 的 2.3× 超订事故正是把宿主数当配额）。
    """
    cc = int((CORES.cpu_count or os.cpu_count)() or 0)
    aff = (CORES.affinity or affinity_cores)()
    quota = (CORES.cgroup_quota or cgroup_cpu_quota)()
    src = f"cpu_count {cc or '?'} / 亲和 {aff if aff else 'n/a'} / cgroup 配额 {quota or '不限'}"
    return f"{src} ⇒ 可用 {(CORES.effective_cores or effective_cores)()}"


def popen_kwargs(**extra: Any) -> dict[str, Any]:
    """subprocess 调用 kwargs：始终带上无窗口 flags，并合并调用方参数。

    ``subprocess.run(cmd, ..., **popen_kwargs(capture_output=True))`` 等价于旧的
    ``subprocess.run(cmd, ..., **_POPEN_NO_WINDOW, capture_output=True)``。
    """
    return {**POPEN_NO_WINDOW, **extra}


# --------------------------------------------------------------- 子进程回收（kill / reap）

#: kill 之后回收（waitpid）的**统一预算**（秒）：所有「杀了就得等它死」的路径都用这一个数。
#:
#: 为什么必须是个**有上限**的数（它取代的是裸 `p.wait()`）：见 `reap_bounded` —— 云机上那条
#: 「rollout 卡死机器半天」的现场就是一条线程永远停在 `waitpid` 上（一条线程卡住 = 整轮收不齐）。
KILL_REAP_SEC = 5.0


class UnreapedProcs:
    """杀不掉也收不了尸的子进程（SIGKILL 之后仍卡在不可中断的 IO 里）的**账本**。

    为什么是个对象而不是模块级 `list`：`common/` 是 L0，模块级可变容器一律不许（
    `common/__init__.py` 契约 #4，G2 门禁 `test_common_has_no_new_mutable_module_state`）——
    进程级共享的可变态要么有归属（这里），要么在测试里无法隔离。带 `store=` 参数那三个
    函数就是为了后者：用例可以自己造一个账本，不碰默认实例。
    """

    __slots__ = ("_procs",)

    def __init__(self) -> None:
        self._procs: list[Any] = []

    def keep(self, proc: Any) -> None:
        self._procs.append(proc)

    def sweep(self) -> int:
        """非阻塞地再碰一次：只问 `poll()`（零等待），返回这趟**真的收掉**的个数。"""
        done = 0
        for p in list(self._procs):
            try:
                if p.poll() is not None:
                    self._procs.remove(p)
                    done += 1
            except Exception:  # 收尸是尽力而为：绝不能因此让调用方失败
                self._procs.remove(p)
        return done

    def __len__(self) -> int:
        return len(self._procs)


#: 进程级默认账本（见 `UnreapedProcs`：状态在对象里，模块顶层只剩这个实例）。
_DEFAULT_UNREAPED = UnreapedProcs()


def popen_own_group(**extra: Any) -> dict[str, Any]:
    """起一个**自带进程组**的子进程的 kwargs（= `popen_kwargs` + POSIX 的 start_new_session）。

    为什么要有它（2026-09-25 云机二次取证）：
      ① 只有自带进程组才敢 `killpg` —— 否则 `killpg(pid)` 打的是**我们自己**的进程组；
      ② 被池化/逐局起的 `bun` 自己还会带子进程（编译缓存 worker、子工具）——只杀进程本身
         会留下**孤儿**继续吃 CPU/内存，机器越跑越卡，而日志里只看得见「我们 kill 过它」。
    Windows 没有这套语义（连 `start_new_session` 都不存在）⇒ 退回 `popen_kwargs`（单进程 kill）。
    """
    if os.name == "posix":
        return popen_kwargs(start_new_session=True, **extra)
    return popen_kwargs(**extra)


def kill_process_tree(proc: Any) -> None:
    """SIGKILL 掉 `proc` 与其**整个进程组**（POSIX）/ 单进程（Windows）。**不等回收**。

    前置：`proc` 是用 `popen_own_group()` 起的。不是的话退回单进程 `kill()` —— `killpg(pid)`
    在「pid 不是组长」时是 ESRCH，绝不能拿它去赌（赌错就是打死自己的进程组）。
    刻意不等回收：kill 本身是异步的，在这里等就把它变成了阻塞点 —— 要等就 `reap_bounded`，
    而那里必须有上限（见它）。
    """
    # `os.killpg`/`signal.SIGKILL` 在 win32 的 typeshed stubs 里不存在 ⇒ 取属性（运行时判定），
    # 不用 `type: ignore` 消音：那样在真 POSIX 上写错名字也不会有人发现。
    killpg = getattr(os, "killpg", None)
    sigkill = getattr(signal, "SIGKILL", None)
    # `proc.pid is not None` 是必需的（旧调用点/取不到 pid）：`os.killpg(None, …)` 抛的是
    # **TypeError**（不是 OSError）⇒ 那个异常会直接冲出本助手。Windows 上这条分支根本不走
    # （`os.name != "posix"`），所以只在 POSIX 显形 —— 见 `tests/common/test_platform_utils_proc.py`
    # 的「没自带进程组时退回单进程 kill」。
    if os.name == "posix" and killpg is not None and sigkill is not None and proc.pid is not None:
        try:
            killpg(proc.pid, sigkill)
            return
        except (OSError, ProcessLookupError):
            pass
    try:
        proc.kill()
    except OSError:
        pass


def reap_bounded(proc: Any, timeout: float) -> bool:
    """**有界**回收一个已经被 kill 的子进程：True = 确认收尸，False = 超时（它可能还活着）。

    为什么必须有上限（2026-09-25 云机二次取证「rollout 卡死机器半天」）：`kill()` 只是把信号
    递进去；子进程若正卡在**不可中断**的 IO（D 状态 —— 云机上被挂住的挂载点/慢盘就是这样）
    里，要等那个系统调用返回才真的死。旧代码是 `p.kill(); p.wait()`，**没有上限** ⇒ 那一局的
    线程停在 `waitpid` 上，而日志里什么都看不出来（超时行里的 elapsed 是 kill **之前**算的，
    照样写着「5.0s」）。现场读数：两条线程各卡 ~890s、轮内进度从 5s 的 270/336 一动不动，
    整轮（以及整台机器）就这么静默挂住。
    """
    try:
        proc.wait(timeout=float(timeout))
        return True
    except subprocess.TimeoutExpired:
        return False


def keep_unreaped(proc: Any, *, store: UnreapedProcs | None = None) -> None:
    """记下一个「杀不掉也收不了尸」的子进程（之后由 `sweep_unreaped` 再试一次）。"""
    (store if store is not None else _DEFAULT_UNREAPED).keep(proc)


def sweep_unreaped(*, store: UnreapedProcs | None = None) -> int:
    """非阻塞地再碰一次之前收不了尸的子进程：返回这一趟**真的收掉**的个数。

    只问 `poll()`（零等待）：它们可能早就退出了，只是当时没等到；这里顺手收尸，避免僵尸进程
    长期占着 pid/句柄（机器本来就已经被一堆进程压着）。
    """
    return (store if store is not None else _DEFAULT_UNREAPED).sweep()


def unreaped_count(*, store: UnreapedProcs | None = None) -> int:
    """还没收掉的「僵尸候选」个数（诊断与用例用）。"""
    return len(store if store is not None else _DEFAULT_UNREAPED)


def call_bounded(fn: Callable[[], Any], timeout: float, *, name: str = "") -> tuple[bool, Any]:
    """**可放弃**地调用 `fn`：在一条 daemon 线程里跑，本线程最多等 `timeout` 秒。

    返回 `(True, fn 的返回值)`（预算内跑完）或 `(False, None)`（**超界**）。`fn` 抛的异常
    在**调用方线程里原样重抛** ⇒ 调用点的 `except` 语义与直接调用逐字相同。

    为什么必须有它（2026-10-06 Kaggle 离线轮「整轮停滞十几分钟」取证）：一局子进程的路径上
    有若干**无法从 Python 里取消**的阻塞点——挂住的挂载点上的 `mkdir`/`open`/`write`/
    `rmtree`，以及 `subprocess.Popen` 等子进程 exec 成功的那一手 `os.read`（子进程卡在 D 状态
    的 execve 里，父进程就跟着无限等）。它们卡住时**既不返回也不抛**⇒ 那一局的线程永远不结算
    ⇒ 轮循环里 `wait()` 永远收不齐 ⇒ 轮内那套「机器级停滞」护栏一次都触发不了（它的触发条件
    是「有 future 抛了 `UnreapableChildError`」）。现场读数：每 120s 一条「整轮停滞：… 还有 55
    局在飞」、一局都不结算，十几分钟不动。

    与 `reap_bounded` 的分工：那个是「等一个**已经被 kill 的进程**死」的预算；这个是「等一段
    **任意**的代码返回」的预算，用来把「不可取消的阻塞」从**结构上**挪出关键线程。

    被放弃的那条线程是 **daemon**：不 join、不拖住任何东西（`concurrent.futures` 的线程不是
    daemon，解释器退出时会 join 它们 ⇒ 卡住的那条会把「进程退出」也一起按死）。卡住的是哪条
    代码由调用方在超界时响亮记一笔（诊断行不能埋在这层）。
    """
    box: dict[str, Any] = {}
    done = threading.Event()

    def _run() -> None:
        try:
            box["value"] = fn()
        except BaseException as e:  # 原样带回调用方线程（含 SystemExit/KeyboardInterrupt）
            box["error"] = e
        finally:
            done.set()

    #: 有界调用线程归这里（`bounded-<名字>`）：超时就把它丢在后台（daemon）。
    runtime.Runtime(scope="bounded").thread(_run, name=name or "call", daemon=True)
    if not done.wait(max(0.0, float(timeout))):
        return False, None
    err = box.get("error")
    if err is not None:
        raise err
    return True, box.get("value")

@dataclass(frozen=True)
class CoresPorts:
    """核数探测里「读环境」的步骤（P0-8 第九十刀，2026-12-03）。

    这些函数本来是模块里的纯读面（`/proc`、cgroup、亲和掩码、`os.cpu_count()`），
    但用例只能靠 `patch pu.<名>` 才能造读数 —— 等于把探测链的内部调用关系冻结成
    API。端口收成字段后，缺省 `None` ⇒ 调用点 `(CORES.x or x)` 回退模块全局。
    """

    read_text: Callable[[str], str | None] | None = None
    cgroup_quota: Callable[[], int | None] | None = None
    affinity: Callable[[], int | None] | None = None
    host_physical: Callable[[], int | None] | None = None
    cpu_count: Callable[[], int | None] | None = None
    effective_cores: Callable[[], int] | None = None
    physical_cores: Callable[[], int] | None = None


#: 缺省端口：全部回退模块全局。
CORES = CoresPorts()
