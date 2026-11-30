"""test_intent_arch_paddle — Paddle 侧 intent arch 门（不依赖 torch，gate 可跑）。"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

paddle = pytest.importorskip("paddle")

from common.errors import ProtocolError
from worker.models.arch_meta import NetSpec
from worker.models.intent_arch import read_intent_arch_spec
from worker.models.intent_net_paddle import IntentNetPaddle, build_ppo
from worker.models.student_paddle import PPOStudent, save_weights_json


def test_read_intent_arch_spec_default_8() -> None:
    a = read_intent_arch_spec(None)
    assert a.intent_dim == 8 and a.inject_dim == 9
    assert a.head_in == a.net.head_hidden + 9


def test_arch_gate_rejects_per_tick_and_bad_dims(tmp_path: Path) -> None:
    w = tmp_path / "pertick.json"
    save_weights_json(PPOStudent(NetSpec()), str(w))
    with pytest.raises(ProtocolError, match=r"arch\.kind"):
        build_ppo(str(w))

    import json

    raw = json.loads(w.read_text(encoding="utf-8"))
    raw["arch"].update({"kind": "intent", "intentDim": 7, "injectDim": 8})
    w.write_text(json.dumps(raw), encoding="utf-8")
    with pytest.raises(ProtocolError, match="intentDim"):
        build_ppo(str(w))


def test_intent_paddle_head_shapes_and_roundtrip(tmp_path: Path) -> None:
    from worker.models.intent_arch import IntentArchSpec

    m = IntentNetPaddle(IntentArchSpec(net=NetSpec(), intent_dim=6, inject_dim=7))
    assert m.intent_head.weight.shape == [6, m.head_hidden + 7]
    assert m.enemy_head.weight.shape == [5, m.head_hidden + 7]
    assert m.anchor_head.weight.shape == [16, m.head_hidden + 7]
    w = tmp_path / "i6.json"
    save_weights_json(m, str(w))
    m2 = build_ppo(str(w))
    assert m2.intent_dim == 6 and m2.inject_dim == 7
