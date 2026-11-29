"""Shared iter-rollout subprocess, spec, and archive fixtures."""

from __future__ import annotations

import sys
from pathlib import Path

from common.protocol import INIT_WEIGHTS_NAME, TS_CODE_NAME, validate_rollout_spec
from remote.hub_publish import PublishSpec, publish_job

STUB_HANG = """\
import time
time.sleep(3600)
"""

# The first attempt leaves a partial shard and exits nonzero; the marker drives retry recovery.
STUB_FLAKY = """\
import json, sys
from pathlib import Path
a = sys.argv[1:]
def val(flag):
    return a[a.index(flag) + 1] if flag in a else ""
out = Path(val("--out"))
out.mkdir(parents=True, exist_ok=True)
stage, seed, wver = int(val("--stages")), int(val("--seeds")), val("--wver")
d = out / f"rl_s{stage}_seed{seed}"
d.mkdir(parents=True, exist_ok=True)
marker = Path(r"@MARKER@")
if not marker.exists():
    # A manifest without obs.npy is discoverable as a partial shard and must be cleaned on retry.
    (d / "manifest.json").write_text(json.dumps({"stage": stage, "seed": seed, "wver": wver, "half": True}))
    marker.write_text("1")
    sys.exit(3)
(d / "obs.npy").write_bytes(b"OBS")
(d / "manifest.json").write_text(json.dumps({"stage": stage, "seed": seed, "wver": wver, "half": False}))
(out / "_rl_report.json").write_text(json.dumps({
    "games": 1, "winRate": 1.0, "outcomes": {"stage_clear": 1},
    "totalSamples": 2, "totalTicks": 20, "scoreList": [1.0], "dimLists": {"kills": [1.0]},
}))
"""


def _argv(stage: int, seed: int, out: str, wver: str = "W" * 64) -> list[str]:
    return [
        "tools/sim/export-rl-rollout.ts",
        "--weights",
        INIT_WEIGHTS_NAME,
        "--out",
        out,
        "--stages",
        str(stage),
        "--seeds",
        str(seed),
        "--max-ticks",
        "12000",
        "--difficulty",
        "hard",
        "--wver",
        wver,
        "--node-label",
        "node",
    ]


def iter_spec(games: list[tuple[int, int]], **over) -> dict:
    s = {
        "argv": [_argv(st, sd, f"w{i}") for i, (st, sd) in enumerate(games)],
        "wver": "W" * 64,
        "workers": 2,
        "game_timeout_sec": 0.0,
        "bun": "bun",
    }
    s.update(over)
    return s


def publish_iter(
    tmp_path: Path,
    *,
    games=((3, 7),),
    slim: bool = False,
    init_weights_path: str | None = None,
    with_ckpt: bool = False,
) -> tuple[dict, Path]:
    """Publish one iter job, optionally with a previous optimizer blob."""
    w = tmp_path / "init_weights.json"
    w.write_text('{"format":"nn-weights-json","params":{}}', encoding="utf-8")
    jsonl = tmp_path / "run.jsonl"
    jsonl.write_text("", encoding="utf-8")
    ts = tmp_path / TS_CODE_NAME
    ts.write_bytes(b"PK\x03\x04" + b"ts-bytes" * 10)
    spec = validate_rollout_spec(iter_spec(list(games)))
    ckpt = tmp_path / "it1" / "ppo_ckpt_remote"
    if with_ckpt:
        ckpt.mkdir(parents=True)
        (ckpt / "opt.pt").write_bytes(b"adam-state")
    m = publish_job(
        PublishSpec(
            job_root=tmp_path / "jobs",
            jsonl_path=jsonl,
            run_id="r",
            it=1,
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
            init_weights_path=str(w) if init_weights_path is None else init_weights_path,
            ckpt_remote_dir=str(ckpt) if with_ckpt else None,
            kind="iter",
            rollout_spec=spec,
            ts_code_sha256="t" * 64,
            ts_code_zip_path=ts,
            slim=slim,
        ),
        log=lambda _m: None,
    )
    return m, w


def one_game_spec(script: Path, **over) -> dict:
    """One fake-bun game, using this interpreter and a startup-tolerant timeout."""
    argv = [[str(script), "--out", "w0", "--stages", "0", "--seeds", "0", "--wver", "W" * 64]]
    spec = {
        "argv": argv,
        "wver": "W" * 64,
        "workers": 1,
        "game_timeout_sec": 3.0,
        "bun": sys.executable,
    }
    spec.update(over)
    return spec


def ts_zip(files: dict[str, str]) -> bytes:
    import io
    import zipfile

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, content in files.items():
            zf.writestr(name, content)
    return buf.getvalue()
