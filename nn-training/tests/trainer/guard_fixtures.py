from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

from trainer.loop_guards import TrainingGuards
from worker.loop_guards_gate import GuardGate
from worker.loop_guards_leg import GuardLeg
from worker.loop_guards_sweep import GuardSweep
from worker.loop_guards_trip import GuardTrip


class GuardHost(TrainingGuards):
    _jsonl_path: Path | None
    _traj_root: Path
    traj_dir: Path
    course_fp: str | None

    def __init__(self, traj: Path, **overrides: Any) -> None:
        self.args = SimpleNamespace(
            mode="per-tick",
            out="tmp/out.json",
            remote_hub_url="",
            remote_token="",
            course_path="curricula/test.jsonc",
            kl_break=0.6,
            kl_break_consec=3,
            ent_break=2.0,
            ent_break_consec=3,
            ent_break_max_winrate=0.5,
            stop_loss_at=1,
            stop_loss_delta=0.0,
            max_hours=0.0,
            keep_iters=0,
            remote_job_root="",
            kickstart_ref=True,
        )
        for key, value in overrides.items():
            setattr(self.args, key, value)
        self._jsonl_path = traj / "training_log.jsonl"
        self._traj_root = traj
        self.traj_dir = traj
        self.course_fp = None
        self._ledger = None
        self._cloud_halted = False
        self._leg_abort = False
        self._soft_remediate_count = 0
        self.train_sec_total = 0.0
        self.train_samples_total = 0.0
        self.stop_cause = ""
        self.stop_detail = ""
        self.tripped: str | None = None
        self.events: list[dict] = []
        self.halt_calls: list[str] = []
        self.gate_mode = "halt"
        self.agg: dict[str, Any] = {"kl": 0.0, "entropy": 1.0, "policy": 0.0, "value": 0.0}
        self.trip = GuardTrip(self)
        self.leg = GuardLeg(self)
        self.gate = GuardGate(self)
        self.sweep = GuardSweep(self)

    @property
    def jsonl_path(self) -> Any:
        return self._jsonl_path

    @property
    def traj_root(self) -> Path:
        return self._traj_root

    @property
    def report(self) -> dict:
        return {"winRate": 0.5}

    @property
    def soft_remediate_count(self) -> int:
        return self._soft_remediate_count

    def iter_ledger(self) -> SimpleNamespace:
        return SimpleNamespace(agg=self.agg)

    def ledger_apply(self, event: dict | None) -> None:
        if event:
            self.events.append(event)

    def record_trip(self, reason: str) -> None:
        self.tripped = reason

    def record_stop(self, cause: str, detail: str) -> None:
        self.stop_cause = cause
        self.stop_detail = detail

    def bump_soft_remediate(self) -> int:
        self._soft_remediate_count += 1
        return self._soft_remediate_count

    def gate_halt_mode(self) -> str:
        return self.gate_mode

    def sync_cloud_halt(self, it: int, verdict: str, readings: Any = None) -> None:
        self.halt_calls.append(verdict)
        if self.args.remote_hub_url and self.args.remote_token:
            self._sync_cloud_halt(it, verdict, readings)

    def is_soft_verdict(self, verdict: str, readings: Any) -> bool:
        return self._is_soft_verdict(verdict, readings)

    def abort_leg(self) -> None:
        self._leg_abort = True

    def burn_view(self):
        return self.leg.burn_view()

    def _eval_on_round(self, it: int) -> bool:
        return True
