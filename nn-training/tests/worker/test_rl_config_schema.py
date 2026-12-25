"""`worker/rl_config_schema.py` 契约（plan/rl-config-cleanup.plan.md §3.4、E8）。

四条要钉住的性质：
  · **只告警不拒**：未知 / 已退役键只出现在返回列表里，绝不抛（未知键 ≠ 训练起不来）；
  · **已退役比未知更具体**：`rl.stream` 这类给的是「已退役 + 原因」，不是泛泛的「未知键」；
  · **自由形状段不下钻**：`nodes` / `courses` / `rl.remote_hubs` / `rl.intent` / `rl.goal`
    是每课/每节点/每模式自定的，键名不在白名单里也**不算**未知；
  · **接线**：`run_rl` 启动时真的把告警打进日志（E8 的「塞假键 ⇒ 启动日志出现告警」）。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

import worker.rl_config_schema as S

NN_ROOT = Path(__file__).resolve().parents[2]


def _clean_cfg() -> dict:
    """今天（清洗后）真机 rl-config 的形状——应零告警。"""
    return {
        "version": 1,
        "policy": {"taskTimeoutSec": 900, "queueWindowSec": 1800, "streamKlCap": 0.18},
        "nodes": [{"id": "self", "url": "http://127.0.0.1:8443", "authKey": "k"}],
        "rl": {
            "hub_port": 8787,
            "agent_port": 8443,
            "mb": 512,
            "workers": 8,
            "remote_token": "t",
            "remote_hubs": {"x1-rebirth": "http://u"},
            "rollout_src": "local",
        },
        "courses": {"x20-dodge-l2a": {"rollout_src": "run", "run_iters": -1}},
    }


def test_clean_config_has_no_warnings() -> None:
    assert S.check_rl_config(_clean_cfg()) == []


def test_retired_keys_are_flagged_with_a_reason() -> None:
    """已退役键给「已退役 + 原因」，而不是泛泛的未知——这是 §3.1 那些删除的可回归钉子。"""
    cfg = {
        "intent_rl": {"iters": 0},
        "policy": {
            "upgradeBranch": "",
            "minDiskFreeMB": 2048,
            "streamKlCapIntent": 0.5,
            "streamWaveGamesIntent": 200,
        },
        "rl": {
            "stream": 0,
            "double_buffer": 0,
            "precollect_early": 0,
            "gate_halt_mode": "notify",
            # 2026-10-12：est 退场成盘上派生量 ⇒ rl 段填它不生效（只告警不拒）。
            "est_samples_per_game": 147,
            # 2026-11-30：零消费者的死键（真开关 = `corpus_fmt_mode` + 课程 `corpus_fmt`）。
            "corpus_fmt": "replay",
        },
    }
    out = " | ".join(S.check_rl_config(cfg))
    for dotted in (
        "intent_rl",
        "policy.upgradeBranch",
        "policy.minDiskFreeMB",
        "policy.streamKlCapIntent",
        "policy.streamWaveGamesIntent",
        "rl.stream",
        "rl.double_buffer",
        "rl.precollect_early",
        # 2026-10-01：门禁停机模式升平台级（tmp/gate-halt.json）——课程级/rl 键都不再被读。
        "rl.gate_halt_mode",
        # 2026-10-12：局均 samples 改由盘上历史派生（首轮无历史 = 无估计 ⇒ 不猜）。
        "rl.est_samples_per_game",
        "rl.corpus_fmt",
    ):
        assert dotted in out, f"{dotted} 未被点出"
    assert out.count("已退役") == len(S.retired_keys())


def test_unknown_keys_warn_but_never_raise() -> None:
    cfg = {"policy": {"taskTmeoutSec": 1}, "rl": {"mb_": 1}, "mystery": {"x": 1}}
    out = S.check_rl_config(cfg)
    assert any("policy.taskTmeoutSec" in line for line in out)
    assert any("rl.mb_" in line for line in out)
    assert any("mystery" in line for line in out)


def test_wire_diet_is_a_first_class_rl_knob() -> None:
    """`rl.wire_diet` 已登记白名单 —— 它是「全部启用」（2026-10-14 用户令）的**回退旋钮**。

    没登记的话写 `rl.wire_diet: 0` 会被当未知键只告警（能用但看着像写错），而回退那天正是
    最不该猜测的时刻。
    """
    assert "wire_diet" in S.allowed_keys("rl")
    assert S.check_rl_config({"rl": {"wire_diet": 0}}) == []


def test_dev_code_sync_is_a_first_class_rl_knob() -> None:
    """`rl.dev_code_sync` 已登记白名单 —— 它是 `POST /v1/code` 的显式开关。"""
    assert S.allowed_keys("rl") >= {"dev_code_sync"}
    assert S.check_rl_config({"rl": {"dev_code_sync": True}}) == []


def test_freeform_sections_are_not_drilled() -> None:
    cfg = {
        "nodes": [{"id": "a", "authKey": "k", "whatever_field": 1}],
        "courses": {"c": {"any_course_knob": 1}},
        "rl": {"remote_hubs": {"whatever": "u"}, "intent": {"nested": 1}, "goal": {"nested": 2}},
    }
    assert S.check_rl_config(cfg) == []


@pytest.mark.parametrize("cfg", [{}, {"version": 1}])
def test_empty_or_shape_broken_input_is_silent(cfg: dict) -> None:
    assert S.check_rl_config(cfg) == []


def test_schema_data_is_self_consistent() -> None:
    """退役键不得同时出现在该段白名单里（否则一会告警一会放行）。"""
    retired = S.retired_keys()
    assert retired, "白名单数据没加载到（rl_config.schema.json 缺失？）"
    for dotted in retired:
        parts = dotted.split(".", 1)
        if len(parts) == 2:
            assert parts[1] not in S.allowed_keys(parts[0]), f"{dotted} 同时在退役表与白名单里"


def test_retired_reason_is_non_empty() -> None:
    assert all(reason.strip() for reason in S.retired_keys().values())


# ------------------------------------------------------------------ 接线（E8）

#: 子进程 oracle（手法同 `tests/trainer/test_serve_wiring.py::_ORACLE`）：跑真 `run_rl.main()`，
#: 用 `--echo-config` 让它在 dump 后早退——否则会一路跑进训练链（导 torch + 读权重）。
_ORACLE = """
import sys
sys.argv = ["trainer/run_rl.py", "--course", sys.argv[1], "--echo-config"]
import worker.config as cfg
cfg.echo_config = lambda *a, **k: print("ECHO-REACHED")
from trainer import run_rl
run_rl.main()
"""


def test_run_rl_logs_the_advisory_and_still_starts(tmp_path: Path) -> None:
    """**接线钉子**：假键 ⇒ 启动日志里真的有告警行，且**照常起训**（只告警不拒）。

    为什么必须有这条（2026-09-26 评审）：单测只钉住 `check_rl_config` 纯函数 ⇒ 谁把
    `trainer/run_rl.py` 里那三行「读配置 → 打告警」挪掉都无人报警——而「静默沉睡」正是本案要防的形态。
    """
    fixture = tmp_path / "rl-config.fixture.json"
    fixture.write_text(
        json.dumps(
            {"version": 1, "bogus_top": {}, "rl": {"typo_key": 1, "stream": 0}},
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    # zh-CN Windows 默认 GBK：oracle stdout 含非 ASCII ⇒ 显式 UTF-8（同 serve_wiring 的教训）。
    env = {**os.environ, "PYTHONUTF8": "1", "BCITY_RL_CONFIG": str(fixture)}
    proc = subprocess.run(
        [sys.executable, "-c", _ORACLE, "c4-dodge"],
        cwd=str(NN_ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=300,
        env=env,
    )
    out = proc.stdout or ""
    assert "ECHO-REACHED" in out, (
        f"oracle 没走到 echo_config（与告警无关的链坏了）：{(proc.stderr or '').strip()[-300:]}"
    )
    assert "rl-config 告警：bogus_top" in out, f"未知顶层段没被点出：{out[-500:]}"
    assert "rl.typo_key" in out, f"未知键没被点出：{out[-500:]}"
    assert "rl.stream（已退役）" in out, f"已退役键没被点出：{out[-500:]}"


def test_rl_corpus_fmt_is_retired_with_a_reason() -> None:
    """`rl.corpus_fmt` 是死键（2026-11-30 核实）：真开关是 `rl.corpus_fmt_mode`。

    现场：排查 `hier-option-5.it209` 卡死时先怀疑了它（值写着 replay），读代码才发现
    worker/ / trainer/ / dashboard/ 里**没有**任何 `rl.get("corpus_fmt")` 读点——
    语料形态只由「控制台三档 `corpus_fmt_mode`」+「课程文件 `corpus_fmt` 字段」决定。
    留在白名单里等于给运维一个假旋钮（能改、看着生效、其实零读点）。
    """
    retired = S.retired_keys()
    assert retired.get("rl.corpus_fmt")
    assert S.allowed_keys("rl").isdisjoint({"corpus_fmt"})
    # 写进配置 ⇒ 恰好一条告警（「已退役」比「未知键」更具体，且不会两条都报）
    assert len(S.check_rl_config({"rl": {"corpus_fmt": "replay"}})) == 1
