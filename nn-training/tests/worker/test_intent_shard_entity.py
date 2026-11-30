"""P′-5 entity fields in intent shards: optional load + shape gate."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any, cast

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from common.schema import BOARD, ENTITY_FEAT_DIM, ENTITY_TOKENS, OBS_CHANNELS, SCALAR_DIM
from worker.ppo.intent_shard import load_episode_from_shard, load_intent_shard


def _write_shard(tmp_path: Path, *, entity: bool) -> Path:
    n = 2
    np.save(tmp_path / "obs.npy", np.zeros((n, OBS_CHANNELS, BOARD, BOARD), dtype=np.uint8))
    np.save(tmp_path / "scalars.npy", np.zeros((n, SCALAR_DIM), dtype=np.float32))
    np.save(tmp_path / "inject.npy", np.zeros((n, 7), dtype=np.float32))
    np.save(tmp_path / "a_intent.npy", np.zeros((n,), dtype=np.uint8))
    np.save(tmp_path / "lp_intent.npy", np.zeros((n,), dtype=np.float32))
    np.save(tmp_path / "value.npy", np.zeros((n,), dtype=np.float32))
    np.save(tmp_path / "reward.npy", np.zeros((n,), dtype=np.float32))
    np.save(tmp_path / "done.npy", np.zeros((n,), dtype=np.uint8))
    np.save(tmp_path / "mask.npy", np.ones((n, 6), dtype=np.uint8))
    np.save(tmp_path / "dt.npy", np.full((n,), 30, dtype=np.uint16))
    if entity:
        np.save(
            tmp_path / "entities.npy",
            np.zeros((n, ENTITY_TOKENS, ENTITY_FEAT_DIM), dtype=np.float32),
        )
        np.save(tmp_path / "entity_mask.npy", np.zeros((n, ENTITY_TOKENS), dtype=np.uint8))
    return tmp_path


def test_entity_fields_are_optional(tmp_path: Path) -> None:
    d = load_intent_shard(str(_write_shard(tmp_path, entity=False)))
    assert set(d).isdisjoint({"entities", "entity_mask"})
    ep = load_episode_from_shard(str(tmp_path))
    assert ep is not None and set(ep).isdisjoint({"entities"})


def test_entity_fields_load_and_episode_carries_them(tmp_path: Path) -> None:
    d = load_intent_shard(str(_write_shard(tmp_path, entity=True)))
    assert d["entities"].shape == (2, ENTITY_TOKENS, ENTITY_FEAT_DIM)
    assert d["entity_mask"].shape == (2, ENTITY_TOKENS)
    raw = load_episode_from_shard(str(tmp_path))
    assert raw is not None
    ep = cast(dict[str, Any], raw)
    assert ep["entities"].shape == (2, ENTITY_TOKENS, ENTITY_FEAT_DIM)
    assert ep["entity_mask"].shape == (2, ENTITY_TOKENS)


def test_entity_shape_gate_rejects_wrong_layout(tmp_path: Path) -> None:
    _write_shard(tmp_path, entity=True)
    np.save(tmp_path / "entities.npy", np.zeros((2, ENTITY_TOKENS, 8), dtype=np.float32))
    with pytest.raises(ValueError, match="形状"):
        load_intent_shard(str(tmp_path))
