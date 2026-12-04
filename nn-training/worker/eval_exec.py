"""eval 的全局执行池：线程按**节点**持有，任务按 `Grant` 从仲裁器领取（2026-11-04）。

旧派发器每轮按节点起 `c` 条线程——两轮并发时同一节点会被开出两份额度，且第二轮
的线程只看得见第二轮自己的队列。本模块把线程和轮解耦：池子按节点 id（本机用
`"local"`）生长，线程循环 `take(node) → execute(grant)`；`Grant.round` 决定用哪份
权重 / iterId / course_fp / 快照 / 超时。

池子按节点许可可增可缩：轮收工/节点让位后多余线程收到退出信号，空闲线程下一轮
登记后仍可复用——这也是「所有 eval 局都派出后空闲 worker 进入竞速」的物理载体。
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import common.distribution
import common.task_client
import common.weights_client
from common import runtime
from common.cell import Cell
from worker.eval_arbiter import LOCAL_NODE, EvalRound, Grant, SettleOutcome, eval_arbiter


@dataclass
class _Slot:
    """一条池线程 + 它的退出信号（缩容只置信号，不强杀在飞局）。"""

    thread: threading.Thread
    stop: threading.Event


#: 池线程拿到 `None`（= 「此刻没有轮需要这个节点」的空闲自缩）后的重问间隔。
#: 线程寿命**只由** `stop`/`_closed` 决定：见 `_node_loop` 里的注释。
IDLE_POLL_SEC = 0.05


@dataclass(frozen=True)
class ExecPorts:
    """单局执行面对 hub 三个动词的缝（P0-8 第一百三十四刀，2026-12-04）。

    缺口不是「函数太长」，而是**实现名成了 API**：`fetch_task` / `refresh_weights` /
    `forget_weights_node` 原先只能 `monkeypatch.setattr(common.task_client, …)` 来编排
    （`test_eval_dispatch_resilience` 一文件 7 处）——用例知道「谁去取活」以及它住在哪个
    模块里，于是这三个动词换家就得改一屏用例。

    字段缺省是 `None`（调用点 `(EXEC.x or common.…)` 在**调用时**读模块全局），而不是把
    函数对象抄进来：别的测试文件仍有直接 patch `common.task_client.fetch_task` 的用例，
    抄值会让那些 patch 静默失效（= 用例照绿、其实什么都没替换）。
    """

    #: 取活（`FetchTaskSpec` → `(manifest, files)`）。类型留成裸 `dict` / `dict`：
    #: 这个返回面的字段表还没有契约（`python.refactor.md` P0-4 的剩余项），钉一半反而
    #: 逼出一个第二套协议。
    fetch_task: Callable[..., tuple[dict, dict]] | None = None
    #: 409「wver not cached here」的就地重发（返回是否成功）。
    refresh_weights: Callable[..., bool] | None = None
    #: 任务丢失（404 restart/purge）后清该节点这条腿的 reuse 账本（返回清掉几条）。
    forget_weights_node: Callable[..., int] | None = None


#: 生产缺省端口（全部走调用时解析）。
EXEC: ExecPorts = ExecPorts()


class EvalExecutors:
    """按节点 id 的可缩容线程池（进程级单例；rollout 冻结由仲裁器负责）。"""

    def __init__(self, arbiter: Any | None = None) -> None:
        # 显式传入的仲裁器照旧钉住；默认**不缓存**，每次现取 `eval_arbiter()`。
        # `reset_eval_arbiter()` 会**换掉进程单例**（测试夹具），而 `eval_dispatch` 每轮
        # 现取单例登记轮次：池子缓存了旧实例就永远看不见新登记的轮 ⇒ `take()` 一直
        # 拿 None、一张牌也发不出去（2026-11-19 全量门禁 e2e：`派=6 认领=0 落盘=0`，
        # 本机腿 `local:active=2/slots=2/ok=True` 却 30s 零局；单跑同实例所以恒绿）。
        self._arb_fixed = arbiter
        self._lock = threading.Lock()
        #: 每个槽位的线程都归这里（`eval-exec-<key>-<i>`）：节点池会**伸缩**，登记表只留活着的
        #: （`Runtime.thread` 起新线程时顺手丢掉已退出的）；谁等它们仍由 `close_pools` 的预算定。
        self._rt = runtime.Runtime(scope="eval-exec")
        self._pools: dict[str, list[_Slot]] = {}
        # 每个 owner（一轮 eval）对节点的期望线程数；同节点取 max，轮收工时释放。
        self._wants: dict[str, dict[int | None, int]] = {}
        self._closed = False

    # —— 池子维护 ——

    def _set_want_locked(self, key: str, want: int, owner: Any | None) -> None:
        owners = self._wants.setdefault(key, {})
        owners[None if owner is None else id(owner)] = max(0, int(want))

    def _target_locked(self, key: str) -> int:
        return max(self._wants.get(key, {}).values(), default=0)

    def _resize_locked(self, key: str) -> int:
        """把池子对齐到当前期望数：多的置退出信号，少的下一拍补。"""
        pool = self._pools.setdefault(key, [])
        pool[:] = [s for s in pool if s.thread.is_alive()]
        target = self._target_locked(key)
        for i, slot in enumerate(pool):
            if i < target:
                slot.stop.clear()
            else:
                slot.stop.set()
        return target

    def _ensure(
        self,
        key: str,
        want: int,
        target: Any,
        name: str,
        owner: Any | None = None,
    ) -> int:
        self._lock.acquire()
        try:
            if self._closed:
                return 0
            self._set_want_locked(key, want, owner)
            target_n = self._resize_locked(key)
            pool = self._pools[key]
            add = max(0, target_n - len(pool))
            for _ in range(add):
                stop = threading.Event()
                # ⚠ 顺序是契约（`start=False`）：**先挂进池子再开跑**。反过来的话，一个已经能领牌
                # 的 worker 在池里还看不见，`_resize_locked` 会当成「池子空」再孵一条同节点线程 ——
                # 同一节点两条 worker，公平发牌（`test_two_eval_rounds_share_dispatch_round_robin`
                # 的 A,B,A,B）在满载时会退化成 A,A,B,B（2026-11-17 实测 3/10 次）。
                t = self._rt.thread(
                    target, key, stop, daemon=True, name=f"{name}-{len(pool)}", start=False
                )
                pool.append(_Slot(t, stop))
                t.start()
            return add
        finally:
            self._lock.release()

    def ensure_node(self, nd: dict[str, Any], want: int, owner: Any | None = None) -> int:
        nid = str(nd["id"])
        return self._ensure(nid, want, self._node_loop, f"eval-{nid}", owner)

    def ensure_local(self, want: int, owner: Any | None = None) -> int:
        return self._ensure(LOCAL_NODE, want, self._local_loop, "eval-local", owner)

    def release_owner(self, owner: Any) -> None:
        """一轮收工：撤掉它的期望数，池子按其余 owner 缩容。"""
        oid = id(owner)
        with self._lock:
            for key, owners in list(self._wants.items()):
                if oid not in owners:
                    continue
                owners.pop(oid)
                if not owners:
                    self._wants.pop(key, None)
                self._resize_locked(key)

    def live(self, nid: str) -> int:
        """池里还活着的线程数（含已置退出信号、正在跑最后一局的线程）。"""
        with self._lock:
            pool = self._pools.get(nid, [])
            pool[:] = [s for s in pool if s.thread.is_alive()]
            return len(pool)

    @property
    def _arb(self) -> Any:
        return self._arb_fixed if self._arb_fixed is not None else eval_arbiter()

    def pool_size(self, nid: str) -> int:
        """池里**登记**的槽数（已停/已死也算）。`active` 只数能领牌的。诊断用。"""
        with self._lock:
            return len(self._pools.get(nid, []))

    def active(self, nid: str) -> int:
        """还在领牌的线程数（缩容中/已置退出信号的不算）。"""
        with self._lock:
            pool = self._pools.get(nid, [])
            pool[:] = [s for s in pool if s.thread.is_alive()]
            return sum(1 for s in pool if not s.stop.is_set())

    def node_alive_for(self, rnd: EvalRound) -> bool:
        """本机改派判据：该轮还有**可路由**节点且它的池子还有能领牌的线程。"""
        now = time.time()
        return any(rnd.node_routable(nid, now) and self.active(nid) > 0 for nid in rnd.node_ids())

    def close_pools(self) -> None:
        with self._lock:
            self._closed = True
            for pool in self._pools.values():
                for slot in pool:
                    slot.stop.set()
            self._pools.clear()
            self._wants.clear()
        # 登记表跟着清（线程靠 `stop` 自己退；这里不等它们 —— 调用点可能在仲裁锁里）。
        self._rt.join_threads(0.0)

    # —— 线程循环 ——

    def _node_loop(self, nid: str, stop: threading.Event) -> None:
        while True:
            if self._closed or stop.is_set():
                return
            grant = self._arb.take(nid, stop=stop)
            if grant is None:
                # `take()` 的 None 有两个来源：① 进程仲裁器关停；② 仲裁器里已经**没有轮**
                # 需要这个节点（`IDLE_EXIT_SEC` 空闲自缩）。②不可容忍就死：新轮到来时
                # `_resize_locked` 看到这个线程 `is_alive()` 就把它的 `stop` 清掉、判「不缺
                # 人」不再补新线程 —— 而它正从 `take()` 返回并卷尾退出 ⇒ `active()` 归零、
                # `supervise_round` 同一秒判 `workers-gone`（2026-11-19 全量门禁：e2e `派=6
                # 认领=0 落盘=0`，单跑恒绿、全量必红，因为单跑池子总是空的）。
                # ⇒ 线程寿命只由 `stop`/`_closed` 决定，空闲就小睡再问。
                if stop.wait(IDLE_POLL_SEC):
                    return
                continue
            try:
                self._execute_node(grant)
            except Exception as e:  # 单局异常不得杀死整条腿（旧 worker 同样兜底）
                self._log_round(
                    grant.round, f"[eval] exec error (ignored): {type(e).__name__}: {e}"
                )
                grant.round.settle_task(
                    grant,
                    SettleOutcome(ok=False, err=f"{type(e).__name__}: {str(e)[:160]}"),
                )

    def _local_loop(self, _nid: str, stop: threading.Event) -> None:
        while True:
            if self._closed or stop.is_set():
                return
            grant = self._arb.take(LOCAL_NODE, stop=stop)
            if grant is None:
                if stop.wait(IDLE_POLL_SEC):
                    return
                continue
            try:
                self._execute_local(grant)
            except Exception as e:
                self._log_round(
                    grant.round, f"[eval] local exec error (ignored): {type(e).__name__}: {e}"
                )
                grant.round.settle_task(
                    grant,
                    SettleOutcome(
                        ok=False,
                        err=f"{type(e).__name__}: {str(e)[:160]}",
                        node_alive=self.node_alive_for(grant.round),
                    ),
                )

    @staticmethod
    def _log_round(rnd: EvalRound, msg: str) -> None:
        rnd.log(msg)

    # —— 单局执行 ——

    def _execute_node(self, grant: Grant) -> None:
        rnd = grant.round
        # `kind="eval"`（2026-11-14）：节点腿自成 `eval` 计数桶，不与同进程的 rollout 互梃。
        common.distribution.set_request_tag(rnd.req_scope, kind="eval")
        nd = rnd.node_info(grant.node)
        if nd is None:
            rnd.settle_task(
                grant,
                SettleOutcome(ok=False, err="node gone（POST 后节点被剔除）", transient=True),
            )
            return
        task = grant.task
        ok = False
        err = ""
        transient = False
        task_lost = False
        manifest: dict[str, Any] = {}
        try:
            from worker.config import args_rollout_overrides, stage_json_for_args

            _ov = args_rollout_overrides(rnd.args)
            fetch = EXEC.fetch_task or common.task_client.fetch_task
            manifest, _files = fetch(
                common.task_client.FetchTaskSpec(
                    url=nd["url"],
                    auth_key=nd["key"],
                    iter_id=rnd.eval_iter_id,
                    wver=rnd.wver,
                    stage=task[0],
                    seed=task[1],
                    max_ticks=rnd.args.max_ticks,
                    difficulty=rnd.args.difficulty,
                    timeout=rnd.task_timeout,
                    mode="eval",
                    kind=rnd.weights_kind,
                    course_fp=rnd.course_fp,
                    stage_json=stage_json_for_args(rnd.args, task[0]) or "",
                    decision_events=bool(getattr(rnd.args, "decision_events", False)),
                    decision_k=int(getattr(rnd.args, "decision_k", 10)),
                    skip_steel_only_shots=bool(getattr(rnd.args, "skip_steel_only_shots", False)),
                    opening_connect=bool(getattr(rnd.args, "opening_connect", False)),
                    break_bricks_on_path=bool(getattr(rnd.args, "break_bricks_on_path", False)),
                    suppress_useless_fire=bool(getattr(rnd.args, "suppress_useless_fire", False)),
                    suppress_lead_miss_fire=bool(
                        getattr(rnd.args, "suppress_lead_miss_fire", False)
                    ),
                    lives_override=int(_ov["lives_override"]) if "lives_override" in _ov else None,
                    player_level=int(_ov["player_level"]) if "player_level" in _ov else None,
                )
            )
            why = common.task_client.validate_eval_result(manifest, rnd.wver)
            if why:
                raise common.distribution.DistError(0, why)
            ok = True
        except Exception as e:
            err = str(e)[:200]
            transient = common.distribution.is_transient_error(e)
            refresh = EXEC.refresh_weights or common.weights_client.refresh_weights
            if (
                isinstance(e, common.distribution.DistError)
                and e.status == 409
                and refresh(
                    common.weights_client.RefreshWeightsSpec(
                        node=nd,
                        iter_id=rnd.eval_iter_id,
                        wver=rnd.wver,
                        weights_bytes=rnd.weights_bytes or b"",
                        timeout=min(300.0, max(60.0, rnd.task_timeout)),
                        kind=rnd.weights_kind,
                        err=err,
                        log=lambda m: self._log_round(rnd, m),
                    )
                )
            ):
                transient = True
            task_lost = common.task_client.is_task_lost_error(e)
            if task_lost:
                forget = EXEC.forget_weights_node or common.distribution.forget_weights_node
                forget(nd["id"], kind=rnd.weights_kind)
                transient = True
        wall_sec = round(time.time() - grant.started, 3)
        accepted = rnd.settle_task(
            grant,
            SettleOutcome(
                ok=ok,
                manifest=manifest,
                err=err,
                transient=transient,
                task_lost=task_lost,
                node_alive=self.node_alive_for(rnd),
            ),
        )
        if accepted:
            self._record_and_log(rnd, grant, manifest, wall_sec)

    def _execute_local(self, grant: Grant) -> None:
        rnd = grant.round
        common.distribution.set_request_tag(rnd.req_scope)
        task = grant.task
        ok = False
        err = ""
        err_errno = ""
        msg_head = ""
        transient = False
        manifest: dict[str, Any] = {}
        try:
            from worker.config import args_rollout_overrides, stage_json_for_args
            from worker.eval_local import EvalGameSpec

            _ov = args_rollout_overrides(rnd.args)
            manifest = rnd.local_fn(
                EvalGameSpec(
                    bun=rnd.bun,
                    # 一条 grant 只有在快照存在时才发（arbiter 侧已挡 `None`）；这里只收窄类型。
                    weights_snapshot=rnd.snapshot_path or "",
                    stage=task[0],
                    seed=task[1],
                    out_dir=rnd.eval_dir / "local-eval" / f"rl_s{task[0]}_seed{task[1]}",
                    max_ticks=rnd.args.max_ticks,
                    difficulty=rnd.args.difficulty,
                    timeout_sec=rnd.task_timeout,
                    wver=rnd.wver,
                    stage_json=stage_json_for_args(rnd.args, task[0]) or "",
                    lives_override=(
                        int(_ov["lives_override"]) if "lives_override" in _ov else None
                    ),
                    player_level=int(_ov["player_level"]) if "player_level" in _ov else None,
                    decision_events=bool(getattr(rnd.args, "decision_events", False)),
                    decision_k=int(getattr(rnd.args, "decision_k", 10)),
                    skip_steel_only_shots=bool(getattr(rnd.args, "skip_steel_only_shots", False)),
                    opening_connect=bool(getattr(rnd.args, "opening_connect", False)),
                    break_bricks_on_path=bool(getattr(rnd.args, "break_bricks_on_path", False)),
                    suppress_useless_fire=bool(getattr(rnd.args, "suppress_useless_fire", False)),
                    suppress_lead_miss_fire=bool(
                        getattr(rnd.args, "suppress_lead_miss_fire", False)
                    ),
                )
            )
            why = common.task_client.validate_eval_result(manifest, rnd.wver)
            if why:
                raise common.distribution.DistError(0, why)
            ok = True
        except Exception as e:
            err = str(e)[:200]
            err_errno = str(getattr(e, "errno_code", "") or "")
            msg_head = str(getattr(e, "msg_head", "") or "")[:160]
            transient = common.distribution.is_transient_error(e)
        wall_sec = round(time.time() - grant.started, 3)
        accepted = rnd.settle_task(
            grant,
            SettleOutcome(
                ok=ok,
                manifest=manifest,
                err=err,
                transient=transient,
                err_errno=err_errno,
                msg_head=msg_head,
                node_alive=self.node_alive_for(rnd),
            ),
        )
        if accepted:
            self._record_and_log(rnd, grant, manifest, wall_sec)

    def _record_and_log(
        self,
        rnd: EvalRound,
        grant: Grant,
        manifest: dict[str, Any],
        wall_sec: float | None,
    ) -> None:
        try:
            recorded = rnd.record_with_retry(grant, manifest, wall_sec)
        finally:
            rnd.finish_write()
        if not recorded:
            return
        task = grant.task
        el = manifest.get("elapsedSec")
        self._log_round(
            rnd,
            f"[eval] {rnd.landed_count()}/{rnd.total} s{task[0]}/seed{task[1]} "
            f"node={grant.node} outcome={manifest.get('outcome')} "
            f"ticks={manifest.get('ticks')} "
            f"elapsed={str(el) + 's' if el is not None else '-'}",
        )


#: 进程级那一份池子住这里（P0-5）：`Cell` 负责「一份值 + 取/换」，不再是模块级可变量 +
#: `global`。构造在这一行完成（建锁、建 Runtime、建空字典，无副作用）——旧写法的惰性判断在
#: 锁外，两个线程同时首次 `eval_executors()` 会造出两份池子，孤儿那份连 `close_pools()` 都
#: 够不着。
_EXECUTORS = Cell(EvalExecutors(), retire=EvalExecutors.close_pools)


def eval_executors() -> EvalExecutors:
    return _EXECUTORS.get()


def reset_eval_executors() -> EvalExecutors:
    """换一份新的（测试夹具 / 真停机后重来）；旧池子的线程在 `retire` 里收尾。"""
    return _EXECUTORS.replace(EvalExecutors())
