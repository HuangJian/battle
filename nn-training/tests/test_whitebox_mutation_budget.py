"""G21：测试/e2e 的 monkeypatch 变更、私有属性赋值与私有 import 只减不增。

扫描 AST 的真实调用与写入节点，不数注释、文档或普通私有读取；每类按文件冻结，新增即红，
存量下降后必须同步基线。公开端口与可观察行为是迁移方向，第三方边界仍可显式注入。
"""

from __future__ import annotations

import ast
import json
from collections import Counter
from functools import cache
from pathlib import Path
from typing import Literal, cast

from tests.helpers import source_scan
from tests.helpers.budget import sanity_floor

ROOT = Path(__file__).resolve().parents[1]
BASELINE_PATH = ROOT / "tests" / "golden" / "whitebox_mutation_baseline.json"
FACE = ("tests", "e2e")
MUTATIONS = frozenset({"setattr", "delattr", "setitem", "delitem"})
KINDS = ("monkeypatch", "private_assign", "private_import")
Kind = Literal["monkeypatch", "private_assign", "private_import"]
Counts = dict[str, dict[str, int]]


def _iter_face_py() -> list[Path]:
    return [p for face in FACE for p in sorted((ROOT / face).rglob("*.py"))]


def _is_private(name: str) -> bool:
    return name.startswith("_") and not (name.startswith("__") and name.endswith("__"))


def _assigned_private(target: ast.AST) -> int:
    if isinstance(target, ast.Attribute):
        return int(_is_private(target.attr))
    if isinstance(target, (ast.Tuple, ast.List)):
        return sum(_assigned_private(item) for item in target.elts)
    if isinstance(target, ast.Starred):
        return _assigned_private(target.value)
    return 0


def _is_patch_type(node: ast.AST) -> bool:
    return (isinstance(node, ast.Name) and node.id == "MonkeyPatch") or (
        isinstance(node, ast.Attribute) and node.attr == "MonkeyPatch"
    )


def _is_patch_context(node: ast.AST) -> bool:
    return (
        (isinstance(node, ast.Name) and node.id == "monkeypatch")
        or _is_patch_type(node)
        or (isinstance(node, ast.Call) and _is_patch_type(node.func))
    )


def _patch_receivers(tree: ast.AST) -> frozenset[str]:
    names = {"monkeypatch"}
    for node in ast.walk(tree):
        if isinstance(node, ast.With):
            for item in node.items:
                call = item.context_expr
                if (
                    isinstance(call, ast.Call)
                    and isinstance(call.func, ast.Attribute)
                    and call.func.attr == "context"
                    and _is_patch_context(call.func.value)
                    and isinstance(item.optional_vars, ast.Name)
                ):
                    names.add(item.optional_vars.id)
        elif isinstance(node, (ast.Assign, ast.AnnAssign)):
            value = node.value
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            if isinstance(value, ast.Call) and _is_patch_type(value.func):
                names.update(target.id for target in targets if isinstance(target, ast.Name))
        elif (
            isinstance(node, ast.arg)
            and node.annotation is not None
            and _is_patch_type(node.annotation)
        ):
            names.add(node.arg)
    return frozenset(names)


def _count_surface(src: str) -> dict[str, int]:
    counts: Counter[str] = Counter()
    tree = ast.parse(src)
    patch_receivers = _patch_receivers(tree)
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            if isinstance(node.func.value, ast.Name) and node.func.value.id in patch_receivers:
                counts["monkeypatch"] += int(node.func.attr in MUTATIONS)
        elif isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            counts["private_assign"] += sum(_assigned_private(target) for target in targets)
        elif isinstance(node, ast.ImportFrom):
            counts["private_import"] += sum(_is_private(alias.name) for alias in node.names)
        elif isinstance(node, ast.Import):
            counts["private_import"] += sum(
                _is_private(alias.name.rsplit(".", 1)[-1]) for alias in node.names
            )
    return dict(counts)


@cache
def _scan() -> Counts:
    counts: Counts = {kind: {} for kind in KINDS}
    for path in _iter_face_py():
        src = source_scan.read_text(str(path), "replace")
        found = _count_surface(src)
        rel = path.relative_to(ROOT).as_posix()
        for kind, value in found.items():
            if value:
                counts[kind][rel] = value
    return counts


@cache
def _baseline() -> Counts:
    raw = json.loads(BASELINE_PATH.read_text(encoding="utf-8"))
    return cast(Counts, raw)


def _assert_no_growth(kind: Kind) -> None:
    actual = _scan()[kind]
    baseline = _baseline()[kind]
    grown = [
        f"  {rel}: {n} 处（基线 {baseline.get(rel, 0)}）"
        for rel, n in sorted(actual.items())
        if n > baseline.get(rel, 0)
    ]
    assert not grown, f"{kind} 新增白盒写入：\n" + "\n".join(grown)


def test_no_new_monkeypatch_mutations() -> None:
    _assert_no_growth("monkeypatch")


def test_no_new_private_assignments() -> None:
    _assert_no_growth("private_assign")


def test_no_new_private_imports() -> None:
    _assert_no_growth("private_import")


def test_baseline_only_shrinks() -> None:
    actual = _scan()
    baseline = _baseline()
    stale = [
        f"  {kind} {rel}: 基线 {base}，实际 {actual[kind].get(rel, 0)}"
        for kind in KINDS
        for rel, base in sorted(baseline[kind].items())
        if actual[kind].get(rel, 0) < base
    ]
    assert not stale, "白盒写入已经减少，基线必须同步调小：\n" + "\n".join(stale)


def test_scan_floor_and_known_surfaces() -> None:
    actual = _scan()
    for kind in KINDS:
        total = sum(actual[kind].values())
        assert total >= sanity_floor(_baseline()[kind]), f"{kind} 扫描面可能坏了：只数到 {total}"
    assert actual["monkeypatch"].get("tests/remote/test_rollout_node.py", 0) > 0
    # 锚点 2026-12-05 换成 `test_eval_pool_permits`：原锚 `guard_fixtures.py` 随第一百六十八刀
    # 收成 0（正是本闸要奖励的方向），锚点不能选刚被治好的文件（同 §148 的扫描器自检口径）。
    assert actual["private_assign"].get("tests/worker/test_eval_pool_permits.py", 0) > 0
    # 私有 import 已清零（P0-8 第一百六十刀）：用一行合成源码自检扫描面仍然认得。
    assert _count_surface("from pkg import _private\n")["private_import"] == 1
    assert sum(1 for _ in _iter_face_py()) >= 500


def test_scanner_counts_only_real_mutations() -> None:
    src = (
        'monkeypatch.setattr(mod, "state", 1)\n'
        'monkeypatch.delattr(mod, "_cache")\n'
        'monkeypatch.setitem(mapping, "key", 1)\n'
        'monkeypatch.delitem(mapping, "_key")\n'
        'other.setattr(mod, "_ignored", 1)\n'
        "with pytest.MonkeyPatch.context() as mp:\n"
        '    mp.setattr(mod, "state", 1)\n'
        'mp.delattr(mod, "_cache")\n'
        "with monkeypatch.context() as scoped:\n"
        '    scoped.setattr(mod, "state", 1)\n'
        "patcher = MonkeyPatch()\n"
        'patcher.setitem(mapping, "key", 1)\n'
        "def use(helper: pytest.MonkeyPatch):\n"
        '    helper.delitem(mapping, "_key")\n'
        "obj.state = 1\n"
        "obj._hidden = 1\n"
        "obj.__dict__ = {}\n"
        "left._a, (right._b, public) = values\n"
        "obj._c += 1\n"
        "obj._d: int = 1\n"
        "from pkg import public, _private as exposed\n"
        "import pkg._hidden\n"
        "from pkg import __all__\n"
        'text = "obj._not_code = 1"\n'
    )
    assert _count_surface(src) == {
        "monkeypatch": 9,
        "private_assign": 5,
        "private_import": 2,
    }
