"""kind=script 提交/产物门的**单测**（不真跑 worker；plan §4.2/§4.4 的单元面）。

覆盖：确定性 `inputs.tar.gz`、发布幂等（同 jid/字节一致/账本去重）、产物两段门
（扩展名白名单 / 单文件 ≤2MB，经执行器公共入口；压缩后 zip ≤8MB 由 protocol 用例钉）、
取活优先级（PPO/iter 先于 script）、归档与 `--restore-inplace` 的边界（仅 `tmp/**`）。
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import sys
import tarfile
import zipfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from common.errors import ProtocolError
from common.manifest import normalize_manifest
from remote import temp_submit
from remote.hub_publish import publish_script_job, script_job_id
from remote.job_lifecycle import rank_candidates
from remote.publish_spec import ScriptPublishSpec
from remote.script_job import ARTIFACT_FILE_MAX, ScriptJobSpec, run_script_job


def _net_state(jsonl: Path, jid: str) -> str:
    """账本里该 jid 的净态（测试内自查；口径与 hub 一致：取最后一条三态事件）。"""
    net = ""
    try:
        for line in jsonl.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if (
                isinstance(e, dict)
                and e.get("job_id") == jid
                and e.get("event") in ("job_pending", "job_completed", "job_cancelled")
            ):
                net = str(e["event"])
    except OSError:
        return ""
    return net


# ---------------------------------------------------------------- 输入打包


def test_pack_inputs_deterministic_and_layout(tmp_path):
    src = tmp_path / "corpus"
    (src / "sub").mkdir(parents=True)
    (src / "a.txt").write_text("A", encoding="utf-8")
    (src / "sub" / "b.txt").write_text("B", encoding="utf-8")

    raw1, entries1 = temp_submit.pack_inputs([("corpus", "tmp/corpus")], repo_root=tmp_path)
    raw2, entries2 = temp_submit.pack_inputs([("corpus", "tmp/corpus")], repo_root=tmp_path)
    assert raw1 == raw2, "同输入两次打包必须逐字节相同"
    assert entries1 == entries2
    e = entries1[0]
    assert e["mount"] == "tmp/corpus" and e["bytes"] == len(raw1)
    assert e["sha256"] == hashlib.sha256(raw1).hexdigest()
    with tarfile.open(fileobj=io.BytesIO(raw1), mode="r:gz") as tf:
        names = tf.getnames()
        assert "tmp/corpus/a.txt" in names and "tmp/corpus/sub/b.txt" in names
        for m in tf.getmembers():
            assert m.mtime == 0 and m.uid == 0 and m.gid == 0


def test_cli_rejects_unsafe_input_path(tmp_path):
    with pytest.raises(SystemExit):
        temp_submit.main(
            ["--hub-root", str(tmp_path), "--hub-jsonl", str(tmp_path / "j.jsonl"),
             "--script", "probes/x.py", "--input", "../outside"]
        )


def test_module_entry_reads_sys_argv():
    """`python -m remote.temp_submit --help` 必须能走通（回归：main() 读了未导入的 sys）。"""
    import subprocess

    r = subprocess.run(
        [sys.executable, "-m", "remote.temp_submit", "--help"],
        cwd=str(ROOT), capture_output=True, text=True, timeout=60,
    )
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip()


def test_argv_is_verbatim_after_delimiter(tmp_path):
    """`--argv` 之后原样交给脚本：脚本的 `--seed/--timeout` 不得被提交端吞掉。

    回归（2026-12-07）：云端路径曾连 `--argv` 都没带，实验用默认参数静默跑；
    即使带了，argparse 的 `nargs='*'` 也会把 `--seed` 当成提交端自己的选项。
    """
    rc = temp_submit.main(
        [
            "--hub-root", str(tmp_path / "jobs"),
            "--hub-jsonl", str(tmp_path / "log.jsonl"),
            "--script", "probes/x.py",
            "--timeout", "600",
            "--argv", "--seed", "7", "--timeout", "5", "--out", "tmp/o",
        ],
        temp_root=tmp_path / "temp-root",
    )
    assert rc == 0
    man_path = next((tmp_path / "jobs").glob("*/manifest.json"))
    man = json.loads(man_path.read_text(encoding="utf-8"))
    assert man["argv"] == ["--seed", "7", "--timeout", "5", "--out", "tmp/o"]
    assert man["timeout_sec"] == 600
    # 记录必须落在注入根（2026-12-07 回归：测试写真实 `tmp/_temp-jobs/records`，
    # dashboard 总览就把这些假任务当临时任务显示成 `_e2e_tmp_smoke` /「未知」）。
    rec = json.loads(
        (tmp_path / "temp-root" / "records" / f"{man['job_id']}.json").read_text(encoding="utf-8")
    )
    assert rec["script"] == "probes/x.py"
    assert not (temp_submit.TEMP_JOBS_DIR / f"{man['job_id']}.json").exists()


def test_prepare_hub_paths_default_temp_namespace(tmp_path):
    """空 hub 参数 ⇒ 落在临时命名空间，并自动补开课标记（hub 派发闸）。

    纯函数 + 显式注入（不用 monkeypatch 改模块状态）：行为断言直接打返回值与盘上事实。
    """
    root = tmp_path / "_temp-jobs"
    hr, hj = temp_submit.prepare_hub_paths("", "", repo_root=tmp_path, temp_root=root)
    assert hr == root / "remote-jobs"
    assert hj == root / "training_log.jsonl"
    assert (root / "training-enabled.txt").exists()
    assert hr.is_dir()


def test_prepare_hub_paths_relative_against_repo_root(tmp_path):
    """相对 hub 路径按**仓库根**解析（旧实现按 cwd=nn-training ⇒ hub 看不见 job）。"""
    root = tmp_path / "_temp-jobs"
    hr, hj = temp_submit.prepare_hub_paths(
        "tmp/some-course/remote-jobs",
        "tmp/some-course/training_log.jsonl",
        repo_root=tmp_path,
        temp_root=root,
    )
    assert hr == tmp_path / "tmp" / "some-course" / "remote-jobs"
    assert hj == tmp_path / "tmp" / "some-course" / "training_log.jsonl"
    # 显式指向真实课程时**不**代写开课标记（否则会把停掉的课重新派发）
    assert not (tmp_path / "tmp" / "some-course" / "training-enabled.txt").exists()


# ---------------------------------------------------------------- 发布幂等


def test_publish_script_job_idempotent(tmp_path):
    job_root = tmp_path / "jobs"
    jsonl = tmp_path / "training_log.jsonl"
    code_zip = b"PK\x05\x06" + b"\x00" * 18  # 空 zip 也能过 sha（发布端不解包）
    spec = ScriptPublishSpec(
        job_root=job_root,
        jsonl_path=jsonl,
        manifest={
            "proto": 1,
            "kind": "script",
            "commit": "dirty",
            "seed": "20261207",
            "script": "probes/x.py",
            "argv": ["--limit", "2"],
            "inputs": [],
            "artifacts": ["tmp/x/report.json"],
            "timeout_sec": 60,
        },
        code_zip=code_zip,
    )
    r1 = publish_script_job(spec)
    jid = r1["jid"]
    assert jid == script_job_id("probes/x.py", ["--limit", "2"], [],
                               r1["code_sha256"], "20261207")
    jd = job_root / jid
    assert (jd / "payload.zip").exists() and (jd / "manifest.json").exists()
    assert (jd / "code.zip").read_bytes() == code_zip
    man = json.loads((jd / "manifest.json").read_text(encoding="utf-8"))
    assert man["job_id"] == jid and man["runId"] == f"temp-{jid}"
    assert man["payload_sha256"] == r1["payload_sha256"]
    p1 = (jd / "payload.zip").read_bytes()

    # 重发同参数：同 jid、字节一致、账本仍只有一条 pending
    r2 = publish_script_job(spec)
    assert r2["jid"] == jid
    assert (jd / "payload.zip").read_bytes() == p1
    assert _net_state(jsonl, jid) == "job_pending"


# ---------------------------------------------------------------- 取活优先级（D4）


def test_script_jobs_rank_after_ppo_iter():
    """D4：候选里只要有非 script 的活，script 排最后；全非 script 时顺序与旧行为一致。"""
    cands = [
        {"job_id": "s1", "kind": "script"},
        {"job_id": "p1", "kind": "ppo"},
        {"job_id": "i1", "kind": "iter"},
        {"job_id": "b1", "kind": "bc"},
    ]
    prios = {"s1": "highest", "p1": "low", "i1": "medium", "b1": "none"}
    order = [c["job_id"] for c in rank_candidates(cands, prios)]
    assert set(order[:3]) == {"p1", "i1", "b1"} and order[3] == "s1"
    # 非 script 内部仍按 priority 降序（medium > low > none）
    assert order[:3] == ["i1", "p1", "b1"]
    only_ppo = [{"job_id": "p1", "kind": "ppo"}, {"job_id": "b1", "kind": "bc"}]
    # priority 降序：low(p1) > none(b1)
    assert [c["job_id"] for c in rank_candidates(only_ppo, prios)] == ["p1", "b1"]


# ---------------------------------------------------------------- 产物门（走公共执行器入口）


def _mk_job(tmp_path: Path, body: str, artifacts: list[str], jid: str = "abc123def4567890"):
    jd = tmp_path / jid
    jd.mkdir(parents=True)
    with zipfile.ZipFile(jd / "code.zip", "w") as zf:
        zf.writestr("probes/hello.py", body)
    man = normalize_manifest(
        {
            "proto": 1,
            "kind": "script",
            "job_id": jid,
            "runId": f"temp-{jid}",
            "it": 0,
            "commit": "dirty",
            "code_sha256": hashlib.sha256((jd / "code.zip").read_bytes()).hexdigest(),
            "payload_sha256": "p" * 64,
            "seed": "20261207",
            "script": "probes/hello.py",
            "argv": [],
            "timeout_sec": 60,
            "artifacts": artifacts,
        }
    )
    return jd, man


def test_artifacts_whitelist_and_per_file_gate(tmp_path):
    body_ok = (
        "import os, pathlib\n"
        "root = pathlib.Path(os.environ['NN_RUN_ROOT'])\n"
        "(root/'tmp/out').mkdir(parents=True, exist_ok=True)\n"
        "(root/'tmp/out/report.json').write_text('{}', encoding='utf-8')\n"
        "(root/'tmp/out/weights.pt').write_text('big', encoding='utf-8')\n"
    )
    jd, man = _mk_job(tmp_path, body_ok, ["tmp/out/*"])
    res = run_script_job(ScriptJobSpec(jid=man["job_id"], manifest=man, job_dir=jd))
    assert res["exit_code"] == 0
    assert [a["path"] for a in res["artifacts"]] == ["tmp/out/report.json"]

    body_big = body_ok.replace("'{}'", repr("x" * (ARTIFACT_FILE_MAX + 1)))
    jd2, man2 = _mk_job(tmp_path, body_big, ["tmp/out/*"], jid="bbbbbbbbbbbbbbbb")
    with pytest.raises(ProtocolError, match=r"预检上限"):
        run_script_job(ScriptJobSpec(jid=man2["job_id"], manifest=man2, job_dir=jd2))


# ---------------------------------------------------------------- 归档


def _result_with_zip(files: dict[str, bytes]) -> dict:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for k, v in files.items():
            zf.writestr(k, v)
    return {
        "artifacts_zip_b64": base64.b64encode(buf.getvalue()).decode("ascii"),
        "artifacts": [{"path": k, "sha256": "0" * 64, "bytes": len(v)}
                      for k, v in files.items()],
    }


def test_archive_default_vs_inplace(tmp_path):
    res = _result_with_zip({"tmp/e2e-out/report.json": b"{}", "other/place.json": b"{}"})
    root = tmp_path / "temp-jobs"
    nn_root = tmp_path / "nn-training"
    dests = temp_submit._archive_artifacts(
        "jid1", res, restore_inplace=False, root=root, nn_root=nn_root
    )
    assert len(dests) == 2  # 归档目录照单全收
    dests2 = temp_submit._archive_artifacts(
        "jid1", res, restore_inplace=True, root=root, nn_root=nn_root
    )
    # --restore-inplace 只写回 tmp/**
    assert all(d.startswith(str(nn_root / "tmp")) for d in dests2)
    assert len(dests2) == 1


# ---------------------------------------------------------------- 重跑（rerun）


def test_publish_after_completion_is_a_noop_unless_rerun(tmp_path):
    """净态 completed 时再发同一命令：**不会重跑**且要如实说出来；`--rerun` 才真的重开张。

    （2026-12-07 评审 P1：旧行为只覆盖物料、不补 pending，`--follow` 还会把上一轮那份
    `result/result.json` 当本轮结果返回——静默空转。）
    """
    job_root = tmp_path / "jobs"
    jsonl = tmp_path / "training_log.jsonl"
    spec = ScriptPublishSpec(
        job_root=job_root,
        jsonl_path=jsonl,
        manifest={
            "proto": 1,
            "kind": "script",
            "commit": "dirty",
            "seed": "20261207",
            "script": "probes/x.py",
            "argv": [],
            "inputs": [],
            "artifacts": [],
            "timeout_sec": 60,
        },
        code_zip=b"PK\x05\x06" + b"\x00" * 18,
    )
    r1 = publish_script_job(spec)
    jid = r1["jid"]
    assert r1["enqueued"] is True
    # 模拟跑完：结算事实在盘 + 账本 job_completed
    jd = job_root / jid
    (jd / "result").mkdir()
    (jd / "result" / "result.json").write_text('{"exit_code": 0}', encoding="utf-8")
    with open(jsonl, "a", encoding="utf-8") as f:
        f.write(json.dumps({"event": "job_completed", "job_id": jid}) + "\n")

    r2 = publish_script_job(spec)
    assert r2["enqueued"] is False and r2["net_state"] == "job_completed"
    assert _net_state(jsonl, jid) == "job_completed"
    assert (jd / "result" / "result.json").exists(), "非 rerun 不该动别人的结算事实"

    r3 = publish_script_job(spec, rerun=True)
    assert r3["enqueued"] is True and r3["jid"] == jid
    assert _net_state(jsonl, jid) == "job_pending"
    assert not (jd / "result").exists(), "rerun 必须清掉 landed 事实（否则补了 pending 也领不到）"


# ---------------------------------------------------------------- 租约续命（心跳）


def test_script_job_beats_while_running(tmp_path):
    """执行器必须**周期性**打心跳（2026-12-07 评审 P0）：hub 的 `CLAIM_TTL_SEC=300`
    靠心跳续租；一次性脚本原先全程零上报 ⇒ 15 分钟后被别的节点重领重跑。"""
    import time

    jd, man = _mk_job(tmp_path, "import time\ntime.sleep(1.2)\n", [], jid="dddddddddddddddd")
    beats: list[float] = []
    t0 = time.monotonic()
    res = run_script_job(
        ScriptJobSpec(
            jid=man["job_id"],
            manifest=man,
            job_dir=jd,
            beat=lambda: beats.append(time.monotonic() - t0),
            beat_sec=0.3,
        )
    )
    assert res["exit_code"] == 0
    assert len(beats) >= 3, f"心跳太少：{beats}"
    assert beats[0] < 0.5, f"首个心跳必须立刻打（claim 后无宽限）：{beats}"


def test_script_job_survives_a_failing_beat(tmp_path):
    """心跳失败不致命：hub 抖动不该把活杀掉（下一次心跳再续）。"""
    jd, man = _mk_job(tmp_path, "import time\ntime.sleep(0.8)\n", [], jid="eeeeeeeeeeeeeeee")

    def boom() -> None:
        raise RuntimeError("hub 不可达")

    res = run_script_job(
        ScriptJobSpec(jid=man["job_id"], manifest=man, job_dir=jd, beat=boom, beat_sec=0.2)
    )
    assert res["exit_code"] == 0 and res["timeout"] is False
