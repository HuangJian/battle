"""
intent_net.py — M4 意图策略网定义（plan/Intent-Policy-NN-Plan.md §4，M0b gate 后启用）。

复用 StudentNet 主干（CoordConv-ConvMixer-Lite，BN-free，schema v2）+ **三头**：
  features(obs, scalars) -> (B, 128) FC 隐藏
  → concat 运行时注入（9 维：prev-intent one-hot(8) + duration(1)）→ (B, 137)
  → ① intent 头 8   ② 目标敌头 5  ③ 目标锚头 16   (+ value 头 1，M8 启用)

注入位置 = FC 后 128→137（§4.1/§4.2 钉死，主干+FC 权重可原样迁移自既有
StudentNet——预注册 #8：导出时校验 stem/ConvMixer/FC shape 与 student_model
完全一致）。非激活头不产梯度由训练侧 mask（vocab.ACTIVATION_MATRIX 镜像）。

Params（h=64/d=8）：主干 67.5K + 三头 (137→8=1104 / 137→5=690 / 137→16=2208)
≈ 70.6K。存 torch 权重仅存【权衡层】；StudentNet 主干部分复用既有导出键名。
"""

from __future__ import annotations

import importlib.util as _ilu
import json
import math
import os
import sys as _sys
from collections import OrderedDict
from pathlib import Path as _Path
from typing import cast

import torch
import torch.nn as nn
import torch.nn.functional as F

# 仓库根探测（B4，2026-09-02）：直接 `python worker/models/intent_net.py --golden` 时
# sys.path[0]=worker/models/，需仓库根才能 import worker/models/ppo/common（此前漏加探针，
# --golden CLI 直跑报 ModuleNotFoundError）。
# ⚠ 2026-09-30 修：搬到 `worker/<pkg>/` 后上溯层数 +1（少算一层会插进 `worker/` ⇒
# `worker/cmd.py` 遮蔽 stdlib `cmd`，torch 的 `import pdb` 当场炸）。
if _ilu.find_spec("common") is None:
    _sys.path.insert(0, str(_Path(__file__).resolve().parent.parent.parent))

from common.cli import house_parser, run_main
from common.schema import BOARD, ENTITY_FEAT_DIM, ENTITY_TOKENS, OBS_CHANNELS, SCALAR_DIM
from worker.models.arch_meta import NetSpec

# 维度常量 SSOT 已搬到框架无关的 `worker.models.intent_arch`（Paddle twin 共用）；
# 本模块保留同名 import，历史 `from worker.models.intent_net import INTENT_DIM` 不变。
from worker.models.intent_arch import (
    ANCHOR_HEAD_DIM,
    ENEMY_HEAD_DIM,
    ENTITY_HIDDEN,
    INJECT_DIM,
    INTENT_DIM,
)
from worker.models.student import StudentNet

# 仓库根（models/ 上溯 3 层；2026-09-08 双 tmp 统一：相对 tmp/ 一律锚定仓库根 tmp/）
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


class IntentNet(StudentNet):
    """StudentNet 主干 + 意图头（+可选 value 头，M8）。

    `intent_dim` 默认 8（现役 intent 线）；P′-4a 的 option 线用 6
    （3 option × 2 pathMode 的联合槽位）。注入维 = intent_dim + 1。
    """

    def __init__(
        self,
        spec: NetSpec,
        inject: bool = False,
        with_value: bool = False,
        intent_dim: int = INTENT_DIM,
        entity: bool = False,
        entity_hidden: int = ENTITY_HIDDEN,
    ):
        self.inject = inject
        self.intent_dim = intent_dim
        self.inject_dim = intent_dim + 1
        self.entity = bool(entity)
        self.entity_hidden = int(entity_hidden)
        super().__init__(spec)
        head_in = self.head_hidden + self.inject_dim
        self.intent_head = nn.Linear(head_in, intent_dim)
        self.enemy_head = nn.Linear(head_in, ENEMY_HEAD_DIM)
        self.anchor_head = nn.Linear(head_in, ANCHOR_HEAD_DIM)
        self.value_head = nn.Linear(head_in, 1) if with_value else None
        if self.entity:
            self.entity_embed1 = nn.Linear(ENTITY_FEAT_DIM, self.entity_hidden)
            self.entity_embed2 = nn.Linear(self.entity_hidden, self.entity_hidden)
            self.entity_q = nn.Linear(self.head_hidden, self.entity_hidden)
            self.entity_k = nn.Linear(self.entity_hidden, self.entity_hidden)
            self.entity_v = nn.Linear(self.entity_hidden, self.entity_hidden)
            self.entity_out = nn.Linear(self.entity_hidden, self.head_hidden)
            # StudentNet._init_weights 在 super().__init__ 里就跑完了（那时这些模块还
            # 不存在）⇒ 这里显式初始化。entity_out 零初始化是本机制的**行为门**：
            # 新机制上线首步与基线逐位相同，差异只来自后续训练。
            for m in (
                self.entity_embed1,
                self.entity_embed2,
                self.entity_q,
                self.entity_k,
                self.entity_v,
            ):
                nn.init.kaiming_uniform_(m.weight, nonlinearity="relu")
                if m.bias is not None:
                    nn.init.zeros_(m.bias)
            with torch.no_grad():
                self.entity_out.weight.zero_()
                if self.entity_out.bias is not None:
                    self.entity_out.bias.zero_()

    def _entity_context(
        self,
        h: torch.Tensor,
        entities: torch.Tensor,
        entity_mask: torch.Tensor,
    ) -> torch.Tensor:
        """entity token cross-attention：query=h，key/value=token embedding。"""
        e = F.relu(self.entity_embed1(entities.float()))
        e = F.relu(self.entity_embed2(e))
        q = self.entity_q(h)
        k = self.entity_k(e)
        v = self.entity_v(e)
        scores = torch.einsum("bd,btd->bt", q, k) / math.sqrt(self.entity_hidden)
        mask = entity_mask.float() > 0
        scores = scores.masked_fill(~mask, -1e9)
        alpha = torch.softmax(scores, dim=1)
        ctx = torch.einsum("bt,btd->bd", alpha, v)
        any_valid = mask.any(dim=1, keepdim=True).float()
        return cast(torch.Tensor, self.entity_out(ctx) * any_valid)

    def _trunk_hidden(
        self,
        obs: torch.Tensor,
        scalars: torch.Tensor,
        entities: torch.Tensor | None,
        entity_mask: torch.Tensor | None,
    ) -> torch.Tensor:
        h = self.features(obs, scalars)
        if not self.entity:
            return h
        if entities is None or entity_mask is None:
            raise ValueError(
                "IntentNet(entity=True) 必须喂 entities/entity_mask（entity token 架构门）"
            )
        return h + self._entity_context(h, entities, entity_mask)

    def _heads(
        self,
        obs: torch.Tensor,
        scalars: torch.Tensor,
        inject: torch.Tensor | None,
        entities: torch.Tensor | None,
        entity_mask: torch.Tensor | None,
    ) -> tuple[torch.Tensor, ...]:
        """三头 + value 的唯一算式（forward / forward_rl 共用，防两条路漂开）。

        `inject=None` 时补 0 张量——**dtype/device 跟随隐藏层**：DP 下 h 在 cuda:1 副本上，
        裸 `torch.zeros(n, d)` 会落在 CPU 并当场报设备不一致。
        """
        h = self._trunk_hidden(obs, scalars, entities, entity_mask)
        if inject is None:
            inject = torch.zeros(h.shape[0], self.inject_dim, dtype=h.dtype, device=h.device)
        h = torch.cat([h, inject.float()], dim=1)  # (B,137)
        v = (
            self.value_head(h)
            if self.value_head is not None
            else torch.zeros(h.shape[0], 1, dtype=h.dtype, device=h.device)
        )
        return self.intent_head(h), self.enemy_head(h), self.anchor_head(h), v

    def forward(  # ty: ignore[incompatible-method-override]
        self,
        obs: torch.Tensor,
        scalars: torch.Tensor,
        inject: torch.Tensor | None = None,
        entities: torch.Tensor | None = None,
        entity_mask: torch.Tensor | None = None,
        *,
        with_value: bool = False,
        extra: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, ...]:
        """obs:(B,14,26,26)u1 scalars:(B,19)f4 inject:(B,9)f4
        → (intent_logits, enemy_logits, anchor_logits). inject=None 时置 0。

        `with_value=True` 追加第四项 value：PPO 走 `DataParallel` 时只能经 `forward`
        （DP 不代理 `forward_rl`），而 DP 的 kwargs 不 scatter ⇒ 布尔开关用关键字传，
        `entities`/`entity_mask` 这两个按 batch 切的张量必须留在**位置参数**上。
        """
        inject = inject if inject is not None else extra
        out = self._heads(obs, scalars, inject, entities, entity_mask)
        return out if with_value else out[:3]

    def forward_rl(
        self,
        obs: torch.Tensor,
        scalars: torch.Tensor,
        inject: torch.Tensor,
        entities: torch.Tensor | None = None,
        entity_mask: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
        """M8（P1-5②）：value 头与三头并列消费同一 137 隐藏（128+9 注入）——
        value 必须看到承诺状态（同 obs 不同意图龄的 value 估计才不偏）。inject 必传。
        → (intent, enemy, anchor, value)。仅 when with_value（ppo_intent 用）。"""
        i, e, a, v = self._heads(obs, scalars, inject, entities, entity_mask)
        return i, e, a, v

    def arch(self) -> dict:
        d = super().arch()
        d["intent"] = {k: v for k, v in d.items() if k != "kind"}
        d.update(
            {
                "kind": "intent",
                "intentDim": self.intent_dim,
                "enemyDim": ENEMY_HEAD_DIM,
                "anchorDim": ANCHOR_HEAD_DIM,
                "injectDim": self.inject_dim,
            }
        )
        if self.entity:
            d.update(
                {
                    "entityTokens": ENTITY_TOKENS,
                    "entityFeatDim": ENTITY_FEAT_DIM,
                    "entityHidden": self.entity_hidden,
                }
            )
        return d


def export_intent_weights(model: torch.nn.Module, out_path: str) -> None:
    """weights_io 同构 JSON 导出（预注册 #8 校验内置）。

    stem/blocks/fc 键与 StudentNet 完全同名同 shape（迁移可复用既有 bc 权重做
    transfer init——P1-3 双臂的 transfer 臂）。heads 以 intent_head.* 等键名导出。
    save_weights_json 自动写 model.arch() 并支持 extra_meta。
    """
    from worker.data.weights_io import save_weights_json

    sd = model.state_dict()
    ref = StudentNet(NetSpec()).state_dict()
    missing = [k for k in ref if k not in sd]
    shape_mismatch = [k for k in ref if k in sd and tuple(sd[k].shape) != tuple(ref[k].shape)]
    if missing or shape_mismatch:
        raise AssertionError(
            f"export_intent_weights: trunk diverges from StudentNet — "
            f"missing={missing} shapeMismatch={shape_mismatch}"
        )
    extra = [
        k
        for k in sd
        if not k.startswith(
            (
                "intent_head.",
                "enemy_head.",
                "anchor_head.",
                "value_head.",
                # P′-5 entity token 分支（entity_embed1/2、entity_q/k/v/out）。
                "entity_",
            )
        )
        and k not in ref
    ]
    if extra:
        raise AssertionError(f"export_intent_weights: unexpected extra keys {extra}")
    save_weights_json(model, out_path, extra_meta={"intentHead": True})


def build_intent_model(meta: dict, params: dict) -> IntentNet:
    """从 `meta["arch"]` + 权重 dict 建一个 **eval 态** IntentNet。

    `strict=False`：容忍 value/enemy/anchor 头缺失或形状差异（意图评估只需主干 + intent_head）。

    2026-10-11（plan/nn-training-reuse-and-deps §S3）：`worker/scripts/{eval_intent_m5,gen_self_inj}`
    两个脚本各持一份逐字节相同的 `build_model` ⇒ 收敛到这里（构造属于模型自己的模块）。
    """
    arch = meta.get("arch", {})
    model = IntentNet(
        NetSpec(
            h=arch.get("h", 64),
            d=arch.get("d", 8),
            head_hidden=arch.get("head_hidden", 128),
        ),
        inject=True,
        intent_dim=int(arch.get("intentDim", INTENT_DIM)),
        entity=int(arch.get("entityTokens", 0) or 0) > 0,
        entity_hidden=int(arch.get("entityHidden", ENTITY_HIDDEN) or ENTITY_HIDDEN),
    )
    model.load_state_dict(params, strict=False)
    model.eval()
    return model


def load_intent_weights(model: IntentNet, weights_path: str) -> None:
    """加载导出 JSON（主干部分缺失时——例如 transfer 只给主干——也接受，仅校验
    存在的键 shape 一致；heads 必须齐全）。"""
    from worker.data.weights_io import load_weights_json

    _meta, data = load_weights_json(weights_path)
    sd = model.state_dict()
    missing_heads = [
        h
        for h in ("intent_head", "enemy_head", "anchor_head")
        if not any(k.startswith(h + ".") for k in data)
    ]
    if missing_heads:
        raise AssertionError(
            f"load_intent_weights: missing heads {missing_heads} in {weights_path}"
        )
    if bool(getattr(model, "entity", False)):
        missing_entity = [k for k in sd if k.startswith("entity_") and k not in data]
        if missing_entity:
            raise AssertionError(
                f"load_intent_weights: entity 模型缺 {missing_entity}（{weights_path}）——"
                "实体分支必须整组装载，禁止半随机起步"
            )
    filtered = OrderedDict()
    for k, v in data.items():
        if k in sd:
            assert tuple(v.shape) == tuple(sd[k].shape), (
                f"shape mismatch {k}: {tuple(v.shape)} vs {tuple(sd[k].shape)}"
            )
            filtered[k] = v
    model.load_state_dict(filtered, strict=False)


def main() -> None:

    ap = house_parser()
    ap.add_argument(
        "--golden", metavar="OUT", help="P3-4 golden 导出：固定权重+输入 → 期望三头 logits JSON"
    )
    ap.add_argument("--h", type=int, default=64)
    ap.add_argument("--d", type=int, default=8)
    ap.add_argument("--golden-seed", type=int, default=20260826)
    ap.add_argument(
        "--entity",
        action="store_true",
        help="P′-5：golden 带 entity token 分支（entities/entity_mask + entity_* 权重）",
    )
    args = ap.parse_args()

    if args.golden:
        export_golden(args.golden, args.h, args.d, args.golden_seed, entity=args.entity)
        return

    m = IntentNet(NetSpec(h=args.h, d=args.d))
    n = sum(int(p.numel()) for p in m.parameters())
    print(f"IntentNet params: {n} (~{n / 1000:.1f}K)")
    obs = torch.zeros(2, OBS_CHANNELS, BOARD, BOARD, dtype=torch.uint8)
    sc = torch.zeros(2, SCALAR_DIM)
    inj = torch.zeros(2, INJECT_DIM)
    i, e, a = m(obs, sc, inj)
    print("intent", tuple(i.shape), "enemy", tuple(e.shape), "anchor", tuple(a.shape))
    export_intent_weights(m, os.path.join(REPO_ROOT, "tmp", "_intent_net_weights.json"))
    print("export roundtrip ok")


def export_golden(path: str, h: int, d: int, seed: int, entity: bool = False) -> None:
    """P3-4：固定 seed 初始化瘦身 IntentNet → 固定输入 → 写期望 logits。

    输出 JSON 顶层结构：
      { h, d, seed,
        obs:     [OBS_CHANNELS*26*26]  (u1, 0..255),
        scalars: [SCALAR_DIM]        (f4),
        inject:  [9]         (f4),
        intentLogits: [8], enemyLogits: [5], anchorLogits: [16],
        valueLogits: [1]  (M8：value 头 137→1 与三头并列，with_value=True),
        ...weights_io 的 params 字段（stem/blocks/fc/intent_head/enemy_head/anchor_head/value_head）
      }
    TS 端 buildIntentModelFromJson 只需 params（arch.kind=intent,h,d）→ intentForward 对比 logits。
    """
    torch.manual_seed(seed)
    # 输入：确定性伪随机 obs（0..255）+ 非零 scalars/inject（覆盖注入路径）。
    # v3（obs-schema-v3.plan.md v4.0）：14/19 硬编码 → schema 常量（OBS_CHANNELS/SCALAR_DIM）。
    from common.schema import BOARD, OBS_CHANNELS, SCALAR_DIM

    rng = torch.Generator().manual_seed(seed)
    obs = torch.randint(0, 256, (1, OBS_CHANNELS, BOARD, BOARD), generator=rng, dtype=torch.uint8)
    sc = (torch.rand(1, SCALAR_DIM, generator=rng) - 0.5) * 4  # 有正有负
    inj = torch.rand(1, INJECT_DIM, generator=rng)  # 非 one-hot 更严（时长非整数路径）
    inj[0, 0] = 1.0  # prev 类 0 热
    # P′-5：entity 分支 golden 输入（有正有负 + 部分 mask，覆盖 masked softmax）。
    ent = (torch.rand(1, ENTITY_TOKENS, ENTITY_FEAT_DIM, generator=rng) - 0.5) * 2
    ent_mask = torch.zeros(1, ENTITY_TOKENS)
    ent_mask[0, :8] = 1.0

    torch.manual_seed(seed + 1)
    m = IntentNet(NetSpec(h=h, d=d), with_value=True, entity=entity).eval()
    with torch.no_grad():
        if entity:
            i_log, e_log, a_log, v_log = m.forward_rl(obs, sc, inj, ent, ent_mask)
        else:
            i_log, e_log, a_log, v_log = m.forward_rl(obs, sc, inj)

    from worker.data.weights_io import OBS_SCHEMA_MAJOR, tensor_to_b64

    params = {}
    for name, p in m.state_dict().items():
        params[name] = {"shape": list(p.shape), "data": tensor_to_b64(p)}
    golden = {
        "format": "intent-golden",
        "version": 2,
        "schema_major": OBS_SCHEMA_MAJOR,
        "h": h,
        "d": d,
        "seed": seed,
        "obs": [int(v) for v in obs.flatten().tolist()],
        "scalars": [float(v) for v in sc.flatten().tolist()],
        "inject": [float(v) for v in inj.flatten().tolist()],
        "intentLogits": [float(v) for v in i_log.flatten().tolist()],
        "enemyLogits": [float(v) for v in e_log.flatten().tolist()],
        "anchorLogits": [float(v) for v in a_log.flatten().tolist()],
        "valueLogits": [float(v) for v in v_log.flatten().tolist()],
        "params": params,
        **(
            {
                "entityTokens": ENTITY_TOKENS,
                "entityFeatDim": ENTITY_FEAT_DIM,
                "entities": [float(v) for v in ent.flatten().tolist()],
                "entityMask": [float(v) for v in ent_mask.flatten().tolist()],
            }
            if entity
            else {}
        ),
    }
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(golden, f)
    print(f"golden written: {path} (h={h} d={d} params={len(params)})")


if __name__ == "__main__":
    run_main(main)
