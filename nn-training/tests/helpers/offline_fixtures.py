"""离线产物 / 任务包 / 整段运行的共用夹具（跨测试模块只此一份）。

四种形状各对应一条生产写盘规则，定义逐字取自原来的测试模块：

  * `make_artifacts` —— 补传/交付看的产物目录（manifest + it-NNN/ + metrics.jsonl）；
  * `pack_bundle` —— 任务包（索引 + code.zip [+ ts_code.zip] [+ plan.json] [+ manifest.json]）；
  * `make_local_artifacts` —— 「本机优先」判定的三件齐全产物目录（state + plan + manifest + 代码树）；
  * `run_offline_plan` / `warm_code_cache` —— 整段运行与内容寻址代码缓存的预热。

`CODE_A` / `CODE_B` / `TS_A` / `TS_B` 是两份**可过导入哨兵**的最小代码树：代码/TS 跟着产物
走的那组判据靠「两份内容不同的合法候选」区分「用了谁」。
"""

from __future__ import annotations

import hashlib
import io
import json
import zipfile
from pathlib import Path

from remote import offline_boot
from remote.plan_handoff import RunSetup
from remote.run_loop import run_plan_job
from tests.helpers.run_fixtures import FakeRunJob, prepare_run, quiet

#: 补传/交付用例共用的 run id（产物目录名与账本键都按它生成）。
RUN = "run-offline-1"


def sha(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def zip_bytes(name: str, text: str) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr(name, text)
    return buf.getvalue()


def mini_code(value: str, *, shard_has_metrics: bool = True) -> bytes:
    """一个**能过导入哨兵**的最小代码树（三个哨兵模块都在、且互相自洽）。

    为什么不能再用「单个 `remote/_marker.py`」当候选（B3 之后）：候选要先过导入哨兵，缺
    `common.shard` 会被判「代码树内部不自洽」而换下一个 —— 那正是要钉的行为，不是要绕开的。
    `shard_has_metrics=False` = **混血树**（np_core 已经 import 那个名字 / shard 还没定义它）。
    """
    files = {
        "common/shard.py": 'METRICS_NAME = "m"\n' if shard_has_metrics else "OTHER = 1\n",
        "worker/ppo/np_core.py": "from common.shard import METRICS_NAME\n",
        "remote/run_loop.py": "MARKER = 'run_loop'\n",
        "remote/_marker.py": f"VALUE = {value!r}\n",
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, text in files.items():
            z.writestr(name, text)
    return buf.getvalue()


CODE_A = mini_code("A")
CODE_B = mini_code("B")
TS_A = zip_bytes("tools/sim/export-eval-game.ts", "// A\n")
TS_B = zip_bytes("tools/sim/export-eval-game.ts", "// B\n")

PACK_INDEX = {
    "magic": "battle2-task-bundle",
    "proto": 1,
    "run_id": "run-pack",
    "it": 1,
    "end_it": 9,
    "created_at": "2026-09-24 10:00:00",
    "commit": "c" * 40,
    "plan_sha256": "p" * 64,
}


def pack_bundle(
    path: Path,
    *,
    code: bytes | None = CODE_A,
    ts: bytes | None = TS_A,
    index: dict | None = None,
    plan: dict | None = None,
    manifest: dict | None = None,
) -> Path:
    """一个够用的任务包（索引 + code.zip [+ ts_code.zip] [+ plan.json] [+ manifest.json]）。

    `plan` 只在「包是不是本机进度的加长段」那组用例里给（`pack_extends_local` 读它）：
    缺 `plan.json` 的包 ⇒ 判定为「不收包」= 本机优先，这是**刻意保留的保守默认**。
    `manifest` 只在「这批产物是哪门课的」那组用例里给（`course_fp` 是课程身份）。
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w") as z:
        z.writestr(offline_boot.BUNDLE_INDEX, json.dumps({**PACK_INDEX, **(index or {})}))
        if code is not None:  # `code=None` = 包缺代码（老包 / 只带计划的那类）
            z.writestr(offline_boot.CODE_NAME, code)
        if ts is not None:
            z.writestr(offline_boot.TS_CODE_NAME, ts)
        if plan is not None:
            z.writestr(offline_boot.PLAN_NAME, json.dumps(plan))
        if manifest is not None:
            z.writestr(offline_boot.MANIFEST_NAME, json.dumps(manifest))
    return path


def make_local_artifacts(
    dest: Path,
    *,
    last_it: int = 3,
    start_it: int = 1,
    end_it: int = 9,
    code: bytes = CODE_A,
    ts: bytes = TS_A,
    run_id: str = "run-local",
    plan_sha256: str = "l" * 64,
    course_fp: str = "",
    course_name: str = "",
    with_plan: bool = True,
    with_manifest: bool = True,
) -> Path:
    """一个**三件齐全**的产物目录（缺件用 `with_*` 造半截目录）。

    `course_fp` = manifest 的课程指纹（老产物根判「这批产物是哪门课的」就靠它）；
    `course_name` = 写 `.course-name` 标记（2026-11-22 之后开段才有的正身）。
    """
    dest.mkdir(parents=True, exist_ok=True)
    (dest / offline_boot.STATE_NAME).write_text(
        json.dumps(
            {"run_id": run_id, "plan_sha256": plan_sha256, "state": "running", "last_it": last_it}
        ),
        encoding="utf-8",
    )
    if with_plan:
        (dest / offline_boot.PLAN_NAME).write_text(
            json.dumps({"start_it": start_it, "end_it": end_it}), encoding="utf-8"
        )
    if with_manifest:
        (dest / offline_boot.MANIFEST_NAME).write_text(
            json.dumps(
                {
                    "code_sha256": sha(code),
                    "ts_code_sha256": sha(ts),
                    **({"course_fp": course_fp} if course_fp else {}),
                }
            ),
            encoding="utf-8",
        )
    if course_name:
        (dest / offline_boot.LOCAL_COURSE_NAME).write_text(course_name + "\n", encoding="utf-8")
    (dest / offline_boot.CODE_NAME).write_bytes(code)
    (dest / offline_boot.TS_CODE_NAME).write_bytes(ts)
    with zipfile.ZipFile(io.BytesIO(ts)) as z:
        z.extractall(dest / offline_boot.TS_TREE_NAME)
    return dest


def local_root(tmp_path: Path) -> Path:
    """本段**产物根**（★ 2026-10-14）：产物已默认落**节点本地盘**，所以用例一律把它**显式**钉在这里。

    为什么不省这一步：缺省值是真 `/tmp/battle2-offline/<课>` —— 那是跨用例共享的位置，
    前一个用例的产物会让后一个用例的 `local_artifacts()` 意外命中（分支听天由命）。
    """
    return tmp_path / "local"


def make_artifacts(root: Path, *, run_id: str = RUN, iters: tuple[int, ...] = (1, 2, 3)) -> Path:
    """手搓一个产物目录（形状与 `ArtifactStore` 同规：manifest + it-NNN/ + metrics.jsonl）。"""
    root.mkdir(parents=True, exist_ok=True)
    (root / "manifest.json").write_text(
        json.dumps(
            {
                "runId": run_id,
                "plan_sha256": "p" * 64,
                "course_fp": "c" * 64,
                "commit": "d" * 40,
            }
        ),
        encoding="utf-8",
    )
    rows = []
    for it in iters:
        d = root / f"it-{it:03d}"
        d.mkdir(parents=True, exist_ok=True)
        (d / "weights.json").write_bytes(json.dumps({"it": it, "w": it * 1.5}).encode("utf-8"))
        (d / "opt.tar").write_bytes(b"opt-%d" % it)
        rows.append(json.dumps({"it": it, "wall_sec": 1.0, "agg": {"kl": 0.01}}))
    (root / "metrics.jsonl").write_text("\n".join(rows) + "\n", encoding="utf-8")
    return root


def run_offline_plan(
    tmp_path: Path,
    *,
    iters: int = 4,
    start_it: int = 1,
    max_iters: int = 0,
    budget_sec: float = 0.0,
):
    """跑一段离线计划（真 `run_plan_job` + 注入的 run_job 替身），返回全部句柄。"""
    plan, m, job_dir, first = prepare_run(tmp_path, iters=iters, start_it=start_it)
    fake = FakeRunJob(tmp_path)
    result = run_plan_job(
        RunSetup(
            manifest=m,
            job_dir=job_dir,
            work_dir=tmp_path / "work",
            plan=plan,
            plan_sha256=m["plan_sha256"],
            artifacts_dir=tmp_path / "art",
            run_job_fn=fake,
            max_iters=max_iters,
            budget_sec=budget_sec,
            log=quiet,
        ),
        first,
    )
    return plan, m, fake, result, tmp_path / "art"


def warm_code_cache(tmp_path: Path) -> Path:
    """预热内容寻址代码缓存（`code_cache/<manifest.code_sha256>/`）。

    standalone 入口要求「代码可用」——要么产物里有 code.zip（全离线任务包），要么缓存已命中
    （同一台机器上先跑过一段）。这些用例只关心段/续跑语义，给它暖缓存即可（manifest 的
    code_sha256 是 `"z"*64`）。
    """
    root = tmp_path / "code_cache"
    (root / ("z" * 64)).mkdir(parents=True, exist_ok=True)
    return root
