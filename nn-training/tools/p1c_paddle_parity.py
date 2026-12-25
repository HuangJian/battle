"""p1c_paddle_parity.py — P1c 探针的 torch ↔ Paddle 三步对账（plan §4.6，fail-closed）。

一个文件，三个解释器相位：

  1. torch 侧造夹具（repo venv，有 torch）：
       bash tools/githook/nn-py-safe.sh nn-training/tools/p1c_paddle_parity.py fixture --dir tmp/p1c-parity
  2. Paddle 侧核对（同一 venv 也行，只要装了 paddle）：
       nn-training/.venv/Scripts/python.exe nn-training/tools/p1c_paddle_parity.py check --dir tmp/p1c-parity
  3. 回 torch 验收 Paddle 写出的权重（双向可读）：
       bash tools/githook/nn-py-safe.sh nn-training/tools/p1c_paddle_parity.py verify --dir tmp/p1c-parity

三步对应 §4.6：
  ① **主干数值**（U-Net ctx/spatial）→ ② **头部**（type/heat/slot/action 四元组）
  → ③ **端到端**（同权重同批次的四头输出差 ≤ 容差，且 argmax 逐元素一致）。
任一步超容差 ⇒ 退出码 2（**fail-closed**：不允许「差不离」算过）。

为什么单独一个文件而不复用 `tools/paddle_parity.py`：那份夹具是 PPO/BC 的
`StudentNet`（ConvMixer），P1c 用的是 U-Net + TorchLinear + 4 个头；硬塞进去会把
两套不相关的不变式搅在一起（AGENTS §13「simple beats clever」）。

容差取值的依据见 `FORWARD_ATOL` / `FORWARD_RTOL` 注释：f32 前向在 26×26×24 张量上的
实测噪声量级，不是拍脑袋的 1e-3。
"""

from __future__ import annotations

import base64
import json
import sys
from pathlib import Path
from typing import Any

import numpy as np

_ROOT = Path(__file__).resolve().parent.parent
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))
_PROBES = _ROOT / "probes"
if str(_PROBES) not in sys.path:
    sys.path.insert(0, str(_PROBES))

from common.cli import house_parser, run_main

SEED = 20261207
BATCH = 8
SPATIAL = 26

#: 主干（U-Net ctx/spatial）的 f32 前向噪声：本机实测 max|Δ|≈2.4e-7，容差取 2e-4
#: （≈3 个数量级余量，留给 GPU 上不同 kernel/归约顺序）。不取 1e-3：那会让「转置错但
#: 数值相近」的 Linear 混过去，对账就失去意义。
TRUNK_ATOL = 2e-4
#: 头部（type/heat/slot/action）经过多级 matmul/softmax，实测 ≤8.9e-8，同量级取 2e-4。
HEAD_ATOL = 2e-4
#: 相对判据：绝对值大的坐标（heat 峰、action logits）按 |Δ|/(1+|ref|) 判。
REL_TOL = 1e-4


def _f32_b64(arr: np.ndarray) -> str:
    return base64.b64encode(np.ascontiguousarray(arr, dtype="<f4").tobytes()).decode("ascii")


def _f32_from_b64(s: str, shape: list[int]) -> np.ndarray:
    return np.frombuffer(base64.b64decode(s), dtype="<f4").reshape(shape).copy()


def save_weights(path: Path, params: dict[str, np.ndarray]) -> None:
    """torch state_dict → `nn-weights-json` 形状（name → {shape, b64 f32}）。"""
    payload: dict[str, Any] = {"arch": "p1c-p1d-probe", "params": {}}
    for name, arr in params.items():
        a = np.asarray(arr, dtype="<f4")
        payload["params"][name] = {"shape": list(a.shape), "data": _f32_b64(a)}
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def load_weights(path: Path) -> dict[str, np.ndarray]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    return {k: _f32_from_b64(v["data"], list(v["shape"])) for k, v in payload["params"].items()}


def make_batch() -> dict[str, np.ndarray]:
    rng = np.random.default_rng(SEED)
    mask = np.ones((BATCH, 17), dtype=np.int64)
    mask[1, 3] = 0  # 掩掉一个敌槽：shot 的 -1e9 分支必须也对得上
    mask[4, 2] = 0
    return {
        "obs": rng.integers(0, 256, size=(BATCH, 17, SPATIAL, SPATIAL), dtype=np.uint8),
        "scalars": rng.standard_normal((BATCH, 46)).astype(np.float32),
        "ent": rng.standard_normal((BATCH, 17, 16)).astype(np.float32),
        "ent_mask": mask,
    }


def _report_diffs(diffs: dict[str, tuple[float, float]], atol: float, label: str) -> bool:
    ok = True
    for name, (abs_d, rel_d) in diffs.items():
        bad = abs_d > atol and rel_d > REL_TOL
        print(
            f"  [{'FAIL' if bad else ' ok '}] {label}.{name}: max|Δ|={abs_d:.3e} "
            f"max_rel={rel_d:.3e}"
        )
        ok = ok and not bad
    return ok


def _diff(ref: np.ndarray, got: np.ndarray) -> tuple[float, float]:
    a = np.asarray(ref, dtype=np.float64)
    b = np.asarray(got, dtype=np.float64)
    if a.shape != b.shape:
        return float("inf"), float("inf")
    abs_d = float(np.max(np.abs(a - b))) if a.size else 0.0
    rel_d = float(np.max(np.abs(a - b) / (1.0 + np.abs(a)))) if a.size else 0.0
    return abs_d, rel_d


# ------------------------------------------------------------------ 相位 1：torch 造夹具


def phase_fixture(out: Path) -> int:
    import torch

    from probes.p1c_v2_goal_action import P1cNet

    torch.manual_seed(SEED)
    model = P1cNet("unet", 0.0, True, action_goal=True)
    model.eval()
    params = {k: v.detach().numpy() for k, v in model.state_dict().items()}
    save_weights(out / "weights_torch.json", params)

    batch = make_batch()
    # 显式键而非 `**batch`：ty 会把 `**dict[str, ndarray]` 拿去绑 `savez(allow_pickle=bool)` 报错。
    np.savez(
        out / "batch.npz",
        obs=batch["obs"],
        scalars=batch["scalars"],
        ent=batch["ent"],
        ent_mask=batch["ent_mask"],
    )
    x = torch.from_numpy(batch["obs"].astype(np.float32) / 255.0)
    s = torch.from_numpy(batch["scalars"])
    ent = torch.from_numpy(batch["ent"])
    em = torch.from_numpy(batch["ent_mask"])
    with torch.no_grad():
        ctx, spatial = model.trunk(x, s)
        tl, heat, action, slot = model(x, s, ent, em)
    np.savez(
        out / "ref_torch.npz",
        ctx=ctx.numpy(),
        spatial=spatial.numpy(),
        type=tl.numpy(),
        heat=heat.numpy(),
        action=action.numpy(),
        slot=slot.numpy(),
    )
    print(f"[fixture] wrote {out}/weights_torch.json ({len(params)} params) + batch/ref")
    return 0


# ------------------------------------------------------------------ 相位 2：Paddle 核对


def phase_check(out: Path) -> int:
    import paddle

    from probes.p1c_v2_goal_action_paddle import P1cNet

    paddle.set_device("cpu")
    model = P1cNet("unet", 0.0, True, action_goal=True)

    ref_params = load_weights(out / "weights_torch.json")
    sd = dict(model.state_dict())
    missing = sorted(set(ref_params) - set(sd))
    extra = sorted(set(sd) - set(ref_params))
    if missing or extra:
        print(f"[check] 参数名不匹配：缺 {missing} / 多 {extra} ⇒ 拒绝对账")
        return 2
    shaped = []
    for name, arr in ref_params.items():
        got = list(sd[name].shape)
        if got != list(arr.shape):
            shaped.append((name, list(arr.shape), got))
    if shaped:
        print(f"[check] 形状不匹配（前 5 条）：{shaped[:5]} ⇒ 拒绝对账")
        return 2
    for name, arr in ref_params.items():
        sd[name].set_value(paddle.to_tensor(arr))
    model.eval()

    batch = dict(np.load(out / "batch.npz"))
    ref = dict(np.load(out / "ref_torch.npz"))
    x = paddle.to_tensor(batch["obs"].astype(np.float32) / 255.0)
    s = paddle.to_tensor(batch["scalars"])
    ent = paddle.to_tensor(batch["ent"])
    em = paddle.to_tensor(batch["ent_mask"])
    ctx, spatial = model.trunk(x, s)
    tl, heat, action, slot = model(x, s, ent, em)

    ok_trunk = _report_diffs(
        {
            "ctx": _diff(ref["ctx"], ctx.numpy()),
            "spatial": _diff(ref["spatial"], spatial.numpy()),
        },
        TRUNK_ATOL,
        "step1-trunk",
    )
    ok_head = _report_diffs(
        {
            "type": _diff(ref["type"], tl.numpy()),
            "heat": _diff(ref["heat"], heat.numpy()),
            "slot": _diff(ref["slot"], slot.numpy()),
            "action": _diff(ref["action"], action.numpy()),
        },
        HEAD_ATOL,
        "step2-head",
    )
    # ③ 端到端：argmax 必须逐元素一致（判据是离散的，不会「差不多对」）。
    argmax_ok = True
    for name, ref_t in (("type", ref["type"]), ("heat", ref["heat"]), ("action", ref["action"])):
        got_t = {"type": tl, "heat": heat, "action": action}[name].numpy()
        same = float(np.mean(np.argmax(ref_t, axis=-1) == np.argmax(got_t, axis=-1)))
        print(f"  [{' ok ' if same == 1.0 else 'FAIL'}] step3-e2e.{name} argmax 一致率={same:.4f}")
        argmax_ok = argmax_ok and same == 1.0

    np.savez(
        out / "out_paddle.npz",
        ctx=ctx.numpy(),
        spatial=spatial.numpy(),
        type=tl.numpy(),
        heat=heat.numpy(),
        action=action.numpy(),
        slot=slot.numpy(),
    )
    save_weights(out / "weights_paddle.json", {k: v.numpy() for k, v in model.state_dict().items()})
    ok = ok_trunk and ok_head and argmax_ok
    print(f"[check] {'PASS' if ok else 'FAIL'}（主干/头部/端到端）")
    return 0 if ok else 2


# ------------------------------------------------------------------ 相位 3：torch 验收 Paddle 产物


def phase_verify(out: Path) -> int:
    import torch

    from probes.p1c_v2_goal_action import P1cNet

    model = P1cNet("unet", 0.0, True, action_goal=True)
    params = load_weights(out / "weights_paddle.json")
    sd = model.state_dict()
    missing = sorted(set(sd) - set(params))
    if missing:
        print(f"[verify] Paddle 权重缺 {missing} ⇒ torch 侧读不全，拒收")
        return 2
    model.load_state_dict({k: torch.from_numpy(v) for k, v in params.items()})
    model.eval()
    batch = dict(np.load(out / "batch.npz"))
    paddle_out = dict(np.load(out / "out_paddle.npz"))
    x = torch.from_numpy(batch["obs"].astype(np.float32) / 255.0)
    s = torch.from_numpy(batch["scalars"])
    ent = torch.from_numpy(batch["ent"])
    em = torch.from_numpy(batch["ent_mask"])
    with torch.no_grad():
        tl, heat, action, slot = model(x, s, ent, em)
    ok = _report_diffs(
        {
            "type": _diff(paddle_out["type"], tl.numpy()),
            "heat": _diff(paddle_out["heat"], heat.numpy()),
            "slot": _diff(paddle_out["slot"], slot.numpy()),
            "action": _diff(paddle_out["action"], action.numpy()),
        },
        HEAD_ATOL,
        "verify-roundtrip",
    )
    print(f"[verify] {'PASS' if ok else 'FAIL'}（Paddle 写的权重被 torch 原样复现）")
    return 0 if ok else 2


def parse_args(argv: list[str] | None = None) -> Any:
    p = house_parser("P1c 探针 torch ↔ Paddle 三步对账（plan §4.6，fail-closed）")
    p.add_argument("phase", choices=("fixture", "check", "verify"), help="夹具 / 核对 / 回读验收")
    p.add_argument("--dir", default="tmp/p1c-parity", help="夹具与产物的落盘目录")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    out = Path(args.dir)
    out.mkdir(parents=True, exist_ok=True)
    return {"fixture": phase_fixture, "check": phase_check, "verify": phase_verify}[args.phase](out)


if __name__ == "__main__":
    run_main(main)
