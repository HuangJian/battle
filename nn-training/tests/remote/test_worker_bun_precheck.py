"""worker 的「缺 bun ⇒ 零下载拒单」能力自检（plan/train-mode-hot-switch.plan.md §3 / L3.2）。

守的是**设计决定**，不是实现细节：

  ① `kind=iter` ∧ 节点没 bun ⇒ 抛 `ProtocolError` **且一个字节都不下**（`kind=run`
     在更前面就被拒了：那条腿已退役，见 `tests/trainer/test_offline_leg_retired.py`）
     （payload / code.zip / ts_code.zip 三件都在自检之后才取；户报障现场是真机
     3.42MB / 12.1s 全白传之后才发现没 bun）；
  ② `echo=True` 豁免：echo 走「只验传输链」，整个跳过 rollout（`worker.py` 的 kind 分叉），
     不该要求 bun；
  ③ `kind=ppo` 豁免：只有「节点自己跑 rollout」才需要 bun（F4）；
  ④ **位置判据**：结果复用块（`_result.json`）在自检**之前** —— 已算完、只差重传的 job
     不该因为节点上 bun 没了而被拒（纯重传不需要 bun）。

判据都是可观察行为（下没下、抛什么），不看源码行号。
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest

from common.protocol import ProtocolError, normalize_manifest

#: 物料落地的**实际调用点**在 `remote/download.py`（S4 第七刀/第十二刀）：`worker` 里那个
#: `download_payload` 只是转发名 ⇒ patch `worker.download_payload` 是**静默空操作**
#: （真 HTTP 打到 `http://hub`，报 502 退避重试，用例变红在面外）。
from remote import download as DL
from remote import job_shell as SHELL
from remote import worker


# P0-8 第一百四十七刀：全文件唯一一处 `monkeypatch.setattr`。目标都是公开注入点
# （`shutil.which`、`DL.download_payload`、`SHELL.validate_result`）。
def _set(monkeypatch, target, **over):
    """给一个模块装一组覆盖（本文件唯一一处 `monkeypatch.setattr`）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


JID = "j" * 16


class _DownloadedError(Exception):
    """下载哨兵：**证明**流程走到了取 payload 那一步（= 没被自检拦下）。"""


def _manifest(kind: str) -> dict:
    """最小合法 manifest（`tests/remote/test_run_loop.py::_manifest` 同形状；按 kind 增删可选键）。"""
    raw: dict = {
        "proto": 1,
        "kind": kind,
        "runId": "run-buncheck",
        "it": 1,
        "job_id": JID,
        "commit": "c" * 40,
        "code_sha256": "z" * 64,
        "course": "// course jsonc\n{}",
        "course_fp": "f" * 64,
        "reward_formula": "score",
        "formula_hash": "h" * 40,
        "metrics_version": 1,
        "gamma": 0.995,
        "lam": 0.95,
        "mode": "per-tick",
        "seed": "s" * 64,
        "epochs": 1,
        "mb": 8,
        "lr": 3e-4,
        "init_weights_fp": "w" * 64,
        "data_fp": "d" * 64,
        "payload_sha256": "p" * 64,
    }
    if kind in ("iter", "run"):  # kind=run 的 manifest 由 test_offline_leg_retired 复用
        raw["ts_code_sha256"] = "t" * 64
        raw["rollout"] = {
            # 一局的完整命令（argv 校验：白名单脚本 + --stages/--seeds 各一次 + --out/--weights 相对路径）
            "argv": [
                [
                    "tools/sim/export-rl-rollout.ts",
                    "--out",
                    "w0",
                    "--weights",
                    "w0/weights.json",
                    "--stages",
                    "3",
                    "--seeds",
                    "11",
                ]
            ],
            "wver": "w" * 64,
            "workers": 1,
            "game_timeout_sec": 0.0,
            "bun": "bun",
        }
    if kind == "run":
        raw["plan_sha256"] = "q" * 64
    return normalize_manifest(raw)


def _job(kind: str) -> dict:
    return {"job_id": JID, "manifest": _manifest(kind)}


@pytest.fixture()
def no_bun(monkeypatch: pytest.MonkeyPatch) -> None:
    """节点上没有 bun（`resolve_bun` 的 `shutil.which` 查不到）。"""
    _set(monkeypatch, shutil, which=lambda _name: None)


@pytest.fixture()
def downloads(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """把下载拦成哨兵：返回「被调用过的 jid 列表」，调用即抛 `_DownloadedError`。"""
    seen: list[str] = []

    def _spy(_base: str, _token: str, jid: str, **_kw: object) -> bytes:
        seen.append(jid)
        raise _DownloadedError(f"不该下载：{jid}")

    _set(monkeypatch, DL, download_payload=_spy)  # 见文件头 DL 的说明（调用点在 download）
    return seen


@pytest.mark.parametrize("kind", ["iter"])
def test_missing_bun_rejects_before_any_download(
    tmp_path: Path, no_bun: None, downloads: list[str], kind: str
) -> None:
    """① 没 bun ⇒ ProtocolError（确定性拒绝链的那条）+ 零字节下载。"""
    with pytest.raises(ProtocolError, match="找不到"):
        worker.run_job(
            worker.RunJobSpec(
                base_url="http://hub",
                token="tok",
                job=_job(kind),
                work_dir=tmp_path,
            )
        )
    assert downloads == []


def test_echo_is_exempt_from_the_bun_check(
    tmp_path: Path, no_bun: None, downloads: list[str]
) -> None:
    """② echo 只验传输链（不跑 rollout）⇒ 没 bun 也照常往下走。"""
    with pytest.raises(_DownloadedError):
        worker.run_job(
            worker.RunJobSpec(
                base_url="http://hub",
                token="tok",
                job=_job("iter"),
                work_dir=tmp_path,
                echo=True,
            )
        )
    assert downloads == [JID]


def test_ppo_is_exempt_from_the_bun_check(
    tmp_path: Path, no_bun: None, downloads: list[str]
) -> None:
    """③ kind=ppo（本机采样 + 云机只算 PPO）不需要 bun。"""
    with pytest.raises(_DownloadedError):
        worker.run_job(
            worker.RunJobSpec(
                base_url="http://hub",
                token="tok",
                job=_job("ppo"),
                work_dir=tmp_path,
            )
        )
    assert downloads == [JID]


def test_bun_present_does_not_block_the_flow(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, downloads: list[str]
) -> None:
    """正向对照：bun 在 ⇒ 自检放行（不是拦路虎）。"""
    _set(monkeypatch, shutil, which=lambda _name: "/usr/local/bin/bun")
    with pytest.raises(_DownloadedError):
        worker.run_job(
            worker.RunJobSpec(
                base_url="http://hub",
                token="tok",
                job=_job("iter"),
                work_dir=tmp_path,
            )
        )
    assert downloads == [JID]


def test_cached_result_is_reused_even_without_bun(
    tmp_path: Path, no_bun: None, downloads: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    """④ 复用块在自检之前：上次算完、只差重传的 job 不该被「缺 bun」拒掉（用 `iter` 验序）。

    `validate_result` 在这里被打桩成通过 —— 本用例钉的是**顺序**（复用优先于能力自检），
    不是结果体的字段校验（那由 `test_remote_ppo` 一族覆盖）。
    """
    # 2026-11-18（长函数第三十五刀）：复用块搬进 `remote.job_shell.precheck_job`
    # ⇒ 拦截点随之搬到该模块（patch `worker.validate_result` 自本刀起是空操作）。
    _set(monkeypatch, SHELL, validate_result=lambda *_a, **_k: None)
    cached = {"job_id": JID, "kind": "iter", "echo": False}
    job_dir = tmp_path / JID
    job_dir.mkdir(parents=True)
    (job_dir / "_result.json").write_text(json.dumps(cached), encoding="utf-8")
    assert worker.run_job(
        worker.RunJobSpec(
            base_url="http://hub",
            token="tok",
            job=_job("iter"),
            work_dir=tmp_path,
        )
    ) == cached
    assert downloads == []


# ── 结果复用块的**吞掉面**：缓存坏 ≠ 校验器坏了 ──
#
# `_result.json` 复用块原先 `except Exception: pass`：把「缓存坏了 ⇒ 清场重算」与
# 「`validate_result` 自己抛 TypeError」揉成同一分支。后者的现场是**静默重算一次 PPO**
# （几十分钟 + 权重与上次不同），而日志里只会看到「缓存无效」—— 真因永不出现。


def _write_cache(job_dir: Path, payload: dict | str) -> None:
    job_dir.mkdir(parents=True, exist_ok=True)
    text = payload if isinstance(payload, str) else json.dumps(payload)
    (job_dir / "_result.json").write_text(text, encoding="utf-8")


def test_a_corrupt_cache_falls_through_to_the_full_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, downloads: list[str]
) -> None:
    """缓存不是合法 JSON = 缓存坏了 ⇒ 清场走全流程（`ValueError` 这一档）。"""
    _set(monkeypatch, shutil, which=lambda _name: "/usr/local/bin/bun")
    _write_cache(tmp_path / JID, "{not json")
    with pytest.raises(_DownloadedError):
        worker.run_job(
            worker.RunJobSpec(
                base_url="http://hub",
                token="tok",
                job=_job("iter"),
                work_dir=tmp_path,
            )
        )
    assert downloads == [JID]


def test_a_validation_failure_falls_through_to_the_full_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, downloads: list[str]
) -> None:
    """跨 manifest / 字段不符是**具名**的 `ProtocolError` ⇒ 同样清场重算。"""
    _set(monkeypatch, shutil, which=lambda _name: "/usr/local/bin/bun")
    _write_cache(tmp_path / JID, {"job_id": JID})

    def _reject(*_a: object, **_k: object) -> None:
        raise ProtocolError("result 缺失字段 games")

    _set(monkeypatch, SHELL, validate_result=_reject)
    with pytest.raises(_DownloadedError):
        worker.run_job(
            worker.RunJobSpec(
                base_url="http://hub",
                token="tok",
                job=_job("iter"),
                work_dir=tmp_path,
            )
        )
    assert downloads == [JID]


def test_a_broken_validator_is_not_a_broken_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, downloads: list[str]
) -> None:
    """校验器自己的 bug（`TypeError`）必须穿出去 —— 不许被读成「缓存无效」。"""
    _set(monkeypatch, shutil, which=lambda _name: "/usr/local/bin/bun")
    _write_cache(tmp_path / JID, {"job_id": JID})

    def _wrong_arity(*_a: object, **_k: object) -> None:
        raise TypeError("validate_result() got an unexpected keyword argument")

    _set(monkeypatch, SHELL, validate_result=_wrong_arity)
    with pytest.raises(TypeError):
        worker.run_job(
            worker.RunJobSpec(
                base_url="http://hub",
                token="tok",
                job=_job("iter"),
                work_dir=tmp_path,
            )
        )
    assert downloads == [], "校验器崩了不许继续下 payload（那会把 bug 变成一次白算）"
