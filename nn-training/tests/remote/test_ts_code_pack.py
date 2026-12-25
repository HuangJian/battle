"""ts_code.zip 白名单门禁（2026-09-21）：native 共享库必须随包走。

为什么值得一条单测：离线训练任务的 rollout 跑在 PPO 云机上，云机**既没有 clang、也不持仓库**
（worker 只拿到 ts_code.zip 解出来的一棵树，见 remote/worker.py::ensure_ts_code）。native
features 后端是 `src/nn/conv/conv_native_adapter.ts` 用**模块相对路径** `prebuilt/<平台>/…`
找库的，所以只要打包白名单漏了 `.dll/.so/.dylib`，云机上就是「无库可加载 ⇒ 首用 attestation
跳过 ⇒ 静默回落 wasm」——不报错、只是每局回到 1338ms。这条测试就是那个静默的哨兵。
（wasm 内核 `src/nn/conv/prebuilt/wasm/conv.wasm` 走 `.wasm` 后缀那条链，同样必须在包里。）

覆盖三件：
  ① 产物齐全：`manifest.json` 里登记的每个目标都在包里（且是 0755，便于 dlopen）；
  ② 白名单没有漏/溢：`.wasm` 与代表性子目录仍在；`.md/.map/node_modules` 之类不进包；
  ③ 可复现：同内容两次打包 sha 相同（云机按 sha 做内容寻址缓存，漂了就永远命中不了）；
  ④ 缺目录时**响亮**报错（带重建命令），而不是静默打出一个小包。
"""

from __future__ import annotations

import gzip
import json
import zipfile
from pathlib import Path

import pytest

from remote.hub_client import (
    TS_CODE_BINARY_DIRS,
    TS_CODE_BINARY_SUFFIXES,
    HubClientError,
    pack_ts_code_zip,
)

ROOT = Path(__file__).resolve().parents[3]
PREBUILT_REL = TS_CODE_BINARY_DIRS[0]


def _pack(tmp_path: Path) -> tuple[Path, str, list[str]]:
    out = tmp_path / "ts_code.zip"
    sha = pack_ts_code_zip(ROOT, out)
    with zipfile.ZipFile(out) as z:
        return out, sha, z.namelist()


def test_native_prebuilt_libs_are_packed(tmp_path: Path) -> None:
    """每个登记目标都进包，且可执行位保留（dlopen 只需要读权限，但 0755 更符合预期）。"""
    manifest = json.loads((ROOT / PREBUILT_REL / "manifest.json").read_text(encoding="utf-8"))
    targets = [t for t in manifest["targets"]]
    assert targets, "prebuilt manifest 里一个目标都没有——先跑 native-build.ts --cross"

    out, _sha, names = _pack(tmp_path)
    with zipfile.ZipFile(out) as z:
        for t in targets:
            arc = f"{PREBUILT_REL}/{t['id']}/{t['lib']}"
            assert arc in names, f"ts_code 缺 native 库：{arc}（云机上会静默回落 wasm）"
            info = z.getinfo(arc)
            assert info.file_size == t["bytes"], f"{arc} 字节数不符（被打包/传输改过？）"
            assert info.external_attr >> 16 & 0o111, f"{arc} 没有可执行位"
    # prebuilt 里的产物只有共享库后缀（+ wasm 内核）——不该有别的杂物
    stray = [
        n
        for n in names
        if n.startswith(PREBUILT_REL + "/")
        and not n.endswith(TS_CODE_BINARY_SUFFIXES)
        and not n.endswith(".wasm")
        # manifest.json 是产物矩阵的审计件（源码 sha / flags / 每目标产物 sha），
        # 也在 `src/nn/` 哈希集内 ⇒ 必须随包走（见 TS_CODE_EXTRA_FILES）。
        and n != f"{PREBUILT_REL}/manifest.json"
    ]
    assert stray == [], f"prebuilt 目录里混进了非产物文件：{stray}"
    # wasm 内核也必须在包里（它与 6 个 native 目标同源、同一门禁）
    assert f"{PREBUILT_REL}/wasm/conv.wasm" in names, "ts_code 缺 wasm 内核（云机上会静默回落 TS）"


def test_whitelist_still_covers_ts_runtime(tmp_path: Path) -> None:
    """漏一个 .ts/.wasm 云机上就炸——这条与 real_bun 的真跑互为上下半场。"""
    _out, _sha, names = _pack(tmp_path)
    for arc in (
        "tools/sim/export-rl-rollout.ts",
        "src/nn/conv/prebuilt/wasm/conv.wasm",
        "src/nn/conv/conv.ts",  # 生产咽喉（native → wasm → TS）
        "src/nn/conv/conv_native_adapter.ts",  # native 后端的加载器本身也得在
        "src/nn/conv/conv_wasm_adapter.ts",  # wasm 后端
        "src/nn/conv/native-prebuilt.ts",  # 平台→目录名映射（漏了它云机上找不到库）
        # 清单配套件：节点靠它们算 codeHash（漏了 ⇒ 空集 hash ⇒ 永远过不了节点门）
        "sampler/codehash-files.txt",
        "sampler/sampler-agent.ts",  # 节点在本树里跑它：没打进来就是 FATAL: 找不到 sampler-agent.ts
        "tools/det-golden.v1.sha256",
        "src/nn/conv/conv.c",
        "src/nn/conv/prebuilt/manifest.json",
    ):
        assert arc in names, f"ts_code 缺 {arc}"
    # 不该进包的（噪声 / 依赖树 / 临时物）
    assert not [n for n in names if n.endswith(".md")]
    assert not [n for n in names if n.endswith(".map")]
    assert not [n for n in names if n.startswith("tools/node_modules")]
    assert not [n for n in names if "/tmp/" in n]


def test_pack_is_reproducible(tmp_path: Path) -> None:
    """内容寻址缓存的前提：同内容 → 同 sha（固定时间戳打包）。"""
    a = tmp_path / "a.zip"
    b = tmp_path / "b.zip"
    sha_a = pack_ts_code_zip(ROOT, a)
    sha_b = pack_ts_code_zip(ROOT, b)
    assert sha_a == sha_b
    assert a.read_bytes() == b.read_bytes()


def test_missing_prebuilt_dir_fails_loudly(tmp_path: Path) -> None:
    """仓里没有 prebuilt 目录（没跑 --cross）⇒ 响亮报错并给出重建命令，不打一个小包蒙混。"""
    fake = tmp_path / "repo"
    (fake / "src").mkdir(parents=True)
    (fake / "tools").mkdir(parents=True)
    (fake / "sampler").mkdir(parents=True)
    with pytest.raises(HubClientError) as e:
        pack_ts_code_zip(fake, tmp_path / "out.zip")
    assert "native-build.ts --cross" in str(e.value)


def test_ts_code_tree_reproduces_code_hash(tmp_path: Path) -> None:
    """★ 解出来的树必须能算出**同一个** codeHash（2026-12-04，§9-U6 核实）。

    云节点 git 全挂时（DSW / 被墙是常态，见 `rollout.ipynb::_wait_hub_code`）只拿到
    `/code` + `/ts_code` 两份包，agent 就在这棵 TS 树上跑 —— 它启动第一件事是按
    `sampler/codehash-files.txt` 展开文件集算 codeHash。清单缺席 ⇒ 两侧实现都返回
    空集 ⇒ `codeHash = e3b0c442…` ⇒ hub 端 `check_code_hash` 永远 mismatch，节点永远
    不接单（日志只说「代码不符 / 未同步」，指向完全错误的下一步）。

    这条测试把「包里带的件」与「清单要哈希的件」钉成同一个集合：清单新增任何
    `.ts/.jsonc/.wasm` 之外的件（`.c/.h/.json/.txt/.sha256`）而打包器没跟上，它立刻红。
    """
    from common import codehash as ch

    expected = ch.compute_code_hash()
    out = tmp_path / "ts_code.zip"
    pack_ts_code_zip(ROOT, out)
    tree = tmp_path / "tree"
    with zipfile.ZipFile(out) as z:
        z.extractall(tree)

    # 与 `tests/common/test_codehash.py` 同一手法：改写**公开**模块常量 + finally 还原。
    # （不用 monkeypatch：G21 白盒预算只减不增，且这里靠的正是那两枚公开缝。）
    prev_root, prev_manifest = ch.REPO_ROOT, ch.CODE_HASH_MANIFEST
    ch.REPO_ROOT = tree
    ch.CODE_HASH_MANIFEST = str(tree / "sampler" / "codehash-files.txt")
    try:
        got = ch.compute_code_hash()
    finally:
        ch.REPO_ROOT, ch.CODE_HASH_MANIFEST = prev_root, prev_manifest
    assert got == expected, (
        "ts_code.zip 解出来的树算不出同一个 codeHash ⇒ 清单点名的件没进包；"
        "补进 remote/hub_client.py::TS_CODE_EXTRA_FILES 再跑"
    )


def test_dev_bundle_matches_zip_file_set_and_non_ts_manifest_entry(tmp_path: Path) -> None:
    """plan §10.1：固定 fixture 里清单点名非 `.ts/.jsonc/.wasm` 件（manifest.json），
    `pack_ts_code_zip` 与 `pack_dev_bundle` 的文件集一致，且解包后两侧 codeHash 相同。"""
    import shutil

    from common.codehash import compute_code_hash
    from remote import dev_code

    fixture = ROOT / "tests" / "fixtures" / "dev-bundle" / "repo"
    manifest = fixture / "sampler" / "codehash-files.txt"
    assert "src/nn/conv/prebuilt/manifest.json" in manifest.read_text(encoding="utf-8")
    expected = compute_code_hash(fixture, manifest)
    zip_path = tmp_path / "ts_code.zip"
    pack_ts_code_zip(fixture, zip_path)
    tree = tmp_path / "tree"
    with zipfile.ZipFile(zip_path) as z:
        zip_names = set(z.namelist())
        z.extractall(tree)
    assert compute_code_hash(tree, tree / "sampler" / "codehash-files.txt") == expected

    # dev bundle 要写 `<root>/tmp/.code-snapshot` 缓存 ⇒ 在临时副本上打，不脏固定 fixture。
    copy = tmp_path / "repo"
    shutil.copytree(fixture, copy)
    packed = dev_code.pack_dev_bundle(copy)
    assert packed.code_hash == expected
    payload = json.loads(gzip.decompress(packed.body))
    assert {e["p"] for e in payload["entries"]} == zip_names
