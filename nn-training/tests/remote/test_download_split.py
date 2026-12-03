"""拆分的**契约守卫**：下载簇永住 `remote/download.py`（S4 第七刀，2026-09-23）。

搬走的组（252 行）：`_progress_logger` · `download_payload` · `download_code` ·
`download_ts_code` · `download_blob` · `_cache_blob` · `resolve_blob` · `ensure_ts_code`。
`remote/worker.py` 2579 → 2348 行。

**S4 第十二刀（2026-09-24）扩到「物料落地三兄弟」**：`_ensure_payload`（payload → 清场重建
`work_dir/<jid>/` + 解 shard）与 `_ensure_code`（code.zip → `code_cache/<sha>/` + `sys.path[0]`）
从 `run_job` 整段搬进本模块，与原有的 `ensure_ts_code` 并列。`worker.py` **1039 → 1033**
（净减不多：搬走 69 行，换回的是三兄弟的**返回值解包**与两条转发注释）；`download.py` 313 → 519。

本文件钉六件事：

1. **定义唯一**——不许在 `worker.py` 里再实现一遍；
2. **依赖方向**——`download` 只许依赖 `common.protocol` / `remote.http` / `remote.wire` /
   `remote.bulk_sched`（全向下），不得 import `remote.worker`；
3. **转发同一对象**；
4. **顶层无新增可变容器**；
5. ✭ **注入点分档（本刀的主坑）**：`resolve_blob` 调 `download_blob` 是**组内互调**，
   在本模块命名空间解析 ⇒ 必须 patch `remote.download`；而**宿主**（`run_job` /
   `_prefetch_fill`）调的 `download_*` 仍按**裸名字**解析在**各自所在的宿主模块** ⇒
   `run_job` ⇒ patch `remote.worker`；`_prefetch_fill` ⇒ patch `remote.job_round`
   （S4 第十刀把它搬走了，本文件的宿主断言随之分成两档）。
   两个方向各一条断言，防「patch 打偏而测试全绿」。
   **第十二刀后 `run_job` 不再是 `download_*` 的宿主**：物料落地整段进了本模块
   ⇒ `payload` / `code` 两个下载函数也归「组内」档，`run_job` 只读三个 `_ensure_*`。
6. **`_progress_logger` 仍恰好两份**（本模块 + `remote/tailscale_boot.py`）——它是**有意的孪生**
   （tailscale_boot 要独立拉取），谁再抄第三份就红。
"""

from __future__ import annotations

import ast
import hashlib
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import remote.download as download_mod
import remote.worker as worker_mod
from common.protocol import BLOB_OPT, ProtocolError, RetryableError
from remote.download import BlobAsk, CodeAsk, PayloadAsk
from tests.helpers import remote_dag as dag
from tests.helpers import source_scan


def _set(monkeypatch, target, **over) -> None:
    """按名批量换模块属性（P0-8 第一百二十六刀）。

    本文件的 patch 面是下载腿三步 / 解包，全是公开位。
    """
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)

DL_FILE = ROOT / "remote" / "download.py"
WORKER_FILE = ROOT / "remote" / "worker.py"
#: S4 第十刀后 `_prefetch_fill` 住这里（它也是 `download_*` 的一个宿主调用点）。
ROUND_FILE = ROOT / "remote" / "job_round.py"
#: 2026-11-18（长函数第三十五刀）：物料落地的宿主调用点随 `run_job` 的相位搬到这里
#: （`land_materials`）。`run_job` 自身不再读 `_ensure_*`。
SHELL_FILE = ROOT / "remote" / "job_shell.py"

MOVED_NAMES = {
    "_cache_blob",
    "_ensure_code",
    "_ensure_payload",
    "ensure_ts_code",
    "_progress_logger",
    "resolve_blob",
    "download_blob",
    "download_code",
    "download_payload",
    "download_ts_code",
}
#: 物料落地三兄弟（宿主 `run_job` 按裸名字读它们 ⇒ 它们是**活**的 `remote.worker` 转发名）。
LANDING_NAMES = ("_ensure_payload", "_ensure_code", "ensure_ts_code")
ALLOWED_IMPORTS = {
    # ★ 2026-10-30（用户口径「准备完成行只留必要读数」）：`common.logutil`（L0 stdlib-only）
    # 提供**秒数/字节**的紧凑口径（`secs` / `kb`）——两处各写一种小数位就是两种口径。
    "common.logutil",
    "common.protocol",
    "remote.bulk_sched",
    "remote.course_cache",
    # 2026-11-28（P0-8 批三）：取整份字节的端口（`FETCH.get`）。零仓内 import ⇒ 不新增向上边。
    "common.ports",
    "remote.http",
    "remote.job_fs",
    # 2026-10-15（离线 delta 事故）：`resolve_init_weights` 返回前把 delta 容器落地成整份
    # （`remote.weights_standard`，L1：只靠 `common.*` + `remote.weights_delta`）。
    # 方向仍是向下（download 是 L3）——允许清单放行的是**层**，不是「随便多一个依赖」。
    "remote.weights_standard",
    "remote.wire",
}


def _tree(path: Path) -> ast.Module:
    return source_scan.parse(str(path))


def _defined(path: Path) -> set[str]:
    out: set[str] = set()
    for node in _tree(path).body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            out.add(node.name)
        elif isinstance(node, ast.Assign):
            out.update(t.id for t in node.targets if isinstance(t, ast.Name))
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            out.add(node.target.id)
    return out


def test_moved_names_are_defined_in_download_and_not_redefined_in_worker() -> None:
    """定义唯一：搬走的名字只在 `download.py` 里实现。"""
    assert _defined(DL_FILE) >= MOVED_NAMES, sorted(MOVED_NAMES - _defined(DL_FILE))
    leftovers = MOVED_NAMES & _defined(WORKER_FILE)
    assert leftovers == set(), f"worker.py 里仍在实现这些名字（应只做转发）：{sorted(leftovers)}"


def test_download_only_depends_downwards_and_stays_within_its_whitelist() -> None:
    """无环 + 白名单：对账走**全局账本**（`tests/helpers/remote_dag.py`），不再各自写一份。

    原先这里是「不得 import `remote.worker`」+ 本地白名单；现在交付给共用实现：
    顶层 intra-remote 边严格向下 · 任何 import 不得碰 `rl` · 顶层仓内依赖 ⊆ `ALLOWED_IMPORTS`。
    """
    dag.assert_remote_module("remote.download", allowed_project_imports=ALLOWED_IMPORTS)


def test_worker_forwards_every_moved_name_as_the_same_object() -> None:
    """宿主与测试都从 `remote.worker` 取这些名字 ⇒ 必须是同一对象。"""
    for name in MOVED_NAMES:
        assert hasattr(worker_mod, name), f"remote.worker 丢了 {name}"
        assert getattr(worker_mod, name) is getattr(download_mod, name), (
            f"remote.worker.{name} 不是 remote.download.{name}（转发成了副本）"
        )


def test_download_has_no_top_level_mutable_container() -> None:
    """搬走的是函数簇（零模块级状态）——顶层不该多出可变容器。"""
    mutable: set[str] = set()
    for node in _tree(DL_FILE).body:
        pairs: list[tuple[str, ast.expr | None]] = []
        if isinstance(node, ast.Assign):
            pairs = [(t.id, node.value) for t in node.targets if isinstance(t, ast.Name)]
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            pairs = [(node.target.id, node.value)]
        for name, value in pairs:
            if not name.startswith("__") and isinstance(value, (ast.Dict, ast.List, ast.Set)):
                mutable.add(name)
    assert mutable == set(), f"download.py 顶层多了可变容器：{sorted(mutable)}"


def test_intra_module_seam_is_the_download_module(monkeypatch, tmp_path: Path) -> None:
    """✭ 组内互调：`resolve_blob` → `download_blob` 解析在 **`remote.download`**。

    「把 `remote.worker.download_blob` 换成炸弹、`remote.download.download_blob` 返回真字节」
    必须仍然成功——反过来（只 patch worker）就是本步最容易犯的静默错误。
    """
    raw = b"opt-bytes"
    sha = hashlib.sha256(raw).hexdigest()
    _set(
        monkeypatch,
        worker_mod,
        download_blob=lambda *a, **k: (_ for _ in ()).throw(AssertionError("打偏")),
    )
    _set(monkeypatch, download_mod, download_blob=lambda *a, **k: raw)
    got, hit, src = download_mod.resolve_blob(
        BlobAsk(blob_root=tmp_path / "blob_cache",
        name=BLOB_OPT,
        sha=sha,
        inline_b64="",
        jid="j",
        base_url="http://hub",
        token="t",
        preloaded=None,
        log=lambda _m: None),
    )
    assert got == raw and hit is False and src == "download"


def test_empty_base_url_is_deterministic_and_never_retried() -> None:
    """★ 2026-10-04 现场回归（x20-adv-acc）：base_url 为空 = 确定性配置错误，一次都别重试。

    旧行为：urllib 抛 `ValueError: unknown url type: '/jobs/…/blob?name=opt'`，被当瞬时抖动
    退避重试 3 次（白等 6s+、日志引导不到根因），整段在 PPO 之前失败。现在当场 ProtocolError
    且正文点名最常见的两条修法（包/锚点没带 blob 字节 / 在线腿没给 --hub-url）。
    """
    from remote.download import download_blob

    calls: list[str] = []
    with pytest.raises(ProtocolError, match="没有 hub 地址"):
        download_blob(
            "",
            "tok",
            "j" * 16,
            BLOB_OPT,
            log=calls.append,
        )
    assert calls == [], "确定性失败不该留下「2s 后重试」这类日志（一次都不重试）"


def _bare_loads(path: Path, names: set[str]) -> dict[str, set[str]]:
    """这些宿主函数各自把模块全局当**裸名字**读的全部名字（AST `Load` = 引用即接缝）。"""
    loads: dict[str, set[str]] = {}
    for node in _tree(path).body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names:
            loads[node.name] = {
                n.id
                for n in ast.walk(node)
                if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)
            }
    return loads


def test_host_callers_still_resolve_their_own_host_namespace() -> None:
    """宿主侧相反档位：裸名字解析在**调用点所在的模块**。

    * `land_materials`（`remote/job_shell.py`，2026-11-18 从 `run_job` 搬出）只读
      公开物料端口 `MATERIALS`——`download_payload` / `download_code` 的调用点已随第十二刀
      进了 `remote.download` ⇒ 对它们 patch `remote.worker` / `remote.job_shell` 都**静默失效**；
    * 预取链路（第十刀搬到 `remote/job_round.py`：`_prefetch_fill` →
      `_payload_via_cache`）仍读 `download_payload` ⇒
      `tests/remote/test_soft_hold_prefetch.py` 要 patch `remote.job_round`。

    若哪天某一处改成 `download.download_payload(...)`（属性访问），对应的 patch 会静默失效——
    本断言就是那个警报。
    """
    host = _bare_loads(SHELL_FILE, {"land_materials", "run_iter_phase"})
    assert set(host) == {"land_materials", "run_iter_phase"}, (
        f"job_shell.py 的 `download_*` 宿主变了：{set(host)}"
    )
    assert "MATERIALS" in host["land_materials"], "land_materials 不再读公开物料端口"
    assert "ensure_ts_code" in host["run_iter_phase"], "run_iter_phase 不再读 ensure_ts_code"
    for name in ("_ensure_payload", "_ensure_code"):
        assert name not in host["land_materials"], f"land_materials 绕过端口直读 {name}"
    for name in ("download_payload", "download_code"):
        assert name not in host["land_materials"], (
            f"land_materials 又直接读 {name} 了——物料落地应当只在 remote.download 里发生"
        )

    # 2026-12-02：下载调用从 `_prefetch_fill` 搬进 `_payload_via_cache`（前者撞 150 行
    # 形状预算，且「字节从哪来」与「下完怎么暂存/解包」是两件事）。判据不变 —— 名字仍必须
    # 解析在 `remote.job_round` 命名空间里，`test_soft_hold_prefetch` 的 patch 目标才成立。
    fill = _bare_loads(ROUND_FILE, {"_prefetch_fill", "_payload_via_cache"})
    assert set(fill) == {"_prefetch_fill", "_payload_via_cache"}, (
        f"job_round.py 的预取链路变了：{set(fill)}"
    )
    assert "download_payload" in fill["_payload_via_cache"], (
        "预取下载必须走本模块的 `download_payload`（属性式访问会让 patch 静默失效）"
    )

    # 且两处都**没有**属性式访问（否则就是换了命名空间）
    for path in (SHELL_FILE, ROUND_FILE):
        text = source_scan.read_text(str(path))
        assert "download.download_" not in text and "download_mod.download_" not in text, path.name


def test_run_job_no_longer_calls_any_download_helper() -> None:
    """★ 第十二刀 + 第三十五刀的形状断言：落地相位里**零** `download_*` 调用点。

    这条比「名字还在不在」更硬：可以把调用点写成 `download.download_payload(...)` 或
    另抄一段内联逻辑而不碰任何名字表，AST 级的「不许有调用点」两种都挡。
    """
    called: dict[str, set[str]] = {}
    port_calls: set[str] = set()
    for node in _tree(SHELL_FILE).body:
        if not isinstance(node, ast.FunctionDef) or node.name not in {
            "land_materials",
            "run_iter_phase",
        }:
            continue
        called[node.name] = {
            n.func.id
            for n in ast.walk(node)
            if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)
        }
        if node.name == "land_materials":
            port_calls = {
                ast.unparse(n.func)
                for n in ast.walk(node)
                if isinstance(n, ast.Call)
                and isinstance(n.func, ast.Attribute)
                and ast.unparse(n.func).startswith("MATERIALS.")
            }
    assert called, "没找到 land_materials / run_iter_phase"
    for func, names in called.items():
        stray = sorted(
            n for n in names if n.startswith("download_") or n in {"_cache_blob", "resolve_blob"}
        )
        assert stray == [], f"{func} 里还有下载/缓存的调用点：{stray}——物料落地应当在 _ensure_* 里"
    for name in ("_ensure_payload", "_ensure_code"):
        assert name not in called["land_materials"], f"land_materials 绕过端口直调 {name}"
    assert {"MATERIALS.ensure_payload", "MATERIALS.ensure_code"} <= port_calls
    assert "ensure_ts_code" in called["run_iter_phase"], "run_iter_phase 没有调 ensure_ts_code"


def test_landing_call_sites_pass_every_parameter() -> None:
    """★ 接口双向一致：`land_materials` 对落地函数的**每个**形参都传了（漏一个就红）。

    这是本刀最可能的失误形态（13 个形参跨两个调用）。位置实参按序对齐 `signature.parameters`，
    关键字参数按名对齐；两边合起来必须**恰好**等于形参集合——多传（打错关键字名）也红。
    """
    import inspect

    from remote import job_shell as shell_mod

    sigs = {
        "MATERIALS.ensure_payload": inspect.signature(shell_mod.MATERIALS.ensure_payload),
        "MATERIALS.ensure_code": inspect.signature(shell_mod.MATERIALS.ensure_code),
    }
    seen: set[str] = set()
    for node in _tree(SHELL_FILE).body:
        if not isinstance(node, ast.FunctionDef) or node.name != "land_materials":
            continue
        for call in (n for n in ast.walk(node) if isinstance(n, ast.Call)):
            if not isinstance(call.func, ast.Attribute):
                continue
            func = ast.unparse(call.func)
            if func not in sigs:
                continue
            seen.add(func)
            params = list(sigs[func].parameters)
            positional = [
                p
                for p in params
                if sigs[func].parameters[p].kind is not inspect.Parameter.KEYWORD_ONLY
            ]
            passed_pos = [a for a in call.args if not isinstance(a, ast.Starred)]
            passed_kw = {k.arg for k in call.keywords if k.arg}
            assert len(passed_pos) <= len(positional), f"{func} 位置实参过多"
            covered = set(positional[: len(passed_pos)]) | passed_kw
            assert covered == set(params), (
                f"{func} 的形参没被完整覆盖：漏了 {sorted(set(params) - covered)}；"
                f"多传/打错名 {sorted(covered - set(params))}"
            )
    assert seen == set(sigs), f"land_materials 没调全落地端口：{seen}"


def test_payload_and_code_downloads_resolve_in_this_module(monkeypatch, tmp_path: Path) -> None:
    """★ 功能性（本刀最关键的一条）：两个落地函数取字节时读的是**本模块**的下载函数。

    这是「patch 打偏」的正面警报：把炸弹放 `remote.worker.download_*`、真值放本模块，
    落地必须成功走到「sha 不匹配 ⇒ RetryableError」那一步（拿非 payload 字节，
    校验不过就停在那，不写任何文件）。
    """
    wrong = b"not-the-real-thing"
    called: list[str] = []

    def _boom(*_a, **_k):
        raise AssertionError("patch 打偏到了 remote.worker 命名空间")

    def _record(name):
        def _fn(*_a, **_k):
            called.append(name)
            return wrong

        return _fn

    _set(monkeypatch, worker_mod, download_payload=_boom)
    _set(monkeypatch, worker_mod, download_code=_boom)
    _set(monkeypatch, download_mod, download_payload=_record("payload"))
    _set(monkeypatch, download_mod, download_code=_record("code"))

    manifest = {"payload_sha256": "0" * 64, "code_sha256": "1" * 64}
    with pytest.raises(RetryableError):
        download_mod._ensure_payload(
            PayloadAsk(
                base_url="http://hub",
                token="t",
                jid="j1",
                manifest=manifest,
                work_dir=tmp_path,
                preloaded=None,
                log=lambda _m: None,
            )
        )
    with pytest.raises(RetryableError):
        download_mod._ensure_code(
            CodeAsk("http://hub",
            "t",
            "j1",
            manifest,
            tmp_path / "j1",
            tmp_path,
            code_cache_root=None,
            preloaded=None,
            log=lambda _m: None),
        )
    assert called == ["payload", "code"], called
    # 没留下任何半截目录（sha 校验在写盘之前）
    assert not (tmp_path / "j1" / "code.zip").exists()


def test_progress_logger_still_has_exactly_two_production_copies() -> None:
    """`_progress_logger` 的孪生是**有意**的（tailscale_boot 独立拉取）⇒ 全仓恰好两份。

    先撤一道**廉价子串预筛**（`read_text`，缓存，~0.05ms/文件）再解析：判据是「这个文件里
    定义了 `_progress_logger`」，而函数名本身就是源码里的字面量 ⇒ 不含该子串的文件
    **不可能**定义它，预筛不丢判据。原来对 653 个文件全量 `ast.parse`（冷启动 ~2.7s，
    大头是 GC 在遍历刚建出来的 AST —— 见 `tests/helpers/source_scan.py` 的 2026-09-29 改判）。
    """
    # 2026-10-27（flake）：**跳过 `tmp/`**。它是仓库的 scratch 根 —— venv、A/B worktree、
    # 评审用的整树副本都住那里，两类事故同时命中过：
    #   ① 耗时：`tmp/paddle-venv` 躺着 2723 个 site-packages `.py`，本用例实测 40.11s
    #      顶穿 30s 预算（同一次会话里单跑只要 ~1s）；
    #   ② 判据：整树副本里当然也有 `def _progress_logger`，会把「恰好两份」变成三份。
    # 判据本身不限「谁不许多一份」 —— 只是扫描面限定在**源码**（与
    # `source_scan.logic_py_files` / `py_files(<包>)` 的取法同口径）。
    skip = {".venv", "__pycache__", "tmp"}
    found = sorted(
        path.relative_to(ROOT).as_posix()
        for path in ROOT.rglob("*.py")
        if not (skip & set(path.parts))
        and "_progress_logger" in source_scan.read_text(str(path))
        and "_progress_logger" in _defined(path)
    )
    assert found == ["remote/download.py", "remote/tailscale_boot.py"], found


# ─────────────── 第十三刀：staged 快路径（plan/prefetch-stage-unpack §2.2/§2.6） ───────────────
#
# 预取线程把 payload 解好、`take()` 只交路径，**搬入**在这里（`_ensure_payload`）做唯一一次
# （晚于 `run_job` 的 `_result.json` 复用检查 —— 评审 P0-3）。三条判据：staged 命中不下载
# 不解包、暂存不在时**就地回退**关键下载、`payload_nbytes` 与字节路径的 `len()` 同口径。


def _packed(root: Path, *, shards: int = 1, tag: str = "a") -> bytes:
    """造一份**真**归档（tar.xz）：shard 目录带 `manifest.json` + 根级 `init_weights.json`。"""
    from common.payload import pack_payload

    src = root / f"src_{tag}"
    dirs: list[Path] = []
    for i in range(shards):
        d = src / f"w{i}"
        d.mkdir(parents=True, exist_ok=True)
        (d / "manifest.json").write_text(json.dumps({"tag": tag}), encoding="utf-8")
        (d / "ep.bin").write_text(tag, encoding="utf-8")
        dirs.append(d)
    init = src / "init_weights.json"
    init.write_text(json.dumps({"tag": tag}), encoding="utf-8")
    out = src / "payload.tar.xz"
    pack_payload([str(d) for d in dirs], {"it": 1}, out, extra_files=[init])
    return out.read_bytes()


def test_staged_payload_is_adopted_without_download_or_unpack(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """staged 命中：**不下载、不写 payload、不解包**，只把已解好的那份搬进 `job_dir`。"""
    staged = tmp_path / "prefetch" / "j1" / "shards"
    (staged / "w0").mkdir(parents=True)
    (staged / "w0" / "manifest.json").write_text("{}", encoding="utf-8")
    (staged / "init_weights.json").write_text("{}", encoding="utf-8")

    def _boom(*_a: object, **_k: object) -> bytes:
        raise AssertionError("staged 路径不该再下载/解包")

    _set(monkeypatch, download_mod, download_payload=_boom)
    _set(monkeypatch, download_mod, unpack_payload_or_fail=_boom)
    landed = download_mod._ensure_payload(
        PayloadAsk(
            base_url="http://hub",
            token="t",
            jid="j1",
            manifest={"payload_sha256": "x" * 64},
            work_dir=tmp_path,
            preloaded={"staged_dir": str(staged), "payload_nbytes": 4242, "unpack_sec": 3.3},
            log=lambda _m: None,
        )
    )
    assert landed.staged is True
    assert landed.payload_nbytes == 4242 and landed.dl_sec == 0.0 and landed.unpack_sec == 3.3
    assert landed.job_dir == tmp_path / "j1"
    assert (landed.job_dir / "init_weights.json").exists(), "根级文件必须随搬入一起到位"
    assert not (landed.job_dir / "payload.tar.xz").exists(), "staged 路径不写 payload"
    assert landed.shard_dirs == [str(landed.job_dir / "w0")]


def test_staged_payload_missing_falls_back_to_the_critical_download(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """暂存不在（被清/prune 掉了）⇒ 一行日志 + **就地回退**关键下载（预取不是任务）。"""
    packed = _packed(tmp_path, tag="fb")
    _set(monkeypatch, download_mod, download_payload=lambda *a, **k: packed)
    logs: list[str] = []
    landed = download_mod._ensure_payload(
        PayloadAsk(
            base_url="http://hub",
            token="t",
            jid="j2",
            manifest={"payload_sha256": hashlib.sha256(packed).hexdigest()},
            work_dir=tmp_path,
            preloaded={
                        "staged_dir": str(tmp_path / "gone" / "shards"),
                        "payload_nbytes": 1,
                        "unpack_sec": 1.0,
                    },
            log=logs.append,
        )
    )
    assert landed.staged is False and landed.payload_nbytes == len(packed)
    assert (landed.job_dir / "payload.tar.xz").exists(), "回退后必须走字节路径（写 payload + 解包）"
    assert any("回退关键下载" in m for m in logs), logs


def test_staged_adopt_refreshes_mtime_so_prune_cannot_evict_the_current_job_dir(
    tmp_path: Path,
) -> None:
    """★ 2026-10-15 事故（真机 worker 连炸 3 次 `FileNotFoundError: init_weights.json`）。

    机理：`staged.rename(job_dir)` **保留被移动目录的 mtime**（= 预取解包那一刻，
    `remote/prefetch.py` 的 `tmp.rename(d / "shards")`），而紧跟的 `prune_job_dirs(keep=2)`
    按 mtime 丢最旧 —— 工作区里别的 job 目录的 mtime 都被收尾写入（`_persist_result` 落
    `<job_dir>/_result.json`）抬到了"刚刚"，于是**当前正在处理的这一份反而是最旧的**，
    被自己当场删掉。之后 `resolve_init_weights` 写 `job_dir/init_weights.json` 时父目录已不存在
    ⇒ `FileNotFoundError`（`Errno 2`，路径正是文件本身）。

    这条路径的**静默性**是它最贵的地方：`_adopt_staged` 照样返回 `landed`，
    `shard_dirs` 悄悄变成 `[]`，直到后面写权重才响亮——所以判据钉在"搬入后目录必须还在"。

    触发条件 = 「预取 → claim」的间隔里，另外两个 job 目录的 mtime 被抬高过（实测出事的
    那份间隔 53s/53s/87s，而健康命中只有 1–3s）。
    """
    import os
    import time

    # 两个"上一个 job"：mtime 抬到现在（真机由 `<job_dir>/_result.json` 收尾写入抬高）。
    for name in ("aaaa1111", "bbbb2222"):
        d = tmp_path / name
        d.mkdir()
        (d / "_result.json").write_text("{}", encoding="utf-8")
        os.utime(d, None)

    # 预取解包产物：mtime 停在 10 分钟前（模拟预取时刻，rename 不会刷新它）。
    jid = "cccc3333"
    staged = tmp_path / "prefetch" / jid / "shards"
    (staged / "w0").mkdir(parents=True)
    (staged / "w0" / "manifest.json").write_text("{}", encoding="utf-8")
    before = time.time() - 600
    os.utime(staged, (before, before))

    landed = download_mod._adopt_staged(
        staged,
        jid=jid,
        work_dir=tmp_path,
        preloaded={"payload_nbytes": 1, "unpack_sec": 0.1},
        log=lambda _m: None,
        bundle=None,
    )
    assert landed is not None
    job_dir = tmp_path / jid
    assert job_dir.is_dir(), "staged 搬入的 job 目录被自己的 prune 删了（rename 后没抬 mtime）"
    assert landed.shard_dirs == [str(job_dir / "w0")]
    # 搬入必须把 mtime 抬到**预取时刻之后**（`prune_job_dirs` 的保序键靠它认「最近用过」）。
    # 相对判据：比的是"预取那一刻"这个本地读数，不是墙钟绝对值 ⇒ 不赌机器快慢。
    assert job_dir.stat().st_mtime > before


def test_payload_nbytes_equals_the_byte_length_on_the_byte_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """字节路径的 `payload_nbytes` == `len(raw)`（改名不许改口径；worker 的 wire 账读它）。"""
    packed = _packed(tmp_path, tag="nb")
    _set(monkeypatch, download_mod, download_payload=lambda *a, **k: packed)
    landed = download_mod._ensure_payload(
        PayloadAsk(
            base_url="http://hub",
            token="t",
            jid="j3",
            manifest={"payload_sha256": hashlib.sha256(packed).hexdigest()},
            work_dir=tmp_path,
            preloaded=None,
            log=lambda _m: None,
        )
    )
    assert landed.staged is False and landed.payload_nbytes == len(packed)


def test_payload_cache_hit_skips_the_second_download(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """同 sha 的第二份 job：payload 从本地缓存读，**零 `download_payload`**。

    code 更新重部署 / job 重派时，大语料不该再走一遍网络；缓存键就是 manifest 的
    `payload_sha256`（身份唯一权威），不是 job id。
    """
    packed = _packed(tmp_path, tag="cache")
    sha = hashlib.sha256(packed).hexdigest()
    _set(monkeypatch, download_mod, download_payload=lambda *a, **k: packed)
    first = download_mod._ensure_payload(
        PayloadAsk(
            base_url="http://hub",
            token="t",
            jid="cache1",
            manifest={"payload_sha256": sha},
            work_dir=tmp_path,
            preloaded=None,
            log=lambda _m: None,
        )
    )
    assert first.payload_nbytes == len(packed)
    assert (tmp_path / "payload_cache" / sha).read_bytes() == packed

    def _boom(*_a: object, **_k: object) -> bytes:
        raise AssertionError("缓存命中后不该再下载 payload")

    _set(monkeypatch, download_mod, download_payload=_boom)
    logs: list[str] = []
    second = download_mod._ensure_payload(
        PayloadAsk(
            base_url="http://hub",
            token="t",
            jid="cache2",
            manifest={"payload_sha256": sha},
            work_dir=tmp_path,
            preloaded=None,
            log=logs.append,
        )
    )
    assert second.payload_nbytes == len(packed) and second.dl_sec == 0.0
    assert (second.job_dir / "payload.tar.xz").exists()
    assert any("payload cache hit" in m for m in logs), logs


def test_corrupt_payload_cache_falls_back_and_is_repaired(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """缓存文件内容与 sha 不符 ⇒ 删掉回源，并用新下载的字节修好缓存（不静默用坏字节）。"""
    packed = _packed(tmp_path, tag="repair")
    sha = hashlib.sha256(packed).hexdigest()
    cache = tmp_path / "payload_cache" / sha
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_bytes(b"not-the-payload")
    _set(monkeypatch, download_mod, download_payload=lambda *a, **k: packed)
    logs: list[str] = []
    landed = download_mod._ensure_payload(
        PayloadAsk(
            base_url="http://hub",
            token="t",
            jid="repair1",
            manifest={"payload_sha256": sha},
            work_dir=tmp_path,
            preloaded=None,
            log=logs.append,
        )
    )
    assert landed.payload_nbytes == len(packed)
    assert cache.read_bytes() == packed
    assert any("损坏" in m for m in logs), logs


def test_prune_job_dirs_spares_payload_cache(tmp_path: Path) -> None:
    """`payload_cache/` 必须在 prune 豁免名单里——否则每轮被当旧 job 目录删掉，缓存永不命中。

    与 2026-09-17 `blob_cache` 漏项、`course_cache` / `prefetch` 的豁免用例同型。
    """
    from remote.job_fs import prune_job_dirs

    work = tmp_path / "work"
    work.mkdir()
    for name in ("job-a", "job-b", "job-c", "payload_cache"):
        (work / name).mkdir()
    removed = prune_job_dirs(work, keep=1, log=lambda _m: None)
    assert removed >= 1, "prune 没动手，用例没测到东西"
    assert (work / "payload_cache").exists(), "payload 语料缓存被当旧 job 目录删了"


def test_scan_shard_dirs_matches_the_unpacker(tmp_path: Path) -> None:
    """`_scan_shard_dirs` 与 `common.payload.unpack_payload` 的 shard 判别同口径（等价性对照）。

    两处扫盘（解包器一次、staged 搬入后一次）必须给出同一份名单——否则 D14/装载会在
    staged 路径上看到另一组 shard。
    """
    from common.payload import unpack_payload

    packed = _packed(tmp_path, shards=2, tag="eq")
    zpath = tmp_path / "eq.tar.xz"
    zpath.write_bytes(packed)
    dest = tmp_path / "unpacked"
    dest.mkdir()
    _manifest, shard_dirs = unpack_payload(zpath, dest)
    scanned = download_mod._scan_shard_dirs(dest)
    assert [Path(p).name for p in scanned] == [Path(p).name for p in shard_dirs]
    assert len(scanned) == 2, "对照没测到东西（shard 名单为空）"
