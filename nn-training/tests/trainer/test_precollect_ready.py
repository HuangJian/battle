"""R2c-3：预采让位判据（`trainer/rollout_phase.precollect_ready`）。

为什么单独立一组用例：这是「长等待真让位」三处里**唯一已装**的一处，而它的正确性全靠
两条性质，两条都不是「看起来对」能保证的：

1. **非阻塞** —— 调度器问它一次就必须立刻有答案（真阻塞的话，让位点反而成了卡点；
   预采的等待窗口在旧实现里能轮询到 1 小时）；
2. **与步骤内部循环同源** —— `join_precollect_child` 改成调同一个判据，所以不可能出现
   「调度器说可以开训、步骤进去还在轮询」这种极难排查的分叉。

`completed_pairs`（只读盘）与 `precollect_snapshot_wver` 在这里被替换成常量，于是用例
既不碰真 traj 目录，也不依赖真权重文件。
"""

from __future__ import annotations

import subprocess
import sys
import time
import types
from pathlib import Path
from typing import cast

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import pytest

import common.distribution
import trainer.rollout_phase as rp


def _set(monkeypatch, target, **over) -> None:
    """按名批量换模块属性（P0-8 第一百零九刀）。

    本文件的 patch 面全是公开注入点（配置读 / 指纹 / 完成集 / 假时钟）。
    """
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


class _Child:
    """`subprocess.Popen` 的最小替身：只需要 `poll()` / `returncode`。"""

    def __init__(self, code: int | None) -> None:
        self._code = code

    def poll(self) -> int | None:
        return self._code

    @property
    def returncode(self) -> int | None:
        return self._code

    def terminate(self) -> None:  # join 的就绪/超时分支会调它
        self._code = -15

    def wait(self, timeout: float | None = None) -> int | None:
        return self._code

    def kill(self) -> None:
        self._code = -9


def _as_popen(child: _Child) -> subprocess.Popen[bytes]:
    """替身 → 声明的签名（生产代码只调 `poll`/`returncode`/`terminate`/`wait`/`kill`）。"""
    return cast("subprocess.Popen[bytes]", child)


@pytest.fixture(autouse=True)
def _fake_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """把「盘上事实」钉成常量：半波阈值 = 4（`streamWaveGames=8`）。"""

    _set(monkeypatch, common.distribution, load_dist_config=lambda: {"policy": {"streamWaveGames": 8}})
    _set(monkeypatch, common.distribution, weights_fingerprint=lambda _p: "w0")
    _set(monkeypatch, rp, precollect_snapshot_wver=lambda _p, _it: "w0-extra")


def test_min_wave_is_half_the_stream_wave() -> None:
    assert rp.precollect_min_wave() == 4  # max(4, 8 // 2)


def _args(tmp_path: Path) -> types.SimpleNamespace:
    return types.SimpleNamespace(out=tmp_path / "weights.json")


def _shards(n: int) -> set[tuple[int, int]]:
    return {(1, i) for i in range(n)}


def test_no_child_is_never_a_wait(tmp_path: Path) -> None:
    """句柄为空 = 本轮没有预采这件事：不构成等待（否则会凭空卡住一条腿）。"""
    assert rp.precollect_ready(None, tmp_path, 3, _args(tmp_path)) is True


def test_alive_child_below_min_wave_is_not_ready(tmp_path: Path, monkeypatch) -> None:
    _set(monkeypatch, rp, completed_pairs=lambda *a, **kw: _shards(3))
    assert rp.precollect_ready(_as_popen(_Child(None)), tmp_path, 3, _args(tmp_path)) is False


def test_alive_child_at_min_wave_is_ready(tmp_path: Path, monkeypatch) -> None:
    """半波即开训（不必等子进程退出）——与 join 循环的「proceeding before exit」同口径。"""
    _set(monkeypatch, rp, completed_pairs=lambda *a, **kw: _shards(4))
    assert rp.precollect_ready(_as_popen(_Child(None)), tmp_path, 3, _args(tmp_path)) is True


def test_exited_child_is_ready_even_with_zero_shards(tmp_path: Path, monkeypatch) -> None:
    """子进程已退出 = 不会再有产出：立刻判就绪（步骤进去也只是读盘 + 打日志）。"""
    _set(monkeypatch, rp, completed_pairs=lambda *a, **kw: set())
    assert rp.precollect_ready(_as_popen(_Child(0)), tmp_path, 3, _args(tmp_path)) is True


def test_predicate_is_non_blocking(tmp_path: Path, monkeypatch) -> None:
    """★ 让位判据必须**立刻**回答：未就绪时也不能自己在那里轮询。

    判据是**读盘次数**，不是耗时（2026-11-15）：轮询实现在这里会连续读盘 N 次，而「问一句
    就回答」只读一次。`elapsed < 0.5s` 那种写法在并行门禁满载时会红，红的理由却与代码无关。
    """
    reads: list[int] = []

    def _count_once(*a, **kw):
        reads.append(1)
        return set()

    _set(monkeypatch, rp, completed_pairs=_count_once)
    assert rp.precollect_ready(_as_popen(_Child(None)), tmp_path, 3, _args(tmp_path)) is False
    assert len(reads) == 1, f"让位判据读盘 {len(reads)} 次 ⇒ 它在自己轮询（契约是问一句就答）"


def test_join_terminates_ready_child_before_parent_takeover(
    tmp_path: Path, monkeypatch
) -> None:
    """同源证据：就绪后当场收掉子进程再返回，避免父子同轮共用 traj/w{idx}。"""
    _set(monkeypatch, rp, completed_pairs=lambda *a, **kw: _shards(5))
    # 判据是「一格都没睡」，不是耗时（2026-11-15）：就绪后若还在按拍轮询，必然走到 `sleep(2)`。
    _set(
        monkeypatch,
        rp.time,
        sleep=lambda *_a, **_k: pytest.fail("就绪后还在按拍等 —— 当场收兵"),
    )
    child = _Child(None)
    assert rp.join_precollect_child(_as_popen(child), tmp_path, 3, _args(tmp_path)) is None
    assert child.poll() == -15  # 就绪开训前先 terminate，防止父子同写


class _StubbornChild(_Child):
    """terminate 不退的子进程：钉住 kill 兜底。"""

    def terminate(self) -> None:
        pass

    def wait(self, timeout: float | None = None) -> int | None:
        if self._code is None:
            raise subprocess.TimeoutExpired("precollect", timeout or 0.0)
        return self._code


def test_join_kills_child_that_ignores_terminate(tmp_path: Path, monkeypatch) -> None:
    _set(monkeypatch, rp, completed_pairs=lambda *a, **kw: _shards(5))
    child = _StubbornChild(None)
    assert rp.join_precollect_child(_as_popen(child), tmp_path, 3, _args(tmp_path)) is None
    assert child.poll() == -9


def test_join_timeout_still_terminates(tmp_path: Path, monkeypatch) -> None:
    """兜底语义不变：一直不就绪（时钟推过 1 小时）⇒ terminate + 回合自己采。"""
    _set(monkeypatch, rp, completed_pairs=lambda *a, **kw: set())
    clock = {"t": 0.0}
    _set(monkeypatch, rp.time, time=lambda: clock["t"])
    _set(monkeypatch, rp.time, sleep=lambda s: clock.__setitem__("t", clock["t"] + s))
    child = _Child(None)
    assert rp.join_precollect_child(_as_popen(child), tmp_path, 3, _args(tmp_path)) is None
    assert child.poll() == -15  # 超时 terminate


def test_join_terminates_after_no_progress_window(tmp_path: Path, monkeypatch) -> None:
    """活着但零产出的预采子进程不能把整轮开训拖满 1 小时。

    旧实现只有总超时 3600s；一个卡死的子进程（进程在、shard 不落）会让主进程
    每 2s 读一次盘、白等一小时，然后才回退自己采。新判据：连续
    `PRECOLLECT_STALL_SEC` 没有**新增** shard 就 terminate + 回退。
    """
    _set(monkeypatch, rp, PRECOLLECT_STALL_SEC=60.0)
    _set(monkeypatch, rp, completed_pairs=lambda *a, **kw: set())
    clock = {"t": 0.0}
    _set(monkeypatch, rp.time, time=lambda: clock["t"])
    _set(monkeypatch, rp.time, sleep=lambda s: clock.__setitem__("t", clock["t"] + s))
    child = _Child(None)
    assert rp.join_precollect_child(_as_popen(child), tmp_path, 3, _args(tmp_path)) is None
    assert child.poll() == -15
    # 60s 停滞窗就退，不是旧的总超时 3600s
    assert 60.0 <= clock["t"] < 3600.0, f"停滞判据没有生效（时钟 {clock['t']}s）"
