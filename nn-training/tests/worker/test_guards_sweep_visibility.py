"""`worker.loop_guards_sweep` 的孤儿波次清理：失败不致命，但**必须与「没东西可清」区分开**。

`_rotate_cleanup` 末尾那次 `sweep_failed_wave_dirs(...)` 原先写在 `except BaseException: pass`
里，两个后果叠在一起：

* `swept 0`（本轮确实没有可清的孤儿波次）与「清理器自己抛了」在日志里长得一模一样 ——
  而清理器的失败通常意味着**磁盘在涨**，那是几小时后才会以别的方式爆出来的事；
* `BaseException` 顺手吞掉 **Ctrl-C**：批量 rmtree 是本轮最慢的动作之一，按了中断却在下一轮
  接着跑，中断看起来「没生效」。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from tests.trainer.guard_fixtures import GuardHost
from worker import loop_guards_sweep


# P0-8 第一百五十八刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)





def _probe(tmp_path: Path) -> GuardHost:
    host = GuardHost(tmp_path, keep_iters=1)
    host.traj_dir = tmp_path / "run"
    host.traj_dir.mkdir()
    return host


def test_sweep_failure_is_reported_but_not_fatal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lines: list[str] = []

    def _explode(*a: Any, **k: Any) -> int:
        raise OSError("磁盘只读")

    _set(monkeypatch, loop_guards_sweep, sweep_failed_wave_dirs=_explode)
    # `log` 是模块级的（`from common.log import log`）：换掉它就能看到这一行到底有没有打。
    _set(monkeypatch, loop_guards_sweep, log=lines.append)
    _probe(tmp_path).sweep._rotate_cleanup(it=5)  # 不抛即契约

    joined = "\n".join(lines)
    assert "workdir-sweep it5 skipped" in joined, f"失败必须有自己的一行，实际：{lines!r}"
    assert "OSError" in joined, "成因要带上：『清理器炸了』与『没有可清的』不是一回事"
    assert "磁盘只读" in joined


def test_keyboard_interrupt_is_not_swallowed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """收窄到 `Exception`：Ctrl-C 必须穿出去（批量 rmtree 期间按的「中断」不能在下一轮复活）。"""

    def _interrupted(*a: Any, **k: Any) -> int:
        raise KeyboardInterrupt

    _set(monkeypatch, loop_guards_sweep, sweep_failed_wave_dirs=_interrupted)
    _set(monkeypatch, loop_guards_sweep, log=lambda _m: None)
    with pytest.raises(KeyboardInterrupt):
        _probe(tmp_path).sweep._rotate_cleanup(it=6)
