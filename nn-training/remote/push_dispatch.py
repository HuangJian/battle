"""remote/push_dispatch.py — hub 中介的 push 派发（2026-09-18，P1 余下）。

用户口径（2026-09-18）：
  · push 模式下，hub 按**队列顺序**轮番向**空闲** ppo worker 推送任务；
  · 已推送任务超时则**回落队首**并改为推送**其它** worker；
  · 离线模式的课程不实时派发 ppo，但仍接收 it 权重/指标回传；
  · 每课程 **1 主 + N 备份**（§2.9）：主副本分走课程内硬序，备份只在主副本已 ready 或
    掉队（同一张优先级表）时由 hub 显式授权派发——空闲的卡不再靠「无排序硬抢」。

形状（为什么这样切）：
  * **注册表**（`PushWorkers`）：读 rl-config `nodes[]` 里 `gpu_push` 的条目——控制台的
    「worker 登记入口」回写的正是它们——并周期 `GET /ping` 探活；热重载按 mtime，控制台
    写完配置不必重启 hub（这个入口的全部意义就在这）。判据与训练侧 `gpu_push_nodes`
    **同一把尺子**（`gpu_push` + `enabled`），否则会出现「训练侧认为该推这台、hub 认为
    一台都没有」——症状是 job 永远躺在队首。
  * **派发器**（`PushDispatcher`）：每拍只做「挑活 + 挑 worker」，**每课程至多一份在途**
    （轮 N+1 依赖轮 N 的权重，课程内本就有硬序；跨课程并行）；上传/等待/回灌放在**每份
    job 一条线程**里——几十 MB 的 POST 绝不能阻塞调度拍。
  * 结果入账与云机 POST 上来那条路**共用同一个函数**（`accept_result`）：两条腿的校验
    （job_id/data_fp/init_weights_fp/commit_echo 对账 + 首写锁定 + 租约校验）不可能一个
    有一个无——那正是「推模式静默写出错位结果」的入口。

与 pull 的关系：租约同源（`claim(..., worker_id="push:<id>")` + 心跳续租），所以「hub 代持
的推送」与「云机自领」在多课程调度面上是同一类占用——`/admin/queue` 的 inflight 持有人
一眼能分清是哪条腿（`push:` 前缀），避让记录（`_stale_holders`）也按同一身份比对。

本模块**不 import hub_server**（避免环）：hub 以鸭子类型传入，只用它的公开调度面
（`courses/claimable_job_ids/role_blocked/claim/heartbeat/release/store_result/
store_job_failure/_job_dir`；★M4b：`mode_of` 随模式退役）。
"""

from __future__ import annotations

import http.client
import json
import secrets
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from threading import Lock
from typing import Any

from common import net_http, runtime
from common.errors import NET_ERRORS
from common.logutil import course_tag, tag_logger, tagged
from common.protocol import (
    AUTH_HEADER,
    BLOB_NAMES,
    BOTH_ROLE_KINDS,
    CAP_GPU_PUSH,
    CAP_REPLAY_CORPUS,
    CLAIM_MODE_BACKUP,
    CLAIM_MODE_EXCLUSIVE,
    CLAIM_TTL_SEC,
    PRIORITY_HIGH,
    PRIORITY_HIGHEST,
    PRIORITY_LOW,
    PRIORITY_MEDIUM,
    PUSH_AHEAD_DEFAULT,
    PUSH_COOLDOWN_SEC,
    PUSH_DEAD_MISSES,
    PUSH_PING_SEC,
    PUSH_POLL_SEC,
    PUSH_SLOW_RESULT_SEC,
    PUSH_SLOW_UPLOAD_SEC,
    PUSH_TIMEOUT_SEC,
    ROLE_ONLINE,
    TS_CODE_NAME,
    ProtocolError,
    RetryableError,
    blob_path,
    find_payload,
    normalize_manifest,
    pick_push_worker,
    push_job_wants_hub_push,
    push_worker_from_node,
    push_worker_id_of,
    rotation_order,
    validate_result,
)
from hub.store_leases import LeaseSpec

#: 缺省登记来源：仓库的 `nn-training/rl-config.json`（控制台 worker 登记入口回写的那个文件）。
DEFAULT_PUSH_CONFIG = Path(__file__).resolve().parents[1] / "rl-config.json"


_log_default = tag_logger("hub-push", lambda: time)


def _status_of(body: bytes) -> str:
    """202 体里的 `status`（`queued` / `running` / …）；读不动 ⇒ 空串（= 旧行为）。

    新 worker 对排队单回 `{"status": "queued"}`（`WorkerServerState.get` 认 `_pending`），
    旧 worker 对排队单一律 404（它根本不会收到排队单：忙时回 409）。
    """
    try:
        doc = json.loads(body.decode("utf-8")) if body else {}
    except (ValueError, UnicodeDecodeError):
        return ""
    return str((doc or {}).get("status") or "") if isinstance(doc, dict) else ""


#: 「这一发没答」的真失败形态（`_http` 的路面）：传输面 = `NET_ERRORS`（OSError 盖 URLError /
#: 超时 / TLS），再加 `http.client.HTTPException`（状态行/体被截断）与 `ValueError`（URL 拼不对）。
#: **4xx/5xx 不算**（那是「有答」，见 `_http` docstring）。把自家 bug 落进这个集，现场就是
#: 「这台 worker 一会儿连得上一会儿连不上」，而调度据此把人换掉。
_PUSH_HTTP_ERRORS: tuple[type[BaseException], ...] = (*NET_ERRORS, http.client.HTTPException, ValueError)


def _http(
    url: str,
    key: str,
    path: str,
    *,
    timeout: float,
    method: str = "GET",
    data: bytes | None = None,
) -> tuple[int, bytes] | None:
    """对 GPU worker_server 发一次请求；**网络层失败返回 None**（调用方按「没答」处理）。

    4xx/5xx 是**有答**（带状态码），只有连不上/超时/读断才是 None —— 分开这两种是刻意的：
    「worker 忙（409）」不该判它离场，而「连不上」必须尽快触发回落队首换人。
    """
    req = urllib.request.Request(
        f"{url.rstrip('/')}{path}",
        data=data,
        method=method,
        headers={AUTH_HEADER: f"Bearer {key}"},
    )
    try:
        with net_http.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        try:
            return e.code, e.read()
        except (OSError, http.client.HTTPException):
            # 有答但体读不出来（截断/对端早关）：状态码已经是结论，体丢了就交空串
            return e.code, b""
    except _PUSH_HTTP_ERRORS:
        return None


# 公开接缝：生产调用与测试替换都经这个名字；旧私有名只保留直接调用。
http_request = _http


# ---------------------------------------------------------------- 节点终局失败（410）

#: 410 体里缺 `fail_detail`（旧 worker）时的**回落现场**。为什么保留一句常量而不是留空：
#: `fail.json` 的 `detail` 是控制台错误登记表要上屏的字段，「hub 代发后取回」至少说清
#: 「这条失败是 push 腿代理看到的、没有本机 traceback」——与留空（读成「没有现场」）不同。
PUSH_FAILURE_DETAIL_FALLBACK = "hub push dispatch（hub 代发后取回）"


def push_failure_record(fb: dict, worker_id: str, ts: int) -> dict:
    """节点 410 体 → `store_job_failure` 的记录（**唯一实现**，与 `hub/result.py`:173-178 同键集）。

    `fail_detail` 取自 `remote/worker_server.py` 的 410 体（`exc_tail` 的 traceback 尾段，
    2026-10-16，plan/component-error-registry §4.3-S3a）：此前这里写死常量，于是云机的
    traceback 永远回不来，控制台 /errors 页只能显示「hub 代发后取回」。缺字段（旧 worker）
    ⇒ 回退常量（不可知 ≠ 没有，但也不编）。
    """
    return {
        "reason": str(fb.get("error") or "worker 判定跑不成")[:2000],
        "kind": str(fb.get("fail_kind") or "")[:200],
        "detail": str(fb.get("fail_detail") or PUSH_FAILURE_DETAIL_FALLBACK)[:4000],
        "worker": worker_id,
        "ts": ts,
    }


# ---------------------------------------------------------------- 结果入账（两条腿共用）


def _append_attribution(hub: Any, jid: str, event: str, worker: str, reason: str) -> None:
    """承接归属事件的唯一写点（两条腿共用）：身份 = 显式传入 ∪ 当前租约持有人。

    读侧（dashboard `server/contribution.ts`）按 `job_completed` 的 job_id join
    `job_result_accepted` 取 worker；`job_rejected` 就是「晚到·白算」的唯一数据源。
    hub 的 `JobStore.jsonl_path` 就是 `tmp/<课>/training_log.jsonl` ⇒ 事件与
    训练侧 `job_completed` **同一份账本**，不新建账本（plan W2 / N4）。
    """
    w = str(worker or "").strip()
    if not w:
        # 旧 worker 不带 `X-Worker-Id`：回退到当前租约持有人。⚠ `lease_worker` 住在每课
        # `JobStore`（`HubQueue` 没有）⇒ 必须经 `_store_of` 解析归属课程——直接
        # `hub.lease_worker` 会 AttributeError（结果面 500），2026-10-03 全量门禁抓到。
        store_of = getattr(hub, "_store_of", None)
        st = store_of(jid) if callable(store_of) else None
        if st is not None:
            w = str(st.lease_worker(jid) or "")
    body: dict[str, Any] = {"event": event, "job_id": jid, "worker": w, "ts": hub._now()}
    if reason:
        body["reason"] = reason
    hub.append_ledger(jid, body)


def accept_result(
    hub: Any,
    jid: str,
    result: dict,
    lease_token: str,
    *,
    log: Any = None,
    worker: str = "",
) -> tuple[int, str]:
    """把一份 worker 回传结果校验并入账；返回 `(HTTP 状态, 说明)`。

    与 hub `_post_result` 的校验**逐条同源**（对账 → 租约 → 首写锁定），抽出来是为了让
    「云机 POST 上来」与「hub 代发后取回」两条腿不可能一条校验一条不校验——推模式若跳过
    对账，错的权重会被静默落盘成一轮「看起来正常」的训练。

    `log` 只在 400 时用（拒收原因必须留痕：云端结果对不上账是事故级信号）。

    `worker`（plan/worker-contribution-view W2）：本份结果的**归属身份**——直连腿传结果 POST
    的 `X-Worker-Id`；push 腿传 `push:<id>`（与认领时租约持有人同字）。承接成功写
    `job_result_accepted`；409 写 `job_rejected`（「白算」的账）。
    """
    jd = hub._job_dir(jid)
    if not (jd / "manifest.json").exists():
        return 404, "unknown job"
    try:
        manifest = json.loads((jd / "manifest.json").read_text(encoding="utf-8"))
        normalize_manifest(manifest)
        validate_result(result, manifest, commit_echo_must_match=True)
    except (ValueError, ProtocolError) as e:
        if log:
            log(f"result rejected for job {jid}: {e}")
        return 400, f"result rejected: {e}"
    if not hub.result_token_ok(jid, lease_token):
        return 403, "lease mismatch — 非本 job 租约持有人"
    if not hub.store_result(jid, result):
        _append_attribution(
            hub, jid, "job_rejected", worker, "result already stored (duplicate write-back)"
        )
        return 409, "result already stored (duplicate write-back)"
    _append_attribution(hub, jid, "job_result_accepted", worker, "")
    # ★ 结果落地 ⇒ 这份活**已结束**，租约当场就该收（2026-10-11 用户报障：首页把一台机的
    # 多份「结果已落盘但租约没放」的旧活全标成「计算中」，一台盘看着同时在算 4 轮）。
    #
    # 为什么必须放在这里（而不是让 worker 自己 release）：本函数是**结果入账的唯一入口**，
    # 直连腿（云机 POST）与 push 腿（hub 代发后取回）共用它 ⇒ 在这里收，两条腿同时治好，
    # 也不会出现「一条腿收了、另一条没」的第二套判据（本模块头注的那条纪律）。
    #
    # 为什么不靠租约自然过期：`CLAIM_TTL_SEC=300s` 是「worker 死了」的兜底，不是「干完了」
    # 的通知。靠它回收 ⇒ 每份活结束后 5 分钟内 `/admin/queue` 仍把它报成 inflight，
    # 而 `computing_ago` 非空 ⇒ 读面（`buildWorkerLive`）一律推进「计算中」段 ⇒ 屏上撒谎。
    #
    # 释放是安全的：`claimable_job_ids` 独立按「已有结果」剔除（store_ledger.py:191），
    # 所以 release 之后这份 job **不会**回池被重跑；而 release 只在首写成功（200）后调，
    # 409 输家（备份副本）走不到这里——那份**本就没租约**（`CLAIM_MODE_BACKUP` 不设租约），
    # token 为空 ⇒ 即便调了也是无副作用 no-op（`release` 对空 token 直接 False）。
    hub.release(jid, lease_token)
    return 200, "accepted"


# ---------------------------------------------------------------- 注册表 + 探活


class PushWorkers:
    """push worker 登记表 + 周期探活（hub 中介推送的唯一输入）。

    来源三条，按优先级合并（后写的覆盖先写的同 id 条目）：
      ① rl-config `nodes[]` 里 `gpu_push` 且 enabled 的条目（**控制台 worker 登记入口**
         回写的目标）——按 mtime 热重载；
      ② 运行时 `add()` 的条目（`POST /admin/push-workers`，volatile）；
      ③ `remove()` 的 id 进删除名单（覆盖面 ① 的条目，volatile）。

    `capability`（2026-10-23，plan/push-mode-notebooks §6.6）：同一个类服务两种推送腿——GPU
    派发器用缺省 `gpu_push`（行为逐字节不变），离线派发器传 `offline_push`。两条腿**共享**探活/
    热重载/忙闲语义，只把「哪些节点算数」的参数化：第三份登记表会立刻漏掉一个修复（例如
    “探活失败 ⇒ 当局忙”）。返回条目形状与能力无关。

    「在线」= 探活答过 200 且连续失败未达 `PUSH_DEAD_MISSES`。**从没答过 = 不在线**：
    宁可这一拍不推（等下一次探活），也不要往一台可能是死的机器上推几十 MB。
    探活失败但未达阈值时置 `busy=True`（状态未知 ⇒ 当它在忙）——否则一次隧道抖动就会
    让调度器认为它空闲并二次推送同一门课。
    """

    def __init__(
        self,
        config_path: Path | str | None = None,
        *,
        now_fn: Any = time.time,
        log: Any = _log_default,
        ping_sec: float = PUSH_PING_SEC,
        ping_timeout: float = 3.0,
        capability: str = CAP_GPU_PUSH,
    ) -> None:
        self.path = Path(config_path) if config_path else DEFAULT_PUSH_CONFIG
        self.capability = str(capability or CAP_GPU_PUSH)
        self.ping_sec = float(ping_sec)
        self.ping_timeout = float(ping_timeout)
        self._now = now_fn or time.time
        self._log = log or _log_default
        self._lock = Lock()
        self._workers: dict[str, dict] = {}
        self._extra: dict[str, dict] = {}
        self._removed: set[str] = set()
        #: 有本能力键却没进派发表的节点（`id -> {id,url,why}`）；只服务读面与排障。
        self._blocked: dict[str, dict] = {}
        self._mtime: float = -1.0
        self._last_ping: float = 0.0
        self.reloads = 0

    # ---- 登记表 ----
    def reload(self, force: bool = False) -> bool:
        """从 rl-config 重读登记表（mtime 变了才读）。返回是否真的重读了。

        保留既有探活状态（重读配置不该把在线/忙闲清零——控制台改一个节点不该让所有
        节点「重新上线」并触发一轮重复派发）。
        """
        try:
            mtime = self.path.stat().st_mtime
        except OSError:
            return False
        with self._lock:
            if not force and mtime == self._mtime:
                return False
            self._mtime = mtime
        try:
            raw = self.path.read_text(encoding="utf-8-sig")
            cfg = json.loads(raw)
        except (OSError, ValueError) as e:
            self._log(f"WARN 读 push 登记表 {self.path} 失败（{e}）——沿用上一份")
            return False
        nodes = cfg.get("nodes") if isinstance(cfg, dict) else None
        if not isinstance(nodes, list):
            return False
        fresh: dict[str, dict] = {}
        blocked: dict[str, dict] = {}
        for n in nodes:
            w = push_worker_from_node(n, self.capability)
            if w is not None:
                fresh[w["id"]] = w
                continue
            why = node_block_reason(n, self.capability)
            if why:
                # ★ 2026-10-25：**有本能力键却没进派发表**的节点必须可见 —— 真机现场是
                #   「云机注册成功、hub 一个单不派」，而 `/admin/offline-push-workers` 只显示
                #   `workers: []`，看不出是被 `enabled=false` 挡住的。
                bid = str((n or {}).get("id") or (n or {}).get("url") or "?")
                blocked[bid] = {"id": bid, "url": str((n or {}).get("url") or ""), "why": why}
        with self._lock:
            self._blocked = blocked
            # 运行时 add() 的条目必须在重载后仍在表里（它们住 `_extra` 就是为了这个）：
            # 否则控制台/冒烟临时挂的那台会在下一次 mtime 变化时静默消失。
            for wid, w in self._extra.items():
                fresh.setdefault(wid, {**_WORKER_DEFAULTS, **w})
            for wid, w in list(fresh.items()):
                merged = {**_WORKER_DEFAULTS, **w}
                old = self._workers.get(wid)
                if old is not None:
                    merged.update({k: old[k] for k in _KEEP_ON_RELOAD if k in old})
                merged["online"] = bool(merged.get("online"))
                merged["busy"] = bool(merged.get("busy"))
                fresh[wid] = merged
            self._workers = fresh
            self.reloads += 1
        return True

    def add(self, rec: dict) -> dict:
        """运行时登记一个 worker（id 缺省用 url）；返回归一条目。

        `capability` 由本登记表决定（不读 rec）：GPU 端点只能往 GPU 表里加、离线端点只能往
        离线表里加 —— 否则一个 `POST /admin/offline-push-workers` 就能把离线节点塞进 GPU 派发器。
        """
        w = push_worker_from_node({**rec, self.capability: True}, self.capability)
        if w is None:
            raise ProtocolError("worker 条目需要非空 url（gpu_push 由本端点隐含）")
        with self._lock:
            self._extra[w["id"]] = w
            self._removed.discard(w["id"])
            self._workers.setdefault(w["id"], {**_WORKER_DEFAULTS, **w})
        return w

    def remove(self, wid: str) -> bool:
        """撤下一个 worker：进删除名单（覆盖面①）并从运行时表里去掉。"""
        wid = str(wid or "")
        if not wid:
            return False
        with self._lock:
            hit = self._extra.pop(wid, None) is not None or wid in self._workers
            self._removed.add(wid)
            self._workers.pop(wid, None)
        return hit

    def snapshot(self) -> list[dict]:
        """有效 worker 列表（含探活状态）——纯拷贝，调用方可随意改。"""
        with self._lock:
            merged: dict[str, dict] = {}
            for wid, w in self._workers.items():
                if wid in self._removed:
                    continue
                merged[wid] = {**w}
            for wid, w in self._extra.items():
                if wid in self._removed:
                    continue
                merged[wid] = {
                    **w,
                    **{k: v for k, v in merged.get(wid, {}).items() if k in _KEEP_ON_RELOAD},
                }
        return list(merged.values())

    def last_ping_at(self) -> float:
        return self._last_ping

    def is_online(self, wid: str) -> bool:
        with self._lock:
            w = self._workers.get(wid)
        return bool(w and w.get("online"))

    def note_fields(self, wid: str, **fields: Any) -> None:
        """记一笔与探活无关的观察值（派发器的即时回填 / 协议门的结果）。

        为什么需要它：登记表条目的字段（`busy` / `proto_ok` …）只有本模块能安全改 —— 让调用方
        直接碰 `_workers` 就等于把「谁写探活状态」这张表撕成两半。条目不在（被删/重读掉了）
        ⇒ 空操作，不凭空造条目。
        """
        with self._lock:
            rec = self._workers.get(str(wid))
            if rec is not None:
                rec.update(fields)
            # 运行时 `add()` 的条目在 `snapshot()` 里优先取 `_extra`（且只保留
            # `_KEEP_ON_RELOAD` 那一小组运行时字段）⇒ 两处都要写，否则探活结果只活一份影子。
            extra = self._extra.get(str(wid))
            if extra is not None:
                extra.update(fields)

    def note_push(self, wid: str, ok: bool) -> None:
        """记一次推送结局（观测用；失败的那次会让 `misses` 之外的计数动起来）。"""
        with self._lock:
            w = self._workers.get(wid)
            if w is None:
                return
            key = "pushed_ok" if ok else "pushed_fail"
            w[key] = int(w.get(key, 0)) + 1

    # ---- 探活 ----
    def ping_all(self) -> dict[str, str]:
        """周期探活（GET /ping）：更新在线/忙闲/排队深度；返回 `id -> ok|miss`。"""
        now = self._now()
        out: dict[str, str] = {}
        for w in self.snapshot():
            wid = str(w["id"])
            res = http_request(w["url"], w.get("key", ""), "/ping", timeout=self.ping_timeout)
            status = None if res is None else res[0]
            ok = status == 200
            body: dict = {}
            if ok and res is not None:
                try:
                    loaded = json.loads(res[1].decode("utf-8"))
                    body = loaded if isinstance(loaded, dict) else {}
                except ValueError:
                    body = {}
            with self._lock:
                rec = self._workers.get(wid)
                if rec is None:
                    continue
                if ok:
                    rec["online"] = True
                    rec["misses"] = 0
                    rec["last_ok"] = now
                    rec["last_err"] = ""
                    rec["busy"] = bool(body.get("busy"))
                    rec["queued"] = int(body.get("queued") or 0)
                    rec["done"] = int(body.get("done") or 0)
                    # 能力位（2026-11-16，plan/replay-corpus.plan.md D2/B7）：旧 worker_server
                    # 的 /ping 没有该字段 ⇒ False；replay job 不会推给它。
                    caps = body.get("capabilities")
                    rec["replay_corpus"] = (
                        isinstance(caps, list) and CAP_REPLAY_CORPUS in caps
                    )
                else:
                    rec["misses"] = int(rec.get("misses", 0)) + 1
                    if rec["misses"] >= PUSH_DEAD_MISSES:
                        rec["online"] = False
                    # 状态未知 ⇒ 当它在忙：一次抖动不能让调度器把它当空闲并二次推送。
                    rec["busy"] = True
                    rec["last_err"] = "no-answer" if status is None else f"HTTP {status}"
            out[wid] = "ok" if ok else "miss"
        self._last_ping = now
        return out

    def state(self) -> dict:
        """`/admin/push-workers` 的观测体。"""
        return {
            "config": str(self.path),
            "capability": self.capability,
            "config_mtime": self._mtime,
            "reloads": self.reloads,
            "last_ping_ago": round(self._now() - self._last_ping, 1) if self._last_ping else None,
            "ping_sec": self.ping_sec,
            "workers": self.snapshot(),
            #: 有本能力键却**进不了派发表**的节点（`enabled=false` / url 空）+ 原因。
            "blocked": sorted(self._blocked.values(), key=lambda r: str(r.get("id"))),
            "removed": sorted(self._removed),
        }


def node_block_reason(node: object, capability: str = "gpu_push") -> str:
    """有本能力键、但**进不了派发表**的原因（`""` = 不是这台的问题，不报）。

    与 `push_worker_from_node` 互补：那边只回答「算不算」，这边回答「为什么不算」。
    ⚠ 只对**带本能力键**的节点给理由 —— 否则离线派发器会把一堆 GPU 节点列成「被挡」。
    """
    if not isinstance(node, dict) or not node.get(capability):
        return ""
    if not node.get("enabled", True):
        return "enabled=false（控制台停用 ⇒ hub 不派单；启用后立刻生效）"
    if not str(node.get("url") or "").strip():
        return "url 空"
    return ""


#: 条目的统一形状：任何来源（配置 / 运行时 add）进来都带这套字段——消费者（挑选器、
#: `/admin/push-workers`）不必再防 KeyError，而「没探活过」永远表达为 `online=False`。
_WORKER_DEFAULTS = {
    "online": False,
    "busy": False,
    "queued": 0,
    "done": 0,
    "misses": 0,
    "last_ok": None,
    "last_err": "",
}

#: 重读配置/合并时保留的运行时字段（探活状态与计数）。
_KEEP_ON_RELOAD = (
    "online",
    "busy",
    "queued",
    "done",
    "misses",
    "last_ok",
    "last_err",
    "pushed_ok",
    "pushed_fail",
    # 协议门的结果（离线 push 子类写的；重读配置不该让一台已确认兼容的机器重新「不知道」）：
    "proto_ok",
    "proto",
    "proto_at",
)


# ---------------------------------------------------------------- 派发器


@dataclass(frozen=True)
class _TickView:
    """一拍内派发器**自有状态**的唯一一份读数（`PushDispatcher._snapshot` 的产物）。

    字段都是**拷贝**（调用方不持锁也不碰 `self._inflight`）：

      * `records` —— `(slot, rec)` 全量在飞记录；
      * `avoid` —— `jid -> 避让名单`；
      * `worker_counts` —— `worker id -> 在飞数`，**由同一份 `records` 派生**（不是第二次读）。

    只装「派发器自己知道的事」；store 侧（租约/结算/优先级）本就不是它的事实源，不入快照。
    """

    records: tuple[tuple[str, dict], ...]
    avoid: dict[str, tuple[str, ...]]
    worker_counts: dict[str, int]


def run_tick_loop(
    *,
    stop: threading.Event,
    wake: threading.Event,
    poll_sec: float,
    tick: Callable[..., dict],
    log: Callable[[str], None],
) -> None:
    """后台派发器的标准节拍（**唯一实现**：GPU 派发器与离线派发器共用）。

    「跑一拍 → 记一笔异常 → 等下一拍」这三步看起来谁都会写，但写错的两种形态都很贵：
    `except` 范围过窄 ⇒ 一次意外异常把线程打死（派发器静默停摆，界面上还显示「已启用」）；
    把 `wake` 的 `clear()` 放到 `wait()` 之前 ⇒ 那一拍永远不醒。两个派发器各写一份，就是在
    赌第二次不会写错。
    """
    while not stop.is_set():
        try:
            tick()
        except Exception as e:  # 单拍异常绝不打死派发器
            log(f"派发拍异常（不致命）：{type(e).__name__}: {e}")
        wake.wait(poll_sec)
        wake.clear()


def start_tick_thread(
    rt: runtime.Runtime,
    *,
    stop: threading.Event,
    wake: threading.Event,
    poll_sec: float,
    tick: Callable[..., dict],
    log: Callable[[str], None],
) -> threading.Thread:
    """起一条跑 `run_tick_loop` 的线程（**两家派发器共用**：名字恒为 `<scope>-tick`）。

    GPU 派发器与离线派发器的「起线程」一字不差 —— 抄两份就是等着它们慢慢分叉
    （一边 `daemon=True`、一边忘了传 `log`）。
    """
    return rt.thread(
        run_tick_loop,
        name="tick",
        kwargs={"stop": stop, "wake": wake, "poll_sec": poll_sec, "tick": tick, "log": log},
        daemon=True,
    )


class TickLoopHost:
    """「一条 tick 线程」的宿主（GPU 派发器与离线派发器的 `start` **一字不差**）。

    两份同样的 `start` 已经在重用账本里撞成对（2026-11-17，B6 第三批）：与其让它们各自
    漂（一边忘 `daemon=True`、一边忘了登记），不如把那一份留在基类里。子类只需要提供
    `_rt` / `_stop` / `_wake` / `poll_sec` / `tick` / `_log` 六个面（名字两边本来就一样）。
    """

    _rt: runtime.Runtime
    _stop: threading.Event
    _wake: threading.Event
    _thread: threading.Thread | None
    poll_sec: float
    tick: Callable[..., dict]
    _log: Callable[[str], None]

    def start(self) -> None:
        """起 tick 线程（幂等：已经在跑就什么都不做）。"""
        if self._thread is not None:
            return
        self._thread = start_tick_thread(
            self._rt,
            stop=self._stop,
            wake=self._wake,
            poll_sec=self.poll_sec,
            tick=self.tick,
            log=self._log,
        )


@dataclass(frozen=True, kw_only=True)
class PushDispatchSpec:
    """`PushDispatcher` 的构造旋钮（P0-3：11 个形参 → 一个对象）。

    前三项是身份（谁派单 / 派给谁 / 缺省 token），其余全是带缺省的旋钮：生产装配点
    （`hub/boot.py`）只交身份 + 三四个调度旋钮，测试按需覆盖时钟 / 日志。
    """

    hub: Any
    workers: PushWorkers
    token: str
    poll_sec: float = PUSH_POLL_SEC
    timeout_sec: float = PUSH_TIMEOUT_SEC
    push_attempts: int = 3
    backups_per_course: int = 1
    push_ahead: int = PUSH_AHEAD_DEFAULT
    cooldown_sec: float = PUSH_COOLDOWN_SEC
    now_fn: Any = time.time
    log: Any = _log_default


@dataclass(frozen=True)
class JobLeg:
    """一份 job 在**某一台** worker 上的这一条腿（`_run_one` 装配，`_await_result` 消费）。

    为什么要一个对象（P0-3）：这七项各自都是「抄错一格就是另一个东西」的身份位 ——
    `jid`/`wid` 错 = 盯错了活或甚至把别人的结果当成自己的；`url`/`key` 错 = 问到了别的
    节点（或拿错 token）；`lease` 错 = 续错租约（同一份活两处跑）；`t0` 错 = 耗时告警
    与超时预算起算点错位。在旧签名里它们是 7 个可互换的位置参数。

    `course` 只用于日志前缀（`log_` 缺省时自己带课名）——本腿的每一行都要能反查是哪门课。
    """

    course: str
    jid: str
    wid: str
    url: str
    key: str
    lease: str
    #: 这条腿的起点（推送**前**）：`_warn_slow_result` 与超时预算都以它为坐标。
    t0: float


@dataclass
class _AwaitState:
    """`_await_result` 的两把时钟与「最后一眼」状态（拆段后仍只有一份真源）。"""

    jid: str
    wid: str
    lease: str
    t0: float
    started: bool
    deadline: float
    queue_deadline: float
    queue_logged: bool = False
    last_queued: bool = False


class PushDispatcher(TickLoopHost):
    """hub 中介 push 派发器：按队列顺序推给空闲 worker，超时回落队首换 worker。        一拍（`tick`）做四件事：热重载登记表 → 到点探活 → 挑活挑人 → 起一条 job 线程。
        挑活挑人**全程只用 `_snapshot()` 那一份自有状态读数**（见那里的「为什么」）。
    **每课程 1 主 + N 备份**（§2.9）：课程内的轮次有硬序（轮 N+1 的 init 权重就是轮 N
    的产出），主副本走序；备份只在主副本 **ready / 掉队**（hub 本地同一张优先级表）时
    才派——空闲的卡不再靠「无排序硬抢」，而是被显式授权去追一份可能落空的活。

    主副本只推**队首**：队首不是 push job（`manifest.dispatch != "push"`）⇒ 这门课本拍
    不推主副本。不越过它推后面的——那会把轮次跑成乱序（pull 侧一直在按序取队首）。
    """

    #: 「因避让冷却没推出去」那行的节流窗（秒）：一拍 10s，同一份 job 一分钟喊一次足够。
    STARVE_REPORT_SEC = 60.0

    def __init__(self, spec: PushDispatchSpec) -> None:
        # 旧签名 11 参 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
        hub, workers, token = spec.hub, spec.workers, spec.token
        poll_sec, timeout_sec = spec.poll_sec, spec.timeout_sec
        push_attempts, backups_per_course = spec.push_attempts, spec.backups_per_course
        push_ahead, cooldown_sec = spec.push_ahead, spec.cooldown_sec
        now_fn, log = spec.now_fn, spec.log
        self.hub = hub
        self.workers = workers
        self.token = token  # 保留（worker authKey 优先；缺 authKey 的节点用它）
        self.poll_sec = float(poll_sec)
        self.timeout_sec = float(timeout_sec)
        #: GPU push 的**预推深度**（2026-10-24）：worker 在跑时先推几份进它的有界接单队列，
        #: 单次传输不再裸奔在 GPU 空转上；`0` = 只推空闲机（回退档，`--push-ahead 0`）。
        self.push_ahead = max(0, int(push_ahead))
        # 单次 job POST 的重试次数（透传给 push_client.submit_job）。生产缺省 3：
        # 409「队满」/428/5xx 这类瞬时拒绝退避重试（2s/4s），换台前先等一等。
        # **测试**里「409 ⇒ 回落队首换一台」是调度层行为，不该陪跑这条重试梯子：
        # 实测 test_worker_refusing_job_requeues_to_another 为此白等 6s（2+4）。
        self.push_attempts = int(push_attempts)
        #: 每课程允许的**备份副本**数（§2.9；缺省 1 = 「主 + 一份备份」）。备份只能由
        #: hub 显式授权（`mode="backup"`），worker 不得自升级。
        self.backups_per_course = int(backups_per_course)
        self._now = now_fn or time.time
        self._log = log or _log_default
        self._lock = Lock()
        self._inflight: dict[str, dict] = {}
        #: jid -> {worker_id: 解禁时刻}。**必须带时间**：条目只在 `_requeue` 写一次，没有第二个
        #: 清理点；不带 TTL 时「这台跑死过这份活」= 永久拉黑（2026-10-30 z2-r5g2lr 事故：
        #: 单 worker 池 ⇒ 一份 job 卡 94 分钟，hub 每拍静默 `continue`）。到期由
        #: `_live_avoid_locked` 惰性丢弃，口径 = `PUSH_COOLDOWN_SEC`。
        self._avoid: dict[str, dict[str, float]] = {}
        #: `push:cooldown_sec`（构造参数，可注入；生产 = 协议层那 600s）。
        self.cooldown_sec = float(cooldown_sec)
        #: (course, jid) -> 上次打「本拍没推出去」那行日志的时刻（节流；每拍 10s 不许刷屏）。
        self._starved_at: dict[tuple[str, str], float] = {}
        #: jid -> 「worker 说结果就绪」的信号（2026-10-26）。等待线程用 `Event.wait(poll_sec)`
        #: 代替 `sleep(poll_sec)`，通知一到就立刻取回；通知丢了也只多等一拍（定时轮询不变）。
        self._ready: dict[str, threading.Event] = {}
        #: jid -> 收到 `result-ready` 的时刻（秒）。只服务**取结果腿**的耗时告警：
        #: 有它就能把「算力」从「运输」里切出去（2026-10-30：ready 到了之后又取了 234s）。
        self._ready_at: dict[str, float] = {}
        self._stop = threading.Event()
        self._wake = threading.Event()
        #: tick 线程与每份 job 的派发线程都归这里（`hub-push-tick` / `hub-push-<jid>`）。
        self._rt = runtime.Runtime(scope="hub-push")
        self._thread: threading.Thread | None = None
        self.ticks = 0
        self.pushed = 0
        self.requeued = 0
        self.gave_up = 0
        #: 单段超阈值的计数（`/admin/push-workers` 读它们）：日志会滚，计数不会。
        #: 判「这一小时到底是算力慢还是链路慢」时看这两个从 0 起跳没。
        self.slow_upload = 0
        self.slow_result = 0

    # ---- 生命周期 ----
    def stop(self) -> None:
        self._stop.set()
        self._wake.set()

    # ---- 单拍（可单测：不依赖线程） ----
    def tick(self, *, now: float | None = None, ping: bool | None = None) -> dict:
        """一拍：重载 → 探活（到点才打）→ 派发。返回可读摘要（日志/测试/观测用）。"""
        now = self._now() if now is None else float(now)
        reloaded = self.workers.reload()
        pinged: dict[str, str] = {}
        due = (
            ping
            if ping is not None
            else (now - self.workers.last_ping_at() >= self.workers.ping_sec)
        )
        if due:
            pinged = self.workers.ping_all()
        started = self._dispatch()
        self.ticks += 1
        return {
            "ticks": self.ticks,
            "reloaded": reloaded,
            "pinged": pinged,
            "started": started,
            "inflight": sorted(self._inflight),
        }

    def inflight_records(self) -> list[dict]:
        """在飞记录的**副本**快照（`tick()["inflight"]` 只有槽位名；观测 / 用例用）。

        与 `_snapshot()` 同一把锁：测试想停在「主副本已派、备份还没派」这一刻，读的必须是
        派发器自己的同步状态，而不是异步上传的落地计数（满载时会把快慢当先后）。
        """
        with self._lock:
            return [dict(rec) for rec in self._inflight.values()]

    def _snapshot(self) -> _TickView:
        """一拍内**唯一**一份派发器自有状态的读数（一次 `self._lock` 取出；`_dispatch` 的入口）。

        ★ 为什么要一致快照（2026-10-11）：`_dispatch` 原来分**两次**读自己的在飞账——
        ①`_course_counts` / `_backup_target`（决定「这份活值不值得开备份」）与 ②`_worker_counts`
        （挑人）。主副本的线程可能正好在这两次读之间**落地并 pop 掉在飞记录**：①说「主副本在飞」
        而②说「这台机器空闲」 ⇒ 同一份活被推给刚跑完它的那台（它会**真的从头算一遍**，白烧一轮
        GPU；其回传随后被首写锁定 409 丢掉）。两次读落在同一份快照上，「自相矛盾的自我读数」
        就不再可能——这是**类**的消除（自己账本一次读），不是给某一处补闸。

        闸仍然有两层，各管一段，**不要混为一谈**：自有账本的**自洽**由本快照保证；而 store 侧
        （别人的活/租约/结算）根本无法被快照—— 那一半的权威判据是 `claim`（写入口的唯一临界区，
        见 `hub/store_leases._claim_locked`）。本快照只保证「我不会自相矛盾地挑人和挑活」。
        """
        # 时钟在**锁外**取（`_now` 是注入点，`tests/test_lock_reentrancy.py` 把「持锁调注入函数」
        # 记成待确认站点；这里不需要原子性——过期判定差一拍无影响）。
        now = self._now()
        with self._lock:
            records = tuple((slot, dict(rec)) for slot, rec in self._inflight.items())
            avoid = self._live_avoid_locked(now)
        counts: dict[str, int] = {}
        for _slot, rec in records:
            wid = str(rec.get("worker") or "")
            counts[wid] = counts.get(wid, 0) + 1
        return _TickView(records=records, avoid=avoid, worker_counts=counts)

    def _live_avoid_locked(self, now: float) -> dict[str, tuple[str, ...]]:
        """**生效中**的避让名单（调用方持 `self._lock`）：过 `cooldown_sec` 的条目就地丢弃。

        为什么必须惰性过期（★2026-10-30 事故，z2-r5g2lr it15 空等 94 分钟）：`_avoid` 只有
        `_requeue` 一个写点、**零清理点**。而 gpu_push 池只有一台机器是常态 ⇒ 一次瞬时抖动
        （tunnel 换 URL 时的 `TimeoutError` / HTTP 530）就把「这份 jid」和**唯一**那台绑死：
        `pick_push_worker` 恒 None、`_dispatch` 静默 `continue`，日志一行都没有，直到有人读
        `/admin/push-workers` 才看得见 `avoid: {jid: [wid]}`。

        语义与 `common/protocol.PUSH_COOLDOWN_SEC` 的注释一致：「冷却期内不再给它派同一份
        job（改为推送其它 worker），过期自动解禁，**不永久拉黑**」。同机群只剩一台时冷却
        会让腿最多停 10 分钟——这比「永久停摆」好，也比「零冷却热循环撞坏节点」好。
        """
        out: dict[str, tuple[str, ...]] = {}
        expired: list[str] = []
        for jid, by_wid in self._avoid.items():
            live = {w: t for w, t in by_wid.items() if t >= now}
            if live:
                by_wid.clear()
                by_wid.update(live)  # 就地收敛：字典不随历史失败单调增长
                out[jid] = tuple(sorted(live))
            else:
                expired.append(jid)
        for jid in expired:
            del self._avoid[jid]
        return out

    @staticmethod
    def _course_records(view: _TickView, course: str) -> list[dict]:
        """快照里该课的在飞记录（副本；不碰 `self._inflight`）。"""
        return [rec for _slot, rec in view.records if rec.get("course") == course]

    def _course_counts_in(self, view: _TickView, course: str) -> tuple[int, int]:
        """快照口径的 `(主副本数, 备份数)` —— 上限 = 1 主 + N 备份（§2.9）。"""
        recs = self._course_records(view, course)
        prim = sum(1 for r in recs if r.get("mode") != CLAIM_MODE_BACKUP)
        return prim, len(recs) - prim

    def _job_priority_of(self, jid: str) -> str:
        """hub 本地算优先级（push 腿不走 `/jobs/priority` 那趟往返；§2.9 同一张表）。"""
        fn = getattr(self.hub, "job_priority_of", None)
        if fn is None:
            return PRIORITY_HIGHEST  # 老 hub / 测试替身：不知道就按「没人在做」
        # 无 try：这是**进程内**的本地判据（纯内存，不调网络、不摸盘），它抛出只能是我们的 bug。
        # 旧宽捕把 bug 读成 `PRIORITY_HIGHEST` = 「没人在做这一份」——于是备份**永不派发**，
        # 现场表现为「这一课莫名不备份」。抛出由 `run_tick_loop` 的边界接（一行日志 + 下一拍）。
        return str(fn(jid))

    # 与模块级 http_request 同规：旧私有名只保留直接调用。
    job_priority_of = _job_priority_of

    def _backup_target_in(self, view: _TickView, course: str) -> str | None:
        """该课「值得再派一份备份」的那份活的 jid；无 → None（判据全部取自**快照**）。

        判据 = hub 本地那一份 `job_priority_of`：仍处 highest（没别人在做）不派备份；
        ready / 掉队（low/medium/high）才派——与 pull 侧同一张表、同一套语义。
        在飞记录来自 `view`（同一次读），不重新去 `_inflight` 取。
        """
        for r in self._course_records(view, course):
            if r.get("mode") == CLAIM_MODE_BACKUP:
                continue
            jid = str(r.get("job_id") or "")
            if not jid:
                continue
            if self.job_priority_of(jid) in (
                PRIORITY_HIGH,
                PRIORITY_MEDIUM,
                PRIORITY_LOW,
            ):
                return jid
        return None

    def _dispatch(self) -> list[str]:
        """挑活 + 挑人 + 起线程；返回本拍推出去的 job_id 列表。

        两条路（§2.9）：① 无主副本 ⇒ 派**主**（claimable 队首，独占 claim）；② 主副本在途、
        备份未满、且那份活已 ready/掉队 ⇒ 派**备份**（`mode="backup"`，无租约；回传经
        `_backup_authorized` 不吃 403）。landed 的 job 天然不在 `claimable_job_ids` 里，
        所以「landed 后不再派新备份」不需要控制帧就成立。
        """
        started: list[str] = []
        hub = self.hub
        # ★ 一拍只读一次自己的状态（见 `_snapshot` 的「为什么」）；下面每门课都用这一份。
        view = self._snapshot()
        #: 本拍已推份数（自 `view.worker_counts` 起**就地**累加）。快照只回答「拍开始时」，
        #: 同拍刚推出去的记录不会回到它 —— 不就地记账，多课程会全落到第一台机器上
        #: （concurrency=1 也能一次收三份，正是预推最容易放大的那个错）。
        counts = dict(view.worker_counts)
        for course in rotation_order(list(hub.courses()), getattr(hub, "_cursor", None)):
            # ★ 归属闸（2026-09-25，plan/online-offline-role-routing §2.2）：原来这里读
            # 「课程当前 mode」——模式一热切，历史 job 的归属就跳一次（事故本体）。
            # push 登记表里**没有**角色字段（`push_worker_from_node` 只有 id/url/key/
            # concurrency）⇒ 一律把 push worker 当**在线盘**：role=offline 的活、以及
            # **被接管的课**的活，一律不推（★M4b：旧口径「停摆（离线）课」随模式退役）。
            # 真正的闸在 `hub.claim` → `JobStore.role_blocked`（本文件的判断只是
            # 「不值当推」的过滤，不是判据源）。
            prim, backup = self._course_counts_in(view, course)
            if prim == 0:
                jid, mode = self._pick_primary(course)
            else:
                if backup >= self.backups_per_course:
                    continue
                tgt = self._backup_target_in(view, course)
                if tgt is None:
                    continue
                if self.hub.job_kind(tgt) in BOTH_ROLE_KINDS:
                    # ★M5（需求 7）：双角色 kind（bc / script）**不发备份副本**——「领取后
                    # 独占」，脚本的备份就是同一份活白跑第二遍。判据源在 store（`_claim_locked`
                    # 也拒 backup），这里只是「不值当推」的过滤。
                    continue
                jid, mode = tgt, CLAIM_MODE_BACKUP
            if not jid:
                continue
            if hub.role_blocked(jid, ROLE_ONLINE):
                continue  # 不属于在线盘 / 课程停摆：不推、也不越序（FIFO 纪律）
            jd = hub._job_dir(jid)
            try:
                manifest = json.loads((jd / "manifest.json").read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            # 语料能力位（2026-11-16，plan/replay-corpus.plan.md D2/B7）：replay job 只推给
            # /ping 声明了 `replay_corpus` 的 worker；claim 也带同一能力，store 再 fail-closed。
            need_replay = str(manifest.get("corpus_fmt") or "full") == "replay"
            avoid = set(view.avoid.get(jid, ()))
            # 备份不预推：它是保险，不是吞吐（预推一份备份 = 提前烧一张 GPU 的可能）。
            worker = pick_push_worker(
                self.workers.snapshot(),
                counts,
                avoid,
                ahead=0 if mode == CLAIM_MODE_BACKUP else self.push_ahead,
                require=CAP_REPLAY_CORPUS if need_replay else "",
            )
            if worker is None:
                self._note_starved(course, jid, avoid)
                continue  # 没有空闲 worker / 接单位 —— 等下一拍
            wid = str(worker["id"])
            lease = hub.claim(
                LeaseSpec(
                    jid,
                    ttl=CLAIM_TTL_SEC,
                    worker_id=push_worker_id_of(wid),
                    mode=mode,
                    role=ROLE_ONLINE,  # push 腿只有在线盘（登记表无角色字段）
                    capabilities=[CAP_REPLAY_CORPUS] if need_replay else None,
                )
            )
            if lease is None:
                continue  # 活租约在持 / 并发领取竞负 / 熔断冻结
            slot = jid if mode != CLAIM_MODE_BACKUP else f"{jid}#b{backup}"
            rec = {
                "job_id": jid,
                "slot": slot,
                "course": course,
                "worker": wid,
                "lease": lease,
                "mode": mode,
                "url": str(worker["url"]),
                "key": str(worker.get("key") or self.token),
                "state": "upload",
                "started": self._now(),
            }
            with self._lock:
                self._inflight[slot] = rec
            counts[wid] = counts.get(wid, 0) + 1
            self._rt.thread(
                self._run_one,
                course,
                jid,
                worker,
                lease,
                manifest,
                jd,
                rec,
                # 空 jid 不给名字 ⇒ 会被 `Runtime.thread` 拒收（旧代码只是叫 `hub-push-`，
                # 那不是「有名字」）；这里退化成腿名而不是抛异常。
                name=jid[:10] or "job",
                daemon=True,
            )
            started.append(jid)
        return started

    def _note_starved(self, course: str, jid: str, avoid: set[str]) -> None:
        """因**避让冷却**而没推出去时留一行（每份 job 节流 `STARVE_REPORT_SEC`）。

        事故现场（★2026-10-30）hub 日志在这一整个小时里**一行都没有**：`_dispatch` 静默
        `continue`，运维只能从训练侧那句「等待认领中 … hub 在线 worker = 0」反推，而它把人
        引向「去控制台起 worker」——真相是「唯一那台机器正躺在这份 job 的冷却名单里」。
        这一行就是补那个洞：冷却是谁、还剩多久、有没有别的机器。

        只报 `avoid` 非空的那种「没推出去」：机器都在忙是**正常节流**，不该刷日志。
        """
        if not avoid:
            return
        now = self._now()
        key = (course, jid)
        with self._lock:
            if now - self._starved_at.get(key, float("-inf")) < self.STARVE_REPORT_SEC:
                return
            if len(self._starved_at) > 4096:  # 长命 hub：这份记账永不无界增长
                self._starved_at.clear()
            self._starved_at[key] = now
            left = max(
                (t - now for w, t in self._avoid.get(jid, {}).items() if w in avoid),
                default=0.0,
            )
        # 课名走统一前缀（★2026-11-13，与 worker 侧同形）——原来写在括号里，同一份 hub 日志
        # 里两套写法会让「按课名捞」漏行。
        tagged(self._log, course_tag(course))(
            f"{jid} 本拍未推：避让 {('、'.join(sorted(avoid)))} 冷却中"
            f"（剩 {max(0.0, left):.0f}s），池里没有其它可派机器——到期自动重试"
        )

    def _warn_slow_upload(self, jid: str, wid: str, send: dict, *, log: Any = None) -> None:
        """上传单段超阈值 ⇒ 一行 ★（2026-10-30：45–215s 的上传只在记账行括号里，没人比）。

        判据只看**运输**：节点自报的 `grad_sec` 一直是 35s，慢的是把 2–5MB 送过去这件事。
        这一行把「链路退化」和「算力/课程」当场分开 —— 事故里两者被混为一谈，绕了一圈。

        `log` = 本 job 的带课名日志出口（`_run_one` 的 `jlog`）；缺省 = 本派发器的裸日志。
        """
        log = self._log if log is None else log
        try:
            up = float(send.get("upload_sec") or 0.0)
            body = float(send.get("body_bytes") or 0) / 1e6
        except (TypeError, ValueError):
            return
        if up <= PUSH_SLOW_UPLOAD_SEC:
            return
        self.slow_upload += 1  # int += 在 GIL 下足够；两侧读数只用于判「链路还是算力」
        kbs = (body * 1e6 / up / 1024.0) if up > 0 else 0.0
        log(
            f"★ {jid} -> {wid} 上传 {up:.0f}s / {body:.2f}MB（{kbs:.0f}KB/s）"
            f"超 {PUSH_SLOW_UPLOAD_SEC:.0f}s —— 是链路退化，不是算力（节点 grad 另算）"
        )

    def _warn_slow_result(
        self, jid: str, wid: str, t_pushed: float, t_done: float, *, log: Any = None
    ) -> None:
        """结果取回腿超阈值 ⇒ 一行 ★（真机：`result-ready` 之后又取了 234s 才拿到 220KB）。

        参照点优先级：`result-ready` 时刻（= 纯运输）> 推送完成时刻（含算力，会偏宽松）。
        没有 ready 信号时用后者并把口径写在行里，别让人拿它当纯运输读数。

        `log` 口径同 `_warn_slow_upload`（带课名的 job 日志出口）。
        """
        log = self._log if log is None else log
        with self._lock:
            ready_at = self._ready_at.get(jid)
        t_ref = ready_at if ready_at is not None else t_pushed
        lag = t_done - t_ref
        if lag <= PUSH_SLOW_RESULT_SEC:
            return
        self.slow_result += 1
        why = "结果就绪后" if ready_at is not None else "推送完成后（含算力）"
        log(
            f"★ {jid} <- {wid} {why} {lag:.0f}s 才取回"
            f"（> {PUSH_SLOW_RESULT_SEC:.0f}s）—— 取结果腿在退化，查隧道"
        )

    def _pick_primary(self, course: str) -> tuple[str, str]:
        """主副本候选：claimable 队首（且必须是 push job）；无 → `("", "exclusive")`。"""
        queue = self.hub.claimable_job_ids(course)
        if not queue:
            return "", CLAIM_MODE_EXCLUSIVE
        jid = queue[0]
        jd = self.hub._job_dir(jid)
        try:
            manifest = json.loads((jd / "manifest.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return "", CLAIM_MODE_EXCLUSIVE
        if not push_job_wants_hub_push(manifest):
            return "", CLAIM_MODE_EXCLUSIVE  # 队首这轮归 pull/本机 —— 不越序推后面的
        return jid, CLAIM_MODE_EXCLUSIVE

    # ---- 一份 job 的整条腿（跑在自己的线程里） ----
    def _run_one(
        self,
        course: str,
        jid: str,
        worker: dict,
        lease: str,
        manifest: dict,
        jd: Path,
        rec: dict,
    ) -> None:
        wid = str(worker["id"])
        url = str(worker["url"])
        key = str(worker.get("key") or self.token)
        t0 = self._now()
        # ★2026-11-13（用户口径）：hub 侧的**派发/回传**日志也要能反查是哪门课的活——日志里
        # 只有 16 位 jid（幂等键哈希，故意不含课名）。本腿的每一行（推送/入队/等待/回灌/
        # 回落/慢腿）统一带 `[course=<课>] `；课名取 hub 的课程键（派发器就是按它轮转的，
        # 与 `/admin/queue` 同字）。
        jlog = tagged(self._log, course_tag(course))
        try:
            payload_path = find_payload(jd)
            if payload_path is None:
                # 本地盘上没有 payload：与 worker 无关，别把它拉黑。
                self._requeue(jid, lease, wid, "payload 不在盘上", avoid_worker=False, log=jlog)
                return
            payload_bytes = payload_path.read_bytes()
            code_path = jd / "code.zip"
            code_bytes = code_path.read_bytes() if code_path.exists() else None
            ts_path = jd / TS_CODE_NAME
            ts_bytes = ts_path.read_bytes() if ts_path.exists() else None
            blobs = {n: p.read_bytes() for n in BLOB_NAMES if (p := blob_path(jd, n)).exists()}
            from remote.push_client import JobUpload, submit_job

            rec["state"] = "upload"
            send = submit_job(
                url,
                key,
                JobUpload(
                    manifest=manifest,
                    payload_zip=payload_bytes,
                    code_zip=code_bytes,
                    blobs=blobs,
                    ts_code_zip=ts_bytes,
                    attempts=self.push_attempts,
                    log=lambda m: jlog(f"{jid} -> {wid}: {m}"),
                ),
            )
            self.pushed += 1
            self.workers.note_push(wid, True)
            # 预推：节点收下但只是**排队**（它在跑上一份）——传输已经兑现，但一秒都没算。
            queued = str(send.get("status") or "") == "queued"
            if not queued and rec.get("mode") != CLAIM_MODE_BACKUP:
                # R2-4a：GPU 机**从不连 hub**（hub 是出站客户端 + 轮询取结果），没人会替它
                # 调 `/jobs/{id}/start` —— 不在这里落 computing_at，掉队救援在 push 腿永久沉默。
                # 上传完成 = 节点已拿到活，就是「开算」的最近似时刻。
                # ★ 排队单除外（2026-10-24）：它的「开算」时刻由 `_await_result` 在第一次
                #   看到 running 时打点——提前打点会让 `job_priority` 把「排队」读成「掉队」。
                self._mark_started(jid, wid)
            # 传输实测回写 job 的 wire 账（训练侧 `_wire_from_result(is_push=True)` 读它）：
            # 直推那条腿是训练侧自己记的，推经 hub 这条腿只能 hub 记——不记就是一轮
            # iteration 行的 up_bytes/up_sec 全空（多课程并行时无法按腿分组看流量）。
            self.hub.record_push_wire(
                jid, int(send["body_bytes"]), int(send["payload_bytes"]), float(send["upload_sec"])
            )
            jlog(
                f"{jid} 已推送 {wid}（payload={send['payload_bytes']}B "
                f"code={send['code_bytes']}B ts={send['ts_code_bytes']}B "
                f"blob={send['blob_bytes']}B 上传 {send['upload_sec']}s attempts={send['attempts']}）"
            )
            self._warn_slow_upload(jid, wid, send, log=jlog)
            if queued:
                rec["state"] = "queued"
                jlog(f"{jid} -> {wid}: 已入队（在跑的 job 结束后即顶上，传输已先做）")
            else:
                rec["state"] = "waiting"
            leg = JobLeg(
                course=course,
                jid=jid,
                wid=wid,
                url=url,
                key=key,
                lease=lease,
                t0=t0,
            )
            self._await_result(
                leg,
                # `started` = 「computing_at 已打（或不需要打）」；备份永不打点。
                started=(not queued) or rec.get("mode") == CLAIM_MODE_BACKUP,
                t_pushed=self._now(),
                log=jlog,
            )
        except (RetryableError, ProtocolError) as e:
            # 推送本身没成：多半是这台 worker 此刻接不了（409 队满 / 428 缺缓存 /
            # 隧道抖动）——回落队首，换其它 worker 再试。
            self._requeue(jid, lease, wid, f"{type(e).__name__}: {e}", avoid_worker=True, log=jlog)
        except Exception as e:  # 线程绝不静默死掉
            self._requeue(jid, lease, wid, f"{type(e).__name__}: {e}", avoid_worker=True, log=jlog)
        finally:
            with self._lock:
                self._inflight.pop(str(rec.get("slot") or jid), None)
                # 同一 jid 的主/备副本共用一个 Event：只在最后一条在飞记录消失时收掉。
                if not any(str(r.get("job_id")) == jid for r in self._inflight.values()):
                    self._ready.pop(jid, None)
                    self._ready_at.pop(jid, None)
            self._wake.set()

    def _await_stale(self, st: _AwaitState, log: Callable[[str], None]) -> bool:
        """两把到点判据：无结果预算（真开算后）与探活离场。"""
        if st.started and self._now() > st.deadline:
            self._requeue(st.jid, st.lease, st.wid,
                          f"推送后 {self.timeout_sec:.0f}s 无结果", avoid_worker=True, log=log)
            return True
        if not self.workers.is_online(st.wid):
            self._requeue(st.jid, st.lease, st.wid,
                          f"worker 连续 {PUSH_DEAD_MISSES} 次探活失败（判定离场）",
                          avoid_worker=True, log=log)
            return True
        return False

    def _await_queue_expired(self, st: _AwaitState, log: Callable[[str], None]) -> bool:
        """队龄上限到了吗（只在「刚看过/刚问不到」时调）。"""
        if self._now() <= st.queue_deadline:
            return False
        self._requeue(st.jid, st.lease, st.wid,
                      f"排队 {self.timeout_sec:.0f}s 仍未开算", avoid_worker=True, log=log)
        return True

    def _await_landed(
        self, st: _AwaitState, body: bytes, t_pushed: float | None,
        log: Callable[[str], None],
    ) -> None:
        """HTTP 200：解析 → `accept_result` → 200/409/400/403/其它四档。"""
        st.last_queued = False
        if not st.started:
            st.started = True
            st.deadline = self._now() + self.timeout_sec
            self._mark_started(st.jid, st.wid)
        try:
            result = json.loads(body.decode("utf-8"))
        except ValueError as e:
            self._requeue(
                st.jid, st.lease, st.wid, f"结果不是 JSON（{e}）",
                avoid_worker=True, log=log,
            )
            return
        if not isinstance(result, dict):
            self._requeue(st.jid, st.lease, st.wid, "结果不是对象", avoid_worker=True, log=log)
            return
        code_, why = accept_result(
            self.hub, st.jid, result, st.lease, log=log, worker=push_worker_id_of(st.wid)
        )
        if code_ == 200:
            log(f"{st.jid} <- {st.wid} 结果已回灌（{self._now() - st.t0:.0f}s）")
            self._warn_slow_result(
                st.jid, st.wid, st.t0 if t_pushed is None else t_pushed, self._now(), log=log
            )
            # landed ⇒ 给同 job 的其它在途副本推取消帧（§2.4/§2.9）。
            self._cancel_others(st.jid, st.wid, log=log)
        elif code_ == 409:
            # 别人已胜（首写锁定）：这份是备份/重复，**直接丢弃** —— 不回落重派
            # （重派只会再输一次；§2.9 末段：409 与 403 不同待遇）。
            log(f"{st.jid} 结果被拒 409（{why}）——别人已胜，本份丢弃")
        elif code_ in (400, 403):
            # 结果本身不合契约：换一台重跑是合理的（不把这份结果投毒进账本）。
            self._requeue(
                st.jid, st.lease, st.wid, f"结果入账被拒 HTTP {code_}: {why}",
                avoid_worker=True, log=log,
            )
        else:
            log(f"{st.jid} 结果入账返回 HTTP {code_}（{why}）——继续等")

    def _await_running(
        self, st: _AwaitState, body: bytes, log: Callable[[str], None]
    ) -> bool:
        """HTTP 202：排队 / 真开算两种相位；返回 True = 已回落、调用方直接 return。"""
        phase = _status_of(body)
        if phase == "queued" and not st.started:
            # 排队不烧「推送后无结果」的预算（预算从第一次看到 running 起算）。
            st.last_queued = True
            if self._await_queue_expired(st, log):
                return True
            if not st.queue_logged:
                st.queue_logged = True
                log(f"{st.jid} 在 {st.wid} 排队中（开算前不计无结果超时）")
            self._wait_next_poll(st.jid)
            return False
        st.last_queued = False
        if not st.started:
            st.started = True
            st.deadline = self._now() + self.timeout_sec
            self._mark_started(st.jid, st.wid)
            log(f"{st.jid} 在 {st.wid} 排队 {self._now() - st.t0:.0f}s 后开算")
        self._wait_next_poll(st.jid)
        return False

    def _await_gone(
        self, st: _AwaitState, body: bytes, log: Callable[[str], None]
    ) -> None:
        """HTTP 410：节点判定终局失败 ⇒ 落 fail.json，训练侧立即停腿。"""
        try:
            loaded = json.loads(body.decode("utf-8"))
            fb = loaded if isinstance(loaded, dict) else {}
        except ValueError:
            fb = {}
        self.hub.store_job_failure(st.jid, push_failure_record(fb, st.wid, self.hub._now()))
        log(f"{st.jid} 被 {st.wid} 判定终局失败：{fb.get('error')}")

    def _await_result(
        self,
        leg: JobLeg,
        *,
        started: bool = True,
        t_pushed: float | None = None,
        log: Callable[[str], None] | None = None,
    ) -> None:
        """等 worker 出结果：续租 + 探活判死 + 到点回落。结果就地入账（两条腿同一函数）。

        `log` = 本 job 的带课名日志出口（`_run_one` 的 `jlog`）；缺省 = 本派发器的裸日志。

        `started=False`（预推单还排在别人的 job 后面）时两把时钟分开：
          · **无结果预算**（`deadline`）只在真开算后计时——排队再久也不该被当成「节点失联」；
          · **排队上限**（`queue_deadline`）从推送到现在，到点回落换台（不能无限等一个
            永远跑不完的队首）。
        第一次看到 `running` 才打 `computing_at` 并把无结果预算从那一刻重新起算：
        `computing_at` 是 `job_priority` 的掉队阈时基，拿「在队里」当「在算」会给排队单
        开出一份多余的备份；同理，排队时间也不该吃掉「推送后多久没结果」。
        """
        # 七个身份位一次展开（P0-3：旧签名是 8 个位置参数）；函数体逐字不动。
        course, jid, wid = leg.course, leg.jid, leg.wid
        url, key, lease, t0 = leg.url, leg.key, leg.lease, leg.t0
        # 缺省出口自己带课名（本函数手上就有 `course`）——直接调它的调用方（用例 / 将来的第二条腿）
        # 不会因为忘了传 `jlog` 而掉回「只有 jid」的旧形状。
        log = tagged(self._log, course_tag(course)) if log is None else log
        st = _AwaitState(jid, wid, lease, t0, started,
                         self._now() + self.timeout_sec,
                         self._now() + self.timeout_sec)
        while not self._stop.is_set():
            if self._await_stale(st, log):
                return
            # hub 是这份 job 的租约持有人：不续租就会被 pull worker 领走（同一份活两处跑）。
            self.hub.heartbeat(st.jid, st.lease)
            res = http_request(url, key, f"/job/{st.jid}/result", timeout=30.0)
            if res is None:
                # 问不到：只有「最后一眼还在队里」才拿队龄兜底（隧道断了的排队单不该无限占租约）。
                if st.last_queued and self._await_queue_expired(st, log):
                    return
                self._wait_next_poll(st.jid)
                continue
            status, body = res
            if status == 200:
                self._await_landed(st, body, t_pushed, log)
                return
            if status == 202:
                # 节点在跑（accepted/running）：**等**，不是回落——把它读成「HTTP 202 ⇒
                # 换台重推」会让每一拍都重推同一份活（并把它标进 `_avoid`，直到没有机器
                # 能接），而 202 恰恰是推模式**正常**的在途答复（与 pull 侧
                # `probe_job_result` 的 TRANSIENT 同义）。到点由上面的 deadline 兜底。
                if self._await_running(st, body, log):
                    return
                continue
            if status == 410:
                # 节点判定「这份活在这台机器上跑不成」（能力缺失类）：终局，落 fail.json，
                # 训练侧随后从 /jobs/{id}/result 拿 410 + 原因立即停腿（不再等满超时）。
                self._await_gone(st, body, log)
                return
            if status in (409, 428):
                self._requeue(st.jid, st.lease, st.wid,
                              f"worker 拒绝这份活（HTTP {status}）", avoid_worker=True, log=log)
                return
            if status >= 500:
                self._wait_next_poll(st.jid)
                continue
            self._requeue(st.jid, st.lease, st.wid, f"HTTP {status}",
                          avoid_worker=True, log=log)
            return
        self._requeue(st.jid, st.lease, st.wid, "派发器停机", avoid_worker=False, log=log)

    def worker_token_ok(self, token: str) -> bool:
        """这个 Bearer 是不是**某台已登记 push worker** 的 authKey（或派发器缺省 token）。

        只服务 `/jobs/{id}/result-ready`（见 `hub/schedule.py::_push_auth_ok`）：worker 手上
        只有自己的 push token，不该为了「叫醒」把 hub 管理 token 发给云机。
        """
        tok = str(token or "")
        if not tok:
            return False
        if self.token and secrets.compare_digest(tok, str(self.token)):
            return True
        for w in self.workers.snapshot():
            key = str(w.get("key") or "")
            if key and secrets.compare_digest(tok, key):
                return True
        return False

    def note_ready(self, jid: str) -> bool:
        """worker 说「这份的结果已经在了」⇒ 叫醒正在等它的线程。返回是否真有在飞记录。

        **只叫醒，不做取结果**：取回仍由等待线程走既有的 `/job/{id}/result` + `accept_result`
        （校验/首写锁定一条不少）。非在飞的 jid（已落地 / 已回落）返回 False，也不创建
        Event —— 避免端点被反复打时在派发器里堆垃圾。

        同一 jid 的主/备副本共用一个 Event：叫醒后两条腿都会各自去问，谁先回谁入账，
        输的那份仍由首写锁定丢掉（§2.9）。
        """
        key = str(jid or "")
        if not key:
            return False
        now = self._now()  # 锁外取时钟（守卫：持锁不调注入点）
        with self._lock:
            if not any(str(r.get("job_id")) == key for r in self._inflight.values()):
                return False
            ev = self._ready.get(key)
            if ev is None:
                ev = threading.Event()
                self._ready[key] = ev
            self._ready_at[key] = now
            ev.set()
        return True

    def _wait_next_poll(self, jid: str) -> None:
        """等到下一拍，或者被 worker 的 `result-ready` 提前叫醒。

        语义等价于原来的 `time.sleep(poll_sec)`（最差多等一拍），只是把那一拍变成可打断。
        先 wait 后 clear：若通知正好在本次 wait 期间到达，醒来先 clear 再回到循环顶部
        发 GET——结果已在盘上，不会白叫；若在 clear 之后到达，下一拍 `notify` 会重新置位
        （或那一发 GET 已经取到结果）。
        """
        with self._lock:
            ev = self._ready.get(jid)
            if ev is None:
                ev = threading.Event()
                self._ready[jid] = ev
        ev.wait(self.poll_sec)
        ev.clear()

    def _mark_started(self, jid: str, wid: str) -> None:
        """打 `computing_at`（掉队阈值的唯一时基）。

        推模式里 GPU 机从不连 hub，`/jobs/{id}/start` 没别人会替它调。但「传输完成」
        不等于「开算」：预推单可能还排在上一份后面。这里只做打点，不改任何调度判据。
        """
        try:
            self.hub.start_job(jid, worker_id=push_worker_id_of(wid))
        except Exception as e:
            # 推模式里 GPU 机从不连 hub，这个大点**只有这里**会打：失败 = 这份 job 的
            # `computing_at` 永远是空的 ⇒ hub 按「还没开算」判它掉队/再派一份。
            self._log(
                f"{jid} @ {push_worker_id_of(wid)}: 开算打点没打上（{e!r}）—— "
                f"hub 侧 computing_at 为空，会按掉队处理"
            )

    def _cancel_others(self, jid: str, winner: str, *, log: Any = None) -> None:
        """landed（结果已入账）⇒ 给同 job 的其它在途副本推取消帧（§2.4/§2.9）。

        推不到（节点断连/超时）⇒ 让它跑完，回传时按 409 丢弃 —— 不算失败。取消防的是
        「别人已经赢下的活还在烧 GPU」，不是正确性（正确性由首写锁定兜底）。

        `log` 口径同 `_warn_slow_upload`（带课名的 job 日志出口）。
        """
        log = self._log if log is None else log
        from remote.push_client import cancel_job

        with self._lock:
            others = [
                (str(r.get("worker") or ""), str(r.get("url") or ""), str(r.get("key") or ""))
                for r in self._inflight.values()
                if r.get("job_id") == jid and str(r.get("worker") or "") != winner
            ]
        for wid, url, key in others:
            if not url:
                continue
            ok = cancel_job(url, key or self.token, jid)
            log(
                f"{jid} landed ⇒ 向在途副本 {wid or '?'} 推取消帧"
                + ("（已达：epoch 边界停算）" if ok else "（不可达：让它跑完，409 丢弃）")
            )

    def _requeue(
        self, jid: str, lease: str, wid: str, why: str, *, avoid_worker: bool, log: Any = None
    ) -> None:
        """回落队首（放掉租约 ⇒ job 立刻可再领）并记下「别再给这台」。

        备份副本（`mode="backup"`）**没有租约**：`lease` 为空 ⇒ 跳过 release（它本就没占）。

        `log` 口径同 `_warn_slow_upload`（带课名的 job 日志出口）。
        """
        log = self._log if log is None else log
        if lease:
            self.hub.release(jid, lease)
        self.requeued += 1
        if avoid_worker and wid:
            until = self._now() + self.cooldown_sec
            with self._lock:
                self._avoid.setdefault(jid, {})[wid] = until
            self.workers.note_push(wid, False)
        log(f"{jid} 回落队首（{why}）—— 改推其它 worker（避免 {wid if avoid_worker else '-'}）")

    # ---- 观测 ----
    def state(self) -> dict:
        now = self._now()  # 锁外取时钟（同 `_snapshot`；守卫钉着「持锁不调注入点」）
        with self._lock:
            inflight = [dict(r) for r in self._inflight.values()]
            # 读面只报**生效中**的避让：过期条目挂在 `/admin/push-workers` 上会让人以为
            # 「这份活还被人挡着」（2026-10-30 事故里那一行正是唯一线索，不能变成噪声）。
            avoid = {k: list(v) for k, v in self._live_avoid_locked(now).items()}
        return {
            "running": self._thread is not None and not self._stop.is_set(),
            "poll_sec": self.poll_sec,
            "timeout_sec": self.timeout_sec,
            "push_ahead": self.push_ahead,
            "cooldown_sec": self.cooldown_sec,
            "ticks": self.ticks,
            "pushed": self.pushed,
            "requeued": self.requeued,
            "gave_up": self.gave_up,
            # 单段运输超阈值的累计（2026-10-30）：这一小时是链路慢还是算力慢，看它从 0 起跳没。
            "slow_upload": self.slow_upload,
            "slow_result": self.slow_result,
            "inflight": inflight,
            "avoid": avoid,
        }
