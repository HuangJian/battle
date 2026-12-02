"""remote/plan_handoff.py — 半离线段的**交接面**（S5 第十三刀，2026-09-27）。

从 `remote/plan_run.py` 逐字节搬来的一整块（562 行，4 个跨度）：**计划校验 → 取包播种 → 上下文 →
评估装配**。hub 在交接时给一次（课程 + 初始权重 + 代码 + `plan.json`），这一块把那个包变成可跑的
`RunContext`；引擎（`remote.plan_run`，留守）拿到 ctx 之后只管「怎么跑」。

* **计划校验** —— `verify_plan_file`（sha / 形状 / pairs_fp 三道门；worker 在 kind=run 的尾巴上调用）。
* **取包播种** —— `open_run_context` + 9 个助手（demo/ref blob / opt 字节 / TS 运行时树 / 起始 checkpoint）。
* **上下文** —— `RunContext`（交接面与引擎之间的**唯一接口**；含 `deliver_*` 三薄委托）。
* **评估装配** —— `setup_cloud_eval` / `eval_job_builder` / `_eval_round_done`：后台评估腿的**起始
  半边**；驱动/收线半边（`maybe_cloud_eval` / `close_eval`）留守引擎——两半只通过 `ctx.eval_*` 槽位耦合。

## 槽位契约（`ctx.eval_*`：谁写谁读）

本模块**写**：`eval_on_cloud` / `eval_plan` / `eval_slots` / `eval_runner`（`setup_cloud_eval` 一处
写入；失败路径只写 `eval_on_cloud=False`），并在 `eval_job_builder` 里**读** `eval_game_timeout_sec`。
引擎（`maybe_cloud_eval` / `runner_timeout` / `close_eval`）**读**前四个槽并驱动收线。
改任一槽的名字/含义 = 同时改两模块（守卫 `tests/remote/test_plan_handoff_split.py` 钉住写入面）。

## 依赖方向

`plan_handoff → {common.logutil, common.protocol, common.platform_utils, remote.artifacts, remote.bundle,
remote.offline_deliver, biz.plan}`（全向下，DAG）。**零**引用 `remote.plan_run` / `remote.worker` /
`remote.run_loop`——反向由 `plan_run` 的门面承接（`X as X`，历史 import 路径一行不改）。

## 注入点（patch 纪律）

本模块读的模块全局（`EVAL_ALTERNATE_WAIT_SEC` / `time` / `TS_TREE_DIR` …）解析在**本模块命名空间**：
要拦交接面请 patch `remote.plan_handoff.*`（patch 门面 = 改副本，不生效）。注意
`EVAL_ALTERNATE_WAIT_SEC` 有**双读者**：`setup_cloud_eval`（本模块）与 `_drain_cloud_eval`（引擎）
各读各家的绑定——patch 一处不影响另一处（守卫钉住这条事实）。
"""

from __future__ import annotations

import json
import shutil
import time
from collections.abc import Callable
from dataclasses import dataclass, replace
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any

# 按**模块**粒度 import（而不是 `from common import scratch`）：本文件的依赖面是闭集守卫
# （`tests/remote/test_plan_handoff_split.py` 白名单逐条对账），写成点分名才能让白名单说清
# 「用的是哪个 common 模块」。
import common.game_watch as game_watch
import common.scratch as scratch
import remote.delta_files as delta_files
import remote.land_provider as land_provider
import remote.opt_standard as opt_standard

#: 轮形态（`plan/anchor-full-rounds`）：判据 + 落盘后的就地改写（L2）。本模块是唯一装配点，
#: `course.eval_every` 就在手边 —— 别的层（`artifacts` 是 L0）拿不到也不该自己判。
import remote.round_forms as round_forms
import remote.weights_standard as weights_standard
from common.logutil import tag_logger

if TYPE_CHECKING:  # 只为类型：云机 A 层评估是**可选**依赖，运行时按需延迟 import（同旧口径）
    from remote.offline_eval import CloudEvalSpec
from common.platform_utils import call_bounded, cpu_worker_slots
from common.protocol import (
    BLOB_DEMO,
    BLOB_OPT,
    BLOB_REF,
    EVAL_SCRIPT,
    PLAN_NAME,
    ProtocolError,
    blob_path,
    decode_opt_tar,
)
from remote.artifacts import (
    ArtifactStore,
    resolve_artifact_dir,
    resolve_backup_root,
    sha256_bytes,
    sha256_file,
)
from remote.bundle import CODE_NAME as BUNDLE_CODE_NAME
from remote.deliver_proc import DelivererLike, FactorySpec, make_deliverer
from remote.job_lifecycle import worker_tag
from remote.offline_deliver import DRAIN_FLUSH_SEC
from worker.plan import plan_pairs_fp, planned_iters, validate_plan

#: 产物目录里随段携带的 TS 运行时树（让「只下载产物 zip」的机器也能续跑）。
TS_TREE_DIR = "ts_code"
#: 任务包（全离线）里随包携带的两份运行时字节：python 代码快照与 TS 运行时 zip。
#: 有它们，节点可以**完全不联网**跑完整段（`run_job` 的 preloaded 直接吃这两份字节）。
TS_CODE_ZIP_NAME = "ts_code.zip"

#: 一轮评估**提交后**等它收线的时限（秒）——「交替」就是在这里做出来的。
#:
#: 为什么必须等（2026-09-25 云机卡死取证）：`_drain_cloud_eval` 在 checkpoint 之后收线评估，
#: 而**下一轮的第一步就是 rollout**（`_run_with_retries` → `run_job` → `run_iter_rollout`），
#: 两条腿因此是**同时**各开满一份（96 核配额上 220+220；而那个 220 本身就是把宿主机报的
#: 224 核当成配额的产物，见 `common.platform_utils.effective_cores`）—— 旧注释那句「rollout 与 eval
#: 交替跑、互不预留」与代码事实不符。2× 超订把单局墙钟从 p90≈2.6s 推到 5s 硬顶之外 ⇒
#: 成批超时 ⇒ 池回退放大（一次超时 = 三份进程）⇒ 整轮停不下来。
#:
#: 维持在**有界**：评估永不把训练按住不放 —— 超时只记一行 WARN，训练照常继续（那时两条腿
#: 会重新交叠，日志里看得见）。真跑得慢的评估应降 `--eval-slots`/语料，而不是把等待调大。
EVAL_ALTERNATE_WAIT_SEC = 300.0


_log_default = tag_logger("run", lambda: time)


# ------------------------------------------------------------------ 计划交接


#: 云机轮换开关的三态（`RunContext.rotation` / `--rotation`）：
#: auto = 跟随计划；on = 强制（计划没带就拒跑）；off = 降级全关采样。
ROTATION_POLICIES = ("auto", "on", "off")


def rotation_policy(value: object) -> str:
    """`--rotation` 归一（三态；非法值在**开跑之前**响亮拒绝，不猜一个默认）。"""
    s = str(value if value is not None else "auto").strip().lower() or "auto"
    if s not in ROTATION_POLICIES:
        raise ValueError(f"--rotation 只认 {' / '.join(ROTATION_POLICIES)}，收到 {value!r}")
    return s


def _positive_mult(value: object, name: str) -> float:
    """训练放大倍数：有限且 > 0（缺省 1.0 原样）；非法值在**开跑之前**响亮拒绝。"""
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        raise ValueError(f"{name} 必须是正数（当前 {value!r}）")
    try:
        v = float(value)
    except (TypeError, ValueError) as e:
        raise ValueError(f"{name} 必须是正数（当前 {value!r}）") from e
    # 不 import math：本模块的依赖面是闭集（`test_handoff_import_surface_is_closed`）。
    if v != v or v in (float("inf"), float("-inf")) or v <= 0:
        raise ValueError(f"{name} 必须是有限正数（当前 {value!r}）")
    return v


def _assert_plan_manifest_aligned(plan: dict, manifest: dict) -> None:
    """★ 不变式：`manifest.it == plan.start_it + 1`。违反即拒收（未跑任何一局）。

    两个字段**本来就差一，不是同一个数**（权威表述：`trainer/loop_export.py:166-169`）：
      * `plan.start_it` = 计划区间左端点 = **已完成**的那一轮，其权重就是 payload 里的
        `init_weights.json`（`worker/plan.py:123-124` 的区间是 `start_it+1 .. end_it`）；
      * `manifest.it` = **本 job 自己那一轮** = 包里要跑的第一轮（`remote/hub_client.py:891`）。

    ★ 2026-10-11 事故（x24-stack5，起点被当成 it1 锁死在 hub）：这条断言原本写的是 `!=`
    （把两者当成同一个数），而它又没有生产调用者（唯一调用者 `run_plan_job` 于 2026-09-25
    退役），加上测试夹具造的是 `manifest.it == plan.start_it` ⇒ **断言与假夹具互相印证了
    一个错误的世界模型**，真包里的差一永远照不出来。现在：判据改成 `+1`，并搬到唯一装配点
    `open_run_context`（`run_standalone` 与退役前的 `run_plan_job` 都过它）。
    """
    start_it = plan.get("start_it")
    job_it = manifest.get("it")
    try:
        ok = start_it is not None and job_it is not None and int(start_it) + 1 == int(job_it)
    except (TypeError, ValueError):
        ok = False
    if ok:
        return
    raise ProtocolError(
        f"计划 start_it={start_it!r} 与 manifest.it={job_it!r} 不是同一段的交接："
        "不变式是 `manifest.it == plan.start_it + 1`（前者是**已完成**的那一轮、"
        "其权重就是本次 payload 的 init_weights；后者是**包里要跑的第一轮**）"
        "——拒收，未跑任何一局"
    )


def verify_plan_file(
    job_dir: str | Path, manifest: dict, *, log: Callable[[str], None] = _log_default
) -> tuple[dict, str]:
    """payload 里的 `plan.json` → 校验 sha + 形状 + **全段对集指纹**。

    三道门，任何一道不过都**在跑第一局之前**响：
      ① sha256(plan.json) == manifest.plan_sha256（payload 损坏/串包）；
      ② `validate_plan` 形状（区间/字段类型；2026-11-22 起不再有轮数上界）；
      ③ `pairs_fp`：用 `build_pairs` 重放计划覆盖的**每一轮**对集，与 hub 发布时算的
         指纹逐位对账——`pair_args` 少一个字段、`build_pairs` 新增随机源，都在这里暴露。
         绝不在跑到半途才发现语料与计划不符（那时已经产生一批不可信 shard）。
    """
    p = Path(job_dir) / PLAN_NAME
    if not p.exists():
        raise ProtocolError(f"kind=run 的 payload 缺 {PLAN_NAME}（计划是自主段的唯一输入）——拒收")
    raw = p.read_bytes()
    sha = sha256_bytes(raw)
    want = str(manifest.get("plan_sha256", "") or "")
    if not want or sha != want:
        raise ProtocolError(
            f"plan.json sha256={sha[:16]}… != manifest.plan_sha256={want[:16]}…——拒收"
        )
    try:
        plan = validate_plan(json.loads(raw.decode("utf-8")))
    except UnicodeDecodeError as e:
        raise ProtocolError(f"plan.json 不是 UTF-8: {e}") from e
    _assert_plan_manifest_aligned(plan, manifest)
    got = plan_pairs_fp(plan)
    if got != str(plan.get("pairs_fp", "")):
        raise ProtocolError(
            f"计划对集指纹不符：重放={got[:16]}… 计划声明={str(plan.get('pairs_fp'))[:16]}…"
            "——pair_args 与 hub 侧不一致（拒收，未跑任何一局）"
        )
    log(
        f"计划校验通过：it{plan['start_it']} → it{plan['end_it']}"
        f"（{len(planned_iters(plan))} 轮，pairs_fp={got[:12]}…）"
    )
    return plan, sha


# ------------------------------------------------------------------ 运行上下文


@dataclass(frozen=True, kw_only=True)
class RunSetup:
    """一次段启动的**全部旋钮**（`open_run_context` 原来是 35 个关键字参数）。

    三条腿共用这一个对象：`remote.run_loop.run_standalone`（无 hub 续跑）·
    `remote.plan_run.run_plan_job`（hub 派的整段 job）· `open_run_context`（装配点）。
    为什么不是「照抄 `RoundSpec` 那种全必填」：这是**旋钮袋** —— 云机 A 层 eval / 训练放大 /
    轮换 / 补传 / outbox / push 取消面各一簇，调用方只传自己那几簇（`run_standalone` 的
    最小形态就是 `RunSetup(artifacts_dir=…)`）⇒ 除身份位外全部带缺省。

    **规范化在 `__post_init__`**（`int` / `float` / 放大倍数 / 轮换三态 / `Path`）—— 原来这九笔
    住在 `RunContext.__init__`，那是「状态对象顺手当了校验器」：`RunSetup` 变值对象后可以
    裸测（不需要产物目录），`RunContext.__init__` 只剩搬字段。

    身份位（`plan` / `manifest` / `job_dir` / `work_dir`）在**入口**回填并校验：
    `run_standalone` 从产物目录读回 plan/manifest，`run_plan_job` 从 job payload 取；
    装配点用 `_require_run_identity` 一个守卫（缺哪个就点名哪个）。
    """

    # ---- 身份（`run_standalone` 可以从产物目录回填前两个）----
    plan: dict | None = None
    plan_sha256: str = ""
    manifest: dict | None = None
    job_dir: Path | None = None
    work_dir: Path | None = None
    artifacts_dir: str | Path | None = None
    # ---- 执行面 ----
    #: 执行设备：`None` = **按入口取缺省** —— 离线续跑腿（`run_standalone`）的历史缺省是
    #: `"cuda"`，hub 派发的整段 job 与装配点是 `"cpu"`。合成一个 spec 时**不许悄悄统一**：
    #: 那等于「一条腿突然不用 GPU 了」。
    device: Any | None = None
    torch_threads: int = 0
    code_cache_dir: Path | None = None
    ts_code_cache_dir: Path | None = None
    ts_tree: Path | None = None
    #: 全离线：随产物/任务包携带的两份字节（`run_job` 的 preloaded）——为空时 `run_job` 会回落
    #: 去下载（在线链路），或直接报错（纯离线且未带包）。
    code_zip_bytes: bytes | None = None
    ts_code_zip_bytes: bytes | None = None
    course: Any = None
    max_iters: int = 0
    budget_sec: float = 0.0
    # ---- 云机 A 层评估（可选；见 `remote/offline_eval.py`）----
    eval_on_cloud: bool = False
    eval_slots: int = 0
    eval_game_timeout_sec: float = 0.0
    #: rollout 并行局数（0 = 按本机核数自动；装配点解析成 `cpu_worker_slots()`）。
    rollout_workers: int = 0
    #: ★ 2026-10-24：高配云机的训练侧放大（1.0 = 计划/课程原样）。只影响训练采样与 PPO 遍数，
    #: 不改评估语料、不改计划身份。
    sample_mult: float = 1.0
    epoch_mult: float = 1.0
    #: ★ 2026-10-28（云机轮换）：三态开关（见 `ROTATION_POLICIES`）。
    rotation: str = "auto"
    # ---- 产物补传（可选；缺任一即关）----
    hub_url: str = ""
    hub_token: str = ""
    #: hub 侧的课程键（多课程 hub 的补传归位键；空 = 单课程 hub）。见 `OfflineDeliverer.course`。
    hub_course: str = ""
    #: 本课租约 token（P1-1：补传体里的 `lease_token`；空 = 补传照落但不推进活动起点）。
    hub_lease: str = ""
    #: 网络侧**备份抽屉**（`--backup-root`）：产物没能回传成功的轮写这里。
    #: 空 = 按 `resolve_backup_root` 的兜底链推（生产路径上由 `offline_boot` 显式传）。
    backup_root: str | Path | None = None
    deliver: bool = True
    #: ★ 2026-10-23（plan/push-mode-notebooks §6.4a / P0-1）：非空 = **本地 outbox 模式**。
    #: 这个分支**先于** `deliver` 判定：`--outbox` + `--no-deliver` 的语义是「只关 HTTP 补传，
    #: outbox 必须活」（否则训练照跑、outbox 永远空、最后被 hold stale 判掉线）。
    outbox_dir: str | Path | None = ""
    #: ★ 2026-10-23（W4）：push 腿的取消哨兵（`--stop-file`，由 worker 服务的
    #: `/offline/push/cancel` 写）。空 = 无取消面。
    stop_file: str | Path | None = ""
    #: ★ 2026-10-24（F7）：outbox 的**地板** —— `it <= floor_it` 的轮不物化（hub 已经有的）。
    #: 值来自 push 任务的 `resume_it`；**缺省 0 = 全部物化**（错的方向必须是不丢数据）。
    floor_it: int = 0
    #: hub 给的续跑锚点目录（`--resume-dir`；离线续跑腿用，装配点不看它 —— 见
    #: `remote.run_loop.apply_resume_overlay`）。
    resume_dir: str | Path | None = None
    #: 换实现不该动调用方（`DelivererProcess` 与本进程内线程版同接口，见 `DelivererLike`）。
    deliverer: DelivererLike | None = None
    run_job_fn: Callable[..., dict] | None = None
    log: Callable[[str], None] = _log_default

    def __post_init__(self) -> None:
        """规范化（原来那九笔在 `RunContext.__init__`；frozen ⇒ `object.__setattr__`）。"""
        job_dir = Path(self.job_dir) if self.job_dir is not None else None
        work_dir = Path(self.work_dir) if self.work_dir is not None else None
        plan = self.plan or {}
        budget = self.budget_sec or plan.get("budget_sec", 0.0) or 0.0
        for name, value in (
            ("job_dir", job_dir),
            ("work_dir", work_dir),
            ("torch_threads", int(self.torch_threads or 0)),
            ("max_iters", int(self.max_iters or 0)),
            ("budget_sec", float(budget or 0.0)),
            ("sample_mult", _positive_mult(self.sample_mult, "sample_mult")),
            ("epoch_mult", _positive_mult(self.epoch_mult, "epoch_mult")),
            ("rotation", rotation_policy(self.rotation)),
            ("eval_slots", int(self.eval_slots or 0)),
            ("eval_game_timeout_sec", float(self.eval_game_timeout_sec or 0.0)),
            ("rollout_workers", int(self.rollout_workers or 0)),
            ("stop_file", str(self.stop_file or "")),
            ("outbox_dir", str(self.outbox_dir or "")),
            ("floor_it", int(self.floor_it or 0)),
        ):
            object.__setattr__(self, name, value)


def _require_run_identity(setup: RunSetup) -> tuple[dict, str, dict, Path, Path]:
    """`RunSetup` 的五个身份位：入口回填之后必须齐（缺哪个就点名哪个）。

    两条入口各自先解析再调用（`run_standalone` 从产物目录读回 plan/manifest，`run_plan_job`
    从 job payload 取）——这里是**同一个**守卫，不是第二套判据。
    """
    plan, manifest = setup.plan, setup.manifest
    if plan is None or manifest is None:
        raise ProtocolError(
            "RunSetup 缺 plan/manifest —— 这条腿必须先解析出计划与 manifest"
            "（run_standalone 从产物目录回填，run_plan_job 从 job payload 取）"
        )
    if setup.job_dir is None or setup.work_dir is None:
        raise ProtocolError("RunSetup 缺 job_dir/work_dir —— 产物目录与工作目录是必填身份")
    return plan, setup.plan_sha256, manifest, Path(setup.job_dir), Path(setup.work_dir)


class RunContext:
    """一段自主运行的全部句柄（计划 + 产物 + 传递下去的执行参数）。

    构造 = 「搬 `RunSetup` 的字段 + 装两个**派生**句柄」：`store`（产物目录的写面）与
    `round_forms` / `ts_tree_dir`（装配点算好的轮形态与 TS 运行时根）。规范化与校验已上移到
    `RunSetup`（§P0-3 第三刀），本类不再自带第二套 `int()` / `_positive_mult()`。
    """

    def __init__(
        self,
        setup: RunSetup,
        *,
        store: ArtifactStore,
        round_forms: Any = None,
        ts_tree_dir: Path | None = None,
    ) -> None:
        # `RunContext` 不要 `job_dir`（产物根住在 `store.root`）：这里只校验它**用得到**的三样。
        plan, manifest = setup.plan, setup.manifest
        if plan is None or manifest is None or setup.work_dir is None:
            raise ProtocolError(
                "RunContext 需要已解析的 plan/manifest/work_dir —— 走 `open_run_context` 由"
                "`_require_run_identity` 统一校验，直接构造只允许在测试里"
            )
        plan_sha256 = setup.plan_sha256
        work_dir = Path(setup.work_dir)
        self.plan = plan
        self.plan_sha256 = plan_sha256
        self.backup_root = setup.backup_root
        self.manifest = manifest
        self.store = store
        self.work_dir = work_dir
        self.device = "cpu" if setup.device is None else setup.device
        self.torch_threads = setup.torch_threads
        self.code_cache_dir = setup.code_cache_dir
        self.ts_code_cache_dir = setup.ts_code_cache_dir
        self.code_zip_bytes = setup.code_zip_bytes or b""
        self.ts_code_zip_bytes = setup.ts_code_zip_bytes or b""
        #: 已加载的 CourseConfig（argv 重定向要按关卡取 stageJson；worker 侧在尾巴处已有）
        self.course = setup.course
        self.max_iters = setup.max_iters
        self.budget_sec = setup.budget_sec
        self.sample_mult = setup.sample_mult
        self.epoch_mult = setup.epoch_mult
        self.rotation = setup.rotation
        self.deliverer = setup.deliverer
        self.run_job_fn = setup.run_job_fn
        self.eval_on_cloud = setup.eval_on_cloud
        self.eval_slots = setup.eval_slots
        self.eval_game_timeout_sec = setup.eval_game_timeout_sec
        self.rollout_workers = setup.rollout_workers
        self.stop_file = setup.stop_file
        self.round_forms = round_forms
        #: TS 运行时树的**实际根**（云机评估的 `cwd`：`tools/sim/export-eval-game.ts` 在那儿）。
        self.ts_tree_dir = ts_tree_dir
        #: 云机评估的后台执行者 / 口径（`setup_cloud_eval` 装配；None = 不评估）。
        #: 执行者在**后台线程**里跑局（与下一轮 PPO 并行），所以这里的属性是可变引用。
        self.eval_runner: Any = None
        self.eval_plan: Any = None
        self.log = setup.log
        self.t0 = time.time()
        #: 上一轮结果的 opt 原始字节的 sha（→ 下一轮 manifest.opt_sha，命中 blob_cache）
        self.last_opt_sha: str = ""
        #: greedy 语料（2026-11-11）：「课程声明了 greedy_quota 但 ctx.course 缺失」只 WARN 一次。
        self.greedy_course_warned: bool = False
        #: 已报过的「配额漂移」原值（manifest 与计划不一致）——同值不重复报。
        #: 2026-10-30（用户口径「prep 行只留必要读数」）：漂移不再进 prep 那行，
        #: 改成「值变了才报一行」——静默会让人以为两边一致。
        self.quota_drift_reported: str = ""
        #: ★ 2026-11-15（云端采样覆盖）：本段按 device 选中的档（None = 未开/CPU）。
        #: `sampling_profile_checked` = 解析只做一次（`remote/plan_run._sampling_profile`）。
        self.sampling_profile: dict[str, Any] | None = None
        self.sampling_profile_checked: bool = False

    def planned_range(self) -> list[int]:
        """本次实际要跑的轮次（计划区间 ∩ CLI 上限）。"""
        iters = planned_iters(self.plan)
        if self.max_iters > 0:
            iters = iters[: self.max_iters]
        return iters

    def budget_left(self) -> float:
        """剩余预算秒（`budget_sec <= 0` = 不限）。"""
        if self.budget_sec <= 0:
            return float("inf")
        return self.budget_sec - (time.time() - self.t0)

    # ---- 产物补传（best-effort；两个方法都**永不抛**，失败 = 产物停在本地）----

    def deliver_round(self, it: int) -> None:
        """一轮落盘后顺手把积压的轮次推给 hub（包含这一轮）。

        点与「落盘」同级是先后的：产物先自洽（`ArtifactStore.checkpoint`），再尽力出网
        ——反过来的话，一次慢网络就会把「本轮已完整落盘」这个事实推后到网络之后。

        **与 PPO 并行**（2026-09-22 用户指令）：后台模式下这里只是入队（非阻塞），真正的
        POST 发生在 `offline-deliver` 线程里；同步模式（`background=False`）保持旧行为。
        """
        if self.deliverer is None:
            return
        self.deliverer.submit_round(it)

    def deliver_final(
        self,
        *,
        it_end: int,
        state: str,
        summary: dict | None = None,
        end_it_reached: bool = False,
        seg_end_kind: str = "",
    ) -> None:
        """段末：补完积压 + 推一份摘要（跑到哪 / 什么状态 / 为什么停）。

        后台模式下同样只是入队，由 `close_delivery()` 做**有界** flush。
        `end_it_reached`（T6）：本段是否跑到计划终点（判据在驱动侧 `plan_run._end_it_reached`）。
        `seg_end_kind`（J2，三态 open/course/segment）：这一段是哪种段末 —— hub 据此决定
        「封课」还是「滚下一段」（判据在驱动侧 `plan_run._seg_end_kind`，本层只转发）。
        """
        if self.deliverer is None:
            return
        self.deliverer.submit_final(
            it_end=int(it_end),
            state=str(state),
            summary=summary,
            end_it_reached=end_it_reached,
            seg_end_kind=str(seg_end_kind or ""),
        )

    def close_delivery(self, timeout: float = DRAIN_FLUSH_SEC) -> None:
        """段末收线：给后台补传线程有界时间把积压推完（同步/未启用时是空操作）。

        段末**必须**调（三个出口都要）：不调的话段末摘要还躺在队里，进程一退就没了。
        """
        if self.deliverer is None:
            return
        self.deliverer.close(timeout)


def _resolve_deliverer(
    setup: RunSetup,
    *,
    store: ArtifactStore,
    backup: Path,
    log: Callable[[str], None] = _log_default,
) -> DelivererLike | None:
    """补传腿的装配点：显式注入 > 按 hub/outbox 开关现造 > None。

    50 行的嵌套条件从 `open_run_context` 原样搬出（`RunSetup` 只读；`store.root` /
    `backup` 是本次解析出来的派生落点）。
    """
    deliverer = setup.deliverer
    hub_url = setup.hub_url
    hub_token = setup.hub_token
    hub_course = setup.hub_course
    hub_lease = setup.hub_lease
    outbox_dir = setup.outbox_dir
    floor_it = setup.floor_it
    deliver = setup.deliver
    course = setup.course
    work_dir = setup.work_dir
    return (
        deliverer
        if deliverer is not None
        else (
            make_deliverer(
                FactorySpec(
                    hub_url=hub_url,
                    hub_token=hub_token,
                    run_id=store.run_id,
                    artifacts_dir=store.root,
                    course=hub_course,
                    # 可读名（`kaggle-o`）= dashboard 节点贡献统计里 PPO 组的列名
                    # （plan/offline-leg-ppo-attribution）。**为什么在这里算**：`worker_tag` 住
                    # `remote/job_lifecycle`(L3)，而 `deliver_proc`(L2) / `offline_deliver`(L1) 都在
                    # 它下面（本仓层号是 `tests/test_remote_dag.py` 逐条对账的）—— 那两个自己去算
                    # 就是向上依赖。本函数(L5) 是唯一装配点，两条入口（`run_loop` / `plan_run`）都过它。
                    # `offline=True` ⇒ `<env>-o`（本机 = `local`）：自主腿走的**就是**离线链路。
                    # 代价：这个参数表达式**先于** `make_deliverer` 返回 None 的判定求值（没有
                    # hub 时白探一次）。值得：它只是两个 `importlib` 判据（`common/env_probe`，
                    # 无 I/O、同参同值，`plan_handoff` 面向的是一次段启动而非热路径）。
                    worker_name=worker_tag(offline=True, hub_url=hub_url),
                    # 控制/状态文件的落点（只有子进程模式用）：`work_dir` **跨会话复用**，
                    # 所以文件名必须带会话身份（见 `DelivererProcess._new_state_path`）。
                    work_dir=work_dir,
                    # 本课租约 token（★M1b/P1-1「送信端」）：补传体据此推进 hub 侧活动起点。
                    hub_lease=hub_lease,
                    # 网络侧**备份抽屉**（拍板-3）：产物没能回传成功的轮次写这里。
                    # 落点 = 上面 `resolve_backup_root` 的产物（生产路径 = `<网络产物根>/backup`）。
                    backup_root=backup,
                    # ★ P0-1：outbox 分支在工厂里先于 hub_url/token 早退（见 `make_deliverer`）。
                    outbox_dir=outbox_dir or None,
                    floor_it=int(floor_it or 0),
                    # ★ 2026-10-24（评审 P1-4）：`anchors` 档的兜底步长必须是**本课程的**
                    #   `eval_every`，不能吃工厂缺省 5——`eval_every=1` 的课会因此只发 1/5 的轮。
                    eval_every=int(getattr(course, "eval_every", 5) or 5),
                    log=log,
                ),
            )
            if (deliver or str(outbox_dir or "").strip())
            else None
        )
    )


def open_run_context(setup: RunSetup) -> RunContext:
    """建（或接上）产物目录 + 写出本段的起点 checkpoint，返回运行上下文。

    起点 checkpoint（`it-{start_it}`）= 本 job payload 里那份 init_weights / opt：**没有
    它产物目录就不自洽**（续跑要「最后一轮的权重」，而第一轮的输入正是上一段的产物——
    把它也写进来，产物才真正可以独立重放）。

    **2026-11-20（§P0-3 第四刀）**：35 个关键字参数 → 一个 `RunSetup`。下面一段解包是为
    保持方法体**逐字不变**（与 `_settle_unit` 的手法同一份理由）：要改语义请改 `RunSetup`
    或方法体，别把「参数没了」当成「逻辑变了」。
    """
    plan, plan_sha256, manifest, job_dir, work_dir = _require_run_identity(setup)
    artifacts_dir = setup.artifacts_dir
    #: 装配点的历史缺省是 `"cpu"`（`run_standalone` 那条腿是 `"cuda"`，各自在入口解析）。
    device = "cpu" if setup.device is None else setup.device
    ts_code_cache_dir = setup.ts_code_cache_dir
    ts_tree = setup.ts_tree
    code_zip_bytes = setup.code_zip_bytes
    ts_code_zip_bytes = setup.ts_code_zip_bytes
    course = setup.course
    rollout_workers = setup.rollout_workers
    backup_root = setup.backup_root
    log = setup.log
    # ★ 事故回归：矛盾包在**任何落盘之前**当场拒收（曾经这条判据写反、又不住生产路径上）。
    _assert_plan_manifest_aligned(plan, manifest)
    root = resolve_artifact_dir(
        artifacts_dir, run_id=str(manifest.get("runId", "")), work_dir=work_dir
    )
    # 备份抽屉的落点（★ 2026-10-14，§3.4 C1）：与产物根**分开解析** —— 产物已默认本地盘，
    # 而备份必须是网络侧（人不在云机上；机器挂了本地盘一起没）。
    backup = resolve_backup_root(
        backup_root, run_id=str(manifest.get("runId", "")), work_dir=work_dir
    )
    # 轮形态（2026-10-23，`plan/anchor-full-rounds` S1/S2）：**开段时算一次**
    # （`first_it` = 产物里最小的一轮；`eval_every` = 课程的计划判据）。
    # `None` = 不装钩子 —— 课程缺失 / `eval_every<2` 时**退回今天的行为**（opt 每轮整份），
    # 并在 `for_store` 里响亮记一行；绝不把 `eval_every` 的缺省（1）当成“每轮都整份”去装。
    forms = round_forms.RoundForms.for_store(root, plan=plan, course=course, log=log)
    store = ArtifactStore(
        root,
        run_id=str(manifest.get("runId", "")),
        log=log,
        after_write=forms.after_write if forms is not None else None,
    )
    state = store.start(plan, manifest, plan_sha256=plan_sha256)
    resolved = replace(
        setup,
        plan=plan,
        plan_sha256=plan_sha256,
        manifest=manifest,
        job_dir=job_dir,
        work_dir=work_dir,
        device=device,
        backup_root=backup,
        code_zip_bytes=(
            code_zip_bytes if code_zip_bytes is not None else _read_opt_file(root, BUNDLE_CODE_NAME)
        ),
        ts_code_zip_bytes=(
            ts_code_zip_bytes
            if ts_code_zip_bytes is not None
            else _read_opt_file(root, TS_CODE_ZIP_NAME)
        ),
        # 缺省（0 = 自动）在这里解析：`open_run_context` 是唯一装配点，两条入口
        # （`--resume` 半离线 / 全离线包）都从这里过，解析一次就不会两边不一致。
        rollout_workers=(
            int(rollout_workers) if int(rollout_workers or 0) > 0 else cpu_worker_slots()
        ),
        deliverer=_resolve_deliverer(setup, store=store, backup=backup, log=log),
    )
    ctx = RunContext(
        resolved,
        store=store,
        round_forms=forms,
        ts_tree_dir=_ts_tree_root(ts_code_cache_dir, manifest),
    )
    if ctx.sample_mult != 1.0 or ctx.epoch_mult != 1.0:
        log(
            f"训练放大：样本×{ctx.sample_mult:g}、PPO epochs×{ctx.epoch_mult:g}"
            "（只作用于训练采样/更新；评估语料与计划身份不变）"
        )
    setup_cloud_eval(ctx)
    last = int(state.get("last_it", plan["start_it"]))
    seed_demo_blob_cache(
        manifest=manifest,
        job_dir=Path(job_dir),
        work_dir=Path(work_dir),
        artifacts_root=store.root,
        log=log,
    )
    seed_ref_blob_cache(
        manifest=manifest,
        job_dir=Path(job_dir),
        work_dir=Path(work_dir),
        artifacts_root=store.root,
        log=log,
    )
    _seed_start_checkpoint(ctx, job_dir=Path(job_dir), start_it=int(plan["start_it"]), last_it=last)
    # ★ 2026-10-11 事故：补传腿必须在**起点铺好之后**才起（曾经它在 `_seed_start_checkpoint`
    # 之前 start，于是首次扫盘看得到「铺到一半」的产物目录 —— 事故里它先扫到的正是
    # `import_bundle` 留在 `it-{manifest.it}` 的那一份，无账本行、hub 首写锁定 ⇒ 真 it1 永不到岸）。
    # 位置换一行，换来「首扫永远看到一个自洽的产物目录」是**结构性质**，不靠上游判据兜。
    if ctx.deliverer is not None:
        ctx.deliverer.start()  # 后台并行（未启用/同步模式时是空操作）
        st = ctx.deliverer.status()
        log(
            f"产物补传已启用：{st['hub_url']}（已投递 {st['delivered']} 轮，"
            f"待投递 {st['pending']} 轮；{'后台与 PPO 并行' if st['background'] else '同步'}"
            f"；模式 {st.get('mode', 'thread')}"
            "）——连不上就静默跳过，训练不受影响"
        )
    _carry_ts_tree(ctx, ts_code_cache_dir=ts_code_cache_dir, ts_tree=ts_tree)
    return ctx


def seed_demo_blob_cache(
    *,
    manifest: dict,
    job_dir: str | Path,
    work_dir: str | Path,
    artifacts_root: str | Path | None,
    log: Callable[[str], None] = _log_default,
) -> None:
    """run 启动期 demo bank 种子（x20 后续）：manifest.demo_sha 非空时，把 demo 字节
    落进 `work_dir/blob_cache/<sha>`（与 worker `resolve_blob` 的缓存键同规），此后逐轮
    缓存命中、零传输。

    字节来源（按序）：产物目录 `demo.npz`（bundle 导入布局）→ job 目录 blob 文件
    （hub-run 路径 post() 落盘）。任一命中但 sha 不符 = 跳过找下一个；全无 ⇒ 启动期
    **响亮拒绝**（不等跑到 it1 的 PPO 才炸；修法写进错误里）。
    run 模式没有可用的 hub blob 通道（逐轮 manifest 是节点本地合成的，hub 上无此 job），
    所以这里**不**尝试联网下载——离线腿走 bundle（自动带包），手工递送请预置文件或缓存。
    """
    sha = str(manifest.get("demo_sha", "") or "")
    if not sha:
        return
    cache = Path(work_dir) / "blob_cache"
    dst = cache / sha
    if dst.is_file():
        try:
            if sha256_file(dst) == sha:
                log(f"demo bank 缓存命中（{sha[:12]}…）——零传输")
                return
            log("demo bank 缓存损坏（sha 不符）——重新种子")
        except OSError:
            pass
    cands: list[Path] = []
    if artifacts_root is not None:
        cands.append(Path(artifacts_root) / "demo.npz")
    cands.append(blob_path(job_dir, BLOB_DEMO))
    for c in cands:
        try:
            raw = c.read_bytes()
        except OSError:
            continue
        if sha256_bytes(raw) != sha:
            log(f"demo 候选 {c} sha 不符——跳过")
            continue
        cache.mkdir(parents=True, exist_ok=True)
        tmp = dst.with_name(dst.name + ".tmp")
        tmp.write_bytes(raw)
        tmp.replace(dst)
        log(f"demo bank 已种子进 blob_cache（{len(raw) / 1e6:.1f}MB，{sha[:12]}…）")
        return
    raise ProtocolError(
        f"manifest 要 demo bank（sha={sha[:12]}…）但节点侧无字节：产物目录缺 demo.npz、"
        "job 目录缺 blob.demo、blob_cache 未命中——修法：用带 demo 的任务包重导"
        "（export_bundle 有课程 demo_bank 即自动打包），或把 demo.npz 放进产物目录"
    )


def seed_ref_blob_cache(
    *,
    manifest: dict,
    job_dir: str | Path,
    work_dir: str | Path,
    artifacts_root: str | Path | None,
    log: Callable[[str], None] = _log_default,
) -> None:
    """run 启动期 ref 权重种子（§363 kickstart BC 锚）：与 `seed_demo_blob_cache` 同规——
    manifest.ref_sha 非空时，把 ref 原始字节落进 `work_dir/blob_cache/<sha>`（内容寻址键 =
    sha256(raw) = ref_weights_fp），此后逐轮缓存命中、零传输。

    字节来源（按序）：产物目录 `ref_weights.json`（bundle 导入布局）→ job 目录 `blob.ref`。
    任一命中但 sha 不符 = 跳过找下一个；全无 ⇒ 启动期**响亮拒绝**（不等跑到 it1 的 PPO
    装载才炸）。run 模式没有可用的 hub blob 通道（逐轮 manifest 是节点本地合成的，hub 上
    无此 job），所以这里**不**尝试联网下载——离线腿走 bundle（自动带包），手工递送请预置
    文件或缓存。

    ★ 2026-10-03 现场（x20-adv-hurt 首跑）：bundle 带了 code/ts/init 却没带 ref ⇒ 云端
    `plan_run._run_iteration` 用 `run_job("", "", …)` 合成轮次，`resolve_blob` 未命中后向
    **空 base_url** 发 GET：`ValueError: unknown url type` ×3 重试耗尽，it1 处整段失败。
    """
    sha = str(manifest.get("ref_sha", "") or "")
    if not sha:
        return
    cache = Path(work_dir) / "blob_cache"
    dst = cache / sha
    if dst.is_file():
        try:
            if sha256_file(dst) == sha:
                log(f"ref 权重缓存命中（{sha[:12]}…）——零传输")
                return
            log("ref 权重缓存损坏（sha 不符）——重新种子")
        except OSError:
            pass
    cands: list[Path] = []
    if artifacts_root is not None:
        cands.append(Path(artifacts_root) / "ref_weights.json")
    cands.append(blob_path(job_dir, BLOB_REF))
    for c in cands:
        try:
            raw = c.read_bytes()
        except OSError:
            continue
        if sha256_bytes(raw) != sha:
            log(f"ref 候选 {c} sha 不符——跳过")
            continue
        cache.mkdir(parents=True, exist_ok=True)
        tmp = dst.with_name(dst.name + ".tmp")
        tmp.write_bytes(raw)
        tmp.replace(dst)
        log(f"ref 权重已种子进 blob_cache（{len(raw) / 1e6:.1f}MB，{sha[:12]}…）")
        return
    raise ProtocolError(
        f"manifest 要 kickstart ref（sha={sha[:12]}…）但节点侧无字节：产物目录缺 "
        "ref_weights.json、job 目录缺 blob.ref、blob_cache 未命中——修法：用带 ref 的任务包"
        "重导（export_bundle 见 job 目录 blob.ref 即自动打包），或把 ref_weights.json 放进产物目录"
    )


def _reseed_anchors(
    *,
    manifest: dict,
    job_dir: str | Path,
    work_dir: str | Path,
    artifacts_root: str | Path | None,
    log: Callable[[str], None] = _log_default,
) -> int:
    """每轮开跑前把锚点（ref / demo）**缺了就补回** `blob_cache`。返回补了几件。

    第三道兜底（2026-11-11 o2-notax it163）：`blob_cache` 是**有预算的**（三树合计 256MB，按
    mtime 丢最旧）。段启动时种进来的 ref/demo 只此一份，自主腿没有下载通道 —— 它们被清掉的
    下一轮，`_fetch_ref` 向空 base_url 发 GET = 确定性 `ProtocolError` = 整段死。另外两道是
    「读命中 touch」（不让它们变最旧）与「prune 不删锚点」（`download.anchor_shas`）；这一道
    管的是**已经没了**的情形：从产物目录 `ref_weights.json` / `demo.npz`、包根 `blob.ref` 重种。

    只看「在不在」，**不重算 sha**：命中路径由一个 stat 走完（每轮哈希 0.4MB 是无谓开销）；
    损坏的件由 `resolve_blob` 的 sha 校验兜（它会报“cache 命中但 sha 不符”并重取）。
    在 = 完全不动（不写盘、不改 mtime，否则 prune 的读数会失真）。
    """
    cache = Path(work_dir) / "blob_cache"
    filled = 0
    for sha_key, seed in (
        ("ref_sha", seed_ref_blob_cache),
        ("demo_sha", seed_demo_blob_cache),
    ):
        sha = str(manifest.get(sha_key, "") or "")
        if not sha or (cache / sha).is_file():
            continue
        seed(
            manifest=manifest,
            job_dir=job_dir,
            work_dir=work_dir,
            artifacts_root=artifacts_root,
            log=log,
        )
        filled += 1
    return filled


def _read_opt_file(root: Path, name: str) -> bytes:
    """产物目录里的可选件字节（缺失 → 空：调用方按在线链路处理或响亮报错）。"""
    p = root / name
    try:
        return p.read_bytes() if p.is_file() else b""
    except OSError:
        return b""


def _ts_tree_root(cache_dir: Path | None, manifest: dict) -> Path | None:
    """TS 运行时树的根（评估器的 `cwd`）：`<cache>/<ts_code_sha256>`，缺 sha 时退回 cache 本体。

    内容寻址的 cache 布局是 `<cache>/<sha>/{tools/sim,src,...}`（`ensure_ts_cache_layout`）；
    云机评估最终要的是「有 `EVAL_SCRIPT`（`common/protocol.py`）的那个目录」，所以宁可在这里
    多探一层，也不把「相对路径 + bun 在 PATH」这条前提留在调用点靠猜。
    """
    if cache_dir is None:
        return None
    cache = Path(cache_dir)
    sha = str(manifest.get("ts_code_sha256", "") or "")
    cand = cache / sha if sha else None
    for p in (cand, cache):
        if p is not None and (Path(p) / EVAL_SCRIPT).exists():
            return Path(p)
    return cand if (cand is not None and Path(cand).is_dir()) else None


def _seed_start_checkpoint(ctx: RunContext, *, job_dir: Path, start_it: int, last_it: int) -> None:
    """把起点（`it-{start_it}`）补进产物目录（已有则不动），并把**起点动量**种子进 blob_cache。

    ★ 2026-10-04 现场（x20-adv-acc，离线盘占在线课程）：起点有 `opt.tar` 字节、`last_opt_sha`
    也照它算了，但**没人把它写进 `blob_cache`** —— 而自主段用 `run_job("", "")` 合成轮次、
    `resolve_blob` 只认 `blob_cache/<sha>`（cache / preloaded / download 三源）⇒ it196 解析
    opt 时 miss，向空 base_url 发 GET：`unknown url type: '/jobs/…/blob?name=opt'` ×3 重试耗尽，
    整段停在 PPO 之前（rollout 每重试一次白跑 33s）。

    失败链的两处（本次都堵掉）：
      ① 字节在**手边**（产物目录 `it-{n}/opt.tar` / 包根 `opt.tar` / job 目录 `blob.opt`）却
         从不进 blob_cache ⇒ `seed_opt_blob_cache`（与 `seed_ref_blob_cache` 同规）；
      ② `last_opt_sha` 原来会**退回 manifest.opt_sha** —— 那是 hub 侧字节的地址，自主段没有
         下载通道 ⇒ 声明一个拿不到的 sha = 必失败。没有本地字节就如实置空（本段 Adam 从头，
         日志响亮说明），**绝不**幽灵声明。
    """
    if last_it > start_it or ctx.store.weights_path(start_it).exists():
        # 起点已在产物里（bundle 导入 / 续跑锚点 / 上一会话的尾巴）：只补 cache 与 sha。
        ctx.last_opt_sha = seed_opt_blob_cache(
            manifest=ctx.manifest,
            store_opt=ctx.store.opt_path(start_it),
            job_dir=job_dir,
            work_dir=ctx.work_dir,
            log=ctx.log,
        ) or str(_stored_opt_sha(ctx, start_it) or "")
    else:
        src = job_dir / "init_weights.json"
        if not src.exists():
            raise ProtocolError(
                f"缺起点权重 init_weights.json（自主段的起点无从落盘，拒收）：{src}"
            )
        opt = _opt_bytes_from_manifest(ctx)
        if not opt:
            # ★ 2026-10-11：任务包把起点动量放在**包根** `opt.tar`（`import_bundle` 解出来就在那儿）。
            # 旧实现靠 `import_bundle` 顺手复制到 `it-{manifest.it}`（错的那一格）+ 本函数从
            # `manifest.opt_init`/`opt_sha` 取，两路都不覆盖包根这份；“起点单源化”删掉那条复制后
            # 它就成了唯一落点 —— 漏了它 = **云上 Adam 黍黍归零**（一个静默的精度回归）。
            # 两态都认（`opt.tar`/`opt.delta`）：包根那份可能来自一条**离线段**的导出
            # （逐轮回传的就是 `BOD1` 容器 ⇒ 名字跟着内容走成 `.delta`）。
            cand = delta_files.find_existing(job_dir, "opt.tar")
            if cand is not None:
                opt = cand.read_bytes()
        # 不记账本（row=None）：起点不是一轮训练。写进去会多出一条无 agg/report 的行，
        # 而「账本一行 = 一轮」是它给人看曲线的唯一契约（详见 ArtifactStore.checkpoint）。
        ctx.store.checkpoint(start_it, weights_json=src.read_bytes(), opt_tar=opt)
        ctx.log(
            f"起点已落盘：it{start_it}（{src.name}{' + opt' if opt else '，无 opt（Adam 从头）'}）"
        )
        ctx.last_opt_sha = seed_opt_blob_cache(
            manifest=ctx.manifest,
            store_opt=ctx.store.opt_path(start_it),
            job_dir=job_dir,
            work_dir=ctx.work_dir,
            log=ctx.log,
        ) or str(_stored_opt_sha(ctx, start_it) or "")
    if not ctx.last_opt_sha and str(ctx.manifest.get("opt_sha", "") or ""):
        # 字节不在手边而 hub 侧有：说清后果与修法，别让「动量悄悄归零」成为静默行为（D5）。
        ctx.log(
            "WARN: manifest 声明了 opt_sha（hub 侧有动量）但节点侧无字节——自主段没有下载"
            "通道，本段按 Adam 从头跑；要带走动量请重导任务包（导出机 job 目录需有 blob.opt）"
            "或换带 opt.tar 的包"
        )


def seed_opt_blob_cache(
    *,
    manifest: dict,
    store_opt: Path,
    job_dir: Path,
    work_dir: Path,
    log: Callable[[str], None] = _log_default,
) -> str:
    """把起点动量种子进 `blob_cache/<sha>`，返回**可兑现的** sha（无本地字节 ⇒ 空串）。

    为什么必须进 blob_cache：自主段的合成轮用 `run_job("", "")`，`resolve_blob` 只认
    `blob_cache/<sha>`（cache / preloaded / download 三源）⇒ 字节留在产物目录 = 每轮 miss。
    为什么不用 `manifest.opt_sha` 当声明：那是 hub 侧字节的地址，自主段没有下载通道；本地
    这份字节的 sha 才是能兑现的（不符时记一行——包与 job 不同源的体检）。
    字节来源（按序）：产物里的 `it-{n}/opt.tar`（bundle 导入 / 续跑锚点布局）→ 包根
    `opt.tar` → job 目录 `opt.tar` / `blob.opt`。全无 ⇒ 空串 + 静默（起点无动量是合法
    形态：全新 run / 首轮）。
    """
    got_sha = ""
    raw = b""
    src_used: Path | None = None
    cands: list[Path] = [Path(store_opt)]
    for root in (Path(job_dir), Path(job_dir).parent):
        # 两态都认：包根/兄弟 job 目录里那份可能是 `opt.delta`（名字跟着内容走）
        p = delta_files.find_existing(root, "opt.tar")
        if p is not None:
            cands.append(p)
    cands.append(blob_path(job_dir, BLOB_OPT))
    for c in cands:
        try:
            b = c.read_bytes()
        except OSError:
            continue
        if b:
            raw, src_used, got_sha = b, c, sha256_bytes(b)
            break
    if not raw:
        return ""
    # ★ 2026-10-15（离线 opt delta 的读侧落地，与 `weights_standard` 同口径）：副本/锚点里的那份
    #   可能是 **BOD1 容器**（离线腿逐轮原样回传的就是它）⇒ **先落成整份**再算 sha 与种子：
    #   否则「起点动量」被种子成一个解不开的容器，声明的地址也与本机实际装载的字节对不上
    #   （消费者当场 `ReadError: invalid header`，而离线段没有下载通道可退）。
    raw = opt_standard.land_opt_bytes(
        opt_standard.LandOptAsk(
            raw=raw,
            path=src_used,
            blob_roots=_blob_roots_of(work_dir),
            extra_roots=(Path(store_opt).parent.parent, Path(job_dir)),
            work_dir=work_dir,
            log=log,
        )
    )
    got_sha = sha256_bytes(raw)
    want = str(manifest.get("opt_sha", "") or "")
    if want and got_sha != want:
        log(
            f"WARN: 起点 opt 字节 sha={got_sha[:12]}… 与 manifest.opt_sha={want[:12]}… 不符"
            "——按本地字节走（合成轮声明本地这份）"
        )
    cache = Path(work_dir) / "blob_cache"
    dst = cache / got_sha
    if not dst.is_file():
        try:
            cache.mkdir(parents=True, exist_ok=True)
            tmp = dst.with_name(dst.name + ".tmp")
            tmp.write_bytes(raw)
            tmp.replace(dst)
        except OSError as e:  # 写缓存失败不拦段：解析处会按「字节不可得」响亮失败
            log(f"WARN: 起点 opt 种子写缓存失败（{type(e).__name__}: {e}）")
            return ""
    log(
        f"起点动量已种子进 blob_cache（{len(raw) / 1e6:.1f}MB，{got_sha[:12]}…，源={src_used}）"
        "——逐轮缓存命中、零传输"
    )
    return got_sha


def _stored_opt_sha(ctx: RunContext, it: int) -> str:
    """产物里那一轮的 opt 地址 —— **可兑现的**那个（`landed_opt_sha`：先落地 + 种子再声明）。

    为什么不能直接算文件的 sha：离线腿回传的产物本体是 BOD1 容器 ⇒ 那是个「解不开的地址」
    （`train_core` 只认 `blob_cache/<sha>`，而这里会声明容器自己的 sha）。本机链上找不到基准时
    **响亮记一行**并置空：本段按无动量跑（Adam 从头），绝不幽灵声明一个拿不到的 sha。
    """
    p = ctx.store.opt_path(it)
    if not p.exists():
        return ""
    try:
        return opt_standard.landed_opt_sha(
            p, ctx.store.root, blob_roots=_blob_roots(ctx), log=ctx.log
        )
    except ProtocolError as e:
        ctx.log(f"WARN: it{it} 的 opt 是 delta 容器且本机找不到基准（{e}）——本段按无动量跑")
        return ""


def _opt_bytes_from_manifest(ctx: RunContext) -> bytes:
    """job payload 带来的 opt（内联 base64 优先，其次内容寻址 blob 缓存）；无则空。"""
    inline = str(ctx.manifest.get("opt_init", "") or "")
    if inline:
        try:
            return decode_opt_tar(inline)
        except Exception as e:  # 损坏的内联 opt 不该让整段跑不起来（下场是动量归零）
            ctx.log(f"内联 opt 解码失败（{type(e).__name__}）——本段起点不带 Adam 动量")
            return b""
    sha = str(ctx.manifest.get("opt_sha", "") or "")
    if sha:
        for root in _blob_roots(ctx):
            p = root / sha
            if p.exists():
                return p.read_bytes()
    return b""


def _blob_roots(ctx: RunContext) -> list[Path]:
    """blob_cache 的候选根（worker 侧 = `code_root.parent/blob_cache`，code_root 缺省
    是 `work_dir/code_cache`）。"""
    roots: list[Path] = []
    if ctx.code_cache_dir is not None:
        roots.append(Path(ctx.code_cache_dir).parent / "blob_cache")
    roots.append(ctx.work_dir / "blob_cache")
    return roots


def _blob_roots_of(work_dir: str | Path) -> list[Path]:
    """没有 `ctx` 时的同一份候选根判据（`seed_opt_blob_cache` / `seed_ref_blob_cache` 这些
    只拿得到 `work_dir` 的调用点用；顺序与 `_blob_roots` 一致）。

    判据的**唯一实现**在 `remote/land_provider.blob_roots_of`（2026-10-22：notebook 一键包也要
    同一份根，而它只能延迟 import 模块）；本函数只转发，避免第二份会漂的清单。
    """
    return land_provider.blob_roots_of(work_dir)


def _carry_ts_tree(
    ctx: RunContext, *, ts_code_cache_dir: Path | None, ts_tree: Path | None
) -> None:
    """把 TS 运行时树拷进产物目录（一次，~几 MB）——产物因此**自洽可续**。

    为什么值得拷贝：续跑的唯一凭据就是这个目录；没有 TS 树，换台机器/新会话拿着 zip
    也跑不了 rollout（而 hub 可能早就没了，没处下载）。失败只记日志（不阻断训练）。
    """
    dst = ctx.store.root / TS_TREE_DIR
    if dst.is_dir():
        return
    src = Path(ts_tree) if ts_tree is not None else ts_code_cache_dir
    if src is None or not Path(src).is_dir():
        return
    try:
        shutil.copytree(src, dst, dirs_exist_ok=True)
        ctx.log(f"TS 运行时已随产物携带：{dst}")
    except OSError as e:
        ctx.log(f"TS 运行时拷贝失败（续跑时需自带 --ts-root）: {e}")


def setup_cloud_eval(ctx: RunContext) -> None:
    """建云机评估的**后台**执行者（与下一轮 PPO 并行）。无可评语料/环境不对 ⇒ 关掉，不拖训练。

    为什么不是「直接调 run_cloud_eval」：那是阻塞式（本机 100 局 × 0.8s ≈ 80s 占满一个
    迭代的墙钟），而用户口径与 trainer 一致——**eval 跑在 CPU 上，不该阻塞 PPO**。
    """
    if not ctx.eval_on_cloud:
        return
    try:
        from remote.offline_eval import CloudEvalRunner, default_slots, eval_plan_of
    except ImportError as e:  # rl 包不在（截断的代码快照）——响亮记一笔，不拖训练
        ctx.log(f"WARN: 云机评估不可用（{e}）——本段不评估")
        ctx.eval_on_cloud = False
        return
    try:
        # 语料口径从课程读；`rollout_workers` 只是**记录在案**（日志里报出来，便于对照）。
        ep = replace(eval_plan_of(ctx.course), rollout_workers=int(ctx.rollout_workers or 0))
    except Exception as e:
        ctx.log(f"WARN: 云机评估计划不可读（{type(e).__name__}: {e}）——本段不评估")
        ctx.eval_on_cloud = False
        return
    if not ep.enabled:
        if str(getattr(ctx.course, "mode", "") or "") == "option-low":
            # option-low 的干净评估走 G3 门禁（`tools/sim/eval-option-low-gate.ts`），课程根本
            # 不读 m1 的 stage 语料（`CourseConfig` 会让 `eval_stages` / `eval_games_per_stage`
            # 直接拒收）⇒ 这里不是「没配」，是**不适用**。报「没配语料」只会让人去改一个不存在的旋钮。
            ctx.log("云机 A 层评估对 option-low 不适用（干净评估走 G3 门禁）——本段不跑 A 层")
        else:
            ctx.log(
                "云机 A 层评估开着，但课程没配语料（eval_stages 空或 eval_games_per_stage=0）"
                "——本段不会真评"
            )
        ctx.eval_on_cloud = False
        return
    ctx.eval_plan = ep
    # 缺省并发在这里解析成**真实数字**（日志里就不是「缺省」两个字了）。口径与 rollout 相同
    # （`cpu_worker_slots`）：两者交替跑，谁也不为谁留核数。
    ctx.eval_slots = int(ctx.eval_slots) if int(ctx.eval_slots) > 0 else default_slots()
    ctx.log(
        f"云机 A 层评估已启用（**与下一轮 PPO 并行**，CPU）：每 {ep.eval_every} 轮 × "
        f"{len(ep.stages)} 关 × {ep.n_seeds} 种种子（diff={ep.difficulty}，并发 {ctx.eval_slots} 局"
        + (
            f"；rollout 并行 {ctx.rollout_workers}（同一口径、互不预留，但**本轮的评估跑完才开"
            f"下一轮 rollout**，最多等 {EVAL_ALTERNATE_WAIT_SEC:.0f}s）"
            if ctx.rollout_workers
            else ""
        )
        + "）——与 in-loop 同一份语料/行 schema；结果落产物目录的 eval_log.jsonl"
    )
    ctx.eval_runner = CloudEvalRunner(
        eval_job_builder(ctx, ep), log=ctx.log, on_round_done=_eval_round_done(ctx)
    )


def _eval_round_done(ctx: RunContext) -> Callable[[int, dict], None]:
    """评估落账后的钩子：把这一轮**重投**一次（补上刚产生的 `eval_rows`）。

    时序事实：产物 POST 在落盘之后立刻发出（与 PPO 并行），而评估还在飞——所以第一次投递
    时这一轮的逐局行还不存在。hub 对重复投递幂等但**仍会并账** eval 行，所以重投一次就把
    读数补齐（否则云上评的读数只能等到段末 artifacts zip）。
    """

    def on_done(it: int, result: dict) -> None:
        if not (isinstance(result, dict) and result.get("ran")):
            return
        if ctx.deliverer is None:
            return
        # 幂等补传：首次投递时这一轮的逐局行还没产生，重投一次把读数补齐（见本函数 docstring）。
        ctx.deliverer.submit_eval_round(int(it))

    return on_done


@dataclass
class _EvalLayout:
    """本腿 scratch 落点的一次解析结果（`None` 也要缓存：回退后不再每轮各等一次上界）。"""

    layout: scratch.ScratchLayout | None = None
    resolved: bool = False


def _eval_scratch_layout(ctx: RunContext, ep: Any) -> scratch.ScratchLayout | None:
    """解析 + 安装本腿的 scratch（一次）；`None` = 回退原地。

    ★ 2026-10-14（`plan/offline-local-disk-first` §3.3 A4 / 评审 P0-3）：**裸调用一律包上界**，
    与 rollout 腿同口径（此前常态五处 + 安装失败收尾一处全是裸调：挂在坏挂载点上的
    `mkdir`/`open`/`write` 既不返回也不抛，而 `_layout` 跑在**主训练循环线程**上
    —— 现场 139s 静默就是这么来的）。
    上界只弃线程、**不杀**（`common.platform_utils.call_bounded`）⇒ 带界的那一笔等满即返回，
    接着走**回退原地**：评估是旁路，宁可不搬，不能拖训练。
    """
    layout = None
    if str(ctx.ts_tree_dir or ""):
        t0 = time.time()
        why = ""
        try:
            ok, picked = call_bounded(
                partial(
                    scratch.open_scratch,
                    ctx.store.root,
                    # 本轮局数 = 关数 × 种子数（`offline_eval.eval_pairs` 同一口径）；
                    # eval 单局产出 ~3.4KB ⇒ 需求极小，判据只有容量一条（速度闸已删）。
                    need_bytes=scratch.need_bytes_for(
                        max(1, len(ep.stages) * ep.n_seeds), scratch.SCRATCH_EST_EVAL_BYTES
                    ),
                    log=ctx.log,
                ),
                game_watch.DRAIN_CEILING_SEC,
                name="eval-scratch-pick",
            )
        except ProtocolError as e:  # env 显式指定但不可写 ⇒ 评估腿记一笔、走原地
            ctx.log(f"WARN 云机评估 scratch 落点不可用（{e}）——本轮评估走原地")
            ok, picked = True, None
        if not ok:
            why = f"落点解析超界＞{game_watch.DRAIN_CEILING_SEC:g}s"
            ctx.log(
                f"WARN 云机评估 scratch 落点解析超界（{game_watch.DRAIN_CEILING_SEC:g}s 内没返回）"
                "——本轮评估走原地（评估是旁路：宁可不搬，不拖训练）"
            )
            picked = None
        layout = picked
        if layout is not None:
            src = Path(str(ctx.ts_tree_dir))
            ok_tree, tree_ok = call_bounded(
                partial(scratch.install_tree, src, layout.ts_for(src.name), log=ctx.log),
                game_watch.SCAN_CEILING_SEC,
                name="eval-scratch-ts",
            )
            if not src.is_dir() or not ok_tree or not tree_ok:
                why = (
                    f"TS 树装不过去（≤{game_watch.SCAN_CEILING_SEC:g}s）"
                    if src.is_dir()
                    else "TS 树源目录不在"
                )
                ctx.log("WARN 云机评估 TS 树换本地盘失败或超界——本轮评估回落原地（不搬）")
                layout = None
        where = (
            f"本地:{layout.job}"
            if layout is not None
            else f"网络(回退原地｜成因={why or 'ts_tree_dir 未配置'})"
        )
        ctx.log(f"[eval-cloud] 落点={where}｜建布局 {time.time() - t0:.2f}s")
    return layout


def _eval_land_weights(ctx: RunContext, it: int) -> Path:
    """本轮评估要用的权重 = **整份**（store 里那份可能是 delta 容器）。空路径 = 本轮不评。

    ★ 2026-10-16（云机 eval 整轮 `JSON Parse error: Unexpected identifier "BWD1"` 的根因，
    `docs/nn/remote-transport.md` §101）：离线段逐轮回传走 R1 —— `it-NNN/weights.json` 里
    装的是 int16 delta 容器（`BWD1`，`remote/weights_delta`），hub 原样落位。TS 导出器是
    `JSON.parse` 的（`tools/sim/export-eval-game.ts:1418`）⇒ 每局都撞在魔数上（rc=1），
    serve-pool 回退到熔断阈值后整轮 0 读数。rollout 腿在 `plan_run._run_iteration` 里
    **先落地再装载**，eval 腿此前没这一步（§98 的接线点名单漏了这一处）。

    用**旁路缓存**（`standard_weights_copy`）：产物本体保持 delta ⇒ deliver 腿发送的字节、
    hub 侧 duplicate/conflict 判据、账本指纹**全都不变**，而这里拿到的是能直接装载的整份
    ——也顺带让 `wver`（字节 sha256）与本机/节点评的同一 W(it) 真正逐位相同。
    基准逐字节找不到 ⇒ 记一行并交回空路径（评估是旁路：缺基准只丢这一轮读数，不拖训练）。
    """
    raw = ctx.store.weights_path(it)
    try:
        return weights_standard.standard_weights_copy(raw, ctx.store.root, log=ctx.log)
    except ProtocolError as e:
        ctx.log(f"WARN 云机评估 it{it} 的权重是 delta 容器且基准不在本机（{e}）——本轮不评")
        return Path("")


def _eval_relocate_weights(
    ctx: RunContext,
    holder: _EvalLayout,
    layout: scratch.ScratchLayout | None,
    it: int,
    weights: Path,
) -> tuple[Path, Path, str] | None:
    """把当轮权重与 TS 根换到节点本地盘；返回 `(weights, work_dir, ts_root)`，`None` = 原地。

    任一清理/安装步骤超界或失败 ⇒ **本段**降级到回退原地（`state["layout"] = None`：不再每轮
    各付一次注定等满的上界），并响亮一行。
    """
    if layout is None or not str(weights):
        return None
    # 上一轮的 game 目录/权重当场回收（占用有界；轮与轮串行 ⇒ 不会删到在跑的）。
    # ★ A4：这三处也包上界。
    ok_c1, _ = call_bounded(
        partial(scratch.clear_dir, layout.eval_dir),
        game_watch.DRAIN_CEILING_SEC,
        name="eval-scratch-clear",
    )
    ok_c2, _ = call_bounded(
        partial(scratch.clear_dir, layout.eval_weights_for(int(it)).parent),
        game_watch.DRAIN_CEILING_SEC,
        name="eval-scratch-clear-w",
    )
    dst_w = layout.eval_weights_for(int(it))
    ok_ins, ins_ok = call_bounded(
        partial(scratch.install_file, weights, dst_w, log=ctx.log),
        game_watch.DRAIN_CEILING_SEC,
        name="eval-scratch-weights",
    )
    if ok_c1 and ok_c2 and ok_ins and ins_ok:
        # 逐字节拷贝 ⇒ key16/wver 不变（账本可配对）
        return dst_w, layout.eval_dir, str(layout.ts_for(Path(str(ctx.ts_tree_dir)).name))
    # 旧代码在这里还有第 6 个裸调用（`clear_dir(layout.eval_dir)` 清半截拷贝）。
    # 现在**不再清**：降级后本段不会再碰这个 scratch，留下的至多是一个
    # `install_file` 的 `.tmp-<pid>`（原子安装的子产物），段末随容器一起没。
    ctx.log(
        f"WARN 云机评估落点段超界或失败（≤{game_watch.DRAIN_CEILING_SEC:g}s/步）"
        f"——本段评估回落原地（权重 {weights}）"
    )
    holder.layout = None
    return None


def eval_job_builder(ctx: RunContext, ep: Any) -> Callable[[int], CloudEvalSpec]:
    """`it` → `run_cloud_eval` 的入参对象（**提交时才求值**：权重路径按当轮算）。

    权重用 `it-NNN/weights.json` 而不是任何「活指针」：那是这一轮不可变且已在盘上的
    W(it)，`wver` 因此与本地/节点评同一份权重时逐位相同（账本可配对）——**前提是它先被
    落地成整份**（`_land_weights`）：离线段那份文件里装的是 delta 容器，而 `wver` 是字节的
    sha256，拿容器算就与本地/节点评的同一 W(it) 配不上对。

    ★ 2026-10-08（plan/rollout-local-scratch §2 P0-5）：**三样热数据换到节点本地盘**
    （TS 运行时树 / 当轮权重 / 每局 `game_dir`）—— 94 路冷启动读同一棵树、200 次
    mkdir+写+读的**元数据操作**都从网络挂载点上拿走。**逐局账本不动**（`eval_log.jsonl`
    仍在产物目录：`settle_eval_summary` 的聚合读面是**文件**，且那是 cell 死后唯一能续跑的凭据）。
    换不过去就**逐字**走今天的行为（评估是旁路：宁可不搬，不能拖训练）。
    """
    #: 每轮 build 都重建一次（runner 串行评轮）⇒ 上一轮的 game 目录/权重当场回收，占用有界。
    holder = _EvalLayout()
    # 可选依赖：`remote.offline_eval` 在截断的代码快照里可能整个不在（`rl` 包缺席）。
    # 这里与 `setup_cloud_eval` 同口径延迟 import；它已在本模块的依赖闭集白名单里（L2 ⇐ L5）。
    from remote.offline_eval import CloudEvalSpec

    def _layout() -> scratch.ScratchLayout | None:
        """本腿的 scratch 只解析一次（成功与回退都缓存，回退后不再每轮各等一次上界）。"""
        if not holder.resolved:
            holder.layout = _eval_scratch_layout(ctx, ep)
            holder.resolved = True
        return holder.layout

    def build(it: int) -> CloudEvalSpec:
        layout = _layout()
        weights = _eval_land_weights(ctx, int(it))
        ts_root = ctx.ts_tree_dir or ""
        work_dir = ctx.work_dir / "eval-work"
        moved = _eval_relocate_weights(ctx, holder, layout, int(it), weights)
        if moved is not None:
            weights, work_dir, ts_root = moved
        # 参数对象（2026-11-22 P0-3）：以前这里是一张关键字表，`CloudEvalRunner._loop` 再
        # `run_cloud_eval(**params)` 展开 —— 键名拼错要等到后台线程执行才可能被发现，取错值
        # 更是静默（`ts_code_sha256` 错 = 跨轮暖池 key 对不上、`game_timeout_sec` 错 = 丢掉
        # 「显式 vs 兜底」的区别）。现在字段名在这里就被 mypy/守卫检查。
        return CloudEvalSpec(
            plan=ep,
            it=int(it),
            weights_path=weights,
            # ⚠ 账本**不动**：逐局行走真产物目录的 eval_log.jsonl（plan §2 P0-5 第 4 条已删）。
            eval_jsonl=ctx.store.root / ArtifactStore.EVAL_LOG_NAME,
            ts_root=ts_root,
            work_dir=work_dir,
            course=ctx.course,
            course_fp=str(ctx.manifest.get("course_fp", "") or ""),
            # eval 跨轮池的 key：来自 manifest，不从 ts_root 路径反推（scratch 下不是 sha）。
            ts_code_sha256=str(ctx.manifest.get("ts_code_sha256", "") or ""),
            slots=ctx.eval_slots,
            # **原样传 0（= 没指定）**：由 `run_cloud_eval` 按 `common/game_watch.py` 解析成
            # 「首次尝试 = 5s（用户口径：单局 >5s 肯定不正常）、重试 ×4」；显式给了正数就完全
            # 按用户给的数且不对重试放大（配置说了算）。不在这里提前解析，是因为「显式 vs
            # 兜底」这个区别决定了重试要不要放宽，解析一次就丢了这个信息。
            game_timeout_sec=float(ctx.eval_game_timeout_sec or 0.0),
            log=ctx.log,
        )

    return build
