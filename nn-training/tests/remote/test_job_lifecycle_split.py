"""拆分的**契约守卫**：作业取活 / 生命周期 / 回传面永住 `remote/job_lifecycle.py`（S4 第八刀，2026-09-23）。

搬走的一整块连续代码（17 个顶层名）：`peek_jobs` · `request_priority` · `claim_job` ·
`_priority_rank` · `acquire_job` · `job_started` · `job_ready` · `abandon_job` · `job_status` ·
`start_cancel_watcher` · `post_result` · `release_job` · `worker_tag` · `_failure_detail` ·
`job_body_error` · `report_job_failure` · `heartbeat`。`remote/worker.py` 2348 → 1805 行。

这是 S4 里 **seam 最密**的一刀（全仓对这簇有 60+ 处 `monkeypatch.setattr`），所以本文件钉得比
前几刀细：

1. **定义唯一** —— 不许在 `worker.py` 里再实现一遍；
2. **依赖方向** —— `job_lifecycle` 只许向下依赖（`common.*` / `remote.{http,wire,bulk_sched}`），
   不得 import `remote.worker`（那才是环）；
3. **转发同一对象** —— 宿主与测试都从 `remote.worker` 取这些名字；
4. **顶层零可变状态** —— 这簇是纯函数面，搬它不搬状态：顶层不许出现可变容器或 `global`；
5. ✭ **注入点分档（本刀的主坑）**，两个方向各一条**功能性**断言：
   档位一（宿主调用点，**第十刀后已搬到 `remote/job_round.py`**）：`_prefetch_fill` 里的 `peek_jobs`
   ⇒ patch `remote.job_round`（该功能性断言随函数一起搬进 `tests/remote/test_job_round_split.py`）；
   档位二（簇内互调，已随簇搬走）：`acquire_job` → `peek_jobs`/`request_priority`/`claim_job`
   ⇒ patch `remote.job_lifecycle`。**两个方向都要有断言**，否则「patch 打偏而测试全绿」查不出来。
6. ✭ **`_request` 一族在 `worker.py` 已无调用点** —— `patch remote.worker._request` 从本刀起是
   **空操作**。转发名保留是因为仍有测试直接 import 它（`tests/remote/test_loopback_http_no_proxy.py`），
   不是因为还有人调用。谁在 worker 里写出新的 `_request` 调用点，这条会红。
7. ✭ **「引用即接缝」** —— `worker_loop` 把 `post_result` 当**值**传出去
   （`ResultUploader(upload=post_result, …)`），读的同样是 `worker` 的模块全局 ⇒
   `patch remote.worker.post_result` **照旧有效**。这条最容易被误判成「worker 里没有调用点 ⇒
   那 9 处 patch 全失效了」，所以判据必须用 AST 的 **`Load`**（引用）而不是 `Call`（调用）。
"""

from __future__ import annotations

import ast
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import remote.job_lifecycle as jl_mod
import remote.worker as worker_mod
from remote.job_lifecycle import AcquireSpec, PostResultSpec
from tests.helpers import remote_dag as dag


# P0-8 第一百五十八刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)




JL_FILE = ROOT / "remote" / "job_lifecycle.py"
WORKER_FILE = ROOT / "remote" / "worker.py"

MOVED_NAMES = {
    "_failure_detail",
    "_priority_rank",
    "abandon_job",
    "acquire_job",
    "claim_job",
    "heartbeat",
    "job_body_error",
    "job_ready",
    "job_started",
    "job_status",
    "peek_jobs",
    "post_result",
    "release_job",
    "report_job_failure",
    "request_priority",
    "start_cancel_watcher",
    "worker_tag",
}
ALLOWED_IMPORTS = {
    # `common.env_probe`（plan/worker-name-readable）：worker_tag 的环境/link 判据——
    # 纯函数（同参同值、零状态），符合本簇「纯函数面」的定位。
    "common.env_probe",
    # 2026-11-14（python.refactor.md §P0-6）：行日志时间戳改走 `common.logutil`。
    "common.logutil",
    "common.protocol",
    # 2026-11-17（§P1-6 第四批）：取消观察线程归 `Runtime`（`cancel-<jid前8>-watch`）；
    # `common.runtime` 是 L0、stdlib-only 的并发所有者。
    "common.runtime",
    "common.text",
    "remote.bulk_sched",
    "remote.http",
    # 2026-11-28（P0-8 第二代）：出站线路端口的**协议与组装壳**（L0，零仓内 import）。
    # 本簇不再裸调 `_request` / `_wire_add`，而是走 `WIRE`（缺省由这里的两个原语组装）。
    "common.ports",
    "remote.wire",
}

#: `worker.py` 里已无**调用点**的 `_request` 一族（值仍可转发）。
NO_CALL_SITE_IN_WORKER = {
    "_bulk_pace",
    "_request",
    "_sched_headers",
    "_warn_non_200",
    "_wire_add",
}


def _tree(path: Path) -> ast.Module:
    return ast.parse(path.read_text(encoding="utf-8"))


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


def _names(path: Path, ctx: type[ast.expr_context]) -> set[str]:
    """该文件里以**裸名字**出现、且处于指定上下文（`Load` = 引用 / `Call` 另判）的名字。"""
    return {
        n.id for n in ast.walk(_tree(path)) if isinstance(n, ast.Name) and isinstance(n.ctx, ctx)
    }


def _bare_calls(path: Path) -> set[str]:
    return {
        n.func.id
        for n in ast.walk(_tree(path))
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)
    }


def _module_assign_value(tree: ast.Module, name: str) -> ast.expr | None:
    """模块顶层 `name = …` / `name: T = …` 的右值。

    端口组装点必须按 AST 判：字面量断言会被缩进/换行/注释尾随便一次格式化改红，
    而对齐的是「这一行仍然是 PortPair(两个原语)」这件事本身。
    """
    for node in tree.body:
        if (
            isinstance(node, ast.AnnAssign)
            and isinstance(node.target, ast.Name)
            and node.target.id == name
        ) or (
            isinstance(node, ast.Assign)
            and any(isinstance(t, ast.Name) and t.id == name for t in node.targets)
        ):
            return node.value
    return None


# ─────────────────────────── 结构契约 ───────────────────────────


def test_moved_names_are_defined_in_job_lifecycle_and_not_redefined_in_worker() -> None:
    """定义唯一：搬走的名字只在 `job_lifecycle.py` 里实现。"""
    assert _defined(JL_FILE) >= MOVED_NAMES, sorted(MOVED_NAMES - _defined(JL_FILE))
    leftovers = MOVED_NAMES & _defined(WORKER_FILE)
    assert leftovers == set(), f"worker.py 里仍在实现这些名字（应只做转发）：{sorted(leftovers)}"


def test_job_lifecycle_only_depends_downwards_and_stays_within_its_whitelist() -> None:
    """无环 + 白名单：对账走**全局账本**（`tests/helpers/remote_dag.py`），不再各自写一份。

    原先这里是「不得 import `remote.worker`」+ 本地白名单；现在交付给共用实现：
    顶层 intra-remote 边严格向下 · 任何 import 不得碰 `rl` · 顶层仓内依赖 ⊆ `ALLOWED_IMPORTS`。
    """
    dag.assert_remote_module("remote.job_lifecycle", allowed_project_imports=ALLOWED_IMPORTS)


def test_worker_forwards_every_moved_name_as_the_same_object() -> None:
    """宿主与测试都从 `remote.worker` 取这些名字 ⇒ 必须是同一对象（`from x import y as y`）。"""
    for name in sorted(MOVED_NAMES):
        assert hasattr(worker_mod, name), f"remote.worker 丢了 {name}"
        assert getattr(worker_mod, name) is getattr(jl_mod, name), (
            f"remote.worker.{name} 不是 remote.job_lifecycle.{name}（转发成了副本）"
        )


def test_job_lifecycle_has_no_top_level_mutable_state() -> None:
    """搬走的是**纯函数面**（零模块级状态）——顶层不该多出可变容器，也不该有 `global`。"""
    mutable: set[str] = set()
    for node in _tree(JL_FILE).body:
        pairs: list[tuple[str, ast.expr | None]] = []
        if isinstance(node, ast.Assign):
            pairs = [(t.id, node.value) for t in node.targets if isinstance(t, ast.Name)]
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            pairs = [(node.target.id, node.value)]
        for name, value in pairs:
            if not name.startswith("__") and isinstance(value, (ast.Dict, ast.List, ast.Set)):
                mutable.add(name)
    assert mutable == set(), f"job_lifecycle.py 顶层多了可变容器：{sorted(mutable)}"
    globals_decl = [node.names for node in ast.walk(_tree(JL_FILE)) if isinstance(node, ast.Global)]
    assert globals_decl == [], (
        f"job_lifecycle.py 里出现 `global`（状态该住 wire/http）：{globals_decl}"
    )


# ───────────────────────── 注入点分档（本刀主坑） ─────────────────────────


def test_cluster_internal_seam_is_the_job_lifecycle_module(monkeypatch) -> None:
    """✭ 档位二：`acquire_job` → `peek_jobs` / `request_priority` / `claim_job` 是**簇内互调**，
    解析在 **`remote.job_lifecycle`** 的模块全局。

    「把 `remote.worker.peek_jobs` / `request_priority` / `claim_job` 全换成炸弹，只 patch
    `remote.job_lifecycle` 那一份」必须仍然成功——反过来（只 patch worker）就是本步最容易犯、
    且**测试全绿**的静默错误。
    """

    def bomb(*a, **k):
        raise AssertionError("打偏：应 patch job_lifecycle")

    _set(
        monkeypatch,
        worker_mod,
        **{name: bomb for name in ("peek_jobs", "request_priority", "claim_job")},
    )

    _set(
        monkeypatch,
        jl_mod,
        peek_jobs=lambda *a, **k: ([{"job_id": "j1", "manifest": {"m": 1}, "course": "c1"}], False),
    )
    _set(
        monkeypatch,
        jl_mod,
        request_priority=lambda *a, **k: {"epoch": 3, "priorities": {"j1": "highest"}},
    )
    _set(
        monkeypatch,
        jl_mod,
        claim_job=lambda *a, **k: {"job_id": "j1", "manifest": {"m": 1}, "status": "ok"},
    )

    got = worker_mod.acquire_job(AcquireSpec("http://hub", "tok", worker_id="host:1"))
    assert got is not None and got["job_id"] == "j1", got
    assert got["course"] == "c1", "claim 响应里缺的 course 由候选补上（该字段来自簇内互调）"


# ✭ 原「档位一：`_prefetch_fill` 走 `remote.worker.peek_jobs`」的功能性断言已随 S4 第十刀
# （`_prefetch_fill` 搬到 `remote/job_round.py`）**搬进 `tests/remote/test_job_round_split.py`**——
# 那里它有同样的形状（把 `remote.job_lifecycle.peek_jobs` 换成炸弹、`remote.job_round.peek_jobs`
# 记数），只是 patch 目标从 `remote.worker` 变成 `remote.job_round`。留这条注释是为了让
# 「档位一去哪了」可追（删掉断言而不留指路 = 下一个读的人会以为它从没存在过）。


def test_request_family_has_no_call_site_in_worker_any_more() -> None:
    """★ 警报：`_request` 一族在 `worker.py` 里已**没有调用点**。

    转发名仍在（有测试直接 import `remote.worker._request`），但「patch `remote.worker._request`
    以改变某个函数的行为」从此是**空操作**——写这类测试的人该去 patch 调用点所在模块
    （`remote.job_lifecycle` / `remote.http`）。谁在 worker 里写出新的调用点，这条会红。
    """
    src = WORKER_FILE.read_text(encoding="utf-8")
    calls = _bare_calls(WORKER_FILE)
    stale = sorted(NO_CALL_SITE_IN_WORKER & calls)
    assert stale == [], f"worker.py 里又出现这些调用了——seam 分档需重判：{stale}"
    # 转发名仍在（否则 `tests/remote/test_loopback_http_no_proxy.py` 会 import 失败）
    assert hasattr(worker_mod, "_request") and "_request as _request" in src
    # 反向：这些调用点确实都搬到了簇里（否则上面那条是空的）。
    # 2026-11-28（P0-8 第二代）起传输原语不再**裸调**：`_request` / `_wire_add` 只出现在
    # `WIRE = PortPair(request=…, add=…)` 这一行（组装点），真正的调用是 `WIRE.request` /
    # `WIRE.add` —— 所以这里的判据改成「端口组装行仍在」，它同时钉住缺省实现的两个来源
    # （`remote.http._request` / `remote.wire._wire_add`，见 `test_wire_seam.py`）。
    jl_calls = _bare_calls(JL_FILE)
    assert "_bulk_pace" in jl_calls, "簇里连让路 hook 都没了 ⇒ 上面那条成了空判据"
    wire_value = _module_assign_value(_tree(JL_FILE), "WIRE")
    assert isinstance(wire_value, ast.Call), "`WIRE` 没了 ⇒ 所有 `WIRE.request` 调用点无处解析"
    assert ast.unparse(wire_value.func) == "PortPair", ast.unparse(wire_value)
    assert {k.arg for k in wire_value.keywords} == {"request", "add"}, ast.unparse(wire_value)


def test_host_reference_counts_as_a_seam_keeps_post_result_patches_alive() -> None:
    """★ 「引用即接缝」：会话装配（`_open_loop`）把 `post_result` 当**值**传出去
    （`UploadSpec(upload=post_result, …)`），读的仍是 `worker` 的模块全局。

    所以全仓那 9 处 `patch remote.worker.post_result` **没有**因为本刀失效——判据要用 AST 的
    `Load`（引用）而不是 `Call`（调用），否则会把它们误判成死注入。
    2026-11-26 第四十格把装配搬进 `_open_loop`：判据跟着接缝走，仍是「宿主命名空间里传值」。
    """
    loads: dict[str, set[str]] = {}
    for node in _tree(WORKER_FILE).body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            loads[node.name] = {
                n.id
                for n in ast.walk(node)
                if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)
            }
    # 适配器（旧 4 参 + kw → PostResultSpec）内部按模块全局调 `post_result`，
    # 于是 `patch remote.worker.post_result` 仍能拦住真正的回传。
    assert "post_result" in loads.get("_upload_result", set()), (
        "适配器不再引用 post_result ⇒ `patch remote.worker.post_result` 变空操作，"
        "那批测试要改指 remote.job_lifecycle"
    )
    assert "_upload_result" in loads.get("_open_loop", set())
    src = WORKER_FILE.read_text(encoding="utf-8")
    assert "upload=_upload_result" in src, "引用形态变了（不再是关键字实参传值）——seam 需重判"


def test_upload_adapter_builds_post_result_spec() -> None:
    """旧 4 参 + kw 的回传形状必须装进 `PostResultSpec`（2026-11-28 现场：
    `post_result() got an unexpected keyword argument 'lease_token'`）。

    2026-11-30 P0-8：形状由公开 `post_result_spec` 直接给出，不再 monkeypatch
    `post_result` 再回读入参。
    """
    spec: PostResultSpec = worker_mod.post_result_spec(
        "http://hub", "tok", "jid1", {"a": 1}, lease_token="L", mode="backup", worker_id="w"
    )
    assert (spec.base_url, spec.token, spec.jid, spec.result) == ("http://hub", "tok", "jid1", {"a": 1})
    assert (spec.lease_token, spec.mode, spec.worker_id) == ("L", "backup", "w")
