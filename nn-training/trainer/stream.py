"""流式迭代：采集与 PPO 波次重叠（--stream 1）。"""

from __future__ import annotations

import argparse
import collections
import os
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, TypedDict

import numpy as np

import common.distribution
import common.runtime
from common.contracts import EpisodeLike
from common.log import log
from common.text import exc_tail
from trainer.dispatch_queue import local_slots_max_of, run_rollout_queue
from trainer.dispatch_state import DispatchSpec
from worker.backend import RolloutBackend
from worker.resume import completed_pairs, scan_traj_shards, state_init_enabled

if TYPE_CHECKING:  # 只在类型面（运行时延迟 import：worker.ppo 会拉起 torch）
    from worker.ppo.rng import PPORng


def _default_ppo_backend():
    """默认 PPO 后端（per-tick）。延迟导入（B7，2026-09-02）：本模块可能被
    trainer/run_rl.py --collect-only 子进程间接加载，而 ppo.engine 会 import torch——
    采样路径不需要 torch，不得在模块级拉起它。"""
    import worker.ppo.engine as ppo_mod

    return ppo_mod


class _StreamState(TypedDict):
    """流式迭代的演进状态（原为 dict[str, float|int|bool|dict|None]，取值后
    类型发散到 union，参与算术/round/float 时全部报错——改 TypedDict 后按字段
    精确收窄，行为零变化）。"""

    cum_kl: float
    steps: int
    chunks: int
    waves: int
    ppo_sec: float
    load_sec: float
    dropped: int
    halted: bool
    last_agg: dict[str, Any] | None


def wave_params(
    cum_kl: float, kl_cap: float, wave_games: int, wave_cap: int, remaining: int | None = None
) -> tuple[int, int]:
    """波次阈值/容量：软降档（R1）+ 残局上限。

    软降档：cum_kl 过 70% 上限后收缩 wave 规模——把熔断过冲从一整个 wave
    （24 局 ≈ +0.03~0.04 kl）压到个位数局。
    残局上限（2026-08-25）：断点续跑轮本轮最多只会到账 remaining 局，阈值超过它
    会让主循环静默空等到收官才在尾巴排水训练（it63：计划 105/已盘 103，只剩 2 局
    却要等满阈值 4）。取 min 后「来多少训多少」；cap 不低于阈值。"""
    if cum_kl > 0.7 * kl_cap:
        thr, cap = max(4, wave_games // 3), max(4, wave_cap // 3)
    else:
        thr, cap = wave_games, wave_cap
    if remaining is not None and remaining >= 0:
        thr = max(1, min(thr, remaining))
        cap = max(thr, min(cap, remaining))
    return thr, cap


def _exc_tail(e: BaseException, limit: int = 4000) -> str:
    """异常现场（traceback 尾段）——唯一实现见 `common.text.exc_tail`。

    本模块不得 import `remote.worker`（训练侧，会把 torch 拖进采样路径）——但这条
    理由对 `common` **不成立**（它只依赖 stdlib）⇒ 原先「就地保留同款小助手」的豁免
    不再需要。名字保留：本模块内的调用点与测试引用都不变。
    """
    return exc_tail(e, limit)


def _shard_dir(entry: str) -> str | None:
    """本地局 _dir 指向 rollout 工作目录（w9/rl_s30_seed619823394/*.npy 多一层
    子目录），远程局 _dir 直接就是 shard 目录（obs.npy 平铺）。探测含 obs.npy 的一层。"""
    if os.path.exists(os.path.join(entry, "obs.npy")):
        return entry
    try:
        for sub in os.listdir(entry):
            cand = os.path.join(entry, sub)
            if os.path.isfile(os.path.join(cand, "obs.npy")):
                return cand
    except OSError:
        pass
    return None


@dataclass
class _StreamCtx:
    """一次流式迭代的**输入 + 运行时状态**（`run_rollout_stream` 的相位容器）。"""

    bun: str
    rl_path: str
    traj_dir: Path
    pairs: list[tuple[int, int]]
    args: argparse.Namespace | SimpleNamespace
    cfg: dict
    iter_id: str
    model: object
    opt: object
    device: str
    backend: RolloutBackend
    update_kwargs: dict
    extra_wver: str | None
    course_fp: str | None
    corpus_fp: str | None
    on_collect_done: Callable[[], object] | None
    on_ppo_started: Callable[[], object] | None
    on_epoch_done: Callable[..., object] | None
    on_shard: Callable[[str, dict[str, bytes], dict], None] | None
    on_collect_end: Callable[[], None] | None
    on_dispatch_drained: Callable[[], None] | None
    on_dispatch_active: Callable[[], None] | None
    state: _StreamState
    ppo_rng: PPORng
    # ---- 运行时状态（`run()` 里初始化后由各相位共享）----
    pend: collections.deque = field(default_factory=collections.deque)
    lock: threading.Lock = field(default_factory=threading.Lock)
    box: dict = field(default_factory=dict)
    halt_ev: threading.Event = field(default_factory=threading.Event)
    ppo_started_ev: threading.Event = field(default_factory=threading.Event)
    eval_fired: list[bool] = field(default_factory=lambda: [False])
    local_slots: int = 0
    kl_cap: float = 0.0
    wave_games: int = 12
    wave_cap: int = 0
    remaining_games: int | None = None
    t0: float = 0.0
    wver_start: str = ""
    th: threading.Thread | None = None


class _StreamRun:
    """流式迭代的执行面：collector 线程 + 波次训练 + 尾部收尾（判据全在 `run_rollout_stream` 文档）。"""

    def __init__(self, ctx: _StreamCtx) -> None:
        self.c = ctx

    # ── 回调（collector / 队列 / eval 闸）──────────────────────────────────

    def _on_result(self, summary) -> None:
        with self.c.lock:
            self.c.pend.append(dict(summary))

    def _fire_eval_once(self, tag: str) -> None:
        """干净评估一次性触发（去重守卫）。

        2026-08-27（M8 意图 RL）触发点修订：per-tick RL 保持『派发队列清空』
        （on_collect_done，节点进入收尾空转顺势填槽）；**意图 RL 改传
        on_collect_done=None + on_ppo_started=_fire_eval**——『PPO 启动』才是
        节点真正全部空闲的窗口（140 局单波全量 to_ack 后 PPO 才开始），此前
        『队列清空』触发会撞尾局收结算（tail_drain）→ 节点槽位被占 → eval 350 局
        大批 503 → 假阳性止损（§30）。PPO 本地跑、eval 远端跑、两不抢，远端算力
        全程不被闲置。熔断 / collector 收官仍作兜底再触发点。
        """
        c = self.c
        if c.eval_fired[0] or (c.on_collect_done is None and c.on_ppo_started is None):
            return
        c.eval_fired[0] = True
        cb = (
            c.on_ppo_started
            if (tag == "ppo started" and c.on_collect_done is None)
            else c.on_collect_done
        )
        if cb is None:
            c.eval_fired[0] = False
            return
        # 措辞按**真实契约**（2026-09-20 修订）：清空 = 「采集任务已全部交出（节点/本地）」，
        # **不**等于「节点权重已落地」——本地槽复用可以让队列在后台 weights-push 仍在途时
        # 就清空（实测 push 落后 drain 19ms）。评估腿自带 kind='eval' 权重握手，不依赖后者。
        log(
            f"[stream] clean-eval dispatched ({tag}) — 采集任务已全部交出（节点/本地在途），"
            f"评估与其并行"
        )
        try:
            c.box["eval_thread"] = cb()
        except Exception as cb_err:
            log(f"[stream] on_collect_done error: {str(cb_err)[:120]}")

    def _on_queue_drained(self) -> None:
        if self.c.on_dispatch_drained is not None:
            try:
                self.c.on_dispatch_drained()
            except Exception as cb_err:
                log(f"[stream] on_dispatch_drained error: {str(cb_err)[:120]}")
        self._fire_eval_once("dispatch queue drained")

    def _on_queue_active(self) -> None:
        if self.c.on_dispatch_active is None:
            return
        try:
            self.c.on_dispatch_active()
        except Exception as cb_err:
            log(f"[stream] on_dispatch_active error: {str(cb_err)[:120]}")

    def _collector(self) -> None:
        c = self.c
        try:
            c.box["report"] = run_rollout_queue(
                DispatchSpec(
                    bun=c.bun,
                    rl_path=c.rl_path,
                    traj_dir=c.traj_dir,
                    pairs=c.pairs,
                    args=c.args,
                    cfg=c.cfg,
                    iter_id=c.iter_id,
                    on_result=self._on_result,
                    local_slots_max=c.local_slots,
                    tail_dispatch=False,
                    halt_event=c.halt_ev,
                    local_suspend=c.ppo_started_ev,
                    on_queue_drained=self._on_queue_drained,
                    on_queue_active=self._on_queue_active,
                    extra_wver=c.extra_wver,
                    course_fp=c.course_fp,
                    corpus_fp=c.corpus_fp,
                    # 零落盘（plan/payload-zero-disk）：串行/流式两条腿的注入点**同一个**
                    # （都走 run_rollout_queue → RolloutDispatcher），这里只负责透传。
                    on_shard=c.on_shard,
                )
            )
            # 兜底：本地回退路径不会触发队列清空回调，收官时补触发（护栏幂等）。
            self._fire_eval_once("collector done")
        except Exception as e:
            c.box["err"] = str(e)
            c.box["err_tb"] = _exc_tail(e)
        finally:
            c.box["t_end"] = time.time()  # rollout_sec 锚点：collector 真实退出时刻

    # ── 波次装载 / 训练 ───────────────────────────────────────────────────

    def _load_wave(self, summaries: list[dict]) -> list[EpisodeLike]:
        c = self.c
        t_load = time.time()
        eps: list[EpisodeLike] = []
        for s in summaries:
            d = s.get("_dir")
            if not d:
                continue
            shard = _shard_dir(d)
            if shard is None:
                continue
            try:
                ep = c.backend.load_episode_from_shard(
                    shard,
                    float(getattr(c.args, "gamma", 0.995)),
                    float(getattr(c.args, "lam", 0.95)),
                )
            except Exception as e:
                log(f"[stream] skip bad shard {shard}: {str(e)[:100]}")
                continue
            if ep is None:
                continue
            eps.append(ep)
        # P1-7：wave 内 adv 归一化受 --adv-norm 控制（auto=流式默认 wave 归一；
        # none 跳过——供对照实验，与串行 global 归一形成三档可测粒度）。
        adv_norm = getattr(c.args, "adv_norm", "auto")
        if eps and adv_norm != "none":
            all_adv = np.concatenate([ep["adv"] for ep in eps])
            mean, std = all_adv.mean(), all_adv.std() + 1e-8
            for ep in eps:
                ep["adv"] = ((ep["adv"] - mean) / std).astype(np.float32)
        c.state["load_sec"] += time.time() - t_load
        return eps

    def _drain(self, final: bool, cap: int | None = None) -> None:
        c = self.c
        took: list[dict] = []
        with c.lock:
            # cap 限制单波规模：it15 教训——无上限 drain 曾一口吞 90 局，
            # 单波 376 步算了 20 分钟，流水线碎度全毁、KL 曲线也变粗。
            while c.pend and (cap is None or len(took) < cap):
                took.append(c.pend.popleft())
        if not took:
            return
        if c.state["halted"]:
            c.state["dropped"] += len(took)
            log(f"[stream] KL cap reached — dropped {len(took)} settled games from training")
            return
        eps = self._load_wave(took)
        if not eps:
            return
        chs = c.backend.chunk_episodes(eps, c.args.mb, rng=c.ppo_rng.chunk)
        t_p = time.time()
        if not c.ppo_started_ev.is_set():
            c.ppo_started_ev.set()  # 首个梯度步 = 「PPO 启动」→ 本机 dist 槽位让位
            log(
                "[stream] PPO phase started — local dist slots suspending "
                "(auto-resume if cluster stalls)"
            )
            # M8 意图 RL：PPO 启动 = 全量结算到账 + 节点空闲 → 在此派发 eval（远端并行）。
            # per-tick 模式不在此触发（on_collect_done 有值 → 维持队列清空触发语义）。
            if c.on_collect_done is None and c.on_ppo_started is not None:
                self._fire_eval_once("ppo started")
        agg_w = c.backend.update(c.model, c.opt, chs, c.args.epochs, c.device, **c.update_kwargs)
        c.state["ppo_sec"] += time.time() - t_p
        c.state["cum_kl"] += float(agg_w["kl"])
        c.state["steps"] += len(chs) * c.args.epochs
        c.state["chunks"] += len(chs)
        c.state["waves"] += 1
        c.state["last_agg"] = agg_w
        log(
            f"[stream] wave: {len(took)} games -> {len(chs)} chunks x{c.args.epochs}ep "
            f"kl={agg_w['kl']:.4f} cum_kl={c.state['cum_kl']:.4f} "
            f"ent={agg_w['entropy']:.3f}"
        )
        if c.state["cum_kl"] > c.kl_cap:
            c.state["halted"] = True
            c.halt_ev.set()  # R1：预算耗尽，队列停止派发新任务（在途局自然收尾）
            self._fire_eval_once("kl-cap halt")
            log(
                f"[stream] cumulative KL {c.state['cum_kl']:.4f} > cap {c.kl_cap} — "
                f"collect-only for the rest of this round; task dispatch stopped"
            )

    # ── 主流程 ────────────────────────────────────────────────────────────

    def _seed_precollected(self) -> None:
        """吞吐 T4 提前预采：上一轮 epoch3 快照（θ_{N,e3}）采的首波 shard 已在盘且 wver=
        extra_wver（≠ 本轮 θ_N 的 wver）。把它们作为**第一波语料**直接注入训练（不等待
        现场采集）——这正是"预采墙钟藏进上轮 PPO 尾段"的落点；collector 会跳过这些已完成局
        （resume 对账含 extra_wver），只现场采计划内剩余局，两批语料本轮都被训练。"""
        c = self.c
        _pre_seeded = 0
        if c.extra_wver and c.extra_wver != c.wver_start:
            plan_set_ = {(int(a), int(b)) for a, b in c.pairs}
            for _pair, _dir in scan_traj_shards(
                c.traj_dir,
                c.wver_start,
                extra_wver=c.extra_wver,
                course_fp=c.course_fp,
                corpus_fp=c.corpus_fp,
                state_init=state_init_enabled(c.args),
            ):
                if _pair not in plan_set_:
                    continue
                with c.lock:
                    c.pend.append({"_dir": str(_dir), "_pre": True})
                _pre_seeded += 1
            if _pre_seeded:
                log(
                    f"[stream] seeded {_pre_seeded} precollected first-wave shards "
                    f"(extra wver {c.extra_wver[:12]}…) into training queue"
                )

    def _configure_round(self) -> None:
        """解析本轮槽位 / KL 上限 / 波次规模 / 残局缺口。"""
        c = self.c
        # R6 语义：首个 PPO 波次启动即置位 → 本机 dist 槽位让位训练（集群停摆豁免在
        # queue 侧）；PPO 全部收尾后本机转投 eval 尾段（local_gate，主循环置位）。

        # 本机直跑槽位（2026-09-09 统一语义，与 queue.local_slots_max_of 一致）：
        #   显式 >0 = 槽位数；0 = 关闭本机直跑（全交给远端，失联仍兜底）；
        #   负数/未设置 = auto max(2, workers//4)（给 torch 让核的历史折中，
        #   课程起步期每轮仅 12 局时保底采样份额，2026-08-25 实测 local=0）。
        # 旧写法 `or 0` 把 0 也当 auto，关不掉本机直跑。
        _ls = local_slots_max_of(c.args)
        c.local_slots = _ls if _ls is not None else max(2, int(c.args.workers) // 4)
        policy = c.cfg.get("policy", {})
        c.kl_cap = float(policy.get("streamKlCap", 0.06))  # 0.12 为旧 2× 口径（P0-3 换算）
        _kl_cap_override = getattr(c.args, "_kl_cap", None)
        if _kl_cap_override is not None:
            c.kl_cap = float(_kl_cap_override)  # ppo_schedule 指定本轮 KL 上限（覆盖 policy.streamKlCap）
        c.wave_games = max(4, int(policy.get("streamWaveGames", 12)))
        # M8 意图 RL：streamKlCap=0.2（旧 2× 口径，新口径 0.1）是为 per-tick RL（单波数千步）标定的——意图 RL 单波
        # 仅 ~12 局（~14 chunks），单波 KL 已达 ~0.32–0.49（旧 2× 口径，新口径 ~0.16–0.245），会在第 1 波即触顶 → 派发停摆 →
        # ~90% rollout 被丢弃、整轮空等 1800s 窗口。意图 RL 改用「单波覆盖整缓冲」语义：
        # 大 wave_games（>每轮局数）→ 全量 140 局合成 1 波训完（均属 W(N) 同策略、完全
        # on-policy），cum_kl ~0.15（旧 2× 口径）远低于放宽后的 Intent 上限，不再半途 halt。
        if (
            getattr(c.args, "intent_rollout", False)
            or getattr(c.args, "goal_rollout", False)
            or getattr(c.args, "option_low_rollout", False)
        ):
            # 意图/goal 同为 semi-MDP 小步数采样：单波覆盖整缓冲语义（goal 单局步数更少，
            # 同样不能让 per-tick 的小 wave 阈值把采集器饿死）。
            c.kl_cap = float(policy.get("streamKlCapIntent", c.kl_cap))
            c.wave_games = max(4, int(policy.get("streamWaveGamesIntent", c.wave_games)))
        # 残局感知：本轮最多会到账多少新结算（计划 − 已在盘）。断点续跑常剩个位数
        # 缺口（it63：103/105），波次阈值以此为上限，避免静默空等收官。
        # 吞吐 T4 提前预采：extra_wver（θ_{N,e3} 快照）的首波局也算"已在盘"，不算进
        # 等待窗口（它们作为首波语料已注入 pend，collector 只补采真正缺失的局）。
        try:
            c.wver_start = common.distribution.weights_fingerprint(c.rl_path)
            _done_start = completed_pairs(
                c.traj_dir,
                c.wver_start,
                extra_wver=c.extra_wver,
                course_fp=c.course_fp,
                corpus_fp=c.corpus_fp,
                state_init=state_init_enabled(c.args),
            )
            c.remaining_games = max(0, len(c.pairs) - len(_done_start))
        except OSError:
            c.remaining_games = None

    def _start_collector(self) -> None:
        c = self.c
        #: 收集线程归这里（`stream-collector`）：本函数自己等它，收尾即散。
        c.th = common.runtime.Runtime(scope="stream").thread(
            self._collector, name="collector", daemon=True
        )
        c.t0 = time.time()
        log(
            f"[stream] collector started (local_slots={c.local_slots}, "
            f"wave={c.wave_games} games, kl_cap={c.kl_cap})"
        )
        c.wave_cap = max(c.wave_games * 2, 24)
        self._seed_precollected()

    def _await_waves(self) -> float:
        """等 collector：够一波就训一波，线程退出即返回真实收官时刻。"""
        c = self.c
        th = c.th
        if th is None:
            raise RuntimeError("stream collector thread was not started")
        while True:
            with c.lock:
                n_pending = len(c.pend)
            w_thr, w_cap = wave_params(
                float(c.state["cum_kl"]),
                c.kl_cap,
                c.wave_games,
                c.wave_cap,
                remaining=c.remaining_games,
            )
            if n_pending >= w_thr:
                self._drain(False, cap=w_cap)
                continue
            if not th.is_alive():
                break
            th.join(timeout=3.0)
        # rollout_sec 锚点改为 collector 线程真实退出时刻（box["t_end"]）：此前在
        # 主线程测量，最后一个 in-flight wave 的更新时长会被误计入采集窗口。
        return c.box.get("t_end") or time.time()

    def _finish_collector(self, collect_done: float) -> None:
        """join collector、解冻 eval、报告剩余待训局数。"""
        c = self.c
        th = c.th
        if th is None:
            raise RuntimeError("stream collector thread was not started")
        th.join(timeout=5.0)
        # collector 已退出 ⇒ 节点不再有本轮的采集任务在派发（尾部只可能有竞速输家）。
        # 解冻 eval 只能在这里做：此前 `_rollout_phase` 的 `with` 作用域会把 PPO 也包进去。
        if c.on_collect_end is not None and not th.is_alive():
            try:
                c.on_collect_end()
            except Exception as cb_err:
                log(f"[stream] on_collect_end error: {str(cb_err)[:120]}")
        with c.lock:
            n_left = len(c.pend)
        log(
            f"[stream] collector done in {collect_done - c.t0:.0f}s — "
            f"draining {n_left} settled-but-untrained games"
        )

    def _drain_tail(self) -> None:
        c = self.c
        while True:
            with c.lock:
                n_pending = len(c.pend)
            if n_pending == 0:
                break
            _, tw_cap = wave_params(
                float(c.state["cum_kl"]),
                c.kl_cap,
                c.wave_games,
                c.wave_cap,
                remaining=c.remaining_games,
            )
            self._drain(True, cap=tw_cap)

    def _zero_settle_update(self) -> None:
        """断点续跑轮可能零结算（全部秒回）：补齐权重收尾或全盘回退训练。"""
        c = self.c
        if c.state["chunks"] == 0 and int(getattr(c.args, "epochs", 0)) > 0:
            eps_done = c.backend._ppo_load(str(c.traj_dir / "ppo_ckpt"), c.model, c.opt, c.ppo_rng)
            if eps_done >= c.args.epochs:
                # 该轮 PPO 已在先前进程中完整跑完：权重以当前状态收尾即可，
                # 重复调用 ppo_update 会走"剩余 0 epoch"路径（空聚合）。
                log(
                    f"[stream] no fresh settles + PPO checkpoint already complete "
                    f"({eps_done}/{c.args.epochs} epochs) — weights final, skipping update"
                )
            else:
                log("[stream] no fresh settles this round — falling back to full-disk update")
                episodes = c.backend.load_episodes(
                    str(c.traj_dir),
                    float(getattr(c.args, "gamma", 0.995)),
                    float(getattr(c.args, "lam", 0.95)),
                )
                chunks = c.backend.chunk_episodes(episodes, c.args.mb, rng=c.ppo_rng.chunk)
                t_p = time.time()
                c.state["last_agg"] = c.backend.update(
                    c.model,
                    c.opt,
                    chunks,
                    c.args.epochs,
                    c.device,
                    ckpt_path=str(c.traj_dir / "ppo_ckpt"),
                    **c.update_kwargs,
                )
                c.state["ppo_sec"] += time.time() - t_p
                c.state["steps"] = sum(e["obs"].shape[0] for e in episodes)
                c.state["chunks"] = len(chunks)

    def _build_report(self, report: dict, collect_done: float) -> dict:
        c = self.c
        rollout_sec = round(collect_done - c.t0, 1)  # 采集窗口（collector 真实退出锚点）
        tail_sec = round(time.time() - collect_done, 1)
        log(
            f"[stream] done: games={report['games']} kl_cum={c.state['cum_kl']:.4f} "
            f"steps={c.state['steps']} chunks={c.state['chunks']} waves={c.state['waves']} "
            f"halted={c.state['halted']} dropped={c.state['dropped']} "
            f"collect_wall={rollout_sec}s tail_update={tail_sec}s "
            f"ppo_cpu={c.state['ppo_sec']:.0f}s load_cpu={c.state['load_sec']:.0f}s"
        )
        # agg=None 表示本轮没有发生任何梯度步（checkpoint 已在先前进程完整跑完）。
        # 指标不伪造为 0——jsonl 写 null，报告显示 '—'，健康判定自动忽略该轮。
        last = c.state["last_agg"]
        # pure_collect_sec 由 run_rollout_queue 实测（用户口径 2026-09-19：
        # 权重开始分发 → 样本齐可交 PPO），经 box["report"] 顶层透传——此处不派生。
        report["_stream"] = {
            "rollout_sec": rollout_sec,
            "tail_drain_sec": tail_sec,
            "ppo_sec": round(c.state["ppo_sec"], 1),
            "load_sec": round(c.state["load_sec"], 1),
            "steps": c.state["steps"],
            "chunks": c.state["chunks"],
            "waves": c.state["waves"],
            "kl_cum": round(c.state["cum_kl"], 4),
            "halted": c.state["halted"],
            "dropped_games": c.state["dropped"],
            "agg": last,
        }
        # 评估线程句柄随报告回传主循环（R4）：下轮权重分发前必须 join——否则提前触发
        # 或长尾的评估会被下一轮异 sha 权重的原子清场杀掉（eval_log 记 dropped）。
        if c.box.get("eval_thread") is not None:
            report["_eval_thread"] = c.box["eval_thread"]
        return report

    def run(self) -> dict:
        """跑完整轮：起 collector → 波次循环 → 尾部排水 → 报告。"""
        c = self.c
        self._configure_round()
        self._start_collector()
        collect_done = self._await_waves()
        self._finish_collector(collect_done)
        self._drain_tail()
        if "err" in c.box:
            tb = str(c.box.get("err_tb") or "")
            raise RuntimeError(
                f"stream collector failed: {c.box['err']}"
                + (f"\n--- collector traceback ---\n{tb}" if tb else "")
            )
        report: dict[str, Any] | None = c.box.get("report")
        if report is None:
            raise RuntimeError("stream collector produced no report")
        self._zero_settle_update()
        return self._build_report(report, collect_done)


@dataclass(frozen=True, kw_only=True)
class StreamRunSpec:
    """`run_rollout_stream` 的旋钮袋（P0-3：22 参 → 一个对象）。

    前 10 个是身份位，后 12 个是可选接线：评估触发（`on_collect_done` / `on_ppo_started`）、
    波次回调（`on_epoch_done`）、零落盘（`on_shard`）、收尾解冻（`on_collect_end`）、
    eval 动态闸（`on_dispatch_drained` / `on_dispatch_active`）。旧位置表里这些回调
    与 `backend` / `update_kwargs` 只差一位 —— 串了不会报错，只会让评估不触发或语料不记账。
    """

    bun: str
    rl_path: str
    traj_dir: Path
    pairs: list[tuple[int, int]]
    args: argparse.Namespace | SimpleNamespace
    cfg: dict
    iter_id: str
    model: object
    opt: object
    device: str
    on_collect_done: Callable[[], object] | None = None
    on_ppo_started: Callable[[], object] | None = None
    on_epoch_done: Callable[..., object] | None = None
    backend: RolloutBackend | None = None
    update_kwargs: dict | None = None
    extra_wver: str | None = None
    course_fp: str | None = None
    corpus_fp: str | None = None
    on_shard: Callable[[str, dict[str, bytes], dict], None] | None = None
    # 采集真正收官（collector 线程退出）时回调一次；调用方用它解冻 eval 闸。
    # 必须在尾部 drain **之前**调用：尾部 PPO 是本地算力，节点已经空闲，eval 该进场。
    on_collect_end: Callable[[], None] | None = None
    # 队列清空/回队（stream 的 eval 动态闸）：全部任务已派出 ⇒ 解冻本课 eval；
    # 超时任务回队 ⇒ 重新冻结，保证 rollout 仍优先。
    on_dispatch_drained: Callable[[], None] | None = None
    on_dispatch_active: Callable[[], None] | None = None


def run_rollout_stream(spec: StreamRunSpec) -> dict:
    """流式迭代（--stream 1）：采集与 PPO 重叠。

    backend（工程化共享）：per-tick RL 用 ppo（默认），意图 RL 用 ppo_intent——
    两者都实现 load_episode_from_shard / chunk_episodes / update / load_episodes /
    _ppo_load，本函数不复制第二份加载/更新逻辑。update_kwargs 透传给 backend.update
    （意图 RL：value_warmup_epochs / ref_model / kl_coef / seed）。

    正确性依据：整轮权重冻结为 W(N)（分发只发生在迭代边界），故任意时刻到达的
    语料都出自同一策略版本，on-policy 比率数学不受到达顺序影响；GAE 用采样时
    存储的 value 计算，与装载时机无关。

    机制：collector 线程跑 run_rollout_queue（本机槽压到 max(2, workers//4)
    给 torch 让核），每局结算回调注入待处理队列；主线程每当积压 ≥
    policy.streamWaveGames（默认 12）局就把这批 shard 装载（load_shard + GAE，
    wave 内 advantage 归一化）、chunkify 后按 --epochs 遍更新——每局总更新遍数
    与串行模式一致。轮内累计 KL 过 policy.streamKlCap（默认 0.12）的 70% 后
    软降档收缩 wave；触顶则停止训练、停派发后续采集任务（halt_event 贯穿队列，
    在途局自然收尾），已结算未训练的语料按 dropped 记账。

    干净评估时机（2026-08-25 用户指令修订）：中央派发队列清空——全部采集任务已
    派到节点/本地线程、结果仍在途——即刻派发评估，顺势填收尾空出的节点槽位；
    熔断与 collector 收官仅作兜底再触发点（护栏去重）。线程句柄经
    report["_eval_thread"] 回传主循环，下轮分发前 join。

    与串行模式的语义差异（已记录 `docs/nn/legacy.md` §10.7）：①adv 归一化从"全轮"
    变为"每 wave"；②早期 wave 的更新发生在 θ 漂移更早处（PPO clip 容忍范围）；
    ③PPO epoch checkpoint 流式期间不落盘（崩溃重启该轮重训，语料靠
    completed_pairs 秒回）；④断点续跑轮里此前已落盘的旧局不参与本轮更新。

    相位（2026-11-18，长函数存量第三十六刀）：执行面（collector 回调 / wave 装载 /
    drain / 收尾）住 `_StreamRun`，输入与运行时状态住 `_StreamCtx`；本函数只做装配。
    """
    # 旧签名 22 参 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
    bun, rl_path, traj_dir = spec.bun, spec.rl_path, spec.traj_dir
    pairs, args, cfg = spec.pairs, spec.args, spec.cfg
    iter_id, model, opt = spec.iter_id, spec.model, spec.opt
    device = spec.device
    on_collect_done, on_ppo_started = spec.on_collect_done, spec.on_ppo_started
    on_epoch_done, backend = spec.on_epoch_done, spec.backend
    update_kwargs, extra_wver = spec.update_kwargs, spec.extra_wver
    course_fp, corpus_fp = spec.course_fp, spec.corpus_fp
    on_shard, on_collect_end = spec.on_shard, spec.on_collect_end
    on_dispatch_drained, on_dispatch_active = spec.on_dispatch_drained, spec.on_dispatch_active
    # ★ A2（2026-11-17）fail-closed：本机 PPO 的两条装载路（`_drain` 的
    # `load_episode_from_shard` 与收官兜底的 `load_episodes`）都要 obs/scalars/extra。
    # 语料一旦是 replay 形态（这三张不在盘上，worker 侧靠转换器重建），它们会炸在
    # 「找不到 obs.npy」上——那个 traceback 看不出根因是**语料格式**。在入口一次说清。
    # 注：`args.stream` 自 plan/accident.plan.md §3 起被启动期恒置 0，正常跑不到这里；
    # 见到本行说明有人重新打开了本机 PPO（那时本机也要有 replay 转换腿，今天没有）。
    if str(getattr(args, "corpus_fmt", "full") or "full") == "replay":
        raise SystemExit(
            "[stream] 本机 PPO（stream）与 corpus_fmt=replay 不相容：replay 语料盘上没有 "
            "obs/scalars/extra（由 worker 侧转换器重建，本机没有这条转换腿）。"
            "请用 `--corpus-fmt full`，或让 PPO 走远端（kind=ppo，那是默认路径）。"
        )
    # 延迟 import：`worker/ppo/__init__` 会拉起 engine(torch)，本模块的模块级面不许有 torch
    # （同 `_default_ppo_backend` 的理由；`--collect-only` 子进程也加载本模块）。
    from worker.ppo.rng import PPORng

    # §P1-7（2026-11-17）：本轮的三条显式流。旧版吃进程级全局 RNG（上一轮停在哪、这一轮
    # 从哪接着抽），换成本地可复现的派生：同 seed + 同 iter 重跑逐位一致，跨轮各自独立
    # ⇒ 「同一 seed ⇒ 同一条轨迹」终于只是本函数的性质，不依赖进程里有没有别人抽随机数。
    # 调用方已在 update_kwargs 给了流就照用（分片/回灌场景要能钉死）。
    update_kwargs = update_kwargs or {}
    ppo_rng = update_kwargs.get("rng") or PPORng.from_seed(
        int(getattr(args, "seed", 0)), scope=f"stream-{iter_id}"
    )
    update_kwargs["rng"] = ppo_rng
    if on_epoch_done is not None:
        update_kwargs["on_epoch_done"] = on_epoch_done
    ctx = _StreamCtx(
        bun=bun,
        rl_path=rl_path,
        traj_dir=traj_dir,
        pairs=pairs,
        args=args,
        cfg=cfg,
        iter_id=iter_id,
        model=model,
        opt=opt,
        device=device,
        backend=backend or _default_ppo_backend(),
        update_kwargs=update_kwargs,
        extra_wver=extra_wver,
        course_fp=course_fp,
        corpus_fp=corpus_fp,
        on_collect_done=on_collect_done,
        on_ppo_started=on_ppo_started,
        on_epoch_done=on_epoch_done,
        on_shard=on_shard,
        on_collect_end=on_collect_end,
        on_dispatch_drained=on_dispatch_drained,
        on_dispatch_active=on_dispatch_active,
        state=_StreamState(
            cum_kl=0.0,
            steps=0,
            chunks=0,
            waves=0,
            ppo_sec=0.0,
            load_sec=0.0,
            dropped=0,
            halted=False,
            last_agg=None,
        ),
        ppo_rng=ppo_rng,
    )
    return _StreamRun(ctx).run()
