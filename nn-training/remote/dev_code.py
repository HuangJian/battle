"""remote/dev_code.py — dev 代码快照：打包、探针、推送到 sampler agent。

协议见 `plan/dev-code-snapshot.plan.md` §5.3 / §7.2：

  * 包体 = gzip(JSON dev-json-v1)，`codeHash` = 工作区清单 hash，
    `digest` = 全部条目的 digest（测试/数据件不在清单内，二者必须分开）；
  * 推送前先在临时根上解包并用 `common.codehash.compute_code_hash(tmp)` 重算，
    算不出来就不发（不把坏包发给节点）；
  * `GET /v1/code?sha=` 命中且已 active 才跳过；否则 POST（节点侧幂等）；
  * 打包体按 codeHash 内容寻址缓存在 `<root>/tmp/.code-snapshot/dev.<hash16>.json.gz`
    （KEEP=4，按 mtime 清），命中只校验不重打 zip。

本模块只在编排/训练侧使用；节点不需要 Python。所有网络出口复用
`common.distribution.node_request`（鉴权、连接池、取消作用域都在那里）。
"""

from __future__ import annotations

import base64
import gzip
import hashlib
import json
import os
import re
import tempfile
import zipfile
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path

from common import distribution, settings
from common.codehash import compute_code_hash, compute_code_hash_from_entries
from common.distribution import NET_ERRORS
from common.paths import REPO_ROOT
from common.protocol import sampler_auth_key
from common.runtime import Runtime

PROBE_TIMEOUT_SEC = 3.0
PUSH_TIMEOUT_SEC = 180.0
BUNDLE_FORMAT = "dev-json-v1"
#: 磁盘缓存只按 codeHash 内容寻址（plan §7.2）：`tmp/.code-snapshot/dev.<hash16>.json.gz`，
#: 最近 4 份按 mtime 保留。无模块级可变状态，多进程/重启后仍可命中。
CACHE_KEEP = 4
_CACHE_DIR_REL = ("tmp", ".code-snapshot")
_CACHE_NAME_RE = re.compile(r"^dev\.([0-9a-f]{16})\.json\.gz$")


class DevCodeError(RuntimeError):
    """打包/推送失败；调用方按节点隔离，不能让整轮训练直接崩。"""


#: 探针/推送的传输面（`node_request` 的 OSError/HTTPException 族）+ 坏 JSON。
_PROBE_ERRORS: tuple[type[BaseException], ...] = (*NET_ERRORS, ValueError)
#: 打包面：本模块错误、磁盘、打包器自己的 RuntimeError/ValueError。
_PACK_ERRORS = (DevCodeError, OSError, RuntimeError, ValueError)


@dataclass(frozen=True)
class PackedBundle:
    code_hash: str
    digest: str
    body: bytes
    files: int
    raw_bytes: int


@dataclass(frozen=True)
class CodeSyncResult:
    expected: str
    probes: list[tuple[str, dict | None]]
    mode: str  # 'off' | 'clean' | 'dev' | 'local-only'
    pushed: tuple[str, ...] = ()
    cached: tuple[str, ...] = ()
    failed: tuple[tuple[str, str], ...] = ()
    #: ping 有应答但缺 `devCodeSupport` 的节点（旧 agent / `--dev-code` 未开）。
    unsupported: tuple[str, ...] = ()


@dataclass(frozen=True)
class CodeSyncHooks:
    """`ensure_cluster_code` 的测试/实验注入面（公开 seam，避免测试白盒改模块属性）。

    `expected_hash` 供单测模拟工作区 hash（不打真仓）；生产缺省现算 `compute_code_hash()`。
    """

    expected_hash: str | None = None
    pack: Callable[[], PackedBundle] | None = None
    request: Callable[..., tuple[int, bytes]] = distribution.node_request
    ping: Callable[..., dict | None] = distribution.node_ping


def _node_id(node: dict) -> str:
    return str(node.get("id") or node.get("url") or "?")


def _supports_dev_code(ping: dict | None) -> bool:
    """能力位门：旧 agent 缺位 / `--dev-code` 未开都视为不支持。"""
    return isinstance(ping, dict) and ping.get("devCodeSupport") is True


def _safe_rel(name: str) -> str:
    rel = name.replace("\\", "/")
    if not rel or rel.startswith("/") or any(part in ("", ".", "..") for part in rel.split("/")):
        raise DevCodeError(f"unsafe entry path: {name!r}")
    if "\x00" in rel or (len(rel) > 1 and rel[1] == ":"):
        raise DevCodeError(f"unsafe entry path: {name!r}")
    return rel


def _zip_entries(zip_path: Path) -> list[tuple[str, bytes]]:
    with zipfile.ZipFile(zip_path) as zf:
        out: list[tuple[str, bytes]] = []
        seen: set[str] = set()
        for info in zf.infolist():
            if info.is_dir():
                continue
            rel = _safe_rel(info.filename)
            if rel in seen:
                raise DevCodeError(f"duplicate zip entry: {rel}")
            seen.add(rel)
            out.append((rel, zf.read(info)))
    out.sort(key=lambda item: item[0])
    return out


def _write_entries(root: Path, entries: Iterable[tuple[str, bytes]]) -> None:
    for rel, content in entries:
        dest = root.joinpath(*rel.split("/"))
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(content)


def cache_dir(root: str | Path) -> Path:
    """内容寻址打包缓存目录（`<root>/tmp/.code-snapshot`）。"""
    return Path(root).resolve().joinpath(*_CACHE_DIR_REL)


def cache_path(dir_path: str | Path, code_hash: str) -> Path:
    """某个 codeHash 对应的缓存文件名。"""
    return Path(dir_path) / f"dev.{code_hash[:16]}.json.gz"


def _bundle_from_body(body: bytes, expected_hash: str) -> PackedBundle | None:
    """校验缓存体（形状/逐文件 sha/digest/codeHash）；坏缓存当未命中重打。"""
    try:
        payload = json.loads(gzip.decompress(body).decode("utf-8"))
        if (
            not isinstance(payload, dict)
            or payload.get("v") != 1
            or payload.get("codeHash") != expected_hash
        ):
            return None
        digest, raw_entries = payload.get("digest"), payload.get("entries")
        if not isinstance(digest, str) or not isinstance(raw_entries, list):
            return None
        entries: list[tuple[str, bytes]] = []
        seen: set[str] = set()
        for item in raw_entries:
            if not isinstance(item, dict):
                return None
            rel = _safe_rel(str(item.get("p", "")))
            sha, b64 = item.get("sha256"), item.get("d")
            if not isinstance(sha, str) or not isinstance(b64, str) or rel in seen:
                return None
            seen.add(rel)
            content = base64.b64decode(b64, validate=True)
            if hashlib.sha256(content).hexdigest() != sha:
                return None
            entries.append((rel, content))
        if compute_code_hash_from_entries(entries) != digest:
            return None
        return PackedBundle(
            code_hash=expected_hash,
            digest=digest,
            body=body,
            files=len(entries),
            raw_bytes=sum(len(content) for _, content in entries),
        )
    except (OSError, ValueError, KeyError, TypeError, DevCodeError):
        return None


def _read_cache(path: Path, expected_hash: str) -> PackedBundle | None:
    try:
        body = path.read_bytes()
    except OSError:
        return None
    bundle = _bundle_from_body(body, expected_hash)
    if bundle is None:
        try:
            path.unlink()
        except OSError:
            pass
        return None
    # 命中即刷新 mtime ⇒ 最近使用的哈希不会被 KEEP=4 淘汰。
    try:
        os.utime(path, None)
    except OSError:
        pass
    return bundle


def _prune_cache(dir_path: Path, keep: int = CACHE_KEEP) -> None:
    try:
        candidates = list(dir_path.iterdir())
    except OSError:
        return
    items: list[tuple[int, str, Path]] = []
    for p in candidates:
        if not _CACHE_NAME_RE.match(p.name):
            continue
        try:
            items.append((p.stat().st_mtime_ns, p.name, p))
        except OSError:
            continue
    # mtime 新 → 旧；只留最近 keep 份，其余删除（tmp 下可再生，不进 git）。
    items.sort(reverse=True)
    for _mtime, _name, p in items[keep:]:
        try:
            p.unlink()
        except OSError:
            pass


def _write_cache(dir_path: Path, code_hash: str, body: bytes) -> None:
    try:
        dir_path.mkdir(parents=True, exist_ok=True)
        tmp = dir_path / f".tmp-dev-{os.getpid()}-{code_hash[:16]}"
        tmp.write_bytes(body)
        os.replace(tmp, cache_path(dir_path, code_hash))
    except OSError:
        return
    _prune_cache(dir_path)


def pack_dev_bundle(
    repo_root: str | Path,
    *,
    log: Callable[[str], None] | None = None,
    zip_pack: Callable[..., str] | None = None,
) -> PackedBundle:
    """按 `pack_ts_code_zip` 的同一文件集打包；返回可 POST 的 gzip 字节。

    代码身份取工作区（含未提交改动）的 `compute_code_hash()`；包内另带
    `digest`，因为 ts_code 集合还包含测试/数据件，不能拿它冒充 codeHash。
    内容寻址缓存落在 `<root>/tmp/.code-snapshot/dev.<hash16>.json.gz`（KEEP=4），
    命中时校验缓存体与工作区起止 hash 后直接复用，不重打 zip。
    """
    if zip_pack is None:
        from remote.hub_client import pack_ts_code_zip as zip_pack

    root = Path(repo_root).resolve()
    before = compute_code_hash(root)
    cache = cache_dir(root)
    cached = _read_cache(cache_path(cache, before), before)
    if cached is not None:
        after = compute_code_hash(root)
        if before != after:
            raise DevCodeError("working tree codeHash changed while packing; retry next round")
        if log:
            log(f"[dev-code] cache hit codeHash={before[:12]}… ({cached.files} files)")
        return cached

    with tempfile.TemporaryDirectory(prefix="dev-code-pack-") as td:
        tmp = Path(td)
        zip_path = tmp / "ts_code.zip"
        zip_pack(root, zip_path)
        entries = _zip_entries(zip_path)

        # 先落临时根并重算：清单缺件/打包口径漂移都在这里拒绝。
        snap = tmp / "snap"
        snap.mkdir()
        _write_entries(snap, entries)
        after = compute_code_hash(root)
        if before != after:
            raise DevCodeError("working tree codeHash changed while packing; retry next round")
        actual = compute_code_hash(snap)
        if actual != before:
            raise DevCodeError(f"packed snapshot codeHash {actual[:12]} != workspace {before[:12]}")

        digest = compute_code_hash_from_entries(entries)
        payload = {
            "v": 1,
            "codeHash": before,
            "digest": digest,
            "entries": [
                {
                    "p": rel,
                    "sha256": hashlib.sha256(content).hexdigest(),
                    "d": _b64_entry(content),
                }
                for rel, content in entries
            ],
        }
        raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode(
            "utf-8"
        )
        body = gzip.compress(raw, mtime=0)
        _write_cache(cache, before, body)
        if log:
            log(
                f"[dev-code] packed {len(entries)} files, {sum(len(c) for _, c in entries)} bytes "
                f"raw -> {len(body)} bytes gzip, codeHash={before[:12]}…"
            )
        return PackedBundle(
            code_hash=before,
            digest=digest,
            body=body,
            files=len(entries),
            raw_bytes=sum(len(content) for _, content in entries),
        )


def _b64_entry(content: bytes) -> str:
    return base64.b64encode(content).decode("ascii")


def _probe_node(
    node: dict,
    code_hash: str,
    *,
    request: Callable[..., tuple[int, bytes]],
    timeout: float = PROBE_TIMEOUT_SEC,
) -> tuple[dict | None, str]:
    url = str(node.get("url") or "").rstrip("/")
    try:
        status, body = request(f"{url}/v1/code?sha={code_hash}", sampler_auth_key(node), timeout)
    except _PROBE_ERRORS as e:  # 探针失败只是「不确定」，POST 仍可继续
        return None, f"{type(e).__name__}: {e}"
    if status == 404:
        return None, "dev-code endpoint missing (old agent or --dev-code off)"
    if status != 200:
        return None, f"HTTP {status}"
    try:
        info = json.loads(body.decode("utf-8"))
    except ValueError as e:
        return None, f"bad probe JSON: {e}"
    return (info if isinstance(info, dict) else None), ""


def _push_node(
    node: dict,
    bundle: PackedBundle,
    *,
    request: Callable[..., tuple[int, bytes]],
    timeout: float = PUSH_TIMEOUT_SEC,
) -> tuple[str, str]:
    """返回 `(status, detail)`；status ∈ pushed/cached/failed。"""
    url = str(node.get("url") or "").rstrip("/")
    probe, why = _probe_node(node, bundle.code_hash, request=request)
    if probe and probe.get("cached") is True and probe.get("active") is True:
        return "cached", ""
    if probe is None and why.startswith("dev-code endpoint missing"):
        return "failed", why
    headers = {
        "Content-Type": "application/json",
        "Content-Encoding": "gzip",
        "X-Code-Sha256": bundle.code_hash,
        "X-Code-Format": BUNDLE_FORMAT,
    }
    try:
        status, body = request(
            f"{url}/v1/code?sha={bundle.code_hash}",
            sampler_auth_key(node),
            timeout,
            data=bundle.body,
            headers=headers,
            method="POST",
        )
    except _PROBE_ERRORS as e:
        return "failed", f"{type(e).__name__}: {e}"
    if status != 200:
        text = body.decode("utf-8", "replace")[:200] if body else ""
        return "failed", f"HTTP {status}: {text}"
    try:
        info = json.loads(body.decode("utf-8"))
    except ValueError as e:
        return "failed", f"bad push JSON: {e}"
    if not isinstance(info, dict) or info.get("ok") is not True:
        return "failed", f"unexpected push reply: {info!r}"
    return "pushed", ""


def dev_code_sync_enabled(cfg: dict | None = None) -> bool:
    """配置开关 `rl.dev_code_sync` 或一次性的 `NN_DEV_CODE_SYNC=1`（唯一解读见 common.settings）。"""
    if settings.dev_code_sync_from_env():
        return True
    if not cfg:
        return False
    rl = cfg.get("rl")
    return bool(rl.get("dev_code_sync", False)) if isinstance(rl, dict) else False


def _normalize_nodes(nodes: Iterable[dict]) -> list[dict]:
    return [n for n in nodes if n.get("enabled", True)]


def _ping_all(
    nodes: list[dict], *, timeout: float, ping: Callable[..., dict | None] = distribution.node_ping
) -> list[tuple[str, dict | None]]:
    if not nodes:
        return []
    with Runtime(scope="dev-code-ping", workers=min(8, len(nodes))) as rt:
        pings = rt.map(
            lambda n: ping(str(n.get("url") or ""), sampler_auth_key(n), timeout=timeout),
            nodes,
        )
    return [(_node_id(n), p) for n, p in zip(nodes, pings, strict=True)]


def _off_result(
    node_list: list[dict],
    probes: list[tuple[str, dict | None]] | None,
    timeout: float,
    ping: Callable[..., dict | None],
) -> CodeSyncResult:
    """同步关闭 ⇒ 完全旧口径（self 自报；延迟 import 避免无谓拖入 codehash_ref）。"""
    from common import codehash_ref

    ref = probes if probes is not None else _ping_all(node_list, timeout=timeout, ping=ping)
    return CodeSyncResult(
        expected=codehash_ref.reference_code_hash(node_list, ref),
        probes=ref,
        mode="off",
    )


@dataclass
class _PushOutcome:
    pushed: list[str]
    cached: list[str]
    failed: list[tuple[str, str]]
    repinged: list[dict]


def _push_targets(
    targets: list[dict],
    bundle: PackedBundle,
    request: Callable[..., tuple[int, bytes]],
) -> _PushOutcome:
    with Runtime(scope="dev-code-push", workers=min(8, len(targets))) as rt:
        outcomes = rt.map(
            lambda n: (n, _push_node(n, bundle, request=request)),
            targets,
        )
    out = _PushOutcome([], [], [], [])
    for node, (status, detail) in outcomes:
        nid = _node_id(node)
        if status == "pushed":
            out.pushed.append(nid)
            out.repinged.append(node)
        elif status == "cached":
            out.cached.append(nid)
            out.repinged.append(node)
        else:
            out.failed.append((nid, detail))
    return out


def _verify_pushed(
    out: _PushOutcome,
    by_id: dict[str, dict | None],
    expected: str,
    timeout: float,
    ping: Callable[..., dict | None],
) -> None:
    """200 不等于真的切上了：以重 ping 的节点自报 hash 收尾。"""
    if not out.repinged:
        return
    fresh = _ping_all(out.repinged, timeout=timeout, ping=ping)
    by_id.update({nid: p for nid, p in fresh})
    verified = set(out.pushed) | set(out.cached)
    for nid in verified:
        p = by_id.get(nid)
        if p is not None and p.get("codeHash") == expected:
            continue
        why = (
            "post-push ping missing"
            if p is None
            else f"post-push codeHash={str(p.get('codeHash') or '')[:8] or 'none'} != {expected[:8]}"
        )
        out.failed.append((nid, why))
        if nid in out.pushed:
            out.pushed.remove(nid)
        if nid in out.cached:
            out.cached.remove(nid)


def ensure_cluster_code(
    nodes: Iterable[dict],
    probes: list[tuple[str, dict | None]] | None = None,
    *,
    sync: bool | None = None,
    log: Callable[[str], None] | None = None,
    status_timeout: float = PROBE_TIMEOUT_SEC,
    hooks: CodeSyncHooks | None = None,
) -> CodeSyncResult:
    """按 `plan/dev-code-snapshot.plan.md` §7.3 决策表同步一轮。

    同步关闭 ⇒ 完全旧口径（返回参考 hash，不打包/不请求）。同步开启 ⇒
    expected 恒为工作区 codeHash；推送失败的节点留在旧 hash，由后续门禁排除。
    """
    h = hooks or CodeSyncHooks()
    node_list = _normalize_nodes(list(nodes))
    # `_sync_enabled` 的旧一次性 env 覆盖也统一走 common.settings 的单家口径。
    enabled = settings.dev_code_sync_from_env() if sync is None else sync
    if not enabled:
        return _off_result(node_list, probes, status_timeout, h.ping)

    expected = h.expected_hash or compute_code_hash()
    current = (
        probes if probes is not None else _ping_all(node_list, timeout=status_timeout, ping=h.ping)
    )
    by_id = {nid: p for nid, p in current}
    if node_list and all(
        (p := by_id.get(_node_id(n))) is not None and p.get("codeHash") == expected
        for n in node_list
    ):
        return CodeSyncResult(expected=expected, probes=current, mode="clean")

    need = [
        n
        for n in node_list
        if not ((p := by_id.get(_node_id(n))) and p.get("codeHash") == expected)
    ]
    # plan §7.3：只推声明了 `devCodeSupport` 的节点；旧 agent / `--dev-code` 关闭
    # 的节点保持旧 hash，随后被现有 codeHash 门排除（fail-closed，不猜）。
    targets = [n for n in need if _supports_dev_code(by_id.get(_node_id(n)))]
    unsupported = tuple(
        _node_id(n)
        for n in need
        if (p := by_id.get(_node_id(n))) is not None and not _supports_dev_code(p)
    )
    if not targets:
        return _no_eligible(expected, current, need, by_id, unsupported, log)

    try:
        bundle = h.pack() if h.pack is not None else pack_dev_bundle(REPO_ROOT)
    except _PACK_ERRORS as e:
        if log:
            log(f"[dev-code] pack failed: {e} — local-only")
        return CodeSyncResult(
            expected=expected,
            probes=current,
            mode="local-only",
            failed=(("pack", str(e)),),
            unsupported=unsupported,
        )
    if bundle.code_hash != expected:
        # 打包期间工作区被编辑；本轮不发，避免把“半份代码”推到节点。
        if log:
            log(
                f"[dev-code] codeHash moved while packing "
                f"({bundle.code_hash[:12]} != {expected[:12]}) — local-only"
            )
        return CodeSyncResult(
            expected=expected,
            probes=current,
            mode="local-only",
            failed=(("pack", "codeHash changed while packing"),),
            unsupported=unsupported,
        )

    out = _push_targets(targets, bundle, h.request)
    _verify_pushed(out, by_id, expected, status_timeout, h.ping)
    updated = [(_node_id(n), by_id.get(_node_id(n))) for n in node_list]
    mode = "dev" if out.pushed or out.cached else "local-only"
    if log:
        fail_txt = ",".join(f"{nid}({why})" for nid, why in out.failed) or "-"
        unsupported_txt = f" unsupported={','.join(unsupported)}" if unsupported else ""
        log(
            f"[dev-code] desired={expected[:12]}… mode={mode} "
            f"pushed={len(out.pushed)} cached={len(out.cached)} "
            f"failed={fail_txt}{unsupported_txt}"
        )
    return CodeSyncResult(
        expected=expected,
        probes=updated,
        mode=mode,
        pushed=tuple(out.pushed),
        cached=tuple(out.cached),
        failed=tuple(out.failed),
        unsupported=unsupported,
    )


def _no_eligible(
    expected: str,
    current: list[tuple[str, dict | None]],
    need: list[dict],
    by_id: dict[str, dict | None],
    unsupported: tuple[str, ...],
    log: Callable[[str], None] | None,
) -> CodeSyncResult:
    if log:
        offline = [_node_id(n) for n in need if by_id.get(_node_id(n)) is None]
        parts = []
        if unsupported:
            parts.append(f"unsupported={','.join(unsupported)} (needs --dev-code)")
        if offline:
            parts.append(f"offline={','.join(offline)}")
        log(
            f"[dev-code] desired={expected[:12]}… mode=local-only "
            + (" ".join(parts) if parts else "no eligible node")
        )
    return CodeSyncResult(
        expected=expected,
        probes=current,
        mode="local-only" if need else "clean",
        unsupported=unsupported,
    )
