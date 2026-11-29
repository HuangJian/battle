"""eval_ingest — EvalBench Python 侧入账（plan/rl-eval-system.md §9/§10.1 T0.3）。

定位：per-tick 链路（eval_dispatch.record）与 m1 链路（eval_m1 逐局行）共用的
行构造/读取 helpers。EvalStore 归档写入的唯一路径是 TS 侧 `ingestRows`
（dashboard/src/evalboard/ingest.ts，经 ingest-cli.ts 调用）——本模块只产
与 `RawEvalRow` 兼容的 dict，不自建第二条写入路径（附录 P1-1）。

m1 链路逐局行落盘（D5 取 a）：m1-eval stdout JSON 自带 `perGame` 数组；
`write_m1_game_rows` 把它们写进 eval_log.jsonl（与 per-tick 链路同文件、
同 `event="eval"` 口径，wver+iter 键对账）。m1 跑的是 sim-worker 而非
export-eval-game，天然缺 playerHits/enemyHits/playerDamageTaken/stuckTicks/
pu 分类型/score——写 None，ingest 侧进覆盖率豁免清单，不伪造。
"""

from __future__ import annotations

import json
import time
from pathlib import Path

from worker.eval_track import EVAL_SEEDS_BASE

#: B/C 层段基址（与 `dashboard/src/evalboard/store.ts::EVAL_SEED0` 同值；跨语言常量）。
EVAL_SEED0 = 860001
#: A 层（in-loop eval）语料池基址（2026-10-22）：训练池外的固定池，与 it 无关。
#: = `worker/eval_track.py::EVAL_SEEDS_BASE`（= dashboard 侧 `A_EVAL_SEED0`）。
A_EVAL_SEED0 = EVAL_SEEDS_BASE
#: A 层池长（= `worker/eval_track.EVAL_SEEDS` 长度）。
A_EVAL_SEED_LEN = 200
SEGMENT_LEN = 100
SEGMENT_COUNT = 16


def segment_of_seed(seed: int) -> int:
    """seed → 所属段（A 层池优先；B/C 池次之；空间外 -1。与 store.ts 同式）。"""
    a = seed - A_EVAL_SEED0
    if 0 <= a < A_EVAL_SEED_LEN:
        return a // SEGMENT_LEN
    b = seed - EVAL_SEED0
    if 0 <= b < SEGMENT_LEN * SEGMENT_COUNT:
        return b // SEGMENT_LEN
    return -1


def seed_space_of(seed: int) -> str:
    """A 层池 = `eval2g`；B/C 段 0 = `eval860k`；其余 `probe0`（§2.2：跨界相减由断言拒绝）。

    两层分属两个空间 ⇒ 换池前后的 A 层读数不会被当成同一批局相减。
    """
    if A_EVAL_SEED0 <= seed < A_EVAL_SEED0 + A_EVAL_SEED_LEN:
        return "eval2g"
    if EVAL_SEED0 <= seed < EVAL_SEED0 + SEGMENT_LEN:
        return "eval860k"
    return "probe0"


def m1_game_row(
    g: dict,
    *,
    it: int,
    wver16: str,
    policy: str,
    node: str = "m1",
    target_mode: str = "",
) -> dict:
    """m1-eval perGame 条目 → eval_log.jsonl 行（event=eval，键与 record() 对齐）。

    ⚠ 本通道**不接** v9 命中方位/v10 差距列/aim-dodge 8 列（plan/aim-dodge-levers
    §6.2-9 显式裁决）：m1 perGame 快照没有这些键，硬接会写出伪值（0 是合法读数 ⇒
    静默错读）。需要这些列请走 `eval_rows.eval_row` / `batch_runner` 通道。
    """
    win = bool(g.get("win"))
    row = {
        "event": "eval",
        "iter": it,
        "wver": wver16,
        "time": time.strftime("%Y-%m-%d %H:%M:%S"),
        "stage": g.get("stage"),
        "seed": g.get("seed"),
        "node": node,
        "outcome": g.get("outcome"),
        "win": 1 if win else 0,
        "cleared": 1 if g.get("cleared") else 0,
        "ticks": g.get("ticks"),
        "score": None,
        "kills": g.get("kills"),
        "enemyHits": None,
        "hitRate": None,
        "powerUpsCollected": g.get("powerUpsCollected"),
        # x5⑧③ schema 对齐：m1 perGame 通常无这些键 → None；有则透传。
        "powerUpsSpawned": g.get("powerUpsSpawned"),
        "starsCollected": g.get("starsCollected"),
        "playerDamageTaken": None,
        "playerHits": None,
        "policy": policy,
        "enemyTotal": g.get("enemyTotal"),
        "playerDeaths": g.get("playerDeaths"),
        "playerShots": g.get("playerShots"),
        "playerLevel": g.get("playerLevel"),
        "cellsVisited": g.get("cellsVisited"),
        "firstKillTick": g.get("firstKillTick"),
        "stuckTicks": None,
        "puSpawnBomb": None,
        "puSpawnTank": None,
        "puSpawnFreeze": None,
        "puSpawnShield": None,
        "puSpawnStar": None,
        "puGotBomb": None,
        "puGotTank": None,
        "puGotFreeze": None,
        "puGotShield": None,
        "puGotOther": g.get("puGotOther"),
        "elapsedSec": None,
        # Phase 0 逐敌种画像七列：m1 scorecard perGame 通常无这些键 → None；
        # 有则透传（列名与 A/B 层逐局行一致，ingest.ts 同一映射）。
        "hitsByKind": g.get("hitsByKind"),
        "killsByKind": g.get("killsByKind"),
        "exposureByKind": g.get("exposureByKind"),
        "firstHitKind": g.get("firstHitKind"),
        "firstKillKind": g.get("firstKillKind"),
        "killOrder": g.get("killOrder"),
        "killerKinds": g.get("killerKinds"),
    }
    # 实验臂身份：只有 defense 写（nearest 旧行形状逐字节不变）。m1 perGame 本身
    # 没有这个键，但逐局行必须能回答「这局是哪条 target 规则跑的」——同一 wver
    # 的两臂共用权重 sha，缺失就只能靠 out 路径猜。
    if target_mode:
        row["targetMode"] = target_mode
    return row


def write_m1_game_rows(
    eval_log: Path,
    games: list[dict],
    *,
    it: int,
    wver16: str,
    policy: str,
    target_mode: str = "",
) -> int:
    """m1 逐局行落盘（D5-a）。已有同 (wver,iter,stage,seed) 行则跳过（幂等）。"""
    done: set[tuple] = set()
    try:
        if eval_log.exists():
            for line in eval_log.read_text(encoding="utf-8").splitlines():
                if not line.strip():
                    continue
                try:
                    r = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if (
                    isinstance(r, dict)
                    and r.get("event") == "eval"
                    and r.get("wver") == wver16
                    and r.get("iter") == it
                ):
                    try:
                        done.add((int(r["stage"]), int(r["seed"])))
                    except (KeyError, TypeError, ValueError):
                        continue
    except OSError:
        pass
    n = 0
    eval_log.parent.mkdir(parents=True, exist_ok=True)
    with open(eval_log, "a", encoding="utf-8") as f:
        for g in games:
            # mypy：dict.get() 是 Any | None，显式挡掉 None（行为与原先
            # int(None) 抛 TypeError 被下面 except 捕获完全一致）。
            stage_v, seed_v = g.get("stage"), g.get("seed")
            if stage_v is None or seed_v is None:
                continue
            try:
                key = (int(stage_v), int(seed_v))
            except (TypeError, ValueError):
                continue
            if key in done:
                continue
            done.add(key)
            f.write(
                json.dumps(
                    m1_game_row(
                        g, it=it, wver16=wver16, policy=policy, target_mode=target_mode
                    )
                )
                + "\n"
            )
            n += 1
    return n


def iter_eval_rows(eval_log: Path) -> list[dict]:
    """读 eval_log.jsonl 全部 event=eval 行（ingest-cli.ts 回填/钩子共用）。"""
    out: list[dict] = []
    try:
        if not eval_log.exists():
            return out
        for line in eval_log.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            try:
                r = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(r, dict) and r.get("event") == "eval":
                out.append(r)
    except OSError:
        pass
    return out
