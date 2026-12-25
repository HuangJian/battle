"""dev-json-v1 打包器的固定 fixture、缓存与边缘测试（plan/dev-code-snapshot.plan.md §10.1/§10.4）。

固定 fixture 在 `tests/fixtures/dev-bundle/`：
  * Python 侧本文件用 `pack_dev_bundle` 重打并逐字节对账 `bundle.json.gz` 与 `expected.json`；
  * TS 侧 `sampler/tests/code-snapshot.test.ts` 读同一份 gzip，用 `parseDevBundle` +
    `computeCodeHashAt` 验证与 Python `compute_code_hash` 同一值（固定 fixture，不依赖真仓）。
"""

from __future__ import annotations

import gzip
import hashlib
import json
import os
import shutil
from pathlib import Path

import pytest

import remote.hub_client as hub_client
from common.codehash import compute_code_hash
from remote import dev_code

REPO = Path(__file__).resolve().parents[3]
FIXTURE = REPO / "tests" / "fixtures" / "dev-bundle"
FIXTURE_REPO = FIXTURE / "repo"


def _copy_fixture(tmp_path: Path) -> Path:
    root = tmp_path / "repo"
    shutil.copytree(FIXTURE_REPO, root)
    return root


def test_python_pack_fixture_matches_pinned_bundle(tmp_path: Path) -> None:
    """固定 fixture 的 codeHash/digest/gzip 字节与跨语言契约钉子。"""
    root = _copy_fixture(tmp_path)
    packed = dev_code.pack_dev_bundle(root)
    expected = json.loads((FIXTURE / "expected.json").read_text(encoding="utf-8"))
    assert packed.code_hash == compute_code_hash(root) == expected["codeHash"]
    assert packed.digest == expected["digest"]
    assert packed.files == expected["files"]
    assert packed.raw_bytes == expected["rawBytes"]
    assert packed.body == (FIXTURE / "bundle.json.gz").read_bytes()
    assert hashlib.sha256(packed.body).hexdigest() == expected["gzipSha256"]
    payload = json.loads(gzip.decompress(packed.body))
    assert payload["v"] == 1
    assert payload["codeHash"] != payload["digest"]  # 清单外测试/数据件必须只进 digest


def test_gzip_mtime_does_not_affect_bundle_bytes(tmp_path: Path) -> None:
    """源文件 mtime 与 gzip 头 mtime 都不参与内容寻址。"""
    a, b = _copy_fixture(tmp_path / "a"), _copy_fixture(tmp_path / "b")
    os.utime(a / "src" / "a.ts", (100_000, 100_000))
    os.utime(b / "src" / "a.ts", (1_700_000_000, 1_700_000_000))
    pa, pb = dev_code.pack_dev_bundle(a), dev_code.pack_dev_bundle(b)
    assert pa.body == pb.body
    assert pa.body[4:8] == b"\x00\x00\x00\x00"  # gzip.compress(..., mtime=0)


def test_pack_rejects_edit_during_pack(tmp_path: Path) -> None:
    """打包途中工作区被编辑（起止 codeHash 抖动）⇒ 响亮拒绝，不发半份包。"""
    root = _copy_fixture(tmp_path)
    src = root / "src" / "a.ts"

    def editing_pack(repo_root, zip_path, **kwargs):
        result = hub_client.pack_ts_code_zip(repo_root, zip_path, **kwargs)
        src.write_text("export const a = 999\n", encoding="utf-8")
        return result

    with pytest.raises(dev_code.DevCodeError, match="changed while packing"):
        dev_code.pack_dev_bundle(root, zip_pack=editing_pack)
    assert not dev_code.cache_dir(root).exists()


def test_disk_cache_hit_skips_repack_and_prunes_to_keep(tmp_path: Path) -> None:
    """cache hit 不重打 zip；按 mtime 只保留最近 KEEP=4 份。"""
    root = _copy_fixture(tmp_path)
    first = dev_code.pack_dev_bundle(root)
    cache = dev_code.cache_dir(root)
    cache_file = dev_code.cache_path(cache, first.code_hash)
    assert cache_file.read_bytes() == first.body

    def must_not_pack(*args, **kwargs):
        raise AssertionError("cache hit must not repack")

    assert dev_code.pack_dev_bundle(root, zip_pack=must_not_pack) == first

    src = root / "src" / "a.ts"
    hashes = [first.code_hash]
    for i in range(5):
        src.write_text(f"export const a = {i + 2}\n", encoding="utf-8")
        hashes.append(dev_code.pack_dev_bundle(root).code_hash)
    names = sorted(p.name for p in cache.glob("dev.*.json.gz"))
    assert len(names) == dev_code.CACHE_KEEP == 4
    assert f"dev.{hashes[-1][:16]}.json.gz" in names
    assert f"dev.{hashes[0][:16]}.json.gz" not in names


def test_corrupt_cache_entry_repacks(tmp_path: Path) -> None:
    """缓存被截断/损坏时丢弃并重打，不影响正常下发。"""
    root = _copy_fixture(tmp_path)
    first = dev_code.pack_dev_bundle(root)
    cache_file = dev_code.cache_path(dev_code.cache_dir(root), first.code_hash)
    cache_file.write_bytes(b"not a gzip bundle")
    again = dev_code.pack_dev_bundle(root)
    assert again.body == first.body
    assert cache_file.read_bytes() == first.body
