"""test_remote_iter_real_bun.py — M3 验收：节点侧 rollout 与本机直跑**等价**。

plan/remote-wire-remediation.plan.md §5.5①：「同 (stage, seed)、同权重，节点产出的
shard 与本地 bun rollout 逐字节一致（data_fp 相等是必要不充分，要直接 diff 文件）」。

⚠ 2026-12-25 精度口径（承接 `src/nn/conv/conv.ts` 头部推论）：native（FMA 收缩）与 wasm
本来就**不逐位相同**（差 ~1 ulp），两条路径的 features 后端可能各自选 native / wasm。
因此本文件现在的判据是：**同后端仍逐字节一致；跨后端时非 .npy 文件逐字节一致，
.npy 浮点张量按 conv attestation 容差 `1e-5 × max(1, max|ref|)` 对账**（容差常量与
`conv_native_adapter.ts::ATTEST_TOLERANCE` 同源）。这既保住「节点路径没引入语义差异」，
又不把已经声明为容差等价的后端差异当成 bug。

本文件的做法比「节点 vs 本机」更严格也更便宜：**同一个 argv**（由
`biz.iter_job.build_iter_spec` 生成，与上云时发给节点的完全一样）跑两遍——
  A 直跑（subprocess + cwd=dirA）
  B 过 `run_iter_rollout`（cwd=job_dir）
然后逐文件 diff。命令都一样还一致，说明节点路径没有引入任何差异（剩下的只是导出器
自身的确定性，那由本仓既有的 determinism 纪律守着）。

⚠ 为什么不在 `e2e/` 下：那一层的契约是 **hermetic**（`e2e/conftest.py` 明写「不需要
bun / 真节点 / weights fixture」）——本文件需要真 bun，放进 e2e 会让「e2e 是自足层」
这个说法失真。故留在 tests/ 层并显式 skip（缺 bun 即跳过，CI 上不会红）。

权重来自**仓内** v5 腿 A golden fixture（`tests/fixtures/student-golden-extra.json`）：
不再去 `weights/` 找本地权重——那是 .gitignore 的本机状态（且 obs-v5 之后 v4 及更早
档位的权重会被 `infer.ts` 的档位判据**响亮拒收**，拿它当夹具 = 换台机器就整文件失败）。
"""

from __future__ import annotations

import base64
import json
import os
import shutil
import sys
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import worker.iter_rollout as iter_rollout
from common.protocol import (
    TS_CODE_NAME,
    data_fp,
    iter_expected_data_fp,
    validate_rollout_spec,
)
from remote.hub_client import pack_ts_code_zip
from tests.subproc_util import run_utf8
from worker.iter_job import build_iter_spec
from worker.iter_rollout import run_iter_rollout
from worker.iter_run import IterRunSpec

REPO_ROOT = ROOT.parent
#: 每局 tick 上限——验收只要「采到 shard 并逐位可比」，不要长局（本文件要秒级跑完）。
MAX_TICKS = 120
#: 权重夹具：仓内 v5 腿 A golden（h64/d8，policy_extra=true，value [1,165]）。
GOLDEN = REPO_ROOT / "tests/fixtures/student-golden-extra.json"


def _widen_stem_to_v7(entry: dict) -> dict:
    """旧 golden 的 stem 是 18ch（16 obs + 2 coord）；v7 内核要 19ch（17 obs + 2 coord）。

    与 `tests/native-parity.test.ts::widenStemToV7` **同一三段式**（同为 golden 的 v7 加宽）：
    旧 16 列（obs）原位 | 新第 16 列（v7 `dist_enemy`）置 0 | 旧 coord 两列后移一列。
    不加宽的话本文件的 `feat == native` 断言永远不可能成立——`conv_wasm_adapter.ts` /
    `conv_native.h` 都按 `IN_CH=19` 写死了 in16 槽位，18ch 权重会被**正确**拒收回落 TS
    （2026-11-02 并入 origin/goal-nn 时红在这里）。零列 ⇒ 新通道喂什么都不影响输出，
    A/B 两条路径仍逐字节可比。
    """
    import numpy as np

    h, c, k1, k2 = entry["shape"]
    old = np.frombuffer(base64.b64decode(entry["data"]), dtype="<f4").reshape(h, c, k1, k2)
    new = np.zeros((h, c + 1, k1, k2), dtype="<f4")
    new[:, : c - 2] = old[:, : c - 2]
    new[:, c - 1 :] = old[:, c - 2 :]  # coord 两列后移；新列留在 0
    return {
        "shape": [h, c + 1, k1, k2],
        "data": base64.b64encode(new.tobytes()).decode("ascii"),
    }


def _write_weights(dst: Path) -> None:
    """把 golden fixture 写成 exporter 吃的 weights JSON（arch 由 fixture 头部派生）。"""
    g = json.loads(GOLDEN.read_text(encoding="utf-8"))
    params = dict(g["params"])
    params["stem.weight"] = _widen_stem_to_v7(params["stem.weight"])
    dst.write_text(
        json.dumps(
            {
                "arch": {
                    "kind": "student",
                    "h": g["h"],
                    "d": g["d"],
                    "policyExtra": True,
                },
                "params": params,
            }
        ),
        encoding="utf-8",
    )


BUN = shutil.which("bun")

pytestmark = pytest.mark.skipif(
    BUN is None or not GOLDEN.exists(),
    reason="需要真 bun 与仓内 golden 权重夹具（tests/fixtures/student-golden-extra.json）",
)


def _host_native_lib_rel() -> str | None:
    """本机在 native 矩阵里的目标库（相对仓根的 posix 路径）；不在矩阵里返回 None。

    口径必须与 TS 侧一致（`process.platform` / `process.arch`）：python 的 machine()
    给的是 `AMD64`/`x86_64`/`aarch64`/`arm64`，要映射成 TS 的 `x64`/`arm64`；
    `darwin`/`linux`/`win32` 两边同名。
    """
    import platform as _pl

    machine = _pl.machine().lower()
    arch = "x64" if machine in ("amd64", "x86_64") else "arm64" if machine in ("aarch64", "arm64") else None
    if arch is None:
        return None
    plat = sys.platform  # 'win32' / 'linux' / 'darwin'（与 process.platform 同名）
    lib = {"win32": "conv_native.dll", "darwin": "conv_native.dylib"}.get(
        plat, "conv_native.so"
    )
    rel = f"src/nn/conv/prebuilt/{plat}-{arch}/{lib}"
    return rel if (REPO_ROOT / rel).exists() else None


def _rollout_args() -> SimpleNamespace:
    return SimpleNamespace(
        goal_rollout=False,
        intent_rollout=False,
        max_ticks=MAX_TICKS,
        difficulty="hard",
        dodge="",
        course_obj=None,
        course_path="",
        course_frozen_bytes=None,
        # 2026-09-19：export-rl-rollout 无 --lives-override 即响亮失败（x20 命数事故
        # 根因修复）。训练侧由课程合并恒传；本测试无课程，须显式给出。
        lives_override=1,
        player_level=0,
    )


#: 与 `src/nn/conv/conv_native_adapter.ts::ATTEST_TOLERANCE` 同口径：native FMA ↔ wasm
#: 差 ~1 ulp，逐张量容差 = `ATTEST_TOLERANCE × max(1, max|wasm|)`。
CONV_ATTEST_TOLERANCE = 1e-5


def _shard_files(d: Path) -> dict[str, bytes]:
    return {
        f.name: f.read_bytes()
        for f in sorted(d.iterdir())
        if f.is_file()
    }


def _assert_shard_file_equivalent(name: str, a: bytes, b: bytes, *, same_backend: bool) -> None:
    """同后端逐字节；跨后端只对 `.npy` 与 manifest 的 `feat` 记账放后端容差。"""
    if same_backend:
        assert a == b, f"{name} 逐字节不一致（节点路径引入了差异）"
        return
    if name == "manifest.json":
        # `feat` 就是 features 后端记账（native / wasm），跨后端必然不同；其余字段（含
        # stage/seed/score/outcome/样本统计）仍必须逐项相等（elapsedSec 按既有口径豁免）。
        ma, mb = json.loads(a), json.loads(b)
        for m in (ma, mb):
            m.pop("feat", None)
            m.pop("elapsedSec", None)
        assert ma == mb, "manifest.json 除 feat/elapsedSec 外有差异"
        return
    if not name.endswith(".npy"):
        assert a == b, f"{name} 逐字节不一致（节点路径引入了差异）"
        return
    import numpy as np

    arr_a, arr_b = np.frombuffer(a, dtype=np.float32), np.frombuffer(b, dtype=np.float32)
    assert arr_a.shape == arr_b.shape, f"{name} 形状不同：{arr_a.shape} vs {arr_b.shape}"
    if arr_a.size == 0:
        return
    # obs.npy 的 padding 槽是 NaN（不是数值差）：NaN 掩码必须逐位一致，只在有限值上比容差。
    nan_a, nan_b = np.isnan(arr_a), np.isnan(arr_b)
    assert np.array_equal(nan_a, nan_b), f"{name} NaN 掩码不同（不是精度差）"
    finite = ~nan_a
    if not np.any(finite):
        return
    bound = CONV_ATTEST_TOLERANCE * max(1.0, float(np.max(np.abs(arr_a[finite]))))
    diff = float(
        np.max(np.abs(arr_a[finite].astype(np.float64) - arr_b[finite].astype(np.float64)))
    )
    assert diff <= bound, f"{name} native↔wasm 差 {diff:.3e} > attestation 容差 {bound:.3e}"


def test_node_runner_shards_byte_identical_to_direct_run(tmp_path: Path) -> None:
    spec = validate_rollout_spec(
        build_iter_spec(_rollout_args(), [(0, 0)], wver="WVER" * 16, workers=1, hub_bun=str(BUN))
    )
    argv = spec["argv"][0]

    # 0) TS 运行时 = **真的** 走 pack_ts_code_zip（这一跑顺带验证白名单够用：
    #    缺一个 .ts/.wasm 都会在这里炸，而不是等上云那一刻）。
    ts_zip = tmp_path / TS_CODE_NAME
    pack_ts_code_zip(REPO_ROOT, ts_zip)
    ts_root = tmp_path / "tsroot"
    with zipfile.ZipFile(ts_zip) as zf:
        zf.extractall(ts_root)
    assert (ts_root / "tools/sim/export-rl-rollout.ts").exists()
    assert (ts_root / "src/nn/conv/prebuilt/wasm/conv.wasm").exists(), \
        "wasm 内核没进 ts_code —— 云机上卷积会直接炸"
    # native 共享库同理：云机没有 clang、也不持仓库，只能靠 ts_code 带过去；
    # 漏了它不会报错，只会**静默**回落 wasm（每局 1338ms）。
    host_lib = _host_native_lib_rel()
    if host_lib is not None:
        assert (ts_root / host_lib).exists(), \
            f"native 库没进 ts_code（{host_lib}）——云机上会静默回落 wasm"

    # 两个目录各放一份同名权重（argv 里是 `--weights init_weights.json`，job 目录相对）
    dir_a = tmp_path / "direct"
    dir_b = tmp_path / "viarunner"
    for d in (dir_a, dir_b):
        d.mkdir(parents=True)
        _write_weights(d / "init_weights.json")

    # A：直跑（等价于「本机 rollout」）——cwd = TS 根，job 侧路径绝化（与节点侧同一规则）
    # run_utf8：裸 text=True 在 zh-CN Windows 按 cp936 解码 bun 的 UTF-8 stdout，
    # 读线程 UnicodeDecodeError → stdout=None → assert 消息再 TypeError（§30）。
    exec_argv = iter_rollout._exec_argv(argv, dir_a)
    p = run_utf8(
        [str(BUN), *exec_argv],
        cwd=str(ts_root),
        timeout=180,
    )
    assert p.returncode == 0, (
        f"直跑失败：{(p.stdout or '')[-2000:]}\n{(p.stderr or '')[-2000:]}"
    )

    # B：过节点侧执行器（真 bun + 真 TS 树 + 真权重）
    out = run_iter_rollout(
        IterRunSpec(
            job_dir=dir_b,
            spec=spec,
            ts_dir=ts_root,
            log=lambda _m: None,
        )
    )

    # 两侧同形（`w0/rl_s0_seed0`，与本机 rollout 一致）
    shard = Path("w0") / "rl_s0_seed0"
    fa = _shard_files(dir_a / shard)
    fb = _shard_files(dir_b / shard)
    assert set(fa) == set(fb), f"文件集不同：{sorted(fa)} vs {sorted(fb)}"
    assert fa, "shard 目录为空——导出器没写盘？"

    # 先看两条路径实际用的 features 后端，再决定逐字节还是按 conv attestation 容差对账。
    man_a = json.loads((dir_a / shard / "manifest.json").read_text(encoding="utf-8"))
    man_b = json.loads((dir_b / shard / "manifest.json").read_text(encoding="utf-8"))
    assert man_a.get("feat") in ("native", "wasm"), man_a.get("feat")
    assert man_b.get("feat") in ("native", "wasm"), man_b.get("feat")
    if host_lib is not None and os.environ.get("NN_NATIVE") != "0":
        # 库在包里 ⇒ 至少直跑路径要走 native（证明模块相对路径解析在搬过家的树里成立）；
        # 池化 worker 在负载下可能首用 attestation 不过回落 wasm，精度差按下方容差放行。
        assert man_a.get("feat") == "native", (
            f"解包树里没走 native（feat={man_a.get('feat')}）—— 库在包里但加载失败？"
        )
    same_backend = man_a.get("feat") == man_b.get("feat")
    for name in fa:
        _assert_shard_file_equivalent(name, fa[name], fb[name], same_backend=same_backend)

    # 声明集 = 实产集（同一个 data_fp 函数两侧各算一次）
    assert data_fp([dir_b / shard]) == iter_expected_data_fp(spec)
    assert out["report"]["shards"] == 1
    assert out["report"]["games"] == 1

    # 长驻池**真的接上了**（这是全仓唯一「真 bun + 真导出器」走池的路径）：
    # 协议漂移（serve-loop.ts 改了标记/argv 约定）会让池静默回落一次性 —— 只慢不错，
    # 所以必须在这里响亮地钉住「服务过」这个事实，否则 1.59× 会在无人察觉时消失。
    stats = out["serve_pool"]
    assert stats is not None and stats["served"] == 1, (
        f"真 bun 路径没走长驻池：{stats}（--serve 协议漂移？）"
    )

    # 报告口径与直跑一致（elapsedSec 是唯一允许不同的字段）
    rep_a = json.loads((dir_a / "w0" / "_rl_report.json").read_text(encoding="utf-8"))
    rep_b = json.loads((dir_b / "w0" / "_rl_report.json").read_text(encoding="utf-8"))
    assert rep_a.get("wver") == "WVER" * 16  # argv 里的 wver 真的进了 shard manifest
    rep_a.pop("elapsedSec", None)
    rep_b.pop("elapsedSec", None)
    assert rep_a == rep_b
    # 节点侧聚合报告（combine_reports 的输出）必须落在单局口径上
    assert out["report"]["totalTicks"] == rep_b["totalTicks"]
    assert out["report"]["totalSamples"] == rep_b["totalSamples"]
    assert out["report"]["outcomes"] == rep_b["outcomes"]
    assert out["report"]["winRate"] == rep_b["winRate"]


def test_bun_version_reported_for_selfcheck(tmp_path: Path) -> None:
    """§5.3 启动自检：节点必须能报出 bun 版本（对账同 major.minor 的前提）。"""
    assert BUN is not None
    # 直接跑被测函数（不依赖 resolve_bun 的环境）——空串也允许（旧 bun），但必须不抛。
    assert iter_rollout.bun_version(str(BUN)) == "" or iter_rollout.bun_version(str(BUN))[0].isdigit()
