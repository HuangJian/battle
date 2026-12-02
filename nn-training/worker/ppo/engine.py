"""
ppo.py — Clipped PPO for the Battle-City student (承接 P1.5 蒸馏 → RL).

Consumes trajectory shards written by `tools/sim/export-rl-rollout.ts`
(per-episode npy: obs/scalars/a_*/lp_*/value/reward/done/mask) and runs
clipped PPO with a shared trunk (warm-started from the DAgger BC checkpoint)
+ a value head.

Two modes:
  --init-from BC_WEIGHTS --out RL_WEIGHTS
      Build PPOStudent, warm-start policy heads from the BC checkpoint
      (value head stays random), save RL weights. Used once before the loop.
  --resume RL_WEIGHTS --data TRAJ_DIR --out RL_WEIGHTS --epochs K
      Load RL weights (policy+value), run K PPO epochs over the collected
      trajectories, overwrite RL weights. Called once per RL iteration.

Weight format is the canonical JSON+base64 (`weights_io.save_weights_json`),
so the TS runtime reloads it byte-for-byte.

Usage (via the unified launcher — bun dashboard/src/launch/cli.ts — which provides the venv + torch):
  python ppo.py --init-from tmp/student-weights-dagger/weights.json \
      --out tmp/rl-weights/weights.json
  python ppo.py --resume tmp/rl-weights/weights.json \
      --data tmp/rl-traj/it1 --out tmp/rl-weights/weights.json --epochs 4
"""

from __future__ import annotations

# 仓库根探测（B4，2026-09-02；2026-09-30 修）：包已安装（pip install -e .）或
# script-dir/cwd 在 nn-training/ 内时直接可用；仅当探针失败才把仓库根临时加入
# sys.path——不无条件抢占 sys.path 前端、不遮蔽 site-packages。find_spec 不真正
# import，避免探针导入产生 F401。
# ⚠ 本文件搬到 `worker/<pkg>/` 后上溯层数 +1，且探针名随刀 2 的 `schema` → `common`
# 更正：算错一层会插进 `worker/`，于是 `worker/cmd.py` 遮蔽 stdlib `cmd`（torch 的
# `import pdb` 当场炸）——「兜底路径」写错从来不是小事。
import importlib.util as _ilu

if _ilu.find_spec("common") is None:
    import sys as _sys
    from pathlib import Path as _Path

    _sys.path.insert(0, str(_Path(__file__).resolve().parent.parent.parent))

import os
import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, cast

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

from common.cli import house_parser, run_main
from common.contracts import ActionSpace, HeadLayout, head_layout
from common.log_bundle import LogBundle
from common.schema import FIRE_DIM, MOVE_DIM
from worker.data.weights_io import save_weights_json

# 转发名：PPO 模型的 arch 驱动构建**只有一份实现**（`worker/models/arch_meta.py`，与 Paddle 双生共用）。
from worker.models.arch_meta import build_ppo as build_ppo_from_arch
from worker.models.student import PPOStudent

# 共享 PPO 基础设施（ppo_common.py；行为与旧内联实现逐字节一致，见其模块 doc）。
from worker.ppo.backend import Backend, StepConfig, StepSpec, StepState, run_step
from worker.ppo.common import (
    _ppo_load as _ppo_load,  # RolloutBackend 契约成员（stream.py 按此名取）
)
from worker.ppo.common import (
    approx_kl_est,
    cat_entropy,
    cat_entropy_per,
    cat_logprob,
    demo_index,
    log,
    masked_logsoftmax,
    ppo_load,
    ppo_save,
    sync_scalars,
)
from worker.ppo.demo import DemoBank

#: `load_episode_from_shard` 是 `worker/backend.py::RolloutBackend` 的成员，由
#: `trainer/stream.py` 运行期从「本模式的后端模块」上取；engine 自己**不调用**它。
#: `x as x` = ruff 认的**再导出**形态（无需 `noqa: F401`），而静态契约扫描器只认
#: `from X import y`（记为 `import:X`）—— `y = X.y` 赋值会变成 `<unresolved>`，
#: `tests/worker/test_backend_contract_runtime.py` 的双向对账当场红。
from worker.ppo.np_core import (
    # 2026-11-16 清账：`compute_gae` / `discover_shards` / `discover_rl_shards` /
    # `load_episodes_common` / `load_shard` / `load_shard_fields` / `RL_SHARD_SPEC`
    # 只剩两个 worker 测试在属性上取，已改成从 np_core 直取，影子删掉。
    GAMMA,
    LAM,
    chunk_episodes,
    is_xla,
    optimizer_step,
    xla_delta_str,
    xla_device_speed_probe,
    xla_fingerprint,
    xla_mark_step,
    xla_metrics_delta,
    xla_metrics_snapshot,
)
from worker.ppo.np_core import load_episode_from_shard as load_episode_from_shard
from worker.ppo.np_core import (
    load_episodes as load_episodes,  # 契约成员：backend 面的装载入口（这里不调用，测试按属性取）
)
from worker.ppo.rng import PPORng
from worker.ppo.trainer import (
    aggregate_stats,
    chunk_count,
    corpus_samples,
    tensored_batch,
    tensored_chunks,
)
from worker.ppo.update_spec import TorchUpdateSpec
from worker.ppo.vram import require_corpus, torch_free_bytes

# ---------------- hyper-params (CLI-overridable) ----------------
# R6（2026-08-25 训练质量审计）：it1–it68 未收敛（winRate ~10% 水平、value 预测量级
# ~0.03-0.09 vs 回报 0.1-0.3 → GAE 优势被噪声主导、policy loss≈0）。两处收紧：
#   GAMMA 0.99 → 0.995：决策间隔 K=10 下有效时域从 ~100 决策(16.7s) 拉长到 ~200
#     决策(33s)——守家/拦截是长时域行为，需要更远的信用回溯；
#   VF_COEF 0.5 → 1.0：价值头训练强度翻倍，缩小 value loss 与 policy loss 的量级差，
#     让 baseline 脱离噪声、给策略梯度注入真实优势信号。
CLIP_EPS = 0.2
VF_COEF = 1.0
# ★ ENT_COEF 只是**缺省值**（`ppo_update(ent_coef=None)` 时生效，缺省路径数学逐字节不变）。
#   2026-09-11：课程 `ppo_schedule[].ent_coef` 已可覆盖本常量。
#   动机（实测）：per-tick 五条腿里唯一学动的 c4-kb1 熵保持 0.71–0.74；其余四条
#   （c4-margin 0.709→0.490 / c4-dodge / c5-margin / c6-margin）全卡在 0.44–0.51，
#   合计 191 轮零趋势。同仓 intent 线在 2026-08-27 就因熵坍缩把熵正则 0.02→0.08
#   （见 intent.py:70 注释）、goal 线同步 0.08 —— 只有 per-tick 还停在 0.01（低 8×）。
ENT_COEF = 0.01
LR = 3e-4
MAX_GRAD_NORM = 1.0
MASK_DIM = MOVE_DIM + FIRE_DIM  # 7 (v2: item head removed)

# Observability cadences (pure logging; never touches RNG or numerics).
LOAD_LOG_EVERY = 128  # shard-loading progress lines
HB_SEC = 60.0  # PPO update heartbeat interval


def build_ppo(weights_path: str | None) -> PPOStudent:
    """按权重文件的 arch 元数据构建模型（v4：含 policyExtra/spatialTower 两档新架构）。

    ⚠ arch 从 weights 文件读（remote/worker.py §3.2 的同一契约）：新腿的起点权重必须
    先由 `worker/scripts/init_spatial_leg.py` 转出（带 arch 标志），否则静默退回旧架构。
    B1 v6 的 `actionV6`（hold2/move4/fire3）同理**跟着权重走**：TS 用 `hold_head.*` 键是否
    存在判（`src/nn/infer.ts:443`），Python 用 `arch.actionV6` —— 不许翻全局常量，否则归档的
    5/2 ckpt 会静默按新头宽重建（头宽错 ⇒ load_state_into 全缺键 ⇒ 随机初始化）。

    实现只有 `worker/models/arch_meta.py` 一份（Paddle 双生 `student_paddle.build_ppo`
    是它的另一个转发名）——两份实现曾逐字节各存一份，arch 判据分叉就是混跑换形。
    """
    return build_ppo_from_arch(PPOStudent, weights_path)


# 2026-09-26：trajectory 装载（shard 发现 / metrics→reward / GAE / 配额；**免 torch**）
# 已搬进 `ppo/np_core.py`。本模块只保留自己调用到的三个名字 + 一条 `RolloutBackend`
# 契约导出（见顶部 import 处的注释）；其余消费方（stream.py / train_core.py / bench.py /
# ppo/__init__ 的便捷名）都从 np_core 或包根取。



# ---------------- PPO update ----------------
# checkpoint 原语（ppo_save/ppo_load）与 chunk_episodes 由 ppo_common 提供（re-export
# 见顶部 import），行为逐字节一致；随机流状态自 2026-11-17 起由 `PPORng` 存（§P1-7）。


def _demo_masked_ce(logits: torch.Tensor, target: torch.Tensor, mask: torch.Tensor) -> torch.Tensor:
    """合法类掩码 CE，与 train.bc.masked_ce 同数学（非法类 -1e9 进分母剔除；
    合法类 <2 的样本跳过；全跳过时返回零梯度标量）。PPO 内联一份，避免 engine
    反向依赖 train.bc 的 CLI 模块（数值口径以本函数 + 单测为准）。

    2026-10-18：本函数当前只用于 demo 的 **move 头**。fire 的 mask 语义是「当前
    打得出去吗」，label 是「有没有按住」，冷却期两者互斥；可训练 fire 子集 43744
    里 hold 只有 806（1.84%），28448/29254（97.2%）的 hold 落在单合法类样本里被
    整样本跳过 ⇒ fire CE 实际只教 release。恢复方式见 `ppo_update` 的 demo 段。
    """
    m = mask > 0
    keep = m.sum(dim=-1) >= 2
    if not keep.any():
        return logits.sum() * 0.0
    z = logits.masked_fill(~m, -1e9)
    per = F.cross_entropy(z[keep], target[keep], reduction="none")
    return per.mean()


def _zero_scalar(model: Any) -> torch.Tensor:
    """0 维零值（与「未启用门控」同语义的**设备侧标量**，不触发 host 同步）。"""
    try:
        dev = next(model.parameters()).device
    except (StopIteration, AttributeError):
        dev = torch.device("cpu")
    return torch.zeros((), dtype=torch.float32, device=dev)


def apply_value_anchor_pull(model: Any, rho: float) -> torch.Tensor:
    """value 新列的后步乘性收缩 `w *= (1-ρ)`（x26-obs it90 诊断的门控实现）。

    机制：冷 critic 吃 pf 后在新列上 35 倍爆炸（0.0086→0.30）拟合噪声 →
    advantage 污染 → 暖策略游走。收缩只拴 `value_anchor_slices()` 的列片
    （旧列逐位不动）。返回新列片 rms（`value_new_rms` 监控的源；空片返回 0.0）——
    ρ≤0 时**只读数不收缩**（对照腿 anchor=0：权重逐位不动、监控照样看见膨胀，
    前者是 ablation 有效的前提，后者是“无绳腿炸了能发现”的前提）。
    `no_grad` 下操作：不读 RNG（ckpt 断点续跑精确复现），不碰 Adam 矩（只动权重本身）。

    ★ 2026-10-21（plan/ppo-worker-wallclock §4.5 W3）：返回值是**0 维张量**而不是 float。
    以前这里 `float(...)` 每步一次全设备同步（只为这个遥测数），与 `policy_new_rms_of`
    一起构成每步多出来的 2 次同步；返回张量后由 `sync_scalars` 的那一次同步一并取回，
    数值逐位不变（float32 → double 的同一转换）。
    """
    slices: list[tuple[int, int]] = (
        model.value_anchor_slices() if hasattr(model, "value_anchor_slices") else []
    )
    vh = getattr(model, "value_head", None)
    if vh is None or not hasattr(vh, "weight") or not slices:
        return _zero_scalar(model)
    with torch.no_grad():
        w = vh.weight
        if rho > 0.0:
            pull = 1.0 - float(rho)
            for lo, hi in slices:
                w[:, lo:hi].mul_(pull)
        parts = [w[:, lo:hi].reshape(-1) for lo, hi in slices]
        return torch.cat(parts).pow(2).mean().sqrt() if parts else _zero_scalar(model)


def policy_new_rms_of(model: Any) -> torch.Tensor:
    """policy 双头（move/fire）在新列上的 rms（x27 冻结判决：行为由 policy 解释）。

    机制：x27-obs it100 panel 显示 value 新列 0→0.073（有绳）/ 0→0.305（没绳）天翻地覆、
    而 policy 双头新列只漂 +1.5–4%（旧列同量级）→ 行为零分叉由 policy 冻结解释，
    `value_new_rms` 对行为无预测力。复用 `value_anchor_slices()` 的列片
    （三头吃同一份 pf，新列是输入属性不是 value 属性）；**纯只读、无 ρ 参数**
    （policy 同拴在 §2026-10-12-goalnn-value-gating 已否决：2–4x 良性、第二变量）。
    缺片/缺头返回 0 维零张量（legacy/旧 worker 恒 0——⚠ 精确 0.0 连击 = 旧 worker 味，
    见 §2026-10-13-goalnn-x27-frozen D3 的精确零告警欠账）。`no_grad` 下只读权重。

    ★ 2026-10-21（§4.5 W3）：同 `apply_value_anchor_pull`——返回张量，不再每步 `float(...)`。
    """
    slices: list[tuple[int, int]] = (
        model.value_anchor_slices() if hasattr(model, "value_anchor_slices") else []
    )
    heads = [
        h
        for h in (getattr(model, "move_head", None), getattr(model, "fire_head", None))
        if h is not None and hasattr(h, "weight")
    ]
    if not slices or not heads:
        return _zero_scalar(model)
    with torch.no_grad():
        parts = [h.weight[:, lo:hi].reshape(-1) for h in heads for lo, hi in slices]
        return torch.cat(parts).pow(2).mean().sqrt() if parts else _zero_scalar(model)


def profile_steps(device: Any) -> int:
    """`PPO_PROFILE=1` ⇒ 抓前 N 个梯度步的 CPU/CUDA 剖面；返回采样步数（0 = 关）。

    为什么（2026-10-21，真机步耗卡在 ~0.49s/step）：`PPO_CUDA_DIAG` 只给 median/p95，
    分不清「GPU 真在算」还是「主机在排队」——而 §4.6 判 W3.5 卡的正是这条分岔
    （CPU ≫ CUDA ⇒ 图捕获治不了，要先改数据通路）。开这个开关只跑
    `PPO_PROFILE_STEPS`（缺省 10，钳 1..50）步，随后按 `self_cuda_time_total` 降序打表。

    CPU / XLA 直接返回 0：CPU 上没有 CUDA 活动列（表会误导），XLA 的 profiler 语义不同
    （惰性图 + 编译段不落 CUDA 计时）——宁可不给读数，也不给假读数。

    ★ 采样步**不进 `_step_walls`**（profiler 自身有开销）：开 profiler 时
    `PPO_CUDA_DIAG` 的 median 仍干净，代价是 n 少 `PPO_PROFILE_STEPS`。

    ★ 一手读数（2026-10-21，Colab T4，5 步）：`docs/nn/training-stack.md` §36 ——
    `Self CUDA 468ms/步` vs `wall 488ms/步`（约 96% 是设备 kernel）⇒ 设备受限；
    改 PPO 墙钟前先读那节，别重提 threads / CUDA graph / 同卡多 worker。
    """
    if os.environ.get("PPO_PROFILE", "0") in ("", "0"):
        return 0
    if not str(device).startswith("cuda"):
        return 0
    try:
        n = int(os.environ.get("PPO_PROFILE_STEPS", "10"))
    except ValueError:
        n = 10
    return max(1, min(50, n))


def torch_backend(device) -> Backend:
    """torch 侧的算子表（每个钩子与 `engine_paddle` 的同名实现逐式对应）。

    为什么是 lambda 而不是直接塞函数对象：`tests/worker/test_ppo_scalar_sync.py` 会把
    `eng.sync_scalars` 换成逐项 `.item()` 的旧实现来对账 —— 绑定过早会让那次 A/B 变成
    「新旧同一条路径」而照样绿（本仓已因「打桩静默失效」翻车三次）。lambda 在**调用时**
    查模块全局，既有打桩面逐个保留。

    设备句柄（`zeros` / `optimizer_step`）在这里闭包；构建一次、每步复用（§14.1）。
    """
    return Backend(
        exp=lambda x: torch.exp(x),
        clip=lambda x, lo, hi: torch.clamp(x, lo, hi),
        minimum=lambda a, b: torch.minimum(a, b),
        mse_loss=lambda a, b: F.mse_loss(a, b),
        masked_logsoftmax=lambda logits, mask: masked_logsoftmax(logits, mask),
        cat_logprob=lambda action, logp: cat_logprob(action, logp),
        cat_entropy=lambda logp: cat_entropy(logp),
        cat_entropy_per=lambda logp: cat_entropy_per(logp),
        astype=lambda x, dt: x.to(dt),
        kl_rows=lambda logp, ref: (logp.exp() * (logp - ref)).sum(dim=-1),
        approx_kl=lambda lp_old, lp_new: approx_kl_est(lp_old, lp_new),
        zeros=lambda: torch.zeros((), device=device),
        demo_masked_ce=lambda logits, target, mask: _demo_masked_ce(logits, target, mask),
        demo_index=lambda buf, idx: demo_index(buf, idx),
        zero_grad=lambda opt: opt.zero_grad(),
        backward=lambda loss: loss.backward(),
        clip_grad_norm=lambda params, mx: nn.utils.clip_grad_norm_(params, mx),
        optimizer_step=lambda opt: optimizer_step(opt, device),
        no_grad=torch.no_grad,
        sync=lambda values: sync_scalars(values),
        anchor_pull=lambda model, rho: apply_value_anchor_pull(model, rho),
        policy_rms=lambda model: policy_new_rms_of(model),
    )


@dataclass
class _Diag:
    """XLA 步耗诊断的累计状态（原 ppo_update 的一组局部变量）。"""

    bundle: LogBundle = field(default_factory=lambda: LogBundle(log))
    prev: dict[str, float] = field(default_factory=dict)
    by_b: dict[int, dict[str, float]] = field(default_factory=dict)
    first: int = 12
    every: int = 16
    last_at: int = 0
    wall: float = 0.0
    compile: float = 0.0
    uncached: float = 0.0
    worst: dict[str, float] = field(default_factory=dict)
    worst_delta: str = ""
    sig: str = ""
    compile_dom: int = 0
    reset: int = 0
    epoch_series: list[str] = field(default_factory=list)
    on: bool = False


@dataclass
class _Demo:
    """demo-bank 的物化结果（关闭时全零，逐字节旧行为）。"""

    on: bool = False
    t: dict[str, Any] = field(default_factory=dict)
    n: int = 0
    idx_dev: torch.Tensor | None = None
    per_mb: int = 0
    coef: float = 0.0


@dataclass
class PPOContext:
    """一次 update 的配置与共享状态。"""

    model: Any
    opt: Any
    chunks: list[dict]
    epochs: int
    device: Any
    ckpt_path: str | None
    on_epoch_done: Any
    kl_coef: float
    ref_model: Any
    kickstart_kl: float
    ent_c: float
    demo_bank: DemoBank | None
    demo_bc_coef: float
    demo_per_mb: int
    progress: LogBundle | None
    progress_head: str
    value_anchor: float
    #: 三条显式随机流（§P1-7）：epoch 顺序 / demo 抽样都在这里，全局 np.random 不再参与。
    rng: PPORng = field(default_factory=lambda: PPORng.from_seed(0))
    clip: float = CLIP_EPS
    #: P3 lazy：`chunks` 是 `LazyChunks`（逐 chunk 物化），此处不建全量 torch 副本。
    lazy: bool = False
    #: D8：>0 时每个 epoch 末尾检查平均 KL，超过即停剩余 epoch（缺省 0 = 关闭）。
    target_kl: float = 0.0
    #: D8：本轮是否因 target_kl 提前收工（进 `agg`，账本可归因）。
    early_stopped: bool = False
    #: chunk 数（lazy 下 `LazyChunks` 没有可靠的 `len` 语义时由 `chunk_count` 给）。
    n_chunks: int = 0
    tensored: Any = field(default_factory=list)
    total_steps: int = 0
    stats: list[dict[str, float]] = field(default_factory=list)
    step_walls: list[float] = field(default_factory=list)
    prof_steps: int = 0
    prof: Any = None
    prof_left: int = 0
    diag: _Diag = field(default_factory=_Diag)
    demo: _Demo = field(default_factory=_Demo)
    ref_cache: list[tuple[torch.Tensor, ...] | None] = field(default_factory=list)
    t0: float = 0.0
    last_hb: float = 0.0
    start_epoch: int = 0
    space: ActionSpace = ActionSpace.LEGACY
    layout: HeadLayout = field(default_factory=lambda: head_layout(ActionSpace.LEGACY))


def _setup_diag(device: Any) -> _Diag:
    """XLA 诊断的基线/设备自检（非 XLA 机器上快照返空 ⇒ on=False）。"""
    diag_prev: dict[str, float] = {}
    diag_by_b: dict[int, dict[str, float]] = {}
    diag_first = 12  # 前 N 步逐步取；之后每 EVERY 步取一次
    diag_every = 16
    diag_last_at = 0
    diag_wall = 0.0
    diag_compile = 0.0
    diag_uncached = 0.0
    # ★ 2026-09-24（日志节食）：逐窗口**只累计**、阶段完成打**一行**。原来每个采样窗口
    # 打一行（默认开，192 步 ≈ 23 行/轮）+ 判定行 + 每 epoch 汇总行 —— 云端整段跑几小时
    # 会把控制台的日志面板拖死（用户报障）。判决要素全留：**最慢窗口**、编译占比、
    # 新编译次数、图签名、按 B 的形状汇总。
    diag_worst: dict[str, float] = {}
    diag_worst_delta = ""  # 最慢窗口那一次的原始指标串（编译/执行/追踪/h2d/d2h）
    diag_sig = ""
    diag_compile_dom = 0  # 编译占比落在 (50%, 100%] 的窗口数（说人话：墙钟买的是编译）
    diag_reset = 0  # 编译读数 > 窗口墙钟的窗口数（XLA metrics 被重置，那个数不可信）
    # 组 2 的落点：设备/口径/预物化/逐 epoch 汇总/最慢窗口… 全攒进这一个 bundle，
    # 在 update 收尾打**一行**（用户口径 2026-09-24：「整合到一行，完成时打印」）。
    diag_b = LogBundle(log)
    # ★ 2026-10-30（修上一刀的回归）：逐 epoch 的汇总**攒成一条系列**，收尾时作**一个字段**
    # 打进那一行（原来每个 epoch 各自 `add` 一个字段 ⇒ N 个 epoch = N 段，那一行越收越长；
    # 上一刀索性整段删掉，连「编译税总额」和「逐 epoch 系列」这两个判决要素一起丢了）。
    # 现在：系列仍完整（编译税是逐 epoch 涨还是稳定，一眼能看出来），但只占**一段**。
    diag_epoch_series: list[str] = []
    # 环境开关关掉时一次快照都不取（非 XLA 机器上快照本身也返空）。
    _diag_base = (
        xla_metrics_snapshot()
        if os.environ.get("PPO_XLA_DIAG", "1") not in ("0", "false", "False")
        else {}
    )
    if _diag_base:
        diag_first = max(1, int(os.environ.get("PPO_XLA_DIAG_FIRST", "12")))
        diag_every = max(1, int(os.environ.get("PPO_XLA_DIAG_EVERY", "16")))
        _fp = xla_fingerprint(device)
        diag_b.add(
            "设备",
            f"{device} device_type={_fp.get('device_type')} "
            f"设备数={_fp.get('global_device_count')} attrs={_fp.get('attrs')} "
            f"自检matmul2048={xla_device_speed_probe(device)}s",
        )
        # 判读口径是**静态说明**（不是读数）：进 note，收尾那一行里只出现一次。
        diag_b.note(
            f"判读口径：新编译=1 且编译秒级 ⇒ 图签名每步都在变；新编译=0/命中>0"
            f" 而墙钟仍秒级 ⇒ 病不在编译。采样节奏：前 {diag_first} 步逐步、之后每 "
            f"{diag_every} 步一次（期间只累计墙钟，delta 是累积的）"
        )
        # 基线与设备自检都取在循环之前——别把自检那一发编译算到第一步头上。
        diag_prev = xla_metrics_snapshot()
    diag_on = bool(diag_prev)
    return _Diag(
        prev=diag_prev,
        by_b=diag_by_b,
        first=diag_first,
        every=diag_every,
        last_at=diag_last_at,
        wall=diag_wall,
        compile=diag_compile,
        uncached=diag_uncached,
        worst=diag_worst,
        worst_delta=diag_worst_delta,
        sig=diag_sig,
        compile_dom=diag_compile_dom,
        reset=diag_reset,
        bundle=diag_b,
        epoch_series=diag_epoch_series,
        on=diag_on,
    )


def _setup_demo(ctx: PPOContext) -> _Demo:
    """demo bank 一次 numpy→torch 物化；关闭时零开销。"""
    demo_bank, demo_bc_coef, demo_per_mb = ctx.demo_bank, ctx.demo_bc_coef, ctx.demo_per_mb
    device = ctx.device
    demo_on = (
        demo_bank is not None and float(demo_bc_coef) > 0.0 and int(demo_per_mb) > 0
    )
    demo_t: dict[str, Any] = {}
    demo_n = 0
    # 复用的设备索引缓冲（见 ppo/common.demo_index）——XLA 上「每步现造 host 索引」会让
    # 每步都是一张新图 ⇒ 每步一次全图重编译（真机实录 8~10s/步，编译命中时 0.31s/步）。
    demo_idx_dev: torch.Tensor | None = None
    if demo_on:
        assert demo_bank is not None  # 由 demo_on 保证，mypy 收窄用
        try:
            demo_src: dict[str, np.ndarray] = {
                "obs": np.asarray(demo_bank["obs"]),
                "scalars": np.asarray(demo_bank["scalars"]).astype(np.float32),
                "actions": np.asarray(demo_bank["actions"]).astype(np.int64),
                "masks": np.asarray(demo_bank["masks"]).astype(np.float32),
            }
            # bank 有 `extra` 就必须喂给模型：`policy_extra=True` 的 StudentNet 在
            # `_require_extra` 处**拒绝** `extra=None`（拒绝静默用 0），而 paddle 侧
            # 一直物化它（2026-11-16 前 torch 侧漏了这一步 ⇒ 同 bank 两侧输入不同，
            # torch 的 demo 腿在 policy_extra 模型上直接炸）。缺 `extra` 的只可能是
            # 没走安全阀的调用方，那种 bank 对 legacy 模型仍然有效（模型不看这一列）。
            if "extra" in demo_bank:
                demo_src["extra"] = np.asarray(demo_bank["extra"]).astype(np.float32)
            demo_t = tensored_chunks([demo_src], device)[0]
            demo_n = int(demo_t["actions"].shape[0])
            # ★ 掩码宽度必须与**本课的动作空间**同宽（2026-11-21）。
            #   demo 只训 move 头，而 move 头在 legacy 是 5 类、v6 是 4 类；`layout.move_slice`
            #   在两种空间里都正确，但**前提是 bank 的掩码就是这一套空间**。
            #   7 列 bank 喂 v6 模型 = 静默把 legacy 标签（0=STOP）当成 v6（0=up）——loss 照降、
            #   行为全错，且事后无从分辨。所以这里当场拒收，别靠下游形状碰巧报错。
            bank_masks = int(demo_t["masks"].shape[-1])
            if bank_masks != ctx.layout.mask_dim:
                raise ValueError(
                    f"[ppo] demo_bank 掩码宽 {bank_masks} ≠ 本课动作空间 {ctx.layout.mask_dim}"
                    f"（space={ctx.layout.space}）——拒收。v6 语料必须用 mask.npy(9) 建 bank，"
                    "legacy 语料用 masks.npy(7)，两者不能混。"
                )
            demo_on = demo_n > 0
            if demo_on:
                demo_idx_dev = torch.zeros(
                    int(demo_per_mb), dtype=torch.int64, device=device
                )
                # 自描述标记：日志里没这行就说明跑的包里没有这个修复（别拿旧包的结果判修法）。
                log(
                    f"[ppo] demo 索引复用缓冲已启用（per_mb={int(demo_per_mb)}, int64, "
                    f"{device}）——每步 copy_ 就地改值，避免 XLA 每步重编译"
                )
        except (KeyError, ValueError, TypeError) as err:
            raise ValueError(f"[ppo] demo_bank 字段缺失/形状非法——拒收（{err}）") from err
    return _Demo(
        on=demo_on,
        t=demo_t,
        n=demo_n,
        idx_dev=demo_idx_dev,
        per_mb=int(demo_per_mb),
        coef=float(demo_bc_coef),
    )


def _ref_heads(ctx: PPOContext, e: dict) -> tuple[torch.Tensor, ...]:
    """冻结 ref 模型在当前 chunk 上的分头 log-softmax（eager 预计算 / lazy 首次现算共用）。

    两条路径数值逐位相同（ref 冻结且与训练模型状态无关）；共用同一份「头数 vs 数据
    动作空间」校验，避免 lazy 复制一份后漂移。
    """
    ref_model = ctx.ref_model
    _ro = ref_model(e["obs"], e["scalars"], e.get("extra"))
    _m = e["mask"]
    _ref_space = ActionSpace.from_forward_arity(len(_ro))
    if _ref_space is not ctx.space:
        raise ValueError(
            f"[ppo] kickstart ref 与数据动作空间不同源：ref 返回 {len(_ro)} 个头"
            f"（{_ref_space.value}），chunk 是 {ctx.space.value}"
            "——掩码切片会静默错位，拒绝训练（ref 权重与 rollout 语料不是同一代）"
        )
    _layout = head_layout(_ref_space)
    _heads: tuple[torch.Tensor, ...] = (
        masked_logsoftmax(_ro[0], _m[:, _layout.move_slice]),
        masked_logsoftmax(_ro[1], _m[:, _layout.fire_slice]),
    )
    if _layout.hold_slice is not None:
        _heads = (*_heads, masked_logsoftmax(_ro[2], _m[:, _layout.hold_slice]))
    return _heads


def _precompute_ref(ctx: PPOContext) -> list[tuple[torch.Tensor, ...] | None]:
    """每个 chunk 只算一次 ref 前向（原每 epoch 重算；数值逐位不变）。"""
    ref_model, kickstart_kl = ctx.ref_model, ctx.kickstart_kl
    tensored, device = ctx.tensored, ctx.device
    ref_cache: list[tuple[torch.Tensor, ...] | None] = [None] * ctx.n_chunks
    if ctx.lazy:
        # lazy：chunk 首次使用时现算（见 `_train_step`）；这里不物化任何 chunk。
        return ref_cache
    if ref_model is not None and kickstart_kl > 0:
        # 2026-09-11 慢 job（TPU 45~52 s/step，eta~5.9h）修复：落执行边界，否则
        # 这段惰性图一直挂着，会与首个训练步的图拼成巨型图（首步 ~24s 编译 +
        # 图签名漂移）。对齐探针 build_ref_cache 的既有行为（tools/tpu-probe.py E 段）。
        # 2026-09-16 修正：边界从「整段一次」改为「**每 chunk 一次**」。整段一次时
        # XLA 把 Python 循环里 N 次前向拼成**一张**图，图签名含 len(chunks)——每轮
        # transition 数不同 ⇒ chunk 数（实录 47/48/46/45）每轮都变 ⇒ **每个 job
        # 冷编译一次 ~50-80s**（同轮 epoch1 83s vs epoch2-4 合计 7s，即编译后飞快）。
        # 每 chunk 一次后图退化为「单 chunk 前向」，shape 恒定 (B,14,26,26)，首次
        # 编译后命中缓存，与 chunk 数无关。非 XLA 设备为 no-op，CPU/CUDA 数值
        # 逐位不变（执行时机对 eager 无感）；XLA 上 ref_model 冻结 + no_grad ⇒
        # 逐位不变（只改变图切分，不改变算子与数据）。
        # 例外已消除（2026-09-23，见 chunk_episodes 的 mb 对齐）：旧行为下末 chunk
        # 是 ragged（B' = n % mb，随每轮 transition 数漂移）⇒ 每轮/每 epoch 各付一次
        # 小 shape 编译（§134 的 ~14s、§140 实测 12.5s × 4）。现在池子先裁到 mb 的
        # 整数倍，图形状恒为 (mb,14,26,26)，"每 chunk 一次 mark" 就足以覆盖全部步。
        _t_ref = time.time()
        with torch.no_grad():
            for _i, _e in enumerate(tensored):
                ref_cache[_i] = _ref_heads(ctx, _e)
                xla_mark_step(device)
        # 注意：日志必须在 mark_step **之后**打——惰性 XLA 下循环里一次前向都没真跑，
        # 打在前面得到的是 0s 的假数字（这正是本次误判的由来）。
        log(
            f"[ppo] kickstart ref 预计算完成：{ctx.n_chunks} chunks（原每 epoch 重算）"
            f"，{time.time() - _t_ref:.1f}s（{device} 执行实耗，XLA 含编译）"
        )
    # ---- XLA 预物化（2026-09-22）：chunk/demo/索引张量必须在**进入循环前**落设备 ----
    # host→device 的惰性转移若发生在「首次使用」那一刻，就会随该步的图一起被内联成新签名
    # ⇒ 每个 chunk 的首次使用各付一次全图编译（真机实录：epoch1 累计 41 次新编译、
    # 单步 5.5s；epoch2 之后降到 0.9~2.4s/步——正是「变体集被填满」的形态）。
    # 一次 mark 把全部待转移张量落盘，后续每步都只是同一张图 ⇒ 编译只付一次。
    # 非 XLA 设备为 no-op（xla_mark_step 内部判断），CPU/CUDA 数值与行为逐位不变。
    return ref_cache


def _prepare(ctx: PPOContext) -> tuple[Backend, StepConfig, StepState]:
    """建 update 的派生状态：profiler / tensored chunks / 诊断 / demo / ref / 续跑。"""
    model, opt, device = ctx.model, ctx.opt, ctx.device
    model.train()
    # ---- 可选 profiler（`PPO_PROFILE=1`；判读见 `profile_steps` 的 docstring）----
    ctx.prof_steps = profile_steps(device)
    if ctx.prof_steps:
        import torch.profiler as _tp

        ctx.prof = _tp.profile(
            activities=[_tp.ProfilerActivity.CPU, _tp.ProfilerActivity.CUDA]
        )
        ctx.prof.start()
        ctx.prof_left = ctx.prof_steps
    # Convert numpy -> torch ONCE per chunk (not once per epoch): identical
    # values, ~epochs× less conversion overhead.
    # P3 lazy：chunks 自己就是按需物化的序列，这里不物化全量（每步 tensored_batch）。
    # eager 全量上卡前查显存：不足响亮拒绝（用户 2026-11-16）；探测不到则放行。
    if not ctx.lazy:
        require_corpus(ctx.chunks, torch_free_bytes(device))
    ctx.tensored = ctx.chunks if ctx.lazy else tensored_chunks(ctx.chunks, device)
    ctx.n_chunks = chunk_count(ctx.chunks)
    ctx.total_steps = ctx.n_chunks * ctx.epochs
    # 动作空间只在数据边界嗅一次；下面的 ref 与每个 minibatch 都读这份契约。
    _first = (
        cast(Mapping[int, object], ctx.tensored).get(0)
        if ctx.lazy
        else (ctx.tensored[0] if ctx.tensored else None)
    )
    ctx.space = (
        ActionSpace.from_batch(cast(Mapping[str, object], _first))
        if _first is not None
        else ActionSpace.LEGACY
    )
    ctx.layout = head_layout(ctx.space)
    ctx.diag = _setup_diag(device)
    ctx.demo = _setup_demo(ctx)
    ctx.t0 = time.time()
    ctx.last_hb = ctx.t0
    ctx.ref_cache = _precompute_ref(ctx)
    # ---- XLA 预物化（2026-09-22）：chunk/demo/索引张量必须在**进入循环前**落设备 ----
    # host→device 的惰性转移若发生在「首次使用」那一刻，就会随该步的图一起被内联成新签名
    # ⇒ 每个 chunk 的首次使用各付一次全图编译（真机实录：epoch1 累计 41 次新编译、
    # 单步 5.5s；epoch2 之后降到 0.9~2.4s/步——正是「变体集被填满」的形态）。
    # 一次 mark 把全部待转移张量落盘，后续每步都只是同一张图 ⇒ 编译只付一次。
    # 非 XLA 设备为 no-op（xla_mark_step 内部判断），CPU/CUDA 数值与行为逐位不变。
    if is_xla(device):
        xla_mark_step(device)
        if ctx.diag.on and not ctx.lazy:
            ctx.diag.bundle.add(
                "预物化",
                f"{ctx.n_chunks} 个 chunk + demo 张量已落设备"
                f"（循环前一次 mark；否则每个 chunk 首次使用各付一次全图编译）",
            )
    ctx.start_epoch = ppo_load(ctx.ckpt_path, model, opt, ctx.rng)
    if ctx.start_epoch:
        log(
            f"[ppo] resume PPO from checkpoint: epoch {ctx.start_epoch}/{ctx.epochs} done "
            f"(continuing remaining {ctx.epochs - ctx.start_epoch})"
        )
    # 步级系数与跨步状态各构建**一次**（§14.1：热路径不分配对象）；算子表同理。
    cfg = StepConfig(
        clip=ctx.clip,
        ent_coef=ctx.ent_c,
        vf_coef=VF_COEF,
        kl_coef=ctx.kl_coef,
        kickstart_kl=ctx.kickstart_kl,
        value_anchor=ctx.value_anchor,
        demo_bc_coef=ctx.demo_bc_coef,
        demo_per_mb=ctx.demo_per_mb,
        max_grad_norm=MAX_GRAD_NORM,
    )
    st = StepState(
        layout=ctx.layout,
        tensored=ctx.tensored,
        ref_cache=ctx.ref_cache,
        demo_on=ctx.demo.on,
        demo_n=ctx.demo.n,
        demo_t=ctx.demo.t,
        demo_idx_buf=ctx.demo.idx_dev,
    )
    return torch_backend(ctx.device), cfg, st


def _train_step(
    ctx: PPOContext, bk: Backend, cfg: StepConfig, st: StepState, ep: int, j: int, i: int
) -> None:
    """一个 minibatch 步：数学在 `backend.run_step`，这里只做 torch 侧遥测与执行边界。"""
    device = ctx.device
    _step_t0 = time.time()
    if ctx.lazy:
        # 只把当前 minibatch 上卡（mb=1024 的 obs u1 ≈ 11.8 MB），
        # 全量 chunks 不再有 torch 副本 ⇒ 4–6 GB VRAM 可跑 35×20。
        e = tensored_batch(st.tensored.get(int(i)), device)
        if ctx.ref_model is not None and ctx.kickstart_kl > 0 and st.ref_cache[int(i)] is None:
            # lazy：chunk 首次使用时现算（ref 冻结 ⇒ 与 eager 预计算逐位相同）。
            # 落一次执行边界，避免把 ref 图与当前训练步拼成一张更大的图（TPU）。
            with torch.no_grad():
                st.ref_cache[int(i)] = _ref_heads(ctx, e)
            xla_mark_step(device)
    else:
        e = st.tensored[int(i)]
    ctx.stats.append(
        run_step(
            StepSpec(
                bk=bk, model=ctx.model, opt=ctx.opt, st=st, cfg=cfg, rng=ctx.rng, i=i, batch=e
            )
        )
    )
    # 2026-09-11 根因修复（TPU）：每步强制图执行边界。torch_xla 惰性模式下
    # materialize（.tolist()）只断言其依赖子图，backward/optimizer 环节的
    # 在途节点不 drain，跨步骤累积 → 图线性膨胀 → 单步耗时随步数线性增长
    # （实录：TPU 24→45→52s/step 递增；探针 E 段 1.7→13→23s；E2 10s）。
    # 每步显式 mark 后 TPU 单步稳定 ~44ms（探针 E1+mark 实测收敛）。非 XLA
    # 设备为 no-op，CPU/CUDA 数值与行为逐位不变。
    xla_mark_step(device)
    now = time.time()
    _prof, _prof_steps, _prof_left = ctx.prof, ctx.prof_steps, ctx.prof_left
    if _prof is not None:
        # 采样窗口内不记墙钟：profiler 自身的开销会把 median 抬高（见 `profile_steps`）。
        _prof_left -= 1
        if _prof_left <= 0:
            _prof.stop()
            log(
                f"[ppo] profile（前 {_prof_steps} 步，按 self CUDA 时间降序；"
                "CPU / CUDA 两列同表）:\n"
                + _prof.key_averages().table(
                    sort_by="self_cuda_time_total", row_limit=15
                )
            )
            _prof = None
    else:
        ctx.step_walls.append(now - _step_t0)
    ctx.prof, ctx.prof_left = _prof, _prof_left
    _record_diag(
        ctx,
        ep,
        j,
        now,
        now - _step_t0,
        int(e["obs"].shape[0]),
        st.ref_cache[int(i)] is not None,
    )
    _maybe_heartbeat(ctx, ep, j, now)


def _record_diag(
    ctx: PPOContext,
    ep: int,
    j: int,
    now: float,
    wall_s: float,
    batch_size: int,
    has_ref: bool,
) -> None:
    """XLA 步耗窗口累计（只累计，阶段完成才由 `_finish` 打一行）。"""
    d = ctx.diag
    diag_on = d.on
    diag_prev, diag_by_b = d.prev, d.by_b
    diag_first, diag_every, diag_last_at = d.first, d.every, d.last_at
    diag_wall, diag_compile, diag_uncached = d.wall, d.compile, d.uncached
    diag_worst, diag_worst_delta, diag_sig = d.worst, d.worst_delta, d.sig
    diag_compile_dom, diag_reset = d.compile_dom, d.reset
    demo_on, demo_per_mb = ctx.demo.on, ctx.demo.per_mb
    kl_coef, n_chunks, total_steps = ctx.kl_coef, ctx.n_chunks, ctx.total_steps
    # XLA 步耗读数（必须在 mark_step 之后：编译/执行都已 drain，否则恒为 0）。
    # 未取样的步只累计墙钟——delta 是累积的，中间发生的编译仍会落在下一次读数里。
    if diag_on:
        _done = ep * n_chunks + j + 1
        _wall_s = wall_s
        diag_wall += _wall_s
        _acc = diag_by_b.setdefault(int(batch_size), {"iters": 0.0, "wall": 0.0})
        _acc["iters"] += 1
        _acc["wall"] += _wall_s
        if _done <= diag_first or _done % diag_every == 0 or _done == total_steps:
            _snap = xla_metrics_snapshot()
            _dlt = xla_metrics_delta(diag_prev, _snap)
            diag_prev = _snap
            _cmp = float(_dlt.get("t.CompileTime", 0.0))
            _unc = int(_dlt.get("c.UncachedCompile", 0.0))
            diag_compile += _cmp
            diag_uncached += float(_unc)
            _span = _done - diag_last_at
            diag_last_at = _done
            _span_wall = diag_wall
            diag_wall = 0.0
            # 星 2026-09-24（日志节食）：逐窗口**只累计**，不打行。判决必需的三样
            # 都留下：最慢窗口（带它的编译/新编译数）、编译主导窗口计数、图签名。
            _per = _span_wall / max(_span, 1)
            diag_sig = (
                f"B{int(batch_size)}"
                f"/demo{int(demo_per_mb) if demo_on else 0}"
                f"/kl{int(kl_coef > 0.0)}/ref{int(has_ref)}"
                f"/demo{int(demo_on)}"
            )
            if _per > float(diag_worst.get("per", -1.0)):
                diag_worst_delta = xla_delta_str(_dlt)
                diag_worst = {
                    "per": _per,
                    "span": float(_span),
                    "wall": _span_wall,
                    "compile": _cmp,
                    "uncached": float(_unc),
                    "at": float(_done),
                }
            # 判定只在「编译占比落在 (50%, 100%] 这个物理上说得通的范围」时算。
            # XLA 的 metrics 会被重置（新 shape 出现/缓存事件）⇒ delta 可能为负或
            # 超过窗口墙钟（实录 编译=73.93s / 追踪=-52.57s）；那种窗口只信
            # 墙钟与「新编译次数」，不给百分比结论，免得误导。
            if 0.5 * _span_wall < _cmp <= _span_wall:
                diag_compile_dom += 1
            elif _cmp > _span_wall:
                diag_reset += 1
    d.prev, d.by_b = diag_prev, diag_by_b
    d.first, d.every, d.last_at = diag_first, diag_every, diag_last_at
    d.wall, d.compile, d.uncached = diag_wall, diag_compile, diag_uncached
    d.worst, d.worst_delta, d.sig = diag_worst, diag_worst_delta, diag_sig
    d.compile_dom, d.reset = diag_compile_dom, diag_reset


def _maybe_heartbeat(ctx: PPOContext, ep: int, j: int, now: float) -> None:
    """60s 心跳：给 progress bundle 就攒进去，否则逐字节旧输出。"""
    last_hb = ctx.last_hb
    stats, n_chunks = ctx.stats, ctx.n_chunks
    epochs, total_steps, t0 = ctx.epochs, ctx.total_steps, ctx.t0
    progress, progress_head = ctx.progress, ctx.progress_head
    # Heartbeat: pure-print progress/health line; wall-clock only.
    # ★ 2026-09-24（日志节食）：给了 progress bundle 就攒进去 + 按 60s 节流打一行
    # （用户口径：「完成时打印，或者未完成时每 60s 打印一次」）；不给（旧调用方、
    # `python -m ppo.engine` CLI）时逐字节保持原输出。
    if now - last_hb >= HB_SEC:
        last_hb = now
        recent = stats[-32:]
        n_r = len(recent)
        done_steps = ep * n_chunks + j + 1
        elapsed = now - t0
        eta = elapsed / done_steps * (total_steps - done_steps)
        _hb = (
            f"ep {ep + 1}/{epochs} chunk {j + 1}/{n_chunks} "
            f"step {done_steps}/{total_steps} "
            f"elapsed={elapsed:.0f}s eta~{eta:.0f}s "
            f"kl={sum(s['kl'] for s in recent) / n_r:.4f} "
            f"entropy={sum(s['entropy'] for s in recent) / n_r:.4f} "
            f"policy={sum(s['policy'] for s in recent) / n_r:.4f} "
            f"value={sum(s['value'] for s in recent) / n_r:.4f} "
            f"gnorm={sum(s['gnorm'] for s in recent) / n_r:.3f}"
        )
        if progress is not None:
            progress.add("进度", _hb)
            progress.beat(progress_head)
        else:
            log(f"[ppo] {_hb}")
    ctx.last_hb = last_hb


def _finish_epoch(ctx: PPOContext, ep: int, n_ep_start: int) -> None:
    """epoch 收尾：checkpoint / 回调 / epoch 行 / 诊断系列。"""
    model, opt = ctx.model, ctx.opt
    stats, ckpt_path, on_epoch_done = ctx.stats, ctx.ckpt_path, ctx.on_epoch_done
    epochs, t0 = ctx.epochs, ctx.t0
    progress, progress_head = ctx.progress, ctx.progress_head
    diag_on = ctx.diag.on
    diag_by_b, diag_compile, diag_uncached = (
        ctx.diag.by_b,
        ctx.diag.compile,
        ctx.diag.uncached,
    )
    diag_epoch_series = ctx.diag.epoch_series
    if ckpt_path:
        ppo_save(ckpt_path, model, opt, ep + 1, ctx.rng)
    if on_epoch_done is not None:
        on_epoch_done(ep + 1, model)
    ep_stats = stats[n_ep_start:]
    n_e = max(1, len(ep_stats))
    _ep_line = (
        f"epoch {ep + 1}/{epochs} done ({time.time() - t0:.0f}s total, "
        f"{len(ep_stats)} chunks)"
        + (", ckpt saved" if ckpt_path else "")
        + f": kl={sum(s['kl'] for s in ep_stats) / n_e:.4f} "
        f"entropy={sum(s['entropy'] for s in ep_stats) / n_e:.4f} "
        f"kickstart={sum(s['kickstart'] for s in ep_stats) / n_e:.4f} "
        f"policy={sum(s['policy'] for s in ep_stats) / n_e:.4f} "
        f"value={sum(s['value'] for s in ep_stats) / n_e:.4f} "
        f"gnorm={sum(s['gnorm'] for s in ep_stats) / n_e:.3f}"
    )
    if progress is not None:
        # 组 3：epoch 行不再单独打 —— 攒进这一轮的**同一行**，并在此（真实事件：一个
        # epoch 跑完）按 60s 节流心跳；收尾由调用方 emit（它还要补 steps/chunks/秒数）。
        progress.add("进度", _ep_line)
        # 逐 epoch 的 kl/entropy/… 只留**最后一个 epoch** 的读数：一行里塞 N 份同名字段
        # 读起来是噪声；趋势由调用方账本（iter stats）承担。
        progress.add("kl", f"{sum(s['kl'] for s in ep_stats) / n_e:.4f}")
        progress.add("entropy", f"{sum(s['entropy'] for s in ep_stats) / n_e:.4f}")
        progress.add("policy", f"{sum(s['policy'] for s in ep_stats) / n_e:.4f}")
        progress.add("value", f"{sum(s['value'] for s in ep_stats) / n_e:.4f}")
        progress.add("gnorm", f"{sum(s['gnorm'] for s in ep_stats) / n_e:.3f}")
        progress.beat(progress_head)
    else:
        log(f"[ppo] {_ep_line}")
    if diag_on:
        # 按 chunk batch 形状汇总（累计）：若 B 只有一个值却仍「每步新编译」⇒ 形状不是原因。
        # ★ 2026-10-30：这条**不再逐 epoch 单独占一个字段**（N 个 epoch = N 段），
        # 改成往**系列**里追加一句，收尾时合成**一个字段**（判决要素一个不少）。
        _sum = " ".join(
            f"B={_b}:{int(_a['iters'])}步/墙钟{_a['wall']:.0f}s"
            for _b, _a in sorted(diag_by_b.items(), key=lambda kv: -kv[1]["wall"])
        )
        diag_epoch_series.append(
            f"到 epoch {ep + 1}: {_sum} | 累计编译={diag_compile:.0f}s"
            f"（新编译 {diag_uncached:.0f} 次）/ 总墙钟={time.time() - t0:.0f}s"
        )



def _finish(ctx: PPOContext) -> None:
    """update 收尾：诊断一行 / profiler 表 / steady-state 步墙钟。"""
    d = ctx.diag
    diag_on, diag_epoch_series = d.on, d.epoch_series
    diag_worst, diag_worst_delta, diag_sig = d.worst, d.worst_delta, d.sig
    diag_compile_dom, diag_reset = d.compile_dom, d.reset
    diag_b = d.bundle
    total_steps, t0 = ctx.total_steps, ctx.t0
    _prof, _prof_steps, _prof_left = ctx.prof, ctx.prof_steps, ctx.prof_left
    _step_walls = ctx.step_walls
    # ---- 组 2 收尾：诊断一行（完成为止的读数集合，等价替换原来的 ~25 行/轮）----
    if diag_on:
        if diag_epoch_series:
            # 逐 epoch 的汇总系列（编译税是逐 epoch 涨还是稳定 ⇒ 一眼看穿）。
            diag_b.add("到 epoch", " ｜ ".join(diag_epoch_series))
        _sw = diag_worst.get("span", 0.0)
        if _sw:
            diag_b.add(
                "最慢窗口",
                f"{int(_sw)} 步/{diag_worst['wall']:.2f}s（单步均"
                f"{diag_worst['per']:.3f}s）在 s={int(diag_worst['at'])} "
                f"编译={diag_worst['compile']:.2f}s（新={int(diag_worst['uncached'])}）",
            )
        diag_b.add(
            "编译主导窗口",
            f"{diag_compile_dom} 个（编译占 (50%,100%] 墙钟 ⇒ 墙钟买的是**编译**不是算力）",
        )
        diag_b.add(
            "读数异常窗口",
            f"{diag_reset} 个（编译读数 > 窗口墙钟 ⇒ XLA metrics 被重置，那个数不可信）",
        )
        if diag_worst_delta:
            # 最慢窗口那一次的**原始**指标串（编译/执行/追踪/h2d/d2h）——XLA metrics 会被
            # 重置，只对「最慢那一刻」的原样读数才值得信。
            diag_b.add("最慢窗口指标", diag_worst_delta)
        diag_b.add("图签名", diag_sig or "-")
        diag_b.emit(f"[ppo] XLA 步耗诊断（{total_steps} 步 / {time.time() - t0:.0f}s）")
    # ---- profiler 收尾：步数没跑满采样窗口（断点续跑/提前 break）也要把表打出来 ----
    if _prof is not None:
        _prof.stop()
        log(
            f"[ppo] profile（只跑了 {_prof_steps - _prof_left}/{_prof_steps} 步，提前收尾；"
            "样本少时单步噪声占比高）:\n"
            + _prof.key_averages().table(sort_by="self_cuda_time_total", row_limit=15)
        )
        _prof = None
    # ---- W0-b 收尾：per-step 墙钟的 steady-state 读数（剔前 2 步 = CUDA context init /
    # autotune；只报 median/p95，别把 warmup 混进中位数）。受 env 控 ⇒ 稳态日志零变化。
    if _step_walls and os.environ.get("PPO_CUDA_DIAG", "0") not in ("", "0"):
        _ws = sorted(_step_walls[2:]) or sorted(_step_walls)
        _med = _ws[len(_ws) // 2]
        _p95 = _ws[min(len(_ws) - 1, int(len(_ws) * 0.95))]
        log(
            f"[ppo] step wall median={_med * 1000:.1f}ms p95={_p95 * 1000:.1f}ms "
            f"n={len(_ws)}（已剔前 2 步 warmup，总 {len(_step_walls)} 步）"
        )



def _aggregate(ctx: PPOContext) -> dict:
    """把逐步 stats 聚合成调用方契约的 dict（0 步路径返回零）。"""
    stats = ctx.stats
    # aggregate
    if not stats:
        # 断点续跑"剩余 0 epoch"路径（checkpoint 已完成）：无梯度步可跑，
        # 返回零聚合——此前 stats[0] 直接 IndexError 让整轮重试空转。
        log("[ppo] checkpoint already complete — 0 grad steps, returning zero aggregate")
        return {
            "policy": 0.0,
            "value": 0.0,
            "entropy": 0.0,
            "kl": 0.0,
            "per_step_kl": 0.0,
            "clip_fraction": 0.0,
            "kickstart": 0.0,
            "demo_bc": 0.0,
            "gnorm": 0.0,
            "mean_ret": 0.0,
            "value_new_rms": 0.0,
            "policy_new_rms": 0.0,
            "early_stopped": False,
        }
    agg = aggregate_stats(stats, list(stats[0].keys()))
    agg["early_stopped"] = ctx.early_stopped
    return agg


def ppo_update(spec: TorchUpdateSpec):
    """参数见 `worker.ppo.update_spec.TorchUpdateSpec`（本函数只收它）。

    入口只收参数对象：20 个关键字里每一个拼错都会**静默落回缺省**（`lazzy=True` =
    显存翻倍、`kl_coef` 少一位小数 = 没有 KL 惩罚），而它们决定的是「数学是否还一样」。

    chunks: list of minibatch dicts (obs (B,14,26,26) / scalars (B,24) / ...).

    ckpt_path: 非空则每 epoch 落盘 checkpoint（model/opt/epochs_done/三条随机流的
    `bit_generator.state`），并支持断点续跑（重启后从已完成 epoch 数继续，minibatch
    乱序精确复现 —— 精确的前提现在**只**是那份 ckpt，不再依赖「没人碰过全局
    np.random」，见 `worker/ppo/rng.py`）。

    rng（§P1-7，2026-11-17）：`PPORng` 三条显式流。None = 从种子 0 派生（**只为
    兼容冒烟/工具**；训练入口一律显式传 `PPORng.from_seed(args.seed)`），此处不打日志
    以免污染逐字节对照 —— 判据在 `tests/worker/test_ppo_rng_streams.py`。
    on_epoch_done(ep_done, model): 每个 epoch 完成后同步回调（双缓冲提前预采的
    触发点——stream 在 epoch3 完成时把 θ_{N,e3} 存盘 spawn 首波预采，PPO 继续
    最后一个 epoch；模型在此处即当前 epoch 训练完的状态）。

    kl_coef（plan/rl-training-config.md §8，M1c）：update 期新增形参，默认 0.0
    （向后兼容，缺省路径数学逐字节不变）。>0 时对每个 minibatch 施加对采样策略
    （lp_old，即收集策略）的 KL 惩罚 `kl_coef · E[(r−1) − ln r]`——per-tick 的
    「初始 KL 大、稳定后衰减」由 ppo_schedule 显式传值落地。

    ent_coef（2026-09-11 接线，与 kl_coef 同一路子）：熵正则系数。None = 用模块常量
    ENT_COEF（0.01，缺省路径数学逐字节不变）；显式给值则 `loss -= ent_coef · entropy`。
    动机：per-tick 线熵坍缩（唯一学动的 c4-kb1 熵 0.71–0.74，其余四条卡 0.44–0.51）。

    ref_model + kickstart_kl（R5§363，BC-anchored kickstart，mirror intent 数学）：
    ref = BC 冻结快照（调用方 freeze＋eval）；两者就绪时 loss +=
    kickstart_kl · KL(π_curr ‖ π_BC)，分头 exact-KL（move＋fire 求和，与 entropy
    口径同构）。任一缺席即零开销恒等（默认路径数学逐字节不变）。

    demo_bank + demo_bc_coef + demo_per_mb（demo 混 batch，x20 后续）：
    字段表见 `worker.ppo.demo.DemoBank`（obs / scalars / extra / actions / masks；形状与 dtype
    以 `tools/build_demo_bank.py` 为准，scalars 维度以 `common.schema.SCALAR_DIM` 为准）；
    每 PPO minibatch 步从 bank 均匀抽 demo_per_mb 个样本（np RNG ⇒ ckpt 断点续跑精确
    复现），loss += demo_bc_coef · CE_move（**fire 头不做 demo BC**：fire 的 mask 语义是
    「当前打得出去吗」，label 是「有没有按住」，冷却期两者互斥；43744 个可训练 fire
    样本里 hold 只有 806（1.84%），fire CE 实际只教 release。2026-10-18 评审后的
    move-only 消融；恢复方式见调用点）。三者任一缺席/非正即关闭，默认路径数学逐字节
    不变（含额外 stat 键 demo_bc，关闭时恒 0.0）。

    lazy（P3，plan/replay-corpus.plan.md D6）：`chunks` 是 `LazyChunks`（逐 chunk
    物化 numpy）。此时**不**建 `tensored_chunks` 全量副本，每步 `tensored_batch`
    现转当前 minibatch 并上卡；ref 缓存改为 chunk 首次使用时现算（ref 冻结，数值
    逐位相同）。默认 False = 旧路径逐字节不变。

    target_kl（D8，plan/replay-corpus.plan.md §7.2 第 8 条）：>0 时每个 epoch 末尾
    检查本 epoch 的平均 approx KL，超过即打印并停止剩余 epoch（镜像 intent 后端）。
    缺省 0 = 关闭，数学与步数逐字节不变；读数 `per_step_kl`/`clip_fraction` 恒开。
    """
    ctx = PPOContext(
        model=spec.model,
        opt=spec.opt,
        chunks=cast("list[dict]", spec.chunks),
        epochs=spec.epochs,
        device=spec.device,
        ckpt_path=spec.ckpt_path,
        on_epoch_done=spec.on_epoch_done,
        kl_coef=spec.kl_coef,
        ref_model=spec.ref_model,
        kickstart_kl=spec.kickstart_kl,
        ent_c=ENT_COEF if spec.ent_coef is None else float(spec.ent_coef),
        demo_bank=spec.demo_bank,
        demo_bc_coef=spec.demo_bc_coef,
        demo_per_mb=spec.demo_per_mb,
        progress=spec.progress,
        progress_head=spec.progress_head,
        value_anchor=spec.value_anchor,
        rng=spec.rng if spec.rng is not None else PPORng.from_seed(0),
        lazy=bool(spec.lazy),
        target_kl=float(spec.target_kl or 0.0),
    )
    bk, cfg, st = _prepare(ctx)
    for ep in range(ctx.start_epoch, ctx.epochs):
        perm = ctx.rng.epoch.permutation(ctx.n_chunks)
        n_ep_start = len(ctx.stats)
        for j, i in enumerate(perm):
            _train_step(ctx, bk, cfg, st, ep, j, int(i))
        _finish_epoch(ctx, ep, n_ep_start)
        if ctx.target_kl > 0.0:
            # D8 轮内中止阈值（镜像 intent 后端）：只在本 epoch 结束后判，缺省关闭。
            _ep_stats = ctx.stats[n_ep_start:]
            if _ep_stats:
                _ep_kl = sum(s["kl"] for s in _ep_stats) / len(_ep_stats)
                if _ep_kl > ctx.target_kl:
                    log(
                        f"[ppo] target_kl={ctx.target_kl:g} exceeded (epoch {ep + 1} "
                        f"kl={_ep_kl:.4f}) — early stopping remaining epochs"
                    )
                    ctx.early_stopped = True
                    break
    _finish(ctx)
    return _aggregate(ctx)


# trainer/stream.py 的 backend 契约要求模块暴露 update(...)（intent 的 ppo_intent 已有）；
# 普通训练器的流式路径（trainer/run_rl.py --stream 1）此前从未被拉通——补此入口。
#
# ★ 它是**端口适配器**，不是 `ppo_update` 的别名：端口用同一个调用面驱动四个后端
#   （`update(model, opt, chunks, epochs, device, **update_kwargs)`），而 goal / intent 的
#   `update_kwargs`（`seed` / `value_warmup_epochs`）与 PPO 侧不同 ⇒ 端口不能押在一份 spec 上。
#   前 5 个是固定的位置语义（错一格 = 训了别的模型/别的语料），其余全部按名字进 spec；
#   未知键在构造 spec 时立刻 TypeError（旧写法是静默落回缺省）。
def update(model, opt, chunks, epochs, device, **update_kwargs):
    """backend 端口（`worker/backend.py::update`）：关键字 → `TorchUpdateSpec`。"""
    return ppo_update(
        TorchUpdateSpec(
            model=model,
            opt=opt,
            chunks=chunks,
            epochs=epochs,
            device=device,
            **update_kwargs,
        )
    )


def main():
    ap = house_parser()
    ap.add_argument(
        "--init-from", type=str, default=None, help="BC weights to warm-start from (init mode)"
    )
    ap.add_argument("--resume", type=str, default=None, help="RL weights to resume (update mode)")
    ap.add_argument("--data", type=str, default=None, help="trajectory shard root (update mode)")
    ap.add_argument("--out", type=str, required=True, help="output weights path")
    ap.add_argument("--epochs", type=int, default=4)
    ap.add_argument(
        "--mb", type=int, default=512, help="minibatch size (transitions per update step)"
    )
    ap.add_argument("--lr", type=float, default=LR)
    ap.add_argument("--gamma", type=float, default=GAMMA)
    ap.add_argument("--lam", type=float, default=LAM)
    ap.add_argument("--device", type=str, default="cpu")
    ap.add_argument(
        "--normalize-ret",
        type=int,
        default=0,
        help="R5：ret 跨 batch 归一（mean 0/std 1，value 头拟合 O(1) 目标）；"
        "0 = 历史行为（默认）。run_rl 课程模式由课程 normalize_ret 驱动，本 flag "
        "仅手动 update 用。",
    )
    ap.add_argument("--seed", type=int, default=7, help="numpy seed for minibatch shuffling")
    ap.add_argument(
        "--threads",
        type=int,
        default=8,
        help="torch intra-op threads; 0 keeps the launcher default "
        "(OMP_NUM_THREADS). 8 = physical cores on the dev box — "
        "avoids HT contention + OMP sync overhead on this small model.",
    )
    ap.add_argument(
        "--per-stage-quota",
        type=int,
        default=0,
        help=">0：逐关只收前 N 个 transition（target_transitions 路线的严格样本量配额；"
        "截断在 GAE 之前，逐关独立）。0 = 历史行为：全收（默认）。"
        "由 run_rl 按 ceil(target_transitions / 关数) 算好透传。",
    )
    ap.add_argument(
        "--ppo-loader",
        choices=("eager", "lazy"),
        # P3 收尾（2026-11-17）：与 `worker/cli.py` 同一缺省 —— lazy。回滚 = eager。
        default="lazy",
        help="PPO 语料装载器：lazy=obs 逐 shard mmap + 逐 minibatch 上卡（默认）；"
        "eager=整份 concatenate（回滚档，峰值 ≈ 3× obs）",
    )
    ap.add_argument(
        "--target-kl",
        type=float,
        default=0.0,
        help=">0：每个 epoch 末尾 kl 超阈值即停剩余 epoch（D8；缺省 0 = 关闭）",
    )
    args = ap.parse_args()

    # 全局播种已退役（§P1-7）：训练序列只由 `PPORng.from_seed(args.seed)` 的三条流决定
    # ⇒ 进程里任何第三方抽随机数都不再改动训练轨迹。
    ppo_rng = PPORng.from_seed(args.seed)
    if args.threads > 0:
        torch.set_num_threads(args.threads)
    try:
        # Denormal floats can slow small-model CPU convs by large factors;
        # flushing them is numerically negligible (~0 values) and often much
        # faster. Not supported on every platform -> best effort.
        torch.set_flush_denormal(True)
    except (RuntimeError, AttributeError):
        pass
    device = torch.device(args.device)

    # ---- init mode ----
    if args.init_from and not args.data:
        model = build_ppo(args.init_from)
        # warm-start policy heads from BC (value head stays random)
        from worker.data.weights_io import load_state_into

        load_state_into(model, args.init_from)
        save_weights_json(model, args.out)
        log(f"[ppo] init RL weights (BC policy + random value) -> {args.out}")
        log(f"[ppo] params={sum(int(p.numel()) for p in model.parameters())}")
        return

    # ---- update mode ----
    assert args.resume and args.data, "--resume and --data required in update mode"
    model = build_ppo(args.resume)
    from worker.data.weights_io import load_state_into

    load_state_into(model, args.resume)
    model.to(device)

    from worker.ppo.lazy_corpus import PPOCorpusSpec, load_ppo_corpus

    episodes = load_ppo_corpus(
        PPOCorpusSpec(
            args.data,
            loader=args.ppo_loader,
            gamma=args.gamma,
            lam=args.lam,
            normalize_ret=bool(args.normalize_ret),
            per_stage_quota=int(args.per_stage_quota),
            mb=args.mb,
        )
    )
    # lazy 语料只有 .samples（不物化 episodes）；eager 列表走原求和。
    total_steps = corpus_samples(episodes)
    log(f"[ppo] total transition steps={total_steps}")

    chunks = chunk_episodes(episodes, args.mb, rng=ppo_rng.chunk)
    log(f"[ppo] {total_steps} rows -> {chunk_count(chunks)} minibatch chunks (mb={args.mb})")

    opt = torch.optim.Adam(model.parameters(), lr=args.lr)
    agg = ppo_update(
        TorchUpdateSpec(
            model=model,
            opt=opt,
            chunks=chunks,
            epochs=args.epochs,
            device=device,
            rng=ppo_rng,
            lazy=args.ppo_loader == "lazy",
            target_kl=float(args.target_kl),
        )
    )

    model.to("cpu")
    save_weights_json(model, args.out)
    log(
        f"[ppo] update done epochs={args.epochs} "
        f"policy={agg['policy']:.4f} value={agg['value']:.4f} "
        f"entropy={agg['entropy']:.4f} kl={agg['kl']:.5f} "
        f"mean_ret={agg['mean_ret']:.3f} -> {args.out}"
    )


if __name__ == "__main__":
    run_main(main)
