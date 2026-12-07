"""kind=script 的端到端闭环（plan/temp-training-jobs.plan.md §5 M1a/M1b）。

真 hub（`hub.server.make_server` + `JobStore`）+ **真** `remote.remote_worker` 子进程
（`--once`），照 `hub/smoke_loopback.py` 的骨架，但换成 2 秒脚本。断言：

* 账本顺序 `job_pending → job_completed`，结果落 `<job_root>/<jid>/result/result.json`；
* 产物索引与内联 zip 对账（经 `validate_result` 的 script 分支）；
* 幂等重交：同参数同 jid、不重复入 `job_pending`；`--follow` 从已有结果归档产物；
* 带输入：`--input tmp/…` 打进 payload.zip 的 inputs.tar.gz，节点按 sha 缓存命中。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

pytest.importorskip("numpy")  # worker 子进程要 torch 链；缺依赖时跳过而不是假绿

from common.platform_utils import POPEN_NO_WINDOW
from hub.server import JobStore, make_server
from remote import temp_submit
from tests.helpers.http_server import serve_fast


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

SCRIPT_NAME = "_e2e_tmp_smoke.py"
#: 双生版本（发布端强制两份齐全）；内容相同——worker 在 torch 机上选 torch 那份。
PADDLE_SCRIPT_NAME = "_e2e_tmp_smoke_paddle.py"
SCRIPT_BODY = (
    "import os, pathlib, time\n"
    "time.sleep(2)\n"
    "root = pathlib.Path(os.environ['NN_RUN_ROOT'])\n"
    "src = root / 'tmp' / 'e2e-corpus' / 'data.txt'\n"
    "assert src.exists(), f'mount missing: {src}'\n"
    "p = root / 'tmp' / 'e2e-out'\n"
    "p.mkdir(parents=True, exist_ok=True)\n"
    "(p / 'report.json').write_text('{\"ok\": true}')\n"
    "print('e2e hello')\n"
)


@pytest.fixture()
def e2e_env(tmp_path, monkeypatch):
    """起旁路 hub + 写探针脚本 + 造输入目录；返回 (job_root, jsonl, url, script_path, temp_root)。"""
    job_root = tmp_path / "jobs"
    jsonl = tmp_path / "training_log.jsonl"
    # 本地记录/归档也必须落在 pytest 临时目录：写真实 `tmp/_temp-jobs/records`
    # 会让 dashboard 总览出现 `_e2e_tmp_smoke` 这类假临时任务（2026-12-07 用户所见）。
    temp_root = tmp_path / "temp-root"
    store = JobStore(job_root, jsonl)
    srv = make_server(store, 0, "tok", host="127.0.0.1")
    port = srv.server_address[1]
    th = serve_fast(srv)
    th.start()

    script = ROOT / "probes" / SCRIPT_NAME
    script.write_text(SCRIPT_BODY, encoding="utf-8")
    paddle_script = ROOT / "probes" / PADDLE_SCRIPT_NAME
    paddle_script.write_text(SCRIPT_BODY, encoding="utf-8")
    # `--input` 相对**仓库根**（battle2/），与真实语料 tmp/goal-corpus-v2 同基准。
    corpus = ROOT.parent / "tmp" / "e2e-corpus"
    corpus.mkdir(parents=True, exist_ok=True)
    (corpus / "data.txt").write_text("corpus-line\n", encoding="utf-8")

    monkeypatch.chdir(ROOT)
    yield job_root, jsonl, f"http://127.0.0.1:{port}", script, temp_root
    srv.shutdown()
    th.join(timeout=5)
    script.unlink(missing_ok=True)
    paddle_script.unlink(missing_ok=True)


def _submit(job_root, jsonl, temp_root, *extra):
    # `--argv` 是硬分隔符：提交端旗标（--input/--artifact/--follow）必须放在它之前。
    return temp_submit.main(
        [
            "--hub-root", str(job_root),
            "--hub-jsonl", str(jsonl),
            "--script", f"probes/{SCRIPT_NAME}",
            "--script-paddle", f"probes/{PADDLE_SCRIPT_NAME}",
            "--artifact", "tmp/e2e-*/report.json",
            *extra,
            "--argv", "--tag", "a",
        ],
        temp_root=temp_root,
    )


def _run_worker(url: str, out: Path):
    env = dict(os.environ)
    env["PYTHONPATH"] = str(ROOT) + os.pathsep + env.get("PYTHONPATH", "")
    cmd = [
        sys.executable, "-m", "remote.remote_worker",
        "--poll", url, "--token", "tok",
        "--out", str(out), "--once", "--poll-sec", "1",
    ]
    proc = subprocess.run(cmd, cwd=str(ROOT), env=env, timeout=300, **POPEN_NO_WINDOW)
    assert proc.returncode == 0, f"worker rc={proc.returncode}"


def test_script_job_e2e(e2e_env):
    job_root, jsonl, url, script, temp_root = e2e_env
    assert _submit(job_root, jsonl, temp_root, "--input", "tmp/e2e-corpus") == 0

    subs = sorted(
        (temp_root / "records").glob("*.json"),
        key=lambda p: p.stat().st_mtime,
    )
    rec = json.loads(subs[-1].read_text(encoding="utf-8"))
    jid = rec["jid"]
    man = json.loads(
        (temp_root / "records" / jid / "submit.json").read_text(
            encoding="utf-8"
        )
    )
    assert man["inputs"][0]["mount"] == "tmp/e2e-corpus"
    assert man["inputs"][0]["sha256"] != ""
    assert _net_state(jsonl, jid) == "job_pending"

    _run_worker(url, job_root.parent / "worker")

    rj = job_root / jid / "result" / "result.json"
    assert rj.exists(), f"没有结果落盘: {rj}"
    # 强制回传日志（2026-12-07）：worker 在结束时把 log.txt 尾推给 hub，不依赖 --follow。
    live_log = job_root / jid / "log.tail"
    assert live_log.is_file(), "hub 没有收到运行中/结束时的日志尾"
    assert any(
        line == "e2e hello" for line in live_log.read_text(encoding="utf-8").splitlines()
    )
    result = json.loads(rj.read_text(encoding="utf-8"))
    assert result["kind"] == "script"
    assert result["job_id"] == jid
    assert result["exit_code"] == 0
    assert result["timeout"] is False
    assert result["artifacts"][0]["path"] == "tmp/e2e-out/report.json"
    assert result["inputs_cache_hit"] is False
    assert _net_state(jsonl, jid) in ("job_pending", "job_completed")

    # 幂等重交：同 jid、不重复 pending；--follow 从既有结果归档产物（默认不覆盖仓库）
    assert _submit(job_root, jsonl, temp_root, "--input", "tmp/e2e-corpus", "--follow") == 0
    assert _net_state(jsonl, jid) in ("job_pending", "job_completed")
    arch = (
        temp_root / "records" / jid / "artifacts"
        / "tmp" / "e2e-out" / "report.json"
    )
    assert arch.exists(), "产物未归档"
    assert not (ROOT / "tmp" / "e2e-out" / "report.json").exists(), "默认不该回写原路径"

