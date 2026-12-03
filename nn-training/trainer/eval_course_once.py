"""eval_course_once — 一次性课程评估入口：任意课程文件 × 任意权重 × 种子段。

**为什么是 Python 而不是再写一套 TS 调度器**（用户 2026-09-19 质问，判定成立）：
节点通信与重试机制早已在 Python 侧且经长期实战检验——

  * 节点门 / codeHash 判据：`common.codehash.check_code_hash`（SSOT = codehash-files.txt）
  * ping + 任务下发 + 退避重试 + 权重下发 + wver/409：`common.task_client.fetch_task` /
    `common.weights_client.post_weights_parallel`
  * 失败连击停用（nodeFailStreak）、EVAL_TASK_ATTEMPTS 重排队：`BatchEvalRunner`
  * 本机份额：`policy.evalLocalSlots`（缺省 `eval_yield.EVAL_LOCAL_SLOTS_DEFAULT`）；
    机器级配置链（`rl.local_slots`）由调用方 TS 侧 `dist-node-gate.configLocalSlots`
    解析后以 `spec.localSlots` 显式传入 —— 本文件**不重读** rl-config 的槽位语义
  * 队列与尾竞速：`trainer/dispatch_queue.py`

TS 侧曾把这些又实现了一遍（探测/重试/rescan/停用/本机槽位），既漂移又漏护栏。
本文件只做**入口翻译**：把「课程文件 + 多权重 + 种子段 + 局数」翻成 B 层的
(batch, unit) 逐个跑完，再把逐局行按 `tools/sim/eval-course-ckpt.ts` 的产物契约写成
JSONL。节点的活全部交给 `BatchEvalRunner`。

批次身份：**临时批次**（用户 2026-09-19 拍板）——不登记语料、不写 EvalBoard 台账，
`EVALBOARD_DATA` 指向本次运行的 runDir，跑完只留 JSONL 与 runDir 内的原始账本。

用法（必须走官方解释器包装，见 AGENTS §5）：
  bun tools/sim/eval-course-ckpt.ts --course ... --weights ...            # TS 侧自动调用
  bash tools/githook/nn-py-safe.sh nn-training/trainer/eval_course_once.py --spec tmp/spec.json
"""

from __future__ import annotations

import json
import os
import shutil
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import NamedTuple

# 2026-09-30（刀 7）：入口从 nn-training/ 顶层搬进 trainer/ ⇒ 仓库根 = 本文件上溯 2 层。
# 2026-10-11（S1）：原先还要摘掉脚本目录项，防脚本目录里的 `queue.py` 遮蔽 stdlib `queue`；该模块
# 已改名 `trainer/dispatch_queue.py`（plan/nn-training-reuse-and-deps.plan.md §S1），scrub 删除。
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "nn-training"))
from biz.reward_library import METRICS
from common.cli import house_parser, run_main

# 本入口的 stdout 是**调用方的产物通道**（`--out` 缺省时 eval-course-ckpt 的行就走
# stdout），而训练栈的 `biz.log.log()` 按设计写 stdout（run_rl 的日志流）。整体改道
# stderr——否则调用方的 stdout 会被日志行污染（2026-09-19 实测于 m1 链路）。
sys.stdout = sys.stderr


def _log(msg: str) -> None:
    sys.stderr.write(msg + "\n")
    sys.stderr.flush()


def _stage_plan(games: int, n_stages: int, seed0: int) -> list[list[int]]:
    """每关的种子段：与 TS `buildCourseJobs` 同一映射（stageLocal = g % n，seed = seed0 + g // n）。

    独立实现一次（单测对拍），避免两端各写一份隐式约定。
    """
    out: list[list[int]] = [[] for _ in range(n_stages)]
    for g in range(games):
        out[g % n_stages].append(seed0 + g // n_stages)
    return out


def _row_id(seed0: int, n_stages: int, games: int, weight_idx: int, stage_local: int, seed: int) -> int:
    """`buildCourseJobs` 的 id 反解：g = (seed - seed0) * n + stageLocal，id = wi * games + g。"""
    g = (seed - seed0) * n_stages + stage_local
    return weight_idx * games + g


def weight_key16(w: dict) -> str:
    """单元/行的权重身份键 —— 与 B 层行 `ckpt_sha16` **同式**：

    * nn：权重文件 sha256 前 16 hex（B 层 `wver[:16]`）；
    * god（path 为空）：`god-<engineEpoch 前 12>`（B 层 god 分支逐字同式）。

    为什么元数据必须按它分键（2026-09-19）：`meta[(stage, seed)]` 是**关卡内**身份，
    同一次调用跑两个权重时两张表键完全相同 ⇒ 后一个权重把前者的 label/weightIdx 全盖掉，
    于是逐行 label 全错、`_row_id` 的 `wi * games` 也全错（多权重产物实际不可用）。
    """
    import common.codehash
    import common.distribution

    # ⚠ 本文件是**文件入口**（`sys.path` 的 nn-training 项在上面那行之后才插）⇒ `remote.*`
    #   只能函数内延迟 import（顶层 import 会在「当脚本跑」时 ModuleNotFoundError，
    #   `tests/test_entry_scripts_in_place.py` 当场抓）。
    from remote import weights_standard

    path = str(w.get("path") or "")
    if not path:
        return f"god-{common.codehash.compute_engine_epoch()[:12]}"
    # ★ 2026-10-15：指纹必须算在**整份**上——离线腿回传的 delta 容器（hub 原样落位）会让这里
    #   的 key16 与 `batch_runner` 读侧落地后算出的 wver 分叉（行身份/元数据跟着错位）。
    weights_standard.ensure_standard_weights(path)
    return common.distribution.weights_fingerprint(path)[:16]


@dataclass(frozen=True, kw_only=True)
class CourseUnitsSpec:
    """`build_course_units` 的旋钮袋（P0-3：8 参 → 一个对象）。

    失效面：`lives` 与 `level` 是相邻的两个 int（命数 vs 玩家星级），互换后每局都能跑完，
    只是难度基线换了一档；`max_ticks`（子进程上界）与 `base_stage_id`（stageId 起号）同为
    int，互换后 stageId 从 500 起、上界 2000 秒 —— 账本按 stageId 索引，整份面板错位。
    """

    weights: list[dict]
    stages: list[dict]
    plan: list[list[int]]
    max_ticks: int
    difficulty: str
    lives: int
    level: int
    base_stage_id: int = 2000


def build_course_units(spec: CourseUnitsSpec) -> tuple[list[dict], dict[tuple[str, int, int], dict]]:
    """(units, meta)：**每个权重一个单元**、跨该权重的全部关卡（纯函数，单测覆盖）。

    meta 键 = `(weight_key16, stageId, seed)`（多权重调用下逐权重分表，见 weight_key16）。

    为什么不再按关卡拆单元（用户 2026-09-19 第 2 条：「不要分什么 u0/u1/u2 阶段，一直持续
    不停派发，直到所有 eval 任务完成」）：单元边界在 B 层是**串行屏障**——权重下发 → 派发 →
    等全部结算，才开下一个单元，且每个单元开头都会重新 ping + 传一次权重。4 关 = 4 段串行，
    中间必然出现「CPU 满一阵、掉一阵」的锯齿。

    现在一个权重一条**连续**派发流（`unit["pairs"]` 取代 stageId × seeds 展开，
    `unit["stageParams"]` 带逐关参数），直到它的全部 (关, 种子) 结算完。
    unit 级字段仍保留（= 第一关），供只认旧字段的消费方读。
    """
    weights, stages, plan = spec.weights, spec.stages, spec.plan
    max_ticks, difficulty, lives = spec.max_ticks, spec.difficulty, spec.lives
    level, base_stage_id = spec.level, spec.base_stage_id
    units: list[dict] = []
    meta: dict[tuple[str, int, int], dict] = {}
    for wi, w in enumerate(weights):
        key16 = weight_key16(w)
        pairs: list[list[int]] = []
        stage_params: dict[str, dict] = {}
        for si, seeds in enumerate(plan):
            if not seeds:
                continue
            stage_id = base_stage_id + si
            stage = stages[si] if isinstance(stages[si], dict) else {}
            stage_params[str(stage_id)] = {
                "stageJson": json.dumps(stages[si], ensure_ascii=False),
                "maxTicks": max_ticks,
                "difficulty": difficulty,
                "lives": lives,
                "level": level,
            }
            for seed in seeds:
                pairs.append([stage_id, int(seed)])
                meta[(key16, stage_id, int(seed))] = {
                    "label": str(w["label"]),
                    "weightIdx": wi,
                    "stageName": str(stage.get("name") or "custom"),
                }
        if not pairs:
            continue
        first_id = int(pairs[0][0])
        units.append(
            {
                "rung": f"{w['label']}·all{len(stage_params)}",
                "stageId": first_id,
                "seeds": [p[1] for p in pairs if p[0] == first_id],
                "pairs": pairs,
                "stageParams": stage_params,
                "maxTicks": max_ticks,
                "difficulty": difficulty,
                "stageJson": stage_params[str(first_id)]["stageJson"],
                "lives": lives,
                "level": level,
                "ckpt": w["path"],
            }
        )
    return units, meta


def _reset_run_ledgers(run_dir: Path) -> list[str]:
    """清掉本次 runDir 里的旧账本（eval_log + dist-agent-meta），返回被删文件名。

    为什么必须两个都清：`eval_log.jsonl` 每次运行都会 unlink 重建，而
    `dist-agent-meta.jsonl` 只是**追加** ⇒ 同一个 `--out` 重跑（runDir 复用）时，
    meta 里混着上一轮的记录：上一轮跑的局会以第二副面孔出现。2026-09-19 实测
    `tmp/x20-powered-zeroshot.jsonl.run/dist-agent-meta.jsonl` 在 200 局的重跑里
    积了 343 条（114 条是**上一轮**的远端局，标着远端 + 本地各一条）——按它判读
    “这批局谁跑的/是否降级本地”会得出反的结论（本文件的 provenance 汇总因此一度被误读）。
    """
    removed: list[str] = []
    for name in ("eval_log.jsonl", "dist-agent-meta.jsonl"):
        p = run_dir / name
        if p.exists():
            p.unlink()
            removed.append(name)
    return removed


def _to_tool_row(row: dict, meta: dict, n_stages: int, seed0: int, games: int) -> dict:
    """B 层逐局行 → eval-course-ckpt 的 JSONL 契约（字段名保持既有产物不变）。

    元数据按 `(ckpt_sha16, stage, seed)` 取：B 层行自带 `ckpt_sha16`（= 权重身份），
    多权重调用据此各归各的 label/weightIdx（见 weight_key16）。
    """
    stage_local = int(row["stage"]) - 2000
    seed = int(row["seed"])
    m = meta[(str(row.get("ckpt_sha16") or ""), int(row["stage"]), seed)]

    def bool_of(key: str) -> bool:
        return row.get(key) == 1 or row.get(key) is True

    def arr(key: str) -> list:
        v = row.get(key)
        return v if isinstance(v, list) else []

    return {
        # metrics v14（plan/o1-eval-metrics-remediation §6 S1）：B 层行里所有与 rollout
        # `METRICS` 同名的列**原样过桥**——不再逐列白名单（2026-11-08 评审 P0-2：L3 白名单
        # 曾缺 81 列，补一列要改一处；显式项在后覆盖同名键的既有默认值语义）。
        **{k: row[k] for k in METRICS if k in row},
        "label": m["label"],
        "id": _row_id(seed0, n_stages, games, m["weightIdx"], stage_local, seed),
        "stageId": int(row["stage"]),
        "stageName": m["stageName"],
        "seed": seed,
        "outcome": row.get("outcome"),
        "lossDetail": row.get("lossDetail"),
        "win": bool_of("win"),
        "cleared": bool_of("cleared"),
        "ticks": row.get("ticks") or 0,
        # 机制闸（plan/r5-next §5.3）：wallPress/千 的分子/分母；旧 B 层行缺键 = None。
        "wallPressTicks": row.get("wallPressTicks"),
        "aliveTicks": row.get("aliveTicks"),
        "kills": row.get("kills") or 0,
        # 环内拦截（2026-11-22）：把 kills 拆成环内/环外 + 「进环→死亡」拍数。
        # None 保持 None（旧 bundle 没有这些列 ⇒ 无信号，不垫 0，否则会被读成"没漏进来"）。
        "killsOuter": row.get("killsOuter"),
        "ringCells": row.get("ringCells"),
        "ringIntruders": row.get("ringIntruders"),
        "ringKills": row.get("ringKills"),
        "ringEscaped": row.get("ringEscaped"),
        "ringAlive": row.get("ringAlive"),
        "ringTtkMean": row.get("ringTtkMean"),
        "enemyHits": row.get("enemyHits") or 0,
        "playerHits": row.get("playerHits") or 0,
        "playerDamageTaken": row.get("playerDamageTaken") or 0,
        "playerShots": row.get("playerShots") or 0,
        "powerUpsCollected": row.get("powerUpsCollected") or 0,
        "score": row.get("score") or 0,
        "hitsByKind": arr("hitsByKind"),
        "killsByKind": arr("killsByKind"),
        "exposureByKind": arr("exposureByKind"),
        "firstHitKind": row.get("firstHitKind"),
        "firstKillKind": row.get("firstKillKind"),
        "killOrder": arr("killOrder"),
        "killerKinds": arr("killerKinds"),
        # 新纪元死刑通道（plan §2 #9/P1-2 方案 a）：裸透传，None 保持 None
        # （旧 bundle 的行没有这四列 —— None = 无信号，读数方按缺席处理；
        # 故意不用 arr()/or 0 垫，否则旧行会被误读成"0 决策"）。
        "moveHist": row.get("moveHist"),
        "decisions": row.get("decisions"),
        "idleTicks": row.get("idleTicks"),
        "stopRuns": row.get("stopRuns"),
        # 来源（B 层行自带）：判读「这批局谁跑的」不再靠 TS 自报
        "node": row.get("node"),
        # 实验臂身份（2026-11-29 intent_target）：只有 defense / option 线才有；旧行无键。
        **({"targetMode": row["targetMode"]} if row.get("targetMode") else {}),
        # 生效规格指纹（P-A，2026-12-03）：导出器一处计算，这里只透传。
        **({"specFingerprint": row["specFingerprint"]} if row.get("specFingerprint") else {}),
        **({"optionTelemetry": row["optionTelemetry"]} if row.get("optionTelemetry") else {}),
        # option 承诺时长（2026-12-03）：只有非默认值才有该键（旧行逐字节不变）。
        **({"replanTicks": row["replanTicks"]} if row.get("replanTicks") else {}),
        # E1 诊断（2026-12-03）：只有 intent-oracle 行才有（旧行逐字节不变）。
        **({"oracleGap": row["oracleGap"]} if row.get("oracleGap") else {}),
        **({"killTrace": row["killTrace"]} if row.get("killTrace") else {}),
        **({"opening": row["opening"]} if row.get("opening") else {}),
    }


class _CourseKnobs(NamedTuple):
    """课程文件里**影响一次评估**的全部读数（`inference_rules` 已展开成四个布尔）。"""

    stages: list[dict]
    max_ticks: int
    lives: int
    level: int
    difficulty: str
    skip_steel_only_shots: bool
    break_bricks_on_path: bool
    suppress_useless_fire: bool
    suppress_lead_miss_fire: bool


class _ExecPlan(NamedTuple):
    """跑完 `units` 所需的执行面（每个权重一个单元，共用同一套批次与 runner 旋钮）。"""

    bun: str
    eval_log: Path
    args: SimpleNamespace
    cfg: dict
    batch: dict
    epoch: str
    policy: str


def _course_once_spec() -> dict:
    """`--spec` → JSON dict（TS 侧生成；唯一入口参数）。"""
    ap = house_parser(description="one-shot course eval (reuses BatchEvalRunner)")
    ap.add_argument("--spec", required=True, help="JSON spec（TS 侧生成）")
    a = ap.parse_args()
    # 显式落一个 dict 变量：`json.loads` 是 Any，直接 return 会触发 no-any-return。
    data: dict = json.loads(Path(a.spec).read_text(encoding="utf-8"))
    return data


def _course_once_run_dir(spec: dict) -> Path:
    """建（并返回）本次 runDir，同时把两条诊断开关落进环境（缺省才设，不覆盖调用方）。"""
    run_dir = Path(spec["runDir"]).resolve()
    run_dir.mkdir(parents=True, exist_ok=True)
    # 诊断工具：缺省打**事件级**日志（逐局派发/返回 + 在飞采样 + 阶段墙钟），
    # 供排查「CPU 满一阵又掉档」。`EVAL_TRACE_EVENTS=0` 可关（批量跑不想刷日志时）。
    os.environ.setdefault("EVAL_TRACE_EVENTS", "1")
    # 临时批次：EvalBoard 数据根指向本次 runDir（心跳/台账都不进控制台既有数据）
    os.environ.setdefault("EVALBOARD_DATA", str(run_dir / "evalboard"))
    return run_dir


def _course_once_knobs(course_path: str, spec: dict) -> _CourseKnobs | None:
    """课程正文 → 评估旋钮；`None` = 没有自定义关卡（调用方响亮退 2）。

    走 `load_course`（不是裸 JSONC 读取）：m1-eval 的课程可以只写
    `"level": "classic35"`，stages/difficulty/player 由关卡文件注入；这里必须与
    训练/评估同一解析面，否则 level 课程会被误判成「没有自定义关」。
    """
    from biz.course_resolve import load_course

    cfg = load_course(course_path)
    stages = (
        [s.model_dump() for s in cfg.stages] if isinstance(cfg.stages, list) else []
    )
    if not stages:
        return None
    rules = cfg.inference_rules
    return _CourseKnobs(
        stages=stages,
        max_ticks=int(cfg.max_ticks or spec.get("maxTicks") or 36000),
        lives=int(cfg.player.lives if cfg.player.lives is not None else 3),
        level=int(cfg.player.level if cfg.player.level is not None else 0),
        difficulty=str(cfg.difficulty or spec.get("difficulty") or "hard"),
        skip_steel_only_shots=bool(rules.skip_steel_only_shots),
        break_bricks_on_path=bool(rules.break_bricks_on_path),
        suppress_useless_fire=bool(rules.suppress_useless_fire),
        suppress_lead_miss_fire=bool(rules.suppress_lead_miss_fire),
    )


def _course_once_cfg(spec: dict) -> tuple[dict, list[dict]]:
    """分派配置 + 过门节点表（`--dist-nodes` 优先；`noNodes` / `localSlots` 只在内存里改）。"""
    import common.distribution

    # 配置文件：显式 --dist-nodes 优先（`load_dist_config` 接受路径），否则默认 rl-config.json
    cfg = dict(
        common.distribution.load_dist_config(
            str(spec.get("distCfgPath") or common.distribution.CONFIG_PATH)
        )
        or {}
    )
    if spec.get("noNodes"):
        cfg = {**cfg, "nodes": []}
    # 本机槽位：默认由配置决定（`policy.evalLocalSlots` → `EVAL_LOCAL_SLOTS_DEFAULT`，
    # 与 A/B/C 层同一来源）；调用方显式给了 --dist-local 时才在**内存里**覆盖
    # （绝不回写配置文件）。
    if spec.get("localSlots") is not None:
        policy = cfg.get("policy")
        cfg["policy"] = {**(policy if isinstance(policy, dict) else {}), "evalLocalSlots": int(spec["localSlots"])}
    nodes = [n for n in (cfg.get("nodes") or []) if n.get("enabled", True)]
    return cfg, nodes


def _course_once_args(spec: dict, knobs: _CourseKnobs) -> SimpleNamespace:
    """`BatchEvalRunner` 读的那袋旋钮（本机份额已在 cfg 里，不走 args.local_slots）。"""
    # args.local_slots 不用：本机份额已在上面解析进 cfg["policy"]["evalLocalSlots"]
    #（显式 spec.localSlots = TS 侧 configLocalSlots 的解析结果，含 rl.local_slots）
    args = SimpleNamespace(
        mode="per-tick", out="", eval_window_sec=float(spec.get("windowSec") or 86400)
    )
    # R2 事件 rung：手动 judge 由 TS 侧 --decision-events 驱动（缺席 = 老行为）；
    # BatchEvalRunner 经 self.args 取（与 distLocal 的内存覆盖不同，这是语义开关）。
    args.decision_events = bool(spec.get("decisionEvents"))
    # 决策周期 K（plan/k5-rhythm.plan.md）：手动 judge 由 TS 侧 --decision-k 驱动
    # （缺席/10 = 老行为；K≠10 时节点能力门在 BatchEvalRunner 内 fail-closed）。
    args.decision_k = int(spec.get("decisionK") or 10)
    # 评估/部署链的推理侧规则：来自**课程文件**的 `inference_rules` 块（默认全关）；
    # 只对 eval 生效，训练 rollout 不认（worker.cmd 无此开关）。
    args.skip_steel_only_shots = knobs.skip_steel_only_shots
    args.break_bricks_on_path = knobs.break_bricks_on_path
    args.suppress_useless_fire = knobs.suppress_useless_fire
    args.suppress_lead_miss_fire = knobs.suppress_lead_miss_fire
    # Hybrid opening：一次性课程评估 `--opening-connect`（TS 侧 spec）。
    # 走 eval_rule_kwargs 同时透传到本机 run_local_eval_game 与远端 fetch_task。
    args.opening_connect = bool(spec.get("openingConnect"))
    # intent target 规则（2026-11-29）：空 = nearest；defense 只对 policy=hier-option。
    args.target_mode = str(spec.get("targetMode") or "")
    # option 承诺时长（2026-12-03）：0/缺席 = 执行器默认 30；非 0 由 eval_rule_kwargs
    # 透传到本机 `--replan-ticks` 与远端 `?replan=`（节点拼同一旗标）。
    args.replan_ticks = int(spec.get("replanTicks") or 0)
    # E1 诊断臂（2026-12-03）：仅 intent-oracle 有意义，缺省 False。
    args.oracle_no_filter = bool(spec.get("oracleNoFilter"))
    args.oracle_fixed_intent = str(spec.get("oracleFixedIntent") or "")
    # option 纯委托诊断臂（2026-12-03）：hier-option 线专用。
    args.option_delegate = bool(spec.get("optionDelegate"))
    # option 条件强制槽诊断臂（2026-12-03）：`<when>:<slot>`；空 = 不干预。
    args.force_slot_when = str(spec.get("forceSlotWhen") or "")
    # option 条件强制意图诊断臂（2026-12-03）：`<when>:<INTENT>`；空 = 不干预。
    args.force_intent_when = str(spec.get("forceIntentWhen") or "")
    # P'-6.3 压力门（2026-12-03）：`race-gated` 的累计受压门 / 预热窗口；0 = 用 export 缺省。
    args.pressure_gate = float(spec.get("pressureGate") or 0)
    args.pressure_warmup = int(spec.get("pressureWarmup") or 0)
    # 击杀轨迹诊断（2026-12-03）：每 500 拍快照 killCount。
    args.kill_trace = bool(spec.get("killTrace"))
    # opening 全局臂（2026-12-03）：已连通的关也接管（缺省条件接管）。
    args.opening_all = bool(spec.get("openingAll"))
    # opening 方案 C（2026-12-03）：只接管移动。
    args.opening_move_only = bool(spec.get("openingMoveOnly"))
    # opening 方案 A（2026-12-03）：只在连续 N 拍零位移时接管。
    args.opening_stuck = int(spec.get("openingStuck") or 0)
    return args


def _course_once_units(units: list[dict], plan: _ExecPlan) -> None:
    """逐权重单元串行跑完（每单元一条连续派发流，B 层负责节点/重试/本机份额）。"""
    from trainer.batch_eval import ONESHOT_EVAL_KIND, BatchEvalRunner, RunnerSpec
    from trainer.dispatch_queue import RUN_ID

    for i, unit in enumerate(units):
        rl_path: str | None = None if plan.policy == "god" else str(unit["ckpt"])
        runner = BatchEvalRunner(
            RunnerSpec(
                bun=plan.bun,
                rl_path=rl_path,
                eval_log=plan.eval_log,
                args=plan.args,
                cfg=plan.cfg,
                batch=plan.batch,
                unit=unit,
                unit_idx=i,
                unit_of=len(units),
                run_id=RUN_ID,
                engine_epoch=plan.epoch,
                policy=plan.policy,
                # 专用权重桶（见 ONESHOT_EVAL_KIND）：训练作业每轮重写 'rollout' 桶，
                # 一次性评估那份固定权重会被节点侧的保留份数收敛扫掉（→ ENOENT/10054）。
                kind=ONESHOT_EVAL_KIND,
            )
        )
        t0 = time.time()
        res = runner.run()
        _log(
            f"[course-once] unit {i + 1}/{len(units)} {unit['rung']}: "
            f"settled={res.get('settled')}/{res.get('total')} dropped={res.get('dropped')} "
            f"({time.time() - t0:.1f}s)"
        )


def _mixed_spec_fingerprints(rows: list[dict]) -> list[str]:
    """一批行里出现的生效规格指纹（去重排序）。

    长度 > 1 = 跨口径混合（例如 defense 与 nearest 两条腿进了同一份账），聚合器必须拒收；
    缺键的行是旧报告（legacy），不参与判定。
    """
    return sorted({str(r["specFingerprint"]) for r in rows if r.get("specFingerprint")})


def _course_once_rows(
    spec: dict, eval_log: Path, meta: dict, n_stages: int, seed0: int, games: int
) -> tuple[list[dict], Path] | None:
    """B 层逐局账本 → 工具 JSONL（按 `id` 排序后在 `spec.out` 落盘）；无账本 ⇒ `None`。"""
    if not eval_log.exists():
        return None
    raw = [
        json.loads(line)
        for line in eval_log.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    rows = [_to_tool_row(r, meta, n_stages, seed0, games) for r in raw]
    # 跨口径拒收（P-A）：同一批 `--out` 里出现 >1 个生效规格指纹 ⇒ 不得合并成一份账。
    # 典型场景：同一批混了 defense/nearest 两条腿，或某个单元吃了旧 spec。
    fps = _mixed_spec_fingerprints(rows)
    if len(fps) > 1:
        _log(
            f"[course-once] MIXED evalSpec {fps} — 拒写 {spec['out']}"
            "（跨口径行不得同账合并；分两次跑或把口径对齐）"
        )
        return None
    rows.sort(key=lambda r: r["id"])
    out_path = Path(spec["out"]).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(
        "\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8"
    )
    return rows, out_path


def _course_once_report(rows: list[dict], out_path: Path, expected: int) -> int:
    """来源汇总 + 落盘行数 + 完整性判定（不完整 = 1；节点忙/不可达时属预期）。"""
    from trainer.batch_eval import data_root

    by_node: dict[str, int] = {}
    for r in rows:
        by_node[str(r["node"])] = by_node.get(str(r["node"]), 0) + 1
    provenance = ", ".join(f"{k}={v}" for k, v in sorted(by_node.items()))
    _log(f"[course-once] provenance: {provenance}（共 {len(rows)} 局）")
    _log(f"[course-once] wrote {len(rows)} rows -> {out_path} (evalboard data root {data_root()})")
    if len(rows) != expected:
        _log(f"[course-once] incomplete rows {len(rows)}/{expected} — 节点忙/不可达时属预期，重跑即可")
        return 1
    return 0


def main() -> int:
    spec = _course_once_spec()
    run_dir = _course_once_run_dir(spec)

    import common.codehash

    course_path = str(spec["course"])
    knobs = _course_once_knobs(course_path, spec)
    if knobs is None:
        _log(f"[course-once] course has no custom stages: {course_path}")
        return 2
    policy = str(spec.get("policy") or "nn")
    games = int(spec["games"])
    seed0 = int(spec.get("seed0") or 0)
    weights = [
        {"label": str(w["label"]), "path": str(w["path"])} for w in spec.get("weights") or []
    ]
    if policy != "god" and not weights:
        _log("[course-once] --policy nn needs at least one weight")
        return 2
    n_stages = len(knobs.stages)
    plan = _stage_plan(games, n_stages, seed0)

    cfg, nodes = _course_once_cfg(spec)
    _log(
        f"[course-once] course={course_path} stages={n_stages} games/weights={games} "
        f"policy={policy} weights={len(weights)} difficulty={knobs.difficulty} "
        f"max_ticks={knobs.max_ticks} lives={knobs.lives} level={knobs.level} "
        f"nodes={len(nodes)} runDir={run_dir} "
        f"skip_steel_only_shots={knobs.skip_steel_only_shots} "
        f"break_bricks_on_path={knobs.break_bricks_on_path} "
        f"suppress_useless_fire={knobs.suppress_useless_fire} "
        f"suppress_lead_miss_fire={knobs.suppress_lead_miss_fire}"
        + (f" targetMode={spec['targetMode']}" if spec.get("targetMode") else "")
        + (f" evalTargetMode={spec['evalTargetMode']}" if spec.get("evalTargetMode") else "")
        + (f" evalSpec={spec['evalSpec']}" if spec.get("evalSpec") else "")
    )

    eval_log = run_dir / "eval_log.jsonl"
    # 临时批次：每次运行都是干净的账（续跑靠显式 --resume，暂不提供）。
    _reset_run_ledgers(run_dir)
    batch = {
        "batch_id": f"adhoc-{spec.get('iterId') or int(time.time() * 1000)}",
        "iter": 0,
        "course": Path(course_path).stem,
        "policy": policy,
        "units": {},
    }
    args = _course_once_args(spec, knobs)
    bun = shutil.which("bun") or "bun"
    epoch = common.codehash.compute_engine_epoch()

    units, meta = build_course_units(
        CourseUnitsSpec(
            weights=weights if policy != "god" else [{"label": "god", "path": ""}],
            stages=knobs.stages,
            plan=plan,
            max_ticks=knobs.max_ticks,
            difficulty=knobs.difficulty,
            lives=knobs.lives,
            level=knobs.level,
        )
    )
    if not units:
        _log("[course-once] no pairs to evaluate (empty seed plan?)")
        return 2
    _log(
        f"[course-once] units={len(units)}（每权重一个连续单元，跨 {n_stages} 关）"
        f" games/weight={games}"
    )

    _course_once_units(
        units,
        _ExecPlan(
            bun=bun, eval_log=eval_log, args=args, cfg=cfg, batch=batch, epoch=epoch, policy=policy
        ),
    )

    got = _course_once_rows(spec, eval_log, meta, n_stages, seed0, games)
    if got is None:
        _log("[course-once] no rows written (all units deferred?)")
        return 1
    rows, out_path = got
    expected = games * (len(weights) if policy != "god" else 1)
    return _course_once_report(rows, out_path, expected)


if __name__ == "__main__":
    run_main(main)
