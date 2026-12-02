"""hub/job_code_refresh.py — hub 重启后把**已发布、未回传结果**的 job 代码刷新到当前快照。

## 为什么要有它

`code.zip` / `ts_code.zip` 是**发布那一刻**从集群快照复制进 `<job_root>/<jid>/` 的
（`remote/hub_publish.py::_publish_commit`），manifest 里冻结了 `code_sha256` /
`ts_code_sha256`。hub 重启会重打一份新快照（`hub/boot.py::_ensure_code_snapshot`），
但**重启前已发布**的 job 目录仍指向旧代码；worker 领到它就会跑旧包。用户口径
（2026-12-02）：「hub 重启后，已发布但未回传结果的 ppo job，要更新使用最新打包的代码」。

## 边界（刻意不做）

* **不动已回传结果的 job**（`result/result.json` 存在）与**确定性失败**的 job
  （`fail.json` 存在）——前者的读数来自旧代码，改文件只会制造不一致；后者要等重发布。
* **不动 BC job**（kind=bc）：它的代码/权重契约与 PPO 腿不同，刷新收益不明。
* **不重算 job_id**：`code_sha256` 不在幂等键里（`common/job_identity.py`），刷新后
  目录名仍是同一个 job，账本/租约/结果路径全不动。
* **不猜**：manifest 没有 `code_sha256` 的旧 job 跳过（没有校验键就不知道 worker 会
  拿什么对账）；快照缺失时由调用方整段跳过（本模块不自行打包）。

## 写入顺序

先原子替换 zip、再原子替换 manifest。两步之间崩溃的窗口里「新 zip + 旧 sha」会让
worker 判传输损坏并重下（可自愈）；下次 hub 启动本函数会看到 sha 不符再补一遍。
反向（先 manifest）会留下「新 sha + 旧 zip」的持久错配，故不取。
"""

from __future__ import annotations

import json
import os
import shutil
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Protocol

from common.protocol import FAIL_NAME


class SnapshotLike(Protocol):
    """`remote.code_snapshot.CodeSnapshot` 里本模块要用的四面（结构化，免 import remote）。

    用只读 property 而不是可写属性：`CodeSnapshot` 是冻结/只读形状，可写属性协议对不上
    （mypy：expected settable variable, got read-only attribute）。
    """

    @property
    def zip_path(self) -> Path: ...

    @property
    def sha256(self) -> str: ...

    @property
    def ts_zip_path(self) -> Path | None: ...

    @property
    def ts_sha256(self) -> str: ...


def _atomic_copy(src: Path, dst: Path) -> None:
    tmp = dst.with_name(f".{dst.name}.{os.getpid()}.tmp")
    shutil.copy2(src, tmp)
    os.replace(tmp, dst)


def _atomic_json(path: Path, data: dict) -> None:
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def _is_unresulted(jd: Path) -> bool:
    """「未回传结果」的判据：结果不在、确定性失败也不在（换代码救不活失败单）。"""
    return not (jd / "result" / "result.json").exists() and not (jd / FAIL_NAME).exists()


def refresh_unresulted_job_code(
    job_roots: Mapping[str, Path],
    snapshot: SnapshotLike,
    *,
    log: Callable[[str], None],
) -> dict[str, int]:
    """逐课扫 job 目录；返回 `{updated, skipped}`（幂等，可重复调用）。"""
    code_src = Path(snapshot.zip_path)
    code_sha = str(snapshot.sha256 or "")
    ts_src = Path(snapshot.ts_zip_path) if snapshot.ts_zip_path else None
    ts_sha = str(snapshot.ts_sha256 or "")
    counts = {"updated": 0, "skipped": 0}
    if not code_sha or not code_src.is_file():
        log(f"WARN: 集群快照 code.zip 不可用（{code_src}）——跳过未回传 job 的代码刷新")
        return counts
    for course, root in job_roots.items():
        if not root.is_dir():
            continue
        for jd in sorted(p for p in root.iterdir() if p.is_dir()):
            mf = jd / "manifest.json"
            if not mf.is_file() or not _is_unresulted(jd):
                counts["skipped"] += 1
                continue
            try:
                m = json.loads(mf.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                counts["skipped"] += 1
                continue
            if not isinstance(m, dict) or str(m.get("kind") or "ppo") not in ("ppo", "iter"):
                counts["skipped"] += 1
                continue
            if not m.get("code_sha256"):
                counts["skipped"] += 1
                continue
            changed: list[str] = []
            try:
                if str(m.get("code_sha256")) != code_sha or not (jd / "code.zip").is_file():
                    _atomic_copy(code_src, jd / "code.zip")
                    m["code_sha256"] = code_sha
                    changed.append(f"code={code_sha[:12]}")
                if (
                    ts_src is not None
                    and ts_sha
                    and m.get("ts_code_sha256")
                    and (str(m.get("ts_code_sha256")) != ts_sha or not (jd / "ts_code.zip").is_file())
                ):
                    _atomic_copy(ts_src, jd / "ts_code.zip")
                    m["ts_code_sha256"] = ts_sha
                    changed.append(f"ts_code={ts_sha[:12]}")
            except OSError as e:
                log(f"WARN: {course}/{jd.name[:8]}: 代码刷新失败（{e}）——保留旧件")
                counts["skipped"] += 1
                continue
            if not changed:
                counts["skipped"] += 1
                continue
            try:
                _atomic_json(mf, m)
            except OSError as e:
                log(f"WARN: {course}/{jd.name[:8]}: manifest 回写失败（{e}）——下次启动重试")
                counts["skipped"] += 1
                continue
            counts["updated"] += 1
            log(f"[code-refresh] {course}/{jd.name[:8]}: {', '.join(changed)}（未回传结果）")
    log(
        f"[code-refresh] 未回传 job 代码刷新：{counts['updated']} 更新 / "
        f"{counts['skipped']} 跳过（快照 code={code_sha[:12]}…）"
    )
    return counts
