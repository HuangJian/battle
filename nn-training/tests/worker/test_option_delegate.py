"""`--option-delegate` 诊断臂的接线回归（§2026-12-03-option-target-kind-bypass / §2026-12-03-hunt-pure-delegate）。

训练侧（Python）对这只开关只做一件事：**opt-in 透传**——打开时本机 argv 追加
`--option-delegate`、远端 URL 追加 `optionDelegate=1`；缺省关，其它参数逐字节不变。
`targetKind=none` 的实际强制在 TS 执行器里（见本文件最后两条跨语言契约钉）。

⚠ 语义澄清（与「不波及 IB/HOLD」的直觉相反）：`--option-delegate` 是**全委托**
诊断臂——它把除 BREAK 外所有槽的 targetKind 压成 none（IB/HOLD 也含）；生产默认
（不开此臂）只把 HUNT 改成纯委托，IB/HOLD 的 anchor/enemy 原样保留。
"""

from __future__ import annotations

import re
from pathlib import Path

from common import task_client
from worker.eval_local import EvalGameSpec, eval_argv

REPO = Path(__file__).resolve().parents[3]


def _spec(tmp_path: Path, *, option_delegate: bool = False) -> EvalGameSpec:
    w = tmp_path / "w.json"
    w.write_text("{}", encoding="utf-8")
    return EvalGameSpec(
        bun="bun",
        weights_snapshot=str(w),
        stage=0,
        seed=1,
        out_dir=tmp_path / "out",
        max_ticks=100,
        difficulty="hard",
        timeout_sec=5.0,
        wver="deadbeefdeadbeef",
        policy="hier-option",
        option_delegate=option_delegate,
    )


def _fetch_spec(*, option_delegate: bool = False) -> task_client.FetchTaskSpec:
    return task_client.FetchTaskSpec(
        url="http://node:1",
        auth_key="k",
        iter_id="it1",
        wver="w",
        stage=2000,
        seed=7,
        max_ticks=100,
        difficulty="hard",
        timeout=1.0,
        option_delegate=option_delegate,
    )


def test_eval_argv_flag_is_opt_in_and_isolated(tmp_path: Path) -> None:
    """打开只是在命令尾追加一个 flag；缺省命令逐字节不变。"""
    off = eval_argv(_spec(tmp_path))
    on = eval_argv(_spec(tmp_path, option_delegate=True))
    assert set(on) >= {"--option-delegate"}
    assert set(off).isdisjoint({"--option-delegate"})
    assert on[: len(off)] == off
    assert on[len(off):] == ["--option-delegate"]


def test_remote_url_param_is_opt_in() -> None:
    """远端只在打开时收 `optionDelegate=1`；缺省 URL 无此键。"""
    off = task_client.task_params(_fetch_spec())
    on = task_client.task_params(_fetch_spec(option_delegate=True))
    assert off.get("optionDelegate") is None
    assert on["optionDelegate"] == "1"


def test_spec_default_is_off(tmp_path: Path) -> None:
    """两侧 spec 缺省都关：不显式打开 = 历史行为。"""
    assert _fetch_spec().option_delegate is False
    assert _spec(tmp_path).option_delegate is False


def test_executor_forces_none_for_non_break_slots() -> None:
    """跨语言契约：`optionDelegate` ⇒ 非 BREAK 槽 `targetKind='none'`（BREAK 例外）。"""
    src = (REPO / "src" / "nn" / "hier-option-executor.ts").read_text(encoding="utf-8")
    pat = re.compile(
        r"optionDelegate\s*&&\s*slot\s*!==\s*BREAK_SLOT\)\s*cmd\.targetKind\s*=\s*'none'"
    )
    assert pat.search(src) is not None, "执行器的全委托强制行被改动/删除"


def test_hunt_is_pure_delegate_by_default() -> None:
    """生产默认：HUNT 不再注入目标 ⇒ options.ts 里 `targetKind='powerup'` 零出现，
    `'enemy'` 只剩 BREAK 与 INTERCEPT_BASE 两处（IB/HOLD 未被纯委托化）。"""
    src = (REPO / "src" / "ai" / "intent" / "options.ts").read_text(encoding="utf-8")
    code = re.sub(r"//[^\n]*", "", src)  # 去行注释：HUNT 注释里引用了旧写法，不算代码
    assert re.search(r"targetKind\s*=\s*'powerup'", code) is None
    assert len(re.findall(r"targetKind\s*=\s*'enemy'", code)) == 2
