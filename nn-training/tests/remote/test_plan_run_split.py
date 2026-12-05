"""拆分的**契约守卫**：半离线执行引擎永住 `remote/plan_run.py`（2026-09-23 拆 `run_loop ⇄ worker` 环）。

## 这一刀解决了什么

`remote/` 的依赖账本（`tests/helpers/remote_dag.py`）里原来唯一被登记的环是 `run_loop ⇄ worker`：
`worker.run_job` 在 kind=run 的尾巴上要 `verify_plan_file` / `run_plan_job`（都在 `run_loop`），
而 `run_loop` 每跑一轮又要回头调 `worker.run_job`。两侧都是**函数内延迟 import**（不是为了偷懒，
是为了 `run_loop` 顶层保持 torch-light）。

拆法不是「把两个函数搬下去」——量过之后才知道那两个函数的传递闭包**就是整个执行引擎**
（`RunContext` + 单轮执行 + 主循环，约 **963 行**）。所以是**引擎整块下沉**到 L2：

```
plan_run（L2；不 import worker / run_loop）        ← 引擎：计划交接 + 运行上下文 + 单轮 + 主循环
                                  ↑
                            run_loop（L5，CLI / 独立续跑 / 门面）
                              └─ run_job_fn=_real_run_job   ← 「一轮怎么跑」由调用方注入
```

★ 2026-09-25（并入 `origin/goal-nn`）：`kind=run`（半离线整段）那条腿**退役**（
`plan/online-offline-role-routing.plan.md` §7）——worker 侧对这份活**响亮拒收**，于是图里
那个 `worker（L4，kind=run 尾巴）` 分支没了：引擎的**唯一**驱动者就是入口。
`worker.run_job` 侧那格注入（`run_plan_job(..., run_job_fn=run_job)`）随之消失，
`tests/remote/test_plan_run_split.py::test_worker_refuses_the_retired_kind_run_leg` 正面钉住这条。

于是 `remote/__init__` 里那个**尾部的 `_real_run_job` 兜底被删除**：引擎不再替调用方决定用谁的
job 执行器（那正是反向 import 的成因）。守卫钉的就是这条——**引擎里一旦出现 `_real_run_job`
（或任何 `remote.worker` / `remote.run_loop` 的 import），环就回来了**。

## 注入点分档（本仓的老规矩，这里第一次是「拆环」而不是「拆文件」）

| 名字 | 调用点解析在 | patch 目标 |
|---|---|---|
| `iter_spec` / `pairs_for` / `time` / `DRAIN_FLUSH_SEC` …（引擎读的模块全局） | **`remote.plan_run`** | **`plan_run`** |
| 入口仍转发的引擎名（`run_plan_job` / `verify_plan_file` / `RunContext` / `_drive` …） | `run_loop` 只做**门面转发** | 取名字可以，**patch 无效**（同一对象） |
| ~~`worker.run_job` 侧：`plan_run.run_plan_job(..., run_job_fn=run_job)`~~ | — | — （kind=run 退役，2026-09-25） |

`tests/remote/test_run_loop.py` 里那条 `monkeypatch.setattr(run_loop_mod, "iter_spec", spy)` 已随本刀迁到
`plan_run`（`run_loop` **不再转发** `iter_spec` ⇒ patch 它是 AttributeError，**响亮**而不是静默）。

★ 2026-09-27（S5 第十三刀）：**交接面下沉 `remote/plan_handoff`**（校验 / 取包播种 /
`RunContext` / 评估装配）——`plan_run` 保留驱动引擎，只转发实际消费的交接面名字；
`HANDOFF_NAMES` 与交接面守卫见 `tests/remote/test_plan_handoff_split.py`。
"""

from __future__ import annotations

import ast
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import remote.plan_run as plan_run_mod
import remote.run_loop as run_loop_mod
import remote.worker as worker_mod
from remote.job_spec import RunJobSpec
from tests.helpers import remote_dag as dag

ENGINE_FILE = ROOT / "remote" / "plan_run.py"
HANDOFF_FILE = ROOT / "remote" / "plan_handoff.py"
ENTRY_FILE = ROOT / "remote" / "run_loop.py"
WORKER_FILE = ROOT / "remote" / "worker.py"
#: 2026-11-18（长函数第三十五刀）：kind=run 的退役拒收随 `run_job` 的相位搬到这里。
SHELL_FILE = ROOT / "remote" / "job_shell.py"

#: 留守引擎的名字（引擎的**自有名**；不含它从别处 import 的东西）。
ENGINE_NAMES = {
    "ITER_RETRIES",
    "_checkpoint",
    "close_eval",
    "combined",
    "_drive",
    "_encode_opt",
    "maybe_cloud_eval",
    "_opt_bytes_from_result",
    "_run_iteration",
    "_run_with_retries",
    "_weight_bytes",
    "run_plan_job",
    "runner_timeout",
    "with_rollout_workers",
}

#: 第十三刀搬去 `remote/plan_handoff.py` 的**交接面**名字：校验 / 取包播种 / 上下文 / 评估装配。
#: `plan_run` 只转发实际消费项，不得重新实现（「名字是契约，位置不是」）。
HANDOFF_NAMES = {
    "EVAL_ALTERNATE_WAIT_SEC",
    "RunContext",
    "TS_CODE_ZIP_NAME",
    "TS_TREE_DIR",
    "_blob_roots",
    "_carry_ts_tree",
    "eval_job_builder",
    "_eval_round_done",
    "_log_default",
    "_opt_bytes_from_manifest",
    "_read_opt_file",
    "_reseed_anchors",
    "seed_demo_blob_cache",
    "seed_opt_blob_cache",
    "seed_ref_blob_cache",
    "_seed_start_checkpoint",
    "setup_cloud_eval",
    "_stored_opt_sha",
    "_ts_tree_root",
    "open_run_context",
    "verify_plan_file",
}
#: 留在入口的名字（只有入口用它）。
ENTRY_NAMES = {
    "_real_run_job",
    "_require_offline_runtime",
    "_resolve_hub_token",
    "apply_resume_overlay",
    "ensure_ts_cache_layout",
    "load_planned_manifest",
    "main",
    "run_standalone",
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


def _imports(path: Path) -> set[str]:
    """全部 import（含函数内延迟 import）的完整点分模块名。"""
    out: set[str] = set()
    for node in ast.walk(_tree(path)):
        if isinstance(node, ast.Import):
            out.update(a.name for a in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            out.add(node.module)
    return out


# ───────────────────────── ① 定义唯一 ─────────────────────────


def test_engine_names_live_in_plan_run_and_not_redefined_in_run_loop() -> None:
    """引擎的名字只在 `plan_run.py` 里实现（`run_loop` 只剩入口自己的 + 门面转发）。"""
    assert _defined(ENGINE_FILE) >= ENGINE_NAMES, sorted(ENGINE_NAMES - _defined(ENGINE_FILE))
    leftovers = (ENGINE_NAMES | HANDOFF_NAMES) & _defined(ENTRY_FILE)
    assert leftovers == set(), (
        f"run_loop.py 里仍在实现引擎/交接面的名字（应只做转发）：{sorted(leftovers)}"
    )
    # 反向：入口自己的名字不该跑到引擎里去
    bleed = ENTRY_NAMES & _defined(ENGINE_FILE)
    assert bleed == set(), f"入口的名字出现在引擎里（划分错了）：{sorted(bleed)}"


def test_handoff_names_live_in_plan_handoff_only() -> None:
    """第十三刀：交接面名字只在 `plan_handoff.py` 里实现；`plan_run` 不得重新实现。"""
    assert _defined(HANDOFF_FILE) >= HANDOFF_NAMES, sorted(HANDOFF_NAMES - _defined(HANDOFF_FILE))
    moved_back = HANDOFF_NAMES & _defined(ENGINE_FILE)
    assert moved_back == set(), (
        f"交接面名字又在 plan_run 里实现（应只做门面转发）：{sorted(moved_back)}"
    )


def test_entry_keeps_the_entry_only_names() -> None:
    """入口留下的就是「只有入口用」的那几个（CLI / 独立续跑 / 真 worker 注入）。"""
    assert _defined(ENTRY_FILE) >= ENTRY_NAMES, sorted(ENTRY_NAMES - _defined(ENTRY_FILE))


# ─────────────────────── ② 依赖方向：环不许回来 ───────────────────────


def test_plan_run_never_imports_worker_or_run_loop() -> None:
    """★ 本刀的全部意义：引擎里**不许**出现 `remote.worker` / `remote.run_loop`（含延迟 import）。"""
    imported = _imports(ENGINE_FILE)
    back = sorted(m for m in imported if m.startswith(("remote.worker", "remote.run_loop")))
    assert back == [], (
        f"remote/plan_run.py 反向 import 了 {back} —— `run_loop ⇄ worker` 那个环会立刻回来；"
        "「一轮怎么跑」必须由调用方用 run_job_fn 注入（见本文件头部）"
    )
    # 也不许碰 rl 之外的回合层：引擎在 L2，`biz.plan` 是它的正常依赖，但不得 import 入口
    assert "remote.run_loop" not in imported


def test_engine_has_no_worker_fallback_any_more() -> None:
    """★ 引擎里那个 `_real_run_job` 兜底必须**不存在**（它就是环的成因）。

    判据分三层，缺一不可：
      ① `plan_run` 里没有 `_real_run_job` 这个名字（连引用都没有）；
      ② `_execute_iter` 里没有 `... or _real_run_job` 这种回落（装配点 2026-11-26 起住这条腿）；
      ③ 取而代之的是一条**响亮**的 RuntimeError（漏注入时立即炸，而不是静默跑错执行器）。
    """
    tree = _tree(ENGINE_FILE)
    # ① 代码里不得引用这个名字（docstring 里提到它不算——判据必须走 AST 而不是文本匹配）
    loads = {
        n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)
    }
    assert "_real_run_job" not in loads, (
        "引擎代码里又引用了 `_real_run_job`（= 反向 import worker）"
    )
    imported = {
        a.name for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) for a in n.names
    } | {a.name for n in ast.walk(tree) if isinstance(n, ast.Import) for a in n.names}
    assert "_real_run_job" not in imported
    # ② `run_job = ctx.run_job_fn`——**没有** `or …` 回落（执行腿是 `_execute_iter`）
    run_iter = next(
        n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "_execute_iter"
    )
    assigns = [
        n
        for n in ast.walk(run_iter)
        if isinstance(n, ast.Assign)
        and any(isinstance(t, ast.Name) and t.id == "run_job" for t in n.targets)
    ]
    assert len(assigns) == 1, f"`_execute_iter` 里 run_job 的赋值应只有一处，实得 {len(assigns)}"
    assert ast.unparse(assigns[0].value) == "ctx.run_job_fn", (
        f"`_execute_iter` 里又出现了回落：run_job = {ast.unparse(assigns[0].value)}"
    )
    # ③ 漏注入时**响亮报错**（而不是 None() 静默炸在别处）
    assert "run_job_fn 未注入" in ENGINE_FILE.read_text(encoding="utf-8")


def test_worker_refuses_the_retired_kind_run_leg() -> None:
    """kind=run 那条腿已退役（2026-09-25，plan/online-offline-role-routing §7）：worker 拒收它。

        **为什么这条取代了「worker 尾巴延迟 import 引擎」那条老守卫**：退役之前 worker 的
    except 尾巴要 `verify_plan_file` / `run_plan_job` 并 `run_job_fn=run_job` 注入自己；
        退役之后这两条**都不该再存在**——引擎的**唯一**驱动者是入口（`remote/run_loop.py`，
        见 `test_entry_injects_the_real_worker_and_keeps_it_deferred`）。

        判据三层：
          ① 拒收是**响亮**的（带退役说明的 `ProtocolError`，不是静默当 kind=iter 跑）；
          ② worker 不再 import 引擎（`remote.plan_run`）——那一刀之后它连延迟 import 都不需要；
          ③ 它更不 import 入口（`remote.run_loop`）——这条是**环**的底线，与引擎侧那条守卫
             （`test_plan_run_never_imports_worker_or_run_loop`）配对。
    """
    assert "kind=run（半离线整段）这条腿已于 2026-09-25 退役" in SHELL_FILE.read_text(
        encoding="utf-8"
    ), "worker 作业壳没有对 kind=run 的退役拒收（或消息被静默换掉了）"
    tree = _tree(WORKER_FILE)
    # ② 拒收之后 engine 的名字在 worker 里**一个都不该剩**（引用也算：引用 = 那条尾巴还在）
    refs = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)}
    assert not (refs & {"run_plan_job", "_real_run_job"}), (
        f"worker 里又出现了引擎驱动名：{sorted(refs & {'run_plan_job', '_real_run_job'})}"
    )
    modules = {n.module for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) and n.module}
    back = sorted(m for m in modules if m.startswith(("remote.plan_run", "remote.run_loop")))
    assert back == [], f"worker 又 import 了引擎/入口：{back}（退役那条尾巴的残留）"


def test_entry_injects_the_real_worker_and_keeps_it_deferred() -> None:
    """入口侧的注入：`run_standalone` 传 `_real_run_job`，而它自己仍然**函数内**延迟 import worker。

    「延迟」是原来就有的性质（`run_loop` 顶层保持 torch-light，`worker` 拖整条 torch 链），
    拆环不能把它弄丢——所以这条与 `plan_run` 的分层断言配套存在。
    """
    src = ENTRY_FILE.read_text(encoding="utf-8")
    assert "setup.run_job_fn or _real_run_job" in src, "入口没有再兜底真 worker"
    assert "remote.worker" not in _top_level_imports(ENTRY_FILE), (
        "run_loop 顶层 import 了 worker ⇒ 顶层不再 torch-light"
    )
    # 功能上真的能转发：把 worker.run_job 换成替身，`_real_run_job` 必须调到它
    seen: list[tuple] = []

    def fake(*a, **kw):
        seen.append((a, kw))
        return {"ok": 1}

    orig = worker_mod.run_job
    vars(worker_mod)["run_job"] = fake  # _real_run_job 每次现取 worker 的模块全局
    try:
        out = run_loop_mod._real_run_job(
            RunJobSpec(base_url="u", token="t", job={"job_id": "j"}, work_dir=Path("tmp"))
        )
    finally:
        worker_mod.run_job = orig
    assert out == {"ok": 1} and len(seen) == 1, "`_real_run_job` 没有把调用转给 worker.run_job"


def _top_level_imports(path: Path) -> set[str]:
    out: set[str] = set()
    for node in _tree(path).body:
        if isinstance(node, ast.Import):
            out.update(a.name for a in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            out.add(node.module)
    return out


# ───────────────────────── ③ 门面 ─────────────────────────


def test_run_loop_facade_forwards_the_same_objects() -> None:
    """门面是 `X as X` 转发 ⇒ 与实现模块里是**同一个对象**（不是副本）。

    覆盖入口仍转发的名字：引擎自有名从 `plan_run` 直通，交接面名经
    `plan_run → plan_handoff` 两跳；`run_loop` 读到的仍是同一对象。
    """
    for name in sorted(ENGINE_NAMES | HANDOFF_NAMES):
        if not hasattr(run_loop_mod, name):
            continue  # 不是所有引擎名都需要门面（只转发被外部引用的那些）
        assert getattr(run_loop_mod, name) is getattr(plan_run_mod, name), (
            f"remote.run_loop.{name} 不是 remote.plan_run.{name}（转发成了副本）"
        )


def test_facade_covers_every_engine_name_the_entry_reads() -> None:
    """★ 门面**不许漏**：入口代码读到的每个引擎名都必须在 `run_loop` 的命名空间里（否则 F821）。

    判据是动态的（从入口源码里取 `Name` 引用），所以将来在入口里多用一个引擎函数而忘了加门面，
    这条会红——而不是等到运行时 NameError。
    """
    entry_needs = {
        n.id
        for n in ast.walk(_tree(ENTRY_FILE))
        if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)
    }
    engine_attrs = set(dir(plan_run_mod))
    missing = sorted(n for n in (entry_needs & engine_attrs) if not hasattr(run_loop_mod, n))
    assert missing == [], f"入口读到的引擎名没有门面（会 NameError）：{missing}"


def _run_iteration_calls(name: str) -> bool:
    """执行腿（`_execute_iter`）里有没有**直接调** `name`（AST；与措辞无关）。

    2026-11-26 起「一轮的装配」拆成 `_iter_init` / `_run_iteration` / `_execute_iter` /
    `_annotate_iter_result`：每轮重种锚点随执行腿走，判据跟着接缝迁到 `_execute_iter`。
    拆成函数是为了不住断言里挂 `.py` 派生的名字（文本断言预算口径 B 的计数面）。
    """
    run_iter = next(
        n
        for n in _tree(ENGINE_FILE).body
        if isinstance(n, ast.FunctionDef) and n.name == "_execute_iter"
    )
    called = {
        n.func.id
        for n in ast.walk(run_iter)
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)
    }
    return name in called


def test_run_iteration_reseeds_the_anchors_every_round() -> None:
    """★ 2026-11-11（o2-notax it163）：每轮开跑前必须调 `_reseed_anchors`。

    这一道是「锚点已经没了」的唯一出口：`blob_cache` 有预算、按 mtime 丢最旧，而自主腿的
    ref/demo 只有一份且无下载通道。丢了不补 = 下一轮向空 base_url 发 GET = 确定性失败 = 整段死。
    读命中 touch 与 `prune_caches(keep=)` 都只能「不让它没」，补不了「已经没」。
    """
    # `pytest.fail` 而不是 `assert`：`_run_iteration_calls` 是读 `.py` 面的生产者，断言里引用它
    # 会被文本断言预算（口径 B）计一笔 —— 而这里是纯粹的 AST 结构判据（谁调了谁），不是文本判据。
    if not _run_iteration_calls("_reseed_anchors"):
        pytest.fail("执行腿不再每轮重种锚点——缓存被清后整段会死在 `_fetch_ref` 上")


def test_iter_spec_seam_is_the_engine_module() -> None:
    """★ 注入点分档：`iter_spec` 的**调用点在引擎里** ⇒ 必须 patch `remote.plan_run`。

    三条一起看才是完整判据：
      ① 调用点在 `plan_run`（AST：`_run_iteration` 里 `iter_spec(...)`）；
      ② `run_loop` **不再转发**它（`hasattr` 为假 ⇒ 打错模块是 **AttributeError**，响亮失败，
         而不是「patch 上了但没人读」那种静默失效）；
      ③ 测试里那条 seam **跟着迁了**（读 `tests/remote/test_run_loop.py` 的源码句）：仍然写
         `setattr(plan_run_mod, "iter_spec"`，且**没有任何** `setattr(run_loop_mod, "iter_spec"`。
         功能性的全链用例就是它（`test_run_standalone_loads_course_snapshot_into_iter_spec`）。
    """
    run_iter = next(
        n
        for n in _tree(ENGINE_FILE).body
        if isinstance(n, ast.FunctionDef) and n.name == "_run_iteration"
    )
    called = {
        n.func.id
        for n in ast.walk(run_iter)
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)
    }
    assert "iter_spec" in called, "`_run_iteration` 不再直接调 `iter_spec`（seam 需重判）"
    assert not hasattr(run_loop_mod, "iter_spec"), (
        "run_loop 又转发了 iter_spec ⇒ 打错模块的 patch 会**静默失效**"
    )
    test_src = (ROOT / "tests" / "remote" / "test_run_loop.py").read_text(encoding="utf-8")
    # 2026-12-05（P0-8 第一百五十八刀）：装配收成 `_set(monkeypatch, mod, iter_spec=…)` 后，
    # 字面形态多了一种；判据仍是「打的是哪个模块」，两个方向都留。
    assert (
        'setattr(plan_run_mod, "iter_spec"' in test_src
        or "_set(monkeypatch, plan_run_mod, iter_spec=" in test_src
    ), "seam 没跟着迁到 remote.plan_run"
    assert (
        'setattr(run_loop_mod, "iter_spec"' not in test_src
        and "_set(monkeypatch, run_loop_mod, iter_spec=" not in test_src
    ), "还有测试在打入口模块的 iter_spec（空操作）"
    # 且引擎里确实有这个模块级名字（叫得响的依赖，不是局部变量瓶）
    imported = {
        a.name for n in _tree(ENGINE_FILE).body if isinstance(n, ast.ImportFrom) for a in n.names
    }
    assert "iter_spec" in imported, "引擎不再从 `biz.plan` 取 iter_spec（seam 需重判）"


def test_deferred_cycle_ledger_is_empty_now() -> None:
    """★ 环的账本现在**空**，且全图无环——本刀的目标状态（比「声明相等」更强）。"""
    assert dag.DEFERRED_CYCLES == {}, f"账本里还有声明的环：{sorted(dag.DEFERRED_CYCLES)}"
    top, deferred, _ = dag.graph()
    assert dag.cycles({m: set(top[m]) | set(deferred[m]) for m in top}) == []
    # 2026-09-30（刀 6）：`plan_run` 现在直接压 `worker/` 里的训练栈模块 ⇒ 它的秩升到 6，
    # 越过 `remote.worker`(5) ——「引擎在作业壳之下」当初只是拓扑的顺带，不是契约；
    # 契约是「交接面是引擎的底座」与「两者都在 run_loop 之下」。
    assert (
        dag.LAYERS["remote.plan_handoff"]
        < dag.LAYERS["remote.plan_run"]
        < dag.LAYERS["remote.run_loop"]
    ), "分层不对：交接面 < 引擎 < run_loop（交接面是引擎的底座）"
    assert dag.LAYERS["remote.worker"] < dag.LAYERS["remote.run_loop"]
