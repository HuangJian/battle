"""loop_remote_fail —— 远端失败策略协作对象（P0-1 第七刀）。

判据同源：节点已回报原因的确定性失败不重试；鉴权/闭锁类 HTTP 立即停腿；其余
失败计连续失败配额，三次停腿。没有本机降级。

状态只住协作对象；宿主只提供判决账本路径与共享的停腿标记写面。
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from common.log import log
from common.protocol import JobFailedError
from trainer.loop_transport import fatal_remote_http
from worker.events import GateVerdict, write_gate_verdict


class RemoteFailHost(Protocol):
    @property
    def jsonl_path(self) -> Path: ...

    @property
    def leg_abort(self) -> bool: ...

    def abort_leg(self) -> None: ...


@dataclass(frozen=True, slots=True)
class RemoteFailState:
    consecutive_failures: int
    leg_aborted: bool


class RemoteFailPolicy:
    """远端失败的唯一处置策略：确定性失败立即停腿，可重试失败计连败配额。"""

    def __init__(self, host: RemoteFailHost) -> None:
        self._host = host
        self._remote_fail = 0

    def state(self) -> RemoteFailState:
        return RemoteFailState(
            consecutive_failures=self._remote_fail,
            leg_aborted=self._host.leg_abort,
        )

    def reset(self) -> None:
        self._remote_fail = 0

    def abort_node_failure(self, it: int, e: BaseException, *, where: str) -> None:
        """节点已回报原因的确定性失败：写 ABORT 判决并停腿，不重试。"""
        reason = str(e)[:300]
        write_gate_verdict(
            GateVerdict(
                self._host.jsonl_path,
                it,
                "ABORT",
                f"{where} 节点确定性失败（原因已随 /jobs/{{id}}/fail 回传）：{reason}",
                decider="loop",
            )
        )
        log(f"[run_rl] GATE ABORT it{it}: {where} 节点报确定性失败——不重试，立即停腿：{reason}")
        self._host.abort_leg()

    def handle_remote_failure(self, it: int, e: BaseException) -> bool:
        """统一处置远端失败；恒返回 True，由调用方原样上抛本轮失败。"""
        if isinstance(e, JobFailedError):
            self.abort_node_failure(it, e, where="远端 PPO")
            return True
        fatal = fatal_remote_http(e)
        if fatal:
            write_gate_verdict(
                GateVerdict(
                    self._host.jsonl_path,
                    it,
                    "ABORT",
                    f"远端 PPO 不可重试失败 HTTP {fatal}——检查 --remote-token 与 hub 日志 "
                    f"AUTH FAIL / BLOCKED 行：{str(e)[:200]}",
                    decider="loop",
                )
            )
            log(
                f"[run_rl] GATE ABORT it{it}: 远端 HTTP {fatal}（鉴权/闭锁类，非网络抖动）"
                "——不再重试，立即停腿"
            )
            self._host.abort_leg()
            return True
        self.bump_remote_fail(it, f"{type(e).__name__}: {str(e)[:200]}")
        return True

    def bump_remote_fail(self, it: int, what: str) -> bool:
        """连败预算的唯一实现；返回 True 表示已写 ABORT 并停腿。"""
        self._remote_fail += 1
        log(f"[run_rl] remote ppo it{it} FAILED ({what}) — consecutive={self._remote_fail}")
        if self._remote_fail >= 3:
            write_gate_verdict(
                GateVerdict(
                    self._host.jsonl_path,
                    it,
                    "ABORT",
                    f"远端 PPO 连续失败 {self._remote_fail} 次（单一 PPO 路径：无本机降级）",
                    decider="loop",
                )
            )
            log(f"[run_rl] GATE ABORT it{it}: 远端不可用（无本机降级）——停腿")
            self._host.abort_leg()
            return True
        return False
