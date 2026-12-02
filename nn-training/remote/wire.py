"""remote/wire.py — worker 的**传输账 / 低速重抽 / bulk 节流**（S4 拆分，2026-09-23）。

从 `remote/worker.py` 整簇搬出来的**无类**关注点：`WIRE_*` 阈值 · 每 job 传输账（`_WIRE`）·
判据的参照速率（`RateReference`，**近期水平**语义：更好即抬、连续慢按 `WIRE_RATE_DECAY` 衰减，
见 `RateReference.sample` / `_min_rate`）· bulk 单通道调度器（`_BULK`），以及 `_wire_*` /
`_note_rate` / `_min_rate` / `_ref_rate` / `_reroll_decision` / `set_bulk_log` / `_bulk_pace`。

## 为什么**状态随簇搬迁**（而不是留宿主让本模块 import）

顶层函数与模块全局同生共死。若把状态留在 `worker.py` 而让本模块 import 回来，就会
得到**两份账**：`worker._WIRE` 与 `wire._WIRE` 各自增长，而 `_wire_flush` 只读后者
——静默的读数损失（本仓 S4 前几步反复撞上的那类故障）。所以本模块是这三份状态的
**唯一所有者**，`remote/worker.py` 只做 `from remote.wire import … as …` 的显式转发，
于是 `remote.worker._WIRE` 等名字仍然存在（测试与 `worker_server` 的注入点不变）。

## 注入点（拆分会**静默**坏掉的东西）

* `_RATE`（参照速率 + 迟滞计数）是**对象**（P0-5，2026-11-21）：读面 `rate_reference()`，
  清场 `rate_reference().clear_samples()`。它原来是两个 `global` 重绑的模块标量，转发名会停在
  import 那一刻——现在值住对象里，从 `worker` 还是 `wire` 进都是**同一个实例**。
* `_WIRE` / `_BULK` 是**原地可变**（`.clear()` / `.reset()`）：转发名指向同一个对象，
  从哪个入口进都一样。
* `_BULK` 同时被 `worker.py` 的传输核心（`_request` / `_get_with_retry` / `post_result`）
  使用——同一实例经转发共享，`sched0` 增量（`s1 - s0`）才不会永久失真。
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any

from remote.bulk_sched import BulkScheduler

__all__ = [
    "WIRE_MAX_JOBS",
    "WIRE_MIN_RATE",
    "WIRE_PREEMPT_MAX",
    "WIRE_PROBE_BYTES",
    "WIRE_PROBE_SEC",
    "WIRE_RATE_DECAY",
    "WIRE_RATE_SAMPLE_MIN_BYTES",
    "WIRE_RATE_STALE_SAMPLES",
    "WIRE_REROLL_BUDGET_SEC",
    "WIRE_REROLL_GAIN",
    "WIRE_REROLL_MAX",
    "WIRE_REROLL_PROBES",
    "_BULK",
    "_WIRE",
    "RateReference",
    "WireSlowError",
    "_bulk_pace",
    "_min_rate",
    "_note_rate",
    "_ref_rate",
    "_reroll_decision",
    "_wire_add",
    "_wire_block",
    "_wire_bucket",
    "_wire_flush",
    "_wire_hit",
    "_wire_note_failed",
    "_wire_note_preempt",
    "_wire_note_reroll",
    "_wire_note_resend",
    "_wire_note_wait",
    "_wire_start",
    "_wire_take",
    "_wire_time",
    "_wire_totals",
    "rate_reference",
    "set_bulk_log",
]

# ── M0 统一计量：worker 侧 `wire` 子字典（2026-09-24 从 `worker.py` 下沉）──
def _wire_block(**over: object) -> dict:
    """M0 统一计量：worker 侧 `wire` 子字典（全 additive——旧 hub 的 validate_result
    不校验未知字段，旧读方忽略）。over 里 None 的键保留默认值（不把缺失写成 null）。"""
    w: dict = {
        "payload_bytes": 0,
        "payload_dl_sec": 0.0,
        "unpack_sec": 0.0,
        # 磁盘轮转：本 job 落地时删掉几个旧 job 目录（keep=2 ⇒ 稳态每轮删 1 个）。
        # ★ 2026-10-30：它**不进人读的那一行**（每轮一句家务事 ⇒ 纯重复），
        # 计数只留在这份机器可读的账里。缺省 0 = 本轮没轮转（旧 job 目录还没超 keep）。
        "prune_dirs": 0,
        "opt_restore_sec": 0.0,
        "grad_sec": 0.0,
        "blob_hits": 0,
        "blob_miss_bytes": 0,
        "result_bytes": 0,
        # M3 kind=iter（其余 job 恒 0/False = 本轮没走这条线）；rollout_sec / bun_version
        # 不在这里给默认值——缺席就代表「本轮没有节点侧 rollout」，不能写成 0 冒充。
        "ts_code_bytes": 0,
        "ts_code_hit": False,
        # opt-blob-diet（2026-09-24，plan/opt-blob-diet.plan.md §4）：权重从哪个源拿到的
        # （`payload|cache|preloaded|download|legacy_tar|none`）+ 这一刀走网络的实际字节
        # （命中/payload 恒 0）。缺省 = 本轮没有权重解析（echo / BC）。
        "weights_src": "",
        "weights_bytes": 0,
        # D10（plan/replay-corpus.plan.md，2026-11-16）：语料运输格式 + replay pre-pass 的
        # 墙钟/字节账。full 路径保持 full/0（「没走 replay」是事实，不是未测量）。
        "corpus_fmt": "full",
        "replay_bytes": 0,
        "labels_bytes": 0,
        "convert_sec": 0.0,
        "convert_workers": 0,
        "convert_jobs": 0,
        "convert_fallback": 0,
    }
    w.update({k: v for k, v in over.items() if v is not None})
    return w


# ── 低速重抽（2026-09-20；plan/minimize-payload.plan.md §4.0 / M1）───────
#: 坏签（连接抽签抽到慢连接）时**主动断开重发**：重抽成本 ≈1 s 建连，收益 ≈100 s。
#: 实测依据（同机同 hub）：code GET 13.5 KB/s，而 3 秒后的 blob GET ≥120 KB/s；
#: 12:59 那次 payload 以 6–9 KB/s 烧完 300 s 预算（到 75% 被总预算判死），
#: **重试换连接后 354 KB/s** 跑完剩下 1.75 MB——那次重试其实就是一次「意外重抽」。
WIRE_MIN_RATE = 80 * 1024.0
#: 判据所需的最小观测：样本太小不下结论。
WIRE_PROBE_BYTES = 128 * 1024
WIRE_PROBE_SEC = 3.0
#: **连续多少个慢窗口**才断（迟滞，2026-10-13，plan/body-transfer-guard-v2 §4-M2）。
#:
#: 为什么不是 1（一个窗口就断）：链路是 **44× 双峰**（`plan/minimize-payload.plan.md` §4.0），
#: 单个 3 s 窗口的坑是常态；而每次换连接后**第一个窗口天然慢**（TCP 慢启动：RTT 爬坡 +
#: 拥塞窗口起点小）——一个窗口就断等于「每次重连都自我判死刑」。给第二个窗口一次机会，
#: 代价是决策点多花一个窗（≈3 s），换掉的是大量无谓重连。
WIRE_REROLL_PROBES = 2
#: 按当前速率**预计剩余**超过它才值得折腾（快跑完了就不动）。
WIRE_REROLL_BUDGET_SEC = 20.0
#: 单次下载的重抽上限（**只给幂等 GET**；POST result 永不重抽）。
WIRE_REROLL_MAX = 3
#: 重抽的**收益门槛**（2026-10-12）：换连接后的实测速率没有比上一次高这么多倍 ⇒ 判「不是坏签，
#: 是链路整体降速」，**停止重抽**、按当前速率老实传完。真机证据：重抽前后 79 → 51 KB/s
#: （越抽越差），而每次重抽白扔一整块（256KB）+ 一次建连。抖动是常态 ⇒ 必须给"抽了没用"留出口。
WIRE_REROLL_GAIN = 1.25
#: 单次**预取下载**（P2）被 P1 挤走后的重排上限（2026-09-25）：挤走不是失败，
#: **不消耗** `attempts`。它只管抢占；坏签重抽仍归 `WIRE_REROLL_MAX`，两者独立。
WIRE_PREEMPT_MAX = 6
#: 会话最好速率的采样最小体量（小 body 的瞬时速率不代表链路，不参与判据）。
WIRE_RATE_SAMPLE_MIN_BYTES = 256 * 1024
#: 未 flush 的 job 传输账上限（push 模式没有 pull 循环的 flush 点）。
#: 2026-09-22（P2.5 异步回传）：async 模式下 flush 被推迟到回传落定，于是同时在册的
#: bucket = 在飞回传（≤ 队列深度）+ 当前 job + 预取的合成 id ≈ 4。**留一倍余量**——
#: 溢出会按最旧丢，那一刻丢掉的是一整行阶段账（静默的读数损失）。
WIRE_MAX_JOBS = 8

#: 参照速率的**衰减**（2026-10-12，抖动是常态）。旧语义是**会话高水位、只升不降** ⇒ 一次
#: 3MB/s 的幸运样本把门槛钉在 772KB/s（真机日志：`阈值 772 KB/s`），此后链路正常的回落
#: （50–150KB/s）**每一次**都被判成坏签 ⇒ 每次下载白扔 256KB + 一次重连，而重抽没换来任何
#: 恢复（79 → 51 KB/s）。有噪声的输入 + 无迟滞的阈值 = 必然误报。
#:
#: 规则：连续 `WIRE_RATE_STALE_SAMPLES` 个**非更好**的大 body 样本之后，参照每多一个慢样本
#: 就乘一次 `WIRE_RATE_DECAY`；一旦出现更好的样本立刻回到新高（恢复是瞬时的）。
#: ⚠ 为什么用**样本计数**而不是「读时按时间过期」：既有注入点只有 `_BEST_RATE` 这一个标量
#: （`test_wire_reroll` 的 autouse 夹具就靠 `wire._BEST_RATE = 0.0` 清场），任何时刻戳都会在
#: 同进程的用例之间串味；样本计数在标量归零后不可能误触发（见 `_note_rate` 的注释）。
WIRE_RATE_STALE_SAMPLES = 2
#: 每多一个连续的非更好样本，参照乘它（0.5 ⇒ 约 4 个慢样本落到地板附近；恢复仍是瞬时的）。
#: 取值是判断题：太小会把「一次慢样本」当趋势，太大则一次走运又钉住一整场。0.5 + 迟滞 2 的
#: 组合在真机那种「3MB/s ⇒ 50–150KB/s」的台阶上，约 1 分钟回到地板。
WIRE_RATE_DECAY = 0.5


class RateReference:
    """坏签判据的参照速率：**近期水平**（更好即抬、连续慢按 `decay` 衰减）。

    为什么是对象（P0-5，2026-11-21）：原先是两个 `global` 重绑的模块标量
    （`_BEST_RATE` 参照 + `_stale_samples` 迟滞计数）。两个标量同生共死却分开存放，
    于是转发名会停在 import 那一刻，用例只能靠「记住注入点是 wire 那一份」——
    `test_wire_reroll` 的 autouse 夹具就写着这条警告。收进对象后值与计数永远同处，
    `sample()` 一次写完，读面与清场也都是对象上的方法。

    `stale_samples` / `decay` 是**构造参数**（判据的取值判断题，见上面两个常量的注释）：
    用例可以要「每个慢样本都衰减」也可以要「永不衰减」，不必去糊模块常量。

    线程语义：不加锁。生产者是传输线程自己的下载路径（同一 job 串行），
    读方 `_min_rate()` 容忍差一拍；最坏是判据用上一档的参照，下一块就修正。
    """

    def __init__(
        self,
        *,
        stale_samples: int = WIRE_RATE_STALE_SAMPLES,
        decay: float = WIRE_RATE_DECAY,
    ) -> None:
        self._level = 0.0
        self._stale = 0
        self._stale_limit = max(1, int(stale_samples))
        self._decay = min(1.0, max(0.0, float(decay)))

    def sample(self, rate: float, nbytes: int) -> None:
        """记下大 body 速率：更好 ⇒ 抬到新高（瞬时恢复）；连续慢 ⇒ 按 `decay` 衰减。

        契约（原 `_note_rate`，用例逐条钉死）：小 body 不采样；**单个**更慢的样本不覆盖
        更好值（由 `stale_samples` 的迟滞保住）；连续第 `stale_samples` 个非更好样本起，
        每多一个乘一次 `decay`（下限是本次样本速率本身，所以跌不回负值）。
        """
        if nbytes < WIRE_RATE_SAMPLE_MIN_BYTES:
            return
        if rate > self._level:
            self._level = float(rate)
            self._stale = 0
            return
        self._stale += 1
        if self._stale >= self._stale_limit:
            self._level = max(float(rate), self._level * self._decay)

    def level(self) -> float:
        """当前参照（bytes/s）；还没采过大样本时是 0。"""
        return self._level if self._level > 0.0 else 0.0

    def floor(self) -> float:
        """坏签判据 = max(`WIRE_MIN_RATE`, 参照 / 4)——只在「明显偏离**近期**水平」时动手。"""
        return max(WIRE_MIN_RATE, self.level() / 4.0)

    def clear_samples(self) -> None:
        """清场（会话重开 / 用例夹具）：参照与迟滞计数一起归零，两者不许分开清。"""
        self._level = 0.0
        self._stale = 0


#: 本进程那份参照（生产写者只有 `_note_rate`，读面 `rate_reference()`）。
_RATE = RateReference()


def rate_reference() -> RateReference:
    """默认参照（观测/用例读面；替换公开名字即可接管，不必碰私有实例）。"""
    return _RATE


#: 重抽前要**连续判满几个慢点**（迟滞，2026-10-12）。原先只判首块一次：抖动下单个 3 秒窗口
#: 的瞬时速率必然误判（真机：第一块 79KB/s ⇒ 断连重抽 ⇒ 换连接后 51KB/s，白扔 256KB）。
#: 两点把误判率压到平方级，代价是重抽前最多多读一块（`BODY_CHUNK` = 256KB）——相对它要救的
#: 「按此速率剩余 26s」可以忽略。⚠ 上界仍是**有界**的：判满就收兵，绝不给「整份重传」开口子。
WIRE_REROLL_PROBES = 2

#: 每 job 的传输账：jid -> {segs: {段名: [bytes, sec]}, hits: {段名: 说明},
#: wasted: 重抽作废字节, rerolls: 次数, sched0: 建账时的调度器快照}。
#: 跑完由 `_wire_flush` 打一行摘要并清空。
_WIRE: dict[str, dict] = {}

#: bulk 单通道调度器（plan/transfer-scheduling §2.2 / P0）：**一个进程一份**。
#: 三条流的分工（控制面永不排队 / P1 至多一条在途且不被抢断 / P2 可打断）全在
#: `remote/bulk_sched.py` 里；这里是它在本模块的落点：
#:   · 控制面 —— `_request` 按**路径**分流（`control_path`），命中即标记让路；
#:   · P1 —— `post_result` 与开算前的关键下载（`download_*` 缺省即 P1）；
#:   · P2 —— 预取下载（`download_payload(bulk_prio=BULK_P2_PREFETCH)`）。
_BULK = BulkScheduler()


def set_bulk_log(log: Any) -> None:
    """把 worker 的日志函数交给调度器（排队/让路/抢占要能在现场日志里看见）。"""
    _BULK.set_log(log)


def _bulk_pace(token: int, prio: str) -> Any:
    """分片间隙的让路回调（交给 `_read_body`）：控制面在途 ⇒ 暂停；P2 被 P1 挤 ⇒ 中断。

    返回值 = 本次让路的秒数：`_read_body` 用它算**净值** elapsed 喂速率判据（2026-09-25）。
    """

    def _pace() -> float:
        return _BULK.pace(token, prio)

    return _pace


def _note_rate(rate: float, nbytes: int) -> None:
    """传输路径的写入口（语义全在 `RateReference.sample`；保留本名因为它被多处转发）。"""
    rate_reference().sample(rate, nbytes)


def _ref_rate() -> float:
    """判据的参照速率（「近期水平」，不是会话高水位）。"""
    return rate_reference().level()


def best_rate() -> float:
    """参照速率的只读读数（衰减/抬升仍由 `_note_rate` 负责）。"""
    return rate_reference().level()


def _min_rate() -> float:
    """坏签判据地板（= `RateReference.floor`；保留本名因为它被多处转发）。"""
    return rate_reference().floor()



@dataclass(frozen=True, kw_only=True)
class RerollAsk:
    """`_reroll_decision` 的旋钮袋（P0-3：8 参 → 一个对象）。

    失效面：三个位置参数 `got`/`total`/`elapsed` 相邻且都是数——互换后速率变成
    「已收 / 总长」；`budget_sec` 与 `probe_sec` 相邻（剩余预算 vs 采样窗）——互换后
    判据用「预算秒」当「样本够大」门。
    """

    got: int
    total: int
    elapsed: float
    min_rate: float | None = None
    budget_sec: float = WIRE_REROLL_BUDGET_SEC
    probe_bytes: int = WIRE_PROBE_BYTES
    probe_sec: float = WIRE_PROBE_SEC
    remaining: int | None = None

def _reroll_decision(spec: RerollAsk) -> tuple[bool, float, float]:
    """是否该断开重抽 → `(决定, 实测速率, 按此速率的预计剩余秒数)`。

    **纯函数**：判据只有一处实现（改阈值只改这里），也就能被单测直接钉住。

    `remaining`（2026-10-13，plan/body-transfer-guard-v2 §4-M2）：**窗口口径**的入口。
    调用方按时间窗采样时，`got`/`elapsed` 只是**这一窗**内的量，而「还差多少收完」
    必须由调用方显式给（它知道全程累计）。缺省 = `total - got`，即**累计口径**，
    与旧行为逐字相同（`got >= total` 时照旧不判）。
    """

    got, total, elapsed = spec.got, spec.total, spec.elapsed
    min_rate, budget_sec = spec.min_rate, spec.budget_sec
    probe_bytes, probe_sec = spec.probe_bytes, spec.probe_sec
    remaining = spec.remaining
    if total <= 0 or got <= 0:
        return False, 0.0, 0.0  # 长度未知 / 零字节：都不判
    left = (total - got) if remaining is None else int(remaining)
    if remaining is None and got >= total:
        return False, 0.0, 0.0  # 已收完（累计口径）：不赌
    if elapsed < probe_sec and got < probe_bytes:
        return False, 0.0, 0.0  # 样本太小，不下结论
    rate = got / elapsed if elapsed > 0 else float("inf")
    floor = _min_rate() if min_rate is None else min_rate
    remain_sec = left / rate if rate > 0 else float("inf")
    return (rate < floor and remain_sec > budget_sec), rate, remain_sec


class WireSlowError(Exception):
    """慢连接（速率远低于阈值）：**放弃本次传输、换连接重抽**。

    带正文（已收字节数 / 速率 / 预计剩余）——与裸 `TimeoutError()` 的教训同规：日志里必须
    能读出「为什么断」，否则运维只看到「又重试了」。

    `partial`（2026-10-12，Range 断点续传）：这次尝试**实际读到的字节**。重抽时调用方把它并进
    累积缓冲、下一次请求带 `Range: bytes=<已收>-` 续传 ⇒ 断连不再从头来过（`bytes_read` 因此
    是**累计**口径 = 前缀 + `len(partial)`，`offset=0` 时与旧语义逐字相同）。

    `status`（2026-12-02）：本次响应状态。`206` ⇒ `partial` 是前缀的尾巴；`200` ⇒ 服务端
    忽略了 Range，`partial` 是从 0 起的整份前缀（调用方作废旧前缀）；`None` = 旧调用方，
    按 206 语义处理。
    """

    def __init__(
        self,
        bytes_read: int,
        rate: float,
        remain_sec: float,
        *,
        partial: bytes = b"",
        status: int | None = None,
    ) -> None:
        super().__init__(
            f"慢连接：实测 {rate / 1024:.0f} KB/s（已收 {bytes_read} bytes，"
            f"按此速率剩余 {remain_sec:.0f}s）"
        )
        self.bytes_read = bytes_read
        self.rate = rate
        self.remain_sec = remain_sec
        self.partial = partial
        self.status = status


def _wire_bucket(jid: str) -> dict:
    """取（或建）某 job 的传输账——并**封顶**未 flush 的 job 数（防 push 模式无界增长）。"""
    w = _WIRE.get(jid)
    if w is None:
        while len(_WIRE) >= WIRE_MAX_JOBS:
            _WIRE.pop(next(iter(_WIRE)), None)  # 最旧的直接丢（它的账已过期）
        w = _WIRE[jid] = {
            "segs": {},
            "hits": {},
            "times": {},  # 只有秒数的段（`ppo`）：阶段占比要用
            "wasted": 0,
            "rerolls": 0,
            #: 未成功结束的尝试（失败 / 重抽 / 被挤走）的**传输墙钟**与已收字节（R6）。
            #: 为什么必须有：失败尝试此前**不进任何账**，于是现场 `other=343.7s` 里那 300 s
            #: 是残值黑箱（P0.5 的「GPU 空转」归不了因）。
            "failed": {"sec": 0.0, "bytes": 0, "n": 0},
            # 被 P1 挤走作废的字节（挤走不占 `wasted`：那是重抽的账，两者口径不同）。
            "preempt_wasted": 0,
            "preempts": 0,
            #: 按本 jid 归属的排队秒数（S3d，`_wire_note_wait` 累加）——job 行的 `wait=` 读它。
            "waits": 0.0,
            "sched0": _BULK.stats(),  # 本 job 起点的调度器快照（flush 时算增量）
            "t0": time.time(),  # 建账时刻（claim 时会被 `_wire_start` 重写）
            # PPO 收尾读数（steps/chunks/kl + engine 折叠读数）：由 `train_core._ppo_done_log`
            # 在 PPO 完成后写入，`_wire_flush` 拼到总账行尾，避免单列一行 `job … PPO done`（2026-10-28）。
            "ppo_line": None,
        }
    return w


def _wire_start(jid: str) -> None:
    """标一个 job 的**起点**（claim 成功那一刻）：阶段占比的 `wall` 从它起算。

    不标也不会丢账（建账时自带 t0），但那样 `wall` 从「第一段传完」起算，会系统性
    少报排队/装载那一段——而那一段正是 P0.5 要看的「GPU 空转」主体。
    """
    if not jid:
        return
    b = _wire_bucket(jid)
    b["t0"] = time.time()
    # `sched0` 在 claim 这一刻**重取**（W0/S3c）：建账可能早于 claim（同 jid 重领场景下会把
    # 上一轮的排队/让路算进本轮增量）；调度账的增量必须从「这一轮真正开始」起算。
    b["sched0"] = _BULK.stats()


def _wire_add(jid: str, seg: str, nbytes: int, sec: float) -> None:
    """记一段**成功传输**（`(endpoint, bytes, sec)` 的原始账）。"""
    if not jid or not seg or nbytes <= 0:
        return
    cur = _wire_bucket(jid)["segs"].setdefault(seg, [0, 0.0])
    cur[0] += int(nbytes)
    cur[1] += float(sec)


def _wire_time(jid: str, seg: str, sec: float) -> None:
    """记一段**只有秒数**的账（`ppo`）：P0.5 的 `T_in / T_out / T_ppo / other` 占比靠它。"""
    if not jid or not seg or sec < 0:
        return
    b = _wire_bucket(jid)
    b["times"][seg] = float(b["times"].get(seg, 0.0)) + float(sec)


def _wire_hit(jid: str, seg: str, why: str = "cache") -> None:
    """记一次**零字节**命中（内容寻址缓存 / preloaded）——摘要里也要看得见。"""
    if not jid or not seg:
        return
    _wire_bucket(jid)["hits"][seg] = why


def _wire_note_reroll(jid: str, wasted: int) -> None:
    """记一次重抽（及其作废字节）——坏签比例就靠它统计。

    ⚠ 2026-10-12 起 `wasted=0` 是**常态**（Range 断点续传：断连那次读到的字节被续用，不作废）。
    「真作废」的字节由 `_wire_note_resend` 单独记（服务端忽略 Range 时才发生）。
    """
    if not jid:
        return
    w = _wire_bucket(jid)
    w["rerolls"] += 1
    w["wasted"] += int(wasted)


def _wire_note_resend(jid: str, nbytes: int) -> None:
    """记「这段字节**真传了两遍**」（只进 `wasted`，不记重抽次数）。

    触发条件只有一个（2026-10-12，Range 断点续传）：我们带了 `Range` 头、服务端却回 200
    （旧 hub / 中间代理把 Range 剥了）⇒ 前缀必须重传。与 `_wire_note_reroll` 分开是因为
    **次数与浪费是两个事实**：一次重抽可能零浪费（续传成功），而一次「忽略 Range」的重传
    不额外增加重抽次数。
    """
    if not jid or int(nbytes) <= 0:
        return
    _wire_bucket(jid)["wasted"] += int(nbytes)


def _wire_note_wait(jid: str, seg: str, sec: float) -> None:
    """记一段**排队**（按 jid 归属，S3d）。

    不再用会话级 `queue_wait_sec` 取差：那会把**别的传输**（尤其是预取）在窗口里的排队算进
    本 job 的账，也会让预取自己的 `wait=` 恒为 0（bucket 是传输成功之后才建的，排队早已发生）。
    """
    if not jid or sec <= 0:
        return
    w = _wire_bucket(jid)
    w["waits"] = float(w.get("waits", 0.0)) + float(sec)


def _wire_totals(jid: str) -> tuple[int, int]:
    """未 flush 的传输桶里已记的 `(成功字节, 被挤走作废字节)`（只读快照，不 pop）。

    预取摘要行取「本轮下载/作废」用它——仍是**同一份 wire 账**，不另起计数器。
    """
    w = _WIRE.get(jid) or {}
    segs = w.get("segs") or {}
    total = sum(int(n) for n, _sec in segs.values())
    return total, int(w.get("preempt_wasted", 0))


def _wire_take(jid: str) -> dict:
    """把某 job 的整只账**取走**（pop 并返回）——给「回传腿住子进程」那条路用（2026-10-20）。

    为什么需要它：`remote/upload_worker.py` 在**另一个进程**里跑 `post_result`，于是
    `result` 段的字节/秒与排队秒记进的是**子进程**的 `_WIRE`；而打每 job 那一行账的是父进程
    （`_wire_flush` 读自己的 `_WIRE`）。不把桶交回去 ⇒ job 行里 `out=` 恒 0，`overlap=` 永远是 NULL
    ——「账不许撒谎」那条纪律会静默失效。

    父侧用 `_wire_add` / `_wire_note_wait` 重放交回来的段（桶已经 pop，重放不会重复计）。
    """
    return _WIRE.pop(jid, {})


def _wire_note_failed(jid: str, nbytes: int, sec: float) -> None:
    """记一次**未成功的尝试**：它的传输墙钟与已收字节（R6，2026-10-13）。

    与隔壁两笔账的口径划分（**不许相加成一个数**）：
      · `failed` = 尝试没成功（超时 / 瞬时网络错 / 重抽 / 被挤走）——这里记**时间**；
      · `wasted` = 重抽作废的**字节**（`_wire_note_reroll`）；
      · `preempt_wasted` = 被 P1 挤走作废的**字节**（`_wire_note_preempt`）。
    秒数只算**传输段**（`_get_with_retry` 传 `now - t_xfer`），排队归 `wait=`——
    否则同一段时间会在「排队」与「失败」两个口径里各记一次。
    """
    if not jid:
        return
    f = _wire_bucket(jid)["failed"]
    f["sec"] = float(f["sec"]) + float(max(0.0, sec))
    f["bytes"] = int(f["bytes"]) + int(max(0, nbytes))
    f["n"] = int(f["n"]) + 1


def _wire_note_preempt(jid: str, wasted: int) -> None:
    """记一次**被 P1 挤走**（及其作废字节）——否则预取的真实成本在账上恒等于 0。

    与 `_wire_note_reroll` 分开记账：重抽是「链路抽到坏签」，挤走是「P1 要带宽」，
    两者的处置（换连接 vs 让路）完全不同，混在一起就没法判「该调哪个旋钮」。
    """
    if not jid:
        return
    w = _wire_bucket(jid)
    w["preempts"] += 1
    w["preempt_wasted"] += int(wasted)


def note_ppo_tail(jid: str, text: str) -> None:
    """PPO 收尾读数（steps/chunks/kl + engine 折叠读数）并入本 job 的 wire 总账行尾（2026-10-28）。

    由 `train_core._ppo_done_log` 在 PPO 完成后调用；`_wire_flush` 读取 `_WIRE[jid]["ppo_line"]`
    拼到总账行末尾。这样 `job … PPO done in …｜steps=…｜chunks=…｜kl=…` 不再单列一行，而是
    与传输账合为一行（ppo 秒数已在 `phases … ppo=` 里）。
    """
    if not text:
        return
    w = _WIRE.get(jid)
    if w is not None:
        w["ppo_line"] = text


def _wire_flush(jid: str, log, *, wall_end: float | None = None) -> None:
    """打**一行**本 job 的传输账并清掉：`wire payload=… code=cache-hit reroll=1 合计=…`。

    为什么必须有一行：逐条进度行看不出全局，而「坏签比例 / 命中比例 / 哪一段在吃时间」
    只能从每 job 一行的账里读（与 hub 侧 `_bytes` 的完成行对账即可定位慢腿）。

    `wall_end`（P2.5 异步回传）：本 job **关键路径的终点**（结果就绪那一刻）。给了它
    就表示回传是在关键路径**之外**跑的，于是：`wall` 只算到那一刻、`out` 全额记进
    `overlap=`（**不**从账上抹掉——那会让人以为回传不花钱）。缺省（sync 模式或旧调用点）
    = 现在，与改造前的口径逐字相同。
    """
    w = _WIRE.pop(jid, None)
    if not w:
        return
    mb = 1024.0 * 1024.0
    parts: list[str] = []
    tot_b = 0
    tot_s = 0.0
    for seg, (n, sec) in w["segs"].items():
        tot_b += n
        tot_s += sec
        rate = n / sec / 1024.0 if sec > 0 else 0.0
        parts.append(f"{seg}={n / mb:.2f}MB/{sec:.1f}s({rate:.0f}KB/s)")
    for seg, why in w["hits"].items():
        parts.append(f"{seg}={why}-hit")
    if w["rerolls"]:
        parts.append(f"reroll={w['rerolls']}(wasted {w['wasted'] / mb:.2f}MB)")
    if w["preempts"]:  # 只在真被挤走时打（别给正常路径每行加噪）
        parts.append(f"preempt={w['preempts']}(wasted {w['preempt_wasted'] / mb:.2f}MB)")
    failed = w.get("failed") or {"sec": 0.0, "bytes": 0, "n": 0}
    failed_sec = float(failed.get("sec", 0.0))
    if failed.get("n"):
        # R6（2026-10-13）：失败的尝试也要看得见——否则现场那 300 s 只会以「other 巨大」的形式
        # 出现，读账的人归不了因。
        parts.append(
            f"failed={failed_sec:.1f}s/{int(failed.get('bytes', 0)) / mb:.2f}MB(n={failed['n']})"
        )
    # 调度账（§2.2/P0）：本 job 期间在 bulk 队列上等了多久、让路几次、控制面往返多快。
    # `p0_rt_ms_p95` 是**会话级**读数（分位数不能做增量），其余按 job 起点快照取差。
    s0 = w.get("sched0") or {}
    s1 = _BULK.stats()
    # S3d：`wait=` 改读**按本 jid 归属**的排队和（`_wire_note_wait` 记的）；会话级增量
    # （`s1-s0`）会把别的传输（尤其预取）的排队算进来，故不再进 job 行（`stats()` 保留对账面）。
    wait = float(w.get("waits", 0.0))
    yields = int(s1.get("yield_count", 0)) - int(s0.get("yield_count", 0))
    # W0（S3b）：`p0_p50` 上日志——它是条件让路阈值 T 的定值依据（`p95` 单独不够）。
    parts.append(
        f"wait={wait:.1f}s/yield={yields}/p0_p95={float(s1.get('p0_rt_ms_p95', 0.0)):.0f}ms"
        f"/p0_p50={float(s1.get('p0_rt_ms_p50', 0.0)):.0f}ms"
    )
    # 阶段占比（P0.5 基线）：T_in = 一切下载（payload/code/blob/预取），T_out = 结果回传，
    # T_ppo = 计算，other = 其余（排队/装载/解包/落盘）——「GPU 空转」主要就落在这里。
    # 这一行的用途是**判 P2 盈亏**：预取只值得做在「T_in 占比高 且 other 里有等下载」的现场。
    for seg, sec in sorted((w.get("times") or {}).items()):
        parts.append(f"{seg}={float(sec):.1f}s")
    ppo_sec = float((w.get("times") or {}).get("ppo", 0.0))
    out_sec = float(w["segs"].get("result", (0, 0.0))[1])
    in_sec = tot_s - out_sec
    # 关键路径终点：async 回传时是「结果就绪」那一刻（回传在它之后才发生，且与下一份
    # job 并发）；缺省 = 现在（含回传本身）。
    crit_end = float(wall_end) if wall_end is not None else time.time()
    # 关键路径里**不该**包含 `out`（async）：它已经与下一份 job 重叠了。`overlap` 把
    # 它如实报出来——判据是「in + ppo + other ≈ wall」，不是「out 消失了」。
    crit_out = 0.0 if wall_end is not None else out_sec
    overlap = out_sec - crit_out
    # `wall` 取「实测墙钟」与「各阶段之和」的较大者：阶段是**已测量的区间**，
    # 墙钟不可能比它们之和小（时钟粒度/人工拼接会给出略小的读数），而一个比
    # 各阶段之和还小的分母会把占比算成荒谬值（读表的人会以为自己在看噪声）。
    # `failed` 进 `max()`：它同样是**已测量的区间**（失败尝试的传输墙钟），墙钟不可能比它小；
    # 不进就会让守恒式恒真而无信息（`other` 把失败时间吃掉，仍旧看不出「300 s 花在哪」）。
    phase_sum = in_sec + crit_out + ppo_sec + failed_sec
    wall = max(crit_end - float(w.get("t0") or crit_end), phase_sum)
    other = max(wall - phase_sum, 0.0)
    rate_all = tot_b / tot_s / 1024.0 if tot_s > 0 else 0.0
    ppo_line = w.get("ppo_line")
    log(
        f"job {jid}: wire "
        + " ".join(parts)
        + f" 合计={tot_b / mb:.2f}MB/{tot_s:.1f}s({rate_all:.0f}KB/s)"
        + f" phases in={in_sec:.1f}s out={out_sec:.1f}s ppo={ppo_sec:.1f}s"
        f" failed={failed_sec:.1f}s"
        f" other={other:.1f}s wall={wall:.1f}s overlap={overlap:.1f}s"
        + (f" {ppo_line}" if ppo_line else "")
    )
