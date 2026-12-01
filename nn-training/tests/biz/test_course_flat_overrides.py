"""`flat_overrides()` 的单一账本与别名（plan/course-config-unification Phase 2）。

三条断言，对应三起真实事故的**同一类根因**（改了字段/名字但漏改映射 ⇒ 课程写了不生效）：

1. **每个显式键都有归宿**：`model_fields_set` 里的键，要么有 argparse dest，要么落在账本
   明确标注的非 args 类别（loader / block / meta / dead）。没有「谁都不认」的第四种。
2. **异名只有一处**：`kickstart_init → kickstart_kl`、`paired_rotate_seed → rotate_seed`
   这类「课程键 ≠ dest」只能由 `COURSE_KEYS` 表达 —— 断言实际输出里**只有 dest 名，没有
   课程键名**（第二份手写映射表的症状正是两个名字同时出现）。
3. **关卡覆盖键折叠成 `player`**：`lives`/`star` 在 `_apply_level` 就被消费，产物只以
   `lives_override` / `player_level` 两条 dest 出现（不出现 `lives`/`star` 这两个课程键）。
"""

from __future__ import annotations

from pathlib import Path

from biz.course_modes import COURSE_KEYS
from biz.course_resolve import CURRICULA_DIR, load_course
from biz.course_spec import CourseConfig

#: 绕过账本、由 `flat_overrides` 专门代码段写出的两个 dest（`self.player.*` 派生）。
DERIVED_DESTS = frozenset({"lives_override", "player_level"})


def _dests() -> set[str]:
    return {row.dest for row in COURSE_KEYS.values() if row.dest is not None}


def _courses():
    for p in sorted(CURRICULA_DIR.glob("*.jsonc")):
        if p.name.endswith(".bc.jsonc"):
            continue
        try:
            yield p, load_course(p)
        except Exception:
            continue


def test_every_dest_is_a_ledger_destination() -> None:
    """没有任何 dest 是账本外的临时名字（否则账本不再是单一事实来源）。"""
    stray: dict[str, list[str]] = {}
    ok = _dests() | DERIVED_DESTS
    for p, c in _courses():
        extra = sorted(set(c.flat_overrides()) - ok)
        if extra:
            stray[p.stem] = extra
    assert stray == {}


def test_no_explicit_key_is_silently_dropped() -> None:
    """显式写了的键必须落到 args 或明确的非 args 类别 —— 这一条抓「新字段忘了进账本」。"""
    #: 进 args 的类别（标量 + 专门代码段）。
    to_args = {k for k, row in COURSE_KEYS.items() if row.kind in ("arg", "arg_special")}
    to_args |= {"player"}  # 由 `_apply_level` 写回，再折成 lives_override/player_level
    lost: dict[str, list[str]] = {}
    for p, c in _courses():
        orphan = sorted(
            k
            for k in c.model_fields_set
            if k not in to_args and COURSE_KEYS[k].kind not in ("loader", "block", "meta", "dead")
        )
        if orphan:
            lost[p.stem] = orphan
    assert lost == {}


def test_alias_rows_emit_only_the_dest_name() -> None:
    """异名键只以 dest 出现（`kickstart_kl`，不是 `kickstart_init`）。"""
    c = CourseConfig(mode="per-tick", kickstart_init=0.1, paired_rotate_seed=123)
    fo = c.flat_overrides()
    assert fo["kickstart_kl"] == 0.1 and fo["rotate_seed"] == 123
    assert set(fo).isdisjoint({"kickstart_init", "paired_rotate_seed"})


def test_level_override_keys_fold_into_player() -> None:
    """`lives`/`star` 是**加载期**消费的覆盖键：产物只有 `lives_override`/`player_level`。"""
    c = CourseConfig.model_validate({"mode": "per-tick", "player": {"lives": 2, "level": 1}})
    fo = c.flat_overrides()
    assert fo["lives_override"] == 2 and fo["player_level"] == 1
    assert set(fo).isdisjoint({"lives", "star", "player"})


def test_explicit_zero_still_overrides() -> None:
    """与缺省相同的显式值也必须覆盖（`seed_rotate: 0` 不能静默存活成 JSON 默认 50）。"""
    assert CourseConfig(mode="intent", seed_rotate=0).flat_overrides()["seed_rotate"] == 0
    assert set(CourseConfig(mode="intent").flat_overrides()).isdisjoint({"seed_rotate"})


def test_three_lineage_courses_produce_their_known_overrides() -> None:
    """抽三门在训课对账：账本重构前后逐键相等（A/B 全量对账见 plan §verify 记录）。"""
    expect: dict[str, dict[str, object]] = {
        "hier-option-3": {
            "kickstart_kl": 0.1,
            "rotate_seed": 20261128,
            "lr": 1e-4,
            "opening_connect": False,
            "ent_break": 0.25,
        },
        "hier-option-5": {"rotate_seed": 20261130, "mb": 1024, "normalize_ret": True},
        "hier-option-def": {"intent_target": "defense", "seed_rotate": 4},
    }
    for stem, pairs in expect.items():
        fo = load_course(Path(CURRICULA_DIR) / f"{stem}.jsonc").flat_overrides()
        for k, v in pairs.items():
            assert fo[k] == v, f"{stem}.{k}={fo.get(k)!r}，期望 {v!r}"
