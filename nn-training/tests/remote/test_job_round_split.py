"""拆分的**契约守卫**：`worker_loop` 的「每 job 一轮」永住 `remote/job_round.py`（S4 第十刀，2026-09-24）。

## 这一刀切了什么

`worker_loop` 原来是一个把**两种东西**织在一起的 while：轮询壳（多 hub round-robin、停机感知、
空闲退出）与**一轮**（177 行：取活已定 → 起三个旁路线程 → `run_job` → 交回传 → finally 全收）。
本刀拿走后者：

```
worker_loop（留 worker.py）  轮询 / claim / halt / idle / --once / 回传收尾（uploader.close）
    └─ run_one_round() ──►  job_round.py（L4）  旁路线程组 + run_job_fn + 交回传 + RoundOutcome
配套下沉：
    _prefetch_fill ──────►  job_round.py     （它只被这一轮启动；依赖最深 L3 ⇒ 本来就该在这层）
    settle_result ───────►  job_round.py     （原 `_result_settled` 闭包，只服务这一轮的 async 落定）
    PREFETCH_WIRE_ID / PREFETCH_ROUND_SEC ──► job_round.py
```

`remote/worker.py` **1281 → 1042** 行；新模块 **418** 行。

## 为什么是 L4（与 `train_core` 同层）

账本（`tests/helpers/remote_dag.py`）把 `LAYERS` 定义为**拓扑秩**：本模块依赖 `job_lifecycle`(L3) /
`download`(L3) / `wire`(L1) / `prefetch`·`result_upload`·`worker_proc`(L0) ⇒ 秩只能 **4**，
`worker`(L5) 站在它上面。**这不是口味问题**——`test_remote_dag.py` 的秩断言会把标错的层当场报出来。

## 本文件钉住的东西

1. **定义唯一** + **宿主里不留假门面**：`_prefetch_fill` / `PREFETCH_ROUND_SEC` 若在 `worker.py`
   留一份转发，`setattr(W, "PREFETCH_ROUND_SEC", …)` 就是**静默空操作**（测试全绿而无注入）——
   这类「看着像 seam 其实无效」比直接 `AttributeError` 危险，所以钉成**不许有**；
2. **★ 接口双向一致**——宿主调用点的位置实参个数与关键字集合 == `run_one_round` 的形参集合
   （20 个入参的搬运，**漏传一个**是这一刀最可能的失误形态）；
3. **依赖方向**——`job_round` 不得 import `worker` 或任何上层（含延迟）；顶层零可变状态、零 `global`；
4. **★ 注入点分档**（两个方向各一条**功能性**断言）：
   * `run_job_fn=run_job` 是**唯一注入点**，宿主在调用点读 `run_job` 这个**值** ⇒
     `patch remote.worker.run_job` 的 10 处一行不改（「引用即接缝」）；
   * 搬走的名字（`job_ready` / `abandon_job` / `release_job` / `report_job_failure` /
     `start_cancel_watcher` / `peek_jobs` / `download_payload` / `PREFETCH_ROUND_SEC`）解析在本模块
     ⇒ patch `remote.worker.X` 自本刀起是**空操作**；
5. **宿主不得属性式访问** `job_round.` / `JR.`（那等于换命名空间，上一条的 patch 会静默失效）；
6. **★ 宿主的账从 `RoundOutcome` 读**——`done` / `_polls_since_accept` 是宿主的，本模块不碰；
   功能性验证「uploaded ⇒ done += 1」与「stop ⇒ 整条退出」两条分支；
7. **账本关系**：`job_round` < `worker`。
"""

from __future__ import annotations

import ast
import dataclasses
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import remote.job_round as round_mod
import remote.worker as worker_mod
from remote.job_round import JobRoundSpec
from remote.prefetch import PrefetchStore
from remote.worker import WorkerLoopSpec
from tests.helpers import remote_dag as dag


# P0-8 第一百四十四刀：全文件唯一一处 `monkeypatch.setattr`。目标都是公开注入点
# （`job_round` 的预取面、`remote.worker` 的两动词）；散写只是把 G21 存量撑大。
def _set(monkeypatch, target, **over: object) -> None:
    """给一个模块装一组覆盖（本文件唯一一处 `monkeypatch.setattr`）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


ROUND_FILE = ROOT / "remote" / "job_round.py"
WORKER_FILE = ROOT / "remote" / "worker.py"

ROUND_FN = "run_one_round"
ROUND_FNS = ("run_one_round", "_prefetch_fill", "settle_result")
ROUND_DATA = ("RoundOutcome", "PREFETCH_WIRE_ID", "PREFETCH_ROUND_SEC")

#: 随这一轮搬走、因此**解析在 `remote.job_round`** 的名字（patch `remote.worker` 起是空操作）。
MOVED_SEAM = (
    "abandon_job",
    "download_payload",
    "job_ready",
    "peek_jobs",
    "release_job",
    "report_job_failure",
    "start_cancel_watcher",
    "PREFETCH_ROUND_SEC",
)

#: 宿主**不得**转发的名字：留着转发名 = 留一个静默空操作的 patch 目标。
FORBIDDEN_FACADES = ("_prefetch_fill", "PREFETCH_ROUND_SEC", "PREFETCH_WIRE_ID", "settle_result")

#: 存活日志（第十二刀去重）：唯一的实现 + 它那一行的特征文本。
ALIVE_FN = "_alive_log"
ALIVE_TEXT = "polling hub"

#: 本模块允许的顶层仓内依赖（多一个就说明搬多了/搬漏了）。
#: `remote.job_fs`（2026-10-11，`plan/rollout-topup-fastpath` §3.6）：回传**失败**时把那一份备份到
#: `<job_dir>/backup/` —— 「作业工作区怎么摆」本就是 job_fs 的职责（`_persist_result` 同族），
#: 放在这一轮里会让 job 目录布局知识漏进 L4。
ALLOWED_PROJECT_IMPORTS = {
    # 日志行格式的唯一来源（2026-11-13）：job 行带课程名（`course_tag`/`tagged`）——
    # 共享 hub 一机多课时，云端日志只看 16 位 jid 分不出在训哪门课。
    "common.logutil",
    "common.protocol",
    # `_StartBeacon` 的「已开跑」线程归 `Runtime` 名下（§P1-6 第三批）：`common.runtime` 是
    # L0、stdlib-only 的并发所有者，与本模块的依赖面同层。
    "common.runtime",
    # 异常现场的最后一段（`exc_tail`）与云机错误上报腿（2026-10-16，
    # plan/component-error-registry §4.3-S3b）：三个 except 分支各报一条**纯观测**错误
    # （失败即丢、不进任何派发判据），见 `remote/error_report.py`。
    "common.text",
    "remote.bulk_sched",
    "remote.course_cache",
    "remote.download",
    "remote.error_report",
    "remote.job_fs",
    "remote.job_lifecycle",
    # `run_job_fn` 的入参对象（2026-11-22，P0-3 第四十四刀）：本模块不许 import `remote.worker`
    # （成环 + 顶层拉 torch），所以请求对象必须住一个轻模块 —— L1，stdlib + `common.log_bundle`。
    "remote.job_spec",
    # 下行腿的**进程模式**代理（2026-10-20，plan/ppo-worker-transfer-isolation 的下行半场）：
    # 本轮只拿它做 isinstance 分派与 `take`/`start_fill`/`stop_fill` 三处调用 —— 预取的
    # 「在哪跑」是宿主级的决定（`worker_loop` 造 `PayloadProcess` 或 `PrefetchStore`），
    # 本轮只需要知道交进来的是哪一种。
    "remote.payload_proc",
    "remote.prefetch",
    "remote.result_upload",
    "remote.wire",
    "remote.worker_proc",
}

def _upstream_modules() -> tuple[str, ...]:
    """所有层号 ≥ 本模块的 `remote/` 模块（含同层）——本模块一条边都不许指向它们。

    **从账本推**而不是写死名单：① 名单会过期；② 写死名单里出现某个 **带双引号的模块路径字面量**
    时，会被 `tests/test_subproc_util.py` 的「起真服务进程必须借端口」源码守卫误判成 spawn marker
    （它就是按带引号的字面量扫的）——从账本推就自然把这个假阳性也解了。
    """
    mine = dag.LAYERS["remote.job_round"]
    return tuple(
        sorted(m for m, lv in dag.LAYERS.items() if lv >= mine and m != "remote.job_round")
    )


def _tree(path: Path) -> ast.Module:
    return ast.parse(path.read_text(encoding="utf-8"))


def _defs(path: Path) -> set[str]:
    out: set[str] = set()
    for node in _tree(path).body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            out.add(node.name)
        elif isinstance(node, ast.Assign):
            out.update(t.id for t in node.targets if isinstance(t, ast.Name))
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            out.add(node.target.id)
    return out


def _func(path: Path, name: str) -> ast.FunctionDef:
    return next(n for n in _tree(path).body if isinstance(n, ast.FunctionDef) and n.name == name)


def _all_imports(tree: ast.Module) -> set[str]:
    out: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            out.update(a.name for a in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            out.add(node.module)
    return out


def _calls(fn: ast.FunctionDef) -> set[str]:
    """函数体内的调用名（AST `Call`；注释里提这些名字不算）。"""
    out: set[str] = set()
    for node in ast.walk(fn):
        if isinstance(node, ast.Call):
            f = node.func
            if isinstance(f, ast.Name):
                out.add(f.id)
            elif isinstance(f, ast.Attribute):
                out.add(f.attr)
    return out


# ───────────────────────── ① 定义唯一 + 不留假门面 ─────────────────────────


def test_the_round_lives_in_job_round() -> None:
    """三个实现名住 `job_round.py`，且**不在** `worker.py` 里再实现一遍。"""
    defs_round, defs_worker = _defs(ROUND_FILE), _defs(WORKER_FILE)
    for name in ROUND_FNS + ROUND_DATA:
        assert name in defs_round, f"{name} 不在 remote/job_round.py"
        assert name not in defs_worker, f"{name} 在 worker.py 里被重新实现了（搬完还留一份）"


def test_the_host_keeps_no_dead_facade_for_the_moved_internals() -> None:
    """★ 宿主**不许**给搬走的内部名留转发（留了就是个静默空操作的 patch 目标）。

    `_prefetch_fill` / `PREFETCH_*` / `settle_result` 是这一轮的内部结构，不是 e2e 直接
    import 的门面（`job_ready` 那种才是）。留一份转发名 ⇒ 谁 `setattr(worker, …)` 谁就在写
    一个没人读的变量：测试全绿、注入为零。这种失败比 `AttributeError` 难查得多，所以钉死。
    """
    for name in FORBIDDEN_FACADES:
        assert not hasattr(worker_mod, name), (
            f"remote.worker.{name} 还在 —— 它是静默空操作的 patch 目标；"
            f"要拦它请 patch `remote.job_round.{name}`"
        )


def test_the_per_job_round_is_gone_from_the_polling_loop() -> None:
    """★ 轮询壳（`worker_loop`）里不许再有「一轮」的调用点——它只该调 `run_one_round`。"""
    calls = _calls(_func(WORKER_FILE, "worker_loop"))
    assert ROUND_FN in calls, "worker_loop 没调 run_one_round"
    leftovers = sorted(
        calls
        & {
            "_prefetch_fill",
            "_wire_start",
            "_wire_flush",
            "abandon_job",
            "heartbeat",
            "job_ready",
            "job_started",
            "release_job",
            "report_job_failure",
            "run_job",
            "start_cancel_watcher",
        }
    )
    assert leftovers == [], (
        f"`worker_loop` 里还有「一轮」的调用点：{leftovers} —— "
        "那一轮只在 `remote/job_round.run_one_round` 里（本刀的划分：壳管轮询/claim/idle/收尾）"
    )


def test_the_alive_log_is_written_in_one_place() -> None:
    """★ 存活日志的两个相位**共用同一实现**（第十二刀的去重：`_alive_log` + `ALIVE_LOG_SEC`）。

    「无 job」与「纯停机达令」是**同一条读数的两个相位**，各写一份就会各自漂——2026-09-11
    现场就是漏了第二处，停机期日志静默被误读成「worker 罢工」。判据三条：

    1. `worker_loop` 里 `_alive_log` 调用点**恰好两处**（多一处 = 又加了一个相位）；
    2. 两处的 `halted` 实参各是一个**字面量**且一真一假（不许把「在哪条分支」藏进默认值）；
    3. 那一行字面量（`polling hub`）在 `worker.py` 里**只由 `_alive_log` 拥有**——别处再抄
       一份行文本就是漂移的开始。
    """
    fn = _func(WORKER_FILE, "worker_loop")
    sites = [
        n
        for n in ast.walk(fn)
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == ALIVE_FN
    ]
    assert len(sites) == 2, (
        f"`worker_loop` 里 {ALIVE_FN} 调用点 {len(sites)} 处（应为 2：无 job / 纯停机达令）"
    )
    halted = sorted(
        bool(kw.value.value)
        for call in sites
        for kw in call.keywords
        if kw.arg == "halted" and isinstance(kw.value, ast.Constant)
    )
    assert halted == [False, True], f"两处相位的 halted 实参应当是 False/True：{halted}"
    owners = [
        node.name
        for node in _tree(WORKER_FILE).body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        and any(
            isinstance(c, ast.Constant) and isinstance(c.value, str) and ALIVE_TEXT in c.value
            for c in ast.walk(node)
        )
    ]
    assert owners == [ALIVE_FN], f"`{ALIVE_TEXT}` 那一行的字面量不只在 {ALIVE_FN} 里：{owners}"
    src = WORKER_FILE.read_text(encoding="utf-8")
    assert src.count("time.time() - _last_alive_log > ALIVE_LOG_SEC") == 2, (
        "两处相位必须用同一个 `ALIVE_LOG_SEC` 比较（写死 60 就是又一份会漂的读数）"
    )


# ───────────────── ② ★ 接口双向一致：调用点关键字 == 形参集合 ─────────────────


def _round_params() -> tuple[list[str], list[str]]:
    fn = _func(ROUND_FILE, ROUND_FN)
    pos = [a.arg for a in fn.args.posonlyargs] + [a.arg for a in fn.args.args]
    return pos, [a.arg for a in fn.args.kwonlyargs]


def _round_spec_calls() -> list[ast.Call]:
    """`_round_spec` 里的 `JobRoundSpec(...)` 构造点（2026-11-26 第三十九格后的装配接缝）。"""
    return [
        n
        for n in ast.walk(_func(WORKER_FILE, "_round_spec"))
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "JobRoundSpec"
    ]


def test_the_call_site_passes_exactly_the_round_interface() -> None:
    """★ **接口双向一致**：`worker_loop` → `_round_spec(...)` → `JobRoundSpec(...)`。

    20 个入参的搬运，**漏传一个**是这一刀最可能的失误形态：运行时不一定立刻炸（只有走到那条
    分支才 NameError），而这条断言在**提交时**就红。反向也钉住（spec 里删了必填字段而构造点
    还在传）。装配点自 2026-11-26 起住 `_round_spec`（宿主只调它）——判据跟着接缝走，仍逐名对账。
    """
    assert _round_params() == (["spec"], []), _round_params()
    calls = [
        n
        for n in ast.walk(_func(WORKER_FILE, "worker_loop"))
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == ROUND_FN
    ]
    assert len(calls) == 1, f"`worker_loop` 里应只有一处 `{ROUND_FN}(...)`，实得 {len(calls)}"
    spec_call = calls[0].args[0] if len(calls[0].args) == 1 and not calls[0].keywords else None
    detail = ast.dump(spec_call)[:80] if isinstance(spec_call, ast.Call) else repr(spec_call)
    assert isinstance(spec_call, ast.Call) and getattr(spec_call.func, "id", "") == "_round_spec", (
        f"实参不是唯一的 `_round_spec(...)`：{detail}"
    )
    builders = _round_spec_calls()
    assert len(builders) == 1, f"`_round_spec` 里应只有一处 `JobRoundSpec(...)`，实得 {len(builders)}"
    # 逐名一致（三条合成一条：本文件每条 assert 都计口径 B，不许拆着写）。
    names = [k.arg for k in builders[0].keywords]
    known = {f.name for f in dataclasses.fields(JobRoundSpec)}
    required = {
        f.name
        for f in dataclasses.fields(JobRoundSpec)
        if f.default is dataclasses.MISSING and f.default_factory is dataclasses.MISSING
    }
    assert None not in names and required <= set(names) <= known, (
        "调用点与 `JobRoundSpec` 的字段不一致（`None` = 用了 `**` 展开，接口必须逐名显式）：\n"
        f"  多传/名字写错：{sorted(set(names) - known, key=str)}\n"
        f"  漏传必填：{sorted(required - set(n for n in names if n is not None))}"
    )


def test_no_keyword_is_swallowed_by_kwargs() -> None:
    """`run_one_round` **不得**用 `**kwargs` 吞掉接口（吞掉后上面那条双向一致就失去意义）。"""
    assert _func(ROUND_FILE, ROUND_FN).args.kwarg is None, "`run_one_round` 不该有 **kwargs"


# ───────────────────── ③ 依赖方向 / 顶层零状态 ─────────────────────


def test_the_round_never_imports_worker_or_anything_above_it() -> None:
    """★ `job_round`（L4）不许 import `worker`(L5) 或任何上层——**含延迟 import**。"""
    # ★ 前缀匹配会误伤 `remote.worker_proc`（L0，合法）⇒ 按**模块名**精确比
    upstream = _upstream_modules()
    assert "remote.worker" in upstream and "remote.worker_proc" not in upstream  # 尺子先自证
    bad = sorted(
        m
        for m in _all_imports(_tree(ROUND_FILE))
        if any(m == u or m.startswith(u + ".") for u in upstream)
    )
    assert bad == [], (
        f"remote/job_round.py 反向 import 了 {bad} —— 它必须在宿主**下面**（L4 < L5）；"
        "「怎么跑一份作业」由宿主注入（`run_job_fn`）；这条比账本那条强在**含延迟 import**"
    )


def test_the_round_only_touches_declared_clusters() -> None:
    """它依赖的业务簇是既定的那几个（多一个就说明又搬漏/搬多了），且账本对账全绿。"""
    dag.assert_remote_module("remote.job_round", allowed_project_imports=ALLOWED_PROJECT_IMPORTS)


def test_round_module_has_no_mutable_global_state() -> None:
    """本刀搬的是**一个轮次的执行**，不是状态：顶层不许出现可变容器或 `global`。"""
    mutable: set[str] = set()
    globals_declared: set[str] = set()
    for node in _tree(ROUND_FILE).body:
        pairs: list[tuple[str, ast.expr | None]] = []
        if isinstance(node, ast.Assign):
            pairs = [(t.id, node.value) for t in node.targets if isinstance(t, ast.Name)]
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            pairs = [(node.target.id, node.value)]
        for name, value in pairs:
            if isinstance(value, (ast.List, ast.Dict, ast.Set)):
                mutable.add(name)
    for walked in ast.walk(_tree(ROUND_FILE)):  # 换个名：上一个循环把 `node` narrow 成了 `stmt`
        if isinstance(walked, ast.Global):
            globals_declared.update(walked.names)
    assert mutable == set(), sorted(mutable)
    assert globals_declared == set(), sorted(globals_declared)


# ──────────────────── ④ ★ 注入点分档（两个方向）────────────────────


def test_run_job_is_read_as_a_value_at_the_call_site() -> None:
    """★ 档位一（宿主命名空间）：`run_job_fn` 必须在**调用点**读 `worker` 的模块全局**值**。

    判据是 AST：缺省端口字段是 `None` ⇒ 表达式回退到裸名字 `run_job`（引用，不是 `Call`）。
    正因为回退读的是 `worker` 的全局，`monkeypatch.setattr(remote.worker, "run_job", …)`
    才照旧生效（功能性证明就是那 10 处既有 patch：`test_async_result_upload.py` /
    `test_priority_schedule.py` / `test_remote_hotswap.py` / `test_soft_hold_prefetch.py`）。
    显式端口（`W.WorkerPorts(run=…)`）则是同名缝的另一种装配，不经过模块全局。
    """
    builders = _round_spec_calls()
    assert len(builders) == 1, f"`_round_spec` 里应只有一处 `JobRoundSpec(...)`，实得 {len(builders)}"
    kw = {k.arg: k.value for k in builders[0].keywords}
    value = kw.get("run_job_fn")
    # `WORK.run or run_job`：BoolOp 的最后一支才是回退；写成 `worker.run_job` /
    # 包一层 lambda 都会让那 10 处 patch 变成空操作。
    fallback = value.values[-1] if isinstance(value, ast.BoolOp) else value
    assert isinstance(fallback, ast.Name) and fallback.id == "run_job", (
        "`run_job_fn` 的缺省回退必须是**裸名字** `run_job`（读 worker 的模块全局）——"
        "写成 `worker.run_job` / 包一层 lambda 都会让那 10 处 patch 变成空操作"
    )


def test_the_moved_seam_resolves_in_the_round_module(monkeypatch, tmp_path: Path) -> None:
    """★ 档位二（本模块命名空间）：把 `remote.worker.peek_jobs` 换成炸弹、`remote.job_round.peek_jobs`
    记数，`_prefetch_fill` 必须走**本模块**那一份（炸弹没炸、记数非零）。

    （形状与原 `tests/remote/test_job_lifecycle_split.py::test_host_call_site_still_resolves_the_worker_namespace`
    相同，只是 `_prefetch_fill` 已随本刀从上位宿主下沉到本模块。）
    """
    hit: list[int] = []

    def _fake_peek(*a, **k):
        hit.append(1)
        return ([], False)

    _set(monkeypatch, round_mod, peek_jobs=_fake_peek)
    _set(
        monkeypatch,
        worker_mod,
        peek_jobs=lambda *a, **k: (_ for _ in ()).throw(
            AssertionError("打偏：填充器不该走 remote.worker")
        ),
    )
    _set(monkeypatch, round_mod, PREFETCH_ROUND_SEC=0.02)
    # 第三条缝（预取状态上报）：本用例只钉 `peek_jobs` 的命名空间，上报腿不打桩就会
    # 在首轮真发 HTTP（~1.4s）并把线程 join 拖住（见 tests/helpers/hub_seams.py）。
    _set(monkeypatch, round_mod, report_prefetch=lambda *a, **k: False)

    stop = threading.Event()
    store = PrefetchStore(tmp_path / "work", budget_bytes=1 << 20)
    t = threading.Thread(
        target=round_mod._prefetch_fill,
        args=(
            round_mod.PrefetchFillSpec(
                base_url="http://hub",
                token="tok",
                store=store,
                stop=stop,
                depth=1,
                log=lambda _m: None,
            ),
        ),
        daemon=True,
    )
    t.start()
    deadline = time.time() + 5
    while not hit and time.time() < deadline:
        # sleep-ok: 轮询步长（等的是「填充器调用过了」这个谓词，超时只当挂起兜底）
        time.sleep(0.01)
    stop.set()
    t.join(5)
    assert hit, "`_prefetch_fill` 没调用 `remote.job_round.peek_jobs`——seam 分档变了"
    assert not t.is_alive(), "填充器线程没退出"


def test_the_host_never_reaches_the_round_by_attribute_access() -> None:
    """★ 警报：宿主里的 `run_one_round` 必须是**裸名字**，且不得出现 `job_round.` / `JR.` 属性访问。

    属性式访问等于换了命名空间：`patch remote.worker.run_one_round`（§④ 的功能性用例就靠它）
    以及 §② 的按名对账都会静默失效。
    """
    src = WORKER_FILE.read_text(encoding="utf-8")
    assert "job_round.run_" not in src and "JR." not in src, (
        "worker.py 出现 `job_round.xxx` / `JR.xxx` 属性访问 —— 命名空间就换了"
    )
    assert worker_mod.run_one_round is round_mod.run_one_round, "宿主没转发同一个对象"


# ──────────────────── ⑤ ★ 宿主的账从 RoundOutcome 读 ────────────────────


def test_host_counters_stay_in_the_host() -> None:
    """`done` 是宿主的计数、`polls_since_accept` 是宿主的诊断读数——它们都**只能回读**。

    `RoundOutcome.uploaded` 就是那条回读契约（搬移前是块里直接 `done += 1` / `_polls_since_accept = 0`）。
    """
    fields = {f.name for f in round_mod.RoundOutcome.__dataclass_fields__.values()}
    assert fields == {"jid", "ok", "uploaded", "stop"}, fields
    assert "done" not in _defs(ROUND_FILE), "job_round 里冒出宿主计数器 `done`"


def test_host_bookkeeping_reads_the_round_outcome(monkeypatch, tmp_path: Path) -> None:
    """★ 功能性：用一个假的 `round`/`acquire` 把宿主的**两条回读分支**都走一遍。

    * 第一轮 `uploaded=True` ⇒ 宿主必须 `done += 1`（搬移前它在块内）；
    * 第二轮 `stop=True` ⇒ 宿主必须**整条退出**（搬移前是块里的 `return done`）。
    """
    seen: list[int] = []

    def _fake_round(spec):
        seen.append(1)
        if len(seen) == 1:
            return round_mod.RoundOutcome(jid=spec.job["job_id"], ok=True, uploaded=True, stop=False)
        return round_mod.RoundOutcome(jid=spec.job["job_id"], ok=False, uploaded=False, stop=True)

    n_acquired = {"n": 0}

    def _acquire(*a, **k):
        n_acquired["n"] += 1
        return {"job_id": f"j{n_acquired['n']}", "manifest": {}, "status": "ok", "lease_token": ""}

    _set(monkeypatch, worker_mod, run_one_round=_fake_round, acquire_job=_acquire)

    n = worker_mod.worker_loop(
        WorkerLoopSpec(
            base_url="http://hub", token="tok", work_dir=tmp_path, poll_sec=0.01, log=lambda _m: None
        )
    )
    assert len(seen) == 2, f"应当跑两轮（第二轮 stop 整条退出）：{len(seen)}"
    assert n == 1, f"只有第一轮 uploaded ⇒ done == 1；`stop=True` 必须整条退出（实得 {n}）"


# ───────────────────────── ⑥ 账本：层号就是拓扑秩 ─────────────────────────


def test_bc_round_starts_no_prefetch_but_ppo_round_does(monkeypatch, tmp_path: Path) -> None:
    """★2026-11-12（用户口径）：BC 整门课独占 ⇒ 训练轮**不起预取**（其它课程/PPO 都不许）；
    PPO 轮照旧起（闸不能误伤）。两侧同一断言，去掉任一侧就会漏掉「误伤」或「没修」。"""
    from typing import Any, cast

    from common.protocol import ROLE_ONLINE, JobCancelledError

    started = threading.Event()

    class _Uploader:
        def submit(self, _task) -> None:
            pass

    def _peek(*_a, **_k):
        started.set()
        return ([], False)

    _set(
        monkeypatch,
        round_mod,
        peek_jobs=_peek,
        PREFETCH_ROUND_SEC=0.01,
        report_prefetch=lambda *_a, **_k: False,
        start_cancel_watcher=lambda *_a, **_k: None,
        abandon_job=lambda *_a, **_k: None,
    )

    def _round(kind: str) -> bool:
        started.clear()

        def _cancel(*_a, **_k):
            if kind == "ppo":
                assert started.wait(2), "PPO 轮没启动预取填充"
            raise JobCancelledError("test")

        job = {
            "job_id": "b" * 16,
            "manifest": {"kind": kind, "it": 1},
            "status": "ok",
            "lease_token": "",
        }
        round_mod.run_one_round(
            round_mod.JobRoundSpec(
                base_url="http://hub",
                token="tok",
                job=job,
                part_dir=tmp_path,
                code_cache_dir=None,
                pf_store=PrefetchStore(tmp_path / "prefetch", budget_bytes=1 << 20),
                polls_since_accept=0,
                worker_id="w-1",
                device="cpu",
                torch_threads=0,
                echo=False,
                restart_argv=None,
                role=ROLE_ONLINE,
                prefetch_depth=1,
                prefetch_unpack=0,
                uploader=cast(Any, _Uploader()),
                run_job_fn=_cancel,
                log=lambda _m: None,
            )
        )
        return started.is_set()

    assert _round("bc") is False, "BC 轮不许起预取（其它课程/PPO job 都不许）"
    assert _round("ppo") is True, "PPO 轮照旧起预取（闸不能误伤）"


def test_job_round_sits_below_the_host() -> None:
    """它必须在宿主**下面**（一个组装一轮，一个管轮询），且低于它依赖的业务簇之上一层。"""
    layers = dag.LAYERS
    assert layers["remote.job_round"] < layers["remote.worker"]
    assert layers["remote.job_round"] > layers["remote.job_lifecycle"]
    assert layers["remote.job_round"] == layers["remote.train_core"], (
        "它与训练核同层（同一理由：靠 L3 业务簇组装出一个单元）"
    )
