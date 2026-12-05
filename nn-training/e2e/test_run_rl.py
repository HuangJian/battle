"""test_run_rl.py — trainer/run_rl.py 常驻回归测试（无 torch 训练、不碰真实节点）。

两层：
  快速层（默认）：已迁移到 tests/ 独立文件（test_rl_course / test_rl_reports /
      test_rl_breaker / test_rl_stream / test_rl_resume）。本文件仅保留
      集成层与无法拆出的 fixture-重测试（mirror / resume / jsonl / compute_gae /
      chunk / backup / eval_local_gate / race-tier）。
  集成层（默认运行）：本地假 HTTP agent 节点驱动真 run_rollout_queue /
      run_rollout_stream —— 正常流、halt 流、派发队列清空回调的触发与次序。
      v3.14b 编排化重构（2026-09-03）：无关流程全部 mock —— 权重临时哑文件
      （wver=文件指纹），bunVersion 与 dispatch 同源计算（bun 缺失恒匹配），
      本地直跑 run_local_rollout 打桩 —— 不依赖 PATH 上有 bun、不需要真实权重。

运行（pytest 路径 —— 门禁/CI 走的是这条；本文件属集成层 e2e/）：
  bash tools/githook/nn-py-safe.sh -m pytest e2e/test_run_rl.py -n 4 -q
运行（standalone 入口，经统一启动器，venv/torch 由它保证）：
  bun dashboard/src/launch/cli.ts --script e2e/test_run_rl.py
  （集成层不再需要 RUN_RL_ITEST 门禁与环境 fixture；RUN_RL_ITEST=1 仍可强制 standalone 入口跑集成层）

退出码：全部通过 0，否则 1。新增队列/流式行为时请在此补用例，不要写临时脚本。
"""

from __future__ import annotations

import gzip
import io
import json
import os
import shutil
import struct
import sys
import threading
import time
import types
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import cast
from urllib.parse import parse_qs, urlparse

import numpy as np
import pytest

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO))

# Windows：spawn 子进程时用 CREATE_NO_WINDOW，避免黑控制台窗口弹出抢焦点。
import common.codehash
import common.distribution
import trainer.dispatch as _rdispatch  # monkeypatch 目标：run_local_rollout 的查找命名空间
from biz.reward_library import METRICS_DIM  # fake shard 与落盘同维（metric v3）
from common.cli import run_main
from common.platform_utils import POPEN_NO_WINDOW as _POPEN_NO_WINDOW
from common.schema import (
    BOARD,
    FIRE_DIM,
    MASK_DIM,
    MOVE_DIM,
    OBS_CHANNELS,
    POLICY_EXTRA_DIM,
    SCALAR_DIM,
)
from tests.helpers.http_server import serve_fast
from tests.subproc_util import run_utf8
from trainer import run_rl
from trainer.dispatch_queue import run_rollout_queue  # 真家（旧经 trainer.run_rl 再导出）
from trainer.dispatch_state import DispatchSpec
from trainer.eval_dispatch import EvalDispatchSpec

# B7：run_rl 模块级不再 re-export `run_rollout_stream`
from trainer.stream import StreamRunSpec
from trainer.stream import run_rollout_stream as _run_rollout_stream
from worker.backend import RolloutBackend
from worker.eval_local import EvalGameSpec
from worker.resume import (
    ResumedSpec,
    completed_pairs,
    last_completed_iter,
    last_rotate_seed,
    peak_entropy,
    resumed_manifests,
)


# P0-8 第一百五十七刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)




ITEST = os.environ.get("RUN_RL_ITEST") == "1" or "--itest" in sys.argv


def test_mirror_scalar_lockstep() -> None:
    """M2 镜像索引锁步：SCALAR_X_INDICES = [15,18,29,33]（v2 重编号 [20,23]→[15,18]，
    之后追加 29=iceVx；obs-v5 追加 33=pickupRelX，plan/obs-v5-vector-gap.plan.md §2.3）
    ——mirrorX 前后 (obs, scalars, move) 自洽；旧索引 [20,23] 必须不再翻转（防回归）。"""
    from common.schema import SCALAR_DIM, SCALAR_X_INDICES
    from worker.data.mirror import mirror_x

    # 2026-09-20：本行原写死 [15,18]，schema 追加 29=iceVx 后已过期 —— 因 check() 只聚合
    # 不抛错，它**静默 FAIL 了很长一段时间**（由模块级 _fail_loudly 揭出）。
    # 2026-10-12（obs-v5）：同一坑再验证一次 —— 追加 33=pickupRelX 后本行必须同步（本次由
    # nn-python-gate 全量 pytest 抓出，e2e/ 不在平时的子集里）。
    assert SCALAR_X_INDICES == [15, 18, 29, 33], f"SCALAR_X_INDICES == [15,18,29,33] (got {SCALAR_X_INDICES})"
    n = 26
    # mirror_x expects (C, H, W) — the trailing (1,) batch dim was a historic typo.
    obs = np.zeros((14, n, n), dtype=np.uint8)
    # Buffer must span legacy slot 23 even when SCALAR_DIM (<24) has dropped those
    # indices, and slot 29 (iceVx, SCALAR_DIM=30) — so dead-slot assertions stay
    # reachable for every SCALAR_DIM.
    sc = np.zeros(max(SCALAR_DIM, 30), dtype=np.float32)
    sc[15] = 0.5  # nearestEnemyRelX → 翻转
    sc[18] = -0.25  # nearestBaseRelX → 翻转
    sc[29] = 0.3  # iceVx（x 分量）→ 翻转
    sc[33] = -0.4  # pickupRelX（v5 追加的 x 分量）→ 翻转
    sc[20] = 0.7  # 旧索引必须已是死位（不再参与翻转）
    sc[23] = 0.7
    obs2, sc2, mv2, ex2 = mirror_x(obs, sc, 3)  # left (3) → right (4)
    assert mv2 == 4, "move left<->right flip"
    assert ex2 is None, "mirror_x(extra=None) -> None (旧调用零破坏)"
    assert abs(sc2[15] - (-0.5)) < 1e-6, "scalar[15] flips sign under mirrorX"
    assert abs(sc2[18] - 0.25) < 1e-6, "scalar[18] flips sign under mirrorX"
    assert abs(sc2[29] - (-0.3)) < 1e-6, "scalar[29] (iceVx) flips sign under mirrorX"
    assert abs(sc2[33] - 0.4) < 1e-6, "scalar[33] (pickupRelX) flips sign under mirrorX"
    assert abs(sc2[20] - 0.7) < 1e-6, "legacy scalar[20] is now a dead slot (no flip)"
    assert abs(sc2[23] - 0.7) < 1e-6, "legacy scalar[23] is now a dead slot (no flip)"


def _mk_shard(traj: Path, stage: int, seed: int, wver: str, *, aggregate: bool = False) -> None:
    d = traj / f"rl_s{stage}_seed{seed}"
    d.mkdir(parents=True, exist_ok=True)
    if aggregate:
        mm = {
            "wver": wver,
            "stage": stage,
            "seed": seed,
            "games": 1,
            "outcomes": {"stage_clear": 1},
            "totalSamples": 30,
            "totalTicks": 900,
            "scoreList": [0.5],
            "dimLists": {},
            "node": "fake",
        }
    else:
        mm = {
            "wver": wver,
            "stage": stage,
            "seed": seed,
            "nSamples": 30,
            "ticks": 900,
            "outcome": "stage_clear",
            "score": 0.4,
        }
    (d / "obs.npy").write_bytes(b"\x00")
    (d / "manifest.json").write_text(json.dumps(mm), encoding="utf-8")


def test_resume_scope(tmp: Path) -> None:
    print("[fast] completed_pairs + resumed_manifests (plan scope)")
    traj = tmp / "resume"
    traj.mkdir(parents=True)  # 沙箱零删除适配：tmp 唯一目录，无需预清理
    wver = "a" * 64
    _mk_shard(traj, 0, 111, wver)
    _mk_shard(traj, 3, 222, wver, aggregate=True)
    _mk_shard(traj, 9, 999, wver)  # 计划外残留（跨配置断点）
    _mk_shard(traj, 5, 555, "b" * 64)  # 旧权重代际
    plan = {(0, 111), (3, 222)}
    done_all = completed_pairs(traj, wver)
    assert done_all == {(0, 111), (3, 222), (9, 999)}, "done filters by wver only"
    done_plan = done_all & plan
    assert done_plan == {(0, 111), (3, 222)}, "plan intersection"
    rm = resumed_manifests(ResumedSpec(traj, wver, only=plan))
    assert {(m["stage"], m["seed"]) for m in rm} == {(0, 111), (3, 222)}, "resumed honors only=plan (drops off-plan)"
    agg = [m for m in rm if m.get("games") == 1 and m.get("node") == "fake"]
    assert len(agg) == 1, "aggregate-schema manifest passed through"
    legacy = [m for m in rm if m.get("node") != "fake"]
    assert len(legacy) == 1 and legacy[0]["games"] == 1 and legacy[0]["totalSamples"] == 30, "legacy schema converted to aggregate shape"
    rm_ex = resumed_manifests(ResumedSpec(traj, wver, only=plan, exclude={(0, 111)}))
    assert {(m["stage"], m["seed"]) for m in rm_ex} == {(3, 222)}, "exclude=seen honored"

    # 吞吐 T4 提前预采：double-wver 对账——本轮 θ_N(wver) 之外还需认上一轮 epoch3
    # 快照（extra_wver）采的首波 shard（预采首波 wver=θ_{N,e3}，否则被当未完成清场）。
    _mk_shard(traj, 7, 777, "e" * 64)  # 模拟预采首波：wver=快照指纹（extra）
    e_done = completed_pairs(traj, wver, extra_wver="e" * 64)
    assert (7, 777) in e_done, "extra-wver precollected shard counted as done"
    rm_e = resumed_manifests(ResumedSpec(traj, wver, only={(7, 777)}, extra_wver="e" * 64))
    assert len(rm_e) == 1 and rm_e[0]["stage"] == 7, "resumed honors extra-wver shard"
    assert (7, 777) not in completed_pairs(traj, wver), "without extra_wver precollected shard NOT treated as current-θ shard"


def test_jsonl_anchors(tmp: Path) -> None:
    print("[fast] last_completed_iter / last_rotate_seed")
    jl = tmp / "log.jsonl"
    rows = [
        {"event": "run_start", "time": "t0", "rotateSeed": 42},
        {"event": "iteration", "iter": 3},
        {"event": "iter_error", "iter": 4, "error": "x"},
        {"event": "iteration", "iter": 7},
        {"event": "run_start", "time": "t1", "args": {}, "rotateSeed": 42},
        {"event": "circuit_break", "iter": 7},
    ]
    jl.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
    assert last_completed_iter(jl) == 7, "last iteration event wins (errors ignored)"
    assert last_rotate_seed(jl) == 42, "rotateSeed inherited from last run_start"
    assert peak_entropy(jl) is None, "no entropy field -> no F4 ENT baseline (cold start)"

    rows2 = [
        {"event": "iteration", "iter": 1, "entropy": 0.254},
        {"event": "iteration", "iter": 2, "entropy": 0.377},
        {"event": "iteration", "iter": 3, "entropy": 0.365},
        {"event": "circuit_break", "iter": 3},
    ]
    (tmp / "log2.jsonl").write_text(
        "\n".join(json.dumps(r) for r in rows2) + "\n", encoding="utf-8"
    )
    assert peak_entropy(tmp / "log2.jsonl") == 0.377, "peak entropy inherited (F4 ENT relative-collapse baseline survives relaunch)"


# ---------------- 集成层（RUN_RL_ITEST=1）----------------


def _npy_bytes(arr: np.ndarray) -> bytes:
    bio = io.BytesIO()
    np.lib.format.write_array(bio, arr)
    return bio.getvalue()


def _synth_payload(n: int = 30) -> dict[str, np.ndarray]:
    rng = np.random.default_rng(11)

    def i64(hi):
        return rng.integers(0, hi, n).astype(np.int64)

    def f32(x):
        return rng.standard_normal(x).astype(np.float32)

    done = np.zeros(n, dtype=np.int64)
    done[-1] = 1
    return {
        "obs": rng.integers(0, 256, (n, OBS_CHANNELS, BOARD, BOARD), dtype=np.uint8),
        "scalars": f32((n, SCALAR_DIM)),
        # v4（plan/policy-spatial-head.plan.md S0-b）：POLICY_EXTRA(9)。
        "extra": f32((n, POLICY_EXTRA_DIM)),
        "a_move": i64(MOVE_DIM),
        "a_fire": i64(FIRE_DIM),
        "lp_move": -np.abs(f32(n)) - 0.05,
        "lp_fire": -np.abs(f32(n)) - 0.05,
        "value": f32(n),
        # plan/rl-training-config.md §4.2：per-tick 奖励由 Python 奖励引擎计算，
        # metrics.npy [N+1,29] f8 存储（metric v3，道具流 8 列）——TS 侧不再落
        # reward.npy（intent 时代遗留）。本 fake 仅占位，实际消费方走引擎加载器。
        "metrics": np.zeros((n + 1, METRICS_DIM), dtype=np.float64),
        "done": done,
        "mask": np.ones((n, MASK_DIM), dtype=np.int64),
    }


def _pack_container(stage: int, seed: int, wver: str, mode: str | None = None) -> bytes:
    if mode == "eval":
        # eval 局：validate_eval_result 校验的清单（wver/mode/outcome/ticks/win/stage/seed）；
        # 无 shards（eval 不落盘），payload 可省略，直接空。
        manifest = {
            "wver": wver,
            "mode": "eval",
            "stage": stage,
            "seed": seed,
            "outcome": "timeout",
            "ticks": 600,
            "win": 0,
            "elapsedSec": 0.01,
            "node": "fake",
        }
        header_files: list[dict] = []
        body = b""
    else:
        manifest = {
            "wver": wver,
            "stage": stage,
            "seed": seed,
            "games": 1,
            "outcomes": {"stage_clear": 1},
            "totalSamples": 30,
            "totalTicks": 900,
            "scoreList": [0.5],
            "dimLists": {},
            "elapsedSec": 0.01,
            "node": "fake",
        }
        header_files, body = [], b""
        for name, arr in _synth_payload().items():
            fname = f"{name}.npy"
            raw = _npy_bytes(arr)
            header_files.append({"name": fname, "len": len(raw)})
            body += (
                struct.pack(">H", len(fname)) + fname.encode() + struct.pack(">Q", len(raw)) + raw
            )
    header = json.dumps({"manifest": manifest, "files": header_files}).encode()
    return gzip.compress(
        struct.pack(">I", 0x42435632) + struct.pack(">I", len(header)) + header + body
    )


class FakeServer(ThreadingHTTPServer):
    """v3.15：把 FakeAgent 的状态从类变量移到 server 实例，使 xdist 按函数分发时
    各测试的 FakeAgent 状态完全隔离（不再跨 worker 竞争）。
    FakeAgent handler 通过 self.server 访问这些实例属性。"""

    def __init__(self, *args, **kwargs) -> None:
        self.events: list[tuple[str, float, tuple]] = []
        self.slow_first: set[tuple[int, int]] = set()
        self.slowed_once: set[tuple[int, int]] = set()
        self.eval_delay: float = 0.0
        #: I7 同步物（§46.4）：非 None 时 eval 局的 handler 被按在它上面，直到用例放行
        #: ——「采集回来时 eval 还在飞」由它**结构性**成立，不再与采集墙钟竞速。
        self.eval_gate: threading.Event | None = None
        self.eval_dispatched: threading.Event = threading.Event()
        #: eval 腿的派发流水 `(iterId, stage, seed)`：rollout 与 eval 共用 `/v1/task`，
        #: `events` 里的 dispatch 行分不出是谁；混跑用例要按**课程**归因（iterId 是课程侧
        #: 传入的轮身份 + `ev` 后缀，见 `_eval_fetches`）。
        self.eval_fetches: list[tuple[str, int, int]] = []
        # v3.17 收尾兜底回归：重复派发的副本（竞速输家）在此挂住 dup_hang 秒——
        # 模拟「输家副本落在慢节点且走同步 200 分支」：abandon_event 覆盖不到，
        # 只能靠 dispatcher 的 tailGraceJoinSec 收尾兜底，否则整轮被拖到满超时。
        self.dup_hang: float = 0.0
        self.dispatched: set[tuple[int, int]] = set()
        # 慢窗提前放行（§31）：同键并发 fetch 计数——第二个 fetch 到达 = 竞速副本
        # 已派出（被测性质已成立），慢 handler 即可提前放行，不必让整轮陪睡满窗。
        self.fetch_n: dict[tuple[int, int], int] = {}
        self.fetch_lock = threading.Lock()
        super().__init__(*args, **kwargs)


class FakeAgent(BaseHTTPRequestHandler):
    # _ping_cache 留在类变量：codeHash + bunVersion 只计算缓存，跨 server 共享无害
    _ping_cache: dict[str, str] = {}

    @property
    def _srv(self) -> FakeServer:
        """类型收窄：self.server 是 BaseServer，但运行时必为 FakeServer（mypy 收窄）。"""
        return self.server  # ty: ignore[invalid-explicit-return]  # FakeServer 在 FakeAgent 之前定义

    def log_message(self, *args: object, **kwargs: object) -> None:
        return

    def _json(self, obj: dict) -> None:
        body = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        u = urlparse(self.path)
        if u.path == "/v1/ping":
            cache = FakeAgent._ping_cache
            got = cache.get("bun")
            if not got or got == "?":
                # 不把失败结果永久写进类缓存（xdist 负载下曾缓存 "?"，后续轮次
                # 节点被 bun mismatch 整台排除，race 用例退化成单节点必红）。
                bun = shutil.which("bun")
                if bun is not None:
                    for _attempt in range(3):
                        try:
                            ver = (
                                run_utf8([bun, "--version"], timeout=30, **_POPEN_NO_WINDOW)
                                .stdout.strip()
                                or "?"
                            )
                        except Exception:
                            ver = "?"
                        if ver != "?":
                            cache["bun"] = ver
                            break
                        # sleep-ok: 轮询步长（等的是「bun 版本已可问出」这个状态）
                        time.sleep(0.05)
                    else:
                        cache["bun"] = "?"
                else:
                    # 与 dispatch.bun_version(缺失) 的失败回落同 "?" → mm 门恒匹配
                    cache["bun"] = "?"
            if "codeHash" not in cache:
                cache["codeHash"] = common.codehash.compute_code_hash()
            self._json(
                {
                    "codeHash": cache["codeHash"],
                    "bunVersion": cache["bun"],
                    "cpus": 4,
                    "evalSupport": True,
                }
            )
        elif u.path == "/v1/task":
            q = {k: v[0] for k, v in parse_qs(u.query).items()}
            key = (int(q["stage"]), int(q["seed"]))
            with self._srv.fetch_lock:
                self._srv.fetch_n[key] = self._srv.fetch_n.get(key, 0) + 1
                if q.get("mode") == "eval":
                    self._srv.eval_fetches.append(
                        (str(q.get("iterId") or ""), key[0], key[1])
                    )
            self._srv.events.append(("dispatch", time.time(), key))
            # 重复派发 = 竞速副本：挂住 dup_hang 秒（慢节点 + 同步 agent 的不可中断路径）
            if self._srv.dup_hang > 0 and key in self._srv.dispatched:
                # sleep-ok: 夹具模拟的工作量：竞速副本在慢节点上挂住 dup_hang 秒
                time.sleep(self._srv.dup_hang)
            self._srv.dispatched.add(key)
            if key in self._srv.slow_first and key not in self._srv.slowed_once:
                self._srv.slowed_once.add(key)
                # 慢主副本窗口（**上限** 3.0s）：必须远大于「空闲槽走到竞速分支」的
                # 最坏墙钟延迟——派发循环无任务可派时按 all_settled.wait(0.5) 空转
                # （轮询粒度本身 0.5s），xdist/沙箱负载下首个竞速检查实测可晚至 +1s。
                # 0.4s 曾被整个睡过 → seed111 结算离场、竞速与采样两条证据通道都拿
                # 不到 → I9 flake（§31）。（v3.15 曾 2.0→0.4 并注释"判据不依赖窗长"
                # ——该断言是错的。）
                # 提前放行：同键第二个并发 fetch 到达 = 竞速副本已派出（被测性质已
                # 成立）→ 立即返回，整轮不陪睡满窗（正常路径单轮回到亚秒级）。回归
                # （竞速断）时无第二 fetch → 照旧睡满上限 → 断言红，只是红得慢些。
                deadline = time.time() + 3.0
                while time.time() < deadline:
                    if self._srv.fetch_n.get(key, 0) >= 2:
                        break
                    # sleep-ok: 轮询步长（等的是「第二份 fetch 已发生」这个状态）
                    time.sleep(0.05)
            gate = self._srv.eval_gate
            if q.get("mode") == "eval" and (gate is not None or self._srv.eval_delay > 0):
                self._srv.eval_dispatched.set()  # I7 栅栏：eval 已派发（首局即置位）
                if gate is not None:
                    # I7：把「eval 还在飞」变成**同步物**——handler 压在 gate 上不返回，
                    # 用例先断言「采集已回、eval 还活着」再放行（§46.4）。120s 只是用例
                    # 崩掉时的防御上界（正常路径由用例在断言后立即 set）。
                    gate.wait(timeout=120.0)
                if self._srv.eval_delay > 0:
                    # sleep-ok: 夹具模拟的工作量：I7 慢 eval（后台消化模拟）
                    time.sleep(self._srv.eval_delay)
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            body = _pack_container(*key, q["wver"], mode=q.get("mode"))
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self._json({"error": "nf"})

    def do_POST(self) -> None:
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self._srv.events.append(("weights", time.time(), ()))
        self._json({"cache": "kept"})


class _StubPpo:
    """I3/I4 集成桩：mock PPO 更新——编排测试（wave/eval 时机/熔断/停派发）不需要真 torch
    权重。只消费 chunks 数量并回可控 agg（kl 可调），stream 的 steps/chunks/waves 计数仍由
    其自身维护（trainer/stream.py _drain），本桩只决定「每次更新回什么指标」。

    backend 依赖接口（run_rollout_stream 的 backend 参数即注入点，默认 ppo_mod）：
      update / _ppo_load / load_episodes / chunk_episodes —— 按需实现。"""

    def __init__(self, kl: float = 0.01):
        self.kl = float(kl)
        self.updates = 0

    def update(self, model, opt, chunks, epochs, device, ckpt_path=None, **kw):
        self.updates += 1
        return {
            "kl": self.kl,
            "entropy": 1.0,
            "policy": 0.0,
            "value": 0.0,
            "mean_ret": 0.5,
            "gnorm": 1.0,
        }

    def _ppo_load(self, path, model, opt, rng) -> int:
        return 0  # 无 checkpoint 路径 → 轮内零结算走全盘更新分支

    def load_episodes(self, path, gamma=0.995, lam=0.95):
        # full-disk 回放路径（无 fresh settles 时）→ ep["obs"].shape[0] 即 steps
        return [{"obs": np.zeros(30, dtype=np.uint8)}]

    def chunk_episodes(self, eps, mb, rng=None):
        return list(eps)

    def load_episode_from_shard(self, shard_dir, gamma=0.995, lam=0.95):
        # stream._load_wave 只要求 ep["adv"]（做 wave 内归一化）；具体轨迹数值不重要
        # ——rollout 引擎的真实性由 tools/sim/export-rl-rollout.ts 的 TS 测试保证。
        return {"adv": np.zeros(1, dtype=np.float32)}


def _stub_local_rollout(spec) -> dict:
    """本地直跑桩（P0-3：入口收 spec；池不吃，见 e2e/conftest 的 NN_SERVE_POOL=0）。

    返回与 export-rl-rollout 报告同构的最小 summary（win_of / by_node 消费的字段），并写盘
    最小 shard 文件使 stream 的 `_shard_dir` 能检测到 obs.npy，避免 `_load_wave` 因目录空而跳过。
    """
    traj_dir, idx, task, wver = spec.traj_dir, spec.idx, spec.task, spec.wver
    si, sd = task
    out_dir = Path(traj_dir) / f"w{idx}" / f"rl_s{si}_seed{sd}"
    out_dir.mkdir(parents=True, exist_ok=True)
    # 写最小 obs.npy（30 steps × OBS_CHANNELS × 26×26 零数组）和 manifest.json
    np.save(str(out_dir / "obs.npy"), np.zeros((30, OBS_CHANNELS, BOARD, BOARD), dtype=np.uint8))
    np.save(str(out_dir / "scalars.npy"), np.zeros((30, SCALAR_DIM), dtype=np.float32))
    np.save(str(out_dir / "extra.npy"), np.zeros((30, POLICY_EXTRA_DIM), dtype=np.float32))
    for arr_name in ("a_move", "a_fire", "lp_move", "lp_fire", "value", "done", "mask"):
        arr = _synth_payload(30).get(arr_name)
        if arr is not None:
            np.save(str(out_dir / f"{arr_name}.npy"), arr)
    (out_dir / "manifest.json").write_text(
        json.dumps(
            {
                "wver": wver,
                "stage": si,
                "seed": sd,
                "nSamples": 30,
                "ticks": 900,
                "outcome": "stage_clear",
                "score": 0.4,
            }
        ),
        encoding="utf-8",
    )
    return {
        "node": "local",
        "wver": wver,
        "stage": si,
        "seed": sd,
        "games": 1,
        "outcomes": {"stage_clear": 1},
        "totalSamples": 30,
        "totalTicks": 900,
        "scoreList": [0.5],
        "dimLists": {},
        "elapsedSec": 0.01,
        "_dir": str(out_dir),
    }


def _itest_env(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> tuple[FakeServer, Path, dict, types.SimpleNamespace, str]:
    """为集成子测试拉起 FakeServer + 本地直跑打桩。调用方负责 try/finally 关闭 server。"""
    weights = tmp_path / "weights.json"
    # 哑权重内容**必须每个用例唯一**：`wver` = 文件指纹（`weights_fingerprint`），而
    # `_WEIGHTS_PUSHED` 是**进程内跨用例**的账本（键 `(kind, wver)`）——内容全同则后一个
    # 用例（或前一个用例**仍在途的收尾线程**）会让本轮的权重下发走 “kept / reuse … skip
    # POST”，于是「本轮真的下发过权重」这类断言退化成对**用例执行顺序**的断言
    # （docs/nn/engineering.md §13：门禁里那条随机 flake）。键不同就与线程时序无关。
    weights.write_text(json.dumps({"stub": True, "case": tmp_path.name}))
    # 账本清零保留作双保险（内容唯一已使撞键不可能）：防「手写同内容」的新用例把这个坑带回来。
    common.distribution.weights_push_cache_reset()
    _set(monkeypatch, _rdispatch, run_local_rollout=_stub_local_rollout)
    srv = FakeServer(("127.0.0.1", 0), FakeAgent)
    serve_fast(srv).start()
    cfg = {
        "nodes": [
            {
                "id": "fake",
                "url": f"http://127.0.0.1:{srv.server_address[1]}",
                "authKey": "",
                "concurrency": 4,
                "enabled": True,
            }
        ],
        "policy": {
            "taskTimeoutSec": 60,
            "queueWindowSec": 120,
            "statusTimeoutSec": 3,
            "agentRescanSec": 1,
        },
    }
    args = types.SimpleNamespace(workers=4, max_ticks=300, difficulty="hard")
    bun = shutil.which("bun") or "bun-stub"
    return srv, weights, cfg, args, bun


def test_it_queue_normal(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    srv, WEIGHTS, cfg, args, bun = _itest_env(monkeypatch, tmp_path)
    try:
        traj = tmp_path / "i1"
        traj.mkdir()
        drained_ts, result_ts = [], []
        rep = run_rollout_queue(
            DispatchSpec(
                bun=bun,
                rl_path=str(WEIGHTS),
                traj_dir=traj,
                pairs=[(0, 111), (3, 222)],
                args=args,
                cfg=cfg,
                iter_id="i1.1",
                local_slots_max=0,
                on_result=lambda _s: result_ts.append(time.time()),
                on_queue_drained=lambda: drained_ts.append(time.time()),
            )
        )
        wts = [t for kind, t, _x in srv.events if kind == "weights"]
        disp_pairs = {p for kind, _t, p in srv.events if kind == "dispatch"}
        node_disp = [t for kind, t, _x in srv.events if kind == "dispatch"]
        assert rep.get("missing") == [] and rep["games"] == 2, "I1 settled fully"
        assert rep.get("dist_phase_sec") is not None, "I1 dist_phase_sec present"
        assert len(drained_ts) == 1, f"I1 queue-drained fired once (got {len(drained_ts)})"
        # 【2026-09-21 修订】原断言 `drained_ts[0] > wts[0]` 与本代码性质不符：本地槽是**复用**
        # 的（`cap_full = max(1, min(workers, n_tasks))` ⇒ local_slots_max=0 也有 2 条本地
        # 腿），2 局 × 0.01s 能在后台 `weights-push` 仍**在途**时就清空队列 ⇒ 与 I3 同一条
        # 竞态（2026-09-20 已在 I3 下标明）。实测：同一份代码连跑 6 次，2 次红（≈1/3 flake，
        # 与任何改动无关）——§97 同族。真正有结构保证、且断言它才有回归价值的是：**节点采样
        # 派发晚于其权重落地**（节点 worker 线程在 POST 成功后才孵化，
        # `trainer/dispatch.py::_push_need_and_spawn`）。
        assert not node_disp or (bool(wts) and wts[0] < node_disp[0]), ("I1 node sampling task dispatched only after weights pushed "
            f"[weights_events={len(wts)} first={wts[0] if wts else None} "
            f"first_node_dispatch={node_disp[0] if node_disp else None} "
            f"drained={drained_ts[0] if drained_ts else None}]")
        assert disp_pairs == {(0, 111), (3, 222)}, "I1 all pairs still dispatched"
        assert rep["dist"]["offPlanShards"] == 0, "I1 no off-plan shards"
    finally:
        srv.shutdown()


def test_it_halt_preset(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    srv, WEIGHTS, cfg, args, bun = _itest_env(monkeypatch, tmp_path)
    try:
        traj = tmp_path / "i2"
        traj.mkdir()
        ev = threading.Event()
        ev.set()
        calls = []
        rep2 = run_rollout_queue(
            DispatchSpec(
                bun=bun,
                rl_path=str(WEIGHTS),
                traj_dir=traj,
                pairs=[(0, 111), (3, 222)],
                args=args,
                cfg=cfg,
                iter_id="i2.2",
                local_slots_max=0,
                halt_event=ev,
                on_queue_drained=lambda: calls.append(1),
            )
        )
        assert rep2.get("halt_aborted") is True, "I2 halt_aborted flagged"
        assert len(rep2["missing"]) == 2 and rep2["games"] == 0, "I2 nothing dispatched/settled"
        assert calls == [], "I2 queue-drained NOT fired under pre-set halt"
    finally:
        srv.shutdown()


def test_it_stream_local_loser_retire(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """I3b：**本地**竞速副本输给节点时（`dup settle … node=local — dropped (+retired …)`），
    采集与流式训练必须照常收官。

    背景（2026-09-20）：门禁一次 `-n 12` 下 `test_it_stream_smoke` 报
    `RuntimeError: stream collector failed: [Errno 2] No such file or directory:
    '…/i3/w2/rl_s0_seed111'`，同轮日志里正好有
    `dup settle s0/seed111 node=local — dropped (+retired …/i3/w2/rl_s0_seed111)` ——
    看起来像「retire 本地目录 × collector 还在用」的竞态。

    这条路径**整套测试此前从未跑到过**：正常时序下本地副本总是先结算
    （`tail-race node=local` → 节点副本变 `fanout copy` 输家，retire 的是
    `dist/<nd>/rl_sX_seedY`），本地做输家需要节点比本地快。本用例把本地 stub
    拖慢来**确定性**地制造它：慢 0.35s ⇒ 节点主副本先结算 ⇒ 本地副本
    `dup settle node=local`，retire 的 victim 是 `w{idx}/rl_sX_seedY`（本地布局）。

    判据：retire 行确实出现（分支被走到）＋ 本轮 4 局全部训练结算、无异常。
    2026-09-20 实测：该分支下 collector 正常收官 —— 故「retire 竞态」**未被证实**；
    这条用例把该分支钉住，避免它再次无人覆盖。
    """
    srv, WEIGHTS, cfg, args, bun = _itest_env(monkeypatch, tmp_path)
    # 捕获调度行：既给断言当证据，也保留原始 log 行为（诊断价值不减）。
    lines: list[str] = []
    _real_log = _rdispatch.log

    def _capture_log(msg: str) -> None:
        lines.append(msg)
        _real_log(msg)

    _set(monkeypatch, _rdispatch, log=_capture_log)

    def _slow_stub(spec) -> dict:
        # 赌的是**相对快慢**（节点那侧是即时假服务），不是「等对方先跑」；
        # sleep-ok: 夹具模拟的工作量：让本地 worker 比节点慢一拍（制造本地做 dup 输家）
        time.sleep(0.35)
        return _stub_local_rollout(spec)

    _set(monkeypatch, _rdispatch, run_local_rollout=_slow_stub)
    try:
        traj = tmp_path / "i3b"
        traj.mkdir()
        stub3b = _StubPpo(kl=1e-12)
        cfg3b = json.loads(json.dumps(cfg))
        cfg3b["policy"]["streamWaveGames"] = 2
        cfg3b["policy"]["streamKlCap"] = 1e12
        err: BaseException | None = None

        def _on_collect_done():
            th = threading.Thread(target=lambda: None)
            th.start()
            return th

        try:
            rep3b = _run_rollout_stream(
                StreamRunSpec(
                    bun=bun,
                    rl_path=str(WEIGHTS),
                    traj_dir=traj,
                    pairs=[(0, 111), (0, 222), (1, 333), (1, 444)],
                    args=types.SimpleNamespace(**{**vars(args), "epochs": 1, "mb": 64}),
                    cfg=cfg3b,
                    iter_id="i3b.3",
                    model=None,
                    opt=None,
                    device="cpu",
                    on_collect_done=_on_collect_done,
                    backend=cast(RolloutBackend, stub3b),
                )
            )
        except BaseException as e:  # 回归证据：任何异常（含 BaseException）都要留成断言失败
            rep3b = None
            err = e
        # 输家的结算/retire 发生在**被放弃的 daemon worker 线程**里（tail-join 0s 后
        # 主轮已收官）——必须等它落地，否则断言与 retire 行赛跑（实测首版即踩）。
        deadline = time.time() + 5.0
        while time.time() < deadline and not any("retired" in ln for ln in lines):
            # sleep-ok: 轮询步长（等的是「retire 行已落日志」这个状态，5s 只当挂起兜底）
            time.sleep(0.02)
        retired = [ln for ln in lines if "retired" in ln]
        local_retired = [ln for ln in retired if "node=local" in ln]
        assert err is None, f"I3b collector 未抛（got {err!r}）"
        assert bool(local_retired), f"I3b 本地副本做了 dup 输家并 retire 本地 shard 目录（got {retired}）"
        assert all("/dist/" not in ln for ln in local_retired), f"I3b retire 的是本地布局 w{{idx}}/rl_sX_seedY（got {local_retired}）"
        if rep3b is not None:
            sm3b = rep3b.pop("_stream")
            assert rep3b["games"] == 4 and sm3b["waves"] >= 1, "I3b 4 局全部训练结算"
            assert sm3b["halted"] is False, "I3b 无熔断"
    finally:
        srv.shutdown()


def test_it_stream_smoke(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    srv, WEIGHTS, cfg, args, bun = _itest_env(monkeypatch, tmp_path)
    try:
        traj = tmp_path / "i3"
        traj.mkdir()
        stub3 = _StubPpo(kl=1e-12)
        cfg3 = json.loads(json.dumps(cfg))
        cfg3["policy"]["streamWaveGames"] = 2
        cfg3["policy"]["streamKlCap"] = 1e12
        fired = []

        def on_collect_done():
            fired.append(time.time())
            th = threading.Thread(target=lambda: None)
            th.start()
            return th

        rep3 = _run_rollout_stream(
            StreamRunSpec(
                bun=bun,
                rl_path=str(WEIGHTS),
                traj_dir=traj,
                pairs=[(0, 111), (0, 222), (1, 333), (1, 444)],
                args=types.SimpleNamespace(**{**vars(args), "epochs": 1, "mb": 64}),
                cfg=cfg3,
                iter_id="i3.3",
                model=None,
                opt=None,
                device="cpu",
                on_collect_done=on_collect_done,
                backend=cast(RolloutBackend, stub3),
            )
        )
        sm = rep3.pop("_stream")
        assert rep3["games"] == 4 and sm["waves"] >= 1, "I3 streamed round trained"
        assert stub3.updates >= 1, f"I3 stub PPO invoked for waves ({stub3.updates})"
        assert sm["halted"] is False and sm["dropped_games"] == 0, "I3 no halt (cap high)"
        assert len(fired) == 1, f"I3 eval fired exactly once (got {len(fired)})"
        wts3 = [t for kind, t, _x in srv.events if kind == "weights"]
        node_disp = [t for kind, t, _x in srv.events if kind == "dispatch"]
        # 【2026-09-20 修订】原断言是「eval 晚于节点权重 POST」，而那不是本代码的性质：
        # 本地槽是**复用**的，2 条本地腿 0.01s/局就能跑完 4 局 ⇒ 队列在后台 `weights-push`
        # 仍**在途**时就清空（实测 push 落后 drain 19ms、`byNode={"local": 4}`）——§97 那句
        # 「local_slots=2 < 4 ⇒ 队列只能靠节点线程清空」被实测推翻。真实契约见
        # `trainer/stream.py` 文档串：清空 = 「任务已交到节点/本地线程」；干净评估另走自己的
        # kind='eval' 权重握手（`trainer/eval_dispatch.py`），不依赖这条 rollout POST 的完成。
        # 有结构保证的是这一条（断言它才有回归价值）：**节点采样派发**晚于其权重落地
        # ——节点 worker 线程在 POST 成功后才孵化（`trainer/dispatch.py::_push_need_and_spawn`）。
        assert not node_disp or (bool(wts3) and wts3[0] < node_disp[0]), ("I3 node sampling task dispatched only after weights pushed "
            f"[weights_events={len(wts3)} first={wts3[0] if wts3 else None} "
            f"first_node_dispatch={node_disp[0] if node_disp else None} "
            f"eval_fired={fired[0] if fired else None}]")
        assert "_eval_thread" in rep3, "I3 eval thread returned via report"
    finally:
        srv.shutdown()


def test_it_stream_halt(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    srv, WEIGHTS, cfg, args, bun = _itest_env(monkeypatch, tmp_path)
    try:
        traj = tmp_path / "i4"
        traj.mkdir()
        stub4 = _StubPpo(kl=1e6)
        cfg4 = json.loads(json.dumps(cfg))
        cfg4["policy"]["streamWaveGames"] = 2
        cfg4["policy"]["streamKlCap"] = 1e-6
        rep4 = _run_rollout_stream(
            StreamRunSpec(
                bun=bun,
                rl_path=str(WEIGHTS),
                traj_dir=traj,
                pairs=[(0, 111), (0, 222), (1, 333), (1, 444)],
                args=types.SimpleNamespace(**{**vars(args), "epochs": 1, "mb": 64}),
                cfg=cfg4,
                iter_id="i4.4",
                model=None,
                opt=None,
                device="cpu",
                on_collect_done=None,
                backend=cast(RolloutBackend, stub4),
            )
        )
        sm4 = rep4.pop("_stream")
        assert sm4["halted"] is True, f"I4 halted (cum_kl={sm4['kl_cum']:.1f})"
        assert sm4["waves"] >= 1 and "_eval_thread" not in rep4, "I4 coherent without eval cb"
    finally:
        srv.shutdown()


def test_it_local_suspend(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    srv, WEIGHTS, cfg, args, bun = _itest_env(monkeypatch, tmp_path)
    try:
        pairs5 = [(0, 111), (3, 222)]
        traj = tmp_path / "i5a"
        traj.mkdir()
        susp = threading.Event()
        susp.set()
        rep5a = run_rollout_queue(
            DispatchSpec(
                bun=bun,
                rl_path=str(WEIGHTS),
                traj_dir=traj,
                pairs=pairs5,
                args=args,
                cfg=cfg,
                iter_id="i5.51",
                local_slots_max=2,
                local_suspend=susp,
            )
        )
        assert rep5a["games"] == 2 and "local" not in rep5a["dist"]["nodes"], f"I5 suspended -> zero local settlements (byNode={rep5a['dist']['nodes']})"
        traj = tmp_path / "i5b"
        traj.mkdir()
        # 2026-09-29（§46 满机 flake 复现）：I5b 断言「本机**拥有**头部任务」，但竞速道
        # （§2026-09-16 裁定：不判快慢、无 dup 上限、先返回者结算）可以把**任何**
        # in-flight 任务复制到节点上——包括本机保留段里的头任务（保留段只挡队列出队
        # `src = head_tasks or pending`，不挡竞速道）。两份都是桩，谁先返回纯看线程调度
        # ⇒ byNode 是硬币：满机全量（load≈20）实测红过 `{'local': 1, 'fake': 1}`
        # （本机副本后到 → dup settle 丢弃）。这里给竞速副本一个确定性的劣势（既有夹具
        # 旋钮，与 test_volume_e2e「副本略慢 ⇒ 主副本赢」同一用法）：主副本（本机）稳赢，
        # 竞速道照旧被触发（dup 仍会派发，只是不再与断言赛跑）。
        srv.dup_hang = 0.5
        rep5b = run_rollout_queue(
            DispatchSpec(
                bun=bun,
                rl_path=str(WEIGHTS),
                traj_dir=traj,
                pairs=pairs5,
                args=args,
                cfg=cfg,
                iter_id="i5.52",
                local_slots_max=2,
            )
        )
        assert rep5b["games"] == 2 and rep5b["dist"]["nodes"] == {"local": 2}, f"I5b no-suspend -> local owns head tasks ({rep5b['dist']['nodes']})"
    finally:
        srv.shutdown()


def test_it_longtail_race(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """I6：慢任务被空闲槽竞速复制（dispatches≥2），整轮不被慢副本拖死。

    2026-09-20：本用例原为**单节点**配置——而 `pick_race_target` 的规则是「nd_id 已
    持有该任务则不派回（每节点每任务最多 1 份）」（trainer/queue_local.py:411）。单节点下
    两个 worker 的 nd_id 都是 "fake"，慢任务的 inflight_nodes 也只含 "fake" ⇒ 竞速
    条件恒假，**race lane 永不触发**（实测 dispatches 恒=1）。这与 v3.14 竞速测试同源
    （该用例当时靠加第二个节点修好，注释见下）：本用例补同款第二节点。
    此前该断言一直是**静默 FAIL**（check() 只聚合不抛错），故未暴露。
    """
    srv, WEIGHTS, cfg, args, bun = _itest_env(monkeypatch, tmp_path)
    try:
        traj = tmp_path / "i6"
        traj.mkdir()
        srv.slow_first = {(0, 111)}
        srv.slowed_once = set()
        t0 = time.time()
        cfg["nodes"].append(
            {
                "id": "fake2",
                "url": f"http://127.0.0.1:{srv.server_address[1]}",
                "authKey": "",
                "concurrency": 4,
                "enabled": True,
            }
        )
        rep6 = run_rollout_queue(
            DispatchSpec(
                bun=bun,
                rl_path=str(WEIGHTS),
                traj_dir=traj,
                pairs=[(0, 111), (3, 222)],
                args=args,
                cfg=cfg,
                iter_id="i6.6",
                local_slots_max=0,
            )
        )
        took6 = time.time() - t0
        n_slow_disp = sum(1 for kind, _t, p in srv.events if kind == "dispatch" and p == (0, 111))
        assert rep6["games"] == 2 and rep6["missing"] == [], "I6 long-tail race settled all"
        assert n_slow_disp >= 2, f"I6 slow task re-raced by idle slot (dispatches={n_slow_disp})"
        assert took6 < 40.0, f"I6 round not stalled on slow copy ({took6:.1f}s)"
    finally:
        srv.slow_first = set()
        srv.slowed_once = set()
        srv.shutdown()


def test_it_eval_deferred(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import trainer.eval_dispatch as ed

    srv, WEIGHTS, cfg, args, bun = _itest_env(monkeypatch, tmp_path)
    try:
        traj = tmp_path / "i7"
        traj.mkdir()
        # 「eval 还在飞」用**同步物**保证（§46.4）：FakeServer 把 eval 局的 handler 按在
        # `eval_gate` 上不返回，用例等采集跑完并断言后再放行。旧版靠 `eval_delay` 与
        # 采集墙钟竞速——负载下采集被拉长到 eval 轮之后 ⇒ `is_alive()` 假红（2026-10-02
        # 全量 -n 12 + 外部负载实测；单跑恒绿）。
        srv.eval_gate = threading.Event()
        args_eval = types.SimpleNamespace(
            **{**vars(args), "eval_games_per_stage": 2, "eval_stages": "0-2"}
        )
        eval_th = threading.Thread(
            target=lambda: ed.dispatch_eval_round(EvalDispatchSpec(
                bun, str(WEIGHTS), traj, args_eval, cfg, "i7.e", 10
            )),
            daemon=True,
            name="eval-it10",
        )
        # 先 clear 再 start：若 eval 线程在主线程 clear 之前就完成首局派发（负载下
        # 主线程可能被调度延迟数秒），事件会被「先置位后清除」抹掉 → 假红（§31 同族
        # 的墙钟 flake）。clear 在前，置位必属真实派发。
        srv.eval_dispatched.clear()
        eval_th.start()
        # 等待上界 30s：正常 ~10-100ms，但 eval 线程要走完 ping→POST 权重→worker
        # 孵化→首局 fetch 全链路，xdist/沙箱负载下可被拉长数十倍——3s 曾是同族 flake 点。
        if not srv.eval_dispatched.wait(timeout=30.0):
            raise AssertionError("I7 eval round never dispatched a game")
        t_collect = time.time()
        rep7 = run_rollout_queue(
            DispatchSpec(
                bun=bun,
                rl_path=str(WEIGHTS),
                traj_dir=traj,
                pairs=[(0, 111), (3, 222)],
                args=args,
                cfg=cfg,
                iter_id="i7.9",
                local_slots_max=0,
            )
        )
        t_collect = round(time.time() - t_collect, 1)
        assert rep7["games"] == 2 and rep7["missing"] == [], f"I7 collection completes while slow eval in flight ({t_collect}s)"
        assert eval_th.is_alive(), "I7 slow eval still running afterwards (deferred to background)"
        srv.eval_gate.set()  # 放行：eval 局现在结算；join 证明它在后台真的收了尾
        eval_th.join(timeout=45)
    finally:
        if srv.eval_gate is not None:
            srv.eval_gate.set()  # 断言失败也别把 handler 按满 120s
        srv.shutdown()


def test_it_eval_post_ppo_weights(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """P0 回归：延迟派发评估的是归档 W(M)（标权重轮 M），不是活指针。

    旧语义在第 N 轮派发读活指针（= W(N-1)）却标 itN；新语义第 N 轮为 W(N-1)
    派发，读不可变归档。本用例把活指针与归档写成不同字节：若实现回退到读活
    指针，行 wver 即与归档指纹分叉，测试变红。
    """
    from trainer.loop_eval import EvalSupport, EvalSupportHost

    srv, WEIGHTS, cfg, args, bun = _itest_env(monkeypatch, tmp_path)
    try:
        traj = tmp_path / "i10"
        traj.mkdir()
        bak = tmp_path / "bak"
        bak.mkdir()
        WEIGHTS.write_text('{"w": 6}')  # 活指针 = W6（模拟第 6 轮 PPO 尚未覆盖…实为已前移态）
        arch5 = bak / "x.it5.20260101-000000.json"
        arch5.write_text('{"w": 5}')  # 归档 W5：派发必须读这份
        cfg["policy"]["evalLocalSlots"] = 0  # 纯远端断言，不跑本机直跑
        a = types.SimpleNamespace(
            **{
                **vars(args),
                "mode": "per-tick",
                "out": str(WEIGHTS),
                "backup_dir": str(bak),
                "backup_prefix": "x",
                "eval_games_per_stage": 1,
                "eval_stages": "0-1",
                "eval_window_sec": 120,
                "smoke": False,
            }
        )
        host = types.SimpleNamespace(
            args=a,
            bun=bun,
            traj_dir=traj / "it6",
            traj_root=traj,
            jsonl_path=traj / "training_log.jsonl",
            report={"winRate": 0.5},
            last_dist_cfg=cfg,
            eval_thread=None,
            eval_gate=None,
            _eval_on_round=lambda m: m % 5 == 0,
        )
        host.traj_dir.mkdir(parents=True)

        def land_handles(thread, gate) -> None:
            host.eval_thread = thread
            host.eval_gate = gate

        host.land_eval_handles = land_handles
        ts = EvalSupport(cast(EvalSupportHost, host))
        ts.dispatch_delayed_eval(6, cfg)
        eval_thread = host.eval_thread
        assert eval_thread is not None, "I10 delayed eval dispatched for round 6"
        eval_thread.join(timeout=120)
        fp5 = common.distribution.weights_fingerprint(str(arch5))
        fp6 = common.distribution.weights_fingerprint(str(WEIGHTS))
        assert fp5 != fp6, "I10 fixture sanity: archive/live bytes differ"
        rows = [
            json.loads(line)
            for line in (traj / "eval_log.jsonl").read_text(encoding="utf-8").splitlines()
            if '"event": "eval"' in line
        ]
        assert len(rows) == 2, f"I10 2 eval games landed (got {len(rows)})"
        assert all(r["iter"] == 5 for r in rows), "I10 rows labeled weights-round 5"
        assert all(r["wver"] == fp5[:16] for r in rows), "I10 rows ran archive W5 bytes (not live pointer)"
    finally:
        srv.shutdown()


# ─────────────────── 混跑：集群 rollout × eval（§113，2026-11-04） ───────────────────


def _eval_course_args(base: types.SimpleNamespace, course: str, **over) -> types.SimpleNamespace:
    """一堂课的 in-loop eval args：课程身份 + 固定语料范围。

    `course_frozen_bytes` 是 `course_fp_for_args` 的字节源（生产由 `course_from_args` 落）。
    A/B 两课只差它 —— 若冻结按**进程**而不是按课（§113 前的实现），两课会同生共死。
    """
    ns = types.SimpleNamespace(
        **{
            **vars(base),
            "course": course,
            "course_obj": types.SimpleNamespace(name=course, stage_json=lambda _s: None),
            "course_frozen_bytes": json.dumps({"course": course}).encode("utf-8"),
            "eval_games_per_stage": 1,
            "eval_stages": "0-2",
            "eval_window_sec": 120,
            "total_stages": 3,
        }
    )
    for k, v in over.items():
        setattr(ns, k, v)
    return ns


def _wait_until(pred, *, timeout: float = 30.0) -> bool:
    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return True
        # sleep-ok: 轮询步长（等的是谓词/状态，超时只当挂起兜底）
        time.sleep(0.02)
    return bool(pred())


def _eval_fetches(srv: FakeServer, tag: str) -> list[tuple[str, int, int]]:
    """该课程 eval 轮的 `/v1/task` 派发流水。

    派发器把 iterId 记为 `{tag}ev`（`worker/eval_local.EVAL_ITER_SUFFIX`：eval 与采集
    在 agent 结果缓存里键空间隔离），所以比的是带后缀的全名，不是裸 tag。
    """
    from worker.eval_local import EVAL_ITER_SUFFIX

    want = f"{tag}{EVAL_ITER_SUFFIX}"
    return [f for f in srv.eval_fetches if f[0] == want]


def _eval_ledger(path: Path) -> tuple[list[dict], list[dict]]:
    """(逐局行, summary 行)——判据只读结构化账本，不碰日志文本。"""
    if not path.exists():  # 第一局落账前账本还不存在（= 一行都没有）
        return [], []
    rows = [json.loads(ln) for ln in path.read_text(encoding="utf-8").splitlines() if ln.strip()]
    return (
        [r for r in rows if r.get("event") == "eval"],
        [r for r in rows if r.get("event") == "eval_summary"],
    )


def test_it_mixed_cluster_rollout_only_freezes_own_course_eval(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """集群混跑：A 课 rollout 与 B 课 eval 在同一节点并行；A 的新 eval 局冻结、B 照常。

    用户口径（plan/cloud-pool-cross-round.plan.md）：rollout 绝对优先，但冻结只停**它自己
    那门课**的新 eval 投递——旧实现冻结整个进程，两门课交替采集时任一课采集都把另一门课
    的 eval 一起停掉（z7-maze-v2/kill 实测冻结覆盖 75% 墙钟，§113）。

    本用例在 e2e 层走**真链路**：真 `dispatch_eval_bg`（in-loop 同一入口，`local_fallback_only`）
    + 真 `run_rollout_queue` + 真 HTTP 假集群节点；冻结作用域 = 生产 `step_rollout` 的
    `eval_gate().rollout(course_fp_for_args(args))`。判据全在结构化面上：
    `/v1/task` 的 eval 派发流水（按 iterId 归因）、`eval_log.jsonl` 的逐局行与 summary。

    钉住三件事：
      ① B 课 eval 在 A 课冻结期间**完整收工**（3 局落账、summary settled/dropped=0）；
      ② A 课 rollout 与 B 课**在飞** eval 局同节点并行（B 的 handler 被按在飞，rollout 照常跑完）；
      ③ A 课冻结期 0 局派出、0 行落账；解冻后同一轮收工（3 局、summary 完整）。
    """
    import trainer.eval_dispatch as ed
    from worker.cmd import course_fp_for_args
    from worker.eval_arbiter import eval_arbiter
    from worker.eval_gate import eval_gate

    srv, _WEIGHTS, cfg, args, bun = _itest_env(monkeypatch, tmp_path)
    # 节点 id 每用例唯一：eval 执行池按节点 id 生长且**只增不缩**（worker/eval_exec.py 的
    # grow-only 池），与套件其它 e2e 共用 "fake" 会让并发线程数被前序用例左右（判据就会
    # 变成「执行顺序」的断言）。
    nid = f"mix-{tmp_path.name}"
    cfg["nodes"][0]["id"] = nid
    cfg["policy"]["evalLocalSlots"] = 0  # 纯远端：本机兜底腿另有专门用例

    w_a = tmp_path / "wa" / "weights.json"
    w_b = tmp_path / "wb" / "weights.json"
    w_a.parent.mkdir()
    w_b.parent.mkdir()
    w_a.write_text('{"course": "a"}', encoding="utf-8")
    w_b.write_text('{"course": "b"}', encoding="utf-8")
    # eval 账本落 `<traj>/../eval_log.jsonl` ⇒ 两课各用一层自己的父目录（否则同册）。
    traj_a = tmp_path / "ta" / "it7"
    traj_b = tmp_path / "tb" / "it8"
    traj_a.mkdir(parents=True)
    traj_b.mkdir(parents=True)
    log_a = traj_a.parent / "eval_log.jsonl"
    log_b = traj_b.parent / "eval_log.jsonl"
    args_a = _eval_course_args(args, "course-a")
    args_b = _eval_course_args(args, "course-b")
    fp_a, fp_b = course_fp_for_args(args_a), course_fp_for_args(args_b)
    assert fp_a and fp_b and fp_a != fp_b, "夹具前提：两门课的课程身份必须不同"

    gate = eval_gate()
    gate.begin_rollout(fp_a)
    th_a: threading.Thread | None = None
    th_b: threading.Thread | None = None
    try:
        # A 课 eval 先登记（冻结中）：轮会活着等，但一局都不该派出去。
        th_a = ed.dispatch_eval_bg(EvalDispatchSpec(
            bun, str(w_a), traj_a, args_a, cfg, "mix.a", 7, local_fallback_only=True
        ))
        assert _wait_until(
            lambda: eval_arbiter().active_for(fp_a) > 0
        ), "A 课的 eval 轮没有登记（等不到 active_for > 0）"

        # B 课 eval：同集群同节点，3 局全部**按在飞**（handler 压在 `srv.eval_gate` 上）。
        srv.eval_gate = threading.Event()
        th_b = ed.dispatch_eval_bg(EvalDispatchSpec(
            bun, str(w_b), traj_b, args_b, cfg, "mix.b", 8, local_fallback_only=True
        ))
        assert _wait_until(lambda: len(_eval_fetches(srv, "mix.b")) == 3), (
            f"B 课 3 局没有全部派出：{srv.eval_fetches}"
        )

        # —— 真混跑：A 的 rollout 在 B 的 3 局 eval 仍在飞时跑完整轮 ——
        rep = run_rollout_queue(
            DispatchSpec(
                bun=bun, rl_path=str(w_a), traj_dir=traj_a, pairs=[(0, 111), (3, 222)], args=args_a, cfg=cfg, iter_id="mix.7",
                local_slots_max=0,
            )
        )
        assert rep["games"] == 2 and rep["missing"] == [], "混跑：A 课 rollout 2 局全结算"
        assert th_b.is_alive(), "混跑：B 课 eval 在 rollout 收尾时仍在飞（同节点并行）"
        assert _eval_fetches(srv, "mix.a") == [], f"冻结期 A 课 0 局派出：{srv.eval_fetches}"
        assert _eval_ledger(log_a)[0] == [], "冻结期 A 课 0 行落账"

        # 放行在飞局：它们照常落账（rollout 只冻结**新投递**，不撤销在飞局）。
        srv.eval_gate.set()
        th_b.join(timeout=60)
        assert not th_b.is_alive(), "B 课 eval 轮收工"
        rows_b, summ_b = _eval_ledger(log_b)
        assert len(rows_b) == 3, f"B 课 3 局落账（got {len(rows_b)}）"
        assert (bool(summ_b)
            and summ_b[-1]["games"] == 3
            and summ_b[-1]["dropped"] == 0
            and summ_b[-1]["close_reason"] == "settled"
            and summ_b[-1]["course_fp"] == fp_b
            and summ_b[-1]["nodes"] == {nid: 3}), f"B 课 summary 完整收工：{summ_b[-1] if summ_b else None}"
        # 冻结仍是**按课**的：B 收工时 A 仍 0 局（进程级冻结的实现里这不可能发生）。
        assert _eval_ledger(log_a)[0] == [], "B 收工时 A 课仍被冻结"
        assert [r["node"] for r in rows_b] == [nid] * 3, "B 课 3 局都由集群节点结算"

        # —— 解冻：A 课同一轮继续领牌，收工读数完整 ——
        gate.end_rollout(fp_a)
        th_a.join(timeout=60)
        assert not th_a.is_alive(), "解冻后 A 课 eval 收工"
        a_fetches = _eval_fetches(srv, "mix.a")
        assert len(a_fetches) == 3, f"解冻后 A 课 3 局派出（got {len(a_fetches)}）"
        rows_a, summ_a = _eval_ledger(log_a)
        assert len(rows_a) == 3, f"A 课 3 局落账（got {len(rows_a)}）"
        assert (bool(summ_a)
            and summ_a[-1]["games"] == 3
            and summ_a[-1]["dropped"] == 0
            and summ_a[-1]["close_reason"] == "settled"
            and summ_a[-1]["course_fp"] == fp_a
            and summ_a[-1]["nodes"] == {nid: 3}), f"A 课 summary 完整收工：{summ_a[-1] if summ_a else None}"
    finally:
        if srv.eval_gate is not None:
            srv.eval_gate.set()  # 断言失败也别把 handler 按满 120s
        gate.end_rollout(fp_a)
        for th in (th_a, th_b):
            if th is not None:
                th.join(timeout=60)
        srv.shutdown()


def test_it_mixed_cluster_rollout_pauses_new_eval_grants_but_keeps_inflight(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """集群混跑：rollout 只冻结 eval 的**新投递** —— 在飞局不撤销、待办局等解冻。

    4 局 eval、节点 2 槽 ⇒ 恰好 2 局在飞 + 2 局待办。A 课 rollout 与它们抢同一节点：
      · 冻结期 pending 的 2 局**一局都不派**（`/v1/task` 的 eval 流水停在 2）；
      · 已在飞的 2 局不被 rollout 撤销：放行 handler 后照常落账；
      · rollout 收尾、解冻后同一批池线程继续领牌 ⇒ 4 局全落、summary settled/dropped=0。

    与上一条的分工：那条钉「冻结按课 + 兄弟课不受影响」；这条钉「冻结的粒度只到新投递」，
    即 §113 的用户口径原文「在飞 eval 局不动，只停止派发新的 eval 局」。
    """
    import trainer.eval_dispatch as ed
    from worker.cmd import course_fp_for_args
    from worker.eval_gate import eval_gate

    srv, _WEIGHTS, cfg, args, bun = _itest_env(monkeypatch, tmp_path)
    nid = f"mix2-{tmp_path.name}"
    cfg["nodes"][0]["id"] = nid
    cfg["nodes"][0]["concurrency"] = 2  # 2 槽 ⇒ 2 局在飞、2 局留在 pending
    cfg["policy"]["evalLocalSlots"] = 0

    w_a = tmp_path / "w" / "weights.json"
    w_a.parent.mkdir()
    w_a.write_text('{"course": "a"}', encoding="utf-8")
    traj_a = tmp_path / "ta" / "it7"
    traj_a.mkdir(parents=True)
    log_a = traj_a.parent / "eval_log.jsonl"
    args_a = _eval_course_args(args, "course-a", eval_stages="0-3")  # 4 局
    fp_a = course_fp_for_args(args_a)
    assert fp_a

    gate = eval_gate()
    froze = False
    th: threading.Thread | None = None
    try:
        # 先让 2 局**真在飞**（handler 压在 `srv.eval_gate` 上），再起冻结 —— 本用例测的是
        # 冻结**中途**落下的语义，冻结若发生在派发前，轮会直接 arm 成 paused（上一条已覆盖）。
        srv.eval_gate = threading.Event()
        th = ed.dispatch_eval_bg(EvalDispatchSpec(
            bun, str(w_a), traj_a, args_a, cfg, "mix2.a", 7, local_fallback_only=True
        ))
        assert _wait_until(lambda: len(_eval_fetches(srv, "mix2.a")) == 2), (
            f"2 槽应有 2 局在飞：{srv.eval_fetches}"
        )
        gate.begin_rollout(fp_a)
        froze = True

        # —— 混跑：在飞局仍被按着，rollout 跑完整轮 ——
        rep = run_rollout_queue(
            DispatchSpec(
                bun=bun, rl_path=str(w_a), traj_dir=traj_a, pairs=[(0, 111), (3, 222)], args=args_a, cfg=cfg, iter_id="mix2.7",
                local_slots_max=0,
            )
        )
        assert rep["games"] == 2 and rep["missing"] == [], "混跑：rollout 2 局全结算"
        assert th.is_alive(), "eval 轮活着等解冻（pending 2 局）"
        assert len(_eval_fetches(srv, "mix2.a")) == 2, f"冻结期不许领新牌：{srv.eval_fetches}"
        assert _eval_ledger(log_a)[0] == [], "在飞局未落账前 ledger 为空（handler 仍被按着）"

        # 放行在飞局：它们照常结算；冻结仍在 ⇒ 池线程结算完只能等，不会领走 pending。
        srv.eval_gate.set()
        assert _wait_until(lambda: len(_eval_ledger(log_a)[0]) == 2), "在飞 2 局没有落账"
        assert len(_eval_fetches(srv, "mix2.a")) == 2, f"在飞局落账后仍不许领新牌：{srv.eval_fetches}"
        assert th.is_alive(), "pending 2 局仍被冻结挡着（轮未收工）"

        gate.end_rollout(fp_a)
        froze = False
        th.join(timeout=60)
        assert not th.is_alive(), "解冻后 eval 轮收工"
        rows, summ = _eval_ledger(log_a)
        assert len(rows) == 4, f"解冻后补满 4 局（got {len(rows)}）"
        assert (sorted((r["stage"], r["seed"]) for r in rows)
            == sorted({(r["stage"], r["seed"]) for r in rows})), "4 局逐局不重复"
        assert (bool(summ)
            and summ[-1]["games"] == 4
            and summ[-1]["dropped"] == 0
            and summ[-1]["close_reason"] == "settled"
            and summ[-1]["course_fp"] == fp_a
            and summ[-1]["nodes"] == {nid: 4}), f"summary 完整收工：{summ[-1] if summ else None}"
        assert all(r["node"] == nid for r in rows), "4 局都由集群节点结算"
    finally:
        if srv.eval_gate is not None:
            srv.eval_gate.set()
        if froze:  # 断言中途失败时解冻，别把后续用例的 eval 一起冻着
            gate.end_rollout(fp_a)
        if th is not None:
            th.join(timeout=60)
        srv.shutdown()


def test_it_precollect_resume(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    srv, WEIGHTS, cfg, args, bun = _itest_env(monkeypatch, tmp_path)
    try:
        traj = tmp_path / "i8"
        traj.mkdir()
        plan8 = [(0, 111), (3, 222)]
        pre_pair, cur_pair = (0, 111), (3, 222)
        _mk_shard(traj, *pre_pair, "e" * 64)
        args8 = types.SimpleNamespace(
            **{**vars(args), "max_ticks": 600, "mb": 128, "epochs": 1, "seed": 7}
        )
        cfg8 = json.loads(json.dumps(cfg))
        cfg8["policy"]["streamWaveGames"] = 1
        stub8 = _StubPpo(kl=1e-12)
        rep8 = _run_rollout_stream(
            StreamRunSpec(
                bun=bun,
                rl_path=str(WEIGHTS),
                traj_dir=traj,
                pairs=plan8,
                args=args8,
                cfg=cfg8,
                iter_id="i8.8",
                model=None,
                opt=None,
                device="cpu",
                backend=cast(RolloutBackend, stub8),
                extra_wver="e" * 64,
            )
        )
        disp8 = [p for kind, _t, p in srv.events if kind == "dispatch"]
        assert stub8.updates >= 2, f"I8 precollected shard trained as first wave + rest collected (updates={stub8.updates})"
        assert pre_pair not in disp8 and cur_pair in disp8, f"I8 collector skips precollected pair, dispatches only remaining ({disp8})"
        assert rep8["games"] == 2, f"I8 report covers full plan (games={rep8['games']})"
    finally:
        srv.shutdown()


def test_it_early_race_v314(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # v3.14/v3.10 回归：早派到慢副本的尾部任务，必须在 pending 清空后由空闲槽竞速复制，
    # 不能干等慢主副本（FakeAgent 慢窗 0.4s）。
    #
    # 2026-09-06 flaky 修复（重构判据，实测 ~1/12 → 0）：竞速副本可能走 fake（记 dispatch
    # 事件）也可能走 local 通道（不经 HTTP、无事件）——旧判据死锁「≥2 次 fake dispatch +
    # 0.5s 时间窗」，主副本事件缺席/派发滞后时 IndexError 或时间窗误报（实测慢主副本可晚至
    # +3.8s 才派发、整轮 churn 4.2s，时间判据在负载下失效）。新判据**结构性、与通道无关、
    # 零时间依赖**：monkeypatch trainer.dispatch.log 捕获调度器日志，竞速一旦发生必有
    #   - "tail-race s0/seed111 ... race lane"（空闲槽复制在跑任务）
    #   - 或 "dup settle/fanout copy ... s0/seed111"（副本重复结算）
    # 三类行之一。无竞速（回归）时慢主副本独占结算，上述行不会出现 → 判据失败。
    # 另：check() 只聚合不抛错（main() 专属语义），pytest 模式下静默放行曾掩盖失败——
    # 现由模块级 autouse fixture `_fail_loudly` 统一兜底（本测试曾手写 f0/raise，已删）。
    #
    # 2026-09-10 **结构性修复（加第二个节点）**：原配置只有单一节点 "fake"，而 v3.10 race
    # lane 的 pick_race_target 会排除「当前节点已持有的任务」（`nd_id not in
    # inflight_nodes[task]`）——单节点下每个任务的 inflight_nodes 都含 "fake"，4 个 worker
    # 的 nd_id 也全是 "fake" ⇒ 该条件恒假、**race lane 永不触发**（失败日志里一条
    # "— race lane" 都没有）。判据当时只能靠 v3.7 尾部 fan-out，而它的候选是
    # `next(iter(inflight))`（dict 插入序第一个，取决于哪个线程先拿到锁，与 plan 顺序无关）
    # ⇒ 断言退化成「seed111 恰好是首个 inflight 键」的抛硬币，xdist 负载下常红。
    # 两个节点后：慢任务挂在其中一个上，另一个节点的空闲槽竞速时 nd_id 不在其
    # inflight_nodes 里 ⇒ race lane 按 sorted(inflight) **确定性**选中 (0,111)（全表最小键）。
    #
    # 2026-09-13 **flake 修复（§31）**：上两次修复消除了「选谁」的不确定性，但没消除
    # 「还有没有得选」——竞速检查的**墙钟时刻**仍依赖两个隐性前提，负载高时全翻：
    #   ① 空闲槽必须在 0.4s 慢窗内走到竞速分支——派发循环空转按 all_settled.wait(0.5)
    #      轮询（粒度本身就 > 慢窗），xdist/沙箱负载下首个竞速检查实测晚至 +1s；
    #   ② 证据行必须仍在——741c395 起 race drops 每类只打前 RACE_LOG_SAMPLE=2 条，而
    #      突发 fanout（不打派发日志）会在派发期抢走慢任务的 dup 槽，快副本获胜即把
    #      任务弹出 inflight，race lane 结构性选不中它，证据只剩被采样挤掉的 dup/main 行。
    # 修法：慢窗 0.4→3.0s **上限** + 竞速副本 fetch 到达即提前放行（窗口只在回归时
    # 才睡满；正常路径单轮亚秒级）；本测试关 tailFanoutN（竞速成唯一复制通道）；
    # 断言改双通道 OR——日志行或 FakeAgent 派发计数 ≥2 任一即过（后者对采样免疫；
    # 2026-09-06 的"事件缺席"教训由 OR 化吸收，不再单独硬断言）。
    import trainer.dispatch as _dispatch_mod

    srv, WEIGHTS, cfg, args, bun = _itest_env(monkeypatch, tmp_path)
    # 第二个节点：同一 FakeServer、独立 id 与并发（节点线程按 nd["c"] 孵化，
    # args.workers 只约束本机槽，故这里确实会多出 4 个远端 worker）。
    cfg["nodes"].append(
        {
            "id": "fake2",
            "url": f"http://127.0.0.1:{srv.server_address[1]}",
            "authKey": "",
            "concurrency": 4,
            "enabled": True,
        }
    )
    # §31 flake 修复：关掉 v3.7 突发 fanout——它不打派发日志、在派发突发期抢占慢任务
    # 的 dup 槽（快副本获胜即把任务弹出 inflight → race lane 结构性选不中它）。本测试
    # 只测 race lane，让它成为唯一复制通道（fanout 语义由 I6/longtail 等测试覆盖）。
    cfg["policy"]["tailFanoutN"] = 0
    lines: list[str] = []
    _real_log = _dispatch_mod.log

    def _capture_log(msg: str) -> None:
        lines.append(msg)
        _real_log(msg)

    _set(monkeypatch, _dispatch_mod, log=_capture_log)
    try:
        traj = tmp_path / "i9"
        traj.mkdir()
        plan9 = [(0, 111)] + [(s % 4, 9000 + i) for i, s in enumerate(range(1, 8))]
        srv.slow_first = {(0, 111)}
        srv.slowed_once = set()
        t0 = time.time()
        rep9 = run_rollout_queue(
            DispatchSpec(
                bun=bun, rl_path=str(WEIGHTS), traj_dir=traj, pairs=plan9, args=args, cfg=cfg, iter_id="i9.9", local_slots_max=0
            )
        )
        took9 = time.time() - t0
        assert rep9["games"] == 8 and rep9["missing"] == [], "I9 all 8 settled"
        # 竞速证据（§31 起**双通道 OR**，任一成立即过）：
        #   ① 日志通道：seed111 出现过 tail-race / dup settle / fanout copy 行——
        #      只可能在任务已在 in-flight 时由竞速副本触发；tail-race 派发行不采样，
        #      是主证据通道。
        #   ② FakeAgent 通道：(0,111) 实际派发 ≥2 次（主副本 + 竞速副本）——对
        #      RACE_LOG_SAMPLE=2 采样免疫（741c395 后 dup settle/main_by_fanout 每类
        #      只打前 2 条，慢任务证据行可能被挤出）。2026-09-06 曾硬断言计数而
        #      "HTTP 事件偶发缺席"制造 flake——故两通道取 OR：任一在即判过，且在
        #      本测试的受控配置下（无失败 ⇒ 无重试；fanout 关 ⇒ 无突发复制），
        #      计数 ≥2 仍严格蕴含「慢任务被竞速复制过」。回归（pick_race_target 断）
        #      时两通道同时缺席 → 必红。
        raced = any(
            "seed111" in ln and ("race lane" in ln or "dup settle" in ln or "fanout copy" in ln)
            for ln in lines
        )
        dup_dispatches = sum(
            1 for kind, _t, p in srv.events if kind == "dispatch" and p == (0, 111)
        )
        assert raced or dup_dispatches >= 2, (f"I9 slow in-flight task re-raced by idle slot "
            f"(log evidence={raced}, dispatches={dup_dispatches})")
        # 死锁兜底（非性能上界）：健康轮 ~0.1-4s（含竞速 churn）；xdist 并行/高负载下实测
        # 可超 5s（2026-09-06 hook 门禁实测）→ 放宽到 30s，仍能抓住 queueWindowSec=120 的
        # 死锁空等（这才是本断言的目的：round 必须自己终结，不靠外部超时）。
        assert took9 < 30.0, f"I9 round terminates ({took9:.2f}s)"
    finally:
        srv.slow_first = set()
        srv.slowed_once = set()
        srv.shutdown()


def test_it_tail_join_grace_v317(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """v3.17 收尾兜底：竞速输家副本卡在不可中断的 HTTP 调用时，整轮不得被拖到满超时。

    场景 = p4-horizon it2/it3 实测的 4.5 分钟洞：3 局计划、节点并发 4 ⇒ 有空槽复制
    一个在飞任务（v3.10 长尾竞速）；FakeAgent 让**重复派发**的副本挂 30s，模拟「输家
    副本落在慢节点且走同步 200 分支」——v3.16 的 abandon_event 只覆盖 x-async 轮询，
    对这条路径无效。3 局仍由主副本全部结算（all_settled 置位），整轮必须在
    tailGraceJoinSec（此处 2s）内返回，而不是等满 queueWindowSec+taskTimeout。
    """
    srv, WEIGHTS, cfg, args, bun = _itest_env(monkeypatch, tmp_path)
    cfg["policy"]["tailGraceJoinSec"] = 2
    try:
        traj = tmp_path / "i10"
        traj.mkdir()
        srv.dup_hang = 30.0
        srv.dispatched = set()
        t0 = time.time()
        rep10 = run_rollout_queue(
            DispatchSpec(
                bun=bun,
                rl_path=str(WEIGHTS),
                traj_dir=traj,
                pairs=[(0, 111), (0, 222), (0, 333)],
                args=args,
                cfg=cfg,
                iter_id="i10.10",
                local_slots_max=0,
            )
        )
        took10 = time.time() - t0
        assert rep10["games"] == 3 and rep10["missing"] == [], "I10 all 3 settled"
        # 上界 15s：正常收官 ~2-4s（含 2s grace）；无兜底则须等满 dup_hang(30s)。
        assert took10 < 15.0, f"I10 tail join bounded by grace ({took10:.2f}s < 15s)"
    finally:
        srv.dup_hang = 0.0
        srv.shutdown()


def test_compute_gae() -> None:
    import numpy as np

    import worker.ppo as ppo_mod

    print("[fast] ppo.compute_gae (手算用例)")
    rewards = np.array([1.0, 0.0])
    values = np.array([0.5, 0.8])
    dones = np.array([0, 1])
    adv, ret = ppo_mod.compute_gae(rewards, values, dones, gamma=0.99, lam=0.95)
    # t=1: delta=-0.8（终止，无 bootstrap）→ adv1=-0.8
    # t=0: delta=1+0.99*0.8-0.5=1.292 → adv0=1.292+0.99*0.95*(-0.8)=0.5396
    assert abs(adv[1] - (-0.8)) < 1e-6, "terminal step advantage == delta"
    assert abs(adv[0] - 0.5396) < 1e-6, f"bootstrapped advantage (got {adv[0]:.6f})"
    # 手算期望：ret = adv + values = [1.0396, 0.0]；显式容差吸收 float32 舍入
    assert np.allclose(ret, [1.0396, 0.0], atol=1e-6), f"returns hand-computed (got {ret})"


def test_chunk_episodes() -> None:
    import worker.ppo as ppo_mod
    from worker.ppo.rng import PPORng

    print("[fast] ppo.chunk_episodes (mb 对齐；无 ragged 末块)")
    # 多 episode 池才走「全局重排」路径——单池分支不重排（对齐单池会丢到"局末"，有偏）。
    eps = [
        {"obs": np.zeros((600, 2)), "adv": np.arange(600)},
        {"obs": np.zeros((400, 2)), "adv": np.arange(400)},
    ]
    # §P1-7：重排必须由调用方给流（本用例只关心形状/守恒，种子 0 足够）。
    chs = ppo_mod.chunk_episodes(eps, 600, rng=PPORng.from_seed(0).chunk)
    sizes = [c["obs"].shape[0] for c in chs]
    # 2026-09-23：全部恰好 mb；尾部 1000%600=400 步被丢弃（旧行为是一块 ragged 400）。
    assert sizes == [600], f"all chunks exactly mb (got {sizes})"
    total = sum(c["obs"].shape[0] for c in chs)
    assert total == 600, f"尾部按 mb 对齐丢弃 (got total={total})"
    assert all(set(c.keys()) == set(eps[0].keys()) for c in chs), "keys preserved per chunk"
    # shuffle=False（对照路径）与单池路径保持旧行为。
    seq = ppo_mod.chunk_episodes(eps, 600, shuffle=False)
    assert [c["obs"].shape[0] for c in seq] == [600, 400], "shuffle=False 逐字节保留 ragged"
    one = ppo_mod.chunk_episodes([eps[1]], 600)
    assert [c["obs"].shape[0] for c in one] == [400], "单池不重排、不对齐"


def test_backup_weights(tmp: Path) -> None:
    from worker import archive as rl_archive

    print("[fast] backup_weights (归档；只归档不自动清理——2026-09-02 用户指令)")
    bdir = tmp / "weights-archive"
    src = tmp / "src-weights.json"  # 沙箱零删除适配：tmp 唯一目录，无需预清理
    src.write_text("{}", encoding="utf-8")
    old_dir = rl_archive.WEIGHTS_BACKUP_DIR
    rl_archive.WEIGHTS_BACKUP_DIR = bdir
    try:
        for it in (1, 2, 3):
            out = rl_archive.backup_weights(str(src), it)
            assert out is not None, f"backup it{it} returned path"
        remain = sorted(p.name.split(".")[1] for p in bdir.glob("rl-weights.it*.json"))
        assert remain == ["it1", "it2", "it3"], f"只归档不清理（got {remain}）"
    finally:
        rl_archive.WEIGHTS_BACKUP_DIR = old_dir


def test_eval_local_gate(tmp: Path) -> None:
    """份额模式回归（手动 evalA/B/C 的 R6 语义）：gate 放行后本机直跑；不放行则让位。

    in-loop 的兜底模式见下方 `test_eval_fallback_only_healthy_remote` 与
    `tests/trainer/test_eval_dispatch_resilience.py` 的 fallback-only 用例：健康集群
    本机零参与，只有无可用节点时才走这里这条本机路径。
    """
    import trainer.eval_dispatch as ed

    work = tmp / "eval-local"
    work.mkdir(parents=True, exist_ok=True)  # 沙箱零删除适配：tmp 唯一目录，无需预清理
    rl = work / "w.json"
    rl.write_text('{"arch":{}}', encoding="utf-8")

    def mk_args(window: float):
        return types.SimpleNamespace(
            eval_games_per_stage=2,
            total_stages=3,
            eval_window_sec=window,
            max_ticks=10,
            difficulty="hard",
        )

    cfg = {"nodes": [], "policy": {"evalLocalSlots": 2}}
    calls: list[tuple[int, int]] = []

    def fake_runner(spec: EvalGameSpec) -> dict:
        # 生产签名是「一个 `EvalGameSpec`」⇒ 替身只认那一个对象；新增字段不会炸替身。
        calls.append((spec.stage, spec.seed))
        assert Path(spec.weights_snapshot).read_text(encoding="utf-8") == '{"arch":{}}'
        return {
            "stage": spec.stage,
            "seed": spec.seed,
            "outcome": "timeout",
            "ticks": 10,
            "win": 0,
            "score": 0.1,
            "quality": 0.2,
            "dims": {},
            "elapsedSec": 0.001,
            "wver": spec.wver,
            "mode": "eval",
        }

    orig = ed.run_local_eval_game
    # 测试替身：只认生产那一个 `EvalGameSpec` 对象。
    vars(ed)["run_local_eval_game"] = fake_runner
    try:
        # 预留判定纯函数（判据住 worker/eval_yield；线程级消费在 eval_arbiter）：
        # gate/宽限期放行、余量边界、零预留回退旧路径
        from worker.eval_yield import hold_for_local

        assert not hold_for_local(6, 2, True, False), "reserve: gate set → no hold"
        assert hold_for_local(2, 2, False, False), "reserve: within tail → hold for local"
        assert not hold_for_local(3, 2, False, False), "reserve: above tail → nodes flow"
        assert not hold_for_local(2, 2, False, True), "reserve: release grace forces flow"
        assert not hold_for_local(0, 2, False, False), "reserve: empty pending → no hold"
        assert not hold_for_local(6, 0, False, False), "reserve: 0 slots → legacy behavior"
        # A：兜底模式 + 无可用节点 → 3 关 ×2 种子全部由 local 结算并聚合进 summary
        traj_a = work / "trajA"
        ed.dispatch_eval_round(EvalDispatchSpec(
            "bun",
            str(rl),
            traj_a,
            mk_args(30),
            cfg,
            "rid.1",
            1,
            local_gate=None,
            local_fallback_only=True,
        ))
        rows = [
            json.loads(line)
            for line in (work / "eval_log.jsonl").read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        eval_rows = [r for r in rows if r.get("event") == "eval"]
        summ = [r for r in rows if r.get("event") == "eval_summary"]
        assert len(calls) == 6 and len(eval_rows) == 6, f"gate set → all 6 games ran locally (calls={len(calls)}, rows={len(eval_rows)})"
        assert all(r.get("node") == "local" for r in eval_rows), "ledger rows attributed to node=local"
        assert (bool(summ)
            and summ[-1]["games"] == 6
            and summ[-1]["nodes"] == {"local": 6}
            and summ[-1]["dropped"] == 0), "summary aggregates local-only round"
        # 2026-10-18 plan/eval-gap-honesty §2b（D1b）：scratch 迁出 it<N>/ ⇒
        # 快照落 traj 的兄弟目录 `_eval-<traj>/`（轮转删 it<N>/ 时评估不受影响）。
        assert (work / "_eval-trajA" / "_eval_frozen_weights.json").exists(), "frozen weights snapshot written into eval scratch (_eval-<it>/)"
        # 采样机健康账本：eval 局同册入账（mode:"eval"），喂「采样机健康」表指标
        meta_rows = [
            json.loads(line)
            for line in (work / "dist-agent-meta.jsonl").read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        assert (len(meta_rows) == 6
            and all(
                r.get("mode") == "eval" and r.get("ok") and r.get("node") == "local"
                for r in meta_rows
            )), f"meta ledger records 6 eval games ({len(meta_rows)} rows)"
        # B：gate 从不放行，且**无可用节点** → 轮末必须主动放行本机（防 600s 空等，
        # eval_local.release_local_gate_if_starved / 2026-09-15 用户口径），窗口到期自然
        # 收场（不挂死、不越权训练侧）。
        # 用不同权重文件（不同 wver）确保 todo 非空，真正进入关门等待路径。
        traj_b = work / "trajB"
        rl_b = work / "w2.json"
        rl_b.write_text('{"arch":{"h":32}}', encoding="utf-8")
        gate_open_never = threading.Event()
        t0 = time.time()
        ed.dispatch_eval_round(EvalDispatchSpec(
            "bun", str(rl_b), traj_b, mk_args(1), cfg, "rid.2", 2, local_gate=gate_open_never
        ))
        took = time.time() - t0
        # 2026-09-20：原断言是「gate 关闭 ⇒ runner 零调用」。自 2026-09-15 「无节点则轮末
        # 主动开闸」后它**不再成立**：本地 worker 与那次开闸是竞态 —— 单跑时 worker 已在
        # 窗口到期时退出（logger 里那句 released immediately 是个空操作），xdist -n 12 下
        # 它仍在等门、被放行后就按 rl_b 跑（桩断言让这 6 局全部失败 ⇒ 仍 0 结算）。
        # 故断言换成当下真值：无节点时闸真的被主动放行；不得挂死；不得结算任何一局。
        # 「关门则让位」语义由 hold_for_local 单函数断言（本段上文）+ I7 慢 eval 用例覆盖。
        assert gate_open_never.is_set(), "starved round releases local gate (anti-dead-wait, 2026-09-15)"
        # timing-ok: 上界兜底（只兜挂死；正常收线 < 1s，40s 是并行门禁下的余量）
        assert took < 40, f"closed-gate round exits at window ({took:.1f}s)"
        rows_b = [
            json.loads(line)
            for line in (work / "eval_log.jsonl").read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        summ_b = [r for r in rows_b if r.get("event") == "eval_summary" and r.get("iter") == 2]
        # 「0 结算 / 6 全丢」是确定性的：被放行后本地跑的也是 rl_b（桩按 phase-A 权重断言 ⇒
        # 每局都失败），故不可能有局落账。
        assert bool(summ_b) and summ_b[-1]["games"] == 0 and summ_b[-1]["dropped"] == 6, "closed-gate round settles nothing, all dropped"
    finally:
        vars(ed)["run_local_eval_game"] = orig


def test_eval_fallback_only_healthy_remote(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """兜底模式 + 健康节点 ⇒ 纯远端：本机 runner 零调用，行全在 fake 节点。"""
    import trainer.eval_dispatch as ed

    srv, weights, cfg, args, bun = _itest_env(monkeypatch, tmp_path)
    local_calls: list[tuple[int, int]] = []

    def fake_local(spec, *_a: object, **_kw: object):
        local_calls.append((spec.stage, spec.seed))
        raise AssertionError("健康集群不该启动本机 eval")

    _set(monkeypatch, ed, run_local_eval_game=fake_local)
    traj = tmp_path / "fb"
    traj.mkdir()
    ns = types.SimpleNamespace(
        **{**vars(args), "eval_games_per_stage": 2, "eval_stages": "0-0", "eval_window_sec": 30}
    )
    try:
        ed.dispatch_eval_round(EvalDispatchSpec(
            bun,
            str(weights),
            traj,
            ns,
            cfg,
            "fb.e",
            1,
            local_fallback_only=True,
        ))
    finally:
        srv.shutdown()
    rows = [
        json.loads(line)
        for line in (tmp_path / "eval_log.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    played = [r for r in rows if r.get("event") == "eval"]
    summ = [r for r in rows if r.get("event") == "eval_summary"]
    assert len(played) == 2, f"healthy remote settles 2 games (got {len(played)})"
    assert all(r.get("node") == "fake" for r in played), "all rows attributed to the remote node"
    assert bool(summ) and "local" not in (summ[-1].get("nodes") or {}), "summary has no local"
    assert local_calls == [], f"local runner never called (got {local_calls})"


def test_race_tier_ok() -> None:
    """v3.11 竞速派档：慢节点不浪费竞速名额（用户"副本落到慢节点=白等"）。"""
    from trainer.queue_local import race_tier_ok

    spd = {"a": 5.0, "b": 20.0, "c": 8.0, "d": 60.0, "e": 12.0}
    # 按耗时升序：a(5) < c(8) < e(12) < b(20) < d(60) → top-3 = {a, c, e}
    assert race_tier_ok(spd, "a", 3) is True, "fastest in top-3"
    assert race_tier_ok(spd, "c", 3) is True, "2nd-fast in top-3"
    assert race_tier_ok(spd, "e", 3) is True, "3rd-fast in top-3"
    assert race_tier_ok(spd, "b", 3) is False, "4th-fast excluded (b=20)"
    assert race_tier_ok(spd, "d", 3) is False, "slowest excluded (d=60)"
    assert race_tier_ok(spd, "local", 3) is True, "local always races (no RPC)"
    assert race_tier_ok({}, "a", 3) is True, "no speed data -> optimistic pass"
    assert race_tier_ok({"a": 5.0, "b": 9.0}, "b", 3) is True, "node count <= top_n -> all in tier (degenerate no-gate)"


def test_register_inflight_v314() -> None:
    """v3.14 主副本派发一律登记（it6 教训 2026-09-03：v3.7 只登记尾部，早派到
    慢节点的任务对 pick_tail_race 不可见，空闲槽无从竞速，整轮空等）。"""
    from trainer.queue_local import pick_tail_race, register_inflight

    inflight: dict[tuple[int, int], int] = {}
    register_inflight(inflight, (2000, 612570782))  # 早派（pending > tailFanoutN）也登记
    register_inflight(inflight, (2002, 179564083))
    assert inflight[(2000, 612570782)] == 1, "first dispatch registers at count=1"
    register_inflight(inflight, (2000, 612570782))  # 失败 requeue 后再派发 → 计数累加
    assert inflight[(2000, 612570782)] == 2, "re-dispatch accumulates copy count"
    # 登记即竞速候选：早派任务立即能被 pick_tail_race 选中（副本数 dup=2 内）
    assert pick_tail_race(inflight, 2) == (2002, 179564083), "early-dispatched non-full task is raceable (dup-full one skipped)"
    assert pick_tail_race(inflight, 3) == (2000, 612570782), "under higher dup the smaller key wins"


def test_pick_tail_race() -> None:
    """v3.10 长尾竞速选择纯函数（queue.pick_tail_race，用户裁定"有空槽就派发"）。"""
    from trainer.queue_local import pick_tail_race

    assert pick_tail_race({}, 2) is None, "empty inflight -> None"
    assert pick_tail_race({(1, 2): 1}, 2) == (1, 2), "single raceable task picked"
    assert pick_tail_race({(1, 2): 2}, 2) is None, "dup full -> None"
    assert pick_tail_race({(1, 2): 1}, 1) is None, "dup=1 disables racing"
    assert pick_tail_race({(5, 9): 2, (3, 4): 1, (0, 7): 1}, 2) == (0, 7), "lexicographically smallest raceable task picked"
    assert pick_tail_race({(0, 7): 2, (3, 4): 1}, 2) == (3, 4), "only non-full in-flight task picked"


def test_pick_race_target_v316() -> None:
    """in-flight race 选靶（2026-09-16：无 dup 上限；同节点排除 + 冷却黑名单）。

    规则验证：
    - 不选当前节点已持有
    - 不选冷却黑名单里的节点
    - 无副本数上限（多副本仍可被其它节点竞速）
    - 字典序最小优先
    """
    from trainer.queue_local import pick_race_target

    inflight = {(2000, 1): 1, (2000, 2): 1}
    nodes = {(2000, 1): {"a"}, (2000, 2): {"a"}}
    blocked: dict[tuple[int, int], set[str]] = {(2000, 1): {"b"}}
    cand = pick_race_target(inflight, "b", nodes, blocked)
    assert cand == (2000, 2), "b was blocked on (2000,1), picks (2000,2)"

    cand = pick_race_target(inflight, "a", nodes, blocked)
    assert cand is None, "a already holds both tasks — no race back"

    cand = pick_race_target(inflight, "c", nodes, blocked)
    assert cand == (2000, 1), "c is not blocked, picks lex min"

    # 无 dup：已有 2 份副本仍可被第三节点竞速
    multi = {(2000, 9): 2}
    multi_nodes = {(2000, 9): {"a", "b"}}
    assert pick_race_target(multi, "c", multi_nodes, {}) == (2000, 9), "no dup cap — third node can race a 2-copy task"

    inflight_empty: dict[tuple[int, int], int] = {}
    assert pick_race_target(inflight_empty, "a", {}, {}) is None, "empty inflight -> None"


def main() -> None:
    import secrets

    # 每次运行子目录（沙箱零删除适配）：standalone 共享 tmp/test-run-rl 会残留旧
    # 子目录，二次运行 mkdir(exist_ok=False，二级
    #  mkdir(exist_ok=False) → FileExistsError。带随机后缀每次新建。
    # 仓库根 tmp/（2026-09-08 双 tmp 统一；REPO 仍是 nn-training，仅作 sys.path）
    tmp = (
        Path(__file__).resolve().parents[2] / "tmp" / "test-run-rl" / f"run-{secrets.token_hex(4)}"
    )
    tmp.mkdir(parents=True, exist_ok=True)
    test_mirror_scalar_lockstep()
    test_resume_scope(tmp)
    test_jsonl_anchors(tmp)
    test_compute_gae()
    test_chunk_episodes()
    test_backup_weights(tmp)
    test_scan_shards_mtime_cache(tmp)
    test_rl_config_validation()
    test_eval_local_gate(tmp)
    test_register_inflight_v314()
    test_pick_tail_race()
    test_pick_race_target_v316()
    test_race_tier_ok()
    if ITEST:
        itests = [
            test_it_queue_normal,
            test_it_halt_preset,
            test_it_stream_smoke,
            test_it_stream_halt,
            test_it_local_suspend,
            test_it_longtail_race,
            test_it_eval_deferred,
            test_eval_fallback_only_healthy_remote,
            test_it_precollect_resume,
            test_it_early_race_v314,
        ]
        for fn in itests:
            sub = tmp / fn.__name__
            sub.mkdir(parents=True, exist_ok=True)
            fn(sub, pytest.MonkeyPatch())
    else:
        print("[skip] integration tier: set RUN_RL_ITEST=1 to enable")
    print()
    print("RESULT: ALL PASS")


def test_scan_shards_mtime_cache(tmp: Path) -> None:
    """P2-2：scan_traj_shards 目录签名缓存——新 shard 落盘后签名变化 → 重扫；未变 → 复用。"""
    from worker import resume as rl_resume

    print("[fast] scan_traj_shards mtime cache（热路径零 IO）")
    traj = tmp / "cache-traj"
    traj.mkdir(parents=True)
    wver = "abc123"
    # 空目录：无 shard
    rl_resume.scan_cache().forget_all()
    assert rl_resume.completed_pairs(traj, wver) == set(), "空目录无 done"
    assert len(rl_resume.scan_cache()) == 1, "首次扫描写入缓存"
    assert rl_resume.completed_pairs(traj, wver) == set(), "缓存命中结果一致"

    # 写入一个完整 shard（manifest 含 stage/seed/wver）→ 签名变 → 重扫应命中
    shard = traj / "rl_s0_seed111"
    shard.mkdir()
    import json as _json

    (shard / "obs.npy").write_bytes(b"x")
    (shard / "manifest.json").write_text(
        _json.dumps({"stage": 0, "seed": 111, "wver": wver}), encoding="utf-8"
    )
    assert rl_resume.completed_pairs(traj, wver) == {(0, 111)}, "新 shard 落盘后缓存失效重扫"
    assert rl_resume.completed_pairs(traj, wver) == {(0, 111)}, "签名未变缓存命中"
    # wver 不匹配的 shard 不计入
    shard2 = traj / "rl_s1_seed222"
    shard2.mkdir()
    (shard2 / "manifest.json").write_text(
        _json.dumps({"stage": 1, "seed": 222, "wver": "other"}), encoding="utf-8"
    )
    assert rl_resume.completed_pairs(traj, wver) == {(0, 111)}, "wver 不匹配不计入"


def test_rl_config_validation() -> None:
    """P1-3：启动参数校验（pydantic）——互斥/范围非法值构造即抛，启动期 fail fast。"""
    import types

    from pydantic import ValidationError

    from worker.config import RLConfig, validate_args

    print("[fast] RLConfig 校验（pydantic：互斥/范围构造即抛）")

    def _raises(**kw) -> bool:
        try:
            RLConfig(**kw)
            return False
        except ValidationError:
            return True

    # 合法默认
    assert RLConfig().collect_errors() == [], "默认配置合法"
    # 互斥：precollect_games + precollect_samples
    assert _raises(precollect_games=5, precollect_samples=1000), "games/samples 互斥拦截"
    # 范围
    assert _raises(workers=0), "workers<1 拦截"
    assert _raises(mb=0), "mb<1 拦截"
    assert _raises(lr=0), "lr<=0 拦截"
    assert _raises(adv_norm="bogus"), "adv_norm 非法拦截"
    assert _raises(mode="bogus"), "mode 非法拦截"
    assert _raises(reward="toy:"), "reward toy: 缺 arm 拦截"
    # validate_args 对 Namespace：非法 → SystemExit
    bad = types.SimpleNamespace(
        mode="per-tick",
        iters=2,
        stream=1,
        double_buffer=0,
        precollect_games=5,
        precollect_samples=1000,
        workers=8,
        local_slots=0,
        mb=512,
        epochs=4,
        lr=3e-4,
        seed=7,
        keep_iters=3,
        stop_loss_at=0,
        stop_loss_delta=0.0,
        adv_norm="auto",
        eval_games_per_stage=10,
        eval_at="",
        reward="",
    )
    try:
        validate_args(bad)
        raise AssertionError("互斥组合应 SystemExit")
    except SystemExit:
        pass


if __name__ == "__main__":
    run_main(main)
