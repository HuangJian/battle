"""Iteration ledger collaborator: settlement state, event writes, and the report handoff."""

from __future__ import annotations

import json
import time
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Protocol, cast

from common.log import log
from remote.payload_pack import ShardSegments
from trainer.loop_volume import VolumePlanner
from worker.events import RolloutEndSpec, write_iteration, write_rollout_end

if TYPE_CHECKING:
    from worker.train_ledger import LedgerView

LEDGER_WRITE_SLOTS = (
    "_agg",
    "_chunks_n",
    "_total_steps",
    "_kl_cum",
    "_ppo_sec",
    "_ppo_cloud_sec",
    "_rollout_sec",
    "_halted_flag",
    "_dropped_games",
    "_load_sec",
    "_tail_drain_sec",
    "_waves_n",
)


@dataclass(frozen=True, slots=True)
class IterLedgerView:
    agg: object | None
    chunks_n: int
    total_steps: int
    kl_cum: object | None
    ppo_sec: float
    ppo_cloud_sec: float
    rollout_sec: float
    halted: bool
    dropped_games: object | None
    load_sec: object | None
    tail_drain_sec: object | None
    waves_n: object | None
    eval_thread: object | None
    node_rollout_sec: float | None


class IterLedgerHost(Protocol):
    args: object
    volume: VolumePlanner

    @property
    def report(self) -> dict: ...

    @property
    def stream_meta(self) -> dict | None: ...

    @property
    def traj_dir(self) -> Path | None: ...

    @property
    def jsonl_path(self) -> Path: ...

    @property
    def payload_parts(self) -> ShardSegments: ...

    @property
    def rotate_seed(self) -> int: ...

    @property
    def eval_thread(self) -> object | None: ...

    @property
    def node_rollout_sec(self) -> float | None: ...

    @property
    def eval_join_sec(self) -> float: ...

    @property
    def collect_fallback(self) -> str: ...

    @property
    def wire(self) -> object | None: ...

    @property
    def ledger_view(self) -> LedgerView | None: ...

    def set_eval_thread(self, thread: object | None) -> None: ...

    def ledger_apply(self, event: dict) -> None: ...


def _rotation_event(args: object, it: int, rotate_seed: int) -> dict | None:
    from worker.stage_rotation import event_from_args

    try:
        return event_from_args(args, int(it), rotate_seed=int(rotate_seed or 0))
    except ValueError as e:
        log(f"[run_rl] it{it}: rotation 读数生成失败（{e}）——该轮账本缺 rotation 键")
        return None


class IterLedger:
    def __init__(self, host: IterLedgerHost) -> None:
        self._host = host
        self._agg: object | None = None
        self._chunks_n = 0
        self._total_steps = 0
        self._kl_cum: object | None = None
        self._ppo_sec = 0.0
        self._ppo_cloud_sec = 0.0
        self._rollout_sec = 0.0
        self._halted_flag = False
        self._dropped_games: object | None = None
        self._load_sec: object | None = None
        self._tail_drain_sec: object | None = None
        self._waves_n: object | None = None

    def land(self, fields: dict[str, object]) -> None:
        unknown = sorted(set(fields) - set(LEDGER_WRITE_SLOTS))
        if unknown:
            raise TypeError(f"[ledger] 未知的结算账本槽位：{unknown}")
        for name, value in fields.items():
            setattr(self, name, value)

    def view(self) -> IterLedgerView:
        return IterLedgerView(
            agg=self._agg,
            chunks_n=int(self._chunks_n),
            total_steps=int(self._total_steps),
            kl_cum=self._kl_cum,
            ppo_sec=float(self._ppo_sec),
            ppo_cloud_sec=float(self._ppo_cloud_sec),
            rollout_sec=float(self._rollout_sec),
            halted=bool(self._halted_flag),
            dropped_games=self._dropped_games,
            load_sec=self._load_sec,
            tail_drain_sec=self._tail_drain_sec,
            waves_n=self._waves_n,
            eval_thread=self._host.eval_thread,
            node_rollout_sec=self._host.node_rollout_sec,
        )

    def log_report(self, it: int, t_rollout: float) -> None:
        report = self._host.report
        stream_meta = self._host.stream_meta
        ledger: dict[str, object] = {
            "_kl_cum": None,
            "_halted_flag": False,
            "_dropped_games": None,
            "_load_sec": None,
            "_tail_drain_sec": None,
            "_waves_n": None,
        }
        if stream_meta is not None:
            self._host.set_eval_thread(report.pop("_eval_thread", None))
            stream = cast("dict", report.pop("_stream"))
            ppo_sec = stream["ppo_sec"]
            ledger.update(
                {
                    "_rollout_sec": stream["rollout_sec"],
                    "_ppo_sec": ppo_sec,
                    "_ppo_cloud_sec": float(stream.get("ppo_sec") or 0.0) or ppo_sec,
                    "_total_steps": stream["steps"],
                    "_chunks_n": stream["chunks"],
                    "_agg": stream["agg"],
                    "_tail_drain_sec": stream.get("tail_drain_sec"),
                    "_kl_cum": stream.get("kl_cum"),
                    "_halted_flag": bool(stream.get("halted", False)),
                    "_dropped_games": stream.get("dropped_games"),
                    "_load_sec": stream.get("load_sec"),
                    "_waves_n": stream.get("waves"),
                }
            )
        elif self._host.node_rollout_sec is not None:
            ledger["_rollout_sec"] = float(self._host.node_rollout_sec)
        else:
            ledger["_rollout_sec"] = round(time.time() - t_rollout, 1)
        self.land(ledger)
        log(
            f"[run_rl] rollout it{it}: games={report.get('games', 0)} "
            f"winRate={report.get('winRate', 0.0)} "
            f"outcomes={json.dumps(report.get('outcomes') or {})} "
            f"samples={report.get('totalSamples', 0)} ticks={report.get('totalTicks', 0)}"
        )
        if "scoreStats" in report:
            ss = report["scoreStats"]
            log(
                f"[run_rl] score it{it}: mean={ss['mean']:.4f} std={ss['std']:.4f} "
                f"min={ss['min']:.4f} max={ss['max']:.4f}"
            )
        if "dimMeans" in report:
            log(f"[run_rl] dims it{it}: {json.dumps(report['dimMeans'])}")

    def record_rollout(self, it: int) -> None:
        view = self._host.ledger_view
        seen = None if view is None else view.rollout_ends
        if seen is not None and it in seen:
            return
        parts = self._host.payload_parts
        mem = (
            parts.manifests()
            if parts is not None and int(getattr(parts, "it", -1)) == int(it)
            else {}
        )
        traj_dir = self._host.traj_dir
        if traj_dir is not None:
            from trainer.zero_disk import write_iter_actuals

            write_iter_actuals(traj_dir, mem)
        self._host.ledger_apply(
            write_rollout_end(
                RolloutEndSpec(
                    jsonl_path=self._host.jsonl_path,
                    args=self._host.args,
                    it=it,
                    report=self._host.report,
                    rollout_sec=self._rollout_sec,
                    rotation=_rotation_event(self._host.args, it, self._host.rotate_seed),
                    volume_stage_stats=self._host.volume.volume_view().stage_stats,
                    greedy_quota_stats=self._host.volume.greedy_view().stats,
                )
            )
        )

    def record_iteration(self, it: int) -> None:
        volume = self._host.volume.volume_view()
        greedy = self._host.volume.greedy_view()
        self._host.ledger_apply(
            write_iteration(
                self._host.jsonl_path,
                self._host.args,
                it,
                self._host.report,
                {
                    "rollout_sec": self._rollout_sec,
                    "ppo_sec": self._ppo_sec,
                    "ppo_cloud_sec": self._ppo_cloud_sec,
                    "wire": self._host.wire,
                    "total_steps": self._total_steps,
                    "chunks_n": self._chunks_n,
                    "agg": self._agg,
                    "kl_cum": self._kl_cum,
                    "halted": self._halted_flag,
                    "dropped_games": self._dropped_games,
                    "waves": self._waves_n,
                    "load_sec": self._load_sec,
                    "tail_drain_sec": self._tail_drain_sec,
                    "eval_join_sec": self._host.eval_join_sec,
                    "transitions_target": volume.target,
                    "transitions_collected": volume.collected,
                    "collect_fallback": self._host.collect_fallback,
                    "transitions_capped": True if volume.capped else None,
                    "volume_alloc_rule": (
                        volume.stage_stats.get("rule") if volume.stage_stats else None
                    ),
                    "volume_stage_stats": volume.stage_stats,
                    "greedy_quota_stats": greedy.stats,
                    "sampling_samples": (greedy.stats or {})
                    .get("sampling_report", {})
                    .get("samples"),
                    "sampling_games": (greedy.stats or {}).get("sampling_report", {}).get("games"),
                    "rotation": _rotation_event(self._host.args, it, self._host.rotate_seed),
                },
            )
        )
