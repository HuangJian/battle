"""option 承诺时长（`--replan-ticks`）透传契约（2026-12-03）。

背景：plan §4.10 拍板 commit=120/240/360 拍，但 `hier-option-executor.ts:150`
把 `replanEvery` 恒设为 30，且 eval 链路（本机 / 节点 / 课程 spec）从没把它当变量
⇒ 「承诺粒度」一次都没被测量过。本文件钉住三件事，任何一条漏了都会让整批读数
静默变成 30 拍：

  ① 本机 argv 只在非 0 时拼 `--replan-ticks`（缺省命令逐字节不变）；
  ② 任务键带 `:rp<n>` 后缀（否则节点 resultCache 把 120 拍的行当 30 拍返回）；
  ③ eval 能力门对旧 agent fail-closed（旧 agent 不认该参数、会静默跑 30）。
"""

from __future__ import annotations

import types
from pathlib import Path

from common.task_key import TaskKeySpec, task_key
from trainer.eval_dispatch import capability_skip
from worker.eval_local import EvalGameSpec, eval_argv


def _spec(tmp: Path, replan_ticks: int = 0) -> EvalGameSpec:
    w = tmp / "w.json"
    w.write_text("{}", encoding="utf-8")
    return EvalGameSpec(
        bun="bun",
        weights_snapshot=str(w),
        stage=0,
        seed=1,
        out_dir=tmp / "out",
        max_ticks=100,
        difficulty="hard",
        timeout_sec=5.0,
        wver="deadbeefdeadbeef",
        policy="hier-option",
        replan_ticks=replan_ticks,
    )


def test_argv_omits_flag_by_default(tmp_path: Path) -> None:
    """缺省 0 = 执行器默认 30 ⇒ argv 里不该出现该旗标（旧命令逐字节不变）。"""
    assert "--replan-ticks" not in eval_argv(_spec(tmp_path))


def test_argv_passes_flag_when_set(tmp_path: Path) -> None:
    """非 0 ⇒ 拼 `--replan-ticks <n>`，且值原样（不是布尔/开关形式）。"""
    cmd = eval_argv(_spec(tmp_path, replan_ticks=240))
    assert cmd[cmd.index("--replan-ticks") + 1] == "240"


def test_task_key_suffix() -> None:
    """`:rp<n>` 只非空时进键（旧键逐字节不变）；不同承诺 = 不同局。"""
    k_old = task_key(TaskKeySpec(iter_id="i", mode="eval", kind="eval", stage=0, seed=1))
    k_30 = task_key(
        TaskKeySpec(iter_id="i", mode="eval", kind="eval", stage=0, seed=1, replan_ticks="30")
    )
    k_120 = task_key(
        TaskKeySpec(iter_id="i", mode="eval", kind="eval", stage=0, seed=1, replan_ticks="120")
    )
    assert k_old.endswith(":0:1")
    assert k_30.endswith(":rp30")
    assert k_120.endswith(":rp120")
    assert k_30 != k_120


def test_eval_capability_gate_fails_closed() -> None:
    """旧 agent 不认 replanTicks ⇒ 必须整台跳过（静默跑 30 比不派更坏）。"""
    ping_new = {"evalSupport": True, "evalReplanSupport": True}
    ping_old = {"evalSupport": True}
    args = types.SimpleNamespace(replan_ticks=120)

    assert capability_skip(args, ping_new, "a1", need_sj=False) is None
    why = capability_skip(args, ping_old, "a2", need_sj=False)
    assert why is not None and "evalReplanSupport" in why

    # 缺省 0 ⇒ 旧 agent 照旧可用（不得因新门把老批次挡住）。
    bare = types.SimpleNamespace(replan_ticks=0)
    assert capability_skip(bare, ping_old, "a3", need_sj=False) is None
