"""Shared iter-rollout subprocess, spec, and archive fixtures."""

from __future__ import annotations

import sys
from pathlib import Path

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
