"""R2c-3：远端 PPO 三相驱动（`RemoteDrive.remote_ppo_step`）的让位语义。

拆相的全部价值都在这几条性质上，逐条钉住：

1. **未就绪 + 可续跑 ⇒ 让位**（`wait_for`），且**不取结果、不落位**；
2. **会话不重建**：再次进入同一步时不能再发布一遍（否则每次让位都会重传几十 MB
   payload、并在云上留下第二份 job）；
3. **不可续跑 ⇒ 就地阻塞取结果**（组合路径语义：没人接手，让位等于永远不回来）；
4. **失败走同一份判决**（`_handle_remote_failure`）：恒返回 True ⇒ 上抛本轮失败，
   没有「降级到本机」这一档。

`remote_ppo_step` 是 `RemoteDrive` 的协作对象方法（不碰 torch / 网络 / 盘），所以这里
裸建组合根并把四个相位方法换成假件——被测的正是「三相怎么串」这件事本身。
"""

from __future__ import annotations

import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import pytest

from common.protocol import JobFailedError
from trainer.loop_core import TrainingLoop
from trainer.loop_remote_drive import RemoteDrive
from trainer.loop_remote_fail import RemoteFailPolicy
from worker.loop_round import RemotePpoJob, RoundContext


def _stub(obj: object, name: str, fn: object) -> None:
    setattr(obj, name, fn)


#: 本腿的声明依赖 `_jsonl_path`（`RemoteDriveHost` 里就有它）：`_remote_ppo_lost` 的
#: 「本地账本净态」那一支读它（2026-10-17，plan/export-must-not-cancel-live-job §4）。
#: 这些用例只关心三相串法 ⇒ 给一个**必须不存在**的路径（语义 = 「账本里没有这份活」）。
_NO_LEDGER = Path(__file__).with_name("_phases-no-ledger.jsonl")


def _sess(it: int = 1) -> RemotePpoJob:
    return RemotePpoJob(
        it=it,
        jid=f"job-{it}",
        manifest={"job_id": f"job-{it}"},
        transport="hub",
        hub_url="http://hub.invalid",
        hub_token="t",
        timeout_sec=60.0,
    )


class _Rig:
    """搭一台「只记调用」的三相假件，把相位方法替换进真协作对象。"""

    def __init__(self, *, probe_result: dict | None, policy_raises: bool = True) -> None:
        assert not _NO_LEDGER.exists(), f"哨兵文件必须不存在：{_NO_LEDGER}"
        self.step = TrainingLoop.__new__(TrainingLoop)
        self.step.args = types.SimpleNamespace()
        self.step._leg_abort = False
        self.step.remote_fail = RemoteFailPolicy(self.step)
        self.step._jsonl_path = _NO_LEDGER
        self.step._traj_root = _NO_LEDGER.parent
        self.step.remote_drive = RemoteDrive(self.step)
        self.calls: list[str] = []
        self.published: list[RemotePpoJob] = []
        self.landed: list[dict] = []
        self.policy_excs: list[BaseException] = []
        #: 策略返回 True = 上抛（单一 PPO 路径无「降级到本机」档）
        self.policy_says_raise = policy_raises
        self.probe_result = probe_result

        def publish(it: int) -> RemotePpoJob:
            self.calls.append("publish")
            sess = _sess(it)
            self.published.append(sess)
            return sess

        def probe(sess: RemotePpoJob) -> dict | None:
            self.calls.append("probe")
            return self.probe_result

        def fetch(sess: RemotePpoJob) -> dict:
            self.calls.append("fetch")
            return {"agg": {}, "job": sess.jid}

        def land(sess: RemotePpoJob, result: dict) -> dict:
            self.calls.append("land")
            self.landed.append(result)
            return result

        def policy(it: int, e: BaseException) -> bool:
            self.calls.append("policy")
            self.policy_excs.append(e)
            return self.policy_says_raise

        _stub(self.step, "_remote_ppo_publish", publish)
        _stub(self.step, "_remote_ppo_probe", probe)
        _stub(self.step, "_remote_ppo_fetch", fetch)
        _stub(self.step, "_remote_ppo_land", land)
        _stub(self.step, "_handle_remote_failure", policy)
        # 看门狗（M1）不是本文件的被测物：它真去问 hub（`hub_url="http://hub.invalid"`）
        # ⇒ 用例里串的是**本机代理/DNS 的超时**（实测 2×4.4s，随机器与代理配置漂）。
        # 判据（404 宽限 / 账本终局 / lost 后重发）在 `test_ppo_redo` 与看门狗用例里钉。
        _stub(self.step.remote_drive, "remote_ppo_lost", lambda sess, it: False)


def test_not_ready_and_resumable_yields_without_fetch() -> None:
    """★ 让位点的形状：已发布、未就绪 ⇒ 只留一句 wait（不取结果、不落位）。"""
    rig = _Rig(probe_result=None)
    ctx = RoundContext(it=1, resumable=True)
    res = rig.step._remote_ppo_step(ctx)
    assert res is not None and res.is_wait
    assert "job-1" in res.reason  # 在等谁，写进理由（读面/事故考古靠它）
    assert rig.calls == ["publish", "probe"]
    assert ctx.remote is not None and ctx.remote.jid == "job-1"


def test_reentry_reuses_the_session_instead_of_republishing() -> None:
    """★ 让位后回来：**不能**再发布一遍（重传几十 MB + 云上多一份 job）。"""
    rig = _Rig(probe_result=None)
    ctx = RoundContext(it=1, resumable=True)
    rig.step._remote_ppo_step(ctx)
    rig.calls.clear()
    rig.probe_result = {"agg": {"kl": 0.0}}  # 「云机回传了」
    res = rig.step._remote_ppo_step(ctx)
    assert res is None
    assert rig.calls == ["probe", "land"]  # 没有第二次 publish / fetch
    assert len(rig.published) == 1
    assert ctx.remote is None  # 收口后置空（下一轮重新发布）


def test_not_resumable_blocks_and_lands() -> None:
    """组合语义（`resumable=False`）：就地阻塞取结果——没人接手，让位等于不回来。"""
    rig = _Rig(probe_result=None)
    ctx = RoundContext(it=1)  # 默认不可续跑
    outcome = rig.step._remote_ppo_step(ctx)
    assert outcome is None
    assert rig.calls == ["publish", "probe", "fetch", "land"]
    assert rig.landed[0]["job"] == "job-1"


def test_ready_probe_lands_without_fetch() -> None:
    rig = _Rig(probe_result={"agg": {}, "job": "job-1"})
    rig.step._bump_remote_fail(0, "seed one")
    rig.step._bump_remote_fail(0, "seed two")
    assert rig.step.remote_fail_state().consecutive_failures == 2
    ctx = RoundContext(it=1, resumable=True)
    outcome = rig.step._remote_ppo_step(ctx)
    assert outcome is None
    assert rig.calls == ["publish", "probe", "land"]
    assert rig.step.remote_fail_state().consecutive_failures == 0  # 成功即复位连败


def test_probe_terminal_failure_goes_through_the_policy_and_reraises() -> None:
    """410（终局）不是「还没好」：进策略，策略说上抛就上抛（→ 本轮失败/停腿）。"""
    rig = _Rig(probe_result=None)

    def boom(_sess: RemotePpoJob) -> dict | None:
        raise JobFailedError("job-1 失败: bun 未安装", kind="ProtocolError")

    _stub(rig.step, "_remote_ppo_probe", boom)
    with pytest.raises(JobFailedError):
        rig.step._remote_ppo_step(RoundContext(it=1, resumable=True))
    assert rig.calls[-1] == "policy"
    assert isinstance(rig.policy_excs[0], JobFailedError)


def test_publish_failure_goes_through_the_policy_and_reraises() -> None:
    """发布失败也走**同一份**判决：策略上抛 ⇒ 本轮失败（§3：无「降级到本机」档）。"""
    rig = _Rig(probe_result=None)

    def boom(_it: int) -> RemotePpoJob:
        raise JobFailedError("job 失败: 节点干不了", kind="ProtocolError")

    _stub(rig.step, "_remote_ppo_publish", boom)
    ctx = RoundContext(it=1, resumable=True)
    with pytest.raises(JobFailedError):
        rig.step._remote_ppo_step(ctx)
    assert rig.calls[-1] == "policy"
    assert ctx.remote is None  # 没发布成功 ⇒ 不留半个会话


def test_real_policy_is_wired_into_the_phase_driver(
    tmp_path: Path,
) -> None:
    """真策略（不是假件）连进三相驱动：任何一段失败都走同一份判决（连败 3 → ABORT 停腿）。

    这条用例钉**接线**：三相里的失败必须走进 `_handle_remote_failure` 的计数/停腿判决；
    单一 PPO 路径（§3）下**没有**"降级到本机"档，所以失败被上抛给调用方（本轮失败/停腿）。
    `tests/trainer/test_remote_failure_policy.py` 验证判决本身的各档细节。
    """
    from remote.hub_client import HubClientError

    st = TrainingLoop.__new__(TrainingLoop)
    st.args = types.SimpleNamespace()
    st._jsonl_path = tmp_path / "training_log.jsonl"
    st._leg_abort = False
    st.remote_fail = RemoteFailPolicy(st)
    st.remote_drive = RemoteDrive(st)
    st._bump_remote_fail(2, "seed one")
    st._bump_remote_fail(2, "seed two")

    def boom(_it: int) -> RemotePpoJob:
        # 502 = 瞬时错误（不是 401/403 那类「重试无意义」），所以会走到连败判定
        raise HubClientError("probe_job_result: HTTP 502: bad gateway")

    _stub(st, "_remote_ppo_publish", boom)
    with pytest.raises(HubClientError):
        st._remote_ppo_step(RoundContext(it=3, resumable=True))
    state = st.remote_fail_state()
    assert state.consecutive_failures == 3
    assert state.leg_aborted is True  # 停腿，绝不下沉到本机


def test_land_failure_goes_through_the_policy() -> None:
    """落位失败（校验不过/写盘失败）同样是远端失败——不能自成一套重试口径。"""
    rig = _Rig(probe_result={"agg": {}})

    def boom(_sess: RemotePpoJob, _result: dict) -> dict:
        raise JobFailedError("job-1 失败: init 指纹不符", kind="ProtocolError")

    _stub(rig.step, "_remote_ppo_land", boom)
    with pytest.raises(JobFailedError):
        rig.step._remote_ppo_step(RoundContext(it=1, resumable=True))
    assert rig.calls[-1] == "policy"


def test_triple_check_reject_clears_the_session() -> None:
    """★ 2026-10-11（事故；评审 F2）：三重校验拒收 ⇒ **清会话**——下一次 attempt 重新发布，
    不再只 probe 同一 jid、把同一份坏结果重落 5 次（x24-stack5 的形状）。"""
    from remote.hub_client import TripleCheckError

    rig = _Rig(probe_result={"agg": {}})

    def reject(_sess: RemotePpoJob, _result: dict) -> dict:
        raise TripleCheckError("三重校验失败: init_weights_fp 不匹配（云起点 ≠ 当前 args.out）——拒收")

    _stub(rig.step, "_remote_ppo_land", reject)
    ctx = RoundContext(it=1, resumable=True)
    with pytest.raises(TripleCheckError):
        rig.step._remote_ppo_step(ctx)
    assert ctx.remote is None  # ★ 会话已清（拒收 = 这个会话死了）
    assert rig.calls[-1] == "policy"  # 判决链不变（I-4）


def test_transient_land_failure_keeps_the_session() -> None:
    """瞬时性落位失败**不清**会话：重试只重落取回的结果，不白烧一次云上重算。"""
    from remote.hub_client import HubClientError

    rig = _Rig(probe_result={"agg": {}})

    def transient(_sess: RemotePpoJob, _result: dict) -> dict:
        raise HubClientError("weights 落盘失败: disk full")  # 非 TripleCheckError

    _stub(rig.step, "_remote_ppo_land", transient)
    ctx = RoundContext(it=1, resumable=True)
    with pytest.raises(HubClientError):
        rig.step._remote_ppo_step(ctx)
    assert ctx.remote is not None and ctx.remote.jid == "job-1"  # 会话保留（可重落）
