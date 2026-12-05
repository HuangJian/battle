"""loop_core —— TrainingLoop：RL 迭代主循环的**组合根**（2026-09-02 从 trainer/loop.py 类化）。


入口 trainer/loop.py::run_training 是薄包装（构造 TrainingLoop + run()）。**本类是组合根**：
协作对象只持有自己的状态，宿主经公开 property 给活读数、经具名命令落位；本类只装配一次
并保留旧方法名的一行转发壳。唯一结构性例外是 `_run_inspect`：它与模块级 `run_inspect` 必须
同住一个模块，而那个模块不能 import 本模块当基类 ⇒ 成环。


MRO：RoundSteps（轮内 13 步）→ TrainingSteps（远端 PPO 腿的既有组合点）→
TrainingGuards（护栏共享根）。主循环骨架由 LoopLifecycle 协作对象承载；mixin 方法以
self.* 共享同一实例状态，协作对象经公开读面与一行壳接入。


P0-1（2026-11-28）：混入组合开始让位给**协作对象**。已迁出本轮目录（IterWorkspace）、
it0 基线（BaselineEval）、出包（BundleExporter）、轮级派发（Dispatcher）、动态采集
（VolumePlanner）、结算账本（IterLedger）、课程/统计/取证（IterSupport）与 in-loop
评估（EvalSupport）；其余簇仍是混入，逐步迁移。


重构纪律：控制流与日志逐字节沿用旧 run_training 内联实现——每段提取为私有
方法，跨阶段共享状态放 self._*（run() 局部别名 + 实例属性，不重排执行顺序）。
"""

from __future__ import annotations

import subprocess
import threading
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

from common.log import log
from common.paths import REPO_ROOT
from common.proc import CaptureSpec, run_capture
from remote.payload_pack import ShardSegments
from trainer.loop_baseline import BaselineEval, BaselineEvalView
from trainer.loop_dispatch import Dispatcher, RolloutOutcome
from trainer.loop_eval import EvalSupport, EvalTimingView
from trainer.loop_export import BundleExporter, TsCodeView
from trainer.loop_guards import TrainingGuards
from trainer.loop_iter_dir import IterWorkspace
from trainer.loop_ledger import IterLedger, IterLedgerView
from trainer.loop_lifecycle import LoopLifecycle
from trainer.loop_remote_drive import RemoteDrive
from trainer.loop_remote_fail import RemoteFailPolicy, RemoteFailState
from trainer.loop_remote_job import RemoteJob
from trainer.loop_remote_push import PushTransport
from trainer.loop_round_steps import RoundSteps
from trainer.loop_steps import IterSupport, TrainingSteps
from trainer.loop_volume import GreedyView, VolumePlanner, VolumeView
from worker.loop_guards_gate import GuardGate
from worker.loop_guards_leg import GuardLeg
from worker.loop_guards_sweep import GuardSweep
from worker.loop_guards_trip import GuardTrip

# 一轮的终态与轮内上下文（R2c-3 起由 `biz.loop_round` 定义）——本模块**原样再导出**：
# `from trainer.loop_core import ROUND_NEXT` 这类既有调用点（loop_runner / CLI）不受影响。
from worker.loop_round import (
    ROUND_BUNDLE_EXIT,
    ROUND_NEXT,
    ROUND_RETRY,
    ROUND_SKIP,
    ROUND_SMOKE_STOP,
    ROUND_STOP,
    ROUND_WAIT,
    RemotePpoJob,
    RoundContext,
    RoundOutcome,
    RoundYieldError,
    StepResult,
)

if TYPE_CHECKING:
    from worker.commit_journal import CommitJournal
    from worker.train_ledger import LedgerView

#: 本模块的公开面。`ROUND_*` / `RoundOutcome` / `RoundContext` / `RoundYieldError` 是
#: **再导出**（定义在 `biz.loop_round`，`trainer/loop_runner.py` 从这里取）——S4 第十九刀后本模块
#: 自己不再使用它们（用量随主循环骨架搬去 `trainer/loop_lifecycle.py`），故必须列进 `__all__`，
#: 否则 ruff F401 会把这条有意的再导出当成死 import（同族写法见 `trainer/loop.py`）。
__all__ = [
    "ROUND_BUNDLE_EXIT",
    "ROUND_NEXT",
    "ROUND_RETRY",
    "ROUND_SKIP",
    "ROUND_SMOKE_STOP",
    "ROUND_STOP",
    "ROUND_WAIT",
    "RoundContext",
    "RoundOutcome",
    "RoundYieldError",
    "TrainingLoop",
    "run_inspect",
]


# 注：`build_pairs` / `combine_reports` / `settled_stage_totals` / `trailing_samples_per_game`
# 的用途随动态采集那一节搬去了 `trainer/loop_volume.py`（S4 第十八刀）——本模块不再需要它们。


# 一轮的终态（`ROUND_*`）与 `RoundOutcome` 见 `biz/loop_round`（顶部已导入再导出）：
# 步骤 mixin（`trainer/loop_round_steps`）也需要它们，而它被本模块 import——留在本模块会成环。
#
# 主循环骨架与随行的 7 个模块级定义已收进
# `trainer/loop_lifecycle.py::LoopLifecycle` 协作对象；共享运行态仍归组合根。


def run_inspect(bun: str, it: int, traj_dir: Path) -> None:
    """每轮 ppo_backend 写回后自动生成巡检 HTML（rl-hourly-inspect.ts --traj-dir）。

    非致命：巡检失败仅记录 warning，绝不中断训练主线（AGENTS §14 / 训练可用性优先）。
    显式传 --traj-dir（intent/goal 的非默认 traj 也要能出巡检 HTML）。"""
    try:
        run_capture(CaptureSpec(
            cmd=[
                bun,
                "tools/diag/rl-hourly-inspect.ts",
                "--up-to",
                str(it),
                "--traj-dir",
                str(traj_dir),
            ],
            cwd=REPO_ROOT,
            timeout=180,
        ))
        log(f"[run_rl] inspection HTML regenerated (up to it{it})")
    except Exception as e:
        log(f"[run_rl] WARN inspection failed (non-fatal): {e}")


# ---------------------------------------------------------------------------------------
# 主循环骨架（run / run_one_round / finish_course / _park_after_completion / _setup /
# _setup_common / _evalboard_idle）与随行的 7 个模块级定义（WAIT_RETRY_SEC / _course_file_fp /
# kickstart 自检两件 / KICKSTART_DEFAULT_WARN / 对照行 / should_park_on_done）已整体搬到
# `trainer/loop_lifecycle.py::LoopLifecycle` 协作对象承载主循环骨架；共享状态归组合根。
# ---------------------------------------------------------------------------------------


class TrainingLoop(RoundSteps, TrainingSteps, TrainingGuards):
    """RL 迭代主循环（run_training 的 OO 化；run() 为入口，失败重试内置）。

    MRO：RoundSteps（轮内步骤）→ TrainingSteps（远端腿的既有组合点）→
    TrainingGuards（护栏共享根）。LoopLifecycle 协作对象只经本类的公开读面与一行壳接入。
    """

    #: 本轮目录协作对象。
    iter_ws: IterWorkspace
    #: it0 基线评估协作对象。
    baseline: BaselineEval
    #: 导出与代码快照协作对象。
    exporter: BundleExporter
    #: 轮级派发协作对象（无自有状态；槽位归组合根）。
    dispatch: Dispatcher
    #: 动态采集协作对象（P0-1 第五刀；旧名壳经它转发）。
    volume: VolumePlanner
    #: 迭代账本协作对象。
    ledger: IterLedger
    #: 单轮课程、统计与取证协作对象。
    iter_support: IterSupport
    #: in-loop 评估链协作对象（共享线程/闸门仍归宿主）。
    eval_support: EvalSupport
    #: 远端驱动协作对象（P0-1 第十二刀；拥有重发意图去重状态）。
    remote_drive: RemoteDrive
    #: 远端失败策略协作对象（P0-1 第七刀；只拥有连续失败计数）。
    remote_fail: RemoteFailPolicy
    #: 远端 PPO job 生命周期协作对象（P0-1 第九刀；拥有发布快照与落位读数）。
    remote_job: RemoteJob
    #: 直推传输协作对象（P0-1 第八刀；无自有状态，会话由调用方持有）。
    push: PushTransport
    guard_trip: GuardTrip
    guard_leg: GuardLeg
    guard_gate: GuardGate
    guard_sweep: GuardSweep
    #: 主循环骨架协作对象（共享运行态仍归组合根）。
    lifecycle: LoopLifecycle

    def __init__(self, args, ppo_backend, bun, update_kwargs) -> None:
        """槽位声明分三段；顺序 = 旧 `__init__` 的赋值顺序，各 mixin 只读写。"""
        self._init_core_state(args, ppo_backend, bun, update_kwargs)
        self._init_remote_state()
        self._init_eval_state()
        # P0-1（2026-11-28）：第一个**协作对象**。逻辑与它自己的状态住在 `IterWorkspace`，
        # 宿主只提供 `IterWorkspaceHost` 声明的读面（下面那组 property）与两个一行转发壳。
        self.iter_ws = IterWorkspace(self)
        self.baseline = BaselineEval(self)
        self.exporter = BundleExporter(self)
        self.dispatch = Dispatcher(self)
        self.volume = VolumePlanner(self)
        self.ledger = IterLedger(self)
        self.iter_support = IterSupport(self)
        self.eval_support = EvalSupport(self)
        self.remote_drive = RemoteDrive(self)
        self.remote_fail = RemoteFailPolicy(self)
        self.remote_job = RemoteJob(self)
        self.push = PushTransport(self)
        self.guard_trip = GuardTrip(self)
        self.guard_leg = GuardLeg(self)
        self.guard_gate = GuardGate(self)
        self.guard_sweep = GuardSweep(self)
        self.lifecycle = LoopLifecycle(self)

    def _init_core_state(self, args, ppo_backend, bun, update_kwargs) -> None:
        """构造入参与宿主句柄 / 迭代起点与派发状态 / 轨迹根与 JSONL 落点 / M2 启动清场。"""
        self.args = args
        self.ppo_backend = ppo_backend  # _setup 内按 args.mode 重新解析（原 run_training 同款覆盖）
        self.bun = bun
        self.update_kwargs = update_kwargs
        # ---- 实例状态声明（_setup / 迭代阶段方法赋值；先声明类型供 mypy/阅读）----
        self._start_it = 0
        self._collect_child: subprocess.Popen | None = None
        self._spawned_early = False
        self._tripped: str | None = None
        #: 「这一轮为什么收工」的唯一记录（`run_complete.cause/detail` 的来源，2026-10-15）。
        #: **唯一写点** = 各停车判据自身（`_breaker` / `_stop_loss` / `_kickstart_burn` /
        #: `_paired_kill` / `_gate` 的 I2 停腿 / `_budget_hard_cut`），**唯一读点** =
        #: `loop_lifecycle.finish_course`。空 ⇒ 按「跑满声明轮数」兜底；无限课程 ⇒ `unknown`
        #: （绝不编原因）。每轮只会有一个判据命中（`step_guards` 命中即 `finish(ROUND_STOP)`），
        #: 所以是普通赋值、不需要「先到先得」的判定。
        self._stop_cause = ""
        self._stop_detail = ""
        self._consec_fail = 0
        self._auto_inspect: bool = False
        self._deadline: float | None = None
        self._total: str = "0"
        self._eval_every = 1
        self._eval_at_set: set[int] = set()
        self._model: Any = None
        self._opt: Any = None
        self._device: Any = None
        self._ref_model: Any = None
        self._ppo_mod: Any = None
        self._ppo_goal: Any = None
        self._ppo_intent: Any = None
        self._save_weights_json: Any = None
        self._traj_root = Path(args.traj)
        self._jsonl_path: Path = self._traj_root / "training_log.jsonl"
        #: 零落盘（plan/payload-zero-disk §3）：本轮 dispatch 腿收到的 shard 段账。
        #: 生命周期 = 一轮（`begin(it)` 换轮即清空）；rollout 期填、打包期取。
        #: 放组合根是因为两个派发入口（首波/补波）与远端发布分属三个混入。
        self._payload_parts = ShardSegments()
        # M2（plan/ppo-job-lifecycle-ownership §3）：腿启动 = 上一代 runId 的活整体作废
        # （写账本 + 兑现到磁盘）。**只在这里**发生（不是发布时）——publish 前的
        # `cancel_stale_jobs` 仍是兜底。任何失败都只降级，绝不阻断开课。
        #
        # ★ 2026-10-17（plan/export-must-not-cancel-live-job §3，事故 A）：**撤销权只归会派活的
        #   进程**。M2 的语义是「重启了就该从头再来」，只有会派活、会等回传的腿才配下这个判断；
        #   `--export-bundle` 的只读导出腿也构造主循环，却既不派活也不等回传（打完包即退），
        #   它一启动就把在线腿正在等的活判成「上一代残留」——一次跨进程误伤
        #   （2026-10-16 y5-hide：那门课再没被接单 3h+）。
        try:
            from remote.hub_client import cancel_jobs_of_previous_runs
            from trainer.dispatch_queue import RUN_ID, dispatches_jobs

            _job_root = Path(
                getattr(args, "remote_job_root", "") or (self._traj_root / "remote-jobs")
            )
            if _job_root.exists() and dispatches_jobs(args):
                cancel_jobs_of_previous_runs(
                    self._jsonl_path,
                    _job_root,
                    RUN_ID,
                    hub_url=str(getattr(args, "remote_hub_url", "") or ""),
                    hub_token=str(getattr(args, "remote_token", "") or ""),
                    log=log,
                )
        except Exception as e:  # 清理失败不能阻断开关课（下一拍/下一进程还有机会）
            log(
                f"[run_rl] WARN 启动清理上一 runId 残留未完成（不影响开课）：{type(e).__name__}: {e}"
            )
        self._rotate_seed: int | None = None
        self._soft_remediate_count = 0
        self._course_fp: str | None = None
        self._corpus_fp: str | None = None
        self._state_init = False

    def _init_remote_state(self) -> None:
        """本轮计量（rollout/PPO 秒）/ 节点采集标志 / iteration 事件共享面。"""
        # M3（rollout 上云）：本轮节点侧采集墙钟；None = 本轮不在节点采集（本地轮）。
        # 每轮开头复位——_write_iter_stats / _log_report 靠它区分两种口径。
        self._node_rollout_sec: float | None = None
        # 本轮是否在节点采集：**必须在 `__init__` 初值**（2026-10-02 事故）。
        # 它此前只在 `step_course_iter` 里赋值，于是「引擎被 EnginePool 驱逐后重建、
        # 而调度器队列已走到 ppo/cleanup」时，`step_ppo` 裸读它会 AttributeError
        # ⇒ 该课每秒重启一次、一轮都跑不完（h4-hurt-f75/f150 实测）。
        # 初值 False = 本地轮：即便真读到了早值，也只是把采集判成本地，不改变采集行为。
        self._node_rollout: bool = False
        # M0 统一计量（iteration 事件的 wire 子字典）：由 RemoteJob._remote_ppo 赋值，
        # 本地/旧路径从不赋值——读取一律走 getattr(self, "wire", None)。
        # 迭代期共享状态（在对应阶段方法内赋值；此处先声明供 mypy/阅读定位）
        self._traj_dir: Path = self._traj_root
        self._extra_wver: str | None = None
        self._report: dict = {}
        self._stream_meta: dict | None = None

    def _init_eval_state(self) -> None:
        """评估线程与 EvalBoard 窗 / 接管与降级去重 / 熔断与停腿标志。"""
        #: 接管等待的**去重文案**（★P1-1，plan §3.5；★M2 换词）：被接管的课 = 等待不是收官
        #: ⇒ 每拍重问同一轮，那行日志会每 `poll_interval` 重放一遍（比今天更吵）。记下上一条，
        #: **同一状态只喊一次**（状态变了——接管解除 / 换了一门课——就再喊）。
        self._held_note: str = ""
        #: 降级（plan/offline-hold-stale-fallback §3-S1c）：去重键 = 原因（`""` = 没降级），
        #: 与写进 `iteration` 事件的 `_collect_fallback` 同一个值。两者都**不是**采集模式：
        #: `collect_mode` 仍只有 local|node|held（`_node_rollout` 靠它决定本机跑不跑 PPO）。
        self._fallback_note: str = ""
        self._collect_fallback: str = ""
        self._eval_thread: threading.Thread | None = None
        self._eval_gate: threading.Event | None = None
        # it0 基线评估（bc 权重）的在飞线程与已落账指纹已随 `BaselineEval` 搬走
        # （2026-11-28，P0-1 第二刀）：那只被 `BaselineEval.maybe_dispatch` 读写。
        # EvalBoard idle 窗（2026-09-11 用户）：置位 = 可派 B/C 批；清位 = yield 给 rollout。
        # 与 A-eval 轮解耦——训练不在 rollout/eval 时才领取队列。
        self._eb_window = threading.Event()
        self._eb_thread: threading.Thread | None = None
        # G13 duty 的分子：累计有效训练秒（Σ 真训练秒 ppo_cloud_sec）。
        self._train_sec_total = 0.0
        # min_train_samples 的分子：累计**样本通过量** Σ(samples × epochs)。
        self._train_samples_total = 0.0
        # R9（2026-09-10 c6 it50 事故）：停腿标记由多个判据共享；失败计数已归
        # `RemoteFailPolicy`，成功落位与热引擎复活都经 `reset_remote_fail` 复位。
        self._leg_abort = False

    # ------------------------------------------------------------------ 编排
    #
    # 主循环骨架（setup / run 编排 / 轮派发 / 收官 / 停车）已收进
    # `trainer/loop_lifecycle.py::LoopLifecycle` 协作对象。
    # 原 RoundSteps 一侧的四个簇已全部改成协作对象：动态采集 VolumePlanner · it0 基线
    # BaselineEval · 轮级派发 Dispatcher · 本轮目录 IterWorkspace；结算账本 IterLedger 与
    # 出包 BundleExporter 也从 TrainingSteps 迁出。组合根因此不再长这些基类。
    #
    # **本类余下的唯一非壳方法**是 `_run_inspect`：它与模块级 `run_inspect` 必须同住一个模块
    # （`_run_inspect` 按**模块全局**解析 `run_inspect`），而那个模块不能 import `trainer.loop_core`
    # ——本模块 import 它当基类 ⇒ 成环。故这对搭档只能住组合根（可替换点 = `trainer.loop_core.run_inspect`）。

    @property
    def deadline(self) -> float | None:
        return self._deadline

    @property
    def consec_fail(self) -> int:
        return self._consec_fail

    @property
    def auto_inspect(self) -> bool:
        return self._auto_inspect

    @property
    def total(self) -> str:
        return self._total

    @property
    def collect_child_handle(self) -> subprocess.Popen | None:
        return self._collect_child

    @property
    def tripped(self) -> str | None:
        return self._tripped

    @property
    def stop_cause(self) -> str:
        return self._stop_cause

    @property
    def stop_detail(self) -> str:
        return self._stop_detail

    @property
    def train_sec_total(self) -> float:
        return self._train_sec_total

    @property
    def train_samples_total(self) -> float:
        return self._train_samples_total

    @property
    def soft_remediate_count(self) -> int:
        return self._soft_remediate_count

    def reset_training_stack(self) -> None:
        self.ppo_backend = None
        self._model = None
        self._opt = None
        self._device = None
        self._ref_model = None
        self._bc_ref = None
        self._ppo_mod = None
        self._ppo_goal = None
        self._ppo_intent = None
        self._save_weights_json = None

    def land_run_paths(
        self,
        traj_root: Path,
        jsonl_path: Path,
        course_fp: str | None,
        corpus_fp: str | None,
        state_init: bool,
    ) -> None:
        self._traj_root = traj_root
        self._jsonl_path = jsonl_path
        self._course_fp = course_fp
        self._corpus_fp = corpus_fp
        self._state_init = state_init

    def land_ledger(self, ledger: LedgerView | None) -> None:
        self._ledger = ledger

    def land_rotate_seed(self, rotate_seed: int) -> None:
        self._rotate_seed = rotate_seed

    def land_training_totals(self, sec: float, samples: float) -> None:
        self._train_sec_total = sec
        self._train_samples_total = samples

    def land_auto_inspect(self, enabled: bool) -> None:
        self._auto_inspect = enabled

    def land_total(self, total: str) -> None:
        self._total = total

    def reset_consec_fail(self) -> None:
        self._consec_fail = 0

    def land_consec_fail(self, count: int) -> None:
        self._consec_fail = count

    def land_soft_remediate_count(self, count: int) -> None:
        self._soft_remediate_count = count

    def reset_trip(self) -> None:
        self._tripped = None

    def clear_stop(self) -> None:
        self._stop_cause = ""
        self._stop_detail = ""

    def land_start_it(self, start_it: int) -> None:
        self._start_it = start_it

    def land_eval_schedule(self, every: int, at_set: set[int]) -> None:
        self._eval_every = every
        self._eval_at_set = at_set

    def drain_pending_eval(self, *, block: bool = True) -> None:
        self._drain_pending_eval(block=block)

    def record_trip(self, reason: str) -> None:
        self._tripped = reason

    def record_stop(self, cause: str, detail: str) -> None:  # ty: ignore[incompatible-mutable-override]
        self._stop_cause = cause
        self._stop_detail = detail

    def bump_soft_remediate(self) -> int:
        self._soft_remediate_count += 1
        return self._soft_remediate_count

    def gate_halt_mode(self) -> str:
        return self._gate_halt_mode()

    def sync_cloud_halt(
        self, it: int, verdict: str, readings: Sequence[object] | None = None
    ) -> None:
        self._sync_cloud_halt(it, verdict, readings)

    def is_soft_verdict(self, verdict: str, readings: Sequence[object] | None) -> bool:
        return self._is_soft_verdict(verdict, readings)

    def burn_view(self):
        return self.guard_leg.burn_view()

    def _breaker(self, it: int) -> bool:
        return self.guard_trip._breaker(it)

    def _stop_loss(self, it: int, eval_rec) -> bool:
        return self.guard_trip._stop_loss(it, eval_rec)

    def _kickstart_burn(self, it: int) -> bool:
        return self.guard_leg._kickstart_burn(it)

    def _paired_kill(self, it: int) -> bool:
        return self.guard_leg._paired_kill(it)

    def _gate(self, it: int) -> bool:
        return self.guard_gate._gate(it)

    def _apply_verdict(self, it: int, res) -> bool:
        return self.guard_gate._apply_verdict(it, res)

    def _warn_min_train_unreachable(self, it: int, spec, budget) -> None:
        self.guard_gate._warn_min_train_unreachable(it, spec, budget)

    def _budget_hard_cut(self, it: int) -> bool:
        return self.guard_gate._budget_hard_cut(it)

    def _rotate_cleanup(self, it: int) -> None:
        self.guard_sweep._rotate_cleanup(it)

    def resume_state(self):
        return self.lifecycle.resume_state()

    def run(self) -> None:
        self.lifecycle.run()

    def run_one_round(self, it: int) -> RoundOutcome:
        return self.lifecycle.run_one_round(it)

    def stop_reason(self) -> tuple[str, str]:
        return self.lifecycle.stop_reason()

    def collect_child(self) -> subprocess.Popen | None:
        return self.lifecycle.collect_child()

    def finish_course(self, it: int, *, drain: bool = True, block: bool = True) -> None:
        self.lifecycle.finish_course(it, drain=drain, block=block)

    def _park_after_completion(self, it: int) -> None:
        self.lifecycle.park_after_completion(it)

    def _setup(self) -> None:
        self.lifecycle.setup()

    def _setup_common(self) -> None:
        self.lifecycle.setup_common()

    def _evalboard_idle(self, it: int, dist_cfg: dict | None) -> None:
        self.lifecycle.evalboard_idle(it, dist_cfg)

    def _run_inspect(self, *args: Any, **kwargs: Any) -> None:
        """自动巡检的**委托点**（步骤 mixin 不能 import 本模块，否则成环）。

        保留 `trainer.loop_core.run_inspect` 作为可替换点（`trainer.loop.py` 再导出它、测试也替换它）。
        """
        run_inspect(*args, **kwargs)

    # ------------------------------------------------- 协作对象的宿主读面（P0-1）
    #
    # `IterWorkspace` 不碰宿主的私有槽位：它按 `IterWorkspaceHost` 取这几个**公开读数**。
    # 全部是 property（不是 `__init__` 里的副本）——`_traj_dir` / `node_rollout` 每轮会变，
    # 拷一份就会读到上一轮的值。

    # 写面只服务续跑种子/用例（读面仍是 property；`__init__` 不拷贝——
    # `test_host_reads_are_live_properties_not_copies` 钉的就是这条）。
    @property
    def traj_dir(self) -> Path:
        """本轮目录（`traj_root/it{it}`；`_setup` 每轮重指）。"""
        return self._traj_dir

    @traj_dir.setter
    def traj_dir(self, value: Path) -> None:
        self._traj_dir = Path(value)

    @property
    def course_fp(self) -> str | None:
        """D14 文件血缘（课程文件 sha256；`None` = 无课程）。"""
        return None if self._course_fp is None else str(self._course_fp)

    @course_fp.setter
    def course_fp(self, value: str | None) -> None:
        self._course_fp = None if value is None else str(value)

    @property
    def corpus_fp(self) -> str | None:
        """语料身份指纹（`None` 视为 `""`，语义见 `worker/cmd.corpus_fp_for_args`）。"""
        return None if self._corpus_fp is None else str(self._corpus_fp)

    @property
    def state_init(self) -> bool:
        """D14 初始化状态过滤是否开启。"""
        return bool(self._state_init)

    @property
    def node_rollout(self) -> bool:
        """本轮是否在节点采集（本地零 shard 是预期，不是配额事故）。"""
        return bool(self._node_rollout)

    @property
    def traj_root(self) -> Path:
        """轨迹根（`tmp/<课>/`；`it*` 轮目录都在下面）。"""
        return Path(self._traj_root)

    @traj_root.setter
    def traj_root(self, value: Path) -> None:
        self._traj_root = Path(value)

    @property
    def jsonl_path(self) -> Path:
        """本轮账本落点（`training_log.jsonl`）。"""
        return Path(self._jsonl_path)

    @jsonl_path.setter
    def jsonl_path(self, value: Path) -> None:
        self._jsonl_path = Path(value)

    @property
    def code_zip_path(self) -> Path:
        """本轮代码快照 zip（发布相位写；直推传输只读）。"""
        return self.remote_job.code_zip_path

    @property
    def smoke(self) -> bool:
        return bool(getattr(self.args, "smoke", False))

    @property
    def leg_abort(self) -> bool:
        return self._leg_abort

    @leg_abort.setter
    def leg_abort(self, value: bool) -> None:
        self._leg_abort = bool(value)

    def abort_leg(self) -> None:
        self._leg_abort = True

    @property
    def rotate_seed(self) -> int:
        """本轮实际用的 rotateSeed（resume 后是继承值）。"""
        return int(self._rotate_seed or 0)

    @property
    def start_it(self) -> int:
        """本课程起始轮（resume 后可能 > 1；派发侧只读）。"""
        return int(self._start_it)

    @property
    def model(self) -> object:
        """当前学生模型（`_setup` 建成；派发侧只透传，不碰方法）。"""
        return self._model

    @property
    def opt(self) -> object:
        """当前优化器（同上）。"""
        return self._opt

    @property
    def device(self) -> str:
        """训练设备串（`_setup` 解析后的 "cpu"/"cuda"；派发侧只透传）。"""
        return cast("str", self._device)

    @property
    def ref_model(self) -> object:
        """参考模型（KL 用；同上）。"""
        return self._ref_model

    @property
    def eval_at_set(self) -> set[int]:
        """显式指定的评估轮集合（空集 = 不按 eval_at 过滤）。"""
        return self._eval_at_set

    @property
    def eb_window(self) -> threading.Event:
        """EvalBoard 开窗标志（rollout 抢占时 clear）。"""
        return self._eb_window

    @property
    def eb_thread(self) -> threading.Thread | None:
        """EvalBoard 心跳线程句柄（关窗后置 None）。"""
        return self._eb_thread

    @eb_thread.setter
    def eb_thread(self, value: threading.Thread | None) -> None:
        self._eb_thread = value

    @property
    def payload_parts(self) -> ShardSegments:
        """本轮零落盘段账（`ShardSegments`；首波/补波写、远端发布读）。"""
        return self._payload_parts

    @payload_parts.setter
    def payload_parts(self, parts: ShardSegments) -> None:
        """段账写面（用例种子 / 采集簇落位共用；默认空账见 `__init__`）。"""
        self._payload_parts = parts

    @property
    def eval_thread(self) -> threading.Thread | None:
        return self._eval_thread

    @property
    def eval_gate(self) -> threading.Event | None:
        return self._eval_gate

    def land_eval_handles(
        self, thread: threading.Thread | None, gate: threading.Event | None
    ) -> None:
        self._eval_thread = thread
        self._eval_gate = gate

    def set_eval_thread(self, thread: object | None) -> None:
        self._eval_thread = cast("threading.Thread | None", thread)

    @property
    def node_rollout_sec(self) -> float | None:
        return self._node_rollout_sec

    @property
    def eval_join_sec(self) -> float:
        return self.eval_support.join_sec

    @property
    def collect_fallback(self) -> str:
        return self._collect_fallback

    @property
    def wire(self) -> object | None:
        return self.remote_job.wire

    @property
    def ledger_view(self) -> LedgerView | None:
        return getattr(self, "_ledger", None)

    def ledger_apply(self, event: dict | None) -> None:
        self._ledger_apply(event)

    @property
    def report(self) -> dict:
        """本轮采集报告（`land_collect` 落位；`IterLedger.log_report` 会消费私有传输键）。"""
        return self._report

    @property
    def last_dist_cfg(self) -> dict | None:
        return self._last_dist_cfg

    @property
    def stream_meta(self) -> dict | None:
        """stream 采集的元数据（`land_rollout` 落位；无 stream 轮为 None）。"""
        return self._stream_meta

    def commit_journal(self) -> CommitJournal:
        """PPO 提交台账（`IterSupport.commit_journal` 的公开入口；`VolumePlanner` 用）。"""
        return self.iter_support.commit_journal()

    def open_evalboard(self, it: int) -> None:
        self._evalboard_idle(it, getattr(self, "_last_dist_cfg", None))

    def set_collect_child(self, child: subprocess.Popen | None) -> None:
        self._collect_child = child

    def sync_optimizer_lr(self, lr: float) -> None:
        opt = getattr(self, "_opt", None)
        if opt is not None:
            opt.param_groups[0]["lr"] = lr

    def land_deadline(self, deadline: float | None) -> None:
        self._deadline = deadline

    def _hot_reload_course(self, it: int) -> None:
        self.iter_support.hot_reload_course(it)

    def course_iter(self, it: int) -> None:
        self.iter_support.course_iter(it)

    def _write_iter_stats(self, it: int) -> None:
        self.iter_support.write_iter_stats(it)

    def _commit_journal(self) -> CommitJournal:
        return self.iter_support.commit_journal()

    def forensics(self, tag: str) -> None:
        """取证挂点（远端发布前后各一次；实现在 `IterSupport`）。"""
        self.iter_support.forensics(tag)

    def per_stage_quota(self, it: int) -> int:
        """本轮每关配额（打包前裁剪 + PPO 截断同源；实现在 `IterSupport`）。"""
        return self.iter_support.per_stage_quota(it)

    @property
    def eval_every(self) -> int:
        """in-loop eval 的间隔轮数（`_setup` 每轮重解；`0` = 关闭）。"""
        return int(self._eval_every or 0)

    @property
    def extra_wver(self) -> str | None:
        """本轮预采快照 wver（`IterWorkspace` 写；`TrainingVolume` / `Dispatcher` 读）。"""
        return self._extra_wver

    @extra_wver.setter
    def extra_wver(self, value: str | None) -> None:
        self._extra_wver = value

    # ------------------------------------------------------ 转发壳（零逻辑）
    #
    # 轮内步骤（`RoundSteps.step_prepare_iter` / `step_course_iter`）与既有用例都按
    # `self._prepare_iter_dir(...)` / `loop._check_quota_incident(...)` 调用；壳保持这两个名字
    # 在组合根上可解析，实现只在 `IterWorkspace` 一份。`test_loop_core_tail_split` 用 AST 钉住
    # 「壳体恰好一行委派」——加逻辑进去就红。

    def remote_fail_state(self) -> RemoteFailState:
        return self.remote_fail.state()

    def reset_remote_fail(self) -> None:
        self.remote_fail.reset()

    def _abort_node_failure(self, it: int, e: BaseException, *, where: str) -> None:
        self.remote_fail.abort_node_failure(it, e, where=where)

    def _handle_remote_failure(self, it: int, e: BaseException) -> bool:
        return self.remote_fail.handle_remote_failure(it, e)

    def _bump_remote_fail(self, it: int, what: str) -> bool:
        return self.remote_fail.bump_remote_fail(it, what)

    def _push_submit_node(self, sess: RemotePpoJob, i: int) -> None:
        self.push.submit_node(sess, i)

    def _push_submit_first(self, sess: RemotePpoJob) -> None:
        self.push.submit_first(sess)

    def _push_fetch(self, sess: RemotePpoJob) -> dict:
        return self.push.fetch(sess)

    def _remote_ppo(
        self,
        it: int,
        rollout_spec: dict | None = None,
        *,
        plan_bytes: bytes | None = None,
        wait_timeout_sec: float = 0.0,
        export_path: str | Path | None = None,
    ) -> dict:
        return self.remote_job._remote_ppo(
            it,
            rollout_spec,
            plan_bytes=plan_bytes,
            wait_timeout_sec=wait_timeout_sec,
            export_path=export_path,
        )

    def _remote_ppo_publish(
        self,
        it: int,
        rollout_spec: dict | None = None,
        *,
        plan_bytes: bytes | None = None,
        wait_timeout_sec: float = 0.0,
        export_path: str | Path | None = None,
    ) -> RemotePpoJob:
        return self.remote_job._remote_ppo_publish(
            it,
            rollout_spec,
            plan_bytes=plan_bytes,
            wait_timeout_sec=wait_timeout_sec,
            export_path=export_path,
        )

    def _remote_ppo_probe(self, sess: RemotePpoJob) -> dict | None:
        return self.remote_job._remote_ppo_probe(sess)

    def _remote_ppo_fetch(self, sess: RemotePpoJob) -> dict:
        return self.remote_job._remote_ppo_fetch(sess)

    def _remote_ppo_land(self, sess: RemotePpoJob, result: dict) -> dict:
        return self.remote_job._remote_ppo_land(sess, result)

    def land_remote_iter(self, report: dict, node_rollout_sec: float) -> None:
        """整轮上云的采集报告与节点墙钟落位（报告、轮级墙钟与账本的唯一写面）。"""
        self._report = report
        self._node_rollout_sec = node_rollout_sec
        self.land_iter_ledger({"_rollout_sec": node_rollout_sec})

    def _remote_ppo_step(self, ctx: RoundContext) -> StepResult | None:  # ty: ignore[incompatible-mutable-override]
        return self.remote_drive.remote_ppo_step(ctx)

    def remote_iter(self, it: int, pairs: list[tuple[int, int]]) -> str | None:
        return self.remote_drive.remote_iter(it, pairs)

    def land_iter_ledger(self, fields: dict[str, object]) -> None:
        self.ledger.land(fields)

    def iter_ledger(self) -> IterLedgerView:
        return self.ledger.view()

    def _log_report(self, it: int, t_rollout: float) -> None:
        self.ledger.log_report(it, t_rollout)

    def _record_rollout(self, it: int) -> None:
        self.ledger.record_rollout(it)

    def _record_iteration(self, it: int) -> None:
        self.ledger.record_iteration(it)

    def _prepare_iter_dir(self, it: int) -> None:  # ty: ignore[incompatible-mutable-override]
        self.iter_ws.prepare(it)

    def _check_quota_incident(self, it: int) -> None:  # ty: ignore[incompatible-mutable-override]
        self.iter_ws.check_quota(it)

    def _maybe_dispatch_baseline_eval(self, dist_cfg: dict | None) -> None:  # ty: ignore[incompatible-mutable-override]
        self.baseline.maybe_dispatch(dist_cfg)

    def baseline_eval_state(self) -> BaselineEvalView:
        return self.baseline.state()

    def _ensure_ts_code(self, job_root: str, *, log: Callable[[str], None]) -> None:
        self.exporter.ensure_ts_code(job_root, log=log)

    def _ensure_replay_converter(
        self, job_root: str, *, log: Callable[[str], None]
    ) -> tuple[str, str]:
        return self.exporter.ensure_replay_converter(job_root, log=log)

    def export_offline_bundle(self, it: int, pairs: list[tuple[int, int]], n: int) -> None:
        self.exporter.export_offline_bundle(it, pairs, n)

    def _export_weights(self, it: int) -> None:
        self.exporter.export_weights(it)

    def ts_code_view(self) -> TsCodeView:
        return self.exporter.ts_code_view()

    def land_collect(self, report: dict, stream_meta: dict | None = None) -> None:
        """一轮采集报告落位（`report` / `stream_meta` 的唯一写面；槽位归组合根）。

        `TrainingVolume` 与 `Dispatcher` 都只经这里改写 `_report`（后者另用 `land_rollout`
        写评估侧四格）——P0-1 第五刀的前置步：把「谁来写这两个槽」从混入的私有赋值
        收成一个具名宿主入口，后续把 volume 拆成对象时对象只调这个入口。
        """
        self._report = report
        if stream_meta is not None:
            self._stream_meta = stream_meta

    def land_rollout(self, outcome: RolloutOutcome) -> None:
        """一轮采集派发的六个结果落位（`Dispatcher` 的唯一写面；槽位归组合根）。"""
        self.land_collect(outcome.report, outcome.stream_meta)
        self.land_eval_handles(outcome.eval_thread, outcome.eval_gate)
        self._collect_child = outcome.collect_child
        self._spawned_early = outcome.spawned_early

    def _eval_on_round(self, it: int) -> bool:  # ty: ignore[incompatible-mutable-override]
        return self.dispatch.eval_on_round(it)

    def _eval_policy_cfg(self) -> dict:
        return self.eval_support.eval_policy_cfg()

    def _course_stopped(self) -> bool:
        return self.eval_support.course_stopped()

    def _eval_open_threads(self) -> tuple[threading.Thread, ...]:
        return self.eval_support.eval_open_threads()

    def eval_timing(self) -> EvalTimingView:
        return self.eval_support.timing()

    def _eval_course_fp(self) -> str:
        return self.eval_support.eval_course_fp()

    def _eval_join_soft_sec(self) -> float:
        return self.eval_support.eval_join_soft_sec()

    def _sweep_eval_tail(self) -> None:
        self.eval_support.sweep_eval_tail()

    def _join_eval(self, it: int) -> dict | None:
        return self.eval_support.join_eval(it)

    def _dispatch_delayed_eval(self, it: int, dist_cfg: dict | None) -> None:
        self.eval_support.dispatch_delayed_eval(it, dist_cfg)

    def _dispatch_eval_round(self, m: int, it: int, dist_cfg: dict | None) -> None:
        self.eval_support.dispatch_eval_round(m, it, dist_cfg)

    def _eval_covered(self, m: int, summaries: dict[int, list[dict]]) -> bool:
        return self.eval_support.eval_covered(m, summaries)

    def _uncovered_eval_rounds(self) -> tuple[dict[int, str], list[int]]:
        return self.eval_support.uncovered_eval_rounds()

    def _backfill_eval_gaps(self, it: int, *, gate_idle: bool) -> None:
        self.eval_support.backfill_eval_gaps(it, gate_idle=gate_idle)

    def _drain_pending_eval(self, *, block: bool = True) -> None:
        self.eval_support.drain_pending_eval(block=block)

    def evalboard_yield(self) -> None:
        self.dispatch.evalboard_yield()

    def rollout_phase(
        self,
        it: int,
        pairs: list[tuple[int, int]],
        dist_cfg: dict | None,
        eval_on_round: bool,
        on_collect_end: Callable[..., object] | None = None,
        on_dispatch_drained: Callable[..., object] | None = None,
        on_dispatch_active: Callable[..., object] | None = None,
    ) -> None:
        self.dispatch.rollout_phase(
            it,
            pairs,
            dist_cfg,
            eval_on_round,
            on_collect_end,
            on_dispatch_drained,
            on_dispatch_active,
        )

    def _finalize_returned_shards(self, it: int) -> None:
        self.dispatch.finalize_returned_shards(it)

    def _round_mem_shards(self, it: int) -> dict[str, dict[str, int]] | None:
        return self.volume.round_mem_shards(it)

    def _volume_active(self) -> bool:
        return self.volume.volume_active()

    def _volume_stages(self, it: int) -> list[int]:
        return self.volume.volume_stages(it)

    def _volume_est_samples(self) -> int:
        return self.volume.volume_est_samples()

    def iteration_pairs(self, it: int) -> list[tuple[int, int]]:
        return self.volume.iteration_pairs(it)

    def _volume_stage_ests_map(self, it: int) -> dict[int, int]:
        return self.volume.volume_stage_ests_map(it)

    def _dispatch_volume_wave(
        self,
        it: int,
        pairs: list[tuple[int, int]],
        dist_cfg: dict | None,
        *,
        halt_event: Any = None,
        on_result: Any = None,
        pool_halt: bool = False,
    ) -> dict:
        return self.volume.dispatch_volume_wave(
            it,
            pairs,
            dist_cfg,
            halt_event=halt_event,
            on_result=on_result,
            pool_halt=pool_halt,
        )

    def _volume_journal_replay(self, it: int) -> Any:
        return self.volume.volume_journal_replay(it)

    def _volume_topup(self, it: int, dist_cfg: dict | None) -> None:
        self.volume.volume_topup(it, dist_cfg)

    def _volume_collect_continuous(self, it: int, dist_cfg: dict | None) -> None:
        self.volume.volume_collect_continuous(it, dist_cfg)

    def _volume_collect_greedy(self, it: int, dist_cfg: dict | None) -> None:
        self.volume.volume_collect_greedy(it, dist_cfg)

    def _volume_continuous_loop(self, it: int, dist_cfg: dict | None, state: Any) -> dict | None:
        return self.volume.volume_continuous_loop(it, dist_cfg, state)

    def _volume_continuous_settle(self, it: int, state: Any, combined: dict | None) -> None:
        self.volume.volume_continuous_settle(it, state, combined)

    def _dispatch_greedy_wave(
        self,
        it: int,
        pairs: list[tuple[int, int]],
        dist_cfg: dict | None,
        total: int,
        plan: Any,
        bins: dict,
        targets: dict,
    ) -> bool:
        return self.volume.dispatch_greedy_wave(it, pairs, dist_cfg, total, plan, bins, targets)

    def _greedy_budget(
        self,
        it: int,
        stages: list[int],
        targets: dict[str, int],
        args: object,
        *,
        collect_target: int,
        cap: float,
    ) -> Any:
        return self.volume.greedy_budget(
            it, stages, targets, args, collect_target=collect_target, cap=cap
        )

    def _greedy_wave_pairs(
        self,
        it: int,
        budget: Any,
        manifests: dict,
        *,
        seed_salt: int,
        collect_target: int,
    ) -> list[tuple[int, int]] | None:
        return self.volume.greedy_wave_pairs(
            it,
            budget,
            manifests,
            seed_salt=seed_salt,
            collect_target=collect_target,
        )

    def _greedy_settle(
        self,
        it: int,
        quota: Any,
        targets: dict[str, int],
        *,
        stopped_no_games: bool,
    ) -> None:
        self.volume.greedy_settle(it, quota, targets, stopped_no_games=stopped_no_games)

    def _greedy_scan(self, it: int) -> Any:
        return self.volume.greedy_scan(it)

    def volume_view(self) -> VolumeView:
        return self.volume.volume_view()

    def greedy_view(self) -> GreedyView:
        return self.volume.greedy_view()

    def remote_ppo(
        self,
        it: int,
        rollout_spec: dict | None = None,
        *,
        plan_bytes: bytes | None = None,
        wait_timeout_sec: float = 0.0,
        export_path: str | Path | None = None,
    ) -> dict:
        """远端 PPO 的**宿主公开入口**（`BundleHost` 用；调用时解析 `_remote_ppo`，patch 不失效）。"""
        return self._remote_ppo(
            it,
            rollout_spec,
            plan_bytes=plan_bytes,
            wait_timeout_sec=wait_timeout_sec,
            export_path=export_path,
        )
