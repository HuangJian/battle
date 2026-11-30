from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

from tools import bootstrap

HEADER = (
    "[bootstrap] 平台      : Linux x86_64 (python 3.12.0)\n"
    "[bootstrap] 加速器    : none — no accelerator detected\n"
    "[bootstrap] torch 变体: cpu  (显式指定)\n"
)
READY = (
    "[bootstrap] 环境就绪。训练： 常驻 → 控制台（bun run dashboard → 组件卡 TrainingLoop 启动），"
    "无头 → bun dashboard/src/launch/cli.ts --script trainer/run_rl_cluster.py；"
    "一次性腿 → --script trainer/run_rl.py --smoke\n"
)


def _prepare_main(monkeypatch: pytest.MonkeyPatch, root: Path, *extra: str) -> Path:
    vpy = root / ".venv" / "bin" / "python"
    monkeypatch.setattr(bootstrap, "HERE", root)
    monkeypatch.setattr(bootstrap, "venv_python", lambda _system: vpy)
    monkeypatch.setattr(
        bootstrap,
        "detect_gpu",
        lambda _system: {
            "backend": "none",
            "cuda_runtime": None,
            "detail": "no accelerator detected",
        },
    )
    monkeypatch.setattr(bootstrap, "cache_cross_fs_warning", lambda: None)
    monkeypatch.setattr(bootstrap.platform, "system", lambda: "Linux")
    monkeypatch.setattr(bootstrap.platform, "machine", lambda: "x86_64")
    monkeypatch.setattr(bootstrap.platform, "python_version", lambda: "3.12.0")
    monkeypatch.setattr(sys, "argv", ["bootstrap.py", "--variant", "cpu", *extra])
    return vpy


def _make_venv(vpy: Path) -> None:
    vpy.parent.mkdir(parents=True)
    vpy.write_text("", encoding="utf-8")


def _probe(torch: str = "2.7.1+cpu") -> dict[str, object]:
    return {"torch": torch, "device": "cpu", "device_error": None}


def test_check_missing_environment(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    vpy = _prepare_main(monkeypatch, tmp_path, "--check")

    assert bootstrap.main() == 1

    captured = capsys.readouterr()
    assert captured.out == (
        HEADER
        + f"[bootstrap] 环境未就绪：{vpy} 不存在。运行 `python nn-training/tools/bootstrap.py` 搭建。\n"
    )
    assert captured.err == ""


def test_check_ready_environment(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    vpy = _prepare_main(monkeypatch, tmp_path, "--check")
    _make_venv(vpy)
    monkeypatch.setattr(bootstrap, "post_check", lambda _vpy: _probe())

    assert bootstrap.main() == 0

    expected = HEADER + ("[bootstrap] 已装 torch : 2.7.1+cpu\n[bootstrap] 可用设备   : cpu\n")
    expected += (
        "[bootstrap] "
        + json.dumps(
            {
                "gpu": {
                    "backend": "none",
                    "cuda_runtime": None,
                    "detail": "no accelerator detected",
                },
                "variant": "cpu",
                "probe": _probe(),
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n"
    )
    captured = capsys.readouterr()
    assert captured.out == expected
    assert captured.err == ""


def test_missing_uv_returns_three_without_installing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _prepare_main(monkeypatch, tmp_path, "--no-install-uv")
    monkeypatch.setattr(bootstrap, "find_uv", lambda: None)

    assert bootstrap.main() == 3

    captured = capsys.readouterr()
    assert captured.out == HEADER + (
        "\n[bootstrap] 缺少 uv，且未自动安装成功。请手动执行：\n"
        "  Windows : pwsh -ExecutionPolicy ByPass -c "
        '"irm https://astral.sh/uv/install.ps1 | iex"\n'
        "  Unix    : curl -LsSf https://astral.sh/uv/install.sh | sh\n"
        "装好后重跑 `python nn-training/tools/bootstrap.py`（或加 --no-install-uv 跳过自动安装）。\n"
    )
    assert captured.err == ""


def test_sync_failure_returns_four(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _prepare_main(monkeypatch, tmp_path)
    monkeypatch.setattr(bootstrap, "find_uv", lambda: "/tools/uv")
    monkeypatch.setattr(bootstrap, "run", lambda *_args, **_kwargs: (7, "", "bad index"))

    assert bootstrap.main() == 4

    captured = capsys.readouterr()
    assert captured.out == HEADER + (
        "[bootstrap] 执行: /tools/uv sync\n"
        "bad index\n"
        "[bootstrap] uv sync 失败（rc=7）。若报 index 解析错误，检查网络能否访问 "
        "download.pytorch.org，或用 --variant cpu 强制 CPU 变体。\n"
    )
    assert captured.err == ""


def test_missing_python_after_sync_returns_five(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    vpy = _prepare_main(monkeypatch, tmp_path)
    monkeypatch.setattr(bootstrap, "find_uv", lambda: "/tools/uv")
    monkeypatch.setattr(bootstrap, "run", lambda *_args, **_kwargs: (0, "", ""))
    monkeypatch.setattr(bootstrap, "post_check", lambda _vpy: _probe())

    assert bootstrap.main() == 5

    captured = capsys.readouterr()
    assert captured.out == HEADER + (
        "[bootstrap] 执行: /tools/uv sync\n"
        "[bootstrap] uv sync 完成，用时 0.0s\n"
        f"[bootstrap] ERROR: 同步后仍找不到 {vpy}\n"
    )
    assert captured.err == ""


def test_install_success_writes_machine_profile(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    vpy = _prepare_main(monkeypatch, tmp_path)
    _make_venv(vpy)
    monkeypatch.setattr(bootstrap, "find_uv", lambda: "/tools/uv")
    times = iter((10.0, 12.0))

    class Clock:
        @staticmethod
        def time() -> float:
            return next(times)

        @staticmethod
        def strftime(_fmt: str) -> str:
            return "2026-11-30T01:00:00"

    monkeypatch.setattr(bootstrap, "time", Clock)
    calls: list[list[str]] = []

    def run(cmd: list[str], **_kwargs: object) -> tuple[int, str, str]:
        calls.append(list(cmd))
        return 0, "sync ok", ""

    monkeypatch.setattr(bootstrap, "run", run)
    monkeypatch.setattr(bootstrap, "post_check", lambda _vpy: _probe())

    assert bootstrap.main() == 0

    assert calls == [["/tools/uv", "sync"]]
    profile_path = tmp_path / ".venv" / "machine-profile.json"
    assert json.loads(profile_path.read_text(encoding="utf-8")) == {
        "generated_at": "2026-11-30T01:00:00",
        "system": "Linux",
        "machine": "x86_64",
        "python": "3.12.0",
        "gpu": {
            "backend": "none",
            "cuda_runtime": None,
            "detail": "no accelerator detected",
        },
        "variant": "cpu",
        "variant_reason": "显式指定",
        "uv": "/tools/uv",
        "probe": _probe(),
    }
    captured = capsys.readouterr()
    assert (
        captured.out
        == HEADER
        + (
            "[bootstrap] 执行: /tools/uv sync\n"
            "sync ok\n"
            "[bootstrap] uv sync 完成，用时 2.0s\n"
            "[bootstrap] torch     : 2.7.1+cpu\n"
            "[bootstrap] 可用设备  : cpu\n"
            f"[bootstrap] 机器档案  : {profile_path}\n"
        )
        + READY
    )
    assert captured.err == ""


def test_broken_torch_reinstalls_then_rebuilds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    vpy = _prepare_main(monkeypatch, tmp_path)
    _make_venv(vpy)
    monkeypatch.setattr(bootstrap, "find_uv", lambda: "/tools/uv")
    times = iter((10.0, 12.0))

    class Clock:
        @staticmethod
        def time() -> float:
            return next(times)

        @staticmethod
        def strftime(_fmt: str) -> str:
            return "2026-11-30T01:00:00"

    monkeypatch.setattr(bootstrap, "time", Clock)
    calls: list[list[str]] = []

    def run(cmd: list[str], **_kwargs: object) -> tuple[int, str, str]:
        calls.append(list(cmd))
        return 0, "", ""

    monkeypatch.setattr(bootstrap, "run", run)
    results = iter(
        (
            {"torch": None, "device": None, "device_error": "import failed"},
            {"torch": None, "device": None, "device_error": "import failed"},
            _probe(),
        )
    )
    monkeypatch.setattr(bootstrap, "post_check", lambda _vpy: next(results))

    assert bootstrap.main() == 0

    assert calls == [
        ["/tools/uv", "sync"],
        ["/tools/uv", "sync", "--reinstall-package", "torch"],
        ["/tools/uv", "sync"],
    ]
    captured = capsys.readouterr()
    assert (
        captured.out
        == HEADER
        + (
            "[bootstrap] 执行: /tools/uv sync\n"
            "[bootstrap] uv sync 完成，用时 2.0s\n"
            "[bootstrap] 自检失败: import failed\n"
            "[bootstrap] 多半是上次安装被中断留下的半截 torch —— 先强制重装该包…\n"
            "[bootstrap] 重装无效 —— 整个 venv 重建…\n"
            "[bootstrap] torch     : 2.7.1+cpu\n"
            "[bootstrap] 可用设备  : cpu\n"
            f"[bootstrap] 机器档案  : {tmp_path / '.venv' / 'machine-profile.json'}\n"
        )
        + READY
    )
    assert captured.err == ""
