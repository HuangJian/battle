"""loop_export —— **产物出包**：协作对象 `BundleExporter`（2026-11-28，P0-1 第三刀）。

这一簇 4 个成员共享一个判据：**「这一轮要给出去的东西」**——把产物打成能被别人拿走 / 上传的东西。

- `ensure_ts_code`：把 rollout 用的 TS 运行时打成 `ts_code.zip`（内容寻址，同源码只传一次；
  2026-10-10 起与 `code.zip` 共用**集群会话快照**，见 `remote/code_snapshot.py`）。
- `volume_plan_block`：离线计划里必须带上的**动态采集块**——节点没有 hub 的 jsonl，est 只能被钉在
  计划里（`--stages` 不可解析 / est ≤ 0 一律**响亮退出**，静默降级回老口径正是要防的事）。
- `export_offline_bundle`：`--export-bundle`——it..it+n-1 打成**可上传云机**的全离线任务包。
- `export_weights`：权重归档（只归档不自动清理）。
- `ts_code_view`：上面那份懒建缓存的公开读数。

本文件里唯一一条方法间调用链就在这一簇：`export_offline_bundle` → `volume_plan_block`。

## 为什么从混入改成协作对象（P0-1 第三刀）

原先这是 `TrainingSteps` 的第三个基类（`TrainingExport`），与 `TrainingRemote` / `TrainingEval`
平摊同一个实例：4 个惰性缓存槽写在组合根、由远端两簇读；`args` / `_rotate_seed` / `_traj_root` /
`bun` 是借来的槽位，`_remote_ppo` 是借来的方法。现在：

* **状态归自己**：`_ts_code_sha256` / `_ts_code_zip_path` / `_replay_converter_sha256` /
  `_replay_converter_path` 只存这里（原先在 `TrainingLoop.__init__` 声明）；
* **依赖有声明**：`BundleHost` 是 `Protocol`（`args` / `bun` / 三个只读 property / `remote_ppo`）；
* **组装一处**：`TrainingLoop.__init__` 造 `self.exporter = BundleExporter(self)`；
* **调用点不动**：组合根留 5 个一行转发壳（`_ensure_ts_code` / `_ensure_replay_converter` /
  `_export_offline_bundle` / `_export_weights` / `ts_code_view`）。

`remote_ppo` 是**宿主公开入口**（`TrainingLoop.remote_ppo`，一行转发 `_remote_ppo`）：
导出要整段发布 + 等结果，而那条组合路径属于远端腿；协作对象不伸手进 `_remote_ppo`，
只调协议里声明过的公开入口（调用时解析 ⇒ 既有 patch 仍命中）。

`volume_plan_block` **不**留壳：它只被本簇与用例调用（`export_offline_bundle` → 自己）。

## DI seam / 模块全局

`common.distribution`（`weights_fingerprint`）· `log` · `backup_weights` / `_MODE_BACKUP_PREFIX` 是**本模块**的
模块全局（patch 只有打在这里才生效）。三处**延迟** import（`biz.iter_job` / `worker.plan` /
`remote.code_snapshot` 等）是原有注入面，保留在方法体内。
"""

from __future__ import annotations

import hashlib
import os
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

import common.distribution
from common.log import log
from common.paths import REPO_ROOT
from common.proc import CaptureSpec, run_capture
from common.protocol import RUN_SEGMENT_DEFAULT_ITERS
from remote import weights_standard
from worker.archive import backup_weights
from worker.modes import _MODE_BACKUP_PREFIX


@dataclass(frozen=True)
class TsCodeView:
    """TS 运行时 zip 的**进程内缓存读数**（`ensure_ts_code` 懒建的结果）。

    `sha256 == ""` 就是「还没建」——那枚空串是 `ensure_ts_code` 自己的「无需重建」标记，
    所以读数不另造一个 `built: bool`（两个字段说是同一件事时，迟早会不一致）。
    """

    sha256: str
    zip_path: Path | None


class BundleHost(Protocol):
    """`BundleExporter` 需要的宿主面（`TrainingLoop` 提供；三个路径/种子都是**活**读数）。"""

    args: Any
    bun: Any

    @property
    def traj_root(self) -> Path:
        """轨迹根（`tmp/<课>/`，含 `it*` 轮目录）——分关 est 从这里的历史 shard 读。"""
        ...

    @property
    def jsonl_path(self) -> Path:
        """`training_log.jsonl` 的落点（全局 est 从它派生）。"""
        ...

    @property
    def rotate_seed(self) -> int:
        """本轮实际用的 rotateSeed（resume 后是继承值，不是 `args.rotate_seed` 的声明值）。"""
        ...

    def remote_ppo(
        self,
        it: int,
        rollout_spec: dict | None = None,
        *,
        plan_bytes: bytes | None = None,
        wait_timeout_sec: float = 0.0,
        export_path: str | Path | None = None,
    ) -> dict:
        """远端 PPO 的**组合入口**（发布 → 等结果 → 落位；`TrainingLoop.remote_ppo`）。"""
        ...


@dataclass(frozen=True)
class ExportPorts:
    """出包腿与外部世界的四件缝（P0-8，2026-12-04）。

    `log` / `weights_fingerprint` 原先只能 `setattr(lx, …)`；`build_plan` / `build_iter_spec`
    是方法内的延迟 import，用例只能改 **worker 模块的全局名** —— 那是全仓共享的模块对象，
    假计划构造器会漏进同时在跑的 check。收成端口后 `BundleExporter(host, ports=…)`
    是唯一注入点；缺省 `None` ⇒ 调用时回退模块全局 / 延迟 import，生产路径逐字不变。
    """

    log: Callable[[str], None] | None = None
    weights_fingerprint: Callable[[str], str] | None = None
    build_iter_spec: Callable[..., dict] | None = None
    build_plan: Callable[..., dict] | None = None


#: 生产缺省端口（调用时解析）。
EXPORT: ExportPorts = ExportPorts()


class BundleExporter:
    """产物出包（6 成员；见本模块头注）。"""

    def __init__(self, host: BundleHost, *, ports: ExportPorts = EXPORT) -> None:
        self._host = host
        #: P0-8：本簇的日志 / 指纹 / 计划构造（缺省全走模块全局，见 `ExportPorts`）。
        self._ports = ports
        #: TS 运行时 zip 的懒建缓存（写在这里、由远端两簇经 `ts_code_view()` 读）。
        self._ts_code_sha256 = ""
        self._ts_code_zip_path: Path | None = None
        #: P2（plan/replay-corpus.plan.md）：replay 转换器 bundle（trainer 侧预构建，
        #: 随 kind=ppo job 附件下发；worker 只跑不建）。
        self._replay_converter_sha256 = ""
        self._replay_converter_path = ""

    def _emit(self, msg: str) -> None:
        """本簇日志出口（端口可换；缺省仍是模块级 `log`，既有 patch 照旧生效）。"""
        (self._ports.log or log)(msg)

    def _fingerprint(self, out: str) -> str:
        """起点权重指纹（端口可换；缺省仍是 `common.distribution` 的那一份）。"""
        return (self._ports.weights_fingerprint or common.distribution.weights_fingerprint)(out)

    def ts_code_view(self) -> TsCodeView:
        """本簇懒建缓存的公开读数（用例 / 诊断 / 远端腿共用；不触发打包、不写任何东西）。"""
        return TsCodeView(
            sha256=str(self._ts_code_sha256 or ""),
            zip_path=None if self._ts_code_zip_path is None else Path(self._ts_code_zip_path),
        )

    def ensure_ts_code(self, job_root: str, *, log: Callable[[str], None]) -> None:
        """M3：打包 rollout 用的 TS 运行时 zip（一次，缓存在本对象上）。

        为什么在训练侧打而不是节点侧 `bun install`：`tools/sim/export-rl-rollout.ts`
        的链路**零第三方运行时依赖**（非相对 import 只有 node 内建 `fs`/`path`），所以
        打包即可，云机不必装依赖（plan §5.3）。内容固定时间戳 + 内容寻址 sha，
        同源码反复跑只传一次。

        ★ 2026-10-10（plan/cluster-code-snapshot 的 P1）：与 `code.zip` **同一个会话快照**——
        原来是 per-course 同构缺陷（同一个 hub 上两门课的 rollout 跑在两份 TS 上）。
        快照优先；缺失/坏 ⇒ 回落 per-course 打包 + WARN；消费侧**只读、永不换代**
        （见 `remote/code_snapshot.py::published_ts_code_zip`）。进程内缓存保留：一进程一份。
        """
        if str(self._ts_code_sha256 or ""):
            return
        from remote.code_snapshot import published_ts_code_zip

        repo_root = REPO_ROOT  # 仓根单源：`common/paths.py`
        zp, sha, _from_snapshot = published_ts_code_zip(
            job_root, repo_root=repo_root, log=lambda m: log(f"[run_rl] {m}")
        )
        self._ts_code_sha256 = sha
        self._ts_code_zip_path = zp

    def ensure_replay_converter(self, job_root: str, *, log: Callable[[str], None]) -> tuple[str, str]:
        """P2：把 `tools/sim/replay-to-shard.ts` 预构建成单文件 Node bundle，返回 `(path, sha256)`。

        为什么在 trainer 侧建（plan D5）：2 vCPU 的 PPO worker 不该付 `bun build` 的
        5–10 s；trainer 有 bun、有同源 TS 树。bundle 随 kind=ppo job 的 payload 附件下发，
        worker 只跑不建。缓存键 = 进程内一份（源码在训练进程生命周期内不变；实验臂换代码
        会换 runId/进程，不会跨版本复用）。
        """
        cached = str(self._replay_converter_path or "")
        if cached and Path(cached).exists():
            return cached, str(self._replay_converter_sha256 or "")
        repo_root = REPO_ROOT
        out_dir = Path(self._host.traj_root) / ".cache" / "replay_converter"
        out_dir.mkdir(parents=True, exist_ok=True)
        out = out_dir / "replay-to-shard.node.js"
        tmp = out_dir / "replay-to-shard.node.js.tmp"
        bun = str(self._host.bun or "bun")
        p = run_capture(CaptureSpec(
            cmd=[
                bun,
                "build",
                "tools/sim/replay-to-shard.ts",
                "--target=node",
                "--outfile",
                str(tmp),
            ],
            cwd=repo_root,
        ))
        if p.returncode != 0:
            raise SystemExit(
                f"[run_rl] replay 转换器 bundle 构建失败（bun build rc={p.returncode}）："
                f"{(p.stderr or p.stdout)[-800:]}"
            )
        os.replace(tmp, out)
        sha = hashlib.sha256(out.read_bytes()).hexdigest()
        self._replay_converter_path = str(out)
        self._replay_converter_sha256 = sha
        self._emit(f"[run_rl] replay 转换器 bundle: {out.name} sha={sha[:12]}… ({out.stat().st_size} B)")
        return str(out), sha

    def volume_plan_block(self, it: int) -> dict | None:
        """计划要带上的**动态采集块**（`target_transitions > 0` 时；见 `biz/volume_waves`）。

        为什么必须进计划：全离线/半离线腿（kind=run）的逐轮语料由 `biz/plan.pairs_for` 重放
        而成，而 `build_pairs` 根本不认 `target_transitions` —— 不带这块，云机采多少局就由
        课程里那个 `seed_rotate` 数字决定（配小了就是**静默少采**：训练的样本量低于目标，
        而云机没有本地集群那种实时补救机制——一轮一个 job，PPO 在 job 里跑完）。

        两个口径细节：
          * **est 用当前估计**（trailing 均值，**盘上历史派生**）——与 `_volume_est_samples`
            同函数同 window，所以计划里的 G0 就是**导出那一刻**本地循环会用的那个数；节点
            没有 hub 的 jsonl，est 只能被钉在计划里（这也是「同一计划跨机器逐字节一致」的
            前提：现算会让两侧解出不同的语料指纹）。
            ★ 2026-10-12（plan/rollout-estfree-worksteal §4.1）：**课程/CLI 的声明值已退场**
            ⇒ 无历史（首轮）时 est = **0 = 无估计**，计划钉 `G_s = 1`（不猜）；缺口与
            「下一局派哪一关」全交给云机的逐局流式调度（`worker/stream_collect`）。
          * **mode 门与 `_per_stage_quota` 同源**：`target_transitions` 只对 per-tick 有意义
            ⇒ 非 per-tick 返 None（= 老口径，逐字节不变）。

        `--stages` 缺失/不可解析一律**响亮退出**：静默降级回老口径正是要防的事。
        （est 为 0 **不再**是错误：那是「首轮无历史」的正常状态，计划里钉 0 = 每关 1 局。）
        """
        args = self._host.args
        if str(getattr(args, "mode", "")) != "per-tick":
            return None
        if int(getattr(args, "target_transitions", 0) or 0) <= 0:
            return None
        from worker.resume import trailing_samples_per_game, trailing_stage_samples_per_game
        from worker.volume_waves import parse_stages_arg, volume_block

        jsonl = self._host.jsonl_path
        # est = **盘上历史派生量**（课程/CLI 的声明值已退场，2026-10-12）；0 = 无估计。
        est = int(trailing_samples_per_game(jsonl, window=5) or 0) if jsonl else 0
        # 分关 est（2026-10-07，plan/rollout-stage-balance §4.3）：与本地链
        # `_volume_stage_ests_map` **同函数同窗口同聚合**（window=3、同 `--est-agg`、fallback=全局 est），
        # 所以计划里的 `G_s` 就是导出那一刻本地循环会用的那套反解。
        # `agg=latest`（2026-10-21，plan/rollout-corpus-supply §3.1 A0-b）是缺省口径：
        # 两侧不保持一致时，云机补差批会比本地链更早低估产出（同一轮两份口径）。
        # `--stages` 用**共享解析器**再解一次（同一函数 ⇒ 同一结果；解析失败这里的
        # SystemExit 与 volume_block 内部同源）。
        #
        # `self._host.traj_root` 直读、不给 `getattr(..., None)` 兜底：拿不到历史就响亮
        # AttributeError，绝不静默退回「全局 est 一套 G」——那正是本设计要消灭的静默少采。
        try:
            stages = parse_stages_arg(str(getattr(args, "stages", "") or ""))
        except ValueError as e:
            raise SystemExit(f"[run_rl] 动态采集无法写进离线计划（--stages {e}）") from e
        # ★ 逐轮采样子集（2026-10-27，plan/it-stage-ratation §3.3）：窗口必须在**下面三步之前**
        #   算好 —— `trailing_stage_samples_per_game` 的关集、`volume_block` 的 `stages`、
        #   以及由它们派生的 `per_stage_quota` / `games_per_stage_by_stage` 全部按窗口走。
        #   关集与配额分开算 = 采集按窗口、裁剪按全集（2/3 样本白采，评审 A3）。
        #   `rotation_mode` 缺席 ⇒ `window` **就是全集**（老路径逐字节不变）。
        from worker.stage_rotation import describe as _describe_window
        from worker.stage_rotation import window_from_args as _window_from_args

        try:
            # ★ 窗口键 = **本轮实际用的** rotateSeed（`rotate_seed`，resume 后是继承值）；
            #   直接读 `args.rotate_seed` 会是「声明值」——与种子流的键不是同一个数。
            window = _window_from_args(
                args, int(it), stages, rotate_seed=int(self._host.rotate_seed or 0)
            )
        except ValueError as e:
            raise SystemExit(f"[run_rl] it{it}: rotation 配置非法（{e}）——修好课程再导出") from e
        if str(getattr(args, "rotation_mode", "") or ""):
            self._emit(f"[run_rl] it{it}: {_describe_window(window, stages)}（采集/配额按窗口）")
        # `agg` 与本地链同源（`--est-agg`，2026-10-21 评审 #8）：两侧不同值 = 同一轮两份反解。
        agg = str(getattr(args, "est_agg", "latest") or "latest")
        # ★ 2026-10-28（云机轮换）：开了轮换 ⇒ est 一次按**全关**取（窗口外的关也要有估计，
        #   否则云机第 2 轮换到别的窗口时无表可查）；然后从里面切出本轮窗口 ——
        #   `trailing_stage_samples_per_game` 是逐关独立的，切出来的值与原调用逐字节相同
        #   （`tests/trainer/test_stage_rotation_export.py` 钉住）。
        rotation_on = bool(str(getattr(args, "rotation_mode", "") or "").strip())
        ests = trailing_stage_samples_per_game(
            self._host.traj_root,
            stages if rotation_on else window,
            window_iters=3,
            fallback=est,
            agg=agg,
            # ★ `it` = 正在导出的这一轮：`step_prepare_iter` 已经 mkdir 了 `traj_root/it{it}`
            #   （导出在本轮 rollout **之前**跑）⇒ 不排除它，
            #   `latest` 会读到一个空目录并整份回退 `fallback`（全关同值），
            #   云机 `est_s_by_stage` 退化成「每关同一个 G」（评审 P0，2026-10-21）。
            exclude_it=int(it),
        )
        per_stage = {s: v for s, v in (ests or {}).items() if s in set(window)}
        try:
            block = volume_block(
                args,
                est_samples_per_game=est,
                ests_by_stage=per_stage or None,
                topup={"max_games_per_stage": int(getattr(args, "max_games_per_stage", 0) or 0)},
                stages_override=window,
            )
        except ValueError as e:
            raise SystemExit(
                f"[run_rl] 动态采集无法写进离线计划（{e}）——修好课程/参数再导出："
                "盘里没有的采集量规则，云机无法自行补上"
            ) from e
        if block is not None:
            # 计划/实验身份：缺省 alpha；显式 quota 也必须写进块（否则节点会把「没有键」
            # 读成新的 alpha 缺省）。`NN_VOLUME_SCHED` 只作导出进程的缺省值，节点不读 env。
            sched = str(
                getattr(args, "volume_sched", "")
                or os.environ.get("NN_VOLUME_SCHED", "")
                or "alpha"
            ).strip().lower()
            if sched not in ("quota", "alpha"):
                raise SystemExit(f"[run_rl] --volume-sched 只认 quota/alpha，收到 {sched!r}")
            block["sched"] = sched
        if block is not None and rotation_on:
            # 全关 est 表（additive；只有开了轮换才写）：计划覆盖的**每一轮**都靠它反解
            # 自己那几关的局数（`worker/volume_waves.volume_block_for_window`）。
            block["est_s_all"] = {int(s): int(v) for s, v in (ests or {}).items()}
        return block

    def export_offline_bundle(self, it: int, pairs: list[tuple[int, int]], n: int) -> None:
        """`--export-bundle`：把 it..it+n-1 打成**可上传云机**的全离线任务包（本轮不训练）。

        用户需求（2026-09-17）：「hub 支持打包导出训练任务（课程、初始权重、代码），以
        kaggle/colab 官方方式上传云机后，云机全程自主完成训练」。与半离线的差别：包一旦
        写出，hub 就可以关机——任务信息（课程/超参/血缘/计划/代码）全在包里。

        轮次对齐（整条第 N 个容易错的地方）：本轮的 `it` **就是**包里要跑的第一轮（loop 的
        `it` = last_completed+1），而包里 `plan.start_it` 必须 = `it - 1`（计划区间是
        `start_it+1 .. end_it`，起点权重 = `args.out` = W(it-1) 的产物）。所以
        `max_iters = n`（不是 n-1：这里没有「job 自己那一轮」要扣）。

        没跑过任何一轮（`args.out` 无权重）就拒导——包里没有起点的任务等于没任务。

        ★ 2026-10-15（J1）：课程 `iters<=0` = **无限** ⇒ 不再拒导，改为发**开区间段**
        （`plan.open_ended=true`，终点 = 段长）。有限模式的算术与包内容逐字节不变。
        """
        args = self._host.args
        # ★ 2026-10-27（评审 A4）/ 2026-10-28（云机轮换）：轮换的窗口是 `it` 的函数，而计划里的
        #   `volume` 块是**单份**（块内钉着导出那一轮的 `stages`/`rotate_seed`）⇒ 一份块配多个
        #   窗口必然错，且错法是**静默**的（第 2 轮起还在用第 1 轮的窗口）。
        #   v1 在这里拒导多轮包；现在改为把**轮换配方**（mode/per_it/pinned + 全关 est 表）
        #   写进计划 —— 云机用同一个 `window_for` 逐轮解出自己的窗口（`worker/plan.volume_for_round`），
        #   所以多轮包仍然只带一份块，但每一轮都拿得到自己那一份。
        rotation_mode = str(getattr(args, "rotation_mode", "") or "")
        # ★ 2026-09-21（§3）：原先这里拒绝「非 remote」——`--ppo` 删除后该判据恒真、会把
        #   整条导出路径误拒。单一 PPO 路径下「PPO 在节点上跑」是唯一形态，导出天然成立。
        iters_total = int(getattr(args, "iters", 0) or 0)
        if iters_total <= 0:
            # ★ 2026-10-15（J1）：课程无限 ⇒ **放行**，导出**开区间段**（终点 = 段长，不是课程预算）。
            #   v1 在这里 `raise SystemExit`，正是现场「离线包不支持 iters 0」的拒因之一。
            #   响亮打一行（放行但改变默认段长，不能静默）。
            self._emit(
                "[run_rl] 课程声明 iters<=0（无限）——导出**开区间段**：终点由段长定"
                f"（--run-iters >0 = N 轮；缺省 = 段长 {RUN_SEGMENT_DEFAULT_ITERS} 轮，"
                "可用 --run-max-iters 改；**没有上界**）"
            )
        # ★ 2026-10-15：包的起点（`init_weights.json`）与 `wver` 都取自 `args.out` —— 云机要把它
        #   当权重装载（`JSON.parse`），delta 容器会让整段在 PPO 之前死；读侧先落地（幂等）。
        weights_standard.ensure_standard_weights(args.out, log=self._emit)
        if it <= 1 and not self._fingerprint(args.out):
            raise SystemExit(
                f"[run_rl] --export-bundle: 没有起点权重（{args.out}）——先跑至少一轮，"
                "或把已有权重放到 --out 指向的位置"
            )
        from worker.iter_job import build_iter_spec
        from worker.plan import RUN_NODE_LABEL, PlanSpec, build_plan, dump_plan, planned_iters
        from worker.stage_rotation import recipe_from_args

        wver = self._fingerprint(args.out)
        # 节点并发（2026-10-09，plan/course-workers-removal §3-S2-3）：**0 = 节点自定**
        # （wire 语义），不再回退 `args.workers`（训练机配额 ≠ 云机规模）。
        # 注：计划块里的 `workers` 是「导出机规模」的老位置（`build_plan` 仍把 0 钳成 1）——
        # 它只是 legacy 提示：离线段在唯一装配点 `plan_handoff` 已把它解析成 `cpu_worker_slots()`，
        # 节点侧 `with_rollout_workers` 照旧覆盖 ⇒ 这条腿口径不变（§3 S2-3 的注解）。
        workers = int(getattr(args, "remote_iter_workers", 0) or 0)
        game_timeout = float(getattr(args, "remote_iter_game_timeout", 0.0) or 0.0)
        spec = (self._ports.build_iter_spec or build_iter_spec)(
            args,
            pairs,
            wver=wver,
            workers=workers,
            game_timeout_sec=game_timeout,
            hub_bun=str(self._host.bun or "bun"),
            node_label=RUN_NODE_LABEL,
        )
        plan = (self._ports.build_plan or build_plan)(
            PlanSpec(
                args=args,
                it=it - 1,
                iters_total=iters_total,
                rotate_seed=int(self._host.rotate_seed),
                max_iters=0 if n < 0 else n,
                workers=workers,
                game_timeout_sec=game_timeout,
                budget_sec=float(getattr(args, "run_budget_sec", 0.0) or 0.0),
                volume=self.volume_plan_block(it),
                # 配方缺席（`rotation_mode` 空）⇒ None ⇒ 计划不长这个键（老包逐字节不变）。
                rotation=recipe_from_args(args),
                # 开区间段的段长（`--run-max-iters`；0 = 用缺省段长）——有限课程上只缩短、
                # 永不拒（2026-11-22 起程序不设上界）；与 `common/manifest.py` 的注释同一件事。
                max_segment_iters=int(getattr(args, "run_max_iters", 0) or 0),
                log=self._emit,
            )
        )
        self._emit(
            f"[run_rl] 全离线导出：it{it} → it{plan['end_it']}"
            f"（{len(planned_iters(plan))} 轮）——本轮不训练、不等待"
            + (
                f"｜轮换 {rotation_mode}：配方进计划，云机逐轮换窗口"
                if rotation_mode
                else ""
            )
        )
        # export_path 非空 ⇒ `_remote_ppo` 只建 job 目录（打包源）+ 写包 + 抛 BundleExportedError。
        self._host.remote_ppo(
            it, spec, plan_bytes=dump_plan(plan), export_path=str(args.export_bundle)
        )

    def export_weights(self, it: int) -> None:
        """权重归档（只归档不自动清理）。

        ★ 2026-09-21（§3 单一 PPO 路径）：weights_json 恒由**认领到 job 的 worker** 产出、
        经 `_remote_ppo` 三重校验落位到 args.out（D2/D12）——本机不再有 torch 导出路径
        （goal/intent 导出分支随本机 PPO 一并退役），这里只归档 + 日志。
        """
        args = self._host.args
        # 课程声明 backup_prefix/backup_dir 时优先（D6 课程单一事实来源）；缺省
        # 退回按模式前缀 + 默认 nn-training/weights（旧行为）。
        bak_prefix = str(getattr(args, "backup_prefix", "") or "") or _MODE_BACKUP_PREFIX[args.mode]
        bak_dir = str(getattr(args, "backup_dir", "") or "") or None
        bak = backup_weights(args.out, it, prefix=bak_prefix, backup_dir=bak_dir)
        self._emit(
            f"[run_rl] ppo it{it}: weights already landed by the claimed worker (D12) -> {args.out}"
        )
        if bak:
            self._emit(f"[run_rl] weights archived -> {bak}")
