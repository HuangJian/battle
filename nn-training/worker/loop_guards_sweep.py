"""loop_guards_sweep —— `GuardSweep` 协作对象：轮级磁盘回收。

keepIters 目录轮转、远端 job 目录与失败波次孤儿清扫；无自有状态，宿主只提供路径与参数。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Protocol

from common.log import log
from common.platform_utils import rmtree_best_effort
from common.protocol import FAIL_NAME
from worker.bc_ledger import scan_jobs
from worker.workdir_sweep import sweep_failed_wave_dirs


def _settled_eval_iters(eval_log: Path) -> set[int]:
    """已有**完整**（`dropped == 0`）summary 的 eval 轮号。

    只给 `_eval-it<k>/` 的回收用：评估可能比训练慢几轮，按 `keep_iters` 一刀切会删掉在飞的
    评估（plan/eval-gap-honesty §2b，2026-10-18）。读不到/无文件 ⇒ 空集（**保守：不删**）。
    """
    out: set[int] = set()
    try:
        with open(eval_log, encoding="utf-8") as f:
            for line in f:
                if not line.strip():
                    continue
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(r, dict) or r.get("event") != "eval_summary":
                    continue
                n = r.get("iter")
                if isinstance(n, int) and r.get("dropped") == 0:
                    out.add(n)
    except OSError:
        return set()
    return out


class SweepHost(Protocol):
    args: Any

    @property
    def traj_root(self) -> Path: ...

    @property
    def traj_dir(self) -> Path: ...

    @property
    def jsonl_path(self) -> Path: ...


class GuardSweep:
    """轮级磁盘回收（keepIters 轮转 / job 目录 / 孤儿波次清扫）。"""

    def __init__(self, host: SweepHost) -> None:
        self._host = host

    def _rotate_cleanup(self, it: int) -> None:
        """keepIters 目录轮转（沙箱删除保护拦截时静默降级，磁盘轮转照旧）。

        H9（review-hy）：远程模式的 job 目录（remote-jobs/<job_id>/）不在 it{N}/
        下，keep_iters 轮转不会带走它。每轮 payload.zip + result.json + ppo_ckpt_remote
        线性增长。扩展清理：扫描 job 目录，清理已完成且迭代 <= it - keep_iters 的 job。

        ★ 2026-09-21（§3）：这段原先挂在 `args.ppo == 'remote'` 下 —— 单一 PPO 路径下
        PPO 恒在节点上跑、旗标已删，该判据恒真/恒假的两种写法都是错，故改为**无条件**
        （job 目录清理是每个训练进程都要做的事）。
        """
        args = self._host.args
        if args.keep_iters > 0:
            for old in self._host.traj_root.glob("it*"):
                try:
                    n_old = int(old.name[2:])
                except ValueError:
                    continue
                if n_old <= it - args.keep_iters:
                    # 沙箱删除保护拦截时跳过（磁盘轮转降级）
                    rmtree_best_effort(old, ignore_errors=True)
            # H9：清理旧 job 目录（已完成的 job 不再需要 payload 与结果文件）
            job_root = Path(
                getattr(args, "remote_job_root", "") or str(self._host.traj_root / "remote-jobs")
            )
            if job_root.exists():
                cutoff = it - args.keep_iters
                # ★M5（plan/ppo-job-lifecycle-ownership §6）：无 result 的**终局残留**
                # （确定性失败 / 已作废）也过同一道 keep_iters 闸——它们是「人看到就想
                # 手动 rm」的那一堆，而手动 rm 正是 2026-10-13 事故的入口。
                # 账本判据走 `worker.bc_ledger.scan_jobs`（训练侧唯一 fold），读不到就该轮
                # 只清失败件（保守：宁可不删）。冻结（`_frozen`）**不在此列**——它代表
                # 「停下来问人」，盘上没有它的标记，这里天然碰不到。
                cancelled: set[str] = set()
                jsonl = self._host.jsonl_path
                if jsonl is not None:
                    _pending, _done, _terminal = scan_jobs(jsonl)
                    cancelled = _terminal - _done
                for jd in job_root.iterdir():
                    if not jd.is_dir():
                        continue
                    mf = jd / "manifest.json"
                    if not mf.exists():
                        continue
                    try:
                        mm = json.loads(mf.read_text(encoding="utf-8"))
                    except (OSError, ValueError):
                        continue
                    jit = mm.get("it")
                    if not isinstance(jit, int) or jit > cutoff:
                        continue
                    if (jd / "result" / "result.json").exists():
                        # 已收口：过窗即删（既有行为）
                        rmtree_best_effort(jd, ignore_errors=True)
                    elif (jd / FAIL_NAME).exists() or jd.name in cancelled:
                        # 无 result 的终局残留：同一配额清理（不造 .archive 第二份配额）
                        rmtree_best_effort(jd, ignore_errors=True)
            # eval 私有 scratch（`_eval-it<k>/`，plan/eval-gap-honesty §2b）：与 `it<N>/`
            # **分开**轮转——只删「已有完整 summary」的轮。评估可能比训练慢几轮，按
            # `keep_iters` 一刀切就会删掉在飞的评估（2026-10-18 y22-lr it5 的第一嫌疑：
            # 79 局读失败 / 4 局写失败 = 删目录撞上 4 条本机线程）。
            eval_cands: list[tuple[int, Path]] = []
            for old in self._host.traj_root.glob("_eval-it*"):
                try:
                    n_ev = int(old.name[len("_eval-it") :])
                except ValueError:
                    continue
                if n_ev <= it - args.keep_iters:
                    eval_cands.append((n_ev, old))
            if eval_cands:
                settled = _settled_eval_iters(self._host.traj_root / "eval_log.jsonl")
                for n_ev, old in eval_cands:
                    if n_ev in settled:
                        rmtree_best_effort(old, ignore_errors=True)
            # §374 同步（2026-09-08）：本地采样波次目录收敛——本轮已全部结算（无在飞
            # 子进程），清失败/废弃局的孤儿 w* 目录（无 _rl_report.json：部分 shard +
            # rollout.log 是死重，PPO/resume 都不消费）。完整波次目录是语料，永不删
            # （resume 依赖）；删除失败（沙箱保护/占用）跳过，训练照常。
            try:
                swept = sweep_failed_wave_dirs(self._host.traj_dir, log=log)
                if swept:
                    log(f"[run_rl] workdir-sweep it{it}: {swept} failed wave dir(s) removed")
            except Exception as e:
                # 收窄自 `BaseException` + `pass`：清理是批尾的尽力而为，但它会删目录（可能
                # 慢）—— 原先连 Ctrl-C 都一起吞掉，按了中断却在下一轮接着跑。失败仍不致命，
                # 但要说一行：`swept 0` 与「清理器自己炸了」在日志里必须长得不一样。
                log(f"[run_rl] workdir-sweep it{it} skipped: {e!r}")
