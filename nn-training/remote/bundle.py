"""remote/bundle.py —— **全离线**训练任务包（hub 导出 → Kaggle/Colab 上传 → 云机自主跑完）。

与「半离线」（`kind="run"`，hub 还在线发 job、只是不再逐轮决策）的差别只有一条：
**任务本身变成一个可搬动的文件**。hub 侧一条命令把整段任务打成 zip：

    python -m remote.bundle export --job-root <hub job 目录> --out tmp/task.zip ...

云机侧（Kaggle / Colab 会话里）两条命令：

    python -m remote.bundle import tmp/task.zip --dest /kaggle/working/battle2-<run>
    python -m remote.run_loop --artifacts /kaggle/working/battle2-<run> --device cuda

包里有「跑完整段所需的一切」：`plan.json`（跑哪些局、argv 模板、到哪停）、`manifest.json`
（课程 + 超参 + 血缘）、`init_weights.json`（起点权重）、`opt.tar`（Adam 动量，缺它续训静默归零）、
`code.zip`（**同 commit 的代码**——云机上是另一个 checkout，甚至没有仓：没有它 `build_pairs`
的重放就不成立）、`ts_code.zip`（rollout 导出器的 TS 运行时树）。`task.json` 是索引：逐件
sha256 + 字节数，导入时**逐件对账**（包要过 Kaggle dataset / Drive / 手工下载三道搬运，静默
截断是常态）。

为什么用「一个 zip + 两条命令」而不是「几条 curl + 一堆环境变量」：Kaggle 官方的任务入口是
**数据集/notebook 输出**，Colab 官方入口是 **Drive / 文件上传**——都是「搬文件」，不是「配网络」。
本模块只负责把文件摆成对方能理解的样子，网络那部分（若中途能连上 hub 就自动补传产物）在
`remote/result_upload.py`，与包本身解耦：**包不依赖 hub 的在线状态**（导出时 hub 不可达也能导出）。

安全：`import_bundle` 的解压**不许越界**（zip-slip：绝对路径 / `..` / 盘符一律拒收）——这个 zip
的来源是「人手工搬来的文件」，是最典型的不可信输入。
"""

from __future__ import annotations

import json
import os
import sys
import time
import zipfile
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from common.cli import house_parser, run_main
from common.protocol import (
    BLOB_DEMO,
    BLOB_OPT,
    BLOB_REF,
    PLAN_NAME,
    ProtocolError,
    blob_path,
    decode_opt_tar,
    normalize_manifest,
)

#: 包索引名（zip 根）。
BUNDLE_INDEX = "tools.task.json"
#: 包身份标记（防「拿错 zip」这类最贵的错误）。
BUNDLE_MAGIC = "battle2-task-bundle"
BUNDLE_PROTO = 1

#: 任务包**旁挂**元数据的身份（`<包路径>.meta.json`，2026-10-10，plan/cluster-code-snapshot §4.2）。
#: 为什么旁挂而不是包内：控制台要读「包里的代码到底是哪一份」来判包是否过期，而 dashboard
#: **零运行时依赖、没有 zip 读能力**（`taskBundleInfo()` 只 `statSync`）——为它给控制台加一个
#: zip 库，就是把一个只读判据变成新依赖。它只是**旁挂件**，`import_bundle` 不认它、也不受它影响。
BUNDLE_META_SUFFIX = ".meta.json"
BUNDLE_META_MAGIC = "battle2-task-bundle-meta"
BUNDLE_META_PROTO = 1

#: 导出**成败状态**的落点名（与包**同目录**：`tmp/<课>/export-status.json`）。
#:
#: 为什么必须有它（2026-10-15，`plan/offline-open-ended-iters-and-loud-export` §3.3，J3）：
#: 控制台起导出是 **detached 子进程**（`core/proc.ts` 的 `detached + unref`）⇒ 拿不到退出码；
#: 而且控制台重启后子进程仍在跑 ⇒ **控制台的内存状态不可靠**。落盘是唯一跨重启的锚：
#: 导出失败时每一方都不该再演成「成功」（现场：面板说「产物将落在 …」、hub 说「已触发」、
#: 束末告警只说 `pending-export`）。
#:
#: 与 `BUNDLE_META_SUFFIX` 同一族契约：**跨语言**（控制台 `bundles/export.ts::taskBundleStatusPath`
#: 按同一条规则拼，`dashboard/tests/auto-offline-handoff.test.ts` 读本文件对账）、**旁挂**
#: （`import_bundle` 不认它、也不受它影响）。
EXPORT_STATUS_NAME = "export-status.json"
EXPORT_STATUS_MAGIC = "battle2-export-status"
EXPORT_STATUS_PROTO = 1
#: 包内固定件名（与产物目录布局一致：导入后就是可直接续跑的产物目录）。
CODE_NAME = "code.zip"
TS_TREE_NAME = "ts_code"
COURSE_NAME = "course.jsonc"
README_NAME = "README.md"
#: option-low 的冻结上层 option 策略（rollout 的 `--option-weights`）。云机没有仓、
#: `nn-training/weights/**` 又不在 code/ts 两棵树里 ⇒ 必须随包走，导入时铺回计划里那条相对路径。
OPTION_WEIGHTS_NAME = "option_weights.json"

#: 包内「数据件」（其余是索引/说明）：逐件都要 sha 对账。
DATA_PARTS = (PLAN_NAME, "manifest.json", "init_weights.json", COURSE_NAME, CODE_NAME)
OPTIONAL_PARTS = ("opt.tar", "ts_code.zip", "demo.npz", "ref_weights.json", OPTION_WEIGHTS_NAME)


# 文件/字节 sha256 —— 唯一实现见 `common.hashing`（本处 re-export：同包调用点与测试不变）。
# 历史：本模块自留一份（还在函数里 import hashlib），与 `remote.artifacts` /
# `remote.hub_client._sha256_file` 字形相同——包的索引对账全靠「同字节同哈希」，
# 定义必须只有一处。
from common.hashing import (
    sha256_bytes,
    sha256_file,  # 旁挂件对包自身算 sha（`_write_bundle_meta`）；同时仍是历史公开名的 re-export
)

# ------------------------------------------------------------------ 导出（hub 侧）

#: 原子替换 `out.tmp → out` 的等待上界（秒）：Windows 上 hub 正在递送旧包时 `os.replace` 会撞
#: 共享锁（Python 的 `open` 不带 FILE_SHARE_DELETE）。递包线程只在一次响应里握着它（毫秒级）。
_REPLACE_WAIT_SEC = 10.0
_REPLACE_POLL_SEC = 0.02
#: Windows 共享冲突的两个 errno 面：32 = 被占用，5 = 拒绝访问（都可能是「别人开着」）。
#: POSIX 上 `OSError.winerror` 恒为 `None` ⇒ 这里的重试在 Linux 上是零命中路径。
_SHARE_WINERRORS = frozenset({5, 32})


def replace_when_released(tmp: Path, out: Path, *, timeout: float = _REPLACE_WAIT_SEC) -> None:
    """`tmp.replace(out)`，碰到 **Windows 共享冲突**时有界等句柄释放。

    现场（2026-11-01，与 `tests/hub/test_offline_task_pack.py` 的 flake 同一个机制）：
    `GET /offline/task-pack` 是流式递包（`with open` 住在生成器里），客户端收满
    `Content-Length` 的最后一块时，服务端线程可能还没退出那个 `with`。Linux 允许 rename
    覆盖打开中的文件，Windows 直接 `PermissionError` —— 重导本就是「写 `out.tmp` 再原子
    替换」，撞上就整条导出失败（控制台只能看到一条不明所以的错误）。

    只对共享冲突重试（`winerror ∈ {5, 32}`）：真正的权限错（无 `winerror`）立刻抛，不在这里
    被拖成 10s。上界保留 ⇒ 真出现句柄泄漏时导出照旧响亮失败。
    """
    deadline = time.monotonic() + timeout
    while True:
        try:
            tmp.replace(out)
            return
        except OSError as e:
            if getattr(e, "winerror", None) not in _SHARE_WINERRORS:
                raise
            if time.monotonic() >= deadline:
                raise
            # 20ms 步长：持有者只活一次递包（毫秒级），不需要指数退避。
            time.sleep(_REPLACE_POLL_SEC)


@dataclass(frozen=True, kw_only=True)
class BundleSpec:
    """打一个离线任务包的全部输入（P0-3 批 G2：1 位置 + 9 关键字 → 一个对象）。

    失效面：`code_zip_path` / `ts_code_zip_path` / `opt_tar_path` 是**三条挨着的路径**（代码包 /
    TS 运行时树 / Adam 动量）—— 互换后包照样打得出来，只是云机上「代码不对版本」「缺动量续训
    静默归零」；`job_dir` 与上面三条是「从这里取」与「直接用这个」两种来源（同时给时以显式路径
    为准），按位置传时最容易把 `job_dir` 挤到路径位上；`hub_url` 与 `note` 是两个 str 且都进索引。
    """

    out_zip: str | Path
    manifest: dict
    plan_bytes: bytes
    init_weights_path: str | Path
    code_zip_path: str | Path
    #: option-low 的冻结上层 option 策略；可选件，但 option-low 腿**必须**给（云机每局都要读它）。
    option_weights_path: str | Path | None = None
    #: hub 上那份 job 目录：非空时从中取 `code.zip` / `ts_code.zip` / opt blob（显式路径优先）。
    job_dir: str | Path | None = None
    ts_code_zip_path: str | Path | None = None
    opt_tar_path: str | Path | None = None
    #: 只记地址、**不记 token**（token 走 secret / `--hub-token-file`）。
    hub_url: str = ""
    note: str = ""


def export_bundle(spec: BundleSpec) -> dict:
    """把一段任务打成 zip，返回索引（`task.json` 的内容）。

    `job_dir` 非空时从中取 `code.zip` / `ts_code.zip` / opt blob（`publish_job` 已经把这三样
    按内容寻址摆好了）——调用方因此不需要自己找文件。`hub_url` **只记地址不记 token**：
    token 是凭据，走 Kaggle secret / `--hub-token-file`，不进这个会被四处搬运的 zip。

    入参 = 一个 `BundleSpec`（P0-3 批 G2）；下面一次展开，函数体逐字不动。
    """
    out_zip, manifest = spec.out_zip, spec.manifest
    plan_bytes, init_weights_path = spec.plan_bytes, spec.init_weights_path
    code_zip_path, option_weights_path = spec.code_zip_path, spec.option_weights_path
    job_dir, ts_code_zip_path = spec.job_dir, spec.ts_code_zip_path
    opt_tar_path, hub_url = spec.opt_tar_path, spec.hub_url
    note = spec.note
    m = normalize_manifest(manifest)
    if str(m.get("kind")) != "run":
        raise ProtocolError(f"任务包的 manifest 必须是 kind='run'，收到 {m.get('kind')!r}")
    plan_raw = bytes(plan_bytes)
    if sha256_bytes(plan_raw) != str(m.get("plan_sha256", "") or ""):
        raise ProtocolError(
            "plan_bytes 的 sha256 与 manifest.plan_sha256 不符——包与 job 不是同一份计划"
        )
    jd = Path(job_dir) if job_dir else None
    code_p = Path(code_zip_path)
    if not code_p.exists() and jd is not None:
        code_p = jd / CODE_NAME
    if not code_p.exists():
        raise ProtocolError(f"缺 code.zip（云机靠它拿到同 commit 的代码）: {code_p}")
    ts_p: Path | None = Path(ts_code_zip_path) if ts_code_zip_path else None
    if ts_p is None and jd is not None:
        cand = jd / "ts_code.zip"
        ts_p = cand if cand.exists() else None
    if ts_p is None or not ts_p.exists():
        raise ProtocolError(
            "缺 ts_code.zip（云机靠它跑 rollout：导出器是 TS）——先经 ensure_ts_code 打包"
        )
    init_p = Path(init_weights_path)
    if not init_p.exists():
        raise ProtocolError(f"缺起点权重: {init_p}")
    # option-low：冻结上层策略是每局 rollout 的输入。不带 = 云机每局 ENOENT（2026-12-02 现场），
    # 所以导出口就响亮拒发，而不是打一个注定跑不起来的包。
    optw_raw = b""
    if option_weights_path:
        optw_p = Path(option_weights_path)
        if not optw_p.is_file():
            raise ProtocolError(f"缺 option 权重（option-low 的 --option-weights）: {optw_p}")
        optw_raw = optw_p.read_bytes()
    opt_raw = b""
    if opt_tar_path and Path(opt_tar_path).exists():
        opt_raw = Path(opt_tar_path).read_bytes()
    elif jd is not None and blob_path(jd, BLOB_OPT).exists():
        opt_raw = blob_path(jd, BLOB_OPT).read_bytes()
    elif str(m.get("opt_init", "") or ""):
        try:
            opt_raw = decode_opt_tar(str(m["opt_init"]))
        except Exception:  # 内联 opt 坏掉不值得让导出失败（代价 = 云上 Adam 从头）
            opt_raw = b""
    # demo bank（x20 后续）：课程开了 demo 才有；随包走（3MB 级），节点启动时种子 blob_cache。
    # 缺席 = 非 demo 腿，包里无此件（OPTIONAL_PARTS，导入侧不强制）。
    demo_raw = b""
    if jd is not None and blob_path(jd, BLOB_DEMO).exists():
        demo_raw = blob_path(jd, BLOB_DEMO).read_bytes()
    if demo_raw and sha256_bytes(demo_raw) != str(m.get("demo_sha", "") or ""):
        raise ProtocolError(
            "job 目录的 demo blob 与 manifest.demo_sha 不符——包与 job 不是同一份计划"
        )
    # ref 权重（§363 kickstart BC 锚，x20-adv 系）：与 opt/demo 同规随包走——离线段逐轮
    # manifest 由节点本地合成（hub 上没有这份 job，ref 没有可用的下载通道）⇒ 不带字节 =
    # 云端 it1 才炸（2026-10-03 现场：向空 base_url 发 GET ⇒ unknown url type 重试耗尽）。
    # 缺席 = 非 kickstart 腿，包里无此件（OPTIONAL_PARTS，导入侧不强制）。
    ref_raw = b""
    if jd is not None and blob_path(jd, BLOB_REF).exists():
        ref_raw = blob_path(jd, BLOB_REF).read_bytes()
    if ref_raw and sha256_bytes(ref_raw) != str(m.get("ref_sha", "") or ""):
        raise ProtocolError(
            "job 目录的 ref blob 与 manifest.ref_sha 不符——包与 job 不是同一份计划"
        )

    parts: dict[str, bytes] = {
        PLAN_NAME: plan_raw,
        "manifest.json": json.dumps(m, ensure_ascii=False, indent=2).encode("utf-8"),
        "init_weights.json": init_p.read_bytes(),
        CODE_NAME: code_p.read_bytes(),
        "ts_code.zip": ts_p.read_bytes(),
    }
    course_text = str(m.get("course", "") or "")
    if course_text:
        parts[COURSE_NAME] = course_text.encode("utf-8")
    if opt_raw:
        parts["opt.tar"] = opt_raw
    if demo_raw:
        parts["demo.npz"] = demo_raw
    if ref_raw:
        parts["ref_weights.json"] = ref_raw
    if optw_raw:
        parts[OPTION_WEIGHTS_NAME] = optw_raw

    index = {
        "magic": BUNDLE_MAGIC,
        "proto": BUNDLE_PROTO,
        "run_id": str(m.get("runId", "") or ""),
        "it": int(m.get("it", 0) or 0),
        "end_it": int(json.loads(plan_raw.decode("utf-8")).get("end_it", 0)),
        "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "hub_url": str(hub_url or ""),
        "note": str(note or ""),
        "plan_sha256": str(m.get("plan_sha256", "")),
        "code_sha256": str(m.get("code_sha256", "")),
        "ts_code_sha256": str(m.get("ts_code_sha256", "")),
        "commit": str(m.get("commit", "")),
        "parts": {k: {"sha256": sha256_bytes(v), "bytes": len(v)} for k, v in parts.items()},
    }
    out = Path(out_zip)
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + ".tmp")
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr(BUNDLE_INDEX, json.dumps(index, ensure_ascii=False, indent=1))
        z.writestr(README_NAME, _readme(index))
        for name, raw in parts.items():
            z.writestr(name, raw)
    replace_when_released(tmp, out)
    _write_bundle_meta(out, index)
    return index


def bundle_meta_path(out_zip: str | Path) -> Path:
    """旁挂元数据路径：`<包路径>.meta.json`（**跨语言契约**：控制台按同一条规则拼）。"""
    return Path(str(out_zip) + BUNDLE_META_SUFFIX)


def _write_bundle_meta(out: Path, index: dict) -> None:
    """原子写旁挂元数据。**绝不抛**：写不下只降级（控制台的代码判据回落旧 mtime 口径），
    导出本身不该因为一个旁挂件而失败。
    """
    side = bundle_meta_path(out)
    meta = {
        "magic": BUNDLE_META_MAGIC,
        "proto": BUNDLE_META_PROTO,
        # ★ 控制台判据唯一要的字段：包内 code.zip 的 sha（= manifest.code_sha256 = 快照 sha）。
        "code_sha256": str(index.get("code_sha256") or ""),
        "ts_code_sha256": str(index.get("ts_code_sha256") or ""),
        "commit": str(index.get("commit") or ""),
        "run_id": str(index.get("run_id") or ""),
        "it": int(index.get("it", 0) or 0),
        "created_at": str(index.get("created_at") or ""),
        "pack": {"sha256": sha256_file(out), "bytes": out.stat().st_size},
    }
    tmp = side.with_name(side.name + ".tmp")
    try:
        tmp.write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(side)
    except OSError:
        try:
            tmp.unlink()
        except OSError:
            pass


def export_status_path(pack_dir: str | Path) -> Path:
    """导出状态文件的落点：**与包同目录**（`tmp/<课>/export-status.json`）。"""
    return Path(pack_dir) / EXPORT_STATUS_NAME


@dataclass(frozen=True, kw_only=True)
class ExportStatusSpec:
    """一次导出状态落盘的全部输入（P0-3 批 G2：1 位置 + 9 关键字 → 一个对象）。

    失效面：`iters` / `run_iters` / `pid` 是三个 int 挨着 —— `iters`（本段目标）与 `run_iters`
    （整跑累计）互换后**状态文件照样合法**，控制台进度条只是静默地少/多算一截；`ok` 与 `running`
    是两个 bool（「成功/失败」与「进行中」）—— 顺序一错，「进行中」被读成「成功」，正是
    §3.3 那起「13:53 只看到上一次 ok:true」的形态。
    """

    pack_dir: str | Path
    ok: bool
    exit_code: int
    reason: str = ""
    #: 启动时写的「进行中」态：控制台与 hub 必须当**不可知**，不是成功也不是失败。
    running: bool = False
    course: str = ""
    iters: int = 0
    run_iters: int = 0
    pid: int = 0
    pack: str = ""


def write_export_status(spec: ExportStatusSpec) -> Path | None:
    """原子写导出状态（临时文件 + `replace`）。**绝不抛**（同 `_write_bundle_meta`）：
    写不下只降级（「文件不在」= 不可知，不是成功）。

    入参 = 一个 `ExportStatusSpec`（P0-3 批 G2）；下面一次展开，函数体逐字不动。
    """
    pack_dir, ok, exit_code = spec.pack_dir, spec.ok, spec.exit_code
    reason, running, course = spec.reason, spec.running, spec.course
    iters, run_iters, pid, pack = spec.iters, spec.run_iters, spec.pid, spec.pack
    status = {
        "magic": EXPORT_STATUS_MAGIC,
        "proto": EXPORT_STATUS_PROTO,
        "ok": bool(ok),
        # `running` = 启动时写的「进行中」态（2026-10-21，plan/export-bundle-stall §3.3）。
        # 控制台与 hub 必须把它当**不可知**，不能当成功、也不能当失败。
        "running": bool(running),
        "exit_code": int(exit_code),
        # `reason` 是**第一手**的：写这条状态的人就是那个进程，它手上的异常比自己日志的尾巴准。
        # 控制台的 `tailFailureReason`（读日志尾）只当**找不到状态文件时**的兜底（被 kill / OOM）。
        "reason": str(reason)[:600],
        "course": str(course),
        "iters": int(iters),
        "run_iters": int(run_iters),
        "pid": int(pid),
        "pack": str(pack),
        "at": time.time(),
    }
    side = export_status_path(pack_dir)
    tmp = side.with_name(side.name + ".tmp")
    try:
        side.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_text(json.dumps(status, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(side)
    except OSError:
        try:
            tmp.unlink()
        except OSError:
            pass
        return None
    return side


def _exit_code_of(exc: BaseException | None) -> int:
    """这次导出的退出码：无异常 = 0；`SystemExit` 取它自己的 code；其余 = 1。"""
    if exc is None:
        return 0
    if isinstance(exc, SystemExit):
        code = exc.code
        if code is None:
            return 0
        return code if isinstance(code, int) else 1
    return 1


@contextmanager
def export_status_guard(args: Any, *, pack_path: str | Path | None = None):
    """`--export-bundle` 的**进程退出层**守卫：把这次导出的成败原子写到 `export-status.json`。

    非导出腿**一字不写**（普通 run_rl 不产出这个文件）；**成功也写**（否则「没写」与「还没跑完」
    不可分）。

    为什么必须在**进程退出层**而不是包住那两处 `raise SystemExit`：轮内的 `ProtocolError`
    （撞硬上界 / 空计划）走 `round_failure` ⇒ 落 `iter_error` + **同轮重试 5 次**（每次退避 30s）
    才退出；包住 `raise` 会漏掉这条真实的失败路径（「每次进程都秒退」只对启动期拒成立）。

    降级口径：状态写不下不影响导出本身（旁挂件不配把主腿拖红）；异常一律**继续上抛**。
    """
    out = str(pack_path if pack_path is not None else getattr(args, "export_bundle", "") or "")
    if not out:
        yield
        return
    # ★ 2026-10-21（plan/export-bundle-stall §3.3）：**启动时先写 running**。否则「进程没退出」
    #   在盘上与「还没跑完」「被 kill」不可分——控制台只能看到上一次的 ok:true（现场 13:53）。
    #   写入失败只降级（旁挂件不配把主腿拖红），终态仍由下面的 finally 负责。
    write_export_status(
        ExportStatusSpec(
            pack_dir=Path(out).parent,
            ok=False,
            exit_code=0,
            reason="导出进行中",
            running=True,
            course=str(getattr(args, "course_name", "") or ""),
            iters=int(getattr(args, "iters", 0) or 0),
            run_iters=int(getattr(args, "run_iters", 0) or 0),
            pid=os.getpid(),
            pack=out,
        )
    )
    exc: BaseException | None = None
    try:
        yield
    except BaseException as e:  # 含 SystemExit（基类是 BaseException）：退出层要如实落盘
        exc = e
        raise
    finally:
        write_export_status(
            ExportStatusSpec(
                pack_dir=Path(out).parent,
                ok=exc is None,
                exit_code=_exit_code_of(exc),
                reason="" if exc is None else f"{type(exc).__name__}: {exc}",
                running=False,
                course=str(getattr(args, "course_name", "") or ""),
                iters=int(getattr(args, "iters", 0) or 0),
                run_iters=int(getattr(args, "run_iters", 0) or 0),
                pid=os.getpid(),
                pack=out,
            )
        )


def _readme(index: dict) -> str:
    """包内说明（给人看的操作步骤——Kaggle / Colab 官方入口各一条）。"""
    return f"""battle2 全离线训练任务包
==========================

run_id      : {index['run_id']}    计划区间 : it{index['it']} → it{index['end_it']}
代码 commit : {index['commit']}
生成时间    : {index['created_at']}

包里是什么（task.json 逐件记 sha256，导入时对账）
-------------------------------------------------
  plan.json         本段要跑的每一轮：对集 + argv 模板 + 终点（`worker/plan.py`）
  manifest.json     课程全文 + 超参 + 血缘（D13/D14）
  init_weights.json 起点权重（= it{index['it']} 的输入）
  opt.tar           Adam 动量（**续训必需**；缺失 = 动量静默归零）
  demo.npz          demo bank（仅 demo 腿有；缺失而 manifest 要 demo = 导入后启动期拒收）
  ref_weights.json  kickstart ref 权重（仅 kickstart 腿有；缺失而 manifest 要 ref = 导入后启动期拒收）
  code.zip          同 commit 的 python + TS 源码（云机不必有仓、不必联网）
  ts_code.zip       rollout 导出器的 TS 运行时树
  course.jsonc      课程文件快照（审计 / 热加载）

怎么上传（官方入口，二选一）
----------------------------
  Kaggle：把本 zip 作为**私有数据集**上传（或放进 notebook 的输入），会话里：
      !unzip -o /kaggle/input/<dataset>/task-*.zip -d /kaggle/working/battle2-task
      %cd <battle2 仓库（或带 code.zip 的任意目录）>
      !python -m remote.bundle import /kaggle/working/battle2-task --dest /kaggle/working/battle2-{index['run_id']}
  Colab：把 zip 拖进文件面板（或挂 Drive），会话里：
      !python -m remote.bundle import /content/task-*.zip --dest /content/drive/MyDrive/battle2-{index['run_id']}

怎么跑（云机自主，hub 不需要在线）
-----------------------------------
  python -m remote.run_loop --artifacts <上面的 --dest> --device cuda [--budget-sec 3600]

产物在哪 / 怎么下载
-------------------
  逐轮权重与指标都写进 <--dest>：
    it-NNN/weights.json（每轮权重）+ opt.tar（每轮动量）+ metrics.jsonl（每轮指标）
    state.json（续跑点）+ LATEST.zip（最新一轮小包）+ artifacts.zip（收尾全量包）
  Kaggle：目录就在 /kaggle/working 下 → Save Version 即打包下载（官方 output）。
  Colab ：落在 Drive 时直接可见；否则 `from google.colab import files; files.download(...)`。

中途能连上 hub 怎么办（产物补传）
-----------------------------------
  给个地址 + token 就会自动补传（地址包里的 hub_url 会自动带上；**token 不进包**）：
      python -m remote.run_loop --artifacts <上面的 --dest>
          先不用加 --hub-url：包里的 hub_url（{index['hub_url'] or '本包没记'}）会自动带上；
          没记就显式给 --hub-url <hub 地址>；token 用 --hub-token-file <只有本机能读到的文件>
      # 或用环境变量：export BATTLE_HUB_TOKEN=<token>（Kaggle secret / Colab 变量）
  云机每轮**落盘之后**尽力而为把该轮的权重与指标补传到 hub（连不上就静默跳过、下轮再试；
  第一次连上时会把之前攒的积压一次补齐，已投过的靠目录里的 delivered.json 不再重传）。
  产物目录里掉了一堆东西？无所谓：补传只是**第二份拷贝**——训练和交付从不等它。
"""


# ------------------------------------------------------------------ 导入（云机侧）


def safe_extract_zip(zf: zipfile.ZipFile, dest: Path) -> list[str]:
    """解压到 `dest`，**拒绝任何越界成员**（zip-slip：绝对路径 / `..` / 盘符）。

    这个 zip 的来源是「人从 dataset / Drive / 聊天窗口搬来的文件」，是最典型的不可信输入；
    一个 `../../.ssh/authorized_keys` 成员就能在云机上写任意文件。

    公开（不是 `_safe_extract`）：训练产物 zip（`deliver-*.zip`）的导入走同一道门
    （`remote/deliver_zip.py`）——两份拷贝只会让其中一份先腐。
    """
    dest = dest.resolve()
    names: list[str] = []
    for info in zf.infolist():
        raw = info.filename.replace("\\", "/")
        if raw.startswith("/") or ":" in raw.split("/")[0]:
            raise ProtocolError(f"包内成员是绝对路径（拒收）: {info.filename}")
        target = (dest / raw).resolve()
        if not str(target).startswith(str(dest)):
            raise ProtocolError(f"包内成员越界（zip-slip，拒收）: {info.filename}")
        names.append(raw)
    zf.extractall(dest)
    return names


def stage_option_weights(root: str | Path) -> str:
    """把包根的 `option_weights.json` 铺回计划里 `--option-weights` 那条相对路径。

    为什么需要它：计划模板里的 `--option-weights` 是**导出机**的相对路径，而云机的 bun cwd 是
    TS 运行时树（`nn-training/weights/**` 不在任何一棵代码树里）—— 不铺回去就是每局 ENOENT。
    铺到 job 根之后，`scratch.mirror_inputs` 会把它镜像进本地盘执行根，`_exec_argv` 再把
    `--option-weights` 绝化到那里。幂等：同字节不重写。

    返回落点（`""` = 包里没有这份可选件，或计划里根本没有这条旗标）。路径越界（绝对 / `..`）
    一律不铺（包是不可信输入）。
    """
    root_p = Path(root)
    staged = root_p / OPTION_WEIGHTS_NAME
    if not staged.is_file():
        return ""
    try:
        plan = json.loads((root_p / PLAN_NAME).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ""
    rel = ""
    for argv in plan.get("argv_template") or []:
        try:
            rel = str(argv[argv.index("--option-weights") + 1])
            break
        except (ValueError, IndexError):
            continue
    rel_p = Path(rel)
    if not rel or rel_p.is_absolute() or ".." in rel_p.parts:
        return ""
    dst = root_p / rel_p
    raw = staged.read_bytes()
    if not dst.is_file() or dst.read_bytes() != raw:
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(raw)
    return str(dst)


def read_bundle_index(zip_path: str | Path) -> dict:
    """读包索引（不落盘）——导入前先看清楚这是哪个 run 的哪一段。"""
    p = Path(zip_path)
    if not p.exists():
        raise ProtocolError(f"任务包不存在: {p}")
    try:
        with zipfile.ZipFile(p) as zf:
            idx = json.loads(zf.read(BUNDLE_INDEX).decode("utf-8"))
    except KeyError as e:
        raise ProtocolError(f"不是任务包（缺 {BUNDLE_INDEX}）: {p}") from e
    except (ValueError, zipfile.BadZipFile) as e:
        raise ProtocolError(f"任务包损坏（不是合法 zip/json）: {p}: {e}") from e
    if not isinstance(idx, dict) or idx.get("magic") != BUNDLE_MAGIC:
        raise ProtocolError(f"任务包身份不符（magic != {BUNDLE_MAGIC}）: {p}")
    if int(idx.get("proto", -1)) != BUNDLE_PROTO:
        raise ProtocolError(f"任务包 proto={idx.get('proto')!r} != {BUNDLE_PROTO}")
    return idx


def import_bundle(zip_path: str | Path, dest: str | Path) -> dict:
    """把任务包铺成**可直接续跑的产物目录**，返回句柄 dict。

    布局与 `remote/artifacts.py` 的约定完全一致（`plan.json` + `manifest.json` + `it-NNN/`），
    所以导入之后 `python -m remote.run_loop --artifacts <dest>` 就能接着跑——不需要 hub、
    不需要仓、不需要装依赖（`code.zip` 与 `ts_code.zip` 都在包里）。
    """
    idx = read_bundle_index(zip_path)
    root = Path(dest)
    root.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path) as zf:
        names = safe_extract_zip(zf, root)
    parts = idx.get("parts") or {}
    for name in (*DATA_PARTS, *OPTIONAL_PARTS):
        want = parts.get(name)
        f = root / name
        if want is None:
            if name in DATA_PARTS:
                raise ProtocolError(f"任务包缺件: {name}")
            continue
        if not f.exists():
            raise ProtocolError(f"任务包索引声明了 {name}，解压后却不在: {f}")
        raw = f.read_bytes()
        if sha256_bytes(raw) != want.get("sha256") or len(raw) != int(want.get("bytes", -1)):
            raise ProtocolError(
                f"{name} 与索引不符（搬运截断/损坏？）——拒收，不跑任何一局"
            )
    # ★ 2026-10-11 事故（x24-stack5）：这里曾经把起点铺到 `it-{idx["it"]}`，而 `idx["it"]`
    # = `manifest.it` = 本段**要跑的第一轮**（`:182`）——不是起点那一轮。于是同一个「起点」
    # 被两份不同的定位逻辑各铺一次（本处 `it-001` + `plan_handoff._seed_start_checkpoint` 的
    # `it-000`），补传腿先把无账本行的那一份推上 hub、hub 首写锁定 ⇒ 真 it1 永不到岸。
    # ⇒ **起点只有一个事实源：`plan["start_it"]`**，播种归 `_seed_start_checkpoint`（跑起
    # 来之前铺，见该函数的 docstring）；导入只负责把包里的件解到产物目录。
    init_p = root / "init_weights.json"
    # TS 运行时树：解成 `ts_code/`（`run_standalone` 的 `ensure_ts_cache_layout` 认这个目录），
    # 同时保留 zip 原件——`run_job` 的 preloaded 直接吃 zip 字节（省一次解压重打）。
    ts_zip = root / "ts_code.zip"
    tree = root / TS_TREE_NAME
    if ts_zip.exists() and not tree.is_dir():
        tree.mkdir(parents=True, exist_ok=True)
        try:
            with zipfile.ZipFile(ts_zip) as zf:
                safe_extract_zip(zf, tree)
        except zipfile.BadZipFile as e:
            # 没有可用的运行时 = 跑不了一局：宁可现在响亮拒收，别等跑到 rollout 才炸。
            raise ProtocolError(
                f"ts_code.zip 不是合法 zip（包损坏/搬运截断？）——云机无法跑 rollout: {e}"
            ) from e
    with open(root / BUNDLE_INDEX, "w", encoding="utf-8") as fh:
        json.dump(idx, fh, ensure_ascii=False, indent=1)
    # 导入即把 option 权重铺回计划要读的位置（缺件 = 非 option-low 包，无动作）。
    staged_option = stage_option_weights(root)
    return {
        "artifacts_dir": str(root),
        "run_id": idx.get("run_id", ""),
        # ★ 曾经这里回一份 `"it": idx["it"]`，读起来像「起点那一轮」而实际是 `manifest.it`
        # （差一）——零读者的误导线，随事故一并删掉。
        "end_it": int(idx.get("end_it", 0) or 0),
        "plan": str(root / PLAN_NAME),
        "manifest": str(root / "manifest.json"),
        "init_weights": str(init_p),
        "code_zip": str(root / CODE_NAME),
        "ts_code_zip": str(ts_zip) if ts_zip.exists() else "",
        "ts_code_tree": str(tree) if tree.is_dir() else "",
        "option_weights": staged_option,
        "hub_url": str(idx.get("hub_url", "") or ""),
        "parts": sorted(set(names)),
    }


# ------------------------------------------------------------------ CLI


def main(argv: list[str] | None = None) -> int:
    """`python -m remote.bundle import <zip> --dest <dir>`：云机侧唯一的入口。

    导出侧不在这里：任务的 manifest 必须由**训练侧**（课程/超参/血缘的解析者）生成，
    拿一个不含 args 的 CLI 去重造它等于造第二份真相——导出是 trainer 的 `--export-bundle`。
    """
    ap = house_parser(description="battle2 全离线任务包（导入）")
    sub = ap.add_subparsers(dest="cmd", required=True)
    imp = sub.add_parser("import", help="把任务包铺成可直接续跑的产物目录")
    imp.add_argument("zip", help="任务包 zip")
    imp.add_argument("--dest", required=True, help="产物目录（就地续跑）")
    args = ap.parse_args(argv)

    try:
        idx = read_bundle_index(args.zip)
        print(
            f"[bundle] {idx['run_id']} it{idx['it']} → it{idx['end_it']}"
            f"（commit {str(idx.get('commit', ''))[:12]}，{idx['created_at']}）",
            flush=True,
        )
        got = import_bundle(args.zip, args.dest)
    except ProtocolError as e:
        print(f"[bundle] 导入失败：{e}", file=sys.stderr, flush=True)
        return 1
    print(
        f"[bundle] 已就位：{got['artifacts_dir']}\n"
        f"         下一步： python -m remote.run_loop --artifacts {got['artifacts_dir']}"
        + (f" --hub-url {got['hub_url']}" if got["hub_url"] else ""),
        flush=True,
    )
    return 0


if __name__ == "__main__":
    run_main(main)
