"""P2 预测臂：把 P1d 权重包成 stdin/stdout JSONL 预测服务。

TS harness 负责把每一决策拍的 obs/scalars/entities 编码好发过来；这里只做真正的模型前向，
避免在 TS 侧重写一份 U-Net（几何/算子的对账由 `tools/p1c_paddle_parity.py` 保证）。

请求（一行 JSON）：
  {"obs": <b64 u8 17*26*26>, "scalars": <b64 f32 46>, "ent": <b64 f32 17*16>,
   "mask": <b64 u8 17>, "enemy_cells": [[col,row], ...]}

响应（一行 JSON）：
  {"type": <GoalController 的 type>, "cell": <0..624>, "raw_type": <P1d type 名>}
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
#: P1d 的 TYPE_NAMES 顺序 → GoalController 的 type 枚举
TYPE_MAP = [3, 5, 1, 6, 4, 2, 2]  # PICKUP,NAVIGATE,DEFEND,FREEZE,CARVE,SHOOT,HUNT


def b64_u8(s: str, n: int) -> np.ndarray:
    return np.frombuffer(base64.b64decode(s), dtype=np.uint8, count=n).copy()


def b64_f32(s: str, n: int) -> np.ndarray:
    return np.frombuffer(base64.b64decode(s), dtype="<f4", count=n).copy()


def load_model(path: Path) -> P1cNet:
    payload = json.loads(path.read_text(encoding="utf-8"))
    params = payload["params"]
    model = P1cNet("unet", 0.0, True, action_goal=True)
    sd: dict[str, torch.Tensor] = {}
    for name, p in params.items():
        a = np.frombuffer(base64.b64decode(p["data"]), dtype="<f4").reshape(p["shape"]).copy()
        sd[name] = torch.from_numpy(a)
    model.load_state_dict(sd, strict=True)
    model.eval()
    return model


def predict(model: P1cNet, req: dict[str, Any]) -> dict[str, Any]:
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
    raw = int(type_logits[0].argmax().item())
    goal_type = TYPE_MAP[raw]

    # 空间型目标：在合法 25×25 顶点里取 heat 最大；实体型（SHOOT/HUNT）按 slot 选敌人。
    h = heat[0, raw].cpu().numpy()
    best = -1e30
    cell = 0
    for r in range(N):
        for c in range(N):
            v = float(h[r, c])
            if v > best:
                best = v
                cell = r * N + c
    if goal_type == 2 and req.get("enemy_cells"):
        slots = slot_logits[0].cpu().numpy()
        k = int(np.argmax(slots)) % len(req["enemy_cells"])
        col, row = req["enemy_cells"][k]
        cell = int(row) * N + int(col)
    return {"type": goal_type, "cell": cell, "raw_type": raw}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--weights", required=True)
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
            out = predict(model, json.loads(line))
        except Exception as exc:  # 响亮失败，不静默吐默认目标
            print(json.dumps({"error": repr(exc)}), flush=True)
            continue
        print(json.dumps(out), flush=True)


if __name__ == "__main__":
    main()
