"""remote/temp_submit.py — **临时训练 job 提交 CLI**（plan/temp-training-jobs.plan.md §4.2）。

一条命令把 `nn-training/**/*.py` + argv + 输入目录提交到 hub 的磁盘作业根（`<job_root>/<jid>/`），
可选 `--follow` 等结果并归档产物。本机 10 分钟闸不在这里——那在启动器
（`dashboard/src/launch/cli.ts`，见计划 §4.5）；本模块只做「提交 + 可选跟到底」。

用法：
```
python -m remote.temp_submit \
  --hub-root <traj>/remote-jobs --hub-jsonl <traj>/training_log.jsonl \
  --script probes/p1c_v2_goal_action.py \
  --argv --limit 2 --fold-limit 1 --epochs 1 --modes flat --device auto \
  --input tmp/goal-corpus-v2 \
  --artifact 'tmp/p1c-*/report.json' --artifact 'tmp/p1c-*/report.md' \
  [--timeout 1800] [--seed 20261206] [--follow] [--restore-inplace]
```

路径基准：`--script` / `--input` / `--artifact` 一律相对**仓库根**（`battle2/`，
即 `nn-training/` 的上一级）；节点上对应 `<run_root>` 下的同相对路径。

本地记录与归档（`nn-training/tmp/` 下）：
* `tmp/temp-jobs/<jid>.json` —— 每任务一份提交记录（并发追加互不干扰）；
* `tmp/temp-jobs/<jid>/{submit.json,result.json,log.txt,artifacts/…}` —— 跟随结果；
  产物默认归档在 `artifacts/`，只有 `--restore-inplace` 才写回仓库原相对路径（仅 `tmp/**`）。
"""

from __future__ import annotations

import base64
import gzip
import hashlib
import io
import json
import os
import tarfile
import time
from pathlib import Path

from common.cli import house_parser, run_main
from common.errors import ProtocolError
from common.logutil import tag_logger
from common.manifest import KIND_SCRIPT, _script_rel_path, normalize_manifest
from common.paths import REPO_ROOT
from remote.hub_client import pack_code_zip
from remote.hub_publish import publish_script_job
from remote.publish_spec import ScriptPublishSpec

NN_ROOT = REPO_ROOT / "nn-training"
TEMP_JOBS_DIR = NN_ROOT / "tmp" / "temp-jobs"
DEFAULT_SEED = "20261207"

_log = tag_logger("temp", lambda: time)


# ------------------------------------------------------------------ 打包


def pack_inputs(
    items: list[tuple[str, str]],
    *,
    repo_root: Path = REPO_ROOT,
) -> tuple[bytes, list[dict]]:
    """确定性打 `inputs.tar.gz`：成员按 arcname 排序、mtime=0、uid/gid=0、mode 归一。

    `items` = [(src, mount)]，src 相对仓库根（`repo_root`，缺省=生产常量，单测可注入）。
    arcname = `<mount>/<src 内相对路径>`。返回 `(tar.gz 字节, manifest.inputs 声明)`。
    """
    records: list[tuple[str, bytes]] = []  # (arcname, 内容)；目录以 "" 内容占位
    dirs: set[str] = set()
    for src, mount in items:
        base = repo_root / src
        if not base.exists():
            raise SystemExit(f"--input 源不存在（相对仓库根）: {src}")
        if base.is_file():
            records.append((f"{mount}/{base.name}", base.read_bytes()))
            dirs.add(mount)
        else:
            for f in sorted(base.rglob("*")):
                rel = f.relative_to(base).as_posix()
                arc = f"{mount}/{rel}"
                if f.is_dir():
                    dirs.add(arc)
                elif f.is_file():
                    records.append((arc, f.read_bytes()))
                    parts = arc.split("/")
                    for k in range(1, len(parts)):  # mount 自身 + 逐层父目录
                        dirs.add("/".join(parts[:k]))
    buf = io.BytesIO()
    with (
        gzip.GzipFile(fileobj=buf, mode="wb", mtime=0, compresslevel=6) as gz,
        tarfile.open(fileobj=gz, mode="w") as tf,
    ):
        for d in sorted(dirs):
            ti = tarfile.TarInfo(d.rstrip("/"))
            ti.type = tarfile.DIRTYPE
            ti.mtime = 0
            ti.uid = ti.gid = 0
            ti.uname = ti.gname = ""
            ti.mode = 0o755
            tf.addfile(ti)
        for arc, data in sorted(records, key=lambda kv: kv[0]):
            ti = tarfile.TarInfo(arc)
            ti.size = len(data)
            ti.mtime = 0
            ti.uid = ti.gid = 0
            ti.uname = ti.gname = ""
            ti.mode = 0o644
            tf.addfile(ti, io.BytesIO(data))
    raw = buf.getvalue()
    sha = hashlib.sha256(raw).hexdigest()
    entries = [{"src": src, "sha256": sha, "bytes": len(raw), "mount": mount}
               for src, mount in items]
    return raw, entries


# ------------------------------------------------------------------ 提交


def build_manifest(args, inputs: list[dict], code_sha: str) -> dict:
    seed = str(args.seed or DEFAULT_SEED)
    argv = list(args.argv or [])
    # jid 先在此算好：契约要求 job_id/runId 必填，而本地记录与 `tmp/temp-jobs/<jid>.json`
    # 都需要它；发布端会用同一函数复算（同参数 ⇒ 同 jid）。
    from remote.hub_publish import script_job_id

    jid = script_job_id(
        args.script, argv, [str(i.get("sha256") or "") for i in inputs], code_sha, seed
    )
    m = {
        "proto": 1,
        "kind": KIND_SCRIPT,
        "job_id": jid,
        "runId": f"temp-{jid}",
        "it": 0,
        "commit": "dirty",  # 提交端不读 git（pack_code_zip 的 code_meta 也不再记 dirty 字段）
        "code_sha256": code_sha,
        "payload_sha256": "0" * 64,  # 发布端覆盖
        "seed": seed,
        "script": args.script,
        "argv": argv,
        "inputs": inputs,
        "artifacts": list(args.artifact or []),
        "timeout_sec": int(args.timeout or 1800),
    }
    return normalize_manifest(m)


def _archive_artifacts(
    jid: str,
    result: dict,
    restore_inplace: bool,
    *,
    root: Path = TEMP_JOBS_DIR,
    nn_root: Path = NN_ROOT,
) -> list[str]:
    """把内联 zip 解到 `<root>/<jid>/artifacts/`；`--restore-inplace` 才写回仓库原路径。

    根目录以参数给出（缺省=生产常量）：单测传临时目录即可，不必改模块状态。
    """
    b64 = str(result.get("artifacts_zip_b64") or "")
    out_dir = root / jid
    dests: list[str] = []
    if not b64:
        return dests
    import zipfile

    with zipfile.ZipFile(io.BytesIO(base64.b64decode(b64))) as zf:
        for name in zf.namelist():
            if name.startswith("/") or ".." in Path(name).parts:
                continue
            target = (nn_root / name) if restore_inplace else (out_dir / "artifacts" / name)
            if restore_inplace and not name.startswith("tmp/"):
                continue  # 仅允许 tmp/**（计划 §4.4）
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(zf.read(name))
            dests.append(str(target))
    return dests


def _exit_code_of(result: dict) -> int:
    """远端退出码 → 本地 CLI 退出码（Windows 不直接透传负数，计划 §3.3）。"""
    code = int(result.get("exit_code") or 0)
    if result.get("timeout"):
        return 124
    if code < 0:
        return 137
    if code == 0:
        return 0
    return min(code, 255)


def _follow(jid: str, job_root: Path, *, timeout_sec: int, log=print) -> dict:
    """轮询 job 目录直到 `result/result.json` 或 `fail.json`；返回 result dict。"""
    jd = job_root / jid
    deadline = time.time() + max(timeout_sec + 600, 1800)
    t0 = time.time()
    last_beat = t0
    while True:
        rj = jd / "result" / "result.json"
        if rj.exists():
            return json.loads(rj.read_text(encoding="utf-8"))
        fj = jd / "fail.json"
        if fj.exists():
            body = json.loads(fj.read_text(encoding="utf-8"))
            raise SystemExit(f"job {jid} 失败: {body}")
        if time.time() > deadline:
            raise SystemExit(f"job {jid}: 等待超时（{timeout_sec}s + 缓冲）")
        if time.time() - last_beat >= 60:
            last_beat = time.time()
            log(f"job {jid}: 已等待 {int(time.time() - t0)}s …")
        time.sleep(2.0)


def main(argv: list[str] | None = None) -> int:
    ap = house_parser("提交一次性脚本 job 到 hub", prog="remote.temp_submit")
    ap.add_argument("--hub-root", default=os.environ.get("NN_HUB_ROOT", ""),
                    help="hub 的 job 根目录（或环境变量 NN_HUB_ROOT）")
    ap.add_argument("--hub-jsonl", default=os.environ.get("NN_HUB_JSONL", ""),
                    help="hub 的 training_log.jsonl（或环境变量 NN_HUB_JSONL）")
    ap.add_argument("--script", required=True, help="相对 nn-training 的脚本路径")
    ap.add_argument("--argv", nargs="*", default=[], help="脚本参数")
    ap.add_argument("--input", action="append", default=[],
                    help="输入目录（相对仓库根；可 src:mount 指定挂载点），可重复")
    ap.add_argument("--artifact", action="append", default=[],
                    help="产物 glob（相对 run_root），可重复")
    ap.add_argument("--timeout", type=int, default=1800, help="执行超时秒（1..3600）")
    ap.add_argument("--seed", default="", help="复现种子（缺省 20261207）")
    ap.add_argument("--follow", action="store_true", help="跟到结果并归档产物")
    ap.add_argument("--rerun", action="store_true",
                    help="同参数重跑：清 result/fail.json 并补一条 job_pending（缺省只覆盖物料）")
    ap.add_argument("--restore-inplace", action="store_true",
                    help="产物写回仓库原相对路径（仅 tmp/**；默认只归档）")
    # `--argv` 之后的旗标式参数（如 `--tag a`）由 argparse 留给 unknown——原样并入脚本参数。
    args, extra = ap.parse_known_args(argv)
    if extra:
        args.argv = list(args.argv or []) + extra

    if not args.hub_root or not args.hub_jsonl:
        raise SystemExit("需要 --hub-root 与 --hub-jsonl（或 NN_HUB_ROOT / NN_HUB_JSONL）")

    items = []
    try:
        for raw in args.input:
            src, _, mount = raw.partition(":")
            _script_rel_path(src, "--input")
            items.append((src, mount or src))
        for pat in args.artifact:
            _script_rel_path(pat, "--artifact")
        _script_rel_path(args.script, "--script")
    except ProtocolError as e:
        raise SystemExit(str(e)) from None

    tar_gz, inputs = pack_inputs(items)

    TEMP_JOBS_DIR.mkdir(parents=True, exist_ok=True)
    code_zip_path = TEMP_JOBS_DIR / "_pack_code.zip"
    code_sha = pack_code_zip(NN_ROOT, code_zip_path)
    code_zip = code_zip_path.read_bytes()

    manifest = build_manifest(args, inputs, code_sha)
    pub = publish_script_job(
        ScriptPublishSpec(
            job_root=Path(args.hub_root),
            jsonl_path=Path(args.hub_jsonl),
            manifest=manifest,
            code_zip=code_zip,
            inputs_tar_gz=tar_gz,
        ),
        rerun=bool(args.rerun),
    )
    jid = pub["jid"]
    rec_dir = TEMP_JOBS_DIR / jid
    rec_dir.mkdir(parents=True, exist_ok=True)
    (rec_dir / "submit.json").write_text(
        json.dumps(pub["manifest"], ensure_ascii=False, indent=2), encoding="utf-8"
    )
    (TEMP_JOBS_DIR / f"{jid}.json").write_text(
        json.dumps({"jid": jid, "ts": time.time(), "hub_root": str(args.hub_root),
                    "hub_jsonl": str(args.hub_jsonl), "script": args.script,
                    "argv": list(args.argv or []), "timeout_sec": args.timeout},
                   ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    _log(f"published jid={jid} script={args.script} inputs={len(inputs)}")

    if not pub.get("enqueued"):
        # 静默空转是最坏的一种失败：同参数同 jid、净态已完成 ⇒ 这一轮**不会跑**，而
        # `--follow` 立刻能读到上一轮那份 result.json。把这句话说出来，别让人以为跑了。
        _log(
            f"jid={jid} 净态已是 {pub.get('net_state')}——物料已覆盖，但**这一轮不会重跑**；"
            f"要重跑同一命令请加 --rerun"
        )

    if not args.follow:
        return 0
    result = _follow(jid, Path(args.hub_root), timeout_sec=args.timeout)
    (rec_dir / "result.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    tail = str(result.get("log", {}).get("tail") or "")
    (rec_dir / "log.txt").write_text(tail, encoding="utf-8")
    dests = _archive_artifacts(jid, result, args.restore_inplace)
    _log(
        f"jid={jid} exit={result.get('exit_code')} timeout={result.get('timeout')} "
        f"duration={result.get('duration_sec')}s 产物={len(result.get('artifacts') or [])} "
        f"→ {len(dests)} 个文件"
    )
    return _exit_code_of(result)


if __name__ == "__main__":
    run_main(lambda: main())
