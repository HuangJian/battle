"""tests/worker/test_paddle_param_steps.py —— 逐参数 Adam `step` 的记账与往返（§396）。

三件事各一条判据：

① `backend.advance_param_steps` **只给拿到梯度的参数 +1**（判据与 torch Adam 逐字相同：
   `p.grad is None` = 没进过反向图）；
② `ckpt_convert.paddle_state_to_torch(node_steps=...)` 按**逐参数**写 `step`，不拍平；
③ `save_ckpt` → `load_ckpt` 往返后 `step` 逐参数保真 —— 包括「从没走过」的零节点
   （现场：`tmp/hier-option-def/it193/opt.pt` 48 个节点里 8 个 step=0）。

③ 需要 paddle（`importorskip`）；①② 只用 torch 张量，任何环境都跑。
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest
import torch

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from common.errors import ProtocolError
from common.torch_pickle import load_torch_pickle
from worker.ppo.backend import advance_param_steps
from worker.ppo.ckpt_convert import paddle_state_to_torch, torch_state_to_paddle

NAMED = [
    ("live.weight", "linear_0.w_0", (3, 4)),
    ("live.bias", "linear_0.b_0", (3,)),
    ("dead.weight", "linear_1.w_0", (3, 4)),
    ("dead.bias", "linear_1.b_0", (3,)),
]


def test_advance_param_steps_follows_grad_presence() -> None:
    """`p.grad is None` 的参数不 +1 —— 这正是 torch Adam `_init_group` 的判据。"""
    live = torch.nn.Linear(4, 3)
    dead = torch.nn.Linear(4, 3)
    holder = torch.nn.ModuleList([live, dead])
    ps = [5, 5, 5, 5]
    live(torch.zeros(1, 4)).sum().backward()
    assert dead.weight.grad is None and dead.bias.grad is None

    advance_param_steps(holder, ps)
    assert ps == [6, 6, 5, 5], ps


def test_paddle_state_to_torch_honours_node_steps() -> None:
    """给 `node_steps` 就逐参数写；不给则回落到统一 `steps`（旧行为）。"""
    flat: dict[str, object] = {}
    for _, pname, shape in NAMED:
        flat[f"{pname}_moment1_0"] = torch.zeros(shape).numpy()
        flat[f"{pname}_moment2_0"] = torch.zeros(shape).numpy()

    back = paddle_state_to_torch(flat, NAMED, steps=7, lr=3e-4, node_steps=[7, 7, 0, 0])
    assert [float(back["state"][i]["step"]) for i in range(4)] == [7.0, 7.0, 0.0, 0.0]

    fallback = paddle_state_to_torch(flat, NAMED, steps=7, lr=3e-4)
    assert [float(fallback["state"][i]["step"]) for i in range(4)] == [7.0] * 4

    with pytest.raises(ProtocolError, match="node_steps 长度"):
        paddle_state_to_torch(flat, NAMED, steps=7, lr=3e-4, node_steps=[1, 2])


def test_torch_state_to_paddle_reports_per_param_steps() -> None:
    """反向：`node_steps_out` 原地交出逐参数 step（缺节点 = 0）。"""
    state = {
        "state": {
            0: {
                "step": torch.tensor(9.0),
                "exp_avg": torch.zeros(3, 4),
                "exp_avg_sq": torch.zeros(3, 4),
            },
            1: {
                "step": torch.tensor(0.0),
                "exp_avg": torch.zeros(3),
                "exp_avg_sq": torch.zeros(3),
            },
        },
        "param_groups": [{"lr": 3e-4, "betas": (0.9, 0.999), "params": [0, 1, 2, 3]}],
    }
    got: list[int] = [99]  # 长度故意不对：函数要原地重置
    flat, steps = torch_state_to_paddle(state, NAMED, node_steps_out=got)
    assert steps == 9
    assert got == [9, 0, 0, 0], got
    assert set(flat)  # 补齐了全部参数


def _paddle_dead_branch():
    """一半参数永远没有梯度（只有 `live` 进图）—— `densify_opt_state` 的现场形态。

    用 `LayerList` 而不是自定义 `Layer` 子类：本仓 mypy 看不到 `paddle.*`（pyproject 的
    ignore_missing_imports），继承一个 Any 基类会被判非法。
    """
    paddle = pytest.importorskip("paddle")
    live = paddle.nn.Linear(4, 3)
    dead = paddle.nn.Linear(4, 3)
    holder = paddle.nn.LayerList([live, dead])
    opt = paddle.optimizer.Adam(learning_rate=1e-3, parameters=holder.parameters())
    return paddle, holder, live, dead, opt


def test_real_intent_model_param_order_matches_named_params() -> None:
    """真实 intent 模型：`parameters()` 与 `named_params()` **同序** —— `advance_param_steps`
    用前者枚举、`paddle_state_to_torch` 用后者索引，顺序错一格就是给错的参数记账。
    """
    pytest.importorskip("paddle")
    from worker.models.intent_net_paddle import build_rl_net
    from worker.ppo.checkpoint_paddle import named_params

    model = build_rl_net(None)  # 随机初始化即可，只看顺序
    assert [p.name for p in model.parameters()] == [pn for _tn, pn, _s in named_params(model)]
    assert len(named_params(model)) == 48  # 现场 ckpt 的节点数（8 个 step=0）


def test_ckpt_roundtrip_keeps_dead_param_step_zero(tmp_path: Path) -> None:
    """★ 现场判据：torch 侧 densify 出的「step=0 零节点」载入 Paddle、本段中途才进图时，
    它的 `step` 从 0 起跳（= 1），不是全局 `steps_done`（= 10）—— 这就是被拍平的那个量。

    现场形态：`tmp/hier-option-def/it193/ppo_ckpt_remote/opt.pt` 48 个节点里 8 个 step=0、
    动量全零（`densify_opt_state` 补的），旧代码回写时把它们全写成 `steps_done`。
    """
    paddle, model, live, dead, opt = _paddle_dead_branch()
    from common.torch_pickle import dump_torch_pickle
    from worker.ppo.checkpoint_paddle import load_ckpt, load_opt_pt, named_params, save_ckpt
    from worker.ppo.rng import PPORng

    named = named_params(model)

    # 造一份「densify 过」的 torch opt：四个参数都有节点，dead 两个 step=0。
    # 叶子是 **numpy**（`common.torch_pickle` 的序列化契约，Tensor 不收）；shape 取自模型。
    src_state = {
        i: {
            "step": np.float32(7.0 if i < 2 else 0.0),
            "exp_avg": np.zeros(shape, np.float32),
            "exp_avg_sq": np.zeros(shape, np.float32),
        }
        for i, (_tn, _pn, shape) in enumerate(named)
    }
    src = {
        "state": src_state,
        "param_groups": [{"lr": 1e-3, "betas": (0.9, 0.999), "params": list(range(len(named)))}],
    }
    opt_pt = tmp_path / "seed_opt.pt"
    opt_pt.write_bytes(dump_torch_pickle(src, prefix="archive"))

    ps: list[int] = []
    steps = load_opt_pt(model, opt, opt_pt, param_steps_out=ps)
    assert steps == 7
    assert ps == [7, 7, 0, 0], ps

    # 前 2 步只走 live：dead 在 Paddle 侧**没有累加器**（`set_state_dict` 挂起的表要等
    # `_add_accumulator` 认领，死参数永远不认领）⇒ 回写时它们根本不出现在 opt.pt 里，
    # 下一轮 torch 照旧把它们当「没建 state」——这条链本来就不会拍平。
    for _i in range(2):
        live(paddle.ones([2, 4])).sum().backward()
        opt.step()
        opt.clear_grad()
        steps += 1
        advance_param_steps(model, ps)
    assert ps == [9, 9, 0, 0], ps

    # 第 3 步让 dead 也进图：它的 step 必须从 0 起跳（= 1），不是全局 steps_done（= 10）。
    # ★ 这才是「拍平」真正伤人的那一格：载入时 step=0、本段中途才复活。
    (live(paddle.ones([2, 4])) + dead(paddle.ones([2, 4]))).sum().backward()
    opt.step()
    opt.clear_grad()
    steps += 1
    advance_param_steps(model, ps)
    assert ps == [10, 10, 1, 1], ps

    ckpt = tmp_path / "ckpt"
    save_ckpt(
        model,
        opt,
        str(ckpt),
        epochs_done=1,
        steps_done=steps,
        rng=PPORng.from_seed(0),
        node_steps=ps,
    )
    raw = load_torch_pickle((ckpt / "opt.pt").read_bytes())
    got = {i: int(float(node["step"])) for i, node in raw["state"].items()}
    assert got == {0: 10, 1: 10, 2: 1, 3: 1}, got

    # 再载入一次：逐参数 step 完整回来（与 opt.pt 同源）。
    model2, _l2, _d2, opt2 = _paddle_dead_branch()[1:]
    ps2: list[int] = []
    _, steps2 = load_ckpt(model2, opt2, str(ckpt), PPORng.from_seed(0), param_steps_out=ps2)
    assert steps2 == 10
    assert ps2 == [10, 10, 1, 1], ps2
    assert len(ps2) == len(named)
