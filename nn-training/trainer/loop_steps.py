"""loop_steps —— 单轮课程、统计与取证协作对象 `IterSupport`（P0-1 第十刀）。

六个成员彼此零互调：课程热加载 / 课程上下文 / 逐维统计 / WAL / 取证 / 逐关配额。
热加载拒绝状态、奖励函数与提交台账归对象；宿主提供活路径、轮级读数与两个具名命令。
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import TYPE_CHECKING, Any, Protocol

from common.log import log

if TYPE_CHECKING:
    from remote.payload_pack import ShardSegments
    from worker.commit_journal import CommitJournal


# ─────────────────────────────────────────────────────────────────────────────
# 传输/发布层的**唯一实现**在 `trainer/loop_transport.py`（S4，2026-09-23）。
# 这里只做门面 re-export：既有的 `from trainer.loop_steps import X` 调用点（含
# tests/ 与 e2e/ 里对这些名字的 monkeypatch seam）因此都不必改。
# 「re-export = unused import」是门面的本意，故显式列进 __all__。
# ─────────────────────────────────────────────────────────────────────────────
from trainer.loop_transport import (
    FATAL_REMOTE_HTTP,
    REMOTE_TRANSPORTS,
    ROLLOUT_SRCS,
    ROLLOUT_SRCS_RETIRED,
    BundleExportedError,
    SmokeVoidRoundError,
    _course_cf_tunnel,
    _gate_round_shards,
    _gpu_push_nodes,
    _hub_push_opt_in,
    _kickstart_ref_payload,
    _push_job_round,
    _push_over_nodes,
    _remote_forward_agg,
    _rollout_source,
    _run_segment_iters,
    _wire_from_result,
    fatal_remote_http,
    kickstart_coef,
    kickstart_warn_kind,
    node_volume_conflict,
    remote_retryable_exceptions,
    require_remote_transport,
    resolve_hub_push,
    resolve_transport,
    rollout_source,
    run_segment_iters,
)

#: 协作对象 + 传输/发布层门面。列全是为了让 ruff 的 F401 认得「这些 import 是
#: re-export（本意）而不是漏删」——没有 __all__ 时 F401 会把门面判成未用导入。
__all__ = [
    "FATAL_REMOTE_HTTP",
    "REMOTE_TRANSPORTS",
    "ROLLOUT_SRCS",
    "ROLLOUT_SRCS_RETIRED",
    "BundleExportedError",
    "IterSupport",
    "SmokeVoidRoundError",
    "TrainingSteps",
    "_course_cf_tunnel",
    "_gate_round_shards",
    "_gpu_push_nodes",
    "_hub_push_opt_in",
    "_kickstart_ref_payload",
    "_push_job_round",
    "_push_over_nodes",
    "_remote_forward_agg",
    "_rollout_source",
    "_run_segment_iters",
    "_wire_from_result",
    "fatal_remote_http",
    "kickstart_coef",
    "kickstart_warn_kind",
    "node_volume_conflict",
    "remote_retryable_exceptions",
    "require_remote_transport",
    "resolve_hub_push",
    "resolve_transport",
    "rollout_source",
    "run_segment_iters",
]


class TrainingSteps:
    """单轮课程/统计/取证的既有组合点；其余阶段已归各自协作对象。"""


class IterSupportHost(Protocol):
    """`IterSupport` 的宿主面：活路径 / 轮级读数 / 具名写命令。"""

    args: Any

    @property
    def traj_dir(self) -> Path: ...

    @property
    def jsonl_path(self) -> Path: ...

    @property
    def payload_parts(self) -> ShardSegments: ...

    @property
    def rotate_seed(self) -> int: ...

    @property
    def node_rollout_sec(self) -> float | None: ...

    def sync_optimizer_lr(self, lr: float) -> None: ...

    def land_deadline(self, deadline: float | None) -> None: ...


class IterSupport:
    """单轮课程、统计与取证；自有状态不落组合根。"""

    def __init__(self, host: IterSupportHost) -> None:
        self._host = host
        self._hr_broken = False
        self._hr_verdict = ""
        self._hr_reject_fp = ""
        self._course_reward_fn: Any = None
        self._commit_journal_obj: CommitJournal | None = None

    def hot_reload_course(self, it: int) -> None:
        """课程热加载（§2026-09-13-hot-reload）：每 iter 重读课程文件，rollout 前执行。

        - 语料身份未变（B/C 类编辑）→ 白名单字段写回 args，下一 iter 生效；
          结构绑定字段（bc/workers/out 等）响亮日志「停止→启动后生效」。
        - 语料身份变了（A 类破坏性）→ `course_edit` 事件（控制台横幅）+ 响亮日志，
          **沿用启动配置继续训练**；D13/指纹用启动冻结字节 ⇒ 编辑不进云端 payload。
        - 文件半行写/瞬时坏档 → 沿用旧配置静默等到能读，不打横幅。
        """
        args = self._host.args
        course = getattr(args, "course_obj", None)
        path = str(getattr(args, "course_path", "") or "")
        if course is None or not path:
            return
        from biz.hot_reload import apply_hot_fields, changed_field_names, plan_reload

        try:
            from worker.config import load_course

            new_course = load_course(path)
        except Exception as e:  # 半行写/编码竞态——下轮重试
            if not getattr(self, "_hr_broken", False):
                log(f"[hot-reload] it{it}: 课程文件暂不可读（沿用启动配置）：{e}")
            self._hr_broken = True
            return
        self._hr_broken = False

        verdict, hot, restart = plan_reload(course, new_course)
        if verdict == "same":
            if getattr(self, "_hr_verdict", "") == "rejected":
                from worker.events import write_event

                write_event(
                    self._host.jsonl_path,
                    {"event": "course_edit", "verdict": "restored", "it": it},
                )
                log(f"[hot-reload] it{it}: 课程文件已恢复启动配置——拒绝横幅解除")
            self._hr_verdict = "same"
            return

        if verdict == "rejected":
            from worker.config import corpus_identity_fp
            from worker.events import write_event

            new_fp = corpus_identity_fp(new_course)
            if getattr(self, "_hr_reject_fp", "") != new_fp:
                fields = changed_field_names(course, new_course)
                write_event(
                    self._host.jsonl_path,
                    {
                        "event": "course_edit",
                        "verdict": "rejected",
                        "it": it,
                        "fields": fields,
                        "detail": "语料身份（关卡环境/奖励语义）被编辑",
                    },
                )
                log(
                    f"[hot-reload] it{it}: ⚠ 拒绝热加载——语料身份被编辑"
                    f"（{','.join(fields)}）。沿用启动配置继续训练，"
                    f"编辑内容不进云端 payload；要应用请派生新课程/新关卡"
                    f"（D14 语料血缘不可 mid-run 破坏）"
                )
                self._hr_reject_fp = new_fp
            self._hr_verdict = "rejected"
            return

        from worker.events import write_event

        changed = apply_hot_fields(args, new_course)
        if "max_hours" in changed:
            self._host.land_deadline(time.time() + args.max_hours * 3600 if args.max_hours > 0 else None)
        write_event(
            self._host.jsonl_path,
            {
                "event": "course_edit",
                "verdict": "applied",
                "it": it,
                "fields": changed,
            },
        )
        log(
            f"[hot-reload] it{it}: 课程编辑已热应用（{','.join(changed) or '无'}）"
            f"——下一 iter 生效"
            + (
                f"；restart-only 字段（{','.join(r for r in restart)}）停止→启动后生效"
                if restart
                else ""
            )
        )
        self._hr_verdict = "apply"

    def course_iter(self, it: int) -> None:
        """M1c：每 iter 注入课程配置的加载期上下文（holder）与超参 schedule。

        - `args._it` / `args._rotate_seed`：起始分布（state_init）派生的 key 两半；
        - holder（reward_context）：reward_fn + gamma/lam + it + 血缘——loaders
          （ppo.np_core.load_shard）读取，奖励唯一定义源=课程配置公式；
        - ppo_schedule（按绝对 iter 查表）：lr 改 opt.param_groups（保 Adam
          动量）、epochs/mb 改 args（串行/流式每轮读取）、kl_coef 存 args._kl_coef
          供 update 期注入。
        """
        args = self._host.args
        # 起始分布派生 key（plan/x20-state-init.plan.md §P3.3）：本轮的轮次 + 种子轮换基数。
        # **每轮覆盖写**（不是累加、不是游标）——`biz/state_init.pick` 靠这两个值保证
        # 「同 key 同起始状态」（断点续跑不换状态）、「换 it 换一整批」（§15.1 语料轮换）。
        # 于所有 argv 构造点之前注入（argv 由 build_rollout_cmd 现读）。
        args._it = int(it)
        # 与宿主初值同源（0）；真实路径在开跑前已由 resolve_rotate_seed 写好。
        args._rotate_seed = int(self._host.rotate_seed)
        course = getattr(args, "course_obj", None)
        if course is None:
            from biz.reward_context import reset as _ctx_reset

            _ctx_reset()
            args._kl_coef = 0.0
            return
        if str(getattr(args, "mode", "per-tick")) == "intent":
            # intent 的窗口奖励由 TS 导出器落 `reward.npy`，本地训练器不消费 reward_fn
            # （与 `remote/train_common.course_prep` 同一条判据）——无 reward 块的课程
            # 不能在这里被 `build_reward_fn` 误判。清掉上一门课的 per-tick 上下文。
            from biz.reward_context import reset as _ctx_reset

            _ctx_reset()
            self._course_reward_fn = None
        else:
            if getattr(self, "_course_reward_fn", None) is None:
                from biz.reward_library import build_reward_fn

                self._course_reward_fn = build_reward_fn(course.reward_spec())
                log(f"[course] reward_fn compiled: formula_len={len(course.reward.formula)}")
            spec = course.reward_spec()
            from biz.reward_context import update as _ctx_update

            _ctx_update(
                reward_fn=self._course_reward_fn,
                gamma=float(getattr(args, "gamma", 0.995)),
                lam=float(getattr(args, "lam", 0.95)),
                it=it,
                identity={"course": course.name, "formula_hash": spec.identity()},
            )
        sch: dict = {}
        if course.ppo_schedule:
            from worker.schedule import resolve_ppo_schedule

            sch = resolve_ppo_schedule(course.ppo_schedule_dicts(), it)
        if "lr" in sch:
            # lr 折算必须落到 args.lr：remote 模式 hub 侧无 _opt，job manifest 的
            # lr 取自 args.lr（publish_job），worker 以 Adam(lr=manifest["lr"])
            # 建优化器——只写 opt.param_groups 会让三段 lr 表在远程路径全程失效。
            # 本地模式再同步 param_groups（保 Adam 动量，原语义不变）。
            args.lr = float(sch["lr"])
            self._host.sync_optimizer_lr(args.lr)
        if "mb" in sch:
            args.mb = int(sch["mb"])
        if "epochs" in sch:
            args.epochs = int(sch["epochs"])
        kl_coef = float(sch.get("kl_coef", 0.0) or 0.0)
        args._kl_coef = kl_coef
        args._kl_cap = sch.get("kl_cap")  # None = 不覆盖，由 policy.streamKlCap 决定
        # ent_coef（2026-09-11）：None = 用引擎常量 ENT_COEF（0.01）。0.0 是合法值（关掉熵正则），
        # 因此**不能**像 kl_coef 那样 `or 0.0` 兜底——那会把 None 与 0.0 混淆。
        args._ent_coef = sch.get("ent_coef")
        if sch:
            log(
                f"[course] ppo_schedule@it{it}: lr={sch.get('lr')} epochs={sch.get('epochs')} "
                f"mb={sch.get('mb')} kl_coef={kl_coef} kl_cap={sch.get('kl_cap', 'default')} "
                f"ent_coef={sch.get('ent_coef', 'default')}"
            )

    def write_iter_stats(self, it: int) -> None:
        """M1c：每 iter 落 metrics_stats.jsonl（全维度统计 + 血缘；非致命）。

        M3：本轮 rollout 在云节点时**跳过**——metrics_stats 读的是本地 traj 目录的
        shard，上云轮的 shard 在节点上（跑完即毁），硬跑只会写一份 shards=0 的空统计，
        看起来像「本轮没采样」。逐维度口径改由节点回传的 report（dimMeans/scoreStats）
        承担（已记入 iteration 事件）。
        """
        if self._host.node_rollout_sec is not None:
            log(
                f"[run_rl] metrics_stats it{it}: 本轮 rollout 在云节点（本地无 shard）——"
                "跳过逐维度统计，改看 iteration 的 report/wire"
            )
            return
        course = getattr(self._host.args, "course_obj", None)
        if course is None:
            return
        try:
            from worker.metrics_stats import metrics_stats

            identity = {
                "course": course.name,
                "formula_hash": course.reward_spec().identity(),
            }
            # 零落盘：dispatch 腿的 shard 只在内存账里 —— 逐维统计必须把它们一起算上，
            # 否则本轮恒报 `shards=0`（日志看起来像「本轮没采样」）。
            parts = self._host.payload_parts
            extra = (
                parts.metrics_blobs() if int(getattr(parts, "it", -1)) == int(it) else []
            )
            rec = metrics_stats(
                str(self._host.traj_dir), it=it, identity=identity, extra_metrics=extra
            )
            log(
                f"[run_rl] metrics_stats it{it}: shards={rec['shards']} "
                f"steps={rec['decision_steps']} elapsed_ms={rec['elapsed_ms']}"
            )
        except Exception as e:  # 统计失败不打断训练（warn-only，评审 P1-4）
            log(f"[run_rl] WARN metrics_stats failed (non-fatal): {e}")

    def commit_journal(self) -> CommitJournal:
        """I1 WAL（hy E4/dsf）：PPO 提交序列的 started/done 台账（懒建）。

        路径 <traj>/commit_journal.jsonl。首次创建时扫描 pending——重启后见
        started 无 done 的轮次就大声报（本地轮靠 ppo_ckpt epoch 级断点续跑、
        远端轮按同 it 重发 job），把「上一轮提交到哪了」从事故考古变成一条日志。
        """
        j = getattr(self, "_commit_journal_obj", None)
        if j is None:
            from worker.commit_journal import CommitJournal

            j = CommitJournal(Path(self._host.traj_dir) / "commit_journal.jsonl")
            self._commit_journal_obj = j
            # R2b：报**在飞集**（不只是 phase/round）——「在等哪个 job、推给了谁」
            # 从「事故考古」变成一条日志（job_id 由 publish 后的 attach 行带上）。
            inflight = j.inflight()
            if inflight:
                detail = ", ".join(
                    f"{r['phase']}@{r['round']}"
                    + (f" jid={r['jid']}" if r.get("jid") else "")
                    + (f" via {r['dispatch']}" if r.get("dispatch") else "")
                    for r in inflight
                )
                log(
                    f"[run_rl] WAL replay-check: {len(inflight)} 个未完成提交 "
                    f"[{detail}] —— 本地轮由 ppo_ckpt 续跑、远端轮重发同 it job（幂等）"
                )
        return j

    def forensics(self, tag: str) -> None:
        """I1 第 0 步取证（hy E4）：内存/磁盘快照进 run jsonl。

        OOM killer 与写盘失败不留 Python 堆栈、faulthandler 也不落盘——提交边界的
        最后一条 forensics 快照就是临终状态（RSS 峰值贴顶 = OOM 实锤；disk_free ≈ 0
        = 写盘失败实锤）。任何失败只记日志，绝不反杀训练。
        """
        try:
            from worker.forensics import log_snapshot

            log_snapshot(tag, self._host.jsonl_path, paths=[self._host.traj_dir])
        except Exception as e:  # 取证失败不阻断训练（诊断手段不是新故障面）
            log(f"[forensics] {tag} 快照失败（{type(e).__name__}: {e}）")

    def per_stage_quota(self, it: int) -> int:
        """逐关严格样本量配额 = `ceil(target_transitions / **本轮窗口关数**)`；**0 = 全收 = 老行为**。

        ★ 2026-10-27（plan/it-stage-ratation §3.5，评审 A3）：分母必须与采集侧**同一个窗口**。
        旧写法按 `--stages` 全集算 `target/35`，而窗口采集时云机按 `target/12` 采 ⇒ 打包前
        裁剪（`loop_remote_job._trim_shards_to_quota`）与 PPO 装载截断（`np_core`）会把窗口的
        样本裁回 `1/(35/12)`，**约 2/3 白采**（而且日志只会说「丢 N 局未传」）。

        与 `_volume_topup` 共用 `target_per_stage`（同一个数，两侧不会漂），
        也共用 `parse_stages_arg` 解析 `--stages`（见其 docstring：**策略可以不同，
        判断必须同源**——否则会出现「采集说合法、训练说非法」的裂缝）。

        **本方法自带 mode 门**：`target_transitions` 只对 per-tick 有意义
        （intent/goal 不支持动态采集）⇒ 非 per-tick 一律返 0。放在这里而不是各调用点，
        是为了让 serial 与 remote `publish_job` 两条路径**不可能一个 gate 一个不 gate**。

        关集解析不借混入方法：窗口口径与采集侧同源，直接调用 `window_from_args`。
        `--stages` 缺席/不可解析
        ⇒ 返 0（静默降级为全收）；**响亮报错留在 `_volume_topup`** —— 采集侧先跑，
        真配错了在那里就炸，不必在这里重复炸一次。
        """
        if str(getattr(self._host.args, "mode", "")) != "per-tick":
            return 0
        target = int(getattr(self._host.args, "target_transitions", 0) or 0)
        if target <= 0:
            return 0
        from worker.stage_rotation import window_from_args
        from worker.volume_waves import parse_stages_arg, target_per_stage

        try:
            stages = parse_stages_arg(getattr(self._host.args, "stages", ""))
            # 配置错（未知 mode / pinned 不在 --stages）不在这里重复炸：采集侧 `_volume_stages`
            # 先跑且 SystemExit 带可操作文案（本方法的既有约定：响亮报错留在采集侧）。
            # ★ 与采集侧同一个键（宿主 rotate_seed = 解析后的实际 rotateSeed）。
            window = window_from_args(
                self._host.args, int(it), stages, rotate_seed=int(self._host.rotate_seed or 0)
            )
        except ValueError:
            return 0
        if not window:
            return 0
        return int(target_per_stage(target, len(window)))
