"""课程键账本 / mode 能力矩阵的闭合性（plan/course-config-unification Phase 0/2）。

钉住四件事，都是「静默失效」的入口：

1. **账本 ⟷ 模型**：`COURSE_KEYS` 与 `CourseConfig.model_fields` **同集同序**。加字段忘了
   加行 ⇒ `flat_overrides` 永远看不到它（`ent_coef` 33 门课写了没人读，就是这么来的）。
2. **profile ⟷ 禁写集**：`ModeProfile.forbidden` 必须逐字等于 `MODE_FORBIDDEN[mode]` 的键集，
   否则 profile 打印出来的能力表与真正的拒课判据会漂开。
3. **mode ⟷ profile**：`CourseConfig.mode` 的 `Literal` 与 `MODE_PROFILES` 同集。
4. **不误伤存量**：`curricula/*.jsonc` 里全部可加载的课都能过 capability 判据。
"""

from __future__ import annotations

import typing
from functools import cache

import pytest

from biz.course_modes import (
    COURSE_KEYS,
    DEAD_KEY_MESSAGES,
    MODE_FORBIDDEN,
    MODE_PROFILES,
    MODES,
    capability_errors,
    profile_for,
)
from biz.course_resolve import CURRICULA_DIR, load_course
from biz.course_spec import CourseConfig, dead_key_warnings


@cache
def _loadable() -> tuple[CourseConfig, ...]:
    """全部可加载的 RL 课程（`.bc.jsonc` 是另一份 schema，24 份按设计不在这里）。

    缓存一次：369 门课的加载含关卡文件注入，重复加载会让本文件吃满用例超时。
    """
    out: list[CourseConfig] = []
    for p in sorted(CURRICULA_DIR.glob("*.jsonc")):
        if p.name.endswith(".bc.jsonc"):
            continue
        try:
            out.append(load_course(p))
        except Exception:
            continue
    return tuple(out)


def test_ledger_matches_model_fields_in_order() -> None:
    assert list(COURSE_KEYS) == list(CourseConfig.model_fields), (
        "账本与 CourseConfig 字段不同集/不同序：加字段必须同时加一行 COURSE_KEYS"
        "（否则该字段永不进 args —— 静默键）"
    )


def test_modes_match_model_literal() -> None:
    ann = CourseConfig.model_fields["mode"].annotation
    assert set(typing.get_args(ann)) == set(MODES)
    assert set(MODE_PROFILES) == set(MODES)


def test_no_silent_row_without_destination() -> None:
    """`dest is None` 的行必须写清为什么 —— 留白就是下一个静默键。"""
    missing = [k for k, row in COURSE_KEYS.items() if row.dest is None and not row.note.strip()]
    assert missing == []


def test_dead_keys_are_exactly_the_dead_rows() -> None:
    dead_rows = {k for k, row in COURSE_KEYS.items() if row.kind == "dead"}
    assert set(DEAD_KEY_MESSAGES) == dead_rows


def test_profile_forbidden_is_the_forbidden_table() -> None:
    for mode, prof in MODE_PROFILES.items():
        assert prof.forbidden == frozenset(MODE_FORBIDDEN[mode]), mode
        assert prof.forbidden <= set(COURSE_KEYS), f"{mode} 禁止了一个不存在的键"


def test_profile_for_rejects_unknown_mode() -> None:
    with pytest.raises(ValueError, match="未知 mode"):
        profile_for("world-model")


def test_capability_errors_name_the_key_and_the_mode() -> None:
    errs = capability_errors("intent", ["state_init", "demo_bank"], name="t")
    assert len(errs) == 2
    # 按键名排序（日志可 diff）且每条点名自己那个键
    assert errs[0].startswith("课程 't': mode=intent 不读 `demo_bank`")
    assert errs[1].startswith("课程 't': mode=intent 不读 `state_init`")


def test_capability_errors_unknown_mode_is_an_error_not_a_crash() -> None:
    errs = capability_errors("goal-2", ["state_init"], name="t")
    assert len(errs) == 1
    assert errs[0].startswith("课程 't': 未知 mode")


def test_eval_face_keys_are_not_rejected_for_intent() -> None:
    """`opening_connect` / `decision_*` / `corpus_fmt` 训练 rollout 不读，但 **eval 面读**。"""
    assert (
        capability_errors(
            "intent", ["opening_connect", "decision_events", "decision_k", "corpus_fmt", "dodge"]
        )
        == []
    )


def test_intent_course_rejects_per_tick_only_keys() -> None:
    for key, value in (
        ("state_init", {}),
        ("target_transitions", 24000),
        ("demo_bank", "x.json"),
        ("value_anchor", 0.5),
    ):
        d: dict[str, object] = {"mode": "intent", "seed_rotate": 1, key: value}
        with pytest.raises(ValueError, match=key):
            CourseConfig.model_validate(d)


def test_dead_key_warnings_fire_only_when_explicitly_written() -> None:
    assert dead_key_warnings(None) == []
    assert dead_key_warnings(CourseConfig(mode="per-tick")) == []
    c = CourseConfig(mode="per-tick", ent_coef=0.02)
    assert dead_key_warnings(c) == [DEAD_KEY_MESSAGES["ent_coef"]]


def test_every_existing_course_passes_capability() -> None:
    """能力的**误拒**就是这个改动的最大风险：存量课必须全过（逐文件收集，不是命中即停）。"""
    bad: dict[str, list[str]] = {}
    for c in _loadable():
        errs = capability_errors(str(c.mode), sorted(c.model_fields_set), name=c.name)
        if errs:
            bad[c.name] = errs
    assert bad == {}
