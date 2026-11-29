"""eval_ingest — EvalBench Python 侧入账（plan/rl-eval-system.md §9/§10.1 T0.3）。

定位：per-tick 链路（eval_dispatch.record）与 m1 链路（eval_m1 逐局行）共用的
行构造/读取 helpers。EvalStore 归档写入的唯一路径是 TS 侧 `ingestRows`
（dashboard/src/evalboard/ingest.ts，经 ingest-cli.ts 调用）——本模块只产
与 `RawEvalRow` 兼容的 dict，不自建第二条写入路径（附录 P1-1）。

m1 链路逐局行落盘（D5 取 a）：`eval-course-ckpt.ts` 的 JSONL 逐局行经
`write_m1_game_rows` 写进 eval_log.jsonl（与 per-tick 链路同文件、同
`event="eval"` 口径，wver+iter 键对账）。2026-11-29 起本模块**不再自己拼行**：
`m1_game_row` 委托 `worker.eval_rows.eval_row`（唯一行构造点），只补 m1 专有的
`policy` / `targetMode` / `optionTelemetry`。缺键由 eval_row 按 per-tick 同约处理
（v8–v14 族整键省略、核心列 None），不再有第二份字段白名单。
"""

from __future__ import annotations

import json
from pathlib import Path

from worker.eval_rows import eval_row as _eval_row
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
    """m1 逐局行 → eval_log 行：委托唯一构造点 `eval_rows.eval_row` + m1 专有字段。

    2026-11-29：删掉本函数自己的字段白名单。此前它硬把 20+ 列写成 `None`（v9/v10/
    aim-dodge/机制闸…），而 `eval-course-ckpt.ts` 逐局行本来有这些读数 ⇒ 账本静默失明。
    现在整条 manifest 交给 `eval_row`，缺键由它按 per-tick 同约处理（核心列 None，
    v8–v14 族整键省略，0 是合法读数不伪造）。
    """
    # write_m1_game_rows 已在落盘前挡掉缺/非整数 stage、seed 的行；直接调用方同理。
    task = (int(g["stage"]), int(g["seed"]))
    manifest = dict(g)
    # policy 是训练侧按权重算出的执行器身份，逐局 JSONL 没有该列 ⇒ 调用方给。
    manifest["policy"] = policy
    row = _eval_row(manifest, it=it, key16=wver16, task=task, node=node)
    # 实验臂身份：同一 wver 的 nearest/defense 两臂共用权重 sha，行里必须能回答
    # 「这局是哪条 target 规则跑的」。缺值不写（旧行形状不变）。
    arm = target_mode or manifest.get("targetMode")
    if arm:
        row["targetMode"] = arm
    if manifest.get("optionTelemetry"):
        row["optionTelemetry"] = manifest["optionTelemetry"]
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
