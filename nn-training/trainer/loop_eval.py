"""loop_eval —— in-loop 评估链协作对象 `EvalSupport`（P0-1 第十一刀）。

链的形状：延迟派发 → 尾巴收拢 → PPO 收官 join/交棒 → 收官 drain。评估对象拥有尾巴、
在飞集合、补账与 drain 状态；当前线程与闸门由宿主共享，经活 property 读取、经
`land_eval_handles()` 一次交接，Dispatcher 与账本仍写同一个宿主槽。
"""

from __future__ import annotations

import json
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

import common.runtime
from common.log import log
from trainer.eval_m1 import read_eval_summary


class EvalThread(Protocol):
    """评估轮线程的最小可观测面（`threading.Thread` 与单测替身都满足它）。"""

    def is_alive(self) -> bool: ...

    def join(self, timeout: float | None = None) -> None: ...


@dataclass(frozen=True)
class EvalTimingView:
    """in-loop 评估链的**只读快照**（G5：用例不再逐个伸手进私有槽位）。

    字段名取「读这一簇的人关心什么」，不是内部布局镜像：`round_thread` 是当前在飞的那一轮
    （与尾巴不同，它还没交棒）；`tail` 是已交棒给下一次 rollout 收官的 `(thread, 派发时刻)`；
    `backfill` 是重启补账的剩余缺口（None = 还没扫，空元组 = 扫过且无缺口）。
    `open_threads` 与 `open_eval_threads()` 同源（顺手剪掉已收工的）。
    `tail_start` 是与 `tail` 成对的软等计时起点（交棒后复位成 None —— 「尾巴在手但没有
    起点」不是合法态，两个字段一起读才说明得清）。
    """

    round_thread: EvalThread | None
    gate: threading.Event | None
    tail: tuple[EvalThread, float] | None
    tail_start: float | None
    join_sec: float
    backfill: tuple[tuple[int, str], ...] | None
    pending_m: int | None
    open_threads: tuple[EvalThread, ...]

def drop_inflight_rounds(cand: list[int], active: set[int]) -> tuple[list[int], list[int]]:
    """drain 去重：**已在飞**的评估轮不重派。返回 `(保留, 跳过)`。

    2026-11-17 事故（`replay-a-cont` it20）：收官 drain 的「未覆盖」判据只看
    `eval_summary`，而那一轮还在飞、还没写 summary ⇒ 被判成未覆盖**再派一次**，
    同一 `(stage,seed)` 落两行（700 + 469 = 1,169 行），末点胜率直接不可用。

    判据要问「这轮是不是已经有人在做」，而不是「账上有没有结论」——后者在
    收官那一刻必然为假。纯函数，单测钉住（`tests/trainer/test_eval_drain_dedup.py`）。
    """
    keep = [m for m in cand if m not in active]
    skipped = [m for m in cand if m in active]
    return keep, skipped


class EvalSupportHost(Protocol):
    """评估协作对象的宿主面：活配置/路径、共享线程与具名交接命令。"""

    args: Any
    bun: str

    @property
    def traj_dir(self) -> Path: ...

    @property
    def traj_root(self) -> Path: ...

    @property
    def jsonl_path(self) -> Path: ...

    @property
    def report(self) -> dict: ...

    @property
    def last_dist_cfg(self) -> dict | None: ...

    @property
    def eval_thread(self) -> threading.Thread | None: ...

    @property
    def eval_gate(self) -> threading.Event | None: ...

    def _eval_on_round(self, it: int) -> bool: ...

    def land_eval_handles(
        self, thread: threading.Thread | None, gate: threading.Event | None
    ) -> None: ...


class EvalSupport:
    """in-loop 评估链；共享线程/闸门仍由宿主唯一持有。"""

    def __init__(self, host: EvalSupportHost) -> None:
        self._host = host
        self._eval_tail: tuple[threading.Thread, float] | None = None
        self._eval_tail_start: float | None = None
        self._eval_join_sec = 0.0
        self._eval_drain_thread: threading.Thread | None = None
        self._eval_rt: common.runtime.Runtime | None = None
        self._eval_backfill: list[tuple[int, str]] | None = None
        self._eval_open: tuple[threading.Thread, ...] = ()
        self._eval_pending_m: int | None = None

    @property
    def join_sec(self) -> float:
        return float(self._eval_join_sec or 0.0)

    # ------------------------------------------------- in-loop eval 墙钟（2026-09-17）

    def eval_policy_cfg(self) -> dict:
        """rl-config 的 policy 块（每轮热读；见 loop_core 的 `_last_dist_cfg`）。"""
        return (self._host.last_dist_cfg or {}).get("policy") or {}

    def course_stopped(self) -> bool:
        """控制台「停课」= 删开课标记（`training-enabled.txt`）⇒ 本课不再补任何 eval 空缺。

        2026-11-04 用户口径：停课就是「不要再为这门课花算力」，旧缺口（F1 补账 / 收官
        drain）也不补——重开课后缺口仍在账上，届时自然续补。

        信号只有标记能区分停课与暂停（暂停也写暂停意图，但保留标记；见 dashboard
        `course-lifecycle.ts::stopCourse`）。判据**同源** `trainer.loop_plan.course_enabled`
        ——`once_shot.py` 已点名禁止另写第二份「标记存在性检查」。

        只在课程模式判（`course_obj is None` = 老的无课程路径，本来就没有标记）：无条件
        按标记判会把那条路径的 eval 静默关掉。
        """
        if getattr(self._host.args, "course_obj", None) is None:
            return False
        from trainer.loop_plan import course_enabled

        return not course_enabled(self._host.traj_root)

    def eval_open_threads(self) -> tuple[threading.Thread, ...]:
        """本课仍在跑（已提交、未收工）的 eval 轮线程；顺手剪掉已收工的。"""
        alive = tuple(t for t in self._eval_open if t.is_alive())
        self._eval_open = alive
        return alive

    def timing(self) -> EvalTimingView:
        """这一簇的公开读数（监护 / 用例 / 诊断共用；只读，不改变任何等待语义）。"""
        backfill = None if self._eval_backfill is None else tuple(self._eval_backfill)
        return EvalTimingView(
            round_thread=self._host.eval_thread,
            gate=self._host.eval_gate,
            tail=self._eval_tail,
            tail_start=self._eval_tail_start,
            join_sec=self._eval_join_sec,
            backfill=backfill,
            pending_m=self._eval_pending_m,
            open_threads=self.eval_open_threads(),
        )

    def eval_course_fp(self) -> str:
        """本课文件血缘（`""` = 无课程身份的旧路径）：冻结与在飞轮数都按它分账。"""
        from worker.cmd import course_fp_for_args

        return course_fp_for_args(self._host.args)

    def eval_join_soft_sec(self) -> float:
        """PPO 收官后的软等上限（policy.evalJoinSoftSec；默认 30s，0 = 完全不站等）。

        2026-09-17 用户指令：先前的硬编码 180s 把 eval 尾巴整段暴露在 PPO 之后
        （本机份额又只在 `join_eval` 才放行 ⇒ 叠加成 PPO 后的第二次串行等待）。
        """
        from worker.eval_yield import eval_join_soft_sec

        return eval_join_soft_sec(self.eval_policy_cfg())

    # ★ 2026-09-21（§3 单一 PPO 路径）：这里原先还有 `_regate_local_eval()`（本机 PPO 接手 ⇒
    # 收回提前放行）与 `_local_gate_epoch_hook()`（末 early 个 epoch 放行本机份额）——两者
    # 都是「本机自己跑 PPO，所以本机核心要留给它」那套 R6 语义。PPO 恒在 worker 上跑之后
    # 本机没有 PPO 窗口可让，两个方法**零调用点**，一并删除（gate 与 `join_eval` 收官放行
    # 保留：本机 eval 份额与**本机 rollout** 仍共用核心）。
    def sweep_eval_tail(self) -> None:
        """上一轮 eval 尾巴的**自然收拢点**：下一轮 rollout 收官时（2026-09-17 用户指令）。

        为什么不是固定秒数：软等要么白站（尾巴早落地）要么丢（尾巴更晚），两个方向都
        不对。尾巴在下一轮整段采集期间有几分钟可用——它自己跑完就自己写 summary（
        wver 键控、续跑幂等），所以到这里通常只剩一次零成本观测/清账。**本函数不 join、
        不 sleep**：还在跑的（异常：节点慢/挂了）只打 WARN，由它自己的 `eval_window_sec`
        deadline 结束；`policy.evalJoinSoftSec>0` 时才走旧的「边界处最多补等 N 秒」。

        2026-11-04（任务级仲裁）：`_eval_tail` 的线程还在 = 这一轮还在仲裁器里（可能正等
        rollout 解冻，也可能在等一个空闲槽）——那是有意的等待而不是异常；真正的异常仍是
        「窗口内跑不完」。
        """
        pending = self._eval_tail
        self._eval_tail = None
        if pending is None:
            return
        thread, t_start = pending
        elapsed = time.time() - t_start
        window = float(getattr(self._host.args, "eval_window_sec", 1500) or 1500)
        if not thread.is_alive():
            log(f"[eval] tail settled during rollout (+{elapsed:.0f}s) — 已自落账")
            return
        from worker.eval_yield import eval_tail_overran

        soft = self.eval_join_soft_sec()
        if soft > 0.0:
            # 应急旋钮：只在边界处补等（旧语义）；缺省 0 ⇒ 不进这个分支
            _t_join = time.time()
            thread.join(timeout=soft)
            waited = time.time() - _t_join
            self._eval_join_sec = round(self._eval_join_sec + waited, 1)
            if not thread.is_alive():
                log(f"[eval] tail settled at rollout boundary (+{elapsed:.0f}s, waited {waited:.1f}s)")
                return
        level = "WARN " if eval_tail_overran(t_start, window, time.time()) else ""
        log(
            f"[eval] {level}tail still running at rollout boundary "
            f"(alive {elapsed:.0f}s / window {window:.0f}s) — 继续后台消化，不阻塞主链"
        )

    def join_eval(self, it: int) -> dict | None:
        """v3.12 eval 延迟化：eval 不阻塞训练主链（后台线程 + wver 键控）。

        门判定读 eval_log 的 eval_summary（iter 字段保留原轮号 + wver），晚入账只
        让判定窗口顺延，判据不变。**per-tick 不站等**（2026-09-17）：未收官的尾巴整根
        传给 `sweep_eval_tail`，由下一轮 rollout 收官这个自然边界收拢——不站着等任何
        固定秒数。intent/goal 仍全预算 join（止损判门要吃同轮 summary）。

        2026-11-04（任务级仲裁）：join 的对象是**这一轮的登记**（`dispatch_eval_bg` 起的
        线程）——它可能先等 rollout 解冻、再等其他轮的同优先级分派；预算照旧只兜住
        「这次 join 等多久」，等待本身不改分派顺序（顺序在 `worker/eval_arbiter.py`）。
        """
        args = self._host.args
        gate = self._host.eval_gate
        if gate is not None:
            gate.set()
        eval_join_sec = 0.0
        eval_thread = self._host.eval_thread
        if eval_thread is not None and eval_thread.is_alive():
            budget = float(args.eval_window_sec) + 60.0
            if args.mode in ("intent", "goal"):
                # intent/goal：eval_summary 须在 jsonl 写回前结算（止损判门依赖）。
                log(
                    f"waiting up to {budget:.0f}s for clean-eval round before next "
                    f"weight distribution"
                )
                _t_join = time.time()
                eval_thread.join(timeout=budget)
                eval_join_sec = round(time.time() - _t_join, 1)
            else:
                # per-tick：不站等（缺省）→ 交棒；policy.evalJoinSoftSec>0 时才补等。
                soft = min(budget, self.eval_join_soft_sec())
                if soft > 0.0:
                    log(
                        f"[run_rl] eval deferred: soft-wait {soft:.0f}s for tail "
                        f"(policy.evalJoinSoftSec — 应急旋钮)"
                    )
                    _t_join = time.time()
                    eval_thread.join(timeout=soft)
                    eval_join_sec = round(time.time() - _t_join, 1)
                if eval_thread.is_alive():
                    # 交棒：下一轮 rollout 收官时收拢（dispatch_delayed_eval 入口）
                    self._eval_tail = (eval_thread, self._eval_tail_start or time.time())
                    log(
                        "[run_rl] eval deferred: tail handed to next rollout boundary "
                        "（不站等；线程自己按 eval_window_sec 收尾并落账）"
                    )
        self._eval_tail_start = None
        self._eval_join_sec = eval_join_sec
        # intent/goal：回读该迭代 eval_summary（评估线程写入；止损判门的数据源）。
        eval_rec = (
            read_eval_summary(self._host.jsonl_path, it) if args.mode in ("intent", "goal") else None
        )
        # pace checkpoint（intent/goal 护栏）：iter5 首现通关。
        if args.mode in ("intent", "goal") and it == 5 and self._host.report.get("winRate", 0) <= 0:
            log("WARN pace: no clear by iter5 (rollout winRate=0) — investigate")
        return eval_rec

    def dispatch_delayed_eval(self, it: int, dist_cfg: dict | None) -> None:
        """延迟 eval 派发（P0 修复）：本轮采集收官后，为上一轮已完成权重 W(it-1) 派发。

        旧语义在此处派发读活指针 = W(it-1) 却标 itN（标签超前一轮）；新语义标
        权重轮 M=it-1，读不可变归档（回落活指针 + WARN）。游戏仍藏进随后 PPO(it)
        空窗，wall 不变。未覆盖的对局由派发内幂等续跑；全覆盖即空转返回。
        仅 per-tick（intent/goal 走 m1 路径，it0 基线走独立流，均不动）。

        2026-11-04（任务级仲裁）：这里的「派发」= 把这一轮登记进进程级仲裁器。rollout
        期间只是冻结本课的新 grant；整轮不会被插队收手。顺序与优先级由仲裁器保证。

        2026-11-04（§113）：**每课同时只开一轮**。旧实现每 5 轮无条件再开一轮，轮次
        无上限堆积（z7 两课 134 分钟派 19 轮/课、只收 5 轮；15 轮平分涓流 ⇒ 每轮 700 局
        只落 300–500，`never_dispatched` 涨到 300+）。现在到期的更新轮记在顺延位
        （latest-wins）：本课轮一收工就派最新那个；被顶掉的旧轮由补账/收官 drain 从
        归档补，不占训练期的产能。
        """
        from worker.eval_yield import select_delayed_eval_it

        args = self._host.args
        # 本轮采集刚落幕（rollout 收官）= 上一轮 eval 尾巴的自然收拢点：先收拢，再派新轮。
        self.sweep_eval_tail()
        if getattr(args, "mode", "per-tick") != "per-tick":
            # intent/goal m1 与 it0 基线走各自派发流，此处不碰（rollout_phase 已处理）。
            return
        self._host.land_eval_handles(None, None)
        if self.course_stopped():
            # 停课 = 不再为这门课花算力：延迟轮与旧缺口（F1）一起刹车（2026-11-04）。
            log("[eval] 课程已停课（开课标记不存在）——本轮不派延迟 eval、不补旧缺口")
            return
        from worker.eval_arbiter import eval_arbiter

        busy = bool(self.eval_open_threads()) or eval_arbiter().active_for(
            self.eval_course_fp()
        ) > 0
        m = select_delayed_eval_it(it, self._host._eval_on_round)
        if self._eval_pending_m is not None:
            m = self._eval_pending_m if m is None else max(m, self._eval_pending_m)
            self._eval_pending_m = None
        if m is not None:
            if busy:
                self._eval_pending_m = m
                log(
                    f"[eval] it{m}: 本课已有 eval 轮在跑 —— 顺延"
                    "（latest-wins；旧轮由补账/收官 drain 兜底）"
                )
            else:
                self.dispatch_eval_round(m, it, dist_cfg)
                busy = True
        # 补账只在**本课真的空下来**时放行（本课在飞轮 = `_eval_open` ∪ 仲裁器登记）。
        # 单轮服务数分钟而训练 ~90s/轮：按训练轮速灌旧缺口会把当前读数永久排在旧账
        # 后面（2026-11-04 08:34 实测 36 张/小时）。旧缺口留给空闲轮与收官 drain。
        self.backfill_eval_gaps(it, gate_idle=not busy)

    def dispatch_eval_round(self, m: int, it: int, dist_cfg: dict | None) -> None:
        """为一轮已完成权重 W(m) 派发（读归档；归档缺席回落活指针 + WARN）。"""
        from trainer.dispatch_queue import RUN_ID
        from trainer.eval_dispatch import EvalDispatchSpec, dispatch_eval_bg
        from worker.archive import find_archive_weights

        args = self._host.args
        src = find_archive_weights(
            str(getattr(args, "backup_dir", "") or ""),
            str(getattr(args, "backup_prefix", "") or ""),
            m,
        )
        from_archive = src is not None
        src_path = src if src is not None else str(args.out)
        if not from_archive:
            log(
                f"[eval] it{m}: 归档缺席（backup 失败？）——回落活指针 {src_path} 派发"
                "（wver 与离线复跑不可比，本轮 eval 仅供参考）"
            )
        # 尾巴的窗口起点（收拢时判“是否跑过自己的窗口”）；只作时间基准，不参与等待。
        self._eval_tail_start = time.time()
        # in-loop eval 的本机只做兜底（2026-10-26）：不建 local_gate、不预孵化、不留队尾。
        # `EvalDispatcher` 只在 `nodes_ok` 为空时才启动本机线程；健康集群纯远端。
        thread = dispatch_eval_bg(EvalDispatchSpec(
            self._host.bun,
            src_path,
            self._host.traj_dir,
            args,
            dist_cfg or {},
            f"{RUN_ID}.{it}",
            m,
            (self._host.report or {}).get("winRate"),
            local_gate=None,
            local_fallback_only=True,
        ))
        self._host.land_eval_handles(thread, None)
        self._eval_open = (*self._eval_open, thread)
        log(
            f"[eval] it{m} dispatched from "
            f"{'archive' if from_archive else 'LIVE pointer'} {src_path} "
            f"(round it{it} PPO window)"
        )

    def eval_covered(self, m: int, summaries: dict[int, list[dict]]) -> bool:
        """drain 覆盖判定：存在 dropped==0 的 summary 即完整（缺字段旧行按未覆盖）。"""
        rows = summaries.get(m, [])
        if not rows:
            return False
        return any(r.get("dropped") == 0 for r in rows)

    def uncovered_eval_rounds(self) -> tuple[dict[int, str], list[int]]:
        """归档权重表 + 未覆盖评估轮（升序）。drain 与重启补账共用这一份发现逻辑。"""
        eval_log = Path(self._host.traj_dir).parent / "eval_log.jsonl"
        summaries: dict[int, list[dict]] = {}
        try:
            with open(eval_log, encoding="utf-8") as jf:
                for line in jf:
                    try:
                        r = json.loads(line)
                    except Exception:
                        continue
                    if r.get("event") == "eval_summary" and isinstance(r.get("iter"), int):
                        summaries.setdefault(int(r["iter"]), []).append(r)
        except OSError:
            pass
        args = self._host.args
        arch_m: dict[int, str] = {}
        bdir = str(getattr(args, "backup_dir", "") or "")
        bpre = str(getattr(args, "backup_prefix", "") or "")
        if bdir and bpre:
            try:
                from worker.archive import REPO_ROOT

                root = REPO_ROOT
            except Exception:
                root = None
            import os as _os
            import re as _re

            base = str(root / bdir) if root is not None and not _os.path.isabs(bdir) else bdir
            try:
                pat = _re.compile(rf"^{_re.escape(bpre)}\.it(\d+)\..*\.json$")
                for p in Path(base).glob(f"{bpre}.it*.*.json"):
                    mt = pat.match(p.name)
                    if mt:
                        kk, vv = int(mt.group(1)), str(p)
                        if kk not in arch_m:
                            arch_m[kk] = vv
            except OSError:
                pass
        cand = sorted(
            m
            for m in arch_m
            if m >= 1 and self._host._eval_on_round(m) and not self.eval_covered(m, summaries)
        )
        return arch_m, cand

    def backfill_eval_gaps(self, it: int, *, gate_idle: bool) -> None:
        """重启补账（F1）：闸的队列在内存里 —— 进程重启会把「已派发、未开跑」的评估轮整批
        丢掉，而 `select_delayed_eval_it` 只看 `it-1`，那些轮次就成永久缺号（2026-11-04
        z6/z7：00:56 重启吞掉 13 轮，之后日志里再没人提它们）。每进程首次延迟派发时扫一遍
        归档 + 账本，把**早于 it-1** 的未覆盖评估轮排进闸；此后每轮至多补一轮（升序）。

        `gate_idle` 由调用方给：本课已有在飞轮（`_eval_open` ∪ 仲裁器登记，含刚派出的这一
        轮，§113）就整轮不补账——往饱和的同一课上再灌旧账等于饿死当前读数（2026-11-04
        实测补账票 36 张/小时 vs 单飞服务 ~15 张/小时）。训练不停时旧缺口交给收官 drain。

        只补归档权重（历史轮没有活指针可回落：拿今天的权重标旧轮号 = 假读数）。
        票不写 `_eval_thread`（与任何一轮都没有 join 关系，也不参与尾巴交棒），但要记进
        `_eval_open`：本课下一次派发须把它算作在飞，否则会同时开出第二轮（§113）。
        """
        if getattr(self._host.args, "smoke", False) or not gate_idle:
            return
        if self._eval_backfill is None:
            arch_m, cand = self.uncovered_eval_rounds()
            self._eval_backfill = [(m, arch_m[m]) for m in cand if m < it - 1]
            if self._eval_backfill:
                log(
                    f"[eval] 补账: {len(self._eval_backfill)} 个未覆盖的旧评估轮 "
                    f"{[m for m, _ in self._eval_backfill]}——每轮补一个（升序）"
                )
            else:
                log("[eval] 补账: 无旧缺口")
        if not self._eval_backfill:
            return
        from trainer.dispatch_queue import RUN_ID
        from trainer.eval_dispatch import EvalDispatchSpec, dispatch_eval_bg

        m, path = self._eval_backfill.pop(0)
        thread = dispatch_eval_bg(EvalDispatchSpec(
            self._host.bun,
            path,
            self._host.traj_dir,
            self._host.args,
            self._host.last_dist_cfg or {},
            f"{RUN_ID}.{m}",
            m,
            None,
            local_gate=None,
            local_fallback_only=True,
        ))
        self._eval_open = (*self._eval_open, thread)
        log(f"[eval] 补账: it{m} 已排队（剩 {len(self._eval_backfill)} 轮旧缺口）")

    def drain_pending_eval(self, *, block: bool = True) -> None:
        """收官 drain（用户指令：最终轮立即 eval）：为**所有**未覆盖评估轮按归档权重
        **逐轮**派发并等收官（P0-4：wver 每轮变，「同 wver 续跑」补不出旧轮——旧实现只
        收尾 `cand[-1]`，更早的缺口永远无路可补）。

        串行执行（无 PPO 空窗可藏），每轮等收官预算 min(eval_window_sec + 60, 600)s，
        全程 best-effort 只记日志；每条早退各打一行（G8）。smoke 轮 / 非 per-tick 跳过。
        `block=False`（serve 收官，G2/N4）：整串逐轮派发放进一个后台 daemon 线程，
        本方法立即返回——run_complete 只保证 drain **已派发**，不保证已结算。

        2026-11-03（进程闸）：逐轮「派发 + join」仍是串行的，但票走闸的 FIFO——训练
        结束后进程不退出（`--serve` 发现模式）⇒ 排队中的轮次在这里（或下一间隙）继续
        补；每轮的 join 预算只兜住这次等待，超时那轮**仍在队里**，不被取消。
        """
        from trainer.dispatch_queue import RUN_ID
        from trainer.eval_dispatch import EvalDispatchSpec, dispatch_eval_bg

        args = self._host.args
        # 收官前先把在飞尾巴清账（同理：只观测/清账，不站等）。
        self.sweep_eval_tail()
        try:
            if self.course_stopped():
                # 停课 = 用户不要这门课的读数了：收官 drain 也不补（2026-11-04）。
                log("[eval] drain: 课程已停课（开课标记不存在）——不补任何 eval 空缺")
                return
            if getattr(args, "mode", "per-tick") != "per-tick":
                log(
                    f"[eval] drain: 非 per-tick 模式（{getattr(args, 'mode', '?')}）"
                    "——跳过收官 eval（intent/goal 走各自派发流）"
                )
                return
            if getattr(args, "smoke", False):
                log("[eval] drain: smoke 轮——跳过收官 eval")
                return
            arch_m, cand = self.uncovered_eval_rounds()
            if not arch_m:
                log("[eval] drain: 无归档权重可评估——跳过")
                return
            if not cand:
                log("[eval] drain: 评估轮权重均已完整 summary——无需收尾 eval")
                return
            from worker.eval_arbiter import eval_arbiter

            cand, inflight = drop_inflight_rounds(cand, eval_arbiter().active_its(self.eval_course_fp()))
            if inflight:
                log(
                    f"[eval] drain: it{inflight} 仍在本课的在飞轮里——**不重派**"
                    "（重派会把同一 (stage,seed) 落两行；现场 2026-11-17 replay-a-cont it20）"
                )
            if not cand:
                log("[eval] drain: 剩余未覆盖轮全部在飞——无需收尾派发")
                return
            log(f"[eval] drain: 逐轮收尾 {cand}（升序，各自归档权重；block={block}）")

            def _drain_rounds() -> None:
                for idx, m in enumerate(cand):
                    if self.course_stopped():
                        # 在飞的那轮不动（已派出去的不收回）；停课后剩下的轮不再派。
                        log(
                            f"[eval] drain: 课程在收尾途中被停课——中止收尾"
                            f"（剩 {len(cand) - idx} 轮不补）"
                        )
                        break
                    try:
                        # 收官 drain 同样走兜底模式：没有本机 gate；节点全不可用时
                        # EvalDispatcher 才启动本机线程。
                        thread = dispatch_eval_bg(EvalDispatchSpec(
                            self._host.bun,
                            arch_m[m],
                            self._host.traj_dir,
                            args,
                            self._host.last_dist_cfg or {},
                            f"{RUN_ID}.{m}",
                            m,
                            None,
                            local_gate=None,
                            local_fallback_only=True,
                        ))
                        self._host.land_eval_handles(thread, None)
                        self._eval_open = (*self._eval_open, thread)
                        budget = min(
                            float(getattr(args, "eval_window_sec", 1800) or 1800) + 60.0,
                            600.0,
                        )
                        log(f"[eval] drain: it{m} 收尾派发（archive），等收官 ≤{budget:.0f}s")
                        thread.join(timeout=budget)
                        log(
                            f"[eval] drain: it{m} 收尾结束"
                            f"（alive={thread.is_alive()}）"
                        )
                    except Exception as e:
                        log(
                            f"[eval] drain: it{m} 收尾失败（{type(e).__name__}: {e}）"
                            "——继续下一轮"
                        )

            if block:
                _drain_rounds()
            else:
                if self._eval_rt is None:
                    self._eval_rt = common.runtime.Runtime(scope="eval-drain")
                # 名字带起始轮号：收尾可能一次补很多轮（`cand` 升序），转储里要看出从哪轮起。
                self._eval_drain_thread = self._eval_rt.thread(
                    _drain_rounds, daemon=True, name=f"it{cand[0]}"
                )
        except Exception as e:
            log(f"[eval] drain: 收尾 eval 失败（{type(e).__name__}: {e}）——不阻断收官")
