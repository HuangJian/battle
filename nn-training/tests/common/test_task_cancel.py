"""task_key / cancel_task —— 与 agent 的取消键契约（2026-11-10）。"""

from __future__ import annotations

import json

import pytest

import common.distribution as dist
import common.task_client as task


# P0-8 第一百五十九刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)





def test_task_key_matches_agent_vectors() -> None:
    """固定向量与 tools/agent/tests 的 taskKey 用例逐字节一致。"""
    assert (
        dist.task_key(
            dist.TaskKeySpec(iter_id="it1", mode="rollout", kind="rollout", stage=2000, seed=7)
        )
        == "it1:rollout:rollout:2000:7"
    )
    assert (
        dist.task_key(
            dist.TaskKeySpec(
                iter_id="it1",
                mode="rollout",
                kind="rollout",
                stage=2000,
                seed=7,
                stage_json_hash="abcdef1234567890",
            )
        )
        == "it1:rollout:rollout:2000:7:abcdef1234567890"
    )
    assert (
        dist.task_key(
            dist.TaskKeySpec(
                iter_id="it1",
                mode="rollout",
                kind="rollout",
                stage=2000,
                seed=7,
                course_fp="c0ffee1234567890",
            )
        )
        == "it1:rollout:rollout:2000:7:cc0ffee1234567890"
    )
    assert (
        dist.task_key(
            dist.TaskKeySpec(
                iter_id="it1",
                mode="rollout",
                kind="rollout",
                stage=2000,
                seed=7,
                stage_json_hash="abcdef1234567890",
                course_fp="c0ffee1234567890",
            )
        )
        == "it1:rollout:rollout:2000:7:abcdef1234567890:c0ffee1234567890"
    )
    assert (
        dist.task_key(
            dist.TaskKeySpec(
                iter_id="it1",
                mode="bc-v6",
                kind="rollout",
                stage=2000,
                seed=7,
                decision_events="de1",
                decision_k="5",
                label_mode="argmax",
            )
        )
        == "it1:bc-v6:rollout:2000:7:de1:k5:lmargmax"
    )
    # course_fp 只取前 16 位，且 course-only 形状多一个 `c` 前缀。
    assert (
        dist.task_key(
            dist.TaskKeySpec(
                iter_id="it1",
                mode="rollout",
                kind="rollout",
                stage=2000,
                seed=7,
                course_fp="0123456789abcdefXYZ",
            )
        )
        == "it1:rollout:rollout:2000:7:c0123456789abcdef"
    )

    # 9 个推理/语料开关：逐个**单独**激活都要出现在键尾（同型位置位的失误面）。
    def bare(**over: str) -> str:
        return dist.task_key(
            dist.TaskKeySpec(
                iter_id="it1",
                mode="rollout",
                kind="rollout",
                stage=2000,
                seed=7,
                **over,
            )
        )

    for key, tail in (
        (bare(skip_steel_only_shots="1"), ":skipSteelShots"),
        (bare(break_bricks_on_path="1"), ":breakBricks"),
        (bare(suppress_useless_fire="1"), ":suppressUselessFire"),
        (bare(suppress_lead_miss_fire="1"), ":suppressLeadMissFire"),
        (bare(opening_connect="1"), ":hybridOpen"),
        (bare(corpus_fmt="replay"), ":cfr"),
        (bare(target_mode="defense"), ":tmdefense"),
        # P′-4c 集群 rollout：第二层只取 sha 前 16 位（与 course_fp/stageJson 同规）。
        (bare(option_weight_sha="0123456789abcdefXYZ"), ":ow0123456789abcdef"),
    ):
        assert key == f"it1:rollout:rollout:2000:7{tail}", (key, tail)


def test_option_layer_reaches_url_and_task_key() -> None:
    """P′-4c：第二层权重必须同时进 URL、on_key 与轮询配方（缺一段 = 取消打不中）。"""
    keys: list[str] = []
    spec = task.FetchTaskSpec(
        url="http://node:1",
        auth_key="k",
        iter_id="it1",
        wver="low",
        stage=2000,
        seed=7,
        max_ticks=100,
        difficulty="hard",
        timeout=1.0,
        kind="option-low",
        target_mode="defense",
        option_wver="0123456789abcdefXYZ",
        option_kind="option",
        on_key=keys.append,
    )
    params = task.task_params(spec)
    assert params["optionWver"] == "0123456789abcdefXYZ"
    assert params["optionKind"] == "option"
    # α 缺省（None）⇒ 不下发 `optionAlpha`：旧 URL 逐字节不变。
    assert "optionAlpha" not in params
    # 键尾顺序：targetMode → option 第二层；只取 sha 前 16 位。
    assert keys == ["it1:rollout:option-low:2000:7:tmdefense:ow0123456789abcdef"]
    single = task.task_params(
        task.FetchTaskSpec(
            url="http://node:1",
            auth_key="k",
            iter_id="it1",
            wver="w",
            stage=2000,
            seed=7,
            max_ticks=100,
            difficulty="hard",
            timeout=1.0,
        )
    )
    assert not ({"optionWver", "optionKind"} & set(single))


def test_target_mode_reaches_url_and_task_key() -> None:
    """defense 必须同时进提交 URL、on_key 与轮询配方；nearest 旧形状零变化。"""
    keys: list[str] = []
    spec = task.FetchTaskSpec(
        url="http://node:1",
        auth_key="k",
        iter_id="it1",
        wver="w",
        stage=2000,
        seed=7,
        max_ticks=100,
        difficulty="hard",
        timeout=1.0,
        kind="intent",
        target_mode="defense",
        on_key=keys.append,
    )
    params = task.task_params(spec)
    assert params["targetMode"] == "defense"
    assert keys == ["it1:rollout:intent:2000:7:tmdefense"]
    nearest = task.task_params(
        task.FetchTaskSpec(
            url="http://node:1",
            auth_key="k",
            iter_id="it1",
            wver="w",
            stage=2000,
            seed=7,
            max_ticks=100,
            difficulty="hard",
            timeout=1.0,
            kind="intent",
        )
    )
    assert "targetMode" not in nearest


def test_option_low_capability_is_fail_closed() -> None:
    """旧 agent 没有 option-low 分支：缺能力位必须拒派（不能拿 rl 导出器跑单层）。"""
    args = type("A", (), {"decision_events": False, "decision_k": 10})()
    with pytest.raises(task.DistError, match="optionLowRolloutSupport"):
        task.check_node_capabilities(args, "old", {"ping": {}}, option_low_rollout=True)
    task.check_node_capabilities(
        args,
        "new",
        {"ping": {"optionLowRolloutSupport": True}},
        option_low_rollout=True,
    )


def test_target_mode_capability_is_fail_closed() -> None:
    args = type("A", (), {"decision_events": False, "decision_k": 10})()
    with pytest.raises(task.DistError, match="targetModeSupport"):
        task.check_node_capabilities(args, "old", {"ping": {}}, target_mode="defense")
    task.check_node_capabilities(
        args, "new", {"ping": {"targetModeSupport": True}}, target_mode="defense"
    )


def test_cancel_task_posts_key(monkeypatch) -> None:
    calls: list[tuple] = []

    def fake_request(url, auth_key, timeout, data=None, headers=None, method=None):
        calls.append((url, auth_key, timeout, data, headers, method))
        return 200, b"{}"

    _set(monkeypatch, dist, node_request=fake_request)
    assert task.cancel_task("http://node:1/", "secret", "it1:rollout:rollout:0:1", 2.0)
    url, auth_key, timeout, data, headers, method = calls[0]
    assert url == "http://node:1/v1/cancel"
    assert auth_key == "secret"
    assert timeout == 2.0
    assert json.loads(data) == {"key": "it1:rollout:rollout:0:1"}
    assert headers == {"Content-Type": "application/json"}
    assert method == "POST"


def test_cancel_task_is_quiet_on_error(monkeypatch) -> None:
    def boom(*_a, **_kw):
        raise OSError("node down")

    _set(monkeypatch, dist, node_request=boom)
    assert task.cancel_task("http://node:1", "secret", "key") is False

    _set(monkeypatch, dist, node_request=lambda *_a, **_kw: (404, b""))
    assert task.cancel_task("http://node:1", "secret", "key") is False


def test_option_alpha_only_sent_when_explicit() -> None:
    """α 扫描（2026-12-02）：None = 不下发（旧 URL 不变）；显式值才拼，且进键尾。

    这条钉两件事：① 缺省不下发 ⇒ 历史 URL/键逐字节不变；② 显式下发时
    `_poll_result` 的 qparams 也得带上（漏传 = 提交键 ≠ 轮询键，async 必 404）。
    """
    keys: list[str] = []

    def _spec(alpha: float | None) -> task.FetchTaskSpec:
        return task.FetchTaskSpec(
            url="http://node:1",
            auth_key="k",
            iter_id="it1",
            wver="w",
            stage=2000,
            seed=7,
            max_ticks=100,
            difficulty="hard",
            timeout=1.0,
            mode="eval-gate",
            kind="eval",
            option_wver="0123456789abcdefXYZ",
            option_kind="option",
            option_alpha=alpha,
            on_key=keys.append,
        )

    plain = task.task_params(_spec(None))
    assert "optionAlpha" not in plain
    assert task.task_params(_spec(0.25))["optionAlpha"] == "0.25"
    # 1.0 走 `:g` 格式 ⇒ "1"，与 TS 侧 String(1) 同形（键要逐字节一致）。
    assert task.task_params(_spec(1.0))["optionAlpha"] == "1"
    # 键尾：α 段排在 ow 之后；缺省那次不带 `:oa`（旧键逐字节不变）。
    assert keys == [
        "it1:eval-gate:eval:2000:7:ow0123456789abcdef",
        "it1:eval-gate:eval:2000:7:ow0123456789abcdef:oa0.25",
        "it1:eval-gate:eval:2000:7:ow0123456789abcdef:oa1",
    ]
