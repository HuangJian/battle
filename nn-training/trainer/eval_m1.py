"""干净评估管线（intent/goal 模式专用，自 run_rl_intent.py 原样迁入 —
RL 入口整合，plan/RL-Entry-Consolidation.md P3）。

与 trainer/eval_dispatch.py（per-tick 模式）双轨并存（DECISIONS §307 D3）：两者的
判门协议不同——本模块走 `tools/sim/eval-course-ckpt.ts --policy <全部 7 种>` 整批贪心局
+ error 局整批重跑，**同一账本**（eval_log.jsonl：逐局行 + settle 口径的 eval_summary，
2026-11-29 plan/intent-course-full-metrics）；eval_dispatch 走逐局派发 + wver 键对账。
语料两轨同源 = A 层固定池（课程 `eval_stages` × `a_eval_seed_list`）；无课程 level 的
旧调用响亮回落 legacy 面板。入口统一在 trainer/run_rl.py，按 --mode 分派。

**2026-11-29 统一 eval 入口（用户裁定，DECISIONS §2026-11-29-remove-m1-eval）**：
原先本模块 spawn `tools/sim/m1-eval.ts --workers 8` —— 那是本机无界并发，实测把
Bun 单进程撑到 37.7GB、整机 commit limit 打爆（13:44 黑屏 + 15:38 重启后 OOM）。
现改走 `tools/sim/eval-course-ckpt.ts`（Python BatchEvalRunner：一局一 bun 子进程、
可池化/集群、无无界并发），且唯一 eval 入口覆盖全部 policy（god/nn/nn-goal/
goal/goal-god/intent-exec/hier-option）。模块名/函数名保留**仅为兼容既有入口表与
账本读者**（golden 计数 + layering 登记），不再是 m1-eval 的适配器。

职责：
  - parse_m1_eval_report：历史 m1 合并文本解析（纯函数，保留给旧夹具/回读）
  - parse_eval_course_jsonl：eval-course-ckpt 的 JSONL 逐局行解析（生产路径）
  - run_clean_eval：整批评估 + error 局自动重跑（≤3 次）
  - dispatch_eval_bg_m1：后台线程派发 → 逐局行 + eval_summary 进 eval_log.jsonl
  - read_eval_summary：回读该迭代最新 eval_summary（先新账本，再回落旧 training_log）
"""

from __future__ import annotations

import json
import re
import subprocess
import threading
from pathlib import Path

from common.log import log
from common.paths import REPO_ROOT

# Windows：spawn 子进程（bun 评估）时用 CREATE_NO_WINDOW，避免黑控制台窗口抢焦点。
from common.platform_utils import POPEN_NO_WINDOW as _POPEN_NO_WINDOW
from common.runtime import Runtime


def parse_m1_eval_report(text: str) -> dict:
    """从 m1-eval 输出（stdout+stderr 合并文本）提取结果。**纯函数，可单测**。

    返回：
      winRate — 横幅 `[m1-eval] WIN RATE xx.x%` 打印在 stderr（m1-eval.ts L350
        process.stderr.write），JSON 报告在 stdout——必须合并查（it20/25 教训：
        只解析 stdout → 干净评估恒 null → 止损失效）；
      total / cleared / error — 顶层 JSON report 的 `"total": N, "outcomes": {...}`。
        逐关 perStage 数组里的 "total" 后不跟 "outcomes"，不会被误匹配。
    """
    win = None
    per_game: list = []
    for line in text.splitlines():
        # 大小写不敏感（横幅曾只匹配 'winRate' 漏掉 'WIN RATE'——§27 教训）。
        m = re.search(r"win[ -]?rate[=:\s]+([\d.]+)\s*%", line, re.IGNORECASE)
        if m:
            win = float(m.group(1)) / 100
            break
    total = 0
    cleared = 0
    error = 0
    m = re.search(r'"total": (\d+),\s*"outcomes": \{([^}]*)\}', text)
    if m:
        total = int(m.group(1))
        oc = m.group(2)
        m2 = re.search(r'"stage_clear": (\d+)', oc)
        cleared = int(m2.group(1)) if m2 else 0
        m3 = re.search(r'"error": (\d+)', oc)
        error = int(m3.group(1)) if m3 else 0
    # D5(a) 逐局行：stdout 是干净 JSON（m1-eval 进度走 stderr），整段解析取 perGame。
    # 注意：本函数收的是 stdout+stderr 合并文本（横幅在 stderr），整段 json 必失败——
    # perGame 由 run_clean_eval 从 proc.stdout 单独提取后并入（见下）。
    try:
        doc = json.loads(text)
        if isinstance(doc, dict) and isinstance(doc.get("perGame"), list):
            per_game = doc["perGame"]
    except (json.JSONDecodeError, ValueError):
        pass
    return {"winRate": win, "total": total, "cleared": cleared, "error": error, "perGame": per_game}


def parse_m1_json_stdout(stdout: str) -> dict | None:
    """从 m1-eval 的 stdout 提取顶层 JSON 报告（容忍前缀日志污染）。

    2026-11-29 it10 现场：本机 worker 的 `[features] native …` 日志会落在 stdout，
    纯 `json.loads(stdout)` 必然失败 ⇒ `perGame` 整列丢失（summary 有 winRate、
    但 `write_m1_game_rows` 收到 0 行）。这里先按报告头 `{"policy"` 定位，再用
    `raw_decode` 解析（自动忽略尾部日志），最后才回退逐 `{` 扫描。
    """
    decoder = json.JSONDecoder()
    for marker in ('{\n  "policy"', '{"policy"'):
        i = stdout.rfind(marker)
        if i < 0:
            continue
        try:
            doc, _end = decoder.raw_decode(stdout[i:])
        except (json.JSONDecodeError, ValueError):
            continue
        if isinstance(doc, dict):
            return doc
    for i, ch in enumerate(stdout):
        if ch != '{':
            continue
        try:
            doc, _end = decoder.raw_decode(stdout[i:])
        except (json.JSONDecodeError, ValueError):
            continue
        if isinstance(doc, dict):
            return doc
    return None


def parse_eval_course_jsonl(text: str) -> dict:
    """把 `eval-course-ckpt.ts --out` 的 JSONL 逐局行解析成 run_clean_eval 的返回契约。

    一行 = 一局（EvalCourseRow，见 tools/sim/eval-course-ckpt-worker.ts）。与旧的
    m1 JSON 报告不同：这里没有 WIN RATE 横幅/顶层 outcomes，胜率必须从逐局行
    `win` 字段算（`outcome` 列是终局原因：win/base_destroyed/timeout/…）。

    ⚠ `stageId` 保持 2000+ 的自定义关 id 原值——账本 `pairs` 与 settle 都用这个
    口径（`_eval_stage_ids` 给的是 2000-2034），减 2000 会让逐局行与 pairs 对不上、
    `landed` 判空 → eval_summary 永远 settle 不出来。`stageName` 供追溯。
    """
    per_game: list[dict] = []
    for line in text.splitlines():
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except (json.JSONDecodeError, ValueError):
            continue
        if not isinstance(row, dict):
            continue
        stage_raw = row.get("stageId") or row.get("stage")
        if stage_raw is None:
            continue
        try:
            stage = int(stage_raw)
        except (TypeError, ValueError):
            continue
        outcome = row.get("outcome") or ""
        per_game.append(
            {
                "stage": stage,
                "stageName": row.get("stageName"),
                "seed": row.get("seed"),
                "node": row.get("node"),
                "ok": outcome != "error",
                "outcome": outcome,
                "win": bool(row.get("win")),
                "cleared": bool(row.get("cleared")),
                "ticks": row.get("ticks") or 0,
                "kills": row.get("kills") or 0,
                "powerUpsCollected": row.get("powerUpsCollected"),
                "playerShots": row.get("playerShots"),
                "cellsVisited": row.get("cellsVisited"),
                "lives": row.get("lives"),
                "baseAlive": row.get("baseAlive"),
                "hitsByKind": row.get("hitsByKind"),
                "killsByKind": row.get("killsByKind"),
                "exposureByKind": row.get("exposureByKind"),
                "firstHitKind": row.get("firstHitKind"),
                "firstKillKind": row.get("firstKillKind"),
                "killOrder": row.get("killOrder"),
                "killerKinds": row.get("killerKinds"),
                **({"targetMode": row["targetMode"]} if row.get("targetMode") else {}),
                **(
                    {"optionTelemetry": row["optionTelemetry"]}
                    if row.get("optionTelemetry")
                    else {}
                ),
            }
        )
    total = len(per_game)
    wins = sum(1 for g in per_game if g["win"])
    cleared = sum(1 for g in per_game if g["cleared"])
    error = sum(1 for g in per_game if not g["ok"])
    return {
        "winRate": (wins / total) if total else None,
        "total": total,
        "cleared": cleared,
        "error": error,
        "perGame": per_game,
    }


# 干净评估最大重跑次数：error 局 > 0 就整批重跑（节点瞬态失败常见——it33 实测
# 87% error、同权重重跑即干净）。超限后接受带 error 标记的结果，不再无限重试。
CLEAN_EVAL_MAX_RETRY = 3


def intent_eval_policy(rl_path: str) -> str:
    """intent 档的评估执行器：由权重 `arch.intentDim` 决定（单一来源）。

    - 8 = legacy intent 线 → `intent-exec`（IntentExecutor，8 意图）；
    - 6 = P′-4a option 联合槽 → `hier-option`（HierOptionExecutor，6 槽 + E2′）。
    读不到/异常 ⇒ 回退 `intent-exec`（历史行为；解析失败不静默换语义，但也不阻断评估）。
    """
    try:
        with open(rl_path, encoding="utf-8") as f:
            meta = json.load(f)
        dim = int((meta.get("arch") or {}).get("intentDim", 8))
    except (OSError, TypeError, ValueError, json.JSONDecodeError):
        return "intent-exec"
    return "hier-option" if dim == 6 else "intent-exec"


def _eval_stage_ids(args) -> list[int]:
    """课程声明的干净评估关集（`--eval-stages`，如 `2000-2034`）。

    空/不可解析 ⇒ `[]`（调用方回落 legacy 面板并响亮记一行——**不静默**换语料）。
    """
    raw = str(getattr(args, "eval_stages", "") or "")
    if not raw:
        return []
    from biz.course import parse_range

    try:
        return list(parse_range(raw))
    except (TypeError, ValueError):
        log(f"WARN intent eval: --eval-stages={raw!r} 不可解析 — 回落 legacy 面板")
        return []


def _write_eval_stage_json(args, stage_ids: list[int]) -> Path | None:
    """把课程的逐关 `stageJson` 写成一个 JSON 数组文件（第 i 项 ↔ stage id `2000+i`）。

    `tools/sim/m1-eval.ts --stage-json-file` 与 `export-godai-labels.ts` 同一惯例。
    没有 `course_obj` / 关集不是自定义关（<2000）/ 任一无 stageJson ⇒ `None`
    （调用方回落 legacy 面板，并在 summary 行记 `panel:"legacy"`）。
    """
    course = getattr(args, "course_obj", None)
    if course is None or not stage_ids:
        return None
    from biz.course_spec import CUSTOM_STAGE_BASE

    if any(int(s) < CUSTOM_STAGE_BASE for s in stage_ids):
        return None
    payload: list[dict] = []
    for s in stage_ids:
        sj = course.stage_json(int(s))
        if sj is None:
            return None
        try:
            payload.append(json.loads(sj))
        except (TypeError, ValueError):
            return None
    # `args.out` 是**权重文件**（`tmp/<课>/weights.json`），不是目录：产出必须落在它的
    # 父目录。此前写成 `Path(args.out)/...` ⇒ mkdir 在文件上失败（OSError 被吞）⇒
    # 恒回 legacy 面板（2026-11-29 it10 现场：panel=legacy、350 局自定义关全丢）。
    out_base = Path(args.out)
    if out_base.suffix:
        out_base = out_base.parent
    out = out_base / f"_eval-stages-{stage_ids[0]}-{stage_ids[-1]}.json"
    try:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    except OSError:
        return None
    return out


def _clean_eval_course_path(args) -> str:
    """评估用课程文件（启动期冻结值；手跑从 course_obj.name 解析）。空 = 无课程。"""
    path = str(getattr(args, "course_path", "") or "")
    if path:
        return path
    course = getattr(args, "course_obj", None)
    name = getattr(course, "name", "") if course is not None else ""
    if not name:
        return ""
    from worker.config import resolve_course

    try:
        return str(resolve_course(name))
    except (OSError, ValueError):
        return ""


def _clean_eval_plan(
    bun: str, rl_path: str, args, it: int
) -> tuple[list[str], list[tuple[int, int]], str]:
    """(cmd, pairs, panel)：语料池 + 统一入口 argv。纯组装（无 IO 副作用，
    除 `_write_eval_stage_json` 写 stageJson 辅助文件），可单测。

    a-fixed 面板：stage = 课程 eval_stages（2000+），seed = a_eval_seed_list 前缀；
    eval-course 用 `--games=关数×种子数 --seed0=前缀首值` 覆盖同一批 (stage,seed)。
    无课程 level / course_path ⇒ legacy 面板（内置关 × 种子 1-N，不可与 A 层相减）。
    """
    seeds = args.eval_seeds
    policy = "goal" if args.goal else intent_eval_policy(rl_path)
    target_mode = str(getattr(args, "intent_target", "nearest") or "nearest")
    stage_ids = _eval_stage_ids(args)
    sj_path = _write_eval_stage_json(args, stage_ids) if stage_ids else None
    course_path = _clean_eval_course_path(args)
    cmd_base = [bun, "tools/sim/eval-course-ckpt.ts", "--policy", policy, "--weights", rl_path]
    if sj_path is not None and course_path:
        from worker.eval_track import a_eval_seed_list

        seeds_list = list(a_eval_seed_list(it, seeds))
        pairs = [(s, sd) for s in stage_ids for sd in seeds_list]
        cmd = [
            *cmd_base,
            "--course",
            course_path,
            "--games",
            str(len(pairs)),
            "--seed0",
            str(seeds_list[0]),
            "--iter-id",
            f"rl-it{it}",
        ]
        panel = "a-fixed"
        if policy == "goal" and target_mode != "nearest":
            # goal 执行器没有 target-mode 概念；defense 只服务 hier-option。
            log(f"WARN intent eval: policy=goal 忽略 --intent-target={target_mode}")
    else:
        log(
            "WARN intent eval: 无课程 level / 无 course_path ⇒ legacy 面板 "
            "(built-in stages all × seeds 1-N)；读数与 A 层**不可配对**"
        )
        seeds_list = list(range(1, seeds + 1))
        pairs = [(i, sd) for i in range(35) for sd in seeds_list]
        # eval-course-ckpt 的 --course 对 `.jsonc` 后缀当路径用；classic35 是 level
        # 不是 curriculum，单传名字会找 curricula/classic35.jsonc（不存在）。
        cmd = [
            *cmd_base,
            "--course",
            course_path or "nn-training/levels/classic35.jsonc",
            "--games",
            str(len(pairs)),
            "--seed0",
            "1",
            "--iter-id",
            f"rl-it{it}-legacy",
        ]
        panel = "legacy"
    if policy == "hier-option" and target_mode == "defense":
        cmd += ["--target-mode", "defense"]
    return cmd, pairs, panel


def run_clean_eval(bun: str, rl_path: str, args, it: int = 0, _runner=None) -> dict:
    """eval-course-ckpt 干净评估（**A 层固定池**：`eval_stages` × `a_eval_seed_list`）。

    2026-11-29（plan/intent-course-full-metrics §2.3 + 统一 eval 入口裁定）：
    stage = 课程 `eval_stages`（自定义关 id 2000+），seed =
    `worker/eval_track.a_eval_seed_list(it, eval_seeds)`（池外固定池前缀，连续）。
    `eval-course-ckpt.ts --games N --seed0 S` 的种子映射是 `seed0 + g//n_stages`、
    stageLocal = `g%n_stages` ⇒ N = len(stage_ids)×len(seeds_list)、seed0 = seeds_list[0]
    正好覆盖同一批 (stage, seed)；与 per-tick A 面板逐点配对可比。

    入口统一为 `tools/sim/eval-course-ckpt.ts`（一局一 bun 子进程、Python
    BatchEvalRunner 池化/集群），**不再**带 m1-eval 的 `--workers 8` 本机无界并发
    ——那是 2026-11-29 整机 OOM 的根因。每次评估写 JSONL 到 `<out>.run/` 之外的
    独立临时文件，读完即弃（逐局行已进 eval_log.jsonl 账本）。

    没有课程 level（手跑/旧调用）⇒ 回落 legacy 面板并在日志/summary 里标 `panel=legacy`；
    静默换语料正是本计划要消灭的东西。

    error 局整批重跑（≤3 次）在调用方语义里保留；`_runner` 供测试注入 fake runner。
    """
    cmd, pairs, panel = _clean_eval_plan(bun, rl_path, args, it)
    attempts = 0
    while True:
        attempts += 1
        log(f"clean eval (distributed) attempt {attempts}/{CLEAN_EVAL_MAX_RETRY}: {' '.join(cmd)}")
        # _runner 为测试注入点（未标注 → Any），显式收窄 res 以免整段退化成 Any。
        res: dict
        if _runner is not None:
            res = _runner(cmd)
        else:
            proc = subprocess.run(
                cmd,
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                # 父进程不传 encoding 时按 locale 解码（zh-CN Windows = cp936），而 m1-eval
                # 的 stderr 带中文（WIN RATE 横幅旁的「全灭率」等）⇒ UnicodeDecodeError 被
                # `dispatch_eval_bg_m1` 的 except 吞成「clean eval failed (ignored)」，干净评估
                # **静默消失**（2026-09-19 实测：本地/分布式两种 m1-eval 调用都复现）。与
                # gate_check §30 是同一类坑（那边靠 ensure_ascii 免疫）。机器通道是 stdout 的
                # JSON（纯 ASCII），中文只在人类可读行 ⇒ errors=replace 不损伤解析。
                encoding="utf-8",
                errors="replace",
                timeout=3600,
                **_POPEN_NO_WINDOW,
            )
            if proc.returncode != 0:
                raise RuntimeError(
                    f"eval-course-ckpt rc={proc.returncode}: "
                    f"{(proc.stderr or proc.stdout)[-400:]}"
                )
            # 统一入口的机器通道是 JSONL 文件（不是 stdout：stderr 的中文汇总与
            # stdout 解析互不干扰）。iter-id 由本函数指定 ⇒ out 路径可预测：
            # 不给 --out 时工具写 `tmp/eval-course-<iterId>.run/rows.jsonl`。
            iter_id = cmd[cmd.index("--iter-id") + 1]
            rows_path = REPO_ROOT / "tmp" / f"eval-course-{iter_id}.run" / "rows.jsonl"
            try:
                rows_text = rows_path.read_text(encoding="utf-8")
            except OSError as e:
                raise RuntimeError(
                    f"eval-course-ckpt 未产出逐局行 ({rows_path}): {e}"
                ) from e
            res = parse_eval_course_jsonl(rows_text)
        err = res.get("error") or 0
        if err > 0 and attempts < CLEAN_EVAL_MAX_RETRY:
            log(
                f"WARN clean eval attempt {attempts} had {err} error games "
                f"(total={res.get('total')}) — rerunning whole batch"
            )
            continue
        res["retries"] = attempts - 1
        res["games"] = len(pairs)  # 计划局数（真实落盘数由 settle 从账本算）
        res["pairs"] = pairs
        res["panel"] = panel
        if err > 0:
            log(
                f"WARN clean eval accepted with {err} error games after {attempts} "
                f"attempts (max {CLEAN_EVAL_MAX_RETRY}) — result carries error mark"
            )
        return res


def _ledger_pairs(eval_log: Path, wver16: str, it: int) -> set[tuple[int, int]]:
    """本 (wver, iter) 已落盘的逐局 (stage, seed) 集合（与 settle 的账本口径同源）。"""
    from worker.eval_ingest import iter_eval_rows

    out: set[tuple[int, int]] = set()
    for r in iter_eval_rows(eval_log):
        if r.get("wver") != wver16 or r.get("iter") != it:
            continue
        try:
            out.add((int(r["stage"]), int(r["seed"])))
        except (KeyError, TypeError, ValueError):
            continue
    return out


def dispatch_eval_bg_m1(
    bun: str, rl_path: str, args, it: int, jsonl_path: Path, baseline: float
) -> threading.Thread:
    """干净评估后台线程（流式 on_ppo_started / 串行 rollout 收官后触发）：跑
    m1-eval → 逐局行进 `eval_log.jsonl` → **同一账本**里的 `eval_summary`（settle 口径）。
    返回线程句柄，主循环在 jsonl 写回前 join（与 eval_dispatch.dispatch_eval_bg
    同语义）。

    2026-11-29（plan/intent-course-full-metrics §2.2）：summary 不再写
    `training_log.jsonl`、也不再手搓 4 个字段 —— 统一由
    `worker/eval_track.settle_eval_summary` 结算进 `eval_log.jsonl`（读者
    `dashboard/src/server/iters.ts::readEvalSummaries` / `worker/gate_inputs.py::
    read_trend_rows` 只认这一个文件）。m1 专有的止损读数 `baseline`/`delta` 在
    `append_row` 里补写，`worker/stop_loss.py` 语义不变。
    """

    #: 本域时钟：墙钟由 Runtime 注入（预算守卫：生产面禁直读 time.time）。
    rt = Runtime(scope=f"eval-m1-it{it}")

    def _body() -> None:
        try:
            t_eval_start = rt.clock()
            er = run_clean_eval(bun, rl_path, args, it)
            ev = er.get("winRate")
            delta = (ev - baseline) if ev is not None else None
            eval_log = Path(jsonl_path).parent / "eval_log.jsonl"
            # D5(a)：m1 逐局行落盘（与 per-tick 链路同文件同口径，wver+iter 对账）。
            # 顺序：**先**逐局 → **再** settle（settle 按账本聚合，天然拿到 wins/games）。
            import common.distribution
            from common.fs import append_jsonl
            from worker.cmd import course_fp_for_args
            from worker.eval_ingest import write_m1_game_rows
            from worker.eval_track import EvalSettleSpec, settle_eval_summary

            _wver16 = common.distribution.weights_fingerprint(rl_path)[:16]
            per_game = list(er.get("perGame") or [])
            n_rows = 0
            try:
                n_rows = write_m1_game_rows(
                    eval_log,
                    per_game,
                    it=it,
                    wver16=_wver16,
                    policy="goal" if args.goal else intent_eval_policy(rl_path),
                    target_mode=(
                        "defense"
                        if str(getattr(args, "intent_target", "nearest") or "nearest")
                        == "defense"
                        and not args.goal
                        and intent_eval_policy(rl_path) == "hier-option"
                        else ""
                    ),
                )
                log(f"eval it{it}: m1 per-game rows={n_rows} -> eval_log.jsonl")
            except Exception as e_rows:
                log(f"WARN m1 per-game rows failed (summary still settled): {e_rows}")

            landed = _ledger_pairs(eval_log, _wver16, it)
            pairs = list(er.get("pairs") or [])
            total = len(pairs) if pairs else len(per_game)
            outcomes: dict[str, int] = {}
            for g in per_game:
                oc = str(g.get("outcome") or "?")
                outcomes[oc] = outcomes.get(oc, 0) + 1
            wins_est = round(ev * total) if ev is not None else 0
            held = ev if ev is not None else 0.0

            def _append_summary(row: dict) -> None:
                # 止损读方（stop_loss / loop_guards_trip）只认 delta；写时补上。
                wr = row.get("winRate")
                row["baseline"] = baseline
                row["delta"] = round(float(wr) - baseline, 4) if wr is not None else None
                row["panel"] = er.get("panel") or "legacy"
                # 实验臂身份：只有 defense 写（nearest 旧 summary 形状不变）。
                if (
                    str(getattr(args, "intent_target", "nearest") or "nearest")
                    == "defense"
                    and not args.goal
                    and intent_eval_policy(rl_path) == "hier-option"
                ):
                    row["targetMode"] = "defense"
                append_jsonl(eval_log, row)

            settle_eval_summary(
                EvalSettleSpec(
                    eval_jsonl=eval_log,
                    key16=_wver16,
                    it=it,
                    pairs=[(int(s), int(sd)) for s, sd in pairs],
                    total=total,
                    landed=landed,
                    wins=[wins_est],
                    cleared_total=[int(er.get("cleared") or 0)],
                    outcomes=outcomes,
                    node_games={"m1": len(landed)},
                    append_row=_append_summary,
                    t_eval_start=t_eval_start,
                    rollout_winrate=None,
                    course_fp=course_fp_for_args(args),
                    close_reason="settled" if landed and len(landed) == total else "window",
                )
            )
            if ev is not None:
                log(
                    f"eval it{it}: clean winRate={held:.1%} ({total} planned, "
                    f"{len(landed)} landed, panel={er.get('panel')}) "
                    f"Δ vs baseline={delta:+.1%}"
                )
            else:
                # 评估盲（横幅未命中）必须显式告警，而不是靠 f-string 对 None 抛
                # ValueError 伪装成「评估失败」（it10 实测教训：kill agent 打断评估
                # → m1-eval rc=0 无横幅 → win=None → None.__format__ 崩溃）。
                log(
                    f"eval it{it}: WARN clean winRate=null (banner missed) — "
                    f"games={total} baseline={baseline} panel={er.get('panel')}"
                )
        except Exception as e:
            log(f"WARN clean eval it{it} failed (ignored): {e}")

    #: 本轮 eval 的线程归这里（`eval-m1-it<轮>`）：调用方 `join` 的语义不变。
    return rt.thread(_body, name="body", daemon=True)


def read_eval_summary(jsonl_path: Path, it: int) -> dict | None:
    """回读该迭代最新 eval_summary（评估线程写入）——断点/线程竞态下仍可对上。

    2026-11-29 起 summary 住 `eval_log.jsonl`（与 per-tick 同账本）；老课程的
    `training_log.jsonl` 行保留为回落（不迁移、不重写）。
    """
    for p in (Path(jsonl_path).parent / "eval_log.jsonl", Path(jsonl_path)):
        out: dict | None = None
        try:
            if p.exists():
                for line in p.read_text(encoding="utf-8").splitlines():
                    if not line.strip():
                        continue
                    try:
                        r = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if r.get("event") == "eval_summary" and r.get("iter") == it:
                        out = r
        except OSError:
            out = None
        if out is not None:
            return out
    return None
