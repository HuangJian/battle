"""tests/remote/test_bundle.py —— **全离线**任务包（`remote/bundle.py`）：导出 → 搬运 → 导入 → 自主跑完。

用户需求（2026-09-17）：「hub 支持打包导出训练任务（课程、初始权重、代码），以 kaggle/colab
官方支持方式上传云机后，云机能全程自主完成训练」。本文件钉三件事：

  1. **包里有跑完整段所需的一切**：导出后逐件对账（plan/manifest/init/opt/code/ts），导入即得到
     可直接续跑的产物目录（起点 checkpoint + TS 树就位）。
  2. **包是不可信输入**：搬运截断（sha/字节数不符）、拿错包（magic 不符）、越界成员（zip-slip）
     一律**拒收且不跑任何一局**。
  3. **导入之后不需要 hub、不需要仓**：`run_standalone` 用包里的 `code.zip` 字节喂 `run_job`
     （节点没有仓库可回退、也不该联网去下载代码），从包里那段起点一路跑到 `end_it`。
"""

from __future__ import annotations

import json
import sys
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from common.protocol import (
    ProtocolError,
    encode_opt_tar,
    encode_weights_json,
    normalize_manifest,
    unpack_payload,
)
from remote.artifacts import ArtifactStore, sha256_bytes
from remote.bundle import (
    BUNDLE_INDEX,
    BUNDLE_MAGIC,
    BundleSpec,
    export_bundle,
    import_bundle,
    read_bundle_index,
    replace_when_released,
    stage_option_weights,
)
from remote.download import BlobAsk
from remote.job_spec import RunJobSpec
from remote.plan_handoff import (
    RunSetup,
    seed_demo_blob_cache,
    seed_opt_blob_cache,
    seed_ref_blob_cache,
)
from remote.run_loop import run_standalone
from worker.plan import PlanSpec, build_plan, dump_plan, planned_iters


# P0-8 第一百五十九刀：批量装配点 —— 本文件的历史直打逐步收口到这里。
def _set(monkeypatch, target, *, raising=True, **over) -> None:
    """给一个模块/对象装一组覆盖（本文件的批量装配点）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value, raising=raising)




INIT_W = b'{"format":"nn-weights-json","params":{"w":0}}'
OPT_W = b'{"format":"intent-weights-json","params":{"w":1}}'
CODE_ZIP = b"PK\x03\x04" + b"py-code" * 50


def _quiet(_m: str) -> None:
    """日志静音。"""


def _args(**over: object) -> SimpleNamespace:
    base: dict = {
        "curriculum_stages": "",
        "curriculum_start": 4,
        "curriculum_every": 8,
        "curriculum_grow": 4,
        "seeds_per_stage": 2,
        "rotate_stages": 2,
        "stages": "0-3",
        "seed_rotate": 0,
        "seeds": "1-2",
        "total_stages": 4,
        "max_ticks": 700,
        "difficulty": "hard",
        "goal_rollout": False,
        "intent_rollout": False,
        "dodge": "",
        "course_obj": None,
        "course_frozen_bytes": None,
    }
    base.update(over)
    return SimpleNamespace(**base)


def _manifest(plan: dict, *, it: int, code_sha: str) -> dict:
    m = {
        "proto": 1,
        "kind": "run",
        "runId": "run-bundle",
        "it": int(it),
        "job_id": "j" * 16,
        "commit": "c" * 40,
        "code_sha256": code_sha,
        "course": "// course jsonc\n{}",
        "course_fp": "f" * 64,
        "reward_formula": "score",
        "formula_hash": "h" * 40,
        "metrics_version": 1,
        "gamma": 0.995,
        "lam": 0.95,
        "mode": "per-tick",
        "seed": "s" * 64,
        "epochs": 1,
        "mb": 8,
        "lr": 3e-4,
        "init_weights_fp": sha256_bytes(INIT_W),
        "data_fp": "d" * 64,
        "payload_sha256": "p" * 64,
        "ts_code_sha256": "t" * 64,
        "rollout": {
            "argv": [["tools/sim/export-rl-rollout.ts", "--out", "w0"]],
            "wver": sha256_bytes(INIT_W),
            "workers": 1,
            "game_timeout_sec": 0.0,
            "bun": "bun",
        },
        "plan_sha256": sha256_bytes(dump_plan(plan)),
    }
    return normalize_manifest(m)


class _SharingViolationError(PermissionError):
    """Windows 共享冲突（`WinError 32`）。POSIX 上造不出真货 ⇒ 子类带 `winerror` 即可喂判据。"""

    winerror = 32


def test_export_waits_out_a_sharing_violation_on_the_replace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """hub 正在递送旧包 ⇒ 原子替换撞 Windows 共享锁，**有界重试**后导出照常成功。

    2026-11-01：与 `test_offline_task_pack` 那条 flake 同机制——客户端收完最后一块时，
    服务端线程可能还没退出 `with open`。Linux 允许 rename 覆盖打开中的文件，Windows 不允许，
    而重导就是「写 `out.tmp` 再原子替换」⇒ 撞上就整条导出失败（不是慢，是错）。
    """
    calls = {"n": 0}
    real_replace = Path.replace

    def flaky(self: Path, target: Path) -> Path:
        calls["n"] += 1
        if calls["n"] == 1:
            raise _SharingViolationError(13, "sharing violation")
        return real_replace(self, target)

    _set(monkeypatch, Path, replace=flaky)
    out, index, _plan = _export(tmp_path)
    assert calls["n"] >= 2, "撞锁之后必须再试一次"
    assert out.is_file() and index["run_id"] == "run-bundle"


def test_export_does_not_retry_real_permission_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """非共享冲突的 `PermissionError`（无 `winerror` / POSIX 权限）⇒ 立刻抛，不拖 10s。"""
    calls = {"n": 0}

    def denied(self: Path, target: Path) -> Path:
        calls["n"] += 1
        raise PermissionError(13, "denied")

    _set(monkeypatch, Path, replace=denied)
    with pytest.raises(PermissionError):
        _export(tmp_path)
    assert calls["n"] == 1


def test_replace_wait_is_bounded(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """等到上界仍被占 ⇒ 抛（真出现句柄泄漏时导出照旧失败，不被吞成慢导出）。"""
    tmp = tmp_path / "a.zip.tmp"
    tmp.write_bytes(b"y")
    out = tmp_path / "a.zip"
    out.write_bytes(b"x")

    def never(self: Path, target: Path) -> Path:
        raise _SharingViolationError(13, "still open")

    _set(monkeypatch, Path, replace=never)
    with pytest.raises(PermissionError):
        replace_when_released(tmp, out, timeout=0.0)


def _export(
    tmp_path: Path, *, it: int = 3, n: int = 3, option_weights: bytes | None = None
) -> tuple[Path, dict, dict]:
    """造一个任务包（含 opt/code/ts 三件可选与必需件），返回 (zip, index, plan)。"""
    plan = build_plan(
        PlanSpec(
            args=_args(), it=it - 1, iters_total=it - 1 + n, rotate_seed=5, max_iters=n, log=_quiet
        )
    )
    m = _manifest(plan, it=it, code_sha=sha256_bytes(CODE_ZIP))
    src = tmp_path / "src"
    src.mkdir(parents=True, exist_ok=True)
    (src / "init_weights.json").write_bytes(INIT_W)
    (src / "code.zip").write_bytes(CODE_ZIP)
    with zipfile.ZipFile(src / "ts_code.zip", "w") as z:
        z.writestr("tools/sim/export-rl-rollout.ts", "// ts\n")
    (src / "opt.tar").write_bytes(b"opt-" + b"x" * 32)
    if option_weights is not None:
        (src / "option_weights.json").write_bytes(option_weights)
    out = tmp_path / "tools.task.zip"
    index = export_bundle(
        BundleSpec(
            out_zip=out,
            manifest=m,
            plan_bytes=dump_plan(plan),
            init_weights_path=src / "init_weights.json",
            code_zip_path=src / "code.zip",
            option_weights_path=(src / "option_weights.json") if option_weights is not None else None,
            ts_code_zip_path=src / "ts_code.zip",
            opt_tar_path=src / "opt.tar",
            hub_url="https://hub.example",
            note="test export",
        )
    )
    return out, index, plan


def test_option_low_bundle_carries_the_frozen_option_weights(tmp_path: Path) -> None:
    """option-low 的冻结上层策略随包走：云机没有仓，`nn-training/weights/**` 不在 code/ts 树里。"""
    zip_path, index, _plan = _export(tmp_path, option_weights=OPT_W)
    assert index["parts"]["option_weights.json"]["bytes"] == len(OPT_W)
    dest = tmp_path / "art-opt"
    import_bundle(zip_path, dest)
    assert (dest / "option_weights.json").read_bytes() == OPT_W


def test_stage_option_weights_puts_them_where_the_plan_reads_them(tmp_path: Path) -> None:
    """计划里 `--option-weights` 是导出机的相对路径 ⇒ 导入时铺回 job 根（幂等）。"""
    root = tmp_path / "art"
    root.mkdir()
    (root / "option_weights.json").write_bytes(OPT_W)
    (root / "plan.json").write_text(
        json.dumps(
            {
                "argv_template": [
                    [
                        "tools/sim/export-option-low-rollout.ts",
                        "--option-weights",
                        "nn-training/weights/hier-option-def/opt.json",
                        "--out",
                        "w0",
                    ]
                ]
            }
        ),
        encoding="utf-8",
    )
    target = root / "nn-training" / "weights" / "hier-option-def" / "opt.json"
    assert stage_option_weights(root) == str(target)
    assert target.read_bytes() == OPT_W
    mtime = target.stat().st_mtime_ns
    assert stage_option_weights(root) == str(target)  # 同字节不重写
    assert target.stat().st_mtime_ns == mtime


def test_stage_option_weights_refuses_escape_paths(tmp_path: Path) -> None:
    """包是不可信输入：绝对路径 / `..` 一律不铺（不许写出 job 根）。"""
    root = tmp_path / "art"
    root.mkdir()
    (root / "option_weights.json").write_bytes(OPT_W)
    (root / "plan.json").write_text(
        json.dumps({"argv_template": [["x.ts", "--option-weights", "../outside.json"]]}),
        encoding="utf-8",
    )
    assert stage_option_weights(root) == ""
    assert not (tmp_path / "outside.json").exists()
    assert (root / "option_weights.json").read_bytes() == OPT_W


# ────────────────────────── 导出 / 导入 ──────────────────────────


def test_export_then_import_lays_out_resumable_artifacts(tmp_path: Path) -> None:
    """导入后 = 可直接续跑的产物目录：起点 checkpoint（权重+动量）+ TS 树 + 索引就位。"""
    zip_path, index, plan = _export(tmp_path, it=3, n=3)
    assert index["magic"] == BUNDLE_MAGIC
    assert (index["it"], index["end_it"]) == (3, 5)
    assert set(index["parts"]) >= {"plan.json", "manifest.json", "init_weights.json", "code.zip"}
    dest = tmp_path / "art"
    got = import_bundle(zip_path, dest)
    assert got["end_it"] == 5
    assert got["hub_url"] == "https://hub.example"
    # ★ 2026-10-11 事故回归：导入**不再**铺 `it-{manifest.it}`。
    # 旧行为把起点铺到「本段要跑的第一轮」那一格（`it-003`），而真正的起点是
    # `plan.start_it`（`it-002`）—— 同一份起点被两份定位逻辑各铺一次，补传腿先把
    # 无账本行的那一份推上 hub 并锁死首写 ⇒ 真 it1（权重 + 读数）永不到岸。
    # 起点现在只有一个事实源：`open_run_context` → `_seed_start_checkpoint`。
    assert not list(dest.glob("it-*")), "导入不铺任何 it-NNN（起点由播种腿铺）"
    assert (dest / "ts_code" / "tools" / "sim" / "export-rl-rollout.ts").exists()
    assert (dest / "code.zip").read_bytes() == CODE_ZIP
    assert json.loads((dest / BUNDLE_INDEX).read_text(encoding="utf-8"))["run_id"] == "run-bundle"
    assert json.loads((dest / "plan.json").read_text(encoding="utf-8"))["end_it"] == plan["end_it"]


def test_import_rejects_tampered_part(tmp_path: Path) -> None:
    """搬运转场（dataset/Drive）截断或篡改 ⇒ 逐件对账当场拒收——绝不能带着坏起点开跑。"""
    zip_path, _idx, _plan = _export(tmp_path)
    broken = tmp_path / "broken.zip"
    with zipfile.ZipFile(zip_path) as zin, zipfile.ZipFile(broken, "w") as zout:
        for item in zin.infolist():
            raw = zin.read(item.filename)
            if item.filename == "init_weights.json":
                raw = raw[:-1] + b"!"  # 改一个字节（长度不变，只有 sha 能抓住）
            zout.writestr(item, raw)
    with pytest.raises(ProtocolError) as ei:
        import_bundle(broken, tmp_path / "art-t")
    assert "init_weights.json 与索引不符" in str(ei.value)


def test_import_rejects_zip_slip_member(tmp_path: Path) -> None:
    """越界成员（zip-slip）一律拒收：这个 zip 的来源是「人搬来的文件」，是最不可信的输入。"""
    zip_path, _idx, _plan = _export(tmp_path)
    evil = tmp_path / "evil.zip"
    with zipfile.ZipFile(zip_path) as zin, zipfile.ZipFile(evil, "w") as zout:
        for item in zin.infolist():
            zout.writestr(item, zin.read(item.filename))
        zout.writestr("../../pwned.txt", b"x")
    with pytest.raises(ProtocolError) as ei:
        import_bundle(evil, tmp_path / "art-e")
    assert "zip-slip" in str(ei.value) or "越界" in str(ei.value)
    assert not (tmp_path.parent / "pwned.txt").exists()


def test_index_rejects_foreign_or_corrupt_zip(tmp_path: Path) -> None:
    """拿错包（magic 不符）/ 损坏 zip：读索引这一步就停，不做任何落盘。"""
    other = tmp_path / "other.zip"
    with zipfile.ZipFile(other, "w") as z:
        z.writestr(BUNDLE_INDEX, json.dumps({"magic": "something-else", "proto": 1}))
    with pytest.raises(ProtocolError) as e1:
        read_bundle_index(other)
    assert "身份不符" in str(e1.value)
    notzip = tmp_path / "not.zip"
    notzip.write_bytes(b"this is not a zip")
    with pytest.raises(ProtocolError):
        read_bundle_index(notzip)


def test_export_refuses_mismatched_plan_and_missing_pieces(tmp_path: Path) -> None:
    """导出侧三道自检：计划 sha 与 manifest 不符 / 缺 code.zip / 缺 ts_code.zip。"""
    zip_path, _idx, plan = _export(tmp_path / "keep")
    src = tmp_path / "keep" / "src"
    m = _manifest(plan, it=3, code_sha=sha256_bytes(CODE_ZIP))
    with pytest.raises(ProtocolError) as e1:
        export_bundle(
            BundleSpec(
                out_zip=tmp_path / "x1.zip",
                manifest=m,
                plan_bytes=dump_plan(plan) + b" ",
                init_weights_path=src / "init_weights.json",
                code_zip_path=src / "code.zip",
                ts_code_zip_path=src / "ts_code.zip",
            )
        )
    assert "plan_bytes" in str(e1.value)
    with pytest.raises(ProtocolError) as e2:
        export_bundle(
            BundleSpec(
                out_zip=tmp_path / "x2.zip",
                manifest=m,
                plan_bytes=dump_plan(plan),
                init_weights_path=src / "init_weights.json",
                code_zip_path=tmp_path / "nope.zip",
                ts_code_zip_path=src / "ts_code.zip",
            )
        )
    assert "code.zip" in str(e2.value)
    with pytest.raises(ProtocolError) as e3:
        export_bundle(
            BundleSpec(
                out_zip=tmp_path / "x3.zip",
                manifest=m,
                plan_bytes=dump_plan(plan),
                init_weights_path=src / "init_weights.json",
                code_zip_path=src / "code.zip",
                ts_code_zip_path=tmp_path / "nope-ts.zip",
            )
        )
    assert "ts_code.zip" in str(e3.value)
    assert zip_path.exists()  # 原包不受失败影响


# ────────────────────────── 导入 → 无 hub 自主跑完 ──────────────────────────


class _FakeRunJob:
    """`run_job` 替身：记录每次调用 + **断言 payload/代码都在 preloaded 里**（全离线的关键）。"""

    def __init__(self) -> None:
        self.calls: list[dict] = []

    def __call__(self, spec: RunJobSpec) -> dict:
        m = normalize_manifest(spec.job["manifest"])
        pl = spec.preloaded
        assert isinstance(pl, dict)
        assert pl.get("code_zip"), "全离线必须随 payload 带 code.zip 字节（节点没仓库）"
        assert pl.get("ts_code_zip"), "全离线必须随 payload 带 ts_code.zip 字节（节点没仓库）"
        assert spec.base_url == "" and spec.token == "", "全离线不许有网络依赖"
        self.calls.append({"it": int(m["it"]), "init_fp": m["init_weights_fp"]})
        weights = json.dumps({"it": m["it"], "n": len(self.calls)}).encode()
        return {
            "job_id": m["job_id"],
            "data_fp": m["data_fp"],
            "init_weights_fp": m["init_weights_fp"],
            "weights_json": encode_weights_json(weights),
            "opt_tar_b64": encode_opt_tar(b"opt-" + str(m["it"]).encode()),
            "agg": {
                "policy": 0.1,
                "value": 0.2,
                "entropy": 0.3,
                "kl": 0.01,
                "mean_ret": 0.5,
                "steps": 10,
                "chunks": 1,
            },
            "report": {
                "games": 2,
                "shards": 2,
                "winRate": 0.5,
                "totalSamples": 20,
                "totalTicks": 200,
                "elapsedSec": 1.0,
                "outcomes": {"win": 1, "loss": 1},
            },
            "commit_echo": m["commit"],
            "ppo_sec": 0.5,
            "wire": {},
        }


def test_imported_bundle_runs_whole_segment_without_hub(tmp_path: Path) -> None:
    """核心承诺：导入 → `run_standalone` 从包里的起点跑到 end_it（无网络、无仓库）。"""
    zip_path, _idx, plan = _export(tmp_path, it=3, n=3)
    dest = tmp_path / "art2"
    import_bundle(zip_path, dest)
    fake = _FakeRunJob()
    res = run_standalone(
              RunSetup(
                  artifacts_dir=dest,
                  run_job_fn=fake,
                  code_cache_dir=tmp_path / "cc",
                  log=_quiet,
              )
          )
    want = planned_iters(plan)  # 4, 5
    assert [c["it"] for c in fake.calls] == want
    assert fake.calls[0]["init_fp"] == sha256_bytes(INIT_W)  # 起点就是包里的权重
    assert res["it_end"] == plan["end_it"]
    store = ArtifactStore(dest, run_id="run-bundle")
    for it in [plan["start_it"], *want]:
        assert store.weights_path(it).exists()
    # 起点那一格（`plan.start_it`）：**只落权重 + opt**（动量随包来，见 `_seed_start_checkpoint`
    # 的包根 `opt.tar` 回退），且**不记账**。这正是 2026-10-11 事故里被当成 it1 推上 hub 的形状。
    assert store.weights_path(plan["start_it"]).read_bytes() == INIT_W
    assert store.opt_path(plan["start_it"]).stat().st_size > 0
    rows = [json.loads(x) for x in (dest / "metrics.jsonl").read_text().splitlines() if x.strip()]
    # 账本只记**真跑过的轮**（起点是 checkpoint 不放账本——`ArtifactStore.checkpoint(row=None)`）
    assert [r["it"] for r in rows] == want
    assert plan["start_it"] not in [r["it"] for r in rows]
    assert json.loads((dest / "state.json").read_text(encoding="utf-8"))["state"] == "complete"
    # 再跑一次：无事可做（续跑判定认得出同一段；不会从 start_it 重来）
    again = _FakeRunJob()
    res2 = run_standalone(
               RunSetup(
                   artifacts_dir=dest,
                   run_job_fn=again,
                   code_cache_dir=tmp_path / "cc2",
                   log=_quiet,
               )
           )
    assert again.calls == []
    assert res2["run_state"] == "noop" and res2["it_end"] == plan["end_it"]


def test_payload_of_offline_round_carries_init_weights(tmp_path: Path) -> None:
    """逐轮 payload 仍带 `init_weights.json`（与在线上云轮同构；替身/真身都靠它取起点）。"""
    zip_path, _idx, _plan = _export(tmp_path, it=2, n=1)
    dest = tmp_path / "art3"
    import_bundle(zip_path, dest)

    seen: list[bytes] = []

    def _spy(spec: RunJobSpec) -> dict:
        pl = spec.preloaded
        assert isinstance(pl, dict)
        z = tmp_path / "payload.tar.xz"
        z.write_bytes(pl["payload_zip"])
        out = tmp_path / "unpack"
        out.mkdir(parents=True, exist_ok=True)
        unpack_payload(z, out)
        seen.append((out / "init_weights.json").read_bytes())
        return _FakeRunJob()(spec)

    run_standalone(
        RunSetup(
            artifacts_dir=dest,
            run_job_fn=_spy,
            code_cache_dir=tmp_path / "cc3",
            log=_quiet,
        )
    )
    assert seen and seen[0] == INIT_W


# ────────────────────────── demo bank 离线件 ──────────────────────────

DEMO_RAW = b"demo-npz" + b"y" * 64


def test_export_import_carries_demo_blob(tmp_path: Path) -> None:
    """demo 腿任务包自动带 demo.npz：job 目录 blob.demo → 包件 → 导入落盘（sha 对账）。"""
    from common.protocol import blob_path

    plan = build_plan(
        PlanSpec(
            args=_args(), it=2, iters_total=4, rotate_seed=5, max_iters=3, log=_quiet
        )
    )
    m = _manifest(plan, it=3, code_sha=sha256_bytes(CODE_ZIP))
    m["demo_sha"] = sha256_bytes(DEMO_RAW)
    m["demo_bc_coef"] = 0.02
    m["demo_per_mb"] = 128
    m = normalize_manifest(m)
    src = tmp_path / "srcd"
    src.mkdir(parents=True, exist_ok=True)
    (src / "init_weights.json").write_bytes(INIT_W)
    (src / "code.zip").write_bytes(CODE_ZIP)
    with zipfile.ZipFile(src / "ts_code.zip", "w") as z:
        z.writestr("tools/sim/export-rl-rollout.ts", "// ts\n")
    jd = tmp_path / "job"
    jd.mkdir(parents=True, exist_ok=True)
    blob_path(jd, "demo").write_bytes(DEMO_RAW)
    out = tmp_path / "task-demo.zip"
    index = export_bundle(
        BundleSpec(
            out_zip=out,
            manifest=m,
            plan_bytes=dump_plan(plan),
            init_weights_path=src / "init_weights.json",
            code_zip_path=src / "code.zip",
            ts_code_zip_path=src / "ts_code.zip",
            job_dir=jd,
            hub_url="https://hub.example",
            note="test demo export",
        )
    )
    assert "demo.npz" in index["parts"], index["parts"].keys()
    dest = tmp_path / "artd"
    import_bundle(out, dest)
    assert (dest / "demo.npz").read_bytes() == DEMO_RAW


def test_seed_demo_blob_cache_from_artifacts(tmp_path: Path) -> None:
    """启动期种子：产物目录 demo.npz → blob_cache/<sha>；二次调用命中；缺件响亮拒绝。"""
    from remote.artifacts import sha256_bytes as _sha

    raw = b"demo-npz" + b"z" * 32
    sha = _sha(raw)
    art = tmp_path / "art"
    art.mkdir(parents=True, exist_ok=True)
    (art / "demo.npz").write_bytes(raw)
    work = tmp_path / "work"
    m = {"demo_sha": sha}
    seed_demo_blob_cache(
        manifest=m, job_dir=tmp_path / "jd", work_dir=work, artifacts_root=art, log=_quiet
    )
    assert (work / "blob_cache" / sha).read_bytes() == raw
    # 二次调用走缓存命中（删源文件仍能过）
    (art / "demo.npz").unlink()
    seed_demo_blob_cache(
        manifest=m, job_dir=tmp_path / "jd", work_dir=work, artifacts_root=art, log=_quiet
    )
    # 缺件：响亮拒绝（不等 it1 PPO 才炸）
    with pytest.raises(ProtocolError):
        seed_demo_blob_cache(
            manifest=m,
            job_dir=tmp_path / "jd2",
            work_dir=tmp_path / "work2",
            artifacts_root=tmp_path / "empty",
            log=_quiet,
        )
    # 未开 demo（无 sha）：静默 no-op
    seed_demo_blob_cache(
        manifest={}, job_dir=tmp_path, work_dir=tmp_path / "work3", artifacts_root=None,
        log=_quiet,
    )
    assert not (tmp_path / "work3" / "blob_cache").exists()


# ────────────────────────── kickstart ref 离线件（§363） ──────────────────────────
#
# 2026-10-03 现场（x20-adv-hurt 首跑）：发布 slim 把 ref 摘成内容寻址（manifest 只留
# ref_sha），而 export_bundle 只带 code/ts/init —— 云端跑到 it1 的 PPO 装载才炸：离线段
# 逐轮 manifest 是节点本地合成的（hub 上没有这份 job），`resolve_blob` 未命中后向空
# base_url 发 GET ⇒ `ValueError: unknown url type` 重试耗尽、整段失败。
# 修法与 demo 同规：job 目录 blob.ref → 包件 ref_weights.json → 启动期种子 blob_cache。

REF_RAW = b'{"format":"nn-weights-json","params":{"w":1}}' + b"r" * 64


def _export_ref_pack(tmp_path: Path, *, with_blob: bool) -> tuple[Path, dict, dict]:
    """造一个 kickstart 腿任务包（ref_sha 钉住）；`with_blob=False` = job 目录**缺** blob.ref。"""
    from common.protocol import blob_path

    plan = build_plan(
        PlanSpec(
            args=_args(), it=2, iters_total=4, rotate_seed=5, max_iters=3, log=_quiet
        )
    )
    m = _manifest(plan, it=3, code_sha=sha256_bytes(CODE_ZIP))
    m["ref_sha"] = sha256_bytes(REF_RAW)
    m["ref_weights_fp"] = m["ref_sha"]
    m["kickstart_kl"] = 0.1
    m = normalize_manifest(m)
    src = tmp_path / "srcr"
    src.mkdir(parents=True, exist_ok=True)
    (src / "init_weights.json").write_bytes(INIT_W)
    (src / "code.zip").write_bytes(CODE_ZIP)
    with zipfile.ZipFile(src / "ts_code.zip", "w") as z:
        z.writestr("tools/sim/export-rl-rollout.ts", "// ts\n")
    jd = tmp_path / "jobr"
    jd.mkdir(parents=True, exist_ok=True)
    if with_blob:
        blob_path(jd, "ref").write_bytes(REF_RAW)
    out = tmp_path / f"task-ref-{int(with_blob)}.zip"
    index = export_bundle(
        BundleSpec(
            out_zip=out,
            manifest=m,
            plan_bytes=dump_plan(plan),
            init_weights_path=src / "init_weights.json",
            code_zip_path=src / "code.zip",
            ts_code_zip_path=src / "ts_code.zip",
            job_dir=jd,
            hub_url="https://hub.example",
            note="test ref export",
        )
    )
    return out, index, m


def test_export_import_carries_ref_blob(tmp_path: Path) -> None:
    """kickstart 腿任务包自动带 ref_weights.json：job 目录 blob.ref → 包件 → 导入落盘（sha 对账）

    → `run_standalone` 启动期种子进 blob_cache（此后逐轮命中、零传输）。
    """
    out, index, m = _export_ref_pack(tmp_path, with_blob=True)
    assert "ref_weights.json" in index["parts"], index["parts"].keys()
    assert index["parts"]["ref_weights.json"]["sha256"] == m["ref_sha"]
    dest = tmp_path / "artr"
    import_bundle(out, dest)
    assert (dest / "ref_weights.json").read_bytes() == REF_RAW
    fake = _FakeRunJob()
    run_standalone(
        RunSetup(
            artifacts_dir=dest,
            run_job_fn=fake,
            code_cache_dir=tmp_path / "ccr",
            log=_quiet,
        )
    )
    assert fake.calls, "全离线段没跑起来"
    # 种子在**启动期**完成（open_run_context 里），不是等到 it1 的 PPO 装载
    assert (dest / "work" / "blob_cache" / m["ref_sha"]).read_bytes() == REF_RAW


def test_missing_ref_bytes_refuse_at_startup_not_it1(tmp_path: Path) -> None:
    """★ 2026-10-03 现场回归：包里缺 ref 字节时**启动期**响亮拒绝、一轮都不跑——
    旧行为是跑到 it1 的 PPO 装载才向空 base_url 发 GET（unknown url type ×3 重试耗尽）。"""
    out, _index, _m = _export_ref_pack(tmp_path, with_blob=False)
    dest = tmp_path / "artr2"
    import_bundle(out, dest)
    fake = _FakeRunJob()
    with pytest.raises(ProtocolError, match="kickstart ref"):
        run_standalone(
            RunSetup(
                artifacts_dir=dest,
                run_job_fn=fake,
                code_cache_dir=tmp_path / "ccr2",
                log=_quiet,
            )
        )
    assert fake.calls == [], "缺 ref 字节时一轮都不该跑（必须在启动期拒绝）"


def test_seed_ref_blob_cache_from_artifacts(tmp_path: Path) -> None:
    """启动期种子：产物目录 ref_weights.json → blob_cache/<sha>；二次调用命中；缺件响亮拒绝。"""

    raw = b'{"format":"nn-weights-json","params":{"w":2}}' + b"k" * 32
    sha = sha256_bytes(raw)
    art = tmp_path / "artr2"
    art.mkdir(parents=True, exist_ok=True)
    (art / "ref_weights.json").write_bytes(raw)
    work = tmp_path / "workr"
    m = {"ref_sha": sha}
    seed_ref_blob_cache(
        manifest=m, job_dir=tmp_path / "jdr", work_dir=work, artifacts_root=art, log=_quiet
    )
    assert (work / "blob_cache" / sha).read_bytes() == raw
    # 二次调用走缓存命中（删源文件仍能过）
    (art / "ref_weights.json").unlink()
    seed_ref_blob_cache(
        manifest=m, job_dir=tmp_path / "jdr", work_dir=work, artifacts_root=art, log=_quiet
    )
    # 缺件：响亮拒绝（不等 it1 的 PPO 装载才炸——旧现场就是那里报 unknown url type）
    with pytest.raises(ProtocolError, match="kickstart ref"):
        seed_ref_blob_cache(
            manifest=m,
            job_dir=tmp_path / "jdr2",
            work_dir=tmp_path / "workr2",
            artifacts_root=tmp_path / "emptyr",
            log=_quiet,
        )
    # 未开 kickstart（无 ref_sha）：静默 no-op
    seed_ref_blob_cache(
        manifest={}, job_dir=tmp_path, work_dir=tmp_path / "workr3", artifacts_root=None,
        log=_quiet,
    )
    assert not (tmp_path / "workr3" / "blob_cache").exists()


# ────────────────────────── 起点动量（opt）离线件 ──────────────────────────


def test_offline_start_opt_reaches_blob_cache(tmp_path: Path) -> None:
    """★ 2026-10-04 现场回归（x20-adv-acc）：起点动量必须**在启动期**种进 blob_cache。

    旧行为：`opt.tar` 字节只在产物目录 / 包根，而合成轮（`plan_run` 用 `run_job("", "")`
    跑）解析 opt 时 `resolve_blob` 只认 `blob_cache/<sha>`（cache / preloaded / download）
    ⇒ it196 处 miss ⇒ 向空 base_url 发 GET：`unknown url type: '/jobs/…/blob?name=opt'`
    ×3 重试耗尽，整段停在 PPO 之前（rollout 每次重试白跑 33s）。
    """
    from common.protocol import BLOB_OPT
    from remote.download import resolve_blob

    zip_path, index, _plan = _export(tmp_path, it=3, n=2)
    assert "opt.tar" in index["parts"], "前置：这个包带了起点动量"
    opt_raw = (tmp_path / "src" / "opt.tar").read_bytes()
    opt_sha = sha256_bytes(opt_raw)
    dest = tmp_path / "artopt"
    import_bundle(zip_path, dest)
    fake = _FakeRunJob()
    run_standalone(
        RunSetup(
            artifacts_dir=dest,
            run_job_fn=fake,
            log=_quiet,
        )
    )
    assert fake.calls, "全离线段没跑起来"
    cache = dest / "work" / "blob_cache" / opt_sha
    assert cache.read_bytes() == opt_raw, "起点动量必须在启动期进 blob_cache（合成轮只认它）"
    # 这道断言同时也是「包根 opt.tar 回退」的守卫：起点那一格也必须有动量。
    # （2026-10-11：删掉 `import_bundle` 的复制后，若 `_seed_start_checkpoint` 不认包根那份，
    # 这里会变空文件/不存在，而合成轮会黍黍归零——一个静默的精度回归。）
    assert (dest / f"it-{_plan['start_it']:03d}" / "opt.tar").stat().st_size == len(opt_raw)
    # 与合成轮**同一次调用形态**：空 base_url + 缓存命中 ⇒ 零网络
    # （旧代码走到 download_blob ⇒ unknown url type ⇒ 整段失败）
    got, hit, src = resolve_blob(
        BlobAsk(blob_root=dest / "work" / "blob_cache",
        name=BLOB_OPT,
        sha=opt_sha,
        inline_b64="",
        jid="j",
        base_url="",
        token="t",
        preloaded=None,
        log=_quiet),
    )
    assert (got, hit, src) == (opt_raw, True, "cache")


def test_seed_opt_blob_cache_sources_and_honest_sha(tmp_path: Path) -> None:
    """`seed_opt_blob_cache`：三个字节来源（产物 → 包根 → job 目录）+ 无字节 ⇒ 空串。

    「空串」是**诚实语义**：合成的下一轮只声明能兑现的 sha —— manifest.opt_sha 是 hub 侧
    地址，自主段没有下载通道，它绝不能当声明往下传（幽灵 sha = 下一轮必失败）。
    """
    from common.protocol import blob_path

    raw = b"opt-tar" + b"o" * 48
    sha = sha256_bytes(raw)
    work = tmp_path / "worko"
    # ① 产物里的 it-N/opt.tar（bundle 导入 / 续跑锚点布局）
    store_opt = tmp_path / "arto" / "it-007" / "opt.tar"
    store_opt.parent.mkdir(parents=True, exist_ok=True)
    store_opt.write_bytes(raw)
    got = seed_opt_blob_cache(
        manifest={"opt_sha": sha},
        store_opt=store_opt,
        job_dir=tmp_path / "jdo",
        work_dir=work,
        log=_quiet,
    )
    assert got == sha and (work / "blob_cache" / sha).read_bytes() == raw
    # ② 包根 opt.tar（job_dir 那份）
    work2 = tmp_path / "worko2"
    jd2 = tmp_path / "packrooto"
    jd2.mkdir(parents=True, exist_ok=True)
    (jd2 / "opt.tar").write_bytes(raw)
    got2 = seed_opt_blob_cache(
        manifest={}, store_opt=tmp_path / "nope" / "opt.tar",
        job_dir=jd2, work_dir=work2, log=_quiet,
    )
    assert got2 == sha and (work2 / "blob_cache" / sha).read_bytes() == raw
    # ③ job 目录 blob.opt（在线腿 job 目录形态）
    work3 = tmp_path / "worko3"
    jd3 = tmp_path / "job3o"
    jd3.mkdir(parents=True, exist_ok=True)
    blob_path(jd3, "opt").write_bytes(raw)
    got3 = seed_opt_blob_cache(
        manifest={}, store_opt=tmp_path / "nope2" / "opt.tar",
        job_dir=jd3, work_dir=work3, log=_quiet,
    )
    assert got3 == sha and (work3 / "blob_cache" / sha).read_bytes() == raw
    # ④ 全无本地字节：即便 manifest 声称有 opt_sha，也**只返回空串**（绝不幽灵声明）
    work4 = tmp_path / "worko4"
    got4 = seed_opt_blob_cache(
        manifest={"opt_sha": "b" * 64},
        store_opt=tmp_path / "nope3" / "opt.tar",
        job_dir=tmp_path / "emptyjdo",
        work_dir=work4,
        log=_quiet,
    )
    assert got4 == "", "没有本地字节就不许声明 sha（合成轮无从兑现）"
    assert not (work4 / "blob_cache").exists()
