"""remote/worker_server.py — push 模式 GPU 侧服务端（2026-09-05，DECISIONS §340）。

HUB 推架构（方向翻转）：cloudflared 跑在 GPU 机器上，HUB 作为出站客户端把 PPO
job（manifest + payload.zip + code.zip）POST 到本服务端；本机后台跑 run_job 全套
（sha 校验 → 解包 → D14 → PPO → 结果），HUB 轮询取结果。弱链路（edge↔cloudflared）
落在 Kaggle 网络，HUB 只做出站 HTTPS——不再依赖 HUB 侧隧道。

端点（全部 Bearer token 鉴权）：
  GET  /ping                 存活 + 忙闲 + 排队深度 queued
  GET  /code-sha?sha=X       本机 code 缓存是否已有 sha=X 的代码（HUB 决定是否随 job 上传）
  GET  /payload-sha?sha=X    本机 payload 语料缓存是否已有 sha=X 的归档（命中则 job 体可省 payload）
  POST /job                  {manifest, payload_b64, code_b64?} → 202 受理（后台 PPO）
                              202 queued（在跑：入队，position 告知排位）
                              202 幂等（同 jid 重发：不重复 spawn）
                              409 busy（仅队满 WORKER_QUEUE_MAX=8）| 428 code-missing | 400 校验失败
  GET  /job/{id}/status      {"state": "running" | "done" | "failed" | "unknown"}
  GET  /job/{id}/result      200 结果 JSON（幂等可重复读）| 202 在跑 | 500 失败 | 404 未知

运行（GPU 机器，venv 含 torch）：
  python -m remote_worker_serve --port 8790 --token <token>
  cloudflared tunnel --url http://localhost:8790
"""

from __future__ import annotations

import atexit
import base64
import hashlib
import json
import os
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import common.runtime
from common import net_http
from common.http_respond import respond_json
from common.instance_lock import (
    acquire_instance_lock,
    default_instance_lock_path,
    release_instance_lock,
)
from common.logutil import course_tag, log_line, tag_logger, tagged
from common.port_guard import ensure_port_free
from common.protocol import (
    BLOB_INIT,
    CAP_REPLAY_CORPUS,
    RESULT_READY_PATH,
    WIRE_JOB_MAGIC,
    CodeChangedError,
    ProtocolError,
    is_content_sha,
    normalize_manifest,
    unpack_job_v2,
)
from common.text import exc_tail
from remote import job_fs
from remote.job_spec import RunJobSpec
from remote.worker import _wire_flush as worker_wire_flush
from remote.worker import _wire_start as worker_wire_start

#: `epoch_mult_of` 也在这里转出：`remote_worker_serve`（L7）只依赖本模块（L6），
#: 命令行校验与 `serve_forever` 用**同一份**判据（别各写一遍）。
from remote.worker import epoch_mult_of as epoch_mult_of
from remote.worker import run_job

#: 行日志：格式/时间戳只走 `common/logutil`（`[HH:MM:SS] [tag] msg`）。
_log = tag_logger("worker-serve", lambda: time)

AUTH_HEADER = "Authorization"


def missing_blobs(manifest: dict, sent: dict[str, bytes], cached) -> list[str]:
    """本 job 还缺哪些**内容寻址 blob**（`sent` = body 里带的；`cached(sha)` = 节点盘上有无）。

    纯函数，`_submit` 与单测共用**同一份**判据——blob 名的形状规则只此一处。

    `init`（opt-blob-diet，2026-09-24，plan/opt-blob-diet.plan.md §3.2 / 评审 F2）要先过
    两道闸，否则会把健康的 job 卡成永久 428：
      ① `manifest.slim` —— init 是 slim 契约的一部分（发布端
         `use_init_blob = slim AND 有权重字节`）。非 slim 臂（A/B 回退）的权重就在
         payload 里（worker 的 W0），这里索取一个发布端根本没写的 blob = 死循环；
      ② `is_content_sha` —— BC job / 全新 run 首轮的 `init_weights_fp == "bc"` 不是
         内容寻址的 sha，拿它查节点缓存恒 miss。
    """
    need: list[str] = []
    for name, sha in (("opt", manifest.get("opt_sha")), ("ref", manifest.get("ref_sha"))):
        s = str(sha or "")
        if s and name not in sent and not cached(s):
            need.append(name)
    init_sha = str(manifest.get("init_weights_fp") or "")
    if (
        bool(manifest.get("slim"))
        and is_content_sha(init_sha)
        and BLOB_INIT not in sent
        and not cached(init_sha)
    ):
        need.append(BLOB_INIT)
    return need


#: submit/kick 起后台线程的回调（state 构造后由 make 侧注入）。
Starter = Callable[[str, dict], None]

#: 共享 worker 有界 FIFO 上界（plan P3b §3.8）。单 GPU 一次只跑一个，多的排队；
#: 队满才 409（常态队深 ≤2；频发 409 → 加 worker/降课数，不放大队列）。
WORKER_QUEUE_MAX = 8


class WorkerServerState:
    """job 状态表（单 GPU 串行：同一时刻至多一个在跑，多出的进有界 FIFO）。

    多课程共享（plan P3b §3.8）：N:1 共享时 A 课跑、B 课排队——排队代替 409，
    worker 零空闲（流水线 ≈ R + 2P）。队满才 409；同 jid 重发幂等（超时重试
    不重复 spawn，顺带修旧 busy-409 下的重传风暴）。
    """

    def __init__(self, work_dir: Path) -> None:
        self.work_dir = work_dir
        self.work_dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self.jobs: dict[str, dict] = {}  # jid -> {"state", "result"?, "error"?}
        self.done_total = 0
        self._queue: deque[str] = deque()  # 等待执行的 jid（FIFO）
        self._pending: dict[str, dict] = {}  # jid -> {manifest, payload_zip, code_zip, echo}
        self._starter: Starter | None = None  # make 侧注入
        #: jid -> 取消 Event（push 腿 landed 取消的**节点侧落点**，R2-4b）：hub 推一帧
        #: `POST /job/{id}/cancel` 置位，run_job 在 epoch 边界查到就抛 JobCancelledError。
        self._cancel: dict[str, threading.Event] = {}

    def code_cached(self, code_sha256: str) -> bool:
        return (self.work_dir / "code_cache" / code_sha256).exists()

    def payload_cached(self, payload_sha256: str) -> bool:
        """payload 语料归档是否已在本地（与 `job_fs` 的内容寻址缓存同根）。"""
        return job_fs.payload_cached(self.work_dir, payload_sha256)

    def blob_cached(self, sha: str) -> bool:
        """M2 B3：内容寻址 blob（opt/ref raw）是否已在本地缓存。

        与 worker.run_job 的 blob_root 同根（code_cache 的兄弟目录）——命中即免上传。
        """
        return bool(sha) and (self.work_dir / "blob_cache" / sha).exists()

    def ts_code_cached(self, ts_sha256: str) -> bool:
        """M3：TS 运行时 zip 是否已在本地缓存（与 worker.run_job 的 ts_code_cache 同根）。

        命中即免上传——TS 代码在训练中极少变，sha 不变则整段腿只传一次。
        """
        return bool(ts_sha256) and (self.work_dir / "ts_code_cache" / ts_sha256).exists()

    def set_state(self, jid: str, state: str) -> None:
        with self._lock:
            self.jobs[jid] = {"state": state}

    def set_result(self, jid: str, result: dict) -> None:
        with self._lock:
            self.jobs[jid] = {"state": "done", "result": result}
            self.done_total += 1

    def set_error(self, jid: str, error: str, kind: str = "", detail: str = "") -> None:
        """标为 failed（终局）。kind = 异常类名，供 `/job/{id}/result` 的 410 体带上
        （2026-09-17：训练侧据此区分「确定性能力缺失」与「网络/排队」）。

        `detail` = 异常现场（`common.text.exc_tail` 的 traceback 尾段），**同样走 410 体回传**
        （2026-10-16，plan/component-error-registry §4.3-S3a）：此前 push 这条路只回 `error`
        一行字，`remote/push_dispatch.py` 只好把 detail 写成常量——于是 traceback 只留在云机，
        控制台的错误登记表永远拿不到真因（E3 的全部病根）。纯加法：旧调用方不传 ⇒ 空串。
        """
        with self._lock:
            prev = self.jobs.get(jid, {})
            self.jobs[jid] = {
                "state": "failed",
                "error": error,
                "kind": kind,
                "detail": detail,
                **{k: v for k, v in prev.items() if k == "result"},
            }

    def cancel_event(self, jid: str) -> threading.Event:
        """该 job 的取消 Event（幂等创建）——`_execute_job` 与 `/job/{id}/cancel` 共用一份。"""
        with self._lock:
            ev = self._cancel.get(jid)
            if ev is None:
                ev = threading.Event()
                self._cancel[jid] = ev
            return ev

    def request_cancel(self, jid: str) -> bool:
        """置该 job 的取消 Event（幂等）。返回是否**已知**该 jid（未知也置位）。"""
        with self._lock:
            known = jid in self.jobs or jid in self._pending
        self.cancel_event(jid).set()
        return known

    def is_cancelled(self, jid: str) -> bool:
        with self._lock:
            ev = self._cancel.get(jid)
        return bool(ev is not None and ev.is_set())

    def get(self, jid: str) -> dict | None:
        """`jid` 的状态（含**排队中**）。

        排队单必须能回答：hub 预推（`--push-ahead`，2026-10-24）会在上一份还没跑完时
        就把下一份推来。旧版只看 `self.jobs` ⇒ 排队单在 `/job/{id}/result` 是 404，
        而 404 在 `push_dispatch._await_result` 里等于「这台不要这份活」——派发器当场
        回落换台，预推白传几十 MB，还把一台健康 worker 记进 avoid 名单。
        """
        with self._lock:
            rec = self.jobs.get(jid)
            if rec is not None:
                return rec
            if jid in self._pending:
                return {"state": "queued"}
            return None

    def busy(self) -> bool:
        with self._lock:
            return any(j["state"] == "running" for j in self.jobs.values())

    def queued(self) -> int:
        """排队深度（/ping 可观测；console 冒烟沿用）。"""
        with self._lock:
            return len(self._queue)

    def set_starter(self, starter) -> None:
        self._starter = starter

    def submit(self, jid: str, item: dict) -> dict:
        """提交 job：已知 jid → 幂等（不重复 spawn）；空闲 → 立即起跑；
        忙 → 入队（返回 position）；队满 → 满（调用方回 409）。

        返回 {"action": "run"|"queue"|"duplicate"|"full", "position"?: int}。
        """
        with self._lock:
            if jid in self.jobs or jid in self._pending:
                return {"action": "duplicate"}
            if self._queue or any(j["state"] == "running" for j in self.jobs.values()):
                if len(self._queue) >= WORKER_QUEUE_MAX:
                    return {"action": "full"}
                self._pending[jid] = item
                self._queue.append(jid)
                return {"action": "queue", "position": len(self._queue)}
            self.jobs[jid] = {"state": "running"}
            starter, pending_item = self._starter, item
        assert starter is not None, "starter 未注入（make_worker_server 负责）"
        # 锁外起线程：spawn 不阻塞，但启动路径不持锁最干净。
        starter(jid, pending_item)
        return {"action": "run"}

    def kick(self) -> None:
        """一个 job 终结（成功/失败都调——失败不堵队）后拉起队首。"""
        with self._lock:
            if any(j["state"] == "running" for j in self.jobs.values()):
                return
            while self._queue:
                jid = self._queue.popleft()
                item = self._pending.pop(jid, None)
                if item is None:
                    continue
                self.jobs[jid] = {"state": "running"}
                starter = self._starter
                break
            else:
                return
        assert starter is not None, "starter 未注入（make_worker_server 负责）"
        starter(jid, item)


def notify_result_ready(
    hub_url: str,
    token: str,
    jid: str,
    *,
    timeout: float = 3.0,
    log=None,
) -> bool:
    """PPO 结果就绪 ⇒ 敲一下 hub，让它的派发器**立刻**来取（2026-10-26）。

    这是**延迟优化，不是交付路径**：结果仍只由 hub 的 `GET /job/{id}/result` 取回，
    所以本函数**永不抛**、超时只 3s；未配置 `--hub-url` / 网络不通 / hub 未开派发器
    （404/409）都只回落 `PUSH_POLL_SEC=10s` 的定时轮询。

    鉴权用 worker 自己的 push token（`--token`，hub 的 `nodes[].authKey`）——该端点唯一的
    能力是「叫醒等待线程」，不必把 hub 管理 token 发给云机。
    """
    base = str(hub_url or "").strip().rstrip("/")
    if not base or not jid:
        return False
    url = base + RESULT_READY_PATH.format(jid=urllib.parse.quote(str(jid)))
    req = urllib.request.Request(
        url,
        data=b"",
        method="POST",
        headers={AUTH_HEADER: f"Bearer {token}"},
    )
    try:
        with net_http.urlopen(req, timeout=timeout) as resp:
            status = int(resp.status)
            ok = status == 200
    except urllib.error.HTTPError as e:
        # 401/409/404 是**配置**信号（token 配错 / hub 没开 --push / jid 未知），
        # 与「网络没通」分开报：两者都只回落轮询，但排障方向相反。
        if log:
            log(f"hub 结果通知被拒 HTTP {e.code}——定时轮询仍会取回")
        return False
    except Exception as e:
        if log:
            log(f"hub 结果通知未送达（{type(e).__name__}）——定时轮询仍会取回")
        return False
    if not ok and log:
        log(f"hub 结果通知被拒 HTTP {status}——定时轮询仍会取回")
    return ok


@dataclass(frozen=True, kw_only=True)
class JobExecSpec:
    """`_execute_job` 的全部输入（原来是 14 个参数，调用点按**位置**逐位传）。

    **为什么合成一个对象（2026-11-20，§P0-3 第六刀）**：唯一的生产调用点是
    `Runtime.thread(_execute_job, state, manifest, …, log, daemon=True)` —— 而
    `Runtime.thread(...)` 只收位置参数（写 `epoch_mult=…` 会直接语法错误），于是 11 个实参
    必须按形参顺序逐位对上。同一形状在 `rescan_nodes` 上已经出过一次事故（第 19 个错位 ⇒
    线程启动即抛）。合成对象后这条线程只剩一个位置实参，插入/调整字段都不可能再静默错位。

    测试也走同一个对象（三处用例原本同样「前 10 个位置 + 后面关键字」两套写法）。
    """

    state: WorkerServerState
    manifest: dict
    payload_zip: bytes
    code_zip: bytes | None
    ts_code_zip: bytes | None
    blobs: dict | None
    work_dir: Path
    device: str
    torch_threads: int
    echo: bool
    #: hub 的基址（`--hub-url`）；空 = 不发通知，纯轮询（手动起服务/旧部署）。
    hub_url: str = ""
    #: 本节点的 push token（= `--token`）；通知用它鉴权，与 hub→worker 的 Bearer 同一把。
    push_token: str = ""
    #: ★ 2026-10-26：训练侧放大 —— PPO 每轮更新遍数 × N（缺省 1.0 = manifest 原样）。
    epoch_mult: float = 1.0
    log: Callable[[str], None] = _log


def _execute_job(spec: JobExecSpec) -> None:
    """后台执行：run_job 全套（preloaded push 路径）→ 状态落表。异常进 failed（HUB 可见）。"""
    # 解包（函数体逐字保留）：要改语义请改 `JobExecSpec` 或函数体。
    state = spec.state
    manifest = spec.manifest
    payload_zip = spec.payload_zip
    code_zip = spec.code_zip
    ts_code_zip = spec.ts_code_zip
    blobs = spec.blobs
    work_dir = spec.work_dir
    device = spec.device
    torch_threads = spec.torch_threads
    echo = spec.echo
    hub_url = spec.hub_url
    push_token = spec.push_token
    epoch_mult = spec.epoch_mult
    spec_log = spec.log
    jid = manifest["job_id"]
    # ★2026-11-13（用户口径）：本服务的日志里每个 job 只有 16 位 jid（幂等键哈希，故意
    # 不含课名）—— 一台 GPU worker 同时接多门课的活时，从日志分不出在训哪门课。
    # 包一层 ⇒ accepted/准备完成/PPO/收账/失败**每一行**都带课程名；缺 `course_name`
    # 的旧 job = 空串，旧行逐字节不变（`common/logutil.course_tag`）。
    log = tagged(spec_log, course_tag(manifest))
    state.set_state(jid, "running")
    worker_wire_start(jid)  # 阶段占比（in/out/ppo/other）的 wall 从开跑起算
    try:
        result = run_job(
            RunJobSpec(
                base_url="",
                token="",
                job={"job_id": jid, "manifest": manifest},
                work_dir=work_dir,
                device=device,
                torch_threads=torch_threads,
                epoch_mult=epoch_mult,
                echo=echo,
                preloaded={
                    "payload_zip": payload_zip,
                    "code_zip": code_zip,
                    # M3：kind=iter 的 TS 运行时（其余 job 恒 None → 键缺席，run_job 不读）。
                    "ts_code_zip": ts_code_zip,
                    # M2 B3：随 body 上传的内容寻址 blob（仅缓存未命中的那些）。
                    "blobs": blobs or {},
                },
                log=log,
                # landed 取消（R2-4b）：hub 推的取消帧置 Event → run_job 在 epoch 边界停。
                should_cancel=lambda: state.is_cancelled(jid),
            )
        )
        state.set_result(jid, result)
        # 先落结果再敲 hub：通知到时 `GET /job/{id}/result` 必然读得到（顺序不可颠倒）。
        notified = notify_result_ready(hub_url, push_token, jid, log=log)
        log(f"job {jid} done — result ready for pickup" + ("（已通知 hub）" if notified else ""))
    except CodeChangedError as e:
        # push 模式是长驻服务进程：execv 自重启会打断在跑的 job —— 只能拒收 + 喊人。
        state.set_error(jid, f"{type(e).__name__}: {e}", kind=type(e).__name__, detail=exc_tail(e))
        log(f"job {jid} REJECTED: {e}")
        log("  → 代码已变更：本服务进程无法热替换。请**重启 worker_server 进程**"
            "（notebook 重跑 push 单元格 / 本机重跑 remote_worker_serve），再重发本 job。")
    except SystemExit as e:
        # ★ 2026-11-20（与 pull 腿同一条不变量）：本函数跑在**后台线程**里，而 threading 的
        # excepthook 只处理 `Exception` —— 逃出去的 `SystemExit` 只静默杀死这条线程，job 永远
        # 停在 `running`，训练侧只能等满 25 分钟超时（坏 job 的代价被转嫁给了排队时间）。
        # 线程里没有「进程级退出」可言 ⇒ 这里只表示这份活跑不成：落 failed，服务继续接活。
        _reason = str(e) or type(e).__name__
        state.set_error(
            jid, f"{type(e).__name__}: {_reason}", kind=type(e).__name__, detail=exc_tail(e)
        )
        log(f"job {jid} FAILED: {_reason}")
    except Exception as e:
        state.set_error(jid, f"{type(e).__name__}: {e}", kind=type(e).__name__, detail=exc_tail(e))
        log(f"job {jid} FAILED: {e}")
    finally:
        # 每 job 一行传输账（push 模式不跑 pull 循环 ⇒ 没有别的 flush 点）：
        # preloaded 命中 / blob 下载的 (bytes, sec) 都在这里可见。
        worker_wire_flush(jid, log)
        state.kick()  # 失败不堵队：队首立即顶上（流水线无间隙）


def _decode_job_body(
    raw: bytes, state: WorkerServerState, log: Callable[[str], None]
) -> tuple[dict, tuple[dict, int] | None]:
    """解析 `POST /job` 体 → 已校验字段；失败返回 `({}, (错误体, 状态码))`。

    自 `make_worker_server` 的 do_POST 原样搬出：v2 解包 / JSON 解码 / manifest
    normalize / payload sha 校验 / code、ts-code、blob 的 428 补传判定。解析异常
    （ValueError / KeyError / ProtocolError）照旧上抛，由调用方的 400 兜底。

    payload 可省略（2026-11-30）：`/payload-sha` 命中时 hub 不再重传整份语料；
    节点按 `manifest.payload_sha256` 从本地内容寻址缓存取。取不到 ⇒ 428
    `payload-missing`，hub 下一轮补上（与 code/ts/blob 同一条 428 契约）。
    """
    if raw.startswith(WIRE_JOB_MAGIC):
        # M2 B5：v2 体（payload/code/blob 为裸二进制段）→ 旧 JSON 形状，
        # 下游字段名不变（payload_b64/code_b64/blobs）。非法体响亮 400。
        try:
            body = unpack_job_v2(raw)
        except ProtocolError as e:
            return {}, ({"error": f"job v2 体非法: {e}"}, 400)
    else:
        body = json.loads(raw.decode("utf-8"))
    manifest = normalize_manifest(body["manifest"])
    payload_b64 = body.get("payload_b64") or ""
    payload_zip = base64.b64decode(payload_b64) if payload_b64 else b""
    payload_sha = str(manifest["payload_sha256"])
    if payload_zip:
        if hashlib.sha256(payload_zip).hexdigest() != payload_sha:
            return {}, ({"error": "payload_sha256 不匹配——上传损坏（重传）"}, 400)
    else:
        payload_zip = job_fs.read_cached_payload(state.work_dir, payload_sha, log=log) or b""
        if not payload_zip:
            return {}, ({"error": "payload-missing", "payload_sha256": payload_sha}, 428)
    code_b64 = body.get("code_b64")
    code_zip = base64.b64decode(code_b64) if code_b64 else None
    if code_zip is None and not state.code_cached(manifest["code_sha256"]):
        return {}, ({"error": "code-missing", "code_sha256": manifest["code_sha256"]}, 428)
    # M3 kind=iter：TS 运行时 zip 同规（body 未带且缓存未命中 → 428 补传）。
    ts_b64 = body.get("ts_code_b64")
    ts_code_zip = base64.b64decode(ts_b64) if ts_b64 else None
    _ts_sha = str(manifest.get("ts_code_sha256", "") or "")
    if ts_code_zip is None and _ts_sha and not state.ts_code_cached(_ts_sha):
        return {}, ({"error": "ts-code-missing", "ts_code_sha256": _ts_sha}, 428)
    # M2 B3：opt/ref blob —— body 未带且本地缓存未命中 → 428 要求重发。
    blobs_raw = body.get("blobs") or {}
    blobs: dict[str, bytes] = {}
    if isinstance(blobs_raw, dict):
        for k, v in blobs_raw.items():
            if isinstance(v, str) and v:
                blobs[str(k)] = base64.b64decode(v)
    need_blobs = missing_blobs(manifest, blobs, state.blob_cached)
    if need_blobs:
        return {}, ({"error": "blob-missing", "need": need_blobs}, 428)
    return {
        "manifest": manifest,
        "payload_zip": payload_zip,
        "code_zip": code_zip,
        "ts_code_zip": ts_code_zip,
        "blobs": blobs,
    }, None


def _auth_ok(handler: BaseHTTPRequestHandler, token: str) -> bool:
    auth = handler.headers.get(AUTH_HEADER, "")
    return secrets.compare_digest(auth, f"Bearer {token}")


def _worker_get(
    handler: BaseHTTPRequestHandler,
    state: WorkerServerState,
    token: str,
    log: Callable[[str], None],
) -> None:
    """GET 面：ping / code-sha / payload-sha / ts-code-sha / blob-sha / job status|result。"""
    path = handler.path.split("?", 1)[0]
    try:
        if not _auth_ok(handler, token):
            respond_json(handler, {"error": "unauthorized"}, 401)
            return
        if path == "/ping":
            respond_json(handler,
                {
                    "ok": True,
                    "pid": os.getpid(),
                    "busy": state.busy(),
                    "queued": state.queued(),
                    "done": state.done_total,
                    # 能力位（2026-11-16，plan/replay-corpus.plan.md D2/B7）：
                    # 本进程含 replay pre-pass；push 派发器据此不把 replay job
                    # 推给旧 worker_server（additive）。
                    "capabilities": [CAP_REPLAY_CORPUS],
                }
            )
        elif path == "/code-sha":
            qs = parse_qs(urlparse(handler.path).query)
            sha = (qs.get("sha") or [""])[0]
            respond_json(handler, {"sha": sha, "cached": state.code_cached(sha)})
        elif path == "/payload-sha":
            # payload 级内容寻址（plan/minimize-payload §4.6/M5）：命中即省整份语料上行。
            qs = parse_qs(urlparse(handler.path).query)
            sha = (qs.get("sha") or [""])[0]
            respond_json(handler, {"sha": sha, "cached": state.payload_cached(sha)})
        elif path == "/ts-code-sha":
            # M3：与 /code-sha 同规 —— hub 侧据此判要不要随 body 传 TS 运行时。
            qs = parse_qs(urlparse(handler.path).query)
            sha = (qs.get("sha") or [""])[0]
            respond_json(handler, {"sha": sha, "cached": state.ts_code_cached(sha)})
        elif path == "/blob-sha":
            # M2 B3：opt/ref 内容寻址 blob 是否已缓存（HUB 决定是否随 job 上传）。
            qs = parse_qs(urlparse(handler.path).query)
            sha = (qs.get("sha") or [""])[0]
            respond_json(handler, {"sha": sha, "cached": state.blob_cached(sha)})
        elif path.startswith("/job/") and path.endswith("/status"):
            jid = path[len("/job/") : -len("/status")]
            rec = state.get(jid)
            respond_json(handler, {"state": rec["state"] if rec else "unknown"})
        elif path.startswith("/job/") and path.endswith("/result"):
            jid = path[len("/job/") : -len("/result")]
            rec = state.get(jid)
            if rec is None:
                respond_json(handler, {"error": "unknown job"}, 404)
            elif rec["state"] == "done":
                respond_json(handler, rec["result"])
            elif rec["state"] == "failed":
                # 410（= 不会有结果，原因是终局）而非 500：500 在
                # push_client.wait_result 里被当**瞬时错误**重试到预算耗尽，
                # 把「bun 装不上」伪装成网络问题（2026-09-17）。
                respond_json(handler,
                    {
                        "failed": True,
                        "error": rec.get("error", "?"),
                        "fail_kind": rec.get("kind", ""),
                        # 现场（traceback 尾段）。**纯加法**：旧 hub 忽略未知键，
                        # 旧 worker 不带该键 ⇒ `push_dispatch` 回退原常量。
                        "fail_detail": rec.get("detail", ""),
                    },
                    410,
                )
            else:
                # `queued` 也如实回答（预推单在队里）：hub 用它区分「还没开算」
                # 与「在跑」——前者不烧无结果超时、也不打 computing_at。
                respond_json(handler, {"status": rec["state"]}, 202)
        else:
            respond_json(handler, {"error": "not found"}, 404)
    except Exception as e:  # 单请求不崩服务
        log(f"GET {path} ERROR: {e}")
        respond_json(handler, {"error": "internal"}, 500)


def _worker_post(
    handler: BaseHTTPRequestHandler,
    state: WorkerServerState,
    token: str,
    log: Callable[[str], None],
) -> None:
    """POST 面：cancel / job 受理（幂等 / 排队 / 队满 / accepted）。"""
    path = handler.path.split("?", 1)[0]
    try:
        if not _auth_ok(handler, token):
            respond_json(handler, {"error": "unauthorized"}, 401)
            return
        if path.startswith("/job/") and path.endswith("/cancel"):
            # landed 取消帧（R2-4b）：幂等置 Event。未知 jid 也 200（先到先得——
            # 取消帧常常比 job body 早到/晚到，都不该变成错误）。
            cid = path[len("/job/") : -len("/cancel")]
            known = state.request_cancel(cid)
            respond_json(handler, {"job_id": cid, "cancel": True, "known": known}, 200)
            return
        if path != "/job":
            respond_json(handler, {"error": "not found"}, 404)
            return
        raw = handler.rfile.read(int(handler.headers.get("Content-Length", "0")))
        fields, err = _decode_job_body(raw, state, log)
        if err is not None:
            respond_json(handler, err[0], err[1])
            return
        manifest = fields["manifest"]
        jid = manifest["job_id"]
        # 受理/排队的这三行在主线程上打（早于 `_execute_job` 包装日志）——
        # 同一个课程前缀，云端日志里「谁在训」从第一行就看得见。
        _ctag = course_tag(manifest)
        payload_zip = fields["payload_zip"]
        code_zip = fields["code_zip"]
        ts_code_zip = fields["ts_code_zip"]
        blobs = fields["blobs"]
        echo = handler.headers.get("X-Smoke-Echo", "") == "1"
        item = {
            "manifest": manifest,
            "payload_zip": payload_zip,
            "code_zip": code_zip,
            "ts_code_zip": ts_code_zip,
            "blobs": blobs,
            "echo": echo,
        }
        verdict = state.submit(jid, item)
        if verdict["action"] == "duplicate":
            # 幂等：超时重试/重复 POST 不重复 spawn（修旧 busy-409 下的重传风暴）。
            rec = state.get(jid) or {"state": "queued"}
            log(f"{_ctag}job {jid} 重复提交——幂等受理（当前 {rec.get('state')}），不重复执行")
            respond_json(handler, {"job_id": jid, "status": rec.get("state", "queued")}, 202)
        elif verdict["action"] == "queue":
            log(f"{_ctag}job {jid} 入队（position={verdict['position']}）— 在跑 job 结束后即顶上")
            respond_json(handler,
                {"job_id": jid, "status": "queued", "position": verdict["position"]}, 202
            )
        elif verdict["action"] == "full":
            respond_json(handler,
                {"error": f"busy — 队列已满（{WORKER_QUEUE_MAX}），稍后重试"}, 409
            )
        else:
            log(f"{_ctag}job {jid} accepted（echo={echo}）— PPO 后台执行")
            respond_json(handler, {"job_id": jid, "status": "accepted"}, 202)
    except (ProtocolError, ValueError, KeyError) as e:
        respond_json(handler, {"error": str(e)}, 400)
    except Exception as e:
        log(f"POST {path} ERROR: {e}")
        respond_json(handler, {"error": "internal"}, 500)


@dataclass(frozen=True, kw_only=True)
class WorkerKnobs:
    """一个 PPO worker 的执行旋钮（`make_worker_server` / `serve_forever` 共用一份）。

    为什么要共用：这四个值原先在两条入口各写一遍，而 `serve_forever` 还要**手抄**成
    `make_worker_server(..., device=device, torch_threads=..., epoch_mult=..., hub_url=...)`
    —— 加一个新旋钮时漏抄一处就是「命令行给的值被静默丢掉」。嵌对象后传递只有
    `knobs=spec.knobs` 一条路径。

    同型异义面：`torch_threads`（int）与 `epoch_mult`（float）相邻 —— 互换后 4 线程变 4×
    轮数，训练变慢/变多，但不报错；`device` 与 `hub_url` 互换会让 `torch.device("https://…")`
    （响亮）与「通知打到 cpu」两者只活一个，所以它们不相邻排。
    """

    device: str = "cpu"
    torch_threads: int = 0
    #: 训练侧放大（2026-10-26）：PPO 每轮更新遍数 × N（缺省 1.0 = manifest 原样）。
    epoch_mult: float = 1.0
    hub_url: str = ""


@dataclass(frozen=True, kw_only=True)
class WorkerServerSpec:
    """`make_worker_server` 的旋钮袋（P0-3：8 参 → 一个对象）。"""

    state: WorkerServerState
    port: int
    token: str
    knobs: WorkerKnobs = WorkerKnobs()
    host: str = "0.0.0.0"


@dataclass(frozen=True, kw_only=True)
class WorkerServeSpec:
    """`serve_forever` 的旋钮袋（P0-3：8 参 → 一个对象）。

    与 `WorkerServerSpec` 分开：这里是**进程入口**（多 `work_dir` 与单实例锁），
    而那边是**已建好 state 的服务**（多 `state` / `host`）——一键入口各自装配自己那半，
    `knobs` 是同一份。
    """

    port: int
    token: str
    work_dir: Path
    knobs: WorkerKnobs = WorkerKnobs()
    #: 单实例锁路径；空 = 按端口键控的缺省位置。
    lock_file: str = ""


def make_worker_server(spec: WorkerServerSpec) -> ThreadingHTTPServer:
    state, port, token = spec.state, spec.port, spec.token
    knobs = spec.knobs
    device, torch_threads, hub_url = knobs.device, knobs.torch_threads, knobs.hub_url
    # 校验只在这里做一次：HTTP 面拿到的永远是合法倍数（非法值启动即停，不静默当 1.0）。
    epoch_mult = epoch_mult_of(knobs.epoch_mult)

    def log(msg: str) -> None:
        log_line("worker-serve", msg)

    class Handler(BaseHTTPRequestHandler):
        def _auth_ok(self) -> bool:
            return _auth_ok(self, token)

        # 与 hub 侧同一响应形状（common/http_respond.py）：头部顺序 / UTF-8 /
        # ensure_ascii=False / 长度算法一旦漂移就是跨端解不开。别名 = 方法，
        # `self._json(obj, status)` 调用点零改动。
        _json = respond_json

        def log_message(self, *args: object, **kwargs: object) -> None:  # 静默默认访问日志
            pass

        def do_GET(self) -> None:
            _worker_get(self, state, token, log)

        def do_POST(self) -> None:
            _worker_post(self, state, token, log)

    def _starter(jid: str, item: dict) -> None:
        #: 一个 job 一条线程（`worker-job-<jid前8>-run`）：它跑完自己把状态写回 `state`。
        common.runtime.Runtime(scope=f"worker-job-{jid[:8]}").thread(
            _execute_job,
            # 只传一个 spec（2026-11-20，§P0-3 第六刀）：`Runtime.thread(...)` 只收位置参数，
            # 这里曾逐位传 11 个实参（同一形状在 `rescan_nodes` 上出过事故）。
            JobExecSpec(
                state=state,
                manifest=item["manifest"],
                payload_zip=item["payload_zip"],
                code_zip=item["code_zip"],
                ts_code_zip=item.get("ts_code_zip"),
                blobs=item.get("blobs"),
                work_dir=state.work_dir,
                device=device,
                torch_threads=torch_threads,
                echo=item["echo"],
                hub_url=hub_url,
                push_token=token,
                epoch_mult=epoch_mult,
                log=log,
            ),
            daemon=True,
            name="run",
        )

    state.set_starter(_starter)
    return ThreadingHTTPServer((spec.host, port), Handler)


def serve_forever(spec: WorkerServeSpec) -> None:
    """阻塞运行（调用方负责进程生命周期）；token 缺失响亮报错。"""
    port, token, work_dir = spec.port, spec.token, spec.work_dir
    if not token:
        raise SystemExit("[worker-serve] ERROR: 需要 --token（与 HUB 共享密钥）")
    # §单实例锁（第二道闸，同 hub_server，2026-09-17）：端口守卫是「探测 → bind」的 TOCTOU
    # （两个 starter 同时探测会双双通过），Windows 的 SO_REUSEADDR 又允许双绑（后启动者静默
    # 变僵尸）。锁把启动串行化，并能在**核验身份**后接管陈旧锁（PID 复用 / 崩溃残留）。
    # 指纹给多个：本服务既有 `-m remote_worker_serve` 入口，也可能被以模块名拉起。
    lock_path = spec.lock_file or default_instance_lock_path("worker_server", port)
    if not acquire_instance_lock(
        lock_path, marker=("remote.remote_worker_serve", "worker_server"), tag="worker-serve"
    ):
        raise SystemExit(f"[worker-serve] ERROR: 已有实例在运行（锁 {lock_path}）——拒绝启动")
    atexit.register(release_instance_lock, lock_path)
    # §双监听守卫（同 hub_server）：Windows SO_REUSEADDR 双绑同端口不崩，后启动者
    # 静默变僵尸——bind 前探测 127.0.0.1（worker 绑 0.0.0.0 含回环，任何本地监听都冲突）。
    try:
        ensure_port_free("127.0.0.1", port)
    except RuntimeError as e:
        raise SystemExit(f"[worker-serve] ERROR: {e}") from None
    state = WorkerServerState(work_dir)
    epoch_mult = epoch_mult_of(spec.knobs.epoch_mult)
    srv = make_worker_server(
        WorkerServerSpec(
            state=state,
            port=port,
            token=token,
            # 一条路径：旋钮整份传下去，不再逐字段手抄（漏抄 = 命令行值被静默丢掉）。
            knobs=replace(spec.knobs, epoch_mult=epoch_mult),
        )
    )
    print(
        f"[{time.strftime('%H:%M:%S')}] [worker-serve] listening on 0.0.0.0:{port} "
        f"work={state.work_dir} pid={os.getpid()}"
        + (f" PPO epochs×{epoch_mult:g}" if epoch_mult != 1.0 else "")
        + (f" notify={spec.knobs.hub_url}" if spec.knobs.hub_url else " notify=off"),
        flush=True,
    )
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
