"""remote/job_lifecycle.py — worker 的**作业取活 / 生命周期 / 回传面**（S4 第八刀，2026-09-23）。

从 `remote/worker.py` 搬出来的一整块连续代码（L277‑868，252+ 行）。它是 worker 与 hub 之间的
**作业协议面**：

* **取活三件套** —— `peek_jobs`（无副作用候选查询 + halt 达令 + 离线能力门）→
  `request_priority`（优先级/epoch 快照）→ `claim_job`（独占或备份；落 `lease_token`）；
  `acquire_job` 是这三件套的**编排**（`none` 必弃、`demoted` 换下家、问不到就按「无人在做」选，
  唯一性由 hub 的 claim 闸兜底）；`_priority_rank` 是它的排序键。
* **阶段通知** —— `job_started` / `job_ready` / `abandon_job` / `job_status` / `release_job` /
  `heartbeat`（续租）。取消环 `start_cancel_watcher` 也在这里：只有**正面证据**
  （`landed=True`）才置位，问不到不算赢。
* **上行** —— `post_result`（v2 体 + 403 丢弃语义 + 409 幂等 + 一次 JSON 退路）与
  `report_job_failure`（失败回报）。
* **小助手** —— `worker_tag` / `_failure_detail` / `job_body_error`（作业体崩溃归类：
  瞬态放回重领，确定性转 `ProtocolError`）。

## 依赖方向

`job_lifecycle → {common.protocol, common.text, http, wire, bulk_sched}`（全向下，DAG）。
**不** import `remote.worker`（`worker` 用自别名转发回来）——否则 `remote/` 内部成环。

## ★ 注入点：本仓最密的一组 seam

测试里对这簇有 60+ 处 `monkeypatch.setattr(W, ...)`。判据只有一个——**看调用点解析在哪个
命名空间**：

| 调用点 | 解析在 | patch 目标 |
|---|---|---|
| 宿主（**仍在 `worker.py`**）：`worker_loop` → `acquire_job` / `job_ready` / `abandon_job` / `release_job` / `heartbeat` / `job_started` / `start_cancel_watcher` / `report_job_failure` / `_failure_detail` / `worker_tag`；`run_job` → `job_body_error`；`_prefetch_fill` → `peek_jobs` | `remote.worker` | **`worker`（不动）** |
| **簇内互调**：`acquire_job` → `peek_jobs` / `request_priority` / `claim_job` / `_priority_rank`；`start_cancel_watcher` → `job_status`；`report_job_failure` → `worker_tag` | **本模块** | **`job_lifecycle`** |
| 本簇**直调** `_request` / `_wire_add` / `BULK` / `_bulk_pace`（`post_result` / `peek_jobs` / `heartbeat` …） | **本模块** | **`job_lifecycle`** |

第三行是本刀最险的一处：`worker.py` 在本刀之后**已无 `_request` 调用点**——`patch
remote.worker._request` 从此不再影响任何东西（`tests/remote/test_job_lifecycle_split.py` 把这条
钉成警报）。
"""

from __future__ import annotations

import importlib.util
import json
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from functools import lru_cache
from typing import Any

import common.env_probe as env_probe
import common.runtime
from common.logutil import tag_logger
from common.ports import PortPair, WirePort
from common.protocol import (
    ADMIN_WORKER_PREFETCH_PATH,
    CAP_PADDLE,
    CAP_REPLAY_CORPUS,
    CAP_TORCH,
    CLAIM_MODE_BACKUP,
    CLAIM_MODE_EXCLUSIVE,
    CLAIM_MODES,
    JOB_CANCEL_POLL_SEC,
    KIND_SCRIPT,
    PRIORITY_NONE,
    PRIORITY_ORDER,
    ROLE_ONLINE,
    WIRE_V2_CONTENT_TYPE,
    WORKER_ID_HEADER,
    ProtocolError,
    RetryableError,
    pack_result_v2,
)
from common.text import exc_tail
from remote.bulk_sched import BULK_P1_CRITICAL
from remote.http import (
    CONTROL_ATTEMPTS,
    NET_ERRORS,
    WireRequest,
    _request,
    _sched_headers,
    _warn_non_200,
)
from remote.wire import (
    BULK,
    _bulk_pace,
    _wire_add,
    _wire_note_failed,
    _wire_note_wait,
)

#: 行日志：格式/时间戳只走 `common/logutil`（`[HH:MM:SS] [tag] msg`）。
_log = tag_logger("worker", lambda: time)

#: 出站线路端口（P0-8，2026-11-28）：`request` = 一次 HTTP 往返，`add` = 一段传输账。
#: 缺省就是本模块原先直调的两个原语；**调用点只碰这个对象**（`(LIFE.wire or WIRE).request(…)`），
#: 测试也打它（公开名）而不是 `_request` / `_wire_add` 这类实现私有名。
#: 为什么不是自带实现的单例：`http`(L2) + `wire`(L1) 一 import 就会把本文件抬到它们下面
#: 去不到的位置 —— 组装壳留在 L0，秩由宿主自己决定（见 `common/ports.py` 模块头）。
WIRE: WirePort = PortPair(request=_request, add=_wire_add)

__all__ = [
    "_failure_detail",
    "_priority_rank",
    "abandon_job",
    "acquire_job",
    "claim_job",
    "heartbeat",
    "job_body_error",
    "job_ready",
    "job_started",
    "job_status",
    "peek_jobs",
    "post_result",
    "release_job",
    "report_job_failure",
    "report_prefetch",
    "request_priority",
    "start_cancel_watcher",
    "worker_tag",
]

#: 控制面请求的**超时预算**（plan/aistudio-transfer-hardening §3.5，B3）。
#:
#: 为什么收紧：慢链路上 p95 可以干等 15–30s（现场 aistudio `p0_p95=30.4s` 而 `p0_p50=1.1s`）。
#: 一次干等 30s 的代价不只是这 30s——它把「链路坏了」伪装成「还没回来」，而**换一条连接重抽**
#: 才是这类尾部的真实解法（§22 同款判据）。6s 把一次不可见的 30s 等待切成**可见的失败**，
#: 上层（B2 的池）随即丢连接重建再试一次。
#:
#: 安全性：心跳周期 60s、租约 300s ⇒ 连续 2 次 6s 失败仍剩 4 次机会，续租不降。
CONTROL_TIMEOUT_SEC = 6.0


def peek_jobs(
    base_url: str,
    token: str,
    *,
    worker_id: str = "",
    role: str = ROLE_ONLINE,
    n: int = 3,
    timeout: float = CONTROL_TIMEOUT_SEC,
    log: Any = None,
) -> tuple[list[dict], bool] | None:
    """`GET /jobs/peek?n=K` → `([候选…], halt)`；hub 不可达/被拒 → None（已记日志）。

    与旧轮询面的三点差别（都是设计意图，不是实现细节）：
      ① **不认领**——返回的是候选，本地缓存它们（软持有/预取）不产生任何租约；
      ② 无副作用：hub 侧不动轮转游标（R2-C2），所以「先看一眼」不会移走别人的轮次；
      ③ 停机达令同行（承接退役的旧轮询面）。
    """
    status, body = (LIFE.wire or WIRE).request(
        WireRequest(
            base_url,
            token,
            f"/jobs/peek?n={max(1, int(n))}",
            timeout=timeout,
            headers=_sched_headers(worker_id, role=role) or None,
        ),
    )
    if status != 200:
        _warn_non_200(base_url, status, log, body=body)
        return None
    try:
        data = json.loads(body.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    jobs = data.get("jobs")
    cands = (
        [j for j in jobs if isinstance(j, dict) and j.get("job_id")]
        if isinstance(jobs, list)
        else []
    )
    return cands, data.get("halt") is True


def report_prefetch(
    base_url: str,
    token: str,
    snap: dict,
    *,
    worker_id: str = "",
    timeout: float = 3.0,
    log: Any = None,
) -> bool:
    """`POST /admin/worker-prefetch`：把预取状态（哪些下好了 / 哪些正在下）报给 hub。

    这是**纯观测**腿（plan/dashboard-ppo-live-rows）：控制台首页据此回答「下一轮下好了没」。
    三条纪律（与 `prefetch.py` 的「预取失败不是失败」同一口径）：

      · best-effort：任何异常只记一行 log，**不抛**、不进 `ProtocolError`/`report_job_failure`；
      · **不重试**：hub 的 `_auth_ok` 按来源 IP 记无效鉴权（满 5 次封 3600s）——一条观测腿
        不该有能力把「token 配错」的盘自己封掉；下一条腿由预取轮询节拍自然带来，不靠重试；
      · 失败 = 静默退化：hub 那侧少一拍状态，面板少一行「已下载」，**训练一字不影响**。

    `snap` = `{"held": [jid…], "dl": [jid…]}`（`PrefetchStore.snapshot()` 的规范化形状）。
    返回是否 200（仅当 `True` 时调用方才该认为「这一拍报过了」——hub 重启后靠下一拍重建）。
    """
    log = log or (lambda _m: None)
    payload = json.dumps(
        {
            "worker": worker_id,
            "held": [str(j) for j in (snap.get("held") or [])],
            "dl": [str(j) for j in (snap.get("dl") or [])],
        },
        ensure_ascii=False,
    ).encode("utf-8")
    try:
        status, _body = (LIFE.wire or WIRE).request(
            WireRequest(
                base_url,
                token,
                ADMIN_WORKER_PREFETCH_PATH,
                timeout=timeout,
                data=payload,
                method="POST",
                headers={"Content-Type": "application/json"},
            ),
        )
    except NET_ERRORS as e:  # 连不上/超时/URL 写错：观测腿永不把主循环拖下水
        log(f"prefetch 上报失败（{type(e).__name__}: {exc_tail(e)}）——本轮跳过，下轮再来")
        return False
    if status != 200:
        log(f"prefetch 上报被拒：HTTP {status}（hub 这拍没有状态，不影响训练）")
        return False
    return True


@dataclass(frozen=True, kw_only=True)
class PriorityAsk:
    """`request_priority` 的旋钮袋（P0-3：8 参 → 一个对象）。

    失效面：`held`（list）与 `computing` / `ready_upload`（str）是三个相邻的「本机在拿什么」
    槽位 —— 互换后 `[str(j) for j in held]` 会把一个 jid 拆成一个个字符当好几个「持有的活」
    报上去，hub 侧优先级表因此多出一批不存在的 job（不抛）。
    """

    base_url: str
    token: str
    worker_id: str = ""
    held: list[str] | tuple[str, ...] = ()
    computing: str = ""
    ready_upload: str = ""
    timeout: float = CONTROL_TIMEOUT_SEC
    log: Any = None


def request_priority(spec: PriorityAsk) -> dict:
    """`POST /jobs/priority` → `{epoch, priorities, reasons}`；不可达 → `{epoch:None,...}`。

    不可达时的回落是**有意的**：拿不到优先级就按「无人在做」（highest）选——
    网络抖动不应该把 worker 变成只等不干的空转卡；唯一性由 hub 侧的 claim 闸兜底，
    而「选一份别人正在算的活」的代价只是白算一份（首写定胜负），比空转便宜。

    ⚠ B3：**重试过**才谈「不可达」。`_request` 对控制面会自动换连接重抽一次
    （`CONTROL_ATTEMPTS`），所以走到这里的是**两次都失败**。日志必须写明这一点——旧文案
    只写「失败」，会把「链路卡了 6s×2」读成「一次没接上」，进而误判要不要去和别人抢同一份活。
    """
    base_url, token, worker_id = spec.base_url, spec.token, spec.worker_id
    held, computing, ready_upload = spec.held, spec.computing, spec.ready_upload
    timeout, log = spec.timeout, spec.log
    payload = json.dumps(
        {
            "worker_id": worker_id,
            "held": [str(j) for j in held],
            "computing": computing or None,
            "ready_upload": ready_upload or None,
        },
        ensure_ascii=False,
    ).encode("utf-8")
    try:
        status, body = (LIFE.wire or WIRE).request(
            WireRequest(
                base_url,
                token,
                "/jobs/priority",
                timeout=timeout,
                data=payload,
                method="POST",
                headers={
                    "Content-Type": "application/json",
                    **_sched_headers(worker_id),
                },
            ),
        )
    except NET_ERRORS as e:  # 不可达：按 highest 下垂（见 docstring）
        if log is not None:
            log(
                f"priority 问询失败（{type(e).__name__}）——已重试 "
                f"{CONTROL_ATTEMPTS} 次（换连接）仍失败，按无人在做处理"
            )
        return {"epoch": None, "priorities": {}, "reasons": {}}
    if status != 200:
        _warn_non_200(base_url, status, log, body=body)
        return {"epoch": None, "priorities": {}, "reasons": {}}
    try:
        data = json.loads(body.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return {"epoch": None, "priorities": {}, "reasons": {}}
    if not isinstance(data, dict):
        return {"epoch": None, "priorities": {}, "reasons": {}}
    if not isinstance(data.get("priorities"), dict):
        data["priorities"] = {}
    return data


@dataclass(frozen=True)
class ClaimSpec:
    """`claim_job` 的旋钮袋（P0-3：10 参 → 一个对象）。"""

    base_url: str
    token: str
    jid: str
    mode: str = CLAIM_MODE_EXCLUSIVE
    worker_id: str = ""
    role: str = ROLE_ONLINE
    expected_epoch: int | None = None
    capabilities: list[str] | None = None
    timeout: float = 30.0
    log: Any = None


def claim_job(spec: ClaimSpec) -> dict | None:
    """`POST /jobs/{id}/claim` → 响应 dict（`status ∈ ok|backup|demoted`）；拒收 → None。

    语义要点：
      · `expected_epoch` = 上一次 priority 响应的版本。不匹配**不是错误**（有人比我快）——
        hub 会回 `demoted`，调用方按 low 处理（还有别的活就换，只剩它就算备份）；
      · `status="backup"` 时 `lease_token` 为空串（备份无租约）⇒ 不心跳、不续租；
      · 409（冻结/避让/未知 job）→ None，调用方丢副本。
      · `capabilities`（2026-11-16，plan/replay-corpus.plan.md D2/B7）：None = 旧调用形状
        （body 不含该键，逐字节不变）；非 None 时随 body 声明本 worker 的能力位，hub 据此
        fail-closed 拒发 replay job 给旧 worker。
    """
    # 旧签名 10 参 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
    base_url, token, jid = spec.base_url, spec.token, spec.jid
    mode, worker_id, role = spec.mode, spec.worker_id, spec.role
    expected_epoch, capabilities = spec.expected_epoch, spec.capabilities
    timeout, log = spec.timeout, spec.log
    req_body: dict = {
        "mode": mode,
        "worker_id": worker_id,
        "expected_epoch": expected_epoch,
    }
    if capabilities is not None:
        req_body["capabilities"] = list(capabilities)
    payload = json.dumps(req_body, ensure_ascii=False).encode("utf-8")
    status, body = (LIFE.wire or WIRE).request(
        WireRequest(
            base_url,
            token,
            f"/jobs/{jid}/claim",
            timeout=timeout,
            data=payload,
            method="POST",
            # ★ 归属头必须随 claim 一起发（F6 的老毛病是「头只到 peek，claim 不带」；
            # 而在归属闸下沉到 `_claim_locked` 之后，claim 不带头 = 带标 worker 自锁）。
            headers={"Content-Type": "application/json", **_sched_headers(worker_id, role=role)},
        ),
    )
    if status != 200:
        _warn_non_200(base_url, status, log, body=body, jid=jid)
        return None
    try:
        data = json.loads(body.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None
    return data if isinstance(data, dict) else None


def job_started(
    base_url: str, token: str, jid: str, *, worker_id: str = "", timeout: float = 15.0
) -> None:
    """`POST /jobs/{id}/start`：打 `computing_at`（掉队阈值的唯一时基，R2-C1）。

    抛点 = PPO 真正启动前一刻（下载/解包/权重装载都已完成），**不是** claim 之后。
    尽力而为：不可达不致命（最坏后果是这份 job 的掉队阈值晚一点起算）。
    """
    try:
        (LIFE.wire or WIRE).request(
            WireRequest(
                base_url,
                token,
                f"/jobs/{jid}/start",
                timeout=timeout,
                data=json.dumps({"worker_id": worker_id}).encode("utf-8"),
                method="POST",
                headers={"Content-Type": "application/json"},
            ),
        )
    except NET_ERRORS as e:
        # 不可达不致命，但**必须留痕**：`computing_at` 是掉队阈值的唯一时基，没送到就意味着
        # 这份 job 的阈值晚起算（hub 侧看不到「已在算」）。
        _log(f"job {jid}: start 通知没送到（{e!r}）—— 掉队阈值晚起算，本轮照跑")


def job_ready(
    base_url: str, token: str, jid: str, *, worker_id: str = "", timeout: float = 15.0
) -> None:
    """`POST /jobs/{id}/ready`：算完待回传（P0 小包，只降别人的优先级、**永不**取消）。"""
    try:
        (LIFE.wire or WIRE).request(
            WireRequest(
                base_url,
                token,
                f"/jobs/{jid}/ready",
                timeout=timeout,
                data=json.dumps({"worker_id": worker_id}).encode("utf-8"),
                method="POST",
                headers={"Content-Type": "application/json"},
            ),
        )
    except NET_ERRORS as e:
        # 没送到 ⇒ 别人的优先级不降（P0 小包的全部作用就是降别人优先级），租约兜底。
        _log(f"job {jid}: ready 通知没送到（{e!r}）—— 其他 worker 的优先级不会降，等租约")


def abandon_job(
    base_url: str,
    token: str,
    jid: str,
    *,
    worker_id: str = "",
    reason: str = "",
    timeout: float = 15.0,
) -> None:
    """`POST /jobs/{id}/abandon`：合法放弃（R1-3）= **release 租约** + 零 reclaim。

    为什么不只 `release_job`：release 只还租约、不清 hub 侧的 `claimed/computing/ready`
    可见性，那份 job 的优先级会永远上不到 highest（死 worker 的承诺挂着）。幂等。
    """
    try:
        (LIFE.wire or WIRE).request(
            WireRequest(
                base_url,
                token,
                f"/jobs/{jid}/abandon",
                timeout=timeout,
                data=json.dumps({"worker_id": worker_id, "reason": reason}).encode("utf-8"),
                method="POST",
                headers={"Content-Type": "application/json"},
            ),
        )
    except NET_ERRORS as e:
        # 不可达：租约过期兜底（与 release_job 同策略）—— 但 hub 侧的 claimed/computing/ready
        # 可见性会一直挂着，所以这行是操作员看见「放弃没生效」的唯一迹象。
        _log(f"job {jid}: abandon 没送到（{e!r}）—— 租约过期兜底，hub 侧可见性会滞后")


def job_status(
    base_url: str, token: str, jid: str, *, timeout: float = CONTROL_TIMEOUT_SEC
) -> dict | None:
    """`GET /jobs/{id}/status` → 摘要 dict；不可达/未知名 → None（调用方不据此取消）。"""
    try:
        status, body = (LIFE.wire or WIRE).request(
            WireRequest(base_url, token, f"/jobs/{jid}/status", timeout=timeout)
        )
    except NET_ERRORS:
        return None
    if status != 200:
        return None
    try:
        data = json.loads(body.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None
    return data if isinstance(data, dict) else None


@dataclass(frozen=True, kw_only=True)
class CancelWatchSpec:
    """`start_cancel_watcher` 的旋钮袋（P0-3：8 参 → 一个对象）。

    两个相邻的 `threading.Event` 是这道护栏的全部语义：`stop` = 调用方让观察线程收工，
    `cancelled` = 观察到 hub 已落账后**告诉训练**停算。互换后观察线程会在一个永远不置位的
    事件上等，而 landed 时置的是「收工」那个 —— 线程不退、`cancelled` 永不为真 ⇒
    已被人赢下的 job 继续烧卡，而本函数存在的理由正是防这个。两者同型同值域，不抛。
    """

    base_url: str
    token: str
    jid: str
    stop: threading.Event
    cancelled: threading.Event
    interval: float = JOB_CANCEL_POLL_SEC
    timeout: float = CONTROL_TIMEOUT_SEC
    log: Any = None


def start_cancel_watcher(spec: CancelWatchSpec) -> threading.Thread:
    """计算期间盯 `landed`（**唯一**硬取消信号）——独立线程走 P0 小包。

    为什么必须有它：backup 副本与掉了队的重领者都可能正在算一份**已经有人赢下**的 job，
    而「谁赢了」只有 hub 知道（结果落盘）。轮询的代价是每 1.5s 一个小 GET，
    收益是停止烧一张卡的 GPU（现网口径：T_ppo < 60s，一轮就是一次白算）。

    `landed=True` 时置 `cancelled`，由 `run_job` 在 epoch 边界抛出 —— 延迟判据 <20s
    （R1-6）；实测值由调用方记进 `cancel_latency_s`。
    """
    base_url, token, jid = spec.base_url, spec.token, spec.jid
    stop, cancelled = spec.stop, spec.cancelled
    interval, timeout, log = spec.interval, spec.timeout, spec.log

    def _loop() -> None:
        while not stop.wait(interval):
            st = (LIFE.job_status or job_status)(base_url, token, jid, timeout=timeout)
            if st is None:
                continue  # 问不到 ≠ 赢了：只看正面证据（宁多算一轮，不错杀）
            if st.get("landed") is True:
                if log is not None:
                    log(f"job {jid}: hub 已有结果（landed）——请求停算（epoch 边界生效）")
                cancelled.set()
                return

    #: 取消观察线程归这里（`cancel-<jid前8>-watch`）：调用方拿句柄决定等不等。
    return common.runtime.Runtime(scope=f"cancel-{jid[:8]}").thread(
        _loop, name="watch", daemon=True
    )


def _priority_rank(prio: str) -> int:
    """优先级排序键（越大越优先）。未知档位按最高处理（不确定时宁可去干，见 `request_priority`）。"""
    try:
        return PRIORITY_ORDER.index(prio)
    except ValueError:
        return len(PRIORITY_ORDER)


def rank_candidates(alive: list[dict], prios: dict) -> list[dict]:
    """候选排序：**PPO/iter 优先于 script**（计划 §4.3/D4），同档内再按 priority 降序。

    kind=script（一次性临时任务）不抢占常驻训练：只要这批候选里有任何非 script 的活，
    script 就排到最后（script 在跑时 PPO 排队等，由 hub/观测面提示，见计划风险表）。
    全部为非 script 时排序键与旧行为逐字段相同（回归零变化）。
    """
    return sorted(
        alive,
        key=lambda c: (
            1 if str(c.get("kind") or "") == KIND_SCRIPT else 0,
            -_priority_rank(str(prios.get(str(c.get("job_id")), "highest"))),
        ),
    )


@dataclass(frozen=True)
class AcquireSpec:
    """`acquire_job` 的旋钮袋（P0-3：9 参 → 一个对象）。"""

    base_url: str
    token: str
    worker_id: str = ""
    role: str = ROLE_ONLINE
    accept: Callable[[dict], bool] | None = None
    depth: int = 3
    on_drop: Any = None
    capabilities: list[str] | None = None
    log: Any = None


@lru_cache(maxsize=1)
def runtime_caps() -> tuple[str, ...]:
    """本进程能跑的运行时能力（2026-12-07）：replay + 实际装了的 torch/paddle。

    `find_spec` **不 import**（两个框架的 import 都贵）；`lru_cache` 缓存一次（不引入
    模块级可变全局——`test_job_lifecycle_split` 钉住本模块零 `global`）。
    空表 = 旧 worker 形状；hub 的 `requires` 闸会 fail-closed（缺能力就领不到）。
    """
    caps = [CAP_REPLAY_CORPUS]
    for name, cap in (("torch", CAP_TORCH), ("paddle", CAP_PADDLE)):
        try:
            if importlib.util.find_spec(name) is not None:
                caps.append(cap)
        except (ImportError, ValueError):
            pass
    return tuple(caps)


def acquire_job(spec: AcquireSpec) -> dict | None:
    """job 边界的取活三件套：`peek → priority → claim`（§2.3 / §2.6）。

    `on_drop(jid)`：`none` 级的通知面（P2 用它丢本地预取副本——「别人已落盘」的 job
    再预取就是白花带宽；回调抛错不影响选活）。

    返回形状与旧轮询面 **逐字段兼容**（`{job_id, manifest, halt, lease_token, course}`
    或 `{"halt": True}` 或 None）——`worker_loop` 的下游（心跳/停机达令/run_job）零改动。

    `accept` 非空 ⇒ 只在这批候选里选（本地谓词，不发给 hub；BC 课程级 drain 用）。

    选活规则：优先级降序，`none`（= 结果已落盘）**直接丢**（它同时是批量取消信号）；
    同一档内按 peek 给的顺序（= hub 的跨课程轮转序）取第一份。claim 回 `demoted` 时
    继续试下一份（§2.3 ④）——「还有别的活就换，只剩它就算备份」的对称面是：
    demoted 的那一份**不**回头当备份（备份要有明确收益，交给预取/掉队救援去触发）。

    ★ **认领模式由候选自己带**（2026-10-06，`peek` 的 `mode` 字段）：`exclusive` = 这份活
    没人拿着租约（池里那半）；`backup` = **有人正在跑、但还没回传结果**（在飞集那半）——
    用户口径「只要没有回传结果都是没完成，都能发给 worker 竞速」，备份副本无租约、
    先回传者胜、输家 409 丢弃（R1-1/R2-3）。旧 hub 不发这个字段 ⇒ 按 `exclusive`（默认零变化）。

    `capabilities`（2026-11-16）：缺省（None）= 本 worker 代码声明 `replay_corpus`
    （调用方是含 replay pre-pass 的 worker 进程）；显式空表 = 不声明（旧 worker 形状）。
    """
    # 旧签名 9 参 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
    base_url, token, worker_id = spec.base_url, spec.token, spec.worker_id
    role, accept, depth = spec.role, spec.accept, spec.depth
    on_drop, capabilities, log = spec.on_drop, spec.capabilities, spec.log
    if capabilities is None:
        capabilities = list(runtime_caps())
    peeked = (LIFE.peek_jobs or peek_jobs)(
        base_url,
        token,
        worker_id=worker_id,
        role=role,
        n=depth,
        log=log,
    )
    if peeked is None:
        return None
    cands, halt = peeked
    if accept is not None:
        # 只筛**响应里的候选**：HTTP 请求仍不带课程（`test_poll_path_has_no_course_input`
        # 的形参围栏）；调用方（BC 课程级 drain）自己决定「这批里只要哪门课」。
        cands = [c for c in cands if accept(c)]
    if not cands:
        return {"halt": True} if halt else None
    pr = (LIFE.request_priority or request_priority)(
        PriorityAsk(
            base_url=base_url,
            token=token,
            worker_id=worker_id,
            held=[c["job_id"] for c in cands],
            log=log,
        )
    )
    prios = pr.get("priorities") or {}
    epoch = pr.get("epoch") if isinstance(pr.get("epoch"), int) else None
    # `none` **先整批处理**（不是排到队尾再跳过）：它是批量取消信号——本地软持有/
    # 预取的副本此刻就该作废。放在排序里「顺手 skip」的话，一旦前一个候选 claim 成功
    # 就 return 了，后面那些 none 副本永远不会被清（P2 预取落地后这条就是存储泄漏）。
    alive = []
    for cand in cands:
        jid = str(cand["job_id"])
        if str(prios.get(jid, "highest")) == PRIORITY_NONE:
            if log is not None:
                log(f"job {jid}: priority=none（别人已落盘）——丢弃本地副本，不再试领")
            if on_drop is not None:
                try:
                    on_drop(jid)
                except Exception as e:  # 丢副本失败绝不影响选活
                    # 不致命，但副本留在盘上 = 下次 peek 还会看到它（存储慢泄漏），得留痕。
                    _log(f"job {jid}: 丢弃本地副本失败（{e!r}）—— 不影响选活，副本会留在盘上")
            continue
        alive.append(cand)
    if not alive:
        return {"halt": True} if halt else None
    ranked = rank_candidates(alive, prios)
    for cand in ranked:
        jid = str(cand["job_id"])
        # 模式由 hub 在 peek 里定（只有它知道这份活有没有活租约，见模块头那段）：`backup`
        # 的活**不占租约**，所以不能把「池里那份」与「在飞那份」混成一件事。缺字段 = exclusive。
        mode = str(cand.get("mode") or CLAIM_MODE_EXCLUSIVE)
        if mode not in CLAIM_MODES:
            mode = CLAIM_MODE_EXCLUSIVE  # 旧/未知值：保守回到独占（不静默背下别人给的档）
        got = (LIFE.claim_job or claim_job)(
            ClaimSpec(
                base_url,
                token,
                jid,
                mode=mode,
                worker_id=worker_id,
                role=role,  # ★ 与 peek 同一份归属（漏了它 = 带标 worker 自锁）
                expected_epoch=epoch,
                capabilities=capabilities,
                log=log,
            )
        )
        if got is None:
            continue
        if str(got.get("status")) == "demoted":
            if log is not None:
                log(f"job {jid}: claim 被降级（epoch 变过/已有承诺者）——试下一份")
            continue
        if got.get("job_id") and got.get("manifest"):
            got.setdefault("course", cand.get("course"))
            return got
    return {"halt": True} if halt else None


def record_upload_wire(jid: str, wire: dict) -> None:
    """子进程回传腿交回的传输账 → 父侧的每 job 账（`plan/ppo-worker-transfer-isolation` §1-4）。

    为什么要这一跳：`--result-upload process` 下真正跑 `post_result` 的是**子进程**
    （`remote/upload_worker.py`，与自主 worker 的补传腿同形）；`result` 段的 `(bytes, sec)`
    与排队秒记在它的 `wire` 模块里，而打 job 行的是父进程（`_wire_flush`）。不重放 ⇒ job 行的
    `out=` 恒 0、`overlap=` 永远 NULL（「账不许撒谎」静默失效）。

    为什么住本模块：`_wire_add` / `_wire_note_wait` / `_wire_note_failed` 的调用点本来就归
    `job_lifecycle`（`post_result` 内部那几笔）—— 放到 `worker.py` 会被
    `test_job_lifecycle_split::test_request_family_has_no_call_site_in_worker_any_more` 当场
    顶红（那条闸的意思正是「回的账只许在这一簇里写」）。

    口径与 `post_result` 内部逐字对齐：成功段走 `_wire_add`（`nbytes<=0` 时它自己吞掉）、
    排队走 `_wire_note_wait`、未成功的尝试走 `_wire_note_failed`。
    """
    segs = wire.get("segs") or {}
    if isinstance(segs, dict):
        for seg, pair in segs.items():
            try:
                nbytes, sec = int(pair[0]), float(pair[1])
            except (TypeError, ValueError, IndexError):
                continue
            (LIFE.wire or WIRE).add(jid, str(seg), nbytes, sec)
    try:
        wait = float(wire.get("waits") or 0.0)
    except (TypeError, ValueError):
        wait = 0.0
    if wait > 0:
        _wire_note_wait(jid, "result", wait)
    failed = wire.get("failed") or {}
    if isinstance(failed, dict) and int(failed.get("n", 0) or 0) > 0:
        try:
            _wire_note_failed(
                jid, int(failed.get("bytes", 0) or 0), float(failed.get("sec", 0.0) or 0.0)
            )
        except (TypeError, ValueError):
            pass


@dataclass(frozen=True)
class PostResultSpec:
    """`post_result` 的旋钮袋（P0-3：10 参 → 一个对象）。"""

    base_url: str
    token: str
    jid: str
    result: dict
    lease_token: str = ""
    timeout: float = 120.0
    attempts: int = 5
    mode: str = "ok"
    worker_id: str = ""
    log: Callable[..., None] = _log


def post_result(spec: PostResultSpec) -> int:
    """POST 结果：瞬时失败（网络/5xx）指数退避重试（最贵产物不允许最后一米丢失）；
    4xx = 确定性拒绝立即抛 ProtocolError；409 = hub 已有同 job 结果（幂等，按成功）。

    `mode`（2026-09-22，R1-2）：本份是 **backup 副本**（`mode="backup"`）时，403
    lease-mismatch 按**丢弃**处理（返回 403，不抛）——它是「这份活已被别人赢下」的
    同义面，而不是确定性失败。不这么分的话 backup 副本会被读成
    `ProtocolError` ⇒ `report_job_failure` ⇒ **训练停腿**（一个赢家把输家炸成事故）。
    非 backup 的 403 仍走原路径（那才是真的协议违规）。
    """
    # 旧签名 10 参 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
    base_url, token, jid, result = spec.base_url, spec.token, spec.jid, spec.result
    lease_token, timeout, attempts = spec.lease_token, spec.timeout, spec.attempts
    mode, worker_id, log = spec.mode, spec.worker_id, spec.log
    last: str = ""
    # 方案B（2026-09-10）：v2 体 = gzip 裸二进制段（省掉 base64 的 33% 膨胀）。
    # 实测线上 1,150,292 -> 862,717 B（相对未压缩的 1,634,596 省 47.2%），上行 ~5.2 -> ~3.9 s。
    # JSON 体保留作**旧 hub 的退路**（见下方 4xx 分支）。
    req_body = pack_result_v2(result)
    ctype = WIRE_V2_CONTENT_TYPE
    req_body_json = json.dumps(result, ensure_ascii=False).encode("utf-8")
    for attempt in range(1, attempts + 1):
        # 段账口径（2026-09-25）：只算**进槽之后**的真实上传 —— 进槽前的排队归调度账
        # （`wait=` / `排队 … 才拿到单通道`）。现场 `result=0.63MB/18-19s` 与同一段日志里的
        # `排队 17.6s` 高度喷合：那一大段大部分是排队，不是上传。
        t_xfer = time.time()
        try:
            # P1 关键回传：占唯一 bulk 通道且**不被抢断**（POST 大 body 没有安全 Range）。
            # 占槽范围 = 单次尝试；退避睡眠在槽外（绝不抱着通道睡 16s）。
            with BULK.slot(BULK_P1_CRITICAL, label="result") as _tok:
                t_xfer = time.time()  # ★ 排队结束、开传那一刻
                try:
                    status, body = (LIFE.wire or WIRE).request(
                        WireRequest(
                            base_url,
                            token,
                            f"/jobs/{jid}/result",
                            timeout=timeout,
                            data=req_body,
                            method="POST",
                            headers={
                                "Content-Type": ctype,
                                # H2：结果回传须携带领取时下发的 lease_token（hub 校验后收）
                                **({"X-Lease-Token": lease_token} if lease_token else {}),
                                # 承接归属（plan/worker-contribution-view W2）：身份与 claim 同源。
                                # 缺它 ⇒ hub 的 job_result_accepted / job_rejected 归不到人。
                                # 身份由 worker_loop 单次计算后经 `worker_id=` 下传（plan/worker-name-
                                # readable）；缺参调用点回退 `worker_tag()`（旧调用方逐字兼容）。
                                WORKER_ID_HEADER: worker_id or worker_tag(),
                            },
                            pace=_bulk_pace(_tok, BULK_P1_CRITICAL),
                        ),
                    )
                finally:
                    # S3d：回传段的排队也归本 jid 的账（不接就把 §51 那半「排队 17.6s」丢掉）。
                    _wire_note_wait(jid, "result", BULK.take_wait(_tok))
        except NET_ERRORS as e:
            status, body = None, repr(e).encode()
        if status in (200, 201):
            # `result POST ok: … bytes in …s (attempt k) [JSON 体为 …]` 行已退役（2026-10-06，
            # 用户指令「删除云机 worker 刷屏 log」）：同一笔账已在每 job 的 wire 行里
            # （`result=…MB/…s(…KB/s)`），而 v2-vs-JSON 体积早已一次性验证完毕。
            (LIFE.wire or WIRE).add(jid, "result", len(req_body), time.time() - t_xfer)
            return status
        if status == 409:
            # 竞速广播下这是**输家的正常结局**：同 job 已被别人先回传，本份结果丢弃。
            # 绝不重试、绝不当失败上报（否则一个赢家会让 N-1 个 worker 白报错）。
            (LIFE.wire or WIRE).add(jid, "result", len(req_body), time.time() - t_xfer)  # 字节确实出去了
            log("result POST 409（hub 已有同 job 结果：竞速输家/重复回传）——按成功丢弃")
            return 409
        if status == 403 and mode == CLAIM_MODE_BACKUP:
            # backup 副本被租约闸拦下（R1-2）：单列为「丢弃」，**绝不**进 ProtocolError
            # （那会触发 report_job_failure ⇒ 训练停腿）。不重试：结果已在别人手里。
            log("result POST 403（backup 副本非当前租约持有人）——按成功丢弃，不报失败")
            return 403
        if status is not None and 400 <= status < 500:
            if ctype == WIRE_V2_CONTENT_TYPE and attempt < attempts:
                # 旧 hub 进程（只认 application/json）会 4xx —— 退回 JSON 重发一次。
                # 绝不让最贵的产物因为一次协议不匹配丢在最后一米。
                log(f"result POST 被拒（HTTP {status}）——退回 JSON 体重试（旧 hub？）")
                req_body, ctype = req_body_json, "application/json"
                continue
            raise ProtocolError(
                f"result POST rejected: HTTP {status}: {body[:300].decode('utf-8', 'replace')}"
            )
        last = (
            f"HTTP {status}" if status is not None else repr(body.decode("utf-8", "replace")[:120])
        )
        if attempt < attempts:
            backoff = min(2**attempt, 16)
            log(f"result POST 瞬时失败({last}) — {backoff}s 后第 {attempt + 1}/{attempts} 次重试")
            time.sleep(backoff)
    raise RetryableError(f"result POST 重试 {attempts} 次仍失败: {last}")


def release_job(
    base_url: str,
    token: str,
    jid: str,
    lease_token: str = "",
    log=_log,
) -> None:
    """瞬时失败后主动还租约（POST /jobs/{id}/release）：job 立即回池可重领，
    不再干等 30min 租约过期。尽力而为：release 本身不可达时由租约过期兜底。"""
    try:
        (LIFE.wire or WIRE).request(
            WireRequest(
                base_url,
                token,
                f"/jobs/{jid}/release",
                timeout=CONTROL_TIMEOUT_SEC,
                method="POST",
                headers={**({} if not lease_token else {"X-Lease-Token": lease_token})},
            ),
        )
    except NET_ERRORS as e:
        # 租约过期兜底（30min），与旧行为一致——但这条 job 会在这半小时里**看起来还在跑**，
        # 别的 worker 领不走，所以这行是操作员唯一的解释。
        _log(f"job {jid}: release 没送到（{e!r}）—— 这份活要等租约过期（30min）才回池")


def worker_tag(offline: bool = False, hub_url: str = "") -> str:
    """本 worker 的可读身份：`<env>-<link>`（本机 = `local`；plan/worker-name-readable）。

    多机共用一个 hub 时，「是哪台机器说 bun 缺失」是定位现场的**唯一**线索
    （全部节点共用同一份 token，日志里分不出来）。环境 = 平台包可导入性、link = o/t/c，
    判据都在 `common/env_probe.py`（纯 import、不碰 secret；本机不带 link 段）。

    纯函数（同参同值、零模块级状态）：生产路径在 `worker_loop` 启动时**算一次**，经
    `post_result(worker_id=)` / `report_job_failure(worker_id=)` / `UploadTask.worker_id`
    显式下传；缺参调用点回退本函数（旧调用方/测试逐字兼容）。
    """
    return env_probe.worker_name(
        env_probe.probe_cloud_env(),
        env_probe.resolve_link_kind(offline=offline, hub_url=hub_url),
    )


def _failure_detail(e: BaseException, limit: int = 4000) -> str:
    """异常现场（traceback 尾段）——回报给人看，不参与任何判定。

    唯一实现见 `common.text.exc_tail`（截尾不截头、绝不抛的理由都在那里）；本名保留
    为调用点别名。`trainer/stream.py::_exc_tail` 是本函数的同源孪生，两边现已同源。
    """
    return exc_tail(e, limit)


#: 作业体（restore/grad）崩溃里**仍按瞬态**处理的异常特征：换台机器 / 换个时机可能就好了。
#: OOM 最重要（不同 worker 显存不同）；`OSError` 含磁盘/权限类瞬态（与 `unpack_payload_or_fail`
#: 同口径：那里也刻意不吞 OSError）。
_TRANSIENT_BODY_EXC = (RetryableError, MemoryError, OSError)
_TRANSIENT_BODY_NAMES = ("OutOfMemoryError", "CudaOutOfMemoryError")
_TRANSIENT_BODY_HINTS = ("out of memory", "no space left on device", "cuda error: initialization")


def job_body_error(phase: str, e: BaseException) -> BaseException:
    """把**作业体崩溃**归类（plan/accident.plan.md §4.2，2026-09-21）。

    为什么需要这一步：`restore`（模型/优化器/ref 装载）与 `grad`（PPO 更新）里的
    异常目前落到 `worker_loop` 的 `except Exception` ⇒ 只写一行云机日志就重领——
    同一份字节上，这个崩溃会**逐一重演**，而训练侧只看到超时（§4 事故的同一形状：
    真实原因在最里面，外面只剩一行“超时”）。

    返回 `ProtocolError` = 内容/模型决定性 ⇒ 走既有确定性回传（`report_job_failure` →
    hub 终局 failed → 训练侧 `JobFailedError` 带原因停腿）；返回原异常 = 真瞬态 ⇒ 调用方
    `raise` 它，照旧靠租约过期/`release` 重领（钉成终局会把「换台机器就能跑」变成停腿）。

    判据是**异常类型 + 消息特征**（不用白名单的另原因是：torch 的错误类型随版本漂，
    把类别名硬编进去反而脆）。拿不准时归瞬态——熔断（§4.1）是那类“未知死法”兜底，
    判错方向有兜底，而错钉终局没有。
    """
    if isinstance(e, _TRANSIENT_BODY_EXC):
        return e
    if type(e).__name__ in _TRANSIENT_BODY_NAMES:
        return e
    msg = str(e).lower()
    if any(h in msg for h in _TRANSIENT_BODY_HINTS):
        return e
    return ProtocolError(
        f"{phase} 崩溃（内容决定性：同一份字节重领也会同一处炸）：{type(e).__name__}: {e}"
    )


@dataclass(frozen=True)
class FailReportSpec:
    """`report_job_failure` 的旋钮袋（P0-3：9 参 → 一个对象）。"""

    base_url: str
    token: str
    jid: str
    reason: str
    kind: str = ""
    detail: str = ""
    lease_token: str = ""
    worker_id: str = ""
    log: Callable[..., None] = _log


def report_job_failure(spec: FailReportSpec) -> bool:
    """回报**确定性**失败原因（`POST /jobs/{id}/fail`）。

    2026-09-17（plan/remote-wire-remediation §5.3 缺口）：worker_loop 的
    `except ProtocolError` 此前只写一行云机日志就 skip——**不回传、不还租约**，训练侧
    只能等 `wait_job` 25 分钟超时，看到的是一行「超时」而不是「bun 装不上」。
    回报后 hub 把它落成 job 的终局（fail.json），训练侧立即带原因收兵。

    尽力而为：回报不可达时返回 False，由超时兜底（与 release_job 同策略）。
    """
    # 旧签名 9 参 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
    base_url, token, jid = spec.base_url, spec.token, spec.jid
    reason, kind, detail = spec.reason, spec.kind, spec.detail
    lease_token, worker_id, log = spec.lease_token, spec.worker_id, spec.log
    if not base_url or not jid or not reason:
        return False
    body = json.dumps(
        {
            "reason": str(reason)[:2000],
            "kind": str(kind)[:200],
            "detail": str(detail)[:4000],
            "worker": worker_id or worker_tag(),
        },
        ensure_ascii=False,
    ).encode("utf-8")
    try:
        status, resp = (LIFE.wire or WIRE).request(
            WireRequest(
                base_url,
                token,
                f"/jobs/{jid}/fail",
                timeout=CONTROL_TIMEOUT_SEC,
                data=body,
                method="POST",
                headers={
                    "Content-Type": "application/json",
                    **({"X-Lease-Token": lease_token} if lease_token else {}),
                },
            ),
        )
    except NET_ERRORS as e:
        log(f"job {jid} 失败回报未送达（{type(e).__name__}）——训练侧将走超时兜底")
        return False
    if status == 200:
        log(f"job {jid} 失败原因已回报 hub: {str(reason)[:160]}")
        return True
    log(f"job {jid} 失败回报被拒：HTTP {status}: {resp[:200].decode('utf-8', 'replace')}")
    return False


def heartbeat(base_url: str, token: str, jid: str, lease_token: str = "") -> None:
    """续租（B3：6s 预算 + 换连接重抽一次；重试在 `_request` 里，失败才到这里）。

    ⚠ 它是 **POST**（不是「幂等 GET」），但语义上幂等：续租只是把 TTL 推后，重复一次无害
    （唯一性/胜负由 hub 的首写锁定管）。失败一律吞掉——下一次心跳（60s 周期）会自己来，
    而租约 300s ⇒ 连续 4 次全败才会掉租约。
    """
    try:
        (LIFE.wire or WIRE).request(
            WireRequest(
                base_url,
                token,
                f"/jobs/{jid}/heartbeat",
                timeout=CONTROL_TIMEOUT_SEC,
                method="POST",
                headers={**({} if not lease_token else {"X-Lease-Token": lease_token})},
            ),
        )
    except NET_ERRORS as e:
        # 心跳失败不致命（下一次再续），但连续失败 = 租约在走向过期：那是「活干完了 hub 却
        # 把活派给别人」的前兆，必须看得见。周期 60s，一条/分钟，不构成刷屏。
        _log(f"job {jid}: 续租心跳失败（{e!r}）—— 租约仍在倒计时，下一个心跳再试")


def post_job_log(base_url: str, token: str, jid: str, lease_token: str, tail: str) -> bool:
    """运行中日志尾回传（`POST /jobs/{id}/log`；2026-12-07 用户口径：临时 job 强制回传日志）。

    best-effort：失败吞掉（下一拍再传），**绝不**影响脚本执行或租约。`tail` 只送最后
    200 行（`script_job.LOG_TAIL_LINES`），hub 侧另有 body 上限。
    """
    try:
        status, _ = (LIFE.wire or WIRE).request(
            WireRequest(
                base_url,
                token,
                f"/jobs/{jid}/log",
                timeout=5.0,
                method="POST",
                data=json.dumps({"tail": tail}, ensure_ascii=False).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    **({} if not lease_token else {"X-Lease-Token": lease_token}),
                },
            )
        )
    except NET_ERRORS:
        return False
    return status == 200


@dataclass(frozen=True)
class LifecyclePorts:
    """job 生命周期簇的入站/出站缝（P0-8 第九十二刀，2026-12-03）。

    `acquire_job` 的取活三件套（peek → priority → claim）与取消监视线里的
    `job_status` 原先只能靠 `patch remote.job_lifecycle.<名>` 造数 —— 那样等于把
    簇内互调的调用图冻结成 API。端口缺省 `None` ⇒ 调用点 `(LIFE.x or x)`；`wire`
    缺省 `None` 时同样回退模块级 `WIRE`（对象本身已是端口）。
    """

    wire: WirePort | None = None
    peek_jobs: Callable[..., tuple[list[dict], bool] | None] | None = None
    request_priority: Callable[..., dict] | None = None
    claim_job: Callable[..., dict | None] | None = None
    job_status: Callable[..., dict | None] | None = None


#: 缺省端口：全部回退模块全局。
LIFE = LifecyclePorts()
