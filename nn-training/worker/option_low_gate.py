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
2. **本机腿**（`run`）：无 capable 节点/集群缺行时的兜底，仍走
   `tools/sim/eval-option-low-gate.ts --pass-mode g3`。

为什么住在 `worker/`（不是 `trainer/`）：`trainer/` 只许编排模块（`tests/test_layering.py`），
本模块是训练栈的评估/落账面，纯逻辑 + 子进程/HTTP 调用，住 worker 层。本模块是 **L0**：
只依赖 stdlib 与 `common.*`，**不得** import `remote.weights_standard`（整份化在 trainer 侧）。

口径：G3 = 700 局配对 vs v6-contract 执行器，`LCB = 配对差均值 − 1.96×SE > 0`；
统计与 TS `pairedLcbPp` / `mcnemarExact` 同式（n=0 全 0、n=1 SE=0、ddof=1、两侧 log-space）。
"""

from __future__ import annotations

import json
import math
import subprocess
import threading
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path

from common import distribution, runtime
from common.codehash import check_code_hash, compute_code_hash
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


def run(spec: GateRunSpec) -> GateOutcome | None:
    """跑一次 `eval-option-low-gate.ts --pass-mode g3`；失败返回 None（不判决）。"""
    per_stage = FULL_PER_STAGE if spec.kind == "full" else SENTINEL_PER_STAGE
    cmd = [
        spec.bun,
        "tools/sim/eval-option-low-gate.ts",
        "--low-weights",
        str(spec.weights),
        "--option-weights",
        spec.option_weights,
        "--level",
        str(spec.level_path),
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
        str(spec.out_dir),
    ]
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
        )
    except (TypeError, ValueError, OSError, json.JSONDecodeError) as e:
        spec.log(f"[run_rl] option-low G3 it{spec.it}: summary 不可读/字段非法 {e!r}")
        return None


def _policy_of(spec: ClusterGateSpec) -> dict:
    policy = spec.cfg.get("policy") if isinstance(spec.cfg, dict) else None
    return policy if isinstance(policy, dict) else {}


def _capable_nodes(spec: ClusterGateSpec) -> list[tuple[dict, dict]]:
    """ping + 能力位 + codeHash + bun 版本门；返回 (node, ping)。"""
    nodes = sampler_nodes(spec.cfg.get("nodes") if isinstance(spec.cfg, dict) else None)
    if not nodes:
        return []
    timeout = distribution.status_timeout_of(_policy_of(spec))
    pings = distribution.ping_nodes_parallel(nodes, timeout=timeout)
    expected = compute_code_hash()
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
        why = check_code_hash(ping, expected)
        if why:
            spec.log(f"[gate-ol] node {nid}: {why} — 跳过")
            continue
        if spec.local_bun:
            got = str(ping.get("bunVersion", "?"))
            if version_mm(got) != version_mm(spec.local_bun):
                spec.log(
                    f"[gate-ol] node {nid}: bun {got} != local {spec.local_bun} — 跳过"
                )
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


def _fetch_row(
    node: dict, spec: ClusterGateSpec, *, stage: int, seed: int, stage_json: str
) -> dict:
    """取一行；校验 manifest 与两臂形状，任何不符都抛 ValueError（调用方记缺失）。"""
    manifest, files = fetch_task(
        FetchTaskSpec(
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
        )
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


def _fetch_rows(
    spec: ClusterGateSpec,
    alive: list[dict],
    tasks: list[tuple[int, int, str]],
    slots: int,
    fetch_row: Callable[..., dict],
    post_layers: Callable[[list[dict], ClusterGateSpec], list[dict]],
) -> tuple[list[dict | None], float]:
    """Runtime-owned fan-out（有序）+ 每行最多 3 次换节点重试；返回 (rows, elapsed)。"""
    results: list[dict | None] = [None] * len(tasks)
    repost_lock = threading.Lock()

    def _work(i: int) -> tuple[int, dict | None]:
        stage, seed, stage_json = tasks[i]
        last: BaseException | None = None
        for attempt in range(3):
            node = alive[(i + attempt) % len(alive)]
            try:
                return i, fetch_row(node, spec, stage=stage, seed=seed, stage_json=stage_json)
            except distribution.DistError as e:
                last = e
                if e.status == 409:
                    # 节点桶被清/换课：重发两层一次，再试。
                    with repost_lock:
                        post_layers(alive, spec)
                spec.log(
                    f"[gate-ol] s{stage}/seed{seed} node={node_id(node)} attempt{attempt + 1}: "
                    f"{e.status} {str(e.reason)[:160]}"
                )
            except (ValueError, KeyError, TypeError, json.JSONDecodeError) as e:
                last = e
                spec.log(
                    f"[gate-ol] s{stage}/seed{seed} node={node_id(node)} attempt{attempt + 1}: "
                    f"bad row {e!r}"
                )
        spec.log(f"[gate-ol] s{stage}/seed{seed}: gave up（{last!r}）")
        return i, None

    workers = max(1, min(slots, len(tasks)))
    with runtime.Runtime(scope="gate-ol-cluster", workers=workers) as rt:
        started = rt.monotonic()
        pairs = rt.map(_work, range(len(tasks)))
        elapsed = rt.monotonic() - started
    for i, row in pairs:
        results[i] = row
    return results, round(elapsed, 1)


def _aggregate_rows(
    spec: ClusterGateSpec, rows: list[dict], elapsed: float
) -> GateOutcome:
    """逐局原始读数 → GateOutcome + 审计文件（不信任节点自报 summary）。"""

    def won(row: dict, arm: str) -> bool:
        return bool((row.get(arm) or {}).get("win"))

    low_wins = sum(1 for r in rows if won(r, "low"))
    exec_wins = sum(1 for r in rows if won(r, "exec"))
    diffs = [int(won(r, "low")) - int(won(r, "exec")) for r in rows]
    stats = paired_lcb_pp(diffs)
    only_exec = sum(1 for r in rows if won(r, "exec") and not won(r, "low"))
    only_low = sum(1 for r in rows if won(r, "low") and not won(r, "exec"))
    low_rate = low_wins / len(rows)
    exec_rate = exec_wins / len(rows)
    p = mcnemar_exact(only_exec, only_low)
    wver = spec.low_wver[:16]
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
        "deltaPp": round(stats["meanPp"], 2),
        "pairedDiffPp": round(stats["meanPp"], 2),
        "pairedSePp": round(stats["sePp"], 2),
        "lcbPp": round(stats["lcbPp"], 2),
        "mcnemarP": round(p, 6),
        "elapsedSec": elapsed,
        "wver": wver,
        "option_wver": spec.option_wver,
    }
    try:
        _write_audit(spec.out_dir, rows, summary)
    except OSError as e:
        spec.log(f"[gate-ol] audit write failed: {e!r}")
    spec.log(
        f"[gate-ol] cluster done: low {low_wins}/{len(rows)} exec {exec_wins}/{len(rows)} "
        f"Δ={stats['meanPp']:+.2f}pp LCB={stats['lcbPp']:+.2f}pp p={p:.4f} ({elapsed}s)"
    )
    return GateOutcome(
        it=spec.it,
        kind=spec.kind,
        games=len(rows),
        low_wins=low_wins,
        low_win_rate=low_rate,
        exec_win_rate=exec_rate,
        delta_pp=stats["meanPp"],
        lcb_pp=stats["lcbPp"],
        mcnemar_p=p,
        sec=elapsed,
        wver=wver,
        game_rows=game_rows,
    )


def run_cluster(
    spec: ClusterGateSpec, hooks: ClusterGateHooks | None = None
) -> GateOutcome | None:
    """集群腿：capable 节点 + 两层权重 + 逐对两臂；任何缺行 ⇒ None（不判决）。"""
    expected = len(spec.stages) * spec.games_per_stage
    if len(spec.stage_jsons) != len(spec.stages) or expected <= 0:
        spec.log("[gate-ol] cluster: invalid stage/spec shape —— local fallback")
        return None
    capable_fn = (hooks.capable_nodes if hooks else None) or _capable_nodes
    post_fn = (hooks.post_layers if hooks else None) or _post_layers
    fetch_fn = (hooks.fetch_row if hooks else None) or _fetch_row
    slot_fn = (hooks.slot_cap if hooks else None) or eval_slot_cap
    capable = capable_fn(spec)
    if not capable:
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
        spec.log("[gate-ol] no free eval slots （rollout 占满）— local fallback")
        return None
    nodes = [nd for nd, _p, _s in pool]
    slots = sum(free for _nd, _p, free in pool)
    alive = post_fn(nodes, spec)
    if not alive:
        spec.log("[gate-ol] weights not ready on any node — local fallback")
        return None
    spec.log(
        f"[gate-ol] cluster {spec.kind} it{spec.it}: {expected} rows ×2 arms, "
        f"nodes={len(alive)} slots={min(slots, expected)}"
    )
    tasks = [
        (stage, spec.seed0 + g, spec.stage_jsons[i])
        for i, stage in enumerate(spec.stages)
        for g in range(spec.games_per_stage)
    ]
    results, elapsed = _fetch_rows(spec, alive, tasks, slots, fetch_fn, post_fn)
    rows = [r for r in results if r is not None]
    if len(rows) != expected:
        spec.log(f"[gate-ol] cluster missing rows: {len(rows)}/{expected} —— 不判决")
        return None
    return _aggregate_rows(spec, rows, elapsed)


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
        "nodes": {},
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
