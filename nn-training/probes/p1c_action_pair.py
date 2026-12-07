"""
p1c_action_pair.py — P1c action 有用性复验的配对差值/CI 汇总。

读取 p1c_v2_goal_action.py 产出的 report.json（每份一个臂），按 fold 对齐，
计算 goal - flat 的逐折差值、均值、配对 t 95% CI，并判定预注册门：
  mean Δ exact ≥ +1pp 且 95% CI LCB > 0。

多 seed（plan §5.2c）：每个臂可给多份 report.json（逗号分隔或重复旗标），
先在同一 fold 内对 seed 取平均，再对 fold 做配对 t（不把 seed×fold 当独立样本）。

用法（在仓库根）：
  nn-training/.venv/Scripts/python.exe ^
    nn-training/probes/p1c_action_pair.py ^
    --flat tmp/p1c-x104-s20261206/report.json,tmp/p1c-x104-s20261207/report.json,tmp/p1c-x104-s20261208/report.json ^
    --goal tmp/p1c-x104-s20261206g/report.json,... ^
    --out tmp/p1c-action-pair-x104

产物：<out>.json、<out>.md
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

import numpy as np

# 双侧 95% t 临界值（df=1..10）；5 折 df=4 → 2.776。
T95 = {
    1: 12.706,
    2: 4.303,
    3: 3.182,
    4: 2.776,
    5: 2.571,
    6: 2.447,
    7: 2.365,
    8: 2.306,
    9: 2.262,
    10: 2.228,
}
METRICS = ["act_exact", "act_move_acc", "act_fire_acc", "act_hold_acc"]


def load_report(path: Path) -> dict[int, dict[str, float]]:
    report = json.loads(path.read_text(encoding="utf-8"))
    rows: dict[int, dict[str, float]] = {}
    for key, results in report["results"].items():
        if key == "summary":
            continue
        for res in results:
            rows[int(res["fold"])] = res["val"]
    if not rows:
        raise SystemExit(f"no per-fold results in {path}")
    return rows


def split_paths(spec: str) -> list[Path]:
    return [Path(x) for x in spec.split(",") if x.strip()]


def load_report_multi(paths: list[Path]) -> dict[int, dict[str, float]]:
    """多 seed：同一 fold 内逐指标取平均（plan §5.2c 聚合口径）。"""
    if len(paths) == 1:
        return load_report(paths[0])
    per_seed = [load_report(p) for p in paths]
    fold_sets = [set(r) for r in per_seed]
    if any(fs != fold_sets[0] for fs in fold_sets[1:]):
        raise SystemExit(f"seed 间 fold 集合不一致：{[sorted(fs) for fs in fold_sets]}")
    out: dict[int, dict[str, float]] = {}
    for f in sorted(fold_sets[0]):
        keys = set(per_seed[0][f])
        for r in per_seed[1:]:
            keys &= set(r[f])
        row: dict[str, float] = {}
        for k in keys:
            vals = [r[f][k] for r in per_seed]
            if any(isinstance(v, float) and np.isnan(v) for v in vals):
                continue
            row[k] = float(np.mean(vals))
        out[f] = row
    return out


def compare(flat: dict[int, dict[str, float]], goal: dict[int, dict[str, float]], path: str) -> dict[str, Any]:
    folds = sorted(set(flat) & set(goal))
    out: dict[str, Any] = {"path": path, "folds": folds, "metrics": {}}
    for metric in METRICS:
        vals = [goal[f][metric] for f in folds]
        base = [flat[f][metric] for f in folds]
        diffs = [g - b for g, b in zip(vals, base, strict=True)]
        n = len(diffs)
        mean = float(np.mean(diffs)) if n else float("nan")
        std = float(np.std(diffs, ddof=1)) if n > 1 else float("nan")
        se = std / np.sqrt(n) if n > 1 else float("nan")
        t = T95.get(n - 1, 1.96) if n > 1 else float("nan")
        out["metrics"][metric] = {
            "folds": folds,
            "goal": vals,
            "flat": base,
            "delta": diffs,
            "mean": mean,
            "std": std,
            "se": se,
            "t95": t,
            "lcb": mean - t * se if n > 1 else float("nan"),
            "ucb": mean + t * se if n > 1 else float("nan"),
            "mean_pp": mean * 100 if n else float("nan"),
            "lcb_pp": (mean - t * se) * 100 if n > 1 else float("nan"),
            "ucb_pp": (mean + t * se) * 100 if n > 1 else float("nan"),
        }
    m = out["metrics"]["act_exact"]
    out["gate"] = {
        "mean_pp_ge_1": bool(m["mean_pp"] >= 1.0),
        "lcb_pp_gt_0": bool(m["lcb_pp"] > 0.0),
        "pass": bool(m["mean_pp"] >= 1.0 and m["lcb_pp"] > 0.0),
    }
    return out


def md_table(name: str, cmp: dict[str, Any]) -> list[str]:
    lines = [f"### {name}", "", "| metric | mean Δpp | 95% CI | 逐折 Δpp |", "|---|---:|---|---|"]
    for metric in METRICS:
        m = cmp["metrics"][metric]
        folds = ", ".join(f"{d * 100:+.2f}" for d in m["delta"])
        lines.append(
            f"| {metric} | {m['mean_pp']:+.2f} | "
            f"[{m['lcb_pp']:+.2f}, {m['ucb_pp']:+.2f}] | {folds} |"
        )
    gate = cmp["gate"]
    lines.append("")
    lines.append(
        f"门（mean Δ exact ≥ +1pp 且 LCB>0）：**{'PASS' if gate['pass'] else 'FAIL'}**"
        f"（mean {cmp['metrics']['act_exact']['mean_pp']:+.2f}pp，"
        f"LCB {cmp['metrics']['act_exact']['lcb_pp']:+.2f}pp）"
    )
    lines.append("")
    return lines


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--flat", required=True)
    p.add_argument("--goal", required=True, help="主臂 G")
    p.add_argument("--secondary", default="")
    p.add_argument("--diagnostic", default="")
    p.add_argument("--goal-label", default="G 主臂（goal-conditioned）")
    p.add_argument("--secondary-label", default="W secondary（goal-weighted）")
    p.add_argument("--diagnostic-label", default="D diagnostic（goal-detached）")
    p.add_argument("--out", required=True)
    args = p.parse_args()

    flat_paths = split_paths(args.flat)
    goal_paths = split_paths(args.goal)
    flat = load_report_multi(flat_paths)
    result: dict[str, Any] = {
        "flat": args.flat,
        "flat_seeds": [str(p) for p in flat_paths],
        "primary": None,
        "secondary": None,
        "diagnostic": None,
    }
    md = ["# P1c action 有用性配对结果", "", f"flat = `{args.flat}`", ""]
    result["primary"] = compare(flat, load_report_multi(goal_paths), args.goal)
    result["primary"]["seeds"] = [str(p) for p in goal_paths]
    md += md_table(args.goal_label, result["primary"])
    if args.secondary:
        result["secondary"] = compare(flat, load_report_multi(split_paths(args.secondary)), args.secondary)
        md += md_table(args.secondary_label, result["secondary"])
    if args.diagnostic:
        result["diagnostic"] = compare(flat, load_report_multi(split_paths(args.diagnostic)), args.diagnostic)
        md += md_table(args.diagnostic_label, result["diagnostic"])

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.with_suffix(".json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    out.with_suffix(".md").write_text("\n".join(md), encoding="utf-8")
    print(json.dumps(result["primary"]["gate"], ensure_ascii=False))
    print(f"wrote {out.with_suffix('.json')} / {out.with_suffix('.md')}")


if __name__ == "__main__":
    main()
