"""平台分支：Kaggle / Colab / 百度 AI Studio 的产物根与备份根。

2026-12-08 用户口径：aistudio 的持久盘在 `/home/aistudio/work`（`/tmp` 随容器销毁），
它必须和 Kaggle `/kaggle/working`、Colab Drive 一样进**备份**分支。
这里用注入的 `exists` 模拟各平台，不碰真实文件系统。
"""

from __future__ import annotations

from pathlib import Path

from remote.artifacts import (
    AISTUDIO_WORK,
    BACKUP_DIR_NAME,
    is_aistudio,
    resolve_artifact_dir,
    resolve_backup_root,
)


def _norm(p: object) -> str:
    return str(p).replace("\\", "/").rstrip("/")


def _exists(paths: set[str]):
    """模拟 `os.path.isdir`：两侧都按 POSIX 斜杠归一（Windows 上 Path 会出反斜杠）。"""
    wanted = {_norm(p) for p in paths}
    return lambda p: _norm(p) in wanted


def test_aistudio_detected_by_persistent_dir() -> None:
    ex = _exists({AISTUDIO_WORK})
    assert is_aistudio({}, exists=ex) is True
    assert is_aistudio({}, exists=_exists(set())) is False


def test_aistudio_detected_by_home_or_env() -> None:
    assert is_aistudio({"HOME": "/home/aistudio"}, exists=_exists(set())) is True
    assert is_aistudio({"AISTUDIO_PERSISTENT": "1"}, exists=_exists(set())) is True


def test_backup_root_on_aistudio_is_persistent_disk() -> None:
    ex = _exists({AISTUDIO_WORK})
    root = resolve_backup_root(None, run_id="abc123", work_dir="/tmp/remote-worker/abc123", env={}, exists=ex)
    assert root == Path(AISTUDIO_WORK) / "battle2-abc123" / BACKUP_DIR_NAME


def test_backup_root_precedence_env_wins_over_platform() -> None:
    ex = _exists({AISTUDIO_WORK})
    root = resolve_backup_root(
        None,
        run_id="abc123",
        work_dir="/tmp/x",
        env={"BATTLE_BACKUP_DIR": "/mnt/backup"},
        exists=ex,
    )
    assert root == Path("/mnt/backup")


def test_backup_root_explicit_wins_over_everything() -> None:
    root = resolve_backup_root("/explicit/dir", run_id="abc", work_dir="/tmp/x", env={})
    assert root == Path("/explicit/dir")


def test_backup_root_kaggle_and_colab_unchanged() -> None:
    kg = resolve_backup_root(
        None, run_id="r1", work_dir="/tmp/x", env={}, exists=_exists({"/kaggle/working"})
    )
    assert kg == Path("/kaggle/working") / "battle2-r1" / BACKUP_DIR_NAME

    colab = resolve_backup_root(
        None,
        run_id="r1",
        work_dir="/tmp/x",
        env={"COLAB_RELEASE_TAG": "x"},
        exists=_exists({"/content", "/content/drive/MyDrive"}),
    )
    assert colab == Path("/content/drive/MyDrive") / "battle2-r1" / BACKUP_DIR_NAME


def test_artifact_dir_stays_local_first_on_aistudio() -> None:
    """产物仍走本地盘（plan/offline-local-disk-first §3.2），持久盘只作备份——这里钉住顺序。"""
    ex = _exists({"/tmp", AISTUDIO_WORK})
    root = resolve_artifact_dir(None, run_id="r1", work_dir="/tmp/x", env={}, exists=ex)
    assert root == Path("/tmp") / "battle2-r1"


def test_artifact_dir_falls_back_to_aistudio_without_local_root() -> None:
    ex = _exists({AISTUDIO_WORK})
    root = resolve_artifact_dir(None, run_id="r1", work_dir="/tmp/x", env={}, exists=ex)
    assert root == Path(AISTUDIO_WORK) / "battle2-r1"
