"""
p1b_gate.py — P1b gate：空间 heatmap + slot-specific type 头。

门：
  * AP >= stage-equal marginal +10pp（prevalence >=5%）；
  * top1 type share < 最大边际 +5pp；
  * target_hit1 >= 50% 且 target 距离中位数 <= 1 格；
  * set precision/recall >= 50%（>=2 目标决策）；
  * exact2 只报，不作为唯一门。
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

from p1_gate import const_exact

ROOT = Path(__file__).resolve().parents[2]
TYPE_NAMES = ["NONE", "DEFEND", "ATTACK", "PICKUP", "CARVE", "NAVIGATE", "HOLD"]


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser()
    p.add_argument("--out", default="tmp/p1b", help="report dir produced by p1b_goal_head.py")
    return p.parse_args()


def main() -> None:
    args = parse_args()
    data = ROOT / "tmp/goal-labels"
    out = Path(args.out)
    if not out.is_absolute():
        out = ROOT / out
    manifest = json.loads((data / "manifest.json").read_text(encoding="utf-8"))
    marginal = manifest["summary"]["stageEqualMarginal"]
    report = json.loads((out / "report.json").read_text(encoding="utf-8"))
    base_exact, top_count, n_exact = const_exact(data)
    max_marg = max(marginal.values())
    gate = {
        "const_exact": base_exact,
        "const_top_count": top_count,
        "const_n": n_exact,
        "max_marginal": max_marg,
        "arms": {},
    }
    lines = [
        "# P1b gate",
        "",
        f"- const exact2: {base_exact:.4f} ({top_count}/{n_exact})",
        f"- max marginal: {max_marg:.4f}",
        "",
    ]
    for arm, s in report["summary"].items():
        checks = {}
        for t in range(1, 6):
            name = TYPE_NAMES[t]
            ap = s.get(f"AP_{name}")
            m = marginal.get(name)
            if ap is None or m is None:
                continue
            if m < 0.05:
                checks[f"AP_{name}"] = {"status": "report_only", "ap": ap, "marginal": m}
            else:
                checks[f"AP_{name}"] = {
                    "status": "pass" if ap >= m + 0.10 else "fail",
                    "ap": ap,
                    "marginal": m,
                    "threshold": m + 0.10,
                }
        top1 = s.get("top1_type_share")
        checks["top1_type_share"] = {
            "status": "pass" if top1 is not None and top1 < max_marg + 0.05 else "fail",
            "value": top1,
            "threshold": max_marg + 0.05,
        }
        hit = s.get("target_hit1")
        dist = s.get("target_dist_median")
        checks["target_hit1"] = {"status": "pass" if hit is not None and hit >= 0.5 else "fail", "value": hit, "threshold": 0.5}
        checks["target_dist_median"] = {
            "status": "pass" if dist is not None and dist <= 1.0 else "fail",
            "value": dist,
            "threshold": 1.0,
        }
        for key in ("set_precision", "set_recall"):
            v = s.get(key)
            checks[key] = {"status": "pass" if v is not None and v >= 0.5 else "fail", "value": v, "threshold": 0.5}
        checks["exact2"] = {"status": "report_only", "value": s.get("exact2"), "const": base_exact}
        gate["arms"][arm] = checks
        lines.append(f"## {arm}")
        for k, v in checks.items():
            lines.append(f"- {k}: {json.dumps(v, ensure_ascii=False)}")
        lines.append("")
    (out / "gate.json").write_text(json.dumps(gate, ensure_ascii=False, indent=2), encoding="utf-8")
    (out / "gate.md").write_text("\n".join(lines), encoding="utf-8")
    print(json.dumps(gate, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
