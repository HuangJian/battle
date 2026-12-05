"""回归：replay 轮发布时，payload 的语料格式与 manifest 的自述必须是**同一个读数**。

2026-11-20 kaggle 真机（`[ppo] no RL shards found` 连炸 5 次、整段会话结束）：payload 已按
replay 瘦掉 obs（`payload_fmt=replay+reward+f16`），manifest 里却没有 `corpus_fmt`（缺键 =
full）⇒ worker 的 `prepass` 直接返回 None，不去重建 obs，转而读一份没有 obs 的语料。
根因：`5382ec80` 合上游时把发布相位拆成 `_remote_pack_inputs` 助手，`PublishSpec(...)` 里的
`corpus_fmt=` / `replay_converter_path=` 两行在冲突解决中被静默丢掉（打包侧仍读
`args.corpus_fmt`，于是两处各有一份真相）。

本文件钉住那两行存在且同源：
1. `_remote_pack_inputs` 的读数面自带这两项（与 `take(corpus_fmt=…)` 同一个局部量）；
2. `_remote_ppo_publish` 把它们原样交给 `PublishSpec`。

2026-12-01 增补（发布端认 shard 自述格式）：白盒基线在本文件抬 3→6 / 9→11 ——
+3 monkeypatch 隔离发布相位的三个边界（兜底 `build_slim` / `pack_payload_zip` /
`normalize_manifest`），+2 私有赋值注入 `rig._published_fmt` 模拟发布端从 shard 推断的
格式；两者都只为构造「段账丢失 + 全局档被改」的现场，不碰生产分支。
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import cast

import remote.hub_client as hub_client
import remote.hub_publish as hub_publish
from remote import weights_standard
from trainer.loop_remote_job import PackInputs, RemoteJob, RemoteJobHost


class _Course:
    """`_remote_ppo_publish` 拼 manifest 时只读课程里的这三样。"""

    reward = SimpleNamespace(formula="")

    def reward_spec(self) -> SimpleNamespace:
        return SimpleNamespace(identity=lambda: "")

    def ppo_schedule_dicts(self) -> list:
        return []


def _args(tmp: Path) -> SimpleNamespace:
    return SimpleNamespace(
        traj=str(tmp),
        out=str(tmp / "weights.json"),
        mode="rl",
        epochs=1,
        mb=1024,
        lr=3e-4,
        gamma=0.995,
        lam=0.95,
        corpus_fmt="replay",
        remote_slim=1,
        wire_diet=1,
        smoke=False,
        adv_norm="auto",
        normalize_ret=0,
        value_anchor=0.0,
    )


# P0-8 第一百五十六刀：全文件唯一一处 `monkeypatch.setattr`。目标是发布相位的公开注入面
# （`publish_job` / `git_head` / `ensure_standard_weights` / `build_slim` / 打包与 manifest 三件）。
def _set(monkeypatch, target, **over) -> None:
    """给一个模块装一组覆盖（本文件唯一一处 `monkeypatch.setattr`）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


class _Publisher(RemoteJob):
    """发布编排：相位的每一步助手换成桩，`publish_job` 由用例接管。"""

    pack: PackInputs

    def __init__(self, tmp: Path, args: SimpleNamespace) -> None:
        host = SimpleNamespace(
            args=args,
            traj_dir=tmp,
            jsonl_path=tmp / "log.jsonl",
            open_evalboard=lambda it: None,
        )
        super().__init__(cast(RemoteJobHost, host))
        self._code_sha256 = "0" * 64
        host._remote_guard_plan = self._remote_guard_plan
        host.commit_journal = self._commit_journal
        host._forensics = self._forensics
        host._remote_transport = self._remote_transport
        host._remote_course_and_shards = self._remote_course_and_shards
        host._remote_code_snapshot = self._remote_code_snapshot
        host._remote_kickstart_demo = self._remote_kickstart_demo
        host._remote_after_publish = self._remote_after_publish
        host._per_stage_quota = self._per_stage_quota

    def _remote_guard_plan(self, *a, **k) -> None:
        return None

    def _commit_journal(self) -> SimpleNamespace:
        return SimpleNamespace(start=lambda *a, **k: None)

    def _forensics(self, *a, **k) -> None:
        return None

    def _remote_transport(self, args) -> tuple:
        return ("http://hub", "tok", [], False, str(self._host.traj_dir))

    def _remote_course_and_shards(self, *a, **k) -> tuple:
        return (_Course(), "course", "cfp", "corpus", [], {})

    def _remote_code_snapshot(self, job_root) -> None:
        return None

    def _remote_kickstart_demo(self, args, it: int) -> tuple:
        return (False, 0.0, "", "", None, 0.0, 0)

    def _remote_pack_inputs(self, args, it: int, rollout_spec, job_root, mem) -> PackInputs:
        return self.pack

    def _per_stage_quota(self, it: int) -> int:
        return 0

    def _remote_after_publish(self, *a, **k) -> float:
        return 0.0


class _PackRig(RemoteJob):
    """只有 `_remote_pack_inputs` 是真的：段账与转换器构建换成桩。"""

    def __init__(self, tmp: Path, args: SimpleNamespace, conv: Path) -> None:
        takes: list[dict] = []

        def _take(_it, *, wire_diet, corpus_fmt="full"):
            takes.append({"wire_diet": wire_diet, "corpus_fmt": corpus_fmt})
            return None

        host = SimpleNamespace(
            args=args,
            traj_dir=tmp,
            payload_parts=SimpleNamespace(take=_take),
            exporter=SimpleNamespace(
                ensure_replay_converter=lambda *a, **k: (str(conv), "sha")
            ),
        )
        super().__init__(cast(RemoteJobHost, host))
        self.take_calls = takes


def test_publish_spec_carries_replay_fmt_and_converter(tmp_path: Path, monkeypatch) -> None:
    """发布一个 replay 轮：`PublishSpec` 必须带语料格式与转换器路径（少一个 = manifest 缺键）。"""
    conv = tmp_path / "replay-to-shard.node.js"
    rig = _Publisher(tmp_path, _args(tmp_path))
    rig.pack = PackInputs(
        slim=True,
        wire_diet=True,
        presegmented={"rl_s1_seed1": b"PK"},
        diet_slim=None,
        corpus_fmt="replay",
        replay_converter_path=str(conv),
    )
    seen: dict = {}

    def _fake_publish(spec, *, log=None):
        seen["spec"] = spec
        return {"job_id": "jid-replay"}

    _set(monkeypatch, hub_publish, publish_job=_fake_publish)
    _set(monkeypatch, hub_client, git_head=lambda: "deadbeef")

    rig._remote_ppo_publish(7)

    spec = seen["spec"]
    assert spec.corpus_fmt == "replay", "replay 轮的 manifest 会缺 corpus_fmt（worker 读成 full）"
    assert spec.replay_converter_path == str(conv), "转换器没进 PublishSpec ⇒ payload 里没有它"
    assert spec.presegmented == {"rl_s1_seed1": b"PK"}


def test_pack_inputs_follow_shard_fmt_not_args(tmp_path: Path, monkeypatch) -> None:
    """发布端只认 shard 自述格式：`args.corpus_fmt`（采样端读数）漂了也不许改包。

    现场：it2 已按 replay 采好 → 全局档被切走/进程重启使 `args.corpus_fmt=full` →
    旧口径按 full 打包，payload_slim 拒收 replay shard → job 从未进队列 → worker 空转。
    """
    _set(monkeypatch, weights_standard, ensure_standard_weights=lambda *a, **k: None)
    conv = tmp_path / "replay-to-shard.node.js"
    rig = _PackRig(tmp_path, _args(tmp_path), conv)
    # 生产里由 `_remote_course_and_shards` 从盘上 shard / 零落盘段账推断。
    rig._published_fmt = "replay"
    rig._host.args.corpus_fmt = "full"  # 全局档在采样之后被改掉

    got = rig._remote_pack_inputs(rig._host.args, 7, None, str(tmp_path), {})

    assert got.corpus_fmt == "replay"
    assert got.replay_converter_path == str(conv)
    assert rig.take_calls[-1]["corpus_fmt"] == "replay", "段账必须按 shard 格式取，不是按 args"

    # full shard：不建转换器，也不许把上一轮的路径漏进去。
    rig._published_fmt = "full"
    got_full = rig._remote_pack_inputs(rig._host.args, 7, None, str(tmp_path), {})
    assert got_full.corpus_fmt == "full"
    assert got_full.replay_converter_path == ""
    assert rig.take_calls[-1]["corpus_fmt"] == "full"


def test_fallback_build_slim_uses_spec_corpus_fmt(tmp_path: Path, monkeypatch) -> None:
    """段账丢失（重启后复用旧 shard）⇒ 兜底 `build_slim` 必须按 shard 格式重建。

    `hub_publish._publish_commit` 的兜底分支旧版漏传 `corpus_fmt` ⇒ 默认 full ⇒
    replay shard 被 `payload_slim._kind_of` 拒收，5 连败后整轮 ABORT。
    """
    import remote.payload_slim as payload_slim
    from remote.publish_spec import PublishFacts, PublishSpec, PublishStaged

    conv = tmp_path / "replay-to-shard.node.js"
    conv.write_bytes(b"converter")
    seen: dict = {}

    class _Slim:
        fmt = ""
        member_bytes = None
        shard_extra = None

        def fmt_line(self) -> str:
            return ""

    def _fake_build_slim(**kw):
        seen.update(kw)
        return _Slim()

    _set(monkeypatch, payload_slim, build_slim=_fake_build_slim)
    _set(
        monkeypatch,
        hub_publish,
        pack_payload_zip=lambda *a, **k: "0" * 64,
        normalize_manifest=lambda m: m,
    )
    spec = PublishSpec(
        job_root=str(tmp_path / "jobs"),
        jsonl_path=str(tmp_path / "log.jsonl"),
        run_id="r1",
        it=7,
        traj_dir=str(tmp_path),
        shard_dirs=[],
        commit="c",
        code_sha256="0" * 64,
        course="demo",
        course_fp="cfp",
        mode="rl",
        epochs=1,
        mb=1024,
        lr=3e-4,
        wire_diet=True,
        diet_slim=None,  # 段账未命中 ⇒ 走兜底
        corpus_fmt="replay",
        replay_converter_path=str(conv),
        register=False,
    )
    facts = PublishFacts(
        kind="ppo",
        schedule_raw=[],
        rollout_spec=None,
        fp="fp",
        init_weights_fp="ifp",
        opt_raw=b"",
        opt_sha="",
        use_opt_blob=False,
        ref_raw=b"",
        use_ref_blob=False,
        demo_raw=b"",
        demo_sha="",
        use_demo_blob=False,
        init_raw=b"",
        use_init_blob=False,
        opt_init="",
    )
    m, _is_replay = hub_publish._stage_manifest(spec, facts)
    staged = PublishStaged(
        m=m,
        jid=str(m["job_id"]),
        jd=tmp_path / "jobs" / str(m["job_id"]),
        tmp_extra_dir=tmp_path / "extra",
        extra_files=[],
    )
    hub_publish._publish_commit(spec, facts, staged)
    assert seen["corpus_fmt"] == "replay"
