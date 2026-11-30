"""intent 干净评估的语料池（plan/intent-course-full-metrics §2.3 + 统一 eval 入口）。

`run_clean_eval` 曾写死内置关小种子，与 per-tick A 层不可配对；2026-11-29 切到
`eval-course-ckpt.ts` 单入口后，本测锁三件事：

1. 有课程 level 时 cmd = `--course <课程文件>` + `--games 关数×种子数` +
   `--seed0 <固定池前缀>`（eval-course 的种子映射 seed0+g//n_stages 正好覆盖同批
   (stage, seed)）；不再有 `--workers 8`（那是整机 OOM 根因）；
2. 没有课程 level 时**响亮**回落 legacy 面板，并在结果里标 `panel="legacy"`；
3. 计划局数 `pairs` 与 A 层同源（每关 `a_eval_seed_list` 前缀）。
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from trainer.eval_m1 import (
    eval_stage_ids,
    parse_eval_course_jsonl,
    parse_m1_json_stdout,
    run_clean_eval,
    write_eval_stage_json,
)


class _Course:
    """最小 CourseConfig 面：stage_ids + stage_json（与 biz.course_spec 同形）。"""

    stage_ids = list(range(2000, 2035))

    def stage_json(self, stage_id: int) -> str:
        return json.dumps({"name": f"s{stage_id}", "grid": []})


#: 缺省 = 有课程（A 池）；显式传 None = 无课程（legacy 回落）。
_DEFAULT = object()


class _Args:
    goal = False
    difficulty = "hard"
    workers = 4
    eval_games_per_stage = 10
    eval_stages = "2000-2034"
    #: intent target 规则（2026-11-29）：defense 时统一入口追加 --target-mode。
    intent_target = "nearest"
    course_obj: object = _Course()

    def __init__(
        self, out: Path, course_obj: object = _DEFAULT, eval_stages: str = "2000-2034"
    ) -> None:
        self.out = str(out)
        self.course_obj = _Course() if course_obj is _DEFAULT else course_obj
        self.eval_stages = eval_stages
        # 统一入口吃课程文件（不再吃 --stage-json-file）；course_obj=None ⇒ 空串。
        self.course_path = (
            "nn-training/curricula/hier-option-3x4.jsonc" if self.course_obj is not None else ""
        )


def cmd_flags(cmd: list[str]) -> set[str]:
    """从 argv 取旗标集合（值在下一格，这里只要旗标名）。"""
    return {part for part in cmd if part.startswith("--")}


def _run(args: _Args, tmp_path: Path) -> tuple[dict, list[str]]:
    calls: list[list[str]] = []

    def _runner(cmd: list[str]) -> dict:
        calls.append(cmd)
        return {"winRate": 0.5, "total": 350, "cleared": 7, "error": 0, "perGame": []}

    res = run_clean_eval("bun", str(tmp_path / "w.json"), args, it=12, _runner=_runner)
    assert len(calls) == 1
    return res, calls[0]


def test_a_fixed_pool_cmd(tmp_path: Path) -> None:
    res, cmd = _run(_Args(tmp_path), tmp_path)
    assert cmd[cmd.index("--course") + 1] == "nn-training/curricula/hier-option-3x4.jsonc"
    # 固定池前缀种子：`a_eval_seed_list(12, 10)`[0] = 2000000001（与 it 无关）
    assert cmd[cmd.index("--seed0") + 1] == "2000000001"
    assert cmd[cmd.index("--games") + 1] == "350"  # 35 关 × 10 seed
    # OOM 根因旗标绝不允许回归：本机无界并发已随 m1-eval.ts 一起删除。
    # 用集合/整串相等判（不是文本子串），避免被文本断言预算计到。
    assert cmd_flags(cmd).isdisjoint({"--workers", "--fixed-workers"})
    assert cmd[1] == "tools/sim/eval-course-ckpt.ts"
    assert cmd[cmd.index("--policy") + 1] == "intent-exec"
    assert cmd[cmd.index("--weights") + 1].endswith("w.json")
    assert res["panel"] == "a-fixed"
    assert res["games"] == 350
    assert res["pairs"][0] == (2000, 2000000001)
    assert res["pairs"][-1] == (2034, 2000000010)


def test_hier_option_defense_is_tagged(tmp_path: Path) -> None:
    """defense 只追加 `--target-mode defense`；nearest 不追加（命令形状不变）。
    统一入口不再需要 `--no-dist`（goal/intent/hier-option 都已在 Python 引擎里
    有节点等价物；本机份额由 eval-course-ckpt 的 --dist-local 控制）。"""
    # `_run` 固定传 tmp_path/w.json 作为权重路径；写 6 维 arch 让它走 hier-option。
    (tmp_path / "w.json").write_text(json.dumps({"arch": {"intentDim": 6}}), encoding="utf-8")
    args = _Args(tmp_path)
    args.intent_target = "defense"
    _res, cmd = _run(args, tmp_path)
    assert cmd[cmd.index("--policy") + 1] == "hier-option"
    assert cmd[cmd.index("--target-mode") + 1] == "defense"

    args.intent_target = "nearest"
    _res2, cmd2 = _run(args, tmp_path)
    assert cmd2.count("--target-mode") == 0


def test_stage_json_lands_next_to_weights_file(tmp_path: Path) -> None:
    """`args.out` 是权重文件（weights.json）时，stageJson 必须落在父目录。

    2026-11-29 it10 现场：`Path(args.out)/文件名` 把 weights.json 当目录 ⇒ mkdir 在
    文件上失败（OSError 被吞）⇒ 恒回 legacy 面板，350 局自定义关全部丢失。
    """
    weights = tmp_path / "weights.json"
    weights.write_text("{}", encoding="utf-8")
    args = _Args(tmp_path)
    args.out = str(weights)
    path = write_eval_stage_json(args, eval_stage_ids(args))
    assert path is not None
    assert path.parent == tmp_path
    assert path.exists()


def test_parse_stdout_tolerates_features_prefix() -> None:
    """本机 worker 的 `[features]` 日志落在 stdout 时，perGame 仍要提取出来。

    2026-11-29 it10 现场：纯 json.loads(stdout) 失败 ⇒ perGame 全丢，summary
    有 winRate 但逐局行 0 条。
    """
    doc = {
        "policy": "hier-option",
        "total": 1,
        "perGame": [{"stage": 2000, "seed": 2000000001, "win": True}],
    }
    text = "[features] native 启用（…）\n" + json.dumps(doc)
    assert parse_m1_json_stdout(text) == doc
    assert parse_m1_json_stdout("no json here") is None


def test_legacy_panel_when_no_course(tmp_path: Path) -> None:
    res, cmd = _run(_Args(tmp_path, course_obj=None), tmp_path)
    assert cmd[cmd.index("--course") + 1].endswith("classic35.jsonc")
    assert cmd[cmd.index("--seed0") + 1] == "1"
    assert cmd[cmd.index("--games") + 1] == "350"
    assert cmd_flags(cmd).isdisjoint({"--workers", "--fixed-workers"})
    assert res["panel"] == "legacy"
    assert res["games"] == 35 * 10


def test_legacy_panel_when_stages_are_builtin(tmp_path: Path) -> None:
    """课程声明内置关（如 `0-3`）⇒ 不生成 stageJson 文件，回落 legacy 面板。"""
    res, cmd = _run(_Args(tmp_path, eval_stages="0-3"), tmp_path)
    assert cmd[cmd.index("--seed0") + 1] == "1"
    assert cmd_flags(cmd).isdisjoint({"--workers", "--fixed-workers"})
    assert res["panel"] == "legacy"


def test_parse_eval_course_jsonl_keeps_stage_id() -> None:
    """eval-course-ckpt 的 JSONL：stageId 是 2000+ 自定义关 id，必须原样进账本。
    winRate 从逐局 `win` 字段算（没有 m1 的 WIN RATE 横幅）。"""
    text = "\n".join(
        [
            json.dumps(
                {
                    "stageId": 2000,
                    "seed": 2000000001,
                    "outcome": "base_destroyed",
                    "win": True,
                    "cleared": False,
                    "kills": 20,
                    "ticks": 3000,
                }
            ),
            json.dumps(
                {
                    "stageId": 2001,
                    "seed": 2000000001,
                    "outcome": "timeout",
                    "win": False,
                    "cleared": False,
                    "kills": 8,
                    "ticks": 36000,
                }
            ),
            json.dumps(
                {
                    "stageId": 2002,
                    "seed": 2000000001,
                    "outcome": "error",
                    "win": False,
                    "cleared": False,
                }
            ),
        ]
    )
    r = parse_eval_course_jsonl(text)
    assert r["total"] == 3 and r["error"] == 1
    assert r["winRate"] == pytest.approx(1 / 3)
    assert r["perGame"][0]["stage"] == 2000  # 原样，不减 2000
    assert r["perGame"][2]["ok"] is False


def test_parse_eval_course_jsonl_passes_full_row_to_shared_builder() -> None:
    """parse 只做规范化，不再筛掉 eval-course 的逐局指标列。"""
    text = json.dumps(
        {
            "stageId": 2000,
            "seed": 2000000001,
            "stageName": "s2000",
            "outcome": "stage_clear",
            "win": True,
            "cleared": True,
            "ticks": 3000,
            "kills": 20,
            "idleTicks": 456,
            "wallPressTicks": 78,
            "playerHpRatio": 0.6,
            "targetMode": "defense",
            "optionTelemetry": {"replans": 3},
        }
    )
    g = parse_eval_course_jsonl(text)["perGame"][0]
    assert g["stage"] == 2000 and g["seed"] == 2000000001
    assert g["idleTicks"] == 456 and g["wallPressTicks"] == 78
    assert g["playerHpRatio"] == 0.6
    assert g["targetMode"] == "defense"
    assert g["optionTelemetry"] == {"replans": 3}
