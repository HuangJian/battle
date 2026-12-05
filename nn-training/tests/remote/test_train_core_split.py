"""拆分的**契约守卫**：`worker.py` 的宿主拆成「作业壳 + 训练核 + 进程生命周期」（2026-09-24，S4 第九刀）。

## 这一刀切了什么

`remote/worker.py` 的两个宿主里，`run_job` 是一段 752 行的直线（下载 → 校验 → **训练** → 产物 →
上报）。按**一条真实调用链**切：中间那段「课程上下文 → torch/种子 → 模型构建 → opt 解析 → 多卡 →
kickstart ref → demo bank → PPO → 产物/result」整块下沉成 `remote/train_core.py`（**427 行**）。
另外两簇也是宿主里与作业无关的东西：

```
run_job（作业壳，留 worker.py）        网络 / 三道校验 / kind 分叉 / 冒烟回显 / 落盘 / 上报 / 半离线尾巴
        └─ run_training_core() ──►  train_core.py（L4）   课程→模型→opt→PPO→产物（427 行）
worker 的进程生命周期 ──────────►  worker_proc.py（L0）   监督 / 热替换(exit 86) / 云机停机
_wire_block（两个调用方都要） ──►  wire.py（L1）          M0 wire 子字典
```

`worker.py` **1814 → 1281** 行。

## 为什么训练核是 L4（而不是跟着宿主同层或更低）

账本（`tests/helpers/remote_dag.py`）把 `LAYERS` 定义为**拓扑秩**：训练核依赖 `download`(L3) /
`job_lifecycle`(L3) / `job_fs`(L1) / `wire`(L1) ⇒ 秩只能 **4**；`worker` 因此升到 **L5**，
它的下游（`run_loop` / `notebook_runtime` / `worker_server` / `offline_boot` / `push_bootstrap` /
`notebook_boot`）各升一层。**这不是口味问题**：`test_remote_dag.py` 的秩断言与分层断言会把
「标错层」当场报出来。`worker_proc` 零 `remote.*` 依赖 ⇒ 秩 0。

## 本文件钉住的东西

1. **定义唯一**——训练核的名字只在 `train_core.py` 实现；作业壳里不许再出现那些调用
   （`resolve_blob` / `pack_opt_tar` / `job_body_error` / `build_ppo` …）；
2. **★ 接口双向一致**——作业壳的调用点关键字集合 == 训练核的形参集合（**漏传一个参数**
   是这一刀最可能的失误形态，而且 mpy/ruff 只在「核里用到却没传」时才报）；
3. **依赖方向**——`train_core` 不得 import `remote.worker` / `remote.run_loop`（含延迟）；
4. **顶层零 torch / numpy / ppo**（本仓硬规），且它们确实仍在函数体内（漏搬的另一面）；
5. **进程链**：`worker_proc` 顶层零 `remote.*`（秩 0），四个名字在 `worker` 侧是**同一对象**
   （`setattr(W, "supervise_worker", …)` / `setattr(W, "_release_cloud_machine", …)` 这些既有
   注入点照旧有效——宿主读的是自己命名空间里的转发名）；
6. **`_wire_block` 定义唯一且在 `wire`**（两个调用方都从 L1 取）；
7. **账本关系**：`train_core` < `worker` ≤ `run_loop`，且 `worker_proc` 在最低层。
"""

from __future__ import annotations

import ast
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import remote.train_core as core_mod
import remote.worker as worker_mod
import remote.worker_proc as proc_mod
from common.protocol import BLOB_OPT, BLOB_REF, coef_active
from remote import download as download_mod
from remote import wire as wire_mod
from tests.helpers import remote_dag as dag


# P0-8 第一百六十一刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)




CORE_FILE = ROOT / "remote" / "train_core.py"
PROC_FILE = ROOT / "remote" / "worker_proc.py"
WIRE_FILE = ROOT / "remote" / "wire.py"
WORKER_FILE = ROOT / "remote" / "worker.py"

CORE_FN = "run_training_core"

#: 随训练核搬走的模块级调用（作业壳里**不许**再有调用点）。
MOVED_CALLS = (
    "resolve_blob",
    "_cache_blob",
    "unpack_opt_tar",
    "pack_opt_tar",
    "job_body_error",
    "job_seed",
    "coef_active",
    "build_ppo",
    "save_weights_json",
    "load_state_into",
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


def _top_imports(path: Path) -> set[str]:
    out: set[str] = set()
    for node in _tree(path).body:
        if isinstance(node, ast.Import):
            out.update(a.name for a in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            out.add(node.module)
    return out


# ───────────────────────── ① 定义唯一：宿主里不许再干训练的活 ─────────────────────────


def test_the_training_pass_is_gone_from_the_job_shell() -> None:
    """★ 作业壳（`worker.run_job`）里不许再有训练核那些**调用点**。

    判据是 AST 的 `Call`（不是文本子串）：注释里提这些名字（解释「它搬去哪了」）不算。
    """
    calls: set[str] = set()
    for node in ast.walk(_func(WORKER_FILE, "run_job")):
        if isinstance(node, ast.Call):
            f = node.func
            if isinstance(f, ast.Name):
                calls.add(f.id)
            elif isinstance(f, ast.Attribute):
                calls.add(f.attr)
    leftovers = sorted(calls & set(MOVED_CALLS))
    assert leftovers == [], (
        f"`worker.run_job` 里还有训练核的调用点：{leftovers} —— "
        "「跑一个轮次」只在 `remote/train_core.py` 里实现（本刀的划分：壳管网络/校验/上报）"
    )


def test_the_core_lives_in_train_core() -> None:
    """训练核是 `train_core.py` 里的一个真函数（不是被谁重新导出成别名）。"""
    assert CORE_FN in _defs(CORE_FILE)
    # 作业壳只是 import 它（`X as X` 显式转发），不得在自己的命名空间里再实现一份
    assert CORE_FN not in _defs(WORKER_FILE)


def test_worker_only_reaches_the_core_through_one_import() -> None:
    """作业壳对训练核的依赖只有一条：`from remote.train_core import run_training_core`。"""
    tops = _top_imports(WORKER_FILE)
    assert "remote.train_core" in tops
    tree = _tree(WORKER_FILE)
    # `X as X` 自别名（ruff 认的 re-export 写法）
    aliases: list[str] = []
    for n in tree.body:
        if not (isinstance(n, ast.ImportFrom) and n.module == "remote.train_core"):
            continue
        for a in n.names:
            assert a.asname is not None, (
                f"{CORE_FN} 必须以 `X as X` 显式转发（ruff 认的 re-export）"
            )
            aliases.append(a.asname)
    assert aliases == ["TrainSpec", CORE_FN], aliases
    assert worker_mod.run_training_core is core_mod.run_training_core


# ───────────────── ② ★ 接口双向一致：调用点关键字 == 形参集合 ─────────────────


def _core_params() -> tuple[list[str], list[str]]:
    fn = _func(CORE_FILE, CORE_FN)
    pos = [a.arg for a in fn.args.posonlyargs] + [a.arg for a in fn.args.args]
    return pos, [a.arg for a in fn.args.kwonlyargs]


def _train_spec_fields() -> list[str]:
    # 2026-11-28（P′-4a）：`TrainSpec` 随「training-core LOC 预算」下沉到 L3 的
    # `train_common`（核 L4 已到 1032 行）；调用点不变，字段表从新家读。
    cls = next(
        n
        for n in _tree(CORE_FILE.parent / "train_common.py").body
        if isinstance(n, ast.ClassDef) and n.name == "TrainSpec"
    )
    return [
        n.target.id
        for n in cls.body
        if isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name)
    ]


def test_the_call_site_passes_exactly_the_core_interface() -> None:
    """★ **接口双向一致**：调用点只传 `(base_url, token, spec)`，`TrainSpec` 字段全覆盖。

    这是本刀最可能的失误形态：搬完之后**漏传一个字段**。运行时不一定立刻炸（只有走到那条
    分支才 NameError），而这条断言在**提交时**就红。反向也钉住：核里删了字段而调用点还传着。
    """
    pos, kwonly = _core_params()
    job = _func(WORKER_FILE, "run_job")
    calls = [
        n
        for n in ast.walk(job)
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == CORE_FN
    ]
    # 局部名不再写死：本函数自己的形参自 2026-11-22（P0-3 第四十四刀）起是 `spec: RunJobSpec`，
    # `TrainSpec` 的局部名随之改成 `train_spec`。判据从「名字等于 spec」换成
    # 「调用点第 3 个实参就是构造 `TrainSpec` 的那个名字」—— 更稳，也不会因为改名假红。
    assigns = [
        n
        for n in ast.walk(job)
        if isinstance(n, ast.Assign)
        and isinstance(n.value, ast.Call)
        and isinstance(n.value.func, ast.Name)
        and n.value.func.id == "TrainSpec"
    ]
    call = calls[0] if len(calls) == 1 else None
    spec_arg = call.args[2] if call is not None and len(call.args) == 3 else None
    spec_call = assigns[0].value if len(assigns) == 1 else None
    spec_name = (
        assigns[0].targets[0].id
        if len(assigns) == 1 and isinstance(assigns[0].targets[0], ast.Name)
        else None
    )
    got = (
        sorted(k.arg for k in spec_call.keywords if k.arg is not None)
        if isinstance(spec_call, ast.Call)
        else []
    )
    fields = sorted(_train_spec_fields())
    assert (
        (pos, kwonly) == (["base_url", "token", "spec"], [])
        and len(calls) == 1
        and len(assigns) == 1
        and call is not None
        and len(call.args) == 3
        and isinstance(spec_arg, ast.Name)
        and spec_arg.id == spec_name
        and isinstance(spec_call, ast.Call)
        and isinstance(spec_call.func, ast.Name)
        and spec_call.func.id == "TrainSpec"
        and all(k.arg is not None for k in spec_call.keywords)
        and got == fields
    ), (
        f"核形参 {(pos, kwonly)} / calls={len(calls)} / assigns={len(assigns)} / "
        f"spec_arg={ast.unparse(spec_arg) if spec_arg is not None else None} / "
        f"spec_call={ast.unparse(spec_call) if spec_call is not None else None} / "
        f"got={got} / fields={fields}"
    )


def test_paddle_twin_takes_the_same_spec() -> None:
    fn = _func(CORE_FILE, "_run_training_core_paddle")
    assert (
        [a.arg for a in fn.args.posonlyargs + fn.args.args],
        fn.args.kwonlyargs,
        fn.args.kwarg,
    ) == (["base_url", "token", "spec"], [], None)


def test_no_keyword_is_swallowed_by_kwargs() -> None:
    """训练核**不得**用 `**kwargs` 吞掉接口（吞掉后上面那条双向一致就失去意义）。"""
    fn = _func(CORE_FILE, CORE_FN)
    assert fn.args.kwarg is None, "训练核不该有 **kwargs（接口要显式可见）"


# ───────────────────── ③ 依赖方向：核不许反向 import 宿主 ─────────────────────


def test_the_core_never_imports_worker_or_entry_modules() -> None:
    """★ 训练核不许 import `remote.worker` / `remote.run_loop`（含**延迟** import）。"""
    # ★ 前缀匹配会误伤 `remote.worker_proc`（L0，合法）⇒ 按**模块名**精确比（同 test_job_round_split）
    bad = sorted(
        m
        for m in _all_imports(_tree(CORE_FILE))
        if any(m == u or m.startswith(u + ".") for u in ("remote.worker", "remote.run_loop"))
    )
    assert bad == [], (
        f"remote/train_core.py 反向 import 了 {bad} —— 训练核必须在宿主**下面**（L4 < L5）；"
        "「怎么跑一轮」由宿主注入（`should_cancel` / `on_ppo_start`）"
    )


def test_the_core_touches_only_downward_clusters() -> None:
    """它依赖的业务簇是既定的那几个（多一个就说明又搬漏/搬多了）。"""
    tops = sorted(m for m in _top_imports(CORE_FILE) if m.startswith("remote."))
    assert tops == [
        "remote.course_cache",
        "remote.download",
        "remote.job_fs",
        "remote.job_lifecycle",
        "remote.opt_delta",
        # 2026-10-15（离线 opt delta 的读侧落地）：restore 段拿到的 `opt_init`/blob 也可能是
        # BOD1 容器（现场 it-237）⇒ 装载前落地成整份。L1 模块，站在本核（L4）下面。
        "remote.opt_standard",
        # 2026-10-27（Paddle 线程旋钮）：进程级运行环境适配（OMP/MKL 环境变量 + 设备归一）。
        # 为什么必须独立成模块而不是留在核里：核的有效 LOC 已 996（预算 1000），而这段
        # 只服务「进程启动期」、不碰任何训练状态 ⇒ 独立所有者。L0（只 import os/typing/
        # common.protocol），站在核下面。
        "remote.paddle_env",
        # 2026-10-27（Paddle 双生）：框架无关判据/课程装配拆到 L2（两条核共用一份）。
        "remote.train_common",
        "remote.weights_delta",
    ], tops


# ───────────────────── ④ 顶层零 torch / numpy / ppo ─────────────────────


def test_torch_stays_a_deferred_import_inside_the_core() -> None:
    """**顶层零 torch / numpy / ppo**：三者都必须仍在**函数体内**延迟 import。

    两面一起钉：顶层**没有**（防回归）+ 函数体**有**（防漏搬）。
    """
    top = _top_imports(CORE_FILE)
    for mod in (
        "torch",
        "numpy",
        "ppo",
        "worker.ppo.engine",
        "worker.ppo.common",
        "torch_xla",
        "worker.data.weights_io",
    ):
        assert not any(m == mod or m.startswith(mod + ".") for m in top), (
            f"train_core 顶层 import 了 {mod}（本仓硬规：顶层零 torch）"
        )
    fns = [
        n
        for n in _tree(CORE_FILE).body
        if isinstance(n, ast.FunctionDef) and (n.name == CORE_FN or n.name.startswith("_torch_"))
    ]
    inner: set[str] = set()
    for fn in fns:
        for node in ast.walk(fn):
            if isinstance(node, ast.Import):
                inner.update(a.name for a in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                inner.add(node.module)
    for mod in (
        "torch",
        "numpy",
        "worker.ppo.engine",
        "worker.ppo.common",
        "worker.data.weights_io",
    ):
        assert any(m == mod or m.startswith(mod + ".") for m in inner), (
            f"{mod} 没在训练核体内出现 —— 要么漏搬，要么改成了顶层 import"
        )


def test_core_module_has_no_mutable_global_state() -> None:
    """训练核零模块级可变容器（本刀搬的是函数簇，不是状态；状态类问题见 worker 的状态契约）。"""
    mutable: set[str] = set()
    for node in _tree(CORE_FILE).body:
        pairs: list[tuple[str, ast.expr | None]] = []
        if isinstance(node, ast.Assign):
            pairs = [(t.id, node.value) for t in node.targets if isinstance(t, ast.Name)]
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            pairs = [(node.target.id, node.value)]
        for name, value in pairs:
            if isinstance(value, (ast.List, ast.Dict, ast.Set)):
                mutable.add(name)
    assert mutable == set(), sorted(mutable)


# ──────────────────── ⑤ 进程生命周期：worker_proc（L0）────────────────────


def test_worker_proc_is_pure_stdlib() -> None:
    """进程链零 `remote.*` 依赖（含延迟）⇒ 账本里秩为 0，任何模块都能在它下面踩。"""
    bad = sorted(m for m in _all_imports(_tree(PROC_FILE)) if m.startswith(("remote.", "common.")))
    assert bad == [], f"remote/worker_proc.py 依赖了 {bad} —— 它应当是纯 stdlib（秩 0）"


def test_worker_proc_names_are_forwarded_as_the_same_objects() -> None:
    """四个名字在 `worker` 侧是**同一对象**——既有注入点（`setattr(W, …)`）因此照旧有效。"""
    for name in (
        "HOT_RELOAD_EXIT",
        "_release_cloud_machine",
        "_request_reload",
        "supervise_worker",
    ):
        assert hasattr(worker_mod, name), f"remote.worker.{name} 不见了（既有注入点）"
        assert getattr(worker_mod, name) is getattr(proc_mod, name), (
            f"remote.worker.{name} 不是 remote.worker_proc.{name}（转发成了副本）"
        )
    assert proc_mod.HOT_RELOAD_EXIT == 86, "热替换退出码必须是 86（测试与监督器都按它判）"


def test_supervisor_and_reload_still_react_to_each_other() -> None:
    """功能上真的是一条链：`_request_reload` 抛的正是 `supervise_worker` 认的那个码。"""
    import pytest

    with pytest.raises(SystemExit) as ei:
        proc_mod._request_reload(["--poll", "http://x"], log=lambda _m: None)
    assert ei.value.code == proc_mod.HOT_RELOAD_EXIT


# ──────────────────── ⑥ `_wire_block`：唯一实现在 wire（L1）────────────────────


def test_wire_block_has_exactly_one_implementation() -> None:
    """`_wire_block` 定义在 `wire`，`worker` 只是转发——两个调用方（壳的 echo + 核）都从 L1 取。"""
    assert "_wire_block" in _defs(WIRE_FILE)
    assert "_wire_block" not in _defs(WORKER_FILE)
    assert worker_mod._wire_block is wire_mod._wire_block
    # 核的结果段已随 `_core_result` 下沉到 train_common，仍从 wire 取（不是自己抄一份）
    from remote import train_common as common_mod

    assert common_mod._wire_block is wire_mod._wire_block


# ──────────────────── ⑦ 账本：层号就是拓扑秩 ────────────────────


def test_training_core_sits_below_the_host() -> None:
    """训练核在宿主**下面**、且宿主仍低于入口编排；进程链在最低层。"""
    layers = dag.LAYERS
    assert layers["remote.train_core"] < layers["remote.worker"] <= layers["remote.run_loop"]
    assert layers["remote.worker_proc"] == 0
    assert layers["remote.wire"] < layers["remote.train_core"]


# ──────────────────── ⑧ B1：opt+ref 合成一次 GET 的装配点 ────────────────────
#
# plan/aistudio-transfer-hardening §3.4：一轮里 opt 与 ref 是两次独立 blob GET。合成一次
# 省的是**建连 + TCP 慢启动**（字节数逐字不变）。装配点在本模块（`train_core.py:295` 附近），
# 因为「这轮要不要 ref」的开关 `kickstart_kl` 也是在这里判的——**必须**先判开关才知道要不要
# 把 ref 放进同一批。


def test_resolved_prefers_the_batch_result(monkeypatch) -> None:
    """批量解析里有这件 ⇒ 直接用（**不**再走一次 `resolve_blob`：那会各发一次 GET）。"""
    _set(
        monkeypatch,
        core_mod,
        resolve_blob=lambda **_k: (_ for _ in ()).throw(AssertionError("批量已给结果，不该再单取")),
    )
    raw = b"opt-bytes"
    got = core_mod._resolved(
        core_mod.ResolvedSpec(
            jid="j1",
            name="opt",
            sha="a" * 64,
            inline_b64="",
            base_url="http://hub",
            token="t",
            blob_root=Path("."),
            preloaded=None,
            batch={"opt": (raw, True, "cache")},
            log=lambda _m: None,
        )
    )
    assert got == (raw, True, "cache")


def test_resolved_delegates_when_the_batch_has_no_such_piece(monkeypatch) -> None:
    """批量里**没有**这件（ref 未开 / 旧 hub 回退 / sha 空）⇒ 逐字退回 `resolve_blob`。

    退回而不是重写，才不会把 `resolve_blob` 那套安全阀分叉成两份（那是静默 warm-start 的入口）。
    """
    sentinel = (b"inline-bytes", True, "inline")
    _set(monkeypatch, core_mod, resolve_blob=lambda _spec: sentinel)
    got = core_mod._resolved(
        core_mod.ResolvedSpec(
            jid="j1",
            name="ref",
            sha="",
            inline_b64="aaaa",
            base_url="http://hub",
            token="t",
            blob_root=Path("."),
            preloaded=None,
            batch={},
            log=lambda _m: None,
        )
    )
    assert got is sentinel


def test_the_batch_assembly_uses_the_same_resolver_as_the_download_cluster() -> None:
    """装配用的是 `remote.download` 那**同一个**函数（不是训练核里另抄一份判据）。"""
    assert core_mod.resolve_blobs_batch is download_mod.resolve_blobs_batch


def test_ref_enters_the_batch_only_while_kick_is_on() -> None:
    """★ 「ref 只在 kick 打开时进批」是**纯函数**判据（`blob_wanted`）——可直接钉行为，
    不用去源码里找 `_wanted[BLOB_REF]` 那串字符。"""
    mani = {"opt_sha": "a" * 64, "ref_sha": "b" * 64}
    assert core_mod.blob_wanted(mani, kick_kl=0.5) == {BLOB_OPT: "a" * 64, BLOB_REF: "b" * 64}
    assert core_mod.blob_wanted(mani, kick_kl=0.0) == {BLOB_OPT: "a" * 64}, (
        "kick 关了就不该为 ref 付一次取字节的代价"
    )
    # sha 为空的名字**逐个**不进批（那走 `resolve_blob` 的 inline/legacy 路径）。门槛是
    # 「这件自己有没有 sha」，**不是**「opt 在不在」——opt 走 inline 时 ref 仍可进批
    # （单名批 = `download_blobs` 委派 `download_blob`，与改造前逐字同路）。
    assert core_mod.blob_wanted({"opt_sha": "", "ref_sha": "b" * 64}, kick_kl=1.0) == {
        BLOB_REF: "b" * 64
    }
    assert core_mod.blob_wanted({"opt_sha": "", "ref_sha": "b" * 64}, kick_kl=0.0) == {}


def _named_calls(node: ast.AST) -> set[str]:
    """子树里所有调用的名字（裸名取 `id`、属性取 `attr`）—— 结构判据，与措辞无关。"""
    return {
        n.func.id if isinstance(n.func, ast.Name) else getattr(n.func, "attr", "")
        for n in ast.walk(node)
        if isinstance(n, ast.Call)
    }


def test_delta_form_branch_keeps_the_local_f32_copy() -> None:
    """R1/R3（M3/M4）：形态位命中 ⇒ 回传 delta 容器；但本机那份 f32 全量**照样**进 blob_cache/身份映射。

    全链要真 torch + 真课程（不在单测里跑，同本文件口径）⇒ 这里用 AST 钉产物段的三件事：
    ① 两个形态位都过唯一口径（`opt_fmt_of` / `w_fmt_of`；它们自己的三档读法分别是
       `test_opt_delta.py` / `test_weights_delta.py` 里的**行为**用例）；
    ② 两个回传打包器（`pack_opt_delta` / `pack_weights_delta`）与两个**本机 f32 全量**打包器
       （`pack_opt_tar` / `save_weights_json` → 身份映射与 blob_cache 的输入）**都在这一段里**
       —— 只调回传侧 = 下一轮起点降质（转 delta 回不到原链）；只调本机侧 = 回传没瘦；
    ③ `record_pending`（身份映射的 pending）也在同一段：M0 与 R1/R3 必须共处一个函数，否则
       「本机权威副本」与「回传形态」两天各说一套（两后端经共用 `_record_pending` 装配）。
    """
    called: set[str] = set()
    for name in ("_torch_artifacts", "_paddle_artifacts", "_record_pending"):
        try:
            called |= _named_calls(_func(CORE_FILE, name))
        except StopIteration:
            continue
    assert {
        "opt_fmt_of",
        "w_fmt_of",
        "pack_opt_delta",
        "pack_weights_delta",
        "pack_opt_tar",
        "save_weights_json",
        "record_pending",
    } <= called, f"训练核产物段没接全 delta 形态：{sorted(called)}"


def test_paddle_core_uses_the_shared_corpus_dispatch() -> None:
    """Paddle 核与 torch 核走同一个装载分派点（2026-11-18：lazy 不再对 Paddle 拒收）。

    直接调 `ppo_np.load_episodes` = 绕过 `manifest.ppo_loader`（lazy job 会静默按 eager 跑）；
    留 `check_ppo_loader` 则是把已经支持的 job 拒之门外。判据取函数真实引用的全局/属性名
    （`__code__.co_names`），不读源码文本。
    """
    # 本仓把「读 shard + 切块」收进 `load_ppo_data`（两条核共用），分派点住在它的函数体里
    # ⇒ 判据同时看 Paddle 核的调用面与那个共用函数的引用面。
    names = set(core_mod._paddle_ppo.__code__.co_names)
    assert names >= {"load_ppo_data"}, "Paddle 核没走共用装载入口"
    names |= set(core_mod.load_ppo_data.__code__.co_names)
    assert names >= {"load_ppo_episodes"}, "Paddle 核没走共用分派点"
    assert names.isdisjoint({"load_episodes"}), "Paddle 核绕过了 ppo_loader（lazy 会静默退 eager）"
    assert names.isdisjoint({"check_ppo_loader"}), "lazy 已支持，不得再拒收"


def test_the_kick_gate_is_a_pure_read_of_the_manifest() -> None:
    """`kick_kl_value` = 纯 manifest 读：低于 `coef_active` 阈值 ⇒ 0（关）。

    它是「B1 能把 ref 提前判掉」的**前提**：这个开关不依赖任何计算，所以上提是安全的。
    """
    assert core_mod.kick_kl_value({}) == 0.0
    assert core_mod.kick_kl_value({"kickstart_kl": 0.0}) == 0.0
    tiny = coef_active(1.0)  # 阈值判据与生产同源（同一函数，不抄一份）
    assert isinstance(tiny, bool)
    assert core_mod.kick_kl_value({"kickstart_kl": 1e-12}) == 0.0, "低到阈值以下 ⇒ 按关闭处理"
    assert core_mod.kick_kl_value({"kickstart_kl": 1.0}) == 1.0, "够大 ⇒ 原值（不改写）"
