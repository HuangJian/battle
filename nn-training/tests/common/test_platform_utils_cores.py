"""test_platform_utils_cores.py —— 「本机到底有多少核」的单一口径（`common.platform_utils.effective_cores`）。

为什么单列一个文件（2026-09-25 云机卡死取证）：容器里的 `os.cpu_count()` 报的是**宿主机**的
逻辑核数，不是配额——Kaggle 的 TPU 会话报 224，而 cgroup 只给 **96** 核 ⇒ `cpu_worker_slots()`
算出 220 ⇒ 光 rollout 一条腿就 2.3× 超订（再加一条 eval 腿就是 4.6×），单局墙钟被推过 5s
硬顶 ⇒ 成批超时 + 池回退放大 ⇒ 整轮停摆。物理数目只能按「配额 / 亲和掩码」取小来定，
`os.cpu_count()` 只配当最后的兜底。

本文件只钉四件事：① cgroup v2/v1 的配额怎么换算成核数（含 `max`/`-1` = 不限）；② 三个来源
的优先级（取小）+ 都缺失时回落 `os.cpu_count()`；③ `cpu_worker_slots` 真的走这条口径；
④ `cores_note()` 把三源原样报出（2026-10-03 Colab 误读现场：可用核 4 被读成「机器只有 4 核」）。
"""

from __future__ import annotations

import os
import sys
from dataclasses import replace
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import common.platform_utils as pu


# P0-8 第一百五十九刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)





def _cores(monkeypatch: pytest.MonkeyPatch, **over: object) -> None:
    """只换传入的 `CoresPorts` 字段（未传的保持当前值）。

    2026-12-03（P0-8 第九十刀）：本文件原先逐条 patch 模块读面 / `os.cpu_count`，
    现在都走一次装配。
    """
    _set(monkeypatch, pu, CORES=replace(pu.CORES, **over))


def _fake_fs(files: dict[str, str], monkeypatch: pytest.MonkeyPatch) -> None:
    """把 `read_text` 换成内存字典（不碰真文件系统；缺失路径读不到 = None）。"""

    def read(path: str) -> str | None:
        return files.get(path)

    _cores(monkeypatch, read_text=read)


def test_cgroup_v2_quota_converts_to_cores(monkeypatch: pytest.MonkeyPatch) -> None:
    """v2 的 `cpu.max` = `"<quota> <period>"`（微秒）⇒ 核数 = quota ÷ period。"""
    _fake_fs({pu._CGROUP_V2_CPU_MAX: "9600000 100000"}, monkeypatch)
    assert pu.cgroup_cpu_quota() == 96

    # 有余数用**向上取整**（2.5 核必须算 3 核：按 2 核算仍然超订）
    _fake_fs({pu._CGROUP_V2_CPU_MAX: "250000 100000"}, monkeypatch)
    assert pu.cgroup_cpu_quota() == 3

    # `max 100000` = 不限 ⇒ 不是事实，交给下一个来源（这里 v1 也缺）
    _fake_fs({pu._CGROUP_V2_CPU_MAX: "max 100000"}, monkeypatch)
    assert pu.cgroup_cpu_quota() is None


def test_cgroup_v1_quota_converts_to_cores(monkeypatch: pytest.MonkeyPatch) -> None:
    """v1：`cpu.cfs_quota_us` ÷ `cpu.cfs_period_us`；period 缺失按内核缺省 100000µs。"""
    _fake_fs(
        {pu._CGROUP_V1_QUOTA: "4800000", pu._CGROUP_V1_PERIOD: "100000"}, monkeypatch
    )
    assert pu.cgroup_cpu_quota() == 48

    _fake_fs({pu._CGROUP_V1_QUOTA: "300000"}, monkeypatch)  # 缺 period ⇒ 3 核
    assert pu.cgroup_cpu_quota() == 3

    # `-1` = 不限；坏值（非整数）也不算事实（调用方回落到别的来源，而不是抛）
    _fake_fs({pu._CGROUP_V1_QUOTA: "-1"}, monkeypatch)
    assert pu.cgroup_cpu_quota() is None
    _fake_fs({pu._CGROUP_V1_QUOTA: "lots"}, monkeypatch)
    assert pu.cgroup_cpu_quota() is None
    # v2 是 max（不限）时**必须继续看 v1**（两种 cgroup 混挂的镜像真的存在）
    _fake_fs(
        {
            pu._CGROUP_V2_CPU_MAX: "max 100000",
            pu._CGROUP_V1_QUOTA: "2000000",
            pu._CGROUP_V1_PERIOD: "100000",
        },
        monkeypatch,
    )
    assert pu.cgroup_cpu_quota() == 20


def test_effective_cores_takes_the_smallest_signal_then_falls_back(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """配额与亲和掩码**取小**；两者都读不到才回落 `os.cpu_count()`（Windows/裸机）。"""
    _cores(monkeypatch, cgroup_quota=lambda: 96)
    _cores(monkeypatch, affinity=lambda: 224)  # 宿主机报 224、配额只给 96
    assert pu.effective_cores() == 96

    _cores(monkeypatch, cgroup_quota=lambda: None)
    _cores(monkeypatch, affinity=lambda: 8)
    assert pu.effective_cores() == 8

    _cores(monkeypatch, affinity=lambda: None)
    _cores(monkeypatch, cpu_count=lambda: 224)
    assert pu.effective_cores() == 224, "两条事实都没有时才信 os.cpu_count()"

    # 坏读数（0）不得把核数算成 0（除零/零并发会当场卡死）
    _cores(monkeypatch, cpu_count=lambda: None)
    assert pu.effective_cores() == 1


def test_affinity_cores_is_none_when_the_platform_lacks_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """没有 `sched_getaffinity`（Windows）⇒ None（不是异常、也不是冒充一个核数）。"""
    monkeypatch.delattr(os, "sched_getaffinity", raising=False)
    assert pu.affinity_cores() is None


def test_cpu_worker_slots_uses_the_effective_cores(monkeypatch: pytest.MonkeyPatch) -> None:
    """缺省走 `effective_cores()`：96 核配额 ⇒ 94（**不是**按宿主机的 224 算成 222）。"""
    _cores(monkeypatch, effective_cores=lambda: 96)
    assert pu.cpu_worker_slots() == 94

    # 显式给数仍然完全按它走（本函数只管缺省）
    _cores(monkeypatch, effective_cores=lambda: 96)
    assert pu.cpu_worker_slots(40) == 38


def test_cpu_worker_slots_gives_all_cores_on_small_machines() -> None:
    """★ 2026-10-04 用户校准：「如果 cpu 少于等于 4 核，则使用全部 cores」。

    4 核及以下不预留（Colab TPU 配额 4 ⇒ **4**，不再是 3）；5 核起才按
    `max(cores−2, floor(cores×0.8))` 夹取（5 ⇒ 4、8 ⇒ 6、96 ⇒ 94）。
    """
    for n in (1, 2, 3, 4):
        assert pu.cpu_worker_slots(n) == n, f"{n} 核应全给"
    assert pu.cpu_worker_slots(5) == 4
    assert pu.cpu_worker_slots(8) == 6
    assert pu.cpu_worker_slots(96) == 94


def test_cores_note_reports_all_three_sources(monkeypatch: pytest.MonkeyPatch) -> None:
    """Colab 误读现场（2026-10-03）的回归锚：「可用核 4」必须连同三源出处一起报出来
    （宿主/亲和 24、cgroup 配额 4）——不然「4」会被读成「这台机器只有 4 核」。"""
    _cores(monkeypatch, cpu_count=lambda: 24)
    _cores(monkeypatch, affinity=lambda: 24)
    _cores(monkeypatch, cgroup_quota=lambda: 4)
    note = pu.cores_note()
    assert "cpu_count 24" in note and "亲和 24" in note and "cgroup 配额 4" in note
    assert note.endswith("⇒ 可用 4"), note
    # 读不到的两源如实报占位（不猜、也不当作 1）
    _cores(monkeypatch, affinity=lambda: None)
    _cores(monkeypatch, cgroup_quota=lambda: None)
    note2 = pu.cores_note()
    assert "亲和 n/a" in note2 and "cgroup 配额 不限" in note2
    assert note2.endswith("⇒ 可用 24"), note2


# ─────────── physical_cores：门禁 / 本地 worker 池的口径（2026-10-03） ───────────


def test_parse_cpuinfo_physical_cores_counts_unique_pairs() -> None:
    """同一物理核的 HT sibling 共享 `(physical id, core id)` ⇒ **唯一对**数才是物理核数。"""
    text = (
        "processor\t: 0\nphysical id\t: 0\ncore id\t\t: 1\n\n"
        "processor\t: 1\nphysical id\t: 0\ncore id\t\t: 1\n\n"  # sibling：同核
        "processor\t: 2\nphysical id\t: 0\ncore id\t\t: 2\n"
    )
    assert pu.parse_cpuinfo_physical_cores(text) == 2

    # 跨 socket：physical id 不同、core id 相同 ⇒ 仍是两个物理核（键是「对」不是单个 id）
    two_sockets = (
        "processor\t: 0\nphysical id\t: 0\ncore id\t\t: 0\n\n"
        "processor\t: 1\nphysical id\t: 1\ncore id\t\t: 0\n"
    )
    assert pu.parse_cpuinfo_physical_cores(two_sockets) == 2

    # 缺 physical id / core id（部分 ARM 镜像）⇒ None（拿不到事实，不是 1、不是 0）
    assert pu.parse_cpuinfo_physical_cores("processor\t: 0\nmodel name\t: ARMv8\n") is None
    assert pu.parse_cpuinfo_physical_cores("") is None


def test_host_physical_cores_parses_cpuinfo_on_linux(monkeypatch: pytest.MonkeyPatch) -> None:
    """Linux 分支 = 读 `/proc/cpuinfo` 的唯一对数；读不到 ⇒ None（不假装 1）。"""
    _set(monkeypatch, pu.sys, platform="linux")
    _fake_fs(
        {pu._PROC_CPUINFO: "processor : 0\nphysical id : 0\ncore id : 3\n"},
        monkeypatch,
    )
    assert pu.host_physical_cores() == 1
    _fake_fs({}, monkeypatch)
    assert pu.host_physical_cores() is None


def test_physical_cores_takes_the_smallest_of_physical_quota_affinity(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """三来源取**小值**：容器里配额/掩码是硬约束，物理核探测也要被它们夹住。"""
    _cores(monkeypatch, host_physical=lambda: 8)
    _cores(monkeypatch, cgroup_quota=lambda: 4)
    _cores(monkeypatch, affinity=lambda: 12)
    assert pu.physical_cores() == 4

    # 裸机（无 cgroup / 无亲和掩码）⇒ 就是物理核数（本机 8，**不是**逻辑核 16）
    _cores(monkeypatch, cgroup_quota=lambda: None)
    _cores(monkeypatch, affinity=lambda: None)
    assert pu.physical_cores() == 8


def test_physical_cores_falls_back_to_logical_when_detection_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """物理探测失败 ∧ 无 cgroup ∧ 无亲和掩码 ⇒ 回落 `os.cpu_count()`（最后一档兜底）。"""
    _cores(monkeypatch, host_physical=lambda: None)
    _cores(monkeypatch, cgroup_quota=lambda: None)
    _cores(monkeypatch, affinity=lambda: None)
    _cores(monkeypatch, cpu_count=lambda: 16)
    assert pu.physical_cores() == 16


def test_physical_cores_never_zero(monkeypatch: pytest.MonkeyPatch) -> None:
    """坏读数不得算出 0（零并发会当场卡死）。"""
    _cores(monkeypatch, host_physical=lambda: 0)
    _cores(monkeypatch, cgroup_quota=lambda: None)
    _cores(monkeypatch, affinity=lambda: None)
    _cores(monkeypatch, cpu_count=lambda: None)
    assert pu.physical_cores() == 1


# ------------------------------------------------ pytest 门禁 worker 数口径（2026-11-27）


def test_pytest_workers_is_one_and_a_half_physical_cores(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """默认 = 1.5 × 物理核（本套件 wait-bound，实测 8 核机器上 12 比 8 快 13%~26%）。"""
    _cores(monkeypatch, physical_cores=lambda: 8)
    _cores(monkeypatch, effective_cores=lambda: 16)
    assert pu.pytest_workers() == 12
    _cores(monkeypatch, physical_cores=lambda: 4)
    assert pu.pytest_workers() == 6


def test_pytest_workers_never_exceeds_logical_cores(monkeypatch: pytest.MonkeyPatch) -> None:
    """无超线程（physical == logical）⇒ 停在物理核数，不制造超订；容器配额同样算硬上界。"""
    _cores(monkeypatch, physical_cores=lambda: 8)
    _cores(monkeypatch, effective_cores=lambda: 8)
    assert pu.pytest_workers() == 8
    _cores(monkeypatch, effective_cores=lambda: 6)  # cgroup 配额 / 亲和掩码夹取
    assert pu.pytest_workers() == 6
    # 2 核机器：1.5×2 = 3，但 logical 只有 2 ⇒ 2（不能靠 "半个核" 凭空变出并行度）。
    _cores(monkeypatch, physical_cores=lambda: 2)
    _cores(monkeypatch, effective_cores=lambda: 2)
    assert pu.pytest_workers() == 2


def test_pytest_workers_never_zero(monkeypatch: pytest.MonkeyPatch) -> None:
    """坏读数不得算出 0（零 worker 会让门禁当场卡死）；单核机器至少 1。"""
    _cores(monkeypatch, physical_cores=lambda: 0)
    _cores(monkeypatch, effective_cores=lambda: 0)
    assert pu.pytest_workers() == 1


# ------------------------------------------------ 内存闸：worker 数再按提交余量封顶（门禁）


def test_memory_budget_workers_keeps_every_core_when_there_is_room() -> None:
    """余量充足（默认路径）⇒ 一个 worker 都不减 —— 门禁时钟一点不变。"""
    assert pu.memory_budget_workers(8, 16 * 1024**3) == 8
    assert pu.memory_budget_workers(32, 64 * 1024**3) == 32
    # 恰好装得下也算充足（8 × 1GB + 1GB 预留 = 9GB）。
    assert pu.memory_budget_workers(8, 9 * 1024**3) == 8


def test_memory_budget_workers_shrinks_when_commit_headroom_is_tight() -> None:
    """余量不够 ⇒ 只开装得下的数量（2026-11-20：两个开发环境同时跑会顶穿页文件）。

    5.5GB − 1GB 预留 = 4.5GB ⇒ 每 worker 1GB ⇒ 4（而不是 8）。"""
    assert pu.memory_budget_workers(8, 5_632 * 1024**2) == 4
    assert pu.memory_budget_workers(16, 4 * 1024**3) == 3


def test_memory_budget_workers_fails_open_and_never_zero() -> None:
    """探测不到 ⇒ 维持核数（诚实未知，不猜）；兜底至少 1 个（零并发会当场卡死）。"""
    assert pu.memory_budget_workers(8, None) == 8
    assert pu.memory_budget_workers(8, 0) == 1
    assert pu.memory_budget_workers(8, 100) == 1  # 余量小于预留
    assert pu.memory_budget_workers(8, 8 * 1024**3, per_worker_mb=0) == 8  # 预算无意义 ⇒ 不闸


def test_available_commit_bytes_is_a_positive_number_or_honest_none() -> None:
    """探针只能两选一：给个正数，或者诚实说不知（macOS）；不得给 0/负数当真值。"""
    got = pu.available_commit_bytes()
    assert got is None or got > 0


def test_physical_cores_is_at_most_effective_cores() -> None:
    """不变量：物理核数 ≤ 逻辑核数 —— 门禁的 worker 不会比运行时槽位口径还宽。

    真实机上逻辑核数（含 HT）≥ 物理核数，两边又都受配额/掩码夹取 ⇒ 成立。
    """
    assert 1 <= pu.physical_cores() <= pu.effective_cores()
