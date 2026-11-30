"""events —— training_log.jsonl 事件写入（2026-09-02 从 trainer/loop.py 拆出）。

run_training 主循环里所有 jsonl 事件（run_start / iteration / circuit_break /
iter_error）统一收敛到这里：字段契约与旧 trainer/loop.py 内联写入逐字节一致，
单测可直接覆盖事件行 schema。
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol


class _WeightsArgs(Protocol):
    out: str


def write_event(jsonl_path: Path, event: dict) -> dict:
    """追加一条事件到 jsonl（不吞异常——与旧内联写入同语义，失败向上传播）。

    调用方（loop 的失败重试）负责兜底；观测事件失败不该静默跳过训练主链。

    **返回写入的事件 dict**（R2a，2026-09-18）：调用方把它喂给 `LedgerView.apply_event`
    做增量维护——视图因此永远与盘上账本一致，且**永不重扫**。旧调用点忽略返回值，
    行为零变化。
    """
    with open(jsonl_path, "a", encoding="utf-8") as f:
        f.write(json.dumps(event) + "\n")
    return event


def write_stop_loss(jsonl_path: Path, it: int, streak: int, delta: float | None = None) -> dict:
    """stop_loss 事件：止损连击的**状态转移**落账（R2a，2026-09-18）。

    为什么需要这一行：P1-9 的「Δ≤−2σ 连续 2 轮才停车」在内存里只是个计数器，
    重启即归零 ⇒ 已经确认过一次的止损可能被重启打断，白跑一整轮。账本里原先
    **没有任何止损痕迹**（命中只打日志，真停车就直接退出了），所以扫账本也无从重建。

    写入时机 = 状态转移（不是每轮）：命中时写 `streak=N`；从 >0 回落到 0 时写
    `streak=0`。两者合起来让 `streak` 从账本尾行**精确重建**，且日志噪声有界。
    新事件名对旧读者透明（`LedgerView` 之外没人读它）。
    """
    return write_event(
        jsonl_path,
        {
            "event": "stop_loss",
            "iter": it,
            "time": time.strftime("%Y-%m-%d %H:%M:%S"),
            "streak": streak,
            "delta": delta,
        },
    )


@dataclass(frozen=True, kw_only=True)
class PairedKillSpec:
    """`write_paired_kill` 的旋钮袋（P0-3：8 参 → 一个对象）。"""

    jsonl_path: Path
    it: int
    streak: int
    peer: str
    delta_pp: float | None = None
    own: float | None = None
    peer_wr: float | None = None
    margin_pp: float = 0.0


def write_paired_kill(spec: PairedKillSpec) -> dict:
    """paired_kill 事件：配对中点杀臂的**计数与依据**落账（plan/accident.plan.md 附 §5）。

    为什么必须落账：事故里那个条件**只在计划的散文里**（「连续 2 点 <−3pp」），于是它在
    it25+it30 触发了却没人执行——事后连「当时到底触发没触发」都只能靠人回看计划。落成事件
    之后：回放能重算同一个 `streak`（`biz/paired_kill.py` 是唯一判据），复盘能直接查账。

    写时机 = 命中或计数变化（每轮都写会把账本淹掉，同 `kickstart_burn`）。
    """
    jsonl_path = spec.jsonl_path
    it = spec.it
    streak = spec.streak
    peer = spec.peer
    delta_pp = spec.delta_pp
    own = spec.own
    peer_wr = spec.peer_wr
    margin_pp = spec.margin_pp
    return write_event(
        jsonl_path,
        {
            "event": "paired_kill",
            "iter": it,
            "time": time.strftime("%Y-%m-%d %H:%M:%S"),
            "streak": streak,
            "peer": peer,
            "delta_pp": delta_pp,
            "own": own,
            "peer_wr": peer_wr,
            "margin_pp": margin_pp,
        },
    )


@dataclass(frozen=True)
class KickstartBurn:
    """`write_kickstart_burn` 的旋钮袋（P0-3：9 参 → 一个对象）。"""

    jsonl_path: Path
    it: int
    streak: int
    baseline: float | None = None
    last: float | None = None
    margin_pp: float = 0.0
    mode: str = "baseline"
    delta_pp: float | None = None
    peer: float | None = None


@dataclass(frozen=True)
class GateVerdict:
    """`write_gate_verdict` 的旋钮袋（P0-3：9 参 → 一个对象）。"""

    jsonl_path: Path
    it: int
    verdict: str
    reason: str
    route: str | None = None
    readings: list[dict] | None = None
    override: dict | None = None
    seeds: str = "unknown"
    decider: str = "loop"


def write_kickstart_burn(spec: KickstartBurn) -> dict:
    """kickstart_burn 事件：干烧熔断的**计数与判定依据**落账（§5.2，2026-09-21）。

    为什么必须落账：与 `stop_loss` 同一个道理——「连续 N 点低于基线」若只活在内存里，
    重启即归零，昨天的干烧今天又从 1 数起（正好是事故里那种一夜两条腿的形态）。
    带上 `baseline/last/margin_pp` 是为了让账本**自洽可回放**：拿同一批 `eval_summary`
    行重算，必须得到同一份 `streak`（`biz/kickstart_burn.py` 是唯一判据，这里只搬运数字）。

    写入时机 = 命中或计数变化（每轮都写会把账本淹掉）。

    `mode` / `delta_pp` / `peer` 三个新字段（2026-09-30）只在参照物换成对端臂时才有意义：
    `baseline`/`last` 两格**语义未变**（本腿 it0 / 本腿尾部），所以控制台按旧口径对账照旧
    成立；`delta_pp` = 尾部对齐点的 Δ（百分点），`peer` = 对端在那点的读数。
    """
    # 旧签名 9 参 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
    jsonl_path = spec.jsonl_path
    it = spec.it
    streak = spec.streak
    baseline = spec.baseline
    last = spec.last
    margin_pp = spec.margin_pp
    mode = spec.mode
    delta_pp = spec.delta_pp
    peer = spec.peer
    return write_event(
        jsonl_path,
        {
            "event": "kickstart_burn",
            "iter": it,
            "time": time.strftime("%Y-%m-%d %H:%M:%S"),
            "streak": streak,
            "baseline": baseline,
            "last": last,
            "margin_pp": margin_pp,
            "mode": mode,
            "delta_pp": delta_pp,
            "peer": peer,
        },
    )


def log_iter_error(jsonl_path: Path, it: int, err: str) -> dict | None:
    """迭代失败落 training_log.jsonl（iter_error 事件）。

    此前失败详情只进易失 stdout——detach 启动下不可见，it2/it3 连续跳轮时
    无任何可复盘痕迹。观测必须自带牙齿：last_completed_iter 只认 iteration
    事件，iter_error 不影响断点续跑定位。OSError 静默（失败回放路径不该再炸）。

    R2a：成功写入时**返回事件 dict**（调用方喂 `LedgerView.apply_event`）；
    OSError 静默路径返回 None——调用方的 `_ledger_apply(None)` 是空操作。
    """
    try:
        return write_event(
            jsonl_path,
            {
                "event": "iter_error",
                "iter": it,
                "time": time.strftime("%Y-%m-%d %H:%M:%S"),
                "error": str(err)[:500],
            },
        )
    except OSError:
        return None


def _json_args(args) -> dict:
    """argparse Namespace → JSON 可序列化 dict（跳过 CourseConfig 等复杂对象）。

    非课程运行的既有字段全部是 JSON 基本类型——过滤器对旧行为逐字节透明；
    课程模式把 course_obj 折叠成 course_name（血缘可归因，不落巨型对象）。
    """
    out: dict = {}
    for k, v in vars(args).items():
        if v is None or isinstance(v, (str, int, float, bool)):
            out[k] = v
        elif isinstance(v, (list, tuple)) and all(
            x is None or isinstance(x, (str, int, float, bool)) for x in v
        ):
            out[k] = list(v)
    course = getattr(args, "course_obj", None)
    if course is not None:
        out["course"] = getattr(args, "course_name", "")
        out["course_formula_hash"] = course.reward_spec().identity()
    return out


def write_run_start(jsonl_path: Path, args, rotate_seed: int) -> dict:
    """run_start 事件：落盘启动参数与课程 rotateSeed（断点续跑继承来源）。"""
    return write_event(
        jsonl_path,
        {
            "event": "run_start",
            "time": time.strftime("%Y-%m-%d %H:%M:%S"),
            "args": _json_args(args),
            "rotateSeed": rotate_seed,
        },
    )


# ------------------------------------------------- corpus_fmt_switch（切换锚）
#
# plan/intent-replay-corpus.plan.md §5/P2：两课**不重开**、在现有 `out`/`traj` 上原地把
# 语料运输形态从 full 切到 replay ⇒ 同一本账本里出现「形态断代」。断代必须落盘，否则
# 「it194 前后能不能相减」只能靠人记着（§15.5 的豁免理由也只在计划散文里）。

@dataclass(frozen=True)
class CorpusFmtState:
    """账本尾部的语料形态事实（`scan_corpus_fmt` 的返回值）。

    `fmt` = 最后一次**生效**的形态（`corpus_fmt_switch.to`；`None` = 不知道）。
    `trained` = 账本里有没有 `iteration` —— 有 ⇒ 已经有语料进过 PPO，此刻换形态才是
    **断代**（切换前后读数不可直接相减）；没有 ⇒ 新纪元，没有断代可记。
    """

    fmt: str | None = None
    trained: bool = False


#: 回读账本尾部时的窗口（先 64 KiB，不够翻倍；上限 4 MiB）。
#: 为什么不整份读：账本按轮追加、几百轮可达数 MB，而锚点总是写在尾部附近（轮边界写、
#: 每轮至多一条）。窗口不够就翻倍重读——病态情况下最多读 4 MiB 就放弃（返回默认值）。
_TAIL_CHUNK_BYTES = 64 * 1024
_TAIL_MAX_BYTES = 4 * 1024 * 1024


def scan_corpus_fmt(jsonl_path: Path) -> CorpusFmtState:
    """从账本**尾部**读回「最后一次生效的语料形态」+「有没有跑过轮」。

    为什么需要它：`_resolve_corpus_fmt` 每轮重算 `args.corpus_fmt`，进程重启后内存里的
    「上一轮是什么形态」就丢了。而锚点最要紧的一次恰恰是**重启时切换**（旧课程 ABORT 在
    it194、重启换成 replay）——那一轮若不记，账本里就永远没有这条断代。

    只认 `corpus_fmt_switch` 事件，**不认** `run_start.args.corpus_fmt`：后者记的是
    「启动时的请求值」，它可能被同机降级或被上一轮的全局档改写过，拿它冒充「上一轮实际
    用的形态」会在最需要锚点的地方静默漏记（错记成没变 ⇒ 一行都不写）。宁可返回 None
    （= 不知道）让调用方记 `from: null`，也不猜。

    失败面一律默认值：账本读不动/行半截/值不在白名单都不该阻断训练主链。
    """
    want = ("full", "replay")
    fmt: str | None = None
    trained = False
    found_fmt = False
    size = _TAIL_CHUNK_BYTES
    while True:
        try:
            total = jsonl_path.stat().st_size
        except OSError:
            return CorpusFmtState()
        start = max(0, total - size)
        try:
            with open(jsonl_path, "rb") as f:
                f.seek(start)
                raw = f.read()
        except OSError:
            return CorpusFmtState()
        for chunk in reversed(raw.split(b"\n")):
            if not chunk.strip():
                continue
            try:
                rec = json.loads(chunk)
            except (ValueError, UnicodeDecodeError):
                continue  # 半截行（本轮正在写）/ 坏行：跳过，继续往前找
            if not isinstance(rec, dict):
                continue
            name = rec.get("event")
            if name == "iteration":
                trained = True
            elif name == "corpus_fmt_switch" and not found_fmt:
                found_fmt = True
                to = str(rec.get("to") or "")
                fmt = to if to in want else None
            if found_fmt and trained:
                return CorpusFmtState(fmt=fmt, trained=trained)
        if start == 0 or size >= _TAIL_MAX_BYTES:
            return CorpusFmtState(fmt=fmt, trained=trained)
        size = min(size * 2, _TAIL_MAX_BYTES)


@dataclass(frozen=True)
class CorpusFmtSwitch:
    """`write_corpus_fmt_switch` 的旋钮袋（P0-3 同款：9 参 → 一个对象）。"""

    jsonl_path: Path
    it: int
    prev: str | None
    want: str
    why: str
    mode: str = ""
    collect: str = ""
    course_fp: str | None = None
    corpus_fp: str | None = None


def write_corpus_fmt_switch(spec: CorpusFmtSwitch) -> dict:
    """`corpus_fmt_switch` 事件：**语料运输形态变了**（plan §5/P2 的切换锚）。

    写入时机 = 形态**真的变了**的那一轮边界（含「进程重启且与账本末次不同」）：
    `from` 是上一轮实际生效的值，`to` 是本轮即将生效的值。没变就一行都不写
    （普通课程/普通轮的事件流逐字节不变）。

    `from: null` = **不知道**上一轮是什么（旧账本里还没有任何锚点，例如本 plan 上线前
    跑的 it194）。这不是噪声：它标记的正是「从这一轮起形态是 to」，后面的审计要的就是
    这个位置；凭空补一个 `from: "full"` 反而是在账本里写推测。

    `why` 是 ASCII 枚举，三档：
      * `global` —— 控制台全局档（`rl.corpus_fmt_mode`）压过课程请求；
      * `same_machine` —— 同机腿（`rollout_src=node` / `--export-bundle`）强制回 full；
      * `course` —— 课程/CLI 自己声明变了（或重启后无从比较，见 `from: null`）。

    `payload_sha` 为什么不在这里：本事件写在**轮边界**，这一刻本轮的 payload 还不存在
    （它在发布阶段才打包），上一轮的也没有留在内存里。冒充一个哈希必然与 hub 上的
    manifest 打架。真实字节身份与体积在**每轮**的 `manifest.payload_sha256`（hub）
    与 `iteration.wire.payload_bytes`（账本）里，本锚点只负责「哪一轮起换了形态」。
    `corpus_fp` / `course_fp` 照旧带上——它们是语料血缘（切换前后**应当相同**，相同才
    说明换的只是运输形态，这正是 C1 的立场）。
    """
    return write_event(
        spec.jsonl_path,
        {
            "event": "corpus_fmt_switch",
            "iter": spec.it,
            "time": time.strftime("%Y-%m-%d %H:%M:%S"),
            "from": spec.prev,
            "to": spec.want,
            "why": spec.why,
            "mode": spec.mode,
            "collect": spec.collect,
            "course_fp": spec.course_fp,
            "corpus_fp": spec.corpus_fp,
        },
    )


def write_iteration(jsonl_path: Path, args, it: int, report: dict, m: dict) -> dict:
    """iteration 事件（字段契约与旧 trainer/loop.py 内联写入逐字节一致）。

    m: {rollout_sec, ppo_sec, total_steps, chunks_n, agg, kl_cum, halted,
        dropped_games, waves, load_sec, tail_drain_sec, eval_join_sec,
        volume_alloc_rule, volume_stage_stats, collect_fallback, rotation}

    `collect_fallback`（2026-10-23，plan/offline-hold-stale-fallback §3-S1e）：本轮是**降级**轮
    （采集模式本是 node，实际由本机采样）的原因 `hold_stale` / `node_unavailable`。
    **只在非空时写键**——普通轮的事件逐字节不变（账本/门禁/回归基线都靠这条）。

    `rotation`（2026-10-28，plan/it-stage-ratation §9.1）：本轮采样子集的读数
    （mode/per_it/pinned/all/window，由 `worker.stage_rotation.event_from_args` 产出）。
    同样是**只在非空时写键**：`rotation_mode` 缺席的课程一个键都不多。
    """
    agg = m["agg"]
    return write_event(
        jsonl_path,
        {
            "event": "iteration",
            "iter": it,
            "time": time.strftime("%Y-%m-%d %H:%M:%S"),
            "winRate": report.get("winRate", 0.0),
            "outcomes": report.get("outcomes") or {},
            "score_mean": report.get("scoreStats", {}).get("mean"),
            "score_std": report.get("scoreStats", {}).get("std"),
            "dim_means": report.get("dimMeans", {}),
            # 意图 RL 字段（per-tick 报告无此行 → None，不破兼容）。
            "intentCounts": report.get("intentCounts" if args.mode != "goal" else "actionCounts"),
            "baseIntegrity": report.get("dimMeans", {}).get("baseIntegrity"),
            "samples": report.get("totalSamples", 0),
            "ticks": report.get("totalTicks", 0),
            "rollout_sec": m["rollout_sec"],
            "ppo_sec": m["ppo_sec"],
            # 2026-09-11 新增（additive，旧行无此键 → None）：云端/本机 **真训练秒**；
            # ppo_sec 在远端模式是往返墙钟，不可当作训练量。
            "ppo_cloud_sec": m.get("ppo_cloud_sec"),
            # 2026-09-17 M0（additive，旧行无此键 → None）：统一传输计量子字典——
            # 把「往返墙钟 − 云端真训练秒」的差额拆成字节与秒（up/down/pack）。
            # 缺键（本机 PPO / 旧路径）= None，不破兼容；供 A/B 按选项分组统计。
            "wire": m.get("wire"),
            "steps": m["total_steps"],
            "chunks": m["chunks_n"],
            "policy": agg["policy"] if agg else None,
            "value": agg["value"] if agg else None,
            "entropy": agg["entropy"] if agg else None,
            "kl": agg["kl"] if agg else None,
            "mean_ret": agg["mean_ret"] if agg else None,
            # R5§363：缰绳遥测（旧 agg 无此键 → None，不破兼容）。
            "kickstart": (agg.get("kickstart") if agg else None),
            # demo 混 batch 遥测（同上 additive；旧 agg 无此键 → None）。
            "demo_bc": (agg.get("demo_bc") if agg else None),
            # value 门控遥测（x26-obs it90 诊断；同上 additive）。
            "value_new_rms": (agg.get("value_new_rms") if agg else None),
            # policy 接线遥测（x27 冻结判决 §2026-10-13-goalnn-x27-frozen；同上 additive）。
            "policy_new_rms": (agg.get("policy_new_rms") if agg else None),
            "lr": args.lr,
            # 动态采集（plan/dynamic-rollout-volume §2.4.3）：本轮配额与已结算量；
            # 未开该模式的课程为 None（additive，旧行无此键）。
            "transitions_target": m.get("transitions_target"),
            "transitions_collected": m.get("transitions_collected"),
            #: 触单关局数硬顶而配额未满（长短局失衡 / est 偏差的指纹）。
            "transitions_capped": m.get("transitions_capped"),
            # 分关采样分配（2026-10-07，plan/rollout-stage-balance §4.2；additive，旧行无此键
            # → None）：规则版本 + 分关账。分关分配不进 `corpus_identity_fp`（与 est 同类），
            # 「哪一轮起换了分配口径」只在这里可读（§15.5：不静默漂移）。
            "volume_alloc_rule": m.get("volume_alloc_rule"),
            "volume_stage_stats": m.get("volume_stage_stats"),
            # greedy 结果配额（plan/greedy-outcome-quota rev4）：仅激活时写键，
            # 普通轮事件逐字节不变。
            **(
                {"greedy_quota_stats": m["greedy_quota_stats"]}
                if m.get("greedy_quota_stats")
                else {}
            ),
            # 2026-11-10：主 report 已含 greedy 局，`samples`/`outcomes` 是全量口径；
            # 这两个 additive 键保留**采样口径**给 est（trailing_samples_per_game）。
            # 只有开了 greedy_quota 的轮才写 ⇒ 老账本逐字节不变。
            **(
                {
                    "sampling_samples": m["sampling_samples"],
                    "sampling_games": m["sampling_games"],
                }
                if m.get("sampling_samples") and m.get("sampling_games")
                else {}
            ),
            # 采样子集（plan/it-stage-ratation §9.1）：`rotation_mode` 缺席 ⇒ 不写键。
            **({"rotation": m["rotation"]} if m.get("rotation") else {}),
            # 降级轮的可归因（plan/offline-hold-stale-fallback §3-S1e）：
            # `hold_stale` = 云机接管已 stale；`node_unavailable` = node 路径带不了 volume。
            # 只在降级轮出现（普通轮无此键 ⇒ 既有行逐字节不变）。
            **({"collect_fallback": m["collect_fallback"]} if m.get("collect_fallback") else {}),
            # P1-12：reward/dodge 臂版本落盘（历史实验可归因——
            # 此前奖励规格无记录，复盘无法区分 v7/toy 臂）
            "reward": getattr(args, "reward", ""),
            "dodge": getattr(args, "dodge", ""),
            "mb": args.mb,
            "epochs": args.epochs,
            # 队列模式附加字段（nodes=[] 纯本地模式不含，保字节一致基线）
            **(
                {
                    "missing": report["missing"],
                    "expectedGames": report["expectedGames"],
                    "dist": report["dist"],
                }
                if "missing" in report
                else {}
            ),
            # rollout 采集（用户口径 2026-09-19）：权重开始分发 → 样本齐可交 PPO。
            # volume 多波：combine_reports 已聚合 min(dist_start)→max(collect_end)。
            # 纯本地路径回退 rollout 全长。旧账本无 ts 键时仍读 report.pure_collect_sec。
            "pure_collect_sec": report.get("pure_collect_sec", round(m["rollout_sec"], 1)),
            "rollout_collect_aggregated": report.get("rollout_collect_aggregated"),
            "rollout_collect_waves": report.get("rollout_collect_waves"),
            # R5 遥测补牙（2026-08-25）：流式的 kl 只是末 wave 单值，对轮内
            # 累积漂移全盲——补 kl_cum/halted/dropped 与各阶段耗时拆分。
            # F4 熔断仍读 kl（每梯度步均值，跨模式可比）；轮内漂移由
            # streamKlCap 治理，kl_cum 供观测与事后分析。
            "kl_cum": m["kl_cum"],
            "halted": m["halted"],
            "dropped_games": m["dropped_games"],
            "waves": m["waves"],
            "load_sec": m["load_sec"],
            "tail_drain_sec": m["tail_drain_sec"],
            "dist_phase_sec": report.get("dist_phase_sec"),
            "eval_join_sec": m["eval_join_sec"],
        },
    )


@dataclass(frozen=True, kw_only=True)
class RolloutEndSpec:
    """`write_rollout_end` 的旋钮袋（P0-3：8 参 → 一个对象）。"""

    jsonl_path: Path
    args: object
    it: int
    report: dict
    rollout_sec: float
    rotation: dict | None = None
    volume_stage_stats: dict | None = None
    greedy_quota_stats: dict | None = None


def write_rollout_end(spec: RolloutEndSpec) -> dict:
    """`rollout_end` 事件：本轮**采集收官即刻**落账（不等 PPO / 权重回传）。

    为什么另起一个事件名，而不是把 `iteration` 提前写：`iteration` 是**断点续跑的推进判据**
    （`worker/resume.py` 只认它算 `last_completed_iter`）。若在本轮 PPO 之前写它，进程一旦
    死在「采集完 → 梯度步提交前」，续跑就会**跳过这一轮**——采集白烧，账本还自证跑过了。
    ⇒ 另起事件名：续跑 / 门禁照旧忽略未知事件（`LedgerView.apply_event` 的 else 分支），
    只有**控制台指标读面**消费它。

    ★ **只带采集侧事实**（report + 采集墙钟）。PPO 侧字段（kl / entropy / policy / value /
    mean_ret / ppo_sec / dist_phase_sec / wire …）此刻还不存在 ⇒ 一律**不写键**
    （缺键 = 空，读面按 NaN 缺口处理，**不冒充 0**）。本轮的 `iteration` 行落账后，
    它自然被覆盖（同 iter 取文件里最后一条）。

    `rotation` / `volume_stage_stats`（2026-10-28，plan/it-stage-ratation §9.1）：两者都是
    **采集侧**事实 ⇒ 这一行也带（缺省 None = 不写键，老调用方/老课程逐字节不变）。
    为什么必须在 `rollout_end` 就带：控制台的窗口/分关进度不该等 PPO 回来——采集完那一刻
    就已成定局（与 2026-10-19「采集收官即多一点」同一口径）。
    """
    jsonl_path = spec.jsonl_path
    args = spec.args
    it = spec.it
    report = spec.report
    rollout_sec = spec.rollout_sec
    rotation = spec.rotation
    volume_stage_stats = spec.volume_stage_stats
    greedy_quota_stats = spec.greedy_quota_stats
    dm = report.get("dimMeans") or {}
    return write_event(
        jsonl_path,
        {
            "event": "rollout_end",
            "iter": it,
            "time": time.strftime("%Y-%m-%d %H:%M:%S"),
            "winRate": report.get("winRate", 0.0),
            "outcomes": report.get("outcomes") or {},
            "score_mean": (report.get("scoreStats") or {}).get("mean"),
            "score_std": (report.get("scoreStats") or {}).get("std"),
            "dim_means": dm,
            # 意图 RL 字段（per-tick 报告无此行 → None，不破兼容）。
            "intentCounts": report.get(
                "intentCounts" if str(getattr(args, "mode", "")) != "goal" else "actionCounts"
            ),
            "baseIntegrity": dm.get("baseIntegrity"),
            "samples": report.get("totalSamples", 0),
            "ticks": report.get("totalTicks", 0),
            "rollout_sec": rollout_sec,
            "pure_collect_sec": report.get("pure_collect_sec"),
            # 采样子集 + 分关账（采集侧事实；None ⇒ 不写键）。
            **({"rotation": rotation} if rotation else {}),
            **({"volume_stage_stats": volume_stage_stats} if volume_stage_stats else {}),
            **({"greedy_quota_stats": greedy_quota_stats} if greedy_quota_stats else {}),
            # 权重下发墙钟属**采集侧**（report 里本来就有）⇒ 这一行也带。
            "dist_phase_sec": report.get("dist_phase_sec"),
            # 队列模式附加字段（nodes=[] 纯本地模式不含，保字节一致基线）
            **(
                {
                    "missing": report["missing"],
                    "expectedGames": report["expectedGames"],
                    "dist": report["dist"],
                }
                if "missing" in report
                else {}
            ),
        },
    )


def write_gate_verdict(spec: GateVerdict) -> dict:
    """gate_verdict 事件：课程结束门判决落地（plan §4.3）。

    两条来源（lattice 的 ABORT 项不能只有人工 override 一条路）：
      1. `loop_guards_gate._gate` 第四守卫——ADVANCE/REMEDIATE/STOP/PAUSE；
      2. `_breaker` 熔断——ABORT（ds-P1-1：否则执行面在真正的 ABORT 场景读不到判决）。
    读盘面（notebook/hub 运维）只读末个 gate_verdict，不自己算门。
    """
    # 旧签名 9 参 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
    jsonl_path = spec.jsonl_path
    it = spec.it
    verdict = spec.verdict
    reason = spec.reason
    route = spec.route
    readings = spec.readings
    override = spec.override
    seeds = spec.seeds
    decider = spec.decider
    return write_event(
        jsonl_path,
        {
            "event": "gate_verdict",
            "iter": it,
            "time": time.strftime("%Y-%m-%d %H:%M:%S"),
            "verdict": verdict,
            "route": route,
            "reason": reason,
            "seeds": seeds,
            "decider": decider,
            "readings": readings or [],
            "override": override,
        },
    )


@dataclass(frozen=True, kw_only=True)
class CircuitBreakSpec:
    """`write_circuit_break` 的旋钮袋（P0-3：8 参 → 一个对象）。"""

    jsonl_path: Path
    it: int
    tripped: str
    agg: dict
    kl_streak: int
    ent_streak: int
    report: dict
    args: _WeightsArgs


def write_circuit_break(spec: CircuitBreakSpec) -> None:
    """circuit_break 事件：F4 熔断落地（训练 PAUSED 前的最后观测记录）。"""
    jsonl_path = spec.jsonl_path
    it = spec.it
    tripped = spec.tripped
    agg = spec.agg
    kl_streak = spec.kl_streak
    ent_streak = spec.ent_streak
    report = spec.report
    args = spec.args
    write_event(
        jsonl_path,
        {
            "event": "circuit_break",
            "iter": it,
            "time": time.strftime("%Y-%m-%d %H:%M:%S"),
            "reason": tripped,
            "kl": agg["kl"],
            "kl_streak": kl_streak,
            "entropy": agg["entropy"],
            "ent_streak": ent_streak,
            "winRate": report.get("winRate", 0.0),
            "weights": args.out,
        },
    )


def write_run_complete(
    jsonl_path: Path, it: int, iters: int, reason: str, *, cause: str = "", detail: str = ""
) -> None:
    """run_complete 事件：主循环正常收官（ALL DONE）→ 停车不断进程前的最后落账。

    2026-09-12 用户定案：跑满后进程不再退出，而是本地停采 + 云停机 + 停车等待
    重启。本事件是 console「已完成」横幅的派生源（账本尾行即本事件 ⇒ 横幅展示；
    resume 后新 run_start/iteration 事件自然顶掉它 ⇒ 横幅消失）。读盘面只认已知
    事件名（iteration/run_start/gate_verdict/…），新事件名对旧读者透明、无影响。

    ★ 2026-10-15（用户口径：「收官原因要说人话」）：新增两个**可选**键 ——
    `cause`（ASCII 枚举：`iters`/`max_hours`/`course_gate`/`breaker`/`stop_loss`/
    `kickstart_burn`/`paired_kill`/`leg_abort`/`unknown`，与 `gate_verdict` 同口径）与
    `detail`（人话短句，可带数字）。**只在给了才写** ⇒ 老调用方（BC 腿）与老读面零变化。
    背景：2026-10-15 同一天两次收官（一次真原因 `max_hours`、一次假收官）在屏上都只显示
    「正常收官（itX/Y）」——原因要么只在内存（`LoopRunner.finish_reason`）、要么只在上一行
    `gate_verdict` 里。`plan/run-complete-cause-banner.plan.md` 的写侧就是这两键。
    """
    event: dict[str, object] = {
        "event": "run_complete",
        "iter": it,
        "iters": iters,
        "time": time.strftime("%Y-%m-%d %H:%M:%S"),
        "reason": reason,
    }
    if cause:
        event["cause"] = str(cause)
    if detail:
        event["detail"] = str(detail)
    write_event(jsonl_path, event)
