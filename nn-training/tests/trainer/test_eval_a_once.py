"""test_eval_a_once — 手动 evalA 必须与 in-loop eval **同一条派发路**（2026-09-22 用户指令）。

缺口：`trainer/eval_a_once.py` 曾自带一个「本机串行」循环 —— 400 局 × ~0.85s ≈ 340s
（实测 x20-noexplore it177 = 339.2s，账本 `nodes` 只有 `{"local-evalA": 400}`），
而 in-loop 同一份语料 50–64s（三台节点分摊）。手动 evalA 是**同一次评估的手动触发**：
语料 / 节点池 / 账本 schema 都必须与 in-loop 同源，否则指标表里两种行不可比。

本文件钉住：① 确实走 in-loop 派发器（不再自己跑局）；② summary 读回契约（含
「同 wver 已评完 → 按账本回填」那条 in-loop 没有的手动兜底）。
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

import pytest

from trainer import eval_a_once
from trainer.eval_dispatch import EvalDispatchSpec

ROOT = Path(__file__).resolve().parents[2]


# P0-8 第一百四十六刀：全文件唯一一处 `monkeypatch.setattr`。目标都是公开注入点
# （`sys.argv`、`common.distribution.load_dist_config`、`eval_dispatch.dispatch_eval_round`）。
def _set(monkeypatch, target, **over):
    """给一个模块装一组覆盖（本文件唯一一处 `monkeypatch.setattr`）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


def test_eval_a_once_dispatches_through_in_loop_dispatcher() -> None:
    """回归：手动 evalA 必须经 `trainer/eval_dispatch` 派到节点，不得自己串行跑局。

    源码级断言（同 test_eval_loot_fields.py 的接线口径）——它抓的正是那 339s 的根因：
    本地-only 的 `for stage, seed in todo: run_local_eval_game(...)`。
    """
    import ast

    src = (ROOT / "trainer" / "eval_a_once.py").read_text(encoding="utf-8")
    tree = ast.parse(src)
    # 判据是导入/调用关系（AST），不是源码里有没有那行字。
    imported = {
        alias.name
        for n in ast.walk(tree)
        if isinstance(n, ast.ImportFrom) and n.module == "trainer.eval_dispatch"
        for alias in n.names
    }
    assert imported >= {"dispatch_eval_round"}, "evalA 没走 in-loop 同一个派发口"
    called = {
        n.func.id
        for n in ast.walk(tree)
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)
    }
    assert called >= {"dispatch_eval_round"}
    # 不再直接调本地 runner（自己跑局 = 又把节点池甩掉了）
    names = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)}
    assert (called | names).isdisjoint({"run_local_eval_game"}), "evalA 又自己串行跑局（把节点池甩掉了）"
    # 本机份额来自 policy（与 in-loop 同一旋钮），不是脚本自造的并发数
    assert any(
        isinstance(n, ast.Constant) and n.value == "evalLocalSlots" for n in ast.walk(tree)
    ), "evalA 自造了并发数（份额要读 policy 的 evalLocalSlots）"
    # in-loop 的调用点也用同一模块（两边同源，不是各写一套）。
    # 2026-09-24（S4 第十七刀）：in-loop 派发链
    # 从 `trainer/loop_steps.py` 搬到 `trainer/loop_eval.py`。这里**在业务源码树（`trainer/` + `biz/`）里找**「谁从 eval_dispatch
    # 拿 `dispatch_eval_bg`」，而不是写死一个路径 —— 写死的那份会在搬文件时静默失效（本仓已撞过
    # 五次）；同时把「拿到这个名字的模块里必须住着 in-loop 那一簇」也钉住，免得将来搬到别处后
    # 这句断言退化成一个跟 in-loop 无关的模块在替它绿。
    # 2026-09-30（刀 4）：「谁从 eval_dispatch 拿 dispatch_eval_bg」是**跨两棵树**的问题
    # （`trainer/` 编排 + `biz/` 纯逻辑）——只扫 `trainer/` 会让这条判据随着搬家静默变瞎。
    from tests.helpers import source_scan

    holders = {
        p.stem: p
        for p in source_scan.logic_py_files(str(ROOT))
        if any(
            ln.strip().startswith("from trainer.eval_dispatch import")
            and "dispatch_eval_bg" in ln
            for ln in p.read_text(encoding="utf-8").splitlines()
        )
    }
    assert "loop_eval" in holders, sorted(holders)
    assert "dispatch_delayed_eval" in holders["loop_eval"].read_text(encoding="utf-8")


def _row(**kw) -> dict:
    base = {
        "event": "eval",
        "iter": 105,
        "wver": "a" * 16,
        "stage": 2000,
        "seed": 1,
        "node": "self",
        "win": 1,
        "cleared": 1,
        "outcome": "stage_clear",
    }
    base.update(kw)
    return base


def test_read_summary_returns_last_row_for_iter_and_wver(tmp_path: Path) -> None:
    """只认本 (iter, wver) 的 eval_summary，且取**最后一条**（重复触发以最新为准）。"""
    p = tmp_path / "eval_log.jsonl"
    rows = [
        {"event": "eval_summary", "iter": 105, "wver": "a" * 16, "games": 100, "sec": 60.0},
        _row(),  # 逐局行不该被当成 summary
        {"event": "eval_summary", "iter": 106, "wver": "a" * 16, "games": 100, "sec": 1.0},
        {"event": "eval_summary", "iter": 105, "wver": "b" * 16, "games": 100, "sec": 2.0},
        {"event": "eval_summary", "iter": 105, "wver": "a" * 16, "games": 100, "sec": 47.0},
    ]
    p.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
    got = eval_a_once._read_summary(p, "a" * 16, 105)
    assert got is not None and got["sec"] == 47.0
    missing_iter = eval_a_once._read_summary(p, "a" * 16, 999)
    assert missing_iter is None
    missing_file = eval_a_once._read_summary(tmp_path / "missing.jsonl", "a" * 16, 105)
    assert missing_file is None


def test_write_summary_for_wver_backfills_reused_readout(tmp_path: Path) -> None:
    """同 wver 已在别轮评完（派发器早退不写 summary）时，按账本回填本 iter 的读数。"""
    p = tmp_path / "eval_log.jsonl"
    rows = [
        _row(seed=1, node="self", win=1, cleared=1),
        _row(seed=2, node="mac", win=0, cleared=0, outcome="gameover"),
        _row(seed=3, node="self", win=1, cleared=1),
        # source 行 = B/C evalboard 写入，不得混进 A 层读数
        _row(seed=4, node="self", win=1, cleared=1, source="B"),
        # 别的 wver 不得混进
        _row(seed=5, wver="c" * 16, win=1, cleared=1),
    ]
    p.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")

    n = eval_a_once.write_summary_for_wver(p, "a" * 16, 177, time.time())
    assert n == 3

    got = eval_a_once._read_summary(p, "a" * 16, 177)
    assert got is not None
    assert got["games"] == 3 and got["wins"] == 2
    assert got["winRate"] == round(2 / 3, 4)
    assert got["nodes"] == {"mac": 1, "self": 2}
    assert got["reused_wver"] is True
    assert got["rolloutWinRate"] is None  # 手动补写没有 rollout 读数，不许编


def test_write_summary_for_wver_no_rows_returns_zero(tmp_path: Path) -> None:
    """账本里根本没有该 wver 的局 → 0（调用方据此响亮失败，不写空 summary）。"""
    p = tmp_path / "eval_log.jsonl"
    p.write_text(json.dumps(_row(wver="d" * 16)) + "\n", encoding="utf-8")
    written = eval_a_once.write_summary_for_wver(p, "a" * 16, 177, time.time())
    assert written == 0
    summary = eval_a_once._read_summary(p, "a" * 16, 177)
    assert summary is None


# ── it0 基线（`--baseline`；离线开课由控制台补派，2026-09-24） ─────────────────────
# 为什么钉：离线课「本机不跑训练」（`rollout_src:'run'`）⇒ 主循环的基线派发不在场上，
# 云机又恒不评 it<1 ⇒ 这一格只能由**手动 evalA 这条同路**补。缺口表现是静默的：控制台
# 的配对基线会退化成「第一条 eval 轮」（随 run 起点漂移）。


def _course_file(tmp_path: Path, out: Path, traj: Path) -> Path:
    """最小课程 jsonc（只喂 eval_a_once 真正读的键；`extra=forbid` ⇒ 键必须合法）。

    2026-09-25：`--baseline` 缺省取课程 bc ⇒ helper 自带 bc 文件（基线课程无 bc
    是 malformed，下游响亮拒，不静默拿 out 顶）。
    """
    bc = tmp_path / "bc.json"
    bc.write_text('{"w": "bc"}', encoding="utf-8")
    p = tmp_path / "t-baseline.jsonc"
    body = {
        "name": "t-baseline",
        "bc": str(bc).replace("\\", "/"),
        "out": str(out).replace("\\", "/"),
        "traj": str(traj).replace("\\", "/"),
        "eval_stages": "2000",
        "eval_games_per_stage": 2,
        "eval_every": 1,
    }
    p.write_text(json.dumps(body), encoding="utf-8")
    return p


def _ledger_rows(traj: Path) -> list[dict]:
    p = traj / "eval_log.jsonl"
    if not p.exists():
        return []
    return [json.loads(x) for x in p.read_text(encoding="utf-8").splitlines() if x.strip()]


def _run_main(monkeypatch: pytest.MonkeyPatch, argv: list[str]) -> int:
    _set(monkeypatch, sys, argv=["eval_a_once.py", *argv])
    return eval_a_once.main()


def test_main_baseline_defaults_ckpt_to_course_out(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`--baseline` 不给 `--ckpt` ⇒ 取课程 bc 起点冻结权重（2026-09-25 由 live `out`
    更正：out 每轮被覆盖，重启后补派曾把 it43/it51 读数写进 it0 槽），派发照旧走
    in-loop 那条路（baseline=True / iter=0），读数按账本回填。"""
    bc = tmp_path / "bc.json"
    bc.write_text('{"w": "bc"}', encoding="utf-8")
    out = tmp_path / "weights.json"
    out.write_text('{"w": 1}', encoding="utf-8")
    traj = tmp_path / "traj"
    course_p = _course_file_with_bc(tmp_path, bc=bc, out=out, traj=traj)

    import common.distribution
    from trainer import eval_dispatch

    seen: dict = {}

    def _fake_dispatch(spec):
        seen.update(
            rl_path=spec.rl_path,
            it_dir=Path(spec.traj_dir),
            it=spec.it,
            iter_id=spec.iter_id,
            baseline=spec.baseline,
            local_gate=spec.local_gate,
            local_fallback_only=spec.local_fallback_only,
        )
        # 落一条逐局行（与真派发器同册同 schema）——把 main 的读回/回填路径真的走一遍。
        fp = common.distribution.weights_fingerprint(spec.rl_path)[:16]
        with open(Path(spec.traj_dir).parent / "eval_log.jsonl", "a", encoding="utf-8") as f:
            f.write(
                json.dumps(
                    {
                        "event": "eval",
                        "iter": spec.it,
                        "wver": fp,
                        "stage": 2000,
                        "seed": 1,
                        "node": "test",
                        "win": 1,
                        "cleared": 1,
                        "outcome": "stage_clear",
                    }
                )
                + "\n"
            )

    _set(monkeypatch, common.distribution, load_dist_config=lambda: {})
    _set(monkeypatch, eval_dispatch, dispatch_eval_round=_fake_dispatch)

    rc = _run_main(monkeypatch, ["--course", str(course_p), "--iter", "0", "--baseline"])

    assert rc == 0
    assert seen["rl_path"] == str(bc)  # 起点冻结权重 = 课程 bc，不是 live out
    assert seen["it"] == 0 and seen["baseline"] is True
    assert seen["iter_id"] == "evalA.0"
    fp = common.distribution.weights_fingerprint(str(bc))[:16]
    summ = [r for r in _ledger_rows(traj) if r.get("event") == "eval_summary"]
    assert summ and summ[-1]["iter"] == 0 and summ[-1]["wver"] == fp


def test_main_baseline_skips_when_summary_landed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """bc 的 it0 summary 已落账 ⇒ 早退 0 且**不派发**（离线课「停课→重开」不重评）。"""
    out = tmp_path / "weights.json"
    out.write_text('{"w": 2}', encoding="utf-8")
    traj = tmp_path / "traj"
    traj.mkdir(parents=True, exist_ok=True)
    course_p = _course_file(tmp_path, out=out, traj=traj)

    import common.distribution
    from trainer import eval_dispatch

    fp = common.distribution.weights_fingerprint(str(tmp_path / "bc.json"))[:16]
    (traj / "eval_log.jsonl").write_text(
        json.dumps({"event": "eval_summary", "iter": 0, "wver": fp, "games": 2, "wins": 1}) + "\n",
        encoding="utf-8",
    )
    calls: list[str] = []
    _set(monkeypatch, common.distribution, load_dist_config=lambda: {})
    _set(monkeypatch, eval_dispatch, dispatch_eval_round=lambda *a, **k: calls.append("x"))

    assert _run_main(monkeypatch, ["--course", str(course_p), "--iter", "0", "--baseline"]) == 0
    assert calls == []


def test_main_requires_ckpt_without_baseline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """非 baseline 仍要显式权重路径（旧行为：缺了就响亮退 2，不猜）。"""
    out = tmp_path / "weights.json"
    out.write_text('{"w": 3}', encoding="utf-8")
    traj = tmp_path / "traj"
    course_p = _course_file(tmp_path, out=out, traj=traj)

    import common.distribution
    from trainer import eval_dispatch

    calls: list[str] = []
    _set(monkeypatch, common.distribution, load_dist_config=lambda: {})
    _set(monkeypatch, eval_dispatch, dispatch_eval_round=lambda *a, **k: calls.append("x"))

    assert _run_main(monkeypatch, ["--course", str(course_p), "--iter", "27"]) == 2
    assert calls == []


def test_main_baseline_rejects_nonzero_iter(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`--baseline` 的 iter 必为 0：落进别的 iter 槽会被当成那一轮的读数（响亮拒）。"""
    out = tmp_path / "weights.json"
    out.write_text('{"w": 4}', encoding="utf-8")
    course_p = _course_file(tmp_path, out=out, traj=tmp_path / "traj")

    assert _run_main(monkeypatch, ["--course", str(course_p), "--iter", "3", "--baseline"]) == 2


# ── it0 基线污染回归（2026-09-25 x20-dodge-l1/L3 实测）─────────────────────────
# 现场：两腿 eval_log it0 = 200 局 bc 真基线 + 200 局后期权重误标 it0（L1 混入 it43、
# L3 混入 it51）。链条：`--baseline` 缺省取 live `out`（每轮被训练覆盖）＋ 停课→重开
# 自动补派 ⇒ 补派瞬间 out 已是新权重，wver 幂等判据不命中，照跑并写进 it0 槽。


def _course_file_with_bc(tmp_path: Path, bc: Path, out: Path, traj: Path) -> Path:
    p = tmp_path / "t-baseline-bc.jsonc"
    body = {
        "name": "t-baseline-bc",
        "bc": str(bc).replace("\\", "/"),
        "out": str(out).replace("\\", "/"),
        "traj": str(traj).replace("\\", "/"),
        "eval_stages": "2000",
        "eval_games_per_stage": 2,
        "eval_every": 1,
    }
    p.write_text(json.dumps(body), encoding="utf-8")
    return p


def _fake_dispatch_recorder(monkeypatch: pytest.MonkeyPatch):
    import common.distribution
    from trainer import eval_dispatch

    seen: dict = {}

    def _fake_dispatch(spec):
        seen.update(
            rl_path=spec.rl_path,
            it=spec.it,
            baseline=spec.baseline,
            local_fallback_only=spec.local_fallback_only,
        )
        fp = common.distribution.weights_fingerprint(spec.rl_path)[:16]
        with open(Path(spec.traj_dir).parent / "eval_log.jsonl", "a", encoding="utf-8") as f:
            f.write(
                json.dumps(
                    {
                        "event": "eval",
                        "iter": spec.it,
                        "wver": fp,
                        "stage": 2000,
                        "seed": 1,
                        "node": "test",
                        "win": 1,
                        "cleared": 1,
                        "outcome": "stage_clear",
                    }
                )
                + "\n"
            )

    _set(monkeypatch, common.distribution, load_dist_config=lambda: {})
    _set(monkeypatch, eval_dispatch, dispatch_eval_round=_fake_dispatch)
    return seen


def test_main_baseline_defaults_ckpt_to_frozen_bc(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`--baseline` 不给 `--ckpt` ⇒ 取课程 bc（起点冻结权重），绝不取 live `out`。"""
    bc = tmp_path / "bc.json"
    bc.write_text('{"w": "bc-frozen"}', encoding="utf-8")
    out = tmp_path / "weights.json"
    out.write_text('{"w": "live-it43"}', encoding="utf-8")
    traj = tmp_path / "traj"
    course_p = _course_file_with_bc(tmp_path, bc=bc, out=out, traj=traj)
    seen = _fake_dispatch_recorder(monkeypatch)

    rc = _run_main(monkeypatch, ["--course", str(course_p), "--iter", "0", "--baseline"])

    assert rc == 0
    assert seen["rl_path"] == str(bc)
    assert seen["it"] == 0 and seen["baseline"] is True


def test_main_baseline_after_restart_does_not_append_foreign_wver(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """重启后补派：bc 基线已落账而 live out 已变 ⇒ 早退、不派发、不写别轮 wver 进 it0 槽。"""
    bc = tmp_path / "bc.json"
    bc.write_text('{"w": "bc-frozen"}', encoding="utf-8")
    out = tmp_path / "weights.json"
    out.write_text('{"w": "live-it51"}', encoding="utf-8")
    traj = tmp_path / "traj"
    traj.mkdir(parents=True, exist_ok=True)
    course_p = _course_file_with_bc(tmp_path, bc=bc, out=out, traj=traj)

    import common.distribution

    fp_bc = common.distribution.weights_fingerprint(str(bc))[:16]
    (traj / "eval_log.jsonl").write_text(
        json.dumps({"event": "eval_summary", "iter": 0, "wver": fp_bc, "games": 2, "wins": 1})
        + "\n",
        encoding="utf-8",
    )
    seen = _fake_dispatch_recorder(monkeypatch)

    assert _run_main(monkeypatch, ["--course", str(course_p), "--iter", "0", "--baseline"]) == 0
    assert seen == {}
    rows = _ledger_rows(traj)
    assert {r.get("wver") for r in rows if r.get("event") == "eval"} == set()


def test_main_baseline_retries_when_gap_large(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """缺口大到不算落账的 it0 summary 在册 ⇒ 人工补基线**不得**被幂等早退挡住
    （plan/eval-baseline-undispatched §2 P1-1，评审 F3-3：只改 `loop_baseline` 不改这里，
    补基线就补不动 —— 那 95 局永远不会回来）。

    注意与 `test_main_baseline_skips_when_summary_landed` 的对照：那条的 summary **没有**
    `dropped` 字段（§61 之前的旧课）⇒ 缺字段 = unknown ⇒ 照旧早退（不给老课引入新行为）。
    """
    bc = tmp_path / "bc.json"
    bc.write_text('{"w": "bc"}', encoding="utf-8")
    out = tmp_path / "weights.json"
    out.write_text('{"w": 1}', encoding="utf-8")
    traj = tmp_path / "traj"
    traj.mkdir(parents=True, exist_ok=True)
    course_p = _course_file_with_bc(tmp_path, bc=bc, out=out, traj=traj)

    import common.distribution

    fp = common.distribution.weights_fingerprint(str(bc))[:16]
    (traj / "eval_log.jsonl").write_text(
        json.dumps(
            {
                "event": "eval_summary",
                "iter": 0,
                "wver": fp,
                "games": 105,
                "wins": 1,
                "dropped": 95,
            }
        )
        + "\n",
        encoding="utf-8",
    )
    seen = _fake_dispatch_recorder(monkeypatch)

    assert _run_main(monkeypatch, ["--course", str(course_p), "--iter", "0", "--baseline"]) == 0
    assert seen, "大缺口 summary 不得走「已落账——跳过派发」早退"
    assert seen["it"] == 0 and seen["baseline"] is True
