"""Shared deterministic run-job publishing fixtures."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

from common.protocol import TS_CODE_NAME
from remote.hub_publish import PublishSpec, publish_job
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
