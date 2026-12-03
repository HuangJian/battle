"""生效规格指纹 / target-mode fail-closed 的 Python 侧契约（P-A，2026-12-03）。

TS 是唯一实现（`tools/sim/eval-spec.ts`）；Python **不重算**指纹，只做两件事：
  ① 本机 argv 对 option 线**恒拼** `--target-mode`（nearest 也拼）——导出器已 fail-closed，
     缺省会直接 exit 2；
  ② 逐局行透传导出器写的 `targetMode` / `specFingerprint`，聚合侧才有拒收跨口径的依据。
"""

from __future__ import annotations

from pathlib import Path

from worker.eval_local import EvalGameSpec, eval_argv
from worker.eval_rows import eval_row


def _spec(tmp: Path, *, policy: str = "hier-option", target_mode: str = "") -> EvalGameSpec:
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
        policy=policy,
        target_mode=target_mode,
    )


def _flag_value(cmd: list[str], flag: str) -> str:
    return cmd[cmd.index(flag) + 1]


def test_option_line_argv_always_passes_target_mode(tmp_path: Path) -> None:
    """nearest 也必须显式拼：导出器不许落回缺省（事故根因）。"""
    assert _flag_value(eval_argv(_spec(tmp_path)), "--target-mode") == "nearest"
    assert (
        _flag_value(eval_argv(_spec(tmp_path, target_mode="defense")), "--target-mode")
        == "defense"
    )


def test_non_option_policy_keeps_old_argv(tmp_path: Path) -> None:
    """非 option 线不消费该旋钮 ⇒ 命令逐字节不变。"""
    assert "--target-mode" not in eval_argv(_spec(tmp_path, policy="nn"))


def test_eval_row_passes_spec_identity() -> None:
    """行必须自证口径：targetMode（含 nearest）+ specFingerprint 原样透传。"""
    row = eval_row(
        {"specFingerprint": "policy=hier-option;tm=nearest", "targetMode": "nearest"},
        it=3,
        key16="ab" * 8,
        task=(2000, 7),
        node="local",
    )
    assert row["specFingerprint"] == "policy=hier-option;tm=nearest"
    assert row["targetMode"] == "nearest"


def test_eval_row_omits_keys_for_legacy_manifest() -> None:
    """旧报告没有这两个键 ⇒ 行里也不写（与 v8–v14 的「缺键 = 无信号」同约）。"""
    row = eval_row({}, it=3, key16="ab" * 8, task=(2000, 7), node="local")
    assert "specFingerprint" not in row
    assert "targetMode" not in row
