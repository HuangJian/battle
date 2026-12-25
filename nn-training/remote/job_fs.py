"""remote/job_fs.py — worker 的**作业工作区 / 产物落盘 / TAR / git 物化**（S4 第六步之一，2026-09-23）。

从 `remote/worker.py` 搬出来的「本地这一侧怎么摆作业的物料与产物」：`REPO_ROOT` ·
`JOB_DIR_KEEP` + `prune_job_dirs`（工作目录轮转，豁免内容寻址缓存与预取暂存）·
`unpack_opt_tar` / `pack_opt_tar`（opt 快照的 TAR 收放）· `unpack_payload_or_fail`（归档层异常
统一转 `ProtocolError`）· `_persist_result`（结果落盘，回传失败重领时幂等复用）· `_git_head`
（当前 HEAD 读数，给证据/对账用）。

## 为什么它是「底座」

这些函数**零宿主依赖**（不读 worker 的作业状态、不调 `_request`），只依赖 stdlib 与
`common.*` / `remote.prefetch`。它们是 `run_job` 与 `remote/bc_job.py` 的**共同前置**：
`_persist_result` 两处都用，BC 拆出去必须先把这类「非 BC 专属的作业 I/O」放到下面。
依赖方向：`job_fs ← {worker, bc_job}`，与 `http` / `wire` 同形（无环）。

## 注入点

本组**无 monkeypatch 接缝**（全仓对 `prune_job_dirs` / `unpack_payload_or_fail` / `_persist_result`
的引用都是**直接调用**，无 `setattr`）⇒ `worker.py` 的显式转发就够，测试一行不改。
唯一要注意的是 `REPO_ROOT`：它只被 `_git_head` 使用，随组搬迁；
本模块在 `remote/` 下，`Path(__file__).resolve().parent.parent` 与原值同一个 nn-training 根。
"""

from __future__ import annotations

import hashlib
import json
import os
import tarfile
import tempfile
from dataclasses import dataclass, replace
from pathlib import Path

from common.fs import extract_tar_bytes
from common.hashing import sha256_file
from common.protocol import ProtocolError, unpack_payload
from common.scratch import DRAIN_STAGE_SUFFIX
from common.wire_codec import pack_result_v2
from remote.prefetch import PREFETCH_DIR_NAME

__all__ = [
    "CODE_ZIP_CACHE_DIR_NAME",
    "CODE_ZIP_CACHE_KEEP",
    "CODE_ZIP_CACHE_MAX_BYTES",
    "JOB_DIR_KEEP",
    "PAYLOAD_CACHE_DIR_NAME",
    "PAYLOAD_CACHE_KEEP",
    "PAYLOAD_CACHE_MAX_BYTES",
    "REPO_ROOT",
    "RESULT_BACKUP_DIR",
    "_persist_result",
    "backup_failed_result",
    "cache_code_zip",
    "cache_payload",
    "code_zip_cache_path",
    "code_zip_cached",
    "pack_opt_tar",
    "payload_cache_path",
    "payload_cached",
    "prune_code_zip_cache",
    "prune_job_dirs",
    "prune_payload_cache",
    "read_cached_code_zip",
    "read_cached_payload",
    "unpack_opt_tar",
    "unpack_payload_or_fail",
]

REPO_ROOT = Path(__file__).resolve().parent.parent


#: worker 侧保留的 job 目录数（含在跑的本 job）。2026-09-11：c6b 单 job ≈280 MB
#: （600 shard × 439 KB 解包后 + payload 归档 + code.zip），20 轮 ≈5.6 GB。
#: ⚠ hub 侧 keep_iters=3 只轮转本地 it* 与 remote-jobs——**管不到**这里的
#:   /tmp/remote-worker（云）与 tmp/remote-worker-serve（本机 self 节点）。
#: 保留窗口：上一个 job 的 `_result.json` 要留给"回传失败后重领同 job"的幂等路径。
#:
#: 2026-12-08 从 2 提到 4：一次连发 6 个 P3 训练 job 时，`keep=2` 只留下最后两个工作目录，
#: 前 4 个的 `report.json`（产物收集因路径写错而空手）**在云机上被轮转删掉**，只能重跑。
#: 4 个窗口对 `tmp/` 体量无压力，却能把「产物没打回来但源文件还在」的抢救机会留住；
#: 需要更省盘时直接改这个常量（刻意不接 env：G13 不许生产面新增 `os.environ` 直读）。
JOB_DIR_KEEP = 4

# ── payload 内容寻址缓存（plan/minimize-payload.plan.md §4.6 / M5）──────────────
#: 原始 payload 归档（zip/tar.xz）按 `payload_sha256` 存一份；命中即零下载。
#: 目录必须在 `prune_job_dirs` 的豁免名单里，否则每轮都会被当旧 job 目录删掉。
PAYLOAD_CACHE_DIR_NAME = "payload_cache"
#: 保留最近几份 payload。PPO 在线每轮语料不同，命中主要来自重派/重启；2 份覆盖
#: 「同一 job 在 code 更新重部署后再领一次」与「BC/固定语料重复开课」。
PAYLOAD_CACHE_KEEP = 2
#: 字节上限（LRU）。payload 可能远大于 code/opt：单份超上限时仍**保留当前这份**
#: （删了等于每轮重下），只清更旧的；不能让它把 code_cache 的 256MB 预算挤爆。
PAYLOAD_CACHE_MAX_BYTES = 4 * 1024 * 1024 * 1024

#: script job 的 code.zip 原始字节缓存（按 `code_sha256` 内容寻址；2026-12-07 用户口径：
#: 同一份代码的 6 个 job 只传一次）。与 PPO 的 `code_cache/<sha>/`（解包目录）分住两个
#: 名字：script 要的是 zip 原件（`script_job` 自己解到 run_root），不解压。
CODE_ZIP_CACHE_DIR_NAME = "code_zip_cache"
#: 留 4 份：覆盖「改代码前后各一版」+ 一次回滚，单份 ≈2.3MB。
CODE_ZIP_CACHE_KEEP = 4
CODE_ZIP_CACHE_MAX_BYTES = 256 * 1024 * 1024


@dataclass(frozen=True)
class CachePolicy:
    """一份内容寻址缓存的策略（目录 / 日志标签 / 保留规则）。

    把读/写/prune 的 8 参签名收成一个对象（`test_python_shape_budget` 的 >7 参红线）。
    """

    dirname: str
    label: str
    noun: str
    keep: int
    max_bytes: int


_PAYLOAD_POLICY = CachePolicy(
    PAYLOAD_CACHE_DIR_NAME, "payload", "旧语料", PAYLOAD_CACHE_KEEP, PAYLOAD_CACHE_MAX_BYTES
)
_CODE_ZIP_POLICY = CachePolicy(
    CODE_ZIP_CACHE_DIR_NAME, "code.zip", "旧代码包", CODE_ZIP_CACHE_KEEP, CODE_ZIP_CACHE_MAX_BYTES
)


def _cache_path(work_dir: Path, dirname: str, sha: str) -> Path:
    """一份内容寻址缓存的路径（空 sha / 非缓存名字由调用方先挡）。"""
    return Path(work_dir) / dirname / str(sha)


def _read_cache_file(
    work_dir: Path, policy: CachePolicy, sha: str, *, log=lambda _m: None
) -> bytes | None:
    """读缓存并**逐字节校验** `sha256`；损坏则删掉并返回 None（调用方回源下载）。"""
    if not sha:
        return None
    p = _cache_path(work_dir, policy.dirname, sha)
    try:
        raw = p.read_bytes()
    except OSError:
        return None
    if hashlib.sha256(raw).hexdigest() != str(sha):
        log(f"{policy.label} cache {str(sha)[:12]}… 内容与 sha 不符（损坏）——删除并回源")
        try:
            p.unlink()
        except OSError:
            pass
        return None
    try:
        os.utime(p, None)  # LRU：命中即抬 mtime
    except OSError:
        pass
    return raw


def payload_cache_path(work_dir: Path, sha: str) -> Path:
    """payload 缓存文件路径（空 sha / 非缓存名字由调用方先挡）。"""
    return _cache_path(work_dir, PAYLOAD_CACHE_DIR_NAME, sha)


def payload_cached(work_dir: Path, sha: str) -> bool:
    """缓存文件**在不在**（探针用；损坏由 `read_cached_payload` 校验并删除）。"""
    if not sha:
        return False
    try:
        return payload_cache_path(work_dir, sha).is_file()
    except OSError:
        return False


def read_cached_payload(work_dir: Path, sha: str, *, log=lambda _m: None) -> bytes | None:
    """读 payload 缓存（校验见 `_read_cache_file`）。"""
    return _read_cache_file(work_dir, _PAYLOAD_POLICY, sha, log=log)


def code_zip_cache_path(work_dir: Path, sha: str) -> Path:
    """script job 的 code.zip 缓存路径（键 = `code_sha256`）。"""
    return _cache_path(work_dir, CODE_ZIP_CACHE_DIR_NAME, sha)


def code_zip_cached(work_dir: Path, sha: str) -> bool:
    """code.zip 缓存**在不在**（探针用；损坏由 `read_cached_code_zip` 校验并删除）。"""
    if not sha:
        return False
    try:
        return code_zip_cache_path(work_dir, sha).is_file()
    except OSError:
        return False


def read_cached_code_zip(
    work_dir: Path, sha: str, *, log=lambda _m: None
) -> bytes | None:
    """读 code.zip 缓存（校验见 `_read_cache_file`）。"""
    return _read_cache_file(work_dir, _CODE_ZIP_POLICY, sha, log=log)


def _write_cache_file(
    work_dir: Path,
    policy: CachePolicy,
    sha: str,
    raw: bytes,
    *,
    log=lambda _m: None,
) -> bool:
    """把**已校验过**的字节写进内容寻址缓存（原子替换 + LRU）。

    写入前再核一次 `sha256(raw)`：调用方传错 sha 时宁可不缓存，也不让坏字节占住
    这个键（下一次命中会把错误带进训练/执行）。
    """
    sha = str(sha or "")
    if not sha or not raw:
        return False
    if hashlib.sha256(raw).hexdigest() != sha:
        log(f"{policy.label} cache 拒绝写入：字节 sha 与键 {sha[:12]}… 不符")
        return False
    d = _cache_path(work_dir, policy.dirname, sha).parent
    p = _cache_path(work_dir, policy.dirname, sha)
    try:
        d.mkdir(parents=True, exist_ok=True)
        if p.is_file():
            try:
                if sha256_file(p) == sha:
                    os.utime(p, None)
                    _prune_cache_dir(work_dir, policy, pin=sha, log=log)
                    return True
            except OSError:
                pass
            try:
                p.unlink()
            except OSError:
                pass
        fd, tmp_name = tempfile.mkstemp(prefix=f".{sha[:12]}-", suffix=".tmp", dir=d)
        try:
            with os.fdopen(fd, "wb") as fh:
                fh.write(raw)
            os.replace(tmp_name, p)
        finally:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
    except OSError as e:
        log(f"{policy.label} cache 写失败（{type(e).__name__}: {e}）——下一轮重下")
        return False
    _prune_cache_dir(work_dir, policy, pin=sha, log=log)
    return True


def cache_payload(
    work_dir: Path,
    sha: str,
    raw: bytes,
    *,
    log=lambda _m: None,
) -> bool:
    """把 payload 原始字节写进内容寻址缓存（语义见 `_write_cache_file`）。"""
    return _write_cache_file(work_dir, _PAYLOAD_POLICY, sha, raw, log=log)


def cache_code_zip(
    work_dir: Path,
    sha: str,
    raw: bytes,
    *,
    log=lambda _m: None,
) -> bool:
    """把 script job 的 code.zip 原始字节写进内容寻址缓存（键 = `code_sha256`）。"""
    return _write_cache_file(work_dir, _CODE_ZIP_POLICY, sha, raw, log=log)


def _prune_cache_dir(
    work_dir: Path,
    policy: CachePolicy,
    *,
    pin: str = "",
    log=lambda _m: None,
) -> int:
    """内容寻址缓存按 mtime **最旧先丢**，同时受份数与字节上限约束。

    `pin`（当前 sha）永不删除：刚写完/刚命中的这一份删掉，下一轮立刻重下。
    单份超上限时保留 pin 并响亮说明配额没兑现——静默删掉当前这一份比超限更贵。
    """
    d = Path(work_dir) / policy.dirname
    if not d.is_dir():
        return 0
    try:
        entries: list[tuple[float, int, Path]] = []
        for p in d.iterdir():
            if not p.is_file() or p.name.startswith(".") or p.name.endswith(".tmp"):
                continue
            try:
                entries.append((p.stat().st_mtime, int(p.stat().st_size), p))
            except OSError:
                continue
    except OSError:
        return 0
    total = sum(e[1] for e in entries)
    entries.sort(key=lambda t: t[0])
    keep_n = max(1, int(policy.keep))
    limit = int(policy.max_bytes)
    removed = 0
    for _mtime, nbytes, p in entries:
        if len(entries) - removed <= keep_n and total <= limit:
            break
        if pin and p.name == str(pin):
            continue
        try:
            p.unlink()
        except OSError:
            continue
        removed += 1
        total -= nbytes
    if removed:
        log(
            f"{policy.label} cache prune: 丢 {removed} 份{policy.noun}"
            f"（保留 {len(entries) - removed} 份，"
            f"合计 {total / 1048576:.0f}MB / 上限 {limit / 1048576:.0f}MB）"
        )
    if total > limit and pin:
        log(
            f"{policy.label} cache: 当前份仍 {total / 1048576:.0f}MB 超上限 "
            f"{limit / 1048576:.0f}MB（当前份不可删；其余旧份已清）"
        )
    return removed


def prune_payload_cache(
    work_dir: Path,
    *,
    keep: int = PAYLOAD_CACHE_KEEP,
    max_bytes: int = PAYLOAD_CACHE_MAX_BYTES,
    pin: str = "",
    log=lambda _m: None,
) -> int:
    """payload 缓存的 LRU 清理（语义见 `_prune_cache_dir`）。"""
    policy = replace(_PAYLOAD_POLICY, keep=keep, max_bytes=max_bytes)
    return _prune_cache_dir(work_dir, policy, pin=pin, log=log)


def prune_code_zip_cache(
    work_dir: Path,
    *,
    keep: int = CODE_ZIP_CACHE_KEEP,
    max_bytes: int = CODE_ZIP_CACHE_MAX_BYTES,
    pin: str = "",
    log=lambda _m: None,
) -> int:
    """code.zip 缓存的 LRU 清理（语义见 `_prune_cache_dir`）。"""
    policy = replace(_CODE_ZIP_POLICY, keep=keep, max_bytes=max_bytes)
    return _prune_cache_dir(work_dir, policy, pin=pin, log=log)


def _persist_result(work_dir: Path, jid: str, result: dict) -> None:
    """结果落盘 _result.json：回传失败后重领同 job 时直接复用，不重算 PPO。"""
    rpath = work_dir / jid / "_result.json"
    rpath.parent.mkdir(parents=True, exist_ok=True)
    rpath.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")


#: 回传失败备份的目录名（在 `<job_dir>/` 下）——`prune_job_dirs` 只看 `work_dir` 下的**job 目录**，
#: 所以它在 job 目录内部，随 job 目录一起回收（不需要新的豁免/保留策略）。
RESULT_BACKUP_DIR = "backup"


def backup_failed_result(
    work_dir: Path,
    jid: str,
    result: dict,
    *,
    it: int = 0,
    log=lambda msg: None,
) -> Path | None:
    """回传失败时把**失败的那一份**复制到 `<job_dir>/backup/`（`plan/rollout-topup-fastpath` §3.6）。

    为什么落的是**线上体**（`pack_result_v2` 的字节，与 POST 发出去的那份逐字节相同）：
    恢复 = 原样重发（一个 POST，`Content-Type = WIRE_V2_CONTENT_TYPE`），不需要重跑 PPO、
    也不需要任何翻译层。文件名带 `it`/`jid`/`sha256`（前 16 位）⇒ 不看内容就知道是谁的哪一轮、
    字节变没变。原子落盘（临时名 + `os.replace`）⇒ 半个文件不会被误当完整备份。

    三条纪律（§3.6）：① **绝不抛**（写不成只 WARN）——它是最后一米的保险，
    不能反过来把收尾搞挂；② **不改 job 状态**（备份不是回传，hub 不知道它存在）；
    ③ **不进任何门禁**（判据/DoD 不看它）。

    ⚠ 已知边界：同一 job **被重领**时 `remote/download.py` 会清场重建 job 目录 ⇒ 这一份随之消失——
    它是一个**恢复窗口**，不是永久档案（要跨重领留存得另立位置与自己的保留策略）。
    """
    dst: Path | None = None
    tmp: Path | None = None
    try:
        body = pack_result_v2(result)
        sha = hashlib.sha256(body).hexdigest()
        d = Path(work_dir) / str(jid) / RESULT_BACKUP_DIR
        d.mkdir(parents=True, exist_ok=True)
        dst = d / f"it{int(it)}-{jid}-{sha[:16]}.result.v2"
        tmp = dst.with_name(f"{dst.name}.tmp-{os.getpid()}")
        tmp.write_bytes(body)
        os.replace(tmp, dst)
        tmp = None
    except BaseException as e:  # 含沙箱删除守卫/ENOSPC：备份尽力而为，绝不外溢
        log(f"WARN 结果备份没写成（{type(e).__name__}: {e}）——只丢备份，不改本 job 状态")
        return None
    finally:
        if tmp is not None:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
    log(f"回传失败的结果已备份：{dst}")
    return dst


def prune_job_dirs(
    work_dir: Path, keep: int = JOB_DIR_KEEP, log=lambda msg: None
) -> int:
    """按 mtime 保留最近 `keep` 个 job 目录，其余删除。返回删除个数。

    只动 work_dir 下的 job 目录（按 jid 命名），**跳过 code_cache / blob_cache /
    ts_code_cache / prefetch**（内容寻址缓存按 sha 复用；`prefetch/` 是 P2 的软持有暂存区，
    删掉 = 下一轮预取白做）。删除失败（占用/沙箱保护）跳过，不抛。

    ⚠ 新增内容寻址缓存目录时必须加进这份豁免名单（2026-09-17 M2 事故：`blob_cache`
    漏了名单 → 每轮被当旧 job 目录删掉 → 缓存永远未命中，而现象看起来是「协议没生效」）。

    ★ 2026-10-08（plan/rollout-local-scratch §2 P0-3，评审 F1）：搬回的**暂存根**
    （`<job_dir>__drain__/`，住 job 目录**隔壁**所以不在真 job 目录里）也在本函数视野里。
    不豁免它就会被算成一个 job 目录，把 keep-2 窗口挤掉一个真 job（而那个的 `_result.json`
    正是「回传失败后重领同 job」幂等路径要用的）⇒ 按后缀豁免。

    ★★ 2026-10-15（真机事故）：**保序键是目录 mtime ⇒ 它同时是一条调用方契约**。
    「最近用过」必须体现在 mtime 上，否则**调用方正在处理的那个目录会被自己删掉**。
    踩过的那次：`remote/download.py::_adopt_staged` 用 `staged.rename(job_dir)` 搬入预取产物，
    而 `rename` 不刷新 mtime（停在预取解包那一刻），工作区里别的 job 目录又都被收尾写入
    （`_persist_result` 落 `<job_dir>/_result.json`）抬到了"刚刚" ⇒ 当前这份最旧、被当场删。
    ⇒ **任何搬入/复用一个 job 目录的调用点，都必须让它 mtime = now 再来这里**
    （download.py 里就是那样做的；字节路径靠 `mkdir` 天然满足）。回归：
    `tests/remote/test_download_split.py::test_staged_adopt_refreshes_mtime_so_prune_cannot_evict_the_current_job_dir`。
    """
    try:
        dirs = [
            d
            for d in work_dir.iterdir()
            if d.is_dir()
            and not d.name.endswith(DRAIN_STAGE_SUFFIX)
            # `course_cache`（R0/M0，2026-10-14）：**身份映射**（+ 它引用的那两份本机 f32 副本）
            # 是**状态**不是缓存——给了 `--cache-dir` 时它不在本函数视野里（住持久根），
            # 没给时它落在 work_dir ⇒ 不豁免就会被当旧 job 目录删掉（与 2026-09-17
            # `blob_cache` 漏项同型：现象看起来像“协议没生效”）。
            and d.name
            not in (
                "code_cache",
                "blob_cache",
                "ts_code_cache",
                "course_cache",
                CODE_ZIP_CACHE_DIR_NAME,
                PAYLOAD_CACHE_DIR_NAME,
                PREFETCH_DIR_NAME,
            )
        ]
    except OSError:
        return 0
    if len(dirs) <= keep:
        return 0
    dirs.sort(key=lambda d: d.stat().st_mtime, reverse=True)
    from common.platform_utils import rmtree_best_effort

    removed = 0
    for d in dirs[keep:]:
        try:
            # 计数必须挂在返回值上（与 biz/workdir_sweep 同策略）：沙箱删除保护拦截
            # 时 rmtree_best_effort 返回 False，无条件 +1 会把没删掉的也算进 n。
            if rmtree_best_effort(d, ignore_errors=True):
                removed += 1
        except BaseException as e:  # 含 SystemExit：沙箱删除守卫会打死调用线程
            log(f"prune: 跳过 {d.name}（{type(e).__name__}）")
    # ★ 2026-10-30（用户口径「准备完成行只留必要读数」）：**不进人读的那一行**——
    # 「删 N 个旧 job 目录」是每轮都在发生的家务事（keep=2 ⇒ 稳态每轮删 1 个），
    # 打进「准备完成」那行就是每轮一句重复。**计数进机器可读的 wire 账**
    # （`wire.prune_dirs`）——人读的那一行只留「这一轮要回答的事」。
    # 真正的异常（某个目录删不掉）仍然响亮记日志（上面那句 `prune: 跳过 …`）。
    return removed


def unpack_payload_or_fail(payload_path, job_dir) -> tuple[dict, list[str]]:
    """解包 payload；**内容决定性**失败统一转 `ProtocolError`（重认领不会自愈）。

    ★ 2026-09-21（plan/accident.plan.md §4 根因）：`worker_loop` 的 `except Exception`
    分支把「解包失败」一律当瞬态重认领 ⇒ 同一份字节每 5 分钟复现一次、零告警，空转
    3.5 小时（实测：**完好** tar.xz 被 `zipfile.is_zipfile` 启发式误判成 zip ⇒
    BadZipFile；job 永不回传，训练侧只看到 3×1800s 超时）。归档层异常在这里就转
    `ProtocolError`：该分支早已有 `report_job_failure` → hub 落终局 failed → 训练侧
    `JobFailedError` 停腿（整条链现成，不必改循环）。

    只转**归档/内容**类异常；网络/远端关闭那类真瞬态仍走 `except Exception` 重认领
    （`OSError` 刻意不在这里吞——磁盘/权限类也可能瞬时）。
    """
    import zipfile

    try:
        return unpack_payload(payload_path, job_dir)
    except ProtocolError:
        raise
    except (zipfile.BadZipFile, tarfile.TarError, EOFError) as e:
        raise ProtocolError(
            f"payload 归档不可读（内容决定性，重领同一份字节不会自愈）：{type(e).__name__}: {e}"
        ) from e


def unpack_opt_tar(tar_bytes: bytes, dest: Path) -> None:
    """opt_init base64 tar → dest。兼容 3.10（无 filter 参数）。

    唯一实现见 `common.fs.extract_tar_bytes`（与 `remote/hub_client._extract_tar`
    原是同款孪生，两侧都写了「Python < 3.12 无 filter」这条注释）。
    """
    extract_tar_bytes(tar_bytes, dest)


def pack_opt_tar(src_dir: Path) -> bytes:
    """ppo_save 目录 → tar bytes（回传用）。

    H5（review-hy）：**不打 state.json**——state.json 里的 numpy RNG 状态从未被读取
    （worker 每次按 per-job 种子重播，D5 自洽），tar 里躺着死数据只会误导。

    ★ 2026-09-24（opt-blob-diet，plan/opt-blob-diet.plan.md §2.1-1）：**只打 `opt.pt`**。
    `model.pt` 从此不进 tar —— 它与同一个 POST 里的 `result.weights_json` 是**同一份权重**，
    只是传了两遍（实测 268,996 B/轮 = 上行的 35.4%）。权重改走内容寻址的 `init` blob
    （sha = `manifest.init_weights_fp`），模型恢复读 worker 自己解析出来的
    `job_dir/init_weights.json`（见 `resolve_init_weights`）。

    Adam 动量（`opt.pt`）是本 tar 的**唯一**成员：它是跨轮续跑真正需要的、**每轮必变**的
    状态。红线（minimize-payload §1.3-1）：不得量化/降质/裁剪。

    ⚠ **形状是与 hub 的同一份契约**：`run_job` 的 restore 段按「有没有 `model.pt`」分流
    （有 = 旧形状走 legacy 路径，无 = 新形状读 `init_weights.json`），所以本函数的成员
    集合与那条分流**必须同 commit 改**（§5 E1+E2 的硬约束）。
    """
    import io

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:") as tf:
        p = src_dir / "opt.pt"
        if p.exists():
            tf.add(p, arcname="opt.pt")
    return buf.getvalue()
