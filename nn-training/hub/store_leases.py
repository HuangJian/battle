"""hub/store_leases.py — 租约、心跳、毒包熔断与 job 终局。

`JobStore` 的六个域混入之一（S4 第十四刀），也是最大的一簇。它守着两条互相咬合的规则：

1. **租约**（H2）：认领即下发 `lease_token`，心跳/结果回传必须携带——杜绝「任何持 token
   者都能续租/抢租约」的多 worker 竞态。`_collect_expired_locked` 是唯一的回收点：
   它收**过期**租约，也收**孤儿**租约（2026-10-01 §52：claim POST 到达即设租约、token 随
   响应一起丢 ⇒ 「hub 有主、世上无人持有 token」，peek 里隐身整整一个 TTL）。判据 =
   `_lease_state` 一把尺子（四态：无租约 / 活 / 过期 / 孤儿），push 腿豁免（见那里）。
2. **毒包熔断**（§4.1）：同一 job「认领后**零回传**」满 `FREEZE_AFTER_RECLAIMS` 次 ⇒
   冻结 + 响亮告警。判据是「零回传」而不是「失败」——报得上来的失败早有确定性通道
   （`POST /jobs/{id}/fail`），这里兑的是**未知崩溃类型**（进程被杀 / OOM 硬死）。

`_frozen` 刻意**不**复用 `fail.json`：`publish` 重发同 job_id 会清失败标记（重发即重试），
冻结若住那里，重发当场解冻。两者正交，解冻只走人工入口。

## 依赖方向

`store_leases → {common.protocol}`（向下）；跨域调用经 `self` 到 `store_scheduling`
（`_drop_commitment_locked` / `_bump_epoch_locked` / `_job_priority_locked`）与
`store_ledger`（`_job_dir` / 账本）。**不 import 任何兄弟混入**。

## 状态（`_init_leases`）

`_leases` · `_lease_owners` · `_last_heartbeat` · `_lease_workers` · `_stale_holders` ·
`_reclaims` · `_frozen`，外加 `_backup_authorized`（显式授权备份的回传放行票——它写在这里
而不是调度簇：读它的三处全在租约/结果路径上）。

归属路由（2026-09-25）与接管闸（2026-10-07）也住本簇：`_roles` / `_kinds`（归属缓存）·
`_role_lock`（缓存锁）· `hold_meta`（课程 hold 镜像，派发闸的第三层）
与两个判据源 `job_role()` / `role_blocked()`——**闸必须与租约写入在同一个临界区**：
`_claim_locked` 是租约的唯一入口，闸住那里则四条认领面（claim_next / peek+claim / 按 id
直领 / push 派发）天然同源。

## 两个对外名字（**名字是契约**）

`ClaimOutcome` 与 `FREEZE_AFTER_RECLAIMS` 随本簇搬进本模块：`HubQueue` 与
`tests/hub/test_poison_freeze.py` 都要它们，而谁都 import 不了 `hub_server`（成环）
⇒ 由 `hub_server` 反过来 import 本模块（`FREEZE_AFTER_RECLAIMS as FREEZE_AFTER_RECLAIMS`
保留 `hub.server.FREEZE_AFTER_RECLAIMS` 这个取名字的入口）。
"""

from __future__ import annotations

import json
import os
from collections import namedtuple
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from threading import Lock
from typing import Any

from common.protocol import (
    BOTH_ROLE_KINDS,
    CAP_REPLAY_CORPUS,
    CLAIM_MODE_BACKUP,
    CLAIM_MODE_EXCLUSIVE,
    CLAIM_MODES,
    CLAIM_TTL_SEC,
    FAIL_NAME,
    PRIORITY_HIGHEST,
    PROGRESS_LIVENESS_KINDS,
    PUSH_WORKER_PREFIX,
    ROLE_ONLINE,
    role_of,
)

#: `manifest.kind` 的缺省（与 `role_of` 同一兜底：旧 job 没有该字段 ⇒ 逐轮的 ppo）。
KIND_DEFAULT = "ppo"
#: BC 作业的进度判活窗（秒，★M5/Q5）——`POST /jobs/{id}/epoch` 是它**唯一**的刷新源。
#: 为什么与 `HOLD_PROGRESS_STALE_SEC` 同值却**各留一份**：两条语义不同（课程接管的判活
#: vs BC 作业的让出），调一个不该误伤另一个（plan §1.5.2-P0-1 的同一条纪律）。
BC_PROGRESS_STALE_SEC = 900.0
#: 环境变量名（现场与用例用的旋钮；与 `BCITY_HOLD_PROGRESS_STALE_SEC` 各一个）。
BC_PROGRESS_STALE_ENV = "BCITY_BC_PROGRESS_STALE_SEC"
#: 课程 hold 的判活窗（秒）——与 `hub/task_pack.py::HOLD_PROGRESS_STALE_SEC` 同值。
#: 为什么在这里**再抄一份**：本模块不得 import `task_pack`（那是调度上层，会成环），
#: 而闸的自判活必须有两个数之一。守卫用例（`test_hold_gate_matches_task_pack`）把两边钉住。
HOLD_STALE_SEC = 900.0
#: 环境变量名（与 `task_pack.HOLD_PROGRESS_STALE_SEC` 同一个旋钮；测试与现场用）。
HOLD_STALE_ENV = "BCITY_HOLD_PROGRESS_STALE_SEC"

#: `claim_outcome()` 的返回形状（新 HTTP 面的出口；`token` 为空串 = 无租约/未拿到）。
#: `status ∈ {"ok", "backup", "demoted", "held", "frozen", "stale_holder", "no_backup",
#: "landed"}`（后两个是备份腿的两种「不发」：BC 不发 / 已结算不发，2026-10-11）——worker 侧
#: 只关心「拿到了吗」+「没拿到是降级还是真轮不到」：前者丢副本、后者按 low 处理。
ClaimOutcome = namedtuple("ClaimOutcome", "ok token status reason")


@dataclass(frozen=True)
class LeaseSpec:
    """一次认领请求的全部旋钮（P0-3：`claim` / `claim_outcome` / `_claim_locked` 的唯一形状）。

    为什么收成一个对象：这组七个关键字原先在三层（队列门面 / `JobStore` 转发 / `LeaseBook`
    临界区）各自摊开一遍，而**顺序并不一致** —— `_claim_locked` 把 `mode` 放在 `ttl` 之后，
    `claim` 把它放在第 5 位 ⇒ 「抄错一格」不是笔误而是「领了别的活 / 用了别人的租约」这种
    静默事故。字段顺序沿用 `claim` 的参数顺序（`job_id` 必填，其余带缺省），`mode=None`
    仍按旧语义折叠成 `exclusive`（见 `_claim_locked` 的展开段）。
    """

    job_id: str
    ttl: float = CLAIM_TTL_SEC
    worker_id: str = ""
    avoid_stale_holder: bool = False
    mode: str | None = None
    expected_epoch: int | None = None
    role: str = ROLE_ONLINE
    capabilities: list[str] | None = None


#: 毒包熔断阈值（plan/accident.plan.md §4.1，2026-09-21）：同一 job 被**认领后零回传**满这么多次
#: ⇒ hub 冻结它并响亮告警。为什么是「零回传」而不是「失败」：worker 报得上来的失败早就有
#: 确定性通道了（`POST /jobs/{id}/fail`，§4.0/P0）；这里兑的是**未知崩溃类型**——worker 连
#: 报都报不上来（进程被杀 / OOM 硬死 / 归档层以外的死法），只能从「租约过期且无结果」的
#: 节奏里认出来。本次事故：40 次 × 5 分钟，无告警、无计数。
#:
#: 为什么不用 1：合法重试是存在的（worker 挂掉一次、换台机器接着跑）——阈值 3 给了一轮
#: 「换台机器 / 重启 worker」的自然愈合机会（认领 TTL 300s ⇒ 最多烧 ~15 分钟），又不至于
#: 把 3.5 小时的静默空转让它过去。
FREEZE_AFTER_RECLAIMS = 3

#: 孤儿租约宽限（秒，2026-10-01 §52）：**自 claim 起一次成功心跳都没有**且已静默超过它
#: ⇒ 判为孤儿，提前回池（不等 `CLAIM_TTL_SEC=300`）。为什么是 180 = `HEARTBEAT_SEC=60` × 3：
#: pull 腿的心跳线程在**下载之前**就起（`remote/job_round.run_round`），活 worker 到 180s
#: 至少心跳过 2 次，再留一拍余量。定值不做旋钮（与 `CLAIM_TTL_SEC` 同款）。
#:
#: 为什么住本模块而不是 `common/protocol.py`：这是**纯 hub 侧**的调度语义，两端共享的
#: 协议面一个字不改（云机旧码照跑）。
ORPHAN_GRACE_SEC = 180

#: 租约状态（`_lease_state` 的四态，§52）：池过滤 / 认领闸 / 观测三面共用同一把尺子。
#: `LEASE_NONE` = 无租约（池内、可领）；`LEASE_ALIVE` = 活租约（池外、闸内，可心跳/回传）；
#: 后两态 = **死租约**（回池，回收入口仍是 `_collect_expired_locked`）。
LEASE_NONE = ""
LEASE_ALIVE = "alive"
LEASE_EXPIRED = "expired"
LEASE_ORPHAN = "orphan"
#: 死租约两态（认领闸/观测面同源判定；回收时只有 `LEASE_ORPHAN` 多写一条账本事件）。
LEASE_DEAD = (LEASE_EXPIRED, LEASE_ORPHAN)


class LeaseBook:
    """租约协作者：租约表 · 归属缓存 · BC 进度 · 课程级独占（B7-P2）。

    从原 `LeaseMixin` 整簇切出：37 个方法与 14 个状态字段。锁 / 时钟 / job 目录解析由
    组合根注入**同一份**（L1/L2/L4）；两张需要与调度协作者共享的表（`_lease_workers` /
    `_last_heartbeat`）也由组合根建好、双方各持同一引用（不是副本）。认领临界区的加锁
    顺序逐字未动：`_claim_locked` 仍是唯一入口，仍在同一把 `_lock` 下。

    本类不自建新锁类型（`_role_lock` / `_progress_lock` 是原簇已有的两把旁路锁）。
    账本侧的跨簇调用经注入的 `ledger`（组合根传 `JobStore` 自身），与 P1 的 `sched`
    同一形状。
    """

    def __init__(
        self,
        *,
        lock: Lock,
        clock: Callable[[], float],
        job_dir: Callable[[str], Path],
        sched: Any,
        ledger: Any,
        lease_workers: dict[str, str],
        last_heartbeat: dict[str, float],
    ) -> None:
        #: 全 store **唯一**的那把锁（`_AuthGuard.__init__` 里建；组合根注入）
        self._lock = lock
        #: 时钟（`now_fn` 注入点；不读组合类的 `_now`）
        self._clock = clock
        #: 账本簇的目录解析（`job_kind` / `job_role` / 心跳的前置判据）
        self._job_dir = job_dir
        #: 调度协作者（认领要同时读三张优先级表并推 epoch）
        self.sched = sched
        #: 账本簇（append / read / ledger_net_state / 撤单即时闸）
        self.ledger = ledger
        #: job_id -> lease 到期时间戳（monotonic 无关；用墙钟，重启即空）
        self._leases: dict[str, float] = {}
        #: job_id -> 租约持有人 lease_token（H2；重启即丢，随租约重建）
        self._lease_owners: dict[str, str] = {}
        #: job_id -> 最近一次心跳（领取算一次）墙钟（P3b 可观测；/jobs/status 暴露）。
        #: 组合根建表并同时交给 `Scheduler`（`/ready` 刷新同一个锚）。
        self._last_heartbeat = last_heartbeat
        #: job_id -> 租约持有人的 worker 身份（v5 多课程单 hub，2026-09-18）。
        #: 与 `_lease_owners`（token，鉴权用）**分工不同**：这个只用来回答「上一份租约是
        #: 谁跑死的」，从而在超时回收时把那台 worker 排除在本次重派之外（用户口径：
        #: 超时回落队首后「改为推送其它 worker」）。无身份（旧 worker / 手写 curl）不记。
        #: 与 `Scheduler` 的 `lease_workers` 是**同一张表**（L5：两处持同一把锁的同一份事实）。
        self._lease_workers = lease_workers
        #: job_id -> 上一次租约**过期**时死掉的持有人（不避让自己时不清，避免误让）
        self._stale_holders: dict[str, str] = {}
        #: job_id -> 「认领后零回传」次数（毒包熔断的判据，见 FREEZE_AFTER_RECLAIMS）。
        #: 只在**租约过期且无结果/无失败标记**的那一刻 +1（主动 release 不算：那是 worker
        #: 自己说「这个失败我能自愈」）。volatile：hub 重启即丢——重启本身就会重发未完成
        #: job（D8），计数从头起不改变结论（再烧 N 次即再冻）。
        self._reclaims: dict[str, int] = {}
        # ---- 归属角色（2026-09-25，plan/online-offline-role-routing）----
        #: job_id -> 冻结记录（毒包熔断的**独立第二状态**）：{"reclaims", "worker", "ts",
        #: "announced"}。刻意**不**复用 `fail.json`（失败标记）：`publish_job` 重发同 job_id
        #: 会清失败标记（“重发即重试”语义，见 `claimable_job_ids` 注释）——冻结若住那里，
        #: 重发当场解冻，本次事故照烧 3.5 小时。两者正交：重发不清冻结，解冻只走人工入口。
        self._frozen: dict[str, dict] = {}
        #: 已被**显式授权备份**的 job_id ⇒ 它们的回传不吃 403（R2-3）。
        #: 为什么不是「pop 掉原租约」（本轮评审推翻的写法）：pop 后原 worker 硬死无租约
        #: 可过期 ⇒ 毒包熔断失明；job 立刻回池 ⇒ 第三/第四份可自由领取；push 腿
        #: 「hub 持租约防同一份活两处跑」的自保也会失效。标记只放行回传，不动其它语义。
        self._backup_authorized: set[str] = set()
        #: job_id -> 归属角色缓存（`manifest.role`，2026-09-25）。为什么缓存：`claim_next` /
        #: `peek` 每拍都要按角色过滤候选，而 manifest 在盘上——每拍每候选重读一次盘是白烧 IO。
        #: 失效点 = `publish`（重发覆盖 manifest ⇒ 旧归属作废；见那里的 pop）——不靠
        #: 「同一 job_id 的 role 永不变」这种假设。只缓存**读成功**的值（manifest 还没落定时不缓存）。
        #: 用独立锁：`job_role` 会被持 `_lock` 的调度临界区调到，共锁会自锁。
        self._roles: dict[str, str] = {}
        #: job_id -> 归属 kind 缓存（`manifest.kind`；★Q5 的 BC 豁免要它）。失效点与 `_roles`
        #: 同（`publish` 重发覆盖 manifest ⇒ 旧归属/旧 kind 作废）；同样只缓存**读成功**的值。
        self._kinds: dict[str, str] = {}
        #: job_id -> 语料格式缓存（`manifest.corpus_fmt`；2026-11-16，plan/replay-corpus D2/B7）。
        #: 认领闸要判「这份活是不是 replay」——manifest 在盘上，每拍每候选重读是白烧 IO。
        #: 失效点与 `_roles`/`_kinds` 同（`publish` 重发覆盖 manifest）。
        self._fmts: dict[str, str] = {}
        #: 运行时需求缓存（2026-12-07）：script job 的 `manifest.requires`（torch/paddle）。
        self._requires: dict[str, tuple[str, ...]] = {}
        self._role_lock = Lock()
        #: ★M5：`job_id -> 最近一次进度信号（`POST /jobs/{id}/epoch`）时刻`。
        #: 为什么 BC 要一条**独立于心跳**的活性信号：bc 作业是小时级长跑，心跳只证明
        #: 「进程还活着」，不证明「还在推进」；而「领 BC 算 drain、卡死的 bc 不许把
        #: 整台自主盘钉住」都挂在推进上（只认进度是 hold 面已经立过的同一条纪律）。
        self._last_progress: dict[str, float] = {}
        self._progress_lock = Lock()
        # ---- 接管闸（2026-10-07，★M1b / Q5）----
        #: 本课程当前的 **hold 镜像**（`{}` = 没人接管）。形状：
        #: `{"worker_id": w, "last_progress_at": t}`——由 `HubQueue::_sync_hold` 同步
        #: （它是唯一知道 hold 住哪一层的层）。活性**自判**（时间戳 vs 窗）：闸不能依赖
        #: 「推的人刚刚才推过」——hub 重启、长时间不派发都会让镜像陈旧，而那正是假活现场。
        self.hold_meta: dict[str, Any] = {}

    def forget_job(self, job_id: str) -> None:
        """重发覆盖 manifest ⇒ 作废归属 / kind / 进度缓存（`publish` 的唯一失效入口）。

        锁序与旧 `publish` 内联写法逐字相同：先把 `_roles`/`_kinds` 在同一把
        `_role_lock` 下摘掉，再摘进度锚（后者原实现**不**持 `_progress_lock`，保持一致）。
        """
        with self._role_lock:
            self._roles.pop(job_id, None)
            self._kinds.pop(job_id, None)
            self._fmts.pop(job_id, None)  # 同理由：新的 manifest 可能换了 corpus_fmt
            self._requires.pop(job_id, None)
        self._last_progress.pop(job_id, None)

    def clear_backup(self, job_id: str) -> None:
        """撤销备份回传授权（胜负已分时由结果落位调用）。"""
        self._backup_authorized.discard(job_id)

    def is_frozen(self, job_id: str) -> bool:
        """该 job 是否处于毒包熔断（纯读、不加锁；与旧池过滤里的直接读同口径）。"""
        return job_id in self._frozen

    def lease_holder(self, job_id: str) -> str:
        """租约持有人身份（纯读、**不**回收；与 `lease_worker()` 的区别见那里）。"""
        return self._lease_workers.get(job_id, "")

    def active_lease_ids(self, now: float) -> list[str]:
        """持有**活**租约的 job_id（纯读；调用方自带时刻，供发现面一次性判定）。"""
        return [jid for jid in self._leases if self._lease_held(jid, now)]

    def role_blocked(self, job_id: str, role: str) -> str:
        """这份活能不能交给 `role`；`""` = 可以，否则是拒因。

        **所有派发闸的唯一判据源**（2026-09-25，2026-10-07 扩）：派发面（`claim_next` /
        `peek_jobs` / push）用它**过滤候选**，临界区（`_claim_locked`）用它**拒绝**——同一
        份判据两个方向，不会出现「peek 说能领、claim 说不能」这类两套尺子。

        为什么闸都住这里（而不住各自的调用点）：push 腿（`Hub.claim`）**不经过**
        `claim_job`，按 id 直领（`POST /jobs/{id}/claim`）也不经过 `claim_next`——闸写在
        调用点必然漏一条（F5 就是这么来的）。

        ★M1b / Q5：**分支顺序定死**（别调换，「调换」就是把两条语义接错）：

          ① `kind ∈ BOTH_ROLE_KINDS`（bc / script）⇒ **只豁免角色闸**（两种 worker 都能领）；
             「领后独占 / drain」住在租约面与 hub 层的跨课程腿上，不住这里）；
          ② `job_role != role` ⇒ `"role"`（归属不符）。
          ③ **课程 hold 闸所有 kind 都吃** ⇒ `"held:<worker>"`（有人接管这门课时，
             这份活谁都别碰——包括接管者自己：它此刻在跑离线段）。

        ★M5 的第四条腿（drain 互斥）**不住这里**：它要「本 worker 在别的课上持 hold 吗」的
        全视图，而本混入只看得见自己这门课（同一门课那一半已被 ③ 吃掉）⇒ 判据住 hub 层
        （`queue_claims.role_blocked` 的 `_drain_blocked`，三个拉活面共用那里）。

        为什么 hold 闸排最后：拒因文案要**尽量具体**——一台在线盘在接管期间被拒，
        `"held:cloud-1"` 当场回答了「为什么」，比一句笼统的 "busy" 有用。

        ★M1c：旧的 `parked`（旧「离线模式」闸，`_sync_parked` 推的那一位）已删。它守的
        「人切了离线、云机还没接手」那个窗口如今是**有意协作**的一段：包还没到 = 没有独占
        （Q1「无包不建 hold」），在线的未认领 job 照跑——这正是本重构要拆掉的旧耦合。
        """
        if self.job_kind(job_id) not in BOTH_ROLE_KINDS and self.job_role(job_id) != role:
            return "role"
        return self.hold_blocked()

    def hold_blocked(self) -> str:
        """本课程若正被接管 ⇒ `"held:<worker>"`，否则 `""`。**活性自判**（见 `hold_meta`）。

        零进度算 **stale**（与 `task_pack.hold_state` 同一把尺子）：一个刚建立却从未打过
        进度的 hold 只有在 `HOLD_STALE_SEC` 内算活——而 claim 本身就已经写了第一个进度锚，
        所以真实场景里不会出现「刚建的 hold 被当场判死」。
        """
        meta = self.hold_meta or {}
        if not meta:
            return ""
        worker = str(meta.get("worker_id") or "")
        last = float(meta.get("last_progress_at") or 0.0)
        if worker and last > 0.0 and (self._clock() - last) <= self._hold_stale_sec():
            return f"held:{worker}"
        return ""

    def _hold_stale_sec(self) -> float:
        """判活窗（env 可覆写，与 `task_pack.hold_progress_stale_sec()` 同一口径）。"""
        raw = os.environ.get(HOLD_STALE_ENV, "")
        if raw:
            try:
                v = float(raw)
                if v > 0.0:
                    return v
            except ValueError:
                pass
        return HOLD_STALE_SEC

    # ---- BC 进度租约（★M5 / Q5）----
    def note_job_progress(self, job_id: str, at: float | None = None) -> None:
        """打一个**进度锚**（`POST /jobs/{id}/epoch` 的唯一落点）。

        为什么住 store 而不是 handler 里贴一行：这是 BC 活性判据（`_lease_state` 的 bc 分支 /
        `bc_drain_of` / 让出回收）的**唯一写入点**——第二个写点出现时，「心跳能不能续命」
        这类问题就会有两份答案（本仓第四次同一教训：判据与写入各住一处必漂）。
        """
        now = self._clock() if at is None else float(at)
        with self._progress_lock:
            self._last_progress[job_id] = now
        # ★2026-11-28：把**同一个** `now` 交给锁（不再让锁自己再读一次钟）。
        # 两处锚差一次 `_clock()` + 一次落盘 IO，满载下能拉开毫秒级：租约先过期、锁后过期
        # ⇒ `e2e/test_hold_e2e` 的「超窗后换人重领」偶发被 `bc_exclusive` 拒（2026-11-28 门禁）。
        #
        # ★2026-12-07：课程级独占锁**只属于进度锚定的 kind**（PROGRESS_LIVENESS_KINDS = bc）。
        # 认领本身就会走 `note_job_progress`，所以这里不设闸的话，一份 script 的认领照样会
        # 写出一把「课程级 BC 独占」锁——它没有课程键，等于凭空占住一门课（评审 P0 的同一根）。
        if self.job_kind(job_id) in PROGRESS_LIVENESS_KINDS:
            self._bc_lock_touch(job_id, at=now)  # 课程级独占窗跟随 epoch 进度续命（落盘）

    def job_progress_at(self, job_id: str) -> float:
        """最近一次进度锚（`epoch`）时刻；从未有过 ⇒ `0.0`（哨兵：`>` 才是真值）。"""
        with self._progress_lock:
            return float(self._last_progress.get(job_id, 0.0))

    def _bc_progress_stale_sec(self) -> float:
        """BC 让出窗（env 可覆写；默认 `BC_PROGRESS_STALE_SEC=900s`）。"""
        raw = os.environ.get(BC_PROGRESS_STALE_ENV, "")
        if raw:
            try:
                v = float(raw)
                if v > 0.0:
                    return v
            except ValueError:
                pass
        return BC_PROGRESS_STALE_SEC

    def bc_drain_of(self, worker_id: str) -> str:
        """本 worker 正「drain」的 BC 作业 job_id；无 ⇒ `""`（★M5/Q5 的判据源）。

        drain = **还在推进的 BC 作业**，三条合取：
          · `kind ∈ PROGRESS_LIVENESS_KINDS`（只有进度锚定的 kind 才谈得上 drain——
            `script` 虽然同样双角色，但它有心跳、不写课程锁，不参与 drain）；
          · 租约活（`_lease_state`，与池 / 认领闸同一把尺子）且持有人是它；
          · 进度新鲜（`job_progress_at` 在窗内）——**心跳不算**：一个卡死的 bc 不许把
            整台自主盘永久钉在 drain 上（与 hold 面同一条纪律）。

        用途：`queue_claims.worker_bc_drain`（课程接管闸的另一半）与观测。纯读、无副作用。
        """
        wid = str(worker_id or "").strip()
        if not wid:
            return ""
        now = self._clock()
        for jid in list(self._leases):
            if self.job_kind(jid) not in PROGRESS_LIVENESS_KINDS:
                continue
            if self._lease_workers.get(jid, "") != wid:
                continue
            if self._lease_state(jid, now) != LEASE_ALIVE:
                continue
            prog = self.job_progress_at(jid)
            if prog > 0.0 and now - prog <= self._bc_progress_stale_sec():
                return jid
        return ""

    # ---- BC **课程级**独占锁（2026-11-12 用户口径：hub/trainer 重启也不丢）----
    def _bc_lock_path(self) -> Path:
        # 课程目录 = job 根的父级（`JobStore` 每课程一份）→ 同课所有 job 共用一个锁文件。
        return Path(self._job_dir("_probe_")).parent / "bc-exclusive.json"

    def bc_exclusive_owner(self) -> tuple[str, str]:
        """课程当前 BC 独占者 `(worker, job_id)`；无/已超窗 ⇒ `("", "")`。

        判据与租约同一把尺子（**进度窗**；BC 腿没有心跳），记录**落盘** ⇒ hub 重启后
        照样挡住别的 worker；trainer 重启换了 job_id 也挡（一门课同时只有一个 BC 跑者）。
        返回 `("", job_id)` = 有锁但持有者未知（epoch 在重启后重建的），调用方**仍须挡**。
        """
        try:
            rec = json.loads(self._bc_lock_path().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return "", ""
        if not isinstance(rec, dict):
            return "", ""
        prog = float(rec.get("progress_at") or 0.0)
        claimed = float(rec.get("claimed_at") or 0.0)
        anchor = prog if prog > 0.0 else claimed
        if anchor <= 0.0 or self._clock() - anchor > self._bc_progress_stale_sec():
            return "", ""
        return str(rec.get("worker_id") or ""), str(rec.get("job_id") or "")

    def _bc_lock_write(self, job_id: str, worker_id: str) -> None:
        now = self._clock()
        rec = {"job_id": job_id, "worker_id": worker_id, "claimed_at": now, "progress_at": now}
        p = self._bc_lock_path()
        try:
            p.parent.mkdir(parents=True, exist_ok=True)
            tmp = p.with_suffix(".tmp")
            tmp.write_text(json.dumps(rec, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, p)
        except OSError:
            pass

    def _bc_lock_touch(self, job_id: str, at: float | None = None) -> None:
        """epoch 进度续独占窗；**锁文件缺失（旧代码认领 / 重启前认领）时按进度重建**。

        `at`：锚时刻。调用方（`note_job_progress`）与内存进度锚**共用**同一个读数 ——
        否则两个判据（租约死活 / 课程独占）会在同一窗的边界上错开一次钟。

        2026-11-12 二次报障：锁是认领时写的；若认领发生在部署/重启之前，盘上根本没有锁，
        重启后内存租约又全丢 ⇒ 另一台云机立刻领走同一份课。epoch 是持续存在的进度事实，
        所以收到 epoch 就补一份「持有者未知（`""`）」的锁——窗内**谁也不能领**。

        · 记录就是本 job ⇒ 只推进 `progress_at`（保留原认领者/认领时刻）；
        · 记录缺失/损坏/属于已超窗的旧 job ⇒ 用本 job 重建；
        · 记录属于**另一个仍新鲜**的 job ⇒ 不动（僵尸 epoch 不该抢走现行锁）。
        """
        now = self._clock() if at is None else float(at)
        p = self._bc_lock_path()
        try:
            rec = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            rec = {}
        if not isinstance(rec, dict):
            rec = {}
        held = str(rec.get("job_id") or "")
        if held == job_id:
            rec["progress_at"] = now
        elif held:
            prog = float(rec.get("progress_at") or 0.0)
            if prog > 0.0 and now - prog <= self._bc_progress_stale_sec():
                return
            rec = {"job_id": job_id, "worker_id": "", "claimed_at": now, "progress_at": now}
        else:
            rec = {"job_id": job_id, "worker_id": "", "claimed_at": now, "progress_at": now}
        try:
            tmp = p.with_suffix(".tmp")
            tmp.write_text(json.dumps(rec, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, p)
        except OSError:
            pass

    def _bc_lock_clear(self, job_id: str) -> None:
        p = self._bc_lock_path()
        try:
            rec = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if isinstance(rec, dict) and str(rec.get("job_id") or "") == job_id:
            try:
                p.unlink()
            except OSError:
                pass

    def release_bc_exclusive(self) -> dict:
        """人工解除课程级 BC 独占（dashboard 按钮）：删锁文件并返回原持有者。

        与 `_bc_lock_clear(job_id)` 的差别：**不要求**知道/匹配 job_id，也不看新鲜度
        ——操作员点按钮的意思就是「现在放行」，陈旧锁一并清（幂等；无锁 ⇒ cleared False）。
        """
        p = self._bc_lock_path()
        existed = p.exists()
        rec: dict = {}
        try:
            loaded = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                rec = loaded
        except (OSError, ValueError):
            pass
        try:
            p.unlink()
        except OSError:
            pass
        return {
            "cleared": existed,
            "worker_id": str(rec.get("worker_id") or ""),
            "job_id": str(rec.get("job_id") or ""),
        }

    def job_kind(self, job_id: str) -> str:
        """job 的**kind**（`manifest.kind`；读不到 ⇒ `"ppo"`，与 `role_of` 同一兜底）。

        缓存与失效同 `job_role`（`publish` 重发时 pop）——每一次派发判定都要问它（Q5 的
        ① 在闸的最前面），而 manifest 在盘上，不缓存就是每拍每候选一次读盘。
        """
        with self._role_lock:
            cached = self._kinds.get(job_id)
        if cached is not None:
            return cached
        try:
            man = json.loads((self._job_dir(job_id) / "manifest.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return KIND_DEFAULT
        if not isinstance(man, dict):
            return KIND_DEFAULT
        kind = str(man.get("kind") or KIND_DEFAULT)
        with self._role_lock:
            self._kinds[job_id] = kind
        return kind

    def job_requires(self, job_id: str) -> tuple[str, ...]:
        """script job 的运行时需求（`manifest.requires`；读不到/旧 job ⇒ 空 = 谁都能领）。"""
        with self._role_lock:
            cached = self._requires.get(job_id)
        if cached is not None:
            return cached
        try:
            man = json.loads((self._job_dir(job_id) / "manifest.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return ()
        req = man.get("requires") if isinstance(man, dict) else None
        out = tuple(str(x) for x in req) if isinstance(req, list) else ()
        with self._role_lock:
            self._requires[job_id] = out
        return out

    def job_corpus_fmt(self, job_id: str) -> str:
        """job 的语料格式（`manifest.corpus_fmt`；读不到/旧 job ⇒ `"full"`）。

        与 `job_kind`/`job_role` 同款的缓存与兜底：这是 claim 闸的输入，每拍每候选都要读；
        缺省 full 保证旧 job 与旧 hub 行为逐字节不变。
        """
        with self._role_lock:
            cached = self._fmts.get(job_id)
        if cached is not None:
            return cached
        try:
            man = json.loads((self._job_dir(job_id) / "manifest.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return "full"
        if not isinstance(man, dict):
            return "full"
        fmt = str(man.get("corpus_fmt") or "full")
        with self._role_lock:
            self._fmts[job_id] = fmt
        return fmt

    def job_role(self, job_id: str) -> str:
        """job 的**归属角色**（`manifest.role`；旧 job 按 `kind` 兜底；读不到 ⇒ online）。

        为什么读不到就归 online：这个函数的返回值会参与「你能不能领这份活」的判断。
        归 online 的后果是「少一个人能领离线活」（看得见：队列不降），归 offline 的后果是
        「一个能跑的活没人领、且看起来一切正常」（看不见）——两者不对称，所以倒向后者。
        """
        with self._role_lock:
            cached = self._roles.get(job_id)
        if cached is not None:
            return cached
        try:
            man = json.loads((self._job_dir(job_id) / "manifest.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return ROLE_ONLINE
        if not isinstance(man, dict):
            return ROLE_ONLINE
        role = role_of(man)
        with self._role_lock:
            self._roles[job_id] = role
        return role

    # ---- 租约（P3b 独占加超时：领取即设租约，心跳续租，过期回池） ----
    def claim(self, spec: LeaseSpec) -> str | None:
        """领取（独占 = 设租约 + owner + last_heartbeat 三件套**同时置**）。

        B3 必杀细节：只写 `_leases` 不写 `_lease_owners` 会导致 heartbeat 恒 False，
        300s 后长 job 被重广播——故领取必须走本函数，不许手写 `_leases[jid] = ...`。
        活租约在持 → 返回 None（调用方跳过本 jid，不是阻塞等）。

        `mode`（2026-09-22，R1-1）：
          * `"exclusive"` = 正常独占（设租约 + 写 `_claimed` + `epoch += 1`）；
          * `"backup"` = **备份副本**：不设租约、返回空 token，胜负由 `store_result`
            首写锁定决定。⚠ 它**不动**原持有者的租约（R2-3），只置 `_backup_authorized`
            让备份的回传**不吃 403**——否则 `ProtocolError` ⇒ `report_job_failure` ⇒
            训练停腿（这个坑本文件的旧注释里已写过一次：一个赢家把输家炸成事故）。

        `expected_epoch`（§2.3 highest 唯一性闸）：版本不匹配**不是错误**，是「有人比我快」
        的正常信号；本函数在**同一个临界区**内重新判定该 job 的优先级，仍为最高才放行。
        要区分「降级」与「领不到」用 `claim_outcome()`（同一出口，两个返回形状）。

        `spec`（2026-11-21，P0-3）：认领旋钮的唯一形状 —— `claim` / `claim_outcome` /
        `_claim_locked` 与队列层的同名转发都只收它（旧签名的顺序在层间不一致）。
        """
        ok, token, _why = self._claim_locked(spec)
        return token if ok else None

    def claim_outcome(self, spec: LeaseSpec) -> ClaimOutcome:
        """带原因的领取（新 HTTP 面的唯一入口）：区分「降级」与「领不到」。

        为什么不给 `claim()` 换返回类型：`str | None` 被既有调用方（`claim_next`、push
        派发、多份用例）依赖；而「降级 → 按 low 处理」只有新 worker 需要。两者共用同一个
        `_claim_locked` ⇒ 不会出现「两处各自校验 epoch」的第二个事实源（§3.1 末段）。
        """
        ok, token, why = self._claim_locked(spec)
        if ok:
            mode = spec.mode or CLAIM_MODE_EXCLUSIVE
            status = "backup" if mode == CLAIM_MODE_BACKUP else "ok"
            return ClaimOutcome(True, token, status, why)
        return ClaimOutcome(False, "", why, why)

    def _lease_state(self, job_id: str, now: float) -> str:
        """租约状态的**唯一判据**（池过滤 / 认领闸 / 观测三面共用同一把尺子，§52）。

        返回 `LEASE_NONE` / `LEASE_ALIVE` / `LEASE_EXPIRED` / `LEASE_ORPHAN` 四态之一。

        孤儿 = 自 claim 起**一次成功心跳都没有**（`_last_heartbeat` 不晚于 claim 时刻）
        且已静默超过 `ORPHAN_GRACE_SEC`。为什么只认心跳这一个信号：store 里唯一会写租约
        活动的就是 `heartbeat()`（`/start` 只打 `computing_at`、`/ready` 只 `set_ready`、
        `/result` 只做 token 校验，hub **看不到**下载进度）——把判据挂在别处，就得给四个
        端点各加一个写点（新面、必漂）。

        **push 腿豁免**：持有人身份带 `PUSH_WORKER_PREFIX` 的租约是 hub 进程内的派发器
        代持的，它只在 `_await_result` 里续租（上传段零心跳）⇒ 判它孤儿会误杀正在收包的
        推送（症状 = 同一份活两处跑 + 回传 403 丢结果）。它的治理交回 `--push-timeout-sec`。
        留空 worker_id 的**手工认领不豁免**：它同样不可能有心跳。

        纯读、无副作用、不加锁（与 `claimable_job_ids` 的既有读法一致）：调它的四处（池
        过滤 / 认领闸 / `lease_worker` / `inflight`）本就允许「谁先看谁回收」。
        """
        exp = self._leases.get(job_id)
        if exp is None:
            return LEASE_NONE  # 无租约（含 backup 副本：它只写 _last_heartbeat，从不写 _leases）
        if self.job_kind(job_id) in PROGRESS_LIVENESS_KINDS:
            # ★M5（Q5）：bc 判活**只认进度**（`POST /jobs/{id}/epoch`）——心跳（60s）只说明
            # 进程还在，不说明在推进，而 drain 闸与让出回收都挂在推进上。进度静默超窗 ⇒
            # 孤儿（= 让出）：与过期**同路回收**（stale 记录 + 毒包计数 + 账本事件），
            # 下一个 worker 顶上。代价（有意，plan §3-M5）：原 holder 可能仍在跑——最坏这份
            # BC 被别人重跑一遍，有界（它自己的回传还是会被首写锁定挡掉）。
            #
            # ★2026-12-07：这里换成 `PROGRESS_LIVENESS_KINDS`（= 只有 bc）。`script` 曾经
            # 因为「也在 BOTH_ROLE_KINDS 里」混进这条分支，而一次性脚本全程不发 epoch ⇒
            # 认领满 900s 就被判孤儿、被第二台节点重领重跑。它现在走下面的 TTL + 心跳档
            # （执行器 `remote/script_job.py` 按 `BEAT_SEC` 打心跳）。
            #
            # ★2026-11-12（用户报障）：**进度闸排在 TTL 之前**。BC 腿从不发心跳
            # （`remote/worker.py` 的 bc 分叉早退，没有 `job_round` 的心跳线程）⇒ 只靠
            # 每 epoch 的进度锚续命；而旧顺序先看 `CLAIM_TTL_SEC=300s`，一门还在正常
            # 回传权重的 BC 课认领满 5 分钟就回池，被第二台云机重领（双跑白烧 GPU）。
            # 锚缺省回落到 claim 时刻：判据不全时宁可保守继续独占到窗口结束。
            prog = self.job_progress_at(job_id)
            if prog <= 0.0:
                prog = float((self.sched._claimed.get(job_id) or {}).get("at") or 0.0)
            if prog <= 0.0 or now - prog > self._bc_progress_stale_sec():
                return LEASE_ORPHAN
            return LEASE_ALIVE
        if exp <= now:
            return LEASE_EXPIRED
        if self._lease_workers.get(job_id, "").startswith(PUSH_WORKER_PREFIX):
            return LEASE_ALIVE  # push 派发器代持：豁免（见 docstring）
        at = (self.sched._claimed.get(job_id) or {}).get("at")
        if at is None:
            return LEASE_ALIVE  # 判据不全（不该发生）⇒ 保守：不当孤儿
        at = float(at)
        if at >= now - ORPHAN_GRACE_SEC:
            return LEASE_ALIVE  # 宽限内
        return LEASE_ALIVE if float(self._last_heartbeat.get(job_id, 0.0)) > at else LEASE_ORPHAN

    def lease_state(self, job_id: str, now: float | None = None) -> str:
        """租约状态的**公开读数**（四态；`now=None` ⇒ 本 store 时钟）。

        纯读、不回收 —— 会回收的是 `lease_worker()` / `reap_dead_leases()`。诊断与用例
        要的是「按这把尺子它算哪一档」，不该直接调私有判据。
        """
        return self._lease_state(job_id, self._clock() if now is None else float(now))

    def _lease_held(self, job_id: str, now: float) -> bool:
        """`_lease_state` 的布尔视图：这份 job 现在被**活租约**挡着吗（池的判据）。

        单独给一个布尔入口的理由是 **混入之间不许互相 import**：`store_ledger` 的池过滤
        需要这个答案，却拿不到 `LEASE_ALIVE` 常量（它只 import `common.protocol`）——
        比字面量更稳：判据还是 `_lease_state` 一处。
        """
        return self._lease_state(job_id, now) == LEASE_ALIVE

    def _claim_locked(self, spec: LeaseSpec) -> tuple[bool, str, str]:
        """claim 的**唯一**临界区（返回 `(ok, token, 原因)`）。

        ★ 别在别处手写租约写入：B3 的坑（只写 `_leases` 不写 `_lease_owners` ⇒ heartbeat
        恒 False ⇒ 长 job 300s 后被重派）就靠「唯一入口」防住。
        """
        import secrets

        # 旧签名是 9 个同名关键字参数；这里一次性展开，函数体逐字不动（零行为变化）。
        job_id = spec.job_id
        ttl = spec.ttl
        worker_id = spec.worker_id
        avoid_stale_holder = spec.avoid_stale_holder
        mode = spec.mode or CLAIM_MODE_EXCLUSIVE
        expected_epoch = spec.expected_epoch
        role = spec.role
        capabilities = spec.capabilities

        if mode not in CLAIM_MODES:
            # 纵深防御：队列层 handler 已按白名单拒收，但 store 才是**唯一**的租约写入
            # 入口（B3：手写租约的坑靠入口唯一性防住）——一个写错的模式在这里被
            # 当成独占静默放行，就是「以为在做备份、其实是独占」，必须响亮拒。
            return False, "", "bad_mode"
        with self._lock:
            if job_id in self._frozen:
                # ★ 熔断（§4.1）：任何入口都不再下发（含备份副本）。
                return False, "", "frozen"
            if job_id in self.ledger._cancelled:
                # ★ 撤单（plan/switch-mode-drops-jobs）：切模式时被作废的 job——**进程内即时闸**，
                # 挡「worker 拿着作废前 peek 到的 jid 来 claim」这个秒级窗口。真闸在账本
                # （`claimable_job_ids` 把 job_cancelled 排除）。
                # ★ 2026-10-05（六轮 F1）：即时闸必须**按账本净态对账**——生产 republish 走
                # 磁盘 IPC（`remote.hub_client.publish_job` 无条件追加 `job_pending`），hub
                # 收不到「复活」信号；只靠本 set 会得到「账本 pending（peek 可见）∧ claim 永远
                # cancelled」的撒谎形状。净态为 pending ⇒ discard 放行；completed/cancelled ⇒ 照旧拒。
                if self.ledger.ledger_net_state(job_id) != "job_pending":
                    return False, "", "cancelled"
                self.ledger._cancelled.discard(job_id)
            blocked = self.role_blocked(job_id, role)
            if blocked:
                # ★ 归属/停摆闸（2026-09-25，plan/online-offline-role-routing §2.2）：租约
                # 写入的**唯一**入口就在本函数（B3 的入口唯一性契约），所以全部认领面
                # （claim_next / peek+claim / 按 id 直领 / push 派发）天然同源——**别**在
                # 各自的调用点再各判一次，那又是两套会漂的判据（push 腿根本不经过
                # `claim_job`，就是这条的必要性所在）。
                return False, "", blocked
            # 语料能力闸（2026-11-16，plan/replay-corpus.plan.md D2/B7）：replay job 只发给
            # 声明了 `replay_corpus` 的 claimer。旧 worker 不发该键 ⇒ 这里 fail-closed——
            # 否则旧 worker 会拿到只有 replay 的 payload、把 0 个 shard 当 0 样本训练。
            # 位置在归属闸之后、租约判定之前：不消耗租约、不改 epoch。
            if self.job_corpus_fmt(job_id) == "replay" and CAP_REPLAY_CORPUS not in set(
                capabilities or ()
            ):
                return False, "", "no_replay_corpus"
            # 运行时能力闸（2026-12-07）：script 的 `requires`（torch/paddle）必须被
            # claimer 自报的能力覆盖——否则 torch 脚本会被纯 Paddle 机领走、`import torch`
            # 当场炸。旧 job 没有 requires ⇒ 空，行为不变。
            requires = self.job_requires(job_id)
            if requires:
                missing = [r for r in requires if r not in set(capabilities or ())]
                if missing:
                    return False, "", f"missing_runtime:{','.join(missing)}"
            now = self._clock()
            if mode == CLAIM_MODE_BACKUP:
                if self.job_kind(job_id) in BOTH_ROLE_KINDS:
                    # ★M5（需求 7）：双角色 kind（bc / script）**不发备份副本**——它们都
                    # 「领取后独占」：bc 的备份那份不会有 epoch（进度只从开辟的那一份来），
                    # 一次性脚本的备份就是同一份活白跑第二遍。发出去只多一个影子跑者。
                    return False, "", "no_backup"
                if self.sched._facts_locked(job_id)["landed"]:
                    # ★ 已结算（`result/` 或 `fail.json` 在盘）⇒ **不发备份副本**（2026-10-11）。
                    # 为什么这条闸必须住 claim：派发器的自有账本读数已由 `_snapshot()` 收敛成
                    # **一份**（自洽了），但 store 侧的事实（别人的活跑没跑完、结算没结算）
                    # 根本无法被它快照——授权只有在这里（唯一临界区）才是权威的：决策时读到
                    # 「值得开备份」与真正授权之间，主副本可能刚好落地。代价不是免费的：那份
                    # 副本回传必吃 409，而它**会真的从头算一遍**（白烧一轮 GPU；满载下就是
                    # e2e「pushed == 3」那条 flake）。
                    # 判据复用 `_facts_locked` 的 `landed`（与 `claimable_job_ids` /
                    # `_unfinished_pending` 的同一条式子：首写已分胜负 ∨ 节点已报确定性失败）
                    # ——别在这里另写一遍筛子。
                    return False, "", "landed"
                # 备份副本：不设租约、不动原租约（R2-3），只授权「你的回传不吃 403」。
                self._backup_authorized.add(job_id)
                self._last_heartbeat[job_id] = now  # 仅供观测（谁在跑）
                return True, "", "backup"
            if self.job_kind(job_id) in PROGRESS_LIVENESS_KINDS:
                # ★2026-11-12（二次报障）：课程级 BC 独占是「窗内谁也不行」——worker 名是
                # `kaggle-t` 这类**按环境**的标签（两台同环境云机同名），把「worker_id 相等」
                # 当原机重领会把第二台放进来（同名 ⇒ 闸形同虚设）。原机正在跑时本就不需要
                # 重领；它若真重启，等窗口结束即可。持有者未知（`""`，epoch 重建的锁）同样挡。
                # 闸放在 backup 分支**之后**：bc 的备份拒因必须是 `no_backup`（语义优先）。
                # 判据是 `PROGRESS_LIVENESS_KINDS`（不是 BOTH_ROLE_KINDS）：课程锁只属于 BC，
                # script 没有课程，它进这条分支会凭空占住别人的课（2026-12-07 评审 P0）。
                held_owner, held_jid = self.bc_exclusive_owner()
                if held_owner or held_jid:
                    return False, "", f"bc_exclusive:{held_owner or '?'}"
            state = self._lease_state(job_id, now)
            recovering = state in LEASE_DEAD
            if recovering:
                # 过期 ∨ 孤儿（§52）：回收并记下「谁跑死的」——下一个 worker 该顶上（而不是
                # 让它自领自己跑死的活，那只是把同一个故障重演一遍）。判据与池过滤同源：
                # 少了这一处，孤儿就是「池里看得见、claim 说 held」（比隐身更难查）。
                self._collect_expired_locked(job_id, orphan=state == LEASE_ORPHAN)
                if self._frozen.get(job_id):
                    return False, "", "frozen"  # ★ 刚达阈（或已冻结）
            if not recovering and job_id in self.sched._claimed:
                # ★ highest 唯一性闸（R1-5）：同一份 job 只能有一个「承诺在跑」的人。
                # 这一条才是「N 个 worker 同拍问询全拿 highest」的真正闸门——epoch 只是
                # 提醒「调度面变过」，不匹配本身不等于有人抢了**这一份**。
                if expected_epoch is not None and int(expected_epoch) != self.sched._epoch:
                    return False, "", "demoted"
                return False, "", "held"
            # 调度面在问询之后变过 ⇒ **在该 job 上重新判一次**（§2.3 ③）：仍是最高才放行。
            if (
                expected_epoch is not None
                and int(expected_epoch) != self.sched._epoch
                and self.sched._job_priority_locked(job_id, exclude_worker=worker_id)
                != PRIORITY_HIGHEST
            ):
                return False, "", "demoted"
            # 避让：上一份**过期死掉**的租约若就是这个请求者跑的，本次不给他（让别的
            # worker 顶上）。身份比对只能在这里做——上面刚完成租约回收，stale 记录此刻
            # 才是最新的；在队列层先判会恒为空（2026-09-18 实测）。
            if (
                avoid_stale_holder
                and worker_id
                and self._stale_holders.get(job_id, "") == worker_id
            ):
                return False, "", "stale_holder"
            token = secrets.token_hex(16)
            self._leases[job_id] = now + ttl
            self._lease_owners[job_id] = token
            self.sched._claimed[job_id] = {"worker": worker_id, "at": now}
            if worker_id:
                self._lease_workers[job_id] = worker_id
                self._stale_holders.pop(job_id, None)  # 有人接手了 ⇒ 避让记录使命结束
            self._last_heartbeat[job_id] = now
            self.note_job_progress(job_id, now)  # ★M5：领取即第一个进度锚（同 hold 口径）
            if self.job_kind(job_id) in PROGRESS_LIVENESS_KINDS:
                # 课程级独占落盘（重启不丢）。只对进度锚定的 kind 写：script 没有课程键，
                # 写进去等于让一次性脚本占住某门课的 BC 独占窗（2026-12-07 评审 P0）。
                self._bc_lock_write(job_id, worker_id)
            self.sched._bump_epoch_locked()
            return True, token, "ok"

    def abandon_job(self, job_id: str, worker_id: str = "") -> bool:
        """`POST /jobs/{id}/abandon`：合法放弃（R1-3）。

        = **release 租约** + 清 claimed/computing/ready 可见性 + **零 reclaim**。
        为什么必须同时 release：job 在 `CLAIM_TTL_SEC=300` 内会被 `claimable_job_ids`
        按「活租约」挡在池外，而租约自然过期又会走 `_collect_expired_locked` ⇒
        `_reclaims+1` ⇒ 三度达 `FREEZE_AFTER_RECLAIMS` 被冻成毒包（合法放弃被读成
        「认领后零回传」）。幂等：没租约/已清过 → 照样返回 True。
        """
        with self._lock:
            self._leases.pop(job_id, None)
            self._lease_owners.pop(job_id, None)
            self._lease_workers.pop(job_id, None)
            self._last_heartbeat.pop(job_id, None)
            self._last_progress.pop(job_id, None)  # ★M5：放弃 ⇒ 进度锚一并清（不留死读数）
            self._bc_lock_clear(job_id)
            self._stale_holders.pop(job_id, None)  # 主动放弃 ≠ 跑死，不该触发避让
            self.sched._drop_commitment_locked(job_id)
            return True

    def _collect_expired_locked(self, job_id: str, *, orphan: bool = False) -> str:
        """回收死租约（调用方**必须持锁**）：转 stale 记录 + **毒包计数 +1**。

        `orphan=True`（§52）= 判据来自 `_lease_state` 的 `LEASE_ORPHAN`：回收动作与过期
        **完全同路**（同一个 stale 记录 + 同一份毒包计数），只多写一条账本事件
        `lease-orphan-reaped`——它是「队列诚实」这句话的凭据（控制台读账本尾窗口即见）。

        为什么计数住这里而不是 `claim()` 里贴一段：**回收实现只此一处**（`_claim_locked`
        的 `recovering` 分支 / 观测面的 `lease_worker` / 周期清扫 `reap_dead_leases` 都调它），
        谁先看到谁就回收；而判据
        （`_lease_state`）是纯读、四个读面共用。早先只在 `claim` 里贴的写法会被
        `/admin/queue` 的轮询（`lease_worker`，控制台每秒都在调）抢在前面——计数恒为 0，
        熔断永远不触发（这就是「判据要有唯一入口」在本仓的第三次同一教训）。

        「零回传」只在**结果未落盘且失败标记不在**时计数——已结算的 job 不算毒包。
        """
        now = self._clock()
        # 静默读数（**先读后清**：`_drop_commitment_locked` 会把 `_claimed` 一起撕掉）
        at = (self.sched._claimed.get(job_id) or {}).get("at")
        silent_sec = round(now - float(at)) if at is not None else 0
        dead = self._lease_workers.get(job_id, "")
        self._leases.pop(job_id, None)
        self._lease_owners.pop(job_id, None)
        self._lease_workers.pop(job_id, None)
        self._last_progress.pop(job_id, None)  # ★M5：回收 ⇒ 进度锚清（重领写新的）
        self._bc_lock_clear(job_id)
        # 过期 = 承诺失效：不清的话「有人承诺在跑」会在死 worker 上永远挂着 ⇒
        # 该 job 的优先级永远上不到 highest（唯一性闸的判据）。
        self.sched._drop_commitment_locked(job_id)
        if dead:
            self._stale_holders[job_id] = dead
        jd = self._job_dir(job_id)
        unresolved = not (jd / "result").exists() and not (jd / FAIL_NAME).exists()
        if unresolved:
            n = self._reclaims.get(job_id, 0) + 1
            self._reclaims[job_id] = n
            if n >= FREEZE_AFTER_RECLAIMS and job_id not in self._frozen:
                self._frozen[job_id] = {
                    "reclaims": n,
                    "worker": dead,
                    "ts": self._clock(),
                    "announced": False,
                }
        if orphan:
            self.ledger._append_ledger(
                {
                    "event": "lease-orphan-reaped",
                    "job_id": job_id,
                    "worker": dead,
                    "silent_sec": silent_sec,
                    "reclaims": int(self._reclaims.get(job_id, 0)),
                    "ts": now,
                }
            )
        return dead

    def reclaims(self, job_id: str) -> int:
        """「认领后零回传」次数（未发生 → 0）。观测面 + 熔断判据的可查值。"""
        with self._lock:
            return int(self._reclaims.get(job_id, 0))

    def frozen_info(self, job_id: str) -> dict | None:
        """冻结记录（未冻结 → None）。"""
        with self._lock:
            info = self._frozen.get(job_id)
            return dict(info) if info else None

    def frozen_job_ids(self) -> list[str]:
        """已冻结的 job_id（观测面）。"""
        with self._lock:
            return sorted(self._frozen)

    def consume_freeze_announcement(self, job_id: str) -> dict | None:
        """取一次「刚刚落冻」的告警载荷（取过即清；未冻结/已喊过 → None）。

        为什么需要「喊一次」的记账：检测点在 store（它才看得到租约），而告警要有课程名与
        认领者（调用方才知道）。把它做成一次性事件，既不会漏喊，也不会每次轮询重喊。
        """
        with self._lock:
            info = self._frozen.get(job_id)
            if not info or info.get("announced"):
                return None
            info["announced"] = True
            return dict(info)

    def unfreeze(self, job_id: str) -> dict | None:
        """人工解冻（**熔断唯一的可逆口**）：清除冻结与计数 ⇒ job 立即回池可重领。

        重发（`publish`）刻意不走这里：重发不清冻结（见 `_frozen` 注释），否则「重发即重试」
        会把熔断当场抹掉。返回被解冻的记录（本来就未冻结 → None）。
        """
        with self._lock:
            info = self._frozen.pop(job_id, None)
            self._reclaims.pop(job_id, None)
            return dict(info) if info else None

    def stale_holder(self, job_id: str) -> str:
        """上一份**过期**租约的持有人（无 → 空串）。给 `/admin/queue` 观测用。"""
        with self._lock:
            return self._stale_holders.get(job_id, "")

    def has_lease(self, job_id: str) -> bool:
        """这份 job **有租约记录**吗（不判死活、不触发回收；观测 / 用例用）。

        与 `lease_worker()` 的区别：后者会顺手回收死租约并回答「谁在跑」；这里只回答
        「租约表里还有没有这一行」（清扫节流窗内「没被回收」的可观测证据）。
        """
        with self._lock:
            return job_id in self._leases

    def lease_expiry(self, job_id: str) -> float | None:
        """租约的到期时刻（本 store 时钟；无租约 → None）。纯读、不回收。

        用来回答「这次操作有没有动过租约表」——例如备份认领不得顺手续期原持有者的租约。
        """
        with self._lock:
            return self._leases.get(job_id)

    def heartbeat_at(self, job_id: str) -> float | None:
        """最近一次**成功**心跳的时刻（本 store 时钟；没有 → None）。纯读、不回收。

        与 `lease_expiry` 的区别：那是「这行租约还在不在」，这是「持有人在不在」——
        错 token 的心跳两者都不该动。
        """
        with self._lock:
            return self._last_heartbeat.get(job_id)

    def lease_worker(self, job_id: str) -> str:
        """当前租约持有人身份（无 → 空串）；同时在租约为死（过期 ∨ 孤儿）时走**同一个**
        回收入口（`_collect_expired_locked`：stale 记录 + 毒包计数）——本函数是 `/admin/queue`
        每秒都在调的观测面，若绕开回收，计数会被它抢在前面吞掉。"""
        with self._lock:
            if self._leases.get(job_id) is None:
                return ""
            state = self._lease_state(job_id, self._clock())
            if state in LEASE_DEAD:
                self._collect_expired_locked(job_id, orphan=state == LEASE_ORPHAN)
                return ""
            return self._lease_workers.get(job_id, "")

    def inflight(self) -> list[str]:
        """持有**活**租约的 job_id（在飞）。观测面与「在派发课程数」共用一份口径。

        死租约（过期 ∨ 孤儿，§52）不算在飞——否则孤儿会以「在飞」的形状骗过总览：
        池里已经回它了，UI 却还在说这台机器在跑。
        """
        now = self._clock()
        with self._lock:
            return [jid for jid in self._leases if self._lease_held(jid, now)]

    def reap_dead_leases(self) -> list[str]:
        """回收本 store 的**全部**死租约（过期 ∨ 孤儿，§52），返回被回收的 jid。

        为什么需要它：改动前回收只在 `_claim_locked` 的 `recovering` 分支与 `lease_worker` 里发生，
        而 `lease_worker` 只被 `inflight()` 的**活**租约逐个调到 ⇒ 死租约既不在在飞集、
        也要等「有人 claim 它」才回收；优先级表又读 `_claimed`/`_computing`/`_ready` 的残留，
        于是「优先级非最高 ⇒ 没人 claim ⇒ 不回收」互锁（z11-bc 9h19m）。本函数给周期清扫
        一个持锁一次的入口。

        为什么不像调用方那样先 `dead_lease_ids()` 再逐个 `lease_worker()`：两步之间另一拍
        可能已回收/已重领，回收计数会多算；持 `_lock` 一次枚举 + 回收，计数才是真值。
        回收动作仍只走 `_collect_expired_locked`（stale 记录 / 毒包计数 / 账本事件的唯一实现）。
        """
        now = self._clock()
        with self._lock:
            dead = [(jid, self._lease_state(jid, now)) for jid in self._leases]
            doomed = [(jid, state) for jid, state in dead if state in LEASE_DEAD]
            for jid, state in doomed:
                self._collect_expired_locked(jid, orphan=state == LEASE_ORPHAN)
            return [jid for jid, _ in doomed]

    def heartbeat(self, job_id: str, lease_token: str) -> bool:
        """心跳续租（60s 节奏；H2：非原租者拒续）。
        返回 True = 续租成功；False = job 不存在 / lease_token 不符。

        B3 必杀细节：续租必须改用 CLAIM_TTL_SEC（本函数是 claim/heartbeat/
        _get_status 的**唯一** TTL 来源）——否则死 worker 隐身 30min（LEASE_SEC）。
        """
        with self._lock:
            if not (self._job_dir(job_id) / "manifest.json").exists():
                return False
            owner = self._lease_owners.get(job_id)
            if owner is None or owner != lease_token:
                return False
            now = self._clock()
            self._leases[job_id] = now + CLAIM_TTL_SEC
            self._last_heartbeat[job_id] = now
            return True

    def release(self, job_id: str, lease_token: str) -> bool:
        """worker 瞬时失败主动还租约（2026-09-05）：job 立即回池可重领，
        不再干等 LEASE_SEC 过期。H2：仅租约持有人可释放。返回 False = 无租约/非持有人。"""
        with self._lock:
            owner = self._lease_owners.get(job_id)
            if not lease_token or owner != lease_token:
                return False
            self._leases.pop(job_id, None)
            self._lease_owners.pop(job_id, None)
            self._lease_workers.pop(job_id, None)
            self._stale_holders.pop(job_id, None)  # 主动还租约 = 不是「跑死了」，不该避让
            self._last_heartbeat.pop(job_id, None)
            self._last_progress.pop(job_id, None)  # ★M5：还租约 ⇒ 不再是 drain
            self._bc_lock_clear(job_id)
            self.sched._drop_commitment_locked(job_id)  # 还租约 = 撒销承诺（见该方法 docstring）
            return True

    def result_token_ok(self, job_id: str, lease_token: str) -> bool:
        """结果回传鉴权（P3b）：有活租约 → 须持有人 token；无租约（过期/释放/
        从未领取/旧 worker）→ 照收。HTTP 层薄调用本函数。"""
        with self._lock:
            if self._leases.get(job_id, 0) > self._clock():
                owner = self._lease_owners.get(job_id)
                if bool(lease_token) and owner == lease_token:
                    return True
                # 备份副本（R2-3）：**显式授权**的重复计算 ⇒ 无租约回传也放行。
                # 不这么做的话备份先到就吃 403 ⇒ ProtocolError ⇒ report_job_failure ⇒
                # 训练停腿（409-先于-租约校验只在「结果已落盘」时救场，备份先到救不了）。
                return job_id in self._backup_authorized
            return True

    def mark_completed(self, job_id: str) -> None:
        """训练主循环验收落位后写 job_completed 账本事件（§3.1）。幂等。"""
        with self._lock:
            self._leases.pop(job_id, None)
            self._lease_owners.pop(job_id, None)
            self._last_heartbeat.pop(job_id, None)
            self._last_progress.pop(job_id, None)  # ★M5：验收落位 ⇒ 进度锚清
            completed_ids = {
                e.get("job_id")
                for e in self.ledger._read_ledger()
                if e.get("event") == "job_completed"
            }
            if job_id not in completed_ids:
                self.ledger._append_ledger(
                    {"event": "job_completed", "job_id": job_id, "ts": self._clock()}
                )
