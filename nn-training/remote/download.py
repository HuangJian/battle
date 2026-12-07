"""remote/download.py — worker 的**下载簇**（S4 第七刀，2026-09-23）。

从 `remote/worker.py` 搬出来的「把 hub 上的物料取到本地」：`_progress_logger`（进度行工厂）·
`download_payload` / `download_code` / `download_ts_code` / `download_blob`（四类 GET，
缺省 P1、带空闲超时与进度行）· `_cache_blob` / `resolve_blob`（内容寻址 blob 缓存 +
安全阀：manifest 带 sha 且取不到就**响亮失败**，绝不静默退回 warm-start）。

## 「物料落地三兄弟」（S4 第十二刀，2026-09-24）

取字节与**把它摆好**是同一件事的两半，三个兄弟现在住一起（`_ensure_*`，各返回一个
`NamedTuple` 说明「摆到哪儿了」）：

| 兄弟 | 物料 | 落地到 |
|---|---|---|
| `_ensure_payload` | payload.tar.xz | 清场重建 `work_dir/<jid>/` + 解出 shard 目录 |
| `_ensure_code` | code.zip | `code_cache/<sha>/` + `sys.path[0]`（内容寻址，跨课复用） |
| `ensure_ts_code` | TS 运行时 zip | `ts_code_cache/<sha>/`（bun 的 cwd，**另一棵树**） |

三者同规：按 sha 内容寻址 + tmp 原子改名 + sha 不匹配 ⇒ `RetryableError`（传输损坏，
重下可修复，不是内容决定性失败）。放在一起的理由不是「都跟下载有关」，而是它们的
**判据同源**——谁改其中一条的失败语义，另两条必然要跟着改。

## 依赖方向

`download → {http, wire, bulk_sched, job_fs}`（全向下，DAG）：下载走 `remote.http._get_with_retry`
（退避重试 + 低速重抽 + 传输账），零字节命中记 `remote.wire._wire_hit`，P1 优先级取
`remote.bulk_sched.BULK_P1_CRITICAL`，超时阈值取 `remote.http.BODY_*`（单一定义）；
作业物料 I/O（`JOB_DIR_KEEP` / `prune_job_dirs` / `unpack_payload_or_fail`）取 `remote.job_fs`。
**不** import `remote.worker`（`worker` 用自别名转发回来）。

## 注入点（S4 第十二刀后重划）

`download_*` 的调用点分三档，**patch 目标随实现走**：

1. **组内**（`resolve_blob` → `download_blob`、`ensure_ts_code` → `download_ts_code`、
   `_ensure_payload` → `download_payload`、`_ensure_code` → `download_code`）⇒ 全部解析在
   **本模块**，测试必须 patch `remote.download.*`。第十二刀把物料落地整段搬进本模块之后，
   **`payload` / `code` 两个下载函数**的调用点也归到了这一档。
2. **`job_round._prefetch_fill`**（第十刀搬走的预取填充器）⇒ patch `remote.job_round.*`。
3. **`remote.worker`**：宿主 `run_job` 现在自己读的只有**物料落地三兄弟**
   （`_ensure_payload` / `_ensure_code` / `ensure_ts_code`）——`download_*` / `_cache_blob` /
   `resolve_blob` / `_progress_logger` 在 `worker` 命名空间**已无读者**，那些转发仍留着是因为
   tests 把 `remote.worker` 当**取名字的入口**直接调（名字是契约，位置不是）；但它们**不再是注入点**
   ——`monkeypatch.setattr(worker, "download_payload", …)` 会静默失效（这正是
   `tests/remote/test_remote_ppo.py` 的缓存命中用例要交给本模块的原因）。
"""

from __future__ import annotations

import hashlib
import os
import sys
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, NamedTuple, Protocol

import remote.course_cache as course_cache
import remote.weights_standard as weights_standard
from common.logutil import kb, secs, tag_logger
from common.ports import FetchPair
from common.protocol import (
    BLOB_INIT,
    BLOB_OPT,
    BLOB_REF,
    KIND_SCRIPT,
    PAYLOAD_NAME,
    ProtocolError,
    RetryableError,
    decode_opt_tar,
    is_content_sha,
)
from remote.bulk_sched import BULK_P1_CRITICAL
from remote.http import (
    BODY_IDLE_TIMEOUT_SEC,
    BODY_TOTAL_TIMEOUT_SEC,
    WireGet,
    _get_with_retry,
)
from remote.job_fs import (
    JOB_DIR_KEEP,
    cache_code_zip,
    cache_payload,
    prune_job_dirs,
    read_cached_code_zip,
    read_cached_payload,
    unpack_payload_or_fail,
)
from remote.wire import _wire_hit

#: 取整份字节的端口（P0-8，2026-11-28）：编排层只碰 `FETCH.get(…)`，
#: 测试替掉它就不必伪造 `_get_with_retry` 的重试/重抽/记账细节。
FETCH: FetchPair = FetchPair(get=_get_with_retry)

#: 行日志：格式/时间戳只走 `common/logutil`（`[HH:MM:SS] [tag] msg`）。
_log = tag_logger("worker", lambda: time)

__all__ = [
    "CODE_CACHE_MAX_BYTES",
    "WEIGHT_SOURCES",
    "CodeLanded",
    "PayloadLanded",
    "_cache_blob",
    "_cache_produced_weights",
    "_ensure_code",
    "_ensure_payload",
    "_progress_logger",
    "anchor_shas",
    "download_blob",
    "download_blobs",
    "download_code",
    "download_payload",
    "download_ts_code",
    "ensure_script_payload",
    "ensure_ts_code",
    "parse_blob_batch",
    "prune_caches",
    "resolve_blob",
    "resolve_blobs_batch",
    "resolve_init_weights",
]


def _progress_logger(label: str, log: Any):
    """进度行工厂：`job X: payload 下载中 3.20 MB / 4.85 MB (66%) 用时 12s（270 KB/s）`。"""

    def _report(got: int, total: int, elapsed: float) -> None:
        mb = 1024.0 * 1024.0
        rate = (got / elapsed / 1024.0) if elapsed > 0 else 0.0
        pct = f" ({got * 100 // total}%)" if total > 0 else ""
        of = f" / {total / mb:.2f} MB" if total > 0 else ""
        log(f"{label} 下载中 {got / mb:.2f} MB{of}{pct} 用时 {elapsed:.0f}s（{rate:.0f} KB/s）")

    return _report


def download_payload(
    base_url: str,
    token: str,
    jid: str,
    *,
    attempts: int = 3,
    bulk_prio: str = BULK_P1_CRITICAL,
    wire_jid: str = "",
    log=_log,
) -> bytes:
    """取 payload 归档：**分块 + 进度行 + 停滞即断**（2026-09-20 事故的修复面）。

    `wire_jid`：传输账挂给哪个 job（缺省 = 本 job）。预取路径传合成 id，免得一份提前下载
    的账记进「正在跑的那个 job」里——那会让阶段占比把预取时间算成别人的 T_in。

    停滞判据 = 45s 无新字节（`BODY_IDLE_TIMEOUT_SEC`），总预算 300s。原来只有
    一个 `timeout=300` 的整读：隧道/代理中途停滞时，操作员看到的是**几分钟零输出**
    且日志里连一句「失败」都没有（socket 超时的裸异常没有正文）。

    `bulk_prio`（2026-09-22）：开算前的关键下载用缺省 P1；**预取**（软持有）传
    `BULK_P2_PREFETCH`——它必须能在 **P1 关键传输**到达时丢掉半截（`BulkPreemptError`）。
    """
    return FETCH.get(
        WireGet(
            base_url,
            token,
            f"/jobs/{jid}/payload",
            timeout=BODY_TOTAL_TIMEOUT_SEC,
            attempts=attempts,
            log=log,
            idle_timeout=BODY_IDLE_TIMEOUT_SEC,
            total_timeout=BODY_TOTAL_TIMEOUT_SEC,
            progress=_progress_logger(f"job {jid}: payload", log),
            wire_jid=wire_jid or jid,
            wire_seg="payload",
            reroll=True,
            bulk_prio=bulk_prio,
        ),
    )


def download_code(
    base_url: str,
    token: str,
    jid: str,
    *,
    attempts: int = 3,
    log=_log,
) -> bytes:
    # code.zip 同样走隧道（1-3MB）：与 payload 同规的停滞判据与进度行。
    return FETCH.get(
        WireGet(
            base_url,
            token,
            f"/jobs/{jid}/code",
            timeout=120.0,
            attempts=attempts,
            log=log,
            idle_timeout=BODY_IDLE_TIMEOUT_SEC,
            total_timeout=120.0,
            progress=_progress_logger(f"job {jid}: code", log),
            wire_jid=jid,
            wire_seg="code",
            reroll=True,
        ),
    )


def download_ts_code(
    base_url: str,
    token: str,
    jid: str,
    *,
    attempts: int = 3,
    log=_log,
) -> bytes:
    """M3：取 TS 运行时 zip（kind=iter 的节点要用 bun 跑 rollout）。

    代价只付一次：内容寻址缓存（`ts_code_cache/<sha>`）命中后同 sha 永不重下。
    """
    return FETCH.get(
        WireGet(
            base_url,
            token,
            f"/jobs/{jid}/ts_code",
            timeout=BODY_TOTAL_TIMEOUT_SEC,
            attempts=attempts,
            log=log,
            idle_timeout=BODY_IDLE_TIMEOUT_SEC,
            total_timeout=BODY_TOTAL_TIMEOUT_SEC,
            progress=_progress_logger(f"job {jid}: ts_code", log),
            wire_jid=jid,
            wire_seg="ts_code",
            reroll=True,
        ),
    )


def download_blob(
    base_url: str,
    token: str,
    jid: str,
    name: str,
    *,
    attempts: int = 3,
    log=_log,
) -> bytes:
    """M2 B3：取内容寻址 blob（raw opt/ref）。404 = 确定性缺失（响亮失败，非静默降级）。"""
    return FETCH.get(
        WireGet(
            base_url,
            token,
            f"/jobs/{jid}/blob?name={name}",
            timeout=BODY_TOTAL_TIMEOUT_SEC,
            attempts=attempts,
            log=log,
            idle_timeout=BODY_IDLE_TIMEOUT_SEC,
            total_timeout=BODY_TOTAL_TIMEOUT_SEC,
            progress=_progress_logger(f"job {jid}: blob {name}", log),
            wire_jid=jid,
            wire_seg=f"blob:{name}",
            reroll=True,
        ),
    )


def parse_blob_batch(body: bytes) -> dict[str, bytes]:
    """解批量 blob 响应体（`name\\n<len>\\n` + raw 重复）→ `{name: raw}`（纯函数）。

    解析**任一环节不对就抛 ValueError**：调用方据此整批回退到逐个单取。绝不返回「半份」
    ——安全阀那条路（`resolve_blob`）要求 sha 非空时只认内容寻址，半份会被读成全拿到。
    """
    out: dict[str, bytes] = {}
    i = 0
    n = len(body)
    while i < n:
        nl1 = body.find(b"\n", i)
        if nl1 < 0:
            raise ValueError("批量 blob：帧头缺第一个换行")
        name = body[i:nl1].decode("utf-8")
        nl2 = body.find(b"\n", nl1 + 1)
        if nl2 < 0:
            raise ValueError(f"批量 blob：{name!r} 帧头缺长度换行")
        try:
            size = int(body[nl1 + 1 : nl2])
        except ValueError as e:
            raise ValueError(f"批量 blob：{name!r} 的长度字段不是整数") from e
        if size < 0:
            raise ValueError(f"批量 blob：{name!r} 的长度为负")
        end = nl2 + 1 + size
        if end > n:
            raise ValueError(f"批量 blob：{name!r} 声明 {size} 字节但只剩 {n - nl2 - 1}")
        out[name] = body[nl2 + 1 : end]
        i = end
    return out


def download_blobs(
    base_url: str,
    token: str,
    jid: str,
    names: list[str],
    *,
    attempts: int = 3,
    log=_log,
) -> dict[str, bytes]:
    """一次 GET 取多件 blob（plan/aistudio-transfer-hardening §3.4）。

    省的是**建连 + TCP 慢启动**那笔税（不是字节：字节数逐字不变）。
    **任一环节 404/400/解析失败 ⇒ 整批逐个回退** `download_blob` 单取 —— 旧 hub 收到
    逗号名会走 `blob_path` 的未知名 400，所以这条回退链就是「旧 hub 兼容」本身。

    返回的 dict **可能缺键**（某件在 hub 侧不存在）；`resolve_blob` 的安全阀口径不变：
    sha 非空时只认内容寻址，缺件 = 响亮失败，绝不静默 warm-start。
    """
    names = [str(n) for n in names if str(n)]
    if not names:
        return {}
    if len(names) == 1:
        return {names[0]: download_blob(base_url, token, jid, names[0], log=log)}
    try:
        body = FETCH.get(
            WireGet(
                base_url,
                token,
                f"/jobs/{jid}/blob?name={','.join(names)}",
                timeout=BODY_TOTAL_TIMEOUT_SEC,
                attempts=attempts,
                log=log,
                idle_timeout=BODY_IDLE_TIMEOUT_SEC,
                total_timeout=BODY_TOTAL_TIMEOUT_SEC,
                progress=_progress_logger(f"job {jid}: blob {len(names)} 件", log),
                wire_jid=jid,
                wire_seg=f"blob:{'+'.join(names)}",
                reroll=True,
            ),
        )
        return parse_blob_batch(body)
    except Exception as e:
        log(
            f"job {jid}: 批量 blob（{','.join(names)}）取不到（{type(e).__name__}）"
            "——逐个回退单取（旧 hub 或其中一件缺失）"
        )
        out: dict[str, bytes] = {}
        for n in names:
            try:
                out[n] = download_blob(base_url, token, jid, n, log=log)
            except Exception as e2:
                log(f"job {jid}: blob {n} 单取也失败（{type(e2).__name__}）——由调用方按安全阀处置")
        return out


def resolve_blobs_batch(
    *,
    wanted: dict[str, str],
    blob_root: Path,
    jid: str,
    base_url: str,
    token: str,
    preloaded: dict | None,
    log,
) -> dict[str, tuple[bytes, bool, str]]:
    """一次 GET 解析**多件** blob → `{name: (raw, hit, src)}`（plan §3.4 B1）。

    `wanted = {name: sha}`。`sha` 为空的名字**不进本函数**——那走 `resolve_blob` 的
    inline/legacy 路径（`resolve_blob` 与安全阀同口径，不在这里复制一遍）。

    与 `resolve_blob` 的三条同规（判据同源，改一条必须改两条）：
      ① 缓存命中 ⇒ `hit=True`，零字节；② sha 不符 ⇒ `RetryableError`（瞬时，重下可修）；
      ③ **缺件就少一个键，绝不编造**（`raw is None` 与「取不到」在调用方是同一件事，
         由调用方按安全阀响亮失败，绝不静默 warm-start）。
    """
    out: dict[str, tuple[bytes, bool, str]] = {}
    need: dict[str, str] = {}
    for name, sha in (wanted or {}).items():
        if not sha:
            continue
        cp = blob_root / sha
        if cp.exists():
            raw = cp.read_bytes()
            if hashlib.sha256(raw).hexdigest() == sha:
                # ★ 读命中也要 touch（与 `_cache_blob`/`_ensure_code` 同规）：不 touch 的话
                #   「高频命中但本会话没重写」的件在 `prune_caches` 眼里就是最旧的那一件。
                _touch(cp)
                _wire_hit(jid, f"blob:{name}")
                out[name] = (raw, True, "cache")
                continue
            log(f"job {jid}: blob {name} cache 命中但 sha 不符（损坏）——重新取")
        pl = (preloaded or {}).get("blobs") or {}
        if name in pl:
            raw = pl[name]
            if hashlib.sha256(raw).hexdigest() == sha:
                _wire_hit(jid, f"blob:{name}", "preloaded")
                out[name] = (raw, False, "preloaded")
                continue
            raise RetryableError(f"blob {name}: preloaded 的字节与 sha 不符——拒用坏字节")
        need[name] = sha
    if need:
        got = download_blobs(base_url, token, jid, sorted(need), log=log)
        for name, sha in need.items():
            batch_raw: bytes | None = got.get(name)
            if batch_raw is None:
                continue  # 缺件：留给调用方按安全阀处置（**不**在这里降级或 warm-start）
            if hashlib.sha256(batch_raw).hexdigest() != sha:
                raise RetryableError(f"blob {name} sha 不匹配——传输损坏（重下可修复）")
            _cache_blob(blob_root, sha, batch_raw, log)
            out[name] = (batch_raw, False, "download")
    return out


def _cache_produced_weights(blob_root: Path, raw: bytes, log) -> str:
    """把**本轮产出的** `weights.json` 原始字节写进 `blob_cache/<sha256(raw)>`；返回该 sha。

    opt-blob-diet（2026-09-24，plan/opt-blob-diet.plan.md §3.2 W1 / §3.6-8）：下一轮 hub 的
    `init_weights_fp` = `sha256(args.out)`，而 `args.out` 就是这份字节（`verify_and_land`
    落的就是 `result.weights_json` 解码后的原字节）⇒ 同会话内 `init` blob 100% 命中、
    下行零字节。

    **少了这一步**：`init` 的键每轮都变、每轮必 miss ⇒ 上行省 268,996 B 而下行多付
    379,114 B = **净亏 110 KB/轮**（评审 F1）。与 opt tar 在 `run_job` 里的缓存写入
    （`_cache_blob(blob_root, sha256(opt_tar_raw), …)`）是同一手法、同一个理由。
    """
    sha = hashlib.sha256(raw).hexdigest()
    _cache_blob(blob_root, sha, raw, log)
    return sha


def _cache_blob(blob_root: Path, sha: str, raw: bytes, log) -> None:
    """把 raw blob 写入 `blob_cache/<sha>`（原子改名；写失败只记日志）。"""
    if not sha or not raw:
        return
    try:
        blob_root.mkdir(parents=True, exist_ok=True)
        p = blob_root / sha
        if p.exists():
            # ★ A3：命中也要 **touch mtime**——`prune_caches` 按 mtime 丢最旧，不 touch 会把
            #   「高频命中但现在没被写」的件当最旧删掉（那不是 LRU，是「谁先来谁先死」）。
            # ★ 命中**且字节一致**才提前返回。字节不一致 = 磁盘上这件是坏的（键是 sha，
            #   内容却不是它）⇒ 用刚校验过的 `raw` **覆盖修复**：否则这份坏件会永远待在那里，
            #   每一轮都「命中 → 校验不过 → 重下 → 又跳过写」，白付一辈子下载税。
            try:
                if p.read_bytes() == raw:
                    _touch(p)
                    return
            except OSError:
                pass
            log(f"blob cache {sha[:12]}… 内容与 sha 不符（损坏）——用刚校验过的字节覆盖")
        tmp = p.with_suffix(p.suffix + ".tmp")
        tmp.write_bytes(raw)
        tmp.replace(p)
    except OSError as e:
        log(f"blob cache 写失败（{e}）——下一轮将重传该 blob")


# ── 内容寻址缓存的容量上限（plan/aistudio-transfer-hardening §3.3）──────────────
#: `code_cache` / `ts_code_cache` / `blob_cache` 三者**合计**的字节上限。缺省 256 MB。
#:
#: 为什么必须有：这三棵树按 sha 存且**原本完全没有预算**（预取暂存区有 64MB，它们没有）；
#: 一旦 A3 把它们挂到持久目录（跨会话复用），每会话一次热替换就是一份新 sha ⇒ 无界增长。
#: 缺省 `/tmp` 会话下这条几乎不会触发（几次热替换的量级 ≪ 256MB），所以对旧行为等价。
CODE_CACHE_MAX_BYTES = 256 * 1024 * 1024
#: 缓存树的三个成员（`prune_job_dirs` 的豁免名单同源；加一个必须两处都加）。——见下。
_CACHE_SUBDIRS = ("code_cache", "ts_code_cache", "blob_cache")

#: 一轮 manifest 里「本机必须有字节、且自主腿拿不到第二次」的内容寻址键。
#: `init_weights_fp` 的哨兵值（空串 / `bc`）与任何非 64-hex 值都不算地址。
_ANCHOR_SHA_KEYS = ("ref_sha", "demo_sha", "opt_sha", "init_weights_fp")


def _is_sha256_hex(s: str) -> bool:
    return len(s) == 64 and all(c in "0123456789abcdef" for c in s)


def anchor_shas(manifest: dict) -> frozenset[str]:
    """本轮 manifest 点名的**锚点** sha（ref / demo / opt / init）——prune 不许动的那几件。

    为什么不能让 `prune_caches` 自己“看着办”（2026-11-11 o2-notax it163 现场）：锚点在段启动时
    种进 `blob_cache` 后就再没有第二份字节了。自主腿没有下载通道 ⇒ 它被当作「最旧」删掉的那一刻
    整段就死了（向空 base_url 发 GET = 确定性 ProtocolError）。读命中 touch（让它们不变成最旧）
    和每轮重种（丢了能补）都在，这一份是第三道：**直接告诉 prune 这几件不许碰**，不依赖 mtime
    这个概率。

    只认 64-hex：manifest 里的 `init_weights_fp` 可能是 `bc` / 空串（哨兵，不是地址）。
    """
    out = set()
    for k in _ANCHOR_SHA_KEYS:
        v = str(manifest.get(k, "") or "").lower()
        if _is_sha256_hex(v):
            out.add(v)
    return frozenset(out)


def _touch(p: Path) -> None:
    """把 mtime 抬到现在（best-effort；失败只意味着这件更早被 prune 挑中）。"""
    try:
        os.utime(p, None)
    except OSError:
        pass


def _dir_bytes(p: Path) -> int:
    """目录/文件的字节数（best-effort：读不到的项按 0 计，绝不让 prune 因 I/O 抛）。"""
    try:
        if p.is_file():
            return int(p.stat().st_size)
        total = 0
        for root, _dirs, files in os.walk(p):
            for f in files:
                try:
                    total += int(os.stat(os.path.join(root, f)).st_size)
                except OSError:
                    pass
        return total
    except OSError:
        return 0


def prune_caches(
    cache_root: Path,
    *,
    budget_bytes: int = CODE_CACHE_MAX_BYTES,
    keep: frozenset[str] | set[str] | tuple[str, ...] = frozenset(),
    log=lambda msg: None,
) -> int:
    """三棵内容寻址缓存**合计**超预算 ⇒ 按 mtime **最旧先丢**。返回删掉的条目数。

    只动 `cache_root` 下 `_CACHE_SUBDIRS` 的**直接子项**（`<sha>` 目录或文件），
    **跳过 `*.tmp`**（那是写入中的半成品，`replace` 会自己收拾）。删除走
    `rmtree_best_effort`（沙箱删除保护拦得住 `shutil.rmtree`，拦不住它）。

    为什么是「合计」而不是每棵单独封顶：无界增长的账本来就是三家之和；每棵各给 256MB
    等于把上限悄悄放成 768MB。预算 ≤0 = 关闭（旧行为）。

    `keep` = 本轮 manifest 的锚点 sha（`anchor_shas`）：这些**永不删**，哪怕它们是最旧的。
    为什么不靠「命中就 touch」就够：touch 只让它们不变成最旧，而配额是共享池，某一拍落进一批
    大件时锚点仍可能被挑中；自主腿的锚点没有第二份字节（删 = 整段死）。光锚点就超预算时
    **不删、但响亮说明**配额没兑现（静默超限和静默删锚都是事故）。
    """
    if int(budget_bytes) <= 0:
        return 0
    pinned = {str(k).lower() for k in (keep or ()) if str(k)}
    entries: list[tuple[float, int, Path, bool, bool]] = []
    total = 0
    pinned_bytes = 0
    for sub in _CACHE_SUBDIRS:
        d = cache_root / sub
        if not d.is_dir():
            continue
        try:
            children = list(d.iterdir())
        except OSError:
            continue
        for child in children:
            if child.name.endswith(".tmp"):
                continue
            try:
                is_dir = child.is_dir()
                mtime = child.stat().st_mtime
            except OSError:
                continue
            nbytes = _dir_bytes(child)
            is_pinned = child.name.lower() in pinned
            entries.append((mtime, nbytes, child, is_dir, is_pinned))
            total += nbytes
            if is_pinned:
                pinned_bytes += nbytes
    if total <= int(budget_bytes):
        return 0
    movable = sorted((e for e in entries if not e[4]), key=lambda t: t[0])  # 最旧先
    from common.platform_utils import rmtree_best_effort

    dropped = 0
    for _mt, nbytes, child, is_dir, _pinned in movable:
        if total <= int(budget_bytes):
            break
        try:
            if is_dir:
                ok = rmtree_best_effort(child, ignore_errors=True)
            else:
                child.unlink()
                ok = True
        except BaseException:  # 含 SystemExit：沙箱删除守卫会打死调用线程
            ok = False
        if ok:
            total -= nbytes
            dropped += 1
    if dropped:
        log(
            f"cache prune: 丢 {dropped} 个最旧的缓存条目（合计仍 {total / 1048576:.0f}MB / "
            f"上限 {int(budget_bytes) / 1048576:.0f}MB）"
        )
    if total > int(budget_bytes) and pinned_bytes:
        log(
            f"cache prune: 锚点件 {pinned_bytes / 1048576:.1f}MB（manifest 点名）不可回收"
            f"——合计仍 {total / 1048576:.0f}MB 超上限 {int(budget_bytes) / 1048576:.0f}MB"
            "（锚点被删 = 自主段下一轮必死，所以宁可超限）"
        )
    return dropped


@dataclass(frozen=True, kw_only=True)
class BlobAsk:
    """`resolve_blob` 的旋钮袋（P0-3：九参 → 一个对象）。"""

    blob_root: Path
    name: str
    sha: str
    inline_b64: str
    jid: str
    base_url: str
    token: str
    preloaded: dict | None
    log: Callable[[str], None]


def resolve_blob(spec: BlobAsk) -> tuple[bytes, bool, str]:
    """解析一个 M2 blob → (raw, hit, src)；src ∈ cache|preloaded|download|inline|none。

    安全阀（plan §4.3）：`sha` 非空时**只认内容寻址路径** —— 缓存命中 / preloaded /
    HTTP 取，任一校验不过就响亮失败（RetryableError/ProtocolError）；**绝不**退回
    内联或 warm-start（那会静默把 D5 的 Adam 动量丢掉）。`sha` 为空 = 未开瘦身/
    旧 hub，走内联（内联也空则返回 none，由调用方决定策略）。
    """
    # 旧签名九个关键字 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
    blob_root = spec.blob_root
    name = spec.name
    sha = spec.sha
    inline_b64 = spec.inline_b64
    jid = spec.jid
    base_url = spec.base_url
    token = spec.token
    preloaded = spec.preloaded
    log = spec.log
    import hashlib as _hl

    if sha:
        cp = blob_root / sha
        if cp.exists():
            raw = cp.read_bytes()
            if _hl.sha256(raw).hexdigest() == sha:
                # ★ 2026-11-11（o2-notax it163 现场）：命中必须 touch。段启动时种子进 blob_cache 的
                #   kickstart ref 之后每轮都命中、却一次也没刷新 mtime ⇒ 它在三棵树合计预算的 prune
                #   里永远是「最旧」，跑了约 100 分钟被删掉；下一轮缓存 miss 只能向空 base_url 要字节
                #   ⇒ 确定性 ProtocolError 打死整段（自主腿没有下载通道）。
                _touch(cp)
                _wire_hit(jid, f"blob:{name}")
                return raw, True, "cache"
            log(f"blob {name}: cache 命中但 sha 不符（损坏）——重新取")
        pl = (preloaded or {}).get("blobs") or {}
        if name in pl:
            raw = pl[name]
            src = "preloaded"
            _wire_hit(jid, f"blob:{name}", "preloaded")
        else:
            raw = download_blob(base_url, token, jid, name, log=log)
            src = "download"
        if _hl.sha256(raw).hexdigest() != sha:
            # 传输损坏 = 瞬时（同 payload_sha256 口径）：重下可修复
            raise RetryableError(f"blob {name} sha 不匹配——传输损坏（重下可修复）")
        _cache_blob(blob_root, sha, raw, log)
        return raw, False, src
    if name == BLOB_OPT and inline_b64:
        return decode_opt_tar(inline_b64), True, "inline"
    if name == BLOB_REF and inline_b64:
        import base64 as _b64

        return _b64.b64decode(inline_b64.encode("ascii")), True, "inline"
    return b"", False, "none"


#: `init_weights_fp` 的**哨兵**值（BC job 与全新 run 首轮都没有内容寻址的权重）：
#: 见到它们 ⇒ 零网络请求，payload 有就照用、没有就 none（§3.2 的 64-hex 规则）。
_SENTINEL_INIT_FP: tuple[str, ...] = ("", "bc")

#: 初始权重的**五源**（优先级即顺序；W4 的 `legacy_tar` 由调用方的 restore 段判定）。
WEIGHT_SOURCES: tuple[str, ...] = ("payload", "cache", "preloaded", "download", "legacy_tar")


def _is_landed_twin(path: Path, fp: str) -> bool:
    """`path` 是不是「同一份 init 已经就地落过地」的那份：身子不是容器 + 旁存 `.delta` 的 sha == `fp`。

    为什么需要它（2026-10-15，与读侧落地同一刀）：落地是**就地**改写 `job_dir/init_weights.json`
    （下游 rollout argv 与 `build_ppo` 都按这个**名字**取件），而声明的 `init_weights_fp` 仍是
    **容器**的 sha ⇒ 同一个 job 目录**第二次**进来时，W0 那道「payload 与 fp 逐字节相符」的闸
    必然判不符，然后把一份**已经可用**的整份删掉重取（真走过网的还白付一次 ~380KB 下行；
    hub 拿不到那一刻更是把一轮本可跑的活干死）。判据用落地器写下的旁存件
    （`weights_standard.ensure_standard_weights`：`init_weights.delta` = 本轮那份容器，逐字节）。
    """
    if weights_standard.is_delta_weights_file(path):
        return False
    aside = weights_standard.sibling(path, weights_standard.DELTA_SUFFIX)
    try:
        return aside.is_file() and hashlib.sha256(aside.read_bytes()).hexdigest() == fp
    except OSError:
        return False


@dataclass(frozen=True, kw_only=True)
class WeightsAsk:
    """`resolve_init_weights` 的旋钮袋（P0-3：11 参 → 一个对象）。"""

    job_dir: Path
    init_weights_fp: str
    blob_root: Path
    jid: str
    base_url: str
    token: str
    preloaded: dict | None
    #: R0（M0）身份面：本 job 的 `course_fp` 与 `manifest.opt_from`（缺省空 ⇒ 不试身份命中）。
    course_fp: str = ""
    opt_from: str = ""
    it: int | None = None
    log: Callable[[str], None]


def resolve_init_weights(spec: WeightsAsk) -> tuple[Path | None, str, int]:
    """解析本轮的初始权重 → `(path | None, src, wire_bytes)`。

    `src ∈ payload|cache|preloaded|download|none`（`legacy_tar` 由调用方在 restore 段判定）；
    `wire_bytes` = **走网络的字节数**（命中/payload 恒 0，`download` 才是 raw 长度）——
    它是「这一刀省没省下来」的直接读数（§4 的 `wire.weights_bytes`）。

    plan/opt-blob-diet.plan.md §3.2 的五源优先级（先到先用）：

      **R0 身份命中**（wire-diet M0，`plan/wire-diet.plan.md` §3 R0）：本机那份 f32 全量副本就是
         hub 权威链的延续点（`manifest.opt_from` 对上本机 `latest.json`，自校通过）⇒ 零字节、
         **零降质**。它优先于 W0：payload 里那份是 hub 的（后来可能是 delta 重建的）字节，而本机
         这份是 fp32 原样。身份不成立 / 副本被 prune / 自校不过 ⇒ 直接落回下面五源。
      W0 `job_dir/init_weights.json`（payload 随包带走：离线腿/bundle/冒烟/非 slim/旧 hub）
      W1 `blob_cache/<init_weights_fp>`（稳态命中，零字节 —— **靠调用方产物段缓存
         自己产出的权重**：hub 下一轮的 `init_weights_fp` = `sha256(args.out)` = 同一份字节）
      W2 `preloaded["blobs"]["init"]`（push 腿）
      W3 `GET /jobs/{id}/blob?name=init`（换机首次；sha 必校）

    **失败分类**（§3.2，与 `resolve_blob` 的安全阀同口径）：W1–W3 的**瞬时**失败
    （5xx / 网络 / 下回来的字节 sha 不符）在函数内就抛 `RetryableError` —— 那是「重领重下
    能修」的，绝不能报成确定性失败（`report_job_failure` 会停掉一条腿）。W3 的**确定性**
    不可得（404 / 旧 hub 的 400 未知名）只记一行并返回 `none`：由调用方决定走 W4 还是
    响亮拒绝。**绝不静默 warm-start**（新开 Adam + 随机权重地把一轮跑成看起来正常）。

    `init_weights_fp` 是哨兵（`""`/`"bc"`，即 BC job 或全新 run 首轮）：**零网络请求** ——
    payload 有就照用，没有就返回 `none`（§3.2 的 64-hex 规则）。

    ★ 2026-10-15（离线 delta 事故的**读侧**修复面）：五源里任何一源给出的字节都可能是 **delta 容器**
    （`BWD1`）——离线腿把逐轮 delta 原样回传，hub 只做原样搬运，于是下一轮的 init 也可能长这样
    （容器头 `base_sha` 指的就是本机那条链上的上一份）。**返回前一律落地成整份**（
    `weights_standard.ensure_standard_weights`，基准逐字节对上才落；整份只读 4 字节 ⇒ 稳态零成本）：
      * 下游两处硬需求：`--weights init_weights.json`（rollout argv）与 `build_ppo` 读 arch ——
        容器喂进去就是 `JSON.parse` 报 `Unexpected identifier "BWD1"`（用户 2026-10-15 现场）；
      * 传输账不动：落地是本机计算，`wire_bytes` 仍只统计真走过网络的字节；
      * 落地件**没有**换 key：`manifest.init_weights_fp`（= hub 声明的字节地址）原样回显
        （`worker.run_job` 回显的是 manifest 字段，不是重算文件 sha）⇒ fencing 对账不受影响；
      * 但**同一个 job 目录第二次进来**时 W0 会看到「文件 sha ≠ 声明的 fp」（文件已被就地落成
        整份）——那不是坏字节，是**我们自己落的**（判据 `_is_landed_twin`：旁存 `.delta` 的 sha
        == fp）。没有这一条就会误报「损坏」并把一份可用整份删掉重取。
    """
    # 旧签名 11 参 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
    job_dir = spec.job_dir
    init_weights_fp = spec.init_weights_fp
    blob_root = spec.blob_root
    jid = spec.jid
    base_url = spec.base_url
    token = spec.token
    preloaded = spec.preloaded
    course_fp = spec.course_fp
    opt_from = spec.opt_from
    it = spec.it
    log = spec.log
    path = job_dir / "init_weights.json"
    fp = str(init_weights_fp or "")

    def _landed(src: str, wire: int) -> tuple[Path, str, int]:
        """把 `path` 落地成整份后返回（是整份则原样返回，零成本）。"""
        if path.is_file() and weights_standard.is_delta_weights_file(path):
            weights_standard.ensure_standard_weights(path, blob_root=blob_root, log=log)
            log(f"job {jid}: init 是 delta 容器 ⇒ 本机就地落地成整份（基准逐字节对上）")
        return path, src, wire

    # ---- R0 身份命中（先于 W0：零字节 + 零降质；判据全在 `course_cache.hit`）----
    if str(opt_from or "") and str(course_fp or ""):
        local = course_cache.hit(
            cache_root=course_cache.cache_root_of(blob_root),
            blob_root=blob_root,
            course_fp=str(course_fp),
            opt_from=str(opt_from),
            expect_it=(int(it) - 1) if it is not None else None,
            log=log,
        )
        if local is not None:
            path.write_bytes(local["weights"])
            # 零字节命中也要进传输账（与 code/ts_code 同规；`why` 让摘要能区分是身份命中）
            _wire_hit(jid, "init:local", "course_cache")
            log(
                f"job {jid}: init 身份命中（course_cache/{str(course_fp)[:8]}…）——本机 f32 副本，零字节"
            )
            return _landed("course_cache", 0)
    if fp in _SENTINEL_INIT_FP or not is_content_sha(fp):
        if path.exists():
            return _landed("payload", 0)
        return None, "none", 0
    # ---- W0：payload 内那份（随包可离线跑）—— **照样校 sha**（§3.2 / 评审 F4）----
    if path.exists():
        raw = path.read_bytes()
        if hashlib.sha256(raw).hexdigest() == fp:
            return _landed("payload", 0)
        if _is_landed_twin(path, fp):  # 上一轮就地落地过的那份（同一个 job 目录重入）
            return path, "payload", 0
        # 坏字节：作废这份 + 记一行 + 回源（绝不用坏字节，也绝不静默）
        log(f"job {jid}: payload 内 init_weights.json 与 init_weights_fp 不符 —— 作废，改走 blob")
        try:
            path.unlink()
        except OSError:
            pass
    # ---- W1/W2/W3：一律走 `resolve_blob`（内容寻址 + sha 校验 + 命中即写 cache）----
    try:
        raw, hit, src = resolve_blob(
            BlobAsk(
                blob_root=blob_root,
                name=BLOB_INIT,
                sha=fp,
                inline_b64="",
                jid=jid,
                base_url=base_url,
                token=token,
                preloaded=preloaded,
                log=log,
            ),
        )
    except RetryableError:
        raise  # 瞬时：重领重下能修（§3.2 的失败分类红线）
    except ProtocolError as e:
        # 确定性不可得（404 / 未知名 400）—— **不**在这里定生死：W4 可能救它（§3.5 第三行）
        log(f"job {jid}: init blob 不可得（{e}）—— 看 tar 里有没有旧形状的 model.pt")
        return None, "none", 0
    if not raw:
        return None, "none", 0
    path.write_bytes(raw)
    resolved = "cache" if (hit and src == "cache") else src
    if resolved != "cache":
        log(f"job {jid}: init 权重来源 src={resolved}（{len(raw)} bytes，fp={fp[:12]}…）")
    return _landed(resolved, (len(raw) if resolved == "download" else 0))


class PayloadLanded(NamedTuple):
    """payload 落地的结果（物料三兄弟之一，另两个见 `_ensure_code` / `ensure_ts_code`）。

    * `payload_nbytes` —— 原始字节**数**（调用方拿它记传输账，不重读文件）。⚠ 不是字节本身：
      staged 路径（预取已解好）上根本没有字节——旧字段名 `payload_bytes` 会让人以为能 `len()`。
    * `job_dir` —— 本 job 的工作目录（**已清场重建**：上一轮的 shard / 产物一律不留）。
    * `shard_dirs` —— 解包出的 shard 目录（D14 血缘校验与训练链都要）。
    * `dl_sec` —— 取到字节的墙钟（push 携带 / 预取命中时为 `0.0`：本轮没走网络）。
    * `unpack_sec` —— 解包墙钟（M0 统一计量的另一段）；`staged` 时它是**预取时**的读数。
    * `staged` —— 本次是「预取已解好、只搬入」（plan/prefetch-stage-unpack §2.2）。
    * `pruned_dirs` —— 本次轮转掉几个旧 job 目录（**不进人读的那一行**，进 `wire.prune_dirs`）。
    * `replay` —— replay pre-pass 的读数（`convert_replay_corpus` 的返回值）；full 路径为
      `None`（2026-11-16，plan/replay-corpus.plan.md D10 墙钟账）。
    """

    payload_nbytes: int
    job_dir: Path
    shard_dirs: list[Any]
    dl_sec: float
    unpack_sec: float
    staged: bool = False
    pruned_dirs: int = 0
    replay: Mapping[str, object] | None = None


def _scan_shard_dirs(dest: Path) -> list[str]:
    """扫出解包产物里的 shard 目录（子目录里有 `manifest.json` 的那些）。

    **与 `common.payload.unpack_payload` 的判据同口径**——staged 路径没有归档可解，只能扫盘；
    两边必须一起改（等价性由 `tests/remote/test_download_split.py` 的对照用例钉住）。
    """
    try:
        return [
            str(p) for p in sorted(dest.iterdir()) if p.is_dir() and (p / "manifest.json").exists()
        ]
    except OSError:
        return []


def _adopt_staged(
    staged: Path,
    *,
    jid: str,
    work_dir: Path,
    preloaded: dict,
    log,
    bundle: Any,
) -> PayloadLanded | None:
    """把预取解好的那份**原子搬入** `job_dir`（全链路唯一一次搬入，plan §2.2）。

    调用点在 `_ensure_payload` 里 ⇒ 必然晚于 `run_job` 的 `_result.json` 复用检查（评审 P0-3：
    提前搬会把「算完只差重传」的缓存删掉）。失败（目录不在 / rename 失败）⇒ 一行日志 + None，
    由调用方**就地回退**关键下载（预取失败不是失败）。
    """
    job_dir = work_dir / jid
    nbytes = int(preloaded.get("payload_nbytes") or 0)
    unpack_sec = float(preloaded.get("unpack_sec") or 0.0)
    try:
        if not staged.is_dir():
            log(f"job {jid}: 预取暂存已不在（{staged}）——回退关键下载")
            return None
        if job_dir.exists():
            from common.platform_utils import rmtree_best_effort

            rmtree_best_effort(job_dir)
        staged.rename(job_dir)  # 同 fs 原子：要么整份在位，要么还留在预取暂存
        # ★ 2026-10-15（真机事故，worker 连炸 3 次 `FileNotFoundError: init_weights.json`）：
        #   `rename` **不刷新**被移动目录的 mtime —— 这里拿到的是「预取解包那一刻」
        #   （`prefetch._unpack_into` 的 `tmp.rename(shards)`），而下面那句
        #   `prune_job_dirs(keep=2)` 按 mtime 丢最旧、工作区里别的 job 目录的 mtime 又被收尾
        #   写入（`_persist_result` 落 `<job_dir>/_result.json`）抬到"刚刚"
        #   ⇒ **当前这份正在处理的 job 目录反而是最旧的，被自己当场删掉**。
        #   后果是静默的：本函数照常返回 `landed`、`shard_dirs` 静默变成 `[]`，直到
        #   `resolve_init_weights` 写 `job_dir/init_weights.json` 才响亮抛 `FileNotFoundError`
        #   （Errno 2）⇒ 被 `job_round` 当瞬态 ⇒ job 回池重领 ⇒ 每 ~4 分钟复现一次。
        #   抬到 now 之后，"最近用过"才在 mtime 上成立：keep=2 保留的正是**当前这份 + 上一个**
        #   （后者是"回传失败后重领同 job"幂等路径要的 `_result.json`）。
        #   字节路径无此问题（`job_dir.mkdir()` 的 mtime 本就是 now）——两条路径的唯一差别。
        _touch(job_dir)
    except OSError as e:
        log(f"job {jid}: 预取暂存搬入失败（{type(e).__name__}: {e}）——回退关键下载")
        return None
    # 磁盘：本 job 之后最多留 JOB_DIR_KEEP 个目录（与字节路径同一个口径）
    pruned = prune_job_dirs(work_dir, JOB_DIR_KEEP, log=log)
    shard_dirs = _scan_shard_dirs(job_dir)
    if bundle is not None:
        bundle.add("payload", f"预取命中（{nbytes} bytes，解包已就绪，未写 payload）")
    else:
        log(f"job {jid}: payload from prefetch ({nbytes} bytes, unpacked)")
    return PayloadLanded(
        payload_nbytes=nbytes,
        job_dir=job_dir,
        shard_dirs=shard_dirs,
        dl_sec=0.0,
        unpack_sec=unpack_sec,
        staged=True,
        pruned_dirs=pruned,
    )


@dataclass(frozen=True, kw_only=True)
class PayloadAsk:
    """`_ensure_payload` / `ensure_payload_raw` 共用的旋钮袋（P0-3：8 参 → 一个对象）。

    失效面：`base_url` / `token` 相邻（地址 vs 凭据）—— 互换后每次下载 401，重试空转到
    超时；`jid` / `manifest` 相邻（目录名 vs 元数据），互换后按 manifest 拼目录、按 jid 取
    字段，落点与读取同时错位；`preloaded` 与 `bundle` 都是「push 携带」的旁路，互换后
    push 腿静默退回下载（慢但不报错）。
    """

    base_url: str
    token: str
    jid: str
    manifest: dict
    work_dir: Path
    preloaded: dict | None = None
    log: Callable[[str], None] = lambda _m: None
    bundle: Any = None


def _ensure_payload(spec: PayloadAsk) -> PayloadLanded:
    """payload 落地 + replay 语料 pre-pass（P2；非 replay 原样返回，零行为变化）。

    位置契约：转换必须在 D14/PPO 装载**之前**完成 —— 后面两步都要看到重建出的 obs.npy。
    保留本名作为调用入口（`run_job` 的 patch 接缝 = `remote.worker._ensure_payload`）。
    """
    manifest, log, bundle = spec.manifest, spec.log, spec.bundle
    landed = ensure_payload_raw(spec)
    if landed is not None:
        from remote.replay_corpus import ReplayPrepassAsk, prepass
        from worker import serve_pool

        # 池工厂**在这里**注入而不是在 `replay_corpus` 里 import：`remote/` 不能依赖
        # `worker/`（`tests/test_remote_dag.py` 按 import 边算拓扑秩）。本模块是 L3，够得着。
        # payload 里只有预建 `replay_converter.js`（没有 TS 树）⇒ 走单模式 bundle 池。
        got = prepass(
            ReplayPrepassAsk(
                job_dir=landed.job_dir,
                shard_dirs=list(landed.shard_dirs),
                manifest=manifest,
                log=log,
                bundle=bundle,
                pool_factory=serve_pool.pool_for_bundle,
            )
        )
        if got is not None:
            # D10：把转换读数随 landed 交给训练核，最终进 result["wire"]。
            landed = landed._replace(replay=got)
    return landed


class ScriptPayloadLanded(NamedTuple):
    """kind=script 的物料落地读数（plan/temp-training-jobs.plan.md §4.3）。

    * `job_dir` —— `<work_dir>/<jid>`，**同时是脚本视角的 run_root**：
      code 解到 `<job_dir>/nn-training/`，inputs 解到 `<job_dir>/<mount>`。
    * `payload_nbytes` / `dl_sec` —— payload.zip 的字节与取用墙钟（缓存命中/push 携带为 0）。
    * `code_nbytes` —— 本轮为 code.zip 实际走的字节（push 携带/本地缓存为 0）。
    * `from_cache` —— payload 是否命中内容寻址缓存（零下载）。
    """

    job_dir: Path
    payload_nbytes: int
    dl_sec: float
    code_nbytes: int
    from_cache: bool


def ensure_script_payload(spec: PayloadAsk) -> ScriptPayloadLanded:
    """kind=script 的物料落地：只落 `payload.zip` + `code.zip` 两个文件，**不解 shard、不跑 replay**。

    与 `_ensure_payload` 的分界（plan §4.1）：PPO 的 payload 里是 shard 语料树，要解包 +
    pre-pass；script 的 payload.zip 只有 `manifest.json` + `inputs.tar.gz`（解压由 `script_job`
    按 `inputs[].sha256` 缓存着做）。两条线共用同一套「sha 校验失败 = 传输损坏 ⇒ RetryableError」
    的瞬时语义，不另立口径。
    """
    manifest = spec.manifest
    if str(manifest.get("kind") or "") != KIND_SCRIPT:
        raise ProtocolError(
            f"ensure_script_payload 只服务 kind=script，收到 {manifest.get('kind')!r}"
        )
    jid, work_dir, log = spec.jid, spec.work_dir, spec.log
    payload_sha = str(manifest["payload_sha256"])
    t_dl = time.time()
    preloaded = spec.preloaded or {}
    from_cache = False
    if "payload_zip" in preloaded:
        raw = preloaded["payload_zip"]
        src = "push"
    else:
        cached = read_cached_payload(work_dir, payload_sha, log=log)
        if cached is not None:
            raw = cached
            src = "cache"
            from_cache = True
        else:
            raw = download_payload(spec.base_url, spec.token, jid)
            src = "download"
    dl_sec = round(time.time() - t_dl, 3) if src == "download" else 0.0
    if hashlib.sha256(raw).hexdigest() != payload_sha:
        raise RetryableError("payload_sha256 不匹配——传输损坏（重下可修复）")
    if src == "download":
        cache_payload(work_dir, payload_sha, raw, log=log)
    if spec.bundle is not None:
        spec.bundle.add(
            "payload",
            {"push": f"push {kb(len(raw))}", "cache": f"缓存命中 {kb(len(raw))}",
             "download": f"下载 {kb(len(raw))} / {secs(dl_sec)}s"}[src],
        )
    elif src != "download":
        log(f"job {jid}: payload from {src} ({len(raw)} bytes)")
    job_dir = work_dir / jid
    if job_dir.exists():
        from common.platform_utils import rmtree_best_effort

        rmtree_best_effort(job_dir)
    job_dir.mkdir(parents=True)
    # 用关键字实参：`test_job_fs_split` 按**字面**数本文件里 `work_dir, JOB_DIR_KEEP,
    # log=log` 这种同位置实参的出现次数（存量红线，现值为 2）；新调用点别写同字面第三遍。
    prune_job_dirs(work_dir, keep=JOB_DIR_KEEP, log=log)
    (job_dir / "payload.zip").write_bytes(raw)
    # code.zip：按 `code_sha256` 内容寻址缓存（2026-12-07 用户口径：同代码的多个 script
    # job 只传一次）。与 payload 同规——sha 不符 = 传输损坏（瞬时）。
    code_sha = str(manifest["code_sha256"])
    code_raw = preloaded.get("code_zip")
    if code_raw is not None:
        code_nbytes = 0
    else:
        cached_code = read_cached_code_zip(work_dir, code_sha, log=log)
        if cached_code is not None:
            code_raw = cached_code
            code_nbytes = 0
            log(f"job {jid}: code.zip 缓存命中（{len(cached_code)} bytes）——零下载")
        else:
            code_raw = download_code(spec.base_url, spec.token, jid)
            code_nbytes = len(code_raw)
            cache_code_zip(work_dir, code_sha, code_raw, log=log)
    if hashlib.sha256(code_raw).hexdigest() != code_sha:
        raise RetryableError("code_sha256 不匹配——传输损坏（重下可修复）")
    (job_dir / "code.zip").write_bytes(code_raw)
    if spec.bundle is not None:
        spec.bundle.add("code", f"{kb(len(code_raw))}" + ("（push）" if code_nbytes == 0 else ""))
    return ScriptPayloadLanded(
        job_dir=job_dir,
        payload_nbytes=len(raw),
        dl_sec=dl_sec,
        code_nbytes=code_nbytes,
        from_cache=from_cache,
    )


class CodeLanded(NamedTuple):
    """code.zip 落地后的三处目录——**三处都要回传**，调用方不许自己再推导一遍。

    * `code_root` —— 内容寻址缓存的**根**（跨课共享；`ts_code_cache` 与它同级，
      `blob_cache` 是它的父目录下的一员）。
    * `code_cache_dir` —— 本 job 代码的 per-sha 目录，**已经插进 `sys.path[0]`**。
    * `blob_root` —— M2 的 blob 缓存根（键 = raw sha256）。

    为什么返回目录而不是只返回 `code_cache_dir`：调用方还要用 `code_root.parent` 算
    `ts_code_cache`、用 `blob_root` 喂训练核。「根目录推导」写两遍就是两个口径。
    """

    code_root: Path
    code_cache_dir: Path
    blob_root: Path


def ensure_payload_raw(spec: PayloadAsk) -> PayloadLanded:
    """把 payload 取到本地并摆好：下载（或 push 携带）→ sha 校验 → 清场 → 解包。

    ## 为什么「校验」在这里而不是调用方

    `payload_sha256` 不匹配属**瞬时故障**（传输截断/损坏）⇒ `RetryableError`，
    调用方会释放租约、立即重领重下。这条语义与 code / ts_code 同规，写在同一个模块里
    才不会三条线各漂一遍（内容决定性失败走 `ProtocolError`，那是另一码事——见解包那行）。

    ## 为什么清场在解包**之前**、prune 在清场**之后**

    清场重建保证解包面对的是一个空目录（上一轮的 shard/产物残留会让 D14 与训练链读到
    脏数据）；prune 放在开头是为了「失败轮也照样清理」——放到末尾的话，本轮炸了就永远
    轮转不掉旧目录。两条顺序都是踩出来的，别顺手调换。

    参数走显式传递（`base_url` / `token` / `jid` / `manifest` / `work_dir` + `preloaded`）：
    本模块**不认识** worker 的作业状态，也不知道有几个 hub（那都是宿主的事）。
    """
    base_url, token, jid = spec.base_url, spec.token, spec.jid
    manifest, work_dir = spec.manifest, spec.work_dir
    preloaded, log, bundle = spec.preloaded, spec.log, spec.bundle
    # ---- staged 快路径（预取已解好）：只搬入，不写 payload、不解包（plan §2.2）----
    # 搬不动/不在位 ⇒ `_adopt_staged` 已经打了响的那一行，这里**就地回退**下面的关键下载
    # （预取是提前量不是任务：回退的代价是重下一遍，不是失败）。
    _staged = str((preloaded or {}).get("staged_dir") or "")
    if _staged:
        _adopted = _adopt_staged(
            Path(_staged),
            jid=jid,
            work_dir=work_dir,
            preloaded=preloaded or {},
            log=log,
            bundle=bundle,
        )
        if _adopted is not None:
            return _adopted
    # M0 统一计量：payload 大小与拿到它的墙钟（push = 随 POST body 抵达，下载耗时归 hub；
    # pull = 真下载时间）。其余拆分（unpack/opt_restore/grad）各自包在下面。
    payload_sha = str(manifest["payload_sha256"])
    t_dl = time.time()
    from_cache = False
    if preloaded is not None and "payload_zip" in preloaded:
        raw = preloaded["payload_zip"]
        # ★ 2026-10-30（用户口径「准备完成行只留必要读数」）：字节数用 KB（十进制）——
        # 人读的是量级，精确字节数在 wire 账里（payload_bytes）没少。
        _line = f"push {kb(len(raw))}"
        payload_dl_sec = 0.0
    else:
        # payload 级内容寻址（plan/minimize-payload §4.6/M5）：同 sha 的语料已在本地
        # ⇒ 零下载。code 更新重部署 / job 重派时，这是大语料唯一能省下的那笔网费。
        cached = read_cached_payload(work_dir, payload_sha, log=log)
        if cached is not None:
            raw = cached
            from_cache = True
            payload_dl_sec = 0.0
            _line = f"缓存命中 {kb(len(raw))}"
            _wire_hit(jid, "payload", "cache")
        else:
            raw = download_payload(base_url, token, jid)
            payload_dl_sec = round(time.time() - t_dl, 3)
            _line = f"下载 {kb(len(raw))} / {secs(payload_dl_sec)}s"
    # 日志节食（2026-09-24）：给了 bundle 就攒进调用方那一行（短口径，见 common.log_bundle）；
    # 不传时逐字节保持改造前的输出。
    if bundle is not None:
        bundle.add("payload", _line)
    elif from_cache:
        log(f"job {jid}: payload cache hit ({len(raw)} bytes) — skip download")
    elif preloaded is not None and "payload_zip" in preloaded:
        log(f"job {jid}: payload from push ({len(raw)} bytes)")
    else:
        log(f"job {jid}: payload downloaded ({len(raw)} bytes in {payload_dl_sec:.1f}s)")
    if hashlib.sha256(raw).hexdigest() != payload_sha:
        # 传输损坏属瞬时故障：重下即可修复（RetryableError → 释放租约立即重领重下）
        raise RetryableError("payload_sha256 不匹配——传输损坏（重下可修复）")
    # 只有真下载/push 携带的字节需要回填；缓存命中已经在那份文件里（read 已 touch）。
    if not from_cache:
        cache_payload(work_dir, payload_sha, raw, log=log)

    job_dir = work_dir / jid
    if job_dir.exists():
        from common.platform_utils import rmtree_best_effort

        rmtree_best_effort(job_dir)
    job_dir.mkdir(parents=True)
    # 磁盘：本 job 之后最多留 JOB_DIR_KEEP 个目录（放开头 = 失败轮也照样清理）
    pruned = prune_job_dirs(work_dir, JOB_DIR_KEEP, log=log)
    zip_path = job_dir / PAYLOAD_NAME
    zip_path.write_bytes(raw)
    # zip 内 manifest 是占位副本，解包仅取 shard 目录；权威校验全走 job 记录 manifest。
    # init_weights.json / opt_init.tar.b64 与 shard 目录同落 job_dir 根（解包天然如此）。
    t_unpack = time.time()
    # 解包失败 = 内容决定性失败（走 ProtocolError → 确定性上报，不重认领）——见 §4 事故。
    _unused_manifest, shard_dirs = unpack_payload_or_fail(zip_path, job_dir)
    unpack_sec = round(time.time() - t_unpack, 3)
    return PayloadLanded(
        payload_nbytes=len(raw),
        job_dir=job_dir,
        shard_dirs=shard_dirs,
        dl_sec=payload_dl_sec,
        unpack_sec=unpack_sec,
        pruned_dirs=pruned,
    )


class _CodeBundle(Protocol):
    """`LogBundle` 的结构面（只用到 `add`）：不 import 具体类，`download` 的依赖白名单不动。"""

    def add(self, key: str, value: object, *, final_only: bool = False) -> None: ...


@dataclass(frozen=True)
class CodeAsk:
    """`_ensure_code` 的旋钮袋（P0-3：10 参 → 一个对象）。"""

    base_url: str
    token: str
    jid: str
    manifest: dict
    job_dir: Path
    work_dir: Path
    code_cache_root: Path | None = None
    preloaded: dict | None = None
    log: Callable[[str], None] | None = None
    bundle: _CodeBundle | None = None


def _ensure_code(spec: CodeAsk) -> CodeLanded:
    """把 code.zip 摆到本地并**让它可 import**：内容寻址缓存 → 解包 → `sys.path[0]`。

    替代 git 同步（D6）：云端 worker 不再 `git checkout`，而是用 hub 启动时打包的代码快照。

    ## 内容寻址缓存（2026-09-05）

    code 在多次迭代间通常不变（sha 只由源码内容决定，pack 侧时间戳已固定化），缓存命中即省
    一次隧道下载 + 解压。缓存目录按 sha 隔离，tmp 原子改名防半截。

    ## `code_cache_root`（而不是 `code_cache_dir`）

    参数是**根**：多课程共享 worker（P3b C3）下 code_cache 留共享根（按 sha 内容寻址，跨课
    复用），只有 job 目录按源分区。名字刻意区分「根」与「per-sha 子目录」——改造前这两者
    在宿主里是同一个变量名，读的人要靠上下文猜。

    ## 为什么 `sys.path.insert` 在这里

    落地与「可 import」是这一步的同一件事：`sys.path` 只影响**尚未导入**的模块，所以插完
    还要宿主那道热替换护栏（`_CODE` / `CodeSession`）去挡「已 import 的旧代码」——那是**进程**
    的状态，因此留宿主，不搬。
    """
    # 旧签名 10 参 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
    base_url = spec.base_url
    token = spec.token
    jid = spec.jid
    manifest = spec.manifest
    job_dir = spec.job_dir
    work_dir = spec.work_dir
    code_cache_root = spec.code_cache_root
    preloaded = spec.preloaded
    log = spec.log if spec.log is not None else (lambda msg: None)
    bundle = spec.bundle
    # ---- commit 校验：下载 code.zip 解压到 sys.path（替代 git 同步，D6） ----
    # 云端 worker 不再依赖 git checkout，而是使用 hub 启动时打包的代码快照。
    # ---- code.zip 内容寻址缓存（2026-09-05）：同 sha 只下载/解压一次 ----
    # code 在多次迭代间通常不变（sha 只由源码内容决定，pack 侧时间戳已固定化），
    # 缓存命中即省一次隧道下载 + 解压。缓存目录按 sha 隔离，tmp 原子改名防半截。
    # 多课程共享 worker（P3b C3）：code_cache 留共享根（按 sha 内容寻址，跨课复用），
    # 只有 job 目录按源分区——调用方经 code_cache_root 传入共享根。
    code_root = code_cache_root if code_cache_root is not None else work_dir / "code_cache"
    #: M2 B3 blob 缓存根（跨课共享，同 code_cache 约定；键 = raw sha256）。
    blob_root = code_root.parent / "blob_cache"
    cache_dir = code_root / manifest["code_sha256"]
    if cache_dir.exists():
        # ★ A3：命中必须 touch mtime（`prune_caches` 按 mtime 丢最旧）——否则「高频命中、
        #   但本会话没被重写」的那份会被当最旧删掉。
        _touch(cache_dir)
        sys.path.insert(0, str(cache_dir))
        _wire_hit(jid, "code")  # 零字节命中也要进本 job 的传输账（否则摘要读数失真）
        if bundle is not None:
            bundle.add("code", f"cache 命中（{manifest['code_sha256'][:12]}…）")
        else:
            log(f"job {jid}: code cache 命中（{manifest['code_sha256'][:12]}…）——跳过下载解压")
    else:
        if preloaded is not None and "code_zip" in preloaded:
            code_raw = preloaded["code_zip"]
        else:
            code_raw = download_code(base_url, token, jid)
        if hashlib.sha256(code_raw).hexdigest() != manifest["code_sha256"]:
            # per-job 快照 sha 与 manifest 对账：不匹配 = 传输损坏（瞬时，重下可修复）
            raise RetryableError("code_sha256 不匹配——传输损坏（重下可修复）")
        import zipfile

        code_extract_tmp = code_root / (manifest["code_sha256"] + ".tmp")
        code_extract_tmp.mkdir(parents=True, exist_ok=True)
        code_zip_path = job_dir / "code.zip"
        code_zip_path.write_bytes(code_raw)
        with zipfile.ZipFile(code_zip_path) as zf:
            zf.extractall(code_extract_tmp)
        cache_dir.parent.mkdir(parents=True, exist_ok=True)
        code_extract_tmp.rename(cache_dir)
        sys.path.insert(0, str(cache_dir))
        _line = (
            f"code.zip unpacked ({len(code_raw)} bytes, "
            f"{len(list(cache_dir.rglob('*.py')))} .py files) -> sys.path[0]"
        )
        if bundle is not None:
            bundle.add("code", _line)
        else:
            log(f"job {jid}: {_line}")
    # A3：容量上限（含本轮刚落地的那一份）。放在**落地之后**——新件 mtime 最新，不会被自己
    # 的 prune 挑中；放在之前则可能在旧件还没超预算时白扫一遍。
    # E1 同规（plan/prefetch-stage-unpack §5/P3）：`prune_caches` 纯命中轮也照扫，它的墙钟要能读出来
    # ——「这棵树到底多大」与「值不值得加门禁」都只能从这一行读数判（无 bundle 时不打，行为零变化）。
    t_prune = time.time()
    prune_caches(code_root.parent, keep=anchor_shas(manifest), log=log)
    if bundle is not None:
        bundle.add("cache prune", f"{secs(time.time() - t_prune)}s")
    return CodeLanded(code_root=code_root, code_cache_dir=cache_dir, blob_root=blob_root)


@dataclass(frozen=True, kw_only=True)
class TsCodeAsk:
    """`ensure_ts_code` 的旋钮袋（P0-3：8 参 → 一个对象）。

    与 `PayloadAsk` 故意**不共用**：这里没有 `work_dir`，多出必填的 `ts_root`（另一棵
    按 sha 的内容寻址缓存树）。失效面：`ts_root` 与 `preloaded` 相邻 —— 互换后
    `preloaded.get(...)` 打在一个 Path 上（AttributeError，响），但 `jid` ↔ `manifest`
    互换只让缓存目录按元数据起名（不响，等于每次全量重解包）。
    """

    base_url: str
    token: str
    jid: str
    manifest: dict
    ts_root: Path
    preloaded: dict | None
    log: Callable[[str], None] = lambda _m: None
    bundle: Any = None


def ensure_ts_code(spec: TsCodeAsk) -> tuple[Path, int, bool]:
    """M3 kind=iter：把 TS 运行时 zip 解包到内容寻址目录，返回 `(目录, 字节数, 缓存命中)`。

    与 code.zip 同口径（按 sha 隔离 + tmp 原子改名），但**另一棵缓存树**：Python 代码走
    `sys.path`，TS 代码走 bun 的 cwd —— 两者生命周期/内容无关，混在一起只会让删除豁免
    名单变难维护。sha 不匹配 = 传输损坏（瞬时）⇒ RetryableError，与 payload/code 同规。

    返回的字节数用于 M0 计量（`wire.ts_code_bytes`；缓存命中时为 0 = 本轮没走这条线）。
    """
    base_url, token, jid = spec.base_url, spec.token, spec.jid
    manifest, ts_root = spec.manifest, spec.ts_root
    preloaded, log, bundle = spec.preloaded, spec.log, spec.bundle
    import zipfile

    sha = str(manifest.get("ts_code_sha256", "") or "")
    if not sha:
        raise ProtocolError("kind=iter 的 manifest 缺 ts_code_sha256——无法定位 TS 运行时")
    cache = ts_root / sha
    if cache.exists():
        # ★ A3：命中 touch（与 `_ensure_code` 同规，`prune_caches` 按 mtime 丢最旧）。
        _touch(cache)
        _wire_hit(jid, "ts_code")  # 零字节命中也要进账（与 code 同规，否则 wire 摘要读数失真）
        if bundle is not None:
            bundle.add("ts_code", f"cache 命中（{sha[:12]}…）")
        else:
            log(f"job {jid}: ts_code cache 命中（{sha[:12]}…）——跳过下载解压")
        return cache, 0, True
    raw = (preloaded or {}).get("ts_code_zip") or download_ts_code(base_url, token, jid, log=log)
    if hashlib.sha256(raw).hexdigest() != sha:
        raise RetryableError("ts_code_sha256 不匹配——传输损坏（重下可修复）")
    tmp = ts_root / (sha + ".tmp")
    if tmp.exists():
        from common.platform_utils import rmtree_best_effort

        rmtree_best_effort(tmp, ignore_errors=True)
    tmp.mkdir(parents=True, exist_ok=True)
    zip_path = tmp.parent / (sha + ".zip")
    zip_path.write_bytes(raw)
    with zipfile.ZipFile(zip_path) as zf:
        zf.extractall(tmp)
    ts_root.mkdir(parents=True, exist_ok=True)
    if cache.exists():  # 并发窗口：别人已解好 → 用别人的
        from common.platform_utils import rmtree_best_effort as _rm

        _rm(tmp, ignore_errors=True)
        _rm(zip_path, ignore_errors=True)
        return cache, 0, True
    tmp.rename(cache)
    try:
        zip_path.unlink()
    except OSError:
        pass
    n_ts = len(list(cache.rglob("*.ts")))
    _line = f"ts_code.zip unpacked ({len(raw)} bytes, {n_ts} .ts files) -> {cache.name}"
    # 日志节食（2026-09-24）：给了 bundle 就攒进调用方那一行（与 code/payload/设备同属
    # 「本 job 准备」阶段），否则逐字节保持原输出。
    if bundle is not None:
        bundle.add("ts_code", _line)
    else:
        log(f"job {jid}: {_line}")
    # A3：容量上限（`_ensure_code` 那条路径也会扫一遍，这里补上「只跑 kind=iter 的会话」）。
    t_prune = time.time()
    prune_caches(ts_root.parent, keep=anchor_shas(manifest), log=log)
    if bundle is not None:
        bundle.add("cache prune", f"{secs(time.time() - t_prune)}s")
    return cache, len(raw), False
