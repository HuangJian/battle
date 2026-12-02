"""test_epoch_mult —— 云机（pull/push notebook）的训练侧放大：PPO 每轮更新遍数 × N。

## 为什么只放大 epochs（用户口径 2026-10-26）

离线盘已有 `CFG.sample_mult`（采样量）+ `CFG.epoch_mult`（更新遍数）两个旋钮；云机
notebook 这一轮**只要 `epoch_mult`**：高配机上「同一份 rollout 多重训几遍」不改采样量、
不改评估语料、不改关卡/命数 ⇒ 与教师/课程口径都不打架，指标仍可比。`sample_mult`
故意不接（用户明确否掉）：它改的是训练语料本身，和 hub 的对账/可复现性纠缠更深。

## 本文件钉住什么

1. 语义（纯函数 `effective_epochs`）：`ceil(epochs × N)`、最少 1；**1.0 = 原样**；
   `epochs <= 0` 不放大（不许凭空造出训练量）；
2. 取值校验（`epoch_mult_of`）：有限正数，坏值**开跑前**拒绝（不静默当 1.0）；
3. 两条起点都真的把 `--epoch-mult` 交给子进程：pull 的 `worker_restart_argv`（监督器
   重启也带）与 push 的 `spawn_full_worker_server`；**缺省时 argv 逐字不变**（旧部署
   不受影响——这是非目标守卫）。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from common.log_bundle import LogBundle
from common.protocol import ProtocolError
from remote import notebook_runtime as nbr
from remote import push_bootstrap as pb
from remote.train_common import course_prep, effective_epochs, job_epoch_mult
from remote.worker import epoch_mult_of
from worker.config import load_course
from worker.config_file import EPOCH_MULT_CHOICES, epoch_mult_from_rl

# ------------------------------------------------------------------ 语义


def test_default_mult_keeps_the_manifest_epochs() -> None:
    """1.0 = 课程/manifest 原样（老路径逐字不变）。"""
    assert effective_epochs(4, 1.0) == 4
    assert effective_epochs(0, 1.0) == 0


def test_mult_scales_epochs_and_rounds_up() -> None:
    """离线盘同一条口径：向上取整（1.5 × 3 = 4.5 ⇒ 5），不四舍五入。"""
    assert effective_epochs(4, 2.0) == 8
    assert effective_epochs(3, 1.5) == 5
    assert effective_epochs(3, 1.1) == 4


def test_mult_never_produces_zero_epochs() -> None:
    """小于 1 的倍数（0.5）最少仍跑 1 遍；但 epochs=0 仍是 0（非 PPO 腿不造训练量）。"""
    assert effective_epochs(3, 0.5) == 2  # ceil(1.5)
    assert effective_epochs(1, 0.5) == 1  # ceil(0.5) = 1
    assert effective_epochs(0, 3.0) == 0


# ------------------------------------------------------------------ 取值校验


def test_epoch_mult_accepts_positive_numbers_and_numeric_strings() -> None:
    assert epoch_mult_of(1) == 1.0
    assert epoch_mult_of(2.5) == 2.5
    assert epoch_mult_of("1.5") == 1.5


# ------------------------------------- 控制台全局档（2026-12-02，rl.epoch_mult_mode）


def test_global_epoch_mult_whitelist_and_auto_default() -> None:
    """读面：缺省/脏值 = auto（None）；只有面板挡位生效。

    `1` 是合法挡位（= 压成 1 遍），**不等于** auto（auto = 听 notebook 的 CFG.epoch_mult）。
    """
    assert epoch_mult_from_rl({}) is None
    assert epoch_mult_from_rl({"epoch_mult_mode": 2}) == 2.0
    assert epoch_mult_from_rl({"epoch_mult_mode": "2.5"}) == 2.5
    assert epoch_mult_from_rl({"epoch_mult_mode": 1}) == 1.0
    assert epoch_mult_from_rl({"epoch_mult_mode": "auto"}) is None
    # 面板外的值（手改 1.7 / 负值 / 非 dict）一律 auto：不猜一个不在挡位上的倍数。
    assert epoch_mult_from_rl({"epoch_mult_mode": 1.7}) is None
    assert epoch_mult_from_rl({"epoch_mult_mode": -1}) is None
    assert epoch_mult_from_rl(3) is None
    assert 0.5 in EPOCH_MULT_CHOICES and 10.0 in EPOCH_MULT_CHOICES


def test_job_epoch_mult_overrides_the_notebook_knob() -> None:
    """生效面：manifest 的 `epoch_mult`（全局档）**替换** notebook 的 `--epoch-mult`。

    不是相乘：notebook 2x + 全局 0.5x 必须是 0.5x（否则「覆盖」成了「叠加」）。
    """
    assert job_epoch_mult({}, 2.0) == 2.0  # auto：沿用 notebook
    assert job_epoch_mult({"epoch_mult": 0.5}, 2.0) == 0.5
    assert job_epoch_mult({"epoch_mult": "1.5"}, 3.0) == 1.5
    assert job_epoch_mult({"epoch_mult": ""}, 2.0) == 2.0  # 空串 = 未声明（旧包形状）
    # 与 effective_epochs 同一条口径（向上取整、最少 1）：
    assert effective_epochs(4, job_epoch_mult({"epoch_mult": 0.5}, 9.0)) == 2
    assert effective_epochs(3, job_epoch_mult({"epoch_mult": 1.5}, 1.0)) == 5


@pytest.mark.parametrize("bad", [0, -1, -0.5, "abc", float("nan"), float("inf")])
def test_job_epoch_mult_rejects_bad_manifest_values(bad: object) -> None:
    """坏值响亮拒收：静默当 1.0 = 操作员以为放大了、实际没放大。"""
    with pytest.raises(ProtocolError):
        job_epoch_mult({"epoch_mult": bad}, 1.0)


def test_course_prep_consumes_the_manifest_multiplier(tmp_path: Path) -> None:
    """集成点：两条训练核共用的 `course_prep` 才是遍数的唯一消费处。

    auto ⇒ notebook 的 knob；manifest 带 `epoch_mult` ⇒ 它说了算（替换，不相乘）。
    worker 日志同时报出**全局配置 / notebook 配置 / 谁起效**（2026-12-02 用户口径）。
    """
    src = tmp_path / "src.jsonc"
    src.write_text(
        '{"version": 5, "name": "epoch-mult-probe", "mode": "intent", "level": "classic35"}',
        encoding="utf-8",
    )
    course = load_course(str(src))
    base = {
        "course": src.read_text(encoding="utf-8"),
        "formula_hash": course.reward_spec().identity(),
        "it": 1,
        "metrics_version": 1,
        "gamma": 0.995,
        "lam": 0.95,
        "mode": "intent",
        "epochs": 3,
    }
    # auto：听 notebook 的 2x，共 6 遍；日志点明「全局 auto」
    prep = LogBundle(lambda _m: None)
    assert course_prep(dict(base), tmp_path, 2.0, prep)[1] == 6
    assert "全局 auto；notebook 2x 生效" in prep.text(), prep.text()

    # 全局 0.5x：ceil(3 × 0.5) = 2（若与 notebook 2x 相乘会是 3 ⇒ 这条抓得到）；
    # 日志必须同时出现两个配置值与赢家。
    prep2 = LogBundle(lambda _m: None)
    assert course_prep({**base, "epoch_mult": 0.5}, tmp_path, 2.0, prep2)[1] == 2
    text = prep2.text()
    assert "全局 0.5x 压过 notebook 2x" in text, text
    assert "PPO epochs ×0.5 ⇒ 2" in text, text

    # 全局 1x 也是**显式覆盖**（把 notebook 的 2x 压成 1 遍），日志不能说成「没配置」
    prep3 = LogBundle(lambda _m: None)
    assert course_prep({**base, "epoch_mult": 1}, tmp_path, 2.0, prep3)[1] == 3
    assert "全局 1x 压过 notebook 2x" in prep3.text(), prep3.text()

    # 两边都缺省（auto + 1x）**也打**：只有缺省时也打，「配置没送到 worker」才能与
    # 「这一行没印」区分开（2026-12-02 用户口径）。
    prep4 = LogBundle(lambda _m: None)
    assert course_prep(dict(base), tmp_path, 1.0, prep4)[1] == 3
    assert "全局 auto；notebook 1x 生效" in prep4.text(), prep4.text()
    assert "PPO epochs ×1 ⇒ 3" in prep4.text(), prep4.text()

    # 非 PPO 轮（epochs=0）不制造不存在的训练量 ⇒ 也不打这行
    prep5 = LogBundle(lambda _m: None)
    assert course_prep({**base, "epochs": 0}, tmp_path, 1.0, prep5)[1] == 0
    assert "训练放大" not in prep5.text(), prep5.text()

    # 离线腿：notebook 的倍数已由 `remote/plan_run` 并入 `epochs`（本 job 旋钮 = 1x），
    # 日志不能谎报「notebook 1x」——要指出原值去了哪里。
    prep6 = LogBundle(lambda _m: None)
    assert (
        course_prep({**base, "epochs": 8, "epoch_mult_applied": 2.0}, tmp_path, 1.0, prep6)[1] == 8
    )
    assert "全局 auto；notebook 2x 已并入 manifest" in prep6.text(), prep6.text()


@pytest.mark.parametrize("bad", [0, -1, -0.5, float("nan"), float("inf"), "abc", "", None, True])
def test_epoch_mult_rejects_bad_values(bad: object) -> None:
    """坏值必须**响亮拒绝**：静默当 1.0 = 操作员以为放大了、实际没放大。"""
    with pytest.raises(ValueError):
        epoch_mult_of(bad)


# ------------------------------------------------------------------ argv：pull 腿


def _pull_cfg(**over: Any) -> dict[str, Any]:
    cfg: dict[str, Any] = {
        "hub_url": "http://hub.invalid",
        "device_resolved": "cpu",
        "poll_interval_sec": 5,
    }
    cfg.update(over)
    return cfg


def test_pull_restart_argv_carries_epoch_mult_only_when_configured(tmp_path: Path) -> None:
    """监督器重启也要带同一个倍数（首启与重启同 argv）；缺省时逐字旧形状。"""
    kw: dict[str, Any] = dict(work_dir=tmp_path / "work", token_file=tmp_path / "token", max_idle=3600)
    plain = nbr.worker_restart_argv(_pull_cfg(), **kw)
    assert plain.count("--epoch-mult") == 0

    scaled = nbr.worker_restart_argv(_pull_cfg(epoch_mult=2.0), **kw)
    assert scaled[scaled.index("--epoch-mult") + 1] == "2"

    frac = nbr.worker_restart_argv(_pull_cfg(epoch_mult="1.5"), **kw)
    assert frac[frac.index("--epoch-mult") + 1] == "1.5"

    with pytest.raises(ValueError):
        nbr.worker_restart_argv(_pull_cfg(epoch_mult=0), **kw)


# ------------------------------------------------------------------ argv：push 腿


def test_push_spawn_carries_epoch_mult_only_when_configured(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """push 的完整 worker_server 从 spawn 起就带着倍数（不在 job 里二次配置）。"""
    seen: list[list[str]] = []

    class _Proc:
        pid = 4242

    def fake_popen(argv: list[str], **_kw: Any) -> _Proc:
        seen.append(list(argv))
        return _Proc()

    monkeypatch.setattr(pb.subprocess, "Popen", fake_popen)
    kw: dict[str, Any] = dict(
        port=1234,
        token="tok",
        work_dir=tmp_path,
        device="cpu",
        code_dir=tmp_path,
        log_path=tmp_path / "serve.log",
    )
    pb.spawn_full_worker_server(pb.ServeBootSpec(**kw, epoch_mult=2.0))
    assert seen[-1][seen[-1].index("--epoch-mult") + 1] == "2"

    pb.spawn_full_worker_server(pb.ServeBootSpec(**kw))
    assert seen[-1].count("--epoch-mult") == 0
