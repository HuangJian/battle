"""Paddle worker 入口：复用 `p2_goal_corpus_from_replay.py` 的 replay → 语料 → 训练。

temp job 的双生要求（torch/paddle 各一条）；Paddle 节点认领后执行本腿，
最终调用 `p1c_v2_goal_action_paddle.py`，权重与 torch 腿同 JSON 契约。
"""

from __future__ import annotations

from p2_goal_corpus_from_replay import main

if __name__ == "__main__":
    raise SystemExit(main("paddle"))
