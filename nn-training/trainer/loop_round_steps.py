"""loop_round_steps —— 轮内 13 步的实现（R2c-3，plan/r2-loop-task-queue §3/§4）。

轮体（原 `run_one_round` 的那 190 行顺序脚本；S4 第十九刀起该方法住 `trainer/loop_lifecycle.py`）
在这里被切成 13 个方法：
一步一方法、一步一个 `RoundContext` 入参。切法**不是重新设计控制流**——除下面两处刻意
差异，每一行都是从轮体逐字搬来的，顺序与分支条件逐条保留：

1. **轮内局部量提成 `ctx.*`**（`pairs` / `dist_cfg` / `t_rollout` / `seg` / 会被整段推进的
   `it` / `eval_on_round` / `eval_rec`）：步骤之间必须共享它们，而它们**不能**长在引擎实例上
   （§2.2 无隐藏状态；单进程多课程会互相覆盖）。
2. **`break` / `return` / `it -= 1` → `StepResult`**：由驱动器施加（组合路径 = `run_one_round`
   的循环；细粒度路径 = `Supervisor` 的队列）。

**为什么一步一方法而不是一段块**：调度器要能「跑一半、让位、回来接着跑」。粒度只决定让位点
的密度，不改变语义——`run_one_round` 的步骤序列与细粒度路径**同一张表**（`loop_round.STEP_ORDER`
× `STEP_METHOD`），所以两条驱动不可能漂移。

**这里的方法不得自己决定「等外部」**（那是世界的事，由驱动器认）：步骤只返回「干完了 /
本轮该停了」。谁在等什么由 `LoopRunner` 读事实决定（远端回传到没到、eval 尾巴结没结）。
"""

from __future__ import annotations

import hashlib
import json
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, replace
from pathlib import Path
from typing import TYPE_CHECKING, Any

import common.distribution
import common.runtime
from common import jsonc
from common.log import log
from common.proc import TOOLCHAIN
from common.protocol import RUN_SEGMENT_DEFAULT_ITERS
from remote import weights_standard
from trainer.loop_hold import HoldFacts, course_hold_facts
from trainer.loop_steps import (
    BundleExportedError,
    SmokeVoidRoundError,
    node_volume_conflict,
    rollout_source,
    run_segment_iters,
)
from trainer.rollout_phase import join_precollect_child, precollect_ready, spawn_next_collect
from worker.config import course_key_of, global_corpus_fmt, resolve_course_quota
from worker.eval_gate import eval_gate
from worker.events import (
    CorpusFmtSwitch,
    log_iter_error,
    scan_corpus_fmt,
    write_corpus_fmt_switch,
)
from worker.loop_round import (
    COLLECT_HELD,
    COLLECT_LOCAL,
    COLLECT_NODE,
    FALLBACK_HOLD_STALE,
    ROUND_BUNDLE_EXIT,
    ROUND_HELD_EXIT,
    ROUND_NEXT,
    ROUND_RETRY,
    ROUND_SMOKE_STOP,
    ROUND_STOP,
    STEP_METHOD,
    STEP_ORDER,
    RoundContext,
    RoundOutcome,
    StepResult,
    finish,
    resolve_collect,
)
from worker.loop_tasks import ROUND_TASKS
from worker.option_low_gate import (
    FULL_PER_STAGE,
    SEED0,
    SENTINEL_PASS_STREAK,
    SENTINEL_PER_STAGE,
    ClusterGateSpec,
    GateDeferredError,
    GateOutcome,
    GateRunSpec,
)
from worker.option_low_gate import (
    decide as option_low_decide,
)
from worker.option_low_gate import (
    run as option_low_run,
)
from worker.option_low_gate import (
    run_cluster as option_low_run_cluster,
)
from worker.option_low_gate import (
    run_local_rows as option_low_run_local_rows,
)
from worker.option_low_gate import (
    summary_row as option_low_summary_row,
)

if TYPE_CHECKING:
    from trainer.loop_ledger import IterLedgerView


@dataclass(frozen=True)
class StepsPorts:
    """轮内步骤与「外部事实」的两件缝（P0-8，2026-12-04）。

    `hold_facts` = 这门课现在归谁（hub 直问 ∨ 控制文件缓存；每轮一次）；
    `load_dist_config` = 节点 / 并发配额读取（每轮一次）。两者都是**环境读数**，原先只能
    `monkeypatch.setattr(lrs, "course_hold_facts", …)` / 改 `lrs.common.distribution` ——
    后者是全仓共享的模块对象，假配置会漏进同时在跑的 check。

    缺省 `None` ⇒ 调用时回退模块全局，既有 patch 一条不失效。
    """

    hold_facts: Callable[..., HoldFacts] | None = None
    load_dist_config: Callable[[], dict | None] | None = None


#: 生产缺省端口（调用时解析）。
STEPS: StepsPorts = StepsPorts()

#: 被接管课的**唯一**执行者指路（日志/报错共用一句，免得几处各写一份说法）。
#: 背景：半离线整段腿（发一份 `kind=run` 队列项、本机等 8h）2026-09-25 退役；
#: ★M2 起判据换成 hub 的 hold（进度活性），不再看 rl-config 的 `rollout_src=run`。
HELD_LEG_HINT = "battle.offline.ipynb（/offline/tasks 清单 → /offline/task-pack 取包 → 跑完回传）"

#: 「本课被接管」的**人读原因**（★M2）——日志、`ROUND_HELD_EXIT` 的 detail 与控制台
#: 「在等什么」共用同一句（plan §3-M2 定稿文案；三处各写一份必然漂移）。
HELD_WAIT_HINT = "云机接管中：自主 worker 正在跑这段（15 分钟无回传自动恢复协作派发）"


@dataclass
class _OlGateJob:
    """一次**在后台跑**的 option-low G3 门禁（2026-12-02 异步化）。

    为什么需要这个对象：门禁 300s 若留在轮内同步跑，就卡在「本轮 PPO 完成」与「下一轮
    rollout 开始」之间，rollout 硬被推后。

    分工（2026-12-02 二次修正，it15 事故）：
    - **数据面**（`eval_log.jsonl` 的逐局 `eval` 行 + `eval_summary` 行）= 纯追加、与轮次
      状态机无关 ⇒ 后台线程拿到 `outcome` 的当拍就写（`job.booked`）。写失败由主线程兜底。
    - **控制面**（`decide` / 哨兵连击 / 停车）仍只在主线程做，状态机不进线程。
    """

    it: int
    kind: str
    local_out: Path
    cluster_out: Path
    course_fp: str
    #: 提交那一刻的本轮读数（收割时 `iter_ledger()` 可能已经翻页，不能再读）。
    entropy: float | None = None
    thread: threading.Thread | None = None
    outcome: GateOutcome | None = None
    deferred: bool = False
    error: str = ""
    #: 数据面已落盘（后台线程自己写，或主线程兜底补写成功）。
    booked: bool = False
    book_error: str = ""


def _ol_iter_id(it: int) -> str:
    """门禁任务的 iterId：优先取控制台 RUN_ID（与派发队列同源），缺失时用 `gate.<it>`。"""
    try:
        from trainer.dispatch_queue import RUN_ID

        return f"{RUN_ID}.{it}"
    except (ImportError, AttributeError):
        return f"gate.{it}"


def _host_path(host: object, name: str) -> Path:
    """读宿主的**公开**路径读数（`traj_root` 等 property），缺失即点名字报错。

    这些读数只由组合根（`TrainingLoop`）提供；本类不碰私有槽（P0-8：镜像字段收成公开名）。
    未走 `_setup` / 没给公开读数的替身不该走到轮内步骤——报错点名字比
    `AttributeError('_traj_root')` 好查，也把「替身只该镜像公开读数」写进运行期。
    """
    value = getattr(host, name, None)
    if not isinstance(value, (str, Path)):
        raise AttributeError(f"宿主缺少公开读数 {name}（替身要给公开属性，不要镜像私有槽）")
    return Path(value)


def _ol_local_bun(bun: str | Path) -> str:
    """本机 bun 版本（节点能力门用）；拿不到就空串（不因此跳过集群腿）。"""
    try:
        return TOOLCHAIN.bun_version(str(bun))
    except (OSError, ValueError):
        return ""


class RoundSteps:
    """轮内 13 步（mixin；与 `TrainingSteps` / `TrainingGuards` 以 `self.*` 共享引擎状态）。

    MRO 里排在最前（`TrainingLoop(RoundSteps, TrainingSteps, TrainingGuards)`）：它只定义
    `step_*` 与本文件新引入的名字，不与既有方法重名。

    采集簇（`trainer/loop_volume.py::VolumePlanner`，P0-1 第五刀）= 动态采集（按样本量）编排：
    本类的 `step_course_iter`（`iteration_pairs`）与 `step_rollout`（`_volume_active` /
    `_volume_collect_continuous` / `_volume_collect_greedy`）是那一簇的**全部生产入口**，
    经协作对象（或组合根上的一行壳）调用——本类已无基类。
    （`step_volume_topup` 是保留的**空步**：离散补波退役于 VOLUME_RULE_V2，它不调那一簇。）
    """

    #: 采集协作对象（P0-1 第五刀）：装配在 `TrainingLoop.__init__`，本类只经它调采集簇。
    volume: Any
    #: 组合根上的旧名转发壳（生产经 MRO 解析到它们；本类不持有实现）。
    iteration_pairs: Any
    _volume_active: Any
    _volume_collect_continuous: Any
    _volume_collect_greedy: Any

    # 依赖的 TrainingLoop 实例属性（声明类型供 mypy/阅读；实际赋值在 TrainingLoop）
    args: Any
    bun: Any
    # `total`（宿主的展示用字符串：`"0"` / `"∞"` / str(iters)）不是数字——见 loop_core 的赋值。
    #: G3 后台门禁（2026-12-02 异步）：每次最多一个 job，收割后清空。懒初始化。
    _ol_gate_job: _OlGateJob | None
    #: 门禁线程域（`Runtime.thread` 起的那条属于它；收割时 `close(wait=False)`）。
    _ol_gate_rt: common.runtime.Runtime | None
    #: G3 两条腿的注入点（组合根可替换；生产 = `worker.option_low_gate` 的模块函数）。
    ol_gate_cluster: Callable[[ClusterGateSpec], GateOutcome | None] | None = None
    ol_gate_local: Callable[[GateRunSpec], GateOutcome | None] | None = None
    _traj_dir: Any
    _jsonl_path: Any
    #: 为什么**不**在这里声明宿主的 `jsonl_path` / `traj_root` / `course_fp` / `corpus_fp`：
    #: 它们是 `TrainingLoop` 上的 property（`trainer/loop_core.py`，读面全部是活读数），mixin 里写
    #: `jsonl_path: Path` 会被 mypy 判「writeable attribute 覆盖 read-only property」，
    #: 写成 `Any` 又要抬 `tests/golden/any_baseline.json`。⇒ 统一走 `getattr(self, …, None)`
    #: （未走 `_setup` 的替身拿到的就是 None）。替身只该镜像这份**公开**读数——本类不碰
    #: `_traj_root` / `_course_fp` 私有槽（P0-8：把镜像字段收成公开名）。
    _last_dist_cfg: dict | None
    _collect_child: Any
    #: 收工原因（★2026-10-15）：本文件是 `_leg_abort` 的唯一读点 ⇒ 在这里兜底记因
    #: （`self._stop_cause or "leg_abort"`，先到先得）；初值在组合根 `TrainingLoop.__init__`。
    _stop_cause: str
    _stop_detail: str
    _hot_reload_course: Any
    course_iter: Any
    # 随基类继承而来、**不**在这里声明为 `Any` 的那些（声明会遮住基类实现，mypy 也会报不兼容）：
    #   · 动态采集的四个入口（`iteration_pairs` / `_volume_active` / `_volume_collect_continuous`
    #     / `_volume_topup`）—— 基类 `TrainingVolume`（`trainer/loop_volume.py`，S4 第十八刀）
    #   · 本轮派发与让位（`rollout_phase` / `_eval_on_round` /
    #     `evalboard_yield`）—— 2026-11-28 起是协作对象 `Dispatcher`（P0-1 第四刀）
    #   本轮目录与产出健康（`_prepare_iter_dir` / `_check_quota_incident`）自 2026-11-28（P0-1）
    #   起**不再**是基类：住在协作对象 `trainer/loop_iter_dir.py::IterWorkspace`，本类经组合根
    #   上的一行转发壳调用（`self` 在组合实例上解析，与搬家前逐字相同）。
    # P0-1 第四刀：派发簇的三条手现在是组合根上的壳 ⇒ 本类按「借来的方法」声明（mypy 可见）。
    rollout_phase: Callable[..., None]
    _eval_on_round: Callable[[int], bool]
    evalboard_yield: Callable[[], None]
    _evalboard_idle: Any
    export_offline_bundle: Any
    remote_iter: Any
    #: in-loop 评估链的组合根入口（`_join_eval` / `_drain_pending_eval` 同簇）——实现在
    #: `trainer/loop_eval.py::EvalSupport`，经组合根一行壳调用。
    _dispatch_delayed_eval: Any
    _log_report: Any
    iter_ledger: Callable[[], IterLedgerView]
    #: 停车原因落账（`option_low_gate` 的 pass/collapse 与既有硬边界共用）。
    record_stop: Callable[[str, str], None]
    #: 远端 PPO 的三相驱动（实现在 `TrainingSteps`）：`None` = 已收口，否则 = 让位/停车。
    _remote_ppo_step: Callable[[RoundContext], StepResult | None]
    #: 接管等待的**去重文案**（★M2；声明在 `loop_core` 的构造器里）。
    _held_note: str
    #: 降级的去重键（`CollectPlan.fallback`；`""` = 没降级 ⇒ 下次掉线能再喊）。
    _fallback_note: str
    #: 本轮降级原因（写进 `iteration` 事件；`""` = 没降级）。
    _collect_fallback: str
    _export_weights: Any
    #: 协作对象 `IterWorkspace` 的两个**转发壳**住在组合根（2026-11-28，P0-1 第一刀）——
    #: 本类按组合根解析 `self._prepare_iter_dir(...)`，与搬家前逐字相同。
    _prepare_iter_dir: Callable[[int], None]
    _check_quota_incident: Callable[[int], None]
    #: it0 基线的转发壳（协作对象 `BaselineEval`，2026-11-28，P0-1 第二刀）。
    _maybe_dispatch_baseline_eval: Callable[[dict | None], None]
    _join_eval: Any
    _record_rollout: Any
    _record_iteration: Any
    _write_iter_stats: Any
    #: 零落盘（`trainer/loop_dispatch.py`）：轮末写本轮回传 shard 的分关账。
    _finalize_returned_shards: Any
    _rotate_cleanup: Any
    _auto_inspect: Any
    _run_inspect: Any
    _breaker: Any
    _stop_loss: Any
    # §5 干烧熔断（结果面，loop_guards.TrainingGuards）
    _kickstart_burn: Any
    _paired_kill: Any
    _gate: Any
    _budget_hard_cut: Any
    _consec_fail: int
    _leg_abort: bool
    _node_rollout: bool
    #: 本轮节点侧采集墙钟；None = 本轮不在节点采集（本地轮）。
    _node_rollout_sec: float | None
    _spawned_early: Any
    _stream_meta: Any
    _report: dict
    _train_sec_total: float
    _train_samples_total: float
    #: R2a：写入账本后把事件并入 `LedgerView` 的钩子（实现在 TrainingGuards）。
    _ledger_apply: Any

    # --------------------------------------------------------- 让位判据（R2c-3）

    def precollect_ready(self, it: int) -> bool:
        """本轮预采是否已可开训（**非阻塞**；单进程调度器据此决定要不要让位）。

        这是「长等待真让位」三处里的**预采**一处。语义边界刻意很窄：它只回答
        「现在能不能往下走」，**不消费句柄**——消费（置空）始终只在 `step_precollect_join`
        一处发生，否则「问一句」就变成有副作用了。

        组合路径（`run_one_round`）不需要它：那条路没人接手，步骤内部的循环等就是了。
        """
        return precollect_ready(
            getattr(self, "_collect_child", None),
            _host_path(self, "traj_root"),
            it,
            self.args,
            course_fp=getattr(self, "course_fp", None),
        )

    # ------------------------------------------------------------- 步骤序列

    def round_steps(self) -> list[Any]:
        """本轮步骤序列（**现算**，不缓存）：表是唯一顺序来源，改一处即两条驱动同步。

        缓存一份到实例上会让「表改了但进程里的旧列表还在」成为可能——正是要避免的漂移。
        """
        return [getattr(self, STEP_METHOD[kind]) for kind in STEP_ORDER]

    # ----------------------------------------------------------- ① 预采消费

    def step_precollect_join(self, ctx: RoundContext) -> StepResult | None:
        """消费上一轮的预采子进程句柄（**必须早于 `step_prepare_iter`**）。

        依赖方向是硬的：预采子进程产出的是本轮 `it{it}` 的 shard，而 `_prepare_iter_dir`
        靠 `completed_pairs` 看盘决定「保留续跑」还是「清场重建」——先清场再落盘就把预采
        整个作废（白烧一轮采集）。原轮体里这次 join 坐在 `run()` 的循环头（即 prepare 之前），
        位置一致。

        幂等：句柄已被消费（`None`）⇒ 立即返回——所以 `run()` 循环头那次 join 之后，
        轮内这次调用是**无副作用的 no-op**；细粒度驱动器则靠它。
        """
        self._collect_child = join_precollect_child(
            self._collect_child,
            _host_path(self, "traj_root"),
            ctx.it,
            self.args,
            course_fp=getattr(self, "course_fp", None),
        )
        return None

    # ------------------------------------------------------------- ② 清场

    def step_prepare_iter(self, ctx: RoundContext) -> StepResult | None:
        """本轮目录就位（断点感知：已有同 wver 完整 shard 则保留续跑，否则清空重建）。"""
        # ★ 2026-10-15（离线 delta 事故的读侧落地）：本轮的**第一件事实**是权重指纹
        #   （下一行 `_prepare_iter_dir` 就按它判 resume），所以落地必须坐在它前面 ——
        #   活动权重指针可能刚被离线腿写进一份 delta 容器（hub 只做原样落位），此后整轮的
        #   wver / 推给 sampler 的字节 / 本机 PPO 装载 / 发布给 hub 的 init 都吃这一个文件。
        #   幂等且便宜：整份只读 4 字节（稳态等于零额外 IO）。
        weights_standard.ensure_standard_weights(self.args.out, log=log)
        self._traj_dir = _host_path(self, "traj_root") / f"it{ctx.it}"
        self._prepare_iter_dir(ctx.it)
        return None

    # --------------------------------------------------------- ③ 课程热加载

    def step_hot_reload(self, ctx: RoundContext) -> StepResult | None:
        """课程热加载（§2026-09-13-hot-reload）：rollout 前重读课程文件——非语料编辑下一
        iter 应用；语料身份编辑拒绝 + 控制台横幅 + 沿用启动配置。"""
        self._hot_reload_course(ctx.it)
        return None

    # --------------------------------------------------- ④ 本轮事实（M1c 上下文）

    @property
    def fallback_note(self) -> str:
        """最近一次已落日志的降级原因（去重键；用例种子可写，生产只看不猜）。"""
        return str(getattr(self, "_fallback_note", "") or "")

    @fallback_note.setter
    def fallback_note(self, value: str) -> None:
        self._fallback_note = value

    def step_course_iter(self, ctx: RoundContext) -> StepResult | None:
        """本轮课程上下文 + 一切「每轮热读一次」的事实，全部写进 `ctx`。

        含：M1c 上下文（holder + ppo_schedule，**先于任何 shard 加载**）、(stage, seed) 批次、
        dist 配置、本机配额、采集模式与整段长度、以及 `--export-bundle` 的全离线导出决策
        （导出后 `BundleExportedError` 让本轮干净退出——本轮不训练）。
        """
        args = self.args
        it = ctx.it
        self.course_iter(it)
        log(f"[run_rl] === iteration {it}/{getattr(self, 'total', '?')} ===")
        ctx.pairs = self.iteration_pairs(it)
        # 动态读取节点配置（每轮一次）：有 enabled 节点 → 队列调度模式；
        # nodes=[] / 文件缺失 → 现有纯本地路径零改动（字节一致回归基线）。
        dist_cfg = (STEPS.load_dist_config or common.distribution.load_dist_config)()
        self._last_dist_cfg = dist_cfg
        ctx.dist_cfg = dist_cfg
        # 本机并发配额热读（每轮一次，改 rl-config 下一轮即生效，无需重启）。
        # 多课程（plan multi-course-parallel-training P4-W1 / §3.4）：
        # `courses.<课>.{workers,local_slots}` 优先、`rl.*` 回退（纯解析在
        # biz.config::resolve_course_quota，torch-free 可单测）。原语义保留：
        # CLI 显式 --local-slots 同样被 rl-config 覆盖（SSOT），0 = 关闭本机直跑
        # （2026-09-09 语义统一），无 key 不覆盖。workers 被课程配额改写时打响亮
        # 行——「课程声明 8、实跑 4」的分叉必须有人可见（DoD 断言该行）。
        args.workers, args.local_slots, _quota_line = resolve_course_quota(
            dist_cfg, course_key_of(args), args.workers, args.local_slots
        )
        if _quota_line:
            log(_quota_line)
        ctx.t_rollout = time.time()
        # yield：rollout 抢占集群 —— 关 evalboard 窗，在途 B/C 局停派新 seed。
        self.evalboard_yield()
        self._node_rollout_sec = None
        # 每轮采集报告重置：volume continuous 若把本轮 combine 进上一轮
        # _report，pure_collect 起点会被钉在历史波（§adopt_volume_report）。
        self._report = {}
        self._stream_meta = None
        # 本轮是否派发干净评估：**求值一次**并共享（原轮体在 rollout 调用点内联求值，
        # 同一 it 上是纯函数，故拆出来不改变行为）。
        ctx.eval_on_round = self._eval_on_round(it)
        # ★ 采集模式由 `resolve_collect_mode` **一处**裁决（被接管 > 整轮上云 > 本机采样）：
        #   R2c-3 拆 13 步时这里只算了 `ctx.seg` 而没翻 `collect_mode`，于是 kind=run 分支
        #   不可达（表面正常：本机照常采样、账本照常记账，只是云机永远领不到整段）。
        #   段长与来源的先后也必须在同一处对齐。
        #
        # ★ 2026-09-25（退役「半离线整段」腿，`plan/online-offline-role-routing.plan.md` §7）：
        #   被接管的课不再由本机派发——不采样、不发队列项、不等待。执行者是云机（取任务包
        #   接手），产物回传后在控制台「导入产物」即推进本机账本。本机侧到此干净收官。
        #
        # ★M2（plan/worker-type-dispatch-model §3-M2）：「被接管」不再是配置声明，而是**每轮
        #   边界问一次事实**（`trainer/loop_hold.course_held`：hub 直问 ∨ 控制文件缓存；
        #   ≤3s、异常全消化）——这是本模块唯一新增的轮边界 IO。
        src = rollout_source(args)
        ctx.seg = run_segment_iters(args)
        # ★★ A2（2026-11-17，plan/replay-corpus.plan.md §2）：**语料格式在轮边界裁决一次**。
        # 判据不是"用户想要什么"，而是"rollout 与 PPO 是否同一台机器"——
        #   · `kind=ppo`（本机/节点 rollout → **远端** PPO）：语料要上路 ⇒ replay 有收益；
        #   · `kind=iter`（`rollout_src=node`：节点自己 rollout + PPO）与 `kind=run`
        #     （`--export-bundle` 离线包）：同机 ⇒ **零 wire 收益**，转换只白烧 CPU，
        #     且节点盘上从此没有 obs（任何同机读 shard 的工具都会断）。
        # 为什么在**这里**：`args` 是下游唯一事实源（`build_rollout_cmd` 的 argv、
        # dispatch 的 `corpusFmt`、`begin_payload_parts` 的段身份、`publish_job` 的 manifest
        # 全读它）。在这里改一次，四处自动同源；散在各处判会漂（段身份与 manifest 打架
        # 就是 `take()` 失配 → 零落盘轮 SystemExit）。
        # 为什么**不是**沉默改写：显式写了 replay 却被降级，必须有一行日志（去重），
        # 否则「我明明开了 replay」会变成一句没人能解释的话。
        self._resolve_corpus_fmt(src, it)
        # M3/接管：node 时本机**完全不采样**（也不预采/不补波），由 `remote_iter`
        # （kind=iter）派发；被接管的课本机什么都不做。eval 不动（仍在本地 hub 跑，§5.4）。
        # ★ 2026-10-23（plan/offline-hold-stale-fallback §2/§3-S1）：降级是**正交事实**，
        #   不是第四个采集模式。`_node_rollout` 决定「本机跑不跑 PPO」，所以它只认
        #   `mode != COLLECT_LOCAL`——降级轮必须回本机 PPO（否则 iter 涨、权重不变）。
        #   `facts.lapsed` 只来自 hub 的显式 `state=="stale"`（控制台缓存没资格判掉线）。
        facts = (STEPS.hold_facts or course_hold_facts)(args)
        volume_note = node_volume_conflict(args, source=src)
        plan = resolve_collect(
            src,
            ctx.seg,
            held=facts.held,
            lapsed=facts.lapsed,
            node_ok=not volume_note,
        )
        ctx.collect_mode = plan.mode
        ctx.collect_fallback = plan.fallback
        self._collect_fallback = plan.fallback
        # 写私有槽（本机 PPO 判据的唯一事实源）；读面走宿主的公开属性 `node_rollout`。
        node = plan.mode != COLLECT_LOCAL
        self._node_rollout = node
        ctx.node_rollout = node
        self._note_collect_fallback(plan.fallback, facts.silent_sec, volume_note)
        if getattr(args, "export_bundle", ""):
            # 全离线导出：本轮**不训练**——把 it..it+n-1 打成可上传云机的任务包后退出。
            if ctx.seg == 0:
                # ★ 2026-10-15（J1，P1-1）：这条闸管的是**段长**（`--run-iters`），不是课程
                #   `iters`，所以 J1 之后**依然有效**（无限课也得说清一段多长）。
                #   文案随 J1 改：`<0` 在课程无限时不再意为「直到课程末尾」而是「**一段**
                #   （缺省段长；2026-11-22 起没有上界）」。
                raise SystemExit(
                    "[run_rl] --export-bundle 需要 --run-iters 说明整段长度"
                    "（>0 = N 轮；<0 = 到课程末尾，课程无限时 = 一段"
                    f"（缺省 {RUN_SEGMENT_DEFAULT_ITERS} 轮，没有上界））"
                )
            self.export_offline_bundle(it, ctx.pairs, ctx.seg)
        if ctx.collect_mode == COLLECT_HELD:
            # 不是失败：不落 iter_error、不计连击（在 `round_failure` 里另行开路）。
            # ★P1-1（plan §3.5，五轮 P1-D）：接管 = **等待**不是收官 ⇒ 本轮留队、
            # 每 `poll_interval` 重问一次，而这段日志就在重问路径上 ⇒ **同一状态
            # 只喊一次**（`_held_note` 去重）；否则比今天更吵。
            note = (
                f"[run_rl] it{it}: 本课**被接管** —— 云机（自主 worker）正在跑这一段"
                "（等待接管解除；云机取包链："
                f"{HELD_LEG_HINT}；产物回传后在控制台「导入产物」即推进本机账本"
                + (
                    ""
                    if ctx.seg
                    else "；本课没写 run_iters——导出包请用控制台的「导出任务包」，它自带 -1"
                )
                + "）"
            )
            if note != getattr(self, "_held_note", ""):
                log(note)
                self._held_note = note
            return finish(ROUND_HELD_EXIT, HELD_WAIT_HINT)
        return None

    def _resolve_corpus_fmt(self, src: str, it: int) -> None:
        """A2：**同机腿强制 `full`**，其余听请求（每轮边界重算，`args` 是共享可变体）。

        判据（plan/replay-corpus.plan.md §2 原文）：「同机没有 wire 收益，转换只会白烧 CPU」。
        ⇒ 只有 `kind=ppo`（本机/节点 rollout → 远端 PPO）允许 `replay`：

          | 轮形态 | rollout 在 | PPO 在 | replay |
          |---|---|---|---|
          | `rollout_src=local`（默认） | 本机/采样节点 | hub 上的 worker | ✅ |
          | `rollout_src=node`（kind=iter） | 节点 | **同一台节点** | ❌ 强制 full |
          | `--export-bundle`（kind=run） | 节点 | **同一台节点** | ❌ 强制 full |

        ★ 2026-11-30（plan/intent-replay-corpus.plan.md D5）：**intent 线不再强制 full**。
        原先那条降级（「semi-MDP 语料没有 replay 转换器，导出器恒 full」）在本 plan P0/P1
        落地后不成立：导出器能只产 replay、`replay-to-shard.ts` 能按 shard 自判 intent 模式
        重建 obs/scalars、Python 侧认 `intent_replay_shard_files()`。
        ⇒ 判据收敛成一条：**rollout 与 PPO 是不是同一台机器**（与 per-tick 完全同源）。

        改的是 `args.corpus_fmt`（而不是某个局部变量）：下游四处**都读它**——`build_rollout_cmd`
        拼 argv、dispatch 的 `corpusFmt` 查询参数、`begin_payload_parts` 的段身份、`publish_job`
        的 manifest。任一处漏判都会让段身份与 manifest 打架（`take()` 失配 → 零落盘轮 SystemExit）。
        原始请求存进 `args._corpus_fmt_req`：本函数可重入（每轮都调），必须从**请求**而不是
        上一轮的**结果**起算，否则一次降级会把整门课永久钉在 full。

        `it` 只服务切换锚（`_note_corpus_fmt_switch`）：形态真的变了要落一行账。
        """
        args = self.args
        base = str(
            getattr(args, "_corpus_fmt_req", "") or getattr(args, "corpus_fmt", "full") or "full"
        )
        args._corpus_fmt_req = base
        # ★ 2026-11-20（用户：控制台首页「采样格式 auto | full | replay」）：全局档**压过课程**
        #   ——它就是为了「网络差时全平台切 replay」而存在。每轮边界重读 rl-config（见
        #   `worker.config_file.global_corpus_fmt`）⇒ 训练途中切换，下一轮生效；切回 auto
        #   即恢复课程自己声明的值（`_corpus_fmt_req` 始终存**课程请求**，不被全局污染）。
        g = global_corpus_fmt()
        req = g if g in ("full", "replay") else base
        if (
            g in ("full", "replay")
            and g != base
            and g != getattr(self, "_corpus_fmt_global_note", "")
        ):
            self._corpus_fmt_global_note = g
            log(f"[run_rl] 语料格式：控制台全局档 {g} 压过课程请求 {base}")
        same_machine = src == "node" or bool(getattr(args, "export_bundle", ""))
        want = "full" if same_machine else req
        # 切换锚的 `why`（谁把形态变成这样的）：同机降级 > 全局档 > 课程自己。
        why = "course"
        if same_machine and req != "full":
            why = "same_machine"
        elif g in ("full", "replay") and g != base:
            why = "global"
        if want != req and want != getattr(self, "_corpus_fmt_note", ""):
            self._corpus_fmt_note = want
            log(
                f"[run_rl] 语料格式：请求 {req} 被降级为 {want} —— "
                f"rollout_src={src or 'local'}"
                f"{'/--export-bundle' if getattr(args, 'export_bundle', '') else ''}"
                " 是**同机** rollout+PPO（kind=iter/run）：语料不上路、replay 零收益，"
                "且节点盘上不再有 obs（同机读 shard 的腿会断）"
            )
        args.corpus_fmt = want
        self._note_corpus_fmt_switch(it, want, why, src)

    def _note_corpus_fmt_switch(self, it: int, want: str, why: str, src: str) -> None:
        """形态**真的变了**就在本轮边界落一行 `corpus_fmt_switch`（plan §5/P2 的切换锚）。

        为什么必须有这一行（用户已定「两课不重开」）：`hier-option-def` / `hier-option-3x4`
        在**现有** `out`/`traj` 上原地从 full 切到 replay ⇒ 同一本账本里出现形态断代。
        §15.5（改语料语义 = 新实验/新 `out`）的豁免理由（C1：两种形态对 PPO 是逐字节同一份
        输入）只有**能指出断代发生在哪一轮**时才可复核；否则「it194 前后能不能相减」只能靠
        人记着（正是计划散文里的那种失效）。

        判据分两段（进程内 / 跨重启）：
          * 进程内 —— 上一轮的值就在 `self._corpus_fmt_eff`；
          * 进程启动的第一轮 —— 从账本尾部回读（`worker.events.scan_corpus_fmt`，一轮一次
            IO）：`fmt` 读不到（旧账本还没有锚点）⇒ `from: null`——那是**不知道**，不是
            「没变」；`trained=False`（账本里还没有任何 `iteration`，纯新 `traj`）⇒ 不写，
            新纪元没有断代。

        OSError 静默：观测写失败不该让本轮不可跑（与 `log_iter_error` 同口径）。
        """
        path = getattr(self, "jsonl_path", None)
        if path is None:
            # 未走 `_setup` 的替身（老测试直接构造 mixin）没有账本落点：观测跳过，训练照跑。
            return
        prev = getattr(self, "_corpus_fmt_eff", None)
        trained = prev is not None
        if prev is None:
            state = scan_corpus_fmt(path)
            prev, trained = state.fmt, state.trained
        self._corpus_fmt_eff = want
        if prev == want:
            return
        if not trained:
            return  # 新纪元（账本里还没有任何一轮）：没有断代可记
        try:
            event = write_corpus_fmt_switch(
                CorpusFmtSwitch(
                    jsonl_path=path,
                    it=it,
                    prev=prev,
                    want=want,
                    why=why,
                    mode=str(getattr(self.args, "mode", "") or ""),
                    collect=str(src or "local"),
                    course_fp=getattr(self, "course_fp", None),
                    corpus_fp=getattr(self, "corpus_fp", None),
                )
            )
        except OSError:
            log(f"[run_rl] 语料格式切换锚落盘失败（{want}）；账本里将缺一条断代，继续跑")
            return
        log(
            f"[run_rl] 语料格式切换：{prev or '未知'} → {want}（it{it}，why={why}）"
            + ("；切换首轮要求全量对账 PASS 才允许与切换前读数相减" if want == "replay" else "")
        )
        apply = getattr(self, "_ledger_apply", None)
        if apply is not None:
            # 未走 `_setup` 的替身（老测试直接构造 mixin）没有这个 sink：观测永不阻断训练。
            apply(event)

    def _note_collect_fallback(
        self, fallback: str, silent_sec: float | None, volume_note: str
    ) -> None:
        """降级时喊一行（每门课每进程/引擎重建一次；`fallback` 变了才再喊）。

        去重键 = **原因**而不是整句：静默分钟数每轮都在变，拿整句去重会让日志每轮刷一行。
        引擎被 serve 驱逐重建（`plan/pinned`，2026-10-02 事故的产物）后属性丢失 ⇒ 再喊一次，
        这是想要的（新引擎的输出读面不该静默地少一句）。
        """
        if not fallback:
            self.fallback_note = ""
            return
        if fallback == self.fallback_note:
            return
        self.fallback_note = fallback
        course = getattr(self.args, "course_name", "") or "?"
        if fallback == FALLBACK_HOLD_STALE:
            mins = "未知" if silent_sec is None else f"{max(0.0, silent_sec) / 60:.0f}"
            log(
                f"[serve] {course}: 云机接管已静默 {mins} 分钟（>900s）⇒ 本课改由本机 rollout"
                "（配置仍是 node；云机回来后需重开课才切回上云）"
            )
            return
        log(
            f"[serve] {course}: {volume_note or 'node 路径不可用'} ⇒ 本课改由本机 rollout"
            "（配置仍是 node）"
        )

    # ------------------------------------------------------------- ⑤ 采集

    def step_rollout(self, ctx: RoundContext) -> StepResult | None:
        """采集（按 `ctx.collect_mode` 分流）：

        · `node`（整轮上云）：发 kind=iter job，本机不采样；
        · `local`（默认）：配额课程走**连续配额采集**（2026-09-19 VOLUME_RULE_V2，它自己
          实时读账本派批 + 软停 + 采纳报告，离散补波因此退役）；否则本机 `rollout_phase`；
        · `held`（本课被接管）：**不该走到这里**——上一步（`step_course_iter`）已让本轮以
          `ROUND_HELD_EXIT` 收官。真走到这里 = 步骤被改动过，**响亮报错**而不是静默退化成
          「本机自己采样」（那会与云机取包链双跑）。
        """
        it = ctx.it
        # 每轮清零：上一轮的 greedy plan/stats/report 不得影响本轮发布
        # （held 分支不跑采集，但发布相位仍会读这三个槽位）。
        self.volume.reset_greedy()
        # 2026-11-10：greedy 采集已做成全节点能力（队列 / kind=iter / 半离线都带
        # --teacher-argmax），不再按 collect_mode 拒绝。node 分支的整轮编排由
        # `remote_iter` 自己发 greedy 批次；本机侧无第二遍钩子时也不会静默降级
        # （缺能力位的节点在 dispatch 侧 fail-closed）。
        if ctx.collect_mode == COLLECT_HELD:
            raise RuntimeError(
                "[run_rl] 被接管的课走到了采集步——步骤顺序被改动过？"
                f"本机不跑这门课：{HELD_LEG_HINT}"
            )
        # ★ 2026-11-03（用户口径「rollout 绝对优先，eval 只吃间隙」）：采集整段持有
        #   eval 闸的 rollout 作用域。2026-11-04（任务级仲裁）语义：在飞 eval 局
        #   **不动**（自然落账），只冻结**新 grant**；冻结期间本轮窗口钟停走，解冻后
        #   同一轮继续派完。两条驱动路径（组合轮体 / 细粒度 Supervisor）都经本方法。
        #   §113：作用域按课程——A 课采集只冻 A 课，不再连坐同进程的 B 课。
        from worker.cmd import course_fp_for_args

        # 2026-11-10：闸的作用域必须是「采集」，不是「采集 + 本轮 PPO」。stream 的
        # collector 与 PPO 在同一个调用里 ⇒ 旧 `with` 会把 PPO 也冻进去（解冻时权重已旧）。
        # 这里显式 begin/end：stream 在 collector 退出时经 `on_collect_end` 提前解冻，
        # 串行/上云/配额路径在 finally 解冻。`end_rollout` 对已归零的计数是 no-op。
        _gate = eval_gate()
        _course_fp = course_fp_for_args(self.args)
        _gate.begin_rollout(_course_fp)
        # stream 的 eval 动态闸：队列清空即解冻，任务回队即重冻。`_gate_lock` 把
        # 本地状态与闸的引用计数放在同一临界区，避免 drain/refill 交错时把计数记反。
        _gate_lock = threading.Lock()
        _gate_released = [False]

        def _release_gate() -> None:
            with _gate_lock:
                if _gate_released[0]:
                    return
                _gate_released[0] = True
                _gate.end_rollout(_course_fp)

        def _refreeze_gate() -> None:
            with _gate_lock:
                if not _gate_released[0]:
                    return
                _gate_released[0] = False
                _gate.begin_rollout(_course_fp)

        try:
            if ctx.collect_mode == COLLECT_NODE:
                # ★ 2026-10-23（plan/offline-hold-stale-fallback §3-S3）：`remote_iter` 的**返回值**
                #   必须被读——配置冲突就只跳过本轮（`ROUND_SKIP` 走既有 30s/5 连击梯子），
                #   而不是「带着空 shard 走进 PPO」或「整课 SystemExit 下线」。
                skipped = self.remote_iter(it, ctx.pairs)
                if skipped:
                    return finish(skipped, "上云轮配置冲突：本轮跳过")
            elif self._volume_active():
                # 连续配额采集（2026-09-19）：替代「初波 + 补波」；实时按分关差额 + 软停
                # 派发。必须在 `_log_report` 之前（本轮报告要含全部批）。
                self.volume.reset_ordinary_seeds()
                self._volume_collect_continuous(it, ctx.dist_cfg)
                # greedy 结果配额（plan/greedy-outcome-quota rev4）：独立种子流 + 自己的
                # target/cap；课程 volume 块保持原样。
                self._volume_collect_greedy(it, ctx.dist_cfg)
            else:
                self.rollout_phase(
                    it,
                    ctx.pairs,
                    ctx.dist_cfg,
                    ctx.eval_on_round,
                    on_collect_end=_release_gate,
                    on_dispatch_drained=_release_gate,
                    on_dispatch_active=_refreeze_gate,
                )
        finally:
            _release_gate()
        return None

    def step_volume_topup(self, ctx: RoundContext) -> StepResult | None:
        """离散补波——**已退役**（2026-09-19 VOLUME_RULE_V2）。

        配额课程的采集在上一步（`step_rollout`）由 `_volume_collect_continuous`
        **一站式**收官：它自己按账本实时派批、软停、并采纳报告 ⇒ 补波无事可做；
        非配额课程下 `_volume_topup` 本来就立即返回。

        步骤本体保留：`STEP_ORDER` / `STEP_METHOD` 要求每个 kind 有实现（加一步必须
        同时加实现，见 `tests/worker/test_loop_round.py`），且细粒度驱动器要能在这两个 kind
        之间把执行权交给别的课程。
        """
        return None

    # ------------------------------------------- ⑥ 派发评估 + 本轮报告 + 开窗

    def step_eval_dispatch(self, ctx: RoundContext) -> StepResult | None:
        """「采集已收官、PPO 还没开始」这个窗口里的三件事（原是轮体的连续三段）：

        ① 为上一轮已完成权重 W(it-1) 派发干净评估 —— 游戏藏进随后 PPO(it) 空窗。
           串行路径此前在此处派发读活指针 = W(it-1) 却标 itN（标签超前一轮）；stream/intent/m1/
           基线路径维持原语义。（半离线段曾例外：段中间那些轮不在本机跑，归档里没有它们的
           权重——拿活指针（= 段尾权重）去充 W(it-1) 就是 P0 刚修掉的 eval 污染；
           该腿 2026-09-25 退役后，本步不再需要那条豁免。）
        ② it0 基线（bc 权重）：rollout 收官后派发，落账前每轮重试。
        ③ 本轮采集报告行 + **开 idle 窗**（集群空闲立即领批）——不能等到 join_eval 之后：
           remote PPO 可阻塞数十分钟，那时才开窗等于永假。

        三者同一窗口、同一依赖（都在采集之后、PPO 之前），故同一步；拆开也不会多出任何
        独立的重放价值（它们都无幂等判据，重跑一遍无害且必须）。
        """
        it = ctx.it
        # option-low 的干净评估 = 环外 `eval-option-low-gate.ts`（m1 派发对它无意义）：
        # 不派发 delayed/baseline eval，只保留报告行/rollout 落账/开窗。
        if str(getattr(self.args, "mode", "")) != "option-low":
            self._dispatch_delayed_eval(it, ctx.dist_cfg)
            self._maybe_dispatch_baseline_eval(ctx.dist_cfg)
        self._log_report(it, ctx.t_rollout)
        # ★ 采集已收官（本步的入口语义）⇒ 立刻落一行 `rollout_end`：
        #   控制台走势图/指标表**当下**就多出 it 这一点的 rollout 读数，不等远端
        #   PPO 回传（第 ⑦ 步，几十分钟量级）。必须在 `_log_report` 之后：
        #   它负责 pop 掉 report 里不可序列化的 `_eval_thread` / `_stream` 句柄。
        self._record_rollout(it)
        self._evalboard_idle(it, ctx.dist_cfg)
        return None

    # --------------------------------------------------------------- ⑦ PPO

    def step_ppo(self, ctx: RoundContext) -> StepResult | None:
        """PPO 步：本机梯度步（上云轮跳过——节点已在跑整轮）/ **远端三相**（R2c-3）。

        远端不再是一个阻塞调用，而是「发布 → 问一句 → （未就绪就让位）→ 取结果 → 落位」：
        让位点落在「job 已发布、只是还没回」这个**真状态**上——那段时间本机确实不为它干活
        （云机在跑），所以执行权交给别的课程是免费收益。`ctx.resumable` 为假（组合路径
        `run_one_round`）时退化成阻塞取结果，与拆分前逐字节一致。

        R9（§3 单一 PPO 路径下已无「降级本机」档）：远端连败 / 确定性失败判决已落盘 ⇒
        立刻停腿，不再空转重试。
        """
        it = ctx.it
        # ★ 这里**故意不收割** G3 门禁（2026-12-02 it15 事故后的口径）：eval 与「其它 it 的
        #   ppo」互不阻塞——门禁的数据面（`eval_log`）由后台线程跑完当拍自己落账，不需要
        #   本步作跳板。把收割塞进 ppo 只是把「等 worker」换成「等另一步被调度」，还是耦合。
        #   唯一例外是 rollout 让位：采集永远优先于评估（`KIND_FAMILY`）。
        if self._stream_meta is not None:
            # stream（采集与 PPO 波次重叠）随单一 PPO 路径退役（§3）：本机没有 PPO 窗口，
            # 也就没有「集群在 PPO 窗口闲置」这回事。留着响亮失败，绝不静默走错路。
            raise SystemExit(
                "[run_rl] stream 路径已随单一 PPO 路径退役（plan/accident.plan.md §3）："
                "PPO 恒在 hub 队列上由 worker 认领，本机不再算 PPO"
            )
        # getattr 兜底（2026-10-02 事故）：引擎被驱逐重建后可能尚未走过 `step_course_iter`。
        # 属性已在 `loop_core.__init__` 初值，这里只是不让一条早读把整门课打成重启循环。
        if not getattr(self, "node_rollout", False):
            res = self._remote_ppo_step(ctx)
            if res is not None:
                return res  # 让位（或停车）
        if self._leg_abort:
            log(f"[run_rl] leg ABORTED at it{it}（远端不可用且禁用降级）")
            # 收工原因（2026-10-15）：`_leg_abort` 的实现面散在四处（远端连败 3 次 / 两条
            # 不可重试 HTTP / 上云 node 轮），**唯一读点**就在这里 ⇒ 在这一处兜底记因。
            # `or` = 先到先得：I2（课程门软判决）已经在 `_apply_verdict` 里写过更具体的原因，
            # 不被这里的兜底盖掉。
            self._stop_cause = self._stop_cause or "leg_abort"
            self._stop_detail = self._stop_detail or "远端 PPO 不可用且本机禁用降级——停腿"
            return finish(ROUND_STOP)
        return None

    # ------------------------------------------------------- ⑧ 导出权重

    def step_export_weights(self, ctx: RoundContext) -> StepResult | None:
        """权重导出 + 归档（幂等：已归档即跳过）。"""
        self._export_weights(ctx.it)
        return None

    # --------------------------------------------------------- ⑨ 收评估

    def step_eval_join(self, ctx: RoundContext) -> StepResult | None:
        """收本轮干净评估（软等窗口内）并**再试一次**领批（首窗被 yield/部分完成时补领）。

        option-low 不走 m1 收评估：权重已导出后跑 G3 哨兵/全量（`_option_low_eval_join`），
        读数写 `eval_log.jsonl`，命中 pass/collapse 时由 `step_gate` 停车。
        """
        it = ctx.it
        if str(getattr(self.args, "mode", "")) == "option-low":
            # 收割 = **控制面**（`decide` / 连击 / 停车）。数据面（`eval_log` 行）已由后台
            # 线程在跑完当拍落盘（`_ol_gate_book`），不依赖本步——所以 PPO 卡住、甚至本轮
            # 永远走不到这里，读数也不会丢。2026-12-02 it15 事故的教训：别把「写盘」和
            # 「轮次走到第几步」绑在一起。
            self._ol_gate_harvest()
            if ctx.eval_on_round:
                self._option_low_eval_join(ctx)
        else:
            ctx.eval_rec = self._join_eval(it)
        self._evalboard_idle(it, ctx.dist_cfg)
        return None

    def _gate_level_facts(
        self, level_path: Path, it: int
    ) -> tuple[tuple[str, ...], str, int, int | None, int | None]:
        """level → (stage_jsons, difficulty, max_ticks, lives, player_level)。"""
        stage_ids = tuple(range(2000, 2035))
        stage_jsons: tuple[str, ...] = ()
        try:
            levels = jsonc.load(str(level_path))
            if not isinstance(levels, dict):
                raise ValueError(f"level 不是对象: {type(levels).__name__}")
            level_doc: dict = dict(levels)
            raw_stages = level_doc.get("stages")
            if isinstance(raw_stages, list) and len(raw_stages) >= len(stage_ids):
                stage_jsons = tuple(
                    json.dumps(raw_stages[sid - 2000], ensure_ascii=False, sort_keys=True)
                    for sid in stage_ids
                )
            difficulty = str(level_doc.get("difficulty") or "hard")
            max_ticks = int(level_doc.get("max_ticks") or 36000)
            player_raw = level_doc.get("player")
            player: dict = player_raw if isinstance(player_raw, dict) else {}
            lives = player.get("lives")
            player_level = player.get("level")
            lives = lives if isinstance(lives, int) and not isinstance(lives, bool) else None
            player_level = (
                player_level
                if isinstance(player_level, int) and not isinstance(player_level, bool)
                else None
            )
        except (OSError, ValueError, TypeError) as e:
            log(f"[run_rl] option-low G3 it{it}: level 解析失败 {e!r} —— 只跑本机")
            return (), "hard", 36000, None, None
        return stage_jsons, difficulty, max_ticks, lives, player_level

    def _gate_weight_bytes(
        self, weights: Path, option_weights: str, it: int
    ) -> tuple[bytes, str, bytes, str] | None:
        """整份化 + 读字节 + sha（trainer 侧；worker 是 L0，不碰 remote.weights_standard）。"""
        try:
            weights_standard.ensure_standard_weights(weights, log=log)
            low_bytes = weights.read_bytes()
            low_wver = hashlib.sha256(low_bytes).hexdigest()
            opt_path = Path(option_weights)
            if not opt_path.is_file():
                raise ValueError(f"option weights 不可读: {option_weights}")
            if weights_standard.is_delta_weights_file(opt_path):
                raise ValueError(f"option weights 是 delta 容器: {option_weights}")
            opt_bytes = opt_path.read_bytes()
            return low_bytes, low_wver, opt_bytes, hashlib.sha256(opt_bytes).hexdigest()
        except (OSError, ValueError) as e:
            log(f"[run_rl] option-low G3 it{it}: 权重准备失败 {e!r} —— 跳过本轮评估")
            return None

    def _option_low_eval_join(self, ctx: RoundContext) -> None:
        """option-low G3 闭环：哨兵 →（连续 2 点通过）全量 700 局 → pass/collapse 停车。

        **异步（2026-12-02）**：只提交后台任务就返回，不阻塞下一轮 rollout；收割在
        `_ol_gate_harvest`（`step_eval_join` **每轮**调，不绑评估点）。集群缺行由
        `fill_missing` 只补缺（不整批重跑）；失败/超时只记一行、不判决（下一评估点重试）。
        决策逻辑在 `trainer/option_low_gate.py`（纯函数，可单测）。
        """
        self._ol_gate_harvest()
        if self.ol_gate_busy():
            log(f"[run_rl] option-low G3 it{ctx.it}: 上一轮门禁仍在跑 — 本轮不重复提交")
            return
        it = ctx.it
        args = self.args
        weights = Path(str(getattr(args, "out", "") or ""))
        option_weights = str(getattr(args, "option_weights", "") or "")
        if not weights.is_file() or not option_weights:
            log(
                f"[run_rl] option-low G3 it{it}: 缺权重（out={weights}, "
                f"option={option_weights!r}）—— 跳过本轮评估"
            )
            return
        level = str(getattr(args, "level", "") or "classic35")
        level_path = Path("nn-training") / "levels" / f"{level}.jsonc"
        if not level_path.is_file():
            level_path = Path("nn-training/levels/classic35.jsonc")
        streak = int(getattr(self, "_ol_sentinel_streak", 0) or 0)
        kind = "full" if streak >= SENTINEL_PASS_STREAK else "sentinel"
        per_stage = FULL_PER_STAGE if kind == "full" else SENTINEL_PER_STAGE
        course_fp = str(getattr(self, "course_fp", "") or "")
        local_out = _host_path(self, "traj_root") / "gate" / f"it{it}-{kind}"
        cluster_out = _host_path(self, "traj_root") / "gate" / f"it{it}-{kind}-cluster"
        stage_ids = tuple(range(2000, 2035))
        stage_jsons, difficulty, max_ticks, lives, player_level = self._gate_level_facts(
            level_path, it
        )
        prepared = self._gate_weight_bytes(weights, option_weights, it)
        if prepared is None:
            return
        low_bytes, low_wver, opt_bytes, opt_wver = prepared

        iter_id = _ol_iter_id(it)
        local_bun = _ol_local_bun(self.bun)

        # 权重快照：后台线程读的必须是**本轮**的字节。`args.out` 会被下一轮落盘覆写，
        # 直接传路径会让 it3 的门禁读到 it4 的权重（同步时代不会，异步会）。
        snapshot = local_out / "weights.snapshot.json"
        snapshot.parent.mkdir(parents=True, exist_ok=True)
        snapshot.write_bytes(low_bytes)

        _agg = self.iter_ledger().agg
        _ent = _agg.get("entropy") if isinstance(_agg, dict) else getattr(_agg, "entropy", None)
        budget_sec = 3600.0 if kind == "full" else 900.0
        job = _OlGateJob(
            it=it,
            kind=kind,
            local_out=local_out,
            cluster_out=cluster_out,
            course_fp=course_fp,
            entropy=float(_ent) if isinstance(_ent, (int, float)) else None,
        )

        # 两个注入点（组合根可替换；测试直接赋公开属性，不 monkeypatch 模块名）。
        cluster_fn = self.ol_gate_cluster or option_low_run_cluster
        local_fn = self.ol_gate_local or option_low_run
        # 兜底与补缺共用一份本机 spec；补缺只把 out_dir 换成 `-fill` 目录
        # （独立于全量兜底的 `itN-<kind>`，两者语义不同，不能互相覆盖）。
        local_spec = GateRunSpec(
            it=it,
            kind=kind,
            bun=str(self.bun),
            weights=snapshot,
            option_weights=option_weights,
            level_path=level_path,
            out_dir=local_out,
            log=log,
            timeout_sec=budget_sec,
            course_fp=course_fp,
        )
        fill_out = local_out.with_name(f"{local_out.name}-fill")

        def _fill_missing(missing: tuple[tuple[int, int], ...]) -> tuple[dict, ...]:
            """只跑集群缺的 (stage, seed)：全量重跑 140 行是 2026-12-02 滞后的主因。"""
            return option_low_run_local_rows(replace(local_spec, out_dir=fill_out), missing)

        def _run() -> None:
            try:
                got: GateOutcome | None = None
                if stage_jsons:
                    try:
                        got = cluster_fn(
                            ClusterGateSpec(
                                it=it,
                                kind=kind,
                                iter_id=iter_id,
                                course_fp=course_fp,
                                stages=stage_ids,
                                stage_jsons=stage_jsons,
                                seed0=SEED0,
                                games_per_stage=per_stage,
                                difficulty=difficulty,
                                max_ticks=max_ticks,
                                lives=lives,
                                player_level=player_level,
                                low_weights_bytes=low_bytes,
                                low_wver=low_wver,
                                option_weights_bytes=opt_bytes,
                                option_wver=opt_wver,
                                cfg=ctx.dist_cfg or {},
                                local_bun=local_bun,
                                out_dir=cluster_out,
                                timeout_sec=900.0,
                                budget_sec=budget_sec,
                                # 集群跑不了（槽满/零 capable/权重未铺）= 等下一轮，绝不拿本机顶。
                                defer_when_cluster_unavailable=True,
                                # 集群缺行 ⇒ 本机只补缺（不整批重跑）。
                                fill_missing=_fill_missing,
                                log=log,
                            )
                        )
                    except GateDeferredError:
                        job.deferred = True
                        return
                if got is None:
                    if stage_jsons:
                        log(f"[run_rl] option-low G3 it{it}: cluster 未产出完整读数 — 本机兜底")
                    else:
                        log(f"[run_rl] option-low G3 it{it}: level 缺 35 关 stageJson — 只跑本机")
                    got = local_fn(local_spec)
                job.outcome = got
                # ★ 数据面当场落账（2026-12-02 it15 事故）：eval_log 是纯追加，跟「本轮到
                #   第几步」没有关系。留在主线程收 = 让「PPO 等不到 worker」变成「读数
                #   永久丢失」（现场 it15 两腿 13:33/13:36 跑完，it16 的 ppo 自 13:22 起
                #   零 worker，轮次再没走到第 ⑨ 步，重启后内存里的读数蒸发）。
                self._ol_gate_book(job)
            except (OSError, ValueError, RuntimeError) as e:
                # 线程边界：异常不许逃出去（否则 thread 静默死、收割永远等不到）。
                # 只捕这三族：本腿的失败面就是「文件/子进程（OSError）、参数与装载
                # （ValueError）、集群协议（DistError/GateDeferredError ⊂ RuntimeError）」。
                job.error = f"{type(e).__name__}: {e}"
                log(f"[run_rl] option-low G3 it{it}: 后台门禁异常 {e!r}")

        rt = common.runtime.Runtime(scope=f"ol-gate-it{it}")
        job.thread = rt.thread(_run, name="gate", daemon=True)
        self._ol_gate_rt = rt
        self._ol_gate_job = job
        log(
            f"[run_rl] option-low G3 it{it}: 已提交（{kind}，budget={budget_sec:.0f}s，后台）"
            " — rollout 不等门禁"
        )

    def ol_gate_busy(self) -> bool:
        """G3 门禁是否有后台 job 在跑（公开查询：日志与测试都读它，不读 `_ol_gate_job`）。"""
        job = getattr(self, "_ol_gate_job", None)
        if job is None:
            return False
        return job.thread is None or job.thread.is_alive()

    def _ol_gate_book(self, job: _OlGateJob) -> bool:
        """数据面落账：把一次门禁读数追加进 `eval_log.jsonl`（幂等 = `job.booked`）。

        **与轮次/PPO 无关**：谁先跑完谁写。后台线程拿到 `outcome` 的当拍就调它；主线程
        只在「线程写失败」时兜底补一次。`decide`/停车不在这里——那是控制面，仍归主线程。

        为什么不做成「主线程收割时统一写」：`ppo` 在 `ROUND_TASKS` 里排在 `eval_join` 之前，
        云机零 worker 时本轮永远走不到收割 ⇒ 门禁读数只能躺在内存里等重启蒸发
        （2026-12-02 it15：13:33/13:36 跑完，到 16:31 重启都没落账）。
        """
        if job.booked or job.outcome is None:
            return job.booked
        outcome = job.outcome
        try:
            from worker.eval_rows import append_eval_rows, append_eval_summaries

            eval_log = _host_path(self, "traj_root") / "eval_log.jsonl"
            if outcome.game_rows:
                append_eval_rows(eval_log, list(outcome.game_rows))
            append_eval_summaries(
                eval_log,
                [option_low_summary_row(outcome, course_fp=job.course_fp, entropy=job.entropy)],
            )
        except OSError as e:
            job.book_error = f"{type(e).__name__}: {e}"
            log(
                f"[run_rl] option-low G3 it{job.it}: eval_log 落账失败 {e!r}"
                f"（summary: cluster={job.cluster_out}, local={job.local_out}）"
            )
            return False
        job.booked = True
        return True

    def _ol_gate_harvest(self) -> None:
        """收割后台门禁（**非阻塞**）：没跑完就留着，下一轮再看。

        数据面通常已由后台线程落过账（`_ol_gate_book`）；这里只补「线程写失败」的那次，
        然后做控制面判定（`decide` / 连击 / 停车）。状态机不进线程。
        """
        job = getattr(self, "_ol_gate_job", None)
        if job is None:
            return
        if job.thread is not None and job.thread.is_alive():
            return
        self._ol_gate_job = None
        rt = getattr(self, "_ol_gate_rt", None)
        if rt is not None:
            rt.close(wait=False)
            self._ol_gate_rt = None
        if job.deferred:
            log(
                f"[run_rl] option-low G3 it{job.it}: 集群无 free 槽 — 本轮不评估"
                "（等下一评估点；不 fallback 本机，避免与 rollout 抢 CPU）"
            )
            return
        if job.error:
            log(f"[run_rl] option-low G3 it{job.it}: 后台门禁失败（{job.error}）— 不判决")
            return
        outcome = job.outcome
        if outcome is None:
            return
        # 兜底：线程落账失败（或未来的旧 job 形态）才真写；正常路径这里是 no-op。
        self._ol_gate_book(job)
        new_streak, new_collapse, stop = option_low_decide(
            outcome,
            int(getattr(self, "_ol_sentinel_streak", 0) or 0),
            int(getattr(self, "_ol_collapse_streak", 0) or 0),
            job.entropy,
        )
        self._ol_sentinel_streak = new_streak
        self._ol_collapse_streak = new_collapse
        if stop is not None and getattr(self, "_ol_stop", None) is None:
            self._ol_stop = stop
            log(f"[run_rl] option-low G3 it{job.it}: 停车条件命中 → {stop[0]}: {stop[1]}")

    # --------------------------------------------------------- ⑩ 落账

    def step_record_iteration(self, ctx: RoundContext) -> StepResult | None:
        """★ 本轮结算：`iteration` 事件落账（**幂等铁律：账本已有该 it 的行 ⇒ 绝不重写**）
        + 配额事故巡检 + G13 duty 分子 + 样本通过量 + 每 iter 指标统计 + 自动巡检 HTML。

        duty 分子语义（原注释照搬）：本轮有效训练入账——事故轮走 `iter_error`，不经过这里
        ⇒ 不计入分子但计入墙钟分母 ⇒ 占空比下降，正是想要的语义。
        """
        args = self.args
        it = ctx.it
        ledger = self.iter_ledger()
        self._record_iteration(it)
        self._check_quota_incident(it)
        self._train_sec_total += float(ledger.ppo_cloud_sec or ledger.ppo_sec or 0.0)
        self._train_samples_total += float(
            (getattr(self, "report", None) or {}).get("totalSamples")
            or ledger.total_steps
            or 0.0
        ) * float(getattr(args, "epochs", 1) or 1)
        # M1c：每 iter 指标统计落盘（非致命）
        self._write_iter_stats(it)
        # 每轮 ppo_backend 写回后自动生成巡检 HTML（intent/goal 总是生成；
        # per-tick 仅默认 traj）
        if self._auto_inspect:
            self._run_inspect(self.bun, it, traj_dir=_host_path(self, "traj_root"))
        # 零落盘（2026-10-28）：本轮回传的 shard **从未落盘**，这里只补一份几百字节的分关账
        # （`stage_est.json`）。必须排在 `_record_iteration` / `_write_iter_stats` / 巡检**之后**
        # ——那三步还要读内存账与 local 腿的盘上 shard。
        self._finalize_returned_shards(it)
        return None

    # --------------------------------------------------------- ⑪ 门禁

    def step_gate(self, ctx: RoundContext) -> StepResult | None:
        """四道硬边界，**顺序即优先级**（任一命中 ⇒ 本轮即整腿终点）：

        ① F4 熔断（`agg is None` 的流式轮不计连击也不告警——本来就没有新的策略更新）；
        ② 止损（用 `ctx.eval_rec`）；
        ②′ §5 干烧熔断（结果面：腿的读数连着低在起点以下；只在缰绳开着时守。
           放在止损之后、课程门之前：它比课程门急（烧的是一整天算力），
           又比过程熔断宽（要看几个评估点）。
        ②″ §5 附 配对中点杀臂（结果面：本臂 vs 同 V 对端，同 it 配对差连续 2 点 <−3pp）。
           与 ②′ 正交（一个比自己的起点，一个比对照臂），同样比课程门急。
        ③ M1 第四守卫课程结束门（无 gates 块的课程恒 False，零行为变化）；
        ④ G5 每轮预算兜底（`max_hours` 只在评估轮经门被查，非评估轮会过冲——到顶立即停车）。
        """
        it = ctx.it
        if self.iter_ledger().agg is not None and self._breaker(it):
            return finish(ROUND_STOP)
        if self._stop_loss(it, ctx.eval_rec):
            return finish(ROUND_STOP)
        if self._kickstart_burn(it):
            return finish(ROUND_STOP)
        if self._paired_kill(it):
            return finish(ROUND_STOP)
        # option-low G3 闭环（`_option_low_eval_join` 置位）：pass 或 collapse 都停腿。
        ol_stop = getattr(self, "_ol_stop", None)
        if ol_stop is not None:
            self.record_stop(ol_stop[0], ol_stop[1])
            return finish(ROUND_STOP)
        if self._gate(it):
            return finish(ROUND_STOP)
        if self._budget_hard_cut(it):
            return finish(ROUND_STOP)
        return None

    # --------------------------------------------------------- ⑫ 收尾

    def step_cleanup(self, ctx: RoundContext) -> StepResult | None:
        """轮末：目录轮转 + 双缓冲 spawn 下一轮预采 + **失败连击清零**（本轮确实跑完了）。

        M3 上云轮不预采（节点已在跑本轮的整轮；本地预采 = 双份采集）。
        """
        args = self.args
        it = ctx.it
        self._rotate_cleanup(it)
        self._collect_child = (
            None
            if getattr(self, "node_rollout", False)  # getattr 兜底：同 step_ppo（2026-10-02）
            else spawn_next_collect(args, it, self._stream_meta, self._spawned_early)
        )
        self._consec_fail = 0
        return finish(ROUND_NEXT)

    # ------------------------------------------------------- 异常 → 轮终态

    def round_failure(self, e: BaseException, it: int, *, backoff: bool) -> RoundOutcome:
        """异常 → 轮终态（**组合路径与细粒度执行器共用一份判决**，逐条与现主循环一致）。

        两条驱动的唯一差异是退避：组合路径（`run_one_round`，单课程前台跑）自带
        `time.sleep(30)`；细粒度路径的退避由调度器按 `TaskResult.retry` + `resume_at` 施加
        （排队语义下在任务体里睡 30s 会把整个单进程卡住）。

        `backoff=False` 时仍会累计失败连击并落 `iter_error` 账——「失败这事」必须留痕，
        只是「什么时候再试」交给调度器。冒烟回显（`SmokeVoidRoundError`）不计连击、不睡。
        """
        if isinstance(e, BundleExportedError):
            # 全离线任务包已写出：本轮不训练、不等待，干净退出（不是失败，不计连击）。
            log(f"[run_rl] 全离线任务包导出完成：{e}——退出（上传云机后由云端自主跑完）")
            return RoundOutcome(ROUND_BUNDLE_EXIT, it)
        if isinstance(e, SmokeVoidRoundError):
            # 冒烟回显（worker --echo）：已走完全链路但权重是 init 回显——作废。
            # 不计失败连击、不 sleep；it 原地（异常从 _remote_ppo 抛出时本轮
            # 未写 iteration 事件，重试轮 _prepare_iter_dir 清场重采）。
            if getattr(self.args, "smoke", False):
                log(f"[run_rl] smoke it{it}: 冒烟回显已作废——--smoke 干净退出")
                return RoundOutcome(ROUND_SMOKE_STOP, it)
            log(f"[run_rl] it{it} 收到冒烟回显结果——本轮作废，原地重试")
            return RoundOutcome(ROUND_RETRY, it)

        self._consec_fail += 1
        kind = "SystemExit" if isinstance(e, SystemExit) else type(e).__name__
        self._ledger_apply(log_iter_error(self._jsonl_path, it, f"{kind}: {e}"))
        # ★ 2026-10-21（plan/export-bundle-stall §2.3）：确定性失败（基准缺失/链超/成环/预算）
        #   重试 5 次的结果逐字相同——直接退出，别把 5×30s（现场是几分钟级读盘）再烧一遍。
        #   判据是异常上的 `retryable=False`，不是中文文案（文案是第二事实源）。
        if getattr(e, "retryable", True) is False:
            log(f"[run_rl] it{it} FAILED ({kind}: {e}); 确定性失败——不重试，直接退出")
            raise e
        log(
            f"[run_rl] it{it} FAILED ({kind}: {e}); "
            f"consecutive={self._consec_fail}/5 — retry same iteration"
        )
        if not isinstance(e, SystemExit) and getattr(self, "_leg_abort", False):
            # 已经被判死腿（如远端 401/403 这类重试无意义的失败，ABORT 判决已由
            # _handle_remote_failure 落盘）——再按通用兜底重试只是重复 publish 同一 job、
            # 把停腿拖后 5×30s（x3-step 事故）。直接上抛。
            raise
        if self._consec_fail >= 5:
            raise e
        if backoff:
            time.sleep(30)
        return RoundOutcome(ROUND_RETRY, it)


# 步骤方法名与步骤表必须一一对应（加一步就得加实现，漏了在 import 期就响亮）。
# 显式 `raise` 而不是 `assert`：`python -O` 会删掉 assert，而这条不变量正是「加一步却忘了
# 写实现」时唯一会在 import 期拦住的东西（G7：生产包不许用模块级 assert 做运行时校验）。
if set(STEP_METHOD) != set(ROUND_TASKS):
    raise RuntimeError(
        "loop_round.STEP_METHOD 与 ROUND_TASKS 不同步："
        f"缺实现 {sorted(set(ROUND_TASKS) - set(STEP_METHOD))}，"
        f"多声明 {sorted(set(STEP_METHOD) - set(ROUND_TASKS))}"
    )
