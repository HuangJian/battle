"""hub/smoke_loopback.py — M0d/M1 假云回环冒烟（plan/remote-ppo-architecture.md §9）。

在**本机**模拟「云 hub-LAN 协同训练」完整链路（不碰真实隧道/真实 GPU）：

  1. p1-ep60 权重（weights/battle-p1bc-ep60.zip → battle2-p1bc/run/weights.json）
     解压为 init_weights.json（warm-start，D12）；
  2. 按 p4-onset 课程（curricula/p4-onset.jsonc）合成 2 个结构合法的 per-tick shard
     （obs/scalars/a_move/a_fire/lp_move/lp_fire/value/metrics/done/mask + manifest
     带 wver/score/outcome/course_fp/metrics_version——与 export-rl-rollout.ts 同规）；
  3. 起旁路 hub-server（stdlib http.server，磁盘 IPC + jsonl 账本）；
  4. hub 侧 publish_job（磁盘 IPC 发布 job：payload.zip + manifest + job_pending）——
     即 TrainingLoop._remote_ppo 的发布路径；
  5. 本机起云 worker 进程（`python -m remote_worker --poll ... --once`）——即云端
     GPU 机器的无状态轮询 worker，真跑 PPO（小 epochs）→ POST 结果；
  6. hub 侧 wait_job → 三重校验（init_weights_fp/data_fp/commit）→ verify_and_land
     落位 args.out + ppo_ckpt_remote；
  7. M0d：记录「发布 → 云拉 → 下载 → PPO → POST → 校验落位」整趟墙钟（非隧道部分）。

退出码：0 = 全链路通过；非 0 = 失败（响亮报错）。运行（venv，含 torch）：
  bun dashboard/src/launch/cli.ts --script hub/smoke_loopback.py
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from http.server import ThreadingHTTPServer
from pathlib import Path

from remote.hub_publish import PublishSpec, publish_job

ROOT = Path(__file__).resolve().parent.parent  # nn-training/
REPO = ROOT.parent  # git 根
sys.path.insert(0, str(ROOT))
import common.runtime
from biz.reward_library import METRICS_VERSION
from common.cli import house_parser, run_main
from common.logutil import tag_logger
from common.platform_utils import POPEN_NO_WINDOW, rmtree_best_effort
from common.protocol import find_payload
from common.schema import BOARD, OBS_CHANNELS, POLICY_EXTRA_DIM, SCALAR_DIM  # 合成语料形状随 schema
from hub.server import _JobStore, make_server
from remote.hub_client import (
    ShardScanSpec,
    git_head,
    iter_shard_dirs,
    mark_job_completed,
    pack_code_zip,
    verify_and_land,
    wait_job,
)
from remote.hub_http import WaitJobSpec
from remote.publish_spec import LandSpec
from worker.config import CourseConfig, load_course

#: 行日志：格式/时间戳只走 `common/logutil`（`[HH:MM:SS] [tag] msg`）。迁移前是手拼
#: `[{time.strftime('%H:%M:%S')}] [smoke] {msg}` 的 `print(..., flush=True)`（输出不变）。
_log = tag_logger("smoke", lambda: time)

# ------------------------------------------------------------------ shard 合成

def _synthetic_metrics(n: int, seed: int = 7):
    """n 决策行 + 1 终局行（METRICS_DIM 维，当前 v11=76）——列序一律由
    `reward_library.METRIC_INDEX` 决定（不再硬编码 21 列的旧索引表；metrics 版本
    追加列时本 harness 自动跟上，不会再次因列数陈旧被 load_shard 拒收）。
    值域贴合 p4-onset 公式的语义（不触发公式守卫）。"""
    import numpy as np

    from biz.reward_library import METRIC_INDEX, METRICS_DIM

    rng = np.random.default_rng(seed)
    m = np.zeros((n + 1, METRICS_DIM), dtype=np.float64)
    m[:, METRIC_INDEX["ticks"]] = np.arange(n + 1) * 10.0
    m[:, METRIC_INDEX["kills"]] = np.cumsum(rng.integers(0, 2, n + 1)).astype(np.float64)
    m[:, METRIC_INDEX["lives"]] = 1.0
    m[:, METRIC_INDEX["playerShots"]] = rng.integers(0, 4, n + 1)
    m[:, METRIC_INDEX["enemyHits"]] = rng.integers(0, 2, n + 1)
    m[:, METRIC_INDEX["playerHits"]] = rng.integers(0, 2, n + 1)
    m[:, METRIC_INDEX["stuckTicks"]] = 0.0
    m[:, METRIC_INDEX["enemyTotal"]] = 4.0
    m[:, METRIC_INDEX["baseAlive"]] = 1.0
    m[:, METRIC_INDEX["baseWallTotal"]] = 8.0
    m[:, METRIC_INDEX["baseWallIntact"]] = 8.0
    m[:, METRIC_INDEX["firstKillTick"]] = -1.0
    m[:, METRIC_INDEX["clearTick"]] = -1.0
    return m


def _write_synthetic_shard(
    dirpath: Path, stage: int, seed: int, wver: str, course_fp: str, n: int = 64
) -> None:
    """合成一个 PPO 可装载 shard（与 export-rl-rollout.ts 同文件名/同规）。"""
    import numpy as np

    d = dirpath
    d.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(seed * 131 + 7)
    np.save(d / "obs.npy", rng.integers(0, 256, (n, OBS_CHANNELS, BOARD, BOARD), dtype=np.uint8))
    np.save(d / "scalars.npy", rng.random((n, SCALAR_DIM), dtype=np.float32))
    np.save(d / "extra.npy", rng.random((n, POLICY_EXTRA_DIM), dtype=np.float32))  # v5：POLICY_EXTRA(37)
    np.save(d / "a_move.npy", rng.integers(0, 5, n).astype(np.int64))
    np.save(d / "a_fire.npy", rng.integers(0, 2, n).astype(np.int64))
    np.save(d / "lp_move.npy", (rng.random(n) - 2).astype(np.float32))
    np.save(d / "lp_fire.npy", (rng.random(n) - 2).astype(np.float32))
    np.save(d / "value.npy", (rng.random(n) * 0.1).astype(np.float32))
    np.save(d / "metrics.npy", _synthetic_metrics(n, seed=seed))
    np.save(d / "done.npy", np.zeros(n, dtype=np.int64))
    np.save(d / "mask.npy", np.ones((n, 7), dtype=np.int64))
    (d / "manifest.json").write_text(
        json.dumps(
            {
                "stage": stage,
                "seed": seed,
                "wver": wver,
                "nSamples": n,
                "ticks": n * 10,
                "outcome": "stage_clear",
                "score": 0.5,
                "course_fp": course_fp,
                "metrics_version": METRICS_VERSION,
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )


# ------------------------------------------------------------------ 主流程


def _smoke_parser():
    """`main` 的 argv 定义表（自 `main` 原样搬出；描述 / 默认值 / help 逐字保留）。"""
    ap = house_parser(description="remote PPO loopback smoke (M0d/M1)")
    ap.add_argument("--work", default="tmp/remote-smoke", help="冒烟工作目录（仓库内，gitignore）")
    ap.add_argument("--token", default="smoke-token")
    ap.add_argument("--epochs", type=int, default=2, help="云 worker PPO epochs（小值提速）")
    ap.add_argument("--iters", type=int, default=2, help="合成 shard 数（每 shard 64 决策步）")
    ap.add_argument(
        "--rounds",
        type=int,
        default=2,
        help="迭代轮数（M2 需 ≥2：第 2 轮起 opt blob 应缓存命中，up_bytes 应显著下降）",
    )
    return ap


def _check_round_wire(
    rd: int, m: dict, store, jid: str, result: dict, work: Path
) -> int:
    """轮级计量对账 + M2 blob 命中断言（自 `main` 原样搬出）；返回 hub.sent 字节。"""
    payload_path = find_payload(work / "jobs" / jid)
    published_bytes = payload_path.stat().st_size if payload_path else 0
    hub_wire = store.wire_stats(jid)
    _ww = result.get("wire")
    worker_wire: dict = _ww if isinstance(_ww, dict) else {}
    up_bytes = int(hub_wire.get("sent_bytes") or 0)
    _log(
        f"it{rd} wire: published={published_bytes} hub.sent={up_bytes} "
        f"hub.recv={hub_wire.get('recv_bytes')} "
        f"worker.payload={worker_wire.get('payload_bytes')} "
        f"blob_hits={worker_wire.get('blob_hits')} "
        f"blob_miss_bytes={worker_wire.get('blob_miss_bytes')} "
        f"result_bytes={worker_wire.get('result_bytes')}"
    )
    assert published_bytes > 0, "发布 payload 不在盘上"
    assert up_bytes == published_bytes, (
        f"it{rd} hub sent_bytes={up_bytes} != 发布归档 {published_bytes}（计量不对账）"
    )
    assert worker_wire.get("payload_bytes") == published_bytes, (
        f"it{rd} worker payload_bytes={worker_wire.get('payload_bytes')} != {published_bytes}"
    )
    assert (hub_wire.get("recv_bytes") or 0) > 0, "hub 未记录 result 收体字节"
    if rd == 1:
        assert not m.get("opt_sha"), "首轮无 ckpt_remote → 不该有 opt blob"
    else:
        assert m.get("opt_sha"), f"it{rd} 应带 opt_sha（M2 B3）"
        # opt-blob-diet（§3.6-4 / §6.1-14）：稳态下 **opt 与 init 两个 blob 都得命中**，
        # 且权重零下行。`weights_src == "cache"` 就是「产物段缓存了本轮产出的权重」
        # 那一行的回归闸（评审 F1：缺它就每轮多下 379 KB = 净亏 110 KB/轮）。
        assert int(worker_wire.get("blob_hits", 0)) >= 2, (
            f"it{rd} opt+init blob 都应缓存命中（blob_hits={worker_wire.get('blob_hits')}）"
        )
        assert worker_wire.get("weights_src") == "cache", (
            f"it{rd} 权重应走 blob_cache 命中（weights_src={worker_wire.get('weights_src')}）"
        )
        assert int(worker_wire.get("weights_bytes") or 0) == 0, (
            f"it{rd} 稳态不该有权重下行字节（weights_bytes={worker_wire.get('weights_bytes')}）"
        )
        assert int(worker_wire.get("blob_miss_bytes") or 0) == 0, (
            f"it{rd} 稳态不该有 blob 未命中字节（blob_miss_bytes={worker_wire.get('blob_miss_bytes')}）"
        )
    return up_bytes


def _assert_smoke_final(
    out_weights: Path,
    last_wver: str,
    init_weights_fp: str,
    traj_dir: Path,
    rounds: int,
    work: Path,
    jid: str,
) -> None:
    """末轮产物 + 账本双态断言（自 `main` 原样搬出）。"""
    assert out_weights.read_bytes(), "落位权重为空"
    assert last_wver != init_weights_fp, "云 PPO 未改变权重（训练未生效？）"
    ckpt = traj_dir / f"it{rounds}" / "ppo_ckpt_remote"
    # opt-blob-diet：`opt.pt` 必有（D5 的 Adam 动量本体）；`model.pt` 只属于**旧形状**
    # tar——新形状下权重走 `init` blob，它的有无就是形状指纹（§6.1-10）。
    assert (ckpt / "opt.pt").exists(), "ppo_ckpt_remote 缺 opt.pt（D5 opt 状态未往返）"
    tar_sib = ckpt.parent / (ckpt.name + ".tar")
    if tar_sib.exists():
        import tarfile as _tf

        with _tf.open(tar_sib, "r:*") as _t:
            _members = set(_t.getnames())
        assert "opt.pt" in _members, f"回传 tar 缺 opt.pt：{sorted(_members)}"
        assert "model.pt" not in _members, (
            f"opt-blob-diet：新形状 tar 不该再有 model.pt（members={sorted(_members)}）"
        )
    mark_job_completed(str(work / "training_log.jsonl"), jid)  # 幂等：不双写
    ledger = (work / "training_log.jsonl").read_text(encoding="utf-8")
    assert ledger.count("job_pending") == rounds and ledger.count("job_completed") == rounds, (
        f"账本双态异常：pending={ledger.count('job_pending')} completed={ledger.count('job_completed')}"
    )


class _WorkerExitError(RuntimeError):
    """云 worker 非 0 退出：`_tick` 内立刻终止，`main` 转成退出码 1（原行为）。"""


@dataclass(frozen=True)
class _Boot:
    """boot 段的就绪件：tick / report 两段只读它，不再各自重算路径与指纹。"""

    work: Path
    course_bytes: bytes
    course: CourseConfig
    course_fp: str
    init_w: Path
    init_weights_fp: str
    traj_dir: Path
    store: _JobStore
    srv: ThreadingHTTPServer
    th: threading.Thread
    hub_url: str
    commit: str
    code_zip_path: Path
    code_sha256: str
    worker_env: dict[str, str]
    worker_cmd: list[str]


@dataclass(frozen=True)
class _Round:
    """tick 段一轮的产出（report 段只读最后一轮，计量行读全部）。"""

    jid: str
    up_bytes: int
    result: dict
    ckpt: Path
    sec: float
    landed_wver: str


def _boot(args, log) -> _Boot:
    """boot 段：工作目录 → 课程 → 自造 init 权重 → 合成语料 → 假云 hub → code.zip → worker argv。"""
    work = REPO / args.work  # 2026-09-08 双 tmp 统一：锚定仓库根 tmp/，不用 ROOT(nn-training)/tmp
    if work.exists():
        rmtree_best_effort(work)  # 冒烟目录可整体重建（非训练产物）
    work.mkdir(parents=True)

    # ---- 0) 课程 + course_fp（D14：sha256 of 课程文件字节） ----
    course_path = ROOT / "curricula" / "p4-onset.jsonc"
    course_bytes = course_path.read_bytes()
    course_fp = hashlib.sha256(course_bytes).hexdigest()
    course = load_course(str(course_path))
    log(f"course p4-onset loaded: reward={course.reward.formula!r}")

    # ---- 1) 自造 init 权重（warm-start，D12）----
    # 不再依赖 weights/ 里任何归档（plan 明确 harness 自造 init）：最新 schema 下，
    # 旧归档的 schema_major 会被 worker 的 weights_io 红线响亮拒收；直接在当前
    # 布局下构建一个随机初始化模型并 save_weights_json（schema_major 自然匹配）。
    init_w = work / "init_weights.json"
    import worker.ppo.engine as _ppo_engine
    from worker.data.weights_io import save_weights_json as _save_wj

    _save_wj(_ppo_engine.build_ppo(None), str(init_w))
    init_weights_fp = hashlib.sha256(init_w.read_bytes()).hexdigest()
    log(
        f"init weights p1-ep60 -> {init_w} ({init_w.stat().st_size} bytes, fp={init_weights_fp[:12]}…)"
    )

    # ---- 2) 合成 shard（traj/it1/rl_s2000_seed{...}——p4 自定义关 ID 2000） ----
    traj_dir = work / "traj"
    it1 = traj_dir / "it1"
    wver = init_weights_fp  # 与 rollout 对账口径一致：wver = 发布时 init 权重指纹
    for i in range(max(1, args.iters)):
        _write_synthetic_shard(it1 / f"rl_s2000_seed{i}", 2000, i, wver, course_fp)
    shard_dirs = iter_shard_dirs(ShardScanSpec(traj_dir=str(traj_dir), it=1))
    assert len(shard_dirs) == max(1, args.iters), f"iter_shard_dirs 找到 {len(shard_dirs)}"
    log(f"synthetic shards: {[d.name for d in shard_dirs]}")

    # ---- 3) 起旁路 hub-server（假云；磁盘 IPC + jsonl 账本） ----
    store = _JobStore(work / "jobs", work / "training_log.jsonl")
    srv = make_server(store, 0, args.token, host="127.0.0.1")
    port = srv.server_address[1]

    th = common.runtime.Runtime(scope="smoke-hub").thread(
        srv.serve_forever, name="server", daemon=True
    )
    hub_url = f"http://127.0.0.1:{port}"
    log(f"hub-server (fake cloud) on {hub_url}")

    # ---- 4a) 打包 code.zip（**一个集群会话一次**：2026-10-10 起真链路由启动路径的
    # `remote/code_snapshot.py::ensure_cluster_snapshot` 建（hub/trainer 会话级锚）；
    # 冒烟预演自己起假云机，不走那条锚，故这里按同一意图现打一份。
    commit = git_head(REPO)
    code_zip_path = work / "code.zip"
    code_sha256 = pack_code_zip(ROOT, code_zip_path, log=log)

    # ---- 4b) 云 worker 进程的 argv（每轮同一条命令，`--once` 领一件活） ----
    worker_env = dict(os.environ)
    worker_env["PYTHONPATH"] = str(ROOT) + os.pathsep + worker_env.get("PYTHONPATH", "")
    worker_cmd = [
        sys.executable,
        "-m",
        "remote.remote_worker",
        "--poll",
        hub_url,
        "--token",
        args.token,
        "--out",
        str(work / "worker"),
        "--once",
        "--poll-sec",
        "1",
    ]
    return _Boot(
        work=work,
        course_bytes=course_bytes,
        course=course,
        course_fp=course_fp,
        init_w=init_w,
        init_weights_fp=init_weights_fp,
        traj_dir=traj_dir,
        store=store,
        srv=srv,
        th=th,
        hub_url=hub_url,
        commit=commit,
        code_zip_path=code_zip_path,
        code_sha256=code_sha256,
        worker_env=worker_env,
        worker_cmd=worker_cmd,
    )


def _tick(rd: int, args, boot: _Boot, out_weights: Path, prev_ckpt: Path | None, log) -> _Round:
    """tick 段：一轮 = 备语料 → 发布 job → 起云 worker → 等结果 → 校验落位 → 计量对账。"""
    if rd > 1:
        # 合成下一轮语料（真实 run 由 rollout 落盘；harness 复制上一轮 shard）
        src_it = boot.traj_dir / f"it{rd - 1}"
        dst_it = boot.traj_dir / f"it{rd}"
        if dst_it.exists():
            rmtree_best_effort(dst_it)
        shutil.copytree(src_it, dst_it)
    shard_dirs_r = iter_shard_dirs(ShardScanSpec(traj_dir=str(boot.traj_dir), it=rd))
    assert shard_dirs_r, f"it{rd} 无 shard"
    init_path = str(out_weights) if rd > 1 else str(boot.init_w)
    m = publish_job(
        PublishSpec(
            job_root=boot.work / "jobs",
            jsonl_path=str(boot.work / "training_log.jsonl"),
            run_id="smoke-loopback",
            it=rd,
            traj_dir=str(boot.traj_dir),
            shard_dirs=shard_dirs_r,
            init_weights_path=init_path,
            ckpt_remote_dir=str(prev_ckpt) if prev_ckpt else None,
            commit=boot.commit,
            code_sha256=boot.code_sha256,
            code_zip_path=boot.code_zip_path,
            course=boot.course_bytes.decode("utf-8"),
            course_fp=boot.course_fp,
            reward_formula=boot.course.reward.formula,
            formula_hash=boot.course.reward_spec().identity(),
            metrics_version=METRICS_VERSION,
            gamma=float(boot.course.gamma),
            lam=float(boot.course.lam),
            mode="per-tick",
            epochs=args.epochs,
            mb=512,
            lr=float(boot.course.lr),
            kl_coef=0.0,
            kl_cap=None,
            adv_norm="auto",
            shuffle=True,
            schedule_raw=boot.course.ppo_schedule_dicts(),
            slim=True,
        ),
        log=log,
    )
    jid = m["job_id"]
    log(
        f"it{rd} job published: {jid} (data_fp={m['data_fp'][:12]}… "
        f"payload={m['payload_sha256'][:12]}… slim={m.get('slim')} "
        f"opt_sha={str(m.get('opt_sha'))[:12]}…)"
    )

    t0 = time.time()
    log(f"it{rd} starting cloud worker: {' '.join(boot.worker_cmd)}")
    proc = subprocess.run(
        boot.worker_cmd, cwd=str(ROOT), env=boot.worker_env, timeout=600, **POPEN_NO_WINDOW
    )
    if proc.returncode != 0:
        raise _WorkerExitError(f"cloud worker exited rc={proc.returncode} (it{rd})")
    result = wait_job(
        WaitJobSpec(
            base_url=boot.hub_url, token=args.token, jid=jid, timeout_sec=300, poll_sec=1, log=log
        )
    )
    verify_and_land(
        LandSpec(
            result=result,
            manifest=m,
            init_weights_path=init_path,
            traj_dir=str(boot.traj_dir),
            it=rd,
            out_weights=str(out_weights),
            log=log,
        )
    )
    sec = time.time() - t0
    mark_job_completed(str(boot.work / "training_log.jsonl"), jid)

    # M0 计量对账 + M2 blob 命中（hub 实测 == 发布归档 == worker 实测）
    up_bytes = _check_round_wire(rd, m, boot.store, jid, result, boot.work)
    return _Round(
        jid=jid,
        up_bytes=up_bytes,
        result=result,
        ckpt=boot.traj_dir / f"it{rd}" / "ppo_ckpt_remote",
        sec=sec,
        landed_wver=hashlib.sha256(out_weights.read_bytes()).hexdigest(),
    )


def _report_smoke(boot: _Boot, out_weights: Path, rounds: list[_Round], log) -> None:
    """report 段：末轮产物 + 账本双态断言 → SMOKE PASS 一行（含逐轮 up_bytes）→ 关假云 server。"""
    last = rounds[-1]
    _assert_smoke_final(
        out_weights,
        last.landed_wver,
        boot.init_weights_fp,
        boot.traj_dir,
        len(rounds),
        boot.work,
        last.jid,
    )
    agg = last.result.get("agg", {})
    log(
        f"SMOKE PASS: rounds={len(rounds)} up_bytes={[r.up_bytes for r in rounds]} "
        f"last_round={last.sec:.1f}s jid={last.jid} "
        f"steps={agg.get('steps')} chunks={agg.get('chunks')} "
        f"kl={agg.get('kl')} ppo_sec={last.result.get('ppo_sec')} "
        f"landed_wver={last.landed_wver[:12]}…"
    )
    boot.srv.shutdown()
    boot.th.join(timeout=5)


def main() -> int:
    args = _smoke_parser().parse_args()

    def log(msg: str) -> None:
        _log(f"{msg}")

    boot = _boot(args, log)
    out_weights = boot.work / "weights.json"
    rounds = max(2, int(args.rounds))
    done: list[_Round] = []
    prev_ckpt: Path | None = None
    try:
        for rd in range(1, rounds + 1):
            rnd = _tick(rd, args, boot, out_weights, prev_ckpt, log)
            done.append(rnd)
            prev_ckpt = rnd.ckpt
    except _WorkerExitError as e:
        log(f"FATAL: {e}")
        return 1
    _report_smoke(boot, out_weights, done, log)
    return 0

if __name__ == "__main__":
    run_main(main)
