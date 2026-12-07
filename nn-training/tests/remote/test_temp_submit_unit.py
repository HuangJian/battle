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
             "--script", "probes/p1c_v2_goal_action.py",
             "--script-paddle", "probes/p1c_v2_goal_action.py",
             "--input", "../outside"]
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
            "--script", "probes/p1c_v2_goal_action.py",
            "--script-paddle", "probes/p1c_v2_goal_action.py",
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
    assert rec["script"] == "probes/p1c_v2_goal_action.py"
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
            "scripts": {"torch": "probes/x.py", "paddle": "probes/x_paddle.py"},
            "argv": ["--limit", "2"],
            "inputs": [],
            "artifacts": ["tmp/x/report.json"],
            "timeout_sec": 60,
        },
        code_zip=code_zip,
    )
    r1 = publish_script_job(spec)
    jid = r1["jid"]
    twin = {"torch": "probes/x.py", "paddle": "probes/x_paddle.py"}
    assert jid == script_job_id("probes/x.py", ["--limit", "2"], [],
                               r1["code_sha256"], "20261207", twin)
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


def test_script_payload_shared_by_same_inputs(tmp_path):
    """同语料、不同 argv 的 job 必须共享同一个 `payload_sha256`（worker 缓存才能命中）。

    回归（2026-12-07）：payload.zip 里曾塞含 job_id/argv 的 manifest 副本 ⇒ 6 个只差
    `--out/--seed` 的 job 得到 6 个不同 sha，同一份 34MB 语料被重复传输 6 次。
    """
    inputs_tar = b"\x1f\x8b\x08\x00" + b"same-corpus" * 100
    digest = hashlib.sha256(inputs_tar).hexdigest()
    code_zip = b"PK\x05\x06" + b"\x00" * 18

    def _publish(argv: list[str]) -> dict:
        return publish_script_job(
            ScriptPublishSpec(
                job_root=tmp_path / "jobs",
                jsonl_path=tmp_path / "training_log.jsonl",
                manifest={
                    "proto": 1,
                    "kind": "script",
                    "commit": "dirty",
                    "seed": "20261207",
                    "script": "probes/x.py",
                    "scripts": {"torch": "probes/x.py", "paddle": "probes/x_paddle.py"},
                    "argv": argv,
                    "inputs": [
                        {"src": "tmp/corpus", "mount": "tmp/corpus",
                         "sha256": digest, "bytes": len(inputs_tar)}
                    ],
                    "artifacts": [],
                    "timeout_sec": 60,
                },
                code_zip=code_zip,
                inputs_tar_gz=inputs_tar,
            )
        )

    a = _publish(["--out", "tmp/a"])
    b = _publish(["--out", "tmp/b"])
    assert a["jid"] != b["jid"]
    assert a["payload_sha256"] == b["payload_sha256"]
    with zipfile.ZipFile(tmp_path / "jobs" / a["jid"] / "payload.zip") as zf:
        assert zf.namelist() == ["inputs.tar.gz"]


def test_code_zip_cache_shared_across_script_jobs(tmp_path):
    """同 code_sha 的第二个 script job 不再下载 code.zip（`code_nbytes=0`）。

    回归（2026-12-07）：code.zip 原先每 job 重下（v1 的已知边界），6 个同代码 job
    白传 6 份；现在按 `code_sha256` 内容寻址，同一 worker 上只下一次。
    """
    from hub.server import JobStore, make_server
    from remote.download import PayloadAsk, ensure_script_payload
    from tests.helpers.http_server import serve_fast

    inputs_tar = b"\x1f\x8b\x08\x00" + b"corpus" * 50
    digest = hashlib.sha256(inputs_tar).hexdigest()
    code_zip = b"PK\x05\x06" + b"\x00" * 18
    job_root = tmp_path / "jobs"
    jsonl = tmp_path / "training_log.jsonl"

    def _publish(argv: list[str]) -> dict:
        return publish_script_job(
            ScriptPublishSpec(
                job_root=job_root,
                jsonl_path=jsonl,
                manifest={
                    "proto": 1,
                    "kind": "script",
                    "commit": "dirty",
                    "seed": "20261207",
                    "script": "probes/x.py",
                    "scripts": {"torch": "probes/x.py", "paddle": "probes/x_paddle.py"},
                    "argv": argv,
                    "inputs": [
                        {"src": "tmp/corpus", "mount": "tmp/corpus",
                         "sha256": digest, "bytes": len(inputs_tar)}
                    ],
                    "artifacts": [],
                    "timeout_sec": 60,
                },
                code_zip=code_zip,
                inputs_tar_gz=inputs_tar,
            )
        )

    a = _publish(["--out", "tmp/a"])
    b = _publish(["--out", "tmp/b"])
    assert a["code_sha256"] == b["code_sha256"]
    srv = make_server(JobStore(job_root, jsonl), 0, "tok", host="127.0.0.1")
    th = serve_fast(srv)
    th.start()
    try:
        base = f"http://127.0.0.1:{srv.server_address[1]}"
        work = tmp_path / "work"
        r1 = ensure_script_payload(
            PayloadAsk(
                base_url=base, token="tok", jid=a["jid"],
                manifest=a["manifest"], work_dir=work,
            )
        )
        r2 = ensure_script_payload(
            PayloadAsk(
                base_url=base, token="tok", jid=b["jid"],
                manifest=b["manifest"], work_dir=work,
            )
        )
        assert r1.code_nbytes > 0
        assert r2.code_nbytes == 0, "第二个 job 必须从 code_zip_cache 取（零下载）"
        assert r1.from_cache is False and r2.from_cache is True
        assert (work / "code_zip_cache" / a["code_sha256"]).is_file()
    finally:
        srv.shutdown()
        th.join(timeout=5)


def test_publish_requires_dual_scripts(tmp_path):
    """未提供双生版本禁止发布（2026-12-07 用户口径）。"""
    with pytest.raises(ProtocolError, match="双生"):
        publish_script_job(
            ScriptPublishSpec(
                job_root=tmp_path / "jobs",
                jsonl_path=tmp_path / "training_log.jsonl",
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
        )


def test_publish_allows_single_script_with_explicit_flag(tmp_path):
    """`--allow-single` 是显式逃生阀：无 scripts 的 manifest 只有它能在发布端放行。"""
    r = publish_script_job(
        ScriptPublishSpec(
            job_root=tmp_path / "jobs",
            jsonl_path=tmp_path / "training_log.jsonl",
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
        ),
        allow_single=True,
    )
    assert r["jid"]
    man = json.loads(
        (tmp_path / "jobs" / r["jid"] / "manifest.json").read_text(encoding="utf-8")
    )
    assert man.get("scripts") is None


def test_cli_single_script_requires_allow_single(tmp_path):
    """CLI：缺 `--script-paddle` 必须显式 `--allow-single`，否则拒发。"""
    base = [
        "--hub-root", str(tmp_path / "jobs"),
        "--hub-jsonl", str(tmp_path / "log.jsonl"),
        "--script", "probes/p1c_v2_goal_action.py",
        "--timeout", "60",
    ]
    with pytest.raises(SystemExit):
        temp_submit.main(base, temp_root=tmp_path / "t1")
    assert temp_submit.main([*base, "--allow-single"], temp_root=tmp_path / "t2") == 0
    assert list((tmp_path / "t2" / "records").glob("*.json"))


def test_probe_script_warnings_flag_device_and_workers(tmp_path):
    """发布前 AST 预检：缺 device= / num_workers=0 警告；__getitem__ 的 CPU 标量豁免。"""
    p = tmp_path / "probe.py"
    p.write_text(
        "import torch\n"
        "from torch.utils.data import DataLoader\n"
        "def f(cells):\n"
        "    return torch.arange(3)\n"
        "def g(ds):\n"
        "    return DataLoader(ds, batch_size=2)\n"
        "class D:\n"
        "    def __getitem__(self, i):\n"
        "        return torch.tensor(i)\n",
        encoding="utf-8",
    )
    ws = temp_submit.probe_script_warnings(p)
    assert [(w.code, w.line) for w in ws] == [("device", 4), ("workers", 6)]
    # __getitem__ 里的 CPU 标量不产生 device 警告
    assert all(w.code != "device" or w.line != 9 for w in ws)

    good = tmp_path / "good.py"
    good.write_text(
        "import torch\n"
        "from torch.utils.data import DataLoader\n"
        "def f(cells):\n"
        "    return torch.arange(3, device=cells.device)\n"
        "def g(ds):\n"
        "    return DataLoader(ds, batch_size=2, num_workers=3)\n",
        encoding="utf-8",
    )
    assert temp_submit.probe_script_warnings(good) == []


def test_backend_accepts_script_only_with_paddle_twin():
    """Paddle 后端只接受带 `scripts.paddle` 的 script；旧单脚本 job 仍拒收。"""
    from remote.job_shell import backend_accepts

    assert backend_accepts("torch", {"kind": "script"})
    assert not backend_accepts("paddle", {"kind": "script"})
    assert not backend_accepts("paddle", {"kind": "script", "scripts": {"torch": "a.py"}})
    assert backend_accepts("paddle", {"kind": "script", "scripts": {"paddle": "b.py"}})
    assert backend_accepts("paddle", {"kind": "ppo"})
    # requires 是节点侧第二道闸（hub 的 claim 闸是第一道）
    assert not backend_accepts("paddle", {"kind": "script", "requires": ["torch"]})
    assert not backend_accepts("torch", {"kind": "script", "requires": ["paddle"]})


def test_script_job_selects_runtime(tmp_path):
    """同一个 job 的两份实现：节点按 backend 选 torch / paddle 那份执行。"""
    jid = "abcdabcdabcdabcd"
    jd = tmp_path / jid
    jd.mkdir()
    with zipfile.ZipFile(jd / "code.zip", "w") as zf:
        for name, tag in (
            ("probes/twin_torch.py", "torch"),
            ("probes/twin_paddle.py", "paddle"),
        ):
            zf.writestr(
                name,
                "import os, pathlib\n"
                "p = pathlib.Path(os.environ['NN_RUN_ROOT']) / 'tmp' / 'out'\n"
                "p.mkdir(parents=True, exist_ok=True)\n"
                f"(p / 'r.txt').write_text({tag!r})\n",
            )
    man = normalize_manifest(
        {
            "proto": 1,
            "kind": "script",
            "job_id": jid,
            "runId": f"temp-{jid}",
            "it": 0,
            "commit": "dirty",
            "code_sha256": hashlib.sha256((jd / "code.zip").read_bytes()).hexdigest(),
            "payload_sha256": "f" * 64,
            "seed": "20261207",
            "script": "probes/twin_torch.py",
            "scripts": {"torch": "probes/twin_torch.py", "paddle": "probes/twin_paddle.py"},
            "argv": [],
            "timeout_sec": 60,
        }
    )
    logs: list[str] = []
    for backend in ("torch", "paddle"):
        res = run_script_job(
            ScriptJobSpec(jid=jid, manifest=man, job_dir=jd, backend=backend, log=logs.append)
        )
        assert res["exit_code"] == 0
        assert res["runtime"] == backend
        assert (jd / "tmp" / "out" / "r.txt").read_text(encoding="utf-8") == backend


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
            "scripts": {"torch": "probes/x.py", "paddle": "probes/x_paddle.py"},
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


def test_script_job_pushes_live_log(tmp_path):
    """运行中/结束时强制回传日志尾（2026-12-07 用户口径）。"""
    jd, man = _mk_job(
        tmp_path,
        "import time\n"
        "print('hello-from-script', flush=True)\n"
        "time.sleep(0.9)\n"
        "print('bye-from-script', flush=True)\n",
        [],
        jid="1111222233334444",
    )
    pushed: list[str] = []
    res = run_script_job(
        ScriptJobSpec(
            jid=man["job_id"],
            manifest=man,
            job_dir=jd,
            log_push=lambda tail: pushed.append(tail) or True,
            log_push_sec=0.3,
        )
    )
    assert res["exit_code"] == 0
    assert pushed, "运行中一次都没推送日志"
    assert any(line == "hello-from-script" for t in pushed for line in t.splitlines())
    assert res["log"]["tail"].splitlines()[-1] == "bye-from-script"


def test_script_job_survives_a_failing_beat(tmp_path):
    """心跳失败不致命：hub 抖动不该把活杀掉（下一次心跳再续）。"""
    jd, man = _mk_job(tmp_path, "import time\ntime.sleep(0.8)\n", [], jid="eeeeeeeeeeeeeeee")

    def boom() -> None:
        raise RuntimeError("hub 不可达")

    res = run_script_job(
        ScriptJobSpec(jid=man["job_id"], manifest=man, job_dir=jd, beat=boom, beat_sec=0.2)
    )
    assert res["exit_code"] == 0 and res["timeout"] is False
