"""loop_guards_trip —— `GuardTrip` 协作对象：过程面硬边界（F4 熔断 / 止损）。

连击状态归对象所有；宿主经 `TripHost` 提供账本读数、路径与具名落位命令。
判据本体仍在 `worker/breaker.py` / `worker/stop_loss.py`。
"""

from __future__ import annotations

import math
from typing import Any, Protocol, cast

from common.log import log
from common.stats import num_or_none as _num_or_none
from worker.breaker import (
    ENT_BREAK,
    ENT_BREAK_CONSEC,
    ENT_BREAK_MAX_WINRATE,
    ENT_COLLAPSE_DROP,
    KL_BREAK,
    KL_BREAK_CONSEC,
    KL_WARN,
    BreakerSpec,
    breaker_update,
)
from worker.events import (
    CircuitBreakSpec,
    GateVerdict,
    write_circuit_break,
    write_gate_verdict,
    write_stop_loss,
)
from worker.stop_loss import eval_sigma, stop_loss_hit


def _is_nonfinite(v: Any) -> bool:
    """NaN/±inf 检测：NaN 与任何阈值比较恒 False（熔断与告警永不触发），
    inf 则相反（一路狂触发）。两者都是数值崩坏，出现即熔断，不走连击。"""
    return isinstance(v, float) and (math.isnan(v) or math.isinf(v))


class _LedgerRead(Protocol):
    @property
    def agg(self) -> object | None: ...


class TripHost(Protocol):
    args: Any

    @property
    def report(self) -> dict: ...

    @property
    def jsonl_path(self) -> Any: ...

    @property
    def tripped(self) -> str | None: ...

    def iter_ledger(self) -> _LedgerRead: ...

    def ledger_apply(self, event: dict | None) -> None: ...

    def record_trip(self, reason: str) -> None: ...

    def record_stop(self, cause: str, detail: str) -> None: ...


class GuardTrip:
    """过程面硬边界（F4 熔断 / 止损）：连击式，看更新过程健不健康。"""

    def __init__(self, host: TripHost) -> None:
        self._host = host
        self._kl_streak = 0
        self._ent_streak = 0
        self._ent_peak: float | None = None
        self._stop_loss_streak = 0
        self._prev_entropy: float | None = None

    @property
    def kl_streak(self) -> int:
        return self._kl_streak

    @property
    def ent_peak(self) -> float | None:
        return self._ent_peak

    def restore(
        self, *, kl_streak: int, ent_streak: int, ent_peak: float | None, stop_loss_streak: int
    ) -> None:
        self._kl_streak = kl_streak
        self._ent_streak = ent_streak
        self._ent_peak = ent_peak
        self._stop_loss_streak = stop_loss_streak
        self._prev_entropy = None

    def _breaker(self, it: int) -> bool:
        """F4 熔断 + KL/熵漂移告警（纯逻辑在 biz/breaker.py）。返回 True = 熔断停车。"""
        args = self._host.args
        agg = cast("dict", self._host.iter_ledger().agg)
        assert agg is not None  # 调用方已门控（agg None 的轮不进此方法）
        # 课程键 `breakers_off: true` ⇒ 关闭全部**过程**熔断（KL / 熵 / NaN）。
        # 只给「换环境迁移」这类首轮 KL 天然爆表的场景用；默认 False。
        # ⚠ 关掉之后策略在崩坏时不会停车，只能人工盯盘（`--serve` 下进程常在）。
        breakers_off = bool(getattr(args, "breakers_off", False))
        # NaN 检测（plan §8 M0）：NaN 与任何阈值比较恒 False → KL/ENT 熔断与告警
        # **永不触发**（数值崩坏时训练会带着坏权重一路跑到 iters 上限）。必须在
        # 进 breaker_update 之前显式拦，且不走连击——出现即熔断。
        if not breakers_off:
            nan_keys = [
                k for k in ("policy", "value", "entropy", "kl") if _is_nonfinite(agg.get(k))
            ]
            if nan_keys:
                self._host.record_trip(f"non-finite agg[{','.join(nan_keys)}]")
        # intent/goal 用放宽的 KL 熔断阈值（原 intent_rl 专属 --kl-break
        # 0.6 / --kl-break-consec 3，避免误熔断 Bug D；per-tick 用默认 0.15/3）。
        _kl_break = args.kl_break if args.mode in ("intent", "goal") else KL_BREAK
        _kl_consec = args.kl_break_consec if args.mode in ("intent", "goal") else KL_BREAK_CONSEC
        # ENT 三阈值全课程可配（热启动课程下调 ent_break 收紧保护）；ent_peak 为
        # 本轮之前的历史最大熵——相对崩塌判定的基线（None = 冷启动首轮，退回绝对判定）。
        kl_streak, ent_streak, tripped_now = breaker_update(
            BreakerSpec(
                kl_streak=self._kl_streak,
                ent_streak=self._ent_streak,
                kl=agg["kl"],
                entropy=agg["entropy"],
                win_rate=self._host.report["winRate"],
                kl_break=_kl_break,
                kl_consec=_kl_consec,
                ent_break=getattr(args, "ent_break", ENT_BREAK),
                ent_consec=getattr(args, "ent_break_consec", ENT_BREAK_CONSEC),
                ent_max_winrate=getattr(args, "ent_break_max_winrate", ENT_BREAK_MAX_WINRATE),
                ent_peak=self._ent_peak,
                enabled=not breakers_off,
            )
        )
        self._kl_streak = kl_streak
        self._ent_streak = ent_streak
        self._ent_peak = (
            agg["entropy"] if self._ent_peak is None else max(self._ent_peak, agg["entropy"])
        )
        if tripped_now is not None:
            self._host.record_trip(tripped_now)
        if self._host.tripped is not None:
            write_circuit_break(
                CircuitBreakSpec(
                    jsonl_path=self._host.jsonl_path,
                    it=it,
                    tripped=self._host.tripped,
                    agg=agg,
                    kl_streak=kl_streak,
                    ent_streak=ent_streak,
                    report=self._host.report,
                    args=args,
                )
            )
            # 收工原因（2026-10-15）：`run_complete.cause` 的唯一来源就在这些命中点。
            self._host.record_stop("breaker", f"F4 熔断：{self._host.tripped}")
            # ds-P1-1：熔断同写 ABORT 判决——lattice 的 ABORT 项不能只有人工
            # override 一条路，否则 notebook/执行面在真正的崩塌场景读不到判决。
            self._host.ledger_apply(
                write_gate_verdict(
                    GateVerdict(
                        self._host.jsonl_path,
                        it,
                        "ABORT",
                        f"circuit-break: {self._host.tripped}",
                        decider="loop",
                    ),
                )
            )
            log(f"[run_rl] CRITICAL CIRCUIT-BREAK it{it}: {self._host.tripped}")
            log(
                f"[run_rl] training PAUSED; weights kept at {args.out}; "
                f"inspect policy behavior before relaunching"
            )
            return True

        if agg["kl"] > KL_WARN:
            log(
                f"[run_rl] WARNING kl={agg['kl']:.3f} > {KL_WARN} — policy drifting fast; "
                f"consider lower lr/epochs"
            )
        if (
            self._prev_entropy is not None
            and self._prev_entropy - agg["entropy"] > ENT_COLLAPSE_DROP
        ):
            log(
                f"[run_rl] WARNING entropy dropped {self._prev_entropy - agg['entropy']:.3f} "
                f"in one iteration (now {agg['entropy']:.3f}) — possible premature convergence"
            )
        self._prev_entropy = agg["entropy"]
        return False

    def _stop_loss(self, it: int, eval_rec) -> bool:
        """止损判定（D4 泛化，仅 intent/goal 生效）：eval_summary 的 Δ（相对 baseline）
        在 stop-loss-at 迭代 ≤ stop-loss-delta → 停车。P1-9：Δ 须统计显著（≤ −2σ）
        且**连续 2 轮**才停车。返回 True = 停车。

        R2a：连击的每次**状态转移**落 `stop_loss` 事件（命中 / 从 >0 回落），
        使「已确认一次」在重启后仍成立——否则重启即归零，白跑一整轮。
        """
        args = self._host.args
        if stop_loss_hit(args.mode, args.stop_loss_at, args.stop_loss_delta, it, eval_rec):
            assert eval_rec is not None  # stop_loss_hit 已保证非 None（delta 可读）
            self._stop_loss_streak += 1
            self._host.ledger_apply(
                write_stop_loss(
                    self._host.jsonl_path,
                    it,
                    self._stop_loss_streak,
                    _num_or_none(eval_rec.get("delta")),
                )
            )
            sigma = eval_sigma(eval_rec)
            log(
                f"STOP-LOSS: iter{it} clean-eval Δ={eval_rec['delta']:+.4f} "
                f"(σ={'--' if sigma is None else f'{sigma:.4f}'}, "
                f"z·σ={'--' if sigma is None else f'{2.0 * sigma:.4f}'}) "
                f"streak={self._stop_loss_streak}/2 — waiting for confirmation"
            )
        elif self._stop_loss_streak:
            # 只在**从 >0 回落**时落账（每轮都写会把账本淹掉；0 → 0 无需记录）。
            self._stop_loss_streak = 0
            self._host.ledger_apply(write_stop_loss(self._host.jsonl_path, it, 0))
        if self._stop_loss_streak >= 2:
            assert eval_rec is not None
            stop_reason = (
                f"iter{it} clean-eval Δ={eval_rec['delta']:+.4f} "
                f"<= {args.stop_loss_delta:+.4f} (显著: Δ≤−2σ) × 2 轮 — stop-loss"
            )
            log(f"STOP-LOSS CONFIRMED: {stop_reason}")
            self._host.record_stop("stop_loss", stop_reason)
            return True
        return False
