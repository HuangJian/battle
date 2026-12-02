"""
ppo_common.py — PPO 训练基础设施共享模块（工程化抽取，行为零变化）。

历史：ppo.py（per-tick RL）与 ppo_intent.py（意图步 semi-MDP RL）各自维护了一份
log / masked_logsoftmax / cat_logprob / cat_entropy / chunk_episodes / GAE /
checkpoint(RNG) / shard 发现与加载 / episode 骨架 样板。本模块把这些"逐字节相同或
仅参数化差异"的逻辑收拢为单一实现；两个训练器保留各自模块级公共名（re-export），
对外行为不变（trainer/run_rl.py / trainer/stream.py / 测试按原名字引用）。

统一点（与原实现逐字节等价）：
  * compute_gae(dt=None) = 原 ppo.compute_gae 定长路径；
    compute_gae(dt=数组) = 原 ppo_intent.compute_gae_variable 变步长路径
    （Δt≡1 时两路径逐字节一致，test_ppo_common.py 断言）。
  * load_episodes_common（2026-09-26 已搬到 ppo/np_core，此处再导出）同时覆盖
    ppo.load_episodes（只归一 adv）与 ppo_intent.load_episodes_intent（adv+ret 双归一）；
    日志前缀/措辞按原样参数化。
  * ppo_save / ppo_load 原样搬移——
    ppo_intent 原内联的 checkpoint 段改为调用本实现（逐字节相同）。

2026-09-26（续扫「免 torch 半边」）：**XLA 设备 / 诊断助手**（xla_device / optimizer_step /
  xla_mark_step / SpeedProbeCache / xla_fingerprint / xla_device_speed_probe / xla_world_size）
  也搬到 ppo/np_core——它们本就顶层零 torch（全部延迟 import），却与 torch 张量助手同住这里，
  逼得「测判据」的用例连坐 torch。这里再导出，既有调用点（engine / intent / goal / train_core）
  一行不改。
"""

from __future__ import annotations

import json
import os
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import numpy as np
import numpy.typing as npt
import torch
import torch.nn.functional as F

# 统一时间戳日志（与 ppo 旧 log 逐字节一致）。**再导出**：ppo.intent / ppo.engine /
# ppo.goal / train.goal_bc 都从本模块取 `log`（load_episodes_common 搬去 np_core 后，
# 本模块自身不再直接调用它 ⇒ 显式 `log as log` + noqa 标成公开再导出，勿当死代码删）。
from common.log import log as log

# 纯 numpy/stdlib 核心住 `worker/ppo/np_core.py`（2026-09-26：让业务逻辑用例不必拖 torch）。
# 本模块**只取自己用到的四个名字**；其余（GAE / shard 装载 / XLA 面）的读者一律从 np_core
# 直取 —— 包根 `worker/ppo/__init__.py` 的便捷名表本来就指向 np_core。
# 2026-11-16：删掉那层再导出。它从没被任何调用点需要，却让 np_core 有了第二个门牌：
# 谁写 `from ppo.common import chunk_episodes` 都能过，撤 np_core 的某个名字时也没人看得见
# 第二个入口；顺带 29 个名字里 10 个（`_DUR_RE` / `XLA_COUNTERS` / `trim_shard_arrays` …）
# 连一个读者都没有。
from worker.ppo.np_core import is_xla, xla_mark_step
from worker.ppo.rng import PPORng

# `cat_entropy` 的实现是**两个框架通用**的位置参数写法（torch 的 `dim=` / Paddle 的 `axis=`
# 只有位置形式两边都收）⇒ 单一实现住在 `worker.ppo.trainer`(L0，免框架)，这里再导出：
# Paddle 双生（`worker.ppo.engine_paddle`）从同一个地方取，不再各存一份。
from worker.ppo.trainer import cat_entropy as cat_entropy
from worker.ppo.trainer import cat_entropy_per as cat_entropy_per


# ---------------- 标量同步（N 次 device→host 同步收成 1 次） ----------------
def sync_scalars(values: dict[str, torch.Tensor]) -> dict[str, float]:
    """把一组 device 标量张量用**一次**同步搬回主机（N 次 ``.item()`` → 1 次）。

    为什么（2026-09-10）：三后端每个梯度步各有 6-8 处 ``.item()``/``float()``。CPU 上
    近乎免费（数据已在主机内存，实测同步税仅 +4 ms/step），但 **CUDA 上每一次都是全设备
    同步** —— 强制 drain 尚未执行的 kernel 队列，把 CPU 与 GPU 的流水线彻底串行化。
    per-tick 每轮 148 个梯度步 × 8 次 = **1184 次强制同步/轮**；GPU 侧实测利用率仅
    ~3%（236 GFLOP/s vs T4 fp32 峰值 8.1 TFLOPS），同步串行化是首要嫌疑，而 CPU 基准
    对这个开销**完全失明**（这正是它必须按设备分别实测的原因）。

    数值逐位不变：``torch.stack(...).tolist()`` 只 materialize 一次，每个元素与逐项
    ``float(t.item())`` 返回**同一个 Python float**（float32 → double 无损；混合 dtype
    由 torch 提升到公共 dtype，不会截断）。

    入参张量会被 ``reshape(())`` 规整为标量；请只传 0 维或单元素张量。
    """
    if not values:
        return {}
    keys = list(values)
    stacked = torch.stack([values[k].detach().reshape(()) for k in keys]).tolist()
    return dict(zip(keys, stacked, strict=True))


# ---------------- policy helpers ----------------
def masked_logsoftmax(logits: torch.Tensor, mask: torch.Tensor) -> torch.Tensor:
    """Masked log-softmax: 1 valid, 0 invalid → push invalid to -inf."""
    big = torch.tensor(1e9, device=logits.device, dtype=logits.dtype)
    m = mask.to(logits.dtype)
    return F.log_softmax(logits + (1.0 - m) * (-big), dim=-1)


def cat_logprob(action: torch.Tensor, logp: torch.Tensor) -> torch.Tensor:
    return logp.gather(1, action.unsqueeze(1)).squeeze(1)


def approx_kl_est(lp_old: torch.Tensor, lp_new: torch.Tensor) -> torch.Tensor:
    """PPO 策略漂移估计——Schulman et al. 2017 的无偏下界估计量。

    KL(π_old‖π_new) ≈ E[(r − 1) − ln r]，r = exp(lp_new − lp_old)。
    对 π_old 期望下 r−1−ln r ≥ 0，是 KL 的无偏下界，且对任意漂移幅度稳健
    （大漂移时 r−1−ln r 仍保持正确的单调关系，不像二阶近似那样失真）。

    历史（plan/python-refactor.md P0-3，2026-09-02 修复）：旧实现
    `((lp_old - lp_new) ** 2).mean()` 是二阶近似 ½·E[(Δlnπ)²] 的 **2 倍**——
    三处一致高估，而所有阈值（TARGET_KL / breaker KL_WARN / KL_BREAK /
    streamKlCap / rl-config kl_break）都是照这个有偏口径标定的（内部自洽、
    永不报错，但语义漂移：early stopping 实际在真实 KL≈½ 阈值处触发，且与
    文献经验不可比）。本次修复**估计量 × 阈值 同步换算**，行为等价：
      TARGET_KL       0.04 → 0.02
      breaker KL_WARN 0.08 → 0.04
      breaker KL_BREAK 0.15 → 0.075
      streamKlCap     0.20 → 0.10（config）
      intent kl_break 0.6  → 0.30（config）
    """
    ratio = torch.exp(lp_new - lp_old)
    return ((ratio - 1.0) - (lp_new - lp_old)).mean()







# ---------------- 设备无关助手（TPU/XLA 接入，2026-09-10） ----------------
# 背景：GPU 配额耗尽后要拿 Kaggle TPU 的**独立** 20h/周配额接力（net +20h/周）。
# torch_xla 的语义与 CPU/CUDA 有两处硬差异，不显式处理会「静默不训练」或写坏 ckpt：
#   1. 优化器步进必须落在显式图执行边界（xm.optimizer_step）——裸 opt.step() 在
#      XRT/GSPMD 路径上会漏掉边界，梯度不回写参数；
#   2. state_dict() 里的参数/动量是 XLATensor，torch.save 会 pickle 出设备张量，
#      跨机 torch.load 还原即炸 —— 必须先物化到 CPU 再落盘。
# 下面两个助手在 CPU/CUDA 上是**恒等操作**：数值、行为、落盘张量全部不变

# ---------------- XLA 步耗诊断（2026-09-22） ----------------
# 背景：Kaggle v5e-8 上离线课程 PPO 单步 8~10s（同引擎在线课程 ~44ms/step，见 engine.py
# 的 mark_step 注释），而真机探针实测：**一次新编译 7.7s**、编译命中后单步执行仅 ~20-90ms。
# 也就是说「8s/步」最可能的解释是「每个 chunk 迭代都触发了一次新编译」——但这必须
# 由证据定案，不能靠墙钟猜。于是把 XLA 自己的账本摊开：每个 chunk 迭代前后各取一次
# metrics 快照，差分出「编译/执行/惰性追踪各占多少、命中缓存几次、新编译几次、图执行
# 几次」，连同本步的**图签名**（batch 形状 + 哪些可选分支开着）一起进日志。
# 纯观测：不碰 RNG、不改任何数值；非 XLA 机器（无 torch_xla）快照返空、调用点直接跳过。






def demo_index(buf: torch.Tensor | None, didx: npt.NDArray[np.int64]) -> Any:
    """demo 混 batch 的索引：有设备缓冲就**复用同一张量**（`copy_` 就地改值）。

    为什么必须复用（2026-09-22 真机定案）：XLA 下把 **host numpy 数组直接交给高级索引**
    （`bank[_didx]`）会让索引数据进不了「图输入」那条路——同一批 B/flags 下每步都是一张
    **新图** ⇒ 每步一次全图重编译。离线课程实录：单步 8~10s 而其中 2 次新编译 ≈11s；
    同一进程里编译命中的那一步只要 **0.31s**（168 步的整轮本该 ~1 分钟，实际 35 分钟）。
    微探针对照：每步新建 host 索引 → 连续两步各 `新=2`；复用设备张量 / 先物化 → `新=0`。

    数值逐位相同：抽哪些样本完全不取决于索引张量的来路（RNG 仍是调用方的
    `np.random.randint`，调用一次算一次）；`copy_` 走的是正常 host→device 传输。
    `buf=None`（非 demo 路径）⇒ 原样返回 numpy 索引，行为与接线前逐字节一致。
    """
    if buf is None:
        return didx
    buf.copy_(torch.from_numpy(didx))
    return buf




def _log_if_slow(tag: str, t0: float, n: int = 0) -> float:
    """量一步耗时；慢过 `FETCH_SLOW_WARN_SEC` 打一行（`art` 只有总数时靠它分家）。

    2026-10-29 云机第三轮：`art=` 在「有动量」的轮里 31s、无动量的首轮 3.7s，而批量取回
    **没有**报警 ⇒ 31s 不在取回里。这一段有六步（sync / 权重取回 / 写 json / opt 取回 /
    torch.save / pack + 缓存写），一个总数分不出谁 ⇒ 逐步带标签量。
    """
    dt = time.monotonic() - t0
    if dt >= FETCH_SLOW_WARN_SEC:
        log(f"[art] {tag} {dt:.1f}s" + (f"（{n} 个张量）" if n else ""))
    return dt


def _xla_fetch_cat(tensors: list) -> list:
    """一串 XLA 张量 → CPU：按 dtype 分组，每组 **一次 `cat` + 一次 `.cpu()`**（便携路径）。

    为什么不是内部 API（`_xla_get_cpu_tensors`）：2026-10-29 云机实测——同一个进程里
    **它能把 42 个参数一次带走（0.8s），却在带 126 个 Adam 状态时按张量付费**（30s ≈ 126×0.24s，
    与逐张量一模一样，且不报错）。它到底是一次传输还是 N 次，取决于张量在设备上的形态（图节点
    vs 数据缓冲），不可控。`cat` 只有一个结果张量 ⇒ **无论内部怎么实现，D2H 都只发生一次**。

    分组键 = dtype（`cat` 只收同 dtype）；每组的 `n` 与 `shape` 先记下来，主机侧按同样顺序切回。
    """
    out: list = [None] * len(tensors)
    groups: dict[torch.dtype, list[int]] = {}
    for i, t in enumerate(tensors):
        groups.setdefault(t.dtype, []).append(i)
    for idx in groups.values():
        shapes = [tuple(tensors[i].shape) for i in idx]
        sizes = [int(tensors[i].numel()) for i in idx]
        with torch.no_grad():
            flat = torch.cat([tensors[i].reshape(-1) for i in idx])
            host = flat.cpu()  # ← 唯一的设备→主机传输
        for i, shp, piece in zip(idx, shapes, torch.split(host, sizes), strict=True):
            out[i] = piece.reshape(shp)
    return out


def _xla_fetch_cpu(tensors: list) -> list:
    """torch_xla 内部批量 API（`_XLAC._xla_get_cpu_tensors`）—— **第二选择**，见 `_xla_fetch_cat`。

    保留它是因为它在部分形态上确实是一次传输（同上实测：42 个参数 0.8s）；`cat` 失败时才知道
    还能试它（例如某天 `cat` 被 XLA 拒绝支持）。
    """
    import torch_xla

    fn = getattr(getattr(torch_xla, "_XLAC", None), "_xla_get_cpu_tensors", None)
    if fn is None:
        raise RuntimeError("torch_xla 无 _XLAC._xla_get_cpu_tensors")
    return list(fn(list(tensors)))


@dataclass(frozen=True)
class D2HPorts:
    """XLA 批量取回的三步（P0-8 端口对象，2026-11-28）。

    取回策略本身是数据（"cat" → "xlac" → 逐张量），但这三步会真的搬设备内存；测试面原先靠
    `monkeypatch.setattr(common, "_xla_fetch_cat", …)` 打桩（`test_to_cpu_batch` 8 处），
    等于把两个私有名冻结成 API。端口只把它们收成字段，缺省实现就是本模块已有的函数，
    调用点一律 `D2H.x(...)`（**调用时**读模块全局）。

    `is_xla` 一起收进来：它是同一个判据的另一半 —— 只换取回函数而判据还看真实设备，
    就是「测了一条永远不会走的分支」。
    """

    #: 这个 device 是不是 XLA 设备。
    is_xla: Callable[[object], bool]
    #: 便携路径：按 dtype 分组，每组一次 `cat` + 一次 `.cpu()`。
    fetch_cat: Callable[[list], list]
    #: torch_xla 内部批量 API（第二选择）。
    fetch_cpu: Callable[[list], list]


#: 缺省端口：三个实现此刻都已定义；这一行是它们唯一的点名处。
D2H = D2HPorts(is_xla=is_xla, fetch_cat=_xla_fetch_cat, fetch_cpu=_xla_fetch_cpu)

#: 批量取回慢过这个秒数就**说出来**（否则它会以「art= 莫名其妙 30s」的形式静默存在）。
FETCH_SLOW_WARN_SEC = 5.0


def to_cpu_batch(tensors: list) -> list:
    """一串张量 → 一串 CPU 张量；XLA 那部分**一次** D2H，非 XLA 逐张量 `.detach().cpu()`。

    取回策略按顺序试（谁先成功用谁，全失败才逐张量——`绝不抛`：这条路在训练收尾的关键路径上）：
      ① `cat` 路径（便携、D2H 恒一次）；
      ② torch_xla 内部批量 API；
      ③ 逐张量 `.detach().cpu()`（改动前的行为，慢但是对的）。

    ①②③ 的**耗时都记账**：慢过 `FETCH_SLOW_WARN_SEC` 打一行，失败/回退也打一行 —— 2026-10-29
    的现场就是「批量静默退化成逐张量」把 30s 藏在了 `art=` 里。
    """
    out: list = [None] * len(tensors)
    idx = []
    for i, t in enumerate(tensors):
        if torch.is_tensor(t) and D2H.is_xla(getattr(t, "device", None)):
            idx.append(i)
        else:
            out[i] = t.detach().cpu() if torch.is_tensor(t) else t
    if not idx:
        return out
    picked = [tensors[i] for i in idx]
    xla_mark_step(picked[0].device)  # 一次图执行边界（之后的取回不再各自等设备）
    got: list | None = None
    for name, fn in (("cat", D2H.fetch_cat), ("xlac", D2H.fetch_cpu)):
        t0 = time.monotonic()
        try:
            fetched = fn(picked)
            if len(fetched) != len(picked):
                raise RuntimeError(f"取回数量不符：{len(fetched)} != {len(picked)}")
        except Exception as e:
            log(f"WARN 批量取回[{name}]失败（{len(picked)} 个张量）：{type(e).__name__}: {e}")
            continue
        dt = time.monotonic() - t0
        if dt >= FETCH_SLOW_WARN_SEC:
            log(
                f"WARN 批量取回[{name}]慢：{len(picked)} 个张量 {dt:.1f}s"
                f"（逐张量约 {len(picked) * 0.25:.0f}s 量级，别当正常——查是否每次新图编译）"
            )
        got = fetched
        break
    if got is None:
        log(f"WARN 批量取回全失败 ⇒ 回退逐张量（{len(picked)} 个，约 {len(picked) * 0.25:.0f}s）")
        for i in idx:
            out[i] = tensors[i].detach().cpu()
        return out
    for i, t in zip(idx, got, strict=True):
        out[i] = t.detach() if torch.is_tensor(t) else t
    return out


def unwrap_module(module: torch.nn.Module) -> torch.nn.Module:
    """剥掉 `DataParallel` / `DistributedDataParallel` 外壳，返回持有参数的底层模块。

    **为什么必须先剥**（2026-11-20 现场，kaggle-c 双 T4）：DP 包装后 `state_dict()` 的键
    全部带 `module.` 前缀 ⇒ 回传的权重与 init 权重的参数集合**零交集**，
    `remote/weights_delta.pack_weights_delta` 当场判「新权重缺 44 个参数」并把整个 job 拒掉
    （`train_core._torch_artifacts` 里 `raw_model = model` 拿到的其实是包装器）。
    DP 与底层模块**共享参数对象**，所以剥壳只影响键名，不影响数值。

    嵌套最多剥 8 层（DP(DDP(m)) 这类组合），不猜别的属性名。
    """
    for _ in range(8):
        if isinstance(module, (torch.nn.DataParallel, torch.nn.parallel.DistributedDataParallel)):
            module = module.module
            continue
        return module
    return module


def is_parallel_wrapped(module: torch.nn.Module) -> bool:
    """是否被 `DataParallel` / `DistributedDataParallel` 包着。

    **与 `unwrap_module` 是两件事，别混**：剥壳是为了落产物（键名不带 `module.`）和
    调自定义方法（DP 不代理 `forward_option_low` / `forward_rl`）；但剥壳之后前向就
    绕过了 DP 的 scatter/gather ⇒ 再多的卡也只有 `device_ids[0]` 在算
    （2026-12-02 kaggle 双 T4 现场：卡 1 util 恒 0%）。所以训练前向分两支：
    包装形态走 `module(...)`（DP 代理 `forward`），非包装形态才调自定义方法。
    """
    return isinstance(module, (torch.nn.DataParallel, torch.nn.parallel.DistributedDataParallel))


class HostModule(torch.nn.Module):
    """`Module` 的**只读主机视图**：`state_dict()` 是已批量物化到 CPU 的副本，其余原样转发。

    为什么不是 `module.to("cpu")`、也不是逐个 `p.data = cpu_t`（2026-10-29 云机现场）：
    torch_xla 的 Parameter 是 lazy tensor，给它的 `.data` 赋一个 **CPU** 张量会被 autograd 拒
    ——`RuntimeError: Attempted to call variable.set_data(tensor), but variable and tensor have
    incompatible tensor type`（`Module.to()` 能过是因为 torch_xla 给 `Module._apply` 打了补丁，
    而那是**逐张量**设备同步：本模型 42 个参数 = 42 次 × ~0.25s）。

    下游真正需要的只有 `state_dict()` / `arch()` / `parameters()` 三样（`save_weights_json` 与
    `ppo_save` 的入参面）⇒ 给一个视图就够，**源模块一个字节都不动**（也就没有那条会炸的赋值）。
    继承 `Module` 只为让「写权重的入参是 Module」这条既有契约继续成立（零 `cast`/`Any`）。
    """

    def __init__(self, module: torch.nn.Module) -> None:
        super().__init__()
        self._src = module
        #: 一次批量 D2H（`to_cpu_batch`）；之后所有下游读的都是它。
        t0 = time.monotonic()
        sd = module.state_dict()
        self._sd = _to_cpu_state(sd)
        #: **参数**名（不含 buffer）：`parameters()` 只按它从 CPU 副本里挑。绝不能把源模块的
        #: XLA 参数交出去——`save_weights_json` 会 for 一遍算 `num_params`，而 XLA 张量上的
        #: `.numel()` 是一次**设备查询**（2026-10-30 现场：42 个 ⇒ 该段吃掉 33s，且时快时慢）。
        self._param_names = tuple(n for n, _ in module.named_parameters())
        _log_if_slow("权重取回", t0, len(sd))

    def state_dict(self, *args, **kwargs):
        """已物化的 CPU 副本（`*args/**kwargs` 只为签名兼容：`ppo_save` 会无参调用）。"""
        return self._sd

    def arch(self):
        """架构元信息（源模块没有就给空 dict——`save_weights_json` 的既有兜底口径）。"""
        return getattr(self._src, "arch", dict)()

    def parameters(self, recurse: bool = True):
        """CPU 副本里的**参数**（不是源模块的 XLA 参数）——见 `_param_names` 上的注释。"""
        return iter([self._sd[n] for n in self._param_names])


def _to_cpu_state(obj):
    """state_dict（可嵌套）→ 张量全部物化到 CPU 的副本，容器类型保持不变。

    CPU/CUDA 上 .detach().cpu() 是 no-op（同一 storage）⇒ torch.save 输出不变；
    XLA 上把 XLATensor 拉回主机，避免 pickle 设备张量导致跨机还原失败。
    容器类型必须保留（state_dict 是 OrderedDict，改成 dict 会改变 pickle 字节）。

    两遍走（2026-10-29）：先收集全部叶子、**一次**批量取回，再按原容器重建 ——
    逐张量递归时每个叶子各付一次设备同步，Adam 状态（126 个张量）就是 126 次。
    """
    leaves: list = []

    def _collect(o):
        if isinstance(o, dict):
            for v in o.values():
                _collect(v)
        elif isinstance(o, (list, tuple)):
            for v in o:
                _collect(v)
        elif torch.is_tensor(o):
            leaves.append(o)

    _collect(obj)
    if not leaves:
        return obj
    cpus = iter(to_cpu_batch(leaves))

    def _build(o):
        if isinstance(o, dict):
            out = o.__class__()
            for k, v in o.items():
                out[k] = _build(v)
            return out
        if isinstance(o, (list, tuple)):
            return o.__class__(_build(v) for v in o)
        if torch.is_tensor(o):
            return next(cpus)
        return o

    return _build(obj)


def _save_buffered(path: str, obj) -> None:
    """`torch.save` 走**1MB 缓冲**的文件句柄。

    2026-10-30 真机：这台机器**每次 write syscall ~100ms**（dd 32×1MiB = 3.13s ⇒ 98ms/次），
    而 `torch.save` 是「一个 tensor 一个 zip 成员」地写 ⇒ model 42 + opt 126 次小写。
    同一个实现 + 同一个文件，只把缓冲从 8KB 提到 1MB（字节语义不变：仍是 torch zip 格式）。
    """
    with open(path, "wb", buffering=1 << 20) as f:
        torch.save(obj, f)


def densify_opt_state(opt) -> int:
    """给**还没有 Adam 状态**的参数补零节点（返回新增数）。

    为什么（2026-11-28 hier-option-3 it2 现场）：`warmup_iters=1` 的 it1 只训 value 头，
    Adam 对策略参数没建 state ⇒ 落盘的 `opt.pt` 只有 `state.46/47`；it2 第一次训全参数时
    `opt delta` 的基准缺 `state.0.step` 被 `pack_opt_delta` 判成结构不一致，连败 5 次停课。
    零节点（step=0 / exp_avg=0 / exp_avg_sq=0）与「Adam 首次见梯度时懒建」语义等价，
    补进 checkpoint 让基准稠密。
    """
    created = 0
    for group in opt.param_groups:
        for p in group["params"]:
            if p in opt.state:
                continue
            opt.state[p] = {
                "step": torch.zeros((), dtype=torch.float32),
                "exp_avg": torch.zeros_like(p),
                "exp_avg_sq": torch.zeros_like(p),
            }
            created += 1
    return created


def ppo_save(ckpt_path: str, model, opt, epochs_done: int, rng: PPORng) -> None:
    """epoch 粒度 checkpoint：model+optimizer 状态 + 已完成 epoch 数 + 三条随机流的状态。

    恢复粒度 = 一个 epoch（从最近 checkpoint 续，重跑该 epoch 的梯度步，秒级）。
    RNG 存的是**每条流的 `bit_generator.state`**（§P1-7）：全局 MT19937 状态不再参与续跑。"""
    os.makedirs(ckpt_path, exist_ok=True)
    densify_opt_state(opt)
    t0 = time.monotonic()
    model_cpu = _to_cpu_state(model.state_dict())
    _log_if_slow("权重取回(ckpt)", t0)
    t0 = time.monotonic()
    opt_sd = opt.state_dict()
    n_opt = sum(1 for v in opt_sd.get("state", {}).values() for x in v.values() if torch.is_tensor(x))
    opt_cpu = _to_cpu_state(opt_sd)
    _log_if_slow("opt 状态取回", t0, n_opt)
    _save_buffered(os.path.join(ckpt_path, "model.pt"), model_cpu)
    t0 = time.monotonic()
    _save_buffered(os.path.join(ckpt_path, "opt.pt"), opt_cpu)
    _log_if_slow("opt torch.save", t0)
    with open(os.path.join(ckpt_path, "state.json"), "w", encoding="utf-8") as f:
        json.dump({"epochs_done": epochs_done, "rng_streams": rng.state()}, f)


def ppo_load(ckpt_path: str | None, model, opt, rng: PPORng) -> int:
    """返回已完成 epoch 数（0=无 checkpoint / 无法加载）。加载 model/opt + 恢复三条随机流。"""
    if not ckpt_path:
        return 0
    sp = os.path.join(ckpt_path, "state.json")
    mp = os.path.join(ckpt_path, "model.pt")
    op = os.path.join(ckpt_path, "opt.pt")
    if not all(os.path.exists(p) for p in (sp, mp, op)):
        return 0
    with open(sp, encoding="utf-8") as f:
        st = json.load(f)
    model.load_state_dict(torch.load(mp, map_location="cpu", weights_only=True))
    opt.load_state_dict(torch.load(op, map_location="cpu", weights_only=True))
    if not rng.restore(st.get("rng_streams")):
        # 旧 ckpt（全局 MT19937 时代）没有这一段：模型/优化器照常接着用，但**这一段的
        # minibatch 顺序与崩溃前不同** —— 响亮说清楚，而不是假装「精确续跑」。
        log(
            "[ppo] WARN 旧 checkpoint 无 rng_streams（全局 MT19937 时代产物）—— "
            "随机流从种子重建：本段顺序与崩溃前不同，权重/动量照常接着用"
        )
    return int(st.get("epochs_done", 0))


# ---- RolloutBackend 契约镜像 ----
# `worker/backend.py::RolloutBackend` 的成员名是 `_ppo_save` / `_ppo_load`（`trainer/stream.py`
# 按这个名取）。公开名是正典，私有名只是留在命名空间里的同一对象——名字是契约，位置不是。
_ppo_save = ppo_save
_ppo_load = ppo_load
