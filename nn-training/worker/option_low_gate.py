"""option_low_gate —— option-low 的 G3 闭环：哨兵/全量配对评估 → eval_log → pass/collapse。

唯一调用点 = `trainer/loop_round_steps.py::step_eval_join`（在 `step_export_weights`
之后跑，评的是本轮刚落盘的 W(it)）。本模块只做编排与**纯判定**，不碰训练语义：

- 哨兵 = `SENTINEL_PER_STAGE`(4) × 35 关 = 140 局（§15.2：哨兵不是判决）；
- 哨兵连续 2 个评估点 LCB>0 ⇒ 下一个评估点升级全量 700 局；
- 全量 LCB>0 ⇒ 停课 `option_low_g3_pass`；
- 连续 2 个评估点 `winRate < 0.35` 或 μ 熵 > 1.0 ⇒ 停课 `option_low_collapse`。

评估有两条腿（2026-12-01 起）：
1. **集群腿**（`run_cluster`）：每对 (stage, seed) 作为一个 `mode=eval-gate` 任务发到
   sampler 节点（两臂在节点内同 seed 跑完）；统计在**本模块**用逐局原始读数独立重算。
2. **本机腿**（`run`）：**单机**腿的唯一出路（`cfg.nodes` 为空），以及集群腿缺行时的
   **补缺**（`run_local_rows`，只跑缺的那几对）；仍走
   `tools/sim/eval-option-low-gate.ts --pass-mode g3`。

「集群这次跑不了」（槽满 / 零 capable / 权重没铺上）**不是**本机腿的活：`cfg.nodes` 登记了
节点就 `GateDeferred` 等下一轮，否则拿 trainer 宿主的核跑满 140 局会直接和 rollout 抢 CPU
（2026-12-02；`defer_when_cluster_unavailable`）。

为什么住在 `worker/`（不是 `trainer/`）：`trainer/` 只许编排模块（`tests/test_layering.py`），
本模块是训练栈的评估/落账面，纯逻辑 + 子进程/HTTP 调用，住 worker 层。本模块是 **L0**：
只依赖 stdlib 与 `common.*`，**不得** import `remote.weights_standard`（整份化在 trainer 侧）。

口径：G3 = 700 局配对 vs v6-contract 执行器，`LCB = 配对差均值 − 1.96×SE > 0`；
统计与 TS `pairedLcbPp` / `mcnemarExact` 同式（n=0 全 0、n=1 SE=0、ddof=1、两侧 log-space）。
"""

from __future__ import annotations

import json
import math
import queue
import subprocess
import threading
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path

from common import distribution, runtime
from common.codehash import check_code_hash
from common.codehash_ref import reference_code_hash
from common.hashing import sha256_file
from common.platform_utils import POPEN_NO_WINDOW
from common.proc import version_mm
from common.scheduling import node_id, sampler_nodes
from common.task_client import FetchTaskSpec, fetch_task
from common.weights_client import PushHooks, post_weights_parallel
from worker.eval_yield import eval_slot_cap

#: 哨兵局数/关（§15.2 微语料只能当哨兵，不当判决）。
SENTINEL_PER_STAGE = 4
#: 全量判决局数/关（35 关 × 20 = 700 局，G3 口径）。
FULL_PER_STAGE = 20
#: 哨兵连续通过几个评估点才升级全量。
SENTINEL_PASS_STREAK = 2
#: 坍塌阈值：干净评估 winRate 低于它、或 PPO μ 熵高于它，都记一个坍塌点。
COLLAPSE_WINRATE = 0.35
COLLAPSE_ENTROPY = 1.0
COLLAPSE_STREAK = 2
#: 固定评估面板（与 G3 判决同一批 (stage, seed)）。
SEED0 = 2000000001
STAGES = "2000-2034"
ALPHA = 0.5
#: 503 busy（`DistError.transient`）的背压退避：base × 2^(n-1)，上限 cap 秒。
#: 旧实现把 503 当普通失败，3 次就丢行（2026-12-02 实测：lr3e5 820 次 busy、缺 18/22 行，
#: 整批作废后本机重跑 140 行，一个评估点 17 分钟）。rollout 一轮占节点 10 分钟量级，
#: 3 次秒级重试注定打不进去 ⇒ busy 不计 attempts，只受 `budget_sec` 约束。
BUSY_BACKOFF_BASE_SEC = 0.5
BUSY_BACKOFF_CAP_SEC = 8.0


def _busy_backoff_sec(base: float, busy: int) -> float:
    """503 背压退避：`base × 2^(busy-1)`，上限 `BUSY_BACKOFF_CAP_SEC`。"""
    return min(base * (2.0 ** min(busy - 1, 5)), BUSY_BACKOFF_CAP_SEC)


@dataclass(frozen=True)
class GateRunSpec:
    """一次 gate 运行的输入（参数面 >7 ⇒ 收成一个对象，`python.refactor.md` P0-3）。"""

    it: int
    kind: str  # sentinel | full
    bun: str
    weights: Path
    option_weights: str
    level_path: Path
    out_dir: Path
    timeout_sec: float
    log: Callable[[str], None]
    course_fp: str = ""


class GateDeferredError(RuntimeError):
    """集群没有 free eval 槽（被 rollout 占满）：**不要 fallback**，本轮不评估、等下一轮。

    异步门禁（2026-12-02）专用。门禁与 rollout 并行时，节点槽按「rollout 绝对优先」分配；
    全员占满说明的不是「集群坏了」，而是「现在不该跑」。旧语义（fallback 本机）会在本机
    也正在跑 rollout 的时候，把两份负载叠在同一个 CPU 上。
    """


@dataclass(frozen=True)
class ClusterGateSpec:
    """集群腿的输入：权重字节/sha 已由 trainer 侧准备（本模块保持 L0，不碰 remote）。"""

    it: int
    kind: str
    iter_id: str
    course_fp: str
    stages: tuple[int, ...]
    stage_jsons: tuple[str, ...]
    seed0: int
    games_per_stage: int
    difficulty: str
    max_ticks: int
    lives: int | None
    player_level: int | None
    low_weights_bytes: bytes
    low_wver: str
    option_weights_bytes: bytes
    option_wver: str
    cfg: dict
    local_bun: str
    out_dir: Path
    timeout_sec: float
    log: Callable[[str], None]
    #: 混合系数 α（2026-12-02，零训练 α 扫描用）。缺省 = 历史口径 0.5（URL 逐字节不变）。
    #: α≠0.5 时要求节点持有 `optionLowAlphaSupport` 能力位：旧 agent 把 0.5 硬编码进
    #: argv，会静默产出别的一档的读数 —— trainer 侧 fail-closed 拒派，绝不混批。
    alpha: float = ALPHA
    #: 整批的总墙钟预算（秒）：超了立刻收口、不判决（对齐本机腿的 subprocess 超时）。
    budget_sec: float = 3600.0
    #: 集群腿「这次跑不了」时：True = 抛 `GateDeferred`（异步门禁、等下一轮），False =
    #: 返回 None（旧语义：调用方 fallback 本机）。默认 False 保旧行为，仅异步路径打开。
    #:
    #: 「跑不了」有三种，只有前两种该 defer：
    #:   ① 全节点零空闲槽（被 rollout 占满）—— 现在不该跑；
    #:   ② `cfg.nodes` **登记了**节点却零 capable（能力位/代码哈希/bun 版本不符）或两层
    #:      权重一个都没铺上 —— 配置/上游问题，等下一轮；
    #:   ③ `cfg.nodes` 为空 = 单机腿，没有集群可等 ⇒ **零 capable 时恒回落本机**（唯一出路）。
    #: ② 在旧语义下会拿 trainer 宿主的核去顶 140 局，与 rollout 抢同一个 CPU 池
    #: （2026-12-02 两腿每个评估点本机 140 局），故必须与 ③ 分开。
    defer_when_cluster_unavailable: bool = False
    #: 集群缺行时的**补缺**（不是全量重跑）：入参 = 缺失的 (stage, seed)，出参 = 同 schema 的
    #: gate 行（`stageId` / `seed` / `exec` / `low`）。生产 = 本机 `run_local_rows`（`--only`）；
    #: None 或补不齐 ⇒ `run_cluster` 仍返回 None（不判决），旧语义保留给单测与旧调用方。
    fill_missing: Callable[[tuple[tuple[int, int], ...]], Sequence[dict]] | None = None
    #: 503 背压退避的基数（秒）；测试置 0 免等待。上限恒为 `BUSY_BACKOFF_CAP_SEC`。
    busy_backoff_sec: float = BUSY_BACKOFF_BASE_SEC


@dataclass(frozen=True)
class ClusterGateHooks:
    """可注入的集群依赖（生产缺省 = 模块函数；单测用公开端口，不 monkeypatch 私有名）。"""

    capable_nodes: Callable[[ClusterGateSpec], list[tuple[dict, dict]]] | None = None
    post_layers: Callable[[list[dict], ClusterGateSpec], list[dict]] | None = None
    fetch_row: Callable[..., dict] | None = None
    slot_cap: Callable[[int, int], int] | None = None


@dataclass(frozen=True)
class GateOutcome:
    """一次 gate 运行的机器读数（summary.json 的切片 + 低臂逐局行）。"""

    it: int
    kind: str
    games: int
    low_wins: int
    low_win_rate: float
    exec_win_rate: float
    delta_pp: float
    lcb_pp: float
    mcnemar_p: float
    sec: float
    wver: str
    #: 低臂逐局行（写 eval_log 用；让 dashboard 的「干净评估」按同一 schema 聚合）。
    game_rows: tuple[dict, ...] = ()
    #: 逐局来源（节点 id 或 `local`）→ 局数。写进 `eval_summary.nodes`，让账本能回答
    #: 「这轮到底派没派出去」，不必靠 `sec`/目录名反推（旧实现硬编码 `{}`）。
    nodes: dict[str, int] = field(default_factory=dict)


def paired_lcb_pp(diffs: Sequence[float]) -> dict[str, float]:
    """逐对差的 95% 下界（pp）；与 TS `pairedLcbPp` 逐式一致。"""
    n = len(diffs)
    if n == 0:
        return {"meanPp": 0.0, "sePp": 0.0, "lcbPp": 0.0}
    mean = sum(diffs) / n
    if n < 2:
        return {"meanPp": mean * 100.0, "sePp": 0.0, "lcbPp": mean * 100.0}
    var_sum = sum((x - mean) ** 2 for x in diffs) / (n - 1)
    se = math.sqrt(var_sum / n)
    return {
        "meanPp": mean * 100.0,
        "sePp": se * 100.0,
        "lcbPp": (mean - 1.96 * se) * 100.0,
    }


def mcnemar_exact(b: int, c: int) -> float:
    """McNemar 精确二项检验（两侧；b/c = 不一致对数），与 TS 同 log-space 实现。"""
    n = b + c
    if n == 0:
        return 1.0
    m = min(b, c)
    logs = [
        math.lgamma(n + 1) - math.lgamma(k + 1) - math.lgamma(n - k + 1) - n * math.log(2)
        for k in range(m + 1)
    ]
    mx = max(logs)
    log_sum = mx + math.log(sum(math.exp(x - mx) for x in logs))
    return min(1.0, 2.0 * math.exp(log_sum))


def eval_row_of(
    low: dict,
    *,
    stage: int,
    seed: int,
    it: int,
    wver: str,
    course_fp: str,
    stamp: str | None = None,
) -> dict:
    """两臂行里的低臂 → eval_log 的逐局 `eval` 行（本机/集群共用同一 schema）。"""
    return {
        "event": "eval",
        "iter": it,
        "wver": wver,
        "time": stamp or time.strftime("%Y-%m-%d %H:%M:%S"),
        "stage": stage,
        "seed": seed,
        "outcome": low.get("outcome"),
        "win": bool(low.get("win")),
        "ticks": low.get("ticks"),
        "kills": low.get("kills"),
        "playerHits": low.get("playerHits"),
        "playerDamageTaken": low.get("playerDamageTaken"),
        "playerShots": low.get("playerShots"),
        "score": low.get("score"),
        "course_fp": course_fp,
        "gate": "G3-option-low",
    }


def _game_rows(rows_path: Path, it: int, wver: str, course_fp: str) -> tuple[dict, ...]:
    """`rows.jsonl` → eval_log 的逐局 `eval` 行（只取**低臂**；dashboard 的同一 schema）。"""
    if not rows_path.is_file():
        return ()
    out: list[dict] = []
    stamp = time.strftime("%Y-%m-%d %H:%M:%S")
    for line in rows_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            r = json.loads(line)
            low = r.get("low") or {}
            out.append(
                eval_row_of(
                    low,
                    stage=int(r.get("stageId", 0) or 0),
                    seed=int(r.get("seed", 0) or 0),
                    it=it,
                    wver=wver,
                    course_fp=course_fp,
                    stamp=stamp,
                )
            )
        except (TypeError, ValueError, json.JSONDecodeError):
            continue
    return tuple(out)


def _gate_cmd(
    *,
    bun: str,
    weights: Path | str,
    option_weights: str,
    level_path: Path | str,
    out_dir: Path | str,
    per_stage: int,
    only: Sequence[str] = (),
) -> list[str]:
    """本机 gate 子进程命令（全量与补缺同一条，唯一差异 = `--only`）。"""
    cmd = [
        bun,
        "tools/sim/eval-option-low-gate.ts",
        "--low-weights",
        str(weights),
        "--option-weights",
        option_weights,
        "--level",
        str(level_path),
        "--stages",
        STAGES,
        "--games-per-stage",
        str(per_stage),
        "--seed0",
        str(SEED0),
        "--alpha",
        str(ALPHA),
        "--pass-mode",
        "g3",
        "--out",
        str(out_dir),
    ]
    if only:
        cmd += ["--only", ",".join(only)]
    return cmd


def run_local_rows(
    spec: GateRunSpec,
    tasks: Sequence[tuple[int, int]],
) -> tuple[dict, ...]:
    """本机补缺：只跑 `spec` 面板里指定的 (stage, seed)（`--only`），返回同 schema 的 gate 行。

    由 `ClusterGateSpec.fill_missing` 调用。旧语义「缺一行 ⇒ 本机重跑 140 行」在
    2026-12-02 实测把 17 分钟的评估点拖成常态（缺 18 行 → 本机 587s）。失败/不全
    一律返回空，由调用方按「不判决」处理（下一评估点重试）。
    """
    if not tasks:
        return ()
    per_stage = FULL_PER_STAGE if spec.kind == "full" else SENTINEL_PER_STAGE
    only = tuple(f"{int(stage)}:{int(seed)}" for stage, seed in tasks)
    cmd = _gate_cmd(
        bun=spec.bun,
        weights=spec.weights,
        option_weights=spec.option_weights,
        level_path=spec.level_path,
        out_dir=spec.out_dir,
        per_stage=per_stage,
        only=only,
    )
    log = spec.log
    log(f"[gate-ol] local fill: {len(only)} 行 → {spec.out_dir.name}")
    try:
        p = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=spec.timeout_sec,
            **POPEN_NO_WINDOW,
        )
    except (OSError, subprocess.TimeoutExpired) as e:
        log(f"[gate-ol] local fill 运行失败：{e!r} —— 不判决")
        return ()
    rows_path = spec.out_dir / "rows.jsonl"
    if not rows_path.is_file():
        log(f"[gate-ol] local fill 无 rows.jsonl（exit={p.returncode}）—— 不判决")
        return ()
    wanted = {(int(stage), int(seed)) for stage, seed in tasks}
    out: list[dict] = []
    try:
        for line in rows_path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            r = json.loads(line)
            if (int(r.get("stageId", -1)), int(r.get("seed", -1))) in wanted:
                out.append(r)
    except (TypeError, ValueError, json.JSONDecodeError) as e:
        log(f"[gate-ol] local fill rows 不可读：{e!r} —— 不判决")
        return ()
    log(f"[gate-ol] local fill 落 {len(out)}/{len(only)} 行")
    return tuple(out)


def run(spec: GateRunSpec) -> GateOutcome | None:
    """跑一次全量 `eval-option-low-gate.ts --pass-mode g3`；失败返回 None（不判决）。"""
    per_stage = FULL_PER_STAGE if spec.kind == "full" else SENTINEL_PER_STAGE
    cmd = _gate_cmd(
        bun=spec.bun,
        weights=spec.weights,
        option_weights=spec.option_weights,
        level_path=spec.level_path,
        out_dir=spec.out_dir,
        per_stage=per_stage,
    )
    spec.log(
        f"[run_rl] option-low G3 {spec.kind} it{spec.it}: "
        f"{per_stage}/stage × 35 = {per_stage * 35} 局（固定面板 seed0={SEED0}）..."
    )
    try:
        p = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=spec.timeout_sec,
            **POPEN_NO_WINDOW,
        )
    except (OSError, subprocess.TimeoutExpired) as e:
        spec.log(f"[run_rl] option-low G3 it{spec.it} 运行失败：{e!r} —— 不判决，下一评估点重试")
        return None
    for line in ((p.stdout or "") + (p.stderr or "")).strip().splitlines()[-6:]:
        spec.log(f"[gate-ol] {line}")
    summary_path = spec.out_dir / "summary.json"
    if not summary_path.is_file():
        spec.log(
            f"[run_rl] option-low G3 it{spec.it}: 无 summary.json（exit={p.returncode}）—— 不判决"
        )
        return None
    try:
        s = json.loads(summary_path.read_text(encoding="utf-8"))
        wver = sha256_file(spec.weights)[:16]
        if int(s.get("games", 0) or 0) != per_stage * 35:
            spec.log(
                f"[run_rl] option-low G3 it{spec.it}: summary games={s.get('games')!r} "
                f"!= {per_stage * 35} —— 不判决"
            )
            return None
        return GateOutcome(
            it=spec.it,
            kind=spec.kind,
            games=int(s.get("games", 0) or 0),
            low_wins=int(s.get("lowWins", 0) or 0),
            low_win_rate=float(s.get("lowWinRate", 0.0) or 0.0),
            exec_win_rate=float(s.get("execWinRate", 0.0) or 0.0),
            delta_pp=float(s.get("deltaPp", 0.0) or 0.0),
            lcb_pp=float(s.get("lcbPp", 0.0) or 0.0),
            mcnemar_p=float(s.get("mcnemarP", 1.0) or 1.0),
            # 墙钟秒不在本模块读（test_wall_clock_budget 只许按文件登记）：0.0 = 未知。
            sec=0.0,
            wver=wver,
            game_rows=_game_rows(spec.out_dir / "rows.jsonl", spec.it, wver, spec.course_fp),
            nodes={"local": int(s.get("games", 0) or 0)},
        )
    except (TypeError, ValueError, OSError, json.JSONDecodeError) as e:
        spec.log(f"[run_rl] option-low G3 it{spec.it}: summary 不可读/字段非法 {e!r}")
        return None


def _policy_of(spec: ClusterGateSpec) -> dict:
    policy = spec.cfg.get("policy") if isinstance(spec.cfg, dict) else None
    return policy if isinstance(policy, dict) else {}


def _capable_nodes(
    spec: ClusterGateSpec,
    *,
    probe: Callable[..., list[dict | None]] | None = None,
    resolve_hash: Callable[[list, list], str] | None = None,
) -> list[tuple[dict, dict]]:
    """ping + 能力位 + codeHash + bun 版本门；返回 (node, ping)。

    参考 codeHash 必须走 `reference_code_hash`（**self 自报**，DECISIONS
    §2026-11-15-goalnn-self-codehash-reference）：工作区有未提交改动时，
    `compute_code_hash()` 算的是「还没人在跑的那份」，会把整个集群判成代码不符
    （rollout / eval 两条腿同口径，见 `trainer/dispatch.py` / `eval_dispatch.py`）。

    `probe` / `resolve_hash` 是给单测的注入缝（默认 = 生产函数）：本文件的
    whitebox 基线为 0，行为用例不得 monkeypatch 模块私有名。
    """
    nodes = sampler_nodes(spec.cfg.get("nodes") if isinstance(spec.cfg, dict) else None)
    if not nodes:
        return []
    timeout = distribution.status_timeout_of(_policy_of(spec))
    pings = (probe or distribution.ping_nodes_parallel)(nodes, timeout=timeout)
    probes = [(node_id(nd), ping) for nd, ping in zip(nodes, pings, strict=True)]
    expected = (resolve_hash or reference_code_hash)(nodes, probes)
    out: list[tuple[dict, dict]] = []
    for nd, ping in zip(nodes, pings, strict=True):
        nid = node_id(nd)
        if ping is None:
            spec.log(f"[gate-ol] node {nid}: ping 失败/超时 — 跳过")
            continue
        if not ping.get("evalSupport") or not ping.get("optionLowGateSupport"):
            spec.log(f"[gate-ol] node {nid}: 缺 eval/optionLowGate 能力位 — 跳过")
            continue
        if not ping.get("stageJsonSupport"):
            spec.log(f"[gate-ol] node {nid}: 缺 stageJsonSupport — 跳过")
            continue
        # α≠0.5 必须节点支持 `?optionAlpha=`（旧 agent 把 0.5 硬编码进 argv）。
        if abs(spec.alpha - ALPHA) > 1e-9 and not ping.get("optionLowAlphaSupport"):
            spec.log(
                f"[gate-ol] node {nid}: 缺 optionLowAlphaSupport（请求 α={spec.alpha:g}）"
                " — 跳过（旧 agent 会静默按 0.5 跑）"
            )
            continue
        why = check_code_hash(ping, expected)
        if why:
            spec.log(f"[gate-ol] node {nid}: {why} — 跳过")
            continue
        if spec.local_bun:
            got = str(ping.get("bunVersion", "?"))
            if version_mm(got) != version_mm(spec.local_bun):
                spec.log(f"[gate-ol] node {nid}: bun {got} != local {spec.local_bun} — 跳过")
                continue
        out.append((nd, ping))
    return out


def _post_layer(
    nodes: list[dict],
    spec: ClusterGateSpec,
    *,
    kind: str,
    wver: str,
    weights_bytes: bytes,
) -> list[dict]:
    timeout = min(300.0, max(60.0, spec.timeout_sec))
    return post_weights_parallel(
        nodes,
        spec.iter_id,
        wver,
        weights_bytes,
        timeout=timeout,
        kind=kind,
        hooks=PushHooks(log=spec.log),
    )


def _post_layers(nodes: list[dict], spec: ClusterGateSpec) -> list[dict]:
    low = _post_layer(
        nodes, spec, kind="eval", wver=spec.low_wver, weights_bytes=spec.low_weights_bytes
    )
    opt = _post_layer(
        nodes, spec, kind="option", wver=spec.option_wver, weights_bytes=spec.option_weights_bytes
    )
    opt_ids = {node_id(n) for n in opt}
    alive = [n for n in low if node_id(n) in opt_ids]
    spec.log(f"[gate-ol] weights ready on {len(alive)}/{len(nodes)} nodes")
    return alive


def _auth_key(node: dict) -> str:
    return str(node.get("key") if node.get("key") is not None else node.get("authKey", ""))


def row_task_spec(
    node: dict, spec: ClusterGateSpec, *, stage: int, seed: int, stage_json: str
) -> FetchTaskSpec:
    """一行 gate 任务的 `FetchTaskSpec`（纯函数：单测直接对拍，不必打 HTTP）。"""
    return FetchTaskSpec(
        url=str(node.get("url") or ""),
        auth_key=_auth_key(node),
        iter_id=spec.iter_id,
        wver=spec.low_wver,
        stage=stage,
        seed=seed,
        max_ticks=spec.max_ticks,
        difficulty=spec.difficulty,
        timeout=spec.timeout_sec,
        mode="eval-gate",
        kind="eval",
        stage_json=stage_json,
        lives_override=spec.lives,
        player_level=spec.player_level,
        course_fp=spec.course_fp,
        option_wver=spec.option_wver,
        option_kind="option",
        # α 偏离历史口径才下发（0.5 = 缺省 ⇒ 旧 URL 逐字节不变）。
        option_alpha=spec.alpha if abs(spec.alpha - ALPHA) > 1e-9 else None,
    )


def _fetch_row(
    node: dict, spec: ClusterGateSpec, *, stage: int, seed: int, stage_json: str
) -> dict:
    """取一行；校验 manifest 与两臂形状，任何不符都抛 ValueError（调用方记缺失）。"""
    manifest, files = fetch_task(
        row_task_spec(node, spec, stage=stage, seed=seed, stage_json=stage_json)
    )
    if manifest.get("mode") != "eval-gate":
        raise ValueError(f"manifest mode={manifest.get('mode')!r}")
    if int(manifest.get("stage", -1)) != stage or int(manifest.get("seed", -1)) != seed:
        raise ValueError("manifest stage/seed mismatch")
    if str(manifest.get("wver", "")) != spec.low_wver:
        raise ValueError("manifest wver mismatch")
    if str(manifest.get("option_wver", "")) != spec.option_wver:
        raise ValueError("manifest option_wver mismatch")
    raw = files.get("gate_row.json")
    if raw is None:
        raise ValueError("missing gate_row.json")
    if isinstance(raw, str):
        raw = raw.encode()
    row = json.loads(bytes(raw).decode("utf-8"))
    if not isinstance(row, dict):
        raise ValueError("gate row is not an object")
    if int(row.get("stageId", -1)) != stage or int(row.get("seed", -1)) != seed:
        raise ValueError("gate row stage/seed mismatch")
    if not isinstance(row.get("exec"), dict) or not isinstance(row.get("low"), dict):
        raise ValueError("gate row missing arms")
    return row


def _write_audit(out_dir: Path, rows: list[dict], summary: dict) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "rows.jsonl").write_text(
        "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8"
    )
    (out_dir / "summary.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8"
    )


def _repost_weights_once(
    node: dict,
    spec: ClusterGateSpec,
    post_layers: Callable[[list[dict], ClusterGateSpec], list[dict]],
    reposted: set[str],
    lock: threading.Lock,
) -> None:
    """409 只重发**该节点**一次：每行都全池重发 = 一次节点重启打出几百次权重 POST。"""
    nid = node_id(node)
    with lock:
        if nid in reposted:
            return
        reposted.add(nid)
    post_layers([node], spec)


def _fetch_rows(
    spec: ClusterGateSpec,
    pool: list[tuple[dict, int]],
    tasks: list[tuple[int, int, str]],
    fetch_row: Callable[..., dict],
    post_layers: Callable[[list[dict], ClusterGateSpec], list[dict]],
) -> tuple[list[dict | None], float, dict[int, str]]:
    """按**每节点槽位**派发（共享队列 + 每节点 free 个消费者），每行最多 3 次**非瞬时**失败。

    为什么不是「总线程池 + 轮转选节点」（2026-12-01 评审）：总槽数 = Σfree 只限总量，
    free=1 的节点仍可能一次拿到 slots/节点数 条任务，把 rollout 的算力抢走。
    共享队列让每台节点的在飞数**严格 ≤ 它的 free**；某节点慢/挂也不会堵住别的节点。

    预算/终止（同一次评审）：整批受 `spec.budget_sec` 约束（超时即收口、不判决）；
    `FATAL_TASK_HTTP`（400/401/403）是协议错，立即停派（重试只会把同一个错打满 700 次）。

    瞬时失败（`DistError.transient`：503 busy / 5xx / 超时）**不**消耗 attempts，按节点
    指数退避后回队，只受 `budget_sec` 兜底（2026-12-02：rollout 占节点是 10 分钟量级，
    3 次秒级重试会把 18/22 行打成永久缺失 ⇒ 整批作废 + 本机全量重跑）。

    返回 `(逐行结果, 墙钟, 行号→节点 id)`；node_of 供 `_aggregate_rows` 写 `nodes` 读数。
    """
    n = len(tasks)
    results: list[dict | None] = [None] * n
    attempts = [0] * n
    node_of: dict[int, str] = {}
    pending: queue.Queue[int] = queue.Queue()
    for i in range(n):
        pending.put(i)
    left = [n]
    left_lock = threading.Lock()
    abort = threading.Event()
    repost_lock = threading.Lock()
    reposted: set[str] = set()

    def _gate_settle(i: int) -> None:
        with left_lock:
            left[0] -= 1

    def _settled() -> bool:
        with left_lock:
            return left[0] <= 0

    total_slots = max(1, sum(free for _nd, free in pool))
    with runtime.Runtime(scope="gate-ol-cluster", workers=total_slots) as rt:
        started = rt.monotonic()
        deadline = started + spec.budget_sec

        def _gate_try_row(node: dict, i: int, busy: int) -> int:
            """跑一次；返回新的连续 busy 计数（0 = 结果已结算或非瞬时失败）。

            True/False 的旧语义（是否结算）由「是否调用 `_gate_settle`」承担；调用方
            只关心 busy streak，用来算下一次退避。
            """
            if abort.is_set():
                _gate_settle(i)
                return 0
            stage, seed, stage_json = tasks[i]
            remain = deadline - rt.monotonic()
            if remain <= 0:
                if not abort.is_set():
                    abort.set()
                    with left_lock:
                        done = n - left[0]
                    spec.log(
                        f"[gate-ol] cluster budget {spec.budget_sec:.0f}s exhausted — "
                        f"abort（{done}/{n} settled）"
                    )
                _gate_settle(i)
                return 0
            attempt_spec = replace(spec, timeout_sec=max(1.0, min(spec.timeout_sec, remain)))
            try:
                results[i] = fetch_row(
                    node, attempt_spec, stage=stage, seed=seed, stage_json=stage_json
                )
            except distribution.DistError as e:
                if e.status in distribution.FATAL_TASK_HTTP:
                    if not abort.is_set():
                        abort.set()
                        spec.log(
                            f"[gate-ol] s{stage}/seed{seed} node={node_id(node)}: "
                            f"fatal {e.status} {str(e.reason)[:120]} — 停止派发（协议错不重试）"
                        )
                    _gate_settle(i)
                    return 0
                if e.status == 409:
                    _repost_weights_once(node, spec, post_layers, reposted, repost_lock)
                # 瞬时（503 busy / 5xx / 超时）= 背压：不计 attempts，退避后回队。
                # 判据用 DistError.transient（common/task_client 已在 503/5xx 置位），
                # 不在调用方做状态码字符串匹配。
                if e.transient or e.status == 503:
                    busy += 1
                    delay = _busy_backoff_sec(spec.busy_backoff_sec, busy)
                    spec.log(
                        f"[gate-ol] s{stage}/seed{seed} node={node_id(node)} busy×{busy}: "
                        f"{e.status} {str(e.reason)[:80]} — backoff {delay:.1f}s"
                    )
                    if abort.wait(delay):
                        _gate_settle(i)
                        return 0
                    pending.put(i)
                    return busy
                attempts[i] += 1
                spec.log(
                    f"[gate-ol] s{stage}/seed{seed} node={node_id(node)} "
                    f"attempt{attempts[i]}: {e.status} {str(e.reason)[:160]}"
                )
            except (ValueError, KeyError, TypeError, json.JSONDecodeError) as e:
                attempts[i] += 1
                spec.log(
                    f"[gate-ol] s{stage}/seed{seed} node={node_id(node)} "
                    f"attempt{attempts[i]}: bad row {e!r}"
                )
            else:
                node_of[i] = node_id(node)
                _gate_settle(i)
                return 0
            if attempts[i] >= 3:
                spec.log(f"[gate-ol] s{stage}/seed{seed}: gave up after {attempts[i]} attempts")
                _gate_settle(i)
                return 0
            pending.put(i)
            return 0

        def _consume(node: dict) -> None:
            busy = 0
            while not abort.is_set() and not _settled():
                try:
                    i = pending.get(timeout=0.2)
                except queue.Empty:
                    continue
                if _settled() or abort.is_set():
                    return
                busy = _gate_try_row(node, i, busy)

        assignments = [nd for nd, free in pool for _ in range(max(1, free))]
        rt.map(_consume, assignments, workers=max(1, len(assignments)))
        elapsed = rt.monotonic() - started
    return results, round(elapsed, 1), node_of


def _merge_rows(
    rows: list[dict],
    sources: list[str],
    filled: Sequence[dict],
    expected: set[tuple[int, int]],
) -> tuple[list[dict], list[str]]:
    """集群行 + 本机补缺行 → 按 (stageId, seed) 去重、只留面板内的行。

    集群行优先（先入 seen）；补缺行必须两臂齐全（`exec`/`low` 都是对象），否则丢弃
    —— 半行会让 `_aggregate_rows` 的配对统计失真。
    """
    out_rows: list[dict] = []
    out_src: list[str] = []
    seen: set[tuple[int, int]] = set()
    for i, r in enumerate(rows):
        key = (int(r["stageId"]), int(r["seed"]))
        if key in seen or key not in expected:
            continue
        seen.add(key)
        out_rows.append(r)
        out_src.append(sources[i] if i < len(sources) else "")
    for r in filled:
        try:
            key = (int(r.get("stageId", -1)), int(r.get("seed", -1)))
        except (TypeError, ValueError):
            continue
        if key in seen or key not in expected:
            continue
        if not isinstance(r.get("exec"), dict) or not isinstance(r.get("low"), dict):
            continue
        seen.add(key)
        out_rows.append(r)
        out_src.append("local")
    return out_rows, out_src


def _aggregate_rows(
    spec: ClusterGateSpec,
    rows: list[dict],
    elapsed: float,
    sources: Sequence[str] = (),
) -> GateOutcome:
    """逐局原始读数 → GateOutcome + 审计文件（不信任节点自报 summary）。

    `sources` 与 `rows` 等长（节点 id 或 `local`）；空则 `nodes` 记 `{}`（兼容旧调用）。
    """

    def won(row: dict, arm: str) -> bool:
        return bool((row.get(arm) or {}).get("win"))

    low_wins = sum(1 for r in rows if won(r, "low"))
    exec_wins = sum(1 for r in rows if won(r, "exec"))
    diffs = [int(won(r, "low")) - int(won(r, "exec")) for r in rows]
    stats = paired_lcb_pp(diffs)
    only_exec = sum(1 for r in rows if won(r, "exec") and not won(r, "low"))
    only_low = sum(1 for r in rows if won(r, "low") and not won(r, "exec"))
    # 与 TS `summary.json` 同精度（本机腿读的是那份的 toFixed 值）：LCB/胜率在
    # ±0.005pp 附近时，两条腿的 `decide()` 才不会给出相反判决（2026-12-01 评审）。
    low_rate = round(low_wins / len(rows), 4)
    exec_rate = round(exec_wins / len(rows), 4)
    delta_pp = round(stats["meanPp"], 2)
    lcb_pp = round(stats["lcbPp"], 2)
    p = round(mcnemar_exact(only_exec, only_low), 6)
    wver = spec.low_wver[:16]
    node_counts: dict[str, int] = {}
    for src in sources:
        if src:
            node_counts[src] = node_counts.get(src, 0) + 1
    nodes = dict(sorted(node_counts.items()))
    game_rows = tuple(
        eval_row_of(
            r.get("low") or {},
            stage=int(r["stageId"]),
            seed=int(r["seed"]),
            it=spec.it,
            wver=wver,
            course_fp=spec.course_fp,
        )
        for r in rows
    )
    summary = {
        "gate": "G3-option-low",
        "gateKind": spec.kind,
        "cluster": True,
        "games": len(rows),
        "execWins": exec_wins,
        "lowWins": low_wins,
        "execWinRate": exec_rate,
        "lowWinRate": low_rate,
        "deltaPp": delta_pp,
        "pairedDiffPp": delta_pp,
        "pairedSePp": round(stats["sePp"], 2),
        "lcbPp": lcb_pp,
        "mcnemarP": p,
        "elapsedSec": elapsed,
        "wver": wver,
        "option_wver": spec.option_wver,
        "nodes": nodes,
    }
    try:
        _write_audit(spec.out_dir, rows, summary)
    except OSError as e:
        spec.log(f"[gate-ol] audit write failed: {e!r}")
    spec.log(
        f"[gate-ol] cluster done: low {low_wins}/{len(rows)} exec {exec_wins}/{len(rows)} "
        f"Δ={delta_pp:+.2f}pp LCB={lcb_pp:+.2f}pp p={p:.4f} ({elapsed}s)"
    )
    return GateOutcome(
        it=spec.it,
        kind=spec.kind,
        games=len(rows),
        low_wins=low_wins,
        low_win_rate=low_rate,
        exec_win_rate=exec_rate,
        delta_pp=delta_pp,
        lcb_pp=lcb_pp,
        mcnemar_p=p,
        sec=elapsed,
        wver=wver,
        game_rows=game_rows,
        nodes=nodes,
    )


def run_cluster(spec: ClusterGateSpec, hooks: ClusterGateHooks | None = None) -> GateOutcome | None:
    """集群腿：capable 节点 + 两层权重 + 逐对两臂；任何缺行 ⇒ None（不判决）。

    三条「集群这次跑不了」的出口按 `defer_when_cluster_unavailable` 分流：登记了节点
    ⇒ `GateDeferredError`（不判决、不占本机，下一评估点重试）；单机腿（`cfg.nodes` 空）
    ⇒ 返回 None，由调用方本机兜底 —— 那是无集群时唯一的评估出路。
    """
    expected = len(spec.stages) * spec.games_per_stage
    if len(spec.stage_jsons) != len(spec.stages) or expected <= 0:
        spec.log("[gate-ol] cluster: invalid stage/spec shape —— local fallback")
        return None
    capable_fn = (hooks.capable_nodes if hooks else None) or _capable_nodes
    post_fn = (hooks.post_layers if hooks else None) or _post_layers
    fetch_fn = (hooks.fetch_row if hooks else None) or _fetch_row
    slot_fn = (hooks.slot_cap if hooks else None) or eval_slot_cap
    # 「有没有集群可等」的唯一判据 = cfg 里登记的节点表（不是 capable —— capable 为空
    # 恰恰是本节要区分的两种情形之一）。
    registered = sampler_nodes(spec.cfg.get("nodes") if isinstance(spec.cfg, dict) else None)
    can_wait = bool(registered) and spec.defer_when_cluster_unavailable
    capable = capable_fn(spec)
    if not capable:
        if can_wait:
            spec.log(
                f"[gate-ol] {len(registered)} 个节点登记在 cfg 但零 capable"
                "（能力位/代码哈希/bun 版本）—— 本轮不评估（不拿本机 CPU 顶），等下一轮"
            )
            raise GateDeferredError("no capable node")
        spec.log("[gate-ol] no capable node — local fallback")
        return None
    # 每节点单独限流：被 rollout 占满的节点即使总槽 >0 也不能塞 gate 任务。
    pool: list[tuple[dict, dict, int]] = []
    for nd, ping in capable:
        free = slot_fn(
            int(ping.get("concurrency") or ping.get("workers") or 1),
            int(ping.get("inflight") or 0),
        )
        if free > 0:
            pool.append((nd, ping, free))
        else:
            spec.log(f"[gate-ol] node {node_id(nd)}: 0 free eval slot — 跳过")
    if not pool:
        if spec.defer_when_cluster_unavailable:
            spec.log("[gate-ol] no free eval slots （rollout 占满）— 本轮不评估（等下一轮）")
            raise GateDeferredError("no free eval slots")
        spec.log("[gate-ol] no free eval slots （rollout 占满）— local fallback")
        return None
    nodes = [nd for nd, _p, _s in pool]
    alive = post_fn(nodes, spec)
    if not alive:
        if can_wait:
            spec.log("[gate-ol] weights not ready on any node —— 本轮不评估（不拿本机 CPU 顶）")
            raise GateDeferredError("weights not ready")
        spec.log("[gate-ol] weights not ready on any node — local fallback")
        return None
    alive_ids = {node_id(nd) for nd in alive}
    sched = [(nd, free) for nd, _p, free in pool if node_id(nd) in alive_ids]
    slots = sum(free for _nd, free in sched)
    spec.log(
        f"[gate-ol] cluster {spec.kind} it{spec.it} α={spec.alpha:g}: {expected} rows ×2 arms, "
        f"nodes={len(sched)} slots={min(slots, expected)} budget={spec.budget_sec:.0f}s"
    )
    tasks = [
        (stage, spec.seed0 + g, spec.stage_jsons[i])
        for i, stage in enumerate(spec.stages)
        for g in range(spec.games_per_stage)
    ]
    results, elapsed, node_of = _fetch_rows(spec, sched, tasks, fetch_fn, post_fn)
    rows = [r for r in results if r is not None]
    sources = [node_of.get(i, "") for i, r in enumerate(results) if r is not None]
    missing = [(tasks[i][0], tasks[i][1]) for i, r in enumerate(results) if r is None]
    if missing and spec.fill_missing is not None:
        spec.log(
            f"[gate-ol] cluster missing rows: {len(rows)}/{expected} "
            f"— 本机补 {len(missing)} 行（不整批重跑）"
        )
        try:
            filled = spec.fill_missing(tuple(missing))
        except (OSError, ValueError, RuntimeError) as e:
            filled = ()
            spec.log(f"[gate-ol] local fill 失败：{e!r} —— 不判决")
        expected_keys = {
            (stage, spec.seed0 + g) for stage in spec.stages for g in range(spec.games_per_stage)
        }
        rows, sources = _merge_rows(rows, sources, filled, expected_keys)
    if len(rows) != expected:
        spec.log(f"[gate-ol] cluster missing rows: {len(rows)}/{expected} —— 不判决")
        return None
    return _aggregate_rows(spec, rows, elapsed, sources)


def decide(
    outcome: GateOutcome,
    sentinel_streak: int,
    collapse_streak: int,
    entropy: float | None,
) -> tuple[int, int, tuple[str, str] | None]:
    """纯判定：返回 (新哨兵连击, 新坍塌连击, 停车原因 or None)。"""
    collapse = outcome.low_win_rate < COLLAPSE_WINRATE or (
        entropy is not None and entropy > COLLAPSE_ENTROPY
    )
    new_collapse = collapse_streak + 1 if collapse else 0
    stop: tuple[str, str] | None = None
    if outcome.kind == "full":
        new_sentinel = 0
        if outcome.lcb_pp > 0:
            stop = (
                "option_low_g3_pass",
                f"it{outcome.it} 全量 {outcome.games} 局 LCB={outcome.lcb_pp:+.2f}pp > 0（G3 达标）",
            )
    else:
        new_sentinel = sentinel_streak + 1 if outcome.lcb_pp > 0 else 0
    if stop is None and new_collapse >= COLLAPSE_STREAK:
        stop = (
            "option_low_collapse",
            f"连续 {new_collapse} 个评估点 winRate<{COLLAPSE_WINRATE} 或 μ 熵>{COLLAPSE_ENTROPY}"
            f"（it{outcome.it} winRate={outcome.low_win_rate:.1%}, entropy={entropy}）",
        )
    return new_sentinel, new_collapse, stop


def summary_row(outcome: GateOutcome, *, course_fp: str, entropy: float | None) -> dict:
    """`eval_log.jsonl` 的 `eval_summary` 行（与 M1 同一 schema；G3 读数走附加键）。"""
    return {
        "event": "eval_summary",
        "iter": outcome.it,
        "wver": outcome.wver,
        "time": time.strftime("%Y-%m-%d %H:%M:%S"),
        "sec": outcome.sec,
        "games": outcome.games,
        "wins": outcome.low_wins,
        "winRate": outcome.low_win_rate,
        "clears": outcome.low_wins,
        "clearRate": outcome.low_win_rate,
        "outcomes": {"stage_clear": outcome.low_wins, "other": outcome.games - outcome.low_wins},
        "dropped": 0,
        "never_dispatched": 0,
        "lost": 0,
        "carried": 0,
        "left_pending": 0,
        "close_reason": "option_low_g3",
        "eval_tail_race_grants": 0,
        "eval_dup_games": 0,
        "frozenSec": 0.0,
        "missing": [],
        "rolloutWinRate": None,
        "nodes": dict(outcome.nodes),
        "course_fp": course_fp,
        # ---- G3 附加面（dashboard 的干净评估表直读）----
        "gate": "G3-option-low",
        "gateKind": outcome.kind,
        "execWinRate": outcome.exec_win_rate,
        "deltaPp": outcome.delta_pp,
        "lcbPp": outcome.lcb_pp,
        "mcnemarP": outcome.mcnemar_p,
        "entropy": entropy,
    }


__all__ = [
    "COLLAPSE_ENTROPY",
    "COLLAPSE_STREAK",
    "COLLAPSE_WINRATE",
    "FULL_PER_STAGE",
    "SENTINEL_PASS_STREAK",
    "SENTINEL_PER_STAGE",
    "ClusterGateSpec",
    "GateOutcome",
    "GateRunSpec",
    "decide",
    "eval_row_of",
    "mcnemar_exact",
    "paired_lcb_pp",
    "run",
    "run_cluster",
    "summary_row",
]
