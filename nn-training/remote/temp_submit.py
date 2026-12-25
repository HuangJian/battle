"""remote/temp_submit.py — **临时训练 job 提交 CLI**（plan/temp-training-jobs.plan.md §4.2）。

一条命令把 `nn-training/**/*.py` + argv + 输入目录提交到 hub 的磁盘作业根（`<job_root>/<jid>/`），
可选 `--follow` 等结果并归档产物。本机 10 分钟闸不在这里——那在启动器
（`dashboard/src/launch/cli.ts`，见计划 §4.5）；本模块只做「提交 + 可选跟到底」。

用法（hub 路径缺省 = `tmp/_temp-jobs/{remote-jobs,training_log.jsonl}`）：
```
python -m remote.temp_submit \
  --script probes/p1c_v2_goal_action.py \
  --input tmp/goal-corpus-v2 \
  --artifact 'tmp/p1c-*/report.json' --artifact 'tmp/p1c-*/report.md' \
  [--hub-root <traj>/remote-jobs --hub-jsonl <traj>/training_log.jsonl] \
  [--timeout 1800] [--seed 20261206] [--follow] [--restore-inplace] \
  --argv --limit 2 --fold-limit 1 --epochs 1 --modes flat --device auto
```

`--argv` 是**硬分隔符**：之后的 token 原样交给脚本（脚本的同名旗标如 `--seed/--timeout`
不会被提交端吃掉）；提交端自己的旗标必须放在它之前。

路径基准：`--script` / `--input` / `--artifact` / `--hub-root` / `--hub-jsonl` 一律相对
**仓库根**（`battle2/`，即 `nn-training/` 的上一级）；节点上对应 `<run_root>` 下的同相对路径。

本地记录与归档（2026-12-07 起与 hub 工作根同居，删目录即清痕迹）：
* `tmp/_temp-jobs/records/<jid>.json` —— 每任务一份提交记录；
* `tmp/_temp-jobs/records/<jid>/{submit.json,result.json,log.txt,artifacts/…}` —— 跟随结果；
  产物默认归档在 `artifacts/`，只有 `--restore-inplace` 才写回仓库原相对路径（仅 `tmp/**`）。
* `tmp/_temp-jobs/` 起 `_` 前缀 ⇒ trainer / dashboard 正式课程发现都跳过它；它只出现在
  控制台「临时任务」面板（queued → running → done/failed）。
"""

from __future__ import annotations

import ast
import base64
import gzip
import hashlib
import io
import json
import os
import sys
import tarfile
import time
from pathlib import Path
from typing import NamedTuple

from common.cli import house_parser, run_main
from common.errors import ProtocolError
from common.logutil import tag_logger
from common.manifest import KIND_SCRIPT, _script_rel_path, normalize_manifest
from common.paths import REPO_ROOT
from remote.hub_client import pack_code_zip
from remote.hub_publish import publish_script_job
from remote.publish_spec import ScriptPublishSpec

NN_ROOT = REPO_ROOT / "nn-training"
#: 临时脚本 job 的**唯一工作根**（2026-12-07）：hub 的 `remote-jobs/` + 账本 + 开课标记，
#: 与本地提交记录/归档同住 `tmp/_temp-jobs/`。删掉整个目录 = hub 课程消失 +
#: dashboard「临时任务」无痕迹（records 一起没了）；`_` 前缀同时让 trainer 与正式课程
#: 发现（dashboard `isCourseName` / python `discover_courses`）跳过它。
TEMP_ROOT = REPO_ROOT / "tmp" / "_temp-jobs"
TEMP_JOBS_DIR = TEMP_ROOT / "records"
DEFAULT_HUB_ROOT = TEMP_ROOT / "remote-jobs"
DEFAULT_HUB_JSONL = TEMP_ROOT / "training_log.jsonl"
COURSE_ENABLE_MARKER = "training-enabled.txt"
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
    if args.script_paddle:
        m["scripts"] = {"torch": args.script, "paddle": args.script_paddle}
    else:
        # 单版本（--allow-single）：明确声明只能在 torch 节点跑，hub 派发按能力过滤。
        m["requires"] = ["torch"]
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


def _split_script_argv(raw: list[str]) -> tuple[list[str], list[str]]:
    """`--argv` 是硬分隔符：之后的 token 原样交给脚本。

    不能依赖 argparse 的 `nargs="*"`：它遇到 `--seed`/`--timeout` 这类**与提交端同名**
    的脚本旗标就停下并把它们当提交端选项吃掉（2026-12-07 实测：云端 P1c 的 --seed 丢失）。
    """
    try:
        i = raw.index("--argv")
    except ValueError:
        return raw, []
    return raw[:i], raw[i + 1 :]


#: 创建张量的 torch 工厂：没带 `device=` 时在 CUDA 上会与输入张量设备不一致。
_TORCH_DEVICE_FACTORIES = frozenset({"arange", "full", "zeros", "ones", "tensor"})


class ProbeWarning(NamedTuple):
    """发布前预检的一条读数（结构化：测试用 `(code, line)` 判，不靠措辞）。"""

    code: str  # "device" | "workers"
    line: int
    message: str


class _ProbeLint(ast.NodeVisitor):
    """发布前静态预检的 visitor（只收集警告，不拒绝发布）。

    两类本轮踩过的坑：
    1. `torch.arange/full/zeros/ones/tensor(...)` 没带 `device=`：goal/eval 首次上卡时
       `Expected all tensors to be on the same device`。
    2. `DataLoader(...)` 没启用 worker（缺省/0）：主进程逐样本 numpy→tensor，本机 CPU
       冒烟看不出来，云机 T4×2 实测每 epoch 50s→30s。
    `Dataset.__getitem__` 里的 `torch.tensor(int(...))` 是故意的 CPU 标量，跳过。
    """

    def __init__(self, name: str) -> None:
        self.name = name
        self.stack: list[str] = []
        self.warnings: list[ProbeWarning] = []

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        self.stack.append(node.name)
        self.generic_visit(node)
        self.stack.pop()

    def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
        self.stack.append(node.name)
        self.generic_visit(node)
        self.stack.pop()

    def visit_Call(self, node: ast.Call) -> None:
        fn = node.func
        if (
            isinstance(fn, ast.Attribute)
            and isinstance(fn.value, ast.Name)
            and fn.value.id == "torch"
            and fn.attr in _TORCH_DEVICE_FACTORIES
        ):
            in_getitem = bool(self.stack) and self.stack[-1] == "__getitem__"
            has_device = any(k.arg == "device" for k in node.keywords)
            if not has_device and not (in_getitem and fn.attr == "tensor"):
                self.warnings.append(
                    ProbeWarning(
                        "device",
                        node.lineno,
                        f"{self.name}:{node.lineno}: torch.{fn.attr}(...) 没带 device= "
                        "——CUDA 上会与输入张量设备不一致",
                    )
                )
        if isinstance(fn, ast.Name) and fn.id == "DataLoader":
            kw = {k.arg: k.value for k in node.keywords if k.arg}
            nw = kw.get("num_workers")
            if nw is None or (isinstance(nw, ast.Constant) and nw.value == 0):
                self.warnings.append(
                    ProbeWarning(
                        "workers",
                        node.lineno,
                        f"{self.name}:{node.lineno}: DataLoader 未启用多 worker"
                        "（num_workers=0）——CUDA 上会卡在数据准备",
                    )
                )
        self.generic_visit(node)


def probe_script_warnings(path: Path) -> list[ProbeWarning]:
    """发布前静态预检（2026-12-07；只警告，不拒绝）：抓设备/数据加载两类坑。"""
    try:
        tree = ast.parse(path.read_text(encoding="utf-8"))
    except (OSError, SyntaxError) as e:
        return [ProbeWarning("parse", 0, f"无法静态检查 {path.name}（{type(e).__name__}: {e}）")]
    lint = _ProbeLint(path.name)
    lint.visit(tree)
    return lint.warnings


def prepare_hub_paths(
    hub_root: str,
    hub_jsonl: str,
    *,
    repo_root: Path = REPO_ROOT,
    temp_root: Path = TEMP_ROOT,
) -> tuple[Path, Path]:
    """解析 hub 路径（相对路径按**仓库根**；空 ⇒ 默认临时命名空间）。

    默认命名空间会补目录与开课标记（hub discover 派发闸）；显式指向真实课程时**绝不**
    代写标记（否则会把停掉的课重新派发）。纯函数 + 显式注入，便于行为断言（不用 monkeypatch）。
    """
    root = Path(hub_root) if hub_root else temp_root / "remote-jobs"
    js = Path(hub_jsonl) if hub_jsonl else temp_root / "training_log.jsonl"
    if not root.is_absolute():
        root = repo_root / root
    if not js.is_absolute():
        js = repo_root / js
    if root.parent == temp_root:
        temp_root.mkdir(parents=True, exist_ok=True)
        root.mkdir(parents=True, exist_ok=True)
        (temp_root / COURSE_ENABLE_MARKER).touch(exist_ok=True)
    return root, js


def _reject_bare_artifacts(args: object) -> None:
    """产物不能是裸文件名（2026-12-08 产物空手事故的发布前闸）。

    产物是相对 run_root（= 工作目录/jid）的 glob；裸名只匹配顶层，而脚本几乎都把文件写进
    `--out` 子目录 ⇒ 收集空手、job 仍以 exit=0 结算（6 个 P3 job 全中，只剩日志尾巴）。
    这里在发布前就拒绝，不浪费一次 GPU 跑。
    """
    if getattr(args, "allow_bare_artifact", False):
        return
    artifacts = list(getattr(args, "artifact", []) or [])
    bare = [p for p in artifacts if "/" not in p.replace("\\", "/")]
    if not bare:
        return
    argv = list(getattr(args, "argv", []) or [])
    out_dir = ""
    if "--out" in argv:
        i = argv.index("--out")
        if i + 1 < len(argv):
            out_dir = argv[i + 1]
    hint = f"（本次 --out={out_dir}，应写成 {out_dir}/<文件名>）" if out_dir else ""
    raise SystemExit(
        "产物路径不能是裸文件名："
        + ", ".join(bare)
        + "。它相对 run_root（工作目录/jid），不会匹配 --out 子目录里的文件"
        + hint
        + "。确需放 run_root 请显式加 --allow-bare-artifact。"
    )


def main(argv: list[str] | None = None, *, temp_root: Path = TEMP_ROOT) -> int:
    """CLI 入口。`temp_root` 只给测试注入（记录/缓存落盘根）：默认生产命名空间，
    测试必须指到 pytest 临时目录，否则会在真实 `tmp/_temp-jobs/records` 留下
    假任务（dashboard 总览会把它当真的临时任务显示）。"""
    raw = list(sys.argv[1:] if argv is None else argv)
    records_dir = temp_root / "records"
    head, script_argv = _split_script_argv(raw)
    ap = house_parser("提交一次性脚本 job 到 hub", prog="remote.temp_submit")
    ap.add_argument("--hub-root", default=os.environ.get("NN_HUB_ROOT", ""),
                    help="hub 的 job 根目录（缺省 = tmp/_temp-jobs/remote-jobs；相对路径按仓库根解析）")
    ap.add_argument("--hub-jsonl", default=os.environ.get("NN_HUB_JSONL", ""),
                    help="hub 的 training_log.jsonl（缺省 = tmp/_temp-jobs/training_log.jsonl）")
    ap.add_argument("--script", required=True,
                    help="torch 版脚本（相对 nn-training；旧单版本用法仍按 torch 记）")
    ap.add_argument("--script-paddle", default="",
                    help="paddle 版脚本（相对 nn-training）——双生必填；缺省时须显式 --allow-single")
    ap.add_argument("--allow-single", action="store_true",
                    help="逃生阀：允许只给 torch 单版本（该 job 只能被 torch 节点执行）")
    ap.add_argument("--argv", nargs="*", default=[],
                    help="`--argv` 之后的所有 token 原样交给脚本（硬分隔符；含同名旗标）")
    ap.add_argument("--input", action="append", default=[],
                    help="输入目录（相对仓库根；可 src:mount 指定挂载点），可重复")
    ap.add_argument(
        "--allow-bare-artifact",
        action="store_true",
        help="允许裸文件名产物（只匹配 run_root 顶层；默认拒绝，见 2026-12-08 产物空手事故）",
    )
    ap.add_argument("--artifact", action="append", default=[],
                    help="产物 glob（相对 run_root），可重复")
    ap.add_argument("--timeout", type=int, default=1800, help="执行超时秒（1..3600）")
    ap.add_argument("--seed", default="", help="复现种子（缺省 20261207）")
    ap.add_argument("--follow", action="store_true", help="跟到结果并归档产物")
    ap.add_argument("--rerun", action="store_true",
                    help="同参数重跑：清 result/fail.json 并补一条 job_pending（缺省只覆盖物料）")
    ap.add_argument("--restore-inplace", action="store_true",
                    help="产物写回仓库原相对路径（仅 tmp/**；默认只归档）")
    # `--argv` 之后的 token 由 `_split_script_argv` 原样切出；head 里的未知旗标
    # 仍按旧行为并入脚本参数。
    args, extra = ap.parse_known_args(head)
    args.argv = list(args.argv or []) + script_argv + extra

    # hub 路径：相对路径一律按**仓库根**解析（旧实现按 cwd=nn-training ⇒ 任务被发布到
    # nn-training/tmp/ 下，hub（traj-root=仓库 tmp）看不见）。
    hub_root, hub_jsonl = prepare_hub_paths(args.hub_root, args.hub_jsonl, temp_root=temp_root)

    items = []
    try:
        for raw in args.input:
            src, _, mount = raw.partition(":")
            _script_rel_path(src, "--input")
            items.append((src, mount or src))
        for pat in args.artifact:
            _script_rel_path(pat, "--artifact")
        _reject_bare_artifacts(args)
        # 双生强制（2026-12-07）：缺 paddle 版拒绝发布；`--allow-single` 是**显式逃生阀**
        # （本轮 P1c 的临时例外：goal 三个任务要带 device 修复重交，但 P1c 还没有 paddle 版）。
        if not args.script_paddle and not args.allow_single:
            raise SystemExit(
                "必须同时提供 --script-paddle（torch/paddle 双生）；"
                "确需单版本请显式加 --allow-single（该 job 只能被 torch 节点执行）"
            )
        _script_rel_path(args.script, "--script")
        targets = [(args.script, "--script")]
        if args.script_paddle:
            _script_rel_path(args.script_paddle, "--script-paddle")
            targets.append((args.script_paddle, "--script-paddle"))
        # 「未提供双生版本禁止发布」（2026-12-07 用户口径）：两个文件都必须真的存在，
        # 光有 argv 不算——节点按 backend 选中的那一份会在 code.zip 里找不到。
        for rel, flag in targets:
            if not (NN_ROOT / rel).is_file():
                raise SystemExit(f"{flag} 脚本不存在（相对 nn-training）: {rel}")
        # 发布前静态预检（只警告）：设备创建与 DataLoader worker 两类累计坑。
        for rel in (args.script, args.script_paddle):
            if rel:
                for w in probe_script_warnings(NN_ROOT / rel):
                    _log(f"WARN 发布前预检：{w.message}")
    except ProtocolError as e:
        raise SystemExit(str(e)) from None

    tar_gz, inputs = pack_inputs(items)

    records_dir.mkdir(parents=True, exist_ok=True)
    code_zip_path = records_dir / "_pack_code.zip"
    code_sha = pack_code_zip(NN_ROOT, code_zip_path)
    code_zip = code_zip_path.read_bytes()

    manifest = build_manifest(args, inputs, code_sha)
    pub = publish_script_job(
        ScriptPublishSpec(
            job_root=hub_root,
            jsonl_path=hub_jsonl,
            manifest=manifest,
            code_zip=code_zip,
            inputs_tar_gz=tar_gz,
        ),
        rerun=bool(args.rerun),
        allow_single=bool(args.allow_single),
    )
    jid = pub["jid"]
    rec_dir = records_dir / jid
    rec_dir.mkdir(parents=True, exist_ok=True)
    (rec_dir / "submit.json").write_text(
        json.dumps(pub["manifest"], ensure_ascii=False, indent=2), encoding="utf-8"
    )
    (records_dir / f"{jid}.json").write_text(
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
    dests = _archive_artifacts(jid, result, args.restore_inplace, root=records_dir)
    _log(
        f"jid={jid} exit={result.get('exit_code')} timeout={result.get('timeout')} "
        f"duration={result.get('duration_sec')}s 产物={len(result.get('artifacts') or [])} "
        f"→ {len(dests)} 个文件"
    )
    return _exit_code_of(result)


if __name__ == "__main__":
    run_main(lambda: main())
