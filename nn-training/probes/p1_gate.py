"""
p1_gate.py — P1 gate 评估（读取 tmp/p1/report.json，不训练）。

门（plan/spatial-goal-set-policy.plan.md §5.2）：
  * prevalence >=5% 的类：AP >= stage-equal marginal +10pp；
  * top-1 type share < 最大边际 +5pp；
  * exact2 >= 常量基线 +10pp；
  * NAVIGATE 只报不判。
"""
from __future__ import annotations

import json
from collections import Counter
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
TYPE_NAMES = ["NONE", "DEFEND", "ATTACK", "PICKUP", "CARVE", "NAVIGATE", "HOLD"]
CELL_DIM = 625
ENTITY_DIM = 4


def target_class(kind: int, cell: int, slot: int) -> int:
    if kind == 1:
        return int(min(max(cell, 0), CELL_DIM - 1))
    if kind == 2:
        return CELL_DIM + int(min(max(slot - 1, 0), ENTITY_DIM - 1))
    return 0


def const_exact(data_dir: Path) -> tuple[float, int, int]:
    gtype = np.load(data_dir / "goal_type.npy")
    gkind = np.load(data_dir / "goal_target_kind.npy")
    gcell = np.load(data_dir / "goal_cell.npy")
    gslot = np.load(data_dir / "goal_slot.npy")
    gvalid = np.load(data_dir / "goal_valid.npy")
    sets = Counter()
    n = 0
    for i in range(gtype.shape[0]):
        s = set()
        for j in range(4):
            t = int(gtype[i, j])
            if t == 0 or int(gvalid[i, j]) != 1:
                continue
            s.add((t, target_class(int(gkind[i, j]), int(gcell[i, j]), int(gslot[i, j]))))
        if len(s) >= 2:
            n += 1
            sets[frozenset(s)] += 1
    top = sets.most_common(1)[0][1] if sets else 0
    return (top / n if n else 0.0, top, n)


def main() -> None:
    data_dir = ROOT / "tmp/goal-labels"
    p1_dir = ROOT / "tmp/p1"
    manifest = json.loads((data_dir / "manifest.json").read_text(encoding="utf-8"))
    marginal = manifest["summary"]["stageEqualMarginal"]
    report = json.loads((p1_dir / "report.json").read_text(encoding="utf-8"))
    base_exact, top_count, n_exact = const_exact(data_dir)
    max_marg = max(marginal.values())
    gate = {
        "const_exact": base_exact,
        "const_top_count": top_count,
        "const_n": n_exact,
        "max_marginal": max_marg,
        "arms": {},
    }
    lines = [
        "# P1 gate",
        "",
        f"- const exact2 baseline: {base_exact:.4f} ({top_count}/{n_exact})",
        f"- max marginal: {max_marg:.4f}",
        "",
    ]
    for arm, summary in report["summary"].items():
        checks = {}
        for t in range(1, 6):
            name = TYPE_NAMES[t]
            ap = summary.get(f"AP_{name}")
            m = marginal.get(name)
            if m is None or ap is None:
                continue
            if m < 0.05:
                checks[f"AP_{name}"] = {"status": "report_only", "ap": ap, "marginal": m}
                continue
            ok = ap >= m + 0.10
            checks[f"AP_{name}"] = {"status": "pass" if ok else "fail", "ap": ap, "marginal": m, "threshold": m + 0.10}
        top1 = summary.get("top1_type_share")
        checks["top1_type_share"] = {
            "status": "pass" if top1 is not None and top1 < max_marg + 0.05 else "fail",
            "value": top1,
            "threshold": max_marg + 0.05,
        }
        exact = summary.get("exact2")
        checks["exact2"] = {
            "status": "pass" if exact is not None and exact >= base_exact + 0.10 else "fail",
            "value": exact,
            "threshold": base_exact + 0.10,
        }
        gate["arms"][arm] = checks
        lines.append(f"## {arm}")
        for k, v in checks.items():
            lines.append(f"- {k}: {json.dumps(v, ensure_ascii=False)}")
        lines.append("")
    (p1_dir / "gate.json").write_text(json.dumps(gate, ensure_ascii=False, indent=2), encoding="utf-8")
    (p1_dir / "gate.md").write_text("\n".join(lines), encoding="utf-8")
    print(json.dumps(gate, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
