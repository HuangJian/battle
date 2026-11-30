"""common/proc.py —— 子进程捕获 + 版本探测的**唯一入口**。

## 1. `run_capture`：显式 UTF-8 的捕获

裸 `subprocess.run(..., text=True)` 的解码编码由**启动期的 locale** 决定（zh-CN
Windows = cp936），而子进程吐的是 UTF-8 字节 ⇒ 解码在 `subprocess` 的 **reader 线程**
里抛 `UnicodeDecodeError`。后果远不止日志脏（`docs/nn/engineering.md` §19 实测）：

1. 父进程被 `Exception in thread ... _readerthread` traceback 刷屏（实测 65 次/100 局）；
2. **`captured stdout/stderr 直接丢成 None`**——异常死在读线程、`communicate` 不重抛
   ⇒ 失败路径的 `RuntimeError(f"rc={rc} ({stderr[-160:]})")` 只剩 rc，诊断全没，
   **响亮错误变哑巴**。

同族的第二个实例（§30 / `worker/iter_rollout`）：GBK 解码把中文输出读死。修法都是
同一条——显式 `encoding="utf-8", errors="replace"`。本模块把这句写**一次**，
调用点不再有机会漏。仓内曾同时有 13 处裸 `text=True`（其中 4 处是 git 调用，
现状安全但随时会踩），全量收敛到本函数。

⚠ **三者不能用本模块**（见 `common/__init__.py`「谁不能用本包」）：
`remote/tailscale_boot.py`、`remote/notebook_boot.py`、`remote/offline_boot.py`
——它们从 GitHub raw 单独拉取，拿不到 `common` 包；其自身的捕获必须**就地**写全
`encoding="utf-8", errors="replace"`。

## 2. `bun_version`：版本探测的两种历史口径

训练机侧（`trainer/batch_runner.py`、`trainer/eval_dispatch.py`、`trainer/dispatch.py`）要的是
「拿不到就 `?`」，节点侧（`worker/iter_rollout.py`）要的是「拿不到就空串」（自检行里空串 = 没装上）。
两种口径都合法，但**实现**只该有一份 ⇒ 这里收 `fallback` 参数；训练机侧直接用缺省 `?`，
节点侧保留自己的 1 参薄包装（它装进 `worker/iter_rollout.NodeExec`）。

训练机侧三个消费方（`trainer/{batch_runner,eval_dispatch,dispatch}.py`）读的是**端口**
`TOOLCHAIN.bun_version`（见下方 `Toolchain`）：测试替换模块的 `TOOLCHAIN`，不再是
`monkeypatch.setattr(mod, "bun_version", ...)` —— 后者把模块名变成了事实 API（§P0-8）。
"""

from __future__ import annotations

import subprocess
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from common.platform_utils import POPEN_NO_WINDOW

__all__ = ["POPEN_NO_WINDOW", "TOOLCHAIN", "Toolchain", "bun_version", "run_capture", "version_mm"]

#: `bun --version` 的缺省超时（历史口径：训练机侧 10s）。节点侧自检另传 30s。
_BUN_VERSION_TIMEOUT = 10.0



@dataclass(frozen=True, kw_only=True)
class CaptureSpec:
    """`run_capture` 的旋钮袋（P0-3：8 参 → 一个对象）。

    失效面：`input` 与 `env` 相邻（stdin 文本 vs 子进程环境）——互换后环境变成字符串、
    stdin 变成映射；`encoding` 与 `errors` 互换把 `replace` 当编码名。
    """

    cmd: Sequence[str]
    cwd: str | Path | None = None
    timeout: float | None = None
    stdin: str | bytes | None = None
    env: Mapping[str, str] | None = None
    check: bool = False
    encoding: str = "utf-8"
    errors: str = "replace"

def run_capture(spec: CaptureSpec) -> subprocess.CompletedProcess[str]:
    """`subprocess.run(capture_output=True, text=True)` 的 UTF-8 封装（见模块 docstring）。

    与裸调用的差异**只有**三处，且都是修 bug：
      * `capture_output=True` 恒定（本来每个调用点都这么写）；
      * `text=True` 恒定，且**总是**显式带 `encoding` / `errors`；
      * 自动带上 `common.platform_utils.POPEN_NO_WINDOW`（Windows 下不弹黑窗抢焦点）。

    `errors="replace"` 是有意选的：解码失败要变成 `U+FFFD` 而不是丢掉整段输出。
    机器可读通道应为 ASCII/JSON（可解析性不受影响），人类可读行的中文正常显示。
    调用方若确需严格解码（拿编码错误当信号）可显式传 `errors="strict"`。
    """

    cmd = spec.cmd
    cwd, timeout, stdin = spec.cwd, spec.timeout, spec.stdin
    env, check = spec.env, spec.check
    encoding, errors = spec.encoding, spec.errors
    return subprocess.run(
        list(cmd),
        cwd=None if cwd is None else str(cwd),
        capture_output=True,
        text=True,
        encoding=encoding,
        errors=errors,
        timeout=timeout,
        input=stdin,
        env=None if env is None else dict(env),
        check=check,
        **POPEN_NO_WINDOW,
    )


class _BunProbeError(Exception):
    """一次 `--version` 没拿到结论；**刻意抛出来让 lru_cache 不缓存失败**（装上 bun 后立刻生效）。"""


def _probe_bun_version(
    bun: str, *, timeout: float, require_zero: bool
) -> str | None:
    try:
        proc = run_capture(CaptureSpec(cmd=[bun, "--version"], timeout=timeout))
    except Exception:  # 找不到 bun / 超时 / 权限……探测失败都不致命
        return None
    if require_zero and proc.returncode != 0:
        return None
    out = (proc.stdout or "").strip()
    if not out:
        return None
    return out.splitlines()[0].strip() or None


@lru_cache(maxsize=16)
def _bun_version_cached(
    bun: str, timeout: float, require_zero: bool, stamp: tuple[int, int]
) -> str:
    """同一个 bun 二进制（size + mtime_ns 进键）的 `--version` 只起一次子进程。

    2026-11-27 门禁实测 572 次 spawn 里 **69 次**只是 `bun --version`（真跑 bun 的只有
    8 次）；每次 ~65ms 全花在进程启动上，而版本在一次进程生命期内不会变。失败走异常，
    lru_cache 不缓存 ⇒ 二进制刚装上/被替换都能立刻探到。
    """
    got = _probe_bun_version(bun, timeout=timeout, require_zero=require_zero)
    if got is None:
        raise _BunProbeError
    return got


def bun_version(
    bun: str,
    *,
    timeout: float = _BUN_VERSION_TIMEOUT,
    fallback: str = "?",
    require_zero: bool = False,
) -> str:
    """`<bun> --version`；探测失败/空输出返回 `fallback`（**绝不抛**）。

    `fallback` 的两种历史口径见模块 docstring。输出按行取第一行（`bun --version`
    本就是单行，取第一行只是对多余空行/警告行免疫）。

    `require_zero`：非零退出码是否也算「探测失败」。**这不是旋钮，是两个调用点的
    既有差异**，刻意保留而不是「统一」掉（统一会静默改行为）：
      * 训练机侧（`trainer/batch_runner.py` / `trainer/eval_dispatch.py`）历史实现不看退出码 ⇒ 默认 False；
      * 节点侧自检（`worker/iter_rollout.py`）历史实现 `returncode == 0` 才认 ⇒ 传 True。
    两条路径的差异窗口是「bun 存在、退出码非 0、却打印了版本串」——现实中不存在，
    但把它写成一个参数比写在注释里可靠。
    """
    try:
        st = Path(bun).stat()
    except OSError:
        # 路径不存在 / stat 失败：现探一次且不进缓存（失败不缓存，装上了立刻能发现）。
        return _probe_bun_version(bun, timeout=timeout, require_zero=require_zero) or fallback
    try:
        return _bun_version_cached(
            bun, timeout, require_zero, (st.st_size, st.st_mtime_ns)
        )
    except _BunProbeError:
        return fallback


@dataclass(frozen=True)
class Toolchain:
    """**执行面端口**：训练机侧要问工具链的那几件事（当前只有版本探测）。

    为什么有它（`python.refactor.md` §P0-8）：三个训练机模块原先各自
    `from common.proc import bun_version`，测试只能 `monkeypatch.setattr(trainer.batch_runner,
    "bun_version", …)` —— 模块名因此变成事实 API，改实现就静默失效。端口之后，调用点读
    **模块全局的 `TOOLCHAIN`**（裸名，仍是 patch 锚点），测试只替换端口字段；与
    `worker/iter_rollout.NodeExec` 是同一个形状。

    无状态（一个纯函数引用）⇒ 可安全共享：三家拿到的是同一个默认实例，但
    `monkeypatch.setattr(mod, "TOOLCHAIN", …)` 只重绑那一家。
    """

    #: `bun --version`（训练机侧口径：拿不到就 `?`，不看退出码）。
    bun_version: Callable[[str], str]


#: 唯一默认端口（训练机侧口径）。
TOOLCHAIN = Toolchain(bun_version=bun_version)


def version_mm(version: str) -> str:
    """版本串取 major.minor（`"1.2.3"` → `"1.2"`；`"1"` → `"1"`）。

    用途：节点侧 bun 与训练机 bun 的「同不同代」判据——补丁号差异不影响协议兼容，
    所以比对只到 minor（`trainer/dispatch.py` 的 `mm(remote_full) != mm(local_bun)`）。
    非数字/畸形输入原样按 `.` 切分，绝不抛：它出现在派发前的对账路径上，
    把畸形版本号变成异常会把「版本对不上」误报成「派发崩了」。
    """
    return ".".join(str(version).split(".")[:2])
