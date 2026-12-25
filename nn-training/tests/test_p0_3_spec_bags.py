"""P0-3「参数收 spec」的批量契约守卫（每刀往表里加一行，直到存量为 0）。

为什么是**表**而不是每刀一个文件：这一批改的都是同一件事——一个宽签名收成一个 frozen
kw_only 的旋钮袋，入口只剩 `spec`。守卫的三条断言（字段闭集 / 单入参 / frozen+kw_only）
对每个条目逐字相同，把它们复制 50 遍只会让「新加一刀忘了写守卫」更容易漏过去。

字段闭集是这里的核心：多一个字段 = 有调用方还在逐字段手抄（P0-3 要消灭的正是那个面）；
少一个字段 = spec 与函数体解包静默不一致（构造函数不会报，运行到那一行才 NameError）。

`tests/test_python_shape_budget.py::WIDE_FUNCS_BASELINE` 是**计数**口径（>7 显式参数）；
本文件是**形状**口径（这个 spec 长什么样）。两者都要，缺一个就会出现「计数降了、
但 spec 其实是个随便塞的袋子」。
"""

from __future__ import annotations

import dataclasses
import inspect
from collections.abc import Callable

import pytest

from common import http_pool as hp
from common import proc
from remote import bc_job as bj
from remote import deliver_zip as dz
from remote import download as dl
from remote import error_report as er
from remote import job_shell as js
from remote import node_upgrade as nu
from remote import offline_boot as ob
from remote import offline_push as op
from remote import offline_push_client as opc
from remote import opt_standard as ost
from remote import payload_pack as pp
from remote import payload_proc as pr
from remote import plan_run as prun
from remote import push_bootstrap as pbs
from remote import push_register as prg
from remote import replay_corpus as rc
from remote import rollout_node as rn
from remote import tailscale_boot as tb
from remote import weights_standard as wst
from remote import wire as wm
from tools import e2a_readout as e2a
from tools import p0_teacher_agreement as tea
from trainer import batch_eval as be
from trainer import bc_ingest as bi
from trainer import bc_local as bl
from trainer import eval_course_once as eco
from trainer import loop_serve as ls
from trainer import loop_volume as lv
from trainer import queue_local as ql
from worker.bc_corpus import CorpusPolicySpec, apply_corpus_policy
from worker.bc_eval import BcEvalOneSpec, run_bc_eval_one
from worker.ppo.backend import StepSpec, run_step
from worker.ppo.lazy_corpus import LazyCorpusSpec, load_lazy_corpus
from worker.serve_pool import PoolBuildSpec, make_pool
from worker.volume_alloc import (
    PoolPlanSpec,
    TopUpBatchSpec,
    pool_games_by_stage,
    topup_games_by_stage,
)

#: (入口, spec, 字段序) —— 字段序 = dataclass 的声明序，改顺序也要在这里显式认领。
CASES = [
    (
        topup_games_by_stage,
        TopUpBatchSpec,
        (
            "stages",
            "collected",
            "games_done",
            "target_transitions",
            "ests",
            "game_caps",
            "batches_left",
            "last_lo_factor",
        ),
    ),
    (
        pool_games_by_stage,
        PoolPlanSpec,
        (
            "stages",
            "collected",
            "games_done",
            "target_transitions",
            "ests",
            "game_caps",
            "width",
            "mult",
        ),
    ),
    (
        load_lazy_corpus,
        LazyCorpusSpec,
        (
            "data_root",
            "gamma",
            "lam",
            "normalize_adv",
            "normalize_ret",
            "per_stage_quota",
            "mb",
            "bundle",
        ),
    ),
    (
        apply_corpus_policy,
        CorpusPolicySpec,
        (
            "data_dir",
            "policy",
            "corpus_fp",
            "it",
            "target",
            "scope",
            "source",
            "log",
        ),
    ),
    (
        run_bc_eval_one,
        BcEvalOneSpec,
        ("node", "stage", "seed", "iter_id", "wver", "src", "level_name", "log"),
    ),
    (
        make_pool,
        PoolBuildSpec,
        (
            "bun",
            "ts_dir",
            "workers",
            "log",
            "for_script",
            "entry",
            "ready_timeout_sec",
            "fixed_mode",
        ),
    ),
    (
        run_step,
        StepSpec,
        ("bk", "model", "opt", "st", "cfg", "rng", "i", "batch"),
    ),
    (
        ql.spawn_node_workers,
        ql.SpawnWorkersSpec,
        (
            "nd",
            "lock",
            "alive",
            "spawned_ids",
            "threads",
            "extra_threads",
            "worker",
            "log",
        ),
    ),
    (
        ql.run_local_rollout,
        ql.LocalRolloutSpec,
        ("bun", "rl_path", "traj_dir", "idx", "task", "args", "wver", "pool"),
    ),
    (
        ql._rescan_push_weights,
        ql.RescanPushSpec,
        (
            "nid",
            "n",
            "why",
            "iter_id",
            "wver",
            "weights_bytes",
            "task_timeout",
            "wkind",
            "option_wver",
            "option_weights_bytes",
        ),
    ),
    (
        lv._greedy_plan_games,
        lv.GreedyPlanSpec,
        ("stages", "collected", "games", "est_s", "est_global", "game_caps", "width", "target"),
    ),
    (
        ls._discover_tick,
        ls.DiscoverTickSpec,
        ("sup", "runtimes", "report", "done_hooked", "seen_marker", "argv", "traj_root", "step_mode"),
    ),
    (
        eco.build_course_units,
        eco.CourseUnitsSpec,
        ("weights", "stages", "plan", "max_ticks", "difficulty", "lives", "level", "base_stage_id"),
    ),
    (
        bi.ingest_bc_metrics,
        bi.BcMetricsSpec,
        ("wait", "hub_url", "token", "jsonl_path", "it", "course", "cfg", "logger"),
    ),
    (
        bl.train_local_bc,
        bl.BcLocalSpec,
        ("course", "data_round_dir", "out_weights", "smoke", "jsonl_path", "it", "cfg", "log"),
    ),
    (
        be.maybe_dispatch_batch,
        be.BatchDispatchSpec,
        ("bun", "rl_path", "traj_dir", "args", "cfg", "run_id", "it", "window_event"),
    ),
    (
        dl._ensure_payload,
        dl.PayloadAsk,
        (
            "base_url",
            "token",
            "jid",
            "manifest",
            "work_dir",
            "preloaded",
            "log",
            "bundle",
        ),
    ),
    (
        dl.ensure_payload_raw,
        dl.PayloadAsk,
        (
            "base_url",
            "token",
            "jid",
            "manifest",
            "work_dir",
            "preloaded",
            "log",
            "bundle",
        ),
    ),
    (
        dl.ensure_ts_code,
        dl.TsCodeAsk,
        ("base_url", "token", "jid", "manifest", "ts_root", "preloaded", "log", "bundle"),
    ),
    (
        rc.prepass,
        rc.ReplayPrepassAsk,
        (
            "job_dir",
            "shard_dirs",
            "manifest",
            "log",
            "bundle",
            "pool_factory",
            "workers",
            "verify_only",
        ),
    ),
    (
        dz._package_checks,
        dz.PackageChecksSpec,
        ("base", "pkg_iters", "st", "names", "size", "partial", "meta", "meta_raw"),
    ),
    # 端口面：`MATERIALS.ensure_payload` 的协议也必须是「一个 spec 入参」，
    # 否则 `_ensure_payload` 收了 spec、端口还按 8 参声明，替身与真实现各错一半。
    (js.PayloadLanding.__call__, dl.PayloadAsk, (
        "base_url",
        "token",
        "jid",
        "manifest",
        "work_dir",
        "preloaded",
        "log",
        "bundle",
    )),
    (
        bj._bc_train_namespace,
        bj.BcNamespaceSpec,
        (
            "manifest",
            "out_path",
            "total_epochs",
            "resume_epoch",
            "seed_int",
            "dev",
            "jid",
            "on_epoch",
        ),
    ),
    (
        er.error_payload,
        er.ErrorPayloadSpec,
        ("worker", "reason", "component", "detail", "course", "job_id", "it", "severity"),
    ),
    (
        nu.upgrade_stale_nodes,
        nu.UpgradeScanSpec,
        (
            "cfg",
            "expected_hash",
            "branch",
            "status_timeout",
            "restart_timeout",
            "max_nodes",
            "cooldown_sec",
            "dev_code_sync",
            "agent_version",
            "agent_code_hash",
        ),
    ),
    (
        opc._open,
        opc.OpenAsk,
        (
            "url",
            "key",
            "path",
            "query",
            "method",
            "data",
            "timeout",
            "extra_headers",
        ),
    ),
    (
        ost.land_opt_bytes,
        ost.LandOptAsk,
        (
            "raw",
            "path",
            "blob_roots",
            "extra_roots",
            "traj_root",
            "work_dir",
            "log",
            "rebuild",
        ),
    ),
    (
        pp.pack_segmented,
        pp.SegmentedPackSpec,
        (
            "shard_dirs",
            "zip_path",
            "extra_files",
            "perturb",
            "member_bytes",
            "shard_extra",
            "chunks",
            "presegmented",
        ),
    ),
    (
        pr.make_prefetcher,
        pr.PrefetcherSpec,
        (
            "work_dir",
            "mode",
            "budget_bytes",
            "staged_max",
            "log",
            "python",
            "worker_module",
            "spawn",
        ),
    ),
    (
        prun._iter_manifest,
        prun.IterManifestAsk,
        (
            "ctx",
            "it",
            "rollout",
            "init_fp",
            "epochs_eff",
            "vol",
            "greedy",
            "full_per_stage",
        ),
    ),
    (
        pbs.spawn_full_worker_server,
        pbs.ServeBootSpec,
        ("port", "token", "work_dir", "device", "code_dir", "log_path", "epoch_mult", "hub_url"),
    ),
    (
        prg.register_or_warn,
        prg.RegisterAsk,
        ("reg", "url", "auth_key", "log", "wait_sec", "step_sec", "sleep", "now"),
    ),
    (
        rn._start_cloudflared,
        rn.CloudflaredAsk,
        ("cfg", "port", "cf_log", "log", "protocol", "edge_ip", "debug", "env_posture"),
    ),
    (
        tb._reroll_decision,
        tb.BootRerollAsk,
        (
            "got",
            "total",
            "elapsed",
            "floor_rate",
            "budget_sec",
            "probe_bytes",
            "probe_sec",
            "remaining",
        ),
    ),
    (
        wm._reroll_decision,
        wm.RerollAsk,
        (
            "got",
            "total",
            "elapsed",
            "min_rate",
            "budget_sec",
            "probe_bytes",
            "probe_sec",
            "remaining",
        ),
    ),
    (
        wst._standard_bytes,
        wst.StandardBytesAsk,
        ("path", "course", "traj_root", "extra_roots", "blob_root", "depth", "seen", "ctx"),
    ),
    (
        hp.request,
        hp.RequestSpec,
        ("url", "timeout", "data", "headers", "method", "scope", "bucket", "no_proxy"),
    ),
    (
        proc.run_capture,
        proc.CaptureSpec,
        ("cmd", "cwd", "timeout", "stdin", "env", "check", "encoding", "errors"),
    ),
    (
        e2a._run_one,
        e2a.GameRunSpec,
        ("bun", "weights", "course", "stage", "stage_idx", "seed", "ablate", "out_dir"),
    ),
    (
        op.run_push,
        op.PushRunSpec,
        (
            "cfg",
            "log",
            "keepalive_stop",
            "face_state",
            "registry",
            "tick_sec",
            "session_budget_sec",
            "sleep",
        ),
    ),
    (
        op._note_status,
        op.NoteStatusAsk,
        ("phase", "task", "snap", "last_status", "last_status_at", "now", "t0", "log"),
    ),
    (
        tea.build_report,
        tea.AgreementSpec,
        (
            "games",
            "shards_root",
            "n_shards_total",
            "teacher_a",
            "teacher_b",
            "pickup_near",
            "n_boot",
            "boot_seed",
        ),
    ),
]


@pytest.mark.parametrize(("entry", "spec", "fields"), CASES)
def test_entry_takes_one_closed_spec(entry, spec, fields) -> None:
    assert tuple(field.name for field in dataclasses.fields(spec)) == fields
    assert list(inspect.signature(entry).parameters) == ["spec"]


#: `remote/offline_boot.py` 的六刀（P0-3 批次 G）。这一批**故意不用 dataclass**：
#: boot 脚本经 `spec_from_file_location` 装载（`sys.modules` 里没有它），dataclass 解析
#: 字符串注解时要回查 `sys.modules[cls.__module__]` ⇒ 实测 AttributeError（02_consts.pyfrag
#: `BootPorts` 的注释记着同一个坑）。NamedTuple 惰性解析注解，且天然不可变。
BOOT_SPECS: list[tuple[Callable[..., object], type[tuple], tuple[str, ...]]] = [
    (
        ob._deliver,
        ob.DeliverSpec,
        ("deliverable", "ccfg", "dest", "net", "course", "hub", "push_mode", "log"),
    ),
    (
        ob._ping_handle_409,
        ob.Ping409Ask,
        ("state", "doc", "hub", "course", "token", "reclaim", "log", "url"),
    ),
    (
        ob.resolve_courses,
        ob.CoursesAsk,
        ("cfg", "creds", "log", "served", "probe", "skip", "worker", "holds"),
    ),
    (
        ob._run_batch_rl,
        ob.BatchRlAsk,
        ("cfg", "creds", "log", "keepalive_stop", "course", "multi", "ctx", "rest"),
    ),
    (
        ob._wait_out_a_hub_blackout,
        ob.BlackoutAsk,
        ("waited", "hub_wait", "poll", "log", "keepalive_stop", "budget", "start", "rc"),
    ),
    (
        ob._auto_terminal_step,
        ob.TerminalAsk,
        (
            "terminal_since",
            "now",
            "names",
            "knobs",
            "keepalive_stop",
            "start",
            "rc",
            "log",
        ),
    ),
]


@pytest.mark.parametrize(("entry", "spec", "fields"), BOOT_SPECS)
def test_boot_entry_takes_one_closed_namedtuple(entry, spec, fields) -> None:
    assert tuple(spec.__annotations__) == fields
    assert list(inspect.signature(entry).parameters) == ["spec"]
    # NamedTuple 的「不可变」是结构性的：实例没有 __dict__，字段只读（tuple 语义）。
    assert spec.__slots__ == ()
    assert issubclass(spec, tuple)


@pytest.mark.parametrize(("entry", "spec", "fields"), CASES)
def test_spec_is_frozen_and_keyword_only(entry, spec, fields) -> None:
    params = inspect.signature(spec).parameters
    assert params
    assert {param.kind for param in params.values()} == {inspect.Parameter.KEYWORD_ONLY}


def test_a_frozen_spec_rejects_rebinding() -> None:
    spec = TopUpBatchSpec(
        stages=[0],
        collected={},
        games_done={},
        target_transitions=1,
        ests={0: 1},
        game_caps={},
        batches_left=1,
    )
    with pytest.raises(dataclasses.FrozenInstanceError):
        spec.__setattr__("batches_left", 2)


def test_unknown_field_is_a_type_error_not_a_silent_sink() -> None:
    """字段名打错必须当场响：漏写一个 `**kwargs` 就会静默落到缺省值。

    这里故意用 `Callable[..., object]` 绕过类型检查：本用例要跑的就是「类型检查反对的那个
    调用」在**运行期**的拒绝，直接写 `PoolPlanSpec(target_transition=…)` 会让 mypy 先把
    它拦下来，测不到运行期。
    """
    invoke: Callable[..., object] = PoolPlanSpec
    with pytest.raises(TypeError, match="unexpected keyword"):
        invoke(
            stages=[0],
            collected={},
            games_done={},
            target_transitions=1,
            ests={},
            game_caps={},
            target_transition=1,  # 少一个 s
        )
