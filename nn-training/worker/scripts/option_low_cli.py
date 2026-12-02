"""option_low_cli.py — option-low 权重的一次性 CLI（golden 导出 / warmstart）。

从 `worker/models/option_low_net.py` 搬出：模型文件只留网络与权重函数，CLI 走
`common.cli` 的统一构造点/出口（bare `ArgumentParser` 与裸 `main()` 都是生产树禁形），
脚本体的 `print` 是机器读交付物（`worker/scripts/` 按 G3 豁免）。

用法（经统一启动器，勿裸跑 python）：
  bun dashboard/src/launch/cli.ts --script scripts/option_low_cli.py --golden <out.json>
  bun dashboard/src/launch/cli.ts --script scripts/option_low_cli.py \\
    --warmstart-from <student.json> --out <option-low.json>
"""

from __future__ import annotations

import importlib.util as _ilu
import json
import os
import sys as _sys
from pathlib import Path

import torch

# 本脚本可从仓库任意 cwd 启动：`common` 未装包时把仓库根插到 sys.path[0]
# （worker/scripts/ 按 G12 repo-root 门禁豁免）。
if _ilu.find_spec("common") is None:
    _sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from common.cli import house_parser, run_main
from common.option_low import OPTION_LOW_ACTION_DIM, OPTION_LOW_CONTEXT_DIM
from common.schema import BOARD, OBS_CHANNELS, POLICY_EXTRA_DIM, SCALAR_DIM
from worker.data.weights_io import tensor_to_b64
from worker.models.arch_meta import NetSpec
from worker.models.option_low_net import OptionLowNet, warmstart_from_student


def _golden(path: str, h: int, d: int, seed: int) -> None:
    torch.manual_seed(seed)
    spec = NetSpec(h=h, d=d, policy_extra=True, action_v6=True)
    model = OptionLowNet(spec).eval()
    g = torch.Generator().manual_seed(seed + 1)
    # golden 必须覆盖 [pf | context] 整条路径：`low_head` 的行为门是**零**初始化，
    # 原样导出会让 24 个 logits 恒为 0，逆推不出任何 matmul/context 回归。
    with torch.no_grad():
        model.low_head.weight.normal_(0.0, 0.05, generator=g)
        model.low_head.bias.normal_(0.0, 0.05, generator=g)
        model.low_value_head.weight.normal_(0.0, 0.1, generator=g)
    obs = torch.randint(0, 256, (1, OBS_CHANNELS, BOARD, BOARD), generator=g, dtype=torch.uint8)
    sc = (torch.rand(1, SCALAR_DIM, generator=g) - 0.5) * 4
    extra = (torch.rand(1, POLICY_EXTRA_DIM, generator=g) - 0.5) * 2
    ctx = (torch.rand(1, OPTION_LOW_CONTEXT_DIM, generator=g) - 0.5) * 2
    with torch.no_grad():
        logits, value = model.forward_option_low(obs, sc, extra, ctx)
    params = {
        k: {"shape": list(v.shape), "data": tensor_to_b64(v)} for k, v in model.state_dict().items()
    }
    out = {
        "h": h,
        "d": d,
        "policyExtra": True,
        "actionV6": True,
        "contextDim": OPTION_LOW_CONTEXT_DIM,
        "actionDim": OPTION_LOW_ACTION_DIM,
        "obs": [int(v) for v in obs.flatten().tolist()],
        "scalars": [float(v) for v in sc.flatten().tolist()],
        "extra": [float(v) for v in extra.flatten().tolist()],
        "context": [float(v) for v in ctx.flatten().tolist()],
        "lowLogits": [float(v) for v in logits.flatten().tolist()],
        "valueLogits": [float(v) for v in value.flatten().tolist()],
        "params": params,
    }
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text(json.dumps(out), encoding="utf-8")
    print(f"wrote {path} ({len(params)} params, {os.path.getsize(path)} bytes)")


def main() -> None:
    ap = house_parser("option-low 权重：golden 导出 / warmstart")
    ap.add_argument("--golden", metavar="OUT")
    ap.add_argument("--h", type=int, default=16)
    ap.add_argument("--d", type=int, default=2)
    ap.add_argument("--seed", type=int, default=20261201)
    ap.add_argument("--warmstart-from")
    ap.add_argument("--out")
    args = ap.parse_args()
    if args.golden:
        _golden(args.golden, args.h, args.d, args.seed)
        return
    if args.warmstart_from and args.out:
        print(json.dumps(warmstart_from_student(args.warmstart_from, args.out), ensure_ascii=False))
        return
    raise SystemExit("need --golden OUT or --warmstart-from SRC --out DST")


if __name__ == "__main__":
    run_main(main)
