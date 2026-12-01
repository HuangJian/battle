#!/usr/bin/env python
"""init_entity_leg.py — 给 P′-5 entity token 实验造起点权重（2026-11-30）。

从**同族 IntentNet 权重**（如 `hier-option-def.it408`）复制全部旧键，追加一组
`entity_*`（embed1/2、q/k/v/out）并把 `entity_out` **零初始化**：

  · 旧键（stem/blocks/fc/三头/value）逐形状拷贝 ⇒ 起点策略与源权重逐位相同；
  · `entity_out = 0` ⇒ 首步 entity 分支的 residual 恒 0 ⇒ 新机制上线时行为不变；
  · embed/q/k/v 随机初始化（可复现 seed），训练第一步先学 out、随后学表示。

产物 `arch` 带 `entityTokens=17` / `entityFeatDim=16` / `entityHidden=64`，下游
`build_rl_net` / Paddle twin / TS `buildIntentModelFromText` 都按权重自动切架构
（架构身份单一来源 = 权重文件，与 init_spatial_leg 同约定）。

用法（必须走 nn-py-safe.sh）：
  bash tools/githook/nn-py-safe.sh nn-training/worker/scripts/init_entity_leg.py \
    --from nn-training/weights/hier-option-def/hier-option-def.it408.<ts>.json \
    --to nn-training/weights/hier-option-5/hier-option-5.it0.json
"""

from __future__ import annotations

import importlib.util as _ilu
import json
import sys
from pathlib import Path

# 入口脚本自举（脚本模式下 sys.path[0] 是脚本目录，仓内模块要放回 nn-training 根）。
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from common.cli import house_parser, run_main

if _ilu.find_spec("common") is None:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))


def main() -> None:
    ap = house_parser()
    ap.add_argument("--from", dest="src", required=True, help="源 IntentNet 权重 JSON")
    ap.add_argument("--to", dest="dst", required=True, help="输出起点权重 JSON")
    ap.add_argument("--entity-hidden", type=int, default=64, help="entity attention 隐宽")
    ap.add_argument("--seed", type=int, default=20261130, help="entity 新张量初始化 seed")
    args = ap.parse_args()

    import torch

    from worker.data.weights_io import load_weights_json, save_weights_json
    from worker.models.arch_meta import NetSpec
    from worker.models.intent_arch import INTENT_DIM
    from worker.models.intent_net import IntentNet

    meta, params = load_weights_json(args.src)
    arch = meta.get("arch") or {}
    if arch.get("kind") != "intent":
        raise SystemExit(f"拒绝：源权重 arch.kind={arch.get('kind')!r}，只认 intent")
    if int(arch.get("entityTokens", 0) or 0) > 0:
        raise SystemExit("拒绝：源权重已是 entity 档（本脚本只做 旧档 → entity 档）")
    dim = int(arch.get("intentDim", INTENT_DIM))
    if dim not in (INTENT_DIM, 6):
        raise SystemExit(f"拒绝：源 intentDim={dim} 不支持（只认 8 / 6）")

    torch.manual_seed(args.seed)
    model = IntentNet(
        NetSpec(
            h=int(arch.get("h", 64)),
            d=int(arch.get("d", 8)),
            head_hidden=int(arch.get("head_hidden", 128)),
        ),
        inject=True,
        with_value=True,
        intent_dim=dim,
        entity=True,
        entity_hidden=args.entity_hidden,
    )
    sd = model.state_dict()
    loaded = []
    for k, v in params.items():
        if k not in sd:
            raise SystemExit(f"拒绝：源权重有模型不认识的键 {k}")
        if tuple(v.shape) != tuple(sd[k].shape):
            raise SystemExit(f"拒绝：{k} 形状 {tuple(v.shape)} != 目标 {tuple(sd[k].shape)}")
        with torch.no_grad():
            sd[k].copy_(v)
        loaded.append(k)
    missing = [k for k in sd if k not in params]
    bad_missing = [k for k in missing if not k.startswith("entity_")]
    if bad_missing:
        raise SystemExit(f"拒绝：非 entity 键缺失 {sorted(bad_missing)}（源不是同族 IntentNet）")

    Path(args.dst).parent.mkdir(parents=True, exist_ok=True)
    save_weights_json(
        model,
        args.dst,
        extra_meta={
            "warmstart_from": args.src,
            "warmstart_missing": sorted(missing),
            "entity_init": "zero_out",
            "entity_init_seed": args.seed,
        },
    )
    _, out_params = load_weights_json(args.dst)
    out_meta, _ = load_weights_json(args.dst)
    n = sum(int(p.numel()) for p in model.parameters())
    print(
        json.dumps(
            {
                "out": args.dst,
                "loaded": len(loaded),
                "new_entity_keys": sorted(missing),
                "params": n,
                "arch": out_meta.get("arch"),
                "file_keys": len(out_params),
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    run_main(main)
