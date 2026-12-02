"""eval_replays_once — 从指定 iter 的 in-loop eval 导出仿真 replay（控制台「导出 replay」后端）。

对控制台勾选的 (stage, seed) 逐局用**该 eval 的冻结权重**确定性重放：同一 runner
（export-eval-game，贪心 argmax、整局零随机）+ ``--replay`` 输入录制。确定性契约 =
同 (权重, 关, seed) 逐 tick 确定 ⇒ 重放局与 eval_log 账本逐字段一致；脚本对每局做
outcome/ticks/kills 对账，不一致在 manifest 里诚实标记（不静默）。

课程参数（difficulty / max_ticks / stageJson / lives / player_level）经
load_course + apply_course 重建——与训练主循环 / evalA 同一单一事实来源，绝不在
这里手写第二份课程语义。

用法（console POST evalReplays / 本机手动）：
  python nn-training/biz/eval_replays_once.py --course c6-chip --iter 12 \
      --wver <key16> --games tmp/c6-chip/replay-export-games.json \
      --out-dir tmp/c6-chip/replay-export --manifest tmp/c6-chip/replay-export.json

产物：``--out-dir`` 下若干 ``<canonical>.replay``（ReplayBrowser 可直接导入）+
manifest JSON（files/errors/对账结果）；控制台下载端点把 out-dir 打 tar.gz。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:  # 只借类型：`biz` 的重依赖不进本脚本的启动路径
    from biz.course_spec import CourseConfig

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "nn-training"))
# 2026-10-11（S1）：原先这里要摘掉脚本目录项，防脚本目录里的 `queue.py` 遮蔽 stdlib `queue`；该模块
# 已改名 `trainer/dispatch_queue.py`（plan/nn-training-reuse-and-deps.plan.md §S1），scrub 删除。
import common.runtime
from common.cli import house_parser, run_main

FILENAME_RE = re.compile(r"-s(\d+)-[a-z]+-l\d+-t\d+-seed(\d+)\.replay$")


def wver_sha16(path: Path) -> str | None:
    """文件字节 sha256 前 16 位（= 账本 wver 口径，common.distribution.weights_fingerprint 同式）。"""
    h = hashlib.sha256()
    try:
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
    except OSError:
        return None
    return h.hexdigest()[:16]


def resolve_weights(
    traj: Path,
    course: str,
    wver: str,
    it: int,
    weights_root: Path | None = None,
) -> Path | None:
    """按 wver（sha256[:16]）定位权重文件。候选顺序（快→慢）：

    1. ``tmp/<course>/_eval-it*/_eval_frozen_weights*.json``（评估派发时刻的冻结快照，
       含 it0 基线的 ``-baseline`` 变体）· 旧课程的 ``tmp/<course>/it*/`` 同形文件
       （plan/eval-gap-honesty §2b 把 scratch 移出 ``it<N>/``，旧目录仍要能解析）；
    2. ``tmp/<course>/weights.json``（活动权重——仅最新 iter 可能命中）；
    3. ``nn-training/weights/<course>/*it<N>*.json``（该 iter 归档）；
    4. 整腿扫描（归档命名不含 iter 的兜底）。

    全部不中返回 None（调用方 fail loud——错版本 replay 比没有更糟）。
    """
    cands: list[Path] = []
    cands += sorted(traj.glob("_eval-it*/_eval_frozen_weights*.json"))
    cands += sorted(traj.glob("it*/_eval_frozen_weights*.json"))
    cands.append(traj / "weights.json")
    leg = (weights_root or (REPO / "nn-training" / "weights")) / course
    if leg.is_dir():
        cands += sorted(leg.glob(f"*it{it}.json")) + sorted(leg.glob(f"*it{it}.*.json"))
    seen: set[Path] = set()
    for f in cands:
        if f in seen or not f.is_file():
            continue
        seen.add(f)
        if wver_sha16(f) == wver:
            return f
    if leg.is_dir():
        for f in sorted(leg.glob("*.json")):
            if f in seen:
                continue
            seen.add(f)
            if wver_sha16(f) == wver:
                return f
    return None


def manifest_for(
    games: list[dict[str, int]],
    out_dir: Path,
) -> tuple[list[dict[str, object]], list[dict[str, object]]]:
    """按 canonical 文件名把产物 .replay 映射回 (stage, seed)。

    注意 buildReplayFilename 的 stage 段 = stageIndex + 1（1-based 显示口径），
    映射时减回 0-based 账本口径。"""
    by_key: dict[tuple[int, int], str] = {}
    for p in sorted(out_dir.glob("*.replay")):
        m = FILENAME_RE.search(p.name)
        if m:
            by_key[(int(m.group(1)) - 1, int(m.group(2)))] = p.name
    files: list[dict[str, object]] = []
    errors: list[dict[str, object]] = []
    for g in games:
        stage, seed = int(g["stage"]), int(g["seed"])
        name = by_key.get((stage, seed))
        if name:
            files.append({"stage": stage, "seed": seed, "file": name})
        else:
            errors.append({"stage": stage, "seed": seed, "error": "未产出 .replay"})
    return files, errors


def write_fail_manifest(
    manifest_path: Path,
    *,
    course: str,
    it: int,
    wver: str,
    reason: str,
    requested: int = 0,
) -> None:
    """提前失败也要留痕：与成功 manifest 同 schema（控制台是白名单式重建，缺键 = 等于没写）。

    为什么必须写：控制台的「导出任务态」只按 manifest 归因（`manifest.iter === 所选轮`）。
    失败不写盘 ⇒ 盘上只剩上一次成功导出的 manifest，恰好同一轮时弹窗会把旧产物当本次结果
    （假「导出完成」+ 重复交付）。因此三条提前 return 与兜底 except 都必须过这里。

    写盘失败不得成为新的失败点：只告警（best-effort）——返回码语义不动。
    """
    payload = {
        "ok": False,
        "course": course,
        "iter": it,
        "wver": wver,
        "weightsPath": "",
        "difficulty": "",
        "maxTicks": 0,
        "generatedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
        "sec": 0,
        "requested": requested,
        "files": [],
        "errors": [],
        "mismatches": [],
        "failReason": reason,
    }
    try:
        manifest_path.parent.mkdir(parents=True, exist_ok=True)
        manifest_path.write_text(
            json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8"
        )
    except OSError as e:
        # 告警不得成为新的失败点：logger 不可用就退到 stderr，绝不上抛。
        try:
            from common.log import log

            log(f"[replay-exp] WARN: 失败 manifest 写盘失败（{manifest_path}）: {e}")
        except Exception:
            print(
                f"[replay-exp] WARN: 失败 manifest 写盘失败（{manifest_path}）: {e}",
                file=sys.stderr,
            )


def _load_games(
    args: argparse.Namespace, manifest_path: Path, log: Callable[[str], None]
) -> list[dict] | None:
    """读 `--games` 清单；不可用 ⇒ 写失败 manifest 并返回 None（调用方返回 2）。"""
    games_raw: list[dict] = []
    games_path = Path(args.games)
    if not games_path.is_absolute():
        games_path = REPO / games_path  # 与 out-dir/manifest 同基准（REPO），不随 cwd 漂移
    try:
        games_raw = json.loads(games_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        log(f"[replay-exp] games 文件不可读: {e}")
        write_fail_manifest(
            manifest_path,
            course=args.course,
            it=args.iter,
            wver=args.wver,
            reason=f"games 文件不可读: {e}",
        )
        return None
    games = [
        {"stage": int(g["stage"]), "seed": int(g["seed"])}
        for g in games_raw
        if isinstance(g, dict) and "stage" in g and "seed" in g
    ]
    if not games:
        log("[replay-exp] games 列表为空")
        write_fail_manifest(
            manifest_path,
            course=args.course,
            it=args.iter,
            wver=args.wver,
            reason="games 列表为空（无可重放的 (stage, seed)）",
        )
        return None
    return games


def _read_replay_ledger(traj: Path, it: int, wver: str) -> dict[tuple[int, int], dict]:
    """对账基准：`eval_log.jsonl` 里该 (iter, wver) 的逐局行（含远程节点局）。"""
    ledger: dict[tuple[int, int], dict] = {}
    try:
        with open(traj / "eval_log.jsonl", encoding="utf-8") as f:
            for line in f:
                if not line.strip():
                    continue
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if (
                    r.get("event") == "eval"
                    and r.get("iter") == it
                    and r.get("wver") == wver
                ):
                    ledger[(int(r["stage"]), int(r["seed"]))] = r
    except OSError:
        pass
    return ledger


@dataclass(frozen=True)
class _ReplayKnobs:
    """重放一局的语义口径（课程数值 + 评估/部署链推理规则）。

    每一项都必须与账本那一局**同口径**透传：`decision_k` 漏了会跑成另一个策略
    （2026-10-19 事故：y24-k4 的 22 局全 mismatch，败局重放成胜局）；推理规则漏了则
    「关/开」两态不是同一局。集中成一个 frozen 载体，是让**透传面在一处可读**——
    原先它散在重放导出函数的 40 行里，抄漏一格没有任何报错。
    """

    max_ticks: int
    difficulty: str
    lives: int | None
    level: int | None
    decision_events: bool
    decision_k: int
    skip_steel_only_shots: bool
    break_bricks_on_path: bool
    suppress_useless_fire: bool
    suppress_lead_miss_fire: bool
    opening_connect: bool


@dataclass(frozen=True)
class _ReplayPlan:
    """一批重放的固定输入（逐局只差 stage/seed 与它自己的产物目录）。"""

    weights: Path
    out_dir: Path
    tmp_reports: Path
    ledger: dict[tuple[int, int], dict]
    knobs: _ReplayKnobs
    #: 课程合并后的命名空间（`stage_json_for_args` 要从它取 `course_obj`）。
    ns: argparse.Namespace
    bun: str
    it: int
    wver: str
    timeout: float
    workers: int
    #: 本批墙钟原点（进度行的 elapsed 与 manifest 的 sec 同源）。
    t0: float


def _course_context(
    args: argparse.Namespace,
) -> tuple[CourseConfig, argparse.Namespace, Path]:
    """课程文件 → (`course`, 合并后的 `ns`, 归一化后的 traj 目录)。

    与训练主循环 / evalA 同一单一事实来源（`load_course` + `apply_course`），绝不在这里
    手写第二份课程语义。traj 的基准是 REPO（不随 cwd 漂移），与 out-dir/manifest 一致。
    """
    from worker.config import apply_course, load_course

    course_path = REPO / "nn-training" / "curricula" / f"{args.course}.jsonc"
    if not course_path.exists():
        course_path = Path(args.course)
    course = load_course(str(course_path))
    ns = argparse.Namespace(mode=course.mode, total_stages=35)
    apply_course(ns, course)

    traj = Path(str(getattr(ns, "traj", "") or "")) or (REPO / "tmp" / args.course)
    if not traj.is_absolute():
        traj = REPO / traj
    return course, ns, traj


def _replay_knobs(
    ns: argparse.Namespace, it: int, log: Callable[[str], None]
) -> _ReplayKnobs:
    """从课程派生的 `ns` 读出全部语义口径，并打一行自证（人一眼能对账本）。

    ★ 决策节奏必须与账本那一局同口径（2026-10-19 事故修复）：不传 decision_events /
    decision_k 时 `run_local_eval_game` 静默取缺省（False / 10）⇒ 对 `decision_k ≠ 10`
    的课跑的是**另一个策略**。主循环派发处（trainer/eval_dispatch.py、trainer/dispatch.py、
    remote/offline_eval.py）都透传这两项，漏一处就是「train/deploy 静默分裂」。
    """
    knobs = _ReplayKnobs(
        max_ticks=int(getattr(ns, "max_ticks", 2400) or 2400),
        difficulty=str(getattr(ns, "difficulty", "hard") or "hard"),
        lives=getattr(ns, "lives_override", None),
        level=getattr(ns, "player_level", None),
        decision_events=bool(getattr(ns, "decision_events", False)),
        decision_k=int(getattr(ns, "decision_k", 10)),
        skip_steel_only_shots=bool(getattr(ns, "skip_steel_only_shots", False)),
        break_bricks_on_path=bool(getattr(ns, "break_bricks_on_path", False)),
        suppress_useless_fire=bool(getattr(ns, "suppress_useless_fire", False)),
        suppress_lead_miss_fire=bool(getattr(ns, "suppress_lead_miss_fire", False)),
        opening_connect=bool(getattr(ns, "opening_connect", False)),
    )
    log(
        f"[replay-exp] it{it} 语义口径: decision_k={knobs.decision_k} "
        f"decision_events={knobs.decision_events} "
        f"skip_steel_only_shots={knobs.skip_steel_only_shots} "
        f"break_bricks_on_path={knobs.break_bricks_on_path} "
        f"suppress_useless_fire={knobs.suppress_useless_fire} "
        f"suppress_lead_miss_fire={knobs.suppress_lead_miss_fire} "
        f"opening_connect={knobs.opening_connect} "
        f"max_ticks={knobs.max_ticks} difficulty={knobs.difficulty}"
    )
    return knobs


def _run_games(
    plan: _ReplayPlan, games: list[dict[str, int]], log: Callable[[str], None]
) -> list[dict]:
    """按 `plan.workers` 并行重放整批，返回确定性对账的 mismatch 列表。

    单局失败只记一行、不拖垮整批；每局落账后与账本对 `(outcome, ticks, kills)`，
    任一不一致就记进 mismatch（不静默——错版本的重放比没有更糟）。
    """
    from worker.config import stage_json_for_args
    from worker.eval_local import EvalGameSpec, run_local_eval_game

    k = plan.knobs
    ok = 0
    failed = 0
    done = 0
    mismatch: list[dict] = []

    def one(g: dict[str, int]) -> None:
        nonlocal ok, failed, done
        stage, seed = g["stage"], g["seed"]
        game_dir = plan.tmp_reports / f"s{stage}_sd{seed}"
        try:
            man = run_local_eval_game(
                EvalGameSpec(
                    bun=plan.bun,
                    weights_snapshot=str(plan.weights),
                    stage=stage,
                    seed=seed,
                    out_dir=game_dir,
                    max_ticks=k.max_ticks,
                    difficulty=k.difficulty,
                    timeout_sec=plan.timeout,
                    wver=plan.wver,
                    stage_json=stage_json_for_args(plan.ns, stage) or "",
                    lives_override=k.lives if k.lives is not None else None,
                    player_level=k.level if k.level is not None else None,
                    # 决策节奏与账本那一局同口径（缺省 False/10 只对 decision_k==10 的课成立）。
                    decision_events=k.decision_events,
                    decision_k=k.decision_k,
                    skip_steel_only_shots=k.skip_steel_only_shots,
                    break_bricks_on_path=k.break_bricks_on_path,
                    suppress_useless_fire=k.suppress_useless_fire,
                    suppress_lead_miss_fire=k.suppress_lead_miss_fire,
                    opening_connect=k.opening_connect,
                    policy="nn",
                    replay_dir=str(plan.out_dir),
                )
            )
        except Exception as e:  # 单局失败不拖垮整批
            failed += 1
            log(f"[replay-exp] fail s{stage} seed{seed}: {e}")
            return
        # 确定性对账：重放局 vs 账本（outcome/ticks/kills 任一不一致 = 标记，不静默）。
        row = plan.ledger.get((stage, seed))
        if row:
            for key in ("outcome", "ticks", "kills"):
                if row.get(key) is not None and row.get(key) != man.get(key):
                    mismatch.append(
                        {"stage": stage, "seed": seed, "field": key,
                         "ledger": row.get(key), "resim": man.get(key)}
                    )
        ok += 1
        done += 1
        if done % 5 == 0 or done == len(games):
            log(f"[replay-exp] progress {done}/{len(games)} ok={ok} fail={failed} "
                f"elapsed={time.time() - plan.t0:.0f}s")

    with common.runtime.Runtime(scope="replay-export") as rt:
        rt.map(one, games, workers=plan.workers)
    return mismatch


def export_replays(args: argparse.Namespace, manifest_path: Path) -> int:
    from common.platform_utils import force_utf8_stdio

    force_utf8_stdio()

    from common.log import log

    t0 = time.time()
    out_dir = Path(args.out_dir)
    if not out_dir.is_absolute():
        out_dir = REPO / out_dir

    games = _load_games(args, manifest_path, log)
    if games is None:
        return 2

    course, ns, traj = _course_context(args)

    weights = resolve_weights(traj, args.course, args.wver, args.iter)
    if weights is None:
        log(
            f"[replay-exp] FAIL: 未找到 wver={args.wver} 的权重文件"
            f"（快照/活动/weights/{args.course} 全不匹配）——归档已清理或权重已更新，无法确定性重放"
        )
        write_fail_manifest(
            manifest_path,
            course=args.course,
            it=args.iter,
            wver=args.wver,
            reason=(
                f"未找到 wver={args.wver} 的权重文件（临时快照/活动权重/weights 归档全不匹配）"
                "——归档已清理或权重已更新，无法确定性重放"
            ),
            requested=len(games),
        )
        return 3
    log(f"[replay-exp] it{args.iter} course={course.name} weights={weights.name}")

    # 评估/部署链推理规则（课程 inference_rules；缺席 = 老行为）与 hybrid opening 都
    # 在 `_replay_knobs` 里一次读齐：「关/开」两态必须是同一策略（与 decision_k 同类事故），
    # 例如账本开了 opening_connect、导出跑 bare ⇒ s2020 从 gameover/6076 变 timeout/36000。
    knobs = _replay_knobs(ns, args.iter, log)

    # 上一轮产物清场（同课程重导出不残留旧文件；manifest 在 traj 直下不受影响）。
    # F4（串话归因）：POST 受理时控制台已清旧 manifest，此处再清 out_dir 里的旧 .replay——
    # 否则硬杀（SIGKILL/OOM，走不到 write_fail_manifest）时盘上留着上次的局文件。
    out_dir.mkdir(parents=True, exist_ok=True)
    for old in out_dir.glob("*.replay"):
        try:
            old.unlink()
        except OSError:
            pass
    tmp_reports = traj / "replay-export-tmp"
    shutil.rmtree(tmp_reports, ignore_errors=True)
    tmp_reports.mkdir(parents=True, exist_ok=True)

    # 对账基准：eval_log 里该 (iter, wver) 的逐局行（含远程节点局）。
    ledger = _read_replay_ledger(traj, args.iter, args.wver)

    plan = _ReplayPlan(
        weights=weights,
        out_dir=out_dir,
        tmp_reports=tmp_reports,
        ledger=ledger,
        knobs=knobs,
        ns=ns,
        bun=args.bun,
        it=args.iter,
        wver=args.wver,
        timeout=float(args.timeout),
        workers=max(1, min(int(args.workers), 8)),
        t0=t0,
    )
    mismatch = _run_games(plan, games, log)

    files, errors = manifest_for(games, out_dir)
    shutil.rmtree(tmp_reports, ignore_errors=True)

    payload = {
        "ok": len(files) > 0,
        "course": args.course,
        "iter": args.iter,
        "wver": args.wver,
        "weightsPath": str(weights.relative_to(REPO)) if weights.is_relative_to(REPO) else str(weights),
        "difficulty": knobs.difficulty,
        "maxTicks": knobs.max_ticks,
        "generatedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
        "sec": round(time.time() - t0, 1),
        "requested": len(games),
        "files": files,
        "errors": errors,
        "mismatches": mismatch,
    }
    manifest_path.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    log(f"[replay-exp] DONE files={len(files)} fail={len(errors)} mismatch={len(mismatch)} "
        f"sec={payload['sec']}")
    return 0 if files else 1


def main() -> int:
    ap = house_parser(description="Export deterministic sim replays for in-loop eval games")
    ap.add_argument("--course", required=True)
    ap.add_argument("--iter", type=int, required=True)
    ap.add_argument("--wver", required=True, help="eval 账本 key16（sha256 权重指纹前 16 位）")
    ap.add_argument("--games", required=True, help="JSON 文件：[{'stage': int, 'seed': int}, ...]")
    ap.add_argument("--out-dir", required=True, help=".replay 产物目录")
    ap.add_argument("--manifest", required=True, help="manifest JSON 输出路径（traj 直下）")
    ap.add_argument("--bun", default="bun")
    ap.add_argument("--workers", type=int, default=4, help="并行重放进程数")
    ap.add_argument("--timeout", type=float, default=600.0, help="单局超时（秒）")
    args = ap.parse_args()

    manifest_path = Path(args.manifest)
    if not manifest_path.is_absolute():
        manifest_path = REPO / manifest_path
    try:
        return export_replays(args, manifest_path)
    except Exception as e:  # 未捕获异常也必须留痕（rc=4）：控制台只按 manifest 归因
        from common.platform_utils import force_utf8_stdio

        force_utf8_stdio()
        from common.log import log

        write_fail_manifest(
            manifest_path,
            course=args.course,
            it=args.iter,
            wver=args.wver,
            reason=f"crash: {type(e).__name__}: {e}",
        )
        log(f"[replay-exp] CRASH rc=4: {type(e).__name__}: {e}")
        return 4


if __name__ == "__main__":
    run_main(main)
