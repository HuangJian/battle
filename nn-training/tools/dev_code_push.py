"""手动把当前工作区代码推到已启用 sampler 节点（无需 git）。

用法（在 nn-training 下）：

    python -m tools.dev_code_push
    python -m tools.dev_code_push --config ../rl-config.json

节点需要支持 `POST /v1/code`；旧 agent 会以 404 失败并在输出里点名。
默认读 `rl-config.json` 的 `nodes`，也可用 `--nodes` 传 JSON 文件覆盖。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

from common.cli import house_parser, run_main
from common.distribution import load_dist_config, rl_config_path
from common.protocol import sampler_nodes
from remote.dev_code import ensure_cluster_code


def main(argv: list[str] | None = None) -> int:
    ap = house_parser(__doc__)
    ap.add_argument("--config", help="rl-config.json 路径（缺省走 BCITY_RL_CONFIG / 仓库默认）")
    ap.add_argument("--nodes", help="只含 {nodes:[...]} 的 JSON 文件（覆盖 config）")
    args = ap.parse_args(argv)

    if args.nodes:
        payload = json.loads(Path(args.nodes).read_text(encoding="utf-8"))
        nodes = payload.get("nodes", payload)
        cfg = {"nodes": nodes}
    else:
        path = args.config or rl_config_path()
        cfg = load_dist_config(path) or {}
        if not cfg:
            print(f"[dev-code] no config at {path}", file=sys.stderr)
            return 2

    enabled = sampler_nodes(cfg.get("nodes", []))
    if not enabled:
        print("[dev-code] no enabled sampler nodes", file=sys.stderr)
        return 2

    out = ensure_cluster_code(enabled, sync=True, log=print)
    print(
        f"[dev-code] mode={out.mode} expected={out.expected[:12]}… "
        f"pushed={list(out.pushed)} cached={list(out.cached)} failed={list(out.failed)}"
    )
    return 0 if out.mode in ("dev", "clean") else 1


if __name__ == "__main__":
    run_main(main)
