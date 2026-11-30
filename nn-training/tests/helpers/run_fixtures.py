"""Shared deterministic run-job publishing fixtures."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

from common.protocol import (
    TS_CODE_NAME,
    RetryableError,
    encode_opt_tar,
    encode_weights_json,
    normalize_manifest,
    unpack_payload,
)
from remote.artifacts import sha256_bytes
from remote.hub_publish import PublishSpec, publish_job
from remote.job_spec import RunJobSpec
from worker.iter_job import build_iter_spec
from worker.plan import PlanSpec, build_plan, dump_plan


def run_args(**over: object) -> SimpleNamespace:
    """Minimal args for rollout command construction and segment-length parsing."""
    base: dict = {
        "curriculum_stages": "",
        "curriculum_start": 4,
        "curriculum_every": 8,
        "curriculum_grow": 4,
        "seeds_per_stage": 2,
        "rotate_stages": 2,
        "stages": "0-3",
        "seed_rotate": 0,
        "seeds": "1-2",
        "total_stages": 4,
        "max_ticks": 700,
        "difficulty": "hard",
        "goal_rollout": False,
        "intent_rollout": False,
        "dodge": "",
        "course_obj": None,
        "course_frozen_bytes": None,
        "course_path": "",
        "run_iters": 0,
    }
    base.update(over)
    return SimpleNamespace(**base)


def publish_run(tmp_path: Path, *, n: int = 3, it: int = 1, **over: object) -> tuple[dict, bytes]:
    """Publish a run job with its plan, returning the manifest and original plan bytes."""
    tmp_path.mkdir(parents=True, exist_ok=True)
    args = run_args()
    plan = build_plan(
        PlanSpec(
            args=args,
            it=it,
            iters_total=it + n,
            rotate_seed=99,
            max_iters=n - 1,
            log=lambda _m: None,
        )
    )
    plan_bytes = dump_plan(plan)
    w = tmp_path / "init_weights.json"
    w.write_text('{"format":"nn-weights-json","params":{}}', encoding="utf-8")
    ts = tmp_path / TS_CODE_NAME
    ts.write_bytes(b"PK\x03\x04" + b"ts-bytes" * 10)
    spec = build_iter_spec(args, [(0, 1)], wver="w" * 64, node_label="run")
    kw: dict = dict(
        job_root=tmp_path / "jobs",
        jsonl_path=tmp_path / "run.jsonl",
        run_id="r",
        it=it,
        traj_dir=tmp_path / "traj",
        shard_dirs=[],
        commit="c" * 40,
        code_sha256="z" * 64,
        course='{"reward":{"formula":"score"}}',
        course_fp="f" * 64,
        corpus_fp="",
        reward_formula="score",
        formula_hash="h" * 40,
        metrics_version=1,
        gamma=0.995,
        lam=0.95,
        mode="per-tick",
        epochs=1,
        mb=512,
        lr=3e-4,
        init_weights_path=str(w),
        kind="run",
        rollout_spec=spec,
        ts_code_sha256="t" * 64,
        ts_code_zip_path=ts,
        plan_bytes=plan_bytes,
    )
    kw.update(over)
    (tmp_path / "run.jsonl").write_text("", encoding="utf-8")
    m = publish_job(PublishSpec(**kw), log=lambda _m: None)
    return m, plan_bytes


def quiet(_msg: str) -> None:
    """Discard run-loop logs unless a failing assertion needs them."""


def run_loop_args(**over: object) -> SimpleNamespace:
    """Minimal args for deterministic run-loop plans and rollout commands."""
    base: dict = {
        "curriculum_stages": "",
        "curriculum_start": 4,
        "curriculum_every": 8,
        "curriculum_grow": 4,
        "seeds_per_stage": 2,
        "rotate_stages": 2,
        "stages": "0-3",
        "seed_rotate": 0,
        "seeds": "1-2",
        "total_stages": 4,
        "max_ticks": 700,
        "difficulty": "hard",
        "goal_rollout": False,
        "intent_rollout": False,
        "dodge": "",
        "course_obj": None,
        "course_frozen_bytes": None,
    }
    base.update(over)
    return SimpleNamespace(**base)


def run_manifest(it: int = 1) -> dict:
    """Minimal valid kind=run manifest, including run-only fields."""
    return normalize_manifest(
        {
            "proto": 1,
            "kind": "run",
            "runId": "run-runloop",
            "it": int(it),
            "job_id": "j" * 16,
            "commit": "c" * 40,
            "code_sha256": "z" * 64,
            "course": "// course jsonc\n{}",
            "course_fp": "f" * 64,
            "reward_formula": "score",
            "formula_hash": "h" * 40,
            "metrics_version": 1,
            "gamma": 0.995,
            "lam": 0.95,
            "mode": "per-tick",
            "seed": "s" * 64,
            "epochs": 1,
            "mb": 8,
            "lr": 3e-4,
            "init_weights_fp": "w" * 64,
            "data_fp": "d" * 64,
            "payload_sha256": "p" * 64,
            "ts_code_sha256": "t" * 64,
            "rollout": {
                "argv": [["tools/sim/export-rl-rollout.ts", "--out", "w0"]],
                "wver": "w" * 64,
                "workers": 1,
                "game_timeout_sec": 0.0,
                "bun": "bun",
            },
            "plan_sha256": "q" * 64,
        }
    )


def rollout_report(games: int = 4, win: float = 0.5) -> dict:
    """One deterministic rollout report with console-visible aggregates."""
    return {
        "games": games,
        "shards": games,
        "winRate": win,
        "totalSamples": games * 10,
        "totalTicks": games * 100,
        "elapsedSec": 1.5,
        "outcomes": {"win": int(games * win), "loss": games - int(games * win)},
        "dimMeans": {"progress": 0.4, "accuracy": 0.12, "loot": 0.3},
        "scoreStats": {"mean": 0.87, "std": 0.05},
    }


def iter_shaped_result(
    m: dict, *, weights: bytes, opt: bytes, win: float, marker: str = ""
) -> dict:
    """Build a result accepted by the real worker protocol validator."""
    return {
        "job_id": m["job_id"],
        "data_fp": m["data_fp"],
        "init_weights_fp": m["init_weights_fp"],
        "weights_json": encode_weights_json(weights),
        "opt_tar_b64": encode_opt_tar(opt),
        "agg": {
            "policy": 0.1,
            "value": 0.2,
            "entropy": 0.3,
            "kl": 0.01,
            "mean_ret": float(win),
            "steps": 100,
            "chunks": 2,
        },
        "report": rollout_report(win=win),
        "commit_echo": m["commit"],
        "ppo_sec": 1.25,
        "wire": {"rollout_sec": 0.75, "rollout_bytes": 0, "marker": marker},
    }


class FakeRunJob:
    """Run-job double that verifies the payload's actual init-weight bytes."""

    def __init__(self, tmp_path: Path, *, fail_at: int | None = None) -> None:
        self.tmp = tmp_path
        self.fail_at = fail_at
        self.calls: list[dict] = []

    def __call__(self, spec: RunJobSpec) -> dict:
        m = normalize_manifest(spec.job["manifest"])
        payload = spec.preloaded
        assert isinstance(payload, dict)
        raw = payload["payload_zip"]
        assert isinstance(raw, bytes)
        zip_path = self.tmp / f"payload-{len(self.calls)}.tar.xz"
        zip_path.write_bytes(raw)
        dest = self.tmp / f"unpack-{len(self.calls)}"
        dest.mkdir(parents=True, exist_ok=True)
        unpack_payload(zip_path, dest)
        init = (dest / "init_weights.json").read_bytes()
        assert sha256_bytes(init) == m["init_weights_fp"], "payload 的 init 权重与清单不符"
        if self.fail_at is not None and int(m["it"]) == self.fail_at:
            self.calls.append({"manifest": m, "init": init, "weights": b""})
            raise RetryableError(f"fake: it{m['it']} 单局超时（模拟瞬时失败）")
        weights = json.dumps({"it": m["it"], "w": len(self.calls)}).encode("utf-8")
        self.calls.append({"manifest": m, "init": init, "weights": weights})
        return iter_shaped_result(
            m, weights=weights, opt=f"opt-{m['it']}".encode(), win=0.5 + 0.01 * int(m["it"])
        )


ANCHOR_IN = b'{"anchor":true}'
ANCHOR_OUT = b'{"it":1,"w":0}'


def prepare_run(tmp_path: Path, *, iters: int = 4, start_it: int = 1):
    """Build a run handoff whose manifest iteration follows plan.start_it by one."""
    plan = build_plan(
        PlanSpec(
            args=run_loop_args(),
            it=start_it,
            iters_total=iters - 1 + start_it,
            rotate_seed=4242,
            log=quiet,
        )
    )
    m = run_manifest(it=start_it + 1)
    m["plan_sha256"] = sha256_bytes(dump_plan(plan))
    m = normalize_manifest(m)
    job_dir = tmp_path / "job"
    job_dir.mkdir(parents=True, exist_ok=True)
    (job_dir / "init_weights.json").write_bytes(ANCHOR_IN)
    (job_dir / "plan.json").write_bytes(dump_plan(plan))
    first = iter_shaped_result(m, weights=ANCHOR_OUT, opt=b"opt-anchor", win=0.4, marker="anchor")
    return plan, m, job_dir, first
