"""probes/p2_goal_corpus_from_replay.py — worker 侧 replay → goal 语料 → 训练。

PPO 的 replay pre-pass 形状（`remote/replay_corpus.py`）：trainer 预构建转换器 bundle，
随 job 下发；worker **只跑不建**。这里复用同一思路，但转换器是本仓库的 Bun 导出脚本：

  1. `export-goal-labels-v2.js <replay> --out <labels>`
  2. `export-goal-corpus-v2.js <replay> --labels <labels> --out <corpus> <--corpus-flags>`
     （默认 `--events all` = 事件锚点 + K=12 补样，§256；S2 的逐拍口径传 `--corpus-flags --stream`）
  3. `python probes/p1c_v2_goal_action[_paddle].py --corpus <corpus> ...`

只传 replay（2.1MB）与两个预构建 bundle（各 ~0.6MB），不传 8.9GB 的 npy 语料。
生成的 labels/corpus 带 manifest 完成标记；重试时命中标记即复用，不再重跑转换。
运行时 Bun 优先、Node 兜底（bundle 是 `--target=node`）。

用法（Paddle worker 会选 `_paddle.py`；torch worker 选本文件）：
  python probes/p2_goal_corpus_from_replay.py \
    --replay tmp/p2-s2-worker-input/replay.ndjson \
    --labeler tmp/p2-s2-worker-input/export-goal-labels-v2.js \
    --corpus-builder tmp/p2-s2-worker-input/export-goal-corpus-v2.js \
    --work-dir tmp/p2-s2-worker-build \
    --out tmp/p2-s2-stream-x117 --folds 5 --fold-limit 2 --epochs 4 \
    --modes goal_cond --device auto --export-weights tmp/p2-s2-stream-x117/weights.json
"""

from __future__ import annotations

import argparse
import json
import os
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path


def _root() -> Path:
    """run root：云机由 `NN_RUN_ROOT` 给出；本机回落到仓库根（probes 的上两级）。"""
    env = os.environ.get("NN_RUN_ROOT")
    return Path(env).resolve() if env else Path(__file__).resolve().parents[2]


def _resolve(root: Path, value: str) -> Path:
    path = Path(value)
    return path if path.is_absolute() else root / path


def _run(cmd: list[str]) -> None:
    print("[replay-corpus] " + " ".join(cmd), flush=True)
    started = time.time()
    rc = subprocess.run(cmd, cwd=str(_root())).returncode
    elapsed = time.time() - started
    print(f"[replay-corpus] rc={rc} sec={elapsed:.1f}", flush=True)
    if rc != 0:
        raise SystemExit(f"[replay-corpus] command failed ({rc}): {' '.join(cmd)}")


def _slice_opening(corpus: Path, ticks: int) -> Path:
    """逐拍语料 → 每局前 N 拍（开局段）。返回新语料目录；已存在则复用。"""
    import numpy as np

    out = corpus.parent / f"{corpus.name}-open{ticks}"
    marker = out / "manifest.json"
    if marker.is_file():
        return out
    out.mkdir(parents=True, exist_ok=True)
    src_manifest = json.loads((corpus / "manifest.json").read_text(encoding="utf-8"))
    subdirs = [
        "obs",
        "scalars",
        "action",
        "label_valid",
        "label_cell",
        "entities",
        "entity_mask",
        "defend_count",
        "defend_cell",
        "tick",
        "shoot_hit",
        "shoot_slot",
        "shoot_intercept",
        "shoot_spawn",
        "goal_type",
        "goal_feat",
        "goal_valid",
        "prev_action",
        "meta",
    ]
    new_shards = []
    total = 0
    for sub in subdirs:
        sd = corpus / sub
        if not sd.is_dir():
            continue
        (out / sub).mkdir(parents=True, exist_ok=True)
    for shard in src_manifest.get("shards") or []:
        g = int(shard["game"])
        tag = f"game{g:02d}"
        tp = corpus / "tick" / f"{tag}.npy"
        if not tp.is_file():
            continue
        t = np.load(tp)
        cut = min(int(ticks), len(t))
        for sub in subdirs:
            f = corpus / sub / f"{tag}.npy"
            if not f.is_file():
                continue
            a = np.load(f, mmap_mode="r")
            np.save(out / sub / f"{tag}.npy", np.asarray(a[:cut]))
        ns = dict(shard)
        ns["samples"] = int(cut)
        new_shards.append(ns)
        total += cut
    m = dict(src_manifest)
    m["shards"] = new_shards
    m["samples"] = int(total)
    m["openingSlice"] = {"ticks": int(ticks), "source": str(corpus.name)}
    marker.write_text(json.dumps(m, ensure_ascii=False, indent=2), encoding="utf-8")
    print(
        f"[replay-corpus] opening slice: games={len(new_shards)} samples={total} -> {out}",
        flush=True,
    )
    return out


def main(backend: str) -> int:
    parser = argparse.ArgumentParser(add_help=True)
    parser.add_argument("--replay", required=True, help="replay NDJSON（相对 run root）")
    parser.add_argument("--labeler", required=True, help="预构建的 export-goal-labels bundle")
    parser.add_argument(
        "--corpus-builder", required=True, help="预构建的 export-goal-corpus bundle"
    )
    parser.add_argument("--work-dir", default="tmp/p2-s2-worker-build")
    parser.add_argument(
        "--corpus-flags",
        default="--events all",
        help="传给语料构建器的旗标（默认事件采样 `--events all`；S2 的逐拍口径用 `--stream`）",
    )
    parser.add_argument(
        "--open-ticks",
        type=int,
        default=0,
        help=">0 时把逐拍语料切成每局前 N 拍（开局段 BC），再训练",
    )
    parser.add_argument("--force", action="store_true", help="丢弃已有 labels/corpus，重新生成")
    args, train_args = parser.parse_known_args()

    root = _root()
    replay = _resolve(root, args.replay)
    labeler = _resolve(root, args.labeler)
    builder = _resolve(root, args.corpus_builder)
    work = _resolve(root, args.work_dir)
    labels = work / "labels"
    corpus = work / "corpus"
    for name, path in (("replay", replay), ("labeler", labeler), ("corpus-builder", builder)):
        if not path.is_file():
            raise SystemExit(f"[replay-corpus] {name} 不存在: {path}")

    js = shutil.which("bun") or shutil.which("node")
    if not js:
        raise SystemExit("[replay-corpus] 找不到 Bun/Node（预构建 bundle 无法执行）")
    print(f"[replay-corpus] runtime={js} replay={replay}", flush=True)

    work.mkdir(parents=True, exist_ok=True)
    if args.force:
        for path in (labels, corpus):
            shutil.rmtree(path, ignore_errors=True)
    # 旗标变了必须重建语料：否则「改了采样规则却命中旧 manifest」会静默喂旧口径。
    marker = work / "corpus-flags.txt"
    flags = " ".join(args.corpus_flags.split())
    if marker.is_file() and marker.read_text(encoding="utf-8").strip() != flags:
        print(f"[replay-corpus] corpus flags changed -> rebuild ({flags})", flush=True)
        shutil.rmtree(corpus, ignore_errors=True)
    marker.write_text(flags, encoding="utf-8")

    if not (labels / "manifest.json").is_file():
        _run([js, str(labeler), str(replay), "--out", str(labels)])
    if not (corpus / "manifest.json").is_file():
        _run(
            [
                js,
                str(builder),
                str(replay),
                "--labels",
                str(labels),
                "--out",
                str(corpus),
                *shlex.split(flags),
            ]
        )

    manifest_path = corpus / "manifest.json"
    if not manifest_path.is_file():
        raise SystemExit(f"[replay-corpus] 语料 manifest 缺失: {manifest_path}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    games = int(manifest.get("games") or 0)
    samples = int(manifest.get("samples") or 0)
    if games <= 0 or samples <= 0:
        raise SystemExit(f"[replay-corpus] 语料为空: games={games} samples={samples}")

    if int(args.open_ticks) > 0:
        if "--stream" not in flags:
            raise SystemExit(
                "[replay-corpus] --open-ticks 需要 --corpus-flags '--stream'（逐拍语料）"
            )
        corpus = _slice_opening(corpus, int(args.open_ticks))

    probe_name = "p1c_v2_goal_action_paddle.py" if backend == "paddle" else "p1c_v2_goal_action.py"
    probe = Path(__file__).with_name(probe_name)
    if not probe.is_file():
        raise SystemExit(f"[replay-corpus] 训练探针缺失: {probe}")
    print(f"[replay-corpus] corpus games={games} samples={samples}", flush=True)
    _run([sys.executable, str(probe), "--corpus", str(corpus), *train_args])
    return 0


if __name__ == "__main__":
    raise SystemExit(main("torch"))
