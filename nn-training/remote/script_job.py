"""remote/script_job.py — kind=script 的**执行器**（一次性脚本上云跑一次，plan/temp-training-jobs.plan.md §4.3）。

本模块只做「把脚本跑起来并把结果带回去」这一件事，不认识 hub 的作业面：

* **布局契约**（写死，改动需同步计划）：
  ```
  <run_root>/nn-training/<script 原相对路径>   # code.zip 解到这里
  <run_root>/<input.mount>                     # inputs.tar.gz 解到这里
  cwd        = <run_root>/nn-training
  PYTHONPATH = <run_root>/nn-training          # 子进程不继承 worker 的 sys.path，必须显式给
  NN_RUN_ROOT= <run_root>                      # 非密环境变量；新脚本统一用它取仓库根
  ```
  `run_root` = `<work_dir>/<jid>`（job 目录本身）；现有探针「按自身文件位置回推仓库根」
  的写法在本布局下仍得到 `run_root`（兼容保留，新脚本建议直接用 `NN_RUN_ROOT`）。

* **为什么 `PYTHONPATH` 必须**：`Popen([sys.executable, script, ...])` 的子进程
  `sys.path[0]` 是脚本目录，worker 进程内 `_ensure_code` 插入的路径**不会**继承。

* **超时**：墙钟超过 `manifest.timeout_sec` ⇒ 杀进程树（Windows `taskkill /T`，POSIX
  进程组），结果 `timeout=true` / `exit_code=-9`。

* **租约活性**（2026-12-07 评审 P0）：`script` **不**走 BC 的进度锚判活（那档只认
  `POST /jobs/{id}/epoch`，一次性脚本没有进度语义），它按通用档 = `CLAIM_TTL_SEC` + 心跳。
  所以主循环里每 `BEAT_SEC` 打一次心跳（`beat` 端口，由 `job_shell` 绑到
  `job_lifecycle.heartbeat`）：不打的后果是认领满 300s 就回池、被第二台节点重领重跑。
  首个心跳必须**紧跟 spawn**（claim 之后没有任何宽限期）。

* **产物门**：先按扩展名 + 单文件 ≤2MB 预检（防打爆节点），再把命中的文件打成 zip，
  按**压缩后 zip 字节** ≤8MB 判（真实门，`common.protocol.SCRIPT_ARTIFACT_ZIP_MAX`）；
  超限 = 确定性失败（`ProtocolError`），提示缩小 `--artifact`。

依赖面 = stdlib + `common.{errors,protocol,manifest}`（L0/L1）+ 延迟 import
`remote.job_fs._persist_result`。**不** import torch / worker / job_shell / job_lifecycle
（拓扑秩 L2；心跳走注入端口，不在这里拉 HTTP 面）。
"""

from __future__ import annotations

import ast
import base64
import hashlib
import io
import os
import signal
import subprocess
import sys
import tarfile
import threading
import time
import zipfile
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path

from common.errors import ProtocolError
from common.manifest import KIND_SCRIPT
from common.platform_utils import POPEN_NO_WINDOW
from common.protocol import (
    SCRIPT_ARTIFACT_ZIP_MAX,
    validate_result,
)

#: 产物收集的预检：允许的扩展名（小报告/日志/小图；权重等走网络盘手工下载）。
ARTIFACT_EXTS: frozenset[str] = frozenset(
    {".json", ".jsonl", ".md", ".csv", ".txt", ".log", ".png"}
)
#: 单个产物文件的预检上限（字节）：超过即**拒收**（不是静默跳过——用户点名要它）。
ARTIFACT_FILE_MAX = 2 * 1024 * 1024
#: 单次最多收集几个产物（防 glob 意外命中整棵目录树）。
ARTIFACT_MAX_FILES = 200
#: 日志尾回传的行数。
LOG_TAIL_LINES = 200
#: 运行中日志回传周期（秒）。2026-12-07 用户口径：临时 job 强制回传日志——不依赖
#: `--follow`，运行中就能在控制台看到进度；15s 对 26 分钟的 job 足够密，又不刷传输。
LOG_PUSH_SEC = 15.0
#: 心跳周期（秒）。`CLAIM_TTL_SEC = 300` ⇒ 30s 给 10 次失败余量；`HEARTBEAT_SEC = 60` 是
#: PPO/iter 那条 `job_round` 心线程的节奏，这里取一半：一次性脚本没有轮边界，宁可密一点。
BEAT_SEC = 30.0
#: 心跳可捕的失败面：传输层（`heartbeat` 内部已把 `NET_ERRORS` 收成一行日志，这里再兜
#: 慢/断/超时）+ 上一次注入实现自己抛的运行时错。**不收 `AttributeError`/`TypeError`**：
#: 那是我们自己的形状 bug，穿出去比「静默丢租约」好（G4 同一条纪律）。
_BEAT_ERRORS = (OSError, RuntimeError, ValueError, TimeoutError)

#: 节点侧 inputs 解压缓存目录名（`<work_dir>/script_inputs_cache/<tar_sha>/`）。
INPUTS_CACHE_DIR = "script_inputs_cache"


@dataclass(frozen=True, kw_only=True)
class ScriptJobSpec:
    """一件 script 活的全部输入（装配点 = `remote/job_shell.script_or_none`）。"""

    jid: str
    manifest: dict
    #: `<work_dir>/<jid>`——同时是脚本视角的 run_root（见模块头布局契约）。
    job_dir: Path
    device: str = "cpu"
    torch_threads: int = 0
    backend: str = "torch"
    #: 续租端口（TPO：`job_shell.script_or_none` 绑 `job_lifecycle.heartbeat`）。缺省 None ⇒
    #: 不打心跳（单测/离线复算）；真跑必须给，否则 300s 后 hub 会把活判死重派。
    beat: Callable[[], None] | None = None
    #: 心跳周期（秒）；单测可压到 0.3。
    beat_sec: float = BEAT_SEC
    #: 运行中日志尾回传端口（2026-12-07）：每 `log_push_sec` 调一次 `log_push(tail)`；
    #: None = 不上报（旧宿主/单测）。失败由宿主自己吞（不阻塞脚本）。
    log_push: Callable[[str], bool] | None = None
    log_push_sec: float = LOG_PUSH_SEC
    #: 日志出口；None = 不出声（执行器自己的进展写进 job 目录的 `run.log`）。
    log: Callable[[str], None] | None = None


def _say(spec: ScriptJobSpec, msg: str) -> None:
    if spec.log is not None:
        spec.log(msg)


# ------------------------------------------------------------------ 解包


def _safe_extract_zip(zip_path: Path, dest: Path, *, label: str) -> None:
    """解压 zip 并挡 zip-slip（成员绝对路径 / `..` 一律拒——内容来自网络）。"""
    dest.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path) as zf:
        for info in zf.infolist():
            name = info.filename
            if name.startswith("/") or ".." in Path(name).parts or (len(name) > 1 and name[1] == ":"):
                raise ProtocolError(f"{label} 含危险成员 {name!r}——拒收")
        zf.extractall(dest)


def _safe_extract_tar(tar_bytes: bytes, dest: Path) -> None:
    """解压 inputs.tar.gz 到 `dest`（同样挡绝对路径 / `..`）。"""
    dest.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(tar_bytes), mode="r:gz") as tf:
        for m in tf.getmembers():
            name = m.name
            if name.startswith("/") or ".." in Path(name).parts or (len(name) > 1 and name[1] == ":"):
                raise ProtocolError(f"inputs.tar.gz 含危险成员 {name!r}——拒收")
        tf.extractall(dest)


def _missing_repo_imports(script_path: Path, code_dir: Path) -> list[str]:
    """脚本顶层 import 里「代码包与环境都找不到」的名字（fail fast 用）。

    只查**顶层包名**（`import a.b` ⇒ `a`）；脚本同目录下的兄弟模块（如 probes 之间的
    `from p1_goal_head import ...`）单独放行。找不到不直接等于错（可能是懒加载/动态
    import），所以调用方把它当**警告**还是**拒收**由现场措辞决定——这里只如实列出。
    """
    local = {p.stem for p in script_path.parent.glob("*.py")}
    try:
        tree = ast.parse(script_path.read_text(encoding="utf-8"), filename=str(script_path))
    except (OSError, SyntaxError, ValueError):
        return []
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for a in node.names:
                names.add(a.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            names.add(node.module.split(".")[0])
    missing: list[str] = []
    for n in sorted(names):
        if n in local or n == script_path.stem:
            continue
        if (code_dir / n).exists() or (code_dir / f"{n}.py").exists():
            continue
        try:
            import importlib.util

            if importlib.util.find_spec(n) is not None:
                continue
        except (ImportError, ValueError):
            pass
        missing.append(n)
    return missing


# ------------------------------------------------------------------ 进程


def _kill_tree(pid: int) -> None:
    """杀整个进程树（Windows `taskkill /T`；POSIX 进程组，失败退单进程）。"""
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                capture_output=True,
                timeout=20,
                **POPEN_NO_WINDOW,
            )
        except (OSError, subprocess.SubprocessError):
            pass
        return
    try:
        os.killpg(os.getpgid(pid), signal.SIGKILL)
        return
    except (ProcessLookupError, PermissionError, OSError):
        pass
    try:
        os.kill(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        pass


def _materialize_mounts(
    cache: Path, run_root: Path, mounts: Sequence[str], spec: ScriptJobSpec
) -> None:
    """把缓存里的 `<mount>/…` 物化到 `<run_root>/<mount>/…`（硬链接优先，失败退复制）。

    为什么不是软链：脚本可能 `rglob`/rename 语料树；硬链接是**真文件**，语义与解压一致，
    且不额外占盘。缓存缺失（节点清过盘）由调用方按同一 sha 重传后重建。
    """
    import shutil

    for mount in mounts:
        src_dir = cache / mount
        if not src_dir.exists():
            raise ProtocolError(
                f"job {spec.jid}: inputs 缓存里缺 mount={mount!r}（cache={cache}）——拒收"
            )
        for f in sorted(src_dir.rglob("*")):
            tgt = run_root / mount / f.relative_to(src_dir)
            if f.is_dir():
                tgt.mkdir(parents=True, exist_ok=True)
                continue
            if not f.is_file() or tgt.exists():
                continue
            tgt.parent.mkdir(parents=True, exist_ok=True)
            try:
                os.link(f, tgt)
            except OSError:
                shutil.copy2(f, tgt)


def _read_tail(path: Path, lines: int) -> tuple[str, int, bool]:
    """读日志尾：`(tail 文本, 总行数, 是否截断)`。坏文件按空处理（不抛）。"""
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return "", 0, False
    all_lines = raw.splitlines()
    tail = "\n".join(all_lines[-lines:])
    return tail, len(all_lines), len(all_lines) > lines


# ------------------------------------------------------------------ 主流程


def _prepare_run_root(
    spec: ScriptJobSpec, run_root: Path, code_dir: Path
) -> tuple[bool, int, str]:
    """布置运行根：code.zip → `nn-training/`；inputs.tar.gz → `<run_root>/<mount>`。

    输入按整份 tar 的 sha 在节点侧缓存（`<work_dir>/script_inputs_cache/<sha>/`），
    命中后用硬链接把各 mount 物化进 run_root（同盘零拷贝，失败退复制）。脚本存在性
    与 import 闭包自检也在这里 fail fast。返回 `(inputs_cache_hit, payload_nbytes, script_rel)`。
    """
    jid = spec.jid
    manifest = spec.manifest
    # ---- code.zip → <run_root>/nn-training ----
    code_zip = run_root / "code.zip"
    if not code_zip.exists():
        raise ProtocolError(f"job {jid}: job 目录缺 code.zip（物料落地应先于执行）")
    _safe_extract_zip(code_zip, code_dir, label=f"job {jid} code.zip")

    # ---- inputs.tar.gz → <run_root>/<mount>（节点侧按 tar sha 缓存） ----
    inputs_cache_hit = False
    inputs = list(manifest.get("inputs") or [])
    payload_nbytes = 0
    if inputs:
        payload_zip = run_root / "payload.zip"
        if not payload_zip.exists():
            raise ProtocolError(f"job {jid}: manifest 声明了 inputs 但 job 目录缺 payload.zip")
        shas = {str(i.get("sha256") or "") for i in inputs}
        if len(shas) != 1:
            raise ProtocolError(
                f"job {jid}: inputs[].sha256 不一致（{shas}）——v1 一个 job 一份 inputs.tar.gz"
            )
        tar_sha = shas.pop()
        with zipfile.ZipFile(payload_zip) as zf:
            if "inputs.tar.gz" not in zf.namelist():
                raise ProtocolError(f"job {jid}: payload.zip 内缺 inputs.tar.gz（只有 {zf.namelist()}）")
            tar_bytes = zf.read("inputs.tar.gz")
        if hashlib.sha256(tar_bytes).hexdigest() != tar_sha:
            raise ProtocolError(f"job {jid}: inputs.tar.gz 的 sha 与 manifest 不符——拒收")
        payload_nbytes = len(tar_bytes)
        # 节点侧缓存：整份 tar 只解一次（`<work_dir>/script_inputs_cache/<tar_sha>/`），
        # 之后每个 job 的 `<run_root>/<mount>` 用**硬链接**从缓存物化（同盘零拷贝；
        # 链接失败退复制）。缓存里是「按 mount 组织的树」，与 run_root 布局同形。
        cache = run_root.parent / INPUTS_CACHE_DIR / tar_sha
        marker = cache / ".ok"
        if marker.exists():
            inputs_cache_hit = True
            _say(spec, f"job {jid}: inputs 缓存命中（{tar_sha[:12]}…）——跳过解压")
        else:
            tmp = cache.with_name(cache.name + ".tmp")
            if tmp.exists():
                import shutil

                shutil.rmtree(tmp, ignore_errors=True)
            _safe_extract_tar(tar_bytes, tmp)
            (tmp / ".ok").write_text(tar_sha, encoding="utf-8")
            if cache.exists():
                import shutil

                shutil.rmtree(tmp, ignore_errors=True)  # 并发窗口：别人已解好
            else:
                tmp.rename(cache)
            _say(spec, f"job {jid}: inputs 解压完成（{tar_sha[:12]}…）")
        _materialize_mounts(cache, run_root, [str(i.get("mount") or "") for i in inputs], spec)

    # ---- 脚本与 import 闭包自检 ----
    # 双生脚本（2026-12-07）：节点按自己解析出的 backend 选一份；旧 manifest 没有
    # `scripts` ⇒ 按 `script` 单版本执行（向后兼容）。有 `scripts` 但缺当前 runtime
    # 视为manifest 不自洽——响亮拒收，不悄悄退回另一份实现。
    runtime = "paddle" if str(spec.backend) == "paddle" else "torch"
    scripts = manifest.get("scripts") or {}
    if scripts:
        script_rel = str(scripts.get(runtime) or "")
        if not script_rel:
            raise ProtocolError(
                f"job {jid}: 双生 manifest 缺 {runtime} 实现（有 {sorted(scripts)}）——拒收"
            )
    else:
        script_rel = str(manifest["script"])
    _say(spec, f"job {jid}: runtime={runtime} script={script_rel}")
    script_path = code_dir / script_rel
    if not script_path.is_file():
        raise ProtocolError(
            f"job {jid}: 脚本 {script_rel!r} 不在 code.zip 里（{code_dir}）——拒收"
        )
    missing = _missing_repo_imports(script_path, code_dir)
    if missing:
        _say(
            spec,
            f"job {jid}: 警告——脚本 import {missing} 在代码包与环境里都找不到；"
            "若它来自 trainer/hub/tools/curricula（pack_code_zip 排除表），请改依赖",
        )
    return inputs_cache_hit, payload_nbytes, script_rel


def _pack_artifact_zip(run_root: Path, arts: Sequence[tuple[str, str, int]], jid: str) -> str:
    """把索引里的产物打成 zip 并判**压缩后**字节门（≤8MB）；空 ⇒ 空串。"""
    if not arts:
        return ""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for rel, _s, _b in arts:
            zf.write(run_root / rel, arcname=rel)
    zip_bytes = buf.getvalue()
    if len(zip_bytes) > SCRIPT_ARTIFACT_ZIP_MAX:
        raise ProtocolError(
            f"job {jid}: 产物 zip {len(zip_bytes)} 字节 > 上限 "
            f"{SCRIPT_ARTIFACT_ZIP_MAX}——请缩小 --artifact 范围（当前 "
            f"{[p for p, _, _ in arts]}）"
        )
    return base64.b64encode(zip_bytes).decode("ascii")


def run_script_job(spec: ScriptJobSpec) -> dict:
    """跑完一件 script 活，返回 hub 侧需要的 result dict（未 POST）。"""
    manifest = spec.manifest
    if str(manifest.get("kind") or "") != KIND_SCRIPT:
        raise ProtocolError(f"run_script_job 只服务 kind=script，收到 {manifest.get('kind')!r}")
    jid = spec.jid
    run_root = Path(spec.job_dir)
    code_dir = run_root / "nn-training"
    inputs_cache_hit, payload_nbytes, script_rel = _prepare_run_root(spec, run_root, code_dir)
    script_path = code_dir / script_rel

    # ---- 起进程 ----
    argv = [str(a) for a in manifest.get("argv") or []]
    timeout_sec = int(manifest.get("timeout_sec") or 1800)
    exe = sys.executable  # python="venv"：节点 worker 的解释器就是节点 venv 的 python
    cmd = [exe, "-u", str(script_path), *argv]
    env = dict(os.environ)
    env["NN_RUN_ROOT"] = str(run_root)
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONPATH"] = str(code_dir) + (
        os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else ""
    )
    log_path = run_root / "log.txt"
    started = time.time()
    timeout = False
    exit_code = -9
    beats = 0
    beat_fails = 0
    _say(
        spec,
        f"job {jid}: exec [runtime={'paddle' if str(spec.backend) == 'paddle' else 'torch'}] "
        f"{' '.join(cmd)} (cwd={code_dir}, timeout={timeout_sec}s)",
    )

    def _beat(now: float) -> float:
        """打一次心跳；返回下一次该打的时刻。失败**不致命**（下一次再续，TTL 有 10 次余量）。"""
        nonlocal beats, beat_fails
        if spec.beat is None:
            return float("inf")  # 未注入 ⇒ 全程不打（单测/离线复算）
        beats += 1
        try:
            spec.beat()
        except _BEAT_ERRORS as e:
            beat_fails += 1
            if beat_fails == 1:  # 一条/任务：连续失败才是租约要掉的前兆
                _say(spec, f"job {jid}: 续租心跳失败（{type(e).__name__}: {e}）——下一个心跳再试")
        return now + max(0.05, spec.beat_sec)

    # 运行中日志尾回传（2026-12-07 用户口径：强制回传，不依赖 --follow）：
    # 后台线程每 `log_push_sec` 读 log.txt 尾（200 行）经注入端口推给 hub；失败静默，
    # 下一拍再传。进程结束后停线程并**最后再推一次**（含退出前的输出）。
    push_stop = threading.Event()
    push_thread: threading.Thread | None = None
    push_fn = spec.log_push
    if push_fn is not None:

        def _push_loop() -> None:
            while not push_stop.wait(max(0.2, float(spec.log_push_sec))):
                try:
                    tail_now, _n, _t = _read_tail(log_path, LOG_TAIL_LINES)
                except OSError:
                    continue
                if tail_now:
                    try:
                        push_fn(tail_now)
                    except _BEAT_ERRORS:
                        pass

        push_thread = threading.Thread(target=_push_loop, daemon=True, name="script-log-push")
        push_thread.start()

    # 日志以**二进制**落盘（不涉 locale/编码假设，回传时再按 utf-8 读尾）。
    with log_path.open("wb") as log_fh:
        proc = subprocess.Popen(
            cmd,
            cwd=str(code_dir),
            env=env,
            stdout=log_fh,
            stderr=subprocess.STDOUT,
            start_new_session=(os.name != "nt"),
            **POPEN_NO_WINDOW,
        )
        next_beat = 0.0  # ★第一次循环就续租：hub 的 TTL 从 claim 那一刻开始跑，没有宽限期
        deadline = started + timeout_sec
        while True:
            rc = proc.poll()
            if rc is not None:
                exit_code = int(rc)
                break
            now = time.time()
            if now >= next_beat:
                next_beat = _beat(now)
            if now >= deadline:
                _say(spec, f"job {jid}: 超过 timeout_sec={timeout_sec}s——杀进程树")
                _kill_tree(proc.pid)
                try:
                    exit_code = int(proc.wait(timeout=30))
                except subprocess.TimeoutExpired:
                    exit_code = -9
                timeout = True
                break
            time.sleep(0.5)
    push_stop.set()
    if push_thread is not None:
        push_thread.join(timeout=2)
    duration = round(time.time() - started, 3)
    tail, nlines, truncated = _read_tail(log_path, LOG_TAIL_LINES)
    if push_fn is not None and tail:
        try:
            push_fn(tail)
        except _BEAT_ERRORS:
            pass
    _say(
        spec,
        f"job {jid}: exit={exit_code} timeout={timeout} {duration:.1f}s "
        f"log={nlines} 行 心跳={beats}（失败 {beat_fails}）（run_root={run_root}）",
    )

    # ---- 产物收集（两段门：扩展名/单文件 ≤2MB → 压缩后 zip ≤8MB） ----
    arts = _collect_artifacts(run_root, list(manifest.get("artifacts") or []), spec)

    result = {
        "kind": KIND_SCRIPT,
        "job_id": jid,
        "exit_code": exit_code,
        "duration_sec": duration,
        "timeout": timeout,
        "runtime": "paddle" if str(spec.backend) == "paddle" else "torch",
        "log": {"tail": tail, "lines": nlines, "truncated": truncated},
        "artifacts": [
            {"path": p, "sha256": s, "bytes": b} for p, s, b in arts
        ],
        "artifacts_zip_b64": "",
        # ---- 诊断字段（extra="allow"，不进对账）----
        "script": script_rel,
        "device": spec.device,
        "inputs_bytes": 0 if inputs_cache_hit else payload_nbytes,
        "inputs_cache_hit": inputs_cache_hit,
        "beats": beats,
        "beat_fails": beat_fails,
    }
    result["artifacts_zip_b64"] = _pack_artifact_zip(run_root, arts, jid)

    # ---- 自查 + 落盘（回传失败重领时幂等复用） ----
    validate_result(result, manifest, commit_echo_must_match=False)
    from remote.job_fs import _persist_result

    _persist_result(Path(spec.job_dir).parent, jid, result)
    return result


def _collect_artifacts(run_root: Path, patterns: Sequence[str], spec: ScriptJobSpec) -> list[tuple[str, str, int]]:
    """按 glob 收集产物：扩展名白名单 + 单文件 ≤2MB 预检；命中即索引（相对 run_root）。"""
    seen: dict[str, bytes] = {}
    for pat in patterns:
        p = str(pat or "")
        if not p:
            continue
        matches = sorted(run_root.glob(p))
        for m in matches:
            if not m.is_file():
                continue
            rel = m.relative_to(run_root).as_posix()
            if rel in seen:
                continue
            if m.suffix.lower() not in ARTIFACT_EXTS:
                _say(spec, f"job {spec.jid}: 跳过产物 {rel}（扩展名不在白名单 {sorted(ARTIFACT_EXTS)}）")
                continue
            data = m.read_bytes()
            if len(data) > ARTIFACT_FILE_MAX:
                raise ProtocolError(
                    f"job {spec.jid}: 产物 {rel} 单文件 {len(data)} 字节 > 预检上限 "
                    f"{ARTIFACT_FILE_MAX}——拒收（缩小 --artifact 或让脚本拆分输出）"
                )
            seen[rel] = data
            if len(seen) >= ARTIFACT_MAX_FILES:
                _say(spec, f"job {spec.jid}: 产物数达上限 {ARTIFACT_MAX_FILES}——停止收集")
                break
    out: list[tuple[str, str, int]] = []
    for rel, data in sorted(seen.items()):
        out.append((rel, hashlib.sha256(data).hexdigest(), len(data)))
    return out


#: 注入别名（与 `_run_bc_job` 同形：宿主只认这个名字，patch 打在它上面）。
_run_script_job = run_script_job
