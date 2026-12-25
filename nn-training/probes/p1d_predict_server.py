"""P2 预测臂：把 P1d 权重包成 stdin/stdout JSONL 预测服务。

TS harness 负责把每一决策拍的 obs/scalars/entities 编码好发过来；这里只做真正的模型前向，
避免在 TS 侧重写一份 U-Net（几何/算子的对账由 `tools/p1c_paddle_parity.py` 保证）。

请求（一行 JSON）：
  {"obs": <b64 u8 17*26*26>, "scalars": <b64 f32 46>, "ent": <b64 f32 17*16>,
   "mask": <b64 u8 17>, "enemy_cells": [[col,row], ...]}

**goal_cond 权重（S2）**：纯动作臂，不预测 goal set。请求必须带外部 goal token
  "goal_type": [4] u8 (0 空 / 1..7 v2 类), "goal_feat": [4][8] f32,
  "goal_valid": [4] u8；缺字段或走目标模式 ⇒ 响亮报错，不静默喂零。

响应（一行 JSON）：
  {"goals": [{"type", "targetKind", "cell", "slot", "p", "raw_type"}, ...],
   "type": <first goal 的 type，空集 = 6/HOLD>, "cell": <first goal 的 cell>,
   "raw_type": <first goal 的 P1d 类名>, "fallback": <bool>, "heat_margin": <float>,
   "ood": <bool>}

**多目标口径（2026-12-08 修正）**：执行集合只收**已过 P1d target 门**的类：
PICKUP/DEFEND 用 heat argmax（25×25 合法顶点）；SHOOT/HUNT 用实体指针（必须有活敌，
slot = 敌距离槽 1..4；cell 取该敌当前格，仅供诊断/距离显示），并**分别输出 SHOOT=7 / HUNT=8**
（不再合成 ATTACK）；FREEZE 无目标。NAVIGATE/CARVE 默认不出（target 门 report-only；
`--allow-ungated` 仅作诊断）；ATTACK 无敌人时**不回退 heat**（heat 是弹道拦截点，不是导航目标）。
obs ch7..16 全零 ⇒ OOD 空场，返回空集（`ood=true`），不伪造目标。集合按 canonical 序截前 `--max-goals` 个。
**兜底**：无类过阈值时只退到「有敌可指的 SHOOT/HUNT」（`fallback=true`）；空间类低置信不猜。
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
#: 外部 goal token 形状（与 `p1c_common.GOAL_SLOTS/GOAL_FEAT_DIM` 同源）。
GOAL_SLOTS = 4
GOAL_FEAT_DIM = 8
#: P1d 的 TYPE_NAMES 顺序（与 `p1c_common.TYPE_NAMES` 同源）
TYPE_NAMES = ["PICKUP", "NAVIGATE", "DEFEND", "FREEZE", "CARVE", "SHOOT", "HUNT"]
#: P1d 类型 → GoalController 的 type 枚举（2026-12-08：SHOOT/HUNT 不再合成 ATTACK）
TYPE_MAP = [3, 5, 1, 6, 4, 7, 8]
#: GoalController 的枚举（与 `src/nn/goal-controller.ts` 一致）
GOAL_DEFEND = 1
GOAL_PICKUP = 3
GOAL_HOLD = 6
GOAL_SHOOT = 7
GOAL_HUNT = 8
#: canonical 序：DEFEND > PICKUP > SHOOT > HUNT > ATTACK(legacy) > CARVE > NAVIGATE > HOLD
CANONICAL_RANK = {1: 0, 3: 1, 7: 2, 8: 3, 2: 4, 4: 5, 5: 6, 6: 7}
#: 观测网格（heat 是 26×26；GoalToken 合法顶点是 25×25）。
BOARD = 26

# ---- 执行目标资格（2026-12-08）----
# P1d 的 target 门只确认了 PICKUP/DEFEND 的 heat 与 SHOOT/HUNT 的实体指针；
# NAVIGATE/CARVE 的 heat 在 target 门里是 report-only（逐格 hit 仅 ~2%/1.5%），
# 不能当执行目标。此前把它们也解码成 GoalToken，是预测臂「目标格乱指」的直接原因。
GATED_SPATIAL = {0, 2}  # PICKUP / DEFEND
GATED_ENTITY = {5, 6}  # SHOOT / HUNT（heat 是弹道拦截格；分别输出 7/8，不再合成 ATTACK）
UNGATED_SPATIAL = {1, 4}  # NAVIGATE / CARVE：只作诊断，--allow-ungated 才进集合
#: 低置信兜底只对实体类生效（空间类低置信不猜，避免在 OOD 输入上又指固定角）。
ATTACK_FALLBACK_MIN = 0.3


def is_ood(obs_u8: np.ndarray) -> bool:
    """敌方相关通道（7..16）全零 ⇒ P1d 训练分布外的空场。

    人类 x104 语料里这种帧只有 **3/223,257（0.001%）**；2026-12-08 实测把人类帧的
    obs[7:17] 清零即可复现「heat argmax 恒指 cell 0」，把空场帧的 obs[7:17] 换成人类帧
    又恢复出可变目标。⇒ 这不是执行器问题，也不是模型在真实场景里「选错格」，而是
    预测臂喂了一个模型几乎没见过的输入。此输入下返回空集，不伪造目标。
    """
    return not bool(obs_u8[7 * BOARD * BOARD : 17 * BOARD * BOARD].any())


def b64_u8(s: str, n: int) -> np.ndarray:
    return np.frombuffer(base64.b64decode(s), dtype=np.uint8, count=n).copy()


def b64_f32(s: str, n: int) -> np.ndarray:
    return np.frombuffer(base64.b64decode(s), dtype="<f4", count=n).copy()


def load_model(path: Path) -> P1cNet:
    payload = json.loads(path.read_text(encoding="utf-8"))
    arch = payload.get("arch") or {}
    goal_cond = bool(arch.get("goal_cond", False))
    head_split = bool(arch.get("head_split", False))
    three_switch = bool(arch.get("three_switch", False))
    if goal_cond and int(arch.get("goal_feat_dim", GOAL_FEAT_DIM)) != GOAL_FEAT_DIM:
        raise SystemExit(
            f"goal_cond 权重的 goal_feat_dim={arch.get('goal_feat_dim')}，"
            f"本服务只认 {GOAL_FEAT_DIM}（先对齐语料/模型契约）"
        )
    params = payload["params"]
    model = P1cNet(
        "unet",
        0.0,
        False if goal_cond else bool(arch.get("use_goals", True)),
        action_goal=False if goal_cond else bool(arch.get("action_goal", True)),
        goal_cond=goal_cond,
        head_split=head_split,
        three_switch=three_switch,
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
    allow_ungated: bool = False,
) -> dict[str, Any] | None:
    """P1d 类 t → 一个可执行 GoalToken；不在资格内的类返回 None。

    · PICKUP/DEFEND：heat argmax（已过 target 门）；
    · SHOOT/HUNT：必须指向真实敌人槽（targetKind=2）；无敌人 ⇒ None。
      分别输出 type=7/8（执行器分别做「停下开火」/「追击开火」）；**不再回退到 heat 格**——
      heat 是弹道拦截点，不是导航目标，空场上还会退化到边角；
    · NAVIGATE/CARVE：默认 None（report-only）；`--allow-ungated` 时才走 heat 诊断；
    · FREEZE：None（执行层无动作）。
    """
    goal_type = TYPE_MAP[t]
    if goal_type == GOAL_HOLD:
        return None
    if t in GATED_SPATIAL or (allow_ungated and t in UNGATED_SPATIAL):
        return {
            "type": goal_type,
            "targetKind": 1,
            "cell": heat_cell(heat[t]),
            "slot": 0,
            "p": round(p, 4),
            "raw_type": TYPE_NAMES[t],
        }
    if t in GATED_ENTITY:
        if slot_k >= len(enemy_cells):
            return None
        col, row = enemy_cells[slot_k]
        return {
            "type": goal_type,
            "targetKind": 2,
            "cell": int(row) * N + int(col),
            "slot": slot_k + 1,
            "p": round(p, 4),
            "raw_type": TYPE_NAMES[t],
        }
    return None


def select_goals(
    probs: np.ndarray,
    heat: np.ndarray,
    slot_k: int,
    enemy_cells: list[list[int]],
    *,
    threshold: float = 0.5,
    max_goals: int = 4,
    allow_ungated: bool = False,
    attack_fallback_min: float = ATTACK_FALLBACK_MIN,
) -> tuple[list[dict[str, Any]], bool]:
    """逐类 sigmoid > threshold 入集合；无类过阈值时只对实体类做低置信兜底。

    返回 `(goals, fallback)`；goals 已按 canonical 序排序并截断。
    """
    goals: list[dict[str, Any]] = []
    for t in range(len(TYPE_NAMES)):
        p = float(probs[t])
        if p <= threshold:
            continue
        g = make_goal(t, p, heat, slot_k, enemy_cells, allow_ungated)
        if g is not None:
            goals.append(g)
    fallback = False
    if not goals:
        # 兜底的原意是「模型没信心时退化成单目标臂，而不是站着不动」；但只应退化到
        # 仍能执行的实体目标（有敌人可指）。空间类低置信不猜——那正是旧实现在
        # 无敌人时恒指 cell 0 的来源。
        eligible = [
            t
            for t in GATED_ENTITY
            if float(probs[t]) >= attack_fallback_min and slot_k < len(enemy_cells)
        ]
        if eligible:
            t = max(eligible, key=lambda k: float(probs[k]))
            g = make_goal(t, float(probs[t]), heat, slot_k, enemy_cells, allow_ungated)
            if g is not None:
                goals.append(g)
                fallback = True
    goals.sort(key=lambda g: CANONICAL_RANK.get(int(g["type"]), 9))
    return goals[: max(1, max_goals)], fallback


def goal_tensors(
    req: dict[str, Any],
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    """请求里的 4 槽外部 goal token → `goal_type [1,4]` / `goal_feat [1,4,8]` / `goal_valid [1,4]`。

    空槽约定：type=0、valid=0、feat 全零（与 `export-goal-corpus-v2.ts --stream` 一致）。
    形状/值域不对就抛错——预测臂不许猜 token，也不许把缺字段当空集静默跑。
    """
    raw_t = req.get("goal_type")
    raw_f = req.get("goal_feat")
    raw_v = req.get("goal_valid")
    if raw_t is None or raw_f is None or raw_v is None:
        raise ValueError(
            "goal_cond 请求缺 goal_type/goal_feat/goal_valid（4 槽外部 goal token）"
        )
    gt = np.asarray(raw_t, dtype=np.int64)
    gf = np.asarray(raw_f, dtype=np.float32)
    gv = np.asarray(raw_v, dtype=np.int64)
    if gt.shape != (GOAL_SLOTS,) or gv.shape != (GOAL_SLOTS,):
        raise ValueError(f"goal_type/goal_valid 必须是 [{GOAL_SLOTS}]，收到 {gt.shape}/{gv.shape}")
    if gf.size != GOAL_SLOTS * GOAL_FEAT_DIM:
        raise ValueError(
            f"goal_feat 必须是 [{GOAL_SLOTS},{GOAL_FEAT_DIM}]（或展平 {GOAL_SLOTS * GOAL_FEAT_DIM}），收到 {gf.shape}"
        )
    gf = gf.reshape(GOAL_SLOTS, GOAL_FEAT_DIM)
    if not np.isfinite(gf).all():
        raise ValueError("goal_feat 含 NaN/Inf")
    if int(gt.min()) < 0 or int(gt.max()) > 7:
        raise ValueError(f"goal_type 取值必须 0..7，收到 [{int(gt.min())},{int(gt.max())}]")
    if int(gv.min()) < 0 or int(gv.max()) > 1:
        raise ValueError(f"goal_valid 只能是 0/1，收到 [{int(gv.min())},{int(gv.max())}]")
    return (
        torch.from_numpy(gt).unsqueeze(0),
        torch.from_numpy(gf).unsqueeze(0),
        torch.from_numpy(gv).unsqueeze(0),
    )


def predict_action(model: P1cNet, req: dict[str, Any], switch_threshold: float = 0.5) -> dict[str, Any]:
    """C9 扁手臂 / S2 goal_cond：直接给动作（move4 / fire3 / hold2），不经过目标层。

    `goal_cond` 权重读请求里的外部 goal token；flat 权重忽略该字段（架构由权重决定）。
    """
    obs = b64_u8(req["obs"], 17 * 26 * 26).reshape(1, 17, 26, 26).astype(np.float32) / 255.0
    scalars = b64_f32(req["scalars"], 46).reshape(1, 46)
    ent = b64_f32(req["ent"], 17 * 16).reshape(1, 17, 16)
    mask = b64_u8(req["mask"], 17).astype(np.float32).reshape(1, 17)
    gt = gf = gv = None
    if model.goal_cond:
        gt, gf, gv = goal_tensors(req)
    with torch.no_grad():
        _t, _h, action, _s = model(
            torch.from_numpy(obs),
            torch.from_numpy(scalars),
            torch.from_numpy(ent),
            torch.from_numpy(mask),
            gt,
            gf,
            gv,
        )
    logits = action[0].cpu().numpy()
    diag: dict[str, Any] = {}
    if model.head_split:
        # head-split：单开关=第 10 列；three_switch：第 10/11/12 列各管 move/fire/hold。
        prev = req.get("prev_action") or [0, 0, 0]
        if model.three_switch:
            probs = torch.sigmoid(action[0, 9:12]).cpu().numpy()
            sw = probs >= float(switch_threshold)
            diag["switch_prob"] = [round(float(p), 4) for p in probs]
            diag["switch"] = [bool(x) for x in sw]
            if not bool(sw.any()):
                return {"action": {"move": int(prev[0]), "fire": int(prev[1]),
                                   "hold": int(prev[2]), "diag": diag}}
            final = [int(prev[k]) if not sw[k] else [0, 1, 2][k] for k in range(3)]
            return {"action": {"move": final[0], "fire": final[1],
                               "hold": final[2], "diag": diag}}
        sw_prob = float(torch.sigmoid(action[0, 9]).item())
        sw = sw_prob >= float(switch_threshold)
        diag["switch_prob"] = round(sw_prob, 4)
        diag["switch"] = bool(sw)
        if not sw:
            return {
                "action": {
                    "move": int(prev[0]), "fire": int(prev[1]), "hold": int(prev[2]),
                    "diag": diag,
                }
            }
    if _t is not None:
        # 决策序列诊断（2026-12-08 用户口径：先看「给了什么 goal」）
        tp = torch.sigmoid(_t)[0].cpu().numpy()
        heat = _h[0].float()
        flat = heat.reshape(-1)
        top2 = torch.topk(flat, 2).values.cpu().numpy()
        diag = {
            "type_probs": [round(float(x), 4) for x in tp],
            "type_argmax": int(tp.argmax()),
            "heat_cell": int(flat.argmax().item()),
            "heat_margin": round(float(top2[0] - top2[1]), 4),
        }
        if _s is not None:
            diag["slot_probs"] = [round(float(x), 4) for x in torch.sigmoid(_s)[0].cpu().numpy()]
    return {
        "action": {
            "move": int(logits[0:4].argmax()),
            "fire": int(logits[4:7].argmax()),
            "hold": int(logits[7:9].argmax()),
            "diag": diag,
        }
    }


def predict(
    model: P1cNet,
    req: dict[str, Any],
    threshold: float = 0.5,
    max_goals: int = 4,
    allow_ungated: bool = False,
) -> dict[str, Any]:
    if model.goal_cond and req.get("mode") != "action":
        raise ValueError(
            "goal_cond 是纯动作臂（无 goal 头）：请求必须 mode=action 并带 goal_* token"
        )
    if req.get("mode") == "action":
        return predict_action(model, req, switch_threshold=0.5)
    obs_u8 = b64_u8(req["obs"], 17 * 26 * 26)
    if is_ood(obs_u8):
        # OOD 空场：P1d 没有可信目标。空集 = 上层 HOLD，比伪造一个 (0,0) 目标诚实。
        return {
            "goals": [],
            "type": GOAL_HOLD,
            "cell": 0,
            "raw_type": "",
            "fallback": False,
            "heat_margin": 1.0,
            "ood": True,
        }
    obs = obs_u8.reshape(1, 17, 26, 26).astype(np.float32) / 255.0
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

    goals, fallback = select_goals(
        probs,
        heat_np,
        slot_k,
        enemy_cells,
        threshold=threshold,
        max_goals=max_goals,
        allow_ungated=allow_ungated,
    )
    head = goals[0] if goals else None
    # heat margin 只对**实际用于执行的空间目标**有意义；实体目标的 cell 来自敌人槽，
    # 不参与退化判据（返回 1.0）。旧实现取 top-1 原始类，会把实体目标的 margin 也
    # 算进来，导致退化护栏误报/漏报。
    hmargin = 1.0
    if head is not None and int(head["targetKind"]) == 1:
        t = TYPE_NAMES.index(str(head["raw_type"]))
        top2 = np.partition(heat_np[t, :N, :N].reshape(-1), -2)[-2:]
        hmargin = float(top2[1] - top2[0])
    return {
        "goals": goals,
        "type": int(head["type"]) if head else GOAL_HOLD,
        "cell": int(head["cell"]) if head else 0,
        "raw_type": str(head["raw_type"]) if head else "",
        "fallback": fallback,
        "heat_margin": round(hmargin, 4),
        "ood": False,
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--weights", required=True)
    ap.add_argument("--threshold", type=float, default=0.5, help="逐类 sigmoid 入集合阈值（P1d 口径）")
    ap.add_argument("--max-goals", type=int, default=4, help="集合上限（GOAL_SLOTS=4）")
    ap.add_argument(
        "--allow-ungated",
        action="store_true",
        help="诊断用：把 NAVIGATE/CARVE（未过 target 门）也解码成空间目标；默认关闭",
    )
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
            out = predict(
                model,
                json.loads(line),
                args.threshold,
                args.max_goals,
                allow_ungated=args.allow_ungated,
            )
        except Exception as exc:  # 响亮失败，不静默吐默认目标
            print(json.dumps({"error": repr(exc)}), flush=True)
            continue
        print(json.dumps(out), flush=True)


if __name__ == "__main__":
    main()
