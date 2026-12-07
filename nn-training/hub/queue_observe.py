"""hub/queue_observe.py — 观测面与 job 作用域的只读摘要。

`HubQueue` 的七个域混入之一（S4 第十五刀）。这一簇的成员有一条共同点：**只读、不参与任何
调度决策**（唯一的例外是 `_job_dir`，它是路径解析而不是决策）。

* `queue_state` —— `/admin/queue`：每课程的深度/在飞/最近心跳/退避记录 + 竞速的两个判据数。
  它是「为什么某门课在饿着」的**唯一答案面**。
* `job_status` / `job_priority_of` / `epoch_of` / `lease_expires_in` /
  `last_heartbeat_ago` —— `/jobs/{id}/status` 的调度面摘要与 push 腿用的快照。
  为什么快照一份而不是让调用方自己去拼：判据落在 store 的 `_claimed` / `_computing` /
  `_ready` 上（同一把锁下的一致读），在队列层重新拼就是第二个事实源。
* `frozen_info` / `frozen_jobs` / `consume_freeze_announcement` / `unfreeze` / `reclaims`
  —— §4.1 毒包熔断的读面与**唯一**可逆口（人工解冻）。
* `_job_dir` / `job_root_of` / `shared_code_zip` / `shared_ts_code_zip` —— 路径解析。

## `_MISSING_ROOT`：找不到归属时的**哨兵**根

`_job_dir` 在归属解析不到时返回 `<哨兵>/<job_id>`，而 `manifest.json` 必不存在 ⇒ 调用方
的 `(... / "manifest.json").exists()` 是 False，行为与「没这个 job」同。选系统临时目录而
不是仓库内目录：任何漏网的 mkdir 都落在 tmp（不污染真 store）。

## 依赖方向

`queue_observe → {common.protocol, hub.store, hub.task_pack, remote.code_snapshot}`（向下，
`hub.store` 是 `_stores` 的注解需求；`remote.code_snapshot` 提供集群代码快照路径）。
**不 import 任何兄弟混入**。
"""

from __future__ import annotations

import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import Any

from common.protocol import (
    PRIORITY_NONE,
    PROGRESS_LIVENESS_KINDS,
    ROLE_OFFLINE,
    TS_CODE_NAME,
    WORKER_ERROR_TTL_SEC,
    WORKER_PREFETCH_TTL_SEC,
)
from hub.queue_peer import QueuePeer
from hub.store import JobStore
from hub.task_pack import OFFLINE_DISK_WINDOW_SEC, OFFLINE_LEG_HINT
from remote.code_snapshot import read_cluster_snapshot

#: 云机错误上报 ring 的**条数上限**（plan/component-error-registry §4.3-S3b）：TTL 之外的第二道
#: 闸。为什么两道都要有：TTL 管「多久之前的不再服务」，条数管「一台疯掉的机器不会把内存吃光」
#: （失败风暴时 10s 能报几十条）。200 条 × 每条约 6KB 上限 ≈ 1.2MB，与 hub 的其它 ring 同量级。
WORKER_ERROR_RING_MAX = 200

#: 未知 job_id 的哨兵根（随 `_job_dir` 一起搬进来）。
#: 选 tempdir 而不是仓库内目录：任何漏网的 mkdir 都落在系统临时目录（不污染真 store），
#: 而 handler 侧的 `(... / "manifest.json").exists()` 仍是 False ⇒ 行为与「没这个 job」同。
_MISSING_ROOT = Path(tempfile.gettempdir()) / "hub-queue-missing"

#: 多课程预取窗口（秒，2026-10-02，plan/course-pill-precision §4.1）：最近这么久内被
#: `peek_jobs` **返回过候选**的课程才算「在预取窗口里」。60 = worker 预取节拍
#: `PREFETCH_ROUND_SEC=5s` 的 12 拍——窗口外说明同一批 worker 的轮转扫不到它（结构性饿死），
#: pill 据此区分「预取中」与「排队·无人取」。**只被观测面读**（`/admin/queue`），不参与派发。
PEEKED_WINDOW_SEC = 60.0


def _age_of(now: float, rec: dict | None) -> float | None:
    """一条 store 记录（`_claimed` / `_computing`）的「多久前」（秒，一位小数）。

    缺失/坏值 ⇒ `None`（**不编 0**）：旧 hub、手工认领等场景没有这两条，读侧据此退化成
    「无龄」，而不是把它当成「刚认领」——编 0 会把卡死 27 分钟的现场显示成刚刚开始。
    """
    at = (rec or {}).get("at")
    if not isinstance(at, (int, float)):
        return None
    return round(now - float(at), 1)


class QueueObserveMixin(QueuePeer):
    """域混入：见模块头部。"""

    # ---- 由组合类 `__init__` / 兄弟簇提供（混入只见 `self`；声明一律是裸注解）----
    _cursor: str | None
    #: 离线盘报名表与它自己的锁（组合类 `__init__` 建；见 `note_offline_disk` 的理由）
    _disk_lock: Any
    #: `mem_readout` 要读的三张进程级表（都是组合类 `__init__` 建）。
    _leases: dict[str, dict]
    _workers: dict[str, float]
    _dispatch: dict[str, dict]
    #: 归属缓存（`mem_readout` 的 `locate_n`）。
    _locate_cache: dict[str, str]
    _now: Any
    _offline_disks: dict[str, float]
    _order: list[str]
    #: 课程 -> 最近一次被 `peek_jobs` 返回候选的时刻（秒；组合类 `__init__` 建）。
    _peeked: dict[str, float]
    #: worker 预取状态上报的表 + 它自己的锁（都是组合类 `__init__` 建；见 `note_worker_prefetch`）。
    _worker_prefetch: dict[str, dict]
    _pf_lock: Any
    #: 云机错误上报的 **ring** + 它自己的锁（组合类 `__init__` 建；见 `note_worker_error`）。
    _worker_errors: Any
    _we_lock: Any
    _stores: dict[str, JobStore]

    # 本簇要调、而不在共同声明面 `QueuePeer` 里的那一个（理由见 `queue_peer.py` 头部）
    _store_of: Callable[[str], JobStore | None]

    # ---- 观测面 ----
    def mem_readout(self) -> dict:
        """`GET /admin/mem`：**常驻表规模**的读数（2026-10-17，plan/hub-server-memory-slim L3）。

        纯观测、不进任何判据。存在的理由是一次事故：hub 连跑 35h 后 RSS 停在 6.2GB，而
        「内存里到底躺着什么」当时**没有任何读数**，只能靠任务管理器猜。现在 `courses` /
        `ledger_rows`（逐课账本行数）/ `locate_n`（归属缓存）等一眼可见——**哪张表在涨**
        不再需要推理。
        """
        return {
            "courses": len(self._stores),
            # 账本行数 = 每份 `_ledger_cache` 的长度（未读过的课 = 0，读了才涨）。
            "ledger_rows": {
                c: self._stores[c].ledger.ledger_rows() for c in self._order
            },
            "locate_n": len(self._locate_cache),
            "leases_n": len(self._leases),
            "workers_n": len(self._workers),
            "dispatch_n": len(self._dispatch),
            # 2026-11-19（G5 第十三批）：peek 时刻是「下次探测能否提前返回」的提速缓存，
            # 摘课时必须跟着清 —— 原先只有私有面能问，现在与其余旁表同一个读数面。
            "peeked_n": len(self._peeked),
            "prefetch_n": len(self._worker_prefetch),
            "offline_disks_n": len(self._offline_disks),
        }

    def queue_state(self) -> dict:
        """`/admin/queue`：每课程的深度/在飞/最近心跳/退避记录 + 竞速的两个判据数
        + worker 上报的预取状态（plan/dashboard-ppo-live-rows）。

        只读观测——不参与任何调度决策，但它是「为什么某门课在饿着」的唯一答案面。
        """
        now = self._now()
        courses: dict[str, dict] = {}
        for course in self._order:
            st = self._stores[course]
            pending = st.claimable_job_ids()
            inflight: list[dict] = []
            for jid in st.inflight():
                holder = st.lease_worker(jid) or "?"
                # 认领龄 / 开算龄（2026-10-02，pill 精确化）：同一把 `_lock` 下的一致读，
                # **零新状态**（`_claimed` / `_computing` 早就有）。缺失 → None（见 `_age_of`）。
                with st._lock:
                    claimed = dict(st.sched._claimed.get(jid) or {})
                    computing = dict(st.sched._computing.get(jid) or {})
                # ★2026-11-12：BC 的唯一活性信号（`POST /jobs/{id}/epoch` → `note_job_progress`）。
                # BC 作业**从不**打 `/start`（`remote/worker.py` 的 bc 分叉在 `job_round`
                # 之前早退）⇒ 只给 `computing_ago` 的话，一门每 epoch 都在回传权重与指标的
                # BC 课在认领满 5 分钟后会被控制台读成红色「卡住」（g1c-4s2e 报障）。
                # 与 hub 自己的 BC 让出窗（`store_leases._bc_progress_stale_sec`）读同一个锚。
                #
                # **但认领写的第一个锚不算进度**（`_claim_locked` 的 `note_job_progress`，
                # 它只为让 drain 判活从领取那一刻起算）：不剔除，每一份刚认领的活都会长成
                # 「刚回传过」——那比没有这一列更糟（把卡死读成活）。
                progress = st.job_progress_at(jid)
                hb = st.heartbeat_at(jid)
                claimed_at = claimed.get("at")
                if claimed_at is not None and progress <= float(claimed_at):
                    progress = 0.0
                inflight.append(
                    {
                        "job_id": jid,
                        # 归属课程 + 轮次（2026-10-09，plan/dashboard-ppo-live-rows）：控制台首页
                        # 要回答「这台机器在算哪一轮」。`course` 这一圈本来就有；`it` 走已有的
                        # `_manifest_summary`（**不**新造第二个读 manifest 的函数——一处口径）。
                        "course": course,
                        "it": self._manifest_summary(jid).get("it"),
                        "worker": holder,
                        # 与旧 `_last_heartbeat.get(jid, now)` 逐字等价：0.0 是合法时刻，
                        # 不能写成 `hb or now`（假时钟从 0 起时会把「刚心跳」读成 0）。
                        "heartbeat_ago": round(now - (now if hb is None else hb), 1),
                        "claimed_ago": _age_of(now, claimed),
                        # `computing_ago == None` = 认领了但还没 `POST /start`（关键下载/取包中）
                        # —— 读面据此把它与真「计算中」分档，别把「已认领」一律叫计算中（F5）。
                        "computing_ago": _age_of(now, computing),
                        # `progress_ago == None` = 还没回传过 epoch（PPO 本来就没有这个信号）
                        # —— 不编 0：与上面两个龄同一纪律。
                        "progress_ago": round(now - progress, 1) if progress > 0.0 else None,
                    }
                )
            courses[course] = {
                #: ★M1b：接管（hold）与导包软态——控制台「谁在跑这门课」的**唯一真源**
                #: （★M4b：`mode`/`authority`/`pinned` 三键随「课程无模式」一并删除）
                #: （形状见 `hold_of`：worker_id/at/last_progress_at/touch_at/state/expires_in）。
                #: `{}` = 没人接管；`state` = live/stale（活性按**进度**判）。
                #: 去掉 `token`：它是「推进活动起点 / 取包」的**权力**（P1-1/P1-2），而这一面
                #: 的读者不需要它（与 `/offline/hold` 的读面同一口径）。
                "hold": {
                    k: v for k, v in self.hold_of(course).items() if k != "token"
                },
                "pending_export": self.pending_export_of(course),
                # 停机达令是**每课程**的（一门课的门禁 ABORT 只停那门课的云机）
                "halt": self.halt_of(course),
                "pending": pending,
                "pending_n": len(pending),
                "inflight": inflight,
                "next_job": pending[0] if pending else None,
                # 归属可见（2026-09-25）：不说清楚「谁在等谁」，事后只能看到
                # 「队列不降」而不知道它是在等另一块盘（事故现场就是这样）。
                # 注意：这里**不**报 claimable 布尔——「可不可领」现在是**相对请求方角色**的
                # 属性，一个观察者不带角色，任何布尔都会误导（plan §2.2 评审修订）。
                "roles": {jid: self._stores[course].job_role(jid) for jid in pending},
                # §4.1 可观测（毒包熔断）：冻了谁、冻在几次；已冻的 job 已不在 pending 里，
                # 不给这一行就只剩「队列莫名其妙短了」
                "frozen": {
                    jid: st.frozen_info(jid) for jid in st.frozen_job_ids()
                },
            }
        return {
            "courses": courses,
            "order": self._order,
            "cursor": self._cursor,
            # 预取窗口（2026-10-02）：最近 `PEEKED_WINDOW_SEC` 内被 peek 扫到过的课程集。
            # **只读观测**；旧 hub 没这个键 ⇒ 客户端退化成「排队中」（不可知 ≠ 不在窗口）。
            "peeked_courses": sorted(
                c for c, seen in self._peeked.items() if now - seen <= PEEKED_WINDOW_SEC
            ),
            "active_courses": self.active_courses(),
            "active_workers": self.active_worker_count(),
            "halt": self.all_halted(),
            # job 身份歧义面（2026-09-24 事故）：非空 = 有 jid 挂在 ≥2 门课上，而
            # `course_of` 对它们一律拒答（那些 job 谁都跑不了）⇒ 必须让操作员一眼看见。
            "ambiguous_jids": self.ambiguous_jids(),
            # 离线盘的报到面 + 「没人能领的离线队列项」（plan §7.2.3 的读数；见方法 docstring）
            "offline_disk": self.offline_disk_readout(),
            # worker 上报的预取状态（plan/dashboard-ppo-live-rows）：**纯观测中转**——
            # 「软持有里哪些下好了 / 哪些正在下」是 worker 本地事实，hub 只做一次 TTL 过滤
            # 与 jid→(course, it) 解析。旧 hub 没有这个键 ⇒ 客户端退化成只剩 hub 侧两段。
            "worker_prefetch": self.worker_prefetch_readout(),
        }

    # ---- job 作用域委派（与 `JobStore` 同名同签名） ----
    def _job_dir(self, job_id: str) -> Path:
        """归属课程 job 目录；找不到 → 哨兵路径（`manifest.json` 必不存在 ⇒ 调用方 404）。"""
        st = self._store_of(job_id)
        if st is None:
            return _MISSING_ROOT / str(job_id)
        return st._job_dir(job_id)

    def job_root_of(self, course: str) -> Path | None:
        st = self._stores.get(course)
        return st.job_root if st else None

    def shared_code_zip(self, course: str = "") -> Path | None:
        """共享 code.zip 路径：**集群代码快照优先**（会话级锚，2026-10-10 用户指令）。

        快照在 ⇒ 它就是答案（同一个 hub 上代码只有一份，「取哪门课先被扫到」不再是变量）；
        快照缺失/损坏 ⇒ 回落旧行为（课程指定的 / 第一份**真存在**的——旧 hub 与无快照场景
        逐字节不变）。`course` 参数保留：签名是 `hub/queue_peer.py` 与拆分守卫钉着的契约。
        """
        snap = read_cluster_snapshot()
        if snap is not None:
            return snap.zip_path
        order = [course] if course in self._stores else self._order
        for c in order:
            p = self._stores[c].job_root / "code.zip"
            if p.exists():
                return p
        return None

    def shared_ts_code_zip(self) -> Path | None:
        """共享 ts_code.zip 路径（`GET /ts_code` 的取件口：节点 bootstrap 用）。

        与 `shared_code_zip` 同一条纪律：**集群代码快照优先**（`read_cluster_snapshot()` 在
        会话启动时就已把 `code.zip` / `ts_code.zip` 一起冻好），快照缺失/不含 ts 件 ⇒ 回落
        「第一份真存在的 `<job_root>/ts_code.zip`」——旧 hub 与无快照场景的行为不变。

        为什么需要这个口子：`/jobs/{id}/ts_code` 只服务**已发布 job 的节点**，而采样节点
        （rollout/eval）没有 job ⇒ git 拉不动时整台就起不来。`/code` 的 python 包
        与这里的 TS 包凑齐，才等于一份能跑 sampler-agent 的树（`code_dir/nn-training` +
        `code_dir/{src,tools}`）。
        """
        snap = read_cluster_snapshot()
        if snap is not None and snap.ts_zip_path is not None:
            return snap.ts_zip_path
        for c in self._order:
            p = self._stores[c].job_root / TS_CODE_NAME
            if p.exists():
                return p
        return None

    def epoch_of(self, job_id: str) -> int:
        """该 job 归属 store 的调度面版本（单课程/多课程统一口径；未知 → 0）。"""
        st = self._store_of(job_id)
        return st.scheduling_epoch() if st else 0

    def job_status(self, job_id: str) -> dict:
        """`GET /jobs/{id}/status` 的调度面摘要（cancel-watcher 的判据就在里面）。"""
        st = self._store_of(job_id)
        if st is None:
            return {}
        facts = st.scheduling_facts(job_id)
        prio, why = st.priority_for(job_id)
        return {
            "landed": bool(facts["landed"]),
            "ready": bool(facts["ready"]),
            "computing_at": facts["computing_at"],
            "lease_holder": facts["lease_holder"],
            "epoch": st.scheduling_epoch(),
            "priority": prio,
            "reason": why,
        }

    def job_priority_of(self, job_id: str, *, exclude_worker: str = "") -> str:
        """该 job 当前的优先级档（push 腿用的**同一张表**，§2.9；未知 → none）。

        为什么快照一份而不是让 push 腿自己去拼：判据落在 store 的 `_claimed`/`_computing`/
        `_ready` 上（同一把锁下的一致读），在队列层重新拼就是第二个事实源。
        """
        st = self._store_of(job_id)
        if st is None:
            return PRIORITY_NONE
        prio, _why = st.priority_for(job_id, exclude_worker=exclude_worker)
        return prio

    def reclaims(self, job_id: str) -> int:
        """该 job 的「认领后零回传」次数（§4.1 熔断判据；未知 job → 0）。"""
        st = self._store_of(job_id)
        return st.reclaims(job_id) if st else 0

    def frozen_info(self, job_id: str) -> dict | None:
        """该 job 的冻结记录（未冻结/未知 → None）。"""
        st = self._store_of(job_id)
        return st.frozen_info(job_id) if st else None

    def consume_freeze_announcement(self, job_id: str) -> dict | None:
        """取一次「刚刚落冻」的告警载荷（一次性；未冻结/已喊过 → None）。"""
        st = self._store_of(job_id)
        return st.consume_freeze_announcement(job_id) if st else None

    def unfreeze(self, job_id: str) -> dict | None:
        """人工解冻（§4.1 可逆口）：返回被解冻的记录（本来未冻结 → None）。"""
        st = self._store_of(job_id)
        return st.unfreeze(job_id) if st else None

    def cancel_job(self, job_id: str, *, reason: str = "manual") -> dict:
        """单 job 定向作废（2026-10-11 事故 W7）：委派给归属 store；未知 job → 拒答明细。

        与 `unfreeze` 同款门面：跨课程按 job 认领（`_store_of`），命中才转发；未知 job 的
        返回值形状钉在 `tests/hub/test_hub_queue_split.py`（缺省值逐方法不同）。
        """
        st = self._store_of(job_id)
        if st is None:
            return {"job_id": job_id, "cancelled": False, "inflight": False, "why": "未知 job"}
        return st.cancel_job(job_id, reason=reason)

    def frozen_jobs(self) -> list[str]:
        """全部已冻结 job（跨课程，观测面用）。"""
        out: list[str] = []
        for st in self._stores.values():
            out.extend(st.frozen_job_ids())
        return out

    def lease_expires_in(self, job_id: str) -> float | None:
        """距租约到期秒数；无租约/无归属 → None（`/jobs/{id}/status` 观测用）。"""
        st = self._store_of(job_id)
        if st is None:
            return None
        exp = st.lease_expiry(job_id)
        if exp is None:
            return None
        if st.job_kind(job_id) in PROGRESS_LIVENESS_KINDS:
            # ★2026-11-12：BC 腿没有心跳（进度是唯一续命信号）⇒ 剩余独占时长按**进度窗**算，
            # 与 `_lease_state` 同一把尺子；否则 `/jobs/{id}/status` 在 300s 后把一份仍在
            # 正常回传的 BC 读成 pending（旧行为）。script 有心跳（`BEAT_SEC`）⇒ 走 TTL。
            now = float(st._now())
            prog = float(st.job_progress_at(job_id))
            if prog <= 0.0:
                prog = float((st.sched._claimed.get(job_id) or {}).get("at") or 0.0)
            if prog > 0.0:
                return round(max(0.0, float(st._bc_progress_stale_sec()) - (now - prog)), 1)
        return round(float(exp) - float(st._now()), 1)

    def last_heartbeat_ago(self, job_id: str) -> float | None:
        """距上次心跳秒数；从未心跳/无归属 → None。"""
        st = self._store_of(job_id)
        if st is None:
            return None
        hb = st.heartbeat_at(job_id)
        return None if hb is None else round(st._now() - hb, 1)

    def note_offline_disk(self, disk_id: str) -> None:
        """登记一次**离线盘**露面（`X-Battle-Offline` 的持有者）；空 id 记成 `<offline>`。

        判据（头）由 handler 侧解析，这里只记账——与 job 腿的归属闸共用同一份 `ROLE_HEADER`
        语义：带标 = 离线盘，缺席 = 在线盘（旧 hub/旧 worker 混合部署逐字节兼容）。
        """
        did = (disk_id or "").strip() or "<offline>"
        with self._disk_lock:
            self._offline_disks[did] = self._now()

    def offline_disk_readout(self) -> dict:
        """「本环境有没有离线盘」+「有没有没人能领的离线队列项」——plan §7.2.3 的读数。

        两个数字各治一个坑：
        · `recent_n`：有离线盘在线 ⇒ 离线课的任务包有人取（这是取包链**唯一**的报到面）；
        · `stale_jobs`：队列里还挂着 `role=offline` 的**待领**项 ⇒ **没有消费者**。
          `kind=run` 队列腿 2026-09-25 退役后，这类项只可能来自「盘上遗留 / 手写参数 /
          混部期旧 hub」，`hint` 直接给该走哪条路（本机也不再有任何人在等它，不再白等 8h）。
        """
        now = self._now()
        with self._disk_lock:
            recent = sorted(
                d
                for d, seen in self._offline_disks.items()
                if now - seen <= OFFLINE_DISK_WINDOW_SEC
            )
            last = max(self._offline_disks.values(), default=0.0)
        stale: list[dict] = []
        for course in self._order:
            st = self._stores[course]
            for jid in st.claimable_job_ids():
                if st.job_role(jid) == ROLE_OFFLINE:
                    stale.append({"course": course, "job_id": jid})
        out: dict = {
            "recent_n": len(recent),
            "recent": recent,
            "last_seen_ago": round(now - last, 1) if last else None,
            "stale_jobs": stale,
        }
        if stale:
            # 只有真存在「没人能领的离线项」才喊：这句话是给操作员的下一步，不是背景噪音。
            out["hint"] = OFFLINE_LEG_HINT
        return out

    # ---- worker 预取状态上报（plan/dashboard-ppo-live-rows，2026-10-09）----
    def note_worker_prefetch(self, worker_id: str, held: Any, dl: Any) -> None:
        """登记一次 worker 的预取状态上报（`POST /admin/worker-prefetch`）。

        **纯观测**：只写这张 TTL 表，不碰租约 / 游标 / 派发判据（与 `note_offline_disk` 同规）。
        `held` = 软持有里**已下好**的 jid；`dl` = 正在下的 jid。

        无身份的 worker_id ⇒ 忽略：上报没有可归属的行，编一个占位名只会让面板多一坨假机器。
        空报告（两个列表都空）**照记**——「上一拍有 3 份、这一拍都没有」是一次真实的状态变化，
        必须能把读面清回空（读面自己跳过全空条目，不给面板造噪音）。
        """
        wid = (worker_id or "").strip()
        if not wid:
            return

        def jids(raw: Any) -> list[str]:
            return [str(j) for j in (raw if isinstance(raw, list) else []) if j]

        with self._pf_lock:
            self._worker_prefetch[wid] = {
                "held": jids(held),
                "dl": jids(dl),
                "at": self._now(),
            }

    def worker_prefetch_readout(self) -> dict:
        """worker 上报的预取状态 → 控制台可读形状（plan/dashboard-ppo-live-rows）。

        形状：`{worker_id: {"age": 秒, "held": [{job_id, course, it}], "dl": [...]}}`。

        **jid → (course, it) 由 hub 解析**（`course_of` + `_manifest_summary`）：worker 那份
        `meta.json.summary` 只是 peek 时的快照，权威副本在 hub ⇒ 一处解析、一处口径
        （代价 = 每个上报 jid 读一次 manifest，量级个位数，与 `/admin/queue` 的 5s 节拍同阶）。

        三条读数纪律：
          · 超 `WORKER_PREFETCH_TTL_SEC` ⇒ 整体剔除（worker 死后不留幽灵「已下载」）；
          · 全空报告 ⇒ 不出现（没有可渲染的行）；
          · 解析不出的 jid（归属歧义 / 未知）⇒ **保留**条目、`course=""`、`it=None`——
            读面据实标「不可知」，**不编**轮次（不编 0、不编 1）。
        """
        now = self._now()
        with self._pf_lock:
            rows = {w: dict(r) for w, r in self._worker_prefetch.items()}

        def refs(raw: Any) -> list[dict]:
            out: list[dict] = []
            for item in raw if isinstance(raw, list) else []:
                jid = str(item or "")
                if not jid:
                    continue
                it = self._manifest_summary(jid).get("it")
                out.append(
                    {
                        "job_id": jid,
                        "course": self.course_of(jid) or "",
                        "it": it if isinstance(it, int) else None,
                    }
                )
            return out

        readout: dict[str, dict] = {}
        for worker_id, rec in rows.items():
            age = now - float(rec.get("at") or 0.0)
            if age > WORKER_PREFETCH_TTL_SEC:
                continue
            held, dl = refs(rec.get("held")), refs(rec.get("dl"))
            if not held and not dl:
                continue
            readout[worker_id] = {"age": round(age, 1), "held": held, "dl": dl}
        return readout

    # ---- 云机错误上报（plan/component-error-registry §4.3-S3b，2026-10-16）----
    def note_worker_error(self, body: dict) -> dict:
        """登记一条云机错误上报（`POST /admin/worker-error`）。**纯观测**：只进 ring。

        不碰租约 / 游标 / 派发判据（与 `note_worker_prefetch` / `note_offline_disk` 同规）；
        字段归一（面向控制台的错误登记表）由这里做一次，读面与上报方都不再做第二遍：

          · `worker` / `reason` 缺一不可（无归属/无原因的行没法渲染）——HTTP 层就 400 了，
            这里再兜一层（它可被直接调用）；
          · `severity` 只认 `err`/`warn` 两档（云机可能塞别的词）⇒ 其余归 `warn`；
          · `ts` 用上报方给的**事件时钟**（秒）——它只用于展示；`at` 是 hub 的到达时钟，
            读面的 `?since=` 游标只认 `at`（跨机器时钟不可比，见 `worker_errors`）；
          · `it` 非整数的丢掉（不编 0）。
        """
        now = self._now()
        worker = str(body.get("worker") or "").strip()
        reason = str(body.get("reason") or "").strip()
        if not worker or not reason:
            return {}
        ts = body.get("ts")
        rec = {
            "at": now,
            "ts": float(ts) if isinstance(ts, (int, float)) and ts else now,
            "worker": worker,
            "component": str(body.get("component") or "")[:100],
            "course": str(body.get("course") or "")[:200],
            "job_id": str(body.get("job_id") or "")[:200],
            "severity": "err" if body.get("severity") == "err" else "warn",
            "reason": reason[:2000],
            "detail": str(body.get("detail") or "")[:4000],
        }
        it = body.get("it")
        if isinstance(it, int):
            rec["it"] = it
        with self._we_lock:
            self._worker_errors.append(rec)
            # 有界（两条闸）：TTL 之外的老条目、以及超过 ring 上限的老条目。
            # hub 侧只是**中继**（权威账本在控制台的错误登记表，plan §4.4）⇒ 丢旧的不丢语义。
            while self._worker_errors and (
                len(self._worker_errors) > WORKER_ERROR_RING_MAX
                or now - float(self._worker_errors[0].get("at") or 0.0) > WORKER_ERROR_TTL_SEC
            ):
                self._worker_errors.popleft()
        return rec

    def worker_errors(self, since: float = 0.0) -> dict:
        """`GET /admin/errors?since=<游标>`：**增量**读面（`at > since`）+ TTL 过滤。

        ★ 游标口径 = hub 的**到达时钟**（`at`，秒）而不是上报方的事件时钟（`ts`）：云机与
        hub 可能不同机/不同钟，拿 `ts` 当游标会让「钟快的机器」永远被过滤掉、让「钟慢的机器」
        重复上报。`at` 与 `since` 都在 hub 这一侧，**同一把钟**，而且重启后仍然是墙钟（单调
        可延续，ring 内容丢了而已）。同一次调用内两条上报拿到同一个 `at` 的概率可忽略。

        返回 `{errors: [...], cursor: <本拍最大 at（无新条目则 = since）>}`：控制台把 `cursor`
        原样回传当下一拍的 `since`，不靠自己从列表里取 max（那是第二条游标口径）。
        """
        now = self._now()
        cut = float(since or 0.0)
        with self._we_lock:
            rows = [dict(r) for r in self._worker_errors]
        out = [
            r
            for r in rows
            if now - float(r.get("at") or 0.0) <= WORKER_ERROR_TTL_SEC
            and float(r.get("at") or 0.0) > cut
        ]
        cursor = max([float(r.get("at") or 0.0) for r in out], default=cut)
        return {"errors": out, "cursor": max(cursor, cut)}
