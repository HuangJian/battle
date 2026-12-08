"""P2 预测臂：把 P1d 权重包成 stdin/stdout JSONL 预测服务。

TS harness 负责把每一决策拍的 obs/scalars/entities 编码好发过来；这里只做真正的模型前向，
避免在 TS 侧重写一份 U-Net（几何/算子的对账由 `tools/p1c_paddle_parity.py` 保证）。

请求（一行 JSON）：
  {"obs": <b64 u8 17*26*26>, "scalars": <b64 f32 46>, "ent": <b64 f32 17*16>,
   "mask": <b64 u8 17>, "enemy_cells": [[col,row], ...]}

响应（一行 JSON）：
  {"goals": [{"type", "targetKind", "cell", "slot", "p", "raw_type"}, ...],
   "type": <first goal 的 type，空集 = 6/HOLD>, "cell": <first goal 的 cell>,
   "raw_type": <first goal 的 P1d 类名>, "fallback": <bool>}

**多目标口径（2026-12-08）**：逐类 sigmoid > `--threshold` 即入集合（与 P1d set 指标同阈值）；
每类的 cell = 该类 heat 在**合法 25×25 顶点**内的 argmax（与 GoalToken 的 625 索引空间一致）；
SHOOT/HUNT 走实体指针（`slot` = 敌距离槽 1..4，cell 取该敌当前格，仅供诊断/距离显示）；
FREEZE 映射到 GoalController 的 HOLD（执行层无动作）⇒ 不入集合。集合按 canonical 序截前 `--max-goals` 个。
**兜底**：若无任何类过阈值，取 argmax(top-1) 当单目标（`fallback=true`）——这样多目标臂在
「模型没有信心」时退化成 §3b 的单目标臂，而不是站着不动（否则读数会被空集噪声污染）。
"""
from __future__ import annotations

import argparse
import base64
import json
import sys
from pathlib import Path
from typing import Any

import numpy as np
import torch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "nn-training"))
sys.path.insert(0, str(ROOT / "nn-training" / "probes"))

from p1c_v2_goal_action import P1cNet

N = 25
#: P1d 的 TYPE_NAMES 顺序（与 `p1c_common.TYPE_NAMES` 同源）
TYPE_NAMES = ["PICKUP", "NAVIGATE", "DEFEND", "FREEZE", "CARVE", "SHOOT", "HUNT"]
#: P1d 类型 → GoalController 的 type 枚举
TYPE_MAP = [3, 5, 1, 6, 4, 2, 2]
#: GoalController 的枚举（与 `src/nn/goal-controller.ts` 一致）
GOAL_ATTACK = 2
GOAL_HOLD = 6
#: canonical 序：DEFEND > PICKUP > ATTACK > CARVE > NAVIGATE > HOLD（与 `CANONICAL_ORDER` 一致）
CANONICAL_RANK = {1: 0, 3: 1, 2: 2, 4: 3, 5: 4, 6: 5}


def b64_u8(s: str, n: int) -> np.ndarray:
    return np.frombuffer(base64.b64decode(s), dtype=np.uint8, count=n).copy()


def b64_f32(s: str, n: int) -> np.ndarray:
    return np.frombuffer(base64.b64decode(s), dtype="<f4", count=n).copy()


def load_model(path: Path) -> P1cNet:
    payload = json.loads(path.read_text(encoding="utf-8"))
    arch = payload.get("arch") or {}
    params = payload["params"]
    model = P1cNet(
        "unet",
        0.0,
        bool(arch.get("use_goals", True)),
        action_goal=bool(arch.get("action_goal", True)),
    )
    sd: dict[str, torch.Tensor] = {}
    for name, p in params.items():
        a = np.frombuffer(base64.b64decode(p["data"]), dtype="<f4").reshape(p["shape"]).copy()
        sd[name] = torch.from_numpy(a)
    model.load_state_dict(sd, strict=True)
    model.eval()
    return model


def heat_cell(h: np.ndarray) -> int:
    """合法 25×25 顶点内的 heat argmax（625 索引空间，与 GoalToken 口径一致）。"""
    return int(h[:N, :N].reshape(-1).argmax())


def make_goal(
    t: int,
    p: float,
    heat: np.ndarray,
    slot_k: int,
    enemy_cells: list[list[int]],
) -> dict[str, Any]:
    goal_type = TYPE_MAP[t]
    goal: dict[str, Any] = {
        "type": goal_type,
        "targetKind": 1,
        "cell": heat_cell(heat[t]),
        "slot": 0,
        "p": round(p, 4),
        "raw_type": TYPE_NAMES[t],
    }
    if goal_type == GOAL_ATTACK and slot_k < len(enemy_cells):
        # 只有「确实有敌人可指」时才走实体指针；没有敌人就保留 kind=1（heat 格），
        # 否则执行器会在 cellOf 里解不出实体、当场把整个集合弹成不可达。
        goal["targetKind"] = 2
        goal["slot"] = slot_k + 1
        col, row = enemy_cells[slot_k]
        goal["cell"] = int(row) * N + int(col)
    return goal


def predict_action(model: P1cNet, req: dict[str, Any]) -> dict[str, Any]:
    """C9 扁手臂：直接给动作（move4 / fire3 / hold2），不经过目标层。"""
    obs = b64_u8(req["obs"], 17 * 26 * 26).reshape(1, 17, 26, 26).astype(np.float32) / 255.0
    scalars = b64_f32(req["scalars"], 46).reshape(1, 46)
    ent = b64_f32(req["ent"], 17 * 16).reshape(1, 17, 16)
    mask = b64_u8(req["mask"], 17).astype(np.float32).reshape(1, 17)
    with torch.no_grad():
        _t, _h, action, _s = model(
            torch.from_numpy(obs),
            torch.from_numpy(scalars),
            torch.from_numpy(ent),
            torch.from_numpy(mask),
        )
    logits = action[0].cpu().numpy()
    return {
        "action": {
            "move": int(logits[0:4].argmax()),
            "fire": int(logits[4:7].argmax()),
            "hold": int(logits[7:9].argmax()),
        }
    }


def predict(
    model: P1cNet,
    req: dict[str, Any],
    threshold: float = 0.5,
    max_goals: int = 4,
) -> dict[str, Any]:
    if req.get("mode") == "action":
        return predict_action(model, req)
    obs = b64_u8(req["obs"], 17 * 26 * 26).reshape(1, 17, 26, 26).astype(np.float32) / 255.0
    scalars = b64_f32(req["scalars"], 46).reshape(1, 46)
    ent = b64_f32(req["ent"], 17 * 16).reshape(1, 17, 16)
    mask = b64_u8(req["mask"], 17).astype(np.float32).reshape(1, 17)
    with torch.no_grad():
        type_logits, heat, _action, slot_logits = model(
            torch.from_numpy(obs),
            torch.from_numpy(scalars),
            torch.from_numpy(ent),
            torch.from_numpy(mask),
        )
    probs = torch.sigmoid(type_logits)[0].cpu().numpy()
    heat_np = heat[0].cpu().numpy()  # [TYPE_DIM, 26, 26]
    slot_k = int(np.argmax(slot_logits[0].cpu().numpy())) if slot_logits is not None else 0
    enemy_cells = req.get("enemy_cells") or []

    goals: list[dict[str, Any]] = []
    for t in range(len(TYPE_NAMES)):
        p = float(probs[t])
        if p <= threshold:
            continue
        if TYPE_MAP[t] == GOAL_HOLD:  # FREEZE：执行层无空间目标
            continue
        goals.append(make_goal(t, p, heat_np, slot_k, enemy_cells))

    fallback = False
    if not goals:
        raw = int(type_logits[0].argmax().item())
        if TYPE_MAP[raw] != GOAL_HOLD:
            goals.append(make_goal(raw, float(probs[raw]), heat_np, slot_k, enemy_cells))
            fallback = True

    goals.sort(key=lambda g: CANONICAL_RANK.get(int(g["type"]), 9))
    goals = goals[: max(1, max_goals)]
    head = goals[0] if goals else None
    # 退化诊断：heat 若近乎平厥（top1-top2 很小），argmax 的格子就没有意义。
    # 旧的单目标臂报告里「预测距离 23.82 格 + 100%」很可能就是这个退化（argmax 恒指同一角）。
    best_raw = int(type_logits[0].argmax().item())
    hmargin = 0.0
    if heat_np.size:
        top2 = np.partition(heat_np[best_raw, :N, :N].reshape(-1), -2)[-2:]
        hmargin = float(top2[1] - top2[0])
    return {
        "goals": goals,
        "type": int(head["type"]) if head else GOAL_HOLD,
        "cell": int(head["cell"]) if head else 0,
        "raw_type": str(head["raw_type"]) if head else "",
        "fallback": fallback,
        "heat_margin": round(hmargin, 4),
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--weights", required=True)
    ap.add_argument("--threshold", type=float, default=0.5, help="逐类 sigmoid 入集合阈值（P1d 口径）")
    ap.add_argument("--max-goals", type=int, default=4, help="集合上限（GOAL_SLOTS=4）")
    args = ap.parse_args()
    path = Path(args.weights)
    if not path.is_absolute():
        path = ROOT / path
    model = load_model(path)
    print(f"[p1d-predict] ready weights={path}", file=sys.stderr, flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            out = predict(model, json.loads(line), args.threshold, args.max_goals)
        except Exception as exc:  # 响亮失败，不静默吐默认目标
            print(json.dumps({"error": repr(exc)}), flush=True)
            continue
        print(json.dumps(out), flush=True)


if __name__ == "__main__":
    main()
