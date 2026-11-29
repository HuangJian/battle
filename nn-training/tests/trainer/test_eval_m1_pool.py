"""intent 干净评估的语料池（plan/intent-course-full-metrics §2.3，2026-11-29）。

`run_clean_eval` 曾写死 `--stages all --seeds 1-N`（内置关 0..34 × 小种子），与
per-tick A 层（stage 2000-2034 × `EVAL_SEEDS_BASE` 起的固定池）交集为空 ⇒ 两套读数
根本不可配对。本测锁三件事：

1. 有课程 level 时 cmd = `--stages <eval_stages>` + `--seeds <固定池前缀>` +
   `--stage-json-file`（数组第 i 项 ↔ 2000+i）；
2. 没有课程 level 时**响亮**回落 legacy 面板，并在结果里标 `panel="legacy"`；
3. 计划局数 `pairs` 与 A 层同源（每关 `a_eval_seed_list` 前缀）。
"""

from __future__ import annotations

import json
from pathlib import Path

from trainer.eval_m1 import (
    _eval_stage_ids,
    _write_eval_stage_json,
    parse_m1_json_stdout,
    run_clean_eval,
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
    eval_seeds = 10
    eval_stages = "2000-2034"
    #: intent target 规则（2026-11-29）：defense 时 m1-eval 追加 --target-mode。
    intent_target = "nearest"
    course_obj: object = _Course()

    def __init__(
        self, out: Path, course_obj: object = _DEFAULT, eval_stages: str = "2000-2034"
    ) -> None:
        self.out = str(out)
        self.course_obj = _Course() if course_obj is _DEFAULT else course_obj
        self.eval_stages = eval_stages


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
    assert cmd[cmd.index("--stages") + 1] == "2000-2034"
    # 固定池前缀（`a_eval_seed_list(12, 10)`，与 it 无关）
    assert cmd[cmd.index("--seeds") + 1] == "2000000001-2000000010"
    sj_path = Path(cmd[cmd.index("--stage-json-file") + 1])
    arr = json.loads(sj_path.read_text(encoding="utf-8"))
    assert len(arr) == 35 and arr[0]["name"] == "s2000" and arr[-1]["name"] == "s2034"
    assert res["panel"] == "a-fixed"
    assert res["games"] == 350
    assert res["pairs"][0] == (2000, 2000000001)
    assert res["pairs"][-1] == (2034, 2000000010)


def test_hier_option_defense_is_local_and_tagged(tmp_path: Path) -> None:
    """hier-option 是 local-only：旧命令恒带 --dist-nodes 会被 m1-eval exit 2。
    defense 只追加 `--target-mode defense`；nearest 不追加（旧命令形状不变）。"""
    # `_run` 固定传 tmp_path/w.json 作为权重路径；写 6 维 arch 让它走 hier-option。
    (tmp_path / "w.json").write_text(json.dumps({"arch": {"intentDim": 6}}), encoding="utf-8")
    args = _Args(tmp_path)
    args.intent_target = "defense"
    _res, cmd = _run(args, tmp_path)
    assert "--no-dist" in cmd and "--dist-nodes" not in cmd
    assert cmd[cmd.index("--target-mode") + 1] == "defense"

    args.intent_target = "nearest"
    _res2, cmd2 = _run(args, tmp_path)
    assert "--no-dist" in cmd2 and "--dist-nodes" not in cmd2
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
    path = _write_eval_stage_json(args, _eval_stage_ids(args))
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
    assert cmd[cmd.index("--stages") + 1] == "all"
    assert cmd[cmd.index("--seeds") + 1] == "1-10"
    assert cmd.count("--stage-json-file") == 0
    assert res["panel"] == "legacy"
    assert res["games"] == 35 * 10


def test_legacy_panel_when_stages_are_builtin(tmp_path: Path) -> None:
    """课程声明内置关（如 `0-3`）⇒ 不生成 stageJson 文件，回落 legacy。"""
    res, cmd = _run(_Args(tmp_path, eval_stages="0-3"), tmp_path)
    assert cmd.count("--stage-json-file") == 0
    assert res["panel"] == "legacy"
