"""test_remote_ppo.py — 远程 PPO（云 hub 协同训练）M1 单测。

覆盖（plan/remote-ppo-architecture.md §9 M1 清单 + §6 D1/D5/D6/D9/D12/D14）：
  * 协议编解码：weights_json / opt_tar base64 往返；
  * 幂等：job_id = sha256(idempotency_key) 稳定、同幂等键重发布不重复 pending；
  * chaos：旧 worker 迟到写回拒收（store_result 409）、job 重发幂等；
  * commit 不一致拒收（result.commit_echo != manifest.commit）；
  * 本地 vs 云 weights_json 字节 + 指纹一致（D12 产出方锁死）；
  * NaN 注入 fail-fast（save_weights_json 拒写坏权重 / reward 非有限拒收）；
  * 账本新事件（job_pending/job_completed）不破坏 last_completed_iter；
  * write_shard manifest 双写修复（落盘字节 == indent=2 版本）；
  * course_fp 血缘：resume 过滤 + 发布端课程校验（坏公式/坏关卡响亮拒绝，免 torch）；
  * hub-server：job 队列/租约/鉴权/jsonl 账本 + 磁盘 IPC 全链路。

免 torch 原则：本文件顶层不 import torch（hub 侧免 torch，D2）。torch 依赖用例
（D12 字节比对 / NaN）延迟导入，与 B7 / test_no_torch_on_import 同款。
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import sys
import tarfile
import threading
import time
from pathlib import Path
from typing import cast

import numpy as np
import pytest

from remote.hub_publish import PublishSpec, publish_job

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from common.protocol import (
    AUTH_HEADER,
    BLOB_INIT,
    BLOB_OPT,
    BLOB_REF,
    LEASE_SEC,
    MANIFEST_REQUIRED,
    PAYLOAD_NAME,
    TS_CODE_NAME,
    WIRE_JOB_CONTENT_TYPE,
    WIRE_JOB_MAGIC,
    WIRE_V2_CONTENT_TYPE,
    WIRE_V2_MAGIC,
    ProtocolError,
    blob_path,
    data_fp,
    decode_opt_tar,
    decode_weights_json,
    encode_opt_tar,
    encode_weights_json,
    find_payload,
    idempotency_key,
    job_seed,
    normalize_manifest,
    pack_job_v2,
    pack_payload,
    pack_result_v2,
    unpack_job_v2,
    unpack_payload,
    unpack_result_v2,
    validate_result,
)
from common.protocol import (
    job_id as make_job_id,
)
from hub.server import JobStore, make_server
from tests.helpers.hub_poll import hub_poll
from tests.helpers.hub_server import mini_manifest
from tests.helpers.ppo_fixtures import write_shard

REPO = ROOT.parent  # git 根（hub_client.REPO_ROOT 与 git_head 用）


# ------------------------------------------------------------------ 协议编解码


def test_weights_json_b64_roundtrip() -> None:
    raw = b'{"format":"nn-weights-json","params":{}}' + b"\x00" * 37
    b64 = encode_weights_json(raw)
    assert decode_weights_json(b64) == raw
    # base64 必须 JSON 安全（hub-server 落盘 result.json 用）
    json.dumps({"weights_json": b64})


def test_opt_tar_b64_roundtrip() -> None:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:") as tf:
        info = tarfile.TarInfo("model.pt")
        payload = b"\x00" * 64
        info.size = len(payload)
        tf.addfile(info, io.BytesIO(payload))
    raw = buf.getvalue()
    assert decode_opt_tar(encode_opt_tar(raw)) == raw


def test_wire_encoding_is_actually_compressed() -> None:
    """回传字段必须真的被压缩（2026-09-10 起 result 上行省 29.6%）。

    守着「有人把 gzip 去掉退化成裸 base64」这种回归：用高度可压的 float-ish 文本作样本，
    要求线上体积显著小于裸 base64。
    """
    # 模拟 weights.json：可压的 JSON 文本（真实样本 gzip 约 1.35×）
    raw = b'{"format":"nn-weights-json","params":{"w":' + b"0.123456789," * 20000 + b"}}"
    wire = encode_weights_json(raw)
    plain = base64.b64encode(raw).decode("ascii")
    assert len(wire) < len(plain) * 0.8, (
        f"线上体积 {len(wire)} 未显著小于裸 base64 {len(plain)} —— 压缩被去掉了？"
    )
    assert decode_weights_json(wire) == raw


def test_wire_decoder_accepts_legacy_uncompressed() -> None:
    """兼容旧格式：未压缩的裸 base64 必须仍能解出（历史 result.json / 在途 payload）。"""
    raw = b'{"format":"nn-weights-json","params":{"legacy":1}}'
    legacy_b64 = base64.b64encode(raw).decode("ascii")
    assert decode_weights_json(legacy_b64) == raw
    assert decode_opt_tar(legacy_b64) == raw


def test_result_v2_wire_roundtrip_and_size() -> None:
    """方案B：v2 体（gzip 裸二进制段）—— 逐字段往返一致，且线上体积显著小于 JSON 体。

    实测（2026-09-10 真实产物）：方案A 的 JSON 体 1,150,615 B -> v2 863,023 B（再省 25.0%，
    相对未压缩的 1,634,596 B 省 47.2%），上行 7.4 s 基准 -> ~3.9 s。
    """
    raw_wj = b'{"format":"nn-weights-json","params":{"w":' + b"0.123456789," * 20000 + b"}}"
    raw_tar = b"\x00\x01\x02\x03" * 40000
    result = {
        "job_id": "j1",
        "weights_json": encode_weights_json(raw_wj),
        "opt_tar_b64": encode_opt_tar(raw_tar),
        "agg": {"policy": 0.1},
        "commit_echo": "c",
    }
    v1 = json.dumps(result, ensure_ascii=False).encode("utf-8")
    v2 = pack_result_v2(result)
    # hub 侧真实路径：逐字段还原（B1 —— 仍还原成方案A 的 base64 串，故下游零改动）
    assert unpack_result_v2(v2) == result
    # 真省：base64 的 33% 膨胀里能拿回大头
    assert len(v2) < len(v1) * 0.9, f"v2 {len(v2)} 未显著小于 JSON 体 {len(v1)}"
    # 魔数区分：v2 走 unpack，旧 JSON 体不会误判
    assert v2.startswith(WIRE_V2_MAGIC)
    assert not v1.startswith(WIRE_V2_MAGIC)
    assert json.loads(v1.decode("utf-8")) == result  # 旧路径照常可用


def test_result_v2_rejects_truncated_or_padded_body() -> None:
    """v2 体必须**响亮拒绝**截断与尾部余料 —— 产物是最贵的字节，不许静默截断。"""
    result = {
        "job_id": "j1",
        "weights_json": encode_weights_json(b"x" * 100),
        "opt_tar_b64": encode_opt_tar(b"y" * 100),
        "agg": {},
    }
    v2 = pack_result_v2(result)
    for bad, why in ((v2[:-7], "截断"), (v2 + b"extra-tail", "尾部余料")):
        try:
            unpack_result_v2(bad)
        except ProtocolError:
            continue
        raise AssertionError(f"{why} 未被拒绝")
    # 长度自洽的残缺体也不能悄悄通过
    try:
        unpack_result_v2(b"NOT_BRV2" + v2[len(WIRE_V2_MAGIC) :])
    except ProtocolError:
        pass
    else:
        raise AssertionError("缺魔数未被拒绝")


def test_job_v2_wire_roundtrip_and_size() -> None:
    """M2 B5：/job 体走 v2（payload/code/blob 裸二进制段）—— 逐字段回旧 JSON 形状，
    省掉 base64 的 33%，且魔数不与旧 JSON 体互认。"""
    manifest = normalize_manifest(mini_manifest())
    payload = b"PK\x03\x04" + bytes(range(256)) * 40
    code = b"zip-code-bytes" * 20
    blobs = {"opt": b"\x00\x01" * 5000, "ref": b"ref-weights" * 100}
    json_body = json.dumps(
        {
            "manifest": manifest,
            "payload_b64": base64.b64encode(payload).decode("ascii"),
            "code_b64": base64.b64encode(code).decode("ascii"),
            "blobs": {k: base64.b64encode(v).decode("ascii") for k, v in blobs.items()},
        },
        ensure_ascii=False,
    ).encode("utf-8")
    v2 = pack_job_v2(manifest, payload, code, blobs)
    got = unpack_job_v2(v2)
    assert got["manifest"] == manifest
    assert base64.b64decode(got["payload_b64"]) == payload
    assert base64.b64decode(got["code_b64"]) == code
    assert set(got["blobs"]) == {"opt", "ref"}
    assert base64.b64decode(got["blobs"]["opt"]) == blobs["opt"]
    # 真省：base64 膨胀都在 payload/code/blob 上，v2 远小于 JSON 体
    assert len(v2) < len(json_body) * 0.8, f"v2 {len(v2)} 未显著小于 JSON 体 {len(json_body)}"
    assert v2.startswith(WIRE_JOB_MAGIC)
    assert not json_body.startswith(WIRE_JOB_MAGIC)
    assert WIRE_JOB_CONTENT_TYPE.endswith("job-v2")
    # 无 code / 无 blob 的退化形态也要能往返（blob 缺省 = 空）
    bare = unpack_job_v2(pack_job_v2(manifest, payload, None))
    assert "code_b64" not in bare and "blobs" not in bare
    assert base64.b64decode(bare["payload_b64"]) == payload


def test_job_v2_rejects_truncated_or_padded_body() -> None:
    """v2 job 体同样**响亮拒绝**截断/尾部余料/缺魔数——绝不让残缺 job 静默通过。"""
    manifest = normalize_manifest(mini_manifest())
    v2 = pack_job_v2(manifest, b"p" * 64, b"c" * 16, {"opt": b"o" * 32})
    for bad, why in (
        (v2[:-7], "截断"),
        (v2 + b"extra-tail", "尾部余料"),
        (b"NOT_BRJ2" + v2[len(WIRE_JOB_MAGIC) :], "缺魔数"),
    ):
        try:
            unpack_job_v2(bad)
        except ProtocolError:
            continue
        raise AssertionError(f"{why} 未被拒绝")


def test_manifest_normalize_required_and_defaults() -> None:
    m = normalize_manifest(mini_manifest())
    for k in MANIFEST_REQUIRED:
        assert k in m, f"必填字段 {k} 被归一化丢弃"
    # 可选字段默认值
    assert m["kl_coef"] == 0.0
    assert m["kl_cap"] is None
    assert m["adv_norm"] == "auto"
    assert m["shuffle"] is True
    assert m["ppo_loader"] == "eager"  # P3：旧 hub 缺键 ⇒ eager（旧行为）
    assert m["schedule_raw"] == []
    assert m["opt_init"] == ""


def test_manifest_normalize_missing_field_fails() -> None:
    m = mini_manifest()
    del m["course_fp"]
    with pytest.raises(ProtocolError, match="course_fp"):
        normalize_manifest(m)


def test_manifest_rejects_unknown_ppo_loader() -> None:
    """P3：装载器拼错时**拒收**，不得静默退化成 eager（manifest 与日志各说各话）。"""
    m = mini_manifest()
    m["ppo_loader"] = "lazi"
    with pytest.raises(ProtocolError, match="ppo_loader"):
        normalize_manifest(m)


def test_manifest_normalize_wrong_proto_fails() -> None:
    with pytest.raises(ProtocolError, match="proto"):
        normalize_manifest(mini_manifest(proto=99))


def test_manifest_normalize_mode_redline() -> None:
    """per-tick / intent 可上云（P′-4a 起）；goal 仍无远端训练核 ⇒ 拒收。"""
    assert normalize_manifest(mini_manifest(mode="intent"))["mode"] == "intent"
    with pytest.raises(ProtocolError, match="per-tick / intent"):
        normalize_manifest(mini_manifest(mode="goal"))


# ------------------------------------------------------------------ data_fp / 幂等


def test_data_fp_deterministic_and_order_independent(tmp_path: Path) -> None:
    d1 = tmp_path / "it1"
    write_shard(d1 / "rl_s1_seed10", 1, 10)
    write_shard(d1 / "rl_s2_seed20", 2, 20)
    dirs = [d1 / "rl_s1_seed10", d1 / "rl_s2_seed20"]
    fp_a = data_fp(dirs)
    fp_b = data_fp(list(reversed(dirs)))  # 排序后路径一致 → 同指纹
    assert fp_a == fp_b
    assert len(fp_a) == 64


def test_data_fp_changes_with_shard_content(tmp_path: Path) -> None:
    d1 = tmp_path / "it1"
    write_shard(d1 / "rl_s1_seed10", 1, 10, wver="w" * 64)
    dirs = [d1 / "rl_s1_seed10"]
    fp_a = data_fp(dirs)
    # 换权重 → manifest.wver 变 → data_fp 变（云训练语料漂移可被检出）
    write_shard(d1 / "rl_s1_seed10", 1, 10, wver="x" * 64)
    assert data_fp(dirs) != fp_a


def test_idempotency_key_and_job_id_stable() -> None:
    m1 = mini_manifest()
    m2 = mini_manifest()  # 同幂等键（runId/it/init_weights_fp/data_fp 相同）
    k1, k2 = idempotency_key(m1), idempotency_key(m2)
    assert k1 == k2
    assert make_job_id(m1) == make_job_id(m2)
    assert len(make_job_id(m1)) == 16
    # 幂等键任一分量变 → job_id 变
    m3 = mini_manifest(data_fp="e" * 64)
    assert make_job_id(m3) != make_job_id(m1)


def test_manifest_course_name_is_optional_and_job_id_stable() -> None:
    """P4-W2：course_name 是可选审计键（wire 兼容），且不进幂等键/job_id。

    `course`（全文快照）/`course_name`（短名）/`course_fp`（血缘）三字段分工：
    短名只做可读归属，绝不影响 job 幂等（否则旧 job 全部换 jid 重发）。
    """
    m = mini_manifest()
    tagged = normalize_manifest({**m, "course_name": "s-dodge-mix"})
    assert tagged["course_name"] == "s-dodge-mix"
    # 旧 manifest（无 course_name）逐字段通过：未知/可选键不阻塞 wire 兼容
    assert "course_name" not in normalize_manifest(dict(m))
    # 短名不进幂等键 → job_id 不变
    assert make_job_id(tagged) == make_job_id(m)


def test_job_seed_deterministic_and_distinct() -> None:
    s1 = job_seed("run", 1, "w" * 64)
    s2 = job_seed("run", 1, "w" * 64)
    s3 = job_seed("run", 2, "w" * 64)
    assert s1 == s2 and len(s1) == 64
    assert s1 != s3


# ------------------------------------------------------------------ payload zip


def test_pack_unpack_payload_roundtrip(tmp_path: Path) -> None:
    shard_dir = tmp_path / "rl_s1_seed10"
    write_shard(shard_dir, 1, 10)
    m = mini_manifest(data_fp=data_fp([shard_dir]))
    zip_path = tmp_path / "payload.zip"
    sha = pack_payload([shard_dir], m, zip_path)
    assert sha == hashlib.sha256(zip_path.read_bytes()).hexdigest()
    # 解包（M2 B1）：新 payload **不再含**根级占位 manifest.json —— 返回 {}，
    # 权威校验全走 job 记录；这里断言 shard 目录齐全。
    dest = tmp_path / "out"
    manifest, shard_dirs = unpack_payload(zip_path, dest)
    assert manifest == {}, "新 hub 产 payload 不应再带占位 manifest.json（M2 B1）"
    assert [Path(d).name for d in shard_dirs] == ["rl_s1_seed10"]
    assert (dest / "rl_s1_seed10" / "obs.npy").exists()


def test_pack_payload_missing_shard_fails(tmp_path: Path) -> None:
    with pytest.raises(ProtocolError):
        pack_payload([tmp_path / "nope"], mini_manifest(), tmp_path / "x.zip")


def test_payload_container_is_tarxz_and_smaller(tmp_path: Path) -> None:
    """payload 容器（2026-09-10）：tar.xz(preset=3) —— xz 魔数 + 比 deflate zip 更小。

    实测口径（20 个真实 shard，裸 22.3 MB）：241,382 -> 123,788 B（−48.7%），打包耗时持平。
    """
    shard_dir = tmp_path / "rl_s1_seed10"
    write_shard(shard_dir, 1, 10)
    m = mini_manifest(data_fp=data_fp([shard_dir]))

    out = tmp_path / PAYLOAD_NAME
    pack_payload([shard_dir], m, out)
    raw = out.read_bytes()
    assert raw[:6] == b"\xfd7zXZ\x00", f"应为 xz 容器，实得魔数 {raw[:6]!r}"

    # 同素材走旧 zip/deflate 比较体积
    import io
    import zipfile

    zbuf = io.BytesIO()
    with zipfile.ZipFile(zbuf, "w", zipfile.ZIP_DEFLATED) as z:
        for f in sorted(shard_dir.iterdir()):
            if f.is_file():
                z.write(f, arcname=f"{shard_dir.name}/{f.name}")
        z.writestr("manifest.json", json.dumps(m, ensure_ascii=False, indent=2))
    assert len(raw) < len(zbuf.getvalue()), (
        f"tar.xz {len(raw)} 未小于 deflate zip {len(zbuf.getvalue())}"
    )


def test_payload_unpack_accepts_legacy_zip(tmp_path: Path) -> None:
    """**双读**：旧 hub 产的 zip payload 必须仍能解 —— 新旧双向互通。

    2026-10-09（`plan/nn-training-test-debt-cleanup.plan.md` §2-T3 去重）：这条是 legacy `payload.zip`
    的**唯一守卫**。原先还有两条同义用例（`tests/common/test_payload_archive_detect.py`、
    `tests/common/test_payload_split.py`）已删 —— 它们是本条的**子集**（少了「zip 里根级
    manifest.json 被读出来」这一段）。别照着补回去。
    """
    import zipfile

    shard_dir = tmp_path / "rl_s1_seed10"
    write_shard(shard_dir, 1, 10)
    legacy = tmp_path / "payload.zip"
    with zipfile.ZipFile(legacy, "w", zipfile.ZIP_DEFLATED) as z:
        for f in sorted(shard_dir.iterdir()):
            if f.is_file():
                z.write(f, arcname=f"{shard_dir.name}/{f.name}")
        z.writestr("manifest.json", json.dumps({"legacy": True}))

    manifest, shard_dirs = unpack_payload(legacy, tmp_path / "out")
    assert manifest == {"legacy": True}
    assert [Path(d).name for d in shard_dirs] == ["rl_s1_seed10"]
    assert (tmp_path / "out" / "rl_s1_seed10" / "obs.npy").exists()


def test_find_payload_prefers_new_name_then_legacy(tmp_path: Path) -> None:
    """`find_payload` 优先 tar.xz、回退 zip（旧 job 目录在盘上时也能被认领）。"""
    jd = tmp_path / "job"
    jd.mkdir()
    assert find_payload(jd) is None
    (jd / "payload.zip").write_bytes(b"PK\x03\x04legacy")
    found = find_payload(jd)
    assert found is not None and found.name == "payload.zip"
    (jd / PAYLOAD_NAME).write_bytes(b"new")
    found = find_payload(jd)
    assert found is not None and found.name == PAYLOAD_NAME, "新名应优先"


# ------------------------------------------------------------------ result 校验（chaos）


def test_result_commit_mismatch_rejected() -> None:
    m = normalize_manifest(mini_manifest())
    r = {
        "job_id": m["job_id"],
        "data_fp": m["data_fp"],
        "init_weights_fp": m["init_weights_fp"],
        "weights_json": encode_weights_json(b"{}"),
        "opt_tar_b64": "",
        "agg": {"policy": 0.1, "value": 0.2, "entropy": 0.3, "kl": 0.4, "mean_ret": 0.5},
        "commit_echo": "d" * 40,  # != manifest.commit
    }
    with pytest.raises(ProtocolError, match="commit_echo"):
        validate_result(r, m)


def test_result_job_id_mismatch_rejected() -> None:
    m = normalize_manifest(mini_manifest())
    r = {
        "job_id": "x" * 16,
        "data_fp": m["data_fp"],
        "init_weights_fp": m["init_weights_fp"],
        "weights_json": encode_weights_json(b"{}"),
        "agg": {"policy": 0.1, "value": 0.2, "entropy": 0.3, "kl": 0.4, "mean_ret": 0.5},
        "commit_echo": m["commit"],
    }
    with pytest.raises(ProtocolError, match="job_id"):
        validate_result(r, m)


def test_result_data_fp_drift_rejected() -> None:
    m = normalize_manifest(mini_manifest())
    r = {
        "job_id": m["job_id"],
        "data_fp": "e" * 64,  # 云训了别的语料
        "init_weights_fp": m["init_weights_fp"],
        "weights_json": encode_weights_json(b"{}"),
        "agg": {"policy": 0.1, "value": 0.2, "entropy": 0.3, "kl": 0.4, "mean_ret": 0.5},
        "commit_echo": m["commit"],
    }
    with pytest.raises(ProtocolError, match="data_fp"):
        validate_result(r, m)


def test_result_agg_missing_fields_rejected() -> None:
    m = normalize_manifest(mini_manifest())
    r = {
        "job_id": m["job_id"],
        "data_fp": m["data_fp"],
        "init_weights_fp": m["init_weights_fp"],
        "weights_json": encode_weights_json(b"{}"),
        "agg": {"policy": 0.1},  # 缺 value/entropy/kl/mean_ret
        "commit_echo": m["commit"],
    }
    with pytest.raises(ProtocolError, match="agg"):
        validate_result(r, m)


# ------------------------------------------------------------------ D12 产出方锁死 + NaN fail-fast（torch 延迟导入）


def test_weights_json_local_vs_cloud_byte_identical(tmp_path: Path) -> None:
    """D12：本地 _export_weights（save_weights_json）与云 worker 同一函数 → 字节+指纹一致。

    模拟：同一模型状态 → 本地 save 一份、把状态经「协议传输」（encode/decode base64）
    在另一端 save 一份 → 字节逐位相等 + sha256 指纹相等。
    """
    import torch

    from worker.data.weights_io import save_weights_json

    torch.manual_seed(7)
    net = torch.nn.Sequential(torch.nn.Linear(8, 8), torch.nn.ReLU(), torch.nn.Linear(8, 4))
    out_local = tmp_path / "local.json"
    save_weights_json(net, str(out_local))
    # 协议传输：state_dict 以 base64 过 wire（等价云 worker 回传的 weights_json）
    buf = io.BytesIO()
    torch.save(net.state_dict(), buf)
    transmitted = encode_weights_json(buf.getvalue())
    net2 = torch.nn.Sequential(torch.nn.Linear(8, 8), torch.nn.ReLU(), torch.nn.Linear(8, 4))
    net2.load_state_dict(torch.load(io.BytesIO(decode_weights_json(transmitted))))
    out_cloud = tmp_path / "cloud.json"
    save_weights_json(net2, str(out_cloud))
    b_local = out_local.read_bytes()
    b_cloud = out_cloud.read_bytes()
    assert b_local == b_cloud, "本地与云权重字节不一致（D12 产出方漂移）"
    assert hashlib.sha256(b_local).hexdigest() == hashlib.sha256(b_cloud).hexdigest()


def test_nan_weights_fail_fast(tmp_path: Path) -> None:
    """NaN 注入 → save_weights_json 拒绝写出（云路径同一函数 → 同样 fail-fast）。"""
    import torch

    from worker.data.weights_io import save_weights_json

    net = torch.nn.Linear(4, 4)
    with torch.no_grad():
        net.weight.fill_(float("nan"))
    with pytest.raises(ValueError, match="非有限值"):
        save_weights_json(net, str(tmp_path / "bad.json"))
    assert not (tmp_path / "bad.json").exists(), "坏权重必须不落盘"


def test_reward_nonfinite_rejected(tmp_path: Path) -> None:
    """reward 公式产出非有限值 → 响亮拒绝（防污染 GAE）。"""
    from biz.reward_library import (
        METRICS_DIM,
        FormulaError,
        build_reward_fn,
        reward_from_spec,
    )
    from worker.config import load_course

    course = load_course(str(ROOT / "curricula" / "p4-onset.jsonc"))
    spec = course.reward_spec()
    fn = build_reward_fn(spec)
    metrics = np.zeros((3, METRICS_DIM), dtype=np.float64)
    # 注入 NaN 指标（整行，避免公式未用该列而漏检）→ phi 应抛
    metrics[1, :] = float("nan")
    try:
        fn(metrics, "win", it=1)
        raise AssertionError("NaN 指标应当被公式引擎拒绝")
    except (FormulaError, ValueError, OverflowError):
        pass
    # 正常指标不应抛
    r = reward_from_spec(spec, np.zeros((3, METRICS_DIM), dtype=np.float64), "win", it=1)
    assert r.shape == (2,)


# ------------------------------------------------------------------ 账本 / resume 不破坏


def test_ledger_new_events_do_not_break_last_completed_iter(tmp_path: Path) -> None:
    """job_pending/job_completed 事件混入 jsonl → last_completed_iter 不受影响。"""
    from worker.resume import last_completed_iter

    jl = tmp_path / "training_log.jsonl"
    lines = [
        {"event": "run_start", "rotateSeed": 7},
        {"event": "iteration", "iter": 2, "samples": 10},
        {"event": "job_pending", "job_id": "a" * 16, "it": 3, "ts": time.time()},
        {"event": "iteration", "iter": 5, "samples": 20},
        {"event": "job_completed", "job_id": "a" * 16, "ts": time.time()},
    ]
    jl.write_text("\n".join(json.dumps(x) for x in lines) + "\n", encoding="utf-8")
    assert last_completed_iter(jl) == 5


def test_resume_course_fp_filter(tmp_path: Path) -> None:
    """D14：completed_pairs 按 course_fp 过滤——跨课程 shard 不参与对账。"""
    from worker.resume import completed_pairs

    traj = tmp_path / "traj" / "it3"
    write_shard(traj / "rl_s1_seed10", 1, 10, course_fp="a" * 64)
    write_shard(traj / "rl_s2_seed20", 2, 20, course_fp="b" * 64)
    wver = "w" * 64
    assert len(completed_pairs(traj, wver)) == 2  # 无过滤：全部算数
    assert completed_pairs(traj, wver, course_fp="a" * 64) == {(1, 10)}
    assert completed_pairs(traj, wver, course_fp="z" * 64) == set()
    # 无 course_fp 的旧 shard（None=不过滤旧行为）在过滤后不混入
    write_shard(traj / "rl_s3_seed30", 3, 30, course_fp=None)
    assert completed_pairs(traj, wver, course_fp="a" * 64) == {(1, 10)}


def test_write_shard_single_write_indent2(tmp_path: Path) -> None:
    """F8.3 修复：write_shard 只写一次 manifest（indent=2），磁盘字节无紧凑残留。"""
    import common.distribution

    out = tmp_path / "shard"
    out.mkdir(parents=True)
    mm = {"stage": 1, "seed": 2, "wver": "w" * 64}
    files = {name: b"\x00" * 16 for name in common.distribution.SHARD_FILES}
    common.distribution.write_shard(files, mm, str(out))
    text = (out / "manifest.json").read_text(encoding="utf-8")
    # 唯一一份、indent=2 规格（与 TS exporter 同规）
    assert text == json.dumps(mm, ensure_ascii=False, indent=2)
    assert json.loads(text) == mm


# ------------------------------------------------------------------ 发布端课程校验（免 torch）


def test_publish_time_course_validation_bad_formula(tmp_path: Path) -> None:
    """D13：坏公式课程 publish 前必须被 load_course/build_reward_fn 响亮拒绝（免 torch）。"""
    from biz.reward_library import build_reward_fn
    from worker.config import load_course

    bad = tmp_path / "bad-formula.jsonc"
    bad.write_text(
        json.dumps({"reward": {"formula": "not_a_real_function_xyz(1)"}}),
        encoding="utf-8",
    )
    from biz.reward_library import FormulaError

    with pytest.raises(FormulaError):
        course = load_course(str(bad))
        build_reward_fn(course.reward_spec())


def test_publish_time_course_validation_bad_stage(tmp_path: Path) -> None:
    """D13：坏关卡（grid 非 13×13）课程发布前响亮拒绝（pydantic fail fast）。"""
    from worker.config import load_course

    bad = tmp_path / "bad-stage.jsonc"
    bad.write_text(
        json.dumps(
            {
                "reward": {"formula": "score"},
                "stages": [{"name": "bad", "grid": [[0] * 13] * 12}],  # 12 行 ≠ 13
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(Exception, match="grid"):
        load_course(str(bad))


def test_course_path_mounted_on_args() -> None:
    """course_from_args 挂 args.course_path（远程发布 snapshot 用，D13）。"""
    import types

    from worker.config import course_from_args

    args = types.SimpleNamespace(course="p4-onset", course_file="")
    course = course_from_args(args)
    assert course is not None
    assert args.course_path.endswith("p4-onset.jsonc")
    assert Path(args.course_path).exists()


# ------------------------------------------------------------------ hub-server 全链路（磁盘 IPC + HTTP）


def _boot_server(tmp_path: Path, token: str = "sekret") -> tuple:
    """起一个 hub-server（随机端口），返回 (base_url, store, server, thread)。"""
    store = JobStore(tmp_path / "jobs", tmp_path / "training_log.jsonl")
    srv = make_server(store, 0, token, host="127.0.0.1")
    port = srv.server_address[1]
    th = serve_fast(srv)
    th.start()
    return f"http://127.0.0.1:{port}", store, srv, th


def _http(
    base_url: str,
    token: str,
    path: str,
    method: str = "GET",
    data: bytes | None = None,
    extra_headers: dict[str, str] | None = None,
) -> tuple[int, dict]:
    import urllib.error
    import urllib.request

    headers = {AUTH_HEADER: f"Bearer {token}"}
    if extra_headers:
        headers.update(extra_headers)
    req = urllib.request.Request(
        base_url + path,
        data=data,
        headers=headers,
        method=method,
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode("utf-8"))
        except ValueError:
            return e.code, {}


def _next(base: str, *, worker_id: str = "", role: str = "online") -> dict:
    """旧轮询面的同形替代（peek + claim；实现见 `tests/helpers/hub_poll`）。

    返回 `{job_id, manifest, halt, lease_token, course}`；无活 ⇒ `{"job_id": None, ...}`。
    `role`：归属声明（2026-09-25），peek 与 claim 两跳都带。
    """
    got = hub_poll(base, "sekret", worker_id=worker_id, role=role)
    if got is None or not got.get("job_id"):
        return {"job_id": None, "halt": bool(got and got.get("halt"))}
    return got


def _http_raw(base_url: str, token: str, path: str) -> tuple[int, bytes]:
    """payload 下载等二进制端点（响应体非 JSON）。"""
    import urllib.error
    import urllib.request

    req = urllib.request.Request(
        base_url + path, headers={AUTH_HEADER: f"Bearer {token}"}, method="GET"
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def test_hub_serves_ts_code_and_blob_endpoints(tmp_path: Path) -> None:
    """M3/M2：内容寻址的两条 GET 端点（`ts_code.zip` / opt·ref blob）。

    节点侧 `worker.download_ts_code` / `download_blob` 走的就是这两条；kind=iter
    拿不到 TS 运行时整轮就不可能跑起来，所以「缺失」必须是响亮 404，而不是空体
    （空体会变成解包 0 字节 → 节点以「TS 代码根不存在」失败，指向错误的方向）。
    """
    base, store, srv, th = _boot_server(tmp_path)
    try:
        manifest = normalize_manifest(mini_manifest())
        jid = manifest["job_id"]
        store.publish(jid, manifest, b"PK\x03\x04fake")
        jd = store._job_dir(jid)
        (jd / TS_CODE_NAME).write_bytes(b"ts-tree-zip")
        bp = blob_path(jd, BLOB_OPT)
        bp.parent.mkdir(parents=True, exist_ok=True)
        bp.write_bytes(b"opt-raw")

        # 未带 token → 401（与其它端点同鉴权边界）
        assert _http_raw(base, "wrong-token", f"/jobs/{jid}/ts_code")[0] == 401

        st, body = _http_raw(base, "sekret", f"/jobs/{jid}/ts_code")
        assert st == 200 and body == b"ts-tree-zip"
        st, body = _http_raw(base, "sekret", f"/jobs/{jid}/blob?name={BLOB_OPT}")
        assert st == 200 and body == b"opt-raw"

        # 缺失 = 404（确定性的「没有」，不是暂时拿不到）
        st, _ = _http_raw(base, "sekret", f"/jobs/{jid}/blob?name={BLOB_REF}")
        assert st == 404
        # 非法 name → 400：路径穿越/写错名字与「还没上传」必须能区分开
        st, _ = _http_raw(base, "sekret", f"/jobs/{jid}/blob?name=../../etc/passwd")
        assert st == 400
        # 没有 ts_code.zip 的旧 job（普通 ppo）→ 404（不是崩）
        # 另一个 job id（同 manifest 字段会撞同一个 job_id）
        m2 = normalize_manifest(mini_manifest(job_id="k" * 16))
        store.publish(m2["job_id"], m2, b"PK\x03\x04fake")
        assert m2["job_id"] != jid
        st, _ = _http_raw(base, "sekret", f"/jobs/{m2['job_id']}/ts_code")
        assert st == 404
    finally:
        srv.shutdown()
        th.join()


def test_hub_workers_halt_flow(tmp_path: Path) -> None:
    """§386：halt 置位后——空任务带 halt / 任务与达令同批 / resume 复位且任务照常分发。"""
    base, store, srv, th = _boot_server(tmp_path)
    try:
        # 未带 token → 401（管理端点与 worker 同鉴权边界）
        st, _ = _http(base, "", "/admin/workers/halt")
        assert st == 401
        # 初始未停机
        st, body = _http(base, "sekret", "/admin/workers/status")
        assert st == 200 and body == {"halt": False}

        # 停机、无任务 → 达令仍送达（空闲 worker 也能感知停机）
        st, body = _http(base, "sekret", "/admin/workers/halt")
        assert st == 200 and body == {"halt": True}
        body = _next(base)
        assert body == {"job_id": None, "halt": True}

        # 停机状态下发布任务 → 任务与停机达令同批下发（云机先试停机、停不掉照常干活）
        manifest = normalize_manifest(mini_manifest())
        jid = manifest["job_id"]
        store.publish(jid, manifest, b"PK\x03\x04fake")
        body = _next(base)
        assert body["job_id"] == jid and body["halt"] is True
        assert body.get("lease_token"), "独占发放必须下发 lease_token（P3b）"

        # resume → halt 复位；已领走的任务不重发（P3b 独占：租约期内 job_id None）
        st, body = _http(base, "sekret", "/admin/workers/resume")
        assert st == 200 and body == {"halt": False}
        body = _next(base)
        assert body["job_id"] is None and body["halt"] is False
    finally:
        srv.shutdown()
        th.join()


def test_hub_admin_client_set_cloud_halt(tmp_path: Path) -> None:
    """§386：hub_client.set_cloud_halt 与 /admin/workers/{halt,resume} 客户端链路。

    TrainingLoop 与 console 都走该函数下发停机/恢复；无 hub（local/push）短路 False。
    """
    from remote.hub_client import set_cloud_halt

    base, _store, srv, th = _boot_server(tmp_path)
    try:
        assert set_cloud_halt(base, "sekret", True, log=lambda m: None) is True
        st, body = _http(base, "sekret", "/admin/workers/status")
        assert st == 200 and body == {"halt": True}
        assert set_cloud_halt(base, "sekret", False, log=lambda m: None) is True
        st, body = _http(base, "sekret", "/admin/workers/status")
        assert st == 200 and body == {"halt": False}
        # 无 hub / 空 token → 短路 False，不抛（local/push 模式的归零路径）
        assert set_cloud_halt("", "tok", True, log=lambda m: None) is False
        assert set_cloud_halt(base, "", True, log=lambda m: None) is False
    finally:
        srv.shutdown()
        th.join()


def test_clear_halt_on_startup(tmp_path: Path) -> None:
    """2026-09-12 it17 复盘：TrainingLoop 启动即清空 hub 遗留 halt（读回确认才算数）。

    遗留 halt → 清除并验证；本已清除 → True（顺手验证读回链路）；
    不可达 → False 且不抛（永不阻断启动）；无 hub → True（无事可做）。
    """
    from remote.hub_client import clear_halt_on_startup, hub_halted, set_cloud_halt

    base, _store, srv, th = _boot_server(tmp_path)
    try:
        logs: list[str] = []
        # 本已清除：True（读回链路本身也被断言）
        assert hub_halted(base, "sekret") is False
        assert clear_halt_on_startup(base, "sekret", log=logs.append) is True
        # 遗留 halt：清除 + 回读确认
        assert set_cloud_halt(base, "sekret", True, log=lambda m: None) is True
        assert hub_halted(base, "sekret") is True
        logs.clear()
        assert clear_halt_on_startup(base, "sekret", log=logs.append) is True
        assert hub_halted(base, "sekret") is False
        assert any("清空" in m for m in logs)
        # 不可达 → False，不抛；空 url/token → True/None，不抛。
        # timeout=0.05：Windows 对关闭端口的 connect 也会空等（门禁实测 ~2s/次 ×
        # 3 次调用 = 6.2s；同机 WSL 则秒拒）。测试只验语义，不等 TCP。
        assert (
            clear_halt_on_startup(
                "http://127.0.0.1:1", "sekret", log=lambda m: None, timeout=0.05
            )
            is False
        )
        assert hub_halted("http://127.0.0.1:1", "sekret", timeout=0.05) is None
        assert clear_halt_on_startup("", "sekret", log=lambda m: None) is True
        assert hub_halted(base, "") is None
    finally:
        srv.shutdown()
        th.join()


# ------------------------------------------------------------------ M0 统一计量


def _mini_result(manifest: dict, **over) -> dict:
    r = {
        "job_id": manifest["job_id"],
        "data_fp": manifest["data_fp"],
        "init_weights_fp": manifest["init_weights_fp"],
        "weights_json": encode_weights_json(b'{"ok":true}'),
        "opt_tar_b64": "",
        "agg": {"policy": 0.1, "value": 0.2, "entropy": 0.3, "kl": 0.4, "mean_ret": 0.5},
        "commit_echo": manifest["commit"],
    }
    r.update(over)
    return r


def test_validate_result_accepts_wire_additive() -> None:
    """M0：wire 子字典是 additive 的——缺失照旧通过（旧行无键），存在也被接受。"""
    m = normalize_manifest(mini_manifest())
    validate_result(_mini_result(m), m, commit_echo_must_match=False)
    validate_result(
        _mini_result(m, wire={"payload_bytes": 10}, wire_hub={"sent_bytes": 10}),
        m,
        commit_echo_must_match=False,
    )


def test_wire_from_result_maps_both_halves() -> None:
    """M0：wire_from_result 把 worker 半与 hub 半汇总成 iteration 事件的 wire 子字典。"""
    from trainer.loop_steps import wire_from_result

    r = {
        "wire": {"payload_bytes": 100, "blob_miss": 2},
        "wire_hub": {"body_bytes": 250, "upload_sec": 1.5},
    }
    w = wire_from_result(r, is_push=True, pack_sec=0.4, cfg={"protocol": "http2"})
    assert w["up_bytes"] == 250 and w["up_sec"] == 1.5 and w["pack_sec"] == 0.4
    assert w["blobs_miss"] == 2 and w["protocol"] == "http2"
    assert w["worker"]["payload_bytes"] == 100
    # pull：hub-server 实测 sent/recv 分别映射到 up/down
    w2 = wire_from_result({"wire_hub": {"sent_bytes": 7, "recv_bytes": 9}}, is_push=False)
    assert w2["up_bytes"] == 7 and w2["down_bytes"] == 9 and w2["up_sec"] is None
    # 旧形态（无任何 wire）= 全 None，不炸（additive）
    w3 = wire_from_result({}, is_push=False)
    assert w3["up_bytes"] is None and w3["worker"] is None
    # D10（2026-11-16）：语料格式与 replay pre-pass 账从 worker 半原样透传。
    r2 = {
        "wire": {
            "payload_bytes": 100,
            "corpus_fmt": "replay",
            "replay_bytes": 4096,
            "labels_bytes": 8192,
            "convert_sec": 3.5,
            "convert_workers": 8,
            "convert_jobs": 4,
            "convert_fallback": 1,
        }
    }
    w4 = wire_from_result(r2, is_push=False)
    assert w4["corpus_fmt"] == "replay"
    assert w4["replay_bytes"] == 4096 and w4["labels_bytes"] == 8192
    assert w4["convert_sec"] == 3.5 and w4["convert_workers"] == 8
    assert w4["convert_jobs"] == 4 and w4["convert_fallback"] == 1
    assert w3["corpus_fmt"] is None, "旧 worker 缺键必须是 None（未上报），不能伪造成 0"


def test_hub_net_probe_auth_and_deterministic(tmp_path: Path) -> None:
    """/admin/net-probe（M0）：必须带正确 token；同 bytes 两次逐字节相同；越界/非整数 400。"""
    base, _store, srv, th = _boot_server(tmp_path)
    try:
        # D9：探针端点也走鉴权边界（测试只打一次错 token，绝不进循环）
        st, _ = _http_raw(base, "wrong-token", "/admin/net-probe?bytes=64")
        assert st == 401
        st, body = _http_raw(base, "sekret", "/admin/net-probe?bytes=4096")
        assert st == 200 and len(body) == 4096
        st2, body2 = _http_raw(base, "sekret", "/admin/net-probe?bytes=4096")
        assert st2 == 200 and body2 == body, "确定性填充：同 bytes 两次必须逐字节相同"
        # 0 字节合法（退化边界）；越界与非整数 → 400
        st, body0 = _http_raw(base, "sekret", "/admin/net-probe?bytes=0")
        assert st == 200 and body0 == b""
        st, _ = _http_raw(base, "sekret", "/admin/net-probe?bytes=999999999")
        assert st == 400
        st, _ = _http(base, "sekret", "/admin/net-probe?bytes=abc")
        assert st == 400
        # M1 上行腿：POST 同一端点 —— 读掉体并回 {"bytes": n}；超限 413；错 token 401
        st, up = _http(
            base,
            "sekret",
            "/admin/net-probe",
            method="POST",
            data=b"x" * 4096,
        )
        assert st == 200 and up["bytes"] == 4096
        st2, _ = _http(
            base,
            "wrong-token",
            "/admin/net-probe",
            method="POST",
            data=b"z" * 10,
        )
        assert st2 == 401
    finally:
        srv.shutdown()
        th.join(timeout=5)


def test_hub_wire_stats_recorded(tmp_path: Path) -> None:
    """M0：hub-server 实测传输字节（sent=payload 服务字节，recv=result 收体字节）。"""
    base, store, srv, th = _boot_server(tmp_path)
    try:
        manifest = normalize_manifest(mini_manifest())
        jid = manifest["job_id"]
        payload = b"PK\x03\x04" + b"x" * 123
        store.publish(jid, manifest, payload)
        body = _next(base)
        assert body["job_id"] == jid
        lease_token = body["lease_token"]
        st, got = _http_raw(base, "sekret", f"/jobs/{jid}/payload")
        assert st == 200 and got == payload
        assert store.wire_stats(jid)["sent_bytes"] == len(payload)
        result = _mini_result(manifest)
        v2 = pack_result_v2(result)
        st, _ = _http(
            base,
            "sekret",
            f"/jobs/{jid}/result",
            method="POST",
            data=v2,
            extra_headers={"Content-Type": WIRE_V2_CONTENT_TYPE, "X-Lease-Token": lease_token},
        )
        assert st in (200, 201)
        assert store.wire_stats(jid)["recv_bytes"] == len(v2)
        # ADDITIVE：回读 result 带 wire_hub（旧读方忽略未知键）
        st, got2 = _http(base, "sekret", f"/jobs/{jid}/result")
        assert st == 200 and got2["wire_hub"]["recv_bytes"] == len(v2)
        assert got2["weights_json"] == result["weights_json"]
    finally:
        srv.shutdown()
        th.join(timeout=5)


# ------------------------------------------------------------------ M2 协议瘦身


def test_manifest_m2_fields_optional() -> None:
    """M2：opt_sha/ref_sha/slim/opt_bytes 是**可选**字段（旧 hub/旧 worker 的 job
    不得因缺它们被拒收）——进 MANIFEST_OPTIONAL_DEFAULTS 而非 REQUIRED。"""
    m = normalize_manifest(mini_manifest())
    assert m["opt_sha"] == "" and m["ref_sha"] == "" and m["slim"] is False
    m2 = normalize_manifest(mini_manifest(opt_sha="a" * 64, ref_sha="b" * 64, slim=True, opt_bytes=5))
    assert m2["opt_sha"] == "a" * 64 and m2["slim"] is True and m2["opt_bytes"] == 5
    for k in ("opt_sha", "ref_sha", "slim", "opt_bytes", "ref_bytes"):
        assert k not in MANIFEST_REQUIRED


def test_publish_job_slim_blob_and_payload_diet(tmp_path: Path) -> None:
    """M2：slim=True → payload 去冗余文件；opt/ref 只留 sha；blob 落盘（pull 端点源）。"""
    import tarfile as _tar

    from remote.opt_delta import opt_tar_bytes as _opt_tar_bytes

    shard_dir = tmp_path / "rl_s1_seed10"
    write_shard(shard_dir, 1, 10)
    init_w = tmp_path / "init_weights.json"
    init_w.write_bytes(b'{"meta": 1}')
    ckpt = tmp_path / "it1" / "ppo_ckpt_remote"
    ckpt.mkdir(parents=True)
    (ckpt / "model.pt").write_bytes(b"model-bytes")
    (ckpt / "opt.pt").write_bytes(b"opt-bytes")
    opt_raw = _opt_tar_bytes(ckpt)
    opt_sha = hashlib.sha256(opt_raw).hexdigest()
    ref_raw = b"ref-bytes"
    ref_fp = hashlib.sha256(ref_raw).hexdigest()

    jroot = tmp_path / "jobs"
    m = publish_job(
        PublishSpec(
            job_root=jroot,
            jsonl_path=tmp_path / "log.jsonl",
            run_id="r",
            it=2,
            traj_dir=str(tmp_path / "traj"),
            shard_dirs=[shard_dir],
            commit="c" * 40,
            code_sha256="z" * 64,
            course="{}",
            course_fp="f" * 64,
            reward_formula="score",
            formula_hash="h" * 40,
            metrics_version=1,
            gamma=0.995,
            lam=0.95,
            mode="per-tick",
            epochs=1,
            mb=8,
            lr=3e-4,
            init_weights_path=str(init_w),
            ckpt_remote_dir=str(ckpt),
            ref_weights_b64=base64.b64encode(ref_raw).decode("ascii"),
            ref_weights_fp=ref_fp,
            slim=True,
        ),
        log=lambda _m: None,
    )
    jid = str(m["job_id"])
    jd = jroot / jid
    assert m["slim"] is True
    assert m["opt_sha"] == opt_sha and m["opt_init"] == ""
    assert m["ref_sha"] == ref_fp and m["ref_weights_b64"] == ""
    assert m["opt_bytes"] == len(opt_raw)
    assert blob_path(jd, BLOB_OPT).read_bytes() == opt_raw
    assert blob_path(jd, BLOB_REF).read_bytes() == ref_raw
    # opt-blob-diet（2026-09-24，§3.1/§6.1-6）：权重段也落盘，sha **就是** init_weights_fp
    # （复用既有字段 ⇒ manifest 字段集不变，见 test_manifest_m2_fields_optional）。
    assert blob_path(jd, BLOB_INIT).read_bytes() == init_w.read_bytes()
    assert m["init_weights_fp"] == hashlib.sha256(init_w.read_bytes()).hexdigest()
    with _tar.open(jd / PAYLOAD_NAME, "r:*") as tf:
        names = set(tf.getnames())
    assert "manifest.json" not in names, "B1：不再打占位 manifest.json"
    assert "opt_init.tar.b64" not in names, "B2：不再打 opt_init.tar.b64"
    assert "init_weights.json" not in names, "B4：有 opt blob 时不再带 init_weights"
    assert "rl_s1_seed10/obs.npy" in names


def test_publish_job_slim_off_restores_legacy_inline(tmp_path: Path) -> None:
    """M2 回退（A/B 对照臂）：slim=False → 内联 base64 + payload 带 init_weights.json，
    manifest 无 opt_sha/ref_sha（逐字节旧行为）。"""
    import tarfile as _tar

    from remote.opt_delta import opt_tar_bytes as _opt_tar_bytes

    shard_dir = tmp_path / "rl_s1_seed10"
    write_shard(shard_dir, 1, 10)
    init_w = tmp_path / "init_weights.json"
    init_w.write_bytes(b'{"meta": 1}')
    ckpt = tmp_path / "it1" / "ppo_ckpt_remote"
    ckpt.mkdir(parents=True)
    (ckpt / "model.pt").write_bytes(b"model-bytes")
    (ckpt / "opt.pt").write_bytes(b"opt-bytes")
    opt_raw = _opt_tar_bytes(ckpt)
    ref_raw = b"ref-bytes"

    jroot = tmp_path / "jobs"
    m = publish_job(
        PublishSpec(
            job_root=jroot,
            jsonl_path=tmp_path / "log.jsonl",
            run_id="r",
            it=2,
            traj_dir=str(tmp_path / "traj"),
            shard_dirs=[shard_dir],
            commit="c" * 40,
            code_sha256="z" * 64,
            course="{}",
            course_fp="f" * 64,
            reward_formula="score",
            formula_hash="h" * 40,
            metrics_version=1,
            gamma=0.995,
            lam=0.95,
            mode="per-tick",
            epochs=1,
            mb=8,
            lr=3e-4,
            init_weights_path=str(init_w),
            ckpt_remote_dir=str(ckpt),
            ref_weights_b64=base64.b64encode(ref_raw).decode("ascii"),
            ref_weights_fp=hashlib.sha256(ref_raw).hexdigest(),
            slim=False,
        ),
        log=lambda _m: None,
    )
    jid = str(m["job_id"])
    jd = jroot / jid
    assert m["slim"] is False and m["opt_sha"] == "" and m["ref_sha"] == ""
    assert m["opt_init"] == base64.b64encode(opt_raw).decode("ascii")
    assert m["ref_weights_b64"] != ""
    assert not blob_path(jd, BLOB_OPT).exists()
    # 非 slim 臂：**不落 init blob**（权重走 payload 的 init_weights.json = worker 的 W0）。
    # 节点侧靠 `manifest.slim` 闸住索取（见 test_opt_blob_shape 的 missing_blobs 用例）。
    assert not blob_path(jd, BLOB_INIT).exists()
    with _tar.open(jd / PAYLOAD_NAME, "r:*") as tf:
        names = set(tf.getnames())
    assert "init_weights.json" in names
    assert "manifest.json" not in names  # B1 独立于 slim（payload 占位manifest一律不打）


def test_publish_job_epoch_mult_only_when_global_override_is_set(tmp_path: Path) -> None:
    """控制台全局 epoch 倍数（2026-12-02）：auto 不添键，非 auto 随 job 下发。

    auto ⇒ manifest 逐字节旧形状（旧 job_id 不变）；非 auto ⇒ worker 的 `job_epoch_mult`
    用它**压过** notebook 起的 `--epoch-mult`（改 notebook 要重启 cell，这条路不用）。
    """
    shard_dir = tmp_path / "rl_s1_seed10"
    write_shard(shard_dir, 1, 10)
    init_w = tmp_path / "init_weights.json"
    init_w.write_bytes(b'{"meta": 1}')

    def _publish(run_id: str, **over) -> dict:
        return publish_job(
            PublishSpec(
                job_root=tmp_path / f"jobs-{run_id}",
                jsonl_path=tmp_path / f"{run_id}.jsonl",
                run_id=run_id,
                it=2,
                traj_dir=str(tmp_path / "traj"),
                shard_dirs=[shard_dir],
                commit="c" * 40,
                code_sha256="z" * 64,
                course="{}",
                course_fp="f" * 64,
                reward_formula="score",
                formula_hash="h" * 40,
                metrics_version=1,
                gamma=0.995,
                lam=0.95,
                mode="per-tick",
                epochs=4,
                mb=8,
                lr=3e-4,
                init_weights_path=str(init_w),
                register=False,
                **over,
            ),
            log=lambda _m: None,
        )

    assert "epoch_mult" not in _publish("r-auto")
    assert _publish("r-global", epoch_mult=2.5)["epoch_mult"] == 2.5


def test_hub_blob_endpoint(tmp_path: Path) -> None:
    """M2 B3：GET /jobs/{id}/blob?name=opt|ref|init —— 命中回 raw，未知名 400，缺失 404。"""
    base, store, srv, th = _boot_server(tmp_path)
    try:
        manifest = normalize_manifest(mini_manifest())
        jid = manifest["job_id"]
        store.publish(jid, manifest, b"PK\x03\x04fake")
        blob_path(store._job_dir(jid), BLOB_OPT).write_bytes(b"optraw")
        st, got = _http_raw(base, "sekret", f"/jobs/{jid}/blob?name=opt")
        assert st == 200 and got == b"optraw"
        # opt-blob-diet（§4）：`init` 走同一白名单 ⇒ hub_server **零改代码**（新增名只改
        # `BLOB_NAMES`）。三条都钉：命中 200 / 盘上无该 blob 404 / 未知名 400。
        blob_path(store._job_dir(jid), BLOB_INIT).write_bytes(b"initraw")
        sti, goti = _http_raw(base, "sekret", f"/jobs/{jid}/blob?name=init")
        assert sti == 200 and goti == b"initraw"
        st2, _ = _http_raw(base, "sekret", f"/jobs/{jid}/blob?name=nope")
        assert st2 == 400, "未知名是 400（blob_path 抛 ProtocolError）——别顺手改成 404"
        st3, _ = _http_raw(base, "sekret", f"/jobs/{jid}/blob?name=ref")
        assert st3 == 404, "名字合法但盘上没这份 ⇒ 404（与未知名可区分）"
    finally:
        srv.shutdown()
        th.join(timeout=5)


def test_resolve_blob_safety_valve_and_inline_fallback(tmp_path: Path, monkeypatch) -> None:
    """M2 §4.3 安全阀：manifest 带 sha + 节点无缓存 + blob 404 ⇒ 响亮失败（ProtocolError），
    **绝不**静默退回 warm-start（D5）；无 sha（未开瘦身）才走 inline 旧路径。"""
    root = tmp_path / "blob_cache"

    def _missing(*_a, **_k):
        raise ProtocolError("blob opt: HTTP 404")

    # `resolve_blob` 已随下载簇搬进 `remote.download`（S4 第七刀），它在本模块命名空间解析
    # `download_blob` ⇒ 注入点必须是 `remote.download`（patch `worker` 会静默失效）。
    _set(monkeypatch, download_mod, download_blob=_missing)
    with pytest.raises(ProtocolError):
        worker_mod.resolve_blob(
            BlobAsk(blob_root=root,
            name=BLOB_OPT,
            sha="a" * 64,
            inline_b64="",
            jid="j",
            base_url="http://hub",
            token="t",
            preloaded=None,
            log=lambda _m: None),
        )
    # 无 sha = 未开瘦身 → 内联解析（旧行为不变）
    raw, hit, src = worker_mod.resolve_blob(
        BlobAsk(blob_root=root,
        name=BLOB_OPT,
        sha="",
        inline_b64=encode_opt_tar(b"raw-payload"),
        jid="j",
        base_url="http://hub",
        token="t",
        preloaded=None,
        log=lambda _m: None),
    )
    assert src == "inline" and raw == b"raw-payload"


def test_resolve_blob_sha_mismatch_is_retryable(tmp_path: Path, monkeypatch) -> None:
    """M2：blob 取回字节 sha 不符 = 传输损坏 → RetryableError（重下可修复），非静默接受。"""
    _set(monkeypatch, download_mod, download_blob=lambda *_a, **_k: b"wrong-bytes")
    with pytest.raises(RetryableError):
        worker_mod.resolve_blob(
            BlobAsk(blob_root=tmp_path / "blob_cache",
            name=BLOB_REF,
            sha="b" * 64,
            inline_b64="",
            jid="j",
            base_url="http://hub",
            token="t",
            preloaded=None,
            log=lambda _m: None),
        )


def test_hub_server_auth_and_job_lifecycle(tmp_path: Path) -> None:
    """鉴权（401/闭锁）+ 发布（磁盘 IPC）→ 领取 → payload → 结果 → 状态全链路。"""
    base, store, srv, th = _boot_server(tmp_path)
    try:
        # 未带 token → 401
        import urllib.request

        req = urllib.request.Request(base + "/jobs/peek")
        try:
            urllib.request.urlopen(req, timeout=5)
            raise AssertionError("无 token 应当 401")
        except urllib.error.HTTPError as e:
            assert e.code == 401

        # hub 侧磁盘 IPC 发布（模拟 publish_job 的写盘行为）
        manifest = normalize_manifest(mini_manifest())
        jid = manifest["job_id"]
        jd = store._job_dir(jid)
        jd.mkdir(parents=True, exist_ok=True)
        (jd / "payload.zip").write_bytes(b"PK\x03\x04fake")
        (jd / "manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        store.publish(jid, manifest, b"PK\x03\x04fake")

        # P3b 独占加超时（supersede §343）：首个 open job 领取即设租约 + 下发 lease_token
        body = _next(base)
        assert body["job_id"] == jid
        assert body["manifest"]["data_fp"] == manifest["data_fp"]
        lease_token = body.get("lease_token")
        assert lease_token, "P3b 独占发放必须下发 lease_token"
        st2, payload_bytes = _http_raw(base, "sekret", f"/jobs/{jid}/payload")
        assert st2 == 200 and payload_bytes == b"PK\x03\x04fake"
        # 租约期内再次轮询 → 不再重发（独占，非竞速广播）
        body3 = _next(base)
        assert body3["job_id"] is None, "P3b 独占：租约期内不重发同一 job"

        # 结果 POST（带 lease_token + 正确 commit_echo）→ status done → 取回
        result = {
            "job_id": jid,
            "data_fp": manifest["data_fp"],
            "init_weights_fp": manifest["init_weights_fp"],
            "weights_json": encode_weights_json(b'{"ok":true}'),
            "opt_tar_b64": "",
            "agg": {"policy": 0.1, "value": 0.2, "entropy": 0.3, "kl": 0.4, "mean_ret": 0.5},
            "commit_echo": manifest["commit"],
        }
        st4, _ = _http(
            base,
            "sekret",
            f"/jobs/{jid}/result",
            method="POST",
            data=json.dumps(result).encode("utf-8"),
            extra_headers={"X-Lease-Token": lease_token},
        )
        assert st4 in (200, 201)
        st5, body5 = _http(base, "sekret", f"/jobs/{jid}/status")
        assert st5 == 200 and body5["state"] == "done"
        st6, body6 = _http(base, "sekret", f"/jobs/{jid}/result")
        assert st6 == 200 and body6["weights_json"] == result["weights_json"]
    finally:
        srv.shutdown()
        th.join(timeout=5)


def test_hub_server_accepts_v2_result_body(tmp_path: Path) -> None:
    """方案B：hub 按**魔数**识别 v2 体（不依赖 Content-Type），并把二进制段还原成方案A
    的字符串形态落盘 —— 故 result.json 格式与下游 decode_* 零改动。"""
    base, store, srv, th = _boot_server(tmp_path)
    try:
        manifest = normalize_manifest(mini_manifest())
        jid = manifest["job_id"]
        jd = store._job_dir(jid)
        jd.mkdir(parents=True, exist_ok=True)
        (jd / "payload.zip").write_bytes(b"PK\x03\x04fake")
        (jd / "manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        store.publish(jid, manifest, b"PK\x03\x04fake")

        result = {
            "job_id": jid,
            "data_fp": manifest["data_fp"],
            "init_weights_fp": manifest["init_weights_fp"],
            "weights_json": encode_weights_json(b'{"ok":true}'),
            "opt_tar_b64": encode_opt_tar(b"\x1f\x8b" + b"Z" * 500),
            "agg": {"policy": 0.1, "value": 0.2, "entropy": 0.3, "kl": 0.4, "mean_ret": 0.5},
            "commit_echo": manifest["commit"],
        }
        body = pack_result_v2(result)
        assert body.startswith(WIRE_V2_MAGIC)
        st, _ = _http(
            base,
            "sekret",
            f"/jobs/{jid}/result",
            method="POST",
            data=body,
            extra_headers={"Content-Type": WIRE_V2_CONTENT_TYPE},
        )
        assert st in (200, 201), f"v2 体应被接收，实得 HTTP {st}"
        # 落盘形态 = 方案A（两字段仍是 base64 串），下游 decode_* 可直接用
        st2, got = _http(base, "sekret", f"/jobs/{jid}/result")
        assert st2 == 200
        assert got["weights_json"] == result["weights_json"], "weights_json 还原不一致"
        assert got["opt_tar_b64"] == result["opt_tar_b64"], "opt_tar_b64 还原不一致"
        assert decode_weights_json(got["weights_json"]) == b'{"ok":true}'
        assert decode_opt_tar(got["opt_tar_b64"]).startswith(b"\x1f\x8b")
        # agg 等非二进制字段原样通过
        assert got["agg"]["policy"] == 0.1
    finally:
        srv.shutdown()
        th.join(timeout=5)


def test_hub_server_late_worker_writeback_rejected(tmp_path: Path) -> None:
    """旧 worker 迟到写回：结果已存在 → 409 拒收（防重复写回覆盖）。"""
    base, store, srv, th = _boot_server(tmp_path)
    try:
        manifest = normalize_manifest(mini_manifest())
        jid = manifest["job_id"]
        store.publish(jid, manifest, b"PK\x03\x04fake")
        # §343 竞速：胜者直 POST（无租约头）；409 语义不变 = 首写锁定防迟到覆盖
        result = {
            "job_id": jid,
            "data_fp": manifest["data_fp"],
            "init_weights_fp": manifest["init_weights_fp"],
            "weights_json": encode_weights_json(b"{}"),
            "agg": {"policy": 0.1, "value": 0.2, "entropy": 0.3, "kl": 0.4, "mean_ret": 0.5},
            "commit_echo": manifest["commit"],
        }
        st1, _ = _http(
            base,
            "sekret",
            f"/jobs/{jid}/result",
            method="POST",
            data=json.dumps(result).encode("utf-8"),
        )
        assert st1 in (200, 201)
        st2, body = _http(
            base,
            "sekret",
            f"/jobs/{jid}/result",
            method="POST",
            data=json.dumps(result).encode("utf-8"),
        )
        assert st2 == 409, f"迟到写回应 409（§343 落后者丢弃），收到 {st2} {body}"
    finally:
        srv.shutdown()
        th.join(timeout=5)


def test_hub_server_commit_mismatch_rejected_at_post(tmp_path: Path) -> None:
    """commit 不一致的结果在 server 端 POST 时即被拒收（400）。"""
    base, store, srv, th = _boot_server(tmp_path)
    try:
        manifest = normalize_manifest(mini_manifest())
        jid = manifest["job_id"]
        store.publish(jid, manifest, b"PK\x03\x04fake")
        result = {
            "job_id": jid,
            "data_fp": manifest["data_fp"],
            "init_weights_fp": manifest["init_weights_fp"],
            "weights_json": encode_weights_json(b"{}"),
            "agg": {"policy": 0.1, "value": 0.2, "entropy": 0.3, "kl": 0.4, "mean_ret": 0.5},
            "commit_echo": "d" * 40,  # 旧 worker（不同 commit）迟到写回
        }
        st, body = _http(
            base,
            "sekret",
            f"/jobs/{jid}/result",
            method="POST",
            data=json.dumps(result).encode("utf-8"),
        )
        assert st == 400, f"commit 不一致应 400，收到 {st} {body}"
        assert store.get_result(jid) is None, "拒收的结果不得落盘"
    finally:
        srv.shutdown()
        th.join(timeout=5)


def test_hub_server_result_excludes_from_pool(tmp_path: Path) -> None:
    """P3b（supersede §343）：领取即独占——租约期内其他 worker 领不到；
    结果落盘后（未验收）同样从可领取池剔除，迟到写回由首写锁定拒绝。"""
    base, store, srv, th = _boot_server(tmp_path)
    try:
        manifest = normalize_manifest(mini_manifest())
        jid = manifest["job_id"]
        store.publish(jid, manifest, b"PK\x03\x04fake")
        # worker A 领取 → 设独占租约
        body = _next(base)
        assert body["job_id"] == jid
        lease_token = body.get("lease_token")
        assert lease_token, "独占发放必须下发 lease_token"
        # worker B 立即轮询 → 租约期内不重发（P3b 独占，非 §343 广播竞速）
        body2 = _next(base)
        assert body2["job_id"] is None, "P3b 独占：租约期内不重发同一 job"
        # A 回传结果 → 结果落盘 → job 从池中剔除
        result = {
            "job_id": jid,
            "data_fp": manifest["data_fp"],
            "init_weights_fp": manifest["init_weights_fp"],
            "weights_json": encode_weights_json(b"{}"),
            "agg": {"policy": 0.1, "value": 0.2, "entropy": 0.3, "kl": 0.4, "mean_ret": 0.5},
            "commit_echo": manifest["commit"],
        }
        st3, _ = _http(
            base,
            "sekret",
            f"/jobs/{jid}/result",
            method="POST",
            data=json.dumps(result).encode("utf-8"),
            extra_headers={"X-Lease-Token": lease_token},
        )
        assert st3 in (200, 201)
        body4 = _next(base)
        assert body4["job_id"] is None, "结果已落盘：不再派发"
    finally:
        srv.shutdown()
        th.join(timeout=5)


def test_claimable_pool_rebuilt_from_ledger(tmp_path: Path) -> None:
    """D8：可领取池 = jsonl（job_pending）+ 租约重算——进程重启纯重读即可重建。"""
    store1 = JobStore(tmp_path / "jobs", tmp_path / "training_log.jsonl")
    manifest = normalize_manifest(mini_manifest())
    jid = manifest["job_id"]
    store1.publish(jid, manifest, b"PK\x03\x04fake")
    # 模拟 hub kill -9：新 store（同磁盘）纯重读
    store2 = JobStore(tmp_path / "jobs", tmp_path / "training_log.jsonl")
    assert store2.claimable_job_ids() == [jid]
    # job_completed 账本事件 → 不再可领取（幂等：重复 mark 不双写）
    store2.mark_completed(jid)
    store2.mark_completed(jid)
    assert store2.claimable_job_ids() == []
    completed = [e for e in store2._read_ledger() if e.get("event") == "job_completed"]
    assert len(completed) == 1


# ------------------------------------------------------------------ 重传机制（2026-09-05，DECISIONS §340）

import remote.download as download_mod
import remote.http as http_mod

# 第八刀起，本簇住在 `remote/job_lifecycle.py`：**簇内互调**与直调 `_request` / `_wire_add`
# 的调用点解析在该模块 ⇒ 那类 patch 目标必须是 `JL`（宿主调用的仍 patch `W`）。
import remote.job_lifecycle as JL
import remote.worker as worker_mod
from common.ports import PortPair
from common.protocol import RetryableError
from hub.store_leases import LeaseSpec
from remote.download import BlobAsk
from remote.job_lifecycle import PostResultSpec
from tests.helpers.http_server import serve_fast


# P0-8 第一百四十四刀：全文件唯一一处 `monkeypatch.setattr`。目标都是公开注入点
# （`remote.download` 的三动词、`remote.http`/`remote.job_lifecycle` 的 `WIRE` 端口、
# `worker_mod.time.sleep`）；散写只是把 G21 存量撑大。
def _set(monkeypatch, target, **over: object) -> None:
    """给一个模块装一组覆盖（本文件唯一一处 `monkeypatch.setattr`）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


@pytest.fixture()
def _no_sleep(monkeypatch):
    """重试退避不真睡——测试只验证次序与分类。"""
    _set(monkeypatch, worker_mod.time, sleep=lambda _s: None)


def test_download_retry_transient_then_success(monkeypatch, _no_sleep) -> None:
    calls = []

    def fake_request(spec, **_kw):
        calls.append(spec.path)
        if len(calls) == 1:
            return 503, b"edge error"
        return 200, b"payload-bytes"

    # 下载路径走 `_get_with_retry`（已搬 `remote.http`）⇒ 注入点在 http（S4 第五步）。
    _set(monkeypatch, http_mod, WIRE=PortPair(fake_request))
    out = worker_mod.download_payload("http://hub", "t", "jid1", log=lambda _m: None)
    assert out == b"payload-bytes"
    assert calls == ["/jobs/jid1/payload"] * 2


def test_download_4xx_is_deterministic(monkeypatch, _no_sleep) -> None:
    calls = []

    def fake_request(spec, **_kw):
        calls.append(spec.path)
        return 404, b"not found"

    _set(monkeypatch, http_mod, WIRE=PortPair(fake_request))
    with pytest.raises(ProtocolError, match="404"):
        worker_mod.download_code("http://hub", "t", "jid1", log=lambda _m: None)
    assert len(calls) == 1  # 4xx 确定性拒绝：不重试


def test_download_exhausted_raises_retryable(monkeypatch, _no_sleep) -> None:
    _set(monkeypatch, http_mod, WIRE=PortPair(lambda *_a, **_k: (500, b"x")))
    with pytest.raises(RetryableError, match="重试 3 次"):
        worker_mod.download_payload("http://hub", "t", "jid1", attempts=3, log=lambda _m: None)


def test_post_result_retry_then_success(monkeypatch, _no_sleep) -> None:
    statuses = iter([502, 503, 200])

    def fake_request(spec, **_kw):
        return next(statuses), b"{}"

    _set(monkeypatch, JL, WIRE=PortPair(fake_request))
    rc = worker_mod.post_result(
        PostResultSpec(
            "http://hub",
            "t",
            "jid1",
            {"job_id": "jid1"},
            lease_token="L",
            log=lambda _m: None,
        )
    )
    assert rc == 200


def test_post_result_409_is_idempotent_success(monkeypatch, _no_sleep) -> None:
    _set(monkeypatch, JL, WIRE=PortPair(lambda *_a, **_k: (409, b"duplicate")))
    rc = worker_mod.post_result(
        PostResultSpec(
            "http://hub",
            "t",
            "jid1",
            {"job_id": "jid1"},
            log=lambda _m: None,
        )
    )
    assert rc == 409


def test_post_result_4xx_rejected_no_retry(monkeypatch, _no_sleep) -> None:
    """4xx = 确定性拒绝 → 抛 ProtocolError，**不进退避重试环**。

    2026-09-10 方案B 细化契约：v2 体遇 4xx 时允许**一次**内容协商退路（改发 JSON
    体重发）——旧 hub 进程解析不了 v2 会回 400，而它换来的是救回**一整轮训练**（33 s
    GPU 梯度 + 采集）。故 v2 起点计数为 2；**关键不变量是「最终仍抛 ProtocolError」
    且「退一次即止、不成环」**（已退到 JSON 后 ctype 不再是 v2，不再触发退路）。
    """
    posted: list = []

    def fake_request(spec, **_kw):
        posted.append(spec.data or b"")
        return 400, b"result rejected: bad fingerprints"

    _set(monkeypatch, JL, WIRE=PortPair(fake_request))
    with pytest.raises(ProtocolError, match="400"):
        worker_mod.post_result(PostResultSpec("http://hub", "t", "jid1", {"x": 1}, log=lambda _m: None))
    assert len(posted) == 2, f"v2 -> 一次 JSON 退路 -> 抛错（实得 {len(posted)} 次）"
    assert posted[0].startswith(b"BRV2"), "首次必须是 v2 体"
    assert not posted[1].startswith(b"BRV2"), "退路必须是 JSON 体（否则就是空转）"


def test_store_release_returns_to_pool(tmp_path: Path) -> None:
    """P3b 独占加超时（supersede §343）：claim 后活租约内不在池中；
    release 立即回池；过期回池（CLAIM_TTL_SEC）。"""
    store = JobStore(tmp_path / "jobs", tmp_path / "ledger.jsonl")
    store.publish("jid-r", {"job_id": "jid-r"}, b"payload")
    token = store.claim(LeaseSpec("jid-r"))
    assert token is not None
    assert store.claimable_job_ids() == []  # 独占：超时前不重发
    # release：H2 非持有人拒释放 / 幂等拒绝；持有人释放立即回池
    assert store.release("jid-r", "wrong-token") is False
    assert store.release("jid-r", token) is True
    assert store.claimable_job_ids() == ["jid-r"]
    assert store.release("jid-r", token) is False  # 已释放：幂等拒绝


def test_run_job_result_cache_reuse(tmp_path: Path, monkeypatch) -> None:
    """上次算完但回传失败 → 重领同 job 直接复用缓存结果，不再下载/重算。"""
    m = mini_manifest()
    jid = str(m["job_id"])
    cached = {
        "job_id": jid,
        "data_fp": m["data_fp"],
        "init_weights_fp": m["init_weights_fp"],
        "weights_json": encode_weights_json(b"{}"),
        "opt_tar_b64": encode_opt_tar(b""),
        "agg": {"policy": 0.0, "value": 0.0, "entropy": 0.0, "kl": 0.0, "mean_ret": 0.0},
        "commit_echo": m["commit"],
        "ppo_sec": 0.0,
        "smoke": True,
    }
    rdir = tmp_path / jid
    rdir.mkdir(parents=True)
    (rdir / "_result.json").write_text(json.dumps(cached), encoding="utf-8")

    def _boom(*_a, **_k):  # 缓存命中时不允许发生任何网络/重算
        raise AssertionError("cache hit must not download or recompute")

    # 两处 patch 打 `remote.download`：物料落地（S4 第十二刀）已整段搬进那个模块，
    # `download_payload` / `download_code` 的**调用点**随之离开 `worker` ⇒ 打在
    # `remote.worker` 上会**静默失效**（那两个名字还在，是给别处直接调用用的入口，
    # 但 `run_job` 已不再读它们——名字是契约，位置不是）。
    _set(monkeypatch, download_mod, download_payload=_boom, download_code=_boom)
    out = worker_mod.run_job(
        worker_mod.RunJobSpec(
            base_url="http://hub",
            token="t",
            job={"job_id": jid, "manifest": m},
            work_dir=tmp_path,
            echo=False,
            log=lambda _m: None,
        )
    )
    assert out == cached


def test_manifest_normalize_ret_default_and_passthrough() -> None:
    """R5：normalize_ret 缺失默认 False（旧 hub 兼容）；显式 True 透传；
    非 bool 响亮拒绝。"""
    assert normalize_manifest(mini_manifest())["normalize_ret"] is False
    m = normalize_manifest(mini_manifest(normalize_ret=True))
    assert m["normalize_ret"] is True
    with pytest.raises(ProtocolError, match="normalize_ret"):
        normalize_manifest(mini_manifest(normalize_ret=1))


def test_manifest_kickstart_defaults_and_reject() -> None:
    """§363：kickstart 三键缺失默认（0.0/""/""）；显式透传；负系数拒收。"""
    m = normalize_manifest(mini_manifest())
    assert m["kickstart_kl"] == 0.0
    assert m["ref_weights_b64"] == ""
    assert m["ref_weights_fp"] == ""
    m2 = normalize_manifest(mini_manifest(kickstart_kl=0.5))
    assert m2["kickstart_kl"] == 0.5
    with pytest.raises(ProtocolError, match="kickstart_kl"):
        normalize_manifest(mini_manifest(kickstart_kl=-1.0))


# ------------------------------------------------------------------ §381 悬空 job 清理


def test_hub_pool_excludes_cancelled_job(tmp_path: Path) -> None:
    """§381：job_cancelled 账本事件 → 该 job 退出可领取池（悬空清理后不再派发给 worker）。"""
    store = JobStore(tmp_path / "jobs", tmp_path / "ledger.jsonl")
    manifest = normalize_manifest(mini_manifest())
    jid = manifest["job_id"]
    store.publish(jid, manifest, b"PK\x03\x04fake")
    assert store.claimable_job_ids() == [jid]
    # 新 runId 发布同 it job 时，旧 jid 被 hub_client.cancel_stale_jobs 作废
    store._append_ledger({"event": "job_cancelled", "job_id": jid, "it": 3, "ts": time.time()})
    assert store.claimable_job_ids() == []


def test_cancel_stale_jobs_old_runs_only(tmp_path: Path) -> None:
    """§381：发布新 it 时作废「更早迭代/同 it + 旧 runId」的 pending，不动本次 job
    与已 completed 的；重复调用幂等（不重复写 cancelled）。"""
    from remote.hub_client import cancel_stale_jobs  # 免 torch，纯账本操作

    jl = tmp_path / "training_log.jsonl"
    lines = [
        {"event": "job_pending", "job_id": "old-a", "runId": "runA", "it": 3, "ts": 1.0},
        {"event": "job_pending", "job_id": "old-b", "runId": "runA", "it": 5, "ts": 2.0},
        {"event": "job_pending", "job_id": "done-c", "runId": "runA", "it": 2, "ts": 0.5},
        {"event": "job_completed", "job_id": "done-c", "ts": 9.0},
        {"event": "job_pending", "job_id": "keep-d", "runId": "runB", "it": 5, "ts": 4.0},
    ]
    jl.write_text("\n".join(json.dumps(x) for x in lines) + "\n", encoding="utf-8")

    n = cancel_stale_jobs(jl, it=5, keep_job_id="keep-d")
    assert n == 2  # old-a(it3≤5) 与 old-b(it5≤5)；done-c 已 completed、keep-d 是本次发布
    n2 = cancel_stale_jobs(jl, it=5, keep_job_id="keep-d")
    assert n2 == 0  # 幂等：已 cancelled 的不重复

    with open(jl, encoding="utf-8") as f:
        evs = [json.loads(line) for line in f]
    cancelled = sorted(e["job_id"] for e in evs if e.get("event") == "job_cancelled")
    assert cancelled == ["old-a", "old-b"]

    # keep-d 仍 pending、done-c 仍未动
    assert any(e.get("event") == "job_pending" and e.get("job_id") == "keep-d" for e in evs)
    assert not any(e.get("event") == "job_cancelled" and e.get("job_id") == "done-c" for e in evs)


# ------------------------------------------------------------------ W6 拒收终局（2026-10-11 事故）


def test_cancel_job_is_idempotent(tmp_path: Path) -> None:
    """W6：单 job 作废按**净态**折叠——pending ⇒ 撤（True）；再撤/completed/缺失 ⇒ False。

    （与 hub 侧 `cancel_unsettled_jobs`、hub_client 的 `cancel_stale_jobs` 同一族事件形状；
    幂等是为了「重复拒收不重复记账」与「人可重放」。）
    """
    from remote.hub_client import cancel_job  # 免 torch，纯账本操作

    jl = tmp_path / "training_log.jsonl"
    jl.write_text(
        json.dumps({"event": "job_pending", "job_id": "poison-1", "it": 1, "ts": 1.0}) + "\n",
        encoding="utf-8",
    )
    assert cancel_job(jl, "poison-1", it=1, reason="三重校验拒收") is True
    assert cancel_job(jl, "poison-1", it=1, reason="三重校验拒收") is False  # 幂等：不重复记账
    evs = [json.loads(line) for line in jl.read_text(encoding="utf-8").splitlines()]
    cancelled = [e for e in evs if e.get("event") == "job_cancelled"]
    assert len(cancelled) == 1 and cancelled[0]["job_id"] == "poison-1"
    assert cancelled[0]["it"] == 1 and cancelled[0]["reason"].startswith("三重校验拒收")

    jl2 = tmp_path / "l2.jsonl"
    jl2.write_text(
        json.dumps({"event": "job_completed", "job_id": "done-x", "ts": 1.0}) + "\n",
        encoding="utf-8",
    )
    assert cancel_job(jl2, "done-x", reason="x") is False  # 已终局：不撤
    assert cancel_job(tmp_path / "missing.jsonl", "y", reason="x") is False  # 缺失：不造文件


def test_remote_ppo_land_reject_cancels_poisoned_job(tmp_path: Path) -> None:
    """W6：`_remote_ppo_land` 遇三重校验拒收 ⇒ ①账本 `job_cancelled`（含人可读原因）
    ②原样上抛（I-4：拒收仍然响亮、判决链不变；调用方负责清会话重规划）。"""
    import types

    from remote.hub_client import TripleCheckError
    from trainer.loop_remote_job import RemoteJob, RemoteJobHost
    from worker.loop_round import RemotePpoJob

    out = tmp_path / "weights.json"
    out.write_bytes(b"weights-bytes")
    jl = tmp_path / "training_log.jsonl"
    jl.write_text(
        json.dumps({"event": "job_pending", "job_id": "poison-1", "it": 3, "ts": 1.0}) + "\n",
        encoding="utf-8",
    )
    host = RemoteJob(
        cast(
            RemoteJobHost,
            types.SimpleNamespace(
                args=types.SimpleNamespace(out=str(out), traj=str(tmp_path)),
                jsonl_path=jl,
            ),
        )
    )
    sess = RemotePpoJob(
        it=3,
        jid="poison-1",
        manifest=mini_manifest(),
        transport="hub",
        hub_url="http://hub.invalid",
        hub_token="t",
        timeout_sec=60.0,
    )
    result = {"init_weights_fp": "0" * 64}  # 与本地 any-bytes 权重必不匹配 ⇒ 第一道即拒

    with pytest.raises(TripleCheckError) as ei:
        host._remote_ppo_land(sess, result)

    assert str(ei.value).startswith("三重校验失败: init_weights_fp")
    evs = [json.loads(line) for line in jl.read_text(encoding="utf-8").splitlines()]
    cancelled = [e for e in evs if e.get("event") == "job_cancelled"]
    assert len(cancelled) == 1 and cancelled[0]["job_id"] == "poison-1"
    # 账本 reason = 可读原因（含拒收原文，人一眼能对上修法）。
    assert cancelled[0]["reason"] == f"三重校验拒收：{ei.value}"
