"""`remote.rollout_node.run()` 用例的公开端口替身。

`NodePorts` 是 rollout_node 对「跟这台机器打交道的每一步」唯一的公开注入面（模块全局
`NODE`，调用点按名动态读取）。`run()` 的端到端用例每拍都需要一整张可用面：过去是十来条
`monkeypatch.setattr(rn, "NODE", replace(rn.NODE, <handler>=fake))`，一个用例就十几次写面。

`ready_ports(**over)` 给出「已就绪且不碰真机器」的整张面；用例只写自己关心的差异项，
落成**一次**公开端口替换。差异项覆盖同名 handler 即可（`try_register=` / `cloudflared_url=` …）。
真实实现仍在 `rn.NODE` 里：本模块只替掉 run 路径上会 spawn 进程 / 发 HTTP / 读文件的那几步。
"""

from __future__ import annotations

from dataclasses import replace
from typing import Any

from remote import rollout_node as rn


class Proc:
    """最小进程替身（`poll` / `terminate` / `wait`；`rc=None` = 还活着）。"""

    def __init__(self, rc: int | None = None) -> None:
        self.rc = rc
        self.terminated = False

    def poll(self) -> int | None:
        return self.rc

    def terminate(self) -> None:
        self.terminated = True

    def wait(self, timeout: float | None = None) -> int:
        return 0


def ok_register(_spec: rn.RegisterAsk) -> dict:
    """注册成功的结果面（字段与 `register()` 一至）。"""
    return {
        "ok": True,
        "status": 200,
        "action": "created",
        "body": {},
        "capabilities": [],
        "error": None,
        "kind": "",
    }


#: run 路径默认替身：只换「碰真机器」的那几步，其余（cloudflared 阶梯 / 状态读数）保留真实现
#: 直到用例自己覆盖 —— 关心某一步的用例必须显式传入，免得替身悄悄替掉被测行为。
READY: dict[str, Any] = {
    "slot_count": lambda _n: (1, "test"),
    "ensure_bun": lambda *_a: "/bin/bun",
    "net_probe": lambda _log: ("inherit", "direct"),
    "open_tailscale": lambda *_a, **_k: ("", False),
    "cloudflared_url": lambda *_a, **_k: ("", None),
    "start_agent": lambda *_a: Proc(),
    "wait_auth": lambda *_a, **_k: "ak",
    "ping": lambda *_a, **_k: {"codeHash": "0123456789abcdef"},
    "status": lambda *_a, **_k: None,
    "try_register": ok_register,
    "tunnel_url": lambda _p: "",
    "bun_version": lambda *_a, **_k: "1.4.4",
}


def ready_ports(**over: Any) -> rn.NodePorts:
    """整张「已就绪」的节点面；`over` 覆盖用例真正关心的 handler。"""
    unknown = set(over) - set(READY) - set(rn.NodePorts.__dataclass_fields__)
    assert not unknown, f"未知端口字段：{sorted(unknown)}"
    return replace(rn.NODE, **{**READY, **over})
