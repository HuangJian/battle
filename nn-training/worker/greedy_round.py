"""greedy_round —— 云机轮内的 greedy 采集阶段（自主离线包专用）。

## 它解决什么

`trainer/loop_volume._volume_collect_greedy` 只在**本机 trainer 当编排者**的那条腿上存在。
自主云机离线包（`remote/plan_run` 驱动、`remote/worker.run_job` 在云机内闭环 rollout→PPO）
里没有 trainer ⇒ 课程写的 `greedy_quota` 从未执行，语料 100% 是采样局
（`plan/greedy-offline-autonomous.plan.md` §1 的三方取证）。

本模块把那一阶段搬到云机轮内：**rollout 之后、PPO 之前**跑若干波 `--teacher-argmax` 采集，
产出落 `<PPO 装载根>/greedy/`，于是 PPO 的递归扫描天然看到它们（`discover_shards` 是
`os.walk` + `sorted`，`greedy/` 排在 `w0/` 之前 ⇒ greedy 语料先入账）。

## 与在线腿的两处**故意**差异

1. **预算 = `plan.total_target`（挤进普通采样），不是 `collect_target = ⌈total×cap⌉`**：
   用户 2026-11-11 裁决「总量不变，greedy 占 12%」——普通采样在 `remote/plan_run` 侧已经少采
   了这份，greedy 再按 `oversample_cap` 多采就是二次挤占。`cap` 仍进账本（`greedy_quota_stats.cap`），
   只是不再当本轮上限。
2. **每波一波一 spec、独立产出根**：云机的普通轮走流式采集（`worker/stream_collect` 把 argv
   当每关模板、局由调度器现场长），往那份 spec 里追加行会被静默忽略；而且
   `run_iter_rollout` 轮末按「实产 == 声明」对账（`verify_shards`），两批混在一个根里必红。
   ⇒ greedy 自己生成 argv（模板 + `--teacher-argmax`）与自己的根。

## 口径复用

配额/分档/种子/账本键名**全部**复用在线那套纯函数与形状（`worker.greedy_quota` /
`worker.volume_alloc` / `worker.volume_quota`），不另立第二份：账本两腿同键，控制台不写分支。
"""

from __future__ import annotations

import math
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from common.manifest import validate_rollout_spec
from common.protocol import ProtocolError
from worker.greedy_quota import (
    BINS,
    GREEDY_QUOTA_RULE_V1,
    GreedyQuotaPlan,
    bin_targets,
    greedy_progress,
    is_greedy_manifest,
    load_manifests,
    manifest_samples,
    parse_greedy_quota,
    report_brief,
)
from worker.reports import combine_reports
from worker.rollout_argv import flag_value, retarget_argv
from worker.volume_alloc import (
    PoolPlanSpec,
    default_game_caps,
    pool_games_by_stage,
    spread_games_by_stage,
)
from worker.volume_quota import DEFAULT_MAX_BATCHES, continuous_pairs

#: greedy 产出根在 PPO 装载根下的目录名（`discover_shards` 按路径排序 ⇒ 它排在 `w0/` 之前）。
GREEDY_DIR_NAME = "greedy"
#: 导出器的贪心开关（`tools/sim/export-rl-rollout.ts:2238`；manifest 随之带 `labelMode="greedy"`）。
TEACHER_ARGMAX_FLAG = "--teacher-argmax"


def stage_templates(spec: Mapping[str, Any]) -> dict[int, list[str]]:
    """每关一条 argv 模板（同一关多条时取第一条，与 `stream_collect` 同口径）。"""
    out: dict[int, list[str]] = {}
    for row in spec.get("argv") or ():
        argv = [str(x) for x in row]
        raw = flag_value(argv, "--stages") or ""
        try:
            stage = int(raw)
        except (TypeError, ValueError):
            continue
        out.setdefault(stage, argv)
    return out


def greedy_argv_rows(spec: Mapping[str, Any], pairs: Sequence[tuple[int, int]]) -> list[list[str]]:
    """`(stage, seed)` 序列 → greedy 的一行行 argv（模板重定向 + `--teacher-argmax`）。

    缺该关模板 ⇒ `ProtocolError`（响亮：悄悄少跑一关 = 配额永远不达标，却没有任何读数说为什么）。
    """
    templates = stage_templates(spec)
    wver = str(spec.get("wver") or "")
    rows: list[list[str]] = []
    for idx, (stage, seed) in enumerate(pairs):
        tmpl = templates.get(int(stage))
        if tmpl is None:
            raise ProtocolError(
                f"greedy 采集缺关 {stage} 的 argv 模板（本轮 spec 的 argv 里没有该关）——"
                "计划/关集与 greedy 配额不一致，拒绝静默少采"
            )
        row = retarget_argv(
            list(tmpl),
            stage=int(stage),
            seed=int(seed),
            out=f"w{idx}",
            wver=wver,
            stage_json=flag_value(tmpl, "--stage-json") or None,
        )
        if TEACHER_ARGMAX_FLAG not in row:
            row.append(TEACHER_ARGMAX_FLAG)
        rows.append(row)
    return rows


def greedy_spec(spec: Mapping[str, Any], pairs: Sequence[tuple[int, int]]) -> dict:
    """一波 greedy 的 rollout 规格（**不带** `volume`/`greedy_quota`：显式 argv，非流式）。"""
    return validate_rollout_spec(
        {
            "argv": greedy_argv_rows(spec, pairs),
            "wver": str(spec.get("wver") or ""),
            "workers": int(spec.get("workers", 1) or 0),
            "game_timeout_sec": float(spec.get("game_timeout_sec", 0.0) or 0.0),
            "bun": str(spec.get("bun") or "bun"),
        }
    )


def _stage_totals(manifests: Mapping[str, Mapping[str, Any]]) -> tuple[dict[int, int], dict[int, int]]:
    """greedy 已结算的 (逐关样本, 逐关局数)；只认 `labelMode=greedy` 的 manifest。"""
    collected: dict[int, int] = {}
    games: dict[int, int] = {}
    for mm in manifests.values():
        if not is_greedy_manifest(mm):
            continue
        raw_stage = mm.get("stage")
        if isinstance(raw_stage, bool) or not isinstance(raw_stage, (int, float, str)):
            continue
        try:
            stage = int(raw_stage)
        except (TypeError, ValueError):
            continue
        sample_n = manifest_samples(mm)
        games[stage] = games.get(stage, 0) + 1
        if sample_n > 0:
            collected[stage] = collected.get(stage, 0) + sample_n
    return collected, games


def _quiet(_m: str) -> None:
    """`GreedyRoundSpec.log` 的缺省（旧签名的 `lambda _m: None`，改成具名以便守卫断言身份）。"""


@dataclass(frozen=True, kw_only=True)
class GreedyRoundSpec:
    """云机轮内一次 greedy 采集的全部输入（P0-3 批 D：12 个关键字 → 一个对象）。

    失效面：`rotate_seed` 与 `it` 互换 ⇒ 种子血缘断（同一轮重抽同批 seed，或与普通采样
    撞车——`ordinary` 排除表是拿 `(stage, seed)` 比的，撞上就是**同一条 episode 两遍**，
    指标虚高）；`round_target` 与 `it`（int 与 int）互换 ⇒ 预算按轮号算，前一小时白采；
    `width` / `max_batches` 互换 ⇒ 波次上限当并发宽度（或者反过来），跑成 1 局/波。
    """

    #: 课程 `greedy_quota` 原文（`parse_greedy_quota` 读；None = 不激活）。
    raw_quota: object
    round_target: int
    stages: Sequence[int]
    it: int
    rotate_seed: int
    #: 普通采样已占的 `(stage, seed)`（greedy 必须避开，否则同一局采两遍）。
    ordinary: Sequence[tuple[int, int]]
    #: 一波的执行器（`remote/worker` 注入 `run_iter_rollout`）。
    run_wave: Callable[[list[tuple[int, int]]], Mapping[str, Any]]
    #: 采样口径的读数（原样进 `greedy_quota_stats.sampling_report`）。
    sampling_brief: Mapping[str, Any] | None = None
    #: 每关每局样本数估计（冷启动没有 ⇒ 不设默认顶）。
    ests: Mapping[int, int] | None = None
    #: 并发宽度（0 = 按关卡数）。
    width: int = 0
    #: 波次上限（None = `DEFAULT_MAX_BATCHES`）。
    max_batches: int | None = None
    log: Callable[[str], None] = _quiet


def _progress_of(produced: Sequence[str]) -> tuple[list[Path], dict[str, dict], dict[str, int], int]:
    """产物名 → (dirs, manifests, bins, total)；循环与收官共用同一口径。"""
    dirs = [Path(d) for d in produced]
    manifests = load_manifests(dirs)
    bins, total = greedy_progress([p.name for p in dirs], manifests)
    return dirs, manifests, bins, total


def _greedy_finish(
    plan: GreedyQuotaPlan,
    spec: GreedyRoundSpec,
    produced: Sequence[str],
    waves: int,
    stopped_no_games: bool,
    greedy_report: dict | None,
    log: Callable[[str], None],
) -> dict:
    """收官账本：进度 / 降级判据 / by_stage / stats / 硬目标 / 返回五键。"""
    it = spec.it
    sampling_brief = spec.sampling_brief
    dirs, manifests, bins, total = _progress_of(produced)
    names = [p.name for p in dirs]
    targets = bin_targets(plan)
    budget = int(plan.total_target)
    degraded = any(int(bins[b]) < int(targets[b]) for b in BINS if int(targets[b]) > 0)
    cap_hit = bool(degraded and total >= budget)
    by_stage: dict[str, dict[str, int]] = {}
    greedy_games = 0
    for name in names:
        mm = manifests.get(name) or {}
        if not is_greedy_manifest(mm):
            continue
        greedy_games += 1
        row = by_stage.setdefault(str(mm.get("stage")), {"samples": 0, "games": 0})
        row["samples"] += manifest_samples(mm)
        row["games"] += 1
    stats = {
        "rule": GREEDY_QUOTA_RULE_V1,
        "target": int(plan.total_target),
        "collect_target": budget,
        "cap": float(plan.cap),
        "soft": bool(plan.soft),
        "per_stage_target": int(plan.per_stage_target),
        "bins": dict(bins),
        "targets": dict(targets),
        "total": int(total),
        "degraded": bool(degraded),
        "cap_hit": cap_hit,
        "waves": int(waves),
        "stopped_no_games": bool(stopped_no_games),
        # 拆分读数：只在**采样口径**上算 est（与 trainer 同键，`worker/resume` 优先读它）。
        "sampling_report": dict(sampling_brief or {}),
        "greedy_report": report_brief(greedy_report),
    }
    log_text = (
        f"[greedy] it{it}: 收官 bins={bins} targets={targets} total={total} "
        f"degraded={degraded} cap_hit={cap_hit} waves={waves}"
    )
    log(log_text)
    plan_soft = bool(plan.soft)
    if degraded and not plan_soft:
        raise RuntimeError(
            f"greedy_quota 硬目标未达成（soft=false）：bins={bins} targets={targets} "
            f"total={total}/{budget}"
        )
    return {
        "shard_dirs": [str(p) for p in dirs if is_greedy_manifest(manifests.get(p.name) or {})],
        "report": dict(greedy_report or {}),
        "greedy_quota_stats": stats,
        "by_stage": {"samples": int(total), "games": int(greedy_games), "stages": by_stage},
        "waves": int(waves),
    }

def run_greedy_round(spec: GreedyRoundSpec) -> dict:
    """在云机轮内跑完 greedy 采集，返回 `{shard_dirs, report, greedy_quota_stats, by_stage, waves}`。

    空 dict = 未激活（`quota_active` 为假或三档全 0）⇒ 调用方**一个键都不写**（旧包逐字节不变）。

    `run_wave(pairs)` 由调用方注入（`remote/worker` 用 `run_iter_rollout` 跑）：
    返回 `{report, shard_dirs}`；一波 = 一个独立 spec + 独立产出根，轮末对账天然隔离。

    **进度只认 `shard_dirs`，不扫盘**：换根档下 shard 住节点本地 scratch 的镜像目录，
    而调用方拿到的 job 目录里什么都没有（扫盘会看到 0 局 ⇒ 一路空转到波次上限）。

    入参 = 一个 `GreedyRoundSpec`（P0-3 批 D）；下面一次展开，函数体逐字不动。
    """
    raw_quota, round_target = spec.raw_quota, spec.round_target
    stages, it, rotate_seed = spec.stages, spec.it, spec.rotate_seed
    ordinary, run_wave = spec.ordinary, spec.run_wave
    ests = spec.ests
    width, max_batches, log = spec.width, spec.max_batches, spec.log
    plan = parse_greedy_quota(raw_quota, target_transitions=int(round_target), stages=list(stages))
    if plan is None:
        return {}
    budget = int(plan.total_target)  # B 口径：不吃 oversample_cap（见模块头 §故意差异 1）
    targets = bin_targets(plan)
    stage_list = [int(s) for s in plan.stages]
    est_map = {int(k): int(v) for k, v in (ests or {}).items()}
    # 冷启动没有 est ⇒ `default_game_caps` 不设默认顶（与在线同：没有估计就不猜一个顶）。
    game_caps = default_game_caps(
        stage_list, budget, ests=est_map, mult=max(1, math.ceil(plan.cap))
    )
    start_idx: dict[int, int] = {s: 0 for s in stage_list}
    ordinary_set = {(int(s), int(sd)) for s, sd in ordinary}
    limit = int(max_batches or DEFAULT_MAX_BATCHES)
    waves = 0
    stopped_no_games = False
    greedy_report: dict | None = None
    produced: list[str] = []
    while waves < limit:
        dirs, manifests, bins, total = _progress_of(produced)
        if all(int(bins[b]) >= int(targets[b]) for b in BINS if int(targets[b]) > 0):
            break
        if total >= budget:
            break
        collected, games = _stage_totals(manifests)
        collected = {s: int(collected.get(s, 0)) for s in stage_list if s in collected}
        games = {s: int(games.get(s, 0)) for s in stage_list if s in games}
        # 重启后从已结算局数续抽，不重放已结算 seed（同在线）。
        for s in stage_list:
            start_idx[s] = max(start_idx.get(s, 0), games.get(s, 0))
        learned = {
            s: int(collected.get(s, 0) / games[s]) if games.get(s) else 0 for s in stage_list
        }
        if any(learned.values()) or est_map:
            est_dispatch = {
                s: max(1, int(learned.get(s) or est_map.get(s, 0) or 0)) for s in stage_list
            }
            plan_g = pool_games_by_stage(
                PoolPlanSpec(
                    stages=stage_list,
                    collected=collected,
                    games_done=games,
                    target_transitions=budget,
                    ests=est_dispatch,
                    game_caps=game_caps,
                    width=0,
                    mult=1.0,
                )
            )
        else:
            plan_g = spread_games_by_stage(
                stages=stage_list,
                collected=collected,
                games_done=games,
                target_transitions=budget,
                game_caps=game_caps,
                width=max(1, int(width or len(stage_list))),
            )
        if not plan_g:
            stopped_no_games = True
            break
        pairs = continuous_pairs(int(rotate_seed) ^ plan.seed_salt, it, plan_g, start_idx)
        pairs = [(int(s), int(sd)) for s, sd in pairs if (int(s), int(sd)) not in ordinary_set]
        if not pairs:
            stopped_no_games = True
            break
        # seed 索引只按**实际派出**的局前进（被普通采样占掉的 seed 直接跳过，下一波补）。
        for stage, _seed in pairs:
            start_idx[stage] = start_idx.get(stage, 0) + 1
        waves += 1
        out = run_wave(pairs)
        new_dirs = out.get("shard_dirs") if isinstance(out, Mapping) else None
        if isinstance(new_dirs, (list, tuple)):
            produced.extend(str(d) for d in new_dirs)
        rep = out.get("report") if isinstance(out, Mapping) else None
        if isinstance(rep, Mapping):
            greedy_report = (
                dict(rep) if greedy_report is None else combine_reports([greedy_report, dict(rep)])
            )
        log(
            f"[greedy] it{it}: batch{waves} games={len(pairs)} bins={bins} "
            f"targets={targets} total={total}/{budget}"
        )
    return _greedy_finish(
        plan, spec, produced, waves, stopped_no_games, greedy_report, log
    )
