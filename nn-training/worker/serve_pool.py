"""serve_pool.py —— 节点侧的**长驻 worker 池**（`--serve` 协议），与 sampler-agent 的
`persistPool` 同一份契约。

为什么有它（`docs/nn/runtime-opt.md` §20/§21/§22）：逐局 `spawn` 一个新 bun 时，每局都要重付
进程启动 + 模块加载 + 首用 attestation×3 + 权重解析。本机 8 并发实测：100 局逐局直开
19.60s vs 走池 12.12s = **1.59×**（手机同值 2165 → 3435 局/h）。而这条收益此前**只有**
`sampler-agent` 的 `/v1/task` 路径吃得到 —— 节点侧的三条腿（kind=iter / kind=run 的 rollout、
云机离线 eval）走的是各自的逐局 `Popen`，一点没吃到。

两条消费方（同一份协议、同一份回退纪律）：
  * `worker/iter_rollout.py`：把 worker 的 stdout **按局切回** `w{i}/rollout.log`（`try_pool`）；
  * `remote/offline_eval.py`（经 `biz/eval_local.py`）：每局只把 stdout 当**失败尾巴**用，
    不需要逐局日志文件 ⇒ `try_capture` 直接把行交回调用方。

协议（TS 侧唯一实现 = `tools/sim/serve-loop.ts::runServe`，**不要各写一套**）：
  * 进程按 `[bun, tools/sim/serve-any.ts, "--serve"]` 起（cwd = TS 代码根）——**同质入口**
    （2026-09-28，`docs/nn/runtime-opt.md` §28）：原先每池烧死一个导出器，池就有了「腿」，
    于是长出「预热猜腿 / 换腿要退役重补 / 混模式的轮拿不到池」那一整类问题；
  * 就绪先打 `__SERVE_READY__`；
  * stdin 每行 = `[mode token, ...该导出器的 argv]`（JSON 数组，**不含脚本路径**）：
    mode token ∈ `common/manifest.SERVE_MODE_BY_SCRIPT`（= `serve-any.ts::SERVE_MODES` 的键集），
    由每局的 argv[0] 推出（`serve_mode_for`）——「用哪个导出器」因此是**每行的事实**，
    而不是池的形状（同一份池可服务两种 mode，本机轮里每轮只有一种；agent 侧那一份甚至混着用）；
  * 跑完打 `__SERVE_OK__`，失败打 `__SERVE_ERR__ <msg>`；
  * 导出器自己的对局日志混在同一路 stdout 上 ⇒ 池按**任务**收集这些行、落回该局自己的
    `rollout.log`（诊断口径与一次性路径同形）。

硬前提（serve-loop.ts 的 docstring 同款）：被池化的导出器必须「一个任务一局、每局新建
World」，只有这样 serve 与一次性调用的产物才逐字节一致 —— 各导出器的 serve 测试钉这条。

**失败一律回退一次性 spawn**（与 agent 侧同策略）：池只负责「省掉每局启动」，任何时候拿不准
就交回调用方的一次性路径 —— **只慢不错、绝不丢局**。

**准入门槛与池的形状是两件事**（2026-09-28）：`SERVE_CAPABLE_SCRIPTS` 只回答「本轮要不要建池」
（用户点名保持现状：本机 goal/intent 轮仍逐局 spawn）；池本身永远是同一个同质入口。

**但回退本身要有限度**（2026-09-25 云机卡死取证）：一次超时 = kill worker + 该局一次性 spawn
+ 池补位再冷启动一个 ⇒ 一次超时放大成**三份进程**；过载时「回退越多、进程越多、越慢」是
正反馈，能把整轮锁死。所以本轮累计回退到阈值（`FALLBACK_BREAKER_MIN`，随池宽度走）就地
**熔断**：**停掉补位**（一个 worker 都不再新建），只留一行现场（`_fallback`）。

  ★ 熔断的语义**只有「不再补位」这一条**（2026-09-25 二次取证修正）：手上还活着的 worker 是
    **暖进程**，接着服务到自然耗尽；旧实现把熔断做成了「余下局全走一次性」——那等于在最挤的
    时刻把每一局都换成「冷启动一个 bun + wasm 编译 + attestation」，正是它要掐掉的放大器
    （现场：熔断行之后整轮 900s+，机器被堆死的进程压住）。
"""

from __future__ import annotations

import json
import os
import subprocess
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import NamedTuple, cast

from common import protocol as _protocol
from common import runtime
from common.manifest import BC_SCRIPT, OPTION_LOW_GATE_SCRIPT
from common.platform_utils import kill_process_tree, popen_own_group
from common.protocol import SERVE_ANY_SCRIPT as _SERVE_ANY_SCRIPT
from common.protocol import serve_mode_for as _serve_mode_for

#: 与 `tools/sim/serve-loop.ts` 逐字对齐的三个标记（改一侧必须同步另一侧）。
SERVE_READY = "__SERVE_READY__"
SERVE_OK = "__SERVE_OK__"
SERVE_ERR = "__SERVE_ERR__"

#: **准入门槛**（本条腿值不值得池化）：只放行名单内的导出器——名单外的 argv（单测里的 python 桩、
#: 将来新加的导出器）一律走一次性路径，池连起都不起 —— 否则「不支持 serve 的脚本」会安静吃掉
#: 一个就绪超时。
#:
#: ⚠ 这是**策略**，不是池的形状：池本身**同质**（所有 worker 都是 `SERVE_ANY_SCRIPT`，按每行
#: mode token 分派）。2026-09-28 之前这两件事是同一件事（池按导出器分「腿」），于是名单还兼任
#: 「池是哪种 worker」；现在名单只回答「这一轮要不要建池」。用户点名保留现有门槛：本机
#: goal/intent 轮继续逐局 spawn（要放开只需往名单里加一行，池无需任何改动）。
#: 导出器路径的**唯一来源**是 `common/protocol.py`（TS↔Python 产物契约）——此处只做本地名
#: re-export：`serve_pool.EVAL_SCRIPT` / `serve_pool.ROLLOUT_SCRIPT` 的既有调用点与
#: `tests/worker/test_remote_serve_pool.py` 零改动。
ROLLOUT_SCRIPT = _protocol.ROLLOUT_SCRIPT
EVAL_SCRIPT = _protocol.EVAL_SCRIPT

#: 预建 bundle 型入口（replay 转换器）的 mode token：协议行仍是 `[mode, ...argv]`，
#: 只是它不进 `SERVE_MODE_BY_SCRIPT`（那张表与 `serve-any.ts::SERVE_MODES` 必须同集）。
_BUNDLE_MODE = "conv"

SERVE_CAPABLE_SCRIPTS: frozenset[str] = frozenset(
    {ROLLOUT_SCRIPT, EVAL_SCRIPT, BC_SCRIPT, OPTION_LOW_GATE_SCRIPT, "replay_converter.js"}
)

#: 池 worker 的**唯一入口**（同质）：一个进程按每行首个 mode token 分派到任一导出器。
#: 与 TS 侧 `persist-pool.ts::PERSIST_SERVE_ENTRY` 同一个值；mode 表在 `common/manifest.py`
#: （`SERVE_MODE_BY_SCRIPT` / `serve_mode_for`，与 `tools/sim/serve-any.ts::SERVE_MODES` 同集）。
SERVE_ANY_SCRIPT = _SERVE_ANY_SCRIPT
#: 模块级别名（测试可 patch；函数体里**不要**直接 `from … import` 成第二份绑定）。
serve_mode_for = _serve_mode_for

#: 就绪等待上限：bun 冷启动 + wasm 实例化 + 首用 attestation 都在这里（本机 <1s，
#: Termux 实测 ~2.5s）——**不占**单局硬顶，否则慢节点上第一局必被看门狗误杀。
READY_TIMEOUT_SEC = 60.0

#: 关池开关（诊断/回退用）：`NN_SERVE_POOL=0` 让整轮回到逐局 spawn（口径 A，旧行为）。
ENV_SWITCH = "NN_SERVE_POOL"

#: 本轮累计回退局数的**熔断下限**：到线就停用池（余下局直接一次性 spawn）。
#:
#: 为什么必须有（2026-09-25 云机卡死取证）：一次超时 = ① kill 一个长驻 worker ② 这一局改
#: 一次性 `spawn`（再冷启动一次 bun）③ 池补位又冷启动一个 ⇒ **一次超时放大成三份进程**。
#: 过载时回退越多、进程越多、游戏越慢 ⇒ 回退更多：正反馈把机器锁死在 5s 硬顶之外，整轮
#: 从此不再推进（现场：220 worker 的健康轮 p90=2.62s，下一轮被 2× 超订后成批踩 5s 线，
#: 5s 后一次刷出 60+ 行回退，随后 4 分钟零行）。熔断是这条回路的唯一刹车：**不再补位**
#: （第三份进程就是补位那个冷启动），但**已经暖着的 worker 继续用**——它们是这条回路里
#: 唯一「不花新启动成本」的部分，把它们一起扔掉只会让余下每一局都付一次冷启动。
#: 阈值随池宽度走（大池按 1/4 收线，小池 4 条起步）——见 `_breaker_after`。
FALLBACK_BREAKER_MIN = 4

#: 冷启动**分批**的批大小（定值，不做旋钮）：`start()` 一批一批起、批间串行。
#:
#: 为什么要有它（2026-10-07 Kaggle「假就绪」轮）：94 个 bun 在 `start()` 里一次性并发 `Popen`，
#: 每个都要 exec bun + traverse `ts_code_cache` + instantiate wasm + attest×3，且紧挨着 PPO 落盘
#: 之后 5 秒内全砸在同一块盘上 ⇒ 冷启动风暴。**不追求最优批大小，只消灭 94 并发同时砸盘。**
#: 16 ≈ 94//6（批数 ≤ 6，单批冷启动本机 <1s / Termux ~2.5s / Kaggle attested ~3s，合计远在
#: `READY_TIMEOUT_SEC=60s` 内）；与现有 `FALLBACK_BREAKER_MIN=4` / `breaker_after=max(4, N//4)`
#: 同一个习惯：都按「池宽的分数」定。
SPAWN_BATCH_SIZE = 16

#: 回退行的**详情**条数上限（超出部分只由熔断行/轮末汇总报数）。
#:
#: 对齐日志节食口径（`common/log_bundle.py`）：这一族行本来只回答「哪一局、为什么」，
#: 而过载时它们成屏幕刷（现场 60+ 行/2s），把真正要看的东西埋掉；且原行**不带 kind/
#: label/where**，rollout 与 eval 共用本模块时根本分不出是哪条腿。
FALLBACK_LOG_DETAIL_LIMIT = 5


def pool_enabled() -> bool:
    """池总开关：缺省开；`NN_SERVE_POOL=0/false/off/no` 关（回到逐局 spawn）。"""
    raw = (os.environ.get(ENV_SWITCH) or "").strip().lower()
    return raw not in {"0", "false", "off", "no"}


def serve_capable(argv: list[str]) -> bool:
    """这一局的 argv 是否指向一个支持 `--serve` 的导出器（见 `SERVE_CAPABLE_SCRIPTS`）。

    按**规范化路径**比，顺带认 basename：协议层已把 argv[0] 钉成 TS 根下的相对脚本名
    （`protocol.ROLLOUT_SCRIPTS`），真实节点走的是精确匹配那一支；basename 兜底只为了让
    「绝对路径指向同一个导出器」（测试桩、将来换个代码根）也能被认出来。
    """
    if not argv:
        return False
    key = str(argv[0]).replace("\\", "/").lstrip("./")
    if key in SERVE_CAPABLE_SCRIPTS:
        return True
    base = key.rsplit("/", 1)[-1]
    return any(entry.rsplit("/", 1)[-1] == base for entry in SERVE_CAPABLE_SCRIPTS)


@dataclass(frozen=True, kw_only=True)
class PoolBuildSpec:
    """`make_pool` 的旋钮袋（P0-3：8 参 → 一个对象）。

    失效面：`for_script`（准入判据）与 `entry`（池的入口）是相邻的两个路径字符串 ——
    互换后「哪条腿」与「起什么」同时错位，而两条腿共用的那个入口恰好也能跑起来 ⇒
    **不抛**、只是准入按错脚本判；`ready_timeout_sec`（float）与 `workers`（int）相邻，
    互换后等 8 秒/起 20 个 worker，池照样建出来。
    """

    bun: str
    ts_dir: str | Path
    workers: int
    log: Callable[[str], None] = lambda _m: None
    for_script: str | None = None
    entry: str = SERVE_ANY_SCRIPT
    ready_timeout_sec: float = READY_TIMEOUT_SEC
    fixed_mode: str | None = None


def make_pool(spec: PoolBuildSpec) -> ServePool | None:
    """两件**便宜且确定**的事，不靠试：开关开着、且本条腿要跑的导出器在准入名单内。

    ⚠ `for_script` 不是「池是哪种 worker」，而是「**本轮要池化的是哪条腿**」：池永远是同一个
    同质入口（`entry`），脚本只用来过 `SERVE_CAPABLE_SCRIPTS` 这道门槛（并且是**每条任务**都在
    `_submit` 里再过一次的同一道门）。原先池的身份就是脚本本身，于是「池是哪种 worker」与
    「准不准入」被绑成了同一件事（长出了「腿」）。

    返回 None 的语义 = 「本条腿不建池」，调用方按原样走一次性路径（行为与加池前逐字节相同）。

    池的**生命周期由调用方拥有**：rollout = 一个 job（= 一个权重版本）；eval = 一轮评估
    （`run_cloud_eval`）。用 `with` 或 try/finally 保证 `close()`（否则留下常驻进程）。
    """
    bun, ts_dir, workers, log = spec.bun, spec.ts_dir, spec.workers, spec.log
    for_script, entry, fixed_mode = spec.for_script, spec.entry, spec.fixed_mode
    ready_timeout_sec = spec.ready_timeout_sec
    if not pool_enabled():
        return None
    if for_script is None or not serve_capable([str(for_script)]):
        return None
    return ServePool(
        bun,
        Path(ts_dir),
        workers,
        log,
        entry=entry,
        ready_timeout_sec=ready_timeout_sec,
        fixed_mode=fixed_mode,
    )


def pool_for_bundle(
    runtime: str,
    converter: Path,
    workers: int,
    log=lambda msg: None,
) -> ServePool | None:
    """给「预建 bundle 型」入口建**单模式池**（replay 转换腿用；2026-11-16）。

    与 `make_pool` 的差别只有两点，都因为这条腿的入口不是导出器、是 payload 里那份
    `replay_converter.js`：
      * `entry` = bundle 自己（payload 里没有 TS 树，`serve-any` 根本不在盘上）；
      * `fixed_mode='conv'`——`SERVE_MODE_BY_SCRIPT` 的值域必须与 `serve-any.ts::SERVE_MODES`
        逐字相同，不能为一个不进同质入口的脚本加键。

    ⚠ 入口与 cwd 必须是**绝对路径**：`ServePool.spawn` 把 `entry` 拼在 `ts_dir` 后面、又拿
    `ts_dir` 当 cwd，相对路径会按 cwd 再解析一次 ⇒ 起不来且 `start()` 只返回 0（静默回退）。

    建不起来/一个都没就绪 ⇒ 返回 None（调用方走逐 shard 一次性 spawn：只慢不错）。
    """
    bundle_dir = Path(converter).resolve().parent
    pool = make_pool(
        PoolBuildSpec(
            bun=runtime,
            ts_dir=bundle_dir,
            workers=max(1, int(workers)),
            log=log,
            for_script=str(converter),
            entry=Path(converter).name,
            fixed_mode=_BUNDLE_MODE,
        )
    )
    if pool is None:
        return None
    if not pool.start():
        log(f"replay 转换池起不来（{workers} worker 未就绪）⇒ 逐 shard 一次性 spawn")
        pool.close()
        return None
    return pool


class TaskOutcome(NamedTuple):
    """一个任务在池里的结局（`_submit` 的返回）。`reason` = 失败原因（成功时空串）。"""

    ok: bool
    sec: float
    lines: list[str]
    reason: str


class _Worker:
    """一个长驻 worker：spawn 起来后靠 stdin 喂任务、靠标记行判结果。"""

    def __init__(self, proc: subprocess.Popen) -> None:
        self.proc = proc
        #: 读线程归这里（`serve-worker-<pid>-read`）：同一池里多条 worker，pid 才是区分位。
        self._rt = runtime.Runtime(scope=f"serve-worker-{proc.pid}")
        self.busy = False
        self.dead = False
        #: 就绪或**已退出**都会置位 —— 等待方靠它立刻醒，不会为一个死进程等满就绪上限。
        self.ready = threading.Event()
        self.settled = threading.Event()
        self.result: tuple[bool, str] | None = None  # (ok, msg)
        self._lock = threading.Lock()
        self._lines: list[str] = []
        self._thread = self._rt.thread(self._read, name="read", daemon=True)

    def _read(self) -> None:
        """读线程：分离「协议标记」与「对局日志」，前者唤醒等待者，后者留给 submit 落盘。"""
        out = self.proc.stdout
        if out is not None:
            try:
                for raw in out:
                    line = raw.rstrip("\n")
                    if line.startswith(SERVE_OK):
                        self.result = (True, "")
                        self.settled.set()
                    elif line.startswith(SERVE_ERR):
                        self.result = (False, line[len(SERVE_ERR):].strip() or "worker error")
                        self.settled.set()
                    elif line.startswith(SERVE_READY):
                        self.ready.set()
                    else:
                        with self._lock:
                            self._lines.append(line)
            except (OSError, ValueError):
                pass
        # 进程没了 ⇒ 唤醒可能还在等的 submit / start（否则要等满整个超时）。
        self.dead = True
        self.settled.set()
        self.ready.set()

    def drain(self) -> list[str]:
        with self._lock:
            out = self._lines
            self._lines = []
        return out

    def kill(self) -> None:
        """收掉这个 worker（POSIX 下连它的**整个进程组**一起）。**不等回收**。

        为什么是进程组：worker 是长驻的 `bun`，它自己可能带子进程（编译缓存 worker/子工具）；
        只杀进程本身会留下孤儿继续吃 CPU/内存（机器越跑越卡）。为什么不等回收：kill 是异步的
        —— 等就把这一层变成阻塞点（一次超时 = 一个 worker 要收，而它可能正卡在不可中断的 IO
        里；有界的等属于 `popen` 侧的纪律，池这里只负责把信号递出去）。
        """
        kill_process_tree(self.proc)
        try:
            if self.proc.stdin is not None:
                self.proc.stdin.close()
        except OSError:
            pass


class ServePool:
    """固定大小的**同质**长驻 worker 池（所有 worker 都是 `entry`，按每行 mode token 分派）。

    线程安全：调用方是 `iter_rollout` 的 `ThreadPoolExecutor`（并发数 = 池上限），
    `try_pool` 可被多线程同时调用。
    """

    #: 补位冷启动就绪等待的**下限**（生产语义：一次尝试的硬顶太小也别把冷启动掐死在启动中）。
    #: 独立成类常量而非内联 `max(1.0, …)`，是为了让用例能把它调到「毫秒级」而**不改判据**：
    #: 「等待受本次尝试的硬顶约束（而不是 60s 就绪上限）」与下限的绝对长度无关，但下限就是
    #: 那条例外的固有墙钟（2026-09-29，§43）。实例可覆写（同 `pool.breaker_after` 的旋钮惯例）。
    READY_BUDGET_FLOOR_SEC = 1.0

    def __init__(
        self,
        bun: str,
        ts_dir: Path,
        max_workers: int,
        log=lambda msg: None,
        *,
        entry: str = SERVE_ANY_SCRIPT,
        ready_timeout_sec: float = READY_TIMEOUT_SEC,
        fixed_mode: str | None = None,
    ) -> None:
        self.bun = bun
        #: 池 worker 的入口（生产固定 = 同质入口；单测用它换成 python 桩）。
        self.entry = entry
        #: 单模式池（一个入口只服务一种 mode）时显式指定的 token；None = 按 `SERVE_MODE_BY_SCRIPT` 查。
        #: 存在的意义：replay 转换腿的入口是**预建 bundle**（`replay_converter.js`），它不在
        #: 导出器→mode 的协议表里（那张表的值域必须与 `serve-any.ts::SERVE_MODES` 逐字相同，
        #: 不能为一个不进同质入口的脚本加键）。
        self.fixed_mode = fixed_mode
        self.ts_dir = Path(ts_dir)
        self.max_workers = max(1, int(max_workers))
        self.log = log
        self.ready_timeout_sec = float(ready_timeout_sec)
        self._workers: list[_Worker] = []
        self._lock = threading.Lock()
        # 诊断计数（轮末一行汇总：池到底省下多少、又回退了多少）
        self.served = 0
        self.spawned = 0
        self.killed = 0
        #: 起出来但**还没就绪**就被留下的 worker 数（P0-1：不杀未就绪 ⇒ 这批冷启动不白付）。
        #: 它长期不归零 = 节点冷启动被压住/根本起不来 —— 那是要看的读数（否则池静默变小）。
        self.unready = 0
        self.fallback = 0
        self.fallback_reasons: dict[str, int] = {}
        self.closed = False
        #: 熔断阈值（本轮累计回退到它就停用池）；见 `FALLBACK_BREAKER_MIN`。
        self.breaker_after = max(FALLBACK_BREAKER_MIN, self.max_workers // 4)
        #: 已熔断 = **不再补位**（一个 worker 都不再新建）；手上的暖 worker 继续服务。
        self.disabled = False
        #: 熔断后因**没有暖 worker 可用**而走一次性路径的局数（不计进 `fallback`——否则计数被灌满）。
        self.bypassed = 0
        self._fallback_logged = 0

    # ---------------- 生命周期 ----------------

    def spawn(self) -> _Worker | None:
        argv0 = str(self.ts_dir / self.entry)
        try:
            proc = subprocess.Popen(
                [self.bun, argv0, "--serve"],
                cwd=str(self.ts_dir),
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                bufsize=1,  # 行缓冲：任务行必须立刻送达 worker（否则池会安静地卡住）
                encoding="utf-8",
                errors="replace",
                # 自带进程组 ⇒ 收池/kill 时能连带它自己起的子进程（`_Worker.kill`）。
                **popen_own_group(),
            )
        except OSError:
            return None
        with self._lock:  # 计数会被多个任务线程并发加（`_acquire` 里按需补位）
            self.spawned += 1
        return _Worker(proc)

    def start(self) -> int:
        """起满池并等 `__SERVE_READY__`；返回**真正就绪**的 worker 数。

        先起满再发第一个任务、且把就绪等待与单局硬顶分开：否则第一局的硬顶里会混进冷启动
        （Termux 上 ~2.5s）而被看门狗误杀 —— 那是「池看起来不如一次性」的假象。

        **判据（唯一一条，2026-10-07）**：`w.ready.is_set() and not w.dead` 才算真就绪。
        旧形态只判 `w.dead` ⇒ 「起来了但没打 READY 也没退」的 worker 被当成暖 worker 发出去
        （94/94 那行读数的真实含义是「94 个进程没退出」）；任务写进它的 stdin 没人读 ⇒ 超时
        ⇒ 回退一次性（**第二次冷启动**）⇒ 冷启动风暴。

        **分批**（`SPAWN_BATCH_SIZE`）：批内并发 `Popen`、批内统一等、批间串行；`ready_timeout_sec`
        是**整池共用**的一句（不按批重置，否则 6 批能拖出 6×60s）。

        **未就绪不杀**（采纳评审备选 (h)）：仍活着但这次没就绪的留在池里（`unready` 计数），
        读线程点亮的 `ready` 事件一到就自动可发放 —— 杀掉 = 这批冷启动白付 + 补位再付一次。
        只有**已死**的才 kill（它已经不可能干活）。
        """
        deadline = time.time() + self.ready_timeout_sec
        good: list[_Worker] = []
        booting: list[_Worker] = []
        attempted = 0
        while attempted < self.max_workers and time.time() < deadline:
            batch: list[_Worker] = []
            for _ in range(min(SPAWN_BATCH_SIZE, self.max_workers - attempted)):
                w = self.spawn()
                if w is None:
                    break
                batch.append(w)
                attempted += 1
            if not batch:
                break
            for w in batch:  # 批内统一等（共享 deadline）
                left = deadline - time.time()
                if left > 0:
                    w.ready.wait(left)
            for w in batch:
                if w.dead:
                    self.killed += 1
                    w.kill()
                elif w.ready.is_set():
                    good.append(w)
                else:
                    booting.append(w)
            if len(good) >= self.max_workers:  # 提前退出：真就绪已够，不再起后面的批
                break
        with self._lock:
            self._workers = [*good, *booting]
            self.unready += len(booting)
        return len(good)

    def begin_round(self) -> None:
        """跨轮复用时重置**本轮**读数与熔断；暖 worker 一个不动，dead 的 kill/reap。

        `unready` 不能直接置 0：`ready` 是 `Event`，不是 bool；只数仍在 booting 且未 dead 的。
        轮边界上的 dead worker 必须 `kill()`（子进程可能还在进程组里）；只从列表剔掉会留尸。
        """
        with self._lock:
            self.served = 0
            self.spawned = 0
            self.killed = 0
            dead = [w for w in self._workers if w.dead]
            self._workers = [w for w in self._workers if not w.dead]
            self.killed = len(dead)
            self.unready = sum(
                1 for w in self._workers if not w.ready.is_set() and not w.dead
            )
            self.fallback = 0
            self.fallback_reasons.clear()
            self.bypassed = 0
            self.disabled = False
            self._fallback_logged = 0
        for w in dead:
            try:
                w.kill()
            except Exception as e:
                # 「只从列表剔掉会留尸」正是这段存在的理由（见 docstring）⇒ 连 kill 自己失败
                # 也必须说出来：那一份是**仍在吃内存**的孤儿，而 `killed` 已经把它算进去了。
                self.log(f"[pool] dead worker kill 失败（进程可能仍在）：{e!r}")

    def workers(self) -> tuple[_Worker, ...]:
        """池里当前持有的 worker（**活引用**，顺序 = 尝试顺序）。

        只读快照：返回元组（调用方拿不走列表本体，池后续的增删不影响它）；元素是**同一个**
        worker 对象 —— 用例靠这一点断言「跨轮复用不重建」「未就绪不杀」，诊断也靠它问
        `proc.poll()` / `dead` / `ready`。
        """
        with self._lock:
            return tuple(self._workers)

    def close(self) -> None:
        self.closed = True
        with self._lock:
            ws, self._workers = self._workers, []
        for w in ws:
            w.kill()

    # ---------------- 跑一局 ----------------

    def mode_for(self, argv0: str) -> str | None:
        """这一局的导出器 → 送给 worker 的 mode token；`None` = 不是池认得的导出器。

        只防「喂错池」：准入（`SERVE_CAPABLE_SCRIPTS` + 开关）已在建池时过一次，这里是
        **每条任务**再过一次的同一道门（池不认识就交回调用方的一次性路径）。
        """
        if not serve_capable([str(argv0)]):
            return None
        if self.fixed_mode is not None:
            return self.fixed_mode
        return serve_mode_for(argv0)

    def _acquire(
        self, timeout_sec: float | None = None, *, replenish: bool = True
    ) -> _Worker | None:
        """取一个空闲 worker；`replenish=True` 时池没满则补位（新 worker 也要等就绪）。

        `timeout_sec` = 这一局**本次尝试的硬顶**（`_submit` 传进来）：补位冷启动的等待
        不得超过它 —— 否则「机器一慢」会把一个游戏线程按在就绪等待里（旧行为是固定 60s，
        远超单局 5s 的硬顶，而看门狗在这段里什么都打不出来）。等不到就绪但**进程还活着** ⇒
        **留在池里**标 booting（`unready++`），本次任务交给调用方的一次性路径（同一个出口，
        只慢不错）——不杀掉它：杀了就是这次冷启动白付 + 之后补位再付一次（P0-1 同语义）。

        `replenish=False`（熔断后）：**只用还活着的（暖的）worker，一个都不新建** —— 冷启动就是
        「一次超时 → 三份进程」里的第三份，熔断的全部意义就是停掉它（见 `_fallback`）。
        """
        with self._lock:
            for w in self._workers:
                # 只发**真就绪**的（P0-1 的唯一判据）：`ready` 未置位的还在冷启动，发给它 = 任务
                # 写进没人读的 stdin ⇒ 白等一次硬顶再回退（那正是 2026-10-07 的现场）。
                if not w.busy and not w.dead and w.ready.is_set():
                    w.busy = True
                    return w
            if (
                not replenish
                or self.closed
                or self.disabled
                or len(self._workers) >= self.max_workers
            ):
                return None
        fresh = self.spawn()
        if fresh is None:
            return None
        budget = self.ready_timeout_sec
        if timeout_sec is not None:
            budget = min(budget, max(self.READY_BUDGET_FLOOR_SEC, float(timeout_sec)))
        ready = fresh.ready.wait(budget)
        with self._lock:
            if (
                self.closed
                or self.disabled
                or len(self._workers) >= self.max_workers
            ):
                # 关池 / 已熔断 / 被别的线程先占满 ⇒ 多出来的这个直接收掉
                fresh.kill()
                self.killed += 1
                return None
            if not ready and not fresh.dead:
                # ★ 等不到就绪但**进程还活着** ⇒ 留下标 booting（与 `start()` 同一语义）：
                # 它可能只是冷启动慢，之后就绪了照样入池服务（杀掉 = 这次冷启动白付，下次再付
                # 一次——那就是「一次超时 → 三份进程」里的第三份）。`_acquire` 只发真就绪的
                # worker ⇒ 留着无害；本次任务照旧走一次性路径（`no-slot`）。
                self._workers.append(fresh)
                self.unready += 1
                return None
            if fresh.dead:
                fresh.kill()
                self.killed += 1
                return None
            self._workers.append(fresh)
            fresh.busy = True
        return fresh

    def _drop(self, w: _Worker) -> None:
        with self._lock:
            if w in self._workers:
                self._workers.remove(w)
        self.killed += 1
        w.kill()

    def _fallback(self, reason: str) -> None:
        """记一次回退；到熔断线就**停掉补位**并响亮记一行（这一行是全轮唯一的刹车现场）。

        熔断的语义**只有一条：不再补位**（不再新建 worker）。**不是**停用整个池 —— 见模块
        docstring 里那条 ★：温暖 worker 继续服务，直到自然耗尽。旧实现把「熔断」做成了「余下局
        全走一次性」，那等于在最挤的时刻把每一局都换成一次冷启动，正是它要掐掉的放大器。

        计数在锁外自增不致命（GIL 下 dict 操作原子、计数只是诊断口径），但熔断只能置一次。
        """
        self.fallback += 1
        self.fallback_reasons[reason] = self.fallback_reasons.get(reason, 0) + 1
        if not self.disabled and self.fallback >= self.breaker_after:
            self.disabled = True
            reasons = ",".join(f"{k}={v}" for k, v in sorted(self.fallback_reasons.items()))
            # 真就绪占比是这条刹车线上最要紧的读数：慢节点上「真就绪少 ⇒ 池小 ⇒ fallback 多」
            # 是**预期**（P0-1 之后不再拿假就绪顶数），不是回归。快照读、不加锁（诊断专用）。
            total = len(self._workers)
            ready_n = sum(1 for w in self._workers if w.ready.is_set() and not w.dead)
            self.log(
                f"[serve-pool] 熔断：本轮停掉**补位**（fallback={self.fallback} ≥ 阈值"
                f"{self.breaker_after}；served={self.served} spawned={self.spawned} "
                f"killed={self.killed}｜真就绪 {ready_n}/{total}｜unready={self.unready}｜{reasons}）——"
                "手上还暖的 worker 接着用（省一次冷启动），"
                "没有暖 worker 的局走一次性 spawn；不再新建 worker"
                "（避免「一次超时 → 三份进程」的放大回路）"
            )

    def _log_fallback(self, reason: str, why: str, *, kind: str, label: str, where: str) -> None:
        """回退行的**详情**（前 `FALLBACK_LOG_DETAIL_LIMIT` 条；之后只由熔断行/汇总报数）。

        必须带 `kind`/`label`/`where`：rollout 与 eval 共用本模块，缺了它们行与行之间完全
        同形（2026-09-25 的现场就是这样——一屏同形行，分不出哪条腿、哪一局、现场在哪）。
        """
        if self._fallback_logged >= FALLBACK_LOG_DETAIL_LIMIT:
            return
        self._fallback_logged += 1
        self.log(
            f"[serve-pool] 一局回退一次性 spawn（kind={kind} {label} {reason}: {why[:200]}"
            f"；现场 {where}）"
        )

    @staticmethod
    def _postmortem(w: _Worker, lines: list[str]) -> str:
        """worker 已经不在时，给它留一句**验尸行**：退出码 + 它最后说的几句话。

        为什么必须有（2026-09-24 取证）：「worker 没了」的回退只慢不错，但**现场会被覆盖**
        —— 回退的那一局由一次性路径用 `w` 模式重写同一份 `rollout.log`，worker 死前吐出的
        traceback / 守卫消息随之消失，轮末只剩 `killed=1` 这种没有信息量的计数（2026-09-23
        的 pre-commit flake 就是这样查了一轮而拿不到凶手）。

        退出码是「谁杀的」最廉价的指纹：`rc=0`＝进程自行退出（如 stdin EOF 的正常收尾）；
        `0xC0000005`（访问违例）/ `0xC000013A`（控制台 Ctrl+C 广播）/ `0xC0000409`（fail-fast）
        这类 NTSTATUS 值一看就知道不是我们的协议错；`rc=1` 且尾行带 SystemExit 消息 ⇒
        沙箱删除/写守卫（见 tools/githook/_sandbox-sanitize.sh）。
        """
        rc = w.proc.poll()
        if rc is None:
            detail = "rc=<仍在运行>"
        elif rc == 0:
            detail = "rc=0（自行退出，不是被我们 kill）"
        else:
            detail = f"rc={rc}（0x{rc & 0xFFFFFFFF:08X}）"
        tail = " | ".join(ln for ln in lines[-3:] if ln.strip())
        return detail + (f"；尾行：{tail[:200]}" if tail else "")

    def _submit(
        self,
        argv: list[str],
        timeout_sec: float,
        *,
        label: str,
        attempt: int,
        kind: str,
        where: str,
    ) -> TaskOutcome:
        """把一个任务（一局）交给池里的空闲 worker，返回它的结局 —— **从不抛**。

        `argv` = 与一次性路径**同一份** `[<script>, ...]`（内部去掉脚本路径、前置 mode token 再送：
        与 `serve-any.dispatch` 的「`[mode, ...argv]`」同规）；`kind` 只影响告警行的措辞（`rollout`/`eval`）；
        `where` 是告警里的「现场」（rollout = 该局日志路径，eval = 该局 out 目录）。

        等待**按 `GAME_POLL_SEC` 轮询**（与一次性路径同规）：慢局在卡住期间就能被点名，
        而不是等硬顶到了才知道某一局有问题。超时 → kill + 记账（不在这里判定「这一局是坏的」：
        那种判定归调用方的重试逻辑，池不能把一次可能的成功变成失败）。
        """
        mode = None if self.closed or len(argv) < 2 else self.mode_for(argv[0])
        if mode is None:
            return TaskOutcome(False, 0.0, [], "not-ours")
        if self.disabled:
            # 熔断后**不计回退**（否则计数与日志都被余下几百局灌满），也**不再补位**；但手上还
            # 暖着的 worker 接着用 —— 它们是这条回路里唯一不花新启动成本的部分（见 `_fallback`）。
            w = self._acquire(timeout_sec, replenish=False)
            if w is None:
                self.bypassed += 1
                return TaskOutcome(False, 0.0, [], "pool-disabled")
        else:
            w = self._acquire(timeout_sec)
            if w is None:
                self._fallback("no-slot")
                return TaskOutcome(False, 0.0, [], "no-slot")
        w.result = None
        w.settled.clear()
        w.drain()
        t0 = time.time()
        stdin = w.proc.stdin
        if stdin is None:
            self._log_fallback(
                "no-stdin", self._postmortem(w, w.drain()), kind=kind, label=label, where=where
            )
            self._fallback("no-stdin")
            self._drop(w)
            return TaskOutcome(False, 0.0, [], "no-stdin")
        try:
            # 行首 mode token + 该导出器的 argv（**不含脚本路径**）——与 `serve-any.dispatch` 同规。
            stdin.write(json.dumps([mode, *argv[1:]]) + "\n")
            stdin.flush()
        except (OSError, ValueError):
            self._log_fallback(
                "write-failed",
                self._postmortem(w, w.drain()),
                kind=kind,
                label=label,
                where=where,
            )
            self._fallback("write-failed")
            self._drop(w)
            return TaskOutcome(False, 0.0, [], "write-failed")
        # 轮询等待：软告警 + 硬顶都在这里判（与一次性路径同一套 game_watch 口径）
        from common import game_watch

        warned = False
        got = False
        while True:
            if w.settled.wait(game_watch.GAME_POLL_SEC):
                got = True
                break
            elapsed = time.time() - t0
            if (
                not warned
                and not game_watch.warn_is_redundant(timeout_sec)
                # 点名线随本次硬顶走（面板 36000 拍 ⇒ 合法拉满局 17–30s，2026-11-18）
                and elapsed >= game_watch.slow_warn_sec(timeout_sec)
            ):
                warned = True
                self.log(
                    game_watch.slow_warn_line(kind, label, elapsed, timeout_sec, attempt, where)
                )
            if elapsed >= timeout_sec or w.dead:
                break
        elapsed = time.time() - t0
        lines = w.drain()
        # The read thread mutates `result`; reset the narrowing ty inferred from the
        # earlier `w.result = None` so both branches see the live value.
        result = cast("tuple[bool, str] | None", w.result)
        if got and not w.dead and result and result[0]:
            w.busy = False
            self.served += 1
            return TaskOutcome(True, elapsed, lines, "")
        # 验尸**必须在 `_drop` 之前**：`_drop` 会 kill（kill 之后 poll() 只剩我们自己的退出码，
        # 真正的凶手指纹就没了）。
        if got and result and not result[0]:
            reason, why = "err", result[1]
        else:
            reason = "dead" if w.dead else "timeout"
            why = self._postmortem(w, lines)
        self._log_fallback(reason, why, kind=kind, label=label, where=where)
        self._fallback(reason)
        self._drop(w)
        return TaskOutcome(False, elapsed, lines, reason)

    def try_pool(
        self,
        argv: list[str],
        log_path: Path,
        timeout_sec: float,
        *,
        label: str = "?",
        attempt: int = 1,
        kind: str = "rollout",
    ) -> float | None:
        """尽力在池里跑一局（rollout 腿）；**成功返回墙钟秒，任何不确定都返回 None**。

        该局的 stdout **无论成败都落回 `log_path`**（诊断口径与一次性路径同形：看门狗的超时行
        与 `_first_rollout_log_tail` 都指向它）。调用方拿到 None 就走自己的一次性 `Popen`。
        """
        o = self._submit(
            argv, timeout_sec, label=label, attempt=attempt, kind=kind, where=str(log_path)
        )
        self._write_log(log_path, o.lines)
        return round(o.sec, 3) if o.ok else None

    def try_capture(
        self,
        argv: list[str],
        timeout_sec: float,
        *,
        label: str = "?",
        attempt: int = 1,
        kind: str = "eval",
        where: str = "",
    ) -> tuple[float, list[str]] | None:
        """池里跑一局并**把 stdout 行交回**（eval 腿：那一路只把输出当失败尾巴用，不落盘）。

        成功返回 `(墙钟秒, 行列表)`；任何不确定返回 None（调用方走一次性 `Popen`）。
        """
        o = self._submit(
            argv, timeout_sec, label=label, attempt=attempt, kind=kind, where=where
        )
        return (round(o.sec, 3), o.lines) if o.ok else None

    @staticmethod
    def _write_log(log_path: Path, lines: list[str]) -> None:
        """把该局在 worker stdout 上产生的行**原样**落回它自己的 rollout.log。

        逐局一份日志是既有诊断口径（`_first_rollout_log_tail`、看门狗的超时行都指向它）；
        池化后这些行混在一条流里，必须按任务切回来 —— 否则「哪一局卡了」就查不出来了。
        """
        try:
            log_path.parent.mkdir(parents=True, exist_ok=True)
            log_path.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
        except OSError:
            pass

    def summary(self) -> str:
        """轮末一行汇总（池的收益与代价都要能被看见）。"""
        reasons = ",".join(f"{k}={v}" for k, v in sorted(self.fallback_reasons.items())) or "-"
        return (
            f"serve_pool: served={self.served} spawned={self.spawned} killed={self.killed} "
            f"unready={self.unready} fallback={self.fallback}（{reasons}）"
            + (
                f"｜已熔断（停补位）：余下 {self.bypassed} 局没有暖 worker 可用，走一次性"
                if self.disabled
                else ""
            )
        )
