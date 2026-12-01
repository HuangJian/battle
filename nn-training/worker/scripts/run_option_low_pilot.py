"""worker/scripts/run_option_low_pilot.py — P′-4c P3 小批 pilot（一次性腿，2026-12-01）。

跑法（AGENTS §5：无头 python 一律经统一启动器）：

    bun dashboard/src/launch/cli.ts --script worker/scripts/run_option_low_pilot.py -- \
        --max-ticks 1200 --stages 0-1 --seeds 0 --mb 256 --epochs 2

流程（全部在本进程内，除 TS 采集器子进程）：
  1. 读课程 `nn-training/curricula/hier-option-low.jsonc`（reward 公式 / 起点 / 预算）；
  2. `--collect 1`：调 `tools/sim/export-option-low-rollout.ts` 产 per-tick shard；
  3. 装载 shard → 课程公式算 reward → GAE（γ^dt，dt=1 退化定长）→ 全局归一；
  4. `OptionLowNet`（kind=option-low）PPO：行为分布 μ，ratio = μ_new(a)/μ_old；
  5. 打印/落盘 pilot 报告（kl / entropy / value / gnorm / 行为读数），保存权重。

这是**一次性腿**，不是常驻训练：G3 起常驻/远端走控制台开课（mode=option-low 已接线）；
本入口只留作本机 smoke（`worker/scripts/` 按文档豁免 print / 墙钟门禁）。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

_SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(_SCRIPT_DIR.parent.parent))

from common.cli import house_parser, run_main
from common.log import log
from common.paths import REPO_ROOT
from common.platform_utils import POPEN_NO_WINDOW


def _parse() -> argparse.Namespace:
    ap = house_parser("P′-4c option-low P3 pilot（一次性腿）")
    ap.add_argument("--course", default="nn-training/curricula/hier-option-low.jsonc")
    ap.add_argument("--traj", default="", help="shard 目录（缺省取课程 traj）")
    ap.add_argument("--weights", default="", help="option-low 起点（缺省取课程 bc）")
    ap.add_argument("--out", default="", help="更新后权重（缺省取课程 out）")
    ap.add_argument(
        "--report", default="", help="pilot 报告 JSON（缺省 <out 目录>/pilot-report.json）"
    )
    ap.add_argument("--collect", type=int, default=1, help="1=先跑 TS 采集器")
    ap.add_argument(
        "--warmstart-from",
        default="tmp/p4a-pertick-weights/weights.json",
        help="起点不存在时，从 per-tick StudentNet warmstart",
    )
    ap.add_argument(
        "--option-weights",
        default="nn-training/weights/hier-option-def/hier-option-def.it408.20261130-080026.json",
    )
    ap.add_argument("--stages", default="0-1")
    ap.add_argument("--seeds", default="0")
    ap.add_argument("--difficulty", default="")
    ap.add_argument("--max-ticks", type=int, default=1200)
    ap.add_argument("--alpha", type=float, default=0.5)
    ap.add_argument("--mb", type=int, default=0, help="0 = 课程 mb")
    ap.add_argument("--epochs", type=int, default=0, help="0 = 课程 epochs")
    ap.add_argument("--lr", type=float, default=0.0, help="0 = 课程 lr")
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--device", default="cpu")
    return ap.parse_args()


def _collect(args: argparse.Namespace, course, traj: Path, weights: Path) -> None:
    bun = shutil.which("bun")
    if not bun:
        raise SystemExit("[pilot] 找不到 bun（TS 采集器需要）")
    difficulty = args.difficulty or str(getattr(course, "difficulty", "") or "hard")
    cmd = [
        bun,
        "tools/sim/export-option-low-rollout.ts",
        "--option-weights",
        args.option_weights,
        "--weights",
        str(weights),
        "--out",
        str(traj),
        "--stages",
        args.stages,
        "--seeds",
        args.seeds,
        "--max-ticks",
        str(args.max_ticks),
        "--alpha",
        str(args.alpha),
        "--difficulty",
        difficulty,
        "--target-mode",
        str(getattr(course, "intent_target", "nearest") or "nearest"),
    ]
    log(f"[pilot] collect: {' '.join(cmd)}")
    t0 = time.time()
    rc = subprocess.run(cmd, cwd=str(REPO_ROOT), **POPEN_NO_WINDOW).returncode
    if rc != 0:
        raise SystemExit(f"[pilot] 采集器退出码 {rc}")
    log(f"[pilot] collect done in {time.time() - t0:.1f}s → {traj}")


def main() -> None:
    os.chdir(str(REPO_ROOT))
    args = _parse()

    import torch

    from biz.course_resolve import load_course
    from biz.reward_library import build_reward_fn
    from worker.data.weights_io import save_weights_json
    from worker.models.option_low_net import warmstart_from_student
    from worker.ppo.option_low import (
        OptionLowTrainSpec,
        build_rl_net,
        chunks_from_episodes,
        load_episodes_option_low,
        update_option_low,
    )

    course = load_course(args.course)
    if str(course.mode) != "option-low":
        raise SystemExit(f"[pilot] 课程 mode={course.mode!r}，本入口只跑 option-low")

    weights = Path(args.weights or str(course.bc))
    out = Path(args.out or str(course.out))
    traj = Path(args.traj or str(course.traj))
    report_path = Path(args.report or str(out.parent / "pilot-report.json"))
    if not weights.exists():
        src = Path(args.warmstart_from)
        if not src.exists():
            raise SystemExit(f"[pilot] 起点 {weights} 不存在，warmstart 源 {src} 也不存在")
        log(f"[pilot] warmstart {src} → {weights}")
        warmstart_from_student(str(src), str(weights))

    if args.collect:
        _collect(args, course, traj, weights)

    reward_fn = build_reward_fn(course.reward_spec())
    episodes, data_meta = load_episodes_option_low(
        str(traj),
        reward_fn,
        gamma=float(course.gamma),
        lam=float(course.lam),
        normalize_ret=bool(course.normalize_ret),
        it=1,
    )
    mb = args.mb or int(course.mb)
    epochs = args.epochs or int(course.epochs)
    lr = args.lr or float(course.lr)
    log(
        f"[pilot] data: games={data_meta['games']} samples={data_meta['samples']} "
        f"reward_mean={data_meta['reward_mean']:.4f} mu_old_mean={data_meta['mu_old_mean']:.5f} "
        f"low_eq_exec={data_meta['low_eq_exec']:.4f} outcomes={data_meta['outcomes']}"
    )

    chunks = chunks_from_episodes(episodes, mb, seed=args.seed)
    model = build_rl_net(str(weights))
    opt = torch.optim.Adam(model.parameters(), lr=lr)
    t0 = time.time()
    stats = update_option_low(
        OptionLowTrainSpec(
            model=model,
            opt=opt,
            chunks=chunks,
            alpha=args.alpha,
            epochs=epochs,
            device=args.device,
            seed=args.seed,
        )
    )
    elapsed = time.time() - t0

    head_norm = float(model.low_head.weight.detach().norm())
    head_bias_norm = float(model.low_head.bias.detach().norm())

    out.parent.mkdir(parents=True, exist_ok=True)
    save_weights_json(
        model,
        str(out),
        extra_meta={
            "option_low_alpha": args.alpha,
            "pilot": {
                "traj": str(traj),
                "samples": data_meta["samples"],
                "mb": mb,
                "epochs": epochs,
                "lr": lr,
            },
        },
    )
    backup = ""
    if str(getattr(course, "backup_dir", "") or ""):
        bdir = Path(str(course.backup_dir))
        bdir.mkdir(parents=True, exist_ok=True)
        prefix = str(getattr(course, "backup_prefix", "") or "hier-option-low")
        dst = bdir / f"{prefix}.pilot.{datetime.now():%Y%m%d-%H%M%S}.json"
        shutil.copy2(out, dst)
        backup = str(dst)

    report = {
        "course": str(args.course),
        "traj": str(traj),
        "weights_in": str(weights),
        "weights_out": str(out),
        "backup": backup,
        "alpha": args.alpha,
        "mb": mb,
        "epochs": epochs,
        "lr": lr,
        "gamma": float(course.gamma),
        "lam": float(course.lam),
        "data": data_meta,
        "ppo": stats,
        "head_norm": head_norm,
        "head_bias_norm": head_bias_norm,
        "elapsed_sec": round(elapsed, 2),
    }
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    log(f"[pilot] ppo: {json.dumps(stats, ensure_ascii=False)}")
    log(f"[pilot] weights → {out}")
    log(f"[pilot] report  → {report_path}")


if __name__ == "__main__":
    run_main(main)
