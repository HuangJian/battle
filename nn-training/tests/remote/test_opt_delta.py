"""tests/remote/test_opt_delta.py — opt delta 容器（R3 / M4，`plan/wire-diet.plan.md` §3 R3 / §12）。

钉住六件事（每条都对应「没有它会静默出错」）：

  ① **往返**：`pack(base, new)` → `apply(base, …)` 与 `new` 在 f16 量化界内一致（浮点张量）；
     `step` 与 `param_groups` **逐值精确**（它们不是连续量，量化会改语义）；
  ② **决定性**：同输入两次打包逐字节相同 —— 这是两侧对账（hub 重建 = worker 本机）的前提；
  ③ **真的变小**：容器 ≤ 整份 `torch.save` 的 60%（M4 的全部理由，plan §3 R3 实测 467 KB → 95 KB）；
  ④ **基准不符 ⇒ 拒收**：`base_sha` 对不上说明本机那份不是它的 base（换机/错轮/被 prune）；
  ⑤ **结构不一致 / 体损伤 ⇒ 拒收**：少项、多项、截断、尾部余料、魔数坏、`ofmt` 不认；
  ⑥ **缺 torch ⇒ 响亮拒收**：M4 硬约束②——绝不静默降级（那会把 delta 当权重落盘）；
  ⑦ **真 Adam 的 0-dim `step`**：`_state()` 夹具把 `step` 写成 `(1,)`，真 Adam 写的是
     `torch.tensor(0.0)`（**0-dim**）⇒ 差这一格就漏掉 2026-10-14 云机事故
     （`self.dim() cannot be 0 to view Half as Byte`，`_raw_bytes` 的 `view(uint8)`）。
     真形状只能从**真优化器**里取 ⇒ `_two_real_adam_states()` 那一族用例。

摊平规则在用例里**独立重实现**（`_leaf_map`）：判据要能被另一份实现复现，不能靠被测模块
自己证明自己（AGENTS §8：codec/数据优先独立重实现对账）。
"""

from __future__ import annotations

import copy
import io
import json
import sys
from pathlib import Path

import pytest
import torch

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from common.errors import ProtocolError
from remote import opt_delta as od

BASE_SHA = "a" * 64


def _state(seed: int, *, n: int = 3, elems: int = 256) -> dict:
    """一份确定性的「`opt.state_dict()` 那一族」状态（含 `step` 与 `param_groups`）。"""
    g = torch.Generator().manual_seed(seed)
    st = {}
    for pid in range(n):
        st[str(pid)] = {
            "step": torch.tensor([7.0 + pid]),
            "exp_avg": torch.randn(elems, generator=g) * 3e-2,
            "exp_avg_sq": torch.rand(elems, generator=g) * 1e-4,
        }
    return {
        "state": st,
        "param_groups": [{"lr": 3e-4, "betas": [0.9, 0.95], "eps": 1e-8, "params": [0, 1, 2]}],
    }


def _leaf_map(obj, prefix: str = "") -> dict[str, object]:
    """独立重实现的摊平（**不调** `opt_delta._opt_items`）。"""
    out: dict[str, object] = {}
    if isinstance(obj, dict):
        for k, v in obj.items():
            out.update(_leaf_map(v, f"{prefix}.{k}" if prefix else str(k)))
    elif isinstance(obj, (list, tuple)):
        for i, v in enumerate(obj):
            out.update(_leaf_map(v, f"{prefix}.{i}"))
    else:
        out[prefix] = obj
    return out


def _pack(base: dict, new: dict, *, base_sha: str = BASE_SHA) -> bytes:
    return od.pack_opt_delta(base, new, base_sha=base_sha)


def test_round_trip_keeps_step_exact_and_momentum_within_f16() -> None:
    """① 往返：动量在 f16 界内，`step` / `param_groups` 逐值不变，且 `base` 不动。"""
    base, new = _state(1), _state(2)
    snapshot = base["state"]["0"]["exp_avg"].clone()
    got = od.apply_opt_delta(base, _pack(base, new), expect_base_sha=BASE_SHA)
    want_leaves, got_leaves = _leaf_map(new), _leaf_map(got)
    assert sorted(want_leaves) == sorted(got_leaves), "结构（路径集合）必须逐字相同"
    worst = 0.0
    for path, want in want_leaves.items():
        have = got_leaves[path]
        if torch.is_tensor(want):
            assert torch.is_tensor(have)
            if path.endswith("step"):
                assert torch.equal(have, want), f"{path} 必须逐值精确（非连续量不许量化）"
                continue
            assert have.shape == want.shape
            worst = max(worst, float((have.float() - want.float()).abs().max()))
        else:
            assert have == want, f"{path} 必须逐值精确"
    assert worst <= 6e-4, f"动量往返误差 {worst} 超出 f16 界（plan §3 R3 实测 max 5.43e-5）"
    assert torch.equal(base["state"]["0"]["exp_avg"], snapshot), "apply 不许改 base（新树）"


def test_pack_is_deterministic_and_smaller_than_full_state() -> None:
    """②③ 两次打包逐字节相同；容器 ≤ 整份 `torch.save` 的 60%。"""
    base, new = _state(1), _state(2)
    one, two = _pack(base, new), _pack(base, new)
    assert one == two, "打包必须决定性（否则 hub 重建与 worker 本机无从对账）"
    buf = io.BytesIO()
    torch.save(new, buf)
    full = len(buf.getvalue())
    assert len(one) <= 0.6 * full, f"delta 容器 {len(one)} 相对整份 {full} 不够小"


def test_apply_refuses_base_sha_mismatch() -> None:
    """④ 基准不符 ⇒ 拒收（换了机 / 错了轮 / 被 prune 的那份不是它的 base）。"""
    base, new = _state(1), _state(2)
    raw = _pack(base, new)
    assert od.apply_opt_delta(base, raw, expect_base_sha=BASE_SHA)  # 对得上就该过
    with pytest.raises(ProtocolError):
        od.apply_opt_delta(base, raw, expect_base_sha="b" * 64)


def test_apply_refuses_structure_mismatch_and_body_damage() -> None:
    """⑤ 少项 / 多项 / 截断 / 尾部余料 / 魔数坏 / ofmt 不认 —— 全部响亮。"""
    base, new = _state(1), _state(2)
    raw = _pack(base, new)
    with pytest.raises(ProtocolError):
        od.apply_opt_delta(_state(1, n=2), raw)  # 本机少一组参数
    with pytest.raises(ProtocolError):
        od.apply_opt_delta(base, raw + b"x")  # 尾部余料
    with pytest.raises(ProtocolError):
        od.apply_opt_delta(base, raw[:-3])  # 截断
    with pytest.raises(ProtocolError):
        od.apply_opt_delta(base, b"XXXX" + raw[4:])  # 魔数坏
    with pytest.raises(ProtocolError):
        od.pack_opt_delta(base, {**_state(3), "extra": {"0": torch.zeros(2)}}, base_sha=BASE_SHA)
    # `ofmt` 是 manifest 的形态位（兼容矩阵 §4），容器自己乱写一个也得被拒
    hdr_len = int.from_bytes(raw[4:8], "big")
    hdr = json.loads(raw[8 : 8 + hdr_len].decode("utf-8"))
    hdr["ofmt"] = "delta-i16"
    forged_hdr = json.dumps(hdr, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    forged = od.OPT_DELTA_MAGIC + len(forged_hdr).to_bytes(4, "big") + forged_hdr + raw[8 + hdr_len :]
    with pytest.raises(ProtocolError):
        od.apply_opt_delta(base, forged)


def test_pack_drops_vacuous_extra_nodes_absent_from_base() -> None:
    """整节点多项（base 没有、new 有且恒零）⇒ 丢弃；base 的节点原样保留。

    2026-12-01 option-low it2 现场：it1 的 opt 由 Paddle 侧投影成稀疏节点（36..41 死头缺失），
    it2 的 torch `_ppo_save` 调 `densify_opt_state` 给**所有**参数补零节点 ⇒ pack 报
    「基准里没有 state.36.step」连败。恒零节点 = 该参数从没拿到过梯度 ⇒ 丢弃等价于零动量。
    """
    base = _state(1)
    base["param_groups"][0]["params"].append(3)
    new = _state(2)
    new["state"]["3"] = {
        "step": torch.tensor(0.0),
        "exp_avg": torch.zeros(8),
        "exp_avg_sq": torch.zeros(8),
    }
    new["param_groups"][0]["params"].append(3)
    got = od.apply_opt_delta(base, _pack(base, new), expect_base_sha=BASE_SHA)
    assert 3 not in {int(k) for k in got["state"]}, "恒零的多余节点应被丢弃"
    for pid in ("0", "1", "2"):
        assert pid in got["state"]


def test_pack_refuses_dirty_extra_nodes() -> None:
    """多项节点但动量非零 ⇒ 真结构分歧，拒发（与 `drop_vacuous_nodes` 同红线）。"""
    base = _state(1)
    base["param_groups"][0]["params"].append(3)
    new = _state(2)
    new["state"]["3"] = {
        "step": torch.tensor(1.0),
        "exp_avg": torch.ones(8) * 1e-3,
        "exp_avg_sq": torch.ones(8) * 1e-4,
    }
    new["param_groups"][0]["params"].append(3)
    with pytest.raises(ProtocolError, match="动量非零"):
        _pack(base, new)


def test_pack_refuses_partial_extra_node() -> None:
    """多项只多半个节点 ⇒ 坏件，拒收（不放宽到「半截」）。"""
    base = _state(1)
    base["param_groups"][0]["params"].append(3)
    new = _state(2)
    new["state"]["3"] = {"step": torch.tensor(0.0)}
    new["param_groups"][0]["params"].append(3)
    with pytest.raises(ProtocolError, match="半截"):
        _pack(base, new)


def test_opt_fmt_of_is_the_single_read_point() -> None:
    """形态位读法（发布端写、两侧读的**唯一**口径）：只有恰好等于 `OPT_DELTA_FMT` 才算命中。

    两侧各自 `== "delta-f16"` 的风险是「改形态时漏改一处 ⇒ 发布端写了但某一侧没读懂」——
    那是静默分叉（worker 发整份 tar、hub 当 delta 重建），所以这里把三档都钉住：命中 / 缺键 /
    旧值或脏值一律回**旧形态**（不报错、不猜）。
    """
    assert od.opt_fmt_of({"opt_fmt": od.OPT_DELTA_FMT}) == od.OPT_DELTA_FMT
    assert od.opt_fmt_of({}) == ""
    assert od.opt_fmt_of({"opt_fmt": None}) == ""
    assert od.opt_fmt_of({"opt_fmt": "delta-i16"}) == ""
    assert od.opt_fmt_of({"opt_fmt": "delta-f16 "}) == "", "多余空白不算命中（只认逐字相等）"
    assert od.opt_fmt_of(None) == ""


def test_missing_torch_is_loud(monkeypatch: pytest.MonkeyPatch) -> None:
    """⑥ 缺 torch ⇒ 响亮拒收（M4 硬约束②；不许静默把 delta 当权重落盘）。"""
    base, new = _state(1), _state(2)
    raw = _pack(base, new)
    monkeypatch.setitem(sys.modules, "torch", None)
    with pytest.raises(ProtocolError):
        od.apply_opt_delta(base, raw)


# ═══════════════════ ⑦ 真 Adam 的 0-dim `step`（2026-10-14 云机事故） ═══════════════════


def _two_real_adam_states() -> tuple[dict, dict]:
    """真优化器的两份 `opt.state_dict()`（base = 走 3 步后，new = 再走 3 步后）。

    刻意**不用**本文件的 `_state()` 夹具：那把 `step` 写成 `torch.tensor([7.0 + pid])`
    （shape `(1,)`），而 `torch.optim.Adam` 写的是 `torch.tensor(0.0)`（shape `()`，
    `torch/optim/adam.py` 的 `state["step"]`）—— 差这一格，夹具就永远测不出真实形状，
    于是打包端的 `view(uint8)` 对 0-dim 张量直接抛错而用例全绿（云机实测事故）。
    """
    torch.manual_seed(0)
    net = torch.nn.Linear(3, 2)
    opt = torch.optim.Adam(net.parameters(), lr=1e-3)
    x = torch.randn(4, 3)

    def one_step() -> None:
        opt.zero_grad()
        net(x).pow(2).mean().backward()
        opt.step()

    for _ in range(3):
        one_step()
    base = copy.deepcopy(opt.state_dict())
    for _ in range(3):
        one_step()
    return base, copy.deepcopy(opt.state_dict())


def test_real_adam_zero_dim_step_packs_and_stays_exact() -> None:
    """⑦-a 真状态（含 0-dim `step`）能打包 + 往返：`step` 逐值精确、动量在 f16 界内。"""
    base, new = _two_real_adam_states()
    pid = next(iter(new["state"]))
    assert new["state"][pid]["step"].dim() == 0, (
        "真 Adam 的 step 是 0-dim；这条红了说明 torch 换了形状，本族用例要跟着改"
    )
    got = od.apply_opt_delta(base, _pack(base, new), expect_base_sha=BASE_SHA)
    want_leaves, got_leaves = _leaf_map(new), _leaf_map(got)
    assert sorted(want_leaves) == sorted(got_leaves), "结构（路径集合）必须逐字相同"
    worst = 0.0
    for path, want in want_leaves.items():
        have = got_leaves[path]
        if not torch.is_tensor(want):
            assert have == want, f"{path} 必须逐值精确"
            continue
        assert torch.is_tensor(have), f"{path} 张量性必须保持"
        assert have.dim() == want.dim(), f"{path} 维度必须保持（0-dim 不许被拍平）"
        if path.endswith("step"):
            assert torch.equal(have, want), f"{path} 必须逐值精确（0-dim 标量不许量化）"
            continue
        worst = max(worst, float((have.float() - want.float()).abs().max()))
    assert worst <= 6e-4, f"动量往返误差 {worst} 超出 f16 界"


def test_zero_dim_step_is_declared_exact_in_the_container() -> None:
    """⑦-b 0-dim `step` 必须在**容器里**自述 `exact`——f16 量化会改 step 的语义。

    判据落在**容器字节**上（解头看 items），不是读被测源码：`_DELTA_DTYPES` 只排整数张量，
    而真 Adam 的 `step` 是 **float32**（0-dim）⇒ 只靠 dtype 分叉会把它送进量化分支。
    """
    base, new = _two_real_adam_states()
    raw = _pack(base, new)
    hdr_len = int.from_bytes(raw[4:8], "big")
    hdr = json.loads(raw[8 : 8 + hdr_len].decode("utf-8"))
    steps = [it for it in hdr["items"] if str(it["path"]).endswith(".step")]
    assert steps, "每个参数的 step 都必须在容器里有一项"
    assert {it["kind"] for it in steps} == {"exact"}, "step 是 0-dim 标量：量化即改语义"
    assert {tuple(it["shape"]) for it in steps} == {()}, "step 的形状必须是 0-dim"


def test_rebuilt_state_loads_into_a_fresh_adam() -> None:
    """⑦-c D5 续链：hub 重建出来的 state_dict 必须能被**新 Adam** 装载（下一轮的入口）。

    上一轮终态 → `torch.save` → hub 侧 `apply_opt_delta` → 下一轮 worker
    `opt.load_state_dict(torch.load(...))`（`remote/train_core.py` 的 restore 段）。
    0-dim 的 `step` 若在这一步退化（拍平 / dtype 抖动），续链就静默废了。
    """
    base, new = _two_real_adam_states()
    got = od.apply_opt_delta(base, _pack(base, new), expect_base_sha=BASE_SHA)
    net = torch.nn.Linear(3, 2)
    opt = torch.optim.Adam(net.parameters(), lr=1e-3)
    opt.load_state_dict(got)
    pid = next(iter(got["state"]))
    step = opt.state_dict()["state"][pid]["step"]
    assert step.dim() == 0
    assert torch.equal(step, new["state"][pid]["step"])


# ───────── ⑧ 整节点缺失 = 本段没碰过它（Paddle 死参数，2026-11-30 it194/195） ─────────


def test_missing_whole_node_keeps_base_value() -> None:
    """★ 现场：Paddle 的累加器**永不认领死参数** ⇒ 它回写的 delta 天然缺那 8 个参数的节点.

    （`hier-option-3x4` it195 / `hier-option-def` it194 报的 `delta 缺 state.36.step`）。
    缺**整个**参数节点 = 本段没碰过它 ⇒ 按基准原样保留；旧行为是整份拒收 ⇒ 两课连败 5 次 ABORT。
    """
    base, new = _state(1), _state(2)
    del new["state"]["2"]  # 参数 2 本段没走过（死分支）
    got = od.apply_opt_delta(base, _pack(base, new), expect_base_sha=BASE_SHA)
    assert set(got["state"]) == {"0", "1", "2"}
    assert torch.equal(got["state"]["2"]["step"], base["state"]["2"]["step"])
    assert torch.equal(got["state"]["2"]["exp_avg"], base["state"]["2"]["exp_avg"])
    # 基准对象不被污染（`sanitize_adam_sq` 会 in-place 改 leaf）
    assert torch.equal(base["state"]["2"]["exp_avg"], base["state"]["2"]["exp_avg"])


def test_missing_half_node_is_still_rejected() -> None:
    """放宽只到「整节点」：半截缺 = 截断/坏件，静默保留基准会把坏件当成功。"""
    with pytest.raises(ProtocolError, match="半截"):
        od._assert_missing_are_whole_nodes(["state.2.step", "state.2.exp_avg"])
    with pytest.raises(ProtocolError, match="不是 opt state 的节点项"):
        od._assert_missing_are_whole_nodes(["param_groups.0.eps"])
