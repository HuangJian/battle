"""loop_remote_job —— 远端 PPO job 生命周期协作对象（P0-1 第九刀）。

判据同源：「**一份远端 PPO job 的完整生命周期**」——打包发布（`_remote_ppo_publish`）→
探活（`_remote_ppo_probe`）→ 取回（`_remote_ppo_fetch`）→ 三重校验落位（`_remote_ppo_land`），
外加**组合入口** `_remote_ppo`（发布 → 等结果 → 落位）。

代码快照、发布内存账、demo bank、离线包索引与传输读数只住 `RemoteJob`；会话仍由调用方
按轮持有并显式传入。宿主经 `RemoteJobHost` 提供活路径、已装配协作者和具名命令；预采
子进程是跨轮共享句柄，仍归宿主，经 `set_collect_child` 交接。

本模块的**延迟 import** 刻意逐方法自带（发布 / 落位各自服务一段），合成一份清单会重新
长出拆相前的形状。组合根保留五个旧名一行壳，既有调用点与 patch 点不变。
"""

from __future__ import annotations

import hashlib
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any, NamedTuple, Protocol, cast

from common.log import log
from common.paths import REPO_ROOT
from common.protocol import coef_active
from remote import weights_standard
from trainer.loop_transport import (
    BundleExportedError,
    SmokeVoidRoundError,
    _kickstart_ref_payload,
    course_cf_tunnel,
    gate_round_shards,
    gpu_push_nodes,
    hub_push_opt_in,
    kickstart_coef,
    kickstart_warn_kind,
    remote_forward_agg,
    require_remote_transport,
    resolve_route,
    resolve_shard_corpus_fmt,
    wire_from_result,
)
from worker.loop_round import RemotePpoJob

if TYPE_CHECKING:
    import subprocess

    from biz.course_spec import CourseConfig
    from remote.payload_pack import ShardSegments
    from trainer.loop_export import BundleExporter
    from trainer.loop_ledger import IterLedgerView
    from trainer.loop_volume import VolumePlanner


def trim_shards_to_quota(
    shard_dirs: list[Path],
    quota: int,
    *,
    mem: dict[str, dict] | None = None,
    protected: set[str] | None = None,
) -> tuple[list[Path], int, int]:
    """按 `per_stage_quota` **裁掉超采的 shard**（整局取舍）→ `(保留集, 丢了几局, 保留 samples)`。

    为什么必须裁（2026-10-26 实测）：rollout 的超采是**必要保险**——局的长度方差极大
    （it15 实测 mean 331 / median 247 / p90 625 / max 2832 samples），采集侧按 `est` 反解
    局数必然系统性偏高。但**超采的字节不能打包传过去再在 PPO 侧丢**：
    it15 采了 689 局 / 227,962 samples，配额只有 `ceil(122880/35)×35 = 122,885`
    ⇒ **46% 的 dist（约 1.2 GB）白打包、白压缩、白传输**，而 `per_stage_quota` 的截断点
    在 `worker/ppo/np_core.py:602`（PPO 装载时）—— 那已经是云机内存里了。

    为什么按 **samples** 累加而不是按局数：关间局均差 2–3×（s2007 均 182 / s2006 均 532），
    按局数裁会让长局关严重欠采、短局关严重超采。

    为什么**整局取舍**（不切行）：`(stage, seed)` 是 `data_fp` 的身份成分，切行会让
    「声明集 == 实产集」这条对账前提失效；一局 ~331 samples、配额 3511 ⇒ 整局误差
    ≤ 331（9%），比 46% 的白传好一个量级。

    顺序：每个 stage 内按目录名（`rl_s{stage}_seed{seed}` ⇒ seed 序）取，无偏；
    跨 stage 无关（配额本来就是逐关的）。`protected`（greedy 预筛保住的局）在每个
    stage 内**优先保留**，即使配额已满也不裁——否则 seed 序前缀会把 greedy 子集反杀。
    """
    import json as _json

    by_stage: dict[int, list[tuple[Path, int]]] = {}
    for d in shard_dirs:
        p = Path(d)
        mm = (mem or {}).get(p.name)
        if mm is None:
            try:
                mm = _json.loads((p / "manifest.json").read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
        st = int(mm.get("stage", -1))
        n = int(mm.get("nSamples") or mm.get("totalSamples") or 0)
        if n <= 0:
            continue
        by_stage.setdefault(st, []).append((p, n))
    kept: list[Path] = []
    trimmed = 0
    kept_samples = 0
    for st in sorted(by_stage):
        acc = 0
        for p, n in sorted(
            by_stage[st],
            key=lambda t: (0 if protected and t[0].name in protected else 1, t[0].name),
        ):
            is_protected = bool(protected and p.name in protected)
            if acc >= quota and not is_protected:
                trimmed += 1
                continue
            kept.append(p)
            acc += n
            kept_samples += n
    return kept, trimmed, kept_samples


class PackInputs(NamedTuple):
    """`_remote_pack_inputs` 的读数面（发布相位拼 `PublishSpec` 只读它）。

    ★ 2026-11-20（kaggle 真机：`[ppo] no RL shards found` 连炸 5 次后整段会话结束）：
    `corpus_fmt` / `replay_converter_path` **必须**与 `presegmented` / `diet_slim` 同一份读数
    出门。`5382ec80` 合上游时把本方法拆成助手，`PublishSpec(...)` 那两行在冲突解决里被静默
    丢掉 ⇒ 发布出去的 payload 已按 replay 瘦掉 obs（`payload_fmt=replay+…`），manifest 里却
    没有 `corpus_fmt`（缺键 = full）⇒ worker 不跑 replay 转换，直接读一份没有 obs 的语料。
    「打包用哪一档」与「manifest 自述哪一档」只许有一个来源（= 本对象），否则两处各读一遍
    `args.corpus_fmt` 就还会漂。
    """

    slim: bool
    wire_diet: bool
    #: `ShardSegments.take()` 返回的浅拷贝（值是不可变 bytes）；`diet_slim` 是产出它们的
    #: 那份 `ShardSlim`，本模块只负责原样转发（类型留在 `payload_slim`，此处不重复声明）。
    presegmented: dict[str, bytes] | None
    diet_slim: object | None
    corpus_fmt: str
    replay_converter_path: str


class _PublishSetup(NamedTuple):
    """发布相位的装配读数（传输 / 课程+shard / commit / ckpt / kickstart 一次出门）。

    这些值在 `_remote_ppo_publish` 里原本是同一作用域的一串局部量：一半进 `PublishSpec`，
    一半进 `RemotePpoJob`。抽 `_remote_publish_setup` 时不能把它们拆成两次调用（传输裁决与
    课程血缘的顺序、`_published_mem` 的副作用都只能发生一次），所以用一个只读载体跨方法携带。
    """

    hub_url: str
    token: str
    gpu_nodes: list[dict]
    hub_push: bool
    job_root: str
    course: CourseConfig
    course_text: str
    course_fp: str
    corpus_fp: str
    shard_dirs: list[Path]
    mem: dict[str, dict]
    run_id: str
    commit: str
    ckpt_remote: Path | None
    kick_on: bool
    kick_kl: float
    ref_b64: str
    ref_fp: str
    demo_raw: bytes | None
    demo_coef: float
    demo_per_mb: int


class RemoteJobHost(Protocol):
    """`RemoteJob` 的宿主面：活路径 / 已装配协作者 / 具名写命令。"""

    args: Any

    @property
    def traj_dir(self) -> Path: ...

    @property
    def jsonl_path(self) -> Path: ...

    @property
    def payload_parts(self) -> ShardSegments: ...

    @property
    def exporter(self) -> BundleExporter: ...

    @property
    def volume(self) -> VolumePlanner: ...

    def commit_journal(self) -> Any: ...

    def forensics(self, tag: str) -> None: ...

    def per_stage_quota(self, it: int) -> int: ...

    def _push_submit_first(self, sess: RemotePpoJob) -> None: ...

    def _push_fetch(self, sess: RemotePpoJob) -> dict: ...

    def open_evalboard(self, it: int) -> None: ...

    def set_collect_child(self, child: subprocess.Popen | None) -> None: ...

    def land_iter_ledger(self, fields: dict[str, object]) -> None: ...

    def iter_ledger(self) -> IterLedgerView: ...


class RemoteJob:
    """一份远端 PPO job 的发布、等待、校验落位与结算。"""

    def __init__(self, host: RemoteJobHost) -> None:
        self._host = host
        self._code_zip_path: Path | None = None
        #: 本次发布的代码快照 sha（公开字段：诊断/用例读它，发布相位写它）。
        self.code_sha256 = ""
        self._published_mem: dict[str, dict] | None = None
        self._demo_raw: bytes | None = None
        self._bundle_index: dict | None = None
        self._wire: dict | None = None
        #: 已报过的控制台全局 epoch 倍数（同一值只打一行；None = 当前 auto）。
        self._epoch_mult_global_note: float | None = None

    @property
    def code_zip_path(self) -> Path:
        return cast(Path, self._code_zip_path)

    @code_zip_path.setter
    def code_zip_path(self, path: Path | None) -> None:
        """落点写面（用例种子 / 发布相位共用；默认 None = 还没打包）。"""
        self._code_zip_path = path

    @property
    def wire(self) -> dict | None:
        return self._wire

    def _remote_ppo(
        self,
        it: int,
        rollout_spec: dict | None = None,
        *,
        plan_bytes: bytes | None = None,
        wait_timeout_sec: float = 0.0,
        export_path: str | Path | None = None,
    ) -> dict:
        """远端 PPO（单一发布-等待路径，D11/D12）——**组合入口**：发布 → 等结果 → 落位。

        R2c-3（2026-09-18）把原来那 400 行顺序函数拆成三相（`_remote_ppo_publish` /
        `_remote_ppo_probe` / `_remote_ppo_fetch` / `_remote_ppo_land`），本函数保持拆分前
        的**组合语义**（打包 → 发布 → 阻塞等待 → 三重校验落位），四个既有调用点（本机轮 /
        节点轮 / 半离线整段 / 全离线导出）行为不变。

        差别只在**谁驱动**：细粒度路径（`step_ppo` + `Supervisor`）不调本函数，而是自己串
        三相——中间那次「问一句」允许让位，于是「等云机回传」不再是阻塞点（`_remote_ppo_step`）。
        """
        sess = self._remote_ppo_publish(
            it,
            rollout_spec,
            plan_bytes=plan_bytes,
            wait_timeout_sec=wait_timeout_sec,
            export_path=export_path,
        )
        return self._remote_ppo_land(sess, self._remote_ppo_fetch(sess))

    def _remote_ppo_publish(
        self,
        it: int,
        rollout_spec: dict | None = None,
        *,
        plan_bytes: bytes | None = None,
        wait_timeout_sec: float = 0.0,
        export_path: str | Path | None = None,
    ) -> RemotePpoJob:
        """远程 PPO（单一发布-等待路径，D11/D12）：打包 → 发布 job → 轮询等待 → 三重校验落位。

        `rollout_spec` 非空 = **M3 整轮上云**（kind=iter）：本轮不发本地 shard（payload
        只有 init 权重 + 可选 blob），改随 job 发 rollout 规格 + TS 运行时；节点自己跑
        exporter 产 shard 再跑 PPO，回传里带采集报告。除「发什么/收什么」外，发布/传输/
        三重校验/落位/埋点全走同一条链（不复制一份会漂的第二实现）。
        返回 result（调用方 _remote_iter 需要里面的 report）。

        - 打包：本轮 traj it{it} 下 wver 匹配的 shard 集 + init 权重 + 上轮 opt tar；
        - 发布：磁盘 IPC（job 目录 + jsonl job_pending 事件）→ 旁路 hub-server；
        - 等待：阻塞轮询 server 结果（发布-等待是**唯一** PPO 路径）；
        - 校验：init_weights_fp == 当前 args.out 指纹 + data_fp == 本地重算 + commit 一致；
        - 落位：weights_json → args.out（原子 replace）+ opt tar → it{it}/ppo_ckpt_remote。
        hub 全程免 torch（D2）：只做文件搬运 + sha256。

        相位（2026-11-19，长函数存量第三十七刀）：传输裁决 / 课程+shard 集 / 代码快照 /
        kickstart+demo / 打包开关 / 发布收尾 / 离线导出七段住本类的 `_remote_*` 助手；
        发布前的这七段装配（2026-11-25，第十六刀）收进 `_remote_publish_setup`（返回只读
        `_PublishSetup`），`PublishSpec` 那一整块数据（是数据，不是逻辑）收进
        `_remote_publish_spec`；本方法只剩**顺序编排**与三相载体的成型。
        """
        args = self._host.args
        t_ppo = time.time()
        self._remote_guard_plan(plan_bytes, rollout_spec, export_path)
        # I1 WAL：远端提交序列（打包→发布→等待→校验→落位）的 started/done 台账；
        # 重启后见 pending ⇒ 按同 it 重发 job（publish 幂等键 = run_id+it+wver，
        # verify_and_land 三重校验防错位落盘）。
        self._host.commit_journal().start("ppo_remote", str(it))
        self._host.forensics(f"remote_pre it{it}")
        # 本相位只做「打包 + 发布」：等结果与校验落位各在自己的相位里（三相拆分后
        # 三处的导入也各自独立——一份 import 清单服务三段，是拆相前那种形状的残留）。
        # 发布前的装配（传输 / 课程+shard / 代码快照 / ckpt / kickstart）整段进
        # `_remote_publish_setup`；它必须留在 guard + journal 之后、打包之前。
        setup = self._remote_publish_setup(args, it, rollout_spec, export_path)
        # I1 取证：publish 前的临终对照点（上传大 payload 前的 RSS/磁盘基线）。
        self._host.forensics(f"remote_pre_publish it{it}")
        # M0：打包（tar.xz + 编码）/ 落盘墙钟——iteration 事件的 wire.pack_sec。
        t_pack = time.time()
        pack = self._remote_pack_inputs(args, it, rollout_spec, setup.job_root, setup.mem)
        # ★ 2026-10-26 分段计时（**纯观测，跑一轮就撤**）：`pack_sec` 一直是黑盒——
        #   实测 `pack_payload_zip` 在 2.3 GB / 666 shard 上只要 54 s（`tmp/probe-it8-pack.py`），
        #   而现场 `pack_sec` = 161 s（it2）/ 243 s（it1）⇒ **约 93 s 不在这三段里的某一段**。
        #   三个时间点各一行 log，写清「标准权重整份化 / publish_job（含打包）/ journal attach」
        #   各占多少。不改 manifest、不写盘、失败也不影响流程（`time.time()` 不会抛）。
        t_std = time.time()
        manifest = self._remote_publish_spec(
            it, rollout_spec, plan_bytes, export_path, setup, pack
        )
        t_pub = time.time()  # publish_job 返回点（= 打包 + 落盘 job 目录 + 写 blob/manifest 全部完成）
        jid = manifest["job_id"]
        pack_sec = self._remote_after_publish(
            it, jid, setup.hub_push, export_path, (t_pack, t_std, t_pub), setup.shard_dirs
        )
        if export_path is not None:
            self._remote_export_bundle(
                export_path, manifest, plan_bytes, args, setup.job_root, jid, setup.hub_url
            )
        # ---- 会话成型：三相之间**唯一**的载体（发布 → 等结果 → 落位） ----
        # 超时预算在这里算定：同一份 job 的等待预算不该因为「谁先问了一句」而变
        # （细粒度路径会让位后再回来，那时 `wait_timeout_sec` 已经不在作用域里了）。
        timeout_sec = float(wait_timeout_sec or 0.0) or 30 * 60.0
        sess = RemotePpoJob(
            it=it,
            jid=jid,
            manifest=manifest,
            transport="push" if setup.gpu_nodes else "hub",
            nodes=list(setup.gpu_nodes),
            job_root=setup.job_root,
            hub_url=setup.hub_url,
            hub_token=setup.token,
            timeout_sec=timeout_sec,
            t_ppo=t_ppo,
            pack_sec=pack_sec,
            kick_on=setup.kick_on,
            kick_kl=setup.kick_kl,
            rollout_spec=rollout_spec,
            hub_push=setup.hub_push,
        )
        # remote PPO 等待期集群空闲 —— 立即开 evalboard 窗领批（含等待期间新入队的）。
        # 否则「rollout 后才 enqueue」的批要等 PPO 收官后的第二次 idle，卡数十分钟。
        # **必须落在发布相位**：窗口要在「开始等」那一刻就开——细粒度路径会先让位，
        # 等到结果再开窗就永远错过那段空闲（那正是它要服务的窗口）。
        self._host.open_evalboard(it)
        # 直推节点链路：**发布即提交**（三相拆分的关键约定）。探针要问「那份 job 现在怎么
        # 样了」，而节点上还没有这份 job 时它只会一直答「还没回」⇒ 提交必须落在发布相位，
        # 等待相位才可能真让位。提交本身是**有界**的上传（几十 MB），不是那 25 分钟的等待。
        if setup.gpu_nodes:
            self._host._push_submit_first(sess)
        return sess

    def _remote_publish_setup(
        self, args, it: int, rollout_spec, export_path
    ) -> _PublishSetup:
        """发布前的装配：传输裁决 → 课程+shard 集 → 代码快照 → ckpt / kickstart。

        顺序是契约：课程血缘（`course_fp` / `corpus_fp`）必须在扫 shard 之前算定，
        `_remote_course_and_shards` 里还会就地写 `self._published_mem`（验收相位对账用），
        所以整段只能跑一次。延迟 import 仍逐方法自带（`remote.hub_client` /
        `trainer.dispatch_queue`），与拆相前的写法一致。
        """
        from remote.hub_client import git_head

        hub_url, token, gpu_nodes, hub_push, job_root = self._remote_transport(args)
        course, course_text, course_fp, corpus_fp, shard_dirs, mem = self._remote_course_and_shards(
            it, rollout_spec, export_path, args
        )
        commit = git_head()
        self._remote_code_snapshot(job_root)

        # code.zip 已包含当前源码快照（含未提交修改），无需 git commit-pin 检查。
        from trainer.dispatch_queue import RUN_ID

        run_id = RUN_ID
        ckpt_remote_path = Path(args.traj) / f"it{it - 1}" / "ppo_ckpt_remote"
        ckpt_remote: Path | None = ckpt_remote_path if ckpt_remote_path.exists() else None
        kick_on, kick_kl, ref_b64, ref_fp, demo_raw, demo_coef, demo_per_mb = (
            self._remote_kickstart_demo(args, it)
        )
        return _PublishSetup(
            hub_url=hub_url,
            token=token,
            gpu_nodes=gpu_nodes,
            hub_push=hub_push,
            job_root=job_root,
            course=course,
            course_text=course_text,
            course_fp=course_fp,
            corpus_fp=corpus_fp,
            shard_dirs=shard_dirs,
            mem=mem,
            run_id=run_id,
            commit=commit,
            ckpt_remote=ckpt_remote,
            kick_on=kick_on,
            kick_kl=kick_kl,
            ref_b64=ref_b64,
            ref_fp=ref_fp,
            demo_raw=demo_raw,
            demo_coef=demo_coef,
            demo_per_mb=demo_per_mb,
        )

    def _remote_publish_spec(
        self, it, rollout_spec, plan_bytes, export_path, setup: _PublishSetup, pack: PackInputs
    ) -> dict:
        """拼 `PublishSpec` 并交给 `publish_job`（纯数据组装，不含策略分支）。"""
        from biz.reward_library import METRICS_VERSION
        from remote.hub_publish import PublishSpec, publish_job
        from worker.config_file import global_epoch_mult

        args = self._host.args
        # ★ 2026-12-02（控制台首页「PPO worker」块头的 epoch 倍数 select）：轮边界重读一次，
        #   非 auto 随 job 下发、worker 端用它压过 notebook 起的 `--epoch-mult`（改 notebook 要
        #   重启 cell，这条不用）。auto（None）⇒ manifest 不添键，旧 job_id/旧字节不变；导出
        #   任务包（export_path）不带：那条腿的倍数仍由包/notebook 声明。
        em_global = global_epoch_mult() if export_path is None else None
        if em_global is not None and em_global != self._epoch_mult_global_note:
            self._epoch_mult_global_note = em_global
            log(
                f"[publish] 训练放大：控制台全局 epoch 倍数 = {em_global:g}x"
                "（随 job 下发，压过 notebook 的 CFG.epoch_mult）"
            )
        return publish_job(
            PublishSpec(
                job_root=setup.job_root,
                jsonl_path=str(self._host.jsonl_path),
                run_id=setup.run_id,
                it=it,
                traj_dir=args.traj,
                shard_dirs=setup.shard_dirs,
                # 零落盘：dispatch 腿的 shard 只在内存账里（`data_fp` / 验收对账读它）。
                mem=setup.mem,
                init_weights_path=args.out,
                ckpt_remote_dir=setup.ckpt_remote,
                commit=setup.commit,
                code_sha256=self.code_sha256,
                code_zip_path=self._code_zip_path,
                course=setup.course_text,
                course_fp=setup.course_fp,
                # P4-W2 归属：课程短名（args.course_name，apply_course 挂上）；无课程为 ""。
                course_name=str(getattr(args, "course_name", "") or ""),
                corpus_fp=setup.corpus_fp,
                reward_formula=setup.course.reward.formula,
                formula_hash=setup.course.reward_spec().identity(),
                metrics_version=METRICS_VERSION,
                gamma=float(getattr(args, "gamma", 0.995)),
                lam=float(getattr(args, "lam", 0.95)),
                mode=args.mode,
                epochs=int(args.epochs),
                # 全局档（见上面 `em_global`）：非 auto 才进 manifest；auto ⇒ 省略键。
                epoch_mult=em_global,
                mb=int(args.mb),
                lr=float(args.lr),
                kl_coef=float(getattr(args, "_kl_coef", 0.0) or 0.0),
                # intent 的 value 预热（与 `run_rl.update_kwargs` 同一条判据）：
                # `(it - start_it) < warmup_iters` 的轮次整轮只训 value 头。
                value_warmup_epochs=(
                    int(args.epochs)
                    if str(getattr(args, "mode", "per-tick")) == "intent"
                    and (it - int(getattr(self, "_start_it", 1)))
                    < int(getattr(args, "warmup_iters", 0) or 0)
                    else 0
                ),
                kl_cap=getattr(args, "_kl_cap", None),
                ent_coef=getattr(args, "_ent_coef", None),
                adv_norm=getattr(args, "adv_norm", "auto"),
                normalize_ret=bool(getattr(args, "normalize_ret", 0)),
                kickstart_kl=setup.kick_kl,
                ref_weights_b64=setup.ref_b64,
                ref_weights_fp=setup.ref_fp,
                demo_bank_bytes=setup.demo_raw,
                demo_bc_coef=setup.demo_coef,
                demo_per_mb=setup.demo_per_mb,
                # value 门控牵引（x26-obs it90 诊断；缺席 = 0.0 = 关）。
                value_anchor=float(getattr(args, "value_anchor", 0.0) or 0.0),
                shuffle=True,
                schedule_raw=setup.course.ppo_schedule_dicts(),
                # 严格样本量配额（target_transitions 路线）：与 _serial_ppo 同一个来源，
                # 保证 remote 与本机两条 PPO 路径装载口径一致。0 = 全收（历史行为）。
                per_stage_quota=self._host.per_stage_quota(it),
                # M2：瘦身开关 + 冒烟轮强制带 init_weights.json（echo 回显要用）。
                slim=pack.slim,
                keep_init_weights=bool(getattr(args, "smoke", False)),
                # wire-diet：真正生效的开关 + 本轮的奖励规格（课程公式的**显式**来源）。
                wire_diet=pack.wire_diet,
                reward_spec=(setup.course.reward_spec() if pack.wire_diet else None),
                # 零落盘：本轮已经压好的段 + 产出它们的那份 slim（`payload_fmt` 与读数同源）。
                presegmented=pack.presegmented,
                diet_slim=pack.diet_slim,
                # P2：语料运输格式 + 转换器 bundle（缺 `corpus_fmt` 的 manifest = 缺键 = full，
                # 而 payload 已按 replay 瘦掉 obs ⇒ worker 读一份没有 obs 的语料，见 `PackInputs`）。
                corpus_fmt=pack.corpus_fmt,
                replay_converter_path=pack.replay_converter_path or None,
                # M3：kind=iter 的三件套（rollout 规格 + TS 运行时 sha/文件）；
                # 非 iter 轮恒为默认（kind="ppo"，manifest 不含这两个键 —— 逐字节不变）。
                #
                # kind=run 的**形状**保留：今天唯一带 `plan_bytes` 的调用者是 `--export-bundle`
                # （它同时带 `export_path` ⇒ `register=False`：只建 job 目录当打包源、不进待领池）。
                # 「发一份 kind=run 队列项、本机等 8h」那条腿 2026-09-25 退役（plan §7）——
                # 所以谁若**不带** export_path 传 plan_bytes，就是复活了退役腿。
                kind="run" if plan_bytes is not None else ("iter" if rollout_spec else "ppo"),
                rollout_spec=rollout_spec,
                plan_bytes=plan_bytes,
                # 全离线导出：只建 job 目录（拿它当打包源），不记账本也不进待领池——
                # 云机不在网络上，记一条 `job_pending` 只会让控制台看到一条永远等不到工人的任务。
                register=export_path is None,
                # hub 中介推送的意图（hub 读它决定「这份活由我推」；缺席 = pull，字节不变）。
                dispatch="push" if setup.hub_push else "",
                ts_code_sha256=(self._host.exporter.ts_code_view().sha256 if rollout_spec else ""),
                ts_code_zip_path=(
                    self._host.exporter.ts_code_view().zip_path if rollout_spec else None
                ),
            ),
            log=log,
        )

    def _remote_guard_plan(self, plan_bytes, rollout_spec, export_path) -> None:
        """kind=run 的唯一咽喉：两条退役/形状守卫（拒发点仍住发布相位）。"""
        # ★ 2026-09-25（plan/online-offline-role-routing §7）：kind=run 的**队列项**退役。
        # 生产端唯一的发布者（发一份带段长的队列项、随后等 8h 的那个方法）已删，
        # 取包链（`--export-bundle` ⇒ 任务包）是它的完整替代（原方法名见 plan §7.6）。
        #
        # 谁还带 plan_bytes 而不带 export_path，就是复活那条腿——而队列里**没有消费者**
        # （`remote/worker.py` 对 kind=run 响亮拒收）⇒ 本机会白等一整段（老代码是 8h），
        # 症状是「队列不降、没人报错」。所以在这里**当场**拒，并把该走哪条路写进消息里
        # （这是 kind=run 的唯一咽喉：`--export-bundle` 是唯一合法调用者，它带 export_path）。
        if plan_bytes is not None and export_path is None:
            raise SystemExit(
                "[run_rl] kind=run（离线队列项）这条腿已于 2026-09-25 退役——离线课不再经"
                " hub 队列执行：云机用 battle.offline.ipynb 取任务包接手"
                "（/offline/tasks 清单 → /offline/task-pack 取包 → 跑完回传，"
                "控制台「导入产物」推进本机账本）。本机此刻要发的是**任务包**："
                "控制台「切离线」会自动跑 --export-bundle，或手工 `--export-bundle <zip>`。"
                "（本拒绝点住 `_remote_ppo_publish`：任何新调用者只要不带 export_path 就撞上"
                "这里，不必等谁去读代码。）"
            )
        # 半离线（kind="run"）：plan_bytes 非空 = 本 job 之后还要节点自主把计划跑完。
        if plan_bytes is not None and rollout_spec is None:
            raise SystemExit(
                "[run_rl] kind=run 必须同时带 rollout_spec（本 job 自己那一轮的采集规格）"
            )

    def _remote_export_bundle(
        self, export_path, manifest, plan_bytes, args, job_root, jid, hub_url
    ) -> None:
        """全离线：不等待、不发 job——把这一段任务打成能上传 Kaggle/Colab 的任务包。"""
        from remote.bundle import BundleSpec, export_bundle

        assert plan_bytes is not None  # 调用方保证（kind=run）
        # option-low 的冻结上层策略：仓内路径 → 绝对路径（云机没有仓，必须随包走）。
        opt_file: Path | None = None
        opt_arg = str(getattr(args, "option_weights", "") or "").strip()
        if opt_arg:
            cand = Path(opt_arg)
            if not cand.is_file():
                cand = REPO_ROOT / opt_arg
            if cand.is_file():
                opt_file = cand
        if str(getattr(args, "mode", "") or "") == "option-low" and opt_file is None:
            raise SystemExit(
                "[run_rl] option-low 导出缺 option 权重："
                f"{opt_arg or '（课程未写 option_weights）'}——云机每局 rollout 都要它"
            )
        index = export_bundle(
            BundleSpec(
                out_zip=export_path,
                manifest=manifest,
                plan_bytes=plan_bytes,
                init_weights_path=args.out,
                code_zip_path=cast(Path, self._code_zip_path),
                option_weights_path=opt_file,
                job_dir=Path(job_root) / jid,
                hub_url=hub_url,
                note=f"run_rl --export-bundle（it{manifest['it']} 之后整段；" f"course={getattr(args, 'course_name', '') or '-'}）",
            )
        )
        log(
            f"[run_rl] 全离线任务包已导出：{export_path}"
            f"（{index['run_id']} it{index['it']} → it{index['end_it']}，"
            f"{sum(int(p['bytes']) for p in index['parts'].values()) / 1e6:.1f} MB）—"
            "上传 Kaggle/Colab 后：remote.bundle import + remote.run_loop"
        )
        self._bundle_index = index
        raise BundleExportedError(str(export_path))

    def _remote_transport(self, args) -> tuple[str, str, list[dict], bool, str]:
        """hub / push 传输裁决 + job 根；返回 (hub_url, token, gpu_nodes, hub_push, job_root)。"""
        # Push 优先解析（纯 push 不再依赖本地 hub-server / cloudflared）：
        # 有 gpu_push 节点或 REMOTE_PUSH_NODE 时，payload/code 直推云机隧道，
        # hub_url 可缺省。token 仍要（pull 回落 / env 节点鉴权）；配置节点自带 authKey。
        hub_url = str(getattr(args, "remote_hub_url", "") or "")
        token = str(getattr(args, "remote_token", "") or "")
        transport = str(getattr(args, "remote_transport", "auto") or "auto")
        # 直推清单与 hub 中介推送由**同一处**裁决（`resolve_route`）：gpu_push 登记项同时是
        # hub 派发器的登记项 ⇒ auto 下两者会同时成立；hub 赢时直推清单必须清空，否则同一
        # jid 被推两份，而 `sess.transport` 只看节点（2026-10-26 it72 白等 600s，见该函数）。
        gpu_nodes, hub_push = resolve_route(
            transport, hub_url, token, gpu_push_nodes(token), hub_push_opt_in()
        )
        require_remote_transport(hub_url, token, gpu_nodes)
        log(
            f"[run_rl] remote ppo transport={transport} push_nodes={len(gpu_nodes)} "
            f"hub_push={hub_push} hub={hub_url or '-'}"
        )
        job_root = str(getattr(args, "remote_job_root", "") or "") or str(
            Path(args.traj) / "remote-jobs"
        )
        return hub_url, token, gpu_nodes, hub_push, job_root

    def _remote_course_and_shards(self, it: int, rollout_spec, export_path, args):
        """课程快照 + 本轮 shard 集（D14 / state_init / 行宽门 / greedy 预筛 / 配额裁剪）。

        返回 `(course, course_text, course_fp, corpus_fp, shard_dirs, mem)`——发布相位
        只读这六个值；`self._published_mem` 的就地更新也在这里（验收相位要用同一份账）。
        """
        it_dir = self._host.traj_dir
        # 课程快照（D13/D14）：课程文件全文 + course_fp = sha256(文件字节)
        # ★ 顺序：**先**算血缘（course_fp/corpus_fp）、**再**扫 shard——扫描要用它们过滤。
        course = getattr(args, "course_obj", None)
        if course is None:
            raise SystemExit(
                "[run_rl] PPO 走 hub 队列需要课程（--course <name>，D13 课程指针）——"
                "reward 公式/超参/关卡由课程单一事实来源"
            )
        course_path = Path(getattr(args, "course_path", "") or "")
        if not course_path.exists():
            course_path = Path(getattr(args, "course", "") or "")
        if not course_path.exists():
            from worker.config import resolve_course

            course_path = resolve_course(course.name)
        # 课程全文快照 + course_fp = sha256(**启动冻结字节**)——与
        # biz/cmd.course_fp_for_args / trainer/loop_lifecycle._course_file_fp 同算法同字节源（D14），
        # 否则 CRLF 换行下 read_text 的通用换行翻译会使指纹不一致、血缘断裂。
        # 冻结 = 热加载编辑（含被拒的语料身份改动）永不进 D13 快照/指纹（不泄漏云端）。
        frozen = getattr(args, "course_frozen_bytes", None)
        course_bytes = frozen if frozen else course_path.read_bytes()
        course_text = course_bytes.decode("utf-8")
        course_fp = hashlib.sha256(course_bytes).hexdigest()
        # D14 语义版：corpus_fp = 语料身份（env+reward 解析值哈希，biz/config.corpus_identity_fp）。
        # 与 course_fp（文件血缘）并存进 manifest；worker 装载校验优先比 corpus_fp——
        # 预算/路径类 mid-run 课程编辑只动 course_fp，不再触发整轮 shard 拒收。
        from worker.config import corpus_identity_fp

        corpus_fp = corpus_identity_fp(course)
        # 本轮应训 shard 集（与 _serial_ppo load_episodes 装载口径一致）；
        # 三条分支的判定抽在 `gate_round_shards`（纯函数，回归见 test_remote_ppo_gate_fields）。
        # D14 血缘过滤（2026-09-20 事故）：`it{it}` 是累积目录，课程文件被编辑过/换过
        # runId 时里面会躺着旧血缘 shard；云端 worker 逐 shard 拒收 ⇒ 整份 job 退回，
        # hub 侧永远等不到结果（训练轮空转 + worker 反复领同一份死活）。过滤判据
        # 与云端同源（`common.protocol.d14_corpus_match`），故「打进 payload 的集合」
        # 恒等于「云端会接受的集合」；`verify_and_land` 用同样的两个 fp 重算 data_fp。
        # 起始分布（P3.5）：开了 state_init 时，缺 initTick 的 shard 不进 payload——
        # 一并进 job 里就等于云端训的是另一个起始分布，而 data_fp 账面对得上（静默换实验）。
        # ppo_schedule 解析后值（执行用）——_course_iter 已按 it 折算进 args。
        # （提到扫 shard 之前：行宽版本门也要用它。）
        from biz.reward_library import METRICS_VERSION
        from remote.hub_client import ShardScanSpec, iter_shard_dirs
        from worker.resume import state_init_enabled

        # ★ 零落盘（2026-10-28）：dispatch 腿回传的 shard **从来不在盘上** —— 本轮的内存账
        #   就是它们的「目录替代物」（名字 + manifest）。轮号对不上（旧轮/没派发）⇒ 空表，
        #   下面每条腿都退回读盘（local 腿 / 旧轮次逐字节旧行为）。
        mem: dict[str, dict] = (
            self._host.payload_parts.manifests()
            if int(getattr(self._host.payload_parts, "it", -1)) == int(it)
            else {}
        )
        local_shards = iter_shard_dirs(
            ShardScanSpec(
                traj_dir=args.traj,
                it=it,
                log=(lambda _m: None) if (rollout_spec or export_path is not None) else log,
                course_fp=course_fp,
                corpus_fp=corpus_fp,
                state_init=state_init_enabled(args),
                # 行宽版本门（2026-09-29 事故）：节点侧 rollout 代码比本机旧/新时，shard 的
                # metrics 行宽与云端读取口径不符 ⇒ 发布端按 shard 自己的声明拦下，不把
                # 「必炸的字节」送去占 GPU。判据同源 = 本进程的 METRICS_VERSION。
                # intent shard 没有 `metrics.npy`（窗口奖励 + inject/dt）：传 None = 不按行宽过滤，
                # 否则每一个 shard 都会被判「缺字段」而清空 payload。
                metrics_version=(
                    None
                    if str(getattr(args, "mode", "per-tick")) == "intent"
                    else int(METRICS_VERSION)
                ),
                mem=mem,
            )
        )
        shard_dirs = gate_round_shards(
            local_shards=local_shards,
            rollout_spec=rollout_spec,
            exporting=export_path is not None,
            it=it,
            it_dir=str(it_dir),
        )
        # ★ 2026-12-01：发布格式只认 shard 自述，不认 `args.corpus_fmt`（那是采样端读数）。
        # 全局档在采样后被切换 / trainer 重启复用旧 shard 时，本轮仍按 shard 原格式打包，
        # job 才能被 worker 正常领取。零落盘段账与盘上 shard 在此合流为同一份真相。
        # 用 `local_shards`（实际扫到的）而非 gate 后的 `shard_dirs`：导出腿刻意返回空集，
        # 但盘上 shard 的格式仍决定那一份包怎么打。
        self.published_fmt = resolve_shard_corpus_fmt(local_shards, mem)
        # ★ 2026-10-26：**打包前**按 per_stage_quota 裁掉超采（见 `trim_shards_to_quota`
        #   的 docstring）。裁在发布端 ⇒ payload / data_fp / 云机装载集三者**同时变小且自洽**；
        #   PPO 侧 `per_stage_quota` 的截断保留作第二道保险（裁后几乎不会再有触发）。
        #   `exporting` 档（`--export-bundle`，只读快照 + 不训练）不裁：那份包是给人看的全量。
        quota = self._host.per_stage_quota(it)
        protected: set[str] = set()
        plan = self._host.volume.greedy_view().plan
        if plan is not None and export_path is None and shard_dirs:
            # greedy 分层预筛（plan/greedy-outcome-quota rev4）：必须在配额裁剪**之前**，
            # 把多余 greedy 局按 outcome/逐关丢掉，保住子集交给 trim 的 protected。
            from worker.greedy_quota import (
                GreedyQuotaPlan,
                load_manifests,
                select_greedy_shards,
            )

            plan = cast("GreedyQuotaPlan", plan)
            manifests = load_manifests(shard_dirs, mem)
            sel = select_greedy_shards([p.name for p in shard_dirs], manifests, plan, it=it)
            if sel.drop:
                shard_dirs = [p for p in shard_dirs if p.name not in sel.drop]
                log(f"it{it}: greedy 预筛丢 {len(sel.drop)} 局（逐关/三档配额）")
            protected = set(sel.keep)
            # 采集阶段的留痕（degraded / cap_hit / waves / targets / total）**不得**被预筛
            # 读数覆盖：本方法在 `step_rollout` 之后、`record_iteration` 之前跑，两处事件
            # 读的是同一个槽位。预筛读数挂子键 ⇒ iteration 事件同时可归因采集与预筛
            # （plan rev4 §5.1/§5.2 的「是否触发降级要写 iteration 事件」）。
            self._host.volume.merge_greedy(sel.stats)
            log(f"it{it}: greedy 预筛 stats={sel.stats}")
        if quota > 0 and export_path is None:
            kept, n_trimmed, n_kept = trim_shards_to_quota(
                shard_dirs, quota, mem=mem, protected=protected or None
            )
            if n_trimmed:
                log(
                    f"it{it}: 打包前按配额裁剪 shard —— 丢 {n_trimmed} 局未传"
                    f"（每关 ≤{quota} samples）；保留 {len(kept)} 局 / {n_kept} samples"
                    f"（共采 {len(shard_dirs)} 局）"
                )
            shard_dirs = kept
        # 零落盘：发布/验收只认**保留集**的内存账 —— 被配额裁掉的段不进 payload，
        # 也不该出现在「活目录 == 发布快照」的对账里（否则每轮都报一条假 WARN）。
        mem = {p.name: mem[p.name] for p in shard_dirs if p.name in mem}
        #: 验收相位（`_remote_ppo_land`）的活目录对账要用的同一份内存账。
        self._published_mem = mem
        return course, course_text, course_fp, corpus_fp, shard_dirs, mem

    def _remote_code_snapshot(self, job_root: str) -> None:
        """集群代码快照（只读、永不换代）：进程内缓存一份 code.zip + sha。"""
        # 集群代码快照（2026-10-10 用户指令，plan/cluster-code-snapshot）：「只要不重启，所有
        # 课程都用同一份 code.zip」——快照由**启动路径**建（hub/boot · run_rl_cluster · run_rl），
        # 消费侧**只读、永不换代**（半死集群里开新课不该悄悄换代码）。
        # 快照缺失（从没起过 hub/trainer，或 tmp 被清理过）⇒ **回落 per-course 打包**（改动前
        # 的逐字节行为）+ 响亮 WARN：绝不在这里悄悄把工作区变成新锚——那正是本需求要防的
        # 「改代码中开新课拿到不同代码」。进程内缓存保留：一进程一份，逐轮零成本。
        if self.code_sha256:
            return
        from remote.code_snapshot import published_code_zip

        nn_root = Path(__file__).resolve().parent.parent
        _zip, _sha, _from_snapshot = published_code_zip(
            job_root, pack_root=nn_root, log=lambda m: log(f"[run_rl] {m}")
        )
        self.code_sha256 = _sha
        self._code_zip_path = _zip

    def _remote_kickstart_demo(self, args, it: int) -> tuple[bool, float, str, str, bytes | None, float, int]:
        """BC 缰绳（kickstart）与 demo bank：返回发布相位要的七个值。"""
        # BC-anchored kickstart（§363）：缰绳系数走 update_kwargs 衰减（ref 传 None——
        # 系数是纯数学，不需模型）；ref 权重读课程 bc 文件（一次，base64 进 manifest）。
        kick_on = bool(getattr(args, "kickstart_ref", False))
        kick_kl = kickstart_coef(args, it) if kick_on else 0.0
        # 原先只看 kick_on 开关 ⇒ 缰绳早已松开、ref 权重还在每轮空运（~0.36 MB 原始，
        # 是 payload 里可观的一块）。系数退火到阈值以下就不再附字节。
        kick_live = kick_on and coef_active(kick_kl)
        ref_b64, ref_fp = _kickstart_ref_payload(args) if kick_live else ("", "")
        # demo 混 batch（x20 后续）：bank 静态（同 run 内逐轮同字节），首轮读一次缓存。
        # 三键半开即拒（缺 bank 发 coef = 静默纯 PPO，不可接受；缺 coef 发 bank = 空运）。
        demo_bank_path = str(getattr(args, "demo_bank", "") or "")
        demo_coef = float(getattr(args, "demo_bc_coef", 0.0) or 0.0)
        demo_per_mb = int(getattr(args, "demo_per_mb", 0) or 0)
        demo_raw: bytes | None = None
        if demo_bank_path or demo_coef > 0 or demo_per_mb > 0:
            if not (demo_bank_path and demo_coef > 0 and demo_per_mb > 0):
                raise SystemExit(
                    "[run_rl] demo 三键须齐全（demo_bank/demo_bc_coef/demo_per_mb）——半开拒发"
                )
            if self._demo_raw is None:
                bp = Path(demo_bank_path)
                if not bp.exists():
                    raise SystemExit(f"[run_rl] demo_bank 不存在：{demo_bank_path!r}——检查课程路径")
                self._demo_raw = bp.read_bytes()
                log(f"[run_rl] demo bank 已装载：{demo_bank_path} {len(self._demo_raw) / 1e6:.1f}MB")
            demo_raw = self._demo_raw
        return kick_on, kick_kl, ref_b64, ref_fp, demo_raw, demo_coef, demo_per_mb

    def _remote_pack_inputs(
        self, args, it: int, rollout_spec, job_root: str, mem: dict[str, dict]
    ) -> PackInputs:
        """打包开关 + 零落盘段账 + TS 运行时 + 标准权重整份化 → `PackInputs`。

        语料格式与转换器路径也在这里出门（`PublishSpec` 的两个键），与 `take()` 读的是
        **同一个局部量**——分头再读一遍 `args.corpus_fmt` 就会让 payload 与 manifest 自述漂开。
        """
        # M2：协议瘦身开关（rl.slim / --remote-slim；默认开）。关 → 逐字节旧行为。
        slim = bool(int(getattr(args, "remote_slim", 1) or 0))
        # wire-diet（plan/wire-diet.plan.md §3 P1/P2）：payload 字节瘦身，**缺省开**
        # （2026-10-14 用户令「全部启用」，缺省值的家是 `worker/cli` 的 `--wire-diet`）。
        # 批 `reward_spec` 显式传下去（不读 biz.reward_context 的模块级 holder——打包点不止
        # 本进程一处，读 holder 会在重发路径上按 it=1 静默算错整轮奖励，评审 P1-4）。
        wire_diet = bool(int(getattr(args, "wire_diet", 1) or 0))
        # ★ 零落盘（plan/payload-zero-disk §3.2）：本轮 dispatch 腿**收到就压好**的 shard 段。
        #   命中即不再读盘/重压（打包只剩拼接 + sha256）；缺的（local 兜底腿 / 预采子进程 /
        #   配额裁剪后补漏）由 `pack_segmented` 现场读盘。轮号或 `wire_diet` 对不上 ⇒ `None`
        #   （宁可慢一轮，也不发一份与 manifest 自述不符的字节）。
        # 发布端格式来源 = `_remote_course_and_shards` 从本轮 shard 自述推断的那一份，
        # 与 `args.corpus_fmt`（采样端 / 全局档）彻底脱钩——段身份、兜底 slim、manifest
        # 自述、转换器四处都读这一个局部量（见 PackInputs）。
        corpus_fmt = str(getattr(self, "published_fmt", "") or "full")
        _taken = self._host.payload_parts.take(it, wire_diet=wire_diet, corpus_fmt=corpus_fmt)
        if mem and _taken is None:
            # 零落盘轮没有盘上副本可回退（`take` 的降级路只在有磁盘 shard 时成立）。
            raise SystemExit(
                f"[run_rl] it{it}: 零落盘轮但段账不可用（轮号/`wire_diet` 对不上）——"
                "盘上没有 shard 可退回读盘，拒绝发一份缺语料的包"
            )
        presegmented, diet_slim = _taken if _taken is not None else (None, None)
        if rollout_spec:
            # M3：TS 运行时 zip（一次打包，缓存在 self 上——sha 不变就不重打）。
            self._host.exporter.ensure_ts_code(job_root, log=log)
        # P2：replay 语料的转换器 bundle（trainer 预构建、随 payload 下发；worker 只跑不建）。
        # kind=iter 的 rollout 由节点自己跑，本 plan 强制 full（请求 replay 直接拒）。
        replay_converter_path = ""
        if corpus_fmt == "replay":
            if rollout_spec:
                raise SystemExit(
                    f"[run_rl] it{it}: corpus_fmt=replay 只支持 kind=ppo（节点自跑 rollout 的 "
                    "kind=iter 强制 full）——拒绝发布一份节点无法转换的语料"
                )
            replay_converter_path, _conv_sha = self._host.exporter.ensure_replay_converter(job_root, log=log)
        # ★ 2026-10-15：发布出去的 init 必须是**整份**——`publish_job` 用它算
        #   `init_weights_fp`（= 云机下一轮 init 的内容地址）并把它当 init blob 上传；
        #   离线腿的 delta 容器会被云机当权重装载（`JSON.parse` 报 BWD1）且算不出有意义的地址。
        weights_standard.ensure_standard_weights(args.out, log=log)
        return PackInputs(
            slim=slim,
            wire_diet=wire_diet,
            presegmented=cast("dict[str, bytes] | None", presegmented),
            diet_slim=diet_slim,
            corpus_fmt=corpus_fmt,
            replay_converter_path=replay_converter_path,
        )

    def _remote_after_publish(
        self,
        it: int,
        jid: str,
        hub_push: bool,
        export_path,
        pack_ts: tuple[float, float, float],
        shard_dirs,
    ) -> float:
        """发布后的 WAL attach + 分段计时行（`--export-bundle` 不写 attach）。"""
        t_pack, t_std, t_pub = pack_ts
        # R2b（plan/r2-loop-task-queue §2.3）：把刚发布的 job 补进 WAL 的**在飞集**——
        # job_id 是 publish 的返回值（start 时还没有），只能上这条 attach。重启后
        # `_commit_journal` 就能报出「在等哪个 job、推给了谁」，而不是只报一个 round 号。
        # ★ 2026-09-22（§course-error-isolation-loud）：`--export-bundle` 是只读快照且
        # **不与训练抢 per-course 锁**——此时**不得**往 journal 写 attach：这份在飞集属于
        # 真正服务的训练循环，导出并行写会让重启后「在等什么」报出一条永远等不到的幽灵
        # job（与上方 `register=export_path is None` 同一个门）。
        if export_path is None:
            self._host.commit_journal().attach(
                "ppo_remote",
                str(it),
                jid=jid,
                dispatch="push" if hub_push else "pull",
                ts=time.time(),
            )
        pack_sec = round(time.time() - t_pack, 3)
        t_jend = time.time()
        log(
            f"[pack-breakdown] it{it}: 标准权重整份化 {t_std - t_pack:.1f}s"
            f"｜publish_job(含打包) {t_pub - t_std:.1f}s"
            f"｜journal+收尾 {t_jend - t_pub:.1f}s"
            f"｜合计 {pack_sec:.1f}s｜{len(shard_dirs)} shard"
        )
        return pack_sec

    def _remote_ppo_probe(self, sess: RemotePpoJob) -> dict | None:
        """相位②的**非阻塞**版：问一句就走（就绪 → 结果；未就绪 / 瞬时错 → None）。

        终局失败（410）照抛：「还没好」与「永远好不了」必须分开——后者要立刻停腿，而把它
        当成「还没好」正是 x3-step 事故把「bun 缺失」写成 25 分钟超时的原因。
        """
        from remote.hub_client import poll_job
        from remote.push_client import poll_result

        if sess.transport == "push":
            return poll_result(sess.probe_base_url, sess.probe_token, sess.jid)
        return poll_job(sess.probe_base_url, sess.probe_token, sess.jid)

    def _remote_ppo_fetch(self, sess: RemotePpoJob) -> dict:
        """相位②：**阻塞**等到结果（组合路径 / 节点轮 / 半离线整段用它）。

        细粒度驱动器不走这里：它先 `_remote_ppo_probe` 问一句，未就绪就 `WAIT` 让位
        ——让位点因此落在「已经发布、只是还没回」这个**真状态**上（`_remote_ppo_step`）。
        """
        from remote.hub_client import wait_job
        from remote.hub_http import WaitJobSpec

        if sess.transport == "push":
            return self._host._push_fetch(sess)
        return wait_job(
            WaitJobSpec(
                base_url=sess.hub_url,
                token=sess.hub_token,
                jid=sess.jid,
                timeout_sec=sess.timeout_sec,
                log=log,
            )
        )

    def _remote_ppo_land(self, sess: RemotePpoJob, result: dict) -> dict:
        """相位③：三重校验 + 落位 + 记账 + 结算字段（`_remote_ppo` 的返回就是它）。

        `result` 由相位②给（阻塞或非阻塞取到的是同一件东西），本相位因此对驱动方式
        完全无感——这也是把「校验落位」单独切出来的理由：它既不该被等法影响，也不该
        自己再去碰网络。

        入口只剩**五段的顺序**：校验落位 → 记账收口 → 下一轮预采 → 结算字段 → 验收日志。
        顺序本身就是契约（拒收之后不许记账、冒烟作废必须晚于记账且早于预采、结算字段
        必须晚于冒烟判据），所以它留在入口逐行可读，各段内部各自成方法。
        """
        self._land_verified(sess, result)
        self._land_settled(sess, result)
        self._land_precollect(sess)
        self._land_settle_fields(sess, result)
        self._land_accept_log(sess, result)
        return result

    def _land_verified(self, sess: RemotePpoJob, result: dict) -> None:
        """三重校验 + 落位（D12）：任一不等响亮拒绝，不落盘；拒收 = 这份 job 的确定性终局。"""
        args = self._host.args
        from remote.hub_client import TripleCheckError, cancel_job, verify_and_land
        from remote.publish_spec import LandSpec
        from worker.resume import state_init_enabled

        try:
            # ★ 2026-10-15：三重校验第 1 条是 `result.init_weights_fp == sha256_file(args.out)`
            #   （fencing：云起点 = 我们发布出去的那份）。回传的 `weights_json` 在形态位命中时是
            #   **delta 容器**（离线腿原样回传、hub 原样落位 ⇒ `args.out` 也可能已经是容器，
            #   指纹必然对不上）⇒ 校验之前先读侧落地成整份：让这条对账比在同形字节上，本轮与下一轮
            #   的活动指针也不再带着容器。基准不在本机时会**响亮**抛（那是要人看的数据问题，
            #   不是能静默把容器当权重用的场景）。
            weights_standard.ensure_standard_weights(args.out, log=log)
            # 零落盘：发布那一刻的内存账快照（`_remote_ppo_publish` 存在实例上）。活目录
            # 对账要把本轮回传的 shard 算进去，否则每轮都报一条假的「活目录不一致」。
            published_mem = self._published_mem
            verify_and_land(
                LandSpec(
                    result=result,
                    manifest=sess.manifest,
                    init_weights_path=args.out,
                    traj_dir=args.traj,
                    it=sess.it,
                    out_weights=args.out,
                    state_init=state_init_enabled(args),
                    mem=published_mem,
                    log=log,
                )
            )
        except TripleCheckError as e:
            # ★ 2026-10-11（事故；评审 F2）：三重校验拒收 = 这份 job 的**确定性终局**。
            # 收口两件事：①账本落 `job_cancelled`（审计 + hub 读面从净态重算；人不用再猜
            # 它为什么躺在那里）；②**原样上抛**（判决链不变，I-4）——调用方
            # `_remote_ppo_step` 会清掉保留会话，下一次 attempt 重新发布/规划，
            # 不再把同一份坏结果重落 5 次（x24-stack5 事故的形状）。
            cancelled = cancel_job(
                self._host.jsonl_path, sess.jid, it=sess.it, reason=f"三重校验拒收：{str(e)[:200]}"
            )
            log(
                f"[run_rl] remote ppo it{sess.it}: job {sess.jid} 三重校验拒收——"
                f"{'已作废（账本 job_cancelled）' if cancelled else '净态非 pending，不重复作废'}"
            )
            raise

    def _land_settled(self, sess: RemotePpoJob, result: dict) -> None:
        """记账收口 + 冒烟作废：`job_completed` 先落，冒烟轮才有「已记账但作废」这一档。"""
        from remote.hub_client import mark_job_completed

        mark_job_completed(self._host.jsonl_path, sess.jid)
        # I1：远端提交序列完成（校验落位 + job 记账）——WAL 收口。冒烟作废轮也算
        # 完成（commit 本身成功了；作废轮由 _prepare_iter_dir 清场后重试新轮）。
        self._host.commit_journal().finish("ppo_remote", str(sess.it), jid=sess.jid)
        self._host.forensics(f"remote_post it{sess.it}")
        if result.get("smoke"):
            # 冒烟回显（worker --echo）：全链路已验证，但权重 = init 回显非真 PPO——
            # 作废本轮。job_completed 已记账（审计链完整）；落位的 out 权重与
            # 发布时逐字节相同（init 回显），无需回滚；重试轮 _prepare_iter_dir 清场。
            log(f"[run_rl] remote ppo it{sess.it}: job {sess.jid} 是冒烟回显（result.smoke）——本轮作废")
            raise SmokeVoidRoundError(sess.jid)

    def _land_precollect(self, sess: RemotePpoJob) -> None:
        """H7：PPO 等待窗口后 spawn 下一轮首波预采（θ_N 快照，复用双缓冲机制）。"""
        args = self._host.args
        # H7（review-hy）：--remote-precollect 1 → 在 PPO 等待窗口后 spawn 下一轮首波
        # 预采（θ_N 快照，复用 spawn_collect_next 双缓冲机制）。默认 0（Q10 测后开）
        # 时不可达。stale 分数上限 30% 的筛选（S5/F4）属 §6-D3 后续项，未在此实现。
        # M3：上云轮不得预采——节点已经在跑本轮的 rollout，hub 再 spawn 一个本地预采
        # 就成了双份采集（且下一轮又会被 rollout_src=node 拒绝发布）。
        if (
            sess.rollout_spec is None
            and int(getattr(args, "remote_precollect", 0) or 0)
            and (args.iters <= 0 or sess.it < args.iters)
        ):
            from trainer.collect_only import spawn_collect_next

            # H7（review-hy）：预采子进程句柄必须交给宿主，否则主循环下一轮开头的
            # join_precollect_child 收到 None 会跳过等待，首波可能尚未落盘即被清场。
            child = spawn_collect_next(args, sess.it)
            self._host.set_collect_child(child)
            if child is not None:
                log(f"[run_rl] remote precollect: next-round first-wave spawned (pid={child.pid})")

    def _land_settle_fields(self, sess: RemotePpoJob, result: dict) -> None:
        """结算字段（下游 breaker / stop-loss / events 账本原样消费，D4）+ 传输读数。"""
        args = self._host.args
        agg = remote_forward_agg(result.get("agg", {}))
        # 往返墙钟（含打包/上传/排队/下载）：分母是**发布时刻**，跨步也认同一份
        ppo_sec = round(time.time() - sess.t_ppo, 1)
        # 结算账本只经宿主唯一写面落位（P0-1 第六刀：与 `IterLedger.log_report` 同一条入口）。
        self._host.land_iter_ledger(
            {
                "_agg": agg,
                "_chunks_n": int(result.get("agg", {}).get("chunks", 0)),
                "_total_steps": int(result.get("agg", {}).get("steps", 0)),
                "_kl_cum": agg["kl"],
                "_ppo_sec": ppo_sec,
                # 真训练秒：云端 worker 自报的 load+chunk+update（旧 worker / echo 无此字段 → 回落往返）
                "_ppo_cloud_sec": float(result.get("ppo_sec") or 0.0) or ppo_sec,
            }
        )
        # M0 统一计量：传输层实测（字节/秒）汇总进 iteration 事件的 wire 子字典。
        # protocol/edge_ip/slim 由 M1/M2 的配置面注入（未配 = None，旧行为）。
        _cf_tunnel = course_cf_tunnel(args)
        self._wire = wire_from_result(
            result,
            # hub 中介推送也是「推」：hub 侧记的是 submit 实测（body_bytes/upload_sec），
            # 与直推同一套读数——两种 push 的可观测性不该一个有一个无。
            is_push=bool(sess.nodes) or sess.hub_push,
            pack_sec=sess.pack_sec,
            cfg={
                # M1：记**真正生效**的隧道选项（CLI > courses.<stem>.cf_* > rl.cf_* > None）。
                # 不能用 `getattr(args, "remote_cf_protocol", None)`——控制台写的是 rl-config，
                # 不在 CLI 参数里时那个读法永远是 None（2026-09-17 查出的真缺口）。
                "protocol": _cf_tunnel[0],
                "edge_ip": _cf_tunnel[1],
                "slim": bool(int(getattr(args, "remote_slim", 1) or 0)),
                # wire-diet 开关（归因用）：与 slim 同规进 iteration 事件的 wire 子字典。
                "wire_diet": bool(int(getattr(args, "wire_diet", 1) or 0)),
                # M3：记**实测**在哪采集（node = 本轮整轮上云；local = 本机），不是
                # args 字面量（auto 会被 rollout_source 解析成 local/node——原样记
                # auto 等于没记）。离线课（`run`）不再产生 iteration 事件（本机不发活），
                # 所以这里只可能是这两档。
                "rollout_src": ("node" if sess.rollout_spec else "local"),
            },
        )

    def _land_accept_log(self, sess: RemotePpoJob, result: dict) -> None:
        """启动协议的警示 + 本轮验收行（`accepted` 是运维读的那一行）。"""
        args = self._host.args
        ledger = self._host.iter_ledger()
        agg = cast("dict", ledger.agg)
        # 启动协议补丁（2026-09-08 vk1 事故）：kickstart_ref 已要求时，it1 校准把
        # 「缰绳真实落地」做进循环——云端 agg 无 kickstart 键或值恒 0 = worker 没跑
        # 缰绳（旧代码/模块钉住），响亮警示而非静默裸奔；正常值应为 0.1~0.6 量级。
        # 2026-09-14 x2-start it31 豁免：系数按几何衰减到期归零后（kick_kl 不活跃、
        # 训练侧不再附 ref），worker 回 0 是预期行为，不得误报（kickstart_warn_kind）。
        _kick_kind = kickstart_warn_kind(
            kick_on=sess.kick_on,
            smoke=bool(result.get("smoke")),
            agg_kickstart=float(agg.get("kickstart", 0.0)),
            kick_coef=sess.kick_kl,
        )
        if _kick_kind == "warn":
            log(
                f"[run_rl] WARN remote it{sess.it}: kickstart_ref 已要求（kk 衰减调度激活）"
                "但云端结果 kickstart=0——worker 未执行缰绳？查 worker 代码/会话新鲜度"
            )
        elif _kick_kind == "expired":
            log(
                f"[run_rl] remote it{sess.it}: kickstart 系数已衰减到期（kk={sess.kick_kl:g}）——"
                "worker 未上报距离属预期，不告警"
            )
        log(
            f"[run_rl] remote ppo it{sess.it}: job {sess.jid} accepted — "
            f"steps={ledger.total_steps} chunks={ledger.chunks_n} "
            f"kl={agg['kl']:.5f} entropy={agg['entropy']:.4f} "
            + (f"kickstart={agg['kickstart']:.4f} " if sess.kick_on else "")
            + (f"demo_bc={agg.get('demo_bc', 0.0):.4f} " if agg.get("demo_bc") else "")
            + f"({ledger.ppo_sec}s round-trip) -> {args.out}"
        )
