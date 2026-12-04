"""remote/job_round.py —— **每 job 一轮**：取活 → 起旁路线程 → 跑 → 交回传 → 收尾（2026-09-24 从 `remote/worker.py` 下沉）。

原来 `worker_loop` 是「轮询 + 每 job 一轮」织在一起的一个 while：轮询壳（多 hub round-robin、
停机感知、空闲退出）与一轮的 177 行体量互相遮挡。本模块拿走**后者**——`worker_loop` 现在只剩
取活前的那些判断，以及 `run_one_round(...)` 之后读 `RoundOutcome`。

    旁路线程组（预取填充 `_prefetch_fill` / 心跳续租 / 取消环）与 `run_job` 重叠 → 交回传 → finally 全收

配套下沉的还有 `_prefetch_fill`（原本只被这一轮启动；它依赖最深到 L3，本来就该在这一层）与
`settle_result`（原本是 `worker_loop` 的闭包，只为这一轮的 async 落定服务）。

## ★ 为什么是**宿主**下沉 + 一个注入点

本模块依赖最深到 L3（`job_lifecycle` / `download`），所以**拓扑秩是 L4**——与 `train_core` 同层：
一个组装训练，一个组装「一轮作业」。宿主 `worker`（L5）站在它上面。

* **`run_job_fn` 是唯一注入点**（`worker_loop` 传 `run_job_fn=run_job`）：`run_job` 住在
  `worker.py`（L5），本模块不能反向 import 它。宿主在**调用点**读 `worker.run_job` 这个**值**
  ⇒ `monkeypatch.setattr(remote.worker, "run_job", ...)` 照旧生效（10 处既有 patch 一行不改）。
  漏注入 = 调用当场 `TypeError`（响亮），不留兜底。
* **`uploader` 由宿主拥有并传入**：它的队列要跨 job 存活（`if once:` 的 drain 与最外层
  `finally` 的 close/stats 都在宿主），本模块只 submit。

## ★ seam 分档（本刀把 4 个 patch 目标从 `worker` 迁到本模块）

| 名字 | 解析在 | 为什么 |
|---|---|---|
| `run_job` | **`remote.worker`** | 宿主在调用点读值 ⇒ patch `worker` 仍生效（10 处不改） |
| `job_ready` · `abandon_job` · `release_job` · `report_job_failure` · `start_cancel_watcher` | **`remote.job_round`** | 调用点 100% 在这一轮里，随块搬走 |
| `peek_jobs` · `download_payload` · `PREFETCH_ROUND_SEC` | **`remote.job_round`** | `_prefetch_fill` 一起搬走（其依赖全 ≤ L3） |
| `uploader` · `post_result` | `remote.worker` | `uploader` 宿主建制并跨 job 存活；`post_result` 在宿主构造 uploader 时按调用时解析 |

`worker.py` 仍以 `X as X` 显式转发这些名字（tests / e2e 直接 import 门面）——**但 patch 门面无效**，
请 patch 本模块。这一条由 `tests/remote/test_job_round_split.py` 双向钉住。

★ **本模块顶层零 torch**（与 `train_core` 同款纪律）：`run_job_fn` 是注入的，本模块连 `train_core`
  都不 import。
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import common.runtime
import remote.course_cache as course_cache
from common.logutil import course_tag, tagged
from common.protocol import (
    CLAIM_MODE_BACKUP,
    HEARTBEAT_SEC,
    ROLE_ONLINE,
    CodeChangedError,
    JobCancelledError,
    ProtocolError,
    RetryableError,
    UnreapableChildError,
)
from common.text import exc_tail
from remote.bulk_sched import BULK_P2_PREFETCH, BulkPreemptError
from remote.download import download_payload
from remote.error_report import ErrorReportSpec, report_error
from remote.job_fs import backup_failed_result, cache_payload, read_cached_payload
from remote.job_lifecycle import (
    CancelWatchSpec,
    FailReportSpec,
    _failure_detail,
    abandon_job,
    heartbeat,
    job_ready,
    job_started,
    peek_jobs,
    release_job,
    report_job_failure,
    report_prefetch,
    start_cancel_watcher,
)
from remote.job_spec import RunJobSpec

# 下行腿的**进程模式**代理（2026-10-20）：本模块只拿它做 isinstance 分派（「填充在子进程
# 里？」）与三处调用（`take` / `start_fill` / `stop_fill`）；暂存账、填充循环都在对方那边
# （`payload_proc` L1 / `payload_worker` L5）—— 分层是向下的（本模块 L4 → L1），不反向。
from remote.payload_proc import FillAsk, PayloadProcess
from remote.prefetch import (
    PREFETCH_DEPTH_DEFAULT,
    PREFETCH_UNPACK_DEFAULT,
    PrefetchStore,
    pick_candidates,
    prefetch_worth_it,
)
from remote.result_upload import Outcome, UploaderLike, UploadTask
from remote.wire import _wire_flush, _wire_hit, _wire_totals
from remote.wire import _wire_start as start_wire
from remote.worker_proc import HOT_RELOAD_EXIT, _request_reload


@dataclass(frozen=True)
class RoundOutcome:
    """一轮的结局（宿主读它决定计数 / 退出）。

    * `uploaded` —— 走到了「交回传」（P2.5）。宿主据此 `done += 1` + 复位轮询读数。
    * `ok` —— 本轮算成功（成功路径上才为 True）。
    * `stop` —— 循环该整条退出（CodeChangedError + 无监督器 ⇒ 宿主 `return done`）。
      有监督器时 `_request_reload` 自己 SystemExit(86)，不走这里。
    """

    jid: str
    ok: bool
    uploaded: bool
    stop: bool



#: 预取传输账的合成 job id（预取不属于任何在跑的 job，但又必须记字节——
#: 否则「预取花了多少带宽」只能从 hub 侧对账，而 hub 看到的是同一张脸）。
PREFETCH_WIRE_ID = "prefetch"
#: 预取填充的轮询间隔（秒）：一轮填满后等这么久再问下一次 peek。
PREFETCH_ROUND_SEC = 5.0
#: 预取状态上报失败后的**静默轮数**（≈ 失败后 1 分钟再试）。
#:
#: 为什么需要退避：上报是 best-effort 的**观测腿**，而本轮询的节拍是预取**真活**的节拍——
#: 一条连不通的观测腿若每轮各付一次连接超时，会把预取本身拖慢（实测：地址解析不了时
#: ≈1.6s/轮，四轮就把一次「重试到第 4 次」的现场拖过 5s）。「失败不重试」的语义不变
#: （不写 `ProtocolError`、不动训练），只是把「下一拍」放成「下一分钟」。
PREFETCH_REPORT_BACKOFF_ROUNDS = 12


@dataclass(frozen=True)
class RoundPorts:
    """轮级循环对「控制面 / 下载 / 上报 / 就绪 / 取消环 / 心跳与终局处置」的九条缝（P0-8，2026-12-03 / 12-04）。

    字段缺省是 `None` 而不是把函数对象抄进来：`peek_jobs` 这些名字是本模块的**调用时
    解析**注入面（`test_job_round_split` 与另外 7 个测试文件直接 patch 它们），抄值会让
    既有 patch 静默失效。`None` ⇒ 调用点读模块全局；用例注入则构造显式对象。
    """

    peek: Callable[..., tuple[list[dict], bool]] | None = None
    download: Callable[..., bytes] | None = None
    report: Callable[..., bool] | None = None
    ready: Callable[..., None] | None = None
    cancel_watch: Callable[..., object] | None = None
    #: 心跳线程、`/start` 打点、取消处置的 abandon 与确定性拒绝的失败上报（P0-8 第九十三刀）：
    #: 这四条原先只能 `patch remote.job_round.<名>` 造数 —— 那等于把「一轮里谁负责哪条控制面」
    #: 冻结成 API。缺省语义同上。
    heartbeat: Callable[..., bool] | None = None
    started: Callable[..., None] | None = None
    abandon: Callable[..., None] | None = None
    fail_report: Callable[..., None] | None = None
    #: 还租约回池（瞬时失败 / 机器级停滞 / 热替换三条腿共用，P0-8 第九十六刀）。
    release: Callable[..., None] | None = None
    #: 预取轮询间隔；`None` ⇒ 模块常量 `PREFETCH_ROUND_SEC`。
    round_sec: float | None = None
    #: 传输账起点（轮 wall / 预取轮 wall 共用，P0-8 第一百四十刀）。
    start_wire: Callable[..., None] | None = None


#: 生产缺省端口（全部走调用时解析）。
ROUND: RoundPorts = RoundPorts()


def _course_of(job: dict) -> str:
    """作业归属的**课程名**（只给观测腿上屏用；取不到 ⇒ `''`，不编）。

    为什么不拿 `manifest["course"]`：那是**课程文件正文**（jsonc 文本），不是名字——把它当课名
    发上去，控制台详情页会显示一大段 JSON。取活的返回形状里 `course` 就是课名
    （`job_lifecycle.acquire_job` 的返回键之一，与旧轮询面逐字段兼容）。
    """
    return str(job.get("course") or "").strip()


def _flush_prefetch_round(store: PrefetchStore | PayloadProcess, log: Any) -> None:
    """预取每轮收账：**只剩 wire 传输行**（真搬了字节才有）。

    `prefetch: held=… hits=… misses=… 本轮下载=…MB 会话累计=…MB` 摘要行已退役（2026-10-06，
    用户指令「删除云机 worker 刷屏 log」）：它按轮打，而预取常态是 0 命中 / 0 下载（现场
    `held=0 hits=0 misses=61 本轮下载=0.00MB 会话累计=0.00MB`）⇒ 每轮一行零信息增量。
    字节账本来就在下面这行（本轮真下载时才有），命中账由 S3e 的 `payload=prefetch-hit`
    落在该 job 的 wire 行上——S3f/G6 的读数改成「有事才说话」。

    ★ `wire` 台账必须**在 flush 之前**取：`_wire_flush` 会 `pop` 掉整只桶（wire.py:320），
    而自停判据要的是**会话累计**。被 P1 挤走的半截字节从未入库（不在 `store.downloaded_bytes`），
    所以必须在这里把它登记进 store，否则判据看不见最大的一笔浪费（现场 `preempt=2(wasted 0.25MB)`）。
    """
    _raw_total, _preempt = _wire_totals(PREFETCH_WIRE_ID)
    if _preempt:
        store.note_preempt_wasted(_preempt)  # 桶每轮被 pop ⇒ 这里拿到的是**本轮增量**
    _wire_flush(PREFETCH_WIRE_ID, log)


@dataclass(frozen=True, kw_only=True)
class PrefetchFillSpec:
    """后台预取填充器的全部输入（P0-3 批 E：4 位置 + 6 关键字 → 一个对象）。

    失效面：`base_url` / `token` 是相邻的两个身份串（预取打到别的 hub）；
    `depth` / `unpack_n` 是**两个相邻 int 且语义相近**（一个是深度、一个是解包份数，
    互换后「解包前 N 份」变成「取 N 份」—— 预取窗口白开一轮，而日志里只看到深度变了）；
    `store` 与 `stop` 一个是暂存器、一个是取消点，互换当场 AttributeError，但那是
    运行时才发现。按名字构造后拼错的键当场 TypeError。
    """

    base_url: str
    token: str
    #: 子进程腿降级后传进来的 `PayloadProcess` 会用 `__getattr__` 逐字转发给进程内那份暂存器
    #: （`job_round` 的老分支靠这一条一字不改地接住），所以这里如实写两个形状。
    store: PrefetchStore | PayloadProcess
    stop: threading.Event
    worker_id: str = ""
    role: str = ROLE_ONLINE
    depth: int = PREFETCH_DEPTH_DEFAULT
    unpack_n: int = PREFETCH_UNPACK_DEFAULT
    skip: set[str] | None = None
    log: Any = None


def _payload_via_cache(
    work_dir: Path | None,
    sha: str,
    base_url: str,
    token: str,
    jid: str,
    log: Callable[[str], None],
) -> tuple[bytes, bool]:
    """预取一份 payload：先读内容寻址缓存，未命中才下载并回填；返回 `(payload, fetched)`。

    `fetched=False` = 字节来自本机缓存（零网络，不进 `PrefetchStore` 的网费账）。

    为什么预取腿必须读也写（plan/minimize-payload §4.6/M5）：常态下 payload 字节由本腿取，
    而 claim 的 staged 快路径（`_ensure_payload` 见 `staged_dir` 直接返回）永不碰这份缓存
    ⇒ 只靠关键下载写它，缓存对「预取拿到的那份语料」永远是空的，代码更新重启后重领同一
    job 就再付一整份（2026-12-02 云机现场 18.11MB）。

    单独成函数：`_prefetch_fill` 已顶到 150 行形状预算，而「字节从哪来」与「下完怎么暂存/
    解包」本就是两件事。
    """
    cached = (
        read_cached_payload(work_dir, sha, log=log) if (work_dir is not None and sha) else None
    )
    if cached is not None:
        _wire_hit(PREFETCH_WIRE_ID, "payload", "cache")
        log(f"prefetch {jid[:8]}: payload 缓存命中（{len(cached) / 1048576:.1f}MB）——零下载")
        return cached, False
    payload = (ROUND.download or download_payload)(
        base_url,
        token,
        jid,
        bulk_prio=BULK_P2_PREFETCH,
        wire_jid=PREFETCH_WIRE_ID,  # 账记在合成 id 上，不污染在跑 job 的账
        # prefetch 是后台预热：逐进度/重抽日志全进总账（wire flush 的 `reroll=`
        # `failed=` `phases`——用户 2026-10-28 报障：prefetch 阶段哗哗刷十几行）。
        # 这里吞掉 `下载中`/`re-roll` 噪声，只放行异常（BulkPreempt/协议错误由
        # 外层 catch 单独打，不经此包装器）。正式 job 走别的 log 路径，不受影响。
        log=lambda m, _j=jid: (
            None
            if any(_k in m for _k in ("下载中", "re-roll"))
            else log(f"prefetch {_j[:8]}: {m}")
        ),
    )
    # 回填缓存：下一轮（或重启后的同一个 job）命中即零下载。
    if work_dir is not None:
        cache_payload(work_dir, sha, payload, log=log)
    return payload, True


def _prefetch_fill(spec: PrefetchFillSpec) -> None:
    """后台填充软持有队列（P2）：`peek`（控制面，无副作用）→ **P2** 下载 → 暂存。

    与 `run_job` **重叠**运行——这就是预取的全部价值所在（§0：串行把 GPU 饿死在传输上）。
    三条纪律：

      · 下载一律走 `bulk_prio=BULK_P2_PREFETCH`：**可被 P1 关键传输当场打断**（丢半截，
        幂等重下）。预取不该有能力拖慢在跑的 job 或控制环。
      · 失败**不是失败**：被挤走/404/瞬时错误 → 就地丢掉、记一行、下一轮再来。
        **绝不**进 `ProtocolError`/`report_job_failure`（否则网络抖动会被报成节点故障）。
      · 预取只走 `download_payload` 一条路：minimize-payload 的 omit 协商落在那个函数里，
        预取落地后**自动继承**；在这里另写一个「整包 GET」就是把已瘦身的部分又吹回去。

    解包（plan/prefetch-stage-unpack §2.3）：peek 顺序里的**前 `unpack_n` 份**顺手解好
    （`store(unpack=True)`）——这半场今天是关键路径（`download.py:753`），而这里的窗口是
    上一轮的 PPO（32–35s）。`unpack_n=0` = 只存字节 = 改造前的旧行为（回退档）。
    """
    base_url, token, store, stop = spec.base_url, spec.token, spec.store, spec.stop
    worker_id, role, depth, unpack_n = (
        spec.worker_id,
        spec.role,
        spec.depth,
        spec.unpack_n,
    )
    skip = spec.skip or set()
    log = spec.log or (lambda _m: None)
    #: payload 内容寻址缓存的根：暂存区就住在 `work_dir/prefetch`（`PrefetchStore.root`），
    #: 父目录即 `job_fs.cache_payload` / `read_cached_payload` 的 `work_dir` 口径。
    #: 生产两种形状都有 `root`（进程内 store；降级后的 `PayloadProcess` 逐字转发给本机那份）；
    #: 第三方/测试桩可能没有 ⇒ 拿不到就**跳过缓存**（退回 2026-12-02 之前的行为），不拿它是
    #: 必需项——填充器的本职是取字节，缓存是优化，不能因为一个属性缺席就让整条腿崩。
    root = getattr(store, "root", None)
    work_dir = Path(root).parent if root is not None else None
    #: 上一拍**成功**上报的规范化快照（`None` = 还没报过 ⇒ 首轮无条件报一次）。
    #: 为什么首轮必报：hub 的表是进程内存（重启即清），worker 不重报就会让面板永久少一行
    #: ——「形状未变不发」的前提是「对面已经有一份」。失败不落账 ⇒ 下一拍自然再试一次。
    reported: dict | None = None
    #: 上报失败后的静默倒计时（见 `PREFETCH_REPORT_BACKOFF_ROUNDS`）。
    report_backoff = 0
    round_sec = ROUND.round_sec if ROUND.round_sec is not None else PREFETCH_ROUND_SEC
    while not stop.is_set():
        # ── 会话级自停（plan/aistudio-transfer-hardening §3.1）─────────────────
        # 判据是纯函数（`prefetch_worth_it`），这里只负责「问一次 + 停 + 说清为什么」。
        # ★ 必须**在 peek 之前**判：自停后连 peek 都不发（peek 本身也在抢控制面，
        #   11:00:00 那行 TimeoutError 就是证据）；否则省下的只是字节、排队还在。
        # ★ 必须是**可观测地关**：静默不预取会被后人读成 bug（两次事故教训）。
        _st = store.stats()
        if not prefetch_worth_it(
            prefetched=int(_st["prefetched"]),
            taken=int(_st["taken"]),
            white_bytes=int(_st["white_bytes"]),
        ):
            log(
                f"预取自停：白传 {_st['white_bytes'] / 1048576:.2f}MB / 命中 "
                f"{_st['taken']}/{_st['prefetched']}（门槛 <1:3 且白传≥3MB）"
                "——机制保留，--prefetch-depth 可重开"
            )
            return
        try:
            peeked = (ROUND.peek or peek_jobs)(
                base_url,
                token,
                worker_id=worker_id,
                role=role,
                n=max(1, int(depth)),
                log=None,  # 预取的 peek 不进 poll 告警节流表（同一 url 会互相压报）
            )
        except Exception as e:
            log(f"prefetch: peek 失败（{type(e).__name__}）——{round_sec:.0f}s 后再试")
            stop.wait(round_sec)
            continue
        # ★BC 独占（2026-11-12 用户口径）：预取**一律不碰 BC 课程**。hub 侧（课程锁）
        # 已经把「别人正在训练的那门 BC」从 peek 候选中滤掉；这一层再按 kind 兜底，
        # 保证即使旧 hub / 锁刚写下的窗口里，也不会白传一整份 BC payload。
        cands = [
            c for c in (peeked[0] if peeked else []) if str(c.get("kind") or "") != "bc"
        ]
        picked = pick_candidates(cands, held=store.held(), skip=skip, depth=depth)
        if picked:
            # R8/M7（2026-10-13，plan/body-transfer-guard-v2 §4-M7）：`wall` 从**开始请求第一份**
            # 起算 —— 否则排队那几分钟既不进 `wall` 也不进 phases，读账时 `wait=` 与 `wall=`
            # 割裂（现场 P2：`wait=290.1s` 而 `wall=2.6s`）。空轮**不**标：预取常态是 0 候选，
            # 每轮多一行零信息的 wire 行就是刷屏（2026-10-06 用户令删过同类噪声）。
            (ROUND.start_wire or start_wire)(PREFETCH_WIRE_ID)
        for i, cand in enumerate(picked):
            if stop.is_set():
                break
            jid = str(cand["job_id"])
            sha = str(cand.get("payload_sha256") or "")
            # 观测面（plan/dashboard-ppo-live-rows）：这一份开始下了——只影响上报快照，
            # 不参与去重/命中（`held()` 仍只看已入库的那份）。
            store.begin(jid, cand)
            try:
                payload, fetched = _payload_via_cache(
                    work_dir, sha, base_url, token, jid, log
                )
            except BulkPreemptError as e:
                log(f"prefetch {jid[:8]}: {e}")
                continue
            except (ProtocolError, RetryableError, CodeChangedError) as e:
                log(f"prefetch {jid[:8]}: 放弃（{type(e).__name__}）——预取失败不算失败")
                continue
            except Exception as e:
                log(f"prefetch {jid[:8]}: 放弃（{type(e).__name__}: {e}）")
                continue
            finally:
                # 成功与**每一条**失败路径都摘掉「正在下载」（`end` 幂等）——不靠各分支自觉，
                # 否则失败的那份会永远挂在面板上装成「还在下」。
                store.end(jid)
            # 前 N 份顺手解包（`unpack=False` 的那几份保持旧字节形状；plan §2.3 的风险闸）。
            # 日志带**档位 + 命中索引**（plan §2.4 的档位读数，评审 P2-1）：§7-2 的「−2s」要归因到
            # 「命中的就是被解的那几份」，没有索引这一列，收益与白解包分不开。
            want_unpack = i < int(unpack_n)
            store.store(jid, payload, cand, unpack=want_unpack, fetched=fetched)
        # 预取状态上报（plan/dashboard-ppo-live-rows）：规范化形状没变就不发 HTTP
        # （常态 0 命中/0 下载 ⇒ 一个进程生命周期只发首轮那一笔）。
        snap = store.snapshot()
        if snap != reported:
            if report_backoff > 0:
                report_backoff -= 1
            elif (ROUND.report or report_prefetch)(
                base_url, token, snap, worker_id=worker_id, log=log
            ):
                reported = snap
            else:
                report_backoff = PREFETCH_REPORT_BACKOFF_ROUNDS
        _flush_prefetch_round(store, log)
        stop.wait(round_sec)
    _flush_prefetch_round(store, log)  # 收尾：最后一次没有等满一轮的也上账


prefetch_fill = _prefetch_fill


def settle_result(
    jid: str,
    out: Outcome,
    wall_end: float,
    *,
    uploader: UploaderLike,
    log: Callable[[str], None],
) -> None:
    """回传落定：**把本 job 的传输账收在这一刻**（P2.5）。

    账必须等到这里才收：`out` 的字节/秒是 `post_result` 内部记的，而 async 下它发生
    在关键路径之后 —— 提前 flush 会把回传读成 0s（那正是最该看见的一段）。
    `wall_end` 只在 async 下传（sync = 回传就在关键路径里，口径不变）。

    `job … done — result accepted / lost the race / backup 副本被拒` 结算行已退役（2026-10-06，
    用户指令「删除云机 worker 刷屏 log」）：每个 job 已有一行 wire 账（含 `result=` 段与
    `out=` 阶段），而两种非成功结局各自有更响亮的一行（`result POST 409（…）` /
    `result POST 403（…）`，见 `job_lifecycle.post_result`）；hub 侧另有一行受理记录。
    `out` 仍在签名里（`on_settled` 回调形状），不再是日志输入。
    """
    # `off_critical_path`（而不是 `mode == "async"`）：进程模式（`UploaderProcess`）同样是
    # 「回传不占关键路径」，`mode` 只说明实现身份（2026-10-20，plan/ppo-worker-transfer-isolation）。
    _wire_flush(jid, log, wall_end=wall_end if uploader.off_critical_path else None)


#: W2（plan/ppo-worker-wallclock §4.4）：`/jobs/{id}/start` 的线程化预算。
#:
#: 为什么不用 15s（= `job_lifecycle.job_started` 的缺省 timeout）：join 卡在 `job_ready()`
#: **之前**，15s 会把「算完待回传」这个**重复抑制**信号压后 15s —— 正好放大它要防的那种
#: 「备份副本重算一整轮」的窗口。线程自己的 HTTP 也必须短于 join，否则超时后的同步
#: 补发会与仍在飞的请求并发（同一 job 打两次 `/start`）。
START_TIMEOUT_SEC = 3.0
START_JOIN_SEC = 3.5
#: 线程路径超过这个耗时补一行日志（`ppo_start_ms` 的 p95 读数；稳态基本不会出现）。
START_SLOW_MS = 800.0


class _StartBeacon:
    """把 `POST /jobs/{id}/start` 挪出准备段关键路径（W2）。

    形态：线程发 + `job_ready()` 之前 `settle()`。happy path 上 PPO 要跑 ~24s ⇒ join 为 0，
    `computing_at` 的落库时刻与同步版**同一时刻**（都早于 ready）⇒ hub 侧掉队阈值一行不改
    （它是 `store_scheduling` 里 `computing_elsewhere_since` 的唯一时基）。

    ★ 失败路径（2026-10-21）：join 超时/线程报错 ⇒ **先 ready**（重复抑制优先）再同步补发
    一次；仍失败只记一行 —— `job_started` 自己不抛（2026-11-14 起它失败时会打一行，但那是
    **日志**不是异常），所以「失败」只能靠本类的 `ok` 位判，不能靠异常。**绝不阻塞 PPO。**
    """

    __slots__ = ("_fn", "_rt", "_thread", "ms", "ok")

    def __init__(self, fn: Callable[[], None]) -> None:
        self._fn = fn
        #: 这条「已开跑」的旁证线程归这里（`ppo-start-run`）：它的毫秒数会进 A/B 读数，
        #: 名字在转储里要能一眼认出来。
        self._rt = common.runtime.Runtime(scope="ppo-start")
        self._thread: threading.Thread | None = None
        self.ms = 0.0
        self.ok = False

    def start(self) -> None:
        t0 = time.time()

        def _run() -> None:
            try:
                self._fn()
                self.ok = True
            except Exception:  # job_started 不抛；这里只兜「未来改了实现」
                self.ok = False
            finally:
                self.ms = (time.time() - t0) * 1000.0

        self._thread = self._rt.thread(_run, name="run", daemon=True)

    def settle(self, timeout: float = START_JOIN_SEC) -> bool:
        if self._thread is None:
            return True  # 没发过（备份副本）⇒ 不算失败
        self._thread.join(timeout)
        # `ok` 只在 `fn` 返回**之后**才置位 ⇒ 它已经是「落地了」的充分判据；
        # 不再叠 `is_alive()`（那只会在 fn 刚返回、线程还没完全退出的几微秒里误报失败，
        # 进而多打一次 `/start`）。
        return self.ok


@dataclass(frozen=True, kw_only=True)
class JobRoundSpec:
    """`run_one_round` 的旋钮袋（P0-3：21 参 → 一个对象）。

    入参按角色分档（与函数文档同口径）：作业身份（`job` / `part_dir` / `code_cache_dir` /
    `pf_store` / `polls_since_accept`）· 传输身份（`base_url` / `token` / `worker_id`）·
    训练旋钮（`device` / `torch_threads` / `epoch_mult` / `echo` / `role` /
    `prefetch_depth` / `prefetch_unpack`）· 上报与生命周期（`restart_argv` / `uploader` /
    `log`）· 注入点（`run_job_fn`）。

    旧位置表里 `base_url` / `token` / `job` 之后全是关键字，但调用点有 20 个关键字要逐名
    对齐：漏一个只在走到那条分支才 `NameError`，名字写错更是静默落到默认值（如 `role`
    错成 online）。spec 让“漏传必填”在构造时就报。
    """

    base_url: str
    token: str
    job: dict
    part_dir: Path
    code_cache_dir: Path | None
    pf_store: PrefetchStore | PayloadProcess | None
    polls_since_accept: int
    worker_id: str
    device: str
    torch_threads: int
    echo: bool
    restart_argv: list[str] | None
    prefetch_depth: int
    uploader: UploaderLike
    run_job_fn: Callable[[RunJobSpec], dict]
    log: Callable[[str], None]
    #: R0（M0）身份映射的根（= `--cache-dir` 或 work_dir，与 `blob_root.parent` 同源）。
    #: None ⇒ 不确认/不作废（只跑测试/旧调用方的形状），逐字节旧行为。
    cache_root: Path | None = None
    #: ★ 2026-10-26：训练侧放大 —— PPO 每轮更新遍数 × N（缺省 1.0 = manifest 原样）。
    #: 纯执行面旋钮，原样交给宿主的 `run_job_fn`（本模块不认识它的语义）。
    epoch_mult: float = 1.0
    #: ★ 2026-10-27（评审）：PPO 训练框架（`""`/auto/torch/paddle，空串 = auto）。与
    #: `epoch_mult` 同一条路：纯执行面旋钮，原样转交给 `run_job_fn`。
    backend: str = ""
    role: str = ROLE_ONLINE
    prefetch_unpack: int = PREFETCH_UNPACK_DEFAULT


def run_one_round(spec: JobRoundSpec) -> RoundOutcome:
    """取活后的一整轮：旁路线程组 → `run_job_fn` → 交回传 → 收尾。

    **入参分档**（`JobRoundSpec` 的 21 个字段全是「宿主已经定好的事实与旋钮」，按角色读）：

      · 作业身份 —— `job` · `part_dir` · `code_cache_dir` · `pf_store` · `polls_since_accept`；
      · 传输/身份 —— `base_url` · `token` · `worker_id`；
      · 训练旋钮 —— `device` · `torch_threads` · `epoch_mult` · `echo` · `role` · `prefetch_depth` · `prefetch_unpack`；
      · 上报与生命周期 —— `restart_argv`（热替换）· `uploader` · `log`；
      · **注入点** —— `run_job_fn`（不能反向 import `worker`）。

    被明确**排除**在签名外的宿主概念：`multi`（宿主的「多 hub」）—— 它唯一的用处是
    `code_cache_dir=shared_code_cache if multi else None`，所以由宿主算好再传（本模块不知道
    有几个 hub，也不该知道）。`done` / `_polls_since_accept` 是宿主的账，从 `RoundOutcome` 回读。

    失败语义（与搬移前逐字一致）：取消 = 零回传零 fail；瞬时失败 = `release_job` 回池；
    **机器级停滞**（`UnreapableChildError`，2026-09-25）= 同一处置但**自己一行**（「机器级」
    那一档必须能从日志里看出来）；确定性拒绝 = `report_job_failure`（终局）；其它 = 只 log
    （幂等重拉）。
    """
    # 旧签名 21 参 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
    base_url, token, job = spec.base_url, spec.token, spec.job
    part_dir, code_cache_dir = spec.part_dir, spec.code_cache_dir
    pf_store, polls_since_accept = spec.pf_store, spec.polls_since_accept
    worker_id, device = spec.worker_id, spec.device
    torch_threads, echo = spec.torch_threads, spec.echo
    restart_argv, prefetch_depth = spec.restart_argv, spec.prefetch_depth
    uploader, run_job_fn = spec.uploader, spec.run_job_fn
    log, cache_root = spec.log, spec.cache_root
    epoch_mult, backend, role = spec.epoch_mult, spec.backend, spec.role
    prefetch_unpack = spec.prefetch_unpack

    manifest = job.get("manifest") or {}
    # ★2026-11-13（用户口径）：云端 GPU worker 一机多课，而 jid 是幂等键的哈希 ⇒ 只看 jid
    # 分不出正在训练的是哪门课。**一个 job 的每一行日志**（claim / 准备完成 / PPO 心跳 /
    # 失败回报）都带上课程名；`course_name` 缺席 = 空串，旧行逐字节不变（见 `course_tag`）。
    # ⚠ 预取腿必须用**未包装**的那份：它下的是**下一份**活（可能是另一门课），带上本 job 的
    #   课程名就是谎报归属（而这些行本来就自带 `prefetch <jid8>` 标签）。
    pf_log = log
    log = tagged(log, course_tag(manifest))
    ctx = _Round(
        base_url=base_url,
        token=token,
        job=job,
        part_dir=part_dir,
        code_cache_dir=code_cache_dir,
        pf_store=pf_store,
        polls_since_accept=polls_since_accept,
        worker_id=worker_id,
        cache_root=cache_root,
        device=device,
        torch_threads=torch_threads,
        epoch_mult=epoch_mult,
        backend=backend,
        echo=echo,
        restart_argv=restart_argv,
        role=role,
        prefetch_depth=prefetch_depth,
        prefetch_unpack=prefetch_unpack,
        uploader=uploader,
        run_job_fn=run_job_fn,
        log=log,
        pf_log=pf_log,
    )
    ctx.start()
    return ctx.run()


@dataclass
class _Round:
    """一轮取活后的全部状态：`start` 装配旁路线程，`run` 执行并按四档处置失败。"""

    # 宿主已定好的事实与旋钮
    base_url: str
    token: str
    job: dict
    part_dir: Path
    code_cache_dir: Path | None
    pf_store: PrefetchStore | PayloadProcess | None
    polls_since_accept: int
    worker_id: str
    cache_root: Path | None
    device: str
    torch_threads: int
    epoch_mult: float
    backend: str
    echo: bool
    restart_argv: list[str] | None
    role: str
    prefetch_depth: int
    prefetch_unpack: int
    uploader: UploaderLike
    run_job_fn: Callable[[RunJobSpec], dict]
    log: Callable[[str], None]
    #: 预取腿的日志出口（**不带**本 job 的课程前缀：它下的是下一份活，可能属于另一门课）。
    pf_log: Callable[[str], None]
    # 本轮运行期状态（start 装配、run 收尾）
    jid: str = ""
    job_it: int = 0
    lease_token: str = ""
    claim_mode: str = "ok"
    preloaded: dict | None = None
    pf_proc: PayloadProcess | None = None
    pf_thread: threading.Thread | None = None
    pf_stop: threading.Event = field(default_factory=threading.Event)
    hb_stop: threading.Event = field(default_factory=threading.Event)
    hb_thread: threading.Thread | None = None
    cancel: threading.Event = field(default_factory=threading.Event)
    watch_stop: threading.Event = field(default_factory=threading.Event)
    t_ppo0: float = 0.0
    beacon: _StartBeacon | None = None
    job_ok: bool = False
    stop: bool = False
    uploaded: bool = False

    def start(self) -> None:
        """取活后的旁路装配：预取填充 / 心跳 / 取消环 / 开算打点。"""
        self.jid = self.job["job_id"]
        manifest = self.job.get("manifest") or {}
        # 本轮的 it（回传失败备份的文件名要它；§3.6）：hub 派的 job 必带，缺了就算 0。
        self.job_it = int(manifest.get("it") or 0)
        # ★2026-11-12（用户口径）：BC 是整门课独占的长跑——训练期间**不起预取**。
        # 预取的下行腿会抢带宽，而 BC 占用的是整张卡/整门课，下一个 job 也不该在它跑着时
        # 提前下别人的 payload（尤其 PPO：那会白传一整份，还可能与另一个 worker 抢课）。
        _is_bc = str(manifest.get("kind") or "") == "bc"
        (ROUND.start_wire or start_wire)(self.jid)  # 阶段占比（in/out/ppo/other）的 wall 从 claim 起算
        self.lease_token = str(self.job.get("lease_token", "") or "")
        self.claim_mode = str(self.job.get("status") or "ok")  # ok（独占）| backup（无租约副本）
        self.log(
            f"job {self.jid} claimed [mode={self.claim_mode}]"
            + ("" if self.lease_token else "（无租约：先回传者胜，后到者 409 丢弃）")
            + f" — downloading payload ({self.polls_since_accept} polls since last accepted result)"
        )
        # 心跳线程仅在有租约时启动（P3b 独占 hub 下发 lease_token；无租约
        # （旧 hub/§343 时代）则不续租，结果胜负由首写锁定决定）。
        # job 执行期间 60s 周期续租（长 job 靠它活过 CLAIM_TTL_SEC），job 结束 join。
        # ---- P2 预取填充（后台，与下面的 run_job 重叠）：PPO_A 跑着的时候下载 B ----
        # 命中即零下载开算（`preloaded` 接缝）；未命中就是「先串行下载关键 payload」，
        # 用命中率压掉空转。填充线程与 job 同生命周期（job 结束就停，绝不留常驻线程）。
        self.preloaded: dict | None = None
        self.pf_stop = threading.Event()
        self.pf_thread: threading.Thread | None = None
        #: 本轮的预取填充与心跳两条旁证线程归这里（`job-<jid前8>-pf` / `-hb`）：
        #: 与 job 同生命周期（结束就在 finally 里 join），不是常驻线程。
        rt = common.runtime.Runtime(scope=f"job-{self.jid[:8]}")
        # 下行腿在**哪**跑（2026-10-20，plan/ppo-worker-transfer-isolation 的下行半场）：
        # `PayloadProcess` 且**未降级** ⇒ 填充在子进程里（这里只下一道 `fill` 命令）；
        # 其余（`PrefetchStore` / 降级后的 `PayloadProcess`）⇒ 旧的进程内填充线程。
        # 降级后 `pf_proc.fills_out_of_process` 会翻成 False，而它自己的 `__getattr__` 把
        # `store`/`held`/`begin`… 逐字转给进程内那份 ⇒ 下面的旧分支一字不改就能接。
        self.pf_proc = self.pf_store if isinstance(self.pf_store, PayloadProcess) else None
        if self.pf_store is not None:
            got = self.pf_store.take(self.jid)
            want_sha = str((self.job.get("manifest") or {}).get("payload_sha256") or "")
            if got is not None and (not want_sha or str(got.get("blob_sha")) == want_sha):
                # 两种形状分派（plan §2.2）：staged ⇒ **只交路径**，搬入在 `_ensure_payload`
                # （它晚于 `run_job` 的 `_result.json` 复用检查——在这里动 job 目录会把那份缓存删掉）。
                if "staged_dir" in got:
                    self.preloaded = {
                        "staged_dir": str(got["staged_dir"]),
                        "payload_nbytes": int(got["payload_nbytes"]),
                        "unpack_sec": float(got["unpack_sec"]),
                    }
                else:
                    self.preloaded = {"payload_zip": got["payload_zip"]}
                # S3e：命中在这一刻才算数（零下载开算）——**不能在 `_ensure_payload` 的 preloaded
                # 分支打点：那条分支同样服务 push 腿，会把 push 标成预取命中。
                _wire_hit(self.jid, "payload", "prefetch")
            elif got is not None:
                # 暂存副本与 claim 到的这份不是同一字节（hub 换过 job）：丢弃，走关键下载。
                self.log(f"job {self.jid}: 预取副本 sha 与 claim manifest 不符——丢弃走关键下载")
                self.pf_store.drop(self.jid)  # staged 形状的暂存目录也要一起清（drop 连 _handoff 一起清）
            if _is_bc:
                # BC 独占：本轮**不起填充**（`take(jid)` 已在上方——上一轮若真暂存了本 job
                # 的字节，照样零下载开算；但不再为下一份预热任何东西）。
                pass
            else:
                # 先试子进程（下行腿已在进程外：网络 + 解包都不抢训练线程的 GIL）。
                # `start_fill` 返回 False = 没交出去（子进程已降级/死了）：就地回退到进程内线程，
                # 预取是提前量 —— 它没有自己的失败面（`prefetch.py` 头部 §2）。
                remote_ok = bool(
                    self.pf_proc is not None
                    and self.pf_proc.fills_out_of_process
                    and self.pf_proc.start_fill(
                        FillAsk(
                            base_url=self.base_url,
                            token=self.token,
                            worker_id=self.worker_id,
                            role=self.role,
                            depth=self.prefetch_depth,
                            unpack_n=self.prefetch_unpack,
                            skip={self.jid},
                            log=self.pf_log,
                        )
                    )
                )
                if not remote_ok:
                    self.pf_thread = rt.thread(
                        prefetch_fill,
                        PrefetchFillSpec(
                            base_url=self.base_url,
                            token=self.token,
                            store=self.pf_store,
                            stop=self.pf_stop,
                            worker_id=self.worker_id,
                            role=self.role,
                            depth=self.prefetch_depth,
                            unpack_n=self.prefetch_unpack,
                            skip={self.jid},
                            log=self.pf_log,
                        ),
                        name="pf",
                        daemon=True,
                    )
        self.hb_stop = threading.Event()
        self.hb_thread = None
        if self.lease_token:

            def _hb_loop() -> None:
                while not self.hb_stop.wait(HEARTBEAT_SEC):
                    (ROUND.heartbeat or heartbeat)(self.base_url, self.token, self.jid, self.lease_token)

            self.hb_thread = rt.thread(_hb_loop, name="hb", daemon=True)
        self.job_ok = False
        self.stop = False  # CodeChangedError + 无监督器 ⇒ 整条循环退出（宿主据此 `return done`）
        self.uploaded = False  # P2.5：本 job 有没有走到「交回传」（没走到 = finally 里照旧 flush）
        # 取消环（2026-09-22）：唯一硬取消信号 = `landed`（结果已落盘）。backup 副本与
        # 掉队重领者都可能正在算一份**别人已经赢下**的 job——停算的收益是省一张卡的 GPU，
        # 代价是每 1.5s 一个 P0 小包。取消点在 epoch 边界（<20s），实测值进 cancel_latency_s。
        self.cancel = threading.Event()
        self.watch_stop = threading.Event()
        (ROUND.cancel_watch or start_cancel_watcher)(
            CancelWatchSpec(
                base_url=self.base_url,
                token=self.token,
                jid=self.jid,
                stop=self.watch_stop,
                cancelled=self.cancel,
                log=self.log,
            )
        )
        self.t_ppo0 = time.time()
        self.beacon = (
            None
            if self.claim_mode == CLAIM_MODE_BACKUP
            else _StartBeacon(
                lambda: (ROUND.started or job_started)(
                    self.base_url, self.token, self.jid, worker_id=self.worker_id, timeout=START_TIMEOUT_SEC
                )
            )
        )

    def _execute(self) -> None:
        """跑活 → 就绪 → 交回传（成功路径；失败由 `run` 的四档处置接管）。"""
        self.result = self.run_job_fn(
            RunJobSpec(
                base_url=self.base_url,
                token=self.token,
                job=self.job,
                work_dir=self.part_dir,
                device=self.device,
                torch_threads=self.torch_threads,
                epoch_mult=self.epoch_mult,
                backend=self.backend,
                echo=self.echo,
                code_cache_dir=self.code_cache_dir,
                lease_token=self.lease_token,
                preloaded=self.preloaded,  # P2 命中面：有它则 payload 段零网络
                log=self.log,
                should_cancel=self.cancel.is_set,
                # ★ 备份副本（`mode=backup`，无租约）**不打** computing_at：那份「PPO 真启动」的
                # 时基是**主副本**的（掉队阈值认它），备份打一下就把主人的掉队时钟重置成自己的
                # 开算时刻（`/start` 会覆写 `_computing` 与 `_claimed` 的 worker）——那正是
                # 2026-10-06 要逃的那种「掉队救援被自己人压住」的形状。旧行为（有租约）逐字不变。
                # W2：通道改成线程（`_beacon.start`），落地在下面的 `job_ready()` 之前。
                on_ppo_start=None if self.beacon is None else self.beacon.start,
            )
        )
        # 算完待回传（P0 小包）：只降别人的优先级（低档备份保险），**永不**触发取消。
        # 备份副本不报身份：`set_ready` 会顺手写这份 job 的 `_last_heartbeat`，而那个字段是
        # 主人孤儿判据（`_lease_state`）的输入——备份的一次「算完了」不该把主人的静默洗白。
        # W2：`computing_at` 必须在 ready 之前落地（线程 + 超时回退，见 `_StartBeacon`）。
        # 失败时**先 ready**（重复抑制优先），再同步补发一次；仍失败也不阻塞这条腿。
        _start_ok = True if self.beacon is None else self.beacon.settle()
        (ROUND.ready or job_ready)(
            self.base_url,
            self.token,
            self.jid,
            worker_id="" if self.claim_mode == CLAIM_MODE_BACKUP else self.worker_id,
        )
        if self.beacon is not None:
            if not _start_ok:
                self.log(
                    f"job {self.jid}: /start 线程 {self.beacon.ms:.0f}ms 未落地 ⇒ ready 后同步补发"
                    "（ppo_start_failed=1，不阻塞 PPO）"
                )
                (ROUND.started or job_started)(
                    self.base_url, self.token, self.jid, worker_id=self.worker_id, timeout=START_TIMEOUT_SEC
                )
            elif self.beacon.ms >= START_SLOW_MS:
                self.log(f"job {self.jid}: /start 落地 {self.beacon.ms:.0f}ms（慢于 {START_SLOW_MS:.0f}ms）")
        # ★ 关键路径到此为止（P2.5 异步回传）：回传不再占着算力等。交给上传线程，
        #   主循环立刻去领下一份——而下一份的字节多半已被预取到本地（P2），两者
        #   资源不相交（链路 vs CPU/GPU），天然可叠。
        #   用户口径（2026-09-22）：双课程交错已把 rollout/PPO 填满，所以「缩掉关键
        #   路径上的传输」是唯一的胜法；而 `out` 25s > `in` 15s，正是最大的一块。
        _t_ready = time.time()

        def _on_settled(_j: str, _out: Outcome, _t: float = _t_ready) -> None:
            """绑住本 job 的 `wall_end`（默认参数而非闭包变量——B023 的口径）。

            ★ §3.6（用户第 1 条后半句）：回传**失败**时才把那一份备份到 `<job_dir>/backup/`
            ——尽力而为：只 WARN、不改 job 状态、不进任何门禁（`backup_failed_result` 自己也不抛）。
            常态（成功）= 一个字节都不多写（`_persist_result` 的本地盘路径逐字不变）。
            ⚠ 回调跑在**上传线程**里（sync 模式则在主线程），所以它绝不能抛：
            `backup_failed_result` 自带兜底，`ResultUploader._settle` 另有一层。
            """
            settle_result(_j, _out, _t, uploader=self.uploader, log=self.log)
            if not _out.ok:
                backup_failed_result(self.part_dir, _j, self.result, it=self.job_it, log=self.log)
            # ---- R0（M0）：身份映射的**受理确认/作废**（2026-10-14，plan/wire-diet.plan.md §3 R0）----
            # 只有「本份被 hub 受理」才能把本机这份产物当成 hub 权威链的延续点——
            # 200/403/409/其它的判据与理由单点在 `course_cache.settle`（本行只转述结论）。
            if self.cache_root is not None:
                course_cache.settle(
                    self.cache_root,
                    course_cache.course_fp_of(self.job),
                    _j,
                    status=_out.status,
                    log=self.log,
                )

        self.uploader.submit(
            UploadTask(
                jid=self.jid,
                base_url=self.base_url,
                token=self.token,
                result=self.result,
                lease_token=self.lease_token,
                claim_mode=self.claim_mode,
                worker_id=self.worker_id,
                on_settled=_on_settled,
            )
        )
        self.uploaded = True
        # 口径微调（P2.5）：async 下此刻还不知道 hub 收没收，所以这一格的含义从
        # 「距上次**被接受**」变成「距上次**产出结果**」（收没收看落定行/收尾行）。
        # 它是存活日志里的诊断读数（是不是在疯狂轮询却不产活），不是判据。
        self.job_ok = True

    def run(self) -> RoundOutcome:
        """执行本轮并收尾；返回宿主读的结局。"""
        try:
            self._execute()
        except JobCancelledError as e:
            self._drop_cancelled(e)
        except UnreapableChildError as e:
            self._release_unreapable(e)
        except RetryableError as e:
            self._release_retryable(e)
        except CodeChangedError as e:
            self._maybe_reload(e)
        except ProtocolError as e:
            self._report_rejected(e)
        except SystemExit as e:
            self._report_exit(e)
        except Exception as e:
            self._report_crash(e)
        finally:
            self._wrap_up()
        return RoundOutcome(
            jid=self.jid, ok=self.job_ok, uploaded=self.uploaded, stop=self.stop
        )

    def _drop_cancelled(self, e: JobCancelledError) -> None:
        """唯一正确的取消处置（§2.4）：零回传 / 零 fail / abandon。"""
        # ★ 绝不能落到 `_release_retryable`（= 把别人已赢下的活 release 回池）
        #   或 `_report_rejected`（= 把合法放弃报成确定性失败 ⇒ 训练停腿）。
        self.log(
            f"job {self.jid} CANCELLED: {e} — 停算丢弃（零回传/零 fail），"
            f"cancel_latency_s={time.time() - self.t_ppo0:.1f}"
        )
        (ROUND.abandon or abandon_job)(
            self.base_url, self.token, self.jid, worker_id=self.worker_id, reason="landed"
        )

    def _release_unreapable(self, e: UnreapableChildError) -> None:
        """机器级停滞：还租约立即重领重投；**不报 job 失败**（不能记在内容头上）。"""
        # ★ 必须排在 `_release_retryable` 之前——它是 RetryableError 的子类，落到那条上
        #   日志会退化成「瞬时失败」，现场就看不出「机器级」这一档（2026-09-25 二次取证）。
        # 处置 = 立即还租约、立即重领重投：不睡（云机按分钟计费）、不报
        # `report_job_failure`（会把机器问题记到内容上 ⇒ 训练停腿）、不计毒包。
        self.log(
            f"job {self.jid} 机器级停滞（子进程收不了尸）: {e} — release 租约立即重领"
            "重投同一份活（不睡/不报失败/不计毒包，云机不停）"
        )
        report_error(
            ErrorReportSpec(
                base_url=self.base_url,
                token=self.token,
                reason=f"{type(e).__name__}: {e}",
                detail=exc_tail(e),
                component="ppo-worker",
                course=_course_of(self.job),
                job_id=self.jid,
                it=self.job_it,
                severity="warn",
                worker_id=self.worker_id,
                log=self.log,
            )
        )
        (ROUND.release or release_job)(self.base_url, self.token, self.jid, self.lease_token, log=self.log)

    def _release_retryable(self, e: RetryableError) -> None:
        """瞬时失败（网络/5xx/传输损坏）：主动还租约立即回池。"""
        self.log(f"job {self.jid} 瞬时失败: {e} — release 租约回池，立即可重领")
        # 观测腿：连发时它是「这台机器有问题」的唯一信号。
        report_error(
            ErrorReportSpec(
                base_url=self.base_url,
                token=self.token,
                reason=f"{type(e).__name__}: {e}",
                detail=exc_tail(e),
                component="ppo-worker",
                course=_course_of(self.job),
                job_id=self.jid,
                it=self.job_it,
                severity="warn",
                worker_id=self.worker_id,
                log=self.log,
            )
        )
        (ROUND.release or release_job)(self.base_url, self.token, self.jid, self.lease_token, log=self.log)

    def _maybe_reload(self, e: CodeChangedError) -> None:
        """热替换：有监督器 ⇒ 干净退出；无监督器 ⇒ 提示人工重启并停循环。"""
        self.log(f"job {self.jid}: {e}")
        (ROUND.release or release_job)(self.base_url, self.token, self.jid, self.lease_token, log=self.log)
        if not _request_reload(self.restart_argv, log=self.log):
            self.log(
                "无监督器 —— 请手动重启本进程"
                "（notebook: Runtime → Restart runtime 后重跑步骤 4）"
            )
            self.stop = True

    def _report_rejected(self, e: ProtocolError) -> None:
        """确定性拒绝（commit/模式/能力不符）：不重试，报给 hub 落终局。"""
        self.log(f"job {self.jid} REJECTED: {e} — skip (not retried)")
        # 只在这一分支报（CodeChangedError 靠重启回池、RetryableError 靠 release 回池，
        # 报了等于把可恢复的 job 钉死）；hub 侧把它落成终局后重发同 job 会清标记。
        (ROUND.fail_report or report_job_failure)(
            FailReportSpec(
                self.base_url,
                self.token,
                self.jid,
                str(e) or type(e).__name__,
                kind=type(e).__name__,
                detail=_failure_detail(e),
                lease_token=self.lease_token,
                worker_id=self.worker_id,
                log=self.log,
            )
        )

    def _report_exit(self, e: SystemExit) -> None:
        """job 作用域里的 `SystemExit` = 这份活跑不成；`HOT_RELOAD_EXIT` 除外。"""
        # SystemExit 是 BaseException，`except Exception` 接不住；不接就会让监督器
        # 把「坏 job」当「进程崩溃」重拉，五次退避后整段会话陪葬（2026-11-20 真机）。
        if getattr(e, "code", None) == HOT_RELOAD_EXIT:
            raise
        _reason = str(e) or type(e).__name__
        self.log(f"job {self.jid} FAILED: SystemExit: {_reason} — 报失败后继续轮询（worker 不退）")
        (ROUND.fail_report or report_job_failure)(
            FailReportSpec(
                self.base_url,
                self.token,
                self.jid,
                _reason,
                kind=type(e).__name__,
                detail=_failure_detail(e),
                lease_token=self.lease_token,
                worker_id=self.worker_id,
                log=self.log,
            )
        )

    def _report_crash(self, e: Exception) -> None:
        """兜底瞬态：只上报，租约未续会自动回池（重拉同 job 幂等）。"""
        self.log(f"job {self.jid} FAILED: {type(e).__name__}: {e} — will re-poll (idempotent)")
        # 本分支只准装真瞬态；内容决定性失败必须在上游转成 ProtocolError。
        report_error(
            ErrorReportSpec(
                base_url=self.base_url,
                token=self.token,
                reason=f"{type(e).__name__}: {e}",
                detail=exc_tail(e),
                component="ppo-worker",
                course=_course_of(self.job),
                job_id=self.jid,
                it=self.job_it,
                severity="warn",
                worker_id=self.worker_id,
                log=self.log,
            )
        )

    def _wrap_up(self) -> None:
        """finally：传输账 / 取消环 / 预取暂存与填充 / 心跳，全部按 job 生命周期收掉。"""
        # P2.5：async 且已交回传时**不**在这里 flush —— `out` 的账要等回传落定才记完，
        # 过早 flush 会把回传读成 0s。没走到回传（取消/失败/backup 丢弃）必须在这里收。
        if not self.uploaded:
            _wire_flush(self.jid, self.log)
        # 取消环必须每 job 都收（否则一个 job 一个常驻线程，长跑 worker 会漏线程）。
        self.watch_stop.set()
        self.hb_stop.set()
        # 预取暂存：早退路径上那份还没被搬走，就地清掉（幂等；搬成功时是空操作）。
        if self.pf_store is not None:
            self.pf_store.release_handoff()
        # 预取填充：job 结束即停；进程模式等子进程确认收干净，进程内线程照旧 join。
        if self.pf_proc is not None:
            self.pf_proc.stop_fill()
        self.pf_stop.set()
        if self.pf_thread is not None:
            self.pf_thread.join(timeout=30.0)
        if self.hb_thread is not None:
            self.hb_thread.join(timeout=HEARTBEAT_SEC + 5)
