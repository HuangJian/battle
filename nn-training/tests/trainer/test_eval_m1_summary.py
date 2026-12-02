"""intent 干净评估的 summary 账本（plan/intent-course-full-metrics §2.2，2026-11-29）。

事故：`dispatch_eval_bg_m1` 手搓 4 个字段（无 `wver`）写进 `training_log.jsonl`，而
控制台/门控/合并只读 `eval_log.jsonl` 的 `eval_summary` ⇒ 391 轮**零条**评估读数。

本测锁：
  1. summary 走 `worker.eval_track.settle_eval_summary`（全字段 + `wver` + `course_fp`）
     并只写 `eval_log.jsonl`（单写者，不双写）；
  2. 止损口径 `baseline`/`delta` 在写入时补齐（`worker/stop_loss` 只认 delta）；
  3. 读面先读新账本、再回落旧 `training_log.jsonl`。
"""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import trainer.eval_m1 as em
from worker.eval_track import a_eval_seed_list


def _game(stage: int, seed: int, outcome: str, win: bool, kills: int) -> dict:
    return {
        "stage": stage,
        "seed": seed,
        "ok": True,
        "outcome": outcome,
        "win": win,
        "cleared": outcome == "stage_clear",
        "ticks": 900,
        "kills": kills,
        "enemyTotal": 20,
        "powerUpsCollected": 2,
        "playerDeaths": 0,
        "playerShots": 30,
        "playerLevel": 1,
        "cellsVisited": 40,
        "firstKillTick": 300,
    }


def _args(tmp_path: Path) -> tuple[SimpleNamespace, str]:
    weights = tmp_path / "w.json"
    weights.write_text(
        json.dumps({"arch": {"kind": "intent", "intentDim": 8}, "params": {}}),
        encoding="utf-8",
    )
    traj = tmp_path / "traj"
    traj.mkdir(parents=True, exist_ok=True)
    class _Course:
        name = "classic35"

        def stage_json(self, _stage: int) -> str | None:
            return "{}"

    args = SimpleNamespace(
        goal=False,
        difficulty="hard",
        workers=2,
        eval_games_per_stage=2,
        eval_stages="2000",
        out=str(traj),
        course_obj=_Course(),
        course_path="nn-training/levels/classic35.jsonc",
    )
    return args, str(weights)


def test_summary_settled_into_eval_log(tmp_path: Path) -> None:
    args, weights = _args(tmp_path)
    jsonl = tmp_path / "traj" / "training_log.jsonl"
    seeds = a_eval_seed_list(5, 2)
    per = [
        _game(2000, seeds[0], "stage_clear", True, 20),
        _game(2000, seeds[1], "max_ticks", False, 5),
    ]

    def _fake_runner(_cmd) -> dict:
        return {
            "winRate": 0.5,
            "total": 2,
            "cleared": 1,
            "error": 0,
            "games": 2,
            "pairs": [(0, 1), (0, 2)],
            "panel": "legacy",
            "perGame": per,
            "retries": 0,
        }

    thread = em.dispatch_eval_bg_m1(
        "bun", weights, args, 5, jsonl, 0.4, runner=_fake_runner
    )
    thread.join(timeout=30)
    assert not thread.is_alive()

    eval_log = tmp_path / "traj" / "eval_log.jsonl"
    rows = [json.loads(x) for x in eval_log.read_text(encoding="utf-8").splitlines() if x.strip()]
    evals = [r for r in rows if r.get("event") == "eval"]
    sums = [r for r in rows if r.get("event") == "eval_summary"]
    assert len(evals) == 2
    assert len(sums) == 1

    s = sums[0]
    assert s["iter"] == 5 and s["wver"] and len(s["wver"]) == 16
    assert s["games"] == 2 and s["wins"] == 1 and s["winRate"] == 0.5
    assert s["outcomes"] == {"stage_clear": 1, "max_ticks": 1}
    assert s["dropped"] == 0 and s["close_reason"] == "settled"
    # D5(a)：summary 必须带课程血缘（实现走 `course_fp_for_args`），空串是旧口径。
    from worker.cmd import course_fp_for_args

    assert s["course_fp"] == course_fp_for_args(args)
    assert s["panel"] == "a-fixed"
    assert s["baseline"] == 0.4
    assert s["delta"] == 0.1
    # 逐局行与 summary 同 wver（控制台按 (iter,wver) 配桶）
    assert {r["wver"] for r in evals} == {s["wver"]}

    # 单写者：training_log.jsonl 不得出现 summary（老读者只回落、不依赖新写入）
    if jsonl.exists():
        assert jsonl.read_text(encoding="utf-8").count("eval_summary") == 0

    got = em.read_eval_summary(jsonl, 5)
    assert got is not None and got["wver"] == s["wver"]
    assert em.read_eval_summary(jsonl, 99) is None


def test_read_eval_summary_falls_back_to_training_log(tmp_path: Path) -> None:
    traj = tmp_path / "traj"
    traj.mkdir()
    legacy = {
        "event": "eval_summary",
        "iter": 7,
        "winRate": 0.25,
        "games": 350,
        "baseline": 0.2,
        "delta": 0.05,
    }
    (traj / "training_log.jsonl").write_text(json.dumps(legacy) + "\n", encoding="utf-8")
    got = em.read_eval_summary(traj / "training_log.jsonl", 7)
    assert got is not None and got["winRate"] == 0.25
