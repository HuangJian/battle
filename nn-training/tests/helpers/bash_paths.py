"""bash 路径形态与可用性 helpers（`tests/test_githook_scripts.py` 与 `tools/` 用例共用）。

从 `tests/test_githook_scripts.py` 迁出：那些用例原先跨测试模块私有导入这些函数，
G21「私有 import」面不允许；这里改成公开 helper，两边都从它取。
"""

from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path


def msys_path(p: Path) -> str:
    """MSYS bash 里的路径形态：`D:/github/battle2` → `/d/github/battle2`。

    门禁/包装器都跑在 MSYS bash 下，脚本里 `pwd`/`dirname` 给出的就是这种形式；而
    `str(Path(...))` 在 Windows 上是反斜杠 + 盘符（`D:\\github\\...`）⇒ 直接拿它去
    bash 的输出里比对**永远找不到**（2026-09-20）。原生 Linux 上没有盘符，原样返回。
    """
    s = p.as_posix()
    m = re.match(r"^([A-Za-z]):/(.*)$", s)
    return f"/{m.group(1).lower()}/{m.group(2)}" if m else s


def bash_usable() -> bool:
    """bash 在 PATH 上**且真能启动**（见模块 docstring 第 4 条）。

    探测用 `bash -c "exit 0"`：不碰文件系统、不依赖 cwd、毫秒级返回。
    启动被宿主的执行策略拒绝时抛 `OSError`（E_ACCESSDENIED 等），归为「不可用」。
    """
    if shutil.which("bash") is None:
        return False
    try:
        probe = subprocess.run(["bash", "-c", "exit 0"], capture_output=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        return False
    return probe.returncode == 0


def bash_is_wsl() -> bool:
    """当前 bash 是不是 WSL（`uname -s` = Linux 且能调 wslpath）。

    WSL bash 与 MSYS git-bash 不同：不认 `D:\\...` 盘符路径（反斜杠被吞，子进程
    直接 ENOENT），也吃不下 `/d/...`；只认 `/mnt/d/...`。Windows 原生 python 的
    `Path(...)` 给的是 `D:\\...`，喂给 WSL bash 前必须经 wslpath -u 转 POSIX。
    """
    try:
        probe = subprocess.run(
            ["bash", "-c", "test -x /usr/bin/wslpath && uname -s"], capture_output=True, timeout=15
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return probe.returncode == 0 and b"Linux" in probe.stdout


def bash_path(p: Path) -> str:
    """把（可能 Windows 盘符形式的）路径转成当前 bash 可读形态。

    WSL 优先 `wslpath -u`（→ `/mnt/d/...`）；失败或非 WSL 时，盘符路径一律归一成
    MSYS `/d/...`（WSL 再套 `/mnt`）。**绝不**把 `D:\\...` 直接喂给 bash——反斜杠
    会被当转义吞掉（门禁 xdist 下 WSL 探测偶发假阴性时实测
    `bash: D:githubbattle2... No such file`，rc=127，2026-09-20）。
    """
    msys_form = msys_path(p)
    if BASH_IS_WSL:
        try:
            r = subprocess.run(
                ["bash", "-lc", f"wslpath -u '{p}'"],
                capture_output=True,
                text=True,
                timeout=10,
            )
            out = r.stdout.strip()
            if r.returncode == 0 and out and ":" not in out.split("/", 1)[0]:
                return out
        except (OSError, subprocess.SubprocessError):
            pass
        # wslpath 不可用/失败：盘符 → `/mnt/d/...`（WSL 只认这一种）。
        if re.match(r"^/[a-z]/", msys_form):
            return "/mnt" + msys_form
    return msys_form


#: 模块级求值一次：探测本身要起子进程，不必每条用例重跑。
BASH_USABLE = bash_usable()
BASH_IS_WSL = BASH_USABLE and bash_is_wsl()
