from __future__ import annotations

import json
import sys
from pathlib import Path
from types import ModuleType
from typing import Any, TypedDict, cast

import pytest

pytest.importorskip("torch")

from tests.tools.probe_loader import load_probe


def _set(monkeypatch, target, **over) -> None:
    """按名批量换模块属性（P0-8 第一百二十八刀）。

    本文件的 patch 面是探针模块 T 的模型 / torch 后端，全是公开位。
    """
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


T = cast(ModuleType, load_probe("tpu-probe"))

_Call = tuple[tuple[int, ...], tuple[int, ...], int, str, str, int, int, int]


class _Reports(TypedDict):
    default: str
    quick: str
    verdicts: dict[str, str]
    engine: str


class _Param:
    def __init__(self) -> None:
        self.frozen = False

    def numel(self) -> int:
        return 123456

    def requires_grad_(self, value: bool) -> None:
        self.frozen = not value


class _Model:
    def __init__(self) -> None:
        self.param = _Param()

    def parameters(self) -> list[_Param]:
        return [self.param]

    def eval(self) -> _Model:
        return self


class _Backend:
    def __init__(self, kind: str) -> None:
        self.kind = kind
        self.device = kind

    def wrap(self, model: _Model) -> _Model:
        return model

    def to(self, model: _Model) -> _Model:
        return model


def _reports() -> _Reports:
    return cast(
        _Reports,
        json.loads(Path(__file__).with_name("tpu_probe_reports.json").read_text(encoding="utf-8")),
    )


def _patch_probe(
    monkeypatch: pytest.MonkeyPatch,
    *,
    gpu_names: list[str] | None = None,
    batched_seconds: float | None = None,
) -> tuple[list[_Call], list[tuple[str, object]]]:
    calls: list[_Call] = []
    events: list[tuple[str, object]] = []
    serial = 0

    def make_chunk(size: int, _rng: object) -> dict[str, int]:
        nonlocal serial
        serial += 1
        return {"size": size, "serial": serial}

    def bench(case: Any) -> tuple[float, int]:
        chunks = cast(list[dict[str, int]], case.chunks)
        epochs = cast(int, case.epochs)
        sync = cast(str, case.sync_mode)
        ref = (
            "model"
            if case.ref_model is not None
            else "cache"
            if case.ref_cache is not None
            else "none"
        )
        calls.append(
            (
                tuple(row["size"] for row in chunks),
                tuple(row["serial"] for row in chunks),
                epochs,
                sync,
                ref,
                case.warmup,
                case.repeat,
                case.seed,
            )
        )
        events.append(("bench", sync))
        if ref == "model":
            seconds = 0.003
        elif ref == "cache":
            seconds = 0.0012
        elif sync == "none":
            seconds = 0.001
        elif sync == "per-item":
            seconds = 0.002
        else:
            seconds = (
                batched_seconds
                if batched_seconds is not None
                else chunks[-1]["size"] / 1_000_000
                if chunks[-1]["size"] != 512
                else 0.0015
            )
        return seconds, len(chunks) * epochs

    _set(monkeypatch, T, Backend=_Backend)
    _set(monkeypatch, T, PPOStudent=_Model)
    _set(monkeypatch, T, make_chunk=make_chunk)
    _set(monkeypatch, T, bench_case=bench)
    _set(monkeypatch, T, prepare=lambda bk, chunks: chunks)
    _set(monkeypatch, T, build_ref_cache=lambda bk, ref, chunks, mark=True: list(chunks))
    _set(monkeypatch, T.torch, manual_seed=lambda seed: events.append(("seed", seed)))
    _set(monkeypatch, T.torch.cuda, is_available=lambda: gpu_names is not None)
    _set(monkeypatch, T.torch.cuda, device_count=lambda: len(gpu_names or []))
    _set(
        monkeypatch,
        T.torch.cuda,
        get_device_name=lambda index: (gpu_names or ["GPU"])[index],
    )
    return calls, events


def _run(monkeypatch: pytest.MonkeyPatch, argv: list[str]) -> None:
    _set(monkeypatch, sys, argv=["tpu-probe.py", *argv])
    assert T.main() is None


def test_main_default_report_and_case_order(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    calls, events = _patch_probe(monkeypatch)

    _run(monkeypatch, ["--device", "cpu"])

    captured = capsys.readouterr()
    assert captured.err == ""
    assert captured.out == _reports()["default"]
    assert len(calls) == 11
    assert [call[2] for call in calls] == [4] * 11
    assert [call[3] for call in calls] == [
        "none",
        "per-item",
        *(["batched"] * 9),
    ]
    assert [call[4] for call in calls] == [
        *(["none"] * 9),
        "model",
        "cache",
    ]
    assert [call[5:7] for call in calls] == [(1, 2)] * 3 + [(1, 1)] * 6 + [(1, 2)] * 2
    assert [call[-1] for call in calls] == [0] * 11
    assert calls[0][0] == (512,) * 37
    assert calls[3][0] == (512,) * 36 + (230,)
    assert [call[0][-1] for call in calls[3:9]] == [230, 39, 456, 365, 424, 65]
    assert calls[-2][0] == calls[0][0]
    assert calls[0][1] == tuple(range(1, 38))
    assert calls[1][1] == calls[0][1]
    assert calls[2][1] == calls[0][1]
    assert calls[3][1] == tuple(range(38, 75))
    assert calls[8][1] == tuple(range(223, 260))
    assert events == [
        ("bench", "none"),
        ("bench", "per-item"),
        *([("bench", "batched")] * 7),
        ("seed", 0),
        *([("bench", "batched")] * 2),
    ]


def test_main_quick_skips_optional_phases(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    calls, _events = _patch_probe(monkeypatch)

    _run(
        monkeypatch,
        [
            "--device",
            "cpu",
            "--quick",
            "--chunks",
            "99",
            "--epochs",
            "88",
            "--warmup",
            "3",
            "--repeat",
            "5",
            "--skip-shapes",
            "--skip-ref",
            "--skip-sync-tax",
        ],
    )

    captured = capsys.readouterr()
    assert captured.err == ""
    assert captured.out == _reports()["quick"]
    assert len(calls) == 2
    assert all(call[0] == (512,) * 4 and call[2] == 1 for call in calls)
    assert all(call[5:7] == (3, 5) for call in calls)


def test_main_multi_gpu_warning_preserves_device_choice(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    calls, _events = _patch_probe(monkeypatch, gpu_names=["GPU A", "GPU B"])

    _run(
        monkeypatch,
        ["--device", "cuda", "--quick", "--skip-shapes", "--skip-ref", "--skip-sync-tax"],
    )

    captured = capsys.readouterr()
    expected = _reports()["quick"].replace(
        "device=cpu -> cpu\nchunks=4 x epochs=1 = 4 steps\n",
        "device=cuda -> cuda\nchunks=4 x epochs=1 = 4 steps\n可见 GPU: 2 张 [GPU A, GPU B]\n"
        "  ⚠ 你有多张卡但用了 --device cuda（只用第 0 张）。想跨卡跑用 --device cuda-dp。\n",
        1,
    )
    assert captured.err == ""
    assert captured.out == expected
    assert len(calls) == 2


@pytest.mark.parametrize(
    ("flag", "count", "has_ref"),
    [("--skip-shapes", 5, True), ("--skip-ref", 9, False)],
)
def test_main_optional_phases_skip_independently(
    monkeypatch: pytest.MonkeyPatch,
    flag: str,
    count: int,
    has_ref: bool,
) -> None:
    calls, _events = _patch_probe(monkeypatch)

    _run(monkeypatch, ["--device", "cpu", "--quick", flag])

    assert len(calls) == count
    assert [call[3] for call in calls[:2]] == ["none", "per-item"]
    assert all(call[3] == "batched" for call in calls[2:])
    assert [call[4] for call in calls[-2:]] == (["model", "cache"] if has_ref else ["none"] * 2)
    if not has_ref:
        assert all(call[4] == "none" for call in calls)


@pytest.mark.parametrize(("seconds", "verdict"), [(1.0, "middle"), (5.0, "slow")])
def test_main_cpu_verdict_branches(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    seconds: float,
    verdict: str,
) -> None:
    _patch_probe(monkeypatch, batched_seconds=seconds)

    _run(
        monkeypatch,
        ["--device", "cpu", "--quick", "--skip-shapes", "--skip-ref", "--skip-sync-tax"],
    )

    captured = capsys.readouterr()
    expected = _reports()["verdicts"][verdict].splitlines()
    assert captured.err == ""
    assert captured.out.splitlines()[-len(expected) :] == expected


def test_main_multi_gpu_dataparallel_banner(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    calls, _events = _patch_probe(monkeypatch, gpu_names=["GPU A", "GPU B"])

    _run(
        monkeypatch,
        ["--device", "cuda-dp", "--quick", "--skip-shapes", "--skip-ref", "--skip-sync-tax"],
    )

    captured = capsys.readouterr()
    expected = _reports()["quick"].replace(
        "device=cpu -> cpu\nchunks=4 x epochs=1 = 4 steps\n",
        "device=cuda-dp -> cuda-dp\nchunks=4 x epochs=1 = 4 steps\n"
        "可见 GPU: 2 张 [GPU A, GPU B]  -> DataParallel 生效\n",
        1,
    )
    assert captured.err == ""
    assert captured.out == expected
    assert len(calls) == 2


def test_main_engine_mode_returns_before_standard_phases(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    calls, events = _patch_probe(monkeypatch, batched_seconds=1.0)
    _set(monkeypatch, T.torch.optim, Adam=lambda model, lr: object())
    _set(
        monkeypatch,
        T,
        run_engine_steps=lambda spec: (0.004, len(spec.dev_chunks) * spec.epochs, [2.0, 4.0]),
    )

    _run(monkeypatch, ["--device", "cpu", "--quick", "--engine", "--skip-e0", "--tail", "0"])

    captured = capsys.readouterr()
    assert captured.err == ""
    assert captured.out == _reports()["engine"]
    assert len(calls) == 1
    assert calls[0][2:] == (1, "batched", "none", 1, 1, 0)
    assert events == [("seed", 0), ("bench", "batched")]
