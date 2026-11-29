"""remote/error_report.py — 云机错误上报腿（纯观测、失败即丢、不阻塞）。

动机（plan/component-error-registry §4.3-S3b，2026-10-16）：云机的两类失败**只在云机**——

  * pull 的机器级停滞 / 瞬时失败（`remote/job_round.py` 的三个 except 分支：子进程收不了尸、
    网络/5xx/传输损坏、兜底瞬态）——除了云机日志，本机看不到任何东西；
  * 离线段的失败（`remote/run_loop.py` 的 `[run] 失败`）——段末摘要只报 `state`，失败原因
    彻底丢失（离线段告警只看「有没有新产物」，不看为什么）。

形状**照抄** `POST /admin/worker-prefetch`（`hub/admin.py::_post_worker_prefetch`）：

    POST <hub>/admin/worker-error
      Authorization: Bearer <与 job 面同一枚 token>
      body: {worker, component, course?, job_id?, it?, severity?, reason, detail?, ts?}

三条硬约束（G9，任何一条破了都是「观测腿干扰训练」）：

  1. **不阻塞**：发送在 **daemon 线程**里（超时 2s），调用点**立刻返回** —— pull 轮询循环的
     间隔与 `state.kick()` 的时序零影响；
  2. **失败即丢**：连不上 / 超时 / 非 2xx / 坏 JSON 一律吞掉，**不重试**、不抛（观测面坏掉
     不该拖垮训练）；
  3. **不进任何判据**：本模块不参与派发、租约、游标；`report_error` 的返回值是 `None`。

为什么**不**复用 `/jobs/{id}/fail`（评审 F7/F8 的正面回答）：那条腿有「首写胜出 + 只收确定性
失败」的语义（`hub/store_results.py`），把瞬时错误塞进去会污染「训练侧读到的那一条失败原因」；
而且 push worker 手里没有出站 token（E3 那条路因此改走既有 410 通道，见 `worker_server.py`）。
"""

from __future__ import annotations

import json
import os
import socket
import time
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from common import net_http, runtime
from common.protocol import ADMIN_WORKER_ERROR_PATH, AUTH_HEADER

#: 单次上报的超时（秒）。取 2s：这比任何一次 job 传输都短几个数量级，又足够覆盖一次跨隧道
#: 的 POST（失败的代价是丢掉一条观测，不是重试）。
WORKER_ERROR_TIMEOUT_SEC = 2.0

#: `reason` / `detail` 的长度上限（与 hub 侧 `note_worker_error` 的截断、控制台
#: `ERROR_DETAIL_MAX` 同量：一处口径，三处对齐）。
WORKER_ERROR_REASON_MAX = 2000
WORKER_ERROR_DETAIL_MAX = 4000


def default_worker_id() -> str:
    """上报者身份：`hostname:pid`。

    离线腿（`run_loop.py`）没有 worker 注册表里的 id（那个 id 在 pull 循环的宿主手里），而
    「哪台机器报的」是现场的必要信息 —— hostname 就是那个答案；带 pid 是为了同一台机器上
    多进程/LAN 补评面可分辨。pull 腿一律传自己真实的 `worker_id`（那是 hub 认得的身份）。
    """
    try:
        host = socket.gethostname() or "cloud"
    except Exception:  # 极端环境下 gethostname 都能抛——不因为取名失败而丢掉上报
        host = "cloud"
    return f"{host}:{os.getpid()}"



@dataclass(frozen=True, kw_only=True)
class ErrorPayloadSpec:
    """`error_payload` 的旋钮袋（P0-3：8 参 → 一个对象）。

    失效面：`worker`/`course`/`job_id` 三个身份串相邻互换会把错误记到别的机器/课/活上；
    `reason` 与 `detail` 互换把 4 KB traceback 塞进标题；`it` 与 `severity` 互换把 `err`
    静默降级成 `warn`。
    """

    worker: str
    reason: str
    component: str = "ppo-worker"
    detail: str = ""
    course: str = ""
    job_id: str = ""
    it: int | None = None
    severity: str = "warn"

def error_payload(spec: ErrorPayloadSpec) -> dict[str, Any]:
    """上报体（**纯函数**，用例直接喂它）：字段名与 hub 读面、控制台投影同源。

    `severity` 只发两档（`err`/`warn`）：hub 侧也只认这两档（其余归 `warn`），而**兜底那条路**
    （`job_round.py` 的 `except Exception`）只准装真瞬态 ⇒ 缺省 `warn`。`it` 缺省不下发
    （`None` ⇒ 键缺席：控制台按「不可知」渲染，不编 0）。
    """

    worker, reason, component = spec.worker, spec.reason, spec.component
    detail, course, job_id = spec.detail, spec.course, spec.job_id
    it, severity = spec.it, spec.severity
    rec: dict[str, Any] = {
        "worker": str(worker),
        "component": str(component),
        "course": str(course),
        "job_id": str(job_id),
        "severity": "err" if severity == "err" else "warn",
        "reason": str(reason)[:WORKER_ERROR_REASON_MAX],
        "detail": str(detail)[:WORKER_ERROR_DETAIL_MAX],
        "ts": time.time(),
    }
    if it is not None:
        rec["it"] = int(it)
    return rec


def post_error(
    base_url: str,
    token: str,
    payload: dict[str, Any],
    *,
    timeout: float = WORKER_ERROR_TIMEOUT_SEC,
) -> bool:
    """同步发一次上报（**用例直接调它**；生产路径只经 `report_error` 的线程）。

    返回是否 2xx；**任何异常都吞掉并返回 False**（绝不让观测面把调用方带崩）。
    回环地址经 `common.net_http`（绕开代理，与 hub↔worker 其余出口同规）。
    """
    if not base_url or not token:
        return False
    req = urllib.request.Request(
        f"{base_url.rstrip('/')}{ADMIN_WORKER_ERROR_PATH}",
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        method="POST",
        headers={AUTH_HEADER: f"Bearer {token}", "Content-Type": "application/json"},
    )
    try:
        with net_http.urlopen(req, timeout=timeout) as resp:
            return 200 <= int(resp.status) < 300
    except Exception:
        return False


@dataclass(frozen=True, kw_only=True)
class ErrorReportSpec:
    """一条云机错误上报的**全部**输入（`report_error` 的唯一形参）。

    为什么收成一份（而不是继续 9 个关键字）：这 9 位里有三对「互换后照样发出去」的同类位 ——
    `course` / `job_id` / `worker_id` 是三个相邻的身份串（写错一位就把这条错误记在**另一门课 /
    另一份活 / 另一台机器**头上，而观测腿的读者正是靠它对账）；`reason` / `detail` 是两个相邻
    的自由文本（`reason` 是控制台那一行标题，`detail` 是 traceback 正文 —— 互换后 4 KB 堆栈进
    标题、一行摘要进详情，控制台侧还要按长度截断，现场只会看到「标题被截掉了」）；
    `it`（`int | None`）与 `severity`（两档字符串）相邻，互换后轮次读成字符串、告警级别读成数字
    归 `warn`（hub 侧「其余归 warn」），一条 `err` 就这么静默降级。

    字段顺序 = 旧签名的形参顺序，`log` 在最后（它是给**云机日志**的最后一站，不是上报内容）。
    """

    base_url: str
    token: str
    reason: str
    detail: str = ""
    component: str = "ppo-worker"
    course: str = ""
    job_id: str = ""
    it: int | None = None
    severity: str = "warn"
    worker_id: str = ""
    log: Callable[[str], None] | None = None


def report_error(spec: ErrorReportSpec) -> None:
    """上报一条云机错误；**立即返回**（发送在 daemon 线程里）。

    `base_url`/`token` 缺一 ⇒ 静默丢弃：没有 hub 地址就没有这条腿（旧调用方、离线无 hub 的
    本地预演、单测），而**这不是错误**（观测面没有不存在的义务）。
    """
    base_url, token = spec.base_url, spec.token
    if not base_url or not token:
        return
    reason, detail = spec.reason, spec.detail
    component, course, job_id = spec.component, spec.course, spec.job_id
    it, severity, worker_id, log = spec.it, spec.severity, spec.worker_id, spec.log
    payload = error_payload(ErrorPayloadSpec(
        worker=worker_id or default_worker_id(),
        reason=reason,
        component=component,
        detail=detail,
        course=course,
        job_id=job_id,
        it=it,
        severity=severity,
    ))

    def _send() -> None:
        ok = post_error(base_url, token, payload)
        if log is not None and not ok:
            # 失败只留一行给**云机日志**（那是它的最后一站），不重试、不抛。
            try:
                log(f"错误上报未送达（观测腿，失败即丢）：{payload['reason'][:120]}")
            except Exception:
                # 契约静默（G9 冻结，非旧债）：观测腿的最后一站，这条日志本身就是尽力而为 ——
                # 再套一层错误处理只能静默（上报此时已判定失败）。
                pass

    #: 上报线程归这里（`error-report-send`）：上报本身失败即丢，没人等它。
    runtime.Runtime(scope="error-report").thread(_send, name="send", daemon=True)
