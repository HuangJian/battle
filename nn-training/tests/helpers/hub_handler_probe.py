"""Shared socket-free probe for real HubHandler route behavior."""

from __future__ import annotations

from email.message import Message
from io import BytesIO
from pathlib import Path
from typing import Any

from hub.http_face import HubHandler


class Probe(HubHandler):
    """**真 `HubHandler` 的子类**，只把三个「写出去」的方法换成记录。

    没有 socket 可写（被测的是路由逻辑，不是 HTTP 栈）⇒ `_json` / `_bytes` 记进列表、
    `_auth_ok` 答预设值。用**子类重写**而不是往实例上挂属性：后者是「替换方法」这个动作，
    `mypy` 的 `method-assign` 与 `ruff` 的 `B010` 会在它身上打架（一个要求别赋值、另一个要求
    别 `setattr`）；子类重写是两个 linter 都认的正当写法。`object.__new__` 绕开
    `BaseHTTPRequestHandler.__init__`（那个会开始处理请求）。

    实例字段与父类同名方法的关系：`path`/`headers`/`rfile`/`hub` 直接塞进去，因为
    `__init__` 被绕过了（父类那份只在有连接时才需要）。
    """

    calls_json: list[tuple[object, int]]
    calls_bytes: list[bytes]
    calls_headers: list[dict[str, str]]
    ok: bool

    def __new__(cls, path: str, hub: Any = None) -> Probe:
        self = object.__new__(cls)
        self.path = path
        self.headers = Message()
        self.rfile = BytesIO(b"")
        self.hub = hub
        self.calls_json = []
        self.calls_bytes = []
        self.calls_headers = []
        self.ok = True
        return self

    def __init__(self, path: str, hub: Any = None) -> None:
        """空实现：一切已在 `__new__` 里装好；父类那份会**开始处理请求**，必须绕开。"""

    def _json(self, obj: object, status: int = 200) -> None:
        self.calls_json.append((obj, status))

    def _bytes(
        self,
        data: bytes,
        status: int = 200,
        ctype: str = "application/octet-stream",
        filename: str = "",
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        # `extra_headers`（2026-10-12，Range 断点续传）：签名必须与父类**逐字一致**，否则 mypy
        # 报 override 不兼容；这里额外收一份供断言用（`calls_bytes` 保持旧口径不动）。
        self.calls_bytes.append(data)
        self.calls_headers.append(dict(extra_headers or {}))

    def _bytes_file(
        self,
        path: Path,
        status: int = 200,
        ctype: str = "application/octet-stream",
        filename: str = "",
        *,
        extra_headers: dict[str, str] | None = None,
        start: int = 0,
        end: int | None = None,
    ) -> None:
        """`_serve_path` 2026-10-17 起走流式（plan/hub-server-memory-slim L1）。

        本探针没有 socket ⇒ 按区间读出来转调上面那份 `_bytes`（**写出去这层仍然只此一份**）。
        流式本身的判据（分块 / 峰值 / 区间字节）由 `tests/hub/test_hub_stream_send.py`
        打**真实实现**钉住，不在这里重写一遍。
        """
        size = path.stat().st_size
        lo = max(0, int(start))
        hi = size - 1 if end is None else min(int(end), size - 1)
        with open(path, "rb") as f:
            f.seek(lo)
            data = f.read(max(0, hi - lo + 1))
        self._bytes(data, status, ctype, filename, extra_headers=extra_headers)

    def _auth_ok(self) -> bool:
        return self.ok

    def auth(self, ok: bool) -> Probe:
        """（探针侧的旋钮，非父类成员）只改鉴权答案。"""
        self.ok = ok
        return self
