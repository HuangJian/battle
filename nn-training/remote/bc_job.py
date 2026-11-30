"""remote/bc_job.py — worker 的 **BC 作业**（S4 第六步之二，2026-09-23）。

从 `remote/worker.py` 整簇搬出来的「云端 BC job 怎么跑」：`_run_bc_job`（D14 语料血缘校验 →
resume 接续 → `train/bc.py::train` → 每 epoch 回传 → 结果自查/落盘）+ 它的一圈助手：
`_bc_fetch_resume` / `_bc_local_resume_dir` / `_bc_store_local_resume` / `_bc_load_local_resume`
（hub 优先、本地兜底的断点续训）+ `_bc_post_epoch` + `_bc_device`（设备透传与响亮拒绝）+
`normalize_ppo_device`（`auto` 兜底归一化，PPO 分支也用）+ `resolve_bc_seed`（课程种子优先）。

## 依赖方向

`bc_job → {http, job_fs}`（都向下，DAG）：`_bc_fetch_resume` / `_bc_post_epoch` / `_run_bc_job`
经 `remote.http._request` 收发；`_run_bc_job` 用 `remote.job_fs._persist_result` 落盘。
**不** import `remote.worker`（`worker` 用自别名转发回来）。torch 与 `train/bc.py` 仍是
**函数内延迟 import**（本模块顶层零 torch，与 worker 同规）。

## 注入点

后端可用性探针收成公开端口 `BACKENDS`（`BackendProbes.module_available`）；测试用
`dataclasses.replace` 换整个 frozen 端口，不 patch 私有探针。其余 `_bc_*` 调用面不变。
唯一与传输层有关的接缝是 `_request` 本身，而它已在 `remote.http`（第五步）。

## 为什么 `d14_corpus_match` 在本模块也有一份

worker 侧那份是 `common.protocol.d14_corpus_match` 的**转发别名**（`run_job` 仍在用，不动）；
本模块按同样口径从 `common.protocol` 取一次。两者是**同一个函数对象**的独立绑定，不是状态。
"""

from __future__ import annotations

import importlib.util
import json
import os
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from common.logutil import tag_logger
from common.ports import PortPair, WirePort
from common.protocol import (
    ProtocolError,
    RetryableError,
    d14_corpus_match,
    decode_weights_json,
    encode_weights_json,
    job_seed,
    validate_result,
)
from remote.http import WireRequest, _request
from remote.job_fs import _persist_result
from remote.job_spec import BcJobSpec

#: 行日志：格式/时间戳只走 `common/logutil`（`[HH:MM:SS] [tag] msg`）。
_log = tag_logger("worker", lambda: time)

#: 出站线路端口（P0-8，2026-11-28）：只发请求、不写 job 行 ⇒ `add` 用缺省的 `_noop`。
#: BC 链没有传输账要记（epoch/resume 两个小包），所以这里**不**接 `wire._wire_add`。
WIRE: WirePort = PortPair(request=_request)

#: 「这一发 BC 传输没成」的真失败形态 —— `_request` 的路面就这三类：urllib 的
#: `URLError`/`HTTPError` 与 socket 面都是 `OSError`；体半途断/首块太慢是 `RetryableError`；
#: 响应体不像话是 `ProtocolError`（ValueError 子类，重试耗尽后上层拿到的又是
#: `RetryableError`）。**编程错不在集里**：`AttributeError`/`TypeError` 是读响应姿势坏了，
#: 不该被记成「网络不通」→ 白重试三轮再把有一半信息的失败当成瞬时失败。
_BC_HTTP_ERRORS = (OSError, RetryableError, ProtocolError)

__all__ = [
    "BACKENDS",
    "BC_EPOCH_BACKLOG_MAX",
    "PPO_BACKENDS",
    "_bc_backlog_add",
    "_bc_backlog_replay",
    "_bc_device",
    "_bc_fetch_resume",
    "_bc_load_local_resume",
    "_bc_local_resume_dir",
    "_bc_post_epoch",
    "_bc_store_local_resume",
    "_run_bc_job",
    "normalize_ppo_device",
    "paddle_cuda_available",
    "resolve_bc_seed",
    "resolve_ppo_backend",
]


def _bc_fetch_resume(
    base_url: str,
    token: str,
    jid: str,
    *,
    log=_log,
) -> tuple[int, bytes] | None:
    """GET /jobs/{id}/resume → (epoch, weights_bytes) | None（404 = 全新训练）。

    网络错误/5xx → RetryableError（release 后重领再查——resume 未知就开训可能
    白扔已有进度，一致性优先）；4xx 其它 = 确定性拒收。"""
    last = ""
    for attempt in range(1, 4):
        try:
            status, body = WIRE.request(
                WireRequest(base_url, token, f"/jobs/{jid}/resume", timeout=30.0)
            )
        except _BC_HTTP_ERRORS as e:
            status, body = None, repr(e).encode()
        if status == 200:
            try:
                d = json.loads(body.decode("utf-8"))
                return int(d["epoch"]), decode_weights_json(str(d["weights"]))
            except (ValueError, KeyError, TypeError) as e:
                raise ProtocolError(f"bc resume 体非法: {e}") from e
        if status == 404:
            return None
        last = (
            f"HTTP {status}" if status is not None else repr(body.decode("utf-8", "replace")[:120])
        )
        if attempt < 3:
            log(f"bc resume 查询瞬时失败({last})——退避重试 {attempt}/3")
            time.sleep(min(2**attempt, 8))
    raise RetryableError(f"bc resume 查询 3 次仍失败: {last}")


def _bc_local_resume_dir(work_dir: Path) -> Path:
    """worker 本地 resume 存储（push 模式无 hub 时的持久层；pull 模式作缓存）。
    ⚠ 独立于 job_dir——job_dir 被重领清场，resume 必须在它外面才能活过重领。"""
    d = Path(work_dir) / "bc-resume"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _bc_store_local_resume(work_dir: Path, jid: str, body: dict) -> None:
    """本地 resume 原子覆盖写 + 目录收敛（保留最近 2 个 job 的 resume）。"""
    import os as _os

    d = _bc_local_resume_dir(work_dir)
    tmp = d / f"{jid}.json.tmp"
    tmp.write_text(json.dumps(body, ensure_ascii=False), encoding="utf-8")
    _os.replace(tmp, d / f"{jid}.json")
    files = sorted(
        (f for f in d.glob("*.json") if not f.name.endswith(".tmp")),
        key=lambda f: f.stat().st_mtime,
        reverse=True,
    )
    for stale in files[2:]:
        try:
            stale.unlink()
        except OSError:
            pass


def _bc_load_local_resume(work_dir: Path, jid: str) -> tuple[int, bytes] | None:
    p = _bc_local_resume_dir(work_dir) / f"{jid}.json"
    if not p.exists():
        return None
    try:
        d = json.loads(p.read_text(encoding="utf-8"))
        return int(d["epoch"]), decode_weights_json(str(d["weights"]))
    except (OSError, ValueError, KeyError, TypeError) as e:
        _log(f"bc local resume 损坏（忽略，全新训练）: {e}")
        return None


#: 隧道 530 丢包后最多攒多少个 epoch body 等重放（2026-11-04）。
#: 每份带 ~0.7MB b64 权重（重放必须是**当初那一份**，hub 的 resume/幂等判据都读 epoch），
#: 8 份 ≈ 5MB：覆盖 ~15 分钟断网；超出的丢最老的并留日志（那几行账本会缺失）。
BC_EPOCH_BACKLOG_MAX = 8


def _bc_post_epoch(
    base_url: str,
    token: str,
    jid: str,
    body: dict,
    lease_token: str,
    *,
    log=_log,
) -> bool:
    """POST /jobs/{id}/epoch（每 epoch 权重+指标回传；租约校验在 hub 侧）。

    **返回 bool**（2026-11-04 补发链路）：False = 这一 epoch 没送到 hub，调用方要把它留在
    backlog 里等隧道恢复后重放。`HTTP 530` 是 cloudflared 抖动的常态——可重试不等于已送达。

    best-effort：2 次退避重试后仍失败只 WARN——resume 停在最后成功 epoch，
    绝不因回传失败打断训练。"""
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    last = ""
    for attempt in range(1, 3):
        try:
            status, resp = WIRE.request(
                WireRequest(
                    base_url,
                    token,
                    f"/jobs/{jid}/epoch",
                    timeout=60.0,
                    data=data,
                    method="POST",
                    headers={
                        "Content-Type": "application/json",
                        **({"X-Lease-Token": lease_token} if lease_token else {}),
                    },
                ),
            )
        except _BC_HTTP_ERRORS as e:
            status, resp = None, repr(e).encode()
        if status in (200, 201):
            return True
        last = (
            f"HTTP {status}" if status is not None else repr(resp.decode("utf-8", "replace")[:120])
        )
        if attempt < 2:
            time.sleep(2)
    log(f"WARN: epoch {body.get('epoch')} 回传失败({last})——resume 停留在上一成功 epoch")
    return False


def _bc_backlog_add(
    pending: list[dict],
    body: dict,
    *,
    cap: int = BC_EPOCH_BACKLOG_MAX,
    log=_log,
) -> None:
    """把一次失败的回传 body 记进 backlog（有界：超限丢最老的并留一行日志）。

    为什么存整份 body 而不是只存指标：重放走的是同一个 `POST /epoch`，hub 用 body 里的
    `epoch` 做幂等与「不倒回 resume」判据——换一份拼出来的 body 会把这两条判据变成猜。
    """
    pending.append(body)
    while len(pending) > cap:
        old = pending.pop(0)
        log(f"WARN: epoch 回传 backlog 已满（{cap}）——丢弃 ep{old.get('epoch')}（账本会缺这一行）")


def _bc_backlog_replay(
    base_url: str,
    token: str,
    jid: str,
    pending: list[dict],
    lease_token: str,
    *,
    log=_log,
) -> int:
    """按顺序重放 backlog；**遇到仍失败即停**（隧道还断着，接着捶只会拖慢训练）。

    返回仍待补发的行数（0 = 全部送达）。hub 侧按 epoch 幂等，所以重放到一个「其实已经落盘、
    只是当初响应丢了」的 epoch 上也不会写出第二行。
    """
    while pending:
        if not _bc_post_epoch(base_url, token, jid, pending[0], lease_token, log=log):
            return len(pending)
        pending.pop(0)
    return 0


def _bc_device(dev_str: str) -> str:
    """BC 任务的设备透传（2026-09-13 多卡：train/bc.py 自带 cuda-dp 语义与
    单卡/无卡响亮退化——worker 不再代为砍成单卡）。

    ★ 2026-11-13：tpu / xla 也透传 —— BC 训练核接了 XLA 路径（`worker/train/bc.py`
    用 `worker/ppo/np_core` 的 `optimizer_step` / `xla_mark_step` / 批量 D2H，与 PPO
    同一套助手）。非 TPU 的 XLA 后端由训练核按指纹拒跑，不在这一层猜。
    """
    return str(dev_str).strip().lower() or "cpu"


def normalize_job_device(
    device: object, backend: str, *, paddle_probe: Callable[[], bool] | None = None
) -> str:
    """作业设备归一化（PPO / BC 共用；`auto` 按**后端**解析成具体设备）。

    ★ 2026-11-13（TPU 云机现场）：这两行原本内联在 `remote/worker.py::run_job` 里，
    只有 worker 自己能做归一化；而离线引导的 BC 腿（`remote/offline_boot.py::_run_bc_once`）
    在调用 `worker_loop` **之前**就把 `CFG.device`（缺省 `"auto"`）原样传了下去 ⇒ worker
    打一行「--device 'auto' 未经解析，worker 兜底为 cpu」。那不只是噪声：它意味着
    「谁负责解析」这件事在两条腿上各写了一半。现在归一化的**唯一实现**在这里，
    worker 与引导层都调它。

    `backend="paddle"` 且 `auto` 时问的是 **paddle** 的 CUDA（AI Studio 镜像没装 torch，
    `normalize_ppo_device` 会把它判成 cpu，慢两个数量级）；其余走 `normalize_ppo_device`
    （`auto` → 有 CUDA 用 `cuda`，否则 `cpu`；**绝不**自动升 `cuda-dp`）。

    `paddle_probe` 是**探针注入口**：worker 传自己模块里的那个名字（`test_ppo_backend_switch`
    按它打桩），缺省用本模块的 `paddle_cuda_available`。
    """
    raw = str(device or "cpu").strip().lower()
    if backend == "paddle" and raw == "auto":
        probe = paddle_probe or paddle_cuda_available
        return "cuda" if probe() else "cpu"
    return normalize_ppo_device(raw)


def normalize_ppo_device(device: object, *, cuda_available: bool | None = None) -> str:
    """把 PPO 的 ``--device`` 归一化成 torch 认得的字符串；``auto`` 在此兜底解析。

    为什么需要（2026-09-15 Colab push-first 事故）：push-first 引导在
    `notebook_runtime.resolve_device()` 解析设备**之前**就把 worker spawn 起来了
    （cell 与 `push_bootstrap.run_push_first` 都只做 `device_resolved or device` 兜底），
    于是字面量 ``"auto"`` 被一路送到 `torch.device("auto")`，整轮 job 报
    ``Expected one of cpu, cuda, ... device type at start of device string: auto``。

    兜底规则：``auto`` → 有 CUDA 用 ``cuda``（**单卡**），否则 ``cpu``。
    **刻意不自动升 ``cuda-dp``**：DataParallel 会改变梯度归约顺序，是"新开一条实验臂"
    的开关而非透明加速（见 `run_job` 多卡段注释，以及 `notebook_runtime.resolve_device`
    的「显式 cuda 绝不悄悄升级」纪律）。要多卡必须显式 ``--device cuda-dp``。
    """
    s = str(device or "cpu").strip().lower()
    if s != "auto":
        return s
    if cuda_available is None:
        try:
            import torch

            cuda_available = bool(torch.cuda.is_available())
        except Exception:  # torch 缺失 / 驱动异常 → 按无 CUDA 处理
            cuda_available = False
    return "cuda" if cuda_available else "cpu"


#: 训练后端的取值域（`--backend`）。**这是节点本地的能力开关**：不进 manifest、不上报 hub ——
#: 用户口径 2026-10-27 ②「hub 不需要知道 worker 运行在 torch 或 paddle」。
PPO_BACKENDS = ("auto", "torch", "paddle")
#: ★ 2026-10-27（评审）：**没有** env 通道。曾经那个 `NN_PPO_BACKEND` 撞上 2026-09-21
#: 事故后立的守卫（`tests/worker/test_single_ppo_path.py`：训练落点/方式不许是「没人传也
#: 生效」的隐形开关）。守卫的**行为**判据现在钉两件事：① 载荷是显式参数（`--backend` →
#: `worker_loop` → `run_one_round` → `run_job`，与 `--device`/`--epoch-mult` 同一条路，
#: 热替换重放 `sys.argv[1:]` ⇒ 重拉后照样成立）；② 光设一个同名环境变量什么都不改。


def _module_available(name: str) -> bool:
    """本机能不能 import 这个顶层模块（**不真 import**：paddle/torch 的 import 都很贵）。"""
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):  # 父包缺失 / name 非法 —— 都按「没有」处理
        return False


@dataclass(frozen=True)
class BackendProbes:
    module_available: Callable[[str], bool] = _module_available


BACKENDS = BackendProbes()


def resolve_ppo_backend(requested: str) -> str:
    """`--backend` → 实际训练后端（`"torch"` / `"paddle"`）。

    `auto` = 看本机装了什么，**torch 优先**：混合机（两个框架都有）保持今天的行为不变，
    只有纯 Paddle 机（AI Studio 训练任务）才落到 paddle。两个都没有时返回 torch ——
    让 `import torch` 在训练核里响亮失败，不在这里猜一个更听不懂的替代品。

    显式值原样返回（**不**做可用性兜底）：想要 paddle 却装不上，就该在那台机器上报错，
    而不是悄悄换回 torch 跑出一份看起来一样的产物。
    """
    req = str(requested or "auto").strip().lower()
    if req not in PPO_BACKENDS:
        raise ProtocolError(f"未知 PPO backend={requested!r}（只认 {'/'.join(PPO_BACKENDS)}）")
    if req != "auto":
        return req
    if BACKENDS.module_available("torch"):
        return "torch"
    if BACKENDS.module_available("paddle"):
        return "paddle"
    return "torch"


def paddle_cuda_available() -> bool:
    """本机 Paddle 能不能用 GPU（编译带 CUDA **且** 看得见卡）。

    存在的理由：`normalize_ppo_device` 的 `auto` 问的是 **torch**（Paddle-only 机器上恒
    False）⇒ 不先问这一下，AI Studio 的 GPU 任务会被静默判成 `cpu`（慢两个数量级，
    日志上一切正常）。异常一律按 False（CPU 机/驱动异常都只是「没有 GPU」）。
    """
    try:
        # ccache 探测提示是 import paddle 期的噪声（见 remote/paddle_env.py）。
        from remote import paddle_env

        paddle_env.silence_import_warnings()
        import paddle

        return bool(paddle.is_compiled_with_cuda()) and int(paddle.device.cuda.device_count()) > 0
    except Exception:
        return False


def bc_init_resume_path(job_dir: str | Path, resume_epoch: int) -> str | None:
    """warm-start 起点（课程 `train.init_from`，经 payload `init_weights.json` 落盘）。

    仅续跑为空（`resume_epoch == 0`）时生效——进行中的续跑归续跑权重所有，不重定起点；
    优化器/LR 全新（`train/bc.py` 的 `--resume` 语义：只装权重）。文件缺席（旧 job/
    从随机起）⇒ None，行为逐字节不变。
    """
    if int(resume_epoch) != 0:
        return None
    cand = Path(job_dir) / "init_weights.json"
    return str(cand) if cand.is_file() else None


def resolve_bc_seed(manifest: dict) -> tuple[int, str]:
    """BC job 训练种子 → (seed, 来源标签)。

    2026-09-14：`manifest["train_seed"]`（来自课程 `train.seed`，run_bc 经 extra 注入）
    **优先**——R1（v2 vs v3 obs 对照）必须两臂同 seed 才能得到同一 val 划分
    （`train/bc.py` 用 seed 做 `make_loaders` 的切分），否则 best_val_loss 不可比；
    同时让同课程云端重跑可复现。
    缺省（旧 job 无该键）回退 per-job 确定性种子（D5：同一 job 重发 chunk 逐字节一致
    —— 但它含 runId，而 runId 每轮启动都变 ⇒ 复现性只限同一 job 的重发）。

    键名刻意不用 `seed`：manifest 里 `seed` 已有历史口径（hex per-job 种子占位，
    见 e2e/test_bc_epoch_e2e.py 的 fixture，以及 common.distribution 的 stage/seed 语义）。
    """
    explicit = manifest.get("train_seed")
    if explicit is None:
        seed_hex = job_seed(manifest["runId"], int(manifest["it"]), manifest["init_weights_fp"])
        return int(seed_hex[:8], 16), "per-job"
    return int(explicit), "course"


def _check_corpus_lineage(manifest: dict, shard_dirs: list[Path]) -> None:
    """D14 语料血缘：与 PPO 同规（BC shard manifest 同样携带 course_fp/corpus_fp）。

    自 `_run_bc_job` 原样搬出：fixed 源是课程显式声明的「原样使用现成语料」，
    跳过血缘门；其余逐 shard 拒收。
    """
    if manifest.get("corpus_source") == "fixed":
        return
    _cfp = str(manifest["course_fp"])
    _corpus = str(manifest.get("corpus_fp", "") or "")
    for _sd in shard_dirs:
        try:
            with open(os.path.join(_sd, "manifest.json"), encoding="utf-8") as _f:
                _sm = json.load(_f)
        except (OSError, ValueError) as _e:
            raise ProtocolError(f"D14 course_fp: 读 shard manifest 失败 {_sd}: {_e}") from _e
        if not d14_corpus_match(_cfp, _corpus, _sm):
            raise ProtocolError(
                f"D14 corpus_fp 不匹配：job={_corpus[:12] or _cfp[:12]}… "
                f"shard={str(_sm.get('corpus_fp') or _sm.get('course_fp'))[:12]}… "
                f"（{_sd}）——跨课程语料混入，拒收"
            )


def _run_bc_echo(jid: str, manifest: dict, job_dir: Path, log) -> dict:
    """`--echo` 冒烟回显：不拉 torch 不训练——占位权重 + smoke 标记（自调用点搬出）。"""
    result = {
        "job_id": jid,
        "data_fp": manifest["data_fp"],
        "init_weights_fp": manifest["init_weights_fp"],
        "weights_json": encode_weights_json(b'{"smoke-placeholder":true}'),
        "opt_tar_b64": "",
        "metrics": {
            "epochs": 0,
            "train_samples": 0,
            "val_samples": 0,
            "best_val_loss": 0.0,
        },
        "commit_echo": manifest["commit"],
        "bc_sec": 0.0,
        "smoke": True,
    }
    validate_result(result, manifest, commit_echo_must_match=False)
    _persist_result(job_dir.parent, jid, result)
    log(f"job {jid}: ECHO (bc smoke) — 占位权重回传（未跑 BC）")
    return result


def _load_bc_trainer(backend: str, torch_threads: int):
    """延迟 import 训练器（B7 同款；本模块顶层零 torch/paddle）→ (train, save_weights_json)。"""
    save_weights_json: Any
    if backend == "paddle":
        # `paddle.io` / numpy 在 import 期建线程池——线程旋钮必须早于它们。
        from remote import paddle_env

        paddle_env.apply_thread_env(torch_threads)
        paddle_env.silence_import_warnings()
        from worker.models.student_paddle import save_weights_json as _paddle_save_weights
        from worker.train.bc_paddle import train as bc_train

        save_weights_json = _paddle_save_weights
    else:
        import torch

        if torch_threads > 0:
            torch.set_num_threads(torch_threads)
        from worker.data.weights_io import save_weights_json as _torch_save_weights
        from worker.train.bc import train as bc_train

        save_weights_json = _torch_save_weights
    return bc_train, save_weights_json



@dataclass(frozen=True, kw_only=True)
class BcNamespaceSpec:
    """`_bc_train_namespace` 的旋钮袋（P0-3：8 参 → 一个对象）。

    失效面：`total_epochs` 与 `resume_epoch` 相邻（总数 vs 已跑）——互换后 `epochs` 变负，
    训练器当场退化成「零轮」；`manifest` 与 `out_path` 相邻——互换后 `data_dir` 指向输出文件。
    """

    manifest: dict
    out_path: Path
    total_epochs: int
    resume_epoch: int
    seed_int: int
    dev: object
    jid: str
    on_epoch: Callable[..., None]

def _bc_train_namespace(spec: BcNamespaceSpec):
    """构建 `train/bc*.py` 的 argv 命名空间（自 `_run_bc_job` 原样搬出）。"""

    manifest, out_path = spec.manifest, spec.out_path
    total_epochs, resume_epoch = spec.total_epochs, spec.resume_epoch
    seed_int, dev, jid = spec.seed_int, spec.dev, spec.jid
    on_epoch = spec.on_epoch
    from types import SimpleNamespace

    job_dir = out_path.parent
    return SimpleNamespace(
        data_dir=str(job_dir),
        arch=str(manifest["arch"]),
        out=str(out_path),
        notes=f"bc-job {jid} course={manifest.get('course_name', '')}",
        resume=None,
        epoch_offset=0,
        ckpt_every=0,  # 云端持久化走 on_epoch 回传（job_dir 重领即清场，盘上 ckpt 无意义）
        checkpoint=None,
        epochs=total_epochs - resume_epoch,
        batch=int(manifest["mb"]),
        lr=float(manifest["lr"]),
        val_split=float(manifest.get("val_split", 0.1)),
        mirror_p=float(manifest.get("mirror_p", 0.5)),
        seed=seed_int,
        num_workers=0,
        device=dev,
        value_coef=float(manifest.get("value_coef", 0.0) or 0.0),
        # C9 value-only：旧 job 无此键 ⇒ 1.0（历史 BC 行为逐字节不变）
        policy_coef=float(manifest.get("policy_coef", 1.0)),
        # P2-B（2026-11-08）：可训参数范围；旧 job 无此键 ⇒ all（逐字节不变）
        train_heads=str(manifest.get("train_heads", "all")),
        # fire 头正例权重（2026-09-14）：'auto' 或数字；旧 job 无此键 → 0.0
        # （关闭 = 历史语义，重放旧 job 行为不变）。
        fire_pos_weight=manifest.get("fire_pos_weight", 0.0),
        # B2：v6 class weight 强度；旧 job 无此键 ⇒ 1.0（历史行为，逐字节不变）
        weight_exponent=float(manifest.get("weight_exponent", 1.0)),
        # B3：早停；旧 job 无此键 ⇒ 0 = 关（跑满 epochs，逐字节不变）
        patience=int(manifest.get("patience", 0) or 0),
        # v6 三头（2026-11-04）：旧 job 无此键 ⇒ False = legacy 5/2 两头（逐字节不变）
        action_v6=bool(manifest.get("action_v6", False)),
        policy_extra=bool(manifest.get("policy_extra", False)),
        on_epoch=on_epoch,
    )


@dataclass(frozen=True)
class _BcPlan:
    """dispatch 段的只读装配：run / settle 两段只读它（回传 backlog 也挂在这里）。"""

    jid: str
    manifest: dict
    job_dir: Path
    out_path: Path
    backend: str
    dev: str
    total_epochs: int
    resume_epoch: int
    resume_weights: bytes
    seed_int: int
    seed_src: str
    pending: list[dict]
    t0: float


def _bc_dispatch(spec: BcJobSpec, t0: float) -> _BcPlan:
    """dispatch 段：种子/设备 → 续跑起点（hub 优先、本地兜底）→ 回传 backlog。

    调用方必须先 `_load_bc_trainer`：paddle 的线程环境旋钮要早于任何 paddle import，
    而 `check_device` 就可能是第一个（顺序与拆分前一致）。
    """
    jid, manifest, job_dir = spec.jid, spec.manifest, spec.job_dir
    log = spec.log or _log
    # 训练种子（2026-09-14 修正）：课程/调用方指定优先 —— 见 resolve_bc_seed。
    seed_int, seed_src = resolve_bc_seed(manifest)
    dev = _bc_device(spec.device)
    if spec.backend == "paddle":
        # Paddle 没有 XLA/DataParallel/MPS 路径：在开跑前响亮拒绝 torch 专属实验臂。
        from remote.paddle_env import check_device

        dev = check_device(jid, dev)
    total_epochs = int(manifest["epochs"])

    # ---- resume 接续：hub 优先（跨会话/跨 worker 持久），本地 bc-resume/ 兜底 ----
    resume: tuple[int, bytes] | None = None
    if spec.base_url:
        resume = _bc_fetch_resume(spec.base_url, spec.token, jid, log=log)
    if resume is None:
        resume = _bc_load_local_resume(job_dir.parent, jid)
    resume_epoch, resume_weights = resume if resume else (0, b"")
    if resume_epoch:
        log(f"job {jid}: resume 接续——从 epoch {resume_epoch} 继续（共 {total_epochs}）")

    # 隧道 530 丢包（2026-11-04）：一次回传失败 = 这一 epoch 的指标行永久缺失（hub 只留最新
    # resume，训练侧轮询也永远看不到它）。失败的那一份 body 留在 backlog，下一次回传成功后
    # 重放 `POST /jobs/{id}/epoch`——hub 按 epoch 幂等，迟到的旧 epoch 只补行、不倒回 resume。
    return _BcPlan(
        jid=jid,
        manifest=manifest,
        job_dir=job_dir,
        out_path=job_dir / "bc-weights.json",
        backend=spec.backend,
        dev=dev,
        total_epochs=total_epochs,
        resume_epoch=resume_epoch,
        resume_weights=resume_weights,
        seed_int=seed_int,
        seed_src=seed_src,
        pending=[],
        t0=t0,
    )


def _bc_epoch_reporter(plan: _BcPlan, spec: BcJobSpec, save_weights_json):
    """构建每 epoch 回传回调：本地原子覆盖 + hub POST（均 best-effort——失败只 WARN，
    resume 停在最后一次成功回传的 epoch，下个 epoch 重试 + 补发 backlog）。"""
    log = spec.log or _log
    jid, job_dir = plan.jid, plan.job_dir

    def _on_epoch(gepoch: int, raw_model: Any, m: dict) -> None:
        tmp = job_dir / "bc-epoch-tmp.json"
        save_weights_json(raw_model, str(tmp), extra_meta={"epoch": gepoch, "ckpt": True})
        body = {
            "epoch": int(gepoch),
            "weights": encode_weights_json(tmp.read_bytes()),
            "metrics": dict(m),
        }
        try:
            tmp.unlink()
        except OSError:
            pass
        _bc_store_local_resume(job_dir.parent, jid, body)
        if not spec.base_url:
            return
        if not _bc_post_epoch(spec.base_url, spec.token, jid, body, spec.lease_token, log=log):
            _bc_backlog_add(plan.pending, body, log=log)
            return
        if not plan.pending:
            return
        n = len(plan.pending)
        left = _bc_backlog_replay(
            spec.base_url, spec.token, jid, plan.pending, spec.lease_token, log=log
        )
        if left:
            log(f"WARN: job {jid}: 仍 {left} 行 epoch 指标补发失败——留到下个 epoch")
        else:
            log(f"job {jid}: {n} 行漏传的 epoch 指标已补发入账")

    return _on_epoch


def _bc_run(plan: _BcPlan, spec: BcJobSpec, bc_train, save_weights_json) -> tuple[dict, bytes]:
    """run 段：续跑已满 ⇒ 零重训；否则装 argv → 训练 → 收尾补发 backlog → (metrics, 权重字节)。"""
    log = spec.log or _log
    resume_epoch, total_epochs = plan.resume_epoch, plan.total_epochs
    if resume_epoch >= total_epochs > 0:
        # 上轮已完成全部 epoch、只差最终回传（epoch POST 成功但 result 丢失）：
        # resume 权重即终态——零重训直接产出。
        log(f"job {plan.jid}: resume 已达 {resume_epoch}/{total_epochs} —— 零重训直接回传终态")
        result_metrics: dict[str, Any] = {
            "epochs": total_epochs,
            "train_samples": 0,
            "val_samples": 0,
            "best_val_loss": 0.0,
            "delivered_epoch": int(resume_epoch),
            "resumed_complete": True,
        }
        return result_metrics, plan.resume_weights

    ns = _bc_train_namespace(
        BcNamespaceSpec(
        manifest=plan.manifest,
        out_path=plan.out_path,
        total_epochs=total_epochs,
        resume_epoch=resume_epoch,
        seed_int=plan.seed_int,
        dev=plan.dev,
        jid=plan.jid,
        on_epoch=_bc_epoch_reporter(plan, spec, save_weights_json),
    ))
    if resume_epoch:
        resume_in = plan.job_dir / "bc-resume-in.json"
        resume_in.write_bytes(plan.resume_weights)
        ns.resume = str(resume_in)
        ns.epoch_offset = resume_epoch
    else:
        init_resume = bc_init_resume_path(plan.job_dir, resume_epoch)
        if init_resume is not None:
            ns.resume = init_resume
            log(f"job {plan.jid}: warm start——init_weights.json 作起点，优化器/LR 全新")
    log(
        f"job {plan.jid}: BC start backend={plan.backend} arch={ns.arch} epochs={ns.epochs} "
        f"batch={ns.batch} lr={ns.lr} device={plan.dev} seed={plan.seed_int}({plan.seed_src}) "
        f"shards={len(spec.shard_dirs)}" + (f" resume@{resume_epoch}" if resume_epoch else "")
        )
    metrics = bc_train(ns)
    # 收尾补发：最后一个 epoch 的回传也可能吃 530——训练一结束就没有「下一个 epoch」
    # 来带它了，必须在这里再试一次（失败则留日志：那几行账本就是缺的）。
    if spec.base_url and plan.pending:
        n = len(plan.pending)
        left = _bc_backlog_replay(
            spec.base_url, spec.token, plan.jid, plan.pending, spec.lease_token, log=log
        )
        log(
            f"job {plan.jid}: 收尾补发 epoch 指标 {n} 行"
            + ("" if not left else f"——仍缺 {left} 行（隧道仍不可达）")
        )
    hist = metrics.get("history", {})
    sizes = metrics.get("sizes", {})
    result_metrics = {
        "epochs": total_epochs,
        "train_samples": int(sizes.get("train", 0) or 0),
        "val_samples": int(sizes.get("val", 0) or 0),
        "best_val_loss": float(metrics.get("best_val_loss", 0.0) or 0.0),
        # B1：交付权重来自 best val 的那一 epoch，不是 history[-1]（ep80）。
        "delivered_epoch": int(metrics.get("delivered_epoch", 0) or 0),
        # B3：早停后实际跑完的 epoch 数（`epochs` 仍是课程声明的上限）。
        "epochs_completed": int(metrics.get("epochs_completed", total_epochs) or total_epochs),
        "early_stopped": bool(metrics.get("early_stopped", False)),
        "move_acc": float(hist.get("move_acc", [0.0])[-1]) if hist.get("move_acc") else 0.0,
        "fire_acc": float(hist.get("fire_acc", [0.0])[-1]) if hist.get("fire_acc") else 0.0,
        "params": int(metrics.get("params", 0) or 0),
    }
    if resume_epoch:
        result_metrics["resumed_from"] = resume_epoch
    return result_metrics, Path(str(metrics["out"])).read_bytes()


def _bc_settle(plan: _BcPlan, result_metrics: dict, wj_bytes: bytes) -> dict:
    """settle 段：拼结果体 → 自查 → 落盘。"""
    result = {
        "job_id": plan.jid,
        "data_fp": plan.manifest["data_fp"],
        "init_weights_fp": plan.manifest["init_weights_fp"],
        "weights_json": encode_weights_json(wj_bytes),
        "opt_tar_b64": "",
        "metrics": result_metrics,
        "commit_echo": plan.manifest["commit"],
        "bc_sec": round(time.time() - plan.t0, 1),
    }
    validate_result(result, plan.manifest, commit_echo_must_match=False)  # 自查
    # _persist_result 落 work_dir/<jid>/_result.json —— job_dir.parent 即 run_job 语义
    # 里的 work_dir（pull 与 push 两条路径同构），重领同 job 的缓存复用才能读到。
    _persist_result(plan.job_dir.parent, plan.jid, result)
    return result


def _run_bc_job(spec: BcJobSpec) -> dict:
    """云端 BC job（plan/bc-cloud-integration.plan.md §3；每 epoch 回传 2026-09-13）：
    dispatch（D14 血缘 → 冒烟回显 → 种子/设备 → resume 起点）→ run（训练 + 每 epoch
    回传 + 收尾补发）→ settle（自查 + 落盘）。

    语料 = payload 解包出的 npy shard 目录（obs/scalars/actions/masks/conditions/
    returns + manifest），bc.py 的 scan_shards 对 job_dir 递归扫描即全部装载。

    入参 = 一个 `BcJobSpec`（P0-3 批 C：12 个关键字 → 一个对象；装配点在
    `remote/job_shell.bc_or_none`，spec 住 L1 的 `remote/job_spec`）。下面一次展开，
    函数体逐字不动。
    """
    # ---- D14 语料血缘：与 PPO 同规（BC shard manifest 同样携带 course_fp/corpus_fp）----
    # fixed 源是课程显式声明的「原样使用现成语料」：其 shard 可能来自别的课程版本，
    # 按本课指纹拒收会把整个功能变成死路；发布端因此写入 corpus_source=fixed，
    # 云端只对这一种显式来源跳过血缘门（其余仍逐 shard 拒收）。
    _check_corpus_lineage(spec.manifest, spec.shard_dirs)

    t0 = time.time()

    # ---- 冒烟回显（--echo，2026-09-05 同语义）：不拉 torch 不训练——占位 weights +
    # smoke 标记（消费方 run_bc 作废轮，不落盘不归档）。三重校验按构造必过。
    if spec.echo:
        return _run_bc_echo(spec.jid, spec.manifest, spec.job_dir, spec.log or _log)

    # ---- 延迟 import 训练器（B7 同款；本模块顶层零 torch/paddle）----
    bc_train, save_weights_json = _load_bc_trainer(spec.backend, spec.torch_threads)
    plan = _bc_dispatch(spec, t0)
    result_metrics, wj_bytes = _bc_run(plan, spec, bc_train, save_weights_json)
    return _bc_settle(plan, result_metrics, wj_bytes)
