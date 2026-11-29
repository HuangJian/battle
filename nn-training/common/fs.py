"""common/fs.py —— 落盘原语的唯一实现（原子写 / 追加账本 / tar 解包）。

这三件事在本仓都曾各写两份，且**每一份的注释都在解释同一件事**——正是那种
「口径只活在注释里」的重复：

| 原语 | 曾有两份 | 为什么必须唯一 |
|------|---------|---------------|
| 原子写 | `remote/artifacts.atomic_write_bytes` ↔ `hub.server._write_bytes` | 「半截权重比没有权重更危险」「半截的记账文件会把续跑判据带偏」——两处都写了这句，而实现必须是 tmp + `os.replace` 这一种写法才成立 |
| 追加 JSONL | `biz/bc_ledger.append_ledger` ↔ `remote/hub_client._append_ledger` | 账本会被多线程并发追加（重叠的评估轮）：父目录创建、`ensure_ascii=False`、单行 JSON + 换行、**每路径一个写者**，任一处漏掉就让读侧解析出坏行 |
| tar 解包 | `remote/worker.unpack_opt_tar` ↔ `remote/hub_client._extract_tar` | 都要兼容 Py<3.12（`extractall` 的 `filter=` 参数），漏掉就 `TypeError` |

`extract_tar_bytes` 用 `filter="data"`（Py≥3.12）并回退裸 `extractall`：
**不要**为了「统一」把回退删掉——云端 Colab/Kaggle 的 3.10/3.11 走到那支会直接崩。
"""

from __future__ import annotations

import atexit
import io
import json
import os
import tarfile
import threading
import time
from pathlib import Path
from typing import Any

from common.stats import sanitize_json

__all__ = [
    "append_jsonl",
    "atomic_write_bytes",
    "atomic_write_json",
    "extract_tar_bytes",
    "same_bytes",
]

#: `os.replace` 撞「目标被别的句柄占着」（Windows）时的**有界重试**参数；见 `atomic_write_bytes`。
ATOMIC_REPLACE_ATTEMPTS = 6
ATOMIC_REPLACE_BACKOFF_SEC = 0.02

#: 流式比较 / 哈希的分块（字节）。
#:
#: 2026-10-17（plan/hub-server-memory-slim L2）：`path.read_bytes()` 这种「整份入内存只为比
#: 一下 / 算个哈希」是 hub 6.2GB RSS 的次要峰值源（权重文件几十 MB，补传时每次一发）。
#: 分块之后峰值 = 一块，与文件大小无关。
STREAM_CHUNK = 64 * 1024


def atomic_write_bytes(path: Path | str, data: bytes) -> None:
    """tmp + `os.replace`：任何时刻读到的都是完整文件（会话被 kill 也不留半截）。

    `os.replace` 在同一文件系统内是原子的；`tmp` 与目标同目录（同 fs）是前提，
    所以这里用 `with_name` 而不是系统临时目录。

    ★ **Windows：撞读者句柄时要有界重试（2026-10-14 满载 flake）**——`os.replace`
    （`MoveFileEx` 的 REPLACE_EXISTING）要求目标**没有别的打开句柄**，而 Python 的 `open()`
    不共享删除权 ⇒ **正在读**这个文件的一方会让它抛 `PermissionError(13)`。本仓是常态：
    补传账本 `delivered.json` 由子进程写、父侧/测试**轮询读**（状态面同理）。读侧只持有
    几微秒，但满载下窗口会被撞上（实测：写侧 `_save_ledger` 因此失败 ⇒ `deliver_result`
    把异常吞成「没送达」⇒ `result_done` 永远落不了盘）。退避重试几次即可，读侧一松手就成。
    """
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    # 同一路径可由后台线程与调用方并发写；共享 tmp 会让先 replace 的一方删掉另一方的待换文件。
    tmp = p.with_name(f"{p.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_bytes(data)
    for attempt in range(ATOMIC_REPLACE_ATTEMPTS):
        try:
            os.replace(tmp, p)
            return
        except PermissionError:  # Windows：目标被别的句柄占着（读侧还没松手）
            if attempt == ATOMIC_REPLACE_ATTEMPTS - 1:
                raise
            time.sleep(ATOMIC_REPLACE_BACKOFF_SEC * (attempt + 1))


def atomic_write_json(path: Path | str, obj: Any, *, indent: int = 1) -> None:
    """`atomic_write_bytes` + JSON 编码（`ensure_ascii=False`：中文可读）。

    2026-11-15：编码前过 `common.stats.sanitize_json` —— `json.dumps` 会把 NaN / ±Infinity 写成
    **非标准**字面量（TS 端 `JSON.parse` 直接抛错），而这个函数是全仓 JSON **文件**写入口。
    """
    safe = sanitize_json(obj)
    atomic_write_bytes(path, json.dumps(safe, ensure_ascii=False, indent=indent).encode("utf-8"))


class _JsonlPath:
    """单条路径的追加位：一把锁 + 已建过的父目录。

    **锁是那条不变式的全部**：同一路径任何时刻至多一个追加句柄（Windows 上两个追加
    句柄不是原子的 O_APPEND，会互相覆盖行首 —— 2026-11-02 z4-polish.it60 的断头行）。

    2026-11-16（P1-12）：原来是「每路径一个写者线程 + 队列 + Future ack」。实测
    161us/行，其中 ~99us 是跨线程 ack 的等锁延迟、写盘只占 28us —— 线程在这里是纯
    开销。改成「就地追加」后 35us/行，且 `append` 抛的异常天然就是调用方的异常
    （旧实现要经 Future 转一次），`close()` 也不再需要「排空队列」。
    """

    __slots__ = ("lock", "parent_ready")

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.parent_ready = False


class JsonlLedger:
    """按**规范化路径**索引的单写者账本 —— 显式对象（一个进程一个默认实例）。

    需要隔离的场景（测试、多宿主）自建 `JsonlLedger()` 并传 `ledger=`；模块级
    `append_jsonl` / `close_jsonl_writers` 只是默认实例的薄包装。
    """

    def __init__(self) -> None:
        self._paths: dict[str, _JsonlPath] = {}
        self._lock = threading.Lock()

    @property
    def writers(self) -> dict[str, _JsonlPath]:
        """当前有追加位的路径（诊断/测试用；名字沿用旧称）。"""
        return self._paths

    def append(self, jsonl_path: str | Path, event: dict) -> None:
        # 同一口径（2026-11-15）：行里的 NaN / ±Infinity 落成 `null`，别把非标准 JSON 写进账本。
        # 编码在锁外（各线程并行），只有「打开-追加-关闭」进临界区。
        text = json.dumps(sanitize_json(event), ensure_ascii=False) + "\n"
        # 绝对路径入键：相对路径随 CWD 变，key 漂移会造出第二个位写同一文件。
        abs_path = os.path.abspath(str(jsonl_path))
        key = os.path.normcase(abs_path)
        with self._lock:
            slot = self._paths.get(key)
            if slot is None:
                slot = _JsonlPath()
                self._paths[key] = slot
        with slot.lock:
            p = Path(abs_path)
            if not slot.parent_ready:
                p.parent.mkdir(parents=True, exist_ok=True)
                slot.parent_ready = True
            with open(p, "a", encoding="utf-8") as f:
                f.write(text)

    def close(self) -> None:
        """清空追加位名册（没有在飞的行要等：`append` 返回 = 已写进文件）。

        关掉再 `append` 会重建追加位（单课程收尾后还可能有后续写入）。
        """
        with self._lock:
            self._paths.clear()


_DEFAULT_LEDGER = JsonlLedger()


def default_ledger() -> JsonlLedger:
    """进程默认账本（需要隔离时自建 `JsonlLedger()` 并传 `ledger=`）。"""
    return _DEFAULT_LEDGER


def close_jsonl_writers(*, ledger: JsonlLedger | None = None) -> None:
    """清空追加位名册（进程收尾用；`atexit` 已注册一次）。

    现在它只是「把名册放掉」：`append_jsonl` 返回时行已经写进文件，没有队列里在飞的行
    等着落盘（旧实现的写者线程是 daemon，被 kill 时那批行会静默丢失 —— 这个理由随线程
    一起消失）。幂等；关闭后再 `append_jsonl` 会重建追加位。
    """
    (ledger or _DEFAULT_LEDGER).close()


atexit.register(close_jsonl_writers)


def append_jsonl(
    jsonl_path: str | Path, event: dict, *, ledger: JsonlLedger | None = None
) -> None:
    """向账本追加一行 JSON（父目录按需创建）；**返回即已落盘**（close 过句柄才返回）。

    为什么不能各写各的：两轮评估可以重叠（`trainer/loop_eval._sweep_eval_tail`
    刻意不 join it55 的尾巴，it60 已开评），而各轮的 `jsonl_lock` 只管自己那一轮。
    Windows 上两个追加句柄**不是**原子的 O_APPEND：后写者按自己句柄的偏移落笔，
    覆盖前写者刚写的行首——2026-11-02 z4-polish.it60 因此留下 119 字节断头行，
    summary 重扫少一局（`_record_agent_meta` 的 meta 行同遭）。锁住「轮内」挡不住
    「轮与轮」，所以写入口收敛到**每路径一把锁**（`_JsonlPath.lock`）。

    只串行化**同进程**的追加（本仓的 eval/rollout 都住在 trainer 进程内）；跨进程同时
    写同一账本不在本原语的保证内（各课程各有自己的 eval_log）。

    账本文件随时可能被**另一个进程**读取 ⇒ 只做「打开-追加-关闭」，绝不读改写；
    半写行由读侧负责跳过（见 `biz/bc_ledger.read_events`）。
    """
    (ledger or _DEFAULT_LEDGER).append(jsonl_path, event)


def extract_tar_bytes(tar_bytes: bytes, dest: Path | str) -> None:
    """内存里的 tar 字节 → `dest` 目录；兼容 Python 3.10（无 `filter=` 参数）。"""
    d = Path(dest)
    d.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(tar_bytes), mode="r:") as tf:
        try:
            tf.extractall(d, filter="data")
        except TypeError:  # Python < 3.12
            tf.extractall(d)


def same_bytes(path: Path | str, data: bytes) -> bool:
    """文件与字节是否逐字节相同；**先比 size 再分块比**（峰值 = 一块，不是整份）。

    2026-10-17（plan/hub-server-memory-slim L2）：替掉 `path.read_bytes() == blob` 那一族。
    幂等重传是常态（补传权重每次都走这道判据），「先比 size」那一半照旧保留——它让
    绝大多数命中**一个字节都不读**。文件不可读（被并发删掉）⇒ `False`（与旧实现同：
    旧实现 `OSError` 也吞掉）。
    """
    p = Path(path)
    try:
        if p.stat().st_size != len(data):
            return False
    except OSError:
        return False
    view = memoryview(data)
    try:
        with open(p, "rb", buffering=0) as f:
            off = 0
            while off < len(view):
                chunk = f.read(min(STREAM_CHUNK, len(view) - off))
                if not chunk:
                    return False  # 文件在两次 stat 之间被截短
                if view[off : off + len(chunk)] != chunk:
                    return False
                off += len(chunk)
    except OSError:
        return False
    return True
