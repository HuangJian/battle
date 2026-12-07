"""hub/result.py —— 回传与终局面（2026-09-24 S4 第十一刀）。

「这一份跑完了吗、成不成、为什么不成」的全部端点：

    POST /jobs/{id}/result   回传结果（weights_json + opt_tar + agg；v2 体按魔数自动识别）
    POST /jobs/{id}/fail     节点**确定性**失败回报（bun 装不上 / TS 取不到 / argv 非法）
    GET  /jobs/{id}/status   训练主循环轮询状态（pending/leased/done/failed/frozen/cancelled）
    GET  /jobs/{id}/result   取已落盘结果做三重校验（已失败 → 410 + 原因）
    POST /jobs/{id}/epoch    BC 每 epoch 回传（权重 resume + 指标行）
    GET  /jobs/{id}/resume   最新 epoch 权重（worker 重领时接续训练）
    GET  /jobs/{id}/bc-metrics  每 epoch 指标行

## 为什么这一组在账本里是 **L4**（比同批的另外三组高）

`_post_result` 走 `remote.push_dispatch.accept_result` —— 「校验必须一条不落」的那条纪律要求
推模式（hub 代发后取回）与拉模式（云机 POST 上来）用**同一个**校验函数。于是本模块依赖
`remote.push_dispatch`(L3) ⇒ 拓扑秩 **4**。宿主 `hub_server` 因此升到 **L5**（与 `remote.worker`
对称：两个宿主各组装自己的 L4 执行单元）。这不是口味：账本的秩断言会把标错的层当场报出来。
"""

from __future__ import annotations

import json
import os
import time
from email.message import Message
from io import BufferedIOBase
from typing import Any

from common.logutil import tag_logger
from common.protocol import (
    FAIL_BODY_MAX,
    RESULT_BODY_MAX,
    WIRE_V2_MAGIC,
    ProtocolError,
    unpack_result_v2,
)
from remote.push_dispatch import accept_result

#: 失败回报必须在 **hub 自己的日志流**里响亮喊出来（2026-12-01 用户口径：worker 和 hub
#: 两端都要报错，不要静默失败）。`BaseHTTPRequestHandler.log_message` 只走 handler 的
#: stderr，控制台吞掉它就只剩账本里一行 `job_failed`——现场看着像 hub 不知道 job 失败。
_log = tag_logger("hub-server", lambda: time)

#: 运行中日志尾的请求体上限（字节）。worker 只送最后 200 行；64KB 是防滥用/误发的硬门。
LOG_BODY_MAX = 64 * 1024


class ResultRoutes:
    """result 路由 mixin（`HubHandler(…, ResultRoutes, BaseHTTPRequestHandler)`）。"""

    # 由组合类（HubHandler）提供的运行时状态与通用助手——混入不继承 BaseHTTPRequestHandler，
    # 故需自行声明类型（否则 mypy 报 attr-defined）。⚠ 类型必须与 typeshed 逐字一致
    # （`headers: email.message.Message` / `rfile: BufferedIOBase` / `path: str`）：本混入在 MRO 里
    # 早于 BaseHTTPRequestHandler，声明成 Any 会把组合类里 `self.headers.get(...)` 的推断拓成 Any。
    hub: Any
    headers: Message
    path: str
    rfile: BufferedIOBase

    # 由组合类提供（实现都在 `hub.server.HubHandler`）——混入只声明类型。
    _clip: Any
    _job_or_404: Any
    _json: Any
    _lease_token: Any
    _log_reject: Any
    _read_capped_body: Any
    _read_raw_body: Any
    _worker_id: Any
    log_message: Any


    # ---- POST /jobs/{id}/result ----
    def _post_result(self) -> None:
        jid = self._job_or_404()
        if jid is None:
            return
        jd = self.hub._job_dir(jid)
        if not (jd / "manifest.json").exists():
            self._json({"error": "unknown job"}, 404)
            return
        # ★ 2026-10-17（plan/hub-server-memory-slim L2）：**先按声明长度把关再读**。
        # 旧实现走 `_read_raw_body()`（无界）⇒ 一个请求就能把 hub 顶到任意水位（随后
        # `json.loads` / `unpack_result_v2` 还要再翻一倍），那是全仓唯一一处无界读。
        raw = self._read_capped_body(RESULT_BODY_MAX)
        if raw is None:
            return
        # M0 统一计量：收到的 result 请求体字节（云上行实测）——即便后面校验失败
        # 也已实收，如实记录，供对账。
        self.hub.record_result_recv(jid, len(raw))
        # 竞速广播：**胜负已定就不再往下走**——结果已存在的回传一律 409（与租约无关；
        # 赢家可能持旧 token、输家根本没 token）。必须在租约校验**之前**：否则输了竞速
        # 的副本会因「非持有人」拿 403，而 worker 把 4xx 当确定性拒绝 → 报 job 失败。
        if (jd / "result").exists():
            # ★ 归属补记（plan/worker-contribution-view W2，O2 白算）：这条早退**不经过**
            # `accept_result`（它只看已写路径），若不在这里落 `job_rejected`，晚到者的 GPU
            # 时间在 hub 侧就一个字都没有。worker 取结果 POST 的 `X-Worker-Id`（新 worker
            # 必带；旧 worker 空串 = 匿名，不编身份）。
            reason = "result already stored (race loser / duplicate)"
            self.hub.append_ledger(
                jid,
                {
                    "event": "job_rejected",
                    "job_id": jid,
                    "worker": self._worker_id(),
                    "reason": reason,
                    "ts": self.hub._now(),
                },
            )
            self._log_reject(
                "result",
                jid,
                "409",
                course=self.hub.course_of(jid) or "",
                worker=self._worker_id(),
                reason=reason,
            )
            self._json({"error": reason}, 409)
            return
        try:
            # 方案B（2026-09-10）：v2 体（gzip 裸二进制段）**按魔数自动识别** —— 不依赖
            # Content-Type，故旧 worker（纯 JSON）与新 worker（v2）都能收。还原出的 dict
            # 与方案A 逐字段一致（二进制字段被重新 base64）⇒ 下游零改动。
            if raw.startswith(WIRE_V2_MAGIC):
                result = unpack_result_v2(raw)
            else:
                result = json.loads(raw.decode("utf-8"))
        except (ValueError, ProtocolError) as e:
            self._json({"error": f"result rejected: {e}"}, 400)
            return
        # 对账（job_id/data_fp/init_weights_fp/commit_echo）+ 租约校验 + 首写锁定：
        # 走 `push_dispatch.accept_result` —— **与 hub 中介 push 派发器同一个函数**。
        # 推模式下两条腿并存（云机 POST 上来 / hub 代发后取回），校验绝不能一条有一条无：
        # 那正是「一份对不上账的结果被静默落盘成一轮看起来正常的训练」的入口。
        lease_token = self._lease_token()
        code, why = accept_result(
            self.hub,
            jid,
            result,
            lease_token,
            log=lambda m: self.log_message("%s", m),
            worker=self._worker_id(),
        )
        if code != 200:
            # 与 claim 侧同规（2026-09-24 事故）：拒收必须在 hub 日志里留下
            # 「谁、哪门课、为什么」——worker 侧只会看到「HTTP 409/410」。
            self._log_reject(
                "result",
                jid,
                str(code),
                course=self.hub.course_of(jid) or "",
                worker=self._worker_id(),
                reason=why,
            )
            self._json({"error": why}, code)
            return
        self._json({"job_id": jid, "status": "accepted"})


    # ---- POST /jobs/{id}/fail（节点确定性失败回报；2026-09-17）----
    def _post_fail(self) -> None:
        """节点判定「这个 job 在这台机器上跑不成」时回报原因（bun 缺失 / TS 运行时
        取不到 / argv 非法）。训练侧随后从 `GET /jobs/{id}/result` 拿到 **410 + 原因**，
        立刻停腿——不再等 25 分钟超时（超时会把「能力缺失」写成「网络/排队问题」）。

        鉴权同 release/result（H2：活租约须持有人）；首写锁定见 store_job_failure。
        """
        jid = self._job_or_404(known=True)
        if jid is None:
            return
        raw = self._read_raw_body()
        if raw is None:
            return
        if len(raw) > FAIL_BODY_MAX:
            self._json({"error": "fail body too large"}, 400)
            return
        try:
            body = json.loads(raw.decode("utf-8"))
        except ValueError as e:
            self._json({"error": f"bad json: {e}"}, 400)
            return
        if not isinstance(body, dict) or not isinstance(body.get("reason"), str) or not body["reason"]:
            self._json({"error": "reason 必填（非空字符串）"}, 400)
            return
        lease_token = self._lease_token()
        if not self.hub.result_token_ok(jid, lease_token):
            self._json({"error": "lease mismatch — 非本 job 租约持有人"}, 403)
            return
        rec = {
            "reason": self._clip(body["reason"], 2000),
            "kind": self._clip(body.get("kind", ""), 200),
            "detail": self._clip(body.get("detail", ""), 4000),
            "worker": self._clip(body.get("worker", ""), 200),
            "ts": self.hub._now(),
        }
        recorded = self.hub.store_job_failure(jid, rec)
        if recorded:
            # 账本事件（审计 + 控制台训练日志可见）：训练侧与会话结束后的复盘都能
            # 看到「哪一轮、哪台机器、为什么失败」，而不是一行超时。
            # 多课程：账本是**每课程一份**，所以追加必须带 job_id 让调度面先解归属
            #（旧单课程 hub 只有一份账本，不需要这个参数）。
            self.hub.append_ledger(
                jid,
                {
                    "event": "job_failed",
                    "job_id": jid,
                    "reason": rec["reason"],
                    "kind": rec["kind"],
                    "worker": rec["worker"],
                    "ts": rec["ts"],
                },
            )
            _log(f"★ JOB FAILED {jid}（worker={rec['worker'] or '?'}）：{rec['reason']}")
        self._json(
            {"job_id": jid, "status": "failed-recorded" if recorded else "already-recorded"}
        )


    # ---- POST /jobs/{id}/log（运行中日志尾回传；2026-12-07 用户口径）----
    def _post_log(self) -> None:
        """接收脚本运行中的日志尾（`{"tail": "..."}` → `<job>/log.tail`）。

        鉴权同 result（活租约持有人）。写临时文件再原子替换：GET 侧永远读到完整的一份。
        """
        jid = self._job_or_404(known=True)
        if jid is None:
            return
        raw = self._read_capped_body(LOG_BODY_MAX)
        if raw is None:
            return
        try:
            body = json.loads(raw.decode("utf-8"))
        except ValueError as e:
            self._json({"error": f"bad json: {e}"}, 400)
            return
        if not isinstance(body, dict) or not isinstance(body.get("tail"), str):
            self._json({"error": "tail 必填（字符串）"}, 400)
            return
        lease_token = self._lease_token()
        if not self.hub.result_token_ok(jid, lease_token):
            self._json({"error": "lease mismatch — 非本 job 租约持有人"}, 403)
            return
        jd = self.hub._job_dir(jid)
        p = jd / "log.tail"
        try:
            tmp = jd / "log.tail.tmp"
            tmp.write_text(str(body["tail"])[-LOG_BODY_MAX:], encoding="utf-8")
            os.replace(tmp, p)
        except OSError as e:
            self._json({"error": f"log 写入失败: {e}"}, 500)
            return
        self._json({"job_id": jid, "status": "accepted"})

    # ---- GET /jobs/{id}/log（运行中日志尾读面）----
    def _get_log(self) -> None:
        jid = self._job_or_404()
        if jid is None:
            return
        jd = self.hub._job_dir(jid)
        try:
            tail = (jd / "log.tail").read_text(encoding="utf-8")
        except OSError:
            tail = ""
        self._json({"job_id": jid, "tail": tail})

    # ---- GET /jobs/{id}/status ----
    def _get_status(self) -> None:
        jid = self._job_or_404()
        if jid is None:
            return
        jd = self.hub._job_dir(jid)
        if not (jd / "manifest.json").exists():
            self._json({"error": "unknown job"}, 404)
            return
        fail = self.hub.job_failure(jid)
        frozen = self.hub.frozen_info(jid)
        if (jd / "result" / "result.json").exists():
            state = "done"
            # script 的 exit_code 旁挂（2026-12-07）：result 在 ≠ 成功。worker 受理时
            # 写 `result/exit_code`；非 0 判 failed，避免控制台把崩溃任务显示成「完成」。
            try:
                ec = (jd / "result" / "exit_code").read_text(encoding="utf-8").strip()
            except OSError:
                ec = ""
            if ec not in ("", "0"):
                state = "failed"
        elif fail is not None:
            # 终局（2026-09-17）：节点已报确定性失败——控制台与 wait_job 的收尾
            # 二次确认都读这个 state，不必再去 /result 取 410。
            state = "failed"
        elif (self.hub.lease_expires_in(jid) or 0.0) > 0:
            state = "leased"
        elif frozen is not None:
            # ★ 毒包熔断（§4.1）：终局状态之一（与 pending/leased 并列）。训练侧只要
            # “还会不会有人来跑”这一个答案，而冻结的答案就是「不会，除非人工解冻」。
            # ★ 2026-10-17：它排在 `cancelled` **之前**——冻结带着诊断与人工动作
            # （`POST /admin/unfreeze`），既冻又被撤的 job 给更具体的那一档。
            state = "frozen"
        elif self.hub.ledger_net_state(jid) == "job_cancelled":
            # ★ 2026-10-17（plan/export-must-not-cancel-live-job §5，2026-10-16 事故）：
            # 账本已撤（`job_cancelled`）⇒ **池里没有它**（`_unfinished_pending` 读的同一份
            # 账本）⇒ 「还会不会有人来跑」的答案是「不会」。此前这里落到 `pending`，等待侧
            # 只能一直等（y5-hide 空等 3h+）：trainer 侧 M2 写的撤单行就在**同一份**
            # `training_log.jsonl` 里（hub 的 `jsonl_path` 与训练的 `self._jsonl_path` 同源），
            # 差的就是这一档读数。顺序理由：有活租约 = 真有人在算 ⇒ 仍是 `leased`
            # （2026-10-03 用户裁决「不管在算的，只管没领的」）。
            state = "cancelled"
        else:
            state = "pending"
        resp: dict = {"job_id": jid, "state": state}
        # 调度面摘要（2026-09-22）：cancel-watcher 靠 `landed` 判是否停算；`computing_at`
        # 是掉队阈值的时基；`priority` 是「我该不该继续算」的现成答案。旧读方忽略未知字段。
        sched = self.hub.job_status(jid)
        for k in ("landed", "ready", "computing_at", "epoch"):
            if k in sched:
                resp[k] = sched[k]
        if state in ("pending", "leased") and "priority" in sched:
            resp["priority"] = sched["priority"]
            resp["priority_reason"] = sched["reason"]
        if frozen is not None:
            resp["reclaims"] = int(frozen.get("reclaims", 0) or 0)
            resp["frozen_at"] = float(frozen.get("ts", 0.0) or 0.0)
            resp["last_worker"] = str(frozen.get("worker", "") or "")
        if fail is not None and state == "failed":
            resp["reason"] = str(fail.get("reason", ""))
            resp["fail_kind"] = str(fail.get("kind", ""))
            self._json(resp)
            return
        # P3b 可观测：租约剩余秒 + 距上次心跳秒（worker 吞错保持现状，文档化——
        # 心跳 5xx 时 worker 侧只记日志不抛，见 worker._hb_loop）。
        if state == "leased":
            resp["lease_expires_in"] = self.hub.lease_expires_in(jid)
            resp["last_heartbeat_ago"] = self.hub.last_heartbeat_ago(jid)
        self._json(resp)


    # ---- GET /jobs/{id}/result ----
    def _get_result(self) -> None:
        jid = self._job_or_404()
        if jid is None:
            return
        r = self.hub.get_result(jid)
        if r is None:
            # 410 = 这个 job **不会有结果**（节点已报确定性失败，原因在体内）。
            # 刻意不用 404（那是「还没回来，继续等」）也不用 5xx（调用方按瞬时错误
            # 重试）——410 让 wait_job 立刻带着原因收兵，而不是等满 25 分钟。
            fail = self.hub.job_failure(jid)
            if fail is not None:
                self._json(
                    {
                        "job_id": jid,
                        "failed": True,
                        "error": str(fail.get("reason", "job failed")),
                        "fail_kind": str(fail.get("kind", "")),
                        "fail_detail": str(fail.get("detail", "")),
                    },
                    410,
                )
                return
            froze = self.hub.frozen_info(jid)
            if froze is not None:
                # ★ 毒包熔断（§4.1）：冻结也是「不会有结果」——不把训练侧挂在 25 分钟
                # 超时上（那正是本次事故的形态：真实原因在最里面，外面只剩一行超时）。
                # fail_kind 与节点失败区分开（控制台/日志能一眼看出这是熔断，不是能力缺失）。
                self._json(
                    {
                        "job_id": jid,
                        "failed": True,
                        "error": (
                            f"job 已被 hub 熔断冻结：连续 {int(froze.get('reclaims', 0) or 0)} 次"
                            "认领后零回传（疑似内容决定性毒包）——人工确认后 "
                            f"POST /admin/unfreeze job_id={jid} 解冻重发"
                        ),
                        "fail_kind": "PoisonFrozen",
                        "fail_detail": (
                            f"last_worker={froze.get('worker') or '?'} "
                            f"reclaims={int(froze.get('reclaims', 0) or 0)}"
                        ),
                    },
                    410,
                )
                return
            self._json({"error": "not done"}, 404)
            return
        # M0 统一计量：把 hub 侧传输层实测字节（additive 的 wire_hub 键）随结果
        # 一并回给训练主循环——旧读方忽略未知键，旧 result.json 不受影响。
        stats = self.hub.wire_stats(jid)
        if stats:
            r = {**r, "wire_hub": stats}
        self._json(r)


    # ---- POST /jobs/{id}/epoch（BC 每 epoch 回传：权重 resume + 指标行，2026-09-13）----
    def _post_bc_epoch(self) -> None:
        jid = self._job_or_404(known=True)
        if jid is None:
            return
        raw = self._read_raw_body()
        if raw is None:
            return
        if len(raw) > self.hub.BC_EPOCH_BODY_MAX:
            self._json({"error": "epoch body too large"}, 400)
            return
        try:
            body = json.loads(raw.decode("utf-8"))
        except ValueError as e:
            self._json({"error": f"bad json: {e}"}, 400)
            return
        # 租约口径与 result 相同：活租约须持有人（防被顶掉的旧 worker 用旧 epoch
        # 覆盖新 resume）；无租约（过期/释放/重启后）照收——resume 是幂等覆盖存最新。
        lease_token = self._lease_token()
        if not self.hub.result_token_ok(jid, lease_token):
            self._json({"error": "lease mismatch — 非本 job 租约持有人"}, 403)
            return
        if not self.hub.store_bc_epoch(jid, body):
            self._json({"error": "invalid epoch body"}, 400)
            return
        self._json({"job_id": jid, "status": "accepted"})


    # ---- GET /jobs/{id}/resume（最新 epoch 权重——worker 重领时接续训练）----
    def _get_bc_resume(self) -> None:
        jid = self._job_or_404()
        if jid is None:
            return
        r = self.hub.get_bc_resume(jid)
        if r is None:
            self._json({"error": "no resume checkpoint"}, 404)
            return
        self._json(r)


    # ---- GET /jobs/{id}/epoch-weights/{epoch}（按 epoch 取不可变快照，#12）----
    def _get_bc_epoch_weights(self) -> None:
        """按 epoch 取归档权重；不存在 = 404（调用方据此跳过该边界 eval）。"""
        jid = self._job_or_404()
        if jid is None:
            return
        try:
            epoch = int(self.path.split("?", 1)[0].rstrip("/").rsplit("/", 1)[-1])
        except ValueError:
            self._json({"error": "bad epoch"}, 400)
            return
        r = self.hub.get_bc_epoch_weights(jid, epoch)
        if r is None:
            self._json({"error": "no epoch snapshot"}, 404)
            return
        self._json(r)


    # ---- GET /jobs/{id}/bc-metrics（训练机/run_bc 轮询每 epoch 指标行）----
    def _get_bc_metrics(self) -> None:
        jid = self._job_or_404()
        if jid is None:
            return
        self._json({"job_id": jid, "rows": self.hub.get_bc_metrics(jid)})
